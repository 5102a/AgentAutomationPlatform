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
