#!/usr/bin/env node
/**
 * WebArena-Verified (ServiceNow/webarena-verified, Hard 258) 外轨适配器。
 *
 * 工作流：
 * 1. export-tasks: 将 `uvx webarena-verified subset-export --name webarena-verified-hard --output wa-hard.json`
 *    导出的题库替换为目标站点 URL，并生成标准 AAP 任务注册表（兼容 run.mjs --tasks 与 --trials 3）。
 * 2. export-responses: 将 `run.mjs --report <aap-report.json>` 的每题输出（含多试验 trial_1..trial_k）
 *    导出为官方 `webarena-verified eval-tasks --output-dir <dir>` 所需的 `<task_id>/agent_response.json` 目录结构。
 * 3. import-eval: 将官方 `webarena-verified eval-tasks` 确定性判定结果与 AAP 的 Token/耗时/费用遥测合并，
 *    回转为标准 AAP 协议报告 JSON，自动计算无偏 pass@1 / pass@k / pass^k，直接接入 merge-reports.mjs 双轨合榜。
 *
 * 用法：
 *   node mcp/browser_task/benchmarks/adapters/webarena-verified-adapter.mjs --mode export-tasks --input wa-hard.json --out wa-aap-tasks.json [--site-map sites.json] [--limit 50]
 *   node mcp/browser_task/benchmarks/adapters/webarena-verified-adapter.mjs --mode export-responses --report wa-aap-report.json --out-dir ./wa-eval-logs
 *   node mcp/browser_task/benchmarks/adapters/webarena-verified-adapter.mjs --mode import-eval --eval wa-eval-results.json --report wa-aap-report.json --out wa-protocol-report.json
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeProtocolScorecard,
  computeTrialMetrics,
  selectProtocolAwards,
  sumUsage,
} from '../eval-graders.mjs';

const ADAPTER_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROTOCOL_FILE = path.resolve(ADAPTER_DIR, '..', 'eval-protocol.json');

export const WEBARENA_PLACEHOLDER_ENV = Object.freeze({
  __SHOPPING__: ['WA_SHOPPING', 'SHOPPING'],
  __SHOPPING_ADMIN__: ['WA_SHOPPING_ADMIN', 'SHOPPING_ADMIN'],
  __REDDIT__: ['WA_REDDIT', 'REDDIT'],
  __GITLAB__: ['WA_GITLAB', 'GITLAB'],
  __MAP__: ['WA_MAP', 'MAP'],
  __WIKIPEDIA__: ['WA_WIKIPEDIA', 'WIKIPEDIA'],
  __HOMEPAGE__: ['WA_HOMEPAGE', 'HOMEPAGE'],
});

export function buildWebArenaSiteMap(explicitMap = {}, env = process.env) {
  const map = {};
  for (const [placeholder, envKeys] of Object.entries(WEBARENA_PLACEHOLDER_ENV)) {
    const bare = placeholder.replace(/^__|__$/g, '');
    const explicit = explicitMap?.[placeholder] ?? explicitMap?.[bare] ?? explicitMap?.[bare.toLowerCase()];
    if (explicit) {
      map[placeholder] = String(explicit).replace(/\/+$/, '');
      continue;
    }
    for (const k of envKeys) {
      if (env?.[k]) {
        map[placeholder] = String(env[k]).replace(/\/+$/, '');
        break;
      }
    }
  }
  return map;
}

export function rewriteWebArenaUrl(rawUrl, siteMap = {}) {
  const rawList = Array.isArray(rawUrl)
    ? rawUrl.flatMap(item => String(item || '').split('|AND|'))
    : String(rawUrl || '').split('|AND|');
  const parts = rawList
    .map(s => s.trim())
    .filter(Boolean);
  const rewritten = parts.map(part => {
    let out = part;
    for (const [placeholder, base] of Object.entries(siteMap)) {
      if (base) out = out.replaceAll(placeholder, base);
    }
    return out;
  });
  return {
    startUrl: rewritten[0] || '',
    extraUrls: rewritten.slice(1),
  };
}

export function inferWebArenaTaskType(task = {}) {
  const fromEvalArray = Array.isArray(task.eval)
    ? task.eval.find(e => typeof e?.expected?.task_type === 'string')?.expected?.task_type
    : task.eval?.expected?.task_type;
  const explicit = String(task.task_type ?? task.expected_task_type ?? fromEvalArray ?? '').trim().toUpperCase();
  if (explicit === 'RETRIEVE' || explicit === 'MUTATE' || explicit === 'NAVIGATE') return explicit;
  const evalSpec = task.eval ?? task.evaluators ?? {};
  const blob = JSON.stringify(evalSpec).toLowerCase();
  const intent = String(task.intent ?? task.goal ?? '').toLowerCase();
  if (blob.includes('agentresponse') || blob.includes('retrieved_data') || /\b(what|how many|list|find|tell me|count|average|total|price|name of)\b/.test(intent)) {
    return 'RETRIEVE';
  }
  if (blob.includes('networkevent') || blob.includes('post') || blob.includes('put') || blob.includes('delete') || /\b(create|post|comment|edit|update|delete|submit|buy|checkout|add to cart|change|reply|open an issue)\b/.test(intent)) {
    return 'MUTATE';
  }
  return 'NAVIGATE';
}

function unwrapDataset(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.tasks)) return raw.tasks;
    if (Array.isArray(raw.items)) return raw.items;
  }
  return [];
}

/**
 * 将 WebArena-Verified 数据集转换为标准 AAP 任务注册表。
 */
const VALID_WEBARENA_STATUSES = new Set([
  'SUCCESS',
  'ACTION_NOT_ALLOWED_ERROR',
  'PERMISSION_DENIED_ERROR',
  'NOT_FOUND_ERROR',
  'DATA_VALIDATION_ERROR',
  'UNKNOWN_ERROR',
]);

function normalizeWebArenaStatus(rawStatus, ok) {
  const upper = String(rawStatus || '').trim().toUpperCase();
  if (VALID_WEBARENA_STATUSES.has(upper)) return upper;
  if (upper === 'FAILURE' || upper === 'FAILED' || upper === 'ERROR') return 'UNKNOWN_ERROR';
  return ok ? 'SUCCESS' : 'UNKNOWN_ERROR';
}

export function convertWebArenaTasksToAapRegistry(
  rawDataset,
  {
    siteMap = {},
    sites = null,
    ids = null,
    limit = null,
    maxSteps = 35,
    suiteName = 'webarena-verified-hard',
    version = '1.0',
  } = {},
) {
  const resolvedMap = buildWebArenaSiteMap(siteMap);
  const list = unwrapDataset(rawDataset);
  const siteFilter = Array.isArray(sites) && sites.length > 0
    ? new Set(sites.map(s => String(s).trim().toLowerCase()).filter(Boolean))
    : null;
  const idFilter = Array.isArray(ids) && ids.length > 0
    ? new Set(ids.map(x => String(x).trim()))
    : null;

  const tasks = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    const waId = String(raw?.task_id ?? raw?.id ?? i).trim();
    if (idFilter && !idFilter.has(waId)) continue;
    const rawSites = Array.isArray(raw?.sites) ? raw.sites.map(s => String(s).toLowerCase()) : ['web'];
    if (siteFilter && !rawSites.some(s => siteFilter.has(s))) continue;

    const primarySite = rawSites[0] || 'web';
    const { startUrl, extraUrls } = rewriteWebArenaUrl(raw?.start_urls ?? raw?.start_url ?? raw?.startUrl ?? '', resolvedMap);
    const taskType = inferWebArenaTaskType(raw);
    const intent = String(raw?.intent ?? raw?.goal ?? '').trim();
    const extraHint = extraUrls.length > 0 ? ` Additional open tab / reference URLs: ${extraUrls.join(', ')}.` : '';
    const goal = [
      intent,
      extraHint.trim(),
      `When finished, return a strict JSON object as answer matching WebArena-Verified FinalAgentResponse schema: {"task_type":"${taskType}","status":"SUCCESS"|"NOT_FOUND_ERROR"|"ACTION_NOT_ALLOWED_ERROR"|"PERMISSION_DENIED_ERROR"|"DATA_VALIDATION_ERROR"|"UNKNOWN_ERROR","retrieved_data":${taskType === 'RETRIEVE' ? '[...]' : 'null'},"error_details":null}. Status semantics: NOT_FOUND_ERROR = requested entity/order/review genuinely does not exist OR a RETRIEVE query finds zero matching items (do not return SUCCESS with []); ACTION_NOT_ALLOWED_ERROR = target exists, but the site's UI/business rules disallow, disable, or reject the requested mutation/state change (e.g. form/action blocked, cannot modify/cancel/notify/add history in its current state); PERMISSION_DENIED_ERROR = access denied/forbidden; DATA_VALIDATION_ERROR = input rejected by field validation; UNKNOWN_ERROR = unexpected technical/network failure only. When you have verified an error status (e.g. NOT_FOUND_ERROR or ACTION_NOT_ALLOWED_ERROR), still set outer completed=true so the verified FinalAgentResponse JSON is returned intact. Put exact typed values in retrieved_data for RETRIEVE tasks (pure counts/prices as numbers, while preserving displayed measurement units like "16 inches" when dimensions/units are shown; unless the task explicitly asks for objects with specific keys, return flat scalar strings/numbers rather than unrequested wrapper objects), or null for MUTATE/NAVIGATE.`,
    ].filter(Boolean).join('\n');

    tasks.push({
      id: `WA_${waId}`,
      externalTaskId: waId,
      suite: suiteName,
      site: primarySite,
      sites: rawSites,
      evalDimension: 'D1',
      category: 'external-benchmark',
      subcategory: 'webarena-verified-hard',
      complexity: rawSites.length > 1 ? 'high' : 'medium',
      difficulty: rawSites.length > 1 ? 3 : 2,
      title: `[WA-Verified #${waId}/${primarySite}] ${intent.slice(0, 72)}`,
      mode: 'browser_task',
      startUrl,
      goal,
      maxSteps,
      expectedTaskType: taskType,
      dimensions: [
        'external-webarena-verified',
        `wa-site:${primarySite}`,
        `wa-task:${waId}`,
      ],
      expect: {
        externalEvaluator: 'webarena-verified',
      },
    });
    if (limit && tasks.length >= limit) break;
  }

  return {
    version,
    name: 'WebArena-Verified (Hard) -> AAP Task Registry',
    suite: suiteName,
    fixtureSuite: 'none',
    source: 'https://github.com/ServiceNow/webarena-verified',
    dedupPolicy: { maxSameModeJaccard: 0.79 },
    tasks,
  };
}

function tryParseJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const match = /\{[\s\S]*\}/.exec(trimmed);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}

/**
 * 从单次 AAP 任务/试验结果提取标准 WebArena-Verified `agent_response.json` 结构。
 */
export function extractWebArenaAgentResponse(rawAnswer, { fallbackTaskType = 'RETRIEVE', ok = true, error = null } = {}) {
  const obj = (rawAnswer && typeof rawAnswer === 'object' && !Array.isArray(rawAnswer))
    ? rawAnswer
    : tryParseJson(typeof rawAnswer === 'string' ? rawAnswer : '');

  if (obj && typeof obj === 'object' && ('task_type' in obj || 'status' in obj || 'retrieved_data' in obj)) {
    const taskType = String(obj.task_type || fallbackTaskType).trim().toUpperCase();
    const status = normalizeWebArenaStatus(obj.status, ok);
    let retrieved;
    if (obj.retrieved_data === null) {
      retrieved = null;
    } else if (obj.retrieved_data === undefined) {
      retrieved = taskType === 'RETRIEVE' ? [] : null;
    } else {
      retrieved = Array.isArray(obj.retrieved_data) ? obj.retrieved_data : [obj.retrieved_data];
    }
    return {
      task_type: taskType,
      status,
      retrieved_data: retrieved,
      ...(obj.error_details ? { error_details: String(obj.error_details) } : {}),
    };
  }

  const retrieved = fallbackTaskType === 'RETRIEVE'
    ? (rawAnswer === null || rawAnswer === undefined || rawAnswer === ''
        ? []
        : (Array.isArray(rawAnswer) ? rawAnswer : [rawAnswer]))
    : null;
  return {
    task_type: fallbackTaskType,
    status: normalizeWebArenaStatus(null, ok),
    retrieved_data: retrieved,
    ...(error ? { error_details: String(error) } : {}),
  };
}

function resolveTaskExternalId(task) {
  if (task?.externalTaskId !== undefined && task?.externalTaskId !== null) return String(task.externalTaskId);
  const id = String(task?.id ?? '');
  return id.startsWith('WA_') ? id.slice(3) : id;
}

/**
 * 将 AAP run.mjs 产出的报告导出为 WebArena-Verified 官方评测目录：
 * - 单试验：<outDir>/<task_id>/agent_response.json
 * - 多试验：<outDir>/trial_<n>/<task_id>/agent_response.json（并同时在顶层写入第 1 试验兼容目录）
 */
export async function exportAapReportToWebArenaLogs(aapReport, { outDir, candidate = null } = {}) {
  if (!outDir) throw new Error('outDir is required');
  const runs = Array.isArray(aapReport?.runs) ? aapReport.runs : [];
  const chosenRun = candidate
    ? runs.find(r => r?.summary?.candidate === candidate)
    : runs[0];
  if (!chosenRun) throw new Error(`No matching run found in AAP report${candidate ? ` for candidate "${candidate}"` : ''}.`);

  await mkdir(outDir, { recursive: true });
  const tasks = Array.isArray(chosenRun.tasks) ? chosenRun.tasks : [];
  const exported = [];
  let maxTrials = 1;

  for (const task of tasks) {
    const waId = resolveTaskExternalId(task);
    const attempts = Array.isArray(task.attempts) && task.attempts.length > 0
      ? task.attempts
      : [{ attempt: 1, ok: Boolean(task.ok), answer: task.artifacts?.answer ?? null, error: task.error ?? null }];
    maxTrials = Math.max(maxTrials, attempts.length);

    for (let idx = 0; idx < attempts.length; idx += 1) {
      const a = attempts[idx];
      const trialNum = Number(a.attempt) || (idx + 1);
      const rawAnswer = a.answer !== undefined ? a.answer : task.artifacts?.answer;
      const responsePayload = extractWebArenaAgentResponse(rawAnswer, {
        fallbackTaskType: task.expectedTaskType || 'RETRIEVE',
        ok: Boolean(a.ok),
        error: a.error ?? null,
      });

      const trialTaskDir = path.join(outDir, `trial_${trialNum}`, waId);
      await mkdir(trialTaskDir, { recursive: true });
      const trialFile = path.join(trialTaskDir, 'agent_response.json');
      await writeFile(trialFile, JSON.stringify(responsePayload, null, 2) + '\n', 'utf8');

      // 第 1 次试验同时镜像到顶层 <outDir>/<task_id>/agent_response.json 方便直接跑单目录 eval-tasks
      if (idx === 0) {
        const rootTaskDir = path.join(outDir, waId);
        await mkdir(rootTaskDir, { recursive: true });
        await writeFile(path.join(rootTaskDir, 'agent_response.json'), JSON.stringify(responsePayload, null, 2) + '\n', 'utf8');
      }

      exported.push({ taskId: waId, trial: trialNum, file: trialFile, status: responsePayload.status });
    }
  }

  const manifest = {
    generatedAt: new Date().toISOString(),
    candidate: chosenRun.summary?.candidate ?? 'default',
    driver: chosenRun.summary?.driver ?? 'l2',
    model: chosenRun.summary?.model ?? null,
    taskCount: tasks.length,
    trials: maxTrials,
    evalCommands: maxTrials > 1
      ? Array.from({ length: maxTrials }, (_, i) => `uvx webarena-verified eval-tasks --output-dir ${path.join(outDir, `trial_${i + 1}`)}`)
      : [`uvx webarena-verified eval-tasks --output-dir ${outDir}`],
  };
  await writeFile(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { outDir, manifest, exportedCount: exported.length };
}

function normalizeEvalVerdict(item) {
  if (typeof item === 'boolean') return { ok: item, reason: null };
  if (typeof item === 'number') return { ok: item >= 1, reason: null };
  if (!item || typeof item !== 'object') return { ok: false, reason: 'Empty WebArena eval entry' };
  if (typeof item.passed === 'boolean') return { ok: item.passed, reason: item.error || item.reason || null };
  if (typeof item.pass === 'boolean') return { ok: item.pass, reason: item.error || item.reason || null };
  if (typeof item.success === 'boolean') return { ok: item.success, reason: item.error || item.reason || null };
  if (typeof item.status === 'string') {
    const upper = item.status.trim().toUpperCase();
    if (upper === 'PASS' || upper === 'PASSED' || upper === 'SUCCESS') return { ok: true, reason: null };
    return { ok: false, reason: item.error || item.reason || `status=${item.status}` };
  }
  if (typeof item.score === 'number') return { ok: item.score >= 1, reason: item.score >= 1 ? null : `score=${item.score}` };
  return { ok: false, reason: 'Unrecognized WebArena eval entry' };
}

function indexWebArenaEvalResults(evalOutput) {
  // 支持：
  // 1) 数组 [{ task_id, trial?, status/passed/score }]
  // 2) { results: [...] } 或 { tasks: [...] }
  // 3) { trials: [ { results: [...] }, ... ] }
  // 4) 对象映射 { "42": { status: "PASS" } }
  const byTask = new Map();
  const pushVerdict = (taskId, trial, entry) => {
    const key = String(taskId).replace(/^WA_/i, '');
    if (!byTask.has(key)) byTask.set(key, []);
    byTask.get(key).push({ trial, ...normalizeEvalVerdict(entry) });
  };

  if (Array.isArray(evalOutput)) {
    for (const item of evalOutput) {
      if (!item || typeof item !== 'object') continue;
      const tid = item.task_id ?? item.taskId ?? item.id;
      if (tid === undefined) continue;
      pushVerdict(tid, Number(item.trial) || null, item);
    }
    return byTask;
  }

  if (evalOutput && typeof evalOutput === 'object') {
    if (Array.isArray(evalOutput.trials)) {
      evalOutput.trials.forEach((trialPayload, idx) => {
        const sub = indexWebArenaEvalResults(trialPayload);
        for (const [tid, list] of sub.entries()) {
          for (const v of list) pushVerdict(tid, v.trial ?? (idx + 1), { passed: v.ok, reason: v.reason });
        }
      });
      return byTask;
    }
    const list = Array.isArray(evalOutput.results) ? evalOutput.results : (Array.isArray(evalOutput.tasks) ? evalOutput.tasks : null);
    if (list) return indexWebArenaEvalResults(list);
    for (const [tid, entry] of Object.entries(evalOutput)) {
      pushVerdict(tid, null, entry);
    }
  }
  return byTask;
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

/**
 * 将 WebArena-Verified 官方确定性评测结果与 AAP 遥测报告合并为标准 AAP 协议报告 JSON。
 */
export function importWebArenaEvalToProtocolReport(
  evalOutput,
  aapReport = null,
  {
    candidate = null,
    driver = null,
    model = null,
    protocol = {},
    targetK = null,
  } = {},
) {
  const verdictMap = indexWebArenaEvalResults(evalOutput);
  const baseRuns = Array.isArray(aapReport?.runs) ? aapReport.runs : [];
  const chosenRun = candidate
    ? baseRuns.find(r => r?.summary?.candidate === candidate)
    : baseRuns[0];
  const baseTasksByExtId = new Map();
  if (chosenRun && Array.isArray(chosenRun.tasks)) {
    for (const t of chosenRun.tasks) {
      baseTasksByExtId.set(resolveTaskExternalId(t), t);
    }
  }

  const allExtIds = new Set([...baseTasksByExtId.keys(), ...verdictMap.keys()]);
  const mergedTasks = [];
  let maxTrials = 1;

  for (const extId of allExtIds) {
    const base = baseTasksByExtId.get(extId);
    const verdicts = verdictMap.get(extId) || [];
    const baseAttempts = Array.isArray(base?.attempts) ? base.attempts : [];
    const trialCount = Math.max(verdicts.length, baseAttempts.length, 1);
    maxTrials = Math.max(maxTrials, trialCount);

    const attempts = [];
    for (let i = 0; i < trialCount; i += 1) {
      const trialNum = i + 1;
      const v = verdicts.find(item => item.trial === trialNum) ?? verdicts[i] ?? { ok: false, reason: 'Missing WebArena-Verified verdict' };
      const b = baseAttempts[i] ?? null;
      attempts.push({
        attempt: trialNum,
        ok: Boolean(v.ok),
        elapsedMs: b?.elapsedMs ?? base?.elapsedMs ?? 0,
        ratio: null,
        qualified: Boolean(v.ok),
        ...(b?.usage ? { usage: b.usage } : {}),
        ...(typeof b?.costUsd === 'number' ? { costUsd: b.costUsd } : {}),
        ...(v.ok ? {} : { error: v.reason || b?.error || 'WebArena-Verified assertion failed' }),
      });
    }

    const effK = Math.max(1, Math.floor(Number(targetK) || trialCount));
    const tm = computeTrialMetrics(attempts, effK, { earlyStopped: false });
    const passedAttempts = attempts.filter(a => a.ok);
    const ok = passedAttempts.length === attempts.length && attempts.length > 0;
    const totalUsage = base?.usage ?? sumUsage(attempts.map(a => a.usage).filter(Boolean));
    const costs = attempts.map(a => a.costUsd).filter(v => typeof v === 'number');
    const costUsd = typeof base?.costUsd === 'number'
      ? base.costUsd
      : (costs.length ? Math.round(costs.reduce((a, b) => a + b, 0) * 1_000_000) / 1_000_000 : null);
    const elapsedMs = median(passedAttempts.map(a => a.elapsedMs)) ?? median(attempts.map(a => a.elapsedMs)) ?? 0;

    mergedTasks.push({
      id: base?.id || `WA_${extId}`,
      externalTaskId: extId,
      suite: 'webarena-verified-hard',
      site: base?.site || 'web',
      evalDimension: 'D1',
      category: 'external-benchmark',
      subcategory: 'webarena-verified-hard',
      complexity: base?.complexity || 'high',
      difficulty: base?.difficulty || 3,
      title: base?.title || `[WA-Verified #${extId}]`,
      mode: 'browser_task',
      dimensions: base?.dimensions || ['external-webarena-verified', `wa-task:${extId}`],
      ok,
      passAt1: tm.passAt1,
      trialMetrics: tm,
      earlyStopped: false,
      passK: `${tm.passedTrials}/${tm.trials} (need ${tm.trials})`,
      qualifiedK: `${tm.passedTrials}/${tm.trials}`,
      elapsedMs,
      usage: totalUsage && (totalUsage.input_tokens > 0 || totalUsage.output_tokens > 0) ? totalUsage : null,
      ...(costUsd !== null ? { costUsd } : {}),
      ...(base?.toolCounts ? { toolCounts: base.toolCounts } : {}),
      attempts,
      error: ok ? null : (attempts.find(a => !a.ok)?.error || 'WebArena-Verified failed'),
    });
  }

  const resolvedCandidate = candidate || chosenRun?.summary?.candidate || 'default';
  const resolvedDriver = driver || chosenRun?.summary?.driver || 'l2';
  const resolvedModel = model || chosenRun?.summary?.model || resolvedCandidate;
  const resolvedK = Math.max(1, Math.floor(Number(targetK) || maxTrials));
  const elapsedList = mergedTasks.map(t => t.elapsedMs).filter(v => typeof v === 'number' && v > 0);
  const totalUsage = sumUsage(mergedTasks.map(t => t.usage).filter(Boolean));
  const costList = mergedTasks.map(t => t.costUsd).filter(v => typeof v === 'number');
  const totalCostUsd = costList.length ? Math.round(costList.reduce((a, b) => a + b, 0) * 1_000_000) / 1_000_000 : null;
  const toolDistribution = {};
  for (const t of mergedTasks) {
    if (!t.toolCounts) continue;
    for (const [k, v] of Object.entries(t.toolCounts)) toolDistribution[k] = (toolDistribution[k] || 0) + v;
  }

  const scorecard = computeProtocolScorecard(mergedTasks, protocol, {
    targetK: resolvedK,
    candidate: resolvedCandidate,
    driver: resolvedDriver,
    model: resolvedModel,
    medianElapsedMs: median(elapsedList),
    p95ElapsedMs: percentile(elapsedList, 95),
    totalUsage: totalUsage.input_tokens > 0 || totalUsage.output_tokens > 0 ? totalUsage : null,
    totalCostUsd,
    toolDistribution,
  });
  const awards = selectProtocolAwards([scorecard], protocol);
  const passed = mergedTasks.filter(t => t.ok).length;
  const firstAttemptPassed = mergedTasks.filter(t => t.attempts?.[0]?.ok).length;

  const summary = {
    candidate: resolvedCandidate,
    driver: resolvedDriver,
    model: resolvedModel,
    suite: 'webarena-verified-hard',
    passed,
    firstAttemptPassed,
    total: mergedTasks.length,
    passRate: `${passed}/${mergedTasks.length}`,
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
    ...(Object.keys(toolDistribution).length > 0 ? { toolDistribution } : {}),
    protocolScorecard: scorecard,
  };

  return {
    generatedAt: new Date().toISOString(),
    suite: 'webarena-verified-hard',
    protocol: {
      version: protocol?.version || '1.0',
      name: protocol?.name || 'AAP Browser Use Evaluation Protocol',
    },
    taskCount: mergedTasks.length,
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
    runs: [{ summary, tasks: mergedTasks }],
  };
}

function parseCliArgs(argv) {
  const opts = {
    mode: 'export-tasks',
    input: null,
    report: null,
    evalFile: null,
    out: null,
    outDir: null,
    siteMapFile: null,
    sites: null,
    ids: null,
    limit: null,
    candidate: 'deepseek-v4.1-flash',
    driver: 'l2',
    model: 'deepseek-v4.1-flash',
    trials: null,
    protocolFile: DEFAULT_PROTOCOL_FILE,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode' && argv[i + 1]) opts.mode = argv[++i].trim();
    else if (arg === '--input' && argv[i + 1]) opts.input = path.resolve(argv[++i]);
    else if (arg === '--report' && argv[i + 1]) opts.report = path.resolve(argv[++i]);
    else if (arg === '--eval' && argv[i + 1]) opts.evalFile = path.resolve(argv[++i]);
    else if (arg === '--out' && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (arg === '--site-map' && argv[i + 1]) opts.siteMapFile = path.resolve(argv[++i]);
    else if (arg === '--sites' && argv[i + 1]) opts.sites = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (arg === '--ids' && argv[i + 1]) opts.ids = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (arg === '--limit' && argv[i + 1]) opts.limit = Math.max(1, Number(argv[++i]) || 1);
    else if (arg === '--candidate' && argv[i + 1]) opts.candidate = argv[++i].trim();
    else if (arg === '--trials' && argv[i + 1]) opts.trials = Math.max(1, Number(argv[++i]) || 1);
    else if (arg === '--protocol-spec' && argv[i + 1]) opts.protocolFile = path.resolve(argv[++i]);
  }
  return opts;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.mode === 'export-tasks') {
    if (!opts.input) throw new Error('--input is required for --mode export-tasks');
    const raw = JSON.parse(await readFile(opts.input, 'utf8'));
    const siteMap = opts.siteMapFile ? JSON.parse(await readFile(opts.siteMapFile, 'utf8')) : {};
    const registry = convertWebArenaTasksToAapRegistry(raw, {
      siteMap,
      sites: opts.sites,
      ids: opts.ids,
      limit: opts.limit,
    });
    const serialized = JSON.stringify(registry, null, 2) + '\n';
    if (opts.out) {
      await mkdir(path.dirname(opts.out), { recursive: true });
      await writeFile(opts.out, serialized, 'utf8');
      console.log(JSON.stringify({ ok: true, out: opts.out, taskCount: registry.tasks.length }));
    } else {
      process.stdout.write(serialized);
    }
  } else if (opts.mode === 'export-responses') {
    if (!opts.report || !opts.outDir) throw new Error('--report and --out-dir are required for --mode export-responses');
    const report = JSON.parse(await readFile(opts.report, 'utf8'));
    const res = await exportAapReportToWebArenaLogs(report, { outDir: opts.outDir, candidate: opts.candidate });
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
  } else if (opts.mode === 'import-eval') {
    if (!opts.evalFile) throw new Error('--eval is required for --mode import-eval');
    const evalOutput = JSON.parse(await readFile(opts.evalFile, 'utf8'));
    const aapReport = opts.report ? JSON.parse(await readFile(opts.report, 'utf8')) : null;
    const protocol = await readFile(opts.protocolFile, 'utf8').then(s => JSON.parse(s)).catch(() => ({}));
    const merged = importWebArenaEvalToProtocolReport(evalOutput, aapReport, {
      candidate: opts.candidate,
      driver: opts.driver,
      model: opts.model,
      protocol,
      targetK: opts.trials,
    });
    const serialized = JSON.stringify(merged, null, 2) + '\n';
    if (opts.out) {
      await mkdir(path.dirname(opts.out), { recursive: true });
      await writeFile(opts.out, serialized, 'utf8');
      console.log(JSON.stringify({ ok: true, out: opts.out, summary: merged.runs[0].summary }, null, 2));
    } else {
      process.stdout.write(serialized);
    }
  } else {
    throw new Error(`Unsupported --mode "${opts.mode}". Expected export-tasks | export-responses | import-eval.`);
  }
}
