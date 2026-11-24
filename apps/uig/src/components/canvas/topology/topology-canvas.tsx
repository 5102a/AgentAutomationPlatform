import { useCallback, useEffect, useMemo } from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Node as RFNode,
  type Edge as RFEdge,
  type NodeMouseHandler,
} from '@xyflow/react';
import {
  ANIMATED_EDGE_LIMIT,
  edgeKindLabels,
  nodeSizeOf,
  type EdgeKind,
  type FlowGraph,
  type TopologyNode,
  type TopologyNodeData,
} from './types.ts';
import { layoutGraph, type LayoutOptions } from './layout.ts';
import { TopologyEdge } from './edges.tsx';
import {
  DispatchHubNode,
  IntegrationGateNode,
  PgQueueNode,
  PreviewSandboxNode,
  WorkerClusterNode,
} from './platform-nodes.tsx';
import { AgentNode, GroupNode, LeaderNode, MemberNode, MoreNode } from './task-nodes.tsx';

/**
 * 拓扑画布本体（纯展示，零取数）。
 *
 * 三条约束都来自设计文档：
 *
 * 1. **不发请求**：props 只有已派生好的图与一个点击回调。取数在
 *    `views/topology-view.tsx`；画布因此永远不会成为请求数量的变量。
 * 2. **节点内交互必须 `nodrag`**：预览链接加了 `nodrag`，否则点击会成为拖拽起点。
 * 3. **暗色 + 点阵 + 发光贝塞尔连线 + MiniMap + Controls**：全部本地 CSS/SVG，
 *    无外部图片、无 CDN、无运行时 `<style>` 注入。
 */

const nodeTypes = {
  'dispatch-hub': DispatchHubNode,
  'pg-queue': PgQueueNode,
  'worker-cluster': WorkerClusterNode,
  'preview-sandbox': PreviewSandboxNode,
  'integration-gate': IntegrationGateNode,
  agent: AgentNode,
  leader: LeaderNode,
  group: GroupNode,
  member: MemberNode,
  more: MoreNode,
};

const edgeTypes = {
  topology: TopologyEdge,
};

/** MiniMap 的节点着色：按节点类型取语义色，与卡片强调色同源。 */
const MINIMAP_COLORS: Record<string, string> = {
  'dispatch-hub': '#34D3F5',
  'pg-queue': '#9B7BFF',
  'worker-cluster': '#2FDDA0',
  'preview-sandbox': '#38D3FF',
  'integration-gate': '#FFC24B',
  agent: '#5BF0B4',
  leader: '#FFC24B',
  group: '#5FE6FF',
  member: '#8E9FB8',
  more: '#8C87A8',
};

/** 当模式 / 筛选项 / 节点集合变化时自动平滑自适应视野。 */
function AutoFitView({ fitKey }: { fitKey: string }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    const id = window.requestAnimationFrame(() => {
      void fitView({ padding: 0.12, maxZoom: 1.35, duration: 220 });
    });
    return () => window.cancelAnimationFrame(id);
  }, [fitKey, fitView]);
  return null;
}

function minimapColor(node: RFNode): string {
  return MINIMAP_COLORS[node.type ?? ''] ?? '#6C7C95';
}

export interface TopologyCanvasProps {
  graph: FlowGraph;
  layout?: LayoutOptions;
  /** 点击节点：打开右侧详情条。画布不消费回调的返回值。 */
  onInspect: (node: TopologyNode) => void;
  /** 当前选中的节点 id，用于高亮。 */
  selectedId: string | null;
  /** 空图时的说明（两种模式说的不是同一件事）。 */
  emptyHint: string;
  /** 可拖动的节点类型；平台拓扑传空数组，DAG 传任务类节点。 */
  draggableTypes?: readonly string[];
}

function CanvasInner({
  graph,
  layout,
  onInspect,
  selectedId,
  emptyHint,
  draggableTypes = [],
}: TopologyCanvasProps) {
  // 布局是纯函数：同一份图（结构未变）永远得到同一组坐标，不会在重渲染时抖。
  const nodes = useMemo(() => layoutGraph(graph, layout), [graph, layout]);

  const draggableSet = useMemo(() => new Set(draggableTypes), [draggableTypes]);

  const rfNodes = useMemo<RFNode[]>(
    () =>
      nodes.map(node => {
        // 显式给出宽高：drei/xyflow 的 MiniMap 只画「已测量」的节点
        // （`nodeHasDimensions`），而自定义节点的测量依赖 ResizeObserver 的回流时机。
        // 实测未给尺寸时 MiniMap 里一个色块都不出现，只剩遮罩和一个空框。
        const size = nodeSizeOf(node.type ?? '');
        return {
          id: node.id,
          type: node.type,
          position: node.position,
          data: node.data,
          width: size.width,
          height: size.height,
          selected: node.id === selectedId,
          draggable: draggableSet.has(node.type ?? ''),
          ariaLabel: describeNode(node.data),
        };
      }),
    [nodes, selectedId, draggableSet],
  );

  const rfEdges = useMemo<RFEdge[]>(() => {
    // 「同时动画边 ≤ ANIMATED_EDGE_LIMIT」在这里兜底：超出上限的 active 边降级为 idle。
    let animated = 0;
    return graph.edges.map(edge => {
      let kind: EdgeKind = edge.kind;
      if (kind === 'active') {
        animated += 1;
        if (animated > ANIMATED_EDGE_LIMIT) kind = 'idle';
      }
      return {
        id: edge.id,
        source: edge.source,
        target: edge.target,
        sourceHandle: edge.sourceHandle,
        targetHandle: edge.targetHandle,
        type: 'topology',
        data: { kind, label: edge.label },
      } satisfies RFEdge;
    });
  }, [graph]);

  const handleNodeClick = useCallback<NodeMouseHandler>(
    (_event, node) => {
      const found = nodes.find(item => item.id === node.id);
      if (found) onInspect(found);
    },
    [nodes, onInspect],
  );

  const fitKey = useMemo(
    () => `${nodes.length}:${nodes.map(n => n.id).join(',')}`,
    [nodes],
  );

  if (graph.nodes.length === 0) {
    return (
      <div className="topo-empty">
        <p>{emptyHint}</p>
      </div>
    );
  }

  return (
    <ReactFlow
      nodes={rfNodes}
      edges={rfEdges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      onNodeClick={handleNodeClick}
      fitView
      fitViewOptions={{ padding: 0.12, maxZoom: 1.35 }}
      minZoom={0.2}
      maxZoom={2}
      proOptions={{ hideAttribution: true }}
      nodesConnectable={false}
      edgesFocusable={false}
      selectionOnDrag={false}
      panOnScroll
      colorMode="dark"
    >
      <AutoFitView fitKey={fitKey} />
      <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="rgba(120, 168, 214, 0.20)" />
      <Controls className="topo-controls" showInteractive={false} position="bottom-right" />
      <MiniMap
        className="topo-minimap"
        nodeColor={minimapColor}
        nodeStrokeColor="rgba(5, 8, 15, 0.85)"
        nodeStrokeWidth={2}
        nodeBorderRadius={4}
        // maskColor 是「视口外」的遮罩。旧值 0.72 的不透明黑把节点色块压成一片
        // 空黑框；降到 0.5 后节点仍能读出形状与色相，视口框由 CSS 的
        // `.react-flow__minimap-mask` 描边标出。
        maskColor="rgba(4, 7, 13, 0.5)"
        bgColor="var(--obsidian-900)"
        pannable
        zoomable
        position="bottom-left"
        ariaLabel="拓扑缩略图"
      />
      <div className="topo-legend" aria-hidden="true">
        {(Object.keys(edgeKindLabels) as EdgeKind[]).map(kind => (
          <span key={kind} className="topo-legend-item">
            <i className={`topo-legend-line topo-edge-${kind}`} />
            {edgeKindLabels[kind]}
          </span>
        ))}
      </div>
    </ReactFlow>
  );
}

/** 把节点数据翻成一句可访问名：屏幕阅读器读到的是真实字段，不是「图形」。 */
function describeNode(data: TopologyNodeData): string {
  switch (data.kind) {
    case 'dispatch-hub':
      return `分诊前台：任务总数 ${data.total ?? '不可得'}`;
    case 'pg-queue':
      return `PG 调度中控：排队 ${data.queued ?? '不可得'}，执行中 ${data.running ?? '不可得'}`;
    case 'worker-cluster':
      return data.summary === null
        ? 'Worker 池：状态未知'
        : `Worker 池：${data.summary.alive} / ${data.summary.total} 存活`;
    case 'preview-sandbox':
      return `隔离预览沙箱：${data.previews.length} 个运行中`;
    case 'integration-gate':
      return `集成门禁：通过 ${data.gates.filter(item => item.state === 'passed').length} / 6`;
    case 'agent':
      return `${data.roleLabel} ${data.name}：状态 ${data.status}`;
    case 'leader':
    case 'group':
    case 'member':
      return `任务 ${data.title}：${data.done} / ${data.total} 步`;
    case 'more':
      return `还有 ${data.hiddenCount} 个任务未展开`;
    default:
      return '拓扑节点';
  }
}

/**
 * 外层包一层 `ReactFlowProvider`：`Controls` / `MiniMap` 都要用到实例 API
 * （`fitView`、`zoomIn`），没有 Provider 时这些调用会在运行时抛错。
 */
export function TopologyCanvas(props: TopologyCanvasProps) {
  return (
    <ReactFlowProvider>
      <CanvasInner {...props} />
    </ReactFlowProvider>
  );
}
