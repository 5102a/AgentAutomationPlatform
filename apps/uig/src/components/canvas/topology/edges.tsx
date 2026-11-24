import { BaseEdge, EdgeLabelRenderer, getBezierPath, type EdgeProps } from '@xyflow/react';
import type { EdgeKind } from './types.ts';

/**
 * 六类发光贝塞尔连线。
 *
 * 语义与视觉一一对应（设计文档 §2.2 第 6 项 / Phase 3 3.4）：
 *
 * | kind        | 视觉                          | 表达的事实             |
 * | ----------- | ----------------------------- | ---------------------- |
 * | `active`    | 青蓝实线 + 沿线流动光点        | 上游正在执行           |
 * | `idle`      | 暗青细实线                    | 链路空闲或已完成       |
 * | `queued`    | 暗青虚线                      | 下游排队等待           |
 * | `blocked`   | 警示红实线                    | 上游失败，链路被卡住   |
 * | `truncated` | 琥珀点线                      | 受控截断，链路不完整   |
 * | `unknown`   | 灰紫断续线（唯一不发光的一条） | 能力未装配（HTTP 503） |
 *
 * 动画全部走 CSS（见 `styles/topology.css`），并在 `prefers-reduced-motion` 下
 * 降级为静态；流动光点是 SVG 的 `<animateMotion>`，不新增 JS 帧循环。
 */

export interface TopologyEdgeData extends Record<string, unknown> {
  kind: EdgeKind;
  label: string;
}

export function TopologyEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
  markerEnd,
}: EdgeProps) {
  const kind = (data?.kind as EdgeKind | undefined) ?? 'idle';
  const [path, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
    curvature: 0.32,
  });
  const label = typeof data?.label === 'string' ? data.label : '';
  // 精简视觉噪声：空闲态的兜底说明（如「当前无在途任务 / 队列空闲」）不再贴满连线，
  // 仅在活跃脉冲、阻塞、截断或明确的委派 / 依赖边上显示紧凑标签。
  const showLabel =
    label.length > 0 &&
    (kind === 'active' ||
      kind === 'blocked' ||
      kind === 'truncated' ||
      label.startsWith('委派') ||
      label.startsWith('依赖') ||
      label.startsWith('上游依赖') ||
      label.startsWith('最近批次'));

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        className={`topo-edge-path topo-edge-${kind}`}
        // 用 CSS 变量传语义，样式表里只写一次颜色；`style` 走 CSSOM，CSP 允许。
        style={{ stroke: `var(--topo-edge-${kind})` }}
      />
      {kind === 'active' ? (
        <circle r={2.8} className="topo-edge-particle">
          <animateMotion dur="2.8s" repeatCount="indefinite" path={path} />
        </circle>
      ) : null}
      {showLabel ? (
        <EdgeLabelRenderer>
          <div
            className="topo-edge-label"
            data-kind={kind}
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          >
            {label}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
}
