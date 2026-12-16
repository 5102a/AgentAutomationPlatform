import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

/**
 * 断连重连的攻击测试。
 *
 * 真实故障是这样发生的：用户重启了 AAP 服务（或扩展被重载），
 * 扩展的原生消息端口随之断开。此前唯一的恢复路径是 30 秒一次的 alarm，
 * 于是一个正在等待 CDP 回包的宿主命令会挂起到超时——
 * 上层看到的是 "The Stagehand extension did not respond."，
 * 而底层其实已经恢复了，只是没人去连。
 *
 * 这里验证：
 *   1. 断连后立即重连（不等 30 秒）；
 *   2. 连续失败时会继续退避重试，并且不会因为 connectNative 抛错而崩掉；
 *   3. 重连成功后不再继续排定时器（避免无限重启）。
 */

const event = { addListener() {}, removeListener() {} };

function createHarness({ connectThrows = false } = {}) {
  const ports = [];
  const chrome = {
    tabs: {
      onCreated: event, onRemoved: event, onUpdated: event,
      create: async () => ({ id: 1, windowId: 1 }),
      remove: async () => {},
      get: async id => ({ id, windowId: 1, url: 'about:blank', title: '' }),
      query: async () => [],
      group: async () => 1,
    },
    debugger: { onEvent: event, onDetach: event, attach: async () => {}, detach: async () => {}, sendCommand: async () => ({}) },
    windows: { getLastFocused: async () => ({ id: 1, state: 'normal' }), get: async () => ({ id: 1, state: 'normal' }), update: async () => {} },
    tabGroups: { TAB_GROUP_ID_NONE: -1, query: async () => [], get: async () => ({ title: 'AAP' }), update: async () => {} },
    runtime: {
      onMessage: event, onInstalled: event, onStartup: event,
      getURL: p => p,
      lastError: undefined,
      connectNative() {
        if (connectThrows) throw new Error('Specified native messaging host not found.');
        const listeners = { message: [], disconnect: [] };
        const port = {
          listeners,
          postMessage() {},
          onMessage: { addListener: fn => listeners.message.push(fn) },
          onDisconnect: { addListener: fn => listeners.disconnect.push(fn) },
          // 测试里手动触发断连
          drop: () => listeners.disconnect.forEach(fn => fn()),
        };
        ports.push(port);
        return port;
      },
    },
    alarms: { onAlarm: event, create() {}, clear: async () => {} },
    scripting: { executeScript: async () => [{ result: null }] },
    storage: { local: { get: async () => ({}), set: async () => {} } },
    downloads: { onChanged: event, download: async () => 1, search: async () => [] },
  };
  return { chrome, ports };
}

/** 可控定时器：记录所有排期，手动推进。 */
function createClock() {
  const pending = [];
  let seq = 0;
  const setTimeoutStub = (fn, delay) => {
    const id = ++seq;
    pending.push({ id, fn, delay });
    return id;
  };
  const clearTimeoutStub = id => {
    const i = pending.findIndex(p => p.id === id);
    if (i >= 0) pending.splice(i, 1);
  };
  return {
    setTimeout: setTimeoutStub,
    clearTimeout: clearTimeoutStub,
    pending,
    /** 推进：取出当前最早的一个并执行 */
    runNext() {
      const next = pending.shift();
      if (!next) return null;
      next.fn();
      return next.delay;
    },
  };
}

async function boot(harness, clock) {
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  return runInNewContext(source + '\nnative = undefined; connect;', {
    chrome: harness.chrome,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    setInterval: () => 0, clearInterval: () => {},
    TextEncoder, btoa, crypto: globalThis.crypto, Date: harness.Date ?? Date,
  });
}

/** 同 boot，但把内部 state 也暴露出来，供"连不上宿主"的用例断言。 */
async function bootWithState(harness, clock) {
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  return runInNewContext(source + '\nnative = undefined; ({ connect, readState: () => state });', {
    chrome: harness.chrome,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    setInterval: () => 0, clearInterval: () => {},
    TextEncoder, btoa, crypto: globalThis.crypto,
  });
}

test('攻击：原生端口断开后立即重连，不等待 30 秒 alarm', async () => {
  const harness = createHarness();
  const clock = createClock();
  const connect = await boot(harness, clock);

  connect();
  assert.equal(harness.ports.length, 1, '首次连接应建立一个端口');

  // 让 handshake 完成，确保监听器挂好
  await harness.ports[0].listeners.message.forEach(fn => fn({ type: 'status', ok: true }));
  await new Promise(r => setImmediate(r));

  harness.ports[0].drop();
  await new Promise(r => setImmediate(r));

  assert.ok(clock.pending.length > 0, '断连后必须排一个重连定时器，而不是干等 alarm');
  const delay = clock.pending[0].delay;
  assert.ok(delay <= 1000, `首个重连延迟应很短，实际 ${delay}ms`);
});

test('攻击：connectNative 持续抛错时继续退避重试，且不崩', async () => {
  // 真实场景：先连上，宿主随后停止，再连就抛错。
  // 首次调用 connect() 时宿主通常是在的，所以要从"已连接 -> 断连 -> 连不上"这条路走。
  const harness = createHarness();
  const clock = createClock();
  const connect = await boot(harness, clock);

  connect();
  assert.equal(harness.ports.length, 1);
  await harness.ports[0].listeners.message.forEach(fn => fn({ type: 'status', ok: true }));
  await new Promise(r => setImmediate(r));

  // 宿主没了：之后的每一次 connectNative 都抛错
  harness.chrome.runtime.connectNative = () => {
    throw new Error('Specified native messaging host not found.');
  };
  harness.ports[0].drop();
  await new Promise(r => setImmediate(r));

  const delays = [];
  for (let i = 0; i < 8 && clock.pending.length; i += 1) {
    delays.push(clock.pending[0].delay);
    // 每次重试都会抛错，不能把异常漏出来
    assert.doesNotThrow(() => clock.runNext());
  }
  assert.ok(delays.length >= 3, '应至少重试三次，实际 ' + delays.length);
  for (let i = 1; i < delays.length; i += 1) {
    assert.ok(delays[i] >= delays[i - 1], '退避应单调不减：' + delays.join(','));
  }
  assert.ok(Math.max(...delays) <= 10_000, '退避上限不应超过十秒：' + delays.join(','));
});

test('宿主从一开始就缺失时，connect() 不抛错且留下可判读状态', async () => {
  const harness = createHarness({ connectThrows: true });
  const clock = createClock();
  const sandbox = await bootWithState(harness, clock);
  assert.doesNotThrow(() => sandbox.connect());
  // 调用方（SDK）需要知道"连不上宿主"，而不是拿到一个永不 resolve 的 Promise
  assert.ok(sandbox.readState()?.message, '应记录宿主不可用的原因');
});

test('重连成功后停止排期（不会无限重启）', async () => {
  const harness = createHarness();
  const clock = createClock();
  const connect = await boot(harness, clock);

  connect();
  await harness.ports[0].listeners.message.forEach(fn => fn({ type: 'status', ok: true }));
  await new Promise(r => setImmediate(r));

  harness.ports[0].drop();
  await new Promise(r => setImmediate(r));
  assert.ok(clock.pending.length > 0);

  // 执行一次重连：harness 会建立第二个端口
  clock.runNext();
  assert.equal(harness.ports.length, 2, '重连应建立新端口');
  assert.equal(clock.pending.length, 0, '连上之后不应继续排定时器');
});

test('重连出的新端口仍然能接收并处理 request', async () => {
  const harness = createHarness();
  const clock = createClock();
  const connect = await boot(harness, clock);

  connect();
  await harness.ports[0].listeners.message.forEach(fn => fn({ type: 'status', ok: true }));
  await new Promise(r => setImmediate(r));
  harness.ports[0].drop();
  await new Promise(r => setImmediate(r));
  clock.runNext();

  const port = harness.ports[1];
  assert.ok(port, '应有新端口');
  // 新端口上必须重新挂了 request 监听；否则断连恢复后所有命令仍然没人应答
  assert.ok(port.listeners.message.length > 0, '新端口没有注册消息监听器');
});

test('first connection enrolls once, retries pending enrollment and respects revoked or established bindings', async () => {
  for (const current of [{}, { pendingPair: true, token: 'a'.repeat(64) }, { autoPairDisabled: true }, { token: 'b'.repeat(64) }]) {
    const harness = createHarness();
    let now = 100;
    harness.Date = { now: () => now };
    const data = { identity: { instance: crypto.randomUUID(), ...current } };
    harness.chrome.storage.local = {
      get: async key => ({ [key]: data[key] }),
      set: async patch => Object.assign(data, patch),
    };
    const connect = await boot(harness, createClock());
    void connect();
    const sent = [];
    const port = harness.ports.at(-1);
    port.postMessage = message => sent.push(message);
    await new Promise(r => setImmediate(r));
    const emit = status => port.listeners.message.forEach(fn => fn({ type: 'status', ...status }));
    emit({ canApproveCurrent: true });
    emit({ canApproveCurrent: true });
    await new Promise(r => setImmediate(r));
    const requests = sent.filter(m => m.type === 'approve_current');
    if (current.autoPairDisabled || (current.token && !current.pendingPair)) {
      assert.equal(requests.length, 0);
      continue;
    }
    assert.equal(requests.length, 1);
    assert.equal(requests[0].instance, data.identity.instance);
    assert.match(requests[0].token, /^[a-f0-9]{64}$/);
    assert.equal(requests[0].token, current.token ?? data.identity.token);
    assert.equal(requests[0].profileMarker, data.profileMarker);
    emit({ message: 'Lease unavailable' });
    now += 30_000;
    emit({ canApproveCurrent: true });
    await new Promise(r => setImmediate(r));
    assert.equal(sent.filter(m => m.type === 'approve_current').length, 2);
    assert.equal(sent.at(-1).token, requests[0].token);
    emit({ canUnpair: true });
    await new Promise(r => setImmediate(r));
    assert.equal(data.identity.pendingPair, undefined);
  }
});
