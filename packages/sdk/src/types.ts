export type JsonValue = null | boolean | string | number | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

export interface GoalSpec {
  readonly objective: string;
  readonly acceptance: readonly string[];
  readonly constraints?: readonly string[];
}

export interface CreateTask {
  workflow: string;
  title: string;
  input: JsonObject;
  goal?: GoalSpec;
}
export interface ReplanTask {
  version: number;
  input: JsonObject;
  goal?: GoalSpec;
}
export interface TaskDecision {
  version: number;
  sha256: string;
  decision: 'accept' | 'reject';
}

export type TaskStatus = 'queued' | 'running' | 'review' | 'delivered' | 'rejected' | 'failed';
export type StepStatus = 'queued' | 'running' | 'done' | 'failed' | 'superseded';

/**
 * 取消任务的入参（`POST /api/v1/tasks/:id/cancel`）。
 *
 * `reason` 只是审计线索：写进 `task.cancelled` 事件，不改变取消语义。省略即不记录。
 */
export interface CancelTaskRequest {
  reason?: string;
}

/**
 * 取消任务的回执。
 *
 * - `cancelled`：本次调用真的改动了状态；
 * - `alreadyCancelled`：任务此前已是 `rejected`（取消或验收驳回），本次是幂等重放；
 * - `supersededStepIds`：本次真正从 `queued`/`running` 翻成 `superseded` 的步骤 ID。
 */
export interface CancelTaskResult {
  readonly id: string;
  readonly status: TaskStatus;
  readonly version: number;
  readonly cancelled: boolean;
  readonly alreadyCancelled: boolean;
  readonly supersededStepIds: readonly string[];
  readonly eventSeq: number;
}

export interface TaskSummary {
  id: string;
  title: string;
  workflow: string;
  status: TaskStatus;
  version: number;
  input: JsonObject;
  goal?: GoalSpec | null;
  updatedAt: string;
  archivedAt?: string | null;
}

export interface TaskStep {
  id: string;
  key: string;
  status: StepStatus;
  skipped?: boolean;
  version: number;
  attempt: number;
  output: JsonObject | null;
  error: string | null;
  upstreamIds: string[];
}

export interface TaskEvent {
  seq: number;
  kind: string;
  version: number;
  data: JsonObject;
  at: string;
}

export interface TaskEscalationAnswer {
  questionId: string;
  version: number;
  answer: string;
  goal?: GoalSpec;
}

export interface DeliveryProgress {
  state: TaskStatus | 'waiting_for_user' | 'reconciling';
  stage: string | null;
  attemptId?: string;
  reason?: string;
  request?: JsonObject;
}

export interface TaskDetail {
  deliveryProgress?: DeliveryProgress;
  workflowSnapshotId?: string;
  task: TaskSummary;
  cursor: number;
  steps: TaskStep[];
  events: TaskEvent[];
  delivery: { sha256: string; previewUrl: string } | null;
}

export interface WorkflowInfo {
  id: string;
  title: string;
  inputSchema: JsonObject;
  goalSchema?: JsonObject;
  snapshotId?: string;
  revision?: number;
  appliesWhen?: string;
  excludedWhen?: string;
  delivery?: string;
}

export interface Workbench {
  workflow: string;
  source: { title: string; aspect: string; confirmedAt: string };
  tasks: TaskSummary[];
}

// 独立 UIG 发版通道的活动指针投影（`GET /api/v1/version` 的 `uig` 字段）。
// 字段名逐字取自 `scripts/aap-release.mjs` 写入 `.local/releases/uig-active.json`
// 的指针结构，不另造字段；指针里未登记的项一律为 null，绝不推测。
export interface UigReleaseInfo {
  /** 当前活动的独立 UIG 发行摘要（64 位小写 SHA-256）。 */
  bundleSha256: string;
  /** 上一份可回滚的独立 UIG 发行摘要；没有前一发行时为 null。 */
  previousBundleSha256: string | null;
  /** 打包该 UIG 发行时的来源提交；未指定 `--sha` 打包时为 null（来源未锚定）。 */
  sourceSha: string | null;
  /** 指针激活时刻（ISO 8601）；指针未登记该字段时为 null。 */
  activatedAt: string | null;
}

// 只读发行回执。release 为 null 表示当前服务使用默认构建、没有活动发行。
// SDK 只用它核对实际运行版本，不提供切换或回滚写入入口。
export interface ReleaseInfo {
  release: string | null;
  /**
   * 独立 UIG 通道当前活动的指针；未激活独立 UIG 通道（指针缺失或不可读）时为 null。
   * 它只报告指针本身，切换指针后仍需重启服务才会真正换掉所服务的 UI 目录。
   */
  uig?: UigReleaseInfo | null;
}

/** 服务端健康探针回执（`GET /api/v1/health`）。 */
export interface HealthStatus {
  ok: boolean;
  release: string | null;
}

/** 共享上下文查询过滤条件（`GET /api/v1/tasks/:id/contexts`）。 */
export interface TaskContextQuery {
  scope?: ContextScope;
  scopeId?: string;
  key?: string;
  latestOnly?: boolean;
  contextId?: string;
}

/** 审批列表查询过滤条件（`GET /api/v1/approvals`）。 */
export interface ApprovalListQuery {
  status?: 'pending' | 'all';
  taskId?: string;
}

/** 任务交付物预览原始载荷（`GET /api/v1/tasks/:id/preview/:version`）。 */
export interface TaskPreviewPayload {
  contentType: string;
  bytes: Uint8Array;
}

/** 任务 SSE 事件流订阅参数（`GET /api/v1/tasks/:id/events`）。 */
export interface WatchTaskEventsOptions {
  /** 从该游标之后开始订阅，缺省 0。 */
  after?: number;
  /** 是否在服务端 20 秒窗口结束或瞬时 5xx/断网时自动按 Last-Event-ID 续连；缺省 true。 */
  reconnect?: boolean;
  /** 自动续连初始等待间隔（毫秒）；缺省 500，失败时指数退避至 maxReconnectDelayMs。 */
  reconnectDelayMs?: number;
  /** 指数退避上限（毫秒）；缺省 15000。 */
  maxReconnectDelayMs?: number;
  /** 最大续连次数（不含首次连接）；不传则持续续连直至 signal 中止。 */
  maxReconnects?: number;
  /** 单条 SSE 数据帧无法解析 JSON 时的可选观测回调（跳过坏帧不中断订阅）。 */
  onMalformedEvent?: (raw: string, error: unknown) => void;
  /** 收到终态事件或外部取消信号时停止。 */
  signal?: AbortSignal;
}

export type PhaseStatus = 'pending' | 'running' | 'failed' | 'passed';
export type RoadmapAttemptStatus = 'running' | 'failed' | 'passed';

// Read-only roadmap snapshot: phase numbers, Git baselines and the current
// attempt. It intentionally carries no prompts, source paths or stack traces.
export interface RoadmapPhase {
  phaseNo: number;
  title: string;
  status: PhaseStatus;
  previousPhaseNo: number | null;
  baseSha: string | null;
  candidateSha: string | null;
  updatedAt: string;
}

export interface RoadmapAttempt {
  id: string;
  phaseNo: number;
  status: RoadmapAttemptStatus;
  baseSha: string;
  candidateSha: string | null;
  threadId: string | null;
  checks: Record<string, boolean> | null;
  reason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RoadmapSnapshot {
  phases: RoadmapPhase[];
  active: RoadmapAttempt | null;
  attempts: RoadmapAttempt[];
}

// 进程内 PostgreSQL 连接池的实时快照（`GET /api/v1/observability` 的
// `databasePool` 字段）。**只读**：数值直接取自注入的 `pg.Pool` 实例与一次只读
// `SHOW max_connections`，不反映数据库侧其它进程的占用，也不提供任何调节入口。
export interface DatabasePoolView {
  /** 池里当前的连接总数（在用 + 空闲）。 */
  totalCount: number;
  /** 其中空闲可复用的连接数。 */
  idleCount: number;
  /** 正在排队等连接的请求数；持续大于 0 说明池上限已成为瓶颈。 */
  waitingCount: number;
  /** 本池配置的上限（`pg.Pool` 的 `options.max`）。 */
  poolMax: number;
  /** 数据库实例的 `max_connections`；查询失败或无权读取时为 null。 */
  pgMaxConnections: number | null;
}

// Compact, read-only platform state for programmatic and workbench use. Every
// field is derived from persisted tasks, roadmap phases and Trace events.
export interface ObservabilityWorkOrder {
  stage: string;
  state: string;
  workOrder: string | null;
  threadId: string | null;
  baseSha: string;
  candidateSha: string | null;
  updatedAt: string;
}

export interface ObservabilityFailure {
  source: 'task' | 'roadmap';
  at: string;
  kind: string;
  taskId?: string;
  version?: number;
  phaseNo?: number;
}

export interface Observability {
  generatedAt: string;
  tasks: { total: number; archived?: number; byStatus: Record<TaskStatus, number> };
  roadmap: Array<{
    phaseNo: number;
    status: PhaseStatus;
    baseSha: string | null;
    candidateSha: string | null;
  }>;
  activePhase: {
    phaseNo: number;
    attemptId: string;
    status: RoadmapAttemptStatus;
    threadId: string | null;
  } | null;
  workOrders: ObservabilityWorkOrder[];
  latestFailure: ObservabilityFailure | null;
  /**
   * 进程内连接池的实时快照。服务端未注入池探针时该字段省略（旧版服务端因此
   * 与本版 SDK 完全兼容）；注入但读取数据库上限失败时 `pgMaxConnections` 为 null。
   */
  databasePool?: DatabasePoolView;
}

export interface Improvement {
  readonly stage: string;
  readonly title: string;
  readonly goal?: GoalSpec | null;
  readonly status: 'queued' | 'dispatching' | 'running' | 'evaluating' | 'review' | 'approved' | 'rejected' | 'blocked';
  readonly baseSha: string;
  readonly candidateSha: string | null;
  readonly trace: { readonly taskId: string; readonly version: number; readonly cursor: number; readonly events: readonly string[] };
  readonly sessionId: string | null;
  readonly reviewId: string | null;
  readonly checks: Record<string, boolean> | null;
  readonly baselineChecks?: Record<string, boolean> | null;
  readonly diff: string | null;
  readonly reason: string | null;
  readonly updatedAt: string;
}

export type ContextScope = 'task' | 'project';
export type ContextVisibility = 'scoped' | 'project_shared';

export interface SharedContextView {
  id: string;
  scope: ContextScope;
  scopeId: string;
  projectId: string;
  key: string;
  version: number;
  authorTaskId: string | null;
  payload: JsonObject;
  visibility: ContextVisibility;
  createdAt: string;
}

export interface WriteSharedContextRequest {
  scope: ContextScope;
  scopeId: string;
  projectId: string;
  key: string;
  authorTaskId?: string | null;
  payload: JsonObject;
  visibility?: ContextVisibility;
}

export type ApprovalKind = 'external_action' | 'budget' | 'direction' | 'delivery';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface ApprovalView {
  id: string;
  idempotencyKey: string;
  taskId: string;
  taskVersion: number;
  kind: ApprovalKind;
  title: string;
  reason: string;
  payload: JsonObject;
  status: ApprovalStatus;
  decisionBy: string | null;
  decisionNote: string | null;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalDecisionRequest {
  decision: 'approved' | 'rejected' | 'cancelled';
  decisionBy?: string;
  decisionNote?: string | null;
}

export interface TaskDependencyView {
  taskId: string;
  version: number;
}

export interface TaskDelegationEdge {
  key: string;
  childTaskId: string;
  parentVersion: number;
  parentStepId: string;
  attempt: number;
  at: string;
}

export interface TaskTreeNode {
  task: TaskSummary;
  delivery: { sha256: string; previewUrl: string } | null;
  steps: TaskStep[];
  dependencies: TaskDependencyView[];
  delegation: TaskDelegationEdge | null;
  children: TaskTreeNode[];
}

export interface TaskTreeView {
  root: TaskTreeNode;
  task: TaskSummary;
  dependencies: TaskDependencyView[];
  delegations: TaskDelegationEdge[];
  children: TaskTreeNode[];
  totalTasks: number;
  maxDepth: number;
}

export interface DecisionInboxView {
  generatedAt: string;
  pendingApprovals: ApprovalView[];
  pendingReviews: TaskSummary[];
  totalPending: number;
}

export type RerunSkipReason =
  | 'delivered'
  | 'rejected'
  | 'already-replanned'
  | 'in-flight'
  | 'upstream-skipped';

export interface RerunPlanItemView {
  taskId: string;
  version: number;
  bindsVersion: number;
  depth: number;
}

export interface RerunPlanView {
  taskId: string;
  fromVersion: number;
  items: RerunPlanItemView[];
}

export interface RerunPlannedEntryView extends RerunPlanItemView {
  toVersion?: number;
  reason?: RerunSkipReason;
}

export interface RerunOutcomeView {
  taskId: string;
  fromVersion: number;
  planned: RerunPlannedEntryView[];
  rerun: RerunPlannedEntryView[];
  skipped: RerunPlannedEntryView[];
}

export type RoutingProfileId = 'economy' | 'balanced' | 'deep';

export interface RoutingRejectionView {
  profile: RoutingProfileId;
  reason: string;
}

export interface RoutedSubtaskView {
  key: string;
  profile: RoutingProfileId;
  modelTier: 'light' | 'standard' | 'frontier';
  rule: string;
  estimatedCostMinor: number;
  estimatedSteps: number;
  requiredDepth: number;
  rejected: RoutingRejectionView[];
}

export interface RoutingDecisionView {
  planKey: string;
  rootTaskId: string;
  taskId: string;
  taskVersion: number;
  projectId: string;
  profile: RoutingProfileId;
  rule: string;
  totalCostMinor: number;
  totalSteps: number;
  decisionDigest: string;
  subtasks: RoutedSubtaskView[];
  contextId: string;
  contextVersion: number;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// 全链路 Trace 钻取（M3 / v12 板块 ③）只读视图。
//
// 字段与服务端 `src/postgres/trace-tree.ts` 的只读投影严格一一对应；SDK 只声明
// 契约，不引用服务端源码。数组按服务端确定性顺序返回，调用方不需要再排序。
// ---------------------------------------------------------------------------

/** 账本外部操作状态。与 `src/postgres/ledger.ts` 的 OperationStatus 同值集合。 */
export type TraceTreeOperationStatus = 'reserved' | 'dispatching' | 'unknown' | 'succeeded' | 'released';

export interface TraceTreeRoutingView {
  profile: string;
  rule: string;
  decisionDigest: string;
  totalCostMinor: number;
  totalSteps: number;
}

export interface TraceTreeApprovalView {
  id: string;
  kind: ApprovalKind;
  title: string;
  status: ApprovalStatus;
  decisionBy: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface TraceTreeExternalReceiptView {
  key: string;
  externalRequestId: string | null;
  authorizationId: string;
  action: string;
  scope: string;
  status: TraceTreeOperationStatus;
  reservedMinor: number;
  settledMinor: number | null;
  receiptId: string | null;
  updatedAt: string;
}

export interface TraceTreeCostSummaryView {
  estimatedRoutingCostMinor: number;
  ledgerReservedMinor: number;
  ledgerSettledMinor: number;
  externalOperationCount: number;
  approvalCount: number;
  pendingApprovalCount: number;
}

export interface TraceTreeCodeArtifactsView {
  commitSha: string | null;
  branch: string | null;
  reviewReadyToMerge: boolean | null;
  p0Count: number | null;
}

export interface TraceTreeAgentStateView {
  executor: 't3' | 'local-cli';
  phase: string;
  status: 'starting' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  sessionId: string | null;
  projectId: string | null;
  harness: string | null;
  model: string | null;
  effort: string | null;
  detail: string | null;
  startedAt: string;
  updatedAt: string;
}

export interface TraceTreeStepTimingView {
  stepId: string;
  key: string;
  attempt: number;
  status: 'completed' | 'failed' | 'deferred' | 'late_receipt' | 'running';
  durationMs: number | null;
  error: string | null;
}

export interface TraceTreeExecutionSummaryView {
  totalDurationMs: number;
  retryCount: number;
  deferCount: number;
  failedStepCount: number;
  actualLlmCost: number;
  totalTokens: number;
  steps: readonly TraceTreeStepTimingView[];
}

export interface TraceTreeAggregateExecutionView {
  totalDurationMs: number;
  retryCount: number;
  deferCount: number;
  failedStepCount: number;
  actualLlmCost: number;
  totalTokens: number;
}

/**
 * Trace 链路里的一个缺口。与 `src/postgres/trace-tree.ts` 的 `TraceTreeGap` 同值集合。
 *
 * `*_truncated` 表示受控上界截断（深度 / 节点 / 上下文行 / 事件 / 操作键）；
 * 其余四类表示数据本身缺失或不可采信（未归属的上下文、非法路由载荷、声明的
 * operationKey 在账本里查无记录、账本缺记录）。两类都只在 `truncated` 上区分：
 * 只有 `*_truncated` 会把 `truncated` 置为 `true`。
 */
export type TraceTreeGapKind =
  | 'depth_truncated'
  | 'nodes_truncated'
  | 'contexts_truncated'
  | 'events_truncated'
  | 'operation_keys_truncated'
  | 'unattributed_context'
  | 'invalid_routing_payload'
  | 'missing_ledger_operation';

export interface TraceTreeGapView {
  kind: TraceTreeGapKind;
  /** 缺口所属任务；深度/节点截断记在最后一个被保留的父任务上，可能缺省。 */
  taskId?: string;
  detail: string;
}

export interface TraceWorkflowSnapshotView {
  id: string;
  revision: number;
  stages: readonly {
    key: string;
    provider: { key: string; revision: number };
    executionProvider?: { key: string; revision: number; model: string; effort?: string };
  }[];
}

export interface TraceTreeNodeView {
  taskId: string;
  parentTaskId: string | null;
  depth: number;
  title: string;
  workflow: string;
  status: TaskStatus;
  version: number;
  goal: GoalSpec | null;
  delivery: { artifactId: string; sha256: string; summary: string | null } | null;
  /** 当前计划版本的步骤数。 */
  stepCount: number;
  /** 该任务全部版本的追加事件数。 */
  eventCount: number;
  createdAt: string;
  updatedAt: string;
  routing: TraceTreeRoutingView | null;
  workflowSnapshot?: TraceWorkflowSnapshotView;
  codeArtifacts: TraceTreeCodeArtifactsView;
  approvals: readonly TraceTreeApprovalView[];
  operationKeys: readonly string[];
  agentState: TraceTreeAgentStateView | null;
  execution: TraceTreeExecutionSummaryView;
  /** 仅当 `includeInput: true` 时返回经脱敏处理的冻结任务输入，用于真实例子采集与回放。 */
  frozenInput?: Record<string, unknown> | null;
}

export interface TraceTreeSnapshotView {
  rootTaskId: string;
  nodes: readonly TraceTreeNodeView[];
  externalReceipts: readonly TraceTreeExternalReceiptView[];
  costSummary: TraceTreeCostSummaryView;
  executionSummary: TraceTreeAggregateExecutionView;
  /**
   * 是否存在任何 `*_truncated` 缺口。
   *
   * 为 `true` 时 `nodes` 只是真实任务树的受控子集：调用方必须把它当成「链路不完整」
   * 显式呈现，绝不能把截断后的节点集合当成完整链路。
   */
  truncated: boolean;
  /**
   * 未能完整回读或未采信的环节，按 `kind` / `taskId` / `detail` 确定性排序。
   *
   * 服务端绝不静默丢弃缺口，也不为缺口编造空对象：链路里缺什么，这里就写什么。
   */
  gaps: readonly TraceTreeGapView[];
}

/** 全链路 Trace 钻取的读取选项；缺省由服务端使用内置上限。 */
export interface TraceTreeOptions {
  maxDepth?: number;
  maxNodes?: number;
  includeInput?: boolean;
}

// ---------------------------------------------------------------------------
// M4 / v13e：Worker 池与多轨优化器策略的只读契约。
//
// 字段与服务端投影严格一一对应；SDK 只声明契约，不引用服务端源码。数组顺序由
// 服务端确定（Worker 按状态与心跳，轨道按固定四轨顺序），调用方不需要再排序。
// ---------------------------------------------------------------------------

/** 与 `src/postgres/workers.ts` 的 `WorkerStatus` 同值集合。 */
export type WorkerStatus = 'active' | 'draining' | 'stopped';

/** 单个 Worker 的心跳快照；`alive` 是服务端按 `staleAfterMs` 与心跳时间算出来的判定。 */
export interface WorkerHeartbeatView {
  workerId: string;
  host: string;
  pid: number;
  capabilities: string[];
  maxConcurrency: number;
  inflight: number;
  status: WorkerStatus;
  releaseSha: string | null;
  startedAt: string;
  lastHeartbeatAt: string;
  drainedAt: string | null;
  metadata: JsonObject;
  /** `status !== 'stopped'` 且心跳在 `staleAfterMs` 之内。 */
  alive: boolean;
}

/** Worker 池汇总；`alive` 是活跃且心跳未超时的数量（含 `draining`）。 */
export interface WorkerPoolSummaryView {
  total: number;
  active: number;
  draining: number;
  stopped: number;
  alive: number;
}

export interface WorkerListView {
  workers: WorkerHeartbeatView[];
  summary: WorkerPoolSummaryView;
  /** 本次判定使用的失联阈值（毫秒）。 */
  staleAfterMs: number;
}

/** 一次僵尸租约回收的回执；`reapedWorkers` 按 Worker 标识升序。 */
export interface ReapWorkersResult {
  reapedWorkers: string[];
  releasedStepCount: number;
}

/** 与 `src/rsi/optimizer-policy.ts` 的四轨固定顺序同值集合。 */
export type OptimizerTrackId = 'general' | 'repo-aap' | 'uig' | 'business';

export interface OptimizerTrackEpochView {
  epochId: string;
  maxEvals: number;
  usedEvals: number;
  remainingEvals: number;
  sealed: boolean;
  shared: boolean;
}

export interface OptimizerTrackSnapshotView {
  track: OptimizerTrackId;
  hasRecord: boolean;
  /**
   * 该轨是否具备自动盲测沙箱（M7 Wave 1B）。false 表示尚无自动盲测、只有记账，
   * 调用方**不得**据此声称评测胜率。
   */
  evaluationSupported: boolean;
  activeEpoch: OptimizerTrackEpochView | null;
  epochs: OptimizerTrackEpochView[];
  totalEvaluations: number;
  promotions: number;
  candidates: { total: number; inFlight: number; failed: number };
  consecutiveRejections: number;
  stopped: boolean;
  stopAfterConsecutiveRejections: number;
}

export type OptimizerHaltReason = 'quota_exhausted' | 'stop_breaker';

export interface OptimizerTrackStateView {
  track: OptimizerTrackId;
  remainingQuota: number;
  consecutiveRejections: number;
  lastScheduledRound: number | null;
  roundsSinceScheduled: number | null;
  stopped: boolean;
  eligible: boolean;
  haltReasons: OptimizerHaltReason[];
  selected: boolean;
}

export type OptimizerAllocationReason =
  | 'round_robin_rotation'
  | 'single_eligible_track'
  | 'all_tracks_halted';

export interface OptimizerAllocationView {
  schema: string;
  selectedTrack: OptimizerTrackId | null;
  reason: OptimizerAllocationReason;
  trackStates: OptimizerTrackStateView[];
  stopAfterConsecutiveRejections: number;
  round: number | null;
  /** 调度计划的确定性摘要，同输入同摘要。 */
  digest: string;
}

export interface OptimizerTracksView {
  tracks: OptimizerTrackSnapshotView[];
  /**
   * 每轨已落库的调度轮次（迁移 017 的 `optimizer_schedule_state`）。缺表时四轨全为
   * null，绝不推算。它与 `allocation.trackStates` 的 `lastScheduledRound` /
   * `roundsSinceScheduled` 来自同一份快照，因此两处必然自洽。
   */
  scheduleRounds: Record<OptimizerTrackId, OptimizerScheduleRoundView | null>;
  allocation: OptimizerAllocationView;
}

// ---------------------------------------------------------------------------
/**
 * 提案审计的裁决。`reasonCode` 是命中项中最严重的一条（服务端固定优先级），
 * 全部命中项都在 `violations` 里，不省略。
 */
export interface OptimizerProposalViolationView {
  code: string;
  field: string;
  detail: string;
}

export interface OptimizerProposalAuditView {
  approved: boolean;
  requiresHumanApproval: boolean;
  reasonCode: string | null;
  violations: OptimizerProposalViolationView[];
}

// ---------------------------------------------------------------------------
// M7 Wave 2A：Wave 1B 治理账本（迁移 017）的只读/审批协议。
//
// 审计（`POST /rsi/optimizer/audit-proposal`）仍然无副作用、返回
// `OptimizerProposalAuditView`；下面的类型描述**已落库**的那一份记录，
// 它多了落库时间、裁定与人工批准状态。
// ---------------------------------------------------------------------------

/**
 * 一份已落库的元提案。
 *
 * - `verdict: 'accepted'` 表示审计通过；`'rejected'` 表示审计拒绝，**不可翻案**。
 * - `requiresHumanApproval` 为真时必须由 `approved: true` 才可执行；
 *   `approved` 只能通过 `approveOptimizerProposal`（`POST .../proposals/:id/approve`）
 *   由人显式给出——落库本身不等于批准。
 * - `proposalDigest` 是归一化提案或拒绝集的摘要：同一 `proposalId` 换载荷再登记
 *   会被服务端拒绝（审计历史不可覆盖），因此摘要可用于逐位复现。
 */
export interface OptimizerProposalStoredView {
  proposalId: string;
  proposalDigest: string;
  kind: string;
  verdict: 'accepted' | 'rejected';
  requiresHumanApproval: boolean;
  reasons: OptimizerProposalViolationView[];
  approved: boolean;
  approver: string | null;
  approvedAt: string | null;
  createdAt: string;
}

/** `GET /rsi/optimizer/proposals` 的响应体（按登记时间倒序）。 */
export interface OptimizerProposalListView {
  proposals: OptimizerProposalStoredView[];
}

/** 单轨持久轮转状态（迁移 017 的 `optimizer_schedule_state`）。 */
export interface OptimizerScheduleRoundView {
  track: OptimizerTrackId;
  /** 该轨最近一次被调度的全局单调轮次；从未调度时为 null。 */
  lastScheduledRound: number | null;
  totalScheduled: number;
  updatedAt: string | null;
}


