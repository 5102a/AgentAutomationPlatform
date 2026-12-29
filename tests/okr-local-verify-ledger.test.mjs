import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  CACHE_STATUSES,
  aggregateLedger,
  classifyFailure,
  percentileNearestRank,
  summarizeDurations,
  validateLedger,
} from '../scripts/okr-local-verify-ledger.mjs';
import {
  ALLOWED_TRIGGERS as LEAK_TRIGGERS,
  DEFINITIONS as LEAK_DEFINITIONS,
  ENTRY_KEYS as LEAK_ENTRY_KEYS,
  GAPS as LEAK_GAPS,
  LEAK_KEYS,
  LIMITATIONS as LEAK_LIMITATIONS,
  REQUIRED_MODULES as LEAK_REQUIRED_MODULES,
  REQUIRED_TRIGGERS as LEAK_REQUIRED_TRIGGERS,
  RESOURCE_CLASSES as LEAK_RESOURCE_CLASSES,
  SCENARIOS as LEAK_SCENARIOS,
  SCENARIO_ENTRIES as LEAK_SCENARIO_ENTRIES,
  SCHEMA_VERSION as LEAK_SCHEMA_VERSION,
  TASK_ID as LEAK_TASK_ID,
  TEMP_ROOT_PREFIX as LEAK_TEMP_ROOT_PREFIX,
  TITLE as LEAK_TITLE,
  validateBaselineDocument,
  zeroLeaks,
} from '../scripts/okr-runtime-leak-baseline.mjs';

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

test('validation rejects nonexistent calendar dates, invalid clock fields and bad offsets', () => {
  const nonexistent = [
    '2026-02-30T10:00:00.000Z',
    '2026-02-29T10:00:00.000Z',
    '2100-02-29T10:00:00.000Z',
    '2026-04-31T10:00:00.000Z',
    '2026-12-21T24:00:00.000Z',
    '2026-12-21T10:60:00.000Z',
    '2026-12-21T10:00:60.000Z',
    '2026-12-21T10:00:00+14:60',
  ];
  for (const startedAt of nonexistent) {
    const startedMs = Date.parse('2026-12-21T10:00:00.000Z');
    const result = validateLedger({
      runs: [makeRun(1, {
        startedAt,
        finishedAt: new Date(startedMs + 1000).toISOString(),
      })],
      expectedRuns: 1,
    });
    assert.equal(result.ok, false, startedAt);
    assert.ok(result.errors.some(error => error.code === 'malformed_timestamp'), startedAt);
  }
  const leapDays = ['2024-02-29T10:00:00.000Z', '2000-02-29T10:00:00.000Z', '2026-12-21T10:00:00+08:00'];
  for (const startedAt of leapDays) {
    const result = validateLedger({
      runs: [makeRun(1, { startedAt, finishedAt: '2026-12-21T11:00:00.000Z' })],
      expectedRuns: 1,
    });
    assert.equal(result.ok, true, startedAt);
  }
});

test('validation rejects imported records with missing or invalid schema and wrong field types', () => {
  const wrongSchema = validateLedger({ runs: [makeRun(1, { schema: 'aap.okr.local-verify-run.v0' })], expectedRuns: 1 });
  assert.equal(wrongSchema.ok, false);
  assert.ok(wrongSchema.errors.some(error => error.code === 'invalid_schema'));

  const missingSchema = makeRun(1);
  delete missingSchema.schema;
  const noSchema = validateLedger({ runs: [missingSchema], expectedRuns: 1 });
  assert.equal(noSchema.ok, false);
  assert.ok(noSchema.errors.some(error => error.code === 'missing_field' && error.field === 'schema'));

  const badTypes = validateLedger({
    runs: [makeRun(1, { dirty: 'yes', branch: 42, signal: 9, outcome: 'weird' })],
    expectedRuns: 1,
  });
  assert.equal(badTypes.ok, false);
  const typeFields = badTypes.errors
    .filter(error => error.code === 'invalid_field_type')
    .map(error => error.field)
    .sort();
  assert.deepEqual(typeFields, ['branch', 'dirty', 'outcome', 'signal']);

  const badPlanSchema = validateLedger({
    runs: [makeRun(1)],
    expectedRuns: 1,
    plan: { schema: 'wrong-plan-schema', expectedRuns: 1 },
  });
  assert.equal(badPlanSchema.ok, false);
  assert.ok(badPlanSchema.errors.some(error => error.code === 'invalid_schema'));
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

test('CLI reports missing or broken plan.json as validation failure rc=1 instead of usage error', async () => {
  await withTempDir(async dir => {
    const noPlanDir = join(dir, 'no-plan');
    await mkdir(noPlanDir, { recursive: true });
    await writeFile(join(noPlanDir, 'run-001.json'), JSON.stringify(makeRun(1)), 'utf8');
    const missing = runCli(['validate', '--in', noPlanDir]);
    assert.equal(missing.status, 1, missing.stderr);
    assert.ok(JSON.parse(missing.stdout).errors.some(error => error.code === 'missing_plan'));
    const missingAggregate = runCli(['aggregate', '--in', noPlanDir, '--out', join(dir, 'no-plan-agg.json')]);
    assert.equal(missingAggregate.status, 1);
    const missingAggregateJson = JSON.parse(await readFile(join(dir, 'no-plan-agg.json'), 'utf8'));
    assert.ok(missingAggregateJson.validation.errors.some(error => error.code === 'missing_plan'));

    const badJsonDir = join(dir, 'bad-json-plan');
    await mkdir(badJsonDir, { recursive: true });
    await writeFile(join(badJsonDir, 'plan.json'), '{broken', 'utf8');
    await writeFile(join(badJsonDir, 'run-001.json'), JSON.stringify(makeRun(1)), 'utf8');
    const badJson = runCli(['validate', '--in', badJsonDir]);
    assert.equal(badJson.status, 1);
    assert.ok(JSON.parse(badJson.stdout).errors.some(error => error.code === 'invalid_plan'));

    const wrongSchemaDir = join(dir, 'wrong-schema-plan');
    await mkdir(wrongSchemaDir, { recursive: true });
    await writeFile(join(wrongSchemaDir, 'plan.json'), JSON.stringify({
      schema: 'wrong-plan-schema', expectedRuns: 1, command: 'pnpm run verify',
    }), 'utf8');
    await writeFile(join(wrongSchemaDir, 'run-001.json'), JSON.stringify(makeRun(1)), 'utf8');
    const wrongSchema = runCli(['validate', '--in', wrongSchemaDir]);
    assert.equal(wrongSchema.status, 1);
    assert.ok(JSON.parse(wrongSchema.stdout).errors.some(error => error.code === 'invalid_plan'));

    const noExpectedDir = join(dir, 'no-expected-plan');
    await mkdir(noExpectedDir, { recursive: true });
    await writeFile(join(noExpectedDir, 'plan.json'), JSON.stringify({ schema: 'aap.okr.local-verify-plan.v1', command: 'pnpm run verify' }), 'utf8');
    await writeFile(join(noExpectedDir, 'run-001.json'), JSON.stringify(makeRun(1)), 'utf8');
    const noExpected = runCli(['validate', '--in', noExpectedDir]);
    assert.equal(noExpected.status, 1);
    assert.ok(JSON.parse(noExpected.stdout).errors.some(error => error.code === 'invalid_plan'));
    const noExpectedWithFlag = runCli(['validate', '--in', noExpectedDir, '--expected', '1']);
    assert.equal(noExpectedWithFlag.status, 1);
    assert.ok(JSON.parse(noExpectedWithFlag.stdout).errors.some(error => error.code === 'invalid_plan'));

    const jsonSchemaPath = join(dir, 'bad-schema.json');
    await writeFile(jsonSchemaPath, JSON.stringify({ expectedRuns: 1, runs: [makeRun(1, { schema: 'wrong' })] }), 'utf8');
    const jsonSchema = runCli(['validate', '--in', jsonSchemaPath]);
    assert.equal(jsonSchema.status, 1);
    assert.ok(JSON.parse(jsonSchema.stdout).errors.some(error => error.code === 'invalid_schema'));
    const jsonSchemaAggregate = runCli(['aggregate', '--in', jsonSchemaPath, '--out', join(dir, 'bad-schema-agg.json')]);
    assert.equal(jsonSchemaAggregate.status, 1);
    const jsonBadTypePath = join(dir, 'bad-type.json');
    await writeFile(jsonBadTypePath, JSON.stringify({ expectedRuns: 1, runs: [makeRun(1, { dirty: 'yes' })] }), 'utf8');
    const jsonBadType = runCli(['validate', '--in', jsonBadTypePath]);
    assert.equal(jsonBadType.status, 1);
    assert.ok(JSON.parse(jsonBadType.stdout).errors.some(error => error.code === 'invalid_field_type'));
  });
});

test('CLI record captures per-run git commit, branch and dirty state instead of reusing the plan snapshot', async () => {
  await withTempDir(async dir => {
    const ledgerDir = join(dir, 'ledger');
    const first = runCli(['record', '--out', ledgerDir, '--runs', '1', '--command', PASS_COMMAND]);
    assert.equal(first.status, 0, first.stderr);

    const planPath = join(ledgerDir, 'plan.json');
    const plan = JSON.parse(await readFile(planPath, 'utf8'));
    await writeFile(planPath, JSON.stringify({
      ...plan,
      dirty: !plan.dirty,
      branch: 'fake-branch-from-plan-snapshot',
      commit: '0'.repeat(40),
    }), 'utf8');

    const resumed = runCli(['record', '--out', ledgerDir, '--runs', '2', '--resume', '--command', PASS_COMMAND]);
    assert.equal(resumed.status, 0, resumed.stderr);

    const gitBranch = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', windowsHide: true }).stdout.trim();
    const gitStatus = spawnSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8', windowsHide: true }).stdout.trim();
    const gitHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', windowsHide: true }).stdout.trim();
    const runTwo = JSON.parse(await readFile(join(ledgerDir, 'run-002.json'), 'utf8'));
    assert.equal(runTwo.branch, gitBranch);
    assert.notEqual(runTwo.branch, 'fake-branch-from-plan-snapshot');
    assert.equal(runTwo.dirty, gitStatus !== '');
    assert.equal(runTwo.commit, gitHead);
    assert.notEqual(runTwo.commit, '0'.repeat(40));
    assert.equal(typeof runTwo.dirty, 'boolean');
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

function makeSyntheticLedgerRuns() {
  const runs = [];
  for (let index = 1; index <= 30; index += 1) {
    const failed = index % 5 === 0;
    const run = makeRun(index, {
      durationMs: 2000 + index,
      exitCode: failed ? 1 : 0,
      outcome: failed ? 'failed' : 'passed',
      failureClass: failed ? 'exit_1' : null,
    });
    if (index <= 27) run.queueMs = index * 10;
    if (index <= 28) run.runMs = 1000 + index;
    if (index <= 10) run.cacheStatus = 'hit';
    else if (index <= 20) run.cacheStatus = 'miss';
    else if (index <= 25) run.cacheStatus = 'unknown';
    runs.push(run);
  }
  return runs;
}

test('30 条合成 verify 记录：失败保留在分母，排队/运行 P50/P95 与缓存未知项分报', () => {
  const runs = makeSyntheticLedgerRuns();
  const aggregated = aggregateLedger({ runs, expectedRuns: 30 });

  // 失败样本不得被剔除出分母
  assert.equal(aggregated.ok, false);
  assert.equal(aggregated.summary.sampleCount, 30);
  assert.equal(aggregated.summary.passedCount, 24);
  assert.equal(aggregated.summary.failedCount, 6);
  assert.equal(aggregated.summary.instabilityRate, 0.2);
  assert.equal(aggregated.summary.mixedOutcomes, true);
  assert.equal(aggregated.durations.all.sampleCount, 30);
  assert.equal(aggregated.durations.all.p50Ms, 2015);
  assert.equal(aggregated.durations.all.p95Ms, 2029);
  assert.equal(aggregated.durations.failed.sampleCount, 6);
  assert.ok(aggregated.validation.errors.every(error => error.code === 'nonzero_exit'));

  // 排队与运行时间分别统计，未提供字段的样本记为未知而不是静默丢弃
  assert.equal(aggregated.durations.queue.sampleCount, 27);
  assert.equal(aggregated.durations.queue.p50Ms, 140);
  assert.equal(aggregated.durations.queue.p95Ms, 260);
  assert.equal(aggregated.durations.queue.minMs, 10);
  assert.equal(aggregated.durations.queue.maxMs, 270);
  assert.equal(aggregated.durations.run.sampleCount, 28);
  assert.equal(aggregated.durations.run.p50Ms, 1014);
  assert.equal(aggregated.durations.run.p95Ms, 1027);
  assert.equal(aggregated.durations.run.minMs, 1001);
  assert.equal(aggregated.durations.run.maxMs, 1028);
  assert.equal(aggregated.summary.queueUnknownCount, 3);
  assert.deepEqual(aggregated.summary.queueUnknownIndexes, [28, 29, 30]);
  assert.equal(aggregated.summary.runUnknownCount, 2);
  assert.deepEqual(aggregated.summary.runUnknownIndexes, [29, 30]);

  // 缓存未知项必须单列，不得计入命中或未命中
  assert.deepEqual([...CACHE_STATUSES], ['hit', 'miss', 'unknown']);
  assert.equal(aggregated.summary.cache.hit, 10);
  assert.equal(aggregated.summary.cache.miss, 10);
  assert.equal(aggregated.summary.cache.unknown, 10);
  assert.deepEqual(aggregated.summary.cache.unknownIndexes, [21, 22, 23, 24, 25, 26, 27, 28, 29, 30]);
  assert.equal(
    aggregated.summary.cache.hit + aggregated.summary.cache.miss + aggregated.summary.cache.unknown,
    aggregated.summary.sampleCount,
  );
  assert.equal(aggregated.runs[29].queueMs, null);
  assert.equal(aggregated.runs[29].cacheStatus, 'unknown');

  // 非法排队/运行/缓存字段 fail-closed
  for (const overrides of [
    { queueMs: -1 },
    { queueMs: '5' },
    { runMs: Number.NaN },
    { runMs: -0.5 },
  ]) {
    const invalid = validateLedger({ runs: [makeRun(1, overrides)], expectedRuns: 1 });
    assert.equal(invalid.ok, false, JSON.stringify(overrides));
    assert.ok(invalid.errors.some(error => error.code === 'invalid_duration'), JSON.stringify(overrides));
  }
  for (const cacheStatus of ['maybe', 42]) {
    const invalid = validateLedger({ runs: [makeRun(1, { cacheStatus })], expectedRuns: 1 });
    assert.equal(invalid.ok, false, String(cacheStatus));
    assert.ok(
      invalid.errors.some(error => error.code === 'invalid_field_type' && error.field === 'cacheStatus'),
      String(cacheStatus),
    );
  }
});

function makeLeakDocument() {
  const scenarios = LEAK_SCENARIOS.map(def => ({
    id: def.id,
    entry: def.entry,
    triggers: [...def.triggers],
    title: def.title,
    passed: true,
    error: null,
    checks: [{ label: 'offline synthetic check', ok: true }],
    leaks: zeroLeaks(),
  }));
  const byEntry = { sdk: 0, live: 0, remote: 0, shared: 0 };
  const byTrigger = Object.fromEntries(LEAK_TRIGGERS.map(trigger => [trigger, 0]));
  for (const scenario of scenarios) {
    byEntry[scenario.entry] += 1;
    for (const trigger of scenario.triggers) byTrigger[trigger] += 1;
  }
  return {
    schemaVersion: LEAK_SCHEMA_VERSION,
    taskId: LEAK_TASK_ID,
    title: LEAK_TITLE,
    generatedAt: '2026-12-21T00:00:00.000Z',
    commit: 'a'.repeat(40),
    commitInfo: { sha: 'a'.repeat(40), branch: '5102a/aap-w1-09', dirty: false, exitCode: 0, error: null },
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    environment: {
      syntheticOnly: true,
      hostSafe01: true,
      externalNetworkRequests: 0,
      realProcessTreeTouched: false,
      realDesktopUsed: false,
      realBrowserUsed: false,
      realModelUsed: false,
      realUserSessionTouched: false,
      realDataDirTouched: false,
      realDeviceUsed: false,
      usesRealRepoModules: true,
      modules: [...LEAK_REQUIRED_MODULES],
      tempRootPrefix: LEAK_TEMP_ROOT_PREFIX,
    },
    entries: [...LEAK_ENTRY_KEYS],
    resourceClasses: LEAK_RESOURCE_CLASSES.map(item => ({ ...item })),
    scenarios,
    summary: { scenarios: scenarios.length, passed: scenarios.length, failed: 0, byEntry, byTrigger },
    leaks: { ...zeroLeaks(), total: 0 },
    globalLeaks: zeroLeaks(),
    leakDetails: [],
    cleanup: { ok: true, tempRootAbsent: true, residue: [], errors: [] },
    residualProcesses: 0,
    residualProcessNames: [],
    residualProcessSettled: true,
    residualProcessWaitMs: 25,
    residualProcessSamples: 2,
    setupErrors: [],
    injectedLeaks: [],
    definitions: { ...LEAK_DEFINITIONS },
    gate: { ok: true, exitCode: 0, failures: [] },
    limitations: [...LEAK_LIMITATIONS],
    gaps: [...LEAK_GAPS],
  };
}

test('13 场景资源泄漏记录器离线契约：13/13 钉死且四类残留判定严格为 0', () => {
  assert.equal(LEAK_SCENARIOS.length, 13);
  const ids = LEAK_SCENARIOS.map(scenario => scenario.id);
  assert.equal(new Set(ids).size, 13);
  for (const entry of LEAK_SCENARIO_ENTRIES) {
    assert.ok(LEAK_SCENARIOS.some(scenario => scenario.entry === entry), `missing entry ${entry}`);
  }
  for (const trigger of LEAK_REQUIRED_TRIGGERS) {
    assert.ok(LEAK_SCENARIOS.some(scenario => scenario.triggers.includes(trigger)), `missing trigger ${trigger}`);
  }
  assert.deepEqual(Object.keys(zeroLeaks()), [...LEAK_KEYS]);

  const clean = validateBaselineDocument(makeLeakDocument());
  assert.equal(clean.ok, true, JSON.stringify(clean.failures));

  for (const key of LEAK_KEYS) {
    const leakyTotal = makeLeakDocument();
    leakyTotal.leaks[key] = 1;
    const totalResult = validateBaselineDocument(leakyTotal);
    assert.equal(totalResult.ok, false, key);
    assert.ok(totalResult.failures.includes(`leaks.${key} must be 0`), key);

    const leakyGlobal = makeLeakDocument();
    leakyGlobal.globalLeaks[key] = 1;
    const globalResult = validateBaselineDocument(leakyGlobal);
    assert.equal(globalResult.ok, false, key);
    assert.ok(globalResult.failures.includes(`globalLeaks.${key} must be 0`), key);

    // 场景级泄漏即使同步了总计也必须被拒
    const leakyScenario = makeLeakDocument();
    leakyScenario.scenarios[0].leaks[key] = 1;
    leakyScenario.leaks[key] = 1;
    leakyScenario.leaks.total = 1;
    const scenarioResult = validateBaselineDocument(leakyScenario);
    assert.equal(scenarioResult.ok, false, key);
    assert.ok(scenarioResult.failures.includes(`leaks.${key} must be 0`), key);
    assert.ok(scenarioResult.failures.includes('leaks.total must be 0'), key);

    // 场景级泄漏藏在零总计背后同样必须被拒
    const hidden = makeLeakDocument();
    hidden.scenarios[0].leaks[key] = 1;
    const hiddenResult = validateBaselineDocument(hidden);
    assert.equal(hiddenResult.ok, false, key);
    assert.ok(
      hiddenResult.failures.some(failure => failure.includes('must equal scenario sum + global leaks')),
      key,
    );
  }

  const residual = makeLeakDocument();
  residual.residualProcesses = 1;
  assert.ok(validateBaselineDocument(residual).failures.includes('residualProcesses must be 0'));

  const residue = makeLeakDocument();
  residue.cleanup.residue.push('leftover-temp-dir');
  assert.ok(validateBaselineDocument(residue).failures.some(failure => /cleanup/.test(failure)));

  const injected = makeLeakDocument();
  injected.injectedLeaks.push({ kind: 'child' });
  assert.ok(validateBaselineDocument(injected).failures.some(failure => /injected leaks present/.test(failure)));

  const missingScenario = makeLeakDocument();
  const dropped = missingScenario.scenarios.pop();
  assert.ok(
    validateBaselineDocument(missingScenario).failures.includes(`scenarios missing required id ${dropped.id}`),
    dropped.id,
  );
});

test('显式 null 的 queueMs/runMs/cacheStatus 判非法，非法样本单列 invalidIndexes 不混入未知项', () => {
  const runs = [
    makeRun(1, { queueMs: null }),
    makeRun(2, { runMs: null }),
    makeRun(3, { cacheStatus: null }),
    makeRun(4, { queueMs: 40, runMs: 1400, cacheStatus: 'hit' }),
  ];
  const validation = validateLedger({ runs, expectedRuns: 4 });
  assert.equal(validation.ok, false);
  assert.ok(validation.errors.some(error => error.code === 'invalid_duration' && error.field === 'queueMs' && error.index === 1));
  assert.ok(validation.errors.some(error => error.code === 'invalid_duration' && error.field === 'runMs' && error.index === 2));
  assert.ok(validation.errors.some(error => error.code === 'invalid_field_type' && error.field === 'cacheStatus' && error.index === 3));

  const aggregated = aggregateLedger({ runs, expectedRuns: 4 });
  assert.equal(aggregated.ok, false);
  assert.deepEqual(aggregated.summary.queueInvalidIndexes, [1]);
  assert.deepEqual(aggregated.summary.runInvalidIndexes, [2]);
  assert.deepEqual(aggregated.summary.cache.invalidIndexes, [3]);
  assert.deepEqual(aggregated.summary.queueUnknownIndexes, [2, 3]);
  assert.deepEqual(aggregated.summary.runUnknownIndexes, [1, 3]);
  assert.deepEqual(aggregated.summary.cache.unknownIndexes, [1, 2]);
  assert.equal(aggregated.summary.queueUnknownCount, 2);
  assert.equal(aggregated.summary.runUnknownCount, 2);
  assert.equal(aggregated.durations.queue.sampleCount, 1);
  assert.equal(aggregated.durations.queue.p50Ms, 40);
  assert.equal(aggregated.durations.run.sampleCount, 1);
  assert.equal(aggregated.durations.run.p50Ms, 1400);
  assert.equal(aggregated.summary.cache.hit, 1);
  assert.equal(aggregated.summary.cache.miss, 0);
  assert.equal(aggregated.summary.cache.unknown, 2);
  assert.equal(aggregated.runs[0].queueMs, null);
  assert.equal(aggregated.runs[2].cacheStatus, null);
});

test('泄漏账本未知键、非法数值、缺字段与重复场景 ID 全部被拒', () => {
  const unknownGlobal = makeLeakDocument();
  unknownGlobal.globalLeaks.extra = 1;
  assert.ok(
    validateBaselineDocument(unknownGlobal).failures.includes('globalLeaks has unknown key extra'),
    JSON.stringify(validateBaselineDocument(unknownGlobal).failures.slice(0, 5)),
  );

  const unknownTotal = makeLeakDocument();
  unknownTotal.leaks.extra = 1;
  assert.ok(validateBaselineDocument(unknownTotal).failures.includes('leaks has unknown key extra'));

  const unknownScenario = makeLeakDocument();
  unknownScenario.scenarios[0].leaks.extra = 1;
  assert.ok(
    validateBaselineDocument(unknownScenario).failures
      .some(failure => failure === 'scenarios[0].leaks has unknown key extra'),
  );

  for (const bad of [-1, Number.NaN, '0', null, undefined]) {
    const globalDoc = makeLeakDocument();
    if (bad === undefined) delete globalDoc.globalLeaks.leases;
    else globalDoc.globalLeaks.leases = bad;
    assert.ok(
      validateBaselineDocument(globalDoc).failures.includes('globalLeaks.leases must be a non-negative integer'),
      `globalLeaks.leases=${String(bad)}`,
    );

    const totalDoc = makeLeakDocument();
    if (bad === undefined) delete totalDoc.leaks.walHandles;
    else totalDoc.leaks.walHandles = bad;
    assert.ok(
      validateBaselineDocument(totalDoc).failures.includes('leaks.walHandles must be a non-negative integer'),
      `leaks.walHandles=${String(bad)}`,
    );
  }

  const duplicated = makeLeakDocument();
  duplicated.scenarios.push({ ...duplicated.scenarios[0] });
  const duplicateResult = validateBaselineDocument(duplicated);
  assert.equal(duplicateResult.ok, false);
  assert.ok(duplicateResult.failures.some(failure => /duplicate/.test(failure)));
});
