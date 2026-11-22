import { Suspense, lazy } from 'react';
import '../styles/topology.css';
import { Skeleton } from '../components/ui/skeleton.tsx';

/**
 * 拓扑视图的**轻量外壳**（`?view=topology`）。
 *
 * 分两层的原因很实际：整张拓扑图要 `@xyflow/react`（约 60KB gz）+ dagre，
 * 而 `engine-flow` 的验收口径是「切到拓扑时才加载」。如果视图文件直接
 * `import { ReactFlow }`，那么任何 `import { TopologyView }` 的位置——静态或动态
 * ——都会把引擎拖进首屏。把重实现 `lazy()` 掉之后，**调用方怎么接都不影响首屏**：
 *
 * ```ts
 * // 静态接：首屏只多一个几千字节的壳
 * import { TopologyView } from './views/topology-view.tsx';
 * // 动态接：连壳都延后
 * const TopologyView = lazy(() => import('./views/topology-view.tsx'));
 * ```
 *
 * 导出名与签名保持与 `main.tsx` 现有写法兼容（无 props 的命名导出），
 * 因此接入方只需要把 `SoonView` 换成 `TopologyView`，不涉及任何 props 迁移。
 */

// 固定引用：`lazy()` 必须拿到稳定的构造函数，写在模块作用域而不是组件体内。
const TopologyScreen = lazy(() => import('../components/canvas/topology/topology-screen.tsx'));

/** 加载骨架：形状与真实布局一致（工具栏 + 画布），不是居中转圈。 */
function TopologyFallback() {
  return (
    <div className="viewport topo-page" aria-busy="true" aria-label="正在加载拓扑引擎">
      <section className="panel topo-toolbar">
        <div className="topo-toolbar-row">
          <div className="topo-toolbar-switch" aria-hidden="true">
            <span className="topo-tab" data-active="true">
              全局平台拓扑
            </span>
            <span className="topo-tab">任务团队 DAG</span>
          </div>
          <span className="mini-label">正在加载拓扑引擎（@xyflow/react）…</span>
        </div>
        <p className="topo-toolbar-note">
          引擎按需加载：拓扑是独立分包，未进入本视图时不会下载，也不发任何请求。
        </p>
      </section>
      <div className="topo-canvas-wrap topo-canvas-loading">
        <Skeleton lines={8} />
      </div>
    </div>
  );
}

/** 拓扑视图公开入口。首屏只加载本文件与骨架；引擎在 `TopologyScreen` 里。 */
export function TopologyView() {
  return (
    <Suspense fallback={<TopologyFallback />}>
      <TopologyScreen />
    </Suspense>
  );
}
