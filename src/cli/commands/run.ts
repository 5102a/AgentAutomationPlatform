import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { promisify } from 'node:util';
import { waitForTaskOutcome, type GoalSpec, type JsonObject, type TaskDetail } from '@aap/sdk';
import {
  CliUsageError,
  flagBool,
  flagInt,
  flagString,
  readJsonObjectFlag,
  type ParsedArgs,
} from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, renderTable, shortId } from '../format.ts';
import { buildTaskNextAction } from '../next-action.ts';
import { normalizeRunSpec, readPreset, type TaskRunSpec } from '../presets.ts';
import { recommendWorkflows } from '../workflow-recommender.ts';

const exec = promisify(execFile);

export interface DetectedWorkspaceContext {
  readonly cwd: string;
  readonly isGitRepo: boolean;
  readonly repository: string;
  readonly baseCommit: string | null;
}

export async function detectWorkspaceContext(cwd: string): Promise<DetectedWorkspaceContext> {
  const resolvedCwd = resolve(cwd);
  try {
    const [{ stdout: topOut }, { stdout: headOut }] = await Promise.all([
      exec('git', ['rev-parse', '--show-toplevel'], { cwd: resolvedCwd, windowsHide: true, timeout: 5000 }),
      exec('git', ['rev-parse', 'HEAD'], { cwd: resolvedCwd, windowsHide: true, timeout: 5000 }),
    ]);
    const repoRoot = topOut.trim() || resolvedCwd;
    const sha = headOut.trim();
    return {
      cwd: resolvedCwd,
      isGitRepo: true,
      repository: repoRoot,
      baseCommit: /^[a-f0-9]{40}$/i.test(sha) ? sha.toLowerCase() : null,
    };
  } catch {
    return {
      cwd: resolvedCwd,
      isGitRepo: false,
      repository: resolvedCwd,
      baseCommit: null,
    };
  }
}

function buildAutoInput(
  workflowId: string,
  goalText: string,
  workspace: DetectedWorkspaceContext,
  options: {
    readonly explicitRepo?: string;
    readonly explicitBaseCommit?: string;
    readonly explicitPaths?: readonly string[];
    readonly extraInput?: JsonObject;
  },
): JsonObject {
  const base: Record<string, unknown> = {};
  const needsRepoFields = /^agent\./.test(workflowId);
  if (needsRepoFields) {
    base.repository = options.explicitRepo || workspace.repository;
    const sha = options.explicitBaseCommit || workspace.baseCommit;
    if (sha) base.baseCommit = sha;
    base.allowedPaths = options.explicitPaths && options.explicitPaths.length > 0
      ? [...options.explicitPaths]
      : ['.'];
    base.originalRequest = goalText;
  } else {
    base.prompt = goalText;
    base.originalRequest = goalText;
    if (options.explicitRepo) base.repository = options.explicitRepo;
  }
  return { ...base, ...(options.extraInput ?? {}) } as JsonObject;
}

function buildAutoGoal(
  goalText: string,
  acceptanceList: readonly string[],
  explicitGoal?: JsonObject,
): GoalSpec {
  const base: Record<string, unknown> = {
    objective: goalText,
    acceptance: acceptanceList.length > 0 ? [...acceptanceList] : ['目标达成并附可复现验证证据'],
  };
  return { ...base, ...(explicitGoal ?? {}) } as unknown as GoalSpec;
}

async function waitForOutcome(ctx: CliContext, taskId: string, timeoutMs: number): Promise<TaskDetail> {
  const controller = new AbortController();
  const onSig = () => controller.abort();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  process.once('SIGINT', onSig);
  try {
    return await waitForTaskOutcome(ctx.client, taskId, controller.signal);
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', onSig);
  }
}

/**
 * `aap run "<目标描述>"` — Agent-First 端到端泛任务交付统一入口。
 *
 * 自动完成：工作区上下文探测 -> 工作流智能推荐（或显式指定）-> 构造输入与目标 ->
 * 幂等派单 -> 默认等待至 review/终态 -> 可选 --auto-accept 自动预览验收 -> 输出结构化 nextAction。
 */
export async function runEndToEndCommand(
  ctx: CliContext,
  positionals: readonly string[],
  args: ParsedArgs,
): Promise<void> {
  // 支持通过 --preset <name> 或 --spec <file|-> 加载可复用泛任务规格
  let loadedSpec: TaskRunSpec = {};
  const presetName = flagString(args, 'preset')?.trim();
  const specPath = flagString(args, 'spec')?.trim();
  if (presetName && specPath) {
    throw new CliUsageError('--preset 与 --spec 不可同时指定。');
  }
  if (presetName) {
    const stored = await readPreset(presetName, ctx.env);
    if (!stored) {
      throw new CliUsageError(`未找到预设：${presetName}。请先运行 aap preset list 查看。`);
    }
    loadedSpec = stored.spec;
  } else if (specPath) {
    try {
      const rawText = specPath === '-'
        ? (ctx.stdin ? await ctx.stdin() : '')
        : await readFile(specPath, 'utf8');
      loadedSpec = normalizeRunSpec(JSON.parse(rawText));
    } catch (error) {
      throw new CliUsageError(`无法读取任务规格 ${specPath}：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const goalText = positionals.join(' ').trim() || flagString(args, 'goal-text')?.trim() || loadedSpec.goal || '';
  if (!goalText) {
    throw new CliUsageError('请提供任务目标描述，或通过 --preset / --spec 指定任务规格。示例：aap run "修复边界校验并补充单测" --json');
  }

  const dryRun = flagBool(args, 'dry-run', false);
  const noWait = flagBool(args, 'no-wait', false);
  const autoAccept = flagBool(args, 'auto-accept', loadedSpec.autoAccept ?? false);
  const timeoutMs = flagInt(args, 'timeout-ms') ?? loadedSpec.timeoutMs ?? 600_000;
  if (timeoutMs <= 0) {
    throw new CliUsageError(`--timeout-ms 需要正整数，收到：${timeoutMs}`);
  }

  const explicitWorkflow = flagString(args, 'workflow')?.trim() || loadedSpec.workflow;
  const explicitRepo = flagString(args, 'repo')?.trim() || loadedSpec.repo;
  const explicitBaseCommit = flagString(args, 'base-commit')?.trim() || loadedSpec.baseCommit;
  const pathsRaw = flagString(args, 'paths')?.trim();
  const explicitPaths = pathsRaw
    ? pathsRaw.split(',').map(s => s.trim()).filter(Boolean)
    : loadedSpec.paths;
  const acceptanceRaw = flagString(args, 'acceptance')?.trim();
  const acceptanceList = acceptanceRaw
    ? acceptanceRaw.split(/[;；]/).map(s => s.trim()).filter(Boolean)
    : [...(loadedSpec.acceptance ?? [])];
  const cliExtraInput = await readJsonObjectFlag(args, 'input', { required: false, stdin: ctx.stdin });
  const extraInput: JsonObject | undefined = loadedSpec.input || cliExtraInput
    ? ({ ...(loadedSpec.input ?? {}), ...(cliExtraInput ?? {}) } as JsonObject)
    : undefined;
  const cliExplicitGoal = await readJsonObjectFlag(args, 'goal', { required: false, stdin: ctx.stdin });
  const explicitGoal: JsonObject | undefined = loadedSpec.goalSpec || cliExplicitGoal
    ? ({ ...(loadedSpec.goalSpec ?? {}), ...(cliExplicitGoal ?? {}) } as JsonObject)
    : undefined;

  const [workflows, workspace] = await Promise.all([
    ctx.client.listWorkflows(ctx.signal),
    detectWorkspaceContext(explicitRepo || process.cwd()),
  ]);
  if (workflows.length === 0) {
    throw new CliUsageError('当前 AAP 服务未注册任何可用工作流，请先检查 aap workflow list。');
  }

  let selectedWorkflowId = explicitWorkflow;
  let recommendationReasons: readonly string[] = [];
  if (selectedWorkflowId) {
    if (!workflows.some(w => w.id === selectedWorkflowId)) {
      throw new CliUsageError(
        `工作流 ${selectedWorkflowId} 不存在。可用工作流：${workflows.map(w => w.id).join(', ')}`,
      );
    }
    recommendationReasons = ['用户通过 --workflow 显式指定'];
  } else {
    const rec = recommendWorkflows(goalText, workflows);
    if (!rec.recommended) {
      throw new CliUsageError('未能从可用工作流中匹配到候选，请显式传入 --workflow <id>。');
    }
    selectedWorkflowId = rec.recommended.id;
    recommendationReasons = rec.recommended.reasons;
  }

  const title = flagString(args, 'title')?.trim()
    || loadedSpec.title
    || (goalText.length > 60 ? `${goalText.slice(0, 57)}...` : goalText);
  const input = buildAutoInput(selectedWorkflowId, goalText, workspace, {
    ...(explicitRepo ? { explicitRepo } : {}),
    ...(explicitBaseCommit ? { explicitBaseCommit } : {}),
    ...(explicitPaths ? { explicitPaths } : {}),
    ...(extraInput ? { extraInput } : {}),
  });
  const goal = buildAutoGoal(goalText, acceptanceList, explicitGoal);

  if (dryRun) {
    const plan = {
      dryRun: true,
      workflow: selectedWorkflowId,
      reasons: recommendationReasons,
      workspace: {
        repository: workspace.repository,
        repoName: basename(workspace.repository),
        isGitRepo: workspace.isGitRepo,
        baseCommit: workspace.baseCommit,
      },
      request: { workflow: selectedWorkflowId, title, input, goal },
    };
    const lines = [
      `[dry-run] 推荐工作流：${selectedWorkflowId}`,
      `推荐理由：${recommendationReasons.join('；')}`,
      `工作区：${workspace.repository}${workspace.baseCommit ? ` @ ${shortId(workspace.baseCommit, 10)}` : ''}`,
      `标题：${title}`,
      `输入预览：${JSON.stringify(input)}`,
    ];
    emitResult(ctx, plan, lines.join('\n'));
    return;
  }

  const rawIdempotencyKey = flagString(args, 'idempotency-key')?.trim();
  const idempotencyKey = rawIdempotencyKey
    ? (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(rawIdempotencyKey)
      ? rawIdempotencyKey.toLowerCase()
      : rawIdempotencyKey)
    : randomUUID();

  const created = await ctx.client.createTask(
    { workflow: selectedWorkflowId, title, input, goal },
    idempotencyKey,
  );

  if (noWait) {
    const payload = {
      id: created.id,
      idempotencyKey,
      workflow: selectedWorkflowId,
      title,
      reasons: recommendationReasons,
      nextAction: {
        kind: 'watch_progress' as const,
        summary: `已提交任务 ${shortId(created.id, 12)}，可使用 status/watch 跟踪进度。`,
        commands: [
          `aap status ${shortId(created.id, 12)} --watch`,
          `aap task watch ${shortId(created.id, 12)} --until-terminal --json`,
        ],
      },
    };
    emitResult(
      ctx,
      payload,
      `已派单：${created.id}\n工作流：${selectedWorkflowId}（${recommendationReasons.join('；')}）\n幂等键：${idempotencyKey}\n下一步：${payload.nextAction.commands[0]}`,
    );
    return;
  }

  let detail = await waitForOutcome(ctx, created.id, timeoutMs);
  let autoAccepted = false;
  let previewSummary: string | null = null;

  if (detail.task.status === 'review' && detail.delivery?.sha256) {
    const preview = await ctx.client.getTaskPreview(detail.task.id, detail.task.version).catch(() => null);
    if (preview && (preview.contentType.includes('json') || preview.contentType.startsWith('text/'))) {
      previewSummary = new TextDecoder('utf-8').decode(preview.bytes).slice(0, 600);
    }
    if (autoAccept) {
      await ctx.client.decideTask(detail.task.id, {
        version: detail.task.version,
        sha256: detail.delivery.sha256,
        decision: 'accept',
      });
      autoAccepted = true;
      detail = await ctx.client.getTask(detail.task.id);
    }
  }

  const nextAction = buildTaskNextAction(detail);
  const currentSteps = detail.steps.filter(s => s.version === detail.task.version);
  const output = {
    workflow: selectedWorkflowId,
    reasons: recommendationReasons,
    idempotencyKey,
    autoAccepted,
    ...(previewSummary !== null ? { previewSummary } : {}),
    nextAction,
    detail,
  };
  const lines = [
    `端到端任务：${detail.task.id}（${detail.task.status} · v${detail.task.version}）`,
    `工作流：${selectedWorkflowId}${autoAccepted ? ' · 已自动验收' : ''}`,
    renderTable(
      ['步骤', '状态', '尝试', '错误'],
      currentSteps.map(s => [s.key, s.status, String(s.attempt), s.error ? s.error.slice(0, 80) : '-']),
    ),
    ...(previewSummary ? ['\n交付物摘要：', previewSummary] : []),
    `\n下一步（${nextAction.kind}）：${nextAction.summary}`,
    ...nextAction.commands.map(cmd => `  $ ${cmd}`),
  ];
  emitResult(ctx, output, lines.join('\n'));
}
