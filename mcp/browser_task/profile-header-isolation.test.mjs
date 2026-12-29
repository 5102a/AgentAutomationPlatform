import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { createEphemeralTabPool } from './ephemeral-tab-pool.mjs';
import {
  normalizeHeaderStore,
  readProviderHeaderStore,
  writeProviderHeaderStore,
} from '../shared/header-profiles.mjs';

let directToolsImportSeq = 0;

const zodStubSource = `
const handler = {
  get(_target, prop) {
    if (prop === 'then') return undefined;
    if (prop === Symbol.toPrimitive) return () => '';
    return api;
  },
  apply() { return api; },
  construct() { return api; },
};
const api = new Proxy(function () {}, handler);
export const z = api;
export default api;
`;

const sdkStubSource = `
export class McpServer {
  constructor() {}
  registerTool() {}
  async connect() {}
}
`;

const nativeClientMockSource = `
export async function probeNativeProvider(config) {
  return globalThis.__aapProfileHeaderMock.probe(config);
}
export async function notifyNativeProviderHeaderSync(config, provider, opts) {
  return { synced: false, reason: 'mock' };
}
export async function listNativeBrowserTabs(config, opts) {
  globalThis.__aapProfileHeaderMock.listCalls.push({ config, opts });
  return globalThis.__aapProfileHeaderMock.listTabs(config, opts);
}
export async function connectStagehandNative(config, opts) {
  globalThis.__aapProfileHeaderMock.connectCalls.push({ ...config });
  return globalThis.__aapProfileHeaderMock.connect(config, opts);
}
`;

const toDataUrl = source => 'data:text/javascript;charset=utf-8,' + encodeURIComponent(source);

function chainableSchemaStub() {
  const proxy = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === 'then') return undefined;
      return () => proxy;
    },
    apply() { return proxy; },
  });
  return proxy;
}

function makeProvider(name, profileDirectoryName, isDefault = false) {
  return {
    name,
    displayName: name,
    transport: 'stagehand-native',
    profileDirectoryName,
    default: isDefault,
    enabled: true,
    origins: ['http://127.0.0.1:8080'],
  };
}

function makeFakeSession(targetUrl = 'http://127.0.0.1:8080/page') {
  return {
    page: {
      url: () => targetUrl,
      goto: async () => ({ status: 200 }),
      waitForLoadState: async () => {},
      evaluate: async fn => {
        if (typeof fn === 'string') return { currentUrl: targetUrl, readyState: 'complete', hasMainContent: true };
        return targetUrl;
      },
      snapshot: async () => ({ formattedTree: '' }),
      sendCDP: async () => ({}),
      screenshot: async () => Buffer.from(''),
    },
    getDiagnostics: async () => ({
      consoleErrors: [], pageErrors: [], failedRequests: [], dialogs: [], downloads: [], capturedRequests: [], webSocketFrames: [],
    }),
    finish: async () => ({ status: 'closed' }),
  };
}

async function setupDirectTools(t, {
  browserProviders,
  lanePresets = {},
  connect = config => makeFakeSession(),
  listTabs = async () => ({ ok: true, provider: 'profile-a', focusedWindowId: 1, tabs: [] }),
  probe = async () => ({ reachable: true }),
} = {}) {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'aap-profile-header-'));
  const prevDataDir = process.env.AAP_DATA_DIR;
  const prevStateDb = process.env.AAP_STATE_DB;
  process.env.AAP_DATA_DIR = tempRoot;
  process.env.AAP_STATE_DB = path.join(tempRoot, 'state', 'aap.db');
  const configFile = path.join(tempRoot, 'local.json');
  await writeFile(configFile, JSON.stringify({ browserProviders, lanePresets }));

  const mock = {
    connectCalls: [],
    listCalls: [],
    probeCalls: [],
    connect,
    listTabs,
    probe(config) {
      mock.probeCalls.push(config);
      return probe(config);
    },
  };
  const previousMock = globalThis.__aapProfileHeaderMock;
  globalThis.__aapProfileHeaderMock = mock;

  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'zod' || specifier === 'zod/v4') {
        return { url: toDataUrl(zodStubSource), shortCircuit: true };
      }
      if (specifier === '@modelcontextprotocol/sdk/server/mcp.js') {
        return { url: toDataUrl(sdkStubSource), shortCircuit: true };
      }
      if (specifier === './stagehand-native-client.mjs') {
        return { url: toDataUrl(nativeClientMockSource), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  let registerDirectBrowserTools;
  try {
    ({ registerDirectBrowserTools } = await import(
      `./direct-tools.mjs?profile-header-isolation=${++directToolsImportSeq}`
    ));
  } finally {
    hooks.deregister();
  }

  const tools = new Map();
  const server = {
    registerTool(name, _meta, handler) {
      tools.set(name, handler);
    },
  };
  const tabPool = createEphemeralTabPool({ defaultTtlMs: 60_000, maxTtlMs: 60_000, maxSessions: 8 });
  const schemaStub = chainableSchemaStub();
  registerDirectBrowserTools({
    server,
    config: { browserProviders, lanePresets },
    configFile,
    recoveryRoot: path.join(tempRoot, 'recovery'),
    tasks: { signal: new AbortController().signal },
    schemas: {
      startUrl: new Proxy(schemaStub, { get: () => () => schemaStub }),
      mockRouteSchema: schemaStub,
      viewportSchema: schemaStub,
      clipRectSchema: schemaStub,
      colorSchemeSchema: schemaStub,
      recordVideoSchema: schemaStub,
      humanizeSchema: schemaStub,
      attachTabSchema: schemaStub,
    },
    compactDiagnostics: value => value,
    summarizeDiagnosticsCounts: () => null,
    tabPool,
  });

  t.after(async () => {
    await tabPool.closeAll().catch(() => {});
    if (previousMock === undefined) delete globalThis.__aapProfileHeaderMock;
    else globalThis.__aapProfileHeaderMock = previousMock;
    if (prevDataDir === undefined) delete process.env.AAP_DATA_DIR;
    else process.env.AAP_DATA_DIR = prevDataDir;
    if (prevStateDb === undefined) delete process.env.AAP_STATE_DB;
    else process.env.AAP_STATE_DB = prevStateDb;
    await rm(tempRoot, { recursive: true, force: true });
  });

  return { tools, mock, tabPool, configFile, tempRoot };
}

function toolArgs(ctx, name) {
  const handler = ctx.tools.get(name);
  assert.equal(typeof handler, 'function', `tool ${name} must be registered`);
  return (args, extra = { signal: new AbortController().signal }) => handler(args, extra);
}

async function waitUntil(predicate, { timeoutMs = 400, intervalMs = 2 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await delay(intervalMs);
  }
  return await predicate();
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function manualProfileStorage(provider, profileId, profileName, headerName, headerValue) {
  return {
    schema: 'aap.header-profiles',
    version: 1,
    provider,
    masterEnabled: true,
    activeProfileId: profileId,
    updatedAt: '2026-12-20T00:00:00.000Z',
    profiles: [{
      id: profileId,
      name: profileName,
      enabled: true,
      headers: [{ id: 'hdr_' + provider, name: headerName, value: headerValue, enabled: true }],
    }],
  };
}

async function createWorkerProfile(t, {
  provider,
  baseTabId,
  manualStore = null,
  initialRules = [],
} = {}) {
  const liveTabs = new Map();
  const rules = new Map(initialRules.map(rule => [rule.id, plain(rule)]));
  const storage = manualStore ? { aapHeaderProfilesV1: plain(manualStore) } : {};
  const messages = [];
  const state = {
    manualUpdateDelayMs: 0,
    scopedRemoveDelayMs: 0,
    scopedRemoveFailures: 0,
    updateFailureForTabId: null,
  };
  const listeners = {
    onCreated: [],
    onRemoved: [],
    onMessage: [],
    onDebugEvent: [],
    onDetach: [],
    onPortDisconnect: [],
  };
  let nextTabId = baseTabId;

  const chrome = {
    declarativeNetRequest: {
      getSessionRules: async () => [...rules.values()].map(plain),
      updateSessionRules: async ({ addRules = [], removeRuleIds = [] }) => {
        const removesScoped = removeRuleIds.some(id => id >= 1_000_000_000);
        if (removesScoped && state.scopedRemoveDelayMs > 0) {
          await delay(state.scopedRemoveDelayMs);
        }
        if (removesScoped && state.scopedRemoveFailures > 0) {
          state.scopedRemoveFailures -= 1;
          throw new Error('Simulated scoped lane rule removal failure.');
        }
        const touchesManual = removeRuleIds.includes(200_000_000)
          || addRules.some(rule => rule.id === 200_000_000);
        if (touchesManual && state.manualUpdateDelayMs > 0) {
          await delay(state.manualUpdateDelayMs);
        }
        for (const id of removeRuleIds) rules.delete(id);
        for (const rule of addRules) rules.set(rule.id, plain(rule));
      },
    },
    permissions: { contains: async () => true },
    storage: {
      local: {
        get: async key => {
          if (typeof key === 'string') return { [key]: storage[key] === undefined ? undefined : plain(storage[key]) };
          if (Array.isArray(key)) return Object.fromEntries(key.map(item => [item, storage[item]]));
          return plain(storage);
        },
        set: async patch => {
          for (const [key, value] of Object.entries(patch)) storage[key] = plain(value);
        },
      },
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setBadgeTextColor: async () => {},
    },
    tabs: {
      onCreated: { addListener(fn) { listeners.onCreated.push(fn); } },
      onRemoved: { addListener(fn) { listeners.onRemoved.push(fn); } },
      onActivated: { addListener() {} },
      create: async options => {
        const id = ++nextTabId;
        const created = {
          id,
          windowId: options?.windowId ?? 1,
          url: options?.url ?? 'about:blank',
          title: '',
        };
        liveTabs.set(id, created);
        return created;
      },
      update: async (id, patch) => {
        if (state.updateFailureForTabId === id) throw new Error('Simulated child navigation failure.');
        const tab = liveTabs.get(id) ?? { id, windowId: 1, url: 'about:blank', title: '' };
        if (patch?.url) tab.url = patch.url;
        liveTabs.set(id, tab);
        return tab;
      },
      get: async id => liveTabs.get(id) ?? null,
      query: async () => [...liveTabs.values()],
      remove: async id => {
        liveTabs.delete(id);
      },
    },
    debugger: {
      onEvent: { addListener(fn) { listeners.onDebugEvent.push(fn); } },
      onDetach: { addListener(fn) { listeners.onDetach.push(fn); } },
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (target, method) => {
        if (method === 'Target.getTargetInfo') {
          return { targetInfo: { targetId: 'page-' + target.tabId, type: 'page' } };
        }
        return {};
      },
    },
    windows: {
      getLastFocused: async () => ({ id: 1 }),
    },
    runtime: {
      getURL: name => 'chrome-extension://test/' + name,
      onMessage: { addListener(fn) { listeners.onMessage.push(fn); } },
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      sendMessage: async () => {},
      connectNative: () => port,
    },
    alarms: {
      onAlarm: { addListener() {} },
      create() {},
    },
  };
  const port = {
    postMessage: message => messages.push(message),
    onMessage: { addListener() {}, removeListener() {} },
    onDisconnect: { addListener(fn) { listeners.onPortDisconnect.push(fn); } },
  };

  const source = await readFile(new URL('./stagehand-extension/worker.js', import.meta.url), 'utf8');
  const ctx = runInNewContext(
    source + '\n({ respond, manualHeadersReady, reconcileExternalState, connect });',
    { chrome, port, setTimeout, clearTimeout, setImmediate, crypto: globalThis.crypto, URL },
  );
  await ctx.manualHeadersReady;
  ctx.connect();
  await new Promise(resolve => setImmediate(resolve));

  const emitRemoved = tabId => {
    liveTabs.delete(tabId);
    for (const listener of listeners.onRemoved) listener(tabId);
  };

  t.after(() => {
    // Tell the worker the task tab is gone so pending task state does not keep handles alive.
    for (const id of [...liveTabs.keys()]) emitRemoved(id);
  });

  return {
    provider,
    chrome,
    ctx,
    port,
    rules,
    liveTabs,
    messages,
    state,
    emitRemoved,
    simulateDisconnect: () => { for (const listener of listeners.onPortDisconnect) listener(); },
    emitDetach: (tabId, reason = 'debugger_detach:target_closed') => { for (const listener of listeners.onDetach) listener({ tabId }, reason); },
    emitDebugEvent: (source, method, params) => { for (const listener of listeners.onDebugEvent) listener(source, method, params); },
    scopedRules: () => [...rules.values()].filter(rule => rule.id >= 1_000_000_000).map(plain),
    manualRule: () => {
      const rule = rules.get(200_000_000);
      return rule ? plain(rule) : null;
    },
    simulateChildCreate: tabId => {
      liveTabs.set(tabId, { id: tabId, windowId: 1, url: 'about:blank', title: '' });
      for (const listener of listeners.onCreated) listener({ id: tabId, openerTabId: baseTabId + 1, windowId: 1 });
    },
  };
}

test('direct-tools rejects an explicit provider that conflicts with a legacy lane preset before connecting', async t => {
  const ctx = await setupDirectTools(t, {
    browserProviders: [
      makeProvider('profile-a', 'Profile A', true),
      makeProvider('profile-b', 'Profile B'),
    ],
    lanePresets: {
      'legacy-b': { provider: 'profile-b', headers: { 'x-lane-profile': 'lane-b' } },
    },
  });
  const extract = toolArgs(ctx, 'browser_extract');
  const result = await extract({
    startUrl: 'http://127.0.0.1:8080/page',
    provider: 'profile-a',
    lanePreset: 'legacy-b',
    selectors: ['h1'],
  });
  assert.equal(result.isError, true, 'provider/lane preset conflict must fail closed');
  assert.equal(result.structuredContent?.code, 'LANE_PROVIDER_CONFLICT', JSON.stringify(result.structuredContent));
  assert.equal(ctx.mock.connectCalls.length, 0, 'a conflicting lane must never connect to the requested profile');
});

test('direct-tools rejects a lane preset provider conflict on attachTab before listing tabs or connecting', async t => {
  const ctx = await setupDirectTools(t, {
    browserProviders: [
      makeProvider('profile-a', 'Profile A', true),
      makeProvider('profile-b', 'Profile B'),
    ],
    lanePresets: {
      'legacy-b': { provider: 'profile-b', headers: { 'x-lane-profile': 'lane-b' } },
    },
    listTabs: async () => ({
      ok: true,
      provider: 'profile-a',
      focusedWindowId: 1,
      tabs: [{
        tabId: 42,
        windowId: 1,
        index: 0,
        active: true,
        inFocusedWindow: true,
        title: 'Attached',
        url: 'http://127.0.0.1:8080/attached',
        attachable: true,
      }],
    }),
  });
  const inspect = toolArgs(ctx, 'browser_inspect');
  const result = await inspect({
    attachTab: { tabId: 42 },
    provider: 'profile-a',
    lanePreset: 'legacy-b',
    captureScreenshot: false,
  });
  assert.equal(result.isError, true, 'attachTab provider/lane conflict must fail closed');
  assert.equal(result.structuredContent?.code, 'LANE_PROVIDER_CONFLICT', JSON.stringify(result.structuredContent));
  assert.equal(ctx.mock.listCalls.length, 0, 'conflict must be detected before enumerating tabs');
  assert.equal(ctx.mock.connectCalls.length, 0, 'conflict must be detected before connecting');
});

function attachedTabListing(config) {
  return {
    ok: true,
    provider: config.name,
    focusedWindowId: 1,
    tabs: [{
      tabId: 42,
      windowId: 1,
      index: 0,
      active: true,
      inFocusedWindow: true,
      title: 'Attached',
      url: 'http://127.0.0.1:8080/attached',
      attachable: true,
      attachedByAap: false,
      debuggerAttached: false,
    }],
  };
}

test('attachTab with a Header Profile lane preset connects and forwards the resolved lane headers', async t => {
  const ctx = await setupDirectTools(t, {
    browserProviders: [
      makeProvider('profile-a', 'Profile A', true),
      makeProvider('profile-b', 'Profile B'),
    ],
    listTabs: async config => attachedTabListing(config),
  });
  const storeB = normalizeHeaderStore({
    provider: 'profile-b',
    masterEnabled: true,
    activeProfileId: 'p-header-b',
    profiles: [{
      id: 'p-header-b',
      name: 'header-b',
      headers: [{ id: 'h-header-b', name: 'x-header-preset', value: 'from-profile-b', enabled: true }],
    }],
  }, { provider: 'profile-b' });
  await writeProviderHeaderStore(ctx.configFile, 'profile-b', storeB);

  const inspect = toolArgs(ctx, 'browser_inspect');
  const result = await inspect({
    attachTab: { tabId: 42 },
    lanePreset: 'header-b',
    captureScreenshot: false,
  });
  assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent ?? result.content));
  assert.equal(ctx.mock.listCalls.length, 1, 'attachTab must enumerate the resolved profile once');
  assert.equal(ctx.mock.listCalls[0].config.name, 'profile-b');
  assert.equal(ctx.mock.connectCalls.length, 1, 'attachTab must connect exactly once');
  const connected = ctx.mock.connectCalls[0];
  assert.equal(connected.name, 'profile-b');
  assert.equal(connected.lanePreset, 'header-b');
  assert.deepEqual(connected.laneHeaders, { 'x-header-preset': 'from-profile-b' });
  assert.equal(connected.attachTab?.tabId, 42);
  assert.equal(result.structuredContent?.provider, 'profile-b');
  assert.equal(result.structuredContent?.attachedTab?.tabId, 42);
});

test('attachTab with a legacy provider lane preset connects with implicit and explicit matching provider', async t => {
  const ctx = await setupDirectTools(t, {
    browserProviders: [
      makeProvider('profile-a', 'Profile A', true),
      makeProvider('profile-b', 'Profile B'),
    ],
    lanePresets: {
      'legacy-b': {
        provider: 'profile-b',
        headers: { 'x-legacy-lane': 'legacy-b' },
        urlPrefixes: ['http://127.0.0.1:8080/api-b'],
      },
    },
    listTabs: async config => attachedTabListing(config),
  });
  const inspect = toolArgs(ctx, 'browser_inspect');

  for (const [label, extra] of [['implicit provider', {}], ['explicit matching provider', { provider: 'profile-b' }]]) {
    ctx.mock.connectCalls.length = 0;
    const result = await inspect({
      attachTab: { tabId: 42 },
      lanePreset: 'legacy-b',
      captureScreenshot: false,
      ...extra,
    });
    assert.notEqual(result.isError, true, `${label}: ${JSON.stringify(result.structuredContent ?? result.content)}`);
    assert.equal(ctx.mock.connectCalls.length, 1, `${label}: must connect once`);
    const connected = ctx.mock.connectCalls[0];
    assert.equal(connected.name, 'profile-b', label);
    assert.equal(connected.lanePreset, 'legacy-b', label);
    assert.deepEqual(connected.laneHeaders, { 'x-legacy-lane': 'legacy-b' }, label);
    assert.deepEqual(connected.laneUrlPrefixes, ['http://127.0.0.1:8080/api-b'], label);
  }
  assert.equal(ctx.mock.listCalls.length, 2, 'each attachTab call must resolve the tab once');
  assert.ok(ctx.mock.listCalls.every(call => call.config.name === 'profile-b'));
});

test('direct-tools rejects lane headers when reusing an existing sessionId without disturbing the pooled session', async t => {
  const providerA = makeProvider('profile-a', 'Profile A', true);
  const ctx = await setupDirectTools(t, {
    browserProviders: [providerA],
    lanePresets: {
      'legacy-a': { provider: 'profile-a', headers: { 'x-lane-profile': 'lane-a' } },
    },
  });
  const session = makeFakeSession();
  const { sessionId } = await ctx.tabPool.register({
    session,
    selected: providerA,
    ttlMs: 60_000,
    shieldMode: null,
    recoveryUrl: undefined,
  });

  const extract = toolArgs(ctx, 'browser_extract');
  const extractRes = await extract({
    sessionId,
    laneHeaders: { 'x-lane-profile': 'lane-a' },
  });
  assert.equal(extractRes.isError, true, 'sessionId + laneHeaders must fail closed');
  assert.equal(extractRes.structuredContent?.code, 'SESSION_REUSE_OPTION_CONFLICT', JSON.stringify(extractRes.structuredContent));
  assert.equal(ctx.tabPool.has(sessionId), true, 'rejected reuse must not close the pooled session');
  assert.equal(ctx.tabPool.peek(sessionId)?.health, 'ready', 'rejected reuse must not leave the session busy');

  const inspect = toolArgs(ctx, 'browser_inspect');
  const inspectRes = await inspect({
    sessionId,
    lanePreset: 'legacy-a',
    captureScreenshot: false,
  });
  assert.equal(inspectRes.isError, true, 'sessionId + lanePreset must fail closed');
  assert.equal(inspectRes.structuredContent?.code, 'SESSION_REUSE_OPTION_CONFLICT', JSON.stringify(inspectRes.structuredContent));
  assert.equal(ctx.tabPool.has(sessionId), true, 'second rejected reuse must not close the pooled session');
  assert.equal(ctx.tabPool.peek(sessionId)?.health, 'ready', 'second rejected reuse must not leave the session busy');

  const batch = toolArgs(ctx, 'browser_batch');
  const batchRes = await batch({
    sessionId,
    laneUrlPrefixes: ['http://127.0.0.1:8080/api'],
    steps: [{ op: 'read', selector: 'h1' }],
  });
  assert.equal(batchRes.isError, true, 'sessionId + laneUrlPrefixes must fail closed');
  assert.equal(batchRes.structuredContent?.code, 'SESSION_REUSE_OPTION_CONFLICT', JSON.stringify(batchRes.structuredContent));
  assert.equal(ctx.tabPool.has(sessionId), true, 'batch rejection must not close the pooled session');
  assert.equal(ctx.mock.connectCalls.length, 0, 'no fresh connection may be made when reuse is rejected');
});

test('two Chrome profile providers resolve Header Profile lanes independently and keep their files isolated', async t => {
  const providerA = makeProvider('profile-a', 'Profile A', true);
  const providerB = makeProvider('profile-b', 'Profile B');
  const ctx = await setupDirectTools(t, { browserProviders: [providerA, providerB] });

  const storeA = normalizeHeaderStore({
    provider: 'profile-a',
    masterEnabled: true,
    activeProfileId: 'p1',
    profiles: [{ id: 'p1', name: 'staging', headers: [{ id: 'h1', name: 'X-Lane-Profile', value: 'alpha', enabled: true }] }],
  }, { provider: 'profile-a' });
  const storeB = normalizeHeaderStore({
    provider: 'profile-b',
    masterEnabled: true,
    activeProfileId: 'p2',
    profiles: [{ id: 'p2', name: 'staging', headers: [{ id: 'h2', name: 'X-Lane-Profile', value: 'beta', enabled: true }] }],
  }, { provider: 'profile-b' });

  await Promise.all([
    writeProviderHeaderStore(ctx.configFile, 'profile-a', storeA),
    writeProviderHeaderStore(ctx.configFile, 'profile-b', storeB),
  ]);
  const [readA, readB] = await Promise.all([
    readProviderHeaderStore(ctx.configFile, 'profile-a'),
    readProviderHeaderStore(ctx.configFile, 'profile-b'),
  ]);
  assert.equal(readA.provider, 'profile-a');
  assert.equal(readB.provider, 'profile-b');
  assert.equal(readA.profiles[0].headers[0].value, 'alpha');
  assert.equal(readB.profiles[0].headers[0].value, 'beta');

  ctx.mock.connectCalls.length = 0;
  const extract = toolArgs(ctx, 'browser_extract');
  await Promise.all([
    extract({
      startUrl: 'http://127.0.0.1:8080/a',
      provider: 'profile-a',
      lanePreset: 'staging',
      laneUrlPrefixes: ['http://127.0.0.1:8080/api-a'],
      selectors: ['h1'],
    }),
    extract({
      startUrl: 'http://127.0.0.1:8080/b',
      provider: 'profile-b',
      lanePreset: 'staging',
      laneUrlPrefixes: ['http://127.0.0.1:8080/api-b'],
      selectors: ['h1'],
    }),
  ]);

  assert.equal(ctx.mock.connectCalls.length, 2, 'both concurrent lanes must connect once');
  const connectedA = ctx.mock.connectCalls.find(call => call.name === 'profile-a');
  const connectedB = ctx.mock.connectCalls.find(call => call.name === 'profile-b');
  assert.ok(connectedA && connectedB, 'each request must connect to its own provider');
  assert.deepEqual(connectedA.laneHeaders, { 'x-lane-profile': 'alpha' });
  assert.deepEqual(connectedB.laneHeaders, { 'x-lane-profile': 'beta' });
  assert.deepEqual(connectedA.laneUrlPrefixes, ['http://127.0.0.1:8080/api-a']);
  assert.deepEqual(connectedB.laneUrlPrefixes, ['http://127.0.0.1:8080/api-b']);
  assert.equal(connectedA.lanePreset, 'staging');
  assert.equal(connectedB.lanePreset, 'staging');
});

test('direct-tools does not fail over an explicitly requested offline profile to another profile', async t => {
  const ctx = await setupDirectTools(t, {
    browserProviders: [
      makeProvider('profile-a', 'Profile A', true),
      makeProvider('profile-b', 'Profile B'),
    ],
    connect: config => {
      if (config.name === 'profile-b') throw new Error('PROFILE_UNAVAILABLE: profile-b is offline');
      return makeFakeSession();
    },
  });
  const extract = toolArgs(ctx, 'browser_extract');
  const result = await extract({
    startUrl: 'http://127.0.0.1:8080/page',
    provider: 'profile-b',
    selector: 'h1',
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /profile-b is offline/);
  assert.deepEqual(ctx.mock.connectCalls.map(call => call.name), ['profile-b'], 'explicit provider must never borrow profile-a');
});

test('two independent Chrome profile workers keep scoped lane rules, manual exclusions and cleanup isolated', async t => {
  const envA = await createWorkerProfile(t, {
    provider: 'profile-a',
    baseTabId: 200,
    manualStore: manualProfileStorage('profile-a', 'manual-a', 'manual-a-profile', 'X-Manual-Profile', 'manual-a'),
  });
  const envB = await createWorkerProfile(t, {
    provider: 'profile-b',
    baseTabId: 500,
    manualStore: manualProfileStorage('profile-b', 'manual-b', 'manual-b-profile', 'X-Manual-Profile', 'manual-b'),
  });

  await Promise.all([
    envA.ctx.respond(envA.port, {
      id: 1,
      task: 'task-a',
      op: 'open',
      laneHeaders: { 'x-lane-profile': 'lane-a' },
      laneUrlPrefixes: ['http://127.0.0.1:8080/api-a'],
    }),
    envB.ctx.respond(envB.port, {
      id: 1,
      task: 'task-b',
      op: 'open',
      laneHeaders: { 'x-lane-profile': 'lane-b' },
      laneUrlPrefixes: ['http://127.0.0.1:8080/api-b'],
    }),
  ]);
  await Promise.all([
    envA.ctx.respond(envA.port, { id: 2, task: 'task-a', op: 'open_tab', url: 'http://127.0.0.1:8080/api-a/child' }),
    envB.ctx.respond(envB.port, { id: 2, task: 'task-b', op: 'open_tab', url: 'http://127.0.0.1:8080/api-b/child' }),
  ]);

  const assertProfileRules = (env, { label, headerValue, laneValue, expectedTabIds, ownPrefix, foreignTokens }) => {
    const manual = env.manualRule();
    assert.ok(manual, `${label}: manual rule must remain installed`);
    assert.deepEqual(manual.action.requestHeaders, [{ header: 'x-manual-profile', value: headerValue, operation: 'set' }]);
    assert.deepEqual([...manual.condition.excludedTabIds].sort((a, b) => a - b), expectedTabIds, `${label}: manual rule must exclude only own MCP tabs`);
    const scoped = env.scopedRules();
    assert.equal(scoped.length, 2, `${label}: main and child scoped rules must both be installed`);
    for (const rule of scoped) {
      assert.equal(rule.priority, 100);
      assert.deepEqual(rule.action.requestHeaders, [{ header: 'x-lane-profile', value: laneValue, operation: 'set' }]);
      assert.equal(rule.condition.tabIds.length, 1);
      assert.ok(expectedTabIds.includes(rule.condition.tabIds[0]), `${label}: scoped rule must target only own tab ids`);
      assert.ok(rule.condition.regexFilter.includes(ownPrefix), `${label}: scoped rule must target own URL prefix`);
    }
    const serialized = JSON.stringify([...env.rules.values()].map(plain));
    for (const token of foreignTokens) {
      assert.equal(serialized.includes(token), false, `${label}: must not contain foreign profile data ${token}`);
    }
  };

  assertProfileRules(envA, {
    label: 'profile-a',
    headerValue: 'manual-a',
    laneValue: 'lane-a',
    expectedTabIds: [201, 202],
    ownPrefix: 'api-a',
    foreignTokens: ['lane-b', 'manual-b', 'api-b'],
  });
  assertProfileRules(envB, {
    label: 'profile-b',
    headerValue: 'manual-b',
    laneValue: 'lane-b',
    expectedTabIds: [501, 502],
    ownPrefix: 'api-b',
    foreignTokens: ['lane-a', 'manual-a', 'api-a'],
  });

  await Promise.all([
    envA.ctx.respond(envA.port, { id: 3, task: 'task-a', op: 'close' }),
    envB.ctx.respond(envB.port, { id: 3, task: 'task-b', op: 'close' }),
  ]);

  assert.equal(envA.scopedRules().length, 0, 'profile-a task rules must be cleaned');
  assert.equal(envB.scopedRules().length, 0, 'profile-b task rules must be cleaned');
  assert.equal(
    await waitUntil(() => !envA.manualRule()?.condition.excludedTabIds?.length),
    true,
    'profile-a manual rule must drop MCP exclusions after close',
  );
  assert.equal(
    await waitUntil(() => !envB.manualRule()?.condition.excludedTabIds?.length),
    true,
    'profile-b manual rule must drop MCP exclusions after close',
  );
  assert.equal(envA.manualRule()?.action.requestHeaders[0].value, 'manual-a', 'profile-a manual settings must be preserved');
  assert.equal(envB.manualRule()?.action.requestHeaders[0].value, 'manual-b', 'profile-b manual settings must be preserved');
});

test('closing a child tab removes its scoped lane DNR rule while preserving the task and manual rules', async t => {
  const env = await createWorkerProfile(t, {
    provider: 'profile-a',
    baseTabId: 300,
    manualStore: manualProfileStorage('profile-a', 'manual-a', 'manual-a-profile', 'X-Manual-Profile', 'manual-a'),
  });
  await env.ctx.respond(env.port, {
    id: 1,
    task: 'task-a',
    op: 'open',
    laneHeaders: { 'x-lane-profile': 'lane-a' },
    laneUrlPrefixes: ['http://127.0.0.1:8080/api-a'],
  });
  await env.ctx.respond(env.port, { id: 2, task: 'task-a', op: 'open_tab', url: 'http://127.0.0.1:8080/api-a/child' });
  assert.equal(env.scopedRules().length, 2, 'main and child tabs must have scoped rules before child close');

  env.emitRemoved(302);
  const removed = await waitUntil(() => env.scopedRules().length === 1);
  assert.equal(
    removed,
    true,
    `popup close must remove its scoped rule; remaining=${JSON.stringify(env.scopedRules())}`,
  );
  const remaining = env.scopedRules();
  assert.equal(remaining.length, 1);
  assert.deepEqual(remaining[0].condition.tabIds, [301], 'main task tab scoped rule must remain');
  assert.deepEqual([...env.manualRule().condition.excludedTabIds], [301], 'only the live main task tab should stay excluded');
});

test('closing a task awaits manual rule re-sync before replying so exclusions are gone on return', async t => {
  const env = await createWorkerProfile(t, {
    provider: 'profile-a',
    baseTabId: 400,
    manualStore: manualProfileStorage('profile-a', 'manual-a', 'manual-a-profile', 'X-Manual-Profile', 'manual-a'),
  });
  await env.ctx.respond(env.port, {
    id: 1,
    task: 'task-a',
    op: 'open',
    laneHeaders: { 'x-lane-profile': 'lane-a' },
    laneUrlPrefixes: ['http://127.0.0.1:8080/api-a'],
  });
  assert.deepEqual([...env.manualRule().condition.excludedTabIds], [401]);
  env.state.manualUpdateDelayMs = 25;
  await env.ctx.respond(env.port, { id: 2, task: 'task-a', op: 'close' });
  assert.equal(
    env.manualRule()?.condition.excludedTabIds,
    undefined,
    'close reply must not race the manual rule re-sync',
  );
});

test('failed scoped lane removal keeps the install for retry and task close cleans the rule', async t => {
  const env = await createWorkerProfile(t, {
    provider: 'profile-a',
    baseTabId: 460,
  });
  await env.ctx.respond(env.port, {
    id: 1,
    task: 'task-a',
    op: 'open',
    laneHeaders: { 'x-lane-profile': 'lane-a' },
    laneUrlPrefixes: ['http://127.0.0.1:8080/api-a'],
  });
  env.state.scopedRemoveFailures = 1;
  env.state.updateFailureForTabId = 462;
  await env.ctx.respond(env.port, { id: 2, task: 'task-a', op: 'open_tab', url: 'http://127.0.0.1:8080/api-a/child' });
  assert.equal(env.scopedRules().length, 2, 'failed rule removal must leave the child rule visible for retry');

  await env.ctx.respond(env.port, { id: 3, task: 'task-a', op: 'close' });
  assert.equal(
    env.scopedRules().length,
    0,
    `task close must retry and remove the retained child scoped rule; remaining=${JSON.stringify(env.scopedRules())}`,
  );
});

test('AAP.childTabClosed is emitted only after scoped lane cleanup completes', async t => {
  const env = await createWorkerProfile(t, {
    provider: 'profile-a',
    baseTabId: 470,
    manualStore: manualProfileStorage('profile-a', 'manual-a', 'manual-a-profile', 'X-Manual-Profile', 'manual-a'),
  });
  await env.ctx.respond(env.port, {
    id: 1,
    task: 'task-a',
    op: 'open',
    laneHeaders: { 'x-lane-profile': 'lane-a' },
    laneUrlPrefixes: ['http://127.0.0.1:8080/api-a'],
  });
  await env.ctx.respond(env.port, { id: 2, task: 'task-a', op: 'open_tab', url: 'http://127.0.0.1:8080/api-a/child' });
  assert.equal(env.scopedRules().length, 2);
  env.messages.length = 0;
  env.state.scopedRemoveDelayMs = 25;
  env.emitRemoved(472);

  await delay(5);
  const childClosedEarly = env.messages.some(message => message?.type === 'event' && message.method === 'AAP.childTabClosed');
  assert.equal(childClosedEarly, false, 'childTabClosed must not be emitted before DNR cleanup finishes');

  assert.equal(
    await waitUntil(() => env.messages.some(message => message?.type === 'event' && message.method === 'AAP.childTabClosed')),
    true,
    'childTabClosed must still be emitted after cleanup',
  );
  assert.equal(env.scopedRules().length, 1, 'child scoped rule must be removed by the time childTabClosed is emitted');
});

test('failed open_tab removes the child scoped lane rule and manual exclusion', async t => {
  const env = await createWorkerProfile(t, {
    provider: 'profile-a',
    baseTabId: 450,
    manualStore: manualProfileStorage('profile-a', 'manual-a', 'manual-a-profile', 'X-Manual-Profile', 'manual-a'),
  });
  await env.ctx.respond(env.port, {
    id: 1,
    task: 'task-a',
    op: 'open',
    laneHeaders: { 'x-lane-profile': 'lane-a' },
    laneUrlPrefixes: ['http://127.0.0.1:8080/api-a'],
  });
  env.state.updateFailureForTabId = 452;
  await env.ctx.respond(env.port, { id: 2, task: 'task-a', op: 'open_tab', url: 'http://127.0.0.1:8080/api-a/child' });
  assert.equal(env.liveTabs.has(452), false, 'failed child tab must be removed');
  assert.equal(env.scopedRules().length, 1, 'failed child tab scoped rule must be removed');
  assert.deepEqual([...env.manualRule().condition.excludedTabIds], [451], 'failed child tab must not remain in manual exclusions');
});

test('open_tab rejects non-http(s) child URLs before creating a tab or scoped rule', async t => {
  const env = await createWorkerProfile(t, {
    provider: 'profile-a',
    baseTabId: 480,
    manualStore: manualProfileStorage('profile-a', 'manual-a', 'manual-a-profile', 'X-Manual-Profile', 'manual-a'),
  });
  await env.ctx.respond(env.port, {
    id: 1,
    task: 'task-a',
    op: 'open',
    laneHeaders: { 'x-lane-profile': 'lane-a' },
    laneUrlPrefixes: ['http://127.0.0.1:8080/api-a'],
  });
  const tabsBefore = [...env.liveTabs.keys()].sort((a, b) => a - b);
  const invalidUrls = [
    'not a url',
    'chrome://settings/',
    'file:///C:/Windows/win.ini',
    'https://chrome.google.com/webstore/detail/aap-test',
  ];
  for (const [index, url] of invalidUrls.entries()) {
    const replyId = 10 + index;
    await env.ctx.respond(env.port, { id: replyId, task: 'task-a', op: 'open_tab', url });
    const reply = env.messages.find(message => message?.type === 'reply' && message.id === replyId);
    assert.ok(reply, `open_tab(${url}) must reply`);
    assert.match(String(reply.error || ''), /Invalid child tab URL/, `open_tab(${url}) must fail before creating a tab`);
    assert.deepEqual([...env.liveTabs.keys()].sort((a, b) => a - b), tabsBefore, `open_tab(${url}) must not create a child tab`);
    assert.equal(env.scopedRules().length, 1, `open_tab(${url}) must not add a scoped rule`);
    assert.deepEqual([...env.manualRule().condition.excludedTabIds], [481], `open_tab(${url}) must not pollute manual exclusions`);
  }
});

test('worker rejects sensitive/reserved lane headers and malformed prefixes before creating a tab or scoped rule', async t => {
  const env = await createWorkerProfile(t, {
    provider: 'profile-a',
    baseTabId: 600,
    manualStore: manualProfileStorage('profile-a', 'manual-a', 'manual-a-profile', 'X-Manual-Profile', 'manual-a'),
  });
  const beforeTabs = [...env.liveTabs.keys()];
  const badInputs = [
    { laneHeaders: { Authorization: 'Bearer secret' } },
    { laneHeaders: { Cookie: 'sid=secret' } },
    { laneHeaders: { 'X-Api-Key': 'secret' } },
    { laneHeaders: { Host: 'evil.test' } },
    { laneHeaders: { 'X-Lane': 'bad\r\nvalue' } },
    { laneHeaders: {}, laneUrlPrefixes: ['http://127.0.0.1:8080/api-a'] },
    { laneHeaders: { 'x-lane-profile': 'lane-a' }, laneUrlPrefixes: ['ftp://127.0.0.1/api'] },
    { laneHeaders: { 'x-lane-profile': 'lane-a' }, laneUrlPrefixes: ['http://user:secret@127.0.0.1/api'] },
    { laneHeaders: { 'x-lane-profile': 'lane-a' }, laneUrlPrefixes: ['http://127.0.0.1/api?q=secret'] },
    { laneHeaders: { 'x-lane-profile': 'lane-a' }, laneUrlPrefixes: [] },
  ];
  for (const [index, input] of badInputs.entries()) {
    const replyId = 100 + index;
    await env.ctx.respond(env.port, { id: replyId, task: 'bad-' + index, op: 'open', ...input });
    const reply = env.messages.find(message => message?.type === 'reply' && message.id === replyId);
    assert.ok(reply?.error, `open #${index} must fail closed`);
    assert.doesNotMatch(String(reply.error), /secret/);
  }
  assert.deepEqual([...env.liveTabs.keys()], beforeTabs, 'rejected open must not create any tab');
  assert.equal(env.scopedRules().length, 0, 'rejected open must not register scoped rules');
  assert.equal(env.manualRule().condition.excludedTabIds, undefined, 'rejected open must not pollute manual exclusions');
});

test('two profiles two lanes: scoped regex never matches off-domain URLs and one-side disconnect clears its rules while the other keeps working', async t => {
  const envA = await createWorkerProfile(t, {
    provider: 'profile-a',
    baseTabId: 700,
    manualStore: manualProfileStorage('profile-a', 'manual-a', 'manual-a-profile', 'X-Manual-Profile', 'manual-a'),
  });
  const envB = await createWorkerProfile(t, {
    provider: 'profile-b',
    baseTabId: 800,
    manualStore: manualProfileStorage('profile-b', 'manual-b', 'manual-b-profile', 'X-Manual-Profile', 'manual-b'),
  });
  await Promise.all([
    envA.ctx.respond(envA.port, { id: 1, task: 'task-a', op: 'open', laneHeaders: { 'x-lane-profile': 'lane-a' }, laneUrlPrefixes: ['http://127.0.0.1:8080/api-a'] }),
    envB.ctx.respond(envB.port, { id: 1, task: 'task-b', op: 'open', laneHeaders: { 'x-lane-profile': 'lane-b' }, laneUrlPrefixes: ['http://127.0.0.1:8080/api-b'] }),
  ]);
  const rulesA = envA.scopedRules();
  const rulesB = envB.scopedRules();
  assert.equal(rulesA.length, 1);
  assert.equal(rulesB.length, 1);
  const matchA = new RegExp(rulesA[0].condition.regexFilter);
  const matchB = new RegExp(rulesB[0].condition.regexFilter);
  // 白名单域内命中，越域/对侧泳道域/前缀碰撞域均不得命中
  assert.equal(matchA.test('http://127.0.0.1:8080/api-a/orders'), true);
  assert.equal(matchB.test('http://127.0.0.1:8080/api-b/orders'), true);
  for (const url of ['http://127.0.0.1:8080/api-b/orders', 'http://127.0.0.1:8080/outside/a',
    'http://127.0.0.1:8080/api-a-other/orders', 'http://127.0.0.1:8080/api-admin/orders',
    'http://127.0.0.1:8081/api-a/orders', 'https://127.0.0.1:8080/api-a/orders', 'http://evil.test/api-a/orders']) {
    assert.equal(matchA.test(url), false, `profile-a scoped rule must not match ${url}`);
  }
  for (const url of ['http://127.0.0.1:8080/api-a/orders', 'http://127.0.0.1:8080/outside/b',
    'http://127.0.0.1:8081/api-b/orders', 'https://127.0.0.1:8080/api-b/orders', 'http://evil.test/api-b/orders']) {
    assert.equal(matchB.test(url), false, `profile-b scoped rule must not match ${url}`);
  }
  assert.equal(rulesA[0].condition.tabIds.includes(rulesB[0].condition.tabIds[0]), false, 'tab ids must not overlap across profiles');

  // A 侧断连且清理首次失败：残留 scoped 规则必须由断连收口清空，B 侧规则与手动规则保持不变且可继续操作
  envA.state.scopedRemoveFailures = 1;
  envA.emitDetach(701);
  assert.equal(await waitUntil(() => envA.scopedRules().length === 0), true, 'disconnected side must leave zero scoped rules');
  assert.equal(envA.liveTabs.has(701), false, 'disconnected side tab must be closed');
  assert.equal(envB.scopedRules().length, 1, 'other side scoped rule must remain after peer disconnect');
  assert.deepEqual(envB.scopedRules()[0], rulesB[0]);
  assert.equal(envB.manualRule().action.requestHeaders[0].value, 'manual-b');
  // B 侧继续打开子标签并关闭，验证仍可正常工作
  await envB.ctx.respond(envB.port, { id: 2, task: 'task-b', op: 'open_tab', url: 'http://127.0.0.1:8080/api-b/child' });
  assert.equal(envB.scopedRules().length, 2, 'healthy side must keep opening child scoped rules');
  envB.emitRemoved(802);
  assert.equal(await waitUntil(() => envB.scopedRules().length === 1), true);
  await envB.ctx.respond(envB.port, { id: 3, task: 'task-b', op: 'close' });
  assert.equal(envB.scopedRules().length, 0);
  assert.equal(await waitUntil(() => !envB.manualRule()?.condition.excludedTabIds?.length), true);
});

test('same-profile concurrent lanes: one lane detach failure never deletes the peer lane rules; disconnect closes both to zero', async t => {
  const env = await createWorkerProfile(t, {
    provider: 'profile-a',
    baseTabId: 1100,
    manualStore: manualProfileStorage('profile-a', 'manual-a', 'manual-a-profile', 'X-Manual-Profile', 'manual-a'),
  });
  await Promise.all([
    env.ctx.respond(env.port, { id: 1, task: 'task-1', op: 'open', laneHeaders: { 'x-lane-profile': 'lane-1' }, laneUrlPrefixes: ['http://127.0.0.1:8080/lane-1'] }),
    env.ctx.respond(env.port, { id: 2, task: 'task-2', op: 'open', laneHeaders: { 'x-lane-profile': 'lane-2' }, laneUrlPrefixes: ['http://127.0.0.1:8080/lane-2'] }),
  ]);
  const before = env.scopedRules();
  assert.equal(before.length, 2);
  const lane2 = before.find(rule => rule.condition.tabIds[0] === 1102);
  assert.ok(lane2, 'task-2 must own tab 1102 rule');

  // task-1 清理首次失败触发 onDetach：重试清理 task-1，但绝不误删仍活跃的 task-2
  env.state.scopedRemoveFailures = 1;
  env.emitDetach(1101);
  assert.equal(await waitUntil(() => env.scopedRules().length === 1), true, 'only the detached lane rule may be removed');
  assert.deepEqual(env.scopedRules()[0], lane2, 'healthy peer lane rule must survive detach cleanup');
  assert.equal(env.liveTabs.has(1101), false, 'detached task tab closed');
  assert.equal(env.liveTabs.has(1102), true, 'peer task tab still alive');

  // 端口断连：等待全部 closeTab 完成后再清理残留，最终归零
  env.simulateDisconnect();
  assert.equal(await waitUntil(() => env.scopedRules().length === 0), true, 'disconnect must leave zero scoped rules');
  assert.equal(env.liveTabs.size, 0, 'disconnect closes all task tabs');
});

test('worker rejects wrapper objects, case-duplicate headers, oversized headers, all sensitive headers and malformed/collision prefixes', async t => {
  const env = await createWorkerProfile(t, { provider: 'profile-a', baseTabId: 1200 });
  const oversized = Object.fromEntries(Array.from({ length: 8 }, (_, i) => ['x-lane-' + i, 'v'.repeat(700)]));
  const badHeaders = [
    new String('x-lane'),
    ['x-lane', 'a'],
    { 'x-lane': 'a', 'X-Lane': 'b' },
    oversized,
    { Authorization: 'Bearer secret' },
    { 'Proxy-Authorization': 'Basic secret' },
    { Cookie: 'sid=secret' },
    { Origin: 'https://evil.test' },
    { Referer: 'https://evil.test/' },
    { 'Sec-Fetch-Site': 'cross-site' },
    { 'Proxy-Connection': 'keep-alive' },
    { 'Access-Control-Request-Headers': 'x-secret' },
  ];
  const badPrefixes = [
    'http://*/api', 'http://./api', 'http://-/api', 'http://[::1/api', 'http://:8080/api',
    'http://127.0.0.1:99999/api', 'http://127.0.0.1:abc/api', 'http://user@127.0.0.1/api',
    'http://user%40host/api', 'http://127.0.0.1/api?q=1', 'http://127.0.0.1/api#h', 'http://127.0.0.1/a b',
  ];
  const inputs = [
    ...badHeaders.map(laneHeaders => ({ laneHeaders })),
    ...badPrefixes.map(prefix => ({ laneHeaders: { 'x-lane-profile': 'lane-a' }, laneUrlPrefixes: [prefix] })),
  ];
  for (const [index, input] of inputs.entries()) {
    const replyId = 200 + index;
    await env.ctx.respond(env.port, { id: replyId, task: 'bad2-' + index, op: 'open', ...input });
    const reply = env.messages.find(message => message?.type === 'reply' && message.id === replyId);
    assert.ok(reply?.error, `bad input #${index} must fail closed`);
  }
  assert.equal(env.scopedRules().length, 0);
  assert.equal(env.liveTabs.size, 0);

  // 裸 origin 规范化：必须带尾斜杠，不命中同前缀域名或其它端口
  await env.ctx.respond(env.port, { id: 900, task: 'bare', op: 'open', laneHeaders: { 'x-lane-profile': 'lane-a' }, laneUrlPrefixes: ['http://127.0.0.1'] });
  const bare = env.scopedRules();
  assert.equal(bare.length, 1);
  assert.equal(bare[0].condition.regexFilter, '^http://127\\.0\\.0\\.1/');
  const matchBare = new RegExp(bare[0].condition.regexFilter);
  assert.equal(matchBare.test('http://127.0.0.1/api'), true);
  assert.equal(matchBare.test('http://127.0.0.1.evil.test/api'), false);
  assert.equal(matchBare.test('http://127.0.0.1:9999/api'), false);
  await env.ctx.respond(env.port, { id: 901, task: 'bare', op: 'close' });
  assert.equal(env.scopedRules().length, 0);
});

test('mixed-case lane headers are redacted from Network events and never leak', async t => {
  const env = await createWorkerProfile(t, { provider: 'profile-a', baseTabId: 1300 });
  await env.ctx.respond(env.port, { id: 1, task: 'redact', op: 'open', laneHeaders: { 'x-lane-profile': 'lane-secret' }, laneUrlPrefixes: ['http://127.0.0.1:8080/api-a'] });
  env.messages.length = 0;
  // 触发 debugger onEvent（Network.requestWillBeSentExtraInfo 带混合大小写头）
  env.emitDebugEvent({ tabId: 1301 }, 'Network.requestWillBeSentExtraInfo', {
    headers: { 'X-Lane-Profile': 'lane-secret', 'X-Keep': '1' },
  });
  const event = env.messages.find(message => message?.type === 'event' && message.method === 'Network.requestWillBeSentExtraInfo');
  assert.ok(event, 'network event must be forwarded');
  assert.equal(event.params.headers['X-Lane-Profile'], undefined, 'mixed-case lane header must be redacted');
  assert.equal(JSON.stringify(event.params).includes('lane-secret'), false, 'lane header value must not leak');
  assert.equal(event.params.headers['X-Keep'], '1');
  await env.ctx.respond(env.port, { id: 2, task: 'redact', op: 'close' });
});
