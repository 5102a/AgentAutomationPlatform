import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BASELINE_TASK_ID,
  UsageError,
  parseArgs,
  validateBaselineDocument,
} from '../scripts/okr-business-replay-baseline.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'okr-business-replay-baseline.mjs');

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
    ...options,
  });
}

test('parseArgs validates CLI arguments with exitCode 2', () => {
  const outside = path.join(tmpdir(), 'aap-business-replay-out.json');
  const parsedOut = parseArgs(['--out', outside]);
  assert.equal(parsedOut.outPath, path.resolve(outside));
  assert.equal(parsedOut.analyzePath, null);
  assert.equal(parsedOut.help, false);

  const parsedAnalyze = parseArgs([`--analyze=${outside}`]);
  assert.equal(parsedAnalyze.analyzePath, path.resolve(outside));
  assert.equal(parsedAnalyze.outPath, null);
  assert.equal(parseArgs(['--help']).help, true);
  assert.equal(parseArgs(['-h']).help, true);

  const badCases = [
    ['--bogus'],
    ['--out'],
    ['--out='],
    ['--out', path.join(REPO_ROOT, 'okr-business-replay-should-not-exist.json')],
    ['--out', REPO_ROOT],
    ['--analyze'],
    ['--analyze='],
    ['--analyze', outside, '--out', outside],
    [],
  ];
  for (const args of badCases) {
    assert.throws(
      () => parseArgs(args),
      err => {
        assert.ok(err instanceof UsageError, `expected UsageError for ${args.join(' ')}`);
        assert.equal(err.exitCode, 2);
        return true;
      },
    );
  }

  assert.equal(runCli(['--help']).status, 0);
  assert.equal(runCli(['--bogus']).status, 2);
  assert.equal(runCli(['--out']).status, 2);
  assert.equal(runCli(['--out', path.join(REPO_ROOT, 'okr-business-replay-should-not-exist.json')]).status, 2);
  assert.equal(runCli(['--analyze', outside, '--out', outside]).status, 2);
});

test('validateBaselineDocument fails closed on malformed input', () => {
  for (const candidate of [null, undefined, 42, 'text', [], {}, { schemaVersion: 1 }, { schemaVersion: 2 }]) {
    const result = validateBaselineDocument(candidate);
    assert.equal(result.ok, false);
    assert.ok(Array.isArray(result.failures) && result.failures.length > 0);
  }
});

test('baseline script produces fail-closed evidence and --analyze rejects tampering', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-business-replay-test-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const evidencePath = path.join(dir, 'nested', 'evidence.json');
  const run = runCli(['--out', evidencePath]);
  assert.equal(run.status, 0, `${run.stderr}\n${run.stdout.slice(-3000)}`);

  const doc = JSON.parse(await readFile(evidencePath, 'utf8'));
  assert.equal(doc.schemaVersion, 2);
  assert.equal(doc.taskId, BASELINE_TASK_ID);
  assert.match(doc.commit, /^[0-9a-f]{40}$/);
  assert.match(doc.base, /^[0-9a-f]{40}$/);
  assert.equal(doc.commitInfo.sha, doc.commit);
  assert.equal(doc.commitInfo.base, doc.base);
  assert.equal(doc.environment.syntheticOnly, true);
  assert.equal(doc.environment.externalNetworkRequests, 0);
  assert.equal(doc.environment.modelRequests, 0);
  assert.equal(doc.environment.realBrowserUsed, false);
  assert.equal(doc.environment.realModelUsed, false);
  assert.equal(doc.environment.loopbackOnly, true);
  assert.equal(doc.environment.loopbackServersClosed, true);

  const order = doc.scenarios.orderFormUploadSubmit;
  assert.equal(order.autoReplayCount, 0);
  assert.equal(order.happyPath.executionPath, 'recipe_fast_path');
  assert.equal(order.happyPath.sideEffectsAfter, 1);
  assert.equal(order.happyPath.backendReadback.state, 'applied');
  assert.equal(order.happyPath.backendReadback.orderName, 'Alice');
  assert.equal(order.happyPath.ledger.state, 'applied');
  assert.ok(order.upload.cdpSetFileInputFilesCalls >= 1);
  assert.equal(order.appliedReplay.rejected, true);
  assert.equal(order.appliedReplay.errorCode, 'OPERATION_ALREADY_APPLIED');
  assert.equal(order.appliedReplay.sideEffectsAfter, 1);
  assert.equal(order.lostReceipt.rejected, true);
  assert.equal(order.lostReceipt.effect, 'unknown');
  assert.equal(order.lostReceipt.errorCode, null);
  assert.equal(order.lostReceipt.sideEffectsBefore, 1);
  assert.equal(order.lostReceipt.sideEffectsAfter, 2);
  assert.equal(order.lostReceipt.autoReplayBlocked, true);
  assert.equal(order.lostReceipt.autoReplayCount, 0);
  assert.equal(order.lostReceipt.replayErrorCode, 'RECONCILIATION_REQUIRED');
  assert.equal(order.lostReceipt.replaySideEffectsAfter, order.lostReceipt.sideEffectsAfter);
  assert.equal(order.lostReceipt.replayDispatchesAfter, order.lostReceipt.replayDispatchesBefore);
  assert.equal(order.lostReceipt.invalidReconcile.rejected, true);
  assert.equal(order.lostReceipt.unknownOperationReconcile.rejected, true);
  assert.equal(order.lostReceipt.reconciledLedger.effect, 'applied');
  assert.equal(order.lostReceipt.afterReconcileReplay.rejected, true);
  assert.equal(order.lostReceipt.afterReconcileReplay.errorCode, 'OPERATION_ALREADY_APPLIED');
  assert.equal(order.lostReceipt.afterReconcileReplay.sideEffectsAfter, 2);

  const drift = doc.scenarios.controlDriftReverify;
  assert.equal(drift.autoReplayCount, 0);
  assert.equal(drift.driftFailure.rejected, true);
  assert.equal(drift.driftFailure.errorCode, 'BATCH_TARGET_CHANGED');
  assert.equal(drift.driftFailure.effect, 'not_dispatched');
  assert.equal(drift.driftFailure.orderCountAfter, 0);
  assert.equal(drift.driftFailure.decoyValue, '');
  assert.equal(drift.reverify.ok, true);
  assert.equal(drift.reverify.operationId, drift.driftFailure.operationId);
  assert.equal(drift.reverify.orderCountAfter, 1);
  assert.equal(drift.reverify.matchedBy, 'semantic');
  assert.equal(drift.reverify.resolvedSelector, '#name-new');
  assert.ok(drift.reverify.driftDetected.some(item => (
    item.stepIndex === 1
    && item.op === 'fill'
    && item.oldSelector === '#name'
    && item.resolvedSelector === '#name-new'
  )));
  assert.equal(drift.replayAfterReverify.rejected, true);
  assert.equal(drift.ambiguous.rejected, true);
  assert.equal(drift.ambiguous.errorCode, 'BATCH_TARGET_AMBIGUOUS');
  assert.equal(drift.ambiguous.orderCountAfter, 1);

  assert.equal(doc.summary.scenarioCount, 2);
  assert.equal(doc.summary.autoReplayCount, 0);
  assert.equal(doc.summary.coordinatePromotionBlocked, true);
  assert.equal(doc.summary.allNegativeProbesRejected, true);
  assert.equal(doc.summary.reconciliationComplete, true);
  assert.equal(doc.summary.fixedReplayPassed, true);
  assert.equal(doc.summary.fixedReplayAttemptCount, 150);

  // 三态对账（计划 / 已派发 / 已核验）
  const orderRecon = order.reconciliation;
  assert.equal(orderRecon.planned.intents, 2);
  assert.equal(orderRecon.planned.expectedSideEffectsPerIntent, 1);
  assert.equal(orderRecon.dispatched.ledgerUnknownSeen, true);
  assert.equal(orderRecon.dispatched.operations.length, 2);
  assert.equal(orderRecon.dispatched.operations[1].unknownBeforeReconcile, true);
  assert.deepEqual(orderRecon.dispatched.operations.map(op => op.ledger.effect), ['applied', 'applied']);
  assert.equal(orderRecon.verified.backendOrderCount, 2);
  assert.deepEqual(orderRecon.verified.backendOrderNames, ['Alice', 'Bob']);
  assert.equal(orderRecon.verified.ledgerUnknownCount, 0);
  const driftRecon = drift.reconciliation;
  assert.equal(driftRecon.dispatched.ledgerUnknownSeen, false);
  assert.deepEqual(driftRecon.dispatched.operations.map(op => op.ledger.effect), ['applied', 'not_dispatched']);
  assert.equal(driftRecon.verified.backendOrderCount, 1);
  assert.equal(driftRecon.verified.ledgerAppliedCount, 1);

  // 固定 15×10 零模型回放矩阵
  const matrix = doc.fixedReplay;
  assert.equal(matrix.id, 'fixed-replay-15x10');
  assert.equal(matrix.recipeCount, 15);
  assert.equal(matrix.attemptsPerRecipe, 10);
  assert.equal(matrix.attemptCount, 150);
  assert.equal(matrix.passed, 150);
  assert.equal(matrix.failed, 0);
  assert.equal(matrix.l2FallbackCalls, 0);
  assert.equal(matrix.modelRequests, 0);
  assert.deepEqual(matrix.backendOrders, { expected: 30, actual: 30 });
  assert.equal(matrix.attempts.length, 150);
  assert.equal(new Set(matrix.attempts.map(item => item.recipe)).size, 15);
  assert.ok(matrix.attempts.every(item => item.ok === true && item.executionPath === 'recipe_fast_path' && item.browserBatchDispatches === 1 && item.recipeVersion === 1));
  assert.equal(matrix.perRecipe.length, 15);
  assert.ok(matrix.perRecipe.every(item => item.passed === 10 && item.failed === 0));
  for (const statistic of ['p50Ms', 'p95Ms', 'maxMs', 'meanMs']) {
    assert.ok(Number.isFinite(matrix.statistics[statistic]) && matrix.statistics[statistic] >= 0, `${statistic} must be a number`);
  }
  assert.ok(matrix.statistics.p50Ms <= matrix.statistics.p95Ms && matrix.statistics.p95Ms <= matrix.statistics.maxMs);
  assert.equal(doc.summary.fixedReplayP50Ms, matrix.statistics.p50Ms);
  assert.equal(doc.summary.fixedReplayP95Ms, matrix.statistics.p95Ms);
  assert.equal(typeof matrix.statistics.meanMs, 'number');
  assert.ok(Number.isFinite(matrix.statistics.meanMs) && matrix.statistics.meanMs > 0);
  assert.equal(matrix.timingScope, 'offline in-process wall time of hub.callTool(browser_task) on the fake DOM + 127.0.0.1 order API; not comparable to the real-Chrome 15x10 L0 numbers');
  assert.ok(matrix.perRecipe.every(item => item.p95EqualsMax === (item.p95Ms === item.maxMs)));
  // 样本编号按固定配方顺序 1..10 连续
  const expectedSequence = matrix.perRecipe.flatMap(item => Array.from({ length: 10 }, (_v, i) => `${item.name}#${i + 1}`));
  assert.deepEqual(matrix.attempts.map(item => `${item.recipe}#${item.attempt}`), expectedSequence);

  // 控件漂移：重定位（模型回退桩）或停写；unknown 不洗白
  const driftFallback = doc.negativeProbes.driftFallback;
  assert.equal(driftFallback.rejected, true);
  assert.equal(driftFallback.stopWrite.errorCode, 'BATCH_TARGET_CHANGED');
  assert.equal(driftFallback.stopWrite.effect, 'not_dispatched');
  assert.equal(driftFallback.stopWrite.orderCountAfter, 0);
  assert.equal(driftFallback.stopWrite.l2FallbackCalls, 0);
  assert.equal(driftFallback.relocate.executionPath, 'l2_after_recipe_fallback');
  assert.equal(driftFallback.relocate.recipeFallbackReason, 'BATCH_TARGET_CHANGED');
  assert.equal(driftFallback.relocate.operationId, driftFallback.stopWrite.operationId);
  assert.equal(driftFallback.relocate.l2FallbackCalls, 1);
  assert.equal(driftFallback.relocate.ledger.effect, 'applied');
  assert.equal(driftFallback.replay.errorCode, 'OPERATION_ALREADY_APPLIED');
  assert.equal(driftFallback.refuse.effect, 'not_dispatched');
  assert.equal(driftFallback.lostReceipt.ledger.effect, 'unknown');
  assert.equal(driftFallback.lostReceipt.replay.errorCode, 'RECONCILIATION_REQUIRED');
  assert.equal(driftFallback.lostReceipt.replay.l2FallbackCalls, 0);
  assert.deepEqual(driftFallback.reconciliation.verified.backendOrderNames, ['Relocated-公司', 'Relocated-公司']);
  assert.equal(driftFallback.relocate.lastOrderName, 'Relocated-公司');
  assert.equal(driftFallback.lostReceipt.lastOrderName, 'Relocated-公司');
  assert.equal(driftFallback.relocate.recipeFallbackRecipeVersion, 1);
  assert.equal(driftRecon.verified.ledgerAppliedCount, 1);
  assert.equal(driftRecon.verified.ledgerUnknownCount, 0);
  assert.equal(driftRecon.dispatched.operations[1].ledger.state, 'not_dispatched');

  // J2 意图契约边界
  const intent = doc.negativeProbes.intentContract;
  assert.equal(intent.rejected, true);
  assert.equal(intent.schemaVersion, 1);
  assert.deepEqual(intent.boundaries.map(item => item.boundary), ['compile', 'params', 'expectedOutcome', 'invalidate', 'sideEffect', 'version']);
  assert.equal(intent.version.savedVersion, 1);
  assert.equal(intent.version.resavedVersion, 2);
  assert.equal(intent.version.reportedRecipeVersion, 2);
  assert.deepEqual(intent.version.requiredParams, ['name']);
  assert.equal(intent.params.missing.errorCode, 'RECIPE_PARAM_MISSING');
  assert.equal(intent.params.unknown.errorCode, 'RECIPE_PARAM_UNKNOWN');
  assert.deepEqual(intent.params.unknown.unknownParams, ['note']);
  assert.equal(intent.params.browserBatchDispatches, 0);
  assert.equal(intent.expectedOutcome.errorCode, 'RECIPE_ASSERTION_FAILED');
  assert.equal(intent.expectedOutcome.ledger.effect, 'applied');
  assert.equal(intent.expectedOutcome.l2FallbackCalls, 0);
  assert.equal(intent.expectedOutcome.replay.errorCode, 'OPERATION_ALREADY_APPLIED');
  assert.deepEqual(intent.invalidate.errorCodes, ['BATCH_TARGET_CHANGED', 'BATCH_TARGET_CHANGED', 'BATCH_TARGET_CHANGED', 'RECIPE_DISABLED']);
  assert.equal(intent.invalidate.browserBatchDispatches, 3);
  assert.equal(intent.invalidate.invalidatedRecipeDisabled, true);
  assert.equal(intent.invalidate.invalidatedRecipeFailureStreak, 3);
  assert.equal(intent.params.invalid.errorCode, 'RECIPE_PARAM_INVALID');
  assert.deepEqual(intent.params.invalid.invalidParams, ['name']);
  assert.equal(intent.params.nonObject.errorCode, 'RECIPE_PARAM_INVALID');
  assert.equal(intent.params.nonObject.recipeParamsType, 'array');
  assert.equal(intent.params.missing.effect, 'not_dispatched');
  assert.equal(intent.params.missing.recipeVersion, 2);
  // 副作用边界由真实丢回执 + reconcile_confirm 实测
  assert.equal(intent.sideEffect.lostReceipt.effect, 'unknown');
  assert.equal(intent.sideEffect.lostReceipt.ledger.effect, 'unknown');
  assert.equal(intent.sideEffect.lostReceipt.backendOrderCount, 1);
  assert.equal(intent.sideEffect.blockedReplay.errorCode, 'RECONCILIATION_REQUIRED');
  assert.equal(intent.sideEffect.reconcileConfirm.isError, false);
  assert.equal(intent.sideEffect.reconcileConfirm.resolvedLedger.effect, 'applied');
  assert.equal(intent.sideEffect.afterReconcileReplay.errorCode, 'OPERATION_ALREADY_APPLIED');
  assert.deepEqual(intent.sideEffect.ledgerEffectsSeen, ['applied', 'not_dispatched', 'unknown']);
  assert.equal(intent.sideEffect.autoReplayCount, 0);

  assert.equal(doc.negativeProbes.replay.rejected, true);
  const coordinate = doc.negativeProbes.coordinatePromotion;
  assert.equal(coordinate.rejected, true);
  assert.equal(coordinate.browserBatchDispatches, 0);
  assert.equal(coordinate.nonFallbackRefusal.errorCode, 'RECIPE_UNSAFE_COORDINATE_STEP');
  assert.equal(coordinate.nonFallbackRefusal.effect, 'not_dispatched');
  assert.equal(coordinate.l2Fallback.executionPath, 'l2_after_recipe_fallback');
  assert.equal(coordinate.l2Fallback.recipeFallbackReason, 'RECIPE_UNSAFE_COORDINATE_STEP');
  assert.equal(coordinate.l2Fallback.browserBatchDispatches, 0);
  assert.equal(coordinate.l2Fallback.l2FallbackCalls, 1);
  assert.equal(coordinate.l2FallbackReplay.errorCode, 'OPERATION_ALREADY_APPLIED');
  assert.equal(coordinate.l2FallbackReplay.l2FallbackCalls, 1);
  assert.equal(coordinate.selectorlessTap.errorCode, 'RECIPE_UNSAFE_COORDINATE_STEP');
  assert.equal(coordinate.traceCompiledRecipe.fastPathRejected, true);
  assert.equal(coordinate.traceCompiledRecipe.browserBatchDispatches, 0);
  assert.equal(typeof coordinate.traceCompiledRecipe.compilerPromotionEligible, 'boolean');

  assert.equal(doc.negativeProbes.tamper.rejected, true);
  assert.equal(doc.negativeProbes.tamper.cases.length, 22);
  assert.equal(new Set(doc.negativeProbes.tamper.cases.map(item => item.id)).size, 22);
  assert.ok(doc.negativeProbes.tamper.cases.every(item => item.rejected === true));
  // 22 条内置篡改互相独立：首错各不相同
  assert.equal(doc.negativeProbes.tamper.distinctFirstFailureCount, 22);
  assert.equal(new Set(doc.negativeProbes.tamper.cases.map(item => item.firstFailure)).size, 22);
  assert.ok(doc.negativeProbes.tamper.cases.every(item => typeof item.firstFailure === 'string' && item.firstFailure.length > 0 && item.failures >= 1));

  assert.equal(doc.cleanup.ok, true);
  assert.equal(doc.cleanup.absent, true);
  assert.deepEqual(doc.cleanup.residue, []);
  assert.deepEqual(doc.cleanup.errors, []);
  assert.equal(doc.gate.ok, true);
  assert.equal(doc.gate.exitCode, 0);
  assert.deepEqual(doc.gate.failures, []);
  assert.ok(Array.isArray(doc.limitations) && doc.limitations.length > 0);
  assert.equal(validateBaselineDocument(doc).ok, true);

  const analyzeOk = runCli(['--analyze', evidencePath]);
  assert.equal(analyzeOk.status, 0, analyzeOk.stderr + analyzeOk.stdout);
  assert.equal(JSON.parse(analyzeOk.stdout).ok, true);

  const mutations = [
    ['replay', d => {
      d.scenarios.orderFormUploadSubmit.lostReceipt.autoReplayCount = 1;
      d.scenarios.orderFormUploadSubmit.autoReplayCount = 1;
    }],
    ['coordinate', d => {
      d.negativeProbes.coordinatePromotion.browserBatchDispatches = 1;
      d.summary.coordinatePromotionBlocked = false;
    }],
    ['gate', d => {
      d.gate.ok = false;
      d.gate.exitCode = 1;
      d.gate.failures = ['tampered'];
    }],
    ['missing-scenario', d => {
      delete d.scenarios.controlDriftReverify;
    }],
    ['missing-probe', d => {
      delete d.negativeProbes.coordinatePromotion;
    }],
    ['side-effect-leak', d => {
      d.scenarios.controlDriftReverify.driftFailure.orderCountAfter = 1;
    }],
    ['tamper-cases-shrink', d => {
      d.negativeProbes.tamper.cases = d.negativeProbes.tamper.cases.slice(0, 15);
    }],
    ['tamper-case-forged-id', d => {
      d.negativeProbes.tamper.cases[0].id = 'forged-case';
    }],
    ['tamper-case-not-rejected', d => {
      d.negativeProbes.tamper.cases[0].rejected = false;
    }],
    ['lost-receipt-error-code', d => {
      d.scenarios.orderFormUploadSubmit.lostReceipt.errorCode = 'RECIPE_BATCH_FAILED';
    }],
    ['matrix-attempt-failed', d => { d.fixedReplay.attempts[0].ok = false; }],
    ['matrix-latency-tampered', d => { d.fixedReplay.statistics.p50Ms += 1; }],
    ['matrix-l2-fallback-claimed', d => { d.fixedReplay.l2FallbackCalls = 1; }],
    ['matrix-missing', d => { delete d.fixedReplay; }],
    ['matrix-backend-leak', d => { d.fixedReplay.backendOrders.actual = 31; }],
    ['summary-matrix-p50-mismatch', d => { d.summary.fixedReplayP50Ms += 1; }],
    ['schema-version-stale', d => { d.schemaVersion = 1; }],
    ['schema-version-future', d => { d.schemaVersion = 3; }],
    ['matrix-timing-scope-removed', d => { delete d.fixedReplay.timingScope; }],
    ['matrix-timing-scope-real-chrome', d => { d.fixedReplay.timingScope = 'real Chrome L0 comparable'; }],
    ['matrix-per-recipe-mean-forged', d => { d.fixedReplay.perRecipe[0].meanMs = 999999; }],
    ['matrix-attempt-number-forged', d => { d.fixedReplay.attempts[0].attempt = 999; }],
    ['matrix-attempt-number-swapped', d => { d.fixedReplay.attempts[1].attempt = 1; }],
    ['intent-invalidate-not-disabled', d => { d.negativeProbes.intentContract.invalidate.invalidatedRecipeDisabled = false; }],
    ['drift-fallback-order-names-forged', d => { d.negativeProbes.driftFallback.reconciliation.verified.backendOrderNames = ['FORGED', 'FORGED']; }],
    ['scenario-order-names-forged', d => { d.scenarios.orderFormUploadSubmit.reconciliation.verified.backendOrderNames = ['Alice', 'FORGED']; }],
    ['intent-lost-receipt-laundered', d => {
      d.negativeProbes.intentContract.sideEffect.lostReceipt.ledger.effect = 'not_dispatched';
      d.negativeProbes.intentContract.sideEffect.blockedReplay.errorCode = 'OPERATION_ALREADY_APPLIED';
    }],
    ['tamper-first-failure-collapsed', d => { d.negativeProbes.tamper.cases[1].firstFailure = d.negativeProbes.tamper.cases[0].firstFailure; }],
    ['tamper-distinct-count-forged', d => { d.negativeProbes.tamper.distinctFirstFailureCount = 21; }],
    ['matrix-p95-equals-max-forged', d => { d.fixedReplay.perRecipe[0].p95EqualsMax = !d.fixedReplay.perRecipe[0].p95EqualsMax; }],
    ['intent-param-invalid-accepted', d => { d.negativeProbes.intentContract.params.invalid.rejected = false; }],
    ['reconciliation-backend-mismatch', d => { d.scenarios.orderFormUploadSubmit.reconciliation.verified.backendOrderCount = 3; }],
    ['reconciliation-unknown-laundered', d => {
      d.scenarios.orderFormUploadSubmit.reconciliation.dispatched.operations[1].unknownBeforeReconcile = false;
    }],
    ['drift-fallback-unknown-laundered', d => {
      d.negativeProbes.driftFallback.lostReceipt.ledger.effect = 'not_dispatched';
      d.negativeProbes.driftFallback.lostReceipt.ledger.state = 'not_dispatched';
      d.negativeProbes.driftFallback.lostReceipt.replay.errorCode = 'OPERATION_ALREADY_APPLIED';
    }],
    ['drift-fallback-extra-l2-call', d => { d.negativeProbes.driftFallback.relocate.l2FallbackCalls = 2; }],
    ['drift-fallback-missing', d => { delete d.negativeProbes.driftFallback; }],
    ['intent-unknown-param-accepted', d => { d.negativeProbes.intentContract.params.unknown.rejected = false; }],
    ['intent-boundary-removed', d => { d.negativeProbes.intentContract.boundaries.pop(); }],
    ['intent-outcome-laundered-to-not-dispatched', d => {
      d.negativeProbes.intentContract.expectedOutcome.ledger.effect = 'not_dispatched';
      d.negativeProbes.intentContract.expectedOutcome.ledger.state = 'not_dispatched';
    }],
    ['intent-schema-bump', d => { d.negativeProbes.intentContract.schemaVersion = 2; }],
  ];
  for (const [id, mutate] of mutations) {
    const altered = structuredClone(doc);
    mutate(altered);
    const result = validateBaselineDocument(altered);
    assert.equal(result.ok, false, `tamper ${id} should fail in-process validation`);
    const tamperedPath = path.join(dir, `tampered-${id}.json`);
    await writeFile(tamperedPath, `${JSON.stringify(altered, null, 2)}\n`, 'utf8');
    const analyzeBad = runCli(['--analyze', tamperedPath]);
    assert.notEqual(analyzeBad.status, 0, `analyze ${id} must exit non-zero`);
    assert.equal(JSON.parse(analyzeBad.stdout).ok, false);
  }

  const malformedPath = path.join(dir, 'malformed.json');
  await writeFile(malformedPath, '{"schemaVersion":1,', 'utf8');
  assert.notEqual(runCli(['--analyze', malformedPath]).status, 0);
  assert.notEqual(runCli(['--analyze', path.join(dir, 'does-not-exist.json')]).status, 0);
});

test('validateBaselineDocument rejects attempt-number, non-finite latency and cross-field contradictions', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-business-replay-r3-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const evidencePath = path.join(dir, 'evidence.json');
  const run = runCli(['--out', evidencePath]);
  assert.equal(run.status, 0, `${run.stderr}\n${run.stdout.slice(-2000)}`);
  const doc = JSON.parse(await readFile(evidencePath, 'utf8'));

  const assertRejected = async (id, mutate) => {
    const altered = structuredClone(doc);
    mutate(altered);
    assert.equal(validateBaselineDocument(altered).ok, false, `tamper ${id} must fail validation`);
    const p = path.join(dir, `r3-${id}.json`);
    await writeFile(p, `${JSON.stringify(altered)}\n`, 'utf8');
    const res = runCli(['--analyze', p]);
    assert.notEqual(res.status, 0, `analyze ${id} must exit non-zero`);
  };

  await assertRejected('attempt-string', d => { d.fixedReplay.attempts[0].attempt = '1'; });
  await assertRejected('attempt-array', d => { d.fixedReplay.attempts[0].attempt = [1]; });
  await assertRejected('mean-overflow', d => {
    d.fixedReplay.statistics.meanMs = Infinity;
    d.fixedReplay.attempts[0].elapsedMs = 1e308;
    d.fixedReplay.attempts[1].elapsedMs = 1e308;
  });
  await assertRejected('ledger-effects-comma-string', d => {
    d.negativeProbes.intentContract.sideEffect.ledgerEffectsSeen = 'applied,not_dispatched,unknown';
  });
  await assertRejected('blocked-replay-count', d => {
    d.negativeProbes.intentContract.sideEffect.blockedReplay.orderCountAfter = 99;
  });
  await assertRejected('after-reconcile-count', d => {
    d.negativeProbes.intentContract.sideEffect.afterReconcileReplay.orderCountAfter = 99;
  });
  await assertRejected('reconcile-not-applied', d => {
    d.negativeProbes.intentContract.sideEffect.reconcileConfirm.resolvedLedger.effect = 'not_dispatched';
  });
  await assertRejected('unknown-laundered', d => {
    d.negativeProbes.intentContract.sideEffect.lostReceipt.ledger.state = 'applied';
  });
  await assertRejected('outcome-nonobject-not-dispatched', d => {
    d.negativeProbes.intentContract.params.nonObject.effect = 'applied';
  });
  await assertRejected('unknown-param-with-id', d => {
    d.negativeProbes.intentContract.params.unknown.operationId = 'recipe_replay_000000000000000000000000';
  });
  await assertRejected('assertion-error-code', d => {
    d.negativeProbes.intentContract.expectedOutcome.errorCode = 'RECIPE_BATCH_FAILED';
  });
  await assertRejected('duplicate-intent-operation-id', d => {
    const ops = d.scenarios.controlDriftReverify.reconciliation.dispatched.operations;
    ops[1].operationId = ops[0].operationId;
  });
  await assertRejected('eve-plan-removed', d => {
    d.scenarios.controlDriftReverify.reconciliation.planned.intentParams = [{ name: 'Dave' }];
  });
  await assertRejected('order-zero-dispatches', d => {
    d.scenarios.orderFormUploadSubmit.reconciliation.dispatched.browserBatchDispatches = 0;
  });
  await assertRejected('lost-ledger-missing', d => {
    delete d.scenarios.orderFormUploadSubmit.lostReceipt.ledger;
  });
  await assertRejected('lost-operation-id-mismatch', d => {
    d.scenarios.orderFormUploadSubmit.lostReceipt.operationId = 'recipe_replay_ffffffffffffffffffffffff';
  });
  await assertRejected('tamper-provisional-placeholder', d => {
    d.negativeProbes.tamper.cases[0].firstFailure = 'provisional:delete_control_drift_scenario';
  });
  await assertRejected('tamper-wrong-rule', d => {
    d.negativeProbes.tamper.cases[0].firstFailure = d.negativeProbes.tamper.cases[1].firstFailure;
  });
});

test('R4 cross-field tampering: recomputed dispatch deltas, order totals, interception records, both side-effect readbacks, array bindings and tamper first-failure rules', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-business-replay-r4-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const evidencePath = path.join(dir, 'evidence.json');
  const run = runCli(['--out', evidencePath], { env: { ...process.env, AAP_DATA_DIR: path.join(dir, 'data') } });
  assert.equal(run.status, 0, `${run.stderr}\n${run.stdout.slice(-2000)}`);
  const doc = JSON.parse(await readFile(evidencePath, 'utf8'));

  const assertRejected = async (id, mutate) => {
    const altered = structuredClone(doc);
    mutate(altered);
    const result = validateBaselineDocument(altered);
    assert.equal(result.ok, false, `tamper ${id} must fail validation`);
    const p = path.join(dir, `r4-${id}.json`);
    await writeFile(p, `${JSON.stringify(altered)}\n`, 'utf8');
    const res = runCli(['--analyze', p]);
    assert.equal(res.status, 2, `analyze ${id} must exit 2`);
  };

  await assertRejected('base-missing', d => { delete d.base; });
  await assertRejected('base-invalid', d => { d.base = 'deadbeef'; });
  await assertRejected('commitInfo-base-mismatch', d => { d.commitInfo.base = 'deadbeef'; });

  // P1-G: tampering dispatch counts to 99 must fail even when still > 0.
  await assertRejected('order-batch-99', d => {
    d.scenarios.orderFormUploadSubmit.reconciliation.dispatched.browserBatchDispatches = 99;
  });
  await assertRejected('drift-batch-99', d => {
    d.scenarios.controlDriftReverify.reconciliation.dispatched.browserBatchDispatches = 99;
  });
  await assertRejected('replay-order-after-99', d => {
    d.scenarios.orderFormUploadSubmit.lostReceipt.afterReconcileReplay.orderCountAfter = 99;
  });
  await assertRejected('order-ops-dispatch-sum', d => {
    d.scenarios.orderFormUploadSubmit.reconciliation.dispatched.operations[0].browserBatchDispatches += 1;
  });
  await assertRejected('blocked-records-cleared', d => {
    d.scenarios.orderFormUploadSubmit.reconciliation.dispatched.blockedReplayRecords = [];
    d.scenarios.orderFormUploadSubmit.reconciliation.dispatched.blockedReplayAttempts = 0;
  });
  await assertRejected('blocked-record-label-tampered', d => {
    const recs = d.scenarios.orderFormUploadSubmit.reconciliation.dispatched.blockedReplayRecords;
    if (recs.length > 0) recs[0].label = 'forged-label';
  });
  await assertRejected('side-effect-both-99', d => {
    d.scenarios.orderFormUploadSubmit.lostReceipt.replaySideEffectsAfter = 99;
    d.scenarios.orderFormUploadSubmit.lostReceipt.sideEffectsAfter = 99;
  });
  await assertRejected('intent-side-readback-99', d => {
    d.negativeProbes.intentContract.sideEffect.backendOrderTotal = 99;
    d.negativeProbes.intentContract.sideEffect.blockedReplay.orderCountAfter = 99;
    d.negativeProbes.intentContract.sideEffect.afterReconcileReplay.orderCountAfter = 99;
  });
  await assertRejected('intent-expected-dispatches-99', d => {
    d.negativeProbes.intentContract.expectedOutcome.dispatchesAfter = 99;
    d.negativeProbes.intentContract.expectedOutcome.browserBatchDispatches = 99;
  });

  // P2-I: array element exactness and cross-stage bindings.
  await assertRejected('effects-comma-joined', d => {
    d.negativeProbes.intentContract.sideEffect.ledgerEffectsSeen = 'applied,not_dispatched,unknown';
  });
  await assertRejected('effects-nested-array', d => {
    d.negativeProbes.intentContract.sideEffect.ledgerEffectsSeen = [['applied', 'not_dispatched', 'unknown']];
  });
  await assertRejected('unknown-marker-moved', d => {
    const ops = d.scenarios.orderFormUploadSubmit.reconciliation.dispatched.operations;
    ops[0].unknownBeforeReconcile = true;
    ops[1].unknownBeforeReconcile = false;
  });
  await assertRejected('eve-operation-id-swapped', d => {
    const ops = d.scenarios.controlDriftReverify.reconciliation.dispatched.operations;
    ops[1].operationId = 'recipe_replay_111111111111111111111111';
  });
  await assertRejected('drift-ambiguous-operation-id-swapped', d => {
    d.scenarios.controlDriftReverify.ambiguous.operationId = 'recipe_replay_222222222222222222222222';
  });
  await assertRejected('drift-fallback-lost-receipt-id-unbound', d => {
    d.negativeProbes.driftFallback.lostReceipt.operationId = 'recipe_replay_222222222222222222222222';
  });
  await assertRejected('matrix-operation-id-reused', d => {
    const withId = d.fixedReplay.attempts.filter(item => typeof item.operationId === 'string');
    if (withId.length >= 2) withId[1].operationId = withId[0].operationId;
  });
  await assertRejected('recipe-versions-empty', d => {
    d.fixedReplay.recipeVersions = {};
  });
  await assertRejected('recipe-version-wrong', d => {
    const keys = Object.keys(d.fixedReplay.recipeVersions);
    d.fixedReplay.recipeVersions[keys[0]] = d.fixedReplay.recipeVersions[keys[0]] + 1;
  });

  // P2-J: driftFailuresBeforeApply must exclude Eve ambiguity; upload fileCount real; retry counter real.
  await assertRejected('drift-failures-include-eve', d => {
    d.scenarios.controlDriftReverify.reconciliation.dispatched.driftFailuresBeforeApply += 1;
  });
  await assertRejected('upload-filecount-forged', d => {
    if (d.scenarios.orderFormUploadSubmit.upload) d.scenarios.orderFormUploadSubmit.upload.fileCount = 99;
  });
  await assertRejected('drift-ops-dispatch-sum', d => {
    const ops = d.scenarios.controlDriftReverify.reconciliation.dispatched.operations;
    ops[0].browserBatchDispatches += 1;
  });
  await assertRejected('drift-ops-driftfailure-sum', d => {
    const ops = d.scenarios.controlDriftReverify.reconciliation.dispatched.operations;
    ops[0].driftFailures = 2;
  });
  await assertRejected('matrix-batch-dispatch-sum', d => {
    d.fixedReplay.attempts[0].browserBatchDispatches = 99;
  });

  // P2-L: tamper 17 cleanup_residue mutates residue only and first failure is exactly the residue rule.
  const residueCase = doc.negativeProbes.tamper.cases.find(item => item.id === 'cleanup_residue');
  assert.ok(residueCase, 'cleanup_residue case must exist');
  assert.match(residueCase.firstFailure, /cleanup\.residue must be empty/);
  await assertRejected('tamper-failures-count-forged', d => {
    const c = d.negativeProbes.tamper.cases.find(item => item.id === 'cleanup_residue');
    c.failures += 1;
  });
  await assertRejected('tamper-first-failure-prepended', d => {
    const c = d.negativeProbes.tamper.cases.find(item => item.id === 'cleanup_residue');
    c.firstFailure = `INJECTED: ${c.firstFailure}`;
  });
  await assertRejected('tamper-first-failure-wrong-rule', d => {
    const c = d.negativeProbes.tamper.cases.find(item => item.id === 'cleanup_residue');
    c.firstFailure = 'cleanup.ok must be true';
  });

  // P2-K: loopback GET rejects an unsubmitted operationId.
  assert.equal(doc.scenarios.orderFormUploadSubmit.reconciliation.verified.unsubmittedReadback.state, 'not_found');
  assert.equal(doc.scenarios.orderFormUploadSubmit.reconciliation.verified.unsubmittedReadback.applied, false);
});
