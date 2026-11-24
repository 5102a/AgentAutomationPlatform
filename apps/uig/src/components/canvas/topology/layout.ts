import dagre from '@dagrejs/dagre';
import {
  AGENT_NODE_SIZE,
  PLATFORM_NODE_HEIGHT,
  PLATFORM_NODE_WIDTH,
  nodeSizeOf,
  type FlowGraph,
  type TopologyNode,
} from './types.ts';

/**
 * 确定性拓扑排布引擎（纯函数）。
 *
 * - **单任务 DAG**：使用 `@dagrejs/dagre` 自动分层（`LR`：Leader → 大组 → 小组）；
 * - **全局平台拓扑（含 Agent 集群）**：采用两层宽屏架构排布：
 *   - 上排：5 座平台设施水平笔直一线（分诊 → PG → Worker 池 → 预览沙箱 → 集成门禁）；
 *   - 下区：从 Worker 池优雅垂落展开真实 Agent 集群——团队委派树水平成组展开，
 *     单兵 Agent 按 5 列与主干同宽规整排布，完美契合宽屏画布比例。
 */

export interface LayoutOptions {
  rankdir?: 'LR' | 'TB';
  nodesep?: number;
  ranksep?: number;
}

const PLATFORM_ORDER = ['hub', 'queue', 'workers', 'preview', 'gate'] as const;

function layoutPlatformWithAgents(graph: FlowGraph): TopologyNode[] {
  const pos = new Map<string, { x: number; y: number }>();
  const platformGapX = 76;
  const totalPlatformW = PLATFORM_ORDER.length * PLATFORM_NODE_WIDTH + (PLATFORM_ORDER.length - 1) * platformGapX;

  // 1. 上排：5 座平台设施水平一线排开
  PLATFORM_ORDER.forEach((id, index) => {
    pos.set(id, {
      x: index * (PLATFORM_NODE_WIDTH + platformGapX),
      y: 0,
    });
  });

  // 2. 分离 Agent 节点与截断节点，识别团队委派树 vs 单兵执行 Agent
  const agentNodes = graph.nodes.filter(node => node.type === 'agent');
  const moreNode = graph.nodes.find(node => node.id === 'more-agents');

  const childMap = new Map<string, string[]>();
  const hasAgentParent = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.id.startsWith('agent-delegate:')) {
      const list = childMap.get(edge.source) ?? [];
      list.push(edge.target);
      childMap.set(edge.source, list);
      hasAgentParent.add(edge.target);
    }
  }

  const teamRoots: TopologyNode[] = [];
  const soloAgents: TopologyNode[] = [];
  for (const node of agentNodes) {
    if (hasAgentParent.has(node.id)) continue;
    if ((childMap.get(node.id)?.length ?? 0) > 0) {
      teamRoots.push(node);
    } else {
      soloAgents.push(node);
    }
  }

  const colW = AGENT_NODE_SIZE.width;
  const rowH = AGENT_NODE_SIZE.height;
  const gapX = 28;
  const gapY = 20;
  let cursorY = PLATFORM_NODE_HEIGHT + 78;

  // 2a. 团队编排区：最多两棵并排水平展示（Leader → 子 Agent），紧凑清晰
  if (teamRoots.length > 0) {
    const teamCols = Math.min(2, teamRoots.length);
    const slotW = Math.floor((totalPlatformW - (teamCols - 1) * 44) / teamCols);

    for (let rowStart = 0; rowStart < teamRoots.length; rowStart += teamCols) {
      const slice = teamRoots.slice(rowStart, rowStart + teamCols);
      let rowMaxH: number = rowH;

      slice.forEach((root, colIdx) => {
        const baseX = colIdx * (slotW + 44);
        const children = childMap.get(root.id) ?? [];
        const grandChildrenCount = children.reduce((sum, cid) => sum + (childMap.get(cid)?.length ?? 0), 0);
        const branchHeight = Math.max(1, children.length, grandChildrenCount) * rowH + Math.max(0, Math.max(children.length, grandChildrenCount) - 1) * 38;
        rowMaxH = Math.max(rowMaxH, branchHeight);

        // Leader 垂直居中于其子 Agent 组
        pos.set(root.id, {
          x: Math.round(baseX + 12),
          y: Math.round(cursorY + (branchHeight - rowH) / 2),
        });

        children.forEach((cid, cIdx) => {
          const cy = cursorY + cIdx * (rowH + 38);
          pos.set(cid, {
            x: Math.round(baseX + 12 + colW + 116),
            y: Math.round(cy),
          });
          const gChildren = childMap.get(cid) ?? [];
          gChildren.forEach((gid, gIdx) => {
            pos.set(gid, {
              x: Math.round(baseX + 12 + (colW + 116) * 2),
              y: Math.round(cy + gIdx * (rowH + 22)),
            });
          });
        });
      });

      cursorY += rowMaxH + 46;
    }
  }

  // 2b. 单兵执行 Agent 网格区（与平台主干齐宽的 5 列规整网格）
  const gridItems: TopologyNode[] = [...soloAgents, ...(moreNode ? [moreNode] : [])];
  if (gridItems.length > 0) {
    const cols = Math.min(5, Math.max(1, gridItems.length));
    const gridW = cols * colW + (cols - 1) * gapX;
    const offsetX = Math.max(0, Math.round((totalPlatformW - gridW) / 2));

    gridItems.forEach((node, index) => {
      const col = index % cols;
      const row = Math.floor(index / cols);
      const size = nodeSizeOf(node.type ?? '');
      pos.set(node.id, {
        x: Math.round(offsetX + col * (colW + gapX) + (colW - size.width) / 2),
        y: Math.round(cursorY + row * (rowH + gapY) + (rowH - size.height) / 2),
      });
    });
  }

  return graph.nodes.map(node => ({
    ...node,
    position: pos.get(node.id) ?? { x: 0, y: 0 },
  })) as TopologyNode[];
}

/**
 * 把一份 `FlowGraph` 排好位，返回**新的**节点数组（不修改入参）。
 */
export function layoutGraph(graph: FlowGraph, options: LayoutOptions = {}): TopologyNode[] {
  const isPlatformGraph = graph.nodes.some(node => node.id === 'hub' && node.type === 'dispatch-hub');
  if (isPlatformGraph) {
    return layoutPlatformWithAgents(graph);
  }

  const { rankdir = 'LR', nodesep = 44, ranksep = 152 } = options;
  const g = new dagre.graphlib.Graph({ multigraph: true });

  g.setGraph({ rankdir, nodesep, ranksep, marginx: 16, marginy: 16 });
  g.setDefaultEdgeLabel(() => ({}));

  for (const node of graph.nodes) {
    g.setNode(node.id, nodeSizeOf(node.type ?? ''));
  }
  for (const edge of graph.edges) {
    g.setEdge(edge.source, edge.target, {}, edge.id);
  }

  dagre.layout(g);

  return graph.nodes.map(node => {
    const size = nodeSizeOf(node.type ?? '');
    const laid = g.node(node.id) as { x?: number; y?: number } | undefined;
    const x = typeof laid?.x === 'number' ? laid.x : 0;
    const y = typeof laid?.y === 'number' ? laid.y : 0;
    return {
      ...node,
      position: { x: Math.round(x - size.width / 2), y: Math.round(y - size.height / 2) },
    } as TopologyNode;
  });
}
