import dagre from '@dagrejs/dagre';
import { nodeSizeOf, type FlowGraph, type TopologyNode } from './types.ts';

/**
 * 用 `@dagrejs/dagre` 做确定性分层排布。
 *
 * 为什么排布要放在画布之外：节点位置一旦在渲染过程中推导，就会随重渲染抖动，
 * MiniMap 与 `fitView` 也会跟着跳。把「数据 → 坐标」做成纯函数后，同一份快照
 * 永远得到同一张图；快照不变则位置不变。
 *
 * 方向固定 `LR`（Leader 在左、成员向右铺开），与设计文档 §2.3「Leader → 大组 →
 * 小组」的阅读方向一致。
 */

export interface LayoutOptions {
  rankdir?: 'LR' | 'TB';
  nodesep?: number;
  ranksep?: number;
}

/**
 * 把一份 `FlowGraph` 排好位，返回**新的**节点数组（不修改入参）。
 *
 * `dagre.layout` 就地写入的是节点中心点 `node.x` / `node.y`，而 React Flow 的
 * `position` 指左上角，所以这里减掉半宽半高换算一次。
 */
export function layoutGraph(graph: FlowGraph, options: LayoutOptions = {}): TopologyNode[] {
  // 间距口径：`ranksep` 是列间距、`nodesep` 是同行节点间距。旧值 120 / 48 在
  // 五块平台节点、1332px 画布上只用到 85% 宽度、21% 高度，上下各 40% 空白。
  // 收紧到 72 / 36 后节点更紧凑，`fitView` 才能把图放大到可读尺寸。
  const { rankdir = 'LR', nodesep = 36, ranksep = 72 } = options;
  // 多重图：委派边与依赖边可能同源同汇，单图会把它们压成一条、丢掉一个层级约束。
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
      // 取整避免亚像素坐标带来的模糊描边与抖动。
      position: { x: Math.round(x - size.width / 2), y: Math.round(y - size.height / 2) },
    } as TopologyNode;
  });
}
