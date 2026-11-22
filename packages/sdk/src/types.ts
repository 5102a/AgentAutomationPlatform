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

// 只读发行回执。release 为 null 表示当前服务使用默认构建、没有活动发行。
// SDK 只用它核对实际运行版本，不提供切换或回滚写入入口。
export interface ReleaseInfo {
  release: string | null;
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
  allocation: OptimizerAllocationView;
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
