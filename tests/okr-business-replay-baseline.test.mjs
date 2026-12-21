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
  for (const candidate of [null, undefined, 42, 'text', [], {}, { schemaVersion: 1 }]) {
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
  assert.equal(doc.schemaVersion, 1);
  assert.equal(doc.taskId, BASELINE_TASK_ID);
  assert.match(doc.commit, /^[0-9a-f]{40}$/);
  assert.equal(doc.commitInfo.sha, doc.commit);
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
