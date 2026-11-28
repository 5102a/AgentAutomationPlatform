import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { waitForTaskOutcome, type GoalSpec, type JsonObject, type TaskDetail, type TaskEscalationAnswer, type TraceTreeSnapshotView } from '@aap/sdk';
import {
  CliUsageError,
  flagBool,
  flagInt,
  flagString,
  readJsonObjectFlag,
  requireArg,
  requireFlagString,
  type ParsedArgs,
} from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitJson, emitResult, renderTable, shortId } from '../format.ts';
import { buildTaskNextAction } from '../next-action.ts';
import { collectTaskReport, renderTaskReportMarkdown, writeTaskReportFile } from '../task-report.ts';
import { taskIdFromArgs } from '../task-id.ts';

/**
 * 任务全生命周期命令域（全部经 `@aap/sdk` 调用）：
 * - `aap task list [--status <status>] [--workflow <wf>]`
 * - `aap task get <taskId>`
 * - `aap task submit --workflow <wf> --title <title> (--input <json> | --input-file <path>) [--goal <json> | --goal-file <path>] [--idempotency-key <uuid>] [--wait]`
 * - `aap task cancel <taskId> [--reason <text>]`
 * - `aap task tree <taskId>`
 * - `aap task trace <taskId> [--max-depth N] [--max-nodes N] [--steps] [--export <filePath>]`
 * - `aap task replay <filePath> [--dry-run] [--wait]`
 * - `aap task routing <taskId> --project <projectId>`
 * - `aap task rerun-plan <taskId> [--from-version N]`
 * - `aap task rerun <taskId> --from-version N`
 * - `aap task replan <taskId> [--version N] [--input <json> | --input-file <path>] [--goal <json> | --goal-file <path>]`
 * - `aap task decide <taskId> --decision accept|reject [--version N] [--sha256 <hex>]`
 * - `aap task preview <taskId> [--version N] [--out <filePath>]`
 * - `aap task watch <taskId> [--after N] [--no-reconnect] [--until-terminal]`
 */

const TERMINAL_EVENT_KINDS = new Set(['task.review', 'task.decided', 'task.delivered', 'task.cancelled', 'step.failed', 'task.invalid_receipt']);
const VALID_TASK_STATUSES = new Set(['queued', 'running', 'review', 'delivered', 'rejected', 'failed']);

function formatTaskDetail(detail: TaskDetail): string {
  const { task, steps, delivery, deliveryProgress } = detail;
  const currentSteps = steps.filter(s => s.version === task.version);
  const lines = [
    `任务：${task.id}`,
    `标题：${task.title}`,
    `工作流：${task.workflow} · 状态：${task.status} · 版本：v${task.version} · 游标：${detail.cursor}`,
    `更新时间：${task.updatedAt}`,
    ...(deliveryProgress ? [`交付流程：${deliveryProgress.stage ?? '-'} / ${deliveryProgress.state}`,
      ...(deliveryProgress.reason ? [deliveryProgress.reason] : []),
      ...(deliveryProgress.request ? [`待答复 ${deliveryProgress.attemptId}: ${JSON.stringify(deliveryProgress.request)}`] : [])] : []),
    delivery ? `交付物：SHA-256 ${delivery.sha256}（${delivery.previewUrl}）` : '交付物：无',
    '',
    '当前版本步骤：',
    renderTable(
      ['步骤', '状态', '尝试', '错误'],
      currentSteps.map(s => [s.key, s.status, String(s.attempt), s.error ? s.error.slice(0, 80) : '-']),
    ),
    '',
    `下一步建议：${buildTaskNextAction(detail).summary}`,
    ...buildTaskNextAction(detail).commands.map(cmd => `  $ ${cmd}`),
  ];
  return lines.join('\n');
}

export async function runTaskCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<void> {
  const sub = action ?? 'list';

  if (sub === 'list') {
    const statusFilter = flagString(args, 'status');
    if (statusFilter && !VALID_TASK_STATUSES.has(statusFilter)) {
      throw new CliUsageError(
        `无效的任务状态过滤：${statusFilter}。可选：${[...VALID_TASK_STATUSES].join('、')}`,
      );
    }
    const workflowFilter = flagString(args, 'workflow');
    const searchFilter = flagString(args, 'search')?.trim().toLowerCase();
    const limit = flagInt(args, 'limit');
    if (limit !== undefined && limit <= 0) {
      throw new CliUsageError(`--limit 需要正整数，收到：${limit}`);
    }
    const archivedOnly = flagBool(args, 'archived', false);
    const includeAll = flagBool(args, 'all', false);
    const archivedMode = archivedOnly ? 'only' : includeAll ? 'include' : undefined;
    let tasks = archivedMode
      ? await ctx.client.listTasks({ archived: archivedMode, signal: ctx.signal })
      : await ctx.client.listTasks(ctx.signal);
    if (statusFilter) tasks = tasks.filter(t => t.status === statusFilter);
    if (workflowFilter) tasks = tasks.filter(t => t.workflow === workflowFilter);
    if (searchFilter) {
      tasks = tasks.filter(t =>
        t.title.toLowerCase().includes(searchFilter)
        || t.workflow.toLowerCase().includes(searchFilter)
        || t.id.toLowerCase().includes(searchFilter));
    }
    if (limit !== undefined) tasks = tasks.slice(0, limit);
    const table = renderTable(
      ['ID', '状态', '版本', '工作流', '更新时间', '标题'],
      tasks.map(t => [
        shortId(t.id, 12),
        t.archivedAt ? `${t.status}(归档)` : t.status,
        `v${t.version}`,
        t.workflow,
        t.updatedAt.slice(0, 19),
        t.title,
      ]),
    );
    emitResult(ctx, tasks, table);
    return;
  }

  if (sub === 'get' || sub === 'show') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    const detail = await ctx.client.getTask(id);
    emitResult(ctx, detail, formatTaskDetail(detail));
    return;
  }

  if (sub === 'respond') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    const answer = await readJsonObjectFlag(args, 'input', { required: true, stdin: ctx.stdin });
    const detail = await ctx.client.answerTaskEscalation(id, answer as unknown as TaskEscalationAnswer);
    emitResult(ctx, detail, formatTaskDetail(detail));
    return;
  }

  if (sub === 'submit' || sub === 'create') {
    const workflow = requireFlagString(args, 'workflow', '例如 local.jsonl-summary.v1');
    const title = requireFlagString(args, 'title', '任务标题');
    const input = await readJsonObjectFlag(args, 'input', { required: true, stdin: ctx.stdin });
    const goalRaw = await readJsonObjectFlag(args, 'goal', { required: false, stdin: ctx.stdin });
    const rawIdempotencyKey = flagString(args, 'idempotency-key')?.trim();
    const idempotencyKey = rawIdempotencyKey
      ? (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(rawIdempotencyKey)
        ? rawIdempotencyKey.toLowerCase()
        : rawIdempotencyKey)
      : randomUUID();
    const created = await ctx.client.createTask(
      {
        workflow,
        title,
        input: input!,
        ...(goalRaw ? { goal: goalRaw as unknown as GoalSpec } : {}),
      },
      idempotencyKey,
    );
    const wait = flagBool(args, 'wait', false);
    if (!wait) {
      const payload = { id: created.id, idempotencyKey, workflow, title };
      emitResult(
        ctx,
        payload,
        `已派单：${created.id}\n工作流：${workflow}\n幂等键：${idempotencyKey}`,
      );
      return;
    }
    const waitTimeoutMs = flagInt(args, 'timeout-ms');
    if (waitTimeoutMs !== undefined && waitTimeoutMs <= 0) {
      throw new CliUsageError(`--timeout-ms 需要正整数，收到：${waitTimeoutMs}`);
    }
    const detail = await waitForTaskTerminal(ctx, created.id, waitTimeoutMs);
    emitResult(ctx, detail, formatTaskDetail(detail));
    return;
  }

  if (sub === 'tree') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    const tree = await ctx.client.getTaskTree(id);
    const lines: string[] = [
      `任务树根：${tree.task.id}（${tree.task.title}）· 总任务 ${tree.totalTasks} · 最大深度 ${tree.maxDepth}`,
    ];
    const walk = (node: typeof tree.root, prefix: string) => {
      const key = node.delegation ? `[${node.delegation.key}] ` : '';
      lines.push(`${prefix}${key}${shortId(node.task.id, 10)} · ${node.task.status} · v${node.task.version} · ${node.task.workflow} · ${node.task.title}`);
      node.children.forEach((child, idx) => {
        const last = idx === node.children.length - 1;
        walk(child, `${prefix}${last ? '└─ ' : '├─ '}`);
      });
    };
    walk(tree.root, '');
    emitResult(ctx, tree, lines.join('\n'));
    return;
  }

  if (sub === 'trace') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    const maxDepth = flagInt(args, 'max-depth');
    const maxNodes = flagInt(args, 'max-nodes');
    const showSteps = flagBool(args, 'steps');
    const exportPath = flagString(args, 'export');
    const snapshot = await ctx.client.getTraceTree(id, {
      ...(maxDepth !== undefined ? { maxDepth } : {}),
      ...(maxNodes !== undefined ? { maxNodes } : {}),
      ...(exportPath ? { includeInput: true } : {}),
    });
    if (exportPath) {
      const rootNode = snapshot.nodes.find(n => n.taskId === snapshot.rootTaskId) ?? snapshot.nodes[0];
      const bundle = {
        schema: 'aap-replay-v1' as const,
        exportedAt: new Date().toISOString(),
        sourceTaskId: snapshot.rootTaskId,
        workflow: rootNode?.workflow ?? '',
        title: rootNode?.title ?? '',
        goal: rootNode?.goal ?? null,
        frozenInput: rootNode?.frozenInput ?? null,
        baseline: {
          status: rootNode?.status ?? 'unknown',
          totalDurationMs: snapshot.executionSummary.totalDurationMs,
          retryCount: snapshot.executionSummary.retryCount,
          deferCount: snapshot.executionSummary.deferCount,
          failedStepCount: snapshot.executionSummary.failedStepCount,
          actualLlmCost: snapshot.executionSummary.actualLlmCost,
          totalTokens: snapshot.executionSummary.totalTokens,
          deliverySha256: rootNode?.delivery?.sha256 ?? null,
          truncated: snapshot.truncated,
          gapCount: snapshot.gaps.length,
        },
        snapshot,
      };
      await writeFile(exportPath, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
      emitResult(ctx, { exported: exportPath, bundle }, `已导出脱敏回放样本：${exportPath}（${bundle.workflow} · ${bundle.baseline.status}）`);
      return;
    }
    const exec = snapshot.executionSummary;
    const lines = [
      `Trace 根任务：${snapshot.rootTaskId}（截断：${snapshot.truncated ? '是' : '否'}，缺口：${snapshot.gaps.length}）`,
      `执行汇总：耗时 ${exec.totalDurationMs}ms · 重试 ${exec.retryCount} · 延期 ${exec.deferCount} · 失败步 ${exec.failedStepCount} · LLM 成本 ${exec.actualLlmCost}（${exec.totalTokens} tokens）`,
      `外部回执：${snapshot.externalReceipts.length} · 预估路由成本：${snapshot.costSummary.estimatedRoutingCostMinor} minor · 账本结算：${snapshot.costSummary.ledgerSettledMinor} minor`,
      renderTable(
        ['节点 ID', '深度', '状态', '工作流', '耗时(ms)', '重试/延期', '路由档位', '提交 SHA'],
        snapshot.nodes.map(n => [
          shortId(n.taskId, 10),
          String(n.depth),
          n.status,
          n.workflowSnapshot ? `${n.workflow}@${n.workflowSnapshot.revision}` : n.workflow,
          String(n.execution.totalDurationMs),
          `${n.execution.retryCount}/${n.execution.deferCount}`,
          n.routing?.profile ?? '-',
          shortId(n.codeArtifacts?.commitSha, 10),
        ]),
      ),
    ];
    if (showSteps) {
      const stepRows = snapshot.nodes.flatMap(n =>
        n.execution.steps.map(s => [
          shortId(n.taskId, 10),
          s.key,
          `#${s.attempt}`,
          s.status,
          s.durationMs !== null ? String(s.durationMs) : '-',
          s.error ? s.error.slice(0, 80) : '-',
        ]));
      lines.push('', '步骤轨迹：', renderTable(['节点 ID', '步骤', '尝试', '状态', '耗时(ms)', '错误'], stepRows));
    }
    if (snapshot.gaps.length > 0) {
      lines.push('', '缺口明细：');
      for (const gap of snapshot.gaps) {
        lines.push(`- [${gap.kind}]${gap.taskId ? ` (${shortId(gap.taskId, 10)})` : ''} ${gap.detail}`);
      }
    }
    emitResult(ctx, snapshot, lines.join('\n'));
    return;
  }

  if (sub === 'replay') {
    const file = requireArg(rest[0], '回放样本路径');
    const dryRun = flagBool(args, 'dry-run');
    const wait = flagBool(args, 'wait');
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      throw new CliUsageError(`无法读取回放样本 ${file}：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CliUsageError('回放样本必须是 JSON 对象。');
    }
    const bundle = parsed as {
      schema?: unknown;
      sourceTaskId?: unknown;
      workflow?: unknown;
      title?: unknown;
      goal?: GoalSpec | null;
      frozenInput?: unknown;
      baseline?: {
        status?: string;
        totalDurationMs?: number;
        retryCount?: number;
        actualLlmCost?: number;
        deliverySha256?: string | null;
      };
    };
    if (bundle.schema !== 'aap-replay-v1' || typeof bundle.workflow !== 'string' || !bundle.workflow) {
      throw new CliUsageError('回放样本格式无效：需要 schema="aap-replay-v1" 且包含 workflow。');
    }
    if (!bundle.frozenInput || typeof bundle.frozenInput !== 'object' || Array.isArray(bundle.frozenInput)) {
      throw new CliUsageError('回放样本缺少有效的 frozenInput（请使用 aap task trace <id> --export 导出）。');
    }
    const workflows = await ctx.client.listWorkflows();
    if (!workflows.some(w => w.id === bundle.workflow)) {
      throw new CliUsageError(`工作流 ${bundle.workflow} 未在当前服务注册，无法回放。`);
    }
    const title = typeof bundle.title === 'string' && bundle.title.trim()
      ? `[replay] ${bundle.title}`
      : `[replay] ${bundle.workflow}`;
    if (dryRun) {
      emitResult(
        ctx,
        { dryRun: true, workflow: bundle.workflow, title, baseline: bundle.baseline ?? null },
        `[dry-run] 回放校验通过：${bundle.workflow}（基线状态：${bundle.baseline?.status ?? '-'}，基线耗时：${bundle.baseline?.totalDurationMs ?? '-'}ms）`,
      );
      return;
    }
    const idempotencyKey = randomUUID();
    const created = await ctx.client.createTask(
      {
        workflow: bundle.workflow,
        title,
        input: bundle.frozenInput as JsonObject,
        ...(bundle.goal ? { goal: bundle.goal } : {}),
      },
      idempotencyKey,
    );
    if (!wait) {
      emitResult(
        ctx,
        { replayedTaskId: created.id, sourceTaskId: bundle.sourceTaskId ?? null, workflow: bundle.workflow },
        `已提交回放任务：${created.id}（工作流 ${bundle.workflow}，源任务 ${String(bundle.sourceTaskId ?? '-')}）`,
      );
      return;
    }
    const finalDetail = await waitForTaskTerminal(ctx, created.id);
    const replayed: TraceTreeSnapshotView = await ctx.client.getTraceTree(created.id);
    const base = bundle.baseline ?? {};
    const replayedRoot = replayed.nodes.find(n => n.taskId === replayed.rootTaskId) ?? replayed.nodes[0];
    const comparison = {
      sourceTaskId: bundle.sourceTaskId ?? null,
      replayedTaskId: created.id,
      baseline: {
        status: base.status ?? null,
        totalDurationMs: base.totalDurationMs ?? null,
        retryCount: base.retryCount ?? null,
        actualLlmCost: base.actualLlmCost ?? null,
        deliverySha256: base.deliverySha256 ?? null,
      },
      replayed: {
        status: finalDetail.task.status,
        totalDurationMs: replayed.executionSummary.totalDurationMs,
        retryCount: replayed.executionSummary.retryCount,
        actualLlmCost: replayed.executionSummary.actualLlmCost,
        deliverySha256: replayedRoot?.delivery?.sha256 ?? null,
      },
    };
    const table = renderTable(
      ['指标', '基线', '回放'],
      [
        ['状态', String(comparison.baseline.status ?? '-'), comparison.replayed.status],
        ['耗时(ms)', String(comparison.baseline.totalDurationMs ?? '-'), String(comparison.replayed.totalDurationMs)],
        ['重试次数', String(comparison.baseline.retryCount ?? '-'), String(comparison.replayed.retryCount)],
        ['LLM 成本', String(comparison.baseline.actualLlmCost ?? '-'), String(comparison.replayed.actualLlmCost)],
        ['产物 SHA', shortId(comparison.baseline.deliverySha256, 12), shortId(comparison.replayed.deliverySha256, 12)],
      ],
    );
    emitResult(ctx, comparison, `回放完成：${created.id}\n${table}`);
    return;
  }

  if (sub === 'routing') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    const projectId = requireFlagString(args, 'project', '项目 ID');
    const routing = await ctx.client.getRoutingDecision(id, projectId);
    emitResult(
      ctx,
      routing,
      `路由档位：${routing.profile}（${routing.rule}）\n预估成本：${routing.totalCostMinor} · 预估步数：${routing.totalSteps}\n摘要：${routing.decisionDigest}`,
    );
    return;
  }

  if (sub === 'rerun-plan') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    const fromVersion = flagInt(args, 'from-version');
    const plan = await ctx.client.getRerunPlan(id, fromVersion);
    const table = renderTable(
      ['下游任务 ID', '当前版本', '绑定上游版本', '深度'],
      plan.items.map(i => [shortId(i.taskId, 12), `v${i.version}`, `v${i.bindsVersion}`, String(i.depth)]),
    );
    emitResult(ctx, plan, `重跑影响域（源任务 ${shortId(plan.taskId, 12)} v${plan.fromVersion}）：\n${table}`);
    return;
  }

  if (sub === 'rerun') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    let fromVersion = flagInt(args, 'from-version');
    if (fromVersion === undefined) {
      const detail = await ctx.client.getTask(id);
      fromVersion = detail.task.version;
    }
    const outcome = await ctx.client.triggerRerun(id, fromVersion);
    emitResult(
      ctx,
      outcome,
      `已触发下游重跑（源 ${shortId(outcome.taskId, 12)} v${outcome.fromVersion}）：计划 ${outcome.planned.length}，重跑 ${outcome.rerun.length}，跳过 ${outcome.skipped.length}`,
    );
    return;
  }

  if (sub === 'retry') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    const current = await ctx.client.getTask(id);
    const inputOverride = await readJsonObjectFlag(args, 'input', { required: false, stdin: ctx.stdin });
    const goalOverride = await readJsonObjectFlag(args, 'goal', { required: false, stdin: ctx.stdin });
    const mergedInput = inputOverride
      ? ({ ...(current.task.input ?? {}), ...inputOverride } as JsonObject)
      : current.task.input;
    const mergedGoal = goalOverride
      ? ({ ...(current.task.goal ?? {}), ...goalOverride } as unknown as GoalSpec)
      : (current.task.goal ?? undefined);
    const replanned = await ctx.client.replanTask(id, {
      version: current.task.version,
      input: mergedInput,
      ...(mergedGoal ? { goal: mergedGoal } : {}),
    });
    const wait = flagBool(args, 'wait', false);
    if (!wait) {
      emitResult(
        ctx,
        { id, previousVersion: current.task.version, version: replanned.version, nextAction: buildTaskNextAction({ ...current, task: { ...current.task, version: replanned.version, status: 'queued' } }) },
        `已一键重试任务 ${id}：v${current.task.version} → v${replanned.version}（已重新入队）。`,
      );
      return;
    }
    const waitTimeoutMs = flagInt(args, 'timeout-ms');
    if (waitTimeoutMs !== undefined && waitTimeoutMs <= 0) {
      throw new CliUsageError(`--timeout-ms 需要正整数，收到：${waitTimeoutMs}`);
    }
    let detail = await waitForTaskTerminal(ctx, id, waitTimeoutMs);
    let autoAccepted = false;
    if (flagBool(args, 'auto-accept', false) && detail.task.status === 'review' && detail.delivery?.sha256) {
      await ctx.client.decideTask(detail.task.id, {
        version: detail.task.version,
        sha256: detail.delivery.sha256,
        decision: 'accept',
      });
      autoAccepted = true;
      detail = await ctx.client.getTask(detail.task.id);
    }
    const nextAction = buildTaskNextAction(detail);
    emitResult(
      ctx,
      { id, previousVersion: current.task.version, version: detail.task.version, autoAccepted, nextAction, detail },
      `${formatTaskDetail(detail)}${autoAccepted ? '\n（已自动验收）' : ''}`,
    );
    return;
  }

  if (sub === 'replan') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    const detail = await ctx.client.getTask(id);
    const version = flagInt(args, 'version') ?? detail.task.version;
    const inputOverride = await readJsonObjectFlag(args, 'input', { required: false, stdin: ctx.stdin });
    const goalOverride = await readJsonObjectFlag(args, 'goal', { required: false, stdin: ctx.stdin });
    const input = inputOverride ?? detail.task.input;
    const goal = (goalOverride as unknown as GoalSpec | undefined) ?? detail.task.goal ?? undefined;
    const result = await ctx.client.replanTask(id, {
      version,
      input,
      ...(goal ? { goal } : {}),
    });
    emitResult(ctx, result, `任务 ${id} 已重规划至 v${result.version} 并重新入队。`);
    return;
  }

  if (sub === 'decide') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    const decision = requireFlagString(args, 'decision', 'accept 或 reject');
    if (decision !== 'accept' && decision !== 'reject') {
      throw new CliUsageError(`--decision 必须是 accept 或 reject，收到：${decision}`);
    }
    let version = flagInt(args, 'version');
    let sha256 = flagString(args, 'sha256');
    if (version === undefined || !sha256) {
      const detail = await ctx.client.getTask(id);
      version = version ?? detail.task.version;
      sha256 = sha256 ?? detail.delivery?.sha256;
    }
    if (!sha256) {
      throw new CliUsageError('该任务当前版本没有可验收交付物（缺少 sha256）。');
    }
    const result = await ctx.client.decideTask(id, { version, sha256, decision });
    emitResult(ctx, result, `已提交验收决定（${decision}）：任务 ${id} 当前状态为 ${result.status}`);
    return;
  }

  if (sub === 'report') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    const outFile = flagString(args, 'out')?.trim();
    const report = await collectTaskReport(ctx, id);
    if (outFile) {
      await writeTaskReportFile(outFile, report);
      emitResult(
        ctx,
        { ...report, out: outFile },
        `已生成端到端交付报告：${outFile}（${report.task.status} · v${report.task.version}）`,
      );
      return;
    }
    emitResult(ctx, report, renderTaskReportMarkdown(report));
    return;
  }

  if (sub === 'preview') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    let version = flagInt(args, 'version');
    if (version === undefined) {
      const detail = await ctx.client.getTask(id);
      version = detail.task.version;
    }
    const payload = await ctx.client.getTaskPreview(id, version);
    const outFile = flagString(args, 'out');
    if (outFile) {
      await writeFile(outFile, payload.bytes);
      emitResult(
        ctx,
        { taskId: id, version, contentType: payload.contentType, bytes: payload.bytes.byteLength, out: outFile },
        `已保存交付物至 ${outFile}（${payload.bytes.byteLength} 字节，${payload.contentType}）`,
      );
      return;
    }
    if (payload.contentType.includes('json') || payload.contentType.startsWith('text/')) {
      const text = new TextDecoder('utf-8').decode(payload.bytes);
      if (ctx.json) {
        try {
          emitJson(ctx.stdout, JSON.parse(text));
        } catch {
          emitJson(ctx.stdout, { contentType: payload.contentType, text });
        }
      } else {
        ctx.stdout.write(text.endsWith('\n') ? text : text + '\n');
      }
      return;
    }
    emitResult(
      ctx,
      { taskId: id, version, contentType: payload.contentType, bytes: payload.bytes.byteLength },
      `二进制交付物（${payload.contentType}，${payload.bytes.byteLength} 字节），请用 --out <路径> 保存到文件。`,
    );
    return;
  }

  if (sub === 'wait') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    const waitTimeoutMs = flagInt(args, 'timeout-ms');
    if (waitTimeoutMs !== undefined && waitTimeoutMs <= 0) {
      throw new CliUsageError(`--timeout-ms 需要正整数，收到：${waitTimeoutMs}`);
    }
    let detail = await waitForTaskTerminal(ctx, id, waitTimeoutMs);
    let autoAccepted = false;
    if (flagBool(args, 'auto-accept', false) && detail.task.status === 'review' && detail.delivery?.sha256) {
      await ctx.client.decideTask(detail.task.id, {
        version: detail.task.version,
        sha256: detail.delivery.sha256,
        decision: 'accept',
      });
      autoAccepted = true;
      detail = await ctx.client.getTask(detail.task.id);
    }
    const nextAction = buildTaskNextAction(detail);
    emitResult(
      ctx,
      { id: detail.task.id, status: detail.task.status, version: detail.task.version, autoAccepted, nextAction, detail },
      `${formatTaskDetail(detail)}${autoAccepted ? '\n（已自动验收）' : ''}`,
    );
    return;
  }

  if (sub === 'watch') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    const after = flagInt(args, 'after') ?? 0;
    if (after < 0) {
      throw new CliUsageError(`--after 必须是非负整数，收到：${after}`);
    }
    const reconnect = !flagBool(args, 'no-reconnect', false);
    const untilTerminal = flagBool(args, 'until-terminal', false);
    const controller = new AbortController();
    const onSig = () => controller.abort();
    process.once('SIGINT', onSig);
    try {
      for await (const event of ctx.client.watchTaskEvents(id, {
        after,
        reconnect,
        signal: controller.signal,
      })) {
        if (ctx.json) {
          ctx.stdout.write(JSON.stringify(event) + '\n');
        } else {
          ctx.stdout.write(`[#${event.seq} v${event.version}] ${event.at} ${event.kind} ${JSON.stringify(event.data)}\n`);
        }
        if (untilTerminal && TERMINAL_EVENT_KINDS.has(event.kind)) {
          break;
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      process.off('SIGINT', onSig);
    }
    return;
  }

  if (sub === 'cancel') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    const reason = flagString(args, 'reason')?.trim();
    const result = await ctx.client.cancelTask(id, {
      ...(reason ? { reason } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    const head = result.alreadyCancelled
      ? `任务 ${result.id} 此前已取消（状态：${result.status}），本次未做改动。`
      : `已取消任务 ${result.id}（v${result.version}）：${result.supersededStepIds.length} 个未完成步骤已标记 superseded，状态转为 ${result.status}。`;
    emitResult(
      ctx,
      result,
      `${head}${reason && !result.alreadyCancelled ? `\n取消原因：${reason}` : ''}\n可随时通过 aap task archive ${shortId(result.id, 12)} 归档。`,
    );
    return;
  }

  if (sub === 'archive') {
    const statusRaw = flagString(args, 'status')?.trim();
    if (statusRaw) {
      const allowedBatch = new Set(['delivered', 'failed', 'rejected']);
      const statuses = statusRaw.split(',').map(s => s.trim()).filter(Boolean);
      if (statuses.length === 0 || statuses.some(s => !allowedBatch.has(s))) {
        throw new CliUsageError(
          `批量归档 --status 仅允许终态（delivered,failed,rejected），收到：${statusRaw}`,
        );
      }
      const workflowFilter = flagString(args, 'workflow')?.trim();
      const dryRun = flagBool(args, 'dry-run', false);
      const statusSet = new Set(statuses);
      let candidates = await ctx.client.listTasks(ctx.signal);
      candidates = candidates.filter(t => !t.archivedAt && statusSet.has(t.status));
      if (workflowFilter) candidates = candidates.filter(t => t.workflow === workflowFilter);
      if (dryRun) {
        emitResult(
          ctx,
          { dryRun: true, count: candidates.length, taskIds: candidates.map(t => t.id) },
          `[dry-run] 计划批量归档 ${candidates.length} 个终态任务：${candidates.map(t => shortId(t.id, 10)).join(', ') || '（无）'}`,
        );
        return;
      }
      const archivedIds: string[] = [];
      for (const task of candidates) {
        await ctx.client.archiveTask(task.id, ctx.signal);
        archivedIds.push(task.id);
      }
      emitResult(
        ctx,
        { archived: archivedIds.length, taskIds: archivedIds },
        `已批量归档 ${archivedIds.length} 个终态任务（可随时通过 aap task unarchive <id> 恢复）。`,
      );
      return;
    }
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    const result = await ctx.client.archiveTask(id, ctx.signal);
    emitResult(ctx, result, `已归档任务 ${result.id}（原状态：${result.status}，可随时通过 aap task unarchive 恢复）。`);
    return;
  }

  if (sub === 'unarchive' || sub === 'restore') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    const result = await ctx.client.unarchiveTask(id, ctx.signal);
    emitResult(ctx, result, `已恢复任务 ${result.id}（状态：${result.status}）。`);
    return;
  }

  if (sub === 'delete' || sub === 'rm') {
    const id = await taskIdFromArgs(ctx, rest, requireArg);
    const result = await ctx.client.deleteTask(id, ctx.signal);
    emitResult(ctx, result, `已删除归档任务 ${result.id}（原状态：${result.status}）。`);
    return;
  }

  throw new CliUsageError(
    `未知 task 子命令：${sub}。支持：list、get、submit、retry、wait、report、cancel、archive、unarchive、delete、tree、trace、replay、routing、rerun-plan、rerun、replan、decide、preview、watch、respond`,
  );
}

async function waitForTaskTerminal(
  ctx: CliContext,
  taskId: string,
  timeoutMs?: number,
): Promise<TaskDetail> {
  const controller = new AbortController();
  const onSig = () => controller.abort();
  const timer = timeoutMs !== undefined ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  process.once('SIGINT', onSig);
  try {
    return await waitForTaskOutcome(ctx.client, taskId, controller.signal);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    process.off('SIGINT', onSig);
  }
}
