import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BaselineValidationError,
  EXISTING_TEST_FILES,
  GAPS,
  LIVE_IDS,
  LIVE_INVARIANTS,
  SCHEMA,
  evaluateRedlines,
  parseCliArgs,
  runInvariantCases,
  summarizeCaseResults,
  validateBaselineReport,
} from '../scripts/okr-live-control-baseline.mjs';

function validTestSummary() {
  return {
    files: 2,
    passedFiles: 2,
    failedFiles: 0,
    tests: 10,
    passed: 10,
    failed: 0,
    skipped: 0,
    todo: 0,
    cancelled: 0,
    escaped: 0,
    totalFailed: 0,
    policySelfTest: { ok: true },
    failedFilesDetail: [],
  };
}

function buildReport() {
  const { invariants, metrics, redlines } = runInvariantCases();
  const caseSummary = summarizeCaseResults(invariants);
  const testSummary = validTestSummary();
  return {
    schema: SCHEMA,
    taskId: 'AAP-OKR-LIVE-01',
    liveIds: [...LIVE_IDS],
    environment: { syntheticClock: true },
    testSummary,
    invariants,
    metrics: { ...metrics, redlines },
    redlines,
    gaps: [...GAPS],
    summary: {
      ok: caseSummary.failedCases === 0 && testSummary.totalFailed === 0 && redlines.ok,
      invariants: invariants.length,
      cases: caseSummary.cases,
      passedCases: caseSummary.passedCases,
      failedCases: caseSummary.failedCases,
      passRate: caseSummary.passRate,
      testFiles: testSummary.files,
      tests: testSummary.tests,
      passedTests: testSummary.passed,
      failedTests: testSummary.failed,
      skippedTests: testSummary.skipped,
      todoTests: testSummary.todo,
      cancelledTests: testSummary.cancelled,
      escapedTests: testSummary.escaped,
      totalFailedTests: testSummary.totalFailed,
      failedCasesDetail: caseSummary.failedCasesDetail,
    },
  };
}

test('基线覆盖 LIVE-01..05，登记了相关既有测试与诚实缺口', () => {
  assert.equal(SCHEMA, 'aap.okr.live-control-baseline.v1');
  assert.deepEqual([...LIVE_IDS], ['LIVE-01', 'LIVE-02', 'LIVE-03', 'LIVE-04', 'LIVE-05']);
  assert.equal(LIVE_INVARIANTS.length, 5);
  assert.deepEqual(LIVE_INVARIANTS.map(item => item.liveId), [...LIVE_IDS]);
  for (const item of LIVE_INVARIANTS) {
    assert.equal(typeof item.invariant, 'string');
    assert.ok(item.invariant.length > 0);
    assert.equal(typeof item.description, 'string');
    assert.ok(item.description.length > 0);
  }
  assert.equal(EXISTING_TEST_FILES.includes('mcp/shared/live-control.test.mjs'), true);
  assert.equal(EXISTING_TEST_FILES.includes('mcp/shared/input-router.test.mjs'), true);
  const gapIds = GAPS.map(item => item.id);
  assert.equal(gapIds.includes('real-microphone'), true);
  assert.equal(gapIds.includes('real-speech-model'), true);
  assert.equal(gapIds.includes('real-device-stop-latency'), true);
  assert.equal(gapIds.includes('real-browser-desktop-cursor-overlay'), true);
  for (const gap of GAPS) {
    assert.ok(gap.reason.length > 0, `${gap.id} 必须写明原因`);
  }
});

test('确定性不变量用例全部通过且红线计数全为 0', () => {
  const { invariants, metrics, redlines } = runInvariantCases();
  assert.equal(invariants.length, 5);
  assert.deepEqual(invariants.map(item => item.liveId), [...LIVE_IDS]);
  for (const invariant of invariants) {
    assert.ok(invariant.caseCount >= 2, `${invariant.invariant} 用例数不足`);
    assert.equal(invariant.failed, 0, `${invariant.invariant} 存在失败用例`);
    for (const item of invariant.cases) {
      assert.equal(item.passed, true, `${invariant.invariant}/${item.id}: ${item.error || 'failed'}`);
    }
  }
  const caseSummary = summarizeCaseResults(invariants);
  assert.ok(caseSummary.cases >= 15);
  assert.equal(caseSummary.failedCases, 0);
  assert.equal(caseSummary.passRate, 100);
  assert.equal(redlines.ok, true);
  assert.deepEqual(redlines.violations, []);
  for (const value of Object.values(redlines.values)) assert.equal(value, 0);
  assert.equal(metrics.stopLatencyMs.synthetic, true);
  assert.equal(metrics.stopLatencyMs.voice, 0);
  assert.equal(metrics.stopLatencyMs.text, 0);
  assert.equal(metrics.duplicateEffectiveAppliedCounts.length > 0, true);
  assert.equal(metrics.duplicateEffectiveAppliedCounts.every(value => value === 1), true);
  for (const surface of ['browser', 'desktop']) {
    assert.deepEqual(
      [...new Set(metrics.cursorStateCoverage[surface])].sort(),
      ['executing', 'planned', 'verified'],
      `${surface} 光标状态覆盖不完整`,
    );
  }
});

test('红线判定 fail-closed：非零、缺失或非有限值都判失败', () => {
  const zero = {
    newActionsAfterStopConfirmed: 0,
    actionsAfterPauseConfirmed: 0,
    supersededStepsExecuted: 0,
    duplicateSubmissionsExtraActions: 0,
    resumeWithoutObservationDispatches: 0,
    postCancelAutoResumeActions: 0,
  };
  assert.equal(evaluateRedlines(zero).ok, true);
  const nonzero = evaluateRedlines({ ...zero, duplicateSubmissionsExtraActions: 1 });
  assert.equal(nonzero.ok, false);
  assert.equal(nonzero.violations[0].field, 'duplicateSubmissionsExtraActions');
  const missing = evaluateRedlines({ ...zero, supersededStepsExecuted: undefined });
  assert.equal(missing.ok, false);
  assert.equal(missing.violations[0].reason, 'MISSING_OR_NON_FINITE');
  const notFinite = evaluateRedlines({ ...zero, actionsAfterPauseConfirmed: Number.NaN });
  assert.equal(notFinite.ok, false);
});

test('基线报告校验拒绝缺 LIVE 覆盖、失败用例、非零红线、逃逸测试与汇总不一致', () => {
  const report = buildReport();
  assert.equal(validateBaselineReport(report, { requireOk: true }).ok, true);

  const missingLive = structuredClone(report);
  missingLive.invariants = missingLive.invariants.filter(item => item.liveId !== 'LIVE-05');
  assert.throws(
    () => validateBaselineReport(missingLive),
    error => error instanceof BaselineValidationError && error.code === 'MISSING_LIVE_COVERAGE',
  );

  const failedCase = structuredClone(report);
  failedCase.invariants[0].cases[0].passed = false;
  failedCase.invariants[0].cases[0].error = 'synthetic failure';
  assert.throws(
    () => validateBaselineReport(failedCase),
    error => error instanceof BaselineValidationError && error.code === 'SUMMARY_MISMATCH',
  );

  const nonzeroRedline = structuredClone(report);
  nonzeroRedline.redlines = {
    ok: false,
    values: { ...nonzeroRedline.redlines.values, newActionsAfterStopConfirmed: 2 },
    violations: [{ field: 'newActionsAfterStopConfirmed', reason: 'NON_ZERO_REDLINE', value: 2 }],
  };
  nonzeroRedline.metrics.redlines = nonzeroRedline.redlines;
  assert.throws(
    () => validateBaselineReport(nonzeroRedline),
    error => error instanceof BaselineValidationError && error.code === 'REDLINE_VIOLATION',
  );

  const escaped = structuredClone(report);
  escaped.testSummary.escaped = 1;
  escaped.testSummary.skipped = 1;
  escaped.testSummary.totalFailed = 1;
  escaped.summary.escapedTests = 1;
  escaped.summary.skippedTests = 1;
  escaped.summary.totalFailedTests = 1;
  assert.throws(
    () => validateBaselineReport(escaped),
    error => error instanceof BaselineValidationError && error.code === 'TEST_ESCAPED',
  );

  const inconsistentSummary = structuredClone(report);
  inconsistentSummary.summary.cases = inconsistentSummary.summary.cases + 1;
  assert.throws(
    () => validateBaselineReport(inconsistentSummary),
    error => error instanceof BaselineValidationError && error.code === 'SUMMARY_MISMATCH',
  );
});

test('CLI 参数解析只接受 --out/--json/--help', () => {
  assert.deepEqual(parseCliArgs([]), { outPath: '', json: true, help: false });
  assert.deepEqual(parseCliArgs(['--out', 'okr-evidence/live.json']), { outPath: 'okr-evidence/live.json', json: true, help: false });
  assert.deepEqual(parseCliArgs(['--out=okr-evidence/live.json', '--json']), { outPath: 'okr-evidence/live.json', json: true, help: false });
  assert.equal(parseCliArgs(['--help']).help, true);
  assert.throws(() => parseCliArgs(['--unknown']), /Unknown option/);
  assert.throws(() => parseCliArgs(['--out']), /Missing value/);
});
