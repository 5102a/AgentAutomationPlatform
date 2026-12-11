import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

/**
 * MV3 Service Worker 保活。
 *
 * Chrome 会在扩展 Service Worker 空闲约 30 秒后回收它，in-flight 的原生消息请求连同
 * 端口一起消失，上层表现为间歇性的 "extension did not respond"。真实压测里 20 个路由
 * 有 2 个因此失败。chrome.alarms 最短周期就是 30 秒，救不了这个窗口，因此需要任务活跃
 * 期间用短定时器持续刷新空闲计时。
 *
 * 这几条断言保证：有任务才保活、任务清空后自己停下、保活动作本身极轻。
 */

const event = { addListener() {} };

function harness({ timers = [] } = {}) {
  const storageReads = [];
  const port = { postMessage() {}, onMessage: event, onDisconnect: event };
  const chrome = {
    tabs: {
      onCreated: event, onRemoved: event,
      create: async () => ({ id: 77, windowId: 1 }),
      remove: async () => {},
      get: async id => ({ id, windowId: 1, url: 'about:blank', title: '' }),
      query: async () => [],
      group: async () => 1,
    },
    debugger: {
      onEvent: event, onDetach: event,
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (_t, method) => method === 'Target.getTargetInfo'
        ? { targetInfo: { targetId: 'page', type: 'page' } } : {},
    },
    windows: {
      getLastFocused: async () => ({ id: 1, state: 'normal' }),
      get: async () => ({ id: 1, state: 'normal' }),
      update: async () => {},
    },
    tabGroups: { TAB_GROUP_ID_NONE: -1, query: async () => [], get: async () => ({ title: 'AAP' }), update: async () => {} },
    runtime: { onMessage: event, onInstalled: event, onStartup: event, getURL: p => p },
    alarms: { onAlarm: event, create() {}, clear: async () => {} },
    scripting: { executeScript: async () => [{ result: null }] },
    storage: {
      local: {
        get: async key => { storageReads.push(key); return {}; },
        set: async () => {},
      },
    },
  };
  return {
    chrome,
    port,
    storageReads,
    // 记录 setInterval/clearInterval，便于驱动与断言
    intervals: timers,
  };
}

async function loadWorker(h) {
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const intervals = [];
  const cleared = [];
  const sandbox = {
    chrome: h.chrome,
    port: h.port,
    setTimeout,
    clearTimeout,
    TextEncoder,
    btoa,
    crypto: globalThis.crypto,
    setInterval: (fn, ms) => { const id = { fn, ms, active: true }; intervals.push(id); return id; },
    clearInterval: id => { if (id) { id.active = false; cleared.push(id); } },
  };
  const respond = runInNewContext(source + '\nnative = port; respond;', sandbox);
  return { respond, intervals, cleared };
}

test('打开任务会启动 Service Worker 保活定时器', async () => {
  const h = harness();
  const { respond, intervals } = await loadWorker(h);
  assert.equal(intervals.length, 0, '没有任务时不该有任何保活定时器');
  await respond(h.port, { id: 1, task: 'ka', op: 'open' });
  assert.equal(intervals.length, 1, '任务打开后必须启动保活');
  const timer = intervals[0];
  assert.ok(timer.ms <= 25_000, '周期必须短于 Chrome 的 30 秒空闲回收阈值');
  assert.ok(timer.ms >= 10_000, '也不能过于频繁，避免无谓唤醒');
});

test('保活动作只读一次 storage，开销可忽略', async () => {
  const h = harness();
  const { respond, intervals } = await loadWorker(h);
  await respond(h.port, { id: 1, task: 'ka2', op: 'open' });
  const before = h.storageReads.length;
  intervals[0].fn();           // 模拟定时器触发
  await new Promise(r => setTimeout(r, 10));
  assert.ok(h.storageReads.length > before, '保活必须真的调用一次扩展 API，否则刷新不了空闲计时');
});

test('多个任务共享同一个保活定时器，不会每个任务一个', async () => {
  const h = harness();
  const { respond, intervals } = await loadWorker(h);
  await respond(h.port, { id: 1, task: 'a', op: 'open' });
  await respond(h.port, { id: 2, task: 'b', op: 'open' });
  assert.equal(intervals.length, 1, '重复启动会造成多条定时器同时刷新');
});

test('任务全部关闭后保活自行停止', async () => {
  const h = harness();
  const { respond, intervals, cleared } = await loadWorker(h);
  await respond(h.port, { id: 1, task: 'solo', op: 'open' });
  const timer = intervals[0];
  await respond(h.port, { id: 2, task: 'solo', op: 'close' });
  // 触发一次，定时器应发现没有任务并停止自己
  timer.fn();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(timer.active, false, '没有任务时必须停止保活，不能一直空转');
  assert.equal(cleared.length, 1);
});
