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

async function submit(
  f: Fixture,
  title: string,
  goal?: { objective: string; acceptance: string[]; constraints?: string[] },
  input?: JsonObject,
) {
  const id = randomUUID();
  await f.tasks.submit(id, { title, input: input ?? { seed: title }, ...(goal ? { goal } : {}) }, workflow);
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
    // 完整链路没有任何缺口，也不得凭空标 truncated。
    assert.equal(full.truncated, false);
    assert.deepEqual(full.gaps, []);

    const shallow = await f.tree.readTraceTree(root, { maxDepth: 1 });
    assert.deepEqual(shallow.nodes.map(node => node.taskId), [root, child]);
    // 截断绝不静默：深度用满且确有更下层子任务时必须置 truncated 并如实记录缺口。
    assert.equal(shallow.truncated, true);
    assert.deepEqual(shallow.gaps.map(gap => [gap.kind, gap.taskId]), [
      ['depth_truncated', child],
    ]);

    const single = await f.tree.readTraceTree(root, { maxNodes: 1 });
    assert.deepEqual(single.nodes.map(node => node.taskId), [root]);
    assert.equal(single.truncated, true);
    assert.deepEqual(single.gaps.map(gap => [gap.kind, gap.taskId]), [
      ['nodes_truncated', root],
    ]);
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
    // 高基数防护：超过硬上限的请求直接拒绝，不做无界扫描。
    await assert.rejects(f.tree.readTraceTree(root, { maxDepth: 17 }), /最大深度/);
    await assert.rejects(f.tree.readTraceTree(root, { maxNodes: 201 }), /节点上限/);
    await assert.rejects(f.tree.readTraceTree(root, { maxNodes: 5000 }), /节点上限/);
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
    assert.equal(snapshot.truncated, false);
    assert.deepEqual(snapshot.gaps, []);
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

// 缺口如实记录：非法路由载荷、查无账本记录的 operationKey 必须进 gaps，绝不当成「没有」。
test('readTraceTree 把非法路由载荷与缺失账本记录如实记进 gaps，不编造空对象', { skip }, async () => {
  const f = await fixture();
  try {
    const root = await submit(f, '缺口根');
    const rootClaim = await f.tasks.claim(4000);
    assert.ok(rootClaim);
    assert.equal(rootClaim.taskId, root);
    assert.equal(await f.tasks.finish(rootClaim, {
      output: { artifactId: 'artifact-gap-root', sha256: sha('gap-root') },
    }), true);

    // 唯一一条 routing_decision 结构非法：路由摘要必须为空，同时留下 invalid_routing_payload 缺口。
    await f.context.writeContext({
      scope: 'task',
      scopeId: root,
      projectId: 'proj-gap',
      key: 'routing_decision',
      authorTaskId: root,
      visibility: 'project_shared',
      payload: { schema: 'lead-routing-decision-v1', rootTaskId: root, profile: 'balanced' },
    });
    // 一个合法的操作键（有账本记录）与一个只在上下文里声明的操作键（查无记录）。
    const authorization = {
      authorizationId: 'gap-auth-1',
      subject: 'agent',
      action: 'acp.confirm-cut',
      scope: 'acp:gap-1',
      budgetAccount: 'gap-acct',
    };
    await f.ledger.openBudget('gap-acct', 500);
    await f.ledger.grant(authorization);
    await f.ledger.reserve({ ...authorization, key: 'op-gap-known', amountMinor: 70 });
    await f.context.writeContext({
      scope: 'task',
      scopeId: root,
      projectId: 'proj-gap',
      key: 'handoff_summary',
      authorTaskId: root,
      visibility: 'project_shared',
      payload: {
        schema: 'lead-handoff-summary-v1',
        rootTaskId: root,
        operationKeys: ['op-gap-known', 'op-gap-phantom'],
      },
    });

    const snapshot = await f.tree.readTraceTree(root);
    const node = snapshot.nodes[0]!;
    assert.equal(node.routing, null);
    assert.deepEqual(node.operationKeys, ['op-gap-known', 'op-gap-phantom']);

    // 缺口按 kind / taskId / detail 确定性排序。
    assert.deepEqual(snapshot.gaps.map(gap => [gap.kind, gap.taskId]), [
      ['invalid_routing_payload', root],
      ['missing_ledger_operation', root],
    ]);
    assert.match(snapshot.gaps[0]!.detail, /routing_decision/);
    assert.equal(
      snapshot.gaps[1]!.detail,
      '声明的 operationKey op-gap-phantom 在 ledger_operations 中查无记录。',
    );
    // 只有查无记录的那个键不被采信；账本里有记录的照常回执。
    assert.deepEqual(snapshot.externalReceipts.map(receipt => receipt.key), ['op-gap-known']);
    // 非截断类缺口不改 truncated 语义。
    assert.equal(snapshot.truncated, false);
    // 回读稳定：同一份状态得到逐字节相同的 gaps。
    assert.equal(JSON.stringify((await f.tree.readTraceTree(root)).gaps), JSON.stringify(snapshot.gaps));
  } finally {
    await f.teardown();
  }
});

// 高基数无界读防护：单节点事件数超过受控窗口时只回读最新窗口，事件总数仍精确，且如实记缺口。
test('readTraceTree 对高基数事件只回读受控窗口并把窗口缺口写进 gaps', { skip }, async () => {
  const f = await fixture();
  try {
    const root = await submit(f, '事件洪泛根');
    // 260 条事件里只有最早那条声明 operationKey：它落在最新 200 条窗口之外。
    for (let index = 0; index < 260; index += 1) {
      await appendEvent(f, root, 1, 'flood', index === 0 ? { operationKey: 'op-oldest' } : { index });
    }

    const snapshot = await f.tree.readTraceTree(root);
    const node = snapshot.nodes[0]!;
    // 事件总数用 COUNT(*) 精确统计，不受窗口影响。
    assert.equal(node.eventCount, 261);
    assert.deepEqual(node.operationKeys, []);
    assert.equal(snapshot.truncated, true);
    assert.deepEqual(snapshot.gaps, [{
      kind: 'events_truncated',
      taskId: root,
      detail: '共 261 条事件，只回读了最新 200 条事件负载里的 operationKey。',
    }]);
    assert.deepEqual(snapshot.externalReceipts, []);
  } finally {
    await f.teardown();
  }
});

// P1-8：别的项目伪造 payload.rootTaskId 与 operationKey，绝不能注入当前树的回执与成本。
test('readTraceTree 不采信跨项目或未归属的 rootTaskId 声明', { skip }, async () => {
  const f = await fixture();
  try {
    // 服务端落库的 rootTaskId 与 projectId 是权威来源：伪造上下文改不动它们。
    const root = await submit(f, '隔离根', undefined, { seed: 'isolated', projectId: 'proj-mine' });
    const rootClaim = await f.tasks.claim(4000);
    assert.ok(rootClaim);
    assert.equal(rootClaim.taskId, root);
    assert.equal(await f.tasks.finish(rootClaim, {
      output: { artifactId: 'artifact-isolated', sha256: sha('isolated') },
    }), true);
    // 抢跑注入：别的项目把 scope_id 写成当前根任务 ID，并故意抢在真实上下文之前落库，
    // 试图成为「最早写入」的归属证据。总以为真的项目会先落库？这里就让它后落库。
    await f.context.writeContext({
      scope: 'task',
      scopeId: root,
      projectId: 'proj-foreign-prepopulated',
      key: 'handoff_summary',
      authorTaskId: root,
      visibility: 'project_shared',
      payload: { operationKey: 'op-prepopulated' },
    });
    // 当前树真正的项目归属，以及一条真实账本记录。
    await f.context.writeContext({
      scope: 'task',
      scopeId: root,
      projectId: 'proj-mine',
      key: 'handoff_summary',
      authorTaskId: root,
      visibility: 'project_shared',
      payload: { schema: 'lead-handoff-summary-v1', rootTaskId: root, operationKey: 'op-mine-1' },
    });
    const mine = {
      authorizationId: 'iso-auth-mine',
      subject: 'agent',
      action: 'acp.confirm-cut',
      scope: 'acp:mine',
      budgetAccount: 'iso-acct-mine',
    };
    await f.ledger.openBudget('iso-acct-mine', 1000);
    await f.ledger.grant(mine);
    await f.ledger.reserve({ ...mine, key: 'op-mine-1', amountMinor: 120 });

    // 另一项目：伪造 rootTaskId=当前根任务，携带自己的 operationKey 与账本金额。
    const foreign = {
      authorizationId: 'iso-auth-foreign',
      subject: 'agent',
      action: 'acp.confirm-cut',
      scope: 'acp:foreign',
      budgetAccount: 'iso-acct-foreign',
    };
    await f.ledger.openBudget('iso-acct-foreign', 9999);
    await f.ledger.grant(foreign);
    await f.ledger.reserve({ ...foreign, key: 'op-foreign-1', amountMinor: 5000 });
    await f.context.writeContext({
      scope: 'task',
      scopeId: randomUUID(),
      projectId: 'proj-foreign',
      key: 'handoff_summary',
      authorTaskId: root,
      visibility: 'project_shared',
      payload: {
        schema: 'lead-handoff-summary-v1',
        rootTaskId: root,
        operationKey: 'op-foreign-1',
        codeArtifacts: { commitSha: 'f'.repeat(40), branch: 'feat/foreign' },
      },
    });
    // 同一项目里的另一个无关任务同样伪造 rootTaskId：它虽然同项目，但并不归属本树。
    await f.context.writeContext({
      scope: 'task',
      scopeId: randomUUID(),
      projectId: 'proj-mine',
      key: 'handoff_summary',
      authorTaskId: root,
      visibility: 'project_shared',
      payload: {
        schema: 'lead-handoff-summary-v1',
        rootTaskId: root,
        operationKey: 'op-foreign-1',
        codeArtifacts: { commitSha: 'e'.repeat(40), branch: 'feat/same-project-stranger' },
      },
    });
    // 最阴的一种：别的项目直接把 scope_id 写成当前根任务 ID，想混进「节点自己写的上下文」。
    await f.context.writeContext({
      scope: 'task',
      scopeId: root,
      projectId: 'proj-foreign-scope',
      key: 'handoff_summary',
      authorTaskId: root,
      visibility: 'project_shared',
      payload: {
        schema: 'lead-handoff-summary-v1',
        rootTaskId: root,
        operationKey: 'op-foreign-scope-1',
        codeArtifacts: { commitSha: 'd'.repeat(40), branch: 'feat/foreign-scope' },
      },
    });

    const snapshot = await f.tree.readTraceTree(root);
    const node = snapshot.nodes[0]!;
    assert.deepEqual(node.operationKeys, ['op-mine-1']);
    assert.deepEqual(node.codeArtifacts, {
      commitSha: null, branch: null, reviewReadyToMerge: null, p0Count: null,
    });
    assert.deepEqual(snapshot.externalReceipts.map(receipt => receipt.key), ['op-mine-1']);
    assert.deepEqual(snapshot.costSummary, {
      estimatedRoutingCostMinor: 0,
      ledgerReservedMinor: 120,
      ledgerSettledMinor: 0,
      externalOperationCount: 1,
      approvalCount: 0,
      pendingApprovalCount: 0,
    });
    // 泄露断言：伪造键与伪造提交 SHA 一个字都不能出现在序列化结果里。
    const serialized = JSON.stringify(snapshot);
    for (const forbidden of [
      'op-foreign-1', 'op-foreign-scope-1', 'op-prepopulated',
      'f'.repeat(40), 'e'.repeat(40), 'd'.repeat(40),
      'feat/foreign', 'feat/foreign-scope', 'feat/same-project-stranger',
    ]) {
      assert.equal(serialized.includes(forbidden), false, forbidden);
    }
    // 被拒采信的未归属声明如实进 gaps，而不是静默消失。
    assert.deepEqual(snapshot.gaps.map(gap => gap.kind), ['unattributed_context']);
    assert.equal(snapshot.truncated, false);
  } finally {
    await f.teardown();
  }
});
