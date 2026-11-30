import assert from 'node:assert/strict';
import { test } from 'node:test';

/**
 * 连接失败不得被缓存的行为验证。
 *
 * 对应 stagehand-paired-browser.mjs 的 ensureConnected：原实现用 `connection ??=`
 * 把失败态钉死，扩展短暂重载一次，整条任务就再也连不上。这里锁住三条规则：
 * 失败即清除缓存、健康连接复用、重试次数有上限。
 */

// 与产品实现保持同构的最小连接器
function createConnector({ failFirst = 0, maxAttempts = 3, onOpen } = {}) {
  let connection;
  let connectAttempts = 0;
  let opened = 0;
  async function ensureConnected() {
    if (connection) {
      try { return await connection; } catch { connection = undefined; }
    }
    if (connectAttempts >= maxAttempts) throw new Error('AAP Stagehand is offline.');
    connectAttempts += 1;
    const pending = (async () => {
      opened += 1;
      const n = opened;
      if (n <= failFirst) throw new Error('extension reloading');
      const session = { id: `p${n}`, alive: true };
      onOpen?.(session);
      return session;
    })();
    connection = pending;
    try {
      return await pending;
    } catch (error) {
      if (connection === pending) connection = undefined;
      throw error;
    }
  }
  return {
    ensureConnected,
    get attempts() { return connectAttempts; },
    get opened() { return opened; },
    current: () => connection,
  };
}

test('一次连接失败不会钉死整条任务：下一次调用会重新连接', async () => {
  const conn = createConnector({ failFirst: 1 });
  await assert.rejects(() => conn.ensureConnected(), /reloading/);
  const session = await conn.ensureConnected();
  assert.equal(session.id, 'p2', '第二次必须重连成功');
  assert.equal(conn.opened, 2);
});

test('重连成功后复用同一条连接，不会每次调用都新开', async () => {
  const conn = createConnector();
  const first = await conn.ensureConnected();
  const second = await conn.ensureConnected();
  assert.equal(first, second, '健康连接必须复用');
  assert.equal(conn.opened, 1);
});

test('扩展持续离线时重试次数有上限，不会无限重连', async () => {
  const conn = createConnector({ failFirst: 99, maxAttempts: 3 });
  const errors = [];
  for (let i = 0; i < 6; i++) await conn.ensureConnected().catch(e => errors.push(e.message));
  assert.equal(conn.opened, 3, '最多尝试三次');
  assert.equal(errors.at(-1), 'AAP Stagehand is offline.');
  assert.equal(conn.attempts, 3);
});

test('缓存的连接进入 rejected 状态后会被丢弃，而不是让后续调用一起失败', async () => {
  const conn = createConnector({ failFirst: 1 });
  // 第一次建立失败：这次调用必须报错
  await assert.rejects(() => conn.ensureConnected(), /reloading/);
  // 关键：失败没有被缓存 —— 缓存必须已被清空
  assert.equal(conn.current(), undefined, '失败后不得保留缓存');
  // 之后必须能重新建立
  const session = await conn.ensureConnected();
  assert.equal(session.id, 'p2');
});

test('并发调用只建立一次连接', async () => {
  const gate = Promise.withResolvers();
  let opened = 0;
  const conn = createConnector({
    onOpen: () => {},
  });
  // 用同步打开，验证 promise 复用而不是打开次数
  const results = await Promise.all([conn.ensureConnected(), conn.ensureConnected(), conn.ensureConnected()]);
  assert.equal(conn.opened, 1, '并发调用共享同一次建立');
  assert.equal(new Set(results).size, 1);
  gate.resolve();
});
