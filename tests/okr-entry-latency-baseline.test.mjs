import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_RUNS,
  ENTRY_LANES,
  MIN_RUNS,
  RECIPE_NAME,
  computePercentiles,
  nearestRankPercentile,
  parseArgs,
  summarizeSampleField,
  validateBaselineDocument,
} from '../scripts/okr-entry-latency-baseline.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'okr-entry-latency-baseline.mjs');
const SHA40 = '0123456789abcdef0123456789abcdef01234567';

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function summaryForRuns(runs) {
  const p50 = Math.ceil(0.5 * runs);
  const p95 = Math.ceil(0.95 * runs);
  return {
    sampleCount: runs,
    p50Ms: p50,
    p95Ms: p95,
    minMs: 1,
    maxMs: runs,
  };
}

function makeSamples(runs, fields) {
  return Array.from({ length: runs }, (_, index) => ({
    index,
    ok: true,
    ...Object.fromEntries(fields.map(field => [field, index + 1])),
    error: null,
  }));
}

function makeValidDocument(runs = MIN_RUNS) {
  const desktopFields = ['coldStartMs', 'observeMs', 'actMs', 'verifyMs', 'modelMs', 'totalMs'];
  const entryFields = ['durationMs'];
  const summary = summaryForRuns(runs);
  const entries = Object.fromEntries(ENTRY_LANES.map(lane => [lane, {
    implementation: `synthetic ${lane} lane`,
    cold: {
      samples: makeSamples(runs, entryFields),
      summary: { ...summary },
    },
    steady: {
      samples: makeSamples(runs, entryFields),
      summary: { ...summary },
    },
    requests: {
      cold: runs,
      steady: runs,
      total: runs * 2,
      warmups: 1,
      downstreamCalls: 0,
      driverActionCalls: lane === 'sdk' ? runs * 2 + 1 : 0,
      driverErrors: 0,
    },
    fallbacks: { count: 0, downstreamCalls: 0, retries: 0 },
  }]));
  return {
    schemaVersion: 1,
    taskId: 'AAP-OKR-ENTRY-LATENCY-01',
    title: 'synthetic entry latency fixture',
    generatedAt: '2026-12-21T00:00:00.000Z',
    commit: SHA40,
    commitInfo: { sha: SHA40, branch: 'fixture', dirty: false, exitCode: 0 },
    node: 'v24.0.0',
    platform: 'win32',
    arch: 'x64',
    runs,
    environment: {
      syntheticOnly: true,
      externalNetworkRequests: 0,
      loopbackGatewayRequests: runs,
      loopbackGatewayClosed: true,
      realDesktopHelperUsed: false,
      realModelUsed: false,
      realBrowserUsed: false,
      realCliProcessSpawned: false,
      sdkWrapperUsed: true,
      sdkIndexPresent: true,
      sdkEntry: 'sdk/index.mjs',
      sdkDriver: 'sdk/synthetic-driver.mjs',
      sdkDriverName: 'synthetic',
      sdkDriverSynthetic: true,
      sdkVersion: '0.1.123',
      sdkContractVersion: '1.1.0',
    },
    sampleCounts: {
      desktop_task: runs,
      sdk_cold: runs,
      sdk_steady: runs,
      cli_cold: runs,
      cli_steady: runs,
      mcp_cold: runs,
      mcp_steady: runs,
    },
    definitions: {
      percentileMethod: 'nearest-rank: sorted[ceil(p/100 * n) - 1], no interpolation',
      cold: 'fresh isolated state per sample',
      steady: 'warmed entry instance reused across samples',
      desktopColdStart: 'sample start to initial observe start',
      observe: 'initial observe duration',
      act: 'action duration',
      verify: 'action end to batch verification event',
      total: 'sample start to task finished event',
    },
    excludedSamples: [],
    excludedCount: 0,
    percentiles: {
      desktop_task: Object.fromEntries(desktopFields.map(field => [field, { ...summary }])),
      public_entries: Object.fromEntries(ENTRY_LANES.map(lane => [lane, {
        cold: { ...summary },
        steady: { ...summary },
      }])),
    },
    requests: {
      desktop_task: { modelRequests: runs, gatewayRequests: runs, helperCalls: runs * 4 },
      public_entries: Object.fromEntries(ENTRY_LANES.map(lane => [lane, {
        cold: runs,
        steady: runs,
        total: runs * 2,
        warmups: 1,
        downstreamCalls: 0,
        driverActionCalls: lane === 'sdk' ? runs * 2 + 1 : 0,
        driverErrors: 0,
      }])),
      totalTargetCalls: runs + ENTRY_LANES.length * runs * 2,
    },
    fallbacks: {
      desktop_task: { count: 0, gatewayRetries: 0, axFallbacks: 0, observeFusedAttempts: 0 },
      public_entries: Object.fromEntries(ENTRY_LANES.map(lane => [lane, { count: 0, downstreamCalls: 0, retries: 0 }])),
      total: 0,
    },
    scenarios: {
      desktop_task: {
        target: 'fake loopback gateway + in-process fake helper',
        samples: Array.from({ length: runs }, (_, index) => ({
          index,
          ok: true,
          ...Object.fromEntries(desktopFields.map(field => [field, index + 1])),
          gatewayRequests: 1,
          modelRequests: 1,
          helperCalls: 4,
          actions: ['ax_press'],
          axFallbacks: 0,
          observeFusedAttempts: 0,
          verifiedBy: 'batch',
          error: null,
        })),
      },
      public_entries: {
        target: { kind: 'state-kernel recipe show', recipeName: RECIPE_NAME },
        entries,
      },
    },
    cleanup: { ok: true, absent: true, residue: [], errors: [] },
    residualProcesses: 0,
    setupErrors: [],
    gate: { ok: true, exitCode: 0, failures: [] },
    limitations: ['synthetic only; not a real hardware SLA'],
  };
}

test('nearest-rank percentile uses ceil(p/100*n)-1 without interpolation', () => {
  assert.equal(nearestRankPercentile([10, 20, 30, 40, 50], 50), 30);
  assert.equal(nearestRankPercentile([10, 20, 30, 40, 50], 95), 50);
  assert.equal(nearestRankPercentile([1, 2, 3, 4], 50), 2);
  assert.equal(nearestRankPercentile([1, 2, 3, 4], 95), 4);
  assert.equal(nearestRankPercentile([7], 50), 7);
  assert.equal(nearestRankPercentile([7], 95), 7);
  assert.throws(() => nearestRankPercentile([], 50), /empty/i);
  assert.throws(() => nearestRankPercentile([Number.NaN], 50), /finite/i);
  assert.throws(() => nearestRankPercentile([Number.POSITIVE_INFINITY], 50), /finite/i);
  assert.throws(() => nearestRankPercentile([-1], 50), /non-negative/i);
  assert.throws(() => nearestRankPercentile([2, 1], 50), /sorted/i);
  assert.throws(() => nearestRankPercentile([1, 2], 0), /percentile/i);
  assert.throws(() => nearestRankPercentile([1, 2], 101), /percentile/i);
});

test('computePercentiles excludes malformed values with reasons and stays fail-closed on empty input', () => {
  const empty = computePercentiles([]);
  assert.equal(empty.sampleCount, 0);
  assert.equal(empty.validCount, 0);
  assert.equal(empty.p50Ms, null);
  assert.equal(empty.p95Ms, null);
  assert.deepEqual(empty.excluded, []);

  const mixed = computePercentiles([1, Number.NaN, -1, 'x', undefined, 3, Number.POSITIVE_INFINITY]);
  assert.equal(mixed.sampleCount, 7);
  assert.equal(mixed.validCount, 2);
  assert.equal(mixed.p50Ms, 1);
  assert.equal(mixed.p95Ms, 3);
  assert.equal(mixed.minMs, 1);
  assert.equal(mixed.maxMs, 3);
  const reasons = mixed.excluded.map(item => item.reason);
  assert.ok(reasons.includes('non_finite'));
  assert.ok(reasons.includes('negative'));
  assert.ok(reasons.includes('non_numeric'));
  assert.ok(reasons.includes('missing_sample_value'));
  assert.throws(() => computePercentiles('not-an-array'), /array/i);
});

test('summarizeSampleField reports failed, malformed, missing and invalid samples explicitly', () => {
  const samples = [
    { index: 0, ok: true, totalMs: 5 },
    { index: 1, ok: false, totalMs: 1, error: 'boom' },
    { index: 2, ok: true },
    { index: 3, ok: true, totalMs: -2 },
    null,
  ];
  const summary = summarizeSampleField(samples, 'totalMs');
  assert.equal(summary.sampleCount, 5);
  assert.equal(summary.validCount, 1);
  assert.equal(summary.p50Ms, 5);
  assert.equal(summary.p95Ms, 5);
  const reasons = summary.excluded.map(item => item.reason);
  assert.ok(reasons.includes('sample_failed:boom'));
  assert.ok(reasons.includes('missing_field:totalMs'));
  assert.ok(reasons.includes('negative:totalMs'));
  assert.ok(reasons.includes('malformed_sample'));
});

test('parseArgs accepts valid flags and rejects malformed or repository-inside outputs', () => {
  const outDir = makeTempDir('aap-entry-latency-args-');
  try {
    const outPath = path.join(outDir, 'evidence.json');
    const parsed = parseArgs(['--out', outPath, '--runs', String(MIN_RUNS + 2)]);
    assert.equal(parsed.outPath, path.resolve(outPath));
    assert.equal(parsed.runs, MIN_RUNS + 2);
    assert.equal(parsed.analyzePath, null);

    const defaults = parseArgs(['--out', outPath]);
    assert.equal(defaults.runs, DEFAULT_RUNS);
    assert.equal(DEFAULT_RUNS >= MIN_RUNS, true);

    const equalsForm = parseArgs([`--out=${outPath}`, `--runs=${MIN_RUNS}`]);
    assert.equal(equalsForm.runs, MIN_RUNS);

    assert.throws(() => parseArgs([]), /--out/);
    assert.throws(() => parseArgs(['--runs', String(MIN_RUNS)]), /--out/);
    assert.throws(() => parseArgs(['--out', outPath, '--runs', '0']), /--runs/);
    assert.throws(() => parseArgs(['--out', outPath, '--runs', String(MIN_RUNS - 1)]), /--runs/);
    assert.throws(() => parseArgs(['--out', outPath, '--runs', 'abc']), /--runs/);
    assert.throws(() => parseArgs(['--out', outPath, '--unknown']), /unknown/i);
    assert.throws(() => parseArgs(['--out']), /requires a value/i);
    assert.throws(() => parseArgs(['--out', path.join(REPO_ROOT, 'docs', 'okr', 'should-not-exist.json')]), /outside/i);
    assert.throws(() => parseArgs(['--out', outPath, '--analyze', outPath]), /cannot be combined/i);
    assert.throws(() => parseArgs(['--analyze']), /requires a value/i);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('validateBaselineDocument accepts a complete fixture and rejects malformed or missing-sample documents', () => {
  const valid = makeValidDocument();
  const ok = validateBaselineDocument(valid);
  assert.equal(ok.ok, true, JSON.stringify(ok.failures));
  assert.deepEqual(ok.failures, []);

  const mutations = [
    ['empty desktop samples', doc => { doc.scenarios.desktop_task.samples = []; }],
    ['missing generatedAt', doc => { delete doc.generatedAt; }],
    ['invalid generatedAt', doc => { doc.generatedAt = 'not-a-date'; }],
    ['missing commit', doc => { delete doc.commit; }],
    ['short commit', doc => { doc.commit = 'abc123'; }],
    ['missing node', doc => { delete doc.node; }],
    ['missing cold definition', doc => { delete doc.definitions.cold; }],
    ['missing steady definition', doc => { delete doc.definitions.steady; }],
    ['missing percentile method', doc => { delete doc.definitions.percentileMethod; }],
    ['missing percentiles', doc => { delete doc.percentiles; }],
    ['missing desktop percentiles', doc => { delete doc.percentiles.desktop_task; }],
    ['malformed desktop percentiles', doc => { doc.percentiles.desktop_task = null; }],
    ['missing sampleCounts', doc => { delete doc.sampleCounts; }],
    ['sampleCount mismatch', doc => { doc.sampleCounts.desktop_task = 1; }],
    ['tampered p95', doc => { doc.percentiles.desktop_task.totalMs.p95Ms = 999; }],
    ['non-finite desktop sample', doc => { doc.scenarios.desktop_task.samples[0].totalMs = null; }],
    ['failed desktop sample', doc => { doc.scenarios.desktop_task.samples[0].ok = false; doc.scenarios.desktop_task.samples[0].error = 'boom'; }],
    ['empty public entry samples', doc => { doc.scenarios.public_entries.entries.sdk.cold.samples = []; }],
    ['missing entry lane', doc => { delete doc.scenarios.public_entries.entries.mcp; }],
    ['missing requests', doc => { delete doc.requests; }],
    ['missing fallbacks', doc => { delete doc.fallbacks; }],
    ['missing environment', doc => { delete doc.environment; }],
    ['dirty commitInfo', doc => { doc.commitInfo.dirty = true; }],
    ['missing commitInfo dirty', doc => { delete doc.commitInfo.dirty; }],
    ['sdk wrapper disabled', doc => { doc.environment.sdkWrapperUsed = false; }],
    ['sdk index absent', doc => { doc.environment.sdkIndexPresent = false; }],
    ['sdk driver wrong', doc => { doc.environment.sdkDriver = 'mcp/hub.mjs'; }],
    ['sdk driver calls mismatch', doc => { doc.requests.public_entries.sdk.driverActionCalls = 0; }],
    ['sdk driver errors', doc => { doc.requests.public_entries.sdk.driverErrors = 1; }],
    ['non-zero fallbacks', doc => { doc.fallbacks.total = 1; doc.fallbacks.desktop_task.count = 1; }],
    ['desktop helperCalls mismatch', doc => { doc.requests.desktop_task.helperCalls = 0; }],
    ['desktop sample helperCalls tampered', doc => { doc.scenarios.desktop_task.samples[0].helperCalls = 999; }],
    ['desktop sample gatewayRequests tampered', doc => { doc.scenarios.desktop_task.samples[0].gatewayRequests = 99; }],
    ['desktop sample modelRequests tampered', doc => { doc.scenarios.desktop_task.samples[0].modelRequests = 99; }],
    ['desktop sample negative helperCalls', doc => { doc.scenarios.desktop_task.samples[0].helperCalls = -1; }],
    ['desktop fallback mismatch', doc => {
      doc.fallbacks.desktop_task.axFallbacks = 1;
      doc.fallbacks.desktop_task.count = 1;
    }],
    ['scenario entry requests mismatch', doc => { doc.scenarios.public_entries.entries.sdk.requests.driverActionCalls = 0; }],
    ['scenario entry fallbacks mismatch', doc => { doc.scenarios.public_entries.entries.sdk.fallbacks.count = 1; }],
    ['scenario entry summary mismatch', doc => { doc.scenarios.public_entries.entries.sdk.cold.summary.p95Ms = 999; }],
    ['non-empty exclusions', doc => {
      doc.excludedSamples = [{ scenario: 'desktop_task', sampleIndex: 0, reason: 'sample_failed:boom' }];
      doc.excludedCount = 1;
    }],
    ['excluded count mismatch', doc => { doc.excludedCount = 1; }],
    ['invalid cleanup', doc => { doc.cleanup.ok = false; doc.cleanup.absent = false; }],
    ['residual processes', doc => { doc.residualProcesses = 1; }],
    ['missing setupErrors', doc => { delete doc.setupErrors; }],
    ['non-array setupErrors', doc => { doc.setupErrors = 'boom'; }],
    ['non-empty setupErrors', doc => { doc.setupErrors = ['boom']; }],
    ['gate failed', doc => { doc.gate.ok = false; doc.gate.exitCode = 1; doc.gate.failures = ['boom']; }],
  ];
  for (const [label, mutate] of mutations) {
    const doc = structuredClone(valid);
    mutate(doc);
    const result = validateBaselineDocument(doc);
    assert.equal(result.ok, false, `mutation "${label}" unexpectedly passed validation`);
    assert.ok(result.failures.length > 0, `mutation "${label}" produced no failure reason`);
  }
});

test('CLI fails closed with non-zero exit on malformed args and malformed analyze input', () => {
  const dir = makeTempDir('aap-entry-latency-neg-');
  try {
    const outPath = path.join(dir, 'out.json');
    const run = args => spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60_000,
    });

    const badRuns = run(['--out', outPath, '--runs', '0']);
    assert.notEqual(badRuns.status, 0);
    assert.match(`${badRuns.stdout}\n${badRuns.stderr}`, /runs/i);
    assert.equal(existsSync(outPath), false);

    const missingOut = run([]);
    assert.notEqual(missingOut.status, 0);
    assert.match(`${missingOut.stdout}\n${missingOut.stderr}`, /--out/);

    const insideRepo = run(['--out', path.join(REPO_ROOT, 'docs', 'okr', 'forbidden-evidence.json'), '--runs', String(MIN_RUNS)]);
    assert.notEqual(insideRepo.status, 0);
    assert.match(`${insideRepo.stdout}\n${insideRepo.stderr}`, /outside/i);
    assert.equal(existsSync(path.join(REPO_ROOT, 'docs', 'okr', 'forbidden-evidence.json')), false);

    const missingFile = run(['--analyze', path.join(dir, 'missing.json')]);
    assert.notEqual(missingFile.status, 0);

    const malformedPath = path.join(dir, 'malformed.json');
    writeFileSync(malformedPath, '{not-json', 'utf8');
    const malformed = run(['--analyze', malformedPath]);
    assert.notEqual(malformed.status, 0);

    const missingSamplesPath = path.join(dir, 'missing-samples.json');
    const missingSamples = makeValidDocument();
    missingSamples.scenarios.desktop_task.samples = [];
    writeFileSync(missingSamplesPath, JSON.stringify(missingSamples), 'utf8');
    const rejected = run(['--analyze', missingSamplesPath]);
    assert.notEqual(rejected.status, 0);
    assert.match(`${rejected.stdout}\n${rejected.stderr}`, /sample|desktop/i);

    const rejectedCases = [
      ['missing-desktop-percentiles.json', doc => { delete doc.percentiles.desktop_task; }, /percentiles\.desktop_task/i],
      ['missing-setup-errors.json', doc => { delete doc.setupErrors; }, /setupErrors/i],
      ['string-setup-errors.json', doc => { doc.setupErrors = 'boom'; }, /setupErrors/i],
      ['dirty-worktree.json', doc => { doc.commitInfo.dirty = true; }, /commitInfo\.dirty/i],
      ['helper-calls-mismatch.json', doc => { doc.requests.desktop_task.helperCalls = 0; }, /helperCalls/i],
    ];
    for (const [name, mutate, pattern] of rejectedCases) {
      const doc = makeValidDocument();
      mutate(doc);
      const filePath = path.join(dir, name);
      writeFileSync(filePath, JSON.stringify(doc), 'utf8');
      const analyze = run(['--analyze', filePath]);
      assert.notEqual(analyze.status, 0, `${name} unexpectedly accepted`);
      assert.match(`${analyze.stdout}\n${analyze.stderr}`, pattern);
    }

    const validPath = path.join(dir, 'valid.json');
    writeFileSync(validPath, JSON.stringify(makeValidDocument()), 'utf8');
    const accepted = run(['--analyze', validPath]);
    assert.equal(accepted.status, 0, `${accepted.stdout}\n${accepted.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI end-to-end run writes valid external evidence JSON with all required fields', () => {
  const dir = makeTempDir('aap-entry-latency-e2e-');
  try {
    const outPath = path.join(dir, 'entry-latency-evidence.json');
    const result = spawnSync(process.execPath, [SCRIPT_PATH, '--runs', String(MIN_RUNS), '--out', outPath], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120_000,
    });
    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(existsSync(outPath), true);
    const doc = JSON.parse(readFileSync(outPath, 'utf8'));
    const validation = validateBaselineDocument(doc);
    assert.equal(validation.ok, true, JSON.stringify(validation.failures));
    assert.equal(doc.runs, MIN_RUNS);
    assert.match(doc.commit, /^[0-9a-f]{40}$/i);
    assert.match(doc.node, /^v\d+\./);
    assert.equal(doc.excludedCount, 0);
    assert.deepEqual(doc.excludedSamples, []);
    assert.equal(doc.fallbacks.total, 0);
    assert.equal(doc.cleanup.ok, true);
    assert.equal(doc.cleanup.absent, true);
    assert.equal(doc.residualProcesses, 0);
    assert.equal(doc.sampleCounts.desktop_task, MIN_RUNS);
    assert.equal(doc.environment.sdkWrapperUsed, true);
    assert.equal(doc.environment.sdkIndexPresent, true);
    assert.equal(doc.environment.sdkEntry, 'sdk/index.mjs');
    assert.equal(doc.environment.sdkDriver, 'sdk/synthetic-driver.mjs');
    assert.equal(doc.environment.sdkDriverName, 'synthetic');
    assert.equal(doc.environment.sdkDriverSynthetic, true);
    assert.ok(typeof doc.environment.sdkVersion === 'string' && doc.environment.sdkVersion.length > 0);
    assert.ok(typeof doc.environment.sdkContractVersion === 'string' && doc.environment.sdkContractVersion.length > 0);
    const sdkEntry = doc.scenarios.public_entries.entries.sdk;
    assert.match(sdkEntry.implementation, /sdk\/index\.mjs/);
    assert.match(sdkEntry.implementation, /sdk\/synthetic-driver\.mjs/);
    assert.equal(sdkEntry.requests.driverActionCalls, MIN_RUNS * 2 + 1);
    assert.equal(sdkEntry.requests.driverErrors, 0);
    for (const lane of ENTRY_LANES) {
      if (lane !== 'sdk') assert.equal(doc.scenarios.public_entries.entries[lane].requests.driverActionCalls, 0);
      assert.equal(doc.scenarios.public_entries.entries[lane].cold.samples.length, MIN_RUNS);
      assert.equal(doc.scenarios.public_entries.entries[lane].steady.samples.length, MIN_RUNS);
      assert.equal(doc.percentiles.public_entries[lane].cold.sampleCount, MIN_RUNS);
      assert.equal(doc.percentiles.public_entries[lane].steady.sampleCount, MIN_RUNS);
    }
    assert.equal(doc.scenarios.desktop_task.samples.length, MIN_RUNS);
    assert.equal(doc.percentiles.desktop_task.totalMs.sampleCount, MIN_RUNS);
    assert.ok(Array.isArray(doc.limitations) && doc.limitations.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
