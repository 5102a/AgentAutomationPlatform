const HOST = 'com.aap.stagehand';
const GROUP_TITLE = 'AAP';
const tabs = new Map();
const firstScopedRuleId = 1_000_000_000;
let nextScopedRuleId = firstScopedRuleId;
const dnr = chrome.declarativeNetRequest;
// Session rules outlive a service worker restart, but the task map does not.
const scopedRulesReady = (async () => {
  if (!dnr) return false;
  const rules = await dnr.getSessionRules();
  const removeRuleIds = rules.filter(rule => rule.id >= firstScopedRuleId).map(rule => rule.id);
  if (removeRuleIds.length) await dnr.updateSessionRules({ removeRuleIds });
  return true;
})().catch(() => false);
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

/**
 * 任务活跃期间保持 Service Worker 存活。
 *
 * MV3 的 Service Worker 在约 30 秒空闲后会被 Chrome 回收，此时正在处理的 CDP 命令
 * 连同原生消息端口一起消失——上层看到的是 "The Stagehand extension did not respond."，
 * 而且它在长跑页面巡检里表现为间歇性失败（真实压测中 20 个路由有 2 个中招）。
 *
 * chrome.alarms 最短周期就是 30 秒，救不了 30 秒内的回收；但扩展在 active 期间只要
 * 持续有事件或调用，就不会被判定空闲。这里用一个自续的短定时器，在有活跃任务时每
 * 10 秒做一次极轻量的 keepalive（读一次 storage），从而把整条任务钉在存活状态。
 * 没有活跃任务时立刻停止，不浪费电量。
 *
 * 为什么是 10 秒而不是 20 秒：长跑压测里发现一条极为整齐的规律——
 * 慢导航的耗时几乎等于它距上一条命令的间隔：
 *
 *     26838ms 耗时 ← 27s 间隔      35282ms 耗时 ← 35s 间隔
 *     15814ms 耗时 ← 16s 间隔      53058ms 耗时 ← 53s 间隔
 *
 * 这不是"页面加载慢"（同一页面单独测只要 200ms），而是命令到达时
 * Service Worker 已被回收、需要冷启动。20 秒的保活间隔贴着回收阈值，
 * Chrome 一旦把定时器稍稍节流就会漏掉，收紧到 10 秒留出余量。
 */
let keepaliveTimer = null;
function keepServiceWorkerAlive() {
  if (keepaliveTimer || tabs.size === 0) return;
  // 保活是纯优化：宿主环境若没有定时器能力（受限沙箱、测试桩），必须安静跳过，
  // 绝不能因此让任务创建失败。
  if (typeof setInterval !== 'function') return;
  keepaliveTimer = setInterval(() => {
    if (tabs.size === 0) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
      return;
    }
    // 任何一次扩展 API 调用都会刷新 Service Worker 的空闲计时。
    void chrome.storage.local.get('identity').catch(() => {});
  }, 10_000);
}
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

function installScopedLaneHeaders(tab, tabId) {
  if (tab.closing) throw new Error('The scoped lane task is closing.');
  const existing = tab.scopedInstalls.get(tabId);
  if (existing) return existing;
  const requestHeaders = Object.entries(tab.laneHeaders).map(([header, value]) => ({
    header, value, operation: 'set',
  }));
  const addRules = tab.laneUrlPrefixes.map(prefix => ({
    id: nextScopedRuleId++,
    action: { type: 'modifyHeaders', requestHeaders },
    condition: {
      tabIds: [tabId],
      // An implicit resource filter omits main-frame navigation.
      excludedResourceTypes: ['websocket'],
      regexFilter: '^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      isUrlFilterCaseSensitive: true,
    },
  }));
  const installation = (async () => {
    if (!await scopedRulesReady || !await chrome.permissions.contains({ origins: ['<all_urls>'] })) {
      throw new Error('Scoped lane headers require Chrome access to all sites.');
    }
    if (tab.closing) throw new Error('The scoped lane task is closing.');
    try {
      await dnr.updateSessionRules({ addRules });
    } catch {
      throw new Error('Chrome could not register the scoped lane rules.');
    }
    return addRules.map(rule => rule.id);
  })();
  tab.scopedInstalls.set(tabId, installation);
  return installation;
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
      if (tab.laneUrlPrefixes) {
        try {
          const installs = await Promise.allSettled(tab.scopedInstalls.values());
          const removeRuleIds = installs.flatMap(item => item.status === 'fulfilled' ? item.value : []);
          if (removeRuleIds.length) await dnr.updateSessionRules({ removeRuleIds });
        } catch {
          await removeTaskTabs(tab);
          throw new Error('Could not verify scoped lane rule cleanup.');
        }
      }
      const attachedList = [...(tab.attachedTabs ?? [tab.id])];
      if (tab.keepOpen) {
        try {
          if (tab.laneHeaders && !tab.laneUrlPrefixes) {
            await Promise.allSettled([...tab.children.values()].map(child => child.installing));
            for (const tid of attachedList) {
              await Promise.all([undefined, ...tab.children.keys()].map(async sessionId => {
                try {
                  await chrome.debugger.sendCommand(sessionTarget(tid, sessionId), 'Network.setExtraHTTPHeaders', { headers: {} });
                } catch (error) {
                  if (!sessionId || tab.children.has(sessionId) && !sessionGone(error)) throw error;
                }
              }));
            }
          }
          for (const tid of attachedList) {
            await chrome.debugger.detach({ tabId: tid }).catch(() => {});
          }
          if (tab.keepOpen) return;
        } catch (error) {
          if (!tab.laneHeaders) throw error;
          await removeTaskTabs(tab);
          throw new Error('Could not verify lane header cleanup before keeping the task tab.');
        }
      }
      await removeTaskTabs(tab);
      if (tab.foreground && Number.isInteger(tab.previousActiveTabId) && tab.previousActiveTabId !== tab.id) {
        await chrome.tabs.update?.(tab.previousActiveTabId, { active: true }).catch?.(() => {});
      }
    } finally {
      tabs.delete(task);
    }
  })();
}
function connect() {
  if (native) return handshake;
  // connectNative 会同步抛错（宿主未注册、清单损坏、被策略禁用）。
  // 调用方既有 fire-and-forget 的监听器，也有 await 的路径，任何一条都不能
  // 因为"宿主暂时不在"而让扩展崩掉——扩展死了，连 30 秒 alarm 都不会再触发。
  let port;
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch (error) {
    state = { message: error?.message || '无法连接本机 AAP 宿主。' };
    return Promise.resolve();
  }
  native = port;
  let headlessAutoApproved = false;
  handshake = new Promise(resolve => {
    port.onMessage.addListener(message => {
      if (message.type === 'status') {
        state = message;
        if (message.autoApproveProvider && !headlessAutoApproved && native === port) {
          headlessAutoApproved = true;
          void identity().then(async data => {
            data.token ??= randomKey();
            await chrome.storage.local.set({ identity: data });
            if (native === port) {
              port.postMessage({ type: 'switch', provider: message.autoApproveProvider, ...data });
            }
          }).catch(() => {});
          return;
        }
        resolve();
      } else if (message.type === 'request') void respond(port, message);
    });
    port.onDisconnect.addListener(() => {
      if (native !== port) return;
      native = undefined;
      reconnectAttempt = 0;
      state = { message: chrome.runtime.lastError?.message || '本机 AAP 已断开。' };
      for (const task of tabs.keys()) void closeTab(task).catch(() => {});
      resolve();
      // 断连后只靠 30 秒的 alarm 重连太慢：宿主正在等的命令会挂起到超时。
      // 这里主动退避重连，把"服务端重启/扩展重载"的恢复时间从最坏 30 秒压到数百毫秒。
      scheduleReconnect();
    });
    void Promise.all([identity(), scopedRulesReady]).then(([data, scopedLanes]) => {
      if (native === port) port.postMessage({
        type: 'hello', ...data,
        laneHeaders: true, mockRoutes: true, foreground: true, multiTab: true, dialogs: true, downloadEvents: true,
        ...(scopedLanes && { laneUrlPrefixes: true }),
      });
    });
  });
  return handshake;
}

/**
 * 断连后的主动重连。
 *
 * connectNative 连续失败会抛错（宿主不存在、配置损坏），必须捕获，
 * 否则未处理的异常会让 Service Worker 直接死掉，之后 alarm 也不会再触发。
 *
 * 重连上限存在的原因不是"放弃"，而是：真正的重连兜底是 30 秒的 alarm，
 * 这里只是把常见场景（宿主重启、扩展重载）的快路径做出来。
 */
const RECONNECT_DELAYS_MS = [150, 400, 1000, 2500, 5000];
let reconnectAttempt = 0;
let reconnectTimer = null;
function scheduleReconnect() {
  if (reconnectTimer || typeof setTimeout !== 'function') return;
  const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (native) return;
    try {
      void connect();
    } catch {
      // connectNative 同步抛错时也要继续排下一次
    }
    if (!native) scheduleReconnect();
  }, delay);
}

async function attachTaskTab(tab, tabId) {
  await chrome.debugger.attach({ tabId }, '1.3');
  tab.attachedTabs.add(tabId);
  await chrome.debugger.sendCommand({ tabId }, 'Page.enable').catch(() => {});
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable').catch(() => {});
  await chrome.debugger.sendCommand({ tabId }, 'Network.enable').catch(() => {});
  // 后台标签页的合成器会被 Chrome 降频甚至完全停摆，此时 Page.captureScreenshot 没有新帧可取，
  // 会一直挂到调用方超时（真实 trace 里 screenshot 失败的 p90 是 20s、中位 12s）。
  // 这里只做"不抢用户焦点"的两件事：让页面认为自己是 focused（定时器/动画照常跑），
  // 并把生命周期钉在 active（不被 Memory Saver 冻结）。真正出帧由截图路径主动触发。
  await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await chrome.debugger.sendCommand({ tabId }, 'Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
  if (tab.downloadDir) {
    await chrome.debugger.sendCommand({ tabId }, 'Page.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: tab.downloadDir,
    }).catch(() => {});
  }
  if (tab.laneUrlPrefixes) {
    await installScopedLaneHeaders(tab, tabId);
  } else if (tab.laneHeaders) {
    try { await installLaneHeaders({ tabId }, tab.laneHeaders); }
    catch { throw new Error('Could not configure lane headers for the paired task tab.'); }
  }
  if (Array.isArray(tab.mockRoutes) && tab.mockRoutes.length > 0) {
    try { await installMockRoutes({ tabId }, tab.mockRoutes); }
    catch { throw new Error('Could not configure mock routes for the paired task tab.'); }
  }
}

const allowed = /^(Accessibility|CSS|DOM|DOMSnapshot|Emulation|Input|Page|Performance|Runtime)\./;
const allowedNetworkMethods = new Set([
  'Network.enable',
  'Network.disable',
  'Network.getCookies',
  'Network.getAllCookies',
  'Network.setCookie',
  'Network.setCookies',
  'Network.deleteCookies',
  'Network.clearBrowserCookies',
  'Network.emulateNetworkConditions',
  'Network.setCacheDisabled',
  'Storage.getCookies',
  'Storage.setCookies',
  'Target.setAutoAttach',
]);
const denied = new Set(['Page.setDownloadBehavior', 'Emulation.setUserAgentOverride']);

/**
 * 截图专属的"主动出帧"。
 *
 * 后台标签页不会持续合成新帧，所以 Page.captureScreenshot 往往不是在算像素，而是在等一个
 * 永远不来的帧，最后以 12–20s 超时收场（真实 trace 里的典型形态）。改一次设备度量会强制
 * 合成器产出一帧，代价是页面重排一次，远小于白白等 15s。
 *
 * 只对捕获类命令生效，且必须逐字还原原参数——它改的是页面布局，泄漏出去会让后续操作看到
 * 错误的视口。还原失败也不阻断截图，因为截图本身已经拿到了。
 */
async function nudgeFrameForCapture(target, method, params) {
  if (method !== 'Page.captureScreenshot') return null;
  const requested = params?.clip;
  // 有 clip/captureBeyondViewport 时视口尺寸已经被调用方显式覆盖，再动度量会改变结果，跳过。
  if (requested || params?.captureBeyondViewport) return null;
  const origin = await chrome.debugger.sendCommand(target, 'Page.getLayoutMetrics').catch(() => null);
  const viewport = origin?.cssVisualViewport;
  if (!viewport || !(viewport.clientWidth > 0) || !(viewport.clientHeight > 0)) return null;
  const restore = {
    width: viewport.clientWidth,
    height: viewport.clientHeight,
    ...(typeof origin.cssDevicePixelRatio === 'number' ? { deviceScaleFactor: origin.cssDevicePixelRatio } : {}),
  };
  // 多 1px 再还原：合成器只要看到度量变化就会重绘一帧。
  await chrome.debugger.sendCommand(target, 'Emulation.setDeviceMetricsOverride', { ...restore, width: restore.width + 1 })
    .catch(() => {});
  return async () => {
    await chrome.debugger.sendCommand(target, 'Emulation.setDeviceMetricsOverride', restore).catch(() => {});
  };
}
async function respond(port, { id, op, task, method, params, sessionId, keepOpen, laneHeaders, laneUrlPrefixes, mockRoutes, foreground, dialogPolicy, downloadDir, tabId: requestedTabId, url: requestedUrl, action, promptText }) {
  try {
    let result = {};
    if (op === 'open') {
      if (tabs.has(task)) throw new Error('Task tab already exists');
      const isForeground = foreground === true;
      const tab = {
        children: new Map(),
        popups: new Set(),
        attachedTabs: new Set(),
        laneHeaders,
        laneUrlPrefixes,
        scopedInstalls: new Map(),
        mockRoutes,
        foreground: isForeground,
        dialogPolicy: dialogPolicy === 'dismiss' ? 'dismiss' : 'accept',
        nextDialog: null,
        downloadDir: typeof downloadDir === 'string' && downloadDir ? downloadDir : undefined,
        previousActiveTabId: undefined,
        activeTabId: undefined,
      };
      tabs.set(task, tab);
      keepServiceWorkerAlive();
      const requireActive = () => {
        if (native !== port || tab.closing || tabs.get(task) !== tab) throw new Error('The task tab was closed before opening.');
      };
      tab.created = (async () => {
        const current = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
        requireActive();
        const windowId = current?.id;
        if (!Number.isInteger(windowId) || windowId < 0) throw new Error('Open an existing Chrome window for this paired profile first.');
        tab.windowId = windowId;
        if (isForeground && current?.state === 'minimized' && typeof chrome.windows?.update === 'function') {
          await chrome.windows.update(windowId, { state: 'normal', focused: true }).catch?.(() => {});
        }
        if (isForeground && typeof chrome.tabs.query === 'function') {
          const activeTabs = await chrome.tabs.query({ windowId, active: true }).catch(() => []);
          if (activeTabs?.[0]?.id !== undefined) tab.previousActiveTabId = activeTabs[0].id;
        }
        const opened = await chrome.tabs.create({ windowId, url: 'about:blank', active: isForeground });
        tab.id = opened.id;
        tab.activeTabId = opened.id;
        return windowId;
      })();
      try {
        const windowId = await tab.created;
        const tabId = tab.id;
        requireActive();
        await groupTaskTab(tabId, windowId);
        requireActive();
        await attachTaskTab(tab, tabId);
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
    } else if (op === 'list_tabs') {
      const tab = tabs.get(task);
      if (!tab || tab.closing || tab.id === undefined) throw new Error('Task tab session is unavailable');
      const allIds = [tab.id, ...tab.popups];
      const list = [];
      for (const tid of allIds) {
        const info = await chrome.tabs.get(tid).catch(() => null);
        if (!info) continue;
        list.push({
          tabId: tid,
          url: info.url || info.pendingUrl || '',
          title: info.title || '',
          isMain: tid === tab.id,
          active: tid === (tab.activeTabId ?? tab.id),
        });
      }
      result = { tabs: list };
    } else if (op === 'switch_tab') {
      const tab = tabs.get(task);
      if (!tab || tab.closing || tab.id === undefined) throw new Error('Task tab session is unavailable');
      const targetTabId = Number(requestedTabId);
      if (targetTabId !== tab.id && !tab.popups.has(targetTabId)) {
        throw new Error('Requested tabId does not belong to this task.');
      }
      const info = await chrome.tabs.get(targetTabId).catch(() => null);
      if (!info) throw new Error('Requested tab no longer exists.');
      if (!tab.attachedTabs.has(targetTabId)) {
        await attachTaskTab(tab, targetTabId);
      }
      tab.activeTabId = targetTabId;
      // 通知 Stagehand 清除旧 Tab 的 ExecutionContext 缓存并重新注册当前活跃 Tab 的上下文
      await chrome.debugger.sendCommand({ tabId: targetTabId }, 'Runtime.disable').catch(() => {});
      await chrome.debugger.sendCommand({ tabId: targetTabId }, 'Runtime.enable').catch(() => {});
      if (tab.recording) {
        if (tab.recordingTabId && tab.recordingTabId !== targetTabId) {
          await chrome.debugger.sendCommand({ tabId: tab.recordingTabId }, 'Page.stopScreencast').catch(() => {});
        }
        await chrome.debugger.sendCommand({ tabId: targetTabId }, 'Page.startScreencast', tab.recordingParams || { format: 'jpeg', quality: 75, maxWidth: 1280, maxHeight: 900, everyNthFrame: 1 }).catch(() => {});
        tab.recordingTabId = targetTabId;
      }
      if (tab.foreground) {
        await chrome.tabs.update?.(targetTabId, { active: true }).catch?.(() => {});
      }
      result = { tabId: targetTabId, url: info.url || info.pendingUrl || '', title: info.title || '' };
    } else if (op === 'start_recording') {
      const tab = tabs.get(task);
      if (!tab || tab.closing || tab.id === undefined) throw new Error('Task tab session is unavailable');
      const targetTabId = tab.activeTabId ?? tab.id;
      const scParams = {
        format: 'jpeg',
        quality: 78,
        maxWidth: 1920,
        maxHeight: 1080,
        everyNthFrame: 1,
      };
      tab.recording = true;
      tab.recordingTabId = targetTabId;
      tab.recordingParams = scParams;
      await chrome.debugger.sendCommand({ tabId: targetTabId }, 'Page.startScreencast', scParams);
      result = { ok: true, tabId: targetTabId };
    } else if (op === 'stop_recording') {
      const tab = tabs.get(task);
      if (!tab) {
        result = { ok: true };
      } else {
        tab.recording = false;
        const stopId = tab.recordingTabId ?? tab.activeTabId ?? tab.id;
        tab.recordingTabId = undefined;
        if (stopId !== undefined) {
          await chrome.debugger.sendCommand({ tabId: stopId }, 'Page.stopScreencast').catch(() => {});
        }
        result = { ok: true };
      }
    } else if (op === 'open_tab') {
      const tab = tabs.get(task);
      if (!tab || tab.closing || tab.id === undefined) throw new Error('Task tab session is unavailable');
      const mainInfo = await chrome.tabs.get(tab.id).catch(() => null);
      if (!mainInfo) throw new Error('Main task tab no longer exists.');
      const created = await chrome.tabs.create({
        windowId: mainInfo.windowId,
        url: tab.laneUrlPrefixes ? 'about:blank' : requestedUrl || 'about:blank',
        active: Boolean(tab.foreground),
        openerTabId: tab.id,
      });
      if (created?.id === undefined) throw new Error('Could not open child tab.');
      tab.popups.add(created.id);
      if (created.windowId !== undefined) void groupTaskTab(created.id, created.windowId);
      let opened = created;
      if (tab.laneUrlPrefixes) {
        try {
          await installScopedLaneHeaders(tab, created.id);
          if (tab.closing) throw new Error('The scoped lane task is closing.');
          if (requestedUrl) opened = await chrome.tabs.update(created.id, { url: requestedUrl });
        } catch (error) {
          await chrome.tabs.remove(created.id);
          throw error;
        }
      }
      result = { tabId: created.id, url: opened?.url || opened?.pendingUrl || requestedUrl || '', title: opened?.title || '' };
    } else if (op === 'set_dialog_handler') {
      const tab = tabs.get(task);
      if (!tab || tab.closing) throw new Error('Task tab session is unavailable');
      tab.nextDialog = {
        accept: action !== 'dismiss',
        ...(promptText !== undefined ? { promptText: String(promptText) } : {}),
      };
      result = { ok: true, nextDialog: tab.nextDialog };
    } else if (op === 'command') {
      const tab = tabs.get(task);
      if (!tab || tab.closing || sessionId && !tab.children.has(sessionId)) throw new Error('Task tab session is unavailable');
      if ((!allowed.test(method) && !allowedNetworkMethods.has(method)) || denied.has(method)) {
        throw new Error('Command unavailable in this task tab: ' + method);
      }
      const targetTabId = tab.activeTabId ?? tab.id;
      if ((method !== 'Page.bringToFront' || tab.foreground)
          && !(tab.laneHeaders && !tab.laneUrlPrefixes && (method === 'Target.setAutoAttach' || method === 'Network.disable'))) {
        let cmdParams = params ? { ...params } : {};
        if (method === 'Page.captureScreenshot' && Number.isInteger(tab.windowId)
            && typeof chrome.windows?.get === 'function' && typeof chrome.windows?.update === 'function') {
          const win = await chrome.windows.get(tab.windowId).catch(() => null);
          if (win?.state === 'minimized') {
            await chrome.windows.update(tab.windowId, { state: 'normal', focused: false }).catch(() => {});
          }
        }
        if (targetTabId !== tab.id && method === 'Runtime.evaluate' && cmdParams.contextId !== undefined) {
          delete cmdParams.contextId;
        }
        try {
          const restoreFrame = await nudgeFrameForCapture(sessionTarget(targetTabId, sessionId), method, cmdParams).catch(() => null);
          try {
            result = await chrome.debugger.sendCommand(sessionTarget(targetTabId, sessionId), method, cmdParams);
          } finally {
            if (restoreFrame) await restoreFrame();
          }
        } catch (cmdErr) {
          if (cmdParams.contextId !== undefined && /Cannot find context with specified id/i.test(String(cmdErr?.message || cmdErr))) {
            delete cmdParams.contextId;
            result = await chrome.debugger.sendCommand(sessionTarget(targetTabId, sessionId), method, cmdParams);
          } else {
            throw cmdErr;
          }
        }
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
    const belongsToTask = tab.id === tabId || tab.attachedTabs?.has(tabId);
    if (!belongsToTask) continue;
    if (method === 'Page.screencastFrame') {
      const target = sessionTarget(tabId, sessionId);
      void chrome.debugger.sendCommand(target, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
      if (tab.recording && typeof params.data === 'string' && params.data.length > 0 && params.data.length < 900_000) {
        send({
          type: 'event',
          task,
          sessionId,
          method: 'AAP.screencastFrame',
          params: {
            data: params.data,
            timestamp: params.metadata?.timestamp || (Date.now() / 1000),
          },
        });
      }
      break;
    }
    if (method === 'Page.javascriptDialogOpening') {
      const target = sessionTarget(tabId, sessionId);
      const handler = tab.nextDialog ?? { accept: tab.dialogPolicy !== 'dismiss' };
      tab.nextDialog = null;
      const handleParams = {
        accept: handler.accept !== false,
        ...(handler.promptText !== undefined ? { promptText: handler.promptText } : {}),
      };
      void chrome.debugger.sendCommand(target, 'Page.handleJavaScriptDialog', handleParams).catch(() => {});
      send({
        type: 'event',
        task,
        sessionId,
        method: 'AAP.dialogHandled',
        params: {
          type: params.type || 'alert',
          message: String(params.message || '').slice(0, 500),
          defaultPrompt: params.defaultPrompt || '',
          url: String(params.url || '').slice(0, 300),
          handledAction: handleParams.accept ? 'accept' : 'dismiss',
          ...(handleParams.promptText !== undefined ? { promptText: handleParams.promptText } : {}),
        },
      });
      break;
    }
    if (method === 'Fetch.requestPaused' && Array.isArray(tab.mockRoutes) && tab.mockRoutes.length > 0) {
      const target = sessionTarget(tabId, sessionId);
      const reqUrl = params.request?.url || '';
      const reqMethod = String(params.request?.method || 'GET').toUpperCase();
      const matched = tab.mockRoutes.find(r =>
        matchUrlPattern(r.urlPattern, reqUrl) && (!r.method || r.method === reqMethod)
      );
      if (matched) {
        send({
          type: 'event',
          task,
          sessionId,
          method: 'AAP.mockRequestCaptured',
          params: {
            url: reqUrl,
            method: reqMethod,
            headers: withoutLaneHeaders(params.request?.headers || {}, tab.laneHeaders ?? {}),
            ...(typeof params.request?.postData === 'string' ? { postData: params.request.postData.slice(0, 4096) } : {}),
            matchedPattern: matched.urlPattern,
            status: matched.failReason ? 0 : (matched.status ?? 200),
            ...(matched.failReason ? { failReason: matched.failReason } : {}),
            ...(matched.delayMs ? { delayMs: matched.delayMs } : {}),
          },
        });
        const fulfill = () => {
          if (matched.failReason) {
            return chrome.debugger.sendCommand(target, 'Fetch.failRequest', {
              requestId: params.requestId,
              errorReason: matched.failReason,
            });
          }
          const responseHeaders = Object.entries(matched.headers || {}).map(([name, value]) => ({ name, value: String(value) }));
          return chrome.debugger.sendCommand(target, 'Fetch.fulfillRequest', {
            requestId: params.requestId,
            responseCode: matched.status ?? 200,
            responseHeaders,
            body: encodeBase64Utf8(matched.body ?? ''),
          });
        };
        // 请求已经被 Fetch 域暂停，必须有人把它放行，否则页面会一直转圈。
        // 任何一条路径——延迟超时、tab 已关闭、 fulfill 本身失败——都要有兜底放行。
        const release = () => {
          void chrome.debugger.sendCommand(target, 'Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
        };
        if (matched.delayMs > 0) {
          setTimeout(() => {
            if (tab.closing || tabs.get(task) !== tab) { release(); return; }
            void fulfill().catch(release);
          }, matched.delayMs);
        } else {
          void fulfill().catch(release);
        }
      } else {
        void chrome.debugger.sendCommand(target, 'Fetch.continueRequest', {
          requestId: params.requestId,
        }).catch(() => {});
      }
      break;
    }
    if (method === 'Target.detachedFromTarget') forgetChild(tab, params.sessionId);
    if (tab.closing) break;
    if (tabId !== (tab.activeTabId ?? tab.id) && method !== 'Page.downloadWillBegin' && method !== 'Page.downloadProgress') break;
    if (method === 'Target.attachedToTarget') {
      const { targetInfo, waitingForDebugger } = params;
      const type = targetInfo?.type;
      const legacyLane = tab.laneHeaders && !tab.laneUrlPrefixes;
      if (legacyLane && (!laneChildTypes.has(type) || typeof waitingForDebugger !== 'boolean')) break;
      const child = { parent: sessionId };
      tab.children.set(params.sessionId, child);
      if (legacyLane) {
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
