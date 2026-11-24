import type {
  DevTrackListView,
  DomainPluginCatalogView,
  IntegrationBatchListView,
  IntegrationRegressionView,
  Observability,
  OptimizerTracksView,
  ReleaseInfo,
  TaskStatus,
  TaskStep,
  TaskSummary,
  TaskTreeNode,
  TaskTreeView,
  WorkerListView,
} from '@aap/sdk';
import {
  ANIMATED_EDGE_LIMIT,
  DAG_NODE_LIMIT,
  GATE_ORDER,
  LEAD_ORCHESTRATE_WORKFLOW_ID,
  PLATFORM_AGENT_LIMIT,
  type AgentFilter,
  type EdgeKind,
  type FlowGraph,
  type GateChip,
  type GateState,
  type StepRollup,
  type TopologyNode,
  type TrackStateView,
  type WorkerSlot,
} from './types.ts';

/**
 * 纯函数：真实 SDK 快照 → 拓扑图描述。
 *
 * 三条硬规则（改动前先读 `docs/m6-uig-plan.md` §2.2 / §2.7 / Phase 3）：
 *
 * 1. **不编数据**。任何一个数字都必须能追溯到入参里的字段；读不到就是
 *    `null` / `unknown: true`，绝不填 0、绝不画占位方块。
 * 2. **纯函数**。不发请求、不读时钟、不读全局——同一份入参永远得到同一张图，
 *    这样布局稳定、可单测，也不会因为重渲染把图抖乱。
 * 3. **不造关系**。图上每一条边都对应一个真实关系（委派 / 依赖 / 数据流向）；
 *    为了让画面好看而连的边一律不加。
 */

/** 每块投影的三态：`data === null` 表示「没读到 / 读失败」，不是「空」。 */
export interface Block<T> {
  data: T | null;
  error: string;
}

export interface PlatformSnapshot {
  observability: Block<Observability>;
  workers: Block<WorkerListView>;
  plugins: Block<DomainPluginCatalogView>;
  optimizer: Block<OptimizerTracksView>;
  devTracks: Block<DevTrackListView>;
  integrations: Block<IntegrationBatchListView>;
  release: Block<ReleaseInfo>;
  /** 可用工作流数（`listWorkflows()`）；未读到为 `null`。 */
  workflowCount: number | null;
  /** 当前工作台的派单工作流与母片标题（`getWorkbench()`）；未读到为 `null`。 */
  workbench: { workflow: string; sourceTitle: string } | null;
  /** 待你决定的条数；读不到时 `null`，绝不当成 0。 */
  pendingDecisions: number | null;
  /** 平台任务列表（用于展开全局 Agent 节点）；缺省时只渲染 5 座平台设施。 */
  tasks?: readonly TaskSummary[];
  /** 已读取的团队编排任务树（按根任务 ID 索引），用于把委派子 Agent 一并展开。 */
  taskTrees?: Readonly<Record<string, TaskTreeView>>;
  /** 全局 Agent 筛选模式：全部 / 仅活跃 / 仅团队。 */
  agentFilter?: AgentFilter;
}

const STATUS_PRIORITY: Record<TaskStatus, number> = {
  running: 0,
  review: 1,
  queued: 2,
  delivered: 3,
  failed: 4,
  rejected: 5,
};

function statusToRollup(status: TaskStatus): StepRollup {
  if (status === 'running') return 'running';
  if (status === 'delivered') return 'done';
  if (status === 'failed' || status === 'rejected') return 'failed';
  return 'queued';
}

function stableHashIndex(id: string, mod: number): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % mod;
}

/** 把形如 `lead:<uuid>:v1:aggregate` 的长委派键收成紧凑可读短名（如 `aggregate`）。 */
function shortDelegationKey(raw: string | null): string | null {
  if (!raw) return null;
  const parts = raw.split(':').filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1]! : raw;
}

/** 当前版本的有效步骤：`superseded` 是旧稿纸，不参与进度分母。 */
function currentSteps(steps: readonly TaskStep[], version: number): TaskStep[] {
  return steps.filter(step => step.version === version && step.status !== 'superseded');
}

/** 步骤汇总成单一状态灯：失败 > 运行中 > 全部完成 > 排队。 */
export function rollupSteps(
  steps: readonly TaskStep[],
  version: number,
): { rollup: StepRollup; done: number; total: number } {
  const current = currentSteps(steps, version);
  const total = current.length;
  const done = current.filter(step => step.status === 'done').length;
  if (current.some(step => step.status === 'failed')) return { rollup: 'failed', done, total };
  if (current.some(step => step.status === 'running')) return { rollup: 'running', done, total };
  if (total > 0 && done === total) return { rollup: 'done', done, total };
  return { rollup: 'queued', done, total };
}

/**
 * 产物计数：当前版本步骤输出里出现的去重 `artifactId` 数，加上归档交付的 1 项。
 *
 * 这不是「文件数」也不是「字节数」，界面上必须写「产物项」——把去重后的产物
 * 标识说成文件数会让运维对不上盘。
 */
export function countArtifacts(steps: readonly TaskStep[], version: number, hasDelivery: boolean): number {
  const ids = new Set<string>();
  for (const step of currentSteps(steps, version)) {
    const id = step.output?.artifactId;
    if (typeof id === 'string' && id.trim()) ids.add(id);
  }
  return ids.size + (hasDelivery ? 1 : 0);
}

/** 边的语义由「上游任务状态」决定；这是唯一口径，不在别处复制。 */
function edgeKindForStatus(status: TaskStatus | null): EdgeKind {
  switch (status) {
    case 'running':
      return 'active';
    case 'queued':
      return 'queued';
    case 'failed':
    case 'rejected':
      return 'blocked';
    default:
      return 'idle';
  }
}

/** 槽位：一台 Worker 展开为 `maxConcurrency` 个格子，占用数来自 `inflight`。 */
function slotsOf(workers: Block<WorkerListView>): WorkerSlot[] {
  if (workers.data === null) return [];
  return workers.data.workers.map(worker => ({
    workerId: worker.workerId,
    status: worker.status,
    alive: worker.alive,
    inflight: worker.inflight,
    maxConcurrency: worker.maxConcurrency,
  }));
}

/** 单条门禁的四态；`skipped` 优先于 `passed`（口径是 0 fail 且 0 skip）。 */
export function gateStateOf(regressions: readonly IntegrationRegressionView[], gate: string): GateState {
  const item = regressions.find(entry => entry.name === gate);
  if (item === undefined) return 'missing';
  if (item.skipped > 0) return 'skipped';
  if (!item.passed || item.exitCode !== 0 || item.failures > 0) return 'failed';
  return 'passed';
}

function gateChips(regressions: readonly IntegrationRegressionView[]): GateChip[] {
  return GATE_ORDER.map(name => ({ name, state: gateStateOf(regressions, name) }));
}

/** 最近一条批次：服务端按 `updatedAt` 倒序返回，取第一条（与既有面板口径一致）。 */
function latestBatch(integrations: Block<IntegrationBatchListView>) {
  return integrations.data?.batches[0] ?? null;
}

/** 四轨读数：`allocation.trackStates` 是服务端给出的确定性调度视角，逐轨对齐。 */
function trackStates(optimizer: Block<OptimizerTracksView>): TrackStateView[] {
  if (optimizer.data === null) return [];
  const states = optimizer.data.allocation.trackStates;
  return optimizer.data.tracks.map(track => {
    const state = states.find(item => item.track === track.track);
    return {
      track: track.track,
      remainingQuota: state ? state.remainingQuota : null,
      stopped: track.stopped,
      selected: state?.selected ?? false,
      eligible: state?.eligible ?? false,
    };
  });
}

/**
 * 平台拓扑的五块节点与四条连线。
 *
 * 连线是**数据流向**而不是装饰：派单前台 → PG 队列 → Worker 池 → 预览沙箱 → 集成门禁。
 * 每一段的语义都取自该段的真实状态（有在途即 `active`，读不到即 `unknown`）。
 */
export function buildPlatformGraph(snapshot: PlatformSnapshot): FlowGraph {
  const { observability, workers, plugins, optimizer, devTracks, integrations, release, pendingDecisions } = snapshot;
  const taskStatus = observability.data?.tasks.byStatus ?? null;

  const hub = {
    kind: 'dispatch-hub' as const,
    workflowId: snapshot.workbench?.workflow ?? '未读取到派单工作流',
    sourceTitle: snapshot.workbench?.sourceTitle ?? '未读取到已确认母片',
    workflowCount: snapshot.workflowCount,
    total: observability.data?.tasks.total ?? null,
    byStatus: taskStatus,
  };

  const pool = observability.data?.databasePool ?? null;
  const queue = {
    kind: 'pg-queue' as const,
    queued: taskStatus?.queued ?? null,
    running: taskStatus?.running ?? null,
    pool,
    poolNote:
      observability.data === null
        ? '`/observability` 未读到，队列与池水位均不可得。'
        : pool === null
          ? '本进程未注入池探针，池水位不可得。'
          : pool.pgMaxConnections === null
            ? '数据库侧 max_connections 不可得（查询失败或无权读取）。'
            : '',
    unknown: observability.data === null,
    error: observability.error,
  };

  const cluster = {
    kind: 'worker-cluster' as const,
    unknown: workers.data === null,
    error: workers.error,
    summary: workers.data?.summary ?? null,
    slots: slotsOf(workers),
    pluginCount: plugins.data === null ? null : plugins.data.plugins.length,
    rejectedCount: plugins.data === null ? null : plugins.data.rejected.length,
    pluginsUnknown: plugins.data === null,
    pluginsError: plugins.error,
    tracks: trackStates(optimizer),
    tracksUnknown: optimizer.data === null,
    tracksError: optimizer.error,
  };

  const previews =
    devTracks.data === null
      ? []
      : devTracks.data.tracks
          .filter(track => track.preview !== null && track.preview.status !== 'stopped')
          .map(track => ({
            trackKey: track.trackKey,
            title: track.title,
            // 只放行合法端口：`baseUrl` 是自由字符串，直接渲染等于把安全性交给上游。
            port:
              typeof track.preview?.port === 'number'
              && Number.isSafeInteger(track.preview.port)
              && track.preview.port >= 1024
              && track.preview.port <= 65535
                ? track.preview.port
                : null,
            schema: track.preview?.schema ?? null,
            status: track.status,
          }));

  const sandbox = {
    kind: 'preview-sandbox' as const,
    unknown: devTracks.data === null,
    error: devTracks.error,
    previews,
    total: devTracks.data?.summary.total ?? null,
  };

  const batch = latestBatch(integrations);
  const releaseInfo = release.data;
  const gate = {
    kind: 'integration-gate' as const,
    unknown: integrations.data === null,
    error: integrations.error,
    // 没有任何批次时六项都如实显示「未运行」：不跑过就是没跑过，不是「通过」。
    gates: gateChips(batch?.regressions ?? []),
    hasBatch: batch !== null,
    batchKey: batch?.batchKey ?? null,
    batchStatus: batch?.status ?? null,
    releaseSha: releaseInfo?.release ?? null,
    uigBundleSha256: releaseInfo?.uig?.bundleSha256 ?? null,
    uigSourceSha: releaseInfo?.uig?.sourceSha ?? null,
    releaseUnknown: release.data === null,
    pendingDecisions,
  };

  const nodes: TopologyNode[] = [
    { id: 'hub', type: 'dispatch-hub', position: { x: 0, y: 0 }, data: hub },
    { id: 'queue', type: 'pg-queue', position: { x: 0, y: 0 }, data: queue },
    { id: 'workers', type: 'worker-cluster', position: { x: 0, y: 0 }, data: cluster },
    { id: 'preview', type: 'preview-sandbox', position: { x: 0, y: 0 }, data: sandbox },
    { id: 'gate', type: 'integration-gate', position: { x: 0, y: 0 }, data: gate },
  ];

  const inFlight = (taskStatus?.queued ?? 0) + (taskStatus?.running ?? 0);
  const edges: FlowGraph['edges'] = [
    {
      id: 'hub->queue',
      source: 'hub',
      target: 'queue',
      kind: observability.data === null ? 'unknown' : inFlight > 0 ? 'active' : 'idle',
      label: observability.data === null ? '状态未知' : inFlight > 0 ? `${inFlight} 在途` : '',
    },
    {
      id: 'queue->workers',
      source: 'queue',
      target: 'workers',
      kind: workers.data === null ? 'unknown' : (taskStatus?.running ?? 0) > 0 ? 'active' : 'idle',
      label:
        workers.data === null
          ? 'Worker 池状态未知（读取失败）'
          : (taskStatus?.running ?? 0) > 0
            ? `${taskStatus?.running ?? 0} 个任务正在被 Worker 执行`
            : '队列空闲',
    },
    {
      id: 'workers->preview',
      source: 'workers',
      target: 'preview',
      kind: devTracks.data === null ? 'unknown' : previews.length > 0 ? 'active' : 'idle',
      label:
        devTracks.data === null
          ? '开发轨道状态未知（读取失败）'
          : previews.length > 0
            ? `${previews.length} 个隔离预览在运行`
            : '没有运行中的隔离预览',
    },
    {
      id: 'preview->gate',
      source: 'preview',
      target: 'gate',
      kind:
        integrations.data === null
          ? 'unknown'
          : batch?.status === 'failed'
            ? 'blocked'
            : batch?.status === 'gating' || batch?.status === 'merging' || batch?.status === 'regressing'
              ? 'active'
              : 'idle',
      label:
        integrations.data === null
          ? '集成批次状态未知（读取失败）'
          : batch === null
            ? '还没有任何集成批次'
            : `最近批次 ${batch.batchKey}`,
    },
  ];

  // 在 Worker 池下方 / 右侧扇出展开每个真实 Agent 节点（含团队委派子 Agent）。
  const rawTasks = snapshot.tasks ?? [];
  const taskTrees = snapshot.taskTrees ?? {};
  const filter: AgentFilter = snapshot.agentFilter ?? 'all';
  // 剔除已作为某棵树子节点出现的子任务，避免在顶层重复绘制同一个 Agent。
  const nestedTaskIds = new Set<string>();
  const collectNested = (node: TaskTreeNode, isRoot: boolean) => {
    if (!isRoot) nestedTaskIds.add(node.task.id);
    for (const child of node.children) collectNested(child, false);
  };
  for (const tree of Object.values(taskTrees)) {
    collectNested(tree.root, true);
  }

  const rootTasks = rawTasks
    .filter(task => !nestedTaskIds.has(task.id))
    .filter(task => {
      if (filter === 'active') return task.status === 'running' || task.status === 'review' || task.status === 'queued';
      if (filter === 'team') return task.workflow === LEAD_ORCHESTRATE_WORKFLOW_ID || (taskTrees[task.id]?.totalTasks ?? 0) > 1;
      return true;
    })
    .sort((a, b) => {
      const pDiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
      if (pDiff !== 0) return pDiff;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

  let expandedAgents = 0;
  let totalCandidateAgents = 0;
  const knownAgentIds = new Set<string>();
  const agentStatusByTaskId = new Map<string, TaskStatus>();

  const countTreeAgents = (node: TaskTreeNode): number =>
    1 + node.children.reduce((sum, child) => sum + countTreeAgents(child), 0);

  for (const task of rootTasks) {
    const tree = taskTrees[task.id];
    totalCandidateAgents += tree ? countTreeAgents(tree.root) : 1;
  }

  for (const task of rootTasks) {
    if (expandedAgents >= PLATFORM_AGENT_LIMIT) break;
    const tree = taskTrees[task.id];
    const paletteIndex = stableHashIndex(task.id, 6);
    if (tree) {
      const pendingDeps: Array<{ fromTaskId: string; toTaskId: string; version: number }> = [];
      const walkTree = (node: TaskTreeNode, depth: number, parentTaskId: string | null) => {
        if (expandedAgents >= PLATFORM_AGENT_LIMIT) return;
        const { task: t, steps, delivery, delegation } = node;
        const { rollup, done, total } = rollupSteps(steps, t.version);
        const artifacts = countArtifacts(steps, t.version, delivery !== null);
        const nodeId = `agent:${t.id}`;
        const isRoot = depth === 0;
        const isTeam = tree.root.task.workflow === LEAD_ORCHESTRATE_WORKFLOW_ID || tree.totalTasks > 1;
        const isLeader = isRoot && isTeam;
        const shortKey = shortDelegationKey(delegation?.key ?? null);
        const roleLabel = isLeader ? 'Leader Agent' : depth === 1 ? '大组 Agent' : depth >= 2 ? '成员 Agent' : '执行 Agent';
        const displayName = t.title || shortKey || t.id;
        expandedAgents += 1;
        knownAgentIds.add(nodeId);
        agentStatusByTaskId.set(t.id, t.status);

        nodes.push({
          id: nodeId,
          type: 'agent',
          position: { x: 0, y: 0 },
          data: {
            kind: 'agent',
            taskId: t.id,
            rootTaskId: tree.root.task.id,
            agentId: nodeId,
            name: displayName,
            roleLabel,
            isLeader,
            isTeam,
            status: t.status,
            workflow: t.workflow,
            version: t.version,
            delegationKey: shortKey,
            done,
            total,
            stepState: total > 0 ? rollup : statusToRollup(t.status),
            artifacts,
            paletteIndex,
            updatedAt: t.updatedAt,
          },
        });

        if (parentTaskId === null) {
          edges.push({
            id: `workers->${nodeId}`,
            source: 'workers',
            target: nodeId,
            sourceHandle: 'agents',
            targetHandle: 'top',
            kind: edgeKindForStatus(t.status),
            label: t.status === 'running' ? '执行中' : '',
          });
        } else {
          edges.push({
            id: `agent-delegate:${parentTaskId}->${t.id}`,
            source: `agent:${parentTaskId}`,
            target: nodeId,
            kind: edgeKindForStatus(t.status),
            label: shortKey ? `委派 · ${shortKey}` : '委派',
          });
        }

        for (const dep of node.dependencies) {
          pendingDeps.push({ fromTaskId: dep.taskId, toTaskId: t.id, version: dep.version });
        }

        const children = [...node.children].sort((a, b) => (a.delegation?.key ?? '').localeCompare(b.delegation?.key ?? ''));
        for (const child of children) {
          walkTree(child, depth + 1, t.id);
        }
      };

      walkTree(tree.root, 0, null);
      for (const dep of pendingDeps) {
        const src = `agent:${dep.fromTaskId}`;
        const dst = `agent:${dep.toTaskId}`;
        if (!knownAgentIds.has(src) || !knownAgentIds.has(dst) || src === dst) continue;
        edges.push({
          id: `agent-needs:${dep.fromTaskId}->${dep.toTaskId}`,
          source: src,
          target: dst,
          kind: edgeKindForStatus(agentStatusByTaskId.get(dep.fromTaskId) ?? null),
          label: `依赖 v${dep.version}`,
        });
      }
    } else {
      const nodeId = `agent:${task.id}`;
      const isTeam = task.workflow === LEAD_ORCHESTRATE_WORKFLOW_ID;
      expandedAgents += 1;
      knownAgentIds.add(nodeId);
      agentStatusByTaskId.set(task.id, task.status);

      nodes.push({
        id: nodeId,
        type: 'agent',
        position: { x: 0, y: 0 },
        data: {
          kind: 'agent',
          taskId: task.id,
          rootTaskId: task.id,
          agentId: nodeId,
          name: task.title,
          roleLabel: isTeam ? 'Leader Agent' : '执行 Agent',
          isLeader: isTeam,
          isTeam,
          status: task.status,
          workflow: task.workflow,
          version: task.version,
          delegationKey: null,
          done: task.status === 'delivered' ? 1 : 0,
          total: task.status === 'delivered' ? 1 : 0,
          stepState: statusToRollup(task.status),
          artifacts: task.status === 'delivered' ? 1 : 0,
          paletteIndex,
          updatedAt: task.updatedAt,
        },
      });
      edges.push({
        id: `workers->${nodeId}`,
        source: 'workers',
        target: nodeId,
        sourceHandle: 'agents',
        targetHandle: 'top',
        kind: edgeKindForStatus(task.status),
        label: task.status === 'running' ? '执行中' : '',
      });
    }
  }

  const hiddenAgents = Math.max(0, totalCandidateAgents - expandedAgents);
  if (hiddenAgents > 0) {
    nodes.push({
      id: 'more-agents',
      type: 'more',
      position: { x: 0, y: 0 },
      data: {
        kind: 'more',
        hiddenCount: hiddenAgents,
        totalTasks: totalCandidateAgents,
        expandedTasks: expandedAgents,
      },
    });
    edges.push({
      id: 'workers->more-agents',
      source: 'workers',
      target: 'more-agents',
      sourceHandle: 'agents',
      targetHandle: 'top',
      kind: 'truncated',
      label: '',
    });
  }

  let animated = 0;
  const cappedEdges = edges.map(edge => {
    if (edge.kind !== 'active') return edge;
    animated += 1;
    return animated <= ANIMATED_EDGE_LIMIT ? edge : { ...edge, kind: 'idle' as EdgeKind };
  });

  return { nodes, edges: cappedEdges };
}

/* ==========================================================================
   模式 B：单任务 Leader → 大组 → 小组 DAG
   ========================================================================== */

export interface DagResult {
  graph: FlowGraph;
  /** 完整任务数（服务端 `totalTasks`）。 */
  totalTasks: number;
  /** 实际展开进图的任务节点数。 */
  expandedTasks: number;
  /** 因上限未展开的任务数；为 0 表示整棵树都已展开。 */
  truncated: number;
}

/**
 * 把 `getTaskTree()` 的结果摊成一张 DAG。
 *
 * 展开顺序固定为**深度优先 + 子节点按 `delegation.key` 稳定排序**：`needs` 的
 * 拓扑语义由服务端 `lead.ts` 决定，UI 只做稳定重排、不改调度。
 *
 * 截断规则（设计文档 Phase 3 3.3）：最多 `DAG_NODE_LIMIT` 个任务节点；超出时
 * 在图上挂一个 `more` 节点、并返回真实的 `truncated` 数，由调用方显式显示
 * 「已展开 N / 共 M」，绝不静默丢弃。
 */
export function buildTaskGraph(tree: TaskTreeView, limit = DAG_NODE_LIMIT): DagResult {
  interface Row {
    node: TaskTreeNode;
    depth: number;
    parentId: string | null;
    delegationKey: string | null;
    attempt: number;
  }

  const rows: Row[] = [];
  const walk = (node: TaskTreeNode, depth: number, parentId: string | null, delegationKey: string | null, attempt: number) => {
    if (rows.length >= limit) return;
    rows.push({ node, depth, parentId, delegationKey, attempt });
    const children = [...node.children].sort((a, b) => (a.delegation?.key ?? '').localeCompare(b.delegation?.key ?? ''));
    for (const child of children) {
      walk(child, depth + 1, node.task.id, child.delegation?.key ?? null, child.delegation?.attempt ?? 1);
    }
  };
  walk(tree.root, 0, null, null, 1);

  const nodes: TopologyNode[] = [];
  const edges: FlowGraph['edges'] = [];
  const known = new Set<string>(rows.map(row => `task:${row.node.task.id}`));
  const statusById = new Map<string, TaskStatus>(rows.map(row => [row.node.task.id, row.node.task.status]));

  for (const row of rows) {
    const { node, depth, parentId, delegationKey, attempt } = row;
    const { task, steps, delivery } = node;
    const { rollup, done, total } = rollupSteps(steps, task.version);
    const artifacts = countArtifacts(steps, task.version, delivery !== null);
    const id = `task:${task.id}`;

    if (parentId === null) {
      nodes.push({
        id,
        type: 'leader',
        position: { x: 0, y: 0 },
        data: {
          kind: 'leader',
          taskId: task.id,
          title: task.title,
          version: task.version,
          status: task.status,
          workflow: task.workflow,
          // 金冠只给真的由 lead-orchestrate 执行的根任务：普通工作流不许扣皇冠。
          crowned: task.workflow === LEAD_ORCHESTRATE_WORKFLOW_ID,
          done,
          total,
          stepState: rollup,
          artifacts,
          children: node.children.length,
        },
      });
    } else if (depth === 1) {
      const shortKey = shortDelegationKey(delegationKey);
      nodes.push({
        id,
        type: 'group',
        position: { x: 0, y: 0 },
        data: {
          kind: 'group',
          taskId: task.id,
          title: task.title,
          delegationKey: shortKey,
          version: task.version,
          status: task.status,
          done,
          total,
          stepState: rollup,
          artifacts,
          children: node.children.length,
          attempt,
        },
      });
    } else {
      const shortKey = shortDelegationKey(delegationKey);
      nodes.push({
        id,
        type: 'member',
        position: { x: 0, y: 0 },
        data: {
          kind: 'member',
          taskId: task.id,
          title: task.title,
          delegationKey: shortKey,
          version: task.version,
          status: task.status,
          done,
          total,
          stepState: rollup,
          artifacts,
          attempt,
        },
      });
    }

    if (parentId !== null) {
      const shortKey = shortDelegationKey(delegationKey);
      edges.push({
        id: `delegate:${parentId}->${task.id}`,
        source: `task:${parentId}`,
        target: id,
        kind: edgeKindForStatus(task.status),
        label: shortKey === null ? '委派' : `委派 · ${shortKey}`,
      });
    }

    // `needs` 解析出的上游依赖（服务端语义就是同批兄弟 key）。
    // 只有当上游也在这张图里时才画：另一半被截断时宁可不画，也不画一条悬空的线。
    for (const dependency of node.dependencies) {
      const upstreamId = `task:${dependency.taskId}`;
      if (!known.has(upstreamId) || upstreamId === id) continue;
      edges.push({
        id: `needs:${dependency.taskId}->${task.id}`,
        source: upstreamId,
        target: id,
        kind: edgeKindForStatus(statusById.get(dependency.taskId) ?? null),
        label: `上游依赖 v${dependency.version}`,
      });
    }
  }

  const expandedTasks = rows.length;
  const truncated = Math.max(0, tree.totalTasks - expandedTasks);
  if (truncated > 0) {
    const rootId = `task:${tree.root.task.id}`;
    nodes.push({
      id: 'more',
      type: 'more',
      position: { x: 0, y: 0 },
      data: { kind: 'more', hiddenCount: truncated, totalTasks: tree.totalTasks, expandedTasks },
    });
    edges.push({
      id: 'more-link',
      source: rootId,
      target: 'more',
      kind: 'truncated',
      label: `受控截断：还有 ${truncated} 个任务未展开`,
    });
  }

  // 同时动画的边不超过 `ANIMATED_EDGE_LIMIT`（设计文档 Phase 3 3.4）。
  let animated = 0;
  const cappedEdges = edges.map(edge => {
    if (edge.kind !== 'active') return edge;
    animated += 1;
    return animated <= ANIMATED_EDGE_LIMIT ? edge : { ...edge, kind: 'idle' as EdgeKind };
  });

  return { graph: { nodes, edges: cappedEdges }, totalTasks: tree.totalTasks, expandedTasks, truncated };
}
