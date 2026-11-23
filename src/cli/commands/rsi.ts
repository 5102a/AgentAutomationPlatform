import {
  CliUsageError,
  flagNonNegativeInt,
  readJsonObjectFlag,
  requireArg,
  requireFlagString,
  type ParsedArgs,
} from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, renderTable, shortId } from '../format.ts';

/**
 * RSI 自迭代与多轨优化器治理命令域（全部经 `@aap/sdk` 调用）：
 * - `aap rsi status`
 * - `aap rsi improvements`
 * - `aap rsi roadmap`
 * - `aap rsi tracks`
 * - `aap rsi audit-proposal (--proposal <json> | --proposal-file <path>)`
 * - `aap rsi proposals [--limit N]`
 * - `aap rsi record-proposal (--proposal <json> | --proposal-file <path>)`
 * - `aap rsi approve-proposal <proposalId> --by <approver>`
 */

/** 服务端 `optimizer/proposals` 的列表上限：1..500，缺省 50。 */
const PROPOSAL_LIMIT = { min: 1, max: 500 } as const;

/** 提案载荷两处入口共用：必需对象 + 与 `readJsonObjectFlag` 的空值收窄。 */
async function requireProposalJson(ctx: CliContext, args: ParsedArgs) {
  const proposal = await readJsonObjectFlag(args, 'proposal', { required: true, stdin: ctx.stdin });
  if (proposal === undefined) {
    throw new CliUsageError('必须通过 --proposal 或 --proposal-file 提供提案 JSON 对象。');
  }
  return proposal;
}

export async function runRsiCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<void> {
  const sub = action ?? 'status';

  if (sub === 'status') {
    const view = await ctx.client.getRsi();
    emitResult(ctx, view, JSON.stringify(view, null, 2));
    return;
  }

  if (sub === 'improvements') {
    const items = await ctx.client.listImprovements();
    const table = renderTable(
      ['阶段', '状态', '基线', '候选', '更新时间', '标题'],
      items.map(i => [
        i.stage,
        i.status,
        shortId(i.baseSha, 8),
        shortId(i.candidateSha, 8),
        i.updatedAt.slice(0, 19),
        i.title,
      ]),
    );
    emitResult(ctx, items, table);
    return;
  }

  if (sub === 'roadmap') {
    const snap = await ctx.client.getRoadmap();
    const table = renderTable(
      ['阶段', '状态', '基线', '候选', '标题'],
      snap.phases.map(p => [
        String(p.phaseNo),
        p.status,
        shortId(p.baseSha, 8),
        shortId(p.candidateSha, 8),
        p.title,
      ]),
    );
    emitResult(ctx, snap, table);
    return;
  }

  if (sub === 'tracks') {
    const view = await ctx.client.getOptimizerTracks();
    const header = `本轮调度裁决：${view.allocation.selectedTrack ?? '全部暂停'}（${view.allocation.reason}，轮次 ${view.allocation.round}）\n`;
    const table = renderTable(
      ['轨道', '支持盲测', '剩余配额', '总评测', '晋级', '连拒', 'STOP'],
      view.tracks.map(t => [
        t.track,
        t.evaluationSupported ? 'yes' : 'no',
        t.activeEpoch ? String(t.activeEpoch.remainingEvals) : '-',
        String(t.totalEvaluations),
        String(t.promotions),
        String(t.consecutiveRejections),
        t.stopped ? 'STOP' : 'no',
      ]),
    );
    emitResult(ctx, view, header + table);
    return;
  }

  if (sub === 'audit-proposal') {
    const proposal = await requireProposalJson(ctx, args);
    const verdict = await ctx.client.auditOptimizerProposal(proposal);
    const lines = [
      `审计结论：approved=${verdict.approved} · requiresHumanApproval=${verdict.requiresHumanApproval} · code=${verdict.reasonCode}`,
      ...verdict.violations.map(v => `- [${v.code}] ${v.field}: ${v.detail}`),
    ];
    emitResult(ctx, verdict, lines.join('\n'));
    return;
  }

  if (sub === 'proposals') {
    const limit = flagNonNegativeInt(args, 'limit', PROPOSAL_LIMIT);
    const view = await ctx.client.listOptimizerProposals(limit);
    const table = renderTable(
      ['提案 ID', '类型', '裁决', '需人批', '已批', '审批人', '时间'],
      view.proposals.map(p => [
        shortId(p.proposalId, 16),
        p.kind,
        p.verdict,
        p.requiresHumanApproval ? 'yes' : 'no',
        p.approved ? 'yes' : 'no',
        p.approver ?? '-',
        p.createdAt.slice(0, 19),
      ]),
    );
    emitResult(ctx, view, table);
    return;
  }

  if (sub === 'record-proposal') {
    const proposal = await requireProposalJson(ctx, args);
    const stored = await ctx.client.recordOptimizerProposal(proposal);
    emitResult(ctx, stored, `提案已落库：${stored.proposalId}（verdict=${stored.verdict}，requiresHumanApproval=${stored.requiresHumanApproval}）`);
    return;
  }

  if (sub === 'approve-proposal') {
    const id = requireArg(rest[0], 'proposalId');
    const approver = requireFlagString(args, 'by', '审批人标识');
    const approved = await ctx.client.approveOptimizerProposal(id, approver);
    emitResult(ctx, approved, `提案 ${approved.proposalId} 已获人工批准（approver=${approved.approver}，at=${approved.approvedAt}）。`);
    return;
  }

  throw new CliUsageError(
    `未知 rsi 子命令：${sub}。支持：status、improvements、roadmap、tracks、audit-proposal、proposals、record-proposal、approve-proposal`,
  );
}
