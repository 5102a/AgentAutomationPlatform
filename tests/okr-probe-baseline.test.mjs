import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  ATTEMPT_DEADLINE_MS,
  BaselineValidationError,
  COMPARISON_BASELINE_SCENARIO_IDS,
  DESKTOP_AX_BLOCKED,
  EXPECTED_FAULT_SCENARIO_ID,
  FIXTURE_METRICS,
  PROBE_CODES,
  RAW_TEXT_LIMIT,
  REQUIRED_COMPARISON_BASELINE_ATTEMPTS,
  REQUIRED_TOTAL_ATTEMPTS,
  REQUIRED_TRIALS_PER_SCENARIO,
  SCENARIO_IDS,
  SCENARIO_VALIDATORS,
  STATUSES,
  assertCompleteCoverage,
  buildBaselineReport,
  buildFixtureFiles,
  clipText,
  fixtureHash,
  isTimeoutError,
  parseCliArgs,
  percentile,
  round6,
  runSelfTest,
  scenarioSetHash,
  stableStringify,
  summarizeAttempts,
  summarizeAxTree,
  validateBaselineReport,
} from '../scripts/okr-probe-baseline.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/okr-probe-baseline.mjs', import.meta.url));

function syntheticEnvironment(overrides = {}) {
  return {
    gitCommit: 'a'.repeat(40),
    gitDirty: false,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    chromePath: 'chrome',
    chromeProduct: 'HeadlessChrome/0.0.0.0',
    chromeRevision: '0',
    headlessMode: '--headless=new',
    isolatedProfile: true,
    scenarioSetHash: scenarioSetHash(),
    fixtureHash: fixtureHash(),
    ...overrides,
  };
}

function syntheticCleanup(overrides = {}) {
  return { browserClosed: true, childExited: true, profileRemoved: true, residualProcesses: 0, ...overrides };
}

function syntheticAttempts({ trials = REQUIRED_TRIALS_PER_SCENARIO, failing = 0, timingOut = 0, expectedFaults = true } = {}) {
  const attempts = [];
  for (const scenarioId of SCENARIO_IDS) {
    for (let ordinal = 1; ordinal <= trials; ordinal += 1) {
      const index = attempts.length;
      const status = index < failing ? 'error' : (index < failing + timingOut ? 'timeout' : 'ok');
      const record = {
        scenarioId,
        attempt: ordinal,
        status,
        latencyMs: 10 + index,
        expectedTimeout: false,
        expectedError: false,
        timeoutText: null,
        errorText: null,
      };
      if (status === 'timeout') record.timeoutText = `synthetic timeout #${index}`;
      if (status === 'error') record.errorText = `synthetic error #${index}`;
      if (expectedFaults && scenarioId === EXPECTED_FAULT_SCENARIO_ID && status === 'ok') {
        record.expectedTimeout = true;
        record.timeoutText = 'Internal error';
        record.expectedError = true;
        record.errorText = 'PROBE_SELECTOR_MISSING: #missing-control';
      }
      attempts.push(record);
    }
  }
  return attempts;
}

const BASE_ATTEMPT = Object.freeze({
  expectedTimeout: false,
  expectedError: false,
  timeoutText: null,
  errorText: null,
});

function expectCode(fn, code) {
  assert.throws(fn, error => error instanceof BaselineValidationError && error.code === code);
}

test('percentile 使用最近秩口径并对空样本 fail closed', () => {
  const values = Array.from({ length: 100 }, (_, index) => index + 1);
  assert.equal(percentile(values, 50), 50);
  assert.equal(percentile(values, 95), 95);
  assert.equal(percentile(values, 100), 100);
  assert.equal(percentile([42], 95), 42);
  expectCode(() => percentile([], 50), 'EMPTY_DENOMINATOR');
  expectCode(() => percentile([1, 2], 0), 'INVALID_PERCENTILE');
  expectCode(() => percentile([Number.NaN], 50), 'MALFORMED_LATENCY');
});

test('失败、超时与错误全部留在分母里', () => {
  const attempts = syntheticAttempts({ failing: 7, timingOut: 3 });
  const summary = summarizeAttempts(attempts);
  assert.equal(summary.totalAttempts, REQUIRED_TOTAL_ATTEMPTS);
  assert.equal(summary.ok, REQUIRED_TOTAL_ATTEMPTS - 10);
  assert.equal(summary.timeout, 3);
  assert.equal(summary.error, 7);
  assert.equal(summary.latencyMs.sampleCount, REQUIRED_TOTAL_ATTEMPTS);
  assert.equal(summary.perScenario.length, SCENARIO_IDS.length);
  for (const entry of summary.perScenario) {
    assert.equal(entry.ok + entry.timeout + entry.error, entry.attempts);
  }
});

test('预期故障不稀释头条口径，但原始口径同时可见', () => {
  const summary = summarizeAttempts(syntheticAttempts({ failing: 7, timingOut: 3 }));
  assert.equal(summary.expectedTimeout, REQUIRED_TRIALS_PER_SCENARIO);
  assert.equal(summary.expectedError, REQUIRED_TRIALS_PER_SCENARIO);
  assert.equal(summary.unexpectedTimeout, 3);
  assert.equal(summary.unexpectedError, 7);
  assert.equal(summary.rawTimeoutCount, 3 + REQUIRED_TRIALS_PER_SCENARIO);
  assert.equal(summary.rawErrorCount, 7 + REQUIRED_TRIALS_PER_SCENARIO);
  assert.equal(summary.unexpectedTimeoutRate, round6(3 / REQUIRED_TOTAL_ATTEMPTS));
  assert.equal(summary.unexpectedErrorRate, round6(7 / REQUIRED_TOTAL_ATTEMPTS));
  assert.equal(summary.rawTimeoutRate, round6((3 + REQUIRED_TRIALS_PER_SCENARIO) / REQUIRED_TOTAL_ATTEMPTS));
  assert.equal(summary.rawErrorRate, round6((7 + REQUIRED_TRIALS_PER_SCENARIO) / REQUIRED_TOTAL_ATTEMPTS));
  assert.equal(summary.rawTimeoutCount, summary.unexpectedTimeout + summary.expectedTimeout);
  assert.equal(summary.rawErrorCount, summary.unexpectedError + summary.expectedError);
  const faultEntry = summary.perScenario.find(entry => entry.scenarioId === EXPECTED_FAULT_SCENARIO_ID);
  assert.equal(faultEntry.ok, REQUIRED_TRIALS_PER_SCENARIO);
  assert.equal(faultEntry.unexpectedTimeout, 0);
  assert.equal(faultEntry.unexpectedError, 0);
  assert.equal(faultEntry.rawTimeoutCount, REQUIRED_TRIALS_PER_SCENARIO);
  assert.equal(faultEntry.rawErrorCount, REQUIRED_TRIALS_PER_SCENARIO);
});

test('比较基准剔除合成超时场景并单独出分位数', () => {
  const summary = summarizeAttempts(syntheticAttempts());
  const baseline = summary.comparisonBaseline;
  assert.equal(baseline.attempts, REQUIRED_COMPARISON_BASELINE_ATTEMPTS);
  assert.equal(baseline.attempts, 150);
  assert.deepEqual(baseline.scenarioIds, [...COMPARISON_BASELINE_SCENARIO_IDS]);
  assert.equal(baseline.scenarioIds.includes(EXPECTED_FAULT_SCENARIO_ID), false);
  assert.deepEqual(baseline.excludedScenarioIds, [EXPECTED_FAULT_SCENARIO_ID]);
  assert.equal(baseline.latencyMs.sampleCount, REQUIRED_COMPARISON_BASELINE_ATTEMPTS);
  assert.equal(summary.latencyMs.sampleCount, REQUIRED_TOTAL_ATTEMPTS);
  assertCompleteCoverage(summary);

  const missing = JSON.parse(JSON.stringify(summary));
  delete missing.comparisonBaseline;
  expectCode(() => assertCompleteCoverage(missing), 'SUMMARY_INVALID');

  const wrongSet = JSON.parse(JSON.stringify(summary));
  wrongSet.comparisonBaseline.scenarioIds = [...SCENARIO_IDS];
  expectCode(() => assertCompleteCoverage(wrongSet), 'SCENARIO_SET_MISMATCH');

  const shortSamples = JSON.parse(JSON.stringify(summary));
  shortSamples.comparisonBaseline.latencyMs.sampleCount = 149;
  expectCode(() => assertCompleteCoverage(shortSamples), 'COUNT_MISMATCH');

  const brokenIdentity = JSON.parse(JSON.stringify(summary));
  brokenIdentity.rawTimeoutCount += 1;
  expectCode(() => assertCompleteCoverage(brokenIdentity), 'COUNT_MISMATCH');
});

test('畸形与空输入一律 fail closed', () => {
  expectCode(() => summarizeAttempts([]), 'EMPTY_DENOMINATOR');
  expectCode(() => summarizeAttempts(undefined), 'EMPTY_DENOMINATOR');
  expectCode(() => summarizeAttempts([null]), 'MALFORMED_ATTEMPT');
  expectCode(() => summarizeAttempts([{ ...BASE_ATTEMPT, scenarioId: 'ax-tree-structure', attempt: 1, status: 'done', latencyMs: 5 }]), 'MALFORMED_ATTEMPT');
  expectCode(() => summarizeAttempts([{ ...BASE_ATTEMPT, scenarioId: 'ax-tree-structure', attempt: 0, status: 'ok', latencyMs: 5 }]), 'MALFORMED_ATTEMPT');
  expectCode(() => summarizeAttempts([{ ...BASE_ATTEMPT, scenarioId: 'ax-tree-structure', attempt: 1, status: 'ok', latencyMs: -1 }]), 'MALFORMED_ATTEMPT');
  expectCode(() => summarizeAttempts([{ ...BASE_ATTEMPT, scenarioId: 'ax-tree-structure', attempt: 1, status: 'ok', latencyMs: Number.POSITIVE_INFINITY }]), 'MALFORMED_ATTEMPT');
  expectCode(() => summarizeAttempts([{ scenarioId: 'unknown-scenario', attempt: 1, status: 'ok', latencyMs: 5 }]), 'UNKNOWN_SCENARIO');
  expectCode(() => summarizeAttempts([
    { ...BASE_ATTEMPT, scenarioId: 'ax-tree-structure', attempt: 1, status: 'ok', latencyMs: 5 },
    { ...BASE_ATTEMPT, scenarioId: 'ax-tree-structure', attempt: 1, status: 'error', latencyMs: 6, errorText: 'boom' },
  ]), 'DUPLICATE_ATTEMPT');
  expectCode(() => summarizeAttempts([
    { ...BASE_ATTEMPT, scenarioId: 'ax-tree-structure', attempt: 1, status: 'ok', latencyMs: 5 },
    { ...BASE_ATTEMPT, scenarioId: 'ax-tree-structure', attempt: 3, status: 'ok', latencyMs: 6 },
  ]), 'MISSING_ATTEMPT');
});

test('预期故障标记与原始文本缺失一律 fail closed', () => {
  expectCode(() => summarizeAttempts([
    { ...BASE_ATTEMPT, scenarioId: 'ax-tree-structure', attempt: 1, status: 'ok', latencyMs: 5, expectedTimeout: 'yes' },
  ]), 'MALFORMED_ATTEMPT');
  expectCode(() => summarizeAttempts([
    { ...BASE_ATTEMPT, scenarioId: 'ax-tree-structure', attempt: 1, status: 'ok', latencyMs: 5, expectedError: true, errorText: 'boom' },
  ]), 'UNEXPECTED_FAULT_FLAG');
  expectCode(() => summarizeAttempts([
    { ...BASE_ATTEMPT, scenarioId: EXPECTED_FAULT_SCENARIO_ID, attempt: 1, status: 'ok', latencyMs: 5, expectedTimeout: true },
  ]), 'RAW_TEXT_MISSING');
  expectCode(() => summarizeAttempts([
    { ...BASE_ATTEMPT, scenarioId: 'ax-tree-structure', attempt: 1, status: 'timeout', latencyMs: 5 },
  ]), 'RAW_TEXT_MISSING');
  expectCode(() => summarizeAttempts([
    { ...BASE_ATTEMPT, scenarioId: 'ax-tree-structure', attempt: 1, status: 'error', latencyMs: 5 },
  ]), 'RAW_TEXT_MISSING');
  expectCode(() => summarizeAttempts([
    { ...BASE_ATTEMPT, scenarioId: 'ax-tree-structure', attempt: 1, status: 'ok', latencyMs: 5, timeoutText: '' },
  ]), 'MALFORMED_ATTEMPT');
});

test('预期故障标记与非 ok 状态冲突一律 fail closed（场景 6 路径 2 误超时）', () => {
  const baseReport = buildBaselineReport({
    command: 'unit-test',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:01:00.000Z',
    durationMs: 60_000,
    environment: syntheticEnvironment(),
    cleanup: syntheticCleanup(),
    attempts: syntheticAttempts(),
  });

  const pathTwoMisTimeout = {
    ...BASE_ATTEMPT,
    scenarioId: EXPECTED_FAULT_SCENARIO_ID,
    attempt: 1,
    status: 'timeout',
    latencyMs: 5,
    expectedError: true,
    timeoutText: 'CDP_TIMEOUT: Runtime.evaluate exceeded 3000ms',
    errorText: 'PROBE_SELECTOR_MISSING: #missing-control',
  };
  expectCode(() => summarizeAttempts([pathTwoMisTimeout]), 'EXPECTED_FAULT_STATUS_CONFLICT');

  expectCode(() => summarizeAttempts([
    {
      ...BASE_ATTEMPT,
      scenarioId: EXPECTED_FAULT_SCENARIO_ID,
      attempt: 1,
      status: 'error',
      latencyMs: 5,
      expectedTimeout: true,
      timeoutText: 'Internal error',
      errorText: 'boom',
    },
  ]), 'EXPECTED_FAULT_STATUS_CONFLICT');

  const tamperedReport = JSON.parse(JSON.stringify(baseReport));
  const faultAttempt = tamperedReport.attempts.find(attempt => attempt.scenarioId === EXPECTED_FAULT_SCENARIO_ID);
  faultAttempt.status = 'timeout';
  faultAttempt.timeoutText = 'Internal error';
  expectCode(() => validateBaselineReport(tamperedReport), 'EXPECTED_FAULT_STATUS_CONFLICT');

  const conflictingSummary = JSON.parse(JSON.stringify(summarizeAttempts(syntheticAttempts())));
  const faultEntry = conflictingSummary.perScenario.find(entry => entry.scenarioId === EXPECTED_FAULT_SCENARIO_ID);
  faultEntry.ok = REQUIRED_TRIALS_PER_SCENARIO - 1;
  faultEntry.timeout = 1;
  faultEntry.unexpectedTimeout = 0;
  expectCode(() => assertCompleteCoverage(conflictingSummary), 'COUNT_MISMATCH');
});

test('分母不足或场景集合不一致时拒绝出报告', () => {
  const shortSummary = summarizeAttempts(syntheticAttempts({ trials: REQUIRED_TRIALS_PER_SCENARIO - 1 }));
  expectCode(() => assertCompleteCoverage(shortSummary), 'INSUFFICIENT_DENOMINATOR');

  const droppedScenario = summarizeAttempts(
    syntheticAttempts().filter(attempt => attempt.scenarioId !== 'scroll-then-locate'),
    { scenarioIds: SCENARIO_IDS.filter(id => id !== 'scroll-then-locate') },
  );
  expectCode(() => assertCompleteCoverage(droppedScenario), 'SCENARIO_SET_MISMATCH');

  expectCode(() => buildBaselineReport({
    environment: syntheticEnvironment(),
    cleanup: syntheticCleanup(),
    attempts: syntheticAttempts({ trials: 5 }),
  }), 'INSUFFICIENT_DENOMINATOR');
});

test('完整报告可校验，被篡改的报告一律拒绝', () => {
  const report = buildBaselineReport({
    command: 'unit-test',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:01:00.000Z',
    durationMs: 60_000,
    environment: syntheticEnvironment(),
    cleanup: syntheticCleanup(),
    attempts: syntheticAttempts({ failing: 4, timingOut: 1 }),
  });
  assert.equal(validateBaselineReport(report), report);
  assert.equal(typeof report.startedAt, 'string');
  assert.equal(typeof report.finishedAt, 'string');
  assert.equal(report.durationMs, 60_000);
  assert.equal(report.coverage.desktopAx.status, DESKTOP_AX_BLOCKED.status);
  assert.equal(report.coverage.desktopAx.attempts, 0);
  assert.equal(report.coverage.desktopAx.denominatorIncluded, false);
  assert.equal(report.measurement.attemptDeadlineMs, ATTEMPT_DEADLINE_MS);

  const tamperedSummary = JSON.parse(JSON.stringify(report));
  tamperedSummary.summary.unexpectedTimeoutRate = 0;
  expectCode(() => validateBaselineReport(tamperedSummary), 'SUMMARY_MISMATCH');

  const tamperedRaw = JSON.parse(JSON.stringify(report));
  tamperedRaw.summary.rawErrorCount = 0;
  expectCode(() => validateBaselineReport(tamperedRaw), 'SUMMARY_MISMATCH');

  const shrunk = JSON.parse(JSON.stringify(report));
  shrunk.attempts = shrunk.attempts.slice(0, REQUIRED_TOTAL_ATTEMPTS - 1);
  expectCode(() => validateBaselineReport(shrunk), 'INSUFFICIENT_DENOMINATOR');

  const residual = JSON.parse(JSON.stringify(report));
  residual.cleanup.residualProcesses = 1;
  expectCode(() => validateBaselineReport(residual), 'CLEANUP_FAILED');

  const keptProfile = JSON.parse(JSON.stringify(report));
  keptProfile.cleanup.profileRemoved = false;
  expectCode(() => validateBaselineReport(keptProfile), 'CLEANUP_FAILED');

  const desktopRun = JSON.parse(JSON.stringify(report));
  desktopRun.coverage.desktopAx.attempts = 90;
  expectCode(() => validateBaselineReport(desktopRun), 'COVERAGE_VIOLATION');

  const headful = JSON.parse(JSON.stringify(report));
  headful.environment.headlessMode = '--headless';
  expectCode(() => validateBaselineReport(headful), 'ENVIRONMENT_UNAVAILABLE');

  const badCommit = JSON.parse(JSON.stringify(report));
  badCommit.environment.gitCommit = 'HEAD';
  expectCode(() => validateBaselineReport(badCommit), 'ENVIRONMENT_UNAVAILABLE');

  const badSchema = JSON.parse(JSON.stringify(report));
  badSchema.schema = 'aap.okr.probe-baseline.v0';
  expectCode(() => validateBaselineReport(badSchema), 'SCHEMA_MISMATCH');

  const missingTiming = JSON.parse(JSON.stringify(report));
  delete missingTiming.durationMs;
  expectCode(() => validateBaselineReport(missingTiming), 'REPORT_INVALID');
});

test('冻结的场景集合与 fixture 哈希稳定且无外链', () => {
  assert.equal(new Set(SCENARIO_IDS).size, 6);
  assert.equal(REQUIRED_TRIALS_PER_SCENARIO, 30);
  assert.equal(REQUIRED_TOTAL_ATTEMPTS, 180);
  assert.match(scenarioSetHash(), /^sha256:[0-9a-f]{64}$/);
  assert.match(fixtureHash(), /^sha256:[0-9a-f]{64}$/);
  assert.equal(scenarioSetHash(), scenarioSetHash());
  assert.equal(fixtureHash(), fixtureHash());

  const files = buildFixtureFiles();
  assert.deepEqual(Object.keys(files).sort(), ['/frame.html', '/probe.html']);
  for (const [name, html] of Object.entries(files)) {
    assert.equal(/https?:\/\//i.test(html), false, `${name} 不得引用外部资源`);
    assert.equal(/<script[^>]+src=/i.test(html), false, `${name} 不得引用外部脚本`);
  }
  assert.match(files['/probe.html'], /id="metrics-table"/);
  assert.match(files['/probe.html'], /id="child-frame"/);
  assert.match(files['/probe.html'], /tailButton\.id = 'tail-target'/);
  assert.match(files['/probe.html'], /attachShadow/);
  assert.match(files['/frame.html'], /id="frame-action"/);
  assert.equal(FIXTURE_METRICS.length, 12);
  assert.equal(STATUSES.join(','), 'ok,timeout,error');
});

test('场景校验器拒绝空载荷并接受规范载荷', () => {
  for (const [id, validator] of Object.entries(SCENARIO_VALIDATORS)) {
    assert.equal(typeof validator, 'function', `${id} 缺少校验器`);
    assert.notEqual(validator({}), null, `${id} 不应接受空载荷`);
  }
  assert.equal(SCENARIO_VALIDATORS['table-text-extract']({
    title: 'AAP OKR Probe Fixture',
    heading: 'AAP OKR probe fixture',
    summary: 'Baseline fixture summary: 12 metrics and 260 rows.',
    headers: ['Metric', 'Value'],
    totalRows: FIXTURE_METRICS.length,
    firstRow: { Metric: FIXTURE_METRICS[0][0] },
  }), null);
  assert.equal(SCENARIO_VALIDATORS['timeout-error-path']({ timeoutObserved: true, errorObserved: true }), null);
  assert.notEqual(SCENARIO_VALIDATORS['timeout-error-path']({ timeoutObserved: true, errorObserved: false }), null);
  assert.equal(SCENARIO_VALIDATORS['scroll-then-locate']({
    found: true,
    text: 'Tail action',
    scrollTop: 4000,
    viewportHeight: 800,
    rectTop: 700,
    rectBottom: 800,
  }), null);
  assert.notEqual(SCENARIO_VALIDATORS['scroll-then-locate']({
    found: true,
    text: 'Tail action',
    scrollTop: 0,
    viewportHeight: 800,
    rectTop: 5000,
    rectBottom: 5100,
  }), null);
});

test('AX 树摘要保持纯函数语义', () => {
  const summary = summarizeAxTree([
    { role: { value: 'heading' }, name: { value: 'AAP OKR probe fixture' } },
    { role: { value: 'button' }, name: { value: 'Apply filter' } },
    { role: { value: 'generic' } },
  ]);
  assert.deepEqual(summary, {
    nodeCount: 3,
    namedCount: 2,
    roles: { heading: 1, button: 1, generic: 1 },
  });
  expectCode(() => summarizeAxTree('nope'), 'AX_TREE_INVALID');
});

test('超时分类只认超时语义', () => {
  assert.equal(isTimeoutError(Object.assign(new Error('x'), { code: 'CDP_TIMEOUT' })), true);
  assert.equal(isTimeoutError(Object.assign(new Error('x'), { code: 'ATTEMPT_DEADLINE' })), true);
  assert.equal(isTimeoutError(Object.assign(new Error('x'), { code: 'PROBE_TIMEOUT' })), true);
  assert.equal(isTimeoutError(new Error('Script evaluation timed out')), true);
  assert.equal(isTimeoutError(new Error('PROBE_SELECTOR_MISSING: #absent-control')), false);
  assert.equal(isTimeoutError(Object.assign(new Error('x'), { code: 'SCENARIO_ASSERTION_FAILED' })), false);
});

test('裸 Internal error 不再被误判为超时', () => {
  assert.equal(isTimeoutError(new Error('Internal error')), false);
  assert.equal(isTimeoutError(Object.assign(new Error('Internal error'), { code: 'CDP_PROTOCOL_ERROR' })), false);
  assert.equal(
    isTimeoutError(Object.assign(new Error('Internal error'), { code: 'CDP_PROTOCOL_ERROR', engineTimeoutRequested: true })),
    true,
  );
  assert.equal(clipText('x'.repeat(RAW_TEXT_LIMIT + 10)).endsWith('[truncated]'), true);
  assert.equal(clipText('short text'), 'short text');
});

test('CLI 参数解析对未知与缺值参数 fail closed', () => {
  assert.deepEqual(parseCliArgs(['--json', '--out', 'report.json']), {
    json: true,
    out: 'report.json',
    selfTest: false,
    help: false,
  });
  assert.equal(parseCliArgs(['--self-test']).selfTest, true);
  assert.equal(parseCliArgs(['--help']).help, true);
  expectCode(() => parseCliArgs(['--trials', '5']), 'INVALID_ARGS');
  expectCode(() => parseCliArgs(['--out']), 'INVALID_ARGS');
  expectCode(() => parseCliArgs(['--out', '--json']), 'INVALID_ARGS');
  expectCode(() => parseCliArgs(['--self-test', '--out', 'x.json']), 'INVALID_ARGS');
  expectCode(() => parseCliArgs('not-an-array'), 'INVALID_ARGS');
});

test('自检覆盖统计、闸门与哈希', () => {
  const results = runSelfTest();
  assert.equal(results.length, 11);
});

test('探查代码全部通过只读静态校验，凭证读取被拦截', async () => {
  const probeModule = await import('../mcp/browser_task/browser-readonly-probe.mjs');
  for (const [name, code] of Object.entries(PROBE_CODES)) {
    assert.equal(probeModule.validateReadOnlyProbeCode(code), code.trim(), `${name} 未通过只读校验`);
    assert.equal(code.length <= probeModule.MAX_PROBE_CODE_CHARS, true, `${name} 超出长度上限`);
  }
  assert.throws(
    () => probeModule.validateReadOnlyProbeCode('return document.cookie'),
    error => error.code === 'READ_ONLY_PROBE_REJECTED',
  );
});

test('CLI 对非法参数与自检给出真实退出码', () => {
  const bad = spawnSync(process.execPath, [SCRIPT_PATH, '--trials', '5'], { encoding: 'utf8', windowsHide: true });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /参数错误/);

  const missingOut = spawnSync(process.execPath, [SCRIPT_PATH, '--out'], { encoding: 'utf8', windowsHide: true });
  assert.equal(missingOut.status, 2);

  const selfTest = spawnSync(process.execPath, [SCRIPT_PATH, '--self-test'], { encoding: 'utf8', windowsHide: true });
  assert.equal(selfTest.status, 0);
  assert.match(selfTest.stdout, /self-test ok/);
});

test('stableStringify 与摘要口径可复现', () => {
  assert.equal(stableStringify({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
  const first = summarizeAttempts(syntheticAttempts({ failing: 2 }));
  const second = summarizeAttempts(syntheticAttempts({ failing: 2 }));
  assert.equal(stableStringify(first), stableStringify(second));
});
