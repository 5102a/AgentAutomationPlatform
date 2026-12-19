import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const scriptPath = new URL('../scripts/okr-agent-acceptance-baseline.mjs', import.meta.url);
const scriptFile = fileURLToPath(scriptPath);

type EvidenceFlags = {
  modelReceiptConsistent: boolean;
  executionReport: boolean;
  commandAndExitCode: boolean;
  independentReviewReceipt: boolean;
  evidencePathOrHash: boolean;
};

type TaskInput = {
  taskId?: string;
  category?: string;
  firstRoundExecutionOutcome: string;
  reviewVerdict: string;
  reworkRounds: number;
  retryAttempts: number;
  hadTimeout?: boolean;
  evidence?: Partial<EvidenceFlags>;
};

type BaselineModule = {
  FIXED_COHORT_SIZE: number;
  REQUIRED_EVIDENCE_FIELDS: readonly string[];
  validateSourceSnapshots(item34: unknown, work: unknown): unknown;
  selectFixedCohort(item34: unknown, work: unknown, options?: { cohortSize?: number }): {
    selected: Array<{ familyKey: string; category: string; isReview: boolean; firstDispatch: { dispatchId: string } }>;
    excludedWorking: Array<{ dispatchId: string }>;
    excludedReview: Array<{ familyKey: string }>;
    totalSettledLinks: number;
  };
  evaluateTaskAcceptance(task: TaskInput): { firstPassAccepted: boolean; failureReasons: string[] };
  evaluateEvidenceCompleteness(evidence: unknown): {
    completeCount: number;
    totalRequired: number;
    complete: boolean;
    missingFields: string[];
  };
  computeAcceptanceMetrics(tasks: TaskInput[], options?: { expectedDenominator?: number }): {
    a0: { numerator: number; denominator: number; rate: number; percent: number };
    evidenceCompleteness: {
      fieldsComplete: number;
      fieldsTotal: number;
      fieldRate: number;
      fieldPercent: number;
      tasksComplete: number;
      tasksTotal: number;
      taskRate: number;
      taskPercent: number;
      meetsQ1Target100Percent: boolean;
      missingByField: Record<string, { count: number; taskIds: string[] }>;
    };
    targets: {
      q3FixedMinRate: number;
      q3BlindMinRate: number;
      yearEndFixedMinRate: number;
      yearEndBlindMinRate: number;
    };
    byCategory: Record<string, { total: number; firstPassAccepted: number; a0Rate: number }>;
  };
  runSelfTest(): { ok: boolean; total: number; passed: number; failed: number };
  parseArgs(argv: string[]): { json: boolean; out: string | null; selfTest: boolean; help: boolean; item34Path: string; workPath: string };
};

async function loadModule(): Promise<BaselineModule> {
  return await import(scriptPath.href) as BaselineModule;
}

function allEvidenceTrue(): EvidenceFlags {
  return {
    modelReceiptConsistent: true,
    executionReport: true,
    commandAndExitCode: true,
    independentReviewReceipt: true,
    evidencePathOrHash: true,
  };
}

test('evaluateTaskAcceptance treats rework, retries, failures, timeouts, and unreviewed work as first-pass failures', async () => {
  const mod = await loadModule();

  assert.deepEqual(
    mod.evaluateTaskAcceptance({
      firstRoundExecutionOutcome: 'succeeded',
      reviewVerdict: 'passed',
      reworkRounds: 0,
      retryAttempts: 0,
      hadTimeout: false,
    }),
    { firstPassAccepted: true, failureReasons: [] },
  );

  assert.equal(
    mod.evaluateTaskAcceptance({
      firstRoundExecutionOutcome: 'succeeded',
      reviewVerdict: 'unconditional_pass',
      reworkRounds: 0,
      retryAttempts: 0,
    }).firstPassAccepted,
    true,
  );

  const reworked = mod.evaluateTaskAcceptance({
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'passed',
    reworkRounds: 1,
    retryAttempts: 0,
  });
  assert.equal(reworked.firstPassAccepted, false);
  assert.deepEqual(reworked.failureReasons, ['rework_1']);

  const retried = mod.evaluateTaskAcceptance({
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'passed',
    reworkRounds: 0,
    retryAttempts: 2,
  });
  assert.equal(retried.firstPassAccepted, false);
  assert.deepEqual(retried.failureReasons, ['retried_2']);

  const conditional = mod.evaluateTaskAcceptance({
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'conditional_pass',
    reworkRounds: 0,
    retryAttempts: 0,
  });
  assert.equal(conditional.firstPassAccepted, false);
  assert.deepEqual(conditional.failureReasons, ['review_conditional_pass']);

  const timedOut = mod.evaluateTaskAcceptance({
    firstRoundExecutionOutcome: 'timed_out',
    reviewVerdict: 'not_reviewed',
    reworkRounds: 0,
    retryAttempts: 0,
    hadTimeout: true,
  });
  assert.equal(timedOut.firstPassAccepted, false);
  assert.ok(timedOut.failureReasons.includes('first_round_timed_out'));
  assert.ok(timedOut.failureReasons.includes('timeout'));
  assert.ok(timedOut.failureReasons.includes('review_not_reviewed'));

  const unreviewed = mod.evaluateTaskAcceptance({
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'not_independently_reviewed',
    reworkRounds: 0,
    retryAttempts: 0,
  });
  assert.equal(unreviewed.firstPassAccepted, false);
  assert.deepEqual(unreviewed.failureReasons, ['review_not_independently_reviewed']);
});

test('evaluateEvidenceCompleteness detects every missing or non-boolean-true required field', async () => {
  const mod = await loadModule();

  assert.deepEqual(mod.evaluateEvidenceCompleteness(allEvidenceTrue()), {
    completeCount: 5,
    totalRequired: 5,
    complete: true,
    missingFields: [],
  });

  const partial = mod.evaluateEvidenceCompleteness({
    modelReceiptConsistent: false,
    executionReport: true,
    commandAndExitCode: 'true' as unknown as boolean,
    independentReviewReceipt: true,
    evidencePathOrHash: false,
  });
  assert.equal(partial.complete, false);
  assert.equal(partial.completeCount, 2);
  assert.deepEqual(partial.missingFields, [
    'modelReceiptConsistent',
    'commandAndExitCode',
    'evidencePathOrHash',
  ]);

  const missingObj = mod.evaluateEvidenceCompleteness(null);
  assert.equal(missingObj.complete, false);
  assert.equal(missingObj.completeCount, 0);
  assert.equal(missingObj.missingFields.length, mod.REQUIRED_EVIDENCE_FIELDS.length);
});

test('computeAcceptanceMetrics keeps failures, timeouts, and missing evidence in fixed denominator', async () => {
  const mod = await loadModule();
  const tasks: TaskInput[] = [
    // 4 clean first-pass accepts (complete evidence)
    ...Array.from({ length: 4 }, (_, i) => ({
      taskId: `pass-${i}`,
      category: 'tooling',
      firstRoundExecutionOutcome: 'succeeded',
      reviewVerdict: 'passed',
      reworkRounds: 0,
      retryAttempts: 0,
      evidence: allEvidenceTrue(),
    })),
    // 6 reworked/retried (must NOT count in numerator even with final passed verdict)
    ...Array.from({ length: 6 }, (_, i) => ({
      taskId: `rework-${i}`,
      category: 'execution',
      firstRoundExecutionOutcome: 'succeeded',
      reviewVerdict: 'passed',
      reworkRounds: i < 3 ? 1 : 0,
      retryAttempts: i >= 3 ? 1 : 0,
      evidence: {
        ...allEvidenceTrue(),
        modelReceiptConsistent: false,
      },
    })),
    // 5 failed or timed out (stay in denominator)
    ...Array.from({ length: 5 }, (_, i) => ({
      taskId: `fail-${i}`,
      category: 'execution',
      firstRoundExecutionOutcome: i === 0 ? 'timed_out' : 'failed',
      reviewVerdict: 'not_reviewed',
      reworkRounds: 0,
      retryAttempts: 0,
      hadTimeout: i === 0,
      evidence: {
        modelReceiptConsistent: false,
        executionReport: false,
        commandAndExitCode: false,
        independentReviewReceipt: false,
        evidencePathOrHash: false,
      },
    })),
    // 5 unreviewed succeeded
    ...Array.from({ length: 5 }, (_, i) => ({
      taskId: `unrev-${i}`,
      category: 'independent_review',
      firstRoundExecutionOutcome: 'succeeded',
      reviewVerdict: 'not_independently_reviewed',
      reworkRounds: 0,
      retryAttempts: 0,
      evidence: {
        ...allEvidenceTrue(),
        independentReviewReceipt: false,
      },
    })),
  ];

  const metrics = mod.computeAcceptanceMetrics(tasks, { expectedDenominator: 20 });
  assert.equal(metrics.a0.numerator, 4);
  assert.equal(metrics.a0.denominator, 20);
  assert.equal(metrics.a0.rate, 0.2);
  assert.equal(metrics.a0.percent, 20);
  assert.equal(metrics.evidenceCompleteness.fieldsComplete, 20 + 24 + 0 + 20);
  assert.equal(metrics.evidenceCompleteness.fieldsTotal, 100);
  assert.equal(metrics.evidenceCompleteness.fieldRate, 0.64);
  assert.equal(metrics.evidenceCompleteness.tasksComplete, 4);
  assert.equal(metrics.evidenceCompleteness.meetsQ1Target100Percent, false);
  assert.equal(metrics.evidenceCompleteness.missingByField.modelReceiptConsistent.count, 11);
  assert.equal(metrics.evidenceCompleteness.missingByField.independentReviewReceipt.count, 10);
  assert.equal(metrics.targets.q3FixedMinRate, 0.8);
  assert.equal(metrics.targets.yearEndFixedMinRate, 0.9);
  assert.equal(metrics.byCategory.tooling.firstPassAccepted, 4);
  assert.equal(metrics.byCategory.execution.total, 11);
  assert.equal(metrics.byCategory.execution.firstPassAccepted, 0);
});

test('validateSourceSnapshots and computeAcceptanceMetrics fail closed on empty or malformed inputs', async () => {
  const mod = await loadModule();

  assert.throws(() => mod.validateSourceSnapshots(null, null), /item34/);
  assert.throws(() => mod.validateSourceSnapshots({ result: { item: { links: [] }, events: [] } }, { result: { items: [] } }), /为空/);
  assert.throws(
    () => mod.validateSourceSnapshots(
      { result: { item: { links: [{ ref: 'ctx_1', state: 'completed' }] }, events: [] } },
      { result: { items: [] } },
    ),
    /startedAt/,
  );
  assert.throws(
    () => mod.validateSourceSnapshots(
      { result: { item: { links: [{ ref: 'ctx_1', state: 'completed', startedAt: 1 }] }, events: [] } },
      {},
    ),
    /work\.result\.items/,
  );
  assert.throws(() => mod.computeAcceptanceMetrics([]), /分母不可为 0/);
  assert.throws(() => mod.computeAcceptanceMetrics([{ firstRoundExecutionOutcome: 'succeeded', reviewVerdict: 'passed', reworkRounds: 0, retryAttempts: 0 }], { expectedDenominator: 20 }), /固定口径/);
  assert.throws(() => mod.computeAcceptanceMetrics([{ firstRoundExecutionOutcome: 'succeeded', reviewVerdict: 'passed', reworkRounds: 0, retryAttempts: 0 }], { expectedDenominator: 0 }), /正整数/);
});

test('selectFixedCohort excludes working dispatches and fills remaining quota chronologically without outcome peeking', async () => {
  const mod = await loadModule();
  const item34 = {
    result: {
      item: {
        links: [
          { ref: 'ctx_exec_1', state: 'failed', agent: 'codex', startedAt: 1000, title: '执行任务 1' },
          { ref: 'ctx_exec_2', state: 'completed', agent: 'codex', startedAt: 2000, title: '工具基线 2' },
          { ref: 'ctx_rev_early', state: 'failed', agent: 'codex', startedAt: 1500, title: '任务 A 独立复核' },
          { ref: 'ctx_rev_mid', state: 'completed', agent: 'codex', startedAt: 2500, title: '任务 B 独立复核' },
          { ref: 'ctx_rev_late', state: 'completed', agent: 'codex', startedAt: 3500, title: '任务 C 独立复核' },
          { ref: 'ctx_working', state: 'working', agent: 'codex', startedAt: 4000, title: '在制任务' },
        ],
      },
      events: [],
    },
  };
  const work = { result: { items: [] } };
  const selected = mod.selectFixedCohort(item34, work, { cohortSize: 4 });
  assert.equal(selected.selected.length, 4);
  assert.deepEqual(selected.excludedWorking.map(x => x.dispatchId), ['ctx_working']);
  assert.deepEqual(selected.excludedReview.map(x => x.familyKey), ['ctx_rev_late']);
  assert.deepEqual(
    selected.selected.map(x => x.firstDispatch.dispatchId),
    ['ctx_exec_1', 'ctx_rev_early', 'ctx_exec_2', 'ctx_rev_mid'],
  );
});

test('runSelfTest passes and CLI fails closed on missing or malformed source files', async () => {
  const mod = await loadModule();
  const selfTest = mod.runSelfTest();
  assert.equal(selfTest.ok, true);
  assert.equal(selfTest.failed, 0);

  const dir = await mkdtemp(join(tmpdir(), 'aap-okr-accept-test-'));
  try {
    const badFile = join(dir, 'bad.json');
    await writeFile(badFile, '{not-json', 'utf8');
    await assert.rejects(
      execFileAsync(process.execPath, [scriptFile, '--item34', badFile, '--work', badFile], { windowsHide: true }),
    );
    await assert.rejects(
      execFileAsync(process.execPath, [scriptFile, '--item34', join(dir, 'missing.json'), '--work', badFile], { windowsHide: true }),
    );
    const { stdout } = await execFileAsync(
      process.execPath,
      [scriptFile, '--self-test', '--json'],
      { windowsHide: true },
    );
    const parsed = JSON.parse(stdout) as { ok: boolean; passed: number; total: number };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.passed, parsed.total);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
