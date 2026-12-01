import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import type { TaskDetail } from '@aap/sdk';
import type { CliContext } from './context.ts';
import {
  matchRelevantMemories,
  recordMemoryHits,
} from './memory-store.ts';
import { executeSingleRunSpec, type DetectedWorkspaceContext } from './commands/run.ts';
import { acquireRuntimeSlot, releaseRuntimeSlot, type RuntimeSlotLease } from '../execution/runtime-slots.ts';
import {
  computeDeliverNodeSpecDigest,
  type DeliverNodeResult,
  type DeliverNodeSpec,
  type DeliverPlan,
} from './deliver-types.ts';

const execFileAsync = promisify(execFile);

async function isCommitReachableInRepo(repoRoot: string, sha: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', `${sha}^{commit}`], {
      cwd: repoRoot,
      windowsHide: true,
      timeout: 15_000,
    });
    return stdout.trim().toLowerCase() === sha.toLowerCase();
  } catch {
    return false;
  }
}

export interface ResumeOriginMeta {
  readonly repository?: string;
  readonly repoRoot?: string;
  readonly baseCommit?: string | null;
}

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
  readonly resumeOriginMeta?: ResumeOriginMeta;
  readonly integrate?: boolean;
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
    resumeOriginMeta,
    integrate,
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
    const expectedSpecDigest = computeDeliverNodeSpecDigest({
      repository: workspace.repoId,
      baseCommit,
      node,
    });

    // Round 3 P1-3 严格可信契约与权威核对：
    // 复用上一轮已完成节点前，必须同时满足：
    // 1. 整条上游依赖链均已命中复用（`resumed === true`）；
    // 2. 必须存在顶层来源元数据（`resumeOriginMeta`），且 `repository` 与 `baseCommit` 均存在并与当前一致
    //    （严禁通过删除顶层 repository/baseCommit 绕过跨仓库/跨基线检查）；
    // 3. 若节点带 `specDigest`：必须与当前规范指纹完全匹配；
    // 4. 若旧格式无 `specDigest`：要求顶层 `repository` 与 `baseCommit` 均非空且一致，
    //    且若提供 `taskId` 且非 `dryRun`，通过 `ctx.client.getTask(taskId)` 核对服务端权威任务状态确为
    //    `delivered`/`review` 且工作流/交付 SHA 一致；无法核对或不一致一律拒绝复用重新派单！
    // 5. 若节点带 `candidateSha` 且处于 Git 仓库，该提交必须在当前仓库对象库可达。
    const reused = prevResultMap.get(nodeId);
    if (reused) {
      const rerunDep = (node.dependsOn ?? []).find(dep => resultMap.get(dep)?.resumed !== true);
      let canReuse = rerunDep === undefined;

      // 强制要求顶层 repository 与 baseCommit 存在且匹配（杜绝缺元数据绕过）
      if (canReuse) {
        if (!resumeOriginMeta) {
          canReuse = false;
        } else {
          const prevRepo = resumeOriginMeta.repository?.trim();
          const hasBaseCommit = resumeOriginMeta.baseCommit !== undefined;
          if (!prevRepo || !hasBaseCommit) {
            canReuse = false;
          } else {
            if (prevRepo.toLowerCase() !== workspace.repoId.trim().toLowerCase()) {
              canReuse = false;
            }
            if (
              canReuse
              && resumeOriginMeta.repoRoot !== undefined
              && resolve(resumeOriginMeta.repoRoot).toLowerCase() !== resolve(workspace.repository).toLowerCase()
            ) {
              canReuse = false;
            }
            if (
              canReuse
              && (resumeOriginMeta.baseCommit?.toLowerCase() ?? null) !== (baseCommit?.toLowerCase() ?? null)
            ) {
              canReuse = false;
            }
          }
        }
      }

      if (canReuse) {
        if (reused.specDigest !== undefined && reused.specDigest !== expectedSpecDigest) {
          canReuse = false;
        }
        if (canReuse && reused.workflow && node.workflow && reused.workflow !== node.workflow) {
          canReuse = false;
        }
        // Round 4 P1-3 根治：非 dryRun 模式下，无论回执是否带有匹配的 specDigest，
        // 一律强制要求具备有效 taskId，并向服务端 getTask 权威核对任务确为 delivered/review 且
        // workflow 与 candidateSha 一致，彻底封堵“伪造 specDigest + 缺/假 taskId”跳过派单！
        if (canReuse && !dryRun) {
          const authTaskId = reused.taskId?.trim();
          if (!authTaskId || typeof ctx.client.getTask !== 'function') {
            canReuse = false;
          } else {
            try {
              const authDetail = await ctx.client.getTask(authTaskId, ctx.signal);
              const authStatus = authDetail?.task?.status;
              if (authStatus !== 'delivered' && authStatus !== 'review') {
                canReuse = false;
              }
              if (canReuse && node.workflow && authDetail.task.workflow !== node.workflow) {
                canReuse = false;
              }
              if (canReuse && reused.workflow && authDetail.task.workflow !== reused.workflow) {
                canReuse = false;
              }
              if (canReuse) {
                const authDeliverable = extractDeliverable(authDetail);
                // 终轮收口 #6：双向核对 candidateSha，服务端存在权威 SHA 时本地缺失或不一致一律拒绝复用
                const expectedSha = authDeliverable.candidateSha?.toLowerCase();
                const localSha = reused.candidateSha?.toLowerCase();
                if (expectedSha !== localSha) {
                  canReuse = false;
                }
                const authInput = authDetail.task.input as Record<string, unknown> | undefined;
                if (
                  canReuse
                  && reused.specDigest === undefined
                  && typeof authInput?.originalRequest === 'string'
                  && authInput.originalRequest.trim() !== ''
                  && !authInput.originalRequest.includes(node.goal.trim())
                ) {
                  canReuse = false;
                }
              }
            } catch {
              canReuse = false;
            }
          }
        }
      }

      if (canReuse && reused.candidateSha && workspace.isGitRepo) {
        const reachable = await isCommitReachableInRepo(workspace.repository, reused.candidateSha);
        if (!reachable) canReuse = false;
      }
      if (canReuse) {
        // 复用上一轮交付物；标题以本轮计划为准，本次未派单耗时记为 0，并记录当前 specDigest。
        resultMap.set(nodeId, {
          ...reused,
          title: node.title ?? reused.title,
          durationMs: 0,
          resumed: true,
          specDigest: expectedSpecDigest,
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
        specDigest: expectedSpecDigest,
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
        let slotLease: RuntimeSlotLease | undefined;
        let runGoal = attemptGoal;
        if (!dryRun && node.needsRuntimeSlot) {
          slotLease = await acquireRuntimeSlot(`deliver:${plan.title.slice(0, 32)}:${nodeId}:a${attempt}`, { env: ctx.env });
          runGoal = `${attemptGoal}\n\n[动态运行槽位隔离配置 · slot-${slotLease.slotId}]\n`
            + `- 前端端口：AAP_FRONTEND_PORT=${slotLease.frontendPort}（PORT=${slotLease.frontendPort}）\n`
            + `- 后端端口：AAP_BACKEND_PORT=${slotLease.backendPort}\n`
            + `- 预览端口：AAP_PREVIEW_PORT=${slotLease.previewPort}\n`
            + `- 测试数据库 Schema：AAP_TEST_DB_SCHEMA=${slotLease.testDbSchema}\n`
            + `- 独立浏览器 Profile：AAP_BROWSER_PROFILE=${slotLease.browserProfile}\n`
            + '启动本地服务或调用 aap_browser_use 验收时请绑定以上隔离端口与 Profile，避免与并发任务冲突。';
        }
        let res;
        try {
          res = await executeSingleRunSpec(
            ctx,
            {
              goal: runGoal,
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
        } finally {
          if (slotLease) {
            await releaseRuntimeSlot(slotLease).catch(() => {});
          }
        }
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
          specDigest: expectedSpecDigest,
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
          specDigest: expectedSpecDigest,
        });
        return;
      }
    }
  };
}
