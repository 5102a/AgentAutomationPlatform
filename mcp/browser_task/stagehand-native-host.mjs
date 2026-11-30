import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { maxLaneHeadersBytes, normalizeLaneHeaders } from './lane-headers.mjs';
import { maxMockRoutesBytes, normalizeMockRoutes } from './mock-routes.mjs';
import { nativeFiles, readChromeProfileNames, readState, writeState } from './stagehand-native-state.mjs';

const NATIVE_HOST_PROTOCOL_VERSION = 1;
const [, , configFile, requestedProvider] = process.argv;
const config = await readState(configFile);
const allEnabled = (config?.browserProviders ?? []).filter(item => item.enabled !== false);
const singleMode = Boolean(requestedProvider && requestedProvider !== '*');
const providers = singleMode
  ? allEnabled.filter(item => item.name === requestedProvider)
  : (() => {
      const nativeOnly = allEnabled.filter(item => item.transport === 'stagehand-native');
      return nativeOnly.length > 0 ? nativeOnly : allEnabled;
    })();
if (providers.length === 0) throw new Error('Stagehand native provider is not configured.');
let provider = singleMode ? providers[0] : null;
let files = provider ? nativeFiles(configFile, provider.name) : null;
const tasks = new Map(), requests = new Map();
const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
let paired, instance, closing = false, nextId = 0;
let supportsLaneHeaders = false;
let supportsMockRoutes = false;

function send(message) {
  const body = Buffer.from(JSON.stringify(message));
  if (body.length > 1024 * 1024) throw new Error('Native message too large.');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([header, body]));
}
function status(message, options = {}) {
  const { canApprove = false, canUnpair = false, candidates, overview, autoApproveProvider } = typeof options === 'boolean'
    ? { canApprove: options }
    : options;
  send({
    type: 'status',
    message,
    canApprove,
    canUnpair,
    ...(candidates ? { candidates } : {}),
    ...(overview ? { overview } : {}),
    ...(autoApproveProvider ? { autoApproveProvider } : {}),
  });
}
async function collectOverview() {
  const profileNames = await readChromeProfileNames();
  const list = [];
  for (const item of providers) {
    const itemFiles = nativeFiles(configFile, item.name);
    const saved = await readState(itemFiles.pairing);
    const displayName = item.displayName || profileNames[item.profileDirectoryName] || item.profileDirectoryName;
    list.push({
      name: item.name,
      profile: item.profileDirectoryName,
      displayName,
      paired: Boolean(saved),
      current: Boolean(paired && provider?.name === item.name),
    });
  }
  return list;
}
async function sendUnpairedStatus() {
  const overview = await collectOverview();
  const unpaired = overview.filter(item => !item.paired);
  if (unpaired.length === 0) {
    status('当前扩展的凭据与已保存记录不匹配。请在正确的 Chrome Profile 选择对应项重新配对。', { overview });
    return;
  }
  const candidates = unpaired.map(({ name, profile, displayName }) => ({ name, profile, displayName }));
  if (unpaired.length === 1) {
    const only = candidates[0];
    status('请确认当前 Chrome Profile 是「' + only.displayName + '」，再点「允许」。如需恢复已有配对，请选择对应的 Profile。', {
      canApprove: true,
      candidates,
      overview,
    });
    return;
  }
  status('请选择当前 Chrome Profile 名称，然后点击「允许」完成配对：', {
    canApprove: true,
    candidates,
    overview,
  });
}
function extension(op, task, args = {}) {
  const id = ++nextId;
  const timeoutMs = op === 'command' && args?.method === 'Page.captureScreenshot' ? 15000 : 12000;
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      requests.delete(id);
      reject(new Error('The Stagehand extension did not respond.'));
    }, timeoutMs);
    deadline.unref();
    requests.set(id, { resolve, reject, deadline });
    try { send({ type: 'request', op, task, id, ...args }); }
    catch (error) { clearTimeout(deadline); requests.delete(id); reject(error); }
  });
}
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
    if (task.lane && !task.detached) void extension('close', task.id).catch(() => {});
    task.detached = true;
    task.socket?.terminate();
  }
  tasks.clear();
}

async function handleNative(message) {
  if (message.type === 'hello') {
    if (instance || !/^[0-9a-f-]{36}$/.test(message.instance ?? '')) throw new Error('Invalid extension instance.');
    instance = message.instance;
    supportsLaneHeaders = message.laneHeaders === true;
    supportsMockRoutes = message.mockRoutes === true;
    for (const candidate of providers) {
      const candidateFiles = nativeFiles(configFile, candidate.name);
      const saved = await readState(candidateFiles.pairing);
      if (saved && saved.version === 1 && saved.profile === candidate.profileDirectoryName
          && saved.instance === instance && sameSecret(saved.token, message.token)) {
        provider = candidate;
        files = candidateFiles;
        await listen(saved);
        return;
      }
    }
    const headlessProvider = process.env.AAP_STAGEHAND_HEADLESS_PROVIDER?.trim();
    if (headlessProvider) {
      const target = providers.find(item => item.name === headlessProvider && item.headless === true);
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
      const overview = await collectOverview();
      const current = overview.find(item => item.name === provider.name);
      status('已连接 AAP（' + (current?.displayName || provider.name) + '）。后续自动重连。', {
        canUnpair: true,
        overview,
      });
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
    disconnectTasks();
    if (server.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(() => resolve()));
    }
    await rm(files.pairing, { force: true });
    await rm(files.endpoint, { force: true });
    paired = undefined;
    provider = singleMode ? providers[0] : null;
    files = provider ? nativeFiles(configFile, provider.name) : null;
    await sendUnpairedStatus();
    return;
  }
  if (message.type === 'switch') {
    if (!instance || message.instance !== instance || !/^[0-9a-f]{64}$/.test(message.token ?? '')) {
      throw new Error('Invalid switch pairing request.');
    }
    const targetName = typeof message.provider === 'string' ? message.provider.trim() : '';
    const target = providers.find(item => item.name === targetName) ?? null;
    if (!target) throw new Error('Unknown Stagehand provider: ' + targetName);
    if (paired && provider && files && provider.name === target.name) {
      const overview = await collectOverview();
      const current = overview.find(item => item.name === provider.name);
      status('已连接 AAP（' + (current?.displayName || provider.name) + '）。后续自动重连。', {
        canUnpair: true,
        overview,
      });
      return;
    }
    disconnectTasks();
    if (server.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(() => resolve()));
    }
    if (paired && files) {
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
      target = providers.find(item => item.name === message.provider.trim()) ?? null;
      if (!target) throw new Error('Unknown Stagehand provider: ' + message.provider);
    } else {
      const unpaired = [];
      for (const candidate of providers) {
        if (!await readState(nativeFiles(configFile, candidate.name).pairing)) unpaired.push(candidate);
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
    if (!pending) return;
    requests.delete(message.id);
    clearTimeout(pending.deadline);
    if (message.error) pending.reject(new Error(message.error));
    else pending.resolve(message.result);
    return;
  }
  if (!paired) throw new Error('Stagehand extension is not paired.');
  const task = tasks.get(message.task);
  if (!task) return;
  if (message.type === 'event') {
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
          const timestampMs = now;
          const entry = { file, timestampMs };
          rec.frames.push(entry);
          const buf = Buffer.from(message.params.data, 'base64');
          rec.writeChain = rec.writeChain.then(() => writeFile(file, buf)).catch(() => {});
        }
      }
      return;
    }
    recordDiagnosticEvent(task, message.method, message.params);
    sendCdp(task, { method: message.method, params: message.params, sessionId: message.sessionId || task.session });
  } else if (message.type === 'detached') {
    task.detached = true;
    task.detachReason = typeof message.reason === 'string' ? message.reason : 'unknown';
    task.cleanupUnverified = message.cleanupUnverified === true;
    sendCdp(task, { method: 'Target.detachedFromTarget', params: { targetId: task.target?.targetId, sessionId: task.session } });
  }
}

function pushBounded(list, item, max = 50) {
  if (list.length < max) list.push(item);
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
  } else if (method === 'Network.responseReceived') {
    const status = params.response?.status;
    if (typeof status === 'number' && status >= 400) {
      pushBounded(diag.failedRequests, {
        url: String(params.response?.url || '').slice(0, 500),
        status,
        statusText: params.response?.statusText || '',
        type: params.type || undefined,
        timestamp: Date.now(),
      });
    }
  } else if (method === 'Network.loadingFailed') {
    if (!params.canceled) {
      pushBounded(diag.failedRequests, {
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
  } else if (method === 'AAP.dialogHandled') {
    pushBounded(diag.dialogs, { ...params, timestamp: Date.now() });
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
  }
}

async function closeTask(task, keepOpen) {
  return task.finish ??= (async () => {
    if (task.lane && !task.target) keepOpen = false;
    clearTimeout(task.timer);
    if (task.recording?.active) {
      task.recording.active = false;
      clearTimeout(task.recording.timer);
      if (!task.detached) void extension('stop_recording', task.id).catch(() => {});
    }
    try {
      if (!task.detached) await extension('close', task.id, { keepOpen });
      return { status: task.cleanupUnverified ? 'unverified' : keepOpen && !task.detached ? 'kept' : 'closed' };
    } catch {
      return { status: 'unverified' };
    } finally {
      tasks.delete(task.id);
      if (task.socket) setTimeout(() => task.socket.terminate(), 3000).unref();
    }
  })();
}

async function cdp(task, { method, params, sessionId }) {
  if ((method === 'Page.bringToFront' && !task.foreground) || method === 'Target.activateTarget' || !sessionId && method === 'Browser.close') return {};
  if (task.detached || task.finish) throw new Error('The task tab is no longer connected.' + (task.detachReason ? ` (${task.detachReason})` : ''));
  if (sessionId) {
    return extension('command', task.id, { method, params, sessionId: sessionId === task.session ? undefined : sessionId });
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
  const maxPayload = maxLaneHeadersBytes + maxMockRoutesBytes + 256;
  if (req.headers['content-type'] !== 'application/json'
      || !Number.isSafeInteger(size) || size > maxPayload) {
    throw new Error('Unsupported or oversized task payload.');
  }
  try {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    const allowedKeys = new Set(['laneHeaders', 'mockRoutes', 'foreground', 'dialogPolicy', 'downloadDir']);
    if (Object.keys(body).some(k => !allowedKeys.has(k))) throw new Error();
    let laneHeaders;
    let mockRoutes;
    let foreground = false;
    let dialogPolicy;
    let downloadDir;
    if (body.laneHeaders !== undefined) {
      if (!supportsLaneHeaders) throw new Error('Lane headers unsupported by extension.');
      laneHeaders = normalizeLaneHeaders(body.laneHeaders);
    }
    if (body.mockRoutes !== undefined) {
      if (!supportsMockRoutes) throw new Error('Mock routes unsupported by extension.');
      mockRoutes = normalizeMockRoutes(body.mockRoutes);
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
    return { laneHeaders, mockRoutes, foreground, dialogPolicy, downloadDir };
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
        ...(supportsMockRoutes && { mockRoutes: true }) });
    }
    if (req.method === 'POST' && req.url === '/reload') {
      if (tasks.size > 0) return reply(res, 409, { error: 'Active browser tasks are running; retry reload later.' });
      const result = await extension('reload', 'extension-reload');
      return reply(res, 200, { ok: true, provider: provider.name, ...result });
    }
    if (req.method === 'POST' && req.url === '/tasks') {
      const binding = paired;
      if (tasks.size >= 100) return reply(res, 429, { error: 'Too many browser tasks.' });
      let laneHeaders;
      let mockRoutes;
      let foreground = false;
      let dialogPolicy;
      let downloadDir;
      try {
        ({ laneHeaders, mockRoutes, foreground = false, dialogPolicy, downloadDir } = await taskOptions(req));
      } catch (error) {
        return reply(res, 400, { error: error.message });
      }
      if (res.destroyed) return;
      if (paired !== binding) return reply(res, 404, {});
      if (tasks.size >= 100) return reply(res, 429, { error: 'Too many browser tasks.' });
      const id = randomUUID();
      const task = {
        id,
        session: randomUUID(),
        key: randomBytes(32).toString('hex'),
        lane: Boolean(laneHeaders),
        foreground,
        diagnostics: { consoleErrors: [], pageErrors: [], failedRequests: [], dialogs: [], downloads: [], capturedRequests: [], webSocketFrames: [] },
      };
      tasks.set(id, task);
      if (laneHeaders) res.once('close', () => {
        if (!res.writableFinished) void closeTask(task, false);
      });
      try {
        const { targetInfo } = await extension('open', id, {
          background: !foreground,
          foreground,
          ...(dialogPolicy && { dialogPolicy }),
          ...(downloadDir && { downloadDir }),
          ...(laneHeaders && { laneHeaders }),
          ...(mockRoutes && { mockRoutes }),
        });
        if (task.finish || task.detached) throw new Error('The Stagehand task was closed before opening.');
        if (!targetInfo?.targetId || targetInfo.type !== 'page') throw new Error('Stagehand could not allocate a task tab.');
        task.target = { ...targetInfo, attached: true, url: 'about:blank' };
        task.timer = setTimeout(() => void closeTask(task, false), 20000);
        task.timer.unref();
        return reply(res, 201, { id, key: task.key });
      } catch (error) {
        await closeTask(task, false);
        throw error;
      }
    }
    const diagMatch = req.url?.match(/^\/tasks\/([a-f0-9-]+)\/diagnostics$/);
    if (req.method === 'GET' && diagMatch) {
      const task = tasks.get(diagMatch[1]);
      if (!task) return reply(res, 404, { error: 'Task not found.' });
      return reply(res, 200, task.diagnostics);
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
      return reply(res, 200, result);
    }
    const openTabMatch = req.url?.match(/^\/tasks\/([a-f0-9-]+)\/open-tab$/);
    if (req.method === 'POST' && openTabMatch) {
      const task = tasks.get(openTabMatch[1]);
      if (!task) return reply(res, 404, { error: 'Task not found.' });
      const body = await readJsonBody(req);
      const result = await extension('open_tab', task.id, { url: body.url });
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
      await extension('start_recording', task.id);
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
    ws.on('error', () => {});
    ws.on('close', () => void closeTask(task, false));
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
  paired = record;
  if (!server.listening) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }
  await writeState(files.endpoint, { instance, port: server.address().port });
  const overview = await collectOverview();
  const current = overview.find(item => item.name === provider.name);
  status('已连接 AAP（' + (current?.displayName || provider.name) + '）。后续自动重连。', {
    canUnpair: true,
    overview,
  });
}

let pending = Buffer.alloc(0), tail = Promise.resolve();
process.stdin.on('data', chunk => {
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= 4) {
    const size = pending.readUInt32LE(0);
    if (size < 2 || size > 16 * 1024 * 1024) { process.exitCode = 1; process.stdin.destroy(); void stop(); return; }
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
  for (const task of tasks.values()) { clearTimeout(task.timer); task.detached = true; task.socket?.terminate(); }
  server.closeAllConnections();
  server.close();
}
process.stdin.once('end', () => void stop());
process.stdin.once('error', () => void stop());
process.stdout.once('error', () => void stop());
