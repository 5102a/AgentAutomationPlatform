import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

/**
 * mock 路由永远不会把页面挂死。
 *
 * Fetch 域一旦 enable，匹配的请求就被暂停，必须有人放行。这里锁住三条兜底路径：
 * 正常 fulfill、fulfill 失败时放行、延迟期间标签已关闭时直接放行。
 * 任何一条漏掉，页面就会永远转圈——这比测试失败严重得多。
 */

const event = { addListener() {} };

function createHarness({ fulfillRejects = false } = {}) {
  const commands = [];
  const replies = [];
  let onEvent;
  const port = { postMessage: r => replies.push(r), onMessage: event, onDisconnect: event };
  const chrome = {
    tabs: {
      onCreated: event, onRemoved: event,
      create: async () => ({ id: 31, windowId: 3 }),
      remove: async () => {},
      get: async id => ({ id, windowId: 3, url: 'about:blank', title: '' }),
      query: async () => [],
      group: async () => 1,
    },
    debugger: {
      onEvent: { addListener(fn) { onEvent = fn; } },
      onDetach: event,
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (_t, method, params) => {
        commands.push({ method, params });
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'page', type: 'page' } };
        if (method === 'Fetch.fulfillRequest' && fulfillRejects) throw new Error('no such request');
        return {};
      },
    },
    windows: {
      getLastFocused: async () => ({ id: 3, state: 'normal' }),
      get: async () => ({ id: 3, state: 'normal' }),
      update: async () => {},
    },
    tabGroups: { TAB_GROUP_ID_NONE: -1, query: async () => [], get: async () => ({ title: 'AAP' }), update: async () => {} },
    runtime: { onMessage: event, onInstalled: event, onStartup: event, getURL: p => p },
    alarms: { onAlarm: event, create() {} },
    scripting: { executeScript: async () => [{ result: null }] },
    storage: { local: { get: async () => ({}), set: async () => {} } },
  };
  return { chrome, port, replies, commands, getOnEvent: () => onEvent };
}

async function boot(h) {
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const timers = [];
  const respond = runInNewContext(source + '\nnative = port; respond;', {
    chrome: h.chrome, port: h.port, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {}, TextEncoder, btoa, crypto: globalThis.crypto,
    setInterval: () => 0, clearInterval() {},
  });
  await respond(h.port, { id: 1, task: 'mock', op: 'open', mockRoutes: [
    { urlPattern: '*/api/write*', method: 'POST', status: 200, body: { ok: true } },
  ] });
  return { respond, timers };
}

const paused = requestId => ({
  tabId: 31, sessionId: undefined,
  method: 'Fetch.requestPaused',
  params: { requestId, request: { url: 'https://x.test/api/write', method: 'POST' } },
});

test('匹配的请求被 fulfill，未匹配的被 continue —— 两者都会放行', async () => {
  const h = createHarness();
  await boot(h);
  const onEvent = h.getOnEvent();
  onEvent({ tabId: 31 }, 'Fetch.requestPaused', paused('r1').params);
  onEvent({ tabId: 31 }, 'Fetch.requestPaused', { requestId: 'r2', request: { url: 'https://x.test/api/other', method: 'GET' } });
  await new Promise(r => setTimeout(r, 20));
  const methods = h.commands.map(c => c.method);
  assert.ok(methods.includes('Fetch.fulfillRequest'), 'matched request must be fulfilled');
  assert.ok(methods.includes('Fetch.continueRequest'), 'unmatched request must be continued');
});

test('fulfill 失败时退化为放行，请求不会永远挂起', async () => {
  const h = createHarness({ fulfillRejects: true });
  await boot(h);
  h.getOnEvent()({ tabId: 31 }, 'Fetch.requestPaused', paused('r3').params);
  await new Promise(r => setTimeout(r, 40));
  const methods = h.commands.map(c => c.method);
  assert.ok(methods.includes('Fetch.fulfillRequest'));
  assert.ok(methods.includes('Fetch.continueRequest'), 'a failed fulfill must fall back to continuing the request');
});

test('延迟路由会排入定时器，不会立即放行也不会丢失请求', async () => {
  const h = createHarness();
  const { respond, timers } = await boot(h);
  // 关闭已有任务，避免 tabId 冲突，然后开一个仅带延迟路由的任务
  await respond(h.port, { id: 2, task: 'mock', op: 'close' });
  await respond(h.port, { id: 3, task: 'late', op: 'open', mockRoutes: [
    { urlPattern: '*/api/slow*', method: 'POST', status: 200, body: {}, delayMs: 5000 },
  ] });
  h.getOnEvent()({ tabId: 31 }, 'Fetch.requestPaused', { requestId: 'r4', request: { url: 'https://x.test/api/slow', method: 'POST' } });
  const delayed = timers.find(t => t.ms === 5000);
  assert.ok(delayed, 'delayMs 必须排入定时器，而不是同步响应');
  assert.equal(h.commands.filter(c => c.method === 'Fetch.fulfillRequest').length, 0, '在延迟到期前不得提前响应');
  delayed.fn();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(h.commands.some(c => c.method === 'Fetch.fulfillRequest'), '到期后必须完成请求');
});
