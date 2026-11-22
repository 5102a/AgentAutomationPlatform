import fastify, { type FastifyReply } from 'fastify';
import type { JsonObject } from '@aap/core';
import type { Pool } from 'pg';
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
  ApprovalDecisionRequest, ApprovalView, AutoReleaseAuditList, AutoReleaseEvaluationView,
  AutoReleaseFreezeState, AutoReleasePolicyList, AutoReleasePolicyView, DecisionInboxView,
  DomainPluginCatalogView, DomainPluginSummaryView, OptimizerAllocationView,
  OptimizerProposalAuditView, OptimizerTrackSnapshotView, OptimizerTracksView, ReapWorkersResult,
  RerunOutcomeView, RerunPlanView,
  RoutingDecisionView, SharedContextView, TaskDecision, TaskDelegationEdge, TaskStatus, TaskStep,
  TaskSummary,
  TaskTreeNode, TaskTreeView, TraceTreeOptions, TraceTreeSnapshotView, UpsertAutoReleasePolicy,
  WorkerHeartbeatView, WorkerListView,
  WriteSharedContextRequest,
} from '@aap/sdk';
import {
  acceptsCodeReviewInput, acceptsCodeWorktreeInput,
  codeReviewInput, codeReviewWorkflow, codeWorktreeInput, codeWorktreeWorkflow,
} from '../orchestration/code-workflow.ts';
import {
  AUTO_POLICY_LOCK as AUTO_POLICY_LOCK_FROM_REPO,
  AUTO_POLICY_LOCK_KEY as AUTO_POLICY_LOCK_KEY_FROM_REPO,
  AutoPolicyError, isIrreversibleSideEffect, type AutoReleasePolicy, type PgAutoPolicy,
} from '../postgres/auto-policy.ts';
import { MAX_TRACE_DEPTH, MAX_TRACE_NODES, type PgTraceTree } from '../postgres/trace-tree.ts';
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
import {
  DEFAULT_STALE_AFTER_MS, WorkerRegistryError, type PgWorkerRegistry,
} from '../postgres/workers.ts';
import type { DomainPluginRegistry } from '../plugins/registry.ts';
import {
  auditOptimizerProposal, planNextTrackAllocation, readMultiTrackSnapshot,
  type TrackAllocationInput,
} from '../rsi/optimizer-policy.ts';
import { DEFAULT_STOP_AFTER_CONSECUTIVE_FAILURES } from '../rsi/policy.ts';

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
const traceTreeQuery = Type.Object({
  maxDepth: Type.Optional(Type.String({ pattern: '^[1-9][0-9]{0,3}$' })),
  maxNodes: Type.Optional(Type.String({ pattern: '^[1-9][0-9]{0,4}$' })),
}, { additionalProperties: false });
// 路径与查询参数都必须是「非空白且不含 NUL / 控制字符」的文本。PostgreSQL 的
// text 列会直接拒绝 NUL（22021），若不在这里拦下，非法入参会以 500 的形式泄漏。
const SAFE_TEXT = '^[^\\u0000-\\u001f\\u007f\\s](?:[^\\u0000-\\u001f\\u007f]*[^\\u0000-\\u001f\\u007f\\s])?$';
const safeText = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: SAFE_TEXT });
const autoPolicyWorkflowParams = Type.Object({
  workflow: safeText(200),
});
// 数字范围与 `src/postgres/auto-policy.ts` 的 integer(...) 约束保持一致，
// 让非法入参在 HTTP 边界就被拒收，而不是等仓储层抛 AutoPolicyError。
// PUT 是全量替换：`enabled` 必须显式给出。仓储层对缺省值按 false 处理，若这里允许
// 省略，一次「只改阈值」的编辑会静默停用既有自动放行策略，调用方很难察觉。
const autoPolicyBody = Type.Object({
  enabled: Type.Boolean(),
  minConsecutivePasses: Type.Integer({ minimum: 1, maximum: 100 }),
  maxCostMinor: Type.Integer({ minimum: 0, maximum: 2147483647 }),
  requireCleanVerification: Type.Optional(Type.Boolean()),
  emergencyFreeze: Type.Optional(Type.Boolean()),
  updatedBy: safeText(200),
}, { additionalProperties: false });
const autoPolicyFreezeBody = Type.Object({
  updatedBy: safeText(200),
  reason: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
}, { additionalProperties: false });
const autoPolicyUnfreezeBody = Type.Object({
  updatedBy: safeText(200),
}, { additionalProperties: false });
const autoPolicyAuditQuery = Type.Object({
  taskId: Type.Optional(safeText(200)),
  limit: Type.Optional(Type.String({ pattern: '^[1-9][0-9]{0,3}$' })),
}, { additionalProperties: false });
// Trace 钻取的深度与节点上限直接取自仓储层常量（MAX_TRACE_DEPTH / MAX_TRACE_NODES），
// 不在 HTTP 层另写一份数字。两处各写一份时，边界放行的入参会落到仓储层抛错，
// 表现为中段 500 而不是入参错误 400（v12 Wave 2 P0-5）。
const TRACE_MAX_DEPTH_LIMIT = MAX_TRACE_DEPTH;
const TRACE_MAX_NODE_LIMIT = MAX_TRACE_NODES;
const AUTO_POLICY_AUDIT_MAX_LIMIT = 1000;

// ---------------------------------------------------------------------------
// M4 / v13e：Worker 池、领域插件目录与多轨优化器的 HTTP 边界契约。
//
// 三条硬约束：
// 1. 全部入参走 TypeBox 严格校验（`additionalProperties: false`），含 NUL / 控制
//    字符的参数在边界就落 400，绝不漏到 PostgreSQL 变成 500（`SAFE_TEXT` 同口径）。
// 2. 未注入对应仓储时**整条路由 fail-closed 返回 503**，绝不返回空列表冒充
//    「本机没有 Worker / 没有插件」——那会让调用方误以为能力已经装配好。
// 3. 审计提案是无副作用入口：不落库、不改文件，结构不合法也返回裁决而不是 4xx。
// ---------------------------------------------------------------------------

/** Worker 标识：非空、无首尾空白、不含 NUL / 控制字符，最长 200（与 014 的 CHECK 一致）。 */
const workerIdParams = Type.Object({ id: safeText(200) });
const workersQuery = Type.Object({
  staleAfterMs: Type.Optional(Type.String({ pattern: '^[1-9][0-9]{0,6}$' })),
}, { additionalProperties: false });
/** 与 `PgWorkerRegistry.reapDeadWorkerLeases` 接受的区间保持同一个上下界。 */
const WORKERS_REAP_MIN_MS = 5000;
const WORKERS_REAP_MAX_MS = 3_600_000;
const workersReapBody = Type.Object({
  staleAfterMs: Type.Optional(Type.Integer({
    minimum: WORKERS_REAP_MIN_MS, maximum: WORKERS_REAP_MAX_MS,
  })),
}, { additionalProperties: false });
/** 列表查询阈值与回收阈值同区间：单侧更宽会让「列出更久失联」不可表达。 */
const WORKERS_STALE_MIN_MS = WORKERS_REAP_MIN_MS;
const WORKERS_STALE_MAX_MS = WORKERS_REAP_MAX_MS;
/**
 * 提案审计的请求体：整体按 `object` 接收，字段级红线由 `auditOptimizerProposal`
 * 判定。这样「字段缺失 / 类型不符 / 夹带未声明字段」都能拿到可落库的裁决
 * （`invalid_proposal` + 具体字段），而不是被边界 400 掉、丢掉命中的 TCB 红线。
 */
const optimizerProposalBody = Type.Object({}, { additionalProperties: true });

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

// 自动放行策略错误按语义分档：命中不可逆硬红线、或在全局熔断期间试图逐行解冻，
// 都是“策略状态冲突”（409）；其余（名/数值/布尔类型不合法）是入参错误（400）。
// 只按固定措辞匹配，不把仓储层内部实现暴露给调用方。
function autoPolicyStatusOf(message: string): 400 | 409 {
  return /永久豁免自动放行|全局一键熔断生效中/.test(message) ? 409 : 400;
}

// 与 `src/postgres/auto-policy.ts` 的 POLICY_LOCK / POLICY_LOCK_KEY 完全一致的
// 双参 advisory lock 键 (92614012, 1)。自动放行入口要「读熔断状态 + 落 decide」原子
// 完成，必须和 freezeAll / unfreezeAll 争同一把锁；数字重复写在两处是被文件白名单
// 逼出来的，改动其中一处必须同步另一处。
//
// 注意：这里**只保留常量做一致性核对**，不再由 HTTP 层自己加锁。advisory lock 按
// 会话持有，HTTP 层若先占一条池连接持会话锁、再让仓储从同一池取第二条连接执行
// `pg_advisory_xact_lock`，两条连接之间互斥，会形成自死锁；池被占满时（回归池上限 10、
// 压测 6）更会把自己等死。锁、熔断复核与 accept 现在统一收在
// `PgAutoPolicy.autoReleaseAtomically` 的单连接单事务里。
const AUTO_POLICY_LOCK = 92614012;
const AUTO_POLICY_LOCK_KEY = 1;

/**
 * 锁键一致性守卫：HTTP 层不再自己持锁，但仍必须证明它与仓储层的锁键完全一致。
 *
 * 这里用运行时常量断言而不是注释，是因为单参 bigint 锁与双参 (int, int) 锁
 * **属于不同键空间**：两边一旦写岔，熔断与策略写入会互不阻塞，而所有功能测试
 * 照样通过（曾经出现的 P2 锁键空间不一致就是这样漏掉的）。导入仓储的常量做
 * 逐值比较，写岔任何一侧都会在模块加载时立即失败。
 */
if (AUTO_POLICY_LOCK !== AUTO_POLICY_LOCK_FROM_REPO || AUTO_POLICY_LOCK_KEY !== AUTO_POLICY_LOCK_KEY_FROM_REPO) {
  throw new Error(
    'HTTP 层与自动放行策略仓储的 advisory lock 键不一致：'
    + `HTTP=(${AUTO_POLICY_LOCK}, ${AUTO_POLICY_LOCK_KEY})、`
    + `仓储=(${AUTO_POLICY_LOCK_FROM_REPO}, ${AUTO_POLICY_LOCK_KEY_FROM_REPO})。`,
  );
}

/**
 * 任务的预估成本（分）：取该任务当前版本最新的 `routing_decision.totalCostMinor`。
 *
 * 没有路由决策的任务（例如纯本地 JSONL 汇总）确实不产生路由成本，返回 0；
 * 有路由决策时则用真实预估值，这样策略里的 `maxCostMinor` 才是有效门禁，
 * 审计里的 `estimated_cost_minor` 也才有真实数字。
 *
 * 证据必须落在**同一个项目**里：`shared_contexts.project_id` 是唯一的项目边界，
 * 而无约束的 `payload->>'rootTaskId'` 只是调用方自报的字段。缺了项目围栏，
 * 别的项目写入方只要伪造 `rootTaskId` + `totalCostMinor: 0`，就能把目标任务的
 * 预估成本压到 0，直接绕过 `maxCostMinor` 预算门禁（v12 Wave 2 P1-5）。
 *
 * 项目边界取「该任务自身作用域上下文行声明的项目集合」：`scope='task', scope_id=taskId`
 * 的行由编排器以真实项目写入，跨项目的伪造写入方进不了这个集合。
 *
 * 聚合必须在 **SQL 里一次算完**，不能先取一窗再在内存里求最大值：`LIMIT` 窗口
 * 可以被刷掉——写入方灌入足够多更新的低成本记录后，真实的高成本记录被挤出窗口，
 * 「窗口内最大值」就成了 0，门禁照样失效。这里用 `MAX ... FILTER` 对全部命中行
 * 聚合，没有窗口可刷。
 *
 * 优先取当前版本的证据；没有当前版本记录时退回全版本最大值。两种情况下成本只
 * 朝「更高」走：伪造记录只能让任务退回人工，不可能让它越权自动交付。
 */
async function estimateCostMinor(pool: Pool, taskId: string, version: number): Promise<number> {
  const [row] = (await pool.query<{ cost: string | null }>(`
    WITH own_project AS (
      SELECT DISTINCT project_id FROM shared_contexts
      WHERE scope = 'task' AND scope_id = $1::text
    ), hits AS (
      SELECT (payload->>'totalCostMinor')::bigint AS cost,
        (payload->>'taskVersion') = $2 AS current
      FROM shared_contexts
      WHERE key = 'routing_decision'
        AND project_id IN (SELECT project_id FROM own_project)
        AND ((scope = 'task' AND scope_id = $1::text) OR payload->>'rootTaskId' = $1)
        -- 只接受与 costMinorOf 同口径的值：非负十进制整数且不超过 int 上限。
        AND payload->>'totalCostMinor' ~ '^[0-9]{1,10}$'
        AND (payload->>'totalCostMinor')::bigint <= 2147483647
    )
    SELECT COALESCE(MAX(cost) FILTER (WHERE current), MAX(cost), 0) AS cost FROM hits
  `, [taskId, String(version)])).rows;
  return row?.cost === undefined || row.cost === null ? 0 : Number(row.cost);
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
function stepsVerified(steps: readonly TaskStep[], version: number): boolean {
  const current = steps.filter(step => step.version === version && step.status !== 'superseded');
  if (current.length === 0) return false;
  return current.every(step => step.status === 'done' && (step.error === null || step.error === ''));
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

export interface CreateApiOptions {
  port: number;
  artifactDir: string;
  uiDir: string;
  workflows?: readonly RegisteredWorkflow[];
  contexts?: PgSharedContext;
  approvals?: PgApprovals;
  rerun?: PgRerun;
  traceTree?: PgTraceTree;
  autoPolicy?: PgAutoPolicy;
  /**
   * Worker 池注册表（M4 ①）。未注入时 `/api/v1/workers*` 整组返回 503：这些端点
   * 的每一条都依赖真实的 `worker_heartbeats` 行，凭空返回空列表会让运维以为
   * 集群里确实一个 Worker 都没有。
   */
  workers?: PgWorkerRegistry;
  /**
   * 启动期加载的领域插件目录（M4 ③）。只读投影，未注入时 `/api/v1/plugins` 返回 503。
   * 空目录是合法状态（`{ plugins: [], rejected: [] }`），与「未装配」区分开。
   */
  plugins?: DomainPluginRegistry;
  /**
   * 多轨优化器只读投影用的连接池（M4 ④）。单独给出而不复用 `tasks.pool`，是因为
   * 只读投影要在**自己的**连接上开 `REPEATABLE READ READ ONLY` 事务，不能借用
   * 写路径的连接语义。未注入时 `/api/v1/rsi/optimizer/*` 返回 503。
   */
  optimizerPool?: Pool;
  /**
   * 是否对外暴露受控编码 / 只读评审工作流。默认关闭：没有配置 git 基线与 T3 执行的
   * 隔离环境不应接单，因此派单入口与发现列表都不出现这两条工作流。
   */
  enableCodeWorkflows?: boolean;
}

export async function createApi(tasks: PgTasks, source: Source | null, options: CreateApiOptions) {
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
  const traceTree = options.traceTree ?? null;
  const autoPolicy = options.autoPolicy ?? null;
  const workers = options.workers ?? null;
  const plugins = options.plugins ?? null;
  const optimizerPool = options.optimizerPool ?? null;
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
    // 受控编码与只读交叉评审只有在显式开启时才暴露：隔离环境没有 git 基线与
    // T3 执行入口，静默接单只会把任务卡在执行期失败。
    ...(options.enableCodeWorkflows === true ? [
      {
        title: '受控隔离编码', inputSchema: codeWorktreeInput, flow: codeWorktreeWorkflow(),
        accepts: acceptsCodeWorktreeInput,
      },
      {
        title: '只读交叉评审', inputSchema: codeReviewInput, flow: codeReviewWorkflow(),
        accepts: acceptsCodeReviewInput,
      },
    ] : []),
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
    // PUT 与 POST 同为写入口，受同一条本机来源约束。
    if ((request.method === 'POST' || request.method === 'PUT') && caller !== origin && !localSdk) {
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
    // 自动放行策略的错误分两类：入参非法是 400，策略冲突（不可逆硬豁免、熔断期间
    // 逐行解冻）是 409。两条都不允许落到 500，也不泄露内部细节。
    if (error instanceof AutoPolicyError) {
      return reply.code(autoPolicyStatusOf(error.message)).send({ message: error.message });
    }
    // Worker 注册表的错误同样是入参问题：ID 非法/未注册、阈值越界都属于 400，
    // 不是服务端故障。未注册的 Worker 在排水入口单独翻成 404（见该路由）。
    if (error instanceof WorkerRegistryError) {
      return reply.code(400).send({ message: error.message });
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
    // 自动放行策略依赖 013 的三张表：装配了该仓储却没迁移到位时，健康检查必须
    // 如实失败，而不是等到第一次请求才落 500。
    if (autoPolicy) {
      const migrated = await tasks.pool.query('SELECT 1 FROM schema_migrations WHERE version=13');
      if (!migrated.rowCount) throw new Error('数据库需要先迁移到 013 才能提供自动放行策略。');
    }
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

  // -------------------------------------------------------------------------
  // ③ 全链路 Trace 钻取（只读）
  //
  // 未注入仓储时返回 503：这类能力依赖既有账本与共享上下文，凭空编造空树只会
  // 让调用方误以为链路完整。任务不存在与非 UUID 都由仓储统一抛 TaskMissing → 404。
  // -------------------------------------------------------------------------
  app.get<{ Params: { id: string }; Querystring: { maxDepth?: string; maxNodes?: string } }>(
    `${prefix}/tasks/:id/trace-tree`,
    { schema: { params: idParams, querystring: traceTreeQuery } },
    async (request, reply) => {
      if (!traceTree) return reply.code(503).send({ message: '当前服务未装配 Trace 钻取仓储。' });
      const options: TraceTreeOptions = {
        ...(request.query.maxDepth !== undefined ? { maxDepth: Number(request.query.maxDepth) } : {}),
        ...(request.query.maxNodes !== undefined ? { maxNodes: Number(request.query.maxNodes) } : {}),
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
      return reply.header('cache-control', 'no-store').send(snapshot);
    },
  );

  // -------------------------------------------------------------------------
  // ② 分级自动放行策略：策略面、逐行策略、一键熔断与审计回读。
  // -------------------------------------------------------------------------
  const requirePolicies = (reply: FastifyReply): PgAutoPolicy | null => {
    if (!autoPolicy) {
      void reply.code(503).send({ message: '当前服务未装配自动放行策略仓储。' });
      return null;
    }
    return autoPolicy;
  };

  app.get(`${prefix}/auto-policies`, async (_, reply) => {
    const policies = requirePolicies(reply);
    if (!policies) return reply;
    const [control, items] = await Promise.all([policies.readControl(), policies.listPolicies()]);
    const view: AutoReleasePolicyList = { globalFreeze: control.globalFreeze, policies: items };
    return reply.header('cache-control', 'no-store').send(view);
  });

  app.put<{ Params: { workflow: string }; Body: UpsertAutoReleasePolicy }>(
    `${prefix}/auto-policies/:workflow`,
    { schema: { params: autoPolicyWorkflowParams, body: autoPolicyBody } },
    async (request, reply) => {
      const policies = requirePolicies(reply);
      if (!policies) return reply;
      const workflow = request.params.workflow.trim();
      // 代码级硬红线先于写库：不可逆工作流永远不能出现 enabled: true 的策略行。
      // 仓储层同样会拒绝，这里提前给出 409，避免把“写进去了再报错”暴露给调用方。
      if (request.body.enabled === true && isIrreversibleSideEffect({ workflow })) {
        throw new AutoPolicyError(
          `工作流 ${workflow} 涉及不可逆外部副作用，永久豁免自动放行，不能设为 enabled: true。`,
        );
      }
      const policy: AutoReleasePolicy = await policies.upsertPolicy({
        workflow,
        enabled: request.body.enabled,
        minConsecutivePasses: request.body.minConsecutivePasses,
        maxCostMinor: request.body.maxCostMinor,
        ...(request.body.requireCleanVerification === undefined
          ? {} : { requireCleanVerification: request.body.requireCleanVerification }),
        ...(request.body.emergencyFreeze === undefined
          ? {} : { emergencyFreeze: request.body.emergencyFreeze }),
        updatedBy: request.body.updatedBy.trim(),
      });
      const view: AutoReleasePolicyView = { ...policy };
      return reply.header('cache-control', 'no-store').send(view);
    },
  );

  app.post<{ Body: { updatedBy: string; reason?: string | null } }>(
    `${prefix}/auto-policies/freeze`,
    { schema: { body: autoPolicyFreezeBody } },
    async (request, reply) => {
      const policies = requirePolicies(reply);
      if (!policies) return reply;
      const outcome = await policies.freezeAll(request.body.updatedBy.trim(), request.body.reason ?? null);
      const view: AutoReleaseFreezeState = {
        globalFreeze: outcome.control.globalFreeze,
        updatedCount: outcome.affectedPolicies,
      };
      return reply.header('cache-control', 'no-store').send(view);
    },
  );

  app.post<{ Body: { updatedBy: string } }>(
    `${prefix}/auto-policies/unfreeze`,
    { schema: { body: autoPolicyUnfreezeBody } },
    async (request, reply) => {
      const policies = requirePolicies(reply);
      if (!policies) return reply;
      const outcome = await policies.unfreezeAll(request.body.updatedBy.trim());
      const view: AutoReleaseFreezeState = {
        globalFreeze: outcome.control.globalFreeze,
        updatedCount: outcome.affectedPolicies,
      };
      return reply.header('cache-control', 'no-store').send(view);
    },
  );

  app.get<{ Querystring: { taskId?: string; limit?: string } }>(
    `${prefix}/auto-policies/audit`,
    { schema: { querystring: autoPolicyAuditQuery } },
    async (request, reply) => {
      const policies = requirePolicies(reply);
      if (!policies) return reply;
      const limit = request.query.limit === undefined ? undefined : Number(request.query.limit);
      if (limit !== undefined && limit > AUTO_POLICY_AUDIT_MAX_LIMIT) {
        return reply.code(400).send({ message: `limit 不能超过 ${AUTO_POLICY_AUDIT_MAX_LIMIT}。` });
      }
      const entries = await policies.listAudit(
        request.query.taskId?.trim(),
        limit,
      );
      const view: AutoReleaseAuditList = { entries };
      return reply.header('cache-control', 'no-store').send(view);
    },
  );

  // -------------------------------------------------------------------------
  // ② 对处于 review 的任务触发一次受控自动放行评估。
  //
  // 关键约束：只有 `allowed === true` 才自动执行 accept；其余一律保持 review。
  // 外部副作用与生产发版在仓储层已被硬红线拦下（blocked_irreversible），这里再按
  // 工作流与审批证据做一次独立核验——红线不能只靠一层。
  // -------------------------------------------------------------------------
  app.post<{ Params: { id: string } }>(
    `${prefix}/tasks/:id/auto-release`,
    { schema: { params: idParams } },
    async (request, reply) => {
      const policies = requirePolicies(reply);
      if (!policies) return reply;
      const id = request.params.id;
      const detail = await tasks.snapshot(id);
      const { workflow: taskWorkflow, status, version } = detail.task;
      if (status !== 'review') {
        return reply.code(409).send({
          message: `只有处于 review 状态的任务可以走自动放行评估，当前状态为 ${status}。`,
        });
      }
      const receipt = await tasks.artifact(id, version);
      if (!receipt) throw new TaskConflict('当前任务没有可放行的交付产物。');
      // 与人工验收入口同一套完整性门禁：产物文件必须仍在且字节一致。自动放行
      // 跳过的是点击，不是证据；文件缺失或被替换时绝不能自动交付。
      const file = await artifactFile(options.artifactDir, receipt.artifactId,
        artifactExtension(receipt.workflow));
      const actual = file ? await fileSha256(file.path).catch(() => null) : null;
      if (actual !== receipt.sha256) {
        return reply.code(409).send({ message: '交付文件缺失或已变化，不能自动放行，需重新生成并人工验收。' });
      }
      // 外部副作用的证据只看该任务版本自己的审批记录，且只认 `external_action`：
      // 它代表对外权威写、对外发布或 Webhook 投递，属于设计里的硬红线。刻意不看
      // `budget`——预算审批本身可逆，把它算成外部副作用会让本可自动放行的低风险
      // 任务永久落回人工，红线会因为误标而失去意义。
      const taskApprovals = (await approvals.listByTask(id)).filter(item => item.taskVersion === version);
      const externalApproval = taskApprovals.find(item => item.kind === 'external_action');
      const hasExternalSideEffect = externalApproval !== undefined;
      // 真实预估成本：没有它，策略里的 maxCostMinor 就是死配置，审计里的成本也恒为 0。
      const estimatedCostMinor = await estimateCostMinor(tasks.pool, id, version);
      // 验收是否干净同样来自真实回执：步骤未全部完成、或存在失败步骤时，策略的
      // `requireCleanVerification` 必须能把它挡回人工审批。
      const verificationPassed = stepsVerified(detail.steps, version);

      // 入口级独立复核只作为最后一道防线：仓储层已覆盖不可逆红线、熔断与限次。
      // 命中时**不进入**自动放行事务，只做一次只读判定与审计留痕——accept 一旦提交
      // 就是不可逆的对外交付，事后补一次 reject 既撤销不了已发生的交付，也无法保证
      // 一定成功，那正是 v12 Wave 2 P1-1 指出的死分支。
      const entryBlocked = isIrreversibleSideEffect({
        workflow: taskWorkflow,
        ...(externalApproval ? { approvalKind: externalApproval.kind } : {}),
        actions: taskApprovals.map(item => item.kind),
      });
      const evaluation = {
        taskId: id,
        taskVersion: version,
        workflow: taskWorkflow,
        verificationPassed,
        // 入口级复核命中时以「自报不可逆」交给仓储：自报只能加严，绝不会放宽。
        hasExternalSideEffect: hasExternalSideEffect || entryBlocked,
        estimatedCostMinor,
        ...(externalApproval ? { approvalKind: externalApproval.kind } : {}),
      };

      // 「持锁 → 评估 → 落 decide」必须是**同一条连接、同一个事务**：
      //
      // - 不同连接之间 advisory lock 互斥。若 HTTP 层先占一条池连接持会话锁，仓储
      //   再从同一池取第二条连接请求同一把事务锁，第二条会永远等一条只有第一条返回后
      //   才释放的锁——自死锁；池上限较小时（回归池 10、压测 6）还会把池等干。
      // - 评估与 accept 分成两个事务仍留窗口：`freezeAll` 在两者之间提交后，一次已经
      //   放行的 accept 依然会落地，违背“一键收紧立即生效”。
      //
      // 因此锁、熔断复核、判定、审计与 accept 全部交给仓储的同一事务完成。熔断已在
      // 锁内提交时，判定必然是 blocked_frozen 且不会调用 accept。
      const outcome = entryBlocked
        // 入口级复核命中：只评估（写审计），不提供 accept 回调，交付不可能发生。
        ? { verdict: await policies.evaluateAutoRelease(evaluation), value: null }
        : await policies.autoReleaseAtomically(evaluation,
          db => tasks.decide(id, { version, sha256: receipt.sha256, decision: 'accept' }, db));
      const verdict = outcome.verdict;

      const finalStatus: TaskStatus = outcome.value ?? status;
      const allowed = verdict.allowed;
      const view: AutoReleaseEvaluationView = {
        taskId: id,
        taskVersion: version,
        workflow: taskWorkflow,
        allowed,
        decision: verdict.decision,
        reason: verdict.reason,
        consecutivePasses: verdict.consecutivePasses,
        estimatedCostMinor: verdict.estimatedCostMinor,
        auditId: verdict.auditId,
        status: finalStatus,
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

  // -------------------------------------------------------------------------
  // M4 / v13e ①：Worker 池只读列表、优雅排水与僵尸租约回收。
  //
  // 未注入注册表时整组 503（见 CreateApiOptions.workers 的说明）。列表只做投影：
  // `alive` 与 `summary` 全部由服务端按同一个 `staleAfterMs` 现算，绝不缓存，
  // 否则运维看到的心跳年龄会与实际不符。
  // -------------------------------------------------------------------------
  const requireWorkers = (reply: FastifyReply): PgWorkerRegistry | null => {
    if (!workers) {
      void reply.code(503).send({ message: '当前服务未装配 Worker 池注册表。' });
      return null;
    }
    return workers;
  };

  app.get<{ Querystring: { staleAfterMs?: string } }>(`${prefix}/workers`, {
    schema: { querystring: workersQuery },
  }, async (request, reply) => {
    const registry = requireWorkers(reply);
    if (!registry) return reply;
    let staleAfterMs = DEFAULT_STALE_AFTER_MS;
    if (request.query.staleAfterMs !== undefined) {
      const parsed = Number(request.query.staleAfterMs);
      // 上界与回收入口同区间：允许「列出更久失联」而拒绝回收的配置不存在。
      if (!Number.isSafeInteger(parsed) || parsed < WORKERS_STALE_MIN_MS || parsed > WORKERS_STALE_MAX_MS) {
        return reply.code(400).send({
          message: `staleAfterMs 必须是 ${WORKERS_STALE_MIN_MS} 到 ${WORKERS_STALE_MAX_MS} 的整数。`,
        });
      }
      staleAfterMs = parsed;
    }
    const snapshot = await registry.listWorkers({ staleAfterMs });
    // `alive` 判定的唯一来源是注册表；这里只做计数，不重新判定，避免两套口径。
    const view: WorkerListView = {
      workers: snapshot.map((worker): WorkerHeartbeatView => ({ ...worker })),
      summary: {
        total: snapshot.length,
        active: snapshot.filter(worker => worker.status === 'active').length,
        draining: snapshot.filter(worker => worker.status === 'draining').length,
        stopped: snapshot.filter(worker => worker.status === 'stopped').length,
        alive: snapshot.filter(worker => worker.alive).length,
      },
      staleAfterMs,
    };
    return reply.header('cache-control', 'no-store').send(view);
  });

  app.post<{ Params: { id: string } }>(`${prefix}/workers/:id/drain`, {
    schema: { params: workerIdParams },
  }, async (request, reply) => {
    const registry = requireWorkers(reply);
    if (!registry) return reply;
    const id = request.params.id.trim();
    let record: Awaited<ReturnType<PgWorkerRegistry['requestDrain']>>;
    try {
      record = await registry.requestDrain(id);
    } catch (error) {
      // 只把「未注册」翻成 404；其余（入参非法）仍按 400 处理，与全局处理器一致。
      if (error instanceof WorkerRegistryError && /未注册/.test(error.message)) {
        return reply.code(404).send({ message: error.message });
      }
      throw error;
    }
    // 排水是粘性状态，这里如实返回更新后的快照；`alive` 按默认阈值现算，
    // 调用方不需要再发一次列表请求才能看到「它还在不在」。
    const [snapshot] = await registry.listWorkers({
      staleAfterMs: DEFAULT_STALE_AFTER_MS,
    }).then(rows => rows.filter(worker => worker.workerId === record.workerId));
    const view: WorkerHeartbeatView = snapshot ?? { ...record, alive: record.status !== 'stopped' };
    return reply.header('cache-control', 'no-store').send(view);
  });

  app.post<{ Body: { staleAfterMs?: number } }>(`${prefix}/workers/reap`, {
    schema: { body: workersReapBody },
  }, async (request, reply) => {
    const registry = requireWorkers(reply);
    if (!registry) return reply;
    const outcome = await registry.reapDeadWorkerLeases({
      staleAfterMs: request.body.staleAfterMs ?? DEFAULT_STALE_AFTER_MS,
    });
    const view: ReapWorkersResult = {
      // 顺序固定：回收 SQL 的 RETURNING 顺序不稳定，回执必须可复现。
      reapedWorkers: [...outcome.reapedWorkers].sort(),
      releasedStepCount: outcome.releasedStepCount,
    };
    return reply.header('cache-control', 'no-store').send(view);
  });

  // -------------------------------------------------------------------------
  // M4 / v13e ③：领域插件只读目录。
  //
  // 只回清单里的公开字段与稳定原因码，**绝不**透出插件目录的绝对路径：
  // 目录名足以定位，绝对路径会泄漏宿主机的部署布局。
  // -------------------------------------------------------------------------
  app.get(`${prefix}/plugins`, async (_, reply) => {
    if (!plugins) return reply.code(503).send({ message: '当前服务未装配领域插件目录。' });
    const view: DomainPluginCatalogView = {
      plugins: plugins.plugins.map((plugin): DomainPluginSummaryView => ({
        pluginId: plugin.manifest.pluginId,
        workflow: plugin.manifest.workflow,
        title: plugin.manifest.title,
        description: plugin.manifest.description,
        version: plugin.manifest.version,
        kind: plugin.manifest.kind,
        entry: plugin.manifest.entry,
        entrySha256: plugin.entrySha256,
        manifestSha256: plugin.manifestSha256,
        timeoutMs: plugin.manifest.timeoutMs,
        maxOutputBytes: plugin.manifest.maxOutputBytes,
        inputFields: plugin.manifest.inputFields.map(field => ({
          name: field.name,
          type: field.type,
          required: field.required,
          ...(field.description === undefined ? {} : { description: field.description }),
        })),
      })),
      rejected: plugins.rejected.map(item => ({
        dir: item.dir,
        pluginId: item.pluginId,
        reason: item.reason,
        detail: item.detail,
      })),
    };
    return reply.header('cache-control', 'no-store').send(view);
  });

  // -------------------------------------------------------------------------
  // M4 / v13e ④：多轨优化器只读观测与无副作用的提案审计。
  //
  // 只读投影本身在 `REPEATABLE READ READ ONLY` 事务里跑（由数据库强制只读），
  // 这里不再另加锁；调度计划是纯函数，同输入同 `digest`。
  //
  // 审计入口**绝不**落库、**绝不**改文件：它只把裁决 JSON 返回给调用方。TCB 红线、
  // 门禁放宽、熔断阈值越界三类都只在服务端既有判定里拦，HTTP 层不重复也不放松。
  // -------------------------------------------------------------------------
  const requireOptimizer = (reply: FastifyReply): Pool | null => {
    if (!optimizerPool) {
      void reply.code(503).send({ message: '当前服务未装配多轨优化器只读投影。' });
      return null;
    }
    return optimizerPool;
  };
  app.get(`${prefix}/rsi/optimizer/tracks`, async (_, reply) => {
    const pool = requireOptimizer(reply);
    if (!pool) return reply;
    const snapshot = await readMultiTrackSnapshot(pool);
    // 调度输入直接取自同一份投影：剩余配额取活跃纪元，连续拒绝与 STOP 判定
    // 都来自快照，避免「按一份数据投影、按另一份数据调度」出现两套结论。
    const allocation = planNextTrackAllocation(
      snapshot.tracks.map((track): TrackAllocationInput => ({
        track: track.track,
        remainingQuota: track.activeEpoch?.remainingEvals ?? 0,
        consecutiveRejections: track.consecutiveRejections,
      })),
      { stopAfterConsecutiveRejections: DEFAULT_STOP_AFTER_CONSECUTIVE_FAILURES },
    );
    const view: OptimizerTracksView = {
      // 固定四轨顺序由 `readMultiTrackSnapshot` 决定（`OPTIMIZER_TRACK_ORDER`），
      // HTTP 层不再排一次：多一处排序就多一份可能与调度器错位的口径。
      tracks: snapshot.tracks.map((track): OptimizerTrackSnapshotView => ({
          track: track.track,
          hasRecord: track.hasRecord,
          activeEpoch: track.activeEpoch === null ? null : { ...track.activeEpoch },
          epochs: track.epochs.map(epoch => ({ ...epoch })),
          totalEvaluations: track.totalEvaluations,
          promotions: track.promotions,
          candidates: { ...track.candidates },
          consecutiveRejections: track.consecutiveRejections,
          stopped: track.stopped,
          stopAfterConsecutiveRejections: track.stopAfterConsecutiveRejections,
        })),
      allocation: {
        schema: allocation.schema,
        selectedTrack: allocation.selectedTrack,
        reason: allocation.reason,
        trackStates: allocation.trackStates.map(state => ({
          ...state,
          haltReasons: [...state.haltReasons],
        })),
        stopAfterConsecutiveRejections: allocation.stopAfterConsecutiveRejections,
        round: allocation.round,
        digest: allocation.digest,
      } satisfies OptimizerAllocationView,
    };
    return reply.header('cache-control', 'no-store').send(view);
  });

  app.post<{ Body: Record<string, unknown> }>(`${prefix}/rsi/optimizer/audit-proposal`, {
    schema: { body: optimizerProposalBody },
  }, async (request, reply) => {
    // 只做「本机是否装配了优化器能力」的门禁；判定本身是纯函数，不连库。
    if (!requireOptimizer(reply)) return reply;
    const verdict = auditOptimizerProposal(request.body);
    const view: OptimizerProposalAuditView = {
      approved: verdict.approved,
      requiresHumanApproval: verdict.requiresHumanApproval,
      reasonCode: verdict.reasonCode,
      violations: verdict.violations.map(violation => ({
        code: violation.code,
        field: violation.field,
        detail: violation.detail,
      })),
    };
    return reply.header('cache-control', 'no-store').send(view);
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
