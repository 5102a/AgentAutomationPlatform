import {
  CliUsageError,
  flagBool,
  flagBoundedNumber,
  flagEnum,
  flagInt,
  flagString,
  requireArg,
  requireFlagString,
  type ParsedArgs,
} from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, EXIT_OK, renderTable } from '../format.ts';
import {
  addMemory,
  compactMemories,
  defaultMemoryFile,
  effectiveMemoryKind,
  effectiveMemoryStatus,
  effectiveMemoryTier,
  getMemory,
  getMemoryStats,
  learnMemoryFromTask,
  listMemories,
  matchRelevantMemories,
  MAX_COMPACT_THRESHOLD,
  MEMORY_KINDS,
  MEMORY_TIERS,
  MIN_COMPACT_THRESHOLD,
  pruneMemories,
  removeMemory,
  supersedeMemory,
  updateMemory,
  type CompactMemoriesResult,
  type MemoryLineage,
  type PruneMemoriesResult,
} from '../memory-store.ts';
import { resolveTaskId } from '../task-id.ts';

/**
 * 本机跨会话经验记忆库（离线可用，统一由 AAP 本机资产目录托管，零污染消费者仓库）：
 * - `aap memory list [--scope <scope>] [--tag <tag>] [--kind guidance|fact|decision|negative_constraint] [--tier pinned|working|ephemeral] [--include-superseded] [--json]`
 * - `aap memory get <id> [--json]`
 * - `aap memory add --pattern "<场景>" --guidance "<经验>" [--scope global|<repo>] [--tags a,b] [--kind ...] [--tier ...] [--source-task <id>] [--artifact-sha <sha>] [--supersedes <id>] [--json]`
 * - `aap memory update <id> [--pattern ...] [--guidance ...] [--scope ...] [--tags a,b] [--kind ...] [--tier ...] [--json]`
 * - `aap memory supersede <id> [--by <marker>] [--json]`
 * - `aap memory learn --from-task <taskId> [--json]`（从 review/delivered/rejected/failed 任务提炼一条经验）
 * - `aap memory search "<目标>" [--scope <scope>] [--limit N] [--max-chars N] [--json]`
 * - `aap memory stats [--json]`
 * - `aap memory prune [--max-entries N] [--dry-run] [--json]`（淘汰噪声/已失效条目并按分层保留分裁剪到容量上限，淘汰项自动归档）
 * - `aap memory compact [--scope <scope>] [--threshold 0.5..0.95] [--dry-run] [--json]`（语义相似度归并去重）
 * - `aap memory remove <id> [--json]`
 */
export async function runMemoryCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<number> {
  const sub = action ?? 'list';
  const file = defaultMemoryFile(ctx.env);

  if (sub === 'list') {
    const scope = flagString(args, 'scope');
    const tag = flagString(args, 'tag');
    const kind = flagEnum(args, 'kind', MEMORY_KINDS);
    const tier = flagEnum(args, 'tier', MEMORY_TIERS);
    const includeSuperseded = flagBool(args, 'include-superseded', false);
    const entries = await listMemories({
      ...(scope ? { scope } : {}),
      ...(tag ? { tag } : {}),
      ...(kind ? { kind } : {}),
      ...(tier ? { tier } : {}),
      ...(includeSuperseded ? { includeSuperseded: true } : {}),
      env: ctx.env,
    });
    const table = renderTable(
      ['ID', '层级', '类型', '作用域', '命中', '触发场景', '经验指引'],
      entries.map(e => [
        e.id,
        effectiveMemoryTier(e),
        effectiveMemoryKind(e),
        e.scope,
        String(e.hitCount),
        e.pattern.slice(0, 28),
        e.guidance.slice(0, 44),
      ]),
    );
    emitResult(ctx, { file, total: entries.length, entries }, `经验记忆库：${file}（共 ${entries.length} 条）\n${table}`);
    return EXIT_OK;
  }

  if (sub === 'get' || sub === 'show') {
    const id = requireArg(rest[0], 'memoryId');
    const entry = await getMemory(id, ctx.env);
    if (!entry) throw new CliUsageError(`未找到经验条目：${id}`);
    emitResult(
      ctx,
      entry,
      `经验条目 ${entry.id}（${effectiveMemoryTier(entry)} / ${effectiveMemoryKind(entry)} / ${effectiveMemoryStatus(entry)}）\n`
      + `作用域：${entry.scope} · 命中：${entry.hitCount}（正 ${entry.successHits ?? 0} / 负 ${entry.failureHits ?? 0}）\n`
      + `触发场景：${entry.pattern}\n经验指引：${entry.guidance}`,
    );
    return EXIT_OK;
  }

  if (sub === 'add' || sub === 'save') {
    const pattern = requireFlagString(args, 'pattern', '触发场景描述');
    const guidance = requireFlagString(args, 'guidance', '可执行经验或避坑指南');
    const scope = flagString(args, 'scope') ?? 'global';
    const tagsRaw = flagString(args, 'tags');
    const tags = tagsRaw ? tagsRaw.split(',').map(s => s.trim()).filter(Boolean) : [];
    const kind = flagEnum(args, 'kind', MEMORY_KINDS);
    const tier = flagEnum(args, 'tier', MEMORY_TIERS);
    const sourceTaskId = flagString(args, 'source-task');
    const artifactSha = flagString(args, 'artifact-sha');
    const approvalId = flagString(args, 'approval-id');
    const supersedesId = flagString(args, 'supersedes');
    const lineage: MemoryLineage | undefined = (sourceTaskId || artifactSha || approvalId)
      ? {
          ...(sourceTaskId ? { sourceTaskId } : {}),
          ...(artifactSha ? { artifactSha } : {}),
          ...(approvalId ? { approvalId } : {}),
        }
      : undefined;
    const saved = await addMemory({
      pattern,
      guidance,
      scope,
      tags,
      ...(kind ? { kind } : {}),
      ...(tier ? { tier } : {}),
      ...(lineage ? { lineage } : {}),
      ...(supersedesId ? { supersedesId } : {}),
    }, ctx.env);
    emitResult(
      ctx,
      saved,
      `已沉淀经验 ${saved.id}（scope=${saved.scope}, tier=${effectiveMemoryTier(saved)}, kind=${effectiveMemoryKind(saved)}）：${saved.pattern} → ${saved.guidance}`,
    );
    return EXIT_OK;
  }

  if (sub === 'update' || sub === 'edit') {
    const id = requireArg(rest[0], 'memoryId');
    const pattern = flagString(args, 'pattern');
    const guidance = flagString(args, 'guidance');
    const scope = flagString(args, 'scope');
    const tagsRaw = flagString(args, 'tags');
    const kind = flagEnum(args, 'kind', MEMORY_KINDS);
    const tier = flagEnum(args, 'tier', MEMORY_TIERS);
    if (pattern === undefined && guidance === undefined && scope === undefined && tagsRaw === undefined && kind === undefined && tier === undefined) {
      throw new CliUsageError('update 至少需要指定一个修改字段（--pattern / --guidance / --scope / --tags / --kind / --tier）。');
    }
    const tags = tagsRaw !== undefined ? tagsRaw.split(',').map(s => s.trim()).filter(Boolean) : undefined;
    const updated = await updateMemory(id, {
      ...(pattern !== undefined ? { pattern } : {}),
      ...(guidance !== undefined ? { guidance } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(tier !== undefined ? { tier } : {}),
    }, ctx.env);
    if (!updated) throw new CliUsageError(`未找到经验条目：${id}`);
    emitResult(ctx, updated, `已更新经验条目 ${updated.id}（tier=${effectiveMemoryTier(updated)}, kind=${effectiveMemoryKind(updated)}）`);
    return EXIT_OK;
  }

  if (sub === 'supersede') {
    const id = requireArg(rest[0], 'memoryId');
    const by = flagString(args, 'by') ?? 'manual';
    const updated = await supersedeMemory(id, by, ctx.env);
    if (!updated) throw new CliUsageError(`未找到经验条目：${id}`);
    emitResult(ctx, updated, `已将经验条目 ${updated.id} 标记为失效（supersededBy=${updated.supersededBy ?? by}）`);
    return EXIT_OK;
  }

  if (sub === 'learn' || sub === 'distill') {
    const rawTaskId = requireFlagString(args, 'from-task', '源任务 ID（支持短前缀）');
    const taskId = await resolveTaskId(ctx, rawTaskId);
    const detail = await ctx.client.getTask(taskId, ctx.signal);
    let learned;
    try {
      learned = await learnMemoryFromTask(
        detail.task,
        detail.steps.map(step => ({ key: step.key, status: step.status, error: step.error })),
        ctx.env,
      );
    } catch (error) {
      throw new CliUsageError(error instanceof Error ? error.message : String(error));
    }
    const verb = learned.created ? '新沉淀经验' : '已按 scope+pattern 合并既有经验';
    emitResult(
      ctx,
      learned,
      `${verb} ${learned.entry.id}（scope=${learned.entry.scope}，来源任务 ${taskId.slice(0, 12)} · ${learned.sourceStatus}）\n`
      + `触发场景：${learned.entry.pattern}\n${learned.entry.guidance}`,
    );
    return EXIT_OK;
  }

  if (sub === 'search' || sub === 'match') {
    const query = rest.join(' ').trim();
    if (!query) {
      throw new CliUsageError('请提供检索关键词或目标描述。示例：aap memory search "Windows 子进程" --json');
    }
    const scope = flagString(args, 'scope');
    const limit = flagInt(args, 'limit') ?? 5;
    if (limit <= 0) throw new CliUsageError(`--limit 需要正整数，收到：${limit}`);
    const maxChars = flagInt(args, 'max-chars');
    if (maxChars !== undefined && maxChars < 1) {
      throw new CliUsageError(`--max-chars 需要正整数，收到：${maxChars}`);
    }
    const matches = await matchRelevantMemories(query, {
      ...(scope ? { scope } : {}),
      limit,
      ...(maxChars !== undefined ? { maxChars } : {}),
      env: ctx.env,
    });
    const table = renderTable(
      ['ID', '层级', '得分', '作用域', '触发场景', '经验指引'],
      matches.map(m => [m.id, effectiveMemoryTier(m), String(m.score), m.scope, m.pattern.slice(0, 28), m.guidance.slice(0, 50)]),
    );
    emitResult(ctx, { query, total: matches.length, matches }, `匹配到 ${matches.length} 条相关经验：\n${table}`);
    return EXIT_OK;
  }

  if (sub === 'stats' || sub === 'summary') {
    const stats = await getMemoryStats(ctx.env);
    const scopes = Object.entries(stats.byScope).map(([k, v]) => `${k}=${v}`).join(', ') || '无';
    const tiers = `pinned=${stats.byTier.pinned}, working=${stats.byTier.working}, ephemeral=${stats.byTier.ephemeral}`;
    emitResult(
      ctx,
      stats,
      `经验记忆库统计（${stats.file}）：共 ${stats.total}/${stats.budget.maxEntries} 条（活跃 ${stats.active} / 失效 ${stats.superseded}） · 总命中 ${stats.totalHits} · 正反馈 ${stats.totalSuccessHits} · 负反馈 ${stats.totalFailureHits}\n分层分布：${tiers}（单作用域上限 ${stats.budget.maxEntriesPerScope} · 注入预算 ${stats.budget.defaultInjectionCharBudget} 字符）\n作用域分布：${scopes}`,
    );
    return EXIT_OK;
  }

  if (sub === 'compact' || sub === 'merge') {
    const scope = flagString(args, 'scope');
    const threshold = flagBoundedNumber(args, 'threshold', {
      min: MIN_COMPACT_THRESHOLD,
      max: MAX_COMPACT_THRESHOLD,
      label: '0.5..0.95',
    });
    const dryRun = flagBool(args, 'dry-run', false);
    let compacted: CompactMemoriesResult;
    try {
      compacted = await compactMemories(
        {
          ...(scope ? { scope } : {}),
          ...(threshold !== undefined ? { threshold } : {}),
          dryRun,
        },
        ctx.env,
      );
    } catch (error) {
      throw new CliUsageError(error instanceof Error ? error.message : String(error));
    }
    const phase = dryRun ? '预览' : '已执行';
    const detail = compacted.mergedGroups === 0
      ? '没有达到相似度阈值的重复经验。'
      : renderTable(
          ['保留条目', '归并条目', '最低相似度'],
          compacted.groups.map(g => [g.keptId, g.mergedIds.join(','), g.similarity.toFixed(3)]),
        );
    emitResult(
      ctx,
      compacted,
      `记忆库语义归并${phase}（${compacted.file}）：归并 ${compacted.mergedGroups} 组 · 移除 ${compacted.removedCount} 条 · 保留 ${compacted.remaining} 条`
      + `（阈值 Jaccard >= ${compacted.threshold}${compacted.scope ? `，作用域 ${compacted.scope}` : ''}）`
      + (dryRun ? '（--dry-run 未落盘）' : '')
      + `\n${detail}`,
    );
    return EXIT_OK;
  }

  if (sub === 'prune' || sub === 'gc') {
    const maxEntries = flagInt(args, 'max-entries');
    if (maxEntries !== undefined && maxEntries < 1) {
      throw new CliUsageError(`--max-entries 需要正整数，收到：${maxEntries}`);
    }
    const dryRun = flagBool(args, 'dry-run', false);
    let pruned: PruneMemoriesResult;
    try {
      pruned = await pruneMemories(
        {
          ...(maxEntries !== undefined ? { maxEntries } : {}),
          dryRun,
          env: ctx.env,
        },
        ctx.env,
      );
    } catch (error) {
      throw new CliUsageError(error instanceof Error ? error.message : String(error));
    }
    const scope = dryRun ? '预览' : '已执行';
    const detail = pruned.removedCount === 0
      ? '没有需要淘汰的经验条目。'
      : renderTable(
          ['ID', '作用域', '正反馈', '负反馈', '触发场景'],
          pruned.removedEntries.map(e => [
            e.id,
            e.scope,
            String(e.successHits ?? 0),
            String(e.failureHits ?? 0),
            e.pattern.slice(0, 40),
          ]),
        );
    emitResult(
      ctx,
      pruned,
      `记忆库淘汰${scope}（${pruned.file}）：淘汰 ${pruned.removedCount} 条，保留 ${pruned.remaining} 条`
      + `（判据：失败≥${pruned.failureHitsThreshold} 且零成功，或超出容量 ${pruned.maxEntries}）`
      + (dryRun ? '（--dry-run 未落盘）' : '')
      + `\n${detail}`,
    );
    return EXIT_OK;
  }

  if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
    const id = requireArg(rest[0], 'memoryId');
    const removed = await removeMemory(id, ctx.env);
    if (!removed) throw new CliUsageError(`未找到经验条目：${id}`);
    emitResult(ctx, { id, removed: true }, `已移除经验条目：${id}`);
    return EXIT_OK;
  }

  throw new CliUsageError(`未知 memory 子命令：${sub}。支持：list、get、add、update、supersede、learn --from-task <taskId>、search、stats、prune、compact、remove`);
}
