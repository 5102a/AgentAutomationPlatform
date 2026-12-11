import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const WORKER_URL = new URL('./worker.js', import.meta.url);
const HOST_PATH = fileURLToPath(new URL('../stagehand-native-host.mjs', import.meta.url));

function createChromeEnvironment() {
  let nextTabId = 100;
  let nextGroupId = 10;
  const storageLocal = new Map();
  const browserTabs = new Map();
  const tabGroups = new Map();
  const attachedByExtension = new Set();
  const attachedByDevTools = new Set();
  const dnrRules = new Map();
  const removedTabs = [];
  const detachedTabs = [];
  const ungroupedTabs = [];
  const debuggerCommands = [];
  const listeners = {
    onCreated: [],
    onRemoved: [],
    onUpdated: [],
    onActivated: [],
    onEvent: [],
    onDetach: [],
    onMessage: [],
    onAlarm: [],
    onInstalled: [],
    onStartup: [],
  };
  let removeFailOnceForTab = null;

  const chrome = {
    storage: {
      local: {
        get: async keys => {
          if (typeof keys === 'string') {
            return storageLocal.has(keys) ? { [keys]: structuredClone(storageLocal.get(keys)) } : {};
          }
          const out = {};
          for (const k of Array.isArray(keys) ? keys : Object.keys(keys || {})) {
            if (storageLocal.has(k)) out[k] = structuredClone(storageLocal.get(k));
          }
          return out;
        },
        set: async obj => {
          for (const [k, v] of Object.entries(obj || {})) {
            storageLocal.set(k, structuredClone(v));
          }
        },
      },
    },
    tabs: {
      onCreated: { addListener: fn => listeners.onCreated.push(fn) },
      onRemoved: { addListener: fn => listeners.onRemoved.push(fn) },
      onUpdated: { addListener: fn => listeners.onUpdated.push(fn) },
      onActivated: { addListener: fn => listeners.onActivated.push(fn) },
      create: async opts => {
        const id = nextTabId++;
        const tab = {
          id,
          windowId: opts?.windowId ?? 1,
          url: opts?.url || 'about:blank',
          active: Boolean(opts?.active),
          groupId: -1,
          ...(opts?.openerTabId !== undefined ? { openerTabId: opts.openerTabId } : {}),
        };
        browserTabs.set(id, tab);
        if (tab.active) {
          for (const fn of [...listeners.onActivated]) fn({ tabId: id, windowId: tab.windowId });
        }
        return { ...tab };
      },
      get: async id => {
        const t = browserTabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}`);
        return { ...t };
      },
      query: async q => {
        const out = [];
        for (const t of browserTabs.values()) {
          if (q?.groupId !== undefined && t.groupId !== q.groupId) continue;
          if (q?.windowId !== undefined && t.windowId !== q.windowId) continue;
          if (q?.active !== undefined && t.active !== q.active) continue;
          out.push({ ...t });
        }
        return out;
      },
      group: async ({ groupId, createProperties, tabIds }) => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        let gid = groupId;
        if (gid === undefined) {
          gid = nextGroupId++;
          tabGroups.set(gid, { id: gid, windowId: createProperties?.windowId ?? 1, title: '', color: 'grey' });
        }
        for (const id of ids) {
          const t = browserTabs.get(id);
          if (t) t.groupId = gid;
        }
        return gid;
      },
      ungroup: async tabIds => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        for (const id of ids) {
          const t = browserTabs.get(id);
          if (t) t.groupId = -1;
          ungroupedTabs.push(id);
        }
      },
      update: async (id, props) => {
        const t = browserTabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}`);
        Object.assign(t, props);
        return { ...t };
      },
      remove: async id => {
        if (removeFailOnceForTab === id) {
          removeFailOnceForTab = null;
          throw new Error('Transient tab remove failure');
        }
        if (!browserTabs.has(id)) throw new Error(`No tab with id: ${id}`);
        browserTabs.delete(id);
        attachedByExtension.delete(id);
        removedTabs.push(id);
        for (const fn of [...listeners.onRemoved]) fn(id);
      },
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      query: async q => {
        const out = [];
        for (const g of tabGroups.values()) {
          if (q?.title !== undefined && g.title !== q.title) continue;
          if (q?.windowId !== undefined && g.windowId !== q.windowId) continue;
          out.push({ ...g });
        }
        return out;
      },
      get: async id => {
        const g = tabGroups.get(id);
        if (!g) throw new Error(`No group with id: ${id}`);
        return { ...g };
      },
      update: async (id, props) => {
        const g = tabGroups.get(id);
        if (!g) throw new Error(`No group with id: ${id}`);
        Object.assign(g, props);
        return { ...g };
      },
    },
    debugger: {
      onEvent: { addListener: fn => listeners.onEvent.push(fn) },
      onDetach: { addListener: fn => listeners.onDetach.push(fn) },
      attach: async ({ tabId }) => {
        attachedByExtension.add(tabId);
      },
      detach: async ({ tabId }) => {
        if (!attachedByExtension.has(tabId)) {
          throw new Error(`Debugger is not attached to the tab with id: ${tabId}`);
        }
        attachedByExtension.delete(tabId);
        detachedTabs.push(tabId);
      },
      getTargets: async () => {
        const out = [];
        for (const id of browserTabs.keys()) {
          out.push({
            id: `target-${id}`,
            tabId: id,
            type: 'page',
            attached: attachedByExtension.has(id) || attachedByDevTools.has(id),
          });
        }
        return out;
      },
      sendCommand: async (target, method, params) => {
        if (!attachedByExtension.has(target.tabId)) {
          throw new Error(`Debugger is not attached to the tab with id: ${target.tabId}`);
        }
        debuggerCommands.push({ tabId: target.tabId, method, params });
        if (method === 'Target.getTargetInfo') {
          return { targetInfo: { targetId: `page-${target.tabId}`, type: 'page' } };
        }
        return {};
      },
    },
    declarativeNetRequest: {
      getSessionRules: async () => [...dnrRules.values()].map(r => structuredClone(r)),
      updateSessionRules: async ({ addRules = [], removeRuleIds = [] }) => {
        for (const id of removeRuleIds) dnrRules.delete(id);
        for (const r of addRules) dnrRules.set(r.id, structuredClone(r));
      },
    },
    permissions: { contains: async () => true },
    windows: {
      getLastFocused: async () => ({ id: 1, state: 'normal' }),
      get: async id => ({ id, state: 'normal' }),
      update: async () => {},
    },
    runtime: {
      onMessage: { addListener: fn => listeners.onMessage.push(fn) },
      onInstalled: { addListener: fn => listeners.onInstalled.push(fn) },
      onStartup: { addListener: fn => listeners.onStartup.push(fn) },
      getURL: p => `chrome-extension://test/${p}`,
      sendMessage: () => Promise.resolve(),
      connectNative: () => {
        const msgListeners = [];
        const discListeners = [];
        const port = {
          posted: [],
          postMessage(msg) { this.posted.push(msg); },
          onMessage: { addListener: fn => msgListeners.push(fn) },
          onDisconnect: { addListener: fn => discListeners.push(fn) },
          emitMessage(msg) { for (const fn of msgListeners) fn(msg); },
          emitDisconnect() { for (const fn of discListeners) fn(); },
        };
        env.lastPort = port;
        return port;
      },
    },
    alarms: {
      onAlarm: { addListener: fn => listeners.onAlarm.push(fn) },
      create() {},
    },
  };

  const env = {
    chrome,
    storageLocal,
    browserTabs,
    tabGroups,
    attachedByExtension,
    attachedByDevTools,
    dnrRules,
    removedTabs,
    detachedTabs,
    ungroupedTabs,
    debuggerCommands,
    listeners,
    lastPort: null,
    resetListeners() {
      for (const k of Object.keys(listeners)) listeners[k].length = 0;
    },
    setRemoveFailOnce(tabId) {
      removeFailOnceForTab = tabId;
    },
  };
  return env;
}

async function bootWorkerInstance(env) {
  env.resetListeners();
  const source = await readFile(WORKER_URL, 'utf8');
  const sandbox = {
    chrome: env.chrome,
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return t; },
    clearInterval,
    TextEncoder,
    btoa,
    atob,
  };
  const exportsObj = runInNewContext(
    source + '\n({ connect, respond, reconcileExternalState, inspectManagedTabsStatus, getTabs: () => tabs, setNative: p => { native = p; } });',
    sandbox,
  );
  return exportsObj;
}

test('stateless extension reconciler sweeps orphan tabs, noopener popups, orphan debuggers, and stale DNR rules after SW restart without touching user or DevTools tabs', async () => {
  const env = createChromeEnvironment();
  // Create a normal user tab with Chrome DevTools attached (NOT owned by AAP extension)
  const userTab = await env.chrome.tabs.create({ windowId: 1, url: 'https://docs.example.com' });
  env.attachedByDevTools.add(userTab.id);

  // Boot Worker Instance #1 and open a task tab + simulate a noopener child tab inheriting AAP group
  const w1 = await bootWorkerInstance(env);
  const port1 = env.chrome.runtime.connectNative();
  w1.setNative(port1);
  await w1.respond(port1, {
    id: 1,
    op: 'open',
    task: 'task-leaked',
    laneHeaders: { 'x-lane': 'ppe-1' },
    laneUrlPrefixes: ['https://app.example.com/'],
  });
  const leakedMainId = w1.getTabs().get('task-leaked').id;
  const aapGroupId = env.browserTabs.get(leakedMainId).groupId;
  assert.ok(aapGroupId >= 0, 'task tab must be placed into AAP tab group');

  // Simulate a rel="noopener" popup opening inside the AAP group without openerTabId
  const noopenerPopup = await env.chrome.tabs.create({ windowId: 1, url: 'https://oauth.example.com' });
  env.browserTabs.get(noopenerPopup.id).groupId = aapGroupId;
  for (const fn of env.listeners.onCreated) fn({ ...env.browserTabs.get(noopenerPopup.id) });
  await new Promise(r => setTimeout(r, 20));

  // Verify ledger in externalized chrome.storage.local captured BOTH main tab and noopener child tab
  const ledgerBefore = env.storageLocal.get('aapManagedTabsV1');
  assert.ok(ledgerBefore?.tabs?.[String(leakedMainId)], 'main task tab must be externalized to storage');
  assert.ok(ledgerBefore?.tabs?.[String(noopenerPopup.id)], 'noopener child tab in AAP group must be externalized to storage');
  assert.ok(env.dnrRules.size >= 1, 'scoped DNR lane rule installed');

  // Simulate MV3 Service Worker crash/upgrade: boot a brand-new Worker Instance #2 with empty in-memory tabs Map!
  // Re-insert a stale scoped rule as if Chrome retained session rules across SW restart
  env.dnrRules.set(1_000_000_042, {
    id: 1_000_000_042,
    priority: 100,
    action: { type: 'modifyHeaders', requestHeaders: [{ header: 'x-lane', value: 'ppe-1', operation: 'set' }] },
    condition: { tabIds: [leakedMainId], urlFilter: 'https://app.example.com/' },
  });

  const w2 = await bootWorkerInstance(env);
  assert.equal(w2.getTabs().size, 0, 'fresh SW instance starts completely stateless (empty in-memory tabs)');

  // Native Host reconnects and delivers authoritative activeTaskIds: [] via status message
  const connectPromise = w2.connect();
  await new Promise(r => setTimeout(r, 15));
  env.lastPort.emitMessage({ type: 'status', message: '已连接', canUnpair: true, activeTaskIds: [] });
  await connectPromise;
  await new Promise(r => setTimeout(r, 30));

  // Verify ALL residual side effects were converged cleanly:
  assert.equal(env.browserTabs.has(leakedMainId), false, 'leaked main tab must be reaped after SW restart');
  assert.equal(env.browserTabs.has(noopenerPopup.id), false, 'leaked noopener popup tab must be reaped after SW restart');
  assert.equal(env.attachedByExtension.has(leakedMainId), false, 'orphan debugger must be detached');
  assert.ok(
    env.debuggerCommands.some(c => c.tabId === leakedMainId && c.method === 'Fetch.disable'),
    'orphan debugger must clear Fetch.disable before detach',
  );
  assert.equal(env.dnrRules.has(1_000_000_042), false, 'stale scoped DNR rule must be removed');
  assert.equal(Object.keys(env.storageLocal.get('aapManagedTabsV1')?.tabs || {}).length, 0, 'ledger must be pruned cleanly');

  // Verify ZERO false positives on user tab & user's Chrome DevTools!
  assert.equal(env.browserTabs.has(userTab.id), true, 'user tab outside AAP group must never be closed');
  assert.equal(env.attachedByDevTools.has(userTab.id), true, 'user DevTools attachment must never be interfered with');
});

test('keepOpen ungroups and forgets tab, user drag-out prevents auto-reap, failed close retries via ledger, and Popup sweeps legacy AAP group tabs', async () => {
  const env = createChromeEnvironment();
  const w = await bootWorkerInstance(env);
  const port = env.chrome.runtime.connectNative();
  w.setNative(port);

  // 1. keepOpen: true -> ungrouped out of AAP group + removed from ledger + never reaped
  await w.respond(port, { id: 1, op: 'open', task: 't-keep' });
  const keepTabId = w.getTabs().get('t-keep').id;
  await w.respond(port, { id: 2, op: 'close', task: 't-keep', keepOpen: true });
  assert.ok(env.ungroupedTabs.includes(keepTabId), 'keepOpen tab must be ungrouped out of AAP group');
  assert.equal(env.browserTabs.get(keepTabId).groupId, -1);
  assert.equal(env.storageLocal.get('aapManagedTabsV1')?.tabs?.[String(keepTabId)], undefined);

  // 2. User drags an orphaned tab out of AAP group -> automatically forgotten, never reaped
  await w.respond(port, { id: 3, op: 'open', task: 't-drag' });
  const dragTabId = w.getTabs().get('t-drag').id;
  const aapGroupId = env.browserTabs.get(dragTabId).groupId;
  // Simulate SW losing memory of t-drag while user drags it out of AAP group
  w.getTabs().delete('t-drag');
  env.browserTabs.get(dragTabId).url = 'https://app.example.com/report';
  env.browserTabs.get(dragTabId).groupId = -1;
  for (const fn of env.listeners.onUpdated) fn(dragTabId, { groupId: -1 });
  await new Promise(r => setTimeout(r, 20));
  await w.reconcileExternalState({ activeTaskIds: [] });
  assert.equal(env.browserTabs.has(dragTabId), true, 'tab dragged out of AAP group by user must never be auto-closed');
  assert.equal(env.browserTabs.has(keepTabId), true, 'keepOpen tab must remain open');

  // 3. Transient chrome.tabs.remove failure leaves tab in ledger so next sweep_tabs closes it
  await w.respond(port, { id: 4, op: 'open', task: 't-retry' });
  const retryTabId = w.getTabs().get('t-retry').id;
  env.setRemoveFailOnce(retryTabId);
  await w.respond(port, { id: 5, op: 'close', task: 't-retry' });
  assert.equal(env.browserTabs.has(retryTabId), true, 'simulated remove failure leaves tab temporarily');
  assert.ok(env.storageLocal.get('aapManagedTabsV1')?.tabs?.[String(retryTabId)], 'failed close must keep ledger entry for retry');
  await w.respond(port, { id: 6, op: 'sweep_tabs', task: 'tabs-sweep', activeTaskIds: [] });
  assert.equal(env.browserTabs.has(retryTabId), false, 'subsequent sweep_tabs must retry and close the tab');

  // 4. Legacy tab sitting in AAP group (not in ledger, e.g. from pre-upgrade v1.3.1) -> detected by Popup tabs_status & cleaned by cleanup_idle_tabs
  const legacyTab = await env.chrome.tabs.create({ windowId: 1, url: 'https://legacy.example.com' });
  env.browserTabs.get(legacyTab.id).groupId = aapGroupId;
  const sendPopup = req => new Promise(resolve => {
    for (const fn of env.listeners.onMessage) {
      fn(req, { url: env.chrome.runtime.getURL('pair.html') }, resolve);
    }
  });
  const statusRes = await sendPopup({ type: 'tabs_status' });
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.status.residualTabCount, 1);
  const cleanRes = await sendPopup({ type: 'cleanup_idle_tabs' });
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.closedCount, 1);
  assert.equal(env.browserTabs.has(legacyTab.id), false, 'Popup one-click cleanup must close legacy residual AAP group tab');
});

test('5-minute manual activation grace protects user-clicked AAP tabs across finish, next task, and SW restart, then auto-reaps after 5 min idle while ignoring programmatic foreground activation', async () => {
  const env = createChromeEnvironment();
  const w1 = await bootWorkerInstance(env);
  const port1 = env.chrome.runtime.connectNative();
  w1.setNative(port1);

  // 1. Programmatic foreground: true open MUST NOT trigger manual activation protection -> closes immediately on finish
  await w1.respond(port1, { id: 1, op: 'open', task: 'fg-task', foreground: true });
  const fgTabId = w1.getTabs().get('fg-task').id;
  await new Promise(r => setTimeout(r, 15));
  await w1.respond(port1, { id: 2, op: 'close', task: 'fg-task' });
  assert.equal(env.browserTabs.has(fgTabId), false, 'programmatic foreground activation must NOT keep tab open after finish');

  // 2. Background task tab that user manually clicks via chrome.tabs.onActivated -> protected for 5 minutes!
  await w1.respond(port1, { id: 3, op: 'open', task: 'bg-task' });
  const manualTabId = w1.getTabs().get('bg-task').id;
  const aapGroupId = env.browserTabs.get(manualTabId).groupId;
  for (const fn of env.listeners.onActivated) fn({ tabId: manualTabId, windowId: 1 });
  await new Promise(r => setTimeout(r, 20));

  // Task finishes normally -> debugger detaches cleanly, tab STAYS OPEN inside AAP group with externalized timestamp
  await w1.respond(port1, { id: 4, op: 'close', task: 'bg-task' });
  assert.equal(env.browserTabs.has(manualTabId), true, 'manually activated AAP tab must NOT be auto-closed on finish');
  assert.equal(env.attachedByExtension.has(manualTabId), false, 'debugger must be cleanly detached when preserved under 5-min grace');
  const savedEntry = env.storageLocal.get('aapManagedTabsV1')?.tabs?.[String(manualTabId)];
  assert.ok(savedEntry?.lastManualActivatedAt > 0, 'lastManualActivatedAt must be persisted to chrome.storage.local');

  // 3. Simulate next automation task starting 2 minutes later -> still within 5-minute window, tab MUST stay open!
  await w1.respond(port1, { id: 5, op: 'open', task: 'next-task', activeTaskIds: ['next-task'] });
  const nextTaskTabId = w1.getTabs().get('next-task').id;
  await new Promise(r => setTimeout(r, 25));
  assert.equal(env.browserTabs.has(manualTabId), true, 'next task within 5 minutes must preserve manually activated tab');
  await w1.respond(port1, { id: 6, op: 'close', task: 'next-task' });
  assert.equal(env.browserTabs.has(nextTaskTabId), false);

  // 4. Simulate full SW restart + reconcile at +4 minutes (still protected) vs +5m1s (expired -> auto-reaped!)
  const w2 = await bootWorkerInstance(env);
  const t0 = savedEntry.lastManualActivatedAt;
  const at4Min = await w2.reconcileExternalState({ activeTaskIds: [], now: t0 + 4 * 60_000 });
  assert.equal(env.browserTabs.has(manualTabId), true, 'must stay protected across SW restart at 4 minutes');
  assert.ok(at4Min.protectedTabIds.includes(manualTabId));
  assert.equal(at4Min.status.protectedTabCount, 1);

  const at5Min = await w2.reconcileExternalState({ activeTaskIds: [], now: t0 + 5 * 60_000 + 1000 });
  assert.equal(env.browserTabs.has(manualTabId), false, 'must auto-close once 5 minutes pass without manual activation');
  assert.ok(at5Min.closedTabIds.includes(manualTabId));

  // 5. Legacy pre-upgrade inactive tab in AAP group (not in ledger) -> auto-reaped unless manually activated within 5 min
  const legacyOld = await env.chrome.tabs.create({ windowId: 1, url: 'https://old.example.com' });
  env.browserTabs.get(legacyOld.id).groupId = aapGroupId;
  const legacyClicked = await env.chrome.tabs.create({ windowId: 1, url: 'https://clicked.example.com' });
  env.browserTabs.get(legacyClicked.id).groupId = aapGroupId;
  for (const fn of env.listeners.onActivated) fn({ tabId: legacyClicked.id, windowId: 1 });
  await new Promise(r => setTimeout(r, 20));

  const res = await w2.reconcileExternalState({ activeTaskIds: [] });
  assert.equal(env.browserTabs.has(legacyOld.id), false, 'stale pre-upgrade AAP group tab must auto-reap');
  assert.equal(env.browserTabs.has(legacyClicked.id), true, 'recently manually clicked legacy AAP group tab must stay protected for 5 min');
  assert.ok(res.protectedTabIds.includes(legacyClicked.id));
});

test('beforeunload-guarded tabs are force-closed without blocking via CDP dialog accept and Page.crash fallback', async () => {
  const env = createChromeEnvironment();
  const w = await bootWorkerInstance(env);
  const port = env.chrome.runtime.connectNative();
  w.setNative(port);

  // Create AAP group by opening & closing a setup tab
  await w.respond(port, { id: 1, op: 'open', task: 'setup' });
  const aapGroupId = env.browserTabs.get(w.getTabs().get('setup').id).groupId;
  await w.respond(port, { id: 2, op: 'close', task: 'setup' });

  // Simulate an orphan Gaia-like page in AAP group whose beforeunload blocks chrome.tabs.remove until Page.crash runs
  const guardedTab = await env.chrome.tabs.create({ windowId: 1, url: 'https://gaia.example.com/edit?versionId=1052' });
  env.browserTabs.get(guardedTab.id).groupId = aapGroupId;
  let crashed = false;
  const origRemove = env.chrome.tabs.remove;
  const origSend = env.chrome.debugger.sendCommand;
  env.chrome.debugger.sendCommand = async (target, method, params) => {
    if (target.tabId === guardedTab.id && method === 'Page.crash') crashed = true;
    return await origSend(target, method, params);
  };
  env.chrome.tabs.remove = async id => {
    if (id === guardedTab.id && !crashed) {
      // Simulate Chrome popping beforeunload dialog & returning without closing the tab
      return;
    }
    return await origRemove(id);
  };

  const sweep = await w.reconcileExternalState({ activeTaskIds: [] });
  assert.equal(env.browserTabs.has(guardedTab.id), false, 'beforeunload-guarded tab must be closed via Page.crash fallback');
  assert.equal(crashed, true, 'Page.crash must run when tab survives initial remove + dialog accept');
  assert.ok(sweep.closedTabIds.includes(guardedTab.id));
  assert.ok(
    env.debuggerCommands.some(c => c.tabId === guardedTab.id && c.method === 'Page.handleJavaScriptDialog' && c.params?.accept === true),
    'must attempt silent Page.handleJavaScriptDialog accept before Page.crash',
  );
  assert.equal(env.attachedByExtension.has(guardedTab.id), false, 'temp debugger attachment must be detached in finally');
});

function writeNativeMsg(stream, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  stream.write(Buffer.concat([header, body]));
}

function createNativeReader(stream, onMessage) {
  let buf = Buffer.alloc(0);
  stream.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) return;
      const body = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      onMessage(JSON.parse(body.toString('utf8')));
    }
  });
}

test('native host emits activeTaskIds & reconcile_tabs, reaps dead half-open WebSockets via ping/pong heartbeat, closes non-lane tasks on unpair, and supports POST /tabs/sweep', { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aap-host-reconcile-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const configFile = path.join(dir, 'local.json');
  const instance = randomUUID();
  const token = randomBytes(32).toString('hex');
  await writeFile(configFile, JSON.stringify({
    browserProviders: [{ name: 'test-prof', transport: 'stagehand-native', profileDirectoryName: 'Default', origins: ['https://example.com'] }],
  }), 'utf8');
  await writeFile(path.join(dir, 'stagehand-native-test-prof.json'), JSON.stringify({
    version: 1,
    provider: 'test-prof',
    profile: 'Default',
    instance,
    token,
  }), 'utf8');

  const child = spawn(process.execPath, [HOST_PATH, configFile, 'test-prof'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, AAP_STAGEHAND_WS_HEARTBEAT_MS: '250' },
  });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });

  const messages = [];
  const waiters = [];
  const waitForMsg = (pred, timeoutMs = 5000) => {
    const existing = messages.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for native host message')), timeoutMs);
      waiters.push({ pred, resolve: m => { clearTimeout(timer); resolve(m); } });
    });
  };

  createNativeReader(child.stdout, msg => {
    messages.push(msg);
    if (msg.type === 'request') {
      if (msg.op === 'open') {
        writeNativeMsg(child.stdin, {
          type: 'reply',
          id: msg.id,
          result: { targetInfo: { targetId: `target-${msg.task}`, type: 'page' }, networkObserved: true },
        });
      } else if (msg.op === 'close') {
        writeNativeMsg(child.stdin, { type: 'reply', id: msg.id, result: {} });
      } else if (msg.op === 'sweep_tabs') {
        writeNativeMsg(child.stdin, {
          type: 'reply',
          id: msg.id,
          result: { closedTabIds: [999], detachedDebuggers: [], removedDnrRules: [] },
        });
      }
    }
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(msg)) {
        const w = waiters.splice(i, 1)[0];
        w.resolve(msg);
      }
    }
  });

  writeNativeMsg(child.stdin, {
    type: 'hello',
    instance,
    token,
    laneHeaders: true,
    tabReconciler: true,
  });

  const statusMsg = await waitForMsg(m => m.type === 'status' && m.canUnpair === true);
  assert.deepEqual(statusMsg.activeTaskIds, []);
  const reconcileMsg = await waitForMsg(m => m.type === 'reconcile_tabs');
  assert.deepEqual(reconcileMsg.activeTaskIds, []);

  const endpoint = JSON.parse(await readFile(path.join(dir, 'stagehand-native-test-prof.endpoint.json'), 'utf8'));
  const origin = `http://127.0.0.1:${endpoint.port}`;
  const auth = { authorization: `Bearer ${token}` };

  // 1. Open a task and connect a raw TCP WebSocket that NEVER replies to WS ping frames -> heartbeat must auto-close it!
  const createRes = await fetch(`${origin}/tasks`, { method: 'POST', headers: auth });
  assert.equal(createRes.status, 201);
  const task1 = await createRes.json();

  const rawSocket = await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: endpoint.port }, () => {
      const wsKey = randomBytes(16).toString('base64');
      sock.write(
        `GET /cdp/${task1.id}/${task1.key} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${endpoint.port}\r\n`
        + `Upgrade: websocket\r\n`
        + `Connection: Upgrade\r\n`
        + `Sec-WebSocket-Key: ${wsKey}\r\n`
        + `Sec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    sock.once('data', () => resolve(sock));
    sock.once('error', reject);
  });
  t.after(() => rawSocket.destroy());

  const closeReq1 = await waitForMsg(m => m.type === 'request' && m.op === 'close' && m.task === task1.id, 4000);
  assert.equal(closeReq1.keepOpen, false, 'unresponsive half-open WebSocket must trigger closeTask(false) via heartbeat');

  // 2. POST /tabs/sweep triggers extension sweep_tabs with authoritative activeTaskIds
  const sweepRes = await fetch(`${origin}/tabs/sweep`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ forceGroupSweep: true }),
  });
  assert.equal(sweepRes.status, 200);
  const sweepJson = await sweepRes.json();
  assert.equal(sweepJson.ok, true);
  assert.deepEqual(sweepJson.closedTabIds, [999]);

  // 3. Open a non-lane task and trigger unpair (disconnectTasks) -> MUST send close even for non-lane tasks!
  const createRes2 = await fetch(`${origin}/tasks`, { method: 'POST', headers: auth });
  const task2 = await createRes2.json();
  writeNativeMsg(child.stdin, { type: 'unpair', instance, token });
  const closeReq2 = await waitForMsg(m => m.type === 'request' && m.op === 'close' && m.task === task2.id, 4000);
  assert.equal(closeReq2.task, task2.id, 'disconnectTasks must close non-lane tasks too');

  child.stdin.end();
  await new Promise(resolve => child.once('exit', resolve));
});
