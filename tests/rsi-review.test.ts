import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { localBackend, type Claim } from '@aap/core';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../src/postgres/migrate.ts';
import { promoteRsi, readRsi, readRsiStage, seedRsi } from '../src/rsi/store.ts';
import {
  claimReview, createRsiEvaluator, finishReview, recipeById, recipeForStage,
  reviewEvidenceOf, reviewRecipes, runTrustedReview, stageWorkOrder, verifyReview,
  verifyReviewEvidence, workOrderKey, type ReviewReceipt, type TrustedEvaluator,
} from '../src/rsi/review.ts';
import { heartbeatStage, previewCacheStage, stages, continuousTopics, harnessContextStage, harnessGuardrailsStage, harnessSkillsStage, isPatchStage, isScopedStage, isPathAllowed, scopedTopic } from '../src/rsi/plan.ts';
import { continuousWorkOrders, loadImprovementGoal, readContinuousRsi, selectImprovementTrace } from '../src/rsi/continuous.ts';
import { assertMutableChangeSet, buildBlindPrompt, runtimeHarnessRoot } from '../src/rsi/runner.ts';
import { isTcbProtected } from '../src/rsi/policy.ts';
import { PgTasks } from '../src/postgres/tasks.ts';
import { createApi } from '../src/server/http.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

// The real entry trace of this round: version 1, cursor 8, exact event kinds.
const trace = {
  taskId: '11111111-2222-4333-8444-555555555555',
  version: 1,
  cursor: 8,
  events: ['task.review', 'step.completed', 'step.claimed', 'step.completed',
    'step.claimed', 'step.completed', 'step.claimed', 'task.submitted'],
};
const stage = '07-aap-phase-05';
const base = 'a'.repeat(40);
const candidate = 'b'.repeat(40);
const workOrder = workOrderKey(stage, trace);

test('工程 Harness 持续选题已登记，受控范围与补丁阶段互斥', () => {
  const scoped = [harnessContextStage, harnessSkillsStage, harnessGuardrailsStage] as const;
  for (const scopedStage of scoped) {
    assert.ok(continuousTopics.some(topic => topic.id === scopedStage), scopedStage);
    assert.equal(isScopedStage(scopedStage), true);
    assert.equal(isPatchStage(scopedStage), false);
    assert.equal(scopedTopic(scopedStage).brief.includes('白名单'), true);
  }
  // The two existing patch topics stay patches and are never scoped.
  for (const patchStage of [heartbeatStage, previewCacheStage]) {
    assert.equal(isPatchStage(patchStage), true, patchStage);
    assert.equal(isScopedStage(patchStage), false, patchStage);
  }
  assert.equal(isPatchStage('01-cursor-query'), true);
  assert.equal(isPatchStage('02-drain-backlog'), true);
  assert.equal(isScopedStage('01-cursor-query'), false);
  assert.equal(isScopedStage('unknown-stage'), false);
  assert.equal(isPatchStage(harnessContextStage), false);
});

test('受控白名单只接受规范化仓库相对路径', () => {
  const scopedStage = harnessSkillsStage;
  // Exact file and directory prefix are allowed.
  assert.equal(isPathAllowed(scopedStage, 'AGENTS.md'), true);
  assert.equal(isPathAllowed(scopedStage, 'docs/README.md'), true);
  assert.equal(isPathAllowed(scopedStage, '.agents/skills/add-workflow/SKILL.md'), true);
  assert.equal(isPathAllowed(scopedStage, '.agents/skills/deep/nested/SKILL.md'), true);
  // Out-of-scope, escaping and non-normalized paths are rejected.
  for (const path of [
    '', 'src/rsi/runner.ts', '.agents/skills/', 'docs/harness.md/../AGENTS.md',
    './AGENTS.md', 'AGENTS.md/./x', '/etc/passwd', 'C:/Windows/win.ini',
    'C:\\Windows\\win.ini', 'docs\\README.md', '../AGENTS.md', '.claude/settings.local.json',
    '.claude/hooks/payload.sh',
  ]) {
    assert.equal(isPathAllowed(scopedStage, path), false, path);
  }
  // A patch stage has no scoped allowlist at all.
  assert.equal(isPathAllowed(heartbeatStage, 'AGENTS.md'), false);
  assert.equal(isPathAllowed('01-cursor-query', 'docs/README.md'), false);
});

test('新 Harness 配方已登记且要求真实基线改进', () => {
  const cases = [
    { stage: harnessContextStage, id: 'harness-context-v1', improvements: ['harnessDocPresent', 'contextNavigationLinked', 'moduleBoundariesCovered'] },
    { stage: harnessSkillsStage, id: 'harness-skills-v1', improvements: ['skillsFrontmatterValid', 'coreSkillsComplete', 'skillsIndexed'] },
    { stage: harnessGuardrailsStage, id: 'harness-guardrails-v1', improvements: ['guardrailRunsClean', 'guardrailCatchesViolations', 'launcherAndPkgWired', 'harnessTestPasses'] },
  ];
  for (const item of cases) {
    const recipe = recipeForStage(item.stage, 'rsi-eval');
    assert.equal(recipe?.id, item.id);
    assert.deepEqual(recipe?.improvements, item.improvements);
    const checks = Object.fromEntries(recipe!.checks.map(check => [check, true]));
    const binding = { stage: item.stage, workOrder: item.stage, baseSha: base, candidateSha: candidate,
      recipeId: recipe!.id, evaluator: 'rsi-eval' as const };
    const receiptOf = (baselineChecks?: Record<string, boolean>): ReviewReceipt => ({
      ...binding, checks, at: new Date().toISOString(),
      ...(baselineChecks ? { baselineChecks } : {}),
    });
    const expectedReview = { ...binding };
    // No baseline receipt at all: the candidate cannot claim an improvement.
    assert.match(verifyReview(receiptOf(), expectedReview) ?? '', /基线评测回执/);
    // A baseline that already passed every improvement check proves no delta.
    assert.match(verifyReview(receiptOf(checks), expectedReview) ?? '', /未证明比基线有改进/);
    const [first] = item.improvements;
    // A baseline where one improvement check failed proves the delta; a passing
    // candidate then clears the whole receipt.
    const improving = { ...checks, [first]: false };
    assert.equal(verifyReview(receiptOf(improving), expectedReview), null,
      '基线对照确有改进时通过');
    // Every non-improvement check must already pass in the baseline, otherwise the
    // replay cannot establish a trustworthy control.
    const control = recipe!.checks.find(check => !item.improvements.includes(check))!;
    assert.match(verifyReview(receiptOf({ ...improving, [control]: false }), expectedReview) ?? '', /对照检查/);
    // A missing baseline entry is also an incomplete replay.
    const missing = new Map(Object.entries(improving));
    missing.delete(control);
    assert.match(verifyReview(receiptOf(Object.fromEntries(missing)), expectedReview) ?? '', /对照检查/);
    // A candidate that regresses any check can never be accepted.
    for (const check of recipe!.checks) {
      assert.match(verifyReview({ ...receiptOf(improving), checks: { ...checks, [check]: false } }, expectedReview) ?? '',
        /未通过项/, check);
    }
  }
});

/* -------------------------------------- P0-2：scoped 白名单的真实作用域收口 */

test('scoped 白名单不得包含 TCB 红线：15-harness-guardrails 不能改自己的判据', () => {
  // 这是本轮 P0-2 的根因回归：白名单曾把 check-harness.mjs 与 windows.pyw 放进去，
  // 「候选可改判据」的硬边界因此静默失效。白名单与 TCB 是两套独立的数据，
  // 任何一侧单独失效都必须被另一方兜住。
  for (const scopedStage of [harnessContextStage, harnessSkillsStage, harnessGuardrailsStage] as const) {
    const spec = scopedTopic(scopedStage);
    for (const allowed of spec.allowedPaths) {
      const probe = allowed.endsWith('/') ? `${allowed}__tcb_probe__.ts` : allowed;
      assert.equal(isTcbProtected(probe), false, `${scopedStage} 的 ${allowed} 命中 TCB`);
    }
  }
  // 逐条点名被移出的两个文件：它们现在既不在白名单内，也无法通过 isPathAllowed。
  for (const removed of ['scripts/check-harness.mjs', 'scripts/windows.pyw']) {
    assert.equal(scopedTopic(harnessGuardrailsStage).allowedPaths.includes(removed), false, removed);
    assert.equal(isPathAllowed(harnessGuardrailsStage, removed), false, removed);
    assert.equal(isTcbProtected(removed), true, removed);
  }
  // 仍然保留的非 TCB 资产不受影响。
  for (const kept of ['package.json', 'tests/harness.test.ts', 'docs/harness.md']) {
    assert.equal(isPathAllowed(harnessGuardrailsStage, kept), true, kept);
  }
});

test('目标配置可登记工程 Harness 选题', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-harness-goal-'));
  try {
    const file = join(dir, 'goal.json');
    const profile = {
      objective: '让开发 Agent 自主维护工程 Harness',
      constraints: ['只改白名单文件'],
      topics: [harnessContextStage, harnessSkillsStage, harnessGuardrailsStage],
    };
    await writeFile(file, JSON.stringify(profile));
    assert.deepEqual(await loadImprovementGoal(file), profile);
    // A tie to the patch topics keeps both families selectable in one policy.
    const mixed = { ...profile, topics: [previewCacheStage, harnessContextStage] };
    await writeFile(file, JSON.stringify(mixed));
    assert.deepEqual(await loadImprovementGoal(file), mixed);
    await writeFile(file, JSON.stringify({ ...profile, topics: ['99-unknown'] }));
    await assert.rejects(loadImprovementGoal(file), /已登记/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('真实 Trace 生成稳定去重工作单，配方必须已登记', () => {
  assert.equal(workOrderKey(stage, trace), workOrderKey(stage, { ...trace, events: [...trace.events] }));
  assert.notEqual(workOrderKey(stage, { ...trace, cursor: 9 }), workOrder);
  assert.notEqual(workOrderKey(stage, { ...trace, version: 2 }), workOrder);
  assert.notEqual(workOrderKey('06-aap-phase-04', trace), workOrder);
  assert.ok(workOrder.includes(trace.taskId));
  assert.equal(recipeForStage(stage, 'rsi-eval')?.id, 'phase05-independent-v1');
  assert.equal(recipeForStage('unknown-stage', 'rsi-eval'), undefined);
  assert.equal(recipeForStage(stage, 'roadmap')?.id, 'aap-roadmap-v1');
  assert.equal(recipeById('nope'), undefined);
  // The two existing SSE recipes remain registered with their exact checks.
  for (const existing of ['01-cursor-query', '02-drain-backlog']) {
    assert.ok(reviewRecipes.some(recipe => recipe.stages.includes(existing)));
  }
});

test('全部工作单已登记且阶段号与工作单 id 对应', () => {
  assert.equal(stages.length, 10);
  assert.equal(new Set(stages.map(stage => stage.id)).size, stages.length);
  assert.equal(stages.at(-1)?.id, '10-aap-phase-08');
  assert.equal(stageWorkOrder('09-aap-phase-07'), 'aap-phase-07');
  assert.equal(stageWorkOrder('10-aap-phase-08'), 'aap-phase-08');
  assert.equal(recipeForStage('10-aap-phase-08', 'roadmap')?.id, 'aap-roadmap-v1');
});

function receipt(overrides: Partial<ReviewReceipt> = {}): ReviewReceipt {
  return {
    recipeId: 'phase05-independent-v1',
    workOrder,
    baseSha: base,
    candidateSha: candidate,
    evaluator: 'rsi-eval',
    checks: { traceRetained: true, pathBound: true, receiptBound: true },
    at: new Date().toISOString(),
    ...overrides,
  };
}

const expected = {
  stage, workOrder, baseSha: base, candidateSha: candidate,
  recipeId: 'phase05-independent-v1', evaluator: 'rsi-eval',
};

test('错基线、错 SHA、缺证明或未知配方都不能晋级', () => {
  assert.equal(verifyReview(receipt(), expected), null);
  assert.match(verifyReview(receipt({ baseSha: 'c'.repeat(40) }), expected) ?? '', /基线/);
  assert.match(verifyReview(receipt({ candidateSha: 'd'.repeat(40) }), expected) ?? '', /候选/);
  assert.match(verifyReview(receipt({ workOrder: 'other' }), expected) ?? '', /工作单/);
  assert.match(verifyReview(receipt({ checks: {} }), expected) ?? '', /证据/);
  assert.match(verifyReview(receipt({ checks: { traceRetained: true, pathBound: false, receiptBound: true } }), expected) ?? '', /未通过/);
  assert.match(verifyReview(receipt({ checks: { traceRetained: true } }), expected) ?? '', /pathBound/);
  assert.match(verifyReview(receipt({ recipeId: 'unregistered' }), expected) ?? '', /配方与工作单不符/);
  assert.match(verifyReview({ ...receipt(), checks: { ok: 'yes' } as never }, expected) ?? '', /布尔/);
  for (const bad of [
    { ...receipt(), recipe: 'unregistered', state: 'passed' },
    { ...receipt(), state: 'failed' },
    { ...receipt(), baseSha: 'c'.repeat(40), state: 'passed' },
  ]) {
    assert.notEqual(verifyReviewEvidence(bad, { stage, workOrder, baseSha: base, candidateSha: candidate }), null);
  }
  assert.equal(verifyReviewEvidence({
    recipe: 'phase05-independent-v1', evaluator: 'rsi-eval', workOrder,
    baseSha: base, candidateSha: candidate, state: 'passed',
    checks: { traceRetained: true, pathBound: true, receiptBound: true },
  }, { stage, workOrder, baseSha: base, candidateSha: candidate }), null);
});

test('可信评测只接受监督进程固定参数并用 nonce 绑定的回执', async () => {
  const calls: string[][] = [];
  const evaluator = createRsiEvaluator({
    node: '/node',
    script: '/repo/scripts/rsi-eval.mjs',
    async run(argv) {
      calls.push([...argv]);
      return `noise line\nRSI_RESULT ` +
        JSON.stringify({ checks: { traceRetained: true, pathBound: true, receiptBound: true } });
    },
  });
  const input = {
    recipe: recipeForStage(stage, 'rsi-eval')!,
    stage, trace, workOrder, baseSha: base, candidateSha: candidate,
    candidateDir: '/repo/.local/rsi/07-aap-phase-05-verified',
  };
  const outcome = await runTrustedReview(evaluator, input, expected);
  assert.equal(outcome.passed, true, outcome.reason ?? '');
  assert.equal(outcome.receipt?.baseSha, base);
  assert.equal(outcome.receipt?.candidateSha, candidate);
  assert.equal(calls[0][1], '/repo/scripts/rsi-eval.mjs');
  assert.equal(calls[0][2], input.candidateDir);

  // A candidate that prints an untagged or wrongly tagged result is rejected.
  const forged = createRsiEvaluator({
    node: '/node', script: '/repo/scripts/rsi-eval.mjs',
    async run() {
      return 'NOPE ' + JSON.stringify({
        checks: { traceRetained: true, pathBound: true, receiptBound: true },
      });
    },
  });
  await assert.rejects(runTrustedReview(forged, input, expected), /未能|回执/);
});

test('同 Trace 重启不重派、失败留档复验、真实工作单经评测门禁自动晋级', { skip }, async () => {
  const schema = `aap_rsi_review_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const second = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await migrate(pool);
    await migrate(second);

    // Same real trace, restarted runner: one row, one stable work order.
    const seeded = await seedRsi(pool, stage, base, trace);
    const restarted = await seedRsi(second, stage, base, trace);
    assert.equal(seeded.work_order, 'aap-phase-05');
    assert.equal(seeded.dedupe_key, workOrder);
    assert.equal(restarted.work_order, 'aap-phase-05');
    assert.equal(restarted.dedupe_key, workOrder);
    assert.equal((await readRsi(pool)).length, 1);
    assert.deepEqual(restarted.trace, trace);
    assert.equal(restarted.trace.version, 1);
    assert.equal(restarted.trace.cursor, 8);
    await assert.rejects(
      seedRsi(second, stage, 'c'.repeat(40), trace),
      /基线/,
    );
    await assert.rejects(
      seedRsi(second, stage, base, { ...trace, cursor: 9 }),
      /不同/,
    );

    // No review evidence yet: nothing may advance.
    await pool.query("UPDATE rsi_stages SET state='review', candidate_sha=$1 WHERE stage=$2",
      [candidate, stage]);
    assert.equal(await promoteRsi(pool, stage, candidate), false);
    // An unregistered recipe keeps the stage waiting.
    await pool.query('UPDATE rsi_stages SET evidence=$2 WHERE stage=$1', [stage, {
      review: { recipe: 'unregistered', evaluator: 'rsi-eval', workOrder, baseSha: base,
        candidateSha: candidate, state: 'passed', checks: { traceRetained: true } },
    }]);
    assert.equal(await promoteRsi(pool, stage, candidate), false);
    // Wrong baseline, wrong candidate or missing proof never advance.
    for (const review of [
      { recipe: 'phase05-independent-v1', evaluator: 'rsi-eval', workOrder, baseSha: 'c'.repeat(40),
        candidateSha: candidate, state: 'passed', checks: { traceRetained: true, pathBound: true, receiptBound: true } },
      { recipe: 'phase05-independent-v1', evaluator: 'rsi-eval', workOrder, baseSha: base,
        candidateSha: 'd'.repeat(40), state: 'passed', checks: { traceRetained: true, pathBound: true, receiptBound: true } },
      { recipe: 'phase05-independent-v1', evaluator: 'rsi-eval', workOrder, baseSha: base,
        candidateSha: candidate, state: 'passed', checks: { traceRetained: true } },
    ]) {
      await pool.query('UPDATE rsi_stages SET evidence=$2 WHERE stage=$1', [stage, { review }]);
      assert.equal(await promoteRsi(pool, stage, candidate), false);
    }

    // A failed attempt is archived and retry is a new attempt of the same binding.
    const binding = { stage, workOrder: 'aap-phase-05', recipeId: 'phase05-independent-v1', evaluator: 'rsi-eval',
      baseSha: base, candidateSha: candidate };
    const first = await claimReview(pool, binding);
    assert.equal(first.state, 'running');
    assert.equal((await claimReview(second, binding)).id, first.id, 'restart resumes the in-flight attempt');
    const failed = await finishReview(pool, first.id, {
      passed: false, checks: { traceRetained: true, pathBound: false, receiptBound: true },
      receipt: { recipe: 'phase05-independent-v1' }, reason: 'pathBound 未通过',
    });
    assert.equal(failed.state, 'failed');
    assert.equal(failed.reason, 'pathBound 未通过');
    await pool.query('UPDATE rsi_stages SET evidence=$2 WHERE stage=$1', [stage, {
      review: reviewEvidenceOf(failed),
    }]);
    assert.equal(await promoteRsi(pool, stage, candidate), false);

    const retry = await claimReview(second, binding);
    assert.notEqual(retry.id, first.id);
    assert.equal(retry.attempt, 2);
    assert.equal(retry.state, 'running');
    const passed = await finishReview(pool, retry.id, {
      passed: true, checks: { traceRetained: true, pathBound: true, receiptBound: true },
      receipt: {
        recipeId: 'phase05-independent-v1', evaluator: 'rsi-eval', workOrder: 'aap-phase-05',
        baseSha: base, candidateSha: candidate, stage,
        attemptId: retry.id,
        checks: { traceRetained: true, pathBound: true, receiptBound: true },
      },
    });
    assert.equal(passed.state, 'passed');
    // Replay with different content cannot rewrite the finished attempt.
    await assert.rejects(finishReview(pool, retry.id, {
      passed: true, checks: { traceRetained: true, pathBound: true, receiptBound: true },
      receipt: {
        recipeId: 'phase05-independent-v1', evaluator: 'rsi-eval', workOrder: 'aap-phase-05',
        baseSha: base, candidateSha: candidate, stage,
        attemptId: retry.id,
        at: new Date().toISOString(),
        checks: { traceRetained: true, pathBound: true, receiptBound: true },
      },
    }), /不能改写/);
    const { rows: history } = await pool.query(
      'SELECT id, state FROM rsi_reviews ORDER BY attempt');
    assert.deepEqual(history.map(row => row.state), ['failed', 'passed']);
    const { rows: [stored] } = await pool.query(
      'SELECT state, receipt FROM rsi_reviews WHERE id=$1', [retry.id]);
    assert.equal(stored.state, 'passed');
    assert.equal(stored.receipt.at, undefined);

    await pool.query('UPDATE rsi_stages SET review_id=$2, evidence=$3 WHERE stage=$1', [stage, passed.id, {
      diff: 'diff --git', checks: passed.checks, review: reviewEvidenceOf(passed),
    }]);
    const [a, b] = await Promise.all([
      promoteRsi(pool, stage, candidate),
      promoteRsi(second, stage, candidate),
    ]);
    assert.equal([a, b].filter(Boolean).length, 1);
    const approved = await readRsiStage(pool, stage);
    assert.equal(approved.state, 'approved');
    assert.equal(approved.candidate_sha, candidate);
    assert.equal(approved.evidence?.promotion, 'automatic');
    assert.equal(await promoteRsi(pool, stage, candidate), false);

    // A stale candidate SHA can never be promoted against the approved row.
    const stale = await readRsiStage(second, stage);
    assert.equal(stale?.candidate_sha, candidate);
  } finally {
    await Promise.all([pool.end(), second.end()]);
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});

test('注入可信评测器时真实工作单经评测门禁后才晋级', async () => {
  const evaluator: TrustedEvaluator = {
    id: 'rsi-eval',
    async evaluate() {
      return receipt();
    },
  };
  const outcome = await runTrustedReview(evaluator, {
    recipe: recipeForStage(stage, 'rsi-eval')!,
    stage, trace, workOrder, baseSha: base, candidateSha: candidate, candidateDir: '/frozen',
  }, expected);
  assert.equal(outcome.passed, true);
  const failing: TrustedEvaluator = {
    id: 'rsi-eval',
    async evaluate() {
      return receipt({ checks: { traceRetained: true, pathBound: false, receiptBound: true } });
    },
  };
  const blocked = await runTrustedReview(failing, {
    recipe: recipeForStage(stage, 'rsi-eval')!,
    stage, trace, workOrder, baseSha: base, candidateSha: candidate, candidateDir: '/frozen',
  }, expected);
  assert.equal(blocked.passed, false);
  assert.match(blocked.reason ?? '', /未通过/);
});

test('持续自迭代跨连接去重，只自动验收有基线改进证据的候选', { skip }, async () => {
  const schema = `aap_continuous_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const restarted = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const dir = await mkdtemp(join(tmpdir(), 'aap-reviews-'));
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await migrate(pool);
    assert.equal(await selectImprovementTrace(pool, heartbeatStage), undefined);
    const tasks = new PgTasks(pool);
    const task = await tasks.submit(randomUUID(), { title: 'SSE 任务', input: {} }, {
      key: 'aap.test.v1', steps: [{ key: 'run', capability: 'test.run', needs: [] }], deliveryStep: 'run',
    });
    const job = await tasks.claim(10000);
    assert.ok(job);
    assert.equal(await tasks.finish(job, { output: { artifactId: randomUUID(), sha256: 'a'.repeat(64) } }), true);
    const source = await selectImprovementTrace(pool, heartbeatStage);
    assert.ok(source);
    assert.equal(source.taskId, task.id);
    assert.equal(source.version, 1);
    assert.equal(source.events[0], 'task.review');
    const [order, repeat] = await Promise.all([
      seedRsi(pool, heartbeatStage, base, source), seedRsi(restarted, heartbeatStage, base, source),
    ]);
    assert.equal(order.work_order, repeat.work_order);
    assert.equal((await continuousWorkOrders(restarted)).length, 1);
    assert.equal((await readRsi(pool)).length, 0, 'continuous work cannot become a legacy roadmap stage');
    await pool.query("UPDATE rsi_stages SET state='review', candidate_sha=$2 WHERE stage=$1", [heartbeatStage, candidate]);
    const recipe = recipeForStage(heartbeatStage)!;
    const binding = { stage: heartbeatStage, workOrder: heartbeatStage, baseSha: base, candidateSha: candidate,
      recipeId: recipe.id, evaluator: recipe.evaluator };
    const legacyBinding = { ...binding, recipeId: 'sse-heartbeat-v1' };
    const legacy = await claimReview(pool, legacyBinding);
    const checks = Object.fromEntries(recipe.checks.map(check => [check, true]));
    await finishReview(pool, legacy.id, {
      passed: true, checks, receipt: { ...legacyBinding, attemptId: legacy.id, checks },
    });
    await pool.query('UPDATE rsi_stages SET review_id=$2 WHERE stage=$1', [heartbeatStage, legacy.id]);
    assert.equal(await promoteRsi(pool, heartbeatStage, candidate), false);

    const review = await claimReview(pool, binding);
    assert.notEqual(review.id, legacy.id);
    assert.equal((await claimReview(restarted, binding)).id, review.id);
    const format = (baselineChecks?: Record<string, boolean>) => ({
      passed: true, checks, receipt: { ...binding, attemptId: review.id, checks, baselineChecks },
    });
    await assert.rejects(finishReview(pool, review.id, format()), /缺少同一 Trace/);
    await assert.rejects(finishReview(pool, review.id, format(checks)), /未证明比基线有改进/);
    await assert.rejects(finishReview(pool, review.id, format({ ...checks, idleHeartbeat: false, replayed: false })), /对照检查/);
    const baseline = { ...checks, idleHeartbeat: false, heartbeatIsComment: false };
    const regression = { ...checks, replayed: false };
    await assert.rejects(finishReview(pool, review.id, {
      passed: true, checks: regression, receipt: { ...binding, attemptId: review.id, checks: regression, baselineChecks: baseline },
    }), /未通过项/);
    await finishReview(pool, review.id, format(baseline));
    await pool.query('UPDATE rsi_stages SET review_id=$2 WHERE stage=$1', [heartbeatStage, review.id]);
    assert.equal(await promoteRsi(pool, heartbeatStage, 'c'.repeat(40)), false);
    const promotions = await Promise.all([promoteRsi(pool, heartbeatStage, candidate), promoteRsi(restarted, heartbeatStage, candidate)]);
    assert.deepEqual(promotions.sort(), [false, true]);
    assert.equal((await readRsiStage(pool, heartbeatStage))?.evidence?.promotion, 'automatic');
    assert.equal((await readRsiStage(pool, heartbeatStage))?.review_id, review.id);

    const app = await createApi(tasks, null, { port: 8786, uiDir: dir, artifactDir: dir });
    try {
      const headers = { host: '127.0.0.1:8786', 'x-aap-client': 'sdk' };
      const queue = await app.inject({ method: 'GET', url: '/api/v1/aap/improvements', headers });
      assert.equal(queue.statusCode, 200);
      assert.equal(queue.json()[0].reviewId, review.id);
      assert.equal(queue.json()[0].status, 'approved');
      assert.deepEqual(queue.json()[0].baselineChecks, baseline);
      const obsolete = await app.inject({
        method: 'POST', url: `/api/v1/aap/improvements/${heartbeatStage}/decision`, headers,
        payload: { candidateSha: candidate, reviewId: review.id, outcome: 'approved' },
      });
      assert.equal(obsolete.statusCode, 404);
      const probe = (value: string) => async (pathname: string) => {
        assert.equal(pathname, `/api/v1/tasks/${source.taskId}/preview/${source.version}`);
        return new Response(null, { headers: { 'cache-control': value } });
      };
      assert.equal(await selectImprovementTrace(restarted, previewCacheStage, probe('no-store')), undefined);
      const next = await selectImprovementTrace(restarted, previewCacheStage, probe('public, max-age=0'));
      assert.equal(next?.preview?.cacheControl, 'public, max-age=0');
      assert.equal(next?.cursor, source.cursor);
      const profileFile = join(dir, 'goal.json');
      const profile = { objective: '保护任务交付物的隐私与完整性', constraints: ['只读生产产物'], topics: [previewCacheStage] };
      await writeFile(profileFile, JSON.stringify(profile));
      assert.deepEqual(await loadImprovementGoal(profileFile), profile);
      await writeFile(profileFile, JSON.stringify({ ...profile, topics: ['unregistered'] }));
      await assert.rejects(loadImprovementGoal(profileFile), /已登记/);
      const goal = { objective: profile.objective, constraints: profile.constraints, acceptance: recipeForStage(previewCacheStage)!.checks };
      await seedRsi(restarted, previewCacheStage, candidate, next!, goal);
      assert.deepEqual((await readRsiStage(pool, previewCacheStage))?.goal, goal);
      assert.equal((await seedRsi(pool, previewCacheStage, candidate, next!, goal)).stage, previewCacheStage);
      await assert.rejects(seedRsi(pool, previewCacheStage, candidate, next!, { ...goal, objective: '不同优化目标' }), /不同的优化目标/);
      assert.deepEqual((await continuousWorkOrders(pool)).find(item => item.stage === previewCacheStage)?.goal, goal);
      assert.deepEqual((await readContinuousRsi(pool)).map(row => [row.stage, row.state]), [
        [heartbeatStage, 'approved'], [previewCacheStage, 'queued'],
      ]);
    } finally {
      await app.close();
    }
  } finally {
    await pool.end();
    await restarted.end();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test('通用目标通过已注册工作流运行，并与版本、幂等及 Trace 绑定', { skip }, async () => {
  const schema = `aap_goal_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const dir = await mkdtemp(join(tmpdir(), 'aap-goal-contract-'));
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await migrate(pool);
    const tasks = new PgTasks(pool);
    const inputSchema = Type.Object({ records: Type.Array(Type.String(), { minItems: 1 }) }, { additionalProperties: false });
    const flow = { key: 'records.audit.v1', steps: [{ key: 'audit', capability: 'records.audit', needs: [] }], deliveryStep: 'audit' };
    const app = await createApi(tasks, null, { port: 8786, uiDir: dir, artifactDir: dir, workflows: [
      { flow, title: '记录检查', inputSchema, accepts: input => Check(inputSchema, input) },
    ] });
    try {
      const headers = { host: '127.0.0.1:8786', 'x-aap-client': 'sdk', 'idempotency-key': randomUUID() };
      const list = await app.inject({ method: 'GET', url: '/api/v1/workflows', headers });
      assert.ok(list.json().some((item: { id: string }) => item.id === flow.key));
      const input = { records: ['A', 'B'] };
      const goal = { objective: '检查交接记录', acceptance: ['返回记录条数'], constraints: ['只处理输入记录'] };
      const payload = { workflow: flow.key, title: '交接记录检查', input, goal };
      const submit = (body: unknown) => app.inject({ method: 'POST', url: '/api/v1/tasks', headers, payload: body as object });
      assert.equal((await submit({ ...payload, input: { lines: ['{}'] } })).statusCode, 400);
      assert.equal((await submit({ ...payload, goal: { ...goal, objective: '   ' } })).statusCode, 400);
      const created = await submit(payload);
      assert.equal(created.statusCode, 201);
      const { id } = created.json();
      assert.equal((await submit(payload)).statusCode, 200);
      assert.equal((await submit({ ...payload, goal: { ...goal, objective: '换一个目标' } })).statusCode, 409);
      const claim = await tasks.claim(4000);
      assert.ok(claim);
      assert.equal(claim.taskId, id);
      assert.deepEqual(claim.goal, goal);
      assert.deepEqual(claim.input, input);
      const backend = localBackend(new Map([['records.audit', async (work: Claim) => {
        assert.deepEqual(work.goal, goal);
        const count = (work.input.records as string[]).length;
        return { count, artifactId: work.stepId, sha256: candidate };
      }]]));
      assert.equal(await tasks.finish(claim, { output: await backend.execute(claim, new AbortController().signal) }), true);
      const done = await tasks.snapshot(id);
      assert.equal(done.task.status, 'review');
      assert.equal(done.steps[0].output?.count, 2);
      assert.deepEqual(done.task.goal, goal);
      assert.deepEqual(done.events[0].data.goal, goal);
      const replan = (version: number, changedGoal?: typeof goal) => app.inject({ method: 'POST',
        url: `/api/v1/tasks/${id}/replan`, headers,
        payload: { version, input, ...(changedGoal ? { goal: changedGoal } : {}) } });
      assert.equal((await replan(1)).statusCode, 200);
      assert.deepEqual((await tasks.snapshot(id)).task.goal, goal);
      const newGoal = { ...goal, objective: '重新检查记录' };
      assert.equal((await replan(2, newGoal)).statusCode, 200);
      const replanned = await tasks.snapshot(id);
      assert.equal(replanned.task.version, 3);
      assert.deepEqual(replanned.task.goal, newGoal);
      assert.deepEqual(replanned.events[0].data.goal, goal);
      assert.deepEqual((await tasks.claim(4000))?.goal, newGoal);
    } finally {
      await app.close();
    }
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------- v6-D runtime guardrails */

test('发行模式下只读加载发行根，否则回退仓库根', () => {
  const repoRoot = resolve('repo-root');
  const releaseRoot = resolve('release-root');
  // 绝对路径才视为发行根，否则回退。
  assert.equal(runtimeHarnessRoot(repoRoot, { AAP_RELEASE_ROOT: releaseRoot }), releaseRoot);
  assert.equal(runtimeHarnessRoot(repoRoot, {}), repoRoot);
  assert.equal(runtimeHarnessRoot(repoRoot, { AAP_RELEASE_ROOT: undefined }), repoRoot);
  for (const bad of ['', '   ', 'relative/release', './release']) {
    assert.equal(runtimeHarnessRoot(repoRoot, { AAP_RELEASE_ROOT: bad }), repoRoot, bad);
  }
});

test('可变变更集放行可变层并拒绝任何 TCB 红线', () => {
  assert.doesNotThrow(() => assertMutableChangeSet([
    'harness/general/tools/snapshot.mjs',
    'harness/general/prompts/digest.md',
  ]));
  assert.doesNotThrow(() => assertMutableChangeSet([
    'harness/repo-aap/README.md',
    '.agents/skills/db-migration/SKILL.md',
  ]));
  assert.doesNotThrow(() => assertMutableChangeSet([]));
  for (const file of [
    'src/rsi/runner.ts', 'src/rsi/policy.ts', 'scripts/rsi-eval.mjs',
    'scripts/aap-release.mjs', 'migrations/009_rsi_experiments.sql', '.claude/settings.json',
    '../escape.md', 'C:/Windows/win.ini',
  ]) {
    assert.throws(() => assertMutableChangeSet(['harness/general/ok.md', file]),
      /不可自改 TCB 红线/, file);
  }
  // 历史已登记的 scoped 阶段保留向后兼容，但只有显式选择才生效。
  assert.doesNotThrow(() => assertMutableChangeSet(
    ['src/rsi/runner.ts'], { allowLegacyScoped: true }));
});

test('闭卷 Prompt 不泄露评测断言、失败项或盲测题面', () => {
  const prompt = buildBlindPrompt({
    cwd: 'E:/work/rsi/track-b',
    objective: '让开发 Agent 自己维护工程 Harness 的上下文导航',
    constraints: ['只改可变层', '不新增依赖'],
    devDiagnosisSummary: 'Dev 根因：新 Agent 在 docs/ 入口停在第二层后无法定位模块边界。',
    allowedLayer: 'repo-aap',
  });
  // 任何断言明细、失败检查项或盲测题面关键字都不得出现。
  for (const leaked of [
    'checks', 'failedChecks', 'acceptance', 'heldout', 'hold-out', 'ood', 'assert',
    'traceRetained', 'pathBound', 'skillsFrontmatterValid',
  ]) {
    assert.equal(prompt.toLowerCase().includes(leaked.toLowerCase()), false, leaked);
  }
  assert.ok(prompt.includes('E:/work/rsi/track-b'));
  assert.ok(prompt.includes('让开发 Agent 自己维护工程 Harness 的上下文导航'));
  assert.ok(prompt.includes('只改可变层'));
  assert.ok(prompt.includes('Dev 根因'));
  // 允许层边界与预注册要求必须明示。
  assert.ok(prompt.includes('harness/repo-aap/'));
  assert.ok(prompt.includes('.agents/skills/'));
  assert.ok(prompt.includes('Change Manifest'));

  const general = buildBlindPrompt({
    cwd: '/work/rsi/track-b',
    objective: '让通用脚手架可跨仓复用',
    devDiagnosisSummary: '',
    allowedLayer: 'general',
  });
  assert.ok(general.includes('harness/general/'));
  assert.equal(general.includes('.agents/skills/'), false);
  assert.ok(general.includes('Change Manifest'));
  assert.throws(() => buildBlindPrompt({
    cwd: '', objective: 'x', devDiagnosisSummary: '', allowedLayer: 'general',
  }), /工作树/);
  assert.throws(() => buildBlindPrompt({
    cwd: '/x', objective: '', devDiagnosisSummary: '', allowedLayer: 'general',
  }), /目标/);
  assert.throws(() => buildBlindPrompt({
    cwd: '/x', objective: 'y', devDiagnosisSummary: '', allowedLayer: 'other' as never,
  }), /可变层/);
});
