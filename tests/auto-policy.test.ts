import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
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

function evaluate(
  f: Fixture,
  workflow = WORKFLOW,
  extra: { taskId?: string; taskVersion?: number; verificationPassed?: boolean } & Record<string, unknown> = {},
) {
  return f.policy.evaluateAutoRelease({
    taskId: randomUUID(),
    taskVersion: 1,
    workflow,
    verificationPassed: true,
    ...extra,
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
