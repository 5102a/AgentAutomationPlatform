import { useCallback, useMemo, useState } from 'react';
import type { DistrictModel, OfficeModel, PersonaTarget } from '../../../lib/projection.ts';
import { availabilityMessage } from '../../../lib/projection.ts';
import type { TaskStatus } from '@aap/sdk';
import { usePersonaSources } from '../../persona/persona-provider.tsx';
import { useAppStore } from '../../../lib/store.ts';
import type { WallMetrics } from './textures.ts';
import { IsometricOffice, type StageStatusFilter } from './isometric-office.tsx';
import { FactoryHud } from './factory-hud.tsx';

/**
 * 2.5D 拟人组织办公室（固定斜俯视超清 HiDPI Canvas + 按需滑出组织抽屉）。
 *
 * 彻底移除 Three.js / WebGL 旋转 3D 负担：
 * - 首进即秒开、2× 超采样抗锯齿零模糊、空闲 0% GPU；
 * - 固定 6 大拟人职能区（① 主控编排 → ② 分诊调度 → ③ 代码研发 → ④ 交叉评审 → ⑤ 验收预览 → ⑥ 发布交付）
 *   并行呈现该阶段当前真实在办任务与 Agent；
 * - 右侧组织抽屉默认收起释放 ~87% 纯净画布，点击右上开关或任意角色/部门按需展开。
 */

const ZOOM_STEP = 1.16;
const ZOOM_SCALE_MIN = 0.75;
const ZOOM_SCALE_MAX = 1.85;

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

  const [viewMode, setViewMode] = useState<'panorama' | 'follow'>('panorama');
  const [statusFilter, setStatusFilter] = useState<StageStatusFilter>('all');
  const [showFlowLines, setShowFlowLines] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [zoomScale, setZoomScale] = useState(1);
  const [reloading, setReloading] = useState(false);

  const activeAgents = useMemo(
    () =>
      board.offices.reduce(
        (sum, office) =>
          sum + office.members.filter(member => member.mood === 'type' || member.mood === 'review').length,
        0,
      ),
    [board.offices],
  );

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

  const handleZoomStep = useCallback((delta: number) => {
    if (delta === 0) {
      setZoomScale(1);
      setViewMode('panorama');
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
    },
    [selectEntity],
  );

  const selectDistrict = useCallback(
    (district: DistrictModel) => {
      selectEntity({ kind: 'district', id: district.id, districtId: district.id });
    },
    [selectEntity],
  );

  const clearSelection = useCallback(() => {
    closePersona();
  }, [closePersona]);

  const handleReload = useCallback(async () => {
    setReloading(true);
    try {
      await reload(['inbox', 'observability', 'release', 'workers', 'plugins', 'optimizer', 'devTracks', 'integrations']);
    } finally {
      setReloading(false);
    }
  }, [reload]);

  const focusOffice = useCallback(
    (officeId: string, taskId: string) => {
      const target: PersonaTarget = { kind: 'office', id: officeId, taskId };
      selectEntity(target);
      setViewMode('follow');
    },
    [selectEntity],
  );

  return (
    <div className="factory-screen" data-sidebar={sidebarOpen ? 'open' : 'closed'}>
      <div className="factory-stage">
        <IsometricOffice
          offices={board.offices}
          districts={districts.list}
          metrics={wallMetrics}
          selectedId={selectedEntity?.id ?? null}
          viewMode={viewMode}
          statusFilter={statusFilter}
          showFlowLines={showFlowLines}
          zoomScale={zoomScale}
          sidebarOpen={sidebarOpen}
          onSelectOffice={selectOffice}
          onSelectDistrict={selectDistrict}
          onClearSelection={clearSelection}
        />
      </div>

      <FactoryHud
        board={board}
        districts={districts.list}
        viewMode={viewMode}
        statusFilter={statusFilter}
        showFlowLines={showFlowLines}
        sidebarOpen={sidebarOpen}
        selectedId={selectedEntity?.id ?? null}
        activeAgents={activeAgents}
        onViewMode={setViewMode}
        onStatusFilter={setStatusFilter}
        onToggleFlowLines={() => setShowFlowLines(prev => !prev)}
        onToggleSidebar={() => setSidebarOpen(prev => !prev)}
        onReload={() => void handleReload()}
        onFocusOffice={focusOffice}
        onFocusDistrict={selectDistrict}
        reloading={reloading}
        zoomPercent={zoomPercent}
        onZoomStep={handleZoomStep}
      />

      {/* 无障碍兜底：DOM 里的办公室清单（供屏幕阅读器与 e2e） */}
      <section className="factory-a11y" aria-label="工厂对象清单">
        <h2>组织成员（DOM 等价入口）</h2>
        <p>{availabilityMessage(board.availability, board.message) || '全部流程职能区已按真实投影点亮。'}</p>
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
