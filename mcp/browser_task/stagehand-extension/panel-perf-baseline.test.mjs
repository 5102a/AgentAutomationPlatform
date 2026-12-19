import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  nearestRankPercentile,
  summarizeSamples,
  parseArgs,
  classifyNetworkUrl,
  computeExitCode,
  buildChromeArgs,
} from '../../../scripts/okr-panel-perf-baseline.mjs';

const SCENARIOS = [
  'panel_open_first_paint',
  'theme_switch',
  'tab_switch',
  'input_type',
  'input_clear',
  'button_action',
  'allow_action',
];

function passingScenarios(samples = 20) {
  return Object.fromEntries(SCENARIOS.map(name => [name, {
    sampleCount: samples,
    successes: samples,
    failures: 0,
    timeouts: 0,
    consoleErrorCount: 0,
    pageErrorCount: 0,
    failedRequestCount: 0,
    httpErrorCount: 0,
    crashCount: 0,
    logErrorCount: 0,
    unexpectedRequestCount: 0,
  }]));
}

function passingSummary(samples = 140) {
  return {
    totalSamples: samples,
    successes: samples,
    failures: 0,
    timeouts: 0,
    consoleErrorCount: 0,
    pageErrorCount: 0,
    failedRequestCount: 0,
    httpErrorCount: 0,
    crashCount: 0,
    logErrorCount: 0,
    unexpectedRequestCount: 0,
  };
}

function passingCleanup() {
  return {
    browserExited: true,
    forceKilled: false,
    leftoverProcessCount: 0,
    serverClosed: true,
    profileRemoved: true,
    errors: [],
  };
}

function passingReport(overrides = {}) {
  return {
    scenarios: passingScenarios(),
    summary: passingSummary(),
    cleanup: passingCleanup(),
    fatalError: null,
    ...overrides,
  };
}

test('nearestRankPercentile computes nearest-rank P50, P95 and P100', () => {
  const values = Array.from({ length: 20 }, (_, index) => index + 1);
  assert.equal(nearestRankPercentile(values, 50), 10);
  assert.equal(nearestRankPercentile(values, 95), 19);
  assert.equal(nearestRankPercentile(values, 100), 20);
  assert.equal(nearestRankPercentile([], 95), null);
  assert.equal(nearestRankPercentile([5, 'bad', null, 1, 3], 50), 1);
  assert.throws(() => nearestRankPercentile([1, 2], -1), RangeError);
  assert.throws(() => nearestRankPercentile([1, 2], 101), RangeError);
  assert.throws(() => nearestRankPercentile([1, 2], 'nope'), RangeError);
});

test('summarizeSamples counts failures and timeouts in the denominator', () => {
  const samples = [
    ...Array.from({ length: 17 }, (_, index) => ({ index, ok: true, timedOut: false, durationMs: index + 1 })),
    { index: 17, ok: false, timedOut: false, durationMs: 500, error: 'prepare failed', phase: 'prepare' },
    { index: 18, ok: false, timedOut: false, durationMs: 600, error: 'action failed', phase: 'action' },
    { index: 19, ok: false, timedOut: true, durationMs: 5000, error: 'timeout', phase: 'action' },
  ];
  const summary = summarizeSamples(samples);
  assert.equal(summary.sampleCount, 20);
  assert.equal(summary.successes, 17);
  assert.equal(summary.failures, 2);
  assert.equal(summary.timeouts, 1);
  assert.equal(summary.successRate, 17 / 20);
  assert.equal(summary.failureRate, 2 / 20);
  assert.equal(summary.timeoutRate, 1 / 20);
  assert.equal(summary.p50Ms, 10);
  assert.equal(summary.p95Ms, 600);
  assert.equal(summary.maxMs, 5000);
  assert.equal(summary.rawSamples.length, 20);
});

test('parseArgs accepts supported options and rejects invalid ones', () => {
  assert.deepEqual(parseArgs([]), {
    samples: 20,
    timeoutMs: 5000,
    out: null,
    browser: null,
    help: false,
  });
  assert.equal(parseArgs(['--samples=25']).samples, 25);
  assert.equal(parseArgs(['--samples', '21']).samples, 21);
  assert.equal(parseArgs(['--timeout-ms', '750']).timeoutMs, 750);
  assert.equal(parseArgs(['--timeout-ms=900']).timeoutMs, 900);
  assert.equal(parseArgs(['--browser', 'chrome.exe']).browser, 'chrome.exe');
  assert.equal(parseArgs(['--out', 'result.json']).out, 'result.json');
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs(['--samples', '19']), />= 20/);
  assert.throws(() => parseArgs(['--unknown']), /未知参数/);
  assert.throws(() => parseArgs(['--out']), /缺少参数值/);
  assert.throws(() => parseArgs(['--out=']), /不能为空/);
  assert.throws(() => parseArgs(['--timeout-ms', '50']), />= 100/);
});

test('classifyNetworkUrl allows only loopback network hosts', () => {
  assert.equal(classifyNetworkUrl('http://127.0.0.1:1234/pair.html'), 'loopback');
  assert.equal(classifyNetworkUrl('http://localhost:1234/'), 'loopback');
  assert.equal(classifyNetworkUrl('http://[::1]:1234/'), 'loopback');
  assert.equal(classifyNetworkUrl('https://example.com/path'), 'unexpected');
  assert.equal(classifyNetworkUrl('wss://example.com/socket'), 'unexpected');
  assert.equal(classifyNetworkUrl('about:blank'), 'non-network');
  assert.equal(classifyNetworkUrl('data:text/plain,hi'), 'non-network');
  assert.equal(classifyNetworkUrl('not a url'), 'non-network');
  assert.equal(classifyNetworkUrl(null), 'non-network');
});

test('computeExitCode returns zero only when all checks pass', () => {
  assert.equal(computeExitCode(passingReport()), 0);
});

test('computeExitCode rejects failures, timeouts and insufficient samples', () => {
  const failed = passingReport();
  failed.scenarios.theme_switch.failures = 1;
  failed.scenarios.theme_switch.successes = 19;
  assert.equal(computeExitCode(failed), 1);

  const timedOut = passingReport();
  timedOut.scenarios.input_type.timeouts = 1;
  timedOut.scenarios.input_type.successes = 19;
  assert.equal(computeExitCode(timedOut), 1);

  const short = passingReport();
  short.scenarios.button_action.sampleCount = 19;
  short.scenarios.button_action.successes = 19;
  assert.equal(computeExitCode(short), 1);
});

test('computeExitCode rejects missing scenarios, fatal errors and runtime counters', () => {
  const missing = passingReport();
  delete missing.scenarios.allow_action;
  assert.equal(computeExitCode(missing), 1);
  assert.equal(computeExitCode(passingReport({ fatalError: 'boom' })), 1);

  const counters = [
    ['consoleErrorCount', 1],
    ['pageErrorCount', 1],
    ['failedRequestCount', 1],
    ['httpErrorCount', 1],
    ['crashCount', 1],
    ['logErrorCount', 1],
    ['unexpectedRequestCount', 1],
  ];
  for (const [counter, value] of counters) {
    const summary = passingReport();
    summary.summary[counter] = value;
    assert.equal(computeExitCode(summary), 1, `summary.${counter}`);

    const scenario = passingReport();
    scenario.scenarios.tab_switch[counter] = value;
    assert.equal(computeExitCode(scenario), 1, `scenario.${counter}`);
  }
});

test('computeExitCode rejects cleanup failures and forced kills', () => {
  const cleanupFailures = [
    { browserExited: false },
    { forceKilled: true },
    { leftoverProcessCount: 1 },
    { serverClosed: false },
    { profileRemoved: false },
    { errors: ['cleanup failed'] },
  ];
  for (const change of cleanupFailures) {
    const report = passingReport();
    report.cleanup = { ...report.cleanup, ...change };
    assert.equal(computeExitCode(report), 1, JSON.stringify(change));
  }
});

test('buildChromeArgs isolates profile and blocks external resolution', () => {
  const args = buildChromeArgs('/tmp/aap-profile');
  assert.ok(args.includes('--headless=new'));
  assert.ok(args.includes('--user-data-dir=/tmp/aap-profile'));
  assert.ok(args.includes('--remote-debugging-port=0'));
  assert.ok(args.includes('--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'));
  assert.ok(!args.includes('--load-extension'));
  assert.ok(args.includes('about:blank'));
});
