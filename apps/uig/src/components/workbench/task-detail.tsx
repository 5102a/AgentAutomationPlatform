import type { FormEvent } from 'react';
import { Download, Radio } from 'lucide-react';
import type { RoutingDecisionView, SharedContextView, TaskDetail, TaskStep, TaskTreeView as TaskTreeData } from '@aap/sdk';
import { Improvements } from '../../improvements.tsx';
import { TaskTreeView } from '../../task-tree-view.tsx';
import { TraceDrilldown } from '../../trace-drilldown.tsx';
import { AutoPolicyPanel } from '../../auto-policy-panel.tsx';
import { PlatformRuntimePanel } from '../../platform-runtime-panel.tsx';
import { DevTracksPanel } from '../../dev-tracks-panel.tsx';
import { DistrictPreviewPanel, OfficePreviewPanel } from '../persona/team-preview.tsx';
import { Button } from '../ui/button.tsx';
import { Field } from '../ui/input.tsx';
import { StatusPill } from '../ui/status-pill.tsx';
import { numeric } from '../../lib/format.ts';

/**
 * 工作台右栏：选中任务的详情、步骤时间线、产物预览与全部只读面板。
 *
 * 与 `task-board.tsx` 同一条边界纪律——**纯展示 + 回调**：取数、SSE 与写操作
 * 都在 `main.tsx` 的协调器里，这里只决定「拿到这份快照该怎么画」。
 *
 * **`<video>` 全站唯一**（e2e 断言页面只有一份 `video` 元素）：短片预览只能
 * 出现在这里；拟人抽屉、拓扑与工厂都不得再放视频元素。
 *
 * **冻结契约**：`技术验收` / `通过并交付` / `退回` / `修改计划` / `重新派发` /
 * `新的目标时长（秒）` / `短片预览` 这些文案与 `aria-label` 一字不得改，
 * e2e 用 `getByRole({ name })` 与 `getByLabel` 精确定位。
 */

const stepNames: Record<string, string> = {
  select: '选段依据',
  cut: '本地剪辑',
  verify: '独立技术验收',
  parse: '解析输入',
  summarize: '生成汇总',
  decompose: '拆解编排计划',
  delegate: '委派子任务',
  prepare: '准备模型输入',
  execute: '受控模型执行',
};

const stepStates: Record<TaskStep['status'], string> = {
  queued: '等待',
  running: '执行中',
  done: '完成',
  failed: '失败',
  superseded: '已改派',
};

const eventNames: Record<string, string> = {
  'task.submitted': '已接单',
  'step.claimed': '领取步骤',
  'step.reclaimed': '接手过期租约',
  'step.completed': '步骤完成',
  'step.failed': '步骤失败',
  'step.late_receipt': '旧回执已留档',
  'task.replanned': '计划更新',
  'task.bound': '已绑定上游依赖',
  'task.delegated': '已委派子任务',
  'task.review': '等待人工验收',
  'task.decided': '已记录验收决定',
  'task.invalid_receipt': '验收回执无效',
};

// 事件时间用本地时区显示；格式只在这里定义一次。
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

export interface TaskDetailPaneProps {
  selectedTaskId: string | null;
  detail: TaskDetail | null;
  tree: TaskTreeData | null;
  treeLoading: boolean;
  treeError: string;
  contexts: SharedContextView[];
  routing: RoutingDecisionView | null;
  notice: string;
  /** 有写操作在途：审批 / 退回 / 重新派发统一禁用。 */
  busy: boolean;
  revisionTarget: number;
  onRevisionTargetChange: (value: number) => void;
  onSelectTask: (taskId: string) => void;
  onDecide: (decision: 'accept' | 'reject') => void;
  onReplan: (event: FormEvent<HTMLFormElement>) => void;
}

export function TaskDetailPane({
  selectedTaskId,
  detail,
  tree,
  treeLoading,
  treeError,
  contexts,
  routing,
  notice,
  busy,
  revisionTarget,
  onRevisionTargetChange,
  onSelectTask,
  onDecide,
  onReplan,
}: TaskDetailPaneProps) {
  const isClip = detail?.task.workflow === 'mv.excerpt.v1';
  const currentSteps = detail?.steps.filter(step => step.version === detail.task.version) ?? [];
  const receipt = currentSteps.find(step => step.key === 'verify')?.output;

  return (
    <main aria-label="任务详情">
      {notice && (
        <p role="alert" className="notice">
          {notice}
        </p>
      )}
      <Improvements />
      {detail ? (
        <>
          <section className="panel work">
            <div className="work-heading">
              <div>
                <div className="mini-label">
                  计划 v{detail.task.version}
                  {isClip ? ` · 目标 ${numeric(detail.task.input.targetSeconds)} 秒` : ''}
                </div>
                <h1>{detail.task.title}</h1>
              </div>
              <StatusPill status={detail.task.status} />
            </div>

            {detail.task.goal && (
              <section aria-label="任务目标">
                <p>
                  <strong>{detail.task.goal.objective}</strong>
                </p>
                <ul>
                  {detail.task.goal.acceptance.map((criterion, index) => (
                    <li key={index}>{criterion}</li>
                  ))}
                </ul>
                {detail.task.goal.constraints && <p className="muted">{detail.task.goal.constraints.join(' · ')}</p>}
              </section>
            )}

            {routing && (
              <p className="mini-label" aria-label="动态路由摘要">
                路由档位：{routing.profile}（{routing.rule}） · 预估成本 {routing.totalCostMinor} · 步数{' '}
                {routing.totalSteps} · 摘要 {routing.decisionDigest.slice(0, 12)}
              </p>
            )}

            <ol className="steps" aria-label="执行步骤">
              {currentSteps.map(step => (
                <li key={step.id} data-state={step.status}>
                  <span className="step-dot" aria-hidden="true" />
                  <div>
                    <strong>{stepNames[step.key] ?? step.key}</strong>
                    <small>
                      {stepStates[step.status]}
                      {step.attempt > 1 ? ` · 第 ${step.attempt} 次接手` : ''}
                    </small>
                  </div>
                  {step.error && <p className="step-error">{step.error}</p>}
                </li>
              ))}
            </ol>

            {detail.delivery && receipt && isClip && (
              <div className="result">
                <video
                  key={detail.delivery.previewUrl}
                  src={detail.delivery.previewUrl}
                  controls
                  playsInline
                  preload="metadata"
                  aria-label="短片预览"
                />
                <div className="evidence">
                  <h2>技术验收</h2>
                  <dl>
                    <div>
                      <dt>实际时长</dt>
                      <dd>{numeric(receipt.seconds)} 秒</dd>
                    </div>
                    <div>
                      <dt>原片区间</dt>
                      <dd>
                        {numeric(receipt.start)}–{numeric(receipt.end)} 秒
                      </dd>
                    </div>
                    <div>
                      <dt>画面</dt>
                      <dd>
                        {numeric(receipt.width)} × {numeric(receipt.height)}
                      </dd>
                    </div>
                    <div>
                      <dt>完整歌词</dt>
                      <dd>{numeric(receipt.lineCount)} 句</dd>
                    </div>
                  </dl>
                  <p className="muted">{Array.isArray(receipt.checks) && receipt.checks.join(' · ')}</p>
                  <a href={detail.delivery.previewUrl} download="mv-excerpt.mp4" className="inline-flex items-center gap-1.5">
                    <Download aria-hidden="true" size={13} />
                    下载短片
                  </a>
                  {detail.task.status === 'review' && (
                    <>
                      <p className="mt-2.5">看片后确认是否交付。</p>
                      <div className="decisions">
                        <Button variant="primary" disabled={busy} onClick={() => onDecide('accept')}>
                          通过并交付
                        </Button>
                        <Button disabled={busy} onClick={() => onDecide('reject')}>
                          退回
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}

            {detail.delivery && !isClip && (
              <div className="result">
                <div className="evidence">
                  <h2>汇总交付</h2>
                  <p className="muted">已生成可核对的 JSON 汇总。</p>
                  <a href={detail.delivery.previewUrl} download="summary.json" className="inline-flex items-center gap-1.5">
                    <Download aria-hidden="true" size={13} />
                    下载汇总
                  </a>
                  {detail.task.status === 'review' && (
                    <>
                      <p className="mt-2.5">核对汇总后确认是否交付。</p>
                      <div className="decisions">
                        <Button variant="primary" disabled={busy} onClick={() => onDecide('accept')}>
                          通过并交付
                        </Button>
                        <Button disabled={busy} onClick={() => onDecide('reject')}>
                          退回
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}

            {detail.task.status !== 'delivered' && isClip && (
              <details className="replan">
                <summary>修改计划</summary>
                <form onSubmit={onReplan}>
                  <Field label="新的目标时长（秒）">
                    <input
                      type="number"
                      min={20}
                      max={35}
                      value={Number.isFinite(revisionTarget) ? revisionTarget : ''}
                      onChange={event => onRevisionTargetChange(event.target.valueAsNumber)}
                      required
                    />
                  </Field>
                  <Button disabled={busy} type="submit">
                    重新派发
                  </Button>
                </form>
              </details>
            )}
          </section>

          <TaskTreeView
            tree={tree}
            contexts={contexts}
            onSelectTask={onSelectTask}
            selectedTaskId={selectedTaskId}
            projectId={currentProjectIdOf(detail)}
            loading={treeLoading}
            error={treeError}
          />
          <TraceDrilldown taskId={selectedTaskId} />
          <AutoPolicyPanel />
          <PlatformRuntimePanel />
          <DevTracksPanel />

          <section className="panel persona-board-panel" aria-label="拟人团队视图">
            <OfficePreviewPanel onlyTaskId={selectedTaskId} title="当前任务的拟人团队" />
            <DistrictPreviewPanel title="平台基础设施街区" />
          </section>

          <section className="panel trace">
            <div className="work-heading">
              <div>
                <h2>
                  <Radio aria-hidden="true" size={14} className="mr-1.5 inline text-cyan-300" />
                  任务 Trace
                </h2>
                <div className="mini-label">{detail.events.length} 条事件 · 按时间倒序</div>
              </div>
            </div>
            <ol>
              {detail.events
                .slice()
                .reverse()
                .map(event => (
                  <li key={event.seq}>
                    <details>
                      <summary>
                        <span className="event-time">{time.format(new Date(event.at))}</span>
                        <strong>{eventNames[event.kind] ?? event.kind}</strong>
                        {typeof event.data.key === 'string' && <span>{stepNames[event.data.key] ?? event.data.key}</span>}
                        <span className="event-version">v{event.version}</span>
                      </summary>
                      <pre>{JSON.stringify(event.data, null, 2)}</pre>
                    </details>
                  </li>
                ))}
            </ol>
          </section>
        </>
      ) : (
        <section className="panel empty">
          <h1>{selectedTaskId ? '正在读取任务' : '任务工作台'}</h1>
          <p>{selectedTaskId ? '任务事件和交付产物将在这里显示。' : '从已确认的 ACP 成片派发短片任务。'}</p>
        </section>
      )}
    </main>
  );
}

/**
 * 项目 ID：优先取任务输入，其次取当前版本步骤的输出。
 *
 * 与 `main.tsx` 里给抽屉 / 树用的口径逐字一致——两处若算法不同，
 * 同一个任务在详情页与抽屉里会显示不同的共享上下文。
 */
export function currentProjectIdOf(detail: TaskDetail | null): string | null {
  if (!detail) return null;
  const fromInput = detail.task.input.projectId;
  if (typeof fromInput === 'string' && fromInput.trim()) return fromInput.trim();
  for (const step of detail.steps) {
    if (step.version !== detail.task.version) continue;
    const fromOutput = step.output?.projectId;
    if (typeof fromOutput === 'string' && fromOutput.trim()) return fromOutput.trim();
  }
  return null;
}
