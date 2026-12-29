const HOST = 'com.aap.stagehand';
const GROUP_TITLE = 'AAP';
const tabs = new Map();
const MANAGED_TABS_KEY = 'aapManagedTabsV1';
const MANAGED_TABS_SCHEMA = 'aap.managed-tabs';
const OFFLINE_REAP_GRACE_MS = 10_000;
const MANUAL_ACTIVATION_GRACE_MS = 5 * 60_000;
const PROGRAMMATIC_ACTIVATION_SUPPRESS_MS = 1_500;
const firstScopedRuleId = 1_000_000_000;
let nextScopedRuleId = firstScopedRuleId;
let managedTabsChain = Promise.resolve();
let reconcileChain = Promise.resolve();
let lastDisconnectAt = 0;
let lastKnownHostActiveTaskIds = null;
const programmaticActivations = new Map();
let programmaticCreateInFlight = 0;
const forceClosingTabs = new Set();
const MANUAL_RULE_ID = 200_000_000;
const MANUAL_RULE_ID_MAX = 299_999_999;
const MANUAL_STORAGE_KEY = 'aapHeaderProfilesV1';
const FORBIDDEN_MANUAL_HEADERS = new Set([
  'host', 'content-length', 'connection', 'keep-alive', 'transfer-encoding',
  'upgrade', 'te', 'trailer', 'via', 'expect', 'date', '__proto__', 'constructor', 'prototype',
]);
const MANUAL_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9a-z-]{1,128}$/i;
const MANUAL_HEADER_VALUE_RE = /^[ -~]{0,1024}$/;
const dnr = chrome.declarativeNetRequest;
let activeManualRuleInstalled = false;
let manualHeaderState = {
  provider: '',
  store: {
    schema: 'aap.header-profiles',
    version: 1,
    masterEnabled: true,
    activeProfileId: null,
    updatedAt: '',
    profiles: [],
  },
  activeTasks: [],
};
let manualSyncChain = Promise.resolve();
let nextHeaderReqId = 0;
const pendingHeaderReqs = new Map();

function normalizeManualStoreLocal(input, fallbackProvider = '') {
  const base = {
    schema: 'aap.header-profiles',
    version: 1,
    provider: fallbackProvider || (typeof input?.provider === 'string' ? input.provider.trim() : ''),
    masterEnabled: input?.masterEnabled !== false,
    activeProfileId: null,
    updatedAt: typeof input?.updatedAt === 'string' ? input.updatedAt : '',
    profiles: [],
  };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return base;
  const rawProfiles = Array.isArray(input.profiles) ? input.profiles.slice(0, 64) : [];
  const seenNames = new Set();
  for (const raw of rawProfiles) {
    if (!raw || typeof raw !== 'object') continue;
    const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 120) : '';
    if (!name || seenNames.has(name.toLowerCase())) continue;
    seenNames.add(name.toLowerCase());
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 64) : `prof_${Math.random().toString(36).slice(2, 10)}`;
    const headers = [];
    for (const h of (Array.isArray(raw.headers) ? raw.headers.slice(0, 64) : [])) {
      if (!h || typeof h !== 'object') continue;
      const hName = typeof h.name === 'string' ? h.name.trim().slice(0, 128) : '';
      const hValue = h.value === undefined || h.value === null ? '' : String(h.value).trim().slice(0, 1024);
      if (!hName) continue;
      const lower = hName.toLowerCase();
      if (!MANUAL_HEADER_NAME_RE.test(hName) || FORBIDDEN_MANUAL_HEADERS.has(lower) || !MANUAL_HEADER_VALUE_RE.test(hValue)) continue;
      headers.push({
        id: typeof h.id === 'string' && h.id.trim() ? h.id.trim().slice(0, 64) : `hdr_${Math.random().toString(36).slice(2, 10)}`,
        name: hName,
        value: hValue,
        enabled: h.enabled !== false,
      });
    }
    base.profiles.push({ id, name, headers });
  }
  if (typeof input.activeProfileId === 'string' && input.activeProfileId.trim()) {
    const matched = base.profiles.find(p => p.id === input.activeProfileId.trim());
    if (matched) base.activeProfileId = matched.id;
  } else if (typeof input.activeProfile === 'string' && input.activeProfile.trim()) {
    const matched = base.profiles.find(p => p.name.toLowerCase() === input.activeProfile.trim().toLowerCase());
    if (matched) base.activeProfileId = matched.id;
  }
  return base;
}

function computeEffectiveManualHeaders(store) {
  if (!store || store.masterEnabled === false || !store.activeProfileId) return [];
  const profile = (store.profiles || []).find(p => p.id === store.activeProfileId);
  if (!profile) return [];
  const map = new Map();
  for (const h of (profile.headers || [])) {
    if (h.enabled === false) continue;
    const name = typeof h.name === 'string' ? h.name.trim() : '';
    const lower = name.toLowerCase();
    const value = h.value === undefined || h.value === null ? '' : String(h.value).trim();
    if (!name || !MANUAL_HEADER_NAME_RE.test(name) || FORBIDDEN_MANUAL_HEADERS.has(lower) || !MANUAL_HEADER_VALUE_RE.test(value)) continue;
    map.set(lower, { header: lower, value, operation: 'set' });
  }
  return [...map.values()];
}

function hasActiveManualHeaders() {
  return computeEffectiveManualHeaders(manualHeaderState.store).length > 0;
}

function collectManagedTabIds() {
  const ids = new Set();
  for (const tab of tabs.values()) {
    if (Number.isInteger(tab.id) && tab.id >= 0) ids.add(tab.id);
    if (tab.popups) {
      for (const pid of tab.popups) {
        if (Number.isInteger(pid) && pid >= 0) ids.add(pid);
      }
    }
    if (tab.attachedTabs) {
      for (const aid of tab.attachedTabs) {
        if (Number.isInteger(aid) && aid >= 0) ids.add(aid);
      }
    }
  }
  return [...ids].sort((a, b) => a - b);
}

function collectAapOwnedLiveTabIds() {
  const ids = new Set();
  for (const tab of tabs.values()) {
    if (tab.userOwned) continue;
    if (Number.isInteger(tab.id) && tab.id >= 0) ids.add(tab.id);
    if (tab.popups) {
      for (const pid of tab.popups) {
        if (Number.isInteger(pid) && pid >= 0) ids.add(pid);
      }
    }
    if (tab.attachedTabs) {
      for (const aid of tab.attachedTabs) {
        if (Number.isInteger(aid) && aid >= 0) ids.add(aid);
      }
    }
  }
  return [...ids].sort((a, b) => a - b);
}

function collectManualHeaderExcludedTabIds() {
  const ids = new Set();
  for (const tab of tabs.values()) {
    // 用户自有 Tab 未显式指定泳道头时，保留用户原本在插件中启用的手动 Header Profile
    if (tab.userOwned && !tab.laneHeaders && !tab.laneUrlPrefixes) continue;
    if (Number.isInteger(tab.id) && tab.id >= 0) ids.add(tab.id);
    if (tab.popups) {
      for (const pid of tab.popups) {
        if (Number.isInteger(pid) && pid >= 0) ids.add(pid);
      }
    }
    if (tab.attachedTabs) {
      for (const aid of tab.attachedTabs) {
        if (Number.isInteger(aid) && aid >= 0) ids.add(aid);
      }
    }
  }
  return [...ids].sort((a, b) => a - b);
}

const CHROME_WEB_STORE_URL_RE = /^https:\/\/(?:chrome\.google\.com\/webstore(?:\/|$)|chromewebstore\.google\.com(?:\/|$))/i;

function classifyAttachableUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url) return { attachable: false, reason: 'empty_url' };
  if (!/^https?:\/\//i.test(url)) return { attachable: false, reason: 'non_http_url' };
  if (CHROME_WEB_STORE_URL_RE.test(url)) return { attachable: false, reason: 'chrome_web_store_restricted' };
  return { attachable: true, reason: null };
}

const LANE_FORBIDDEN_HEADERS = /^(?:accept|authorization|connection|content-length|cookie2?|date|dnt|expect|host|keep-alive|origin|referer|te|trailer|transfer-encoding|upgrade|via|set-cookie|user-agent|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token|x-http-method-override|x-http-method|x-method-override|__proto__|constructor|prototype)$|^(?:access-control-request-|proxy-|sec-)/i;
const LANE_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9a-z-]{1,128}$/;
const LANE_HEADER_VALUE_RE = /^[ -~]{0,1024}$/;
const LANE_HEADERS_MAX_BYTES = 4096;
function validateWorkerLaneInput(laneHeaders, laneUrlPrefixes) {
  if (laneHeaders !== undefined) {
    if (!laneHeaders || typeof laneHeaders !== 'object' || Array.isArray(laneHeaders)
        || Object.prototype.toString.call(laneHeaders) !== '[object Object]') {
      throw new Error('Lane headers must be a non-empty plain object.');
    }
    const names = Object.keys(laneHeaders);
    if (names.length === 0 || names.length > 64) throw new Error('Lane headers must be a non-empty plain object.');
    const seen = new Set();
    for (const name of names) {
      const value = laneHeaders[name];
      const lower = name.toLowerCase();
      if (!LANE_HEADER_NAME_RE.test(name) || name.trim() !== name || LANE_FORBIDDEN_HEADERS.test(name)
          || seen.has(lower) || typeof value !== 'string' || !LANE_HEADER_VALUE_RE.test(value)
          || value.trim() !== value) {
        throw new Error('Lane headers contain an invalid, reserved, duplicate or sensitive header.');
      }
      seen.add(lower);
    }
    if (JSON.stringify(laneHeaders).length > LANE_HEADERS_MAX_BYTES) {
      throw new Error('Lane headers must fit within 4096 bytes.');
    }
  }
  if (laneUrlPrefixes !== undefined) {
    if (!Array.isArray(laneUrlPrefixes) || laneUrlPrefixes.length < 1 || laneUrlPrefixes.length > 16) {
      throw new Error('Invalid scoped lane URL prefixes.');
    }
    for (const prefix of laneUrlPrefixes) {
      if (typeof prefix !== 'string' || /[\s\\?#@\x00-\x1f\x7f]/.test(prefix)
          || !/^https?:\/\/[^/]+(?:\/.*)?$/i.test(prefix)) {
        throw new Error('Invalid scoped lane URL prefixes.');
      }
      const authority = prefix.replace(/^https?:\/\//i, '').split('/')[0];
      if (!authority || authority.includes('@')) throw new Error('Invalid scoped lane URL prefixes.');
      let host = authority;
      let port = '';
      if (authority.startsWith('[')) {
        const close = authority.indexOf(']');
        if (close < 0) throw new Error('Invalid scoped lane URL prefixes.');
        host = authority.slice(0, close + 1);
        const rest = authority.slice(close + 1);
        if (rest) {
          if (!/^:\d{1,5}$/.test(rest)) throw new Error('Invalid scoped lane URL prefixes.');
          port = rest.slice(1);
        }
        if (!/^\[[0-9a-f:.]+\]$/i.test(host)) throw new Error('Invalid scoped lane URL prefixes.');
      } else {
        const m = /^([a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(authority);
        if (!m) throw new Error('Invalid scoped lane URL prefixes.');
        host = m[1];
        port = m[2] || '';
        if (host.length > 253 || host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
          throw new Error('Invalid scoped lane URL prefixes.');
        }
      }
      if (port && (Number(port) < 1 || Number(port) > 65535)) throw new Error('Invalid scoped lane URL prefixes.');
    }
  }
}
function canonicalLanePrefix(prefix) {
  const m = /^(https?:\/\/[^/?#]+)(.*)$/i.exec(prefix);
  if (!m) return prefix;
  const origin = m[1].toLowerCase().replace(/^http:\/\/([^/]+)$/i, (all, rest) => all.toLowerCase());
  const path = m[2] || '';
  if (!path) return origin + '/';
  return origin + path;
}
function laneScopedRegex(prefix) {
  const canonical = canonicalLanePrefix(prefix);
  const escaped = canonical.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 路径前缀必须有边界：/api-a 不得命中 /api-a-other 或 /api-admin；裸 origin 已规范化为带尾斜杠。
  return /\/$/.test(canonical) ? '^' + escaped : '^' + escaped + '(?:[/?#]|$)';
}

function normalizeUrlForTabMatch(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.origin}${pathname}${u.search}${u.hash}`;
  } catch {
    return String(rawUrl || '').trim();
  }
}

async function queryBrowserTabsSnapshot() {
  if (typeof chrome.tabs?.query !== 'function') {
    return { focusedWindowId: null, tabs: [] };
  }
  const [rawTabs, groups, focusedWin, debugTargets] = await Promise.all([
    chrome.tabs.query({}).catch(() => []),
    chrome.tabGroups && typeof chrome.tabGroups.query === 'function'
      ? chrome.tabGroups.query({}).catch(() => [])
      : Promise.resolve([]),
    chrome.windows && typeof chrome.windows.getLastFocused === 'function'
      ? chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null)
      : Promise.resolve(null),
    chrome.debugger && typeof chrome.debugger.getTargets === 'function'
      ? chrome.debugger.getTargets().catch(() => [])
      : Promise.resolve([]),
  ]);
  const focusedWindowId = Number.isInteger(focusedWin?.id) ? focusedWin.id : null;
  const groupMap = new Map();
  for (const g of Array.isArray(groups) ? groups : []) {
    if (Number.isInteger(g?.id)) {
      groupMap.set(g.id, { title: String(g.title || ''), color: g.color || '' });
    }
  }
  const aapActiveIds = new Set(collectManagedTabIds());
  const attachedDebuggerIds = new Set();
  for (const target of Array.isArray(debugTargets) ? debugTargets : []) {
    if (target?.attached === true && Number.isInteger(target.tabId) && target.tabId >= 0) {
      attachedDebuggerIds.add(target.tabId);
    }
  }
  const items = [];
  for (const info of Array.isArray(rawTabs) ? rawTabs : []) {
    if (!Number.isInteger(info?.id) || info.id < 0) continue;
    const url = String(info.url || info.pendingUrl || '').trim();
    const title = String(info.title || '').trim();
    const groupId = Number.isInteger(info.groupId) ? info.groupId : -1;
    const groupMeta = groupId >= 0 ? groupMap.get(groupId) : null;
    const groupTitle = groupMeta?.title || '';
    const inAapGroup = groupTitle === GROUP_TITLE;
    const attachedByAap = aapActiveIds.has(info.id);
    const debuggerAttached = !attachedByAap && attachedDebuggerIds.has(info.id);
    const { attachable: urlAttachable, reason: urlReason } = classifyAttachableUrl(url);
    const attachable = urlAttachable && !attachedByAap && !debuggerAttached;
    const unattachableReason = !urlAttachable
      ? urlReason
      : (attachedByAap ? 'attached_by_aap' : (debuggerAttached ? 'debugger_attached' : null));
    items.push({
      tabId: info.id,
      windowId: Number.isInteger(info.windowId) ? info.windowId : -1,
      index: Number.isInteger(info.index) ? info.index : 0,
      active: info.active === true,
      pinned: info.pinned === true,
      inFocusedWindow: focusedWindowId !== null && info.windowId === focusedWindowId,
      title,
      url,
      groupId,
      ...(groupTitle ? { groupTitle } : {}),
      inAapGroup,
      attachedByAap,
      debuggerAttached,
      attachable,
      ...(unattachableReason ? { unattachableReason } : {}),
    });
  }
  items.sort((a, b) =>
    Number(b.inFocusedWindow) - Number(a.inFocusedWindow)
    || Number(b.active) - Number(a.active)
    || (a.windowId - b.windowId)
    || (a.index - b.index),
  );
  return { focusedWindowId, tabs: items };
}

async function resolveAttachTargetTab(attachTab) {
  const selector = attachTab && typeof attachTab === 'object' ? attachTab : null;
  if (!selector) throw new Error('INVALID_ATTACH_TAB: attachTab selector is required.');
  const aapActiveIds = new Set(collectManagedTabIds());
  if (Number.isInteger(selector.tabId) && selector.tabId >= 0) {
    if (aapActiveIds.has(selector.tabId)) {
      throw new Error(`ATTACH_TAB_BUSY: Tab ${selector.tabId} is already attached by another active AAP task.`);
    }
    const info = typeof chrome.tabs?.get === 'function'
      ? await chrome.tabs.get(selector.tabId).catch(() => null)
      : null;
    if (!info || !Number.isInteger(info.id)) {
      throw new Error(`ATTACH_TAB_NOT_FOUND: Tab ${selector.tabId} does not exist.`);
    }
    const url = String(info.url || info.pendingUrl || '').trim();
    const { attachable, reason } = classifyAttachableUrl(url);
    if (!attachable) {
      throw new Error(`ATTACH_TAB_UNSUPPORTED: Tab ${info.id} (${url || 'unknown URL'}) cannot be attached (${reason}).`);
    }
    let groupTitle = '';
    if (Number.isInteger(info.groupId) && info.groupId >= 0 && typeof chrome.tabGroups?.get === 'function') {
      const grp = await chrome.tabGroups.get(info.groupId).catch(() => null);
      groupTitle = String(grp?.title || '');
    }
    return {
      tabId: info.id,
      windowId: Number.isInteger(info.windowId) ? info.windowId : -1,
      index: Number.isInteger(info.index) ? info.index : 0,
      active: info.active === true,
      title: String(info.title || '').trim(),
      url,
      groupId: Number.isInteger(info.groupId) ? info.groupId : -1,
      ...(groupTitle ? { groupTitle } : {}),
    };
  }
  const snapshot = await queryBrowserTabsSnapshot();
  let pool = snapshot.tabs.filter(t => !t.inAapGroup && !t.attachedByAap);
  if (Number.isInteger(selector.windowId) && selector.windowId >= 0) {
    pool = pool.filter(t => t.windowId === selector.windowId);
  }
  if (selector.active === true) {
    pool = pool.filter(t => t.active === true);
    const focused = pool.filter(t => t.inFocusedWindow === true);
    if (focused.length > 0) pool = focused;
  }
  if (typeof selector.url === 'string' && selector.url.trim()) {
    const exact = selector.url.trim();
    const normalized = normalizeUrlForTabMatch(exact);
    pool = pool.filter(t => t.url === exact || normalizeUrlForTabMatch(t.url) === normalized);
  }
  if (typeof selector.urlContains === 'string' && selector.urlContains.trim()) {
    const needle = selector.urlContains.trim().toLowerCase();
    pool = pool.filter(t => t.url.toLowerCase().includes(needle));
  }
  if (typeof selector.titleContains === 'string' && selector.titleContains.trim()) {
    const needle = selector.titleContains.trim().toLowerCase();
    pool = pool.filter(t => t.title.toLowerCase().includes(needle));
  }
  if (pool.length === 0) {
    throw new Error(`ATTACH_TAB_NOT_FOUND: No open browser tab matched ${JSON.stringify(selector)}.`);
  }
  const ready = pool.filter(t => t.attachable && !t.debuggerAttached && !t.attachedByAap);
  if (ready.length === 0) {
    if (pool.every(t => t.debuggerAttached || t.attachedByAap)) {
      throw new Error(`ATTACH_TAB_BUSY: Matched tab(s) already have an active debugger or AAP task.`);
    }
    throw new Error(`ATTACH_TAB_UNSUPPORTED: Matched tab (${pool[0].url || 'unknown URL'}) cannot be attached.`);
  }
  if (ready.length > 1) {
    const briefs = ready.slice(0, 6).map(t => `tabId=${t.tabId} title="${t.title.slice(0, 40)}" url=${t.url.slice(0, 100)}`).join('; ');
    throw new Error(`ATTACH_TAB_AMBIGUOUS: ${ready.length} open tabs matched (${briefs}). Specify exact attachTab.tabId.`);
  }
  return ready[0];
}

function updateHeaderActionBadge(count) {
  if (!chrome.action || typeof chrome.action.setBadgeText !== 'function') return;
  try {
    void chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
    if (count > 0 && typeof chrome.action.setBadgeBackgroundColor === 'function') {
      void chrome.action.setBadgeBackgroundColor({ color: '#16a34a' });
    }
    if (count > 0 && typeof chrome.action.setBadgeTextColor === 'function') {
      void chrome.action.setBadgeTextColor({ color: '#ffffff' });
    }
  } catch {}
}

function syncManualHeaderRules({ forceClean = false } = {}) {
  const run = async () => {
    const requestHeaders = computeEffectiveManualHeaders(manualHeaderState.store);
    if (!dnr || typeof dnr.updateSessionRules !== 'function') return;
    if (requestHeaders.length === 0) {
      if (activeManualRuleInstalled || forceClean) {
        await dnr.updateSessionRules({ removeRuleIds: [MANUAL_RULE_ID] });
        activeManualRuleInstalled = false;
      }
      updateHeaderActionBadge(0);
      return;
    }
    const excludedTabIds = collectManualHeaderExcludedTabIds();
    const rule = {
      id: MANUAL_RULE_ID,
      priority: 10,
      action: { type: 'modifyHeaders', requestHeaders },
      condition: {
        urlFilter: '|http',
        excludedResourceTypes: ['websocket'],
        ...(excludedTabIds.length > 0 ? { excludedTabIds } : {}),
      },
    };
    await dnr.updateSessionRules({ removeRuleIds: [MANUAL_RULE_ID], addRules: [rule] });
    activeManualRuleInstalled = true;
    updateHeaderActionBadge(requestHeaders.length);
  };
  manualSyncChain = manualSyncChain.catch(() => {}).then(run);
  return manualSyncChain;
}

function syncManualHeaderRulesIfActive() {
  if (!activeManualRuleInstalled && !hasActiveManualHeaders()) return Promise.resolve();
  return syncManualHeaderRules();
}

async function persistManualStoreLocal(store) {
  if (!chrome.storage?.local || typeof chrome.storage.local.set !== 'function') return;
  await chrome.storage.local.set({ [MANUAL_STORAGE_KEY]: store });
}

function broadcastPopupMessage(payload) {
  if (typeof chrome.runtime?.sendMessage !== 'function') return;
  try {
    const ret = chrome.runtime.sendMessage(payload);
    if (ret && typeof ret.catch === 'function') ret.catch(() => {});
  } catch {}
}

function requestNativeHeaderOp(type, payload = {}, timeoutMs = 4000) {
  if (!native) return Promise.reject(new Error('Native host unavailable.'));
  const reqId = ++nextHeaderReqId;
  return new Promise((resolve, reject) => {
    const timer = typeof setTimeout === 'function'
      ? setTimeout(() => {
          pendingHeaderReqs.delete(reqId);
          reject(new Error('Native header sync timed out.'));
        }, timeoutMs)
      : 0;
    pendingHeaderReqs.set(reqId, { resolve, reject, timer });
    try {
      send({ type, reqId, ...payload });
    } catch (err) {
      clearTimeout(timer);
      pendingHeaderReqs.delete(reqId);
      reject(err);
    }
  });
}

function clearPendingHeaderReqs(reason) {
  for (const [reqId, pending] of pendingHeaderReqs) {
    clearTimeout(pending.timer);
    pending.reject(new Error(reason || 'Native host disconnected.'));
    pendingHeaderReqs.delete(reqId);
  }
}

function resolveHeaderReqReply(message) {
  const pending = pendingHeaderReqs.get(message.reqId);
  if (!pending) return;
  pendingHeaderReqs.delete(message.reqId);
  clearTimeout(pending.timer);
  if (message.error) pending.reject(new Error(message.error));
  else pending.resolve(message);
}

function markProgrammaticActivation(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  const now = Date.now();
  programmaticActivations.set(tabId, now);
  if (programmaticActivations.size > 64) {
    for (const [id, ts] of programmaticActivations) {
      if (now - ts > PROGRAMMATIC_ACTIVATION_SUPPRESS_MS * 4) programmaticActivations.delete(id);
    }
  }
}

function wasProgrammaticActivation(tabId, now = Date.now()) {
  if (programmaticCreateInFlight > 0) return true;
  const ts = programmaticActivations.get(tabId);
  if (ts === undefined) return false;
  if (now - ts <= PROGRAMMATIC_ACTIVATION_SUPPRESS_MS) return true;
  programmaticActivations.delete(tabId);
  return false;
}

function normalizeManagedTabsLedger(input) {
  const out = { schema: MANAGED_TABS_SCHEMA, version: 1, tabs: {} };
  const rawTabs = input && typeof input === 'object' && input.tabs && typeof input.tabs === 'object' ? input.tabs : null;
  if (!rawTabs) return out;
  for (const [key, item] of Object.entries(rawTabs)) {
    if (!item || typeof item !== 'object') continue;
    const tabId = Number(item.tabId ?? key);
    const taskId = typeof item.taskId === 'string' && item.taskId.trim() ? item.taskId.trim() : '';
    if (!Number.isInteger(tabId) || tabId < 0 || !taskId) continue;
    const lastManualActivatedAt = Number(item.lastManualActivatedAt);
    out.tabs[String(tabId)] = {
      tabId,
      taskId,
      isMain: item.isMain !== false,
      kind: 'auto',
      ...(Number.isInteger(item.windowId) ? { windowId: item.windowId } : {}),
      openedAt: Number.isFinite(Number(item.openedAt)) ? Number(item.openedAt) : Date.now(),
      ...(Number.isFinite(lastManualActivatedAt) && lastManualActivatedAt > 0 ? { lastManualActivatedAt } : {}),
    };
  }
  return out;
}

async function readManagedTabsLedger() {
  if (!chrome.storage?.local || typeof chrome.storage.local.get !== 'function') {
    return normalizeManagedTabsLedger(null);
  }
  const data = await chrome.storage.local.get(MANAGED_TABS_KEY).catch(() => ({}));
  return normalizeManagedTabsLedger(data?.[MANAGED_TABS_KEY]);
}

function mutateManagedTabsLedger(mutator) {
  if (!chrome.storage?.local || typeof chrome.storage.local.get !== 'function' || typeof chrome.storage.local.set !== 'function') {
    return Promise.resolve(normalizeManagedTabsLedger(null));
  }
  const run = async () => {
    const ledger = await readManagedTabsLedger();
    const changed = mutator(ledger);
    if (changed !== false) {
      await chrome.storage.local.set({ [MANAGED_TABS_KEY]: ledger }).catch(() => {});
    }
    return ledger;
  };
  managedTabsChain = managedTabsChain.catch(() => {}).then(run);
  return managedTabsChain;
}

function recordManagedTab({ tabId, taskId, isMain = true, windowId, lastManualActivatedAt }) {
  if (!Number.isInteger(tabId) || tabId < 0 || typeof taskId !== 'string' || !taskId.trim()) {
    return Promise.resolve();
  }
  return mutateManagedTabsLedger(ledger => {
    const existing = ledger.tabs[String(tabId)];
    const prevManualAt = Number(existing?.lastManualActivatedAt);
    const nextManualAt = Number.isFinite(Number(lastManualActivatedAt)) && Number(lastManualActivatedAt) > 0
      ? Number(lastManualActivatedAt)
      : (Number.isFinite(prevManualAt) && prevManualAt > 0 ? prevManualAt : undefined);
    ledger.tabs[String(tabId)] = {
      tabId,
      taskId: taskId.trim(),
      isMain: Boolean(isMain),
      kind: 'auto',
      ...(Number.isInteger(windowId) ? { windowId } : (Number.isInteger(existing?.windowId) ? { windowId: existing.windowId } : {})),
      openedAt: Number.isFinite(Number(existing?.openedAt)) ? Number(existing.openedAt) : Date.now(),
      ...(nextManualAt ? { lastManualActivatedAt: nextManualAt } : {}),
    };
    return true;
  });
}

function recordManualTabActivation(tabId, { windowId, at = Date.now() } = {}) {
  if (!Number.isInteger(tabId) || tabId < 0) return Promise.resolve();
  return mutateManagedTabsLedger(ledger => {
    const existing = ledger.tabs[String(tabId)];
    ledger.tabs[String(tabId)] = {
      tabId,
      taskId: existing?.taskId || '__manual_grace__',
      isMain: existing ? existing.isMain !== false : true,
      kind: 'auto',
      ...(Number.isInteger(windowId) ? { windowId } : (Number.isInteger(existing?.windowId) ? { windowId: existing.windowId } : {})),
      openedAt: Number.isFinite(Number(existing?.openedAt)) ? Number(existing.openedAt) : at,
      lastManualActivatedAt: at,
    };
    return true;
  });
}

function resolveManualActivatedAt(entry, tabInfo, now, graceMs = MANUAL_ACTIVATION_GRACE_MS) {
  const recorded = Number(entry?.lastManualActivatedAt);
  if (Number.isFinite(recorded) && recorded > 0) return recorded;
  // 兼容升级前遗留在 AAP 分组里的旧标签：若当前正处于聚焦且 Chrome lastAccessed 在 5 分钟内，也给予保护
  const accessed = Number(tabInfo?.lastAccessed);
  if (tabInfo?.active === true && Number.isFinite(accessed) && accessed > 0 && (now - accessed) < graceMs) {
    return accessed;
  }
  return 0;
}

function forgetManagedTabs(tabIds) {
  const cleanIds = [...new Set((Array.isArray(tabIds) ? tabIds : [tabIds]).filter(id => Number.isInteger(id) && id >= 0))];
  if (cleanIds.length === 0) return Promise.resolve();
  return mutateManagedTabsLedger(ledger => {
    let changed = false;
    for (const id of cleanIds) {
      if (Object.hasOwn(ledger.tabs, String(id))) {
        delete ledger.tabs[String(id)];
        changed = true;
      }
    }
    return changed;
  });
}

async function ungroupTabsSafely(tabIds) {
  if (typeof chrome.tabs?.ungroup !== 'function') return;
  const cleanIds = [...new Set((Array.isArray(tabIds) ? tabIds : [tabIds]).filter(id => Number.isInteger(id) && id >= 0))];
  if (cleanIds.length === 0) return;
  await chrome.tabs.ungroup(cleanIds.length === 1 ? cleanIds[0] : cleanIds).catch(() => {});
}

async function queryAapGroupTabs() {
  const groupIds = new Set();
  const groupTabs = new Map();
  if (!chrome.tabGroups || typeof chrome.tabGroups.query !== 'function') {
    return { supported: false, groupIds, groupTabs };
  }
  const groups = await chrome.tabGroups.query({ title: GROUP_TITLE }).catch(() => []);
  for (const g of Array.isArray(groups) ? groups : []) {
    if (Number.isInteger(g?.id) && g.id >= 0) groupIds.add(g.id);
  }
  if (groupIds.size > 0 && typeof chrome.tabs?.query === 'function') {
    for (const gid of groupIds) {
      const list = await chrome.tabs.query({ groupId: gid }).catch(() => []);
      for (const t of Array.isArray(list) ? list : []) {
        if (Number.isInteger(t?.id) && t.id >= 0) groupTabs.set(t.id, t);
      }
    }
  }
  return { supported: true, groupIds, groupTabs };
}

function delayMs(ms) {
  if (typeof setTimeout !== 'function') return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 无弹窗防阻塞关闭标签（绕过页面 beforeunload "离开此网站？" 拦截，绝不永久卡死对账链）：
 * 1. 若标签有真实网页且尚未附着 debugger，先短暂附着并开启 Page 域，让 Chrome 把 beforeunload 路由给 CDP 静默 accept；
 * 2. 尝试清理可能已提前弹出的原生弹窗，再执行带超时保护的 chrome.tabs.remove；
 * 3. 若仍被顽固 beforeunload 拦截，通过 CDP Page.crash 销毁阻塞 renderer 后再关闭，彻底根治卡死与弹窗阻塞。
 */
async function forceRemoveTab(tabId, { alreadyAttached = false, skipAttach = false, verifyRemoval = false, url = '' } = {}) {
  if (!Number.isInteger(tabId) || tabId < 0 || typeof chrome.tabs?.remove !== 'function') return false;
  forceClosingTabs.add(tabId);
  let tempAttached = false;
  try {
    let tabUrl = url;
    if (!skipAttach && !tabUrl && typeof chrome.tabs?.get === 'function') {
      const info = await chrome.tabs.get(tabId).catch(() => null);
      if (!info) return true;
      tabUrl = info.url || info.pendingUrl || '';
    }
    const isRealPage = Boolean(tabUrl) && tabUrl !== 'about:blank' && !tabUrl.startsWith('chrome://') && !tabUrl.startsWith('chrome-extension://');
    if (!alreadyAttached && !skipAttach && isRealPage
        && chrome.debugger && typeof chrome.debugger.attach === 'function' && typeof chrome.debugger.sendCommand === 'function') {
      try {
        await chrome.debugger.attach({ tabId }, '1.3');
        tempAttached = true;
      } catch {}
    }
    const hasDebugger = alreadyAttached || tempAttached;
    if (tempAttached) {
      await chrome.debugger.sendCommand({ tabId }, 'Page.enable').catch(() => {});
      await chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    }

    const canTimeGuard = isRealPage && typeof setTimeout === 'function' && typeof clearTimeout === 'function';
    const tryRemove = async () => {
      const removePromise = chrome.tabs.remove(tabId).then(
        () => ({ ok: true }),
        async error => {
          if (typeof chrome.tabs?.get === 'function' && !(await chrome.tabs.get(tabId).catch(() => null))) {
            return { ok: true };
          }
          return { ok: false, error };
        },
      );
      if (!canTimeGuard) return await removePromise;
      let removeTimer = null;
      try {
        return await Promise.race([
          removePromise,
          new Promise(resolve => {
            removeTimer = setTimeout(() => resolve({ ok: false, timedOut: true }), 2500);
          }),
        ]);
      } finally {
        if (removeTimer !== null) clearTimeout(removeTimer);
      }
    };

    const first = await tryRemove();
    if (first.ok && (!verifyRemoval || !isRealPage)) return true;
    const aliveAfterFirst = !first.ok
      || (isRealPage && typeof chrome.tabs?.get === 'function' && Boolean(await chrome.tabs.get(tabId).catch(() => null)));
    if (!aliveAfterFirst) return true;

    // 第一次关闭被 beforeunload 或现存模态弹窗阻塞：尝试静默 accept，仍存活则 Page.crash 销毁阻塞 renderer 再关
    if (isRealPage && hasDebugger && chrome.debugger && typeof chrome.debugger.sendCommand === 'function') {
      await chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      await delayMs(150);
      const aliveAfterAccept = typeof chrome.tabs?.get === 'function'
        ? Boolean(await chrome.tabs.get(tabId).catch(() => null))
        : false;
      if (!aliveAfterAccept) return true;
      await chrome.debugger.sendCommand({ tabId }, 'Page.crash').catch(() => {});
      await delayMs(150);
      const second = await tryRemove();
      if (second.ok) {
        const aliveAfterCrash = typeof chrome.tabs?.get === 'function'
          ? Boolean(await chrome.tabs.get(tabId).catch(() => null))
          : false;
        if (!aliveAfterCrash) return true;
      }
    }
    if (first.error) throw first.error;
    return false;
  } finally {
    if (tempAttached) {
      await chrome.debugger?.detach?.({ tabId }).catch?.(() => {});
    }
    forceClosingTabs.delete(tabId);
  }
}

async function inspectManagedTabsStatus({ now = Date.now(), manualGraceMs = MANUAL_ACTIVATION_GRACE_MS } = {}) {
  const liveTabIds = new Set(collectManagedTabIds());
  const { supported: groupSupported, groupIds, groupTabs } = await queryAapGroupTabs();
  const ledger = await readManagedTabsLedger();
  const residualIds = new Set();
  const protectedIds = new Set();
  for (const [idStr, entry] of Object.entries(ledger.tabs)) {
    const tabId = Number(entry.tabId ?? idStr);
    if (liveTabIds.has(tabId)) continue;
    let info = groupTabs.get(tabId) ?? null;
    if (typeof chrome.tabs?.get === 'function') {
      info = await chrome.tabs.get(tabId).catch(() => null);
      if (!info) continue;
      if (groupSupported && !groupIds.has(info.groupId) && info.url !== 'about:blank') continue;
    }
    residualIds.add(tabId);
    const manualAt = resolveManualActivatedAt(entry, info, now, manualGraceMs);
    if (manualAt > 0 && (now - manualAt) < manualGraceMs) protectedIds.add(tabId);
  }
  for (const [tabId, info] of groupTabs.entries()) {
    if (liveTabIds.has(tabId)) continue;
    residualIds.add(tabId);
    const manualAt = resolveManualActivatedAt(ledger.tabs[String(tabId)], info, now, manualGraceMs);
    if (manualAt > 0 && (now - manualAt) < manualGraceMs) protectedIds.add(tabId);
  }
  return {
    activeTaskCount: tabs.size,
    liveTabCount: liveTabIds.size,
    aapGroupTabCount: groupTabs.size,
    residualTabCount: residualIds.size,
    protectedTabCount: protectedIds.size,
    residualTabIds: [...residualIds].sort((a, b) => a - b),
    protectedTabIds: [...protectedIds].sort((a, b) => a - b),
  };
}

/**
 * 无状态最终一致性对账器（Reconciler）：
 * 仅依赖外部事实源（chrome.storage.local 托管账本、Chrome 原生 tabs/tabGroups/debugger/DNR 状态、Native Host 活跃任务列表），
 * 即使 SW 休眠重启、扩展跨版本热更新或 Native Host 崩溃，也能幂等收敛所有残留副作用：
 * 1) 5 分钟手动激活保护窗：用户手动切到过自动化 Tab 后 5 分钟内不自动清理，直到 5 分钟无手动激活后在下一次自动化任务/周期对账时自动关闭；
 * 2) 关闭已结束/脱管任务的自动打开 Tab（含 AAP 分组内跨版本遗留的过期静默标签）；
 * 3) 释放残留的本扩展 chrome.debugger 附加及 Fetch/Emulation/Header 副作用；
 * 4) 清理孤儿 scoped DNR 规则并同步手动 Header 排除列表。
 */
function reconcileExternalState({
  activeTaskIds,
  forceGroupSweep = false,
  allowOfflineReap = false,
  manualGraceMs = MANUAL_ACTIVATION_GRACE_MS,
  now = Date.now(),
} = {}) {
  const run = async () => {
    await managedTabsChain.catch(() => {});
    const hasAuthoritativeHostList = Array.isArray(activeTaskIds);
    if (hasAuthoritativeHostList) {
      lastKnownHostActiveTaskIds = activeTaskIds.filter(id => typeof id === 'string' && id.trim());
    }
    const canReapTabs = hasAuthoritativeHostList || allowOfflineReap || forceGroupSweep;
    const activeTaskSet = new Set([
      ...tabs.keys(),
      ...(hasAuthoritativeHostList ? activeTaskIds : []),
    ]);
    const liveTabIds = new Set(collectManagedTabIds());
    const { supported: groupSupported, groupIds, groupTabs } = await queryAapGroupTabs();
    const closedTabIds = [];
    const protectedTabIds = [];
    const detachedDebuggers = [];
    const removedDnrRules = [];
    const pruneFromLedger = [];

    // 1. 先检查孤儿 Debugger 归属并清理其页面副作用（若对应标签将在第 2 步关闭，则暂保留 debugger 供 forceRemoveTab 静默绕过 beforeunload）
    const orphanDebuggerTabs = new Set();
    if (chrome.debugger && typeof chrome.debugger.getTargets === 'function') {
      const targets = await chrome.debugger.getTargets().catch(() => []);
      for (const target of Array.isArray(targets) ? targets : []) {
        if (target?.attached !== true || !Number.isInteger(target.tabId) || target.tabId < 0) continue;
        if (liveTabIds.has(target.tabId)) continue;
        let owned = false;
        if (typeof chrome.debugger.sendCommand === 'function') {
          try {
            await chrome.debugger.sendCommand({ tabId: target.tabId }, 'Network.setExtraHTTPHeaders', { headers: {} });
            owned = true;
          } catch {}
        }
        if (owned) {
          await chrome.debugger.sendCommand({ tabId: target.tabId }, 'Page.stopScreencast').catch(() => {});
          await chrome.debugger.sendCommand({ tabId: target.tabId }, 'Fetch.disable').catch(() => {});
          await resetPhone(target.tabId);
          await chrome.debugger.sendCommand({ tabId: target.tabId }, 'Emulation.clearDeviceMetricsOverride').catch(() => {});
          await chrome.debugger.sendCommand({ tabId: target.tabId }, 'Emulation.setEmulatedMedia', { features: [] }).catch(() => {});
          orphanDebuggerTabs.add(target.tabId);
        }
      }
    }

    // 2. 托管 Tab 账本 + AAP 分组跨版本无状态对账（尊重 5 分钟手动激活保护窗）
    const ledger = await readManagedTabsLedger();
    const toRemove = new Map();
    const consideredTabs = new Set();

    for (const [idStr, entry] of Object.entries(ledger.tabs)) {
      const tabId = Number(entry.tabId ?? idStr);
      consideredTabs.add(tabId);
      if (liveTabIds.has(tabId)) continue;
      if (entry.taskId && activeTaskSet.has(entry.taskId)) continue;
      if (entry.taskId === '__aap_group_orphan__' && activeTaskSet.size > 0 && !forceGroupSweep) continue;
      const tabInfo = typeof chrome.tabs?.get === 'function'
        ? await chrome.tabs.get(tabId).catch(() => null)
        : (groupTabs.get(tabId) ?? { id: tabId, groupId: -1, url: '' });
      if (!tabInfo) {
        pruneFromLedger.push(tabId);
        continue;
      }
      const inAapGroup = groupSupported && Number.isInteger(tabInfo.groupId) && groupIds.has(tabInfo.groupId);
      const isBlankUnfinished = tabInfo.url === 'about:blank' || tabInfo.pendingUrl === 'about:blank';
      if (groupSupported && !inAapGroup && !isBlankUnfinished && !orphanDebuggerTabs.has(tabId)) {
        // 用户已将该 Tab 拖出 AAP 分组，或浏览器重启后 tabId 被新普通页复用：解除托管绝不误关
        pruneFromLedger.push(tabId);
        continue;
      }
      if (!forceGroupSweep) {
        const manualAt = resolveManualActivatedAt(entry, tabInfo, now, manualGraceMs);
        if (manualAt > 0 && (now - manualAt) < manualGraceMs) {
          protectedTabIds.push(tabId);
          continue;
        }
      }
      if (canReapTabs) {
        toRemove.set(tabId, tabInfo.url || tabInfo.pendingUrl || '');
      }
    }

    // 跨版本外置兜底：所有位于 AAP 分组内、无活跃任务归属、且最近 5 分钟未手动激活的标签（含老版本升级前历史残留）一并自动收敛
    for (const [tabId, tabInfo] of groupTabs.entries()) {
      if (liveTabIds.has(tabId) || consideredTabs.has(tabId)) continue;
      if (!forceGroupSweep) {
        const manualAt = resolveManualActivatedAt(null, tabInfo, now, manualGraceMs);
        if (manualAt > 0 && (now - manualAt) < manualGraceMs) {
          protectedTabIds.push(tabId);
          continue;
        }
      }
      if (orphanDebuggerTabs.has(tabId) || forceGroupSweep || canReapTabs) {
        toRemove.set(tabId, tabInfo?.url || tabInfo?.pendingUrl || '');
      }
    }

    if (toRemove.size > 0 && typeof chrome.tabs?.remove === 'function') {
      await Promise.all([...toRemove.entries()].map(async ([tabId, url]) => {
        try {
          const closed = await forceRemoveTab(tabId, {
            alreadyAttached: orphanDebuggerTabs.has(tabId),
            verifyRemoval: true,
            url,
          });
          if (closed) {
            closedTabIds.push(tabId);
            pruneFromLedger.push(tabId);
            if (orphanDebuggerTabs.has(tabId)) detachedDebuggers.push(tabId);
          }
        } catch {
          const stillThere = typeof chrome.tabs?.get === 'function'
            ? await chrome.tabs.get(tabId).catch(() => null)
            : null;
          if (!stillThere) {
            pruneFromLedger.push(tabId);
          }
        }
      }));
    }

    // 对未被关闭（如处于 5 分钟手动保护窗或已拖出分组）的孤儿 Debugger 标签执行 detach
    for (const tabId of orphanDebuggerTabs) {
      if (closedTabIds.includes(tabId)) continue;
      if (chrome.debugger && typeof chrome.debugger.detach === 'function') {
        await chrome.debugger.detach({ tabId }).catch(() => {});
        detachedDebuggers.push(tabId);
      }
    }

    if (pruneFromLedger.length > 0) {
      await forgetManagedTabs(pruneFromLedger);
    }

    // 3. DNR Scoped Lane 规则无状态收敛 + 推进 nextScopedRuleId 防止 SW 重启后 ID 冲突
    if (dnr && typeof dnr.getSessionRules === 'function' && typeof dnr.updateSessionRules === 'function') {
      const rules = await dnr.getSessionRules().catch(() => []);
      let maxScopedId = nextScopedRuleId - 1;
      const staleRuleIds = [];
      for (const rule of Array.isArray(rules) ? rules : []) {
        if (!Number.isInteger(rule?.id)) continue;
        if (rule.id >= firstScopedRuleId) {
          if (rule.id > maxScopedId) maxScopedId = rule.id;
          const ruleTabs = Array.isArray(rule.condition?.tabIds) ? rule.condition.tabIds : [];
          const stillOwned = ruleTabs.some(tid => liveTabIds.has(tid));
          if (!stillOwned) staleRuleIds.push(rule.id);
        } else if (rule.id >= MANUAL_RULE_ID && rule.id <= MANUAL_RULE_ID_MAX) {
          activeManualRuleInstalled = true;
        }
      }
      if (maxScopedId >= nextScopedRuleId) nextScopedRuleId = maxScopedId + 1;
      if (staleRuleIds.length > 0) {
        await dnr.updateSessionRules({ removeRuleIds: staleRuleIds }).catch(() => {});
        removedDnrRules.push(...staleRuleIds);
      }
      await syncManualHeaderRulesIfActive().catch(() => {});
    }

    const tabStatus = await inspectManagedTabsStatus({ now, manualGraceMs }).catch(() => ({
      activeTaskCount: tabs.size,
      liveTabCount: liveTabIds.size,
      aapGroupTabCount: 0,
      residualTabCount: 0,
      protectedTabCount: 0,
      residualTabIds: [],
      protectedTabIds: [],
    }));
    broadcastPopupMessage({ type: 'tabs_status_push', status: tabStatus });
    return {
      closedTabIds: closedTabIds.sort((a, b) => a - b),
      protectedTabIds: protectedTabIds.sort((a, b) => a - b),
      detachedDebuggers: detachedDebuggers.sort((a, b) => a - b),
      removedDnrRules: removedDnrRules.sort((a, b) => a - b),
      status: tabStatus,
    };
  };
  reconcileChain = reconcileChain.catch(() => {}).then(run);
  return reconcileChain;
}

// Session rules outlive a service worker restart, but the task map does not.
const scopedRulesReady = (async () => {
  if (!dnr) return false;
  const rules = await dnr.getSessionRules();
  const removeRuleIds = rules.filter(rule => rule.id >= firstScopedRuleId).map(rule => rule.id);
  const staleManualIds = rules.filter(rule => rule.id >= MANUAL_RULE_ID && rule.id <= MANUAL_RULE_ID_MAX).map(rule => rule.id);
  if (staleManualIds.length) activeManualRuleInstalled = true;
  if (removeRuleIds.length) await dnr.updateSessionRules({ removeRuleIds });
  return true;
})().catch(() => false);

const manualHeadersReady = (async () => {
  await scopedRulesReady.catch(() => {});
  if (chrome.storage?.local && typeof chrome.storage.local.get === 'function') {
    const data = await chrome.storage.local.get(MANUAL_STORAGE_KEY).catch(() => ({}));
    if (data && data[MANUAL_STORAGE_KEY]) {
      manualHeaderState.store = normalizeManualStoreLocal(data[MANUAL_STORAGE_KEY]);
      manualHeaderState.provider = manualHeaderState.store.provider || '';
    }
  }
  await syncManualHeaderRules({ forceClean: activeManualRuleInstalled });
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

function matchWildcard(pattern, value) {
  const escaped = String(pattern || '').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp('^' + escaped + '$').test(String(value || ''));
}

function matchUrlPattern(pattern, url) {
  return matchWildcard(pattern, url);
}

function encodeBase64Utf8(str) {
  const bytes = new TextEncoder().encode(String(str ?? ''));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function decodeBase64Utf8(b64) {
  if (typeof b64 !== 'string' || !b64 || typeof atob !== 'function') return '';
  try {
    const bin = atob(b64);
    if (typeof TextDecoder === 'function') {
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
    return bin;
  } catch {
    return '';
  }
}

function extractRequestPostData(request) {
  if (!request) return '';
  if (typeof request.postData === 'string') return request.postData;
  if (Array.isArray(request.postDataEntries) && request.postDataEntries.length > 0) {
    let out = '';
    for (const entry of request.postDataEntries) {
      if (typeof entry?.bytes === 'string') out += decodeBase64Utf8(entry.bytes);
    }
    return out;
  }
  return '';
}

function lowercaseHeaderMap(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || v === null) continue;
    out[k.toLowerCase()] = String(v);
  }
  return out;
}

function jsonSubsetMatch(expected, actual) {
  if (expected === null || typeof expected !== 'object') return actual === expected;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    for (let i = 0; i < expected.length; i++) {
      if (!jsonSubsetMatch(expected[i], actual[i])) return false;
    }
    return true;
  }
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false;
  for (const [key, val] of Object.entries(expected)) {
    if (!Object.prototype.hasOwnProperty.call(actual, key)) return false;
    if (!jsonSubsetMatch(val, actual[key])) return false;
  }
  return true;
}

function matchMockRouteCondition(route, reqUrl, reqMethod, reqHeaders, reqPostData) {
  if (!matchUrlPattern(route.urlPattern, reqUrl)) return false;
  if (route.method && route.method !== reqMethod) return false;
  if (route.requestHeaders) {
    const lowerReq = lowercaseHeaderMap(reqHeaders);
    for (const [headerName, pattern] of Object.entries(route.requestHeaders)) {
      if (!Object.prototype.hasOwnProperty.call(lowerReq, headerName)) return false;
      const actual = lowerReq[headerName];
      if (pattern === '*') continue;
      if (pattern.includes('*')) {
        if (!matchWildcard(pattern, actual)) return false;
      } else if (actual !== pattern) {
        return false;
      }
    }
  }
  const postData = typeof reqPostData === 'string' ? reqPostData : '';
  if (route.requestBodyContains !== undefined && !postData.includes(route.requestBodyContains)) return false;
  if (route.requestBodyRegex !== undefined) {
    try {
      if (!new RegExp(route.requestBodyRegex).test(postData)) return false;
    } catch {
      return false;
    }
  }
  if (route.requestBodyJson !== undefined) {
    try {
      const parsed = JSON.parse(postData);
      if (!jsonSubsetMatch(route.requestBodyJson, parsed)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function buildFetchPatterns(mockRoutes) {
  const seen = new Set();
  const patterns = [];
  const push = (urlPattern, requestStage) => {
    const key = requestStage + '\0' + urlPattern;
    if (seen.has(key)) return;
    seen.add(key);
    patterns.push({ urlPattern, requestStage });
  };
  for (const route of mockRoutes) {
    const stage = route.stage || 'request';
    if (stage === 'request' || stage === 'both') push(route.urlPattern, 'Request');
    if (stage === 'response' || stage === 'both') push(route.urlPattern, 'Response');
  }
  return patterns;
}

const HOP_OR_ENCODING_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding']);
function toCdpResponseHeaders(headers) {
  return Object.entries(headers || {})
    .filter(([name]) => !HOP_OR_ENCODING_HEADERS.has(String(name).toLowerCase()))
    .map(([name, value]) => ({ name, value: String(value) }));
}

function extractUrlOrigin(str) {
  if (typeof str !== 'string' || !str) return '';
  if (typeof URL === 'function') {
    try { return new URL(str).origin; } catch {}
  }
  const m = /^(https?:\/\/[^/?#]+)/i.exec(str.trim());
  return m ? m[1].toLowerCase() : '';
}

function isCrossOriginRequest(reqUrl, reqOrigin) {
  if (typeof reqOrigin !== 'string') return false;
  const origin = reqOrigin.trim();
  if (!origin) return false;
  if (origin === 'null') return true;
  const targetOrigin = extractUrlOrigin(reqUrl);
  const sourceOrigin = extractUrlOrigin(origin);
  return Boolean(targetOrigin && sourceOrigin && targetOrigin !== sourceOrigin);
}

function applyAutoCorsHeaders(headers, reqUrl, rawReqHeaders, autoCors = true) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined || v === null) continue;
    out[k.toLowerCase()] = String(v);
  }
  if (autoCors === false) return out;
  const lowerReq = lowercaseHeaderMap(rawReqHeaders);
  const origin = lowerReq.origin?.trim();
  if (!isCrossOriginRequest(reqUrl, origin)) return out;
  if (!Object.prototype.hasOwnProperty.call(out, 'access-control-allow-origin')) {
    out['access-control-allow-origin'] = origin;
    if (origin !== 'null' && !Object.prototype.hasOwnProperty.call(out, 'access-control-allow-credentials')) {
      out['access-control-allow-credentials'] = 'true';
    }
    const existingVary = out.vary || '';
    const varyParts = existingVary.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    if (!varyParts.includes('origin')) {
      out.vary = existingVary ? `${existingVary}, Origin` : 'Origin';
    }
  }
  return out;
}

function tryBuildCorsPreflight(mockRoutes, reqUrl, reqMethod, rawReqHeaders) {
  if (reqMethod !== 'OPTIONS') return null;
  const lowerReq = lowercaseHeaderMap(rawReqHeaders);
  const origin = lowerReq.origin?.trim();
  const acrm = (lowerReq['access-control-request-method'] || '').trim().toUpperCase();
  if (!acrm || !isCrossOriginRequest(reqUrl, origin)) return null;
  const matched = mockRoutes.find(route => {
    if (route.autoCors === false) return false;
    const stage = route.stage || 'request';
    if (stage === 'response') return false;
    if (!matchUrlPattern(route.urlPattern, reqUrl)) return false;
    if (route.method && route.method !== acrm) return false;
    return true;
  });
  if (!matched) return null;
  const acrh = (lowerReq['access-control-request-headers'] || '').trim();
  const methods = [...new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', acrm])];
  return {
    action: 'fulfill',
    corsPreflight: true,
    status: 204,
    headers: {
      'access-control-allow-origin': origin,
      ...(origin !== 'null' ? { 'access-control-allow-credentials': 'true' } : {}),
      'access-control-allow-methods': methods.join(', '),
      'access-control-allow-headers': acrh || 'content-type, authorization',
      'access-control-max-age': '600',
      vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
    },
    body: '',
    matchedPattern: matched.urlPattern,
  };
}

let nextMockEvalId = 0;
const pendingMockEvals = new Map();
function clearPendingMockEvals(reason) {
  for (const [evalId, pending] of pendingMockEvals) {
    clearTimeout(pending.timer);
    pending.reject(new Error(reason || 'Native host disconnected.'));
    pendingMockEvals.delete(evalId);
  }
}
function resolveMockEvalReply(message) {
  const pending = pendingMockEvals.get(message.evalId);
  if (!pending) return;
  pendingMockEvals.delete(message.evalId);
  clearTimeout(pending.timer);
  if (message.error) pending.reject(new Error(message.error));
  else pending.resolve(message.decision || { action: 'continue' });
}
function evaluateMockWithHost(task, payload, timeoutMs = 3000) {
  if (!native) return Promise.reject(new Error('Native host unavailable.'));
  const evalId = ++nextMockEvalId;
  return new Promise((resolve, reject) => {
    const timer = typeof setTimeout === 'function'
      ? setTimeout(() => {
          pendingMockEvals.delete(evalId);
          reject(new Error('Mock handler evaluation timed out.'));
        }, timeoutMs)
      : 0;
    pendingMockEvals.set(evalId, { resolve, reject, timer });
    try {
      send({ type: 'mock_eval', evalId, task, ...payload });
    } catch (error) {
      clearTimeout(timer);
      pendingMockEvals.delete(evalId);
      reject(error);
    }
  });
}

async function installMockRoutes(target, mockRoutes) {
  const patterns = buildFetchPatterns(mockRoutes);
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
    priority: 100,
    action: { type: 'modifyHeaders', requestHeaders },
    condition: {
      tabIds: [tabId],
      // An implicit resource filter omits main-frame navigation.
      excludedResourceTypes: ['websocket'],
      regexFilter: laneScopedRegex(prefix),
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

async function removeScopedRuleForTab(tab, tabId) {
  if (!tab?.scopedInstalls?.has(tabId)) return;
  const installation = tab.scopedInstalls.get(tabId);
  const [settled] = await Promise.allSettled([installation]);
  if (settled?.status !== 'fulfilled' || !Array.isArray(settled.value) || settled.value.length === 0) {
    if (tab.scopedInstalls.get(tabId) === installation) tab.scopedInstalls.delete(tabId);
    return;
  }
  await dnr.updateSessionRules({ removeRuleIds: settled.value });
  if (tab.scopedInstalls.get(tabId) === installation) tab.scopedInstalls.delete(tabId);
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
    await Promise.all(ids.map(async id => {
      const alreadyAttached = Boolean(tab.attachedTabs?.has(id));
      const closed = await forceRemoveTab(id, {
        alreadyAttached,
        skipAttach: !tab.ready,
      });
      if (!closed) {
        throw new Error(`Could not close task tab ${id}.`);
      }
    }));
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
          const entries = [...tab.scopedInstalls.entries()];
          const installs = await Promise.allSettled(entries.map(([, installation]) => installation));
          const removeRuleIds = [];
          for (const [idx, item] of installs.entries()) {
            if (item.status === 'fulfilled' && Array.isArray(item.value)) {
              removeRuleIds.push(...item.value);
            } else if (tab.scopedInstalls.get(entries[idx][0]) === entries[idx][1]) {
              // 安装本身失败/未完成：记录不再持有规则，直接移除映射；已注册的规则必须走删除确认。
              tab.scopedInstalls.delete(entries[idx][0]);
            }
          }
          if (removeRuleIds.length) {
            await dnr.updateSessionRules({ removeRuleIds });
            const confirmedIds = new Set(removeRuleIds);
            for (const [tid, installation] of [...tab.scopedInstalls.entries()]) {
              const idx = entries.findIndex(([key, inst]) => key === tid && inst === installation);
              if (idx >= 0 && installs[idx].status === 'fulfilled') tab.scopedInstalls.delete(tid);
            }
          }
        } catch {
          // 保留 tab.scopedInstalls 供重试/断连兜底；不得在 DNR 删除未确认前清空记录。
          await removeTaskTabs(tab);
          throw new Error('Could not verify scoped lane rule cleanup.');
        }
      }
      const attachedList = [...(tab.attachedTabs ?? [tab.id])];
      const ownedTabIds = [...new Set([tab.id, ...tab.popups, ...attachedList].filter(id => Number.isInteger(id) && id >= 0))];
      if (tab.userOwned) {
        // 附着的用户已有 Tab（含任务期间打开的子标签）：严禁关闭标签、严禁修改分组或位置、严禁写入托管回收账本；
        // 仅清理本次任务临时挂载的 CDP/Fetch/Emulation/Header/Screencast 副作用后干净 detach。
        if (tab.recording) {
          const stopId = tab.recordingTabId ?? tab.activeTabId ?? tab.id;
          if (stopId !== undefined) {
            await chrome.debugger.sendCommand({ tabId: stopId }, 'Page.stopScreencast').catch(() => {});
          }
          tab.recording = false;
        }
        if (Array.isArray(tab.mockRoutes) && tab.mockRoutes.length > 0) {
          for (const tid of attachedList) {
            await chrome.debugger.sendCommand({ tabId: tid }, 'Fetch.disable').catch(() => {});
          }
        }
        if (tab.deviceMetricsOverrides?.size > 0) {
          for (const tid of attachedList) {
            if (tab.deviceMetricsOverrides.has(tid)) {
              if (tab.deviceMetricsOverrides.get(tid)?.mobile) await resetPhone(tid);
              await chrome.debugger.sendCommand({ tabId: tid }, 'Emulation.clearDeviceMetricsOverride').catch(() => {});
              tab.deviceMetricsOverrides.delete(tid);
            }
          }
        }
        if (tab.laneHeaders && !tab.laneUrlPrefixes) {
          await Promise.allSettled([...tab.children.values()].map(child => child.installing));
          for (const tid of attachedList) {
            await Promise.all([undefined, ...tab.children.keys()].map(async sessionId => {
              await chrome.debugger.sendCommand(sessionTarget(tid, sessionId), 'Network.setExtraHTTPHeaders', { headers: {} }).catch(() => {});
            }));
          }
        }
        for (const tid of attachedList) {
          await chrome.debugger.detach({ tabId: tid }).catch(() => {});
        }
        if (tab.foreground && Number.isInteger(tab.previousActiveTabId) && tab.previousActiveTabId !== tab.id) {
          markProgrammaticActivation(tab.previousActiveTabId);
          await chrome.tabs.update?.(tab.previousActiveTabId, { active: true }).catch?.(() => {});
        }
        return;
      }
      let manualGraceIds = [];
      let manualGraceMap = new Map();
      if (!tab.keepOpen && tab.ready) {
        const ledger = await readManagedTabsLedger();
        const now = Date.now();
        for (const tid of ownedTabIds) {
          const entry = ledger.tabs[String(tid)];
          const manualAt = Number(entry?.lastManualActivatedAt);
          if (Number.isFinite(manualAt) && manualAt > 0 && (now - manualAt) < MANUAL_ACTIVATION_GRACE_MS) {
            manualGraceIds.push(tid);
            manualGraceMap.set(tid, manualAt);
          }
        }
      }
      const keepAnyOnFinish = tab.keepOpen || manualGraceIds.length > 0;
      if (keepAnyOnFinish) {
        const preserveSet = new Set(tab.keepOpen ? ownedTabIds : manualGraceIds);
        const detachTargets = tab.keepOpen ? attachedList : attachedList.filter(tid => preserveSet.has(tid));
        try {
          if (tab.recording) {
            const stopId = tab.recordingTabId ?? tab.activeTabId ?? tab.id;
            if (stopId !== undefined) {
              await chrome.debugger.sendCommand({ tabId: stopId }, 'Page.stopScreencast').catch(() => {});
            }
            tab.recording = false;
          }
          if (Array.isArray(tab.mockRoutes) && tab.mockRoutes.length > 0) {
            for (const tid of detachTargets) {
              await chrome.debugger.sendCommand({ tabId: tid }, 'Fetch.disable').catch(() => {});
            }
          }
          if (tab.deviceMetricsOverrides?.size > 0) {
            for (const tid of detachTargets) {
              if (tab.deviceMetricsOverrides.has(tid)) {
                if (tab.deviceMetricsOverrides.get(tid)?.mobile) await resetPhone(tid);
                await chrome.debugger.sendCommand({ tabId: tid }, 'Emulation.clearDeviceMetricsOverride').catch(() => {});
                tab.deviceMetricsOverrides.delete(tid);
              }
            }
          }
          if (tab.laneHeaders && !tab.laneUrlPrefixes) {
            await Promise.allSettled([...tab.children.values()].map(child => child.installing));
            for (const tid of detachTargets) {
              await Promise.all([undefined, ...tab.children.keys()].map(async sessionId => {
                try {
                  await chrome.debugger.sendCommand(sessionTarget(tid, sessionId), 'Network.setExtraHTTPHeaders', { headers: {} });
                } catch (error) {
                  if (!sessionId || tab.children.has(sessionId) && !sessionGone(error)) throw error;
                }
              }));
            }
          }
          for (const tid of detachTargets) {
            await chrome.debugger.detach({ tabId: tid }).catch(() => {});
          }
          if (tab.keepOpen) {
            await ungroupTabsSafely(ownedTabIds);
            await forgetManagedTabs(ownedTabIds);
            return;
          }
          // 5 分钟内被用户手动激活过的自动标签：断开 CDP 后留在 AAP 分组与账本中，等待 5 分钟窗口过期后由下一次自动化任务/对账自动清理
          const removeIds = ownedTabIds.filter(tid => !preserveSet.has(tid));
          if (removeIds.length > 0) {
            await Promise.all(removeIds.map(id => forceRemoveTab(id, { alreadyAttached: Boolean(tab.attachedTabs?.has(id)) }).catch(() => {})));
            await forgetManagedTabs(removeIds);
          }
          for (const tid of manualGraceIds) {
            await recordManagedTab({
              tabId: tid,
              taskId: '__manual_grace__',
              isMain: tid === tab.id,
              windowId: tab.windowId,
              lastManualActivatedAt: manualGraceMap.get(tid),
            });
          }
          return;
        } catch (error) {
          if (!tab.laneHeaders) throw error;
          await removeTaskTabs(tab);
          await forgetManagedTabs(ownedTabIds);
          throw new Error('Could not verify lane header cleanup before keeping the task tab.');
        }
      }
      if (Array.isArray(tab.mockRoutes) && tab.mockRoutes.length > 0) {
        const disableIds = [...new Set([tab.id, ...tab.popups, ...(tab.attachedTabs ?? [])]
          .filter(id => Number.isInteger(id) && id >= 0))];
        for (const tid of disableIds) {
          await chrome.debugger.sendCommand({ tabId: tid }, 'Fetch.disable').catch(() => {});
        }
      }
      await removeTaskTabs(tab);
      await forgetManagedTabs(ownedTabIds);
      if (tab.foreground && Number.isInteger(tab.previousActiveTabId) && tab.previousActiveTabId !== tab.id) {
        markProgrammaticActivation(tab.previousActiveTabId);
        await chrome.tabs.update?.(tab.previousActiveTabId, { active: true }).catch?.(() => {});
      }
    } finally {
      tabs.delete(task);
      await syncManualHeaderRulesIfActive().catch(() => {});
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
  let nextEnrollmentAt = 0;
  let headlessAutoApproved = false;
  handshake = new Promise(resolve => {
    port.onMessage.addListener(message => {
      if (message.type === 'status') {
        reconnectAttempt = 0;
        lastDisconnectAt = 0;
        state = message;
        if (Array.isArray(message.activeTaskIds)) {
          void reconcileExternalState({ activeTaskIds: message.activeTaskIds }).catch(() => {});
        }
        const initial = nextEnrollmentAt === 0;
        if (initial || message.canUnpair) nextEnrollmentAt = Infinity;
        if ((initial || Date.now() >= nextEnrollmentAt) && message.canApproveCurrent && !message.canUnpair && native === port) {
          // A later status heartbeat retries a transient enrollment failure with the same identity.
          nextEnrollmentAt = Date.now() + 15_000;
          void identity().then(async data => {
            if (data.autoPairDisabled || (data.token && !data.pendingPair)) {
              nextEnrollmentAt = Infinity;
              return resolve();
            }
            data.token ??= randomKey();
            data.pendingPair = true;
            const profileMarker = crypto.randomUUID();
            await chrome.storage.local.set({ identity: data, profileMarker });
            if (native === port) port.postMessage({ type: 'approve_current', ...data, profileMarker });
          }).catch(() => resolve());
          return;
        }
        if (message.canUnpair) {
          void identity().then(async data => {
            if (!data.pendingPair) return;
            delete data.pendingPair;
            await chrome.storage.local.set({ identity: data });
          }).catch(() => {});
        }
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
      } else if (message.type === 'reconcile_tabs') {
        void reconcileExternalState({
          activeTaskIds: Array.isArray(message.activeTaskIds) ? message.activeTaskIds : [],
          forceGroupSweep: message.forceGroupSweep === true,
        }).catch(() => {});
      } else if (message.type === 'request') void respond(port, message);
      else if (message.type === 'mock_eval_reply') resolveMockEvalReply(message);
      else if (message.type === 'header_profiles_reply') resolveHeaderReqReply(message);
      else if (message.type === 'mcp_active_headers') {
        manualHeaderState.activeTasks = Array.isArray(message.tasks) ? message.tasks : [];
        broadcastPopupMessage({ type: 'mcp_active_push', activeTasks: manualHeaderState.activeTasks });
      } else if (message.type === 'header_profiles_updated') {
        void (async () => {
          await manualHeadersReady;
          const remoteProvider = typeof message.provider === 'string' ? message.provider.trim() : '';
          const remoteStore = normalizeManualStoreLocal(message.store, remoteProvider);
          const localStore = manualHeaderState.store;
          const isInitialMigration = !localStore.provider
            && localStore.profiles.length > 0
            && remoteStore.profiles.length === 0
            && !remoteStore.updatedAt;
          if (Array.isArray(message.activeTasks)) {
            manualHeaderState.activeTasks = message.activeTasks;
          }
          if (isInitialMigration && native === port) {
            const migrated = normalizeManualStoreLocal({ ...localStore, provider: remoteProvider }, remoteProvider);
            manualHeaderState.provider = remoteProvider;
            manualHeaderState.store = migrated;
            await persistManualStoreLocal(migrated).catch(() => {});
            await syncManualHeaderRules().catch(() => {});
            void requestNativeHeaderOp('header_profiles_save', { store: migrated }).then(reply => {
              if (reply?.store) {
                manualHeaderState.store = normalizeManualStoreLocal(reply.store, remoteProvider);
                return persistManualStoreLocal(manualHeaderState.store);
              }
            }).catch(() => {});
          } else {
            manualHeaderState.provider = remoteProvider;
            manualHeaderState.store = remoteStore;
            await persistManualStoreLocal(remoteStore).catch(() => {});
            await syncManualHeaderRules().catch(() => {});
          }
          broadcastPopupMessage({
            type: 'headers_state_push',
            provider: manualHeaderState.provider,
            store: manualHeaderState.store,
            activeTasks: manualHeaderState.activeTasks,
          });
        })();
      }
    });
    port.onDisconnect.addListener(() => {
      if (native !== port) return;
      native = undefined;
      lastDisconnectAt = Date.now();
      clearPendingMockEvals('Native host disconnected.');
      clearPendingHeaderReqs('Native host disconnected.');
      manualHeaderState.activeTasks = [];
      state = { message: chrome.runtime.lastError?.message || '本机 AAP 已断开。' };
      const closingTasks = [...tabs.keys()].map(task => closeTab(task).catch(() => {}));
      void Promise.allSettled(closingTasks)
        .then(() => manualSyncChain.catch(() => {}))
        .then(() => purgeResidualScopedRules())
        .catch(() => {});
      resolve();
      // 断连后只靠 30 秒的 alarm 重连太慢：宿主正在等的命令会挂起到超时。
      // 这里主动退避重连，把"服务端重启/扩展重载"的恢复时间从最坏 30 秒压到数百毫秒。
      scheduleReconnect();
    });
    void Promise.all([identity(), scopedRulesReady]).then(([data, scopedLanes]) => {
      if (native === port) port.postMessage({
        type: 'hello', ...data,
        laneHeaders: true, mockRoutes: true, mockRouteHandlers: true, foreground: true, multiTab: true, dialogs: true, downloadEvents: true, headerProfiles: true, tabReconciler: true, attachExistingTab: true,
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
  if (reconnectAttempt >= RECONNECT_DELAYS_MS.length) {
    if (!native && tabs.size === 0) {
      void reconcileExternalState({ activeTaskIds: [], allowOfflineReap: true }).catch(() => {});
    }
    return;
  }
  const delay = RECONNECT_DELAYS_MS[reconnectAttempt];
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (native) return;
    try {
      void connect();
    } catch {
      // connectNative 同步抛错时也要继续排下一次
    }
    if (!native && reconnectAttempt < RECONNECT_DELAYS_MS.length) scheduleReconnect();
  }, delay);
}

async function attachTaskTab(tab, tabId) {
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (error) {
    if (tab.userOwned && /another debugger is already attached/i.test(String(error?.message || error))) {
      throw new Error(`ATTACH_TAB_BUSY: Another debugger (e.g. Chrome DevTools) is already attached to tab ${tabId}. Close DevTools on that tab and retry.`);
    }
    throw error;
  }
  tab.attachedTabs.add(tabId);
  tab.networkEnabledTabs ??= new Set();
  await chrome.debugger.sendCommand({ tabId }, 'Page.enable').catch(() => {});
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable').catch(() => {});
  const networkEnabled = await chrome.debugger.sendCommand({ tabId }, 'Network.enable').then(() => true, () => false);
  if (networkEnabled) tab.networkEnabledTabs.add(tabId);
  else tab.networkEnabledTabs.delete(tabId);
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

// Only expose fixed DevTools phone presets to task tabs. Arbitrary UA strings stay blocked.
async function applyPhoneIdentity(tabId, preset) {
  const target = { tabId };
  if (preset === 'reset') {
    await chrome.debugger.sendCommand(target, 'Emulation.setUserAgentOverride', { userAgent: '' });
    return;
  }
  if (!['android', 'ios'].includes(preset)) throw new Error('Unknown mobile platform');
  const ios = preset === 'ios';
  const major = globalThis.navigator?.userAgent?.match(/Chrome\/(\d+)/)?.[1] || '125';
  const userAgent = ios
    ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
    : 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + major + '.0.0.0 Mobile Safari/537.36';
  await chrome.debugger.sendCommand(target, 'Emulation.setUserAgentOverride', {
    userAgent, platform: ios ? 'iPhone' : 'Linux armv8l',
    userAgentMetadata: {
      platform: ios ? 'iOS' : 'Android', platformVersion: ios ? '17.5.0' : '14.0.0',
      architecture: 'arm', model: ios ? 'iPhone' : 'Pixel 8', mobile: true,
      brands: ios ? [] : [{ brand: 'Chromium', version: major }],
    },
  });
}

async function resetPhone(tabId) {
  await chrome.debugger.sendCommand({ tabId }, 'Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});
  await applyPhoneIdentity(tabId, 'reset').catch(() => {});
}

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
async function nudgeFrameForCapture(target, method, params, tab, targetTabId) {
  if (method !== 'Page.captureScreenshot') return null;
  // A one-pixel nudge changes responsive breakpoints and adds DPR pixels to mobile evidence.
  if (tab?.deviceMetricsOverrides?.get(targetTabId)?.mobile) return null;
  // 录屏期间 Page.startScreencast 已在持续拉取合成器帧；此时再改设备度量 (+1px) 会触发页面水平重排抖动，
  // 并在 screencast 流中混入分辨率突变帧（如 1920x1080 -> 1280x720 -> 1920x1080），必须跳过。
  if (tab?.recording && (tab.recordingTabId === undefined || tab.recordingTabId === targetTabId)) return null;
  const requested = params?.clip;
  // 有 clip/captureBeyondViewport 时视口尺寸已经被调用方显式覆盖，再动度量会改变结果，跳过。
  if (requested || params?.captureBeyondViewport) return null;
  let tabInfo = null;
  if (typeof chrome.tabs?.get === 'function' && Number.isInteger(targetTabId)) {
    tabInfo = await chrome.tabs.get(targetTabId).catch(() => null);
  }
  // 前台可见标签页的合成器本就持续出帧，无需改设备度量触发重排（避免视觉闪烁与 1px 宽度畸变）。
  if (tabInfo?.active === true) {
    let win = null;
    if (Number.isInteger(tabInfo.windowId) && typeof chrome.windows?.get === 'function') {
      win = await chrome.windows.get(tabInfo.windowId).catch(() => null);
    }
    if (!win || win.state !== 'minimized') return null;
  }
  const origin = await chrome.debugger.sendCommand(target, 'Page.getLayoutMetrics').catch(() => null);
  const viewport = origin?.cssVisualViewport;
  if (!viewport || !(viewport.clientWidth > 0) || !(viewport.clientHeight > 0)) return null;
  const savedOverride = tab?.deviceMetricsOverrides?.get?.(targetTabId) || null;
  const unzoomed = !viewport.zoom || Math.abs(viewport.zoom - 1) < 0.01;
  const scrollbarGapW = Number.isFinite(tabInfo?.width) ? tabInfo.width - viewport.clientWidth : 0;
  const scrollbarGapH = Number.isFinite(tabInfo?.height) ? tabInfo.height - viewport.clientHeight : 0;
  const naturalWidth = unzoomed && scrollbarGapW > 0 && scrollbarGapW <= 24 ? tabInfo.width : viewport.clientWidth;
  const naturalHeight = unzoomed && scrollbarGapH > 0 && scrollbarGapH <= 24 ? tabInfo.height : viewport.clientHeight;
  const width = Math.max(1, Math.round(savedOverride?.width ?? naturalWidth));
  const height = Math.max(1, Math.round(savedOverride?.height ?? naturalHeight));
  // CDP Page.getLayoutMetrics 不返回 devicePixelRatio；未显式覆写时传 0（CDP 约定 0 表示沿用宿主真实 DPR，
  // 避免在 125%/150%/200% HiDPI 屏幕上把截图强行降级为 1x）。
  const rawDpr = savedOverride?.deviceScaleFactor ?? origin.cssDevicePixelRatio;
  const deviceScaleFactor = typeof rawDpr === 'number' && Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 0;
  const mobile = Boolean(savedOverride?.mobile);
  const baseMetrics = savedOverride
    ? { ...savedOverride, width, height, deviceScaleFactor, mobile }
    : { width, height, deviceScaleFactor, mobile };
  // 多 1px 再还原：合成器只要看到度量变化就会重绘一帧；还原时若原本未设置自定义 override 则彻底 clear，避免锁死桌面视口。
  await chrome.debugger.sendCommand(target, 'Emulation.setDeviceMetricsOverride', { ...baseMetrics, width: width + 1 })
    .catch(() => {});
  return async () => {
    if (savedOverride) {
      await chrome.debugger.sendCommand(target, 'Emulation.setDeviceMetricsOverride', savedOverride).catch(() => {});
    } else {
      await chrome.debugger.sendCommand(target, 'Emulation.clearDeviceMetricsOverride').catch(() => {});
    }
  };
}
async function respond(port, { id, op, task, method, params, sessionId, keepOpen, laneHeaders, laneUrlPrefixes, mockRoutes, extensionEvents, foreground, dialogPolicy, downloadDir, attachTab, tabId: requestedTabId, url: requestedUrl, action, promptText, strictContext, quality: requestedQuality, maxWidth: requestedMaxWidth, maxHeight: requestedMaxHeight, activeTaskIds: requestedActiveTaskIds, forceGroupSweep }) {
  try {
    let result = {};
    if (op === 'list_browser_tabs') {
      result = await queryBrowserTabsSnapshot();
    } else if (op === 'open') {
      if (tabs.has(task)) throw new Error('Task tab already exists');
      validateWorkerLaneInput(laneHeaders, laneUrlPrefixes);
      if (laneUrlPrefixes !== undefined && (!laneHeaders || Object.keys(laneHeaders).length === 0)) {
        throw new Error('Scoped lane headers require laneHeaders.');
      }
      const isForeground = foreground === true;
      const isAttachExisting = Boolean(attachTab && typeof attachTab === 'object');
      const tab = {
        children: new Map(),
        popups: new Set(),
        attachedTabs: new Set(),
        deviceMetricsOverrides: new Map(),
        laneHeaders,
        laneUrlPrefixes,
        scopedInstalls: new Map(),
        mockRoutes,
        extensionEvents: extensionEvents === true,
        requestCache: new Map(),
        foreground: isForeground,
        userOwned: isAttachExisting,
        attachedTabMeta: null,
        dialogPolicy: dialogPolicy === 'dismiss' ? 'dismiss' : 'accept',
        nextDialog: null,
        dialogSeq: 0,
        documentEpoch: 0,
        downloadDir: typeof downloadDir === 'string' && downloadDir ? downloadDir : undefined,
        pendingDownloads: [],
        startedAt: Date.now(),
        previousActiveTabId: undefined,
        activeTabId: undefined,
      };
      tabs.set(task, tab);
      keepServiceWorkerAlive();
      const requireActive = () => {
        if (native !== port || tab.closing || tabs.get(task) !== tab) throw new Error('The task tab was closed before opening.');
      };
      tab.created = (async () => {
        if (isAttachExisting) {
          const target = await resolveAttachTargetTab(attachTab);
          requireActive();
          const windowId = target.windowId;
          tab.windowId = windowId;
          if (isForeground && Number.isInteger(windowId) && windowId >= 0) {
            const win = typeof chrome.windows?.get === 'function'
              ? await chrome.windows.get(windowId).catch(() => null)
              : null;
            if (win?.state === 'minimized' && typeof chrome.windows?.update === 'function') {
              await chrome.windows.update(windowId, { state: 'normal', focused: true }).catch?.(() => {});
            }
            if (typeof chrome.tabs?.query === 'function') {
              const activeTabs = await chrome.tabs.query({ windowId, active: true }).catch(() => []);
              if (activeTabs?.[0]?.id !== undefined && activeTabs[0].id !== target.tabId) {
                tab.previousActiveTabId = activeTabs[0].id;
              }
            }
            markProgrammaticActivation(target.tabId);
            await chrome.tabs.update?.(target.tabId, { active: true }).catch?.(() => {});
          }
          tab.id = target.tabId;
          tab.activeTabId = target.tabId;
          tab.attachedTabMeta = {
            tabId: target.tabId,
            windowId: target.windowId,
            index: target.index,
            active: target.active,
            title: target.title,
            url: target.url,
            groupId: target.groupId,
            ...(target.groupTitle ? { groupTitle: target.groupTitle } : {}),
            userOwned: true,
          };
          return windowId;
        }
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
        let opened;
        if (isForeground) programmaticCreateInFlight += 1;
        try {
          opened = await chrome.tabs.create({ windowId, url: 'about:blank', active: isForeground });
          if (isForeground && opened?.id !== undefined) markProgrammaticActivation(opened.id);
        } finally {
          if (isForeground) programmaticCreateInFlight = Math.max(0, programmaticCreateInFlight - 1);
        }
        tab.id = opened.id;
        tab.activeTabId = opened.id;
        void recordManagedTab({ tabId: opened.id, taskId: task, isMain: true, windowId });
        return windowId;
      })();
      try {
        const windowId = await tab.created;
        const tabId = tab.id;
        requireActive();
        await syncManualHeaderRulesIfActive();
        requireActive();
        if (!tab.userOwned) {
          await groupTaskTab(tabId, windowId);
          requireActive();
        }
        await attachTaskTab(tab, tabId);
        requireActive();
        const { targetInfo } = await chrome.debugger.sendCommand({ tabId }, 'Target.getTargetInfo');
        requireActive();
        tab.ready = true;
        // 每次新自动化任务启动时触发一次 5 分钟手动激活窗口检查，自动清理已超过 5 分钟未手动激活的闲置 AAP 标签
        if (Array.isArray(requestedActiveTaskIds)) {
          void reconcileExternalState({ activeTaskIds: requestedActiveTaskIds }).catch(() => {});
        }
        result = {
          targetInfo,
          networkObserved: Boolean(tab.networkEnabledTabs?.has(tabId)),
          ...(tab.attachedTabMeta ? { attachedTab: tab.attachedTabMeta } : {}),
        };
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
        markProgrammaticActivation(targetTabId);
        await chrome.tabs.update?.(targetTabId, { active: true }).catch?.(() => {});
      }
      result = {
        tabId: targetTabId,
        url: info.url || info.pendingUrl || '',
        title: info.title || '',
        networkObserved: Boolean(tab.networkEnabledTabs?.has(targetTabId)),
      };
    } else if (op === 'start_recording') {
      const tab = tabs.get(task);
      if (!tab || tab.closing || tab.id === undefined) throw new Error('Task tab session is unavailable');
      const targetTabId = tab.activeTabId ?? tab.id;
      const scQuality = Number.isFinite(Number(requestedQuality)) ? Math.max(40, Math.min(100, Math.round(Number(requestedQuality)))) : 92;
      const scMaxWidth = Number.isFinite(Number(requestedMaxWidth)) ? Math.max(320, Math.min(3840, Math.round(Number(requestedMaxWidth)))) : 1920;
      const scMaxHeight = Number.isFinite(Number(requestedMaxHeight)) ? Math.max(240, Math.min(2160, Math.round(Number(requestedMaxHeight)))) : 1080;
      const scParams = {
        format: 'jpeg',
        quality: scQuality,
        maxWidth: scMaxWidth,
        maxHeight: scMaxHeight,
        everyNthFrame: 1,
      };
      tab.recording = true;
      tab.recordingTabId = targetTabId;
      tab.recordingParams = scParams;
      await chrome.debugger.sendCommand({ tabId: targetTabId }, 'Page.startScreencast', scParams);
      result = { ok: true, tabId: targetTabId, quality: scQuality, maxWidth: scMaxWidth, maxHeight: scMaxHeight };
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
      let childUrl = '';
      if (requestedUrl !== undefined && requestedUrl !== null) {
        const candidate = String(requestedUrl).trim();
        if (candidate) {
          const { attachable, reason } = classifyAttachableUrl(candidate);
          if (!attachable) throw new Error('Invalid child tab URL: ' + (reason || 'invalid_url'));
          childUrl = candidate;
        }
      }
      const deferNavForRules = Boolean(tab.laneUrlPrefixes) || ((!tab.userOwned || Boolean(tab.laneHeaders)) && hasActiveManualHeaders());
      const activateChild = Boolean(tab.foreground);
      let created;
      if (activateChild) programmaticCreateInFlight += 1;
      try {
        created = await chrome.tabs.create({
          windowId: mainInfo.windowId,
          url: deferNavForRules ? 'about:blank' : childUrl || 'about:blank',
          active: activateChild,
          openerTabId: tab.id,
        });
        if (activateChild && created?.id !== undefined) markProgrammaticActivation(created.id);
      } finally {
        if (activateChild) programmaticCreateInFlight = Math.max(0, programmaticCreateInFlight - 1);
      }
      if (created?.id === undefined) throw new Error('Could not open child tab.');
      tab.popups.add(created.id);
      if (!tab.userOwned) {
        void recordManagedTab({ tabId: created.id, taskId: task, isMain: false, windowId: created.windowId ?? mainInfo.windowId });
        if (created.windowId !== undefined) void groupTaskTab(created.id, created.windowId);
      }
      let opened = created;
      if (deferNavForRules) {
        try {
          await syncManualHeaderRulesIfActive();
          if (tab.laneUrlPrefixes) await installScopedLaneHeaders(tab, created.id);
          if (tab.closing) throw new Error('The scoped lane task is closing.');
          if (childUrl) opened = await chrome.tabs.update(created.id, { url: childUrl });
        } catch (error) {
          tab.popups.delete(created.id);
          tab.attachedTabs?.delete(created.id);
          tab.networkEnabledTabs?.delete(created.id);
          await removeScopedRuleForTab(tab, created.id).catch(() => {});
          await syncManualHeaderRulesIfActive().catch(() => {});
          await chrome.tabs.remove(created.id).catch(() => {});
          throw error;
        }
      }
      result = {
        tabId: created.id,
        url: opened?.url || opened?.pendingUrl || childUrl || '',
        title: opened?.title || '',
        networkObserved: Boolean(tab.networkEnabledTabs?.has(created.id)),
      };
    } else if (op === 'set_dialog_handler') {
      const tab = tabs.get(task);
      if (!tab || tab.closing) throw new Error('Task tab session is unavailable');
      const targetTabId = tab.activeTabId ?? tab.id;
      tab.nextDialog = {
        accept: action !== 'dismiss',
        ...(promptText !== undefined ? { promptText: String(promptText) } : {}),
        ...(targetTabId !== undefined ? { tabId: targetTabId } : {}),
        documentEpoch: tab.documentEpoch || 0,
      };
      result = { ok: true, nextDialog: tab.nextDialog };
    } else if (op === 'command') {
      const tab = tabs.get(task);
      if (!tab || tab.closing || sessionId && !tab.children.has(sessionId)) throw new Error('Task tab session is unavailable');
      if ((!allowed.test(method) && !allowedNetworkMethods.has(method)
          && !(tab.extensionEvents && method.startsWith('Fetch.'))) || denied.has(method)) {
        throw new Error('Command unavailable in this task tab: ' + method);
      }
      const targetTabId = tab.activeTabId ?? tab.id;
      if (method === 'Emulation.setAAPMobilePlatform') {
        if (sessionId) throw new Error('Mobile mode requires a top-level task tab');
        await applyPhoneIdentity(targetTabId, params?.preset);
        result = {};
      } else if ((method !== 'Page.bringToFront' || tab.foreground)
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
          if (strictContext === true) {
            throw new Error(`STRICT_CONTEXT_MISMATCH: Cannot evaluate contextId ${cmdParams.contextId} on switched tab ${targetTabId}.`);
          }
          delete cmdParams.contextId;
        }
        try {
          const restoreFrame = await nudgeFrameForCapture(sessionTarget(targetTabId, sessionId), method, cmdParams, tab, targetTabId).catch(() => null);
          try {
            result = await chrome.debugger.sendCommand(sessionTarget(targetTabId, sessionId), method, cmdParams);
            if (!sessionId && method === 'Emulation.setDeviceMetricsOverride' && cmdParams.width > 0 && cmdParams.height > 0) {
              tab.deviceMetricsOverrides?.set(targetTabId, { ...cmdParams });
            } else if (!sessionId && method === 'Emulation.clearDeviceMetricsOverride') {
              tab.deviceMetricsOverrides?.delete(targetTabId);
            }
          } finally {
            if (restoreFrame) await restoreFrame();
          }
        } catch (cmdErr) {
          if (strictContext !== true && cmdParams.contextId !== undefined && /Cannot find context with specified id/i.test(String(cmdErr?.message || cmdErr))) {
            delete cmdParams.contextId;
            result = await chrome.debugger.sendCommand(sessionTarget(targetTabId, sessionId), method, cmdParams);
          } else {
            throw cmdErr;
          }
        }
      }
    } else if (op === 'sweep_tabs') {
      result = await reconcileExternalState({
        activeTaskIds: Array.isArray(requestedActiveTaskIds) ? requestedActiveTaskIds : [],
        forceGroupSweep: forceGroupSweep === true,
      });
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

async function purgeResidualScopedRules({ retries = 3 } = {}) {
  if (!dnr || typeof dnr.getSessionRules !== 'function' || typeof dnr.updateSessionRules !== 'function') return true;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const rules = await dnr.getSessionRules().catch(() => []);
    const liveTabIds = new Set(collectManagedTabIds());
    const staleRuleIds = (Array.isArray(rules) ? rules : [])
      .filter(rule => Number.isInteger(rule?.id) && rule.id >= firstScopedRuleId)
      .filter(rule => {
        const ruleTabs = Array.isArray(rule.condition?.tabIds) ? rule.condition.tabIds : [];
        return !ruleTabs.some(tid => liveTabIds.has(tid));
      })
      .map(rule => rule.id);
    if (staleRuleIds.length === 0) return true;
    try {
      await dnr.updateSessionRules({ removeRuleIds: staleRuleIds });
    } catch {}
  }
  const remaining = await dnr.getSessionRules().catch(() => []);
  const liveTabIds = new Set(collectManagedTabIds());
  return !(Array.isArray(remaining) ? remaining : []).some(rule => Number.isInteger(rule?.id)
    && rule.id >= firstScopedRuleId
    && !(Array.isArray(rule.condition?.tabIds) ? rule.condition.tabIds : []).some(tid => liveTabIds.has(tid)));
}
async function retryScopedInstalls(tab, { attempts = 3 } = {}) {
  if (!tab?.scopedInstalls?.size) return true;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const entries = [...tab.scopedInstalls.entries()];
    const installs = await Promise.allSettled(entries.map(([, installation]) => installation));
    const removeRuleIds = installs.flatMap(item => item.status === 'fulfilled' && Array.isArray(item.value) ? item.value : []);
    if (removeRuleIds.length === 0) {
      for (const [tid] of entries) tab.scopedInstalls.delete(tid);
      return true;
    }
    try {
      await dnr.updateSessionRules({ removeRuleIds });
      for (const [tid, installation] of entries) {
        if (tab.scopedInstalls.get(tid) === installation) tab.scopedInstalls.delete(tid);
      }
    } catch {}
  }
  return tab.scopedInstalls.size === 0;
}
function reportDetached(task, reason = 'unknown') {
  const port = native;
  const tab = tabs.get(task);
  void (async () => {
    let cleanupVerified = true;
    try {
      await closeTab(task);
    } catch {
      const retried = await retryScopedInstalls(tab).catch(() => false);
      const purged = await purgeResidualScopedRules().catch(() => false);
      cleanupVerified = retried && purged;
    }
    if (!cleanupVerified) {
      const purged = await purgeResidualScopedRules().catch(() => false);
      cleanupVerified = purged && await retryScopedInstalls(tab).catch(() => false);
    }
    if (native === port) send({ type: 'detached', task, reason, ...(cleanupVerified ? {} : { cleanupUnverified: true }) });
  })();
}

function forgetChild(tab, sessionId) {
  tab.children.delete(sessionId);
  for (const [id, child] of tab.children) if (child.parent === sessionId) forgetChild(tab, id);
}

function withoutLaneHeaders(headers, laneHeaders) {
  const laneNames = new Set(Object.keys(laneHeaders || {}).map(name => name.toLowerCase()));
  return Object.fromEntries(Object.entries(headers || {}).filter(([name]) => !laneNames.has(String(name).toLowerCase())));
}

chrome.debugger.onEvent.addListener(({ tabId, sessionId }, method, params) => {
  if (method === 'Page.javascriptDialogOpening' && forceClosingTabs.has(tabId)) {
    const target = sessionTarget(tabId, sessionId);
    void chrome.debugger.sendCommand(target, 'Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    return;
  }
  for (const [task, tab] of tabs) {
    const belongsToTask = tab.id === tabId || tab.attachedTabs?.has(tabId);
    if (!belongsToTask) continue;
    if (method === 'Page.screencastFrame') {
      const target = sessionTarget(tabId, sessionId);
      void chrome.debugger.sendCommand(target, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
      if (tab.recording && typeof params.data === 'string' && params.data.length > 0 && params.data.length < 4_000_000) {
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
    if (method === 'Page.frameNavigated' && !params?.frame?.parentId) {
      tab.documentEpoch = (tab.documentEpoch || 0) + 1;
    }
    if (method === 'Page.javascriptDialogOpening') {
      const target = sessionTarget(tabId, sessionId);
      const dialogSeq = (tab.dialogSeq = (tab.dialogSeq || 0) + 1);
      const currentEpoch = tab.documentEpoch || 0;
      const isBeforeUnloadOnClose = params?.type === 'beforeunload' && Boolean(tab.closing);
      const matchesPreset = Boolean(
        tab.nextDialog
        && (tab.nextDialog.tabId === undefined || tab.nextDialog.tabId === tabId)
        && (tab.nextDialog.documentEpoch === undefined || tab.nextDialog.documentEpoch === currentEpoch),
      );
      const handler = isBeforeUnloadOnClose
        ? { accept: true }
        : (matchesPreset ? tab.nextDialog : { accept: tab.dialogPolicy !== 'dismiss' });
      if (!isBeforeUnloadOnClose && matchesPreset) tab.nextDialog = null;
      const handleParams = {
        accept: handler.accept !== false,
        ...(handler.promptText !== undefined ? { promptText: handler.promptText } : {}),
      };
      const dialogPayload = {
        dialogSeq,
        tabId,
        documentEpoch: currentEpoch,
        type: params?.type || 'alert',
        message: String(params?.message || '').slice(0, 500),
        defaultPrompt: params?.defaultPrompt || '',
        url: String(params?.url || '').slice(0, 300),
        handledAction: handleParams.accept ? 'accept' : 'dismiss',
        ...(handleParams.promptText !== undefined ? { promptText: handleParams.promptText } : {}),
      };
      send({
        type: 'event',
        task,
        sessionId,
        method: 'AAP.dialogOpening',
        params: dialogPayload,
      });
      Promise.resolve(chrome.debugger.sendCommand(target, 'Page.handleJavaScriptDialog', handleParams)).then(
        () => {
          send({
            type: 'event',
            task,
            sessionId,
            method: 'AAP.dialogHandled',
            params: dialogPayload,
          });
        },
        err => {
          send({
            type: 'event',
            task,
            sessionId,
            method: 'AAP.dialogFailed',
            params: {
              ...dialogPayload,
              error: String(err?.message || err || 'handleJavaScriptDialog failed').slice(0, 300),
            },
          });
        },
      );
      break;
    }
    if (method === 'Fetch.requestPaused' && Array.isArray(tab.mockRoutes) && tab.mockRoutes.length > 0) {
      const target = sessionTarget(tabId, sessionId);
      const phase = (params.responseStatusCode !== undefined || params.responseErrorReason !== undefined) ? 'response' : 'request';
      const reqUrl = params.request?.url || '';
      const reqMethod = String(params.request?.method || 'GET').toUpperCase();
      const rawReqHeaders = params.request?.headers || {};
      let reqPostData = extractRequestPostData(params.request);

      const hasResponsePhaseRoute = tab.mockRoutes.some(r => r.stage === 'response' || r.stage === 'both');
      if (phase === 'request' && hasResponsePhaseRoute && params.networkId && tab.requestCache) {
        if (tab.requestCache.size >= 200) {
          const oldestKey = tab.requestCache.keys().next().value;
          if (oldestKey !== undefined) tab.requestCache.delete(oldestKey);
        }
        tab.requestCache.set(params.networkId, {
          url: reqUrl,
          method: reqMethod,
          headers: rawReqHeaders,
          postData: reqPostData,
        });
      } else if (phase === 'response' && params.networkId && tab.requestCache?.has(params.networkId)) {
        const cached = tab.requestCache.get(params.networkId);
        tab.requestCache.delete(params.networkId);
        if (!reqPostData && cached?.postData) reqPostData = cached.postData;
      }

      // 请求已经被 Fetch 域暂停，必须有人把它放行，否则页面会一直转圈。
      // 任何一条路径——延迟超时、评估超时、tab 已关闭、fulfill/continue 本身失败——都要有兜底放行。
      const release = () => {
        const releaseMethod = phase === 'response' ? 'Fetch.continueResponse' : 'Fetch.continueRequest';
        void chrome.debugger.sendCommand(target, releaseMethod, { requestId: params.requestId }).catch(() => {});
      };

      const executeFulfillOrFail = (decision, captureMeta) => {
        const captureFailReason = captureMeta.failReason || decision.failReason;
        send({
          type: 'event',
          task,
          sessionId,
          method: 'AAP.mockRequestCaptured',
          params: {
            url: reqUrl,
            method: reqMethod,
            phase,
            action: decision.corsPreflight ? 'corsPreflight' : (decision.action || (captureFailReason ? 'fail' : 'fulfill')),
            headers: withoutLaneHeaders(rawReqHeaders, tab.laneHeaders ?? {}),
            ...(reqPostData ? { postData: reqPostData.slice(0, 4096) } : {}),
            matchedPattern: captureMeta.matchedPattern,
            status: captureMeta.status ?? (captureFailReason ? 0 : (decision.status ?? 200)),
            ...(decision.headers && typeof decision.headers === 'object' ? { responseHeaders: decision.headers } : {}),
            ...(captureFailReason ? { failReason: captureFailReason } : {}),
            ...(decision.handlerError ? { error: String(decision.handlerError).slice(0, 500) } : {}),
            ...(decision.delayMs ? { delayMs: decision.delayMs } : {}),
          },
        });
        const fulfill = () => {
          if (decision.failReason) {
            return chrome.debugger.sendCommand(target, 'Fetch.failRequest', {
              requestId: params.requestId,
              errorReason: decision.failReason,
            });
          }
          const finalHeaders = captureMeta.applyAutoCors
            ? applyAutoCorsHeaders(decision.headers || {}, reqUrl, rawReqHeaders, decision.autoCors !== false)
            : (decision.headers || {});
          const responseHeaders = toCdpResponseHeaders(finalHeaders);
          const bodyBase64 = typeof decision.bodyBase64 === 'string'
            ? decision.bodyBase64
            : encodeBase64Utf8(decision.body ?? '');
          return chrome.debugger.sendCommand(target, 'Fetch.fulfillRequest', {
            requestId: params.requestId,
            responseCode: decision.status ?? 200,
            responseHeaders,
            ...(bodyBase64 ? { body: bodyBase64 } : {}),
          });
        };
        if (tab.closing || tabs.get(task) !== tab) { release(); return; }
        if (decision.delayMs > 0) {
          setTimeout(() => {
            if (tab.closing || tabs.get(task) !== tab) { release(); return; }
            void fulfill().catch(release);
          }, decision.delayMs);
        } else {
          void fulfill().catch(release);
        }
      };

      const lowerReqHeaders = lowercaseHeaderMap(rawReqHeaders);
      const isCorsPreflight = phase === 'request'
        && reqMethod === 'OPTIONS'
        && Boolean(lowerReqHeaders['access-control-request-method'])
        && isCrossOriginRequest(reqUrl, lowerReqHeaders.origin);

      const phaseCandidates = tab.mockRoutes.filter(r => {
        const stage = r.stage || 'request';
        if (stage !== 'both' && stage !== phase) return false;
        if (isCorsPreflight && r.autoCors !== false && !r.hasHandler && r.method !== 'OPTIONS') return false;
        return matchUrlPattern(r.urlPattern, reqUrl) && (!r.method || r.method === reqMethod);
      });

      if (phaseCandidates.length === 0) {
        if (isCorsPreflight) {
          const preflight = tryBuildCorsPreflight(tab.mockRoutes, reqUrl, reqMethod, rawReqHeaders);
          if (preflight) {
            executeFulfillOrFail(preflight, { matchedPattern: preflight.matchedPattern, applyAutoCors: false });
            break;
          }
        }
        release();
        break;
      }

      // 快路径：Request 阶段且全部候选路由均为声明式（无编码 handler），直接在扩展本地同步处理，零 IPC 往返。
      // 关闭竞态窗口内不得再 fulfill/fail，统一释放暂停请求。
      if (tab.closing || tabs.get(task) !== tab) { release(); break; }
      if (phase === 'request' && !phaseCandidates.some(r => r.hasHandler)) {
        const matched = phaseCandidates.find(r =>
          matchMockRouteCondition(r, reqUrl, reqMethod, rawReqHeaders, reqPostData)
        );
        if (matched) {
          executeFulfillOrFail(matched, { matchedPattern: matched.urlPattern, applyAutoCors: true });
        } else {
          if (isCorsPreflight) {
            const preflight = tryBuildCorsPreflight(tab.mockRoutes, reqUrl, reqMethod, rawReqHeaders);
            if (preflight) {
              executeFulfillOrFail(preflight, { matchedPattern: preflight.matchedPattern, applyAutoCors: false });
              break;
            }
          }
          release();
        }
        break;
      }

      // 命中但 handler 失败/超时/宿主不可用：Request 阶段 fail-closed（不静默走真实网络）；
      // Response 阶段用 502 替换真实响应，避免真实响应体泄漏到页面。
      const failHandler = (decision = {}) => {
        const handlerError = String(decision.handlerError || 'Mock handler failed').slice(0, 500);
        const matchedPattern = decision.matchedPattern || phaseCandidates[0]?.urlPattern || '';
        if (phase === 'response') {
          executeFulfillOrFail(
            {
              action: 'handlerError',
              status: 502,
              handlerError,
              headers: { 'content-type': 'application/json', 'x-aap-mock-error': 'handlerError' },
              body: JSON.stringify({ error: 'mock_handler_failed' }),
            },
            { matchedPattern, status: 502, failReason: decision.failReason || 'Failed' },
          );
          return;
        }
        executeFulfillOrFail(
          { action: 'handlerError', failReason: decision.failReason || 'Failed', handlerError },
          { matchedPattern, applyAutoCors: false },
        );
      };

      // 编码拦截器 / Response 改写路径：交给 Node.js Native Host 在隔离 vm 沙箱中评估，完全绕过 MV3 CSP 限制。
      void (async () => {
        try {
          let responsePayload;
          if (phase === 'response') {
            let body = '';
            let base64Encoded = false;
            let bodyUnavailable = false;
            let truncated = false;
            if (!params.responseErrorReason) {
              try {
                const bodyRes = await chrome.debugger.sendCommand(target, 'Fetch.getResponseBody', {
                  requestId: params.requestId,
                });
                body = typeof bodyRes?.body === 'string' ? bodyRes.body : '';
                base64Encoded = Boolean(bodyRes?.base64Encoded);
                if (body.length > 524_288) {
                  body = body.slice(0, 524_288);
                  truncated = true;
                }
              } catch {
                bodyUnavailable = true;
              }
            } else {
              bodyUnavailable = true;
            }
            responsePayload = {
              status: params.responseStatusCode ?? 0,
              statusText: params.responseStatusText || '',
              headers: params.responseHeaders || [],
              body,
              base64Encoded,
              ...(params.responseErrorReason ? { errorReason: params.responseErrorReason } : {}),
              ...(truncated ? { truncated: true } : {}),
              ...(bodyUnavailable ? { bodyUnavailable: true } : {}),
            };
          }
          if (tab.closing || tabs.get(task) !== tab) { release(); return; }
          const decision = await evaluateMockWithHost(task, {
            phase,
            request: {
              url: reqUrl,
              method: reqMethod,
              headers: rawReqHeaders,
              postData: reqPostData.slice(0, 262_144),
              ...(params.resourceType ? { resourceType: params.resourceType } : {}),
            },
            ...(responsePayload ? { response: responsePayload } : {}),
          });
          if (tab.closing || tabs.get(task) !== tab) { release(); return; }
          if (decision?.handlerError || decision?.action === 'handlerError') {
            failHandler(decision);
            return;
          }
          if (!decision || decision.action === 'continue') {
            if (phase === 'request' && decision?.requestOverride) {
              const ov = decision.requestOverride;
              const cmd = { requestId: params.requestId };
              if (ov.url !== undefined) cmd.url = ov.url;
              if (ov.method !== undefined) cmd.method = ov.method;
              if (ov.headers !== undefined) {
                cmd.headers = Object.entries(ov.headers).map(([name, value]) => ({ name, value: String(value) }));
              }
              if (ov.postData !== undefined) cmd.postData = encodeBase64Utf8(ov.postData);
              if (params.networkId && tab.requestCache?.has(params.networkId)) {
                const prev = tab.requestCache.get(params.networkId);
                tab.requestCache.set(params.networkId, {
                  url: ov.url ?? prev.url,
                  method: ov.method ?? prev.method,
                  headers: ov.headers ?? prev.headers,
                  postData: ov.postData ?? prev.postData,
                });
              }
              send({
                type: 'event',
                task,
                sessionId,
                method: 'AAP.mockRequestCaptured',
                params: {
                  url: ov.url ?? reqUrl,
                  method: ov.method ?? reqMethod,
                  phase,
                  action: 'modifyRequest',
                  headers: withoutLaneHeaders(ov.headers ?? rawReqHeaders, tab.laneHeaders ?? {}),
                  ...((ov.postData ?? reqPostData) ? { postData: String(ov.postData ?? reqPostData).slice(0, 4096) } : {}),
                  matchedPattern: decision.matchedPattern || phaseCandidates[0]?.urlPattern || '',
                },
              });
              await chrome.debugger.sendCommand(target, 'Fetch.continueRequest', cmd).catch(release);
              return;
            }
            if (phase === 'response' && decision?.responseOverride) {
              const ov = decision.responseOverride;
              const cmd = { requestId: params.requestId };
              if (ov.status !== undefined) cmd.responseCode = ov.status;
              if (ov.headers !== undefined) {
                cmd.responseHeaders = Object.entries(ov.headers).map(([name, value]) => ({ name, value: String(value) }));
              }
              send({
                type: 'event',
                task,
                sessionId,
                method: 'AAP.mockRequestCaptured',
                params: {
                  url: reqUrl,
                  method: reqMethod,
                  phase,
                  action: 'modifyResponseHeaders',
                  headers: withoutLaneHeaders(rawReqHeaders, tab.laneHeaders ?? {}),
                  matchedPattern: decision.matchedPattern || phaseCandidates[0]?.urlPattern || '',
                  status: ov.status ?? params.responseStatusCode ?? 200,
                },
              });
              await chrome.debugger.sendCommand(target, 'Fetch.continueResponse', cmd).catch(release);
              return;
            }
            release();
            return;
          }
          if (decision.action === 'fulfill' || decision.action === 'fail') {
            executeFulfillOrFail(decision, {
              matchedPattern: decision.matchedPattern || phaseCandidates[0]?.urlPattern || '',
            });
            return;
          }
          failHandler({ ...decision, handlerError: 'Unsupported mock decision action: ' + String(decision.action) });
        } catch (error) {
          if (tab.closing || tabs.get(task) !== tab) { release(); return; }
          if (phase === 'request') {
            failHandler({ handlerError: String(error?.message || error || 'Mock evaluation failed') });
            return;
          }
          // D-5：Response 阶段宿主评估超时/断连/异常沿用既有契约（worker-mock-release.test.mjs resp-timeout）：
          // 放行真实响应（continueResponse），不伪造 502、不挂死页面；仅显式 handlerError/未知 decision 才 502。
          release();
        }
      })();
      break;
    }
    if (method === 'Target.detachedFromTarget') forgetChild(tab, params.sessionId);
    if (tab.closing) break;
    if (tabId !== (tab.activeTabId ?? tab.id) && method !== 'Page.downloadWillBegin' && method !== 'Page.downloadProgress') break;
    if (method === 'Target.attachedToTarget') {
      const { targetInfo, waitingForDebugger } = params;
      const type = targetInfo?.type;
      const unscopedLane = tab.laneHeaders && !tab.laneUrlPrefixes;
      if (unscopedLane && (!laneChildTypes.has(type) || typeof waitingForDebugger !== 'boolean')) break;
      const child = { parent: sessionId };
      tab.children.set(params.sessionId, child);
      if (unscopedLane) {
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
    } else if (method === 'Page.downloadWillBegin') {
      if (tab.downloadDir) {
        tab.pendingDownloads.push({
          guid: params.guid,
          url: String(params.url || ''),
          suggestedFilename: String(params.suggestedFilename || ''),
          at: Date.now(),
        });
        if (tab.pendingDownloads.length > 50) tab.pendingDownloads.shift();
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
    if (tab.id === tabId) {
      if (!tab.closing) {
        // 统一先等待 closeTab(task) 把 tabs.delete(task) 与清理收口完毕，再发 detached，
        // 防止原生宿主原地 recoverTaskTab 立即发 open(task.id) 时撞上 "Task tab already exists"。
        reportDetached(task, reason);
      }
      break;
    }
    if (tab.attachedTabs?.has(tabId) || tab.activeTabId === tabId || tab.popups?.has(tabId)) {
      tab.attachedTabs?.delete(tabId);
      tab.networkEnabledTabs?.delete(tabId);
      tab.deviceMetricsOverrides?.delete(tabId);
      if (tab.activeTabId === tabId) {
        tab.activeTabId = tab.id;
        if (tab.id !== undefined && !tab.closing) {
          void chrome.debugger.sendCommand({ tabId: tab.id }, 'Runtime.disable').catch(() => {})
            .then(() => chrome.debugger.sendCommand({ tabId: tab.id }, 'Runtime.enable').catch(() => {}));
          if (tab.recording && tab.recordingTabId === tabId) {
            tab.recordingTabId = tab.id;
            void chrome.debugger.sendCommand(
              { tabId: tab.id },
              'Page.startScreencast',
              tab.recordingParams || { format: 'jpeg', quality: 75, maxWidth: 1280, maxHeight: 900, everyNthFrame: 1 },
            ).catch(() => {});
          }
        }
      }
    }
  }
}
chrome.tabs.onCreated.addListener(tab => {
  if (tab.openerTabId !== undefined) {
    for (const [taskId, task] of tabs) {
      if (task.id === undefined) continue;
      if (task.id === tab.openerTabId || task.popups.has(tab.openerTabId)) {
        task.popups.add(tab.id);
        if (!task.userOwned) {
          void recordManagedTab({ tabId: tab.id, taskId, isMain: false, windowId: tab.windowId ?? task.windowId });
        }
        void syncManualHeaderRulesIfActive().catch(() => {});
        if (!task.userOwned && tab.id !== undefined && tab.windowId !== undefined) void groupTaskTab(tab.id, tab.windowId);
        if (tab.id !== undefined && task.laneUrlPrefixes) {
          void installScopedLaneHeaders(task, tab.id).catch(() => {});
        }
        send({
          type: 'event',
          task: taskId,
          method: 'AAP.childTabOpened',
          params: { tabId: tab.id, monitored: Boolean(task.networkEnabledTabs?.has(tab.id)) },
        });
        return;
      }
    }
    return;
  }
  // 兜底追踪 rel="noopener" / 跨域重定向在 AAP 分组内新开的无 openerTabId 子标签
  if (Number.isInteger(tab?.id) && tab.id >= 0 && Number.isInteger(tab?.groupId) && tab.groupId >= 0
      && typeof chrome.tabGroups?.get === 'function') {
    const knownLive = collectManagedTabIds();
    if (knownLive.includes(tab.id)) return;
    void chrome.tabGroups.get(tab.groupId).then(group => {
      if (group?.title !== GROUP_TITLE) return;
      if (collectManagedTabIds().includes(tab.id)) return;
      const sameWindowTasks = [];
      for (const [taskId, task] of tabs) {
        if (!task.closing && !task.userOwned && task.id !== undefined && (task.windowId === undefined || task.windowId === tab.windowId)) {
          sameWindowTasks.push([taskId, task]);
        }
      }
      if (sameWindowTasks.length === 1) {
        const [taskId, task] = sameWindowTasks[0];
        task.popups.add(tab.id);
        void recordManagedTab({ tabId: tab.id, taskId, isMain: false, windowId: tab.windowId ?? task.windowId });
        void syncManualHeaderRulesIfActive().catch(() => {});
        if (task.laneUrlPrefixes) void installScopedLaneHeaders(task, tab.id).catch(() => {});
        send({
          type: 'event',
          task: taskId,
          method: 'AAP.childTabOpened',
          params: { tabId: tab.id, monitored: Boolean(task.networkEnabledTabs?.has(tab.id)) },
        });
      } else if (sameWindowTasks.length > 1) {
        void recordManagedTab({ tabId: tab.id, taskId: '__aap_group_orphan__', isMain: false, windowId: tab.windowId });
      }
    }).catch(() => {});
  }
});
if (chrome.tabs?.onActivated && typeof chrome.tabs.onActivated.addListener === 'function') {
  chrome.tabs.onActivated.addListener(activeInfo => {
    const tabId = activeInfo?.tabId;
    if (!Number.isInteger(tabId) || tabId < 0) return;
    if (wasProgrammaticActivation(tabId)) return;
    const windowId = Number.isInteger(activeInfo?.windowId) ? activeInfo.windowId : undefined;
    if (collectAapOwnedLiveTabIds().includes(tabId)) {
      void recordManualTabActivation(tabId, { windowId });
      return;
    }
    void (async () => {
      const ledger = await readManagedTabsLedger();
      if (Object.hasOwn(ledger.tabs, String(tabId))) {
        await recordManualTabActivation(tabId, { windowId });
        return;
      }
      if (typeof chrome.tabs?.get === 'function' && typeof chrome.tabGroups?.get === 'function') {
        const info = await chrome.tabs.get(tabId).catch(() => null);
        if (info && Number.isInteger(info.groupId) && info.groupId >= 0) {
          const group = await chrome.tabGroups.get(info.groupId).catch(() => null);
          if (group?.title === GROUP_TITLE) {
            await recordManualTabActivation(tabId, { windowId: info.windowId ?? windowId });
          }
        }
      }
    })().catch(() => {});
  });
}
if (chrome.tabs?.onUpdated && typeof chrome.tabs.onUpdated.addListener === 'function') {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo?.groupId === undefined) return;
    if (collectAapOwnedLiveTabIds().includes(tabId)) return;
    if (changeInfo.groupId < 0) {
      // 用户主动把标签拖出 AAP 分组：解除自动回收托管，防止误关
      void forgetManagedTabs([tabId]);
      return;
    }
    if (typeof chrome.tabGroups?.get === 'function') {
      void chrome.tabGroups.get(changeInfo.groupId).then(group => {
        if (group?.title !== GROUP_TITLE) void forgetManagedTabs([tabId]);
      }).catch(() => {});
    }
  });
}
chrome.tabs.onRemoved.addListener(tabId => {
  void forgetManagedTabs([tabId]);
  for (const [taskId, task] of tabs) {
    const hadPopup = task.popups.delete(tabId);
    task.attachedTabs?.delete(tabId);
    task.networkEnabledTabs?.delete(tabId);
    task.deviceMetricsOverrides?.delete(tabId);
    if (hadPopup) {
      void (async () => {
        let cleanupError = '';
        try {
          await removeScopedRuleForTab(task, tabId);
        } catch (error) {
          cleanupError = String(error?.message || error).slice(0, 160);
        }
        await syncManualHeaderRulesIfActive().catch(() => {});
        send({
          type: 'event',
          task: taskId,
          method: 'AAP.childTabClosed',
          params: { tabId, ...(cleanupError ? { cleanupError } : {}) },
        });
      })();
    }
  }
  disconnected(tabId, 'tab_removed');
});
chrome.debugger.onDetach.addListener(({ tabId }, reason) => disconnected(tabId, 'debugger_detach:' + (reason || 'unknown')));

if (chrome.downloads?.onChanged && typeof chrome.downloads.onChanged.addListener === 'function'
    && typeof chrome.downloads.search === 'function') {
  chrome.downloads.onChanged.addListener(delta => {
    if (delta?.state?.current !== 'complete' || typeof delta.id !== 'number') return;
    if (tabs.size === 0) return;
    void (async () => {
      const items = await chrome.downloads.search({ id: delta.id }).catch(() => []);
      const item = items?.[0];
      if (!item?.filename) return;
      const itemBase = String(item.filename).split(/[\\/]/).pop() || '';
      const itemUrls = new Set([item.finalUrl, item.url].filter(Boolean));
      const itemStartMs = item.startTime ? Date.parse(item.startTime) : Date.now();
      let matchedTask = null;
      let matchedPending = null;
      for (const [taskId, tab] of tabs) {
        if (!tab.downloadDir || tab.closing) continue;
        const pending = tab.pendingDownloads.find(p =>
          (p.url && itemUrls.has(p.url))
          || (p.suggestedFilename && itemBase && (itemBase === p.suggestedFilename || itemBase.replace(/ \(\d+\)(?=\.[^.]+$|$)/, '') === p.suggestedFilename)),
        );
        if (pending) {
          matchedTask = taskId;
          matchedPending = pending;
          break;
        }
        if (!matchedTask && Number.isFinite(itemStartMs) && itemStartMs >= tab.startedAt - 2000) {
          matchedTask = taskId;
        }
      }
      if (!matchedTask) return;
      const tab = tabs.get(matchedTask);
      if (matchedPending && tab) {
        const idx = tab.pendingDownloads.indexOf(matchedPending);
        if (idx >= 0) tab.pendingDownloads.splice(idx, 1);
      }
      send({
        type: 'event',
        task: matchedTask,
        method: 'AAP.downloadCompleted',
        params: {
          downloadId: item.id,
          guid: matchedPending?.guid,
          url: item.finalUrl || item.url || '',
          filename: item.filename,
          suggestedFilename: matchedPending?.suggestedFilename || itemBase,
          fileSize: typeof item.fileSize === 'number' ? item.fileSize : undefined,
        },
      });
    })();
  });
}

chrome.runtime.onMessage.addListener((request, sender, reply) => {
  if (sender.url !== chrome.runtime.getURL('pair.html')) return;
  void (async () => {
    if (request.type === 'tabs_status') {
      const status = await inspectManagedTabsStatus();
      return { ok: true, status };
    }
    if (request.type === 'cleanup_idle_tabs') {
      const result = await reconcileExternalState({
        activeTaskIds: Array.isArray(lastKnownHostActiveTaskIds) ? lastKnownHostActiveTaskIds : [...tabs.keys()],
        forceGroupSweep: true,
        allowOfflineReap: true,
      });
      return {
        ok: true,
        closedCount: result.closedTabIds.length,
        detachedCount: result.detachedDebuggers.length,
        removedDnrCount: result.removedDnrRules.length,
        status: result.status,
      };
    }
    if (request.type === 'headers_get') {
      await manualHeadersReady;
      await connect();
      if (native && state?.canUnpair) {
        try {
          const res = await requestNativeHeaderOp('header_profiles_get');
          if (res?.store) {
            manualHeaderState.provider = res.provider || manualHeaderState.provider;
            manualHeaderState.store = normalizeManualStoreLocal(res.store, manualHeaderState.provider);
            manualHeaderState.activeTasks = Array.isArray(res.activeTasks) ? res.activeTasks : manualHeaderState.activeTasks;
            await persistManualStoreLocal(manualHeaderState.store).catch(() => {});
            await syncManualHeaderRules().catch(() => {});
          }
        } catch {}
      }
      return {
        ok: true,
        provider: manualHeaderState.provider,
        store: manualHeaderState.store,
        activeTasks: manualHeaderState.activeTasks,
        connected: Boolean(native && state?.canUnpair),
      };
    }
    if (request.type === 'headers_save') {
      await manualHeadersReady;
      const nextStore = normalizeManualStoreLocal(request.store, manualHeaderState.provider);
      await persistManualStoreLocal(nextStore);
      manualHeaderState.store = nextStore;
      const rulesApplied = await syncManualHeaderRules().then(() => true, () => false);
      let synced = false;
      let syncError;
      if (native && state?.canUnpair) {
        try {
          const res = await requestNativeHeaderOp('header_profiles_save', { store: nextStore });
          if (res?.store) {
            manualHeaderState.provider = res.provider || manualHeaderState.provider;
            manualHeaderState.store = normalizeManualStoreLocal(res.store, manualHeaderState.provider);
            if (Array.isArray(res.activeTasks)) manualHeaderState.activeTasks = res.activeTasks;
            await persistManualStoreLocal(manualHeaderState.store).catch(() => {});
          }
          synced = true;
        } catch (err) {
          syncError = String(err?.message || err);
        }
      }
      return {
        ok: true,
        provider: manualHeaderState.provider,
        store: manualHeaderState.store,
        activeTasks: manualHeaderState.activeTasks,
        rulesApplied,
        synced,
        ...(syncError ? { syncError } : {}),
      };
    }
    await connect();
    if (!native) return state;
    const sendForStatus = (payload, { confirmUnpair = false } = {}) => new Promise((resolve, reject) => {
      const port = native;
      const cleanup = () => {
        port.onMessage.removeListener(onReply);
        clearTimeout(timeout);
      };
      const enrollingCurrent = payload.type === 'approve_current';
      const onReply = message => {
        if (message.type !== 'status' || (enrollingCurrent && message.canApproveCurrent)) return;
        if (confirmUnpair && message.canUnpair) return;
        cleanup();
        resolve(message);
      };
      const timeout = setTimeout(() => {
        cleanup();
        resolve(confirmUnpair ? null : state);
      }, enrollingCurrent ? 8000 : 4000);
      port.onMessage.addListener(onReply);
      try {
        port.postMessage(payload);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
    if (request.type === 'status') return sendForStatus({ type: 'status' });
    if (request.type === 'unpair') {
      if (!state.canUnpair) return state;
      const instanceBound = state.overview?.some(item => item.current && item.instanceBound) === true;
      const data = await identity();
      const next = await sendForStatus({ type: 'unpair', ...data }, { confirmUnpair: instanceBound });
      if (instanceBound && (next?.canApproveCurrent !== true || next.canUnpair)) return next ?? state;
      delete data.token;
      delete data.pendingPair;
      data.autoPairDisabled = true;
      await chrome.storage.local.set({ identity: data });
      manualHeaderState.provider = '';
      manualHeaderState.activeTasks = [];
      return next;
    }
    if (request.type === 'switch') {
      if (!request.provider) return state;
      const data = await identity();
      data.token ??= randomKey();
      await chrome.storage.local.set({ identity: data });
      return sendForStatus({ type: 'switch', provider: request.provider, ...data });
    }
    const current = request.type === 'approve_current';
    if (current ? !state.canApproveCurrent : request.type !== 'approve' || !state.canApprove) return state;
    const data = await identity();
    data.token ??= randomKey();
    await chrome.storage.local.set({ identity: data });
    return sendForStatus({
      type: request.type,
      ...data,
      ...(!current && request.provider ? { provider: request.provider } : {}),
    });
  })().then(reply, error => reply(stateReply(String(error.message || error))));
  return true;
});
chrome.runtime.onInstalled.addListener(() => void connect());
chrome.runtime.onStartup.addListener(() => void connect());
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name !== 'aap-reconnect') return;
  if (native) {
    send({ type: 'status' });
    return;
  }
  void connect();
  if (tabs.size === 0 && (lastDisconnectAt === 0 || Date.now() - lastDisconnectAt >= OFFLINE_REAP_GRACE_MS)) {
    void reconcileExternalState({ activeTaskIds: [], allowOfflineReap: true }).catch(() => {});
  }
});
void chrome.alarms.create('aap-reconnect', { periodInMinutes: 0.5 });
