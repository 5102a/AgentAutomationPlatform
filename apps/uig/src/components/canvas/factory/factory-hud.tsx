import { useMemo } from 'react';
import {
  ArrowUpRight,
  Factory,
  Network,
  Plus,
  RefreshCw,
  ShieldQuestion,
} from 'lucide-react';
import type { OfficeBoard, DistrictModel } from '../../../lib/projection.ts';
import { MAX_RENDERED_OFFICES } from '../../../lib/projection.ts';
import { routeUrl } from '../../../lib/routes.ts';
import { shortHash } from '../../../lib/format.ts';
import { QUALITY_LABEL, type FactoryQuality } from './factory-probe.ts';

/**
 * 悬浮毛玻璃 HUD。
 *
 * 四块，全部是真实入口（设计稿 §2.6 / §3.1 的 `HudLayer`）：
 *
 * | 位置 | 内容 |
 * | --- | --- |
 * | 左上 | 实时工厂胶囊：办公室数 / 团队数 / 活跃 Agent / PG 池水位 / 「更多 N 间」 |
 * | 右上 | 视角快切、一键切精准拓扑、画质档位、手动刷新全部街区、`+ 派发任务` |
 * | 左下 | **全对象 DOM 无障碍快选条**：五大街区 + 当前可见办公室（不变量 I2 的兑现） |
 * | 顶部 | 降级提示条（`off` 时说明已切到精准拓扑） |
 *
 * HUD 只读投影、只上抛事件——它不调用任何 SDK 方法，所以不会给页面加请求。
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
}: FactoryHudProps) {
  const visibleOffices = useMemo(() => board.offices.slice(0, MAX_RENDERED_OFFICES), [board.offices]);
  const teamCount = board.teamCount;
  const moreCount = board.hidden + Math.max(0, board.offices.length - MAX_RENDERED_OFFICES);

  return (
    <>
      {quality === 'off' && degradedReason ? (
        <div className="factory-degrade" role="status">
          <ShieldQuestion aria-hidden="true" size={14} />
          <span>{degradedReason}</span>
        </div>
      ) : null}

      {/* 左上：实时工厂胶囊 */}
      <section className="factory-pill factory-pill-tl" aria-label="工厂实时概览">
        <span className="factory-pill-brand">
          <Factory aria-hidden="true" size={13} />
          体素办公工厂
        </span>
        <dl className="factory-pill-metrics">
          <div>
            <dt>办公室</dt>
            <dd>{board.totalTasks}</dd>
          </div>
          <div>
            <dt>团队</dt>
            <dd>{teamCount}</dd>
          </div>
          <div>
            <dt>活跃 Agent</dt>
            <dd>{activeAgents}</dd>
          </div>
          <div>
            <dt>PG 池</dt>
            <dd>{poolLine}</dd>
          </div>
        </dl>
        {moreCount > 0 ? (
          <a className="factory-pill-more" href={routeUrl({ view: 'tasks' })}>
            更多 {moreCount} 间
            <ArrowUpRight aria-hidden="true" size={11} />
          </a>
        ) : null}
      </section>

      {/* 右上：视角 / 拓扑 / 画质 / 刷新 / 派发 */}
      <section className="factory-pill factory-pill-tr" aria-label="工厂控制台">
        <div className="factory-seg" role="group" aria-label="视角快切">
          {(
            [
              ['panorama', '全景'],
              ['offices', '办公区'],
              ['infra', '基础设施'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className="factory-seg-btn"
              data-active={viewPreset === value}
              aria-pressed={viewPreset === value}
              onClick={() => onViewPreset(value)}
            >
              {label}
            </button>
          ))}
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
            {reloading ? '刷新中…' : '刷新全部街区'}
          </button>
          <button type="button" className="factory-action is-primary" onClick={onDispatch}>
            <Plus aria-hidden="true" size={12} />
            派发任务
          </button>
        </div>
      </section>

      {/* 左下：全对象 DOM 无障碍快选条（不变量 I2） */}
      <nav className="factory-dock" aria-label="全对象快选条">
        <div className="factory-dock-group">
          <span className="factory-dock-label">基础设施</span>
          {districts.map(district => (
            <button
              key={district.id}
              type="button"
              className="factory-dock-item"
              data-tone={district.tone}
              data-state={district.state}
              data-active={selectedId === district.id}
              onClick={() => onFocusDistrict(district)}
            >
              <i aria-hidden="true" />
              {district.name}
            </button>
          ))}
        </div>
        <div className="factory-dock-group">
          <span className="factory-dock-label">
            办公室 · {visibleOffices.length}
            {moreCount > 0 ? ` / 另有 ${moreCount} 间未显示` : ''}
          </span>
          {visibleOffices.map(office => (
            <button
              key={office.id}
              type="button"
              className="factory-dock-item"
              data-tone={office.tone}
              data-team={office.isTeam}
              data-active={selectedId === office.id}
              title={`${office.title} · ${office.members.length} 人 · ${shortHash(office.taskId, 8)}`}
              onClick={() => onFocusOffice(office.id, office.taskId)}
            >
              <i aria-hidden="true" />
              {office.title}
            </button>
          ))}
          {visibleOffices.length === 0 ? (
            <span className="factory-dock-empty">暂无任务：派单后这里按任务树铺出办公室与工位。</span>
          ) : null}
        </div>
      </nav>
    </>
  );
}
