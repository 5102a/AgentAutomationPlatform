import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../src/postgres/migrate.ts';
import {
  ContextAccessDenied,
  ContextMissing,
  PgSharedContext,
  type ContextReadPrincipal,
} from '../src/postgres/context.ts';
import {
  ApprovalConflict,
  ApprovalMissing,
  PgApprovals,
} from '../src/postgres/approvals.ts';
import { expectedMigrationVersions } from './support/migrations.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

interface Fixture {
  readonly schema: string;
  readonly admin: pg.Pool;
  readonly pools: pg.Pool[];
  connect(): pg.Pool;
  teardown(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  if (!url) {
    throw new Error('AAP_TEST_DATABASE_URL 未设置。');
  }
  const connectionString = url;
  const schema = `aap_ctx_app_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pools: pg.Pool[] = [];
  return {
    schema,
    admin,
    pools,
    connect() {
      const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
      pools.push(pool);
      return pool;
    },
    async teardown() {
      await Promise.all(pools.splice(0).map(pool => pool.end()));
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    },
  };
}

test('全部迁移已登记且 010_shared_context_and_approvals.sql 幂等应用', { skip }, async () => {
  const f = await fixture();
  const pool = f.connect();
  try {
    await migrate(pool);
    await migrate(pool);

    const { rows } = await pool.query<{ version: number; sha256: string }>(
      'SELECT version, sha256 FROM schema_migrations ORDER BY version',
    );
    // 版本序列取自 migrations/ 目录本身：迁移只追加，后续新增 017/018 无需改本断言。
    assert.deepEqual(rows.map(row => row.version), await expectedMigrationVersions());
    const latest = rows.at(-1);
    assert.ok(latest);
    assert.match(latest.sha256, /^[0-9a-f]{64}$/);

    for (const table of ['shared_contexts', 'approval_requests', 'tasks', 'rsi_experiments']) {
      const { rows: [probe] } = await pool.query<{ present: string | null }>(
        'SELECT to_regclass($1::text)::text AS present',
        [table],
      );
      assert.equal(probe?.present, table, table);
    }

    // 校验 010 表级 CHECK 约束生效。
    await assert.rejects(
      pool.query(`
        INSERT INTO shared_contexts(id, scope, scope_id, project_id, key, version, payload, visibility)
        VALUES ('bad-scope', 'global', 'x', 'proj-1', 'k', 1, '{}'::jsonb, 'scoped')
      `),
      /shared_contexts/,
    );
    await assert.rejects(
      pool.query(`
        INSERT INTO shared_contexts(id, scope, scope_id, project_id, key, version, payload, visibility)
        VALUES ('bad-ver', 'task', 'task-1', 'proj-1', 'k', 0, '{}'::jsonb, 'scoped')
      `),
      /shared_contexts/,
    );
    await assert.rejects(
      pool.query(`
        INSERT INTO approval_requests(id, idempotency_key, task_id, task_version, kind, title, reason)
        VALUES ('bad-kind', 'idem-bad', 'task-1', 1, 'unknown_kind', 't', 'r')
      `),
      /approval_requests/,
    );
  } finally {
    await f.teardown();
  }
});

test('PgSharedContext 版本自增、私有草稿拦截与两级权限围栏', { skip }, async () => {
  const f = await fixture();
  const pool = f.connect();
  const peer = f.connect();
  try {
    await migrate(pool);
    const store = new PgSharedContext(pool);
    const peerStore = new PgSharedContext(peer);

    // 1. 隐私草稿与非法负载校验。
    await assert.rejects(
      store.writeContext({
        scope: 'task',
        scopeId: 'task-a1',
        projectId: 'proj-alpha',
        key: 'handoff_summary',
        payload: { privateDraft: true, text: 'secret' },
      }),
      /privateDraft/,
    );
    await assert.rejects(
      store.writeContext({
        scope: 'task',
        scopeId: 'task-a1',
        projectId: 'proj-alpha',
        key: 'handoff_summary',
        payload: { nested: { privateDraft: true } },
      }),
      /privateDraft/,
    );
    await assert.rejects(
      store.writeContext({
        scope: 'task',
        scopeId: 'task-a1',
        projectId: 'proj-alpha',
        key: 'handoff_summary',
        payload: { _private: { note: 'internal' }, ok: true },
      }),
      /_private/,
    );
    await assert.rejects(
      store.writeContext({
        scope: 'task',
        scopeId: 'task-a1',
        projectId: 'proj-alpha',
        key: 'handoff_summary',
        payload: { scratchpad: 'chain-of-thought' },
      }),
      /scratchpad/,
    );
    await assert.rejects(
      store.writeContext({
        scope: 'task',
        scopeId: 'task-a1',
        projectId: 'proj-alpha',
        key: 'handoff_summary',
        payload: ['not-an-object'] as unknown as Record<string, unknown>,
      }),
      /纯 JSON 对象/,
    );

    // 2. 同 (scope, scope_id, key) 顺序与并发写入均严格自增版本号。
    const v1 = await store.writeContext({
      scope: 'project',
      scopeId: 'proj-alpha',
      projectId: 'proj-alpha',
      key: 'acceptance_criteria',
      authorTaskId: 'task-a1',
      payload: { versionNote: 'first', privateDraft: false },
    });
    assert.equal(v1.version, 1);
    assert.equal(v1.visibility, 'scoped');

    const [concurrentA, concurrentB] = await Promise.all([
      store.writeContext({
        scope: 'project',
        scopeId: 'proj-alpha',
        projectId: 'proj-alpha',
        key: 'acceptance_criteria',
        authorTaskId: 'task-a1',
        payload: { versionNote: 'concurrent-a' },
      }),
      peerStore.writeContext({
        scope: 'project',
        scopeId: 'proj-alpha',
        projectId: 'proj-alpha',
        key: 'acceptance_criteria',
        authorTaskId: 'task-a2',
        payload: { versionNote: 'concurrent-b' },
      }),
    ]);
    assert.deepEqual([concurrentA.version, concurrentB.version].sort((a, b) => a - b), [2, 3]);

    // 3. 构造同项目、跨任务与跨项目上下文数据，验证两级权限围栏。
    const ctxA1Scoped = await store.writeContext({
      scope: 'task',
      scopeId: 'task-a1',
      projectId: 'proj-alpha',
      key: 'decision',
      authorTaskId: 'task-a1',
      payload: { secretDecision: 'only-a1' },
      visibility: 'scoped',
    });
    const ctxA1Shared = await store.writeContext({
      scope: 'task',
      scopeId: 'task-a1',
      projectId: 'proj-alpha',
      key: 'handoff_summary',
      authorTaskId: 'task-a1',
      payload: { summary: 'shared-within-alpha' },
      visibility: 'project_shared',
    });
    const ctxA2Self = await store.writeContext({
      scope: 'task',
      scopeId: 'task-a2',
      projectId: 'proj-alpha',
      key: 'artifact_ref',
      authorTaskId: 'task-a2',
      payload: { ref: 'self-a2' },
    });
    const ctxUpstream = await store.writeContext({
      scope: 'task',
      scopeId: 'task-upstream',
      projectId: 'proj-alpha',
      key: 'handoff_summary',
      authorTaskId: 'task-upstream',
      payload: { from: 'upstream' },
      visibility: 'scoped',
    });
    const ctxProjBeta = await store.writeContext({
      scope: 'project',
      scopeId: 'proj-beta',
      projectId: 'proj-beta',
      key: 'acceptance_criteria',
      authorTaskId: 'task-b1',
      payload: { project: 'beta' },
    });
    const ctxB1Shared = await store.writeContext({
      scope: 'task',
      scopeId: 'task-b1',
      projectId: 'proj-beta',
      key: 'handoff_summary',
      authorTaskId: 'task-b1',
      payload: { summary: 'shared-within-beta' },
      visibility: 'project_shared',
    });
    const ctxB1Scoped = await store.writeContext({
      scope: 'task',
      scopeId: 'task-b1',
      projectId: 'proj-beta',
      key: 'decision',
      authorTaskId: 'task-b1',
      payload: { secretDecision: 'only-b1' },
      visibility: 'scoped',
    });

    const principalA2: ContextReadPrincipal = {
      taskId: 'task-a2',
      projectId: 'proj-alpha',
      authorizedUpstreamTaskIds: ['task-upstream'],
    };

    const visibleAll = await store.readAuthorizedContexts(principalA2);
    const visibleIds = new Set(visibleAll.map(item => item.id));
    for (const allowedId of [v1.id, concurrentA.id, concurrentB.id, ctxA1Shared.id, ctxA2Self.id, ctxUpstream.id]) {
      assert.equal(visibleIds.has(allowedId), true, `应允许读取 ${allowedId}`);
    }
    for (const forbiddenId of [ctxA1Scoped.id, ctxProjBeta.id, ctxB1Shared.id, ctxB1Scoped.id]) {
      assert.equal(visibleIds.has(forbiddenId), false, `严禁越权返回 ${forbiddenId}`);
    }

    // latestOnly 仅返回每组 (scope, scope_id, key) 的最新版本。
    const latestProjectCriteria = await store.readAuthorizedContexts(principalA2, {
      scope: 'project',
      key: 'acceptance_criteria',
      latestOnly: true,
    });
    assert.equal(latestProjectCriteria.length, 1);
    assert.equal(latestProjectCriteria[0]?.version, 3);

    // assertCanReadContext 放行合法读取，拦截越权跨任务与跨项目读取。
    assert.equal((await store.assertCanReadContext(principalA2, v1.id)).id, v1.id);
    assert.equal((await store.assertCanReadContext(principalA2, ctxA2Self.id)).id, ctxA2Self.id);
    assert.equal((await store.assertCanReadContext(principalA2, ctxA1Shared.id)).id, ctxA1Shared.id);
    assert.equal((await store.assertCanReadContext(principalA2, ctxUpstream.id)).id, ctxUpstream.id);

    await assert.rejects(
      store.assertCanReadContext(principalA2, ctxA1Scoped.id),
      ContextAccessDenied,
      '未共享的其他任务上下文必须拦截',
    );
    await assert.rejects(
      store.assertCanReadContext(principalA2, ctxProjBeta.id),
      ContextAccessDenied,
      '跨项目共享上下文必须拦截',
    );
    await assert.rejects(
      store.assertCanReadContext(principalA2, ctxB1Shared.id),
      ContextAccessDenied,
      '跨项目 project_shared 任务上下文必须拦截',
    );
    await assert.rejects(
      store.assertCanReadContext(principalA2, ctxB1Scoped.id),
      ContextAccessDenied,
      '跨项目任务上下文必须拦截',
    );
    await assert.rejects(
      store.assertCanReadContext(principalA2, 'missing-context-id'),
      ContextMissing,
    );
  } finally {
    await f.teardown();
  }
});

test('PgApprovals 幂等创建、冲突拦截、待审队列、终态不可篡改与 assertApproved 硬门禁', { skip }, async () => {
  const f = await fixture();
  const pool = f.connect();
  try {
    await migrate(pool);
    const approvals = new PgApprovals(pool);

    // 1. 幂等创建与冲突键拦截。
    const first = await approvals.requestApproval({
      id: 'appr-001',
      idempotencyKey: 'appr-key-1',
      taskId: 'task-1',
      taskVersion: 1,
      kind: 'external_action',
      title: '发布外部视频',
      reason: '需要人工确认外部发布副作用',
      payload: { channel: 'demo', amount: 100 },
    });
    assert.equal(first.created, true);
    assert.equal(first.record.status, 'pending');
    assert.equal(first.record.decidedAt, null);

    // 同键同核心负载（字段顺序不同）幂等重放。
    const replay = await approvals.requestApproval({
      idempotencyKey: 'appr-key-1',
      taskId: 'task-1',
      taskVersion: 1,
      kind: 'external_action',
      title: '发布外部视频',
      reason: '需要人工确认外部发布副作用',
      payload: { amount: 100, channel: 'demo' },
    });
    assert.equal(replay.created, false);
    assert.equal(replay.record.id, first.record.id);

    // 同键不同任务 / 类型 / 负载被拒绝。
    await assert.rejects(
      approvals.requestApproval({
        idempotencyKey: 'appr-key-1',
        taskId: 'task-2',
        taskVersion: 1,
        kind: 'external_action',
        title: '发布外部视频',
        reason: '需要人工确认外部发布副作用',
        payload: { channel: 'demo', amount: 100 },
      }),
      ApprovalConflict,
    );
    await assert.rejects(
      approvals.requestApproval({
        idempotencyKey: 'appr-key-1',
        taskId: 'task-1',
        taskVersion: 1,
        kind: 'budget',
        title: '发布外部视频',
        reason: '需要人工确认外部发布副作用',
        payload: { channel: 'demo', amount: 100 },
      }),
      ApprovalConflict,
    );
    await assert.rejects(
      approvals.requestApproval({
        idempotencyKey: 'appr-key-1',
        taskId: 'task-1',
        taskVersion: 1,
        kind: 'external_action',
        title: '发布外部视频',
        reason: '需要人工确认外部发布副作用',
        payload: { channel: 'demo', amount: 200 },
      }),
      ApprovalConflict,
    );

    const second = await approvals.requestApproval({
      id: 'appr-002',
      idempotencyKey: 'appr-key-2',
      taskId: 'task-1',
      taskVersion: 2,
      kind: 'budget',
      title: '追加渲染预算',
      reason: '高分辨率渲染超出默认额度',
      payload: { deltaMinor: 500 },
    });
    const third = await approvals.requestApproval({
      id: 'appr-003',
      idempotencyKey: 'appr-key-3',
      taskId: 'task-2',
      taskVersion: 1,
      kind: 'direction',
      title: '确认分支方向',
      reason: '存在两个架构方案',
    });

    // 2. 待审队列按创建时间升序返回，按任务查询正确，不存在记录抛 ApprovalMissing。
    const pending = await approvals.listPending();
    assert.deepEqual(pending.map(item => item.id), [first.record.id, second.record.id, third.record.id]);
    assert.equal((await approvals.listPending(2)).length, 2);

    const byTask1 = await approvals.listByTask('task-1');
    assert.equal(byTask1.length, 2);
    assert.equal(byTask1[0]?.id, second.record.id);
    assert.equal(byTask1[1]?.id, first.record.id);

    await assert.rejects(approvals.readApproval('approval-missing'), ApprovalMissing);

    // 3. pending 状态下 assertApproved 必须拦截。
    await assert.rejects(approvals.assertApproved(first.record.id), ApprovalConflict);
    await assert.rejects(approvals.assertApproved(first.record.id, 'task-1'), ApprovalConflict);

    // 4. 批准后幂等重放返回原记录，禁止篡改终态或决定人/备注。
    const approved = await approvals.decideApproval(first.record.id, {
      status: 'approved',
      decisionBy: 'operator-alice',
      decisionNote: '已核对产物，允许执行',
    });
    assert.equal(approved.status, 'approved');
    assert.equal(approved.decisionBy, 'operator-alice');
    assert.equal(approved.decisionNote, '已核对产物，允许执行');
    assert.ok(approved.decidedAt !== null);

    const approvedReplay = await approvals.decideApproval(first.record.id, {
      status: 'approved',
      decisionBy: 'operator-alice',
      decisionNote: '已核对产物，允许执行',
    });
    assert.equal(approvedReplay.decidedAt, approved.decidedAt);

    await assert.rejects(
      approvals.decideApproval(first.record.id, {
        status: 'rejected',
        decisionBy: 'operator-alice',
        decisionNote: '已核对产物，允许执行',
      }),
      ApprovalConflict,
    );
    await assert.rejects(
      approvals.decideApproval(first.record.id, {
        status: 'approved',
        decisionBy: 'operator-bob',
        decisionNote: '已核对产物，允许执行',
      }),
      ApprovalConflict,
    );
    await assert.rejects(
      approvals.decideApproval(first.record.id, {
        status: 'approved',
        decisionBy: 'operator-alice',
        decisionNote: '篡改备注',
      }),
      ApprovalConflict,
    );

    // 5. assertApproved 仅放行已批准且任务匹配的请求。
    assert.equal((await approvals.assertApproved(first.record.id)).id, first.record.id);
    assert.equal((await approvals.assertApproved(first.record.id, 'task-1')).id, first.record.id);
    await assert.rejects(
      approvals.assertApproved(first.record.id, 'task-wrong'),
      ApprovalConflict,
      '任务 ID 不匹配必须拦截',
    );

    // 6. rejected 与 cancelled 终态均移出待审队列、不可逆转，且 assertApproved 拒绝放行。
    const rejected = await approvals.decideApproval(second.record.id, {
      status: 'rejected',
      decisionBy: 'operator-alice',
      decisionNote: '超出预算红线',
    });
    assert.equal(rejected.status, 'rejected');
    await assert.rejects(
      approvals.decideApproval(second.record.id, {
        status: 'approved',
        decisionBy: 'operator-alice',
      }),
      ApprovalConflict,
    );
    await assert.rejects(approvals.assertApproved(second.record.id, 'task-1'), ApprovalConflict);

    const cancelled = await approvals.decideApproval(third.record.id, {
      status: 'cancelled',
      decisionBy: 'system',
    });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.decisionNote, null);
    await assert.rejects(approvals.assertApproved(third.record.id, 'task-2'), ApprovalConflict);

    assert.deepEqual(await approvals.listPending(), []);
  } finally {
    await f.teardown();
  }
});

test('PgSharedContext Phase 1：血缘字段、类型过滤、原子失效链、重跑批量失效与删除 CRUD', { skip }, async () => {
  const f = await fixture();
  try {
    const pool = f.connect();
    await migrate(pool);
    const store = new PgSharedContext(pool);
    const principal: ContextReadPrincipal = {
      taskId: 'task-reader',
      projectId: 'proj-lineage',
    };

    const v1 = await store.writeContext({
      scope: 'project',
      scopeId: 'proj-lineage',
      projectId: 'proj-lineage',
      key: 'db_policy',
      authorTaskId: 'task-old',
      visibility: 'project_shared',
      kind: 'fact',
      evidenceLineage: { sourceTaskId: 'task-old', artifactSha: 'a'.repeat(64) },
      payload: { rule: 'legacy' },
    });
    assert.equal(v1.kind, 'fact');
    assert.equal(v1.evidenceLineage.artifactSha, 'a'.repeat(64));
    assert.equal(v1.supersededBy, null);

    // 写入新版本并原子替代 v1
    const v2 = await store.writeContext({
      scope: 'project',
      scopeId: 'proj-lineage',
      projectId: 'proj-lineage',
      key: 'db_policy',
      authorTaskId: 'task-new',
      visibility: 'project_shared',
      kind: 'decision',
      evidenceLineage: { sourceTaskId: 'task-new', derivedFromContextIds: [v1.id] },
      supersedesContextId: v1.id,
      payload: { rule: 'append-only' },
    });

    const active = await store.readAuthorizedContexts(principal);
    assert.equal(active.some(c => c.id === v1.id), false, '默认读取应过滤已失效记录');
    assert.equal(active.some(c => c.id === v2.id), true);

    const withSuperseded = await store.readAuthorizedContexts(principal, { includeSuperseded: true });
    assert.equal(withSuperseded.find(c => c.id === v1.id)?.supersededBy, v2.id);

    const decisions = await store.readAuthorizedContexts(principal, { kind: 'decision' });
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0]?.id, v2.id);

    // 模拟上游重跑：按作者任务批量失效
    const invalidatedCount = await store.supersedeByAuthorTasks(['task-new'], 'rerun:task-new:v2');
    assert.equal(invalidatedCount, 1);
    assert.equal((await store.readAuthorizedContexts(principal)).length, 0);

    // 手工 supersede 与 delete
    const neg = await store.writeContext({
      scope: 'project',
      scopeId: 'proj-lineage',
      projectId: 'proj-lineage',
      key: 'approval_rejected:direction:appr-1',
      authorTaskId: 'task-x',
      visibility: 'project_shared',
      kind: 'negative_constraint',
      evidenceLineage: { sourceTaskId: 'task-x', approvalId: 'appr-1', reason: '超出预算' },
      payload: { reason: '超出预算' },
    });
    const supNeg = await store.supersedeContext(neg.id, 'resolved-by-v3');
    assert.equal(supNeg.supersededBy, 'resolved-by-v3');
    const delRes = await store.deleteContext(neg.id);
    assert.equal(delRes.deleted, true);
    await assert.rejects(store.assertCanReadContext(principal, neg.id), ContextMissing);
  } finally {
    await f.teardown();
  }
});
