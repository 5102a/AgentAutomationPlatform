#!/usr/bin/env node
/**
 * AAP Browser Use 设备无关、多维度前端端到端回归运行器（支持任务间并行 + Pass@K 验收 + 80% 效率底线门禁）。
 * 用法：
 *   node mcp/browser_task/benchmarks/run.mjs --validate-only
 *   node mcp/browser_task/benchmarks/run.mjs --check-baseline --update-baseline
 *   node mcp/browser_task/benchmarks/run.mjs --pass-k 2/3 --concurrency 6 --check-baseline --update-baseline
 *   node mcp/browser_task/benchmarks/run.mjs --ids F06 --attempts 1 --min-passes 1
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startFrontendFixtures } from './frontend-fixtures.mjs';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(BENCH_DIR, '..');
const TASKS_FILE = path.join(BENCH_DIR, 'tasks.json');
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

function parseCliArgs(argv) {
  const opts = {
    validateOnly: false,
    ids: null,
    category: null,
    subcategory: null,
    complexity: null,
    session: 'existing',
    timeoutMs: 180_000,
    updateBaseline: false,
    resetBaseline: false,
    checkBaseline: false,
    clearLocks: true,
    concurrency: 16,
    heavyConcurrency: null,
    providers: 'single',
    attempts: 3,
    minPasses: 2,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--validate-only') opts.validateOnly = true;
    else if (arg === '--update-baseline') opts.updateBaseline = true;
    else if (arg === '--reset-baseline') opts.resetBaseline = true;
    else if (arg === '--check-baseline') opts.checkBaseline = true;
    else if (arg === '--no-clear-locks') opts.clearLocks = false;
    else if (arg === '--ids' && argv[i + 1]) opts.ids = argv[++i].split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    else if (arg === '--category' && argv[i + 1]) opts.category = argv[++i].trim();
    else if (arg === '--subcategory' && argv[i + 1]) opts.subcategory = argv[++i].trim();
    else if (arg === '--complexity' && argv[i + 1]) opts.complexity = argv[++i].trim().toLowerCase();
    else if (arg === '--session' && argv[i + 1]) opts.session = argv[++i];
    else if (arg === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = Number(argv[++i]) || 180_000;
    else if (arg === '--concurrency' && argv[i + 1]) opts.concurrency = Math.max(0, Number(argv[++i]) || 0);
    else if (arg === '--heavy-concurrency' && argv[i + 1]) opts.heavyConcurrency = Math.max(1, Math.min(8, Number(argv[++i]) || 1));
    else if (arg === '--providers' && argv[i + 1]) opts.providers = argv[++i].trim();
    else if (arg === '--attempts' && argv[i + 1]) opts.attempts = Math.max(1, Number(argv[++i]) || 3);
    else if (arg === '--min-passes' && argv[i + 1]) opts.minPasses = Math.max(1, Number(argv[++i]) || 2);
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
  }
  opts.minPasses = Math.min(opts.minPasses, opts.attempts);
  return opts;
}

function withAttemptTag(urlStr, attemptIndex, addTag) {
  if (!addTag) return urlStr;
  try {
    const u = new URL(urlStr);
    u.searchParams.set('_aap_try', String(attemptIndex + 1));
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

async function runSingleAttempt(client, task, fixtureServer, opts, baselineEntry, efficiencyPolicy, attemptIndex, uploadSamples, providerPool) {
  const t0 = Date.now();
  const baseStartUrl = fixtureServer
    ? task.startUrl.replaceAll('{{FIXTURE_ORIGIN}}', fixtureServer.origin)
    : task.startUrl;
  const startUrl = withAttemptTag(baseStartUrl, attemptIndex, task.mode !== 'readonly' && !task.tool);
  const goalText = typeof task.goal === 'string' && uploadSamples
    ? task.goal
      .replaceAll('{{UPLOAD_SAMPLE_FILE}}', uploadSamples.txt || '')
      .replaceAll('{{UPLOAD_SAMPLE_JSON}}', uploadSamples.json || '')
    : task.goal;
  const toolName = task.tool || 'browser_task';
  const useIsolated = Boolean(task.parallel) || opts.session === 'isolated';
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
        timeoutMs: Math.min(opts.timeoutMs, 150_000),
        ...(task.mode === 'readonly' && !task.parallel ? { mode: 'readonly' } : {}),
        ...(task.parallel ? { parallel: task.parallel } : {}),
        ...(task.laneHeaders ? { laneHeaders: task.laneHeaders } : {}),
        ...(task.mockRoutes ? { mockRoutes: task.mockRoutes } : {}),
        ...(task.viewport ? { viewport: task.viewport } : {}),
        ...(task.colorScheme ? { colorScheme: task.colorScheme } : {}),
        ...(task.foreground ? { foreground: true } : {}),
        ...(chosenProvider ? { provider: chosenProvider } : {}),
        ...(task.dialogPolicy ? { dialogPolicy: task.dialogPolicy } : {}),
        ...(task.recordVideo ? { recordVideo: task.recordVideo } : {}),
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
      };
  try {
    let res;
    for (let retry = 0; retry < 4; retry++) {
      res = await client.callTool({ name: toolName, arguments: args }, undefined, { timeout: opts.timeoutMs });
      const errMsg = res.isError ? JSON.stringify(res.structuredContent ?? res.content ?? '') : '';
      if (!res.isError || !errMsg.includes('Too many browser tasks')) break;
      await new Promise(r => setTimeout(r, 1500 + retry * 1000));
    }
    const sc = res.structuredContent ?? {};
    const elapsedMs = Date.now() - t0;
    let ok = !res.isError;
    let assertError = null;
    if (task.expect?.errorCode) {
      const actualCode = sc.error?.code;
      const actualMode = sc.error?.recovery?.mode;
      ok = Boolean(res.isError && actualCode === task.expect.errorCode
        && (!task.expect.recoveryMode || actualMode === task.expect.recoveryMode));
      if (!ok) {
        assertError = `Expected error ${task.expect.errorCode} (mode=${task.expect.recoveryMode || '*'}), got isError=${res.isError} code=${actualCode} mode=${actualMode}`;
      }
    } else if (ok && task.expect) {
      const targetBlob = toolName === 'browser_task'
        ? JSON.stringify(sc.answer ?? '')
        : JSON.stringify(sc);
      if (Array.isArray(task.expect.contains)) {
        for (const needle of task.expect.contains) {
          if (!targetBlob.includes(needle)) {
            ok = false;
            assertError = `Expected output to contain "${needle}"`;
            break;
          }
        }
      }
      if (ok && Array.isArray(task.expect.diagnosticsKeys)) {
        for (const key of task.expect.diagnosticsKeys) {
          if (!Array.isArray(sc.diagnostics?.[key]) || sc.diagnostics[key].length === 0) {
            ok = false;
            assertError = `Expected diagnostics.${key} to be non-empty`;
            break;
          }
        }
      }
      if (ok && task.expect.requireScreenshot) {
        const hasShot = Boolean(sc.screenshot?.bytes > 0) || (Array.isArray(sc.screenshots) && sc.screenshots.length > 0);
        if (!hasShot) {
          ok = false;
          assertError = 'Expected at least one captured PNG screenshot';
        }
      }
      if (ok && task.expect.requireRecording) {
        const rec = sc.recording;
        if (!rec || !rec.path || !(rec.bytes > 1000) || !(rec.frames >= 2)) {
          ok = false;
          assertError = `Expected valid recorded video (bytes>1000, frames>=2), got ${JSON.stringify(rec)}`;
        }
      }
    }
    const eff = evaluateEfficiency({ ok, elapsedMs }, baselineEntry, efficiencyPolicy);
    return {
      attempt: attemptIndex + 1,
      ok,
      elapsedMs,
      modelRequests: sc.modelRequests ?? null,
      efficiency: eff,
      qualified: ok && (!opts.checkBaseline || !baselineEntry || eff.withinFloor !== false),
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
      ok: false,
      elapsedMs: Date.now() - t0,
      modelRequests: null,
      efficiency: { ratio: null, withinFloor: false, maxAllowedMs: null },
      qualified: false,
      answerPreview: null,
      error: String(err?.message || err).slice(0, 240),
    };
  } finally {
    lease.release();
  }
}

async function runTaskPassK(client, task, fixtureServer, opts, baselineEntry, efficiencyPolicy, withSlot, uploadSamplePath, providerPool) {
  const attempts = [];
  const needSelfSerial = Boolean(task.serialSelf) || Boolean(task.parallel) || Boolean(task.foreground);

  if (needSelfSerial) {
    // 涉及同源持久化存储或内部已多实例并行的任务，自身 K 次串行执行并支持早停，同时仍与其他任务并行
    let qualifiedSoFar = 0;
    let passedSoFar = 0;
    for (let i = 0; i < opts.attempts; i++) {
      const a = await withSlot(() => runSingleAttempt(client, task, fixtureServer, opts, baselineEntry, efficiencyPolicy, i, uploadSamplePath, providerPool));
      attempts.push(a);
      if (a.ok) passedSoFar++;
      if (a.qualified) qualifiedSoFar++;
      const remaining = opts.attempts - (i + 1);
      if (qualifiedSoFar >= opts.minPasses) break;
      if (passedSoFar + remaining < opts.minPasses) break;
      if (opts.checkBaseline && baselineEntry && qualifiedSoFar + remaining < opts.minPasses) break;
    }
  } else {
    // 独立无跨 Tab 状态污染的任务：首批并发跑 minPasses 次，已达 Pass@K 与效率要求即早停，
    // 仅在需要补跑（如 1/2）时才触发剩余尝试，严格等价于 Pass@K 且省去 ~33% 冗余执行。
    const firstBatchSize = Math.min(opts.minPasses, opts.attempts);
    const firstBatch = await Promise.all(
      Array.from({ length: firstBatchSize }, (_, i) =>
        withSlot(() => runSingleAttempt(client, task, fixtureServer, opts, baselineEntry, efficiencyPolicy, i, uploadSamplePath, providerPool))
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
      const a = await withSlot(() => runSingleAttempt(client, task, fixtureServer, opts, baselineEntry, efficiencyPolicy, i, uploadSamplePath, providerPool));
      attempts.push(a);
      if (a.ok) passedSoFar++;
      if (a.qualified) qualifiedSoFar++;
    }
  }

  const passedAttempts = attempts.filter(a => a.ok);
  const qualifiedAttempts = attempts.filter(a => a.qualified);
  const passedCount = passedAttempts.length;
  const qualifiedCount = qualifiedAttempts.length;
  const ok = passedCount >= opts.minPasses;
  const withinFloor = !baselineEntry ? ok : qualifiedCount >= opts.minPasses;
  const repElapsedMs = median(passedAttempts.map(a => a.elapsedMs)) ?? median(attempts.map(a => a.elapsedMs));
  const repModelRequests = median(passedAttempts.map(a => a.modelRequests).filter(v => typeof v === 'number'));
  const repEff = evaluateEfficiency({ ok, elapsedMs: repElapsedMs ?? 0 }, baselineEntry, efficiencyPolicy);
  const sampleOk = passedAttempts[0];
  const sampleErr = attempts.find(a => !a.ok);

  const item = {
    id: task.id,
    category: task.category ?? null,
    subcategory: task.subcategory ?? null,
    complexity: task.complexity ?? null,
    title: task.title,
    difficulty: task.difficulty,
    mode: task.mode,
    dimensions: task.dimensions,
    ok,
    passK: `${passedCount}/${attempts.length} (need ${opts.minPasses})`,
    qualifiedK: `${qualifiedCount}/${attempts.length}`,
    elapsedMs: repElapsedMs,
    modelRequests: repModelRequests,
    efficiency: { ...repEff, withinFloor },
    attempts: attempts.map(a => ({
      attempt: a.attempt,
      ok: a.ok,
      elapsedMs: a.elapsedMs,
      ratio: a.efficiency?.ratio ?? null,
      qualified: a.qualified,
      ...(a.error ? { error: a.error } : {}),
    })),
    answerPreview: sampleOk?.answerPreview ?? null,
    error: ok ? null : (sampleErr?.error ?? 'Pass@K threshold not met'),
  };
  console.log(JSON.stringify(item));
  return item;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const opts = parseCliArgs(process.argv.slice(2));
  const registry = JSON.parse(await readFile(opts.tasksFile ?? TASKS_FILE, 'utf8'));
  const check = validateBenchmarkRegistry(registry);
  if (!check.ok) {
    console.error(JSON.stringify(check, null, 2));
    process.exit(1);
  }
  if (opts.validateOnly) {
    console.log(JSON.stringify(check, null, 2));
    process.exit(0);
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

  const needsFixtures = selected.some(t => String(t.startUrl || '').includes('{{FIXTURE_ORIGIN}}'));
  const fixtureServer = needsFixtures ? await startFrontendFixtures() : null;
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

  const requestedHeavy = opts.heavyConcurrency ?? 3;
  const uploadSamples = uploadSamplePath ? { txt: uploadSamplePath, json: uploadSampleJsonPath } : null;
  const suiteStart = Date.now();
  const client = new Client({ name: 'aap-browser-benchmarks', version: '2.1.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: {
      ...process.env,
      AAP_STAGEHAND_HEAVY_CONCURRENCY: String(requestedHeavy),
    },
  }));
  let activeProviders = [];
  if (opts.session !== 'isolated' && opts.providers && opts.providers !== 'single') {
    if (opts.providers !== 'auto') {
      activeProviders = opts.providers.split(',').map(s => s.trim()).filter(Boolean);
    } else {
      const profRes = await client.callTool({ name: 'browser_profiles', arguments: {} }).catch(() => null);
      const list = profRes?.structuredContent?.providers ?? [];
      activeProviders = list.filter(p => p.paired && p.online).map(p => p.provider);
    }
  }
  const effectiveConcurrency = opts.concurrency > 0 ? opts.concurrency : 16;
  const effectiveHeavyConcurrency = requestedHeavy;
  const providerPool = createProviderPool(activeProviders);
  const withSlot = createSemaphore(effectiveConcurrency);
  let results = [];
  try {
    results = await Promise.all(
      selected.map(task =>
        runTaskPassK(client, task, fixtureServer, opts, baseline.tasks[task.id], registry.efficiencyPolicy, withSlot, uploadSamples, providerPool)
      )
    );
    // 保持按 tasks.json 顺序输出 summary
    const order = new Map(selected.map((t, idx) => [t.id, idx]));
    results.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  } finally {
    await client.close();
    await fixtureServer?.close();
    if (uploadTmpDir) await rm(uploadTmpDir, { recursive: true, force: true }).catch(() => {});
  }

  const wallElapsedMs = Date.now() - suiteStart;
  const passed = results.filter(r => r.ok).length;
  const effRatios = results.map(r => r.efficiency?.ratio).filter(v => typeof v === 'number');
  const avgEfficiency = effRatios.length
    ? Math.round((effRatios.reduce((a, b) => a + b, 0) / effRatios.length) * 1000) / 1000
    : 1;
  const regressions = results.filter(r => r.ok && r.efficiency && r.efficiency.withinFloor === false).map(r => r.id);

  const floorPassed = !opts.checkBaseline || avgEfficiency >= (registry.efficiencyPolicy?.minEfficiencyRatio ?? 0.8);
  if (opts.resetBaseline && passed === results.length) {
    baseline.config = {
      concurrency: effectiveConcurrency,
      heavyConcurrency: effectiveHeavyConcurrency,
      activeProviders,
      passK: `${opts.minPasses}/${opts.attempts}`,
      session: opts.session,
      updatedAt: new Date().toISOString(),
    };
    baseline.tasks = {};
    for (const r of results) {
      baseline.tasks[r.id] = {
        bestElapsedMs: r.elapsedMs,
        lastElapsedMs: r.elapsedMs,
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
  } else if (opts.updateBaseline && passed === results.length && floorPassed) {
    baseline.config = {
      concurrency: effectiveConcurrency,
      heavyConcurrency: effectiveHeavyConcurrency,
      activeProviders,
      passK: `${opts.minPasses}/${opts.attempts}`,
      session: opts.session,
      updatedAt: new Date().toISOString(),
    };
    for (const r of results) {
      const prev = baseline.tasks[r.id];
      baseline.tasks[r.id] = {
        bestElapsedMs: prev ? Math.min(prev.bestElapsedMs, r.elapsedMs) : r.elapsedMs,
        lastElapsedMs: r.elapsedMs,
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

  const byCategory = {};
  for (const r of results) {
    const cat = r.category ?? 'uncategorized';
    byCategory[cat] ??= { passed: 0, total: 0, ratios: [] };
    byCategory[cat].total++;
    if (r.ok) byCategory[cat].passed++;
    if (typeof r.efficiency?.ratio === 'number') byCategory[cat].ratios.push(r.efficiency.ratio);
  }
  const categorySummary = Object.fromEntries(
    Object.entries(byCategory).map(([cat, s]) => [
      cat,
      {
        passRate: `${s.passed}/${s.total}`,
        avgEfficiency: s.ratios.length ? Math.round((s.ratios.reduce((a, b) => a + b, 0) / s.ratios.length) * 1000) / 1000 : 1,
      },
    ])
  );

  const summary = {
    passed,
    total: results.length,
    passRate: `${passed}/${results.length}`,
    passK: `${opts.minPasses}/${opts.attempts}`,
    concurrency: effectiveConcurrency,
    heavyConcurrency: effectiveHeavyConcurrency,
    activeProviders,
    wallElapsedMs,
    avgEfficiency,
    minEfficiencyFloor: registry.efficiencyPolicy?.minEfficiencyRatio ?? 0.8,
    efficiencyRegressions: regressions,
    byCategory: categorySummary,
  };
  console.log(JSON.stringify({ summary }, null, 2));
  const failedGate = passed !== results.length || (opts.checkBaseline && avgEfficiency < (registry.efficiencyPolicy?.minEfficiencyRatio ?? 0.8));
  process.exit(failedGate ? 1 : 0);
}
