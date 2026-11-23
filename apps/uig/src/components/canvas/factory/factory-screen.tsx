import { Component, Suspense, lazy, useCallback, useMemo, useState, type ErrorInfo, type ReactNode } from 'react';
import type { DistrictModel, OfficeModel, PersonaTarget } from '../../../lib/projection.ts';
import { availabilityMessage } from '../../../lib/projection.ts';
import type { TaskStatus } from '@aap/sdk';
import { usePersonaSources } from '../../persona/persona-provider.tsx';
import { useAppStore } from '../../../lib/store.ts';
import { buildFactoryLayout } from './factory-layout.ts';
import type { WallMetrics } from './textures.ts';
import {
  probeFactoryQuality,
  writeUserQuality,
  resetQualityCache,
  type FactoryQuality,
} from './factory-probe.ts';
import { FactoryHud } from './factory-hud.tsx';

/**
 * 工厂屏幕（引擎层）：3D 场景 + HUD + 降级路径。
 *
 * 由 `views/factory-view.tsx` 用 `lazy()` 加载，所以 `three` / `@react-three/*`
 * **只在进入工厂视图时才下载**，首屏 `index.html` 的 `modulepreload` 永远不会包含它们。
 *
 * 四条硬约束：
 *
 * 1. **取数只在 PersonaProvider**。本组件只 `usePersonaSources()`，画布内部零请求，
 *    因此「工厂视图零新增 HTTP 请求」与折叠态零请求断言同时成立。
 * 2. **`off` 档降到拓扑**：无 WebGL / 手动降级 / 上下文丢失时，平滑渲染内嵌
 *    `<TopologyView />` 并常驻一行说明；信息完整性不受影响。
 * 3. **主动补数**：进入工厂视图时，对排在前 `MAX_RENDERED_OFFICES` 的活跃任务调用
 *    `ensureTree` / `ensureDetail`，让办公室一进来就是满血状态（数据仍只走共享层）。
 * 4. **真实遥测只往下传投影结果**：后墙四块监控大屏吃 `observability.tasks.byStatus`
 *    （不可得时退到办公室状态统计，绝不留假数字），按需渲染的动画开关吃
 *    `board.offices` 的真实 mood。
 */

// 3D 场景本身也 `lazy()`：`factory-screen` 已经是懒加载 chunk，这一层让「工厂视图
// 处于 off 档」时连 three 都不必求值（模块图断开 = 网络请求不发生）。
const FactoryScene = lazy(() =>
  import('./factory-scene.tsx').then(module => ({ default: module.FactoryScene })),
);
const TopologyView = lazy(() =>
  import('../../../views/topology-view.tsx').then(module => ({ default: module.TopologyView })),
);

interface SceneErrorBoundaryProps {
  onError: () => void;
  children: ReactNode;
}

interface SceneErrorBoundaryState {
  failed: boolean;
}

/** 捕获 3D 场景初始化或渲染异常，交由外层平滑切到 `<TopologyView />`，避免整页白屏。 */
class SceneErrorBoundary extends Component<SceneErrorBoundaryProps, SceneErrorBoundaryState> {
  override state: SceneErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): SceneErrorBoundaryState {
    return { failed: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    this.props.onError();
  }

  override render(): ReactNode {
    if (this.state.failed) return null;
    return this.props.children;
  }
}

/** 缩放步进倍率与边界：与场景 `CameraRig` 的夹取范围配合（0.55–2.4 ↔ 55%–240%）。 */
const ZOOM_STEP = 1.18;
const ZOOM_SCALE_MIN = 0.6;
const ZOOM_SCALE_MAX = 2.2;

/** `byStatus` 的六个状态收成监控大屏的五个槽位（被退回并入失败，口径与 HUD 一致）。 */
function wallMetricsOf(
  byStatus: Record<TaskStatus, number> | null,
  offices: readonly OfficeModel[],
): WallMetrics {
  if (byStatus !== null) {
    return {
      running: byStatus.running,
      review: byStatus.review,
      delivered: byStatus.delivered,
      failed: byStatus.failed + byStatus.rejected,
      queued: byStatus.queued,
    };
  }
  // 服务端遥测不可得时退到「已渲染办公室的状态统计」——仍然是真实投影，不是假图。
  const tally = { running: 0, review: 0, delivered: 0, failed: 0, queued: 0 };
  for (const office of offices) {
    switch (office.status) {
      case 'running':
        tally.running += 1;
        break;
      case 'review':
        tally.review += 1;
        break;
      case 'delivered':
        tally.delivered += 1;
        break;
      case 'failed':
      case 'rejected':
        tally.failed += 1;
        break;
      case 'queued':
        tally.queued += 1;
        break;
    }
  }
  return tally;
}

export default function FactoryScreen() {
  const { board, districts, observability, reload } = usePersonaSources();
  const selectEntity = useAppStore(state => state.selectEntity);
  const selectedEntity = useAppStore(state => state.selectedEntity);
  const closePersona = useAppStore(state => state.closePersona);

  const [quality, setQuality] = useState<FactoryQuality>(() => probeFactoryQuality());
  const [contextLost, setContextLost] = useState(false);
  const [sceneError, setSceneError] = useState(false);
  const [viewPreset, setViewPreset] = useState<'panorama' | 'offices' | 'infra'>('panorama');
  const [focus, setFocus] = useState<[number, number, number] | null>(null);
  /** 手动缩放倍率（`1` = 整片厂区恰好铺满可用画面）。 */
  const [zoomScale, setZoomScale] = useState(1);
  const [reloading, setReloading] = useState(false);
  const [sceneReady, setSceneReady] = useState(false);

  /* ---- 任务树 / 详情由 PersonaProvider 在工厂视图下按需补读（ensureTree / ensureDetail），
          画布这一层只消费共享快照，绝不自己发请求。 ---- */

  const layout = useMemo(() => buildFactoryLayout(board.offices, board.hidden), [board.offices, board.hidden]);

  const activeAgents = useMemo(
    () => board.offices.reduce((sum, office) => sum + office.members.filter(member => member.mood === 'type' || member.mood === 'review').length, 0),
    [board.offices],
  );

  const poolLine = useMemo(() => {
    const pool = observability.data?.databasePool ?? null;
    if (pool === null) return observability.data === null ? '读取中' : '不可得';
    return `${pool.totalCount}/${pool.poolMax}`;
  }, [observability.data]);

  /** 后墙四块监控大屏的真实读数：按 5 个标量稳定引用，避免每 7s 轮询击穿 `memo(OfficeShell)`。 */
  const rawWallMetrics = wallMetricsOf(observability.data?.tasks.byStatus ?? null, board.offices);
  const wallMetrics = useMemo<WallMetrics>(
    () => ({
      running: rawWallMetrics.running,
      review: rawWallMetrics.review,
      delivered: rawWallMetrics.delivered,
      failed: rawWallMetrics.failed,
      queued: rawWallMetrics.queued,
    }),
    [
      rawWallMetrics.running,
      rawWallMetrics.review,
      rawWallMetrics.delivered,
      rawWallMetrics.failed,
      rawWallMetrics.queued,
    ],
  );

  /**
   * 是否有需要持续出帧的动画：只有活跃执行中的打字态（`type`）才切到 `always` 档；
   * `celebrate` 属于已交付终态（长期留在看板上），静态展示即可，全部任务稳态后回到
   * `demand`，保证空闲 GPU 占用归零。
   */
  const hasActiveMotion = useMemo(
    () => board.offices.some(office => office.members.some(member => member.mood === 'type')),
    [board.offices],
  );

  /** 缩放胶囊：`0` 复位（同时清空聚焦回到全景）、`>0` 放大、`<0` 缩小。 */
  const handleZoomStep = useCallback((delta: number) => {
    if (delta === 0) {
      setZoomScale(1);
      setFocus(null);
      return;
    }
    setZoomScale(current => {
      const next = delta > 0 ? current * ZOOM_STEP : current / ZOOM_STEP;
      return Math.min(ZOOM_SCALE_MAX, Math.max(ZOOM_SCALE_MIN, Math.round(next * 1000) / 1000));
    });
  }, []);

  const zoomPercent = Math.round(zoomScale * 100);

  const selectOffice = useCallback(
    (office: OfficeModel) => {
      selectEntity({ kind: 'office', id: office.id, taskId: office.taskId });
      setFocus(centerOf(layout, office.id));
    },
    [layout, selectEntity],
  );

  const selectAgent = useCallback(
    (office: OfficeModel, agentId: string) => {
      selectEntity({ kind: 'agent', id: agentId, taskId: office.taskId });
      setFocus(centerOf(layout, office.id));
    },
    [layout, selectEntity],
  );

  const selectDistrict = useCallback(
    (district: DistrictModel) => {
      selectEntity({ kind: 'district', id: district.id, districtId: district.id });
      // 翼区的位置由**当前布局**动态算出（紧贴办公平层外缘），静态 `DISTRICT_LAYOUT`
      // 只在拿不到布局时才作回退——否则点哪都没反应，用户会以为画布卡死。
      const anchor = layout.districtAnchors.find(item => item.id === district.id);
      setFocus(anchor ? [anchor.center[0], 0, anchor.center[2]] : null);
    },
    [layout.districtAnchors, selectEntity],
  );

  /**
   * 点画布空白地面 = 取消选中并收起抽屉（`Canvas` 的 `onPointerMissed`）。
   *
   * 只清选中、不动相机：用户刚在看的视角不该被一次误点带回全景，相机由
   * 「视角快切」显式控制。焦点目标一并清掉，否则下一帧又会插值回旧位置。
   */
  const clearSelection = useCallback(() => {
    closePersona();
    setFocus(null);
  }, [closePersona]);

  // 只有「真的没有 WebGL / 上下文丢失 / 场景异常」或手动降级时切换到拓扑视图，
  // 仍保留 HUD 与全部入口，用户随时能尝试切回画质档位。
  const degraded = contextLost || sceneError || quality === 'off';

  const handleQuality = useCallback((next: FactoryQuality) => {
    writeUserQuality(next);
    resetQualityCache();
    setQuality(next);
    if (next !== 'off') {
      setContextLost(false);
      setSceneError(false);
    }
  }, []);

  const handleReload = useCallback(async () => {
    setReloading(true);
    try {
      await reload(['inbox', 'observability', 'release', 'workers', 'plugins', 'optimizer', 'devTracks', 'integrations']);
    } finally {
      setReloading(false);
    }
  }, [reload]);

  const handleDispatch = useCallback(() => {
    // 派发是既有入口的再排布：回到工作台的派单表单（不新增服务端权限）。
    const params = new URLSearchParams(location.search);
    params.set('view', 'overview');
    history.pushState(null, '', `/?${params.toString()}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, []);

  const focusOffice = useCallback(
    (officeId: string, taskId: string) => {
      const target: PersonaTarget = { kind: 'office', id: officeId, taskId };
      selectEntity(target);
      setFocus(centerOf(layout, officeId));
    },
    [layout, selectEntity],
  );

  const degradeReason = contextLost
    ? 'WebGL 上下文已丢失：已自动切到精准拓扑图，信息与工厂完全同源。'
    : sceneError
      ? '3D 场景初始化失败：已自动切到精准拓扑图，信息与工厂完全同源。'
      : quality === 'off'
        ? '本机图形能力不足或已手动降级：已切换到精准拓扑图，HUD 与全部入口保持不变。'
        : '';

  return (
    <div className="factory-screen" data-quality={quality}>
      {!degraded ? (
        <div className="factory-stage">
          <SceneErrorBoundary onError={() => setSceneError(true)}>
            <Suspense fallback={<div className="factory-skeleton" aria-busy="true" aria-label="正在加载 3D 场景" />}>
              <FactoryScene
                layout={layout}
                districts={districts.list}
                quality={quality}
                selectedId={selectedEntity?.id ?? null}
                focus={focus}
                viewPreset={viewPreset}
                zoomScale={zoomScale}
                metrics={wallMetrics}
                hasActiveMotion={hasActiveMotion}
                onSelectOffice={selectOffice}
                onSelectAgent={selectAgent}
                onSelectDistrict={selectDistrict}
                onClearSelection={clearSelection}
                onReady={() => setSceneReady(true)}
                onLost={() => setContextLost(true)}
              />
            </Suspense>
          </SceneErrorBoundary>
          {!sceneReady ? <div className="factory-skeleton" aria-hidden="true" /> : null}
        </div>
      ) : (
        <div className="factory-fallback">
          <Suspense fallback={<div className="factory-skeleton" aria-busy="true" aria-label="正在加载精准拓扑" />}>
            <TopologyView />
          </Suspense>
        </div>
      )}

      <FactoryHud
        board={board}
        districts={districts.list}
        quality={quality}
        degradedReason={degradeReason}
        viewPreset={viewPreset}
        selectedId={selectedEntity?.id ?? null}
        activeAgents={activeAgents}
        onViewPreset={next => {
          setFocus(null);
          setViewPreset(next);
        }}
        onQuality={handleQuality}
        onReload={() => void handleReload()}
        onDispatch={handleDispatch}
        onFocusOffice={focusOffice}
        onFocusDistrict={selectDistrict}
        reloading={reloading}
        poolLine={poolLine}
        zoomPercent={zoomPercent}
        onZoomStep={handleZoomStep}
      />

      {/* 无障碍兜底：DOM 里的办公室 / 街区清单（与侧栏同源，供屏幕阅读器与 e2e） */}
      <section className="factory-a11y" aria-label="工厂对象清单">
        <h2>工厂对象（DOM 等价入口）</h2>
        <p>{availabilityMessage(board.availability, board.message) || '全部街区已按真实投影点亮。'}</p>
        <ul>
          {board.offices.map(office => (
            <li key={office.id}>
              <button type="button" onClick={() => selectEntity({ kind: 'office', id: office.id, taskId: office.taskId })}>
                {office.title} · {office.status} · {office.members.length} 人
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

/** 某间办公室在世界里的中心（用于相机聚焦）。 */
function centerOf(layout: ReturnType<typeof buildFactoryLayout>, officeId: string): [number, number, number] | null {
  const room = layout.rooms.find(item => item.office.id === officeId);
  return room ? [room.center[0], 0, room.center[2]] : null;
}
