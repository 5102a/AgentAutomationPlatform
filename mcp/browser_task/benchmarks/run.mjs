#!/usr/bin/env node
/**
 * AAP Browser Use 设备无关、多维度前端端到端回归运行器（支持任务间并行 + Pass@K 验收 + 80% 效率底线门禁）。
 * 用法：
 *   node mcp/browser_task/benchmarks/run.mjs --validate-only
 *   node mcp/browser_task/benchmarks/run.mjs --check-baseline --update-baseline
 *   node mcp/browser_task/benchmarks/run.mjs --pass-k 2/3 --concurrency 6 --check-baseline --update-baseline
 *   node mcp/browser_task/benchmarks/run.mjs --ids F06 --attempts 1 --min-passes 1
 *   node mcp/browser_task/benchmarks/run.mjs --tasks ./frontend-work-tasks.json --visual-fidelity high --report ./report.json
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { resolveBrowserConfigPath } from '../../shared/aap-paths.mjs';
import { resolveSharedGatewayAuthToken } from '../../shared/gateway-auth.mjs';
import { selectRegularSuite } from './regular-rotation.mjs';
import { runMobileAttempt } from './mobile-web.mjs';
import { DEFAULT_MODEL, resolveGatewayConfig, resolveSubprocessCommand } from '../platform.mjs';
import { probeNativeProvider } from '../stagehand-native-client.mjs';
import { nativeFiles, readState } from '../stagehand-native-state.mjs';
import {
  computeProtocolScorecard,
  computeTrialMetrics,
  estimateUsageCostUsd,
  evaluateTaskExpectations,
  evaluateWithMultimodalJudge,
  resolveEvalDimension,
  resolveTaskGate,
  selectProtocolAwards,
  sumUsage,
  validateTaskGateMetadata,
} from './eval-graders.mjs';
import { DEFAULT_REGISTRY_PATH, getTrackTierIds } from './eval-lifecycle.mjs';
import { startFrontendFixtures } from './frontend-fixtures.mjs';
import { startCompositeFrontendFixtures, startFrontendQaHardFixtures } from './frontend-qa-hard-fixtures.mjs';
import { startFrontendQaSpaFixtures } from './frontend-qa-spa-fixtures.mjs';
import { startFrontendQaWave2Fixtures } from './frontend-qa-wave2-fixtures.mjs';
import { startFrontendQaWave3Fixtures } from './frontend-qa-wave3-fixtures.mjs';
import { startFrontendWorkFixtures } from './frontend-work-fixtures.mjs';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(BENCH_DIR, '..');
const REPO_ROOT = path.resolve(BENCH_DIR, '../../..');
const TASKS_FILE = path.join(BENCH_DIR, 'tasks.json');
const PROTOCOL_FILE = path.join(BENCH_DIR, 'eval-protocol.json');
const BASELINE_FILE = path.join(BENCH_DIR, 'baseline.json');
const ENTRY = path.join(ROOT, 'aap-browser.mjs');

const VALID_COMPLEXITIES = new Set(['low', 'medium', 'high']);

export function validateBenchmarkRegistry(registry) {
  const errors = [];
  const seenIds = new Set();
  const seenSets = new Set();
  const maxJaccard = registry.dedupPolicy?.maxSameModeJaccard ?? 0.79;
  const taxonomy = registry.taxonomy ?? null;
  const tasks = Array.isArray(registry.tasks) ? registry.tasks : [];
  if (tasks.length === 0) errors.push('tasks.json must contain at least one task.');

  for (const task of tasks) {
    if (!task.id || seenIds.has(task.id)) errors.push(`Duplicate or missing task id: ${task.id}`);
    seenIds.add(task.id);
    const gateCheck = validateTaskGateMetadata(task);
    if (!gateCheck.ok) errors.push(...gateCheck.errors);
    if (taxonomy) {
      if (!task.category || !taxonomy[task.category]) {
        errors.push(`Task ${task.id} has unknown category: ${task.category}`);
      } else if (!task.subcategory || !taxonomy[task.category].subcategories?.[task.subcategory]) {
        errors.push(`Task ${task.id} has unknown subcategory "${task.subcategory}" under category "${task.category}"`);
      }
      if (!VALID_COMPLEXITIES.has(task.complexity)) {
        errors.push(`Task ${task.id} must declare complexity in low|medium|high (got ${task.complexity})`);
      }
    }
    if (!Array.isArray(task.dimensions) || task.dimensions.length === 0) {
      errors.push(`Task ${task.id} must declare non-empty dimensions.`);
      continue;
    }
    const sortedKey = `${task.mode}:${[...new Set(task.dimensions)].sort().join(',')}`;
    if (seenSets.has(sortedKey)) errors.push(`Task ${task.id} has duplicate dimension set: ${sortedKey}`);
    seenSets.add(sortedKey);
  }

  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i];
      const b = tasks[j];
      if (a.mode !== b.mode) continue;
      const setA = new Set(a.dimensions);
      const setB = new Set(b.dimensions);
      const inter = [...setA].filter(d => setB.has(d)).length;
      const union = new Set([...setA, ...setB]).size;
      const jaccard = union > 0 ? inter / union : 0;
      if (jaccard > maxJaccard) {
        errors.push(`Tasks ${a.id} and ${b.id} overlap too much in dimensions (Jaccard=${jaccard.toFixed(2)} > ${maxJaccard}).`);
      }
    }
  }

  const allDimensions = [...new Set(tasks.flatMap(t => t.dimensions ?? []))].sort();
  let matrixCoverage = null;
  if (taxonomy) {
    const missingSlots = [];
    let totalSlots = 0;
    for (const [cat, info] of Object.entries(taxonomy)) {
      for (const sub of Object.keys(info.subcategories ?? {})) {
        for (const comp of VALID_COMPLEXITIES) {
          totalSlots++;
          const hit = tasks.some(t => t.category === cat && t.subcategory === sub && t.complexity === comp);
          if (!hit) missingSlots.push(`${cat}/${sub}/${comp}`);
        }
      }
    }
    matrixCoverage = {
      coveredSlots: totalSlots - missingSlots.length,
      totalSlots,
      missingSlots,
    };
  }
  return { ok: errors.length === 0, errors, taskCount: tasks.length, dimensionCount: allDimensions.length, ...(matrixCoverage ? { matrixCoverage } : {}), allDimensions };
}

export function evaluateEfficiency(result, baselineEntry, policy = {}) {
  const minRatio = policy.minEfficiencyRatio ?? 0.8;
  const jitterMs = policy.minJitterAllowanceMs ?? 1500;
  if (!baselineEntry || !result.ok) return { ratio: null, withinFloor: result.ok, maxAllowedMs: null };
  const bestMs = baselineEntry.bestElapsedMs;
  const maxAllowedMs = Math.round(Math.max(bestMs / minRatio, bestMs + jitterMs));
  const rawRatio = bestMs / Math.max(1, result.elapsedMs);
  const ratio = Math.round(Math.min(1.5, rawRatio) * 1000) / 1000;
  return { ratio, withinFloor: result.elapsedMs <= maxAllowedMs, bestMs, maxAllowedMs };
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export function percentile(values, p = 95) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

// Attempt 1 is the first scheduled trial, not the first one to finish.
// Time parallel retries by wall clock, never by adding overlapping durations.
export function evaluateAttemptGate(results, baseline, config, policy = {}) {
  const first = results.map(r => r.attempts?.[0]);
  const reference = results.map(r => baseline.tasks?.[r.id]);
  const reasons = [];
  const mismatches = Object.keys(config).filter(key =>
    baseline.config?.[key] !== undefined && baseline.config[key] !== config[key]);
  if (mismatches.length) reasons.push('configuration:' + mismatches.join(','));
  const validTime = value => Number.isFinite(value) && value >= 0;
  const legacy = reference.some(r => !validTime(r?.firstAttemptMs) || !validTime(r?.endToEndMs))
    || Object.keys(config).some(key => baseline.config?.[key] === undefined);
  const firstAttemptRate = results.length ? first.filter(a => a?.ok).length / results.length : null;
  const minFirstAttemptRate = policy.minFirstAttemptRate ?? 0.95;
  if (firstAttemptRate === null || firstAttemptRate < minFirstAttemptRate) reasons.push('first_attempt_rate');
  if (!results.length || first.some(a => !validTime(a?.elapsedMs)) || results.some(r => !validTime(r.endToEndMs))) {
    reasons.push('missing_timing');
  }
  const firstAttemptP95Ms = percentile(first.map(a => a?.elapsedMs).filter(validTime));
  const endToEndP95Ms = percentile(results.map(r => r.endToEndMs).filter(validTime));
  const referenceFirst = reference.map(r => r?.firstAttemptMs ?? r?.bestElapsedMs);
  const referenceTotal = reference.map(r => r?.endToEndMs);
  const checkTail = (label, elapsedMs, times) => {
    const bestElapsedMs = percentile(times);
    if (!evaluateEfficiency({ ok: true, elapsedMs }, { bestElapsedMs }, policy).withinFloor) reasons.push(label);
  };
  if (!reference.length || !referenceFirst.every(validTime)) reasons.push('missing_baseline');
  else if (!mismatches.length) {
    checkTail('first_attempt_p95', firstAttemptP95Ms, referenceFirst);
    if (referenceTotal.every(validTime)) checkTail('end_to_end_p95', endToEndP95Ms, referenceTotal);
  }
  return { passed: reasons.length === 0, reasons, legacy, minFirstAttemptRate, firstAttemptRate, firstAttemptP95Ms, endToEndP95Ms };
}

// Keep historical speed checks on matched IDs only. New cases still count
// for correctness, first-attempt reliability and their own published latency.
export function evaluateRegularGate(results, baseline, config, policy = {}, rotation, pendingBaselineIds = []) {
  const newIds = new Set([...rotation.mobile, ...rotation.added]);
  const declaredPending = new Set(pendingBaselineIds);
  const pending = results.filter(r => (newIds.has(r.id) || declaredPending.has(r.id)) && !baseline.tasks?.[r.id]);
  if (!pending.length) return evaluateAttemptGate(results, baseline, config, policy);
  const matched = results.filter(r => !pending.includes(r));
  const overall = evaluateAttemptGate(results, baseline, config, policy);
  const historical = matched.length ? evaluateAttemptGate(matched, baseline, config, policy) : null;
  const reasons = [...new Set([...overall.reasons.filter(r => r !== 'missing_baseline'), ...(historical?.reasons || [])])];
  return { ...overall, passed: !reasons.length, reasons, historical,
    baselineCompared: matched.length, pendingBaseline: pending.map(t => t.id) };
}

export function summarizeGroups(results, rotation) {
  const mobile = new Set(rotation.mobile), added = new Set(rotation.added);
  const groups = { original: [], mobile: [], newWeb: [] };
  for (const r of results) groups[mobile.has(r.id) ? 'mobile' : added.has(r.id) ? 'newWeb' : 'original'].push(r);
  return Object.fromEntries(Object.entries(groups).map(([name, tasks]) => [name, {
    total: tasks.length, passed: tasks.filter(t => t.ok).length,
    firstAttemptPassed: tasks.filter(t => t.attempts[0]?.ok).length,
    firstAttemptP95Ms: percentile(tasks.map(t => t.attempts[0]?.elapsedMs).filter(Number.isFinite)),
    endToEndP95Ms: percentile(tasks.map(t => t.endToEndMs).filter(Number.isFinite)),
    modelRequests: tasks.flatMap(t => t.attempts).reduce((n, a) => n + (a.modelRequests ?? 0), 0),
    failedIds: tasks.filter(t => !t.ok).map(t => t.id),
  }]));
}

function createSemaphore(limit) {
  if (!limit || limit <= 0) return async fn => fn();
  let active = 0;
  const queue = [];
  return async fn => {
    if (active >= limit) {
      await new Promise(resolve => queue.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      const next = queue.shift();
      if (next) next();
    }
  };
}

// Monday 00:00 UTC is the boundary. The seed printed in the report replays
// a period even when runs cross time zones or are inspected months later.
export function regularSeed(timestamp = Date.now()) {
  return String(Math.floor((timestamp - Date.UTC(1970, 0, 5)) / 604800000));
}

export function parseCliArgs(argv) {
  const opts = {
    validateOnly: false,
    regular: null,
    seed: null,
    ids: null,
    category: null,
    subcategory: null,
    complexity: null,
    suiteTrack: null,
    suiteTier: null,
    suiteRegistryFile: DEFAULT_REGISTRY_PATH,
    session: 'existing',
    timeoutMs: 180_000,
    updateBaseline: false,
    resetBaseline: false,
    checkBaseline: false,
    clearLocks: true,
    concurrency: null,
    heavyConcurrency: null,
    providers: 'auto',
    attempts: 3,
    minPasses: 2,
    trials: null,
    earlyStop: true,
    protocolFile: PROTOCOL_FILE,
    visualFidelity: null,
    reportFile: null,
    judgeModel: null,
    judgeGatewayUrl: null,
    judgeAuthTokenEnv: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--regular' || arg === '--seed') {
      const value = argv[++i]?.trim();
      if (!value || value.startsWith('--')) throw Error('Missing value for ' + arg);
      if (arg === '--seed') opts.seed = value;
      else opts.regular = value;
    } else if (arg === '--validate-only') opts.validateOnly = true;
    else if (arg === '--update-baseline') opts.updateBaseline = true;
    else if (arg === '--reset-baseline') opts.resetBaseline = true;
    else if (arg === '--check-baseline') opts.checkBaseline = true;
    else if (arg === '--no-clear-locks') opts.clearLocks = false;
    else if (arg === '--ids' && argv[i + 1]) opts.ids = argv[++i].split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    else if (arg === '--category' && argv[i + 1]) opts.category = argv[++i].trim();
    else if (arg === '--subcategory' && argv[i + 1]) opts.subcategory = argv[++i].trim();
    else if (arg === '--complexity' && argv[i + 1]) opts.complexity = argv[++i].trim().toLowerCase();
    else if (arg === '--suite-track' && argv[i + 1]) opts.suiteTrack = argv[++i].trim();
    else if (arg === '--suite-tier' && argv[i + 1]) opts.suiteTier = argv[++i].trim().toLowerCase();
    else if (arg === '--suite-registry' && argv[i + 1]) opts.suiteRegistryFile = path.resolve(argv[++i]);
    else if (arg === '--session' && argv[i + 1]) opts.session = argv[++i];
    else if (arg === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = Number(argv[++i]) || 180_000;
    else if (arg === '--concurrency' && argv[i + 1]) opts.concurrency = Math.max(1, Number(argv[++i]) || 16);
    else if (arg === '--heavy-concurrency' && argv[i + 1]) opts.heavyConcurrency = Math.max(1, Math.min(8, Number(argv[++i]) || 2));
    else if (arg === '--providers' && argv[i + 1]) opts.providers = argv[++i].trim();
    else if (arg === '--attempts' && argv[i + 1]) opts.attempts = Math.max(1, Number(argv[++i]) || 3);
    else if (arg === '--min-passes' && argv[i + 1]) opts.minPasses = Math.max(1, Number(argv[++i]) || 2);
    else if (arg === '--trials' && argv[i + 1]) {
      const n = Math.max(1, Math.floor(Number(argv[++i]) || 3));
      opts.trials = n;
      opts.attempts = n;
      opts.minPasses = n;
      opts.earlyStop = false;
    }
    else if (arg === '--no-early-stop') opts.earlyStop = false;
    else if (arg === '--protocol-spec' && argv[i + 1]) opts.protocolFile = path.resolve(argv[++i]);
    else if (arg === '--pass-k' && argv[i + 1]) {
      const m = String(argv[++i]).match(/^(\d+)\s*\/\s*(\d+)$/);
      if (m) {
        opts.minPasses = Math.max(1, Number(m[1]));
        opts.attempts = Math.max(opts.minPasses, Number(m[2]));
      }
    }
    // 允许指向另一份任务注册表（例如针对具体业务站点的专用压测集），
    // 这样同一套运行器、同一套 Pass@K 与效率门禁可以复用到真实站点上。
    else if (arg === '--tasks' && argv[i + 1]) opts.tasksFile = path.resolve(argv[++i]);
    else if (arg === '--visual-fidelity' && argv[i + 1]) opts.visualFidelity = argv[++i].trim().toLowerCase() === 'high' ? 'high' : 'standard';
    else if (arg === '--report' && argv[i + 1]) opts.reportFile = path.resolve(argv[++i]);
    else if (arg === '--judge-model' && argv[i + 1]) opts.judgeModel = argv[++i].trim();
    else if (arg === '--judge-gateway-url' && argv[i + 1]) opts.judgeGatewayUrl = argv[++i].trim();
    else if (arg === '--judge-auth-token-env' && argv[i + 1]) opts.judgeAuthTokenEnv = argv[++i].trim();
  }
  opts.minPasses = Math.min(opts.minPasses, opts.attempts);
  return opts;
}

function withAttemptTag(urlStr, attemptIndex, addTag, runNonce = '') {
  if (!addTag) return urlStr;
  try {
    const u = new URL(urlStr);
    u.searchParams.set('_aap_try', String(attemptIndex + 1));
    if (runNonce) u.searchParams.set('_aap_run', runNonce);
    return u.toString();
  } catch {
    return urlStr;
  }
}

function createProviderPool(providerNames = []) {
  const inflight = new Map(providerNames.map(name => [name, 0]));
  return {
    names: [...providerNames],
    acquire(explicitProvider) {
      if (explicitProvider || providerNames.length <= 1) return { provider: explicitProvider, release: () => {} };
      let chosen = providerNames[0];
      let minLoad = inflight.get(chosen) ?? 0;
      for (const name of providerNames) {
        const load = inflight.get(name) ?? 0;
        if (load < minLoad) {
          minLoad = load;
          chosen = name;
        }
      }
      inflight.set(chosen, minLoad + 1);
      let released = false;
      return {
        provider: chosen,
        release() {
          if (released) return;
          released = true;
          inflight.set(chosen, Math.max(0, (inflight.get(chosen) ?? 1) - 1));
        },
      };
    },
  };
}

// Tool time includes snapshots and waits. Keep overlapping measurements separate and never copy tool payloads.
export function attemptTimings(timings) {
  if (!timings) return {};
  const browser = timings.browser;
  const tools = browser?.tools ?? [];
  const connect = browser?.connect ?? timings;
  const sum = get => tools.reduce((total, tool) => total + (get(tool) ?? 0), 0);
  const values = {
    connectMs: connect.nativeConnectMs,
    navigationMs: connect.gotoMs == null ? undefined : connect.gotoMs + sum(t => t.navigationWaitMs),
    modelMs: timings.model?.totalMs,
    toolsMs: browser?.toolsTotalMs,
    snapshotMs: tools.length ? sum(t => ['snapshot', 'preflight_snapshot'].includes(t.tool) ? t.totalMs : t.snapshotMs) : timings.snapshotMs,
    actionMs: tools.some(t => t.actionMs != null) ? sum(t => t.actionMs) : timings.batchMs,
    settleMs: tools.some(t => t.settleMs != null) ? sum(t => t.settleMs) : timings.waitMs,
    cleanupMs: timings.tabCleanupMs,
  };
  return Object.fromEntries(Object.entries(values).filter(([, value]) => Number.isFinite(value) && value >= 0));
}

async function runSingleAttempt(executor, task, fixtureServer, opts, baselineEntry, efficiencyPolicy, attemptIndex, uploadSamples, providerPool, candidate, judgeConfig) {
  const t0 = Date.now();
  const baseStartUrl = fixtureServer
    ? task.startUrl.replaceAll('{{FIXTURE_ORIGIN}}', fixtureServer.origin)
    : task.startUrl;
  const runNonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const startUrl = withAttemptTag(baseStartUrl, attemptIndex, task.mode !== 'readonly' && !task.tool, runNonce);
  const goalText = typeof task.goal === 'string' && uploadSamples
    ? task.goal
      .replaceAll('{{UPLOAD_SAMPLE_FILE}}', uploadSamples.txt || '')
      .replaceAll('{{UPLOAD_SAMPLE_JSON}}', uploadSamples.json || '')
    : task.goal;
  const toolName = task.tool || 'browser_task';
  const useIsolated = Boolean(task.parallel) || opts.session === 'isolated' || Boolean(task.mobileScenario && !task.requiresPaired);
  const effectiveVisualFidelity = task.visualFidelity || candidate?.visualFidelity || opts.visualFidelity || undefined;
  const resolvedRefImages = Array.isArray(task.referenceImages)
    ? task.referenceImages.map(raw => {
        let replaced = String(raw);
        if (fixtureServer?.designMockupPngPath) {
          replaced = replaced.replaceAll('{{DESIGN_MOCKUP_PNG}}', fixtureServer.designMockupPngPath);
        }
        if (fixtureServer?.mockups && typeof fixtureServer.mockups === 'object') {
          for (const [key, filePath] of Object.entries(fixtureServer.mockups)) {
            if (filePath) replaced = replaced.replaceAll(`{{${key}}}`, filePath);
          }
        }
        return path.isAbsolute(replaced) ? replaced : path.resolve(path.dirname(opts.tasksFile ?? TASKS_FILE), replaced);
      })
    : undefined;
  // 前台抢焦任务（foreground:true）与显式指定 provider 的任务固定使用指定/默认 Profile，其余任务按最少负载动态分配到多 Profile 池
  const lease = (!useIsolated && !task.foreground && providerPool)
    ? providerPool.acquire(task.provider)
    : { provider: task.provider, release: () => {} };
  const chosenProvider = lease.provider;
  const args = toolName === 'browser_task'
    ? {
        session: useIsolated ? 'isolated' : 'existing',
        startUrl,
        goal: goalText,
        ...(!useIsolated && task.mode !== 'readonly' && {humanize: 'natural'}),
        timeoutMs: Math.min(opts.timeoutMs, 150_000),
        ...(task.mode === 'readonly' && !task.parallel ? { mode: 'readonly' } : {}),
        ...(task.guideMode ? { guideMode: task.guideMode } : {}),
        ...(task.parallel ? { parallel: task.parallel } : {}),
        ...(task.laneHeaders ? { laneHeaders: task.laneHeaders } : {}),
        ...(task.mockRoutes ? { mockRoutes: task.mockRoutes } : {}),
        ...(task.viewport ? { viewport: task.viewport } : {}),
        ...(task.colorScheme ? { colorScheme: task.colorScheme } : {}),
        ...(task.foreground ? { foreground: true } : {}),
        ...(chosenProvider ? { provider: chosenProvider } : {}),
        ...(task.dialogPolicy ? { dialogPolicy: task.dialogPolicy } : {}),
        ...(task.recordVideo ? { recordVideo: task.recordVideo } : {}),
        ...(effectiveVisualFidelity ? { visualFidelity: effectiveVisualFidelity } : {}),
        ...(resolvedRefImages?.length ? { referenceImages: resolvedRefImages } : {}),
      }
    : {
        startUrl,
        ...(chosenProvider ? { provider: chosenProvider } : {}),
        ...(task.selectors ? { selectors: task.selectors } : {}),
        ...(task.laneHeaders ? { laneHeaders: task.laneHeaders } : {}),
        ...(task.mockRoutes ? { mockRoutes: task.mockRoutes } : {}),
        ...(task.viewport ? { viewport: task.viewport } : {}),
        ...(task.colorScheme ? { colorScheme: task.colorScheme } : {}),
        ...(task.foreground ? { foreground: true } : {}),
        ...(task.dialogPolicy ? { dialogPolicy: task.dialogPolicy } : {}),
        ...(task.fullPage ? { fullPage: true } : {}),
        ...(task.clipSelector ? { clipSelector: task.clipSelector } : {}),
        ...(task.captureScreenshot !== undefined ? { captureScreenshot: task.captureScreenshot } : {}),
        ...(task.includeAudit ? { includeAudit: true } : {}),
        ...(task.spotlight ? { spotlight: true } : {}),
        ...(task.grid ? { grid: true } : {}),
      };
  try {
    let res;
    if (task.mobileScenario) {
      // Each scenario checks terminal UI state and server evidence before scoring.
      // It owns its session: never replay the entire sequence on a transport error.
      res = { structuredContent: await runMobileAttempt({
        client: executor.client, task, provider: chosenProvider, timeoutMs: opts.timeoutMs, runNonce, attemptIndex,
      }) };
    } else {
      for (let retry = 0; retry < 4; retry++) {
        res = await executor.client.callTool({ name: toolName, arguments: args }, undefined, { timeout: opts.timeoutMs });
        const errMsg = res.isError ? JSON.stringify(res.structuredContent ?? res.content ?? '') : '';
        if (!res.isError || !errMsg.includes('Too many browser tasks')) break;
        await new Promise(r => setTimeout(r, 1500 + retry * 1000));
      }
    }
    const sc = res.structuredContent ?? {};
    const elapsedMs = Date.now() - t0;
    const evalRes = evaluateTaskExpectations(task, sc, toolName, { isError: Boolean(res.isError) });
    let ok = evalRes.ok;
    let assertError = evalRes.assertError;
    const metrics = { ...evalRes.metrics, ...(task.mobileScenario && { mobile: sc.evidence }) };
    let judgeResult = null;
    if (ok && task.expect?.rubric && judgeConfig) {
      judgeResult = await evaluateWithMultimodalJudge({
        task,
        structuredContent: sc,
        judgeConfig,
        signal: AbortSignal.timeout(60_000),
      }).catch(err => ({ ok: false, error: `Judge failed: ${String(err?.message || err).slice(0, 160)}` }));
      if (judgeResult) {
        metrics.rubric = judgeResult;
        if (!judgeResult.ok) {
          ok = false;
          assertError = judgeResult.error || `Rubric judge ratio ${judgeResult.ratio} below threshold`;
        }
      }
    }
    const usage = sc.usage ?? null;
    const costUsd = estimateUsageCostUsd(usage, candidate?.pricing);
    const eff = evaluateEfficiency({ ok, elapsedMs }, baselineEntry, efficiencyPolicy);
    return {
      attempt: attemptIndex + 1,
      startedAt: t0,
      ok,
      elapsedMs,
      timings: attemptTimings(sc.timings),
      model: sc.model ?? candidate?.model ?? null,
      modelRequests: sc.modelRequests ?? null,
      browserActions: sc.browserActions ?? null,
      toolCounts: sc.toolCounts ?? null,
      toolErrors: sc.toolErrors ?? null,
      usage,
      costUsd,
      metrics: Object.keys(metrics).length > 0 ? metrics : null,
      efficiency: eff,
      qualified: ok && (!opts.checkBaseline || !baselineEntry || eff.withinFloor !== false),
      answer: sc.answer ?? null,
      findings: sc.findings ?? null,
      screenshots: sc.screenshots ?? (sc.screenshot ? [sc.screenshot] : null),
      recording: sc.recording ?? null,
      answerPreview: typeof sc.answer === 'string'
        ? sc.answer.slice(0, 160)
        : sc.answer
          ? JSON.stringify(sc.answer).slice(0, 160)
          : sc.title || sc.url || null,
      error: res.isError ? (sc.error ?? res.content?.[0]?.text?.slice(0, 240)) : assertError,
    };
  } catch (err) {
    return {
      attempt: attemptIndex + 1,
      startedAt: t0,
      ok: false,
      elapsedMs: Date.now() - t0,
      model: candidate?.model ?? null,
      modelRequests: err?.modelRequests ?? null,
      browserActions: null,
      toolCounts: null,
      toolErrors: null,
      usage: err?.usage ?? null,
      costUsd: estimateUsageCostUsd(err?.usage, candidate?.pricing),
      metrics: err?.evidence ? {mobile: err.evidence} : null,
      efficiency: { ratio: null, withinFloor: false, maxAllowedMs: null },
      qualified: false,
      answer: null,
      findings: null,
      screenshots: null,
      recording: null,
      answerPreview: null,
      error: String(err?.message || err).slice(0, 240),
    };
  } finally {
    lease.release();
  }
}

async function runTaskPassK(executor, task, fixtureServer, opts, baselineEntry, efficiencyPolicy, withSlot, uploadSamplePath, providerPool, candidate, judgeConfig, protocolSpec) {
  const schedule = i => {
    const queuedAt = performance.now();
    return withSlot(async () => {
      const queueMs = Math.round(performance.now() - queuedAt);
      const attempt = await runSingleAttempt(executor, task, fixtureServer, opts, baselineEntry, efficiencyPolicy, i, uploadSamplePath, providerPool, candidate, judgeConfig);
      return { ...attempt, queueMs };
    });
  };
  const attempts = [];
  const needSelfSerial = Boolean(task.serialSelf) || Boolean(task.parallel) || Boolean(task.foreground);
  const allowEarlyStop = opts.earlyStop !== false;

  if (needSelfSerial) {
    // 涉及同源持久化存储或内部已多实例并行的任务，自身 K 次串行执行；正式横评（--trials）关闭早停以获得无偏 pass@1/pass@k/pass^k
    let qualifiedSoFar = 0;
    let passedSoFar = 0;
    for (let i = 0; i < opts.attempts; i++) {
      const a = await schedule(i);
      attempts.push(a);
      if (a.ok) passedSoFar++;
      if (a.qualified) qualifiedSoFar++;
      if (allowEarlyStop) {
        const remaining = opts.attempts - (i + 1);
        if (qualifiedSoFar >= opts.minPasses) break;
        if (passedSoFar + remaining < opts.minPasses) break;
        if (opts.checkBaseline && baselineEntry && qualifiedSoFar + remaining < opts.minPasses) break;
      }
    }
  } else if (!allowEarlyStop) {
    // 正式评测模式（--trials / --no-early-stop）：跑满全部 attempts 次，无截断偏差
    const batch = await Promise.all(
      Array.from({ length: opts.attempts }, (_, i) =>
        schedule(i)
      )
    );
    attempts.push(...batch);
  } else {
    // 独立无跨 Tab 状态污染的任务：首批并发跑 minPasses 次，已达 Pass@K 与效率要求即早停，
    // 仅在需要补跑（如 1/2）时才触发剩余尝试，严格等价于 Pass@K 且省去 ~33% 冗余执行。
    const firstBatchSize = Math.min(opts.minPasses, opts.attempts);
    const firstBatch = await Promise.all(
      Array.from({ length: firstBatchSize }, (_, i) =>
        schedule(i)
      )
    );
    attempts.push(...firstBatch);
    let passedSoFar = attempts.filter(a => a.ok).length;
    let qualifiedSoFar = attempts.filter(a => a.qualified).length;
    for (let i = firstBatchSize; i < opts.attempts; i++) {
      const remaining = opts.attempts - i;
      const doneOk = passedSoFar >= opts.minPasses;
      const doneQualified = !opts.checkBaseline || !baselineEntry || qualifiedSoFar >= opts.minPasses;
      if (doneOk && doneQualified) break;
      if (passedSoFar + remaining < opts.minPasses) break;
      const a = await schedule(i);
      attempts.push(a);
      if (a.ok) passedSoFar++;
      if (a.qualified) qualifiedSoFar++;
    }
  }

  const endToEndMs = Date.now() - Math.min(...attempts.map(a => a.startedAt));
  const passedAttempts = attempts.filter(a => a.ok);
  const qualifiedAttempts = attempts.filter(a => a.qualified);
  const passedCount = passedAttempts.length;
  const qualifiedCount = qualifiedAttempts.length;
  const ok = passedCount >= opts.minPasses;
  const targetK = opts.trials ?? opts.attempts;
  const earlyStopped = allowEarlyStop && attempts.length < targetK;
  const trialMetrics = computeTrialMetrics(attempts, targetK, { earlyStopped });
  const passAt1 = trialMetrics.passAt1;
  const withinFloor = !baselineEntry ? ok : qualifiedCount >= opts.minPasses;
  const repElapsedMs = median(passedAttempts.map(a => a.elapsedMs)) ?? median(attempts.map(a => a.elapsedMs));
  const repModelRequests = median(passedAttempts.map(a => a.modelRequests).filter(v => typeof v === 'number'));
  const repEff = evaluateEfficiency({ ok, elapsedMs: repElapsedMs ?? 0 }, baselineEntry, efficiencyPolicy);
  const sampleOk = passedAttempts[0];
  const sampleErr = attempts.find(a => !a.ok);
  const totalUsage = sumUsage(attempts.map(a => a.usage).filter(Boolean));
  const costs = attempts.map(a => a.costUsd).filter(v => typeof v === 'number');
  const totalCostUsd = costs.length ? Math.round(costs.reduce((s, v) => s + v, 0) * 1_000_000) / 1_000_000 : null;
  const repToolCounts = {};
  for (const a of attempts) {
    if (!a.toolCounts) continue;
    for (const [k, v] of Object.entries(a.toolCounts)) repToolCounts[k] = (repToolCounts[k] || 0) + v;
  }

  const resolvedGate = resolveTaskGate(task);

  const item = {
    id: task.id,
    ...(task.externalTaskId !== undefined ? { externalTaskId: task.externalTaskId } : {}),
    ...(task.suite ? { suite: task.suite } : {}),
    ...(task.site ? { site: task.site } : {}),
    evalDimension: resolveEvalDimension(task, protocolSpec),
    ...(resolvedGate ? { gate: resolvedGate } : {}),
    category: task.category ?? null,
    subcategory: task.subcategory ?? null,
    complexity: task.complexity ?? null,
    title: task.title,
    difficulty: task.difficulty,
    mode: task.mode,
    dimensions: task.dimensions,
    ok,
    passAt1,
    trialMetrics,
    earlyStopped,
    passK: `${passedCount}/${attempts.length} (need ${opts.minPasses})`,
    qualifiedK: `${qualifiedCount}/${attempts.length}`,
    elapsedMs: repElapsedMs,
    endToEndMs,
    modelRequests: repModelRequests,
    usage: totalUsage.input_tokens > 0 || totalUsage.output_tokens > 0 ? totalUsage : null,
    ...(totalCostUsd !== null ? { costUsd: totalCostUsd } : {}),
    ...(Object.keys(repToolCounts).length > 0 ? { toolCounts: repToolCounts } : {}),
    ...(sampleOk?.metrics || sampleErr?.metrics ? { metrics: sampleOk?.metrics ?? sampleErr?.metrics } : {}),
    efficiency: { ...repEff, withinFloor },
    attempts: attempts.map(a => ({
      attempt: a.attempt,
      timings: { queueMs: a.queueMs, ...a.timings },
      ok: a.ok,
      elapsedMs: a.elapsedMs,
      modelRequests: a.modelRequests,
      ratio: a.efficiency?.ratio ?? null,
      qualified: a.qualified,
      ...(a.usage ? { usage: a.usage } : {}),
      ...(typeof a.costUsd === 'number' ? { costUsd: a.costUsd } : {}),
      ...(a.metrics ? { metrics: a.metrics } : {}),
      ...(task.externalTaskId !== undefined && a.answer !== undefined ? { answer: a.answer } : {}),
      ...(a.error ? { error: a.error } : {}),
    })),
    answerPreview: sampleOk?.answerPreview ?? null,
    error: ok ? null : (sampleErr?.error ?? 'Pass@K threshold not met'),
    _expectRef: task.expect ?? null,
    _fullArtifacts: {
      answer: (sampleOk ?? sampleErr)?.answer ?? null,
      findings: (sampleOk ?? sampleErr)?.findings ?? null,
      screenshots: (sampleOk ?? sampleErr)?.screenshots ?? null,
      recording: (sampleOk ?? sampleErr)?.recording ?? null,
    },
  };
  const { _fullArtifacts: _omit, _expectRef: _omitExpect, ...logItem } = item;
  if (opts.suiteTier === 'holdout') {
    console.log(JSON.stringify({
      id: item.id,
      evalDimension: item.evalDimension,
      ...(item.gate ? { gate: item.gate } : {}),
      ok: item.ok,
      passK: item.passK,
      elapsedMs: item.elapsedMs,
      blindHoldout: true,
    }));
  } else {
    console.log(JSON.stringify(logItem));
  }
  return item;
}

async function discoverOnlinePairedProviders(localConfigPath, localConfig) {
  const configured = (localConfig?.browserProviders ?? []).filter(p => p.enabled !== false && p.explicitOnly !== true && p.transport === 'stagehand-native');
  if (configured.length === 0) return [];
  const probed = await Promise.all(
    configured.map(async prov => {
      const res = await probeNativeProvider({ ...prov, configFile: localConfigPath }).catch(() => ({ reachable: false }));
      return res?.reachable ? prov.name : null;
    }),
  );
  return probed.filter(Boolean);
}

async function syncNativeHostHeavyConcurrency(localConfigPath, providerNames, maxConcurrent) {
  if (!Array.isArray(providerNames) || providerNames.length === 0 || !Number.isInteger(maxConcurrent)) return [];
  const updated = [];
  await Promise.all(providerNames.map(async name => {
    try {
      const files = nativeFiles(localConfigPath, name);
      const [ep, pair] = await Promise.all([readState(files.endpoint), readState(files.pairing)]);
      if (!ep?.port || !pair?.token) return;
      const base = ep.httpUrl || `http://127.0.0.1:${ep.port}`;
      const res = await fetch(`${base}/heavy-concurrency`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${pair.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ maxConcurrent }),
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) updated.push(name);
    } catch {}
  }));
  return updated;
}

export async function loadRegistryForCli(opts) {
  if ((opts.regular || opts.seed) && (opts.tasksFile || opts.suiteTrack || opts.suiteTier)) {
    throw Error('--regular/--seed cannot be combined with --tasks or suite selection');
  }
  if (!opts.tasksFile && !opts.suiteTrack && !opts.suiteTier) {
    const [base, mobile, reserve] = await Promise.all(['tasks.json', 'mobile-web-tasks.json', 'regular-reserve.json']
      .map(async file => JSON.parse(await readFile(path.join(BENCH_DIR, file), 'utf8'))));
    const mode = opts.regular || (opts.ids ? 'all' : 'rolling');
    return selectRegularSuite({base, mobile, reserve, mode, seed: opts.seed ?? regularSeed()});
  }
  if (opts.suiteTrack && !opts.tasksFile) {
    const suiteReg = JSON.parse(await readFile(opts.suiteRegistryFile, 'utf8'));
    const tier = opts.suiteTier || 'active-eval';
    const tierIds = getTrackTierIds(suiteReg, opts.suiteTrack, tier);
    const tierIdSet = new Set(tierIds);
    const sources = suiteReg.frontendQa?.sources || [];
    const mergedTasks = [];
    for (const rel of sources) {
      const full = path.isAbsolute(rel) ? rel : path.resolve(REPO_ROOT, rel);
      const srcReg = JSON.parse(await readFile(full, 'utf8'));
      for (const t of srcReg.tasks || []) {
        if (tierIdSet.has(t.id)) mergedTasks.push(t);
      }
    }
    const order = new Map(tierIds.map((id, idx) => [id, idx]));
    mergedTasks.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    return {
      version: 1,
      suiteTrack: opts.suiteTrack,
      suiteTier: tier,
      fixtureSuite: 'frontend-composite',
      dedupPolicy: { maxSameModeJaccard: 0.79 },
      efficiencyPolicy: { minEfficiencyRatio: 0.8, minJitterAllowanceMs: 1500 },
      tasks: mergedTasks,
    };
  }
  const reg = JSON.parse(await readFile(opts.tasksFile ?? TASKS_FILE, 'utf8'));
  if (opts.suiteTier) {
    const suiteReg = await readFile(opts.suiteRegistryFile, 'utf8').then(s => JSON.parse(s)).catch(() => null);
    let tierIdSet = null;
    if (suiteReg?.frontendQa) {
      const trackIds = getTrackTierIds(suiteReg, opts.suiteTrack || 'frontend-qa', opts.suiteTier);
      tierIdSet = new Set(trackIds);
    }
    const filtered = (reg.tasks || []).filter(t =>
      (tierIdSet && tierIdSet.has(t.id))
      || (!tierIdSet && String(t.suiteTier || '').toLowerCase() === opts.suiteTier),
    );
    return { ...reg, suiteTier: opts.suiteTier, tasks: filtered };
  }
  return reg;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const opts = parseCliArgs(process.argv.slice(2));
  const registry = await loadRegistryForCli(opts);
  const check = validateBenchmarkRegistry(registry);
  if (!check.ok) {
    console.error(JSON.stringify(check, null, 2));
    process.exit(1);
  }


  let baseline = { version: 1, policy: registry.efficiencyPolicy ?? { minEfficiencyRatio: 0.8, minJitterAllowanceMs: 1500 }, tasks: {}, milestones: [] };
  try {
    baseline = JSON.parse(await readFile(BASELINE_FILE, 'utf8'));
  } catch {}

  const selected = registry.tasks.filter(t => {
    if (opts.ids && !opts.ids.includes(t.id.toUpperCase())) return false;
    if (opts.category && t.category !== opts.category) return false;
    if (opts.subcategory && t.subcategory !== opts.subcategory) return false;
    if (opts.complexity && t.complexity !== opts.complexity) return false;
    return true;
  });

  if (!selected.length) throw Error('The requested benchmark selection is empty.');
  if (opts.ids) {
    const missing = opts.ids.filter(id => !selected.some(t => t.id.toUpperCase() === id));
    if (missing.length) throw Error('Tasks outside selection: ' + missing.join(', '));
  }
  const selection = {
    ...(registry.rotation && { rotation: registry.rotation }),
    selectedIds: selected.map(t => t.id),
  };
  if (opts.validateOnly) {
    console.log(JSON.stringify({ ...check, ...selection, selectedCount: selected.length }, null, 2));
    process.exit(0);
  }
  if (opts.session === 'isolated' && selected.some(t => t.requiresPaired)) {
    throw Error('Selection includes paired touch scenarios. Supply a paired profile or select isolated case IDs.');
  }

  if (opts.clearLocks) {
    const { readdir } = await import('node:fs/promises');
    const { resolveAapLeasesDir } = await import('../../shared/aap-paths.mjs');
    const leasesDir = resolveAapLeasesDir();
    for (const f of await readdir(leasesDir).catch(() => [])) {
      if (f.startsWith('browser-op__') && f.endsWith('.lease.json')) {
        await rm(path.join(leasesDir, f), { force: true }).catch(() => {});
      }
    }
  }

  const needsFixtures = selected.some(t =>
    !t.mobileScenario && String(t.startUrl || '').includes('{{FIXTURE_ORIGIN}}')
    || (Array.isArray(t.referenceImages) && t.referenceImages.some(p => /\{\{(?:DESIGN_)?MOCKUP_[A-Z0-9_]+\}\}/.test(String(p))))
  );
  const hasFwRoute = selected.some(t => String(t.startUrl || '').includes('/fw/'));
  const hasFqaRoute = selected.some(t => String(t.startUrl || '').includes('/fqa/'));
  const hasFspRoute = selected.some(t => String(t.startUrl || '').includes('/fsp/'));
  const hasFw2Route = selected.some(t => String(t.startUrl || '').includes('/fw2/'));
  const hasFw3Route = selected.some(t => String(t.startUrl || '').includes('/fw3/'));
  const routeKinds = [hasFwRoute, hasFqaRoute, hasFspRoute, hasFw2Route, hasFw3Route].filter(Boolean).length;
  const fixtureServer = needsFixtures
    ? (registry.fixtureSuite === 'frontend-composite' || routeKinds > 1
      ? await startCompositeFrontendFixtures()
      : (registry.fixtureSuite === 'frontend-qa-wave3' || hasFw3Route
        ? await startFrontendQaWave3Fixtures()
        : (registry.fixtureSuite === 'frontend-qa-wave2' || hasFw2Route
          ? await startFrontendQaWave2Fixtures()
          : (registry.fixtureSuite === 'frontend-qa-spa' || hasFspRoute
            ? await startFrontendQaSpaFixtures()
            : (registry.fixtureSuite === 'frontend-qa-hard' || hasFqaRoute
              ? await startFrontendQaHardFixtures()
              : (registry.fixtureSuite === 'frontend-work' || hasFwRoute
                ? await startFrontendWorkFixtures()
                : await startFrontendFixtures()))))))
    : null;
  const needsUploadSample = selected.some(t => String(t.goal || '').includes('{{UPLOAD_SAMPLE_FILE}}') || String(t.goal || '').includes('{{UPLOAD_SAMPLE_JSON}}'));
  let uploadTmpDir = null;
  let uploadSamplePath = null;
  let uploadSampleJsonPath = null;
  if (needsUploadSample) {
    uploadTmpDir = await mkdtemp(path.join(tmpdir(), 'aap-bench-upload-'));
    uploadSamplePath = path.join(uploadTmpDir, 'qa-voucher.txt');
    uploadSampleJsonPath = path.join(uploadTmpDir, 'qa-meta.json');
    await writeFile(uploadSamplePath, 'AAP_UPLOAD_CONTENT_2026\nsecond-line\n', 'utf8');
    await writeFile(uploadSampleJsonPath, JSON.stringify({ env: 'qa', batch: 'B-2026' }), 'utf8');
  }

  const uploadSamples = uploadSamplePath ? { txt: uploadSamplePath, json: uploadSampleJsonPath } : null;
  const protocolSpec = await readFile(opts.protocolFile, 'utf8').then(s => JSON.parse(s)).catch(() => ({}));
  const localConfigPath = resolveBrowserConfigPath(process.env);
  const localConfig = await readFile(localConfigPath, 'utf8').then(s => JSON.parse(s)).catch(() => ({}));
  const gatewayCfg = resolveGatewayConfig(localConfig);
  const candidates = [{
    name: gatewayCfg.model || DEFAULT_MODEL,
    driver: 'l2',
    model: gatewayCfg.model || DEFAULT_MODEL,
    ...(opts.visualFidelity ? { visualFidelity: opts.visualFidelity } : {}),
  }];

  let discoveredProviders = [];
  if (opts.session !== 'isolated' && opts.providers && opts.providers !== 'single') {
    if (opts.providers === 'auto') {
      discoveredProviders = await discoverOnlinePairedProviders(localConfigPath, localConfig);
    } else {
      discoveredProviders = opts.providers.split(',').map(s => s.trim()).filter(Boolean);
    }
  }
  const requestedHeavy = opts.heavyConcurrency ?? (discoveredProviders.length > 1 ? 2 : 3);
  if (discoveredProviders.length > 0) {
    await syncNativeHostHeavyConcurrency(localConfigPath, discoveredProviders, requestedHeavy);
  }

  let judgeConfig = null;
  if (opts.judgeModel) {
    const resolvedJudge = resolveGatewayConfig({
      ...localConfig,
      model: opts.judgeModel,
      modelRoute: opts.judgeModel,
      ...(opts.judgeGatewayUrl ? { gatewayUrl: opts.judgeGatewayUrl } : {}),
    });
    const judgeToken = (opts.judgeAuthTokenEnv && process.env[opts.judgeAuthTokenEnv]?.trim())
      || await resolveSharedGatewayAuthToken({
        config: { ...localConfig, gatewayUrl: resolvedJudge.gatewayUrl },
        env: process.env,
        envKeys: ['AAP_GATEWAY_AUTH_TOKEN'],
        requireGatewayUrlForEmptyAuth: true,
      }).catch(() => '');
    judgeConfig = {
      model: resolvedJudge.route,
      gatewayUrl: resolvedJudge.gatewayUrl,
      authToken: judgeToken,
    };
  }

  const effectiveConcurrency = opts.concurrency !== null
    ? opts.concurrency
    : Math.min(42, Math.max(16, discoveredProviders.length * 3));
  const effectiveHeavyConcurrency = requestedHeavy;
  const candidateRuns = [];

  try {
    for (const candidate of candidates) {
      const suiteStart = Date.now();
      const childEnv = {
        ...process.env,
        AAP_STAGEHAND_HEAVY_CONCURRENCY: String(requestedHeavy),
        ...(candidate.visualFidelity ? { AAP_BROWSER_VISUAL_FIDELITY: candidate.visualFidelity } : {}),
      };

      let activeProviders = [...discoveredProviders];
      const client = new Client({ name: 'aap-browser-benchmarks', version: '2.2.0' });
      await client.connect(new StdioClientTransport({
        ...resolveSubprocessCommand(process.execPath, [ENTRY], {bridge: path.join(ROOT, '..', 'stdio.pyw')}),
        env: childEnv,
      }));
      if (activeProviders.length === 0 && opts.session !== 'isolated' && opts.providers === 'auto') {
        const profRes = await client.callTool({ name: 'browser_profiles', arguments: {} }).catch(() => null);
        const list = profRes?.structuredContent?.providers ?? [];
        activeProviders = list.filter(p => p.explicitOnly !== true && p.paired && p.online).map(p => p.provider);
      }
      const executor = { driver: 'l2', client };

      const providerPool = createProviderPool(activeProviders);
      const withSlot = createSemaphore(effectiveConcurrency);
      const mobileSlot = createSemaphore(1);
      const withDeviceSlot = fn => mobileSlot(() => withSlot(fn));
      let results = [];
      try {
        results = await Promise.all(
          selected.map(task =>
            runTaskPassK(executor, task, fixtureServer, opts, baseline.tasks[task.id], registry.efficiencyPolicy, task.mobileScenario ? withDeviceSlot : withSlot, uploadSamples, providerPool, candidate, judgeConfig, protocolSpec)
          )
        );
        const order = new Map(selected.map((t, idx) => [t.id, idx]));
        results.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
      } finally {
        await Promise.race([
          executor.client.close().catch(() => {}),
          new Promise(resolve => setTimeout(resolve, 5000).unref?.()),
        ]);
      }

      const wallElapsedMs = Date.now() - suiteStart;
      const passed = results.filter(r => r.ok).length;
      const firstAttemptPassed = results.filter(r => r.attempts?.[0]?.ok).length;
      const elapsedList = results.map(r => r.elapsedMs).filter(v => typeof v === 'number');
      const effRatios = results.map(r => r.efficiency?.ratio).filter(v => typeof v === 'number');
      const avgEfficiency = effRatios.length
        ? Math.round((effRatios.reduce((a, b) => a + b, 0) / effRatios.length) * 1000) / 1000
        : 1;
      const regressions = results.filter(r => r.ok && r.efficiency && r.efficiency.withinFloor === false).map(r => r.id);
      const totalUsage = sumUsage(results.map(r => r.usage).filter(Boolean));
      const costList = results.map(r => r.costUsd).filter(v => typeof v === 'number');
      const totalCostUsd = costList.length ? Math.round(costList.reduce((a, b) => a + b, 0) * 1_000_000) / 1_000_000 : null;
      const toolDistribution = {};
      for (const r of results) {
        if (!r.toolCounts) continue;
        for (const [k, v] of Object.entries(r.toolCounts)) toolDistribution[k] = (toolDistribution[k] || 0) + v;
      }

      const targetK = opts.trials ?? opts.attempts;
      const scorecard = computeProtocolScorecard(
        results.map(r => ({ ...r, expect: r._expectRef })),
        protocolSpec,
        {
          targetK,
          candidate: candidate.name,
          driver: candidate.driver,
          model: candidate.model ?? null,
          medianElapsedMs: median(elapsedList),
          p95ElapsedMs: percentile(elapsedList, 95),
          totalUsage: totalUsage.input_tokens > 0 || totalUsage.output_tokens > 0 ? totalUsage : null,
          totalCostUsd,
          toolDistribution,
        },
      );

      const byCategory = {};
      for (const r of results) {
        const cat = r.category ?? 'uncategorized';
        byCategory[cat] ??= { passed: 0, passAt1Sum: 0, total: 0, ratios: [] };
        byCategory[cat].total++;
        if (r.ok) byCategory[cat].passed++;
        byCategory[cat].passAt1Sum += (r.trialMetrics?.passAt1 ?? 0);
        if (typeof r.efficiency?.ratio === 'number') byCategory[cat].ratios.push(r.efficiency.ratio);
      }
      const categorySummary = Object.fromEntries(
        Object.entries(byCategory).map(([cat, s]) => [
          cat,
          {
            passRate: `${s.passed}/${s.total}`,
            passAt1: Math.round((s.passAt1Sum / Math.max(1, s.total)) * 10000) / 10000,
            avgEfficiency: s.ratios.length ? Math.round((s.ratios.reduce((a, b) => a + b, 0) / s.ratios.length) * 1000) / 1000 : 1,
          },
        ])
      );

      const experimentConfig = {
        model: candidate.model ?? null,
        thinking: process.env.AAP_THINKING_EFFORT?.trim() || gatewayCfg.thinking || 'disabled',
        visualFidelity: candidate.visualFidelity ?? opts.visualFidelity ?? 'standard',
        session: opts.session,
        concurrency: effectiveConcurrency,
        heavyConcurrency: effectiveHeavyConcurrency,
        passK: `${opts.minPasses}/${opts.attempts}`,
        earlyStop: opts.earlyStop,
      };
      const attemptGate = registry.rotation
        ? evaluateRegularGate(results, baseline, experimentConfig, registry.efficiencyPolicy, registry.rotation, selected.filter(t => t.baselinePending === true).map(t => t.id))
        : evaluateAttemptGate(results, baseline, experimentConfig, registry.efficiencyPolicy);
      const summary = {
        candidate: candidate.name,
        driver: candidate.driver,
        ...(candidate.model ? { model: candidate.model } : {}),
        experimentConfig,
        ...(registry.rotation && { ...selection, groups: summarizeGroups(results, registry.rotation) }),
        attemptGate: { ...attemptGate, enforced: opts.checkBaseline },
        passed,
        firstAttemptPassed,
        total: results.length,
        passRate: `${passed}/${results.length}`,
        passK: `${opts.minPasses}/${opts.attempts}`,
        earlyStop: opts.earlyStop,
        capabilityScore: scorecard.capabilityScore,
        reliability: scorecard.reliability,
        gatesPassed: scorecard.gates.passed,
        concurrency: effectiveConcurrency,
        heavyConcurrency: effectiveHeavyConcurrency,
        activeProviders,
        wallElapsedMs,
        medianElapsedMs: median(elapsedList),
        p95ElapsedMs: percentile(elapsedList, 95),
        ...(totalUsage.input_tokens > 0 || totalUsage.output_tokens > 0 ? { totalUsage } : {}),
        ...(totalCostUsd !== null ? { totalCostUsd } : {}),
        ...(scorecard.efficiency.costPerPassedTaskUsd !== null ? { costPerPassedTaskUsd: scorecard.efficiency.costPerPassedTaskUsd } : {}),
        ...(Object.keys(toolDistribution).length > 0 ? { toolDistribution } : {}),
        avgEfficiency,
        minEfficiencyFloor: registry.efficiencyPolicy?.minEfficiencyRatio ?? 0.8,
        efficiencyRegressions: regressions,
        byCategory: categorySummary,
        protocolScorecard: scorecard,
      };
      candidateRuns.push({ candidate, summary, scorecard, results });

      // 单候选默认模式保留原有 baseline.json 更新语义
      if (candidates.length === 1) {
        const floorPassed = !opts.checkBaseline || (attemptGate.passed && avgEfficiency >= summary.minEfficiencyFloor);
        if (opts.resetBaseline && results.length > 0 && passed === results.length && floorPassed) {
          baseline.config = {
            ...experimentConfig, activeProviders,
            updatedAt: new Date().toISOString(),
          };
          // Do not erase inactive/archived case timings during a filtered or rolling reset.
          if (!registry.rotation || (opts.regular === 'all' && selected.length === registry.tasks.length)) baseline.tasks = {};
          for (const r of results) {
            baseline.tasks[r.id] = {
              bestElapsedMs: r.elapsedMs,
              lastElapsedMs: r.elapsedMs,
              firstAttemptMs: r.attempts[0].elapsedMs,
              endToEndMs: r.endToEndMs,
              bestModelRequests: r.modelRequests ?? null,
              updatedAt: new Date().toISOString(),
            };
          }
          baseline.milestones = [
            ...(baseline.milestones ?? []),
            {
              at: new Date().toISOString(),
              session: opts.session,
              passK: `${opts.minPasses}/${opts.attempts}`,
              concurrency: effectiveConcurrency,
              heavyConcurrency: effectiveHeavyConcurrency,
              activeProviders,
              taskCount: results.length,
              passed,
              avgEfficiency: 1,
              wallElapsedMs,
              rebaselined: true,
            },
          ].slice(-30);
          await writeFile(BASELINE_FILE, JSON.stringify(baseline, null, 2) + '\n', 'utf8');
        } else if (opts.updateBaseline && results.length > 0 && passed === results.length && floorPassed) {
          baseline.config = {
            ...experimentConfig, activeProviders,
            updatedAt: new Date().toISOString(),
          };
          for (const r of results) {
            const prev = baseline.tasks[r.id];
            baseline.tasks[r.id] = {
              bestElapsedMs: prev ? Math.min(prev.bestElapsedMs, r.elapsedMs) : r.elapsedMs,
              lastElapsedMs: r.elapsedMs,
              firstAttemptMs: r.attempts[0].elapsedMs,
              endToEndMs: r.endToEndMs,
              bestModelRequests: prev && prev.bestModelRequests && r.modelRequests
                ? Math.min(prev.bestModelRequests, r.modelRequests)
                : (r.modelRequests ?? prev?.bestModelRequests ?? null),
              updatedAt: new Date().toISOString(),
            };
          }
          baseline.milestones = [
            ...(baseline.milestones ?? []),
            {
              at: new Date().toISOString(),
              session: opts.session,
              passK: `${opts.minPasses}/${opts.attempts}`,
              concurrency: effectiveConcurrency,
              heavyConcurrency: effectiveHeavyConcurrency,
              activeProviders,
              taskCount: results.length,
              passed,
              avgEfficiency,
              wallElapsedMs,
            },
          ].slice(-30);
          await writeFile(BASELINE_FILE, JSON.stringify(baseline, null, 2) + '\n', 'utf8');
        }
      }
    }
  } finally {
    await Promise.race([
      Promise.resolve(fixtureServer?.close()).catch(() => {}),
      new Promise(resolve => setTimeout(resolve, 5000).unref?.()),
    ]);
    if (uploadTmpDir) await rm(uploadTmpDir, { recursive: true, force: true }).catch(() => {});
  }

  const scorecards = candidateRuns.map(run => run.scorecard);
  const awards = selectProtocolAwards(scorecards, protocolSpec);
  const leaderboard = [...scorecards]
    .sort((a, b) =>
      (Number(b.gates.passed) - Number(a.gates.passed))
      || (b.capabilityScore - a.capabilityScore)
      || ((b.reliability.passPowerK ?? -1) - (a.reliability.passPowerK ?? -1))
      || ((b.reliability.passAt1 ?? 0) - (a.reliability.passAt1 ?? 0))
      || ((a.efficiency.medianElapsedMs ?? Infinity) - (b.efficiency.medianElapsedMs ?? Infinity)),
    )
    .map(sc => ({
      candidate: sc.candidate,
      driver: sc.driver,
      model: sc.model,
      gatesPassed: sc.gates.passed,
      capabilityScore: sc.capabilityScore,
      passAt1: sc.reliability.passAt1,
      passAtK: sc.reliability.passAtK,
      passPowerK: sc.reliability.passPowerK,
      flakinessGap: sc.reliability.flakinessGap,
      medianElapsedMs: sc.efficiency.medianElapsedMs,
      p95ElapsedMs: sc.efficiency.p95ElapsedMs,
      totalCostUsd: sc.efficiency.totalCostUsd,
      costPerPassedTaskUsd: sc.efficiency.costPerPassedTaskUsd,
      dimensions: Object.fromEntries(
        Object.entries(sc.dimensions).map(([d, v]) => [d, v.score]),
      ),
    }));

  if (opts.reportFile) {
    await mkdir(path.dirname(opts.reportFile), { recursive: true });
    const reportPayload = {
      generatedAt: new Date().toISOString(),
      protocol: {
        version: protocolSpec.version || '1.0',
        name: protocolSpec.name || 'AAP Browser Use Evaluation Protocol',
        file: opts.protocolFile,
      },
      ...(opts.suiteTrack ? { suiteTrack: opts.suiteTrack } : {}),
      ...(registry.suiteTier || opts.suiteTier ? { suiteTier: opts.suiteTier || registry.suiteTier } : {}),
      ...(opts.suiteTier === 'holdout' ? { blindHoldout: true } : {}),
      tasksFile: opts.tasksFile ?? (opts.suiteTrack ? opts.suiteRegistryFile : TASKS_FILE),
      ...selection,
      taskCount: selected.length,
      earlyStop: opts.earlyStop,
      awards,
      leaderboard,
      scorecards,
      runs: candidateRuns.map(run => ({
        summary: run.summary,
        tasks: run.results.map(r => {
          const { _fullArtifacts, _expectRef, ...rest } = r;
          return { ...rest, artifacts: _fullArtifacts };
        }),
      })),
    };
    await writeFile(opts.reportFile, JSON.stringify(reportPayload, null, 2) + '\n', 'utf8');
  }

  if (candidateRuns.length === 1) {
    const only = candidateRuns[0].summary;
    console.log(JSON.stringify({ summary: only, awards }, null, 2));
    const failedGate = only.passed !== only.total || (opts.checkBaseline && (!only.attemptGate.passed || only.avgEfficiency < only.minEfficiencyFloor));
    process.exit(failedGate ? 1 : 0);
  } else {
    console.log(JSON.stringify({ awards, leaderboard, summaries: candidateRuns.map(r => r.summary) }, null, 2));
    const allPassed = candidateRuns.every(r => r.summary.passed === r.summary.total && r.scorecard.gates.passed && (!opts.checkBaseline || (r.summary.attemptGate.passed && r.summary.avgEfficiency >= r.summary.minEfficiencyFloor)));
    process.exit(allPassed ? 0 : 1);
  }
}
