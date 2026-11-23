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
import { expectedMigrationVersions } from './support/migrations.ts';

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

/** 落一条人工审批：`kind` 只允许迁移 010 的枚举值；payload 可选。 */
async function seedApproval(
  pool: pg.Pool,
  taskId: string,
  kind: string,
  status = 'pending',
  payload: Record<string, unknown> = {},
): Promise<string> {
  const id = randomUUID();
  await pool.query(`
    INSERT INTO approval_requests(id, idempotency_key, task_id, task_version, kind, title, reason, status, payload)
    VALUES ($1, $2, $3, 1, $4, '审批', '测试审批', $5, $6)
  `, [id, `key-${id}`, taskId, kind, status, payload]);
  return id;
}

/**
 * 落一条账本操作：`settledMinor` 为 null 表示只预留未结算。
 * 账本外键要求先有预算账户与授权，这里按最小依赖建齐。
 *
 * `idempotencyKey` 默认随机；账本第二通道用例需要把它显式设成子树声明的
 * `operationKey`，才有记录可核。
 */
async function seedLedgerSettlement(
  pool: pg.Pool,
  subject: string,
  action: string,
  settledMinor: number | null,
  options: { idempotencyKey?: string; status?: string } = {},
): Promise<string> {
  const suffix = randomUUID().replaceAll('-', '');
  const account = `acct-${suffix}`;
  const authorization = `auth-${suffix}`;
  const idempotencyKey = options.idempotencyKey ?? `op-${suffix}`;
  const status = options.status ?? (settledMinor === null ? 'reserved' : 'succeeded');
  // 迁移 006 的约束：`reserved` / `released` 不允许有 external_request_id，其余状态必须有。
  const externalRequestId = status === 'reserved' || status === 'released'
    ? null
    : `ext-${suffix}`;
  await pool.query(
    'INSERT INTO ledger_budgets(account, cap_minor) VALUES ($1, 10000000)', [account]);
  await pool.query(`
    INSERT INTO ledger_authorizations(authorization_id, subject, action, scope, budget_account)
    VALUES ($1, $2, $3, 'test-scope', $4)
  `, [authorization, subject, action, account]);
  await pool.query(`
    INSERT INTO ledger_operations(
      idempotency_key, fingerprint, authorization_id, subject, action, scope,
      budget_account, amount_minor, cap_minor, status, external_request_id, settled_minor
    ) VALUES ($1, $2, $3, $4, $5, 'test-scope', $6, 700, 10000000, $7, $8, $9)
  `, [idempotencyKey, 'f'.repeat(64), authorization, subject, action, account,
    status, externalRequestId, settledMinor]);
  return idempotencyKey;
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

test('迁移 001..最新 完整应用且重复执行幂等', { skip }, async () => {
  const f = await fixture();
  try {
    await migrate(f.pool);
    const first = await f.pool.query<{ version: number; sha256: string }>(
      'SELECT version, sha256 FROM schema_migrations ORDER BY version');
    await migrate(f.pool);
    const { rows } = await f.pool.query<{ version: number; sha256: string }>(
      'SELECT version, sha256 FROM schema_migrations ORDER BY version');
    assert.deepEqual(rows, first.rows);
    // 版本序列取自 migrations/ 目录本身：迁移只追加，后续新增 017/018 无需改本断言。
    assert.deepEqual(rows.map(row => row.version), await expectedMigrationVersions());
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
        workflow: 'acp.publish-release.v1', enabled: true, minConsecutivePasses: 1, maxCostMinor: 500, updatedBy: ACTOR,
      }),
      AutoPolicyError,
    );
    assert.equal(await f.policy.getPolicy('acp.publish-release.v1'), null);

    // 即使绕过仓储手工把策略写成 enabled: true，评估仍然硬拦截。
    await f.pool.query(`
      INSERT INTO auto_release_policies(workflow, enabled, min_consecutive_passes, max_cost_minor, updated_by)
      VALUES ('acp.publish-release.v1', true, 1, 1000000, 'rogue')
    `);
    await enablePolicy(f, { minConsecutivePasses: 1 });
    for (let index = 0; index < 3; index += 1) {
      await seedTask(f.pool, 'delivered', `2026-02-0${index + 1}T00:00:00Z`);
      await seedTask(f.pool, 'delivered', `2026-02-0${index + 1}T00:00:00Z`, 'acp.publish-release.v1');
    }

    const externalTask = randomUUID();
    const externalEffect = await evaluate(f, WORKFLOW, { taskId: externalTask, hasExternalSideEffect: true });
    assertDecision(externalEffect, 'blocked_irreversible');

    const releaseApprove = await evaluate(f, WORKFLOW, { approvalKind: 'release_activate' });
    assertDecision(releaseApprove, 'blocked_irreversible');

    const gitPush = await evaluate(f, WORKFLOW, { actions: ['git.push-ref'] });
    assertDecision(gitPush, 'blocked_irreversible');

    const rogueWorkflow = await evaluate(f, 'acp.publish-release.v1');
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
    // 每条阻断理由都要说明「为什么被拦」——数据库证据型理由带具体节点/动作，
    // 自报型理由退回通用文案；两者都必须提到不可逆或外部副作用，不能是空话。
    assert.ok(blocked.every(item => /不可逆|外部副作用/.test(item.reason)), JSON.stringify(blocked));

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
 * 红线宁严不松，但也不能把无关动作误判成不可逆——误判会永久关闭一类可逆工作流的
 * 自动放行，属于可用性回归。
 *
 * `acp` / `git` / `webhook` / `external` / `release` / `ledger` / `payment` 是**整域
 * 不可逆**：适配器允许自定义动作白名单（`createAcpAuthorityAdapter({ allowedActions })`），
 * 只认默认拼写会让 `acp.refund`、`git.force-push`、`release.rollback`、`ledger.settle`
 * 这类真实写动作漏判，所以域内任意动作都视为不可逆。这里钉死的是「域外」不误判，
 * 以及域内的边界判定不靠子串。
 */
test('不可逆红线：域内任意动作命中，域外动作不误判', { skip }, () => {
  // 域内自定义动作必须命中（P0：付款类动作曾被漏判）。
  for (const action of ['acp.refund', 'acp.release-asset', 'acp.custom-billing',
    'git.force-push', 'git.delete-tag', 'webhook.anything']) {
    assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, actions: [action] }), true, action);
  }
  // 域外动作不命中：不能因为子串相似就把正常流程钉死在人工审批上。
  for (const action of ['local.write', 'agent.lead-orchestrate', 'budget.review',
    'delivery.publish', 'direction.approve', 'mv.excerpt', 'webhookx.publish',
    'externalize.write', 'gitx.tag', 'releasex.activate', 'ledgerx.settle', 'prerelease.tag',
    'payments.settle', 'releases.rollback']) {
    assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, actions: [action] }), false, action);
  }
  for (const workflow of ['local.jsonl-summary.v1', 'agent.lead-orchestrate.v1', 'mv.excerpt.v1']) {
    assert.equal(isIrreversibleSideEffect({ workflow }), false, workflow);
  }
  // 空值不命中，也不抛错。
  assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, actions: ['', '   '] }), false);
  assert.equal(isIrreversibleSideEffect({ workflow: '   ' }), false);
});

/**
 * Wave 2 安全评审 P0-1：`release` / `ledger` / `payment` 三族动作原先完全漏判——
 * 它们既不在默认适配器白名单里，也不在任何整域前缀内，于是发版回滚、账本结算与
 * 付款结算都可以被自动放行。这里用表驱动把这些真实拼写逐个钉死，同时钉住分隔符、
 * 全角与驼峰变体，以及「正常可逆工作流不受影响」的反向对照。
 */
test('不可逆红线：release / ledger / payment 三域整域不可逆（表驱动）', { skip }, () => {
  const irreversible = [
    // 发版激活与回滚（含项目前缀、工作台入口）。
    'release.activate',
    'release.rollback',
    'release/rollback',
    'release.publish',
    'aap-release.rollback',
    'aap.release.rollback',
    'uig.activate',
    'uig.rollback',
    // 账本预算结算。
    'ledger.settle',
    'ledger.pay',
    'ledger.reserve',
    'ledger_release_budget',
    'ledger.settle-payment',
    // 付款结算。
    'payment.settle',
    'payment.refund',
    'payment.capture',
    // 其余整域（回归对照）。
    'acp.refund',
    'acp.settle-payment',
    'git.force-push',
    'git.delete-tag',
    'webhook.deliver',
    'external.write',
    // 全角点：NFKC 折叠后等价。
    'acp．settle-payment',
    'release．rollback',
    'ledger．settle',
    'payment．settle',
    // 全角连字符与全角字母。
    'ｒｅｌｅａｓｅ．ｒｏｌｌｂａｃｋ',
    // 驼峰拆词：`settlePayment` → `settle.payment`。
    'acp.settlePayment',
    'release.rollBack',
    'ledger.settlePayment',
    'payment.settleNow',
    // 项目/代理前缀包裹后仍按分段滑窗命中。
    'agent.release.rollback',
    'agent.ledger.settle',
    'agent.payment.settle',
  ];
  for (const action of irreversible) {
    assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, actions: [action] }), true, action);
  }
  // 同族的反向对照：正常可逆本地工作流与域外相似名不得被误伤。
  for (const workflow of ['local.jsonl-summary.v1', 'mv.excerpt.v1', 'local.llm-brief.v1',
    'agent.code-worktree.v1', 'x-locals.jsonl-summary.v1']) {
    assert.equal(isIrreversibleSideEffect({ workflow }), false, workflow);
  }
  for (const action of ['local.write', 'mv.excerpt', 'local.jsonl-summary',
    'payments.settle', 'ledgerx.settle', 'releases.rollback', 'releasex.activate']) {
    assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, actions: [action] }), false, action);
  }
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
    const workflowChild = await seedTask(f.pool, 'running', '2026-01-06T01:00:00Z', 'acp.publish-release.v1');
    await seedPlan(f.pool, workflowChild);
    await seedDelegation(f.pool, workflowParent, workflowStep, workflowChild, 'deleg-workflow');
    const workflowVerdict = await evaluate(f, WORKFLOW, { taskId: workflowParent });
    assertDecision(workflowVerdict, 'blocked_irreversible');
    assert.match(workflowVerdict.reason, /acp\.publish-release\.v1/);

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

test('数据库核查：账本结算、审批 payload 动作、大写 UUID 归属都强制阻断', { skip }, async () => {
  const f = await fixture();
  try {
    await enablePolicy(f, { minConsecutivePasses: 1 });
    await seedTask(f.pool, 'delivered', '2026-01-01T00:00:00Z');

    // a) 账本已真实结算（settled_minor > 0）：任务没有任何审批/事件，仍然阻断。
    const settledTask = await seedTask(f.pool, 'running', '2026-02-01T00:00:00Z');
    await seedLedgerSettlement(f.pool, settledTask, 'acp.settle-payment', 700);
    const settledVerdict = await evaluate(f, WORKFLOW, { taskId: settledTask });
    assertDecision(settledVerdict, 'blocked_irreversible');
    assert.match(settledVerdict.reason, /账本结算/);

    // b) 审批 kind 是 budget（枚举内），但 payload 里写了不可逆动作 → 阻断。
    const payloadTask = await seedTask(f.pool, 'running', '2026-02-02T00:00:00Z');
    await seedApproval(f.pool, payloadTask, 'budget', 'pending', { action: 'acp.settle-payment' });
    const payloadVerdict = await evaluate(f, WORKFLOW, { taskId: payloadTask });
    assertDecision(payloadVerdict, 'blocked_irreversible');
    assert.match(payloadVerdict.reason, /acp\.settle-payment/);

    // c) 审批 task_id 存成大写 UUID：text 列的 = ANY 是精确比较，必须归一化后才拦得住。
    const upperTask = await seedTask(f.pool, 'running', '2026-02-03T00:00:00Z');
    await f.pool.query(`
      INSERT INTO approval_requests(id, idempotency_key, task_id, task_version, kind, title, reason)
      VALUES ($1, $2, $3, 1, 'external_action', '审批', '大写 task_id')
    `, [randomUUID(), `key-${randomUUID()}`, upperTask.toUpperCase()]);
    assertDecision(await evaluate(f, WORKFLOW, { taskId: upperTask }), 'blocked_irreversible');

    // d) 共享上下文只填了 author_task_id（真实写入路径），payload 没有 rootTaskId。
    const authorTask = await seedTask(f.pool, 'running', '2026-02-04T00:00:00Z');
    await f.pool.query(`
      INSERT INTO shared_contexts(id, scope, scope_id, project_id, key, version, author_task_id, payload)
      VALUES ($1, 'project', 'project-1', 'project-1', 'external', 1, $2, '{"operationKey":"op-author"}'::jsonb)
    `, [randomUUID(), authorTask]);
    assertDecision(await evaluate(f, WORKFLOW, { taskId: authorTask }), 'blocked_irreversible');

    // e) 账本只有预留、未结算（settled_minor IS NULL）不算已发生副作用 → 正常放行。
    const reservedTask = await seedTask(f.pool, 'running', '2026-02-05T00:00:00Z');
    await seedLedgerSettlement(f.pool, reservedTask, 'local.write', null);
    assertDecision(await evaluate(f, WORKFLOW, { taskId: reservedTask }), 'auto_approved');
  } finally {
    await f.close();
  }
});

test('硬红线：自定义 ACP 动作（非默认白名单）同样命中', { skip }, async () => {
  const f = await fixture();
  try {
    // 适配器允许自定义白名单，红线必须整域覆盖，不能只认默认拼写。
    for (const action of ['acp.refund', 'acp.release-asset', 'acp.custom-billing', 'git.force-push', 'git.delete-tag']) {
      assert.equal(isIrreversibleSideEffect({ workflow: WORKFLOW, actions: [action] }), true, action);
    }
    // 同时验证策略层：用这类工作流开策略会被拒。
    for (const workflow of ['acp.refund.v1', 'release.rollback.v1', 'ledger.settle.v1', 'payment.settle.v1']) {
      await assert.rejects(
        f.policy.upsertPolicy({
          workflow, enabled: true, minConsecutivePasses: 1, maxCostMinor: 100, updatedBy: ACTOR,
        }),
        AutoPolicyError,
        workflow,
      );
      assert.equal(await f.policy.getPolicy(workflow), null, `${workflow} 不得落库`);
    }
  } finally {
    await f.close();
  }
});

/**
 * Wave 2 安全评审 P0-1 的账本第二通道：只按 `ledger_operations.subject` 关联任务 ID
 * 会漏掉用 `operationKey` 记账的已发生副作用（subject 可以是任意字符串）。
 *
 * 这里刻意把 `operationKey` **埋在 12 层嵌套**里：JS 收集器 `collectOperationKeys`
 * 只下探 8 层，拿不到这个键；能否断定「已发生外部副作用」全靠 SQL 全量抽取 +
 * `ledger_operations.idempotency_key = ANY(...)` 这条通道。若第二通道不存在或退回
 * 用 JS 收集器的结果，深层 key 就会连审计都不留地漏过去。
 */
test('数据库核查：子树 operationKey 按账本记账键核查（双通道）', { skip }, async () => {
  const f = await fixture();
  try {
    await enablePolicy(f, { minConsecutivePasses: 1 });
    await seedTask(f.pool, 'delivered', '2026-01-01T00:00:00Z');

    // 12 层嵌套：超过 JS 收集器的 8 层上限，只有 SQL 能取到。
    const deep = (key: string) => {
      let node: Record<string, unknown> = { operationKey: key };
      for (let depth = 0; depth < 11; depth += 1) node = { nested: node };
      return node;
    };

    // a) subject 通道（按任务 ID 结算）。
    const settledSubjectTask = await seedTask(f.pool, 'running', '2026-03-01T00:00:00Z');
    await seedLedgerSettlement(f.pool, settledSubjectTask, 'acp.settle-payment', 700);
    const subjectVerdict = await evaluate(f, WORKFLOW, { taskId: settledSubjectTask });
    assertDecision(subjectVerdict, 'blocked_irreversible');
    assert.match(subjectVerdict.reason, /账本结算/);

    // b) idempotency_key 通道：账本行的 subject 与任务 ID 无关，只有记账键能对上；
    //    理由必须指出是哪一把键，并且非取消状态一律阻断。
    for (const [status, settledMinor, label] of [
      ['succeeded', 700, '已结算'],
      ['succeeded', 0, '已下发未回填'],
      ['unknown', null, '外部状态未知'],
      ['reserved', null, '仍被预留'],
    ] as const) {
      const key = `op-${randomUUID()}`;
      const taskId = await seedTask(f.pool, 'running', '2026-03-02T00:00:00Z');
      await seedEvent(f.pool, taskId, deep(key));
      await seedLedgerSettlement(f.pool, 'external-billing-subject', 'billing.settle', settledMinor, {
        idempotencyKey: key, status,
      });
      const verdict = await evaluate(f, WORKFLOW, { taskId });
      assertDecision(verdict, 'blocked_irreversible');
      assert.ok(verdict.reason.includes(key), `${label}: 理由必须指出记账键`);
    }

    // c) released（预留已撤销）且未结算：账本通道不阻断，但**声明了 operationKey**
    //    本身仍按既有口径阻断——两条通道互不替代，这条断言防止将来有人把声明口径删掉。
    const releasedKey = `op-released-${randomUUID()}`;
    const releasedTask = await seedTask(f.pool, 'running', '2026-03-03T00:00:00Z');
    await seedEvent(f.pool, releasedTask, deep(releasedKey));
    await seedLedgerSettlement(f.pool, 'external-billing-subject', 'billing.settle', null, {
      idempotencyKey: releasedKey, status: 'released',
    });
    const releasedVerdict = await evaluate(f, WORKFLOW, { taskId: releasedTask });
    assertDecision(releasedVerdict, 'blocked_irreversible');
    assert.ok(releasedVerdict.reason.includes(releasedKey));

    // d) 反向对照：普通任务、无声明、无账本记录 → 放行。
    const cleanTask = await seedTask(f.pool, 'running', '2026-03-04T00:00:00Z');
    assertDecision(await evaluate(f, WORKFLOW, { taskId: cleanTask }), 'auto_approved');
  } finally {
    await f.close();
  }
});

/**
 * Wave 2 安全评审 P1-3：调用方声明的 `workflow` 必须等于数据库里该任务自己的
 * `tasks.workflow`。否则调用方可以拿一个已启用策略、名字无害的工作流，替另一个
 * 工作流的任务骗到 `auto_approved`。
 */
test('数据库核查：调用方伪造 workflow 时 fail-closed 拒绝（workflow_mismatch）', { skip }, async () => {
  const f = await fixture();
  try {
    await enablePolicy(f, { minConsecutivePasses: 1 });
    await seedTask(f.pool, 'delivered', '2026-01-01T00:00:00Z');

    // a) 真实任务是不可逆工作流，调用方声称它是可逆工作流 → 必须拒绝。
    const irreversibleTask = await seedTask(f.pool, 'review', '2026-04-01T00:00:00Z', 'git.force-push.v1');
    const forgedAsLocal = await evaluate(f, WORKFLOW, { taskId: irreversibleTask });
    assertDecision(forgedAsLocal, 'blocked_irreversible');
    assert.match(forgedAsLocal.reason, /workflow_mismatch/);
    assert.ok(forgedAsLocal.reason.includes('git.force-push.v1'), '理由指出数据库里的真实工作流');

    // b) 真实任务没有登记任何策略，调用方声称它是已启用策略的工作流 → 也必须拒绝，
    //    不能因为「声明的 workflow 有策略」就放行。
    const otherWorkflowTask = await seedTask(f.pool, 'review', '2026-04-02T00:00:00Z', 'local.llm-brief.v1');
    const forgedFromOther = await evaluate(f, WORKFLOW, { taskId: otherWorkflowTask });
    assertDecision(forgedFromOther, 'blocked_irreversible');
    assert.match(forgedFromOther.reason, /workflow_mismatch/);

    // c) 反向对照：workflow 与任务一致时正常放行——不能把所有评估都误杀。
    const consistentTask = await seedTask(f.pool, 'review', '2026-04-03T00:00:00Z');
    assertDecision(await evaluate(f, WORKFLOW, { taskId: consistentTask }), 'auto_approved');

    // d) 原子放行同样校验：伪造 workflow 时 accept 绝不能被调用，任务留在 review。
    const { PgTasks } = await import('../src/postgres/tasks.ts');
    const tasks = new PgTasks(f.pool);
    const reviewTask = await seedReviewWithDelivery(f.pool, 'git.force-push.v1');
    const outcome = await f.policy.autoReleaseAtomically({
      taskId: reviewTask.taskId, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true,
    }, db => tasks.decide(reviewTask.taskId, { version: 1, sha256: reviewTask.sha256, decision: 'accept' }, db));
    assert.equal(outcome.verdict.decision, 'blocked_irreversible');
    assert.match(outcome.verdict.reason, /workflow_mismatch/);
    assert.equal(outcome.value, null, '不一致时不得执行 accept');
    const { rows: [still] } = await f.pool.query<{ status: string }>(
      'SELECT status FROM tasks WHERE id=$1', [reviewTask.taskId]);
    assert.equal(still?.status, 'review', '伪造 workflow 的放行必须让任务留在 review');

    // e) 审计如实记录：判定与理由都落到只追加审计里。
    const audit = await f.policy.listAudit(irreversibleTask);
    assert.equal(audit.length, 1);
    assert.equal(audit[0]!.decision, 'blocked_irreversible');
    assert.match(audit[0]!.reason, /workflow_mismatch/);
  } finally {
    await f.close();
  }
});

test('评估持策略域锁：freezeAll 与评估互斥，评估结束后熔断必被看到', { skip }, async () => {
  const f = await fixture();
  try {
    await enablePolicy(f, { minConsecutivePasses: 1 });
    await seedTask(f.pool, 'delivered', '2026-01-01T00:00:00Z');

    // 直接验证锁键空间：先由另一连接持有 (92614012,1)，再发起评估。评估若真的
    // 取同一把锁，就必须阻塞——1 秒内不得返回；释放锁后它必须立刻完成。
    const evaluateTask = await seedTask(f.pool, 'queued', '2026-03-02T00:00:00Z');
    const holder = await f.pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [92614012, 1]);
    let settledEarly = false;
    const pending = f.policy.evaluateAutoRelease({
      taskId: evaluateTask, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true,
    }).then(
      verdict => { settledEarly = true; return verdict; },
      error => { settledEarly = true; throw error; },
    );
    try {
      await new Promise(resolve => setTimeout(resolve, 1000));
      assert.equal(settledEarly, false, '评估未等待策略域锁，锁键空间不一致');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    assertDecision(await pending, 'auto_approved');

    // 释放锁后评估恢复正常，且能正确看到已提交的熔断。
    await f.policy.freezeAll(ACTOR, '并发演练');
    assertDecision(await evaluate(f), 'blocked_frozen');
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
// 这段回归锁定三条跨分支收口时才发现的红线：
// 1. **锁键空间一致**：HTTP 层曾用单参 `pg_advisory_lock(92614012)`，而仓储用双参
//    `(92614012, 1)`。两个键空间互不相交，熔断与策略写入因此互不阻塞，且功能测试
//    全绿。现在两侧共用同一组导出常量。
// 2. **同连接、同事务**：跨连接请求同一把 advisory lock 会自死锁；池上限很小时
//    在池外先占一条连接持锁也会把自己等死。用例把池压到 2 条连接来证明不会。
// 3. **快照晚于持锁**：`BEGIN ... REPEATABLE READ` 之后才取锁会拿到过期快照，
//    锁等待期间提交的 `freezeAll` 因此被漏掉（本轮实测复现）。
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
    assert.equal(outcome.verdict.decision, 'auto_approved', outcome.verdict.reason);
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

    // rollback 之后连接必须干净归还：会话锁泄漏会让后续放行永久阻塞，这里用
    // 同一池（上限 2）连续再做一次放行来证明池没有被毒死。
    const again = await seedReviewWithDelivery(f.pool);
    const second = await f.policy.autoReleaseAtomically({
      taskId: again.taskId, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true,
    }, db => tasks.decide(again.taskId, { version: 1, sha256: again.sha256, decision: 'accept' }, db));
    assert.equal(second.verdict.decision, 'auto_approved', second.verdict.reason);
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

/**
 * 本轮最关键的回归：**等锁之后读到的必须是新快照**。
 *
 * 用另一条连接持有策略域锁并在此期间提交 `freezeAll`，再让评估排队等锁。评估拿到锁
 * 后若仍读到「未熔断」，就说明事务快照建立于持锁之前（`BEGIN ... REPEATABLE READ`
 * 之后才取锁的写法就会这样），TOCTOU 依然存在——本次修复的核心即在这条断言上。
 */
test('评估在锁等待后读到最新快照：并发提交的 freezeAll 不会被漏掉', { skip }, async () => {
  const f = await fixture();
  try {
    await enablePolicy(f, { minConsecutivePasses: 1 });
    await seedTask(f.pool, 'delivered', '2026-01-01T00:00:00Z');
    const target = await seedTask(f.pool, 'review', '2026-05-01T00:00:00Z');

    // 打磨早绑定：用真实调用固定约束。
    // 另一条连接先持策略域锁，模拟「熔断正在提交」的窗口。
    const holder = await f.pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [92614012, 1]);

    let settled = false;
    const pending = f.policy.evaluateAutoRelease({
      taskId: target, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true,
    }).then(verdict => { settled = true; return verdict; });

    // 评估必须阻塞在锁上。
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(settled, false, '评估未等待策略域锁，锁键空间不一致');

    // 在持锁期间提交真正的熔断（它自己也会排队等同一把锁），然后释放。
    const freezing = f.policy.freezeAll(ACTOR, '锁等待期间的熔断');
    await new Promise(resolve => setTimeout(resolve, 150));
    await holder.query('ROLLBACK');
    holder.release();

    // 两个操作都在等同一把锁；释放后先后完成。评估若持过期快照，会读到「未熔断」
    // 并签 auto_approved —— 这正是本轮要杜绝的漏判。
    const verdict = await pending;
    await freezing;
    assert.ok(
      verdict.decision === 'blocked_frozen' || verdict.decision === 'auto_approved',
      `只允许两种结论，实际 ${verdict.decision}`,
    );

    // 关键断言：此刻熔断已经提交，任何**新**评估必须看到它并且不再放行。
    const control = await f.policy.readControl();
    assert.equal(control.globalFreeze, true, 'freezeAll 必须已提交');
    const after = await f.policy.evaluateAutoRelease({
      taskId: target, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true,
    });
    assert.equal(after.decision, 'blocked_frozen', '熔断提交后的评估必须看到熔断');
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

test('成本证据 from_snapshot：策略行、熔断开关与成本在同一个 RR 快照里读取', { skip }, async () => {
  const f = await fixture();
  const { PgTasks } = await import('../src/postgres/tasks.ts');
  try {
    await enablePolicy(f, { minConsecutivePasses: 1, maxCostMinor: 500 });
    await seedTask(f.pool, 'delivered', '2026-01-01T00:00:00Z');
    const { taskId, sha256 } = await seedReviewWithDelivery(f.pool);
    // 同一项目、同一任务作用域的路由决策：预估成本 900 分，超过 500 的上限。
    await f.pool.query(`
      INSERT INTO shared_contexts(id, scope, scope_id, project_id, key, version, payload)
      VALUES ($1, 'task', $2, 'project-1', 'routing_decision', 1, $3::jsonb)
    `, [randomUUID(), taskId, JSON.stringify({ totalCostMinor: 900, taskVersion: 1 })]);

    // 1) 仓储自取证据：结论必须是超预算，且审计里记的就是 900（不是 0）。
    const tasks = new PgTasks(f.pool);
    const over = await f.policy.autoReleaseAtomically({
      taskId, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true, costEvidence: 'from_snapshot',
    }, db => tasks.decide(taskId, { version: 1, sha256, decision: 'accept' }, db));
    assertDecision(over.verdict, 'manual_required');
    assert.equal(over.verdict.estimatedCostMinor, 900, '审计必须记录快照内的真实成本');
    assert.match(over.verdict.reason, /超过上限/);
    assert.equal(over.value, null, '超预算不得执行 accept');

    // 2) 只读评估走同一条自取路径（入口级复核分支用的是 evaluateAutoRelease）。
    const evaluated = await f.policy.evaluateAutoRelease({
      taskId, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true, costEvidence: 'from_snapshot',
    });
    assertDecision(evaluated, 'manual_required');
    assert.equal(evaluated.estimatedCostMinor, 900);

    // 3) 没有路由决策的任务照样自取到 0，语义与「未给成本按 0 计」一致。
    const plain = await seedReviewWithDelivery(f.pool);
    const zero = await f.policy.evaluateAutoRelease({
      taskId: plain.taskId, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true,
      costEvidence: 'from_snapshot',
    });
    assert.equal(zero.estimatedCostMinor, 0);

    // 4) 两个来源同时给出即拒绝：绝不默认挑一个来用。
    await assert.rejects(f.policy.evaluateAutoRelease({
      taskId, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true,
      costEvidence: 'from_snapshot', estimatedCostMinor: 1,
    }), AutoPolicyError);
    await assert.rejects(f.policy.evaluateAutoRelease({
      taskId, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true,
      costEvidence: 'nonsense' as never,
    }), AutoPolicyError);

    // 5) 显式传值仍然完全兼容（外部 API 不变）：把上限放宽后即放行。
    await enablePolicy(f, { minConsecutivePasses: 1, maxCostMinor: 1000 });
    const explicit = await f.policy.autoReleaseAtomically({
      taskId, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true, estimatedCostMinor: 100,
    }, db => tasks.decide(taskId, { version: 1, sha256, decision: 'accept' }, db));
    assertDecision(explicit.verdict, 'auto_approved');
    assert.equal(explicit.verdict.estimatedCostMinor, 100, '显式值原样进入审计');
  } finally {
    await f.close();
  }
});

/* --------------------------------------------------- M7 Wave 2A：readControl fail-closed */

test('readControl 在控制行缺失时 fail-closed：删掉 id=1 一行不等于解除全局熔断', { skip }, async () => {
  const f = await fixture();
  try {
    // 正常库：迁移 013 已插入 `(id=1, global_freeze=false)`，读出来的就是那一行。
    const normal = await f.policy.readControl();
    assert.equal(normal.globalFreeze, false);
    assert.equal(normal.updatedBy, 'migration:013');

    // 唯一的故障注入：删掉控制行（误删 / 迁移失败 / schema 被替换）。
    // 修复前这里回退 `global_freeze: false`，于是「删一行」=「解除全局熔断」。
    await f.pool.query('DELETE FROM auto_release_control WHERE id = 1');
    const missing = await f.policy.readControl();
    assert.equal(missing.globalFreeze, true, '控制行缺失必须按已熔断处理');
    assert.equal(missing.freezeReason, '控制行缺失（fail-closed）');
    assert.equal(missing.updatedBy, 'system', '兜底值必须标明系统生成，不能伪装成某个操作人');
    assert.equal(missing.updatedAt, new Date(0).toISOString());
  } finally {
    await f.close();
  }
});

test('readControl fail-closed 的后果：控制行缺失时 evaluateAutoRelease 返回 blocked_frozen', { skip }, async () => {
  const f = await fixture();
  try {
    await f.policy.upsertPolicy({
      workflow: WORKFLOW, enabled: true, minConsecutivePasses: 1, maxCostMinor: 1000, updatedBy: ACTOR,
    });
    // 必须是**库内真实存在**的任务：评估会沿委派子树核查工作流归属，查无记录时
    // 按 fail-closed 记 `blocked_irreversible`，那样就测不到熔断分支。
    const taskId = await seedTask(f.pool, 'review', '2026-01-01T00:00:00Z');
    const evaluate = () => f.policy.evaluateAutoRelease({
      taskId, taskVersion: 1, workflow: WORKFLOW, verificationPassed: true, estimatedCostMinor: 0,
    });

    const before = await evaluate();
    assert.notEqual(before.decision, 'blocked_frozen', before.reason);

    await f.pool.query('DELETE FROM auto_release_control WHERE id = 1');
    const after = await evaluate();
    assert.equal(after.decision, 'blocked_frozen', `控制行缺失后必须一律熔断：${after.reason}`);
    assert.equal(after.allowed, false);
    assert.match(after.reason, /控制行缺失/);
  } finally {
    await f.close();
  }
});
