import fastify, { type FastifyReply } from 'fastify';
import type { JsonObject, JsonValue } from '@aap/core';
import type { Pool } from 'pg';
import fastifyStatic from '@fastify/static';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import {
  clipInput, decisionBody, jsonlInput, replanBody, submitBody, uuid, workflowInput, type Replan, type Submit,
} from '../contracts.ts';
import type {
  ApprovalDecisionRequest, ApprovalView, AutoReleaseAuditList, AutoReleaseEvaluationView,
  AutoReleaseFreezeState, AutoReleasePolicyList, AutoReleasePolicyView, CreateDevTrackInput,
  DecisionInboxView, DevTrackListView, DevTrackPreviewStopView, DevTrackPreviewView, DevTrackReviewView,
  DevTrackStatusSummary, DevTrackVerificationView, DevTrackView,
  DomainPluginCatalogView, DomainPluginSummaryView, IntegrationBatchListView, IntegrationBatchResultView,
  IntegrationBatchSummary, IntegrationBatchView, IntegrationRegressionView,
  IntegrationRejectView, OptimizerAllocationView,
  OptimizerProposalAuditView, OptimizerTrackSnapshotView, OptimizerTracksView, ReapWorkersResult,
  RerunOutcomeView, RerunPlanView,
  RoutingDecisionView, SharedContextView, TaskDecision, TaskDelegationEdge, TaskStatus, TaskStep,
  TaskSummary,
  TaskTreeNode, TaskTreeView, TraceTreeOptions, TraceTreeSnapshotView, TrackPreviewHealthView,
  TrackPreviewView, TrackPreviewStatus, TriggerIntegrationResponseView, UpsertAutoReleasePolicy,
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
  DevTrackError, INTEGRATION_TRANSITIONS, type AdvanceIntegrationBatchInput, type DevTrackRow,
  type IntegrationBatchRow, type IntegrationBatchStatus, type PgDevTracks, type PreviewState,
} from '../postgres/dev-tracks.ts';
import {
  IntegrationError, type IntegrationBatchResult, type IntegrationBatchStore, type IntegrationTrackInput,
} from '../orchestration/integration.ts';
import { TrackPreviewError, type RunningPreview } from '../orchestration/track-preview.ts';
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

// ---------------------------------------------------------------------------
// M5 / v14d：多版本并行开发（②）、隔离预览试跑（②）与集成合流（③）的 HTTP 边界。
//
// 四条硬约束（与 M4 的三条同口径，多一条状态机约束）：
// 1. 全部入参走 TypeBox 严格校验（`additionalProperties: false`），含控制字符的
//    参数在边界就落 400，绝不漏到 PostgreSQL 变成 500。**重复 `trackKeys` 刻意放行**
//    到准入守卫：那属于语义拒绝（409 + `track_duplicate` 原因码），不是格式错误。
// 2. 未注入对应仓储时整条路由 fail-closed 返回 503，绝不返回空列表冒充「没有
//    开发版本 / 没有集成批次」。
// 3. 边界明确：`baseSha` 一律 40 位小写十六进制，绝不放行 `HEAD` 这类可漂移值；
//    `trackKey` / `batchKey` 的形态与迁移 015 的 CHECK 逐字一致。
// 4. 本层**绝不**执行 `aap-release` 的 `pack` / `activate`：集成最多产出
//    `ready_for_release`，上线永远是人工动作（M5 红线）。
// ---------------------------------------------------------------------------

/** 标题类文本：允许空格（中文标题常带空格），但不接受 NUL / 控制字符。 */
const PLAIN_TEXT = '^[^\\u0000-\\u001f\\u007f]+$';
const plainText = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: PLAIN_TEXT });
/** 与迁移 015 的 `track_key` / `batch_key` CHECK 逐字一致。 */
const BUSINESS_KEY = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
const businessKey = Type.String({ minLength: 1, maxLength: 64, pattern: BUSINESS_KEY });
/** 提交 SHA：写死 40 位小写十六进制，与仓储的 `requireSha40` 同口径。 */
const commitSha = Type.String({ minLength: 40, maxLength: 40, pattern: '^[a-f0-9]{40}$' });
/** 幂等键：1..200 个可打印字符（与仓储的 1..200 约束一致）。 */
const IDEMPOTENCY_KEY_PATTERN = /^[^\u0000-\u001f\u007f]{1,200}$/;

const devTrackStatus = Type.Union([
  Type.Literal('developing'), Type.Literal('verifying'), Type.Literal('verified'),
  Type.Literal('rework_required'), Type.Literal('abandoned'), Type.Literal('integrated'),
]);
const integrationBatchStatus = Type.Union([
  Type.Literal('pending'), Type.Literal('gating'), Type.Literal('merging'),
  Type.Literal('regressing'), Type.Literal('ready_for_release'), Type.Literal('released'),
  Type.Literal('failed'), Type.Literal('aborted'),
]);
/** 列表上限：1..200（设计稿口径），仓储层自己的上界是 1000（这里更严）。 */
const LIST_LIMIT_PATTERN = '^[1-9][0-9]{0,2}$';
const DEV_TRACKS_DEFAULT_LIMIT = 50;
const DEV_TRACKS_MAX_LIMIT = 200;
/**
 * 汇总用的仓储侧读取上限：summary 必须描述**整批命中**而不是当前一页，否则
 * `summary.total` 会与 `tracks.length` 语义打架。仓储 `list` 的合法上界是 1000。
 */
const SUMMARY_READ_LIMIT = 1000;

const devTracksQuery = Type.Object({
  status: Type.Optional(devTrackStatus),
  baseSha: Type.Optional(commitSha),
  limit: Type.Optional(Type.String({ pattern: LIST_LIMIT_PATTERN })),
}, { additionalProperties: false });
const devTrackCreateBody = Type.Object({
  trackKey: businessKey,
  title: plainText(200),
  requirementRef: plainText(200),
  baseSha: commitSha,
  branch: plainText(200),
  worktreePath: plainText(1000),
  changedPaths: Type.Optional(Type.Array(plainText(1000), { maxItems: 500 })),
  taskId: Type.Optional(Type.Union([uuid, Type.Null()])),
}, { additionalProperties: false });
// 启停预览的请求体：两个都是可选布尔，缺省语义由服务端固定（启动保留 schema 由
// `keepSchema` 决定；停止时不允许追溯改变启动时的声明，见 stop 路由）。
const devTrackPreviewStartBody = Type.Object({
  keepSchema: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
const devTrackPreviewStopBody = Type.Object({
  dropSchema: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
const integrationsQuery = Type.Object({
  status: Type.Optional(integrationBatchStatus),
  limit: Type.Optional(Type.String({ pattern: LIST_LIMIT_PATTERN })),
}, { additionalProperties: false });
const integrationCreateBody = Type.Object({
  batchKey: businessKey,
  trackKeys: Type.Array(businessKey, { minItems: 1, maxItems: 16 }),
  baseSha: Type.Optional(commitSha),
}, { additionalProperties: false });

type DevTracksQuery = Static<typeof devTracksQuery>;
type IntegrationsQuery = Static<typeof integrationsQuery>;

/** 准入守卫的拒绝项 → 协议投影（`code` 是稳定原因码，`detail` 只做人类可读说明）。 */
function asRejectView(item: { readonly trackKey: string; readonly code: string; readonly detail: string }): IntegrationRejectView {
  return { trackKey: item.trackKey, code: item.code, detail: item.detail };
}

function jsonArrayOf(value: readonly unknown[]): JsonValue[] {
  // 集成引擎产出的 `reintegration` / `conflictReport` 全是普通 JSON 记录（数字、字符串、
  // 布尔与对象），这里做一次结构化复制得到协议声明的 `JsonValue[]`；绝不凭空构造元素。
  return JSON.parse(JSON.stringify(value)) as JsonValue[];
}

function jsonObjectOf(value: Record<string, unknown> | null): JsonObject | null {
  return value === null ? null : JSON.parse(JSON.stringify(value)) as JsonObject;
}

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

/**
 * `DevTrackError.reason` → HTTP 状态。
 *
 * 只有「入参形态不合法」是 400；状态机与业务键冲突都是 409（请求本身没问题，
 * 是当前资源状态不允许）；`not_found` 是 404。没有兜底 500——新增原因码时
 * TypeScript 会在这里报错，逼实现者显式登记，而不是让它悄悄变成 400。
 */
function devTrackStatusOf(reason: DevTrackError['reason']): 400 | 404 | 409 {
  switch (reason) {
    case 'invalid_input':
      return 400;
    case 'not_found':
      return 404;
    case 'invalid_transition':
    case 'review_stale':
    case 'track_key_conflict':
    case 'batch_key_conflict':
    case 'integration_failure_not_recorded':
    case 'integration_not_ready':
    case 'attempt_exhausted':
      return 409;
  }
}

/**
 * `TrackPreviewError.reason` → HTTP 状态。
 *
 * - 400：入参、产物目录、插件目录、数据库连接串等前置不满足（调用方/本机配置问题）；
 * - 404：轨道没有运行中的预览（停止一个不存在的东西——但 stop 路由抢先做了幂等处理，
 *   这里是直接调用引擎时的兜底）；
 * - 409：容量已满、已在运行（都是「当前状态不允许这次操作」）；
 * - 502：无法起服务、探活失败、强杀失败——外部进程的真实故障。
 */
function previewStatusOf(reason: TrackPreviewError['reason']): 400 | 404 | 409 | 502 {
  switch (reason) {
    case 'invalid_input':
    case 'main_js_missing':
    case 'artifact_not_confined':
    case 'plugin_dir_rejected':
    case 'database_url_missing':
    case 'schema_invalid':
      return 400;
    case 'not_running':
      return 404;
    case 'preview_capacity_exceeded':
    case 'already_running':
      return 409;
    case 'port_unavailable':
    case 'schema_not_isolated':
    case 'migrate_failed':
    case 'health_failed':
    case 'start_failed':
    case 'stop_failed':
    case 'kill_failed':
      return 502;
  }
}

/**
 * `IntegrationError.reason` → HTTP 状态。
 *
 * - 409：准入被拒、基线漂移、`main` 被他人推进、锁被占用、合流冲突、回归未通过——
 *   全部是「当前仓库/批次状态不允许推进」，**绝不**悄悄放行；
 * - 503：缺隔离回归库、缺少再整合执行器——本机配置缺失；
 * - 502：其余引擎内部失败（工作树建不起来、校验脚本不可信等）。
 */
function integrationStatusOf(reason: IntegrationError['reason']): 409 | 502 | 503 {
  switch (reason) {
    case 'track_not_integrable':
    case 'integration_busy':
    case 'lock_lost':
    case 'base_drift':
    case 'main_moved':
    case 'repo_dirty':
    case 'base_unresolvable':
    case 'merge_conflict':
    case 'integration_check_failed':
    case 'reintegration_review_rejected':
    case 'review_stale':
    case 'regression_failed':
    case 'regression_incomplete':
      return 409;
    case 'regression_database_missing':
    case 'reintegration_unavailable':
      return 503;
    case 'batch_invalid':
    case 'worktree_setup_failed':
    case 'reintegration_failed':
      return 502;
  }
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

// ---------------------------------------------------------------------------
// M5 / v14d：开发版本、预览与集成批次的协议投影。
//
// 三条口径（都在这里一次写死，路由里不再各自解释）：
// 1. **如实投影**：仓储里没有的值就是 null，绝不补 0 / 空串 / 伪造时间戳。
// 2. **预览只描述「上一次已知状态」**：权威事实是实际进程与 schema 是否存在；
//    因此停止后的 `port` / `pid` 可以为 null，`baseUrl` 只在端口已知时给出。
// 3. **汇总覆盖整批命中**：`summary` 由一次 `SUMMARY_READ_LIMIT` 的仓储读取算出，
//    与 `tracks`（当前页）分开，调用方不需要翻页才能知道总数。
// ---------------------------------------------------------------------------

/** 库里的预览元数据（jsonb）→ 协议投影；缺字段一律 null，不猜。 */
function asPreviewView(preview: Record<string, unknown> | null): TrackPreviewView | null {
  if (preview === null) return null;
  const status = preview.status;
  if (status !== 'starting' && status !== 'running' && status !== 'stopped' && status !== 'failed') {
    // 库里的值不在枚举内（旧版本写入或人工改动）：如实报 `failed` 而不是猜一个状态，
    // 让运维看到「这里有问题」而不是一个看起来很正常的空对象。
    return {
      status: 'failed', port: null, baseUrl: null, schema: null, artifactDir: null,
      apiPid: null, workerPid: null, health: null, startedAt: null, stoppedAt: null,
      error: '库中的预览状态不在受控枚举内。',
    };
  }
  const port = Number.isSafeInteger(preview.port) ? (preview.port as number) : null;
  const schema = typeof preview.schema === 'string' ? preview.schema : null;
  const artifactDir = typeof preview.artifactDir === 'string' ? preview.artifactDir : null;
  // 仓储的 `PreviewState` 把健康探测结果存在 **`lastHealth`** 键下（迁移 015 的
  // 列注释就是 `lastHealth`）；`health` 只是某些历史行里出现过的别名。两个都要认，
  // 否则读回来的健康结论永远是 null，看起来像「预览起来了但没探活」。
  const healthRaw = isPlainObject(preview.lastHealth)
    ? preview.lastHealth
    : (isPlainObject(preview.health) ? preview.health : null);
  const health: TrackPreviewHealthView | null = healthRaw === null ? null : {
    ok: healthRaw.ok === true,
    release: typeof healthRaw.release === 'string' && /^[a-f0-9]{40}$/.test(healthRaw.release)
      ? healthRaw.release : null,
    checkedAt: typeof healthRaw.checkedAt === 'string' ? healthRaw.checkedAt : '',
    ...(Number.isSafeInteger(healthRaw.statusCode) ? { statusCode: healthRaw.statusCode as number } : {}),
  };
  // 迁移 015 的 `preview` 只是一个 jsonb 元数据对象，仓储的 `assertPreviewShape` 只保留
  // 已知键，因此两个 PID 都写进 `lastHealth.processes`（那是唯一原样透传的字段）。
  // 读侧按「显式字段 → processes → 单 pid」三级解析，绝不把 API 进程号当 Worker 进程号。
  const processes = isPlainObject(healthRaw?.processes) ? healthRaw.processes : null;
  const pidOf = (explicit: unknown, fromProcesses: unknown, fallback: unknown): number | null => {
    for (const candidate of [explicit, fromProcesses, fallback]) {
      if (Number.isSafeInteger(candidate)) return candidate as number;
    }
    return null;
  };
  return {
    status: status as TrackPreviewStatus,
    port,
    baseUrl: port === null ? null : `http://127.0.0.1:${port}`,
    schema,
    artifactDir,
    apiPid: pidOf(preview.apiPid, processes?.apiPid, preview.pid),
    workerPid: pidOf(preview.workerPid, processes?.workerPid, null),
    health,
    startedAt: typeof preview.startedAt === 'string' ? preview.startedAt : null,
    stoppedAt: typeof preview.stoppedAt === 'string' ? preview.stoppedAt : null,
    error: typeof preview.error === 'string' ? preview.error : null,
  };
}

function asDevTrackView(track: DevTrackRow): DevTrackView {
  const review: DevTrackReviewView = {
    readyToMerge: track.reviewReadyToMerge,
    p0Count: track.reviewP0Count,
    p1Count: track.reviewP1Count,
    digest: track.reviewDigest,
  };
  const verification: DevTrackVerificationView = {
    passed: track.verification.passed,
    checks: track.verification.checks.map(check => ({
      name: check.name,
      passed: check.passed,
      ...(check.durationMs === undefined ? {} : { durationMs: check.durationMs }),
      ...(check.detail === undefined ? {} : { detail: check.detail }),
    })),
    completedAt: track.verification.completedAt ?? null,
    detail: track.verification.detail ?? null,
  };
  return {
    id: track.id,
    trackKey: track.trackKey,
    title: track.title,
    requirementRef: track.requirementRef,
    baseSha: track.baseSha,
    branch: track.branch,
    worktreePath: track.worktreePath,
    status: track.status,
    headSha: track.headSha,
    changedPaths: [...track.changedPaths],
    review,
    verification,
    preview: asPreviewView(track.preview),
    taskId: track.taskId,
    createdAt: track.createdAt,
    updatedAt: track.updatedAt,
    verifiedAt: track.verifiedAt,
    integratedAt: track.integratedAt,
  };
}

function emptyDevTrackSummary(): DevTrackStatusSummary {
  return {
    total: 0,
    byStatus: {
      developing: 0, verifying: 0, verified: 0, rework_required: 0, abandoned: 0, integrated: 0,
    },
  };
}

function devTrackSummaryOf(tracks: readonly DevTrackRow[]): DevTrackStatusSummary {
  const summary = emptyDevTrackSummary();
  for (const track of tracks) {
    summary.total += 1;
    summary.byStatus[track.status] += 1;
  }
  return summary;
}

function emptyIntegrationSummary(): IntegrationBatchSummary {
  return {
    total: 0,
    byStatus: {
      pending: 0, gating: 0, merging: 0, regressing: 0,
      ready_for_release: 0, released: 0, failed: 0, aborted: 0,
    },
    readyForRelease: 0,
  };
}

function integrationSummaryOf(batches: readonly IntegrationBatchRow[]): IntegrationBatchSummary {
  const summary = emptyIntegrationSummary();
  for (const batch of batches) {
    summary.total += 1;
    summary.byStatus[batch.status] += 1;
    if (batch.status === 'ready_for_release') summary.readyForRelease += 1;
  }
  return summary;
}

function asIntegrationBatchView(batch: IntegrationBatchRow): IntegrationBatchView {
  return {
    id: batch.id,
    batchKey: batch.batchKey,
    targetBranch: batch.targetBranch,
    baseSha: batch.baseSha,
    candidateSha: batch.candidateSha,
    status: batch.status,
    trackKeys: [...batch.trackKeys],
    mergeOrder: batch.mergeOrder.filter((item): item is string => typeof item === 'string'),
    attempt: batch.attempt,
    reintegration: jsonArrayOf(batch.reintegration),
    regressions: batch.regressions.map(asRegressionView).filter((item): item is IntegrationRegressionView => item !== null),
    lastError: batch.lastError,
    release: jsonObjectOf(batch.release),
    readyAt: batch.readyAt,
    releasedAt: batch.releasedAt,
    createdAt: batch.createdAt,
    updatedAt: batch.updatedAt,
    releaseSha: batch.releaseSha,
    previousReleaseSha: batch.previousReleaseSha,
  };
}

/**
 * 一条库里的回归回执 → 协议投影；形状不合法的条目返回 null 由调用方过滤。
 *
 * 之所以逐条校验而不是盲转型：`regressions` 是 jsonb，历史行可能来自早期版本；
 * 直接把 `undefined` 透给 SDK 会让 UIG 渲染出「六个空门禁」，看起来像全绿。
 */
function asRegressionView(value: unknown): IntegrationRegressionView | null {
  if (!isPlainObject(value)) return null;
  const name = value.name;
  if (typeof name !== 'string' || name === '') return null;
  const count = (input: unknown): number => (Number.isSafeInteger(input) ? (input as number) : 0);
  return {
    name,
    exitCode: count(value.exitCode),
    durationMs: count(value.durationMs),
    failures: count(value.failures),
    skipped: count(value.skipped),
    passed: value.passed === true,
  };
}

/** 引擎的完整回执 → 协议投影（`IntegrationBatchResultView`）。 */
function asIntegrationResultView(result: IntegrationBatchResult): IntegrationBatchResultView {
  return {
    id: result.id,
    batchKey: result.batchKey,
    baseSha: result.baseSha,
    integratedSha: result.integratedSha,
    status: result.status,
    trackKeys: [...result.trackKeys],
    mergeOrder: [...result.mergeOrder],
    attempt: result.attempt,
    reintegrationRounds: result.reintegrationRounds,
    reintegration: jsonArrayOf(result.reintegration),
    conflictReport: jsonArrayOf(result.conflictReport),
    regressions: result.regressions.map(item => ({ ...item })),
    regressionSummary: {
      passed: result.regressionSummary.passed,
      checks: result.regressionSummary.checks.map(item => ({ ...item })),
      blockers: [...result.regressionSummary.blockers],
    },
    readyAt: result.readyAt,
    tracksIntegrated: result.tracksIntegrated,
    releaseActivated: false,
  };
}

/**
 * 按幂等键读一条开发版本（只读，`dev_tracks(idempotency_key)` 上有唯一索引）。
 *
 * 仓储没有公开「按幂等键读」的方法——它的 `create` 内部已经做了同样的判定并返回
 * 已有行。这里之所以还要先读一次：HTTP 需要区分「新建（201）」与「命中（200）」，
 * 而仓储的返回值形状无法表达这一点。查询走仓储自己的池，绝不另开连接。
 */
async function findByDevTrackIdempotencyKey(tracks: PgDevTracks, key: string): Promise<string | null> {
  const { rows } = await tracks.pool.query<{ id: string }>(
    'SELECT id FROM dev_tracks WHERE idempotency_key=$1', [key]);
  return rows[0]?.id ?? null;
}

/** 同上，读集成批次（`integration_batches(idempotency_key)` 上同样有唯一部分索引）。 */
async function findIntegrationIdempotencyKey(tracks: PgDevTracks, key: string): Promise<string | null> {
  const { rows } = await tracks.pool.query<{ id: string }>(
    'SELECT id FROM integration_batches WHERE idempotency_key=$1', [key]);
  return rows[0]?.id ?? null;
}

/**
 * 把幂等键绑到批次行上（只此一列，不改任何状态列）。
 *
 * 为什么不在建行时写入：批次行由**引擎**在锁内创建（`beginIntegration` 必须用引擎给的
 * id），引擎的调用形态里没有幂等键。HTTP 层是唯一知道幂等键的一方，因此在引擎返回后
 * 补写这一列。
 *
 * 并发语义（如实记录）：两个**同时**到达的同键请求都可能跑到这一步，此时第二个在
 * `integration:main` 资源锁上先拿到 `integration_busy`；真正被串行化的是写 `main`，
 * 幂等键只是让**已完成的**重复提交不再重跑（这正是调用方重试时需要的语义）。
 */
async function bindIntegrationIdempotencyKey(
  tracks: PgDevTracks, batchId: string, key: string,
): Promise<void> {
  await tracks.pool.query(
    'UPDATE integration_batches SET idempotency_key=$2 WHERE id=$1 AND idempotency_key IS NULL',
    [batchId, key],
  );
}

/**
 * 两个进程号必须以**嵌套对象**写进 `lastHealth`：读侧的 `asPreviewView` 只从
 * `lastHealth` 保留 health 自己的四个字段，扁平塞进去的 `apiPid` / `workerPid`
 * 会被裁掉。仓储的 `assertPreviewShape` 原样保留整个 `lastHealth`，因此
 * `processes` 能完整往返。
 */
function previewStateOf(running: RunningPreview): PreviewState {
  return {
    status: 'running',
    port: running.port,
    schema: running.schema,
    artifactDir: running.artifactDir,
    // 仓储的 `PreviewState.pid` 是单值列（唯一有 CHECK 约束的那个）；API 进程号写它，
    // 两个 PID 另存进 `lastHealth.processes`，读侧三级解析（见 `asPreviewView`）。
    pid: running.apiPid,
    startedAt: running.startedAt,
    lastHealth: {
      ok: running.health.ok,
      release: running.health.release,
      checkedAt: running.health.checkedAt,
      processes: { apiPid: running.apiPid, workerPid: running.workerPid },
      ...(running.health.statusCode === undefined ? {} : { statusCode: running.health.statusCode }),
    },
  };
}

/** 预览停止后写回仓储的 `PreviewState`：端口与 PID 一经停机即不再可信，一律不带。 */
function stoppedPreviewStateOf(
  previous: Record<string, unknown> | null,
  detail: { readonly error?: string },
): PreviewState {
  return {
    status: 'stopped',
    stoppedAt: new Date().toISOString(),
    // 保留 schema / artifactDir 的名字供人工排查；端口与 PID 已不成立，故不写。
    ...(typeof previous?.schema === 'string' ? { schema: previous.schema } : {}),
    ...(typeof previous?.artifactDir === 'string' ? { artifactDir: previous.artifactDir } : {}),
    ...(detail.error === undefined ? {} : { error: detail.error }),
  };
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
  /**
   * 开发版本仓储（M5 ②）。`/api/v1/dev-tracks*` 的全部端点都依赖真实的
   * `dev_tracks` 行，未注入时整组 503——空列表会让运维以为「确实没有开发版本」。
   */
  devTracks?: PgDevTracks;
  /**
   * 隔离预览引擎（M5 ②）。未注入时启停两条路由 503；**列表与创建仍然可用**
   * （预览只是轨道的一个附属事实，没有引擎不代表没有开发版本）。
   * `TrackPreviewManager` 结构性满足本接口，装配侧直接传实例即可。
   */
  previewManager?: PreviewEngine;
  /**
   * 集成执行入口（M5 ③）。签名直接复用引擎导出的 `runIntegrationBatch`。
   *
   * 未注入时 `POST /api/v1/integrations` 只做准入校验并按失败即拒的原则**不建批次**
   * （返回 503 并说明「本机没有集成执行器」）：建一个永远不会被执行的 `pending` 批次
   * 会让运维在 `integration_batches` 里看到一条假在途记录，比直接拒绝更难排查。
   */
  integrationRunner?: IntegrationRunner;
  /** 集成工作树的仓库根；缺省读 `AAP_CODE_REPO_ROOT`，再缺省 cwd。 */
  integrationRepoRoot?: string;
  /** 冻结安装根（门禁命令的执行体来源）；缺省由引擎取仓库根。 */
  integrationInstallRoot?: string;
  /** 隔离回归库连接串；缺省读 `AAP_M5_REGRESSION_DATABASE_URL`，缺失即引擎 fail-closed。 */
  integrationDatabaseUrl?: string;
  /**
   * 集成路由的 handler 超时（毫秒）。设计稿要求取 `REGRESSION_TIMEOUT_MS + 120s`，
   * 不是 Fastify 默认值——否则每次门禁都会被框架先掐断，看起来像「集成总是超时」。
   */
  integrationHandlerTimeoutMs?: number;
}

/**
 * 隔离预览引擎的结构化接口（M5 ②）。`TrackPreviewManager` 直接满足它。
 *
 * 只声明 HTTP 层真正用到的四个方法：起、停、列、停全部。收窄到这四个是刻意的——
 * 测试可以注入一个受控实现来验证「启停回写仓储」的完整链路，而不必真的拉起
 * `api + worker` 子进程；生产装配仍然传真实的管理器实例。
 */
export interface PreviewEngine {
  startPreview(options: {
    readonly trackId: string;
    readonly worktreePath?: string;
    readonly serverEntry?: string;
    readonly databaseUrl?: string;
    readonly dropSchemaOnStop?: boolean;
  }): Promise<RunningPreview>;
  stopPreview(trackId: string): Promise<{
    readonly trackId: string;
    readonly port: number;
    readonly schema: string;
    readonly schemaDropped: boolean;
    readonly artifactRemoved: boolean;
    readonly portReleased: boolean;
    readonly killed: boolean;
    readonly killFailed: readonly number[];
    readonly errors: readonly string[];
  }>;
  listRunningPreviews(): RunningPreview[];
  stopAll(): Promise<ReadonlyArray<{
    readonly trackId: string;
    readonly errors: readonly string[];
    readonly [key: string]: unknown;
  }>>;
}

/**
 * 集成引擎的**批次仓储适配层**：把引擎的写入序列桥接到 `PgDevTracks` 的状态机。
 *
 * 为什么需要它（Wave 1 两路各自正确、合起来却断的接线缺陷，已由本测试实测复现）：
 * - 引擎在门禁阶段直接写 `pending → merging`、`regressing → ready_for_release`，
 *   而且每处 `.catch(() => undefined)` 吞掉了错误（那是为内存替身写的容错）；
 * - 仓储的 `INTEGRATION_TRANSITIONS` 要求先进 `gating` 才能进 `merging`，且
 *   `regressing → ready_for_release` 不是合法转移（必须经 `merging`）。
 *
 * 真实后果：每一次状态写入都被静默丢弃，批次永远停在 `pending`，最终 `ready_for_release`
 * 抛 `invalid_transition` 让整批失败。适配层把这条差异吸收在**接线层**——不改引擎、
 * 不改仓储——策略是「目标态不被允许时，先走一个仓储允许的中间态再重试」，最多 4 步，
 * 否则把仓储自己的 `invalid_transition` 原样抛出（绝不无限循环）。
 *
 * 其余字段一律原样透传：`mergeOrder` / `regressions` / `error` / `candidateSha` /
 * `attempt` 都不改，回执仍可逐位复现。
 */
export function createIntegrationStoreBridge(tracks: PgDevTracks): IntegrationBatchStore {
  /** 中间态优先级：gating → merging → regressing。跳过当前状态，避免自环空转。 */
  const intermediates: readonly IntegrationBatchStatus[] = ['gating', 'merging', 'regressing'];

  const advance = async (batchId: string, patch: AdvanceIntegrationBatchInput): Promise<IntegrationBatchRow> => {
    for (let step = 0; step < 4; step += 1) {
      const current = await tracks.getIntegration(batchId);
      if (current === null) {
        throw new DevTrackError('not_found', `集成批次 ${batchId} 不存在。`, { id: batchId });
      }
      const allowed = INTEGRATION_TRANSITIONS[current.status] ?? [];
      if (allowed.includes(patch.status)) {
        return tracks.advanceIntegration(batchId, patch);
      }
      const next = intermediates.find(state => state !== current.status && allowed.includes(state));
      if (next === undefined) break;
      await tracks.advanceIntegration(batchId, { status: next });
    }
    // 走到这里说明仓储确实不允许这条路径：把仓储自己的判断原样抛出来，不伪造成功。
    return tracks.advanceIntegration(batchId, patch);
  };

  return {
    beginIntegration: input => tracks.beginIntegration(input),
    advanceIntegration: (batchId, patch) => advance(batchId, patch),
    markTracksIntegrated: async (trackKeys, candidateSha) => {
      // 轨道翻转必须带批次证据：仓储的 `advance` 要求 `batchId` 指向一个
      // `ready_for_release` / `released` 且候选提交就绪的批次，否则 `integration_not_ready`。
      const ready = (await tracks.listIntegrations({ status: 'ready_for_release', limit: SUMMARY_READ_LIMIT }))
        .find(row => row.candidateSha === candidateSha && trackKeys.every(key => row.trackKeys.includes(key)));
      if (!ready) return;
      for (const key of trackKeys) {
        const track = await tracks.getByKey(key);
        if (track === null) continue;
        await tracks.advance(track.id, { status: 'integrated', batchId: ready.id });
      }
    },
  };
}

/** 集成执行入口的最小结构接口：`runIntegrationBatch` 直接满足它，测试可注入受控实现。 */export interface IntegrationRunner {
  (input: {
    readonly repoRoot: string;
    readonly installRoot?: string;
    readonly regressionDatabaseUrl?: string;
    readonly store: IntegrationBatchStore;
    readonly locks: { withResource<T>(
      resourceKey: string, owner: { taskId: string; version: number }, leaseMs: number, fn: () => Promise<T>,
    ): Promise<T> };
    readonly batch: {
      readonly batchId: string;
      readonly batchKey: string;
      readonly baseSha: string;
      readonly tracks: readonly IntegrationTrackInput[];
    };
    readonly signal: AbortSignal;
  }): Promise<IntegrationBatchResult>;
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
  const devTracks = options.devTracks ?? null;
  const previewManager = options.previewManager ?? null;
  const integrationRunner = options.integrationRunner ?? null;
  /** 引擎写入批次状态时走的适配层（见 `createIntegrationStoreBridge` 的说明）。 */
  const integrationStore = devTracks === null ? null : createIntegrationStoreBridge(devTracks);
  /**
   * 集成工作树的仓库根。缺省读 `AAP_CODE_REPO_ROOT`，再缺省 cwd——与 worker 侧
   * `createCodeExecutors` 的解析口径一致，绝不从请求里取（那等于让调用方决定在哪个
   * 仓库上写 `main`）。
   */
  const integrationRepoRoot = (): string => resolve(
    options.integrationRepoRoot ?? process.env.AAP_CODE_REPO_ROOT ?? '.',
  );
  /**
   * 集成路由的 handler 超时：缺省 `REGRESSION_TIMEOUT_MS + 120s`（45 分钟 + 2 分钟）。
   * 显式配置必须是正的安全整数，非法值直接回落到默认——这里是「别被框架掐断」的
   * 保护网，不因一个手误把门禁变成 60 秒超时。
   */
  const integrationHandlerTimeoutMs = (): number => {
    const fallback = 45 * 60_000 + 120_000;
    const configured = options.integrationHandlerTimeoutMs;
    return Number.isSafeInteger(configured) && (configured as number) > 0 ? (configured as number) : fallback;
  };
  /**
   * 隔离回归库连接串。显式注入优先，其次 `AAP_M5_REGRESSION_DATABASE_URL`；
   * 两者都没有时返回 null，让引擎 fail-closed——**绝不**回落到 `AAP_DATABASE_URL`
   * （那会把全量回归写进生产库）。
   */
  const resolveRegressionDatabaseUrl = (): string | null => {
    const explicit = (options.integrationDatabaseUrl ?? '').trim();
    if (explicit !== '') return explicit;
    const fromEnv = (process.env.AAP_M5_REGRESSION_DATABASE_URL ?? '').trim();
    return fromEnv === '' ? null : fromEnv;
  };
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
    // 开发版本的错误分三档：入参非法 400、不存在 404、状态机/键冲突 409。
    // 原因码随响应体一起给出——调用方按 `reason` 分流，不解析中文文案。
    if (error instanceof DevTrackError) {
      const status = devTrackStatusOf(error.reason);
      return reply.code(status).send({ message: error.message, reason: error.reason });
    }
    // 预览引擎的错误：容量满与「已在运行/未运行」是状态冲突（409），入参与目录/产物
    // 约束是 400，其余（起不来、探活失败、强杀失败）是 502——那是外部进程的真实故障，
    // 不是调用方的错。
    if (error instanceof TrackPreviewError) {
      const status = previewStatusOf(error.reason);
      return reply.code(status).send({
        message: error.message, reason: error.reason,
        ...(error.details ? { details: error.details as JsonObject } : {}),
      });
    }
    // 集成引擎的错误：准入被拒是 409 且带完整 `rejects`；基线漂移/被他人推进同样是
    // 409（那是「现状与批次声明不符」）；锁被占用是 409；缺隔离回归库是 503（本机
    // 配置缺失，不是调用方的错）；其余集成失败是 502。
    if (error instanceof IntegrationError) {
      const status = integrationStatusOf(error.reason);
      return reply.code(status).send({
        message: error.message,
        reason: error.reason,
        ...('rejects' in error && Array.isArray((error as { rejects?: unknown }).rejects)
          ? { rejects: (error as { rejects: IntegrationRejectView[] }).rejects }
          : {}),
        ...(error.worktreePath === undefined ? {} : { worktreePath: error.worktreePath }),
      });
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
  // M5 / v14d ②：多版本并行开发的 HTTP 入口。
  //
  // 六条入口的 fail-closed 边界（每条都写在对应路由上）：
  //  - 未装配 `PgDevTracks` → `/dev-tracks*` 与 `/integrations*` 整组 503；
  //  - 未装配预览引擎 → 启动/停止两条 503（列表与创建**不受影响**：没有引擎不代表
  //    没有开发版本，把列表也关掉会让运维彻底看不见轨道）；
  //  - 未装配集成执行器 → POST /integrations 503 且**绝不建批次**（见 CreateApiOptions）。
  //
  // 幂等的两种形状在这里刻意分开：
  //  - 建轨道：同一 `idempotency-key` 返回同一行（仓储保证），重复键冲突 409；
  //  - 启停预览：靠资源状态天然幂等——启动时已运行返回当前预览，停止时未运行返回
  //    `alreadyStopped: true`，不需要也不接受幂等键。
  // -------------------------------------------------------------------------
  const requireDevTracks = (reply: FastifyReply): PgDevTracks | null => {
    if (!devTracks) {
      void reply.code(503).send({ message: '当前服务未装配开发版本仓储。' });
      return null;
    }
    return devTracks;
  };
  const requirePreviewManager = (reply: FastifyReply): PreviewEngine | null => {
    if (!previewManager) {
      void reply.code(503).send({ message: '当前服务未装配隔离预览引擎。' });
      return null;
    }
    return previewManager;
  };

  app.get<{ Querystring: DevTracksQuery }>(`${prefix}/dev-tracks`, {
    schema: { querystring: devTracksQuery },
  }, async (request, reply) => {
    const tracks = requireDevTracks(reply);
    if (!tracks) return reply;
    const limit = request.query.limit === undefined ? DEV_TRACKS_DEFAULT_LIMIT : Number(request.query.limit);
    // 边界先拒一次：`limit=0` / `limit=999` 语义清楚是入参问题，不该落到仓储抛错变 500。
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEV_TRACKS_MAX_LIMIT) {
      return reply.code(400).send({ message: `limit 必须是 1 到 ${DEV_TRACKS_MAX_LIMIT} 的整数。` });
    }
    const filter = {
      ...(request.query.status === undefined ? {} : { status: request.query.status }),
      ...(request.query.baseSha === undefined ? {} : { baseSha: request.query.baseSha }),
    };
    // 两次读取：当前页与汇总。汇总不按 `limit` 截断，否则 `summary.total` 恒等于页大小，
    // 调用方无法回答「总共有多少个开发版本」。汇总自身的上界是 `SUMMARY_READ_LIMIT`
    // （与仓储 `list` 的合法上界 1000 相同）：超过 1000 个命中行时计数到此为止，
    // 那是运维该先归档一批轨道的信号，不是本接口该静默消化的情况。
    const [page, all] = await Promise.all([
      tracks.list({ ...filter, limit }),
      tracks.list({ ...filter, limit: SUMMARY_READ_LIMIT }),
    ]);
    const view: DevTrackListView = {
      tracks: page.map(asDevTrackView),
      summary: devTrackSummaryOf(all),
      stableReleaseSha: releaseSha,
    };
    return reply.header('cache-control', 'no-store').send(view);
  });

  app.post<{ Body: CreateDevTrackInput }>(`${prefix}/dev-tracks`, {
    schema: { body: devTrackCreateBody },
  }, async (request, reply) => {
    const tracks = requireDevTracks(reply);
    if (!tracks) return reply;
    const rawKey = request.headers['idempotency-key'];
    const idempotencyKey = typeof rawKey === 'string' ? rawKey.trim() : '';
    // 幂等键给了就必须合法：悄悄丢弃一个格式错误的键会把「重复提交」变成「重复创建」。
    if (idempotencyKey !== '' && !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
      return reply.code(400).send({ message: 'Idempotency-Key 必须是 1 到 200 个可打印字符。' });
    }
    // 幂等命中判定用 `getByKey` 之外的第二条路径：轨道键是业务键、幂等键是另一列。
    // 仓储没有「按幂等键读」的公开方法，因此这里直接在仓储自己的池上做一次只读查询——
    // 不写第二份语义，只读 `dev_tracks(idempotency_key)` 这个带唯一索引的列。
    const existing = idempotencyKey === '' ? null : await findByDevTrackIdempotencyKey(tracks, idempotencyKey);
    const created = await tracks.create({
      trackKey: request.body.trackKey,
      title: request.body.title.trim(),
      requirementRef: request.body.requirementRef.trim(),
      baseSha: request.body.baseSha,
      branch: request.body.branch.trim(),
      worktreePath: request.body.worktreePath.trim(),
      ...(request.body.changedPaths === undefined ? {} : { changedPaths: request.body.changedPaths }),
      ...(request.body.taskId === undefined ? {} : { taskId: request.body.taskId }),
      ...(idempotencyKey === '' ? {} : { idempotencyKey }),
    });
    // 201 只在真的新建时给出；同幂等键命中已有行是 200（与 POST /tasks 的形状一致）。
    return reply.code(existing === null ? 201 : 200).header('cache-control', 'no-store').send(asDevTrackView(created));
  });

  app.post<{ Params: { id: string }; Body: { keepSchema?: boolean } }>(
    `${prefix}/dev-tracks/:id/preview/start`,
    { schema: { params: idParams, body: devTrackPreviewStartBody } },
    async (request, reply) => {
      const tracks = requireDevTracks(reply);
      if (!tracks) return reply;
      const manager = requirePreviewManager(reply);
      if (!manager) return reply;
      // 轨道必须存在：否则会起一个没有任何归属的预览实例（端口/schema/进程都成了孤儿）。
      const track = await tracks.get(request.params.id);
      if (!track) return reply.code(404).send({ message: `轨道 ${request.params.id} 不存在。` });

      const running = manager.listRunningPreviews().find(item => item.trackId === track.id) ?? null;
      if (running !== null) {
        // 已在运行：返回当前预览而不是报错。同时把已知状态再写回一次仓储，保证
        // 「运行中」这件事在库里也是最新的（进程可能是在另一次请求里起来的）。
        const recorded = await tracks.recordPreview(track.id, previewStateOf(running));
        const view: DevTrackPreviewView = {
          track: asDevTrackView(recorded),
          preview: asPreviewView(recorded.preview) ?? {
            status: 'running', port: running.port, baseUrl: `http://127.0.0.1:${running.port}`,
            schema: running.schema, artifactDir: running.artifactDir, apiPid: running.apiPid,
            workerPid: running.workerPid, health: { ...running.health }, startedAt: running.startedAt,
            stoppedAt: null, error: null,
          },
        };
        return reply.header('cache-control', 'no-store').send(view);
      }

      // 先落 `starting`：预览是长操作（含建 schema、跑迁移、起两个进程、探活），
      // 中途失败时运维要能看到「刚才有人试过启动」而不是一条没有任何痕迹的空记录。
      const startingAt = new Date().toISOString();
      await tracks.recordPreview(track.id, {
        status: 'starting',
        ...(typeof track.preview?.schema === 'string' ? { schema: track.preview.schema } : {}),
        startedAt: startingAt,
      });
      try {
        const started = await manager.startPreview({
          trackId: track.id,
          worktreePath: track.worktreePath,
          ...(request.body.keepSchema === true ? { dropSchemaOnStop: false } : {}),
        });
        const recorded = await tracks.recordPreview(track.id, previewStateOf(started));
        const view: DevTrackPreviewView = {
          track: asDevTrackView(recorded),
          preview: asPreviewView(recorded.preview) ?? {
            status: 'running', port: started.port, baseUrl: started.baseUrl, schema: started.schema,
            artifactDir: started.artifactDir, apiPid: started.apiPid, workerPid: started.workerPid,
            health: { ...started.health }, startedAt: started.startedAt, stoppedAt: null, error: null,
          },
        };
        return reply.code(201).header('cache-control', 'no-store').send(view);
      } catch (error) {
        // 失败也要如实写回：`failed` + 原因码。绝不把失败吞掉、也不留下一行 `starting`。
        const reason = error instanceof TrackPreviewError ? error.reason : 'start_failed';
        const detail = error instanceof Error ? error.message : String(error);
        await tracks.recordPreview(track.id, {
          status: 'failed',
          ...(typeof track.preview?.schema === 'string' ? { schema: track.preview.schema } : {}),
          startedAt: startingAt,
          error: `${reason}: ${detail.slice(0, 2000)}`,
        }).catch(() => undefined);
        throw error;
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { dropSchema?: boolean } }>(
    `${prefix}/dev-tracks/:id/preview/stop`,
    { schema: { params: idParams, body: devTrackPreviewStopBody } },
    async (request, reply) => {
      const tracks = requireDevTracks(reply);
      if (!tracks) return reply;
      const manager = requirePreviewManager(reply);
      if (!manager) return reply;
      const track = await tracks.get(request.params.id);
      if (!track) return reply.code(404).send({ message: `轨道 ${request.params.id} 不存在。` });

      const running = manager.listRunningPreviews().find(item => item.trackId === track.id) ?? null;
      if (running === null) {
        // 幂等停止：本来就没在跑。仍把状态回写成 `stopped`（它是事实），并如实告诉
        // 调用方这次没有可清理的东西——绝不伪造 `schemaDropped: true`。
        // 已经是 `stopped` 时保留原有的 `stoppedAt`：重复点停止不该刷新停机时间。
        const previous = track.preview;
        const stoppedAt = typeof previous?.stoppedAt === 'string' ? previous.stoppedAt : new Date().toISOString();
        const recorded = await tracks.recordPreview(track.id, {
          ...stoppedPreviewStateOf(previous, {}),
          stoppedAt,
        });
        const view: DevTrackPreviewStopView = {
          track: asDevTrackView(recorded),
          preview: asPreviewView(recorded.preview) ?? {
            status: 'stopped', port: null, baseUrl: null, schema: null, artifactDir: null,
            apiPid: null, workerPid: null, health: null, startedAt: null,
            stoppedAt, error: null,
          },
          alreadyStopped: true,
          schemaDropped: false,
          artifactRemoved: false,
          portReleased: true,
          errors: [],
        };
        return reply.header('cache-control', 'no-store').send(view);
      }

      // **schema 的保留/丢弃在启动时就已定死**（`keepSchema` 传给引擎，引擎据此决定
      // `dropSchemaOnStop`），停机路径没有改口入口，引擎也不会把该标志投影给调用方。
      // 因此这里不假装能推翻它：照常停机，**如实回报**实际结果；调用方要求的形态没有
      // 兑现时，把这条事实写进 `errors`（例如要求保留却被删掉），绝不静默掩盖。
      const dropSchema = request.body.dropSchema !== false;
      const outcome = await manager.stopPreview(track.id);
      const retentionMismatch = dropSchema !== outcome.schemaDropped
        ? [dropSchema
          ? '预览 schema 未被删除（该实例启动时声明了 keepSchema，需人工 DROP SCHEMA 清理）。'
          : '预览 schema 已被删除（保留 schema 必须在启动时用 keepSchema: true 声明，停机无法追溯改变）。']
        : [];
      const errors = [...outcome.errors, ...retentionMismatch];
      const recorded = await tracks.recordPreview(
        track.id,
        stoppedPreviewStateOf(track.preview, errors.length ? { error: errors.join('；') } : {}),
      );
      const view: DevTrackPreviewStopView = {
        track: asDevTrackView(recorded),
        preview: asPreviewView(recorded.preview) ?? {
          status: 'stopped', port: outcome.port, baseUrl: null, schema: outcome.schema,
          artifactDir: null, apiPid: null, workerPid: null, health: null, startedAt: null,
          stoppedAt: new Date().toISOString(), error: null,
        },
        alreadyStopped: false,
        schemaDropped: outcome.schemaDropped,
        artifactRemoved: outcome.artifactRemoved,
        portReleased: outcome.portReleased,
        errors: [...errors],
      };
      return reply.header('cache-control', 'no-store').send(view);
    },
  );

  // -------------------------------------------------------------------------
  // M5 / v14d ③：集成批次的列表与触发。
  //
  // 触发是**长事务**（含全量回归）：本层同步执行并返回终态，不引入后台队列。
  // handler 超时取 `REGRESSION_TIMEOUT_MS + 120s`，不是 Fastify 默认值。
  // 本层绝不调用 `aap-release`：集成最多产出 `ready_for_release`。
  // -------------------------------------------------------------------------
  app.get<{ Querystring: IntegrationsQuery }>(`${prefix}/integrations`, {
    schema: { querystring: integrationsQuery },
  }, async (request, reply) => {
    const tracks = requireDevTracks(reply);
    if (!tracks) return reply;
    const limit = request.query.limit === undefined ? DEV_TRACKS_DEFAULT_LIMIT : Number(request.query.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEV_TRACKS_MAX_LIMIT) {
      return reply.code(400).send({ message: `limit 必须是 1 到 ${DEV_TRACKS_MAX_LIMIT} 的整数。` });
    }
    const filter = request.query.status === undefined ? {} : { status: request.query.status };
    const [page, all] = await Promise.all([
      tracks.listIntegrations({ ...filter, limit }),
      tracks.listIntegrations({ ...filter, limit: SUMMARY_READ_LIMIT }),
    ]);
    const view: IntegrationBatchListView = {
      batches: page.map(asIntegrationBatchView),
      summary: integrationSummaryOf(all),
      stableReleaseSha: releaseSha,
    };
    return reply.header('cache-control', 'no-store').send(view);
  });

  const runIntegrationGuarded = async (
    request: {
      readonly body: { batchKey: string; trackKeys: string[]; baseSha?: string };
      readonly headers: Record<string, string | string[] | undefined>;
    },
    reply: FastifyReply,
  ) => {
    const tracks = requireDevTracks(reply);
    if (!tracks) return reply;
    const unique = new Set(request.body.trackKeys);
    if (unique.size !== request.body.trackKeys.length) {
      // 重复轨道是语义拒绝而不是格式错误：准入守卫本身也要判 `track_duplicate`，
      // 这里先拒一次只是为了在**建批次之前**就挡下，避免留下一条必然失败的批次行。
      const rejects: IntegrationRejectView[] = request.body.trackKeys
        .filter((key, index, list) => list.indexOf(key) !== index)
        .map(key => asRejectView({ trackKey: key, code: 'track_duplicate', detail: `轨道 ${key} 在批次内重复。` }));
      return reply.code(409).send({
        message: '批次内存在重复轨道。', accepts: false, rejects,
      });
    }
    const baseSha = request.body.baseSha;
    // 准入守卫：只读，不建批次、不碰 main。任一拒绝立刻 409 并逐条回传原因码。
    const guard = await tracks.assertIntegrable(request.body.trackKeys, {
      ...(baseSha === undefined ? {} : { baseSha }),
    });
    if (!guard.ok) {
      const rejects = guard.rejects.map(asRejectView);
      const response: TriggerIntegrationResponseView = {
        accepted: false, batch: null, result: null, rejects,
      };
      return reply.code(409).header('cache-control', 'no-store').send(response);
    }
    if (!integrationRunner) {
      // 没有执行器就**不建批次**：一条永远不会被推进的 pending 行比一句明确的
      // 503 更难排查（运维会以为「集成卡住了」而不是「本机没装集成」）。
      return reply.code(503).send({
        message: '当前服务未装配集成执行器：准入已通过，但不会建批次。请配置 integrationRunner 后重试。',
        accepts: true,
        rejects: [],
      });
    }
    // 批次基线：显式给出则用之；否则取全部轨道共同的开发基线。
    //
    // 缺省路径必须先证明「共同」：`assertIntegrable` 只在调用方给出 `baseSha` 时判
    // `base_sha_diverged`，不给时它无从比较。若直接取第一条轨道的基线，跨基线的轨道
    // 会带着一个不属于自己的批次基线进入合流——那是「盲合」，M5 明令禁止。因此这里
    // 逐条比对，不一致就按同一原因码拒绝（绝不自动 rebase，也不挑一个看起来对的）。
    let effectiveBaseSha: string;
    if (baseSha !== undefined) {
      effectiveBaseSha = baseSha;
    } else {
      const declared = guard.tracks.map(track => track.baseSha);
      const shared = declared[0]!;
      const divergent = guard.tracks.filter(track => track.baseSha !== shared);
      if (divergent.length > 0) {
        const response: TriggerIntegrationResponseView = {
          accepted: false,
          batch: null,
          result: null,
          rejects: divergent.map(track => asRejectView({
            trackKey: track.trackKey,
            code: 'base_sha_diverged',
            detail: `轨道基线 ${track.baseSha} 与本批次基线 ${shared} 不一致；跨基线合流必须先 rebase。`,
          })),
        };
        return reply.code(409).header('cache-control', 'no-store').send(response);
      }
      effectiveBaseSha = shared;
    }
    const rawKey = request.headers['idempotency-key'];
    const idempotencyKey = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (idempotencyKey !== '' && !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
      return reply.code(400).send({ message: 'Idempotency-Key 必须是 1 到 200 个可打印字符。' });
    }
    if (idempotencyKey !== '') {
      const existingId = await findIntegrationIdempotencyKey(tracks, idempotencyKey);
      const existing = existingId === null ? null : await tracks.getIntegration(existingId);
      if (existing) {
        // 幂等命中：返回已有批次，**不重跑集成**。重跑会在 `main` 上再叠一个候选提交，
        // 那正是「一次点击推两次」的来源。
        const response: TriggerIntegrationResponseView = {
          accepted: true, batch: asIntegrationBatchView(existing), result: null, rejects: [],
        };
        return reply.header('cache-control', 'no-store').send(response);
      }
    }
    // 批次 id 在**调用引擎之前**生成：引擎用它派生临时分支、工作树与资源锁 owner。
    const batchId = randomUUID();
    // 长事务：handler 超时与引擎侧取消共用同一个信号，框架掐断时引擎也能及时停手。
    const signal = AbortSignal.timeout(integrationHandlerTimeoutMs());
    let result: IntegrationBatchResult;
    try {
      result = await integrationRunner({
        repoRoot: integrationRepoRoot(),
        ...(options.integrationInstallRoot === undefined ? {} : { installRoot: options.integrationInstallRoot }),
        // 回归库只认显式配置：缺 `AAP_M5_REGRESSION_DATABASE_URL` 时**不传**，
        // 让引擎 fail-closed 报 `regression_database_missing`——绝不回落到生产库。
        ...(resolveRegressionDatabaseUrl() === null
          ? {}
          : { regressionDatabaseUrl: resolveRegressionDatabaseUrl() as string }),
        store: integrationStore!,
        // 串行仲裁复用 `PgRerun` 的资源锁（`integration:main` 是资源键，不是进程锁）。
        locks: rerun,
        batch: {
          batchId,
          batchKey: request.body.batchKey,
          baseSha: effectiveBaseSha,
          tracks: guard.tracks.map((track): IntegrationTrackInput => ({
            trackId: track.id,
            trackKey: track.trackKey,
            status: track.status,
            baseSha: track.baseSha,
            headSha: track.headSha,
            reviewReadyToMerge: track.reviewReadyToMerge,
            reviewP0Count: track.reviewP0Count,
            verificationPassed: track.verification.passed && track.verification.checks.every(check => check.passed),
          })),
        },
        signal,
      });
    } catch (error) {
      // 失败批次由引擎写库（`advanceIntegration` 到 `failed`）；这里只把错误交给
      // 全局处理器翻成稳定状态码 + 原因码，绝不吞掉、也绝不伪造成功。
      // 幂等键同样补写：失败的批次再提交一次不该被当成「新批次」重复跑。
      if (idempotencyKey !== '') {
        await bindIntegrationIdempotencyKey(tracks, batchId, idempotencyKey).catch(() => undefined);
      }
      throw error;
    }
    if (idempotencyKey !== '') {
      await bindIntegrationIdempotencyKey(tracks, batchId, idempotencyKey).catch(() => undefined);
    }
    const latest = await tracks.getIntegration(batchId);
    const response: TriggerIntegrationResponseView = {
      accepted: true,
      batch: latest === null ? null : asIntegrationBatchView(latest),
      result: asIntegrationResultView(result),
      rejects: [],
    };
    return reply.code(200).header('cache-control', 'no-store').send(response);
  };

  app.post<{ Body: { batchKey: string; trackKeys: string[]; baseSha?: string } }>(
    `${prefix}/integrations`,
    {
      schema: { body: integrationCreateBody },
      // 设计稿要求：不是 Fastify 默认的 60s，否则每次门禁都会被框架先掐断。
      handlerTimeout: integrationHandlerTimeoutMs(),
    },
    async (request, reply) => runIntegrationGuarded(request, reply),
  );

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
