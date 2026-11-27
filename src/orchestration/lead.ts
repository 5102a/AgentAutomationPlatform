import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, open, readFile, rmdir, stat, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import { canonicalJson, type Capability, type Claim, type JsonObject, type JsonValue } from '@aap/core';
import type { GoalSpec } from '@aap/sdk';
import { artifactName, fileSha256 } from '../artifacts.ts';
import { workflowInput } from '../contracts.ts';
import { acceptsLlmBriefInput, llmBriefWorkflow } from '../local/llm-workflow.ts';
import { acceptsJsonlInput, jsonlWorkflow } from '../local/workflow.ts';
import { ApprovalConflict, type ApprovalRecord, type PgApprovals } from '../postgres/approvals.ts';
import type { PgSharedContext, SharedContextRecord } from '../postgres/context.ts';
import { PgRerun } from '../postgres/rerun.ts';
import {
  GRAPH_LOCK,
  STEP_DEFER_PREFIX,
  stepDeferral,
  TaskConflict,
  type PgTasks,
  type Workflow,
} from '../postgres/tasks.ts';
import {
  CODE_REVIEW_DELIVERY_SCHEMA,
  CODE_REVIEW_WORKFLOW_ID,
  CODE_WORKTREE_DELIVERY_SCHEMA,
  CODE_WORKTREE_WORKFLOW_ID,
  CodeMergeConflictError,
  acceptsCodeReviewInput,
  acceptsCodeWorktreeInput,
  codeReviewWorkflow,
  codeWorktreeWorkflow,
  MAX_PROMPT_CHARS as MAX_CODE_PROMPT_CHARS,
  mergeVerifiedCommits,
  parseCodeReviewInput,
  parseCodeWorktreeInput,
  resolveCommit,
  runGit,
} from './code-workflow.ts';
import { assertSubtaskWorkflowKeys } from './workflow-registry.ts';
import {
  MAX_ROUTING_COST_MINOR,
  MAX_ROUTING_STEPS,
  routePlan,
  type RoutingBudget,
  type RoutingDecision,
} from './router.ts';

export const LEAD_ORCHESTRATE_WORKFLOW_ID = 'agent.lead-orchestrate.v1';
export const DEFAULT_MAX_DELEGATION_DEPTH = 2;
export const MAX_DELEGATION_DEPTH = 3;
export const MAX_ORCHESTRATED_SUBTASKS = 5;
export const MAX_SELF_HOSTING_FIX_ROUNDS = 2;
export const APPROVAL_PENDING_PREFIX = 'APPROVAL_PENDING:';
export const APPROVAL_REJECTED_PREFIX = 'APPROVAL_REJECTED:';

// 受控多工作流白名单（M3 / v12e）。这是编排层唯一承认的子工作流集合：
// 每一项都必须有对应的严格校验器与计划工厂，未登记的工作流在入参阶段即拒绝。
//
// 与 `BUILTIN_WORKFLOW_CAPABILITIES` 的 `subtaskEligible` 必须完全一致：下面
// 模块加载即断言，不一致直接启动失败，避免出现「能力位说能当子任务、白名单却不
// 认」这种半接线状态。
export const LEAD_SUBTASK_WORKFLOWS = [
  'local.jsonl-summary.v1',
  'local.llm-brief.v1',
  'agent.code-worktree.v1',
  'agent.code-review.v1',
] as const;
assertSubtaskWorkflowKeys(LEAD_SUBTASK_WORKFLOWS);
export type LeadSubtaskWorkflow = typeof LEAD_SUBTASK_WORKFLOWS[number];

// 路由选型的基准能力标签：编排层按「每次委派」而不是「子任务领域工作流」计成本。
const ROUTING_BASELINE_CAPABILITY = 'local.jsonl-summary.v1';

const subtaskKeySchema = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$',
});

const leadSubtaskSchema = Type.Object({
  key: subtaskKeySchema,
  title: Type.String({ minLength: 1, maxLength: 100, pattern: '\\S' }),
  workflow: Type.Union(LEAD_SUBTASK_WORKFLOWS.map(id => Type.Literal(id))),
  input: workflowInput,
  needs: Type.Optional(Type.Array(subtaskKeySchema, { minItems: 0, maxItems: MAX_ORCHESTRATED_SUBTASKS - 1 })),
  requiredDepth: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_DELEGATION_DEPTH })),
  deepIntent: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

const leadBudgetSchema = Type.Object({
  maxCostMinor: Type.Integer({ minimum: 1, maximum: MAX_ROUTING_COST_MINOR }),
  maxSteps: Type.Integer({ minimum: 1, maximum: MAX_ROUTING_STEPS }),
  maxDepth: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_DELEGATION_DEPTH })),
}, { additionalProperties: false });

// 受控自举交付核验选项。省略时 M1/M2 行为逐字节不变。
const leadSelfHostingSchema = Type.Object({
  // 开启后，每个代码子任务的提交都必须有 readyToMerge=true 且 P0=0 的独立评审。
  requireCleanReviews: Type.Optional(Type.Boolean()),
  // 定向返工轮次上限；仅作回执声明，返工本身仍由调用方按失败项重新派单。
  maxFixRounds: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_SELF_HOSTING_FIX_ROUNDS })),
  // 合流目标仓库（绝对路径）；只做声明与一致性核对，不在这里执行合流。
  mergeTargetRepo: Type.Optional(Type.String({ minLength: 1, maxLength: 1000, pattern: '\\S' })),
}, { additionalProperties: false });

export const leadOrchestrateInput = Type.Object({
  projectId: Type.String({ minLength: 1, maxLength: 120, pattern: '\\S' }),
  subtasks: Type.Array(leadSubtaskSchema, { minItems: 1, maxItems: MAX_ORCHESTRATED_SUBTASKS }),
  requireApproval: Type.Optional(Type.Boolean()),
  approvalTitle: Type.Optional(Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' })),
  approvalReason: Type.Optional(Type.String({ minLength: 1, maxLength: 1000, pattern: '\\S' })),
  maxDepth: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_DELEGATION_DEPTH })),
  budget: Type.Optional(leadBudgetSchema),
  selfHosting: Type.Optional(leadSelfHostingSchema),
}, { additionalProperties: false });

export type LeadOrchestrateInput = Static<typeof leadOrchestrateInput>;
export type LeadSubtaskSpec = Static<typeof leadSubtaskSchema>;

export interface NormalizedLeadSubtask {
  readonly key: string;
  readonly title: string;
  readonly workflow: LeadSubtaskWorkflow;
  readonly input: JsonObject;
  readonly needs: readonly string[];
  readonly requiredDepth?: number;
  readonly deepIntent?: boolean;
}

export interface NormalizedSelfHostingOptions {
  readonly requireCleanReviews: boolean;
  readonly maxFixRounds?: number;
  readonly mergeTargetRepo?: string;
}

export interface ParsedLeadOrchestrateInput {
  readonly projectId: string;
  readonly subtasks: readonly NormalizedLeadSubtask[];
  readonly ordered: readonly NormalizedLeadSubtask[];
  readonly requireApproval: boolean;
  readonly approvalTitle?: string;
  readonly approvalReason?: string;
  readonly maxDepth: number;
  readonly budget: RoutingBudget;
  readonly routing: RoutingDecision;
  readonly planDigest: string;
  // 仅在显式声明时出现；省略时整份输入与 M1/M2 完全等价。
  readonly selfHosting?: NormalizedSelfHostingOptions;
}

export interface LeadOrchestrateCapabilityOptions {
  readonly tasks: PgTasks;
  readonly contexts: PgSharedContext;
  readonly approvals: PgApprovals;
  readonly rerun?: PgRerun;
  readonly artifactDir: string;
}

export class LeadApprovalPendingError extends Error {
  readonly approvalId: string;

  constructor(approvalId: string, reason?: string) {
    const suffix = reason ? ` ${reason}` : '';
    super(`${APPROVAL_PENDING_PREFIX}${approvalId}${suffix}`);
    this.name = 'LeadApprovalPendingError';
    this.approvalId = approvalId;
  }
}

export class LeadApprovalRejectedError extends Error {
  readonly approvalId: string;
  readonly status: 'rejected' | 'cancelled';

  constructor(approvalId: string, status: 'rejected' | 'cancelled') {
    super(`${APPROVAL_REJECTED_PREFIX}${approvalId} 审批已处于终态 ${status}，停止委派。`);
    this.name = 'LeadApprovalRejectedError';
    this.approvalId = approvalId;
    this.status = status;
  }
}

const checksumSchema = Type.String({ pattern: '^[a-f0-9]{64}$' });

const decomposeOutputSchema = Type.Object({
  projectId: Type.String({ minLength: 1, maxLength: 120 }),
  planDigest: checksumSchema,
  planContextId: Type.String({ minLength: 1, maxLength: 200 }),
  planContextVersion: Type.Integer({ minimum: 1 }),
  routingDecisionDigest: checksumSchema,
  routingProfile: Type.Union([Type.Literal('economy'), Type.Literal('balanced'), Type.Literal('deep')]),
  routingContextId: Type.String({ minLength: 1, maxLength: 200 }),
  routingContextVersion: Type.Integer({ minimum: 1 }),
  currentDepth: Type.Integer({ minimum: 0 }),
  maxDepth: Type.Integer({ minimum: 1, maximum: MAX_DELEGATION_DEPTH }),
  requireApproval: Type.Boolean(),
  executionOrder: Type.Array(subtaskKeySchema, { minItems: 1, maxItems: MAX_ORCHESTRATED_SUBTASKS }),
  subtaskCount: Type.Integer({ minimum: 1, maximum: MAX_ORCHESTRATED_SUBTASKS }),
}, { additionalProperties: false });

const delegateOutputSchema = Type.Object({
  projectId: Type.String({ minLength: 1, maxLength: 120 }),
  planDigest: checksumSchema,
  approvalId: Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()]),
  childTaskIds: Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
    minItems: 1,
    maxItems: MAX_ORCHESTRATED_SUBTASKS,
  }),
  children: Type.Record(Type.String(), Type.String({ minLength: 1, maxLength: 200 })),
  delegatedCount: Type.Integer({ minimum: 1, maximum: MAX_ORCHESTRATED_SUBTASKS }),
}, { additionalProperties: false });

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function toGoalSpec(value: JsonObject | undefined): GoalSpec | undefined {
  if (!value) return undefined;
  const objective = value.objective;
  const acceptance = value.acceptance;
  const constraints = value.constraints;
  if (typeof objective !== 'string' || !objective.trim()) return undefined;
  if (!Array.isArray(acceptance) || acceptance.length === 0 || !acceptance.every(item => typeof item === 'string')) {
    return undefined;
  }
  if (constraints !== undefined && (!Array.isArray(constraints) || !constraints.every(item => typeof item === 'string'))) {
    return undefined;
  }
  return {
    objective,
    acceptance: [...acceptance],
    ...(constraints ? { constraints: [...constraints] } : {}),
  };
}

function extractAcceptance(goal: JsonObject | undefined): string[] {
  const parsed = toGoalSpec(goal);
  return parsed ? [...parsed.acceptance] : ['所有委派子任务已登记且跨任务依赖无环', '交付回执 JSON 与 SHA-256 校验通过'];
}

function topologicalOrder(subtasks: readonly NormalizedLeadSubtask[]): NormalizedLeadSubtask[] {
  const byKey = new Map<string, NormalizedLeadSubtask>();
  const indexOf = new Map<string, number>();
  for (const [index, subtask] of subtasks.entries()) {
    if (byKey.has(subtask.key)) {
      throw new Error(`子任务 key 重复：${subtask.key}`);
    }
    byKey.set(subtask.key, subtask);
    indexOf.set(subtask.key, index);
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const subtask of subtasks) {
    inDegree.set(subtask.key, 0);
    dependents.set(subtask.key, []);
  }

  for (const subtask of subtasks) {
    const seenNeeds = new Set<string>();
    for (const need of subtask.needs) {
      if (need === subtask.key) {
        throw new Error(`子任务 ${subtask.key} 不能依赖自身。`);
      }
      if (!byKey.has(need)) {
        throw new Error(`子任务 ${subtask.key} 依赖未定义的上游子任务 ${need}。`);
      }
      if (seenNeeds.has(need)) {
        throw new Error(`子任务 ${subtask.key} 重复声明依赖 ${need}。`);
      }
      seenNeeds.add(need);
      inDegree.set(subtask.key, (inDegree.get(subtask.key) ?? 0) + 1);
      dependents.get(need)?.push(subtask.key);
    }
  }

  const queue: string[] = subtasks
    .filter(item => (inDegree.get(item.key) ?? 0) === 0)
    .map(item => item.key);
  const ordered: NormalizedLeadSubtask[] = [];

  while (queue.length > 0) {
    queue.sort((left, right) => (indexOf.get(left) ?? 0) - (indexOf.get(right) ?? 0));
    const currentKey = queue.shift()!;
    const current = byKey.get(currentKey)!;
    ordered.push(current);
    for (const nextKey of dependents.get(currentKey) ?? []) {
      const nextDegree = (inDegree.get(nextKey) ?? 0) - 1;
      inDegree.set(nextKey, nextDegree);
      if (nextDegree === 0) {
        queue.push(nextKey);
      }
    }
  }

  if (ordered.length !== subtasks.length) {
    throw new Error('子任务依赖图存在环，拒绝拆解。');
  }
  return ordered;
}

/**
 * 按子任务所选工作流派发对应的严格校验器。
 *
 * 这里刻意复用各工作流自己的 `accepts*`：编排层不复制、不放宽任何领域规则，
 * 路径越界、TCB 触碰、非法 baseRef、非法模型与区间都由子工作流自己判死。
 */
export function acceptsLeadSubtaskInput(workflow: LeadSubtaskWorkflow, input: unknown): boolean {
  switch (workflow) {
    case 'local.jsonl-summary.v1':
      return acceptsJsonlInput(input);
    case 'local.llm-brief.v1':
      return acceptsLlmBriefInput(input);
    case 'agent.code-worktree.v1':
      return acceptsCodeWorktreeInput(input);
    case 'agent.code-review.v1':
      return acceptsCodeReviewInput(input);
    default:
      return false;
  }
}

function subtaskWorkflowOf(value: string): LeadSubtaskWorkflow {
  const found = LEAD_SUBTASK_WORKFLOWS.find(id => id === value);
  if (!found) throw new Error(`子任务工作流 ${value} 不在受控白名单内。`);
  return found;
}

// 合流目标仓库只接受绝对路径：相对路径的解析结果取决于 Worker 的工作目录，
// 会让同一份计划在另一台机器上指向别处。绝对路径同样是 fail-closed 的。
function normalizeMergeTargetRepo(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const text = raw.trim();
  if (text === '') throw new Error('selfHosting.mergeTargetRepo 不能为空。');
  if (!isAbsolute(text)) throw new Error('selfHosting.mergeTargetRepo 必须是绝对路径。');
  return text;
}

function parseSelfHosting(raw: Static<typeof leadSelfHostingSchema> | undefined): NormalizedSelfHostingOptions | undefined {
  if (raw === undefined) return undefined;
  const mergeTargetRepo = normalizeMergeTargetRepo(raw.mergeTargetRepo);
  const requireCleanReviews = raw.requireCleanReviews ?? false;
  const maxFixRounds = raw.maxFixRounds;
  if (maxFixRounds !== undefined
      && (!Number.isSafeInteger(maxFixRounds) || maxFixRounds < 1 || maxFixRounds > MAX_SELF_HOSTING_FIX_ROUNDS)) {
    throw new Error(`selfHosting.maxFixRounds 必须是 1 至 ${MAX_SELF_HOSTING_FIX_ROUNDS} 之间的整数。`);
  }
  return {
    requireCleanReviews,
    ...(maxFixRounds !== undefined ? { maxFixRounds } : {}),
    ...(mergeTargetRepo !== undefined ? { mergeTargetRepo } : {}),
  };
}

/**
 * 严格领域解析：与 HTTP 边界 `acceptsLeadOrchestrateInput` 共享同一套校验规则。
 * 校验项目标识、子任务上限、每个子任务按所选工作流的输入、最大深度及 DAG 无环。
 */
export function parseLeadOrchestrateInput(input: unknown): ParsedLeadOrchestrateInput {
  if (!Check(leadOrchestrateInput, input)) {
    throw new Error('树状编排输入不符合 Schema 约束。');
  }
  const projectId = input.projectId.trim();
  if (!projectId) {
    throw new Error('projectId 不能为空。');
  }
  const maxDepth = input.maxDepth ?? DEFAULT_MAX_DELEGATION_DEPTH;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > MAX_DELEGATION_DEPTH) {
    throw new Error(`maxDepth 必须是 1 至 ${MAX_DELEGATION_DEPTH} 之间的整数。`);
  }
  if (input.subtasks.length < 1 || input.subtasks.length > MAX_ORCHESTRATED_SUBTASKS) {
    throw new Error(`subtasks 数量必须在 1 至 ${MAX_ORCHESTRATED_SUBTASKS} 之间。`);
  }
  const selfHosting = parseSelfHosting(input.selfHosting);

  const normalized: NormalizedLeadSubtask[] = input.subtasks.map(subtask => {
    const title = subtask.title.trim();
    if (!title) {
      throw new Error(`子任务 ${subtask.key} 的标题不能为空。`);
    }
    const workflow = subtaskWorkflowOf(subtask.workflow);
    if (!acceptsLeadSubtaskInput(workflow, subtask.input)) {
      throw new Error(`子任务 ${subtask.key} 的输入不符合 ${workflow} 校验规则。`);
    }
    if (workflow === CODE_WORKTREE_WORKFLOW_ID) {
      // 跨项目越权：编码子任务必须与主任务同一项目，否则隔离工作树会拿另一份
      // 项目上下文去改本项目的代码。
      const parsed = parseCodeWorktreeInput(subtask.input);
      if (parsed.projectId !== projectId) {
        throw new Error(
          `子任务 ${subtask.key} 的 projectId（${parsed.projectId}）与主任务 projectId（${projectId}）不一致，拒绝跨项目编码。`,
        );
      }
    }
    if (workflow === CODE_REVIEW_WORKFLOW_ID) {
      const parsed = parseCodeReviewInput(subtask.input);
      if (parsed.projectId !== projectId) {
        throw new Error(
          `子任务 ${subtask.key} 的 projectId（${parsed.projectId}）与主任务 projectId（${projectId}）不一致，拒绝跨项目评审。`,
        );
      }
    }
    return {
      key: subtask.key,
      title,
      workflow,
      input: subtask.input,
      needs: subtask.needs ? [...subtask.needs] : [],
      ...(subtask.requiredDepth !== undefined ? { requiredDepth: subtask.requiredDepth } : {}),
      ...(subtask.deepIntent !== undefined ? { deepIntent: subtask.deepIntent } : {}),
    };
  });

  const ordered = topologicalOrder(normalized);
  const requireApproval = input.requireApproval ?? false;
  const approvalTitle = input.approvalTitle?.trim();
  const approvalReason = input.approvalReason?.trim();

  const budget: RoutingBudget = {
    maxCostMinor: input.budget?.maxCostMinor ?? Math.max(200, ordered.length * 100),
    maxSteps: input.budget?.maxSteps ?? Math.max(8, ordered.length * 2),
    maxDepth: input.budget?.maxDepth ?? maxDepth,
  };

  const digestSource: JsonObject = {
    projectId,
    maxDepth,
    requireApproval,
    ...(input.budget ? { budget: { ...budget } } : {}),
    ...(selfHosting ? { selfHosting: { ...selfHosting } } : {}),
    subtasks: ordered.map(item => ({
      key: item.key,
      title: item.title,
      workflow: item.workflow,
      input: item.input,
      needs: [...item.needs],
      ...(item.requiredDepth !== undefined ? { requiredDepth: item.requiredDepth } : {}),
      ...(item.deepIntent !== undefined ? { deepIntent: item.deepIntent } : {}),
    })),
  };
  const planDigest = createHash('sha256')
    .update(canonicalJson(digestSource), 'utf8')
    .digest('hex');

  const routing = routePlan({
    planKey: `${projectId}:${planDigest.slice(0, 16)}`,
    budget,
    // 委派时承载子任务负载的永远是「一个子任务 = 一条委派任务」，工作流只决定
    // 那条任务内部怎么走；路由器认的是委派这一层的成本档位，不认领域工作流。
    // 因此这里统一按最基础的能力选型，代码/评审子任务另有严格的领域校验与
    // 自举评审门禁，不靠路由档位兜底。
    subtasks: ordered.map(item => ({
      key: item.key,
      capabilities: [ROUTING_BASELINE_CAPABILITY],
      inputUnits: Math.min(1_000_000, Buffer.byteLength(canonicalJson(item.input), 'utf8')),
      ...(item.requiredDepth !== undefined ? { requiredDepth: item.requiredDepth } : {}),
      ...(item.deepIntent !== undefined ? { deepIntent: item.deepIntent } : {}),
    })),
  });

  return {
    projectId,
    subtasks: normalized,
    ordered,
    requireApproval,
    ...(approvalTitle !== undefined ? { approvalTitle } : {}),
    ...(approvalReason !== undefined ? { approvalReason } : {}),
    maxDepth,
    budget,
    routing,
    planDigest,
    ...(selfHosting ? { selfHosting } : {}),
  };
}

/**
 * 供 HTTP 创建与重规划边界复用的纯校验函数。
 *
 * 第二参数是该实例**真正能派发**的子工作流集合。派单边界必须知道运行时能力，
 * 因为编排主任务从不校验子任务是否有人认领：子任务落库后直接进入 queued，等
 * 对应工作流的 Worker 能力来领取。若声明的子工作流在当前进程里没有挂载（例如
 * `local.llm-brief.*` 只在 `AAP_LLM_BRIEF_ENABLED=1` 时才由 Worker 挂载），那条
 * 子任务会永久 queued，主任务最后以 `delivery_missing` 失败——而调用方在派单时
 * 只看到「已受理」，要到很久之后才发现整棵树没跑起来。因此把能力门禁提前到入参
 * 阶段：只要有一个子任务的 workflow 不在允许集合内，直接拒绝派单。
 */
export function acceptsLeadOrchestrateInput(
  input: unknown,
  allowedSubtasks: readonly string[] = LEAD_SUBTASK_WORKFLOWS,
): boolean {
  if (!Check(leadOrchestrateInput, input)) return false;
  // 形状校验通过后才有 `subtasks[].workflow` 可读；顶层 Schema 仍是白名单的
  // 字面量联合，这里只额外收窄「本实例已开启」这一层。
  if (input.subtasks.some(item => !allowedSubtasks.includes(item.workflow))) return false;
  try {
    parseLeadOrchestrateInput(input);
    return true;
  } catch {
    return false;
  }
}

export function leadOrchestrateWorkflow(): Workflow {
  return {
    key: LEAD_ORCHESTRATE_WORKFLOW_ID,
    steps: [
      { key: 'decompose', capability: 'agent.lead-orchestrate.decompose', needs: [] },
      { key: 'delegate', capability: 'agent.lead-orchestrate.delegate', needs: ['decompose'] },
      { key: 'verify', capability: 'agent.lead-orchestrate.verify', needs: ['decompose', 'delegate'] },
    ],
    deliveryStep: 'verify',
  };
}

// 重跑工厂自注册（M7 Wave 1A）：存储层不 import 编排层，方向是编排 → 存储。
PgRerun.registerRerunWorkflow(LEAD_ORCHESTRATE_WORKFLOW_ID, leadOrchestrateWorkflow);

function requiresChildDelivery(workflow: string, hasCode: boolean): boolean {
  return workflow !== CODE_WORKTREE_WORKFLOW_ID && (!hasCode || workflow !== CODE_REVIEW_WORKFLOW_ID);
}

/* 自举的代码交付步骤等待边。普通子任务的验收状态由终验延期处理。 */
export function leadVerifyGateTargets(
  childTaskIds: readonly string[],
  childWorkflows: readonly string[],
): string[] {
  return childTaskIds.filter((_, index) => childWorkflows[index] === CODE_WORKTREE_WORKFLOW_ID);
}

/**
 * 解除主任务终验对代码子任务的等待边。
 *
 * 子任务验收失败时永远停在 `failed`，等待边会让主任务永远不可领取——这既不
 * 可见也不可诊断。因此终验的「阻断」由显式的自举评审门禁负责（它会把原因写进
 * `self_hosting_review_gate` 并让主任务失败），等待边只负责「等交付真正跑完」这
 * 一件事，在汇总前解除。
 *
 * 与 `PgTasks.replan` 共用 `GRAPH_LOCK`：删边与重规划是同一种图编辑，跨事务
 * 无序执行会让终验绑到已被取代的旧版本步骤上。
 */
export async function releaseLeadVerifyGate(tasks: PgTasks, taskId: string, version: number): Promise<void> {
  const span = leadOrchestrateWorkflow().steps.length;
  await tasks.transaction(async db => {
    await db.query(`SELECT pg_advisory_xact_lock(${GRAPH_LOCK})`);
    const { rows } = await db.query<{ id: string }>(`
      SELECT id FROM steps WHERE task_id=$1 AND version=$2 ORDER BY position
    `, [taskId, version]);
    const verifyStep = rows[span - 1];
    if (!verifyStep) return;
    // 解除终验上的全部「跨任务等待边」，绝不碰计划内的 decompose / delegate 依赖。
    const removed = await db.query(`
      DELETE FROM dependencies d
      USING steps u
      WHERE d.step_id=$1 AND u.id=d.upstream_id AND u.task_id <> $2
      RETURNING d.upstream_id
    `, [verifyStep.id, taskId]);
    if ((removed.rowCount ?? 0) > 0) {
      await tasks.recordEvent(db, taskId, version, 'lead_verify_gate_released', {
        stepId: verifyStep.id, upstreamIds: removed.rows.map(row => (row as { upstream_id: string }).upstream_id),
      });
    }
  });
}

/**
 * 把主任务终验绑定到代码子任务上：`verify` 只有在这些子任务 `delivered` 且版本
 * 校验通过后才可被领取，验证时汇总到的必然是已验收的真实提交，而不是执行中途
 * 尚不存在的交付。
 *
 * 步骤级 `dependencies` 只存在于 PostgreSQL 侧，`packages/core` 的计划器只认
 * `needs`，因此这里用可选依赖写入，不改变核心计划。
 *
 * 统一按「子任务 key」绑：返工后终验要等的是**新一轮子任务**，而拆解计划里的
 * key 不变，靠 key 才能稳定找回当前应当等待的那一个，不会绑回已失败的旧任务。
 *
 * 重新绑定是幂等的：先解掉本终验步骤之前绑定的全部等待边再按当前子任务重绑。
 * 因此代码子任务执行失败后，操作员按既有重跑流程重跑该子任务、再重规划主任务，
 * 就能让终验重新等到一份真实交付，而不会被旧的失败边永久卡住。
 *
 * 没有可等待的上游时（例如有待返工子任务，返工后再重绑）允许清空边而不报错：
 * 空的等待边集合意味着「终验可以立即领取」，由终验自己读取交付与评审状态判定，
 * 绝不用一条指不到真实步骤的边把主任务锁死。
 */
export async function bindLeadVerifyGate(
  tasks: PgTasks,
  taskId: string,
  version: number,
  children: Readonly<Record<string, string | null | undefined>>,
  gates: readonly { readonly key: string; readonly workflow: string; readonly taskId: string }[],
  options: { readonly releaseIfEmpty?: boolean } = {},
): Promise<void> {
  const gated = gates.filter(gate => gate.workflow === CODE_WORKTREE_WORKFLOW_ID);
  if (gated.length === 0 && options.releaseIfEmpty !== true) return;
  const span = leadOrchestrateWorkflow().steps.length;
  await tasks.transaction(async db => {
    await db.query(`SELECT pg_advisory_xact_lock(${GRAPH_LOCK})`);
    const { rows } = await db.query<{ id: string }>(`
      SELECT id FROM steps WHERE task_id=$1 AND version=$2 ORDER BY position
    `, [taskId, version]);
    const verifyStep = rows[span - 1];
    if (!verifyStep) throw new Error('找不到主任务的终验步骤，无法建立受控自举等待边。');
    // 上游必须解析到真实步骤：子任务声明了代码工作流却没产生对应提案时，
    // 说明终验没有可信上游，直接失败而不是静默跳过等待。
    const upstreamStepIds: string[] = [];
    for (const gate of gated) {
      const fromChildren = children[gate.key];
      const childTaskId = typeof fromChildren === 'string' && fromChildren !== '' ? fromChildren : gate.taskId;
      const { rows: [upstream] } = await db.query<{ id: string }>(`
        SELECT s.id FROM steps s JOIN plans p ON p.task_id=s.task_id AND p.version=s.version
        WHERE s.task_id=$1 AND s.version=(SELECT version FROM tasks WHERE id=$1)
          AND s.key=p.delivery_step LIMIT 1
      `, [childTaskId]);
      if (!upstream) throw new Error(`代码子任务 ${childTaskId} 没有可等待的终验步骤，拒绝建立自举等待边。`);
      upstreamStepIds.push(upstream.id);
    }
    // 只清掉「跨任务等待边」（本终验步骤的上游全部属于同一计划内的步骤），
    // 绝不碰计划内的 decompose / delegate 依赖。
    await db.query(`
      DELETE FROM dependencies d
      USING steps u
      WHERE d.step_id=$1 AND u.id=d.upstream_id AND u.task_id <> $2
    `, [verifyStep.id, taskId]);
    if (upstreamStepIds.length === 0) return;
    await db.query(`
      INSERT INTO dependencies(step_id, upstream_id)
      SELECT $1, value FROM unnest($2::uuid[]) AS value
      ON CONFLICT (step_id, upstream_id) DO NOTHING
    `, [verifyStep.id, upstreamStepIds]);
    await tasks.recordEvent(db, taskId, version, 'lead_verify_gate_bound', {
      stepId: verifyStep.id, upstreamIds: [...upstreamStepIds],
    });
  });
}

async function readDelegationDepth(tasks: PgTasks, taskId: string): Promise<number> {
  const { rows: [row] } = await tasks.pool.query<{ depth: number }>(`
    WITH RECURSIVE ancestors(task_id, depth) AS (
      SELECT parent_task_id, 1 FROM task_delegations WHERE child_task_id = $1
      UNION ALL
      SELECT d.parent_task_id, a.depth + 1
      FROM ancestors a
      JOIN task_delegations d ON d.child_task_id = a.task_id
      WHERE a.depth < 10
    )
    SELECT COALESCE(MAX(depth), 0)::int AS depth FROM ancestors
  `, [taskId]);
  return Number(row?.depth ?? 0);
}

function findMatchingApproval(
  records: readonly ApprovalRecord[],
  planDigest: string,
  status?: ApprovalRecord['status'],
): ApprovalRecord | undefined {
  return records.find(record =>
    record.kind === 'direction'
    && record.payload.planDigest === planDigest
    && (status === undefined || record.status === status),
  );
}

// 原子落盘：写临时文件并 fsync 后 hard link 到目标路径；同内容幂等复用，异内容拒绝覆盖。
async function materialize(path: string, content: string, signal: AbortSignal): Promise<void> {
  const existing = await readFile(path, 'utf8').catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  });
  if (existing !== null) {
    if (existing !== content) {
      throw new Error('同名产物已存在且内容不同，拒绝覆盖已确认的交付物。');
    }
    return;
  }
  const dir = dirname(path);
  const stagedDir = await mkdtemp(join(dir, '.lead-orch-'));
  const staged = join(stagedDir, 'receipt.json');
  try {
    const file = await open(staged, 'w');
    try {
      await file.writeFile(content, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    signal.throwIfAborted();
    await link(staged, path).catch((error: unknown) => {
      if (errorCode(error) !== 'EEXIST') throw error;
    });
  } finally {
    await unlink(staged).catch((error: unknown) => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    await rmdir(stagedDir);
  }
  if (await readFile(path, 'utf8') !== content) {
    throw new Error('同名产物已存在且内容不同，拒绝覆盖已确认的交付物。');
  }
}

/**
 * 人工批准审批门禁后，校验该审批已获批准并将主任务安全推进至可重入续跑的新计划版本。
 * 未批准或审批绑定的计划与当前任务不一致时，拒绝放行并抛出 ApprovalConflict / TaskConflict。
 */
export async function advanceLeadApprovalStep(
  tasks: PgTasks,
  approvals: PgApprovals,
  taskId: string,
): Promise<{ version: number; approvalId: string }> {
  const detail = await tasks.snapshot(taskId);
  if (detail.task.workflow !== LEAD_ORCHESTRATE_WORKFLOW_ID) {
    throw new TaskConflict(`任务 ${taskId} 不是 ${LEAD_ORCHESTRATE_WORKFLOW_ID} 编排任务。`);
  }
  const parsed = parseLeadOrchestrateInput(detail.task.input);
  if (!parsed.requireApproval) {
    throw new TaskConflict(`任务 ${taskId} 未启用人工审批门禁，无需审批续跑。`);
  }
  const taskApprovals = await approvals.listByTask(taskId);
  const matching = findMatchingApproval(taskApprovals, parsed.planDigest, 'approved')
    ?? findMatchingApproval(taskApprovals, parsed.planDigest);
  if (!matching) {
    throw new ApprovalConflict(`任务 ${taskId} 尚未创建与当前编排计划匹配的审批请求。`);
  }
  const approved = await approvals.assertApproved(matching.id, taskId);
  const version = await tasks.replan(
    taskId,
    detail.task.version,
    leadOrchestrateWorkflow(),
    previous => previous,
  );
  return { version, approvalId: approved.id };
}

/**
 * 子任务工作流 → 计划工厂。委派时按子任务自己的 `workflow` 取计划，
 * 绝不把不同工作流的步骤混进同一条计划。
 */
export function leadSubtaskWorkflowPlan(workflow: LeadSubtaskWorkflow): Workflow {
  switch (workflow) {
    case 'local.jsonl-summary.v1':
      return jsonlWorkflow();
    case 'local.llm-brief.v1':
      return llmBriefWorkflow();
    case 'agent.code-worktree.v1':
      return codeWorktreeWorkflow();
    case 'agent.code-review.v1':
      return codeReviewWorkflow();
    default:
      throw new Error(`子任务工作流 ${String(workflow)} 没有可用的计划工厂。`);
  }
}

// ---------------------------------------------------------------------------
// 受控自举交付核验（M3 / v12e）
// ---------------------------------------------------------------------------

export interface SelfHostingCommit {
  /** 编排计划里该路编码子任务的 key（由调用方按子任务 ID 回填）。 */
  readonly key: string;
  /** 产生这份交付的子任务 ID（与汇总记录的 scopeId 相同）。 */
  readonly taskId: string;
  /** 子任务在拆解计划里的拓扑序号；合流顺序即按它排列。 */
  readonly order: number;
  readonly commitSha: string;
  readonly branch: string;
  readonly baseSha: string;
  readonly changedFiles: readonly string[];
  readonly readyToMerge: boolean;
  readonly p0Count: number;
  /** 通过身份核验的评审任务 ID（`code_review_delivery` 的 authorTaskId）。 */
  readonly reviewTaskId: string | null;
  /** 该提交最新评审里的 P0 阻断项，供定向返工按同一份证据修复。 */
  readonly p0Findings: readonly { readonly file: string; readonly reason: string }[];
}

interface SelfHostingBlocker {
  readonly key: string;
  readonly taskId: string;
  readonly code: string;
  readonly detail: string;
}

export interface SelfHostingCommits {
  /** 按子任务拓扑序排列的已通过评审提交；可直接传给 `mergeVerifiedCommits`。 */
  readonly commitShas: readonly string[];
  readonly allReviewsReady: boolean;
  readonly blockers: readonly SelfHostingBlocker[];
  readonly commits: readonly SelfHostingCommit[];
}

function textField(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text === '' ? null : text;
}

function booleanField(payload: Record<string, unknown>, key: string): boolean | null {
  const value = payload[key];
  return typeof value === 'boolean' ? value : null;
}

function integerField(payload: Record<string, unknown>, key: string): number | null {
  const value = payload[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function changedFilesOf(payload: Record<string, unknown>): string[] | null {
  const value = payload.changedFiles;
  if (!Array.isArray(value)) return null;
  const files: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') return null;
    files.push(item);
  }
  return files;
}

/**
 * 评审证据的身份核验（P1-6）。
 *
 * 共享上下文是**开放式写入**的：任何调用方都能 `POST /api/v1/contexts` 伪造一条
 * `code_review_delivery`。因此只有「由数据库中真实存在、工作流为
 * `agent.code-review.v1`、且不是被评审编码子任务本身的独立任务写入」的记录才被
 * 采信；编码子任务给自己的提交写「通过」，或任何非评审工作流任务写出的记录，
 * 一律拒绝，并作为阻断项显式暴露。
 *
 * 只做读取：任务存在性、工作流、项目归属与 `targetCommitSha` 全部按数据库事实核对。
 */
async function verifyReviewerIdentity(
  tasks: PgTasks,
  record: SharedContextRecord,
  expected: { readonly projectId: string; readonly commitSha: string; readonly codeTaskId: string },
): Promise<{ ok: true; reviewerTaskId: string } | { ok: false; code: string; detail: string }> {
  const reviewerTaskId = record.authorTaskId === null ? null : record.authorTaskId.trim();
  if (!reviewerTaskId) {
    return {
      ok: false, code: 'review_forged',
      detail: `评审记录 ${record.id} 没有 authorTaskId，无法证明它来自独立评审任务。`,
    };
  }
  if (reviewerTaskId === expected.codeTaskId) {
    return {
      ok: false, code: 'review_forged',
      detail: `评审记录 ${record.id} 由被评审的编码子任务 ${reviewerTaskId} 自己写入，拒绝采信自证清白。`,
    };
  }
  if (record.scopeId !== reviewerTaskId) {
    return {
      ok: false, code: 'review_forged',
      detail: `评审记录 ${record.id} 的作用域 ${record.scopeId} 与 authorTaskId ${reviewerTaskId} 不一致。`,
    };
  }
  if (record.projectId !== expected.projectId) {
    return {
      ok: false, code: 'review_forged',
      detail: `评审记录 ${record.id} 的项目 ${record.projectId} 与主任务项目 ${expected.projectId} 不一致。`,
    };
  }
  const snapshot = await tasks.snapshot(reviewerTaskId).catch(() => null);
  if (!snapshot) {
    return {
      ok: false, code: 'review_forged',
      detail: `评审记录 ${record.id} 声明的评审任务 ${reviewerTaskId} 在数据库中不存在。`,
    };
  }
  if (snapshot.task.workflow !== CODE_REVIEW_WORKFLOW_ID) {
    return {
      ok: false, code: 'review_forged',
      detail: `评审记录 ${record.id} 声明的任务 ${reviewerTaskId} 工作流是 ${snapshot.task.workflow}，`
        + `不是 ${CODE_REVIEW_WORKFLOW_ID}。`,
    };
  }
  if (snapshot.task.status !== 'review' && snapshot.task.status !== 'delivered') {
    return {
      ok: false, code: 'review_forged',
      detail: `评审任务 ${reviewerTaskId} 处于 ${snapshot.task.status}，尚未通过验收，评审证据无效。`,
    };
  }
  // 评审任务输入里冻结的 targetCommitSha 必须与共享上下文声称的评审目标一致，
  // 否则就是「用 A 提交的合法评审去证明 B 提交」的移花接木。
  const target = typeof snapshot.task.input === 'object' && snapshot.task.input !== null
    ? (snapshot.task.input as Record<string, unknown>).targetCommitSha
    : undefined;
  if (typeof target !== 'string' || target.trim() !== expected.commitSha) {
    return {
      ok: false, code: 'review_forged',
      detail: `评审任务 ${reviewerTaskId} 冻结的目标提交与 ${expected.commitSha} 不一致。`,
    };
  }
  return { ok: true, reviewerTaskId };
}

function p0FindingsOf(payload: Record<string, unknown>): { file: string; reason: string }[] {
  const findings = payload.findings;
  if (!findings || typeof findings !== 'object' || Array.isArray(findings)) return [];
  const p0 = (findings as Record<string, unknown>).p0;
  if (!Array.isArray(p0)) return [];
  const out: { file: string; reason: string }[] = [];
  for (const item of p0) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const file = textField(item as Record<string, unknown>, 'file');
    const reason = textField(item as Record<string, unknown>, 'reason');
    if (file && reason) out.push({ file, reason });
  }
  return out;
}

/**
 * 汇总代码子任务的编码与评审交付，按子任务拓扑序给出确定性结果。
 *
 * 纯读取：只读共享上下文快照与任务表，不写任何状态、不改任务版本。缺交付、缺评审、
 * 评审未放行、有 P0 或评审身份无法核验都进 `blockers`，`allReviewsReady` 因此只会
 * 被证明为 true。
 *
 * @param tasks 任务仓储：用于核验评审任务真实存在且确为 `agent.code-review.v1`
 * @param contexts 共享上下文仓储
 * @param taskId 主任务（根任务）ID
 * @param projectId 主任务所属项目；子任务交付必须同项目
 * @param options.scopeIds 只统计这些子任务（按给定顺序即拓扑序输出）；省略时
 *   统计本任务可见的全部同项目交付并按记录版本排序
 */
export async function collectSelfHostingCommits(
  tasks: PgTasks,
  contexts: PgSharedContext,
  taskId: string,
  projectId: string,
  options: { readonly scopeIds?: readonly string[] } = {},
): Promise<SelfHostingCommits> {
  const records = await contexts.readAuthorizedContexts(
    { taskId, projectId },
    { scope: 'task', key: 'code_worktree_delivery', latestOnly: true, limit: 200 },
  );
  const reviews = await contexts.readAuthorizedContexts(
    { taskId, projectId },
    { scope: 'task', key: 'code_review_delivery', latestOnly: true, limit: 200 },
  );
  const scopeIds = options.scopeIds ? new Set(options.scopeIds) : null;
  const orderOf = new Map<string, number>();
  options.scopeIds?.forEach((id, index) => { if (!orderOf.has(id)) orderOf.set(id, index); });

  // 先把候选评审按 targetCommitSha 归组：同一提交可能有多条候选（其中不乏伪造
  // 或旧结论），逐条做身份核验，只保留核验通过且版本最新的那一条。
  const reviewByTarget = new Map<string, {
    record: SharedContextRecord;
    reviewerTaskId: string;
    readyToMerge: boolean;
    p0Count: number;
    p0Findings: { file: string; reason: string }[];
  }>();
  for (const record of reviews) {
    if (record.projectId !== projectId) continue;
    const target = textField(record.payload, 'targetCommitSha');
    const readyToMerge = booleanField(record.payload, 'readyToMerge');
    const p0Count = integerField(record.payload, 'p0Count');
    if (!target || readyToMerge === null || p0Count === null) continue;
    if (textField(record.payload, 'schema') !== CODE_REVIEW_DELIVERY_SCHEMA) continue;
    const previous = reviewByTarget.get(target);
    if (previous && previous.record.version > record.version) continue;
    reviewByTarget.set(target, {
      record, reviewerTaskId: '', readyToMerge, p0Count, p0Findings: p0FindingsOf(record.payload),
    });
  }

  const ordered = [...records]
    .filter(record => record.projectId === projectId)
    .filter(record => !scopeIds || scopeIds.has(record.scopeId))
    .sort((left, right) => {
      const leftOrder = orderOf.get(left.scopeId);
      const rightOrder = orderOf.get(right.scopeId);
      if (leftOrder !== undefined && rightOrder !== undefined) return leftOrder - rightOrder;
      return (left.version - right.version) || left.id.localeCompare(right.id);
    });

  const commits: SelfHostingCommit[] = [];
  const blockers: SelfHostingBlocker[] = [];
  for (const [position, record] of ordered.entries()) {
    const payload = record.payload;
    const taskName = textField(payload, 'taskId') ?? record.authorTaskId ?? record.scopeId;
    const order = orderOf.get(record.scopeId) ?? position;
    if (textField(payload, 'schema') !== CODE_WORKTREE_DELIVERY_SCHEMA) {
      blockers.push({
        key: record.scopeId, taskId: taskName, code: 'delivery_schema_invalid',
        detail: `编码交付记录 ${record.id} 的 schema 不是 ${CODE_WORKTREE_DELIVERY_SCHEMA}。`,
      });
      continue;
    }
    const commitSha = textField(payload, 'commitSha');
    const branch = textField(payload, 'branch');
    const baseSha = textField(payload, 'baseSha');
    const changedFiles = changedFilesOf(payload);
    if (!commitSha || !branch || !baseSha || !changedFiles) {
      blockers.push({
        key: record.scopeId, taskId: taskName, code: 'delivery_incomplete',
        detail: `编码交付记录 ${record.id} 缺少 commitSha / branch / baseSha / changedFiles。`,
      });
      continue;
    }
    const review = reviewByTarget.get(commitSha);
    let reviewTaskId: string | null = null;
    if (review) {
      // 评审身份核验：只有数据库里真实存在、工作流确为评审、且不是编码子任务
      // 自己能给出的记录才被采信（P1-6）。
      const identity = await verifyReviewerIdentity(tasks, review.record, {
        projectId, commitSha, codeTaskId: record.scopeId,
      });
      if (!identity.ok) {
        blockers.push({ key: record.scopeId, taskId: taskName, code: identity.code, detail: identity.detail });
      } else {
        reviewTaskId = identity.reviewerTaskId;
      }
    }
    commits.push({
      key: record.scopeId,
      taskId: taskName,
      order,
      commitSha,
      branch,
      baseSha,
      changedFiles,
      readyToMerge: reviewTaskId !== null && review ? review.readyToMerge : false,
      p0Count: review && reviewTaskId !== null ? review.p0Count : 0,
      reviewTaskId,
      p0Findings: review && reviewTaskId !== null ? review.p0Findings : [],
    });
  }

  for (const commit of commits) {
    if (commit.reviewTaskId === null) {
      blockers.push({
        key: commit.key, taskId: commit.taskId, code: 'review_missing',
        detail: `提交 ${commit.commitSha} 没有任何 code_review_delivery 评审交付。`,
      });
      continue;
    }
    if (!commit.readyToMerge) {
      blockers.push({
        key: commit.key, taskId: commit.taskId, code: 'review_not_ready',
        detail: `提交 ${commit.commitSha} 的评审未放行合流（readyToMerge=false）。`,
      });
    }
    if (commit.p0Count > 0) {
      blockers.push({
        key: commit.key, taskId: commit.taskId, code: 'review_p0',
        detail: `提交 ${commit.commitSha} 的评审存在 ${commit.p0Count} 个 P0 阻断项。`,
      });
    }
  }

  const allReviewsReady = commits.length > 0
    && blockers.length === 0
    && commits.every(commit => commit.readyToMerge && commit.p0Count === 0 && commit.reviewTaskId !== null);

  return {
    commitShas: commits.filter(commit => commit.readyToMerge && commit.p0Count === 0).map(commit => commit.commitSha),
    allReviewsReady,
    blockers,
    commits,
  };
}

/**
 * 幂等写自举证据到共享上下文：最新一条记录与待写内容规范化后完全一致时复用，
 * 避免同步骤重试把版本号刷上去。与 `handoff_summary` 的写法保持一致。
 */
async function writeSelfHostingContext(
  contexts: PgSharedContext,
  taskId: string,
  projectId: string,
  key: string,
  payload: JsonObject,
): Promise<{ id: string; version: number }> {
  const existing = await contexts.readAuthorizedContexts(
    { taskId, projectId },
    { scope: 'task', scopeId: taskId, key, latestOnly: true },
  );
  const latest = existing[0];
  if (latest && canonicalJson(latest.payload as JsonValue) === canonicalJson(payload)) {
    return { id: latest.id, version: latest.version };
  }
  const record = await contexts.writeContext({
    scope: 'task',
    scopeId: taskId,
    projectId,
    key,
    authorTaskId: taskId,
    visibility: 'project_shared',
    payload,
  });
  return { id: record.id, version: record.version };
}

/**
 * 合流冲突后读取仍留在工作树里的冲突文件清单（只读，绝不修改任何文件）。
 *
 * 合流实现会在抛出 `CodeMergeConflictError` 之前把工作树回滚到 `expectedBaseSha`
 * 并清空冲突态，因此多数情况下这里拿到的是空数组；读到什么都如实写入证据，绝不
 * 为了「有内容」而伪造或重建冲突。
 */
async function conflictFilesIn(repoRoot: string): Promise<string[]> {
  const output = await runGit(repoRoot, ['diff', '--name-only', '--no-renames', '-z', '--diff-filter=U'])
    .catch(() => '');
  return output.split('\0').map(entry => entry.trim()).filter(entry => entry !== '');
}

interface DirectedReworkInput {
  readonly tasks: PgTasks;
  readonly contexts: PgSharedContext;
  readonly approvals: PgApprovals;
  readonly rerun: PgRerun | undefined;
  readonly artifactDir: string;
  readonly claim: Claim;
  readonly parsed: ParsedLeadOrchestrateInput;
  readonly delegated: {
    readonly children: Readonly<Record<string, string | null | undefined>>;
    readonly childTaskIds: readonly string[];
  };
  readonly maxFixRounds: number;
  readonly reworkable: readonly SelfHostingCommit[];
  readonly codeSubtasks: readonly NormalizedLeadSubtask[];
  readonly codeChildIds: readonly string[];
}

/**
 * 拼装定向返工的 prompt：原任务 + 本轮轮次 + 上一轮提交与评审 P0 摘要。
 *
 * 不引入任何 JSON 字段：`agent.code-worktree.v1` 的输入 Schema 是封闭的，任何
 * 额外字段都会在编排边界被拒。P0 摘要整体裁到 prompt 上限之内，绝不因超长把
 * 返工派单本身弄失败。
 */
function buildReworkPrompt(original: string, round: number, commit: SelfHostingCommit): string {
  const findings = commit.p0Findings.length > 0
    ? commit.p0Findings.map(finding => `- ${finding.file}: ${finding.reason}`).join('\n')
    : `评审未放行合流（readyToMerge=false，P0=${commit.p0Count}）。`;
  const intent = `\n\n## 第 ${round} 轮定向返工\n`
    + `上一轮提交 ${commit.commitSha} 的独立评审存在以下阻断问题，请只修复这些问题，不要引入无关改动：\n${findings}`;
  const limit = MAX_CODE_PROMPT_CHARS - intent.length;
  const base = original.length <= limit ? original : original.slice(0, Math.max(0, limit));
  return `${base}${intent}`;
}

type ReworkRounds = Record<string, number>;

const CODE_REVIEW_KEY_PREFIX = 'review';

interface DispatchReviewerInput {
  readonly tasks: PgTasks;
  readonly contexts: PgSharedContext;
  readonly claim: Claim;
  readonly parsed: ParsedLeadOrchestrateInput;
  readonly delegated: { readonly children: Readonly<Record<string, unknown>> };
  readonly targets: readonly SelfHostingCommit[];
}

/**
 * 为「已交付但还没有合法评审」的提交补派独立评审子任务。
 *
 * 复审只读、幂等键带提交 SHA，同一提交不会被重复派两次；评审任务输入里的
 * `targetCommitSha` / `baseSha` 直接取自编码交付本身，评审证据因此可以被
 * `verifyReviewerIdentity` 回验到同一条提交上（P1-6）。已经派过（同幂等键）
 * 的一律跳过，只返回本次新派出的子任务。
 */
async function dispatchReviewerSubtask(
  input: DispatchReviewerInput,
): Promise<{ key: string; taskId: string }[]> {
  const { tasks, claim, parsed, targets } = input;
  const codeSubtasks = parsed.ordered.filter(item => item.workflow === CODE_WORKTREE_WORKFLOW_ID);
  const goal = toGoalSpec(claim.goal);
  const dispatched: { key: string; taskId: string }[] = [];
  for (const commit of targets) {
    const subtask = codeSubtasks.find(item => item.key === commit.key);
    if (!subtask) continue;
    const allowedPaths = (subtask.input as Record<string, unknown>).allowedPaths;
    const paths = Array.isArray(allowedPaths)
      ? allowedPaths.filter((path): path is string => typeof path === 'string')
      : [];
    const reviewInput: JsonObject = {
      projectId: parsed.projectId,
      targetCommitSha: commit.commitSha,
      baseSha: commit.baseSha,
      allowedPaths: paths.length > 0 ? paths : [...commit.changedFiles],
      checklist: ['独立复核该提交是否存在正确性、安全或数据破坏类 P0', '确认改动范围与编码子任务声明一致'],
    };
    const key = `${CODE_REVIEW_KEY_PREFIX}:${commit.key}:${commit.commitSha.slice(0, 12)}`;
    const child = await tasks.delegate(
      claim,
      {
        key: `lead:${claim.taskId}:v${claim.version}:${key}`,
        title: `交叉评审 ${commit.key}@${commit.commitSha.slice(0, 12)}`,
        input: reviewInput,
        ...(goal ? { goal } : {}),
      },
      leadSubtaskWorkflowPlan(CODE_REVIEW_WORKFLOW_ID),
    );
    if (child.created) dispatched.push({ key, taskId: child.id });
  }
  return dispatched;
}

/**
 * 本计划版本内已经派发过的复审子任务（按编码子任务 key 索引）。
 *
 * 复审的幂等键里带 `review:<key>:<提交 SHA 前 12 位>`，因此同一份已交付提交
 * 通常已经有一条在跑的复审子任务；再派一次只会命中同一条幂等键。这里读出来是
 * 为了在「复审还没跑完」时登记等待闸门，而不是立刻再判一次缺评审。
 */
async function existingReviewSubtasks(
  tasks: PgTasks,
  taskId: string,
  version: number,
  trackedKeys: readonly string[],
): Promise<{ key: string; commitPrefix: string; taskId: string }[]> {
  const delegations = await tasks.delegations(taskId);
  const out: { key: string; commitPrefix: string; taskId: string }[] = [];
  const prefix = `lead:${taskId}:v${version}:`;
  for (const item of delegations) {
    if (item.parentVersion !== version) continue;
    const local = item.key.startsWith(prefix) ? item.key.slice(prefix.length) : item.key;
    if (!local.startsWith(`${CODE_REVIEW_KEY_PREFIX}:`)) continue;
    // 计划 key 允许包含 '.' 与 '-'（Schema 规定），因此按「已知 key 前缀」匹配，
    // 而不是把 ':' 当安全分隔符切。
    const body = local.slice(CODE_REVIEW_KEY_PREFIX.length + 1);
    const matched = trackedKeys.find(candidate => body.startsWith(`${candidate}:`));
    if (matched === undefined) continue;
    const key = matched;
    const commitPrefix = body.slice(matched.length + 1).split(':')[0] ?? '';
    if (!trackedKeys.includes(key) || commitPrefix === '') continue;
    out.push({ key, commitPrefix, taskId: item.childTaskId });
  }
  return out;
}

/**
 * 读本版本的返工进度与本版本派出的返工子任务。
 *
 * 只认 `taskVersion` 与当前计划版本一致的记录：返工轮次是「本计划版本内」的
 * 计数，跨版本重规划必须重新起算，否则会把历史轮次误算到新计划上。
 */
async function readReworkState(
  contexts: PgSharedContext,
  taskId: string,
  projectId: string,
  version: number,
): Promise<{
  rounds: Record<string, number>;
  dispatched: { key: string; reworkTaskId: string; round: number; previousCommitSha?: string }[];
}> {
  const records = await contexts.readAuthorizedContexts(
    { taskId, projectId },
    { scope: 'task', scopeId: taskId, key: 'self_hosting_rework', latestOnly: true },
  );
  const latest = records[0];
  const rounds: Record<string, number> = {};
  const dispatched: { key: string; reworkTaskId: string; round: number; previousCommitSha?: string }[] = [];
  if (!latest || latest.payload.taskVersion !== version) return { rounds, dispatched };
  const rawRounds = latest.payload.rounds;
  if (rawRounds && typeof rawRounds === 'object' && !Array.isArray(rawRounds)) {
    for (const [key, value] of Object.entries(rawRounds as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) rounds[key] = value;
    }
  }
  const rawDispatched = latest.payload.dispatching;
  if (Array.isArray(rawDispatched)) {
    for (const entry of rawDispatched) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      const key = typeof record.key === 'string' ? record.key : '';
      const reworkTaskId = typeof record.reworkTaskId === 'string' ? record.reworkTaskId : '';
      const round = typeof record.round === 'number' ? record.round : 0;
      if (!key || !reworkTaskId || round < 1) continue;
      dispatched.push({
        key, reworkTaskId, round,
        ...(typeof record.previousCommitSha === 'string' ? { previousCommitSha: record.previousCommitSha } : {}),
      });
    }
  }
  return { rounds, dispatched };
}

/**
 * 把汇总记录里「按子任务 ID 作用域」的 `key` 回填成计划里的子任务 key。
 * 汇总层只认识 scopeId（子任务 ID），计划层只认识子任务 key，两者在这里对齐，
 * 之后的返工/复审/合流全部按计划 key 走。
 */
function relabelCommits(
  commits: readonly SelfHostingCommit[],
  activeCodeChildren: readonly { readonly key: string; readonly taskId: string }[],
): SelfHostingCommit[] {
  const byTaskId = new Map(activeCodeChildren.map(item => [item.taskId, item.key]));
  return commits.map(commit => ({ ...commit, key: byTaskId.get(commit.key) ?? commit.key }));
}

/**
 * 限次定向返工（P0-4 的返工半边）。
 *
 * 只为「最新评审含 P0 / 未放行」的编码子任务派新一轮编码子任务：已通过评审的
 * 子任务一律不重跑。新一轮的输入在冻结输入上追加 `reworkRound` 与上一轮评审的
 * P0 摘要，幂等键带上轮次，因此每轮都是独立的一次委派，绝不会命中上一轮的记录。
 *
 * 轮次上限取自 `selfHosting.maxFixRounds`（回落并硬顶到
 * `MAX_SELF_HOSTING_FIX_ROUNDS`）。达到上限后不再重试，写入结构化
 * `needs_fix_exhausted` 终判并让主任务显式 failed。
 */
async function runDirectedRework(input: DirectedReworkInput): Promise<void> {
  const { tasks, contexts, approvals, rerun, artifactDir, claim, parsed, delegated, reworkable } = input;
  const previous = await contexts.readAuthorizedContexts(
    { taskId: claim.taskId, projectId: parsed.projectId },
    { scope: 'task', scopeId: claim.taskId, key: 'self_hosting_rework', latestOnly: true },
  );
  const latestRounds = previous[0]?.payload.rounds;
  const roundsUsed: ReworkRounds = {};
  if (latestRounds && typeof latestRounds === 'object' && !Array.isArray(latestRounds)) {
    for (const [key, value] of Object.entries(latestRounds as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) roundsUsed[key] = value;
    }
  }

  const exhausted = reworkable.filter(commit => (roundsUsed[commit.key] ?? 0) >= input.maxFixRounds);
  const nextRound = (key: string) => (roundsUsed[key] ?? 0) + 1;
  const affordable = reworkable.filter(commit => (roundsUsed[commit.key] ?? 0) < input.maxFixRounds);

  if (affordable.length === 0) {
    const reason = exhausted
      .map(commit => `${commit.key}(${commit.taskId}) 已返工 ${roundsUsed[commit.key] ?? 0} 轮仍未通过评审（P0=${commit.p0Count}）。`)
      .join('；');
    await writeSelfHostingContext(contexts, claim.taskId, parsed.projectId, 'self_hosting_needs_fix_exhausted', {
      schema: 'lead-self-hosting-needs-fix-exhausted-v1',
      rootTaskId: claim.taskId,
      taskId: claim.taskId,
      taskVersion: claim.version,
      projectId: parsed.projectId,
      maxFixRounds: input.maxFixRounds,
      passed: false,
      exhausted: exhausted.map(commit => ({
        key: commit.key,
        taskId: commit.taskId,
        commitSha: commit.commitSha,
        rounds: roundsUsed[commit.key] ?? 0,
        p0Count: commit.p0Count,
        p0Findings: commit.p0Findings.map(finding => ({ ...finding })),
      })),
      reason,
    });
    throw new Error(`验收失败：定向返工已达上限 ${input.maxFixRounds} 轮仍未通过评审（${reason}）。`);
  }

  const childGoal = toGoalSpec(claim.goal);
  const reworkChildren: Record<string, string | undefined> = {};
  for (const [key, id] of Object.entries(delegated.children)) {
    if (typeof id === 'string') reworkChildren[key] = id;
  }
  const reworkGates: { key: string; workflow: string; taskId: string }[] = [];
  const reworkRecords: JsonObject[] = [];
  for (const commit of affordable) {
    const subtask = input.codeSubtasks.find(item => item.key === commit.key);
    if (!subtask) continue;
    const round = nextRound(commit.key);
    // 返工输入必须在原工作流的冻结 Schema 之内（不得夹带自定义字段），因此
    // P0 摘要只写进 prompt 文本。基线保持原样：返工要产出的是「相对同一基线的
    // 独立补丁」，合流时才能按序 cherry-pick；若以上一轮提交为基线，补丁会依赖
    // 一个永远不会被先合入的中间提交。工作树标签带轮次，避免复用旧分支。
    const reworkInput: JsonObject = {
      ...subtask.input,
      worktreeLabel: `${String(subtask.input.worktreeLabel)}-r${round}`,
      prompt: buildReworkPrompt(String(subtask.input.prompt), round, commit),
    };
    const delegatedChild = await tasks.delegate(
      claim,
      {
        key: `lead:${claim.taskId}:v${claim.version}:${subtask.key}:rework${round}`,
        title: `${subtask.title}（第 ${round} 轮定向返工）`,
        input: reworkInput,
        ...(childGoal ? { goal: childGoal } : {}),
      },
      leadSubtaskWorkflowPlan(subtask.workflow),
    );
    reworkChildren[subtask.key] = delegatedChild.id;
    reworkGates.push({ key: subtask.key, workflow: subtask.workflow, taskId: delegatedChild.id });
    reworkRecords.push({
      key: subtask.key,
      round,
      previousTaskId: commit.taskId,
      previousCommitSha: commit.commitSha,
      reworkTaskId: delegatedChild.id,
      p0Count: commit.p0Count,
    });
    roundsUsed[subtask.key] = round;
  }

  // 已通过评审的编码子任务保持原绑；只有待返工的那一路改绑到新子任务。
  for (const subtask of input.codeSubtasks) {
    if (reworkGates.some(gate => gate.key === subtask.key)) continue;
    const existing = delegated.children[subtask.key];
    if (typeof existing === 'string') {
      reworkGates.push({ key: subtask.key, workflow: subtask.workflow, taskId: existing });
    }
  }
  await bindLeadVerifyGate(tasks, claim.taskId, claim.version, reworkChildren, reworkGates, { releaseIfEmpty: true });

  await writeSelfHostingContext(contexts, claim.taskId, parsed.projectId, 'self_hosting_rework', {
    schema: 'lead-self-hosting-rework-v1',
    rootTaskId: claim.taskId,
    taskId: claim.taskId,
    taskVersion: claim.version,
    projectId: parsed.projectId,
    maxFixRounds: input.maxFixRounds,
    rounds: { ...roundsUsed },
    dispatching: reworkRecords.map(record => ({ ...record })),
  });
  // 终验在返工子任务跑完之前不得被重新领取：否则它会立刻再次看到同一份
  // 「review_missing / 旧 P0」并空转。闸门直接带上本轮派出去的返工子任务。
  throw new Error(stepDeferral('定向返工已派发，等待返工与复审子任务完成后再验收。',
    reworkRecords.map(record => String(record.reworkTaskId))));
}

export function leadOrchestrateCapabilities(options: LeadOrchestrateCapabilityOptions): Map<string, Capability> {
  const { tasks, contexts, approvals, rerun } = options;
  const dir = resolve(options.artifactDir);

  const decompose: Capability = async (claim, signal) => {
    signal.throwIfAborted();
    const parsed = parseLeadOrchestrateInput(claim.input);
    const currentDepth = await readDelegationDepth(tasks, claim.taskId);
    if (currentDepth + 1 > parsed.maxDepth) {
      throw new Error(
        `委派深度超限：当前深度 ${currentDepth}，委派子任务后将达到 ${currentDepth + 1}，超过允许上限 ${parsed.maxDepth}。`,
      );
    }

    const planRecord = await contexts.writeContext({
      scope: 'task',
      scopeId: claim.taskId,
      projectId: parsed.projectId,
      key: 'orchestration_plan',
      authorTaskId: claim.taskId,
      visibility: 'project_shared',
      payload: {
        schema: 'lead-orchestration-plan-v1',
        rootTaskId: claim.taskId,
        taskId: claim.taskId,
        taskVersion: claim.version,
        projectId: parsed.projectId,
        planDigest: parsed.planDigest,
        routingDecisionDigest: parsed.routing.decisionDigest,
        routingProfile: parsed.routing.profile,
        currentDepth,
        maxDepth: parsed.maxDepth,
        requireApproval: parsed.requireApproval,
        goal: claim.goal ?? null,
        acceptance: extractAcceptance(claim.goal),
        executionOrder: parsed.ordered.map(item => item.key),
        subtasks: parsed.ordered.map(item => ({
          key: item.key,
          title: item.title,
          workflow: item.workflow,
          needs: [...item.needs],
        })),
      },
    });

    const routingRecord = await contexts.writeContext({
      scope: 'task',
      scopeId: claim.taskId,
      projectId: parsed.projectId,
      key: 'routing_decision',
      authorTaskId: claim.taskId,
      visibility: 'project_shared',
      payload: {
        schema: 'lead-routing-decision-v1',
        rootTaskId: claim.taskId,
        taskId: claim.taskId,
        taskVersion: claim.version,
        projectId: parsed.projectId,
        planKey: parsed.routing.planKey,
        planDigest: parsed.planDigest,
        profile: parsed.routing.profile,
        rule: parsed.routing.rule,
        totalCostMinor: parsed.routing.totalCostMinor,
        totalSteps: parsed.routing.totalSteps,
        decisionDigest: parsed.routing.decisionDigest,
        subtasks: parsed.routing.subtasks.map(item => ({
          key: item.key,
          profile: item.profile,
          modelTier: item.modelTier,
          rule: item.rule,
          estimatedCostMinor: item.estimatedCostMinor,
          estimatedSteps: item.estimatedSteps,
          requiredDepth: item.requiredDepth,
          rejected: item.rejected.map(rej => ({ profile: rej.profile, reason: rej.reason })),
        })),
      },
    });

    return {
      projectId: parsed.projectId,
      planDigest: parsed.planDigest,
      planContextId: planRecord.id,
      planContextVersion: planRecord.version,
      routingDecisionDigest: parsed.routing.decisionDigest,
      routingProfile: parsed.routing.profile,
      routingContextId: routingRecord.id,
      routingContextVersion: routingRecord.version,
      currentDepth,
      maxDepth: parsed.maxDepth,
      requireApproval: parsed.requireApproval,
      executionOrder: parsed.ordered.map(item => item.key),
      subtaskCount: parsed.ordered.length,
    };
  };

  const delegate: Capability = async (claim, signal) => {
    signal.throwIfAborted();
    const parsed = parseLeadOrchestrateInput(claim.input);
    const decomposed = claim.upstreams.decompose?.output;
    if (
      !Check(decomposeOutputSchema, decomposed)
      || decomposed.planDigest !== parsed.planDigest
      || decomposed.projectId !== parsed.projectId
      || decomposed.subtaskCount !== parsed.ordered.length
    ) {
      throw new Error('委派步骤需要与当前冻结输入一致的完整 decompose 拆解回执。');
    }

    let approvalId: string | null = null;
    if (parsed.requireApproval) {
      const existingRecords = await approvals.listByTask(claim.taskId);
      const preApproved = findMatchingApproval(existingRecords, parsed.planDigest, 'approved');
      if (preApproved) {
        const verifiedApproval = await approvals.assertApproved(preApproved.id, claim.taskId);
        approvalId = verifiedApproval.id;
      } else {
        const title = parsed.approvalTitle ?? `树状编排委派审批（${parsed.ordered.length} 个子任务）`;
        const reason = parsed.approvalReason
          ?? `主任务 ${claim.taskId} 请求在项目 ${parsed.projectId} 中委派 ${parsed.ordered.length} 个子任务。`;
        const { record } = await approvals.requestApproval({
          idempotencyKey: `lead:${claim.taskId}:v${claim.version}:gate`,
          taskId: claim.taskId,
          taskVersion: claim.version,
          kind: 'direction',
          title,
          reason,
          payload: {
            projectId: parsed.projectId,
            planDigest: parsed.planDigest,
            subtaskKeys: parsed.ordered.map(item => item.key),
            subtaskCount: parsed.ordered.length,
            maxDepth: parsed.maxDepth,
          },
        });
        if (record.status === 'pending') {
          throw new LeadApprovalPendingError(record.id, '等待人工批准后重入委派。');
        }
        if (record.status === 'rejected' || record.status === 'cancelled') {
          throw new LeadApprovalRejectedError(record.id, record.status);
        }
        const verifiedApproval = await approvals.assertApproved(record.id, claim.taskId);
        approvalId = verifiedApproval.id;
      }
    }

    const parentGoal = toGoalSpec(claim.goal);
    const childTaskIdsByKey = new Map<string, string>();
    const childTaskIds: string[] = [];

    // 返工必须复用原有代码子任务：隔离工作树与分支是以「标签 + 子任务 ID」为
    // 身份创建的，换一个新子任务去改同一批文件只会在同一条分支上撞车
    // （同名分支已存在于其它提交）。因此按「同 key、同工作流、同输入」找回既有
    // 委派；找不到时才新建。
    const previousDelegations = (await tasks.delegations(claim.taskId)).filter(item => item.parentVersion < claim.version);
    const reusableByKey = new Map<string, string>();
    for (const previous of previousDelegations) {
      const subtaskKey = previous.key.slice(previous.key.lastIndexOf(':') + 1);
      if (!reusableByKey.has(subtaskKey)) reusableByKey.set(subtaskKey, previous.childTaskId);
    }

    for (const subtask of parsed.ordered) {
      signal.throwIfAborted();
      const delegationKey = `lead:${claim.taskId}:v${claim.version}:${subtask.key}`;
      const reusableId = reusableByKey.get(subtask.key);
      if (reusableId !== undefined) {
        const existing = await tasks.snapshot(reusableId).catch(() => null);
        const matches = existing !== null
          && existing.task.workflow === subtask.workflow
          && canonicalJson(existing.task.input) === canonicalJson(subtask.input);
        if (matches) {
          childTaskIdsByKey.set(subtask.key, reusableId);
          childTaskIds.push(reusableId);
          continue;
        }
      }
      // 每个子任务按自己声明的工作流建计划：受控多工作流白名单里每一项都有
      // 唯一对应的计划工厂，绝不把异流步骤混进同一条计划。
      const delegated = await tasks.delegate(
        claim,
        {
          key: delegationKey,
          title: subtask.title,
          input: subtask.input,
          ...(parentGoal ? { goal: parentGoal } : {}),
        },
        leadSubtaskWorkflowPlan(subtask.workflow),
      );
      childTaskIdsByKey.set(subtask.key, delegated.id);
      childTaskIds.push(delegated.id);

      if (subtask.needs.length > 0) {
        const upstreams = subtask.needs.map(needKey => {
          const upstreamId = childTaskIdsByKey.get(needKey);
          if (!upstreamId) {
            throw new Error(`找不到上游子任务 ${needKey} 对应的委派任务 ID。`);
          }
          return { taskId: upstreamId, version: 1 };
        });
        const existingDeps = await tasks.dependencies(delegated.id, 1);
        const alreadyBound = existingDeps.length === upstreams.length
          && upstreams.every(up => existingDeps.some(ex => ex.taskId === up.taskId && ex.version === up.version));
        if (!alreadyBound) {
          await tasks.bind(delegated.id, 1, upstreams);
        }
      }
    }

    const children: JsonObject = {};
    for (const [key, id] of childTaskIdsByKey) {
      children[key] = id;
    }

    // 纯代码自举沿用步骤边。混合编排由终验统一等待，才能在任一必需子任务失败时解阻。
    const childrenForGate: Record<string, string | null | undefined> = Object.fromEntries(childTaskIdsByKey);
    const failedKeys = new Set<string>();
    for (const subtask of parsed.ordered) {
      const childId = childTaskIdsByKey.get(subtask.key);
      if (!childId) continue;
      const snapshot = await tasks.snapshot(childId).catch(() => null);
      if (snapshot?.task.status === 'failed') {
        failedKeys.add(subtask.key);
        delete childrenForGate[subtask.key];
      }
    }
    const hasCode = parsed.ordered.some(item => item.workflow === CODE_WORKTREE_WORKFLOW_ID);
    const needsChildDelivery = parsed.ordered.some(item => requiresChildDelivery(item.workflow, hasCode));
    await bindLeadVerifyGate(
      tasks,
      claim.taskId,
      claim.version,
      childrenForGate,
      parsed.ordered
        .filter(item => !needsChildDelivery && !failedKeys.has(item.key))
        .map(item => ({ key: item.key, workflow: item.workflow, taskId: childTaskIdsByKey.get(item.key) ?? '' })),
      { releaseIfEmpty: true },
    );
    return {
      projectId: parsed.projectId,
      planDigest: parsed.planDigest,
      approvalId,
      childTaskIds,
      children,
      delegatedCount: childTaskIds.length,
    };
  };

  const verify: Capability = async (claim, signal) => {
    signal.throwIfAborted();
    const parsed = parseLeadOrchestrateInput(claim.input);
    // 先清理上一轮自举等待边，后续返工由新一轮子任务重新绑定。
    await releaseLeadVerifyGate(tasks, claim.taskId, claim.version);
    const decomposed = claim.upstreams.decompose?.output;
    const delegated = claim.upstreams.delegate?.output;

    if (
      !Check(decomposeOutputSchema, decomposed)
      || decomposed.planDigest !== parsed.planDigest
      || decomposed.projectId !== parsed.projectId
    ) {
      throw new Error('验收失败：decompose 拆解回执缺失或与当前输入不一致。');
    }
    if (
      !Check(delegateOutputSchema, delegated)
      || delegated.planDigest !== parsed.planDigest
      || delegated.projectId !== parsed.projectId
      || delegated.childTaskIds.length !== parsed.ordered.length
    ) {
      throw new Error('验收失败：delegate 委派回执缺失或与当前输入不一致。');
    }

    if (parsed.requireApproval) {
      if (!delegated.approvalId) {
        throw new Error('验收失败：已启用审批门禁但委派回执缺少 approvalId。');
      }
      await approvals.assertApproved(delegated.approvalId, claim.taskId);
    }

    // 独立核对共享上下文中的拆解计划与路由决策记录。
    const planContext = await contexts.assertCanReadContext(
      { taskId: claim.taskId, projectId: parsed.projectId },
      decomposed.planContextId,
    );
    if (
      planContext.key !== 'orchestration_plan'
      || planContext.version !== decomposed.planContextVersion
      || planContext.payload.planDigest !== parsed.planDigest
    ) {
      throw new Error('验收失败：共享上下文中的 orchestration_plan 与当前计划版本不匹配。');
    }

    const routingContext = await contexts.assertCanReadContext(
      { taskId: claim.taskId, projectId: parsed.projectId },
      decomposed.routingContextId,
    );
    if (
      routingContext.key !== 'routing_decision'
      || routingContext.version !== decomposed.routingContextVersion
      || routingContext.payload.decisionDigest !== parsed.routing.decisionDigest
    ) {
      throw new Error('验收失败：共享上下文中的 routing_decision 与当前路由摘要不匹配。');
    }

    // 独立核对所有委派子任务记录与跨任务依赖绑定。
    //
    // 返工会复用上一版本的子任务（同一隔离工作树与分支不能被第二个子任务重建），
    // 这类复用不会在 `task_delegations` 里留下本版本的新行。因此核对口径是：
    // 优先取本版本的委派行，其次接受「与 delegate 回执一致、且同 key 同工作流
    // 同输入」的更早版本委派行；两者都不符合即失败。
    const codeSubtasks = parsed.ordered.filter(item => item.workflow === CODE_WORKTREE_WORKFLOW_ID);
    const requiredDeliveryIds: string[] = [];
    const pendingDeliveryKeys: string[] = [];
    const terminalChildren: string[] = [];
    const persistedDelegations = await tasks.delegations(claim.taskId);
    const delegationByKey = new Map(
      persistedDelegations
        .filter(item => item.parentVersion === claim.version)
        .map(item => [item.key, item]),
    );
    const earlierByKey = new Map<string, { childTaskId: string; parentVersion: number }>();
    for (const item of persistedDelegations) {
      if (item.parentVersion >= claim.version) continue;
      const subtaskKey = item.key.slice(item.key.lastIndexOf(':') + 1);
      const previous = earlierByKey.get(subtaskKey);
      if (!previous || item.parentVersion > previous.parentVersion) {
        earlierByKey.set(subtaskKey, { childTaskId: item.childTaskId, parentVersion: item.parentVersion });
      }
    }

    const subtaskReceipts: JsonObject[] = [];
    for (const [index, subtask] of parsed.ordered.entries()) {
      const expectedKey = `lead:${claim.taskId}:v${claim.version}:${subtask.key}`;
      const expectedChildId = delegated.children[subtask.key];
      let record = delegationByKey.get(expectedKey);
      if (!record && expectedChildId) {
        const earlier = earlierByKey.get(subtask.key);
        if (earlier && earlier.childTaskId === expectedChildId) {
          record = {
            key: expectedKey,
            childTaskId: earlier.childTaskId,
            parentVersion: earlier.parentVersion,
            parentStepId: '',
            attempt: 0,
            at: '',
          };
        }
      }
      if (!record || !expectedChildId || record.childTaskId !== expectedChildId || delegated.childTaskIds[index] !== expectedChildId) {
        throw new Error(`验收失败：子任务 ${subtask.key} 的委派记录缺失或不一致。`);
      }
      const childSnapshot = await tasks.snapshot(expectedChildId);
      if (childSnapshot.task.workflow !== subtask.workflow) {
        throw new Error(`验收失败：子任务 ${subtask.key} 的工作流不匹配。`);
      }
      const expectedUpstreams = subtask.needs
        .map(needKey => delegated.children[needKey])
        .filter((id): id is string => typeof id === 'string')
        .sort();
      const actualDeps = (await tasks.dependencies(expectedChildId, childSnapshot.task.version))
        .map(dep => dep.taskId)
        .sort();
      if (
        expectedUpstreams.length !== subtask.needs.length
        || actualDeps.length !== expectedUpstreams.length
        || actualDeps.some((id, idx) => id !== expectedUpstreams[idx])
      ) {
        throw new Error(`验收失败：子任务 ${subtask.key} 的跨任务依赖与拆解计划不一致。`);
      }
      const { status, version: childVersion } = childSnapshot.task;
      if (status === 'failed' || status === 'rejected') terminalChildren.push(subtask.key + ' (' + status + ')');
      const requireDelivery = requiresChildDelivery(subtask.workflow, codeSubtasks.length > 0);
      if (requireDelivery) {
        requiredDeliveryIds.push(expectedChildId);
        if (status !== 'delivered') pendingDeliveryKeys.push(subtask.key);
        else if (!childSnapshot.delivery) throw new Error(`验收失败：子任务 ${subtask.key} 缺少本版交付回执。`);
      }
      subtaskReceipts.push({
        key: subtask.key,
        title: subtask.title,
        workflow: subtask.workflow,
        taskId: expectedChildId,
        needs: [...subtask.needs],
        upstreamTaskIds: expectedUpstreams,
        ...(requireDelivery && childSnapshot.delivery && status === 'delivered'
          ? { delivery: { version: childVersion, ...childSnapshot.delivery } } : {}),
      });
    }
    if (requiredDeliveryIds.length && terminalChildren.length) {
      throw new Error(`验收失败：必需子任务未能交付：${terminalChildren.join('、')}`);
    }
    if (pendingDeliveryKeys.length) {
      throw new Error(stepDeferral(`等待子任务验收：${pendingDeliveryKeys.join('、')}`,
        delegated.childTaskIds, requiredDeliveryIds));
    }

    // ------------------------------------------------------------------
    // 受控自举交付核验（M3 / v12e）
    //
    // 只在编排里真的出现代码类子任务时才生效：M1/M2 的纯分析计划完全不进入
    // 这一段，回执字节保持不变。一旦进入，所有判断都是 fail-closed：
    // 缺交付、缺评审、评审未放行或有 P0 都会写入阻断原因并显式拒绝交付。
    // ------------------------------------------------------------------
    const reviewSubtaskCount = parsed.ordered.filter(item => item.workflow === CODE_REVIEW_WORKFLOW_ID).length;
    // 只统计本计划里的代码子任务（按计划拓扑序），不吸纳任何无关任务写在同项目
    // 其它任务作用域下的交付，避免用别人的提交凑数。定向返工会产生新子任务，
    // 因此每一路都按「计划 key → 当前生效的子任务」取牌面：本版本的返工派单
    // 记录优先，其次是委派回执里的首轮子任务。
    const trackedKeys: string[] = [];
    const reworkState = await readReworkState(contexts, claim.taskId, parsed.projectId, claim.version);
    const activeCodeChildren: { key: string; taskId: string; round: number }[] = [];
    for (const subtask of codeSubtasks) {
      const round = reworkState.rounds[subtask.key] ?? 0;
      const latest = [...reworkState.dispatched].reverse().find(record => record.key === subtask.key);
      const fromChildren = delegated.children[subtask.key];
      const childId = latest ? latest.reworkTaskId : (typeof fromChildren === 'string' ? fromChildren : null);
      if (childId) {
        activeCodeChildren.push({ key: subtask.key, taskId: childId, round });
        trackedKeys.push(subtask.key);
      }
    }
    const codeChildIds = activeCodeChildren.map(item => item.taskId);
    let selfHostingReceipt: JsonObject | undefined;
    if (codeSubtasks.length > 0) {
      // 任何编码子任务自身失败即视为本计划未完成：不返工、不合流、不出交付物，
      // 以显式汇总原因让主任务进入终态 failed（绝不永久卡在 running）。
      const failedChildren: { key: string; taskId: string; error?: string; step?: string; round: number }[] = [];
      for (const active of activeCodeChildren) {
        const childSnapshot = await tasks.snapshot(active.taskId).catch(() => null);
        if (childSnapshot?.task.status !== 'failed') continue;
        const failedStep = childSnapshot.steps.find(step => step.status === 'failed' && step.version === childSnapshot.task.version);
        failedChildren.push({
          key: active.key,
          taskId: active.taskId,
          round: active.round,
          ...(failedStep?.key ? { step: failedStep.key } : {}),
          ...(failedStep?.error ? { error: failedStep.error } : {}),
        });
      }
      if (failedChildren.length > 0) {
        const reason = failedChildren
          .map(item => `${item.key}(${item.taskId}) 失败于 ${item.step ?? '未知步骤'}：${item.error ?? '无错误详情'}`)
          .join('；');
        await writeSelfHostingContext(contexts, claim.taskId, parsed.projectId, 'self_hosting_failed', {
          schema: 'lead-self-hosting-failed-v1',
          rootTaskId: claim.taskId,
          taskId: claim.taskId,
          taskVersion: claim.version,
          projectId: parsed.projectId,
          codeSubtaskCount: codeSubtasks.length,
          failedSubtasks: failedChildren.map(item => ({ ...item })),
          reason,
        });
        throw new Error(`验收失败：编码子任务执行失败，编排无法继续（${reason}）。`);
      }

      const rawCollected = await collectSelfHostingCommits(tasks, contexts, claim.taskId, parsed.projectId, {
        scopeIds: codeChildIds,
      });
      const collected: SelfHostingCommits = {
        ...rawCollected,
        commits: relabelCommits(rawCollected.commits, activeCodeChildren),
      };
      const requireCleanReviews = parsed.selfHosting?.requireCleanReviews === true;
      const blockers = [...collected.blockers];
      // 声明了编码子任务却拿不到对应提交，无论是否开启严格评审门禁都是硬缺口。
      // 每一路都要在汇总里出现：返工后的子任务若还没交付，就是「本轮尚未完成」，
      // 既不能当成缺交付直接失败，更不能拿上一轮的旧提交凑数。
      const committedKeys = new Set(collected.commits.map(commit => commit.key));
      const pending = activeCodeChildren.filter(active => !committedKeys.has(active.key));
      const pendingKeys = pending.map(active => active.key);
      if (pendingKeys.length > 0) {
        const reviewers = await existingReviewSubtasks(tasks, claim.taskId, claim.version, trackedKeys);
        const pendingWaits = [
          ...pending.map(active => active.taskId),
          ...reviewers.filter(entry => pendingKeys.includes(entry.key)).map(entry => entry.taskId),
        ];
        throw new Error(stepDeferral(`编码子任务尚未交付：${pendingKeys.join(', ')}`, pendingWaits));
      }
      const blocking = requireCleanReviews
        ? blockers.length > 0
        : blockers.some(blocker => blocker.code === 'delivery_missing'
          || blocker.code === 'delivery_incomplete'
          || blocker.code === 'delivery_schema_invalid');

      selfHostingReceipt = {
        schema: 'lead-self-hosting-summary-v1',
        rootTaskId: claim.taskId,
        taskId: claim.taskId,
        taskVersion: claim.version,
        projectId: parsed.projectId,
        requireCleanReviews,
        ...(parsed.selfHosting?.maxFixRounds !== undefined
          ? { maxFixRounds: parsed.selfHosting.maxFixRounds } : {}),
        ...(parsed.selfHosting?.mergeTargetRepo !== undefined
          ? { mergeTargetRepo: parsed.selfHosting.mergeTargetRepo } : {}),
        codeSubtaskCount: codeSubtasks.length,
        reviewSubtaskCount,
        commitCount: collected.commits.length,
        commits: collected.commits.map(commit => ({
          key: commit.key,
          taskId: commit.taskId,
          order: commit.order,
          commitSha: commit.commitSha,
          branch: commit.branch,
          baseSha: commit.baseSha,
          changedFiles: [...commit.changedFiles],
          readyToMerge: commit.readyToMerge,
          p0Count: commit.p0Count,
          reviewTaskId: commit.reviewTaskId,
        })),
        commitShas: [...collected.commitShas],
        allReviewsReady: collected.allReviewsReady && blocking === false,
        blockers: blockers.map(blocker => ({ ...blocker })),
      };

      // 按内容而不是证据缺口判定下一步动作：已有合法评审且明确含 P0 才需要重做
      // 编码；已交付但没有合法评审只需要补一份真实评审；其余都是无法靠返工/
      // 复审修复的硬缺口。判定必须在写阻断回执之前完成，因为它决定了这次终验
      // 到底是「延期等待」还是「终态失败」。
      const needsRework = collected.commits.filter(commit =>
        commit.reviewTaskId !== null && (!commit.readyToMerge || commit.p0Count > 0));
      const missingReview = collected.commits.filter(commit => commit.reviewTaskId === null);
      const hardBlocked = blockers.some(blocker =>
        blocker.code !== 'review_not_ready' && blocker.code !== 'review_p0'
        && blocker.code !== 'review_missing');
      const canRepair = needsRework.length > 0 || missingReview.length > 0;
      if (blocking && canRepair && hardBlocked) {
        // 伪造评审等硬缺口：留下阻断回执，直接终判，绝不返工也绝不合流。
        const reason = blockers.map(blocker => `${blocker.code}:${blocker.detail}`).join('；');
        await writeSelfHostingContext(contexts, claim.taskId, parsed.projectId, 'self_hosting_review_gate', {
          schema: 'lead-self-hosting-review-gate-v1',
          rootTaskId: claim.taskId, taskId: claim.taskId, taskVersion: claim.version,
          projectId: parsed.projectId, requireCleanReviews, passed: false,
          codeSubtaskCount: codeSubtasks.length, reviewSubtaskCount,
          commitShas: [...collected.commitShas], allReviewsReady: false,
          blockers: blockers.map(blocker => ({ ...blocker })), reason,
        });
        throw new Error(`验收失败：自举编码交付存在无法自动修复的缺口（${reason}）。`);
      }

      if (blocking) {
        const reason = blockers.map(blocker => `${blocker.code}:${blocker.detail}`).join('；');
        // 阻断原因写进共享上下文，便于返工重跑时按同一份证据定向修复。
        await writeSelfHostingContext(contexts, claim.taskId, parsed.projectId, 'self_hosting_review_gate', {
          schema: 'lead-self-hosting-review-gate-v1',
          rootTaskId: claim.taskId,
          taskId: claim.taskId,
          taskVersion: claim.version,
          projectId: parsed.projectId,
          requireCleanReviews,
          passed: false,
          codeSubtaskCount: codeSubtasks.length,
          reviewSubtaskCount,
          commitShas: [...collected.commitShas],
          allReviewsReady: false,
          blockers: blockers.map(blocker => ({ ...blocker })),
          reason,
        });

        // 已交付但还没有合法评审：只补派复审，绝不重做已经交付的编码。
        if (missingReview.length > 0 && needsRework.length === 0) {
          // 已有的复审子任务若已失败，再派同一幂等键只会拿回同一条失败任务，
          // 无限等待也换不到评审：这里直接终判，绝不让主任务空等。
          const before = await existingReviewSubtasks(tasks, claim.taskId, claim.version, trackedKeys);
          const failedReviewers: string[] = [];
          for (const commit of missingReview) {
            const existing = before.filter(entry =>
              entry.key === commit.key && commit.commitSha.startsWith(entry.commitPrefix));
            for (const entry of existing) {
              const snapshot = await tasks.snapshot(entry.taskId).catch(() => null);
              if (snapshot?.task.status === 'failed') failedReviewers.push(`${commit.key}(${entry.taskId})`);
            }
          }
          if (failedReviewers.length > 0) {
            throw new Error(`验收失败：复审子任务已失败，无法取得合法评审（${failedReviewers.join('；')}）。`);
          }
          const dispatched = await dispatchReviewerSubtask({
            tasks, contexts, claim, parsed, delegated, targets: missingReview,
          });
          // 已派发（或早已存在）的复审子任务都要等：只放行到「复审真正跑完」为止。
          const reviewers = await existingReviewSubtasks(tasks, claim.taskId, claim.version, trackedKeys);
          const waitTaskIds: string[] = [];
          for (const commit of missingReview) {
            for (const entry of reviewers) {
              if (entry.key === commit.key && commit.commitSha.startsWith(entry.commitPrefix)) waitTaskIds.push(entry.taskId);
            }
          }
          if (dispatched.length === 0 && waitTaskIds.length > 0) {
            // 复审早已派过但还没跑完：同样只延期等待，不重复派单。
            throw new Error(stepDeferral('复审子任务尚未完成，等待复审后重新验收。', waitTaskIds));
          }
          throw new Error(stepDeferral('已派发复审子任务，等待复审完成后重新验收。', waitTaskIds));
        }

        // 限次定向返工：只对「评审有 P0 / 未放行」的编码子任务派新一轮，已通过
        // 评审的子任务一律不重跑。轮次达到上限即写结构化终判，绝不再重试。
        if (needsRework.length > 0) {
          const maxFixRounds = Math.min(
            parsed.selfHosting?.maxFixRounds ?? MAX_SELF_HOSTING_FIX_ROUNDS,
            MAX_SELF_HOSTING_FIX_ROUNDS,
          );
          // runDirectedRework 以「延期等待」收尾：交还租约、闸门指向返工子任务，
          // 返工跑完后终验被重新领取，绝不空转、也绝不把主任务判成失败。
          await runDirectedRework({
            tasks, contexts, approvals, rerun, artifactDir: dir,
            claim, parsed, delegated, maxFixRounds,
            reworkable: needsRework, codeSubtasks, codeChildIds,
          });
        }
        if (needsRework.length > 0) {
          // 评审有 P0，但同时还存在无法靠返工修复的硬缺口：直接终判，不再消耗轮次。
          await writeSelfHostingContext(contexts, claim.taskId, parsed.projectId, 'self_hosting_needs_fix_exhausted', {
            schema: 'lead-self-hosting-needs-fix-exhausted-v1',
            rootTaskId: claim.taskId,
            taskId: claim.taskId,
            taskVersion: claim.version,
            projectId: parsed.projectId,
            roundsUsed: 0,
            maxFixRounds: parsed.selfHosting?.maxFixRounds ?? MAX_SELF_HOSTING_FIX_ROUNDS,
            passed: false,
            blockers: blockers.map(blocker => ({ ...blocker })),
            reason,
          });
        }
        throw new Error(`验收失败：自举编码交付未通过评审门禁（${reason}）。`);
      }

      // 评审全绿：按 selfHosting.mergeTargetRepo 做顺序受控合流。合流冲突是显式
      // 停机信号：写证据、让主任务 failed，绝不自动解冲突、绝不 force push。
      const mergeTargetRepo = parsed.selfHosting?.mergeTargetRepo;
      const mergedCommitShas = selfHostingReceipt.commitShas as string[];
      if (mergeTargetRepo !== undefined && mergedCommitShas.length > 0) {
        // 合流基线以合流目标仓当前 HEAD 为准：返工子任务的上游是第一轮提交，
        // 它的 baseSha 与首轮不同，但整组已验证提交都从同一个目标仓 HEAD 派生。
        const baseSha = await resolveCommit(mergeTargetRepo, 'HEAD').catch(() => null);
        if (!baseSha) {
          throw new Error('验收失败：合流目标仓没有可用的 HEAD 基线，拒绝合流。');
        }
        const verifyChecks = parsed.ordered
          .filter(item => item.workflow === CODE_WORKTREE_WORKFLOW_ID)
          .flatMap(item => {
            const checks = (item.input as Record<string, unknown>).verifyChecks;
            return Array.isArray(checks) ? checks.filter((check): check is string => typeof check === 'string') : [];
          });
        try {
          const merged = await mergeVerifiedCommits({
            repoRoot: mergeTargetRepo,
            commits: mergedCommitShas,
            expectedBaseSha: baseSha,
          });
          selfHostingReceipt = {
            ...selfHostingReceipt,
            mergeTargetRepo,
            mergedCommitSha: merged.headSha,
            mergedBaseSha: merged.baseSha,
            mergedCommits: [...merged.mergedCommits],
            verifyReceipts: [...verifyChecks],
          };
          await writeSelfHostingContext(contexts, claim.taskId, parsed.projectId, 'self_hosting_merge', {
            schema: 'lead-self-hosting-merge-v1',
            rootTaskId: claim.taskId,
            taskId: claim.taskId,
            taskVersion: claim.version,
            projectId: parsed.projectId,
            status: 'merged',
            repoRoot: mergeTargetRepo,
            baseSha: merged.baseSha,
            mergedCommitSha: merged.headSha,
            mergedCommits: [...merged.mergedCommits],
            verifyReceipts: [...verifyChecks],
          });
        } catch (error) {
          if (error instanceof CodeMergeConflictError) {
            const conflictFiles = await conflictFilesIn(mergeTargetRepo).catch(() => [] as string[]);
            await writeSelfHostingContext(contexts, claim.taskId, parsed.projectId, 'self_hosting_merge_conflict', {
              schema: 'lead-self-hosting-merge-conflict-v1',
              rootTaskId: claim.taskId,
              taskId: claim.taskId,
              taskVersion: claim.version,
              projectId: parsed.projectId,
              status: 'merge_conflict',
              code: 'merge_conflict',
              repoRoot: mergeTargetRepo,
              conflictCommitSha: error.conflictCommitSha,
              rolledBackTo: error.rolledBackTo,
              conflictFiles,
              mergedCommits: mergedCommitShas.filter(sha => sha !== error.conflictCommitSha),
              detail: error.message.slice(0, 2000),
            });
            const conflict = new Error(`合流冲突，编排停机（merge_conflict）：${error.message}`);
            (conflict as Error & { code?: string }).code = 'merge_conflict';
            throw conflict;
          }
          throw error;
        }
      }

      await writeSelfHostingContext(
        contexts,
        claim.taskId,
        parsed.projectId,
        'lead_self_hosting_summary',
        { ...selfHostingReceipt },
      );
    }

    const receipt: JsonObject = {
      schema: 'lead-orchestrate-receipt-v1',
      rootTaskId: claim.taskId,
      taskId: claim.taskId,
      taskVersion: claim.version,
      projectId: parsed.projectId,
      planDigest: parsed.planDigest,
      routingDecisionDigest: parsed.routing.decisionDigest,
      routingProfile: parsed.routing.profile,
      approvalId: delegated.approvalId,
      planContextId: decomposed.planContextId,
      planContextVersion: decomposed.planContextVersion,
      routingContextId: decomposed.routingContextId,
      routingContextVersion: decomposed.routingContextVersion,
      childTaskIds: [...delegated.childTaskIds],
      subtasks: subtaskReceipts,
      ...(selfHostingReceipt ? { selfHosting: selfHostingReceipt } : {}),
    };

    const writeDelivery = async () => {
      await mkdir(dir, { recursive: true });
      const artifactId = claim.stepId;
      const outputPath = join(dir, artifactName(artifactId, 'json'));
      const rendered = `${JSON.stringify(receipt, null, 2)}\n`;
      await materialize(outputPath, rendered, signal);

      const sha256 = await fileSha256(outputPath, signal);
      const bytes = (await stat(outputPath)).size;
      if (bytes < 1) {
        throw new Error('验收失败：树状编排回执产物为空文件。');
      }

      // 幂等写入交接摘要到共享上下文，避免同步骤重试造成无意义版本膨胀。
      const existingHandoffs = await contexts.readAuthorizedContexts(
        { taskId: claim.taskId, projectId: parsed.projectId },
        { scope: 'task', scopeId: claim.taskId, key: 'handoff_summary', latestOnly: true },
      );
      const latestHandoff = existingHandoffs[0];
      const handoffRecord = latestHandoff
        && latestHandoff.payload.taskVersion === claim.version
        && latestHandoff.payload.artifactId === artifactId
        && latestHandoff.payload.sha256 === sha256
        ? latestHandoff
        : await contexts.writeContext({
          scope: 'task',
          scopeId: claim.taskId,
          projectId: parsed.projectId,
          key: 'handoff_summary',
          authorTaskId: claim.taskId,
          visibility: 'project_shared',
          payload: {
            schema: 'lead-handoff-summary-v1',
            rootTaskId: claim.taskId,
            taskId: claim.taskId,
            taskVersion: claim.version,
            projectId: parsed.projectId,
            planDigest: parsed.planDigest,
            routingDecisionDigest: parsed.routing.decisionDigest,
            routingProfile: parsed.routing.profile,
            approvalId: delegated.approvalId,
            planContextVersion: decomposed.planContextVersion,
            childTaskIds: [...delegated.childTaskIds],
            artifactId,
            sha256,
            bytes,
          },
        });

      return { artifactId, sha256, bytes, handoffRecord };
    };

    const { artifactId, sha256, bytes, handoffRecord } = rerun
      ? await rerun.withResource(
        `lead-handoff/${parsed.projectId}/${claim.taskId}`,
        { taskId: claim.taskId, version: claim.version },
        30_000,
        writeDelivery,
      )
      : await writeDelivery();

    return {
      artifactId,
      sha256,
      bytes,
      rootTaskId: claim.taskId,
      projectId: parsed.projectId,
      planDigest: parsed.planDigest,
      routingDecisionDigest: parsed.routing.decisionDigest,
      routingProfile: parsed.routing.profile,
      approvalId: delegated.approvalId,
      childTaskIds: [...delegated.childTaskIds],
      planContextVersion: decomposed.planContextVersion,
      routingContextVersion: decomposed.routingContextVersion,
      handoffContextId: handoffRecord.id,
      handoffContextVersion: handoffRecord.version,
      ...(selfHostingReceipt
        ? {
          // 已通过评审的确定性提交列表，可直接传给 `mergeVerifiedCommits`。
          commitShas: [...(selfHostingReceipt.commitShas as JsonValue[])],
          allReviewsReady: selfHostingReceipt.allReviewsReady === true,
        }
        : {}),
      checks: [
        '委派深度', '路由决策摘要', '子任务DAG无环', '人工审批门禁', '委派记录核对', '共享上下文回执', '产物哈希',
        ...(codeSubtasks.length > 0 ? ['受控自举评审门禁'] : []),
      ],
    };
  };

  return new Map<string, Capability>([
    ['agent.lead-orchestrate.decompose', decompose],
    ['agent.lead-orchestrate.delegate', delegate],
    ['agent.lead-orchestrate.verify', verify],
  ]);
}
