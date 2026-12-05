#!/usr/bin/env node
/**
 * REAL Bench (agi-inc/agisdk) 外轨适配器。
 *
 * 职责：
 * 1. 将 REAL Bench 11 个确定性 Web 应用克隆任务转换为标准 AAP 任务注册表（可被 run.mjs 直接校验与运行）。
 * 2. 将 agisdk / real_bench_aap_agent.py 输出的评测结果（含多试验 trial 记录）回转为标准 AAP 协议报告 JSON，
 *    自动计算无偏 pass@1 / pass@k / pass^k / flakinessGap、五维记分卡与双奖杯，直接参与 merge-reports.mjs 双轨合榜。
 * 3. 提供本机 Python + agisdk 运行环境预检（check-env）。
 *
 * 用法：
 *   node mcp/browser_task/benchmarks/adapters/real-bench-adapter.mjs --mode check-env
 *   node mcp/browser_task/benchmarks/adapters/real-bench-adapter.mjs --mode export-tasks --input ./real-tasks.json --out ./real-aap-tasks.json [--sites omnizon,gomail] [--limit 50]
 *   node mcp/browser_task/benchmarks/adapters/real-bench-adapter.mjs --mode import-results --input ./real-raw-results.json --out ./real-protocol-report.json --candidate claude-sonnet-4-5 --driver l2 --trials 3
 */
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  computeProtocolScorecard,
  computeTrialMetrics,
  estimateUsageCostUsd,
  selectProtocolAwards,
  sumUsage,
} from '../eval-graders.mjs';

const execFileAsync = promisify(execFile);
const ADAPTER_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROTOCOL_FILE = path.resolve(ADAPTER_DIR, '..', 'eval-protocol.json');

export const REAL_BENCH_SITES = Object.freeze({
  omnizon: { label: 'Omnizon (E-Commerce)', category: 'ecommerce' },
  gomail: { label: 'GoMail (Webmail)', category: 'productivity' },
  gocalendar: { label: 'GoCalendar (Scheduling)', category: 'productivity' },
  dashdish: { label: 'DashDish (Food Delivery)', category: 'delivery' },
  staynb: { label: 'Staynb (Vacation Rental)', category: 'travel' },
  opendining: { label: 'OpenDining (Restaurant Booking)', category: 'hospitality' },
  topwork: { label: 'TopWork (Freelance Marketplace)', category: 'marketplace' },
  networkin: { label: 'NetworkIn (Professional Network)', category: 'social' },
  udriver: { label: 'Udriver (Ride Hailing)', category: 'mobility' },
  zilloft: { label: 'Zilloft (Real Estate)', category: 'realestate' },
  marrisuite: { label: 'MarriSuite (Hotel Booking)', category: 'travel' },
});

function sanitizeIdPart(raw, fallback = 'TASK') {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

function normalizeSite(raw) {
  const candidate = String(
    raw?.site ?? raw?.website?.name ?? raw?.website ?? raw?.app ?? raw?.task_type ?? '',
  )
    .trim()
    .toLowerCase();
  for (const known of Object.keys(REAL_BENCH_SITES)) {
    if (candidate === known || candidate.includes(known)) return known;
  }
  const idText = String(raw?.id ?? raw?.task_id ?? raw?.name ?? '').toLowerCase();
  for (const known of Object.keys(REAL_BENCH_SITES)) {
    if (idText.includes(known)) return known;
  }
  return candidate ? sanitizeIdPart(candidate, 'unknown').toLowerCase() : 'unknown';
}

function mapComplexity(rawDifficulty) {
  const text = String(rawDifficulty ?? '').trim().toLowerCase();
  if (text === 'easy' || text === 'low' || text === '1') return { complexity: 'low', difficulty: 1 };
  if (text === 'hard' || text === 'high' || text === '3') return { complexity: 'high', difficulty: 3 };
  return { complexity: 'medium', difficulty: 2 };
}

function unwrapTaskList(rawTasks) {
  if (Array.isArray(rawTasks)) return rawTasks;
  if (rawTasks && typeof rawTasks === 'object') {
    if (Array.isArray(rawTasks.tasks)) return rawTasks.tasks;
    if (Array.isArray(rawTasks.items)) return rawTasks.items;
    return Object.entries(rawTasks).map(([key, val]) => ({
      id: val?.id ?? val?.task_id ?? key,
      ...(val && typeof val === 'object' ? val : { goal: String(val) }),
    }));
  }
  return [];
}

/**
 * 将单条 REAL Bench 任务对象归一化为 AAP Benchmark 任务结构。
 */
export function normalizeRealTask(raw, index = 0, { maxSteps = 35 } = {}) {
  const externalId = String(raw?.id ?? raw?.task_id ?? raw?.name ?? `real-${index + 1}`).trim();
  const site = normalizeSite(raw);
  const { complexity, difficulty } = mapComplexity(raw?.difficulty ?? raw?.complexity);
  const goal = String(raw?.goal ?? raw?.intent ?? raw?.instruction ?? '').trim();
  const startUrl = String(
    raw?.start_url ?? raw?.startUrl ?? raw?.url ?? raw?.website?.url ?? '',
  ).trim();
  const safeId = `REAL_${sanitizeIdPart(externalId, String(index + 1)).toUpperCase()}`;

  return {
    id: safeId,
    externalTaskId: externalId,
    suite: 'real-bench',
    site,
    evalDimension: 'D1',
    category: 'external-benchmark',
    subcategory: 'real-bench',
    complexity,
    difficulty,
    title: raw?.title || `[REAL/${site}] ${externalId}`,
    mode: 'browser_task',
    startUrl,
    goal,
    maxSteps: Number(raw?.maxSteps ?? raw?.max_steps) || maxSteps,
    dimensions: [
      'external-real-bench',
      `real-site:${site}`,
      `real-task:${sanitizeIdPart(externalId, String(index + 1)).toLowerCase()}`,
    ],
    expect: {
      externalEvaluator: 'agisdk',
    },
  };
}

/**
 * 将 REAL Bench 任务列表转换为标准 AAP 任务注册表（兼容 run.mjs --validate-only）。
 */
export function convertRealTasksToAapRegistry(rawTasks, { sites = null, limit = null, maxSteps = 35, version = '1.0' } = {}) {
  const list = unwrapTaskList(rawTasks);
  const siteFilter = Array.isArray(sites) && sites.length > 0
    ? new Set(sites.map(s => String(s).trim().toLowerCase()).filter(Boolean))
    : null;

  const converted = [];
  const usedIds = new Set();
  for (let i = 0; i < list.length; i += 1) {
    const task = normalizeRealTask(list[i], i, { maxSteps });
    if (siteFilter && !siteFilter.has(task.site)) continue;
    let uniqueId = task.id;
    let suffix = 2;
    while (usedIds.has(uniqueId)) {
      uniqueId = `${task.id}_${suffix}`;
      suffix += 1;
    }
    usedIds.add(uniqueId);
    task.id = uniqueId;
    converted.push(task);
    if (limit && converted.length >= limit) break;
  }

  return {
    version,
    name: 'REAL Bench (agisdk) -> AAP Task Registry',
    suite: 'real-bench',
    fixtureSuite: 'none',
    source: 'https://github.com/agi-inc/agisdk',
    supportedSites: Object.keys(REAL_BENCH_SITES),
    dedupPolicy: { maxSameModeJaccard: 0.79 },
    tasks: converted,
  };
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function percentile(values, p = 95) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function unwrapResultEntries(rawResults) {
  if (Array.isArray(rawResults)) return rawResults;
  if (rawResults && typeof rawResults === 'object') {
    if (Array.isArray(rawResults.results)) return rawResults.results;
    if (Array.isArray(rawResults.trials)) return rawResults.trials;
    if (Array.isArray(rawResults.tasks)) return rawResults.tasks;
    return Object.entries(rawResults).map(([taskId, val]) => ({
      task_id: val?.task_id ?? val?.id ?? taskId,
      ...(val && typeof val === 'object' ? val : { success: Boolean(val) }),
    }));
  }
  return [];
}

function resolveRealSuccess(entry) {
  if (typeof entry?.ok === 'boolean') return entry.ok;
  if (typeof entry?.success === 'boolean') return entry.success;
  if (typeof entry?.passed === 'boolean') return entry.passed;
  if (typeof entry?.cum_reward === 'number') return entry.cum_reward > 0;
  if (typeof entry?.reward === 'number') return entry.reward > 0;
  if (typeof entry?.score === 'number') return entry.score >= 1;
  return false;
}

function resolveRealElapsedMs(entry) {
  if (typeof entry?.elapsedMs === 'number') return Math.round(entry.elapsedMs);
  if (typeof entry?.elapsed_ms === 'number') return Math.round(entry.elapsed_ms);
  if (typeof entry?.elapsed_time === 'number') return Math.round(entry.elapsed_time * 1000);
  if (typeof entry?.duration_sec === 'number') return Math.round(entry.duration_sec * 1000);
  return 0;
}

/**
 * 将 REAL Bench (agisdk / real_bench_aap_agent.py) 原始结果转换为标准 AAP 协议报告 JSON。
 */
export function convertRealResultsToProtocolReport(
  rawResults,
  {
    candidate = 'default',
    driver = 'l2',
    model = null,
    protocol = {},
    targetK = null,
    pricing = null,
    sourceFile = null,
  } = {},
) {
  const entries = unwrapResultEntries(rawResults);
  const grouped = new Map();

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const extId = String(entry?.task_id ?? entry?.externalTaskId ?? entry?.id ?? entry?.task_name ?? `real-${i + 1}`).trim();
    const site = normalizeSite(entry);
    if (!grouped.has(extId)) {
      grouped.set(extId, {
        externalTaskId: extId,
        id: `REAL_${sanitizeIdPart(extId, String(i + 1)).toUpperCase()}`,
        site,
        title: entry?.title || `[REAL/${site}] ${extId}`,
        attempts: [],
      });
    }
    const bucket = grouped.get(extId);
    const usage = entry?.usage && typeof entry.usage === 'object' ? entry.usage : null;
    const costUsd = typeof entry?.costUsd === 'number'
      ? entry.costUsd
      : (typeof entry?.cost_usd === 'number'
        ? entry.cost_usd
        : (usage && pricing ? estimateUsageCostUsd(usage, pricing) : null));
    const ok = resolveRealSuccess(entry);
    const elapsedMs = resolveRealElapsedMs(entry);
    bucket.attempts.push({
      attempt: Number(entry?.trial ?? entry?.attempt) || (bucket.attempts.length + 1),
      ok,
      elapsedMs,
      ratio: null,
      qualified: ok,
      ...(usage ? { usage } : {}),
      ...(typeof costUsd === 'number' ? { costUsd } : {}),
      ...(entry?.answer !== undefined ? { answer: entry.answer } : {}),
      ...(entry?.error ? { error: String(entry.error) } : {}),
    });
  }

  const maxTrials = [...grouped.values()].reduce((m, b) => Math.max(m, b.attempts.length), 1);
  const resolvedK = Math.max(1, Math.floor(Number(targetK) || maxTrials));
  const tasks = [];

  for (const bucket of grouped.values()) {
    const tm = computeTrialMetrics(bucket.attempts, resolvedK, { earlyStopped: false });
    const passedAttempts = bucket.attempts.filter(a => a.ok);
    const elapsedMs = median(passedAttempts.map(a => a.elapsedMs)) ?? median(bucket.attempts.map(a => a.elapsedMs)) ?? 0;
    const totalUsage = sumUsage(bucket.attempts.map(a => a.usage).filter(Boolean));
    const costs = bucket.attempts.map(a => a.costUsd).filter(v => typeof v === 'number');
    const costUsd = costs.length ? Math.round(costs.reduce((a, b) => a + b, 0) * 1_000_000) / 1_000_000 : null;
    const ok = passedAttempts.length === bucket.attempts.length && bucket.attempts.length > 0;
    const firstErr = bucket.attempts.find(a => !a.ok)?.error ?? null;

    tasks.push({
      id: bucket.id,
      externalTaskId: bucket.externalTaskId,
      suite: 'real-bench',
      site: bucket.site,
      evalDimension: 'D1',
      category: 'external-benchmark',
      subcategory: 'real-bench',
      complexity: 'high',
      difficulty: 3,
      title: bucket.title,
      mode: 'browser_task',
      dimensions: ['external-real-bench', `real-site:${bucket.site}`, `real-task:${sanitizeIdPart(bucket.externalTaskId).toLowerCase()}`],
      ok,
      passAt1: tm.passAt1,
      trialMetrics: tm,
      earlyStopped: false,
      passK: `${tm.passedTrials}/${tm.trials} (need ${tm.trials})`,
      qualifiedK: `${tm.passedTrials}/${tm.trials}`,
      elapsedMs,
      usage: totalUsage.input_tokens > 0 || totalUsage.output_tokens > 0 ? totalUsage : null,
      ...(costUsd !== null ? { costUsd } : {}),
      attempts: bucket.attempts,
      error: ok ? null : (firstErr || 'REAL Bench evaluation did not pass all trials'),
    });
  }

  const elapsedList = tasks.map(t => t.elapsedMs).filter(v => typeof v === 'number' && v > 0);
  const totalUsage = sumUsage(tasks.map(t => t.usage).filter(Boolean));
  const costList = tasks.map(t => t.costUsd).filter(v => typeof v === 'number');
  const totalCostUsd = costList.length ? Math.round(costList.reduce((a, b) => a + b, 0) * 1_000_000) / 1_000_000 : null;

  const scorecard = computeProtocolScorecard(tasks, protocol, {
    targetK: resolvedK,
    candidate,
    driver,
    model: model || candidate,
    medianElapsedMs: median(elapsedList),
    p95ElapsedMs: percentile(elapsedList, 95),
    totalUsage: totalUsage.input_tokens > 0 || totalUsage.output_tokens > 0 ? totalUsage : null,
    totalCostUsd,
  });

  const awards = selectProtocolAwards([scorecard], protocol);
  const passed = tasks.filter(t => t.ok).length;
  const firstAttemptPassed = tasks.filter(t => t.attempts?.[0]?.ok).length;

  const summary = {
    candidate,
    driver,
    ...(model ? { model } : {}),
    suite: 'real-bench',
    passed,
    firstAttemptPassed,
    total: tasks.length,
    passRate: `${passed}/${tasks.length}`,
    passK: `${resolvedK}/${resolvedK}`,
    earlyStop: false,
    capabilityScore: scorecard.capabilityScore,
    reliability: scorecard.reliability,
    gatesPassed: scorecard.gates.passed,
    medianElapsedMs: scorecard.efficiency.medianElapsedMs,
    p95ElapsedMs: scorecard.efficiency.p95ElapsedMs,
    ...(scorecard.efficiency.totalUsage ? { totalUsage: scorecard.efficiency.totalUsage } : {}),
    ...(totalCostUsd !== null ? { totalCostUsd } : {}),
    ...(scorecard.efficiency.costPerPassedTaskUsd !== null ? { costPerPassedTaskUsd: scorecard.efficiency.costPerPassedTaskUsd } : {}),
    protocolScorecard: scorecard,
  };

  return {
    generatedAt: new Date().toISOString(),
    suite: 'real-bench',
    protocol: {
      version: protocol?.version || '1.0',
      name: protocol?.name || 'AAP Browser Use Evaluation Protocol',
    },
    ...(sourceFile ? { sourceFile } : {}),
    taskCount: tasks.length,
    earlyStop: false,
    awards,
    leaderboard: [
      {
        candidate: scorecard.candidate,
        driver: scorecard.driver,
        model: scorecard.model,
        gatesPassed: scorecard.gates.passed,
        capabilityScore: scorecard.capabilityScore,
        passAt1: scorecard.reliability.passAt1,
        passAtK: scorecard.reliability.passAtK,
        passPowerK: scorecard.reliability.passPowerK,
        flakinessGap: scorecard.reliability.flakinessGap,
        medianElapsedMs: scorecard.efficiency.medianElapsedMs,
        p95ElapsedMs: scorecard.efficiency.p95ElapsedMs,
        totalCostUsd: scorecard.efficiency.totalCostUsd,
        costPerPassedTaskUsd: scorecard.efficiency.costPerPassedTaskUsd,
        dimensions: Object.fromEntries(Object.entries(scorecard.dimensions).map(([d, v]) => [d, v.score])),
      },
    ],
    scorecards: [scorecard],
    runs: [{ summary, tasks }],
  };
}

/**
 * 检查本机 Python 与 agisdk 环境可用性（Windows 全程 windowsHide）。
 */
export async function checkRealBenchEnvironment({ pythonBin = 'python' } = {}) {
  const probeCode = [
    'import json, sys',
    'out = {"python": sys.executable, "version": sys.version.split()[0], "agisdkInstalled": False, "agisdkVersion": None}',
    'try:',
    '  import agisdk',
    '  out["agisdkInstalled"] = True',
    '  out["agisdkVersion"] = getattr(agisdk, "__version__", "unknown")',
    'except Exception as e:',
    '  out["error"] = str(e)',
    'print(json.dumps(out))',
  ].join('\n');

  try {
    const { stdout } = await execFileAsync(pythonBin, ['-c', probeCode], {
      windowsHide: true,
      timeout: 15_000,
    });
    return { ok: true, ...JSON.parse(stdout.trim()) };
  } catch (err) {
    return {
      ok: false,
      python: pythonBin,
      agisdkInstalled: false,
      error: String(err?.message || err),
      installHint: 'pip install agisdk && playwright install chromium',
    };
  }
}

function parseCliArgs(argv) {
  const opts = {
    mode: 'check-env',
    input: null,
    out: null,
    sites: null,
    limit: null,
    candidate: 'deepseek-v4.1-flash',
    driver: 'l2',
    model: 'deepseek-v4.1-flash',
    trials: null,
    protocolFile: DEFAULT_PROTOCOL_FILE,
    pythonBin: 'python',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode' && argv[i + 1]) opts.mode = argv[++i].trim();
    else if (arg === '--input' && argv[i + 1]) opts.input = path.resolve(argv[++i]);
    else if (arg === '--out' && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (arg === '--sites' && argv[i + 1]) opts.sites = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (arg === '--limit' && argv[i + 1]) opts.limit = Math.max(1, Number(argv[++i]) || 1);
    else if (arg === '--candidate' && argv[i + 1]) opts.candidate = argv[++i].trim();
    else if (arg === '--trials' && argv[i + 1]) opts.trials = Math.max(1, Number(argv[++i]) || 1);
    else if (arg === '--protocol-spec' && argv[i + 1]) opts.protocolFile = path.resolve(argv[++i]);
    else if (arg === '--python' && argv[i + 1]) opts.pythonBin = argv[++i];
  }
  return opts;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.mode === 'check-env') {
    const status = await checkRealBenchEnvironment({ pythonBin: opts.pythonBin });
    console.log(JSON.stringify(status, null, 2));
    process.exit(status.ok && status.agisdkInstalled ? 0 : 1);
  } else if (opts.mode === 'export-tasks') {
    if (!opts.input) throw new Error('--input is required for --mode export-tasks');
    const raw = JSON.parse(await readFile(opts.input, 'utf8'));
    const registry = convertRealTasksToAapRegistry(raw, { sites: opts.sites, limit: opts.limit });
    const serialized = JSON.stringify(registry, null, 2) + '\n';
    if (opts.out) {
      await mkdir(path.dirname(opts.out), { recursive: true });
      await writeFile(opts.out, serialized, 'utf8');
      console.log(JSON.stringify({ ok: true, out: opts.out, taskCount: registry.tasks.length }));
    } else {
      process.stdout.write(serialized);
    }
  } else if (opts.mode === 'import-results') {
    if (!opts.input) throw new Error('--input is required for --mode import-results');
    const raw = JSON.parse(await readFile(opts.input, 'utf8'));
    const protocol = await readFile(opts.protocolFile, 'utf8').then(s => JSON.parse(s)).catch(() => ({}));
    const report = convertRealResultsToProtocolReport(raw, {
      candidate: opts.candidate,
      driver: 'l2',
      model: opts.model,
      protocol,
      targetK: opts.trials,
      sourceFile: opts.input,
    });
    const serialized = JSON.stringify(report, null, 2) + '\n';
    if (opts.out) {
      await mkdir(path.dirname(opts.out), { recursive: true });
      await writeFile(opts.out, serialized, 'utf8');
      console.log(JSON.stringify({ ok: true, out: opts.out, summary: report.runs[0].summary }, null, 2));
    } else {
      process.stdout.write(serialized);
    }
  } else {
    throw new Error(`Unsupported --mode "${opts.mode}". Expected check-env | export-tasks | import-results.`);
  }
}
