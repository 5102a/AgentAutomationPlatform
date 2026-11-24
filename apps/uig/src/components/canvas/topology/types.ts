import type { Node } from '@xyflow/react';
import type {
  DatabasePoolView,
  DevTrackStatus,
  IntegrationBatchStatus,
  OptimizerTracksView,
  TaskStatus,
  WorkerPoolSummaryView,
} from '@aap/sdk';

/**
 * 拓扑画布的数据契约。
 *
 * 这里只放**类型与纯函数**，不放任何取数逻辑：设计文档 §3.2 的边界纪律要求
 * `components/canvas/` 只接收 props、绝不发请求。取数集中在
 * `views/topology-view.tsx`（唯一允许调用 SDK 的地方），画布是纯投影。
 *
 * 所有 `import type` 都会被 TypeScript 与 esbuild 擦除；唯一会留下运行时引用的
 * 是 `@xyflow/react` 的 `Node` 类型——它同样只是类型，因此本文件不会把
 * `@xyflow/react` 拖进首屏 chunk，即便 `TopologyView` 被 `main.tsx` 静态引入。
 */

/**
 * 根任务由主 Agent 编排时使用的工作流 ID。
 *
 * **故意在 UIG 里写一份字面量而不是从服务端导入**：`check-harness.mjs` 的
 * `checkUig` 明令禁止 `apps/uig/src/**` 导入服务端 `src/` 源码，而 `@aap/sdk`
 * 也没有把这个常量导出。它与 `src/orchestration/lead.ts` 的
 * `LEAD_ORCHESTRATE_WORKFLOW_ID` 必须逐字一致——改一处就要改两处，这是已知的
 * 重复点，换来的是依赖红线不被突破。
 */
export const LEAD_ORCHESTRATE_WORKFLOW_ID = 'agent.lead-orchestrate.v1';

/** 节点的视觉身份。前五类是平台基础设施，agent 是全局展开的 Agent 节点，后四类是单任务 DAG。 */
export type PlatformNodeKind =
  | 'dispatch-hub'
  | 'pg-queue'
  | 'worker-cluster'
  | 'preview-sandbox'
  | 'integration-gate'
  | 'agent';

export type TaskNodeKind = 'leader' | 'group' | 'member' | 'more';

export type TopologyNodeKind = PlatformNodeKind | TaskNodeKind;

/** 全局拓扑中的 Agent 筛选模式。 */
export type AgentFilter = 'all' | 'active' | 'team';

/**
 * 节点尺寸。写死在契约层而不是组件里，因为 dagre 排布要按它算间距：
 * 尺寸与渲染必须同源，否则算出来的坐标与实际卡片对不上，连线端点会漂。
 */
export const PLATFORM_NODE_WIDTH = 268;
export const PLATFORM_NODE_HEIGHT = 204;
export const AGENT_NODE_SIZE = { width: 242, height: 126 } as const;
export const TASK_NODE_SIZES: Record<'leader' | 'group' | 'member' | 'more', { width: number; height: number }> = {
  leader: { width: 308, height: 186 },
  group: { width: 256, height: 162 },
  member: { width: 228, height: 142 },
  more: { width: 212, height: 104 },
};

/** 取一个节点在布局与渲染时共同使用的尺寸（始终返回新对象，避免 dagre 就地写入互相覆盖）。 */
export function nodeSizeOf(type: string): { width: number; height: number } {
  if (type === 'agent') return { width: AGENT_NODE_SIZE.width, height: AGENT_NODE_SIZE.height };
  if (type === 'leader' || type === 'group' || type === 'member' || type === 'more') {
    const size = TASK_NODE_SIZES[type];
    return { width: size.width, height: size.height };
  }
  return { width: PLATFORM_NODE_WIDTH, height: PLATFORM_NODE_HEIGHT };
}

/**
 * 连线语义。口径来自设计文档 §2.2 第 6 项与 Phase 3 3.4：
 *
 * - `active`：上游正在执行（运行中青/翠脉冲）；
 * - `idle`：已完成或空闲的链路（暗青细实线）；
 * - `queued`：下游排队等待（虚线）；
 * - `blocked`：上游失败，链路被卡住（红）；
 * - `truncated`：受控截断，链路不完整（琥珀点线）；
 * - `unknown`：能力未装配（HTTP 503），整条链路熄灯（灰紫）。
 */
export type EdgeKind = 'active' | 'idle' | 'queued' | 'blocked' | 'truncated' | 'unknown';

/** 单个 Worker 的槽位读数，字段逐项来自 `listWorkers()`。 */
export interface WorkerSlot {
  workerId: string;
  status: 'active' | 'draining' | 'stopped';
  alive: boolean;
  inflight: number;
  maxConcurrency: number;
}

/** 四轨优化器的一轨读数；顺序即服务端顺序（general / repo-aap / uig / business）。 */
export interface TrackStateView {
  track: string;
  remainingQuota: number | null;
  stopped: boolean;
  selected: boolean;
  eligible: boolean;
}

/** 六门禁单项四态；与 `DevTracksPanel` 的口径完全一致（缺项不静默消失）。 */
export type GateState = 'passed' | 'failed' | 'skipped' | 'missing';

export interface GateChip {
  name: string;
  state: GateState;
}

export interface DispatchHubData extends Record<string, unknown> {
  kind: 'dispatch-hub';
  workflowId: string;
  sourceTitle: string;
  /** 可用工作流数；未读到为 `null`。 */
  workflowCount: number | null;
  total: number | null;
  byStatus: Record<TaskStatus, number> | null;
}

export interface PgQueueData extends Record<string, unknown> {
  kind: 'pg-queue';
  queued: number | null;
  running: number | null;
  /** 服务端未注入池探针时为 `null`——那是「不可得」，不是「0」。 */
  pool: DatabasePoolView | null;
  /** 池读数为何不可得的一句话说明；可得时为空串。 */
  poolNote: string;
  unknown: boolean;
  error: string;
}

export interface WorkerClusterData extends Record<string, unknown> {
  kind: 'worker-cluster';
  /** 真 = `/workers` 返回 503 或读取失败：整卡熄灯并显式标「状态未知（读取失败）」。 */
  unknown: boolean;
  error: string;
  summary: WorkerPoolSummaryView | null;
  slots: WorkerSlot[];
  /** 领域插件目录；未读到为 `null`，绝不当作「0 个插件」。 */
  pluginCount: number | null;
  rejectedCount: number | null;
  pluginsUnknown: boolean;
  pluginsError: string;
  tracks: TrackStateView[];
  tracksUnknown: boolean;
  tracksError: string;
}

export interface PreviewSandboxData extends Record<string, unknown> {
  kind: 'preview-sandbox';
  unknown: boolean;
  error: string;
  previews: Array<{
    trackKey: string;
    title: string;
    /** 只保留服务端返回的合法端口；其余一律 `null`，绝不渲染坏链接。 */
    port: number | null;
    schema: string | null;
    status: DevTrackStatus;
  }>;
  total: number | null;
}

export interface IntegrationGateData extends Record<string, unknown> {
  kind: 'integration-gate';
  unknown: boolean;
  error: string;
  /** 六项固定顺序，缺项显式呈现为 `missing`。 */
  gates: GateChip[];
  hasBatch: boolean;
  batchKey: string | null;
  batchStatus: IntegrationBatchStatus | null;
  /** 主发行 SHA（`getRelease().release`）。 */
  releaseSha: string | null;
  /** 独立 UIG 通道（`getRelease().uig`）；未激活时全为 `null`。 */
  uigBundleSha256: string | null;
  uigSourceSha: string | null;
  releaseUnknown: boolean;
  /** 决策收件箱待办数；读不到为 `null`。 */
  pendingDecisions: number | null;
}

/** 步骤汇总后的单一状态灯：有失败即失败，其次运行中，再次全部完成，否则排队。 */
export type StepRollup = 'queued' | 'running' | 'done' | 'failed';

export interface LeaderNodeData extends Record<string, unknown> {
  kind: 'leader';
  taskId: string;
  title: string;
  version: number;
  status: TaskStatus;
  workflow: string;
  /** 只有 `agent.lead-orchestrate.v1` 的根任务才戴金冠。 */
  crowned: boolean;
  done: number;
  total: number;
  stepState: StepRollup;
  artifacts: number;
  children: number;
}

export interface GroupNodeData extends Record<string, unknown> {
  kind: 'group';
  taskId: string;
  title: string;
  delegationKey: string | null;
  version: number;
  status: TaskStatus;
  done: number;
  total: number;
  stepState: StepRollup;
  artifacts: number;
  children: number;
  attempt: number;
}

export interface MemberNodeData extends Record<string, unknown> {
  kind: 'member';
  taskId: string;
  title: string;
  delegationKey: string | null;
  version: number;
  status: TaskStatus;
  done: number;
  total: number;
  stepState: StepRollup;
  artifacts: number;
  attempt: number;
}

/** 全局拓扑中展开的每个真实 Agent 节点（对应一个根任务或委派子任务执行者）。 */
export interface AgentNodeData extends Record<string, unknown> {
  kind: 'agent';
  taskId: string;
  rootTaskId: string;
  agentId: string;
  name: string;
  roleLabel: string;
  isLeader: boolean;
  isTeam: boolean;
  status: TaskStatus;
  workflow: string;
  version: number;
  delegationKey: string | null;
  done: number;
  total: number;
  stepState: StepRollup;
  artifacts: number;
  paletteIndex: number;
  updatedAt: string;
}

/** 截断标记：显示「还有 N 个任务未展开」，而不是悄悄少画几个节点。 */
export interface MoreNodeData extends Record<string, unknown> {
  kind: 'more';
  hiddenCount: number;
  totalTasks: number;
  expandedTasks: number;
}

export type TopologyNodeData =
  | DispatchHubData
  | PgQueueData
  | WorkerClusterData
  | PreviewSandboxData
  | IntegrationGateData
  | AgentNodeData
  | LeaderNodeData
  | GroupNodeData
  | MemberNodeData
  | MoreNodeData;

export type TopologyNode =
  | Node<DispatchHubData, 'dispatch-hub'>
  | Node<PgQueueData, 'pg-queue'>
  | Node<WorkerClusterData, 'worker-cluster'>
  | Node<PreviewSandboxData, 'preview-sandbox'>
  | Node<IntegrationGateData, 'integration-gate'>
  | Node<AgentNodeData, 'agent'>
  | Node<LeaderNodeData, 'leader'>
  | Node<GroupNodeData, 'group'>
  | Node<MemberNodeData, 'member'>
  | Node<MoreNodeData, 'more'>;

/** 画布只消费这一份派生结果，不再自己算布局。 */
export interface FlowEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  targetHandle?: string;
  kind: EdgeKind;
  /** 边上的一句话说明（悬停可见），全部来自真实字段。 */
  label: string;
}

export interface FlowGraph {
  nodes: TopologyNode[];
  edges: FlowEdge[];
}

/** 标签文案：节点内与右侧详情条共用一份，避免两处各写一套说法。 */
export const gateStateLabels: Record<GateState, string> = {
  passed: '通过',
  failed: '失败',
  skipped: '跳过（视为未验证）',
  missing: '未运行',
};

/** 上线前六类硬门禁的固定顺序（与服务端 `REQUIRED_PRE_RELEASE_GATES` 一致）。 */
export const GATE_ORDER = ['build', 'check', 'migration-check', 'docs-check', 'harness-check', 'full-regression'] as const;

export const gateLabels: Record<string, string> = {
  build: '构建',
  check: '类型检查',
  'migration-check': '迁移安全',
  'docs-check': '文档检查',
  'harness-check': 'Harness',
  'full-regression': '全量回归',
};

export const edgeKindLabels: Record<EdgeKind, string> = {
  active: '运行中（脉冲）',
  idle: '空闲',
  queued: '排队',
  blocked: '阻塞',
  truncated: '链路不完整',
  unknown: '状态未知',
};

/** 单任务 DAG 的展开上限。超出时显式显示「已展开 N / 共 M」，绝不静默截断。 */
export const DAG_NODE_LIMIT = 150;
/** 全局平台拓扑中默认展开的 Agent 节点上限；超出时显式挂 `more` 截断节点。 */
export const PLATFORM_AGENT_LIMIT = 15;

/** 同时参与脉冲动画的边数上限（设计文档 Phase 3 3.4：「同时动画边 ≤ 40」）。 */
export const ANIMATED_EDGE_LIMIT = 40;

/** 「状态未知（读取失败）」的固定文案——与 `StatusUnknown` 组件逐字一致。 */
export const UNKNOWN_STATE_LABEL = '状态未知（读取失败）';
