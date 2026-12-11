import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

/**
 * 红蓝对抗：浏览器扩展 worker 的故障注入测试床。
 *
 * 这里的每个用例都是一次"攻击"：模拟 Chrome 在真实环境里会对外做的最坏行为
 * （调试器被打断、标签被回收、CDP 报错、窗口被最小化），然后断言扩展**必须**
 * 仍然把调用方的命令送达或者给出可判读的错误，不能静默挂死。
 *
 * 与 capture-nudge.test.mjs 的区别：那边验证正常路径的编号，这边专打故障路径。
 */

const event = { addListener() {}, removeListener() {} };

function createChrome({ commands = {}, attach, tabs = {} } = {}) {
  const sent = [];
  const replies = [];
  const port = { postMessage: reply => replies.push(reply), onMessage: event, onDisconnect: event };
  const chrome = {
    tabs: {
      onCreated: event, onRemoved: event,
      create: tabs.create ?? (async () => ({ id: 21, windowId: 5 })),
      remove: tabs.remove ?? (async () => {}),
      get: tabs.get ?? (async id => ({ id, windowId: 5, url: 'about:blank', title: '' })),
      query: tabs.query ?? (async () => []),
      group: tabs.group ?? (async () => 1),
      onUpdated: event,
    },
    debugger: {
      onEvent: event, onDetach: event,
      attach: attach ?? (async () => {}),
      detach: async () => {},
      sendCommand: async (_target, method, params) => {
        sent.push({ method, params });
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'page', type: 'page' } };
        const handler = commands[method];
        if (handler) return handler(params);
        return {};
      },
    },
    windows: {
      getLastFocused: async () => ({ id: 5, state: 'normal' }),
      get: async () => ({ id: 5, state: 'normal' }),
      update: async () => {},
    },
    tabGroups: { TAB_GROUP_ID_NONE: -1, query: async () => [], get: async () => ({ title: 'AAP' }), update: async () => {} },
    runtime: { onMessage: event, onInstalled: event, onStartup: event, getURL: p => p },
    alarms: { onAlarm: event, create() {}, clear: async () => {} },
    scripting: { executeScript: async () => [{ result: null }] },
    storage: { local: { get: async () => ({}), set: async () => {} } },
    downloads: { onChanged: event, download: async () => 1, search: async () => [] },
  };
  return { chrome, sent, replies, port };
}

async function boot(harness, extra = {}) {
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  return runInNewContext(source + '\nnative = port; respond;', {
    chrome: harness.chrome, port: harness.port, setTimeout, clearTimeout, TextEncoder, btoa,
    crypto: globalThis.crypto,
    ...extra,
  });
}

test('攻击：调试器 attach 失败 —— 扩展必须把错误交回调用方，不能静默挂住', async () => {
  const h = createChrome({
    attach: async () => { throw new Error('Another extension is already debugging this tab.'); },
  });
  const respond = await boot(h);
  await respond(h.port, { id: 1, task: 'attack-attach', op: 'open' });
  const reply = h.replies.find(r => r.id === 1);
  assert.ok(reply, 'the extension must always answer, even on failure');
  assert.match(reply.error, /already debugging/);
});

test('攻击：任务标签在 open 之后立刻被回收 —— 后续命令必须报可判读错误而不是成功', async () => {
  let onDebugEvent;
  const h = createChrome({
    commands: {
      'Runtime.evaluate': () => ({ result: { type: 'string', value: 'ok' } }),
    },
  });
  const port = h.port;
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const sandbox = {
    chrome: h.chrome, port, setTimeout, clearTimeout, TextEncoder, btoa,
    crypto: globalThis.crypto,
  };
  // 拿到 onEvent 监听器，好手动注入命中标签回收
  const chromeWithCapture = { ...h.chrome };
  chromeWithCapture.debugger = {
    ...h.chrome.debugger,
    onEvent: { addListener(fn) { onDebugEvent = fn; } },
    onDetach: event,
  };
  sandbox.chrome = chromeWithCapture;
  const respond = runInNewContext(source + '\nnative = port; respond;', sandbox);
  await respond(port, { id: 1, task: 'attack-tab-gone', op: 'open' });
  assert.equal(h.replies[0]?.error, undefined, 'open should succeed first');

  // 攻击：模拟用户关掉标签 —— chrome.tabs.onRemoved 触发 disconnected
  let onTabRemoved;
  chromeWithCapture.tabs = {
    ...chromeWithCapture.tabs,
    onRemoved: { addListener(fn) { onTabRemoved = fn; } },
  };
  // 重新引导一次，拿到可注入的 onRemoved
  const h2 = createChrome();
  const sandbox2 = {
    chrome: h2.chrome, port: h2.port, setTimeout, clearTimeout, TextEncoder, btoa,
    crypto: globalThis.crypto,
  };
  let removedHandler;
  sandbox2.chrome = {
    ...h2.chrome,
    tabs: { ...h2.chrome.tabs, onRemoved: { addListener(fn) { removedHandler = fn; } } },
  };
  const respond2 = runInNewContext(source + '\nnative = port; respond;', sandbox2);
  await respond2(h2.port, { id: 1, task: 'attack-removed', op: 'open' });
  assert.equal(h2.replies[0]?.error, undefined);
  removedHandler?.(21);
  await new Promise(r => setTimeout(r, 30));
  // 标签被摘除后必须通知宿主，宿主才能重建
  const detach = h2.replies.find(r => r.type === 'detached');
  assert.ok(detach, 'the extension must emit a detached event so the host can rebuild the tab');
  assert.equal(detach?.task, 'attack-removed');
});

test('攻击：窗口被最小化 —— 截图仍必须尝试恢复窗口而不是直接超时', async () => {
  const updates = [];
  const h = createChrome();
  h.chrome.windows = {
    getLastFocused: async () => ({ id: 5, state: 'minimized' }),
    get: async () => ({ id: 5, state: 'minimized' }),
    update: async (id, opts) => { updates.push({ id, opts }); },
  };
  const respond = await boot(h);
  await respond(h.port, { id: 1, task: 'attack-min', op: 'open' });
  await respond(h.port, { id: 2, task: 'attack-min', op: 'command', method: 'Page.captureScreenshot', params: { format: 'png' } });
  const restored = updates.find(u => u.opts?.state === 'normal');
  assert.ok(restored, 'a minimized window must be restored before capturing, otherwise the compositor never produces a frame');
  assert.equal(restored?.opts?.focused, false, 'restoring for a screenshot must not steal the user focus');
});

test('攻击：CDP 返回 "Cannot find context" —— 扩展必须重试一次而不是把错误冒泡', async () => {
  let calls = 0;
  const h = createChrome({
    commands: {
      'Runtime.evaluate': () => {
        calls += 1;
        if (calls === 1) throw new Error('Cannot find context with specified id');
        return { result: { type: 'string', value: 'recovered' } };
      },
    },
  });
  const respond = await boot(h);
  await respond(h.port, { id: 1, task: 'attack-ctx', op: 'open' });
  await respond(h.port, {
    id: 2, task: 'attack-ctx', op: 'command', method: 'Runtime.evaluate',
    params: { expression: '1', contextId: 42 },
  });
  const reply = h.replies.find(r => r.id === 2);
  assert.equal(reply?.error, undefined, 'a stale contextId must be retried, not surfaced');
  assert.deepEqual(reply?.result, { result: { type: 'string', value: 'recovered' } });
  assert.equal(calls, 2, 'exactly one retry');
});

test('攻击：未知 op —— 必须回错误，绝不能让宿主无限等待', async () => {
  const h = createChrome();
  const respond = await boot(h);
  await respond(h.port, { id: 1, task: 'attack-op', op: 'definitely-not-an-op' });
  const reply = h.replies.find(r => r.id === 1);
  assert.equal(reply?.error, 'Unknown AAP request');
});
