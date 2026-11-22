import { Users } from 'lucide-react';
import type { OfficeModel, PersonaTarget } from '../../lib/projection.ts';
import { shortHash } from '../../lib/format.ts';
import { Button } from '../ui/button.tsx';
import { useAppStore } from '../../lib/store.ts';
import { OfficeCard, DistrictCard } from './office-card.tsx';
import { usePersonaSources } from './persona-provider.tsx';

/**
 * 拟人团队预览面板：办公室 / 街区在 DOM 里的等价入口。
 *
 * 为什么要有它（设计稿 §1.3 I2）：画布上的任何可点对象在 DOM 里都必须有等价入口，
 * 否则「只在 2.5D 里才看得到的状态」就是画布独占的真相。这里把投影结果铺成
 * 可点击的卡片，点击后滑出同一个 `PersonaDrawer`。
 *
 * 数据全部来自 `PersonaProvider` 的共享快照：本组件**不发起任何请求**，折叠态
 * 与展开态都不给页面加新的网络流量。
 */

function useInspectors() {
  const selectEntity = useAppStore(state => state.selectEntity);
  const setTaskId = useAppStore(state => state.setTaskId);
  const inspectOffice = (office: OfficeModel) =>
    selectEntity({ kind: 'office', id: office.id, taskId: office.taskId });
  const inspectAgent = (office: OfficeModel, agent: OfficeModel['members'][number]) =>
    selectEntity({ kind: 'agent', id: agent.id, taskId: office.taskId });
  const inspectDesk = (office: OfficeModel, agent: OfficeModel['members'][number]) =>
    selectEntity({ kind: 'desk', id: agent.desk.id, taskId: office.taskId });
  const openTask = (taskId: string) => {
    setTaskId(taskId);
    const params = new URLSearchParams(location.search);
    params.set('view', 'tasks');
    params.set('task', taskId);
    history.pushState(null, '', `/?${params.toString()}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  };
  return { inspectOffice, inspectAgent, inspectDesk, openTask, selectEntity };
}

export interface OfficePreviewPanelProps {
  /** 只展示这些办公室（不传则展示全部到渲染预算）。 */
  onlyTaskId?: string | null;
  title?: string;
  className?: string;
}

/** 办公室大盘：每间任务办公室一张卡（团队办公室带金冠 Leader 与大组 / 小组）。 */
export function OfficePreviewPanel({ onlyTaskId = null, title = '拟人团队办公室', className }: OfficePreviewPanelProps) {
  const { board } = usePersonaSources();
  const { inspectOffice, inspectAgent, inspectDesk, openTask } = useInspectors();
  const selected = useAppStore(state => state.selectedEntity?.id ?? null);

  const offices = onlyTaskId ? board.offices.filter(office => office.taskId === onlyTaskId) : board.offices;

  return (
    <section className={className} aria-label={title} data-persona-board>
      <header className="persona-board-head">
        <div>
          <h2>
            <Users aria-hidden="true" size={14} className="mr-1.5 inline text-cyan-300" />
            {title}
          </h2>
          <div className="mini-label">
            一项任务 = 一间办公室；Leader 戴金冠，大组 / 小组按真实 `needs` 分波。
            {board.hidden > 0 ? ` 同屏最多 ${board.offices.length} 间，另有 ${board.hidden} 间未在此展开。` : ''}
          </div>
        </div>
        <span className="persona-board-badge">{board.offices.length} 间 · 团队 {board.teamCount}</span>
      </header>

      {offices.length === 0 ? (
        <p className="muted">暂无任务：派单后这里按任务树自动铺出办公室与工位。</p>
      ) : (
        <div className="persona-office-grid">
          {offices.map(office => (
            <OfficeCard
              key={office.id}
              office={office}
              selectedId={selected}
              onInspectOffice={inspectOffice}
              onInspectAgent={inspectAgent}
              onInspectDesk={inspectDesk}
              onOpenTask={openTask}
            />
          ))}
        </div>
      )}
    </section>
  );
}

export interface DistrictPreviewPanelProps {
  /** 只看这一个街区（详情页 / 视图内嵌时用）。 */
  only?: 'dispatch' | 'pg' | 'workshop' | 'preview' | 'gates';
  title?: string;
  className?: string;
}

/** 公共基础设施街区：分诊 / 调度中控 / 机房工坊 / 预览 / 门禁发布港。 */
export function DistrictPreviewPanel({ only, title = '平台基础设施街区', className }: DistrictPreviewPanelProps) {
  const { districts } = usePersonaSources();
  const { selectEntity } = useInspectors();
  const list = only ? districts.list.filter(district => district.id === only) : districts.list;

  return (
    <section className={className} aria-label={title} data-persona-districts>
      <header className="persona-board-head">
        <h2>{title}</h2>
        <span className="persona-board-badge">{list.length} 个街区</span>
      </header>
      <div className="persona-district-grid">
        {list.map(district => (
          <DistrictCard
            key={district.id}
            district={district}
            onInspect={item => selectEntity({ kind: 'district', id: item.id, districtId: item.id })}
          />
        ))}
      </div>
    </section>
  );
}

/**
 * 派单区的「拟人团队预览入口」。
 *
 * 派单表单旁的一个轻量入口：点开滑出当前选中 / 最新任务的团队办公室，让操作员在
 * 派单前先看清团队拓扑。没有任务时它只解释规则，不给假数据。
 */
export function PersonaPreviewEntry({ taskId }: { taskId: string | null }) {
  const { board } = usePersonaSources();
  const { selectEntity } = useInspectors();
  const office = board.offices.find(item => item.taskId === taskId) ?? board.offices[0] ?? null;

  if (!office) {
    return (
      <Button type="button" variant="subtle" size="sm" className="full" disabled>
        <Users aria-hidden="true" size={13} />
        拟人团队预览（暂无任务）
      </Button>
    );
  }

  return (
    <Button
      type="button"
      variant="subtle"
      size="sm"
      className="full"
      data-persona-entry="team-preview"
      onClick={() => selectEntity({ kind: 'office', id: office.id, taskId: office.taskId })}
    >
      <Users aria-hidden="true" size={13} />
      查看拟人团队 · {office.members.length} 人
      <span className="persona-entry-sha">{shortHash(office.taskId, 6)}</span>
    </Button>
  );
}

/** 供其它模块构造实体目标。 */
export function officeTarget(office: OfficeModel): PersonaTarget {
  return { kind: 'office', id: office.id, taskId: office.taskId };
}
