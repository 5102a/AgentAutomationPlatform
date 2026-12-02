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

test('组合条件（请求头 + JSON 请求体）在扩展本地快路径按条件精确拦截与放行', async () => {
  const h = createHarness();
  const { respond } = await boot(h);
  await respond(h.port, { id: 2, task: 'mock', op: 'close' });
  await respond(h.port, {
    id: 3,
    task: 'combo',
    op: 'open',
    mockRoutes: [
      {
        urlPattern: '*/api/rpc*',
        method: 'POST',
        requestHeaders: { 'x-env': 'stag*', 'x-auth': '*' },
        requestBodyJson: { action: 'submitOrder' },
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: '{"mocked":true}',
      },
    ],
  });
  // 命中：URL + 方法 + 请求头 + JSON 请求体全部符合
  h.getOnEvent()({ tabId: 31 }, 'Fetch.requestPaused', {
    requestId: 'c1',
    request: {
      url: 'https://x.test/api/rpc',
      method: 'POST',
      headers: { 'X-Env': 'staging', 'X-Auth': 'ok' },
      postData: JSON.stringify({ action: 'submitOrder', id: 7 }),
    },
  });
  // 未命中：请求体字段不同 -> 放行
  h.getOnEvent()({ tabId: 31 }, 'Fetch.requestPaused', {
    requestId: 'c2',
    request: {
      url: 'https://x.test/api/rpc',
      method: 'POST',
      headers: { 'X-Env': 'staging', 'X-Auth': 'ok' },
      postData: JSON.stringify({ action: 'queryOrder', id: 7 }),
    },
  });
  await new Promise(r => setTimeout(r, 20));
  assert.ok(h.commands.some(c => c.method === 'Fetch.fulfillRequest' && c.params.requestId === 'c1'));
  assert.ok(h.commands.some(c => c.method === 'Fetch.continueRequest' && c.params.requestId === 'c2'));
});

test('Response 阶段编码改写走宿主 mock_eval 闭环，且评估超时时必须 continueResponse 兜底放行', async () => {
  const commands = [];
  const replies = [];
  let onEvent;
  let onPortMessage;
  const event = { addListener() {} };
  const port = {
    postMessage: r => replies.push(r),
    onMessage: { addListener(fn) { onPortMessage = fn; } },
    onDisconnect: event,
  };
  const chrome = {
    tabs: {
      onCreated: event, onRemoved: event,
      create: async () => ({ id: 41, windowId: 3 }),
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
        if (method === 'Fetch.getResponseBody') {
          return { body: JSON.stringify({ real: true, price: 100 }), base64Encoded: false };
        }
        return {};
      },
    },
    windows: { getLastFocused: async () => ({ id: 3, state: 'normal' }), get: async () => ({ id: 3, state: 'normal' }), update: async () => {} },
    tabGroups: { TAB_GROUP_ID_NONE: -1, query: async () => [], get: async () => ({ title: 'AAP' }), update: async () => {} },
    runtime: {
      onMessage: event, onInstalled: event, onStartup: event, getURL: p => p,
      connectNative: () => port,
    },
    alarms: { onAlarm: event, create() {} },
    storage: { local: { get: async () => ({ identity: { instance: '00000000-0000-4000-8000-000000000001' } }), set: async () => {} } },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const timers = [];
  const { respond, resolveMockEvalReply } = runInNewContext(
    source + '\nnative = port; ({ respond, resolveMockEvalReply });',
    {
      chrome, port,
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout() {},
      TextEncoder, TextDecoder, btoa, atob,
      crypto: globalThis.crypto,
      setInterval: () => 0, clearInterval() {},
    },
  );
  void onPortMessage;

  await respond(port, {
    id: 1,
    task: 'resp-rewrite',
    op: 'open',
    mockRoutes: [
      { urlPattern: '*/api/price*', stage: 'both', hasHandler: true },
    ],
  });

  const enableCall = commands.find(c => c.method === 'Fetch.enable');
  assert.deepEqual(JSON.parse(JSON.stringify(enableCall.params.patterns)), [
    { urlPattern: '*/api/price*', requestStage: 'Request' },
    { urlPattern: '*/api/price*', requestStage: 'Response' },
  ]);

  // 1) Request phase: host replies with modifyRequest
  onEvent({ tabId: 41 }, 'Fetch.requestPaused', {
    requestId: 'req-1',
    networkId: 'net-1',
    request: { url: 'https://x.test/api/price', method: 'POST', headers: { 'x-a': '1' }, postData: '{"sku":"A"}' },
  });
  await new Promise(r => setTimeout(r, 15));
  const evalReq = replies.find(m => m.type === 'mock_eval' && m.phase === 'request');
  assert.ok(evalReq, 'Request 阶段应向宿主发 mock_eval');
  resolveMockEvalReply({
    evalId: evalReq.evalId,
    decision: {
      action: 'continue',
      requestOverride: { headers: { 'x-a': '1', 'x-injected': 'yes' }, postData: '{"sku":"B"}' },
      matchedPattern: '*/api/price*',
    },
  });
  await new Promise(r => setTimeout(r, 15));
  const contReq = commands.find(c => c.method === 'Fetch.continueRequest' && c.params.requestId === 'req-1');
  assert.ok(contReq, 'modifyRequest 必须通过 Fetch.continueRequest 下发');
  assert.equal(Buffer.from(contReq.params.postData, 'base64').toString('utf8'), '{"sku":"B"}');

  // 2) Response phase: host rewrites body & strips content-encoding
  onEvent({ tabId: 41 }, 'Fetch.requestPaused', {
    requestId: 'resp-1',
    networkId: 'net-1',
    request: { url: 'https://x.test/api/price', method: 'POST', headers: { 'x-a': '1' } },
    responseStatusCode: 200,
    responseHeaders: [
      { name: 'content-type', value: 'application/json' },
      { name: 'content-encoding', value: 'gzip' },
      { name: 'content-length', value: '99' },
    ],
  });
  await new Promise(r => setTimeout(r, 15));
  const evalResp = replies.find(m => m.type === 'mock_eval' && m.phase === 'response');
  assert.ok(evalResp, 'Response 阶段应向宿主发 mock_eval');
  assert.equal(evalResp.request.postData, '{"sku":"B"}', 'Response 阶段应沿用 Request 阶段缓存/改写后的 postData');
  assert.equal(evalResp.response.body, JSON.stringify({ real: true, price: 100 }));
  resolveMockEvalReply({
    evalId: evalResp.evalId,
    decision: {
      action: 'fulfill',
      status: 200,
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': '99' },
      body: JSON.stringify({ real: true, price: 1 }),
      matchedPattern: '*/api/price*',
    },
  });
  await new Promise(r => setTimeout(r, 15));
  const fulfillResp = commands.find(c => c.method === 'Fetch.fulfillRequest' && c.params.requestId === 'resp-1');
  assert.ok(fulfillResp, 'Response 改写必须走 Fetch.fulfillRequest');
  assert.equal(Buffer.from(fulfillResp.params.body, 'base64').toString('utf8'), JSON.stringify({ real: true, price: 1 }));
  assert.ok(!fulfillResp.params.responseHeaders.some(h => h.name === 'content-encoding' || h.name === 'content-length'));

  // 3) Response 阶段宿主评估超时 -> 必须自动 Fetch.continueResponse，绝不挂死页面
  onEvent({ tabId: 41 }, 'Fetch.requestPaused', {
    requestId: 'resp-timeout',
    request: { url: 'https://x.test/api/price', method: 'GET', headers: {} },
    responseStatusCode: 200,
    responseHeaders: [],
  });
  await new Promise(r => setTimeout(r, 15));
  const evalTimer = timers.findLast(t => t.ms === 3000);
  assert.ok(evalTimer, 'mock_eval 必须设置超时保护');
  evalTimer.fn();
  await new Promise(r => setTimeout(r, 15));
  assert.ok(
    commands.some(c => c.method === 'Fetch.continueResponse' && c.params.requestId === 'resp-timeout'),
    'Response 阶段评估超时必须兜底调用 Fetch.continueResponse',
  );
});

test('扩展本地快路径自动放行跨域 OPTIONS 预检并为跨域 Mock 响应补齐 CORS 头（支持 autoCors: false 关闭）', async () => {
  const h = createHarness();
  const { respond } = await boot(h);
  await respond(h.port, { id: 2, task: 'mock', op: 'close' });
  await respond(h.port, {
    id: 3,
    task: 'cors-test',
    op: 'open',
    mockRoutes: [
      {
        urlPattern: '*/api/cross*',
        method: 'POST',
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: '{"ok":true}',
      },
      {
        urlPattern: '*/api/strict-no-cors*',
        method: 'POST',
        autoCors: false,
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: '{"ok":true}',
      },
    ],
  });

  // 1) Cross-origin OPTIONS preflight -> 204 with ACAO/ACAC/ACAH
  h.getOnEvent()({ tabId: 31 }, 'Fetch.requestPaused', {
    requestId: 'opt-1',
    request: {
      url: 'https://api.other.test/api/cross',
      method: 'OPTIONS',
      headers: {
        Origin: 'https://app.site.test',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type, x-token',
      },
    },
  });

  // 2) Cross-origin POST -> 200 with auto-injected ACAO & ACAC
  h.getOnEvent()({ tabId: 31 }, 'Fetch.requestPaused', {
    requestId: 'post-1',
    request: {
      url: 'https://api.other.test/api/cross',
      method: 'POST',
      headers: { Origin: 'https://app.site.test' },
    },
  });

  // 3) autoCors: false -> OPTIONS continued, POST has no ACAO
  h.getOnEvent()({ tabId: 31 }, 'Fetch.requestPaused', {
    requestId: 'opt-2',
    request: {
      url: 'https://api.other.test/api/strict-no-cors',
      method: 'OPTIONS',
      headers: {
        Origin: 'https://app.site.test',
        'Access-Control-Request-Method': 'POST',
      },
    },
  });
  h.getOnEvent()({ tabId: 31 }, 'Fetch.requestPaused', {
    requestId: 'post-2',
    request: {
      url: 'https://api.other.test/api/strict-no-cors',
      method: 'POST',
      headers: { Origin: 'https://app.site.test' },
    },
  });

  await new Promise(r => setTimeout(r, 20));

  const opt1 = h.commands.find(c => c.method === 'Fetch.fulfillRequest' && c.params.requestId === 'opt-1');
  assert.ok(opt1, '跨域 OPTIONS 预检必须自动 204 放行');
  assert.equal(opt1.params.responseCode, 204);
  assert.ok(opt1.params.responseHeaders.some(x => x.name === 'access-control-allow-origin' && x.value === 'https://app.site.test'));
  assert.ok(opt1.params.responseHeaders.some(x => x.name === 'access-control-allow-credentials' && x.value === 'true'));
  assert.ok(opt1.params.responseHeaders.some(x => x.name === 'access-control-allow-headers' && x.value === 'content-type, x-token'));

  const post1 = h.commands.find(c => c.method === 'Fetch.fulfillRequest' && c.params.requestId === 'post-1');
  assert.ok(post1);
  assert.ok(post1.params.responseHeaders.some(x => x.name === 'access-control-allow-origin' && x.value === 'https://app.site.test'));
  assert.ok(post1.params.responseHeaders.some(x => x.name === 'access-control-allow-credentials' && x.value === 'true'));

  assert.ok(h.commands.some(c => c.method === 'Fetch.continueRequest' && c.params.requestId === 'opt-2'));
  const post2 = h.commands.find(c => c.method === 'Fetch.fulfillRequest' && c.params.requestId === 'post-2');
  assert.ok(post2);
  assert.ok(!post2.params.responseHeaders.some(x => x.name === 'access-control-allow-origin'));
});
