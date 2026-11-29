import {
  CliUsageError,
  flagBool,
  flagBoundedNumber,
  flagEnum,
  flagInt,
  flagString,
  requireArg,
  type ParsedArgs,
} from '../args.ts';
import type { CliContext } from '../context.ts';
import {
  approveDreamDraft,
  editDreamDraft,
  getDreamDraft,
  getDreamRun,
  installDreamSkillDraft,
  listDreamDrafts,
  listDreamRuns,
  MAX_DRAFTS_PER_RUN,
  MAX_PENDING_DRAFTS,
  readDreamState,
  rejectDreamDraft,
  removeDreamDraft,
  runDreamConsolidation,
  SKILL_CLIENT_TARGETS,
  type DreamDraftStatus,
} from '../dream-engine.ts';
import { emitResult, EXIT_OK, renderTable } from '../format.ts';
import { resolveDreamDir } from '../aap-home.ts';

const DRAFT_STATUS_FILTERS: readonly (DreamDraftStatus | 'all')[] = [
  'pending',
  'approved',
  'rejected',
  'installed',
  'all',
];

/**
 * 离线 AutoDream 巩固与草案管理命令域（全部托管在 AAP 本机目录，零污染消费者仓库）：
 * - `aap dream run [--scope <scope>] [--since <days>] [--max-drafts <1..3>] [--min-hits <N>] [--min-success-rate <0.5..1>] [--dry-run] [--json]`
 * - `aap dream status [--json]`
 * - `aap dream list [--limit N] [--json]`
 * - `aap dream show <runId> [--json]`
 * - `aap dream draft list [--status pending|approved|rejected|installed|all] [--json]`
 * - `aap dream draft show <draftId> [--json]`
 * - `aap dream draft edit <draftId> [--title ...] [--summary ...] [--content ...] [--json]`
 * - `aap dream draft approve <draftId> [--note ...] [--json]`
 * - `aap dream draft reject <draftId> [--note ...] [--json]`
 * - `aap dream draft install <draftId> (--client claude|codex|cursor|agents | --target-dir <dir>) [--json]`
 * - `aap dream draft remove <draftId> [--json]`
 */
export async function runDreamCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<number> {
  const sub = action ?? 'status';

  if (sub === 'status') {
    const [state, drafts] = await Promise.all([
      readDreamState(ctx.env),
      listDreamDrafts({ status: 'all', env: ctx.env }),
    ]);
    const counts = {
      pending: drafts.filter(d => d.status === 'pending').length,
      approved: drafts.filter(d => d.status === 'approved').length,
      installed: drafts.filter(d => d.status === 'installed').length,
      rejected: drafts.filter(d => d.status === 'rejected').length,
    };
    const payload = {
      dreamDir: resolveDreamDir(ctx.env),
      state,
      drafts: counts,
      budget: {
        maxDraftsPerRun: MAX_DRAFTS_PER_RUN,
        maxPendingDrafts: MAX_PENDING_DRAFTS,
      },
    };
    emitResult(
      ctx,
      payload,
      `AutoDream 状态（${payload.dreamDir}）：累计运行 ${state.totalRuns} 次 · 上次 ${state.lastRunAt ?? '从未'}\n`
      + `草案池：待审 ${counts.pending}/${MAX_PENDING_DRAFTS} · 已批 ${counts.approved} · 已安装 ${counts.installed} · 已拒 ${counts.rejected}`,
    );
    return EXIT_OK;
  }

  if (sub === 'run') {
    const scope = flagString(args, 'scope');
    const sinceDays = flagInt(args, 'since');
    if (sinceDays !== undefined && sinceDays < 1) {
      throw new CliUsageError(`--since 需要正整数天数，收到：${sinceDays}`);
    }
    const maxDrafts = flagInt(args, 'max-drafts');
    if (maxDrafts !== undefined && (maxDrafts < 1 || maxDrafts > MAX_DRAFTS_PER_RUN)) {
      throw new CliUsageError(`--max-drafts 必须在 1..${MAX_DRAFTS_PER_RUN} 之间，收到：${maxDrafts}`);
    }
    const minEvidenceHits = flagInt(args, 'min-hits');
    if (minEvidenceHits !== undefined && minEvidenceHits < 1) {
      throw new CliUsageError(`--min-hits 需要正整数，收到：${minEvidenceHits}`);
    }
    const minSuccessRate = flagBoundedNumber(args, 'min-success-rate', { min: 0.5, max: 1, label: '0.5..1' });
    const dryRun = flagBool(args, 'dry-run', false);
    const receipt = await runDreamConsolidation({
      ...(scope ? { scope } : {}),
      ...(sinceDays !== undefined ? { sinceDays } : {}),
      ...(maxDrafts !== undefined ? { maxDrafts } : {}),
      ...(minEvidenceHits !== undefined ? { minEvidenceHits } : {}),
      ...(minSuccessRate !== undefined ? { minSuccessRate } : {}),
      dryRun,
      env: ctx.env,
    });
    const phase = dryRun ? '预览（--dry-run 未落盘）' : '完成';
    emitResult(
      ctx,
      receipt,
      `AutoDream 巩固${phase}（${receipt.runId}）：\n`
      + `- 记忆减法：淘汰 ${receipt.prunedCount} 条，归并 ${receipt.compactedGroups} 组（减少 ${receipt.compactedRemoved} 条）\n`
      + `- 草案克制提炼：扫描 Dev Trace ${receipt.scannedTraces} 份，新增草案 ${receipt.createdDraftIds.length} 条（受预算跳过 ${receipt.skippedByBudget} 条，待审 ${receipt.pendingDraftsAfter}/${receipt.budget.maxPendingDrafts}）`,
    );
    return EXIT_OK;
  }

  if (sub === 'list') {
    const limit = flagInt(args, 'limit') ?? 20;
    if (limit < 1) throw new CliUsageError(`--limit 需要正整数，收到：${limit}`);
    const runs = await listDreamRuns({ limit, env: ctx.env });
    const table = renderTable(
      ['运行 ID', '时间', '淘汰', '归并', '新增草案', '待审池'],
      runs.map(r => [
        r.runId,
        r.startedAt.slice(0, 19),
        String(r.prunedCount),
        String(r.compactedRemoved),
        String(r.createdDraftIds.length),
        `${r.pendingDraftsAfter}/${r.budget.maxPendingDrafts}`,
      ]),
    );
    emitResult(ctx, { total: runs.length, runs }, `AutoDream 运行历史（共 ${runs.length} 条）：\n${table}`);
    return EXIT_OK;
  }

  if (sub === 'show') {
    const runId = requireArg(rest[0], 'runId');
    const run = await getDreamRun(runId, ctx.env);
    if (!run) throw new CliUsageError(`未找到 AutoDream 运行回执：${runId}`);
    emitResult(ctx, run, JSON.stringify(run, null, 2));
    return EXIT_OK;
  }

  if (sub === 'draft' || sub === 'drafts') {
    const draftAction = rest[0] ?? 'list';
    const draftRest = rest.slice(1);

    if (draftAction === 'list') {
      const status = flagEnum(args, 'status', DRAFT_STATUS_FILTERS) ?? 'all';
      const drafts = await listDreamDrafts({ status, env: ctx.env });
      const table = renderTable(
        ['草案 ID', '类型', '状态', '作用域', '证据数', '标题'],
        drafts.map(d => [d.id, d.kind, d.status, d.scope, String(d.evidenceCount), d.title.slice(0, 36)]),
      );
      emitResult(ctx, { total: drafts.length, drafts }, `AutoDream 草案列表（共 ${drafts.length} 条）：\n${table}`);
      return EXIT_OK;
    }

    if (draftAction === 'show' || draftAction === 'get') {
      const id = requireArg(draftRest[0], 'draftId');
      const draft = await getDreamDraft(id, ctx.env);
      if (!draft) throw new CliUsageError(`未找到 AutoDream 草案：${id}`);
      emitResult(
        ctx,
        draft,
        `草案 ${draft.id}（${draft.kind} / ${draft.status} / scope=${draft.scope} / 证据=${draft.evidenceCount}）\n`
        + `标题：${draft.title}\n摘要：${draft.summary}\n---\n${draft.content}`,
      );
      return EXIT_OK;
    }

    if (draftAction === 'edit' || draftAction === 'update') {
      const id = requireArg(draftRest[0], 'draftId');
      const title = flagString(args, 'title');
      const summary = flagString(args, 'summary');
      const content = flagString(args, 'content');
      if (title === undefined && summary === undefined && content === undefined) {
        throw new CliUsageError('draft edit 至少需要指定一个字段（--title / --summary / --content）。');
      }
      const updated = await editDreamDraft(id, {
        ...(title !== undefined ? { title } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(content !== undefined ? { content } : {}),
      }, ctx.env);
      if (!updated) throw new CliUsageError(`未找到 AutoDream 草案：${id}`);
      emitResult(ctx, updated, `已更新草案 ${updated.id}：${updated.title}`);
      return EXIT_OK;
    }

    if (draftAction === 'approve') {
      const id = requireArg(draftRest[0], 'draftId');
      const note = flagString(args, 'note');
      let approved;
      try {
        approved = await approveDreamDraft(id, { ...(note ? { note } : {}), env: ctx.env });
      } catch (error) {
        throw new CliUsageError(error instanceof Error ? error.message : String(error));
      }
      const extra = approved.stagedSkillPath
        ? `（Skill 母本已写入 AAP 托管目录：${approved.stagedSkillPath}；如需安装到用户客户端，请显式执行 aap dream draft install ${approved.id} --client <claude|codex|cursor|agents>）`
        : '（已晋升写入 AAP 托管记忆库 pinned 层）';
      emitResult(ctx, approved, `已批准草案 ${approved.id}${extra}`);
      return EXIT_OK;
    }

    if (draftAction === 'reject') {
      const id = requireArg(draftRest[0], 'draftId');
      const note = flagString(args, 'note');
      let rejected;
      try {
        rejected = await rejectDreamDraft(id, { ...(note ? { note } : {}), env: ctx.env });
      } catch (error) {
        throw new CliUsageError(error instanceof Error ? error.message : String(error));
      }
      emitResult(ctx, rejected, `已拒绝草案 ${rejected.id}`);
      return EXIT_OK;
    }

    if (draftAction === 'install') {
      const id = requireArg(draftRest[0], 'draftId');
      const client = flagEnum(args, 'client', SKILL_CLIENT_TARGETS);
      const targetDir = flagString(args, 'target-dir');
      let result;
      try {
        result = await installDreamSkillDraft(id, {
          ...(client ? { client } : {}),
          ...(targetDir ? { targetDir } : {}),
          env: ctx.env,
        });
      } catch (error) {
        throw new CliUsageError(error instanceof Error ? error.message : String(error));
      }
      emitResult(
        ctx,
        result,
        `已将 Skill 草案 ${result.draft.id} 安装到用户目录：${result.installedFile}（母本由 AAP 托管于 ${result.draft.stagedSkillPath ?? '-'}）`,
      );
      return EXIT_OK;
    }

    if (draftAction === 'remove' || draftAction === 'rm' || draftAction === 'delete') {
      const id = requireArg(draftRest[0], 'draftId');
      const removed = await removeDreamDraft(id, ctx.env);
      if (!removed) throw new CliUsageError(`未找到 AutoDream 草案：${id}`);
      emitResult(ctx, { id, removed: true }, `已删除草案：${id}`);
      return EXIT_OK;
    }

    throw new CliUsageError(`未知 dream draft 子命令：${draftAction}。支持：list、show、edit、approve、reject、install、remove`);
  }

  throw new CliUsageError(`未知 dream 子命令：${sub}。支持：status、run、list、show、draft`);
}
