/**
 * AAP 全系统统一 Trace 引擎（纯 node:* 零第三方依赖）：
 * - 统一脱敏与全链路因果关联（traceId / parentTraceId / rootTraceId / sessionId）；
 * - 统一三端（hub / browser / desktop）与运行时（runtime）轨迹落盘、摘要聚合、自动异常打标；
 * - 单条轨迹根因诊断（时间瀑布、瓶颈占比、截图关联、父子调用树）；
 * - 跨端优化分析引擎（耗时归因、App/站点定位退化排行、Recipe 候选挖掘、版本回归对比）。
 * 供 mcp/hub.mjs、mcp/browser_task、mcp/computer_use、mcp/supervisor.mjs 与 src/cli 共同复用。
 */
import { randomUUID } from 'node:crypto';
import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  resolveBrowserTracesDir,
  resolveComputerTracesDir,
  resolveHubTracesDir,
  resolveRuntimeEventsPath,
} from './aap-paths.mjs';
import { getCachedAapRuntimeVersion } from './aap-version.mjs';
import { rotateJsonlIfOversized } from './artifact-gc.mjs';
import { buildPulseSummary } from './pulse-contract.mjs';
import { appendTraceEvent, appendTraceIndex, readRecipeEvidence, readTailJsonlEntries, readTraceEvents } from './trace-index.mjs';

export const VALID_TRACE_ID = /^[a-zA-Z0-9_-]{8,80}$/;

// Status lookup must also see cancelled RPCs and old entries outside the analytics window.
export async function findChildTraceIds(env, parentTraceId) {
  const ids = new Set();
  for (const domain of ['hub', 'browser', 'desktop']) {
    const file = await open(path.join(resolveDomainTracesDir(domain, env), 'index.jsonl'), 'r').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!file) continue;
    try {
      for await (const line of file.readLines()) {
        if (!line.includes(parentTraceId)) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (domain === 'hub') {
          if (row?.traceId === parentTraceId && Array.isArray(row.childTraceIds)) {
            for (const id of row.childTraceIds) ids.add(id);
          }
        } else if (row?.parentTraceId === parentTraceId) ids.add(row.traceId);
      }
    } finally {
      await file.close();
    }
  }
  return [...ids].filter(id => typeof id === 'string' && id !== parentTraceId && VALID_TRACE_ID.test(id));
}

/** otp/totp 按词边界锚定：匹配 otp、x-otp、otpCode、totp、myOtp，不误伤 screenshotPath/snapshotPath/rootPath 等诊断键。 */
const SECRET_KEY_RE = /(?:pass(?:word)?|pwd|secret|token|cookie|auth(?:orization)?|api[_-]?key|cvv|card|credential|private[_-]?key|bearer|jwt|(?:^|[^a-zA-Z])(?:totp|otp)|(?:totp|otp)(?=$|[^a-zA-Z])|(?:^|[_-])pin(?:$|[_-])|Pin(?:$|[^a-z])|^pin$|pin[_-]?code)/i;
/** camelCase 中缀的 otp/totp（myOtpCode、userOtpValue、myTotpCode）：大小写敏感匹配"小写字母 + otp + 大写字母"边界。 */
const CAMEL_OTP_KEY_RE = /(?<=[a-z])(?:[Tt]otp|[Oo]tp)(?=[A-Z])/;
const TEXT_VALUE_KEY_RE = /^(?:text|value|content|input|body)$/i;
/** 固定 URL 键：任何字符串值都按 URL 处理，非 http(s) 一律折叠为 [invalid_url]（不泄露 file:// 本地路径）。 */
const LEGACY_URL_KEY_RE = /^(?:startUrl|url|statusUrl)$/i;
/** 其余形似 URL 的键（url/uri/href 结尾）：仅当值是 http(s) URL 时只保留 origin+pathname，查询串与片段一律丢弃。 */
const URL_LIKE_KEY_RE = /(?:url|uri|href)$/i;
const HTTP_URL_PREFIX_RE = /^https?:\/\//i;
/** 任何带 >= 2 字符 scheme 的值（file://、javascript:、data:、mailto:、tel:、blob:）：载荷可能含本地路径或凭据，统一折叠；单字符冒号（Windows 盘符 C:）不算 scheme。 */
const SCHEME_LIKE_RE = /^[a-z][a-z0-9+.-]+:/i;
/** POSIX / UNC / Windows 盘符绝对路径。 */
const ABSOLUTE_PATH_RE = /^(?:\/|\\\\|[a-z]:[\\/])/i;
const DEFAULT_INDEX_SCAN_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_INDEX_SCAN_MAX_ENTRIES = 5000;

const TOOL_TIERS = {
  aap_discover: 'L0',
  browser_profiles: 'L0',
  browser_extract: 'L0',
  browser_inspect: 'L0',
  desktop_windows: 'L0',
  desktop_inspect: 'L0',
  browser_batch: 'L1',
  desktop_batch: 'L1',
  desktop_act: 'L1',
  aap_recipe: 'L1',
  browser_task: 'L2',
  desktop_task: 'L2',
  aap_guide: 'L3',
  browser_guide: 'L3',
  desktop_guide: 'L3',
  aap_resume: 'L3',
  aap_trace: 'L3',
  browser_trace: 'L3',
  desktop_trace: 'L3',
};

export function classifyToolTier(tool) {
  return TOOL_TIERS[String(tool || '')] || 'system';
}

export function normalizeAapVersion(value) {
  if (typeof value !== 'string') return 'unknown';
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'unknown') return 'unknown';
  return /^\d+\.\d+\.\d+/.test(trimmed) ? `v${trimmed}` : trimmed;
}

export function sanitizeUrlForTrace(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return undefined;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return `${parsed.origin}${parsed.pathname}`.slice(0, 200);
  } catch {
    return undefined;
  }
}

export function sanitizeTraceText(value, maxLen = 160) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/Basic\s+[A-Za-z0-9+/=]{6,}/gi, 'Basic [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/(?:sk|ghp|gho|xoxb|xoxp|AIza)[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * URL-like 键的值折叠：http(s) 只保留 origin+pathname；其他 scheme 或绝对路径折叠为 [invalid_url]；非 URL 语义返回 undefined。
 */
function foldUrlLikeValue(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (HTTP_URL_PREFIX_RE.test(trimmed)) return sanitizeUrlForTrace(trimmed) || '[invalid_url]';
  if (SCHEME_LIKE_RE.test(trimmed) || ABSOLUTE_PATH_RE.test(trimmed)) return '[invalid_url]';
  return undefined;
}

/**
 * 统一脱敏工具调用入参（不落真实密码/token/输入明文，保留排障所需的目标、动作类型、步数与开关）。
 */
export function sanitizeTraceArgs(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 3) return '[depth_limit]';
  if (typeof value === 'string') return sanitizeTraceText(value, 160);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const sample = value.slice(0, 8).map(item => sanitizeTraceArgs(item, depth + 1));
    return value.length > 8 ? { count: value.length, sample } : sample;
  }
  if (typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value).slice(0, 24);
    for (const key of keys) {
      const val = value[key];
      if (val === undefined) continue;
      if (SECRET_KEY_RE.test(key) || CAMEL_OTP_KEY_RE.test(key)) {
        out[key] = '[REDACTED]';
      } else if (typeof val === 'string' && LEGACY_URL_KEY_RE.test(key)) {
        out[key] = sanitizeUrlForTrace(val) || '[invalid_url]';
      } else if (URL_LIKE_KEY_RE.test(key) && typeof val === 'string' && foldUrlLikeValue(val) !== undefined) {
        out[key] = foldUrlLikeValue(val);
      } else if (URL_LIKE_KEY_RE.test(key) && Array.isArray(val)) {
        // URL-like 键下的数组：每个字符串元素按同一规则折叠，其余元素递归（沿用 8 元素采样与 count 摘要）。
        const sample = val.slice(0, 8).map(item => foldUrlLikeValue(item) ?? sanitizeTraceArgs(item, depth + 1));
        out[key] = val.length > 8 ? { count: val.length, sample } : sample;
      } else if (TEXT_VALUE_KEY_RE.test(key) && typeof val === 'string') {
        out[key] = `[len:${val.length}]`;
      } else if (key === 'steps' && Array.isArray(val)) {
        out.stepsCount = val.length;
        out.stepOps = val.slice(0, 12).map(s => (s && typeof s === 'object' ? (s.op || s.action || 'unknown') : 'unknown'));
      } else if (key === 'params' && val && typeof val === 'object' && !Array.isArray(val)) {
        out.paramKeys = Object.keys(val).slice(0, 16);
      } else if (key === 'recipeParams' && val && typeof val === 'object' && !Array.isArray(val)) {
        out.recipeParamKeys = Object.keys(val).slice(0, 16);
      } else {
        out[key] = sanitizeTraceArgs(val, depth + 1);
      }
    }
    return out;
  }
  return String(value).slice(0, 80);
}

/**
 * 从 MCP JSON-RPC _meta 中提取跨层链路上下文（parentTraceId / rootTraceId / sessionId）。
 */
export function extractTraceContextFromMeta(meta) {
  const ctx = meta?.aapTrace && typeof meta.aapTrace === 'object' ? meta.aapTrace : meta;
  if (!ctx || typeof ctx !== 'object') return {};
  const out = {};
  if (typeof ctx.parentTraceId === 'string' && VALID_TRACE_ID.test(ctx.parentTraceId)) {
    out.parentTraceId = ctx.parentTraceId;
  }
  if (typeof ctx.rootTraceId === 'string' && VALID_TRACE_ID.test(ctx.rootTraceId)) {
    out.rootTraceId = ctx.rootTraceId;
  }
  if (typeof ctx.sessionId === 'string' && /^[a-zA-Z0-9_.:-]{4,80}$/.test(ctx.sessionId)) {
    out.sessionId = ctx.sessionId;
  }
  if (typeof ctx.recipeName === 'string' && ctx.recipeName.trim()) {
    out.recipeName = ctx.recipeName.trim().slice(0, 120);
  }
  return out;
}

export function buildDownstreamTraceMeta(parentTraceId, inherited = {}, upstreamMeta = undefined) {
  const rootTraceId = inherited.rootTraceId || parentTraceId;
  const aapTrace = {
    parentTraceId,
    rootTraceId,
    ...(inherited.sessionId ? { sessionId: inherited.sessionId } : {}),
    ...(inherited.recipeName ? { recipeName: inherited.recipeName } : {}),
  };
  return {
    ...(upstreamMeta && typeof upstreamMeta === 'object' ? upstreamMeta : {}),
    aapTrace,
  };
}

/**
 * 记录基础设施/运行时生命周期事件（Supervisor 热重载/崩溃、Helper 毒化重启、CLI 更新锚点）。
 */
export async function appendRuntimeEvent(entry, { env = process.env } = {}) {
  const filePath = resolveRuntimeEventsPath(env);
  const runtime = getCachedAapRuntimeVersion({ component: entry?.component || 'aap' });
  const record = await appendTraceEvent(filePath, {
    aapVersion: runtime.aapVersion,
    platform: runtime.platform,
    pid: process.pid,
    ...entry,
  }).catch(() => null);
  await rotateJsonlIfOversized(filePath, { maxBytes: 5 * 1024 * 1024, keepLines: 2000 }).catch(() => {});
  return record;
}

export async function readRuntimeEvents(env = process.env, { limit = 50, component, kind } = {}) {
  const filePath = resolveRuntimeEventsPath(env);
  const { total, entries } = await readTailJsonlEntries(filePath, {
    limit,
    filter: item => {
      if (component && item.component !== component) return false;
      if (kind && item.kind !== kind) return false;
      return true;
    },
  });
  return { filePath, total, events: entries };
}

/**
 * 解析指定域的 Trace 目录。
 */
export function resolveDomainTracesDir(domain, env = process.env) {
  if (domain === 'hub') return resolveHubTracesDir(env);
  if (domain === 'desktop') return resolveComputerTracesDir(env);
  return resolveBrowserTracesDir(env);
}

/**
 * 创建统一格式的轨迹写入器（可用于 Hub 顶层及任意工具域）。
 */
export async function createUnifiedTrace({
  domain = 'hub',
  tool = 'unknown',
  prefix,
  traceDir,
  env = process.env,
  meta = {},
} = {}) {
  const dir = traceDir || resolveDomainTracesDir(domain, env);
  const tag = prefix || (domain === 'hub' ? 'hub' : domain === 'desktop' ? 'cu' : 'bu');
  const id = `${tag}_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const file = path.join(dir, `${id}.jsonl`);
  const runtime = getCachedAapRuntimeVersion({ component: meta.component || (domain === 'hub' ? 'aap' : `aap_${domain}`) });
  const startedAt = performance.now();
  const recordedEvents = [];
  let indexed = false;

  const baseMeta = {
    domain,
    tool,
    tier: classifyToolTier(tool),
    aapVersion: meta.aapVersion ?? runtime.aapVersion,
    ...(runtime.componentVersion ? { componentVersion: runtime.componentVersion } : {}),
    ...(runtime.gitSha ? { gitSha: runtime.gitSha } : {}),
    platform: meta.platform ?? runtime.platform,
    ...meta,
  };

  const record = async (event, data = {}) => {
    const entry = await appendTraceEvent(file, { event, ...data });
    recordedEvents.push(entry);
    return entry;
  };

  await record('trace_started', baseMeta);

  return {
    id,
    file,
    dir,
    domain,
    tool,
    startedAt,
    markIndexed: () => { indexed = true; },
    isIndexed: () => indexed,
    events: () => recordedEvents,
    record,
    summarize(overrideTotalMs) {
      const summary = summarizeTraceEvents(recordedEvents, { domain });
      if (typeof overrideTotalMs === 'number') summary.totalMs = Math.round(overrideTotalMs);
      return summary;
    },
    async finish({ ok, status, errorCode, errorSummary, extraIndex = {}, extraSummary = {} } = {}) {
      const elapsedMs = Math.round(performance.now() - startedAt);
      const summary = summarizeTraceEvents(recordedEvents, { domain });
      summary.totalMs = elapsedMs;
      const resolvedStatus = status || (ok ? 'ok' : 'failed');
      await record('trace_summary', { ...summary, ...extraSummary }).catch(() => {});
      await record('trace_finished', {
        ok: Boolean(ok),
        status: resolvedStatus,
        elapsedMs,
        ...(errorCode ? { errorCode } : {}),
        ...(errorSummary ? { errorSummary: sanitizeTraceText(errorSummary, 220) } : {}),
      }).catch(() => {});
      if (!indexed) {
        await appendTraceIndex(path.join(dir, 'index.jsonl'), {
          traceId: id,
          domain,
          tool,
          tier: baseMeta.tier,
          aapVersion: baseMeta.aapVersion,
          ...(baseMeta.gitSha ? { gitSha: baseMeta.gitSha } : {}),
          ...(baseMeta.componentVersion ? { componentVersion: baseMeta.componentVersion } : {}),
          platform: baseMeta.platform,
          ...(baseMeta.parentTraceId ? { parentTraceId: baseMeta.parentTraceId } : {}),
          ...(baseMeta.rootTraceId ? { rootTraceId: baseMeta.rootTraceId } : {}),
          ...(baseMeta.sessionId ? { sessionId: baseMeta.sessionId } : {}),
          ok: Boolean(ok),
          status: resolvedStatus,
          elapsedMs,
          breakdownMs: summary.breakdownMs,
          steps: summary.counts.actionCount,
          modelRequests: summary.counts.modelRequests,
          tokens: summary.usage,
          targeting: summary.counts.targeting,
          anomalyTags: summary.anomalyTags,
          ...(summary.childTraceIds.length > 0 ? { childTraceIds: summary.childTraceIds } : {}),
          ...(errorCode ? { errorCode } : {}),
          ...(errorSummary ? { errorSummary: sanitizeTraceText(errorSummary, 180) } : {}),
          ...extraIndex,
        }).catch(() => {});
        indexed = true;
      }
      return { elapsedMs, summary };
    },
  };
}

/**
 * 统一跨端事件流聚合器：
 * 同时兼容 Hub / Browser / Desktop 事件，输出耗时拆解、计数、定位分布、截图列表、子轨迹与自动异常标签。
 */
export function summarizeTraceEvents(events, { domain } = {}) {
  const actionsByType = {};
  const targeting = { a11yId: 0, ocrId: 0, rawCoord: 0, none: 0 };
  const fidelity = { fast: 0, balanced: 0, high: 0 };
  const executionMode = { background_ax: 0, semantic_ax: 0, micro_borrow: 0, physical: 0 };
  let modelRequests = 0;
  let observeCount = 0;
  let actionCount = 0;
  let errorCount = 0;
  let noChangeCount = 0;
  let axFallbackCount = 0;
  let emptyA11yCount = 0;
  let helperIssueCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadInputTokens = 0;
  let cacheCreationInputTokens = 0;

  let modelMs = 0;
  let observeMs = 0;
  let a11yMs = 0;
  let captureMs = 0;
  let actionMs = 0;
  let settleMs = 0;
  let waitMs = 0;
  let ipcMs = 0;

  const timedEntries = [];
  const screenshots = [];
  const screenshotSet = new Set();
  const childTraceIds = [];
  const childSet = new Set();
  const anomalySet = new Set();
  let detectedDomain = domain || 'unknown';
  let sawFocusDrift = false;
  let sawBlocked = false;
  let sawTimeout = false;
  let sawGatewayUnavailable = false;
  let sawRecipeAssertionFailed = false;
  let sawTabOrExtIssue = false;

  const addShot = p => {
    if (typeof p === 'string' && p.trim() && !screenshotSet.has(p) && screenshots.length < 12) {
      screenshotSet.add(p);
      screenshots.push(p);
    }
  };
  const addChild = id => {
    if (typeof id === 'string' && VALID_TRACE_ID.test(id) && !childSet.has(id) && childTraceIds.length < 16) {
      childSet.add(id);
      childTraceIds.push(id);
    }
  };

  for (const ev of events || []) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.domain && detectedDomain === 'unknown') detectedDomain = ev.domain;
    const dur = typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs)
      ? ev.durationMs
      : (typeof ev.elapsedMs === 'number' && Number.isFinite(ev.elapsedMs) ? ev.elapsedMs : 0);

    addShot(ev.screenshotPath);
    addShot(ev.path);
    if (ev.childTraceId) addChild(ev.childTraceId);
    if (Array.isArray(ev.replicaTraceIds)) {
      for (const rid of ev.replicaTraceIds) addChild(rid);
    }

    const evName = ev.event;
    const errCode = String(ev.errorCode || ev.code || ev.error || '');

    if (evName === 'model_turn') {
      modelRequests += 1;
      modelMs += dur;
      inputTokens += ev.inputTokens ?? 0;
      outputTokens += ev.outputTokens ?? 0;
      cacheReadInputTokens += ev.cacheReadInputTokens ?? ev.cache_read_input_tokens ?? 0;
      cacheCreationInputTokens += ev.cacheCreationInputTokens ?? ev.cache_creation_input_tokens ?? 0;
      timedEntries.push({ event: 'model_turn', turn: ev.turn, durationMs: dur, plannedTools: ev.plannedTools });
    } else if (evName === 'observe' || evName === 'inspect') {
      observeCount += 1;
      observeMs += dur;
      a11yMs += ev.a11yMs ?? 0;
      captureMs += ev.captureMs ?? 0;
      if (ev.fidelityTier && fidelity[ev.fidelityTier] !== undefined) fidelity[ev.fidelityTier] += 1;
      if (ev.a11yCount === 0 && !ev.a11ySkipReason) emptyA11yCount += 1;
      timedEntries.push({ event: evName, tag: ev.tag, durationMs: dur, fidelityTier: ev.fidelityTier });
    } else if (evName === 'action' || evName === 'batch_step' || evName === 'atomic_action') {
      actionCount += 1;
      const actName = ev.action || ev.op || ev.stepSpec?.op || 'unknown';
      actionsByType[actName] = (actionsByType[actName] ?? 0) + 1;
      if (actName === 'wait') waitMs += dur;
      else actionMs += dur;
      if (ev.targeting === 'a11y_id') targeting.a11yId += 1;
      else if (ev.targeting === 'ocr_id') targeting.ocrId += 1;
      else if (ev.targeting === 'raw_coord') targeting.rawCoord += 1;
      else targeting.none += 1;
      if (ev.executionMode && executionMode[ev.executionMode] !== undefined) executionMode[ev.executionMode] += 1;
      if (ev.postDiff?.sawChange === false) noChangeCount += 1;
      if (ev.postDiff?.focusChanged === true && ev.postDiff?.unexpectedFocusDrift) sawFocusDrift = true;
      if (ev.ok === false) errorCount += 1;
      timedEntries.push({ event: evName, step: ev.step, action: actName, durationMs: dur, targeting: ev.targeting });
    } else if (evName === 'tool_result') {
      const actName = ev.tool || 'browser_tool';
      actionsByType[actName] = (actionsByType[actName] ?? 0) + 1;
      const isObserveTool = actName === 'snapshot' || actName === 'query' || actName === 'audit'
        || actName === 'diagnostics' || actName === 'screenshot' || actName === 'annotate';
      if (isObserveTool) {
        observeCount += 1;
        observeMs += dur;
        if (actName === 'screenshot' || actName === 'annotate') captureMs += dur;
      } else {
        actionCount += 1;
        actionMs += dur;
      }
      if (ev.ok === false) errorCount += 1;
      timedEntries.push({ event: 'tool_result', tool: actName, durationMs: dur, ok: ev.ok });
    } else if (evName === 'wait_for_settle') {
      settleMs += dur;
      if (ev.sawChange === false || String(ev.note || '').includes('sawChange=false')) noChangeCount += 1;
      timedEntries.push({ event: 'wait_for_settle', step: ev.step, durationMs: dur });
    } else if (evName === 'downstream_rpc' || evName === 'elicitation_wait') {
      ipcMs += dur;
      timedEntries.push({ event: evName, tool: ev.tool, durationMs: dur, ok: ev.ok });
    } else if (evName === 'ax_fallback_physical') {
      axFallbackCount += 1;
    } else if (evName === 'helper_rpc_error' || evName === 'helper_restarted') {
      helperIssueCount += 1;
      errorCount += 1;
    } else if (evName === 'observation_window_changed' || evName === 'human_takeover') {
      sawFocusDrift = true;
    } else if (evName === 'recipe_assertion' && ev.ok === false) {
      sawRecipeAssertionFailed = true;
      errorCount += 1;
    } else if (evName === 'guard_blocked' || evName === 'blocked' || evName === 'policy_gate') {
      if (ev.blocked || ev.decision === 'require_approval' || ev.decision === 'deny' || evName !== 'policy_gate') {
        sawBlocked = true;
      }
      if (evName === 'guard_blocked') errorCount += 1;
    } else if (evName === 'task_completed') {
      // 兼容旧版未逐轮记录 model_turn 的 browser_task，同时汇总 direct-tools 的 timings 拆解
      if (modelRequests === 0 && typeof ev.modelRequests === 'number') modelRequests = ev.modelRequests;
      if (modelMs === 0 && typeof ev.timings?.model?.totalMs === 'number') modelMs = ev.timings.model.totalMs;
      if (inputTokens === 0 && ev.usage?.input_tokens) inputTokens = ev.usage.input_tokens;
      if (outputTokens === 0 && ev.usage?.output_tokens) outputTokens = ev.usage.output_tokens;
      if (cacheReadInputTokens === 0 && ev.usage?.cache_read_input_tokens) cacheReadInputTokens = ev.usage.cache_read_input_tokens;
      if (cacheCreationInputTokens === 0 && ev.usage?.cache_creation_input_tokens) cacheCreationInputTokens = ev.usage.cache_creation_input_tokens;
      if (observeMs === 0 && typeof ev.timings === 'object' && ev.timings) {
        const directObs = (ev.timings.extractMs || 0) + (ev.timings.probeMs || 0) + (ev.timings.snapshotMs || 0) + (ev.timings.captureMs || 0);
        if (directObs > 0) observeMs += directObs;
        if (captureMs === 0 && ev.timings.captureMs > 0) captureMs += ev.timings.captureMs;
        if (waitMs === 0 && ev.timings.waitMs > 0) waitMs += ev.timings.waitMs;
        if (ipcMs === 0 && ((ev.timings.nativeConnectMs || 0) + (ev.timings.tabCleanupMs || 0)) > 0) {
          ipcMs += (ev.timings.nativeConnectMs || 0) + (ev.timings.tabCleanupMs || 0);
        }
        if (actionMs === 0 && ((ev.timings.gotoMs || 0) + (ev.timings.batchMs || 0)) > 0) {
          actionMs += (ev.timings.gotoMs || 0) + (ev.timings.batchMs || 0);
        }
      }
    } else if (evName === 'action_error' || evName === 'task_failed' || evName === 'atomic_action_error' || evName === 'tool_rejected' || evName === 'tool_interrupted') {
      errorCount += 1;
    }

    if (/TIMEOUT|TIMED_OUT|ABORTED/i.test(errCode)) sawTimeout = true;
    if (/L2_GATEWAY_UNAVAILABLE/i.test(errCode)) sawGatewayUnavailable = true;
    if (/RECIPE_ASSERTION_FAILED/i.test(errCode)) sawRecipeAssertionFailed = true;
    if (/TASK_TAB_DETACHED|EXTENSION_UNRESPONSIVE|SNAPSHOT_CHANGED/i.test(errCode)) sawTabOrExtIssue = true;
    if (/FOREGROUND_LOCKED|WINDOW_NOT_FOUND/i.test(errCode)) sawFocusDrift = true;
    if (/SENSITIVE_WINDOW_BLOCKED|APPROVAL_REQUIRED|HUMAN_CHANNEL_REQUIRED|APPROVAL_REJECTED/i.test(errCode)) sawBlocked = true;
  }

  let totalMs = 0;
  if (Array.isArray(events) && events.length >= 2) {
    const firstTs = Date.parse(events[0]?.ts);
    const lastTs = Date.parse(events[events.length - 1]?.ts);
    if (Number.isFinite(firstTs) && Number.isFinite(lastTs) && lastTs >= firstTs) {
      totalMs = lastTs - firstTs;
    }
  }
  const summaryEv = [...(events || [])].reverse().find(e => e?.event === 'task_summary' || e?.event === 'trace_summary');
  if (typeof summaryEv?.totalMs === 'number' && summaryEv.totalMs > 0) totalMs = summaryEv.totalMs;
  const finishEv = [...(events || [])].reverse().find(e => e?.event === 'trace_finished' || e?.event === 'task_completed' || e?.event === 'task_failed');
  if (totalMs === 0 && typeof finishEv?.elapsedMs === 'number') totalMs = finishEv.elapsedMs;

  // 自动标注优化与排障异常标签
  const effectiveTotal = Math.max(totalMs, modelMs + observeMs + actionMs + settleMs + waitMs + ipcMs);
  if (effectiveTotal >= 4000 && modelMs / effectiveTotal >= 0.65) anomalySet.add('MODEL_LATENCY_DOMINATED');
  if (effectiveTotal >= 3000 && observeMs / effectiveTotal >= 0.45) anomalySet.add('OBSERVE_LATENCY_HIGH');
  const targetedTotal = targeting.a11yId + targeting.ocrId + targeting.rawCoord;
  if (targetedTotal >= 2 && targeting.rawCoord / targetedTotal >= 0.5) anomalySet.add('HIGH_RAW_COORD_RATIO');
  if (emptyA11yCount >= 2) anomalySet.add('A11Y_EMPTY_FALLBACK');
  if (axFallbackCount >= 1) anomalySet.add('AX_FALLBACK_PHYSICAL');
  if (noChangeCount >= 2) anomalySet.add('INEFFECTIVE_ACTION_LOOP');
  if (sawFocusDrift) anomalySet.add('FOCUS_OR_WINDOW_DRIFT');
  if (helperIssueCount >= 1) anomalySet.add('HELPER_UNSTABLE');
  if (sawRecipeAssertionFailed) anomalySet.add('RECIPE_ASSERTION_FAILED');
  if (sawBlocked) anomalySet.add('SAFETY_GUARD_BLOCKED');
  if (sawTimeout) anomalySet.add('TIMEOUT');
  if (sawGatewayUnavailable) anomalySet.add('L2_GATEWAY_UNAVAILABLE');
  if (sawTabOrExtIssue) anomalySet.add('TAB_OR_EXTENSION_UNSTABLE');

  const slowestSteps = timedEntries
    .filter(e => e.durationMs > 0)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 5);
  const pulseSummary = buildPulseSummary(events);

  return {
    totalMs: Math.round(totalMs),
    breakdownMs: {
      modelMs: Math.round(modelMs),
      observeMs: Math.round(observeMs),
      a11yMs: Math.round(a11yMs),
      captureMs: Math.round(captureMs),
      actionMs: Math.round(actionMs),
      settleMs: Math.round(settleMs),
      waitMs: Math.round(waitMs),
      ipcMs: Math.round(ipcMs),
    },
    counts: {
      modelRequests,
      observeCount,
      actionCount,
      actionsByType,
      targeting,
      fidelity,
      executionMode,
      errorCount,
      noChangeCount,
      axFallbackCount,
      emptyA11yCount,
      helperIssueCount,
    },
    usage: {
      inputTokens,
      outputTokens,
      ...(cacheReadInputTokens > 0 ? { cacheReadInputTokens } : {}),
      ...(cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
    },
    slowestSteps,
    screenshots,
    childTraceIds,
    anomalyTags: [...anomalySet],
    ...(pulseSummary.totalPulseEvents > 0 ? { pulseSummary, overlapMs: pulseSummary.overlapMs } : {}),
  };
}

/**
 * 单条轨迹自动根因诊断：将原始事件与摘要转化为 Agent / 人类可直接执行的定位与优化结论。
 */
export function diagnoseSingleTrace(events, summary) {
  const sum = summary || summarizeTraceEvents(events);
  const findings = [];
  const bd = sum.breakdownMs;
  const accounted = Math.max(1, sum.totalMs, bd.modelMs + bd.observeMs + bd.actionMs + bd.settleMs + bd.waitMs + bd.ipcMs);

  const phases = [
    { phase: 'model', durationMs: bd.modelMs },
    { phase: 'observe', durationMs: bd.observeMs },
    { phase: 'action', durationMs: bd.actionMs },
    { phase: 'settle', durationMs: bd.settleMs },
    { phase: 'wait', durationMs: bd.waitMs },
    { phase: 'ipc', durationMs: bd.ipcMs },
  ].sort((a, b) => b.durationMs - a.durationMs);
  const topPhase = phases[0];
  const primaryBottleneck = topPhase && topPhase.durationMs > 0
    ? {
        phase: topPhase.phase,
        durationMs: topPhase.durationMs,
        sharePct: Math.min(100, Math.round((topPhase.durationMs / accounted) * 1000) / 10),
      }
    : null;

  const tags = new Set(sum.anomalyTags || []);
  const errors = (events || []).filter(e =>
    ['action_error', 'task_failed', 'tool_interrupted', 'recovery_required', 'atomic_action_error', 'inspect_error', 'desktop_windows_error', 'desktop_guide_error', 'helper_rpc_error', 'tool_rejected', 'guard_blocked', 'blocked'].includes(e?.event)
    || e?.ok === false
    || ['failed', 'blocked'].includes(e?.status),
  );

  if (errors.length > 0) {
    const firstErr = errors[0];
    const errCodeText = firstErr.errorCode || firstErr.code || firstErr.error || 'EXECUTION_ERROR';
    const errDetail = firstErr.message || firstErr.detail || firstErr.errorSummary || firstErr.error || errCodeText;
    findings.push({
      code: errCodeText,
      severity: 'error',
      title: `执行过程发生 ${errors.length} 次错误/拦截`,
      evidence: sanitizeTraceText(`${firstErr.event}: ${errDetail}`, 220),
      suggestion: /APPROVAL_REQUIRED|SENSITIVE_WINDOW_BLOCKED|HUMAN_CHANNEL_REQUIRED/.test(String(errCodeText))
        ? '该操作命中安全护栏等待人类确认；请核对拦截详情并在确认后携原 operationId / approvalId 续跑。'
        : '优先核对首个失败事件前后的 observe/action 记录及关联截图，区分目标定位偏差与权限/策略拦截。',
    });
  }
  if (tags.has('HIGH_RAW_COORD_RATIO')) {
    findings.push({
      code: 'HIGH_RAW_COORD_RATIO',
      severity: 'warning',
      title: '大量步骤退化为裸坐标点击（raw_coord）',
      evidence: `targeting=${JSON.stringify(sum.counts.targeting)}`,
      suggestion: '优先使用 A11y elementId（e# / ax_press）或 OCR ID（t#）；若目标应用 UIA 树为空，建议开启 hybrid/vision 或改用快捷键。',
    });
  }
  if (tags.has('A11Y_EMPTY_FALLBACK')) {
    findings.push({
      code: 'A11Y_EMPTY_FALLBACK',
      severity: 'warning',
      title: `多次观测 A11y 树为空（${sum.counts.emptyA11yCount} 次）`,
      evidence: `observeCount=${sum.counts.observeCount}, emptyA11yCount=${sum.counts.emptyA11yCount}`,
      suggestion: '该窗口可能为自绘/Canvas/Electron 未暴露 UIA 树，可直接使用 groundingMode="hybrid" 或通过快捷键/菜单操作。',
    });
  }
  if (tags.has('AX_FALLBACK_PHYSICAL')) {
    findings.push({
      code: 'AX_FALLBACK_PHYSICAL',
      severity: 'warning',
      title: `后台 AX 动作失败并回退物理键鼠（${sum.counts.axFallbackCount} 次）`,
      evidence: '控件不支持 UIA Invoke/ValuePattern 或元素句柄过期',
      suggestion: '可在下次调用前缩小窗口变更频率，或针对该控件改用 hotkey / 物理点击。',
    });
  }
  if (tags.has('INEFFECTIVE_ACTION_LOOP')) {
    findings.push({
      code: 'INEFFECTIVE_ACTION_LOOP',
      severity: 'warning',
      title: `检测到 ${sum.counts.noChangeCount} 次无界面变化的无效动作`,
      evidence: `noChangeCount=${sum.counts.noChangeCount}`,
      suggestion: '检查点击坐标是否偏离或控件处于禁用态，核对对应步骤截图并换用元素定位或键盘快捷键。',
    });
  }
  if (tags.has('MODEL_LATENCY_DOMINATED')) {
    findings.push({
      code: 'MODEL_LATENCY_DOMINATED',
      severity: 'info',
      title: `耗时主要由内部模型推理主导（${primaryBottleneck?.sharePct ?? 0}%）`,
      evidence: `modelMs=${bd.modelMs}ms / totalMs=${sum.totalMs}ms, requests=${sum.counts.modelRequests}, tokens=${sum.usage.inputTokens}+${sum.usage.outputTokens}`,
      suggestion: '若该流程高频重复，先查看优化报告中的步骤证据与收益评估。',
    });
  }
  if (tags.has('OBSERVE_LATENCY_HIGH')) {
    findings.push({
      code: 'OBSERVE_LATENCY_HIGH',
      severity: 'info',
      title: `画面观测/抓取耗时偏高（observeMs=${bd.observeMs}ms）`,
      evidence: `a11yMs=${bd.a11yMs}ms, captureMs=${bd.captureMs}ms, observeCount=${sum.counts.observeCount}`,
      suggestion: '优先指定 targetApp/targetWindowId 走窗口局部抓取，或用 desktop_batch 合并连续动作减少观测次数。',
    });
  }
  if (tags.has('FOCUS_OR_WINDOW_DRIFT')) {
    findings.push({
      code: 'FOCUS_OR_WINDOW_DRIFT',
      severity: 'warning',
      title: '执行期间发生窗口切换、关闭或前台焦点漂移',
      evidence: '检测到 observation_window_changed / FOREGROUND_LOCKED / human_takeover',
      suggestion: '避免在管理员权限窗口前景时注入输入；优先采用 background=true 或 L3 guideMode="copilot"。',
    });
  }
  if (tags.has('HELPER_UNSTABLE')) {
    findings.push({
      code: 'HELPER_UNSTABLE',
      severity: 'error',
      title: `原生 Desktop Helper 发生异常/重启（${sum.counts.helperIssueCount} 次）`,
      evidence: '检测到 helper_rpc_error 或 helper_restarted',
      suggestion: '检查 aap doctor 与 runtime/events.jsonl 中的 Helper 退出原因与 stderr 尾部日志。',
    });
  }

  if (!events?.length || events.some(hasUncertainOutcome)) {
    findings.push({ code: 'OUTCOME_UNVERIFIED', severity: 'warning', title: '缺少完成证据',
      evidence: '未决操作或轨迹为空', suggestion: '先核对目标端状态和操作账本，避免重复执行。' });
  }
  for (const tag of tags) {
    if (!findings.some(f => f.code === tag)) findings.push({
      code: tag, severity: 'warning', title: '轨迹异常', evidence: tag, suggestion: '核对事件和最终回执。',
    });
  }
  const severity = findings.some(f => f.severity === 'error')
    ? 'error'
    : (findings.some(f => f.severity === 'warning') ? 'warning' : 'ok');

  return {
    severity,
    primaryBottleneck,
    anomalyTags: sum.anomalyTags,
    findings,
    screenshots: sum.screenshots,
  };
}

/**
 * 在 hub / browser / desktop 三端自动定位并读取单条轨迹详情（含摘要、自动诊断与可选父子调用树）。
 */
export async function readTraceDetail(env = process.env, {
  domain = 'all',
  traceId,
  limit = 100,
  includeTree = true,
  _depth = 0,
} = {}) {
  if (!VALID_TRACE_ID.test(String(traceId || ''))) {
    throw Object.assign(new Error(`Invalid traceId: "${traceId}"`), { code: 'INVALID_TRACE_ID' });
  }
  const preferredOrder = domain === 'hub' || domain === 'browser' || domain === 'desktop'
    ? [domain]
    : (traceId.startsWith('hub_')
        ? ['hub', 'desktop', 'browser']
        : traceId.startsWith('cu_')
          ? ['desktop', 'hub', 'browser']
          : ['browser', 'hub', 'desktop']);

  let resolvedDomain = null;
  let resolvedFile = null;
  for (const cand of preferredOrder) {
    const candidateFile = path.join(resolveDomainTracesDir(cand, env), `${traceId}.jsonl`);
    const exists = await stat(candidateFile).then(s => s.isFile(), () => false);
    if (exists) {
      resolvedDomain = cand;
      resolvedFile = candidateFile;
      break;
    }
  }
  if (!resolvedFile || !resolvedDomain) {
    throw Object.assign(new Error(`Trace "${traceId}" not found in domain "${domain}".`), { code: 'TRACE_NOT_FOUND' });
  }

  const { totalEvents, events: allEvents, corruptLines } = await readTraceEvents(resolvedFile);
  const summary = summarizeTraceEvents(allEvents, { domain: resolvedDomain });
  const diagnosis = diagnoseSingleTrace(allEvents, summary);
  const capped = Math.max(1, Math.min(500, Number(limit) || 100));

  let children = [];
  if (includeTree && _depth < 2 && summary.childTraceIds.length > 0) {
    for (const childId of summary.childTraceIds.slice(0, 6)) {
      const child = await readTraceDetail(env, {
        domain: 'all',
        traceId: childId,
        limit: 40,
        includeTree: true,
        _depth: _depth + 1,
      }).catch(() => null);
      if (child) {
        children.push({
          traceId: child.traceId,
          domain: child.domain,
          totalEvents: child.totalEvents,
          summary: child.summary,
          diagnosis: child.diagnosis,
          ...(child.children?.length ? { children: child.children } : {}),
        });
      }
    }
  }

  const startEv = allEvents.find(e => e?.event === 'trace_started' || e?.event === 'task_started') || {};
  return {
    traceId,
    domain: resolvedDomain,
    file: resolvedFile,
    tool: startEv.tool || undefined,
    parentTraceId: startEv.parentTraceId || undefined,
    rootTraceId: startEv.rootTraceId || undefined,
    sessionId: startEv.sessionId || undefined,
    totalEvents,
    corruptLines,
    summary,
    diagnosis,
    ...(children.length > 0 ? { children } : {}),
    events: allEvents.slice(-capped),
  };
}

export function classifyFailureReason(error) {
  const lower = String(error || '').toLowerCase();
  if (/sensitive_window_blocked|sensitive_blocked|blocked_sensitive|human_takeover|approval_required|user_access_required|human_channel_required|approval_rejected/.test(lower)) {
    return 'safety_guard_blocked';
  }
  if (/recipe_assertion_failed|recipe_disabled|recipe_param_missing/.test(lower)) return 'recipe_failure';
  if (/l2_gateway_unavailable/.test(lower)) return 'gateway_unavailable';
  if (/max_steps_reached|agent_turns_exhausted/.test(lower)) return 'step_or_turn_limit';
  if (/^task_cancelled\b|cancelled by caller/.test(lower)) return 'cancelled';
  if (/429|rate.?limit|quota|额度|限流/.test(lower)) return 'quota_or_rate_limit';
  if (/helper_exited|helper_timeout|extension_unresponsive|task_tab_detached/.test(lower)) return 'runtime_unstable';
  if (/timeout|timed out|超时|etimedout/.test(lower)) return 'timeout';
  if (/target_identity_changed|snapshot_changed|target_unavailable|window_not_found|foreground_locked/.test(lower)) return 'target_drift';
  if (/desktop_busy|operation_busy|resource_lease_busy/.test(lower)) return 'resource_busy';
  return 'execution_error';
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function hasUncertainOutcome(row) {
  return Boolean(row && (/unknown|pending|uncertain/i.test(row.effect) ||
    (row.completionStatus && row.completionStatus !== 'verified') || row.status === 'unknown'));
}

export function normalizeIndexEntry(item, indexPath, fallbackDomain) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const traceId = typeof item.traceId === 'string' ? item.traceId.trim() : '';
  if (!traceId) return null;
  const domain = item.domain === 'hub' || item.domain === 'browser' || item.domain === 'desktop'
    ? item.domain
    : fallbackDomain;

  const stopReason = typeof item.stopReason === 'string' && item.stopReason.trim()
    ? item.stopReason.trim()
    : (item.blocked === 'sensitive'
        ? 'sensitive_blocked'
        : (typeof item.blocked === 'string' && item.blocked !== 'none' ? `blocked:${item.blocked}` : undefined));
  const isBlocked = item.status === 'blocked'
    || stopReason === 'sensitive_blocked'
    || item.blocked === 'sensitive'
    || item.errorCode === 'SENSITIVE_WINDOW_BLOCKED'
    || item.errorCode === 'APPROVAL_REQUIRED'
    || item.errorCode === 'POINT_APPROVAL_REQUIRED'
    || item.errorCode === 'HUMAN_CHANNEL_REQUIRED'
    || item.errorCode === 'USER_ACCESS_REQUIRED'
    || item.errorCode === 'APPROVAL_REJECTED';
  const status = isBlocked ? 'blocked' : (item.ok === true && (!item.status || item.status === 'ok') ? 'ok' : 'failed');

  const tool = typeof item.tool === 'string' && item.tool.trim()
    ? item.tool.trim()
    : (domain === 'browser' ? 'browser_task' : domain === 'desktop' ? 'desktop_task' : 'aap_hub');
  const summary = typeof item.goal === 'string' && item.goal.trim() ? item.goal.trim() : tool;
  const errSummary = typeof item.errorSummary === 'string' ? item.errorSummary.trim() : '';
  const errorText = typeof item.errorCode === 'string' && item.errorCode.trim()
    ? `${item.errorCode.trim()}${errSummary ? `: ${errSummary}` : ''}`
    : (errSummary || (stopReason && status !== 'ok' ? stopReason : ''));

  const targetKey = typeof item.targetApp === 'string' && item.targetApp.trim()
    ? item.targetApp.trim()
    : (typeof item.focusedApp === 'string' && item.focusedApp.trim()
        ? item.focusedApp.trim()
        : (typeof item.url?.origin === 'string' && item.url.origin.trim()
            ? item.url.origin.trim()
            : (typeof item.origin === 'string' && item.origin.trim() ? item.origin.trim() : undefined)));

  const tokensObj = item.tokens || item.usage;
  const inputTokens = Number(tokensObj?.inputTokens ?? tokensObj?.input_tokens ?? 0) || 0;
  const outputTokens = Number(tokensObj?.outputTokens ?? tokensObj?.output_tokens ?? 0) || 0;
  const cacheReadInputTokens = Number(tokensObj?.cacheReadInputTokens ?? tokensObj?.cache_read_input_tokens ?? 0) || 0;
  const cacheCreationInputTokens = Number(tokensObj?.cacheCreationInputTokens ?? tokensObj?.cache_creation_input_tokens ?? 0) || 0;

  return {
    file: indexPath,
    traceId,
    domain,
    tool,
    tier: item.tier || classifyToolTier(tool),
    summary: summary.slice(0, 120),
    status,
    aapVersion: normalizeAapVersion(item.aapVersion),
    ...(/^[a-f0-9]{7,40}$/i.test(item.gitSha) ? { gitSha: item.gitSha } : {}),
    ...(typeof item.model === 'string' && item.model ? { model: item.model } : {}),
    ...(typeof item.componentVersion === 'string' && item.componentVersion.trim() ? { componentVersion: item.componentVersion.trim() } : {}),
    ...(typeof item.platform === 'string' && item.platform.trim() ? { platform: item.platform.trim() } : {}),
    ...(stopReason ? { stopReason } : {}),
    recordedAt: typeof item.ts === 'string' ? item.ts : '',
    durationMs: typeof item.elapsedMs === 'number' && Number.isFinite(item.elapsedMs) ? item.elapsedMs : 0,
    ...(status !== 'ok' && errorText ? { error: errorText } : {}),
    ...(typeof item.parentTraceId === 'string' ? { parentTraceId: item.parentTraceId } : {}),
    ...(typeof item.rootTraceId === 'string' ? { rootTraceId: item.rootTraceId } : {}),
    ...(typeof item.sessionId === 'string' ? { sessionId: item.sessionId } : {}),
    ...(/^[a-f0-9]{64}$/.test(item.workflowHash) ? { workflowHash: item.workflowHash } : {}),
    ...(typeof item.completionStatus === 'string' ? { completionStatus: item.completionStatus } : {}),
    ...(typeof item.effect === 'string' ? { effect: item.effect } : {}),
    ...(typeof item.verifiedBy === 'string' ? { verifiedBy: item.verifiedBy } : {}),
    ...(typeof item.operationId === 'string' ? { operationId: item.operationId } : {}),
    ...(typeof item.recipeName === 'string' ? { recipeName: item.recipeName } : {}),
    ...(targetKey ? { target: targetKey } : {}),
    ...(Array.isArray(item.childTraceIds) && item.childTraceIds.length > 0 ? { childTraceIds: item.childTraceIds } : {}),
    ...(Array.isArray(item.anomalyTags) && item.anomalyTags.length > 0 ? { anomalyTags: item.anomalyTags } : {}),
    ...(item.breakdownMs && typeof item.breakdownMs === 'object' ? { breakdownMs: item.breakdownMs } : {}),
    ...(item.targeting && typeof item.targeting === 'object' ? { targeting: item.targeting } : {}),
    ...(typeof item.steps === 'number' ? { steps: item.steps } : {}),
    ...(typeof item.modelRequests === 'number' ? { modelRequests: item.modelRequests } : {}),
    ...(tokensObj && (inputTokens > 0 || outputTokens > 0 || cacheReadInputTokens > 0 || item.modelRequests === 0) ? {
      tokens: {
        inputTokens,
        outputTokens,
        ...(cacheReadInputTokens > 0 ? { cacheReadInputTokens } : {}),
        ...(cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
      },
    } : {}),
  };
}

/**
 * 有界尾部索引读取：为过滤与统计查询施加字节/条数上限，避免超长 index.jsonl 触发全量读盘 OOM。
 */
async function readBoundedIndexTail(filePath, {
  scan, maxBytes = DEFAULT_INDEX_SCAN_MAX_BYTES,
  maxEntries = DEFAULT_INDEX_SCAN_MAX_ENTRIES,
} = {}) {
  const capBytes = Math.max(4096, Number(maxBytes) || DEFAULT_INDEX_SCAN_MAX_BYTES);
  const capEntries = Math.max(1, Number(maxEntries) || DEFAULT_INDEX_SCAN_MAX_ENTRIES);
  let raw = '';
  let startOffset = 0;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fileSize;
    try {
      const info = await stat(filePath);
      fileSize = info.size;
    } catch (err) {
      if (err?.code === 'ENOENT') return [];
      throw err;
    }
    if (fileSize === 0) return [];
    scan.indexBytes = fileSize;
    const bytesToRead = Math.min(fileSize, capBytes);
    startOffset = fileSize - bytesToRead;
    const buf = Buffer.alloc(bytesToRead);
    const fh = await open(filePath, 'r');
    let totalRead = 0;
    try {
      while (totalRead < bytesToRead) {
        const { bytesRead } = await fh.read(buf, totalRead, bytesToRead - totalRead, startOffset + totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
    } finally {
      await fh.close();
    }
    if (totalRead === 0 && startOffset > 0 && attempt === 0) {
      continue;
    }
    scan.bytesRead = totalRead;
    scan.truncated = totalRead < fileSize;
    raw = buf.subarray(0, totalRead).toString('utf8');
    break;
  }
  if (startOffset > 0) {
    const firstNl = raw.indexOf('\n');
    raw = firstNl >= 0 ? raw.slice(firstNl + 1) : '';
  }
  const lines = raw.split(/\r?\n/);
  const entries = [];
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      if (entries.length >= capEntries) { scan.truncated = true; break; }
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') entries.push(parsed);
      else scan.invalidLines += 1;
    } catch {
      scan.invalidLines += 1;
    }
  }
  return entries;
}

/**
 * 统一列出三端（hub / browser / desktop）已索引轨迹，支持多维过滤。
 */
export async function listUnifiedTraces(env = process.env, {
  source = 'all',
  tool,
  status,
  aapVersion,
  operationId,
  recipeName,
  anomalyTag,
  onlyFailed = false,
  tailLimit, coverage = [],
  maxTailBytes = DEFAULT_INDEX_SCAN_MAX_BYTES,
  maxEntries = DEFAULT_INDEX_SCAN_MAX_ENTRIES,
} = {}) {
  const targets = [];
  if (source === 'hub' || source === 'all') {
    targets.push({ domain: 'hub', indexPath: path.join(resolveHubTracesDir(env), 'index.jsonl') });
  }
  if (source === 'browser' || source === 'all') {
    targets.push({ domain: 'browser', indexPath: path.join(resolveBrowserTracesDir(env), 'index.jsonl') });
  }
  if (source === 'desktop' || source === 'all') {
    targets.push({ domain: 'desktop', indexPath: path.join(resolveComputerTracesDir(env), 'index.jsonl') });
  }

  let results = [];
  for (const target of targets) {
    const scan = { domain: target.domain, indexBytes: 0, bytesRead: 0, truncated: false, invalidLines: 0 };
    coverage.push(scan);
    const entries = await readBoundedIndexTail(target.indexPath, {
      scan, maxBytes: maxTailBytes, maxEntries: tailLimit > 0 ? Math.min(tailLimit, maxEntries) : maxEntries,
    });
    scan.scanned = entries.length;
    for (const item of entries) {
      const normalized = normalizeIndexEntry(item, target.indexPath, target.domain);
      if (normalized) {
        results.push(normalized);
        if (normalized.recordedAt) {
          scan.newestAt ??= normalized.recordedAt;
          scan.oldestAt = normalized.recordedAt;
        }
      } else scan.invalidLines += 1;
    }
  }

  const normalizedVer = aapVersion ? normalizeAapVersion(aapVersion) : undefined;
  if (tool) results = results.filter(r => r.tool === tool);
  if (status) results = results.filter(r => r.status === status);
  if (onlyFailed) results = results.filter(r => r.status !== 'ok');
  if (normalizedVer) results = results.filter(r => r.aapVersion === normalizedVer);
  if (operationId) results = results.filter(r => r.operationId === operationId);
  if (recipeName) results = results.filter(r => r.recipeName === recipeName);
  if (anomalyTag) results = results.filter(r => r.anomalyTags?.includes(anomalyTag));

  return results.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
}

// Implicit IDs hash goal + target and are reused across distinct runs.
function explicitOperation(row) {
  return row.operationId && !/^browser_implicit:[a-f0-9]{24}$/.test(row.operationId) ? row.operationId : null;
}

// Only merge retries of the same explicit operation on the same version.
function taskMetrics(items) {
  const parents = new Set(items.map(r => r.parentTraceId).filter(Boolean));
  const ids = new Set(items.map(r => r.traceId));
  for (const r of items) {
    if (r.childTraceIds?.some(id => ids.has(id))) parents.add(r.traceId);
  }
  const tasks = new Map();
  const seen = new Set();
  let unlinkedCalls = 0;
  for (const r of items) {
    if (parents.has(r.traceId) || !/^(browser|desktop)_(task|batch)$/.test(r.tool) || seen.has(r.traceId)) continue;
    seen.add(r.traceId);
    const operation = explicitOperation(r);
    if (!operation) unlinkedCalls++;
    const key = JSON.stringify([r.aapVersion, r.tool, operation, operation ? null : r.traceId]);
    const task = tasks.get(key) || { calls: 0, modelRequests: 0, durationMs: 0, tokens: 0, missing: false, success: false };
    task.calls++;
    task.modelRequests += r.domain !== 'hub' && Number.isFinite(r.modelRequests) ? r.modelRequests : NaN;
    task.durationMs += r.durationMs > 0 ? r.durationMs : NaN;
    task.success ||= r.status === 'ok' && !hasUncertainOutcome(r);
    if (r.tokens && r.domain !== 'hub') task.tokens += (r.tokens.inputTokens ?? 0) + (r.tokens.outputTokens ?? 0);
    else task.missing = true;
    tasks.set(key, task);
  }
  const successes = [...tasks.values()].filter(task => task.success);
  const measured = successes.filter(task => !task.missing);
  const modeled = successes.filter(task => Number.isFinite(task.modelRequests));
  const mean = (rows, field) => rows.length ? Math.round(rows.reduce((n, row) => n + row[field], 0) * 100 / rows.length) / 100 : null;
  const p95 = (rows, field) => rows.length ? percentile(rows.map(row => row[field]).sort((a, b) => a - b), 95) : null;
  return {
    tasks: tasks.size, successes: successes.length, tokenSamples: measured.length, unlinkedCalls,
    modelSamples: modeled.length, modelRequestsPerSuccess: mean(modeled, 'modelRequests'),
    p95ModelRequests: p95(modeled, 'modelRequests'),
    callsPerSuccess: mean(successes, 'calls'), tokensPerSuccess: mean(measured, 'tokens'),
    p95DurationMs: p95(successes.filter(task => Number.isFinite(task.durationMs)), 'durationMs'),
    p95Calls: p95(successes, 'calls'), p95Tokens: p95(measured, 'tokens'),
  };
}

function groupRecipes(records, includeLocalhost) {
  // 6. 自动挖掘可编译为确定性 Recipe 的高频热路径候选（涵盖 L2 探索与高频无名临时批处理，带 JIT 晋升门槛）
  // 默认过滤本地回环临时端口（127.0.0.1 / localhost / [::1]），防止评测固件随机端口挤占真实业务配方推荐。
  const EPHEMERAL_LOOPBACK_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;
  const includeLocalhostCandidates = Boolean(includeLocalhost);
  const candidateMap = new Map();
  for (const r of records) {
    if (r.domain === 'hub' || r.status !== 'ok' || !r.target || hasUncertainOutcome(r) || r.recipeName) continue;
    if (!includeLocalhostCandidates && r.domain === 'browser' && EPHEMERAL_LOOPBACK_RE.test(String(r.target))) continue;
    const isL2Task = r.tool === 'browser_task' || r.tool === 'desktop_task';
    const isAdHocBatch = (r.tool === 'browser_batch' || r.tool === 'desktop_batch') && !r.recipeName;
    if (!isL2Task && !isAdHocBatch) continue;
    const hash = /^[a-f0-9]{64}$/.test(r.workflowHash) ? r.workflowHash : null;
    const key = JSON.stringify([r.domain, r.tool, r.target, hash]);
    const cur = candidateMap.get(key) ?? {
      domain: r.domain,
      target: r.target,
      tool: r.tool,
      hash, runs: new Set(), okRuns: 0,
      totalDurationMs: 0,
      totalSteps: 0,
      samples: [],
    };
    cur.samples.push(r);
    const run = explicitOperation(r) || r.traceId;
    if (!run || cur.runs.has(run)) continue;
    cur.runs.add(run);
    cur.okRuns += 1;
    cur.totalDurationMs += r.durationMs;
    cur.totalSteps += typeof r.steps === 'number' ? r.steps : 0;
    candidateMap.set(key, cur);
  }
  return candidateMap;
}

function rankRecipeGroups(groups, { preflight, select } = {}) {
  return [...groups.values()]
    .filter(c => c.okRuns >= 2)
    .map(c => {
      const avgDurationMs = Math.round(c.totalDurationMs / c.okRuns);
      const avgSteps = c.totalSteps > 0 ? Math.round((c.totalSteps / c.okRuns) * 10) / 10 : 0;
      const isL2 = c.tool === 'browser_task' || c.tool === 'desktop_task';
      // JIT 热路径晋升门槛：近窗至少成功 3 次且有明显省时/多步收益（防一次性脚本膨胀入库）
      const eligible = Boolean(c.hash) && c.okRuns >= 3 && (isL2 || avgDurationMs >= 2000 || avgSteps >= 3);
      const sampleTraceId = c.verifiedSample ?? c.samples[0].traceId;
      const readyForPromotion = eligible && (!preflight || Boolean(c.verifiedSample));
      return {
        ...(select ? { group: c } : {}),
        domain: c.domain,
        tool: c.tool,
        target: c.target,
        okRuns: c.okRuns,
        avgDurationMs,
        ...(avgSteps > 0 ? { avgSteps } : {}),
        readyForPromotion,
        promotionHint: readyForPromotion
          ? 'Meets JIT hot-path threshold (>=3 successful runs); promote and merge into a deterministic recipe.'
          : eligible ? 'No verified recipe detail available. Observe only.'
          : 'Insufficient step evidence, repetitions or expected savings. Observe only.',
        sampleTraceId,
        ...(readyForPromotion ? { suggestedCommand: `aap recipe compile-from-trace ${sampleTraceId} --domain ${c.domain} --dry-run --json` } : {}),
      };
    })
    .sort((a, b) => Number(b.readyForPromotion) - Number(a.readyForPromotion) || b.okRuns - a.okRuns || b.avgDurationMs - a.avgDurationMs)
    .slice(0, 5);
}

// Recheck only the top candidates against surviving details. Missing files cost no compilation budget.
export async function analyzeStoredTraces(records, options = {}, env = process.env) {
  const groups = groupRecipes(records, options.includeLocalhost);
  const files = new Map();
  for (const candidate of rankRecipeGroups(groups, { select: true })) {
    if (!candidate.readyForPromotion) continue;
    const { group } = candidate;
    const dir = resolveDomainTracesDir(group.domain, env);
    if (!files.has(dir)) files.set(dir, new Set(await readdir(dir).catch(() => [])));
    let checked = 0;
    for (const { traceId } of group.samples) {
      if (!VALID_TRACE_ID.test(traceId) || !files.get(dir).has(traceId + '.jsonl')) continue;
      if (++checked > 10) break;
      if (await readRecipeEvidence(path.join(dir, traceId + '.jsonl'), group.domain).catch(() => null)) {
        group.verifiedSample = traceId;
        break;
      }
    }
  }
  return analyzeUnifiedTraces(records, { ...options, recipeGroups: groups });
}

/**
 * 跨端综合分析与优化洞察引擎（耗时归因、定位健康度、Recipe 候选、版本回归对比）。
 */
export function analyzeUnifiedTraces(records, {
  source = 'all',
  coverage = [], windowDays = null,
  compareFrom,
  compareTo,
  includeLocalhost = false,
  recipeGroups,
} = {}) {
  const succeeded = records.filter(r => r.status === 'ok').length;
  const failed = records.filter(r => r.status === 'failed').length;
  const blocked = records.filter(r => r.status === 'blocked').length;
  const total = records.length;
  const successRate = total > 0 ? Math.round((succeeded / total) * 1000) / 10 : null;

  const summarizeGroup = items => {
    const okCount = items.filter(i => i.status === 'ok').length;
    const failCount = items.filter(i => i.status === 'failed').length;
    const blockCount = items.filter(i => i.status === 'blocked').length;
    const durations = items.map(i => i.durationMs).filter(v => v > 0).sort((a, b) => a - b);
    const avgDurationMs = durations.length > 0 ? Math.round(durations.reduce((s, v) => s + v, 0) / durations.length) : 0;
    const tokenTotals = items.map(i => (i.tokens?.inputTokens ?? 0) + (i.tokens?.outputTokens ?? 0)).filter(v => v > 0);
    const avgTokens = tokenTotals.length > 0 ? Math.round(tokenTotals.reduce((s, v) => s + v, 0) / tokenTotals.length) : 0;
    return {
      taskMetrics: taskMetrics(items),
      total: items.length,
      succeeded: okCount,
      failed: failCount,
      blocked: blockCount,
      successRate: items.length > 0 ? Math.round((okCount / items.length) * 1000) / 10 : 100,
      avgDurationMs,
      p50DurationMs: percentile(durations, 50),
      p95DurationMs: percentile(durations, 95),
      avgTokens,
    };
  };

  // 1. 按版本统计
  const verMap = new Map();
  for (const r of records) {
    const ver = r.aapVersion || 'unknown';
    const list = verMap.get(ver) ?? [];
    list.push(r);
    verMap.set(ver, list);
  }
  const byVersion = [...verMap.entries()].map(([aapVersion, items]) => ({
    aapVersion,
    ...summarizeGroup(items),
  })).sort((a, b) => {
    if (a.aapVersion === 'unknown') return 1;
    if (b.aapVersion === 'unknown') return -1;
    return b.aapVersion.localeCompare(a.aapVersion, undefined, { numeric: true });
  });

  // 2. 按工具统计（含阶段耗时归因）
  const toolMap = new Map();
  for (const r of records) {
    const key = `${r.domain}::${r.tool}`;
    const list = toolMap.get(key) ?? [];
    list.push(r);
    toolMap.set(key, list);
  }
  const byTool = [...toolMap.values()].map(items => {
    const first = items[0];
    let modelSum = 0; let observeSum = 0; let actionSum = 0; let settleSum = 0; let ipcSum = 0; let withBd = 0;
    for (const item of items) {
      if (item.breakdownMs) {
        withBd += 1;
        modelSum += item.breakdownMs.modelMs || 0;
        observeSum += item.breakdownMs.observeMs || 0;
        actionSum += item.breakdownMs.actionMs || 0;
        settleSum += item.breakdownMs.settleMs || 0;
        ipcSum += item.breakdownMs.ipcMs || 0;
      }
    }
    const phaseTotal = modelSum + observeSum + actionSum + settleSum + ipcSum;
    const breakdownSharePct = withBd > 0 && phaseTotal > 0
      ? {
          model: Math.round((modelSum / phaseTotal) * 1000) / 10,
          observe: Math.round((observeSum / phaseTotal) * 1000) / 10,
          action: Math.round((actionSum / phaseTotal) * 1000) / 10,
          settle: Math.round((settleSum / phaseTotal) * 1000) / 10,
          ipc: Math.round((ipcSum / phaseTotal) * 1000) / 10,
        }
      : undefined;
    return {
      tool: first.tool,
      domain: first.domain,
      tier: first.tier,
      ...summarizeGroup(items),
      ...(breakdownSharePct ? { breakdownSharePct } : {}),
    };
  }).sort((a, b) => b.total - a.total);

  // 3. 失败根因聚类
  const clusterMap = new Map();
  for (const r of records) {
    if (r.status === 'ok') continue;
    const category = r.error ? classifyFailureReason(r.error) : 'missing_error_detail';
    const key = `${category}::${r.tool}`;
    const existing = clusterMap.get(key) ?? {
      category,
      tool: r.tool,
      count: 0,
      sampleTraceIds: [],
      sampleError: r.error?.slice(0, 200) || '缺少错误详情',
    };
    existing.count += 1;
    if (existing.sampleTraceIds.length < 5 && !existing.sampleTraceIds.includes(r.traceId)) {
      existing.sampleTraceIds.push(r.traceId);
    }
    clusterMap.set(key, existing);
  }
  const failureClusters = [...clusterMap.values()].sort((a, b) => b.count - a.count);

  // 4. 异常标签统计
  const anomalyMap = new Map();
  for (const r of records) {
    for (const tag of r.anomalyTags || []) {
      const cur = anomalyMap.get(tag) ?? { tag, count: 0, sampleTraceIds: [] };
      cur.count += 1;
      if (cur.sampleTraceIds.length < 5 && !cur.sampleTraceIds.includes(r.traceId)) cur.sampleTraceIds.push(r.traceId);
      anomalyMap.set(tag, cur);
    }
  }
  const anomalySummary = [...anomalyMap.values()].sort((a, b) => b.count - a.count);

  // 5. 定位健康度（按 targetApp / origin 统计）
  const targetMap = new Map();
  for (const r of records) {
    if (!r.target || !r.targeting) continue;
    const key = `${r.domain}::${r.target}`;
    const cur = targetMap.get(key) ?? {
      domain: r.domain, target: r.target, runs: 0, a11yId: 0, ocrId: 0, rawCoord: 0,
    };
    cur.runs += 1;
    cur.a11yId += r.targeting.a11yId || 0;
    cur.ocrId += r.targeting.ocrId || 0;
    cur.rawCoord += r.targeting.rawCoord || 0;
    targetMap.set(key, cur);
  }
  const targetingHealth = [...targetMap.values()]
    .map(item => {
      const denom = item.a11yId + item.ocrId + item.rawCoord;
      const rawCoordPct = denom > 0 ? Math.round((item.rawCoord / denom) * 1000) / 10 : 0;
      const a11yPct = denom > 0 ? Math.round((item.a11yId / denom) * 1000) / 10 : 0;
      return { ...item, totalTargetedActions: denom, a11yPct, rawCoordPct };
    })
    .filter(item => item.totalTargetedActions > 0)
    .sort((a, b) => b.rawCoordPct - a.rawCoordPct || b.runs - a.runs)
    .slice(0, 10);

  const recipeCandidates = rankRecipeGroups(recipeGroups ?? groupRecipes(records, includeLocalhost), { preflight: Boolean(recipeGroups) });

  // 7. 版本回归对比
  let versionComparison = null;
  if (compareFrom && compareTo) {
    const vFrom = normalizeAapVersion(compareFrom);
    const vTo = normalizeAapVersion(compareTo);
    const fromRow = byVersion.find(v => v.aapVersion === vFrom) || null;
    const toRow = byVersion.find(v => v.aapVersion === vTo) || null;
    const reasons = [];
    if (!fromRow || !toRow) reasons.push('missing_version');
    if (vFrom === vTo || [vFrom, vTo].includes('unknown')) reasons.push('invalid_pair');
    if (Math.min(fromRow?.total || 0, toRow?.total || 0) < 20) reasons.push('small_sample');
    if ([vFrom, vTo].some(v => new Set((verMap.get(v) ?? []).map(r => r.gitSha).filter(Boolean)).size > 1)) reasons.push('mixed_build');
    const cohort = version => (verMap.get(version) || []).map(r =>
      JSON.stringify([r.domain, r.tool, r.platform, r.target, r.model, r.workflowHash])).sort();
    if (JSON.stringify(cohort(vFrom)) !== JSON.stringify(cohort(vTo))) reasons.push('different_workload');
    if ([fromRow, toRow].some(row => row && row.taskMetrics.successes !== row.taskMetrics.tokenSamples)) reasons.push('missing_tokens');
    if (coverage.some(s => s.truncated || s.invalidLines)) reasons.push('partial_index');
    if ([vFrom, vTo].some(v => verMap.get(v)?.some(r => !r.platform || !r.target || !r.operationId || !r.durationMs || !/^[a-f0-9]{64}$/.test(r.workflowHash) || hasUncertainOutcome(r)))) reasons.push('insufficient_evidence');
    versionComparison = {
      comparable: !reasons.length, reasons,
      from: vFrom,
      to: vTo,
      baseline: fromRow,
      candidate: toRow,
      delta: fromRow && toRow
        ? {
            successRateDeltaPct: Math.round((toRow.successRate - fromRow.successRate) * 10) / 10,
            p95DurationDeltaMs: toRow.p95DurationMs - fromRow.p95DurationMs,
            avgTokensDelta: toRow.avgTokens - fromRow.avgTokens,
          }
        : null,
    };
  }

  // 8. 可行动优化建议
  const recommendations = [];
  if (records.length === 0) {
    recommendations.push('当前尚无 Trace 记录；执行 Hub / Browser Use / Computer Use 工具后会自动落盘脱敏索引。');
  }
  for (const cluster of failureClusters.slice(0, 3)) {
    const sample = cluster.sampleTraceIds[0] ?? '-';
    if (cluster.category === 'timeout') {
      recommendations.push(`工具 ${cluster.tool} 出现 ${cluster.count} 次超时，建议用 aap trace show ${sample} 定位慢步骤。`);
    } else if (cluster.category === 'safety_guard_blocked') {
      recommendations.push(`工具 ${cluster.tool} 触发 ${cluster.count} 次安全拦截/人工确认，请按护栏提示确认后携原 operationId 续跑。`);
    } else if (cluster.category === 'quota_or_rate_limit') {
      recommendations.push(`工具 ${cluster.tool} 出现 ${cluster.count} 次限流或配额不足，建议高频路径沉淀为 L1 确定性配方（aap recipe）。`);
    } else if (cluster.category === 'runtime_unstable') {
      recommendations.push(`工具 ${cluster.tool} 出现 ${cluster.count} 次底层运行态异常（Helper/扩展掉线），建议核对 runtime/events.jsonl 与 aap doctor。`);
    } else {
      recommendations.push(`工具 ${cluster.tool} 出现 ${cluster.count} 次异常（${cluster.category}），建议用 aap trace show ${sample} 查看诊断现场。`);
    }
  }
  for (const h of targetingHealth.filter(item => item.rawCoordPct >= 50 && item.runs >= 2).slice(0, 2)) {
    recommendations.push(`目标 ${h.target}（${h.domain}）裸坐标点击占比高达 ${h.rawCoordPct}%（${h.runs} 次），建议优化该应用的 A11y/OCR 定位或改用快捷键。`);
  }
  for (const cand of recipeCandidates.filter(c => c.readyForPromotion).slice(0, 2)) {
    const isL2Cand = cand.tool === 'browser_task' || cand.tool === 'desktop_task';
    const candLabel = isL2Cand ? `L2 任务（${cand.tool}）` : `高频批处理（${cand.tool}）`;
    recommendations.push(`${candLabel}在 ${cand.target} 已成功执行 ${cand.okRuns} 次（均耗 ${(cand.avgDurationMs / 1000).toFixed(1)}s），建议编译为零 LLM 配方：${cand.suggestedCommand}`);
  }
  for (const t of byTool) {
    if (t.p95DurationMs >= 120_000) {
      recommendations.push(`工具 ${t.tool} P95 耗时达 ${Math.round(t.p95DurationMs / 1000)}s，建议改走 L0/L1 工具或沉淀配方。`);
    }
  }
  if (records.some(hasUncertainOutcome)) recommendations.push('存在未确认的操作结果，先核对操作账本和目标端状态。');
  if (anomalySummary.length) recommendations.push('检查异常标签及相关轨迹，确认目标端结果。');
  if (coverage.some(scan => scan.truncated || scan.invalidLines)) recommendations.push('索引窗口截断或含损坏记录，统计仅覆盖可读样本。');
  if (records.length > 0 && recommendations.length === 0) {
    recommendations.push('窗口内可见记录，无显著失败聚集或定位退化。');
  }

  const suggestedCommands = [];
  if (failureClusters[0]?.sampleTraceIds[0]) {
    suggestedCommands.push(`aap trace show ${failureClusters[0].sampleTraceIds[0]} --tree --json`);
  }
  if (recipeCandidates[0]?.readyForPromotion) {
    suggestedCommands.push(recipeCandidates[0].suggestedCommand);
  }

  return {
    source,
    windowDays,
    taskMetrics: taskMetrics(records),
    coverage, totalTraces: total,
    succeeded,
    failed,
    blocked,
    successRate,
    byVersion,
    byTool,
    failureClusters,
    anomalySummary,
    targetingHealth,
    recipeCandidates,
    ...(versionComparison ? { versionComparison } : {}),
    recommendations,
    suggestedCommands,
  };
}

export function extractHubToolOutcome(res, parsedPayload) {
  const sc = parsedPayload ?? res?.structuredContent ?? null;
  const operationId = [sc?.operationId, sc?.error?.operationId, sc?.error?.details?.operationId, sc?.operation?.operationId, sc?.approval?.operationId, sc?.operation?.id]
    .find(id => typeof id === 'string' && id.trim());
  if (sc?.status === 'approval_required') {
    return {
      ok: false,
      status: 'blocked',
      errorCode: 'APPROVAL_REQUIRED',
      errorSummary: sc.message || 'Action requires human approval.',
      childTraceId: typeof sc.traceId === 'string' ? sc.traceId : undefined,
      operationId,
    };
  }
  const isErr = Boolean(res?.isError) || sc?.ok === false;
  const errObj = sc?.error;
  const errorCode = isErr
    ? (typeof errObj === 'object' && errObj?.code ? String(errObj.code) : ([sc?.errorCode, sc?.code].find(c => typeof c === 'string' && c) ?? 'TOOL_ERROR'))
    : undefined;
  const errorSummary = isErr
    ? (typeof errObj === 'object' && errObj?.message ? String(errObj.message) : (typeof sc?.message === 'string' ? sc.message : (typeof res?.content?.[0]?.text === 'string' ? res.content[0].text : '')))
    : undefined;
  const isBlocked = isErr && /SENSITIVE_WINDOW_BLOCKED|APPROVAL_REQUIRED|HUMAN_CHANNEL_REQUIRED|APPROVAL_REJECTED|USER_ACCESS_REQUIRED/.test(String(errorCode || ''));
  return {
    ok: !isErr,
    status: isBlocked ? 'blocked' : (isErr ? 'failed' : 'ok'),
    errorCode,
    errorSummary,
    childTraceId: typeof sc?.traceId === 'string' ? sc.traceId : undefined,
    operationId,
  };
}

/**
 * 供 mcp/hub.mjs 的 aap_trace 工具直接复用的统一查询/诊断/优化入口。
 */
export async function executeHubTraceQuery(env = process.env, args = {}) {
  const {
    domain = 'all',
    mode,
    traceId,
    limit,
    tool,
    operationId,
    recipeName,
    anomalyTag,
    onlyFailed = false,
    days,
    compareFrom,
    compareTo,
    includeLocalhost = false,
  } = args || {};
  const resolvedMode = mode || (traceId ? 'detail' : 'list');

  if (resolvedMode === 'runtime') {
    return await readRuntimeEvents(env, { limit: limit ?? 40 });
  }
  if (resolvedMode === 'detail' || traceId) {
    if (!traceId) {
      throw Object.assign(new Error('traceId is required when mode="detail".'), { code: 'INVALID_ARGS' });
    }
    return await readTraceDetail(env, { domain, traceId, limit: limit ?? 100, includeTree: true });
  }

  const coverage = [];
  let records = await listUnifiedTraces(env, {
    coverage,
    source: domain,
    tool,
    operationId,
    recipeName,
    anomalyTag,
    onlyFailed,
    tailLimit: resolvedMode === 'list' && !tool && !operationId && !recipeName && !anomalyTag && !onlyFailed ? 300 : undefined,
  });

  if (resolvedMode === 'optimize') {
    if (typeof days === 'number' && days > 0) {
      const cutoff = Date.now() - days * 86_400_000;
      records = records.filter(r => {
        const ts = Date.parse(r.recordedAt);
        return Number.isFinite(ts) && ts >= cutoff;
      });
    }
    return analyzeStoredTraces(records, {
      coverage,
      source: domain,
      windowDays: typeof days === 'number' && days > 0 ? days : null,
      compareFrom,
      compareTo,
      includeLocalhost: Boolean(includeLocalhost),
    }, env);
  }

  const capped = Math.max(1, Math.min(200, Number(limit) || 20));
  return {
    source: domain,
    coverage, total: records.length,
    traces: records.slice(0, capped),
  };
}

