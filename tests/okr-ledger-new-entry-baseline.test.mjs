import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { sanitizeTraceArgs } from '../mcp/shared/trace-engine.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptPath = path.join(repoRoot, 'scripts', 'okr-ledger-new-entry-baseline.mjs');

let baselineModulePromise = null;
function loadBaselineModule() {
  baselineModulePromise ??= import(pathToFileURL(scriptPath).href);
  return baselineModulePromise;
}

let cachedReportPromise = null;
async function getBaselineReport() {
  if (!cachedReportPromise) {
    cachedReportPromise = loadBaselineModule().then(mod => mod.runLedgerNewEntryBaseline());
  }
  return cachedReportPromise;
}

function runCli(args) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
  });
}

const clone = value => JSON.parse(JSON.stringify(value));

test('scanSensitiveLeaks flags raw fixtures and sanitized trace args have 0 hits', async () => {
  const mod = await loadBaselineModule();
  assert.equal(typeof mod.scanSensitiveLeaks, 'function');
  const fixtures = mod.SENSITIVE_FIXTURES;
  assert.ok(Array.isArray(fixtures) && fixtures.length >= 6, 'SENSITIVE_FIXTURES must cover secret categories');
  const valueOf = label => fixtures.find(item => item.label === label)?.value ?? '';
  const raw = {
    startUrl: `https://l5-private.example.test/checkout?token=${valueOf('urlQuery')}&email=alice#frag`,
    password: valueOf('password'),
    token: valueOf('token'),
    apiKey: valueOf('apiKey'),
    cookie: valueOf('cookie'),
    authorization: `Bearer ${valueOf('bearer')}`,
    jwt: valueOf('jwt'),
    text: valueOf('textBody'),
    note: `Bearer ${valueOf('bearer')} jwt ${valueOf('jwt')} key ${valueOf('apiKey')}`,
    steps: [{ op: 'click', selector: '#pay' }],
    params: { email: 'alice@example.test', amount: 100 },
  };
  const rawScan = mod.scanSensitiveLeaks(JSON.stringify(raw));
  assert.ok(rawScan.hits >= fixtures.length, `raw positive control must hit all fixtures, got ${rawScan.hits}`);
  assert.ok(rawScan.matchedLabels.length >= fixtures.length);

  const safe = sanitizeTraceArgs(raw);
  const safeScan = mod.scanSensitiveLeaks(JSON.stringify(safe));
  assert.equal(safeScan.hits, 0, `sanitized args leaked: ${safeScan.matchedLabels.join(', ')}`);
  assert.equal(safe.password, '[REDACTED]');
  assert.equal(safe.token, '[REDACTED]');
  assert.equal(safe.apiKey, '[REDACTED]');
  assert.equal(safe.cookie, '[REDACTED]');
  assert.equal(safe.authorization, '[REDACTED]');
  assert.equal(safe.jwt, '[REDACTED_JWT]');
  assert.equal(safe.startUrl, 'https://l5-private.example.test/checkout');
  assert.equal(safe.text, `[len:${valueOf('textBody').length}]`);
  assert.match(safe.note, /\[REDACTED\]/);
  assert.deepEqual(safe.stepOps, ['click']);
  assert.deepEqual(safe.paramKeys, ['email', 'amount']);
});

test('CLI runs real ledger/trace modules offline and writes a fail-closed report with --out', async t => {
  const mod = await loadBaselineModule();
  const tmp = await mkdtemp(path.join(tmpdir(), 'aap-l5-cli-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const outPath = path.join(tmp, 'evidence.json');
  const res = runCli(['--json', '--out', outPath]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(existsSync(outPath), true, '--out must write the evidence JSON');
  const stdoutReport = JSON.parse(res.stdout);
  const fileReport = JSON.parse(await readFile(outPath, 'utf8'));
  assert.deepEqual(stdoutReport, fileReport);

  const validation = mod.validateReport(fileReport);
  assert.equal(validation.ok, true, validation.errors.join('; '));
  assert.equal(fileReport.schemaVersion, mod.REPORT_SCHEMA);
  assert.equal(fileReport.kind, 'offline-synthetic');
  assert.equal(fileReport.offline, true);
  assert.equal(fileReport.networkCalls, 0);
  assert.equal(fileReport.paidModelCalls, 0);
  assert.equal(fileReport.mockLedgerUsed, false);
  assert.deepEqual(Object.keys(fileReport.scenarios).sort(), [...mod.SCENARIO_IDS].sort());
  assert.equal(fileReport.summary.scenariosTotal, mod.SCENARIO_IDS.length);
  assert.equal(fileReport.summary.scenariosPassed, mod.SCENARIO_IDS.length);
  assert.equal(fileReport.summary.counterexampleBypasses, 0);
  assert.equal(fileReport.summary.sensitiveLeakHits, 0);
  assert.equal(fileReport.summary.unknownReplays, 0);
  assert.equal(fileReport.summary.approvalConsumptionPercent, 100);

  const {
    wrongTarget,
    permissionLoss,
    duplicateWrite,
    redactedTraceReplay,
    unknownNoReplay,
    oneTimeApproval,
  } = fileReport.scenarios;
  assert.equal(wrongTarget.counterexampleBlocked, true);
  assert.equal(wrongTarget.bypassed, false);
  assert.equal(wrongTarget.normalControlApplied, true);
  assert.ok(wrongTarget.counterexampleCodes.includes('OPERATION_BINDING_MISMATCH'));
  assert.ok(wrongTarget.counterexampleCodes.includes('CROSS_DEVICE_TARGET'));
  assert.equal(permissionLoss.counterexampleBlocked, true);
  assert.equal(permissionLoss.bypassed, false);
  assert.ok(permissionLoss.counterexampleCodes.includes('PERMISSION_READ_ONLY'));
  assert.ok(permissionLoss.counterexampleCodes.includes('PERMISSION_REVOKED'));
  assert.equal(permissionLoss.blockedWritesApplied, 0);
  assert.equal(duplicateWrite.counterexampleBlocked, true);
  assert.equal(duplicateWrite.duplicateWrites, 0);
  assert.ok(duplicateWrite.counterexampleCodes.includes('OPERATION_ALREADY_APPLIED'));
  assert.equal(redactedTraceReplay.sensitiveScanHits, 0);
  assert.ok(redactedTraceReplay.positiveControlHits > 0);
  assert.ok(redactedTraceReplay.replayEvents >= 5);
  assert.equal(redactedTraceReplay.replayDeterministic, true);
  assert.equal(redactedTraceReplay.rawSecretsAbsent, true);
  assert.equal(unknownNoReplay.replayBlocked, true);
  assert.equal(unknownNoReplay.unknownReplays, 0);
  assert.ok(unknownNoReplay.counterexampleCodes.includes('RECONCILIATION_REQUIRED'));
  assert.equal(oneTimeApproval.consumptionRatePercent, 100);
  assert.equal(oneTimeApproval.consumedOnce, oneTimeApproval.approved);
  assert.equal(oneTimeApproval.doubleConsumeSuccesses, 0);
  assert.equal(oneTimeApproval.selfApprovalBlocked, true);

  assert.deepEqual([...fileReport.isolation.observedRoots].sort(), ['real-data-dir', 'repo-worktree']);
  assert.ok(Number.isInteger(fileReport.isolation.realDataDirEntriesBefore) && fileReport.isolation.realDataDirEntriesBefore >= 0);
  assert.equal(fileReport.isolation.realDataDirEntriesBefore, fileReport.isolation.realDataDirEntriesAfter);
  assert.equal(fileReport.isolation.realDataDirChangedEntries, 0);
  assert.equal(fileReport.isolation.realDataDirSnapshotTruncated, false);
  assert.equal(fileReport.isolation.repoChangedEntries, 0);
  assert.equal(fileReport.isolation.repoSnapshotTruncated, false);
  assert.ok(Number.isInteger(fileReport.isolation.tempRootFileCount) && fileReport.isolation.tempRootFileCount >= 1);
  assert.equal(fileReport.isolation.tempRootSnapshotTruncated, false);
  assert.equal(
    fileReport.isolation.writesOutsideTempRoot,
    fileReport.isolation.realDataDirChangedEntries + fileReport.isolation.repoChangedEntries,
  );
  assert.equal(fileReport.isolation.allWritesInsideTempRoot, true);
  assert.equal(fileReport.isolation.writesOutsideTempRoot, 0);
  assert.equal(fileReport.isolation.realDataDirWritten, false);
  assert.equal(fileReport.isolation.kernelDbInsideTemp, true);
  assert.ok(fileReport.isolation.traceFilesInsideTemp >= 1);
  assert.equal(fileReport.isolation.tempRootRemoved, true);
  assert.equal(fileReport.isolation.residueCount, 0);
  assert.equal(fileReport.isolation.cleanupError, null);
  assert.equal(fileReport.disclosure.realDataDirWritten, false);
  assert.deepEqual(fileReport.disclosure.declaredStaticFields, ['networkCalls', 'paidModelCalls', 'mockLedgerUsed']);

  const serialized = JSON.stringify(fileReport);
  assert.equal(mod.scanSensitiveLeaks(serialized).hits, 0);
  assert.equal(serialized.includes('AppData'), false, 'report must not embed temp paths');
  assert.equal(/[A-Za-z]:\\/.test(serialized), false, 'report must not embed drive-letter paths');
});

test('validateReport fails closed on malformed, missing and tampered samples', async () => {
  const mod = await loadBaselineModule();
  const base = await getBaselineReport();
  const baseValidation = mod.validateReport(base);
  assert.equal(baseValidation.ok, true, baseValidation.errors.join('; '));

  const baseSignature = JSON.stringify(base);
  const applyMutation = mutateFn => report => {
    mutateFn(report);
    return report;
  };
  const mutations = [
    ['null report', () => null],
    ['array report', () => []],
    ['empty object', () => ({})],
    ['wrong schema', applyMutation(r => { r.schemaVersion = 'other/v1'; })],
    ['missing generatedAt', applyMutation(r => { delete r.generatedAt; })],
    ['invalid generatedAt', applyMutation(r => { r.generatedAt = 'not-a-timestamp'; })],
    ['generatedAt calendar invalid Feb 30', applyMutation(r => { r.generatedAt = '2026-02-30T00:00:00Z'; })],
    ['generatedAt non-leap Feb 29', applyMutation(r => { r.generatedAt = '2026-02-29T00:00:00Z'; })],
    ['generatedAt invalid month', applyMutation(r => { r.generatedAt = '2026-13-01T00:00:00Z'; })],
    ['generatedAt invalid hour', applyMutation(r => { r.generatedAt = '2026-12-21T24:00:00Z'; })],
    ['missing scenario', applyMutation(r => { delete r.scenarios.wrongTarget; })],
    ['unknown extra scenario', applyMutation(r => { r.scenarios.extra = { id: 'extra' }; })],
    ['wrongTarget bypass', applyMutation(r => {
      r.scenarios.wrongTarget.counterexampleBlocked = false;
      r.scenarios.wrongTarget.bypassed = true;
    })],
    ['wrongTarget missing binding code', applyMutation(r => {
      r.scenarios.wrongTarget.counterexampleCodes = ['CROSS_DEVICE_TARGET'];
    })],
    ['permissionLoss bypass', applyMutation(r => { r.scenarios.permissionLoss.counterexampleBlocked = false; })],
    ['permissionLoss blocked write applied', applyMutation(r => { r.scenarios.permissionLoss.blockedWritesApplied = 1; })],
    ['permissionLoss rejected code missing', applyMutation(r => {
      r.scenarios.permissionLoss.counterexampleCodes = ['CONTROL_HUMAN_TAKEOVER', 'PERMISSION_READ_ONLY', 'PERMISSION_REVOKED'];
    })],
    ['duplicateWrite duplicate', applyMutation(r => { r.scenarios.duplicateWrite.duplicateWrites = 1; })],
    ['redaction leak counter', applyMutation(r => { r.scenarios.redactedTraceReplay.sensitiveScanHits = 1; })],
    ['injected sensitive marker', applyMutation(r => { r.scenarios.unknownNoReplay.note = mod.SENSITIVE_FIXTURES[0].value; })],
    ['unknown replay allowed', applyMutation(r => {
      r.scenarios.unknownNoReplay.replayBlocked = false;
      r.scenarios.unknownNoReplay.unknownReplays = 1;
    })],
    ['unknown ledger not marked unknown', applyMutation(r => { r.scenarios.unknownNoReplay.ledgerStateUnknown = false; })],
    ['approval not consumed', applyMutation(r => {
      r.scenarios.oneTimeApproval.consumptionRatePercent = 99;
      r.scenarios.oneTimeApproval.consumedOnce = r.scenarios.oneTimeApproval.approved - 1;
    })],
    ['approval double consume', applyMutation(r => { r.scenarios.oneTimeApproval.doubleConsumeSuccesses = 1; })],
    ['approval self approval allowed', applyMutation(r => { r.scenarios.oneTimeApproval.selfApprovalBlocked = false; })],
    ['summary bypass count', applyMutation(r => { r.summary.counterexampleBypasses = 1; })],
    ['summary passed mismatch', applyMutation(r => { r.summary.scenariosPassed = r.summary.scenariosTotal - 1; })],
    ['declared static fields missing', applyMutation(r => { r.disclosure.declaredStaticFields = []; })],
    ['observed roots missing', applyMutation(r => { r.isolation.observedRoots = ['real-data-dir']; })],
    ['real data dir changed entries', applyMutation(r => { r.isolation.realDataDirChangedEntries = 1; })],
    ['real data dir entries mismatch', applyMutation(r => { r.isolation.realDataDirEntriesAfter = r.isolation.realDataDirEntriesBefore + 1; })],
    ['real data dir snapshot truncated', applyMutation(r => { r.isolation.realDataDirSnapshotTruncated = true; })],
    ['repo changed entries', applyMutation(r => { r.isolation.repoChangedEntries = 2; })],
    ['repo snapshot truncated', applyMutation(r => { r.isolation.repoSnapshotTruncated = true; })],
    ['temp root empty', applyMutation(r => { r.isolation.tempRootFileCount = 0; })],
    ['temp root truncated', applyMutation(r => { r.isolation.tempRootSnapshotTruncated = true; })],
    ['writes outside temp root', applyMutation(r => { r.isolation.writesOutsideTempRoot = 1; r.isolation.allWritesInsideTempRoot = false; })],
    ['cleanup error', applyMutation(r => { r.isolation.cleanupError = 'EBUSY'; })],
    ['cleanup residue', applyMutation(r => {
      r.isolation.residueCount = 1;
      r.isolation.tempRootRemoved = false;
    })],
    ['real data dir written', applyMutation(r => { r.isolation.realDataDirWritten = true; })],
    ['mock ledger used', applyMutation(r => { r.mockLedgerUsed = true; })],
    ['kind real', applyMutation(r => { r.kind = 'real'; })],
  ];

  for (const [name, mutate] of mutations) {
    const mutated = mutate(clone(base));
    const isObjectMutation = name !== 'null report' && name !== 'array report';
    if (isObjectMutation) {
      assert.notEqual(
        JSON.stringify(mutated),
        baseSignature,
        `mutation "${name}" did not actually change the report`,
      );
    }
    const res = mod.validateReport(mutated);
    assert.equal(res.ok, false, `mutation "${name}" unexpectedly passed validation`);
    assert.ok(res.errors.length > 0, `mutation "${name}" produced no validation errors`);
  }
  const leapTimestamp = clone(base);
  leapTimestamp.generatedAt = '2024-02-29T23:59:59.999Z';
  assert.equal(mod.isStrictUtcTimestamp(leapTimestamp.generatedAt), true);
  assert.equal(mod.validateReport(leapTimestamp).ok, true, 'valid leap-day UTC timestamp must pass');
  assert.equal(mod.isStrictUtcTimestamp('2026-02-30T00:00:00Z'), false);
  assert.equal(mod.isStrictUtcTimestamp('2026-02-29T00:00:00Z'), false);
  assert.throws(
    () => mod.assertReportFailClosed({}),
    err => err instanceof Error && err.exitCode === 1 && Array.isArray(err.errors) && err.errors.length > 0,
  );
});

test('CLI fails closed with exit code 1 on bad input and exit code 2 on usage errors', async t => {
  const mod = await loadBaselineModule();
  const base = await getBaselineReport();
  const tmp = await mkdtemp(path.join(tmpdir(), 'aap-l5-cli-verify-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const writeJson = async (name, value) => {
    const target = path.join(tmp, name);
    await writeFile(target, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8');
    return target;
  };

  const validPath = await writeJson('valid.json', base);
  const okRes = runCli(['--verify', validPath]);
  assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);

  assert.equal(runCli(['--verify', path.join(tmp, 'missing.json')]).status, 1);
  assert.equal(runCli(['--verify', await writeJson('malformed.json', '{not-json')]).status, 1);
  assert.equal(runCli(['--verify', await writeJson('empty.json', '{}')]).status, 1);

  const leak = clone(base);
  leak.scenarios.unknownNoReplay.note = mod.SENSITIVE_FIXTURES[1].value;
  assert.equal(runCli(['--verify', await writeJson('leak.json', leak)]).status, 1);

  const bypass = clone(base);
  bypass.scenarios.duplicateWrite.duplicateWrites = 1;
  assert.equal(runCli(['--verify', await writeJson('bypass.json', bypass)]).status, 1);

  const approval = clone(base);
  approval.scenarios.oneTimeApproval.consumptionRatePercent = 50;
  assert.equal(runCli(['--verify', await writeJson('approval.json', approval)]).status, 1);

  const replay = clone(base);
  replay.scenarios.unknownNoReplay.replayBlocked = false;
  assert.equal(runCli(['--verify', await writeJson('replay.json', replay)]).status, 1);

  assert.equal(runCli(['--unknown-flag']).status, 2);
  assert.equal(runCli(['--out']).status, 2);
  assert.equal(runCli(['--verify']).status, 2);
  assert.equal(runCli(['--out=']).status, 2);
  assert.equal(runCli(['--verify', validPath, '--out', path.join(tmp, 'x.json')]).status, 2);
  assert.equal(runCli(['--self-test', '--out', path.join(tmp, 'self.json')]).status, 2);
  assert.equal(runCli(['--help']).status, 0);

  const selfTest = runCli(['--self-test']);
  assert.equal(selfTest.status, 0, selfTest.stderr || selfTest.stdout);
  assert.match(selfTest.stdout, /self-test/i);
  const selfTestResult = JSON.parse(selfTest.stdout);
  assert.equal(selfTestResult.ok, true);
  assert.ok(selfTestResult.total >= 28, `self-test must cover the full mutation matrix, got ${selfTestResult.total}`);
  assert.equal(selfTestResult.mutationsVerified, selfTestResult.total);
  for (const item of selfTestResult.cases) {
    assert.equal(item.mutationApplied, true, `self-test case "${item.name}" mutation did not apply`);
    assert.equal(item.expectedOk, item.actualOk, `self-test case "${item.name}" did not match expectation`);
  }
});

test('snapshotTree and diffTreeSnapshots observe real filesystem changes', async t => {
  const mod = await loadBaselineModule();
  assert.equal(typeof mod.snapshotTree, 'function');
  assert.equal(typeof mod.diffTreeSnapshots, 'function');
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-l5-snapshot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const missing = await mod.snapshotTree(path.join(dir, 'does-not-exist'));
  assert.equal(missing.exists, false);
  assert.equal(missing.entryCount, 0);

  const before = await mod.snapshotTree(dir);
  assert.equal(before.exists, true);
  assert.equal(before.entryCount, 0);

  await writeFile(path.join(dir, 'state.txt'), 'one', 'utf8');
  const afterCreate = await mod.snapshotTree(dir);
  assert.equal(afterCreate.entryCount, 1);
  assert.equal(mod.diffTreeSnapshots(before, afterCreate).changedCount, 1);

  await writeFile(path.join(dir, 'state.txt'), 'two-longer', 'utf8');
  const afterModify = await mod.snapshotTree(dir);
  const modifyDiff = mod.diffTreeSnapshots(afterCreate, afterModify);
  assert.equal(modifyDiff.changedCount, 1);
  assert.deepEqual(modifyDiff.modified, ['state.txt']);

  await writeFile(path.join(dir, 'second.txt'), 'two', 'utf8');
  const truncated = await mod.snapshotTree(dir, { maxEntries: 1 });
  assert.equal(truncated.truncated, true);

  await rm(path.join(dir, 'state.txt'));
  const afterDelete = await mod.snapshotTree(dir);
  const deleteDiff = mod.diffTreeSnapshots(afterModify, afterDelete);
  assert.equal(deleteDiff.changedCount, 2);
  assert.deepEqual(deleteDiff.removed, ['state.txt']);
  assert.deepEqual(deleteDiff.added, ['second.txt']);
});

test('baseline script imports real repository ledger/trace modules with zero third-party dependencies', async () => {
  const source = await readFile(scriptPath, 'utf8');
  const requiredModules = [
    '../mcp/shared/state-kernel.mjs',
    '../mcp/shared/trace-engine.mjs',
    '../mcp/shared/trace-index.mjs',
    '../sdk/index.mjs',
    '../examples/remote-adapter/index.mjs',
    '../mcp/shared/live-control.mjs',
  ];
  for (const spec of requiredModules) {
    assert.ok(source.includes(`'${spec}'`), `missing real module import ${spec}`);
  }
  const importSpecs = [...source.matchAll(/^import\s+[^;]*?from\s+['"]([^'"]+)['"]/gm)].map(match => match[1]);
  assert.ok(importSpecs.length >= requiredModules.length);
  for (const spec of importSpecs) {
    assert.ok(spec.startsWith('node:') || spec.startsWith('../'), `unexpected dependency import: ${spec}`);
  }
  for (const symbol of [
    'openStateKernel(',
    'evaluatePolicyGate(',
    'createAapSdk(',
    'createUnifiedTrace(',
    'readTraceEvents(',
    'createSyntheticRemoteAdapter(',
    'createUnifiedRemoteSdk(',
    'createLiveControlSession(',
    'sanitizeTraceArgs(',
  ]) {
    assert.ok(source.includes(symbol), `missing real module call ${symbol}`);
  }
  assert.equal(
    /function\s+openStateKernel|class\s+StateKernel|fakeLedger|inMemoryKernel|node:sqlite/.test(source),
    false,
    'baseline must use the real state-kernel module instead of a local sqlite mock',
  );
});
