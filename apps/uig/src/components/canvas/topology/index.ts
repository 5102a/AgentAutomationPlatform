/**
 * 拓扑画布的公开入口。
 *
 * `views/topology-view.tsx` 只从这个文件取东西，画布内部的拆分（节点 / 边 /
 * 布局 / 详情条）因此可以自由重构而不影响视图层。
 */
export { TopologyCanvas, type TopologyCanvasProps } from './topology-canvas.tsx';
export { NodeInspector, type NodeInspectorProps } from './node-inspector.tsx';
export {
  buildPlatformGraph,
  buildTaskGraph,
  countArtifacts,
  gateStateOf,
  rollupSteps,
  type Block,
  type DagResult,
  type PlatformSnapshot,
} from './model.ts';
export type { FlowGraph, TopologyNode, TopologyNodeData } from './types.ts';
