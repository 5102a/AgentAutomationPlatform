import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  createMockRouteEvaluator,
  normalizeMockRoutes,
  stripMockRoutesForExtension,
} from '../mock-routes.mjs';

/**
 * WEB-06 接口 Mock / CDP 错误矩阵。
 *
 * 覆盖：
 * - 成功 / 空数据 / 冲突 / 超时 / 服务错误 的声明式快路径与命中事件
 * - 未命中按原路径放行
 * - 编码 handler 的成功、跳过、抛错、超时、非法返回值
 * - 宿主不可用 / 断连 / 超时 / 未知 decision 时 Request 阶段必须 fail-closed，不得静默走真实网络
 * - Response 阶段 handler 失败返回 502 且不泄漏真实响应体
 * - 移除模拟后不再启用 Fetch 拦截
 */

const event = { addListener() {} };
const SOURCE_URL = new URL('./worker.js', import.meta.url);
const flush = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

function createHarness({ evaluator = null, evaluate = null, getResponseBody = null } = {}) {
  const commands = [];
  const events = [];
  const detached = [];
  const mockEvals = [];
  const timers = [];
  const listeners = {
    onEvent: null,
    onDetach: [],
    tabsRemoved: [],
    tabsCreated: [],
    portMessage: [],
    portDisconnect: [],
  };
  let api = null;
  let seq = 0;
  const pending = new Map();

  const handleMockEval = msg => {
    const reply = decision => api.resolveMockEvalReply({ evalId: msg.evalId, decision });
    if (evaluate) { evaluate(msg, reply); return; }
    if (!evaluator) {
      reply({ action: 'fail', failReason: 'Failed', handlerError: 'Mock evaluator unavailable' });
      return;
    }
    try {
      const decision = evaluator.evaluate({ phase: msg.phase, request: msg.request, response: msg.response ?? null });
      reply(decision);
    } catch (error) {
      reply({ action: 'fail', failReason: 'Failed', handlerError: String(error?.message || error).slice(0, 500) });
    }
  };

  const port = {
    postMessage(msg) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'reply') {
        const waiter = pending.get(msg.id);
        if (!waiter) return;
        pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error));
        else waiter.resolve(msg.result);
        return;
      }
      if (msg.type === 'event') { events.push(msg); return; }
      if (msg.type === 'detached') { detached.push(msg); return; }
      if (msg.type === 'mock_eval') { mockEvals.push(msg); handleMockEval(msg); return; }
    },
    onMessage: { addListener(fn) { listeners.portMessage.push(fn); }, removeListener(fn) { const i = listeners.portMessage.indexOf(fn); if (i >= 0) listeners.portMessage.splice(i, 1); } },
    onDisconnect: { addListener(fn) { listeners.portDisconnect.push(fn); } },
  };

  const chrome = {
    tabs: {
      onCreated: { addListener(fn) { listeners.tabsCreated.push(fn); } },
      onRemoved: { addListener(fn) { listeners.tabsRemoved.push(fn); } },
      create: async () => ({ id: 31, windowId: 3 }),
      remove: async () => {},
      get: async id => ({ id, windowId: 3, url: 'about:blank', title: '' }),
      query: async () => [],
      group: async () => 1,
      ungroup: async () => {},
    },
    debugger: {
      onEvent: { addListener(fn) { listeners.onEvent = fn; } },
      onDetach: { addListener(fn) { listeners.onDetach.push(fn); } },
      attach: async () => {},
      detach: async () => {},
      getTargets: async () => [],
      sendCommand: async (_target, method, params) => {
        commands.push({ method, params });
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'page', type: 'page' } };
        if (method === 'Fetch.getResponseBody') {
          return getResponseBody || { body: JSON.stringify({ source: 'real', price: 100 }), base64Encoded: false };
        }
        return {};
      },
    },
    windows: {
      getLastFocused: async () => ({ id: 3, state: 'normal' }),
      get: async () => ({ id: 3, state: 'normal' }),
      update: async () => {},
    },
    tabGroups: { TAB_GROUP_ID_NONE: -1, query: async () => [], get: async () => ({ title: 'AAP' }), update: async () => {} },
    runtime: {
      onMessage: event, onInstalled: event, onStartup: event,
      getURL: p => p,
      connectNative: () => port,
    },
    alarms: { onAlarm: event, create() {} },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {}, setBadgeTextColor() {} },
    permissions: { contains: async () => false },
    downloads: { search: async () => [], onChanged: event },
    storage: {
      local: {
        get: async () => ({ identity: { instance: '00000000-0000-4000-8000-000000000001' } }),
        set: async () => {},
      },
    },
  };

  const call = (op, payload = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    api.respond(port, { id, op, ...payload });
  });

  return {
    chrome, port, commands, events, detached, mockEvals, timers, listeners,
    call,
    setApi(value) { api = value; },
    async boot({ task = 'mock', mockRoutes = [], open = true } = {}) {
      const source = await readFile(SOURCE_URL, 'utf8');
      api = runInNewContext(source + '\n({ respond, resolveMockEvalReply, connect });', {
        chrome, port,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout() {},
        TextEncoder, TextDecoder, btoa, atob,
        crypto: globalThis.crypto,
        setInterval: () => 0, clearInterval() {},
      });
      api.connect();
      await flush(5);
      if (open) {
        const result = await call('open', { task, mockRoutes });
        assert.ok(result?.targetInfo, 'open 应返回 targetInfo');
      }
      return api;
    },
  };
}

const requestPaused = (requestId, url, { method = 'GET', headers = {}, postData, networkId } = {}) => ({
  requestId,
  ...(networkId ? { networkId } : {}),
  request: {
    url,
    method,
    headers,
    ...(postData !== undefined ? { postData } : {}),
  },
});

const responsePaused = (requestId, url, { method = 'GET', headers = {}, status = 200, responseHeaders = [], networkId } = {}) => ({
  requestId,
  ...(networkId ? { networkId } : {}),
  request: { url, method, headers },
  responseStatusCode: status,
  responseHeaders,
});

const capturedFor = (h, url) => h.events
  .filter(e => e.method === 'AAP.mockRequestCaptured' && e.params.url === url)
  .map(e => e.params);

test('声明式状态矩阵：成功/空数据/冲突/超时/服务错误/延迟均准确命中并记录命中事件', async () => {
  const routes = normalizeMockRoutes([
    { urlPattern: '*/api/success*', method: 'GET', status: 200, body: { source: 'mock', ok: true } },
    { urlPattern: '*/api/empty-list*', method: 'GET', status: 200, body: { source: 'mock', items: [] } },
    { urlPattern: '*/api/empty*', method: 'GET', status: 204, body: '' },
    { urlPattern: '*/api/conflict*', method: 'GET', status: 409, body: { source: 'mock', error: 'conflict' } },
    { urlPattern: '*/api/timeout*', method: 'GET', failReason: 'TimedOut' },
    { urlPattern: '*/api/server-error*', method: 'GET', status: 503, body: { source: 'mock', error: 'unavailable' } },
    { urlPattern: '*/api/slow*', method: 'GET', status: 200, delayMs: 250, body: { source: 'mock', delayed: true } },
  ]);
  const h = createHarness({ evaluator: createMockRouteEvaluator(routes) });
  await h.boot({ task: 'matrix', mockRoutes: stripMockRoutesForExtension(routes) });
  const onEvent = h.listeners.onEvent;
  assert.ok(onEvent, 'worker 应注册 debugger.onEvent');

  const cases = [
    ['s1', 'https://x.test/api/success', 'success'],
    ['e1', 'https://x.test/api/empty', 'empty'],
    ['el1', 'https://x.test/api/empty-list', 'empty-list'],
    ['c1', 'https://x.test/api/conflict', 'conflict'],
    ['t1', 'https://x.test/api/timeout', 'timeout'],
    ['err1', 'https://x.test/api/server-error', 'server-error'],
  ];
  for (const [requestId, url] of cases) {
    onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused(requestId, url, { headers: { 'x-trace': requestId } }));
  }
  await flush(40);

  const byId = requestId => h.commands.find(c => c.params?.requestId === requestId);
  const bodyOf = c => Buffer.from(c.params.body || '', 'base64').toString('utf8');

  assert.equal(byId('s1').method, 'Fetch.fulfillRequest');
  assert.equal(byId('s1').params.responseCode, 200);
  assert.deepEqual(JSON.parse(bodyOf(byId('s1'))), { source: 'mock', ok: true });
  assert.ok(byId('s1').params.responseHeaders.some(h => h.name === 'content-type' && /application\/json/.test(h.value)));

  assert.equal(byId('e1').method, 'Fetch.fulfillRequest');
  assert.equal(byId('e1').params.responseCode, 204);
  assert.equal(bodyOf(byId('e1')), '');

  assert.equal(byId('el1').params.responseCode, 200);
  assert.deepEqual(JSON.parse(bodyOf(byId('el1'))), { source: 'mock', items: [] });

  assert.equal(byId('c1').method, 'Fetch.fulfillRequest');
  assert.equal(byId('c1').params.responseCode, 409);
  assert.deepEqual(JSON.parse(bodyOf(byId('c1'))), { source: 'mock', error: 'conflict' });

  assert.equal(byId('t1').method, 'Fetch.failRequest');
  assert.equal(byId('t1').params.errorReason, 'TimedOut');
  assert.ok(!h.commands.some(c => c.method === 'Fetch.continueRequest' && c.params.requestId === 't1'), '超时模拟不得静默放行到真实网络');

  assert.equal(byId('err1').params.responseCode, 503);
  assert.deepEqual(JSON.parse(bodyOf(byId('err1'))), { source: 'mock', error: 'unavailable' });

  // 延迟路由：到期前不放行，到期后 fulfill
  onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('slow1', 'https://x.test/api/slow'));
  await flush(20);
  assert.ok(!h.commands.some(c => c.params?.requestId === 'slow1'), '延迟未到期前不得响应');
  const delayTimer = h.timers.findLast(t => t.ms === 250);
  assert.ok(delayTimer, 'delayMs 应排入定时器');
  delayTimer.fn();
  await flush(20);
  const slow = byId('slow1');
  assert.equal(slow.method, 'Fetch.fulfillRequest');
  assert.deepEqual(JSON.parse(bodyOf(slow)), { source: 'mock', delayed: true });

  // 命中事件与命中次数
  const successCapture = capturedFor(h, 'https://x.test/api/success');
  assert.equal(successCapture.length, 1, '命中一次只应产生一条捕获事件');
  assert.equal(successCapture[0].action, 'fulfill');
  assert.equal(successCapture[0].status, 200);
  assert.equal(successCapture[0].phase, 'request');
  assert.equal(successCapture[0].matchedPattern, '*/api/success*');
  assert.equal(successCapture[0].headers['x-trace'], 's1');
  assert.equal(capturedFor(h, 'https://x.test/api/timeout')[0].action, 'fail');
  assert.equal(capturedFor(h, 'https://x.test/api/timeout')[0].failReason, 'TimedOut');
  assert.equal(capturedFor(h, 'https://x.test/api/timeout')[0].status, 0);
  assert.equal(capturedFor(h, 'https://x.test/api/slow')[0].delayMs, 250);

  // 未命中与 HTTP 方法不匹配按原路径放行，且不产生命中事件
  onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('u1', 'https://x.test/api/unknown'));
  onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('m1', 'https://x.test/api/success', { method: 'POST' }));
  await flush(30);
  assert.equal(byId('u1').method, 'Fetch.continueRequest');
  assert.equal(byId('m1').method, 'Fetch.continueRequest');
  assert.equal(capturedFor(h, 'https://x.test/api/unknown').length, 0);
  assert.equal(capturedFor(h, 'https://x.test/api/success').length, 1, '方法不匹配不得计为命中');
});

test('编码 handler：条件命中/跳过按预期，抛错/超时/非法返回值必须 fail-closed', async () => {
  const routes = normalizeMockRoutes([
    {
      urlPattern: '*/api/cond*',
      method: 'POST',
      requestHeaders: { 'x-mode': 'mock*' },
      handler: `({ request }) => ({ status: 201, headers: { 'content-type': 'application/json' }, body: { source: 'mock', mocked: true, action: request.json?.action } })`,
    },
    {
      urlPattern: '*/api/skip*',
      handler: `({ request }) => request.headers['x-skip'] === '1' ? false : { status: 200, body: { source: 'mock', skipped: false } }`,
    },
    { urlPattern: '*/api/boom*', handler: `() => { throw new Error('handler exploded') }` },
    { urlPattern: '*/api/loop*', handler: `() => { while (true) {} }` },
    { urlPattern: '*/api/bad-return*', handler: `() => ({ action: 'bogus' })` },
  ]);
  const evaluator = createMockRouteEvaluator(routes, { timeoutMs: 80 });
  const h = createHarness({ evaluator });
  await h.boot({ task: 'handlers', mockRoutes: stripMockRoutesForExtension(routes) });
  const onEvent = h.listeners.onEvent;

  // 条件命中
  onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('cond-hit', 'https://x.test/api/cond', {
    method: 'POST',
    headers: { 'x-mode': 'mock-1' },
    postData: '{"action":"submit"}',
  }));
  await flush(40);
  const condHit = h.commands.find(c => c.params?.requestId === 'cond-hit');
  assert.equal(condHit.method, 'Fetch.fulfillRequest');
  assert.equal(condHit.params.responseCode, 201);
  assert.deepEqual(JSON.parse(Buffer.from(condHit.params.body, 'base64').toString('utf8')), { source: 'mock', mocked: true, action: 'submit' });
  const condCapture = capturedFor(h, 'https://x.test/api/cond');
  assert.equal(condCapture.length, 1);
  assert.equal(condCapture[0].action, 'fulfill');
  assert.equal(condCapture[0].status, 201);

  // 条件未命中（请求头不匹配）→ 原路径
  onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('cond-miss', 'https://x.test/api/cond', {
    method: 'POST',
    headers: { 'x-mode': 'other' },
    postData: '{"action":"submit"}',
  }));
  // handler 返回 false → 原路径
  onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('skip-false', 'https://x.test/api/skip', { headers: { 'x-skip': '1' } }));
  // handler 返回对象 → fulfill
  onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('skip-hit', 'https://x.test/api/skip', { headers: {} }));
  await flush(60);
  assert.equal(h.commands.find(c => c.params?.requestId === 'cond-miss').method, 'Fetch.continueRequest');
  assert.equal(h.commands.find(c => c.params?.requestId === 'skip-false').method, 'Fetch.continueRequest');
  assert.equal(h.commands.find(c => c.params?.requestId === 'skip-hit').method, 'Fetch.fulfillRequest');
  assert.equal(capturedFor(h, 'https://x.test/api/cond').length, 1);
  assert.equal(capturedFor(h, 'https://x.test/api/skip').length, 1);

  // handler 抛错、超时、非法返回值：必须 failRequest，绝不 continueRequest
  onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('boom', 'https://x.test/api/boom'));
  onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('loop', 'https://x.test/api/loop'));
  onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('bad', 'https://x.test/api/bad-return'));
  await flush(150);

  for (const [requestId, url, pattern] of [
    ['boom', 'https://x.test/api/boom', /handler exploded/i],
    ['loop', 'https://x.test/api/loop', /timed out/i],
    ['bad', 'https://x.test/api/bad-return', /Unsupported mock handler action|bogus/i],
  ]) {
    const fail = h.commands.find(c => c.params?.requestId === requestId && c.method === 'Fetch.failRequest');
    assert.ok(fail, `${requestId} 必须走 Fetch.failRequest 而不是静默放行`);
    assert.equal(fail.params.errorReason, 'Failed');
    assert.ok(!h.commands.some(c => c.params?.requestId === requestId && c.method === 'Fetch.continueRequest'), `${requestId} 不得退化到真实网络`);
    const capture = capturedFor(h, url);
    assert.equal(capture.length, 1, `${requestId} 应记录一次 handlerError 捕获事件`);
    assert.equal(capture[0].action, 'handlerError');
    assert.equal(capture[0].status, 0);
    assert.equal(capture[0].failReason, 'Failed');
    assert.match(capture[0].error || '', pattern);
  }
});

test('宿主超时/断连/未知 decision 在 Request 阶段 fail-closed，不静默走真实网络', async () => {
  // 1) 宿主不回复 → 3000ms 超时
  const hang = createHarness({ evaluate: () => {} });
  await hang.boot({
    task: 'hang',
    mockRoutes: [{ urlPattern: '*/api/hang*', hasHandler: true }],
  });
  hang.listeners.onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('hang1', 'https://x.test/api/hang'));
  await flush(30);
  assert.ok(hang.commands.some(c => c.method === 'Fetch.enable'));
  assert.equal(hang.mockEvals.length, 1, 'Request 阶段应向宿主发送 mock_eval');
  assert.equal(hang.mockEvals[0].phase, 'request');
  const timeoutTimer = hang.timers.findLast(t => t.ms === 3000);
  assert.ok(timeoutTimer, 'mock_eval 必须设置超时保护');
  timeoutTimer.fn();
  await flush(40);
  const hangFail = hang.commands.find(c => c.params?.requestId === 'hang1' && c.method === 'Fetch.failRequest');
  assert.ok(hangFail, '宿主超时必须 failRequest');
  assert.equal(hangFail.params.errorReason, 'Failed');
  assert.ok(!hang.commands.some(c => c.params?.requestId === 'hang1' && c.method === 'Fetch.continueRequest'));
  const hangCapture = capturedFor(hang, 'https://x.test/api/hang');
  assert.equal(hangCapture.length, 1);
  assert.equal(hangCapture[0].action, 'handlerError');
  assert.match(hangCapture[0].error || '', /timed out/i);

  // 2) 宿主断连（mock_eval_reply error）→ fail-closed
  const ref = {};
  const disconnected = createHarness({
    evaluate: msg => ref.api.resolveMockEvalReply({ evalId: msg.evalId, error: 'Native host disconnected.' }),
  });
  ref.api = await disconnected.boot({
    task: 'disc',
    mockRoutes: [{ urlPattern: '*/api/disc*', hasHandler: true }],
  });
  disconnected.listeners.onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('disc1', 'https://x.test/api/disc'));
  await flush(40);
  const discFail = disconnected.commands.find(c => c.params?.requestId === 'disc1' && c.method === 'Fetch.failRequest');
  assert.ok(discFail, '宿主断连必须 failRequest');
  assert.ok(!disconnected.commands.some(c => c.params?.requestId === 'disc1' && c.method === 'Fetch.continueRequest'));
  assert.match(capturedFor(disconnected, 'https://x.test/api/disc')[0].error || '', /disconnected/i);

  // 3) 宿主返回未知 action → fail-closed
  const unknownRef = {};
  const unknown = createHarness({
    evaluate: msg => unknownRef.api.resolveMockEvalReply({ evalId: msg.evalId, decision: { action: 'bogus-action' } }),
  });
  unknownRef.api = await unknown.boot({
    task: 'unknown',
    mockRoutes: [{ urlPattern: '*/api/unknown-action*', hasHandler: true }],
  });
  unknown.listeners.onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('unk1', 'https://x.test/api/unknown-action'));
  await flush(40);
  const unkFail = unknown.commands.find(c => c.params?.requestId === 'unk1' && c.method === 'Fetch.failRequest');
  assert.ok(unkFail, '未知 decision 必须 failRequest');
  assert.ok(!unknown.commands.some(c => c.params?.requestId === 'unk1' && c.method === 'Fetch.continueRequest'));
  assert.match(capturedFor(unknown, 'https://x.test/api/unknown-action')[0].error || '', /Unsupported mock decision action/i);
});

test('Response 阶段 handler 失败返回 502 且不泄漏真实响应，不静默 continueResponse', async () => {
  const routes = normalizeMockRoutes([
    { urlPattern: '*/api/price*', stage: 'response', handler: `() => { throw new Error('response boom') }` },
    { urlPattern: '*/api/continue*', stage: 'response', handler: `() => false` },
  ]);
  const evaluator = createMockRouteEvaluator(routes);
  const h = createHarness({ evaluator });
  await h.boot({ task: 'resp', mockRoutes: stripMockRoutesForExtension(routes) });
  const onEvent = h.listeners.onEvent;

  onEvent({ tabId: 31 }, 'Fetch.requestPaused', responsePaused('resp-err', 'https://x.test/api/price', {
    responseHeaders: [{ name: 'content-type', value: 'application/json' }],
  }));
  await flush(60);
  const errCmd = h.commands.find(c => c.params?.requestId === 'resp-err' && c.method === 'Fetch.fulfillRequest');
  assert.ok(errCmd, 'Response 阶段 handler 失败必须以 502 fulfill 收口');
  assert.equal(errCmd.params.responseCode, 502);
  assert.ok(!h.commands.some(c => c.params?.requestId === 'resp-err' && c.method === 'Fetch.continueResponse'), '不得静默放行真实响应');
  const errHeaders = Object.fromEntries(errCmd.params.responseHeaders.map(x => [x.name.toLowerCase(), x.value]));
  assert.equal(errHeaders['x-aap-mock-error'], 'handlerError');
  const errBody = Buffer.from(errCmd.params.body || '', 'base64').toString('utf8');
  assert.ok(!errBody.includes('"source":"real"'), '不得泄漏真实后端响应体');
  assert.deepEqual(JSON.parse(errBody), { error: 'mock_handler_failed' });
  const errCapture = capturedFor(h, 'https://x.test/api/price');
  assert.equal(errCapture.length, 1);
  assert.equal(errCapture[0].phase, 'response');
  assert.equal(errCapture[0].action, 'handlerError');
  assert.equal(errCapture[0].status, 502);
  assert.equal(errCapture[0].failReason, 'Failed');
  assert.match(errCapture[0].error || '', /response boom/i);

  // 合法 continue（无 override、无 handlerError）仍走 continueResponse
  onEvent({ tabId: 31 }, 'Fetch.requestPaused', responsePaused('resp-cont', 'https://x.test/api/continue'));
  await flush(60);
  assert.ok(h.commands.some(c => c.params?.requestId === 'resp-cont' && c.method === 'Fetch.continueResponse'));
});

test('移除模拟：关闭任务发送 Fetch.disable，重新打开不带 mockRoutes 的任务不再启用拦截', async () => {
  const h = createHarness();
  await h.boot({
    task: 'with-mock',
    mockRoutes: [{ urlPattern: '*/api/success*', method: 'GET', status: 200, body: { mocked: true } }],
  });
  assert.ok(h.commands.some(c => c.method === 'Fetch.enable'), '带 mockRoutes 的任务必须启用 Fetch 拦截');

  // 移除模拟：keepOpen 关闭任务会下发 Fetch.disable 并释放 tab
  await h.call('close', { task: 'with-mock', keepOpen: true });
  await flush(20);
  assert.ok(h.commands.some(c => c.method === 'Fetch.disable'), '移除模拟必须发送 Fetch.disable');

  const enableCount = h.commands.filter(c => c.method === 'Fetch.enable').length;
  await h.call('open', { task: 'real-only', mockRoutes: [] });
  assert.equal(h.commands.filter(c => c.method === 'Fetch.enable').length, enableCount, '无 mockRoutes 的任务不得启用 Fetch 拦截');

  // 再次 pause 也不会被旧任务 mock 接管（当前任务无 mockRoutes，不应产生 fulfill/continue）
  const before = h.commands.length;
  h.listeners.onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('real-1', 'https://x.test/api/success'));
  await flush(30);
  const after = h.commands.slice(before);
  assert.ok(!after.some(c => c.method === 'Fetch.fulfillRequest' || c.method === 'Fetch.continueRequest'), '移除模拟后请求应走浏览器原路径');
});

test('断连与中止恢复：延迟/挂起 Mock 在任务关闭后放行且清理归零，重开无 Mock 不再拦截', async () => {
  // 1) 延迟路由期间关闭任务：到期后必须释放暂停的请求，不得挂死页面
  const delayed = createHarness();
  await delayed.boot({
    task: 'delay-close',
    mockRoutes: [{ urlPattern: '*/api/slow-close*', method: 'GET', status: 200, delayMs: 500, body: { source: 'mock' } }],
  });
  delayed.listeners.onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('slow-close', 'https://x.test/api/slow-close'));
  const delayTimer = delayed.timers.find(t => t.ms === 500);
  assert.ok(delayTimer, 'delayMs 应排入定时器');
  await delayed.call('close', { task: 'delay-close' });
  assert.ok(delayed.commands.some(c => c.method === 'Fetch.disable'), '关闭任务必须发送 Fetch.disable');
  const beforeFire = delayed.commands.length;
  delayTimer.fn();
  await flush(30);
  const afterFire = delayed.commands.slice(beforeFire);
  assert.ok(afterFire.some(c => c.method === 'Fetch.continueRequest' && c.params.requestId === 'slow-close'),
    '任务关闭后延迟到期必须释放暂停请求');
  assert.ok(!afterFire.some(c => c.method === 'Fetch.fulfillRequest'), '任务关闭后不得再 fulfill 旧 Mock');

  // 2) 编码 handler 挂起期间关闭任务（模拟任务中止）：迟到回复必须释放暂停请求，不得注入旧 Mock
  const ref = {};
  const hanging = createHarness({
    evaluate: msg => {
      // 模拟宿主断连：先不回复，由测试在关闭任务前通过 disconnect 路径拒绝
      ref.pending = msg;
    },
  });
  ref.api = await hanging.boot({ task: 'hang-close', mockRoutes: [{ urlPattern: '*/api/hang-close*', hasHandler: true }] });
  hanging.listeners.onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('hang-close', 'https://x.test/api/hang-close'));
  await flush(20);
  assert.equal(hanging.mockEvals.length, 1);
  // 任务关闭后 resolve 迟到回复：必须放行暂停请求而不是继续应用旧 decision
  await hanging.call('close', { task: 'hang-close' });
  assert.ok(hanging.commands.some(c => c.method === 'Fetch.disable'));
  const beforeLate = hanging.commands.length;
  ref.api.resolveMockEvalReply({ evalId: ref.pending.evalId, decision: { action: 'fulfill', status: 200, body: 'late' } });
  await flush(30);
  const late = hanging.commands.slice(beforeLate);
  assert.ok(late.some(c => c.method === 'Fetch.continueRequest' && c.params.requestId === 'hang-close'),
    '迟到 reply 在任务关闭后必须释放请求');
  assert.ok(!late.some(c => c.method === 'Fetch.fulfillRequest'), '迟到 reply 不得再注入旧 Mock 响应');

  // 3) 重新打开不带 mockRoutes 的任务：不得再启用 Fetch 拦截，旧规则归零
  const enableCount = hanging.commands.filter(c => c.method === 'Fetch.enable').length;
  await hanging.call('open', { task: 'clean-reopen', mockRoutes: [] });
  assert.equal(hanging.commands.filter(c => c.method === 'Fetch.enable').length, enableCount);
  const before = hanging.commands.length;
  hanging.listeners.onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('post-clean', 'https://x.test/api/hang-close'));
  await flush(30);
  const post = hanging.commands.slice(before);
  assert.ok(!post.some(c => c.method === 'Fetch.fulfillRequest' || c.method === 'Fetch.failRequest' || c.method === 'Fetch.continueRequest'),
    '清理后旧 Mock 规则不得残留生效');
  assert.equal(capturedFor(hanging, 'https://x.test/api/hang-close').filter(c => c.requestId === 'post-clean').length, 0);
});

test('宿主端口断连（port.onDisconnect）：挂起 mock_eval 被拒绝、暂停请求全部释放、Fetch.disable 下发且迟到回复无效', async () => {
  const ref = {};
  const h = createHarness({ evaluate: msg => { ref.pending = msg; } });
  ref.api = await h.boot({ task: 'port-disc', mockRoutes: [{ urlPattern: '*/api/port-disc*', hasHandler: true }] });
  h.listeners.onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('pd-1', 'https://x.test/api/port-disc'));
  await flush(20);
  assert.equal(h.mockEvals.length, 1, 'Request 阶段应向宿主发 mock_eval');
  assert.equal(h.listeners.portDisconnect.length, 1, 'worker 必须注册 port.onDisconnect');

  // 真实触发断连
  for (const fn of h.listeners.portDisconnect) fn();
  await flush(40);
  assert.ok(h.commands.some(c => c.method === 'Fetch.disable'),
    '断连关闭任务必须下发 Fetch.disable');
  assert.ok(h.commands.some(c => c.params?.requestId === 'pd-1'
    && (c.method === 'Fetch.continueRequest' || c.method === 'Fetch.continueResponse')),
    '断连后挂起请求必须被释放，不得挂死页面');
  // 断连后迟到 reply 不得再触发 fulfill/fail
  const before = h.commands.length;
  ref.api.resolveMockEvalReply({ evalId: ref.pending.evalId, decision: { action: 'fulfill', status: 200, body: 'late' } });
  await flush(20);
  const late = h.commands.slice(before);
  assert.ok(!late.some(c => c.method === 'Fetch.fulfillRequest' || c.method === 'Fetch.failRequest'),
    '断连后的迟到 decision 不得再生效');
});

test('多标签关闭容错：某标签 Fetch.disable 抛错仍继续清理其余标签并关闭任务', async () => {
  const h = createHarness();
  await h.boot({
    task: 'multi-tab',
    mockRoutes: [{ urlPattern: '*/api/multi*', method: 'GET', status: 200, body: { mocked: true } }],
  });
  // 为任务挂入第二个标签（子标签）
  h.listeners.tabsCreated.forEach(fn => fn({ id: 32, openerTabId: 31, windowId: 3 }));
  await flush(10);
  const originalSend = h.chrome.debugger.sendCommand;
  const disabledTabs = [];
  h.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === 'Fetch.disable') {
      disabledTabs.push(target.tabId);
      if (target.tabId === 31) throw new Error('simulated disable failure on tab 31');
      return {};
    }
    return originalSend(target, method, params);
  };
  // 重新注入 sendCommand 到 vm 内的 chrome 对象（同一引用）
  await h.call('close', { task: 'multi-tab' });
  await flush(20);
  assert.ok(disabledTabs.includes(31) && disabledTabs.includes(32),
    `两个标签都应尝试 Fetch.disable，实际=${JSON.stringify(disabledTabs)}`);
  assert.equal(disabledTabs[disabledTabs.length - 1], 32, '首个标签失败后仍须继续清理后续标签');
  // 任务已关闭：再次关闭为幂等 no-op，且不会残留规则
  await h.call('close', { task: 'multi-tab' });
  const before = h.commands.length;
  h.listeners.onEvent({ tabId: 31 }, 'Fetch.requestPaused', requestPaused('after-multi', 'https://x.test/api/multi'));
  await flush(20);
  assert.ok(!h.commands.slice(before).some(c => c.params?.requestId === 'after-multi'),
    '任务关闭后不得再拦截请求');
});
