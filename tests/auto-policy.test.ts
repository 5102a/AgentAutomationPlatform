import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { DEFAULT_GIT_AUTHORITY_ACTIONS } from '../src/execution/authority-adapters.ts';
import { DEFAULT_ACP_ALLOWED_ACTIONS } from '../src/execution/external-action.ts';
import { migrate } from '../src/postgres/migrate.ts';
import {
  AutoPolicyError,
  PgAutoPolicy,
  isIrreversibleSideEffect,
  type AutoReleaseVerdict,
} from '../src/postgres/auto-policy.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

const WORKFLOW = 'local.jsonl-summary.v1';
const ACTOR = 'tester';

interface Fixture {
  readonly schema: string;
  readonly admin: pg.Pool;
  readonly pool: pg.Pool;
  readonly policy: PgAutoPolicy;
  close(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  if (!url) throw new Error('AAP_TEST_DATABASE_URL 未设置。');
  const schema = `aap_auto_policy_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  await migrate(pool);
  return {
    schema,
    admin,
    pool,
    policy: new PgAutoPolicy(pool),
    async close() {
      await pool.end().catch(() => undefined);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    },
  };
}

/** 直接落一条 tasks 记录：连续达标按 updated_at 倒序扫描，因此时间由测试显式给定。 */
async function seedTask(
  pool: pg.Pool,
  status: string,
  updatedAt: string,
  workflow = WORKFLOW,
): Promise<string> {
  const id = randomUUID();
  await pool.query(`
    INSERT INTO tasks(id, title, workflow, status, updated_at)
    VALUES ($1, $2, $3, $4, $5::timestamptz)
  `, [id, `task-${status}`, workflow, status, updatedAt]);
  return id;
}

/**
 * 落一条计划与步骤：委派记录 `task_delegations.parent_step_id` 外键要求父任务确有计划步骤。
 * 交付步骤固定为 `work`，测试不领取步骤，因此不会影响连续达标计数。
 */
async function seedPlan(pool: pg.Pool, taskId: string): Promise<string> {
  await pool.query(
    "INSERT INTO plans(task_id, version, input, delivery_step) VALUES ($1, 1, '{}'::jsonb, 'work')",
    [taskId]);
  const stepId = randomUUID();
  await pool.query(
    "INSERT INTO steps(id, task_id, version, key, capability, position) VALUES ($1, $2, 1, 'work', 'test.work', 0)",
    [stepId, taskId]);
  return stepId;
}

/** 落一条父子委派：子任务必须已作为 tasks 行存在。 */
async function seedDelegation(
  pool: pg.Pool,
  parentId: string,
  parentStepId: string,
  childId: string,
  key = `deleg-${randomUUID()}`,
): Promise<void> {
  await pool.query(`
    INSERT INTO task_delegations(
      idempotency_key, parent_task_id, parent_version, parent_step_id, parent_attempt, child_task_id, request
    ) VALUES ($1, $2, 1, $3, 1, $4, '{}'::jsonb)
  `, [key, parentId, parentStepId, childId]);
}

/** 落一条人工审批：`kind` 只允许迁移 010 的枚举值。 */
async function seedApproval(
  pool: pg.Pool,
  taskId: string,
  kind: string,
  status = 'pending',
): Promise<string> {
  const id = randomUUID();
  await pool.query(`
    INSERT INTO approval_requests(id, idempotency_key, task_id, task_version, kind, title, reason, status)
    VALUES ($1, $2, $3, 1, $4, '审批', '测试审批', $5)
  `, [id, `key-${id}`, taskId, kind, status]);
  return id;
}

/** 落一条任务事件，用于验证 operationKey 能从 task_events.data 里被识别。 */
async function seedEvent(pool: pg.Pool, taskId: string, data: unknown): Promise<void> {
  await pool.query(`
    UPDATE tasks SET event_seq = event_seq + 1 WHERE id = $1
  `, [taskId]);
  const { rows: [row] } = await pool.query<{ event_seq: number }>(
    'SELECT event_seq FROM tasks WHERE id = $1', [taskId]);
  await pool.query(
    'INSERT INTO task_events(task_id, seq, version, kind, data) VALUES ($1, $2, 1, $3, $4)',
    [taskId, row!.event_seq, 'external.dispatched', data]);
}

/** 落一条任务作用域共享上下文，payload 里可携带 operationKey。 */
async function seedContext(
  pool: pg.Pool,
  scopeId: string,
  payload: unknown,
  key = 'external',
  scope: 'task' | 'project' = 'task',
): Promise<void> {
  await pool.query(`
    INSERT INTO shared_contexts(id, scope, scope_id, project_id, key, version, payload)
    VALUES ($1, $2, $3, 'project-1', $4, 1, $5)
  `, [randomUUID(), scope, scopeId, key, payload]);
}

/**
 * 评估入口：被测任务必须是数据库里真实存在的任务（红线核查会沿委派子树回查），
 * 因此未显式给定 `taskId` 时先落一条未开始的 `queued` 任务——它不参与连续达标计数。
 */
async function evaluate(
  f: Fixture,
  workflow = WORKFLOW,
  extra: { taskId?: string; taskVersion?: number; verificationPassed?: boolean } & Record<string, unknown> = {},
) {
  const taskId = extra.taskId ?? await seedTask(f.pool, 'queued', '2026-03-01T00:00:00Z', workflow);
  return f.policy.evaluateAutoRelease({
    taskVersion: 1,
    workflow,
    verificationPassed: true,
    ...extra,
    taskId,
  });
}

function assertDecision(verdict: AutoReleaseVerdict, decision: AutoReleaseVerdict['decision']) {
  assert.equal(verdict.decision, decision, `期望 ${decision}，实际 ${verdict.decision}（${verdict.reason}）`);
  assert.equal(verdict.allowed, decision === 'auto_approved');
}

async function enablePolicy(
  f: Fixture,
  overrides: Partial<{
    minConsecutivePasses: number;
    maxCostMinor: number;
    requireCleanVerification: boolean;
    workflow: string;
  }> = {},
) {
  return f.policy.upsertPolicy({
    workflow: overrides.workflow ?? WORKFLOW,
    enabled: true,
    minConsecutivePasses: overrides.minConsecutivePasses ?? 2,
    maxCostMinor: overrides.maxCostMinor ?? 500,
    requireCleanVerification: overrides.requireCleanVerification ?? true,
    updatedBy: ACTOR,
  });
}

test('迁移 001..013 完整应用且重复执行幂等', { skip }, async () => {
  const f = await fixture();
  try {
    await migrate(f.pool);
    const first = await f.pool.query<{ version: number; sha256: string }>(
      'SELECT version, sha256 FROM schema_migrations ORDER BY version');
    await migrate(f.pool);
    const { rows } = await f.pool.query<{ version: number; sha256: string }>(
      'SELECT version, sha256 FROM schema_migrations ORDER BY version');
    assert.deepEqual(rows, first.rows);
    assert.deepEqual(rows.map(row => row.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    for (const row of rows) assert.match(row.sha256, /^[0-9a-f]{64}$/);

    for (const table of ['auto_release_policies', 'auto_release_control', 'auto_release_audit']) {
      const { rows: [probe] } = await f.pool.query<{ present: string | null }>(
        'SELECT to_regclass($1::text)::text AS present', [table]);
      assert.equal(probe?.present, table, table);
    }
    const { rows: [control] } = await f.pool.query<{ global_freeze: boolean }>(
      'SELECT global_freeze FROM auto_release_control WHERE id = 1');
    assert.equal(control?.global_freeze, false, '全局开关初始未熔断');

    // 表级 CHECK 生效：连续达标次数必须落在 1..100。
    await assert.rejects(f.pool.query(`
      INSERT INTO auto_release_policies(workflow, min_consecutive_passes, max_cost_minor, updated_by)
      VALUES ('bad.workflow', 0, 100, 'tester')
    `), /check/i);
    // 审计 decision 枚举生效。
    await assert.rejects(f.pool.query(`
      INSERT INTO auto_release_audit(id, task_id, task_version, workflow, decision, reason)
      VALUES ($1, $1, 1, 'w', 'bogus', 'r')
    `, [randomUUID()]), /check/i);
  } finally {
    await f.close();
  }
});

test('审计表只追加：UPDATE、DELETE 与 TRUNCATE 都被拒绝', { skip }, async () => {
  const f = await fixture();
  try {
    await enablePolicy(f, { minConsecutivePasses: 1 });
    await seedTask(f.pool, 'delivered', '2026-01-01T00:00:00Z');
    const verdict = await evaluate(f);
    assertDecision(verdict, 'auto_approved');

    await assert.rejects(
      f.pool.query("UPDATE auto_release_audit SET reason='tampered' WHERE id=$1", [verdict.auditId]),
      /只追加不可篡改/);
    await assert.rejects(
      f.pool.query('DELETE FROM auto_release_audit WHERE id=$1', [verdict.auditId]),
      /只追加不可篡改/);
    await assert.rejects(f.pool.query('TRUNCATE auto_release_audit'), /只追加不可篡改/);

    const audit = await f.policy.listAudit();
    assert.equal(audit.length, 1);
    assert.equal(audit[0]?.id, verdict.auditId);
  } finally {
    await f.close();
  }
});

test('未登记或未启用策略时保持人工审批并写审计', { skip }, async () => {
  const f = await fixture();
  try {
    const missing = await evaluate(f);
    assertDecision(missing, 'manual_required');
    assert.equal(missing.policy, null);
    assert.match(missing.reason, /未登记/);

    await f.policy.upsertPolicy({
      workflow: WORKFLOW, enabled: false, minConsecutivePasses: 1, maxCostMinor: 500, updatedBy: ACTOR,
    });
    const disabled = await evaluate(f);
    assertDecision(disabled, 'manual_required');
    assert.match(disabled.reason, /已停用/);

    const audit = await f.policy.listAudit();
    assert.deepEqual(audit.map(item => item.decision), ['manual_required', 'manual_required']);
  } finally {
    await f.close();
  }
});

test('连续达标不足要求人工；达标后自动放行；插入失败任务后计数归零', { skip }, async () => {
  const f = await fixture();
  try {
    await enablePolicy(f, { minConsecutivePasses: 2 });

    // 0 次达标。
    const none = await evaluate(f);
    assertDecision(none, 'manual_required');
    assert.equal(none.consecutivePasses, 0);

    // 1 次达标，仍不足 2 次。
    await seedTask(f.pool, 'delivered', '2026-01-01T00:00:00Z');
    const one = await evaluate(f);
    assertDecision(one, 'manual_required');
    assert.equal(one.consecutivePasses, 1);

    // 2 次连续达标 → 自动放行。
    await seedTask(f.pool, 'delivered', '2026-01-02T00:00:00Z');
    const two = await evaluate(f);
    assertDecision(two, 'auto_approved');
    assert.equal(two.consecutivePasses, 2);
    assert.ok(two.auditId);

    // 中间插入一条 failed：连续计数立即归零，重新要求人工。
    await seedTask(f.pool, 'failed', '2026-01-03T00:00:00Z');
    const broken = await evaluate(f);
    assertDecision(broken, 'manual_required');
    assert.equal(broken.consecutivePasses, 0);

    // rejected 与 failed 同等中断计数。
    await seedTask(f.pool, 'delivered', '2026-01-04T00:00:00Z');
    await seedTask(f.pool, 'rejected', '2026-01-05T00:00:00Z');
    const afterReject = await evaluate(f);
    assertDecision(afterReject, 'manual_required');
    assert.equal(afterReject.consecutivePasses, 0);

    // 非终态任务不参与计数、也不中断计数：两条 delivered 之后跟一条 running 仍是 2 次。
    await seedTask(f.pool, 'delivered', '2026-01-06T00:00:00Z');
    await seedTask(f.pool, 'delivered', '2026-01-07T00:00:00Z');
    await seedTask(f.pool, 'running', '2026-01-08T00:00:00Z');
    const resumed = await evaluate(f);
    assertDecision(resumed, 'auto_approved');
    assert.equal(resumed.consecutivePasses, 2);

    // 当前任务自身不计入：把评估任务 ID 设为最新 delivered 的任务也不会多算。
    const latestId = await seedTask(f.pool, 'delivered', '2026-01-09T00:00:00Z');
    const selfExcluded = await f.policy.evaluateAutoRelease({
      taskId: latestId, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true,
    });
    assert.equal(selfExcluded.consecutivePasses, 2, '排除自身后仍是 2 条连续达标');

    // 其它工作流的达标不串味：评估任务自身仍是其它工作流，计数不受其影响。
    await seedTask(f.pool, 'delivered', '2026-01-10T00:00:00Z', 'other.workflow.v1');
    const isolated = await evaluate(f);
    assertDecision(isolated, 'auto_approved');
    assert.equal(isolated.consecutivePasses, 3, '仍是本条工作流自己的三条连续达标');
  } finally {
    await f.close();
  }
});

test('超预算或验收未通过时拒绝自动放行', { skip }, async () => {
  const f = await fixture();
  try {
    await enablePolicy(f, { minConsecutivePasses: 1, maxCostMinor: 500 });
    await seedTask(f.pool, 'delivered', '2026-01-01T00:00:00Z');

    const overBudget = await evaluate(f, WORKFLOW, { estimatedCostMinor: 501 });
    assertDecision(overBudget, 'manual_required');
    assert.match(overBudget.reason, /超过上限/);

    const atBudget = await evaluate(f, WORKFLOW, { estimatedCostMinor: 500 });
    assertDecision(atBudget, 'auto_approved');

    const dirty = await evaluate(f, WORKFLOW, { verificationPassed: false });
    assertDecision(dirty, 'manual_required');
    assert.match(dirty.reason, /干净验收/);

    // 关闭干净验收要求后，验收未通过不再拦截。
    await enablePolicy(f, { minConsecutivePasses: 1, maxCostMinor: 500, requireCleanVerification: false });
    const lenient = await evaluate(f, WORKFLOW, { verificationPassed: false });
    assertDecision(lenient, 'auto_approved');

    // 预算是硬上限：未给预估成本按 0 计。
    const zero = await evaluate(f);
    assert.equal(zero.estimatedCostMinor, 0);
  } finally {
    await f.close();
  }
});

test('freezeAll 一键收紧立即生效，unfreezeAll 恢复', { skip }, async () => {
  const f = await fixture();
  try {
    await enablePolicy(f, { minConsecutivePasses: 1 });
    await seedTask(f.pool, 'delivered', '2026-01-01T00:00:00Z');
    assertDecision(await evaluate(f), 'auto_approved');

    const frozen = await f.policy.freezeAll(ACTOR, '演练一键收紧');
    assert.equal(frozen.control.globalFreeze, true);
    assert.equal(frozen.control.freezeReason, '演练一键收紧');
    assert.equal((await f.policy.getPolicy(WORKFLOW))?.emergencyFreeze, true);

    const blocked = await evaluate(f);
    assertDecision(blocked, 'blocked_frozen');

    // 熔断期间新建的策略同样立即被拦截（全局开关覆盖尚无策略行的工作流）。
    await f.policy.upsertPolicy({
      workflow: 'later.workflow.v1', enabled: true, minConsecutivePasses: 1, maxCostMinor: 0, updatedBy: ACTOR,
    });
    assert.equal((await f.policy.getPolicy('later.workflow.v1'))?.emergencyFreeze, true, '熔断期间新建策略即为熔断态');
    // 也不能逐行解除熔断绕过全局开关。
    await assert.rejects(
      f.policy.upsertPolicy({
        workflow: 'later.workflow.v1', enabled: true, minConsecutivePasses: 1, maxCostMinor: 0,
        emergencyFreeze: false, updatedBy: ACTOR,
      }),
      AutoPolicyError,
    );
    await seedTask(f.pool, 'delivered', '2026-01-02T00:00:00Z', 'later.workflow.v1');
    assertDecision(await evaluate(f, 'later.workflow.v1'), 'blocked_frozen');
    // 未登记策略的工作流在熔断期间仍是 manual_required（第 2 条先于熔断）。
    assertDecision(await evaluate(f, 'never.registered.v1'), 'manual_required');

    const thawed = await f.policy.unfreezeAll(ACTOR);
    assert.equal(thawed.control.globalFreeze, false);
    assert.equal(thawed.control.freezeReason, null);
    assert.equal((await f.policy.getPolicy(WORKFLOW))?.emergencyFreeze, false);
    assertDecision(await evaluate(f), 'auto_approved');

    // 单行熔断（全局开关未置位时）同样拦截，不依赖全局开关。
    await f.policy.upsertPolicy({
      workflow: WORKFLOW, enabled: true, minConsecutivePasses: 1, maxCostMinor: 500,
      emergencyFreeze: true, updatedBy: ACTOR,
    });
    assertDecision(await evaluate(f), 'blocked_frozen');

    // 普通编辑不静默解除单行熔断。
    await enablePolicy(f, { minConsecutivePasses: 1 });
    assert.equal((await f.policy.getPolicy(WORKFLOW))?.emergencyFreeze, true);
    await f.policy.unfreezeAll(ACTOR);
    assertDecision(await evaluate(f), 'auto_approved');

    const audit = await f.policy.listAudit(undefined, 50);
    assert.ok(audit.some(item => item.decision === 'blocked_frozen' && item.workflow === WORKFLOW));
    assert.ok(audit.some(item => item.decision === 'blocked_frozen' && item.workflow === 'later.workflow.v1'));
  } finally {
    await f.close();
  }
});

test('硬红线：不可逆外部副作用永久豁免自动放行并留痕', { skip }, async () => {
  const f = await fixture();
  try {
    // 纯函数级判定。
    assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW }), false);
    assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, hasExternalSideEffect: true }), true);
    assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, approvalKind: 'external_action' }), true);
    assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, approvalKind: 'release_activate' }), true);
    assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, approvalKind: 'budget' }), false);
    for (const action of ['git.push-ref', 'Git.Push', 'git/push', 'webhook.dispatch', 'acp.publish',
      'acp.pay', 'acp.confirm', 'release.activate', 'external.write']) {
      assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, actions: [action] }), true, action);
    }
    assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, actions: ['local.write'] }), false);

    // 为不可逆工作流开启策略直接被拒绝写入。
    await assert.rejects(
      f.policy.upsertPolicy({
        workflow: 'release.activate.v1', enabled: true, minConsecutivePasses: 1, maxCostMinor: 500, updatedBy: ACTOR,
      }),
      AutoPolicyError,
    );
    assert.equal(await f.policy.getPolicy('release.activate.v1'), null);

    // 即使绕过仓储手工把策略写成 enabled: true，评估仍然硬拦截。
    await f.pool.query(`
      INSERT INTO auto_release_policies(workflow, enabled, min_consecutive_passes, max_cost_minor, updated_by)
      VALUES ('release.activate.v1', true, 1, 1000000, 'rogue')
    `);
    await enablePolicy(f, { minConsecutivePasses: 1 });
    for (let index = 0; index < 3; index += 1) {
      await seedTask(f.pool, 'delivered', `2026-02-0${index + 1}T00:00:00Z`);
      await seedTask(f.pool, 'delivered', `2026-02-0${index + 1}T00:00:00Z`, 'release.activate.v1');
    }

    const externalTask = randomUUID();
    const externalEffect = await evaluate(f, WORKFLOW, { taskId: externalTask, hasExternalSideEffect: true });
    assertDecision(externalEffect, 'blocked_irreversible');

    const releaseApprove = await evaluate(f, WORKFLOW, { approvalKind: 'release_activate' });
    assertDecision(releaseApprove, 'blocked_irreversible');

    const gitPush = await evaluate(f, WORKFLOW, { actions: ['git.push-ref'] });
    assertDecision(gitPush, 'blocked_irreversible');

    const rogueWorkflow = await evaluate(f, 'release.activate.v1');
    assertDecision(rogueWorkflow, 'blocked_irreversible');
    assert.equal(rogueWorkflow.policy?.enabled, true, '策略行确实被置为启用，但红线仍然生效');
    assert.ok(rogueWorkflow.consecutivePasses >= 3, '连续达标真实计数照常记录，但仍被硬拦截');

    // 大小写变体同样命中红线。
    assertDecision(await evaluate(f, WORKFLOW, { approvalKind: 'Release_Activate' }), 'blocked_irreversible');

    // 对照：同样的连续达标与预算条件，没有外部副作用时必须放行。
    assertDecision(await evaluate(f), 'auto_approved');

    // 每一条阻断都写入审计，且硬拦截优先于其它所有规则。
    const audit = await f.policy.listAudit();
    const blocked = audit.filter(item => item.decision === 'blocked_irreversible');
    assert.equal(blocked.length, 5);
    assert.ok(blocked.every(item => item.reason.includes('不可逆外部副作用')));

    // 按任务回读审计：该任务只有这一条硬拦截记录。
    const byTask = await f.policy.listAudit(externalTask);
    assert.deepEqual(byTask.map(item => item.decision), ['blocked_irreversible']);

    // 即使验收未通过、预算超标，红线判定也不变（顺序在上）。
    assertDecision(await evaluate(f, WORKFLOW, {
      hasExternalSideEffect: true, verificationPassed: false, estimatedCostMinor: 999999,
    }), 'blocked_irreversible');
  } finally {
    await f.close();
  }
});

/**
 * 生产适配器的默认动作白名单必须 100% 命中红线。
 *
 * 这里直接引用 `src/execution` 的真实常量而不是抄一份字符串：生产新增动作时这条
 * 参数化断言会自动覆盖，`acp.settle-payment`、`git.tag` 这类漏判再也回不来。
 */
test('不可逆红线覆盖生产适配器的全部默认动作（参数化）', { skip }, () => {
  const productionActions = [...DEFAULT_ACP_ALLOWED_ACTIONS, ...DEFAULT_GIT_AUTHORITY_ACTIONS];
  assert.ok(productionActions.length >= 5, '至少覆盖 ACP 三条与 Git 两条');
  for (const action of productionActions) {
    assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, actions: [action] }), true, action);
    // 大小写与分隔符变体同样命中。
    assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, actions: [action.toUpperCase()] }), true, action);
    assert.equal(
      isIrreversibleSideEffect({ workflow: WORKFLOW, actions: [action.replace(/[.-]/g, '/')] }), true, action);
    assert.equal(
      isIrreversibleSideEffect({ workflow: WORKFLOW, actions: [action.replace(/[.-]/g, '_')] }), true, action);
    assert.equal(
      isIrreversibleSideEffect({ workflow: WORKFLOW, actions: [action.replace(/[.-]/g, ' ')] }), true, action);
    // 前后缀包裹不改变结论（真实写法里常带 `agent.` 前缀或 `.v1` 后缀）。
    assert.equal(
      isIrreversibleSideEffect({ workflow: WORKFLOW, actions: [`agent.${action}.v1`] }), true, action);
  }
  // 历史上漏判的两条真实生产动作单独钉死。
  assert.equal(isIrreversibleSideEffect({ workflow: 'any', actions: ['acp.settle-payment'] }), true);
  assert.equal(isIrreversibleSideEffect({ workflow: 'any', actions: ['git.tag'] }), true);
  for (const workflow of productionActions) {
    assert.equal(isIrreversibleSideEffect({ workflow: `agent.${workflow}.v1` }), true, workflow);
  }
  // 生产 Webhook 动作由命名空间前缀覆盖。
  for (const action of ['webhook.publish', 'webhook.notify', 'webhook']) {
    assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, actions: [action] }), true, action);
  }
});

/**
 * 红线宁严不松，但也不能把同前缀的正常动作误判成不可逆——误判会永久关闭一类
 * 可逆工作流的自动放行，属于可用性回归。这里钉死分段边界语义。
 */
test('不可逆红线按点分段边界匹配：同前缀的正常动作不被误判', { skip }, () => {
  for (const action of ['git.tagger', 'git.tags', 'acp.settler', 'acp.payments', 'acp.confirmer',
    'webhookx.publish', 'externalize.write', 'git.pushx', 'local.write', 'release.activator']) {
    assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, actions: [action] }), false, action);
  }
  for (const workflow of ['local.jsonl-summary.v1', 'agent.lead-orchestrate.v1', 'xgit.tag.v1']) {
    assert.equal(isIrreversibleSideEffect({ workflow }), false, workflow);
  }
  // 空值与非字符串动作不命中，也不抛错。
  assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, actions: ['', '   '] }), false);
  assert.equal(isIrreversibleSideEffect({ workflow: '   ' }), false);
});

/**
 * 下划线是另一种常见分隔符写法：`git_push`、`acp_settle_payment`、`external_action`
 * 归一化后分别落到 `git.push`、`acp.settle.payment`、`external.action`，
 * 必须与点号写法等价命中，否则换成下划线就能绕过红线。
 */
test('不可逆红线：下划线分隔符变体等价命中', { skip }, () => {
  for (const action of ['git_push', 'git_push_ref', 'acp_settle_payment', 'acp_confirm_cut',
    'acp_publish_release', 'external_action', 'external_write', 'webhook_publish',
    'release_activate', 'GIT_TAG', 'acp_settle_payment'.toUpperCase()]) {
    assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, actions: [action] }), true, action);
  }
  // 审批类型与工作流名同样适用。
  for (const workflow of ['git_push.v1', 'acp_settle_payment.v1', 'external_action.v1']) {
    assert.equal(isIrreversibleSideEffect({ workflow }), true, workflow);
  }
  // 混合分隔符（点 + 下划线 + 连字符 + 冒号）一律归一。
  for (const action of ['acp_settle-payment', 'acp:settle_payment', 'git_push::ref', 'external.action']) {
    assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, actions: [action] }), true, action);
  }
});

test('数据库核查：父工作流普通但子树里有外部审批时强制阻断', { skip }, async () => {
  const f = await fixture();
  try {
    await enablePolicy(f, { minConsecutivePasses: 1 });
    await seedTask(f.pool, 'delivered', '2026-01-01T00:00:00Z');

    // 反例对照：普通任务、无任何外部痕迹 → 放行。
    const clean = await seedTask(f.pool, 'running', '2026-01-02T00:00:00Z');
    assertDecision(await evaluate(f, WORKFLOW, { taskId: clean }), 'auto_approved');

    // 父任务工作流完全普通，外部审批挂在委派子任务上。
    const parent = await seedTask(f.pool, 'running', '2026-01-03T00:00:00Z');
    const parentStep = await seedPlan(f.pool, parent);
    const child = await seedTask(f.pool, 'running', '2026-01-03T01:00:00Z');
    await seedPlan(f.pool, child);
    await seedDelegation(f.pool, parent, parentStep, child);
    await seedApproval(f.pool, child, 'external_action');

    // 调用方不传 hasExternalSideEffect / actions：只靠数据库核查也必须阻断。
    const blocked = await evaluate(f, WORKFLOW, { taskId: parent });
    assertDecision(blocked, 'blocked_irreversible');
    assert.match(blocked.reason, /external_action/);
    assert.match(blocked.reason, /委派子树/);
    assert.ok(blocked.auditId);

    // 子任务自身直接评估同样阻断。
    assertDecision(await evaluate(f, WORKFLOW, { taskId: child }), 'blocked_irreversible');

    // 递归：外部审批挂在孙子任务上，根任务的评估同样阻断，理由指向真正的孙子任务。
    // （迁移 010 的 kind 枚举只有 external_action / budget / direction / delivery，
    //  release_activate 作为词表内的写法由纯函数单测覆盖，这里走等价的外部动作审批。）
    const root = await seedTask(f.pool, 'running', '2026-01-03T02:00:00Z');
    const rootStep = await seedPlan(f.pool, root);
    const mid = await seedTask(f.pool, 'running', '2026-01-03T03:00:00Z');
    const midStep = await seedPlan(f.pool, mid);
    const deep = await seedTask(f.pool, 'running', '2026-01-03T04:00:00Z');
    await seedPlan(f.pool, deep);
    await seedDelegation(f.pool, root, rootStep, mid, 'deleg-root-mid');
    await seedDelegation(f.pool, mid, midStep, deep, 'deleg-mid-deep');
    await seedApproval(f.pool, deep, 'external_action');
    const rootVerdict = await evaluate(f, WORKFLOW, { taskId: root });
    assertDecision(rootVerdict, 'blocked_irreversible');
    assert.ok(rootVerdict.reason.includes(deep), '理由指向真正的孙子任务');
  } finally {
    await f.close();
  }
});

test('数据库核查：子树声明 operationKey 或不可逆工作流时强制阻断', { skip }, async () => {
  const f = await fixture();
  try {
    await enablePolicy(f, { minConsecutivePasses: 1 });
    await seedTask(f.pool, 'delivered', '2026-01-01T00:00:00Z');

    // 子任务事件里声明 operationKey（指向 ledger_operations 的外部副作用）。
    const eventParent = await seedTask(f.pool, 'running', '2026-01-04T00:00:00Z');
    const eventStep = await seedPlan(f.pool, eventParent);
    const eventChild = await seedTask(f.pool, 'running', '2026-01-04T01:00:00Z');
    await seedPlan(f.pool, eventChild);
    await seedDelegation(f.pool, eventParent, eventStep, eventChild, 'deleg-event');
    await seedEvent(f.pool, eventChild, { nested: { deeper: { operationKey: 'op-42' } } });
    const eventVerdict = await evaluate(f, WORKFLOW, { taskId: eventParent });
    assertDecision(eventVerdict, 'blocked_irreversible');
    assert.match(eventVerdict.reason, /operationKey/);

    // 子任务共享上下文里以 operationKeys 数组声明。
    const contextParent = await seedTask(f.pool, 'running', '2026-01-05T00:00:00Z');
    const contextStep = await seedPlan(f.pool, contextParent);
    const contextChild = await seedTask(f.pool, 'running', '2026-01-05T01:00:00Z');
    await seedPlan(f.pool, contextChild);
    await seedDelegation(f.pool, contextParent, contextStep, contextChild, 'deleg-context');
    await seedContext(f.pool, contextChild, { ledger: { operationKeys: ['op-99'] } });
    const contextVerdict = await evaluate(f, WORKFLOW, { taskId: contextParent });
    assertDecision(contextVerdict, 'blocked_irreversible');
    assert.match(contextVerdict.reason, /shared_contexts/);

    // 项目作用域上下文但显式以子树任务为 rootTaskId：与 Trace 钻取同口径，同样阻断。
    const projectParent = await seedTask(f.pool, 'running', '2026-01-05T02:00:00Z');
    await seedContext(
      f.pool, 'project-1', { rootTaskId: projectParent, operationKey: 'op-project' }, 'external', 'project');
    const projectVerdict = await evaluate(f, WORKFLOW, { taskId: projectParent });
    assertDecision(projectVerdict, 'blocked_irreversible');
    assert.match(projectVerdict.reason, /rootTaskId|shared_contexts/);

    // 子任务自身工作流名命中不可逆词表（父任务工作流普通）。
    const workflowParent = await seedTask(f.pool, 'running', '2026-01-06T00:00:00Z');
    const workflowStep = await seedPlan(f.pool, workflowParent);
    const workflowChild = await seedTask(f.pool, 'running', '2026-01-06T01:00:00Z', 'release.activate.v1');
    await seedPlan(f.pool, workflowChild);
    await seedDelegation(f.pool, workflowParent, workflowStep, workflowChild, 'deleg-workflow');
    const workflowVerdict = await evaluate(f, WORKFLOW, { taskId: workflowParent });
    assertDecision(workflowVerdict, 'blocked_irreversible');
    assert.match(workflowVerdict.reason, /release\.activate\.v1/);

    // 正常字段名（非 operationKey）不得误伤。
    const decoyParent = await seedTask(f.pool, 'running', '2026-01-07T00:00:00Z');
    const decoyStep = await seedPlan(f.pool, decoyParent);
    const decoyChild = await seedTask(f.pool, 'running', '2026-01-07T01:00:00Z');
    await seedPlan(f.pool, decoyChild);
    await seedDelegation(f.pool, decoyParent, decoyStep, decoyChild, 'deleg-decoy');
    await seedEvent(f.pool, decoyChild, { operationKeyish: 'op-x', note: '普通字段' });
    assertDecision(await evaluate(f, WORKFLOW, { taskId: decoyParent }), 'auto_approved');

    // 调用方显式声明 hasExternalSideEffect: false 不能关掉数据库核查。
    await seedEvent(f.pool, decoyChild, { operationKey: 'op-close' });
    const explicitFalse = await evaluate(f, WORKFLOW, {
      taskId: decoyParent, hasExternalSideEffect: false,
    });
    assertDecision(explicitFalse, 'blocked_irreversible');
    assert.match(explicitFalse.reason, /operationKey/);
  } finally {
    await f.close();
  }
});

test('数据库核查：异常委派数据（自环/超深链）一律 fail-closed 且不拖死', { skip }, async () => {
  const f = await fixture();
  try {
    await enablePolicy(f, { minConsecutivePasses: 1 });
    await seedTask(f.pool, 'delivered', '2026-01-01T00:00:00Z');

    // 自环：自己委派自己。正常业务不会出现，但异常数据不能让判定挂住或漏判。
    const selfLoop = await seedTask(f.pool, 'running', '2026-01-02T00:00:00Z');
    const selfStep = await seedPlan(f.pool, selfLoop);
    await seedDelegation(f.pool, selfLoop, selfStep, selfLoop, 'deleg-self');
    const selfVerdict = await evaluate(f, WORKFLOW, { taskId: selfLoop });
    assertDecision(selfVerdict, 'auto_approved');

    // 超深链：深度超过上限时，更深的节点未被核查，必须 fail-closed 而不是静默放行。
    let previous = await seedTask(f.pool, 'running', '2026-01-03T00:00:00Z');
    let previousStep = await seedPlan(f.pool, previous);
    const chain = [previous];
    for (let index = 0; index < 34; index += 1) {
      const at = new Date(Date.UTC(2026, 0, 4, 0, 0, index)).toISOString();
      const child = await seedTask(f.pool, 'running', at);
      const childStep = await seedPlan(f.pool, child);
      await seedDelegation(f.pool, previous, previousStep, child, `deleg-chain-${index}`);
      previous = child;
      previousStep = childStep;
      chain.push(child);
    }
    const deepVerdict = await evaluate(f, WORKFLOW, { taskId: chain[0]! });
    assertDecision(deepVerdict, 'blocked_irreversible');
    assert.match(deepVerdict.reason, /深度超过/);
  } finally {
    await f.close();
  }
});

test('数据库核查：任务不存在时 fail-closed 拒绝', { skip }, async () => {
  const f = await fixture();
  try {
    // 策略与连续达标全部满足；只有「任务查无记录」这一条不满足。
    await enablePolicy(f, { minConsecutivePasses: 1 });
    await seedTask(f.pool, 'delivered', '2026-01-01T00:00:00Z');

    const missing = await f.policy.evaluateAutoRelease({
      taskId: randomUUID(), taskVersion: 1, workflow: WORKFLOW, verificationPassed: true,
    });
    assertDecision(missing, 'blocked_irreversible');
    assert.match(missing.reason, /不存在/);

    // 调用方自报「无外部副作用」也不能推翻 fail-closed。
    const stillMissing = await f.policy.evaluateAutoRelease({
      taskId: randomUUID(), taskVersion: 1, workflow: WORKFLOW, verificationPassed: true,
      hasExternalSideEffect: false,
    });
    assertDecision(stillMissing, 'blocked_irreversible');
  } finally {
    await f.close();
  }
});

test('参数校验 fail-closed', { skip }, async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.policy.evaluateAutoRelease({
      taskId: 'not-a-uuid', taskVersion: 1, workflow: WORKFLOW, verificationPassed: true,
    }), AutoPolicyError);
    await assert.rejects(f.policy.evaluateAutoRelease({
      taskId: randomUUID(), taskVersion: 0, workflow: WORKFLOW, verificationPassed: true,
    }), AutoPolicyError);
    await assert.rejects(f.policy.evaluateAutoRelease({
      taskId: randomUUID(), taskVersion: 1, workflow: '', verificationPassed: true,
    }), AutoPolicyError);
    await assert.rejects(f.policy.evaluateAutoRelease({
      taskId: randomUUID(), taskVersion: 1, workflow: WORKFLOW, verificationPassed: true,
      estimatedCostMinor: -1,
    }), AutoPolicyError);
    await assert.rejects(f.policy.upsertPolicy({
      workflow: WORKFLOW, enabled: true, minConsecutivePasses: 0, maxCostMinor: 100, updatedBy: ACTOR,
    }), AutoPolicyError);
    await assert.rejects(f.policy.upsertPolicy({
      workflow: WORKFLOW, enabled: true, minConsecutivePasses: 101, maxCostMinor: 100, updatedBy: ACTOR,
    }), AutoPolicyError);
    await assert.rejects(f.policy.upsertPolicy({
      workflow: WORKFLOW, enabled: true, minConsecutivePasses: 1, maxCostMinor: -1, updatedBy: ACTOR,
    }), AutoPolicyError);
    await assert.rejects(f.policy.upsertPolicy({
      workflow: ' ', enabled: true, minConsecutivePasses: 1, maxCostMinor: 0, updatedBy: ' ',
    }), AutoPolicyError);
    await assert.rejects(f.policy.freezeAll(' '), AutoPolicyError);
    await assert.rejects(f.policy.listAudit(undefined, 0), AutoPolicyError);

    // 校验失败不写审计，也不改策略。
    assert.deepEqual(await f.policy.listAudit(), []);
    assert.equal(await f.policy.getPolicy(WORKFLOW), null);
  } finally {
    await f.close();
  }
});

// ---------------------------------------------------------------------------
// 原子放行：锁、熔断复核、判定、审计与 accept 必须共处同一事务。
//
// 这段回归锁定两条跨分支收口时才发现的红线：
// 1. **锁键空间一致**：HTTP 层曾用单参 `pg_advisory_lock(92614012)`，而仓储用双参
//    `(92614012, 1)`。两个键空间互不相交，熔断与策略写入因此互不阻塞，且功能测试
//    全绿。现在两侧共用同一组导出常量，并在模块加载时断言相等。
// 2. **同连接、同事务**：跨连接请求同一把 advisory lock 会自死锁；池上限很小时
//    在池外先占一条连接持锁也会把自己等死。用例把池压到 2 条连接来证明不会。
// ---------------------------------------------------------------------------

/** 只接受 `accept` 的最小连接预算，用来暴露「先占连接再借连接」的自死锁。 */
async function tightFixture(): Promise<Fixture> {
  if (!url) throw new Error('AAP_TEST_DATABASE_URL 未设置。');
  const schema = `aap_auto_policy_tight_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url, max: 1 });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({
    connectionString: url, max: 2, options: `-c search_path=${schema}`,
  });
  await migrate(pool);
  return {
    schema,
    admin,
    pool,
    policy: new PgAutoPolicy(pool),
    async close() {
      await pool.end().catch(() => undefined);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    },
  };
}

/** 落一条 review 任务并配好交付步骤，让 `decide(accept)` 有可绑定的产物。 */
async function seedReviewWithDelivery(
  pool: pg.Pool, workflow = WORKFLOW,
): Promise<{ taskId: string; sha256: string }> {
  const taskId = await seedTask(pool, 'review', '2026-04-01T00:00:00Z', workflow);
  await seedPlan(pool, taskId);
  const sha256 = 'a'.repeat(64);
  await pool.query(
    "UPDATE steps SET status='done', output=$2::jsonb WHERE task_id=$1 AND key='work'",
    [taskId, JSON.stringify({ artifactId: `art-${taskId}`, sha256 })],
  );
  return { taskId, sha256 };
}

test('autoReleaseAtomically 在小连接池下无自死锁，且只放行一次', { skip }, async () => {
  const f = await tightFixture();
  const { PgTasks } = await import('../src/postgres/tasks.ts');
  try {
    await enablePolicy(f, { minConsecutivePasses: 1 });
    await seedTask(f.pool, 'delivered', '2026-01-01T00:00:00Z');
    const tasks = new PgTasks(f.pool);

    const { taskId, sha256 } = await seedReviewWithDelivery(f.pool);
    const outcome = await f.policy.autoReleaseAtomically({
      taskId, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true,
    }, db => tasks.decide(taskId, { version: 1, sha256, decision: 'accept' }, db));
    assert.equal(outcome.verdict.decision, 'auto_approved');
    assert.equal(outcome.value, 'delivered');
    // 判定、审计与 accept 同一事务提交：三者要么都在，要么都不在。
    const { rows: [row] } = await f.pool.query<{ status: string }>(
      'SELECT status FROM tasks WHERE id=$1', [taskId]);
    assert.equal(row?.status, 'delivered');
    assert.equal((await f.policy.listAudit(taskId)).length, 1);

    // 同一版本重复放行必须被 decide 的幂等/状态校验拦下，且事务整体回滚。
    await assert.rejects(f.policy.autoReleaseAtomically({
      taskId, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true,
    }, db => tasks.decide(taskId, { version: 1, sha256, decision: 'reject' }, db)));
    const { rows: [after] } = await f.pool.query<{ status: string }>(
      'SELECT status FROM tasks WHERE id=$1', [taskId]);
    assert.equal(after?.status, 'delivered', '冲突的二次决定必须整体回滚');
    assert.equal((await f.policy.listAudit(taskId)).length, 1, '回滚不得留下第二次审计');
  } finally {
    await f.close();
  }
});

test('autoReleaseAtomically 与 freezeAll 严格互斥：熔断一旦提交，判定必为 blocked_frozen', { skip }, async () => {
  const f = await fixture();
  const { PgTasks } = await import('../src/postgres/tasks.ts');
  try {
    await enablePolicy(f, { minConsecutivePasses: 1, maxCostMinor: 500 });
    await seedTask(f.pool, 'delivered', '2026-01-01T00:00:00Z');
    const tasks = new PgTasks(f.pool);
    const rounds = Array.from({ length: 8 }, () => null);

    // 8 路并发放行与一次 freezeAll 竞争同一把锁：每次都必须落在两个合法结果之一，
    // 不允许「判定为放行、accept 却越过熔断落地」。
    const sessions = [];
    for (let index = 0; index < rounds.length; index += 1) {
      sessions.push(seedReviewWithDelivery(f.pool));
    }
    const seeds = await Promise.all(sessions);
    const releasing = seeds.map(({ taskId, sha256 }) => f.policy.autoReleaseAtomically({
      taskId, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true, estimatedCostMinor: 100,
    }, db => tasks.decide(taskId, { version: 1, sha256, decision: 'accept' }, db)));
    const freezing = f.policy.freezeAll(ACTOR, '并发熔断');
    const [results, frozen] = await Promise.all([Promise.all(releasing), freezing]);
    assert.equal(frozen.control.globalFreeze, true);

    for (const result of results) {
      assert.ok(
        result.verdict.decision === 'auto_approved' || result.verdict.decision === 'blocked_frozen',
        `并发放行只允许 auto_approved/blocked_frozen，实际 ${result.verdict.decision}`,
      );
      assert.equal(result.verdict.allowed, result.value !== null, '只有放行的判定才允许落 accept');
    }
    // 锁内复核到的熔断态一定晚于提交：熔断提交后到达的判定不得再放行。
    const postFreeze = await seedReviewWithDelivery(f.pool);
    const blocked = await f.policy.autoReleaseAtomically({
      taskId: postFreeze.taskId, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true,
    }, db => tasks.decide(postFreeze.taskId, { version: 1, sha256: postFreeze.sha256, decision: 'accept' }, db));
    assert.equal(blocked.verdict.decision, 'blocked_frozen');
    assert.equal(blocked.value, null, '熔断期间不得执行 accept');
    const { rows: [still] } = await f.pool.query<{ status: string }>(
      'SELECT status FROM tasks WHERE id=$1', [postFreeze.taskId]);
    assert.equal(still?.status, 'review', '熔断期间的放行必须让任务留在 review');
  } finally {
    await f.close();
  }
});

test('HTTP 与仓储共用同一组 advisory lock 键常量', { skip: false }, async () => {
  const repo = await import('../src/postgres/auto-policy.ts');
  // 单参 bigint 锁与双参 (int, int) 锁属于不同键空间：两侧一旦写岔，熔断与策略写入
  // 会互不阻塞，而所有功能测试照样通过。这里直接锁定键值与参数形态。
  assert.equal(repo.AUTO_POLICY_LOCK, 92614012);
  assert.equal(repo.AUTO_POLICY_LOCK_KEY, 1);
  const source = await import('node:fs/promises').then(fs =>
    fs.readFile(new URL('../src/server/http.ts', import.meta.url), 'utf8'));
  // HTTP 层不得再自行加会话锁，也不得出现单参形态的锁调用。
  assert.equal(/pg_advisory_lock\(/.test(source), false, 'HTTP 层不得再自行持有会话级 advisory lock');
  assert.equal(/92614012(?!\d)/.test(source.replace(/^\s*\/\/.*$/gm, '')), true,
    'HTTP 层仍需保留与仓储一致的锁键常量（供加载期一致性断言）');
  assert.match(source, /AUTO_POLICY_LOCK_FROM_REPO/);
});
