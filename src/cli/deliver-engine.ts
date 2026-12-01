import { readdir } from 'node:fs/promises';
import type { TaskDetail } from '@aap/sdk';
import type { CliContext } from './context.ts';
import {
  learnMemoryFromTask,
  recordMemoryOutcome,
  upsertMemory,
} from './memory-store.ts';
import { detectWorkspaceContext, type DetectedWorkspaceContext } from './commands/run.ts';
import { registerRepository } from '../delivery/repo-registry.ts';
import {
  computeDeliverNodeSpecDigest,
  MAX_DELIVER_RETRIES,
  normalizeEscalationWorkflows,
  normalizeRetries,
  type DeliverExecutionResult,
  type DeliverNodeResult,
  type DeliverNodeSpec,
  type DeliverPlan,
  type IntegrationResult,
} from './deliver-types.ts';
import { integrateDeliverResults } from './deliver-integrate.ts';
import { integrateViaMergeQueue } from './merge-queue.ts';
import { buildDeliverRetryHint, createNodeRunner, type ResumeOriginMeta } from './deliver-execute.ts';

// 向后兼容：历史调用方与测试只从 `deliver-engine.ts` 引入，这里原样转出拆分后的全部公开面，
// 保证 `commands/deliver.ts`、`commands/presets.ts`、`trace-plan.ts`、`tests/deliver-and-repo.test.ts`
// 的既有 import 零改动。
export {
  computeDeliverNodeSpecDigest,
  MAX_DELIVER_RETRIES,
  type DeliverExecutionResult,
  type DeliverNodeResult,
  type DeliverNodeSpec,
  type DeliverPlan,
  type IntegrationResult,
  type VerifyCommandResult,
} from './deliver-types.ts';
export type { DeliverNodeRunnerDeps, DeliverableExtractor, ResumeOriginMeta } from './deliver-execute.ts';
export { buildDeliverRetryHint } from './deliver-execute.ts';
export { integrateDeliverResults } from './deliver-integrate.ts';
export { formatDeliverReportMarkdown, writeDeliverReportFile } from './deliver-report.ts';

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
    const escalationWorkflows = normalizeEscalationWorkflows(n.escalationWorkflows, `节点 ${id} 的 escalationWorkflows`);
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
      ...(escalationWorkflows ? { escalationWorkflows } : {}),
      ...(n.needsRuntimeSlot === true ? { needsRuntimeSlot: true } : {}),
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
  const defaultEscalationWorkflows = normalizeEscalationWorkflows(
    obj.defaultEscalationWorkflows,
    'defaultEscalationWorkflows',
  );

  const plan: DeliverPlan = {
    title,
    ...(typeof obj.goal === 'string' && obj.goal.trim() ? { goal: obj.goal.trim() } : {}),
    ...(typeof obj.repository === 'string' && obj.repository.trim() ? { repository: obj.repository.trim() } : {}),
    ...(typeof obj.baseCommit === 'string' && obj.baseCommit.trim() ? { baseCommit: obj.baseCommit.trim() } : {}),
    ...(typeof obj.concurrency === 'number' && obj.concurrency >= 1 ? { concurrency: Math.min(16, Math.floor(obj.concurrency)) } : {}),
    ...(finalVerify && finalVerify.length > 0 ? { finalVerify } : {}),
    ...(planRetries !== undefined ? { defaultRetries: planRetries } : {}),
    ...(defaultEscalationWorkflows ? { defaultEscalationWorkflows } : {}),
    ...(obj.mergeQueue === true ? { mergeQueue: true } : {}),
    nodes,
  };
  return { plan, order };
}

const RESUME_ORIGIN_META = new WeakMap<ReadonlyMap<string, DeliverNodeResult>, ResumeOriginMeta>();

/** 读取 `loadResumeNodes` 附着在返回 Map 上的来源仓库/基线元信息。 */
export function getResumeOriginMeta(
  resumeNodes: ReadonlyMap<string, DeliverNodeResult> | undefined,
): ResumeOriginMeta | undefined {
  return resumeNodes ? RESUME_ORIGIN_META.get(resumeNodes) : undefined;
}

/** 可断点复用的节点终态：只有真正交付完成的节点才允许跳过派单。 */
const RESUMABLE_STATUSES: ReadonlySet<string> = new Set(['delivered', 'review']);

/**
 * 从上一轮 `aap deliver --json` 的完整回执中提取可复用节点。
 *
 * 只接受 `ok === true` 且终态为 `delivered` / `review` 的节点；`failed` / `rejected` /
 * `skipped` / `error` / `dry-run` 以及 `ok=false` 的节点一律不进入重用集合，下一轮会重新执行。
 *
 * 同时提取顶层 `repository` / `repoRoot` / `baseCommit` 元数据与节点级 `specDigest`，
 * 供执行层严格校验复用契约，防止跨仓库、跨基线或修改 goal 后错误复用旧产物。
 *
 * 结构不合法（不是 JSON 对象、缺 `nodes` 数组）时抛错，由 CLI 转成用法错误（exit=2），
 * 避免把「读错文件」静默当成「没有可复用节点」而整单重跑。
 */
export function loadResumeNodes(prevResult: unknown): Map<string, DeliverNodeResult> {
  if (!prevResult || typeof prevResult !== 'object' || Array.isArray(prevResult)) {
    throw new Error('上一轮交付结果必须是 JSON 对象（即 aap deliver --json 的完整回执）。');
  }
  const top = prevResult as Record<string, unknown>;
  const nodes = top.nodes;
  if (!Array.isArray(nodes)) {
    throw new Error('上一轮交付结果缺少 nodes 数组，无法识别可复用节点。');
  }
  if (top.repository !== undefined && (typeof top.repository !== 'string' || !top.repository.trim())) {
    throw new Error('上一轮交付结果的 repository 字段格式无效。');
  }
  if (top.repoRoot !== undefined && (typeof top.repoRoot !== 'string' || !top.repoRoot.trim())) {
    throw new Error('上一轮交付结果的 repoRoot 字段格式无效。');
  }
  if (
    top.baseCommit !== undefined
    && top.baseCommit !== null
    && (typeof top.baseCommit !== 'string' || !/^[a-f0-9]{40}$/i.test(top.baseCommit.trim()))
  ) {
    throw new Error('上一轮交付结果的 baseCommit 字段格式无效（须为 40 位十六进制 SHA 或 null）。');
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
      ...(typeof n.specDigest === 'string' && /^[a-f0-9]{64}$/i.test(n.specDigest.trim())
        ? { specDigest: n.specDigest.trim().toLowerCase() }
        : {}),
    });
  }

  const originMeta: ResumeOriginMeta = {
    ...(typeof top.repository === 'string' && top.repository.trim() ? { repository: top.repository.trim() } : {}),
    ...(typeof top.repoRoot === 'string' && top.repoRoot.trim() ? { repoRoot: top.repoRoot.trim() } : {}),
    ...(top.baseCommit === null
      ? { baseCommit: null }
      : typeof top.baseCommit === 'string' && top.baseCommit.trim()
        ? { baseCommit: top.baseCommit.trim().toLowerCase() }
        : {}),
  };
  RESUME_ORIGIN_META.set(resumeNodes, originMeta);
  return resumeNodes;
}

export async function executeDeliverPlan(
  ctx: CliContext,
  plan: DeliverPlan,
  order: readonly string[],
  options: {
    readonly dryRun?: boolean;
    readonly autoAccept?: boolean;
    readonly integrate?: boolean;
    readonly mergeQueue?: boolean;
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
  const resumeOriginMeta = dryRun ? undefined : getResumeOriginMeta(options.resumeNodes);

  const runNode = createNodeRunner({
    ctx,
    plan,
    workspace,
    workflows,
    nodeMap,
    prevResultMap,
    ...(resumeOriginMeta ? { resumeOriginMeta } : {}),
    integrate: options.integrate ?? false,
    resultMap,
    detailMap,
    matchedMemoryIds: allMatchedMemoryIds,
    baseCommit,
    dryRun,
    autoAccept,
    defaultTimeoutMs,
    resolveRetries,
    extractDeliverable: extractNodeDeliverable,
  });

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
    const useMergeQueue = options.mergeQueue ?? plan.mergeQueue ?? false;
    if (useMergeQueue) {
      const queued = await integrateViaMergeQueue(
        {
          title: plan.title,
          repoRoot: workspace.repository,
          baseCommit,
          order,
          resultMap,
          ...(options.targetBranch ? { targetBranch: options.targetBranch } : {}),
          ...(plan.finalVerify ? { finalVerify: plan.finalVerify } : {}),
        },
        { env: ctx.env },
      );
      integration = { ...queued.integration, mergeQueueItemId: queued.item.id };
    } else {
      integration = await integrateDeliverResults(workspace.repository, baseCommit, order, resultMap, {
        ...(options.targetBranch ? { targetBranch: options.targetBranch } : {}),
        ...(plan.finalVerify ? { finalVerify: plan.finalVerify } : {}),
        env: ctx.env,
      });
    }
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

export type DeliverTemplateKind = 'fullstack' | 'frontend' | 'backend' | 'separation' | 'modular' | 'tiered';

/** 根据当前项目目录结构生成标准复杂任务（全栈契约并发 / 纯前端 / 纯后端 / 三权分立 / 多模块 / 三级异构阶梯蜂群）DAG 交付计划模板。 */
export async function buildDeliverTemplate(
  goal: string,
  template: DeliverTemplateKind,
  workspace: DetectedWorkspaceContext,
): Promise<DeliverPlan> {
  const dirs = await readdir(workspace.repository, { withFileTypes: true })
    .then(entries => entries.filter(e => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map(e => e.name))
    .catch(() => [] as string[]);

  const findDir = (candidates: readonly string[], fallback: string) =>
    candidates.find(c => dirs.some(d => d.toLowerCase() === c)) ?? fallback;

  if (template === 'tiered') {
    const corePaths = workspace.defaultAllowedPaths.slice(0, 4);
    const testDir = findDir(['tests', 'test', 'e2e'], 'tests');
    return {
      title: `三级异构阶梯蜂群交付：${goal.slice(0, 44)}`,
      goal,
      repository: workspace.repoId,
      ...(workspace.baseCommit ? { baseCommit: workspace.baseCommit } : {}),
      concurrency: 3,
      defaultRetries: 2,
      defaultEscalationWorkflows: ['agent.code-delivery.v1', 'agent.tiered-swarm.v1'],
      finalVerify: ['npm test'],
      nodes: [
        {
          id: 'core-tiered',
          title: '核心架构与多版本竞标融合实现',
          goal: `围绕总目标「${goal}」，由无限预算模型做情报蒸馏与三路并发竞标、高阶模型定案融合与终审，产出高质量核心提交。`,
          workflow: 'agent.tiered-swarm.v1',
          allowedPaths: corePaths,
          acceptance: ['核心功能完整实现、经多版本竞标融合与独立终审通过'],
        },
        {
          id: 'tests-and-docs',
          title: '边缘单测补全与文档同步（失败自动阶梯升档）',
          goal: `基于上游核心提交，补齐边界/异常场景单测与对外文档契约同步，默认由无限预算模型快速闭环，若遇阻碍自动阶梯升档。`,
          workflow: 'agent.code-quick-fix.v1',
          dependsOn: ['core-tiered'],
          inheritBaseFrom: 'core-tiered',
          allowedPaths: [...new Set([testDir, 'docs', ...corePaths.slice(0, 2)])],
          acceptance: ['新增单测与全量回归全部通过，文档与契约同步无漂移'],
        },
      ],
    };
  }

  if (template === 'separation') {
    const corePaths = workspace.defaultAllowedPaths.slice(0, 6);
    const testDir = findDir(['tests', 'test', 'e2e'], 'tests');
    return {
      title: `三权分立并发交付：${goal.slice(0, 44)}`,
      goal,
      repository: workspace.repoId,
      ...(workspace.baseCommit ? { baseCommit: workspace.baseCommit } : {}),
      concurrency: 3,
      mergeQueue: true,
      defaultRetries: 1,
      defaultEscalationWorkflows: ['agent.tiered-swarm.v1'],
      finalVerify: ['npm test'],
      nodes: [
        {
          id: 'delivery',
          title: '三权分立闭环（立法契约 -> 开发//红队隔离 -> 盲审+极简审计 -> 独立验收）',
          goal: `围绕总目标「${goal}」，采用三权分立交付流程：先冻结契约与验收边界，再由业务实现与红队测试隔离并行、经无证据不得否决的物理盲审与奥卡姆极简审计后完成独立验收。`,
          workflow: 'agent.separation-delivery.v1',
          allowedPaths: [...new Set([...corePaths, testDir])],
          acceptance: ['严格满足冻结契约与边界条件', '红队测试与全量回归通过', '经物理盲审与极简审计零 P0 放行'],
        },
      ],
    };
  }

  if (template === 'frontend') {
    const frontendDir = findDir(['frontend', 'web', 'client', 'app', 'apps', 'ui', 'src'], 'src');
    const testDir = findDir(['tests', 'test', 'e2e'], 'tests');
    const contractDir = findDir(['docs', 'contracts', 'shared'], 'docs');
    return {
      title: `前端分权与真机验收交付：${goal.slice(0, 44)}`,
      goal,
      repository: workspace.repoId,
      ...(workspace.baseCommit ? { baseCommit: workspace.baseCommit } : {}),
      concurrency: 3,
      mergeQueue: true,
      defaultRetries: 1,
      defaultEscalationWorkflows: ['agent.tiered-swarm.v1'],
      finalVerify: ['npm test'],
      nodes: [
        {
          id: 'contract',
          title: '立法阶段：前端交互状态矩阵与接口契约冻结',
          goal: `围绕总目标「${goal}」，扫描可复用组件与样式体系，输出冻结的前端状态矩阵（正常态/Loading/空态/接口报错/超长文案/权限不足/快速连点防抖）与数据接口契约。`,
          workflow: 'agent.code-quick-fix.v1',
          allowedPaths: [contractDir],
          acceptance: ['状态矩阵覆盖全部 7 类核心交互态且无歧义'],
        },
        {
          id: 'frontend-ui',
          title: '行政阶段：前端页面、组件与交互实现',
          goal: `严格按上游冻结的状态矩阵实现前端 UI、状态管理、错误兜底与交互细节，使用 agent.frontend-delivery.v1 经盲审与浏览器硬裁判验收。`,
          workflow: 'agent.frontend-delivery.v1',
          dependsOn: ['contract'],
          allowedPaths: [frontendDir, testDir],
          needsRuntimeSlot: true,
          acceptance: ['实现全部状态矩阵交互', 'aap_browser_use 实测零 console.error 与零未捕获异常', '多视口布局验收截图留证'],
        },
      ],
    };
  }

  if (template === 'backend') {
    const backendDir = findDir(['backend', 'server', 'api', 'src'], 'src');
    const testDir = findDir(['tests', 'test', 'e2e'], 'tests');
    const contractDir = findDir(['docs', 'contracts', 'shared'], 'docs');
    return {
      title: `后端分权与红队对抗交付：${goal.slice(0, 44)}`,
      goal,
      repository: workspace.repoId,
      ...(workspace.baseCommit ? { baseCommit: workspace.baseCommit } : {}),
      concurrency: 3,
      mergeQueue: true,
      defaultRetries: 1,
      defaultEscalationWorkflows: ['agent.tiered-swarm.v1'],
      finalVerify: ['npm test'],
      nodes: [
        {
          id: 'contract',
          title: '立法阶段：接口 Schema、DB 兼容与回滚契约冻结',
          goal: `围绕总目标「${goal}」，分析上下游调用方与表结构，冻结请求/响应 Schema、错误码、幂等语义、权限边界与灰度回滚方案。`,
          workflow: 'agent.code-quick-fix.v1',
          allowedPaths: [contractDir],
          acceptance: ['接口 Schema、错误码、边界约束与回滚方案完整冻结'],
        },
        {
          id: 'backend-service',
          title: '行政+红队阶段：后端服务实现与独立红队边界对抗',
          goal: `严格按上游冻结契约实现后端服务，通过 agent.backend-delivery.v1 由独立红队测试覆盖非法入参、并发幂等与越权场景并完成盲审验收。`,
          workflow: 'agent.backend-delivery.v1',
          dependsOn: ['contract'],
          allowedPaths: [backendDir, testDir],
          needsRuntimeSlot: true,
          acceptance: ['核心接口与持久层完整实现', '独立红队边界/并发/越权测试全绿', '盲审与上线风险审计零 P0'],
        },
      ],
    };
  }

  if (template === 'fullstack') {
    const backendDir = findDir(['backend', 'server', 'api', 'src'], 'server');
    const frontendDir = findDir(['frontend', 'web', 'client', 'public', 'ui'], 'web');
    const testDir = findDir(['tests', 'test', 'e2e'], 'tests');
    const contractDir = findDir(['contracts', 'shared', 'docs'], 'docs');
    return {
      title: `全栈冻结契约并发交付：${goal.slice(0, 46)}`,
      goal,
      repository: workspace.repoId,
      ...(workspace.baseCommit ? { baseCommit: workspace.baseCommit } : {}),
      concurrency: 3,
      mergeQueue: true,
      defaultRetries: 1,
      defaultEscalationWorkflows: ['agent.separation-delivery.v1', 'agent.tiered-swarm.v1'],
      finalVerify: ['npm test'],
      nodes: [
        {
          id: 'contract',
          title: '立法阶段：前后端冻结契约总线（API Schema + 状态矩阵）',
          goal: `围绕总目标「${goal}」，冻结机器可校验的接口契约（请求/响应字段、类型、空值语义、错误码）与前端 7 态交互矩阵，作为前后端与红队并发开发的唯一权威基线。`,
          workflow: 'agent.code-quick-fix.v1',
          allowedPaths: [contractDir],
          acceptance: ['前后端共享接口契约与前端交互状态矩阵已冻结落盘'],
        },
        {
          id: 'backend',
          title: '后端轨道：按冻结契约实现 API 与数据逻辑（零等待并行）',
          goal: `严格对齐上游冻结契约实现后端 API、参数校验、持久层与契约测试；禁止私自偏离已冻结字段与错误码。`,
          workflow: 'agent.backend-delivery.v1',
          dependsOn: ['contract'],
          allowedPaths: [backendDir, testDir],
          acceptance: ['后端接口与冻结契约 100% 对齐并通过红队/单元测试'],
        },
        {
          id: 'frontend',
          title: '前端轨道：基于冻结契约与 Mock 实现页面交互（不等后端并行）',
          goal: `严格对齐上游冻结契约生成类型定义与高保真 Mock（含慢网、空态与报错态），并行实现前端页面 UI 与交互状态管理，零控制台报错。`,
          workflow: 'agent.frontend-delivery.v1',
          dependsOn: ['contract'],
          allowedPaths: [frontendDir],
          needsRuntimeSlot: true,
          acceptance: ['前端页面完整覆盖状态矩阵且在 Mock 态下浏览器实测零报错'],
        },
        {
          id: 'redteam-e2e',
          title: '独立红队轨道：只看冻结契约编写全链路 E2E 验收用例',
          goal: `仅依据上游冻结契约与验收标准编写端到端全链路与对抗边界测试（严禁修改业务源码），覆盖主流程、异常态、连点防抖与字段一致性。`,
          workflow: 'agent.code-quick-fix.v1',
          dependsOn: ['contract'],
          allowedPaths: [testDir],
          acceptance: ['端到端红队验收测试脚本已独立提交'],
        },
        {
          id: 'e2e-accept',
          title: '全链路裁判：撤掉 Mock 起真实前后端服务跑 E2E 与浏览器实测',
          goal: `合流前后端与红队用例，在独占动态运行槽位启动真实后端与前端服务，使用 aap_browser_use 跑通全链路操作→真实请求→落库刷新核验并留存截图与零报错证据。`,
          workflow: 'agent.code-quick-fix.v1',
          dependsOn: ['backend', 'frontend', 'redteam-e2e'],
          allowedPaths: [backendDir, frontendDir, testDir],
          needsRuntimeSlot: true,
          acceptance: ['真实接口联调全链路通过', '浏览器实测零 console.error 与零 5xx'],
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
