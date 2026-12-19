#!/usr/bin/env node
/**
 * AAP-OKR-RECIPE-01 deterministic recipe replay latency offline baseline.
 *
 * Scenarios:
 *  - warm_fast_path: a fixed trace recipe is compiled and saved once in a
 *    temporary state kernel, then replayed through the real Hub recipe fast
 *    path with an in-process downstream recorder and a real cross-process
 *    lease held per sample.
 *  - cold_reentry_recovery: each sample creates a fresh temporary state kernel
 *    (fresh SQLite open), saves a deterministic recipe, exercises the
 *    `aap_resume` status/reconcile_confirm reentry flow, and runs one fast-path
 *    replay guarded by a real cross-process lease.
 *
 * No paid model, browser, desktop helper, or remote network endpoint is used.
 * Every scheduled sample stays in the denominator, including failures and
 * timeouts. Any failure, timeout, cleanup error, lease residue, temporary
 * directory residue, or residual child-process resource makes the exit non-zero.
 */
import { spawnSync } from 'node:child_process';
import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { acquireCrossProcessLease, sweepStaleLeases } from '../mcp/shared/cross-process-lease.mjs';
import {
  compileRecipeArtifactFromTraceEvents,
  openStateKernel,
} from '../mcp/shared/state-kernel.mjs';
import { createAapHub } from '../mcp/hub.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');
export const DEFAULT_RUNS = 30;
export const MIN_RUNS = 30;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const SCENARIOS = Object.freeze([
  'warm_fast_path',
  'cold_reentry_recovery',
]);
export const TRACE_EVENTS = Object.freeze([
  Object.freeze({ event: 'page_navigated', url: 'https://orders.example.test/orders' }),
  Object.freeze({ event: 'batch_step', ok: true, stepSpec: Object.freeze({ op: 'fill', selector: '#search', value: 'ORD-42' }) }),
  Object.freeze({ event: 'batch_step', ok: true, stepSpec: Object.freeze({ op: 'read', selector: '#status' }) }),
]);

function roundMs(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.round(number * 100) / 100;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function toErrorInfo(error, phase = 'error') {
  return {
    phase,
    code: error?.code || null,
    message: String(error?.message || error),
  };
}

export function formatCommandLine(executable, args = []) {
  const quote = value => {
    const text = String(value);
    if (process.platform === 'win32') {
      if (text.length > 0 && !/[\s"]/.test(text)) return text;
      const escaped = text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
      return `"${escaped}"`;
    }
    if (text.length > 0 && /^[A-Za-z0-9_./:@%+=,-]+$/.test(text)) return text;
    return `'${text.replace(/'/g, `'\\''`)}'`;
  };
  return [executable, ...args].filter(value => value !== undefined && value !== null).map(quote).join(' ');
}

export function parseArgs(argv) {
  const options = {
    json: false,
    runs: DEFAULT_RUNS,
    selfTest: false,
    scenario: null,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--self-test') options.selfTest = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--runs' || arg.startsWith('--runs=')) {
      const raw = arg === '--runs' ? argv[++index] : arg.slice('--runs='.length);
      const value = Number(raw);
      if (raw === undefined || raw === '' || !Number.isInteger(value) || value < MIN_RUNS) {
        throw Object.assign(new Error(`--runs must be an integer >= ${MIN_RUNS}`), { code: 'INVALID_ARGS' });
      }
      options.runs = value;
    } else if (arg === '--scenario' || arg.startsWith('--scenario=')) {
      const raw = arg === '--scenario' ? argv[++index] : arg.slice('--scenario='.length);
      if (!SCENARIOS.includes(raw)) {
        throw Object.assign(new Error(`--scenario must be one of: ${SCENARIOS.join(', ')}`), { code: 'INVALID_ARGS' });
      }
      options.scenario = raw;
    } else {
      throw Object.assign(new Error(`Unknown argument: ${arg}`), { code: 'INVALID_ARGS' });
    }
  }
  return options;
}

export function percentile(sortedNumbers, p) {
  if (!Array.isArray(sortedNumbers) || sortedNumbers.length === 0) return null;
  const clamped = Math.max(0, Math.min(100, Number(p)));
  if (!Number.isFinite(clamped)) return null;
  const index = Math.ceil((clamped / 100) * sortedNumbers.length) - 1;
  return roundMs(sortedNumbers[Math.max(0, index)]);
}

export function summarizeWallClock(samples, { failed = 0, timedOut = 0 } = {}) {
  const values = Array.isArray(samples)
    ? samples.map(sample => Number(typeof sample === 'object' && sample !== null ? sample.wallMs : sample))
    : [];
  const wall = values.filter(Number.isFinite).sort((a, b) => a - b);
  const attempts = values.length;
  const fail = Number.isInteger(failed) ? failed : 0;
  const timeout = Number.isInteger(timedOut) ? timedOut : 0;
  const success = Math.max(0, attempts - fail - timeout);
  return {
    attempts,
    success,
    fail,
    timeout,
    p50Ms: percentile(wall, 50),
    p95Ms: percentile(wall, 95),
    maxMs: wall.length ? roundMs(wall[wall.length - 1]) : null,
    nonFiniteWallSamples: attempts - wall.length,
    denominatorPolicy: 'attempts includes every scheduled sample; failures and timeouts are never dropped',
    percentileMethod: 'nearest-rank',
  };
}

function nodeAndOs() {
  return {
    node: process.version,
    nodeBinary: process.execPath,
    os: {
      type: os.type(),
      platform: process.platform,
      arch: process.arch,
      release: os.release(),
      version: os.version(),
    },
  };
}

export function runGitRevParse({ cwd = REPO_ROOT } = {}) {
  const args = ['rev-parse', 'HEAD'];
  const proc = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  const exitCode = proc.error ? 1 : (proc.status ?? 1);
  const stdout = String(proc.stdout || '').trim();
  const stderr = String(proc.stderr || '').trim();
  const commit = exitCode === 0 && /^[0-9a-f]{40}$/i.test(stdout) ? stdout : null;
  return {
    ok: Boolean(commit),
    commit,
    executable: 'git',
    args,
    cwd,
    commandLine: formatCommandLine('git', args),
    exitCode,
    stdout,
    stderr,
    error: proc.error ? String(proc.error.message || proc.error) : null,
  };
}

function buildRecipeArtifact() {
  return compileRecipeArtifactFromTraceEvents(
    TRACE_EVENTS.map(event => ({ ...event, ...(event.stepSpec ? { stepSpec: { ...event.stepSpec } } : {}) })),
    { domain: 'browser' },
  );
}

function saveDeterministicRecipe(kernel) {
  const artifact = buildRecipeArtifact();
  kernel.saveRecipe({
    name: 'order-status-lookup',
    domain: 'browser',
    description: 'Order status lookup',
    steps: artifact.steps,
    assertions: artifact.assertions,
    origin: artifact.origin,
  });
  return artifact;
}

function createDownstreamRecorder(calls) {
  return async (domain, toolName, args) => {
    calls.push({ domain, toolName, args });
    if (toolName !== 'browser_batch') {
      throw new Error(`Unexpected downstream tool during deterministic replay: ${toolName}`);
    }
    const payload = {
      ok: true,
      finalUrl: 'https://orders.example.test/orders',
      completedSteps: args.steps.length,
      steps: args.steps.map(step => ({
        op: step.op,
        ok: true,
        text: step.op === 'read' ? 'PAID' : '',
      })),
    };
    return {
      structuredContent: payload,
      content: [{ type: 'text', text: JSON.stringify(payload) }],
    };
  };
}

function createHubForEnv(kernel, env, calls) {
  return createAapHub({
    kernel,
    env,
    probeGateway: async () => ({ available: false, gatewayUrl: 'http://127.0.0.1:19999/v1/messages' }),
    callDownstream: createDownstreamRecorder(calls),
  });
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error(`${label} timed out after ${timeoutMs}ms`), { code: 'SAMPLE_TIMEOUT' }));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function inspectPath(target) {
  try {
    const stat = await lstat(target);
    return {
      exists: true,
      absent: false,
      isDirectory: stat.isDirectory(),
      errorCode: null,
      error: null,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        exists: false,
        absent: true,
        isDirectory: false,
        errorCode: null,
        error: null,
      };
    }
    return {
      exists: null,
      absent: false,
      isDirectory: null,
      errorCode: error?.code || null,
      error: String(error?.message || error),
    };
  }
}

export async function inspectLeaseDir(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const residue = entries.map(entry => entry.name).sort();
    return {
      exists: true,
      ok: residue.length === 0,
      residue,
      errorCode: null,
      error: null,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        exists: false,
        ok: true,
        residue: [],
        errorCode: null,
        error: null,
      };
    }
    return {
      exists: null,
      ok: false,
      residue: [],
      errorCode: error?.code || null,
      error: String(error?.message || error),
    };
  }
}

async function removePathAndVerify(target) {
  try {
    await rm(target, { recursive: true, force: true });
    const after = await inspectPath(target);
    if (!after.absent) {
      return {
        ok: false,
        removed: false,
        absent: after.absent,
        errorCode: after.errorCode || 'CLEANUP_RESIDUE',
        error: after.error || `Path still exists after cleanup: ${target}`,
      };
    }
    return {
      ok: true,
      removed: true,
      absent: true,
      errorCode: null,
      error: null,
    };
  } catch (error) {
    return {
      ok: false,
      removed: false,
      absent: false,
      errorCode: error?.code || 'CLEANUP_FAILED',
      error: String(error?.message || error),
    };
  }
}

async function assertLeaseDirClean(dir) {
  const inspection = await inspectLeaseDir(dir);
  if (!inspection.ok) {
    throw Object.assign(
      new Error(`lease directory inspection failed: ${inspection.error || 'unknown error'}`),
      { code: inspection.errorCode || 'LEASE_DIR_INSPECTION_FAILED' },
    );
  }
  if (inspection.residue.length > 0) {
    throw Object.assign(
      new Error(`lease residue remained: ${inspection.residue.join(', ')}`),
      { code: 'LEASE_RESIDUE' },
    );
  }
  return inspection;
}

export function inspectResidualProcesses(resources = process.getActiveResourcesInfo()) {
  const all = Array.isArray(resources) ? resources.map(String) : [];
  const names = [...new Set(all.filter(name => /ProcessWrap|ChildProcess|ChildProcessWrap/i.test(name)))].sort();
  return {
    count: names.length,
    names,
    activeResources: [...new Set(all)].sort(),
  };
}

function verifyReplayResponse(response, calls, expectedParams = 'ORD-42') {
  const sc = response?.structuredContent;
  assert(response && !response.isError, `replay returned an error response: ${JSON.stringify(sc ?? response)}`);
  assert(sc?.executionPath === 'recipe_fast_path', `unexpected executionPath: ${JSON.stringify(sc)}`);
  assert(sc?.ok === true && sc?.completed === true, `replay did not complete successfully: ${JSON.stringify(sc)}`);
  assert(calls.length === 1 && calls[0].toolName === 'browser_batch',
    `expected exactly one browser_batch call, got ${JSON.stringify(calls.map(call => call.toolName))}`);
  assert(calls[0].domain === 'browser', `unexpected downstream domain: ${calls[0].domain}`);
  assert(!calls.some(call => call.toolName === 'browser_task' || call.toolName === 'desktop_task'),
    'L2 task fallback was called during deterministic replay');
  assert(Array.isArray(calls[0].args?.steps)
    && calls[0].args.steps.some(step => step.op === 'fill' && step.value === expectedParams),
    `recipe parameter ${expectedParams} was not rendered`);
  return sc;
}

function recordCleanupFailure(cleanupErrors, error, phase) {
  const info = toErrorInfo(error, phase);
  cleanupErrors.push(info);
  return info;
}

async function runWarmSample({ sampleIndex, leaseDir, warmKernel, warmHub, warmCalls, timeoutMs, cleanupErrors }) {
  warmCalls.length = 0;
  const beforeRecipe = warmKernel.getRecipe('order-status-lookup');
  assert(beforeRecipe && !beforeRecipe.disabled, 'warm recipe is missing or disabled');
  const previousSuccessCount = Number(beforeRecipe.successCount);
  let lease = null;
  let sampleError = null;
  try {
    lease = await withTimeout(
      acquireCrossProcessLease({
        dir: leaseDir,
        scope: 'browser',
        key: `recipe-warm-${sampleIndex}`,
        purpose: 'warm_fast_path',
        ttlMs: 5_000,
        waitTimeoutMs: Math.min(timeoutMs, 500),
      }),
      timeoutMs,
      'warm lease acquisition',
    );
    const response = await withTimeout(
      warmHub.callTool('browser_task', {
        goal: 'Look up order status',
        startUrl: 'https://orders.example.test/orders',
        advanced: {
          recipe: 'order-status-lookup',
          recipeParams: { search: 'ORD-42' },
          fallbackToL2: false,
        },
      }),
      timeoutMs,
      'warm_fast_path sample',
    );
    verifyReplayResponse(response, warmCalls, 'ORD-42');
    const afterRecipe = warmKernel.getRecipe('order-status-lookup');
    assert(afterRecipe?.successCount === previousSuccessCount + 1,
      `warm recipe successCount expected ${previousSuccessCount + 1}, got ${afterRecipe?.successCount}`);
  } catch (error) {
    sampleError = error;
  } finally {
    if (lease) {
      try {
        await withTimeout(lease.release(), timeoutMs, 'warm lease release');
      } catch (error) {
        recordCleanupFailure(cleanupErrors, error, 'warm_release_lease');
        sampleError ??= error;
      }
    }
    try {
      await assertLeaseDirClean(leaseDir);
    } catch (error) {
      recordCleanupFailure(cleanupErrors, error, 'warm_inspect_lease');
      sampleError ??= error;
    }
  }
  if (sampleError) throw sampleError;
  return { modelRequests: 0, downstreamCalls: warmCalls.length };
}

async function runColdReentrySample({ sampleIndex, leaseDir, tempRoot, timeoutMs, cleanupErrors }) {
  const sampleRoot = path.join(tempRoot, 'cold', `sample-${sampleIndex}`);
  const env = { ...process.env, AAP_DATA_DIR: sampleRoot };
  const calls = [];
  let kernel = null;
  let hub = null;
  let lease = null;
  let sampleError = null;
  try {
    lease = await withTimeout(
      acquireCrossProcessLease({
        dir: leaseDir,
        scope: 'browser',
        key: `recipe-cold-${sampleIndex}`,
        purpose: 'cold_reentry_recovery',
        ttlMs: 5_000,
        waitTimeoutMs: Math.min(timeoutMs, 500),
      }),
      timeoutMs,
      'cold lease acquisition',
    );
    kernel = openStateKernel({ dbPath: path.join(sampleRoot, 'state', 'aap.db'), env });
    saveDeterministicRecipe(kernel);
    const operationId = `reentry-cold-${sampleIndex}`;
    const traceId = `trace-cold-${sampleIndex}`;
    const reserved = kernel.reserveOperation({
      operationId,
      domain: 'browser',
      target: 'https://orders.example.test/orders',
      bindingHash: `binding-${sampleIndex}`,
      traceId,
    });
    assert(reserved.ok === true && reserved.operation.state === 'reserved' && reserved.operation.effect === 'not_dispatched',
      `initial operation reservation failed: ${JSON.stringify(reserved)}`);
    const dispatching = kernel.transitionOperation(operationId, {
      state: 'dispatching',
      effect: 'unknown',
      traceId,
    });
    assert(dispatching.state === 'dispatching' && dispatching.effect === 'unknown',
      `operation did not enter uncertain dispatch: ${JSON.stringify(dispatching)}`);
    hub = createHubForEnv(kernel, env, calls);
    const pending = await withTimeout(
      hub.callTool('aap_resume', { op: 'status', operationId }),
      timeoutMs,
      'reentry status sample',
    );
    assert(pending.structuredContent?.operation?.state === 'dispatching'
      && pending.structuredContent?.operation?.effect === 'unknown',
      `expected unknown reentry state, got ${JSON.stringify(pending.structuredContent)}`);
    const reconciled = await withTimeout(
      hub.callTool('aap_resume', {
        op: 'reconcile_confirm',
        operationId,
        confirmedEffect: 'not_dispatched',
      }),
      timeoutMs,
      'reentry reconcile sample',
    );
    assert(reconciled.structuredContent?.operation?.state === 'not_dispatched'
      && reconciled.structuredContent?.operation?.effect === 'not_dispatched',
      `expected not_dispatched reconciliation, got ${JSON.stringify(reconciled.structuredContent)}`);
    const reentry = kernel.reserveOperation({
      operationId,
      domain: 'browser',
      bindingHash: `binding-${sampleIndex}`,
      traceId,
    });
    assert(reentry.ok === true
      && reentry.operation.state === 'reserved'
      && reentry.operation.effect === 'not_dispatched',
      `reentry reservation after negative proof failed: ${JSON.stringify(reentry)}`);
    const response = await withTimeout(
      hub.callTool('browser_task', {
        goal: 'Look up order status',
        startUrl: 'https://orders.example.test/orders',
        operationId,
        advanced: {
          recipe: 'order-status-lookup',
          recipeParams: { search: 'ORD-42' },
          fallbackToL2: false,
        },
      }),
      timeoutMs,
      'cold replay sample',
    );
    verifyReplayResponse(response, calls, 'ORD-42');
    const ledger = kernel.getOperation(operationId);
    assert(ledger && ledger.operationId === operationId && ledger.effect !== 'unknown',
      `cold reentry left uncertain or missing operation state: ${JSON.stringify(ledger)}`);
  } catch (error) {
    sampleError = error;
  } finally {
    if (hub) {
      try {
        await hub.close();
      } catch (error) {
        recordCleanupFailure(cleanupErrors, error, 'cold_close_hub');
        sampleError ??= error;
      }
      hub = null;
    }
    if (kernel) {
      try {
        kernel.close();
      } catch (error) {
        recordCleanupFailure(cleanupErrors, error, 'cold_close_kernel');
        sampleError ??= error;
      }
      kernel = null;
    }
    if (lease) {
      try {
        await withTimeout(lease.release(), timeoutMs, 'cold lease release');
      } catch (error) {
        recordCleanupFailure(cleanupErrors, error, 'cold_release_lease');
        sampleError ??= error;
      }
    }
    try {
      await assertLeaseDirClean(leaseDir);
    } catch (error) {
      recordCleanupFailure(cleanupErrors, error, 'cold_inspect_lease');
      sampleError ??= error;
    }
    const sampleRemoval = await removePathAndVerify(sampleRoot);
    if (!sampleRemoval.ok) {
      const info = {
        phase: 'cold_remove_sample',
        code: sampleRemoval.errorCode,
        message: sampleRemoval.error,
      };
      cleanupErrors.push(info);
      sampleError ??= Object.assign(new Error(info.message), { code: info.code || 'CLEANUP_FAILED' });
    }
  }
  if (sampleError) throw sampleError;
  return { modelRequests: 0, downstreamCalls: calls.length };
}

export function evaluateBaselineGate({
  commitInfo,
  scenarios = [],
  cleanup,
  residualProcesses,
  runs = DEFAULT_RUNS,
  requiredScenarios = SCENARIOS,
  setupErrors = [],
} = {}) {
  const failures = [];
  const required = Array.isArray(requiredScenarios) ? requiredScenarios : [...SCENARIOS];
  const commitValid = Boolean(
    commitInfo
    && commitInfo.exitCode === 0
    && typeof commitInfo.commit === 'string'
    && /^[0-9a-f]{40}$/i.test(commitInfo.commit),
  );
  if (!commitValid) failures.push('git rev-parse HEAD did not produce a valid 40-hex commit');
  if (!Number.isInteger(runs) || runs < MIN_RUNS) failures.push(`runs must be an integer >= ${MIN_RUNS}`);
  for (const setupError of Array.isArray(setupErrors) ? setupErrors : []) {
    failures.push(`setup: ${typeof setupError === 'string' ? setupError : (setupError?.message || JSON.stringify(setupError))}`);
  }

  const list = Array.isArray(scenarios) ? scenarios : [];
  const names = list.map(item => item?.scenario);
  if (list.length !== required.length) {
    failures.push(`expected ${required.length} scenario(s), got ${list.length}`);
  }
  for (const requiredName of required) {
    if (!names.includes(requiredName)) failures.push(`missing required scenario: ${requiredName}`);
  }
  if (new Set(names).size !== names.length) failures.push('duplicate scenario names in result');

  for (const scenario of list) {
    const label = scenario?.scenario || '(unknown)';
    if (scenario?.setupError) {
      failures.push(`${label}: setup failed: ${scenario.setupError.message || JSON.stringify(scenario.setupError)}`);
    }
    const metrics = scenario?.metrics || {};
    const countersValid = ['attempts', 'success', 'fail', 'timeout']
      .every(key => Number.isInteger(metrics[key]));
    if (!countersValid) {
      failures.push(`${label}: attempts/success/fail/timeout counters are incomplete`);
    } else {
      if (metrics.attempts !== runs) failures.push(`${label}: attempts ${metrics.attempts} !== runs ${runs}`);
      if (metrics.success + metrics.fail + metrics.timeout !== metrics.attempts) {
        failures.push(`${label}: success+fail+timeout does not equal attempts`);
      }
    }
    if (metrics.fail !== 0) failures.push(`${label}: fail=${metrics.fail}`);
    if (metrics.timeout !== 0) failures.push(`${label}: timeout=${metrics.timeout}`);
    if (Number(metrics.nonFiniteWallSamples || 0) !== 0) {
      failures.push(`${label}: ${metrics.nonFiniteWallSamples} non-finite wall-clock sample(s)`);
    }
    if (![metrics.p50Ms, metrics.p95Ms, metrics.maxMs]
      .every(value => typeof value === 'number' && Number.isFinite(value))) {
      failures.push(`${label}: P50/P95/max metrics are missing`);
    }
    const recordedSamples = Array.isArray(scenario?.samples) ? scenario.samples : [];
    if (recordedSamples.length !== runs) {
      failures.push(`${label}: recorded samples ${recordedSamples.length} !== runs ${runs}`);
    }
    const unhealthySamples = recordedSamples.filter(sample => sample?.ok !== true || sample?.timedOut !== false);
    if (unhealthySamples.length !== 0) {
      failures.push(`${label}: ${unhealthySamples.length} recorded sample(s) are not ok=true and timedOut=false`);
    }

    const leaseCleanup = scenario?.leaseCleanup;
    if (!leaseCleanup || leaseCleanup.ok !== true) failures.push(`${label}: leaseCleanup.ok is not true`);
    if (!Array.isArray(leaseCleanup?.residue) || leaseCleanup.residue.length !== 0) {
      failures.push(`${label}: lease directory residue is not empty`);
    }
    if (leaseCleanup?.directoryAbsent !== true) failures.push(`${label}: lease directory was not removed`);
    const sweep = leaseCleanup?.sweep;
    if (!sweep || sweep.error) failures.push(`${label}: lease sweep reported an error`);
    for (const key of ['active', 'stale', 'cleaned']) {
      if (!Array.isArray(sweep?.[key]) || sweep[key].length !== 0) {
        failures.push(`${label}: lease sweep ${key} is not empty`);
      }
    }

    const scenarioCleanup = scenario?.cleanup;
    if (!scenarioCleanup || scenarioCleanup.ok !== true) failures.push(`${label}: scenario cleanup failed`);
    if (!Array.isArray(scenarioCleanup?.errors) || scenarioCleanup.errors.length !== 0) {
      failures.push(`${label}: scenario cleanup errors are not empty`);
    }
    if (scenarioCleanup?.dataDirectoryAbsent !== true) failures.push(`${label}: scenario data directory was not removed`);
    if (scenarioCleanup?.leaseDirectoryAbsent !== true) failures.push(`${label}: scenario lease directory was not removed`);
    if (scenario?.command?.exitCode !== 0) failures.push(`${label}: command exitCode=${scenario?.command?.exitCode}`);
  }

  if (!cleanup || cleanup.ok !== true) failures.push('temporary root cleanup failed');
  if (cleanup?.absent !== true) failures.push('temporary root is still present');
  if (!Array.isArray(cleanup?.residue) || cleanup.residue.length !== 0) {
    failures.push('temporary root residue is not empty');
  }
  if (!Array.isArray(cleanup?.errors) || cleanup.errors.length !== 0) {
    failures.push('temporary root cleanup errors are not empty');
  }

  const residualCount = typeof residualProcesses === 'number'
    ? residualProcesses
    : Number(residualProcesses?.count);
  if (!Number.isFinite(residualCount) || residualCount !== 0) {
    failures.push(`residual child-process resources detected: ${Number.isFinite(residualCount) ? residualCount : 'unknown'}`);
  }

  return {
    ok: failures.length === 0,
    exitCode: failures.length === 0 ? 0 : 1,
    expectedScenarioCount: required.length,
    commitValid,
    failures,
  };
}

export async function runScenario({
  scenario,
  runs = DEFAULT_RUNS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  tempRoot,
}) {
  assert(SCENARIOS.includes(scenario), `Unknown scenario: ${scenario}`);
  assert(Number.isInteger(runs) && runs >= MIN_RUNS, `runs must be >= ${MIN_RUNS}`);
  assert(typeof tempRoot === 'string' && tempRoot.length > 0, 'tempRoot is required');

  const createdAt = new Date().toISOString();
  const scenarioStarted = performance.now();
  const leaseDir = path.join(tempRoot, 'leases', scenario);
  const dataRoot = path.join(tempRoot, scenario === 'warm_fast_path' ? 'warm' : 'cold');
  const samples = [];
  const cleanupErrors = [];
  const warmCalls = [];
  let setupError = null;
  let warmKernel = null;
  let warmHub = null;
  let warmEnv = null;

  if (scenario === 'warm_fast_path') {
    try {
      warmEnv = { ...process.env, AAP_DATA_DIR: dataRoot };
      warmKernel = openStateKernel({ dbPath: path.join(dataRoot, 'state', 'aap.db'), env: warmEnv });
      saveDeterministicRecipe(warmKernel);
      warmHub = createHubForEnv(warmKernel, warmEnv, warmCalls);
    } catch (error) {
      setupError = toErrorInfo(error, 'warm_setup');
      recordCleanupFailure(cleanupErrors, error, 'warm_setup');
    }
  }

  if (!setupError) {
    for (let sampleIndex = 0; sampleIndex < runs; sampleIndex += 1) {
      const startedAt = performance.now();
      let ok = false;
      let timedOut = false;
      let errorCode = null;
      let errorMessage = null;
      let details = null;
      try {
        if (scenario === 'warm_fast_path') {
          details = await runWarmSample({
            sampleIndex,
            leaseDir,
            warmKernel,
            warmHub,
            warmCalls,
            timeoutMs,
            cleanupErrors,
          });
        } else {
          details = await runColdReentrySample({
            sampleIndex,
            leaseDir,
            tempRoot,
            timeoutMs,
            cleanupErrors,
          });
        }
        ok = true;
      } catch (error) {
        timedOut = error?.code === 'SAMPLE_TIMEOUT' || /timed out/i.test(String(error?.message || error));
        errorCode = error?.code || null;
        errorMessage = String(error?.message || error);
      }
      samples.push({
        index: sampleIndex,
        ok,
        timedOut,
        wallMs: roundMs(performance.now() - startedAt),
        modelRequests: details?.modelRequests ?? 0,
        ...(details ? { downstreamCalls: details.downstreamCalls } : {}),
        ...(errorCode ? { errorCode } : {}),
        ...(errorMessage ? { error: errorMessage } : {}),
      });
    }
  }

  if (warmHub) {
    try {
      await warmHub.close();
    } catch (error) {
      cleanupErrors.push(toErrorInfo(error, 'warm_close_hub'));
    }
    warmHub = null;
  }
  if (warmKernel) {
    try {
      warmKernel.close();
    } catch (error) {
      cleanupErrors.push(toErrorInfo(error, 'warm_close_kernel'));
    }
    warmKernel = null;
  }

  let sweep = { active: [], stale: [], cleaned: [] };
  let sweepError = null;
  try {
    sweep = await sweepStaleLeases(leaseDir, { fix: true });
  } catch (error) {
    sweepError = error;
    sweep = { active: [], stale: [], cleaned: [], error: String(error?.message || error) };
  }
  const leaseInspection = await inspectLeaseDir(leaseDir);
  if (!leaseInspection.ok) {
    cleanupErrors.push({
      phase: 'scenario_inspect_lease',
      code: leaseInspection.errorCode || 'LEASE_DIR_INSPECTION_FAILED',
      message: leaseInspection.error || 'lease directory inspection failed',
    });
  }

  const dataRemoval = await removePathAndVerify(dataRoot);
  if (!dataRemoval.ok) {
    cleanupErrors.push({
      phase: 'remove_scenario_data',
      code: dataRemoval.errorCode,
      message: dataRemoval.error,
    });
  }
  const leaseRemoval = await removePathAndVerify(leaseDir);
  if (!leaseRemoval.ok) {
    cleanupErrors.push({
      phase: 'remove_scenario_lease_dir',
      code: leaseRemoval.errorCode,
      message: leaseRemoval.error,
    });
  }

  const sweepActive = Array.isArray(sweep?.active) ? sweep.active : [];
  const sweepStale = Array.isArray(sweep?.stale) ? sweep.stale : [];
  const sweepCleaned = Array.isArray(sweep?.cleaned) ? sweep.cleaned : [];
  const leaseCleanup = {
    directory: leaseDir,
    sweep: {
      active: sweepActive,
      stale: sweepStale,
      cleaned: sweepCleaned,
      error: sweepError ? String(sweepError?.message || sweepError) : (sweep?.error || null),
    },
    residue: leaseInspection.residue,
    inspectionError: leaseInspection.error,
    directoryRemoved: leaseRemoval.ok,
    directoryAbsent: leaseRemoval.ok && leaseRemoval.absent === true,
    ok: !sweepError
      && !sweep?.error
      && sweepActive.length === 0
      && sweepStale.length === 0
      && sweepCleaned.length === 0
      && leaseInspection.ok
      && leaseInspection.residue.length === 0
      && leaseRemoval.ok
      && leaseRemoval.absent === true,
  };
  const cleanup = {
    dataRoot,
    dataDirectoryRemoved: dataRemoval.ok,
    dataDirectoryAbsent: dataRemoval.ok && dataRemoval.absent === true,
    leaseDirectoryRemoved: leaseRemoval.ok,
    leaseDirectoryAbsent: leaseRemoval.ok && leaseRemoval.absent === true,
    errors: cleanupErrors,
    ok: cleanupErrors.length === 0
      && dataRemoval.ok
      && dataRemoval.absent === true
      && leaseRemoval.ok
      && leaseRemoval.absent === true,
  };

  const failed = samples.filter(sample => !sample.ok && !sample.timedOut).length;
  const timedOut = samples.filter(sample => sample.timedOut).length;
  const metrics = summarizeWallClock(
    samples.map(sample => sample.wallMs),
    { failed, timedOut },
  );
  const scenarioCommandArgs = [
    SCRIPT_PATH,
    '--runs',
    String(runs),
    '--scenario',
    scenario,
  ];
  const scenarioExitCode = !setupError
    && samples.length === runs
    && metrics.attempts === runs
    && metrics.success + metrics.fail + metrics.timeout === metrics.attempts
    && metrics.fail === 0
    && metrics.timeout === 0
    && leaseCleanup.ok
    && cleanup.ok
    ? 0
    : 1;

  return {
    scenario,
    createdAt,
    finishedAt: new Date().toISOString(),
    durationMs: roundMs(performance.now() - scenarioStarted),
    setupError,
    params: {
      runs,
      timeoutMs,
      concurrency: 1,
      sampleSelection: 'sequential; every scheduled sample is included; failures and timeouts stay in the denominator',
      wallClockScope: scenario === 'warm_fast_path'
        ? 'per-sample lease acquisition + in-process Hub fast-path replay + verification + lease release + per-sample lease-dir inspection'
        : 'per-sample lease acquisition + fresh SQLite/state-kernel open + recipe save + aap_resume reentry + fast-path replay + Hub/kernel close + lease release + lease-dir inspection + sample directory removal',
    },
    command: {
      kind: 'in_process_hub_offline_fixture',
      executable: process.execPath,
      argv: scenarioCommandArgs,
      commandLine: formatCommandLine(process.execPath, scenarioCommandArgs),
      cwd: REPO_ROOT,
      exitCode: scenarioExitCode,
      operations: scenario === 'warm_fast_path'
        ? ['acquireCrossProcessLease', 'hub.callTool(browser_task)', 'verifyReplayResponse', 'kernel.getRecipe.successCount', 'lease.release']
        : ['acquireCrossProcessLease', 'openStateKernel', 'saveRecipe', 'aap_resume.status', 'aap_resume.reconcile_confirm', 'reserveOperation', 'hub.callTool(browser_task)', 'lease.release', 'sample cleanup'],
    },
    samples,
    metrics,
    leaseCleanup,
    cleanup,
  };
}

function makeSelfTestGateFixture() {
  const scenarioNames = [...SCENARIOS];
  const scenarios = scenarioNames.map(scenario => ({
    scenario,
    setupError: null,
    samples: Array.from({ length: DEFAULT_RUNS }, (_, index) => ({ index, ok: true, timedOut: false, wallMs: 1 })),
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
  }));
  return {
    commitInfo: {
      commit: '0123456789abcdef0123456789abcdef01234567',
      exitCode: 0,
    },
    scenarios,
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

function selfTest() {
  const checks = [];
  const check = (name, fn) => {
    try {
      fn();
      checks.push({ name, ok: true });
    } catch (error) {
      checks.push({ name, ok: false, error: String(error?.message || error) });
    }
  };
  check('percentile nearest-rank and denominator conservation', () => {
    const summary = summarizeWallClock([10, 20, 30, 40, 50], { failed: 1, timedOut: 1 });
    assert(summary.attempts === 5 && summary.success === 3 && summary.fail === 1 && summary.timeout === 1,
      `unexpected counters: ${JSON.stringify(summary)}`);
    assert(summary.p50Ms === 30 && summary.p95Ms === 50 && summary.maxMs === 50,
      `unexpected quantiles: ${JSON.stringify(summary)}`);
    assert(summary.success + summary.fail + summary.timeout === summary.attempts,
      'denominator conservation failed');
    const withInvalid = summarizeWallClock([10, Number.NaN, 30], {});
    assert(withInvalid.attempts === 3 && withInvalid.nonFiniteWallSamples === 1,
      'non-finite sample was dropped from attempts');
  });
  check('argument validation honors --runs >= 30', () => {
    const parsed = parseArgs(['--json', '--runs', '31', '--self-test']);
    assert(parsed.json === true && parsed.runs === 31 && parsed.selfTest === true, 'valid args parsed incorrectly');
    for (const badArgs of [['--runs', '29'], ['--runs'], ['--scenario', 'missing'], ['--unknown']]) {
      let rejected = false;
      try { parseArgs(badArgs); } catch (error) { rejected = error?.code === 'INVALID_ARGS'; }
      assert(rejected, `bad args were not rejected: ${JSON.stringify(badArgs)}`);
    }
  });
  check('deterministic artifact hashes are stable', () => {
    const first = buildRecipeArtifact();
    const second = buildRecipeArtifact();
    assert(JSON.stringify(first) === JSON.stringify(second), 'artifact compile is not deterministic');
    assert(first.steps.length >= 2, 'artifact unexpectedly has too few steps');
  });
  check('command formatting quotes paths with spaces', () => {
    const line = formatCommandLine('node binary', ['a b.mjs', '--runs', '30']);
    assert(line.includes('"node binary"') || line.includes("'node binary'"), `executable not quoted: ${line}`);
    assert(line.includes('"a b.mjs"') || line.includes("'a b.mjs'"), `script path not quoted: ${line}`);
    assert(line.endsWith('--runs 30'), `simple args were altered: ${line}`);
    assert(formatCommandLine('node', ['scripts/a.mjs']) === 'node scripts/a.mjs',
      'simple command line was unnecessarily quoted');
  });
  check('residual process detection sees ProcessWrap resources', () => {
    const clean = inspectResidualProcesses(['TTYWrap', 'PipeWrap']);
    assert(clean.count === 0 && clean.names.length === 0, `clean resources misclassified: ${JSON.stringify(clean)}`);
    const child = inspectResidualProcesses(['TTYWrap', 'ProcessWrap']);
    assert(child.count === 1 && child.names[0] === 'ProcessWrap',
      `child process resource missed: ${JSON.stringify(child)}`);
  });
  check('clean gate passes', () => {
    const gate = evaluateBaselineGate(makeSelfTestGateFixture());
    assert(gate.ok === true && gate.exitCode === 0 && gate.failures.length === 0,
      `clean gate failed: ${JSON.stringify(gate)}`);
  });
  check('non-clean gate conditions all fail closed', () => {
    const mutations = [
      ['fail', fixture => { fixture.scenarios[0].metrics.fail = 1; fixture.scenarios[0].metrics.success = 29; fixture.scenarios[0].command.exitCode = 1; }],
      ['timeout', fixture => { fixture.scenarios[0].metrics.timeout = 1; fixture.scenarios[0].metrics.success = 29; fixture.scenarios[0].command.exitCode = 1; }],
      ['lease residue', fixture => { fixture.scenarios[0].leaseCleanup.residue = ['browser__x.lease.json']; fixture.scenarios[0].leaseCleanup.ok = false; }],
      ['lease sweep error', fixture => { fixture.scenarios[0].leaseCleanup.sweep.error = 'sweep failed'; fixture.scenarios[0].leaseCleanup.ok = false; }],
      ['scenario cleanup failure', fixture => { fixture.scenarios[0].cleanup.ok = false; fixture.scenarios[0].cleanup.errors = [{ phase: 'remove', message: 'boom' }]; }],
      ['temporary root residue', fixture => { fixture.cleanup.absent = false; fixture.cleanup.residue = ['warm']; fixture.cleanup.ok = false; }],
      ['residual process', fixture => { fixture.residualProcesses = 1; }],
      ['git commit invalid', fixture => { fixture.commitInfo = { commit: null, exitCode: 1 }; }],
      ['attempts mismatch', fixture => { fixture.scenarios[0].metrics.attempts = 29; }],
      ['counter conservation broken', fixture => { fixture.scenarios[0].metrics.success = 28; }],
      ['recorded sample failure', fixture => { fixture.scenarios[0].samples[0] = { index: 0, ok: false, timedOut: false, wallMs: 1 }; }],
      ['recorded sample timeout', fixture => { fixture.scenarios[0].samples[0] = { index: 0, ok: false, timedOut: true, wallMs: 1 }; }],
      ['scenario command non-zero', fixture => { fixture.scenarios[0].command.exitCode = 1; }],
      ['required scenario missing', fixture => { fixture.requiredScenarios = [...fixture.requiredScenarios, 'extra']; }],
    ];
    for (const [label, mutate] of mutations) {
      const fixture = makeSelfTestGateFixture();
      mutate(fixture);
      const gate = evaluateBaselineGate(fixture);
      assert(gate.ok === false && gate.exitCode === 1,
        `gate did not fail for ${label}: ${JSON.stringify(gate)}`);
    }
  });
  const failed = checks.filter(item => !item.ok).length;
  return { ok: failed === 0, checks, count: checks.length, failed };
}

function renderHumanOutput(payload) {
  const lines = [
    `commit: ${payload.commit.commit || '(unknown)'}`,
    `node: ${payload.environment.node}`,
    `os: ${payload.environment.os.type} ${payload.environment.os.release} ${payload.environment.os.arch}`,
    `runs: ${payload.params.runs}`,
    `command: ${payload.command.commandLine}`,
    `exit: ${payload.command.exitCode}`,
  ];
  for (const scenario of payload.scenarios) {
    lines.push(
      `scenario ${scenario.scenario}: attempts=${scenario.metrics.attempts} success=${scenario.metrics.success} fail=${scenario.metrics.fail} timeout=${scenario.metrics.timeout} p50=${scenario.metrics.p50Ms}ms p95=${scenario.metrics.p95Ms}ms max=${scenario.metrics.maxMs}ms`,
    );
  }
  lines.push(`ok: ${payload.summary.ok}`);
  for (const failure of payload.summary.failures) lines.push(`failure: ${failure}`);
  return `${lines.join('\n')}\n`;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(
      'Usage: node scripts/okr-recipe-latency-baseline.mjs [--json] [--runs N] [--scenario NAME] [--self-test] [--help]\n',
    );
    return 0;
  }
  if (options.selfTest) {
    const result = selfTest();
    const exitCode = result.ok ? 0 : 1;
    const selfTestArgs = [SCRIPT_PATH, '--self-test'];
    process.stdout.write(
      `${JSON.stringify({
        taskId: 'AAP-OKR-RECIPE-01',
        mode: 'self-test',
        ok: result.ok,
        checks: result.checks,
        count: result.count,
        failed: result.failed,
        command: {
          executable: process.execPath,
          argv: selfTestArgs,
          commandLine: formatCommandLine(process.execPath, selfTestArgs),
          cwd: process.cwd(),
          exitCode,
        },
        exitCode,
      }, null, 2)}\n`,
    );
    return exitCode;
  }

  const startedAt = new Date().toISOString();
  const totalStarted = performance.now();
  const commitInfo = runGitRevParse();
  const selectedScenarios = options.scenario ? [options.scenario] : [...SCENARIOS];
  const scenarios = [];
  const setupErrors = [];
  let tempRoot = null;
  try {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'aap-okr-recipe-latency-'));
  } catch (error) {
    const info = toErrorInfo(error, 'mkdtemp');
    setupErrors.push(info);
  }

  if (tempRoot) {
    for (const scenario of selectedScenarios) {
      try {
        scenarios.push(await runScenario({
          scenario,
          runs: options.runs,
          timeoutMs: DEFAULT_TIMEOUT_MS,
          tempRoot,
        }));
      } catch (error) {
        const info = toErrorInfo(error, 'scenario');
        setupErrors.push({ ...info, message: `${scenario}: ${info.message}` });
        scenarios.push({
          scenario,
          setupError: info,
          samples: [],
          metrics: summarizeWallClock([], {}),
          leaseCleanup: {
            sweep: { active: [], stale: [], cleaned: [], error: info.message },
            residue: [],
            directoryAbsent: false,
            ok: false,
          },
          cleanup: {
            dataDirectoryAbsent: false,
            leaseDirectoryAbsent: false,
            errors: [info],
            ok: false,
          },
          command: {
            executable: process.execPath,
            argv: [SCRIPT_PATH, '--runs', String(options.runs), '--scenario', scenario],
            commandLine: formatCommandLine(process.execPath, [SCRIPT_PATH, '--runs', String(options.runs), '--scenario', scenario]),
            cwd: REPO_ROOT,
            exitCode: 1,
          },
        });
      }
    }
  }

  const cleanupErrors = [];
  let tempRootRemoval = null;
  if (tempRoot) {
    tempRootRemoval = await removePathAndVerify(tempRoot);
    if (!tempRootRemoval.ok) {
      cleanupErrors.push({
        phase: 'remove_temp_root',
        code: tempRootRemoval.errorCode,
        message: tempRootRemoval.error,
      });
    }
  }
  const tempRootState = tempRoot ? await inspectPath(tempRoot) : { exists: false, absent: true, error: null };
  let residue = [];
  let residueError = null;
  if (tempRoot && tempRootState.exists === true) {
    try {
      residue = (await readdir(tempRoot)).sort();
    } catch (error) {
      residueError = toErrorInfo(error, 'read_temp_residue');
      cleanupErrors.push(residueError);
    }
  } else if (tempRoot && tempRootState.exists === null) {
    cleanupErrors.push({
      phase: 'inspect_temp_root',
      code: tempRootState.errorCode,
      message: tempRootState.error,
    });
  }
  const topCleanup = {
    tempRoot,
    removed: tempRootRemoval ? tempRootRemoval.ok : false,
    absent: tempRoot ? tempRootState.absent === true : false,
    residue,
    errors: cleanupErrors,
    ok: Boolean(tempRoot)
      && Boolean(tempRootRemoval?.ok)
      && tempRootState.absent === true
      && residue.length === 0
      && cleanupErrors.length === 0,
  };

  const residual = inspectResidualProcesses();
  const gate = evaluateBaselineGate({
    commitInfo,
    scenarios,
    cleanup: topCleanup,
    residualProcesses: residual.count,
    runs: options.runs,
    requiredScenarios: selectedScenarios,
    setupErrors,
  });
  const exitCode = gate.exitCode;
  const actualArgv = [...process.argv];
  const actualExecutable = actualArgv[0] || process.execPath;
  const payload = {
    taskId: 'AAP-OKR-RECIPE-01',
    title: 'Deterministic recipe replay latency offline baseline',
    startedAt,
    finishedAt: new Date().toISOString(),
    totalDurationMs: roundMs(performance.now() - totalStarted),
    commit: commitInfo,
    environment: {
      ...nodeAndOs(),
      cwd: process.cwd(),
      repoRoot: REPO_ROOT,
      tempRoot,
      temporaryRootAbsent: tempRootState.absent === true,
      activeResources: residual.activeResources,
      externalNetworkRequests: 0,
      modelRequests: 0,
      browserOrDesktopBenchmarkRun: false,
      note: 'Offline in-process Hub fast-path, temporary SQLite state-kernel, and cross-process lease fixtures; no paid model, browser, desktop helper, or remote network calls.',
    },
    params: {
      runs: options.runs,
      minimumRuns: MIN_RUNS,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      concurrency: 1,
      json: options.json,
      selfTest: options.selfTest,
      selectedScenario: options.scenario,
      scenarios: selectedScenarios,
      availableScenarios: [...SCENARIOS],
      rawArgv: argv,
      sampleSelection: 'nearest-rank P50/P95/max over every scheduled attempt; failures and timeouts stay in the denominator',
      wallClockScope: 'Sample wall-clock includes lease acquisition/release, fixture setup, replay/reentry, verification, and per-sample cleanup; it excludes scenario-level lease sweep and final temporary-root removal.',
    },
    command: {
      executable: actualExecutable,
      argv: actualArgv,
      commandLine: formatCommandLine(actualExecutable, actualArgv.slice(1)),
      cwd: process.cwd(),
      exitCode,
    },
    scenarios,
    summary: {
      ok: gate.ok,
      exitCode,
      failures: gate.failures,
      scenarioCount: scenarios.length,
      expectedScenarioCount: gate.expectedScenarioCount,
      attempts: scenarios.reduce((sum, scenario) => sum + (scenario.metrics?.attempts || 0), 0),
      success: scenarios.reduce((sum, scenario) => sum + (scenario.metrics?.success || 0), 0),
      fail: scenarios.reduce((sum, scenario) => sum + (scenario.metrics?.fail || 0), 0),
      timeout: scenarios.reduce((sum, scenario) => sum + (scenario.metrics?.timeout || 0), 0),
      leaseCleanupOk: scenarios.length > 0 && scenarios.every(scenario => scenario.leaseCleanup?.ok === true),
      cleanupOk: topCleanup.ok && scenarios.every(scenario => scenario.cleanup?.ok === true),
      residue,
      residueClean: topCleanup.absent && residue.length === 0 && cleanupErrors.length === 0,
      residualProcesses: residual.count,
      residualProcessNames: residual.names,
      commitValid: gate.commitValid,
    },
    gate,
  };

  process.stdout.write(options.json ? `${JSON.stringify(payload)}\n` : renderHumanOutput(payload));
  if (!gate.ok) {
    for (const failure of gate.failures) process.stderr.write(`BASELINE_FAILED ${failure}\n`);
  }
  return exitCode;
}

const isDirectEntry = (() => {
  try {
    return process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH;
  } catch {
    return false;
  }
})();

if (isDirectEntry) {
  main().then(code => {
    process.exitCode = code;
  }).catch(error => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exitCode = 1;
  });
}
