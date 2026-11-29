import { randomUUID } from 'node:crypto';
import type { TaskDetail } from '@aap/sdk';
import type { CliContext } from './context.ts';
import {
  matchRelevantMemories,
  recordMemoryHits,
} from './memory-store.ts';
import { executeSingleRunSpec, type DetectedWorkspaceContext } from './commands/run.ts';
import type {
  DeliverNodeResult,
  DeliverNodeSpec,
  DeliverPlan,
} from './deliver-types.ts';

/**
 * 单个 DAG 节点的执行体：契约接力、历史经验注入、节点级自动重试与终态落库。
 *
 * 从 `deliver-engine.ts` 原样外移，`createNodeRunner` 返回的闭包与原 `runNode` 完全等价：
 * 调度循环（拓扑并发）仍留在引擎，节点「怎么跑」的细节收敛在这里。
 */

/** 交付物提取器签名：实现在 `deliver-engine.ts`（`extractNodeDeliverable`），以依赖注入方式传进来，
 *  避免 `deliver-engine` ↔ `deliver-execute` 形成静态循环导入。 */
export type DeliverableExtractor = (detail: TaskDetail | undefined) => {
  readonly candidateSha?: string;
  readonly changedFiles?: readonly string[];
  readonly summary?: string;
};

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

/**
 * 节点执行体所需的全部共享状态；由 `executeDeliverPlan` 一次性构造，闭包在整轮编排内复用。
 */
export interface DeliverNodeRunnerDeps {
  readonly ctx: CliContext;
  readonly plan: DeliverPlan;
  readonly workspace: DetectedWorkspaceContext;
  readonly workflows: readonly { readonly id: string; readonly title: string }[];
  readonly nodeMap: ReadonlyMap<string, DeliverNodeSpec>;
  readonly prevResultMap: ReadonlyMap<string, DeliverNodeResult>;
  readonly resultMap: Map<string, DeliverNodeResult>;
  readonly detailMap: Map<string, TaskDetail>;
  readonly matchedMemoryIds: Set<string>;
  readonly baseCommit: string | null;
  readonly dryRun: boolean;
  readonly autoAccept: boolean;
  readonly defaultTimeoutMs: number;
  readonly resolveRetries: (node: DeliverNodeSpec) => number;
  /** 交付物提取器（`extractNodeDeliverable`），依赖注入以避免模块循环。 */
  readonly extractDeliverable: DeliverableExtractor;
}

/** 构造单个节点的执行闭包（原 `executeDeliverPlan` 内的 `runNode`，逐行等价外移）。 */
export function createNodeRunner(deps: DeliverNodeRunnerDeps): (nodeId: string) => Promise<void> {
  const {
    ctx,
    plan,
    workspace,
    workflows,
    nodeMap,
    prevResultMap,
    resultMap,
    detailMap,
    matchedMemoryIds,
    baseCommit,
    dryRun,
    autoAccept,
    defaultTimeoutMs,
    resolveRetries,
    extractDeliverable,
  } = deps;

  return async (nodeId: string): Promise<void> => {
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
    for (const m of matched) matchedMemoryIds.add(m.id);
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
    // 若配置了阶梯升档工作流（escalationWorkflows / defaultEscalationWorkflows），第 2..N 轮自动切到更高能力工作流接管。
    const escalationChain = node.escalationWorkflows ?? plan.defaultEscalationWorkflows ?? [];
    const maxRetries = dryRun ? 0 : resolveRetries(node);
    const maxAttempts = maxRetries + 1;
    let attempt = 1;
    let retryHint: string | undefined;
    const workflowTrail: string[] = [];

    const resolveAttemptWorkflow = (currentAttempt: number): string | undefined => {
      if (currentAttempt <= 1 || escalationChain.length === 0) return node.workflow;
      const candidate = escalationChain[Math.min(currentAttempt - 2, escalationChain.length - 1)];
      // 仅在目录已注册该工作流（或调用方显式透传）时切换到升档工作流
      if (candidate && (workflows.length === 0 || workflows.some(w => w.id === candidate))) {
        return candidate;
      }
      return node.workflow;
    };

    for (;;) {
      // 每次尝试都是独立派单，必须带新幂等键：沿用同一键会被服务端当成重复提交，
      // 直接返回上一轮那个失败任务，重试等于没发生。
      const attemptWorkflow = resolveAttemptWorkflow(attempt);
      const attemptGoal = retryHint ? composeRetryGoal(goalWithMemories, retryHint) : goalWithMemories;
      const idempotencyKey = randomUUID();
      try {
        const res = await executeSingleRunSpec(
          ctx,
          {
            goal: attemptGoal,
            title: node.title ?? `[${plan.title}] ${node.id}`,
            ...(attemptWorkflow ? { workflow: attemptWorkflow } : {}),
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
        workflowTrail.push(res.workflow);

        const status = dryRun
          ? ('dry-run' as const)
          : ((res.detail?.task.status as DeliverNodeResult['status']) ?? 'error');
        const ok = dryRun || status === 'delivered' || status === 'review';
        const deliverable = extractDeliverable(res.detail);

        // 失败且还有剩余重试次数：记录本轮根因，进入下一轮。成功或次数耗尽才落终态。
        if (!ok && attempt < maxAttempts && RETRYABLE_STATUSES.has(status)) {
          const nextWorkflow = resolveAttemptWorkflow(attempt + 1);
          const baseHint = buildDeliverRetryHint({
            attempt,
            status,
            ...(res.detail ? { detail: res.detail } : {}),
          });
          retryHint = nextWorkflow && nextWorkflow !== res.workflow
            ? `${baseHint}\n- 阶梯升档：第 ${attempt + 1} 次尝试已从 ${res.workflow} 自动升档至 ${nextWorkflow} 接管。`
            : baseHint;
          // 尝试之间不落地中间结果：detailMap 只在终态记录，避免把失败尝试混进自动学习。
          attempt += 1;
          continue;
        }

        if (res.detail) detailMap.set(nodeId, res.detail);
        const escalated = !dryRun && workflowTrail.length > 1 && new Set(workflowTrail).size > 1;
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
          ...(escalated ? { escalatedWorkflows: workflowTrail } : {}),
        });
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (attemptWorkflow) workflowTrail.push(attemptWorkflow);
        // 编排层异常（派单/等待失败）同样可重试，下一轮把异常信息当根因注入。
        if (attempt < maxAttempts) {
          const nextWorkflow = resolveAttemptWorkflow(attempt + 1);
          const baseHint = buildDeliverRetryHint({ attempt, status: 'error', error: message });
          retryHint = nextWorkflow && nextWorkflow !== attemptWorkflow
            ? `${baseHint}\n- 阶梯升档：第 ${attempt + 1} 次尝试已自动升档至 ${nextWorkflow} 接管。`
            : baseHint;
          attempt += 1;
          continue;
        }
        const escalated = !dryRun && workflowTrail.length > 1 && new Set(workflowTrail).size > 1;
        resultMap.set(nodeId, {
          id: nodeId,
          title: node.title ?? node.id,
          status: 'error',
          ok: false,
          ...(attemptWorkflow ? { workflow: attemptWorkflow } : {}),
          durationMs: Date.now() - nodeStart,
          ...(attempt > 1 ? { error: `${message}（已尝试 ${attempt} 次）` } : { error: message }),
          ...(dryRun ? {} : { attempts: attempt }),
          ...(escalated ? { escalatedWorkflows: workflowTrail } : {}),
        });
        return;
      }
    }
  };
}
