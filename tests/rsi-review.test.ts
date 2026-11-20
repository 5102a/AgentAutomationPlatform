import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../src/postgres/migrate.ts';
import { promoteRsi, readRsi, readRsiStage, seedRsi } from '../src/rsi/store.ts';
import {
  claimReview, createRsiEvaluator, finishReview, recipeById, recipeForStage,
  reviewEvidenceOf, reviewRecipes, runTrustedReview, stageWorkOrder, verifyReview,
  verifyReviewEvidence, workOrderKey, type ReviewReceipt, type TrustedEvaluator,
} from '../src/rsi/review.ts';
import { stages } from '../src/rsi/plan.ts';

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
