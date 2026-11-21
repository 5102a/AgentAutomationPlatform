import fastify, { type FastifyReply } from 'fastify';
import type { JsonObject } from '@aap/core';
import fastifyStatic from '@fastify/static';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import {
  clipInput, decisionBody, jsonlInput, replanBody, submitBody, uuid, workflowInput, type Replan, type Submit,
} from '../contracts.ts';
import type {
  ApprovalDecisionRequest, ApprovalView, DecisionInboxView, RerunOutcomeView, RerunPlanView,
  RoutingDecisionView, SharedContextView, TaskDecision, TaskDelegationEdge, TaskSummary,
  TaskTreeNode, TaskTreeView, WriteSharedContextRequest,
} from '@aap/sdk';
import type { Source } from '../mv/source.ts';
import { artifactExtension, artifactFile, fileSha256 } from '../artifacts.ts';
import { readRsi } from '../rsi/store.ts';
import { continuousWorkOrders } from '../rsi/continuous.ts';
import { readObservability } from './observability.ts';
import { PgRoadmap } from '../rsi/roadmap.ts';
import { mvWorkflow } from '../mv/workflow.ts';
import { acceptsJsonlInput, jsonlWorkflow } from '../local/workflow.ts';
import { acceptsLlmBriefInput, llmBriefInput, llmBriefWorkflow } from '../local/llm-workflow.ts';
import {
  acceptsLeadOrchestrateInput, advanceLeadApprovalStep, LEAD_ORCHESTRATE_WORKFLOW_ID,
  leadOrchestrateInput, leadOrchestrateWorkflow,
} from '../orchestration/lead.ts';
import {
  ApprovalConflict, ApprovalMissing, PgApprovals, type ApprovalKind, type ApprovalRecord, type ApprovalStatus,
} from '../postgres/approvals.ts';
import {
  ContextAccessDenied, ContextMissing, PgSharedContext, type SharedContextRecord,
} from '../postgres/context.ts';
import { PgRerun } from '../postgres/rerun.ts';
import { PgTasks, TaskConflict, TaskMissing, type Workflow } from '../postgres/tasks.ts';

const idParams = Type.Object({ id: uuid });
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

type TaskContextsQuery = Static<typeof taskContextsQuery>;
type ApprovalsQuery = Static<typeof approvalsQuery>;

const prefix = '/api/v1';
const MAX_TREE_DEPTH = 10;
const FORBIDDEN_CONTEXT_KEYS = ['_private', 'scratchpad'] as const;

export interface RegisteredWorkflow {
  readonly title: string;
  readonly inputSchema: object;
  readonly flow: Workflow;
  readonly accepts: (input: unknown) => boolean;
  readonly prepare?: (input: JsonObject, previous?: JsonObject) => JsonObject;
}

function isoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const ROUTING_PROFILES = ['economy', 'balanced', 'deep'] as const;
const ROUTING_MODEL_TIERS = ['light', 'standard', 'frontier'] as const;

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isProfileId(value: unknown): value is RoutingDecisionView['profile'] {
  return typeof value === 'string' && (ROUTING_PROFILES as readonly string[]).includes(value);
}

function isModelTier(value: unknown): boolean {
  return typeof value === 'string' && (ROUTING_MODEL_TIERS as readonly string[]).includes(value);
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

function hasSqlState(error: unknown): boolean {
  return Boolean(
    error && typeof error === 'object' && 'code' in error &&
    typeof (error as { code?: unknown }).code === 'string' &&
    /^[0-9A-Z]{5}$/.test((error as { code: string }).code),
  );
}

async function buildTaskTreeNode(
  tasks: PgTasks,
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

async function listAllApprovals(approvals: PgApprovals): Promise<ApprovalView[]> {
  interface ApprovalRow {
    id: string;
    idempotency_key: string;
    task_id: string;
    task_version: number;
    kind: ApprovalKind;
    title: string;
    reason: string;
    payload: JsonObject;
    status: ApprovalStatus;
    decision_by: string | null;
    decision_note: string | null;
    decided_at: Date | string | null;
    created_at: Date | string;
    updated_at: Date | string;
  }
  const { rows } = await approvals.pool.query<ApprovalRow>(`
    SELECT *
    FROM approval_requests
    ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC, id ASC
    LIMIT 200
  `);
  return rows.map(row => ({
    id: row.id,
    idempotencyKey: row.idempotency_key,
    taskId: row.task_id,
    taskVersion: row.task_version,
    kind: row.kind,
    title: row.title,
    reason: row.reason,
    payload: row.payload,
    status: row.status,
    decisionBy: row.decision_by,
    decisionNote: row.decision_note,
    decidedAt: row.decided_at === null ? null : isoString(row.decided_at),
    createdAt: isoString(row.created_at),
    updatedAt: isoString(row.updated_at),
  }));
}

async function listReviewTasks(tasks: PgTasks): Promise<TaskSummary[]> {
  const { rows } = await tasks.pool.query<Omit<TaskSummary, 'updatedAt'> & { updatedAt: Date | string }>(`
    SELECT t.id, t.title, t.workflow, t.status, t.version, p.input, p.goal, t.updated_at AS "updatedAt"
    FROM tasks t JOIN plans p ON p.task_id=t.id AND p.version=t.version
    WHERE t.status='review'
    ORDER BY t.updated_at DESC, t.id
    LIMIT 100
  `);
  return rows.map(row => ({
    ...row,
    updatedAt: isoString(row.updatedAt),
  }));
}

export async function createApi(tasks: PgTasks, source: Source | null, options: {
  port: number; artifactDir: string; uiDir: string;
  workflows?: readonly RegisteredWorkflow[];
  contexts?: PgSharedContext;
  approvals?: PgApprovals;
  rerun?: PgRerun;
}) {
  const authority = `127.0.0.1:${options.port}`;
  const origin = `http://${authority}`;
  // 发行启动器注入已验证的发行 SHA；未设活动发行时保持为空，不伪造版本。
  const releaseSha = typeof process.env.AAP_RELEASE_SHA === 'string' &&
    /^[a-f0-9]{40}$/.test(process.env.AAP_RELEASE_SHA) ? process.env.AAP_RELEASE_SHA : null;
  const workflow = mvWorkflow();
  const summary = jsonlWorkflow();
  const llmBrief = llmBriefWorkflow();
  const leadOrchestrate = leadOrchestrateWorkflow();
  const contexts = options.contexts ?? new PgSharedContext(tasks.pool);
  const approvals = options.approvals ?? new PgApprovals(tasks.pool);
  const rerun = options.rerun ?? new PgRerun(tasks.pool, tasks);
  // The ACP workflow is only registered when a confirmed source is configured.
  // A machine without AAP_ACP_RUN_ROOT still serves the non-ACP workflows.
  const workflows: RegisteredWorkflow[] = [
    ...(source ? [{
      title: 'ACP 短片', inputSchema: clipInput, flow: workflow,
      accepts: (input: unknown) => Check(clipInput, input),
      prepare: (input: JsonObject, previous?: JsonObject) => {
        if (previous && previous.sourceRef !== source.sourceRef) throw new TaskConflict('原计划冻结的 ACP 母片不可用。');
        return { targetSeconds: input.targetSeconds, sourceRef: source.sourceRef };
      },
    }] : []),
    { title: '本地 JSON 行汇总', inputSchema: jsonlInput, flow: summary, accepts: acceptsJsonlInput },
    { title: '受控 LLM 摘要', inputSchema: llmBriefInput, flow: llmBrief, accepts: acceptsLlmBriefInput },
    {
      title: '主 Agent 树状编排', inputSchema: leadOrchestrateInput, flow: leadOrchestrate,
      accepts: acceptsLeadOrchestrateInput,
    },
    ...(options.workflows ?? []),
  ];
  const registry = new Map(workflows.map(item => [item.flow.key, item]));
  if (registry.size !== workflows.length) throw new Error('工作流注册 ID 重复。');
  const roadmap = new PgRoadmap(tasks.pool);
  const app = fastify({
    bodyLimit: 262144, logger: true,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      .header('content-security-policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
    if (request.headers.host !== authority) {
      return reply.code(403).send({ message: '请通过本机工作台地址访问。' });
    }
    const caller = request.headers.origin;
    const localSdk = caller === undefined && request.headers['x-aap-client'] === 'sdk';
    if (request.method === 'POST' && caller !== origin && !localSdk) {
      return reply.code(403).send({ message: '写入请求须来自本机工作台或 SDK。' });
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof TaskConflict || error instanceof ApprovalConflict) {
      return reply.code(409).send({ message: error.message });
    }
    if (error instanceof TaskMissing || error instanceof ApprovalMissing || error instanceof ContextMissing) {
      return reply.code(404).send({ message: error.message });
    }
    if (error instanceof ContextAccessDenied) {
      return reply.code(403).send({ message: error.message });
    }
    if (error && typeof error === 'object' && 'statusCode' in error &&
        typeof error.statusCode === 'number' && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ message: '请求参数或内容格式无效。' });
    }
    request.log.error(error);
    return reply.code(500).send({ message: '服务暂时无法完成操作，请查看本机日志。' });
  });

  await app.register(fastifyStatic, { root: options.uiDir, index: false });
  app.get('/', async (_, reply) => reply.header('cache-control', 'no-store').sendFile('index.html'));
  app.get(`${prefix}/health`, async () => {
    const ready = await tasks.pool.query('SELECT 1 FROM schema_migrations WHERE version=2');
    if (!ready.rowCount) throw new Error('数据库需要先迁移。');
    return { ok: true, release: releaseSha };
  });
  // 只读版本回执：启动器用它确认实际运行的发行 SHA，与数据库身份无关。
  app.get(`${prefix}/version`, async (_, reply) =>
    reply.header('cache-control', 'no-store').send({ release: releaseSha }));
  app.get(`${prefix}/workbench`, async (_, reply) => reply.header('cache-control', 'no-store').send({
    workflow: workflow.key,
    source: source
      ? { title: source.title, aspect: source.aspect, confirmedAt: source.confirmedAt }
      : { title: '', aspect: '', confirmedAt: '' },
    tasks: await tasks.list(),
  }));

  app.get(`${prefix}/rsi`, async (_, reply) => reply.header('cache-control', 'no-store').send(await readRsi(tasks.pool)));
  app.get(`${prefix}/aap/improvements`, async (_, reply) =>
    reply.header('cache-control', 'no-store').send(await continuousWorkOrders(tasks.pool)));
  app.get(`${prefix}/aap/roadmap`, async (_, reply) => reply.header('cache-control', 'no-store').send(await roadmap.snapshot()));
  app.get(`${prefix}/observability`, async (_, reply) =>
    reply.header('cache-control', 'no-store').send(await readObservability(tasks.pool)));
  app.get(`${prefix}/workflows`, async () =>
    workflows.map(({ flow, title, inputSchema }) => ({ id: flow.key, title, inputSchema })));
  app.get(`${prefix}/tasks`, async (_, reply) => reply.header('cache-control', 'no-store').send(await tasks.list()));
  app.post<{ Body: Submit }>(`${prefix}/tasks`, { schema: { body: submitBody } }, async (request, reply) => {
    const selected = registry.get(request.body.workflow);
    if (!selected) return reply.code(400).send({ message: '当前服务未注册该工作流。' });
    if (!selected.accepts(request.body.input)) {
      return reply.code(400).send({ message: '请求参数或内容格式无效。' });
    }
    const key = request.headers['idempotency-key'];
    if (!Check(uuid, key)) return reply.code(400).send({ message: '派单缺少有效的 Idempotency-Key。' });
    const input = selected.prepare?.(request.body.input) ?? request.body.input;
    const task = await tasks.submit(key, { title: request.body.title, input, goal: request.body.goal }, selected.flow);
    return reply.code(task.created ? 201 : 200).send({ id: task.id });
  });
  app.get<{ Params: { id: string } }>(`${prefix}/tasks/:id`, { schema: { params: idParams } },
    async (request, reply) => reply.header('cache-control', 'no-store').send(await tasks.snapshot(request.params.id)));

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
      return reply.header('cache-control', 'no-store').send(view);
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
      return reply.header('cache-control', 'no-store').send([asContextView(record)]);
    }
    const records = await contexts.readAuthorizedContexts(principal, {
      ...(request.query.scope !== undefined ? { scope: request.query.scope } : {}),
      ...(request.query.scopeId !== undefined ? { scopeId: request.query.scopeId.trim() } : {}),
      ...(request.query.key !== undefined ? { key: request.query.key.trim() } : {}),
      ...(request.query.latestOnly !== undefined ? { latestOnly: request.query.latestOnly === 'true' } : {}),
    });
    return reply.header('cache-control', 'no-store').send(records.map(asContextView));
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
      return reply.header('cache-control', 'no-store').send(asContextView(record));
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
      items = await listAllApprovals(approvals);
    }
    return reply.header('cache-control', 'no-store').send(items);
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
    return reply.header('cache-control', 'no-store').send(asApprovalView(record));
  });

  app.get(`${prefix}/inbox`, async (_, reply) => {
    const [pendingApprovals, pendingReviews] = await Promise.all([
      approvals.listPending(),
      listReviewTasks(tasks),
    ]);
    const inbox: DecisionInboxView = {
      generatedAt: new Date().toISOString(),
      pendingApprovals: pendingApprovals.map(asApprovalView),
      pendingReviews,
      totalPending: pendingApprovals.length + pendingReviews.length,
    };
    return reply.header('cache-control', 'no-store').send(inbox);
  });

  app.post<{ Params: { id: string }; Body: Replan }>(`${prefix}/tasks/:id/replan`, {
    schema: { params: idParams, body: replanBody },
  }, async request => {
    const current = (await tasks.snapshot(request.params.id)).task.workflow;
    const selected = registry.get(current);
    if (!selected) throw new TaskConflict('当前服务未注册该工作流。');
    if (!selected.accepts(request.body.input)) throw new TaskConflict('请求参数或内容格式无效。');
    return { version: await tasks.replan(request.params.id, request.body.version, selected.flow,
      old => selected.prepare?.(request.body.input, old) ?? request.body.input, undefined, request.body.goal) };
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
      return reply.header('cache-control', 'no-store').send(view);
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
      return reply.header('cache-control', 'no-store').send(view);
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
      return reply.header('cache-control', 'no-store').send(view);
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

  app.get<{ Params: { id: string }; Querystring: { after?: string } }>(`${prefix}/tasks/:id/events`, {
    schema: { params: idParams, querystring: Type.Object({
      after: Type.Optional(Type.String({ pattern: '^[0-9]{1,10}$' })),
    }, { additionalProperties: false }) },
  }, async (request, reply) => {
    const current = await tasks.eventCursor(request.params.id);
    const last = request.headers['last-event-id'] ?? request.query.after ?? '0';
    if (typeof last !== 'string' || !/^\d{1,10}$/.test(last) || Number(last) > current) {
      return reply.code(400).send({ message: '事件游标无效，请重新读取任务快照。' });
    }
    pipeEvents(reply, tasks, request.params.id, Number(last));
    return reply;
  });
  return app;
}

function pipeEvents(reply: FastifyReply, tasks: PgTasks, id: string, after: number) {
  const stream = new PassThrough();
  const stop = new AbortController();
  reply.raw.once('close', () => stop.abort());
  reply.header('cache-control', 'no-cache, no-transform').header('x-accel-buffering', 'no')
    .type('text/event-stream; charset=utf-8').send(stream);
  const deadline = Date.now() + 20000;
  stream.write('retry: 1000\n: connected\n\n');
  void (async () => {
    let cursor = after;
    let heartbeatAt = Date.now() + 5000;
    while (!stop.signal.aborted && Date.now() < deadline) {
      const events = await tasks.eventsAfter(id, cursor);
      for (const event of events) {
        if (!stream.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`)) {
          await once(stream, 'drain', { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2000)]) });
        }
        cursor = event.seq;
      }
      const now = Date.now();
      if (events.length) {
        heartbeatAt = now + 5000;
      } else if (!stop.signal.aborted && now >= heartbeatAt && now < deadline) {
        if (!stream.write(': heartbeat\n\n')) {
          await once(stream, 'drain', { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2000)]) });
        }
        heartbeatAt = now + 5000;
      }
      if (events.length < 100) await pause(400, undefined, { signal: stop.signal });
    }
  })().catch(error => {
    if (!stop.signal.aborted) reply.log.error(error);
  }).finally(() => stream.end());
}
