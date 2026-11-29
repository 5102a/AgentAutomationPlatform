import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { resolveMemoryArchiveDir, resolveMemoryFile } from './aap-home.ts';

export type MemoryKind = 'guidance' | 'fact' | 'decision' | 'negative_constraint';
export type MemoryTier = 'pinned' | 'working' | 'ephemeral';
export type MemoryStatus = 'active' | 'superseded' | 'archived';

export interface MemoryLineage {
  readonly sourceTaskId?: string;
  readonly artifactSha?: string;
  readonly approvalId?: string;
  readonly derivedFromIds?: readonly string[];
  readonly source?: string;
}

export interface MemoryEntry {
  readonly id: string;
  readonly scope: string;
  readonly pattern: string;
  readonly guidance: string;
  readonly tags: readonly string[];
  readonly kind?: MemoryKind;
  readonly tier?: MemoryTier;
  readonly status?: MemoryStatus;
  readonly supersededBy?: string;
  readonly lineage?: MemoryLineage;
  readonly hitCount: number;
  readonly successHits?: number;
  readonly failureHits?: number;
  readonly lastHitAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface MemoryStoreFile {
  readonly schemaVersion: 1 | 2;
  readonly entries: readonly MemoryEntry[];
}

/** 记忆库全局容量硬上限：写入时按此截断，`aap memory prune --max-entries` 也不接受超过该值的容量。 */
export const MAX_MEMORY_ENTRIES = 200;
/** 单作用域容量预算：防止单个项目刷屏挤占全局预算，超限时按保留分淘汰低优先级条目并归档。 */
export const MAX_ENTRIES_PER_SCOPE = 40;
/** 默认单次召回注入字符预算：避免记忆变多后反向拖垮 Agent 上下文。 */
export const DEFAULT_INJECTION_CHAR_BUDGET = 1600;

export const MEMORY_KINDS: readonly MemoryKind[] = ['guidance', 'fact', 'decision', 'negative_constraint'];
export const MEMORY_TIERS: readonly MemoryTier[] = ['pinned', 'working', 'ephemeral'];

export function defaultMemoryFile(env: NodeJS.ProcessEnv = process.env): string {
  return resolveMemoryFile(env);
}

export function defaultMemoryArchiveDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolveMemoryArchiveDir(env);
}

export function effectiveMemoryKind(entry: MemoryEntry): MemoryKind {
  return entry.kind ?? 'guidance';
}

export function effectiveMemoryTier(entry: MemoryEntry): MemoryTier {
  if (entry.tier) return entry.tier;
  return effectiveMemoryKind(entry) === 'negative_constraint' ? 'pinned' : 'working';
}

export function effectiveMemoryStatus(entry: MemoryEntry): MemoryStatus {
  if (entry.status) return entry.status;
  return entry.supersededBy ? 'superseded' : 'active';
}

/**
 * 综合保留分（用于存储预算裁剪与自然遗忘）：
 * - pinned 层永久保底（+1000，不随时间衰减）；
 * - working 层 30 天半衰期，ephemeral 层 7 天半衰期；
 * - 结合命中率、成功/失败反馈与新鲜度确定性打分。
 */
export function memoryRetentionScore(entry: MemoryEntry, nowMs: number = Date.now()): number {
  const tier = effectiveMemoryTier(entry);
  const tierBase = tier === 'pinned' ? 1000 : tier === 'working' ? 100 : 0;
  const success = entry.successHits ?? 0;
  const failure = entry.failureHits ?? 0;
  const total = success + failure;
  const rate = total === 0 ? 0.5 : success / total;
  const quality = rate * 100 + Math.min(20, entry.hitCount) - failure * 5;
  if (tier === 'pinned') {
    return tierBase + quality;
  }
  const refTime = Date.parse(entry.lastHitAt ?? entry.updatedAt);
  const ageDays = Number.isFinite(refTime) ? Math.max(0, (nowMs - refTime) / 86_400_000) : 0;
  const halfLifeDays = tier === 'working' ? 30 : 7;
  const decay = Math.pow(0.5, ageDays / halfLifeDays);
  return tierBase + quality * decay;
}

async function archiveEntries(
  entries: readonly MemoryEntry[],
  reason: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  if (entries.length === 0) return null;
  // 若调用方通过 AAP_MEMORY_FILE 指定了独立测试文件路径且未显式设置 AAP_MEMORY_ARCHIVE_DIR，
  // 归档文件就近放在该文件同级的 archive/ 目录，避免写到宿主 ~/.local/share/aap。
  const archiveDir = env.AAP_MEMORY_ARCHIVE_DIR?.trim()
    ? resolveMemoryArchiveDir(env)
    : env.AAP_MEMORY_FILE?.trim()
      ? join(dirname(resolveMemoryFile(env)), 'archive')
      : resolveMemoryArchiveDir(env);
  await mkdir(archiveDir, { recursive: true });
  const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const file = join(archiveDir, `${stamp}-${reason}-${randomUUID().slice(0, 8)}.json`);
  await writeFile(
    file,
    `${JSON.stringify({ archivedAt: new Date().toISOString(), reason, count: entries.length, entries }, null, 2)}\n`,
    'utf8',
  );
  return file;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s,.;:!?/\\()[\]{}"'`，。；：！？、（）【】_-]+/)
    .map(s => s.trim())
    .filter(s => s.length >= 2);
}

async function readStore(env: NodeJS.ProcessEnv = process.env): Promise<MemoryStoreFile> {
  const file = defaultMemoryFile(env);
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<MemoryStoreFile>;
    const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
    return { schemaVersion: 2, entries };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { schemaVersion: 2, entries: [] };
    }
    throw error;
  }
}

/**
 * 写入存储并强制执行分层预算：
 * 1. 单 scope 活跃条目超过 `MAX_ENTRIES_PER_SCOPE` 时，按保留分淘汰最低分条目并归档；
 * 2. 全局总条目超过 `MAX_MEMORY_ENTRIES` 时，按保留分裁剪并归档；
 * 3. `pinned` 层始终享有最高保底分，不会被普通 `working`/`ephemeral` 挤出。
 */
async function writeStore(
  entries: readonly MemoryEntry[],
  env: NodeJS.ProcessEnv = process.env,
  enforceBudget = true,
): Promise<void> {
  const file = defaultMemoryFile(env);
  await mkdir(dirname(file), { recursive: true });

  let kept = [...entries];
  const evicted: MemoryEntry[] = [];
  if (enforceBudget) {
    const nowMs = Date.now();
    // 单 scope 活跃条目预算裁剪
    const byScope = new Map<string, MemoryEntry[]>();
    for (const e of kept) {
      if (effectiveMemoryStatus(e) !== 'active') continue;
      const key = e.scope.toLowerCase();
      const list = byScope.get(key) ?? [];
      list.push(e);
      byScope.set(key, list);
    }
    const dropIds = new Set<string>();
    for (const list of byScope.values()) {
      if (list.length <= MAX_ENTRIES_PER_SCOPE) continue;
      const ranked = [...list].sort(
        (a, b) => memoryRetentionScore(b, nowMs) - memoryRetentionScore(a, nowMs)
          || b.updatedAt.localeCompare(a.updatedAt),
      );
      for (const item of ranked.slice(MAX_ENTRIES_PER_SCOPE)) {
        dropIds.add(item.id);
      }
    }
    if (dropIds.size > 0) {
      const nextKept: MemoryEntry[] = [];
      for (const e of kept) {
        if (dropIds.has(e.id)) evicted.push({ ...e, status: 'archived' });
        else nextKept.push(e);
      }
      kept = nextKept;
    }
    // 全局容量预算裁剪
    if (kept.length > MAX_MEMORY_ENTRIES) {
      const ranked = [...kept].sort(
        (a, b) => memoryRetentionScore(b, nowMs) - memoryRetentionScore(a, nowMs)
          || b.updatedAt.localeCompare(a.updatedAt),
      );
      const globalDrop = new Set(ranked.slice(MAX_MEMORY_ENTRIES).map(e => e.id));
      const nextKept: MemoryEntry[] = [];
      for (const e of kept) {
        if (globalDrop.has(e.id)) evicted.push({ ...e, status: 'archived' });
        else nextKept.push(e);
      }
      kept = nextKept;
    }
    if (evicted.length > 0) {
      await archiveEntries(evicted, 'budget-evict', env).catch(() => null);
    }
  }

  const payload: MemoryStoreFile = { schemaVersion: 2, entries: kept.slice(0, MAX_MEMORY_ENTRIES) };
  await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

export async function listMemories(
  options: {
    readonly scope?: string;
    readonly tag?: string;
    readonly kind?: MemoryKind;
    readonly tier?: MemoryTier;
    readonly includeSuperseded?: boolean;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<readonly MemoryEntry[]> {
  const store = await readStore(options.env);
  let entries = [...store.entries];
  if (!options.includeSuperseded) {
    entries = entries.filter(e => effectiveMemoryStatus(e) === 'active');
  }
  if (options.scope) {
    const target = options.scope.trim().toLowerCase();
    entries = entries.filter(e => e.scope.toLowerCase() === target);
  }
  if (options.tag) {
    const targetTag = options.tag.trim().toLowerCase();
    entries = entries.filter(e => e.tags.some(t => t.toLowerCase() === targetTag));
  }
  if (options.kind) {
    entries = entries.filter(e => effectiveMemoryKind(e) === options.kind);
  }
  if (options.tier) {
    entries = entries.filter(e => effectiveMemoryTier(e) === options.tier);
  }
  return entries.sort((a, b) => b.hitCount - a.hitCount || b.updatedAt.localeCompare(a.updatedAt));
}

export async function getMemory(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MemoryEntry | null> {
  const trimmed = id.trim();
  const store = await readStore(env);
  return store.entries.find(e => e.id === trimmed) ?? null;
}

export interface UpsertMemoryInput {
  readonly pattern: string;
  readonly guidance: string;
  readonly scope?: string;
  readonly tags?: readonly string[];
  readonly kind?: MemoryKind;
  readonly tier?: MemoryTier;
  readonly lineage?: MemoryLineage;
  readonly supersedesId?: string;
}

export async function addMemory(
  input: UpsertMemoryInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MemoryEntry> {
  return (await upsertMemory(input, env)).entry;
}

/**
 * 与 `addMemory` 同一条写入路径，但额外回报是新建还是覆盖。
 * `aap memory learn` 需要如实告诉调用方「沉淀了新经验」还是「按 scope+pattern 合并了已有经验」。
 */
export async function upsertMemory(
  input: UpsertMemoryInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly entry: MemoryEntry; readonly created: boolean }> {
  const pattern = input.pattern.trim();
  const guidance = input.guidance.trim();
  if (!pattern || !guidance) {
    throw new Error('经验条目必须同时提供非空的 pattern 与 guidance。');
  }
  const scope = input.scope?.trim() || 'global';
  const tags = [...new Set((input.tags ?? []).map(t => t.trim().toLowerCase()).filter(Boolean))];
  const kind: MemoryKind = input.kind ?? 'guidance';
  const tier: MemoryTier = input.tier ?? (kind === 'negative_constraint' ? 'pinned' : 'working');
  const now = new Date().toISOString();
  const store = await readStore(env);
  const existingIdx = store.entries.findIndex(
    e => effectiveMemoryStatus(e) === 'active'
      && e.scope.toLowerCase() === scope.toLowerCase()
      && e.pattern.toLowerCase() === pattern.toLowerCase(),
  );
  const next = [...store.entries];
  let saved: MemoryEntry;
  let created: boolean;
  if (existingIdx >= 0) {
    const prev = next[existingIdx]!;
    saved = {
      ...prev,
      guidance,
      tags: tags.length > 0 ? tags : prev.tags,
      kind: input.kind ?? prev.kind ?? kind,
      tier: input.tier ?? prev.tier ?? tier,
      status: 'active',
      ...(input.lineage ? { lineage: { ...(prev.lineage ?? {}), ...input.lineage } } : {}),
      updatedAt: now,
    };
    next[existingIdx] = saved;
    created = false;
  } else {
    saved = {
      id: `mem_${randomUUID().replaceAll('-', '').slice(0, 12)}`,
      scope,
      pattern,
      guidance,
      tags,
      kind,
      tier,
      status: 'active',
      ...(input.lineage ? { lineage: input.lineage } : {}),
      hitCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    next.unshift(saved);
    created = true;
  }
  if (input.supersedesId) {
    const supId = input.supersedesId.trim();
    for (let i = 0; i < next.length; i += 1) {
      const item = next[i]!;
      if (item.id === supId && item.id !== saved.id) {
        next[i] = { ...item, status: 'superseded', supersededBy: saved.id, updatedAt: now };
      }
    }
  }
  await writeStore(next, env);
  return { entry: saved, created };
}

export interface UpdateMemoryPatch {
  readonly pattern?: string;
  readonly guidance?: string;
  readonly scope?: string;
  readonly tags?: readonly string[];
  readonly kind?: MemoryKind;
  readonly tier?: MemoryTier;
  readonly lineage?: MemoryLineage;
}

export async function updateMemory(
  id: string,
  patch: UpdateMemoryPatch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MemoryEntry | null> {
  const trimmed = id.trim();
  const store = await readStore(env);
  const idx = store.entries.findIndex(e => e.id === trimmed);
  if (idx < 0) return null;
  const prev = store.entries[idx]!;
  const pattern = patch.pattern !== undefined ? patch.pattern.trim() : prev.pattern;
  const guidance = patch.guidance !== undefined ? patch.guidance.trim() : prev.guidance;
  if (!pattern || !guidance) {
    throw new Error('更新后的 pattern 与 guidance 均不能为空。');
  }
  const tags = patch.tags !== undefined
    ? [...new Set(patch.tags.map(t => t.trim().toLowerCase()).filter(Boolean))]
    : prev.tags;
  const updated: MemoryEntry = {
    ...prev,
    pattern,
    guidance,
    scope: patch.scope !== undefined ? (patch.scope.trim() || prev.scope) : prev.scope,
    tags,
    ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
    ...(patch.tier !== undefined ? { tier: patch.tier } : {}),
    ...(patch.lineage !== undefined ? { lineage: { ...(prev.lineage ?? {}), ...patch.lineage } } : {}),
    updatedAt: new Date().toISOString(),
  };
  const next = [...store.entries];
  next[idx] = updated;
  await writeStore(next, env);
  return updated;
}

export async function supersedeMemory(
  id: string,
  supersededBy = 'manual',
  env: NodeJS.ProcessEnv = process.env,
): Promise<MemoryEntry | null> {
  const trimmed = id.trim();
  const marker = supersededBy.trim() || 'manual';
  const store = await readStore(env);
  const idx = store.entries.findIndex(e => e.id === trimmed);
  if (idx < 0) return null;
  const prev = store.entries[idx]!;
  const updated: MemoryEntry = {
    ...prev,
    status: 'superseded',
    supersededBy: prev.supersededBy ?? marker,
    updatedAt: new Date().toISOString(),
  };
  const next = [...store.entries];
  next[idx] = updated;
  await writeStore(next, env, false);
  return updated;
}

export async function removeMemory(id: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const trimmed = id.trim();
  const store = await readStore(env);
  const target = store.entries.find(e => e.id === trimmed);
  if (!target) return false;
  const next = store.entries.filter(e => e.id !== trimmed);
  await archiveEntries([{ ...target, status: 'archived' }], 'remove', env).catch(() => null);
  await writeStore(next, env, false);
  return true;
}

// ---------------------------------------------------------------------------
// 记忆库噪声淘汰（`aap memory prune`）
// ---------------------------------------------------------------------------

/** 默认淘汰阈值：反复失败且从未成功过的条目视为噪声。 */
const DEFAULT_PRUNE_FAILURE_HITS = 2;

export interface PruneMemoriesOptions {
  /** 保留容量上限；与写入硬上限 `MAX_MEMORY_ENTRIES` 取较小值，不传则只做噪声淘汰。 */
  readonly maxEntries?: number;
  /** 只预览不落盘。 */
  readonly dryRun?: boolean;
  /** 噪声判据的失败次数阈值（默认 2），必须与 `successHits === 0` 同时成立。 */
  readonly failureHitsThreshold?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface PruneMemoriesResult {
  readonly file: string;
  readonly dryRun: boolean;
  readonly maxEntries: number;
  readonly failureHitsThreshold: number;
  readonly removedCount: number;
  readonly removedIds: readonly string[];
  /** 被淘汰条目的完整快照，便于 dry-run 时人工复核。 */
  readonly removedEntries: readonly MemoryEntry[];
  /** 淘汰后保留的条目数。 */
  readonly remaining: number;
}

/**
 * 记忆库质量分：成功率高、命中多、失败少者得分高；无任何正负反馈的条目按中性 0.5 计。
 * 只用确定性字段，保证同一库快照多次计算排序一致。
 */
function memoryQualityScore(entry: MemoryEntry): number {
  const success = entry.successHits ?? 0;
  const failure = entry.failureHits ?? 0;
  const total = success + failure;
  const rate = total === 0 ? 0.5 : success / total;
  return rate * 100 + Math.min(20, entry.hitCount) - failure * 5;
}

/**
 * 淘汰记忆库噪声：
 * - 高失败低胜率：`failureHits >= 阈值` 且 `successHits === 0` 的条目直接淘汰；
 * - 超过容量上限：其余条目按质量分升序、同分按 `updatedAt` 升序（更旧先淘汰）裁到上限。
 *
 * `dryRun` 只计算不落盘；返回的 `removedIds` / `remaining` 与真实执行完全一致。
 */
export async function pruneMemories(
  options: PruneMemoriesOptions = {},
  env: NodeJS.ProcessEnv = options.env ?? process.env,
): Promise<PruneMemoriesResult> {
  const failureHitsThreshold = options.failureHitsThreshold ?? DEFAULT_PRUNE_FAILURE_HITS;
  if (!Number.isSafeInteger(failureHitsThreshold) || failureHitsThreshold < 1) {
    throw new Error(`淘汰阈值需要正整数，收到：${String(options.failureHitsThreshold)}`);
  }
  const maxEntries = options.maxEntries === undefined
    ? MAX_MEMORY_ENTRIES
    : Math.min(MAX_MEMORY_ENTRIES, options.maxEntries);
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new Error(`容量上限需要正整数，收到：${String(options.maxEntries)}`);
  }
  const dryRun = options.dryRun ?? false;

  const store = await readStore(env);
  let kept: MemoryEntry[] = [];
  const removed: MemoryEntry[] = [];
  const nowMs = Date.now();

  // 1. 噪声与失效淘汰（pinned 层免疫噪声自动淘汰；已失效 superseded 条目直接归档清理）
  for (const entry of store.entries) {
    const status = effectiveMemoryStatus(entry);
    const tier = effectiveMemoryTier(entry);
    const noise = tier !== 'pinned'
      && (entry.failureHits ?? 0) >= failureHitsThreshold
      && (entry.successHits ?? 0) === 0;
    if (status !== 'active' || noise) removed.push(entry);
    else kept.push(entry);
  }

  // 2. 容量淘汰：按分层保留分（pinned > working > ephemeral，叠加时间衰减与质量分）排序
  if (kept.length > maxEntries) {
    const ranked = [...kept].sort(
      (a, b) => memoryRetentionScore(b, nowMs) - memoryRetentionScore(a, nowMs)
        || memoryQualityScore(b) - memoryQualityScore(a)
        || b.updatedAt.localeCompare(a.updatedAt),
    );
    const drop = new Set(ranked.slice(maxEntries).map(e => e.id));
    const survivors: MemoryEntry[] = [];
    for (const entry of kept) {
      if (drop.has(entry.id)) removed.push(entry);
      else survivors.push(entry);
    }
    kept = survivors;
  }

  if (!dryRun && removed.length > 0) {
    await archiveEntries(removed.map(e => ({ ...e, status: 'archived' as const })), 'prune', env).catch(() => null);
    await writeStore(kept, env, false);
  }

  return {
    file: defaultMemoryFile(env),
    dryRun,
    maxEntries,
    failureHitsThreshold,
    removedCount: removed.length,
    removedIds: removed.map(e => e.id),
    removedEntries: removed,
    remaining: kept.length,
  };
}

export async function matchRelevantMemories(
  query: string,
  options: {
    readonly scope?: string;
    readonly limit?: number;
    readonly maxChars?: number;
    readonly minScore?: number;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<readonly (MemoryEntry & { readonly score: number })[]> {
  const store = await readStore(options.env);
  if (store.entries.length === 0) return [];
  const queryLower = query.trim().toLowerCase();
  const tokens = new Set(tokenize(queryLower));
  const targetScope = options.scope?.trim().toLowerCase();
  const limit = options.limit ?? 3;
  const maxChars = options.maxChars ?? DEFAULT_INJECTION_CHAR_BUDGET;
  const minScore = options.minScore ?? 10;

  const scored: Array<MemoryEntry & { score: number }> = [];
  for (const entry of store.entries) {
    if (effectiveMemoryStatus(entry) !== 'active') continue;
    const entryScope = entry.scope.toLowerCase();
    if (targetScope && entryScope !== 'global' && entryScope !== targetScope) continue;

    let score = 0;
    const hay = `${entry.pattern} ${entry.guidance} ${entry.tags.join(' ')}`.toLowerCase();
    for (const token of tokens) {
      if (hay.includes(token)) score += 10;
    }
    for (const tag of entry.tags) {
      if (queryLower.includes(tag.toLowerCase())) score += 15;
    }
    if (score === 0) continue;
    if (targetScope && entryScope === targetScope) score += 8;
    if (effectiveMemoryTier(entry) === 'pinned') score += 12;
    if (effectiveMemoryKind(entry) === 'negative_constraint') score += 6;
    score += Math.min(10, entry.hitCount);
    const successHits = entry.successHits ?? 0;
    const failureHits = entry.failureHits ?? 0;
    if (successHits + failureHits > 0) {
      const rate = successHits / (successHits + failureHits);
      score += Math.round((rate - 0.5) * 16); // 成功率高最多 +8，反复失败最多 -8
    }
    if (score < minScore) continue;
    scored.push({ ...entry, score });
  }

  scored.sort((a, b) => b.score - a.score || (b.successHits ?? 0) - (a.successHits ?? 0) || b.hitCount - a.hitCount);
  const selected: Array<MemoryEntry & { score: number }> = [];
  let usedChars = 0;
  for (const item of scored) {
    if (selected.length >= limit) break;
    const cost = item.pattern.length + item.guidance.length + 32;
    // 预算裁剪：至少保证最高分第 1 条可注入，后续条目严格受字符预算约束
    if (selected.length > 0 && maxChars > 0 && usedChars + cost > maxChars) continue;
    selected.push(item);
    usedChars += cost;
  }
  return selected;
}

export async function recordMemoryHits(ids: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (ids.length === 0) return;
  const idSet = new Set(ids);
  const store = await readStore(env);
  const now = new Date().toISOString();
  let changed = false;
  const next = store.entries.map(e => {
    if (!idSet.has(e.id)) return e;
    changed = true;
    return { ...e, hitCount: e.hitCount + 1, lastHitAt: now, updatedAt: now };
  });
  if (changed) await writeStore(next, env, false);
}

/**
 * 任务收口后对本次注入的记忆条目回写正/负反馈权重，实现「越用越好用」的自适应排序。
 */
export async function recordMemoryOutcome(
  ids: readonly string[],
  succeeded: boolean,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (ids.length === 0) return;
  const idSet = new Set(ids);
  const store = await readStore(env);
  const now = new Date().toISOString();
  let changed = false;
  const next = store.entries.map(e => {
    if (!idSet.has(e.id)) return e;
    changed = true;
    return {
      ...e,
      successHits: (e.successHits ?? 0) + (succeeded ? 1 : 0),
      failureHits: (e.failureHits ?? 0) + (succeeded ? 0 : 1),
      updatedAt: now,
    };
  });
  if (changed) await writeStore(next, env, false);
}

export interface MemoryStats {
  readonly file: string;
  readonly total: number;
  readonly active: number;
  readonly superseded: number;
  readonly totalHits: number;
  readonly totalSuccessHits: number;
  readonly totalFailureHits: number;
  readonly byScope: Readonly<Record<string, number>>;
  readonly byTier: Readonly<Record<MemoryTier, number>>;
  readonly byKind: Readonly<Record<MemoryKind, number>>;
  readonly budget: {
    readonly maxEntries: number;
    readonly maxEntriesPerScope: number;
    readonly defaultInjectionCharBudget: number;
    readonly utilizationRatio: number;
  };
}

export async function getMemoryStats(env: NodeJS.ProcessEnv = process.env): Promise<MemoryStats> {
  const store = await readStore(env);
  const byScope: Record<string, number> = {};
  const byTier: Record<MemoryTier, number> = { pinned: 0, working: 0, ephemeral: 0 };
  const byKind: Record<MemoryKind, number> = { guidance: 0, fact: 0, decision: 0, negative_constraint: 0 };
  let active = 0;
  let superseded = 0;
  let totalHits = 0;
  let totalSuccessHits = 0;
  let totalFailureHits = 0;
  for (const e of store.entries) {
    byScope[e.scope] = (byScope[e.scope] ?? 0) + 1;
    byTier[effectiveMemoryTier(e)] += 1;
    byKind[effectiveMemoryKind(e)] += 1;
    if (effectiveMemoryStatus(e) === 'active') active += 1;
    else superseded += 1;
    totalHits += e.hitCount;
    totalSuccessHits += e.successHits ?? 0;
    totalFailureHits += e.failureHits ?? 0;
  }
  return {
    file: defaultMemoryFile(env),
    total: store.entries.length,
    active,
    superseded,
    totalHits,
    totalSuccessHits,
    totalFailureHits,
    byScope,
    byTier,
    byKind,
    budget: {
      maxEntries: MAX_MEMORY_ENTRIES,
      maxEntriesPerScope: MAX_ENTRIES_PER_SCOPE,
      defaultInjectionCharBudget: DEFAULT_INJECTION_CHAR_BUDGET,
      utilizationRatio: Number((store.entries.length / MAX_MEMORY_ENTRIES).toFixed(3)),
    },
  };
}

// ---------------------------------------------------------------------------
// 记忆库语义归并压缩（`aap memory compact`）
// ---------------------------------------------------------------------------

/** 默认归并阈值：同 scope、同状态维度下 Jaccard 相似度 >= 0.65 视为同簇。 */
export const DEFAULT_COMPACT_THRESHOLD = 0.65;
/** `compactMemories` 接受的阈值下界。 */
export const MIN_COMPACT_THRESHOLD = 0.5;
/** `compactMemories` 接受的阈值上界。 */
export const MAX_COMPACT_THRESHOLD = 0.95;

export interface CompactMemoriesOptions {
  /** 只压缩该作用域；缺省按 scope 分桶后逐桶压缩。 */
  readonly scope?: string;
  /** Jaccard 相似度阈值，取值 0.5..0.95，缺省 0.65。 */
  readonly threshold?: number;
  /** 只预览不落盘。 */
  readonly dryRun?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

/** 一个被归并的簇：代表条目、被吸收条目与簇内最低相似度。 */
export interface CompactedMemoryGroup {
  readonly keptId: string;
  readonly mergedIds: readonly string[];
  /**
   * 簇内被吸收条目与代表条目的**最低** Jaccard 相似度（保留 3 位小数）。
   * 取最小值是为了让回执的断言直接成立：组内每一项合并都达到阈值。
   */
  readonly similarity: number;
}

export interface CompactMemoriesResult {
  readonly file: string;
  readonly dryRun: boolean;
  readonly threshold: number;
  readonly scope?: string;
  readonly mergedGroups: number;
  readonly removedCount: number;
  readonly remaining: number;
  readonly groups: readonly CompactedMemoryGroup[];
}

/**
 * CJK 与其它无空格文字区段。用码点区间判断而不是正则字符类：中文长句没有空格时，
 * 仍需按二元组切出词元，否则整句会退化成 0 个 token，相似度恒为 0。
 */
function isCjkCodePoint(code: number): boolean {
  return (code >= 0x3400 && code <= 0x4dbf) // CJK 扩展 A
    || (code >= 0x4e00 && code <= 0x9fff) // CJK 基本区
    || (code >= 0xf900 && code <= 0xfaff) // CJK 兼容区
    || (code >= 0x3040 && code <= 0x30ff) // 平假名 / 片假名
    || (code >= 0xac00 && code <= 0xd7af); // 谚文音节
}

/** 拉丁/数字词元；长度 1 的字符区分度太低，直接丢弃。 */
const WORD_RUN = /[a-z0-9]+/g;

/**
 * 把文本切成连续的中文/假名/谚文区段，供二元组切分。
 * 逐码点扫描（而非正则字符类）是为了让区间在本文件里可读、可扩展。
 */
function splitCjkRuns(text: string): string[] {
  const runs: string[] = [];
  let current = '';
  for (const ch of text) {
    if (isCjkCodePoint(ch.codePointAt(0) ?? 0)) {
      current += ch;
    } else if (current !== '') {
      runs.push(current);
      current = '';
    }
  }
  if (current !== '') runs.push(current);
  return runs;
}

/**
 * 相似度词元集合：英文按词、中文按二元组（bigram）。
 *
 * 只用 pattern + tags（含状态前缀与工作流标签），不读 guidance —— guidance 常是大段
 * 自由文本，会把不同场景的条目拉到一起，反而更容易误合并。
 */
function similarityTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const match of lower.matchAll(WORD_RUN)) {
    if (match[0].length >= 2) tokens.add(match[0]);
  }
  for (const run of splitCjkRuns(lower)) {
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    for (let i = 0; i + 1 < run.length; i += 1) tokens.add(run.slice(i, i + 2));
  }
  return tokens;
}

function entryTokens(entry: MemoryEntry): Set<string> {
  return similarityTokens(`${entry.pattern}\n${entry.tags.join('\n')}`);
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * 状态维度：`learn` 写入的 pattern 以 `[成功]` / `[失败]` 开头，手工条目视为通用。
 * 三种维度互不跨状态合并 —— 成功配方与失败教训的信息价值相反，合并会互相污染。
 */
function statusDimension(pattern: string): string {
  const match = /^\s*(?:\[|【)\s*(成功|失败)\s*(?:\]|】)/.exec(pattern);
  return match ? match[1]! : 'general';
}

/** 代表条目优先序：成功次数高 > 命中多 > 更新晚 > ID 稳定。 */
function compareRepresentative(a: MemoryEntry, b: MemoryEntry): number {
  return (b.successHits ?? 0) - (a.successHits ?? 0)
    || b.hitCount - a.hitCount
    || b.updatedAt.localeCompare(a.updatedAt)
    || a.id.localeCompare(b.id);
}

/** 归并一个簇：保留代表条目的正文，累加计数并去重合并标签。 */
function mergeCluster(entries: readonly MemoryEntry[]): MemoryEntry {
  const rep = entries[0]!;
  const tags: string[] = [];
  const seen = new Set<string>();
  let hitCount = 0;
  let successHits = 0;
  let failureHits = 0;
  let updatedAt = rep.updatedAt;
  for (const entry of entries) {
    hitCount += entry.hitCount;
    successHits += entry.successHits ?? 0;
    failureHits += entry.failureHits ?? 0;
    if (entry.updatedAt > updatedAt) updatedAt = entry.updatedAt;
    for (const tag of entry.tags) {
      const trimmed = tag.trim();
      const key = trimmed.toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      tags.push(trimmed);
    }
  }
  return { ...rep, tags, hitCount, successHits, failureHits, updatedAt };
}

function roundSimilarity(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * 语义归并压缩：把同 scope、同状态维度、表达同一件事的重复经验合并成一条。
 *
 * 判据与取舍：
 * - 只在 `scope` + 状态维度（成功 / 失败 / 通用）相同的桶内比较，绝不跨桶；
 * - 相似度 = pattern+tags 词元集合的 Jaccard；中文按二元组切分，英文按词；
 * - 贪心聚类：桶内条目先按代表优先序排序，再逐条与已有簇的**代表条目**比对，
 *   命中最相似的一簇（同分取先建立的簇）。因此代表一定是最优条目、聚类顺序确定，
 *   同一库快照多次执行结果一致。
 * - 簇内累加 `hitCount` / `successHits` / `failureHits`，标签按小写键去重合并，
 *   `guidance` / `pattern` 保留代表条目的，`updatedAt` 取簇内最新；
 * - `dryRun` 只返回结果不落盘，回执与真实执行完全一致。
 *
 * 这样长期自学习写入的近似经验会持续收敛，而不是把 200 条容量挤满。
 */
export async function compactMemories(
  options: CompactMemoriesOptions = {},
  env: NodeJS.ProcessEnv = options.env ?? process.env,
): Promise<CompactMemoriesResult> {
  const threshold = options.threshold ?? DEFAULT_COMPACT_THRESHOLD;
  if (typeof threshold !== 'number' || !Number.isFinite(threshold)
    || threshold < MIN_COMPACT_THRESHOLD || threshold > MAX_COMPACT_THRESHOLD) {
    throw new Error(
      `相似度阈值需要 0.5..0.95 之间的数值，收到：${String(options.threshold)}`,
    );
  }
  const dryRun = options.dryRun ?? false;
  const scopeArg = options.scope?.trim() ?? '';
  const scopeFilter = scopeArg ? scopeArg.toLowerCase() : undefined;

  const store = await readStore(env);
  const buckets = new Map<string, MemoryEntry[]>();
  for (const entry of store.entries) {
    if (scopeFilter && entry.scope.toLowerCase() !== scopeFilter) continue;
    const key = `${entry.scope.toLowerCase()}::${statusDimension(entry.pattern)}`;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(entry);
    else buckets.set(key, [entry]);
  }

  const replacements = new Map<string, MemoryEntry>();
  const removedIds = new Set<string>();
  const groups: CompactedMemoryGroup[] = [];

  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue;
    const members = [...bucket].sort(compareRepresentative);
    const clusters: Array<{
      readonly rep: MemoryEntry;
      readonly tokens: ReadonlySet<string>;
      readonly entries: MemoryEntry[];
      readonly mergedIds: string[];
      minSimilarity: number;
    }> = [];
    for (const entry of members) {
      const tokens = entryTokens(entry);
      let bestIdx = -1;
      let bestSimilarity = 0;
      for (let i = 0; i < clusters.length; i += 1) {
        const similarity = jaccard(tokens, clusters[i]!.tokens);
        if (similarity >= threshold && similarity > bestSimilarity) {
          bestIdx = i;
          bestSimilarity = similarity;
        }
      }
      if (bestIdx >= 0) {
        const cluster = clusters[bestIdx]!;
        cluster.entries.push(entry);
        cluster.mergedIds.push(entry.id);
        cluster.minSimilarity = Math.min(cluster.minSimilarity, bestSimilarity);
      } else {
        clusters.push({
          rep: entry,
          tokens,
          entries: [entry],
          mergedIds: [],
          minSimilarity: 1,
        });
      }
    }
    for (const cluster of clusters) {
      if (cluster.mergedIds.length === 0) continue;
      replacements.set(cluster.rep.id, mergeCluster(cluster.entries));
      for (const mergedId of cluster.mergedIds) removedIds.add(mergedId);
      groups.push({
        keptId: cluster.rep.id,
        mergedIds: [...cluster.mergedIds],
        similarity: roundSimilarity(cluster.minSimilarity),
      });
    }
  }

  const next: MemoryEntry[] = [];
  for (const entry of store.entries) {
    if (removedIds.has(entry.id)) continue;
    next.push(replacements.get(entry.id) ?? entry);
  }

  if (!dryRun && removedIds.size > 0) {
    await writeStore(next, env);
  }

  return {
    file: defaultMemoryFile(env),
    dryRun,
    threshold,
    ...(scopeArg ? { scope: scopeArg } : {}),
    mergedGroups: groups.length,
    removedCount: removedIds.size,
    // 与写盘一致：writeStore 会按 MAX_MEMORY_ENTRIES 截断，回执不夸大实际留存条数
    remaining: Math.min(next.length, MAX_MEMORY_ENTRIES),
    groups,
  };
}

// ---------------------------------------------------------------------------
// 从任务回执提炼结构化经验（`aap memory learn --from-task` / `aap run --learn`）
// ---------------------------------------------------------------------------

/** 提炼所接受的终态范围：成功收口（待验收/已交付）与失败收口。 */
const LEARN_TASK_STATUSES = new Set(['review', 'delivered', 'rejected', 'failed']);

export interface LearnedMemoryInput {
  readonly pattern: string;
  readonly guidance: string;
  readonly scope: string;
  readonly tags: readonly string[];
  /** 提炼来源任务；仅用于回执与去重，绝不落盘到经验正文。 */
  readonly sourceTaskId: string;
  readonly sourceStatus: string;
  readonly workflow: string;
}

/** 提炼时可选传入的步骤快照，用于把失败根因写进经验。 */
export interface DistillStep {
  readonly key: string;
  readonly status: string;
  readonly error?: string | null;
}

/** 提炼所需的最小任务投影（源自 SDK `TaskDetail['task']`）。 */
export interface DistillTask {
  readonly id: string;
  readonly title: string;
  readonly workflow: string;
  readonly status: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly goal?: { readonly objective?: string; readonly acceptance?: readonly string[] } | null;
}

/**
 * 把任务快照提炼成一条可复用经验。
 *
 * 设计约束：
 * - 一律不写入任务 UUID、绝对盘符路径或具体源码文件路径（与 harness 的通用 Memory
 *   去实体化判据同型）；工作流 ID 与仓库名是稳定标识，保留。
 * - 成功（review / delivered）：经验 =「可复用交付配方」，记录目标、工作流与交付摘要；
 *   失败（failed / rejected）：经验 =「失败根因与复发规避」，优先取失败步骤的真实错误。
 * - `pattern` 只用目标与工作流生成，保证同一目标重复提炼时去重键稳定（同 scope+pattern 覆盖）。
 */
export function distillMemoryFromTask(
  task: DistillTask,
  steps: readonly DistillStep[] = [],
): LearnedMemoryInput {
  if (!LEARN_TASK_STATUSES.has(task.status)) {
    throw new Error(
      `任务 ${task.id} 当前状态为 ${task.status}，尚未收口。仅支持从 review / delivered / rejected / failed 任务提炼经验。`,
    );
  }
  const input = task.input ?? {};
  const objective = (task.goal?.objective ?? '').trim()
    || (typeof input.originalRequest === 'string' ? input.originalRequest.trim() : '')
    || task.title.trim()
    || '（目标未记录）';
  const acceptance = (task.goal?.acceptance ?? []).map(item => item.trim()).filter(Boolean);
  const paths = Array.isArray(input.allowedPaths)
    ? input.allowedPaths.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    : [];
  const repoRaw = typeof input.repository === 'string' ? input.repository.trim() : '';
  const repoName = repoRaw ? basename(repoRaw.replace(/[\\/]+$/, '')) : '';

  const scope = repoName || 'global';
  const tags = [
    'from-task',
    task.status,
    task.workflow,
    ...(repoName ? [repoName] : []),
  ];
  const digest = objective.length > 120 ? `${objective.slice(0, 117)}...` : objective;
  const successful = task.status === 'review' || task.status === 'delivered';
  // 带状态维度与精炼目标摘要，既保证去重键稳定，又避免同目标的失败教训覆盖既有成功配方
  const pattern = `[${successful ? '成功' : '失败'}] ${digest}（工作流：${task.workflow}）`;
  const lines: string[] = [];

  if (successful) {
    lines.push(`目标：${digest}`);
    lines.push(`工作流：${task.workflow}（${task.status === 'delivered' ? '已交付' : '待验收'}）`);
    if (paths.length > 0) lines.push(`改动范围：${paths.slice(0, 6).join(', ')}${paths.length > 6 ? ' 等' : ''}`);
    if (acceptance.length > 0) lines.push(`验收标准：${acceptance.slice(0, 4).join('；')}`);
    lines.push('复用建议：同类目标优先复用该工作流与改动范围，可直接派发，或经 aap preset capture 固化为预设。');
  } else {
    lines.push(`失败目标：${digest}`);
    lines.push(`工作流：${task.workflow}（${task.status === 'rejected' ? '被拒绝' : '失败'}）`);
    if (paths.length > 0) lines.push(`改动范围：${paths.slice(0, 6).join(', ')}${paths.length > 6 ? ' 等' : ''}`);
    const rootCauses = steps
      .filter(step => step.status === 'failed' && step.error && step.error.trim())
      .map(step => `${step.key}：${collapse(step.error!) }`);
    if (rootCauses.length > 0) {
      lines.push(`失败根因：${rootCauses.slice(0, 3).join('；')}`);
    } else {
      lines.push('失败根因：任务未记录失败步骤错误，需回看任务快照与 Trace 定位。');
    }
    lines.push('复发规避：同类目标派发前先对照上述根因，必要时拆分目标、缩小改动范围或补充验收标准。');
  }

  return {
    pattern,
    guidance: lines.join('\n'),
    scope,
    tags,
    sourceTaskId: task.id,
    sourceStatus: task.status,
    workflow: task.workflow,
  };
}

/** 步骤错误常带换行/长堆栈，压成单行并截断，避免经验正文难以检索。 */
function collapse(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat;
}

/**
 * 单轮「从任务提炼经验并落库」结果。
 * `created=false` 表示按 scope+pattern 命中了既有条目并合并覆盖（去重语义，不是失败）。
 */
export interface LearnedMemoryResult {
  readonly entry: MemoryEntry;
  readonly created: boolean;
  readonly sourceTaskId: string;
  readonly sourceStatus: string;
  readonly workflow: string;
  readonly scope: string;
  readonly pattern: string;
}

/** 提炼并写入本机记忆库；`--learn` 与 `aap memory learn` 共用这一条路径。 */
export async function learnMemoryFromTask(
  task: DistillTask,
  steps: readonly DistillStep[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<LearnedMemoryResult> {
  const distilled = distillMemoryFromTask(task, steps);
  const { entry, created } = await upsertMemory(
    { pattern: distilled.pattern, guidance: distilled.guidance, scope: distilled.scope, tags: distilled.tags },
    env,
  );
  return {
    entry,
    created,
    sourceTaskId: distilled.sourceTaskId,
    sourceStatus: distilled.sourceStatus,
    workflow: distilled.workflow,
    scope: distilled.scope,
    pattern: distilled.pattern,
  };
}
