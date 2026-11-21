import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, open, readFile, rmdir, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import type { Capability, Claim, JsonObject, JsonValue } from '@aap/core';
import type { GoalSpec } from '@aap/sdk';
import { artifactName, fileSha256 } from '../artifacts.ts';
import { workflowInput } from '../contracts.ts';
import { acceptsJsonlInput, jsonlWorkflow } from '../local/workflow.ts';
import { ApprovalConflict, type ApprovalRecord, type PgApprovals } from '../postgres/approvals.ts';
import type { PgSharedContext } from '../postgres/context.ts';
import type { PgRerun } from '../postgres/rerun.ts';
import { TaskConflict, type PgTasks, type Workflow } from '../postgres/tasks.ts';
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
export const APPROVAL_PENDING_PREFIX = 'APPROVAL_PENDING:';
export const APPROVAL_REJECTED_PREFIX = 'APPROVAL_REJECTED:';

const subtaskKeySchema = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$',
});

const leadSubtaskSchema = Type.Object({
  key: subtaskKeySchema,
  title: Type.String({ minLength: 1, maxLength: 100, pattern: '\\S' }),
  workflow: Type.Literal('local.jsonl-summary.v1'),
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

export const leadOrchestrateInput = Type.Object({
  projectId: Type.String({ minLength: 1, maxLength: 120, pattern: '\\S' }),
  subtasks: Type.Array(leadSubtaskSchema, { minItems: 1, maxItems: MAX_ORCHESTRATED_SUBTASKS }),
  requireApproval: Type.Optional(Type.Boolean()),
  approvalTitle: Type.Optional(Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' })),
  approvalReason: Type.Optional(Type.String({ minLength: 1, maxLength: 1000, pattern: '\\S' })),
  maxDepth: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_DELEGATION_DEPTH })),
  budget: Type.Optional(leadBudgetSchema),
}, { additionalProperties: false });

export type LeadOrchestrateInput = Static<typeof leadOrchestrateInput>;
export type LeadSubtaskSpec = Static<typeof leadSubtaskSchema>;

export interface NormalizedLeadSubtask {
  readonly key: string;
  readonly title: string;
  readonly workflow: 'local.jsonl-summary.v1';
  readonly input: JsonObject;
  readonly needs: readonly string[];
  readonly requiredDepth?: number;
  readonly deepIntent?: boolean;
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

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries: string[] = [];
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item !== undefined) {
        entries.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
      }
    }
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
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
 * 严格领域解析：与 HTTP 边界 `acceptsLeadOrchestrateInput` 共享同一套校验规则。
 * 校验项目标识、子任务上限、每个子任务输入、最大深度及 DAG 无环。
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

  const normalized: NormalizedLeadSubtask[] = input.subtasks.map(subtask => {
    const title = subtask.title.trim();
    if (!title) {
      throw new Error(`子任务 ${subtask.key} 的标题不能为空。`);
    }
    if (!acceptsJsonlInput(subtask.input)) {
      throw new Error(`子任务 ${subtask.key} 的输入不符合 local.jsonl-summary.v1 校验规则。`);
    }
    return {
      key: subtask.key,
      title,
      workflow: subtask.workflow,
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
    subtasks: ordered.map(item => ({
      key: item.key,
      capabilities: [item.workflow],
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
  };
}

/**
 * 供 HTTP 创建与重规划边界复用的纯校验函数。
 */
export function acceptsLeadOrchestrateInput(input: unknown): boolean {
  if (!Check(leadOrchestrateInput, input)) return false;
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

export function leadOrchestrateCapabilities(options: LeadOrchestrateCapabilityOptions): Map<string, Capability> {
  const { tasks, contexts, approvals, rerun } = options;
  const dir = resolve(options.artifactDir);
  const childWorkflow = jsonlWorkflow();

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

    for (const subtask of parsed.ordered) {
      signal.throwIfAborted();
      const delegationKey = `lead:${claim.taskId}:v${claim.version}:${subtask.key}`;
      const delegated = await tasks.delegate(
        claim,
        {
          key: delegationKey,
          title: subtask.title,
          input: subtask.input,
          ...(parentGoal ? { goal: parentGoal } : {}),
        },
        childWorkflow,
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
    const persistedDelegations = await tasks.delegations(claim.taskId);
    const delegationByKey = new Map(
      persistedDelegations
        .filter(item => item.parentVersion === claim.version)
        .map(item => [item.key, item]),
    );

    const subtaskReceipts: JsonObject[] = [];
    for (const [index, subtask] of parsed.ordered.entries()) {
      const expectedKey = `lead:${claim.taskId}:v${claim.version}:${subtask.key}`;
      const record = delegationByKey.get(expectedKey);
      const expectedChildId = delegated.children[subtask.key];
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
      const actualDeps = (await tasks.dependencies(expectedChildId, 1))
        .map(dep => dep.taskId)
        .sort();
      if (
        expectedUpstreams.length !== subtask.needs.length
        || actualDeps.length !== expectedUpstreams.length
        || actualDeps.some((id, idx) => id !== expectedUpstreams[idx])
      ) {
        throw new Error(`验收失败：子任务 ${subtask.key} 的跨任务依赖与拆解计划不一致。`);
      }
      subtaskReceipts.push({
        key: subtask.key,
        title: subtask.title,
        workflow: subtask.workflow,
        taskId: expectedChildId,
        needs: [...subtask.needs],
        upstreamTaskIds: expectedUpstreams,
      });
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
      checks: ['委派深度', '路由决策摘要', '子任务DAG无环', '人工审批门禁', '委派记录核对', '共享上下文回执', '产物哈希'],
    };
  };

  return new Map<string, Capability>([
    ['agent.lead-orchestrate.decompose', decompose],
    ['agent.lead-orchestrate.delegate', delegate],
    ['agent.lead-orchestrate.verify', verify],
  ]);
}
