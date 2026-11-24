import { useMemo, type CSSProperties } from 'react';
import {
  Activity,
  ArrowUpRight,
  ChevronRight,
  ClipboardCheck,
  GitFork,
  LocateFixed,
  Minus,
  Network,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  RefreshCw,
  Users,
} from 'lucide-react';
import type { OfficeBoard, DistrictModel, OfficeModel } from '../../../lib/projection.ts';
import { MAX_RENDERED_OFFICES, TASK_STATUS_LABELS } from '../../../lib/projection.ts';
import { routeUrl } from '../../../lib/routes.ts';
import { shortHash } from '../../../lib/format.ts';
import { rugThemeFor } from './palette.ts';
import type { StageStatusFilter } from './isometric-office.tsx';

/**
 * 极简悬浮 HUD + 按需滑出右侧组织抽屉。
 *
 * 原则：
 * - 状态全站单一入口：PG 池 / 版本号已在顶栏并排展示，此处绝不重复；
 * - 左上仅留 4 颗可点击状态筛选胶囊；右上为流程动线开关与组织抽屉开关；
 * - 底部为单行简洁居中双态切换（全局俯视 / 聚焦成员）+ 轻量缩放与拓扑直达；
 * - 右侧三段式组织抽屉默认收起，释放 ~87% 纯净画布面积，点击再平滑滑出。
 */

export interface FactoryHudProps {
  board: OfficeBoard;
  districts: readonly DistrictModel[];
  viewMode: 'panorama' | 'follow';
  statusFilter: StageStatusFilter;
  showFlowLines: boolean;
  sidebarOpen: boolean;
  selectedId: string | null;
  activeAgents: number;
  onViewMode: (mode: 'panorama' | 'follow') => void;
  onStatusFilter: (filter: StageStatusFilter) => void;
  onToggleFlowLines: () => void;
  onToggleSidebar: () => void;
  onReload: () => void;
  onFocusOffice: (officeId: string, taskId: string) => void;
  onFocusDistrict: (district: DistrictModel) => void;
  reloading: boolean;
  zoomPercent: number;
  onZoomStep: (delta: number) => void;
}

const VIEW_MODES = [
  ['panorama', '全局俯视'],
  ['follow', '聚焦成员'],
] as const;

const ZOOM_MIN = 75;
const ZOOM_MAX = 185;
const FEED_LIMIT = 3;

const clockFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function clockOf(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '—' : clockFormat.format(date);
}

function deskOf(office: OfficeModel) {
  return office.leader?.desk ?? office.members[0]?.desk ?? null;
}

function progressOf(office: OfficeModel): { percent: number; done: number; total: number; noSteps: boolean } {
  const desk = deskOf(office);
  if (desk && desk.totalSteps > 0) {
    const percent = Math.max(0, Math.min(100, Math.round((desk.doneSteps / desk.totalSteps) * 100)));
    return { percent, done: desk.doneSteps, total: desk.totalSteps, noSteps: false };
  }
  return { percent: office.status === 'delivered' ? 100 : 0, done: 0, total: 0, noSteps: true };
}

function statusTone(office: OfficeModel): 'running' | 'attention' | 'neutral' | 'danger' | 'ready' {
  switch (office.status) {
    case 'running':
      return 'running';
    case 'review':
      return 'attention';
    case 'queued':
      return 'neutral';
    case 'delivered':
      return 'ready';
    case 'rejected':
    case 'failed':
      return 'danger';
  }
}

export function FactoryHud({
  board,
  districts,
  viewMode,
  statusFilter,
  showFlowLines,
  sidebarOpen,
  selectedId,
  activeAgents,
  onViewMode,
  onStatusFilter,
  onToggleFlowLines,
  onToggleSidebar,
  onReload,
  onFocusOffice,
  onFocusDistrict,
  reloading,
  zoomPercent,
  onZoomStep,
}: FactoryHudProps) {
  const visibleOffices = useMemo(() => board.offices.slice(0, MAX_RENDERED_OFFICES), [board.offices]);
  const teamCount = board.teamCount;
  const moreCount = board.hidden + Math.max(0, board.offices.length - MAX_RENDERED_OFFICES);

  const tally = useMemo(() => {
    let running = 0;
    let review = 0;
    let queued = 0;
    let failed = 0;
    let delivered = 0;
    for (const office of visibleOffices) {
      switch (office.status) {
        case 'running':
          running += 1;
          break;
        case 'review':
          review += 1;
          break;
        case 'queued':
          queued += 1;
          break;
        case 'failed':
        case 'rejected':
          failed += 1;
          break;
        case 'delivered':
          delivered += 1;
          break;
      }
    }
    return { running, review, queued, failed, delivered };
  }, [visibleOffices]);

  const feed = useMemo(
    () =>
      [...visibleOffices]
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, FEED_LIMIT),
    [visibleOffices],
  );

  const currentOffice = useMemo(() => {
    const selected = selectedId ? visibleOffices.find(office => office.id === selectedId) : undefined;
    if (selected) return selected;
    return (
      visibleOffices.find(office => office.status === 'running' || office.status === 'review') ??
      feed[0] ??
      null
    );
  }, [selectedId, visibleOffices, feed]);

  const progress = currentOffice ? progressOf(currentOffice) : null;

  return (
    <>
      {/* 左上：极简可筛选状态胶囊（不重复展示顶栏已有遥测） */}
      <section className="factory-status-bar" aria-label="组织实时筛选">
        <button
          type="button"
          className="factory-status-pill is-interactive"
          data-active={statusFilter === 'all'}
          onClick={() => onStatusFilter('all')}
          title="显示全部 6 个流程职能区"
        >
          全部 <b>{visibleOffices.length}</b>
        </button>
        <button
          type="button"
          className="factory-status-pill is-interactive"
          data-tone="ready"
          data-active={statusFilter === 'running'}
          onClick={() => onStatusFilter(statusFilter === 'running' ? 'all' : 'running')}
          title={`工作中：${tally.running} 项正在执行`}
        >
          <i aria-hidden="true" data-tone="ready" />
          工作中 <b>{tally.running}</b>
        </button>
        <button
          type="button"
          className="factory-status-pill is-interactive"
          data-tone="attention"
          data-active={statusFilter === 'review'}
          onClick={() => onStatusFilter(statusFilter === 'review' ? 'all' : 'review')}
          title={`待拍板：${tally.review} 项等待验收`}
        >
          <i aria-hidden="true" data-tone="attention" />
          待拍板 <b>{tally.review}</b>
        </button>
        <button
          type="button"
          className="factory-status-pill is-interactive"
          data-tone="neutral"
          data-active={statusFilter === 'queued'}
          onClick={() => onStatusFilter(statusFilter === 'queued' ? 'all' : 'queued')}
          title={`排队/待命：${tally.queued} 项排队中`}
        >
          <i aria-hidden="true" data-tone="neutral" />
          排队 <b>{tally.queued}</b>
        </button>
        {tally.failed > 0 ? (
          <button
            type="button"
            className="factory-status-pill is-interactive"
            data-tone="danger"
            data-active={statusFilter === 'failed'}
            onClick={() => onStatusFilter(statusFilter === 'failed' ? 'all' : 'failed')}
            title={`异常/失败：${tally.failed} 项，点击聚焦查看`}
          >
            <i aria-hidden="true" data-tone="danger" />
            异常 <b>{tally.failed}</b>
          </button>
        ) : null}
        {moreCount > 0 ? (
          <a className="factory-status-more" href={routeUrl({ view: 'tasks' })}>
            任务清单 {visibleOffices.length + moreCount}
            <ArrowUpRight aria-hidden="true" size={11} />
          </a>
        ) : null}
      </section>

      {/* 右上：流程动线开关 + 组织详情抽屉开关 */}
      <div className="factory-top-right">
        <button
          type="button"
          className="factory-action"
          data-active={showFlowLines}
          aria-pressed={showFlowLines}
          onClick={onToggleFlowLines}
          title="显示或隐藏部门之间的业务流转箭头"
        >
          <GitFork aria-hidden="true" size={12} />
          流程动线
        </button>
        <button
          type="button"
          className="factory-action factory-drawer-toggle"
          data-active={sidebarOpen}
          aria-expanded={sidebarOpen}
          onClick={onToggleSidebar}
          title={sidebarOpen ? '收起右侧组织与任务抽屉' : '展开右侧组织与任务抽屉'}
        >
          {sidebarOpen ? <PanelRightClose aria-hidden="true" size={13} /> : <PanelRightOpen aria-hidden="true" size={13} />}
          组织抽屉
        </button>
      </div>

      {/* 底部精简控制带：左侧缩放与快捷跳转 + 居中双态视角 */}
      <div className="factory-hud-bottom">
        <section className="factory-zoom-bar" aria-label="画布控制">
          <div className="factory-zoom" role="group" aria-label="画布缩放" data-wired="true">
            <button
              type="button"
              className="factory-zoom-btn"
              onClick={() => onZoomStep(-1)}
              disabled={zoomPercent <= ZOOM_MIN}
              aria-label="缩小画布"
            >
              <Minus aria-hidden="true" size={13} />
            </button>
            <output className="factory-zoom-value" aria-live="polite" title="当前画布缩放比例">
              {zoomPercent}%
            </output>
            <button
              type="button"
              className="factory-zoom-btn"
              onClick={() => onZoomStep(1)}
              disabled={zoomPercent >= ZOOM_MAX}
              aria-label="放大画布"
            >
              <Plus aria-hidden="true" size={13} />
            </button>
            <button
              type="button"
              className="factory-zoom-btn"
              onClick={() => onZoomStep(0)}
              aria-label="复位视角"
              title="复位到全局俯视 100%"
            >
              <LocateFixed aria-hidden="true" size={13} />
            </button>
          </div>

          <div className="factory-actions">
            <a className="factory-action" href={routeUrl({ view: 'topology' })}>
              <Network aria-hidden="true" size={12} />
              架构拓扑
            </a>
            <button type="button" className="factory-action" onClick={onReload} disabled={reloading}>
              <RefreshCw aria-hidden="true" size={12} className={reloading ? 'animate-spin' : undefined} />
              {reloading ? '刷新中…' : '刷新'}
            </button>
          </div>
        </section>

        <nav className="factory-view-switch" aria-label="视角切换">
          {VIEW_MODES.map(([value, label]) => (
            <button
              key={value}
              type="button"
              className="factory-view-btn"
              data-active={viewMode === value}
              aria-pressed={viewMode === value}
              onClick={() => onViewMode(value)}
            >
              {label}
            </button>
          ))}
        </nav>
      </div>

      {/* 右侧按需滑出组织抽屉（默认收起释放满屏，点击右上按钮滑出） */}
      <aside className="factory-sidebar" data-open={sidebarOpen} aria-label="组织与任务抽屉" aria-hidden={!sidebarOpen}>
        <section className="factory-side-card" aria-label="在岗成员">
          <header className="factory-side-head">
            <h2>
              <Users aria-hidden="true" size={13} />
              在岗成员
            </h2>
            <span
              className="factory-side-badge"
              title={`已展示 ${visibleOffices.length} 个工位 · 团队 ${teamCount} 组 · 活跃 Agent ${activeAgents}`}
            >
              {visibleOffices.length}
            </span>
          </header>

          <ul className="factory-team-list" data-factory-team-list>
            {visibleOffices.map(office => {
              const theme = rugThemeFor(office.id, office.isTeam);
              const tone = statusTone(office);
              return (
                <li key={office.id}>
                  <button
                    type="button"
                    className="factory-team-row"
                    data-active={selectedId === office.id}
                    data-team={office.isTeam}
                    title={`${office.title} · ${office.members.length} 人 · ${shortHash(office.taskId, 8)}`}
                    onClick={() => onFocusOffice(office.id, office.taskId)}
                  >
                    <span
                      className="factory-avatar"
                      aria-hidden="true"
                      style={
                        {
                          '--avatar-edge': theme.border,
                          '--avatar-bottom': theme.fill,
                          '--avatar-face': theme.hair,
                        } as CSSProperties
                      }
                    />
                    <span className="factory-team-main">
                      <strong>{office.title}</strong>
                      <small>
                        <i aria-hidden="true" data-tone={tone} />
                        {TASK_STATUS_LABELS[office.status]}
                        <em>{office.isTeam ? '团队' : '工位'} · v{office.version}</em>
                      </small>
                    </span>
                    <ChevronRight aria-hidden="true" size={13} className="factory-team-chevron" />
                  </button>
                </li>
              );
            })}
            {visibleOffices.length === 0 ? (
              <li className="factory-side-empty">暂无任务：派单后将在对应流程部门点亮工位。</li>
            ) : null}
          </ul>

          <footer className="factory-district-chips" aria-label="基础设施快选">
            <span className="factory-side-label">基础设施</span>
            <div className="factory-district-chip-row">
              {districts.map(district => (
                <button
                  key={district.id}
                  type="button"
                  className="factory-district-chip"
                  data-tone={district.tone}
                  data-state={district.state}
                  data-active={selectedId === district.id}
                  title={`${district.name} · ${district.role}`}
                  onClick={() => onFocusDistrict(district)}
                >
                  <i aria-hidden="true" />
                  {district.name}
                </button>
              ))}
            </div>
          </footer>
        </section>

        <section className="factory-side-card" aria-label="实时动态">
          <header className="factory-side-head">
            <h2>
              <Activity aria-hidden="true" size={13} />
              实时动态
            </h2>
            <span className="factory-side-note">最近 3 条</span>
          </header>
          <ol className="factory-feed" data-factory-feed>
            {feed.map(office => (
              <li key={office.id}>
                <time dateTime={office.updatedAt}>{clockOf(office.updatedAt)}</time>
                <span className="factory-feed-main">
                  <strong>{office.title}</strong>
                  <small>{TASK_STATUS_LABELS[office.status]}</small>
                </span>
              </li>
            ))}
            {feed.length === 0 ? <li className="factory-side-empty">还没有可读的动态。</li> : null}
          </ol>
        </section>

        <section className="factory-side-card is-current" aria-label="当前聚焦">
          <header className="factory-side-head">
            <h2>
              <ClipboardCheck aria-hidden="true" size={13} />
              当前聚焦
            </h2>
            {currentOffice ? (
              <span className="factory-status-pill is-compact" data-tone={statusTone(currentOffice)}>
                <i aria-hidden="true" data-tone={statusTone(currentOffice)} />
                {TASK_STATUS_LABELS[currentOffice.status]}
              </span>
            ) : null}
          </header>

          {currentOffice && progress ? (
            <button
              type="button"
              className="factory-current"
              onClick={() => onFocusOffice(currentOffice.id, currentOffice.taskId)}
              title={`聚焦并打开「${currentOffice.title}」详情`}
            >
              <strong>{currentOffice.title}</strong>
              <span className="factory-current-meta">
                v{currentOffice.version} · {currentOffice.isTeam ? '编排团队' : '执行工位'} · {clockOf(currentOffice.updatedAt)}
              </span>
              <span
                className="factory-progress"
                role="progressbar"
                aria-valuenow={progress.percent}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label="当前版本步骤进度"
                data-honest={progress.noSteps ? 'true' : 'false'}
              >
                <span style={{ inlineSize: `${progress.percent}%` } as CSSProperties} />
              </span>
              <span className="factory-progress-label">
                {progress.noSteps ? (
                  <>{progress.percent}% · 按状态标注</>
                ) : (
                  <>
                    {progress.percent}% · {progress.done}/{progress.total} 步已完成
                  </>
                )}
              </span>
            </button>
          ) : (
            <p className="factory-side-empty">点击画布中任意成员或部门查看实时进度。</p>
          )}
        </section>
      </aside>

      {/* 无障碍兜底 */}
      <section className="factory-a11y" aria-label="组织统计与基础设施（无障碍）">
        <h2>组织统计</h2>
        <p>
          已展示 {visibleOffices.length} 个工位，其中工作中 {tally.running}、待拍板 {tally.review}、排队{' '}
          {tally.queued}、异常 {tally.failed}、已交付 {tally.delivered}；团队 {teamCount} 组、活跃 Agent {activeAgents}。
        </p>
        <h2>基础设施</h2>
        <ul>
          {districts.map(district => (
            <li key={district.id}>
              <button type="button" onClick={() => onFocusDistrict(district)}>
                {district.name} · {district.role} · {district.state}
              </button>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
