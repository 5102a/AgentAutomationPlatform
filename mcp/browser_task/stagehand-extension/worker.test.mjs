import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('task opens in an inactive tab and filters front activation', async () => {
  const created = [];
  const commands = [];
  const replies = [];
  const event = { addListener() {} };
  const port = { postMessage: reply => replies.push(reply) };
  let window = { id: 3 };
  const chrome = {
    tabs: {
      onCreated: event, onRemoved: event,
      create: async options => {
        created.push(options);
        return { id: 7, windowId: 3 };
      },
    },
    debugger: {
      onEvent: event, onDetach: event,
      attach: async () => {},
      sendCommand: async (_target, method) => {
        commands.push(method);
        return { targetInfo: { targetId: 'page', type: 'page' } };
      },
    },
    windows: {
      getLastFocused: async () => window,
      update: () => assert.fail('The task must not activate a window'),
    },
    runtime: { onMessage: event, onInstalled: event, onStartup: event },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const respond = runInNewContext(source + '\nnative = port; respond;', { chrome, port });
  await respond(port, { id: 1, task: 'tab', op: 'open', background: false });
  await respond(port, { id: 2, task: 'tab', op: 'command', method: 'Page.bringToFront' });
  assert.equal(created[0]?.active, false);
  assert.equal(created[0]?.windowId, 3);
  assert.deepEqual(commands, ['Page.enable', 'Runtime.enable', 'Network.enable', 'Emulation.setFocusEmulationEnabled', 'Page.setWebLifecycleState', 'Target.getTargetInfo']);
  assert.equal(replies[1]?.error, undefined);
  assert.equal(replies[1]?.id, 2);
  window = undefined;
  await respond(port, { id: 3, task: 'no-window', op: 'open' });
  assert.match(replies[2]?.error, /existing Chrome window/);
  assert.equal(created.length, 1);
});

test('Fetch commands are limited to tasks opened for extension modules', async () => {
  const replies = [];
  const commands = [];
  const event = { addListener() {} };
  const port = { postMessage: reply => replies.push(reply) };
  const chrome = {
    tabs: { onCreated: event, onRemoved: event, create: async () => ({ id: 7, windowId: 3 }), remove: async () => {} },
    debugger: {
      onEvent: event, onDetach: event, attach: async () => {}, detach: async () => {},
      sendCommand: async (_target, method) => {
        commands.push(method);
        return { targetInfo: { targetId: 'page', type: 'page' } };
      },
    },
    windows: { getLastFocused: async () => ({ id: 3 }) },
    runtime: { onMessage: event, onInstalled: event, onStartup: event },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const respond = runInNewContext(source + '\nnative = port; respond;', { chrome, port });
  await respond(port, { id: 1, task: 'normal', op: 'open' });
  await respond(port, { id: 2, task: 'normal', op: 'command', method: 'Fetch.enable' });
  assert.match(replies[1]?.error, /Command unavailable/);
  await respond(port, { id: 3, task: 'module', op: 'open', extensionEvents: true });
  await respond(port, { id: 4, task: 'module', op: 'command', method: 'Fetch.enable', params: { patterns: [] } });
  assert.equal(replies[3]?.error, undefined);
  assert.ok(commands.includes('Fetch.enable'));
});

test('reload op rejects while tasks are active and invokes chrome.runtime.reload when idle', async () => {
  const replies = [];
  let reloaded = false;
  const event = { addListener() {} };
  const port = { postMessage: reply => replies.push(reply) };
  const chrome = {
    tabs: {
      onCreated: event,
      onRemoved: event,
      create: async () => ({ id: 9, windowId: 1 }),
      remove: async () => {},
    },
    debugger: {
      onEvent: event,
      onDetach: event,
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => ({ targetInfo: { targetId: 'page', type: 'page' } }),
    },
    windows: { getLastFocused: async () => ({ id: 1 }) },
    runtime: {
      onMessage: event,
      onInstalled: event,
      onStartup: event,
      reload() { reloaded = true; },
    },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const respond = runInNewContext(source + '\nnative = port; respond;', { chrome, port, setTimeout: fn => { fn(); return 0; } });
  await respond(port, { id: 1, task: 't1', op: 'open' });
  await respond(port, { id: 2, task: 'extension-reload', op: 'reload' });
  assert.match(replies[1]?.error, /Active browser tasks/);
  assert.equal(reloaded, false);
  await respond(port, { id: 3, task: 't1', op: 'close' });
  await respond(port, { id: 4, task: 'extension-reload', op: 'reload' });
  assert.equal(replies[3]?.result?.reloading, true);
  assert.equal(reloaded, true);
});

test('lane tabs install scoped headers before navigation and worker resume, then clear before detach', async () => {
  const calls = [];
  const replies = [];
  let onDebugEvent;
  let createTab = async () => ({ id: 9, windowId: 1 });
  const event = { addListener() {} };
  const port = { postMessage: reply => replies.push(reply) };
  const chrome = {
    tabs: {
      onCreated: event, onRemoved: event,
      create: () => createTab(),
      remove: async id => { calls.push(['remove', id]); },
    },
    debugger: {
      onEvent: { addListener(listener) { onDebugEvent = listener; } }, onDetach: event,
      attach: async () => {},
      detach: async () => { calls.push(['detach']); },
      sendCommand: async (target, method, params) => {
        calls.push([method, target.sessionId, params?.headers && JSON.stringify(params.headers)]);
        return { targetInfo: { targetId: 'page', type: 'page' } };
      },
    },
    windows: { getLastFocused: async () => ({ id: 1 }) },
    runtime: { onMessage: event, onInstalled: event, onStartup: event },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const respond = runInNewContext(source + '\nnative = port; respond;', { chrome, port });
  const laneHeaders = { 'x-test-lane': 'temporary' };
  await respond(port, { id: 1, task: 'lane', op: 'open', laneHeaders });
  assert.deepEqual(calls.map(([method]) => method), [
    'Page.enable', 'Runtime.enable', 'Network.enable',
    'Emulation.setFocusEmulationEnabled', 'Page.setWebLifecycleState',
    'Network.enable', 'Network.setExtraHTTPHeaders', 'Target.setAutoAttach', 'Target.getTargetInfo',
  ]);
  const worker = { sessionId: 'child', targetInfo: { type: 'worker' }, waitingForDebugger: true };
  onDebugEvent({ tabId: 9 }, 'Target.attachedToTarget', worker);
  assert.equal(replies.some(reply => reply.type === 'event'), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.slice(9).map(([method, child]) => [method, child]), [
    ['Network.enable', 'child'], ['Network.setExtraHTTPHeaders', 'child'], ['Target.setAutoAttach', 'child'], ['Runtime.runIfWaitingForDebugger', 'child'],
  ]);
  assert.equal(replies.at(-1).method, 'Target.attachedToTarget');
  onDebugEvent({ tabId: 9 }, 'Network.requestWillBeSent', { request: { headers: { 'X-Test-Lane': 'temporary', Accept: 'text/html' } } });
  assert.equal(JSON.stringify(replies.at(-1).params.request.headers), '{"Accept":"text/html"}');
  onDebugEvent({ tabId: 9 }, 'Target.attachedToTarget', { sessionId: 'shared', targetInfo: { type: 'service_worker' } });
  await respond(port, { id: 2, task: 'lane', op: 'command', method: 'Network.setExtraHTTPHeaders', params: { headers: {} } });
  assert.match(replies.at(-1).error, /Command unavailable/);
  await respond(port, { id: 3, task: 'lane', op: 'close', keepOpen: true });
  assert.deepEqual(calls.slice(13), [
    ['Network.setExtraHTTPHeaders', undefined, '{}'], ['Network.setExtraHTTPHeaders', 'child', '{}'], ['detach'],
  ]);

  const created = Promise.withResolvers();
  const createStarted = Promise.withResolvers();
  createTab = () => { createStarted.resolve(); return created.promise; };
  const opening = respond(port, { id: 4, task: 'cancelled', op: 'open', laneHeaders });
  await createStarted.promise;
  const closing = respond(port, { id: 5, task: 'cancelled', op: 'close' });
  created.resolve({ id: 10, windowId: 1 });
  await Promise.all([opening, closing]);
  assert.deepEqual(calls.slice(16), [['remove', 10]]);
  assert.match(replies.find(reply => reply.id === 4).error, /closed before opening/);
});

test('DNR installs and removes only owned tab rules, including close during installation', async () => {
  const order = [];
  const replies = [];
  const firstOwned = 1_000_000_000;
  const rules = new Map([[3, { id: 3 }], [firstOwned, { id: firstOwned }]]);
  let permission = true;
  let nextTab = 9;
  let pause;
  const event = { addListener() {} };
  const port = { postMessage: reply => replies.push(reply) };
  const chrome = {
    declarativeNetRequest: {
      getSessionRules: async () => [...rules.values()],
      updateSessionRules: async ({ addRules = [], removeRuleIds = [] }) => {
        if (addRules.length && pause) {
          pause.started.resolve();
          await pause.finish.promise;
        }
        for (const id of removeRuleIds) rules.delete(id);
        for (const rule of addRules) rules.set(rule.id, rule);
        order.push(addRules.length ? 'add' : 'remove');
      },
    },
    permissions: { contains: async () => permission },
    tabs: {
      onCreated: event, onRemoved: event,
      create: async () => ({ id: nextTab++, windowId: 1 }),
      remove: async id => order.push('close:' + id),
    },
    debugger: {
      onEvent: event, onDetach: event,
      attach: async () => {},
      detach: async () => order.push('detach'),
      sendCommand: async (_, method) => {
        order.push(method);
        return { targetInfo: { targetId: 'page', type: 'page' } };
      },
    },
    windows: { getLastFocused: async () => ({ id: 1 }) },
    runtime: { onMessage: event, onInstalled: event, onStartup: event },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const respond = runInNewContext(source + '\nnative = port; respond;', { chrome, port });
  const scoped = { laneHeaders: { 'x-lane': 'test' }, laneUrlPrefixes: ['https://api.test/v1+/'] };
  await respond(port, { id: 1, task: 'lane', op: 'open', ...scoped });
  assert.equal(replies.at(-1).error, undefined);
  const rule = rules.get(firstOwned);
  assert.equal(JSON.stringify(rule.condition.tabIds), '[9]');
  assert.equal(JSON.stringify(rule.condition.excludedResourceTypes), '["websocket"]');
  const match = new RegExp(rule.condition.regexFilter);
  assert.ok(match.test('https://api.test/v1+/items'));
  for (const excluded of ['https://apiXtest/v1+/items', 'https://api.test/v11/items', 'https://cdn.test/v1+/items']) {
    assert.equal(match.test(excluded), false);
  }
  assert.equal(rule.action.requestHeaders[0].operation, 'set');
  assert.ok(order.indexOf('add') < order.indexOf('Target.getTargetInfo'));
  assert.ok(!order.includes('Network.setExtraHTTPHeaders'));
  await respond(port, { id: 2, task: 'lane', op: 'close', keepOpen: true });
  assert.deepEqual(order.slice(-2), ['remove', 'detach']);
  assert.deepEqual([...rules.keys()], [3]);

  permission = false;
  await respond(port, { id: 3, task: 'denied', op: 'open', ...scoped });
  assert.match(replies.at(-1).error, /Chrome access/);
  assert.equal(order.at(-1), 'close:10');
  permission = true;
  pause = { started: Promise.withResolvers(), finish: Promise.withResolvers() };
  const opening = respond(port, { id: 4, task: 'cancelling', op: 'open', ...scoped });
  await pause.started.promise;
  const closing = respond(port, { id: 5, task: 'cancelling', op: 'close' });
  pause.finish.resolve();
  await Promise.all([opening, closing]);
  assert.deepEqual(order.slice(-3), ['add', 'remove', 'close:11']);
  assert.deepEqual([...rules.keys()], [3]);
});

test('tab grouping creates one blue AAP group and reuses it across concurrent tasks and popups', async () => {
  const groups = [];
  const groupedCalls = [];
  const updatedGroups = [];
  let onCreated;
  let nextTabId = 20;
  const event = { addListener() {} };
  const port = { postMessage() {} };
  const chrome = {
    tabs: {
      onCreated: { addListener(fn) { onCreated = fn; } },
      onRemoved: event,
      create: async ({ windowId }) => {
        const tab = { id: ++nextTabId, windowId };
        onCreated?.({ ...tab, openerTabId: undefined });
        return tab;
      },
      group: async ({ groupId, createProperties, tabIds }) => {
        groupedCalls.push({ groupId, windowId: createProperties?.windowId, tabIds });
        if (groupId !== undefined) return groupId;
        const createdGroup = { id: 500 + groups.length, windowId: createProperties.windowId, title: '' };
        groups.push(createdGroup);
        return createdGroup.id;
      },
      remove: async () => {},
    },
    tabGroups: {
      query: async ({ windowId, title }) => groups.filter(g => g.windowId === windowId && g.title === title),
      update: async (id, props) => {
        updatedGroups.push({ id, ...props });
        const g = groups.find(item => item.id === id);
        if (g && props.title) g.title = props.title;
      },
    },
    debugger: {
      onEvent: event, onDetach: event,
      attach: async () => {},
      sendCommand: async () => ({ targetInfo: { targetId: 'page', type: 'page' } }),
    },
    windows: { getLastFocused: async () => ({ id: 7 }) },
    runtime: { onMessage: event, onInstalled: event, onStartup: event },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const respond = runInNewContext(source + '\nnative = port; respond;', { chrome, port });
  await Promise.all([
    respond(port, { id: 1, task: 't1', op: 'open' }),
    respond(port, { id: 2, task: 't2', op: 'open' }),
  ]);
  // Simulate a popup opened by t1 (tabId 21)
  onCreated({ id: 99, windowId: 7, openerTabId: 21 });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(groups.length, 1);
  assert.deepEqual(updatedGroups, [{ id: 500, title: 'AAP', color: 'blue', collapsed: false }]);
  assert.equal(groupedCalls.length, 3);
  assert.equal(groupedCalls[1].groupId, 500);
  assert.equal(groupedCalls[2].groupId, 500);
  assert.deepEqual([...groupedCalls[2].tabIds], [99]);
});

test('mockRoutes installs Fetch.enable, fulfills matching GET/POST routes with UTF-8 JSON, and continues unmatched requests', async () => {
  const sent = [];
  let onDebugEvent;
  const event = { addListener() {} };
  const port = { postMessage() {} };
  const chrome = {
    tabs: {
      onCreated: event, onRemoved: event,
      create: async () => ({ id: 31, windowId: 1 }),
      remove: async () => {},
    },
    debugger: {
      onEvent: { addListener(fn) { onDebugEvent = fn; } },
      onDetach: event,
      attach: async () => {},
      sendCommand: async (_target, method, params) => {
        sent.push({ method, params });
        return { targetInfo: { targetId: 'page', type: 'page' } };
      },
    },
    windows: { getLastFocused: async () => ({ id: 1 }) },
    runtime: { onMessage: event, onInstalled: event, onStartup: event },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const respond = runInNewContext(source + '\nnative = port; respond;', { chrome, port, TextEncoder, btoa });
  const mockRoutes = [
    { urlPattern: '*/api/v1/user*', method: 'GET', status: 200, headers: { 'content-type': 'application/json' }, body: '{"name":"测试"}' },
    { urlPattern: '*/api/v1/order*', method: 'POST', status: 201, headers: { 'x-mock': '1', 'content-type': 'application/json' }, body: '{"id":"ORD-1"}' },
  ];
  await respond(port, { id: 1, task: 'mock-task', op: 'open', mockRoutes });
  const enableCall = sent.find(c => c.method === 'Fetch.enable');
  assert.equal(enableCall?.params?.patterns?.length, 2);

  // 1) Matching GET request
  onDebugEvent({ tabId: 31 }, 'Fetch.requestPaused', { requestId: 'r1', request: { url: 'http://127.0.0.1/api/v1/user?id=1', method: 'GET' } });
  // 2) Matching POST request
  onDebugEvent({ tabId: 31 }, 'Fetch.requestPaused', { requestId: 'r2', request: { url: 'http://127.0.0.1/api/v1/order', method: 'POST' } });
  // 3) Unmatched method (GET on POST-only route) -> must continueRequest
  onDebugEvent({ tabId: 31 }, 'Fetch.requestPaused', { requestId: 'r3', request: { url: 'http://127.0.0.1/api/v1/order', method: 'GET' } });

  const fulfill1 = sent.find(c => c.method === 'Fetch.fulfillRequest' && c.params.requestId === 'r1');
  const fulfill2 = sent.find(c => c.method === 'Fetch.fulfillRequest' && c.params.requestId === 'r2');
  const cont3 = sent.find(c => c.method === 'Fetch.continueRequest' && c.params.requestId === 'r3');

  assert.equal(fulfill1.params.responseCode, 200);
  assert.equal(Buffer.from(fulfill1.params.body, 'base64').toString('utf8'), '{"name":"测试"}');
  assert.equal(fulfill2.params.responseCode, 201);
  assert.ok(fulfill2.params.responseHeaders.some(h => h.name === 'x-mock' && h.value === '1'));
  assert.ok(cont3);
});

test('concurrent open/close isolates tabs without cross-killing and restores user environment on auto-close vs keepOpen', async () => {
  const existingTabs = new Set([1, 2]); // User's original tabs must stay untouched
  const detached = [];
  let onCreated;
  let nextTabId = 100;
  const event = { addListener() {} };
  const port = { postMessage() {} };
  const chrome = {
    tabs: {
      onCreated: { addListener(fn) { onCreated = fn; } },
      onRemoved: event,
      create: async ({ windowId }) => {
        const id = ++nextTabId;
        existingTabs.add(id);
        // Fire onCreated with openerTabId=undefined while peer tasks are still opening
        onCreated?.({ id, windowId, openerTabId: undefined });
        return { id, windowId };
      },
      remove: async id => { existingTabs.delete(id); },
      get: async id => (existingTabs.has(id) ? { id } : null),
    },
    debugger: {
      onEvent: event, onDetach: event,
      attach: async () => {},
      detach: async ({ tabId }) => { detached.push(tabId); },
      sendCommand: async () => ({ targetInfo: { targetId: 'page', type: 'page' } }),
    },
    windows: { getLastFocused: async () => ({ id: 1 }) },
    runtime: { onMessage: event, onInstalled: event, onStartup: event },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const respond = runInNewContext(source + '\nnative = port; respond;', { chrome, port });

  // Open 4 tasks concurrently (tabs 101, 102, 103, 104)
  await Promise.all([
    respond(port, { id: 1, task: 'c1', op: 'open' }),
    respond(port, { id: 2, task: 'c2', op: 'open' }),
    respond(port, { id: 3, task: 'c3', op: 'open' }),
    respond(port, { id: 4, task: 'c4', op: 'open' }),
  ]);
  // Task c1 opens a popup (tab 201)
  existingTabs.add(201);
  onCreated({ id: 201, windowId: 1, openerTabId: 101 });

  // Auto-close c1 & c2 (keepOpen: false): must close 101, popup 201, and 102; must NOT touch 103, 104, or user tabs 1, 2
  await respond(port, { id: 5, task: 'c1', op: 'close', keepOpen: false });
  await respond(port, { id: 6, task: 'c2', op: 'close', keepOpen: false });
  assert.equal(existingTabs.has(101), false);
  assert.equal(existingTabs.has(201), false);
  assert.equal(existingTabs.has(102), false);
  assert.equal(existingTabs.has(103), true);
  assert.equal(existingTabs.has(104), true);
  assert.equal(existingTabs.has(1), true);
  assert.equal(existingTabs.has(2), true);

  // Close c3 with keepOpen: true: must keep tab 103 open and detach debugger only
  await respond(port, { id: 7, task: 'c3', op: 'close', keepOpen: true });
  assert.equal(existingTabs.has(103), true);
  assert.ok(detached.includes(103));

  // Auto-close c4: environment restored to user's tabs + kept tab 103
  await respond(port, { id: 8, task: 'c4', op: 'close', keepOpen: false });
  assert.equal(existingTabs.has(104), false);
  assert.deepEqual([...existingTabs].sort((a, b) => a - b), [1, 2, 103]);
});

test('profile-scoped Network cookie CDP commands are allowlisted on task tabs', async () => {
  const sent = [];
  const replies = [];
  const event = { addListener() {} };
  const port = { postMessage: reply => replies.push(reply) };
  const chrome = {
    tabs: {
      onCreated: event,
      onRemoved: event,
      create: async () => ({ id: 42, windowId: 1 }),
      remove: async () => {},
    },
    debugger: {
      onEvent: event,
      onDetach: event,
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (_target, method, params) => {
        sent.push({ method, params });
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'page', type: 'page' } };
        if (method === 'Network.getAllCookies') return { cookies: [{ name: 'sid', value: 'abc', domain: '.example.com' }] };
        return {};
      },
    },
    windows: { getLastFocused: async () => ({ id: 1 }) },
    runtime: { onMessage: event, onInstalled: event, onStartup: event },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const respond = runInNewContext(source + '\nnative = port; respond;', { chrome, port });
  await respond(port, { id: 1, task: 'cookie-sync', op: 'open' });
  await respond(port, { id: 2, task: 'cookie-sync', op: 'command', method: 'Network.getAllCookies', params: {} });
  await respond(port, { id: 3, task: 'cookie-sync', op: 'command', method: 'Network.clearBrowserCookies', params: {} });
  await respond(port, { id: 4, task: 'cookie-sync', op: 'command', method: 'Network.setCookies', params: { cookies: [] } });
  assert.equal(replies[1]?.error, undefined);
  assert.equal(replies[1]?.result?.cookies?.[0]?.name, 'sid');
  assert.equal(replies[2]?.error, undefined);
  assert.equal(replies[3]?.error, undefined);
  assert.deepEqual(
    sent.filter(item => item.method.startsWith('Network.')).map(item => item.method),
    ['Network.enable', 'Network.getAllCookies', 'Network.clearBrowserCookies', 'Network.setCookies'],
  );
});

test('closing active child tab falls back activeTabId to main tab and primary detach awaits closeTab before signaling detached', async () => {
  let onRemoved;
  const sent = [];
  const messages = [];
  let nextTabId = 100;
  let resolveSlowRemove;
  const event = { addListener() {} };
  const port = { postMessage: msg => messages.push(msg) };
  const chrome = {
    tabs: {
      onCreated: event,
      onRemoved: { addListener(fn) { onRemoved = fn; } },
      create: async ({ url } = {}) => ({ id: ++nextTabId, windowId: 1, url: url || 'about:blank', title: 't' }),
      get: async tabId => ({ id: tabId, windowId: 1, url: `https://example.test/tab/${tabId}`, title: `Tab ${tabId}` }),
      remove: async tabId => {
        if (tabId === 101) await new Promise(r => { resolveSlowRemove = r; });
      },
    },
    debugger: {
      onEvent: event,
      onDetach: event,
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (target, method) => {
        sent.push({ tabId: target.tabId, method });
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: `page-${target.tabId}`, type: 'page' } };
        return {};
      },
    },
    windows: { getLastFocused: async () => ({ id: 1 }) },
    runtime: { onMessage: event, onInstalled: event, onStartup: event },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const respond = runInNewContext(source + '\nnative = port; respond;', { chrome, port, setTimeout, clearTimeout });

  await respond(port, { id: 1, task: 'multi', op: 'open' });
  await respond(port, { id: 2, task: 'multi', op: 'open_tab', url: 'https://example.test/child' });
  await respond(port, { id: 3, task: 'multi', op: 'switch_tab', tabId: 102 });

  // Remove active child tab 102 -> activeTabId must fall back to primary tab 101
  onRemoved(102);
  await new Promise(r => setImmediate(r));
  sent.length = 0;
  await respond(port, { id: 4, task: 'multi', op: 'command', method: 'Runtime.evaluate', params: { expression: '1+1' } });
  assert.ok(sent.some(s => s.tabId === 101 && s.method === 'Runtime.evaluate'), 'commands must route back to primary tab 101 after child tab closes');

  // Remove primary tab 101 -> detached must wait until closeTab completes so immediate recovery open(task='multi') succeeds
  onRemoved(101);
  await new Promise(r => setImmediate(r));
  assert.equal(messages.some(m => m.type === 'detached'), false, 'detached must not fire before closeTab finishes');
  resolveSlowRemove();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(messages.some(m => m.type === 'detached' && m.task === 'multi'), true);
  // Immediate reopen for recovery with same task ID succeeds without "Task tab already exists"
  await respond(port, { id: 5, task: 'multi', op: 'open' });
  assert.equal(messages.find(m => m.id === 5)?.error, undefined);
});

test('manual Header Profiles install DNR rules excluding MCP task tabs and switching to empty config leaves MCP rules untouched', async () => {
  const rules = new Map();
  const storage = {};
  const badgeUpdates = [];
  const nativeSaves = [];
  let failStorage = false;
  let failRules = false;
  let onMessage;
  let onTabCreated;
  let nextTabId = 200;
  const event = { addListener() {} };
  const port = {
    postMessage(message) {
      if (message.type !== 'header_profiles_save') return;
      nativeSaves.push(message.store);
      ctx.resolveHeaderReqReply({ reqId: message.reqId, provider: 'work', store: message.store });
    },
  };
  const chrome = {
    declarativeNetRequest: {
      getSessionRules: async () => [...rules.values()],
      updateSessionRules: async ({ addRules = [], removeRuleIds = [] }) => {
        if (failRules) throw new Error('DNR rejected the rule update');
        for (const id of removeRuleIds) rules.delete(id);
        for (const rule of addRules) rules.set(rule.id, rule);
      },
    },
    permissions: { contains: async () => true },
    storage: {
      local: {
        get: async key => (typeof key === 'string' ? { [key]: storage[key] } : { ...storage }),
        set: async patch => {
          if (failStorage) throw new Error('Browser storage unavailable');
          Object.assign(storage, patch);
        },
      },
    },
    action: {
      setBadgeText: async v => { badgeUpdates.push(v.text); },
      setBadgeBackgroundColor: async () => {},
      setBadgeTextColor: async () => {},
    },
    tabs: {
      onCreated: { addListener(fn) { onTabCreated = fn; } },
      onRemoved: event,
      create: async opts => ({ id: ++nextTabId, windowId: 1, url: opts?.url || 'about:blank' }),
      update: async (id, patch) => ({ id, windowId: 1, url: patch?.url || '' }),
      get: async id => ({ id, windowId: 1, url: 'about:blank' }),
      remove: async () => {},
    },
    debugger: {
      onEvent: event,
      onDetach: event,
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => ({ targetInfo: { targetId: 'page', type: 'page' } }),
    },
    windows: { getLastFocused: async () => ({ id: 1 }) },
    runtime: {
      getURL: name => `chrome-extension://test/${name}`,
      onMessage: { addListener(fn) { onMessage = fn; } },
      onInstalled: event,
      onStartup: event,
      sendMessage: async () => {},
    },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const ctx = runInNewContext(source + '\nnative = port; state = { canUnpair: true }; ({ respond, manualHeadersReady, resolveHeaderReqReply });', {
    chrome, port, setTimeout, clearTimeout,
  });
  await ctx.manualHeadersReady;

  const sendPopup = req => new Promise(resolve => {
    onMessage(req, { url: 'chrome-extension://test/pair.html' }, resolve);
  });

  // 1. 用户在面板激活 Header Profile（含启用条 + 禁用条）
  const saveRes = await sendPopup({
    type: 'headers_save',
    store: {
      masterEnabled: true,
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: 'staging-order',
          enabled: true,
          headers: [
            { id: 'h1', name: 'X-Canary-Env', value: 'staging_v1', enabled: true },
            { id: 'h2', name: 'X-Disabled', value: '0', enabled: false },
          ],
        },
      ],
    },
  });
  assert.equal(saveRes.ok, true);
  const manualRule1 = rules.get(200_000_000);
  assert.ok(manualRule1, 'manual DNR session rule must be installed at id 200_000_000');
  assert.equal(manualRule1.priority, 10);
  assert.deepEqual(JSON.parse(JSON.stringify(manualRule1.action.requestHeaders)), [{ header: 'x-canary-env', value: 'staging_v1', operation: 'set' }]);
  assert.equal(manualRule1.condition.excludedTabIds, undefined);
  assert.equal(badgeUpdates.at(-1), '1');
  assert.equal(saveRes.synced, true);

  const nextStore = structuredClone(saveRes.store);
  nextStore.profiles[0].headers[1].enabled = true;
  failStorage = true;
  const storageFailure = await sendPopup({ type: 'headers_save', store: nextStore });
  assert.equal(storageFailure.message, 'Browser storage unavailable');
  assert.equal(storage.aapHeaderProfilesV1.profiles[0].headers[1].enabled, false);
  assert.equal(nativeSaves.length, 1);
  assert.equal(rules.get(200_000_000), manualRule1);
  failStorage = false;

  failRules = true;
  const rulesFailure = await sendPopup({ type: 'headers_save', store: nextStore });
  assert.equal(rulesFailure.ok, true);
  assert.equal(rulesFailure.rulesApplied, false);
  assert.equal(rulesFailure.synced, true);
  assert.equal(storage.aapHeaderProfilesV1.profiles[0].headers[1].enabled, true);
  assert.equal(nativeSaves.at(-1).profiles[0].headers[1].enabled, true);
  assert.equal(rules.get(200_000_000), manualRule1);
  assert.equal(badgeUpdates.at(-1), '1');
  failRules = false;
  const retry = await sendPopup({ type: 'headers_save', store: nextStore });
  assert.equal(retry.rulesApplied, true);
  assert.equal(rules.get(200_000_000).action.requestHeaders.length, 2);
  assert.equal(badgeUpdates.at(-1), '2');

  // 2. MCP 打开带 scoped laneHeaders 的任务 Tab -> 自动把该 Tab 加入 excludedTabIds，物理隔离手动 Header
  await ctx.respond(port, {
    id: 1,
    task: 'mcp-1',
    op: 'open',
    laneHeaders: { 'x-mcp-lane': 'canary' },
    laneUrlPrefixes: ['https://api.example.test/'],
  });
  const manualRuleWithMcp = rules.get(200_000_000);
  assert.deepEqual([...manualRuleWithMcp.condition.excludedTabIds], [201]);
  const mcpScopedRules = [...rules.values()].filter(r => r.id >= 1_000_000_000);
  assert.equal(mcpScopedRules.length, 1);
  assert.equal(mcpScopedRules[0].priority, 100);
  assert.deepEqual([...mcpScopedRules[0].condition.tabIds], [201]);

  // 3. MCP Tab 打开弹出子标签 -> 子标签也立刻被排除在手动 Header 之外
  onTabCreated({ id: 250, openerTabId: 201, windowId: 1 });
  await new Promise(r => setImmediate(r));
  assert.deepEqual([...rules.get(200_000_000).condition.excludedTabIds], [201, 250]);

  // 4. 用户手动切换到「空配置」 -> 仅清除 200_000_000 手动规则与角标，MCP 任务规则完全不受影响
  await sendPopup({
    type: 'headers_save',
    store: {
      masterEnabled: true,
      activeProfileId: null,
      profiles: saveRes.store.profiles,
    },
  });
  assert.equal(rules.has(200_000_000), false);
  assert.equal(badgeUpdates.at(-1), '');
  assert.equal([...rules.values()].filter(r => r.id >= 1_000_000_000).length, 2, 'both primary and popup MCP scoped lane rules must survive manual empty config switch');

  await ctx.respond(port, { id: 2, task: 'mcp-1', op: 'close' });
  assert.equal([...rules.values()].filter(r => r.id >= 1_000_000_000).length, 0);
});

test('header_profiles_updated with empty store from already-paired provider clears local profiles instead of resurrecting them', async () => {
  const rules = new Map();
  const storage = {
    aapHeaderProfilesV1: {
      schema: 'aap.header-profiles',
      version: 1,
      provider: 'work',
      masterEnabled: true,
      activeProfileId: 'p1',
      updatedAt: '2026-12-08T00:00:00.000Z',
      profiles: [{ id: 'p1', name: 'old', enabled: true, headers: [{ id: 'h1', name: 'x-old', value: '1', enabled: true }] }],
    },
  };
  const posted = [];
  let onPortMessage;
  const event = { addListener() {} };
  const port = {
    postMessage: msg => posted.push(msg),
    onMessage: { addListener(fn) { onPortMessage = fn; } },
    onDisconnect: event,
  };
  const chrome = {
    declarativeNetRequest: {
      getSessionRules: async () => [...rules.values()],
      updateSessionRules: async ({ addRules = [], removeRuleIds = [] }) => {
        for (const id of removeRuleIds) rules.delete(id);
        for (const rule of addRules) rules.set(rule.id, rule);
      },
    },
    storage: {
      local: {
        get: async key => (typeof key === 'string' ? { [key]: storage[key] } : { ...storage }),
        set: async patch => Object.assign(storage, patch),
      },
    },
    tabs: { onCreated: event, onRemoved: event },
    debugger: { onEvent: event, onDetach: event },
    windows: { getLastFocused: async () => ({ id: 1 }) },
    runtime: {
      connectNative: () => port,
      onMessage: event,
      onInstalled: event,
      onStartup: event,
      sendMessage: async () => {},
    },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const ctx = runInNewContext(source + '\n({ connect, manualHeadersReady });', { chrome, setTimeout, clearTimeout, crypto });
  await ctx.manualHeadersReady;
  assert.equal(rules.has(200_000_000), true);
  void ctx.connect();
  onPortMessage({
    type: 'header_profiles_updated',
    provider: 'work',
    store: { schema: 'aap.header-profiles', version: 1, provider: 'work', masterEnabled: true, activeProfileId: null, updatedAt: '', profiles: [] },
  });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(storage.aapHeaderProfilesV1.profiles.length, 0);
  assert.equal(rules.has(200_000_000), false);
  assert.equal(posted.some(m => m.type === 'header_profiles_save'), false, 'must NOT overwrite empty remote store with stale local profiles');
});

test('manual pairing keeps local state until confirmed unpair and disables auto-enrollment', { timeout: 2000 }, async () => {
  const instance = '1cb2d680-7c28-4c6c-b54a-6ec2a2e35af0';
  const storage = { identity: { instance } };
  const messages = [];
  const listeners = new Set();
  const event = { addListener() {} };
  let onPopupMessage;
  let unpairStatuses = [];
  const pairedStatus = { canApproveCurrent: false, canUnpair: true, overview: [{ current: true, instanceBound: true }] };
  const emit = state => {
    for (const listener of [...listeners]) listener({ type: 'status', ...state });
  };
  const port = {
    postMessage(message) {
      messages.push(message);
      if (message.type === 'hello') emit({ canApproveCurrent: false });
      if (message.type === 'approve_current') {
        emit({ canApproveCurrent: true });
        emit(pairedStatus);
      }
      if (message.type === 'unpair') for (const status of unpairStatuses) emit(status);
    },
    onMessage: {
      addListener: listener => listeners.add(listener),
      removeListener: listener => listeners.delete(listener),
    },
    onDisconnect: event,
  };
  const chrome = {
    storage: {
      local: {
        get: async key => ({ [key]: storage[key] }),
        set: async patch => Object.assign(storage, patch),
      },
    },
    tabs: { onCreated: event, onRemoved: event },
    debugger: { onEvent: event, onDetach: event },
    runtime: {
      connectNative: () => port,
      getURL: path => 'chrome-extension://test/' + path,
      onMessage: { addListener(fn) { onPopupMessage = fn; } },
      onInstalled: event,
      onStartup: event,
    },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const { connect, manualHeaderState } = runInNewContext(source + '\n({ connect, manualHeaderState });', {
    chrome, crypto, clearTimeout,
    setTimeout: (fn, delay) => setTimeout(fn, delay === 4000 ? 0 : delay),
  });

  await connect();
  const popup = request => new Promise(resolve => {
    assert.equal(onPopupMessage(request, { url: chrome.runtime.getURL('pair.html') }, resolve), true);
  });
  await popup({ type: 'approve_current' });
  emit({ canApproveCurrent: true });
  assert.equal(onPopupMessage(
    { type: 'approve_current' }, { url: chrome.runtime.getURL('other.html') }, () => assert.fail('Untrusted page'),
  ), undefined);
  assert.deepEqual(messages.map(message => message.type), ['hello']);
  assert.equal(storage.identity.token, undefined);

  const paired = await popup({ type: 'approve_current', provider: 'Profile 11', instance: 'forged' });
  assert.equal(paired.canUnpair, true);
  assert.deepEqual(messages.map(message => message.type), ['hello', 'approve_current']);
  const enrollment = messages[1];
  assert.deepEqual(Object.keys(enrollment).sort(), ['instance', 'token', 'type']);
  assert.equal(enrollment.instance, instance);
  assert.match(enrollment.token, /^[a-f0-9]{64}$/);
  assert.equal(storage.identity.token, enrollment.token);
  assert.equal(listeners.size, 1);
  await popup({ type: 'approve_current' });
  assert.equal(messages.length, 2);

  manualHeaderState.provider = 'chrome-current';
  manualHeaderState.activeTasks = [{ id: 'same-profile-task' }];
  for (const response of [{ message: 'Unpair refused' }, pairedStatus, null]) {
    emit(pairedStatus);
    unpairStatuses = response ? [response] : [];
    await popup({ type: 'unpair' });
    assert.equal(storage.identity.token, enrollment.token);
    assert.equal(manualHeaderState.provider, 'chrome-current');
    assert.equal(manualHeaderState.activeTasks.length, 1);
  }
  emit(pairedStatus);
  unpairStatuses = [pairedStatus, { canApproveCurrent: true }];
  const unpaired = await popup({ type: 'unpair' });
  assert.equal(unpaired.canApproveCurrent, true);
  assert.equal(storage.identity.autoPairDisabled, true);
  assert.equal(storage.identity.token, undefined);
  assert.equal(manualHeaderState.provider, '');
  assert.equal(manualHeaderState.activeTasks.length, 0);
});

test('attachTab operates in-place on an existing user tab without creating, grouping, ungrouping, recording in ledger, or closing it (or its child popups)', async () => {
  const createdTabs = [];
  const groupedCalls = [];
  const ungroupedCalls = [];
  const removedTabs = [];
  const detachedTabs = [];
  const commands = [];
  const replies = [];
  const storage = {};
  const rules = new Map();
  let onCreated;
  const event = { addListener() {} };
  const port = { postMessage: reply => replies.push(reply) };
  const tabMap = new Map([
    [42, { id: 42, windowId: 5, index: 2, active: true, pinned: false, groupId: 77, title: 'Half-filled Form', url: 'https://app.example.test/form' }],
    [43, { id: 43, windowId: 5, index: 3, active: false, pinned: false, groupId: 88, title: 'AAP BG Tab', url: 'https://app.example.test/bg' }],
    [44, { id: 44, windowId: 5, index: 4, active: false, pinned: false, groupId: -1, title: 'Extensions', url: 'chrome://extensions' }],
  ]);
  const groupMap = new Map([
    [77, { id: 77, windowId: 5, title: 'UserWork', color: 'green' }],
    [88, { id: 88, windowId: 5, title: 'AAP', color: 'blue' }],
  ]);
  const chrome = {
    declarativeNetRequest: {
      getSessionRules: async () => [...rules.values()],
      updateSessionRules: async ({ addRules = [], removeRuleIds = [] }) => {
        for (const id of removeRuleIds) rules.delete(id);
        for (const rule of addRules) rules.set(rule.id, rule);
      },
    },
    storage: {
      local: {
        get: async key => (typeof key === 'string' ? { [key]: storage[key] } : { ...storage }),
        set: async patch => Object.assign(storage, patch),
      },
    },
    tabs: {
      onCreated: { addListener(fn) { onCreated = fn; } },
      onRemoved: event,
      onActivated: event,
      onUpdated: event,
      query: async (filter = {}) => [...tabMap.values()].filter(t => (
        (filter.groupId === undefined || t.groupId === filter.groupId)
        && (filter.windowId === undefined || t.windowId === filter.windowId)
        && (filter.active === undefined || t.active === filter.active)
      )),
      get: async id => tabMap.get(id) ?? null,
      create: async opts => {
        createdTabs.push(opts);
        const child = { id: 99, windowId: opts.windowId ?? 5, index: 5, active: false, groupId: -1, url: opts.url || 'about:blank', title: 'Child' };
        tabMap.set(child.id, child);
        return child;
      },
      group: async opts => { groupedCalls.push(opts); return 88; },
      ungroup: async ids => { ungroupedCalls.push(ids); },
      remove: async id => { removedTabs.push(id); },
    },
    tabGroups: {
      query: async filter => [...groupMap.values()].filter(g => (!filter?.title || g.title === filter.title) && (!filter?.windowId || g.windowId === filter.windowId)),
      get: async id => groupMap.get(id) ?? null,
    },
    debugger: {
      onEvent: event,
      onDetach: event,
      getTargets: async () => [],
      attach: async () => {},
      detach: async ({ tabId }) => { detachedTabs.push(tabId); },
      sendCommand: async ({ tabId }, method, params) => {
        commands.push({ tabId, method, params });
        if (method === 'Target.getTargetInfo') {
          return { targetInfo: { targetId: `page-${tabId}`, type: 'page', url: tabMap.get(tabId)?.url || '' } };
        }
        return {};
      },
    },
    windows: {
      getLastFocused: async () => ({ id: 5, state: 'normal' }),
      get: async () => ({ id: 5, state: 'normal' }),
      update: async () => assert.fail('Must not disturb window state when foreground=false'),
    },
    runtime: { onMessage: event, onInstalled: event, onStartup: event },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const ctx = runInNewContext(source + '\nnative = port; ({ respond, reconcileExternalState });', { chrome, port, setTimeout, clearTimeout });

  // 1) list_browser_tabs returns accurate metadata & attachability
  await ctx.respond(port, { id: 1, task: 'tabs-list', op: 'list_browser_tabs' });
  const listed = replies.at(-1).result;
  assert.equal(listed.focusedWindowId, 5);
  assert.equal(listed.tabs.length, 3);
  const userTab = listed.tabs.find(t => t.tabId === 42);
  assert.equal(userTab.groupTitle, 'UserWork');
  assert.equal(userTab.inAapGroup, false);
  assert.equal(userTab.attachable, true);
  assert.equal(listed.tabs.find(t => t.tabId === 43).inAapGroup, true);
  assert.equal(listed.tabs.find(t => t.tabId === 44).attachable, false);

  // 2) open with attachTab attaches in-place without creating or grouping
  await ctx.respond(port, { id: 2, task: 't-attach', op: 'open', attachTab: { tabId: 42 } });
  const opened = replies.at(-1);
  assert.equal(opened.error, undefined);
  assert.equal(opened.result.attachedTab.tabId, 42);
  assert.equal(opened.result.attachedTab.userOwned, true);
  assert.equal(opened.result.attachedTab.groupTitle, 'UserWork');
  assert.equal(createdTabs.length, 0, 'must NOT create a new tab');
  assert.equal(groupedCalls.length, 0, 'must NOT move user tab into AAP group');
  assert.equal(storage.aapManagedTabsV1, undefined, 'must NOT write user tab to managed auto-reap ledger');

  // 3) child popup spawned from user tab is tracked for switch_tab, NOT grouped into AAP, NOT recorded in ledger
  const popupTab = { id: 55, windowId: 5, index: 3, groupId: 77, openerTabId: 42, url: 'https://app.example.test/popup', title: 'Popup' };
  tabMap.set(55, popupTab);
  onCreated(popupTab);
  assert.equal(groupedCalls.length, 0, 'popup from user-owned tab must NOT be moved to AAP group');
  assert.equal(storage.aapManagedTabsV1, undefined, 'popup from user-owned tab must NOT enter auto-reap ledger');

  // 4) open_tab inside attached user task also skips AAP group and ledger
  await ctx.respond(port, { id: 3, task: 't-attach', op: 'open_tab', url: 'https://app.example.test/help' });
  assert.equal(replies.at(-1).error, undefined);
  assert.equal(groupedCalls.length, 0, 'open_tab child from user-owned task must NOT be moved to AAP group');

  // 5) close with keepOpen=false still detaches cleanly and NEVER closes or ungroups user tab or its child tabs
  await ctx.respond(port, { id: 4, task: 't-attach', op: 'close', keepOpen: false });
  assert.equal(replies.at(-1).error, undefined);
  assert.deepEqual(detachedTabs, [42]);
  assert.deepEqual(removedTabs, [], 'must NEVER close user tab or child tabs');
  assert.deepEqual(ungroupedCalls, [], 'must NEVER ungroup user tab from its original group');

  // 6) reconciler sweep never removes user tab 42 (only AAP group tab 43)
  await ctx.reconcileExternalState({ activeTaskIds: [], forceGroupSweep: true });
  assert.equal(removedTabs.includes(42), false, 'reconciler must NEVER close user tab');
  assert.equal(removedTabs.includes(55), false, 'reconciler must NEVER close user popup tab');
  assert.equal(removedTabs.includes(99), false, 'reconciler must NEVER close child tab from user-owned task');
});

test('worker binds preset dialog handlers to tabId+documentEpoch, emits two-phase dialog events, and enforces strictContext', async () => {
  const messages = [];
  let onDebugEvent;
  let failDialogCommand = false;
  const sentCdp = [];
  const event = { addListener() {} };
  const port = { postMessage: msg => messages.push(msg) };
  let nextTabId = 300;
  const chrome = {
    tabs: {
      onCreated: event,
      onRemoved: event,
      create: async () => ({ id: ++nextTabId, windowId: 1 }),
      get: async id => ({ id, windowId: 1, url: 'https://example.test', active: false }),
      remove: async () => {},
    },
    debugger: {
      onEvent: { addListener(fn) { onDebugEvent = fn; } },
      onDetach: event,
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (target, method, params) => {
        sentCdp.push({ target, method, params });
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'page-301', type: 'page' } };
        if (method === 'Page.handleJavaScriptDialog' && failDialogCommand) {
          throw new Error('No dialog is showing');
        }
        return {};
      },
    },
    windows: { getLastFocused: async () => ({ id: 1 }) },
    runtime: { onMessage: event, onInstalled: event, onStartup: event },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const respond = runInNewContext(source + '\nnative = port; respond;', { chrome, port, setTimeout, clearTimeout });

  await respond(port, { id: 1, task: 'dlg', op: 'open', dialogPolicy: 'dismiss' });
  await respond(port, { id: 2, task: 'dlg', op: 'set_dialog_handler', action: 'accept', promptText: 'ok-1' });
  assert.equal(messages.at(-1).result?.nextDialog?.documentEpoch, 0);

  // Navigate top frame -> documentEpoch increments to 1, stale epoch 0 nextDialog must NOT apply.
  onDebugEvent({ tabId: 301 }, 'Page.frameNavigated', { frame: { id: 'main', url: 'https://example.test/next' } });
  onDebugEvent({ tabId: 301 }, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Leave?' });
  await new Promise(r => setImmediate(r));
  const openingEv = messages.find(m => m.method === 'AAP.dialogOpening');
  const handledEv = messages.find(m => m.method === 'AAP.dialogHandled');
  assert.equal(openingEv?.params?.dialogSeq, 1);
  assert.equal(openingEv?.params?.documentEpoch, 1);
  assert.equal(openingEv?.params?.handledAction, 'dismiss', 'stale epoch-0 nextDialog must not apply after navigation');
  assert.equal(handledEv?.params?.dialogSeq, 1);

  // When handleJavaScriptDialog rejects, worker must emit AAP.dialogFailed.
  failDialogCommand = true;
  await respond(port, { id: 3, task: 'dlg', op: 'set_dialog_handler', action: 'accept', promptText: 'retry' });
  onDebugEvent({ tabId: 301 }, 'Page.javascriptDialogOpening', { type: 'prompt', message: 'Enter' });
  await new Promise(r => setImmediate(r));
  const failedEv = messages.find(m => m.method === 'AAP.dialogFailed');
  assert.equal(failedEv?.params?.dialogSeq, 2);
  assert.match(failedEv?.params?.error || '', /No dialog is showing/);

  // strictContext rejects silent contextId deletion after switching to another tab.
  messages.length = 0;
  chrome.tabs.update = async () => ({ id: 302, windowId: 1 });
  await respond(port, { id: 4, task: 'dlg', op: 'open_tab', url: 'https://example.test/child' });
  await respond(port, { id: 5, task: 'dlg', op: 'switch_tab', tabId: messages.at(-1).result.tabId });
  await respond(port, { id: 6, task: 'dlg', op: 'command', method: 'Runtime.evaluate', params: { expression: '1+1', contextId: 9 }, strictContext: true });
  assert.match(messages.at(-1).error || '', /STRICT_CONTEXT_MISMATCH/);
});
