import { readFile } from 'node:fs/promises';
import {
  CliUsageError,
  flagString,
  readJsonObjectFlag,
  requireArg,
  type ParsedArgs,
} from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, EXIT_OK, renderTable } from '../format.ts';
import {
  defaultPresetsDir,
  deletePreset,
  listPresets,
  readPreset,
  savePreset,
} from '../presets.ts';

/**
 * 本机可复用泛任务预设管理（离线可用）：
 * - `aap preset list [--json]`
 * - `aap preset show <name> [--json]`
 * - `aap preset save <name> (--from <file.json> | --spec <json> | --spec-file <path|->) [--json]`
 * - `aap preset remove <name> [--json]`
 */
export async function runPresetCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<number> {
  const sub = action ?? 'list';

  if (sub === 'list') {
    const dir = defaultPresetsDir(ctx.env);
    const items = await listPresets(ctx.env);
    const table = renderTable(
      ['预设名', '工作流', '自动验收', '说明 / 目标'],
      items.map(item => [
        item.name,
        item.spec.workflow ?? '（自动推荐）',
        item.spec.autoAccept ? '是' : '否',
        (item.spec.description ?? item.spec.goal ?? '-').slice(0, 60),
      ]),
    );
    emitResult(
      ctx,
      { dir, total: items.length, presets: items },
      `预设目录：${dir}（共 ${items.length} 个）\n${table}`,
    );
    return EXIT_OK;
  }

  if (sub === 'show' || sub === 'get') {
    const name = requireArg(rest[0], 'preset 名称');
    const found = await readPreset(name, ctx.env);
    if (!found) {
      throw new CliUsageError(`未找到预设：${name}。运行 aap preset list 查看已有预设。`);
    }
    emitResult(ctx, found, `预设：${found.name}\n文件：${found.file}\n${JSON.stringify(found.spec, null, 2)}`);
    return EXIT_OK;
  }

  if (sub === 'save' || sub === 'add') {
    const name = requireArg(rest[0], 'preset 名称');
    const fromFile = flagString(args, 'from')?.trim();
    let payload: unknown;
    if (fromFile) {
      try {
        payload = JSON.parse(await readFile(fromFile, 'utf8'));
      } catch (error) {
        throw new CliUsageError(`无法读取预设文件 ${fromFile}：${error instanceof Error ? error.message : String(error)}`);
      }
    } else {
      payload = await readJsonObjectFlag(args, 'spec', { required: true, stdin: ctx.stdin });
    }
    try {
      const saved = await savePreset(name, payload, ctx.env);
      emitResult(ctx, saved, `已保存预设 ${saved.name} → ${saved.file}\n使用方式：aap run --preset ${saved.name} --json`);
    } catch (error) {
      throw new CliUsageError(error instanceof Error ? error.message : String(error));
    }
    return EXIT_OK;
  }

  if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
    const name = requireArg(rest[0], 'preset 名称');
    let removed: boolean;
    try {
      removed = await deletePreset(name, ctx.env);
    } catch (error) {
      throw new CliUsageError(error instanceof Error ? error.message : String(error));
    }
    if (!removed) {
      throw new CliUsageError(`未找到预设：${name}`);
    }
    emitResult(ctx, { name, removed: true }, `已移除预设：${name}`);
    return EXIT_OK;
  }

  throw new CliUsageError(`未知 preset 子命令：${sub}。支持：list、show <name>、save <name>、remove <name>`);
}
