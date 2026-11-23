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

export interface TaskSummary {
  id: string;
  title: string;
  workflow: string;
  status: TaskStatus;
  version: number;
  input: JsonObject;
  goal?: GoalSpec | null;
  updatedAt: string;
}

export interface TaskStep {
  id: string;
  key: string;
  status: StepStatus;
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

export interface TaskDetail {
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
  tasks: { total: number; byStatus: Record<TaskStatus, number> };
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
  codeArtifacts: TraceTreeCodeArtifactsView;
  approvals: readonly TraceTreeApprovalView[];
  operationKeys: readonly string[];
}

export interface TraceTreeSnapshotView {
  rootTaskId: string;
  nodes: readonly TraceTreeNodeView[];
  externalReceipts: readonly TraceTreeExternalReceiptView[];
  costSummary: TraceTreeCostSummaryView;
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
}

// ---------------------------------------------------------------------------
// 分级自动放行策略（M3 / v12 板块 ②）只读/写入视图。
//
// 硬红线（不可逆外部副作用永久豁免）由服务端代码常量强制，任何策略行都无法放开；
// 这里的类型只描述可审计的策略面。
// ---------------------------------------------------------------------------

export type AutoReleaseDecision =
  | 'auto_approved'
  | 'manual_required'
  | 'blocked_irreversible'
  | 'blocked_frozen';

export interface AutoReleasePolicyView {
  workflow: string;
  enabled: boolean;
  minConsecutivePasses: number;
  maxCostMinor: number;
  requireCleanVerification: boolean;
  emergencyFreeze: boolean;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface AutoReleaseAuditView {
  id: string;
  taskId: string;
  taskVersion: number;
  workflow: string;
  decision: AutoReleaseDecision;
  reason: string;
  consecutivePasses: number;
  estimatedCostMinor: number;
  createdAt: string;
}

/** 写入单个工作流策略的请求体；`workflow` 由路径参数决定。 */
export interface UpsertAutoReleasePolicy {
  /**
   * PUT 是全量替换，必须显式给出：仓储层对缺省值按 false 处理，若这里允许省略，
   * 一次「只改阈值」的编辑会静默停用既有自动放行策略（与 HTTP body schema 一致）。
   */
  enabled: boolean;
  minConsecutivePasses: number;
  /** 单位：分（minor units），非负安全整数。 */
  maxCostMinor: number;
  requireCleanVerification?: boolean;
  /** 缺省时新建为 `false`；更新时保持既有值，避免普通编辑静默解除熔断。 */
  emergencyFreeze?: boolean;
  updatedBy: string;
}

/** 一键熔断 / 解除熔断的回执。 */
export interface AutoReleaseFreezeState {
  globalFreeze: boolean;
  updatedCount: number;
}

export interface AutoReleasePolicyList {
  globalFreeze: boolean;
  policies: AutoReleasePolicyView[];
}

export interface AutoReleaseAuditList {
  entries: AutoReleaseAuditView[];
}

/** 一次自动放行评估的结果；`status` 是评估后的任务状态（未放行保持 `review`）。 */
export interface AutoReleaseEvaluationView {
  taskId: string;
  taskVersion: number;
  workflow: string;
  allowed: boolean;
  decision: AutoReleaseDecision;
  reason: string;
  consecutivePasses: number;
  estimatedCostMinor: number;
  auditId: string;
  status: TaskStatus;
}

/** 自动放行审计的只读查询条件。 */
export interface AutoPolicyAuditQuery {
  taskId?: string;
  limit?: number;
}

// ---------------------------------------------------------------------------
// M4 / v13e：Worker 池、领域插件目录与多轨优化器策略的只读契约。
//
// 字段与服务端投影严格一一对应；SDK 只声明契约，不引用服务端源码。数组顺序由
// 服务端确定（Worker 按状态与心跳，插件按目录名，轨道按固定四轨顺序），调用方
// 不需要再排序。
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

/** 与 `src/plugins/registry.ts` 的 `DomainPluginKind` 同值集合。 */
export type DomainPluginKind = 'readonly-local' | 'external-action';

export interface DomainPluginInputFieldView {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'string[]';
  required: boolean;
  description?: string;
}

/** 已加载并注册进平台工作流的插件元数据（不含任何绝对路径）。 */
export interface DomainPluginSummaryView {
  pluginId: string;
  workflow: string;
  title: string;
  description: string;
  version: string;
  kind: DomainPluginKind;
  /** 插件目录内的入口相对路径（清单里声明的那个）。 */
  entry: string;
  /** 入口按 LF 归一后的 SHA-256，加载期与每次执行前都会核对。 */
  entrySha256: string;
  /** 清单规范 JSON 摘要，用于交付回执追溯。 */
  manifestSha256: string;
  timeoutMs: number;
  maxOutputBytes: number;
  inputFields: DomainPluginInputFieldView[];
}

/** 被拒载的插件目录与稳定原因码。 */
export interface DomainPluginRejectedView {
  dir: string;
  pluginId: string | null;
  reason: string;
  detail: string;
}

export interface DomainPluginCatalogView {
  plugins: DomainPluginSummaryView[];
  rejected: DomainPluginRejectedView[];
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
// M5 / v14d：多版本并行开发、隔离预览试跑与集成合流的公共协议。
//
// 字段与服务端 HTTP 投影（`src/server/http.ts`）逐项一一对应；SDK 只声明契约，
// 不引用服务端源码。三类标识都由服务端生成，调用方只读：
//   - `id` 是 36 位小写 UUID（轨道与批次的主键）；
//   - `trackKey` / `batchKey` 是人可读且稳定的业务键（1..64，首字符字母或数字）；
//   - `baseSha` / `headSha` / `candidateSha` 一律是 40 位小写十六进制提交 SHA，
//     绝不接受 `HEAD` 这类可漂移值。
//
// 状态机由服务端仓储（`src/postgres/dev-tracks.ts`）独占：SDK 不提供任何「直接改
// 状态」的方法，只读投影 + 四个受控写入口（建轨道、启停预览、触发集成）。
// ---------------------------------------------------------------------------

/** 开发版本的生命周期状态；与仓储 `DEV_TRACK_STATUSES` 同值集合。 */
export type DevTrackStatus =
  | 'developing'
  | 'verifying'
  | 'verified'
  | 'rework_required'
  | 'abandoned'
  | 'integrated';

/** 集成批次的生命周期状态；与仓储 `INTEGRATION_BATCH_STATUSES` 同值集合。 */
export type IntegrationBatchStatus =
  | 'pending'
  | 'gating'
  | 'merging'
  | 'regressing'
  | 'ready_for_release'
  | 'released'
  | 'failed'
  | 'aborted';

/** 预览实例的最近一次已知状态；权威事实始终是实际进程与 schema 是否存在。 */
export type TrackPreviewStatus = 'stopped' | 'starting' | 'running' | 'failed';

/** 预览健康探测结果（`GET /api/v1/health` 与 `/api/v1/version`）。 */
export interface TrackPreviewHealthView {
  ok: boolean;
  /** 预览实例自己报告的发行 SHA；该开发版本没设 `AAP_RELEASE_SHA` 时为 null。 */
  release: string | null;
  checkedAt: string;
  statusCode?: number;
}

/**
 * 开发版本的预览投影。
 *
 * 字段全部可空：`recordPreview` 只记录「上一次已知状态」，停止后端口与 PID 可能
 * 已被回收，服务端**如实**返回 null 而不是编造。`baseUrl` 只在端口已知时给出。
 */
export interface TrackPreviewView {
  status: TrackPreviewStatus;
  port: number | null;
  baseUrl: string | null;
  schema: string | null;
  artifactDir: string | null;
  apiPid: number | null;
  workerPid: number | null;
  health: TrackPreviewHealthView | null;
  startedAt: string | null;
  stoppedAt: string | null;
  error: string | null;
}

/** 单项验证结论（check / build / docs-check / harness-check）。 */
export interface DevTrackVerificationCheckView {
  name: string;
  passed: boolean;
  durationMs?: number;
  detail?: string;
}

export interface DevTrackVerificationView {
  passed: boolean;
  checks: DevTrackVerificationCheckView[];
  completedAt: string | null;
  detail: string | null;
}

/** 只读交叉评审结论摘要；`digest` 是可复现的 64 位小写十六进制摘要。 */
export interface DevTrackReviewView {
  readyToMerge: boolean;
  p0Count: number;
  p1Count: number;
  digest: string | null;
}

/** 一个开发版本的只读投影。 */
export interface DevTrackView {
  id: string;
  trackKey: string;
  title: string;
  requirementRef: string;
  baseSha: string;
  branch: string;
  worktreePath: string;
  status: DevTrackStatus;
  headSha: string | null;
  changedPaths: string[];
  review: DevTrackReviewView;
  verification: DevTrackVerificationView;
  preview: TrackPreviewView | null;
  taskId: string | null;
  createdAt: string;
  updatedAt: string;
  verifiedAt: string | null;
  integratedAt: string | null;
}

/** `listDevTracks` 的查询条件；三项都可选，服务端另有上限。 */
export interface DevTrackListQuery {
  status?: DevTrackStatus;
  baseSha?: string;
  /** 1..200；缺省由服务端取 50。 */
  limit?: number;
}

/** 按状态分组的计数；六个状态全部出现（缺的记 0），调用方不需要自己补齐。 */
export interface DevTrackStatusSummary {
  total: number;
  byStatus: Record<DevTrackStatus, number>;
}

export interface DevTrackListView {
  tracks: DevTrackView[];
  summary: DevTrackStatusSummary;
  /** 当前安装的发行 SHA；没有活动发行时为 null（不伪造版本）。 */
  stableReleaseSha: string | null;
}

/**
 * 创建开发版本的请求体。
 *
 * `baseSha` 必须是 40 位提交 SHA：开发基线写死，绝不接受 `HEAD` 这类可漂移值。
 * 幂等键不在这里，而是写请求头——见 `createDevTrack` 的第三个参数。
 */
export interface CreateDevTrackInput {
  trackKey: string;
  title: string;
  requirementRef: string;
  baseSha: string;
  branch: string;
  worktreePath: string;
  changedPaths?: string[];
  taskId?: string | null;
}

/** 启动预览的选项。`keepSchema` 为 true 时停止后保留预览 schema 供人工排查。 */
export interface StartDevTrackPreviewOptions {
  keepSchema?: boolean;
}

/** 停止预览的选项；`dropSchema` 缺省 true。 */
export interface StopDevTrackPreviewOptions {
  dropSchema?: boolean;
}

/**
 * 启停预览的响应：回写后的轨道快照 + 本次预览状态。
 *
 * 两者一起返回是刻意的——预览是外部进程事实，服务端每次启停都会把已知状态写回
 * 轨道，调用方拿到的一定是「写回之后」的那一份，不需要再发一次列表请求。
 */
export interface DevTrackPreviewView {
  track: DevTrackView;
  preview: TrackPreviewView;
}

/** 停止预览的响应：额外给出真实的清理结果，绝不用「已停止」掩盖残留。 */
export interface DevTrackPreviewStopView extends DevTrackPreviewView {
  /** 该轨道本来就没有运行中的预览实例（幂等停止）。 */
  alreadyStopped: boolean;
  schemaDropped: boolean;
  artifactRemoved: boolean;
  portReleased: boolean;
  /** 清理过程中的逐条失败原因；空数组表示全部清理成功。 */
  errors: string[];
}

/** 单条回归门禁回执；`passed` 是服务端判定（`exitCode === 0` 且零失败、零跳过）。 */
export interface IntegrationRegressionView {
  name: string;
  exitCode: number;
  durationMs: number;
  failures: number;
  skipped: number;
  passed: boolean;
}

/** 集成批次投影。 */
export interface IntegrationBatchView {
  id: string;
  batchKey: string;
  /** 目标分支；M5 只允许 `main`。 */
  targetBranch: string;
  baseSha: string;
  /** 合流成功后的候选提交；`ready_for_release` 之前为 null。 */
  candidateSha: string | null;
  status: IntegrationBatchStatus;
  /** 参与本批次的轨道标识，顺序即期望合流顺序。 */
  trackKeys: string[];
  /** 实际合流顺序（逐位提交 SHA，便于逐位复现）。 */
  mergeOrder: string[];
  /** 1 为首次，最多 3（首次 + 2 轮再整合）。 */
  attempt: number;
  /** 再整合历史；元素结构由服务端定义（`round` / `outcome` / `detail` 等）。 */
  reintegration: JsonValue[];
  regressions: IntegrationRegressionView[];
  lastError: string | null;
  release: JsonObject | null;
  readyAt: string | null;
  releasedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** `release.releaseSha`；未发行时为 null。 */
  releaseSha: string | null;
  /** `release.previousSha`（秒级回滚目标）；未发行时为 null。 */
  previousReleaseSha: string | null;
}

/** `listIntegrationBatches` 的查询条件。 */
export interface IntegrationBatchListQuery {
  status?: IntegrationBatchStatus;
  /** 1..200；缺省由服务端取 50。 */
  limit?: number;
}

/**
 * 一条被准入守卫拒绝的轨道。
 *
 * `code` 是稳定原因码（仓储的 `DevTrackRejectCode` 与集成引擎的
 * `IntegrationTrackRejectReason` 并集），调用方按它分流，不解析 `detail` 文案。
 */
export interface IntegrationRejectView {
  trackKey: string;
  code: string;
  detail: string;
}

export interface IntegrationBatchSummary {
  total: number;
  byStatus: Record<IntegrationBatchStatus, number>;
  /** 已就绪等待人工发版的批次数。 */
  readyForRelease: number;
}

export interface IntegrationBatchListView {
  batches: IntegrationBatchView[];
  summary: IntegrationBatchSummary;
  stableReleaseSha: string | null;
}

/**
 * `POST /api/v1/integrations` 的两种终态投影。
 *
 * - `accepted: true`：批次已落库。`batch` 是落库后的真实快照；`result` 只在本次真的
 *   跑完了集成引擎时存在（`runIntegrationBatch` 的完整回执，含合并顺序与逐项回归）。
 *   仅建准入批次（本机没配 `integrationRunner`）时 `result: null`，批次停在 `pending`。
 * - `accepted: false`：准入守卫拒绝。此时**绝不建批次、绝不触碰 `main`**，
 *   `batch` 与 `result` 都为 null，`rejects` 逐条给出原因码。
 *
 * HTTP 状态与其对应关系（HTTP 层不另造语义）：
 * - `accepted: true` + `result !== null` → 200（集成已跑完，`ready_for_release`）；
 * - `accepted: true` + `result === null` → 202（批次已建，等运行器执行）；
 * - `accepted: false` → 409 + 同一份 `rejects` 数组。
 */
export interface TriggerIntegrationResponseView {
  accepted: boolean;
  batch: IntegrationBatchView | null;
  result: IntegrationBatchResultView | null;
  rejects: IntegrationRejectView[];
}

/**
 * 集成引擎的完整回执（`src/orchestration/integration.ts` 的 `IntegrationBatchResult`
 * 的协议投影）。字段名与服务端同源，UIG 与外部调用方按同一份契约消费。
 */
export interface IntegrationBatchResultView {
  id: string;
  batchKey: string;
  baseSha: string;
  /** 已原子推进到 `main` 的集成提交。 */
  integratedSha: string;
  status: 'ready_for_release';
  trackKeys: string[];
  mergeOrder: string[];
  attempt: number;
  reintegrationRounds: number;
  reintegration: JsonValue[];
  conflictReport: JsonValue[];
  regressions: IntegrationRegressionView[];
  regressionSummary: { passed: boolean; checks: IntegrationRegressionView[]; blockers: string[] };
  readyAt: string;
  tracksIntegrated: boolean;
  /** 显式声明：集成引擎绝不激活生产发布（红线，恒为 false）。 */
  releaseActivated: false;
}

/**
 * 创建并启动一个集成批次的请求体。
 *
 * `trackKeys` 的顺序就是合流顺序，服务端不做任何重排。`baseSha` 缺省时服务端取
 * 本批次全部轨道共同的开发基线；轨道基线不一致会被拒绝（跨基线合流必须先 rebase）。
 * 幂等键同样走请求头——见 `triggerIntegrationBatch` 的第三个参数。
 */
export interface CreateIntegrationInput {
  batchKey: string;
  trackKeys: string[];
  baseSha?: string;
}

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

// ---------------------------------------------------------------------------
// 并发档位配置中心：三档预设（`low` / `medium` / `high`）+ `custom` 自定义与
// 13 个 AAP/ACP 点位的四层合并配置。
//
// 字段与服务端 `src/orchestration/concurrency-profile.ts` 的纯函数契约同值集合；
// SDK 只声明投影，不引用服务端源码，也不做任何本地兜底：
// - 配置是否合法由服务端严格解析（未知字段、未知点位、越界与跨字段关系不一致
//   一律 400），SDK 不补齐、不夹取；
// - 未装配配置中心时服务端返回 503，调用方拿到的 503 就是「本机没装这条能力」。
// ---------------------------------------------------------------------------

/** 三档预设标识（`custom` 不是第四档，而是「以某一档为基线再逐项自定义」）。 */
export type ConcurrencyPresetIdView = 'low' | 'medium' | 'high';
export type ConcurrencyModeView = 'low' | 'medium' | 'high' | 'custom';

/** 点位的对抗/择优策略；与 `TOURNAMENT_STRATEGIES` 同值集合。 */
export type TournamentStrategyView =
  | 'best_of_n_deterministic'
  | 'rubric_then_tournament'
  | 'multi_critic_panel';

/** 快照来源：`builtin` 为服务端内置预设，`configured` 为已保存的配置。 */
export type ConcurrencyProfileSourceView = 'builtin' | 'configured';

/** 一个档位预设的完整数值面。字段语义见服务端 `ConcurrencyPreset`。 */
export interface ConcurrencyPresetView {
  id: ConcurrencyPresetIdView;
  /** 整机可用并发槽位总数。 */
  maxTotalConcurrency: number;
  /** 单个任务最多同时推进的并行数。 */
  maxTaskConcurrency: number;
  /** 预留交互式派单的槽位，必须严格小于整机上限。 */
  reservedInteractiveSlots: number;
  /** 默认候选数（按点位上限夹取后使用）。 */
  defaultCandidates: number;
  /** 档位期望的默认选取数；与点位 `defaultTopK` 取较大者作为基线。 */
  defaultTopK: number;
  /** 是否启用两两对调式对抗。 */
  pairwiseSwap: boolean;
  /** 编码点位（`aap.code-worktree`）的默认候选数。 */
  codeCandidates: number;
  /** 交叉评审点位（`aap.code-review`）的默认评审席位数。 */
  codeReviewPerspectives: number;
  /** RSI 非 PG 选题搜索的默认并发。 */
  rsiNonPgConcurrency: number;
}

/** 一个已登记的并发点位（`project` 决定 UIG 的 AAP / ACP 分栏）。 */
export interface ConcurrencyPointView {
  id: string;
  project: 'aap' | 'acp';
  title: string;
  /** 该点位默认使用的对抗/择优策略。 */
  defaultStrategy: TournamentStrategyView;
  /** 该点位默认入选数（点位下限）。 */
  defaultTopK: number;
  /** 该点位候选数硬上限；任何显式覆写不得超过它（服务端据此拒绝，不做夹取）。 */
  maxCandidates: number;
  /** 是否允许把多个候选合成为终稿。 */
  allowSynthesis: boolean;
}

/**
 * 单点位覆写：所有字段可选，未给出的字段沿用下一层（预设或 custom 全局），
 * 服务端拒绝未知字段。显式值越过点位上限会被拒绝，而不是静默夹紧。
 */
export interface ConcurrencyPointOverrideView {
  enabled?: boolean;
  strategy?: TournamentStrategyView;
  candidates?: number;
  selectTopK?: number;
  pairwiseSwap?: boolean;
  criticCount?: number;
  allowSynthesis?: boolean;
  maxParallelPerTask?: number;
}

/** `custom` 模式的全局覆写；未给出的字段沿用 `basePreset` 的值。 */
export interface ConcurrencyOverridesView {
  maxTotalConcurrency?: number;
  maxTaskConcurrency?: number;
  reservedInteractiveSlots?: number;
  defaultCandidates?: number;
  defaultTopK?: number;
  pairwiseSwap?: boolean;
  codeCandidates?: number;
  codeReviewPerspectives?: number;
  rsiNonPgConcurrency?: number;
}

/**
 * 并发配置（`PUT /concurrency-profile` 的请求体，也是快照里 `config` 的形态）。
 *
 * 非 `custom` 模式携带 `basePreset` / `custom` 属于语义含糊，服务端直接拒绝；
 * 调用方应为每种模式只给该模式允许的字段。
 */
export interface ConcurrencyConfigView {
  mode: ConcurrencyModeView;
  /** 仅 `custom` 模式使用；缺省为 `medium`。 */
  basePreset?: ConcurrencyPresetIdView;
  /** 仅 `custom` 模式使用。 */
  custom?: ConcurrencyOverridesView;
  /** 键必须是已登记点位 id；值为该点位的覆写。 */
  pointOverrides?: Record<string, ConcurrencyPointOverrideView>;
}

/** 四层合并后的单点位策略（预设 → custom → 点位覆写 → 运行覆写）。 */
export interface ResolvedPointPolicyView {
  enabled: boolean;
  pointId: string;
  mode: ConcurrencyModeView;
  strategy: TournamentStrategyView;
  /** 该点位允许的同时并行数（整机上限之内的每任务预算）。 */
  effectiveConcurrency: number;
  candidates: number;
  selectTopK: number;
  pairwiseSwap: boolean;
  criticCount: number;
  allowSynthesis: boolean;
  /** 策略全字段的确定性摘要；同输入同摘要。 */
  decisionDigest: string;
}

/**
 * 并发配置中心的一次完整快照。
 *
 * `config` 是当前生效配置，`presets` / `points` 是服务端登记表（只读），
 * `updatedAt` 是配置最后保存时刻，`source` 说明这份配置来自内置预设还是已保存值。
 * 调用方必须把快照当权威：读取失败时不要拿本地默认值顶上。
 */
export interface ConcurrencyProfileSnapshotView {
  config: ConcurrencyConfigView;
  presets: Record<ConcurrencyPresetIdView, ConcurrencyPresetView>;
  points: ConcurrencyPointView[];
  updatedAt: string;
  source: ConcurrencyProfileSourceView;
}
