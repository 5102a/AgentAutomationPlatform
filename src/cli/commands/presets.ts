import { readFile } from 'node:fs/promises';
import type { JsonObject } from '@aap/sdk';
import {
  CliUsageError,
  flagBool,
  flagString,
  readJsonObjectFlag,
  requireArg,
  requireFlagString,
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
import { resolveTaskId } from '../task-id.ts';

/**
 * 本机可复用泛任务预设管理：
 * - `aap preset list [--json]`（离线）
 * - `aap preset show <name> [--json]`（离线）
 * - `aap preset save <name> (--from <file.json> | --spec <json> | --spec-file <path|->) [--json]`（离线）
 * - `aap preset capture <name> --from-task <taskId> [--auto-accept] [--json]`（从已执行任务提炼可复用配方）
 * - `aap preset remove <name> [--json]`（离线）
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

  if (sub === 'capture') {
    const name = requireArg(rest[0], 'preset 名称');
    const rawTaskId = requireFlagString(args, 'from-task', '源任务 ID（支持短前缀）');
    const taskId = await resolveTaskId(ctx, rawTaskId);
    const detail = await ctx.client.getTask(taskId, ctx.signal);
    const taskInput = (detail.task.input ?? {}) as Record<string, unknown>;
    // 剥离一次性环境字段（如 baseCommit / repository / originalRequest），保留可复用配置
    const reusableInput: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(taskInput)) {
      if (['baseCommit', 'repository', 'originalRequest', 'allowedPaths'].includes(k)) continue;
      reusableInput[k] = v;
    }
    const paths = Array.isArray(taskInput.allowedPaths)
      ? taskInput.allowedPaths.filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
      : undefined;
    const goalText = detail.task.goal?.objective
      || (typeof taskInput.originalRequest === 'string' ? taskInput.originalRequest : detail.task.title);
    const acceptance = Array.isArray(detail.task.goal?.acceptance)
      ? detail.task.goal.acceptance.filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
      : undefined;
    const autoAccept = flagBool(args, 'auto-accept', false);

    try {
      const saved = await savePreset(name, {
        workflow: detail.task.workflow,
        title: detail.task.title,
        goal: goalText,
        description: `从任务 ${detail.task.id.slice(0, 12)} 提炼的可复用配方`,
        ...(paths && paths.length > 0 ? { paths } : {}),
        ...(acceptance && acceptance.length > 0 ? { acceptance } : {}),
        ...(Object.keys(reusableInput).length > 0 ? { input: reusableInput as JsonObject } : {}),
        ...(autoAccept ? { autoAccept: true } : {}),
      }, ctx.env);
      emitResult(
        ctx,
        { ...saved, sourceTaskId: detail.task.id },
        `已从任务 ${detail.task.id.slice(0, 12)} 提炼预设 ${saved.name} → ${saved.file}\n复用方式：aap run --preset ${saved.name} --json`,
      );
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

  throw new CliUsageError(`未知 preset 子命令：${sub}。支持：list、show <name>、save <name>、capture <name> --from-task <taskId>、remove <name>`);
}
