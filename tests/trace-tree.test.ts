import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import type { JsonObject } from '@aap/core';
import { PgApprovals } from '../src/postgres/approvals.ts';
import { PgSharedContext } from '../src/postgres/context.ts';
import { PgLedger } from '../src/postgres/ledger.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks, stepDeferral, TaskMissing, type Workflow } from '../src/postgres/tasks.ts';
import { PgTraceTree, type TraceTreeExternalReceipt } from '../src/postgres/trace-tree.ts';
import { exportTraceTreeToDevArchive } from '../src/rsi/archive.ts';
import { digestDevArchive } from '../src/rsi/digester.ts';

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
  flow: Workflow = workflow,
) {
  const id = randomUUID();
  await f.tasks.submit(id, { title, input: input ?? { seed: title }, ...(goal ? { goal } : {}) }, flow);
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

// Dogfood-3：评审结算是独立上下文（按 targetCommitSha 关联），必须正确回填到编码节点。
test('readTraceTree 按 targetCommitSha 把独立评审上下文回填到编码节点，跨项目不混入', { skip }, async () => {
  const f = await fixture();
  const reviewerWorkflow: Workflow = {
    key: 'agent.code-review.v1',
    steps: [{ key: 'work', capability: 'review.work', needs: [] }],
    deliveryStep: 'work',
  };
  try {
    const projectId = 'proj-self-hosting';
    const commitSha = 'a'.repeat(39) + '1';
    const commitShaB = 'c'.repeat(39) + '2';

    // 根任务：同项目内先落一条任务级上下文，锚定整棵树的项目归属。
    const root = await submit(f, '自举根', undefined, { projectId });
    await f.context.writeContext({
      scope: 'task', scopeId: root, projectId,
      key: 'handoff_summary', authorTaskId: root, visibility: 'project_shared',
      payload: { schema: 'lead-handoff-summary-v1', rootTaskId: root },
    });
    const rootClaim = await f.tasks.claim(4000);
    assert.ok(rootClaim);
    assert.equal(rootClaim.taskId, root);

    // 子任务 A：编码任务，交付 code_worktree_delivery 携带 commitSha（无评审字段）。
    const codeChildA = (await f.tasks.delegate(rootClaim, {
      key: 'code-1', title: '编码子任务A', input: { projectId },
    }, workflow)).id;
    // 子任务 B：编码任务，交付带 commitShaB，对应评审任务不在树内（验证按项目补查）。
    const codeChildB = (await f.tasks.delegate(rootClaim, {
      key: 'code-2', title: '编码子任务B', input: { projectId },
    }, workflow)).id;
    // 子任务 C：树内评审任务，工作流必须是 agent.code-review.v1。
    const reviewChild = (await f.tasks.delegate(rootClaim, {
      key: 'review-1', title: '树内评审', input: { projectId, targetCommitSha: commitSha },
    }, reviewerWorkflow)).id;
    // 子任务 D：无评审的编码任务，用于确认回填只按精确 SHA 命中。
    const bareCode = (await f.tasks.delegate(rootClaim, {
      key: 'code-3', title: '无评审编码', input: { projectId },
    }, workflow)).id;
    assert.equal(await f.tasks.finish(rootClaim, {
      output: { artifactId: 'artifact-root', sha256: sha('root') },
    }), true);

    // 编码子任务 A 完成，写 code_worktree_delivery（commitSha）。
    const claimA = await f.tasks.claim(4000);
    assert.equal(claimA?.taskId, codeChildA);
    assert.equal(await f.tasks.finish(claimA!, {
      output: { artifactId: 'artifact-code-a', sha256: sha('code-a') },
    }), true);
    await f.context.writeContext({
      scope: 'task', scopeId: codeChildA, projectId,
      key: 'code_worktree_delivery', authorTaskId: codeChildA, visibility: 'project_shared',
      payload: {
        schema: 'code-worktree-delivery-v1', projectId, commitSha, branch: 'feat/dogfood-a',
        baseSha: '0'.repeat(40), changedFiles: ['src/a.ts'], checksPassed: [],
      },
    });
    // 编码子任务 B 完成，写 commitShaB。
    const claimB = await f.tasks.claim(4000);
    assert.equal(claimB?.taskId, codeChildB);
    assert.equal(await f.tasks.finish(claimB!, {
      output: { artifactId: 'artifact-code-b', sha256: sha('code-b') },
    }), true);
    await f.context.writeContext({
      scope: 'task', scopeId: codeChildB, projectId,
      key: 'code_worktree_delivery', authorTaskId: codeChildB, visibility: 'project_shared',
      payload: {
        schema: 'code-worktree-delivery-v1', projectId, commitSha: commitShaB, branch: 'feat/dogfood-b',
        baseSha: '0'.repeat(40), changedFiles: ['src/b.ts'], checksPassed: [],
      },
    });

    // 树内评审任务完成并交付，写 code_review_delivery（按 targetCommitSha 关联，无 commitSha）。
    const reviewClaim = await f.tasks.claim(4000);
    assert.equal(reviewClaim?.taskId, reviewChild);
    assert.equal(await f.tasks.finish(reviewClaim!, {
      output: { artifactId: 'artifact-review', sha256: sha('review') },
    }), true);
    assert.equal(await f.tasks.decide(reviewChild, {
      version: 1, sha256: sha('review'), decision: 'accept',
    }), 'delivered');
    await f.context.writeContext({
      scope: 'task', scopeId: reviewChild, projectId,
      key: 'code_review_delivery', authorTaskId: reviewChild, visibility: 'project_shared',
      payload: {
        schema: 'code-review-delivery-v1', projectId, baseSha: '0'.repeat(40),
        targetCommitSha: commitSha, readyToMerge: true, p0Count: 0, p1Count: 1,
        findings: { p0: [], p1: [] }, changedFiles: ['src/a.ts'],
      },
    });

    // 无评审编码子任务先收口，避免它的可运行步骤抢在下面树外评审之前被领取。
    const bareClaim = await f.tasks.claim(4000);
    assert.equal(bareClaim?.taskId, bareCode);
    assert.equal(await f.tasks.finish(bareClaim!, {
      output: { artifactId: 'artifact-bare', sha256: sha('bare') },
    }), true);

    // 子任务 B 的评审是独立根任务（不在本树内）：验证按「同项目 + targetCommitSha」补查。
    const outsideReview = await submit(f, '树外评审', undefined,
      { projectId, targetCommitSha: commitShaB }, reviewerWorkflow);
    const outsideClaim = await f.tasks.claim(4000);
    assert.equal(outsideClaim?.taskId, outsideReview);
    assert.equal(await f.tasks.finish(outsideClaim!, {
      output: { artifactId: 'artifact-review-b', sha256: sha('review-b') },
    }), true);
    assert.equal(await f.tasks.decide(outsideReview, {
      version: 1, sha256: sha('review-b'), decision: 'accept',
    }), 'delivered');
    await f.context.writeContext({
      scope: 'task', scopeId: outsideReview, projectId,
      key: 'code_review_delivery', authorTaskId: outsideReview, visibility: 'project_shared',
      payload: {
        schema: 'code-review-delivery-v1', projectId, baseSha: '0'.repeat(40),
        targetCommitSha: commitShaB, readyToMerge: false, p0Count: 2, p1Count: 0,
        findings: { p0: [{ file: 'b.ts', reason: 'real' }], p1: [] }, changedFiles: ['src/b.ts'],
      },
    });

    // 跨项目评审：同 targetCommitSha、声称通过，但属于别项目——绝不能混入。
    const foreignReview = randomUUID();
    await f.pool.query(`
      INSERT INTO tasks(id, title, workflow, status)
      VALUES ($1::uuid, '外项目评审', 'agent.code-review.v1', 'delivered')
    `, [foreignReview]);
    await f.context.writeContext({
      scope: 'task', scopeId: foreignReview, projectId: 'proj-foreign',
      key: 'code_review_delivery', authorTaskId: foreignReview, visibility: 'project_shared',
      payload: {
        schema: 'code-review-delivery-v1', projectId: 'proj-foreign', baseSha: '0'.repeat(40),
        targetCommitSha: commitShaB, readyToMerge: true, p0Count: 0, p1Count: 0,
        findings: { p0: [], p1: [] }, changedFiles: [],
      },
    });
    // 同项目、同提交，但写入方不是评审任务（工作流不符）：身份核验必须拒绝。
    const fakeReviewer = randomUUID();
    await f.pool.query(`
      INSERT INTO tasks(id, title, workflow, status)
      VALUES ($1::uuid, '伪装评审', 'trace.single.v1', 'delivered')
    `, [fakeReviewer]);
    await f.context.writeContext({
      scope: 'task', scopeId: fakeReviewer, projectId,
      key: 'code_review_delivery', authorTaskId: fakeReviewer, visibility: 'project_shared',
      payload: {
        schema: 'code-review-delivery-v1', projectId, baseSha: '0'.repeat(40),
        targetCommitSha: commitShaB, readyToMerge: true, p0Count: 0, p1Count: 0,
        findings: { p0: [], p1: [] }, changedFiles: [],
      },
    });

    const snapshot = await f.tree.readTraceTree(root);
    // 路径 1（树内评审）：编码 A 的结论来自树内评审上下文。
    const nodeA = snapshot.nodes.find(node => node.taskId === codeChildA)!;
    assert.equal(nodeA.codeArtifacts.commitSha, commitSha);
    assert.equal(nodeA.codeArtifacts.reviewReadyToMerge, true);
    assert.equal(nodeA.codeArtifacts.p0Count, 0);
    // 评审任务自身的节点同样保留结论。
    const reviewNode = snapshot.nodes.find(node => node.taskId === reviewChild)!;
    assert.equal(reviewNode.codeArtifacts.reviewReadyToMerge, true);
    assert.equal(reviewNode.codeArtifacts.p0Count, 0);
    // 路径 2（树外评审，按项目+目标提交补查）：编码 B 拿到真实的不通过结论。
    const nodeB = snapshot.nodes.find(node => node.taskId === codeChildB)!;
    assert.equal(nodeB.codeArtifacts.commitSha, commitShaB);
    assert.equal(nodeB.codeArtifacts.reviewReadyToMerge, false);
    assert.equal(nodeB.codeArtifacts.p0Count, 2);
    // 跨项目「通过」与工作流不符的「通过」都不得把结论抬成 true。
    assert.equal(JSON.stringify(snapshot).includes('proj-foreign'), false);
    assert.equal(nodeB.codeArtifacts.reviewReadyToMerge, false);
    // 无评审的编码节点保持空结论，不凭空继承别的提交的评审。
    const bareNode = snapshot.nodes.find(node => node.taskId === bareCode)!;
    assert.deepEqual(bareNode.codeArtifacts, {
      commitSha: null, branch: null, reviewReadyToMerge: null, p0Count: null,
    });
    // 只读保证：回读稳定。
    assert.equal(JSON.stringify((await f.tree.readTraceTree(root)).nodes), JSON.stringify(snapshot.nodes));
  } finally {
    await f.teardown();
  }
});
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

test('执行耗时/重试/延期/LLM 成本投影 + 脱敏冻结输入 + 回流 RSI Digester 闭环', { skip }, async () => {
  const f = await fixture();
  const archiveRoot = await mkdtemp(join(tmpdir(), 'aap-trace-rsi-'));
  try {
    const twoStepWorkflow: Workflow = {
      key: 'trace.two-step.v1',
      steps: [
        { key: 'prepare', capability: 'trace.prepare', needs: [] },
        { key: 'execute', capability: 'trace.execute', needs: ['prepare'] },
      ],
      deliveryStep: 'execute',
    };
    const rootId = (await f.tasks.submit(
      randomUUID(),
      {
        title: 'Trace 三目标综合验证',
        input: {
          prompt: 'summarize /Users/alice/secret-repo/data.jsonl',
          apiKey: 'sk-live-secret-token-123456',
          dbUrl: 'postgres://user:pass@127.0.0.1:5432/prod',
          _private: { note: 'never leak' },
          draft: { privateDraft: true, text: 'hidden' },
          safeField: 'keep-me',
        },
        goal: { objective: '验证执行遥测、回放脱敏与 RSI 归档', acceptance: ['全部字段准确'] },
      },
      twoStepWorkflow,
    )).id;

    // 1. prepare 先延期一次，再被 reclaim 并成功完成（附带 LLM usage 与 effectiveCost）
    const c1 = await f.tasks.claim(60_000, 'worker-1');
    assert.ok(c1 && c1.key === 'prepare');
    await f.tasks.finish(c1, { error: stepDeferral('waiting_upstream', []) });

    const c2 = await f.tasks.claim(60_000, 'worker-1');
    assert.ok(c2 && c2.key === 'prepare' && c2.attempt === 2);
    await f.tasks.finish(c2, {
      output: {
        ok: true,
        effectiveCost: 0.0125,
        usage: { totalTokens: 1500 },
      },
    });

    // 2. execute 失败（带超时关键词，便于 Digester 聚类）
    const c3 = await f.tasks.claim(60_000, 'worker-1');
    assert.ok(c3 && c3.key === 'execute');
    await f.tasks.finish(c3, { error: 'command timed out while running /Users/alice/work/run.sh' });

    // 3. 验证 PgTraceTree 投影（默认不含 frozenInput）
    const plain = await f.tree.readTraceTree(rootId);
    assert.equal(plain.nodes.length, 1);
    const nodePlain = plain.nodes[0]!;
    assert.equal('frozenInput' in nodePlain, false);
    assert.equal(nodePlain.execution.retryCount, 1);
    assert.equal(nodePlain.execution.deferCount, 1);
    assert.equal(nodePlain.execution.failedStepCount, 1);
    assert.equal(nodePlain.execution.actualLlmCost, 0.0125);
    assert.equal(nodePlain.execution.totalTokens, 1500);
    assert.equal(nodePlain.execution.steps.length, 3);
    assert.equal(nodePlain.execution.steps[0]!.status, 'deferred');
    assert.equal(nodePlain.execution.steps[1]!.status, 'completed');
    assert.equal(nodePlain.execution.steps[2]!.status, 'failed');
    assert.equal(nodePlain.execution.steps[2]!.error?.includes('/Users/alice'), false);
    assert.equal(plain.executionSummary.retryCount, 1);
    assert.equal(plain.executionSummary.deferCount, 1);
    assert.equal(plain.executionSummary.failedStepCount, 1);
    assert.equal(plain.executionSummary.actualLlmCost, 0.0125);
    assert.equal(plain.executionSummary.totalTokens, 1500);

    // 4. 验证 includeInput=true 脱敏冻结输入
    const withInput = await f.tree.readTraceTree(rootId, { includeInput: true });
    const frozen = withInput.nodes[0]!.frozenInput;
    assert.ok(frozen);
    assert.equal(frozen.safeField, 'keep-me');
    assert.equal(frozen.apiKey, '[REDACTED]');
    assert.equal(frozen._private, '[REDACTED]');
    assert.equal(frozen.draft, '[REDACTED]');
    const frozenJson = JSON.stringify(frozen);
    assert.equal(frozenJson.includes('sk-live-secret-token-123456'), false);
    assert.equal(frozenJson.includes('postgres://user:pass'), false);
    assert.equal(frozenJson.includes('/Users/alice'), false);

    // 5. 验证回流 RSI Dev Archive → Digester 零改造直接消费
    const archivedPath = await exportTraceTreeToDevArchive(archiveRoot, withInput);
    assert.ok(existsSync(archivedPath));
    assert.equal(existsSync(join(archiveRoot, '_restricted')), false);
    const report = await digestDevArchive(archiveRoot);
    assert.equal(report.analyzedRuns, 1);
    assert.ok(report.failureClusters.some(c => c.category === 'timeout' && c.count >= 1));
    assert.ok(report.wastedStepsSummary.includes('超时'));
  } finally {
    await rm(archiveRoot, { recursive: true, force: true });
    await f.teardown();
  }
});
