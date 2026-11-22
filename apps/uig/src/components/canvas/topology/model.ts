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
  TaskTreeNode,
  TaskTreeView,
  WorkerListView,
} from '@aap/sdk';
import {
  ANIMATED_EDGE_LIMIT,
  DAG_NODE_LIMIT,
  GATE_ORDER,
  LEAD_ORCHESTRATE_WORKFLOW_ID,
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
      label: observability.data === null ? '任务队列状态未知（读取失败）' : inFlight > 0 ? `${inFlight} 个任务在途` : '当前无在途任务',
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

  return { nodes, edges };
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
      nodes.push({
        id,
        type: 'group',
        position: { x: 0, y: 0 },
        data: {
          kind: 'group',
          taskId: task.id,
          title: task.title,
          delegationKey,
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
      nodes.push({
        id,
        type: 'member',
        position: { x: 0, y: 0 },
        data: {
          kind: 'member',
          taskId: task.id,
          title: task.title,
          delegationKey,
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
      edges.push({
        id: `delegate:${parentId}->${task.id}`,
        source: `task:${parentId}`,
        target: id,
        kind: edgeKindForStatus(task.status),
        label: delegationKey === null ? '委派' : `委派 · ${delegationKey}`,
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
