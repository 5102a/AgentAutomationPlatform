import { CliUsageError, requireArg, type ParsedArgs } from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, renderTable, shortId } from '../format.ts';

/**
 * 系统观测与工作流发现命令域（全部经 `@aap/sdk` 调用）：
 * - `aap health`
 * - `aap version`
 * - `aap status`（聚合 health + version + observability + inbox 概要）
 * - `aap observability`
 * - `aap workbench`
 * - `aap workflow list | show <workflowId>`
 */

export async function runHealth(ctx: CliContext): Promise<void> {
  const health = await ctx.client.getHealth();
  emitResult(
    ctx,
    health,
    `状态：${health.ok ? '正常 (ok)' : '异常'}\n发行 SHA：${health.release ?? '（开发构建）'}`,
  );
}

export async function runVersion(ctx: CliContext): Promise<void> {
  const info = await ctx.client.getRelease();
  const uig = info.uig;
  const lines = [
    `主发行 SHA：${info.release ?? '（开发构建）'}`,
    uig
      ? `UIG 独立通道：${shortId(uig.bundleSha256, 16)}（来源 ${shortId(uig.sourceSha, 12)}，激活于 ${uig.activatedAt ?? '-'}）`
      : 'UIG 独立通道：未激活（使用主发行内置 dist/uig）',
  ];
  emitResult(ctx, info, lines.join('\n'));
}

export async function runObservability(ctx: CliContext): Promise<void> {
  const obs = await ctx.client.getObservability();
  const by = obs.tasks.byStatus;
  const pool = obs.databasePool;
  const lines = [
    `采集时间：${obs.generatedAt}`,
    `任务总计：${obs.tasks.total}（运行 ${by.running} · 待验收 ${by.review} · 排队 ${by.queued} · 已交付 ${by.delivered} · 失败 ${by.failed} · 退回 ${by.rejected}）`,
    pool
      ? `API 连接池：占用 ${pool.totalCount}/${pool.poolMax}（空闲 ${pool.idleCount}，等待 ${pool.waitingCount}，PG 上限 ${pool.pgMaxConnections ?? '不可得'}）`
      : 'API 连接池：未装配探针',
    `路线图阶段：${obs.roadmap.filter(p => p.status === 'passed').length}/${obs.roadmap.length} 已通过`,
    obs.latestFailure
      ? `最近失败：${obs.latestFailure.source} · ${obs.latestFailure.kind}（${obs.latestFailure.at}）`
      : '最近失败：无',
  ];
  emitResult(ctx, obs, lines.join('\n'));
}

export async function runStatus(ctx: CliContext): Promise<void> {
  const [health, release, observability, inbox] = await Promise.all([
    ctx.client.getHealth(),
    ctx.client.getRelease(),
    ctx.client.getObservability(),
    ctx.client.getDecisionInbox().catch(() => null),
  ]);
  const summary = { apiUrl: ctx.apiUrl, health, release, observability, inbox };
  const by = observability.tasks.byStatus;
  const lines = [
    `AAP 服务：${ctx.apiUrl} · ${health.ok ? '健康' : '异常'}`,
    `主发行：${shortId(release.release, 12)} · UIG：${release.uig ? shortId(release.uig.bundleSha256, 12) : '内置'}`,
    `任务：总 ${observability.tasks.total}（运行 ${by.running} / 待验收 ${by.review} / 排队 ${by.queued} / 已交付 ${by.delivered} / 失败 ${by.failed}）`,
    inbox
      ? `待我决定：${inbox.totalPending} 项（待审批 ${inbox.pendingApprovals.length} / 待验收 ${inbox.pendingReviews.length}）`
      : '待我决定：不可得',
  ];
  emitResult(ctx, summary, lines.join('\n'));
}

export async function runWorkbench(ctx: CliContext): Promise<void> {
  const wb = await ctx.client.getWorkbench();
  const table = renderTable(
    ['ID', '状态', '版本', '工作流', '标题'],
    wb.tasks.map(t => [shortId(t.id, 12), t.status, `v${t.version}`, t.workflow, t.title]),
  );
  const header = wb.source.title
    ? `默认工作流：${wb.workflow} · 母片：${wb.source.title}（${wb.source.aspect}）\n`
    : `默认工作流：${wb.workflow}\n`;
  emitResult(ctx, wb, `${header}${table}`);
}

export async function runWorkflowCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  _args: ParsedArgs,
): Promise<void> {
  const sub = action ?? 'list';
  if (sub === 'list') {
    const workflows = await ctx.client.listWorkflows();
    const table = renderTable(
      ['工作流 ID', '名称'],
      workflows.map(w => [w.id, w.title]),
    );
    emitResult(ctx, workflows, table);
    return;
  }
  if (sub === 'show' || sub === 'get') {
    const id = requireArg(rest[0], 'workflowId');
    const workflows = await ctx.client.listWorkflows();
    const found = workflows.find(w => w.id === id);
    if (!found) {
      throw new CliUsageError(`未找到工作流：${id}。请先运行 aap workflow list 查看已注册工作流。`);
    }
    emitResult(
      ctx,
      found,
      `工作流：${found.id}\n名称：${found.title}\n输入 Schema：\n${JSON.stringify(found.inputSchema, null, 2)}`,
    );
    return;
  }
  throw new CliUsageError(`未知 workflow 子命令：${sub}。支持：list、show <workflowId>`);
}
