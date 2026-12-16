import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createEphemeralTabPool, DEFAULT_IDLE_TTL_MS, MAX_IDLE_TTL_MS, MIN_IDLE_TTL_MS } from './ephemeral-tab-pool.mjs';

function makeMockSession(id) {
  let closed = false;
  return {
    id,
    isClosed: () => closed,
    page: { url: () => `https://example.test/${id}` },
    async finish() {
      closed = true;
      return { status: 'closed' };
    },
  };
}

test('ephemeral tab pool supports checkout/release reuse, single-session busy guard, and explicit close', async () => {
  const pool = createEphemeralTabPool({ defaultTtlMs: 60_000, maxSessions: 4 });
  const s1 = makeMockSession('s1');
  const reg = await pool.register({ session: s1, selected: { name: 'default' } });
  assert.ok(reg.sessionId.startsWith('tab_'));
  assert.equal(pool.size(), 1);

  const c1 = pool.checkout(reg.sessionId);
  assert.equal(c1.session, s1);
  assert.throws(() => pool.checkout(reg.sessionId), err => err.code === 'TAB_SESSION_BUSY');

  const kept = await pool.release(reg.sessionId, { close: false });
  assert.equal(kept.status, 'kept_alive');
  assert.equal(s1.isClosed(), false);

  const c2 = pool.checkout(reg.sessionId);
  assert.equal(c2.session, s1);
  const closed = await pool.release(reg.sessionId, { close: true });
  assert.equal(closed.status, 'closed');
  assert.equal(s1.isClosed(), true);
  assert.equal(pool.size(), 0);
  assert.throws(() => pool.checkout(reg.sessionId), err => err.code === 'TAB_SESSION_EXPIRED');
});

test('ephemeral tab pool evicts oldest idle session on LRU capacity and auto-reclaims on idle TTL', async () => {
  const pool = createEphemeralTabPool({ defaultTtlMs: 5_000, maxSessions: 2 });
  const s1 = makeMockSession('s1');
  const s2 = makeMockSession('s2');
  const s3 = makeMockSession('s3');

  const r1 = await pool.register({ session: s1, selected: { name: 'default' } });
  await delay(15);
  const r2 = await pool.register({ session: s2, selected: { name: 'default' } });
  assert.equal(pool.size(), 2);

  // 注册第 3 个应 LRU 淘汰最早空闲的 s1
  const r3 = await pool.register({ session: s3, selected: { name: 'default' } });
  assert.equal(s1.isClosed(), true);
  assert.equal(pool.has(r1.sessionId), false);
  assert.equal(pool.has(r2.sessionId), true);
  assert.equal(pool.has(r3.sessionId), true);

  await pool.closeAll();
  assert.equal(s2.isClosed(), true);
  assert.equal(s3.isClosed(), true);
  assert.equal(pool.size(), 0);
});

test('ephemeral tab pool defaults to 180s TTL, allows custom TTL up to 2h, exposes peek/summary, and notifies onChange', async () => {
  assert.equal(DEFAULT_IDLE_TTL_MS, 180_000);
  assert.equal(MIN_IDLE_TTL_MS, 5_000);
  assert.equal(MAX_IDLE_TTL_MS, 7_200_000);

  const changes = [];
  const pool = createEphemeralTabPool({
    maxSessions: 4,
    onChange: snap => changes.push(snap),
  });
  const s1 = makeMockSession('s-default');
  const s2 = makeMockSession('s-custom');

  // 1) 未传 ttlMs 时默认 180s
  const r1 = await pool.register({ session: s1, selected: { name: 'work' } });
  assert.equal(r1.idleTtlMs, 180_000);
  assert.equal(changes.at(-1).activeCount, 1);
  assert.equal(changes.at(-1).busyCount, 0);
  assert.ok(changes.at(-1).maxExpiresAt >= Date.now() + 170_000);

  // 2) peek 不改变 busy 状态
  const peeked = pool.peek(r1.sessionId);
  assert.equal(peeked.busy, false);
  assert.equal(peeked.selected.name, 'work');
  assert.equal(peeked.url, 'https://example.test/s-default');
  assert.equal(peeked.idleTtlMs, 180_000);

  // 3) 自定义长时 TTL（例如 1800s = 30 分钟）与上限 clamp（> 2h 截断至 7200s）
  const r2 = await pool.register({ session: s2, selected: { name: 'ai' }, ttlMs: 1_800_000 });
  assert.equal(r2.idleTtlMs, 1_800_000);
  assert.equal(pool.getActiveSummary().activeCount, 2);

  // 4) checkout / release 刷新并动态调高 TTL，超上限按 7_200_000 截断
  pool.checkout(r2.sessionId);
  assert.equal(pool.getActiveSummary().busyCount, 1);
  const rel = await pool.release(r2.sessionId, { close: false, ttlMs: 99_999_999 });
  assert.equal(rel.status, 'kept_alive');
  assert.equal(rel.idleTtlMs, MAX_IDLE_TTL_MS);
  assert.equal(pool.getActiveSummary().busyCount, 0);

  // 5) 低值按 MIN_IDLE_TTL_MS 截断
  pool.checkout(r1.sessionId);
  const relMin = await pool.release(r1.sessionId, { close: false, ttlMs: 1_000 });
  assert.equal(relMin.idleTtlMs, MIN_IDLE_TTL_MS);

  // 6) closeAll 全部关闭并触发 onChange(activeCount=0)
  await pool.closeAll();
  assert.equal(pool.size(), 0);
  assert.equal(changes.at(-1).activeCount, 0);
  assert.equal(changes.at(-1).maxExpiresAt, 0);
});

test('checkout enforces TTL even before timer fires and allows only one trusted read recovery', async t => {
  const pool = createEphemeralTabPool();
  t.after(() => pool.closeAll());
  const selected = { name: 'test', profileDirectoryName: 'Profile 2' };
  const startUrl = 'https://example.test/a';
  const register = async (fields = {}) => (await pool.register({
    session: makeMockSession('a'), selected, ttlMs: 5000, recoveryUrl: startUrl, ...fields,
  })).sessionId;
  const id = await register();
  assert.equal(pool.peek(id).health, 'ready');
  const unsafe = await register();
  pool.checkout(unsafe);
  await pool.release(unsafe);
  const attached = await register({ session: { ...makeMockSession('a'), attachedTab: {} } });
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 6000);
  assert.equal(pool.peek(id), null);
  assert.throws(() => pool.checkout(id), { code: 'TAB_SESSION_EXPIRED' });
  const options = { startUrl, provider: 'test', readOnly: true };
  for (const fields of [{ provider: 'other' }, { readOnly: false }, { startUrl: undefined }, { startUrl: startUrl + 'x' }]) {
    assert.equal(pool.takeRecovery(id, { ...options, ...fields }), null);
  }
  for (const denied of [unsafe, attached, 'unknown']) assert.equal(pool.takeRecovery(denied, options), null);
  assert.equal(pool.takeRecovery(id, options).reason, 'idle_timeout');
  assert.equal(pool.takeRecovery(id, options), null);
});
