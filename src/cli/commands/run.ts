import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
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
import { learnMemoryFromTask, matchRelevantMemories, recordMemoryHits, recordMemoryOutcome, type LearnedMemoryResult } from '../memory-store.ts';
import { registerRepository } from '../../delivery/repo-registry.ts';
import { normalizeRunSpec, readPreset, savePreset, type TaskRunSpec } from '../presets.ts';
import { collectTaskReport, writeTaskReportFile } from '../task-report.ts';
import { recommendWorkflows } from '../workflow-recommender.ts';
import { getQuotaSummary } from '../../delivery/quota-router.ts';

const exec = promisify(execFile);

export interface DetectedWorkspaceContext {
  readonly cwd: string;
  readonly isGitRepo: boolean;
  readonly repository: string;
  readonly repoId: string;
  readonly baseCommit: string | null;
  readonly defaultAllowedPaths: readonly string[];
}

const RESERVED_TOP_DIRS = new Set(['.git', '.local', '.agents', '.env', 'node_modules', 'dist', '.github']);
const PREFERRED_TOP_DIRS = ['src', 'packages', 'tests', 'docs', 'skills', 'workflows', 'scripts', 'mcp'];

function normalizeRepositoryId(raw: string): string {
  const trimmed = raw.trim();
  const base = /[\\/:]/.test(trimmed) ? basename(trimmed.replace(/[\\/]+$/, '')) : trimmed;
  const sanitized = base.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return sanitized || 'workspace';
}

async function detectDefaultAllowedPaths(repoRoot: string): Promise<string[]> {
  try {
    const entries = await readdir(repoRoot, { withFileTypes: true });
    const dirNames = new Set(
      entries
        .filter(e => e.isDirectory() && !e.name.startsWith('.') && !RESERVED_TOP_DIRS.has(e.name.toLowerCase()) && /^[A-Za-z0-9._-]+$/.test(e.name))
        .map(e => e.name),
    );
    const ordered: string[] = [];
    for (const pref of PREFERRED_TOP_DIRS) {
      if (dirNames.has(pref)) ordered.push(pref);
    }
    for (const name of [...dirNames].sort()) {
      if (!ordered.includes(name) && ordered.length < 12) ordered.push(name);
    }
    return ordered.length > 0 ? ordered : ['src'];
  } catch {
    return ['src'];
  }
}

export async function detectWorkspaceContext(cwd: string): Promise<DetectedWorkspaceContext> {
  let targetDir = resolve(cwd);
  const existsAsDir = await stat(targetDir).then(s => s.isDirectory(), () => false);
  if (!existsAsDir) {
    targetDir = resolve(process.cwd());
  }
  try {
    const [{ stdout: topOut }, { stdout: headOut }] = await Promise.all([
      exec('git', ['rev-parse', '--show-toplevel'], { cwd: targetDir, windowsHide: true, timeout: 5000 }),
      exec('git', ['rev-parse', 'HEAD'], { cwd: targetDir, windowsHide: true, timeout: 5000 }),
    ]);
    const repoRoot = topOut.trim() || targetDir;
    const sha = headOut.trim();
    const defaultAllowedPaths = await detectDefaultAllowedPaths(repoRoot);
    return {
      cwd: targetDir,
      isGitRepo: true,
      repository: repoRoot,
      repoId: normalizeRepositoryId(repoRoot),
      baseCommit: /^[a-f0-9]{40}$/i.test(sha) ? sha.toLowerCase() : null,
      defaultAllowedPaths,
    };
  } catch {
    const defaultAllowedPaths = await detectDefaultAllowedPaths(targetDir);
    return {
      cwd: targetDir,
      isGitRepo: false,
      repository: targetDir,
      repoId: normalizeRepositoryId(targetDir),
      baseCommit: null,
      defaultAllowedPaths,
    };
  }
}

function clampText(text: string, maxLen: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxLen - 3))}...`;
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
  const safeRequest = clampText(goalText, 7800);
  if (needsRepoFields) {
    base.repository = options.explicitRepo ? normalizeRepositoryId(options.explicitRepo) : workspace.repoId;
    const sha = options.explicitBaseCommit || workspace.baseCommit;
    if (sha) base.baseCommit = sha;
    const sanitizedExplicit = options.explicitPaths
      ?.map(p => p.trim().replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, ''))
      .filter(p => p.length > 0 && p !== '.');
    base.allowedPaths = sanitizedExplicit && sanitizedExplicit.length > 0
      ? sanitizedExplicit
      : [...workspace.defaultAllowedPaths];
    base.originalRequest = safeRequest;
  } else {
    base.prompt = safeRequest;
    base.originalRequest = safeRequest;
    if (options.explicitRepo) base.repository = normalizeRepositoryId(options.explicitRepo);
  }
  return { ...base, ...(options.extraInput ?? {}) } as JsonObject;
}

function buildAutoGoal(
  goalText: string,
  acceptanceList: readonly string[],
  explicitGoal?: JsonObject,
): GoalSpec {
  const safeAcceptance = acceptanceList
    .map(item => clampText(item, 1400))
    .filter(Boolean)
    .slice(0, 12);
  const base: Record<string, unknown> = {
    objective: clampText(goalText, 1400),
    acceptance: safeAcceptance.length > 0 ? safeAcceptance : ['目标达成并附可复现验证证据'],
  };
  return { ...base, ...(explicitGoal ?? {}) } as unknown as GoalSpec;
}

const SCALE_PERSPECTIVES: readonly string[] = [
  '最小改动与稳健优先：优先控制影响面与向后兼容，避免非必要重构。',
  '边界条件与防御性校验优先：重点覆盖异常输入、并发竞态、失败恢复与完整单测。',
  '简洁可维护与零冗余优先：追求清晰抽象、低复杂度与严格契约同步。',
  '性能与高并发效率优先：重点优化延迟、批量并发吞吐与资源清理。',
  '端到端可观测性与诊断优先：重点完善结构化回执、错误提示与可复现验证证据。',
];

export type ScaleStrategy = 'best' | 'race';

export interface ScaledCandidateOutcome {
  readonly index: number;
  readonly perspective: string;
  readonly taskId: string;
  readonly idempotencyKey: string;
  readonly status: string;
  readonly score: number;
  readonly durationMs: number;
  readonly failedSteps: number;
  readonly extraAttempts: number;
  readonly previewSummary: string | null;
  readonly archived?: boolean;
  readonly error?: string;
  readonly detail?: TaskDetail;
}

export function scoreScaledCandidate(
  detail: TaskDetail | undefined,
  previewSummary: string | null,
  durationMs: number,
): { score: number; failedSteps: number; extraAttempts: number } {
  if (!detail) return { score: -100, failedSteps: 1, extraAttempts: 0 };
  const currentSteps = detail.steps.filter(s => s.version === detail.task.version);
  const failedSteps = currentSteps.filter(s => s.status === 'failed').length;
  const extraAttempts = currentSteps.reduce((acc, s) => acc + Math.max(0, s.attempt - 1), 0);

  let score = 0;
  if (detail.task.status === 'delivered') {
    score += 100;
  } else if (detail.task.status === 'review' && detail.delivery?.sha256) {
    score += 90;
  } else if (detail.task.status === 'review') {
    score += 70;
  } else if (detail.task.status === 'failed' || detail.task.status === 'rejected') {
    score += 0;
  } else {
    score += 20;
  }

  score += failedSteps === 0 ? 15 : -failedSteps * 10;
  score += Math.max(0, 10 - extraAttempts * 2);
  if (previewSummary && previewSummary.trim().length > 10) score += 5;
  if (previewSummary && /"readyToMerge"\s*:\s*true/i.test(previewSummary)) score += 5;
  // 轻微速度加分（最多 +3），作为同分决胜项
  score += Math.max(0, 3 - Math.floor(durationMs / 60_000));
  return { score, failedSteps, extraAttempts };
}

async function waitForOutcome(
  ctx: CliContext,
  taskId: string,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<TaskDetail> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  process.once('SIGINT', onAbort);
  externalSignal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await waitForTaskOutcome(ctx.client, taskId, controller.signal);
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', onAbort);
    externalSignal?.removeEventListener('abort', onAbort);
  }
}

/**
 * 收口后自动学习：把本轮收口任务提炼成一条经验并写入本机记忆库（默认开启，`--no-learn` 关闭）。
 * 提炼/写入失败不阻断主交付（交付已经是既成事实），只把原因带回调用方输出。
 */
interface LearnOutcome {
  readonly learned?: LearnedMemoryResult;
  readonly error?: string;
}

async function learnFromFinishedTask(
  ctx: CliContext,
  detail: TaskDetail,
): Promise<LearnOutcome> {
  try {
    const learned = await learnMemoryFromTask(
      detail.task,
      detail.steps.map(step => ({ key: step.key, status: step.status, error: step.error })),
      ctx.env,
    );
    return { learned };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** `learn` 在 JSON 回执里的形态：成功平铺经验事实，失败给出不阻断交付的错误。 */
function learnReceipt(outcome: LearnOutcome | undefined, disabled = false): Record<string, unknown> {
  if (disabled) {
    return { skipped: true, disabled: true, reason: '--no-learn：已显式关闭自动经验提炼' };
  }
  if (!outcome) return { skipped: true };
  if (outcome.learned) {
    const { entry, created, sourceTaskId, sourceStatus, workflow, scope, pattern } = outcome.learned;
    return { created, scope, pattern, workflow, sourceTaskId, sourceStatus, entry };
  }
  return { error: outcome.error ?? '未知错误' };
}

export interface SingleRunExecutionResult {
  readonly dryRun?: boolean;
  readonly workflow: string;
  readonly reasons: readonly string[];
  readonly idempotencyKey?: string;
  readonly id?: string;
  readonly title: string;
  readonly autoAccepted?: boolean;
  readonly previewSummary?: string | null;
  readonly nextAction?: ReturnType<typeof buildTaskNextAction>;
  readonly detail?: TaskDetail;
  readonly request?: { readonly workflow: string; readonly title: string; readonly input: JsonObject; readonly goal: GoalSpec };
}

export async function executeSingleRunSpec(
  ctx: CliContext,
  spec: TaskRunSpec,
  options: {
    readonly workflows: readonly { readonly id: string; readonly title: string }[];
    readonly workspace: DetectedWorkspaceContext;
    readonly dryRun: boolean;
    readonly noWait: boolean;
    readonly autoAccept: boolean;
    readonly timeoutMs: number;
    readonly idempotencyKey?: string;
  },
): Promise<SingleRunExecutionResult> {
  const goalText = spec.goal?.trim() ?? '';
  if (!goalText) {
    throw new CliUsageError('任务规格缺少有效的 goal 目标描述。');
  }
  let selectedWorkflowId = spec.workflow?.trim();
  let recommendationReasons: readonly string[] = [];
  if (selectedWorkflowId) {
    if (!options.workflows.some(w => w.id === selectedWorkflowId)) {
      throw new CliUsageError(
        `工作流 ${selectedWorkflowId} 不存在。可用工作流：${options.workflows.map(w => w.id).join(', ')}`,
      );
    }
    recommendationReasons = ['显式指定 workflow'];
  } else {
    const quotaSummary = await getQuotaSummary(ctx.env).catch(() => undefined);
    const rec = recommendWorkflows(goalText, options.workflows, quotaSummary ? { quotaSummary } : {});
    if (!rec.recommended) {
      throw new CliUsageError('未能从可用工作流中匹配到候选，请显式指定 workflow。');
    }
    selectedWorkflowId = rec.recommended.id;
    recommendationReasons = rec.recommended.reasons;
  }

  const rawTitle = spec.title?.trim()
    || (goalText.length > 60 ? `${goalText.slice(0, 57)}...` : goalText);
  const title = clampText(rawTitle, 95);
  const input = buildAutoInput(selectedWorkflowId, goalText, options.workspace, {
    ...(spec.repo ? { explicitRepo: spec.repo } : {}),
    ...(spec.baseCommit ? { explicitBaseCommit: spec.baseCommit } : {}),
    ...(spec.paths ? { explicitPaths: spec.paths } : {}),
    ...(spec.input ? { extraInput: spec.input } : {}),
  });
  const goal = buildAutoGoal(goalText, spec.acceptance ?? [], spec.goalSpec);

  if (options.dryRun) {
    return {
      dryRun: true,
      workflow: selectedWorkflowId,
      reasons: recommendationReasons,
      title,
      request: { workflow: selectedWorkflowId, title, input, goal },
    };
  }

  const idempotencyKey = options.idempotencyKey?.trim() || randomUUID();
  const created = await ctx.client.createTask(
    { workflow: selectedWorkflowId, title, input, goal },
    idempotencyKey,
  );
  if (options.noWait) {
    return {
      id: created.id,
      idempotencyKey,
      workflow: selectedWorkflowId,
      reasons: recommendationReasons,
      title,
      nextAction: {
        kind: 'watch_progress',
        summary: `已提交任务 ${shortId(created.id, 12)}，可使用 status/watch 跟踪进度。`,
        commands: [
          `aap status ${shortId(created.id, 12)} --watch`,
          `aap task watch ${shortId(created.id, 12)} --until-terminal --json`,
        ],
      },
    };
  }

  let detail = await waitForOutcome(ctx, created.id, options.timeoutMs);
  let autoAccepted = false;
  let previewSummary: string | null = null;
  const effectiveAutoAccept = spec.autoAccept ?? options.autoAccept;

  if (detail.task.status === 'review' && detail.delivery?.sha256) {
    const preview = await ctx.client.getTaskPreview(detail.task.id, detail.task.version).catch(() => null);
    if (preview && (preview.contentType.includes('json') || preview.contentType.startsWith('text/'))) {
      previewSummary = new TextDecoder('utf-8').decode(preview.bytes).slice(0, 600);
    }
    if (effectiveAutoAccept) {
      await ctx.client.decideTask(detail.task.id, {
        version: detail.task.version,
        sha256: detail.delivery.sha256,
        decision: 'accept',
      });
      autoAccepted = true;
      detail = await ctx.client.getTask(detail.task.id);
    }
  }

  return {
    id: detail.task.id,
    idempotencyKey,
    workflow: selectedWorkflowId,
    reasons: recommendationReasons,
    title,
    autoAccepted,
    previewSummary,
    nextAction: buildTaskNextAction(detail),
    detail,
  };
}

/**
 * 派单前轻量预检（Preflight）：
 * 在提交任务前确认 `baseCommit` 在本机目标 Git 仓库中可达，避免 Worker 领单后在
 * `design#1` 0s 报 `git rev-parse: fatal: Needed a single revision`。
 */
export async function verifyDispatchPreflight(
  workspace: DetectedWorkspaceContext,
  input: JsonObject,
  options: { readonly skipPreflight?: boolean } = {},
): Promise<void> {
  if (options.skipPreflight) return;
  const rawBaseCommit = typeof input.baseCommit === 'string' ? input.baseCommit.trim() : '';
  if (!rawBaseCommit) return;
  if (!/^[a-f0-9]{40}$/i.test(rawBaseCommit)) {
    throw new CliUsageError(
      `派单前预检失败：baseCommit 必须是 40 位十六进制提交 SHA，收到：${rawBaseCommit}`,
    );
  }
  if (!workspace.isGitRepo) return;
  try {
    const { stdout } = await exec(
      'git',
      ['rev-parse', '--verify', '--end-of-options', `${rawBaseCommit}^{commit}`],
      { cwd: workspace.repository, windowsHide: true, timeout: 5000 },
    );
    if (!stdout.trim()) {
      throw new Error('empty rev-parse output');
    }
  } catch {
    throw new CliUsageError(
      `派单前预检失败：基线提交 ${rawBaseCommit} 在仓库 ${workspace.repository} 中不可达或不存在（请确认提交 SHA，或省略 --base-commit 使用当前 HEAD）。`,
    );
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
    // DAG 计划预设没有单任务目标，只有 deliverPlan；直接指到正确的复用入口，别让用户看到泛化的「缺少目标」。
    if (stored.spec.deliverPlan && !stored.spec.goal && !stored.spec.workflow) {
      throw new CliUsageError(
        `预设 ${presetName} 是 DAG 计划预设，请改用 aap deliver --preset ${presetName} 复用。`,
      );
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
  const scale = flagInt(args, 'scale') ?? 1;
  if (scale < 1 || scale > 5) {
    throw new CliUsageError(`--scale 需在 1..5 之间，收到：${scale}`);
  }
  const rawScaleStrategy = (flagString(args, 'scale-strategy')?.trim() || 'best').toLowerCase();
  if (rawScaleStrategy !== 'best' && rawScaleStrategy !== 'race') {
    throw new CliUsageError(`--scale-strategy 仅支持 best 或 race，收到：${rawScaleStrategy}`);
  }
  const scaleStrategy: ScaleStrategy = rawScaleStrategy;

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
  if (workspace.isGitRepo && !dryRun) {
    await registerRepository(workspace.repoId, workspace.repository, ctx.env).catch(() => {});
  }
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
    const quotaSummary = await getQuotaSummary(ctx.env).catch(() => undefined);
    const rec = recommendWorkflows(goalText, workflows, quotaSummary ? { quotaSummary } : {});
    if (!rec.recommended) {
      throw new CliUsageError('未能从可用工作流中匹配到候选，请显式传入 --workflow <id>。');
    }
    selectedWorkflowId = rec.recommended.id;
    recommendationReasons = rec.recommended.reasons;
  }

  const title = flagString(args, 'title')?.trim()
    || loadedSpec.title
    || (goalText.length > 60 ? `${goalText.slice(0, 57)}...` : goalText);

  // 自动检索本机跨会话经验记忆库并附加到 originalRequest（可 --no-memory 关闭）
  const useMemory = !flagBool(args, 'no-memory', false);
  // 收口后自动提炼经验默认开启，--no-learn 显式关闭（--learn 保留向后兼容，语义仍是开启）。
  const learnDisabled = flagBool(args, 'no-learn', false);
  const learnOnFinish = !learnDisabled;
  // 提炼依赖收口事实：不等待（--no-wait）或预览（--dry-run）时静默跳过，以免写出无意义经验。
  const willLearn = learnOnFinish && !noWait && !dryRun;
  const matchedMemories = useMemory
    ? await matchRelevantMemories(goalText, {
        scope: basename(workspace.repository),
        limit: 3,
        env: ctx.env,
      }).catch(() => [])
    : [];
  const enrichedGoalText = matchedMemories.length > 0
    ? `${goalText}\n\n[历史经验参考]\n${matchedMemories.map(m => `- (${m.scope}) ${m.pattern}: ${m.guidance}`).join('\n')}`
    : goalText;

  const input = buildAutoInput(selectedWorkflowId, enrichedGoalText, workspace, {
    ...(explicitRepo ? { explicitRepo } : {}),
    ...(explicitBaseCommit ? { explicitBaseCommit } : {}),
    ...(explicitPaths ? { explicitPaths } : {}),
    ...(extraInput ? { extraInput } : {}),
  });
  const goal = buildAutoGoal(goalText, acceptanceList, explicitGoal);

  // 可选：顺手沉淀为可复用预设（自动剥离一次性 baseCommit，越用越好用）
  const savePresetName = flagString(args, 'save-preset')?.trim();
  let savedPresetPath: string | undefined;
  if (savePresetName) {
    const presetToSave: TaskRunSpec = {
      workflow: selectedWorkflowId,
      title,
      goal: goalText,
      ...(explicitPaths && explicitPaths.length > 0 ? { paths: explicitPaths } : {}),
      ...(acceptanceList.length > 0 ? { acceptance: acceptanceList } : {}),
      ...(extraInput ? { input: extraInput } : {}),
      ...(autoAccept ? { autoAccept: true } : {}),
    };
    const saved = await savePreset(savePresetName, presetToSave, ctx.env);
    savedPresetPath = saved.file;
  }

  if (dryRun) {
    const scaledCandidates = scale > 1
      ? Array.from({ length: scale }, (_, idx) => {
          const perspective = SCALE_PERSPECTIVES[idx % SCALE_PERSPECTIVES.length]!;
          return {
            index: idx + 1,
            perspective,
            title: `${title} [候选 ${idx + 1}/${scale}]`,
          };
        })
      : undefined;
    const plan = {
      dryRun: true,
      workflow: selectedWorkflowId,
      reasons: recommendationReasons,
      ...(scale > 1 ? { scale, scaleStrategy, candidates: scaledCandidates } : {}),
      ...(savedPresetPath ? { savedPreset: { name: savePresetName, file: savedPresetPath } } : {}),
      ...(matchedMemories.length > 0 ? { appliedMemories: matchedMemories.map(m => ({ id: m.id, scope: m.scope, pattern: m.pattern })) } : {}),
      ...(learnOnFinish ? { learn: { enabled: true, skipped: !willLearn } } : { learn: learnReceipt(undefined, true) }),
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
      ...(scale > 1 ? [`并发缩放：${scale} 路候选（策略：${scaleStrategy}）`] : []),
      ...(savedPresetPath ? [`已顺手沉淀预设：${savePresetName} → ${savedPresetPath}`] : []),
      ...(learnOnFinish ? [`收口后提炼经验：${willLearn ? '是' : '跳过（--dry-run 或 --no-wait 下不摘取）'}`] : ['收口后提炼经验：否（--no-learn）']),
      `输入预览：${JSON.stringify(input)}`,
    ];
    emitResult(ctx, plan, lines.join('\n'));
    return;
  }

  const noPreflight = flagBool(args, 'no-preflight', false);
  await verifyDispatchPreflight(workspace, input, { skipPreflight: noPreflight });

  const rawIdempotencyKey = flagString(args, 'idempotency-key')?.trim();
  const baseIdempotencyKey = rawIdempotencyKey
    ? (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(rawIdempotencyKey)
      ? rawIdempotencyKey.toLowerCase()
      : rawIdempotencyKey)
    : randomUUID();

  // Test-Time Compute Scaling：--scale 2..5 并发多候选探索（best 客观择优 / race 投机竞速）
  if (scale > 1) {
    const startedAt = Date.now();
    const specs = Array.from({ length: scale }, (_, idx) => {
      const perspective = SCALE_PERSPECTIVES[idx % SCALE_PERSPECTIVES.length]!;
      const candGoal = `${enrichedGoalText}\n\n[并发探索候选 #${idx + 1}/${scale} · ${perspective}]`;
      const candInput = buildAutoInput(selectedWorkflowId, candGoal, workspace, {
        ...(explicitRepo ? { explicitRepo } : {}),
        ...(explicitBaseCommit ? { explicitBaseCommit } : {}),
        ...(explicitPaths ? { explicitPaths } : {}),
        ...(extraInput ? { extraInput } : {}),
      });
      return {
        index: idx + 1,
        perspective,
        title: `${title} [候选 ${idx + 1}/${scale}]`,
        input: candInput,
        idempotencyKey: rawIdempotencyKey ? `${baseIdempotencyKey}-c${idx + 1}` : randomUUID(),
      };
    });

    const createdList = await Promise.all(
      specs.map(async s => {
        const created = await ctx.client.createTask(
          { workflow: selectedWorkflowId, title: s.title, input: s.input, goal },
          s.idempotencyKey,
        );
        return { ...s, taskId: created.id };
      }),
    );
    if (matchedMemories.length > 0) {
      await recordMemoryHits(matchedMemories.map(m => m.id), ctx.env).catch(() => {});
    }

    if (noWait) {
      const payload = {
        scale,
        scaleStrategy,
        workflow: selectedWorkflowId,
        reasons: recommendationReasons,
        taskIds: createdList.map(c => c.taskId),
        candidates: createdList.map(c => ({
          index: c.index,
          taskId: c.taskId,
          idempotencyKey: c.idempotencyKey,
          perspective: c.perspective,
        })),
        nextAction: {
          kind: 'watch_progress' as const,
          summary: `已并发提交 ${scale} 路候选任务（策略：${scaleStrategy}），可使用 aap status --watch 实时观测。`,
          commands: [
            'aap status --watch',
            ...createdList.map(c => `aap task wait ${shortId(c.taskId, 12)} --json`),
          ],
        },
        ...(learnOnFinish ? { learn: { skipped: true, reason: '--no-wait：任务尚未收口，未提炼经验' } } : { learn: learnReceipt(undefined, true) }),
      };
      emitResult(
        ctx,
        payload,
        `已并发派发 ${scale} 路候选（策略：${scaleStrategy}，工作流：${selectedWorkflowId}）：\n${createdList.map(c => `  #${c.index} ${c.taskId}`).join('\n')}`,
      );
      return;
    }

    const raceController = new AbortController();
    const outcomes: ScaledCandidateOutcome[] = await Promise.all(
      createdList.map(async c => {
        const cStart = Date.now();
        try {
          const detail = await waitForOutcome(
            ctx,
            c.taskId,
            timeoutMs,
            scaleStrategy === 'race' ? raceController.signal : undefined,
          );
          const durationMs = Date.now() - cStart;
          let previewSummary: string | null = null;
          if (detail.task.status === 'review' && detail.delivery?.sha256) {
            const preview = await ctx.client.getTaskPreview(detail.task.id, detail.task.version).catch(() => null);
            if (preview && (preview.contentType.includes('json') || preview.contentType.startsWith('text/'))) {
              previewSummary = new TextDecoder('utf-8').decode(preview.bytes).slice(0, 600);
            }
          }
          const isSuccess = detail.task.status === 'delivered'
            || (detail.task.status === 'review' && Boolean(detail.delivery?.sha256));
          if (scaleStrategy === 'race' && isSuccess && !raceController.signal.aborted) {
            raceController.abort();
          }
          const scored = scoreScaledCandidate(detail, previewSummary, durationMs);
          return {
            index: c.index,
            perspective: c.perspective,
            taskId: c.taskId,
            idempotencyKey: c.idempotencyKey,
            status: detail.task.status,
            score: scored.score,
            durationMs,
            failedSteps: scored.failedSteps,
            extraAttempts: scored.extraAttempts,
            previewSummary,
            detail,
          };
        } catch (error) {
          const durationMs = Date.now() - cStart;
          const abortedByRace = scaleStrategy === 'race' && raceController.signal.aborted;
          return {
            index: c.index,
            perspective: c.perspective,
            taskId: c.taskId,
            idempotencyKey: c.idempotencyKey,
            status: abortedByRace ? 'cancelled_by_race' : 'error',
            score: -100,
            durationMs,
            failedSteps: abortedByRace ? 0 : 1,
            extraAttempts: 0,
            previewSummary: null,
            error: abortedByRace ? '已被先完成候选竞速胜出中止等待' : (error instanceof Error ? error.message : String(error)),
          };
        }
      }),
    );

    const ranked = [...outcomes].sort((a, b) => b.score - a.score || a.durationMs - b.durationMs || a.index - b.index);
    const winnerRaw = ranked[0]!;
    let winnerDetail = winnerRaw.detail;
    let autoAccepted = false;

    if (winnerDetail && winnerDetail.task.status === 'review' && winnerDetail.delivery?.sha256 && autoAccept) {
      await ctx.client.decideTask(winnerDetail.task.id, {
        version: winnerDetail.task.version,
        sha256: winnerDetail.delivery.sha256,
        decision: 'accept',
      });
      autoAccepted = true;
      winnerDetail = await ctx.client.getTask(winnerDetail.task.id);
    }

    // 尝试自动归档落选候选（仅当 client 支持 archiveTask 且落选者已处于终态/可归档态）
    const archivedLosers: string[] = [];
    const clientWithArchive = ctx.client as { archiveTask?: (id: string) => Promise<unknown> };
    if (typeof clientWithArchive.archiveTask === 'function') {
      for (const cand of ranked.slice(1)) {
        if (['review', 'delivered', 'failed', 'rejected'].includes(cand.status)) {
          try {
            await clientWithArchive.archiveTask(cand.taskId);
            archivedLosers.push(cand.taskId);
          } catch {
            // 归档失败不阻断主结果
          }
        }
      }
    }

    // race 策略：胜出者出现后，尽力取消其余仍未收口的候选，避免它们继续占用 Worker。
    // 只对「非终态」候选发取消（cancelled_by_race / error 只是本地等待中止，服务端
    // 任务本身可能仍在 queued/running）；已 review/failed/rejected 的不再取消。
    // 这里是尽力而为：任何失败都不影响胜出结果，原因逐项带回 cancelledLoserErrors。
    const cancelledLosers: string[] = [];
    const cancelledLoserErrors: { taskId: string; error: string }[] = [];
    const clientWithCancel = ctx.client as {
      cancelTask?: (id: string, options?: { reason?: string }) => Promise<unknown>;
    };
    if (scaleStrategy === 'race' && winnerDetail && typeof clientWithCancel.cancelTask === 'function') {
      for (const cand of ranked.slice(1)) {
        if (['review', 'delivered', 'failed', 'rejected'].includes(cand.status)) continue;
        try {
          await clientWithCancel.cancelTask(cand.taskId, {
            reason: `竞速胜出候选 ${winnerRaw.taskId} 已完成，取消落败候选。`,
          });
          cancelledLosers.push(cand.taskId);
        } catch (error) {
          cancelledLoserErrors.push({
            taskId: cand.taskId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    const reportFile = flagString(args, 'report')?.trim();
    if (reportFile && winnerDetail) {
      const report = await collectTaskReport(ctx, winnerDetail.task.id, winnerDetail);
      await writeTaskReportFile(reportFile, report);
    }

    const nextAction = winnerDetail
      ? buildTaskNextAction(winnerDetail)
      : {
          kind: 'rerun_or_replan' as const,
          summary: `全部 ${scale} 路候选均未产出可验收结果，请检查日志后重试。`,
          commands: ['aap status --json'],
        };

    // `--learn` 只从胜出候选提炼一条经验（落选候选是探索噪声，不作为可复用知识沉淀）
    const learnedOutcome = willLearn && winnerDetail ? await learnFromFinishedTask(ctx, winnerDetail) : undefined;

    const output = {
      scale,
      scaleStrategy,
      totalDurationMs: Date.now() - startedAt,
      workflow: selectedWorkflowId,
      reasons: recommendationReasons,
      autoAccepted,
      winner: {
        index: winnerRaw.index,
        taskId: winnerRaw.taskId,
        status: winnerDetail?.task.status ?? winnerRaw.status,
        score: winnerRaw.score,
        durationMs: winnerRaw.durationMs,
        perspective: winnerRaw.perspective,
        ...(winnerRaw.previewSummary !== null ? { previewSummary: winnerRaw.previewSummary } : {}),
      },
      archivedLosers,
      ...(scaleStrategy === 'race' ? { cancelledLosers } : {}),
      ...(cancelledLoserErrors.length > 0 ? { cancelledLoserErrors } : {}),
      candidates: ranked.map(c => ({
        index: c.index,
        taskId: c.taskId,
        status: c.taskId === winnerRaw.taskId && winnerDetail ? winnerDetail.task.status : c.status,
        score: c.score,
        durationMs: c.durationMs,
        failedSteps: c.failedSteps,
        extraAttempts: c.extraAttempts,
        archived: archivedLosers.includes(c.taskId),
        ...(cancelledLosers.includes(c.taskId) ? { cancelled: true } : {}),
        perspective: c.perspective,
        ...(c.error ? { error: c.error } : {}),
      })),
      ...(savedPresetPath ? { savedPreset: { name: savePresetName, file: savedPresetPath } } : {}),
      ...(reportFile ? { reportFile } : {}),
      ...(learnOnFinish ? { learn: learnReceipt(learnedOutcome) } : { learn: learnReceipt(undefined, true) }),
      nextAction,
      ...(winnerDetail ? { detail: winnerDetail } : {}),
    };

    const lines = [
      `并发缩放交付完成（${scale} 路 · 策略：${scaleStrategy} · 工作流：${selectedWorkflowId}）`,
      `胜出候选：#${winnerRaw.index} ${winnerRaw.taskId}（${winnerDetail?.task.status ?? winnerRaw.status} · 得分 ${winnerRaw.score}${autoAccepted ? ' · 已自动验收' : ''}）`,
      renderTable(
        ['候选', '任务ID', '状态', '得分', '耗时(ms)', '失败步', '已归档'],
        ranked.map(c => [
          `#${c.index}${c.taskId === winnerRaw.taskId ? ' ★' : ''}`,
          shortId(c.taskId, 12),
          c.taskId === winnerRaw.taskId && winnerDetail ? winnerDetail.task.status : c.status,
          String(c.score),
          String(c.durationMs),
          String(c.failedSteps),
          archivedLosers.includes(c.taskId) ? '是' : '-',
        ]),
      ),
      ...(reportFile ? [`\n胜出者交付报告已落盘：${reportFile}`] : []),
      ...(cancelledLosers.length > 0
        ? [`竞速落败候选已尽力取消 ${cancelledLosers.length} 个：${cancelledLosers.map(id => shortId(id, 12)).join('、')}`] : []),
      ...(cancelledLoserErrors.length > 0
        ? [`取消失败 ${cancelledLoserErrors.length} 个（不阻断交付）：${cancelledLoserErrors
          .map(item => `${shortId(item.taskId, 12)}（${item.error}）`).join('、')}`] : []),
      ...(learnedOutcome?.learned
        ? [`经验提炼：${learnedOutcome.learned.created ? '新沉淀' : '已合并'} ${learnedOutcome.learned.entry.id}（scope=${learnedOutcome.learned.entry.scope}）`]
        : learnedOutcome?.error ? [`经验提炼失败（不阻断交付）：${learnedOutcome.error}`] : []),
      `\n下一步（${nextAction.kind}）：${nextAction.summary}`,
      ...nextAction.commands.map(cmd => `  $ ${cmd}`),
    ];
    emitResult(ctx, output, lines.join('\n'));
    return;
  }

  const idempotencyKey = baseIdempotencyKey;

  const created = await ctx.client.createTask(
    { workflow: selectedWorkflowId, title, input, goal },
    idempotencyKey,
  );
  if (matchedMemories.length > 0) {
    await recordMemoryHits(matchedMemories.map(m => m.id), ctx.env).catch(() => {});
  }

  if (noWait) {
    const payload = {
      id: created.id,
      idempotencyKey,
      workflow: selectedWorkflowId,
      title,
      reasons: recommendationReasons,
      ...(learnOnFinish ? { learn: { skipped: true, reason: '--no-wait：任务尚未收口，未提炼经验' } } : { learn: learnReceipt(undefined, true) }),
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
  const reportFile = flagString(args, 'report')?.trim();
  if (reportFile) {
    const report = await collectTaskReport(ctx, detail.task.id, detail);
    await writeTaskReportFile(reportFile, report);
  }
  const learnedOutcome = willLearn ? await learnFromFinishedTask(ctx, detail) : undefined;
  if (matchedMemories.length > 0 && ['review', 'delivered', 'failed', 'rejected'].includes(detail.task.status)) {
    const succeeded = detail.task.status === 'review' || detail.task.status === 'delivered';
    await recordMemoryOutcome(matchedMemories.map(m => m.id), succeeded, ctx.env).catch(() => {});
  }
  const currentSteps = detail.steps.filter(s => s.version === detail.task.version);
  const output = {
    workflow: selectedWorkflowId,
    reasons: recommendationReasons,
    idempotencyKey,
    autoAccepted,
    ...(savedPresetPath ? { savedPreset: { name: savePresetName, file: savedPresetPath } } : {}),
    ...(reportFile ? { reportFile } : {}),
    ...(previewSummary !== null ? { previewSummary } : {}),
    ...(learnOnFinish ? { learn: learnReceipt(learnedOutcome) } : { learn: learnReceipt(undefined, true) }),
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
    ...(reportFile ? [`\n交付报告已落盘：${reportFile}`] : []),
    ...(previewSummary ? ['\n交付物摘要：', previewSummary] : []),
    ...(learnedOutcome?.learned
      ? [`\n经验提炼：${learnedOutcome.learned.created ? '新沉淀' : '已按 scope+pattern 合并'} ${learnedOutcome.learned.entry.id}`
        + `（scope=${learnedOutcome.learned.entry.scope} · ${learnedOutcome.learned.sourceStatus}）`]
      : learnedOutcome?.error ? [`\n经验提炼失败（不阻断交付）：${learnedOutcome.error}`] : []),
    `\n下一步（${nextAction.kind}）：${nextAction.summary}`,
    ...nextAction.commands.map(cmd => `  $ ${cmd}`),
  ];
  emitResult(ctx, output, lines.join('\n'));
}
