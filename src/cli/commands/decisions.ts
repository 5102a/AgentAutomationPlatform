import type { ApprovalDecisionRequest, ContextScope, ContextVisibility } from '@aap/sdk';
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

export async function runInbox(ctx: CliContext): Promise<void> {
  const inbox = await ctx.client.getDecisionInbox();
  const lines = [
    `待我决定：共 ${inbox.totalPending} 项（生成于 ${inbox.generatedAt}）`,
    '',
    `待审批（${inbox.pendingApprovals.length}）：`,
    renderTable(
      ['审批 ID', '类型', '任务 ID', '标题'],
      inbox.pendingApprovals.map(a => [shortId(a.id, 12), a.kind, shortId(a.taskId, 12), a.title]),
    ),
    '',
    `待验收（${inbox.pendingReviews.length}）：`,
    renderTable(
      ['任务 ID', '版本', '工作流', '标题'],
      inbox.pendingReviews.map(t => [shortId(t.id, 12), `v${t.version}`, t.workflow, t.title]),
    ),
  ];
  emitResult(ctx, inbox, lines.join('\n'));
}

export async function runApprovalCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<void> {
  const sub = action ?? 'list';
  if (sub === 'list') {
    const status = flagString(args, 'status');
    if (status !== undefined && status !== 'pending' && status !== 'all') {
      throw new CliUsageError(`--status 必须是 pending 或 all，收到：${status}`);
    }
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
    const decision = requireFlagString(args, 'decision', 'approved、rejected 或 cancelled');
    if (decision !== 'approved' && decision !== 'rejected' && decision !== 'cancelled') {
      throw new CliUsageError(`--decision 必须是 approved、rejected 或 cancelled，收到：${decision}`);
    }
    const body: ApprovalDecisionRequest = {
      decision,
      decisionBy: flagString(args, 'by') ?? 'cli-operator',
      ...(flagString(args, 'note') !== undefined ? { decisionNote: flagString(args, 'note')! } : {}),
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
    const scope = flagString(args, 'scope') as ContextScope | undefined;
    if (scope !== undefined && scope !== 'task' && scope !== 'project') {
      throw new CliUsageError(`--scope 必须是 task 或 project，收到：${scope}`);
    }
    const records = await ctx.client.listTaskContexts(taskId, projectId, {
      ...(scope ? { scope } : {}),
      ...(flagString(args, 'scope-id') ? { scopeId: flagString(args, 'scope-id')! } : {}),
      ...(flagString(args, 'key') ? { key: flagString(args, 'key')! } : {}),
      ...(flagBool(args, 'latest-only', false) ? { latestOnly: true } : {}),
    });
    const table = renderTable(
      ['上下文 ID', '作用域', '键', '版本', '可见性', '创建时间'],
      records.map(r => [shortId(r.id, 12), `${r.scope}:${shortId(r.scopeId, 10)}`, r.key, `v${r.version}`, r.visibility, r.createdAt.slice(0, 19)]),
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
    const scope = requireFlagString(args, 'scope', 'task 或 project') as ContextScope;
    if (scope !== 'task' && scope !== 'project') {
      throw new CliUsageError(`--scope 必须是 task 或 project，收到：${scope}`);
    }
    const scopeId = requireFlagString(args, 'scope-id', '任务 ID 或项目 ID');
    const projectId = requireFlagString(args, 'project', '项目 ID');
    const key = requireFlagString(args, 'key', '上下文键名');
    const payload = await readJsonObjectFlag(args, 'payload', { required: true, stdin: ctx.stdin });
    const visibility = flagString(args, 'visibility') as ContextVisibility | undefined;
    if (visibility !== undefined && visibility !== 'scoped' && visibility !== 'project_shared') {
      throw new CliUsageError(`--visibility 必须是 scoped 或 project_shared，收到：${visibility}`);
    }
    const authorTaskId = flagString(args, 'author-task');
    const record = await ctx.client.writeSharedContext({
      scope,
      scopeId,
      projectId,
      key,
      payload: payload!,
      ...(authorTaskId ? { authorTaskId } : {}),
      ...(visibility ? { visibility } : {}),
    });
    emitResult(ctx, record, `已写入共享上下文：${record.id}（${record.key} v${record.version}）`);
    return;
  }
  throw new CliUsageError(`未知 context 子命令：${sub}。支持：list、get、write`);
}
