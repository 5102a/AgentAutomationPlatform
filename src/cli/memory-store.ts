import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export interface MemoryEntry {
  readonly id: string;
  readonly scope: string;
  readonly pattern: string;
  readonly guidance: string;
  readonly tags: readonly string[];
  readonly hitCount: number;
  readonly successHits?: number;
  readonly failureHits?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface MemoryStoreFile {
  readonly schemaVersion: 1;
  readonly entries: readonly MemoryEntry[];
}

/** 记忆库硬上限：写入时按此截断，`aap memory prune --max-entries` 也不接受超过该值的容量。 */
export const MAX_MEMORY_ENTRIES = 200;

export function defaultMemoryFile(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_MEMORY_FILE?.trim();
  if (override) return resolve(override);
  return join(homedir(), '.local', 'share', 'aap', 'memory', 'entries.json');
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
    return { schemaVersion: 1, entries };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { schemaVersion: 1, entries: [] };
    }
    throw error;
  }
}

async function writeStore(entries: readonly MemoryEntry[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const file = defaultMemoryFile(env);
  await mkdir(dirname(file), { recursive: true });
  const payload: MemoryStoreFile = { schemaVersion: 1, entries: entries.slice(0, MAX_MEMORY_ENTRIES) };
  await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

export async function listMemories(
  options: { readonly scope?: string; readonly tag?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<readonly MemoryEntry[]> {
  const store = await readStore(options.env);
  let entries = [...store.entries];
  if (options.scope) {
    const target = options.scope.trim().toLowerCase();
    entries = entries.filter(e => e.scope.toLowerCase() === target);
  }
  if (options.tag) {
    const targetTag = options.tag.trim().toLowerCase();
    entries = entries.filter(e => e.tags.some(t => t.toLowerCase() === targetTag));
  }
  return entries.sort((a, b) => b.hitCount - a.hitCount || b.updatedAt.localeCompare(a.updatedAt));
}

export async function addMemory(
  input: {
    readonly pattern: string;
    readonly guidance: string;
    readonly scope?: string;
    readonly tags?: readonly string[];
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<MemoryEntry> {
  return (await upsertMemory(input, env)).entry;
}

/**
 * 与 `addMemory` 同一条写入路径，但额外回报是新建还是覆盖。
 * `aap memory learn` 需要如实告诉调用方「沉淀了新经验」还是「按 scope+pattern 合并了已有经验」。
 */
export async function upsertMemory(
  input: {
    readonly pattern: string;
    readonly guidance: string;
    readonly scope?: string;
    readonly tags?: readonly string[];
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly entry: MemoryEntry; readonly created: boolean }> {
  const pattern = input.pattern.trim();
  const guidance = input.guidance.trim();
  if (!pattern || !guidance) {
    throw new Error('经验条目必须同时提供非空的 pattern 与 guidance。');
  }
  const scope = input.scope?.trim() || 'global';
  const tags = [...new Set((input.tags ?? []).map(t => t.trim().toLowerCase()).filter(Boolean))];
  const now = new Date().toISOString();
  const store = await readStore(env);
  const existingIdx = store.entries.findIndex(
    e => e.scope.toLowerCase() === scope.toLowerCase() && e.pattern.toLowerCase() === pattern.toLowerCase(),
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
      hitCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    next.unshift(saved);
    created = true;
  }
  await writeStore(next, env);
  return { entry: saved, created };
}

export async function removeMemory(id: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const trimmed = id.trim();
  const store = await readStore(env);
  const next = store.entries.filter(e => e.id !== trimmed);
  if (next.length === store.entries.length) return false;
  await writeStore(next, env);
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

  // 1. 噪声淘汰（与容量无关：即使库里很空也要清掉反复失败的低质经验）
  for (const entry of store.entries) {
    const noise = (entry.failureHits ?? 0) >= failureHitsThreshold && (entry.successHits ?? 0) === 0;
    if (noise) removed.push(entry);
    else kept.push(entry);
  }

  // 2. 容量淘汰：保留质量分最高的一批，淘汰项仍按原始顺序追加，回执可复现
  if (kept.length > maxEntries) {
    const ranked = [...kept].sort(
      (a, b) => memoryQualityScore(b) - memoryQualityScore(a)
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
    await writeStore(kept, env);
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
  options: { readonly scope?: string; readonly limit?: number; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<readonly (MemoryEntry & { readonly score: number })[]> {
  const store = await readStore(options.env);
  if (store.entries.length === 0) return [];
  const queryLower = query.trim().toLowerCase();
  const tokens = new Set(tokenize(queryLower));
  const targetScope = options.scope?.trim().toLowerCase();
  const limit = options.limit ?? 3;

  const scored: Array<MemoryEntry & { score: number }> = [];
  for (const entry of store.entries) {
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
    score += Math.min(10, entry.hitCount);
    const successHits = entry.successHits ?? 0;
    const failureHits = entry.failureHits ?? 0;
    if (successHits + failureHits > 0) {
      const rate = successHits / (successHits + failureHits);
      score += Math.round((rate - 0.5) * 16); // 成功率高最多 +8，反复失败最多 -8
    }
    scored.push({ ...entry, score });
  }

  scored.sort((a, b) => b.score - a.score || (b.successHits ?? 0) - (a.successHits ?? 0) || b.hitCount - a.hitCount);
  return scored.slice(0, limit);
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
    return { ...e, hitCount: e.hitCount + 1, updatedAt: now };
  });
  if (changed) await writeStore(next, env);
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
  if (changed) await writeStore(next, env);
}

export interface MemoryStats {
  readonly file: string;
  readonly total: number;
  readonly totalHits: number;
  readonly totalSuccessHits: number;
  readonly totalFailureHits: number;
  readonly byScope: Readonly<Record<string, number>>;
}

export async function getMemoryStats(env: NodeJS.ProcessEnv = process.env): Promise<MemoryStats> {
  const store = await readStore(env);
  const byScope: Record<string, number> = {};
  let totalHits = 0;
  let totalSuccessHits = 0;
  let totalFailureHits = 0;
  for (const e of store.entries) {
    byScope[e.scope] = (byScope[e.scope] ?? 0) + 1;
    totalHits += e.hitCount;
    totalSuccessHits += e.successHits ?? 0;
    totalFailureHits += e.failureHits ?? 0;
  }
  return {
    file: defaultMemoryFile(env),
    total: store.entries.length,
    totalHits,
    totalSuccessHits,
    totalFailureHits,
    byScope,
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
