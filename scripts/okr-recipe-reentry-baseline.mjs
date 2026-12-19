#!/usr/bin/env node
/**
 * AAP-OKR-RECIPE-01 offline baseline.
 *
 * Runs the related offline test files and deterministic invariant cases against
 * the real state kernel (temporary SQLite database outside the repository),
 * the real Hub recipe fast path with an in-process downstream recorder, and
 * the real cross-process lease implementation. No browser, desktop helper,
 * external model, or remote network request is used.
 */
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compileRecipeArtifactFromTraceEvents,
  evaluatePolicyGate,
  evaluateRecipeAssertions,
  normalizeGrantScope,
  openStateKernel,
  RECIPE_CIRCUIT_BREAKER_THRESHOLD,
  computeActionFingerprint,
  renderRecipeSteps,
} from '../mcp/shared/state-kernel.mjs';
import { acquireCrossProcessLease, reclaimStaleLock, sweepStaleLeases } from '../mcp/shared/cross-process-lease.mjs';
import { createAapHub } from '../mcp/hub.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const EXISTING_TEST_FILES = [
  'mcp/shared/shared.test.mjs',
  'mcp/shared/exoskeleton.test.mjs',
  'mcp/browser_task/browser-task-recovery.test.mjs',
  'mcp/browser_task/snapshot-race-recovery.test.mjs',
  'mcp/browser_task/browser-task-guard.test.mjs',
  'mcp/browser_task/dispatch-state.test.mjs',
  'mcp/browser_task/browser-batch.test.mjs',
  'mcp/browser_task/timeout-effect-judgement.test.mjs',
  'mcp/browser_task/control.test.mjs',
  'mcp/browser_task/browser-task-status-retry.test.mjs',
  'mcp/browser_task/browser-task-error-fidelity.test.mjs',
  'mcp/browser_task/deadline-error-fidelity.test.mjs',
  'mcp/browser_task/browser-audit-fixes.test.mjs',
  'mcp/shared/decision-router.test.mjs',
  'mcp/shared/input-router.test.mjs',
  'mcp/shared/trace-engine.test.mjs',
];

function roundMs(value) {
  return Math.round(value * 100) / 100;
}

function parseTapSummary(output) {
  const summary = {};
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = /^#\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    summary[match[1]] = match[1] === 'duration_ms' ? Number(match[2]) : Number.parseInt(match[2], 10);
  }
  return summary;
}

function classifyTapResult(tap, exitCode) {
  const failedCount = Number.isFinite(tap.fail) ? tap.fail : 0;
  const skipped = Number.isFinite(tap.skipped) ? tap.skipped : 0;
  const todo = Number.isFinite(tap.todo) ? tap.todo : 0;
  const cancelled = Number.isFinite(tap.cancelled) ? tap.cancelled : 0;
  const escaped = skipped + todo + cancelled;
  const failed = exitCode !== 0 || failedCount > 0 || escaped > 0;
  return { failed, escaped, skipped, todo, cancelled };
}

function summarizeTestResults(testResults) {
  const sum = field => testResults.reduce((total, item) => total + (Number.isFinite(item[field]) ? item[field] : 0), 0);
  const failedTests = sum('failed');
  const skippedTests = sum('skipped');
  const todoTests = sum('todo');
  const cancelledTests = sum('cancelled');
  const escapedTests = skippedTests + todoTests + cancelledTests;
  return {
    tests: sum('tests'),
    passedTests: sum('passed'),
    failedTests,
    skippedTests,
    todoTests,
    cancelledTests,
    escapedTests,
    totalFailedTests: failedTests + escapedTests,
    failedFiles: testResults.filter(item => !item.ok).length,
  };
}

function selfTestTestSummaryPolicy() {
  const tap = parseTapSummary([
    '# tests 3',
    '# pass 1',
    '# fail 0',
    '# skipped 1',
    '# todo 1',
    '# cancelled 1',
    '# duration_ms 1.5',
  ].join('\n'));
  assert(tap.tests === 3 && tap.pass === 1 && tap.skipped === 1 && tap.todo === 1 && tap.cancelled === 1,
    'TAP summary parsing lost skipped/todo/cancelled counts');
  const escaped = classifyTapResult(tap, 0);
  assert(escaped.failed === true && escaped.escaped === 3,
    'skipped/todo/cancelled must fail the file and count as escaped');
  const summary = summarizeTestResults([
    { ok: false, tests: 3, passed: 1, failed: 0, skipped: 1, todo: 1, cancelled: 1 },
  ]);
  assert(summary.escapedTests === 3 && summary.totalFailedTests === 3 && summary.failedFiles === 1,
    'escaped tests must be added to totalFailedTests and failedFiles');
  const cleanTap = parseTapSummary('# tests 1\n# pass 1\n# fail 0\n# skipped 0\n# todo 0\n# cancelled 0\n');
  const clean = classifyTapResult(cleanTap, 0);
  assert(clean.failed === false && clean.escaped === 0,
    'clean TAP summary must remain passing');
  return {
    ok: true,
    checks: 4,
    note: 'Offline pure-function self-test: skipped/todo/cancelled are counted as escaped, added to totalFailedTests, and force the baseline to fail.',
  };
}

function runOfflineTests() {
  const major = Number.parseInt(process.versions.node.split('.')[0], 10) || 0;
  const results = [];
  for (const relativeFile of EXISTING_TEST_FILES) {
    const args = ['--test'];
    if (major >= 24) args.push('--test-isolation=none');
    args.push('--test-reporter=tap', relativeFile);
    const startedAt = performance.now();
    const proc = spawnSync(process.execPath, args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
      maxBuffer: 32 * 1024 * 1024,
    });
    const durationMs = roundMs(performance.now() - startedAt);
    const combined = `${proc.stdout || ''}\n${proc.stderr || ''}`;
    const tap = parseTapSummary(combined);
    const exitCode = proc.error ? 1 : (proc.status ?? 1);
    const classification = classifyTapResult(tap, exitCode);
    const failed = classification.failed;
    results.push({
      file: relativeFile,
      command: `node ${args.join(' ')}`,
      exitCode,
      ok: !failed,
      durationMs,
      tests: tap.tests ?? null,
      passed: tap.pass ?? null,
      failed: tap.fail ?? null,
      skipped: tap.skipped ?? null,
      todo: tap.todo ?? null,
      cancelled: tap.cancelled ?? null,
      escaped: classification.escaped,
      reportedDurationMs: Number.isFinite(tap.duration_ms) ? tap.duration_ms : null,
      ...(proc.error ? { spawnError: String(proc.error.message || proc.error) } : {}),
      ...(failed ? { outputTail: combined.trim().split(/\r?\n/).slice(-30) } : {}),
    });
  }
  return results;
}

class CaseRecorder {
  constructor() {
    this.cases = [];
  }

  async add(id, command, fn) {
    const startedAt = performance.now();
    try {
      const details = await fn();
      this.cases.push({
        id,
        command,
        passed: true,
        durationMs: roundMs(performance.now() - startedAt),
        ...(details && typeof details === 'object' ? { details } : { details: details ?? null }),
      });
    } catch (error) {
      this.cases.push({
        id,
        command,
        passed: false,
        durationMs: roundMs(performance.now() - startedAt),
        error: String(error?.message || error),
        ...(error?.code ? { errorCode: String(error.code) } : {}),
      });
    }
  }

  invariant(invariant, description, command, cases) {
    const failedCases = cases.filter(item => !item.passed);
    const passed = cases.length - failedCases.length;
    return {
      invariant,
      description,
      command,
      caseCount: cases.length,
      passed,
      failed: failedCases.length,
      passRate: cases.length > 0 ? roundMs((passed / cases.length) * 100) : 0,
      cases,
    };
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function expectCode(fn, expectedPrefix, label) {
  try {
    const value = fn();
    const actual = value?.code || value?.error?.code || '(no code)';
    assert(actual === expectedPrefix || String(actual).startsWith(`${expectedPrefix}:`),
      `${label}: expected ${expectedPrefix}, got ${actual}`);
    return { code: actual };
  } catch (error) {
    if (error?.code && (error.code === expectedPrefix || String(error.code).startsWith(`${expectedPrefix}:`))) {
      return { code: error.code };
    }
    throw error;
  }
}

async function collectRecipeCases(recorder, kernel) {
  const command = 'node scripts/okr-recipe-reentry-baseline.mjs';
  const browserTrace = [
    { event: 'page_navigated', url: 'https://orders.example.test/orders' },
    { event: 'batch_step', ok: true, stepSpec: { op: 'fill', selector: '#search', value: 'needle' } },
    { event: 'batch_step', ok: true, stepSpec: { op: 'click' } },
    { event: 'batch_step', ok: true, stepSpec: { op: 'read', selector: '#status', readText: 'PAID' } },
    { event: 'batch_step', ok: true, stepSpec: { op: 'click', selector: '#save', target: { role: 'button', name: 'Save' } } },
    { event: 'batch_step', ok: true, stepSpec: { op: 'unsupported_magic', selector: '#never' } },
  ];
  const browserArtifact = compileRecipeArtifactFromTraceEvents(browserTrace, { domain: 'browser' });
  const browserAgain = compileRecipeArtifactFromTraceEvents(browserTrace, { domain: 'browser' });
  const noLocator = compileRecipeArtifactFromTraceEvents([
    { event: 'page_navigated', url: 'https://orders.example.test/orders' },
    { event: 'batch_step', ok: true, stepSpec: { op: 'click' } },
    { event: 'batch_step', ok: true, stepSpec: { op: 'fill' } },
  ], { domain: 'browser' });
  const pointerBad = compileRecipeArtifactFromTraceEvents([
    { event: 'batch_step', ok: true, stepSpec: { op: 'pointer_click', x: 'nope', y: 20 } },
    { event: 'batch_step', ok: true, stepSpec: { op: 'pointer_drag', fromX: 1, fromY: 2, toX: 'bad', toY: 4 } },
  ], { domain: 'browser' });
  const desktopRaw = compileRecipeArtifactFromTraceEvents([
    { event: 'action', action: 'click', x: 20, y: 30, appName: 'Notepad', ok: true },
    { event: 'action', action: 'click', appName: 'Notepad', ok: true },
    { event: 'action', action: 'drag_path', points: [{ x: 1, y: 1 }], appName: 'Notepad', ok: true },
  ], { domain: 'desktop' });
  const desktopNormalized = compileRecipeArtifactFromTraceEvents([
    { event: 'batch_step', action: 'click', x: 250, y: 200, windowBounds: { x: 100, y: 100, width: 400, height: 400 }, ok: true },
    { event: 'batch_step', action: 'type_text', appName: 'Notepad', ok: true },
  ], { domain: 'desktop' });

  await recorder.add('recipe.browser.bare_coordinate_or_locator_missing_rejected', command, () => {
    assert(noLocator.steps.length === 0, `expected no replayable steps, got ${JSON.stringify(noLocator.steps)}`);
    assert(noLocator.warnings.some(w => /No replayable|locator/i.test(w)), 'missing locator warning absent');
    assert(!browserArtifact.steps.some(s => s.op === 'click' && !s.selector && !s.target), 'bare browser click leaked into recipe');
    return { steps: noLocator.steps.length, warnings: noLocator.warnings };
  });

  await recorder.add('recipe.browser.nonreplayable_action_filtered', command, () => {
    assert(!browserArtifact.steps.some(s => s.op === 'unsupported_magic'), 'unsupported browser action leaked');
    assert(browserArtifact.steps.some(s => s.op === 'fill' && String(s.value).includes('{{')), 'fill was not parameterized');
    assert(browserArtifact.steps.some(s => s.op === 'read' && s.selector === '#status'), 'read selector missing');
    assert(browserArtifact.steps.some(s => s.op === 'click' && s.selector === '#save'), 'click selector missing');
    return { steps: browserArtifact.steps, requiredParams: browserArtifact.requiredParams, warnings: browserArtifact.warnings };
  });

  await recorder.add('recipe.browser.pointer_requires_finite_coordinates', command, () => {
    assert(pointerBad.steps.length === 0, `non-finite pointer steps leaked: ${JSON.stringify(pointerBad.steps)}`);
    return { steps: pointerBad.steps.length, warnings: pointerBad.warnings };
  });

  await recorder.add('recipe.desktop.raw_coordinate_warning_and_normalization', command, () => {
    assert(desktopRaw.steps.length === 1, `expected 1 desktop step, got ${desktopRaw.steps.length}`);
    assert(desktopRaw.steps[0].x === 20 && desktopRaw.steps[0].coordinateSpace === undefined, 'raw coords were silently rewritten');
    assert(desktopRaw.warnings.some(w => /raw screen coordinates/i.test(w)), 'raw coordinate warning missing');
    assert(desktopRaw.warnings.some(w => /Skipped desktop action/i.test(w)), 'unsupported desktop action warning missing');
    assert(desktopNormalized.steps[0].coordinateSpace === 'normalized'
      && desktopNormalized.steps[0].x === 375
      && desktopNormalized.steps[0].y === 250,
      `desktop normalization wrong: ${JSON.stringify(desktopNormalized.steps[0])}`);
    assert(desktopNormalized.steps.some(s => s.action === 'type_text' && s.text === '{{text}}'), 'type_text was not parameterized');
    return { rawSteps: desktopRaw.steps, normalizedSteps: desktopNormalized.steps, warnings: [...desktopRaw.warnings, ...desktopNormalized.warnings] };
  });

  await recorder.add('recipe.compiler.deterministic', command, () => {
    assert(JSON.stringify(browserArtifact) === JSON.stringify(browserAgain), 'recompiling the same trace was not deterministic');
    return { skeletonHash: browserArtifact.skeletonHash, stepCount: browserArtifact.steps.length, assertionCount: browserArtifact.assertions.length };
  });

  await recorder.add('recipe.params.missing_and_prototype_keys_rejected', command, () => {
    expectCode(() => renderRecipeSteps([{ op: 'fill', selector: '#q', value: '{{orderId}}' }], {}), 'RECIPE_PARAM_MISSING', 'missing param');
    expectCode(() => renderRecipeSteps([{ op: 'fill', selector: '#q', value: '{{toString}}' }], {}), 'RECIPE_PARAM_MISSING', 'prototype key');
    const rendered = renderRecipeSteps(browserArtifact.steps, { search: 'ORD-42' });
    assert(rendered.some(s => s.op === 'fill' && s.value === 'ORD-42'), 'rendered fill missing');
    return { renderedSteps: rendered.length, renderedFill: rendered.find(s => s.op === 'fill') };
  });

  await recorder.add('recipe.assertions.pure_pass_fail', command, () => {
    const assertionSteps = browserArtifact.steps.map(step => (
      step.op === 'read' ? { op: step.op, text: 'PAID' } : { op: step.op }
    ));
    const ok = evaluateRecipeAssertions(browserArtifact.assertions, {
      url: 'https://orders.example.test/orders',
      completedSteps: browserArtifact.steps.length,
      steps: assertionSteps,
    });
    assert(ok.ok === true, `expected assertions to pass: ${JSON.stringify(ok)}`);
    const failed = evaluateRecipeAssertions([{ type: 'url_prefix', value: 'https://orders.example.test/other' }], {
      url: 'https://orders.example.test/orders',
    });
    assert(failed.ok === false && failed.failed.length === 1, 'expected assertion failure to be preserved');
    return { passCount: ok.passedCount, failCount: failed.failed.length };
  });

  await recorder.add('ledger.real_sqlite_health_and_table_cap', command, () => {
    assert(kernel.dbPath && !kernel.dbPath.startsWith(REPO_ROOT), `temporary DB must be outside repo: ${kernel.dbPath}`);
    const health = kernel.inspectHealth();
    assert(health.ok === true && health.tableCount <= health.maxTables, `unhealthy kernel: ${JSON.stringify(health)}`);
    return { healthy: health.ok, tableCount: health.tableCount, maxTables: health.maxTables, tables: health.tables };
  });

  return recorder.cases;
}

async function collectReplayCases(recorder, tempRoot) {
  const command = 'node scripts/okr-recipe-reentry-baseline.mjs';
  const replayDir = path.join(tempRoot, 'replay');
  const env = { ...process.env, AAP_DATA_DIR: replayDir };
  const kernel = openStateKernel({ dbPath: path.join(replayDir, 'state', 'aap.db'), env });

  const traceEvents = [
    { event: 'page_navigated', url: 'https://orders.example.test/orders' },
    { event: 'batch_step', ok: true, stepSpec: { op: 'fill', selector: '#search', value: 'ORD-42' } },
    { event: 'batch_step', ok: true, stepSpec: { op: 'read', selector: '#status' } },
  ];
  const artifact = compileRecipeArtifactFromTraceEvents(traceEvents, { domain: 'browser' });
  kernel.saveRecipe({
    name: 'order-status-lookup',
    domain: 'browser',
    description: 'Order status lookup',
    steps: artifact.steps,
    assertions: artifact.assertions,
    origin: artifact.origin,
  });
  const calls = [];
  let batchMode = 'ok';
  const hub = createAapHub({
    kernel,
    env,
    probeGateway: async () => ({ available: false, gatewayUrl: 'http://127.0.0.1:19999/v1/messages' }),
    callDownstream: async (domain, toolName, args) => {
      calls.push({ domain, toolName, args });
      if (toolName === 'browser_batch') {
        if (batchMode === 'ok') {
          const payload = {
            ok: true,
            finalUrl: 'https://orders.example.test/orders',
            completedSteps: args.steps.length,
            steps: args.steps.map(step => ({ op: step.op, ok: true, text: step.op === 'read' ? 'PAID' : '' })),
          };
          return { structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
        }
        if (batchMode === 'drift') {
          const payload = {
            ok: false,
            effect: 'not_dispatched',
            failedStep: 0,
            error: { code: 'BATCH_TARGET_MISSING', message: 'Selector #search missing' },
          };
          return { isError: true, structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
        }
        if (batchMode === 'uncertain') {
          const payload = {
            ok: false,
            dispatchUncertain: true,
            effect: 'unknown',
            error: { code: 'RECONCILIATION_REQUIRED', message: 'Write may have reached site', effect: 'unknown' },
          };
          return { isError: true, structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
        }
      }
      if (toolName === 'browser_task') {
        const payload = { ok: true, completed: true, answer: 'L2 fallback' };
        return { structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
      }
      return { structuredContent: {}, content: [{ type: 'text', text: '{}' }] };
    },
  });

  try {
    await recorder.add('replay.zero_model_fast_path_fixed_trace', command, async () => {
      calls.length = 0;
      batchMode = 'ok';
      const response = await hub.callTool('browser_task', {
        goal: 'Look up order status',
        startUrl: 'https://orders.example.test/orders',
        advanced: { recipe: 'order-status-lookup', recipeParams: { search: 'ORD-42' }, fallbackToL2: false },
      });
      const sc = response.structuredContent;
      assert(sc?.executionPath === 'recipe_fast_path', `unexpected path: ${JSON.stringify(sc)}`);
      assert(calls.length === 1 && calls[0].toolName === 'browser_batch', `expected one browser_batch call, got ${JSON.stringify(calls.map(c => c.toolName))}`);
      assert(!calls.some(call => call.toolName === 'browser_task'), 'L2 browser_task was called during deterministic replay');
      assert(calls[0].args.steps.some(step => step.op === 'fill' && step.value === 'ORD-42'), 'params were not rendered into replay steps');
      return {
        executionPath: sc.executionPath,
        downstreamTools: calls.map(call => call.toolName),
        modelRequests: 0,
        renderedStepCount: calls[0].args.steps.length,
        recipeSuccessCount: kernel.getRecipe('order-status-lookup')?.successCount,
      };
    });

    await recorder.add('replay.uncertain_write_blocks_l2_fallback', command, async () => {
      calls.length = 0;
      batchMode = 'uncertain';
      const response = await hub.callTool('browser_task', {
        goal: 'Look up order status',
        startUrl: 'https://orders.example.test/orders',
        advanced: { recipe: 'order-status-lookup', recipeParams: { search: 'ORD-43' }, fallbackToL2: true },
      });
      const sc = response.structuredContent;
      assert(response.isError === true, 'uncertain write must return an error');
      assert(sc?.error?.code === 'RECONCILIATION_REQUIRED', `unexpected code: ${JSON.stringify(sc)}`);
      assert(calls.length === 1 && calls[0].toolName === 'browser_batch', `L2 fallback happened: ${JSON.stringify(calls.map(c => c.toolName))}`);
      assert(!calls.some(call => call.toolName === 'browser_task'), 'browser_task was called after uncertain write');
      return {
        errorCode: sc.error.code,
        downstreamTools: calls.map(call => call.toolName),
        modelRequests: 0,
        l2FallbackCalls: 0,
      };
    });

    await recorder.add('replay.drift_without_side_effect_allows_l2_only_with_non_protected_call', command, async () => {
      calls.length = 0;
      batchMode = 'drift';
      const response = await hub.callTool('browser_task', {
        goal: 'Look up order status',
        startUrl: 'https://orders.example.test/orders',
        advanced: { recipe: 'order-status-lookup', recipeParams: { search: 'ORD-44' }, fallbackToL2: true },
      });
      const sc = response.structuredContent;
      assert(sc?.executionPath === 'l2_after_recipe_fallback', `expected explicit fallback path: ${JSON.stringify(sc)}`);
      assert(calls.length === 2 && calls[0].toolName === 'browser_batch' && calls[1].toolName === 'browser_task',
        `unexpected fallback calls: ${JSON.stringify(calls.map(c => c.toolName))}`);
      return { executionPath: sc.executionPath, downstreamTools: calls.map(call => call.toolName), reason: sc.recipeFallback?.reason };
    });
  } finally {
    await hub.close();
    kernel.close();
  }
  return recorder.cases;
}

async function collectLedgerAndApprovalCases(recorder, tempRoot) {
  const command = 'node scripts/okr-recipe-reentry-baseline.mjs';
  const dir = path.join(tempRoot, 'kernel');
  const kernel = openStateKernel({ dbPath: path.join(dir, 'state', 'aap.db'), env: { ...process.env, AAP_DATA_DIR: dir } });
  try {
    await recorder.add('ledger.unknown_write_blocks_replay_until_reconciled', command, () => {
      const reservation = kernel.reserveOperation({
        operationId: 'op-unknown-1',
        domain: 'browser',
        target: 'https://example.test/checkout',
        bindingHash: 'binding-a',
        traceId: 'trace-unique-a',
      });
      assert(reservation.ok === true, 'first reservation failed');
      kernel.transitionOperation('op-unknown-1', { state: 'dispatching', effect: 'unknown', traceId: 'trace-unique-a' });
      const replay = kernel.reserveOperation({ operationId: 'op-unknown-1', domain: 'browser', bindingHash: 'binding-a' });
      assert(replay.ok === false && replay.code === 'RECONCILIATION_REQUIRED', `unresolved write was replayed: ${JSON.stringify(replay)}`);
      const status = kernel.reserveOperation({
        operationId: 'op-unknown-1', domain: 'browser', bindingHash: 'binding-a',
      });
      assert(status.code === 'RECONCILIATION_REQUIRED', 'second retry must remain blocked');
      return { firstReserve: reservation.operation.effect, replayCode: replay.code, reentryCount: 0 };
    });

    await recorder.add('ledger.applied_is_terminal_for_same_id', command, () => {
      assert(kernel.reserveOperation({ operationId: 'op-applied-1', domain: 'browser', bindingHash: 'bind-applied', traceId: 'trace-applied' }).ok, 'reserve failed');
      kernel.transitionOperation('op-applied-1', { state: 'applied', effect: 'applied', traceId: 'trace-applied' });
      const replay = kernel.reserveOperation({ operationId: 'op-applied-1', domain: 'browser', bindingHash: 'bind-applied' });
      assert(replay.ok === false && replay.code === 'OPERATION_ALREADY_APPLIED', `applied op replay not blocked: ${JSON.stringify(replay)}`);
      return { replayCode: replay.code, operationState: replay.operation.state, effect: replay.operation.effect };
    });

    await recorder.add('ledger.binding_mismatch_is_rejected', command, () => {
      kernel.reserveOperation({ operationId: 'op-bind-1', domain: 'browser', bindingHash: 'bind-one', traceId: 'trace-bind' });
      const mismatch = kernel.reserveOperation({ operationId: 'op-bind-1', domain: 'browser', bindingHash: 'bind-two' });
      assert(mismatch.ok === false && mismatch.code === 'OPERATION_BINDING_MISMATCH', `binding mismatch not rejected: ${JSON.stringify(mismatch)}`);
      return { errorCode: mismatch.code, originalBinding: mismatch.operation.bindingHash };
    });

    await recorder.add('ledger.negative_proof_allows_reentry_but_only_once_per_dispatch', command, () => {
      kernel.reserveOperation({ operationId: 'op-negative-1', domain: 'desktop', bindingHash: 'bind-neg', traceId: 'trace-neg' });
      kernel.transitionOperation('op-negative-1', { state: 'not_applied', effect: 'not_dispatched', traceId: 'trace-neg' });
      const reentry = kernel.reserveOperation({ operationId: 'op-negative-1', domain: 'desktop', bindingHash: 'bind-neg' });
      assert(reentry.ok === true && reentry.operation.state === 'reserved', `negative proof did not allow reservation: ${JSON.stringify(reentry)}`);
      kernel.transitionOperation('op-negative-1', { state: 'dispatching', effect: 'not_dispatched' });
      const blockedAgain = kernel.reserveOperation({ operationId: 'op-negative-1', domain: 'desktop', bindingHash: 'bind-neg' });
      assert(blockedAgain.ok === false && blockedAgain.code === 'RECONCILIATION_REQUIRED', 'second in-flight dispatch was not blocked');
      return { reentryAccepted: reentry.ok, secondDispatchCode: blockedAgain.code };
    });

    await recorder.add('ledger.trace_lookup_is_unique_or_explicitly_ambiguous', command, () => {
      kernel.upsertOperation({ operationId: 'trace-unique-op', domain: 'browser', state: 'applied', effect: 'applied', traceId: 'trace-unique-only' });
      const unique = kernel.operationsForTrace('trace-unique-only');
      assert(unique.length === 1 && unique[0].operationId === 'trace-unique-op', 'unique trace lookup failed');
      kernel.upsertOperation({ operationId: 'trace-ambig-a', domain: 'browser', state: 'applied', effect: 'applied', traceId: 'trace-ambiguous' });
      kernel.upsertOperation({ operationId: 'trace-ambig-b', domain: 'browser', state: 'reserved', effect: 'not_dispatched', traceId: 'trace-ambiguous' });
      const ambiguous = kernel.operationsForTrace('trace-ambiguous');
      assert(ambiguous.length === 2, `ambiguity must return two candidates, got ${ambiguous.length}`);
      return { uniqueCount: unique.length, ambiguousCount: ambiguous.length };
    });

    await recorder.add('ledger.reconcile_three_state_uniqueness_and_hub_gate', command, async () => {
      const hubDir = path.join(dir, 'hub-reconcile');
      const hubEnv = { ...process.env, AAP_DATA_DIR: hubDir };
      const hubKernel = openStateKernel({ dbPath: path.join(hubDir, 'state', 'aap.db'), env: hubEnv });
      const cases = [
        { operationId: 'op-reconcile-applied', traceId: 'trace-reconcile-applied' },
        { operationId: 'op-reconcile-not-dispatched', traceId: 'trace-reconcile-not-dispatched' },
        { operationId: 'op-reconcile-unknown', traceId: 'trace-reconcile-unknown' },
        { operationId: 'op-reconcile-not-applied', traceId: 'trace-reconcile-not-applied' },
      ];
      for (const item of cases) {
        hubKernel.reserveOperation({
          operationId: item.operationId,
          domain: 'browser',
          target: 'https://orders.example.test/checkout',
          bindingHash: `bind-${item.operationId}`,
          traceId: item.traceId,
        });
        hubKernel.transitionOperation(item.operationId, {
          state: 'dispatching',
          effect: 'unknown',
          traceId: item.traceId,
        });
      }
      let hub;
      try {
        hub = createAapHub({
          kernel: hubKernel,
          env: hubEnv,
          probeGateway: async () => ({ available: false, gatewayUrl: 'http://127.0.0.1:19999/v1/messages' }),
          callDownstream: async () => ({ structuredContent: {}, content: [{ type: 'text', text: '{}' }] }),
        });
        const statusUnknown = await hub.callTool('aap_resume', { op: 'status', operationId: 'op-reconcile-unknown' });
        assert(statusUnknown.structuredContent?.operation?.effect === 'unknown', 'unknown state was not visible through aap_resume');
        const applied = await hub.callTool('aap_resume', { op: 'reconcile_confirm', operationId: 'op-reconcile-applied', confirmedEffect: 'applied' });
        assert(applied.structuredContent?.ok === true && applied.structuredContent.operation.state === 'applied', 'applied reconciliation failed');
        const notDispatched = await hub.callTool('aap_resume', { op: 'reconcile_confirm', operationId: 'op-reconcile-not-dispatched', confirmedEffect: 'not_dispatched' });
        assert(notDispatched.structuredContent?.ok === true && notDispatched.structuredContent.operation.state === 'not_dispatched', 'not_dispatched reconciliation failed');
        const invalid = await hub.callTool('aap_resume', { op: 'reconcile_confirm', operationId: 'op-reconcile-unknown', confirmedEffect: 'unknown' });
        assert(invalid.structuredContent?.error?.code === 'INVALID_ARGS', 'unknown is not a valid reconcile_confirm target');
        const stillUnknown = await hub.callTool('aap_resume', { op: 'status', operationId: 'op-reconcile-unknown' });
        assert(stillUnknown.structuredContent?.operation?.effect === 'unknown', 'invalid reconciliation changed unknown state');
        const uniqueApplied = hubKernel.operationsForTrace('trace-reconcile-applied');
        const uniqueNotDispatched = hubKernel.operationsForTrace('trace-reconcile-not-dispatched');
        const uniqueUnknown = hubKernel.operationsForTrace('trace-reconcile-unknown');
        const notApplied = hubKernel.upsertOperation({
          operationId: 'op-reconcile-not-applied', domain: 'browser', state: 'not_applied', effect: 'not_dispatched', traceId: 'trace-reconcile-not-applied',
        });
        const uniqueNotApplied = hubKernel.operationsForTrace('trace-reconcile-not-applied');
        const notAppliedReentry = hubKernel.reserveOperation({
          operationId: 'op-reconcile-not-applied', domain: 'browser', bindingHash: 'bind-op-reconcile-not-applied',
        });
        assert(uniqueApplied.length === 1 && uniqueApplied[0].operationId === 'op-reconcile-applied', 'applied trace lookup is not unique');
        assert(uniqueNotDispatched.length === 1 && uniqueNotDispatched[0].operationId === 'op-reconcile-not-dispatched', 'not_dispatched trace lookup is not unique');
        assert(uniqueUnknown.length === 1 && uniqueUnknown[0].operationId === 'op-reconcile-unknown', 'unknown trace lookup is not unique');
        assert(uniqueNotApplied.length === 1 && uniqueNotApplied[0].state === 'not_applied', 'not_applied trace lookup is not unique');
        assert(notApplied.effect === 'not_dispatched' && notAppliedReentry.ok === true, 'not_applied did not allow one fresh reservation');
        hubKernel.reserveOperation({ operationId: 'op-reconcile-strict', domain: 'browser', traceId: 'trace-reconcile-strict' });
        hubKernel.setApprovalPolicyMode('strict');
        const strictBlocked = await hub.callTool('aap_resume', { op: 'reconcile_confirm', operationId: 'op-reconcile-strict', confirmedEffect: 'applied' });
        assert(strictBlocked.structuredContent?.error?.code === 'HUMAN_CHANNEL_REQUIRED', 'strict mode allowed agent reconciliation');
        hubKernel.setApprovalPolicyMode('standard');
        const strictAfter = await hub.callTool('aap_resume', { op: 'status', operationId: 'op-reconcile-strict' });
        assert(strictAfter.structuredContent?.operation?.state === 'reserved', 'strict-blocked reconciliation mutated ledger');
        return {
          states: {
            applied: applied.structuredContent.operation.state,
            notDispatched: notDispatched.structuredContent.operation.state,
            unknown: statusUnknown.structuredContent.operation.state,
            notApplied: notApplied.state,
          },
          invalidConfirmedEffectCode: invalid.structuredContent.error.code,
          strictCode: strictBlocked.structuredContent.error.code,
          uniqueTraceCounts: {
            applied: uniqueApplied.length,
            notDispatched: uniqueNotDispatched.length,
            unknown: uniqueUnknown.length,
            notApplied: uniqueNotApplied.length,
          },
          notAppliedReentry: notAppliedReentry.ok,
        };
      } finally {
        if (hub) await hub.close();
        else hubKernel.close();
      }
    });

    await recorder.add('ledger.sweep_stale_ledger_protects_explicit_and_unknown', command, () => {
      const now = Date.now();
      kernel.upsertOperation({
        operationId: 'browser_implicit:stale-expired', domain: 'browser', state: 'dispatching', effect: 'unknown', traceId: 'trace-stale',
      });
      kernel.upsertOperation({
        operationId: 'explicit-keep', domain: 'browser', state: 'dispatching', effect: 'unknown', traceId: 'trace-explicit',
      });
      const ticket = kernel.issueApproval({ operationId: 'approval-expire', actionSummary: 'expire me', ttlMs: 1 });
      const future = now + 25 * 3600 * 1000;
      const dry = kernel.sweepStaleLedger({ dryRun: true, nowMs: future });
      assert(dry.cleanedImplicitDispatching.includes('browser_implicit:stale-expired'), 'dry sweep missed stale implicit operation');
      const applied = kernel.sweepStaleLedger({ dryRun: false, nowMs: future });
      assert(applied.cleanedImplicitDispatching.includes('browser_implicit:stale-expired'), 'sweep did not clean stale implicit operation');
      assert(applied.unresolvedExplicitOperations >= 1, 'sweep incorrectly dropped explicit unresolved operation');
      assert(kernel.getOperation('explicit-keep') !== null, 'explicit operation disappeared');
      return {
        expiredApprovals: applied.expiredApprovals.length,
        cleanedImplicit: applied.cleanedImplicitDispatching,
        unresolvedExplicitOperations: applied.unresolvedExplicitOperations,
        approvalStillPresent: Boolean(kernel.getApproval(ticket.approvalId)),
      };
    });

    await recorder.add('approval.one_time_consumption_and_drift_rejection', command, () => {
      const ticket = kernel.issueApproval({
        operationId: 'op-approval-1',
        actionSummary: 'Delete item',
        snapshotHash: 'snapshot-v1',
        actionHash: 'action-v1',
      });
      const pending = kernel.verifyAndConsumeApproval({
        operationId: 'op-approval-1', approvalId: ticket.approvalId, currentSnapshotHash: 'snapshot-v1',
      });
      assert(pending.ok === false && pending.code === 'APPROVAL_NOT_APPROVED:pending', `pending approval was accepted: ${JSON.stringify(pending)}`);
      assert(kernel.decideApproval(ticket.approvalId, 'approve_once').ok === true, 'human/standard approval failed');
      const drifted = kernel.verifyAndConsumeApproval({
        operationId: 'op-approval-1', approvalId: ticket.approvalId, currentSnapshotHash: 'snapshot-v2',
      });
      assert(drifted.ok === false && drifted.code === 'TARGET_SNAPSHOT_DRIFTED', `snapshot drift not rejected: ${JSON.stringify(drifted)}`);
      const consumed = kernel.verifyAndConsumeApproval({
        operationId: 'op-approval-1', approvalId: ticket.approvalId, currentSnapshotHash: 'snapshot-v1',
      });
      assert(consumed.ok === true && consumed.approval.status === 'consumed', `approval not consumed: ${JSON.stringify(consumed)}`);
      const again = kernel.verifyAndConsumeApproval({
        operationId: 'op-approval-1', approvalId: ticket.approvalId, currentSnapshotHash: 'snapshot-v1',
      });
      assert(again.ok === false && again.code === 'APPROVAL_NOT_APPROVED:consumed', `one-time ticket was reused: ${JSON.stringify(again)}`);
      return { driftedCode: drifted.code, consumedStatus: consumed.approval.status, replayCode: again.code };
    });

    await recorder.add('approval.strict_and_human_channel_block_self_approval', command, () => {
      const strictTicket = kernel.issueApproval({ operationId: 'op-strict-1', actionSummary: 'Strict op', requireHumanChannel: true });
      const self = kernel.decideApproval(strictTicket.approvalId, 'approve_once', { actor: 'agent' });
      assert(self.ok === false && self.code === 'HUMAN_CHANNEL_REQUIRED', `agent self-approved strict ticket: ${JSON.stringify(self)}`);
      const human = kernel.decideApproval(strictTicket.approvalId, 'approve_once', { actor: 'human_cli' });
      assert(human.ok === true && human.approval.status === 'approved', `human approval failed: ${JSON.stringify(human)}`);
      const rejectedTicket = kernel.issueApproval({ operationId: 'op-reject-1', actionSummary: 'Reject op' });
      const rejected = kernel.decideApproval(rejectedTicket.approvalId, 'reject', { actor: 'human_cli' });
      assert(rejected.ok === true && rejected.approval.status === 'rejected', 'reject decision failed');
      return { selfApprovalCode: self.code, humanStatus: human.approval.status, rejectedStatus: rejected.approval.status };
    });

    await recorder.add('approval.expired_ticket_rejected', command, () => {
      const ticket = kernel.issueApproval({ operationId: 'op-expired-1', actionSummary: 'Expire op', ttlMs: 1 });
      const expired = kernel.decideApproval(ticket.approvalId, 'approve_once', { nowMs: ticket.expiresAt + 1000, actor: 'human_cli' });
      assert(expired.ok === false && expired.code === 'APPROVAL_EXPIRED', `expired ticket accepted: ${JSON.stringify(expired)}`);
      return { code: expired.code, status: expired.approval.status };
    });

    await recorder.add('policy.gate_issues_ticket_binds_action_and_consumes_once', command, () => {
      const args = {
        domain: 'browser', text: '确认支付 100', target: 'https://shop.example.test/checkout',
        operationId: 'op-policy-pay', kernel,
      };
      const issued = evaluatePolicyGate(args);
      assert(issued.allowed === false && issued.approvalRequired === true && issued.approvalId, `policy did not require approval: ${JSON.stringify(issued)}`);
      const granted = kernel.decideApproval(issued.approvalId, 'approve_once', { actor: 'human_cli' });
      assert(granted.ok === true, 'policy ticket approval failed');
      const tampered = evaluatePolicyGate({ ...args, text: '确认支付 999', approvalId: issued.approvalId });
      assert(tampered.allowed === false && tampered.code === 'TARGET_SNAPSHOT_DRIFTED', `tampered policy action accepted: ${JSON.stringify(tampered)}`);
      const allowed = evaluatePolicyGate({ ...args, approvalId: issued.approvalId });
      assert(allowed.allowed === true, `approved policy action blocked: ${JSON.stringify(allowed)}`);
      const replay = evaluatePolicyGate({ ...args, approvalId: issued.approvalId });
      assert(replay.allowed === false && replay.code === 'APPROVAL_NOT_APPROVED:consumed', `policy ticket reused: ${JSON.stringify(replay)}`);
      return { issueRequired: issued.approvalRequired, tamperedCode: tampered.code, allowed: allowed.allowed, replayCode: replay.code };
    });

    await recorder.add('policy.custom_deny_and_grant_scope_wildcards_rejected', command, () => {
      kernel.upsertPolicyRule({
        ruleId: 'test:deny-wire',
        domain: 'browser',
        matchPattern: 'wire-transfer-now',
        action: 'deny',
        riskLevel: 'critical',
        description: 'Test deny rule',
      });
      const denied = evaluatePolicyGate({ domain: 'browser', text: 'wire-transfer-now', kernel });
      assert(denied.allowed === false && denied.code === 'POLICY_DENIED', `deny rule did not block: ${JSON.stringify(denied)}`);
      expectCode(() => normalizeGrantScope({ allowedWrites: [{ method: 'POST', origin: '*', pathname: '/pay' }] }), 'INVALID_GRANT_SCOPE', 'wildcard origin');
      expectCode(() => normalizeGrantScope({ allowedWrites: [{ method: 'POST', origin: 'https://shop.example.test', pathname: '/pay/*' }] }), 'INVALID_GRANT_SCOPE', 'wildcard path');
      expectCode(() => normalizeGrantScope({ allowedWrites: [{ method: 'POST', origin: 'https://shop.example.test', pathname: '/pay', maxCount: 99 }] }), 'INVALID_GRANT_SCOPE', 'unbounded count');
      const normalized = normalizeGrantScope({
        allowedWrites: [{ method: 'POST', origin: 'https://shop.example.test', pathname: '/api/pay', maxCount: 1 }],
      });
      assert(normalized?.allowedWrites?.[0]?.maxCount === 1, 'exact grant scope was not preserved');
      return { denyCode: denied.code, normalizedMaxCount: normalized.allowedWrites[0].maxCount };
    });

    await recorder.add('circuit_breaker.three_failures_disable_and_success_or_resave_resets', command, () => {
      kernel.saveRecipe({
        name: 'circuit-demo', domain: 'browser', steps: [{ op: 'read', selector: '#status' }],
      });
      let result;
      for (let i = 0; i < RECIPE_CIRCUIT_BREAKER_THRESHOLD; i += 1) {
        result = kernel.recordRecipeOutcome('circuit-demo', false);
      }
      assert(result.disabled === true && result.failureStreak === RECIPE_CIRCUIT_BREAKER_THRESHOLD,
        `circuit breaker did not open at threshold: ${JSON.stringify(result)}`);
      const resetBySuccess = kernel.recordRecipeOutcome('circuit-demo', true);
      assert(resetBySuccess.disabled === false && resetBySuccess.failureStreak === 0, `success did not reset breaker: ${JSON.stringify(resetBySuccess)}`);
      kernel.recordRecipeOutcome('circuit-demo', false);
      kernel.recordRecipeOutcome('circuit-demo', false);
      const disabledAgain = kernel.recordRecipeOutcome('circuit-demo', false);
      assert(disabledAgain.disabled === true, 'breaker did not reopen');
      const resaved = kernel.saveRecipe({
        name: 'circuit-demo', domain: 'browser', steps: [{ op: 'read', selector: '#status-v2' }],
      });
      assert(resaved.disabled === false && resaved.failureStreak === 0, `resave did not reset breaker: ${JSON.stringify(resaved)}`);
      return {
        threshold: RECIPE_CIRCUIT_BREAKER_THRESHOLD,
        openedDisabled: result.disabled,
        reopenedAfterSuccess: disabledAgain.disabled,
        resavedDisabled: resaved.disabled,
      };
    });

    await recorder.add('grant_scope.action_fingerprint_is_stable_act_prefix', command, () => {
      const fingerprint = computeActionFingerprint({
        domain: 'browser', target: 'https://shop.example.test/checkout',
        text: '确认支付 100', steps: [{ op: 'click', selector: '#pay' }],
      });
      assert(typeof fingerprint === 'string' && /^act_[0-9a-f]{16}$/.test(fingerprint),
        `unexpected action fingerprint: ${fingerprint}`);
      return { fingerprintLength: fingerprint.length, fingerprint };
    });
  } finally {
    kernel.close();
  }
  return recorder.cases;
}

async function collectLeaseCases(recorder, tempRoot) {
  const command = 'node scripts/okr-recipe-reentry-baseline.mjs';
  const dir = path.join(tempRoot, 'leases');
  await recorder.add('lease.exclusion_release_and_reacquire', command, async () => {
    const first = await acquireCrossProcessLease({ dir, scope: 'browser', key: 'session', purpose: 'holder', ttlMs: 5000, waitTimeoutMs: 100 });
    try {
      let busyCode = '(none)';
      try {
        await acquireCrossProcessLease({ dir, scope: 'browser', key: 'session', purpose: 'competitor', ttlMs: 5000, waitTimeoutMs: 0 });
      } catch (error) {
        busyCode = error?.code || String(error);
      }
      assert(busyCode === 'RESOURCE_LEASE_BUSY', `competitor was not blocked: ${busyCode}`);
      const activeReclaim = await reclaimStaleLock(path.join(dir, 'browser__session.lease.json'), first.leaseId);
      assert(activeReclaim === false, 'active lease was reclaimed');
      await first.release();
      const second = await acquireCrossProcessLease({ dir, scope: 'browser', key: 'session', purpose: 'after-release', ttlMs: 5000, waitTimeoutMs: 100 });
      assert(second.leaseId !== first.leaseId, 'reacquire returned same lease id');
      await second.release();
      return { busyCode, activeReclaim, releasedAndReacquired: true };
    } finally {
      await first.release().catch(() => {});
    }
  });

  await recorder.add('lease.stale_dead_pid_and_sweep_recovery', command, async () => {
    const staleFile = path.join(dir, 'desktop__physical.lease.json');
    await writeFile(staleFile, JSON.stringify({
      leaseId: 'stale-lease-id',
      pid: 99999999,
      expiresAt: Date.now() - 20_000,
      purpose: 'crashed-process',
    }), 'utf8');
    const before = await sweepStaleLeases(dir, { fix: false });
    assert(before.stale.some(item => item.leaseId === 'stale-lease-id' || item.purpose === 'crashed-process'),
      `sweep did not identify stale lease: ${JSON.stringify(before)}`);
    const acquired = await acquireCrossProcessLease({ dir, scope: 'desktop', key: 'physical', purpose: 'recovered', ttlMs: 5000, waitTimeoutMs: 100 });
    assert(acquired.leaseId && acquired.leaseId !== 'stale-lease-id', 'stale lease was not recovered');
    await acquired.release();
    return { detectedStale: before.stale.length, recoveredLeaseIdPresent: Boolean(acquired.leaseId) };
  });

  return recorder.cases;
}

async function main() {
  const startedAt = new Date().toISOString();
  const totalStarted = performance.now();
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'aap-okr-recipe-reentry-baseline-'));
  const policySelfTest = selfTestTestSummaryPolicy();
  let testResults = [];
  const invariants = [];
  try {
    testResults = runOfflineTests();

    const recorder = new CaseRecorder();
    const recipeDir = path.join(tempRoot, 'recipe');
    const recipeKernel = openStateKernel({
      dbPath: path.join(recipeDir, 'state', 'aap.db'),
      env: { ...process.env, AAP_DATA_DIR: recipeDir },
    });
    let recipeCases;
    try {
      recipeCases = await collectRecipeCases(recorder, recipeKernel);
    } finally {
      recipeKernel.close();
    }
    invariants.push(recorder.invariant(
      'deterministic_recipe_compile',
      '配方安全编译：裸坐标/缺定位器/不可回放动作的跳过、告警、归坐标与确定性。',
      'node scripts/okr-recipe-reentry-baseline.mjs (recipe invariants)',
      recipeCases,
    ));

    const replayRecorder = new CaseRecorder();
    const replayCases = await collectReplayCases(replayRecorder, tempRoot);
    invariants.push(replayRecorder.invariant(
      'zero_model_replay_and_fallback',
      '固定 trace 零模型回放、参数渲染、断言及未确认写禁止 L2 回退。',
      'node scripts/okr-recipe-reentry-baseline.mjs (zero-model replay)',
      replayCases,
    ));

    const ledgerRecorder = new CaseRecorder();
    const ledgerCases = await collectLedgerAndApprovalCases(ledgerRecorder, tempRoot);
    invariants.push(ledgerRecorder.invariant(
      'ledger_reentry_approval_policy_circuit',
      '真实 SQLite 账本对账唯一性、未确认写阻断、一次性审批/策略/熔断及异常清扫。',
      'node scripts/okr-recipe-reentry-baseline.mjs (ledger/policy/approval/circuit)',
      ledgerCases,
    ));

    const leaseRecorder = new CaseRecorder();
    const leaseCases = await collectLeaseCases(leaseRecorder, tempRoot);
    invariants.push(leaseRecorder.invariant(
      'cross_process_lease_recovery',
      '跨进程租约互斥、主动锁不误回收、死亡 PID/过期锁回收。',
      'node scripts/okr-recipe-reentry-baseline.mjs (cross-process lease)',
      leaseCases,
    ));

    const totalCases = invariants.reduce((sum, group) => sum + group.caseCount, 0);
    const passedCases = invariants.reduce((sum, group) => sum + group.passed, 0);
    const failedCases = invariants.flatMap(group => group.cases.filter(item => !item.passed).map(item => ({ invariant: group.invariant, ...item })));
    const testSummary = summarizeTestResults(testResults);
    const testFailures = testResults.filter(item => !item.ok);
    const ok = testFailures.length === 0 && failedCases.length === 0;

    const output = {
      taskId: 'AAP-OKR-RECIPE-01',
      title: 'Deterministic recipe and reentry-recovery offline baseline',
      startedAt,
      finishedAt: new Date().toISOString(),
      totalDurationMs: roundMs(performance.now() - totalStarted),
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        repoRoot: REPO_ROOT,
        temporaryDataRoot: tempRoot,
        externalNetworkRequests: 0,
        modelRequests: 0,
        browserOrDesktopBenchmarkRun: false,
        note: 'Existing offline tests may open loopback HTTP servers as local fixtures; this baseline invokes no real browser, desktop helper, remote network endpoint, or paid model.',
      },
      existingTests: testResults,
      testSummary: {
        command: `node --test --test-isolation=none --test-reporter=tap <${EXISTING_TEST_FILES.length} existing offline files>`,
        files: EXISTING_TEST_FILES.length,
        passedFiles: testResults.filter(item => item.ok).length,
        failedFiles: testFailures.length,
        tests: testSummary.tests,
        passed: testSummary.passedTests,
        failed: testSummary.failedTests,
        skipped: testSummary.skippedTests,
        todo: testSummary.todoTests,
        cancelled: testSummary.cancelledTests,
        escaped: testSummary.escapedTests,
        totalFailed: testSummary.totalFailedTests,
        policy: 'skipped/todo/cancelled are counted as escaped and added to totalFailed; any non-zero escape fails the baseline',
        policySelfTest,
        failedFilesDetail: testFailures.map(item => ({ file: item.file, exitCode: item.exitCode, outputTail: item.outputTail || [] })),
      },
      invariants,
      summary: {
        ok,
        invariants: invariants.length,
        cases: totalCases,
        passedCases,
        failedCases: failedCases.length,
        passRate: totalCases > 0 ? roundMs((passedCases / totalCases) * 100) : 0,
        testFiles: testResults.length,
        tests: testSummary.tests,
        passedTests: testSummary.passedTests,
        failedTests: testSummary.failedTests,
        skippedTests: testSummary.skippedTests,
        todoTests: testSummary.todoTests,
        cancelledTests: testSummary.cancelledTests,
        escapedTests: testSummary.escapedTests,
        totalFailedTests: testSummary.totalFailedTests,
        failedCasesDetail: failedCases,
      },
    };

    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    if (!ok) {
      for (const item of testFailures) {
        process.stderr.write(`TEST_FAILED ${item.file} exit=${item.exitCode}\n${(item.outputTail || []).join('\n')}\n`);
      }
      for (const item of failedCases) {
        process.stderr.write(`CASE_FAILED ${item.invariant}/${item.id}: ${item.error || 'failed'}\n`);
      }
      process.exitCode = 1;
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(error => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exitCode = 1;
});
