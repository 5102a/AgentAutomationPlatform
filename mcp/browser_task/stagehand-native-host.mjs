import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { maxLaneHeadersBytes, maxLaneUrlPrefixesBytes, normalizeLaneHeaders, normalizeLaneUrlPrefixes } from './lane-headers.mjs';
import { classifyHeaderName, readProviderHeaderStore, writeProviderHeaderStore } from '../shared/header-profiles.mjs';
import {
  createMockRouteEvaluator,
  hasAdvancedMockRoutes,
  maxMockRoutesBytes,
  normalizeMockRoutes,
  stripMockRoutesForExtension,
} from './mock-routes.mjs';
import {
  NATIVE_WINDOW_INSTANCE, clearNativeWindowEndpoint, describeNativeProviders, detectNativeProfiles, listUnregisteredChromeProfiles, nativeFiles,
  pairCurrentNativeWindow, publishNativeWindowEndpoint, readChromeProfileNames, readState,
  revokeNativeWindowPairing, writeState,
} from './stagehand-native-state.mjs';
import { planTabRecovery, recreatedTabError, runTabRecovery } from './stagehand-native-recovery.mjs';
import { createHeavyCommandGate, resolveHeavyConcurrency } from './stagehand-heavy-gate.mjs';
import { deliverDownloadedFile } from './stagehand-download-delivery.mjs';
import { classifyNetworkSideEffect } from './web-dry-run.mjs';
import { createExtensionModuleHost } from './stagehand-extension-modules.mjs';
import { normalizeAttachTab } from './attach-tab.mjs';

function stripUrlQueryForDiagnostics(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    return `${parsed.origin}${parsed.pathname}`.slice(0, 500);
  } catch {
    return String(rawUrl).split(/[?#]/, 1)[0].slice(0, 500);
  }
}

function pruneInFlightNetworkRequests(map, now = Date.now()) {
  if (!map || map.size === 0) return;
  for (const [reqId, startedAt] of map.entries()) {
    if (now - startedAt > 15_000) map.delete(reqId);
  }
}

function pruneRequestTimings(map, now = Date.now(), ttlMs = 30_000) {
  if (!map || map.size === 0) return;
  for (const [reqId, entry] of map.entries()) {
    if (!entry || now - entry.startedAt > ttlMs) map.delete(reqId);
  }
}

const NATIVE_HOST_PROTOCOL_VERSION = 1;
const [, , configFile, requestedProvider] = process.argv;
const config = await readState(configFile);
const configuredProviders = config?.browserProviders ?? [];
const allEnabled = configuredProviders.filter(item => item.enabled !== false);
const singleMode = Boolean(requestedProvider && requestedProvider !== '*');
const providers = singleMode
  ? allEnabled.filter(item => item.name === requestedProvider)
  : allEnabled.filter(item => item.transport === 'stagehand-native');
const currentWindowMode = requestedProvider === '*' && !process.env.AAP_STAGEHAND_HEADLESS_PROVIDER?.trim();
if (providers.length === 0 && !currentWindowMode) throw new Error('Stagehand native provider is not configured.');
let provider = singleMode ? providers[0] : null;
let files = provider ? nativeFiles(configFile, provider.name) : null;
const tasks = new Map(), requests = new Map();
const initialHeavyConcurrency = resolveHeavyConcurrency(
  provider?.heavyConcurrency ?? config?.heavyConcurrency ?? process.env.AAP_STAGEHAND_HEAVY_CONCURRENCY,
  2,
);
const heavyGate = createHeavyCommandGate({ maxConcurrent: initialHeavyConcurrency });
const sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
const WS_HEARTBEAT_INTERVAL_MS = (() => {
  const raw = Number(process.env.AAP_STAGEHAND_WS_HEARTBEAT_MS);
  if (Number.isFinite(raw) && raw >= 200) return Math.round(raw);
  return 15_000;
})();
let paired, instance, closing = false, nextId = 0;
let supportsLaneHeaders = false;
let supportsLaneUrlPrefixes = false;
let supportsMockRoutes = false;
let supportsMockRouteHandlers = false;
let supportsHeaderProfiles = false;
let supportsTabReconciler = false;
let supportsAttachExistingTab = false;
let extensionModules;

function listActiveTaskIds() {
  const ids = [];
  for (const t of tasks.values()) {
    if (!t.detached && !t.finish) ids.push(t.id);
  }
  return ids;
}

function pushReconcileTabs({ forceGroupSweep = false } = {}) {
  if (!supportsTabReconciler || !paired || closing) return;
  try {
    send({
      type: 'reconcile_tabs',
      activeTaskIds: listActiveTaskIds(),
      ...(forceGroupSweep ? { forceGroupSweep: true } : {}),
    });
  } catch {}
}

function buildActiveMcpTasksSummary() {
  const list = [];
  for (const t of tasks.values()) {
    if (t.detached || t.finish) continue;
    const headers = t.laneHeaders
      ? Object.entries(t.laneHeaders).map(([name, value]) => ({
          name,
          value: classifyHeaderName(name).sensitive ? '<REDACTED>' : String(value),
        }))
      : [];
    list.push({
      taskId: t.id.slice(0, 8),
      ...(t.lanePreset ? { lanePreset: t.lanePreset } : {}),
      headers,
    });
  }
  return list;
}

function pushMcpActiveHeaders() {
  if (!supportsHeaderProfiles || !paired || !provider) return;
  try {
    send({
      type: 'mcp_active_headers',
      provider: provider.name,
      tasks: buildActiveMcpTasksSummary(),
    });
  } catch {}
}

async function pushHeaderStoreToExtension(explicitStore) {
  if (!supportsHeaderProfiles || !paired || !provider) return null;
  const store = explicitStore ?? await readProviderHeaderStore(configFile, provider.name);
  try {
    send({
      type: 'header_profiles_updated',
      provider: provider.name,
      store,
      activeTasks: buildActiveMcpTasksSummary(),
    });
  } catch {}
  return store;
}

function send(message) {
  const body = Buffer.from(JSON.stringify(message));
  if (body.length > 1024 * 1024) throw new Error('Native message too large.');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([header, body]));
}
function status(message, options = {}) {
  const {
    canApprove = false, canApproveCurrent = false, canUnpair = false,
    candidates, overview, discoveredProfiles, autoApproveProvider,
  } = typeof options === 'boolean'
    ? { canApprove: options }
    : options;
  send({
    type: 'status',
    message,
    canApprove,
    canUnpair,
    ...(canApproveCurrent ? { canApproveCurrent: true } : {}),
    ...(paired ? { activeTaskIds: listActiveTaskIds() } : {}),
    ...(candidates ? { candidates } : {}),
    ...(overview ? { overview } : {}),
    ...(discoveredProfiles ? { discoveredProfiles } : {}),
    ...(autoApproveProvider ? { autoApproveProvider } : {}),
  });
}
async function collectProfileStatus() {
  const profileNames = await readChromeProfileNames();
  const described = await describeNativeProviders(configFile, providers);
  const overview = [];
  for (const item of described) {
    const itemFiles = nativeFiles(configFile, item.name);
    const saved = await readState(itemFiles.pairing);
    const displayName = item.displayName || profileNames[item.profileDirectoryName] || item.profileDirectoryName;
    overview.push({
      name: item.name,
      profile: item.detectedProfile || item.profileDirectoryName,
      displayName,
      paired: Boolean(saved),
      current: Boolean(paired && provider?.name === item.name),
      ...(item.explicitOnly === true ? { instanceBound: true } : {}),
    });
  }
  return { overview, discoveredProfiles: listUnregisteredChromeProfiles([...configuredProviders, ...described], profileNames) };
}
async function sendPairedStatus() {
  const profileStatus = await collectProfileStatus();
  const current = profileStatus.overview.find(item => item.name === provider.name);
  status('已连接 AAP（' + (current?.displayName || provider.name) + '）。后续自动重连。', {
    canUnpair: true,
    ...profileStatus,
  });
}
function canApproveCurrentWindow() {
  return currentWindowMode && !paired && typeof instance === 'string' && NATIVE_WINDOW_INSTANCE.test(instance);
}
async function sendUnpairedStatus() {
  const profileStatus = { ...await collectProfileStatus(), canApproveCurrent: canApproveCurrentWindow() };
  if (profileStatus.overview.length === 0) {
    status('可以直接配对当前 Chrome 窗口。', profileStatus);
    return;
  }
  const unpaired = profileStatus.overview.filter(item => !item.paired && !item.instanceBound);
  if (unpaired.length === 0) {
    status('当前扩展的凭据与已保存记录不匹配。请在正确的 Chrome Profile 选择对应项重新配对。', profileStatus);
    return;
  }
  const candidates = unpaired.map(({ name, profile, displayName }) => ({ name, profile, displayName }));
  if (unpaired.length === 1) {
    const only = candidates[0];
    status('请确认当前 Chrome Profile 是「' + only.displayName + '」，再点「允许」。如需恢复已有配对，请选择对应的 Profile。', {
      canApprove: true,
      candidates,
      ...profileStatus,
    });
    return;
  }
  status('请选择当前 Chrome Profile 名称，然后点击「允许」完成配对：', {
    canApprove: true,
    candidates,
    ...profileStatus,
  });
}
/**
 * 扩展请求的错误必须自带"还能不能重试"的信息。
 *
 * 此前所有超时都抛同一句 "The Stagehand extension did not respond."，上层无法区分
 * "扩展忙不过来，重试一次就好" 和 "这条任务的标签页已经永久失效，重试一万次也没用"。
 * 真实 trace 里同一失败签名连续重试最多到 9 次，合计 321 次可避免的调用。
 */
function extensionError(message, { retryable, code, reason } = {}) {
  const error = new Error(message);
  if (retryable !== undefined) error.retryable = retryable;
  if (code) error.code = code;
  if (reason) error.detachReason = reason;
  return error;
}

/**
 * 超时之后迟到到达的应答。
 *
 * 超时只是"宿主不再等这条请求"，扩展那头并没有停：一条点按命令可能在宿主已经
 * 报错之后才真正落到页面上。如果此时悄悄丢掉应答，调用方就会以为"没生效"而重试，
 * 造成重复提交这类最坏的副作用。因此把迟到应答记下来，由下一次读取时上报。
 */
const lateByTask = new Map();
/**
 * 已超时请求的墓碑：id → { task, op, method }。
 * 应答迟到时必须知道它属于哪条任务，否则无法把"副作用可能已经发生"归到正确的任务上。
 * 墓碑保留 5 分钟足够覆盖最长的迟到应答，且总量有上限，不会无限增长。
 */
const timedOutRequests = new Map();
const TIMED_OUT_TTL_MS = 5 * 60 * 1000;

function rememberLateReply(message) {
  const tomb = timedOutRequests.get(message.id);
  if (!tomb) return;
  timedOutRequests.delete(message.id);
  const list = lateByTask.get(tomb.task) ?? [];
  if (list.length >= 20) list.shift();
  list.push({
    id: message.id,
    op: tomb.op,
    method: tomb.method,
    ok: !message.error,
    ...(message.error && { error: String(message.error).slice(0, 200) }),
  });
  lateByTask.set(tomb.task, list);
}

/** 取走并清空某条任务的迟到应答，供调用方在继续操作前核对副作用。 */
function drainLateReplies(taskId) {
  const list = lateByTask.get(taskId);
  if (!list) return [];
  lateByTask.delete(taskId);
  return list;
}

function pruneTimedOutRequests() {
  const cutoff = Date.now() - TIMED_OUT_TTL_MS;
  for (const [id, tomb] of timedOutRequests) {
    if (tomb.at < cutoff) timedOutRequests.delete(id);
  }
}

/**
 * 每条命令等多久。
 *
 * 这里的预算必须比调用方愿意等的时间更长，否则会出现"调用方还在正常等待，
 * 宿主先一步判死刑"的假超时：命令其实还在扩展里正常推进，只是被我们提前放弃了。
 * 真实压测里 /planning、/screenwriting、/videos 分别耗时 19.5s、15.2s、24.9s，
 * 全部高于 12s，于是每次都被当成"扩展无响应"。
 *
 * 因此：
 * - 导航类命令给 45s：实测 /assets 这类重页面最慢到过 21.3s，28s 仍会误杀；
 *   比调用方统一的 20s 多留足够余量，让调用方自己的超时先到期；
 * - 调用方显式传了 timeoutMs 就再往上抬，永远不窄于调用方愿意等的时长；
 * - 截图单独一档（15s），其余命令维持原来的 12s。
 */
const NAVIGATION_METHODS = new Set([
  'Page.navigate', 'Page.reload', 'Page.navigateToHistoryEntry', 'Page.getNavigationHistory',
]);
function commandTimeout(args) {
  const caller = Number.isFinite(args?.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : 0;
  const method = args?.method;
  if (NAVIGATION_METHODS.has(method)) return Math.max(45_000, caller + 8_000);
  if (method === 'Page.captureScreenshot') return Math.max(15_000, caller + 2_000);
  return Math.max(12_000, caller + 2_000);
}

function extension(op, task, args = {}) {
  return heavyGate.run(op, args, () => {
    const id = ++nextId;
    const timeoutMs = op === 'command' ? commandTimeout(args) : 12_000;
    return new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        requests.delete(id);
        // 留一块墓碑：这条命令在扩展那头可能还在跑，迟到应答必须能被认领。
        if (timedOutRequests.size >= 200) pruneTimedOutRequests();
        timedOutRequests.set(id, { task, op, method: args?.method, at: Date.now() });
        // 超时是"扩展这条请求没回来"：连接可能还在，但该任务是否还活着无法由这里断定，
        // 因此标记为可重试；真正的永久失效由 extension 回传的 'detached' 事件负责标记。
        reject(extensionError('The Stagehand extension did not respond.', {
          retryable: true, code: 'EXTENSION_TIMEOUT',
        }));
      }, timeoutMs);
      deadline.unref();
      requests.set(id, { resolve, reject, deadline });
      try { send({ type: 'request', op, task, id, ...args }); }
      catch (error) { clearTimeout(deadline); requests.delete(id); reject(error); }
    });
  });
}

extensionModules = createExtensionModuleHost({
  root: process.env.AAP_EXTENSION_MODULES_DIR || path.join(path.dirname(configFile), 'extension-modules'),
  call: (op, task, args) => extension(op, task, args),
});
function sendCdp(task, message) {
  if (task.socket?.readyState === 1) task.socket.send(JSON.stringify(message));
}
function sameSecret(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || Buffer.byteLength(left) !== Buffer.byteLength(right)) return false;
  return timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

function disconnectTasks() {
  for (const task of tasks.values()) {
    clearTimeout(task.timer);
    if (task.wsHeartbeat) {
      clearInterval(task.wsHeartbeat);
      task.wsHeartbeat = null;
    }
    if (!task.detached) void extension('close', task.id).catch(() => {});
    task.detached = true;
    task.socket?.terminate();
  }
  tasks.clear();
  pushMcpActiveHeaders();
  pushReconcileTabs();
  // 扩展断开意味着这些任务全部作废：迟到应答与墓碑一并清掉，不留悬空引用。
  lateByTask.clear();
  timedOutRequests.clear();
}

async function handleNative(message) {
  if (message.type === 'hello') {
    if (instance || !/^[0-9a-f-]{36}$/.test(message.instance ?? '')) throw new Error('Invalid extension instance.');
    instance = message.instance;
    supportsLaneHeaders = message.laneHeaders === true;
    supportsLaneUrlPrefixes = supportsLaneHeaders && message.laneUrlPrefixes === true;
    supportsMockRoutes = message.mockRoutes === true;
    supportsMockRouteHandlers = supportsMockRoutes && message.mockRouteHandlers === true;
    supportsHeaderProfiles = message.headerProfiles === true;
    supportsTabReconciler = message.tabReconciler === true;
    supportsAttachExistingTab = message.attachExistingTab === true;
    for (const candidate of providers) {
      const candidateFiles = nativeFiles(configFile, candidate.name);
      const saved = await readState(candidateFiles.pairing);
      if (saved && saved.version === 1 && saved.provider === candidate.name && saved.profile === candidate.profileDirectoryName
          && saved.instance === instance && sameSecret(saved.token, message.token)) {
        provider = candidate;
        files = candidateFiles;
        if (candidate?.heavyConcurrency !== undefined) {
          heavyGate.setMaxConcurrent(candidate.heavyConcurrency);
        }
        await listen(saved);
        return;
      }
    }
    const headlessProvider = process.env.AAP_STAGEHAND_HEADLESS_PROVIDER?.trim();
    if (headlessProvider) {
      const target = providers.find(item => item.name === headlessProvider && item.headless === true && !item.explicitOnly);
      if (target) {
        status('无头模式自动配对中（' + target.name + '）…', {
          canApprove: true,
          autoApproveProvider: target.name,
        });
        return;
      }
    }
    await sendUnpairedStatus();
    return;
  }
  if (message.type === 'status') {
    if (!instance) throw new Error('Extension has not completed hello.');
    if (paired && provider && files) {
      const saved = await readState(files.pairing);
      if (!saved || saved.instance !== instance || !sameSecret(saved.token, paired.token)) {
        // 本窗口的绑定已被其它窗口强制切换或外部取消授权：立即释放本端状态并回到未配对。
        disconnectTasks();
        if (server.listening) {
          server.closeAllConnections();
          await new Promise(resolve => server.close(() => resolve()));
        }
        paired = undefined;
        provider = singleMode ? providers[0] : null;
        files = provider ? nativeFiles(configFile, provider.name) : null;
        await sendUnpairedStatus();
        return;
      }
      await sendPairedStatus();
      return;
    }
    await sendUnpairedStatus();
    return;
  }
  if (message.type === 'unpair') {
    if (!paired || !provider || !files) {
      await sendUnpairedStatus();
      return;
    }
    if (message.instance !== instance || !sameSecret(paired.token, message.token)) {
      throw new Error('Invalid unpair request.');
    }
    if (provider.explicitOnly) await revokeNativeWindowPairing(configFile, paired, server.address()?.port);
    disconnectTasks();
    if (server.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(() => resolve()));
    }
    if (!provider.explicitOnly) {
      await rm(files.pairing, { force: true });
      await rm(files.endpoint, { force: true });
    }
    paired = undefined;
    provider = singleMode ? providers[0] : null;
    files = provider ? nativeFiles(configFile, provider.name) : null;
    await sendUnpairedStatus();
    return;
  }
  if (message.type === 'approve_current') {
    if (!canApproveCurrentWindow() || message.instance !== instance) {
      throw new Error('Invalid current-window pairing approval.');
    }
    const hint = await detectNativeProfiles([message.profileMarker]).then(h => h.get(message.profileMarker)).catch(() => null);
    const registration = await pairCurrentNativeWindow(configFile, instance, message.token, hint);
    if (closing) return;
    const target = registration.provider;
    if (!configuredProviders.some(item => item.name === target.name)) configuredProviders.push(target);
    if (!providers.some(item => item.name === target.name)) providers.push(target);
    provider = target;
    files = registration.files;
    await listen(registration.record);
    return;
  }
  if (message.type === 'switch') {
    if (!instance || message.instance !== instance || !/^[0-9a-f]{64}$/.test(message.token ?? '')) {
      throw new Error('Invalid switch pairing request.');
    }
    const targetName = typeof message.provider === 'string' ? message.provider.trim() : '';
    const target = providers.find(item => item.name === targetName && !item.explicitOnly) ?? null;
    if (!target) throw new Error('Unknown Stagehand provider: ' + targetName);
    if (paired && provider && files && provider.name === target.name) {
      await sendPairedStatus();
      return;
    }
    if (paired && provider?.explicitOnly) {
      await revokeNativeWindowPairing(configFile, paired, server.address()?.port);
    }
    disconnectTasks();
    if (server.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(() => resolve()));
    }
    if (paired && files && !provider?.explicitOnly) {
      await rm(files.pairing, { force: true });
      await rm(files.endpoint, { force: true });
    }
    const targetFiles = nativeFiles(configFile, target.name);
    await rm(targetFiles.endpoint, { force: true });
    const record = { version: 1, provider: target.name, profile: target.profileDirectoryName, instance, token: message.token };
    await writeState(targetFiles.pairing, record, false);
    provider = target;
    files = targetFiles;
    await listen(record);
    return;
  }
  if (message.type === 'approve') {
    if (paired || !instance || message.instance !== instance || !/^[0-9a-f]{64}$/.test(message.token ?? '')) throw new Error('Invalid pairing approval.');
    let target = null;
    if (typeof message.provider === 'string' && message.provider.trim() !== '') {
      target = providers.find(item => item.name === message.provider.trim() && !item.explicitOnly) ?? null;
      if (!target) throw new Error('Unknown Stagehand provider: ' + message.provider);
    } else {
      const unpaired = [];
      for (const candidate of providers) {
        if (!candidate.explicitOnly && !await readState(nativeFiles(configFile, candidate.name).pairing)) unpaired.push(candidate);
      }
      if (unpaired.length !== 1) throw new Error('Please select which Chrome Profile provider to pair.');
      target = unpaired[0];
    }
    const targetFiles = nativeFiles(configFile, target.name);
    if (await readState(targetFiles.pairing)) throw new Error('This provider is already paired.');
    const record = { version: 1, provider: target.name, profile: target.profileDirectoryName, instance, token: message.token };
    await writeState(targetFiles.pairing, record, true);
    provider = target;
    files = targetFiles;
    await listen(record);
    return;
  }
  if (message.type === 'reply') {
    const pending = requests.get(message.id);
    if (!pending) {
      // 宿主已经放弃等待这条请求，但它其实执行完了 —— 记下来供副作用核对。
      rememberLateReply(message);
      return;
    }
    requests.delete(message.id);
    clearTimeout(pending.deadline);
    if (message.error) pending.reject(new Error(message.error));
    else pending.resolve(message.result);
    return;
  }
  if (message.type === 'header_profiles_get') {
    const reqId = message.reqId;
    if (!paired || !provider) {
      send({ type: 'header_profiles_reply', reqId, error: 'Stagehand extension is not paired.' });
      return;
    }
    try {
      const store = await readProviderHeaderStore(configFile, provider.name);
      send({
        type: 'header_profiles_reply',
        reqId,
        provider: provider.name,
        store,
        activeTasks: buildActiveMcpTasksSummary(),
      });
    } catch (error) {
      send({ type: 'header_profiles_reply', reqId, error: String(error?.message || error) });
    }
    return;
  }
  if (message.type === 'header_profiles_save') {
    const reqId = message.reqId;
    if (!paired || !provider) {
      send({ type: 'header_profiles_reply', reqId, error: 'Stagehand extension is not paired.' });
      return;
    }
    try {
      const saved = await writeProviderHeaderStore(configFile, provider.name, message.store);
      send({
        type: 'header_profiles_reply',
        reqId,
        provider: provider.name,
        store: saved,
        activeTasks: buildActiveMcpTasksSummary(),
      });
    } catch (error) {
      send({ type: 'header_profiles_reply', reqId, error: String(error?.message || error) });
    }
    return;
  }
  if (!paired) throw new Error('Stagehand extension is not paired.');
  if (message.type === 'mock_eval') {
    const evalId = message.evalId;
    const targetTask = tasks.get(message.task);
    let decision;
    if (!targetTask?.mockEvaluator) {
      decision = { action: 'fail', failReason: 'Failed', handlerError: 'Mock evaluator unavailable' };
    } else {
      try {
        decision = targetTask.mockEvaluator.evaluate({
          phase: message.phase,
          request: message.request,
          response: message.response ?? null,
        });
      } catch (error) {
        decision = { action: 'fail', failReason: 'Failed', handlerError: String(error?.message || error).slice(0, 500) };
      }
    }
    if (decision?.handlerError && targetTask?.diagnostics?.capturedRequests) {
      pushBounded(targetTask.diagnostics.capturedRequests, {
        url: String(message.request?.url || '').slice(0, 500),
        method: String(message.request?.method || 'GET').toUpperCase(),
        phase: message.phase === 'response' ? 'response' : 'request',
        action: 'handlerError',
        ...(decision.matchedPattern ? { matchedPattern: decision.matchedPattern } : {}),
        error: decision.handlerError,
        timestamp: Date.now(),
      });
    }
    try {
      send({ type: 'mock_eval_reply', evalId, decision });
    } catch (error) {
      try {
        send({
          type: 'mock_eval_reply',
          evalId,
          decision: { action: 'fail', failReason: 'Failed', handlerError: 'Mock reply delivery failed' },
          error: String(error?.message || error).slice(0, 200),
        });
      } catch {}
    }
    return;
  }
  const task = tasks.get(message.task);
  if (!task) return;
  if (message.type === 'event') {
    void extensionModules.emit(task.id, message.method, message.params).catch(() => {});
    if (message.method === 'AAP.screencastFrame') {
      const rec = task.recording;
      if (rec && rec.active && typeof message.params?.data === 'string') {
        const now = Date.now();
        if (now - rec.startedAt >= rec.maxDurationMs) {
          rec.active = false;
          rec.truncatedByLimit = true;
          clearTimeout(rec.timer);
          void extension('stop_recording', task.id).catch(() => {});
        } else if (rec.frames.length < 3600) {
          const seq = ++rec.seq;
          const file = path.join(rec.framesDir, `frame-${String(seq).padStart(5, '0')}.jpg`);
          const timestampMs = Math.max((rec.lastTimestampMs ?? 0) + 1, now);
          rec.lastTimestampMs = timestampMs;
          const entry = { file, timestampMs };
          rec.frames.push(entry);
          const buf = Buffer.from(message.params.data, 'base64');
          rec.writeChain = rec.writeChain.then(() => writeFile(file, buf)).catch(() => {});
        }
      }
      return;
    }
    recordDiagnosticEvent(task, message.method, message.params);
    // 记住最后已知地址：标签被摘除后要靠它把新标签导航回同一张页面。
    if (message.method === 'Page.frameNavigated' && !message.params?.frame?.parentId && typeof message.params?.frame?.url === 'string'
        && /^https?:/i.test(message.params.frame.url)) {
      task.lastUrl = message.params.frame.url;
    }
    sendCdp(task, { method: message.method, params: message.params, sessionId: message.sessionId || task.session });
  } else if (message.type === 'detached') {
    task.detached = true;
    task.detachReason = typeof message.reason === 'string' ? message.reason : 'unknown';
    task.cleanupUnverified = message.cleanupUnverified === true;
    // 若仍满足原地自愈条件，不提前向 Stagehand WebSocket 发 Target.detachedFromTarget 避免其永久删除 session；
    // 仅当任务正在收尾或已达最大自愈次数时才立即通知对端摘除。
    if (!planTabRecovery(task) && !task.notifiedDetached) {
      task.notifiedDetached = true;
      sendCdp(task, { method: 'Target.detachedFromTarget', params: { targetId: task.target?.targetId, sessionId: task.session } });
    }
  }
}

function pushBounded(list, item, max = 50) {
  if (list.length < max) list.push(item);
}

function pushRing(list, item, max = 50) {
  list.push(item);
  while (list.length > max) list.shift();
}

function recordFailedRequest(diag, entry) {
  const eventSeq = (diag.eventSeq = (diag.eventSeq || 0) + 1);
  const stamped = { ...entry, eventSeq };
  pushBounded(diag.failedRequests, stamped);
  diag.recentFailedRequests ??= [];
  pushRing(diag.recentFailedRequests, stamped, 50);
  diag.failedRequestTotal = (diag.failedRequestTotal || 0) + 1;
}

function recordDiagnosticEvent(task, method, params) {
  if (!task.diagnostics || !params) return;
  const diag = task.diagnostics;
  if (method === 'Runtime.consoleAPICalled') {
    if (params.type === 'error' || params.type === 'assert') {
      const text = (params.args || []).map(a => a.value ?? a.description ?? a.type ?? '').join(' ').trim().slice(0, 500);
      pushBounded(diag.consoleErrors, { type: params.type, text, timestamp: Date.now() });
    }
  } else if (method === 'Runtime.exceptionThrown') {
    const details = params.exceptionDetails || {};
    const text = details.exception?.description || details.text || 'Uncaught exception';
    pushBounded(diag.pageErrors, {
      text: String(text).slice(0, 500),
      url: details.url || undefined,
      lineNumber: details.lineNumber,
      timestamp: Date.now(),
    });
  } else if (method === 'Network.requestWillBeSent') {
    const req = params.request || {};
    const resType = String(params.type || '');
    const now = Date.now();
    const reqMethod = String(req.method || 'GET').toUpperCase();
    const cleanUrl = stripUrlQueryForDiagnostics(req.url);
    if (params.requestId && (resType === 'XHR' || resType === 'Fetch')) {
      task.inFlightNetworkRequests ??= new Map();
      pruneInFlightNetworkRequests(task.inFlightNetworkRequests, now);
      if (task.inFlightNetworkRequests.size < 200) {
        task.inFlightNetworkRequests.set(params.requestId, now);
      }
      task.lastNetworkActivityAt = now;
      if (cleanUrl && /^https?:/i.test(cleanUrl)) {
        task.networkStats ??= { totalTrackedRequests: 0, endpointCounts: new Map(), requestTimings: new Map() };
        task.networkStats.totalTrackedRequests += 1;
        const epKey = `${reqMethod} ${cleanUrl}`;
        const existingEp = task.networkStats.endpointCounts.get(epKey);
        if (existingEp) {
          existingEp.count += 1;
          existingEp.lastAt = now;
        } else if (task.networkStats.endpointCounts.size < 200) {
          task.networkStats.endpointCounts.set(epKey, {
            method: reqMethod,
            url: cleanUrl,
            count: 1,
            firstAt: now,
            lastAt: now,
          });
        }
        pruneRequestTimings(task.networkStats.requestTimings, now);
        if (task.networkStats.requestTimings.size >= 200) {
          const oldestKey = task.networkStats.requestTimings.keys().next().value;
          if (oldestKey !== undefined) task.networkStats.requestTimings.delete(oldestKey);
        }
        task.networkStats.requestTimings.set(params.requestId, { method: reqMethod, url: cleanUrl, startedAt: now });
      }
    }
    const classified = classifyNetworkSideEffect({
      method: req.method,
      url: req.url,
      postData: req.postData,
      headers: req.headers,
      resourceType: resType,
      allowReadOnlyQueries: true,
    });
    if (classified.mutating) {
      diag.mutatingRequests ??= [];
      pushBounded(diag.mutatingRequests, {
        method: String(req.method || 'POST').toUpperCase(),
        url: cleanUrl,
        classification: classified.classification,
        ...(classified.operationName ? { operationName: classified.operationName } : {}),
        timestamp: now,
      });
    }
  } else if (method === 'Network.loadingFinished') {
    const now = Date.now();
    if (params.requestId && task.inFlightNetworkRequests?.delete(params.requestId)) {
      task.lastNetworkActivityAt = now;
    }
    const timing = params.requestId ? task.networkStats?.requestTimings?.get(params.requestId) : null;
    if (timing) {
      task.networkStats.requestTimings.delete(params.requestId);
      const durationMs = Math.max(0, now - timing.startedAt);
      if (durationMs >= 1000) {
        diag.slowRequests ??= [];
        pushBounded(diag.slowRequests, {
          method: timing.method,
          url: timing.url,
          durationMs,
          timestamp: now,
        }, 20);
      }
    }
  } else if (method === 'Network.responseReceived') {
    const status = params.response?.status;
    if (typeof status === 'number' && status >= 400) {
      recordFailedRequest(diag, {
        url: String(params.response?.url || '').slice(0, 500),
        status,
        statusText: params.response?.statusText || '',
        type: params.type || undefined,
        timestamp: Date.now(),
      });
    }
  } else if (method === 'Network.loadingFailed') {
    const now = Date.now();
    if (params.requestId && task.inFlightNetworkRequests?.delete(params.requestId)) {
      task.lastNetworkActivityAt = now;
    }
    if (params.requestId) task.networkStats?.requestTimings?.delete(params.requestId);
    if (!params.canceled) {
      recordFailedRequest(diag, {
        requestId: params.requestId,
        errorText: params.errorText || 'Loading failed',
        type: params.type || undefined,
        timestamp: Date.now(),
      });
    }
  } else if (method === 'Network.webSocketFrameSent' || method === 'Network.webSocketFrameReceived') {
    diag.webSocketFrames ??= [];
    pushBounded(diag.webSocketFrames, {
      direction: method === 'Network.webSocketFrameSent' ? 'sent' : 'received',
      requestId: params.requestId,
      opcode: params.response?.opcode,
      payloadData: String(params.response?.payloadData || '').slice(0, 500),
      timestamp: Date.now(),
    });
  } else if (method === 'AAP.dialogOpening') {
    const eventSeq = (diag.eventSeq = (diag.eventSeq || 0) + 1);
    diag.dialogState = { status: 'opening', ...params, eventSeq, timestamp: Date.now() };
  } else if (method === 'AAP.dialogHandled') {
    const eventSeq = (diag.eventSeq = (diag.eventSeq || 0) + 1);
    const timestamp = Date.now();
    diag.dialogState = { status: 'handled', ...params, eventSeq, timestamp };
    pushBounded(diag.dialogs, { ...params, eventSeq, timestamp });
  } else if (method === 'AAP.dialogFailed') {
    const eventSeq = (diag.eventSeq = (diag.eventSeq || 0) + 1);
    const timestamp = Date.now();
    diag.dialogState = { status: 'failed', ...params, eventSeq, timestamp };
    pushBounded(diag.dialogs, { ...params, failed: true, eventSeq, timestamp });
  } else if (method === 'AAP.childTabOpened') {
    task.unmonitoredChildTabs ??= new Set();
    if (params.monitored !== true && params.tabId !== undefined) {
      task.unmonitoredChildTabs.add(params.tabId);
    }
  } else if (method === 'AAP.childTabClosed') {
    if (params.tabId !== undefined) task.unmonitoredChildTabs?.delete(params.tabId);
  } else if (method === 'AAP.mockRequestCaptured') {
    pushBounded(diag.capturedRequests, { ...params, timestamp: Date.now() });
  } else if (method === 'Page.downloadWillBegin') {
    pushBounded(diag.downloads, {
      guid: params.guid,
      url: String(params.url || '').slice(0, 500),
      suggestedFilename: params.suggestedFilename || '',
      state: 'inProgress',
      timestamp: Date.now(),
    });
  } else if (method === 'Page.downloadProgress') {
    const existing = diag.downloads.find(d => d.guid === params.guid);
    if (existing) {
      existing.state = params.state || existing.state;
      existing.receivedBytes = params.receivedBytes;
      existing.totalBytes = params.totalBytes;
    }
  } else if (method === 'AAP.downloadCompleted') {
    const existing = (params.guid && diag.downloads.find(d => d.guid === params.guid))
      || diag.downloads.find(d => d.url === params.url && d.suggestedFilename === params.suggestedFilename);
    const entry = existing || {
      guid: params.guid || `chrome-dl-${params.downloadId ?? Date.now()}`,
      url: String(params.url || '').slice(0, 500),
      suggestedFilename: params.suggestedFilename || '',
      state: 'completed',
      timestamp: Date.now(),
    };
    if (!existing) pushBounded(diag.downloads, entry);
    entry.state = 'completed';
    if (typeof params.fileSize === 'number' && params.fileSize >= 0) {
      entry.receivedBytes = params.fileSize;
      entry.totalBytes = params.fileSize;
    }
    if (task.downloadDir && typeof params.filename === 'string' && path.isAbsolute(params.filename)) {
      void deliverDownloadedFile(params.filename, task.downloadDir, entry.suggestedFilename || params.suggestedFilename)
        .then(receipt => {
          entry.savedPath = receipt.path;
          entry.receivedBytes = receipt.bytes;
          entry.totalBytes = receipt.bytes;
          entry.suggestedFilename = path.basename(receipt.path);
          entry.deliveredToDownloadDir = true;
        })
        .catch(error => {
          entry.deliveryError = String(error?.message || error).slice(0, 200);
        });
    }
  }
}

async function closeTask(task, keepOpen) {
  return task.finish ??= (async () => {
    const effectiveKeepOpen = task.userOwned ? true : keepOpen;
    if (!task.userOwned && task.lane && !task.target) keepOpen = false;
    clearTimeout(task.timer);
    if (task.wsHeartbeat) {
      clearInterval(task.wsHeartbeat);
      task.wsHeartbeat = null;
    }
    if (task.recording?.active) {
      task.recording.active = false;
      clearTimeout(task.recording.timer);
      if (!task.detached) void extension('stop_recording', task.id).catch(() => {});
    }
    try {
      if (!task.detached) await extension('close', task.id, { keepOpen: effectiveKeepOpen });
      if (task.userOwned) {
        return { status: task.cleanupUnverified ? 'unverified' : 'detached' };
      }
      return { status: task.cleanupUnverified ? 'unverified' : keepOpen && !task.detached ? 'kept' : 'closed' };
    } catch {
      task.cleanupUnverified = true;
      return { status: 'unverified' };
    } finally {
      tasks.delete(task.id);
      pushMcpActiveHeaders();
      if (task.cleanupUnverified && !effectiveKeepOpen) {
        pushReconcileTabs();
      }
      // 任务结束就没人会再来核对它的迟到应答了，必须就地清掉，否则长跑进程会一直攒。
      lateByTask.delete(task.id);
      for (const [id, tomb] of timedOutRequests) {
        if (tomb.task === task.id) timedOutRequests.delete(id);
      }
      if (task.socket) setTimeout(() => task.socket.terminate(), 3000).unref();
    }
  })();
}

async function cdp(task, { method, params, sessionId }) {
  if ((method === 'Page.bringToFront' && !task.foreground) || method === 'Target.activateTarget' || !sessionId && method === 'Browser.close') return {};
  // 任务标签被浏览器摘除后，这一条 CDP 连接就永久废了；但如果宿主仍在这里，
  // 说明扩展还活着，只是那张标签没了。此时唯一正确的做法是原地换一张新标签、
  // 导航回最后已知地址，让调用方同一条连接继续跑，而不是把任务判死。
  if (task.detached || task.finish) {
    const healed = await recoverTaskTab(task);
    if (healed) throw recreatedTabError('The task tab was recreated after it was detached; the previous page document is gone.');
    if (!task.notifiedDetached) {
      task.notifiedDetached = true;
      sendCdp(task, { method: 'Target.detachedFromTarget', params: { targetId: task.target?.targetId, sessionId: task.session } });
    }
    throw extensionError('The task tab is no longer connected.' + (task.detachReason ? ` (${task.detachReason})` : ''), {
      retryable: false, code: 'TASK_TAB_DETACHED', reason: task.detachReason,
    });
  }
  if (sessionId) {
    const res = await extension('command', task.id, { method, params, sessionId: sessionId === task.session ? undefined : sessionId });
    if (sessionId === task.session) {
      if (method === 'Network.enable') task.networkEnabled = true;
      else if (method === 'Network.disable' && !task.lane) task.networkEnabled = false;
    }
    return res;
  }
  switch (method) {
    case 'Browser.getVersion': return { protocolVersion: '1.3', product: 'Chrome/AAP-Stagehand' };
    case 'Target.setDiscoverTargets': return {};
    case 'Target.getTargets': return { targetInfos: [task.target] };
    case 'Target.getTargetInfo': return { targetInfo: task.target };
    case 'Target.setAutoAttach':
      if (params?.autoAttach && !task.attached) {
        task.attached = true;
        sendCdp(task, { method: 'Target.attachedToTarget', params: {
          targetInfo: task.target, sessionId: task.session, waitingForDebugger: false,
        } });
      }
      return {};
    case 'Target.attachToTarget':
      if (params?.targetId === task.target.targetId) return { sessionId: task.session };
      break;
    case 'Target.closeTarget':
      if (params?.targetId === task.target.targetId) {
        await extension('close', task.id);
        task.detached = true;
        return { success: true };
      }
      break;
  }
  throw new Error('Command unavailable at browser scope: ' + method);
}

/**
 * 原地重建已被浏览器摘除的任务标签。
 *
 * 真实 trace 里 "The task tab is no longer connected" 有 90% 的致命率：标签一旦被
 * 用户关掉、被 Memory Saver 回收、或被 Chrome 因崩溃/扩展重载而 detach，整条任务
 * 就废了，而调用方往往还要在它上面白试好几次。但绝大多数情况下扩展本身是好的，
 * 只是那张标签没了——重开一张、导航回最后已知地址，任务就能继续。
 *
 * 设计约束：
 * - 只有"标签没了"能重建。进程结束、用户主动取消、任务已收尾都不重建。
 * - 每条任务最多重建 3 次，避免与用户关标签的手速打成死循环。
 * - 重建后必须让调用方重新拿快照：旧快照 ID 属于旧文档，继续用会命中
 *   TARGET_IDENTITY_CHANGED。因此重建后的第一条命令直接返回可读错误而不是静默继续。
 * - 只重放导航，不重放业务动作——重放点击可能产生重复副作用，那比失败更糟。
 */
async function recoverTaskTab(task) {
  return runTabRecovery(task, {
    openTab: async () => {
      const opened = await extension('open', task.id, {
        background: !task.foreground,
        foreground: Boolean(task.foreground),
        ...(task.dialogPolicy && { dialogPolicy: task.dialogPolicy }),
        ...(task.downloadDir && { downloadDir: task.downloadDir }),
        ...(task.laneHeaders && { laneHeaders: task.laneHeaders }),
        ...(task.laneUrlPrefixes && { laneUrlPrefixes: task.laneUrlPrefixes }),
        ...(task.extensionMockRoutes && { mockRoutes: task.extensionMockRoutes }),
      });
      task.networkEnabled = opened?.networkObserved === true;
      task.unmonitoredChildTabs?.clear();
      return opened;
    },
    navigate: url => extension('command', task.id, { method: 'Page.navigate', params: { url } }).catch(() => {}),
    onState: async target => {
      task.target = target;
      task.detached = false;
      task.notifiedDetached = false;
      task.detachReason = undefined;
      task.cleanupUnverified = false;
      await extension('command', task.id, { method: 'Runtime.disable' }).catch(() => {});
      await extension('command', task.id, { method: 'Runtime.enable' }).catch(() => {});
      if (!task.timer) {
        task.timer = setTimeout(() => void closeTask(task, false), 20000);
        task.timer.unref();
      }
    },
  });
}

const localRequest = req => !req.headers.origin && req.headers.host === '127.0.0.1:' + server.address()?.port;
function reply(res, code, object) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(object));
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  const contentLength = Number(req.headers['content-length'] ?? 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error('Request payload exceeds maximum allowed size.');
  }
  const parts = [];
  let total = 0;
  for await (const part of req) {
    total += part.length;
    if (total > maxBytes) throw new Error('Request payload exceeds maximum allowed size.');
    parts.push(part);
  }
  const raw = Buffer.concat(parts).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new Error('Invalid JSON request payload.');
  }
}

async function taskOptions(req) {
  if (req.headers['transfer-encoding']) throw new Error('A fixed-length task payload is required.');
  const size = Number(req.headers['content-length'] ?? 0);
  if (size === 0) return {};
  const maxPayload = maxLaneHeadersBytes + maxLaneUrlPrefixesBytes + maxMockRoutesBytes + 256;
  if (req.headers['content-type'] !== 'application/json'
      || !Number.isSafeInteger(size) || size > maxPayload) {
    throw new Error('Unsupported or oversized task payload.');
  }
  try {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    const allowedKeys = new Set(['laneHeaders', 'laneUrlPrefixes', 'lanePreset', 'mockRoutes', 'foreground', 'dialogPolicy', 'downloadDir', 'attachTab']);
    if (Object.keys(body).some(k => !allowedKeys.has(k))) throw new Error();
    let laneHeaders;
    let laneUrlPrefixes;
    let lanePreset;
    let mockRoutes;
    let foreground = false;
    let dialogPolicy;
    let downloadDir;
    let attachTab;
    if (body.laneHeaders !== undefined) {
      if (!supportsLaneHeaders) throw new Error('Lane headers unsupported by extension.');
      laneHeaders = normalizeLaneHeaders(body.laneHeaders);
    }
    if (body.lanePreset !== undefined) {
      if (typeof body.lanePreset !== 'string' || !body.lanePreset.trim() || body.lanePreset.length > 120) {
        throw new Error('lanePreset must be a non-empty string.');
      }
      lanePreset = body.lanePreset.trim();
    }
    if (body.laneUrlPrefixes !== undefined) {
      if (!laneHeaders || !supportsLaneUrlPrefixes) throw new Error('Scoped lane headers require a compatible extension.');
      laneUrlPrefixes = normalizeLaneUrlPrefixes(body.laneUrlPrefixes);
    }
    if (body.mockRoutes !== undefined) {
      if (!supportsMockRoutes) throw new Error('Mock routes unsupported by extension.');
      mockRoutes = normalizeMockRoutes(body.mockRoutes);
      if (hasAdvancedMockRoutes(mockRoutes) && !supportsMockRouteHandlers) {
        throw new Error('Programmable mock routes require a reloaded AAP extension.');
      }
    }
    if (body.foreground !== undefined) {
      if (typeof body.foreground !== 'boolean') throw new Error('foreground must be a boolean.');
      foreground = body.foreground;
    }
    if (body.dialogPolicy !== undefined) {
      if (body.dialogPolicy !== 'accept' && body.dialogPolicy !== 'dismiss') throw new Error('dialogPolicy must be accept or dismiss.');
      dialogPolicy = body.dialogPolicy;
    }
    if (body.downloadDir !== undefined) {
      if (typeof body.downloadDir !== 'string' || body.downloadDir.length === 0 || body.downloadDir.length > 512) {
        throw new Error('downloadDir must be a non-empty string.');
      }
      downloadDir = body.downloadDir;
    }
    if (body.attachTab !== undefined) {
      if (!supportsAttachExistingTab) {
        throw new Error('ATTACH_TAB_RUNTIME_UNAVAILABLE: Attaching to an existing tab requires an updated AAP Chrome extension. Reload the extension and retry.');
      }
      attachTab = normalizeAttachTab(body.attachTab) ?? undefined;
    }
    return { laneHeaders, laneUrlPrefixes, lanePreset, mockRoutes, foreground, dialogPolicy, downloadDir, attachTab };
  } catch (err) {
    throw new Error(err?.message || 'Invalid task payload.');
  }
}

const server = createServer(async (req, res) => {
  if (!paired || !localRequest(req) || !sameSecret(req.headers.authorization, 'Bearer ' + paired.token)) {
    reply(res, 404, {});
    return;
  }
  try {
    if (req.method === 'GET' && req.url === '/ready') {
      return reply(res, 200, { instance, provider: provider.name, protocolVersion: NATIVE_HOST_PROTOCOL_VERSION,
        ...(supportsLaneHeaders && { laneHeaders: true }),
        ...(supportsLaneUrlPrefixes && { laneUrlPrefixes: true }),
        ...(supportsMockRoutes && { mockRoutes: true }),
        ...(supportsMockRouteHandlers && { mockRouteHandlers: true }),
        ...(supportsHeaderProfiles && { headerProfiles: true }),
        ...(supportsTabReconciler && { tabReconciler: true }),
        ...(supportsAttachExistingTab && { attachExistingTab: true }),
        extensionModules: true,
        activeTasks: listActiveTaskIds().length,
        heavyGate: heavyGate.stats() });
    }
    if (req.method === 'GET' && req.url === '/tabs') {
      if (!supportsAttachExistingTab) {
        return reply(res, 501, {
          error: 'ATTACH_TAB_RUNTIME_UNAVAILABLE: Listing or attaching existing browser tabs requires an updated AAP Chrome extension. Reload the extension and retry.',
          code: 'ATTACH_TAB_RUNTIME_UNAVAILABLE',
        });
      }
      const result = await extension('list_browser_tabs', 'tabs-list');
      return reply(res, 200, { ok: true, provider: provider.name, ...result });
    }
    if (req.method === 'POST' && req.url === '/tabs/sweep') {
      const body = await readJsonBody(req, 4096).catch(() => ({}));
      const forceGroupSweep = body?.forceGroupSweep === true;
      if (!supportsTabReconciler) {
        return reply(res, 200, { ok: true, supported: false, closedTabIds: [], detachedDebuggers: [], removedDnrRules: [] });
      }
      const result = await extension('sweep_tabs', 'tabs-sweep', {
        activeTaskIds: listActiveTaskIds(),
        forceGroupSweep,
      });
      return reply(res, 200, { ok: true, supported: true, ...result });
    }
    if (req.method === 'GET' && req.url === '/header-profiles') {
      const store = await readProviderHeaderStore(configFile, provider.name);
      return reply(res, 200, { ok: true, provider: provider.name, store, activeTasks: buildActiveMcpTasksSummary() });
    }
    if (req.method === 'POST' && req.url === '/header-profiles/sync') {
      const body = await readJsonBody(req, 512 * 1024).catch(() => null);
      let store;
      if (body?.store !== undefined) {
        store = await writeProviderHeaderStore(configFile, provider.name, body.store);
      } else {
        store = await readProviderHeaderStore(configFile, provider.name);
      }
      if (supportsHeaderProfiles) await pushHeaderStoreToExtension(store);
      return reply(res, 200, { ok: true, provider: provider.name, store, pushed: supportsHeaderProfiles });
    }
    if (req.method === 'POST' && req.url === '/reload') {
      if (tasks.size > 0) return reply(res, 409, { error: 'Active browser tasks are running; retry reload later.' });
      const result = await extension('reload', 'extension-reload');
      return reply(res, 200, { ok: true, provider: provider.name, ...result });
    }
    if (req.method === 'GET' && req.url === '/extension-modules') {
      return reply(res, 200, { ok: true, modules: await extensionModules.reload() });
    }
    if (req.method === 'POST' && req.url === '/extension-modules/reload') {
      return reply(res, 200, { ok: true, modules: await extensionModules.reload() });
    }
    const moduleCall = req.url?.match(/^\/extension-modules\/([A-Za-z0-9._-]+)\/([A-Za-z][A-Za-z0-9_]{0,63})$/);
    if (req.method === 'POST' && moduleCall) {
      const input = await readJsonBody(req, 1024 * 1024).catch(() => null);
      const result = await extensionModules.invoke(decodeURIComponent(moduleCall[1]), decodeURIComponent(moduleCall[2]), input);
      return reply(res, 200, { ok: true, result });
    }
    if (req.method === 'POST' && req.url === '/heavy-concurrency') {
      const body = await readJsonBody(req, 4096).catch(() => null);
      const requested = Number.parseInt(String(body?.maxConcurrent ?? ''), 10);
      if (!Number.isInteger(requested) || requested < 1 || requested > 8) {
        return reply(res, 400, { error: 'maxConcurrent must be an integer between 1 and 8.' });
      }
      const applied = heavyGate.setMaxConcurrent(requested);
      return reply(res, 200, { ok: true, provider: provider.name, maxConcurrent: applied, heavyGate: heavyGate.stats() });
    }
    if (req.method === 'POST' && req.url === '/tasks') {
      const binding = paired;
      if (tasks.size >= 100) return reply(res, 429, { error: 'Too many browser tasks.' });
      let laneHeaders;
      let laneUrlPrefixes;
      let lanePreset;
      let mockRoutes;
      let foreground = false;
      let dialogPolicy;
      let downloadDir;
      let attachTab;
      try {
        ({ laneHeaders, laneUrlPrefixes, lanePreset, mockRoutes, foreground = false, dialogPolicy, downloadDir, attachTab } = await taskOptions(req));
      } catch (error) {
        return reply(res, 400, { error: error.message });
      }
      if (res.destroyed) return;
      if (paired !== binding) return reply(res, 404, {});
      if (tasks.size >= 100) return reply(res, 429, { error: 'Too many browser tasks.' });
      const id = randomUUID();
      const mockEvaluator = mockRoutes ? createMockRouteEvaluator(mockRoutes) : undefined;
      const extensionMockRoutes = mockRoutes ? stripMockRoutesForExtension(mockRoutes) : undefined;
      const task = {
        id,
        session: randomUUID(),
        key: randomBytes(32).toString('hex'),
        lane: Boolean(laneHeaders),
        userOwned: Boolean(attachTab),
        ...(lanePreset ? { lanePreset } : {}),
        ...(laneHeaders ? { laneHeaders } : {}),
        ...(laneUrlPrefixes ? { laneUrlPrefixes } : {}),
        ...(extensionMockRoutes ? { extensionMockRoutes } : {}),
        ...(dialogPolicy ? { dialogPolicy } : {}),
        ...(downloadDir ? { downloadDir } : {}),
        foreground,
        networkEnabled: false,
        unmonitoredChildTabs: new Set(),
        ...(mockEvaluator ? { mockEvaluator } : {}),
        inFlightNetworkRequests: new Map(),
        lastNetworkActivityAt: 0,
        networkStats: { totalTrackedRequests: 0, endpointCounts: new Map(), requestTimings: new Map() },
        diagnostics: { consoleErrors: [], pageErrors: [], failedRequests: [], recentFailedRequests: [], failedRequestTotal: 0, eventSeq: 0, dialogState: null, mutatingRequests: [], slowRequests: [], dialogs: [], downloads: [], capturedRequests: [], webSocketFrames: [] },
      };
      tasks.set(id, task);
      res.once('close', () => {
        if (!res.writableFinished) void closeTask(task, false);
      });
      try {
        const { targetInfo, networkObserved, attachedTab } = await extension('open', id, {
          background: !foreground,
          foreground,
          ...(supportsTabReconciler && { activeTaskIds: listActiveTaskIds() }),
          ...(dialogPolicy && { dialogPolicy }),
          ...(downloadDir && { downloadDir }),
          ...(laneHeaders && { laneHeaders }),
          ...(laneUrlPrefixes && { laneUrlPrefixes }),
          ...(extensionMockRoutes && { mockRoutes: extensionMockRoutes }),
          ...(attachTab && { attachTab }),
        });
        if (task.finish || task.detached) throw new Error('The Stagehand task was closed before opening.');
        if (!targetInfo?.targetId || targetInfo.type !== 'page') throw new Error('Stagehand could not allocate a task tab.');
        task.networkEnabled = networkObserved === true;
        const initialUrl = attachTab
          ? (attachedTab?.url || targetInfo.url || 'about:blank')
          : 'about:blank';
        if (attachTab && attachedTab) {
          task.attachedTab = attachedTab;
          task.lastUrl = initialUrl;
        }
        task.target = { ...targetInfo, attached: true, url: initialUrl };
        task.timer = setTimeout(() => void closeTask(task, false), 20000);
        task.timer.unref();
        pushMcpActiveHeaders();
        return reply(res, 201, { id, key: task.key, ...(attachedTab ? { attachedTab } : {}) });
      } catch (error) {
        await closeTask(task, false);
        throw error;
      }
    }
    const diagMatch = req.url?.match(/^\/tasks\/([a-f0-9-]+)\/diagnostics$/);
    if (req.method === 'GET' && diagMatch) {
      const task = tasks.get(diagMatch[1]);
      if (!task) return reply(res, 404, { error: 'Task not found.' });
      const now = Date.now();
      pruneInFlightNetworkRequests(task.inFlightNetworkRequests, now);
      // Frequent probes need counters only. Preserve late command receipts for the full diagnostic read.
      if (req.headers['aap-observation-only'] === '1') {
        const diag = task.diagnostics;
        return reply(res, 200, {
          networkObservation: { inFlightFetchCount: task.inFlightNetworkRequests?.size ?? 0 },
          failedRequestTotal: diag.failedRequestTotal || diag.failedRequests?.length || 0,
          pageErrorCount: diag.pageErrors?.length ?? 0,
          consoleErrorCount: diag.consoleErrors?.length ?? 0,
        });
      }
      const late = drainLateReplies(task.id);
      pruneRequestTimings(task.networkStats?.requestTimings, now);
      const repeatedEndpoints = [...(task.networkStats?.endpointCounts?.values() ?? [])]
        .filter(item => item.count >= 5)
        .sort((a, b) => b.count - a.count)
        .slice(0, 10)
        .map(item => ({
          method: item.method,
          url: item.url,
          count: item.count,
          spanMs: Math.max(0, item.lastAt - item.firstAt),
        }));
      const networkObserved = Boolean(task.networkEnabled)
        && (!task.unmonitoredChildTabs || task.unmonitoredChildTabs.size === 0);
      return reply(res, 200, {
        ...task.diagnostics,
        networkObservation: {
          observed: networkObserved,
          inFlightFetchCount: task.inFlightNetworkRequests?.size ?? 0,
          mutatingRequestCount: Array.isArray(task.diagnostics.mutatingRequests) ? task.diagnostics.mutatingRequests.length : 0,
          lastNetworkActivityAt: task.lastNetworkActivityAt ?? 0,
        },
        performance: {
          totalTrackedRequests: task.networkStats?.totalTrackedRequests ?? 0,
          repeatedEndpoints,
          slowRequests: Array.isArray(task.diagnostics.slowRequests) ? task.diagnostics.slowRequests.slice(-10) : [],
        },
        ...(late.length > 0 && { lateReplies: late }),
      });
    }
    const tabsMatch = req.url?.match(/^\/tasks\/([a-f0-9-]+)\/tabs$/);
    if (req.method === 'GET' && tabsMatch) {
      const task = tasks.get(tabsMatch[1]);
      if (!task) return reply(res, 404, { error: 'Task not found.' });
      const result = await extension('list_tabs', task.id);
      return reply(res, 200, result);
    }
    const switchTabMatch = req.url?.match(/^\/tasks\/([a-f0-9-]+)\/switch-tab$/);
    if (req.method === 'POST' && switchTabMatch) {
      const task = tasks.get(switchTabMatch[1]);
      if (!task) return reply(res, 404, { error: 'Task not found.' });
      const body = await readJsonBody(req);
      const result = await extension('switch_tab', task.id, { tabId: body.tabId });
      if (result?.networkObserved === true && result?.tabId !== undefined) {
        task.unmonitoredChildTabs?.delete(result.tabId);
      } else if (result?.networkObserved === false && result?.tabId !== undefined) {
        task.unmonitoredChildTabs ??= new Set();
        task.unmonitoredChildTabs.add(result.tabId);
      }
      return reply(res, 200, result);
    }
    const openTabMatch = req.url?.match(/^\/tasks\/([a-f0-9-]+)\/open-tab$/);
    if (req.method === 'POST' && openTabMatch) {
      const task = tasks.get(openTabMatch[1]);
      if (!task) return reply(res, 404, { error: 'Task not found.' });
      const body = await readJsonBody(req);
      const result = await extension('open_tab', task.id, { url: body.url });
      if (result?.networkObserved !== true) {
        task.unmonitoredChildTabs ??= new Set();
        task.unmonitoredChildTabs.add(result?.tabId ?? `unmonitored-${Date.now()}-${Math.random()}`);
      }
      return reply(res, 200, result);
    }
    const dialogMatch = req.url?.match(/^\/tasks\/([a-f0-9-]+)\/dialog$/);
    if (req.method === 'POST' && dialogMatch) {
      const task = tasks.get(dialogMatch[1]);
      if (!task) return reply(res, 404, { error: 'Task not found.' });
      const body = await readJsonBody(req);
      const result = await extension('set_dialog_handler', task.id, {
        action: body.action,
        ...(body.promptText !== undefined ? { promptText: body.promptText } : {}),
      });
      return reply(res, 200, result);
    }
    const recStartMatch = req.url?.match(/^\/tasks\/([a-f0-9-]+)\/recording\/start$/);
    if (req.method === 'POST' && recStartMatch) {
      const task = tasks.get(recStartMatch[1]);
      if (!task) return reply(res, 404, { error: 'Task not found.' });
      const body = await readJsonBody(req);
      if (typeof body.framesDir !== 'string' || !path.isAbsolute(body.framesDir)) {
        return reply(res, 400, { error: 'framesDir must be an absolute path.' });
      }
      const maxDurationMs = Math.max(5_000, Math.min(300_000, Number(body.maxDurationMs) || 120_000));
      const scQuality = Number.isFinite(Number(body.quality)) ? Math.max(40, Math.min(100, Math.round(Number(body.quality)))) : undefined;
      const scMaxWidth = Number.isFinite(Number(body.maxWidth)) ? Math.max(320, Math.min(3840, Math.round(Number(body.maxWidth)))) : undefined;
      const scMaxHeight = Number.isFinite(Number(body.maxHeight)) ? Math.max(240, Math.min(2160, Math.round(Number(body.maxHeight)))) : undefined;
      await mkdir(body.framesDir, { recursive: true });
      const rec = {
        active: true,
        framesDir: body.framesDir,
        maxDurationMs,
        startedAt: Date.now(),
        seq: 0,
        frames: [],
        truncatedByLimit: false,
        writeChain: Promise.resolve(),
        timer: null,
      };
      rec.timer = setTimeout(() => {
        if (!rec.active) return;
        rec.active = false;
        rec.truncatedByLimit = true;
        void extension('stop_recording', task.id).catch(() => {});
      }, maxDurationMs);
      rec.timer.unref?.();
      task.recording = rec;
      await extension('start_recording', task.id, {
        ...(scQuality !== undefined ? { quality: scQuality } : {}),
        ...(scMaxWidth !== undefined ? { maxWidth: scMaxWidth } : {}),
        ...(scMaxHeight !== undefined ? { maxHeight: scMaxHeight } : {}),
      });
      return reply(res, 200, { ok: true, maxDurationMs });
    }
    const recStopMatch = req.url?.match(/^\/tasks\/([a-f0-9-]+)\/recording\/stop$/);
    if (req.method === 'POST' && recStopMatch) {
      const task = tasks.get(recStopMatch[1]);
      if (!task) return reply(res, 404, { error: 'Task not found.' });
      const rec = task.recording;
      if (!rec) return reply(res, 200, { frames: [], durationMs: 0, truncatedByLimit: false });
      rec.active = false;
      clearTimeout(rec.timer);
      await extension('stop_recording', task.id).catch(() => {});
      await rec.writeChain.catch(() => {});
      const durationMs = Math.max(0, Date.now() - rec.startedAt);
      task.recording = null;
      return reply(res, 200, { frames: rec.frames, durationMs, truncatedByLimit: rec.truncatedByLimit });
    }
    const finish = req.url?.match(/^\/tasks\/([a-f0-9-]+)\/finish$/);
    if (req.method === 'POST' && finish) {
      const task = tasks.get(finish[1]);
      return reply(res, 200, task ? await closeTask(task, req.headers['aap-keep-open'] === '1') : { status: 'closed' });
    }
    reply(res, 404, {});
  } catch (error) {
    reply(res, 500, { error: String(error.message || error) });
  }
});
server.on('upgrade', (req, socket, head) => {
  const match = req.url?.match(/^\/cdp\/([a-f0-9-]+)\/([a-f0-9]{64})$/);
  const task = match && tasks.get(match[1]);
  if (!localRequest(req) || !task?.target || task.socket || !sameSecret(match[2], task.key)) {
    socket.destroy();
    return;
  }
  sockets.handleUpgrade(req, socket, head, ws => {
    clearTimeout(task.timer);
    task.socket = ws;
    task.wsAlive = true;
    ws.on('pong', () => { task.wsAlive = true; });
    task.wsHeartbeat = setInterval(() => {
      if (task.finish || ws.readyState !== 1) {
        clearInterval(task.wsHeartbeat);
        task.wsHeartbeat = null;
        return;
      }
      if (!task.wsAlive) {
        clearInterval(task.wsHeartbeat);
        task.wsHeartbeat = null;
        try { ws.terminate(); } catch {}
        void closeTask(task, false);
        return;
      }
      task.wsAlive = false;
      try {
        ws.ping();
      } catch {
        clearInterval(task.wsHeartbeat);
        task.wsHeartbeat = null;
        void closeTask(task, false);
      }
    }, WS_HEARTBEAT_INTERVAL_MS);
    task.wsHeartbeat.unref?.();
    ws.on('error', () => {});
    ws.on('close', () => {
      if (task.wsHeartbeat) {
        clearInterval(task.wsHeartbeat);
        task.wsHeartbeat = null;
      }
      void closeTask(task, false);
    });
    ws.on('message', async data => {
      let command;
      try {
        command = JSON.parse(data.toString());
        const result = await cdp(task, command);
        sendCdp(task, { id: command.id, sessionId: command.sessionId, result: result ?? {} });
      } catch (error) {
        if (command?.id !== undefined) sendCdp(task, {
          id: command.id, sessionId: command.sessionId, error: { code: -32000, message: String(error.message || error) },
        });
      }
    });
  });
});

async function listen(record) {
  if (!server.listening) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }
  const { port } = server.address();
  if (provider.explicitOnly) {
    try {
      await publishNativeWindowEndpoint(configFile, record, port);
    } catch (error) {
      // The credential is durable. Reconnect via hello instead of attempting a second enrollment.
      server.closeAllConnections();
      await new Promise(resolve => server.close(() => resolve()));
      process.stdin.destroy();
      await stop();
      throw error;
    }
  } else {
    await writeState(files.endpoint, { instance, port });
  }
  paired = record;
  await sendPairedStatus();
  if (supportsHeaderProfiles) {
    await pushHeaderStoreToExtension().catch(() => {});
  }
  pushReconcileTabs();
}

let pending = Buffer.alloc(0), tail = Promise.resolve();
process.stdin.on('data', chunk => {
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= 4) {
    const size = pending.readUInt32LE(0);
    if (size < 2 || size > 64 * 1024 * 1024) { process.exitCode = 1; process.stdin.destroy(); void stop(); return; }
    if (pending.length < 4 + size) return;
    const body = pending.subarray(4, 4 + size);
    pending = pending.subarray(4 + size);
    tail = tail.then(() => handleNative(JSON.parse(body.toString()))).catch(error => status(String(error.message || error)));
  }
});
async function stop() {
  if (closing) return;
  closing = true;
  for (const request of requests.values()) { clearTimeout(request.deadline); request.reject(new Error('Extension disconnected.')); }
  requests.clear();
  for (const task of tasks.values()) {
    clearTimeout(task.timer);
    if (task.wsHeartbeat) {
      clearInterval(task.wsHeartbeat);
      task.wsHeartbeat = null;
    }
    task.detached = true;
    task.socket?.terminate();
  }
  tasks.clear();
  lateByTask.clear();
  timedOutRequests.clear();
  if (files?.endpoint) {
    try {
      if (provider?.explicitOnly) {
        const port = server.address()?.port;
        if (port) await clearNativeWindowEndpoint(configFile, provider.name, instance, port);
      } else {
        const currentEndpoint = await readState(files.endpoint);
        if (currentEndpoint?.instance === instance) {
          await rm(files.endpoint, { force: true });
        }
      }
    } catch {}
  }
  server.closeAllConnections();
  server.close();
}
process.stdin.once('end', () => void stop());
process.stdin.once('error', () => void stop());
process.stdout.once('error', () => void stop());
