/**
 * 拟人化投影引擎（M6 Phase 2）。
 *
 * 这是一个**纯函数**模块：输入是 `@aap/sdk` 的真实快照，输出是办公室 / 大组 / 小组 /
 * 工位桌 / 线束 / 公共街区这些「拟人模型」。它不碰 DOM、不碰网络、不碰 WebGL，因此
 * 抽屉、拓扑图（Phase 3）与 2.5D 工厂（Phase 4）可以消费同一份投影，不会各画一套。
 *
 * 三条不可违反的口径（对应 `docs/m6-uig-plan.md` §1.3 / §2.2）：
 *
 * 1. **只投影，不推断**。模型里每个字段都能指出它来自 SDK 的哪个字段；服务端没给的
 *    （步骤、水位、端口、SHA）一律标成「不可得」，绝不用 0 或编造值冒充。
 * 2. **未知不等于空**。读取中 / 读取失败 / 503 未装配 / 服务端未注入字段是四种不同的
 *    事实，模型用 `Availability` 分别表达，绝不把「读不到」画成「没人」。
 * 3. **办公室只由根任务派生**。AAP 没有「项目」实体，一间办公室 = 一个任务；大组 = 第一层
 *    委派，小组 = 第二层。展示层之外（`MAX_DISPLAYED_TIER` 以下）只计数并显式标注，
 *    绝不静默丢弃。
 */
import type {
  DatabasePoolView,
  DevTrackStatus,
  DevTrackView,
  DomainPluginCatalogView,
  IntegrationBatchListView,
  IntegrationBatchStatus,
  IntegrationBatchView,
  IntegrationRegressionView,
  Observability,
  OptimizerTrackId,
  OptimizerTracksView,
  ReleaseInfo,
  StepStatus,
  TaskDetail,
  TaskStatus,
  TaskStep,
  TaskSummary,
  TaskTreeNode,
  TaskTreeView,
  TrackPreviewStatus,
  UigReleaseInfo,
  WorkerHeartbeatView,
  WorkerListView,
  WorkerStatus,
  WorkflowInfo,
} from '@aap/sdk';

/** 团队编排工作流标识；与服务端 `src/orchestration/lead.ts` 的同名常量逐字一致。 */
export const LEAD_WORKFLOW_ID = 'agent.lead-orchestrate.v1';

/**
 * 同屏最多渲染的办公室数（渲染预算，不是数据上限）。
 *
 * 超出部分由 `OfficeBoard.hidden` 如实计数，UI 必须提供「更多 N 间」入口——
 * 静默截断会让操作员以为平台只有这么多任务。
 */
export const MAX_RENDERED_OFFICES = 12;

/** 展示到第几层委派：0 是 Leader，1 是大组，2 是小组。 */
export const MAX_DISPLAYED_TIER = 2;

/** 服务端任务树深度上限（`src/server/http.ts` 的 `MAX_TREE_DEPTH`）。 */
export const MAX_SERVER_TREE_DEPTH = 10;

/** 固定六类上线前门禁；顺序与服务端 `REQUIRED_PRE_RELEASE_GATES` 逐项一致。 */
export const GATE_ORDER = [
  'build',
  'check',
  'migration-check',
  'docs-check',
  'harness-check',
  'full-regression',
] as const;

export const GATE_LABELS: Record<(typeof GATE_ORDER)[number], string> = {
  build: '构建',
  check: '类型检查',
  'migration-check': '迁移安全',
  'docs-check': '文档检查',
  'harness-check': 'Harness 检查',
  'full-regression': '全量回归',
};

/* ==========================================================================
   可用性：四态而不是二态
   ========================================================================== */

/**
 * 一份投影的真实状态。
 *
 * - `ready`：服务端确认的快照，数字可以展示；
 * - `loading`：请求在途，还没有结论（既不能显示数字，也不是「读不到」）；
 * - `unknown_503`：服务端明确表示本机未装配这条能力 —— 街区必须**整体熄灯**，
 *   写操作全部禁用，并如实写「本机未装配该能力」；
 * - `failed`：读取失败（4xx / 5xx / 网络），同样熄灯，但原因不同，不能混为一谈。
 */
export type Availability = 'ready' | 'loading' | 'unknown_503' | 'failed';

export interface SourceState<T> {
  data: T | null;
  loading: boolean;
  failed: boolean;
  error: string;
  /** 最近一次失败的 HTTP 状态；只有服务端确实回过状态码时才有值。 */
  status?: number;
}

/** 空来源：`data` 为 null 且未失败 —— 与「读到了空列表」严格区分。 */
export function emptySource<T>(): SourceState<T> {
  return { data: null, loading: false, failed: false, error: '' };
}

/** 从 `ApiError.status` / 任意异常推出可用性，绝不把未知说成健康。 */
export function availabilityOfError(error: unknown): { availability: Availability; status?: number } {
  const status =
    error && typeof error === 'object' && 'status' in error
      ? Number((error as { status: unknown }).status)
      : undefined;
  if (status === 503) return { availability: 'unknown_503', status };
  return { availability: 'failed', status: Number.isFinite(status) ? status : undefined };
}

/** 把一份来源状态折算成可用性。 */
export function availabilityOf<T>(source: SourceState<T>): Availability {
  if (source.loading) return 'loading';
  if (source.failed) return source.status === 503 ? 'unknown_503' : 'failed';
  if (source.data === null) return 'loading';
  return 'ready';
}

/** 熄灯态统一的说明文字：只有 503 才写「本机未装配」。 */
export function availabilityMessage(availability: Availability, detail: string): string {
  if (availability === 'unknown_503') return detail || '本机未装配该能力（服务端 503）。';
  if (availability === 'failed') return detail || '读取失败，已作废旧快照。';
  if (availability === 'loading') return '读取中…';
  return '';
}

/* ==========================================================================
   状态色与标签
   ========================================================================== */

/** 与 `tokens.css` 的语义状态色一一对应；抽屉与街区据此上色。 */
export type Tone = 'neutral' | 'ready' | 'running' | 'attention' | 'danger' | 'muted';

/**
 * 任务状态文案的唯一真相源在 `../labels.ts`。
 *
 * 这里只做**转出**（re-export），不再是第二份定义：工厂办公室铭牌、拟人抽屉与
 * 拓扑节点都从这里取，文案改一处全站生效。`export { … as … }` 不引入本地绑定，
 * 因此与同文件里其它导出不会有命名冲突。
 */
export { taskStatusLabels as TASK_STATUS_LABELS } from '../labels.ts';

export const TASK_STATUS_TONES: Record<TaskStatus, Tone> = {
  queued: 'neutral',
  running: 'running',
  review: 'attention',
  delivered: 'ready',
  rejected: 'danger',
  failed: 'danger',
};

export const STEP_STATUS_LABELS: Record<StepStatus, string> = {
  queued: '等待',
  running: '执行中',
  done: '完成',
  failed: '失败',
  superseded: '已改派',
};

export const STEP_STATUS_TONES: Record<StepStatus, Tone> = {
  queued: 'muted',
  running: 'running',
  done: 'ready',
  failed: 'danger',
  superseded: 'muted',
};

/**
 * 步骤键 → 中文名。
 *
 * 这是**展示名**，不是事实：服务端只给 `key`，键是公开契约的一部分。未知键原样显示，
 * 绝不因为查不到就隐藏那一步。
 */
export const STEP_LABELS: Record<string, string> = {
  select: '选段依据',
  cut: '本地剪辑',
  verify: '独立技术验收',
  parse: '解析输入',
  summarize: '生成汇总',
  decompose: '拆解编排计划',
  delegate: '委派子任务',
  prepare: '准备模型输入',
  execute: '受控模型执行',
};

export function stepLabel(key: string): string {
  return STEP_LABELS[key] ?? key;
}

/* ==========================================================================
   办公室 / 大组 / 小组 / 工位桌
   ========================================================================== */

/** 小人动作。只由真实事实驱动，禁止随机游走（§4.4 的动作映射表）。 */
export type FigureMood = 'idle' | 'type' | 'review' | 'celebrate' | 'blocked' | 'stuck' | 'queue' | 'carry';

export interface StepModel {
  id: string;
  key: string;
  label: string;
  status: StepStatus;
  tone: Tone;
  attempt: number;
  hasOutput: boolean;
  /** 该步骤是否产出了可追溯的产物（`output.artifactId`）。 */
  artifactId: string | null;
  error: string | null;
}

export interface DeskModel {
  kind: 'desk';
  id: string;
  taskId: string;
  title: string;
  version: number;
  status: TaskStatus;
  steps: StepModel[];
  /** 当前版本里 `done` 的步骤数（分母不含 `superseded`）。 */
  doneSteps: number;
  /** 当前版本的有效步骤数（不含 `superseded`）。 */
  totalSteps: number;
  /** 被改派、不计入分母的旧步骤数。 */
  supersededSteps: number;
  currentStepKey: string | null;
  currentStepLabel: string | null;
  currentStepStatus: StepStatus | null;
  /** 桌面正上方的产物积木数量（按 `output.artifactId` 计）。 */
  artifactBlocks: number;
  awaitingApproval: boolean;
  /** 当前版本第一条失败步骤的脱敏错误摘要；没有失败时为 null。 */
  error: string | null;
  delivery: { sha256: string; previewUrl: string } | null;
  updatedAt: string;
}

export interface StatusBubbleModel {
  kind: 'running' | 'review' | 'ready' | 'blocked' | 'unknown' | 'queued' | 'carry';
  label: string;
  tone: Tone;
  /** §4.4：只有「状态未知」是不发光的气泡。 */
  glowing: boolean;
}

export interface AgentModel {
  kind: 'agent' | 'member';
  id: string;
  taskId: string;
  name: string;
  workflow: string;
  version: number;
  status: TaskStatus;
  /** 0 = Leader，1 = 大组，2 = 小组。 */
  tier: number;
  /** 同一父节点下的拓扑波次（0 为第一波，并排坐）。 */
  layer: number;
  isLeader: boolean;
  delegationKey: string | null;
  mood: FigureMood;
  bubble: StatusBubbleModel | null;
  desk: DeskModel;
  /** 更深的委派（小组）。 */
  children: SquadModel[];
  /** 超出展示层的成员数（显式标注，不静默丢弃）。 */
  hiddenChildren: number;
}

export interface SquadModel {
  kind: 'squad';
  id: string;
  tier: number;
  layer: number;
  title: string;
  /** 同波并排的成员。 */
  agents: AgentModel[];
}

/** 线束：真实依赖关系的视觉表达（§2.2 #6）。 */
export interface LinkModel {
  kind: 'link';
  id: string;
  from: string;
  to: string;
  relation: 'leader' | 'needs' | 'delegation';
  state: 'idle' | 'active' | 'blocked' | 'truncated';
  label: string;
}

export interface OfficeTotals {
  /** 服务端报告的任务树规模（`TaskTreeView.totalTasks`）。 */
  tasks: number;
  /** 服务端报告的树深度。 */
  maxDepth: number;
  /** 本次投影实际建模的成员数（含 Leader）。 */
  renderedTasks: number;
  /** 因展示层上限而未展开的成员数。 */
  hiddenTasks: number;
}

export interface OfficeModel {
  kind: 'office';
  id: string;
  taskId: string;
  title: string;
  workflow: string;
  status: TaskStatus;
  tone: Tone;
  version: number;
  updatedAt: string;
  /** 团队项目办公室：根任务确实由 `agent.lead-orchestrate.v1` 执行。 */
  isTeam: boolean;
  leader: AgentModel | null;
  /** 第一层委派的波次（大组按 needs 拓扑分层）。 */
  squads: SquadModel[];
  /** 全部成员（Leader + 大组 + 小组）。 */
  members: AgentModel[];
  links: LinkModel[];
  totals: OfficeTotals;
  /** 树接口的失败原因；为 null 表示树已读到或根本没有请求。 */
  treeMessage: string | null;
  /** 服务端在深度上限处截断（`MAX_SERVER_TREE_DEPTH`）——显式标注。 */
  treeTruncated: boolean;
  /** 跨办公室共享的待审批事实（来自 `/inbox`，按任务 ID 匹配）。 */
  awaitingApproval: boolean;
}

export interface OfficeBoard {
  offices: OfficeModel[];
  /** 因渲染预算折叠的办公室数（`MAX_RENDERED_OFFICES` 之外）。 */
  hidden: number;
  /** 平台任务总数（`Workbench.tasks.length`）。 */
  totalTasks: number;
  teamCount: number;
  availability: Availability;
  message: string;
}

/** 点击画布 / 卡片对象时写进 store 的目标（Phase 3/4 复用同一份）。 */
export type PersonaEntityKind = 'office' | 'agent' | 'desk' | 'district';

export interface PersonaTarget {
  kind: PersonaEntityKind;
  id: string;
  taskId?: string;
  districtId?: DistrictId;
}

/* --------------------------------------------------------------------------
   纯函数：步骤 / 桌面 / 心情 / 气泡
   -------------------------------------------------------------------------- */

function stepsOfVersion(steps: readonly TaskStep[], version: number): TaskStep[] {
  return steps.filter(step => step.version === version);
}

function artifactIdOf(step: TaskStep): string | null {
  const value = step.output?.artifactId;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** 把一条步骤投影成模型。`label` 用展示名，未知键原样保留。 */
export function projectStep(step: TaskStep): StepModel {
  return {
    id: step.id,
    key: step.key,
    label: stepLabel(step.key),
    status: step.status,
    tone: STEP_STATUS_TONES[step.status],
    attempt: step.attempt,
    hasOutput: step.output !== null && Object.keys(step.output).length > 0,
    artifactId: artifactIdOf(step),
    error: step.error,
  };
}

/**
 * 把「一个任务的当前版本」投影成一张办公桌。
 *
 * 桌面只由当前版本的步骤决定：`superseded` 的旧步骤画成旧稿纸，**不参与进度分母**
 * （§2.3）。空就是空，不摆占位方块。
 */
export function projectDesk(input: {
  taskId: string;
  title: string;
  version: number;
  status: TaskStatus;
  steps: readonly TaskStep[];
  awaitingApproval: boolean;
  delivery: { sha256: string; previewUrl: string } | null;
  updatedAt: string;
}): DeskModel {
  const current = stepsOfVersion(input.steps, input.version);
  const active = current.filter(step => step.status !== 'superseded');
  const superseded = current.filter(step => step.status === 'superseded');
  const models = current.map(projectStep);
  const doneSteps = active.filter(step => step.status === 'done').length;
  const running = active.find(step => step.status === 'running');
  const queued = active.find(step => step.status === 'queued');
  const failed = active.find(step => step.status === 'failed');
  const focus = running ?? failed ?? queued ?? null;
  return {
    kind: 'desk',
    id: `desk:${input.taskId}:v${input.version}`,
    taskId: input.taskId,
    title: input.title,
    version: input.version,
    status: input.status,
    steps: models,
    doneSteps,
    totalSteps: active.length,
    supersededSteps: superseded.length,
    currentStepKey: focus?.key ?? null,
    currentStepLabel: focus ? stepLabel(focus.key) : null,
    currentStepStatus: focus?.status ?? null,
    artifactBlocks: active.filter(step => artifactIdOf(step) !== null).length,
    awaitingApproval: input.awaitingApproval,
    error: failed?.error ?? null,
    delivery: input.delivery,
    updatedAt: input.updatedAt,
  };
}

/**
 * 小人动作：唯一口径见设计稿 §4.4 的动作映射表。
 *
 * `upstreamFailed` 是真实依赖事实（同办公室内某条上游任务 `failed`），不是猜测。
 */
export function projectMood(input: {
  status: TaskStatus;
  desk: DeskModel;
  awaitingApproval: boolean;
  upstreamFailed: boolean;
  districtUnknown?: boolean;
}): FigureMood {
  if (input.districtUnknown) return 'stuck';
  if (input.upstreamFailed) return 'blocked';
  if (input.status === 'failed') return 'blocked';
  if (input.awaitingApproval || input.status === 'review') return 'review';
  if (input.desk.totalSteps > 0 && input.desk.doneSteps === input.desk.totalSteps) {
    return input.status === 'delivered' ? 'celebrate' : 'carry';
  }
  if (input.desk.currentStepStatus === 'running') return 'type';
  if (input.desk.currentStepStatus === 'queued') return 'queue';
  return 'idle';
}

/** 头顶气泡：四主三辅，只有「状态未知」不发光。 */
export function projectBubble(input: {
  mood: FigureMood;
  status: TaskStatus;
  desk: DeskModel;
  unknown?: boolean;
}): StatusBubbleModel | null {
  if (input.unknown) return { kind: 'unknown', label: '状态未知', tone: 'muted', glowing: false };
  switch (input.mood) {
    case 'type':
      return { kind: 'running', label: '执行中', tone: 'running', glowing: true };
    case 'review':
      return { kind: 'review', label: '待验收', tone: 'attention', glowing: true };
    case 'celebrate':
      return { kind: 'ready', label: '门禁通过', tone: 'ready', glowing: true };
    case 'blocked':
      return { kind: 'blocked', label: '阻塞', tone: 'danger', glowing: true };
    case 'queue':
      return { kind: 'queued', label: '排队中', tone: 'muted', glowing: true };
    case 'carry':
      return { kind: 'carry', label: '搬运产物', tone: 'ready', glowing: true };
    case 'idle':
    default:
      return null;
  }
}

/* --------------------------------------------------------------------------
   纯函数：委派树 → 办公室
   -------------------------------------------------------------------------- */

/**
 * 计算同一父节点下兄弟任务的拓扑波次。
 *
 * 只用真实依赖：节点 `dependencies` 里指向**同组兄弟**的那些边参与分层；同波成员并排，
 * 有上下游的后移一层。这是 UI 侧的稳定重排，绝不改变调度语义（调度由 `lead.ts` 决定）。
 * 依赖成环或指向组外时按第一波处理，不会因此丢节点。
 */
function layersOfSiblings(nodes: readonly TaskTreeNode[]): Map<string, number> {
  const ids = new Set(nodes.map(node => node.task.id));
  const layers = new Map<string, number>();
  const visiting = new Set<string>();

  const layerOf = (id: string): number => {
    const known = layers.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0; // 环：保守地放回第一波，绝不丢节点。
    visiting.add(id);
    const node = nodes.find(item => item.task.id === id);
    let layer = 0;
    for (const dependency of node?.dependencies ?? []) {
      if (!ids.has(dependency.taskId) || dependency.taskId === id) continue;
      layer = Math.max(layer, layerOf(dependency.taskId) + 1);
    }
    visiting.delete(id);
    layers.set(id, layer);
    return layer;
  };

  for (const node of nodes) layerOf(node.task.id);
  return layers;
}

function statusSetOf(nodes: readonly TaskTreeNode[], seen = new Map<string, TaskStatus>()): Map<string, TaskStatus> {
  for (const node of nodes) {
    seen.set(node.task.id, node.task.status);
    statusSetOf(node.children, seen);
  }
  return seen;
}

export interface OfficeBuildInput {
  task: TaskSummary;
  /** 团队办公室需要任务树；单任务办公室可以只给 `detail`。 */
  tree: TaskTreeView | null;
  detail: TaskDetail | null;
  /** 树读取失败的原因（例如 404 / 503）；只用于如实呈现。 */
  treeMessage?: string;
  /** `/inbox` 里处于 pending 的任务 ID 集合（跨块共享的真实事实）。 */
  awaitingApproval: ReadonlySet<string>;
  /** 选区所在街区的可用性：503 会让所属小人 `stuck`。 */
  districtUnknown?: boolean;
}

/**
 * 把一个任务投影成一间办公室。
 *
 * - 团队办公室（`agent.lead-orchestrate.v1`）：Leader 金冠 + 按 `needs` 分波的大组 +
 *   第二层小组 + 真实依赖线束；
 * - 普通任务：一排执行工位（**没有金冠**——不许为了好看给每个房间都扣一顶皇冠），
 *   桌面进度来自任务详情。
 */
export function buildOffice(input: OfficeBuildInput): OfficeModel {
  const { task, tree, detail, awaitingApproval } = input;
  const isTeam = task.workflow === LEAD_WORKFLOW_ID;
  const rootNode = tree?.root ?? null;
  const rootSteps = rootNode?.steps ?? detail?.steps ?? [];
  const rootDelivery = rootNode?.delivery ?? detail?.delivery ?? null;
  const statuses = rootNode ? statusSetOf(rootNode.children) : new Map<string, TaskStatus>();
  const links: LinkModel[] = [];
  let rendered = 0;
  let hidden = 0;

  const deskOf = (node: TaskTreeNode) =>
    projectDesk({
      taskId: node.task.id,
      title: node.task.title,
      version: node.task.version,
      status: node.task.status,
      steps: node.steps,
      awaitingApproval: awaitingApproval.has(node.task.id),
      delivery: node.delivery,
      updatedAt: node.task.updatedAt,
    });

  const upstreamFailed = (node: TaskTreeNode): boolean =>
    node.dependencies.some(dependency => statuses.get(dependency.taskId) === 'failed');

  const agentOf = (node: TaskTreeNode, tier: number, layer: number, isLeader: boolean): AgentModel => {
    rendered += 1;
    const desk = deskOf(node);
    const mood = projectMood({
      status: node.task.status,
      desk,
      awaitingApproval: desk.awaitingApproval,
      upstreamFailed: upstreamFailed(node),
      districtUnknown: input.districtUnknown,
    });
    const nextTier = tier + 1;
    if (nextTier > MAX_DISPLAYED_TIER) {
      hidden += countDescendants(node);
    }
    return {
      kind: tier === 0 ? 'agent' : 'member',
      id: `agent:${node.task.id}`,
      taskId: node.task.id,
      name: node.task.title,
      workflow: node.task.workflow,
      version: node.task.version,
      status: node.task.status,
      tier,
      layer,
      isLeader,
      delegationKey: node.delegation?.key ?? null,
      mood,
      bubble: projectBubble({ mood, status: node.task.status, desk }),
      desk,
      children: nextTier > MAX_DISPLAYED_TIER ? [] : buildSquads(node.children, nextTier),
      hiddenChildren: nextTier > MAX_DISPLAYED_TIER ? countDescendants(node) : 0,
    };
  };

  const countDescendants = (node: TaskTreeNode): number =>
    node.children.reduce((sum, child) => sum + 1 + countDescendants(child), 0);

  /**
   * 兄弟节点 → 波次（大组 / 小组）。
   *
   * `layer` 由 `needs` 拓扑决定；同一波并排。线束在这里一并产出：需要依赖的成员
   * 与上游之间拉一条真实线束，状态由上游状态推出（running → active，failed → blocked）。
   */
  function buildSquads(nodes: readonly TaskTreeNode[], tier: number): SquadModel[] {
    if (nodes.length === 0) return [];
    const layers = layersOfSiblings(nodes);
    const byLayer = new Map<number, AgentModel[]>();
    const ordered = [...nodes].sort((left, right) => {
      const delta = (layers.get(left.task.id) ?? 0) - (layers.get(right.task.id) ?? 0);
      if (delta !== 0) return delta;
      // 同波按委派键稳定排序，避免每次刷新换座位。
      return (left.delegation?.key ?? left.task.id).localeCompare(right.delegation?.key ?? right.task.id);
    });
    for (const node of ordered) {
      const layer = layers.get(node.task.id) ?? 0;
      const agent = agentOf(node, tier, layer, false);
      const bucket = byLayer.get(layer);
      if (bucket) bucket.push(agent);
      else byLayer.set(layer, [agent]);
      for (const dependency of node.dependencies) {
        const upstreamStatus = statuses.get(dependency.taskId);
        if (upstreamStatus === undefined) continue; // 组外依赖：不画进这间办公室。
        links.push({
          kind: 'link',
          id: `link:needs:${dependency.taskId}->${node.task.id}`,
          from: `agent:${dependency.taskId}`,
          to: `agent:${node.task.id}`,
          relation: 'needs',
          state: upstreamStatus === 'failed' ? 'blocked' : upstreamStatus === 'running' ? 'active' : 'idle',
          label: `needs · ${upstreamStatus === 'failed' ? '上游失败' : upstreamStatus === 'running' ? '上游执行中' : '上游已完成'}`,
        });
      }
    }
    return [...byLayer.entries()]
      .sort((left, right) => left[0] - right[0])
      .map(([layer, agents]) => ({
        kind: 'squad' as const,
        id: `squad:t${tier}:l${layer}:${agents.map(agent => agent.taskId).join(',')}`,
        tier,
        layer,
        title: tier === 1 ? `大组 · 第 ${layer + 1} 波` : `小组 · 第 ${layer + 1} 波`,
        agents,
      }));
  }

  const members: AgentModel[] = [];
  let leader: AgentModel | null = null;
  let squads: SquadModel[] = [];

  if (isTeam && rootNode) {
    leader = agentOf(rootNode, 0, 0, true);
    // Leader → 大组组长的委派线束。
    for (const child of rootNode.children) {
      links.push({
        kind: 'link',
        id: `link:delegation:${rootNode.task.id}->${child.task.id}`,
        from: `agent:${rootNode.task.id}`,
        to: `agent:${child.task.id}`,
        relation: 'delegation',
        state: child.task.status === 'failed' ? 'blocked' : child.task.status === 'running' ? 'active' : 'idle',
        label: `委派 · ${child.delegation?.key ?? child.task.id.slice(0, 8)}`,
      });
    }
    squads = buildSquads(rootNode.children, 1);
    members.push(leader, ...squads.flatMap(squad => squad.agents));
    for (const squad of squads) for (const agent of squad.agents) members.push(...agent.children.flatMap(child => child.agents));
  } else if (isTeam && !rootNode) {
    // 树没读到：Leader 仍然可以由图上的工作流事实确认，但成员数未知。
    leader = {
      kind: 'agent',
      id: `agent:${task.id}`,
      taskId: task.id,
      name: task.title,
      workflow: task.workflow,
      version: task.version,
      status: task.status,
      tier: 0,
      layer: 0,
      isLeader: true,
      delegationKey: null,
      mood: 'idle',
      bubble: null,
      desk: projectDesk({
        taskId: task.id,
        title: task.title,
        version: task.version,
        status: task.status,
        steps: rootSteps,
        awaitingApproval: awaitingApproval.has(task.id),
        delivery: rootDelivery,
        updatedAt: task.updatedAt,
      }),
      children: [],
      hiddenChildren: 0,
    };
    members.push(leader);
  } else {
    // 普通工作流：一排执行工位，没有金冠。
    const node: TaskTreeNode = rootNode ?? {
      task,
      delivery: detail?.delivery ?? null,
      steps: detail?.steps ?? [],
      dependencies: [],
      delegation: null,
      children: [],
    };
    const agent = agentOf(node, 1, 0, false);
    agent.kind = 'member';
    squads = [{ kind: 'squad', id: `squad:single:${task.id}`, tier: 1, layer: 0, title: '执行工位', agents: [agent] }];
    members.push(agent);
  }

  const maxDepth = tree?.maxDepth ?? 0;
  const treeTruncated = maxDepth >= MAX_SERVER_TREE_DEPTH - 1 || hidden > 0;
  if (treeTruncated) {
    links.push({
      kind: 'link',
      id: `link:truncated:${task.id}`,
      from: leader ? leader.id : members[0]?.id ?? `agent:${task.id}`,
      to: leader ? leader.id : members[0]?.id ?? `agent:${task.id}`,
      relation: 'delegation',
      state: 'truncated',
      label: hidden > 0 ? `更深层未展开 · ${hidden} 个成员` : `达到服务端深度上限 ${MAX_SERVER_TREE_DEPTH}`,
    });
  }

  return {
    kind: 'office',
    id: `office:${task.id}`,
    taskId: task.id,
    title: task.title,
    workflow: task.workflow,
    status: task.status,
    tone: TASK_STATUS_TONES[task.status],
    version: task.version,
    updatedAt: task.updatedAt,
    isTeam,
    leader,
    squads,
    members,
    links,
    totals: {
      tasks: tree?.totalTasks ?? 1,
      maxDepth,
      renderedTasks: rendered,
      hiddenTasks: hidden,
    },
    treeMessage: input.treeMessage ?? null,
    treeTruncated,
    awaitingApproval: awaitingApproval.has(task.id),
  };
}

/* ==========================================================================
   公共基础设施街区（六个）
   ========================================================================== */

/**
 * 街区状态：在 `Availability` 之上多一个 `folded`。
 *
 * `folded` 表示「面板还没展开、按设计也没发过请求」。它与 `loading` 的区别是：
 * 折叠态**永远不会**自己变成 ready——必须有人先展开面板。这条区分是 e2e
 * 「折叠态零请求」红线在模型层的对应物。
 */
export type DistrictState = Availability | 'folded';

export type DistrictId = 'dispatch' | 'pg' | 'workshop' | 'preview' | 'gates';

export interface DistrictMetric {
  key: string;
  label: string;
  /** 展示值；`null` 表示该读数不可得（渲染成「不可得」，不是 0）。 */
  value: string | null;
  /** 口径说明（例如「api 进程池」「只报本进程」）。 */
  note?: string;
  tone?: Tone;
}

/** Worker 工位阵列里的一个槽位；一个 Worker 按 `maxConcurrency` 展开成多个格子。 */
export interface WorkerSlot {
  id: string;
  workerId: string;
  host: string;
  pid: number;
  status: WorkerStatus;
  alive: boolean;
  /** 该 Worker 内的槽位序号（0 基）。 */
  slot: number;
  /** 该槽位是否被认为在途；只有 `slot < inflight` 才算占用。 */
  occupied: boolean;
  tone: Tone;
}

export interface PluginCabinet {
  pluginId: string;
  workflow: string;
  title: string;
  kind: string;
  version: string;
  entrySha256: string;
  sealed: boolean;
  reason: string | null;
}

export interface OptimizerLane {
  track: OptimizerTrackId;
  remainingQuota: number | null;
  totalEvaluations: number;
  promotions: number;
  consecutiveRejections: number;
  stopped: boolean;
  selected: boolean;
  eligible: boolean;
  digest: string;
  hasRecord: boolean;
}

export type GateLampState = 'passed' | 'failed' | 'skipped' | 'missing';

export interface GateLamp {
  gate: (typeof GATE_ORDER)[number];
  label: string;
  state: GateLampState;
}

export interface IntegrationBoard {
  batchKey: string;
  status: IntegrationBatchStatus;
  attempt: number;
  candidateSha: string | null;
  gates: GateLamp[];
  releaseSha: string | null;
}

export interface PreviewBooth {
  trackKey: string;
  title: string;
  trackStatus: DevTrackStatus;
  headSha: string | null;
  reviewReadyToMerge: boolean;
  reviewP0Count: number;
  previewStatus: TrackPreviewStatus | null;
  /** 只在服务端给出合法正整数端口时才有值；绝不照搬自由字符串 `baseUrl`。 */
  port: number | null;
  url: string | null;
  healthOk: boolean | null;
  schema: string | null;
}

export interface ReleaseChannel {
  id: 'main' | 'uig';
  title: string;
  /** 主发行 SHA；`null` 表示当前服务使用默认构建、没有活动发行。 */
  sha: string | null;
  previousSha: string | null;
  sourceSha: string | null;
  activatedAt: string | null;
  /** `unavailable` 表示服务端未注入这条通道（`release.uig` 为 null），不是「没有发版」。 */
  availability: 'ready' | 'unavailable';
}

export interface DistrictModel {
  kind: 'district';
  id: DistrictId;
  name: string;
  role: string;
  state: DistrictState;
  tone: Tone;
  message: string;
  metrics: DistrictMetric[];
  /** 仅 Worker 机房：槽位点阵；行数 = ceil(槽位总数 / 每行)，不写死 32。 */
  slots: WorkerSlot[];
  plugins: PluginCabinet[];
  lanes: OptimizerLane[];
  booths: PreviewBooth[];
  batches: IntegrationBoard[];
  channels: ReleaseChannel[];
}

export interface DistrictBundle {
  dispatch: DistrictModel;
  pg: DistrictModel;
  workshop: DistrictModel;
  preview: DistrictModel;
  gates: DistrictModel;
  list: DistrictModel[];
}

/** 一个 Worker 的槽位，按 `maxConcurrency` 展开（缺省按 0 处理而不是猜 1）。 */
export function workerSlots(workers: readonly WorkerHeartbeatView[]): WorkerSlot[] {
  const slots: WorkerSlot[] = [];
  for (const worker of workers) {
    const capacity = Number.isSafeInteger(worker.maxConcurrency) && worker.maxConcurrency > 0 ? worker.maxConcurrency : 0;
    const inflight = Number.isFinite(worker.inflight) ? worker.inflight : 0;
    for (let index = 0; index < capacity; index += 1) {
      const occupied = index < inflight;
      const tone: Tone = !worker.alive
        ? 'muted'
        : worker.status === 'draining'
          ? 'attention'
          : worker.status === 'stopped'
            ? 'muted'
            : occupied
              ? 'running'
              : 'ready';
      slots.push({
        id: `slot:${worker.workerId}:${index}`,
        workerId: worker.workerId,
        host: worker.host,
        pid: worker.pid,
        status: worker.status,
        alive: worker.alive,
        slot: index,
        occupied,
        tone,
      });
    }
  }
  return slots;
}

/** 单项门禁的四态：`skipped` 优先于 `passed`（口径是 0 fail, 0 skip）。 */
export function gateStateOf(batch: IntegrationBatchView, gate: string): GateLampState {
  const item: IntegrationRegressionView | undefined = batch.regressions.find(entry => entry.name === gate);
  if (item === undefined) return 'missing';
  if (item.skipped > 0) return 'skipped';
  if (!item.passed || item.exitCode !== 0 || item.failures > 0) return 'failed';
  return 'passed';
}

function gatesOf(batch: IntegrationBatchView): GateLamp[] {
  return GATE_ORDER.map(gate => ({ gate, label: GATE_LABELS[gate], state: gateStateOf(batch, gate) }));
}

/**
 * 预览链接只由服务端返回的合法端口拼出来。
 *
 * `baseUrl` 是自由字符串字段，一旦写成别的形态（`0.0.0.0`、带路径、`javascript:`），
 * 直接渲染就会变成一个坏链接。这里把可点击地址收紧成唯一一种形态。
 */
export function safePreviewUrl(port: number | null): string | null {
  if (port === null || !Number.isSafeInteger(port) || port < 1024 || port > 65535) return null;
  return `http://127.0.0.1:${port}/`;
}

function boothsOf(tracks: readonly DevTrackView[]): PreviewBooth[] {
  return tracks.map(track => {
    const port = typeof track.preview?.port === 'number' ? track.preview.port : null;
    return {
      trackKey: track.trackKey,
      title: track.title,
      trackStatus: track.status,
      headSha: track.headSha,
      reviewReadyToMerge: track.review.readyToMerge,
      reviewP0Count: track.review.p0Count,
      previewStatus: track.preview?.status ?? null,
      port,
      url: track.preview?.status === 'running' ? safePreviewUrl(port) : null,
      healthOk: track.preview?.health?.ok ?? null,
      schema: track.preview?.schema ?? null,
    };
  });
}

function batchesOf(view: IntegrationBatchListView | null): IntegrationBoard[] {
  if (!view) return [];
  return view.batches.map(batch => ({
    batchKey: batch.batchKey,
    status: batch.status,
    attempt: batch.attempt,
    candidateSha: batch.candidateSha,
    gates: gatesOf(batch),
    releaseSha: batch.releaseSha,
  }));
}

function releaseChannelsOf(release: ReleaseInfo | null): ReleaseChannel[] {
  const main: ReleaseChannel = {
    id: 'main',
    title: '主发行通道',
    sha: release?.release ?? null,
    previousSha: null,
    sourceSha: null,
    activatedAt: null,
    availability: 'ready',
  };
  const uigInfo: UigReleaseInfo | null = release?.uig ?? null;
  const uig: ReleaseChannel = {
    id: 'uig',
    title: 'UIG 独立通道',
    sha: uigInfo?.bundleSha256 ?? null,
    previousSha: uigInfo?.previousBundleSha256 ?? null,
    sourceSha: uigInfo?.sourceSha ?? null,
    activatedAt: uigInfo?.activatedAt ?? null,
    // 服务端没注入指针时 `uig` 为 null：这是「本通道不可得」，不是「没发过版」。
    availability: uigInfo === null ? 'unavailable' : 'ready',
  };
  return [main, uig];
}

function poolMetrics(pool: DatabasePoolView | null | undefined): DistrictMetric[] {
  if (!pool) {
    return [
      { key: 'total', label: '占用连接', value: null, note: '未注入池探针', tone: 'muted' },
      { key: 'poolMax', label: '池上限', value: null, note: '不可得', tone: 'muted' },
      { key: 'pgMax', label: '实例上限', value: null, note: '不可得', tone: 'muted' },
    ];
  }
  const pressure = pool.poolMax > 0 ? pool.totalCount / pool.poolMax : 0;
  const tone: Tone = pool.waitingCount > 0 ? 'danger' : pressure > 0.8 ? 'attention' : 'ready';
  return [
    { key: 'total', label: '占用连接', value: String(pool.totalCount), note: `idle ${pool.idleCount}`, tone },
    { key: 'waiting', label: '排队请求', value: String(pool.waitingCount), note: pool.waitingCount > 0 ? '上限已成瓶颈' : '无排队', tone: pool.waitingCount > 0 ? 'danger' : 'ready' },
    { key: 'poolMax', label: '池上限', value: String(pool.poolMax), note: 'api 进程池', tone: 'neutral' },
    {
      key: 'pgMax',
      label: '实例上限',
      value: pool.pgMaxConnections === null ? null : String(pool.pgMaxConnections),
      note: pool.pgMaxConnections === null ? '无权读取 / 查询失败' : 'SHOW max_connections',
      tone: 'neutral',
    },
  ];
}

export interface DistrictBuildInput {
  workflows: SourceState<WorkflowInfo[]>;
  observability: SourceState<Observability>;
  workers: SourceState<WorkerListView>;
  plugins: SourceState<DomainPluginCatalogView>;
  optimizer: SourceState<OptimizerTracksView>;
  devTracks: SourceState<DevTrackListViewSource>;
  integrations: SourceState<IntegrationBatchListView>;
  release: SourceState<ReleaseInfo>;
  /** 三个运行面板的展开状态：折叠时不点亮、也不请求。 */
  expanded: { runtime: boolean; devTracks: boolean };
}

/** 只取街区真正要用的字段，避免把整份 `DevTrackListView` 绑进模型。 */
export interface DevTrackListViewSource {
  tracks: DevTrackView[];
  stableReleaseSha: string | null;
}

function districtStateOf<T>(source: SourceState<T>, enabled: boolean): DistrictState {
  if (!enabled) return 'folded';
  if (source.loading) return 'loading';
  if (source.failed) return source.status === 503 ? 'unknown_503' : 'failed';
  if (source.data === null) return 'loading';
  return 'ready';
}

function districtToneOf(state: DistrictState): Tone {
  switch (state) {
    case 'ready':
      return 'ready';
    case 'loading':
    case 'folded':
      return 'muted';
    case 'unknown_503':
      return 'attention';
    case 'failed':
      return 'danger';
  }
}

function districtMessage(state: DistrictState, detail: string): string {
  switch (state) {
    case 'folded':
      return '未展开 · 按设计未读取';
    case 'loading':
      return '读取中…';
    case 'unknown_503':
      return detail || '本机未装配该能力（服务端 503），街区已熄灯。';
    case 'failed':
      return detail || '读取失败，街区已熄灯。';
    case 'ready':
      return '';
  }
}

/**
 * 六个公共街区（其中「Worker 机房 & 插件工坊」合成一个空间，四轨优化器是它的调度牌）。
 *
 * 点亮条件与右侧面板的 `expanded` 严格一致：折叠态给出 `folded`，UI 显示暗色围挡 +
 * 「未读取」牌，**不发请求**。这条规则不是美术取舍，是 e2e 的请求计数断言。
 */
export function buildDistricts(input: DistrictBuildInput): DistrictBundle {
  const byStatus = input.observability.data?.tasks.byStatus ?? null;
  const dispatchState: DistrictState = input.observability.loading
    ? 'loading'
    : input.observability.failed
      ? 'failed'
      : input.observability.data !== null && input.workflows.data !== null
        ? 'ready'
        : 'loading';
  const dispatch: DistrictModel = {
    kind: 'district',
    id: 'dispatch',
    name: '分诊前台',
    role: '工作流目录与队列翻牌叫号屏',
    state: dispatchState,
    tone: districtToneOf(dispatchState),
    message: districtMessage(dispatchState, input.observability.error || input.workflows.error),
    metrics: [
      {
        key: 'workflows',
        label: '可用工作流',
        value: input.workflows.data === null ? null : String(input.workflows.data.length),
        note: 'listWorkflows',
        tone: 'neutral',
      },
      {
        key: 'queued',
        label: '排队',
        value: byStatus ? String(byStatus.queued) : null,
        note: 'tasks.byStatus',
        tone: byStatus && byStatus.queued > 0 ? 'attention' : 'neutral',
      },
      {
        key: 'running',
        label: '执行中',
        value: byStatus ? String(byStatus.running) : null,
        note: 'tasks.byStatus',
        tone: 'running',
      },
      {
        key: 'review',
        label: '待验收',
        value: byStatus ? String(byStatus.review) : null,
        note: 'tasks.byStatus',
        tone: byStatus && byStatus.review > 0 ? 'attention' : 'neutral',
      },
      {
        key: 'total',
        label: '任务总数',
        value: input.observability.data ? String(input.observability.data.tasks.total) : null,
        note: 'observability',
        tone: 'neutral',
      },
    ],
    slots: [],
    plugins: [],
    lanes: [],
    booths: [],
    batches: [],
    channels: [],
  };

  const pool = input.observability.data?.databasePool ?? null;
  const pgState: DistrictState = input.observability.loading
    ? 'loading'
    : input.observability.failed
      ? 'failed'
      : input.observability.data !== null
        ? 'ready'
        : 'loading';
  const pg: DistrictModel = {
    kind: 'district',
    id: 'pg',
    name: 'PG 调度中控',
    role: 'api 进程连接池水位柱（只报本进程，不汇总 worker / rsi / 预览）',
    state: pgState,
    tone: pool === null ? 'muted' : districtToneOf(pgState),
    message:
      pgState !== 'ready'
        ? districtMessage(pgState, input.observability.error)
        : pool === null
          ? '服务端未注入连接池探针：读数不可得，本街区不显示任何数字。'
          : '',
    metrics: poolMetrics(pool),
    slots: [],
    plugins: [],
    lanes: [],
    booths: [],
    batches: [],
    channels: [],
  };

  const runtimeEnabled = input.expanded.runtime;
  const workerState = districtStateOf(input.workers, runtimeEnabled);
  const pluginState = districtStateOf(input.plugins, runtimeEnabled);
  const optimizerState = districtStateOf(input.optimizer, runtimeEnabled);
  const workshopState: DistrictState =
    !runtimeEnabled
      ? 'folded'
      : workerState === 'unknown_503' || pluginState === 'unknown_503' || optimizerState === 'unknown_503'
        ? 'unknown_503'
        : workerState === 'failed' || pluginState === 'failed' || optimizerState === 'failed'
          ? 'failed'
          : workerState === 'ready' && pluginState === 'ready' && optimizerState === 'ready'
            ? 'ready'
            : 'loading';
  const slots = input.workers.data ? workerSlots(input.workers.data.workers) : [];
  const lanes: OptimizerLane[] = (input.optimizer.data?.tracks ?? []).map(track => {
    const state = input.optimizer.data?.allocation.trackStates.find(item => item.track === track.track);
    return {
      track: track.track,
      remainingQuota: state ? state.remainingQuota : null,
      totalEvaluations: track.totalEvaluations,
      promotions: track.promotions,
      consecutiveRejections: track.consecutiveRejections,
      stopped: track.stopped,
      selected: state?.selected ?? false,
      eligible: state?.eligible ?? false,
      digest: input.optimizer.data?.allocation.digest ?? '',
      hasRecord: track.hasRecord,
    };
  });
  const cabinets: PluginCabinet[] = [
    ...(input.plugins.data?.plugins ?? []).map(plugin => ({
      pluginId: plugin.pluginId,
      workflow: plugin.workflow,
      title: plugin.title,
      kind: plugin.kind,
      version: plugin.version,
      entrySha256: plugin.entrySha256,
      sealed: false,
      reason: null,
    })),
    ...(input.plugins.data?.rejected ?? []).map(item => ({
      pluginId: item.pluginId ?? item.dir,
      workflow: '—',
      title: item.dir,
      kind: 'rejected',
      version: '—',
      entrySha256: '',
      sealed: true,
      reason: item.reason,
    })),
  ];
  const summary = input.workers.data?.summary ?? null;
  const workshop: DistrictModel = {
    kind: 'district',
    id: 'workshop',
    name: 'Worker 执行机房 & 插件工坊',
    role: '自适应槽位点阵、插件机柜与四轨调度牌',
    state: workshopState,
    tone: districtToneOf(workshopState),
    message: districtMessage(
      workshopState,
      input.workers.error || input.plugins.error || input.optimizer.error,
    ),
    metrics: [
      {
        key: 'workers',
        label: 'Worker',
        value: summary ? `${summary.alive} / ${summary.total} 存活` : null,
        note: 'listWorkers',
        tone: summary && summary.alive === 0 ? 'attention' : 'ready',
      },
      {
        key: 'capacity',
        label: '并发槽位',
        value: input.workers.data
          ? String(input.workers.data.workers.reduce((sum, worker) => sum + Math.max(0, worker.maxConcurrency), 0))
          : null,
        note: 'Σ maxConcurrency',
        tone: 'neutral',
      },
      {
        key: 'inflight',
        label: '在途',
        value: input.workers.data
          ? String(input.workers.data.workers.reduce((sum, worker) => sum + Math.max(0, worker.inflight), 0))
          : null,
        note: 'Σ inflight',
        tone: 'running',
      },
      {
        key: 'plugins',
        label: '插件',
        value: input.plugins.data ? String(input.plugins.data.plugins.length) : null,
        note: input.plugins.data ? `拒载 ${input.plugins.data.rejected.length}` : 'listDomainPlugins',
        tone: 'neutral',
      },
      {
        key: 'track',
        label: '本轮轨道',
        value: input.optimizer.data?.allocation.selectedTrack ?? null,
        note: input.optimizer.data?.allocation.reason ?? 'getOptimizerTracks',
        tone: 'neutral',
      },
    ],
    slots,
    plugins: cabinets,
    lanes,
    booths: [],
    batches: [],
    channels: [],
  };

  const devEnabled = input.expanded.devTracks;
  const tracksState = districtStateOf(input.devTracks, devEnabled);
  const integrationsState = districtStateOf(input.integrations, devEnabled);
  const previewState: DistrictState =
    !devEnabled
      ? 'folded'
      : tracksState === 'unknown_503'
        ? 'unknown_503'
        : tracksState === 'failed'
          ? 'failed'
          : tracksState === 'ready'
            ? 'ready'
            : 'loading';
  const booths = input.devTracks.data ? boothsOf(input.devTracks.data.tracks) : [];
  const preview: DistrictModel = {
    kind: 'district',
    id: 'preview',
    name: '隔离玻璃预览办公室',
    role: '动态回环端口门牌与预览健康探测',
    state: previewState,
    tone: districtToneOf(previewState),
    message: districtMessage(previewState, input.devTracks.error),
    metrics: [
      {
        key: 'tracks',
        label: '开发轨道',
        value: input.devTracks.data ? String(input.devTracks.data.tracks.length) : null,
        note: 'listDevTracks',
        tone: 'neutral',
      },
      {
        key: 'running',
        label: '预览运行中',
        value: input.devTracks.data
          ? String(input.devTracks.data.tracks.filter(track => track.preview?.status === 'running').length)
          : null,
        note: 'preview.status = running',
        tone: 'running',
      },
      {
        key: 'verified',
        label: '已验证',
        value: input.devTracks.data
          ? String(input.devTracks.data.tracks.filter(track => track.status === 'verified').length)
          : null,
        note: 'status = verified',
        tone: 'ready',
      },
      {
        key: 'stable',
        label: '线上稳定版',
        value: input.devTracks.data?.stableReleaseSha ?? null,
        note: 'AAP_RELEASE_SHA 投影',
        tone: 'neutral',
      },
    ],
    slots: [],
    plugins: [],
    lanes: [],
    booths,
    batches: [],
    channels: [],
  };

  const gateState: DistrictState =
    !devEnabled
      ? 'folded'
      : integrationsState === 'unknown_503'
        ? 'unknown_503'
        : integrationsState === 'failed'
          ? 'failed'
          : integrationsState === 'ready'
            ? 'ready'
            : 'loading';
  const batches = batchesOf(input.integrations.data);
  const channels = releaseChannelsOf(input.release.data);
  const releaseReady = input.release.data !== null;
  const gatesState: DistrictState =
    gateState !== 'ready'
      ? gateState
      : releaseReady
        ? 'ready'
        : input.release.loading
          ? 'loading'
          : 'failed';
  const pendingRelease = batches.filter(batch => batch.status === 'ready_for_release').length;
  const gates: DistrictModel = {
    kind: 'district',
    id: 'gates',
    name: '6 门禁安检科 & 双通道发布港',
    role: '六道激光门、主发行与 UIG 独立通道',
    state: gatesState,
    tone: districtToneOf(gatesState),
    message: districtMessage(gatesState, input.integrations.error || input.release.error),
    metrics: [
      {
        key: 'batches',
        label: '集成批次',
        value: input.integrations.data ? String(input.integrations.data.batches.length) : null,
        note: 'listIntegrationBatches',
        tone: 'neutral',
      },
      {
        key: 'ready',
        label: '待人工发版',
        value: input.integrations.data ? String(pendingRelease) : null,
        note: 'status = ready_for_release',
        tone: pendingRelease > 0 ? 'attention' : 'neutral',
      },
      {
        key: 'main',
        label: '主发行',
        value: input.release.data ? input.release.data.release : null,
        note: input.release.data ? 'GET /version' : '不可得',
        tone: 'neutral',
      },
      {
        key: 'uig',
        label: 'UIG 通道',
        value: input.release.data ? (input.release.data.uig?.bundleSha256 ?? null) : null,
        note: input.release.data ? (input.release.data.uig ? '独立通道已激活' : '本通道不可得') : '不可得',
        tone: input.release.data?.uig ? 'ready' : 'muted',
      },
    ],
    slots: [],
    plugins: [],
    lanes: [],
    booths: [],
    batches,
    channels,
  };

  return {
    dispatch,
    pg,
    workshop,
    preview,
    gates,
    list: [dispatch, pg, workshop, preview, gates],
  };
}

/** 把任务列表 + 树/详情缓存折成办公室大盘（渲染预算与显式折叠）。 */
export interface OfficeBoardInput {
  tasks: readonly TaskSummary[];
  treeOf: (taskId: string) => { tree: TaskTreeView | null; message: string };
  detailOf: (taskId: string) => TaskDetail | null;
  awaitingApproval: ReadonlySet<string>;
  /** 平台整体连通性：读取看板失败时办公室街区整体熄灯。 */
  availability: Availability;
  message?: string;
}

export function buildOfficeBoard(input: OfficeBoardInput): OfficeBoard {
  // 团队办公室优先占据渲染预算：普通任务的列表足够长时，把 Leader 挤掉会让大盘
  // 正好丢掉最需要看的那几间房。
  const ordered = [...input.tasks].sort((left, right) => {
    const rank = (task: TaskSummary) => (task.workflow === LEAD_WORKFLOW_ID ? 0 : 1);
    const delta = rank(left) - rank(right);
    if (delta !== 0) return delta;
    return right.updatedAt.localeCompare(left.updatedAt);
  });
  const rendered = ordered.slice(0, MAX_RENDERED_OFFICES);
  const offices = rendered.map(task => {
    const cached = input.treeOf(task.id);
    return buildOffice({
      task,
      tree: cached.tree,
      detail: input.detailOf(task.id),
      treeMessage: cached.message || undefined,
      awaitingApproval: input.awaitingApproval,
    });
  });
  return {
    offices,
    hidden: Math.max(0, ordered.length - rendered.length),
    totalTasks: input.tasks.length,
    teamCount: input.tasks.filter(task => task.workflow === LEAD_WORKFLOW_ID).length,
    availability: input.availability,
    message: input.message ?? '',
  };
}

