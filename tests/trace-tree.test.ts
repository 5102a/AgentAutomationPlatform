import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import type { JsonObject } from '@aap/core';
import { PgApprovals } from '../src/postgres/approvals.ts';
import { PgSharedContext } from '../src/postgres/context.ts';
import { PgLedger } from '../src/postgres/ledger.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks, TaskMissing, type Workflow } from '../src/postgres/tasks.ts';
import { PgTraceTree, type TraceTreeExternalReceipt } from '../src/postgres/trace-tree.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

const workflow: Workflow = {
  key: 'trace.single.v1',
  steps: [{ key: 'work', capability: 'trace.work', needs: [] }],
  deliveryStep: 'work',
};

function sha(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

interface Fixture {
  readonly admin: pg.Pool;
  readonly pool: pg.Pool;
  readonly tasks: PgTasks;
  readonly context: PgSharedContext;
  readonly approvals: PgApprovals;
  readonly ledger: PgLedger;
  readonly tree: PgTraceTree;
  teardown(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  if (!url) throw new Error('AAP_TEST_DATABASE_URL 未设置。');
  const connectionString = url;
  const schema = `aap_trace_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
  await migrate(pool);
  return {
    admin,
    pool,
    tasks: new PgTasks(pool),
    context: new PgSharedContext(pool),
    approvals: new PgApprovals(pool),
    ledger: new PgLedger(pool),
    tree: new PgTraceTree(pool),
    async teardown() {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    },
  };
}

async function submit(f: Fixture, title: string, goal?: { objective: string; acceptance: string[]; constraints?: string[] }) {
  const id = randomUUID();
  await f.tasks.submit(id, { title, input: { seed: title }, ...(goal ? { goal } : {}) }, workflow);
  return id;
}

// 领取并完成当前唯一可运行任务的单一交付步骤，返回交付产物标识与哈希。
async function runDelivery(f: Fixture, expectedTaskId: string, seed: string) {
  const claim = await f.tasks.claim(4000);
  assert.ok(claim, '应当能领取到任务步骤');
  assert.equal(claim.taskId, expectedTaskId);
  const output: JsonObject = { artifactId: `artifact-${seed}`, sha256: sha(seed) };
  assert.equal(await f.tasks.finish(claim, { output }), true);
  return { artifactId: `artifact-${seed}`, sha256: sha(seed) };
}

// 直接追加一条事件，用于验证 operationKey 能从 task_events.data 里被安全提取。
async function appendEvent(f: Fixture, taskId: string, version: number, kind: string, data: unknown) {
  await f.pool.query(
    'UPDATE tasks SET event_seq=event_seq+1, updated_at=clock_timestamp() WHERE id=$1',
    [taskId],
  );
  await f.pool.query(`
    INSERT INTO task_events(task_id, seq, version, kind, data)
    SELECT id, event_seq, $2, $3, $4::jsonb FROM tasks WHERE id=$1
  `, [taskId, version, kind, JSON.stringify(data)]);
}

function withoutUpdatedAt(receipt: TraceTreeExternalReceipt) {
  const { updatedAt: _ignored, ...rest } = receipt;
  return rest;
}

test('readTraceTree 聚合任务树、路由摘要、审批、外部权威回执与成本，且只读', { skip }, async () => {
  const f = await fixture();
  try {
    const goal = {
      objective: '把成片确认链回读为一条可审计的 Trace',
      acceptance: ['每个节点都能回读到交付物 SHA-256', '外部回执与账本一致'],
      constraints: ['只读聚合，不得写入任何业务表'],
    };
    const root = await submit(f, '根编排任务', goal);

    // 根任务必须先被领取并运行，才能发起委派。
    const rootClaim = await f.tasks.claim(4000);
    assert.ok(rootClaim);
    assert.equal(rootClaim.taskId, root);
    const childA = (await f.tasks.delegate(rootClaim, {
      key: 'trace-delegate-a', title: '子任务 A', input: { n: 1 },
    }, workflow)).id;
    const childB = (await f.tasks.delegate(rootClaim, {
      key: 'trace-delegate-b', title: '子任务 B', input: { n: 2 },
    }, workflow)).id;
    // 跨任务依赖：B 绑定 A 的第 1 版，A 正式交付前 B 不可领取。
    await f.tasks.bind(childB, 1, [{ taskId: childA, version: 1 }]);

    const rootDeliveryOutput: JsonObject = { artifactId: 'artifact-root', sha256: sha('root') };
    assert.equal(await f.tasks.finish(rootClaim, { output: rootDeliveryOutput }), true);

    const deliveryA = await runDelivery(f, childA, 'a');
    assert.equal(await f.tasks.decide(childA, { version: 1, sha256: deliveryA.sha256, decision: 'accept' }), 'delivered');
    const deliveryB = await runDelivery(f, childB, 'b');
    assert.equal(await f.tasks.decide(childB, { version: 1, sha256: deliveryB.sha256, decision: 'accept' }), 'delivered');

    // 路由决策：lead 结构 + 一个绝不应透出的内部字段。
    await f.context.writeContext({
      scope: 'task',
      scopeId: root,
      projectId: 'proj-trace',
      key: 'routing_decision',
      authorTaskId: root,
      visibility: 'project_shared',
      payload: {
        schema: 'lead-routing-decision-v1',
        rootTaskId: root,
        taskId: root,
        taskVersion: 1,
        planKey: 'trace-plan',
        profile: 'balanced',
        rule: 'balanced-within-budget',
        totalCostMinor: 240,
        totalSteps: 3,
        decisionDigest: `digest-${sha('routing')}`,
        internalNote: 'do-not-leak-routing',
        subtasks: [{ key: 'a', modelTier: 'standard', rejected: [] }],
      },
    });
    // 交接摘要：代码关联 + 一个声明的外部操作键 + 敏感字段。
    await f.context.writeContext({
      scope: 'task',
      scopeId: root,
      projectId: 'proj-trace',
      key: 'handoff_summary',
      authorTaskId: root,
      visibility: 'project_shared',
      payload: {
        schema: 'lead-handoff-summary-v1',
        rootTaskId: root,
        taskId: root,
        artifactId: 'artifact-root',
        sha256: sha('root'),
        operationKey: 'op-publish-1',
        codeArtifacts: { commitSha: 'c'.repeat(40), branch: 'feat/trace-tree' },
        reviewReadyToMerge: true,
        p0Count: 0,
        secretToken: 'tok-should-not-leak',
      },
    });
    // 第二个外部操作键只声明在事件里，验证事件侧提取与节点归属。
    await appendEvent(f, childA, 1, 'external.operation', {
      key: 'external', operationKey: 'op-settle-2', nested: { operationKeys: ['op-settle-2'] },
    });

    await f.approvals.requestApproval({
      idempotencyKey: 'trace-approval-1',
      taskId: root,
      taskVersion: 1,
      kind: 'external_action',
      title: '确认对外发布',
      reason: '外部权威写需要人工批准',
      payload: { operationKey: 'op-publish-1' },
    }).then(({ record }) => f.approvals.decideApproval(record.id, {
      status: 'approved', decisionBy: 'alice',
    }));
    await f.approvals.requestApproval({
      idempotencyKey: 'trace-approval-2',
      taskId: childB,
      taskVersion: 1,
      kind: 'delivery',
      title: '确认交付',
      reason: '等待人工验收',
    });

    // 真实账本：一条已结算、一条仍在途预留。
    const account = 'trace-acct';
    const authorization = {
      authorizationId: 'trace-auth-1',
      subject: 'agent',
      action: 'acp.confirm-cut',
      scope: 'acp:cut-1',
      budgetAccount: account,
    };
    await f.ledger.openBudget(account, 1000);
    await f.ledger.grant(authorization);
    await f.ledger.reserve({
      ...authorization, key: 'op-publish-1', amountMinor: 100,
    });
    await f.ledger.dispatch('op-publish-1', 'ext-req-1');
    await f.ledger.settle('op-publish-1', {
      receiptId: 'rcpt-1', externalRequestId: 'ext-req-1', outcome: 'succeeded', amountMinor: 100,
    });
    await f.ledger.reserve({ ...authorization, key: 'op-settle-2', amountMinor: 50 });

    const probe = `
      SELECT (SELECT count(*) FROM tasks)::text AS tasks,
        (SELECT count(*) FROM task_events)::text AS events,
        (SELECT count(*) FROM shared_contexts)::text AS contexts,
        (SELECT count(*) FROM approval_requests)::text AS approvals,
        (SELECT count(*) FROM ledger_operations)::text AS operations,
        (SELECT count(*) FROM ledger_receipts)::text AS receipts,
        (SELECT string_agg(account || ':' || reserved_minor || ':' || spent_minor, ',' ORDER BY account)
          FROM ledger_budgets) AS budgets
    `;
    const before = await f.pool.query<Record<string, string>>(probe);

    const snapshot = await f.tree.readTraceTree(root);

    // 只读保证：整次读取跑在 READ ONLY 事务里，写完的账本与业务表一行都不能变。
    const after = await f.pool.query<Record<string, string>>(probe);
    assert.deepEqual(after.rows[0], before.rows[0]);

    assert.equal(snapshot.rootTaskId, root);
    assert.equal(snapshot.nodes.length, 3);
    assert.deepEqual(new Set(snapshot.nodes.map(node => node.taskId)), new Set([root, childA, childB]));
    assert.equal(snapshot.nodes[0]?.taskId, root);
    assert.equal(snapshot.nodes[0]?.parentTaskId, null);
    assert.equal(snapshot.nodes[0]?.depth, 0);
    for (const child of snapshot.nodes.slice(1)) {
      assert.equal(child.depth, 1);
      assert.equal(child.parentTaskId, root);
    }
    // 同层顺序 = createdAt ASC, taskId ASC。
    assert.deepEqual(
      snapshot.nodes.slice(1).map(node => node.taskId),
      [...snapshot.nodes.slice(1)]
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt)
          || (left.taskId < right.taskId ? -1 : 1))
        .map(node => node.taskId),
    );

    const rootNode = snapshot.nodes[0]!;
    assert.deepEqual(rootNode.goal, {
      objective: goal.objective,
      acceptance: goal.acceptance,
      constraints: goal.constraints,
    });
    assert.deepEqual(rootNode.delivery, {
      artifactId: 'artifact-root', sha256: sha('root'), summary: null,
    });
    assert.equal(rootNode.status, 'review');
    assert.equal(rootNode.workflow, workflow.key);
    assert.equal(rootNode.version, 1);
    assert.equal(rootNode.stepCount, 1);
    // 根任务事件：submitted / claimed / delegated×2 / completed / review。
    assert.equal(rootNode.eventCount, 6);
    assert.deepEqual(rootNode.routing, {
      profile: 'balanced',
      rule: 'balanced-within-budget',
      decisionDigest: `digest-${sha('routing')}`,
      totalCostMinor: 240,
      totalSteps: 3,
    });
    assert.deepEqual(rootNode.codeArtifacts, {
      commitSha: 'c'.repeat(40),
      branch: 'feat/trace-tree',
      reviewReadyToMerge: true,
      p0Count: 0,
    });
    assert.deepEqual(rootNode.operationKeys, ['op-publish-1']);
    assert.equal(rootNode.approvals.length, 1);
    assert.deepEqual(
      { ...rootNode.approvals[0], createdAt: undefined, decidedAt: undefined },
      {
        id: rootNode.approvals[0]!.id,
        kind: 'external_action',
        title: '确认对外发布',
        status: 'approved',
        decisionBy: 'alice',
        createdAt: undefined,
        decidedAt: undefined,
      },
    );
    assert.match(rootNode.approvals[0]!.createdAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.match(rootNode.approvals[0]!.decidedAt!, /^\d{4}-\d{2}-\d{2}T/);

    const nodeA = snapshot.nodes.find(node => node.taskId === childA)!;
    const nodeB = snapshot.nodes.find(node => node.taskId === childB)!;
    assert.equal(nodeA.status, 'delivered');
    assert.deepEqual(nodeA.delivery, {
      artifactId: 'artifact-a', sha256: deliveryA.sha256, summary: null,
    });
    assert.deepEqual(nodeA.operationKeys, ['op-settle-2']);
    assert.deepEqual(nodeA.approvals, []);
    assert.equal(nodeA.routing, null);
    assert.deepEqual(nodeA.codeArtifacts, {
      commitSha: null, branch: null, reviewReadyToMerge: null, p0Count: null,
    });
    // 子任务 A 事件：submitted / claimed / completed / review / decided + 手工追加的外部操作 1 条。
    assert.equal(nodeA.eventCount, 6);
    assert.deepEqual(nodeB.delivery, {
      artifactId: 'artifact-b', sha256: deliveryB.sha256, summary: null,
    });
    assert.equal(nodeB.approvals.length, 1);
    assert.equal(nodeB.approvals[0]!.status, 'pending');
    assert.equal(nodeB.approvals[0]!.decisionBy, null);
    assert.equal(nodeB.approvals[0]!.decidedAt, null);
    assert.deepEqual(nodeB.operationKeys, []);

    // 外部权威回执按 key 升序，金额取自账本而不是调用方声明。
    assert.equal(snapshot.externalReceipts.length, 2);
    assert.match(snapshot.externalReceipts[0]!.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.match(snapshot.externalReceipts[1]!.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(snapshot.externalReceipts.map(withoutUpdatedAt), [
      {
        key: 'op-publish-1',
        externalRequestId: 'ext-req-1',
        authorizationId: 'trace-auth-1',
        action: 'acp.confirm-cut',
        scope: 'acp:cut-1',
        status: 'succeeded',
        reservedMinor: 100,
        settledMinor: 100,
        receiptId: 'rcpt-1',
      },
      {
        key: 'op-settle-2',
        externalRequestId: null,
        authorizationId: 'trace-auth-1',
        action: 'acp.confirm-cut',
        scope: 'acp:cut-1',
        status: 'reserved',
        reservedMinor: 50,
        settledMinor: null,
        receiptId: null,
      },
    ]);

    assert.deepEqual(snapshot.costSummary, {
      estimatedRoutingCostMinor: 240,
      ledgerReservedMinor: 50,
      ledgerSettledMinor: 100,
      externalOperationCount: 2,
      approvalCount: 2,
      pendingApprovalCount: 1,
    });

    // 同状态回读字节级稳定，且绝不透出私有草稿与敏感字段。
    const again = await f.tree.readTraceTree(root);
    assert.equal(JSON.stringify(again), JSON.stringify(snapshot));
    const serialized = JSON.stringify(snapshot);
    for (const forbidden of ['tok-should-not-leak', 'do-not-leak-routing', 'standard', 'privateDraft', 'scratchpad']) {
      assert.equal(serialized.includes(forbidden), false, forbidden);
    }
  } finally {
    await f.teardown();
  }
});

test('readTraceTree 遵守深度与节点上限，非法选项直接报错', { skip }, async () => {
  const f = await fixture();
  try {
    const root = await submit(f, '深度根');
    const rootClaim = await f.tasks.claim(4000);
    assert.ok(rootClaim);
    const child = (await f.tasks.delegate(rootClaim, {
      key: 'trace-depth-child', title: '一层子任务', input: {},
    }, workflow)).id;
    assert.equal(await f.tasks.finish(rootClaim, {
      output: { artifactId: 'artifact-root', sha256: sha('root') },
    }), true);

    // 子任务在运行中再委派出孙任务，形成深度 2。
    const childClaim = await f.tasks.claim(4000);
    assert.ok(childClaim);
    assert.equal(childClaim.taskId, child);
    const grandchild = (await f.tasks.delegate(childClaim, {
      key: 'trace-depth-grandchild', title: '二层孙任务', input: {},
    }, workflow)).id;
    assert.equal(await f.tasks.finish(childClaim, {
      output: { artifactId: 'artifact-child', sha256: sha('child') },
    }), true);

    const full = await f.tree.readTraceTree(root);
    assert.deepEqual(full.nodes.map(node => [node.taskId, node.depth]), [
      [root, 0], [child, 1], [grandchild, 2],
    ]);

    const shallow = await f.tree.readTraceTree(root, { maxDepth: 1 });
    assert.deepEqual(shallow.nodes.map(node => node.taskId), [root, child]);

    const single = await f.tree.readTraceTree(root, { maxNodes: 1 });
    assert.deepEqual(single.nodes.map(node => node.taskId), [root]);
    assert.deepEqual(single.externalReceipts, []);
    assert.deepEqual(single.costSummary, {
      estimatedRoutingCostMinor: 0,
      ledgerReservedMinor: 0,
      ledgerSettledMinor: 0,
      externalOperationCount: 0,
      approvalCount: 0,
      pendingApprovalCount: 0,
    });

    await assert.rejects(f.tree.readTraceTree(root, { maxDepth: 0 }), /最大深度/);
    await assert.rejects(f.tree.readTraceTree(root, { maxNodes: 1.5 }), /节点上限/);
  } finally {
    await f.teardown();
  }
});

test('readTraceTree 对无共享上下文与无外部操作的任务优雅返回，根缺失抛 TaskMissing', { skip }, async () => {
  const f = await fixture();
  try {
    const solo = await submit(f, '孤立任务', { objective: '无关联键也要能回读', acceptance: ['返回空数组'] });
    const snapshot = await f.tree.readTraceTree(solo);
    assert.equal(snapshot.nodes.length, 1);
    const node = snapshot.nodes[0]!;
    assert.equal(node.taskId, solo);
    assert.equal(node.parentTaskId, null);
    assert.equal(node.depth, 0);
    assert.deepEqual(node.goal, { objective: '无关联键也要能回读', acceptance: ['返回空数组'] });
    assert.equal(node.delivery, null);
    assert.equal(node.routing, null);
    assert.deepEqual(node.codeArtifacts, {
      commitSha: null, branch: null, reviewReadyToMerge: null, p0Count: null,
    });
    assert.deepEqual(node.approvals, []);
    assert.deepEqual(node.operationKeys, []);
    assert.equal(node.stepCount, 1);
    assert.equal(node.eventCount, 1);
    assert.deepEqual(snapshot.externalReceipts, []);
    assert.deepEqual(snapshot.costSummary, {
      estimatedRoutingCostMinor: 0,
      ledgerReservedMinor: 0,
      ledgerSettledMinor: 0,
      externalOperationCount: 0,
      approvalCount: 0,
      pendingApprovalCount: 0,
    });

    await assert.rejects(f.tree.readTraceTree(randomUUID()), TaskMissing);
    await assert.rejects(f.tree.readTraceTree('not-a-task-id'), TaskMissing);
  } finally {
    await f.teardown();
  }
});
