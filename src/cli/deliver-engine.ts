import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { TaskDetail } from '@aap/sdk';
import type { CliContext } from './context.ts';
import {
  learnMemoryFromTask,
  matchRelevantMemories,
  recordMemoryHits,
  recordMemoryOutcome,
  upsertMemory,
} from './memory-store.ts';
import { detectWorkspaceContext, executeSingleRunSpec, type DetectedWorkspaceContext } from './commands/run.ts';
import { registerRepository } from '../delivery/repo-registry.ts';

const execFileAsync = promisify(execFile);

export interface DeliverNodeSpec {
  readonly id: string;
  readonly title?: string;
  readonly goal: string;
  readonly workflow?: string;
  readonly dependsOn?: readonly string[];
  readonly allowedPaths?: readonly string[];
  readonly acceptance?: readonly string[];
  readonly timeoutMs?: number;
  readonly inheritBaseFrom?: string;
  /** 该节点失败后自动重试的次数上限（0..3，缺省沿用 plan.defaultRetries，再缺省 0）。 */
  readonly retries?: number;
}

export interface DeliverPlan {
  readonly title: string;
  readonly goal?: string;
  readonly repository?: string;
  readonly baseCommit?: string;
  readonly concurrency?: number;
  readonly finalVerify?: readonly string[];
  /** 所有节点共享的默认自动重试次数（0..3，缺省 0）。 */
  readonly defaultRetries?: number;
  readonly nodes: readonly DeliverNodeSpec[];
}

export interface DeliverNodeResult {
  readonly id: string;
  readonly title: string;
  readonly status: 'delivered' | 'review' | 'failed' | 'rejected' | 'skipped' | 'dry-run' | 'error';
  readonly ok: boolean;
  readonly workflow?: string;
  readonly taskId?: string;
  readonly candidateSha?: string;
  readonly changedFiles?: readonly string[];
  readonly summary?: string;
  readonly durationMs: number;
  readonly autoAccepted?: boolean;
  readonly error?: string;
  /** 本次未派单，直接复用上一轮 `--resume-from` 结果中的交付物。 */
  readonly resumed?: boolean;
  /** 实际尝试次数：1 表示首次成功。`skipped` / `dry-run` 本次未派单故不出现；`--resume-from` 复用节点保留上一轮数字。 */
  readonly attempts?: number;
}

export interface VerifyCommandResult {
  readonly command: string;
  readonly ok: boolean;
  readonly exitCode: number;
  readonly outputTail: string;
}

export interface IntegrationResult {
  readonly attempted: boolean;
  readonly ok: boolean;
  readonly baseCommit: string;
  readonly integrationSha?: string;
  readonly targetBranch?: string;
  readonly mergedNodes: readonly { readonly id: string; readonly candidateSha: string }[];
  readonly verifyResults: readonly VerifyCommandResult[];
  readonly error?: string;
}

export interface DeliverExecutionResult {
  readonly title: string;
  readonly repository: string;
  readonly repoRoot: string;
  readonly baseCommit: string | null;
  readonly dryRun: boolean;
  readonly ok: boolean;
  readonly totalDurationMs: number;
  readonly order: readonly string[];
  readonly nodes: readonly DeliverNodeResult[];
  readonly integration?: IntegrationResult;
  /** 本次从 `--resume-from` 上一轮结果中直接复用、未重新派单的节点 ID（拓扑序）。 */
  readonly resumedNodes?: readonly string[];
  /** 本次是否开启收口后自动提炼经验（默认 true，`--no-learn` 为 false）。 */
  readonly learnEnabled: boolean;
  readonly learnedMemories?: number;
}

/** 自动重试次数上限：任何节点最多尝试 1 + 3 = 4 轮。 */
export const MAX_DELIVER_RETRIES = 3;

/**
 * 校验并归一化重试次数（0..3 的整数）。
 *
 * 只在字段**出现**时校验：显式给了 `null` 或非法值一律抛错（宁可在开跑前失败，
 * 也不要静默降级成 0 次重试让用户以为已经配置生效）；未出现返回 undefined。
 */
function normalizeRetries(raw: unknown, label: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || raw > MAX_DELIVER_RETRIES) {
    throw new Error(`${label} 必须是 0..${MAX_DELIVER_RETRIES} 的整数，收到：${JSON.stringify(raw)}`);
  }
  return raw;
}

/** 校验 DAG 合法性（非空、ID 唯一、依赖存在、无环）并返回拓扑排序后的节点 ID 列表。 */
export function validateDeliverPlan(raw: unknown): { readonly plan: DeliverPlan; readonly order: readonly string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('交付计划必须是 JSON 对象。');
  }
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : '复杂任务端到端交付计划';
  if (!Array.isArray(obj.nodes) || obj.nodes.length === 0) {
    throw new Error('交付计划必须包含非空 nodes 数组。');
  }

  const nodes: DeliverNodeSpec[] = [];
  const nodeMap = new Map<string, DeliverNodeSpec>();
  for (let i = 0; i < obj.nodes.length; i += 1) {
    const item = obj.nodes[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`第 ${i + 1} 个节点必须是 JSON 对象。`);
    }
    const n = item as Record<string, unknown>;
    const id = typeof n.id === 'string' ? n.id.trim() : '';
    if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) {
      throw new Error(`第 ${i + 1} 个节点 id 无效（仅允许字母/数字/._-）：${String(n.id ?? '')}`);
    }
    if (nodeMap.has(id)) {
      throw new Error(`节点 id 重复：${id}`);
    }
    const goal = typeof n.goal === 'string' ? n.goal.trim() : '';
    if (!goal) {
      throw new Error(`节点 ${id} 必须提供非空 goal。`);
    }
    const dependsOn = Array.isArray(n.dependsOn)
      ? n.dependsOn.filter((d): d is string => typeof d === 'string' && d.trim() !== '').map(d => d.trim())
      : [];
    const allowedPaths = Array.isArray(n.allowedPaths)
      ? n.allowedPaths.filter((p): p is string => typeof p === 'string' && p.trim() !== '').map(p => p.trim())
      : undefined;
    const acceptance = Array.isArray(n.acceptance)
      ? n.acceptance.filter((a): a is string => typeof a === 'string' && a.trim() !== '').map(a => a.trim())
      : undefined;
    const nodeRetries = normalizeRetries(n.retries, `节点 ${id}`);
    const spec: DeliverNodeSpec = {
      id,
      ...(typeof n.title === 'string' && n.title.trim() ? { title: n.title.trim() } : {}),
      goal,
      ...(typeof n.workflow === 'string' && n.workflow.trim() ? { workflow: n.workflow.trim() } : {}),
      dependsOn,
      ...(allowedPaths && allowedPaths.length > 0 ? { allowedPaths } : {}),
      ...(acceptance && acceptance.length > 0 ? { acceptance } : {}),
      ...(typeof n.timeoutMs === 'number' && n.timeoutMs > 0 ? { timeoutMs: Math.floor(n.timeoutMs) } : {}),
      ...(typeof n.inheritBaseFrom === 'string' && n.inheritBaseFrom.trim()
        ? { inheritBaseFrom: n.inheritBaseFrom.trim() }
        : {}),
      ...(nodeRetries !== undefined ? { retries: nodeRetries } : {}),
    };
    nodes.push(spec);
    nodeMap.set(id, spec);
  }

  for (const node of nodes) {
    for (const dep of node.dependsOn ?? []) {
      if (!nodeMap.has(dep)) {
        throw new Error(`节点 ${node.id} 依赖的未知上游节点：${dep}`);
      }
      if (dep === node.id) {
        throw new Error(`节点 ${node.id} 不能依赖自身。`);
      }
    }
    if (node.inheritBaseFrom && !(node.dependsOn ?? []).includes(node.inheritBaseFrom)) {
      throw new Error(`节点 ${node.id} 的 inheritBaseFrom(${node.inheritBaseFrom}) 必须包含在 dependsOn 中。`);
    }
  }

  // Kahn 拓扑排序检测环
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const node of nodes) {
    inDegree.set(node.id, (node.dependsOn ?? []).length);
    children.set(node.id, []);
  }
  for (const node of nodes) {
    for (const dep of node.dependsOn ?? []) {
      children.get(dep)!.push(node.id);
    }
  }
  const queue = nodes.filter(n => inDegree.get(n.id) === 0).map(n => n.id);
  const order: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    order.push(cur);
    for (const next of children.get(cur) ?? []) {
      const deg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, deg);
      if (deg === 0) queue.push(next);
    }
  }
  if (order.length !== nodes.length) {
    throw new Error('交付计划存在循环依赖，无法执行 DAG 拓扑排序。');
  }

  const finalVerify = Array.isArray(obj.finalVerify)
    ? obj.finalVerify.filter((c): c is string => typeof c === 'string' && c.trim() !== '').map(c => c.trim())
    : undefined;

  const planRetries = normalizeRetries(obj.defaultRetries, 'defaultRetries');

  const plan: DeliverPlan = {
    title,
    ...(typeof obj.goal === 'string' && obj.goal.trim() ? { goal: obj.goal.trim() } : {}),
    ...(typeof obj.repository === 'string' && obj.repository.trim() ? { repository: obj.repository.trim() } : {}),
    ...(typeof obj.baseCommit === 'string' && obj.baseCommit.trim() ? { baseCommit: obj.baseCommit.trim() } : {}),
    ...(typeof obj.concurrency === 'number' && obj.concurrency >= 1 ? { concurrency: Math.min(16, Math.floor(obj.concurrency)) } : {}),
    ...(finalVerify && finalVerify.length > 0 ? { finalVerify } : {}),
    ...(planRetries !== undefined ? { defaultRetries: planRetries } : {}),
    nodes,
  };
  return { plan, order };
}

/** 从任务快照提取候选提交 SHA、改动文件列表与交付摘要。 */
export function extractNodeDeliverable(detail: TaskDetail | undefined): {
  readonly candidateSha?: string;
  readonly changedFiles?: readonly string[];
  readonly summary?: string;
} {
  if (!detail) return {};
  const steps = detail.steps.filter(s => s.version === detail.task.version);
  let candidateSha: string | undefined;
  let changedFiles: string[] | undefined;
  let summary: string | undefined;

  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const out = steps[i]?.output as Record<string, unknown> | null | undefined;
    if (!out) continue;
    const codeArtifacts = out.codeArtifacts as Record<string, unknown> | undefined;
    const codeVerification = out.codeVerification as Record<string, unknown> | undefined;
    const receipt = out.receipt as Record<string, unknown> | undefined;
    if (!candidateSha) {
      const sha = (typeof codeArtifacts?.commitSha === 'string' && codeArtifacts.commitSha)
        || (typeof codeVerification?.commitSha === 'string' && codeVerification.commitSha)
        || (typeof receipt?.candidateSha === 'string' && receipt.candidateSha);
      if (sha && /^[a-f0-9]{40}$/i.test(sha)) candidateSha = sha.toLowerCase();
    }
    if (!changedFiles && Array.isArray(codeVerification?.changedFiles)) {
      changedFiles = codeVerification.changedFiles.filter((f): f is string => typeof f === 'string');
    }
    if (!summary && typeof receipt?.summary === 'string' && receipt.summary.trim()) {
      summary = receipt.summary.trim().slice(0, 320);
    }
  }
  return {
    ...(candidateSha ? { candidateSha } : {}),
    ...(changedFiles && changedFiles.length > 0 ? { changedFiles } : {}),
    ...(summary ? { summary } : {}),
  };
}

/** 可断点复用的节点终态：只有真正交付完成的节点才允许跳过派单。 */
const RESUMABLE_STATUSES: ReadonlySet<string> = new Set(['delivered', 'review']);

/**
 * 从上一轮 `aap deliver --json` 的完整回执中提取可复用节点。
 *
 * 只接受 `ok === true` 且终态为 `delivered` / `review` 的节点；`failed` / `rejected` /
 * `skipped` / `error` / `dry-run` 以及 `ok=false` 的节点一律不进入重用集合，下一轮会重新执行。
 *
 * 结构不合法（不是 JSON 对象、缺 `nodes` 数组）时抛错，由 CLI 转成用法错误（exit=2），
 * 避免把「读错文件」静默当成「没有可复用节点」而整单重跑。
 */
export function loadResumeNodes(prevResult: unknown): Map<string, DeliverNodeResult> {
  if (!prevResult || typeof prevResult !== 'object' || Array.isArray(prevResult)) {
    throw new Error('上一轮交付结果必须是 JSON 对象（即 aap deliver --json 的完整回执）。');
  }
  const nodes = (prevResult as Record<string, unknown>).nodes;
  if (!Array.isArray(nodes)) {
    throw new Error('上一轮交付结果缺少 nodes 数组，无法识别可复用节点。');
  }

  const resumeNodes = new Map<string, DeliverNodeResult>();
  for (const item of nodes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const n = item as Record<string, unknown>;
    const id = typeof n.id === 'string' ? n.id.trim() : '';
    const status = typeof n.status === 'string' ? n.status : '';
    if (!id || n.ok !== true || !RESUMABLE_STATUSES.has(status)) continue;

    const changedFiles = Array.isArray(n.changedFiles)
      ? n.changedFiles.filter((f): f is string => typeof f === 'string')
      : undefined;

    resumeNodes.set(id, {
      id,
      title: typeof n.title === 'string' && n.title.trim() ? n.title.trim() : id,
      status: status as 'delivered' | 'review',
      ok: true,
      ...(typeof n.workflow === 'string' && n.workflow.trim() ? { workflow: n.workflow.trim() } : {}),
      ...(typeof n.taskId === 'string' && n.taskId.trim() ? { taskId: n.taskId.trim() } : {}),
      ...(typeof n.candidateSha === 'string' && /^[a-f0-9]{40}$/i.test(n.candidateSha)
        ? { candidateSha: n.candidateSha.toLowerCase() }
        : {}),
      ...(changedFiles && changedFiles.length > 0 ? { changedFiles } : {}),
      ...(typeof n.summary === 'string' && n.summary.trim() ? { summary: n.summary.trim() } : {}),
      // 本次未派单，耗时按 0 计，避免把上一轮的耗时重复计入本轮总耗时。
      durationMs: 0,
      ...(typeof n.autoAccepted === 'boolean' ? { autoAccepted: n.autoAccepted } : {}),
      // 重试次数属于「上一轮是怎么成功的」这一事实，复用时应原样保留。
      ...(typeof n.attempts === 'number' && Number.isSafeInteger(n.attempts) && n.attempts > 0
        ? { attempts: n.attempts }
        : {}),
    });
  }
  return resumeNodes;
}

function buildUpstreamContextPrompt(
  node: DeliverNodeSpec,
  completedResults: ReadonlyMap<string, DeliverNodeResult>,
): string {
  const deps = node.dependsOn ?? [];
  if (deps.length === 0) return node.goal;
  const lines: string[] = [node.goal, '', '[上游已完成节点的交付契约与产出]'];
  for (const depId of deps) {
    const res = completedResults.get(depId);
    if (!res) continue;
    const parts = [`- 上游节点 ${depId}（${res.title}）：状态=${res.status}`];
    if (res.candidateSha) parts.push(`commit=${res.candidateSha.slice(0, 12)}`);
    if (res.changedFiles && res.changedFiles.length > 0) {
      parts.push(`改动文件=${res.changedFiles.slice(0, 8).join(', ')}`);
    }
    if (res.summary) parts.push(`摘要=${res.summary}`);
    lines.push(parts.join(' | '));
  }
  lines.push('请严格对齐上游契约与接口定义，确保最终合流无冲突、前后端/跨模块字段一致。');
  return lines.join('\n');
}

async function runHiddenGit(repoRoot: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd: repoRoot,
    windowsHide: true,
    timeout: 60_000,
  });
  return stdout.trim();
}

async function runVerifyCommand(repoRoot: string, command: string, env: NodeJS.ProcessEnv): Promise<VerifyCommandResult> {
  const isWin = process.platform === 'win32';
  const file = isWin ? (env.ComSpec || 'C:\\Windows\\System32\\cmd.exe') : '/bin/sh';
  const args = isWin ? ['/d', '/c', command] : ['-lc', command];
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      cwd: repoRoot,
      env,
      windowsHide: true,
      timeout: 300_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const combined = `${stdout}\n${stderr}`.trim();
    return {
      command,
      ok: true,
      exitCode: 0,
      outputTail: combined.length > 600 ? combined.slice(-600) : combined,
    };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string; message?: string };
    const combined = `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`.trim();
    return {
      command,
      ok: false,
      exitCode: typeof err.code === 'number' ? err.code : 1,
      outputTail: combined.length > 800 ? combined.slice(-800) : combined,
    };
  }
}

/** 按拓扑序将所有已交付节点的 candidateSha 安全 cherry-pick 合流至目标仓库，并执行 finalVerify。 */
export async function integrateDeliverResults(
  repoRoot: string,
  baseCommit: string,
  order: readonly string[],
  resultMap: ReadonlyMap<string, DeliverNodeResult>,
  options: {
    readonly targetBranch?: string;
    readonly finalVerify?: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<IntegrationResult> {
  const env = options.env ?? process.env;
  const mergedNodes: Array<{ id: string; candidateSha: string }> = [];
  const verifyResults: VerifyCommandResult[] = [];
  const seenShas = new Set<string>();

  try {
    const dirty = await runHiddenGit(repoRoot, ['status', '--porcelain']);
    if (dirty) {
      return {
        attempted: true,
        ok: false,
        baseCommit,
        mergedNodes,
        verifyResults,
        error: `目标仓库工作区不干净，无法安全合流：\n${dirty.slice(0, 300)}`,
      };
    }

    if (options.targetBranch) {
      const exists = await runHiddenGit(repoRoot, ['rev-parse', '--verify', `refs/heads/${options.targetBranch}`])
        .then(() => true, () => false);
      if (exists) {
        await runHiddenGit(repoRoot, ['checkout', options.targetBranch]);
      } else {
        await runHiddenGit(repoRoot, ['checkout', '-b', options.targetBranch, baseCommit]);
      }
    }

    for (const nodeId of order) {
      const res = resultMap.get(nodeId);
      if (!res?.ok || !res.candidateSha) continue;
      if (seenShas.has(res.candidateSha)) continue;
      seenShas.add(res.candidateSha);

      // 若该提交已是当前 HEAD 的祖先（如通过 inheritBaseFrom 链式继承），直接跳过重复 cherry-pick
      const alreadyAncestor = await runHiddenGit(repoRoot, ['merge-base', '--is-ancestor', res.candidateSha, 'HEAD'])
        .then(() => true, () => false);
      if (alreadyAncestor) {
        mergedNodes.push({ id: nodeId, candidateSha: res.candidateSha });
        continue;
      }

      try {
        await runHiddenGit(repoRoot, ['cherry-pick', res.candidateSha]);
        mergedNodes.push({ id: nodeId, candidateSha: res.candidateSha });
      } catch (cpError) {
        await runHiddenGit(repoRoot, ['cherry-pick', '--abort']).catch(() => {});
        return {
          attempted: true,
          ok: false,
          baseCommit,
          ...(options.targetBranch ? { targetBranch: options.targetBranch } : {}),
          mergedNodes,
          verifyResults,
          error: `合流节点 ${nodeId}（${res.candidateSha.slice(0, 12)}）发生冲突，已自动中止 cherry-pick：${cpError instanceof Error ? cpError.message : String(cpError)}`,
        };
      }
    }

    const integrationSha = await runHiddenGit(repoRoot, ['rev-parse', 'HEAD']);

    for (const cmd of options.finalVerify ?? []) {
      const check = await runVerifyCommand(repoRoot, cmd, env);
      verifyResults.push(check);
      if (!check.ok) {
        return {
          attempted: true,
          ok: false,
          baseCommit,
          integrationSha,
          ...(options.targetBranch ? { targetBranch: options.targetBranch } : {}),
          mergedNodes,
          verifyResults,
          error: `集成验收命令失败（exit=${check.exitCode}）：${cmd}`,
        };
      }
    }

    return {
      attempted: true,
      ok: true,
      baseCommit,
      integrationSha,
      ...(options.targetBranch ? { targetBranch: options.targetBranch } : {}),
      mergedNodes,
      verifyResults,
    };
  } catch (error) {
    return {
      attempted: true,
      ok: false,
      baseCommit,
      ...(options.targetBranch ? { targetBranch: options.targetBranch } : {}),
      mergedNodes,
      verifyResults,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 节点失败后是否允许自动重试：只有真跑且终态可重试的节点才重试（dry-run 永不重试）。 */
const RETRYABLE_STATUSES: ReadonlySet<string> = new Set(['failed', 'rejected', 'error']);

/**
 * 从一次失败尝试提取「失败根因与规避提示」，拼进下一次重试的 goal。
 *
 * 根因来源优先级：任务快照里失败步骤的 `error` > 步骤上任意 `error` > 编排层异常信息 > 终态本身。
 * 该文本会作为 `[上次尝试失败根因与规避提示]` 段落追加在 goal 末尾，供执行 Agent 规避同一个失败路径。
 */
export function buildDeliverRetryHint(input: {
  readonly attempt: number;
  readonly status: string;
  readonly detail?: TaskDetail;
  readonly error?: string;
}): string {
  const lines: string[] = ['[上次尝试失败根因与规避提示]', `- 第 ${input.attempt} 次尝试终态：${input.status}`];
  const detail = input.detail;
  if (detail) {
    const steps = detail.steps.filter(s => s.version === detail.task.version);
    const failedStepErrors = steps
      .filter(s => s.status === 'failed' && (s.error ?? '').trim() !== '')
      .map(s => `- 失败步骤 ${s.key}（第 ${s.attempt} 轮执行）：${(s.error ?? '').trim().slice(0, 400)}`);
    if (failedStepErrors.length > 0) {
      lines.push(...failedStepErrors);
    } else {
      const anyStepError = steps.find(s => (s.error ?? '').trim() !== '');
      if (anyStepError) {
        lines.push(`- 步骤错误 ${anyStepError.key}：${(anyStepError.error ?? '').trim().slice(0, 400)}`);
      }
    }
    if (detail.task.status === 'rejected') {
      lines.push('- 任务被拒绝通常意味着改动触碰红线或越出允许路径：把改动收敛到 allowedPaths 内，或补充证据说明为何必须改动。');
    }
  }
  if (input.error && input.error.trim() !== '') {
    lines.push(`- 编排层错误：${input.error.trim().slice(0, 400)}`);
  }
  if (lines.length === 2) {
    lines.push('- 本次未取到更细的失败原因，请先自检输入契约、允许路径与验收命令，再决定实现方式。');
  }
  lines.push('- 请针对上述根因调整方案：不要重复同一失败路径；若原方案与约束冲突，缩小改动范围、补充验证证据或改用等效实现。');
  return lines.join('\n');
}

/** 派单时 `input.originalRequest` 的字符预算（`buildAutoInput` 按 7800 截断，这里留出余量）。
 *  重试根因拼在 goal 末尾，若不先压缩原 goal，长需求场景下根因会被截断——恰好是最需要送达的内容。 */
const DELIVER_GOAL_BUDGET = 7600;

function composeRetryGoal(goal: string, hint: string): string {
  if (goal.length + hint.length + 2 <= DELIVER_GOAL_BUDGET) return `${goal}\n\n${hint}`;
  const keep = Math.max(0, DELIVER_GOAL_BUDGET - hint.length - 2);
  const head = keep > 3 ? `${goal.slice(0, keep - 3)}...` : '';
  return head ? `${head}\n\n${hint}` : hint;
}

export async function executeDeliverPlan(
  ctx: CliContext,
  plan: DeliverPlan,
  order: readonly string[],
  options: {
    readonly dryRun?: boolean;
    readonly autoAccept?: boolean;
    readonly integrate?: boolean;
    readonly targetBranch?: string;
    readonly learn?: boolean;
    readonly concurrency?: number;
    readonly timeoutMs?: number;
    readonly cwd?: string;
    /** 上一轮已完成的节点（`loadResumeNodes` 的结果）。命中且上游未被重跑的节点跳过派单。 */
    readonly resumeNodes?: ReadonlyMap<string, DeliverNodeResult>;
    /** 命令行覆盖的自动重试次数（0..3）。给出时优先于节点与计划的 retries 配置。 */
    readonly retries?: number;
  } = {},
): Promise<DeliverExecutionResult> {
  const startedAt = Date.now();
  const dryRun = options.dryRun ?? false;
  const autoAccept = options.autoAccept ?? true;
  // 收口后自动提炼经验默认开启；调用方显式传 false（--no-learn）才关闭。
  const learn = options.learn ?? true;
  const concurrency = Math.max(1, Math.min(16, options.concurrency ?? plan.concurrency ?? 3));
  const defaultTimeoutMs = options.timeoutMs ?? 600_000;
  // 自动重试次数：命令行 > 节点 > 计划默认 > 0。命令行覆盖值已在 CLI 层校验范围。
  const resolveRetries = (node: DeliverNodeSpec): number =>
    Math.max(0, Math.min(MAX_DELIVER_RETRIES, options.retries ?? node.retries ?? plan.defaultRetries ?? 0));
  // 断点续跑：dry-run 只做预览，节点本来就不会派单，因此不复用也不改写上一轮结论。
  // 只保留本轮计划里仍存在的节点，上一轮多出来的节点自然被忽略。
  const prevResults = dryRun ? undefined : options.resumeNodes;
  const prevResultMap = new Map<string, DeliverNodeResult>();
  for (const [id, res] of prevResults ?? []) {
    if (plan.nodes.some(node => node.id === id)) prevResultMap.set(id, res);
  }

  const [workflows, workspace] = await Promise.all([
    ctx.client.listWorkflows(ctx.signal),
    detectWorkspaceContext(plan.repository || options.cwd || process.cwd()),
  ]);
  if (workflows.length === 0) {
    throw new Error('当前 AAP 服务未注册任何可用工作流。');
  }
  if (workspace.isGitRepo && !dryRun) {
    await registerRepository(workspace.repoId, workspace.repository, ctx.env).catch(() => {});
  }

  const baseCommit = plan.baseCommit || workspace.baseCommit;
  const nodeMap = new Map(plan.nodes.map(n => [n.id, n]));
  const resultMap = new Map<string, DeliverNodeResult>();
  const detailMap = new Map<string, TaskDetail>();
  const remaining = new Set(order);
  const running = new Set<string>();
  const allMatchedMemoryIds = new Set<string>();

  const runNode = async (nodeId: string): Promise<void> => {
    const node = nodeMap.get(nodeId)!;
    const nodeStart = Date.now();

    // 断点续跑：复用上一轮已完成节点。上下游契约一致性优先于省一次派单，因此以下任一情况都
    // 必须重跑：任一上游本轮被重跑（`resumed !== true`，含被跳过或失败的上游）、上游已不在本轮
    // 计划内、或上游结果缺失。只有整条上游链本次都命中复用，才跳过派单。
    const reused = prevResultMap.get(nodeId);
    if (reused) {
      const rerunDep = (node.dependsOn ?? []).find(dep => resultMap.get(dep)?.resumed !== true);
      if (rerunDep === undefined) {
        // 复用上一轮交付物；标题以本轮计划为准，耗时只计本次（跳过了派单）。
        resultMap.set(nodeId, {
          ...reused,
          title: node.title ?? reused.title,
          durationMs: Date.now() - nodeStart,
          resumed: true,
        });
        return;
      }
    }

    // 检查上游是否有失败
    const failedDep = (node.dependsOn ?? []).find(dep => {
      const r = resultMap.get(dep);
      return r && !r.ok;
    });
    if (failedDep) {
      resultMap.set(nodeId, {
        id: nodeId,
        title: node.title ?? node.id,
        status: 'skipped',
        ok: false,
        durationMs: 0,
        error: `上游节点 ${failedDep} 未成功交付，已跳过。`,
      });
      return;
    }

    const effectiveGoal = buildUpstreamContextPrompt(node, resultMap);
    // 匹配历史经验并注入
    const matched = await matchRelevantMemories(effectiveGoal, {
      scope: workspace.repoId,
      limit: 3,
      env: ctx.env,
    }).catch(() => []);
    for (const m of matched) allMatchedMemoryIds.add(m.id);
    if (!dryRun && matched.length > 0) {
      await recordMemoryHits(matched.map(m => m.id), ctx.env).catch(() => {});
    }

    const goalWithMemories = matched.length > 0
      ? `${effectiveGoal}\n\n[历史经验参考]\n${matched.map(m => `- (${m.scope}) ${m.pattern}: ${m.guidance}`).join('\n')}`
      : effectiveGoal;

    let nodeBaseCommit = baseCommit ?? undefined;
    if (node.inheritBaseFrom) {
      const upstreamSha = resultMap.get(node.inheritBaseFrom)?.candidateSha;
      if (upstreamSha) nodeBaseCommit = upstreamSha;
    }

    // 节点级自动重试：失败且仍有剩余次数时，把本轮失败根因拼进下一次派单的 goal，并用新的幂等键重新派单。
    const maxRetries = dryRun ? 0 : resolveRetries(node);
    const maxAttempts = maxRetries + 1;
    let attempt = 1;
    let retryHint: string | undefined;

    for (;;) {
      // 每次尝试都是独立派单，必须带新幂等键：沿用同一键会被服务端当成重复提交，
      // 直接返回上一轮那个失败任务，重试等于没发生。
      const attemptGoal = retryHint ? composeRetryGoal(goalWithMemories, retryHint) : goalWithMemories;
      const idempotencyKey = randomUUID();
      try {
        const res = await executeSingleRunSpec(
          ctx,
          {
            goal: attemptGoal,
            title: node.title ?? `[${plan.title}] ${node.id}`,
            ...(node.workflow ? { workflow: node.workflow } : {}),
            repo: workspace.repoId,
            ...(nodeBaseCommit ? { baseCommit: nodeBaseCommit } : {}),
            ...(node.allowedPaths ? { paths: node.allowedPaths } : {}),
            ...(node.acceptance ? { acceptance: node.acceptance } : {}),
            timeoutMs: node.timeoutMs ?? defaultTimeoutMs,
          },
          {
            workflows,
            workspace,
            dryRun,
            noWait: false,
            autoAccept,
            timeoutMs: node.timeoutMs ?? defaultTimeoutMs,
            idempotencyKey,
          },
        );

        const status = dryRun
          ? ('dry-run' as const)
          : ((res.detail?.task.status as DeliverNodeResult['status']) ?? 'error');
        const ok = dryRun || status === 'delivered' || status === 'review';
        const deliverable = extractNodeDeliverable(res.detail);

        // 失败且还有剩余重试次数：记录本轮根因，进入下一轮。成功或次数耗尽才落终态。
        if (!ok && attempt < maxAttempts && RETRYABLE_STATUSES.has(status)) {
          retryHint = buildDeliverRetryHint({
            attempt,
            status,
            ...(res.detail ? { detail: res.detail } : {}),
          });
          // 尝试之间不落地中间结果：detailMap 只在终态记录，避免把失败尝试混进自动学习。
          attempt += 1;
          continue;
        }

        if (res.detail) detailMap.set(nodeId, res.detail);
        resultMap.set(nodeId, {
          id: nodeId,
          title: res.title,
          status,
          ok,
          workflow: res.workflow,
          ...(res.id ? { taskId: res.id } : {}),
          ...(deliverable.candidateSha ? { candidateSha: deliverable.candidateSha } : {}),
          ...(deliverable.changedFiles ? { changedFiles: deliverable.changedFiles } : {}),
          ...(deliverable.summary ? { summary: deliverable.summary } : {}),
          durationMs: Date.now() - nodeStart,
          ...(res.autoAccepted !== undefined ? { autoAccepted: res.autoAccepted } : {}),
          ...(!ok ? { error: attempt > 1 ? `节点终态为 ${status}（已尝试 ${attempt} 次）` : `节点终态为 ${status}` } : {}),
          // dry-run 未真正派单，不报「尝试次数」，避免把预览读成一次成功尝试。
          ...(dryRun ? {} : { attempts: attempt }),
        });
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // 编排层异常（派单/等待失败）同样可重试，下一轮把异常信息当根因注入。
        if (attempt < maxAttempts) {
          retryHint = buildDeliverRetryHint({ attempt, status: 'error', error: message });
          attempt += 1;
          continue;
        }
        resultMap.set(nodeId, {
          id: nodeId,
          title: node.title ?? node.id,
          status: 'error',
          ok: false,
          ...(node.workflow ? { workflow: node.workflow } : {}),
          durationMs: Date.now() - nodeStart,
          ...(attempt > 1 ? { error: `${message}（已尝试 ${attempt} 次）` } : { error: message }),
          ...(dryRun ? {} : { attempts: attempt }),
        });
        return;
      }
    }
  };

  // DAG 拓扑并发调度主循环
  while (remaining.size > 0 || running.size > 0) {
    const ready: string[] = [];
    for (const id of order) {
      if (!remaining.has(id)) continue;
      const deps = nodeMap.get(id)!.dependsOn ?? [];
      if (deps.every(dep => resultMap.has(dep))) {
        ready.push(id);
      }
    }
    if (ready.length === 0 && running.size === 0) {
      break;
    }
    const slots = Math.max(0, concurrency - running.size);
    const toLaunch = ready.slice(0, slots);
    if (toLaunch.length === 0) {
      await new Promise(r => setTimeout(r, 25));
      continue;
    }

    const activePromises: Promise<void>[] = [];
    for (const id of toLaunch) {
      remaining.delete(id);
      running.add(id);
      const p = runNode(id).finally(() => {
        running.delete(id);
      });
      activePromises.push(p);
    }
    await Promise.race(activePromises);
  }

  const orderedResults = order.map(id => resultMap.get(id)!).filter(Boolean);
  const resumedNodes = orderedResults.filter(r => r.resumed).map(r => r.id);
  const allNodesOk = orderedResults.every(r => r.ok);

  let integration: IntegrationResult | undefined;
  if (!dryRun && options.integrate && allNodesOk && workspace.isGitRepo && baseCommit) {
    integration = await integrateDeliverResults(workspace.repository, baseCommit, order, resultMap, {
      ...(options.targetBranch ? { targetBranch: options.targetBranch } : {}),
      ...(plan.finalVerify ? { finalVerify: plan.finalVerify } : {}),
      env: ctx.env,
    });
  }

  const overallOk = allNodesOk && (!integration || integration.ok);

  // 回写命中记忆的正负反馈
  if (!dryRun && allMatchedMemoryIds.size > 0) {
    await recordMemoryOutcome([...allMatchedMemoryIds], overallOk, ctx.env).catch(() => {});
  }

  // 自动提炼经验（单节点 + 整单编排经验）
  let learnedMemories = 0;
  if (!dryRun && learn) {
    for (const detail of detailMap.values()) {
      const ok = await learnMemoryFromTask(
        detail.task,
        detail.steps.map(s => ({ key: s.key, status: s.status, error: s.error })),
        ctx.env,
      ).then(() => true, () => false);
      if (ok) learnedMemories += 1;
    }
    const planSummary = `[${overallOk ? '成功' : '失败'}] DAG 交付：${plan.title.slice(0, 80)}`;
    const guidance = [
      `目标：${(plan.goal ?? plan.title).slice(0, 140)}`,
      `拓扑顺序：${order.join(' -> ')}`,
      `结果：${orderedResults.filter(r => r.ok).length}/${orderedResults.length} 节点成功${integration ? `，集成合流=${integration.ok ? '通过' : '失败'}` : ''}`,
      ...(integration?.error ? [`集成失败原因：${integration.error.slice(0, 180)}`] : []),
    ].join('\n');
    const saved = await upsertMemory(
      {
        scope: workspace.repoId,
        pattern: planSummary,
        guidance,
        tags: ['deliver-dag', overallOk ? 'delivered' : 'failed', workspace.repoId],
      },
      ctx.env,
    ).then(() => true, () => false);
    if (saved) learnedMemories += 1;
  }

  return {
    title: plan.title,
    repository: workspace.repoId,
    repoRoot: workspace.repository,
    baseCommit,
    dryRun,
    ok: overallOk,
    totalDurationMs: Date.now() - startedAt,
    order,
    nodes: orderedResults,
    ...(resumedNodes.length > 0 ? { resumedNodes } : {}),
    ...(integration ? { integration } : {}),
    learnEnabled: learn,
    ...(learn ? { learnedMemories } : {}),
  };
}

/** 把任意文本压成可安全放进 Markdown 表格单元格的单行片段。 */
function markdownCell(value: string, maxLength = 200): string {
  const flattened = value.replace(/\r?\n/g, ' ⏎ ').replace(/\|/g, '\\|').trim();
  if (flattened.length <= maxLength) return flattened;
  return `${flattened.slice(0, maxLength)}…`;
}

/** 代码围栏内使用的多行文本：命中 ``` 时改成更长的围栏，避免提前闭合。 */
function markdownFenceBlock(value: string): string {
  const body = value.replace(/\r\n/g, '\n').trimEnd();
  const fence = body.includes('```') ? '````' : '```';
  return [fence, body, fence].join('\n');
}

function formatDuration(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

/**
 * 把 `aap deliver` 的执行结果渲染为结构化 Markdown 端到端交付报告。
 *
 * 报告为纯函数输出，不含时间戳与随机数：同一份 `DeliverExecutionResult` 始终生成同一份文本，
 * 便于调用方比对、入库与在 CI 中做快照回归。
 */
export function formatDeliverReportMarkdown(result: DeliverExecutionResult): string {
  const verifyCount = result.integration?.verifyResults.length ?? 0;
  const lines: string[] = [
    `# ${result.dryRun ? 'AAP DAG 交付计划预览（dry-run）' : 'AAP DAG 端到端交付报告'}：${result.title}`,
    '',
    '## 概要',
    '',
    '| 项目 | 内容 |',
    '| --- | --- |',
    `| 总体结果 | ${result.ok ? '✅ 成功' : '❌ 失败'} |`,
    `| 执行模式 | ${result.dryRun ? 'dry-run（仅预览，不派单）' : '实跑'} |`,
    `| 仓库 | \`${result.repository}\` |`,
    `| 仓库根目录 | \`${result.repoRoot}\` |`,
    `| 基线提交 | ${result.baseCommit ? `\`${result.baseCommit}\`` : '（未解析到基线，按各节点当前 HEAD）'} |`,
    `| 总耗时 | ${formatDuration(result.totalDurationMs)} (${result.totalDurationMs}ms) |`,
    `| 节点 | ${result.nodes.filter(n => n.ok).length}/${result.nodes.length} 成功 |`,
    `| 复用节点 | ${result.resumedNodes && result.resumedNodes.length > 0
      ? `${result.resumedNodes.length} 个：${result.resumedNodes.map(id => `\`${id}\``).join(', ')}`
      : '（无）'} |`,
    `| 沉淀经验 | ${result.learnEnabled
      ? (result.learnedMemories !== undefined ? `${result.learnedMemories} 条` : '已开启（无沉淀）')
      : '已关闭（--no-learn）'} |`,
  ];

  lines.push(
    '',
    '## 拓扑顺序',
    '',
    result.order.length > 0 ? result.order.map(id => `\`${id}\``).join(' → ') : '（空）',
    '',
    '## 节点明细',
    '',
    '| 节点 | 状态 | taskId | candidateSha | 耗时 | 改动文件 | 摘要 / 错误 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  );

  for (const node of result.nodes) {
    const changed = node.changedFiles && node.changedFiles.length > 0
      ? `${node.changedFiles.length} 个：${node.changedFiles.join(', ')}`
      : '-';
    const note = node.error ? `❌ ${node.error}` : (node.summary ?? node.title);
    lines.push([
      `| ${markdownCell(node.id, 60)}`,
      `${node.ok ? '✅' : '⚠️'} ${node.status}${node.resumed ? '（复用上一轮）' : ''}${node.autoAccepted ? '（已自动验收）' : ''}${
        node.attempts !== undefined && node.attempts > 1 ? `（${node.attempts}次尝试）` : ''
      }`,
      node.taskId ? `\`${node.taskId}\`` : '-',
      node.candidateSha ? `\`${node.candidateSha}\`` : '-',
      formatDuration(node.durationMs),
      markdownCell(changed),
      markdownCell(note),
    ].join(' | ') + ' |');
  }

  const changedFiles = [...new Set(result.nodes.flatMap(n => n.changedFiles ?? []))];
  if (changedFiles.length > 0) {
    lines.push('', '## 全部改动文件', '', ...changedFiles.map(file => `- \`${file}\``));
  }

  lines.push('', '## 集成合流与 finalVerify', '');
  if (!result.integration) {
    lines.push(
      result.dryRun
        ? 'dry-run 未执行合流（不修改仓库）。'
        : '未执行集成合流（未传 `--integrate`，或存在未成功交付节点）。',
    );
  } else {
    const integration = result.integration;
    lines.push(
      '| 项目 | 内容 |',
      '| --- | --- |',
      `| 合流结果 | ${integration.ok ? '✅ 通过' : '❌ 失败'} |`,
      `| 合流基线 | \`${integration.baseCommit}\` |`,
      `| 目标分支 | ${integration.targetBranch ? `\`${integration.targetBranch}\`` : '（当前分支）'} |`,
      `| 合流后 HEAD | ${integration.integrationSha ? `\`${integration.integrationSha}\`` : '（未生成）'} |`,
      `| 合流节点 | ${integration.mergedNodes.length > 0
        ? integration.mergedNodes.map(m => `${m.id}@${m.candidateSha.slice(0, 12)}`).join(', ')
        : '（无）'} |`,
      `| 验收命令 | ${verifyCount} 条 |`,
    );
    if (integration.error) {
      lines.push('', `**合流失败原因**：${integration.error}`);
    }
    if (verifyCount > 0) {
      lines.push(
        '',
        '| # | 验收命令 | 结果 | exitCode |',
        '| --- | --- | --- | --- |',
        ...integration.verifyResults.map((v, index) => (
          `| ${index + 1} | ${markdownCell(v.command, 160)} | ${v.ok ? '✅ 通过' : '❌ 失败'} | ${v.exitCode} |`
        )),
      );
      for (const [index, v] of integration.verifyResults.entries()) {
        const tail = v.outputTail.trim();
        lines.push(
          '',
          `### finalVerify #${index + 1}：\`${markdownCell(v.command, 160)}\``,
          '',
          tail ? markdownFenceBlock(tail) : '（无输出）',
        );
      }
    }
  }

  lines.push('', '## 沉淀经验', '', result.learnEnabled
    ? `本次共沉淀 ${result.learnedMemories ?? 0} 条经验（各节点自学习 + 整单 DAG 编排经验）。`
    : '本次未沉淀经验（`--no-learn` 显式关闭）。', '');

  return lines.join('\n');
}

/** 把 Markdown 报告写入指定路径（自动创建父目录），返回绝对路径。 */
export async function writeDeliverReportFile(
  outPath: string,
  result: DeliverExecutionResult,
): Promise<string> {
  const absPath = resolve(outPath);
  await mkdir(dirname(absPath), { recursive: true });
  await writeFile(absPath, formatDeliverReportMarkdown(result), 'utf8');
  return absPath;
}

/** 根据当前项目目录结构生成标准复杂任务（前后端全栈 / 多模块）DAG 交付计划模板。 */
export async function buildDeliverTemplate(
  goal: string,
  template: 'fullstack' | 'modular',
  workspace: DetectedWorkspaceContext,
): Promise<DeliverPlan> {
  const dirs = await readdir(workspace.repository, { withFileTypes: true })
    .then(entries => entries.filter(e => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map(e => e.name))
    .catch(() => [] as string[]);

  const findDir = (candidates: readonly string[], fallback: string) =>
    candidates.find(c => dirs.some(d => d.toLowerCase() === c)) ?? fallback;

  if (template === 'fullstack') {
    const backendDir = findDir(['backend', 'server', 'api', 'src'], 'server');
    const frontendDir = findDir(['frontend', 'web', 'client', 'public', 'ui'], 'web');
    const testDir = findDir(['tests', 'test', 'e2e'], 'tests');
    return {
      title: `全栈端到端交付：${goal.slice(0, 48)}`,
      goal,
      repository: workspace.repoId,
      ...(workspace.baseCommit ? { baseCommit: workspace.baseCommit } : {}),
      concurrency: 2,
      finalVerify: ['npm test'],
      nodes: [
        {
          id: 'backend',
          title: '后端 API 与数据逻辑实现',
          goal: `围绕总目标「${goal}」，实现后端 REST API、数据持久化、参数校验与单元测试，并在提交说明与回执摘要中清晰列出 API 端点与 JSON 契约。`,
          workflow: 'agent.code-quick-fix.v1',
          allowedPaths: [backendDir, testDir],
          acceptance: ['后端接口完整实现并通过单元测试'],
        },
        {
          id: 'frontend',
          title: '前端页面与交互实现',
          goal: `围绕总目标「${goal}」，严格对齐上游后端 API 契约实现前端页面 UI、状态管理、交互操作与错误提示，确保零控制台报错。`,
          workflow: 'agent.code-quick-fix.v1',
          dependsOn: ['backend'],
          allowedPaths: [frontendDir],
          acceptance: ['前端页面完整对接后端 API 且交互正常'],
        },
      ],
    };
  }

  return {
    title: `多模块端到端交付：${goal.slice(0, 48)}`,
    goal,
    repository: workspace.repoId,
    ...(workspace.baseCommit ? { baseCommit: workspace.baseCommit } : {}),
    concurrency: 3,
    finalVerify: ['npm test'],
    nodes: [
      {
        id: 'core',
        title: '核心契约与基础模块',
        goal: `围绕总目标「${goal}」，实现共享类型、核心逻辑与单元测试。`,
        workflow: 'agent.code-quick-fix.v1',
        allowedPaths: workspace.defaultAllowedPaths.slice(0, 4),
        acceptance: ['核心逻辑实现且单测通过'],
      },
      {
        id: 'integration',
        title: '上层接入与端到端回归',
        goal: `围绕总目标「${goal}」，基于上游核心模块完成上层接入与端到端回归测试。`,
        workflow: 'agent.code-quick-fix.v1',
        dependsOn: ['core'],
        allowedPaths: workspace.defaultAllowedPaths.slice(0, 6),
        acceptance: ['端到端回归通过'],
      },
    ],
  };
}
