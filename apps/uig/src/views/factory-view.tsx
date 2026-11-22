import { Suspense, lazy } from 'react';
import '../styles/factory.css';
import { Skeleton } from '../components/ui/skeleton.tsx';

/**
 * 2.5D 体素办公工厂的**极轻外壳**（`?view=factory`）。
 *
 * 分两层的原因与 `topology-view.tsx` 完全相同：整座工厂要 `three` +
 * `@react-three/fiber` + drei（约 600KB gz），而验收口径是「首屏 `modulepreload`
 * 绝不含 `three` / `factory-screen` / `engine-3d`」。**必须在视图这一层 `lazy()`**：
 * 外壳里任何静态 `import` 都会被 Vite 当成外壳的依赖写进首屏 HTML。
 *
 * 外壳只做三件事：静态引入 `factory.css`、给出与真实布局同形的骨架、把重实现
 * 延后到进入视图时加载。
 */

// 固定引用：`lazy()` 必须拿到稳定的构造函数，写在模块作用域而不是组件体内。
const FactoryScreen = lazy(() => import('../components/canvas/factory/factory-screen.tsx'));

/** 加载骨架：形状与真实 HUD 一致（左上胶囊 / 右上控制台 / 左下快选条），不是居中转圈。 */
function FactoryFallback() {
  return (
    <div className="factory-screen factory-screen-loading" aria-busy="true" aria-label="正在加载 3D 工厂场景">
      <div className="factory-skeleton" />
      <section className="factory-pill factory-pill-tl">
        <span className="factory-pill-brand">体素办公工厂</span>
        <p className="factory-loading-note">正在加载 3D 引擎（three / @react-three/fiber，按需分包）…</p>
      </section>
      <section className="factory-pill factory-pill-tr">
        <div className="factory-skeleton-line" />
        <div className="factory-skeleton-line short" />
      </section>
      <div className="factory-dock">
        <div className="factory-dock-group">
          <span className="factory-dock-label">基础设施</span>
          <Skeleton lines={2} />
        </div>
        <div className="factory-dock-group">
          <span className="factory-dock-label">办公室</span>
          <Skeleton lines={2} />
        </div>
      </div>
    </div>
  );
}

/** 工厂视图公开入口。 */
export function FactoryView() {
  return (
    <Suspense fallback={<FactoryFallback />}>
      <FactoryScreen />
    </Suspense>
  );
}
