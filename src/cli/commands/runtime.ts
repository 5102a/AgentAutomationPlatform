import {
  CliUsageError,
  flagNonNegativeInt,
  requireArg,
  type ParsedArgs,
} from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, renderTable, shortId } from '../format.ts';

/**
 * 运行态控制面命令域（全部经 `@aap/sdk` 调用）：
 * - `aap worker list [--stale-ms N] | drain <workerId> | reap [--stale-ms N]`
 */

export async function runWorkerCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<void> {
  const sub = action ?? 'list';
  if (sub === 'list') {
    const staleAfterMs = flagNonNegativeInt(args, 'stale-ms', { min: 1 });
    const view = await ctx.client.listWorkers(staleAfterMs);
    const header = `Worker 汇总：总 ${view.summary.total}（在线 ${view.summary.alive} · 活跃 ${view.summary.active} · 排水 ${view.summary.draining} · 已停 ${view.summary.stopped}）\n`;
    const table = renderTable(
      ['Worker ID', '状态', '存活', '在途/上限', '发行 SHA', '最后心跳'],
      view.workers.map(w => [
        w.workerId,
        w.status,
        w.alive ? 'yes' : 'no',
        `${w.inflight}/${w.maxConcurrency}`,
        shortId(w.releaseSha, 10),
        w.lastHeartbeatAt.slice(0, 19),
      ]),
    );
    emitResult(ctx, view, header + table);
    return;
  }
  if (sub === 'drain') {
    const id = requireArg(rest[0], 'workerId');
    const view = await ctx.client.drainWorker(id);
    emitResult(ctx, view, `已请求 Worker ${view.workerId} 优雅排水（当前状态 ${view.status}，在途 ${view.inflight}）。`);
    return;
  }
  if (sub === 'reap') {
    const staleAfterMs = flagNonNegativeInt(args, 'stale-ms', { min: 1 });
    const res = await ctx.client.reapDeadWorkers(staleAfterMs);
    emitResult(
      ctx,
      res,
      res.reapedWorkers.length === 0
        ? '回收完成：没有心跳超时的僵尸 Worker。'
        : `回收完成：清理 ${res.reapedWorkers.length} 个失联 Worker（${res.reapedWorkers.join(', ')}），释放 ${res.releasedStepCount} 个租约。`,
    );
    return;
  }
  throw new CliUsageError(`未知 worker 子命令：${sub}。支持：list、drain <workerId>、reap`);
}
