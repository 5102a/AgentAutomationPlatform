import type { ApprovalDecisionRequest, ContextEvidenceLineage, ContextKind, ContextScope, ContextVisibility } from '@aap/sdk';
import {
  CliUsageError,
  flagBool,
  flagEnum,
  flagString,
  readJsonObjectFlag,
  requireArg,
  requireEnumFlag,
  requireFlagString,
  type ParsedArgs,
} from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, renderTable, shortId } from '../format.ts';

/**
 * 决策收件箱、人工审批与外置共享上下文命令域（全部经 `@aap/sdk` 调用）：
 * - `aap inbox`
 * - `aap approval list [--status pending|all] [--task <taskId>]`
 * - `aap approval decide <approvalId> --decision approved|rejected|cancelled [--by <actor>] [--note <text>]`
 * - `aap context list <taskId> --project <projectId> [--scope task|project] [--scope-id <id>] [--key <key>] [--latest-only]`
 * - `aap context get <taskId> <contextId> --project <projectId>`
 * - `aap context write --scope task|project --scope-id <id> --project <projectId> --key <key> (--payload <json> | --payload-file <path>) [--author-task <id>] [--visibility scoped|project_shared]`
 */

/**
 * 命令层枚举白名单。
 *
 * 数组显式标注为 SDK 联合类型：SDK 一侧删值会在编译期报错，而运行期校验与类型收窄
 * 共用同一份数组，不存在「白名单已改、判断没改」的缝隙。
 */
const APPROVAL_STATUSES: readonly ('pending' | 'all')[] = ['pending', 'all'];
const APPROVAL_DECISIONS: readonly ApprovalDecisionRequest['decision'][] = [
  'approved',
  'rejected',
  'cancelled',
];
const CONTEXT_SCOPES: readonly ContextScope[] = ['task', 'project'];
const CONTEXT_VISIBILITIES: readonly ContextVisibility[] = ['scoped', 'project_shared'];
const CONTEXT_KINDS: readonly ContextKind[] = ['fact', 'decision', 'negative_constraint'];

export interface DecisionCard {
  readonly gate: 'gate1_contract_or_escalation' | 'gate2_final_review';
  readonly kind: 'approval' | 'review';
  readonly id: string;
  readonly taskId: string;
  readonly title: string;
  readonly summary: string;
  readonly recommendedAction: string;
  readonly command: string;
}

export async function runInbox(ctx: CliContext): Promise<void> {
  const inbox = await ctx.client.getDecisionInbox();
  const decisionCards: DecisionCard[] = [
    ...inbox.pendingApprovals.map(a => ({
      gate: 'gate1_contract_or_escalation' as const,
      kind: 'approval' as const,
      id: a.id,
      taskId: a.taskId,
      title: a.title,
      summary: `[${a.kind}] 任务 ${shortId(a.taskId, 12)} 等待人工拍板/契约确认`,
      recommendedAction: '核对契约或上升问题后放行，或附 --note 退回修订',
      command: `aap approval decide ${shortId(a.id, 12)} --decision approved --by cli-operator --json`,
    })),
    ...inbox.pendingReviews.map(t => ({
      gate: 'gate2_final_review' as const,
      kind: 'review' as const,
      id: t.id,
      taskId: t.id,
      title: t.title,
      summary: `[${t.workflow} v${t.version}] 已通过自动验证与独立评审，待终审放行`,
      recommendedAction: '查看验收证据包与截图后一键放行（多单并发配合 aap merge-queue drain 串行合入）',
      command: `aap task preview ${shortId(t.id, 12)} --json && aap task decide ${shortId(t.id, 12)} --decision accept --json`,
    })),
  ];

  const lines = [
    `待我决定：共 ${inbox.totalPending} 项（生成于 ${inbox.generatedAt}）`,
    '',
    `待审批 / Gate 1（${inbox.pendingApprovals.length}）：`,
    renderTable(
      ['审批 ID', '类型', '任务 ID', '标题'],
      inbox.pendingApprovals.map(a => [shortId(a.id, 12), a.kind, shortId(a.taskId, 12), a.title]),
    ),
    '',
    `待验收 / Gate 2（${inbox.pendingReviews.length}）：`,
    renderTable(
      ['任务 ID', '版本', '工作流', '标题'],
      inbox.pendingReviews.map(t => [shortId(t.id, 12), `v${t.version}`, t.workflow, t.title]),
    ),
    ...(decisionCards.length > 0 ? [
      '',
      '一屏压缩决策卡（按闸门归类）：',
      ...decisionCards.slice(0, 8).map((card, idx) =>
        `  [${idx + 1}] (${card.gate === 'gate1_contract_or_escalation' ? 'Gate 1' : 'Gate 2'}) ${card.title}\n`
        + `      摘要：${card.summary}\n`
        + `      建议：${card.recommendedAction}\n`
        + `      执行：$ ${card.command}`),
    ] : []),
  ];
  const suggestedActions = decisionCards.map(c => ({
    kind: c.kind,
    id: c.id,
    command: c.command,
  }));
  emitResult(ctx, { ...inbox, decisionCards, suggestedActions }, lines.join('\n'));
}

export async function runApprovalCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<void> {
  const sub = action ?? 'list';
  if (sub === 'list') {
    const status = flagEnum(args, 'status', APPROVAL_STATUSES);
    const taskId = flagString(args, 'task');
    const items = await ctx.client.listApprovals({
      ...(status ? { status } : {}),
      ...(taskId ? { taskId } : {}),
    });
    const table = renderTable(
      ['审批 ID', '状态', '类型', '任务 ID', '标题'],
      items.map(a => [shortId(a.id, 12), a.status, a.kind, shortId(a.taskId, 12), a.title]),
    );
    emitResult(ctx, items, table);
    return;
  }
  if (sub === 'decide') {
    const id = requireArg(rest[0], 'approvalId');
    const decision = requireEnumFlag(args, 'decision', APPROVAL_DECISIONS, '终态不可回退');
    const note = flagString(args, 'note');
    const body: ApprovalDecisionRequest = {
      decision,
      decisionBy: flagString(args, 'by') ?? 'cli-operator',
      ...(note !== undefined ? { decisionNote: note } : {}),
    };
    const record = await ctx.client.decideApproval(id, body);
    emitResult(ctx, record, `审批 ${record.id} 已落终态：${record.status}（操作人 ${record.decisionBy ?? '-'}）`);
    return;
  }
  throw new CliUsageError(`未知 approval 子命令：${sub}。支持：list、decide <approvalId>`);
}

export async function runContextCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<void> {
  const sub = action ?? 'list';
  if (sub === 'list') {
    const taskId = requireArg(rest[0], 'taskId');
    const projectId = requireFlagString(args, 'project', '项目 ID');
    const scope = flagEnum(args, 'scope', CONTEXT_SCOPES);
    const scopeId = flagString(args, 'scope-id');
    const key = flagString(args, 'key');
    const kind = flagEnum(args, 'kind', CONTEXT_KINDS);
    const includeSuperseded = flagBool(args, 'include-superseded', false);
    const latestOnly = flagBool(args, 'latest-only', false);
    const records = await ctx.client.listTaskContexts(taskId, projectId, {
      ...(scope ? { scope } : {}),
      ...(scopeId ? { scopeId } : {}),
      ...(key ? { key } : {}),
      ...(kind ? { kind } : {}),
      ...(includeSuperseded ? { includeSuperseded: true } : {}),
      ...(latestOnly ? { latestOnly: true } : {}),
    });
    const table = renderTable(
      ['上下文 ID', '类型', '作用域', '键', '版本', '状态', '创建时间'],
      records.map(r => [
        shortId(r.id, 12),
        r.kind,
        `${r.scope}:${shortId(r.scopeId, 10)}`,
        r.key,
        `v${r.version}`,
        r.supersededBy ? `已失效(${shortId(r.supersededBy, 10)})` : '有效',
        r.createdAt.slice(0, 19),
      ]),
    );
    emitResult(ctx, records, table);
    return;
  }
  if (sub === 'get') {
    const taskId = requireArg(rest[0], 'taskId');
    const contextId = requireArg(rest[1], 'contextId');
    const projectId = requireFlagString(args, 'project', '项目 ID');
    const record = await ctx.client.getTaskContext(taskId, contextId, projectId);
    emitResult(ctx, record, JSON.stringify(record, null, 2));
    return;
  }
  if (sub === 'write') {
    const scope = requireEnumFlag(args, 'scope', CONTEXT_SCOPES);
    const scopeId = requireFlagString(args, 'scope-id', '任务 ID 或项目 ID');
    const projectId = requireFlagString(args, 'project', '项目 ID');
    const key = requireFlagString(args, 'key', '上下文键名');
    const payload = await readJsonObjectFlag(args, 'payload', { required: true, stdin: ctx.stdin });
    if (payload === undefined) {
      throw new CliUsageError('必须通过 --payload 或 --payload-file 提供 JSON 对象。');
    }
    const visibility = flagEnum(args, 'visibility', CONTEXT_VISIBILITIES);
    const kind = flagEnum(args, 'kind', CONTEXT_KINDS);
    const authorTaskId = flagString(args, 'author-task');
    const sourceTaskId = flagString(args, 'source-task');
    const artifactSha = flagString(args, 'artifact-sha');
    const approvalId = flagString(args, 'approval-id');
    const derivedFromRaw = flagString(args, 'derived-from');
    const lineageReason = flagString(args, 'reason');
    const supersedesContextId = flagString(args, 'supersedes');
    const derivedFromContextIds = derivedFromRaw
      ? derivedFromRaw.split(',').map(s => s.trim()).filter(Boolean)
      : undefined;
    const evidenceLineage: ContextEvidenceLineage = {
      ...(sourceTaskId ? { sourceTaskId } : {}),
      ...(artifactSha ? { artifactSha } : {}),
      ...(approvalId ? { approvalId } : {}),
      ...(derivedFromContextIds && derivedFromContextIds.length > 0 ? { derivedFromContextIds } : {}),
      ...(lineageReason ? { reason: lineageReason } : {}),
    };
    const record = await ctx.client.writeSharedContext({
      scope,
      scopeId,
      projectId,
      key,
      payload,
      ...(authorTaskId ? { authorTaskId } : {}),
      ...(visibility ? { visibility } : {}),
      ...(kind ? { kind } : {}),
      ...(Object.keys(evidenceLineage).length > 0 ? { evidenceLineage } : {}),
      ...(supersedesContextId ? { supersedesContextId } : {}),
    });
    emitResult(ctx, record, `已写入共享上下文：${record.id}（${record.key} v${record.version}，类型 ${record.kind}）`);
    return;
  }
  if (sub === 'supersede') {
    const contextId = requireArg(rest[0], 'contextId');
    const by = flagString(args, 'by');
    const record = await ctx.client.supersedeSharedContext(contextId, by ? { supersededBy: by } : {});
    emitResult(ctx, record, `已将共享上下文 ${record.id} 标记为失效（supersededBy=${record.supersededBy ?? 'manual'}）`);
    return;
  }
  if (sub === 'remove' || sub === 'delete') {
    const contextId = requireArg(rest[0], 'contextId');
    const result = await ctx.client.deleteSharedContext(contextId);
    emitResult(ctx, result, result.deleted ? `已删除共享上下文：${result.id}` : `未找到共享上下文：${result.id}`);
    return;
  }
  throw new CliUsageError(`未知 context 子命令：${sub}。支持：list、get、write、supersede、remove`);
}
