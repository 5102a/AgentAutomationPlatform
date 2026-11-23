import type {
  CreateDevTrackInput,
  DevTrackStatus,
  IntegrationBatchStatus,
} from '@aap/sdk';
import {
  CliUsageError,
  flagBool,
  flagInt,
  flagString,
  flagStrings,
  readJsonObjectFlag,
  requireArg,
  requireFlagString,
  type ParsedArgs,
} from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, renderTable, shortId } from '../format.ts';

/**
 * 并行开发轨道与集成合流命令域（全部经 `@aap/sdk` 调用）：
 * - `aap track list [--status <status>] [--base-sha <sha40>] [--limit N]`
 * - `aap track create (--input <json> | --input-file <path>) [--idempotency-key <key>]`
 * - `aap track preview-start <trackId> [--keep-schema]`
 * - `aap track preview-stop <trackId> [--no-drop-schema]`
 * - `aap integration list [--status <status>] [--limit N]`
 * - `aap integration create --batch-key <key> --track <trackKey> [--track <trackKey> ...] [--base-sha <sha40>] [--idempotency-key <key>]`
 */

export async function runTrackCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<void> {
  const sub = action ?? 'list';
  if (sub === 'list') {
    const status = flagString(args, 'status') as DevTrackStatus | undefined;
    const baseSha = flagString(args, 'base-sha');
    const limit = flagInt(args, 'limit');
    const view = await ctx.client.listDevTracks({
      ...(status ? { status } : {}),
      ...(baseSha ? { baseSha } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    const header = `开发轨道汇总：总 ${view.summary.total}（已验证 ${view.summary.byStatus.verified ?? 0} · 线上基线 ${shortId(view.stableReleaseSha, 10)}）\n`;
    const table = renderTable(
      ['ID', 'Key', '状态', '分支', '预览', '标题'],
      view.tracks.map(t => [
        shortId(t.id, 10),
        t.trackKey,
        t.status,
        t.branch,
        t.preview ? `${t.preview.status}${t.preview.port ? ':' + t.preview.port : ''}` : '-',
        t.title,
      ]),
    );
    emitResult(ctx, view, header + table);
    return;
  }
  if (sub === 'create') {
    const payload = await readJsonObjectFlag(args, 'input', { required: true, stdin: ctx.stdin });
    const idempotencyKey = flagString(args, 'idempotency-key');
    const created = await ctx.client.createDevTrack(payload as unknown as CreateDevTrackInput, idempotencyKey);
    emitResult(ctx, created, `已创建开发轨道：${created.id}（${created.trackKey} · ${created.status}）`);
    return;
  }
  if (sub === 'preview-start') {
    const trackId = requireArg(rest[0], 'trackId');
    const keepSchema = flagBool(args, 'keep-schema', false);
    const view = await ctx.client.startDevTrackPreview(trackId, keepSchema ? { keepSchema: true } : {});
    emitResult(
      ctx,
      view,
      `预览已就绪：轨道 ${view.track.trackKey} · ${view.preview.baseUrl ?? '无地址'}（schema=${view.preview.schema ?? '-'}）`,
    );
    return;
  }
  if (sub === 'preview-stop') {
    const trackId = requireArg(rest[0], 'trackId');
    const dropSchema = !flagBool(args, 'no-drop-schema', false);
    const view = await ctx.client.stopDevTrackPreview(trackId, { dropSchema });
    emitResult(
      ctx,
      view,
      `预览已停止：轨道 ${view.track.trackKey}（alreadyStopped=${view.alreadyStopped}，schemaDropped=${view.schemaDropped}）`,
    );
    return;
  }
  throw new CliUsageError(`未知 track 子命令：${sub}。支持：list、create、preview-start、preview-stop`);
}

export async function runIntegrationCommand(
  ctx: CliContext,
  action: string | undefined,
  _rest: readonly string[],
  args: ParsedArgs,
): Promise<void> {
  const sub = action ?? 'list';
  if (sub === 'list') {
    const status = flagString(args, 'status') as IntegrationBatchStatus | undefined;
    const limit = flagInt(args, 'limit');
    const view = await ctx.client.listIntegrationBatches({
      ...(status ? { status } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    const header = `集成批次汇总：总 ${view.summary.total}（线上稳定 SHA ${shortId(view.stableReleaseSha, 10)}）\n`;
    const table = renderTable(
      ['批次 Key', '状态', '轨道数', '候选 SHA', '更新时间'],
      view.batches.map(b => [
        b.batchKey,
        b.status,
        String(b.trackKeys.length),
        shortId(b.candidateSha, 10),
        b.updatedAt.slice(0, 19),
      ]),
    );
    emitResult(ctx, view, header + table);
    return;
  }
  if (sub === 'create' || sub === 'trigger') {
    const batchKey = requireFlagString(args, 'batch-key', '批次业务键');
    const trackKeys = flagStrings(args, 'track')
      .flatMap(v => v.split(','))
      .map(v => v.trim())
      .filter(Boolean);
    if (trackKeys.length === 0) {
      throw new CliUsageError('至少需要提供一个 --track <trackKey>（支持重复传参或逗号分隔）。');
    }
    const baseSha = flagString(args, 'base-sha');
    const idempotencyKey = flagString(args, 'idempotency-key');
    const res = await ctx.client.triggerIntegrationBatch(
      { batchKey, trackKeys, ...(baseSha ? { baseSha } : {}) },
      idempotencyKey,
    );
    const text = res.accepted
      ? `集成批次已受理：${res.batch?.batchKey ?? batchKey}（状态 ${res.batch?.status ?? '-'}，候选 ${shortId(res.batch?.candidateSha, 10)}）`
      : `集成批次被准入守卫拒绝（${res.rejects.length} 条原因）：\n`
        + res.rejects.map(r => `- [${r.trackKey}] ${r.code}: ${r.detail}`).join('\n');
    emitResult(ctx, res, text);
    return;
  }
  throw new CliUsageError(`未知 integration 子命令：${sub}。支持：list、create`);
}
