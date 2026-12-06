import { randomUUID } from 'node:crypto';

const DEFAULT_IDLE_TTL_MS = 60_000;
const MIN_IDLE_TTL_MS = 5_000;
const MAX_IDLE_TTL_MS = 300_000;
const DEFAULT_MAX_SESSIONS = 24;

/**
 * 短生命周期浏览器 Tab 复用池（纯内存、零落盘、60s 空闲自动回收）：
 * - 跨 sessionId 原生无锁并发；
 * - 单 sessionId 内部互斥防并发踩踏；
 * - 超过 maxSessions 时按 LRU 自动淘汰最久未使用的空闲 Tab；
 * - 定时器均 unref，进程退出或 MCP 关闭时调用 closeAll() 彻底清理，严守空闲态 0 常驻。
 */
export function createEphemeralTabPool({
  defaultTtlMs = DEFAULT_IDLE_TTL_MS,
  maxSessions = DEFAULT_MAX_SESSIONS,
} = {}) {
  const entries = new Map();
  let closed = false;
  let registerLock = Promise.resolve();

  const isSessionTransportDead = session => {
    try {
      return Boolean(session?.isTransportClosed?.());
    } catch {
      return true;
    }
  };

  const clampTtl = raw => {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return defaultTtlMs;
    return Math.max(MIN_IDLE_TTL_MS, Math.min(MAX_IDLE_TTL_MS, Math.round(n)));
  };

  const clearTimer = entry => {
    if (entry?.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  };

  const evictEntry = async (sessionId, reason = 'idle_timeout') => {
    const entry = entries.get(sessionId);
    if (!entry) return { status: 'already_closed', reason };
    clearTimer(entry);
    entries.delete(sessionId);
    try {
      const cleanup = await entry.session.finish(false);
      return cleanup ?? { status: 'closed', reason };
    } catch {
      return { status: 'unverified', reason };
    }
  };

  const armIdleTimer = (sessionId, entry, ttlMs) => {
    clearTimer(entry);
    entry.idleTtlMs = ttlMs;
    entry.expiresAt = Date.now() + ttlMs;
    entry.timer = setTimeout(() => {
      const cur = entries.get(sessionId);
      if (!cur || cur.busy) return;
      void evictEntry(sessionId, 'idle_timeout');
    }, ttlMs);
    entry.timer.unref?.();
  };

  const evictOldestIdleIfFull = async () => {
    if (entries.size < maxSessions) return;
    let oldestId = null;
    let oldestAt = Infinity;
    for (const [id, entry] of entries.entries()) {
      if (entry.busy) continue;
      if (entry.lastUsedAt < oldestAt) {
        oldestAt = entry.lastUsedAt;
        oldestId = id;
      }
    }
    if (oldestId) {
      await evictEntry(oldestId, 'lru_capacity');
    }
  };

  return {
    size() {
      return entries.size;
    },

    has(sessionId) {
      return entries.has(sessionId);
    },

    async register({ session, selected, ttlMs, shieldMode = null }) {
      const task = registerLock.then(async () => {
        if (closed) {
          await session?.finish?.(false).catch(() => {});
          throw Object.assign(new Error('Tab session pool is closed.'), { code: 'TAB_POOL_CLOSED' });
        }
        await evictOldestIdleIfFull();
        if (closed) {
          await session?.finish?.(false).catch(() => {});
          throw Object.assign(new Error('Tab session pool is closed.'), { code: 'TAB_POOL_CLOSED' });
        }
        if (entries.size >= maxSessions) {
          await session?.finish?.(false).catch(() => {});
          throw Object.assign(
            new Error(`TAB_POOL_FULL: All ${maxSessions} ephemeral tab session slots are currently busy. Close or release an active session before opening another.`),
            { code: 'TAB_POOL_FULL' },
          );
        }
        const sessionId = `tab_${randomUUID().slice(0, 12)}`;
        const effTtl = clampTtl(ttlMs);
        const entry = {
          sessionId,
          session,
          selected,
          shieldMode: shieldMode ?? null,
          busy: false,
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
          idleTtlMs: effTtl,
          expiresAt: Date.now() + effTtl,
          timer: null,
        };
        entries.set(sessionId, entry);
        armIdleTimer(sessionId, entry, effTtl);
        return { sessionId, idleTtlMs: effTtl, expiresAt: entry.expiresAt };
      });
      registerLock = task.catch(() => {});
      return await task;
    },

    checkout(sessionId) {
      const entry = entries.get(sessionId);
      if (!entry) {
        throw Object.assign(
          new Error(`TAB_SESSION_EXPIRED: Session "${sessionId}" does not exist or was auto-reclaimed after idle timeout. Call browser_extract(startUrl, keepSession=true) to open a fresh tab.`),
          { code: 'TAB_SESSION_EXPIRED' },
        );
      }
      if (isSessionTransportDead(entry.session)) {
        clearTimer(entry);
        entries.delete(sessionId);
        void entry.session?.finish?.(false).catch(() => {});
        throw Object.assign(
          new Error(`TAB_SESSION_EXPIRED: Session "${sessionId}" transport is closed and was evicted. Open a fresh tab session.`),
          { code: 'TAB_SESSION_EXPIRED' },
        );
      }
      if (entry.busy) {
        throw Object.assign(
          new Error(`TAB_SESSION_BUSY: Session "${sessionId}" is currently executing another command.`),
          { code: 'TAB_SESSION_BUSY' },
        );
      }
      clearTimer(entry);
      entry.busy = true;
      entry.lastUsedAt = Date.now();
      return { session: entry.session, selected: entry.selected, idleTtlMs: entry.idleTtlMs, shieldMode: entry.shieldMode ?? null };
    },

    async release(sessionId, { close = false, ttlMs } = {}) {
      const entry = entries.get(sessionId);
      if (!entry) return { status: 'already_closed' };
      if (close || closed || isSessionTransportDead(entry.session)) {
        return await evictEntry(sessionId, isSessionTransportDead(entry.session) ? 'transport_closed' : 'explicit_close');
      }
      entry.busy = false;
      entry.lastUsedAt = Date.now();
      const effTtl = ttlMs !== undefined ? clampTtl(ttlMs) : entry.idleTtlMs;
      armIdleTimer(sessionId, entry, effTtl);
      return {
        status: 'kept_alive',
        sessionId,
        idleTtlMs: effTtl,
        expiresAt: entry.expiresAt,
      };
    },

    async close(sessionId) {
      return await evictEntry(sessionId, 'explicit_close');
    },

    async closeAll() {
      closed = true;
      const ids = [...entries.keys()];
      await Promise.all(ids.map(id => evictEntry(id, 'shutdown')));
    },
  };
}
