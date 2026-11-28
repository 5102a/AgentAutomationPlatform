import {
  CliUsageError,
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
  defaultMemoryFile,
  listMemories,
  matchRelevantMemories,
  removeMemory,
} from '../memory-store.ts';

/**
 * 本机跨会话经验记忆库（离线可用，`aap run` 自动匹配注入相关经验）：
 * - `aap memory list [--scope <scope>] [--tag <tag>] [--json]`
 * - `aap memory add --pattern "<场景>" --guidance "<经验>" [--scope global|<repo>] [--tags a,b] [--json]`
 * - `aap memory search "<目标>" [--scope <scope>] [--limit N] [--json]`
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

  if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
    const id = requireArg(rest[0], 'memoryId');
    const removed = await removeMemory(id, ctx.env);
    if (!removed) throw new CliUsageError(`未找到经验条目：${id}`);
    emitResult(ctx, { id, removed: true }, `已移除经验条目：${id}`);
    return EXIT_OK;
  }

  throw new CliUsageError(`未知 memory 子命令：${sub}。支持：list、add、search、remove`);
}
