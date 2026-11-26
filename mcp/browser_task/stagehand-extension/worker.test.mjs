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
  assert.deepEqual(commands, ['Target.getTargetInfo']);
  assert.equal(replies[1]?.error, undefined);
  assert.equal(replies[1]?.id, 2);
  window = undefined;
  await respond(port, { id: 3, task: 'no-window', op: 'open' });
  assert.match(replies[2]?.error, /existing Chrome window/);
  assert.equal(created.length, 1);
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
  assert.deepEqual(calls.map(([method]) => method), ['Network.enable', 'Network.setExtraHTTPHeaders', 'Target.setAutoAttach', 'Target.getTargetInfo']);
  const worker = { sessionId: 'child', targetInfo: { type: 'worker' }, waitingForDebugger: true };
  onDebugEvent({ tabId: 9 }, 'Target.attachedToTarget', worker);
  assert.equal(replies.some(reply => reply.type === 'event'), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.slice(4).map(([method, child]) => [method, child]), [
    ['Network.enable', 'child'], ['Network.setExtraHTTPHeaders', 'child'], ['Target.setAutoAttach', 'child'], ['Runtime.runIfWaitingForDebugger', 'child'],
  ]);
  assert.equal(replies.at(-1).method, 'Target.attachedToTarget');
  onDebugEvent({ tabId: 9 }, 'Network.requestWillBeSent', { request: { headers: { 'X-Test-Lane': 'temporary', Accept: 'text/html' } } });
  assert.equal(JSON.stringify(replies.at(-1).params.request.headers), '{"Accept":"text/html"}');
  onDebugEvent({ tabId: 9 }, 'Target.attachedToTarget', { sessionId: 'shared', targetInfo: { type: 'service_worker' } });
  await respond(port, { id: 2, task: 'lane', op: 'command', method: 'Network.setExtraHTTPHeaders', params: { headers: {} } });
  assert.match(replies.at(-1).error, /Command unavailable/);
  await respond(port, { id: 3, task: 'lane', op: 'close', keepOpen: true });
  assert.deepEqual(calls.slice(8), [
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
  assert.deepEqual(calls.slice(11), [['remove', 10]]);
  assert.match(replies.find(reply => reply.id === 4).error, /closed before opening/);
});
