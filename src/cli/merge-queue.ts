import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { integrateDeliverResults } from './deliver-integrate.ts';
import type { DeliverNodeResult, IntegrationResult, VerifyCommandResult } from './deliver-types.ts';

/**
 * 持久化并发合流队列（Persistent Merge Queue）。
 *
 * 解决一天并发多个独立需求时的合流撞车问题：
 * - 按仓库粒度维护磁盘队列 + 内核排他文件锁（支持死 PID / 超时自动回收）；
 * - FIFO 串行消费：每条待合流项都在隔离临时 worktree 中基于**当前最新目标分支 HEAD**
 *   自动 cherry-pick + 重跑 `finalVerify` + 原子 CAS 发布；
 * - 若遇外部并发提交导致 CAS 失配，自动针对新 HEAD 重试；
 * - 单条冲突或回归失败不会阻塞队列后续无关需求，同时原样保留错误与验证尾输出供人工/Agent 处理。
 */

export type MergeQueueStatus =
  | 'queued'
  | 'integrating'
  | 'merged'
  | 'conflict'
  | 'verify_failed'
  | 'cancelled';

export interface MergeQueueNodeEntry {
  readonly id: string;
  readonly candidateSha: string;
  readonly title?: string;
  readonly taskId?: string;
}

export interface MergeQueueItem {
  readonly id: string;
  readonly title: string;
  readonly repoRoot: string;
  readonly targetBranch?: string;
  readonly baseCommit: string;
  readonly order: readonly string[];
  readonly nodes: readonly MergeQueueNodeEntry[];
  readonly finalVerify?: readonly string[];
  readonly status: MergeQueueStatus;
  readonly enqueuedAt: string;
  readonly updatedAt: string;
  readonly attempts: number;
  readonly integrationSha?: string;
  readonly warning?: string;
  readonly error?: string;
  readonly verifyResults?: readonly VerifyCommandResult[];
}

export interface MergeQueueFile {
  readonly schemaVersion: 1;
  readonly repoRoot: string;
  readonly updatedAt: string;
  readonly items: readonly MergeQueueItem[];
}

export interface MergeQueueOptions {
  readonly queueDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly maxCasRetries?: number;
  readonly lockTimeoutMs?: number;
  readonly lockStaleMs?: number;
}

export interface MergeQueueDrainResult {
  readonly repoRoot: string;
  readonly processed: readonly MergeQueueItem[];
  readonly mergedCount: number;
  readonly failedCount: number;
  readonly remainingQueued: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
const DEFAULT_LOCK_STALE_MS = 10 * 60_000;
const DEFAULT_MAX_CAS_RETRIES = 2;

export function resolveMergeQueueDir(options: Pick<MergeQueueOptions, 'queueDir' | 'env'> = {}): string {
  if (options.queueDir?.trim()) return resolve(options.queueDir.trim());
  const env = options.env ?? process.env;
  const override = env.AAP_MERGE_QUEUE_DIR?.trim();
  if (override) return resolve(override);
  const home = env.AAP_HOME?.trim();
  if (home) return join(resolve(home), 'merge-queue');
  return join(homedir(), '.local', 'share', 'aap', 'merge-queue');
}

function canonicalRepoRoot(repoRoot: string): string {
  const resolved = resolve(repoRoot);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function repoQueueKey(repoRoot: string): string {
  const normalized = canonicalRepoRoot(repoRoot);
  const canonical = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

function queueFilePath(repoRoot: string, options: MergeQueueOptions): string {
  return join(resolveMergeQueueDir(options), `${repoQueueKey(repoRoot)}.json`);
}

function lockFilePath(repoRoot: string, options: MergeQueueOptions): string {
  return join(resolveMergeQueueDir(options), `${repoQueueKey(repoRoot)}.lock`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

async function withRepoQueueLock<T>(
  repoRoot: string,
  options: MergeQueueOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const lockPath = lockFilePath(repoRoot, options);
  const timeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
  await mkdir(dirname(lockPath), { recursive: true });

  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const handle = await open(lockPath, 'wx');
      try {
        await handle.writeFile(JSON.stringify({ token, pid: process.pid, acquiredAt: Date.now() }), 'utf8');
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      const existingRaw = await readFile(lockPath, 'utf8').catch(() => null);
      if (existingRaw !== null) {
        try {
          const parsed = JSON.parse(existingRaw) as { pid?: number; acquiredAt?: number };
          const expired = typeof parsed.acquiredAt !== 'number' || Date.now() - parsed.acquiredAt > staleMs;
          const dead = typeof parsed.pid !== 'number' || !isPidAlive(parsed.pid);
          if (expired || dead) {
            await rm(lockPath, { force: true }).catch(() => {});
            continue;
          }
        } catch {
          await rm(lockPath, { force: true }).catch(() => {});
          continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`等待仓库 ${repoRoot} 合流队列锁超时（${timeoutMs}ms）。`);
      }
      await delay(30);
    }
  }

  try {
    return await fn();
  } finally {
    const raw = await readFile(lockPath, 'utf8').catch(() => null);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { token?: string };
        if (parsed.token === token) {
          await unlink(lockPath).catch(() => {});
        }
      } catch {
        // 忽略
      }
    }
  }
}

async function readQueueFileUnlocked(repoRoot: string, options: MergeQueueOptions): Promise<MergeQueueFile> {
  const canonicalRoot = canonicalRepoRoot(repoRoot);
  const file = queueFilePath(canonicalRoot, options);
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<MergeQueueFile> & { readonly minReaderVersion?: number };
    const minReader = typeof parsed?.minReaderVersion === 'number' ? parsed.minReaderVersion : 1;
    if (minReader > 1) {
      throw new Error(`SCHEMA_TOO_NEW: merge queue ${file} requires reader >= v${minReader}, current CLI supports <= v1.`);
    }
    if (parsed && typeof parsed.schemaVersion === 'number' && parsed.schemaVersion >= 1 && Array.isArray(parsed.items)) {
      return {
        schemaVersion: 1,
        repoRoot: parsed.repoRoot ?? canonicalRoot,
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
        items: parsed.items as MergeQueueItem[],
      };
    }
    throw new Error('Invalid merge queue structure');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return {
        schemaVersion: 1,
        repoRoot: canonicalRoot,
        updatedAt: new Date().toISOString(),
        items: [],
      };
    }
    if (error instanceof Error && error.message.startsWith('SCHEMA_TOO_NEW:')) {
      throw error;
    }
    // 损坏队列文件先原子隔离为 .corrupt.<ts> 保留证据，绝不静默吞错直接覆写
    const stamp = new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15) + 'Z';
    await rename(file, `${file}.corrupt.${stamp}`).catch(() => {});
    return {
      schemaVersion: 1,
      repoRoot: canonicalRoot,
      updatedAt: new Date().toISOString(),
      items: [],
    };
  }
}

async function writeQueueFileUnlocked(
  repoRoot: string,
  items: readonly MergeQueueItem[],
  options: MergeQueueOptions,
): Promise<MergeQueueFile> {
  const canonicalRoot = canonicalRepoRoot(repoRoot);
  const file = queueFilePath(canonicalRoot, options);
  await mkdir(dirname(file), { recursive: true });
  const payload: MergeQueueFile = {
    schemaVersion: 1,
    repoRoot: canonicalRoot,
    updatedAt: new Date().toISOString(),
    items,
  };
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  try {
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  return payload;
}

/** 将一批已完成交付的候选提交加入目标仓库的持久化合流队列。 */
export async function enqueueMergeItem(
  input: {
    readonly title: string;
    readonly repoRoot: string;
    readonly baseCommit: string;
    readonly order: readonly string[];
    readonly nodes: readonly MergeQueueNodeEntry[];
    readonly targetBranch?: string;
    readonly finalVerify?: readonly string[];
  },
  options: MergeQueueOptions = {},
): Promise<MergeQueueItem> {
  const absRepo = canonicalRepoRoot(input.repoRoot);
  if (input.nodes.length === 0) {
    throw new Error('入队合流失败：至少需要一个包含 candidateSha 的节点。');
  }
  return withRepoQueueLock(absRepo, options, async () => {
    const current = await readQueueFileUnlocked(absRepo, options);
    const now = new Date().toISOString();
    const item: MergeQueueItem = {
      id: randomUUID(),
      title: input.title,
      repoRoot: absRepo,
      ...(input.targetBranch ? { targetBranch: input.targetBranch } : {}),
      baseCommit: input.baseCommit,
      order: [...input.order],
      nodes: input.nodes.map(n => ({ ...n })),
      ...(input.finalVerify && input.finalVerify.length > 0 ? { finalVerify: [...input.finalVerify] } : {}),
      status: 'queued',
      enqueuedAt: now,
      updatedAt: now,
      attempts: 0,
    };
    await writeQueueFileUnlocked(absRepo, [...current.items, item], options);
    return item;
  });
}

/** 读取指定仓库的合流队列全量快照。 */
export async function listMergeQueue(
  repoRoot: string,
  options: MergeQueueOptions = {},
): Promise<MergeQueueFile> {
  return readQueueFileUnlocked(canonicalRepoRoot(repoRoot), options);
}

/** 将失败/冲突项重新置回 `queued`，等待下一次 `drainMergeQueue` 重试。 */
export async function retryMergeQueueItem(
  repoRoot: string,
  itemIdPrefix: string,
  options: MergeQueueOptions = {},
): Promise<MergeQueueItem> {
  const absRepo = canonicalRepoRoot(repoRoot);
  const needle = itemIdPrefix.trim().toLowerCase();
  return withRepoQueueLock(absRepo, options, async () => {
    const current = await readQueueFileUnlocked(absRepo, options);
    const matches = current.items.filter(item => item.id.toLowerCase().startsWith(needle));
    if (matches.length === 0) throw new Error(`合流队列中未找到条目：${itemIdPrefix}`);
    if (matches.length > 1) throw new Error(`条目 ID 前缀不唯一（匹配 ${matches.length} 项）：${itemIdPrefix}`);
    const target = matches[0]!;
    if (target.status === 'merged') {
      throw new Error(`条目 ${target.id} 已合流完成（${target.integrationSha?.slice(0, 12) ?? '-'}），无需重试。`);
    }
    const updated: MergeQueueItem = {
      ...target,
      status: 'queued',
      updatedAt: new Date().toISOString(),
    };
    const nextItems = current.items.map(item => (item.id === target.id ? updated : item));
    await writeQueueFileUnlocked(absRepo, nextItems, options);
    return updated;
  });
}

/** 从合流队列移除指定条目（支持 ID 短前缀）。 */
export async function removeMergeQueueItem(
  repoRoot: string,
  itemIdPrefix: string,
  options: MergeQueueOptions = {},
): Promise<MergeQueueItem> {
  const absRepo = canonicalRepoRoot(repoRoot);
  const needle = itemIdPrefix.trim().toLowerCase();
  return withRepoQueueLock(absRepo, options, async () => {
    const current = await readQueueFileUnlocked(absRepo, options);
    const matches = current.items.filter(item => item.id.toLowerCase().startsWith(needle));
    if (matches.length === 0) throw new Error(`合流队列中未找到条目：${itemIdPrefix}`);
    if (matches.length > 1) throw new Error(`条目 ID 前缀不唯一（匹配 ${matches.length} 项）：${itemIdPrefix}`);
    const target = matches[0]!;
    const nextItems = current.items.filter(item => item.id !== target.id);
    await writeQueueFileUnlocked(absRepo, nextItems, options);
    return target;
  });
}

function toDeliverResultMap(item: MergeQueueItem): Map<string, DeliverNodeResult> {
  const map = new Map<string, DeliverNodeResult>();
  for (const node of item.nodes) {
    map.set(node.id, {
      id: node.id,
      title: node.title ?? node.id,
      status: 'delivered',
      ok: true,
      candidateSha: node.candidateSha,
      ...(node.taskId ? { taskId: node.taskId } : {}),
      durationMs: 0,
    });
  }
  return map;
}

/**
 * 串行消费指定仓库中所有 `queued` 状态的合流项：
 * 每一项均基于**最新目标分支 HEAD** 执行隔离 cherry-pick + `finalVerify` + 原子 CAS 发布。
 */
export async function drainMergeQueue(
  repoRoot: string,
  options: MergeQueueOptions = {},
): Promise<MergeQueueDrainResult> {
  const absRepo = canonicalRepoRoot(repoRoot);
  const maxCasRetries = options.maxCasRetries ?? DEFAULT_MAX_CAS_RETRIES;

  return withRepoQueueLock(absRepo, options, async () => {
    let queue = await readQueueFileUnlocked(absRepo, options);
    const processed: MergeQueueItem[] = [];
    let mergedCount = 0;
    let failedCount = 0;

    const queuedIds = queue.items.filter(item => item.status === 'queued').map(item => item.id);
    for (const itemId of queuedIds) {
      const target = queue.items.find(item => item.id === itemId);
      if (!target || target.status !== 'queued') continue;

      let working: MergeQueueItem = {
        ...target,
        status: 'integrating',
        attempts: target.attempts + 1,
        updatedAt: new Date().toISOString(),
      };
      queue = await writeQueueFileUnlocked(
        absRepo,
        queue.items.map(i => (i.id === itemId ? working : i)),
        options,
      );

      const resultMap = toDeliverResultMap(working);
      let integration!: IntegrationResult;
      for (let casAttempt = 0; casAttempt <= maxCasRetries; casAttempt += 1) {
        integration = await integrateDeliverResults(absRepo, working.baseCommit, working.order, resultMap, {
          ...(working.targetBranch ? { targetBranch: working.targetBranch } : {}),
          ...(working.finalVerify ? { finalVerify: working.finalVerify } : {}),
          ...(options.env ? { env: options.env } : {}),
        });
        if (integration.ok) break;
        const isCasRace = Boolean(integration.error && integration.error.includes('原子 CAS'));
        if (!isCasRace || casAttempt === maxCasRetries) break;
      }

      const verifyFailed = !integration.ok && integration.verifyResults.some(v => !v.ok);
      const nextStatus: MergeQueueStatus = integration.ok
        ? 'merged'
        : verifyFailed
          ? 'verify_failed'
          : 'conflict';

      working = {
        ...working,
        status: nextStatus,
        updatedAt: new Date().toISOString(),
        ...(integration.integrationSha ? { integrationSha: integration.integrationSha } : {}),
        ...(integration.warning ? { warning: integration.warning } : {}),
        ...(integration.error ? { error: integration.error } : {}),
        ...(integration.verifyResults.length > 0 ? { verifyResults: integration.verifyResults } : {}),
      };
      if (integration.ok) mergedCount += 1;
      else failedCount += 1;

      processed.push(working);
      queue = await writeQueueFileUnlocked(
        absRepo,
        queue.items.map(i => (i.id === itemId ? working : i)),
        options,
      );
    }

    const remainingQueued = queue.items.filter(item => item.status === 'queued').length;
    return {
      repoRoot: absRepo,
      processed,
      mergedCount,
      failedCount,
      remainingQueued,
    };
  });
}

/** 供 `aap deliver --integrate --merge-queue` 调用：入队并立即串行排干，返回本条对应的 IntegrationResult。 */
export async function integrateViaMergeQueue(
  input: {
    readonly title: string;
    readonly repoRoot: string;
    readonly baseCommit: string;
    readonly order: readonly string[];
    readonly resultMap: ReadonlyMap<string, DeliverNodeResult>;
    readonly targetBranch?: string;
    readonly finalVerify?: readonly string[];
  },
  options: MergeQueueOptions = {},
): Promise<{ readonly item: MergeQueueItem; readonly integration: IntegrationResult }> {
  const nodes: MergeQueueNodeEntry[] = [];
  const seen = new Set<string>();
  for (const nodeId of input.order) {
    const res = input.resultMap.get(nodeId);
    if (!res?.ok || !res.candidateSha || seen.has(res.candidateSha)) continue;
    seen.add(res.candidateSha);
    nodes.push({
      id: nodeId,
      candidateSha: res.candidateSha,
      title: res.title,
      ...(res.taskId ? { taskId: res.taskId } : {}),
    });
  }
  if (nodes.length === 0) {
    return {
      item: {
        id: randomUUID(),
        title: input.title,
        repoRoot: canonicalRepoRoot(input.repoRoot),
        ...(input.targetBranch ? { targetBranch: input.targetBranch } : {}),
        baseCommit: input.baseCommit,
        order: [...input.order],
        nodes: [],
        status: 'merged',
        enqueuedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
      },
      integration: {
        attempted: true,
        ok: true,
        baseCommit: input.baseCommit,
        ...(input.targetBranch ? { targetBranch: input.targetBranch } : {}),
        mergedNodes: [],
        verifyResults: [],
      },
    };
  }

  const enqueued = await enqueueMergeItem(
    {
      title: input.title,
      repoRoot: input.repoRoot,
      baseCommit: input.baseCommit,
      order: input.order,
      nodes,
      ...(input.targetBranch ? { targetBranch: input.targetBranch } : {}),
      ...(input.finalVerify ? { finalVerify: input.finalVerify } : {}),
    },
    options,
  );
  const drained = await drainMergeQueue(input.repoRoot, options);
  const settled = drained.processed.find(i => i.id === enqueued.id)
    ?? (await listMergeQueue(input.repoRoot, options)).items.find(i => i.id === enqueued.id)
    ?? enqueued;

  const integration: IntegrationResult = {
    attempted: true,
    ok: settled.status === 'merged',
    baseCommit: settled.baseCommit,
    ...(settled.targetBranch ? { targetBranch: settled.targetBranch } : {}),
    ...(settled.integrationSha ? { integrationSha: settled.integrationSha } : {}),
    mergedNodes: settled.status === 'merged'
      ? settled.nodes.map(n => ({ id: n.id, candidateSha: n.candidateSha }))
      : [],
    verifyResults: settled.verifyResults ?? [],
    ...(settled.status !== 'merged' ? { rolledBack: true } : {}),
    ...(settled.warning ? { warning: settled.warning } : {}),
    ...(settled.error ? { error: settled.error } : {}),
  };
  return { item: settled, integration };
}
