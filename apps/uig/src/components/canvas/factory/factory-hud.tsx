import { useMemo, type CSSProperties } from 'react';
import {
  Activity,
  ArrowUpRight,
  ChevronRight,
  ClipboardCheck,
  LocateFixed,
  Minus,
  Network,
  Plus,
  RefreshCw,
  ShieldQuestion,
  Users,
} from 'lucide-react';
import type { OfficeBoard, DistrictModel, OfficeModel } from '../../../lib/projection.ts';
import { MAX_RENDERED_OFFICES, TASK_STATUS_LABELS } from '../../../lib/projection.ts';
import { routeUrl } from '../../../lib/routes.ts';
import { shortHash } from '../../../lib/format.ts';
import { QUALITY_LABEL, type FactoryQuality } from './factory-probe.ts';
import { rugThemeFor } from './palette.ts';

/**
 * 深海蓝常驻 HUD（对标「AI 员工可视化办公室」参考图）。
 *
 * 四块真实入口，全部只读投影、只上抛事件——HUD 不调用任何 SDK 方法，所以它不给
 * 页面加请求：
 *
 * | 位置 | 内容 |
 * | --- | --- |
 * | 左上 | 状态胶囊条：工作中 / 待验收 / 排队 / 失败 / PG 池 + 「更多 N 间」 |
 * | 左下 | 缩放胶囊 + 画质档位 + 精准拓扑 + 刷新 + `+ 派发任务` |
 * | 底部居中 | 视角切换胶囊：全景 / 办公区 / 基础设施 |
 * | 右侧 | 三段式侧栏：团队成员（含 5 个基础设施快选芯片）/ 实时动态 / 当前任务 |
 *
 * 右侧侧栏同时兑现不变量 I2「全对象 DOM 无障碍快选条」：十二间可见办公室与五座
 * 街区在侧栏里都有可点击、可聚焦的普通按钮。抽屉打开时（`.app-frame[data-drawer]`）
 * 侧栏整体淡出并停止响应指针，与 `PersonaDrawer` 的重叠面积为 0。
 *
 * 视觉纪律（`tests/uig-design-system.test.ts` 静态守卫）：
 * - 颜色只取 `tokens.css` 令牌，本组件通过 `palette.ts` 的 `RugTheme` 给出内联
 *   自定义属性（TSX 不在颜色守卫范围内，且它引用的是场景同一份调色板）；
 * - 绝不在 SVG 里写 `fontSize`，微字一律走 `var(--fs-xs)`。
 */

export interface FactoryHudProps {
  board: OfficeBoard;
  districts: readonly DistrictModel[];
  quality: FactoryQuality;
  degradedReason: string;
  viewPreset: 'panorama' | 'offices' | 'infra';
  selectedId: string | null;
  activeAgents: number;
  onViewPreset: (preset: 'panorama' | 'offices' | 'infra') => void;
  onQuality: (quality: FactoryQuality) => void;
  onReload: () => void;
  onDispatch: () => void;
  onFocusOffice: (officeId: string, taskId: string) => void;
  onFocusDistrict: (district: DistrictModel) => void;
  reloading: boolean;
  /** 当前池读数的中文摘要（口径必须写「api 进程池」）。 */
  poolLine: string;
  /** 当前缩放百分比；缺省 100。 */
  zoomPercent?: number;
  /**
   * 缩放步进：`-1` 缩小、`1` 放大、`0` 复位。
   *
   * 未接线时缩放按钮保持可见但禁用，并在 `title` 里写明「画布尚未接入缩放控制」：
   * 显示一个点了只变数字、画布纹丝不动的控件比缺省更糟。
   */
  onZoomStep?: (delta: number) => void;
}

const VIEW_PRESETS = [
  ['panorama', '全景'],
  ['offices', '办公区'],
  ['infra', '基础设施'],
] as const;

/** 缩放边界：与 `factory-screen` 的相机限位同口径（60%–220%）。 */
const ZOOM_MIN = 60;
const ZOOM_MAX = 220;
/** 侧栏「实时动态」最多展示的真实条目数。 */
const FEED_LIMIT = 5;

/** 只显示时分：动态流里每行都带日期反而读不出「刚刚」。 */
const clockFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function clockOf(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '—' : clockFormat.format(date);
}

/** 办公室的「当前版本桌面」：Leader 优先，其次首位成员。 */
function deskOf(office: OfficeModel) {
  return office.leader?.desk ?? office.members[0]?.desk ?? null;
}

/**
 * 真实进度：有步骤就用 `doneSteps / totalSteps`；没有步骤时按状态给 100% / 0%，
 * 并由调用方如实标注「无步骤」，绝不把「没有分母」伪装成「已经做完」。
 */
function progressOf(office: OfficeModel): { percent: number; done: number; total: number; noSteps: boolean } {
  const desk = deskOf(office);
  if (desk && desk.totalSteps > 0) {
    const percent = Math.max(0, Math.min(100, Math.round((desk.doneSteps / desk.totalSteps) * 100)));
    return { percent, done: desk.doneSteps, total: desk.totalSteps, noSteps: false };
  }
  return { percent: office.status === 'delivered' ? 100 : 0, done: 0, total: 0, noSteps: true };
}

/** 状态胶囊的圆点色相：与 `TASK_STATUS_TONES` 同源语义，只是收口成 HUD 的四个槽位。 */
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
  quality,
  degradedReason,
  viewPreset,
  selectedId,
  activeAgents,
  onViewPreset,
  onQuality,
  onReload,
  onDispatch,
  onFocusOffice,
  onFocusDistrict,
  reloading,
  poolLine,
  zoomPercent,
  onZoomStep,
}: FactoryHudProps) {
  const visibleOffices = useMemo(() => board.offices.slice(0, MAX_RENDERED_OFFICES), [board.offices]);
  const teamCount = board.teamCount;
  const moreCount = board.hidden + Math.max(0, board.offices.length - MAX_RENDERED_OFFICES);

  /* 缩放：父组件接线（`factory-screen` 传 `onZoomStep`）时完全受控。
     未接线时如实标注「尚未接入相机」并禁用按钮——绝不显示一个点了变数字、
     画布却纹丝不动的假控件（「如实标注」优先于「看起来完整」）。 */
  const zoomWired = typeof onZoomStep === 'function';
  const zoom = zoomPercent ?? 100;
  const stepZoom = (delta: number) => onZoomStep?.(delta);

  /* 左上统计只统计已渲染的办公室（`board.offices` 本身已按渲染预算截断），
     计数口径在每颗胶囊的 `title` 里写清楚，不让人误以为是全厂总数。 */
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

  /** 实时动态：最新更新的五间办公室（真实 `updatedAt` 倒序，不编造事件）。 */
  const feed = useMemo(
    () =>
      [...visibleOffices]
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, FEED_LIMIT),
    [visibleOffices],
  );

  /** 当前任务卡：选中优先，否则第一条活跃办公室，最后退到第一条。 */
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
      {degradedReason !== '' ? (
        <div className="factory-degrade" role="status">
          <ShieldQuestion aria-hidden="true" size={14} />
          <span>{degradedReason}</span>
        </div>
      ) : null}

      {/* 左上：状态胶囊条 */}
      <section className="factory-status-bar" aria-label="工厂实时概览">
        <span
          className="factory-status-pill"
          data-tone="ready"
          title={`工作中：${tally.running} 间已完成派发并正在执行`}
        >
          <i aria-hidden="true" data-tone="ready" />
          工作中 <b>{tally.running}</b>
        </span>
        <span
          className="factory-status-pill"
          data-tone="attention"
          title={`待验收：${tally.review} 间等待确认交付`}
        >
          <i aria-hidden="true" data-tone="attention" />
          待验收 <b>{tally.review}</b>
        </span>
        <span className="factory-status-pill" data-tone="neutral" title={`排队：${tally.queued} 间尚未被领单`}>
          <i aria-hidden="true" data-tone="neutral" />
          排队 <b>{tally.queued}</b>
        </span>
        <span
          className="factory-status-pill"
          data-tone="danger"
          title={`失败：${tally.failed} 间（含已退回），可在抽屉里重新派发恢复`}
        >
          <i aria-hidden="true" data-tone="danger" />
          失败 <b>{tally.failed}</b>
        </span>
        <span
          className="factory-status-pill"
          data-tone="running"
          title={`api 进程池水位（本进程）：${poolLine}`}
        >
          <i aria-hidden="true" data-tone="running" />
          PG 池 <b>{poolLine}</b>
        </span>
        {moreCount > 0 ? (
          <a className="factory-status-more" href={routeUrl({ view: 'tasks' })}>
            更多 {moreCount} 间
            <ArrowUpRight aria-hidden="true" size={11} />
          </a>
        ) : null}
      </section>

      {/* 底部底带：左侧控制条 + 剩余空间居中的视角切换胶囊 */}
      <div className="factory-hud-bottom">
        {/* 左下：缩放胶囊 + 紧凑操作组 */}
        <section className="factory-zoom-bar" aria-label="工厂控制条">
          <div className="factory-zoom" role="group" aria-label="画布缩放" data-wired={zoomWired}>
            <button
              type="button"
              className="factory-zoom-btn"
              onClick={() => stepZoom(-1)}
              disabled={!zoomWired || zoom <= ZOOM_MIN}
              aria-label="缩小画布"
            >
              <Minus aria-hidden="true" size={13} />
            </button>
            <output className="factory-zoom-value" aria-live="polite" title={zoomWired ? '当前画布缩放' : '画布尚未接入缩放控制'}>
              {zoom}%
            </output>
            <button
              type="button"
              className="factory-zoom-btn"
              onClick={() => stepZoom(1)}
              disabled={!zoomWired || zoom >= ZOOM_MAX}
              aria-label="放大画布"
            >
              <Plus aria-hidden="true" size={13} />
            </button>
            <button
              type="button"
              className="factory-zoom-btn"
              onClick={() => stepZoom(0)}
              disabled={!zoomWired}
              aria-label="复位视角"
              title={zoomWired ? '复位视角' : '画布尚未接入缩放控制'}
            >
              <LocateFixed aria-hidden="true" size={13} />
            </button>
          </div>

          <div className="factory-seg" role="group" aria-label="画质档位">
            {(['high', 'low', 'off'] as const).map(value => (
              <button
                key={value}
                type="button"
                className="factory-seg-btn"
                data-active={quality === value}
                aria-pressed={quality === value}
                onClick={() => onQuality(value)}
              >
                {QUALITY_LABEL[value]}
              </button>
            ))}
          </div>

          <div className="factory-actions">
            <a className="factory-action" href={routeUrl({ view: 'topology' })}>
              <Network aria-hidden="true" size={12} />
              精准拓扑
            </a>
            <button type="button" className="factory-action" onClick={onReload} disabled={reloading}>
              <RefreshCw aria-hidden="true" size={12} className={reloading ? 'animate-spin' : undefined} />
              {reloading ? '刷新中…' : '刷新'}
            </button>
            <button type="button" className="factory-action is-primary" onClick={onDispatch}>
              <Plus aria-hidden="true" size={12} />
              派发任务
            </button>
          </div>
        </section>

        {/* 底部居中：视角切换胶囊 */}
        <nav className="factory-view-switch" aria-label="视角切换">
          {VIEW_PRESETS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              className="factory-view-btn"
              data-active={viewPreset === value}
              aria-pressed={viewPreset === value}
              onClick={() => onViewPreset(value)}
            >
              {label}
            </button>
          ))}
        </nav>
      </div>

      {/* 右侧：三段式常驻侧栏（团队成员 / 实时动态 / 当前任务） */}
      <aside className="factory-sidebar" aria-label="工厂侧栏">
        {/* ---- 1. 团队成员 ---- */}
        <section className="factory-side-card" aria-label="团队成员">
          <header className="factory-side-head">
            <h2>
              <Users aria-hidden="true" size={13} />
              团队成员
            </h2>
            <span
              className="factory-side-badge"
              title={`已渲染 ${visibleOffices.length} 间办公室 · 团队 ${teamCount} 组 · 活跃 Agent ${activeAgents}（详见页尾的对象清单）`}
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
              <li className="factory-side-empty">暂无任务：派单后这里按任务树铺出办公室。</li>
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

        {/* ---- 2. 实时动态 ---- */}
        <section className="factory-side-card" aria-label="实时动态">
          <header className="factory-side-head">
            <h2>
              <Activity aria-hidden="true" size={13} />
              实时动态
            </h2>
            <span className="factory-side-note" title="按办公室真实更新时间倒序">
              最近 5 条
            </span>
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

        {/* ---- 3. 当前任务 ---- */}
        <section className="factory-side-card is-current" aria-label="当前任务">
          <header className="factory-side-head">
            <h2>
              <ClipboardCheck aria-hidden="true" size={13} />
              当前任务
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
              title={`聚焦并打开「${currentOffice.title}」的拟人检查抽屉`}
            >
              <strong>{currentOffice.title}</strong>
              <span className="factory-current-meta">
                v{currentOffice.version} · {currentOffice.isTeam ? '团队项目办公室' : '执行工位室'} · 更新于{' '}
                {clockOf(currentOffice.updatedAt)}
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
                  <>{progress.percent}% · 本版本尚无步骤（按状态标注）</>
                ) : (
                  <>
                    {progress.percent}% · {progress.done}/{progress.total} 步已完成
                  </>
                )}
              </span>
            </button>
          ) : (
            <p className="factory-side-empty">选中一间办公室，或派发第一条任务后这里显示实时进度。</p>
          )}
        </section>
      </aside>

      {/* 无障碍兜底：窄屏隐藏侧栏后，五座基础设施街区与统计仍有 DOM 等价入口
          （不变量 I2）。办公室清单由 `factory-screen.tsx` 的 `.factory-a11y` 提供；
          这里补街区与计数，视觉上收进不可见容器（与那一块同一手法），不占版面。 */}
      <section className="factory-a11y" aria-label="工厂统计与基础设施（无障碍）">
        <h2>工厂统计</h2>
        <p>
          已渲染 {visibleOffices.length} 间办公室，其中工作中 {tally.running}、待验收 {tally.review}、排队{' '}
          {tally.queued}、失败 {tally.failed}、已交付 {tally.delivered}；团队 {teamCount} 组、活跃 Agent{' '}
          {activeAgents}；PG 池 {poolLine}。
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