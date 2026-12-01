import { resolve } from 'node:path';
import { CliUsageError, flagInt, flagString, requireArg, type ParsedArgs } from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, EXIT_ERROR, EXIT_OK, renderTable, shortId } from '../format.ts';
import { listRuntimeSlots, reclaimStaleSlots, resolveRuntimeSlotsDir } from '../../execution/runtime-slots.ts';
import {
  drainMergeQueue,
  listMergeQueue,
  removeMergeQueueItem,
  resolveMergeQueueDir,
  retryMergeQueueItem,
} from '../merge-queue.ts';
import { detectWorkspaceContext } from './run.ts';

/**
 * 并发软件工厂基础设施命令域（离线可用）：
 * - `aap slot list [--json]`
 * - `aap slot reclaim [--json]`
 * - `aap merge-queue list [--repo <path>] [--json]`
 * - `aap merge-queue drain [--repo <path>] [--max-cas-retries N] [--json]`
 * - `aap merge-queue retry <itemId> [--repo <path>] [--json]`
 * - `aap merge-queue remove <itemId> [--repo <path>] [--json]`
 */

export async function runSlotCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
): Promise<number> {
  const sub = action ?? 'list';
  if (rest.length > 0) {
    throw new CliUsageError(`slot ${sub} 不接受多余位置参数：${rest.join(' ')}`);
  }

  const slotsDir = resolveRuntimeSlotsDir({ env: ctx.env });
  if (sub === 'list') {
    const slots = await listRuntimeSlots({ env: ctx.env });
    const occupied = slots.filter(s => s.state === 'occupied').length;
    const stale = slots.filter(s => s.state === 'stale').length;
    const free = slots.filter(s => s.state === 'free').length;
    const table = renderTable(
      ['槽位', '状态', '端口(FE/BE/Prev)', '测试库/Profile', '持有方 / 说明'],
      slots.map(s => [
        `slot-${s.slotId}`,
        s.state,
        s.lease ? `${s.lease.frontendPort}/${s.lease.backendPort}/${s.lease.previewPort}` : '-',
        s.lease ? `${s.lease.testDbSchema} / ${s.lease.browserProfile}` : '-',
        s.state === 'occupied' && s.lease
          ? `${s.lease.owner} (PID=${s.lease.pid})`
          : s.state === 'stale'
            ? `僵尸：${s.staleReason ?? '已过期'}`
            : '空闲',
      ]),
    );
    emitResult(
      ctx,
      { slotsDir, summary: { total: slots.length, occupied, stale, free }, slots },
      `动态运行槽位池（${slotsDir}）：总计 ${slots.length}（占用 ${occupied} · 僵尸 ${stale} · 空闲 ${free}）\n${table}`,
    );
    return EXIT_OK;
  }

  if (sub === 'reclaim') {
    const result = await reclaimStaleSlots({ env: ctx.env });
    const lines = [
      `槽位回收完成（${slotsDir}）：已回收 ${result.reclaimed.length} 个僵尸槽位，当前活跃占用 ${result.remainingOccupied} 个。`,
      ...result.reclaimed.map(r => `  - slot-${r.slotId}：${r.reason}`),
    ];
    emitResult(ctx, { slotsDir, ...result }, lines.join('\n'));
    return EXIT_OK;
  }

  throw new CliUsageError(`未知 slot 子命令：${sub}。支持：list、reclaim`);
}

async function resolveQueueRepoRoot(args: ParsedArgs): Promise<string> {
  const raw = flagString(args, 'repo')?.trim();
  if (raw) {
    const detected = await detectWorkspaceContext(resolve(raw));
    return detected.repository;
  }
  const detected = await detectWorkspaceContext(process.cwd());
  return detected.repository;
}

export async function runMergeQueueCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<number> {
  const sub = action ?? 'list';
  const repoRoot = await resolveQueueRepoRoot(args);
  const queueDir = resolveMergeQueueDir({ env: ctx.env });

  if (sub === 'list') {
    const queue = await listMergeQueue(repoRoot, { env: ctx.env });
    const table = renderTable(
      ['条目 ID', '状态', '目标分支', '尝试', '合流 SHA', '标题 / 说明'],
      queue.items.map(item => [
        shortId(item.id, 12),
        item.status,
        item.targetBranch ?? '(当前分支)',
        String(item.attempts),
        item.integrationSha ? item.integrationSha.slice(0, 10) : '-',
        item.error ? `${item.title.slice(0, 28)} | 错误: ${item.error.slice(0, 40)}` : item.title.slice(0, 56),
      ]),
    );
    emitResult(
      ctx,
      { queueDir, ...queue },
      `合流队列（${queue.repoRoot}，共 ${queue.items.length} 项）：\n${table}`,
    );
    return EXIT_OK;
  }

  if (sub === 'drain') {
    const maxCasRetries = flagInt(args, 'max-cas-retries');
    if (maxCasRetries !== undefined && (maxCasRetries < 0 || maxCasRetries > 10)) {
      throw new CliUsageError(`--max-cas-retries 须在 0..10 之间，收到：${maxCasRetries}`);
    }
    const result = await drainMergeQueue(repoRoot, {
      env: ctx.env,
      ...(maxCasRetries !== undefined ? { maxCasRetries } : {}),
    });
    const table = renderTable(
      ['条目 ID', '终态', '合流 SHA', '说明'],
      result.processed.map(item => [
        shortId(item.id, 12),
        item.status,
        item.integrationSha ? item.integrationSha.slice(0, 10) : '-',
        item.error ? item.error.slice(0, 64) : item.title.slice(0, 48),
      ]),
    );
    emitResult(
      ctx,
      { queueDir, ...result },
      `合流队列排干完成（${result.repoRoot}）：成功 ${result.mergedCount} · 失败 ${result.failedCount} · 剩余排队 ${result.remainingQueued}\n${table}`,
    );
    return result.failedCount > 0 ? EXIT_ERROR : EXIT_OK;
  }

  if (sub === 'retry') {
    const itemId = requireArg(rest[0], 'itemId');
    const updated = await retryMergeQueueItem(repoRoot, itemId, { env: ctx.env });
    emitResult(
      ctx,
      updated,
      `已将合流条目 ${shortId(updated.id, 12)}（${updated.title}）重新放回 queued，请运行 aap merge-queue drain 执行合流。`,
    );
    return EXIT_OK;
  }

  if (sub === 'remove' || sub === 'rm') {
    const itemId = requireArg(rest[0], 'itemId');
    const removed = await removeMergeQueueItem(repoRoot, itemId, { env: ctx.env });
    emitResult(
      ctx,
      { deleted: true, item: removed },
      `已从合流队列移除条目：${shortId(removed.id, 12)}（${removed.title}）`,
    );
    return EXIT_OK;
  }

  throw new CliUsageError(`未知 merge-queue 子命令：${sub}。支持：list、drain、retry <itemId>、remove <itemId>`);
}
