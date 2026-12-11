import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { link, mkdir, open, readdir, readFile, rename, rm, stat, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolveAapLeasesDir } from './aap-paths.mjs';

export { resolveAapLeasesDir };

const HOST_NAME = hostname();
const SAFE_LEASE_TOKEN_RE = /^[a-zA-Z0-9._-]+$/;
const INIT_GRACE_MS = 1500;
const HOST_BOOT_ID = (() => {
  if (process.platform !== 'linux') return null;
  try {
    const id = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return id || null;
  } catch {
    return null;
  }
})();

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function formatLeaseFilename(scope, key) {
  const rawScope = String(scope || 'default');
  const rawKey = String(key || 'global');
  const safeScope = rawScope.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32);
  const safeKey = rawKey.replace(/[^a-zA-Z0-9._-]/g, '_');
  const scopeNeedsHash = !SAFE_LEASE_TOKEN_RE.test(rawScope) || rawScope.length > 32;
  const keyNeedsHash = !SAFE_LEASE_TOKEN_RE.test(rawKey) || safeKey.length > 48;
  if (!scopeNeedsHash && !keyNeedsHash) return `${safeScope}__${safeKey}.lease.json`;
  const digest = createHash('sha256').update(`${rawScope}\0${rawKey}`).digest('hex').slice(0, 16);
  return `${safeScope}__${safeKey.slice(0, 24)}_${digest}.lease.json`;
}

export function isLeaseStale(record, nowMs = Date.now()) {
  if (!record || typeof record !== 'object') return { stale: true, reason: 'corrupt' };
  const expiresAt = Number(record.expiresAt);
  if (Number.isFinite(expiresAt) && nowMs > expiresAt) {
    return { stale: true, reason: 'expired' };
  }
  const sameHost = !record.host || record.host === HOST_NAME;
  if (sameHost) {
    if (HOST_BOOT_ID && typeof record.bootId === 'string' && record.bootId && record.bootId !== HOST_BOOT_ID) {
      return { stale: true, reason: 'host_rebooted' };
    }
    if (!isProcessAlive(Number(record.pid))) {
      return { stale: true, reason: 'dead_pid' };
    }
  }
  return { stale: false, reason: null };
}

/**
 * 并发写宽限保护：另一个进程刚通过 open('wx') 创建锁文件但尚未 flush JSON 时，
 * 读取会短暂看到空文件或半写 JSON。在 1.5s 写入宽限期内严禁误判为 corrupt 并强拆活锁！
 */
async function evaluateLockFileStaleness(lockPath, record, nowMs = Date.now(), graceMs = INIT_GRACE_MS) {
  let check = isLeaseStale(record, nowMs);
  if (!record && check.reason === 'corrupt') {
    const st = await stat(lockPath).catch(() => null);
    if (st && (nowMs - st.mtimeMs) < graceMs) {
      check = { stale: false, reason: 'initializing' };
    }
  }
  return check;
}

export async function readLeasePayload(lockPath) {
  try {
    const raw = await readFile(lockPath, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function restoreReclaimedLock(stalePath, lockPath) {
  try {
    await link(stalePath, lockPath);
    await unlink(stalePath).catch(() => {});
    return true;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      // 另一个竞争者已经新建了锁文件，不可覆写覆盖，直接清理残留临时文件
      await rm(stalePath, { force: true }).catch(() => {});
      return false;
    }
    try {
      await rename(stalePath, lockPath);
      return true;
    } catch {
      return false;
    }
  }
}

const WINDOWS_RETRYABLE_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function isRetryableFsContention(err) {
  const code = err?.code;
  if (!code) return false;
  if (code === 'EBUSY') return true;
  return process.platform === 'win32' && WINDOWS_RETRYABLE_FS_CODES.has(code);
}

async function unlinkWithRetry(filePath, attempts = 5) {
  let lastErr = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      await unlink(filePath);
      return true;
    } catch (err) {
      if (err?.code === 'ENOENT') return true;
      lastErr = err;
      if (!isRetryableFsContention(err) || i + 1 >= attempts) throw err;
      await sleep(20 * (i + 1));
    }
  }
  if (lastErr) throw lastErr;
  return false;
}

async function renameWithRetry(fromPath, toPath, attempts = 4) {
  let lastErr = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      await rename(fromPath, toPath);
      return;
    } catch (err) {
      lastErr = err;
      if (!isRetryableFsContention(err) || i + 1 >= attempts) throw err;
      await sleep(20 * (i + 1));
    }
  }
  if (lastErr) throw lastErr;
}

export async function reclaimStaleLock(lockPath, expectedLeaseId = null) {
  const stalePath = `${lockPath}.stale.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}`;
  try {
    await renameWithRetry(lockPath, stalePath);
  } catch {
    return false;
  }
  const moved = await readLeasePayload(stalePath);
  if (moved) {
    const movedCheck = isLeaseStale(moved, Date.now());
    // 无论 leaseId 是否与预读时一致，只要迁出的锁此刻仍是活锁（含原持有者刚刚续约），一律无条件还原，绝不误删活锁
    if (!movedCheck.stale) {
      await restoreReclaimedLock(stalePath, lockPath);
      return false;
    }
  } else {
    // 刚由 open('wx') 创建但尚未落盘 JSON 的空锁文件，处于初始化宽限期内不可回收，立即还原
    const st = await stat(stalePath).catch(() => null);
    if (st && (Date.now() - st.mtimeMs) < INIT_GRACE_MS) {
      await restoreReclaimedLock(stalePath, lockPath);
      return false;
    }
  }
  await rm(stalePath, { force: true }).catch(() => {});
  return true;
}

/**
 * 跨进程文件排他租约锁（零第三方依赖）：
 * - O_CREAT | O_EXCL 原子抢占 + { leaseId, pid, host, bootId?, expiresAt, purpose, meta }
 * - 自动回收已过期或原进程死亡后遗留的陈旧锁（rename + expectedLeaseId 校验防 TOCTOU）
 * - 原地句柄续约（不 rename 覆盖新持有者活锁）与 leaseId CAS 安全释放
 */
export async function acquireCrossProcessLease({
  dir,
  scope = 'resource',
  key = 'default',
  purpose = '',
  meta = null,
  ttlMs = 60_000,
  waitTimeoutMs = 30_000,
  pollIntervalMs = 80,
  reclaimStale = true,
  signal,
  env = process.env,
} = {}) {
  const lockPath = path.join(dir ? path.resolve(dir) : resolveAapLeasesDir(env), formatLeaseFilename(scope, key));
  await mkdir(path.dirname(lockPath), { recursive: true });

  const leaseId = randomUUID();
  const startedAt = Date.now();
  const deadlineAt = startedAt + Math.max(0, waitTimeoutMs);
  let lastOwner = null;

  while (true) {
    if (signal?.aborted) {
      throw signal.reason ?? Object.assign(new Error(`Lease acquisition aborted (${scope}:${key})`), { code: 'ABORT_ERR' });
    }
    const now = Date.now();
    const initialExpiresAt = now + Math.max(5_000, ttlMs);
    const payload = {
      schemaVersion: 1,
      leaseId,
      scope,
      key,
      purpose,
      ...(meta && typeof meta === 'object' ? { meta } : {}),
      pid: process.pid,
      host: HOST_NAME,
      ...(HOST_BOOT_ID ? { bootId: HOST_BOOT_ID } : {}),
      acquiredAt: now,
      expiresAt: initialExpiresAt,
    };
    let handle = null;
    let createdByUs = false;
    try {
      handle = await open(lockPath, 'wx', 0o600);
      createdByUs = true;
      await handle.writeFile(JSON.stringify(payload), 'utf8');
      await handle.sync().catch(() => {});
      await handle.close();
      handle = null;

      // 校验锁文件归属仍属于本次 leaseId，防止极窄初始化窗口被并发回收
      const initialVerified = await readLeasePayload(lockPath);
      if (!initialVerified || initialVerified.leaseId !== leaseId) {
        createdByUs = false;
        if (Date.now() < deadlineAt) {
          await sleep(Math.max(10, Math.min(pollIntervalMs, deadlineAt - Date.now())));
          continue;
        }
        throw Object.assign(new Error(`Resource lease lost during acquisition for ${scope}:${key}.`), { code: 'RESOURCE_LEASE_BUSY' });
      }

      let released = false;
      let currentExpiresAt = initialExpiresAt;
      let activeRenewPromise = null;
      const renewIntervalMs = Math.max(2_000, Math.floor(Math.max(5_000, ttlMs) / 3));
      const renewTimer = setInterval(() => {
        if (released) return;
        void renew().catch(() => {});
      }, renewIntervalMs);
      renewTimer.unref?.();

      async function renew(extraTtlMs = ttlMs) {
        if (released || Date.now() >= currentExpiresAt) return false;
        if (activeRenewPromise) return activeRenewPromise;
        activeRenewPromise = (async () => {
          let fh = null;
          try {
            fh = await open(lockPath, 'r+');
            const raw = await fh.readFile('utf8');
            if (!raw.trim()) return false;
            const cur = JSON.parse(raw);
            if (!cur || cur.leaseId !== leaseId) return false;
            const nowRenew = Date.now();
            if (Number.isFinite(Number(cur.expiresAt)) && nowRenew >= Number(cur.expiresAt)) return false;
            const nextExpiresAt = nowRenew + Math.max(5_000, extraTtlMs);
            const updatedBuf = Buffer.from(JSON.stringify({ ...cur, expiresAt: nextExpiresAt }), 'utf8');
            await fh.write(updatedBuf, 0, updatedBuf.length, 0);
            await fh.truncate(updatedBuf.length);
            await fh.sync().catch(() => {});
            await fh.close();
            fh = null;
            const verified = await readLeasePayload(lockPath);
            if (!verified || verified.leaseId !== leaseId) return false;
            currentExpiresAt = nextExpiresAt;
            return true;
          } catch {
            return false;
          } finally {
            if (fh) await fh.close().catch(() => {});
          }
        })();
        try {
          return await activeRenewPromise;
        } finally {
          activeRenewPromise = null;
        }
      }

      async function release() {
        if (released) return;
        released = true;
        clearInterval(renewTimer);
        if (activeRenewPromise) {
          await activeRenewPromise.catch(() => {});
        }
        const cur = await readLeasePayload(lockPath);
        if (cur && cur.leaseId === leaseId) {
          try {
            await unlinkWithRetry(lockPath, 6);
          } catch (unlinkErr) {
            if (unlinkErr?.code !== 'ENOENT') {
              // 忽略已并发移除或无权删除的非致命释放异常
            }
          }
        }
      }

      return { leaseId, lockPath, waitedMs: Date.now() - startedAt, renew, release };
    } catch (err) {
      if (handle) await handle.close().catch(() => {});
      if (createdByUs) await unlinkWithRetry(lockPath, 3).catch(() => {});
      const retryableContention = err?.code === 'EEXIST' || isRetryableFsContention(err);
      if (!retryableContention) throw err;

      if (err?.code !== 'EEXIST') {
        if (Date.now() < deadlineAt) {
          await sleep(Math.max(15, Math.min(pollIntervalMs, deadlineAt - Date.now())));
          continue;
        }
        const busy = new Error(`Resource lease busy for ${scope}:${key} (filesystem contention: ${err.code}) after ${waitTimeoutMs}ms.`);
        busy.code = 'RESOURCE_LEASE_BUSY';
        throw busy;
      }

      const existing = await readLeasePayload(lockPath);
      lastOwner = existing;
      const check = await evaluateLockFileStaleness(lockPath, existing, Date.now());
      if (check.stale && reclaimStale) {
        const reclaimed = await reclaimStaleLock(lockPath, existing?.leaseId ?? null);
        if (reclaimed) continue;
      }

      if (Date.now() >= deadlineAt || (check.stale && !reclaimStale)) {
        const ownerDesc = lastOwner
          ? `pid=${lastOwner.pid}${lastOwner.purpose ? ` (${lastOwner.purpose})` : ''}`
          : 'unknown owner';
        const busy = new Error(`Resource lease busy for ${scope}:${key} (held by ${ownerDesc}) after ${waitTimeoutMs}ms.`);
        busy.code = check.stale ? 'RESOURCE_LEASE_INTERRUPTED' : 'RESOURCE_LEASE_BUSY';
        busy.owner = lastOwner;
        busy.staleReason = check.stale ? check.reason : null;
        busy.lockPath = lockPath;
        throw busy;
      }

      const jitter = Math.floor(Math.random() * 25);
      await sleep(Math.min(pollIntervalMs + jitter, Math.max(10, deadlineAt - Date.now())), undefined, { signal }).catch(() => {});
    }
  }
}

export async function withCrossProcessLease(options, fn) {
  const lease = await acquireCrossProcessLease(options);
  try {
    return await fn(lease);
  } finally {
    await lease.release();
  }
}

/**
 * 扫描并可选清理租约目录中的陈旧/僵死锁（供 doctor --fix 使用）。
 */
export async function sweepStaleLeases(dir, { fix = false, nowMs = Date.now(), excludeScopes = [] } = {}) {
  const excluded = new Set(excludeScopes);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const active = [];
  const stale = [];
  const cleaned = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.lease.json')) continue;
    const full = path.join(dir, entry.name);
    const payload = await readLeasePayload(full);
    if (payload?.scope && excluded.has(payload.scope)) continue;
    const check = await evaluateLockFileStaleness(full, payload, nowMs);
    if (check.stale) {
      stale.push({ path: full, reason: check.reason, pid: payload?.pid ?? null, purpose: payload?.purpose ?? '', scope: payload?.scope ?? '' });
      if (fix) {
        if (await reclaimStaleLock(full, payload?.leaseId ?? null)) cleaned.push(full);
      }
    } else {
      active.push({ path: full, pid: payload?.pid ?? null, purpose: payload?.purpose ?? '', expiresAt: payload?.expiresAt ?? null, scope: payload?.scope ?? '' });
    }
  }
  return { active, stale, cleaned };
}
