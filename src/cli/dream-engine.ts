import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  resolveDreamDraftsDir,
  resolveDreamRunsDir,
  resolveDreamStateFile,
  resolveSkillsStagingDir,
  resolveTracesDir,
} from './aap-home.ts';
import {
  addMemory,
  compactMemories,
  effectiveMemoryKind,
  effectiveMemoryStatus,
  effectiveMemoryTier,
  listMemories,
  pruneMemories,
  type MemoryEntry,
} from './memory-store.ts';

/**
 * AAP 离线 AutoDream 巩固引擎（零第三方依赖，运行在冷路径）。
 *
 * 设计铁律：
 * 1. 资产归属：所有游标、运行回执、待审草案与 Skill 母本一律存放在 `AAP_DATA_DIR/dream/`
 *    与 `AAP_DATA_DIR/skills/`，绝不写入任何消费者代码仓库。
 * 2. 极度克制（宁缺毋滥）：
 *    - 优先做减法：先执行噪声/衰减淘汰（prune）与语义归并（compact），控制记忆库体积；
 *    - 严格准入门槛：仅对多次复现（默认 >= 3 次）且高置信度的模式或高频同类失败生成草案；
 *    - 双重草案预算：单次最多产出 `MAX_DRAFTS_PER_RUN`（默认 3），待审池硬上限 `MAX_PENDING_DRAFTS`（默认 10）。
 * 3. 消费者赋能边界：只有用户显式对已批准（approved）的 `skill_draft` 执行 `install` 时，
 *    才将 Skill 同步到指定的用户客户端 Skill 目录。
 */

export const MAX_DRAFTS_PER_RUN = 3;
export const MAX_PENDING_DRAFTS = 10;
export const DEFAULT_MIN_EVIDENCE_HITS = 3;
export const DEFAULT_MIN_SUCCESS_RATE = 0.75;
export const DEFAULT_MIN_FAILURE_OCCURRENCES = 3;

export type DreamDraftKind = 'skill_draft' | 'memory_promotion';
export type DreamDraftStatus = 'pending' | 'approved' | 'rejected' | 'installed';

export interface DreamDraft {
  readonly id: string;
  readonly fingerprint: string;
  readonly kind: DreamDraftKind;
  readonly status: DreamDraftStatus;
  readonly scope: string;
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly evidenceCount: number;
  readonly sourceMemoryIds: readonly string[];
  readonly sourceTraceFiles: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly reviewNote?: string;
  readonly stagedSkillPath?: string;
  readonly installedPaths?: readonly string[];
}

export interface DreamState {
  readonly schemaVersion: 1;
  readonly lastRunId: string | null;
  readonly lastRunAt: string | null;
  readonly totalRuns: number;
  readonly processedTraceFiles: readonly string[];
}

export interface DreamRunReceipt {
  readonly runId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly dryRun: boolean;
  readonly scope: string | null;
  readonly prunedCount: number;
  readonly compactedGroups: number;
  readonly compactedRemoved: number;
  readonly scannedTraces: number;
  readonly createdDraftIds: readonly string[];
  readonly skippedByBudget: number;
  readonly pendingDraftsAfter: number;
  readonly budget: {
    readonly maxDraftsPerRun: number;
    readonly maxPendingDrafts: number;
    readonly minEvidenceHits: number;
    readonly minSuccessRate: number;
  };
}

export interface RunDreamOptions {
  readonly scope?: string;
  readonly sinceDays?: number;
  readonly maxDrafts?: number;
  readonly minEvidenceHits?: number;
  readonly minSuccessRate?: number;
  readonly dryRun?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

export type SkillClientTarget = 'claude' | 'codex' | 'cursor' | 'agents';
export const SKILL_CLIENT_TARGETS: readonly SkillClientTarget[] = ['claude', 'codex', 'cursor', 'agents'];

function slugify(text: string): string {
  const ascii = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (ascii.length >= 3) return ascii;
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 10);
  return `skill-${hash}`;
}

function fingerprintOf(kind: DreamDraftKind, scope: string, key: string): string {
  return createHash('sha256')
    .update(`${kind}::${scope.toLowerCase()}::${key.trim().toLowerCase()}`)
    .digest('hex')
    .slice(0, 20);
}

export async function readDreamState(env: NodeJS.ProcessEnv = process.env): Promise<DreamState> {
  const file = resolveDreamStateFile(env);
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<DreamState>;
    return {
      schemaVersion: 1,
      lastRunId: typeof parsed.lastRunId === 'string' ? parsed.lastRunId : null,
      lastRunAt: typeof parsed.lastRunAt === 'string' ? parsed.lastRunAt : null,
      totalRuns: typeof parsed.totalRuns === 'number' ? parsed.totalRuns : 0,
      processedTraceFiles: Array.isArray(parsed.processedTraceFiles)
        ? parsed.processedTraceFiles.filter((s): s is string => typeof s === 'string')
        : [],
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { schemaVersion: 1, lastRunId: null, lastRunAt: null, totalRuns: 0, processedTraceFiles: [] };
    }
    throw error;
  }
}

async function writeDreamState(state: DreamState, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const file = resolveDreamStateFile(env);
  await mkdir(resolveDreamRunsDir(env), { recursive: true });
  await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

export async function listDreamDrafts(
  options: { readonly status?: DreamDraftStatus | 'all'; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<readonly DreamDraft[]> {
  const dir = resolveDreamDraftsDir(options.env);
  let files: string[];
  try {
    files = (await readdir(dir)).filter(f => f.endsWith('.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw error;
  }
  const drafts: DreamDraft[] = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(await readFile(join(dir, file), 'utf8')) as DreamDraft;
      if (parsed && typeof parsed.id === 'string') {
        if (!options.status || options.status === 'all' || parsed.status === options.status) {
          drafts.push(parsed);
        }
      }
    } catch {
      // 跳过损坏文件，不阻塞其他草案读取
    }
  }
  return drafts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getDreamDraft(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DreamDraft | null> {
  const trimmed = id.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    return null;
  }
  const file = join(resolveDreamDraftsDir(env), `${trimmed}.json`);
  try {
    return JSON.parse(await readFile(file, 'utf8')) as DreamDraft;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

async function saveDreamDraft(draft: DreamDraft, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const dir = resolveDreamDraftsDir(env);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${draft.id}.json`), `${JSON.stringify(draft, null, 2)}\n`, 'utf8');
}

export async function editDreamDraft(
  id: string,
  patch: { readonly title?: string; readonly summary?: string; readonly content?: string },
  env: NodeJS.ProcessEnv = process.env,
): Promise<DreamDraft | null> {
  const prev = await getDreamDraft(id, env);
  if (!prev) return null;
  const updated: DreamDraft = {
    ...prev,
    title: patch.title !== undefined ? patch.title.trim() || prev.title : prev.title,
    summary: patch.summary !== undefined ? patch.summary.trim() || prev.summary : prev.summary,
    content: patch.content !== undefined ? patch.content : prev.content,
    updatedAt: new Date().toISOString(),
  };
  await saveDreamDraft(updated, env);
  return updated;
}

export async function removeDreamDraft(id: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const prev = await getDreamDraft(id, env);
  if (!prev) return false;
  await rm(join(resolveDreamDraftsDir(env), `${prev.id}.json`), { force: true });
  return true;
}

export async function listDreamRuns(
  options: { readonly limit?: number; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<readonly DreamRunReceipt[]> {
  const dir = resolveDreamRunsDir(options.env);
  let files: string[];
  try {
    files = (await readdir(dir)).filter(f => f.endsWith('.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw error;
  }
  const runs: DreamRunReceipt[] = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(await readFile(join(dir, file), 'utf8')) as DreamRunReceipt;
      if (parsed && typeof parsed.runId === 'string') runs.push(parsed);
    } catch {
      // 忽略损坏回执
    }
  }
  runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return options.limit !== undefined ? runs.slice(0, options.limit) : runs;
}

export async function getDreamRun(
  runId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DreamRunReceipt | null> {
  const trimmed = runId.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    return null;
  }
  try {
    return JSON.parse(await readFile(join(resolveDreamRunsDir(env), `${trimmed}.json`), 'utf8')) as DreamRunReceipt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

interface TraceFailureCluster {
  readonly scope: string;
  readonly signature: string;
  readonly count: number;
  readonly files: string[];
  readonly sampleMessage: string;
}

/**
 * 只读扫描 Dev 分舱的脱敏 Trace（绝不碰 `_restricted/`），聚类重复出现的失败签名。
 */
async function scanDevTraceFailureClusters(
  processedSet: ReadonlySet<string>,
  options: { readonly scope?: string; readonly sinceDays?: number; readonly env?: NodeJS.ProcessEnv },
): Promise<{ readonly scannedFiles: string[]; readonly clusters: TraceFailureCluster[] }> {
  const devDir = join(resolveTracesDir(options.env), 'dev');
  let names: string[];
  try {
    names = (await readdir(devDir)).filter(f => f.endsWith('.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { scannedFiles: [], clusters: [] };
    }
    throw error;
  }
  const cutoffMs = options.sinceDays !== undefined
    ? Date.now() - options.sinceDays * 86_400_000
    : 0;
  const scannedFiles: string[] = [];
  const map = new Map<string, { scope: string; signature: string; count: number; files: string[]; sampleMessage: string }>();

  for (const name of names) {
    if (processedSet.has(name)) continue;
    try {
      const parsed = JSON.parse(await readFile(join(devDir, name), 'utf8')) as Record<string, unknown>;
      const createdAt = typeof parsed.createdAt === 'string' ? Date.parse(parsed.createdAt) : NaN;
      if (cutoffMs > 0 && Number.isFinite(createdAt) && createdAt < cutoffMs) continue;
      scannedFiles.push(name);
      const status = typeof parsed.status === 'string' ? parsed.status : '';
      if (status !== 'failed' && status !== 'rejected') continue;
      const scope = typeof parsed.scope === 'string' && parsed.scope.trim()
        ? parsed.scope.trim()
        : typeof parsed.workflow === 'string' && parsed.workflow.trim()
          ? parsed.workflow.trim()
          : 'global';
      if (options.scope && scope.toLowerCase() !== options.scope.trim().toLowerCase()) continue;
      const rawError = typeof parsed.error === 'string'
        ? parsed.error
        : typeof parsed.reason === 'string'
          ? parsed.reason
          : '';
      const signature = rawError.trim().replace(/\s+/g, ' ').slice(0, 120);
      if (!signature) continue;
      const key = `${scope.toLowerCase()}::${signature.toLowerCase()}`;
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
        existing.files.push(name);
      } else {
        map.set(key, { scope, signature, count: 1, files: [name], sampleMessage: rawError.trim().slice(0, 300) });
      }
    } catch {
      // 跳过非标准 JSON
    }
  }
  return { scannedFiles, clusters: [...map.values()] };
}

function buildSkillMarkdown(entry: MemoryEntry, slug: string): string {
  return [
    '---',
    `name: ${slug}`,
    `description: ${entry.pattern.replace(/[\r\n]+/g, ' ').slice(0, 140)}`,
    '---',
    '',
    `# ${entry.pattern}`,
    '',
    `- **作用域**：\`${entry.scope}\``,
    `- **实证依据**：命中 ${entry.hitCount} 次（正反馈 ${entry.successHits ?? 0} / 负反馈 ${entry.failureHits ?? 0}）`,
    `- **来源记忆**：\`${entry.id}\``,
    '',
    '## 执行指引',
    '',
    entry.guidance,
    '',
  ].join('\n');
}

/**
 * 执行一次离线 AutoDream 巩固：
 * 1. 先做减法：执行 prune（淘汰噪声/失效条目并归档）+ compact（语义去重归并）；
 * 2. 再克制提炼：仅对达到高实证门槛的模式生成少量候选草案，严格受双预算限制。
 */
export async function runDreamConsolidation(
  options: RunDreamOptions = {},
): Promise<DreamRunReceipt> {
  const env = options.env ?? process.env;
  const dryRun = options.dryRun ?? false;
  const maxDraftsPerRun = Math.min(MAX_DRAFTS_PER_RUN, Math.max(1, options.maxDrafts ?? MAX_DRAFTS_PER_RUN));
  const minEvidenceHits = Math.max(1, options.minEvidenceHits ?? DEFAULT_MIN_EVIDENCE_HITS);
  const minSuccessRate = options.minSuccessRate ?? DEFAULT_MIN_SUCCESS_RATE;
  const startedAt = new Date().toISOString();
  const runId = `dream_${startedAt.replace(/[-:.TZ]/g, '').slice(0, 14)}_${randomUUID().slice(0, 6)}`;

  // 第 1 步：优先做减法（清理噪声 + 合并重复）
  const pruned = await pruneMemories({ dryRun, env }, env);
  const compacted = await compactMemories({
    ...(options.scope ? { scope: options.scope } : {}),
    dryRun,
  }, env);

  // 第 2 步：加载现有草案与游标，计算剩余预算
  const state = await readDreamState(env);
  const existingDrafts = await listDreamDrafts({ status: 'all', env });
  const existingFingerprints = new Set(existingDrafts.map(d => d.fingerprint));
  let pendingCount = existingDrafts.filter(d => d.status === 'pending').length;
  let remainingRunBudget = maxDraftsPerRun;
  let skippedByBudget = 0;
  const createdDrafts: DreamDraft[] = [];

  const tryQueueDraft = (candidate: Omit<DreamDraft, 'id' | 'createdAt' | 'updatedAt'>): void => {
    if (existingFingerprints.has(candidate.fingerprint)) return;
    if (remainingRunBudget <= 0 || pendingCount >= MAX_PENDING_DRAFTS) {
      skippedByBudget += 1;
      return;
    }
    const now = new Date().toISOString();
    const draft: DreamDraft = {
      ...candidate,
      id: `draft_${randomUUID().replaceAll('-', '').slice(0, 10)}`,
      createdAt: now,
      updatedAt: now,
    };
    createdDrafts.push(draft);
    existingFingerprints.add(draft.fingerprint);
    remainingRunBudget -= 1;
    pendingCount += 1;
  };

  // 第 3 步：从高实证活跃记忆中克制蒸馏 Skill 草案
  const activeMemories = await listMemories({
    ...(options.scope ? { scope: options.scope } : {}),
    env,
  });
  for (const entry of activeMemories) {
    if (effectiveMemoryStatus(entry) !== 'active') continue;
    const success = entry.successHits ?? 0;
    const failure = entry.failureHits ?? 0;
    const totalFeedback = success + failure;
    const rate = totalFeedback > 0 ? success / totalFeedback : 0;
    const isStrongSkillCandidate =
      entry.hitCount >= minEvidenceHits
      && totalFeedback >= minEvidenceHits
      && rate >= minSuccessRate;
    const isStrongPinnedConstraint =
      effectiveMemoryKind(entry) === 'negative_constraint'
      && effectiveMemoryTier(entry) === 'pinned'
      && entry.hitCount >= Math.max(2, minEvidenceHits - 1);

    if (!isStrongSkillCandidate && !isStrongPinnedConstraint) continue;
    const slug = slugify(`${entry.scope}-${entry.pattern}`);
    tryQueueDraft({
      fingerprint: fingerprintOf('skill_draft', entry.scope, entry.pattern),
      kind: 'skill_draft',
      status: 'pending',
      scope: entry.scope,
      slug,
      title: entry.pattern,
      summary: `经 ${entry.hitCount} 次命中验证（成功率 ${Math.round(rate * 100)}%），建议固化为可复用 Skill`,
      content: buildSkillMarkdown(entry, slug),
      evidenceCount: Math.max(entry.hitCount, totalFeedback),
      sourceMemoryIds: [entry.id],
      sourceTraceFiles: [],
    });
  }

  // 第 4 步：从 Dev Trace 聚类高频重复失败，克制提炼 negative_constraint 晋升草案
  const processedSet = new Set(state.processedTraceFiles);
  const { scannedFiles, clusters } = await scanDevTraceFailureClusters(processedSet, {
    ...(options.scope ? { scope: options.scope } : {}),
    ...(options.sinceDays !== undefined ? { sinceDays: options.sinceDays } : {}),
    env,
  });
  for (const cluster of clusters) {
    if (cluster.count < DEFAULT_MIN_FAILURE_OCCURRENCES) continue;
    const title = `高频失败规避：${cluster.signature.slice(0, 64)}`;
    tryQueueDraft({
      fingerprint: fingerprintOf('memory_promotion', cluster.scope, cluster.signature),
      kind: 'memory_promotion',
      status: 'pending',
      scope: cluster.scope,
      slug: slugify(`${cluster.scope}-neg-${cluster.signature}`),
      title,
      summary: `同类失败在 Dev Trace 中重复出现 ${cluster.count} 次，建议晋升为 pinned negative_constraint`,
      content: `避免触发历史高频失败：${cluster.sampleMessage}`,
      evidenceCount: cluster.count,
      sourceMemoryIds: [],
      sourceTraceFiles: cluster.files,
    });
  }

  const finishedAt = new Date().toISOString();
  const receipt: DreamRunReceipt = {
    runId,
    startedAt,
    finishedAt,
    dryRun,
    scope: options.scope ?? null,
    prunedCount: pruned.removedCount,
    compactedGroups: compacted.mergedGroups,
    compactedRemoved: compacted.removedCount,
    scannedTraces: scannedFiles.length,
    createdDraftIds: createdDrafts.map(d => d.id),
    skippedByBudget,
    pendingDraftsAfter: pendingCount,
    budget: {
      maxDraftsPerRun,
      maxPendingDrafts: MAX_PENDING_DRAFTS,
      minEvidenceHits,
      minSuccessRate,
    },
  };

  if (!dryRun) {
    for (const draft of createdDrafts) {
      await saveDreamDraft(draft, env);
    }
    await mkdir(resolveDreamRunsDir(env), { recursive: true });
    await writeFile(join(resolveDreamRunsDir(env), `${runId}.json`), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
    const mergedProcessed = [...new Set([...state.processedTraceFiles, ...scannedFiles])].slice(-2000);
    await writeDreamState({
      schemaVersion: 1,
      lastRunId: runId,
      lastRunAt: finishedAt,
      totalRuns: state.totalRuns + 1,
      processedTraceFiles: mergedProcessed,
    }, env);
  }

  return receipt;
}

/**
 * 批准草案：
 * - `memory_promotion`：写入 AAP 托管的 `memory/entries.json`（pinned negative_constraint）；
 * - `skill_draft`：将 Skill 母本落盘到 AAP 托管的 `AAP_DATA_DIR/skills/<slug>/SKILL.md`（不碰消费者仓库）。
 */
export async function approveDreamDraft(
  id: string,
  options: { readonly note?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<DreamDraft> {
  const env = options.env ?? process.env;
  const draft = await getDreamDraft(id, env);
  if (!draft) throw new Error(`未找到 AutoDream 草案：${id}`);
  if (draft.status === 'rejected') {
    throw new Error(`草案 ${id} 已被拒绝，不能直接批准。`);
  }

  let stagedSkillPath = draft.stagedSkillPath;
  if (draft.kind === 'memory_promotion') {
    await addMemory({
      pattern: draft.title,
      guidance: draft.content,
      scope: draft.scope,
      kind: 'negative_constraint',
      tier: 'pinned',
      tags: ['autodream', 'negative-constraint'],
      lineage: {
        source: `autodream:${draft.id}`,
        ...(draft.sourceMemoryIds.length > 0 ? { derivedFromIds: draft.sourceMemoryIds } : {}),
      },
    }, env);
  } else {
    const skillDir = join(resolveSkillsStagingDir(env), draft.slug);
    await mkdir(skillDir, { recursive: true });
    stagedSkillPath = join(skillDir, 'SKILL.md');
    await writeFile(stagedSkillPath, draft.content, 'utf8');
  }

  const updated: DreamDraft = {
    ...draft,
    status: 'approved',
    ...(options.note ? { reviewNote: options.note.trim() } : {}),
    ...(stagedSkillPath ? { stagedSkillPath } : {}),
    updatedAt: new Date().toISOString(),
  };
  await saveDreamDraft(updated, env);
  return updated;
}

export async function rejectDreamDraft(
  id: string,
  options: { readonly note?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<DreamDraft> {
  const env = options.env ?? process.env;
  const draft = await getDreamDraft(id, env);
  if (!draft) throw new Error(`未找到 AutoDream 草案：${id}`);
  const updated: DreamDraft = {
    ...draft,
    status: 'rejected',
    ...(options.note ? { reviewNote: options.note.trim() } : {}),
    updatedAt: new Date().toISOString(),
  };
  await saveDreamDraft(updated, env);
  return updated;
}

export function resolveClientSkillsRoot(
  client: SkillClientTarget,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  switch (client) {
    case 'claude':
      return join(home, '.claude', 'skills');
    case 'codex':
      return join(home, '.codex', 'skills');
    case 'cursor':
      return join(home, '.cursor', 'skills');
    case 'agents':
      return join(home, '.agents', 'skills');
  }
}

/**
 * 显式消费者赋能边界：
 * 仅允许已 `approved` / `installed` 的 `skill_draft` 安装到指定的用户客户端 Skill 目录，
 * 源母本始终保留在 AAP 统一托管的 `AAP_DATA_DIR/skills/<slug>/SKILL.md`。
 */
export async function installDreamSkillDraft(
  id: string,
  options: {
    readonly client?: SkillClientTarget;
    readonly targetDir?: string;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<{ readonly draft: DreamDraft; readonly installedFile: string }> {
  const env = options.env ?? process.env;
  const draft = await getDreamDraft(id, env);
  if (!draft) throw new Error(`未找到 AutoDream 草案：${id}`);
  if (draft.kind !== 'skill_draft') {
    throw new Error(`草案 ${id} 类型为 ${draft.kind}，只有 skill_draft 允许安装到用户 Skill 目录。`);
  }
  if (draft.status !== 'approved' && draft.status !== 'installed') {
    throw new Error(`草案 ${id} 当前状态为 ${draft.status}，请先执行 aap dream draft approve ${id} 审核批准后再安装。`);
  }
  const targetRoot = options.targetDir?.trim()
    ? resolve(options.targetDir.trim())
    : options.client
      ? resolveClientSkillsRoot(options.client, env)
      : (() => {
          throw new Error('安装 Skill 到用户环境必须显式指定 --client <claude|codex|cursor|agents> 或 --target-dir <目录>。');
        })();

  // 确保 AAP 母本存在
  const stagedDir = join(resolveSkillsStagingDir(env), draft.slug);
  await mkdir(stagedDir, { recursive: true });
  const stagedSkillPath = join(stagedDir, 'SKILL.md');
  await writeFile(stagedSkillPath, draft.content, 'utf8');

  const destDir = join(targetRoot, draft.slug);
  await mkdir(destDir, { recursive: true });
  const installedFile = join(destDir, 'SKILL.md');
  await writeFile(installedFile, draft.content, 'utf8');

  const installedPaths = [...new Set([...(draft.installedPaths ?? []), installedFile])];
  const updated: DreamDraft = {
    ...draft,
    status: 'installed',
    stagedSkillPath,
    installedPaths,
    updatedAt: new Date().toISOString(),
  };
  await saveDreamDraft(updated, env);
  return { draft: updated, installedFile };
}
