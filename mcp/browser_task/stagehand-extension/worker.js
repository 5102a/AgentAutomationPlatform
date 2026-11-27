const HOST = 'com.aap.stagehand';
const GROUP_TITLE = 'AAP';
const tabs = new Map();
let native, state = { message: '正在连接本机 AAP…' };
let handshake;
let identityPromise;
const groupLocks = new Map();
function groupTaskTab(tabId, windowId) {
  if (!chrome.tabGroups || typeof chrome.tabs?.group !== 'function') return Promise.resolve();
  const prev = groupLocks.get(windowId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    try {
      const existing = await chrome.tabGroups.query({ windowId, title: GROUP_TITLE });
      if (existing.length > 0) {
        await chrome.tabs.group({ groupId: existing[0].id, tabIds: [tabId] });
        return;
      }
      const groupId = await chrome.tabs.group({ createProperties: { windowId }, tabIds: [tabId] });
      await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: 'blue', collapsed: false });
    } catch {}
  });
  groupLocks.set(windowId, next);
  void next.finally(() => {
    if (groupLocks.get(windowId) === next) groupLocks.delete(windowId);
  });
  return next;
}
const identity = () => identityPromise ??= (async () => {
  const { identity } = await chrome.storage.local.get('identity');
  if (identity) return identity;
  const fresh = { instance: crypto.randomUUID() };
  await chrome.storage.local.set({ identity: fresh });
  return fresh;
})();
const stateReply = message => ({ ...state, ...(message && { message }) });
const sessionTarget = (tabId, sessionId) => ({ tabId, ...(sessionId && { sessionId }) });
const send = payload => native?.postMessage(payload);
const randomKey = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, '0')).join('');
// Page targets may not auto-attach SharedWorkers, so their internal fetches are outside lane coverage.
const laneChildTypes = new Set(['iframe', 'worker', 'shared_worker', 'service_worker']);
const laneAutoAttach = {
  autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
  filter: [...Array.from(laneChildTypes, type => ({ type })), { exclude: true }],
};
const sessionGone = error => /No session with given id|Session with given id not found|Target closed|Detached while handling command/i.test(error.message);

function matchUrlPattern(pattern, url) {
  const escaped = String(pattern || '').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp('^' + escaped + '$').test(String(url || ''));
}

function encodeBase64Utf8(str) {
  const bytes = new TextEncoder().encode(String(str ?? ''));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

async function installMockRoutes(target, mockRoutes) {
  const patterns = mockRoutes.map(r => ({ urlPattern: r.urlPattern, requestStage: 'Request' }));
  await chrome.debugger.sendCommand(target, 'Fetch.enable', { patterns });
}

async function installLaneHeaders(target, headers) {
  await chrome.debugger.sendCommand(target, 'Network.enable');
  await chrome.debugger.sendCommand(target, 'Network.setExtraHTTPHeaders', { headers });
  await chrome.debugger.sendCommand(target, 'Target.setAutoAttach', laneAutoAttach);
}

async function installPausedServiceWorkerLane(target, headers, resume) {
  // Chrome can defer both Network replies until this Service Worker resumes.
  const networkReady = Promise.all([
    chrome.debugger.sendCommand(target, 'Network.enable'),
    chrome.debugger.sendCommand(target, 'Network.setExtraHTTPHeaders', { headers }),
  ]);
  void networkReady.catch(() => {});
  await chrome.debugger.sendCommand(target, 'Target.setAutoAttach', laneAutoAttach);
  await resume();
  await networkReady;
}

async function removeTaskTabs(tab) {
  const otherTaskTabIds = new Set();
  for (const other of tabs.values()) {
    if (other !== tab && other.id !== undefined) otherTaskTabIds.add(other.id);
  }
  const ids = [tab.id, ...[...tab.popups].filter(id => !otherTaskTabIds.has(id))];
  try {
    await Promise.all(ids.map(id => chrome.tabs.remove(id).catch(async error => {
      if (await chrome.tabs.get(id).catch(() => null)) throw error;
    })));
  } catch (error) {
    if (!tab.laneHeaders) throw error;
    await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
    throw new Error('Could not verify cleanup of the paired lane task tab.');
  }
}

function closeTab(task, keepOpen = false) {
  const tab = tabs.get(task);
  if (!tab) return Promise.resolve();
  if (!tab.closing || !keepOpen) tab.keepOpen = keepOpen && (!tab.laneHeaders || tab.ready);
  return tab.closing ??= (async () => {
    try {
      await tab.created.catch(() => {});
      if (tab.id === undefined) return;
      if (tab.keepOpen) {
        try {
          if (tab.laneHeaders) {
            await Promise.allSettled([...tab.children.values()].map(child => child.installing));
            await Promise.all([undefined, ...tab.children.keys()].map(async sessionId => {
              try {
                await chrome.debugger.sendCommand(sessionTarget(tab.id, sessionId), 'Network.setExtraHTTPHeaders', { headers: {} });
              } catch (error) {
                if (!sessionId || tab.children.has(sessionId) && !sessionGone(error)) throw error;
              }
            }));
          }
          await chrome.debugger.detach({ tabId: tab.id });
          if (tab.keepOpen) return;
        } catch (error) {
          if (!tab.laneHeaders) throw error;
          await removeTaskTabs(tab);
          throw new Error('Could not verify lane header cleanup before keeping the task tab.');
        }
      }
      await removeTaskTabs(tab);
    } finally {
      tabs.delete(task);
    }
  })();
}
function connect() {
  if (native) return handshake;
  const port = chrome.runtime.connectNative(HOST);
  native = port;
  handshake = new Promise(resolve => {
    port.onMessage.addListener(message => {
      if (message.type === 'status') {
        state = message;
        resolve();
      } else if (message.type === 'request') void respond(port, message);
    });
    port.onDisconnect.addListener(() => {
      if (native !== port) return;
      native = undefined;
      state = { message: chrome.runtime.lastError?.message || '本机 AAP 已断开。' };
      for (const task of tabs.keys()) void closeTab(task).catch(() => {});
      resolve();
    });
    void identity().then(data => { if (native === port) port.postMessage({ type: 'hello', ...data, laneHeaders: true, mockRoutes: true }); });
  });
  return handshake;
}

const allowed = /^(Accessibility|CSS|DOM|DOMSnapshot|Emulation|Input|Page|Runtime)\./;
const denied = new Set(['Page.setDownloadBehavior', 'Emulation.setUserAgentOverride']);
async function respond(port, { id, op, task, method, params, sessionId, keepOpen, laneHeaders, mockRoutes }) {
  try {
    let result = {};
    if (op === 'open') {
      if (tabs.has(task)) throw new Error('Task tab already exists');
      const tab = { children: new Map(), popups: new Set(), laneHeaders, mockRoutes };
      tabs.set(task, tab);
      const requireActive = () => {
        if (native !== port || tab.closing || tabs.get(task) !== tab) throw new Error('The task tab was closed before opening.');
      };
      tab.created = (async () => {
        const current = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
        requireActive();
        const windowId = current?.id;
        if (!Number.isInteger(windowId) || windowId < 0) throw new Error('Open an existing Chrome window for this paired profile first.');
        const opened = await chrome.tabs.create({ windowId, url: 'about:blank', active: false });
        tab.id = opened.id;
        return windowId;
      })();
      try {
        const windowId = await tab.created;
        const tabId = tab.id;
        requireActive();
        await groupTaskTab(tabId, windowId);
        requireActive();
        await chrome.debugger.attach({ tabId }, '1.3');
        requireActive();
        if (laneHeaders) {
          try { await installLaneHeaders({ tabId }, laneHeaders); }
          catch { throw new Error('Could not configure lane headers for the paired task tab.'); }
        }
        if (Array.isArray(mockRoutes) && mockRoutes.length > 0) {
          try { await installMockRoutes({ tabId }, mockRoutes); }
          catch { throw new Error('Could not configure mock routes for the paired task tab.'); }
        }
        requireActive();
        const { targetInfo } = await chrome.debugger.sendCommand({ tabId }, 'Target.getTargetInfo');
        requireActive();
        tab.ready = true;
        result = { targetInfo };
      } catch (error) {
        await closeTab(task).catch(() => {});
        throw error;
      }
    } else if (op === 'close') {
      await closeTab(task, keepOpen);
    } else if (op === 'command') {
      const tab = tabs.get(task);
      if (!tab || tab.closing || sessionId && !tab.children.has(sessionId)) throw new Error('Task tab session is unavailable');
      if ((!allowed.test(method) && !['Network.enable', 'Network.disable', 'Target.setAutoAttach'].includes(method)) || denied.has(method)) {
        throw new Error('Command unavailable in this task tab: ' + method);
      }
      if (method !== 'Page.bringToFront'
          && !(tab.laneHeaders && (method === 'Target.setAutoAttach' || method === 'Network.disable'))) {
        result = await chrome.debugger.sendCommand(sessionTarget(tab.id, sessionId), method, params || {});
      }
    } else if (op === 'reload') {
      if (tabs.size > 0) throw new Error('Active browser tasks are running; retry reload after tasks complete.');
      if (native === port) send({ type: 'reply', id, result: { reloading: true } });
      setTimeout(() => {
        if (typeof chrome.runtime?.reload === 'function') chrome.runtime.reload();
      }, 50);
      return;
    } else {
      throw new Error('Unknown AAP request');
    }
    if (native === port) send({ type: 'reply', id, result });
  } catch (error) {
    if (native === port) send({ type: 'reply', id, error: String(error.message || error) });
  }
}

function reportDetached(task) {
  const port = native;
  void closeTab(task).then(
    () => { if (native === port) send({ type: 'detached', task }); },
    () => { if (native === port) send({ type: 'detached', task, cleanupUnverified: true }); },
  );
}

function forgetChild(tab, sessionId) {
  tab.children.delete(sessionId);
  for (const [id, child] of tab.children) if (child.parent === sessionId) forgetChild(tab, id);
}

function withoutLaneHeaders(headers, laneHeaders) {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !Object.hasOwn(laneHeaders, name.toLowerCase())));
}

chrome.debugger.onEvent.addListener(({ tabId, sessionId }, method, params) => {
  for (const [task, tab] of tabs) {
    if (tab.id !== tabId) continue;
    if (method === 'Fetch.requestPaused' && Array.isArray(tab.mockRoutes) && tab.mockRoutes.length > 0) {
      const target = sessionTarget(tabId, sessionId);
      const reqUrl = params.request?.url || '';
      const reqMethod = String(params.request?.method || 'GET').toUpperCase();
      const matched = tab.mockRoutes.find(r =>
        matchUrlPattern(r.urlPattern, reqUrl) && (!r.method || r.method === reqMethod)
      );
      if (matched) {
        const responseHeaders = Object.entries(matched.headers || {}).map(([name, value]) => ({ name, value: String(value) }));
        void chrome.debugger.sendCommand(target, 'Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: matched.status ?? 200,
          responseHeaders,
          body: encodeBase64Utf8(matched.body ?? ''),
        }).catch(() => {});
      } else {
        void chrome.debugger.sendCommand(target, 'Fetch.continueRequest', {
          requestId: params.requestId,
        }).catch(() => {});
      }
      break;
    }
    if (method === 'Target.detachedFromTarget') forgetChild(tab, params.sessionId);
    if (tab.closing) break;
    if (method === 'Target.attachedToTarget') {
      const { targetInfo, waitingForDebugger } = params;
      const type = targetInfo?.type;
      if (tab.laneHeaders && (!laneChildTypes.has(type) || typeof waitingForDebugger !== 'boolean')) break;
      const child = { parent: sessionId };
      tab.children.set(params.sessionId, child);
      if (tab.laneHeaders) {
        const target = sessionTarget(tabId, params.sessionId);
        const resume = () => {
          if (tab.children.has(params.sessionId)) return chrome.debugger.sendCommand(target, 'Runtime.runIfWaitingForDebugger');
        };
        const pausedServiceWorker = type === 'service_worker' && waitingForDebugger;
        child.installing = pausedServiceWorker
          ? installPausedServiceWorkerLane(target, tab.laneHeaders, resume)
          : installLaneHeaders(target, tab.laneHeaders);
        void child.installing.then(async () => {
          if (tab.closing || !tab.children.has(params.sessionId)) return;
          if (waitingForDebugger && type !== 'iframe' && !pausedServiceWorker) await resume();
          if (!tab.closing && tab.children.has(params.sessionId)) send({ type: 'event', task, sessionId, method, params });
        }).catch(error => {
          if (!tab.closing && tab.children.has(params.sessionId) && !sessionGone(error)) reportDetached(task);
        });
        break;
      }
    } else if (tab.laneHeaders && method.startsWith('Network.')) {
      if (params.request?.headers) params = { ...params, request: { ...params.request, headers: withoutLaneHeaders(params.request.headers, tab.laneHeaders) } };
      if (method === 'Network.requestWillBeSentExtraInfo' && params.headers) {
        params = { ...params, headers: withoutLaneHeaders(params.headers, tab.laneHeaders) };
      }
    }
    send({ type: 'event', task, sessionId, method, params });
    break;
  }
});
function disconnected(tabId, reason = 'unknown') {
  for (const [task, tab] of tabs) {
    if (tab.id !== tabId) continue;
    if (!tab.closing) {
      if (tab.laneHeaders) reportDetached(task);
      else {
        void closeTab(task).catch(() => {});
        send({ type: 'detached', task, reason });
      }
    }
    break;
  }
}
chrome.tabs.onCreated.addListener(tab => {
  if (tab.openerTabId === undefined) return;
  for (const task of tabs.values()) {
    if (task.id === undefined) continue;
    if (task.id === tab.openerTabId || task.popups.has(tab.openerTabId)) {
      task.popups.add(tab.id);
      if (tab.id !== undefined && tab.windowId !== undefined) void groupTaskTab(tab.id, tab.windowId);
    }
  }
});
chrome.tabs.onRemoved.addListener(tabId => {
  for (const task of tabs.values()) task.popups.delete(tabId);
  disconnected(tabId, 'tab_removed');
});
chrome.debugger.onDetach.addListener(({ tabId }, reason) => disconnected(tabId, 'debugger_detach:' + (reason || 'unknown')));

chrome.runtime.onMessage.addListener((request, sender, reply) => {
  if (sender.url !== chrome.runtime.getURL('pair.html')) return;
  void (async () => {
    await connect();
    if (!native) return state;
    const waitStatus = () => new Promise(resolve => {
      const port = native;
      const onReply = message => {
        if (message.type !== 'status') return;
        port.onMessage.removeListener(onReply);
        resolve(message);
      };
      port.onMessage.addListener(onReply);
      setTimeout(() => { port.onMessage.removeListener(onReply); resolve(state); }, 4000);
    });
    if (request.type === 'status') {
      send({ type: 'status' });
      return waitStatus();
    }
    if (request.type === 'unpair') {
      if (!state.canUnpair) return state;
      const data = await identity();
      send({ type: 'unpair', ...data });
      const next = await waitStatus();
      delete data.token;
      await chrome.storage.local.set({ identity: data });
      return next;
    }
    if (request.type === 'switch') {
      if (!request.provider) return state;
      const data = await identity();
      data.token ??= randomKey();
      await chrome.storage.local.set({ identity: data });
      send({ type: 'switch', provider: request.provider, ...data });
      return waitStatus();
    }
    if (request.type !== 'approve' || !state.canApprove) return state;
    const data = await identity();
    data.token ??= randomKey();
    await chrome.storage.local.set({ identity: data });
    send({ type: 'approve', ...data, ...(request.provider ? { provider: request.provider } : {}) });
    return waitStatus();
  })().then(reply, error => reply(stateReply(String(error.message || error))));
  return true;
});
chrome.runtime.onInstalled.addListener(() => void connect());
chrome.runtime.onStartup.addListener(() => void connect());
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'aap-reconnect') void connect(); });
void chrome.alarms.create('aap-reconnect', { periodInMinutes: 0.5 });
