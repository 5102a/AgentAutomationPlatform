import { readFile } from 'node:fs/promises';
import {
  CliUsageError,
  flagBool,
  flagInt,
  flagString,
  type ParsedArgs,
} from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, renderTable, shortId } from '../format.ts';
import { normalizeRunSpec, type TaskRunSpec } from '../presets.ts';
import { detectWorkspaceContext, executeSingleRunSpec } from './run.ts';

interface BatchItemResult {
  readonly index: number;
  readonly ok: boolean;
  readonly title: string;
  readonly workflow?: string;
  readonly taskId?: string;
  readonly status?: string;
  readonly durationMs?: number;
  readonly autoAccepted?: boolean;
  readonly nextAction?: unknown;
  readonly error?: string;
}

/**
 * `aap batch --from <tasks.json|-> [--concurrency 1..30] [--auto-accept] [--no-wait] [--dry-run] [--json]`
 *
 * 面向多任务并行端到端交付的批量编排入口：
 * - 单条任务失败隔离，不中断其余并发任务；
 * - 支持高达 30 路并发，充分释放 DeepSeek v4.1 Flash 高并发吞吐；
 * - 统一返回汇总指标与每条任务的 taskId / status / durationMs / nextAction。
 */
export async function runBatchCommand(
  ctx: CliContext,
  args: ParsedArgs,
): Promise<void> {
  const fromPath = flagString(args, 'from')?.trim();
  if (!fromPath) {
    throw new CliUsageError('必须通过 --from <tasks.json|-> 指定批量任务清单文件。');
  }

  const concurrency = flagInt(args, 'concurrency') ?? 3;
  if (concurrency < 1 || concurrency > 30) {
    throw new CliUsageError(`--concurrency 必须在 1..30 之间，收到：${concurrency}`);
  }
  const timeoutMs = flagInt(args, 'timeout-ms') ?? 600_000;
  if (timeoutMs <= 0) {
    throw new CliUsageError(`--timeout-ms 需要正整数，收到：${timeoutMs}`);
  }
  const dryRun = flagBool(args, 'dry-run', false);
  const noWait = flagBool(args, 'no-wait', false);
  const autoAccept = flagBool(args, 'auto-accept', false);

  let rawParsed: unknown;
  try {
    const rawText = fromPath === '-'
      ? (ctx.stdin ? await ctx.stdin() : '')
      : await readFile(fromPath, 'utf8');
    rawParsed = JSON.parse(rawText);
  } catch (error) {
    throw new CliUsageError(`无法读取批量任务清单 ${fromPath}：${error instanceof Error ? error.message : String(error)}`);
  }

  const rawList = Array.isArray(rawParsed)
    ? rawParsed
    : (rawParsed && typeof rawParsed === 'object' && Array.isArray((rawParsed as { tasks?: unknown }).tasks)
      ? (rawParsed as { tasks: unknown[] }).tasks
      : null);
  if (!rawList || rawList.length === 0) {
    throw new CliUsageError('批量任务清单必须是非空 JSON 数组，或包含非空 tasks 数组的对象。');
  }

  const specs: TaskRunSpec[] = rawList.map((item, idx) => {
    try {
      return normalizeRunSpec(item);
    } catch (error) {
      throw new CliUsageError(`第 ${idx + 1} 条任务规格无效：${error instanceof Error ? error.message : String(error)}`);
    }
  });

  const [workflows, workspace] = await Promise.all([
    ctx.client.listWorkflows(ctx.signal),
    detectWorkspaceContext(process.cwd()),
  ]);
  if (workflows.length === 0) {
    throw new CliUsageError('当前 AAP 服务未注册任何可用工作流。');
  }

  const startedAt = Date.now();
  const results: BatchItemResult[] = new Array(specs.length);
  let cursor = 0;

  const runWorker = async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= specs.length) return;
      const spec = specs[idx]!;
      const itemStart = Date.now();
      try {
        const res = await executeSingleRunSpec(ctx, spec, {
          workflows,
          workspace,
          dryRun,
          noWait,
          autoAccept,
          timeoutMs: spec.timeoutMs ?? timeoutMs,
        });
        const status = dryRun ? 'dry-run' : (res.detail?.task.status ?? 'queued');
        results[idx] = {
          index: idx,
          ok: status !== 'failed' && status !== 'rejected',
          title: res.title,
          workflow: res.workflow,
          ...(res.id ? { taskId: res.id } : {}),
          status,
          durationMs: Date.now() - itemStart,
          ...(res.autoAccepted !== undefined ? { autoAccepted: res.autoAccepted } : {}),
          ...(res.nextAction ? { nextAction: res.nextAction } : {}),
        };
      } catch (error) {
        results[idx] = {
          index: idx,
          ok: false,
          title: spec.title ?? spec.goal ?? `#${idx + 1}`,
          ...(spec.workflow ? { workflow: spec.workflow } : {}),
          status: 'error',
          durationMs: Date.now() - itemStart,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, specs.length) }, () => runWorker()));

  const succeeded = results.filter(r => r.ok).length;
  const failed = results.length - succeeded;
  const totalDurationMs = Date.now() - startedAt;
  const summary = {
    dryRun,
    concurrency,
    totalDurationMs,
    total: results.length,
    succeeded,
    failed,
    items: results,
  };

  const table = renderTable(
    ['#', '状态', '任务 ID', '工作流', '标题 / 错误'],
    results.map(r => [
      String(r.index + 1),
      r.status ?? '-',
      r.taskId ? shortId(r.taskId, 12) : '-',
      r.workflow ?? '-',
      r.error ? `错误: ${r.error.slice(0, 60)}` : r.title,
    ]),
  );
  emitResult(
    ctx,
    summary,
    `批量交付${dryRun ? '（dry-run）' : ''}完成：共 ${results.length} 条 · 成功 ${succeeded} · 失败 ${failed}\n${table}`,
  );
}
