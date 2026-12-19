import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_RUNS,
  MIN_RUNS,
  SCENARIOS,
  evaluateBaselineGate,
  formatCommandLine,
  inspectPath,
  inspectResidualProcesses,
  parseArgs,
  percentile,
  summarizeWallClock,
} from '../../scripts/okr-recipe-latency-baseline.mjs';

test('percentile uses nearest-rank without interpolating', () => {
  const sorted = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  assert.equal(percentile(sorted, 50), 50);
  assert.equal(percentile(sorted, 95), 100);
  assert.equal(percentile([7], 50), 7);
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([1, 2], Number.NaN), null);
});

test('summarizeWallClock keeps every scheduled attempt in the denominator', () => {
  const summary = summarizeWallClock([10, 20, 30, 40, 50], { failed: 1, timedOut: 1 });
  assert.equal(summary.attempts, 5);
  assert.equal(summary.success, 3);
  assert.equal(summary.fail, 1);
  assert.equal(summary.timeout, 1);
  assert.equal(summary.success + summary.fail + summary.timeout, summary.attempts);
  assert.equal(summary.p50Ms, 30);
  assert.equal(summary.p95Ms, 50);
  assert.equal(summary.maxMs, 50);
  assert.equal(summary.denominatorPolicy, 'attempts includes every scheduled sample; failures and timeouts are never dropped');
  assert.equal(summary.percentileMethod, 'nearest-rank');

  const malformed = summarizeWallClock([10, Number.NaN, undefined, 30], {});
  assert.equal(malformed.attempts, 4);
  assert.equal(malformed.nonFiniteWallSamples, 2);
  assert.equal(malformed.p50Ms, 10);
  assert.equal(malformed.maxMs, 30);

  const objectSamples = summarizeWallClock([{ wallMs: 12.345 }, { wallMs: 23.456 }], {});
  assert.equal(objectSamples.attempts, 2);
  assert.equal(objectSamples.p50Ms, 12.35);
  assert.equal(objectSamples.p95Ms, 23.46);
});

test('parseArgs accepts modes and validates minimum runs and scenario names', () => {
  assert.deepEqual(parseArgs([]), {
    json: false,
    runs: DEFAULT_RUNS,
    selfTest: false,
    scenario: null,
    help: false,
  });
  assert.deepEqual(parseArgs(['--json', '--runs', '31', '--self-test']), {
    json: true,
    runs: 31,
    selfTest: true,
    scenario: null,
    help: false,
  });
  assert.deepEqual(parseArgs([`--runs=${MIN_RUNS + 5}`, '--scenario=warm_fast_path']), {
    json: false,
    runs: MIN_RUNS + 5,
    selfTest: false,
    scenario: 'warm_fast_path',
    help: false,
  });
  assert.equal(parseArgs(['-h']).help, true);

  for (const badArgs of [
    ['--runs', '29'],
    ['--runs=29'],
    ['--runs'],
    ['--runs', 'abc'],
    ['--runs', '30.5'],
    ['--scenario', 'missing'],
    ['--scenario'],
    ['--unknown'],
  ]) {
    assert.throws(() => parseArgs(badArgs), error => error?.code === 'INVALID_ARGS',
      `expected INVALID_ARGS for ${JSON.stringify(badArgs)}`);
  }
});

test('formatCommandLine quotes paths with spaces and preserves simple arguments', () => {
  const line = formatCommandLine('node binary', ['a b.mjs', '--runs', '30']);
  assert.ok(line.includes('"node binary"') || line.includes("'node binary'"), line);
  assert.ok(line.includes('"a b.mjs"') || line.includes("'a b.mjs'"), line);
  assert.ok(line.endsWith('--runs 30'), line);
  assert.equal(formatCommandLine('node', ['scripts/a.mjs']), 'node scripts/a.mjs');
});

test('inspectResidualProcesses detects only child-process resources', () => {
  const clean = inspectResidualProcesses(['TTYWrap', 'PipeWrap']);
  assert.equal(clean.count, 0);
  assert.deepEqual(clean.names, []);

  const child = inspectResidualProcesses(['ProcessWrap', 'ChildProcessWrap', 'ProcessWrap', 'PipeWrap']);
  assert.equal(child.count, 2);
  assert.deepEqual(child.names, ['ChildProcessWrap', 'ProcessWrap']);
});

test('inspectPath distinguishes absent paths from existing paths', async t => {
  const missingPath = `${process.cwd()}\\__aap_missing_recipe_latency_path_${process.pid}_${Date.now()}`;
  const missing = await inspectPath(missingPath);
  assert.equal(missing.exists, false);
  assert.equal(missing.absent, true);
  assert.equal(missing.error, null);

  const existing = await inspectPath(process.cwd());
  assert.equal(existing.exists, true);
  assert.equal(existing.absent, false);
  assert.equal(existing.isDirectory, true);
  assert.equal(existing.error, null);
});

function makeGateFixture() {
  const scenarioNames = [...SCENARIOS];
  return {
    commitInfo: {
      commit: '0123456789abcdef0123456789abcdef01234567',
      exitCode: 0,
    },
    scenarios: scenarioNames.map(scenario => ({
      scenario,
      setupError: null,
      samples: Array.from({ length: DEFAULT_RUNS }, (_, index) => ({
        index,
        ok: true,
        timedOut: false,
        wallMs: 1,
      })),
      metrics: {
        attempts: DEFAULT_RUNS,
        success: DEFAULT_RUNS,
        fail: 0,
        timeout: 0,
        p50Ms: 1,
        p95Ms: 1,
        maxMs: 1,
        nonFiniteWallSamples: 0,
      },
      leaseCleanup: {
        sweep: { active: [], stale: [], cleaned: [], error: null },
        residue: [],
        directoryAbsent: true,
        ok: true,
      },
      cleanup: {
        dataDirectoryAbsent: true,
        leaseDirectoryAbsent: true,
        errors: [],
        ok: true,
      },
      command: { exitCode: 0 },
    })),
    cleanup: {
      ok: true,
      absent: true,
      residue: [],
      errors: [],
    },
    residualProcesses: 0,
    runs: DEFAULT_RUNS,
    requiredScenarios: scenarioNames,
    setupErrors: [],
  };
}

test('evaluateBaselineGate fails closed for every required condition', () => {
  const clean = evaluateBaselineGate(makeGateFixture());
  assert.equal(clean.ok, true);
  assert.equal(clean.exitCode, 0);
  assert.deepEqual(clean.failures, []);
  assert.equal(clean.expectedScenarioCount, SCENARIOS.length);
  assert.equal(clean.commitValid, true);

  const mutations = [
    ['invalid commit', fixture => { fixture.commitInfo = { commit: null, exitCode: 1 }; }],
    ['runs below minimum', fixture => { fixture.runs = MIN_RUNS - 1; }],
    ['setup error', fixture => { fixture.setupErrors = [{ message: 'boom' }]; }],
    ['missing scenario', fixture => { fixture.requiredScenarios.push('extra'); }],
    ['duplicate scenario', fixture => { fixture.scenarios.push({ ...fixture.scenarios[0] }); }],
    ['scenario setup error', fixture => { fixture.scenarios[0].setupError = { message: 'failed' }; }],
    ['failed sample counter', fixture => {
      fixture.scenarios[0].metrics.fail = 1;
      fixture.scenarios[0].metrics.success = DEFAULT_RUNS - 1;
    }],
    ['timeout counter', fixture => {
      fixture.scenarios[0].metrics.timeout = 1;
      fixture.scenarios[0].metrics.success = DEFAULT_RUNS - 1;
    }],
    ['attempts mismatch', fixture => { fixture.scenarios[0].metrics.attempts = MIN_RUNS - 1; }],
    ['counter conservation broken', fixture => { fixture.scenarios[0].metrics.success = MIN_RUNS - 2; }],
    ['non-finite wall sample', fixture => { fixture.scenarios[0].metrics.nonFiniteWallSamples = 1; }],
    ['missing quantile', fixture => { fixture.scenarios[0].metrics.p95Ms = null; }],
    ['sample count mismatch', fixture => { fixture.scenarios[0].samples.pop(); }],
    ['recorded sample failure', fixture => {
      fixture.scenarios[0].samples[0] = { index: 0, ok: false, timedOut: false, wallMs: 1 };
    }],
    ['recorded sample timeout', fixture => {
      fixture.scenarios[0].samples[0] = { index: 0, ok: false, timedOut: true, wallMs: 1 };
    }],
    ['lease cleanup not ok', fixture => { fixture.scenarios[0].leaseCleanup.ok = false; }],
    ['lease residue', fixture => { fixture.scenarios[0].leaseCleanup.residue = ['browser__x.lease.json']; }],
    ['lease directory present', fixture => { fixture.scenarios[0].leaseCleanup.directoryAbsent = false; }],
    ['lease sweep error', fixture => { fixture.scenarios[0].leaseCleanup.sweep.error = 'sweep failed'; }],
    ['lease sweep active', fixture => { fixture.scenarios[0].leaseCleanup.sweep.active = ['x']; }],
    ['lease sweep stale', fixture => { fixture.scenarios[0].leaseCleanup.sweep.stale = ['x']; }],
    ['lease sweep cleaned', fixture => { fixture.scenarios[0].leaseCleanup.sweep.cleaned = ['x']; }],
    ['scenario cleanup not ok', fixture => { fixture.scenarios[0].cleanup.ok = false; }],
    ['scenario cleanup errors', fixture => { fixture.scenarios[0].cleanup.errors = [{ message: 'x' }]; }],
    ['scenario data directory present', fixture => { fixture.scenarios[0].cleanup.dataDirectoryAbsent = false; }],
    ['scenario lease directory present', fixture => { fixture.scenarios[0].cleanup.leaseDirectoryAbsent = false; }],
    ['scenario command non-zero', fixture => { fixture.scenarios[0].command.exitCode = 1; }],
    ['temporary root cleanup failed', fixture => { fixture.cleanup.ok = false; }],
    ['temporary root still present', fixture => { fixture.cleanup.absent = false; }],
    ['temporary root residue', fixture => { fixture.cleanup.residue = ['warm']; }],
    ['temporary root errors', fixture => { fixture.cleanup.errors = [{ message: 'cleanup failed' }]; }],
    ['residual child process', fixture => { fixture.residualProcesses = 1; }],
  ];

  for (const [label, mutate] of mutations) {
    const fixture = makeGateFixture();
    mutate(fixture);
    const gate = evaluateBaselineGate(fixture);
    assert.equal(gate.ok, false, `${label} should fail`);
    assert.equal(gate.exitCode, 1, `${label} should exit 1`);
    assert.ok(gate.failures.length > 0, `${label} should explain its failure`);
  }
});

test('evaluateBaselineGate reports the expected scenario set and commit status', () => {
  const fixture = makeGateFixture();
  fixture.requiredScenarios = ['warm_fast_path'];
  fixture.scenarios = [fixture.scenarios[0]];
  const gate = evaluateBaselineGate(fixture);
  assert.equal(gate.ok, true);
  assert.equal(gate.expectedScenarioCount, 1);
  assert.equal(gate.commitValid, true);

  const badCommit = evaluateBaselineGate({ ...makeGateFixture(), commitInfo: { commit: 'short', exitCode: 0 } });
  assert.equal(badCommit.ok, false);
  assert.equal(badCommit.commitValid, false);
  assert.ok(badCommit.failures.some(line => /40-hex/.test(line)));
});
