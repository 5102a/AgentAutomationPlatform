import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * 动态运行槽位池（Ephemeral Runtime Slot Pool）。
 *
 * 面向一天并发多个前后端产品需求的本机隔离原语：
 * - 零第三方依赖，采用内核排他 `O_CREAT | O_EXCL`（`wx`）租约文件实现跨进程无锁竞争；
 * - 为每个并发任务独占分配隔离端口段（前端/后端/预览）、测试数据库 Schema 与浏览器 Profile；
 * - 支持 TTL 过期回收与死 PID 自动回收，防止崩溃后槽位永久泄漏；
 * - 释放时按 `leaseId` 做 CAS 校验，绝不误删其他活跃任务重新租用的槽位。
 */

export const DEFAULT_MAX_RUNTIME_SLOTS = 8;
export const DEFAULT_SLOT_TTL_MS = 30 * 60_000;
export const DEFAULT_FRONTEND_PORT_BASE = 3100;
export const DEFAULT_BACKEND_PORT_BASE = 8100;
export const DEFAULT_PREVIEW_PORT_BASE = 4100;

export interface RuntimeSlotLease {
  readonly slotId: number;
  readonly leaseId: string;
  readonly owner: string;
  readonly pid: number;
  readonly frontendPort: number;
  readonly backendPort: number;
  readonly previewPort: number;
  readonly testDbSchema: string;
  readonly browserProfile: string;
  readonly acquiredAt: string;
  readonly expiresAt: string;
  readonly leaseFile: string;
  readonly envVars: Readonly<Record<string, string>>;
}

export interface RuntimeSlotStatus {
  readonly slotId: number;
  readonly state: 'free' | 'occupied' | 'stale';
  readonly lease?: RuntimeSlotLease;
  readonly staleReason?: string;
}

export interface RuntimeSlotPoolOptions {
  readonly slotsDir?: string;
  readonly maxSlots?: number;
  readonly ttlMs?: number;
  readonly frontendPortBase?: number;
  readonly backendPortBase?: number;
  readonly previewPortBase?: number;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  /** 可选：测试注入存活判定函数。默认使用 `process.kill(pid, 0)`。 */
  readonly isPidAlive?: (pid: number) => boolean;
}

function parsePositiveInt(raw: string | undefined, fallback: number, max = 65535): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= max ? parsed : fallback;
}

export function resolveRuntimeSlotsDir(options: Pick<RuntimeSlotPoolOptions, 'slotsDir' | 'env'> = {}): string {
  if (options.slotsDir?.trim()) return resolve(options.slotsDir.trim());
  const env = options.env ?? process.env;
  const override = env.AAP_SLOTS_DIR?.trim();
  if (override) return resolve(override);
  const home = env.AAP_HOME?.trim();
  if (home) return join(resolve(home), 'runtime-slots');
  return join(homedir(), '.local', 'share', 'aap', 'runtime-slots');
}

export function resolveMaxRuntimeSlots(options: Pick<RuntimeSlotPoolOptions, 'maxSlots' | 'env'> = {}): number {
  if (options.maxSlots !== undefined && Number.isSafeInteger(options.maxSlots) && options.maxSlots >= 1) {
    return Math.min(64, options.maxSlots);
  }
  return parsePositiveInt((options.env ?? process.env).AAP_MAX_RUNTIME_SLOTS, DEFAULT_MAX_RUNTIME_SLOTS, 64);
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    // EPERM 说明进程存在但无权发信号
    return code === 'EPERM';
  }
}

function slotFilePath(slotsDir: string, slotId: number): string {
  return join(slotsDir, `slot-${slotId}.lease.json`);
}

function buildSlotEnvVars(slot: {
  slotId: number;
  frontendPort: number;
  backendPort: number;
  previewPort: number;
  testDbSchema: string;
  browserProfile: string;
}): Readonly<Record<string, string>> {
  return {
    AAP_RUNTIME_SLOT: String(slot.slotId),
    AAP_FRONTEND_PORT: String(slot.frontendPort),
    AAP_BACKEND_PORT: String(slot.backendPort),
    AAP_PREVIEW_PORT: String(slot.previewPort),
    AAP_TEST_DB_SCHEMA: slot.testDbSchema,
    AAP_BROWSER_PROFILE: slot.browserProfile,
    PORT: String(slot.frontendPort),
  };
}

function parseLeaseFile(rawText: string, filePath: string): RuntimeSlotLease | null {
  try {
    const parsed = JSON.parse(rawText) as Partial<RuntimeSlotLease>;
    if (
      typeof parsed.slotId !== 'number'
      || typeof parsed.leaseId !== 'string'
      || typeof parsed.owner !== 'string'
      || typeof parsed.pid !== 'number'
      || typeof parsed.frontendPort !== 'number'
      || typeof parsed.backendPort !== 'number'
      || typeof parsed.previewPort !== 'number'
      || typeof parsed.testDbSchema !== 'string'
      || typeof parsed.browserProfile !== 'string'
      || typeof parsed.acquiredAt !== 'string'
      || typeof parsed.expiresAt !== 'string'
    ) {
      return null;
    }
    return {
      slotId: parsed.slotId,
      leaseId: parsed.leaseId,
      owner: parsed.owner,
      pid: parsed.pid,
      frontendPort: parsed.frontendPort,
      backendPort: parsed.backendPort,
      previewPort: parsed.previewPort,
      testDbSchema: parsed.testDbSchema,
      browserProfile: parsed.browserProfile,
      acquiredAt: parsed.acquiredAt,
      expiresAt: parsed.expiresAt,
      leaseFile: filePath,
      envVars: parsed.envVars && typeof parsed.envVars === 'object'
        ? parsed.envVars
        : buildSlotEnvVars({
          slotId: parsed.slotId,
          frontendPort: parsed.frontendPort,
          backendPort: parsed.backendPort,
          previewPort: parsed.previewPort,
          testDbSchema: parsed.testDbSchema,
          browserProfile: parsed.browserProfile,
        }),
    };
  } catch {
    return null;
  }
}

function checkStaleReason(
  lease: RuntimeSlotLease | null,
  nowMs: number,
  isPidAlive: (pid: number) => boolean,
): string | undefined {
  if (!lease) return '租约文件损坏';
  const expiresMs = Date.parse(lease.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    return `租约已过期（${lease.expiresAt}）`;
  }
  if (!isPidAlive(lease.pid)) {
    return `持有进程 PID=${lease.pid} 已退出`;
  }
  return undefined;
}

/**
 * 原子申请一个独占运行槽位。若遇到过期或死进程占用的槽位会自动回收并重新抢占。
 */
export async function acquireRuntimeSlot(
  owner: string,
  options: RuntimeSlotPoolOptions = {},
): Promise<RuntimeSlotLease> {
  const cleanOwner = owner.trim();
  if (!cleanOwner) throw new Error('申请运行槽位需要非空 owner 标识。');

  const env = options.env ?? process.env;
  const slotsDir = resolveRuntimeSlotsDir(options);
  const maxSlots = resolveMaxRuntimeSlots(options);
  const ttlMs = options.ttlMs ?? parsePositiveInt(env.AAP_SLOT_TTL_MS, DEFAULT_SLOT_TTL_MS, 24 * 60 * 60_000);
  const frontendBase = options.frontendPortBase ?? parsePositiveInt(env.AAP_SLOT_FRONTEND_PORT_BASE, DEFAULT_FRONTEND_PORT_BASE);
  const backendBase = options.backendPortBase ?? parsePositiveInt(env.AAP_SLOT_BACKEND_PORT_BASE, DEFAULT_BACKEND_PORT_BASE);
  const previewBase = options.previewPortBase ?? parsePositiveInt(env.AAP_SLOT_PREVIEW_PORT_BASE, DEFAULT_PREVIEW_PORT_BASE);
  const nowMs = options.nowMs ?? Date.now();
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;

  await mkdir(slotsDir, { recursive: true });

  for (let slotId = 1; slotId <= maxSlots; slotId += 1) {
    const filePath = slotFilePath(slotsDir, slotId);
    const frontendPort = frontendBase + slotId;
    const backendPort = backendBase + slotId;
    const previewPort = previewBase + slotId;
    const testDbSchema = `aap_slot_${slotId}`;
    const browserProfile = `aap-slot-${slotId}`;
    const lease: RuntimeSlotLease = {
      slotId,
      leaseId: randomUUID(),
      owner: cleanOwner,
      pid: process.pid,
      frontendPort,
      backendPort,
      previewPort,
      testDbSchema,
      browserProfile,
      acquiredAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      leaseFile: filePath,
      envVars: buildSlotEnvVars({
        slotId,
        frontendPort,
        backendPort,
        previewPort,
        testDbSchema,
        browserProfile,
      }),
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(filePath, 'wx');
        try {
          await handle.writeFile(`${JSON.stringify(lease, null, 2)}\n`, 'utf8');
        } finally {
          await handle.close();
        }
        return lease;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
        const existingRaw = await readFile(filePath, 'utf8').catch(() => null);
        if (existingRaw === null) continue;
        const existingLease = parseLeaseFile(existingRaw, filePath);
        const staleReason = checkStaleReason(existingLease, nowMs, isPidAlive);
        if (!staleReason) break;
        await rm(filePath, { force: true }).catch(() => {});
      }
    }
  }

  throw new Error(`运行槽位池已满（共 ${maxSlots} 个槽位全部被活跃任务占用，目录：${slotsDir}）。请稍后重试或运行 aap slot reclaim 清理。`);
}

/**
 * CAS 释放运行槽位：只有租约文件中的 `leaseId` 与当前租约匹配时才删除，避免误删并发新租约。
 */
export async function releaseRuntimeSlot(lease: Pick<RuntimeSlotLease, 'leaseFile' | 'leaseId'>): Promise<boolean> {
  const existingRaw = await readFile(lease.leaseFile, 'utf8').catch(() => null);
  if (existingRaw === null) return false;
  const existing = parseLeaseFile(existingRaw, lease.leaseFile);
  if (existing && existing.leaseId !== lease.leaseId) return false;
  try {
    await unlink(lease.leaseFile);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
}

/** 查看整个槽位池的实时占用状态（free / occupied / stale）。 */
export async function listRuntimeSlots(options: RuntimeSlotPoolOptions = {}): Promise<readonly RuntimeSlotStatus[]> {
  const slotsDir = resolveRuntimeSlotsDir(options);
  const maxSlots = resolveMaxRuntimeSlots(options);
  const nowMs = options.nowMs ?? Date.now();
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;

  const statuses: RuntimeSlotStatus[] = [];
  for (let slotId = 1; slotId <= maxSlots; slotId += 1) {
    const filePath = slotFilePath(slotsDir, slotId);
    const raw = await readFile(filePath, 'utf8').catch(() => null);
    if (raw === null) {
      statuses.push({ slotId, state: 'free' });
      continue;
    }
    const lease = parseLeaseFile(raw, filePath);
    const staleReason = checkStaleReason(lease, nowMs, isPidAlive);
    if (staleReason) {
      statuses.push({
        slotId,
        state: 'stale',
        ...(lease ? { lease } : {}),
        staleReason,
      });
    } else {
      statuses.push({
        slotId,
        state: 'occupied',
        lease: lease!,
      });
    }
  }
  return statuses;
}

/** 批量回收所有已过期或持有进程已退出的僵尸槽位。 */
export async function reclaimStaleSlots(options: RuntimeSlotPoolOptions = {}): Promise<{
  readonly reclaimed: readonly { readonly slotId: number; readonly reason: string }[];
  readonly remainingOccupied: number;
}> {
  const slots = await listRuntimeSlots(options);
  const reclaimed: Array<{ slotId: number; reason: string }> = [];
  let remainingOccupied = 0;

  for (const item of slots) {
    if (item.state === 'stale') {
      const filePath = item.lease?.leaseFile ?? slotFilePath(resolveRuntimeSlotsDir(options), item.slotId);
      await rm(filePath, { force: true }).catch(() => {});
      reclaimed.push({ slotId: item.slotId, reason: item.staleReason ?? '已过期' });
    } else if (item.state === 'occupied') {
      remainingOccupied += 1;
    }
  }
  return { reclaimed, remainingOccupied };
}
