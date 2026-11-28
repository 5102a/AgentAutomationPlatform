import { CODE_DELIVERY } from '../../delivery/protocol.ts';
import type { FastifyInstance } from 'fastify';
import type { JsonObject } from '@aap/core';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import {
  decisionBody, goalBody, replanBody, submitBody, uuid, workflowInput, type Replan, type Submit,
} from '../../contracts.ts';
import type {
  ApprovalDecisionRequest, ApprovalView, DecisionInboxView, RerunOutcomeView, RerunPlanView,
  RoutingDecisionView, SharedContextView, TaskDecision, TaskDelegationEdge, TaskStep,
  TaskTreeNode, TaskTreeView, TraceTreeOptions, TraceTreeSnapshotView, WriteSharedContextRequest,
} from '@aap/sdk';
import { TASK_ID_PREFIX_PATTERN } from '@aap/sdk';
import type { ApprovalRecord } from '../../postgres/approvals.ts';
import { ContextAccessDenied, ContextMissing, type SharedContextRecord } from '../../postgres/context.ts';
import { TaskConflict, TaskMissing } from '../../postgres/tasks.ts';
import { advanceLeadApprovalStep, LEAD_ORCHESTRATE_WORKFLOW_ID } from '../../orchestration/lead.ts';
import { MAX_TRACE_DEPTH, MAX_TRACE_NODES } from '../../postgres/trace-tree.ts';
import { ROUTING_PROFILE_IDS, ROUTING_TIERS } from '../../orchestration/router.ts';
import { artifactExtension, artifactFile, fileSha256 } from '../../artifacts.ts';
import {
  hasSqlState, isPlainObject, isoString, noStore, prefix, type ApiContext,
} from './shared.ts';

// ---------------------------------------------------------------------------
// M7 Wave 2A：任务内核的 HTTP 读写面（派单、详情、树、上下文、审批、收件箱、
// 重规划、重跑、路由决策、Trace 钻取与验收决定）。
//
// 这一组保持既有的「本机同源浏览器或 `x-aap-client: sdk`」语义，**不**挂高危凭据：
// 它们是平台常规作业，而不是「一次点击改变生产放行行为」的运维动作。高危动作只在
// `optimizer.ts` 里单独守（见 `denyOps`）。
// ---------------------------------------------------------------------------

const idParams = Type.Object({ id: uuid });
const idPrefixParams = Type.Object({ idPrefix: Type.String({ pattern: TASK_ID_PREFIX_PATTERN }) });
const escalationBody = Type.Object({
  questionId: uuid, version: Type.Integer({ minimum: 1 }),
  answer: Type.String({ minLength: 1, maxLength: 8000, pattern: '\\S' }), goal: Type.Optional(goalBody),
}, { additionalProperties: false });
const approvalIdParams = Type.Object({ id: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }) });
const taskContextItemParams = Type.Object({
  id: uuid,
  contextId: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
});
const taskContextsQuery = Type.Object({
  projectId: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
  scope: Type.Optional(Type.Union([Type.Literal('task'), Type.Literal('project')])),
  scopeId: Type.Optional(Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' })),
  key: Type.Optional(Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' })),
  latestOnly: Type.Optional(Type.Union([Type.Literal('true'), Type.Literal('false')])),
  contextId: Type.Optional(Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' })),
}, { additionalProperties: false });
const taskContextSingleQuery = Type.Object({
  projectId: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
}, { additionalProperties: false });
const writeContextBody = Type.Object({
  scope: Type.Union([Type.Literal('task'), Type.Literal('project')]),
  scopeId: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
  projectId: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
  key: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
  authorTaskId: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }), Type.Null()])),
  payload: workflowInput,
  visibility: Type.Optional(Type.Union([Type.Literal('scoped'), Type.Literal('project_shared')])),
}, { additionalProperties: false });
const approvalsQuery = Type.Object({
  status: Type.Optional(Type.Union([Type.Literal('pending'), Type.Literal('all')])),
  taskId: Type.Optional(Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' })),
}, { additionalProperties: false });
const approvalDecisionBody = Type.Object({
  decision: Type.Union([Type.Literal('approved'), Type.Literal('rejected'), Type.Literal('cancelled')]),
  decisionBy: Type.Optional(Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' })),
  decisionNote: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
}, { additionalProperties: false });
// 版本号上限与 `contracts.ts` 的 `version` 保持一致：1..999999。
// /rerun-plan 的 query 与 /rerun 的 body 必须接受同一合法范围。
const MAX_VERSION = 999_999;
const rerunPlanQuery = Type.Object({
  fromVersion: Type.Optional(Type.String({ pattern: `^[1-9][0-9]{0,5}$` })),
}, { additionalProperties: false });
const rerunTriggerBody = Type.Object({
  fromVersion: Type.Integer({ minimum: 1, maximum: MAX_VERSION }),
}, { additionalProperties: false });
const routingQuery = Type.Object({
  projectId: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
}, { additionalProperties: false });
// 取消请求体整体可选：`POST /tasks/:id/cancel` 不带 body 也必须可用。
// `Type.Union([..., Type.Null()])` 是 Fastify 下「可以没有 body」的写法（实测省略
// Content-Type 时 body 解析为 null）；不是可空字段——`reason` 缺省才是空。
const cancelBody = Type.Object({
  reason: Type.Optional(Type.String({ maxLength: 2000 })),
}, { additionalProperties: false });
const cancelTaskBody = Type.Union([cancelBody, Type.Null()]);
const traceTreeQuery = Type.Object({
  maxDepth: Type.Optional(Type.String({ pattern: '^[1-9][0-9]{0,3}$' })),
  maxNodes: Type.Optional(Type.String({ pattern: '^[1-9][0-9]{0,4}$' })),
  includeInput: Type.Optional(Type.Union([
    Type.Literal('true'),
    Type.Literal('false'),
    Type.Literal('1'),
    Type.Literal('0'),
  ])),
}, { additionalProperties: false });

type TaskContextsQuery = Static<typeof taskContextsQuery>;
type ApprovalsQuery = Static<typeof approvalsQuery>;

const MAX_TREE_DEPTH = 10;
const FORBIDDEN_CONTEXT_KEYS = ['_private', 'scratchpad'] as const;

// Trace 钻取的深度与节点上限直接取自仓储层常量（MAX_TRACE_DEPTH / MAX_TRACE_NODES），
// 不在 HTTP 层另写一份数字。两处各写一份时，边界放行的入参会落到仓储层抛错，
// 表现为中段 500 而不是入参错误 400（v12 Wave 2 P0-5）。
const TRACE_MAX_DEPTH_LIMIT = MAX_TRACE_DEPTH;
const TRACE_MAX_NODE_LIMIT = MAX_TRACE_NODES;

function asContextView(record: SharedContextRecord): SharedContextView {
  return {
    id: record.id,
    scope: record.scope,
    scopeId: record.scopeId,
    projectId: record.projectId,
    key: record.key,
    version: record.version,
    authorTaskId: record.authorTaskId,
    payload: record.payload as JsonObject,
    visibility: record.visibility,
    createdAt: record.createdAt,
  };
}

function asApprovalView(record: ApprovalRecord): ApprovalView {
  return {
    id: record.id,
    idempotencyKey: record.idempotencyKey,
    taskId: record.taskId,
    taskVersion: record.taskVersion,
    kind: record.kind,
    title: record.title,
    reason: record.reason,
    payload: record.payload as JsonObject,
    status: record.status,
    decisionBy: record.decisionBy,
    decisionNote: record.decisionNote,
    decidedAt: record.decidedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isProfileId(value: unknown): value is RoutingDecisionView['profile'] {
  return typeof value === 'string' && (ROUTING_PROFILE_IDS as readonly string[]).includes(value);
}

function isModelTier(value: unknown): boolean {
  return typeof value === 'string' && (ROUTING_TIERS as readonly string[]).includes(value);
}

function isRoutedSubtask(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return isNonEmptyText(value.key)
    && isProfileId(value.profile)
    && isModelTier(value.modelTier)
    && isNonEmptyText(value.rule)
    && isFiniteNonNegative(value.estimatedCostMinor)
    && isFiniteNonNegative(value.estimatedSteps)
    && isFiniteNonNegative(value.requiredDepth)
    && Array.isArray(value.rejected)
    && value.rejected.every(rejected =>
      isPlainObject(rejected) && isProfileId(rejected.profile) && isNonEmptyText(rejected.reason));
}

/**
 * 把共享上下文里的 `routing_decision` 记录校验并映射为对外契约视图。
 *
 * 历史记录可能来自旧版本或人工写入，因此这里按 `lead-routing-decision-v1` 的
 * 基本结构逐字段核对，绝不把存储内容盲转型后直接返回；不符合契约即 409。
 */
function routingDecisionOf(
  record: SharedContextRecord,
  taskVersion: number,
): Omit<RoutingDecisionView, 'projectId' | 'contextId' | 'contextVersion' | 'createdAt'> {
  const payload = record.payload;
  const invalid = (detail: string): never => {
    throw new TaskConflict(
      `任务 ${record.scopeId} 的路由决策记录 ${record.id} 不符合 lead-routing-decision-v1 契约：${detail}`,
    );
  };
  if (!isPlainObject(payload)) return invalid('payload 必须是 JSON 对象。');
  if (payload.schema !== 'lead-routing-decision-v1') return invalid('schema 必须为 lead-routing-decision-v1。');
  if (!isNonEmptyText(payload.planKey)) return invalid('planKey 必须是非空字符串。');
  if (!isNonEmptyText(payload.rootTaskId)) return invalid('rootTaskId 必须是非空字符串。');
  if (!isNonEmptyText(payload.taskId)) return invalid('taskId 必须是非空字符串。');
  if (!isProfileId(payload.profile)) return invalid('profile 必须是 economy、balanced 或 deep 之一。');
  if (!isNonEmptyText(payload.rule)) return invalid('rule 必须是非空字符串。');
  if (!isFiniteNonNegative(payload.totalCostMinor)) return invalid('totalCostMinor 必须是有限非负数。');
  if (!isFiniteNonNegative(payload.totalSteps)) return invalid('totalSteps 必须是有限非负数。');
  if (!isNonEmptyText(payload.decisionDigest)) return invalid('decisionDigest 必须是非空字符串。');
  const taskVersionOfPayload = payload.taskVersion === undefined ? taskVersion : payload.taskVersion;
  if (!Number.isSafeInteger(taskVersionOfPayload) || (taskVersionOfPayload as number) < 1) {
    return invalid('taskVersion 必须是大于等于 1 的整数。');
  }
  if (!Array.isArray(payload.subtasks)) return invalid('subtasks 必须是数组。');
  if (!payload.subtasks.every(isRoutedSubtask)) return invalid('subtasks 的每一项都必须包含合法的路由字段。');
  return {
    planKey: payload.planKey,
    rootTaskId: payload.rootTaskId,
    taskId: payload.taskId,
    taskVersion: taskVersionOfPayload as number,
    profile: payload.profile,
    rule: payload.rule,
    totalCostMinor: payload.totalCostMinor,
    totalSteps: payload.totalSteps,
    decisionDigest: payload.decisionDigest,
    subtasks: payload.subtasks as RoutingDecisionView['subtasks'],
  };
}

function assertValidContextPayload(payload: unknown): boolean {
  if (!isPlainObject(payload)) return false;
  for (const forbidden of FORBIDDEN_CONTEXT_KEYS) {
    if (Object.hasOwn(payload, forbidden)) {
      throw new ContextAccessDenied(`共享上下文 payload 严禁包含顶层私有草稿字段 ${forbidden}。`);
    }
  }
  const seen = new Set<object>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      if (seen.has(value)) return;
      seen.add(value);
      for (const item of value) walk(item);
      seen.delete(value);
      return;
    }
    if (isPlainObject(value)) {
      if (seen.has(value)) return;
      if (Object.hasOwn(value, 'privateDraft') && value.privateDraft === true) {
        throw new ContextAccessDenied('共享上下文严禁写入包含 privateDraft: true 的私有草稿。');
      }
      seen.add(value);
      for (const item of Object.values(value)) walk(item);
      seen.delete(value);
    }
  };
  walk(payload);
  return true;
}

/**
 * 是否有验收失败证据：任何当前版本的必需步骤未完成、或被标成 `failed`，
 * 都说明这条任务没有干净地验收通过。
 *
 * `verificationPassed` 曾被硬编码为 `true`，于是策略里的 `requireCleanVerification`
 * 成了死配置——步骤失败的任务照样能自动交付（v12 Wave 2 P1-2）。这里改为从真实
 * 步骤回执推导：只认当前版本的步骤，`superseded` 是被重规划替换掉的旧尝试，
 * 不参与判定；保留下来的就要求全部 `done` 且 `error` 为空。
 */
export function stepsVerified(steps: readonly TaskStep[], version: number): boolean {
  const current = steps.filter(step => step.version === version && step.status !== 'superseded');
  if (current.length === 0) return false;
  return current.every(step => step.status === 'done' && (step.error === null || step.error === ''));
}

async function buildTaskTreeNode(
  tasks: ApiContext['tasks'],
  taskId: string,
  delegation: TaskDelegationEdge | null,
  visited: Set<string>,
  depth: number,
): Promise<{ node: TaskTreeNode; totalTasks: number; maxDepth: number }> {
  visited.add(taskId);
  const detail = await tasks.snapshot(taskId);
  const [dependencies, delegations] = await Promise.all([
    tasks.dependencies(taskId, detail.task.version),
    tasks.delegations(taskId),
  ]);
  const children: TaskTreeNode[] = [];
  let totalTasks = 1;
  let maxDepth = depth;
  if (depth < MAX_TREE_DEPTH) {
    for (const edge of delegations) {
      if (visited.has(edge.childTaskId)) continue;
      const edgeView: TaskDelegationEdge = {
        key: edge.key,
        childTaskId: edge.childTaskId,
        parentVersion: edge.parentVersion,
        parentStepId: edge.parentStepId,
        attempt: edge.attempt,
        at: isoString(edge.at as Date | string),
      };
      const childResult = await buildTaskTreeNode(tasks, edge.childTaskId, edgeView, visited, depth + 1);
      children.push(childResult.node);
      totalTasks += childResult.totalTasks;
      if (childResult.maxDepth > maxDepth) maxDepth = childResult.maxDepth;
    }
  }
  const node: TaskTreeNode = {
    task: detail.task,
    delivery: detail.delivery,
    steps: detail.steps,
    dependencies,
    delegation,
    children,
  };
  return { node, totalTasks, maxDepth };
}

export function registerTaskRoutes(app: FastifyInstance, context: ApiContext): void {
  const { tasks, registry, contexts, approvals, rerun, traceTree, options } = context;

  app.get<{ Querystring: { archived?: 'exclude' | 'include' | 'only' } }>(`${prefix}/tasks`, {
    schema: {
      querystring: Type.Object({
        archived: Type.Optional(Type.Union([
          Type.Literal('exclude'),
          Type.Literal('include'),
          Type.Literal('only'),
        ])),
      }, { additionalProperties: false }),
    },
  }, async (request, reply) => noStore(reply).send(
    await tasks.list(request.query.archived ? { archived: request.query.archived } : {}),
  ));
  app.get<{ Params: Static<typeof idPrefixParams> }>(`${prefix}/tasks/by-prefix/:idPrefix`, {
    schema: { params: idPrefixParams },
  }, async (request, reply) => noStore(reply).send(await tasks.findByIdPrefix(request.params.idPrefix)));
  app.post<{ Body: Submit }>(`${prefix}/tasks`, { schema: { body: submitBody } }, async (request, reply) => {
    const selected = registry.get(request.body.workflow);
    if (!selected) return reply.code(400).send({ message: '当前服务未注册该工作流。' });
    if (!selected.accepts(request.body.input)) {
      return reply.code(400).send({ message: '请求参数或内容格式无效。' });
    }
    const key = request.headers['idempotency-key'];
    if (!Check(uuid, key)) return reply.code(400).send({ message: '派单缺少有效的 Idempotency-Key。' });
    if ((selected.key === CODE_DELIVERY || selected.flow.snapshot) && !request.body.goal) {
      return reply.code(400).send({ message: '代码交付需要任务目标和验收标准。' });
    }
    const input = selected.prepare?.(request.body.input) ?? request.body.input;
    const task = await tasks.submit(key, { title: request.body.title, input, goal: request.body.goal }, selected.flow);
    return reply.code(task.created ? 201 : 200).send({ id: task.id });
  });
  app.get<{ Params: { id: string } }>(`${prefix}/tasks/:id`, { schema: { params: idParams } },
    async (request, reply) => noStore(reply).send(await tasks.snapshot(request.params.id)));

  app.post<{ Params: { id: string }; Body: Static<typeof escalationBody> }>(`${prefix}/tasks/:id/respond`, {
    schema: { params: idParams, body: escalationBody },
  }, async (request, reply) => {
    const { questionId, version, answer, goal } = request.body;
    await tasks.answerDelivery(request.params.id, questionId, version, answer, goal);
    return noStore(reply).send(await tasks.snapshot(request.params.id));
  });

  app.get<{ Params: { id: string } }>(`${prefix}/tasks/:id/tree`, { schema: { params: idParams } },
    async (request, reply) => {
      const { node, totalTasks, maxDepth } = await buildTaskTreeNode(tasks, request.params.id, null, new Set(), 0);
      const delegations = node.children
        .map(child => child.delegation)
        .filter((item): item is TaskDelegationEdge => item !== null);
      const view: TaskTreeView = {
        root: node,
        task: node.task,
        dependencies: node.dependencies,
        delegations,
        children: node.children,
        totalTasks,
        maxDepth,
      };
      return noStore(reply).send(view);
    });

  app.get<{ Params: { id: string }; Querystring: TaskContextsQuery }>(`${prefix}/tasks/:id/contexts`, {
    schema: { params: idParams, querystring: taskContextsQuery },
  }, async (request, reply) => {
    const detail = await tasks.snapshot(request.params.id);
    const deps = await tasks.dependencies(request.params.id, detail.task.version);
    const principal = {
      taskId: request.params.id,
      projectId: request.query.projectId.trim(),
      authorizedUpstreamTaskIds: deps.map(dep => dep.taskId),
    };
    if (request.query.contextId !== undefined) {
      const record = await contexts.assertCanReadContext(principal, request.query.contextId.trim());
      return noStore(reply).send([asContextView(record)]);
    }
    const records = await contexts.readAuthorizedContexts(principal, {
      ...(request.query.scope !== undefined ? { scope: request.query.scope } : {}),
      ...(request.query.scopeId !== undefined ? { scopeId: request.query.scopeId.trim() } : {}),
      ...(request.query.key !== undefined ? { key: request.query.key.trim() } : {}),
      ...(request.query.latestOnly !== undefined ? { latestOnly: request.query.latestOnly === 'true' } : {}),
    });
    return noStore(reply).send(records.map(asContextView));
  });

  app.get<{ Params: { id: string; contextId: string }; Querystring: { projectId: string } }>(
    `${prefix}/tasks/:id/contexts/:contextId`,
    { schema: { params: taskContextItemParams, querystring: taskContextSingleQuery } },
    async (request, reply) => {
      const detail = await tasks.snapshot(request.params.id);
      const deps = await tasks.dependencies(request.params.id, detail.task.version);
      const record = await contexts.assertCanReadContext(
        {
          taskId: request.params.id,
          projectId: request.query.projectId.trim(),
          authorizedUpstreamTaskIds: deps.map(dep => dep.taskId),
        },
        request.params.contextId.trim(),
      );
      return noStore(reply).send(asContextView(record));
    },
  );

  app.post<{ Body: WriteSharedContextRequest }>(`${prefix}/contexts`, {
    schema: { body: writeContextBody },
  }, async (request, reply) => {
    if (!assertValidContextPayload(request.body.payload)) {
      return reply.code(400).send({ message: '共享上下文 payload 必须是纯 JSON 对象。' });
    }
    if (request.body.scope === 'project' && request.body.scopeId.trim() !== request.body.projectId.trim()) {
      return reply.code(400).send({ message: '项目级共享上下文的 scopeId 必须与 projectId 一致。' });
    }
    try {
      const record = await contexts.writeContext({
        scope: request.body.scope,
        scopeId: request.body.scopeId.trim(),
        projectId: request.body.projectId.trim(),
        key: request.body.key.trim(),
        authorTaskId: request.body.authorTaskId ?? null,
        payload: request.body.payload,
        ...(request.body.visibility !== undefined ? { visibility: request.body.visibility } : {}),
      });
      return reply.code(201).header('cache-control', 'no-store').send(asContextView(record));
    } catch (error) {
      if (error instanceof ContextAccessDenied) throw error;
      if (error instanceof Error && !hasSqlState(error)) {
        return reply.code(400).send({ message: error.message });
      }
      throw error;
    }
  });

  app.get<{ Querystring: ApprovalsQuery }>(`${prefix}/approvals`, {
    schema: { querystring: approvalsQuery },
  }, async (request, reply) => {
    let items: ApprovalView[];
    if (request.query.taskId !== undefined) {
      items = (await approvals.listByTask(request.query.taskId.trim())).map(asApprovalView);
    } else if (request.query.status === 'pending') {
      items = (await approvals.listPending()).map(asApprovalView);
    } else {
      // 收件箱「全部」读取走仓储（`PgApprovals.listForInbox`）：待办优先、`created_at`
      // 倒序、`id` 稳定尾键与 200 条上界都锁在仓储里，本层只做投影。
      items = (await approvals.listForInbox()).map(asApprovalView);
    }
    return noStore(reply).send(items);
  });

  app.post<{ Params: { id: string }; Body: ApprovalDecisionRequest }>(`${prefix}/approvals/:id/decision`, {
    schema: { params: approvalIdParams, body: approvalDecisionBody },
  }, async (request, reply) => {
    const record = await approvals.decideApproval(request.params.id.trim(), {
      status: request.body.decision,
      decisionBy: request.body.decisionBy?.trim() || 'operator',
      decisionNote: request.body.decisionNote ?? null,
    });
    // 树状编排审批门禁：批准后必须由服务端把主任务推进到可重入的新计划版本，
    // 否则 Worker 释放租约后无人续跑，任务会永久停在被审批阻断的状态。
    //
    // 只有「direction」审批才携带编排门禁语义；其它类型（例如后续的发布类审批）
    // 批准后不改动任务版本。续跑只用审批记录自身的 taskId，不信任请求体。
    if (record.status === 'approved' && record.kind === 'direction') {
      // 该任务若不是树状编排工作流，则不是编排门禁，保持既有行为。
      // 用 TaskMissing 兜底：审批绑定的任务已被清理时只保留审批结果，不制造 500。
      const detail = await tasks.snapshot(record.taskId).catch(error => {
        if (error instanceof TaskMissing) return null;
        throw error;
      });
      if (detail && detail.task.workflow === LEAD_ORCHESTRATE_WORKFLOW_ID) {
        // 幂等：重复提交同一批准时任务早已越过签发版本，此时不改动版本。
        if (detail.task.status !== 'delivered' && detail.task.version <= record.taskVersion) {
          await advanceLeadApprovalStep(tasks, approvals, record.taskId);
        }
      }
    }
    return noStore(reply).send(asApprovalView(record));
  });

  app.get(`${prefix}/inbox`, async (_, reply) => {
    const [pendingApprovals, pendingReviews] = await Promise.all([
      approvals.listPending(),
      tasks.listReview(),
    ]);
    const inbox: DecisionInboxView = {
      generatedAt: new Date().toISOString(),
      pendingApprovals: pendingApprovals.map(asApprovalView),
      pendingReviews,
      totalPending: pendingApprovals.length + pendingReviews.length,
    };
    return noStore(reply).send(inbox);
  });

  app.post<{ Params: { id: string }; Body: Replan }>(`${prefix}/tasks/:id/replan`, {
    schema: { params: idParams, body: replanBody },
  }, async request => {
    const detail = await tasks.snapshot(request.params.id);
    const current = detail.task.workflow;
    if (current === CODE_DELIVERY || detail.workflowSnapshotId) throw new TaskConflict('代码交付任务通过上升答复修改目标版本。');
    const selected = registry.get(current);
    if (!selected) throw new TaskConflict('当前服务未注册该工作流。');
    if (!selected.accepts(request.body.input)) throw new TaskConflict('请求参数或内容格式无效。');
    return {
      version: await tasks.replan(request.params.id, request.body.version, selected.flow,
        old => selected.prepare?.(request.body.input, old) ?? request.body.input, undefined, request.body.goal),
    };
  });

  app.get<{ Params: { id: string }; Querystring: { fromVersion?: string } }>(
    `${prefix}/tasks/:id/rerun-plan`,
    { schema: { params: idParams, querystring: rerunPlanQuery } },
    async (request, reply) => {
      const detail = await tasks.snapshot(request.params.id);
      const fromVersion = request.query.fromVersion !== undefined
        ? Number(request.query.fromVersion)
        : detail.task.version;
      const plan = await rerun.planDownstream(request.params.id, fromVersion);
      const view: RerunPlanView = {
        taskId: plan.taskId,
        fromVersion: plan.fromVersion,
        items: plan.items.map(item => ({
          taskId: item.taskId,
          version: item.version,
          bindsVersion: item.bindsVersion,
          depth: item.depth,
        })),
      };
      return noStore(reply).send(view);
    },
  );

  app.post<{ Params: { id: string }; Body: { fromVersion: number } }>(
    `${prefix}/tasks/:id/rerun`,
    { schema: { params: idParams, body: rerunTriggerBody } },
    async (request, reply) => {
      const outcome = await rerun.recomputeDownstream(request.params.id, request.body.fromVersion);
      const view: RerunOutcomeView = {
        taskId: outcome.taskId,
        fromVersion: outcome.fromVersion,
        planned: outcome.planned.map(item => ({ ...item })),
        rerun: outcome.rerun.map(item => ({ ...item })),
        skipped: outcome.skipped.map(item => ({ ...item })),
      };
      return noStore(reply).send(view);
    },
  );

  app.get<{ Params: { id: string }; Querystring: { projectId: string } }>(
    `${prefix}/tasks/:id/routing`,
    { schema: { params: idParams, querystring: routingQuery } },
    async (request, reply) => {
      const detail = await tasks.snapshot(request.params.id);
      const deps = await tasks.dependencies(request.params.id, detail.task.version);
      const records = await contexts.readAuthorizedContexts(
        {
          taskId: request.params.id,
          projectId: request.query.projectId.trim(),
          authorizedUpstreamTaskIds: deps.map(dep => dep.taskId),
        },
        {
          scope: 'task',
          scopeId: request.params.id,
          key: 'routing_decision',
          latestOnly: true,
        },
      );
      const latest = records[0];
      if (!latest) throw new ContextMissing('当前任务尚未记录路由决策。');
      const view: RoutingDecisionView = {
        ...routingDecisionOf(latest, detail.task.version),
        projectId: latest.projectId,
        contextId: latest.id,
        contextVersion: latest.version,
        createdAt: latest.createdAt,
      };
      return noStore(reply).send(view);
    },
  );

  // -------------------------------------------------------------------------
  // ③ 全链路 Trace 钻取（只读）
  //
  // 未注入仓储时返回 503：这类能力依赖既有账本与共享上下文，凭空编造空树只会
  // 让调用方误以为链路完整。任务不存在与非 UUID 都由仓储统一抛 TaskMissing → 404。
  // -------------------------------------------------------------------------
  app.get<{ Params: { id: string }; Querystring: { maxDepth?: string; maxNodes?: string; includeInput?: string } }>(
    `${prefix}/tasks/:id/trace-tree`,
    { schema: { params: idParams, querystring: traceTreeQuery } },
    async (request, reply) => {
      if (!traceTree) return reply.code(503).send({ message: '当前服务未装配 Trace 钻取仓储。' });
      const includeInput = request.query.includeInput === 'true' || request.query.includeInput === '1';
      const options: TraceTreeOptions = {
        ...(request.query.maxDepth !== undefined ? { maxDepth: Number(request.query.maxDepth) } : {}),
        ...(request.query.maxNodes !== undefined ? { maxNodes: Number(request.query.maxNodes) } : {}),
        ...(includeInput ? { includeInput: true } : {}),
      };
      if ((options.maxDepth ?? 1) > TRACE_MAX_DEPTH_LIMIT) {
        return reply.code(400).send({ message: `maxDepth 不能超过 ${TRACE_MAX_DEPTH_LIMIT}。` });
      }
      if ((options.maxNodes ?? 1) > TRACE_MAX_NODE_LIMIT) {
        return reply.code(400).send({ message: `maxNodes 不能超过 ${TRACE_MAX_NODE_LIMIT}。` });
      }
      // 响应体必须与 SDK 契约逐字段一致：`truncated` 与 `gaps` 原样透传，
      // 截断与缺口在上行过程中绝不丢失——否则调用方会把受控子集当成完整链路。
      const snapshot: TraceTreeSnapshotView = await traceTree.readTraceTree(request.params.id, options);
      return noStore(reply).send(snapshot);
    },
  );

  app.post<{ Params: { id: string }; Body: TaskDecision }>(`${prefix}/tasks/:id/decision`, {
    schema: { params: idParams, body: decisionBody },
  }, async request => {
    if (request.body.decision === 'accept') {
      const receipt = await tasks.artifact(request.params.id, request.body.version);
      if (!receipt || receipt.sha256 !== request.body.sha256) {
        throw new TaskConflict('决定必须绑定当前待验收产物。');
      }
      const file = await artifactFile(options.artifactDir, receipt.artifactId,
        artifactExtension(receipt.workflow));
      const actual = file ? await fileSha256(file.path).catch(() => null) : null;
      if (actual !== receipt.sha256) throw new TaskConflict('交付文件缺失或发生变化，需重新生成并验收。');
    }
    return { status: await tasks.decide(request.params.id, request.body) };
  });

  app.post<{ Params: { id: string }; Body: Static<typeof cancelTaskBody> }>(`${prefix}/tasks/:id/cancel`, {
    schema: { params: idParams, body: cancelTaskBody },
  }, async (request, reply) =>
    noStore(reply).send(await tasks.cancelTask(request.params.id, request.body?.reason)));

  app.post<{ Params: { id: string } }>(`${prefix}/tasks/:id/archive`, {
    schema: { params: idParams },
  }, async request => tasks.archiveTask(request.params.id));

  app.post<{ Params: { id: string } }>(`${prefix}/tasks/:id/unarchive`, {
    schema: { params: idParams },
  }, async request => tasks.unarchiveTask(request.params.id));

  app.delete<{ Params: { id: string } }>(`${prefix}/tasks/:id`, {
    schema: { params: idParams },
  }, async request => tasks.deleteTask(request.params.id));

  app.get<{ Params: { id: string; version: string } }>(`${prefix}/tasks/:id/preview/:version`, {
    schema: { params: Type.Object({ id: uuid, version: Type.String({ pattern: '^[1-9][0-9]{0,5}$' }) }) },
  }, async (request, reply) => {
    const accepted = await tasks.artifact(request.params.id, Number(request.params.version));
    if (!accepted) throw new TaskMissing('当前任务没有这版可预览的交付物。');
    // The persisted workflow fixes the extension; never pick another same-id file.
    const file = await artifactFile(options.artifactDir, accepted.artifactId,
      artifactExtension(accepted.workflow));
    if (!file) throw new TaskMissing('产物文件已不可用。');
    const actual = await fileSha256(file.path).catch(() => null);
    if (actual !== accepted.sha256) {
      throw new TaskConflict('产物文件与当前验收回执不一致，需重新生成并验收。');
    }
    // Reject any unexpected resolved name before it reaches the static root.
    if (file.name !== `${accepted.artifactId}.${file.extension}`) {
      throw new TaskMissing('产物文件已不可用。');
    }
    const type = file.extension === 'json' ? 'application/json; charset=utf-8' : 'video/mp4';
    return reply.header('cache-control', 'no-store').type(type).sendFile(file.name, options.artifactDir, { cacheControl: false });
  });
}
