import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import type { DistrictModel, OfficeModel, PersonaTarget } from '../../../lib/projection.ts';
import { availabilityMessage } from '../../../lib/projection.ts';
import { usePersonaSources } from '../../persona/persona-provider.tsx';
import { useAppStore } from '../../../lib/store.ts';
import { buildFactoryLayout, DISTRICT_LAYOUT } from './factory-layout.ts';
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
 * 三条硬约束：
 *
 * 1. **取数只在 PersonaProvider**。本组件只 `usePersonaSources()`，画布内部零请求，
 *    因此「工厂视图零新增 HTTP 请求」与折叠态零请求断言同时成立。
 * 2. **`off` 档降到拓扑**：无 WebGL / 手动降级 / 上下文丢失时，平滑渲染内嵌
 *    `<TopologyView />` 并常驻一行说明；信息完整性不受影响。
 * 3. **主动补数**：进入工厂视图时，对排在前 `MAX_RENDERED_OFFICES` 的活跃任务调用
 *    `ensureTree` / `ensureDetail`，让办公室一进来就是满血状态（数据仍只走共享层）。
 */

// 3D 场景本身也 `lazy()`：`factory-screen` 已经是懒加载 chunk，这一层让「工厂视图
// 处于 off 档」时连 three 都不必求值（模块图断开 = 网络请求不发生）。
const FactoryScene = lazy(() =>
  import('./factory-scene.tsx').then(module => ({ default: module.FactoryScene })),
);
const TopologyView = lazy(() =>
  import('../../../views/topology-view.tsx').then(module => ({ default: module.TopologyView })),
);

export default function FactoryScreen() {
  const { board, districts, observability, reload } = usePersonaSources();
  const selectEntity = useAppStore(state => state.selectEntity);
  const selectedEntity = useAppStore(state => state.selectedEntity);
  const closePersona = useAppStore(state => state.closePersona);

  const [quality, setQuality] = useState<FactoryQuality>(() => probeFactoryQuality());
  const [contextLost, setContextLost] = useState(false);
  const [viewPreset, setViewPreset] = useState<'panorama' | 'offices' | 'infra'>('panorama');
  const [focus, setFocus] = useState<[number, number, number] | null>(null);
  const [reloading, setReloading] = useState(false);
  const [sceneReady, setSceneReady] = useState(false);

  /* ---- 任务树 / 详情由 PersonaProvider 在工厂视图下按需补读（ensureTree / ensureDetail），
          画布这一层只消费共享快照，绝不自己发请求。 ---- */

  /* ---- 数据层由 PersonaProvider 在 `view === 'factory'` 时点亮五座街区，这里不重复请求 ---- */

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

  const selectDistrict = useCallback((district: DistrictModel) => {
    selectEntity({ kind: 'district', id: district.id, districtId: district.id });
    // 外围街区的世界坐标只由 `DISTRICT_LAYOUT` 定义：点击街区（画布或 HUD 快选条）
    // 都要真的飞过去，否则点哪都没反应，用户会以为画布卡死。
    const anchor = DISTRICT_LAYOUT.find(item => item.id === district.id);
    setFocus(anchor ? [anchor.center[0], 0, anchor.center[2]] : null);
  }, [selectEntity]);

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

  // 只有「真的没有 WebGL」才整屏换拓扑：同一台机器上把画质切到 off 仍应保留 HUD 与场景容器，
  // 一致地把 `off` 也当作降级，让用户随时能切回高画质。
  const degraded = contextLost || quality === 'off';

  const handleQuality = useCallback((next: FactoryQuality) => {
    writeUserQuality(next);
    resetQualityCache();
    setQuality(next);
    if (next !== 'off') setContextLost(false);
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
    : quality === 'off'
      ? '本机图形能力不足或已手动降级：已切换到精准拓扑图，HUD 与全部入口保持不变。'
      : '';

  return (
    <div className="factory-screen" data-quality={quality}>
      {!degraded ? (
        <div className="factory-stage">
          <Suspense fallback={<div className="factory-skeleton" aria-busy="true" aria-label="正在加载 3D 场景" />}>
            <FactoryScene
              layout={layout}
              districts={districts.list}
              quality={quality}
              selectedId={selectedEntity?.id ?? null}
              focus={focus}
              viewPreset={viewPreset}
              onSelectOffice={selectOffice}
              onSelectAgent={selectAgent}
              onSelectDistrict={selectDistrict}
              onClearSelection={clearSelection}
              onReady={() => setSceneReady(true)}
              onLost={() => setContextLost(true)}
            />
          </Suspense>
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
      />

      {/* 无障碍兜底：DOM 里的办公室 / 街区清单（与左下快选条同源，供屏幕阅读器与 e2e） */}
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
