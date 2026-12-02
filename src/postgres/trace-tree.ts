import type { Pool, PoolClient } from 'pg';
import { isSensitiveEnvKey, type JsonValue } from '@aap/core';
import type { GoalSpec, TaskStatus, TraceWorkflowSnapshotView } from '@aap/sdk';
import { COMPOSED_CAPABILITY, pinnedSnapshot, SNAPSHOT_KEY } from '../delivery/composition.ts';
// 分层边界（M7 Wave 1A）：`src/postgres` **绝不**反向 import `src/orchestration`。
// 存储层只认识「评审工作流的键」这一条字符串契约，键值由
// `tests/m7-workflow-registry.test.ts` 与 `CODE_REVIEW_WORKFLOW_ID` 做一致性断言
// 锁死；调用方可用 `options.reviewWorkflowId` 注入别的键（例如测试替身）。
export const DEFAULT_CODE_REVIEW_WORKFLOW_ID = 'agent.code-review.v1';
import type { ApprovalKind, ApprovalStatus } from './approvals.ts';
import type { OperationStatus } from './ledger.ts';
import { TaskMissing } from './tasks.ts';

export interface TraceTreeRoutingSummary {
  readonly profile: string;
  readonly rule: string;
  readonly decisionDigest: string;
  readonly totalCostMinor: number;
  readonly totalSteps: number;
}

export interface TraceTreeApprovalItem {
  readonly id: string;
  readonly kind: ApprovalKind;
  readonly title: string;
  readonly status: ApprovalStatus;
  readonly decisionBy: string | null;
  readonly createdAt: string;
  readonly decidedAt: string | null;
}

export interface TraceTreeExternalReceipt {
  readonly key: string;
  readonly externalRequestId: string | null;
  readonly authorizationId: string;
  readonly action: string;
  readonly scope: string;
  readonly status: OperationStatus;
  readonly reservedMinor: number;
  readonly settledMinor: number | null;
  readonly receiptId: string | null;
  readonly updatedAt: string;
}

export interface TraceTreeCostSummary {
  readonly estimatedRoutingCostMinor: number;
  readonly ledgerReservedMinor: number;
  readonly ledgerSettledMinor: number;
  readonly externalOperationCount: number;
  readonly approvalCount: number;
  readonly pendingApprovalCount: number;
}

export interface TraceTreeAgentState {
  readonly executor: 't3' | 'local-cli';
  readonly phase: string;
  readonly status: 'starting' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  readonly sessionId: string | null;
  readonly projectId: string | null;
  readonly harness: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly detail: string | null;
  readonly startedAt: string;
  readonly updatedAt: string;
}

export interface TraceTreeStepTiming {
  readonly stepId: string;
  readonly key: string;
  readonly attempt: number;
  readonly status: 'completed' | 'failed' | 'deferred' | 'late_receipt' | 'running';
  readonly durationMs: number | null;
  readonly error: string | null;
}

export interface TraceTreeExecutionSummary {
  readonly totalDurationMs: number;
  readonly retryCount: number;
  readonly deferCount: number;
  readonly failedStepCount: number;
  readonly actualLlmCost: number;
  readonly totalTokens: number;
  readonly steps: readonly TraceTreeStepTiming[];
}

export interface TraceTreeAggregateExecution {
  readonly totalDurationMs: number;
  readonly retryCount: number;
  readonly deferCount: number;
  readonly failedStepCount: number;
  readonly actualLlmCost: number;
  readonly totalTokens: number;
}

export interface TraceTreeNode {
  readonly taskId: string;
  readonly parentTaskId: string | null;
  readonly depth: number;
  readonly title: string;
  readonly workflow: string;
  readonly status: TaskStatus;
  readonly version: number;
  readonly goal: GoalSpec | null;
  readonly delivery: {
    readonly artifactId: string;
    readonly sha256: string;
    readonly summary: string | null;
  } | null;
  /** 当前计划版本的步骤数。 */
  readonly stepCount: number;
  /** 该任务全部版本的追加事件数。 */
  readonly eventCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly routing: TraceTreeRoutingSummary | null;
  readonly workflowSnapshot?: TraceWorkflowSnapshotView;
  readonly codeArtifacts: {
    readonly commitSha: string | null;
    readonly branch: string | null;
    readonly reviewReadyToMerge: boolean | null;
    readonly p0Count: number | null;
  };
  readonly approvals: readonly TraceTreeApprovalItem[];
  readonly operationKeys: readonly string[];
  readonly agentState: TraceTreeAgentState | null;
  readonly execution: TraceTreeExecutionSummary;
  readonly frozenInput?: Record<string, unknown> | null;
}

/**
 * Trace 链路里没能完整回读的环节。缺失一律如实记录，绝不静默丢弃，
 * 也绝不为缺口编造空对象。
 */
export interface TraceTreeGap {
  readonly kind:
    | 'depth_truncated'
    | 'nodes_truncated'
    | 'contexts_truncated'
    | 'events_truncated'
    | 'operation_keys_truncated'
    | 'unattributed_context'
    | 'invalid_routing_payload'
    | 'missing_ledger_operation';
  /** 缺口所属任务；深度/节点截断记在最后一个被保留的父任务上。 */
  readonly taskId?: string;
  readonly detail: string;
}

export interface TraceTreeSnapshot {
  readonly rootTaskId: string;
  readonly nodes: readonly TraceTreeNode[];
  readonly externalReceipts: readonly TraceTreeExternalReceipt[];
  readonly costSummary: TraceTreeCostSummary;
  readonly executionSummary: TraceTreeAggregateExecution;
  /** 是否存在任何 `*_truncated` 缺口：为 true 时 `nodes` 只是真实树的受控子集。 */
  readonly truncated: boolean;
  /** 未采信或未能回读的环节，按 kind / taskId / detail 确定性排序。 */
  readonly gaps: readonly TraceTreeGap[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_MAX_DEPTH = 8;
/**
 * 深度硬顶：调用方只能在此范围内收窄，超限直接拒绝而不是扫描更深。
 *
 * 导出是为了让 HTTP 边界与仓储共用同一个数字：两边各写一份时，边界放行的入参
 * 会在仓储层抛错，表现为中段 500 而不是入参错误 400（v12 Wave 2 P0-5）。
 */
export const MAX_TRACE_DEPTH = 16;
const DEFAULT_MAX_NODES = 200;
/** 节点数硬顶：高基数任务树必须显式截断并记缺口，不允许无界展开。 */
export const MAX_TRACE_NODES = 200;
/** 每个节点最多回读的最新事件条数；事件总数仍用 COUNT(*) 精确统计。 */
const MAX_EVENTS_PER_NODE = 200;
/** 单次读取共享上下文的行数硬顶，超出部分如实进 `contexts_truncated` 缺口。 */
const MAX_CONTEXT_ROWS = 2000;
/** 每个节点最多采纳的 operationKey 数量，防止不可信载荷放大账本查询。 */
const MAX_OPERATION_KEYS_PER_NODE = 50;
const KEY_DEPTH_LIMIT = 8;
const IN_FLIGHT: readonly OperationStatus[] = ['reserved', 'dispatching', 'unknown'];

interface NodeRef {
  taskId: string;
  parentTaskId: string | null;
  depth: number;
}

interface CodeArtifactsDraft {
  commitSha: string | null;
  branch: string | null;
  reviewReadyToMerge: boolean | null;
  p0Count: number | null;
}

interface NodeDraft extends CodeArtifactsDraft {
  taskId: string;
  parentTaskId: string | null;
  depth: number;
  title: string;
  workflow: string;
  status: TaskStatus;
  version: number;
  goal: GoalSpec | null;
  delivery: TraceTreeNode['delivery'];
  stepCount: number;
  eventCount: number;
  createdAt: string;
  updatedAt: string;
  routing: TraceTreeRoutingSummary | null;
  workflowSnapshot?: TraceWorkflowSnapshotView;
  approvals: TraceTreeApprovalItem[];
  operationKeys: Set<string>;
  agentState: TraceTreeAgentState | null;
  frozenInput?: Record<string, unknown> | null;
}

interface TaskRow {
  id: string;
  title: string;
  workflow: string;
  status: TaskStatus;
  version: number;
  goal: unknown;
  input: unknown;
  workflowSnapshot: JsonValue;
  stepCount: string | number;
  eventCount: string | number;
  createdAt: Date;
  updatedAt: Date;
}

interface DelegationRow {
  parentTaskId: string;
  childTaskId: string;
}

interface DeliveryRow {
  taskId: string;
  capability: string;
  output: unknown;
}

interface ContextRow {
  id: string;
  scope: 'task' | 'project';
  scopeId: string;
  projectId: string;
  key: string;
  payload: unknown;
  /** 写入方自报的任务 ID；评审证据的身份核验依赖它与 scope_id 一致。 */
  authorTaskId: string | null;
  /** 只用于按「最新优先」合并两组来源；不进入任何对外字段。 */
  createdAt: Date;
  version: number;
}

interface ApprovalRow {
  id: string;
  taskId: string;
  kind: ApprovalKind;
  title: string;
  status: ApprovalStatus;
  decisionBy: string | null;
  createdAt: Date;
  decidedAt: Date | null;
}

interface EventRow {
  taskId: string;
  kind: string;
  data: unknown;
  at: Date | string;
}

interface OperationRow {
  key: string;
  authorizationId: string;
  action: string;
  scope: string;
  status: OperationStatus;
  amountMinor: string | number;
  settledMinor: string | number | null;
  externalRequestId: string | null;
  receiptId: string | null;
  updatedAt: Date;
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 只接受原样字符串，绝不裁剪：摘要、幂等键与分支名必须按存储字节回读。
function exactText(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length >= 1 && value.length <= max ? value : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function minorOf(value: string | number | null): number | null {
  if (value === null) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

const TRACE_REDACTED = '[REDACTED]';
const TRACE_USER_PATH = '<USER_PATH>';
const TRACE_POSTGRES_URL = /postgres(?:ql)?:\/\/[^\s"'<>]+/g;
const TRACE_BEARER_TOKEN = /Bearer\s+[A-Za-z0-9._-]{8,}/g;
// 要求前置边界，防止 "aap-task-trace-v2" 等普通标识符内的 "sk-..." 被误脱敏。
const TRACE_SK_KEY = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{12,}/g;
const TRACE_ASSIGNED_SECRET = /(?:api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,"';}]+/gi;
const TRACE_WINDOWS_USER_PATH = /[A-Za-z]:\\Users\\[^\s"'<>]+/g;
const TRACE_MAC_USER_PATH = /\/Users\/[^\s"'<>]+/g;
const TRACE_LINUX_USER_PATH = /\/home\/[^\s"'<>]+/g;
const TRACE_FORBIDDEN_KEYS = new Set(['_private', 'scratchpad']);

function sanitizeTraceText(input: string): string {
  return input
    .replace(TRACE_POSTGRES_URL, TRACE_REDACTED)
    .replace(TRACE_BEARER_TOKEN, TRACE_REDACTED)
    .replace(TRACE_SK_KEY, TRACE_REDACTED)
    .replace(TRACE_ASSIGNED_SECRET, TRACE_REDACTED)
    .replace(TRACE_WINDOWS_USER_PATH, TRACE_USER_PATH)
    .replace(TRACE_MAC_USER_PATH, TRACE_USER_PATH)
    .replace(TRACE_LINUX_USER_PATH, TRACE_USER_PATH);
}

function sanitizeTraceValue(value: unknown, depth = 0): unknown {
  if (depth > KEY_DEPTH_LIMIT) return '[TRUNCATED]';
  if (typeof value === 'string') return sanitizeTraceText(value);
  if (Array.isArray(value)) return value.map(item => sanitizeTraceValue(item, depth + 1));
  if (!isPlain(value)) return value;
  if (value.privateDraft === true) return TRACE_REDACTED;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (TRACE_FORBIDDEN_KEYS.has(key) || isSensitiveEnvKey(key)) {
      out[key] = TRACE_REDACTED;
      continue;
    }
    out[sanitizeTraceText(key)] = sanitizeTraceValue(item, depth + 1);
  }
  return out;
}

function sanitizeFrozenInput(input: unknown): Record<string, unknown> | null {
  if (!isPlain(input)) return null;
  const sanitized = sanitizeTraceValue(input, 0);
  return isPlain(sanitized) ? sanitized : null;
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function roundCost(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

const AGENT_STATUS_SET = new Set(['starting', 'queued', 'running', 'completed', 'failed', 'cancelled', 'unknown']);

function agentStateOf(payload: unknown): TraceTreeAgentState | null {
  if (!isPlain(payload) || payload.schema !== 'aap-agent-state-v1') return null;
  const executor = payload.executor === 't3' || payload.executor === 'local-cli' ? payload.executor : null;
  const phase = exactText(payload.phase, 100);
  const status = typeof payload.status === 'string' && AGENT_STATUS_SET.has(payload.status)
    ? (payload.status as TraceTreeAgentState['status'])
    : null;
  const startedAt = exactText(payload.startedAt, 64);
  const updatedAt = exactText(payload.updatedAt, 64);
  if (!executor || !phase || !status || !startedAt || !updatedAt) return null;
  return {
    executor,
    phase,
    status,
    sessionId: exactText(payload.sessionId, 200),
    projectId: exactText(payload.projectId, 200),
    harness: exactText(payload.harness, 80),
    model: exactText(payload.model, 120),
    effort: exactText(payload.effort, 40),
    detail: typeof payload.detail === 'string' && payload.detail.length > 0
      ? sanitizeTraceText(payload.detail).slice(0, 240)
      : null,
    startedAt,
    updatedAt,
  };
}

function summarizeNodeExecution(rows: readonly EventRow[]): TraceTreeExecutionSummary {
  // 查询按 seq DESC 返回，这里倒序回放即可按时间正序配对 claimed → completed/failed/deferred。
  const ordered = [...rows].reverse();
  const claimedAt = new Map<string, { ms: number; stepId: string; key: string; attempt: number }>();
  const latestClaimByKey = new Map<string, string>();
  const normalReclaimKeys = new Set<string>();
  const finishedKeys = new Set<string>();
  const steps: TraceTreeStepTiming[] = [];
  let retryCount = 0;
  let deferCount = 0;
  let failedStepCount = 0;
  let totalDurationMs = 0;
  let actualLlmCost = 0;
  let totalTokens = 0;

  for (const row of ordered) {
    if (!isPlain(row.data)) continue;
    if (row.kind === 'delivery.reconciling' || row.kind === 'delivery.waiting_for_user' || row.kind === 'delivery.rework') {
      const stage = typeof row.data.stage === 'string' ? row.data.stage : null;
      if (stage) {
        if (row.kind !== 'delivery.rework') normalReclaimKeys.add(stage);
        const prevPair = latestClaimByKey.get(stage);
        if (prevPair) finishedKeys.add(prevPair);
      }
      continue;
    }
    const stepId = typeof row.data.stepId === 'string' ? row.data.stepId : null;
    const key = typeof row.data.key === 'string' ? row.data.key : null;
    const attempt = nonNegativeInteger(row.data.attempt);
    const ts = row.at instanceof Date ? row.at.getTime() : Date.parse(row.at);
    if (!stepId || !key || attempt === null || attempt < 1 || Number.isNaN(ts)) continue;
    const pairKey = `${stepId}:${attempt}`;

    if (row.kind === 'step.claimed' || row.kind === 'step.reclaimed') {
      if (row.kind === 'step.reclaimed' && !normalReclaimKeys.delete(key)) retryCount += 1;
      latestClaimByKey.set(key, pairKey);
      if (!claimedAt.has(pairKey)) claimedAt.set(pairKey, { ms: ts, stepId, key, attempt });
      continue;
    }

    const status: TraceTreeStepTiming['status'] | null =
      row.kind === 'step.completed' ? 'completed'
      : row.kind === 'step.failed' ? 'failed'
      : row.kind === 'step.deferred' ? 'deferred'
      : row.kind === 'step.late_receipt' ? 'late_receipt'
      : null;
    if (status === null) continue;

    finishedKeys.add(pairKey);
    const start = claimedAt.get(pairKey);
    const durationMs = start !== undefined ? Math.max(0, ts - start.ms) : null;
    if (durationMs !== null) totalDurationMs += durationMs;
    if (status === 'deferred') deferCount += 1;
    if (status === 'failed') failedStepCount += 1;

    const rawError = status === 'failed'
      ? (typeof row.data.error === 'string' ? row.data.error : null)
      : status === 'deferred'
        ? (typeof row.data.reason === 'string' ? row.data.reason : null)
        : null;
    const error = rawError !== null ? sanitizeTraceText(rawError).slice(0, 240) : null;

    if (status === 'completed' && isPlain(row.data.output)) {
      const cost = finiteNonNegative(row.data.output.effectiveCost);
      if (cost !== null) actualLlmCost += cost;
      if (isPlain(row.data.output.usage)) {
        const tokens = nonNegativeInteger(row.data.output.usage.totalTokens);
        if (tokens !== null) totalTokens += tokens;
      }
    }

    steps.push({ stepId, key, attempt, status, durationMs, error });
  }

  for (const [pairKey, start] of claimedAt) {
    if (finishedKeys.has(pairKey)) continue;
    steps.push({
      stepId: start.stepId,
      key: start.key,
      attempt: start.attempt,
      status: 'running',
      durationMs: null,
      error: null,
    });
  }

  return {
    totalDurationMs,
    retryCount,
    deferCount,
    failedStepCount,
    actualLlmCost: roundCost(actualLlmCost),
    totalTokens,
    steps,
  };
}

function optionInteger(value: unknown, fallback: number, max: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${label}必须是 1 到 ${max} 的整数。`);
  }
  return value;
}

function goalOf(value: unknown): GoalSpec | null {
  if (!isPlain(value)) return null;
  const objective = exactText(value.objective, 4000);
  const acceptance = value.acceptance;
  if (objective === null) return null;
  if (!Array.isArray(acceptance) || !acceptance.every(item => typeof item === 'string')) return null;
  const constraints = value.constraints;
  if (constraints !== undefined && (!Array.isArray(constraints) || !constraints.every(item => typeof item === 'string'))) {
    return null;
  }
  return {
    objective,
    acceptance: [...acceptance],
    ...(constraints === undefined ? {} : { constraints: [...constraints] }),
  };
}

function deliveryOf(output: unknown): TraceTreeNode['delivery'] {
  if (!isPlain(output)) return null;
  const artifactId = exactText(output.artifactId, 500);
  const sha256 = exactText(output.sha256, 200);
  if (artifactId === null || sha256 === null) return null;
  const summary = exactText(output.summary, 2000);
  return { artifactId, sha256, summary };
}

// 只按 lead-routing-decision-v1 的公开字段抽取摘要；结构不符或脏数据一律返回 null，
// 绝不把原始 payload 透出（其中可能混入内部备注）。
function routingOf(payload: unknown): TraceTreeRoutingSummary | null {
  if (!isPlain(payload)) return null;
  const profile = exactText(payload.profile, 40);
  const rule = exactText(payload.rule, 200);
  const decisionDigest = exactText(payload.decisionDigest, 200);
  const totalCostMinor = nonNegativeInteger(payload.totalCostMinor);
  const totalSteps = nonNegativeInteger(payload.totalSteps);
  if (profile === null || rule === null || decisionDigest === null
      || totalCostMinor === null || totalSteps === null) {
    return null;
  }
  return { profile, rule, decisionDigest, totalCostMinor, totalSteps };
}

const CODE_ARTIFACT_FIELDS = ['codeArtifacts', 'code_artifacts'] as const;

// 代码关联信息只取白名单字段：提交 SHA、分支、是否可合入与 P0 数。
function applyCodeArtifacts(source: unknown, into: CodeArtifactsDraft): void {
  if (!isPlain(source)) return;
  const scopes: Record<string, unknown>[] = [source];
  for (const nested of CODE_ARTIFACT_FIELDS) {
    if (isPlain(source[nested])) scopes.push(source[nested]);
  }
  for (const scope of scopes) {
    if (into.commitSha === null) into.commitSha = exactText(scope.commitSha, 200);
    if (into.branch === null) into.branch = exactText(scope.branch, 200);
    if (into.reviewReadyToMerge === null && typeof scope.reviewReadyToMerge === 'boolean') {
      into.reviewReadyToMerge = scope.reviewReadyToMerge;
    }
    if (into.p0Count === null) into.p0Count = nonNegativeInteger(scope.p0Count);
  }
}

/**
 * 一条可关联到编码节点的评审结论：`agent.code-review.v1` 的 verify 步骤把
 * `code_review_delivery` 写进**评审任务自己的**任务级上下文，字段为
 * `targetCommitSha` / `readyToMerge` / `p0Count`（不是编码交付里的
 * `reviewReadyToMerge`）。它和编码交付是两条独立记录，所以只按同一 payload
 * 读 `reviewReadyToMerge` 永远读不到（Dogfood-3）。
 */
interface ReviewEvidence {
  readonly targetCommitSha: string;
  readonly readyToMerge: boolean;
  readonly p0Count: number;
  /** 评审任务 ID：用于排除编码子任务给自己写「通过」的自证记录。 */
  readonly authorTaskId: string | null;
  readonly scopeId: string;
  readonly createdAt: string;
  readonly version: number;
  readonly id: string;
}

/**
 * 只从符合 `code-review-delivery-v1` 形状的载荷里抽评审结论；`targetCommitSha`
 * 必须是 40 位小写十六进制，`readyToMerge` 必须是布尔，`p0Count` 必须是非负整数。
 * 任一不符即返回 null —— 残缺记录不能被猜成「评审通过」。
 */
function reviewEvidenceOf(row: ContextRow): ReviewEvidence | null {
  if (!isPlain(row.payload)) return null;
  const target = exactText(row.payload.targetCommitSha, 40);
  if (target === null || !/^[0-9a-f]{40}$/.test(target)) return null;
  const ready = row.payload.readyToMerge;
  const p0 = nonNegativeInteger(row.payload.p0Count);
  if (typeof ready !== 'boolean' || p0 === null) return null;
  return {
    targetCommitSha: target,
    readyToMerge: ready,
    p0Count: p0,
    authorTaskId: typeof row.authorTaskId === 'string' && row.authorTaskId !== '' ? row.authorTaskId : null,
    scopeId: row.scopeId,
    createdAt: iso(row.createdAt),
    version: row.version,
    id: row.id,
  };
}

// 最新优先：createdAt DESC → version DESC → id ASC，与上下文合并排序同型。
function compareEvidence(left: ReviewEvidence, right: ReviewEvidence): number {
  return compare(right.createdAt, left.createdAt)
    || right.version - left.version
    || compare(left.id, right.id);
}

// 操作键可能声明在事件负载或共享上下文的任意嵌套层里；只在已知键名下取字符串，
// 深度与宽度均有上限，遇到循环引用（JSONB 不会有，防御手写对象）也不会爆栈。
function collectOperationKeys(value: unknown, into: Set<string>, depth = 0): void {
  if (depth > KEY_DEPTH_LIMIT || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 500)) collectOperationKeys(item, into, depth + 1);
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'operationKey') {
      const declared = exactText(entry, 200);
      if (declared !== null) into.add(declared);
      continue;
    }
    if (key === 'operationKeys' && Array.isArray(entry)) {
      for (const item of entry.slice(0, 200)) {
        const declared = exactText(item, 200);
        if (declared !== null) into.add(declared);
      }
      continue;
    }
    collectOperationKeys(entry, into, depth + 1);
  }
}

function compareGaps(left: TraceTreeGap, right: TraceTreeGap): number {
  return compare(left.kind, right.kind)
    || compare(left.taskId ?? '', right.taskId ?? '')
    || compare(left.detail, right.detail);
}

/**
 * 每个节点最早写入的那条任务级上下文所属的项目：节点真正的归属方总是最先落库，
 * 后到的跨项目写入改不动它。用于没有权威项目来源时的兜底锚定。
 * 只在拿不到更可靠的锚点时才用 —— 「最早」终究只是时序证据，不是服务端授权。
 */
function earliestProjectByNode(rows: readonly ContextRow[]): Map<string, string> {
  const earliest = new Map<string, ContextRow>();
  for (const row of rows) {
    const current = earliest.get(row.scopeId);
    if (current === undefined
        || compare(iso(row.createdAt), iso(current.createdAt)) < 0
        || (iso(row.createdAt) === iso(current.createdAt) && row.id < current.id)) {
      earliest.set(row.scopeId, row);
    }
  }
  return new Map([...earliest].map(([taskId, row]) => [taskId, row.projectId]));
}

const TRUNCATION_KINDS: readonly TraceTreeGap['kind'][] = [
  'depth_truncated',
  'nodes_truncated',
  'contexts_truncated',
  'events_truncated',
  'operation_keys_truncated',
];

/**
 * 全链路只读 Trace 钻取聚合仓储。
 *
 * 以根任务为起点沿 `task_delegations` 做确定性广度优先遍历（visited 防环、
 * 深度与节点数双重上限），再把每个节点的计划、交付物哈希、路由决策摘要、
 * 代码关联、人工审批与声明的外部操作键聚合起来，最后一次性对照账本给出
 * 外部权威回执与成本汇总。
 *
 * 只读保证：整次读取运行在 `REPEATABLE READ READ ONLY` 事务里，只发 SELECT，
 * 任何写操作都会被 PostgreSQL 拒绝；共享上下文只抽取白名单字段，绝不透出
 * 私有草稿、原始 payload 或敏感凭据。
 *
 * 完整性保证：深度/节点/上下文行/事件/操作键的每一处受控上界都会在
 * `gaps` 里留下对应缺口并置 `truncated = true`，绝不静默截断；结构非法的
 * 路由决策与被声明却查无记录的 `operationKey` 同样如实记缺口。
 */
export interface PgTraceTreeOptions {
  /**
   * 被视为「评审任务」的工作流键。省略时用 `DEFAULT_CODE_REVIEW_WORKFLOW_ID`；
   * 显式注入让测试替身或未来改键不必回头改存储层。
   */
  readonly reviewWorkflowId?: string;
}

export class PgTraceTree {
  readonly pool: Pool;
  readonly reviewWorkflowId: string;

  constructor(pool: Pool, options: PgTraceTreeOptions = {}) {
    this.pool = pool;
    const injected = options.reviewWorkflowId;
    if (injected !== undefined && (typeof injected !== 'string' || injected.trim() === '')) {
      throw new Error('reviewWorkflowId 必须是非空字符串。');
    }
    this.reviewWorkflowId = injected ?? DEFAULT_CODE_REVIEW_WORKFLOW_ID;
  }

  async readTraceTree(
    rootTaskId: string,
    options: { maxDepth?: number; maxNodes?: number; includeInput?: boolean } = {},
  ): Promise<TraceTreeSnapshot> {
    if (typeof rootTaskId !== 'string' || !UUID.test(rootTaskId)) {
      // 非 UUID 的标识不可能对应任何任务，与根任务缺失同样处理。
      throw new TaskMissing('任务不存在。');
    }
    const rootId = rootTaskId;
    const maxDepth = optionInteger(options.maxDepth, DEFAULT_MAX_DEPTH, MAX_TRACE_DEPTH, '最大深度');
    const maxNodes = optionInteger(options.maxNodes, DEFAULT_MAX_NODES, MAX_TRACE_NODES, '节点上限');
    const includeInput = options.includeInput === true;

    const db = await this.pool.connect();
    try {
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const { rows: [root] } = await db.query<{ id: string }>('SELECT id FROM tasks WHERE id=$1', [rootId]);
      if (!root) throw new TaskMissing('任务不存在。');

      const walk = await this.walkTree(db, rootId, maxDepth, maxNodes);
      const refs = walk.refs;
      const ids = refs.map(ref => ref.taskId);
      const nodeIds = new Set(ids);
      const gaps: TraceTreeGap[] = [...walk.gaps];

      const { rows: taskRows } = await db.query<TaskRow>(`
        SELECT t.id, t.title, t.workflow, t.status, t.version, p.goal, p.input-'${SNAPSHOT_KEY}' AS input,
          CASE WHEN p.input->'${SNAPSHOT_KEY}'->>'key'=t.workflow AND EXISTS (
            SELECT 1 FROM steps s WHERE s.task_id=t.id AND s.version=t.version
              AND s.capability LIKE '${COMPOSED_CAPABILITY}%'
          ) THEN p.input->'${SNAPSHOT_KEY}' END AS "workflowSnapshot",
          (SELECT count(*) FROM steps s WHERE s.task_id=t.id AND s.version=t.version) AS "stepCount",
          (SELECT count(*) FROM task_events e WHERE e.task_id=t.id) AS "eventCount",
          t.created_at AS "createdAt", t.updated_at AS "updatedAt"
        FROM tasks t
        LEFT JOIN plans p ON p.task_id=t.id AND p.version=t.version
        WHERE t.id = ANY($1::uuid[])
      `, [ids]);
      const tasksById = new Map(taskRows.map(row => [row.id, row]));

      const { rows: deliveryRows } = await db.query<DeliveryRow>(`
        SELECT t.id AS "taskId", s.capability, s.output
        FROM tasks t
        JOIN plans p ON p.task_id=t.id AND p.version=t.version
        JOIN steps s ON s.task_id=p.task_id AND s.version=p.version AND s.key=p.delivery_step
        WHERE t.id = ANY($1::uuid[]) AND s.status='done'
      `, [ids]);
      const deliveryByTask = new Map(deliveryRows.map(row => [row.taskId, row.output]));

      // 共享上下文携带 project_id，但它由写入方自报，不能单靠自己证明归属。锚点优先级：
      // ① 根任务持久化计划里登记的 projectId（服务端落库，最可信）；
      // ② 否则用各节点最早写入的上下文所属项目（节点真正的归属方总是最先落库）；
      // ③ 两者都拿不到时不认任何只凭 payload.rootTaskId 的关联（fail-closed）。
      const { rows: [rootPlan] } = await db.query<{ projectId: unknown }>(`
        SELECT p.input->>'projectId' AS "projectId"
        FROM plans p WHERE p.task_id=$1 AND p.version=(SELECT version FROM tasks WHERE id=$1)
      `, [rootId]);
      const planProjectId = typeof rootPlan?.projectId === 'string' && rootPlan.projectId.length > 0
        ? rootPlan.projectId
        : null;

      const { rows: ownContextRowsRaw } = await db.query<ContextRow>(`
        SELECT id, scope, scope_id AS "scopeId", project_id AS "projectId", key, payload,
          author_task_id AS "authorTaskId", created_at AS "createdAt", version
        FROM shared_contexts
        WHERE scope='task' AND scope_id = ANY($1::text[])
        ORDER BY created_at DESC, version DESC, id ASC
        LIMIT $2
      `, [ids, MAX_CONTEXT_ROWS + 1]);
      const ownTruncated = ownContextRowsRaw.length > MAX_CONTEXT_ROWS;
      const ownContextRowsUnfiltered = ownTruncated
        ? ownContextRowsRaw.slice(0, MAX_CONTEXT_ROWS)
        : ownContextRowsRaw;
      const ownContextRows = ownContextRowsUnfiltered.filter(row => nodeIds.has(row.scopeId));

      const nodeProjectAnchor = earliestProjectByNode(ownContextRows);
      const rootProjectId = planProjectId ?? nodeProjectAnchor.get(rootId) ?? null;
      // 锚点确定后，本树节点自己写的记录也只认同项目的那些：别的项目把 scope_id 写成
      // 某个节点 ID，同样进不来。完全拿不到锚点（既无计划登记、根节点也无任何自有上下文）
      // 时才退到「按各节点自己最早写入的项目归属」兜底。
      const sameProject = (row: ContextRow): boolean => rootProjectId === null
        ? nodeProjectAnchor.get(row.scopeId) === row.projectId
        : row.projectId === rootProjectId;
      const trustedOwnRows = ownContextRows.filter(sameProject);

      const linkedRowsFound: ContextRow[] = rootProjectId === null ? [] : (await db.query<ContextRow>(`
        SELECT id, scope, scope_id AS "scopeId", project_id AS "projectId", key, payload,
          author_task_id AS "authorTaskId", created_at AS "createdAt", version
        FROM shared_contexts
        WHERE payload->>'rootTaskId' = $1
          AND project_id = $2
          AND NOT (scope='task' AND scope_id = ANY($3::text[]))
        ORDER BY created_at DESC, version DESC, id ASC
        LIMIT $4
      `, [rootId, rootProjectId, ids, MAX_CONTEXT_ROWS + 1])).rows;
      // 光同项目还不够：记录必须本来就归属本树（某个树节点的任务级上下文），或属于本项目的
      // 项目级上下文。否则同项目里另一个任务只要把 rootTaskId 写成当前根任务，就能把它的
      // operationKey 与代码关联注入本树 —— 这类记录一律丢弃。
      const grounded = linkedRowsFound.filter(row =>
        sameProject(row) && (row.scope === 'project' ? row.scopeId === row.projectId : nodeIds.has(row.scopeId)));
      // 同项目里被丢弃的 「只声明 rootTaskId、本身不归属本树」记录同样要留痕：它们可能正是
      // 伪造注入的载荷，静默忽略会让调用方以为整棵树都被核对过。
      const orphanRootClaims = linkedRowsFound.filter(row =>
        row.scope === 'task' && !nodeIds.has(row.scopeId));
      if (orphanRootClaims.length > 0) {
        gaps.push({
          kind: 'unattributed_context',
          taskId: rootId,
          detail: `有 ${orphanRootClaims.length} 条共享上下文只在载荷里声明 rootTaskId 为根任务、` +
            '而其 scope_id 不属于本树（scope_id 分别为 ' +
            `${[...new Set(orphanRootClaims.map(row => row.scopeId))].sort(compare).join(', ')}），已拒绝采信。`,
        });
      }
      const linkedRowsRaw = grounded;

      const linkedTruncated = linkedRowsFound.length > MAX_CONTEXT_ROWS;
      // 同一条记录可能既按 scope_id 命中又按 rootTaskId 命中，按 id 去重后再统一排序，
      // 「最新一条 routing_decision」才不会被拼接顺序左右。
      const seenContextIds = new Set<string>();
      const contextRows: ContextRow[] = [
        ...trustedOwnRows,
        ...(linkedTruncated ? linkedRowsRaw.slice(0, MAX_CONTEXT_ROWS) : linkedRowsRaw),
      ]
        .filter(row => (seenContextIds.has(row.id) ? false : (seenContextIds.add(row.id), true)))
        .sort((left, right) =>
          compare(iso(right.createdAt), iso(left.createdAt))
          || right.version - left.version
          || compare(left.id, right.id));
      if (ownTruncated || linkedTruncated) {
        gaps.push({
          kind: 'contexts_truncated',
          detail: `共享上下文命中超过 ${MAX_CONTEXT_ROWS} 行，只读取了最新的 ${MAX_CONTEXT_ROWS} 行。`,
        });
      }

      const { rows: approvalRows } = await db.query<ApprovalRow>(`
        SELECT id, task_id AS "taskId", kind, title, status, decision_by AS "decisionBy",
          created_at AS "createdAt", decided_at AS "decidedAt"
        FROM approval_requests
        WHERE task_id = ANY($1::text[])
        ORDER BY created_at ASC, id ASC
      `, [ids]);

      // 每个节点只取最新 MAX_EVENTS_PER_NODE 条事件回读 operationKey：走 (task_id, seq)
      // 主键反向索引的 LATERAL 上界扫描，避免高基数事件把整棵树撑爆内存。
      // 事件总量仍来自上面 taskRows 的 COUNT(*)，两者不等即记 events_truncated。
      const { rows: eventRows } = await db.query<EventRow>(`
        SELECT t.id AS "taskId", e.kind, e.data, e.at
        FROM unnest($1::uuid[]) AS t(id)
        CROSS JOIN LATERAL (
          SELECT kind, data, at FROM task_events
          WHERE task_id = t.id
          ORDER BY seq DESC
          LIMIT $2
        ) AS e
      `, [ids, MAX_EVENTS_PER_NODE]);

      const drafts = new Map<string, NodeDraft>();
      for (const ref of refs) {
        const row = tasksById.get(ref.taskId);
        if (!row) continue;
        const frozen = pinnedSnapshot({ [SNAPSHOT_KEY]: row.workflowSnapshot });
        drafts.set(ref.taskId, {
          ...(frozen ? { workflowSnapshot: { id: frozen.id, revision: frozen.revision, stages: frozen.nodes.map(node => ({
            key: node.key,
            provider: { key: node.provider.key, revision: node.provider.revision },
            executionProvider: {
              key: node.t3.key, revision: node.t3.revision, model: node.t3.model,
              ...(node.t3.effort ? { effort: node.t3.effort } : {}),
            },
          })) } } : {}),
          taskId: row.id,
          parentTaskId: ref.parentTaskId,
          depth: ref.depth,
          title: row.title,
          workflow: row.workflow,
          status: row.status,
          version: row.version,
          goal: goalOf(row.goal),
          delivery: deliveryOf(deliveryByTask.get(row.id) ?? null),
          stepCount: Number(row.stepCount),
          eventCount: Number(row.eventCount),
          createdAt: iso(row.createdAt),
          updatedAt: iso(row.updatedAt),
          routing: null,
          commitSha: null,
          branch: null,
          reviewReadyToMerge: null,
          p0Count: null,
          approvals: [],
          operationKeys: new Set<string>(),
          agentState: null,
          ...(includeInput ? { frozenInput: sanitizeFrozenInput(row.input) } : {}),
        });
      }

      for (const row of deliveryRows) {
        const draft = drafts.get(row.taskId);
        if (draft && row.capability.startsWith(COMPOSED_CAPABILITY)) applyCodeArtifacts(row.output, draft);
      }

      // 每个节点只认最新一条 routing_decision；更旧或结构非法的记录不参与回填，
      // 但结构非法的记录必须留下一条 invalid_routing_payload 缺口。
      const routingResolved = new Set<string>();
      for (const row of contextRows) {
        const owner = nodeIds.has(row.scopeId)
          ? row.scopeId
          : isPlain(row.payload) && row.payload.rootTaskId === rootId ? rootId : null;
        if (owner === null) continue;
        const draft = drafts.get(owner);
        if (!draft) continue;
        if (row.key === 'routing_decision' && !routingResolved.has(owner)) {
          const routing = routingOf(row.payload);
          if (routing !== null) {
            routingResolved.add(owner);
            draft.routing = routing;
          } else if (!gaps.some(gap =>
            gap.kind === 'invalid_routing_payload' && gap.taskId === owner)) {
            // 只记该节点最新的一条非法记录，历史重复不放大缺口数量。
            gaps.push({
              kind: 'invalid_routing_payload',
              taskId: owner,
              detail: `routing_decision 上下文 ${row.id} 的载荷结构不符合 lead-routing-decision-v1，已跳过；` +
                '若无更早的合法决策，该节点路由摘要保持为空。',
            });
          }
        }
        if (row.key === 'agent_execution_state' && row.scope === 'task' && draft.agentState === null) {
          const state = agentStateOf(row.payload);
          if (state !== null) draft.agentState = state;
        }
        applyCodeArtifacts(row.payload, draft);
        collectOperationKeys(row.payload, draft.operationKeys);
      }

      // 交付摘要也可能携带代码关联字段（旧流程），在上下文之后补缺。
      for (const [taskId, output] of deliveryByTask) {
        const draft = drafts.get(taskId);
        if (draft) applyCodeArtifacts(output, draft);
      }

      // 编码交付与评审结算是两条独立记录：编码任务写 `commitSha`，评审任务按
      // `targetCommitSha` 写 `readyToMerge` / `p0Count`。只读同一个 payload 时，
      // 编码节点上的 `reviewReadyToMerge` / `p0Count` 永远是 null（Dogfood-3）。
      //
      // 因此按「同项目 + 目标提交」把评审证据取回来：
      // - 先收本树节点自己写的记录（评审任务若在树内，其任务级上下文已在 contextRows 里）；
      // - 再按项目与目标提交补查树外的评审任务。补查带 join tasks 的**身份核验**：
      //   任务必须真实存在、工作流是 `agent.code-review.v1`、已通过验收，且
      //   `author_task_id = scope_id`——编码子任务给自己写「通过」不会被采信。
      //   项目过滤与树的锚点一致，跨项目记录进不来。
      // 只做 SELECT，仍在原来的 READ ONLY 事务里。
      const inTreeReviewEvidence: ReviewEvidence[] = [];
      for (const row of contextRows) {
        // 只把评审结论回填给「本身就是评审任务」的节点：编码任务在自己的上下文里
        // 伪造一条 code_review_delivery 不能给自己加「通过」。
        const draft = drafts.get(row.scopeId);
        if (!draft || draft.workflow !== this.reviewWorkflowId) continue;
        if (row.key !== 'code_review_delivery' || row.scope !== 'task') continue;
        const found = reviewEvidenceOf(row);
        if (!found) continue;
        inTreeReviewEvidence.push(found);
        if (draft.reviewReadyToMerge === null) draft.reviewReadyToMerge = found.readyToMerge;
        if (draft.p0Count === null) draft.p0Count = found.p0Count;
      }

      const commitShas = [...new Set([...drafts.values()]
        .map(draft => draft.commitSha)
        .filter((sha): sha is string => sha !== null))]
        .sort(compare);
      const { rows: reviewRows } = rootProjectId === null || commitShas.length === 0
        ? { rows: [] as ContextRow[] }
        : await db.query<ContextRow>(`
          SELECT c.id, c.scope, c.scope_id AS "scopeId", c.project_id AS "projectId",
            c.key, c.payload, c.author_task_id AS "authorTaskId",
            c.created_at AS "createdAt", c.version
          FROM shared_contexts c
          JOIN tasks t ON t.id::text = c.scope_id
          WHERE c.key = 'code_review_delivery'
            AND c.scope = 'task'
            AND c.project_id = $1
            AND c.author_task_id = c.scope_id
            AND t.workflow = $2
            AND t.status IN ('review', 'delivered')
            AND c.payload->>'targetCommitSha' = ANY($3::text[])
          ORDER BY c.created_at DESC, c.version DESC, c.id ASC
          LIMIT $4
        `, [rootProjectId, this.reviewWorkflowId, commitShas, MAX_CONTEXT_ROWS]);

      // 同一提交可能有多条候选（返工前后、伪造或旧结论）：按最新优先取第一条合法证据。
      const evidenceByCommit = new Map<string, ReviewEvidence>();
      for (const candidate of [
        ...inTreeReviewEvidence,
        ...reviewRows.map(row => reviewEvidenceOf(row)).filter((item): item is ReviewEvidence => item !== null),
      ]) {
        const current = evidenceByCommit.get(candidate.targetCommitSha);
        // 同一提交在树内与补查结果里可能同现一条记录，按 id 去重后再按「最新优先」比较。
        if (current && current.id === candidate.id) continue;
        if (!current || compareEvidence(candidate, current) < 0) {
          evidenceByCommit.set(candidate.targetCommitSha, candidate);
        }
      }
      for (const draft of drafts.values()) {
        if (draft.commitSha === null) continue;
        const evidence = evidenceByCommit.get(draft.commitSha);
        if (!evidence) continue;
        if (draft.reviewReadyToMerge === null) draft.reviewReadyToMerge = evidence.readyToMerge;
        if (draft.p0Count === null) draft.p0Count = evidence.p0Count;
      }

      const eventsByTask = new Map<string, EventRow[]>();
      for (const row of eventRows) {
        const draft = drafts.get(row.taskId);
        if (draft) collectOperationKeys(row.data, draft.operationKeys);
        const list = eventsByTask.get(row.taskId);
        if (list) list.push(row);
        else eventsByTask.set(row.taskId, [row]);
      }

      for (const row of approvalRows) {
        const draft = drafts.get(row.taskId);
        if (!draft) continue;
        draft.approvals.push({
          id: row.id,
          kind: row.kind,
          title: row.title,
          status: row.status,
          decisionBy: row.decisionBy,
          createdAt: iso(row.createdAt),
          decidedAt: row.decidedAt === null ? null : iso(row.decidedAt),
        });
      }

      // 事件窗口与操作键数量的受控上界都要留痕，不能让未读部分看起来像不存在。
      const sampledByTask = new Map<string, number>();
      for (const row of eventRows) {
        sampledByTask.set(row.taskId, (sampledByTask.get(row.taskId) ?? 0) + 1);
      }
      for (const draft of drafts.values()) {
        const sampledEvents = sampledByTask.get(draft.taskId) ?? 0;
        if (draft.eventCount > sampledEvents) {
          gaps.push({
            kind: 'events_truncated',
            taskId: draft.taskId,
            detail: `共 ${draft.eventCount} 条事件，只回读了最新 ${sampledEvents} 条事件负载里的 operationKey。`,
          });
        }
        if (draft.operationKeys.size > MAX_OPERATION_KEYS_PER_NODE) {
          const declaredCount = draft.operationKeys.size;
          const kept = [...draft.operationKeys].sort(compare).slice(0, MAX_OPERATION_KEYS_PER_NODE);
          gaps.push({
            kind: 'operation_keys_truncated',
            taskId: draft.taskId,
            detail: `声明了 ${declaredCount} 个 operationKey，只对照账本回读了最小的 ${kept.length} 个。`,
          });
          draft.operationKeys = new Set(kept);
        }
      }

      const nodes = [...drafts.values()]
        .map(draft => ({
          taskId: draft.taskId,
          parentTaskId: draft.parentTaskId,
          depth: draft.depth,
          title: draft.title,
          workflow: draft.workflow,
          status: draft.status,
          version: draft.version,
          goal: draft.goal,
          delivery: draft.delivery,
          stepCount: draft.stepCount,
          eventCount: draft.eventCount,
          createdAt: draft.createdAt,
          updatedAt: draft.updatedAt,
          routing: draft.routing,
          ...(draft.workflowSnapshot ? { workflowSnapshot: draft.workflowSnapshot } : {}),
          codeArtifacts: {
            commitSha: draft.commitSha,
            branch: draft.branch,
            reviewReadyToMerge: draft.reviewReadyToMerge,
            p0Count: draft.p0Count,
          },
          approvals: [...draft.approvals].sort((left, right) =>
            compare(left.createdAt, right.createdAt) || compare(left.id, right.id)),
          operationKeys: [...draft.operationKeys].sort(compare),
          agentState: draft.agentState,
          execution: summarizeNodeExecution(eventsByTask.get(draft.taskId) ?? []),
          ...(includeInput ? { frozenInput: draft.frozenInput ?? null } : {}),
        }))
        .sort((left, right) =>
          left.depth - right.depth
          || compare(left.createdAt, right.createdAt)
          || compare(left.taskId, right.taskId));

      const declaredKeys = new Set<string>();
      for (const node of nodes) for (const key of node.operationKeys) declaredKeys.add(key);
      const operations = await this.readOperations(db, [...declaredKeys].sort(compare));

      const ledgerKeys = new Set(operations.map(row => row.key));
      for (const node of nodes) {
        for (const key of node.operationKeys) {
          if (ledgerKeys.has(key)) continue;
          gaps.push({
            kind: 'missing_ledger_operation',
            taskId: node.taskId,
            detail: `声明的 operationKey ${key} 在 ledger_operations 中查无记录。`,
          });
        }
      }

      const externalReceipts: TraceTreeExternalReceipt[] = operations.map(row => ({
        key: row.key,
        externalRequestId: row.externalRequestId,
        authorizationId: row.authorizationId,
        action: row.action,
        scope: row.scope,
        status: row.status,
        reservedMinor: minorOf(row.amountMinor) ?? 0,
        settledMinor: minorOf(row.settledMinor),
        receiptId: row.receiptId,
        updatedAt: iso(row.updatedAt),
      }));

      let estimatedRoutingCostMinor = 0;
      for (const node of nodes) estimatedRoutingCostMinor += node.routing?.totalCostMinor ?? 0;
      let ledgerReservedMinor = 0;
      let ledgerSettledMinor = 0;
      for (const row of operations) {
        if (IN_FLIGHT.includes(row.status)) ledgerReservedMinor += minorOf(row.amountMinor) ?? 0;
        ledgerSettledMinor += minorOf(row.settledMinor) ?? 0;
      }
      const approvalCount = nodes.reduce((sum, node) => sum + node.approvals.length, 0);
      const pendingApprovalCount = nodes.reduce(
        (sum, node) => sum + node.approvals.filter(item => item.status === 'pending').length, 0);
      const executionSummary: TraceTreeAggregateExecution = {
        totalDurationMs: nodes.reduce((sum, node) => sum + node.execution.totalDurationMs, 0),
        retryCount: nodes.reduce((sum, node) => sum + node.execution.retryCount, 0),
        deferCount: nodes.reduce((sum, node) => sum + node.execution.deferCount, 0),
        failedStepCount: nodes.reduce((sum, node) => sum + node.execution.failedStepCount, 0),
        actualLlmCost: roundCost(nodes.reduce((sum, node) => sum + node.execution.actualLlmCost, 0)),
        totalTokens: nodes.reduce((sum, node) => sum + node.execution.totalTokens, 0),
      };

      const sortedGaps = gaps.sort(compareGaps);
      await db.query('COMMIT');
      return {
        rootTaskId: rootId,
        nodes,
        externalReceipts,
        costSummary: {
          estimatedRoutingCostMinor,
          ledgerReservedMinor,
          ledgerSettledMinor,
          externalOperationCount: externalReceipts.length,
          approvalCount,
          pendingApprovalCount,
        },
        executionSummary,
        truncated: sortedGaps.some(gap => TRUNCATION_KINDS.includes(gap.kind)),
        gaps: sortedGaps,
      };
    } catch (error) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      db.release();
    }
  }

  /**
   * 确定性广度优先：同层按父任务顺序、父任务内按委派时间与子任务 ID 排序。
   * 触达上限时不静默返回子集，而是同时给出缺口：节点数用满记 `nodes_truncated`，
   * 深度用满时用一次带索引的存在性探测确认是否真的还有被丢弃的下层节点。
   */
  private async walkTree(
    db: PoolClient,
    rootId: string,
    maxDepth: number,
    maxNodes: number,
  ): Promise<{ refs: NodeRef[]; gaps: TraceTreeGap[] }> {
    const refs: NodeRef[] = [{ taskId: rootId, parentTaskId: null, depth: 0 }];
    const gaps: TraceTreeGap[] = [];
    const visited = new Set<string>([rootId]);
    let frontier = [rootId];
    let depth = 0;
    let nodeLimited: string | null = null;
    while (frontier.length > 0 && nodeLimited === null) {
      if (depth >= maxDepth) {
        // 深度已用满：只做一次带索引的存在性探测，确认真有被丢弃的下层子任务。
        const { rows: probe } = await db.query<{ parentTaskId: string }>(
          `SELECT parent_task_id AS "parentTaskId" FROM task_delegations
           WHERE parent_task_id = ANY($1::uuid[])
           ORDER BY parent_task_id
           LIMIT 1`,
          [frontier],
        );
        if (probe.length > 0) {
          gaps.push({
            kind: 'depth_truncated',
            taskId: probe[0]!.parentTaskId,
            detail: `达到最大深度 ${maxDepth}，仍有更深层的子任务未展开。`,
          });
        }
        break;
      }
      const { rows } = await db.query<DelegationRow>(`
        SELECT parent_task_id AS "parentTaskId", child_task_id AS "childTaskId"
        FROM task_delegations
        WHERE parent_task_id = ANY($1::uuid[])
        ORDER BY parent_task_id, created_at, child_task_id
      `, [frontier]);
      const childrenOf = new Map<string, string[]>();
      for (const row of rows) {
        const list = childrenOf.get(row.parentTaskId);
        if (list) list.push(row.childTaskId);
        else childrenOf.set(row.parentTaskId, [row.childTaskId]);
      }
      const next: string[] = [];
      for (const parent of frontier) {
        for (const child of childrenOf.get(parent) ?? []) {
          if (visited.has(child)) continue;
          if (refs.length >= maxNodes) {
            nodeLimited = parent;
            break;
          }
          visited.add(child);
          refs.push({ taskId: child, parentTaskId: parent, depth: depth + 1 });
          next.push(child);
        }
        if (nodeLimited !== null) break;
      }
      frontier = next;
      depth += 1;
    }
    if (nodeLimited !== null) {
      gaps.push({
        kind: 'nodes_truncated',
        taskId: nodeLimited,
        detail: `达到节点上限 ${maxNodes}，${nodeLimited} 之后仍有子任务未纳入。`,
      });
    }
    return { refs, gaps };
  }

  private async readOperations(db: PoolClient, keys: readonly string[]) {
    if (keys.length === 0) return [] as OperationRow[];
    const { rows } = await db.query<OperationRow>(`
      SELECT o.idempotency_key AS key, o.authorization_id AS "authorizationId", o.action, o.scope,
        o.status, o.amount_minor AS "amountMinor", o.settled_minor AS "settledMinor",
        o.external_request_id AS "externalRequestId",
        COALESCE(o.receipt_id, (
          SELECT r.external_receipt_id FROM ledger_receipts r
          WHERE r.idempotency_key = o.idempotency_key
          ORDER BY r.created_at DESC, r.external_receipt_id DESC
          LIMIT 1
        )) AS "receiptId",
        o.updated_at AS "updatedAt"
      FROM ledger_operations o
      WHERE o.idempotency_key = ANY($1::text[])
      ORDER BY o.idempotency_key
    `, [keys]);
    return rows;
  }
}
