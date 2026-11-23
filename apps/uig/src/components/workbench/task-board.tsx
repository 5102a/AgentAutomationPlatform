import type { FormEvent, RefObject } from 'react';
import { ArrowUpRight, Inbox as InboxIcon, Send } from 'lucide-react';
import type { CreateTask, Observability, Workbench } from '@aap/sdk';
import { GoalTaskForm } from '../../goal-task.tsx';
import { PersonaPreviewEntry } from '../persona/team-preview.tsx';
import { PlatformTelemetry } from '../persona/platform-telemetry.tsx';
import { Button } from '../ui/button.tsx';
import { Field } from '../ui/input.tsx';
import { StatusPill } from '../ui/status-pill.tsx';
import type { ViewId } from '../../lib/store.ts';

/**
 * 工作台左栏：派单表单 + 任务列表 + 平台状态 + 决策收件箱入口。
 *
 * 这一层是**纯展示 + 回调**：状态、请求与副作用全部留在 `main.tsx` 的
 * `Workbench` 协调器里。这样拆有两个直接好处：
 *
 * 1. 表单与列表的形状可以单独读、单独改，不必在 700 行的文件里翻；
 * 2. `tests/browser.e2e.ts` 依赖的可及名（`任务名称` / `目标时长（秒）` /
 *    `派发短片任务`）与类名（`task-link` / `phase-chip`）集中在一处，
 *    改版式时一眼就能核对。
 *
 * **冻结契约**：`Field` 的标签文本是输入框可及名的唯一来源，
 * e2e 用 `getByLabel('任务名称', { exact: true })` 定位，标签里不得追加任何
 * 提示文字；派单按钮的可及名必须精确是 `派发短片任务`。
 */

export interface TaskBoardProps {
  /** 为真时渲染派单栏与平台状态（总览）；为假时只保留任务列表（任务视图）。 */
  full: boolean;
  board: Workbench | null;
  selectedTaskId: string | null;
  /** 有写操作在途：表单与派单按钮统一禁用。 */
  busy: boolean;
  connected: boolean;
  /** 平台遥测快照，来自数据层（不在这里另发请求）。 */
  status: Observability | null;
  title: string;
  target: number;
  titleRef: RefObject<HTMLInputElement | null>;
  onTitleChange: (value: string) => void;
  onTargetChange: (value: number) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onDispatch: (body: CreateTask) => void;
  onSelectTask: (taskId: string) => void;
  onNavigate: (view: ViewId) => void;
}

/**
 * 左栏：派单表单 + 任务列表 + 平台状态。
 *
 * 与 `task-detail.tsx` 同一份接口纪律——纯展示 + 回调。总览页顶部的
 * 「待我决定」聚合区不属于左栏，它由 `main.tsx` 直接放在 `.layout` 之前，
 * 因为它的 DOM 位置决定 e2e 的 `#decision-inbox` 抓取顺序。
 */
export function TaskBoard({
  full,
  board,
  selectedTaskId,
  busy,
  connected,
  status,
  title,
  target,
  titleRef,
  onTitleChange,
  onTargetChange,
  onSubmit,
  onDispatch,
  onSelectTask,
  onNavigate,
}: TaskBoardProps) {
  const defaultTitle = board ? `《${board.source.title}》短版试剪` : '';

  return (
    <aside className="sidebar" aria-label="派单与任务列表">
      {full && (
        <section className="panel compose">
          <div className="work-heading">
            <h2>新建任务</h2>
            <span className="phase-chip">
              <Send aria-hidden="true" size={11} />
              派单
            </span>
          </div>
          <div className="source">
            <span className="mini-label">ACP 已确认母片</span>
            <strong>{board ? `《${board.source.title}》` : '读取中'}</strong>
            {board && <span className="aspect">{board.source.aspect}</span>}
          </div>
          <form onSubmit={onSubmit}>
            <Field label="任务名称">
              <input
                ref={titleRef}
                value={title}
                onChange={event => onTitleChange(event.target.value)}
                placeholder={defaultTitle}
                maxLength={100}
              />
            </Field>
            <Field label="目标时长（秒）">
              <input
                type="number"
                min={20}
                max={35}
                value={Number.isFinite(target) ? target : ''}
                onChange={event => onTargetChange(event.target.valueAsNumber)}
                required
              />
            </Field>
            <Button className="full" variant="primary" type="submit" disabled={busy || !connected}>
              派发短片任务
            </Button>
          </form>
          <GoalTaskForm disabled={busy || !connected} dispatch={onDispatch} />
          <PersonaPreviewEntry taskId={selectedTaskId} />
        </section>
      )}

      <section className="panel list">
        <div className="work-heading">
          <h2>最近任务</h2>
          {board && <span className="mini-label">{board.tasks.length} 个</span>}
        </div>
        {board?.tasks.length ? (
          <ul aria-label="最近任务">
            {board.tasks.map(task => (
              <li key={task.id}>
                <button
                  type="button"
                  className={selectedTaskId === task.id ? 'task-link active' : 'task-link'}
                  onClick={() => onSelectTask(task.id)}
                  aria-current={selectedTaskId === task.id ? 'true' : undefined}
                >
                  <strong>{task.title}</strong>
                  <StatusPill status={task.status} />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">派单后在这里查看进度。</p>
        )}
      </section>

      {full && (
        <section className="panel status-panel" aria-label="平台状态">
          <div className="work-heading">
            <h2>平台状态</h2>
            <span className="mini-label">遥测</span>
          </div>
          {status ? (
            <>
              <dl className="status-list">
                <div>
                  <dt>任务</dt>
                  <dd>{status.tasks.total} 个</dd>
                </div>
                <div>
                  <dt>阶段</dt>
                  <dd>
                    {status.roadmap.filter(phase => phase.status === 'passed').length} / {status.roadmap.length} 已通过
                  </dd>
                </div>
                <div>
                  <dt>工作单</dt>
                  <dd>{status.workOrders.length} 个</dd>
                </div>
                {status.activePhase && (
                  <div>
                    <dt>进行中</dt>
                    <dd>阶段 {status.activePhase.phaseNo}</dd>
                  </div>
                )}
              </dl>
              {status.latestFailure ? (
                <p className="muted">
                  最近失败：{status.latestFailure.kind}
                  {status.latestFailure.version ? ` · v${status.latestFailure.version}` : ''}
                </p>
              ) : (
                <p className="muted">尚无已知失败。</p>
              )}
              <PlatformTelemetry variant="full" className="platform-telemetry slim" />
              <a href="/rsi.html" className="inline-flex items-center gap-1.5">
                <ArrowUpRight aria-hidden="true" size={12} />
                查看自迭代阶段
              </a>
            </>
          ) : (
            <p className="muted">读取中。</p>
          )}
        </section>
      )}

      <button type="button" className="panel link-card" onClick={() => onNavigate('inbox')}>
        <span>
          <strong>决策收件箱</strong>
          待审批与待终验
        </span>
        <InboxIcon aria-hidden="true" size={16} className="text-ink-400" />
      </button>
    </aside>
  );
}
