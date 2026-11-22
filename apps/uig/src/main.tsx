import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import {
  createClient,
  type CreateTask,
  type DecisionInboxView,
  type Observability,
  type RoutingDecisionView,
  type SharedContextView,
  type TaskDetail,
  type TaskStatus,
  type TaskStep,
  type TaskTreeView as TaskTreeData,
  type Workbench,
} from '@aap/sdk';
import { DecisionInbox } from './decision-inbox.tsx';
import { Improvements } from './improvements.tsx';
import { GoalTaskForm } from './goal-task.tsx';
import { TaskTreeView } from './task-tree-view.tsx';
import { TraceDrilldown } from './trace-drilldown.tsx';
import { AutoPolicyPanel } from './auto-policy-panel.tsx';
import { PlatformRuntimePanel } from './platform-runtime-panel.tsx';
import { DevTracksPanel } from './dev-tracks-panel.tsx';
import { taskStatusLabels } from './labels.ts';
import './style.css';

const client = createClient();
const stepNames: Record<string, string> = {
  select: '选段依据', cut: '本地剪辑', verify: '独立技术验收',
  parse: '解析输入', summarize: '生成汇总',
  decompose: '拆解编排计划', delegate: '委派子任务',
  prepare: '准备模型输入', execute: '受控模型执行',
};
const stepStates: Record<TaskStep['status'], string> = {
  queued: '等待', running: '执行中', done: '完成', failed: '失败', superseded: '已改派',
};
const eventNames: Record<string, string> = {
  'task.submitted': '已接单', 'step.claimed': '领取步骤', 'step.reclaimed': '接手过期租约',
  'step.completed': '步骤完成', 'step.failed': '步骤失败', 'step.late_receipt': '旧回执已留档',
  'task.replanned': '计划更新', 'task.bound': '已绑定上游依赖', 'task.delegated': '已委派子任务',
  'task.review': '等待人工验收', 'task.decided': '已记录验收决定',
  'task.invalid_receipt': '验收回执无效',
};
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const numeric = (number: unknown) => typeof number === 'number' ? number.toFixed(3).replace(/\.?0+$/, '') : '—';

function extractProjectId(detail: TaskDetail | null): string | null {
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

function Status({ status }: { status: TaskStatus }) {
  return <span className={`status ${status}`}>{taskStatusLabels[status]}</span>;
}

function App() {
  const [board, setBoard] = useState<Workbench | null>(null);
  const [status, setStatus] = useState<Observability | null>(null);
  const [inbox, setInbox] = useState<DecisionInboxView | null>(null);
  const [inboxError, setInboxError] = useState('');
  const [selected, select] = useState(() => new URLSearchParams(location.search).get('task'));
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [tree, setTree] = useState<TaskTreeData | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState('');
  const [contexts, setContexts] = useState<SharedContextView[]>([]);
  const [routing, setRouting] = useState<RoutingDecisionView | null>(null);
  const [title, setTitle] = useState('');
  const [target, setTarget] = useState(30);
  const [revisionTarget, setRevisionTarget] = useState(30);
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState(false);
  const [notice, setNotice] = useState('');
  const pendingRequest = useRef<{ key: string; payload: string } | null>(null);
  const defaultTitle = board ? `《${board.source.title}》短版试剪` : '';

  async function refreshBoard(signal?: AbortSignal) {
    try {
      const next = await client.getWorkbench(signal);
      setBoard(next);
      setConnected(true);
    } catch {
      if (!signal?.aborted) setConnected(false);
    }
  }

  async function refreshInbox(signal?: AbortSignal) {
    try {
      const next = await client.getDecisionInbox(signal);
      setInbox(next);
      setInboxError('');
    } catch {
      if (!signal?.aborted) setInboxError('待决收件箱暂时无法读取。');
    }
  }

  async function refreshStatus(signal?: AbortSignal) {
    try {
      setStatus(await client.getObservability(signal));
    } catch {
      // The main board keeps its own connection indicator; this stays a quiet read.
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    // UIG RSI Iter 1：本机工作台把看板与收件箱的同步压到 900ms，让审批与终验的发现延迟
    // 落在人手可感知的区间内（旧版 3500ms 明显滞后）。900ms 轮询只有配上下面三条约束才成立：
    // 后台标签页零轮询、慢响应不叠加、回到前台立即补一次。
    const SYNC_INTERVAL_MS = 900;
    let boardInFlight = false;
    let inboxInFlight = false;

    // in-flight 去重：慢响应（或事件回调并发触发）在上一轮未返回时直接跳过，
    // 避免请求叠加把队列打满、把界面推成乱序旧快照。
    const syncBoard = async () => {
      if (boardInFlight) return;
      boardInFlight = true;
      try {
        await refreshBoard(controller.signal);
      } finally {
        boardInFlight = false;
      }
    };
    const syncInbox = async () => {
      if (inboxInFlight) return;
      inboxInFlight = true;
      try {
        await refreshInbox(controller.signal);
      } finally {
        inboxInFlight = false;
      }
    };
    const syncNow = () => {
      if (document.hidden) return;
      void syncBoard();
      void syncInbox();
    };

    // 定时器照常走，但后台标签页直接跳过，避免不可见的页面继续烧本机服务。
    const timer = setInterval(syncNow, SYNC_INTERVAL_MS);
    const statusTimer = setInterval(() => {
      if (!document.hidden) void refreshStatus(controller.signal);
    }, 7000);
    // 回到前台立即同步一次，用户切回来时看到的是最新状态而不是上一轮快照。
    const onVisible = () => { if (!document.hidden) syncNow(); };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);

    void syncBoard();
    void syncInbox();
    void refreshStatus(controller.signal);
    return () => {
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
      clearInterval(statusTimer);
      controller.abort();
    };
  }, []);

  useEffect(() => {
    if (!selected && board?.tasks[0]) select(board.tasks[0].id);
  }, [board, selected]);

  useEffect(() => {
    setDetail(null);
    setTree(null);
    setContexts([]);
    setRouting(null);
    setTreeError('');
    setTreeLoading(Boolean(selected));
    setNotice('');
    if (!selected) return;
    const url = new URL(location.href);
    url.searchParams.set('task', selected);
    history.replaceState(null, '', url);
    const controller = new AbortController();
    let stream: EventSource | undefined;
    let cursor = -1;
    const pull = async () => {
      const [detailResult, treeResult] = await Promise.allSettled([
        client.getTask(selected, controller.signal),
        client.getTaskTree(selected, controller.signal),
      ]);
      if (controller.signal.aborted) return;

      if (treeResult.status === 'fulfilled') {
        setTree(treeResult.value);
        setTreeError('');
        setTreeLoading(false);
      } else {
        setTreeError(treeResult.reason instanceof Error ? treeResult.reason.message : '任务树暂时无法读取。');
        setTreeLoading(false);
      }

      if (detailResult.status === 'fulfilled') {
        const next = detailResult.value;
        if (next.cursor < cursor) return;
        cursor = next.cursor;
        setDetail(next);
        setBoard(previous => previous && ({
          ...previous,
          tasks: previous.tasks.map(task => task.id === next.task.id ? next.task : task),
        }));
        const projectId = extractProjectId(next);
        if (projectId) {
          void client.listTaskContexts(selected, projectId, controller.signal)
            .then(items => {
              if (!controller.signal.aborted) setContexts(items);
            })
            .catch(error => {
              if (!controller.signal.aborted) {
                setContexts([]);
                setTreeError(error instanceof Error ? error.message : '共享上下文暂时无法读取。');
              }
            });
          // 动态路由摘要按项目授权上下文读取；未记录路由决策的任务返回 404，静默不展示。
          void client.getRoutingDecision(selected, projectId, controller.signal)
            .then(decision => {
              if (!controller.signal.aborted) setRouting(decision);
            })
            .catch(() => {
              if (!controller.signal.aborted) setRouting(null);
            });
        } else {
          setContexts([]);
          setRouting(null);
        }
        if (!stream) {
          stream = new EventSource(client.eventsUrl(selected, cursor));
          stream.onmessage = () => void pull();
        }
      } else {
        const error = detailResult.reason;
        setNotice(String(error instanceof Error ? error.message : error));
      }
    };
    void pull();
    return () => { controller.abort(); stream?.close(); };
  }, [selected]);

  useEffect(() => {
    if (detail) setRevisionTarget(Number(detail.task.input.targetSeconds));
  }, [detail?.task.id, detail?.task.version]);

  async function mutation(run: () => Promise<unknown>) {
    setBusy(true);
    setNotice('');
    try {
      await run();
      await Promise.all([refreshBoard(), refreshInbox()]);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '操作失败。');
    } finally {
      setBusy(false);
    }
  }

  async function decideApproval(approvalId: string, decision: 'approved' | 'rejected') {
    await client.decideApproval(approvalId, { decision, decisionBy: 'operator' });
    await Promise.all([refreshInbox(), refreshBoard()]);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!board) return;
    dispatch({ workflow: board.workflow, title: (title || defaultTitle).trim(), input: { targetSeconds: target } });
  }

  function dispatch(body: CreateTask) {
    const payload = JSON.stringify(body);
    if (pendingRequest.current?.payload !== payload) pendingRequest.current = { key: crypto.randomUUID(), payload };
    const key = pendingRequest.current.key;
    void mutation(async () => {
      const task = await client.createTask(body, key);
      pendingRequest.current = null;
      select(task.id);
    });
  }

  function decide(decision: 'accept' | 'reject') {
    if (!detail?.delivery) return;
    const { task, delivery } = detail;
    void mutation(() => client.decideTask(task.id, { version: task.version, sha256: delivery.sha256, decision }));
  }

  function replan(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!detail || !isClip) return;
    const { task } = detail;
    void mutation(() => client.replanTask(task.id, { version: task.version, input: { targetSeconds: revisionTarget } }));
  }

  const isClip = detail?.task.workflow === 'mv.excerpt.v1';
  const currentProjectId = extractProjectId(detail);

  const currentSteps = detail?.steps.filter(step => step.version === detail.task.version) ?? [];
  const receipt = currentSteps.find(step => step.key === 'verify')?.output;

  return <>
    <header className="top">
      <div className="top-inner">
        <nav className="top-nav" aria-label="快捷导航">
          <a href="#decision-inbox">待我决定{inbox ? ` (${inbox.totalPending})` : ''}</a>
          <a href="#improvements">自迭代进度</a>
        </nav>
        <span className="brand"><span className="brand-mark" aria-hidden="true"><i/><i/><i/></span>Agent 自动化平台</span>
        <span className={connected ? 'connection live' : 'connection'}><i/>{connected ? '本机已连接' : '等待连接'}</span>
      </div>
    </header>
    <div className="layout">
      <DecisionInbox
        inbox={inbox}
        onApprove={id => decideApproval(id, 'approved')}
        onReject={id => decideApproval(id, 'rejected')}
        onSelectTask={select}
        selectedTaskId={selected}
        error={inboxError}
      />
      <aside className="sidebar" aria-label="派单与任务列表">
        <section className="panel compose">
          <h2>新建任务</h2>
          <div className="source">
            <span className="mini-label">ACP 已确认母片</span>
            <strong>{board ? `《${board.source.title}》` : '读取中'}</strong>
            {board && <span className="aspect">{board.source.aspect}</span>}
          </div>
          <form onSubmit={submit}>
            <label>任务名称
              <input value={title} onChange={event => setTitle(event.target.value)} placeholder={defaultTitle} maxLength={100} />
            </label>
            <label>目标时长（秒）
              <input type="number" min={20} max={35} value={Number.isFinite(target) ? target : ''} onChange={event => setTarget(event.target.valueAsNumber)} required />
            </label>
            <button className="primary full" type="submit" disabled={busy || !connected}>派发短片任务</button>
          </form>
          <GoalTaskForm disabled={busy || !connected} dispatch={dispatch} />
        </section>
        <section className="panel list">
          <h2>最近任务</h2>
          {board?.tasks.length ? <ul>
            {board.tasks.map(task => <li key={task.id}>
              <button className={selected === task.id ? 'task-link active' : 'task-link'} onClick={() => select(task.id)}
                aria-current={selected === task.id ? 'true' : undefined}>
                <strong>{task.title}</strong><Status status={task.status} />
              </button>
            </li>)}
          </ul> : <p className="muted">派单后在这里查看进度。</p>}
        </section>
        <section className="panel status-panel" aria-label="平台状态">
          <h2>平台状态</h2>
          {status ? <>
            <dl className="status-list">
              <div><dt>任务</dt><dd>{status.tasks.total} 个</dd></div>
              <div><dt>阶段</dt><dd>
                {status.roadmap.filter(phase => phase.status === 'passed').length} / {status.roadmap.length} 已通过
              </dd></div>
              <div><dt>工作单</dt><dd>{status.workOrders.length} 个</dd></div>
              {status.activePhase && <div><dt>进行中</dt><dd>阶段 {status.activePhase.phaseNo}</dd></div>}
            </dl>
            {status.latestFailure
              ? <p className="muted">最近失败：{status.latestFailure.kind}
                {status.latestFailure.version ? ` · v${status.latestFailure.version}` : ''}</p>
              : <p className="muted">尚无已知失败。</p>}
            <a href="/rsi.html">查看自迭代阶段</a>
          </> : <p className="muted">读取中。</p>}
        </section>
      </aside>

      <main aria-label="任务详情">
        {notice && <p role="alert" className="notice">{notice}</p>}
        <Improvements />
        {detail ? <>
          <section className="panel work">
            <div className="work-heading">
              <div><div className="mini-label">计划 v{detail.task.version}{isClip ? ` · 目标 ${numeric(detail.task.input.targetSeconds)} 秒` : ''}</div>
                <h1>{detail.task.title}</h1></div>
              <Status status={detail.task.status} />
            </div>

            {detail.task.goal && <section aria-label="任务目标">
              <p><strong>{detail.task.goal.objective}</strong></p>
              <ul>{detail.task.goal.acceptance.map((criterion, index) => <li key={index}>{criterion}</li>)}</ul>
              {detail.task.goal.constraints && <p className="muted">{detail.task.goal.constraints.join(' · ')}</p>}
            </section>}

            {routing && <p className="mini-label" aria-label="动态路由摘要">
              路由档位：{routing.profile}（{routing.rule}） · 预估成本 {routing.totalCostMinor} · 步数 {routing.totalSteps} · 摘要 {routing.decisionDigest.slice(0, 12)}
            </p>}

            <ol className="steps" aria-label="执行步骤">
              {currentSteps.map(step => <li key={step.id} data-state={step.status}>
                <span className="step-dot" aria-hidden="true" />
                <div><strong>{stepNames[step.key] ?? step.key}</strong><small>
                  {stepStates[step.status]}{step.attempt > 1 ? ` · 第 ${step.attempt} 次接手` : ''}
                </small></div>
                {step.error && <p className="step-error">{step.error}</p>}
              </li>)}
            </ol>

            {detail.delivery && receipt && isClip && <div className="result">
              <video key={detail.delivery.previewUrl} src={detail.delivery.previewUrl} controls playsInline preload="metadata" aria-label="短片预览" />
              <div className="evidence">
                <h2>技术验收</h2>
                <dl>
                  <div><dt>实际时长</dt><dd>{numeric(receipt.seconds)} 秒</dd></div>
                  <div><dt>原片区间</dt><dd>{numeric(receipt.start)}–{numeric(receipt.end)} 秒</dd></div>
                  <div><dt>画面</dt><dd>{numeric(receipt.width)} × {numeric(receipt.height)}</dd></div>
                  <div><dt>完整歌词</dt><dd>{numeric(receipt.lineCount)} 句</dd></div>
                </dl>
                <p className="muted">{Array.isArray(receipt.checks) && receipt.checks.join(' · ')}</p>
                <a href={detail.delivery.previewUrl} download="mv-excerpt.mp4">下载短片</a>
                {detail.task.status === 'review' && <>
                  <p>看片后确认是否交付。</p>
                  <div className="decisions">
                    <button className="primary" disabled={busy} onClick={() => decide('accept')}>通过并交付</button>
                    <button disabled={busy} onClick={() => decide('reject')}>退回</button>
                  </div>
                </>}
              </div>
            </div>}

            {detail.delivery && !isClip && <div className="result">
              <div className="evidence">
                <h2>汇总交付</h2>
                <p className="muted">已生成可核对的 JSON 汇总。</p>
                <a href={detail.delivery.previewUrl} download="summary.json">下载汇总</a>
                {detail.task.status === 'review' && <>
                  <p>核对汇总后确认是否交付。</p>
                  <div className="decisions">
                    <button className="primary" disabled={busy} onClick={() => decide('accept')}>通过并交付</button>
                    <button disabled={busy} onClick={() => decide('reject')}>退回</button>
                  </div>
                </>}
              </div>
            </div>}

            {detail.task.status !== 'delivered' && isClip && <details className="replan">
              <summary>修改计划</summary>
              <form onSubmit={replan}>
                <label>新的目标时长（秒）
                  <input type="number" min={20} max={35} value={Number.isFinite(revisionTarget) ? revisionTarget : ''}
                    onChange={event => setRevisionTarget(event.target.valueAsNumber)} required />
                </label>
                <button disabled={busy} type="submit">重新派发</button>
              </form>
            </details>}
          </section>
          <TaskTreeView
            tree={tree}
            contexts={contexts}
            onSelectTask={select}
            selectedTaskId={selected}
            projectId={currentProjectId}
            loading={treeLoading}
            error={treeError}
          />
          <TraceDrilldown taskId={selected} />
          <AutoPolicyPanel />
          <PlatformRuntimePanel />
          <DevTracksPanel />
          <section className="panel trace">
            <h2>任务 Trace</h2>
            <ol>
              {detail.events.slice().reverse().map(event => <li key={event.seq}>
                <details>
                  <summary><span className="event-time">{time.format(new Date(event.at))}</span>
                    <strong>{eventNames[event.kind] ?? event.kind}</strong>
                    {typeof event.data.key === 'string' && <span>{stepNames[event.data.key] ?? event.data.key}</span>}
                    <span className="event-version">v{event.version}</span>
                  </summary>
                  <pre>{JSON.stringify(event.data, null, 2)}</pre>
                </details>
              </li>)}
            </ol>
          </section>
        </> : <section className="panel empty">
          <h1>{selected ? '正在读取任务' : '任务工作台'}</h1>
          <p>{selected ? '任务事件和交付产物将在这里显示。' : '从已确认的 ACP 成片派发短片任务。'}</p>
        </section>}
      </main>
    </div>
  </>;
}

createRoot(document.getElementById('root')!).render(<App />);
