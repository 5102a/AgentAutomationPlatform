import { ChevronRight, Crown, DoorOpen, Link2, ScrollText, Users } from 'lucide-react';
import type {
  AgentModel,
  DeskModel,
  DistrictModel,
  DistrictState,
  LinkModel,
  OfficeModel,
  SquadModel,
  Tone,
} from '../../lib/projection.ts';
import { availabilityMessage, stepLabel } from '../../lib/projection.ts';
import { shortHash } from '../../lib/format.ts';
import { cn } from '../ui/cn.ts';
import { PersonaFigure } from './persona-figure.tsx';

/**
 * 办公室卡片（DOM 投影）。
 *
 * 这是「画布层不进断言路径」的兑现方式：每间任务办公室、每个小人、每张桌、每个公共
 * 街区在 DOM 里都有一份等价入口，点击后滑出同一个拟人检查抽屉。
 *
 * 冻结契约相关：这里的属性**全部**是新的 `data-persona-*`，绝不复用
 * `tests/browser.e2e.ts` 里冻结的 `data-testid`。多渲染一份 `worker-row` /
 * `dev-track-row` 会让那边的 `count()` 断言当场失败。
 */

const TONE_TEXT: Record<Tone, string> = {
  ready: 'var(--state-ready-fg)',
  running: 'var(--state-running-fg)',
  attention: 'var(--state-attention-fg)',
  danger: 'var(--state-danger-fg)',
  neutral: 'var(--ink-200)',
  muted: 'var(--ink-400)',
};

/**
 * 桌面进度。
 *
 * `onInspect` 存在时整块桌面（进度条 + 计数）本身是一个可点入口：它投影的是
 * 「办公桌」这个实体，与「成员小人」是两个不同的可检查对象（设计稿 §2.5 的四种
 * 实体类型之一）。没有 `onInspect` 时（例如抽屉里）只读展示。
 */
export function DeskGauge({
  desk,
  compact = false,
  onInspect,
}: {
  desk: DeskModel;
  compact?: boolean;
  onInspect?: () => void;
}) {
  const percent = desk.totalSteps > 0 ? Math.round((desk.doneSteps / desk.totalSteps) * 100) : 0;
  const body = (
    <>
      <span className="persona-desk-bar" role="img" aria-label={`步骤进度 ${desk.doneSteps} / ${desk.totalSteps}`}>
        <span style={{ inlineSize: `${percent}%` }} data-tone={desk.status} />
      </span>
      <span className="persona-desk-meta">
        <span className="persona-desk-count">
          {desk.totalSteps > 0 ? `${desk.doneSteps} / ${desk.totalSteps} 步` : '无步骤'}
        </span>
        {desk.currentStepKey ? (
          <span className="persona-desk-step" title={desk.currentStepKey}>
            {desk.currentStepLabel}
            {desk.currentStepStatus === 'running' ? ' · 执行中' : desk.currentStepStatus === 'failed' ? ' · 失败' : ''}
          </span>
        ) : null}
        {desk.artifactBlocks > 0 ? <span className="persona-desk-artifacts">{desk.artifactBlocks} 块产物</span> : null}
      </span>
      {!compact && desk.error ? <p className="persona-desk-error">{desk.error}</p> : null}
    </>
  );

  if (!onInspect) {
    return (
      <div className={cn('persona-desk', compact && 'is-compact')} data-desk-id={desk.id}>
        {body}
      </div>
    );
  }

  return (
    <button
      type="button"
      className={cn('persona-desk is-clickable', compact && 'is-compact')}
      data-desk-id={desk.id}
      data-persona-kind="desk"
      data-persona-id={desk.id}
      data-persona-task={desk.taskId}
      onClick={onInspect}
      title={`检查办公桌：${desk.title} · v${desk.version}`}
    >
      {body}
    </button>
  );
}

function LinkLegend({ links }: { links: readonly LinkModel[] }) {
  if (links.length === 0) return null;
  const counts = new Map<string, number>();
  for (const link of links) counts.set(link.state, (counts.get(link.state) ?? 0) + 1);
  const label: Record<LinkModel['state'], string> = {
    idle: '待命线束',
    active: '流动中',
    blocked: '断线',
    truncated: '受控截断',
  };
  return (
    <span className="persona-links" aria-label="依赖线束">
      <Link2 aria-hidden="true" size={12} />
      {[...counts.entries()].map(([state, count]) => (
        <span key={state} className="persona-link-chip" data-link-state={state}>
          {label[state as LinkModel['state']]} {count}
        </span>
      ))}
    </span>
  );
}

/**
 * 成员小人 + 工位桌。
 *
 * 外层是 `<div>` 而不是 `<button>`：小人（`agent`）与办公桌（`desk`）是两个不同的
 * 可检查实体，各自需要自己的按钮。把按钮嵌套进按钮会产生非法 DOM 结构，React 会在
 * 控制台报 `validateDOMNesting` 警告——而 `tests/browser.e2e.ts` 对 console.error
 * 零容忍。所以这里并列放两个按钮。
 */
function MemberChip({
  agent,
  onInspect,
  onInspectDesk,
  selected,
}: {
  agent: AgentModel;
  onInspect: (agent: AgentModel) => void;
  onInspectDesk: (agent: AgentModel) => void;
  selected: boolean;
}) {
  return (
    <div className="persona-member" data-persona-tier={agent.tier} data-persona-mood={agent.mood}>
      <button
        type="button"
        className={cn('persona-member-hit', selected && 'is-selected')}
        data-persona-kind="agent"
        data-persona-id={agent.id}
        data-persona-task={agent.taskId}
        data-persona-tier={agent.tier}
        data-persona-mood={agent.mood}
        onClick={() => onInspect(agent)}
        title={`检查成员：${agent.name} · v${agent.version}`}
      >
        <PersonaFigure
          tone={agent.bubble?.tone ?? (agent.status === 'delivered' ? 'ready' : 'neutral')}
          mood={agent.mood}
          isLeader={agent.isLeader}
          badge={agent.taskId.slice(0, 4)}
          size={34}
        />
        <span className="persona-member-main">
          <span className="persona-member-name">
            {agent.isLeader ? <Crown aria-hidden="true" size={11} className="persona-crown-icon" /> : null}
            {agent.name}
          </span>
          <span className="persona-member-meta">
            v{agent.version}
            {agent.delegationKey ? ` · ${agent.delegationKey.replace(/^lead:[^:]+:v\d+:/, '')}` : ''}
          </span>
        </span>
      </button>
      <div className="persona-member-side">
        {agent.bubble ? (
          <span className="persona-bubble" data-tone={agent.bubble.tone} data-glowing={agent.bubble.glowing}>
            {agent.bubble.label}
          </span>
        ) : null}
        {agent.hiddenChildren > 0 ? (
          <span className="persona-hidden" title="更深层成员未展开">
            +{agent.hiddenChildren}
          </span>
        ) : null}
      </div>
      <DeskGauge desk={agent.desk} compact onInspect={() => onInspectDesk(agent)} />
    </div>
  );
}

function SquadRow({
  squad,
  onInspectMember,
  onInspectDesk,
  selectedId,
}: {
  squad: SquadModel;
  onInspectMember: (agent: AgentModel) => void;
  onInspectDesk: (agent: AgentModel) => void;
  selectedId: string | null;
}) {
  return (
    <div className="persona-squad" data-persona-squad={squad.id} data-tier={squad.tier} data-layer={squad.layer}>
      <span className="persona-squad-label">{squad.title}</span>
      <div className="persona-squad-rows">
        {squad.agents.map(agent => (
          <div key={agent.id} className="persona-squad-agent">
            <MemberChip
              agent={agent}
              onInspect={onInspectMember}
              onInspectDesk={onInspectDesk}
              selected={selectedId === agent.id}
            />
            {agent.children.length > 0 ? (
              <div className="persona-subteams">
                {agent.children.map(child => (
                  <SquadRow
                    key={child.id}
                    squad={child}
                    onInspectMember={onInspectMember}
                    onInspectDesk={onInspectDesk}
                    selectedId={selectedId}
                  />
                ))}
              </div>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}

export interface OfficeCardProps {
  office: OfficeModel;
  selectedId: string | null;
  onInspectOffice: (office: OfficeModel) => void;
  onInspectAgent: (office: OfficeModel, agent: AgentModel) => void;
  onInspectDesk: (office: OfficeModel, agent: AgentModel) => void;
  onOpenTask: (taskId: string) => void;
  className?: string;
}

/**
 * 一间任务办公室。
 *
 * 门牌写 `task.title`，隔间主色由 `task.status` 决定；Leader 金冠只在真实的
 * `agent.lead-orchestrate.v1` 根任务上出现——普通工作流的办公室只有一排执行工位。
 */
export function OfficeCard({
  office,
  selectedId,
  onInspectOffice,
  onInspectAgent,
  onInspectDesk,
  onOpenTask,
  className,
}: OfficeCardProps) {
  const totalAgents = office.members.length;
  return (
    <article
      className={cn('persona-office', className)}
      data-persona-kind="office"
      data-persona-id={office.id}
      data-persona-task={office.taskId}
      data-persona-team={office.isTeam ? 'true' : 'false'}
      data-status={office.status}
      style={{ ['--office-tone' as string]: TONE_TEXT[office.tone] }}
    >
      <header className="persona-office-head">
        <button
          type="button"
          className="persona-office-plate"
          onClick={() => onInspectOffice(office)}
          title={`检查办公室：${office.title}`}
        >
          <DoorOpen aria-hidden="true" size={13} />
          <span className="persona-office-title">{office.title}</span>
          <span className="persona-office-status" data-tone={office.tone}>
            {office.isTeam ? '团队项目办公室' : '执行工位室'} · v{office.version}
          </span>
        </button>
        <div className="persona-office-actions">
          <span className="persona-office-count" title="成员数 / 任务树规模">
            <Users aria-hidden="true" size={12} />
            {totalAgents} 人
            {office.totals.tasks > totalAgents ? ` · 树 ${office.totals.tasks}` : ''}
          </span>
          <button type="button" className="persona-office-jump" onClick={() => onOpenTask(office.taskId)}>
            打开任务
            <ChevronRight aria-hidden="true" size={12} />
          </button>
        </div>
      </header>

      <div className="persona-office-body">
        {office.leader ? (
          <div className="persona-leader">
            <div className={cn('persona-leader-card', selectedId === office.leader.id && 'is-selected')}>
              <button
                type="button"
                className="persona-leader-hit"
                data-persona-kind="agent"
                data-persona-id={office.leader.id}
                data-persona-task={office.leader.taskId}
                onClick={() => onInspectAgent(office, office.leader!)}
                title={`检查 Leader：${office.leader.name}`}
              >
                <PersonaFigure
                  tone={office.leader.bubble?.tone ?? 'attention'}
                  mood={office.leader.mood}
                  isLeader
                  badge={office.leader.taskId.slice(0, 4)}
                  size={46}
                />
                <span className="persona-leader-main">
                  <span className="persona-leader-name">
                    <Crown aria-hidden="true" size={12} />
                    Leader Agent
                  </span>
                  <span className="persona-leader-role">{office.leader.name}</span>
                  {office.leader.bubble ? (
                    <span
                      className="persona-bubble"
                      data-tone={office.leader.bubble.tone}
                      data-glowing={office.leader.bubble.glowing}
                    >
                      {office.leader.bubble.label}
                    </span>
                  ) : null}
                </span>
              </button>
              <DeskGauge desk={office.leader.desk} onInspect={() => onInspectDesk(office, office.leader!)} />
            </div>
          </div>
        ) : null}

        {office.squads.length > 0 ? (
          <div className="persona-squads">
            {office.squads.map(squad => (
              <SquadRow
                key={squad.id}
                squad={squad}
                onInspectMember={agent => onInspectAgent(office, agent)}
                onInspectDesk={agent => onInspectDesk(office, agent)}
                selectedId={selectedId}
              />
            ))}
          </div>
        ) : (
          <p className="muted">尚未委派子任务：编排工作流在 delegate 步骤产出子任务后，这里按委派层级展开。</p>
        )}
      </div>

      <footer className="persona-office-foot">
        <LinkLegend links={office.links} />
        {office.treeTruncated ? (
          <span className="persona-truncated" title="更深的委派层未在卡片内展开">
            <ScrollText aria-hidden="true" size={11} />
            更深层未展开
            {office.totals.hiddenTasks > 0 ? ` · ${office.totals.hiddenTasks} 个成员` : ''}
          </span>
        ) : null}
        {office.treeMessage ? (
          <span className="persona-tree-error" role="status">
            任务树：{office.treeMessage}
          </span>
        ) : null}
        {office.leader?.desk.currentStepKey ? (
          <span className="persona-foot-step">
            当前步骤：{stepLabel(office.leader.desk.currentStepKey)}
          </span>
        ) : null}
        <span className="persona-foot-sha" title={office.taskId}>
          {shortHash(office.taskId, 8)}
        </span>
      </footer>
    </article>
  );
}

const DISTRICT_STATE_LABEL: Record<DistrictState, string> = {
  ready: '已点亮',
  loading: '读取中…',
  folded: '未读取',
  unknown_503: '状态未知',
  failed: '读取失败',
};

export interface DistrictCardProps {
  district: DistrictModel;
  onInspect: (district: DistrictModel) => void;
  className?: string;
}

/**
 * 一个公共基础设施街区。
 *
 * 灯是诚实的：折叠态给出暗色围挡与「未读取」牌（不是「0 个」），503 给出熄灯态与
 * 服务端原文，绝不把「读不到」画成「没装配」或「没人」。
 */
export function DistrictCard({ district, onInspect, className }: DistrictCardProps) {
  const dark = district.state !== 'ready';
  const open = () => onInspect(district);
  // 整卡可点：街区是一块「配件」，点它的任何位置都应该打开检查抽屉，而不是只有
  // 标题那十几个像素能点。这里用 role=button + 键盘处理而不是嵌套 <button>——
  // 卡片内部没有别的交互元素，但嵌套按钮仍是非法 DOM，会在控制台产 warning。
  return (
    <article
      className={cn('persona-district is-clickable', dark && 'is-dark', className)}
      role="button"
      tabIndex={0}
      aria-label={`检查街区：${district.name}`}
      data-persona-kind="district"
      data-persona-id={district.id}
      data-state={district.state}
      data-tone={district.tone}
      onClick={open}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          open();
        }
      }}
    >
      <header className="persona-district-head">
        <span className="persona-district-plate">
          <i aria-hidden="true" className="persona-district-lamp" data-tone={district.tone} />
          <span>{district.name}</span>
        </span>
        <span className="persona-district-state" data-state={district.state}>
          {DISTRICT_STATE_LABEL[district.state]}
        </span>
      </header>
      <p className="persona-district-role">{district.role}</p>

      {district.state === 'ready' || district.state === 'loading' ? (
        <dl className="persona-district-metrics">
          {district.metrics.map(metric => (
            <div key={metric.key} data-metric={metric.key} data-tone={metric.tone ?? 'neutral'}>
              <dt>{metric.label}</dt>
              <dd>
                {metric.value === null ? (
                  <span className="persona-unavailable" title={metric.note ?? '不可得'}>
                    不可得
                  </span>
                ) : (
                  metric.value
                )}
              </dd>
              {metric.note ? <small>{metric.note}</small> : null}
            </div>
          ))}
        </dl>
      ) : (
        <p className="persona-district-message" role="status">
          {availabilityMessage(district.state === 'folded' ? 'failed' : district.state, district.message) ||
            district.message}
        </p>
      )}

      {district.state === 'ready' && district.slots.length > 0 ? (
        <div className="persona-slots" aria-label="Worker 槽位点阵">
          {district.slots.map(slot => (
            <span
              key={slot.id}
              className="persona-slot"
              data-tone={slot.tone}
              data-occupied={slot.occupied ? 'true' : 'false'}
              title={`${slot.workerId} · 槽位 ${slot.slot + 1}`}
            />
          ))}
        </div>
      ) : null}

      {district.state === 'ready' && district.lanes.length > 0 ? (
        <ul className="persona-lanes">
          {district.lanes.map(lane => (
            <li key={lane.track} data-track={lane.track} data-selected={lane.selected ? 'true' : 'false'}>
              <strong>{lane.track}</strong>
              <span>{lane.remainingQuota === null ? '配额不可得' : `余 ${lane.remainingQuota}`}</span>
              <span>{lane.stopped ? 'STOP' : lane.selected ? '本轮选中' : lane.eligible ? '候选' : '不可调度'}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {district.state === 'ready' && district.channels.length > 0 ? (
        <ul className="persona-channels">
          {district.channels.map(channel => (
            <li key={channel.id} data-channel={channel.id} data-availability={channel.availability}>
              <span className="persona-channel-name">{channel.title}</span>
              <code title={channel.sha ?? undefined}>{channel.sha ? shortHash(channel.sha, 12) : '不可得'}</code>
              {channel.id === 'uig' && channel.availability === 'unavailable' ? (
                <span className="persona-unavailable">本通道不可得</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}
