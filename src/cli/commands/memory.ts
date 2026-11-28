import {
  CliUsageError,
  flagBool,
  flagBoundedNumber,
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
  getMemoryStats,
  learnMemoryFromTask,
  listMemories,
  matchRelevantMemories,
  MAX_COMPACT_THRESHOLD,
  MIN_COMPACT_THRESHOLD,
  pruneMemories,
  removeMemory,
  type CompactMemoriesResult,
  type PruneMemoriesResult,
} from '../memory-store.ts';
import { resolveTaskId } from '../task-id.ts';

/**
 * 本机跨会话经验记忆库（离线可用，`aap run` 自动匹配注入相关经验）：
 * - `aap memory list [--scope <scope>] [--tag <tag>] [--json]`
 * - `aap memory add --pattern "<场景>" --guidance "<经验>" [--scope global|<repo>] [--tags a,b] [--json]`
 * - `aap memory learn --from-task <taskId> [--json]`（从 review/delivered/rejected/failed 任务提炼一条经验）
 * - `aap memory search "<目标>" [--scope <scope>] [--limit N] [--json]`
 * - `aap memory prune [--max-entries N] [--dry-run] [--json]`（淘汰反复失败的低质经验并裁剪到容量上限）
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
    const entries = await listMemories({
      ...(scope ? { scope } : {}),
      ...(tag ? { tag } : {}),
      env: ctx.env,
    });
    const table = renderTable(
      ['ID', '作用域', '命中', '标签', '触发场景', '经验指引'],
      entries.map(e => [
        e.id,
        e.scope,
        String(e.hitCount),
        e.tags.join(',') || '-',
        e.pattern.slice(0, 32),
        e.guidance.slice(0, 48),
      ]),
    );
    emitResult(ctx, { file, total: entries.length, entries }, `经验记忆库：${file}（共 ${entries.length} 条）\n${table}`);
    return EXIT_OK;
  }

  if (sub === 'add' || sub === 'save') {
    const pattern = requireFlagString(args, 'pattern', '触发场景描述');
    const guidance = requireFlagString(args, 'guidance', '可执行经验或避坑指南');
    const scope = flagString(args, 'scope') ?? 'global';
    const tagsRaw = flagString(args, 'tags');
    const tags = tagsRaw ? tagsRaw.split(',').map(s => s.trim()).filter(Boolean) : [];
    const saved = await addMemory({ pattern, guidance, scope, tags }, ctx.env);
    emitResult(
      ctx,
      saved,
      `已沉淀经验 ${saved.id}（scope=${saved.scope}）：${saved.pattern} → ${saved.guidance}`,
    );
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
    const matches = await matchRelevantMemories(query, {
      ...(scope ? { scope } : {}),
      limit,
      env: ctx.env,
    });
    const table = renderTable(
      ['ID', '得分', '作用域', '触发场景', '经验指引'],
      matches.map(m => [m.id, String(m.score), m.scope, m.pattern.slice(0, 32), m.guidance.slice(0, 56)]),
    );
    emitResult(ctx, { query, total: matches.length, matches }, `匹配到 ${matches.length} 条相关经验：\n${table}`);
    return EXIT_OK;
  }

  if (sub === 'stats' || sub === 'summary') {
    const stats = await getMemoryStats(ctx.env);
    const scopes = Object.entries(stats.byScope).map(([k, v]) => `${k}=${v}`).join(', ') || '无';
    emitResult(
      ctx,
      stats,
      `经验记忆库统计（${stats.file}）：共 ${stats.total} 条 · 总命中 ${stats.totalHits} · 正反馈 ${stats.totalSuccessHits} · 负反馈 ${stats.totalFailureHits}\n作用域分布：${scopes}`,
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

  throw new CliUsageError(`未知 memory 子命令：${sub}。支持：list、add、learn --from-task <taskId>、search、stats、prune、compact、remove`);
}
