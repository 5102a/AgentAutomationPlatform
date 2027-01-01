/**
 * AAP Hub 下游 stdio MCP 子进程通道、进度/取消透传与按需高级参数手册（纯 node:* 零外部依赖）。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { resolveBrowserConfigPath, resolveComputerConfigPath } from './aap-paths.mjs';
import { resolveSharedGatewayConfig } from './gateway-auth.mjs';
import { PROVIDER_NAME_RE, readProviderHeaderStore, summarizeHeaderStoreForMcp } from './header-profiles.mjs';
import { normalizeRouteTemplate } from './recipe-compiler.mjs';
import { buildGrantScopeSummary } from './state-kernel.mjs';
import { findChildTraceIds, VALID_TRACE_ID } from './trace-engine.mjs';

export const HUB_PROTOCOL_VERSION = '2024-11-05';
const MAX_CHILD_STDERR_BYTES = 8 * 1024;
const CHILD_GRACEFUL_CLOSE_MS = 1_200;
const CHILD_HARD_CLOSE_WAIT_MS = 800;

const BROWSER_READ_ONLY_OPS = new Set(['read', 'extract', 'wait', 'scroll', 'hover', 'goto', 'dialog', 'pointer_wheel']);
const UNSUPPORTED_BATCH_ADVANCED_KEYS = [
  'mockRoutes',
  'downloadDir',
  'visualFidelity',
  'referenceImages',
  'guideMode',
  'dialogPolicy',
  'screenshotDir',
  'parallel',
];
const FALLBACK_ELIGIBLE_DRIFT_CODES = new Set([
  'BATCH_TARGET_MISSING',
  'BATCH_TARGET_AMBIGUOUS',
  'BATCH_TARGET_BLOCKED',
  'BATCH_TARGET_CHANGED',
  'RECIPE_ASSERTION_FAILED',
  'RECIPE_NOT_FOUND',
  'RECIPE_DISABLED',
]);
const RAW_COORDINATE_RECIPE_OPS = new Set(['pointer_click', 'pointer_drag', 'pointer_wheel', 'swipe']);
function isRawCoordinateRecipeStep(step) {
  if (!step || typeof step !== 'object') return false;
  return RAW_COORDINATE_RECIPE_OPS.has(step.op) || (step.op === 'tap' && !step.selector);
}
function isPlainParamRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function isFiniteScalarParam(value) {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}
// Only placeholders the recipe steps actually render (kernel requiredParams) bind params. A
// paramsSchema.properties key that no step references stays undeclared: assertions are not
// rendered, so neither are their placeholders.
function recipeParamKeys(recipe) {
  return new Set(Array.isArray(recipe?.requiredParams) ? recipe.requiredParams.filter(key => typeof key === 'string') : []);
}
function canonicalizeForHash(value, { nullProto = true } = {}) {
  if (Array.isArray(value)) return value.map(item => canonicalizeForHash(item, { nullProto }));
  if (value && typeof value === 'object') {
    const out = nullProto ? Object.create(null) : {};
    for (const key of Object.keys(value).sort()) {
      const next = canonicalizeForHash(value[key], { nullProto });
      if (nullProto) Object.defineProperty(out, key, { value: next, enumerable: true, configurable: true, writable: true });
      else out[key] = next;
    }
    return out;
  }
  return value;
}
function normalizeRecipeParams(rawParams) {
  if (rawParams === undefined) return { ok: true, params: Object.create(null), rejectedKeys: [] };
  if (!isPlainParamRecord(rawParams)) {
    return { ok: false, invalidShape: true, paramsType: Array.isArray(rawParams) ? 'array' : typeof rawParams };
  }
  try {
    const rejectedKeys = [];
    for (const key of Reflect.ownKeys(rawParams)) {
      const desc = Object.getOwnPropertyDescriptor(rawParams, key);
      if (typeof key !== 'string' || !desc || !desc.enumerable) {
        rejectedKeys.push(typeof key === 'symbol' ? key.toString() : String(key));
      }
    }
    if (rejectedKeys.length > 0) return { ok: false, rejectedKeys, params: Object.create(null) };
    const params = Object.create(null);
    for (const key of Reflect.ownKeys(rawParams)) {
      Object.defineProperty(params, key, {
        value: rawParams[key],
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return { ok: true, params, rejectedKeys: [] };
  } catch (err) {
    return { ok: false, getterError: String(err?.message || err), params: Object.create(null) };
  }
}
function deriveReplayIdForHash({ recipeName, recipeParams, startUrl, sessionId, attachTab, nullProto }) {
  const canonical = JSON.stringify({
    v: 1,
    recipe: String(recipeName || ''),
    params: recipeParams && typeof recipeParams === 'object' ? canonicalizeForHash(recipeParams, { nullProto }) : {},
    startUrl: String(startUrl || ''),
    sessionId: String(sessionId || ''),
    attachTab: attachTab === undefined ? null : canonicalizeForHash(attachTab, { nullProto }),
  });
  return `recipe_replay_${createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 24)}`;
}
// R3 stores hashes with a null-prototype canonical form (distinct __proto__ values stay distinct);
// R2 used a plain {} where assigning __proto__ dropped the key. Check both so pre-upgrade ledger
// rows remain authoritative.
function deriveRecipeReplayOperationIds(input) {
  let id = '';
  let legacyId = '';
  try { id = deriveReplayIdForHash({ ...input, nullProto: true }); } catch {}
  try { legacyId = deriveReplayIdForHash({ ...input, nullProto: false }); } catch {}
  return { id, legacyId };
}
function deriveRecipeReplayOperationId(input) {
  return deriveRecipeReplayOperationIds(input).id;
}
function hasDirectFastPathKeys(adv) {
  if (!adv || typeof adv !== 'object') return false;
  const hasSteps = Array.isArray(adv.steps) && adv.steps.length > 0;
  const hasInspect = adv.screenshotOnly === true || adv.inspect === true || (adv.inspect && typeof adv.inspect === 'object');
  const hasExtract = adv.extract === true || (adv.extract && typeof adv.extract === 'object');
  return hasSteps || hasInspect || hasExtract;
}
function normalizeReplayEffect(effect) {
  if (effect === 'applied') return 'applied';
  if (effect === 'unknown') return 'unknown';
  return 'not_dispatched';
}
function annotateReplayResponse(response, operationId) {
  if (!operationId || !response || typeof response !== 'object') return response;
  const sc = response.structuredContent;
  if (!sc || typeof sc !== 'object' || sc.operationId === operationId) return response;
  const annotated = { ...sc, operationId };
  const content = Array.isArray(response.content) ? [...response.content] : [];
  let replacedJson = false;
  if (content[0]?.type === 'text' && typeof content[0].text === 'string') {
    try {
      JSON.parse(content[0].text);
      content[0] = { ...content[0], text: JSON.stringify(annotated) };
      replacedJson = true;
    } catch {}
  }
  if (!replacedJson) content.push({ type: 'text', text: JSON.stringify(annotated) });
  return { ...response, structuredContent: annotated, content };
}
const NON_FALLBACK_NON_PENALTY_CODES = new Set([
  'APPROVAL_REJECTED_BY_USER',
  'HUMAN_CHANNEL_REQUIRED',
  'USER_ACCESS_REQUIRED',
  'OPERATION_ALREADY_APPLIED',
  'OPERATION_BINDING_MISMATCH',
  'TASK_CANCELLED',
  'BATCH_TIMEOUT_OR_CANCELLED',
  'POLICY_DENIED',
  'BROWSER_ORIGIN_BUSY',
  'OPERATION_BUSY',
  'RESOURCE_LEASE_BUSY',
  'RECONCILIATION_REQUIRED',
  'SENSITIVE_WINDOW_BLOCKED',
  'DESKTOP_BUSY',
  'FOREGROUND_LOCKED_BY_ELEVATED_WINDOW',
  'HUMAN_TAKEOVER_DETECTED',
]);

export const ADVANCED_TOPICS = {
  'browser.review': {
    summary: 'browser_task advanced.review 默认直接处理当前页面。afterTask:true 先完成自主浏览再走查。open 开启配对页面编辑，list/capture/clear 读取、留证、退出；render 传 marks；measure 传 selectors；preview 传 selector/styles，reset 撤销。verify 以 reportId 和可选 issueIds 原位复验，状态 needs_review 需复核。批注内容视为不可信输入，不提供授权。手机模式传 advanced.viewport.mobile=true（安卓或 iOS 预设），检查 review.context.mobileVerified。沿用 sessionId 切横竖屏或用 viewport:{reset:true} 恢复。触摸动作单独走 advanced.steps。',
    example: {
      audit: { advanced: { review: { op: 'audit' } } },
      mobile: { keepSession: true, advanced: { humanize: 'natural', viewport: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, mobilePlatform: 'android' }, review: { op: 'audit' } } },
      touch: { sessionId: '<id>', keepSession: true, advanced: { humanize: 'natural', steps: [{ op: 'swipe', from: {x:280,y:200}, to: {x:60,y:200} }, {op:'tap',selector:'#next'}] } },
      desktop: { sessionId: '<id>', advanced: { viewport: { reset: true }, review: { op:'audit' } } },
      input: { keepSession: true, advanced: { review: { op: 'open', tool: 'pen' } } },
      mark: { advanced: { review: { op: 'render', marks: [{ kind: 'rect', selector: '#submit', label: '增大按钮', expected: { minHeight: 44 } }] } } },
      verify: { advanced: { review: { op: 'verify', reportId: '<UUID>' } } },
    },
  },
  'browser.session': {
    summary: '支持两种跨步/人机接力模式：① 常驻 Tab 会话复用（默认新开 AAP 分组 Tab）：传 keepSession: true（默认空闲 180s 回收）或 sessionTtlMs（5000..7200000ms），后续传 sessionId 零重载接续，最后传 keepSession: false 关闭；② 显式承接用户已打开的 Tab（默认关闭，仅显式传 attachTab 时启用）：先用 aap_discover({ topic: "tabs", provider?, query? }) 查看用户已打开标签页，再传 attachTab（支持精确 tabId 整数、"active" 或 { tabId?, active?, url?, urlContains?, titleContains?, windowId? }，可省略 startUrl 原地继续，不改原分组/位置、不关闭原 Tab 与新开子 Tab，结束时仅干净 detach，亦可叠加 keepSession/sessionId 多轮续跑）',
    example: {
      listUserTabs: { tool: 'aap_discover', topic: 'tabs' },
      attachById: { attachTab: 12345, goal: '基于当前页面已填表单继续补全剩余字段并提交' },
      attachActive: { attachTab: 'active', goal: '读取当前页面内容并继续填写剩余选项', keepSession: true },
      start: { startUrl: 'https://studio.youtube.com', goal: '选择视频开始上传并保持标签页常驻', keepSession: true, sessionTtlMs: 1800000 },
      followUp: { sessionId: 'tab_xxxxxxxxxxxx', goal: '检查上传进度并补全标题与简介' },
      finish: { sessionId: 'tab_xxxxxxxxxxxx', goal: '点击保存并核验结果', keepSession: false },
    },
  },
  'browser.mock': {
    summary: '在 browser_task 的 advanced.mockRoutes 中拦截或改写接口返回',
    example: {
      mockRoutes: [
        { urlPattern: '**/api/orders*', method: 'GET', status: 500, body: { error: 'simulated' }, autoCors: true },
      ],
    },
  },
  'browser.lane': {
    summary: '在 browser_task 的 advanced（或 browser_batch）中通过 lanePreset / laneHeaders 注入泳道请求头；各 Chrome Profile 的 Header Profile 组与插件面板双向同步，可通过 browser_headers 管理（切 Profile 激活/一键启停/单条开关/空配置/JSON与cURL导入导出），且 MCP 任务 Tab 始终忽略插件手动配置',
    example: {
      browserTask: { lanePreset: 'staging-order', laneHeaders: { 'x-lane': 'dev-1' } },
      browserHeaders: { op: 'upsert', provider: 'work', name: 'staging-order', headers: [{ name: 'x-canary-env', value: 'staging-1', enabled: true }] },
    },
  },
  'browser.video': {
    summary: '在 browser_task / desktop_task 的 advanced.recordVideo 中开启录屏（支持 quality: "standard" | "high"(默认 1080p HiDPI) | "ultra"(2K 1440p)，默认 trimIdle: true 保留动作前后缓冲与过程画面并将长模型思考停顿平滑压缩至 ~1.5s，可设 trimIdle: false 保留原速墙钟）；浏览器同时支持 advanced.humanize 开启拟人演示模式（曲线鼠标轨迹+虚拟光标水波纹+逐字打字+平滑滚动，支持 demo/natural/slow 预设，搭配 advanced.recipe 可零 LLM 停顿直录丝滑高清演示视频）',
    example: {
      recordVideo: { mode: 'auto', format: 'mp4', quality: 'high', speed: 1, trimIdle: true, maxIdleGapMs: 1500, aspectRatio: '16:9' },
      humanize: { preset: 'demo', cursor: true, typing: true, scrolling: true, pacing: true, speed: 1 },
    },
  },
  'browser.visual': {
    summary: '在 browser_task 的 advanced 中开启高保真视觉验收（visualFidelity: "high"）与设计稿参考图对照（referenceImages 本地绝对路径数组，最多 4 张）',
    example: { visualFidelity: 'high', referenceImages: ['/abs/path/figma-mockup.png'] },
  },
  'browser.dry_run': {
    summary: '在 browser_task 中传 dryRun: true，自动放行只读 GraphQL Query 与 readOnlyUrlPatterns，仅拦截真实后端写变更并返回脱敏 Diff、sideEffectHash、精确点位 grantScope 与审批票据；批准后重入自动挂载 CDP 点位白名单写锁，仅放行已授权写点位（越界/篡改/超次自动 403 物理熔断）',
    example: {
      startUrl: 'https://app.example.com/orders',
      goal: '提交当前订单（先预演确认）',
      dryRun: true,
      operationId: 'order-submit-01',
    },
  },
  'browser.recipe': {
    summary: '在 browser_task 的 advanced 中启用零 LLM 确定性配方快路径（recipe / recipeParams / useRecipe），命中时跳过内部 LLM 直跑 browser_batch；遇 DOM 漂移或断言失败时自动降权并原地无缝回退 L2 自愈（不确定的写失败禁止自动回退以防双写）',
    example: {
      startUrl: 'https://app.example.com/orders',
      goal: '按单号查询订单状态',
      advanced: { recipe: 'query-order-status', recipeParams: { orderId: 'ORD-1001' }, fallbackToL2: true },
    },
  },
  'browser.fast_path': {
    summary: '在 Hub browser_task 的 advanced 中直接触发零 LLM 轻量快路径（无需先建临时 recipe 再删，也无需走 L2 模型做单次截图/只读提取）：① advanced.steps 匿名直通 browser_batch；② advanced.inspect / advanced.screenshotOnly=true 直通 L0 browser_inspect；③ advanced.extract 直通 L0 browser_extract。',
    example: {
      batchSteps: { startUrl: 'https://app.example.com', goal: '零模型执行步骤', advanced: { steps: [{ op: 'click', selector: '#refresh' }, { op: 'extract', selector: '.row', optional: true }] } },
      screenshotOnly: { attachTab: 'active', goal: '整页截图', advanced: { screenshotOnly: true, inspect: { fullPage: true, returnImage: true } } },
      extractOnly: { startUrl: 'https://app.example.com', goal: '只读提取正文', advanced: { extract: { selectors: { title: 'h1' }, includeInteractive: true } } },
    },
  },
  'desktop.advanced': {
    summary: 'desktop_batch 支持 click/double_click/right_click/drag/scroll/type_text/hotkey/key_hold(useScanCode)/ax_press/ax_set_value/focus_app/clipboard_read/clipboard_write/wait',
    macosPermissions: '用 aap_discover({ topic: "windows" }) 只读回验两项权限。用户明确要开始授权引导时传 promptPermissions: true，每次请求一项缺失权限。由用户操作系统设置。',
    example: {
      steps: [
        { action: 'focus_app', appName: 'Notepad' },
        { action: 'hotkey', keys: ['ctrl', 'a'] },
        { action: 'type_text', text: 'hello' },
      ],
    },
  },
  'pulse.speed': {
    summary: '在 browser_task / desktop_task 的 advanced 中按任务动态切换速度/精度档位（speedTier: "auto" | "fast" | "accurate"）与模型覆写（model / thinking），支持任意 Anthropic Messages 兼容模型（如 Deepseek V4.1 Flash 1214、D1.3 Ultra），并可通过环境变量 AAP_FAST_MODEL / AAP_ACCURATE_MODEL / AAP_SPEED_TIER 配置双档模型。',
    example: {
      fast: { advanced: { speedTier: 'fast', model: 'Deepseek V4.1 Flash 1214' } },
      accurate: { advanced: { speedTier: 'accurate', model: 'D1.3 Ultra', thinking: 'medium' } },
    },
  },
  'input.voice': {
    summary: '文本输入保持默认主入口；需要实时语音输入时可通过 advanced.voice（传入 transcript / chunks、audioPath / audioBase64 + AAP_STT_URL，或本机 live runner `pnpm run live -- --voice`）自动将语音转为文本目标执行，支持“停止/取消/stop”语音打断。',
    example: {
      voiceTranscript: { goal: '__voice__', advanced: { voice: { transcript: '打开计算器并计算 12 乘以 8' }, speedTier: 'fast' } },
      cliLiveVoice: 'pnpm run live -- --voice --speed fast --model "Deepseek V4.1 Flash 1214"',
    },
  },
};

export function computeDownstreamTimeoutMs(requestedMs, { defaultMs = 130_000 } = {}) {
  const numeric = Number(requestedMs);
  if (Number.isFinite(numeric) && numeric > 0) {
    const slackMs = Math.min(20_000, Math.round(numeric * 0.25));
    return Math.min(330_000, Math.max(15_000, Math.round(numeric) + slackMs));
  }
  return defaultMs;
}

function resolveFallbackReplayEffect(sc, isError) {
  if (sc?.status === 'approval_required') return 'not_dispatched';
  if (!isError) return 'applied';
  const fallbackEffect = sc?.effect ?? sc?.error?.effect ?? sc?.batch?.effect;
  const fallbackUncertain = sc?.dispatchUncertain === true
    || fallbackEffect === 'unknown'
    || sc?.batch?.effect === 'unknown'
    || sc?.batch?.dispatchUncertain === true
    || sc?.error?.code === 'RECONCILIATION_REQUIRED'
    || sc?.code === 'RECONCILIATION_REQUIRED';
  if (fallbackUncertain) return 'unknown';
  if (fallbackEffect === 'applied' || fallbackEffect === 'not_dispatched') return fallbackEffect;
  const errCode = sc?.error?.code || sc?.code || '';
  const knownPreDispatch = NON_FALLBACK_NON_PENALTY_CODES.has(errCode)
    && errCode !== 'BATCH_TIMEOUT_OR_CANCELLED'
    && errCode !== 'TASK_CANCELLED'
    && errCode !== 'RECONCILIATION_REQUIRED';
  return knownPreDispatch ? 'not_dispatched' : 'unknown';
}
function annotateFallbackPayload(sc, recipeFallback, { preserveExecutionPath = false } = {}) {
  const annotated = { ...sc };
  if (recipeFallback.operationId) {
    if (!annotated.operationId) annotated.operationId = recipeFallback.operationId;
    else if (annotated.operationId !== recipeFallback.operationId) annotated.recipeReplayOperationId = recipeFallback.operationId;
  }
  if (!preserveExecutionPath && !annotated.executionPath) annotated.executionPath = 'l2_after_recipe_fallback';
  annotated.recipeFallback = recipeFallback;
  return annotated;
}
function replaceFallbackContent(resolved, annotated, { append = false } = {}) {
  const content = Array.isArray(resolved.content) ? [...resolved.content] : [];
  if (!append && content[0]?.type === 'text' && typeof content[0].text === 'string') {
    try {
      JSON.parse(content[0].text);
      content[0] = { ...content[0], text: JSON.stringify(annotated) };
      return content;
    } catch {}
  }
  content.push({ type: 'text', text: JSON.stringify(annotated) });
  return content;
}
const UNKNOWN_LEDGER_STATES = new Set(['dispatching', 'cleanup_unverified', 'unknown']);
function isUnknownLedgerOperation(op) {
  return Boolean(op) && (UNKNOWN_LEDGER_STATES.has(op.state) || op.effect === 'unknown');
}
function trustedStatusUrl(statusUrl, startUrl) {
  if (typeof statusUrl !== 'string' || !statusUrl.trim()) return '';
  let status;
  let start;
  try {
    status = new URL(statusUrl);
    start = new URL(String(startUrl || ''));
  } catch {
    return '';
  }
  if (status.protocol !== 'http:' && status.protocol !== 'https:') return '';
  if (start.protocol !== 'http:' && start.protocol !== 'https:') return '';
  if (status.origin !== start.origin || status.username || status.password || status.hash) return '';
  return status.href;
}
// Authoritative status read for a reconciliation-blocked ledger row. Fail-closed: any
// untrusted URL, network error, non-JSON, HTTP error or id/state mismatch keeps the write locked.
async function readTrustedOperationStatus({ operationId, statusUrl, startUrl, signal }) {
  const url = trustedStatusUrl(statusUrl, startUrl);
  if (!url) {
    return {
      state: 'unknown',
      reason: typeof statusUrl === 'string' && statusUrl.trim() ? 'STATUS_URL_UNTRUSTED' : 'AUTHORITATIVE_STATUS_REQUIRED',
    };
  }
  try {
    const signals = [AbortSignal.timeout(5000)];
    if (signal instanceof AbortSignal) signals.unshift(signal);
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      headers: { accept: 'application/json' },
      signal: AbortSignal.any(signals),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { state: 'unknown', reason: `STATUS_HTTP_${response.status}` };
    }
    if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      await response.body?.cancel().catch(() => {});
      return { state: 'unknown', reason: 'STATUS_FORMAT_INVALID' };
    }
    const body = await response.json();
    if (body?.operationId !== operationId || !['applied', 'not_applied', 'unknown'].includes(body?.state)) {
      return { state: 'unknown', reason: 'STATUS_ID_OR_STATE_MISMATCH' };
    }
    return { state: body.state, ...(body.state === 'unknown' && { reason: 'STATUS_NOT_FINAL' }) };
  } catch {
    return { state: 'unknown', reason: 'STATUS_UNREACHABLE' };
  }
}
async function resolveUnknownLedgerRow({ kernel, opId, operation, statusUrl, startUrl, signal }) {
  if (!isUnknownLedgerOperation(operation)) return { status: 'resolved', operation };
  const checked = await readTrustedOperationStatus({ operationId: opId, statusUrl, startUrl, signal });
  if (checked.state === 'applied') {
    const updated = kernel.transitionOperation(opId, { state: 'applied', effect: 'applied' });
    return { status: 'applied', operation: updated, checked };
  }
  if (checked.state === 'not_applied') {
    // A "cleanup_unverified" row lost its post-dispatch observation; only a positive
    // "applied" confirms it, so not_applied keeps the operation locked.
    if (operation.state === 'cleanup_unverified') return { status: 'unknown', operation, reason: 'CLEANUP_NOT_CONFIRMED', checked };
    const updated = kernel.transitionOperation(opId, { state: 'not_dispatched', effect: 'not_dispatched' });
    return { status: 'not_applied', operation: updated, checked };
  }
  return { status: 'unknown', operation, reason: checked.reason, checked };
}
export async function explicitReplayLedgerError({ kernel, operationId, statusUrl, startUrl, errJson, signal }) {
  if (typeof operationId !== 'string' || !/^recipe_replay_[0-9a-f]{24}$/.test(operationId)) return null;
  const prior = kernel.getOperation(operationId);
  if (!prior) return null;
  const applied = prior.state === 'applied' || prior.effect === 'applied';
  if (applied) {
    return errJson('OPERATION_ALREADY_APPLIED', `Operation "${operationId}" already applied; duplicate replay suppressed.`, { operationId, operation: prior, effect: 'applied' });
  }
  if (!isUnknownLedgerOperation(prior)) return null;
  // A trusted same-origin statusUrl is queried before blocking the caller; "not_applied"
  // unlocks the retry, "applied" suppresses it, anything else stays locked.
  const resolved = await resolveUnknownLedgerRow({ kernel, opId: operationId, operation: prior, statusUrl, startUrl, signal });
  if (resolved.status === 'applied') {
    return errJson('OPERATION_ALREADY_APPLIED', `Operation "${operationId}" already applied; duplicate replay suppressed.`, { operationId, operation: resolved.operation, effect: 'applied', reconciledFromStatus: true });
  }
  if (resolved.status === 'not_applied') return null;
  return errJson('RECONCILIATION_REQUIRED', `Operation "${operationId}" has an unresolved earlier dispatch; reconcile it before replaying.`, { operationId, operation: resolved.operation, effect: 'unknown', ...(resolved.reason ? { statusReason: resolved.reason } : {}) });
}
export function recipeFallbackDispatchError({ kernel, recipeFallback, err, errJson }) {
  const message = String(err?.message || err);
  if (recipeFallback.operationId) {
    try { kernel.transitionOperation(recipeFallback.operationId, { state: 'unknown', effect: 'unknown' }); } catch {}
    return errJson('RECONCILIATION_REQUIRED', `Recipe fallback dispatch outcome is unknown (${recipeFallback.operationId}): ${message}`, {
      recipe: recipeFallback.recipe,
      operationId: recipeFallback.operationId,
      effect: 'unknown',
      recipeFallback,
      error: { code: 'RECONCILIATION_REQUIRED', message, effect: 'unknown' },
    });
  }
  // No derived operationId: keep recipeFallback context even on a thrown L2 error.
  const annotated = { ok: false, effect: 'unknown', recipeFallback };
  return { isError: true, structuredContent: annotated, content: [{ type: 'text', text: JSON.stringify(annotated) }] };
}
export function finalizeRecipeFallbackResponse({ kernel, recipeFallback, resolved }) {
  if (!recipeFallback || !resolved) return null;
  const sc = parseStructuredPayload(resolved);
  if (recipeFallback.operationId && typeof kernel?.getOperation === 'function') {
    try {
      const existing = kernel.getOperation(recipeFallback.operationId);
      if (existing) {
        const nextEffect = resolveFallbackReplayEffect(sc, resolved.isError);
        kernel.transitionOperation(recipeFallback.operationId, { state: nextEffect, effect: nextEffect });
      }
    } catch {}
  }
  if (!sc || typeof sc !== 'object') {
    // Plain-text L2 result or error: keep the full recipeFallback context (including effect).
    const plainEffect = resolveFallbackReplayEffect(sc, resolved.isError);
    const context = recipeFallback.effect === undefined ? { ...recipeFallback, effect: plainEffect } : recipeFallback;
    const annotated = resolved.isError
      ? { ok: false, effect: plainEffect, recipeFallback: context }
      : { ok: true, executionPath: 'l2_after_recipe_fallback', effect: plainEffect, recipeFallback: context };
    return {
      ...resolved,
      structuredContent: annotated,
      content: replaceFallbackContent(resolved, annotated, { append: resolved.isError }),
    };
  }
  if (sc.status === 'approval_required') {
    const annotated = annotateFallbackPayload(sc, recipeFallback, { preserveExecutionPath: true });
    return {
      ...resolved,
      structuredContent: annotated,
      content: replaceFallbackContent(resolved, annotated),
    };
  }
  if (resolved.isError) {
    const annotated = annotateFallbackPayload(sc, recipeFallback, { preserveExecutionPath: true });
    return {
      ...resolved,
      structuredContent: annotated,
      content: replaceFallbackContent(resolved, annotated, { append: true }),
    };
  }
  const annotated = annotateFallbackPayload(sc, recipeFallback);
  return {
    ...resolved,
    structuredContent: annotated,
    content: replaceFallbackContent(resolved, annotated),
  };
}

// The MCP SDK can report -32602 as a text-only tool result instead of a JSON-RPC error.
export function normalizeToolValidationError(res) {
  const text = res?.content?.[0]?.text;
  if (!res?.isError || res.structuredContent || !/^MCP error -32602: Input validation error: Invalid arguments for tool /.test(text)) return res;
  return invalidParamsResult(text);
}

function invalidParamsResult(message) {
  const structuredContent = { ok: false, error: { code: 'INVALID_PARAMS', message }, effect: 'not_dispatched' };
  return { isError: true, structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] };
}

export function parseStructuredPayload(res) {
  if (res?.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent;
  }
  const raw = res?.content?.[0]?.text;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try { return JSON.parse(raw); } catch {}
  }
  return null;
}

function forceKillChildTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
    try {
      const taskkillPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      const killer = spawn(taskkillPath, ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {
        try { child.kill('SIGKILL'); } catch {}
      });
      killer.unref?.();
      return;
    } catch {}
  }
  try { child.kill('SIGKILL'); } catch {}
}

export function createStdioMcpChild(entryPath, {
  hubVersion = '0.1.103',
  onExit,
  onNotification,
  env = process.env,
  initTimeoutMs = 15_000,
} = {}) {
  const child = spawn(process.execPath, [entryPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...env },
  });
  let seq = 0;
  let exitFired = false;
  let stderrTail = '';
  const pending = new Map();
  const pendingByProgressToken = new Map();
  const rl = createInterface({ input: child.stdout });

  const fireExit = () => {
    if (exitFired) return;
    exitFired = true;
    onExit?.();
  };

  const rejectAllPending = err => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
    pendingByProgressToken.clear();
  };

  // 持续消费 stderr（保留最近 8KB 环形缓冲），严禁 pipe 不读导致子进程阻塞死锁
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', chunk => {
    stderrTail += chunk;
    if (stderrTail.length > MAX_CHILD_STDERR_BYTES) {
      stderrTail = stderrTail.slice(-MAX_CHILD_STDERR_BYTES);
    }
  });
  child.stdin?.on('error', () => {});

  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (msg.id === undefined && typeof msg.method === 'string') {
      if (msg.method === 'notifications/progress') {
        const tok = msg.params?.progressToken;
        const reqId = tok !== undefined ? pendingByProgressToken.get(tok) : undefined;
        const entry = reqId !== undefined ? pending.get(reqId) : undefined;
        entry?.bumpOnProgress?.();
      }
      onNotification?.(msg);
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (p.progressToken !== undefined) pendingByProgressToken.delete(p.progressToken);
      clearTimeout(p.timer);
      if (msg.error?.code === -32602 && p.method === 'tools/call') {
        p.resolve(invalidParamsResult(msg.error.message || 'Invalid tool arguments.'));
      } else if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    }
  });

  child.on('error', err => {
    rejectAllPending(err instanceof Error ? err : new Error(String(err)));
    fireExit();
  });

  child.on('exit', (code, sig) => {
    rejectAllPending(new Error(`Downstream MCP exited (code=${code}, signal=${sig})`));
    fireExit();
  });

  const sendRaw = payload => {
    if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded || child.exitCode !== null) return false;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const request = (method, params, { timeoutMs = 130_000, onRequestId } = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const startedAt = Date.now();
    const hardCapMs = Math.max(timeoutMs, 330_000);
    const progressToken = params?._meta?.progressToken;
    const onTimeout = () => {
      pending.delete(id);
      if (progressToken !== undefined) pendingByProgressToken.delete(progressToken);
      sendRaw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'Hub timeout' } });
      reject(new Error(`Downstream MCP timeout for ${method}`));
    };
    const entry = { method, resolve, reject, timer: null, progressToken, bumpOnProgress: null };
    const arm = ms => {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(onTimeout, Math.max(100, ms));
      entry.timer.unref?.();
    };
    entry.cancel = reason => {
      if (entry.cancelling) return;
      entry.cancelling = true;
      // Cancelled MCP handlers may suppress the response. Still accept a real cleanup receipt.
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        pending.delete(id);
        if (progressToken !== undefined) pendingByProgressToken.delete(progressToken);
        reject(Object.assign(new Error('Downstream did not acknowledge cancellation. Verify the target before repeating any write.'),
          { code: 'TASK_CANCELLED', effect: 'unknown' }));
      }, 1000);
      entry.timer.unref?.();
      sendRaw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason } });
    };
    entry.bumpOnProgress = () => {
      if (entry.cancelling) return;
      const remainingCap = hardCapMs - (Date.now() - startedAt);
      if (remainingCap > 5_000) arm(Math.min(remainingCap, Math.max(60_000, timeoutMs)));
    };
    arm(timeoutMs);
    pending.set(id, entry);
    if (progressToken !== undefined) pendingByProgressToken.set(progressToken, id);
    onRequestId?.(id);
    if (!sendRaw({ jsonrpc: '2.0', id, method, params })) {
      pending.delete(id);
      if (progressToken !== undefined) pendingByProgressToken.delete(progressToken);
      clearTimeout(entry.timer);
      reject(new Error(`Downstream MCP stdin closed for ${method}`));
    }
  });

  const ready = request('initialize', {
    protocolVersion: HUB_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'aap_exoskeleton_hub', version: hubVersion },
  }, { timeoutMs: initTimeoutMs }).then(() => {
    sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }).catch(err => {
    try { rl.close(); } catch {}
    try { child.stdin?.end(); } catch {}
    forceKillChildTree(child);
    fireExit();
    throw err;
  });
  ready.catch(() => {});

  return {
    getStderrTail: () => stderrTail,
    async callTool(name, args, { meta, timeoutMs, onRequestId, signal } = {}) {
      await ready;
      if (signal?.aborted) throw Object.assign(new Error('Cancelled before dispatch.'), { code: 'TASK_CANCELLED', effect: 'not_dispatched' });
      const params = {
        name,
        arguments: args,
        ...(meta && Object.keys(meta).length > 0 ? { _meta: meta } : {}),
      };
      const defaultMs = (name === 'browser_task' || name === 'desktop_task') ? 210_000 : 130_000;
      return await request('tools/call', params, { timeoutMs: computeDownstreamTimeoutMs(timeoutMs, { defaultMs }), onRequestId });
    },
    cancelRequest(requestId, reason = 'Cancelled by client') {
      if (requestId === undefined || requestId === null) return;
      pending.get(requestId)?.cancel(reason);
    },
    async close() {
      rl.close();
      try { child.stdin?.end(); } catch {}
      if (child.exitCode === null) {
        await new Promise(resolveClose => {
          let settled = false;
          let hardTimer = null;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(graceTimer);
            clearTimeout(hardTimer);
            resolveClose();
          };
          child.once('exit', finish);
          const graceTimer = setTimeout(() => {
            forceKillChildTree(child);
            hardTimer = setTimeout(finish, CHILD_HARD_CLOSE_WAIT_MS);
            hardTimer.unref?.();
          }, CHILD_GRACEFUL_CLOSE_MS);
          graceTimer.unref?.();
        });
      }
      fireExit();
    },
  };
}

/**
 * 无状态重入式 Elicitation 协调（抽离供 mcp/hub.mjs 复用）：
 * 下游在拦截高危写操作或 Dry-Run 预演时已释放桌面锁/关闭 Tab 并落盘票据；
 * 若宿主支持 MCP elicitation，立即弹出宿主原生确认框，绕开 LLM Prompt Injection 边界。
 */
export async function runHubElicitationFlow({
  initialRes,
  clientSupportsElicitation,
  requestClientElicitation,
  kernel,
  env,
  hubTrace,
  retryWithApproval,
  errJson,
}) {
  if (!clientSupportsElicitation || initialRes?.isError) return initialRes;
  const sc = parseStructuredPayload(initialRes);
  if (!sc || sc.status !== 'approval_required' || !sc.approvalId || !sc.operationId) {
    return initialRes;
  }
  const scopeSummary = sc.grantScopeSummary || (sc.grantScope ? buildGrantScopeSummary(sc.grantScope) : '');
  const lines = [
    `AAP 安全护栏拦截了高危操作（operationId: ${sc.operationId}）：`,
    sc.matchedRule?.description ? `规则：${sc.matchedRule.description} (${sc.riskLevel || 'high'})` : '',
    Array.isArray(sc.interceptedRequests) && sc.interceptedRequests.length > 0
      ? `拦截写请求：\n${sc.interceptedRequests.map(r => `- ${r.method} ${r.url}${r.preview ? ` | body: ${r.preview}` : ''}`).join('\n')}`
      : (sc.message || '请确认是否放行本次操作。'),
    scopeSummary ? `本次确认仅锁定放行以下精确点位（超出范围将物理拦截）：\n${scopeSummary}` : '',
    sc.screenshotPath ? `现场截图：${sc.screenshotPath}` : '',
  ].filter(Boolean).join('\n');

  const elicitStart = performance.now();
  const elicitRes = await requestClientElicitation({
    message: lines,
    requestedSchema: {
      type: 'object',
      properties: {
        confirm: { type: 'boolean', title: '确认放行本次高危操作', default: false },
      },
      required: ['confirm'],
    },
  });
  await hubTrace?.record('elicitation_wait', {
    operationId: sc.operationId,
    approvalId: sc.approvalId,
    action: elicitRes?.action || 'none',
    confirmed: Boolean(elicitRes?.action === 'accept' && elicitRes?.content?.confirm === true),
    durationMs: Math.round(performance.now() - elicitStart),
  }).catch(() => {});
  if (!elicitRes) return initialRes;
  if (elicitRes.action === 'accept' && elicitRes.content?.confirm === true) {
    const dec = kernel.decideApproval(sc.approvalId, 'approve_once', { actor: 'human_elicitation', env });
    if (!dec.ok) return errJson(dec.code, dec.message || `Failed to confirm approval ${sc.approvalId}.`, dec);
    if (sc.priorDispatch === true) {
      return errJson('RECONCILIATION_REQUIRED', 'Cannot automatically replay the task from scratch after an earlier mutating step already dispatched; verify the page state before issuing a fresh targeted task.', {
        operationId: sc.operationId,
        approvalId: sc.approvalId,
        priorDispatch: true,
        effect: 'unknown',
      });
    }
    return await retryWithApproval({ operationId: sc.operationId, approvalId: sc.approvalId, wasDryRun: Boolean(sc.dryRun) });
  }
  kernel.decideApproval(sc.approvalId, 'reject', { actor: 'human_elicitation', env });
  return errJson('APPROVAL_REJECTED_BY_USER', 'User declined or cancelled the high-risk action in host confirmation dialog.', {
    operationId: sc.operationId,
    approvalId: sc.approvalId,
  });
}

async function resolveConfiguredGatewayUrl(env) {
  let mergedCfg = {};
  for (const cfgPath of [resolveBrowserConfigPath(env), resolveComputerConfigPath(env)]) {
    try {
      const raw = await readFile(cfgPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        mergedCfg = { ...parsed, ...mergedCfg };
      }
    } catch {}
  }
  const { gatewayUrl } = resolveSharedGatewayConfig({ config: mergedCfg, env });
  return gatewayUrl;
}

/**
 * 抽离 aap_discover 工具处理器（按域/健康度按需披露活跃 Recipe，防主 Agent 上下文膨胀）。
 */
export async function handleHubDiscoverTool({
  args,
  ctx,
  kernel,
  env,
  hubVersion,
  clientSupportsElicitation,
  probeGateway,
  invokeDownstream,
  okJson,
}) {
  const { topic, domain, provider, origin, query, includeArchived = false, limit = 10, promptPermissions } = args || {};
  if (topic === 'browser.lane') {
    const configFile = resolveBrowserConfigPath(env);
    let localCfg = null;
    try {
      localCfg = JSON.parse(await readFile(configFile, 'utf8'));
    } catch {}
    const providers = (localCfg?.browserProviders ?? []).filter(
      p => p && p.enabled !== false && p.transport === 'stagehand-native' && PROVIDER_NAME_RE.test(String(p.name ?? '')),
    );
    const headerProfilesByProvider = [];
    for (const p of providers) {
      const store = await readProviderHeaderStore(configFile, p.name).catch(() => null);
      if (store) headerProfilesByProvider.push(summarizeHeaderStoreForMcp(store, p.name));
    }
    const legacyLocalJsonPresets = localCfg?.lanePresets && typeof localCfg.lanePresets === 'object'
      ? Object.keys(localCfg.lanePresets)
      : [];
    return okJson({
      topic,
      ...ADVANCED_TOPICS[topic],
      headerProfilesByProvider,
      ...(legacyLocalJsonPresets.length ? { legacyLocalJsonPresets } : {}),
    });
  }
  if (topic && ADVANCED_TOPICS[topic]) return okJson({ topic, ...ADVANCED_TOPICS[topic] });
  if (topic === 'profiles') return await invokeDownstream('browser', 'browser_profiles', {}, ctx);
  if (topic === 'tabs') {
    return await invokeDownstream('browser', 'browser_tabs', {
      ...(provider ? { provider } : {}),
      ...(query ? { query } : {}),
    }, ctx);
  }
  if (topic === 'windows') {
    return await invokeDownstream('desktop', 'desktop_windows',
      promptPermissions === true ? { promptPermissions } : {}, ctx);
  }
  if (topic === 'policies') {
    return okJson({
      approvalPolicyMode: kernel.getApprovalPolicyMode(env),
      policies: kernel.listPolicyRules({ domain }),
    });
  }
  const allMatching = kernel.listRecipes({
    domain,
    origin,
    query,
    includeArchived: Boolean(includeArchived),
  });
  const cappedLimit = Math.max(1, Math.min(50, Number(limit) || 10));
  const recipes = allMatching.slice(0, cappedLimit);
  const formattedRecipes = recipes.map(r => ({
    name: r.name,
    domain: r.domain,
    ...(r.origin ? { origin: r.origin } : {}),
    description: r.description,
    version: r.version,
    requiredParams: r.requiredParams,
    paramsSchema: r.paramsSchema,
    assertionsCount: r.assertions?.length ?? 0,
    healthScore: r.healthScore,
    recentSuccessRate: r.recentSuccessRate,
    disabled: r.disabled,
    archived: r.archived,
    successCount: r.successCount,
    failureStreak: r.failureStreak,
  }));
  if (topic === 'recipes') {
    return okJson({
      ok: true,
      topic: 'recipes',
      hubVersion,
      totalMatchingRecipes: allMatching.length,
      recipes: formattedRecipes,
    });
  }
  const configuredGatewayUrl = await resolveConfiguredGatewayUrl(env);
  const gwProbe = await probeGateway({ gatewayUrl: configuredGatewayUrl }).catch(() => ({ available: false }));
  return okJson({
    ok: true,
    hubVersion,
    capabilities: {
      l2GatewayAvailable: Boolean(gwProbe?.available),
      gatewayUrl: gwProbe?.gatewayUrl || configuredGatewayUrl,
      approvalPolicyMode: kernel.getApprovalPolicyMode(env),
      clientSupportsElicitation,
    },
    tiers: {
      L0_read: ['desktop_inspect'],
      L1_deterministic: ['desktop_batch', 'aap_recipe'],
      L2_bounded_explore: ['browser_task', 'desktop_task'],
      L3_hitl_and_audit: ['aap_guide', 'aap_resume', 'aap_trace'],
    },
    advancedTopics: Object.keys(ADVANCED_TOPICS),
    totalMatchingRecipes: allMatching.length,
    recipes: formattedRecipes,
  });
}

/**
 * 抽离 aap_recipe 工具处理器（保持 mcp/hub.mjs 精简 <= 800 行）。
 */
export async function handleHubRecipeTool({
  args,
  kernel,
  resolveTraceFilePath,
  readJsonlTolerant,
  compileRecipeArtifactFromTraceEvents,
  okJson,
  errJson,
}) {
  const { op, name: recipeName, domain, description, steps, assertions, paramsSchema, traceId, dryRun = false, mergeSimilar = false } = args || {};
  if (op === 'show') {
    if (!recipeName) return errJson('INVALID_ARGS', 'name is required for op="show".');
    const rec = kernel.getRecipe(recipeName);
    return rec ? okJson({ ok: true, recipe: rec }) : errJson('RECIPE_NOT_FOUND', `Recipe "${recipeName}" not found.`);
  }
  if (op === 'delete') {
    if (!recipeName) return errJson('INVALID_ARGS', 'name is required for op="delete".');
    return okJson({ ok: true, name: recipeName, deleted: kernel.deleteRecipe(recipeName) });
  }
  if (op === 'prune') {
    const report = kernel.pruneRecipes({ dryRun: Boolean(dryRun) });
    return okJson({ ok: true, ...report });
  }
  if (op === 'save') {
    const targetDomain = domain || 'desktop';
    if (!recipeName || !Array.isArray(steps) || steps.length === 0) {
      return errJson('INVALID_ARGS', 'name and non-empty steps are required for op="save".');
    }
    try {
      const saved = kernel.saveRecipe({
        name: recipeName,
        domain: targetDomain,
        description: description || '',
        steps,
        mergeSimilar: Boolean(mergeSimilar),
        ...(paramsSchema ? { paramsSchema } : {}),
        ...(Array.isArray(assertions) ? { assertions } : {}),
      });
      return okJson({ ok: true, recipe: saved });
    } catch (err) {
      return errJson(err.code || 'RECIPE_SAVE_FAILED', err.message);
    }
  }
  if (op === 'compile_from_trace') {
    const targetDomain = domain || 'desktop';
    if (!traceId || (!dryRun && !recipeName)) {
      return errJson('INVALID_ARGS', 'traceId (and name unless dryRun=true) are required for op="compile_from_trace".');
    }
    let traceFile;
    try {
      traceFile = resolveTraceFilePath(targetDomain, traceId);
    } catch (err) {
      return errJson(err.code || 'INVALID_TRACE_ID', err.message);
    }
    const { entries: events } = await readJsonlTolerant(traceFile);
    const artifact = compileRecipeArtifactFromTraceEvents(events, { domain: targetDomain });
    if (artifact.steps.length === 0) {
      return errJson('NO_REPLAYABLE_STEPS', `No deterministic replayable steps extracted from ${targetDomain} trace "${traceId}".`, {
        warnings: artifact.warnings,
      });
    }
    if (dryRun) return okJson({ ok: true, dryRun: true, traceId, ...artifact });
    try {
      const saved = kernel.saveRecipe({
        name: recipeName,
        domain: targetDomain,
        description: description || `Compiled from ${targetDomain} trace ${traceId}`,
        steps: artifact.steps,
        paramsSchema: artifact.paramsSchema,
        assertions: Array.isArray(assertions) && assertions.length > 0 ? assertions : artifact.assertions,
        origin: artifact.origin || '',
        mergeSimilar: Boolean(mergeSimilar),
      });
      return okJson({ ok: true, traceId, recipe: saved, quality: artifact.quality, warnings: artifact.warnings });
    } catch (err) {
      return errJson(err.code || 'RECIPE_COMPILE_FAILED', err.message);
    }
  }
  return errJson('INVALID_ARGS', `Unsupported aap_recipe op: "${op}".`);
}

function isSameUrlOriginAndPath(urlA, urlB) {
  try {
    const a = new URL(String(urlA));
    const b = new URL(String(urlB));
    const norm = p => (p.replace(/\/+$/, '') || '/');
    return a.origin === b.origin && norm(a.pathname) === norm(b.pathname) && a.search === b.search;
  } catch {
    return false;
  }
}

function isBrowserStepsReadOnly(steps) {
  if (!Array.isArray(steps)) return true;
  return steps.every(step => {
    if (!step || typeof step !== 'object') return false;
    if (step.op === 'tab') return step.action === 'list';
    return BROWSER_READ_ONLY_OPS.has(step.op);
  });
}

function hasUnsupportedBatchAdvancedParams(adv) {
  if (!adv || typeof adv !== 'object') return false;
  if (hasDirectFastPathKeys(adv)) return true;
  if (typeof adv.session === 'string' && adv.session.trim().toLowerCase() === 'isolated') return true;
  if (adv.recordVideo && typeof adv.recordVideo === 'object' && adv.recordVideo.mode === 'manual') return true;
  return UNSUPPORTED_BATCH_ADVANCED_KEYS.some(key => {
    const val = adv[key];
    if (val === undefined || val === null || val === false) return false;
    if (Array.isArray(val)) return val.length > 0;
    if (typeof val === 'string') return val.trim().length > 0;
    return true;
  });
}

function remapAssertionsForStrippedLeadingGoto(assertions) {
  if (!Array.isArray(assertions)) return [];
  return assertions
    .map(a => {
      if (!a || typeof a !== 'object') return a;
      if (a.type === 'min_steps' && Number.isFinite(Number(a.count))) {
        return { ...a, count: Math.max(1, Number(a.count) - 1) };
      }
      if (
        (a.type === 'step_text_non_empty' || a.type === 'step_text_includes' || a.type === 'step_text_equals' || a.type === 'step_items_non_empty')
        && Number.isInteger(a.stepIndex)
      ) {
        return { ...a, stepIndex: a.stepIndex - 1 };
      }
      return a;
    })
    .filter(a => !(a && typeof a === 'object' && Number.isInteger(a.stepIndex) && a.stepIndex < 0));
}

/**
 * 透明零-LLM 浏览器快路径（内嵌于 Hub browser_task，不增加顶层工具数）：
 * - advanced.steps（非空数组）：直通下游 L1 browser_batch，彻底消除“建临时 recipe → 跑一次 → 删除”3 次往返；
 * - advanced.inspect / advanced.screenshotOnly=true：直通下游 L0 browser_inspect（<1s 零模型截图/审查）；
 * - advanced.extract：直通下游 L0 browser_extract（<1s 零模型正文/探针提取）。
 */
export async function tryBrowserDirectFastPath({
  args,
  invokeDownstream,
  maybeConfirmViaElicitation,
  ctx,
}) {
  const adv = args?.advanced && typeof args.advanced === 'object' ? args.advanced : null;
  if (!adv) return null;
  const hasSteps = Array.isArray(adv.steps) && adv.steps.length > 0;
  const hasInspect = adv.screenshotOnly === true || adv.inspect === true || (adv.inspect && typeof adv.inspect === 'object');
  const hasExtract = adv.extract === true || (adv.extract && typeof adv.extract === 'object');
  if (!hasSteps && !hasInspect && !hasExtract) return null;

  const effAttachTab = args.attachTab ?? adv.attachTab;
  const effSessionId = args.sessionId ?? adv.sessionId;
  const effKeepSession = args.keepSession ?? adv.keepSession;
  const effSessionTtlMs = args.sessionTtlMs ?? adv.sessionTtlMs;
  const sharedConn = {
    ...(args.startUrl ? { startUrl: args.startUrl } : {}),
    ...(effAttachTab !== undefined ? { attachTab: effAttachTab } : {}),
    ...(effSessionId !== undefined ? { sessionId: effSessionId } : {}),
    ...(effKeepSession !== undefined ? { keepSession: effKeepSession } : {}),
    ...(effSessionTtlMs !== undefined ? { sessionTtlMs: effSessionTtlMs } : {}),
    ...(args.provider ? { provider: args.provider } : {}),
    ...(adv.lanePreset !== undefined ? { lanePreset: adv.lanePreset } : {}),
    ...(adv.laneHeaders !== undefined ? { laneHeaders: adv.laneHeaders } : {}),
    ...(adv.laneUrlPrefixes !== undefined ? { laneUrlPrefixes: adv.laneUrlPrefixes } : {}),
    ...(adv.viewport !== undefined ? { viewport: adv.viewport } : {}),
    ...(adv.colorScheme !== undefined ? { colorScheme: adv.colorScheme } : {}),
    ...(adv.foreground !== undefined ? { foreground: adv.foreground } : {}),
    ...(adv.timeoutMs ? { timeoutMs: Math.min(120_000, Number(adv.timeoutMs) || 60_000) } : {}),
  };

  const annotateFastPath = (res, executionPath) => {
    if (!res || res.isError) return res;
    const sc = parseStructuredPayload(res);
    if (!sc || typeof sc !== 'object' || sc.status === 'approval_required') return res;
    const annotated = { ...sc, executionPath };
    return {
      ...res,
      structuredContent: annotated,
      content: [{ type: 'text', text: JSON.stringify(annotated) }, ...(res.content?.slice(1) ?? [])],
    };
  };

  if (hasSteps) {
    const buildBatchArgs = extraAuth => ({
      ...sharedConn,
      steps: adv.steps,
      ...(extraAuth?.operationId || args.operationId || adv.operation?.id ? { operationId: extraAuth?.operationId || args.operationId || adv.operation.id } : {}),
      ...(extraAuth?.approvalId || args.approvalId ? { approvalId: extraAuth?.approvalId || args.approvalId } : {}),
      ...(extraAuth?.wasDryRun ? { dryRun: false } : (args.dryRun ?? adv.dryRun) !== undefined ? { dryRun: args.dryRun ?? adv.dryRun } : {}),
      ...(adv.humanize !== undefined ? { humanize: adv.humanize } : {}),
      ...(adv.recordVideo !== undefined ? { recordVideo: adv.recordVideo } : {}),
      ...(adv.keepOpen !== undefined ? { keepOpen: adv.keepOpen } : {}),
    });
    const dispatch = extraAuth => invokeDownstream('browser', 'browser_batch', buildBatchArgs(extraAuth), { ...ctx, timeoutMs: adv.timeoutMs });
    let res = await dispatch();
    res = await maybeConfirmViaElicitation(res, auth => dispatch(auth), ctx.hubTrace);
    await ctx.hubTrace?.record('direct_fast_path_hit', { path: 'batch', steps: adv.steps.length, ok: !res?.isError }).catch(() => {});
    return { response: annotateFastPath(res, 'batch_fast_path') };
  }

  if (hasInspect) {
    const opts = adv.inspect && typeof adv.inspect === 'object' ? adv.inspect : {};
    const inspectArgs = {
      ...sharedConn,
      ...(adv.mockRoutes !== undefined ? { mockRoutes: adv.mockRoutes } : {}),
      ...(adv.fullPage !== undefined ? { fullPage: adv.fullPage } : {}),
      ...(adv.returnImage !== undefined ? { returnImage: adv.returnImage } : {}),
      ...opts,
    };
    const res = await invokeDownstream('browser', 'browser_inspect', inspectArgs, { ...ctx, timeoutMs: adv.timeoutMs });
    await ctx.hubTrace?.record('direct_fast_path_hit', { path: 'inspect', ok: !res?.isError }).catch(() => {});
    return { response: annotateFastPath(res, 'inspect_fast_path') };
  }

  const extractOpts = adv.extract && typeof adv.extract === 'object' ? adv.extract : {};
  const extractArgs = {
    ...sharedConn,
    ...(adv.mockRoutes !== undefined ? { mockRoutes: adv.mockRoutes } : {}),
    ...extractOpts,
  };
  const res = await invokeDownstream('browser', 'browser_extract', extractArgs, { ...ctx, timeoutMs: adv.timeoutMs });
  await ctx.hubTrace?.record('direct_fast_path_hit', { path: 'extract', ok: !res?.isError }).catch(() => {});
  return { response: annotateFastPath(res, 'extract_fast_path') };
}

/**
 * 透明 Browser Recipe Fast-Path（内嵌于 Hub browser_task，不增加顶层工具数）：
 * - 显式传 advanced.recipe 或 advanced.useRecipe=true 时，优先走零 LLM browser_batch 确定性回放 + 断言校验；
 * - 命中成功直接返回（~1-3s / 0 Token）；
 * - 严格白名单回退：仅当定位/断言漂移且 effect === 'not_dispatched' 时回退 L2；
 *   策略拦截、用户拒绝、取消、幂等已生效或不确定写副作用严禁回退且策略/取消类不扣配方健康分。
 */
export async function tryBrowserRecipeFastPath({
  args,
  kernel,
  invokeDownstream,
  maybeConfirmViaElicitation,
  renderRecipeSteps,
  evaluateRecipeAssertions,
  ctx,
  okJson,
  errJson,
}) {
  const adv = args?.advanced && typeof args.advanced === 'object' ? args.advanced : null;
  const explicitName = typeof adv?.recipe === 'string' && adv.recipe.trim() ? adv.recipe.trim() : '';
  const autoUse = adv?.useRecipe === true;
  if (!explicitName && !autoUse) return null;
  const fallbackToL2 = adv?.fallbackToL2 !== false && !args.approvalId;

  // An approval binds the exact batch. Never transfer that grant to another executor.
  // Params must be a plain record of finite scalars; a malformed envelope fails closed once
  // the hit recipe is known, so the rejection can name the recipe version.
  const rawParams = adv?.recipeParams;
  const normalizedParams = normalizeRecipeParams(rawParams);
  const recipeParams = normalizedParams.ok ? normalizedParams.params : Object.create(null);
  const incompatibleOptions = hasUnsupportedBatchAdvancedParams(adv);
  const effAttachTab = args.attachTab ?? adv?.attachTab;
  const effSessionId = args.sessionId ?? adv?.sessionId;
  const effKeepSession = args.keepSession ?? adv?.keepSession;
  const effSessionTtlMs = args.sessionTtlMs ?? adv?.sessionTtlMs;
  const dryRunRequested = Boolean(args.dryRun ?? adv?.dryRun);
  const explicitOperationId = args.operationId || adv?.operation?.id || '';
  const deriveReplayIds = recipe => {
    if (!recipe || !normalizedParams.ok || dryRunRequested || explicitOperationId || isBrowserStepsReadOnly(recipe.steps)) {
      return { id: '', legacyId: '' };
    }
    return deriveRecipeReplayOperationIds({
      recipeName: recipe.name,
      recipeParams,
      startUrl: args.startUrl,
      sessionId: effSessionId,
      attachTab: effAttachTab,
    });
  };
  const derivePendingReplayId = recipe => deriveReplayIds(recipe).id;
  // The ledger row for a derived write is authoritative across R2 (plain-object hash) and R3
  // (null-prototype hash) so an upgrade can never re-dispatch an earlier applied/unknown write.
  const ledgerRowsFor = recipe => {
    const { id, legacyId } = deriveReplayIds(recipe);
    const rows = [];
    if (id) {
      const row = kernel.getOperation(id);
      if (row) rows.push({ opId: id, operation: row });
    }
    if (legacyId && legacyId !== id) {
      const row = kernel.getOperation(legacyId);
      if (row) rows.push({ opId: legacyId, operation: row });
    }
    return rows;
  };
  const statusUrl = adv?.operation?.statusUrl || adv?.statusUrl;
  const ledgerRowsError = async (recipe, rows) => {
    if (!rows.length) return null;
    for (const row of rows) {
      if (!isUnknownLedgerOperation(row.operation)) continue;
      // A trusted same-origin statusUrl is queried before blocking; only an authoritative
      // "not_applied" unlocks the retry, while "applied" suppresses it and anything else locks.
      const resolved = await resolveUnknownLedgerRow({
        kernel, opId: row.opId, operation: row.operation, statusUrl, startUrl: args.startUrl, signal: ctx?.signal,
      });
      if (resolved.status === 'applied') {
        return errJson(
          'OPERATION_ALREADY_APPLIED',
          `Write recipe "${recipe.name}" already applied under ${row.opId}; duplicate replay suppressed.`,
          { recipe: recipe.name, recipeVersion: recipe.version, operationId: row.opId, operation: resolved.operation, effect: 'applied', reconciledFromStatus: true },
        );
      }
      if (resolved.status === 'not_applied') {
        row.operation = resolved.operation;
        continue;
      }
      return errJson(
        'RECONCILIATION_REQUIRED',
        `Write recipe "${recipe.name}" has an unresolved earlier dispatch (${row.opId}); reconcile the operation status before replaying.`,
        { recipe: recipe.name, recipeVersion: recipe.version, operationId: row.opId, operation: resolved.operation, effect: 'unknown', ...(resolved.reason ? { statusReason: resolved.reason } : {}) },
      );
    }
    const appliedRow = rows.find(r => r.operation.state === 'applied' || r.operation.effect === 'applied');
    if (appliedRow) {
      return errJson(
        'OPERATION_ALREADY_APPLIED',
        `Write recipe "${recipe.name}" already applied under ${appliedRow.opId}; duplicate replay suppressed.`,
        { recipe: recipe.name, recipeVersion: recipe.version, operationId: appliedRow.opId, operation: appliedRow.operation, effect: 'applied' },
      );
    }
    return null;
  };
  const existingReplayErrorForRecipe = async recipe => await ledgerRowsError(recipe, ledgerRowsFor(recipe));
  let rec = null;

  const matchAutoRecipe = r => {
    const goalLower = String(args.goal || '').trim().toLowerCase();
    const nameLower = String(r.name || '').trim().toLowerCase();
    const descLower = String(r.description || '').trim().toLowerCase();
    const goalMatched = Boolean(goalLower) && (
      (nameLower && (goalLower.includes(nameLower) || nameLower.includes(goalLower)))
      || (descLower && descLower.length >= 4 && (goalLower.includes(descLower) || descLower.includes(goalLower)))
    );
    if (!goalMatched) return false;
    const startRoute = normalizeRouteTemplate(args.startUrl);
    const firstGoto = Array.isArray(r.steps) ? r.steps.find(s => s?.op === 'goto' && typeof s.url === 'string') : null;
    if (firstGoto && startRoute) {
      const recRoute = normalizeRouteTemplate(firstGoto.url.replace(/\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}/g, '00'));
      if (recRoute && recRoute !== startRoute) return false;
    }
    return true;
  };
  const recipeParamBindingMatches = r => {
    if (!normalizedParams.ok) return false;
    const declared = recipeParamKeys(r);
    return [...declared].every(p => Object.hasOwn(recipeParams, p))
      && Object.keys(recipeParams).every(key => declared.has(key));
  };
  const selectAutoRecipe = () => {
    let origin = '';
    try {
      const parsed = new URL(String(args.startUrl || ''));
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') origin = parsed.origin;
    } catch {}
    if (!origin) return { invalidRoute: true, allCandidates: [] };
    const allCandidates = kernel.listRecipes({ domain: 'browser', includeArchived: true })
      .filter(r => {
        const recOrigin = String(r.origin || '').toLowerCase();
        return !recOrigin || recOrigin.includes(origin.toLowerCase());
      })
      .filter(matchAutoRecipe);
    const active = allCandidates.filter(r => !r.disabled && !r.archived && (r.healthScore ?? 100) >= 60);
    const strictMatch = active.filter(recipeParamBindingMatches);
    const disabledMatches = allCandidates.filter(r => r.disabled || r.archived || (r.healthScore ?? 100) < 60);
    // Candidate used for parameter validation: unique active exact match, else unique active
    // same-shape match, else unique candidate of any status. Ambiguity never skips validation.
    const validationRecipe = strictMatch.length === 1
      ? strictMatch[0]
      : (active.length === 1 ? active[0] : (allCandidates.length === 1 ? allCandidates[0] : (strictMatch[0] ?? active[0] ?? allCandidates[0] ?? null)));
    const ambiguous = strictMatch.length > 1 || (strictMatch.length === 0 && active.length > 1);
    const rec = strictMatch.length === 1
      ? strictMatch[0]
      : (!ambiguous && active.length === 1 ? active[0] : null);
    const disabledRecipe = !rec && !ambiguous && disabledMatches.length === 1 ? disabledMatches[0] : null;
    const disabledAmbiguous = !rec && disabledMatches.length > 1;
    return { rec, validationRecipe, ambiguous, disabledRecipe, disabledAmbiguous, allCandidates };
  };

  // Resolution only: parameters, replay ledger checks and post-validation branches all run
  // after the matched recipe is known so a rejected parameter fails closed before any fallback.
  let autoState = null;
  let selected = null;
  if (explicitName) {
    const found = kernel.getRecipe(explicitName);
    if (!found || found.domain !== 'browser') {
      if (!fallbackToL2) return { response: errJson('RECIPE_NOT_FOUND', `Browser recipe "${explicitName}" not found.`, { effect: 'not_dispatched' }) };
      return { fallback: { recipe: explicitName, reason: 'RECIPE_NOT_FOUND', effect: 'not_dispatched' } };
    }
    selected = found;
  } else {
    autoState = selectAutoRecipe();
    if (autoState.invalidRoute) {
      const emptyMsg = `No browser recipe can be auto-matched: startUrl "${args.startUrl ?? ''}" is missing or not a valid HTTP(S) URL.`;
      if (!fallbackToL2) {
        return {
          response: errJson('RECIPE_NOT_FOUND', emptyMsg, {
            recipe: '', effect: 'not_dispatched', candidates: 0, reason: 'INVALID_START_URL',
          }),
        };
      }
      return null;
    }
    if (autoState.rec) selected = autoState.rec;
    else if (autoState.validationRecipe) selected = autoState.validationRecipe;
    else if (autoState.disabledRecipe) selected = autoState.disabledRecipe;
    else return null;
  }

  rec = selected;
  // Intent params bind exactly to the placeholders the recipe steps actually render. A
  // paramsSchema-only key stays undeclared, so an unused key can never widen the binding or
  // mint a second replay ledger key for the same rendered write.
  const declaredParams = recipeParamKeys(rec);
  // Parameter violations fail closed before dispatch and NEVER fall back to L2: an undeclared
  // or malformed key must not widen the binding into an unbound L2 retry.
  const rejectParams = (code, message, detail) => {
    const info = { recipe: rec.name, recipeVersion: rec.version, effect: 'not_dispatched', requiredParams: [...declaredParams], ...detail };
    return { response: errJson(code, message, info) };
  };
  if (!normalizedParams.ok && normalizedParams.invalidShape) {
    return rejectParams(
      'RECIPE_PARAM_INVALID',
      `Browser recipe "${rec.name}" requires recipeParams to be a plain object of scalar values (got ${normalizedParams.paramsType}).`,
      { recipeParamsType: normalizedParams.paramsType },
    );
  }
  if (!normalizedParams.ok) {
    return rejectParams(
      'RECIPE_PARAM_INVALID',
      normalizedParams.getterError
        ? `Browser recipe "${rec.name}" recipeParams getter threw while reading parameters.`
        : `Browser recipe "${rec.name}" recipeParams must not carry non-enumerable or symbol keys.`,
      normalizedParams.getterError
        ? { recipeParamsError: normalizedParams.getterError }
        : { invalidParams: [...normalizedParams.rejectedKeys].sort() },
    );
  }
  const unknownParams = Object.keys(recipeParams).filter(key => !declaredParams.has(key)).sort();
  if (unknownParams.length > 0) {
    return rejectParams(
      'RECIPE_PARAM_UNKNOWN',
      `Browser recipe "${rec.name}" does not declare parameter(s) ${unknownParams.map(key => `"${key}"`).join(', ')}; bind exactly the declared params.`,
      { unknownParams },
    );
  }
  const invalidParams = Object.keys(recipeParams).filter(key => !isFiniteScalarParam(recipeParams[key])).sort();
  if (invalidParams.length > 0) {
    return rejectParams(
      'RECIPE_PARAM_INVALID',
      `Browser recipe "${rec.name}" parameter(s) ${invalidParams.map(key => `"${key}"`).join(', ')} must be finite scalars (string, finite number or boolean).`,
      { invalidParams },
    );
  }

  let renderedSteps;
  try {
    renderedSteps = renderRecipeSteps(rec.steps, recipeParams);
  } catch (err) {
    const code = err.code || 'RECIPE_PARAM_MISSING';
    return rejectParams(code, err.message, { missingParam: err.param ?? null });
  }

  // Parameter validation has now passed. Only below may ledger checks and controlled
  // fallback branches (disabled, incompatible options, ambiguity) run.
  if (explicitName) {
    const priorLedgerError = await existingReplayErrorForRecipe(rec);
    if (priorLedgerError) return { response: priorLedgerError };
  }
  if (explicitOperationId && /^recipe_replay_[0-9a-f]{24}$/.test(explicitOperationId)) {
    // Caller fed an earlier derived receipt id back as the operationId: its SQLite row decides
    // whether replay is blocked, whether or not this request falls back to L2.
    const explicitRow = kernel.getOperation(explicitOperationId);
    const explicitError = await ledgerRowsError(rec, explicitRow ? [{ opId: explicitOperationId, operation: explicitRow }] : []);
    if (explicitError) return { response: explicitError };
  }
  if (!explicitName && autoState) {
    // Every same-shape candidate (archived, disabled, low-health included) participates in
    // the replay ledger gate: unknown blocks reconciliation, applied suppresses replay.
    let appliedRow = null;
    for (const candidate of autoState.allCandidates) {
      const candidateLedger = ledgerRowsFor(candidate);
      for (const row of candidateLedger) {
        if (isUnknownLedgerOperation(row.operation)) {
          const priorLedgerError = await ledgerRowsError(candidate, [row]);
          if (priorLedgerError) return { response: priorLedgerError };
        }
        if (!appliedRow && (row.operation.state === 'applied' || row.operation.effect === 'applied')) {
          appliedRow = { candidate, row };
        }
      }
    }
    if (appliedRow) {
      return { response: await ledgerRowsError(appliedRow.candidate, [appliedRow.row]) };
    }
    if (autoState.ambiguous || autoState.disabledAmbiguous) {
      const candidates = autoState.ambiguous
        ? autoState.allCandidates.filter(r => !r.disabled && !r.archived && (r.healthScore ?? 100) >= 60)
        : autoState.allCandidates.filter(r => r.disabled || r.archived || (r.healthScore ?? 100) < 60);
      if (!fallbackToL2) {
        return {
          response: errJson('RECIPE_AMBIGUOUS', `Multiple browser recipes match this goal/route (${candidates.map(r => r.name).join(', ')}); supply an explicit advanced.recipe.`, {
            recipe: null,
            recipeVersion: null,
            effect: 'not_dispatched',
            candidates: candidates.map(r => ({ name: r.name, version: r.version, disabled: Boolean(r.disabled), archived: Boolean(r.archived), healthScore: r.healthScore ?? 100 })),
          }),
        };
      }
      return null;
    }
  }
  // A write recipe whose derived ledger row is already bound to this intent keeps that row
  // when handing off to L2 (isolated session, mocks, disabled/archived, incompatible options)
  // so an L2 applied/unknown outcome lands on the same deduplicated ledger entry.
  const fallbackOperationId = !isBrowserStepsReadOnly(rec.steps) && !explicitOperationId && !dryRunRequested
    ? derivePendingReplayId(rec)
    : '';
  const beginFallbackLedger = async () => {
    if (!fallbackOperationId) return null;
    const priorError = await existingReplayErrorForRecipe(rec);
    if (priorError) return priorError;
    // The L2 executor owns this row from here on (it sees the same derived operationId and
    // transitions dispatching -> applied/unknown itself). Hub only reserves the key.
    const reserved = kernel.reserveOperation({ operationId: fallbackOperationId, domain: 'browser', target: String(args.startUrl || ''), bindingHash: '' });
    if (!reserved.ok) {
      const code = reserved.code || 'RECONCILIATION_REQUIRED';
      return errJson(code, `Write recipe "${rec.name}" replay blocked (${code}).`, {
        recipe: rec.name,
        recipeVersion: rec.version,
        operationId: fallbackOperationId,
        operation: reserved.operation,
      });
    }
    return null;
  };
  // Health is an auto-match gate only: an explicitly named enabled recipe is still runnable.
  const lowHealth = !explicitName && rec.healthScore !== undefined && rec.healthScore < 60;
  if (hasDirectFastPathKeys(adv)) {
    return {
      response: errJson('RECIPE_OPTIONS_INCOMPATIBLE', `Browser recipe "${rec.name}" cannot be combined with advanced.steps/inspect/extract in the same request; run them separately.`, {
        recipe: rec.name, recipeVersion: rec.version, effect: 'not_dispatched',
      }),
    };
  }
  const disabledOrArchived = Boolean(rec.disabled || rec.archived || lowHealth);
  if (disabledOrArchived) {
    const reason = rec.disabled ? 'RECIPE_DISABLED' : (rec.archived ? 'RECIPE_ARCHIVED' : 'RECIPE_LOW_HEALTH');
    if (!fallbackToL2) {
      return {
        response: errJson('RECIPE_DISABLED', `Browser recipe "${rec.name}" is ${reason === 'RECIPE_ARCHIVED' ? 'archived' : (lowHealth ? `unhealthy (healthScore ${rec.healthScore})` : 'disabled')}; fall back to L2 browser_task.`, {
          recipe: rec.name, recipeVersion: rec.version, effect: 'not_dispatched', reason, healthScore: rec.healthScore ?? null,
        }),
      };
    }
    const ledgerError = await beginFallbackLedger();
    if (ledgerError) return { response: ledgerError };
    return { fallback: { recipe: rec.name, reason, recipeVersion: rec.version, disabled: Boolean(rec.disabled), effect: 'not_dispatched', ...(fallbackOperationId ? { operationId: fallbackOperationId } : {}) } };
  }
  if (incompatibleOptions) {
    if (!fallbackToL2) {
      return {
        response: errJson('RECIPE_OPTIONS_INCOMPATIBLE', `Browser recipe "${rec.name}" cannot run with the supplied L2-only advanced options while fallbackToL2 is false.`, {
          recipe: rec.name, recipeVersion: rec.version, effect: 'not_dispatched',
        }),
      };
    }
    const ledgerError = await beginFallbackLedger();
    if (ledgerError) return { response: ledgerError };
    return { fallback: { recipe: rec.name, recipeVersion: rec.version, reason: 'RECIPE_OPTIONS_INCOMPATIBLE', effect: 'not_dispatched', ...(fallbackOperationId ? { operationId: fallbackOperationId } : {}) } };
  }

  // 只读模式遇到含写操作的配方时（参数已校验），直接跳过快路径由 L2 readonly 护栏接管
  if (args?.mode === 'readonly' && !isBrowserStepsReadOnly(rec.steps)) {
    return null;
  }

  // 若首步 goto 与 startUrl 同源同路径且同查询串，剔除冗余导航并在断言评估时重映射索引 -1
  let strippedLeadingGoto = false;
  if (args.startUrl && renderedSteps.length > 1 && renderedSteps[0]?.op === 'goto' && isSameUrlOriginAndPath(renderedSteps[0].url, args.startUrl)) {
    renderedSteps = renderedSteps.slice(1);
    strippedLeadingGoto = true;
  }

  // L1 binds operationId to a step fingerprint, L2 to the business goal. Choose a
  // single owner before any reservation; never delete/rebind a row to force fallback.
  const protectedBatch = explicitOperationId && !isBrowserStepsReadOnly(renderedSteps);
  if (protectedBatch && fallbackToL2 && !dryRunRequested) return null;

  const readOnlyRecipe = isBrowserStepsReadOnly(renderedSteps);
  // Write recipes without an explicit operationId get a deterministic replay ledger key so a
  // lost receipt / timeout / same-parameter retry cannot duplicate side effects.
  const replayOperationId = !readOnlyRecipe && !explicitOperationId && !dryRunRequested
    ? deriveRecipeReplayOperationId({
      recipeName: rec.name,
      recipeParams,
      startUrl: args.startUrl,
      sessionId: effSessionId,
      attachTab: effAttachTab,
    })
    : '';
  const beginReplayLedger = async () => {
    if (!replayOperationId) return null;
    const priorError = await existingReplayErrorForRecipe(rec);
    if (priorError) return priorError;
    const reserved = kernel.reserveOperation({ operationId: replayOperationId, domain: 'browser', target: String(args.startUrl || ''), bindingHash: '' });
    if (!reserved.ok) {
      const code = reserved.code || 'RECONCILIATION_REQUIRED';
      return errJson(code, `Write recipe "${rec.name}" replay blocked (${code}).`, {
        recipe: rec.name,
        recipeVersion: rec.version,
        operationId: replayOperationId,
        operation: reserved.operation,
      });
    }
    kernel.transitionOperation(replayOperationId, { state: 'dispatching', effect: 'unknown' });
    return null;
  };
  const markReplayOutcome = (state, effect) => {
    if (!replayOperationId) return;
    try { kernel.transitionOperation(replayOperationId, { state, effect }); } catch {}
  };

  // Raw-coordinate steps cannot be replayed safely after a layout/control drift; fail closed or hand to L2.
  const unsafeCoordinateIndex = renderedSteps.findIndex(isRawCoordinateRecipeStep);
  if (unsafeCoordinateIndex >= 0) {
    const unsafeStep = renderedSteps[unsafeCoordinateIndex];
    const updated = kernel.recordRecipeOutcome(rec.name, false);
    const canFallback = fallbackToL2 && !protectedBatch;
    await ctx.hubTrace?.record('recipe_fast_path_fallback', {
      recipe: rec.name,
      reason: 'RECIPE_UNSAFE_COORDINATE_STEP',
      effect: 'not_dispatched',
      uncertainWrite: false,
      fallbackAllowed: canFallback,
      disabled: Boolean(updated?.disabled),
    }).catch(() => {});
    if (!canFallback) {
      return {
        response: errJson(
          'RECIPE_UNSAFE_COORDINATE_STEP',
          `Browser recipe "${rec.name}" contains raw-coordinate step ${unsafeCoordinateIndex + 1} (${unsafeStep.op}) that cannot be replayed safely; re-record it with locators or run L2.`,
          { recipe: rec.name, recipeVersion: rec.version, stepIndex: unsafeCoordinateIndex, op: unsafeStep.op, effect: 'not_dispatched', disabled: Boolean(updated?.disabled) },
        ),
      };
    }
    const ledgerError = await beginReplayLedger();
    if (ledgerError) return { response: ledgerError };
    return {
      fallback: {
        recipe: rec.name,
        recipeVersion: rec.version,
        reason: 'RECIPE_UNSAFE_COORDINATE_STEP',
        effect: 'not_dispatched',
        failedStep: unsafeCoordinateIndex,
        disabled: Boolean(updated?.disabled),
        ...(replayOperationId ? { operationId: replayOperationId } : {}),
      },
    };
  }

  const replayLedgerError = await beginReplayLedger();
  if (replayLedgerError) return { response: replayLedgerError };

  const buildBatchArgs = extraAuth => ({
    ...(args.startUrl ? { startUrl: args.startUrl } : {}),
    ...(effAttachTab !== undefined ? { attachTab: effAttachTab } : {}),
    ...(effSessionId !== undefined ? { sessionId: effSessionId } : {}),
    ...(effKeepSession !== undefined ? { keepSession: effKeepSession } : {}),
    ...(effSessionTtlMs !== undefined ? { sessionTtlMs: effSessionTtlMs } : {}),
    steps: renderedSteps,
    ...(args.provider ? { provider: args.provider } : {}),
    ...(adv?.lanePreset !== undefined ? { lanePreset: adv.lanePreset } : {}),
    ...(adv?.laneHeaders !== undefined ? { laneHeaders: adv.laneHeaders } : {}),
    ...(adv?.laneUrlPrefixes !== undefined ? { laneUrlPrefixes: adv.laneUrlPrefixes } : {}),
    ...(extraAuth?.operationId || args.operationId || adv?.operation?.id ? { operationId: extraAuth?.operationId || args.operationId || adv.operation.id } : {}),
    ...(extraAuth?.approvalId || args.approvalId ? { approvalId: extraAuth?.approvalId || args.approvalId } : {}),
    ...(extraAuth?.wasDryRun ? { dryRun: false } : (args.dryRun ?? adv?.dryRun) !== undefined ? { dryRun: args.dryRun ?? adv?.dryRun } : {}),
    ...(adv?.humanize !== undefined ? { humanize: adv.humanize } : {}),
    ...(adv?.recordVideo !== undefined ? { recordVideo: adv.recordVideo } : {}),
    ...(adv?.viewport !== undefined ? { viewport: adv.viewport } : {}),
    ...(adv?.colorScheme !== undefined ? { colorScheme: adv.colorScheme } : {}),
    ...(adv?.foreground !== undefined ? { foreground: adv.foreground } : {}),
    ...(adv?.keepOpen !== undefined ? { keepOpen: adv.keepOpen } : {}),
    ...(adv?.timeoutMs ? { timeoutMs: Math.min(120_000, Number(adv.timeoutMs) || 60_000) } : {}),
  });

  const dispatchBatch = extraAuth => invokeDownstream('browser', 'browser_batch', buildBatchArgs(extraAuth), {
    ...ctx,
    traceCtx: { ...(ctx.traceCtx || {}), recipeName: rec.name },
    timeoutMs: adv?.timeoutMs,
  });
  let res;
  try {
    res = await dispatchBatch();
    res = await maybeConfirmViaElicitation(res, auth => dispatchBatch(auth), ctx.hubTrace);
  } catch (err) {
    if (!replayOperationId) throw err;
    const detail = String(err?.message || err);
    markReplayOutcome('unknown', 'unknown');
    return {
      response: errJson(
        'RECONCILIATION_REQUIRED',
        `Write recipe "${rec.name}" dispatch outcome is unknown (${replayOperationId}); reconcile before replaying: ${detail}`,
        {
          recipe: rec.name,
          recipeVersion: rec.version,
          operationId: replayOperationId,
          effect: 'unknown',
          error: { code: 'RECONCILIATION_REQUIRED', message: detail, effect: 'unknown' },
        },
      ),
    };
  }
  const sc = parseStructuredPayload(res);

  if (sc?.status === 'approval_required') {
    markReplayOutcome('not_dispatched', 'not_dispatched');
    return { response: res };
  }

  const isUncertainWrite = Boolean(
    sc?.dispatchUncertain === true
    || sc?.effect === 'unknown'
    || sc?.error?.effect === 'unknown'
    || sc?.batch?.effect === 'unknown'
    || sc?.batch?.dispatchUncertain === true
    || sc?.error?.code === 'RECONCILIATION_REQUIRED'
    || sc?.code === 'RECONCILIATION_REQUIRED',
  );

  if (res?.isError) {
    const errCode = sc?.error?.code || sc?.code || 'RECIPE_BATCH_FAILED';
    const effect = sc?.effect ?? sc?.error?.effect ?? sc?.batch?.effect ?? (isUncertainWrite ? 'unknown' : undefined);
    const knownPreDispatch = NON_FALLBACK_NON_PENALTY_CODES.has(errCode)
      && errCode !== 'BATCH_TIMEOUT_OR_CANCELLED'
      && errCode !== 'TASK_CANCELLED'
      && errCode !== 'RECONCILIATION_REQUIRED';
    const replayEffect = isUncertainWrite
      ? 'unknown'
      : effect === 'applied' || effect === 'not_dispatched'
        ? effect
        : knownPreDispatch
          ? 'not_dispatched'
          : 'unknown';
    markReplayOutcome(replayEffect, replayEffect);
    if (NON_FALLBACK_NON_PENALTY_CODES.has(errCode)) {
      return { response: annotateReplayResponse(res, replayOperationId) };
    }
    const canFallback = fallbackToL2 && !protectedBatch
      && !isUncertainWrite
      && FALLBACK_ELIGIBLE_DRIFT_CODES.has(errCode)
      && effect === 'not_dispatched';
    const updated = kernel.recordRecipeOutcome(rec.name, false);
    await ctx.hubTrace?.record('recipe_fast_path_fallback', {
      recipe: rec.name,
      reason: errCode,
      effect: effect ?? 'unknown',
      uncertainWrite: isUncertainWrite,
      fallbackAllowed: canFallback,
      disabled: Boolean(updated?.disabled),
    }).catch(() => {});
    if (!canFallback) {
      return { response: annotateReplayResponse(res, replayOperationId) };
    }
    markReplayOutcome('dispatching', 'unknown');
    return {
      fallback: {
        recipe: rec.name,
        recipeVersion: rec.version,
        reason: errCode,
        effect: 'not_dispatched',
        failedStep: sc?.failedStep,
        disabled: Boolean(updated?.disabled),
        ...(replayOperationId ? { operationId: replayOperationId } : {}),
      },
    };
  }

  if (Array.isArray(rec.assertions) && rec.assertions.length > 0) {
    const effectiveAssertions = strippedLeadingGoto
      ? remapAssertionsForStrippedLeadingGoto(rec.assertions)
      : rec.assertions;
    const check = evaluateRecipeAssertions(effectiveAssertions, {
      url: sc?.finalUrl || sc?.url || args.startUrl,
      steps: sc?.steps || sc?.receipts || [],
      receipts: sc?.receipts || sc?.steps || [],
      completedSteps: sc?.completedSteps ?? (sc?.steps?.length ?? sc?.receipts?.length ?? renderedSteps.length),
    });
    await ctx.hubTrace?.record('recipe_assertion', { recipe: rec.name, ok: check.ok, failedCount: check.failed?.length ?? 0 }).catch(() => {});
    if (!check.ok) {
      const updated = kernel.recordRecipeOutcome(rec.name, false);
      const assertionEffect = sc?.effect ?? (readOnlyRecipe ? 'not_dispatched' : 'applied');
      const replayAssertionEffect = normalizeReplayEffect(isUncertainWrite ? 'unknown' : assertionEffect);
      markReplayOutcome(replayAssertionEffect, replayAssertionEffect);
      const canFallback = fallbackToL2 && !protectedBatch && !isUncertainWrite && assertionEffect === 'not_dispatched';
      await ctx.hubTrace?.record('recipe_fast_path_fallback', {
        recipe: rec.name,
        reason: 'RECIPE_ASSERTION_FAILED',
        effect: assertionEffect,
        uncertainWrite: isUncertainWrite,
        fallbackAllowed: canFallback,
        disabled: Boolean(updated?.disabled),
      }).catch(() => {});
      if (!canFallback) {
        return {
          response: errJson('RECIPE_ASSERTION_FAILED', `Browser recipe "${rec.name}" failed post-execution assertions.`, {
            recipe: rec.name,
            recipeVersion: rec.version,
            effect: assertionEffect,
            ...(replayOperationId ? { operationId: replayOperationId } : {}),
            failedAssertions: check.failed,
            disabled: Boolean(updated?.disabled),
            result: sc,
          }),
        };
      }
      markReplayOutcome('dispatching', 'unknown');
      return {
        fallback: {
          recipe: rec.name,
          recipeVersion: rec.version,
          reason: 'RECIPE_ASSERTION_FAILED',
          effect: 'not_dispatched',
          failedAssertions: check.failed,
          disabled: Boolean(updated?.disabled),
          ...(replayOperationId ? { operationId: replayOperationId } : {}),
        },
      };
    }
  }

  markReplayOutcome('applied', 'applied');
  const updated = kernel.recordRecipeOutcome(rec.name, true);
  await ctx.hubTrace?.record('recipe_fast_path_hit', {
    recipe: rec.name,
    steps: renderedSteps.length,
    healthScore: updated?.healthScore,
  }).catch(() => {});

  const payload = {
    ...(sc && typeof sc === 'object' ? sc : {}),
    ok: true,
    completed: true,
    executionPath: 'recipe_fast_path',
    recipe: rec.name,
    recipeVersion: rec.version,
    ...(replayOperationId ? { operationId: replayOperationId, effect: 'applied' } : {}),
    healthScore: updated?.healthScore,
    sources: Array.isArray(sc?.sources) && sc.sources.length > 0 ? sc.sources : [sc?.finalUrl || args.startUrl],
  };
  return { response: okJson(payload) };
}

export async function handleHubResumeTool({ args, kernel, env, okJson, errJson }) {
  const { op, operationId, approvalId, decision, confirmedEffect } = args;
  if (op === 'status') {
    if (approvalId && !operationId) {
      const apr = kernel.getApproval(approvalId);
      return apr ? okJson({ ok: true, approval: apr }) : errJson('APPROVAL_NOT_FOUND', `Approval ${approvalId} not found.`);
    }
    if (!operationId && args.traceId !== undefined) {
      const { traceId } = args;
      if (typeof traceId !== 'string' || !VALID_TRACE_ID.test(traceId)) return errJson('INVALID_TRACE_ID', 'Invalid traceId.');
      const matches = kernel.operationsForTrace(traceId);
      if (traceId.startsWith('hub_')) {
        for (const childId of await findChildTraceIds(env, traceId)) {
          matches.push(...kernel.operationsForTrace(childId));
          if (matches.length > 1) break;
        }
      }
      if (matches.length > 1) return errJson('AMBIGUOUS_OPERATION', 'Multiple operations matched. Supply the operationId.');
      return matches.length ? okJson({ ok: true, operation: matches[0] })
        : errJson('OPERATION_NOT_FOUND', 'No matching ledger entry found. Verify the target before retrying.');
    }
    if (!operationId) return errJson('MISSING_OPERATION_ID', 'operationId, traceId or approvalId is required for status.');
    const record = kernel.getOperation(operationId);
    return record ? okJson({ ok: true, operation: record }) : errJson('OPERATION_NOT_FOUND', `Operation ${operationId} not found.`);
  }
  if (op === 'reconcile_confirm') {
    if (!operationId || !confirmedEffect) return errJson('INVALID_ARGS', 'operationId and confirmedEffect are required.');
    if (confirmedEffect !== 'applied' && confirmedEffect !== 'not_dispatched') {
      return errJson('INVALID_ARGS', `Invalid confirmedEffect "${confirmedEffect}". Must be "applied" or "not_dispatched".`);
    }
    if (kernel.getApprovalPolicyMode(env) === 'strict') {
      return errJson(
        'HUMAN_CHANNEL_REQUIRED',
        `Reconciling operation "${operationId}" in strict approval policy mode requires human CLI confirmation ("aap recipe reconcile ${operationId} --effect ${confirmedEffect}") rather than agent self-confirmation.`,
        { operationId, confirmedEffect },
      );
    }
    try {
      const updated = kernel.transitionOperation(operationId, { state: confirmedEffect, effect: confirmedEffect });
      return okJson({ ok: true, operation: updated });
    } catch (err) {
      if (err?.code === 'OPERATION_NOT_FOUND') {
        return errJson('OPERATION_NOT_FOUND', `Operation ${operationId} not found.`, { operationId });
      }
      throw err;
    }
  }
  if (!approvalId || !decision) return errJson('INVALID_ARGS', 'approvalId and decision are required for decide.');
  const res = kernel.decideApproval(approvalId, decision, { actor: 'agent', env });
  return res.ok ? okJson(res) : errJson(res.code, res.message || `Failed to decide approval ${approvalId}.`, res);
}
