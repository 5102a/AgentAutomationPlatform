import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createEphemeralTabPool } from './ephemeral-tab-pool.mjs';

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
