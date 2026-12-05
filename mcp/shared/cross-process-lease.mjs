import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink } from 'node:fs/promises';
import { hostname, uptime } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolveAapLeasesDir } from './aap-paths.mjs';
import { atomicWriteText } from './atomic-fs.mjs';

export { resolveAapLeasesDir };

const HOST_NAME = hostname();
// 同一次操作系统启动期间 bootEpochMs 在数秒内稳定，断电重启后会跳变，可防止 PID 复用假活
const BOOT_EPOCH_BUCKET = Math.floor((Date.now() - uptime() * 1000) / 60_000);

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
  const safeScope = String(scope || 'default').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32);
  const safeKey = String(key || 'global').replace(/[^a-zA-Z0-9._-]/g, '_');
  if (safeKey.length <= 48) return `${safeScope}__${safeKey}.lease.json`;
  const digest = createHash('sha256').update(`${scope}:${key}`).digest('hex').slice(0, 16);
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
    if (Number.isFinite(record.bootBucket) && Math.abs(record.bootBucket - BOOT_EPOCH_BUCKET) > 2) {
      return { stale: true, reason: 'host_rebooted' };
    }
    if (!isProcessAlive(Number(record.pid))) {
      return { stale: true, reason: 'dead_pid' };
    }
  }
  return { stale: false, reason: null };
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

async function reclaimStaleLock(lockPath) {
  const stalePath = `${lockPath}.stale.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}`;
  try {
    await rename(lockPath, stalePath);
  } catch {
    return false;
  }
  await rm(stalePath, { force: true }).catch(() => {});
  return true;
}

/**
 * 跨进程文件排他租约锁（零第三方依赖）：
 * - O_CREAT | O_EXCL 原子抢占 + { leaseId, pid, bootBucket, host, expiresAt, purpose, meta }
 * - 自动回收已过期、原进程死亡或宿主机重启后遗留的陈旧锁（rename 防 TOCTOU）
 * - 支持自动心跳续约（经 atomicWriteText + Windows 重试）与 leaseId CAS 安全释放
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
    const payload = {
      schemaVersion: 1,
      leaseId,
      scope,
      key,
      purpose,
      ...(meta && typeof meta === 'object' ? { meta } : {}),
      pid: process.pid,
      host: HOST_NAME,
      bootBucket: BOOT_EPOCH_BUCKET,
      acquiredAt: now,
      expiresAt: now + Math.max(5_000, ttlMs),
    };
    let handle = null;
    try {
      handle = await open(lockPath, 'wx', 0o600);
      await handle.writeFile(JSON.stringify(payload), 'utf8');
      await handle.sync().catch(() => {});
      await handle.close();
      handle = null;

      let released = false;
      const renewIntervalMs = Math.max(2_000, Math.floor(Math.max(5_000, ttlMs) / 3));
      const renewTimer = setInterval(() => {
        if (released) return;
        void renew().catch(() => {});
      }, renewIntervalMs);
      renewTimer.unref?.();

      async function renew(extraTtlMs = ttlMs) {
        if (released) return false;
        const cur = await readLeasePayload(lockPath);
        if (!cur || cur.leaseId !== leaseId) return false;
        const updated = { ...cur, expiresAt: Date.now() + Math.max(5_000, extraTtlMs) };
        try {
          await atomicWriteText(lockPath, JSON.stringify(updated), { backupLastGood: false });
          return true;
        } catch {
          return false;
        }
      }

      async function release() {
        if (released) return;
        released = true;
        clearInterval(renewTimer);
        const cur = await readLeasePayload(lockPath);
        if (cur && cur.leaseId === leaseId) {
          await unlink(lockPath).catch(() => {});
        }
      }

      return { leaseId, lockPath, waitedMs: Date.now() - startedAt, renew, release };
    } catch (err) {
      if (handle) await handle.close().catch(() => {});
      if (err?.code !== 'EEXIST') throw err;

      const existing = await readLeasePayload(lockPath);
      lastOwner = existing;
      let check = isLeaseStale(existing, Date.now());
      // 并发写宽限保护：另一个进程刚通过 open('wx') 创建锁文件但尚未 flush JSON 时，
      // 读取会短暂看到空文件或半写 JSON。在 1.5s 写入宽限期内严禁误判为 corrupt 并强拆活锁！
      if (!existing && check.reason === 'corrupt') {
        const st = await stat(lockPath).catch(() => null);
        if (st && (Date.now() - st.mtimeMs) < 1500) {
          check = { stale: false, reason: 'initializing' };
        }
      }
      if (check.stale && reclaimStale) {
        const reclaimed = await reclaimStaleLock(lockPath);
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
    const check = isLeaseStale(payload, nowMs);
    if (check.stale) {
      stale.push({ path: full, reason: check.reason, pid: payload?.pid ?? null, purpose: payload?.purpose ?? '', scope: payload?.scope ?? '' });
      if (fix) {
        if (await reclaimStaleLock(full)) cleaned.push(full);
      }
    } else {
      active.push({ path: full, pid: payload.pid, purpose: payload.purpose ?? '', expiresAt: payload.expiresAt, scope: payload?.scope ?? '' });
    }
  }
  return { active, stale, cleaned };
}
