import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  aggregateLedger,
  classifyFailure,
  percentileNearestRank,
  summarizeDurations,
  validateLedger,
} from '../scripts/okr-local-verify-ledger.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const scriptPath = join(repoRoot, 'scripts', 'okr-local-verify-ledger.mjs');
const PASS_COMMAND = 'node -e "process.exit(0)"';
const FAIL_COMMAND = 'node -e "process.exit(3)"';

function runCli(args) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    cwd: repoRoot,
  });
}

function makeRun(index, overrides = {}) {
  const startedAt = `2026-12-21T10:00:${String(index).padStart(2, '0')}.000Z`;
  const finishedAt = `2026-12-21T10:00:${String(index).padStart(2, '0')}.500Z`;
  return {
    schema: 'aap.okr.local-verify-run.v1',
    index,
    command: 'pnpm run verify',
    startedAt,
    finishedAt,
    durationMs: 500 + index,
    exitCode: 0,
    signal: null,
    outcome: 'passed',
    failureClass: null,
    commit: 'd231375000000000000000000000000000000000',
    dirty: false,
    branch: '5102a/aap-l13-verify-ledger-01',
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    ...overrides,
  };
}

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'aap-local-verify-ledger-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeLedgerFixture(dir, runs, expectedRuns = runs.length) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'plan.json'), JSON.stringify({
    schema: 'aap.okr.local-verify-plan.v1',
    expectedRuns,
    command: 'pnpm run verify',
    createdAt: '2026-12-21T09:59:00.000Z',
    commit: 'd231375000000000000000000000000000000000',
    branch: '5102a/aap-l13-verify-ledger-01',
    dirty: false,
    nodeVersion: process.version,
    platform: process.platform,
  }), 'utf8');
  for (const run of runs) {
    await writeFile(join(dir, `run-${String(run.index).padStart(3, '0')}.json`), JSON.stringify(run), 'utf8');
  }
}

test('nearest-rank percentiles and duration summaries use sorted millisecond samples', () => {
  assert.equal(percentileNearestRank([500, 100, 400, 200, 300], 50), 300);
  assert.equal(percentileNearestRank([500, 100, 400, 200, 300], 95), 500);
  assert.equal(percentileNearestRank([40, 10, 30, 20], 50), 20);
  assert.equal(percentileNearestRank([40, 10, 30, 20], 95), 40);
  assert.equal(percentileNearestRank([], 95), null);
  assert.throws(() => percentileNearestRank([1], 101), RangeError);

  assert.deepEqual(summarizeDurations([500, 100, 400, 200, 300]), {
    sampleCount: 5,
    minMs: 100,
    p50Ms: 300,
    p95Ms: 500,
    maxMs: 500,
    meanMs: 300,
  });
  assert.deepEqual(summarizeDurations([null, undefined, Number.NaN, -1]), {
    sampleCount: 0,
    minMs: null,
    p50Ms: null,
    p95Ms: null,
    maxMs: null,
    meanMs: null,
  });
});

test('failure classification separates pass, nonzero exit, signal and spawn error', () => {
  assert.equal(classifyFailure({ exitCode: 0 }), 'passed');
  assert.equal(classifyFailure({ exitCode: 3 }), 'exit_3');
  assert.equal(classifyFailure({ exitCode: -1, signal: 'SIGTERM' }), 'signal_SIGTERM');
  assert.equal(classifyFailure({ exitCode: -1, error: 'ENOENT' }), 'spawn_error');
});

test('validation is fail-closed on missing runs, duplicates, nonzero exits and malformed timestamps', () => {
  const missing = validateLedger({ runs: [makeRun(1), makeRun(3)], expectedRuns: 3 });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some(error => error.code === 'missing_runs' && error.index === 2));

  const duplicate = validateLedger({ runs: [makeRun(1), makeRun(1)], expectedRuns: 2 });
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.errors.some(error => error.code === 'duplicate_index' && error.index === 1));

  const nonzero = validateLedger({ runs: [makeRun(1), makeRun(2, { exitCode: 2 })], expectedRuns: 2 });
  assert.equal(nonzero.ok, false);
  assert.ok(nonzero.errors.some(error => error.code === 'nonzero_exit' && error.index === 2));

  const malformed = validateLedger({ runs: [makeRun(1, { startedAt: 'not-a-timestamp' })], expectedRuns: 1 });
  assert.equal(malformed.ok, false);
  assert.ok(malformed.errors.some(error => error.code === 'malformed_timestamp' && error.index === 1));

  const missingField = validateLedger({ runs: [makeRun(1, { commit: '' })], expectedRuns: 1 });
  assert.equal(missingField.ok, false);
  assert.ok(missingField.errors.some(error => error.code === 'missing_field' && error.index === 1));

  const wrongOrder = validateLedger({
    runs: [makeRun(1, { startedAt: '2026-12-21T10:00:05.000Z', finishedAt: '2026-12-21T10:00:01.000Z' })],
    expectedRuns: 1,
  });
  assert.equal(wrongOrder.ok, false);
  assert.ok(wrongOrder.errors.some(error => error.code === 'invalid_time_order'));

  const outOfRange = validateLedger({ runs: [makeRun(1), makeRun(2), makeRun(3)], expectedRuns: 2 });
  assert.equal(outOfRange.ok, false);
  assert.ok(outOfRange.errors.some(error => error.code === 'unexpected_index' && error.index === 3));

  const ok = validateLedger({ runs: [makeRun(1), makeRun(2)], expectedRuns: 2 });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.errors, []);
});

test('aggregation computes nearest-rank P50/P95, failure classes and instability rate over the full denominator', () => {
  const runs = [
    makeRun(1, { durationMs: 400 }),
    makeRun(2, { durationMs: 100 }),
    makeRun(3, { durationMs: 300, exitCode: 2, outcome: 'failed', failureClass: 'exit_2' }),
    makeRun(4, { durationMs: 200 }),
  ];
  const aggregated = aggregateLedger({ runs, expectedRuns: 4, plan: { command: 'pnpm run verify' } });
  assert.equal(aggregated.ok, false);
  assert.equal(aggregated.summary.sampleCount, 4);
  assert.equal(aggregated.summary.passedCount, 3);
  assert.equal(aggregated.summary.failedCount, 1);
  assert.equal(aggregated.summary.instabilityRate, 0.25);
  assert.equal(aggregated.summary.mixedOutcomes, true);
  assert.deepEqual(aggregated.summary.exitCodeHistogram, { 0: 3, 2: 1 });
  assert.deepEqual(aggregated.summary.failureClasses, { passed: 3, exit_2: 1 });
  assert.equal(aggregated.durations.all.p50Ms, 200);
  assert.equal(aggregated.durations.all.p95Ms, 400);
  assert.equal(aggregated.durations.passed.p50Ms, 200);
  assert.equal(aggregated.durations.passed.p95Ms, 400);
  assert.equal(aggregated.durations.failed.sampleCount, 1);
  assert.equal(aggregated.durations.failed.p50Ms, 300);

  const clean = aggregateLedger({ runs: [makeRun(1), makeRun(2), makeRun(3)], expectedRuns: 3 });
  assert.equal(clean.ok, true);
  assert.equal(clean.summary.instabilityRate, 0);
  assert.equal(clean.summary.mixedOutcomes, false);
});

test('CLI record writes every run field and validate/aggregate return rc=0 for clean records', async () => {
  await withTempDir(async dir => {
    const ledgerDir = join(dir, 'ledger');
    const aggregatePath = join(dir, 'aggregate.json');

    const record = runCli(['record', '--out', ledgerDir, '--runs', '3', '--command', PASS_COMMAND]);
    assert.equal(record.status, 0, record.stderr);

    const entries = await readdir(ledgerDir);
    assert.deepEqual(entries.filter(name => /^run-\d+\.json$/.test(name)).sort(), [
      'run-001.json',
      'run-002.json',
      'run-003.json',
    ]);
    assert.ok(entries.includes('plan.json'));

    const plan = JSON.parse(await readFile(join(ledgerDir, 'plan.json'), 'utf8'));
    assert.equal(plan.expectedRuns, 3);
    assert.equal(plan.command, PASS_COMMAND);

    for (const index of [1, 2, 3]) {
      const run = JSON.parse(await readFile(join(ledgerDir, `run-00${index}.json`), 'utf8'));
      assert.equal(run.index, index);
      assert.equal(run.command, PASS_COMMAND);
      assert.equal(run.exitCode, 0);
      assert.equal(run.outcome, 'passed');
      assert.ok(Number.isFinite(run.durationMs) && run.durationMs >= 0);
      assert.match(run.startedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.match(run.finishedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.match(run.commit, /^[0-9a-f]{40}$/);
      assert.equal(run.nodeVersion, process.version);
      assert.equal(run.platform, process.platform);
      assert.equal(typeof run.arch, 'string');
    }

    const validate = runCli(['validate', '--in', ledgerDir]);
    assert.equal(validate.status, 0, validate.stderr);
    const validation = JSON.parse(validate.stdout);
    assert.equal(validation.ok, true);
    assert.equal(validation.runCount, 3);
    assert.equal(validation.expectedRuns, 3);

    const aggregate = runCli(['aggregate', '--in', ledgerDir, '--out', aggregatePath]);
    assert.equal(aggregate.status, 0, aggregate.stderr);
    const aggregated = JSON.parse(await readFile(aggregatePath, 'utf8'));
    assert.equal(aggregated.ok, true);
    assert.equal(aggregated.summary.sampleCount, 3);
    assert.equal(aggregated.summary.allPassed, true);
    assert.equal(aggregated.summary.instabilityRate, 0);
    assert.equal(aggregated.durations.all.sampleCount, 3);
    assert.ok(Number.isFinite(aggregated.durations.all.p50Ms));
    assert.ok(Number.isFinite(aggregated.durations.all.p95Ms));
  });
});

test('CLI record --resume continues from the last recorded index and is idempotent when complete', async () => {
  await withTempDir(async dir => {
    const ledgerDir = join(dir, 'ledger');
    const first = runCli(['record', '--out', ledgerDir, '--runs', '2', '--command', PASS_COMMAND]);
    assert.equal(first.status, 0, first.stderr);

    const withoutResume = runCli(['record', '--out', ledgerDir, '--runs', '3', '--command', PASS_COMMAND]);
    assert.equal(withoutResume.status, 2);

    const resumed = runCli([
      'record', '--out', ledgerDir, '--runs', '3', '--resume', '--command', PASS_COMMAND,
    ]);
    assert.equal(resumed.status, 0, resumed.stderr);
    const entries = (await readdir(ledgerDir)).filter(name => /^run-\d+\.json$/.test(name));
    assert.equal(entries.length, 3);
    const validate = runCli(['validate', '--in', ledgerDir]);
    assert.equal(validate.status, 0, validate.stderr);

    const before = await Promise.all([1, 2, 3].map(index =>
      readFile(join(ledgerDir, `run-00${index}.json`), 'utf8')));
    const again = runCli(['record', '--out', ledgerDir, '--runs', '3', '--resume', '--command', PASS_COMMAND]);
    assert.equal(again.status, 0, again.stderr);
    const after = await Promise.all([1, 2, 3].map(index =>
      readFile(join(ledgerDir, `run-00${index}.json`), 'utf8')));
    assert.deepEqual(after, before);

    const mismatch = runCli([
      'record', '--out', ledgerDir, '--runs', '3', '--resume', '--command', FAIL_COMMAND,
    ]);
    assert.equal(mismatch.status, 2);

    const shrunkRuns = runCli(['record', '--out', ledgerDir, '--runs', '2', '--resume', '--command', PASS_COMMAND]);
    assert.equal(shrunkRuns.status, 2);
  });
});

test('CLI fails closed on nonzero exits, missing runs, duplicates, malformed timestamps, missing fields and invalid JSON', async () => {
  await withTempDir(async dir => {
    const failDir = join(dir, 'fail-ledger');
    const failAggregate = join(dir, 'fail-aggregate.json');
    const record = runCli(['record', '--out', failDir, '--runs', '2', '--command', FAIL_COMMAND]);
    assert.equal(record.status, 0, record.stderr);

    const validateFail = runCli(['validate', '--in', failDir]);
    assert.equal(validateFail.status, 1);
    const failValidation = JSON.parse(validateFail.stdout);
    assert.equal(failValidation.ok, false);
    assert.ok(failValidation.errors.some(error => error.code === 'nonzero_exit'));

    const aggregateFail = runCli(['aggregate', '--in', failDir, '--out', failAggregate]);
    assert.equal(aggregateFail.status, 1);
    const failedAggregate = JSON.parse(await readFile(failAggregate, 'utf8'));
    assert.equal(failedAggregate.ok, false);
    assert.equal(failedAggregate.summary.failedCount, 2);
    assert.equal(failedAggregate.summary.allPassed, false);
    assert.equal(failedAggregate.summary.instabilityRate, 1);
    assert.equal(failedAggregate.summary.failureClasses.exit_3, 2);

    const passDir = join(dir, 'pass-ledger');
    await writeLedgerFixture(passDir, [makeRun(1), makeRun(2)]);
    await unlink(join(passDir, 'run-002.json'));
    const missing = runCli(['validate', '--in', passDir]);
    assert.equal(missing.status, 1);
    assert.ok(JSON.parse(missing.stdout).errors.some(error => error.code === 'missing_runs' && error.index === 2));
    assert.equal(runCli(['aggregate', '--in', passDir, '--out', join(dir, 'missing.json')]).status, 1);

    const duplicateDir = join(dir, 'duplicate-ledger');
    await writeLedgerFixture(duplicateDir, [makeRun(1)]);
    await writeFile(join(duplicateDir, 'run-002.json'), await readFile(join(duplicateDir, 'run-001.json'), 'utf8'), 'utf8');
    const duplicate = runCli(['validate', '--in', duplicateDir]);
    assert.equal(duplicate.status, 1);
    assert.ok(JSON.parse(duplicate.stdout).errors.some(error => error.code === 'duplicate_index'));

    const malformedDir = join(dir, 'malformed-ledger');
    await writeLedgerFixture(malformedDir, [makeRun(1, { startedAt: '2026-12-21 10:00:00' })]);
    const malformed = runCli(['validate', '--in', malformedDir]);
    assert.equal(malformed.status, 1);
    assert.ok(JSON.parse(malformed.stdout).errors.some(error => error.code === 'malformed_timestamp'));

    const missingFieldDir = join(dir, 'missing-field-ledger');
    const runWithoutCommit = makeRun(1);
    delete runWithoutCommit.commit;
    await writeLedgerFixture(missingFieldDir, [runWithoutCommit]);
    const missingField = runCli(['validate', '--in', missingFieldDir]);
    assert.equal(missingField.status, 1);
    assert.ok(JSON.parse(missingField.stdout).errors.some(error => error.code === 'missing_field'));

    const invalidJsonDir = join(dir, 'invalid-json-ledger');
    await writeLedgerFixture(invalidJsonDir, [makeRun(1)]);
    await writeFile(join(invalidJsonDir, 'run-001.json'), '{not-json', 'utf8');
    const invalidJson = runCli(['validate', '--in', invalidJsonDir]);
    assert.equal(invalidJson.status, 1);
    assert.ok(JSON.parse(invalidJson.stdout).errors.some(error => error.code === 'invalid_json'));
  });
});

test('CLI accepts imported JSON records and rejects malformed inputs and repository-internal outputs with rc=2', async () => {
  await withTempDir(async dir => {
    const jsonPath = join(dir, 'imported.json');
    const jsonOut = join(dir, 'imported-aggregate.json');
    await writeFile(jsonPath, JSON.stringify({ expectedRuns: 2, runs: [makeRun(1), makeRun(2)] }), 'utf8');
    const aggregate = runCli(['aggregate', '--in', jsonPath, '--out', jsonOut]);
    assert.equal(aggregate.status, 0, aggregate.stderr);
    const parsed = JSON.parse(await readFile(jsonOut, 'utf8'));
    assert.equal(parsed.summary.sampleCount, 2);
    assert.equal(parsed.ok, true);

    const wrongExpected = runCli(['validate', '--in', jsonPath, '--expected', '3']);
    assert.equal(wrongExpected.status, 1);
    assert.ok(JSON.parse(wrongExpected.stdout).errors.some(error => error.code === 'expected_mismatch'));

    const noExpectedPath = join(dir, 'no-expected.json');
    await writeFile(noExpectedPath, JSON.stringify({ runs: [makeRun(1)] }), 'utf8');
    const noExpected = runCli(['validate', '--in', noExpectedPath]);
    assert.equal(noExpected.status, 2);

    const insideRepo = join(repoRoot, 'docs', 'okr', '.tmp-ledger-selftest');
    const insideRecord = runCli(['record', '--out', insideRepo, '--runs', '1', '--command', PASS_COMMAND]);
    assert.equal(insideRecord.status, 2);
    const insideAggregate = runCli(['aggregate', '--in', jsonPath, '--out', insideRepo]);
    assert.equal(insideAggregate.status, 2);

    assert.equal(runCli(['record', '--out', join(dir, 'bad-runs'), '--runs', '0', '--command', PASS_COMMAND]).status, 2);
    assert.equal(runCli(['record', '--out', join(dir, 'missing-command'), '--runs', '1']).status, 2);
    assert.equal(runCli(['validate']).status, 2);
    assert.equal(runCli(['aggregate', '--in', join(dir, 'does-not-exist')]).status, 1);
    assert.equal(runCli(['unknown-command']).status, 2);
    assert.equal(runCli(['--help']).status, 0);
  });
});
