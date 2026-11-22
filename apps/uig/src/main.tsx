import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpRight,
  Download,
  Inbox as InboxIcon,
  Radio,
  Send,
} from 'lucide-react';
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
import { numeric } from './lib/format.ts';
import { DEFAULT_VIEW, parseRoute, routeUrl, VIEW_TITLES, type Route } from './lib/routes.ts';
import { queryClient } from './lib/query.ts';
import { useAppStore, type ViewId } from './lib/store.ts';
import { SideRail } from './components/shell/side-rail.tsx';
import { TopBar } from './components/shell/top-bar.tsx';
import { CommandPalette } from './components/shell/command-palette.tsx';
import { Toaster, toast } from './components/shell/toaster.tsx';
import { Button } from './components/ui/button.tsx';
import { Field } from './components/ui/input.tsx';
import { StatusPill } from './components/ui/status-pill.tsx';
import { TooltipProvider } from './components/ui/tooltip.tsx';
import { InboxDigest } from './decision-inbox.tsx';
import { WorkersView } from './views/workers-view.tsx';import { PluginsView } from './views/plugins-view.tsx';
import { DevTracksView } from './views/dev-tracks-view.tsx';
import { InboxView } from './views/inbox-view.tsx';
import { RsiView } from './views/rsi-view.tsx';
import { TopologyView } from './views/topology-view.tsx';
import { FactoryView } from './views/factory-view.tsx';
import { PersonaProvider, usePersonaSources } from './components/persona/persona-provider.tsx';
import { PersonaDrawer } from './components/persona/persona-drawer.tsx';
import { DistrictPreviewPanel, OfficePreviewPanel, PersonaPreviewEntry } from './components/persona/team-preview.tsx';
import { PlatformTelemetry } from './components/persona/platform-telemetry.tsx';
import './styles/app.css';
import './improvements.css';
// sonner 自带样式表在构建期静态打进主 CSS；它的运行时注入会被 CSP 拒绝（见 vite.config.ts）。
import 'sonner/dist/styles.css';

const client = createClient();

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
  return <StatusPill status={status} />;
}

/* ==========================================================================
   工作台（总览 / 任务列表共用的主视图）
   ========================================================================== */

interface WorkbenchProps {
  /** 为真时渲染决策收件箱与派单栏（总览）；为假时只保留任务列表与详情（任务视图）。 */
  full: boolean;
  onSelectTask: (taskId: string) => void;
  onNavigate: (view: ViewId) => void;
  /** 由壳层提供，保证收件箱角标与顶栏一致。 */
  onInbox: (inbox: DecisionInboxView | null) => void;
  /**
   * 每次拿到新的看板快照就推一份给壳层。
   *
   * 壳层用这份快照喂命令面板的任务列表与顶栏角标；只靠壳层自己在挂载时读一次，
   * 切到其它视图后命令面板里的任务就会永久停在首帧，既没有新任务也看不到状态变化。
   */
  onBoard: (board: Workbench) => void;
  dispatchFocusToken: number;
}

function Workbench({ full, onSelectTask, onNavigate, onInbox, onBoard, dispatchFocusToken }: WorkbenchProps) {
  const persona = usePersonaSources();
  const [board, setBoard] = useState<Workbench | null>(null);
  // 平台遥测只保留一条读取链路：数据层按 7000ms 读 `/observability`（沿用迁移前的
  // 数值），这里直接消费它的快照。自己再轮询一遍会让同一份状态出现两个请求源，
  // 也会出现「面板显示 7 个任务、抽屉显示 6 个」这类自相矛盾。
  const status = persona.observability.data;
  const [inbox, setInbox] = useState<DecisionInboxView | null>(null);
  const [inboxError, setInboxError] = useState('');
  const [selected, setSelected] = useState<string | null>(() => parseRoute(location.search).taskId);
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
  const titleRef = useRef<HTMLInputElement | null>(null);
  const defaultTitle = board ? `《${board.source.title}》短版试剪` : '';

  // 连接状态要能被壳层读到（顶栏指示）。用自定义事件而不是再起一轮请求。
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('aap:connection', { detail: connected }));
  }, [connected]);

  const refreshBoard = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const next = await client.getWorkbench(signal);
        setBoard(next);
        // 同一份快照既留在本视图，也交给壳层（命令面板 + 顶栏），
        // 不让壳层再发一次 `/workbench`。
        onBoard(next);
        setConnected(true);
      } catch {
        if (!signal?.aborted) setConnected(false);
      }
    },
    [onBoard],
  );

  const refreshInbox = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const next = await client.getDecisionInbox(signal);
        setInbox(next);
        setInboxError('');
        onInbox(next);
      } catch {
        if (!signal?.aborted) setInboxError('待决收件箱暂时无法读取。');
      }
    },
    [onInbox],
  );

  const refreshStatus = useCallback(async () => {
    // 平台遥测由数据层统一按 7000ms 读取（沿用迁移前的数值）。这里只保留一个显式的
    // 补拉入口：派单与验收完成后立即刷新队列读数，而不是再起一个独立轮询——
    // 两个请求源会让同一份状态出现两种快照。
    try {
      await persona.reload(['observability']);
    } catch {
      // 遥测是旁路信息，失败不阻塞主流程；错误由数据层如实呈现。
    }
  }, [persona]);

  // 派单 / 审批 / 验收之后补拉一次队列读数（不建定时器）。
  const syncTelemetry = useCallback(() => {
    void refreshStatus();
  }, [refreshStatus]);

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
    // 回到前台立即同步一次，用户切回来时看到的是最新状态而不是上一轮快照。
    const onVisible = () => {
      if (!document.hidden) syncNow();
    };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);

    void syncBoard();
    void syncInbox();
    return () => {
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
      controller.abort();
    };
  }, [refreshBoard, refreshInbox]);

  useEffect(() => {
    if (!selected && board?.tasks[0]) setSelected(board.tasks[0].id);
  }, [board, selected]);

  // 拟人投影共享同一份任务快照：工作台按 900ms 读到的看板直接推给数据层，
  // 抽屉与办公室大盘因此不会另发一次 `/workbench`（设计稿 §3.4「一条状态、三个消费者」）。
  const pushTasks = persona.pushTasks;
  const pushTree = persona.pushTree;
  const pushDetail = persona.pushDetail;
  useEffect(() => {
    if (board) pushTasks(board.tasks);
  }, [board, pushTasks]);
  useEffect(() => {
    if (!selected || !detail) return;
    pushDetail(selected, detail);
  }, [selected, detail, pushDetail]);
  useEffect(() => {
    if (!selected || !tree) return;
    pushTree(selected, tree, treeError);
  }, [selected, tree, treeError, pushTree]);

  // 「快速派单」：滚到派单表单并把焦点放到任务名称上。
  useEffect(() => {
    if (dispatchFocusToken === 0) return;
    const input = titleRef.current;
    if (!input) return;
    input.scrollIntoView({ block: 'center', behavior: 'smooth' });
    input.focus();
  }, [dispatchFocusToken]);

  useEffect(() => {
    setDetail(null);
    setTree(null);
    setContexts([]);
    setRouting(null);
    setTreeError('');
    setTreeLoading(Boolean(selected));
    setNotice('');
    if (!selected) return;
    // 路由写回：始终带上 view，保证刷新后仍停在同一视图（旧版只写 task）。
    const view = parseRoute(location.search).view;
    history.replaceState(null, '', routeUrl({ view, taskId: selected }));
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
        setBoard(previous =>
          previous && {
            ...previous,
            tasks: previous.tasks.map(task => (task.id === next.task.id ? next.task : task)),
          },
        );
        const projectId = extractProjectId(next);
        if (projectId) {
          void client
            .listTaskContexts(selected, projectId, controller.signal)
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
          void client
            .getRoutingDecision(selected, projectId, controller.signal)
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
    return () => {
      controller.abort();
      stream?.close();
    };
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
      syncTelemetry();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '操作失败。');
    } finally {
      setBusy(false);
    }
  }

  async function decideApproval(approvalId: string, decision: 'approved' | 'rejected') {
    await client.decideApproval(approvalId, { decision, decisionBy: 'operator' });
    await Promise.all([refreshInbox(), refreshBoard()]);
    syncTelemetry();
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
      selectTask(task.id);
      toast.success('任务已派单', { description: body.title });
    });
  }

  // 选择任务：写 URL（带 view）并由壳层同步 store 里的 taskId。
  const selectTask = useCallback(
    (taskId: string) => {
      setSelected(taskId);
      const view = parseRoute(location.search).view;
      history.replaceState(null, '', routeUrl({ view, taskId }));
      onSelectTask(taskId);
    },
    [onSelectTask],
  );

  function decide(decision: 'accept' | 'reject') {
    if (!detail?.delivery) return;
    const { task, delivery } = detail;
    void mutation(async () => {
      await client.decideTask(task.id, { version: task.version, sha256: delivery.sha256, decision });
      if (decision === 'accept') toast.success('已记录：通过并交付');
      else toast.message('已记录：退回，可修改计划后重新派发');
    });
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

  const detailPane = (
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
              <Status status={detail.task.status} />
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
                        <Button variant="primary" disabled={busy} onClick={() => decide('accept')}>
                          通过并交付
                        </Button>
                        <Button disabled={busy} onClick={() => decide('reject')}>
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
                        <Button variant="primary" disabled={busy} onClick={() => decide('accept')}>
                          通过并交付
                        </Button>
                        <Button disabled={busy} onClick={() => decide('reject')}>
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
                <form onSubmit={replan}>
                  <Field label="新的目标时长（秒）">
                    <input
                      type="number"
                      min={20}
                      max={35}
                      value={Number.isFinite(revisionTarget) ? revisionTarget : ''}
                      onChange={event => setRevisionTarget(event.target.valueAsNumber)}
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
            onSelectTask={selectTask}
            selectedTaskId={selected}
            projectId={currentProjectId}
            loading={treeLoading}
            error={treeError}
          />
          <TraceDrilldown taskId={selected} />
          <AutoPolicyPanel />
          <PlatformRuntimePanel />
          <DevTracksPanel />

          <section className="panel persona-board-panel" aria-label="拟人团队视图">
            <OfficePreviewPanel onlyTaskId={selected} title="当前任务的拟人团队" />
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
          <h1>{selected ? '正在读取任务' : '任务工作台'}</h1>
          <p>{selected ? '任务事件和交付产物将在这里显示。' : '从已确认的 ACP 成片派发短片任务。'}</p>
        </section>
      )}
    </main>
  );

  const sidebar = (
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
          <form onSubmit={submit}>
            <Field label="任务名称">
              <input
                ref={titleRef}
                value={title}
                onChange={event => setTitle(event.target.value)}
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
                onChange={event => setTarget(event.target.valueAsNumber)}
                required
              />
            </Field>
            <Button className="full" variant="primary" type="submit" disabled={busy || !connected}>
              派发短片任务
            </Button>
          </form>
          <GoalTaskForm disabled={busy || !connected} dispatch={dispatch} />
          <PersonaPreviewEntry taskId={selected} />
        </section>
      )}

      <section className="panel list">
        <div className="work-heading">
          <h2>最近任务</h2>
          {board && <span className="mini-label">{board.tasks.length} 个</span>}
        </div>
        {board?.tasks.length ? (
          <ul>
            {board.tasks.map(task => (
              <li key={task.id}>
                <button
                  className={selected === task.id ? 'task-link active' : 'task-link'}
                  onClick={() => selectTask(task.id)}
                  aria-current={selected === task.id ? 'true' : undefined}
                >
                  <strong>{task.title}</strong>
                  <Status status={task.status} />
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

  return (
    <>
      {full && (
        <div className="viewport">
          <InboxDigest inbox={inbox} onOpen={() => onNavigate('inbox')} />
          <DecisionInbox
            inbox={inbox}
            onApprove={id => decideApproval(id, 'approved')}
            onReject={id => decideApproval(id, 'rejected')}
            onSelectTask={selectTask}
            selectedTaskId={selected}
            error={inboxError}
          />
        </div>
      )}
      <div className="layout">
        {sidebar}
        {detailPane}
      </div>
    </>
  );
}

/* ==========================================================================
   应用壳层
   ========================================================================== */

function App() {
  const [route, setRoute] = useState<Route>(() => parseRoute(location.search));  const railExpanded = useAppStore(state => state.railExpanded);
  const setRailExpanded = useAppStore(state => state.setRailExpanded);
  const paletteOpen = useAppStore(state => state.paletteOpen);
  const setPaletteOpen = useAppStore(state => state.setPaletteOpen);
  const setStoreTaskId = useAppStore(state => state.setTaskId);
  const setView = useAppStore(state => state.setView);

  const [inbox, setInbox] = useState<DecisionInboxView | null>(null);
  const [connected, setConnected] = useState(false);
  const [board, setBoard] = useState<Workbench | null>(null);
  const [dispatchFocusToken, setDispatchFocusToken] = useState(0);
  const drawerOpen = useAppStore(state => state.selectedEntity !== null);

  // 首帧读一次「上次的导航形态」，只影响本地布局，不做任何网络访问。
  useEffect(() => {
    try {
      if (localStorage.getItem('aap.uig.rail') === 'expanded') setRailExpanded(true);
    } catch {
      /* 隐私模式下忽略。 */
    }
  }, [setRailExpanded]);

  useEffect(() => {
    try {
      localStorage.setItem('aap.uig.rail', railExpanded ? 'expanded' : 'collapsed');
    } catch {
      /* 忽略。 */
    }
  }, [railExpanded]);

  // 地址栏变化（前进/后退、外部链接）时重新解析路由。
  useEffect(() => {
    const onPop = () => setRoute(parseRoute(location.search));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    setView(route.view);
  }, [route.view, setView]);

  const navigate = useCallback((view: ViewId) => {
    const next: Route = { view, taskId: parseRoute(location.search).taskId };
    history.pushState(null, '', routeUrl(next));
    setRoute(next);
  }, []);

  const selectTask = useCallback(
    (taskId: string) => {
      setStoreTaskId(taskId);
      const view = parseRoute(location.search).view;
      history.replaceState(null, '', routeUrl({ view, taskId }));
      setRoute(current => ({ ...current, view, taskId }));
    },
    [setStoreTaskId],
  );

  const quickDispatch = useCallback(() => {
    if (parseRoute(location.search).view !== DEFAULT_VIEW) navigate(DEFAULT_VIEW);
    setDispatchFocusToken(token => token + 1);
  }, [navigate]);

  // 收件箱由工作台推上来的那份快照驱动，壳层不另发请求。
  const onInbox = useCallback((next: DecisionInboxView | null) => setInbox(next), []);

  /**
   * 壳层的看板快照（命令面板与顶栏角标的数据源）。
   *
   * 工作台每 900ms 同步到手的最新看板会经 `onBoard` 推上来，因此总览 / 任务视图里
   * 命令面板的任务列表始终是最新的，壳层也不必另发一次 `/workbench`。
   *
   * **只在命令面板真正用得上的字段变化时才更新**：工作台每 900ms 都会送来新对象，
   * 若照单全收，`App` 就会每 900ms 整树重渲染一次（连带 `PersonaProvider` 的
   * value、工厂画布与抽屉），代价远大于收益。命令面板只显示任务的 id / 标题 / 状态，
   * 这三项都没变就没有可观察的差异，直接跳过。
   */
  const paletteSignature = useRef<string | null>(null);
  const onBoard = useCallback((next: Workbench) => {
    const signature = next.tasks.map(task => `${task.id}\u0000${task.status}\u0000${task.title}`).join('\u0001');
    // 用 `null` 而不是空串做初值：空看板的签名恰好也是空串，若用空串，首个
    // 「零任务」快照会被误判成重复而永远不落地。
    if (signature === paletteSignature.current) return;
    paletteSignature.current = signature;
    setBoard(next);
  }, []);

  // 连接状态由工作台广播的自定义事件搬运（顶栏指示器用），不承担数据职责。
  useEffect(() => {
    const onConnection = (event: Event) => {
      const detail = (event as CustomEvent<boolean>).detail;
      if (typeof detail === 'boolean') setConnected(detail);
    };
    window.addEventListener('aap:connection', onConnection);
    return () => window.removeEventListener('aap:connection', onConnection);
  }, []);

  /**
   * 非工作台视图（收件箱 / Worker / 插件 / 工厂 / 拓扑…）的看板读取。
   *
   * 这些视图里没有工作台在跑 900ms 同步，命令面板的「切换任务」分组与顶栏角标
   * 就只剩首帧快照。这里用 `['workbench']` 这个**共享缓存键**读一次：
   * `PersonaProvider` 在工厂视图下也在观察同一个键，TanStack 因此只会向服务端
   * 发一次请求（一条状态、一个来源），不会出现壳层与数据层各拉一份快照。
   *
   * 这两处读取都是**进入视图 / 打开命令面板**这类用户动作触发的，不是轮询，
   * 因此不影响任何「折叠态零请求」断言（那两条断言都在总览页，且命令面板在
   * e2e 里从头到尾没被打开）。失败不动旧快照，避免把一次偶发失败变成命令面板里
   * 的空任务列表。
   */
  const workbenchServed = route.view === 'overview' || route.view === 'tasks';
  const shellWorkbench = useQuery({
    queryKey: ['workbench'],
    queryFn: ({ signal }) => client.getWorkbench(signal),
    // 工作台视图里有实时同步在喂 `onBoard`，这里不必也不该再发请求。
    enabled: !workbenchServed,
    // 与全局默认同口径：3 秒内视为新鲜，避免进视图即重复拉取。
    staleTime: 3_000,
  });
  const shellBoard = shellWorkbench.data;
  useEffect(() => {
    if (shellBoard) onBoard(shellBoard);
  }, [shellBoard, onBoard]);
  useEffect(() => {
    if (shellWorkbench.isSuccess) setConnected(true);
    else if (shellWorkbench.isError) setConnected(false);
  }, [shellWorkbench.isSuccess, shellWorkbench.isError]);

  // 命令面板打开时补读一次：用户此刻正要找任务，看到的不该是进视图那一刻的快照。
  const queryClientRef = useQueryClient();
  useEffect(() => {
    if (!paletteOpen || workbenchServed) return;
    void queryClientRef.refetchQueries({ queryKey: ['workbench'], exact: true });
  }, [paletteOpen, workbenchServed, queryClientRef]);

  const paletteTasks = useMemo(
    () => (board?.tasks ?? []).map(task => ({ id: task.id, title: task.title, status: task.status })),
    [board],
  );

  // 折叠态也可以是「真的折叠」：屏幕阅读器仍能从 aria-label 拿到名称。
  const railState = railExpanded ? 'expanded' : 'collapsed';

  const content = (() => {
    switch (route.view) {
      case 'overview':
        return (
          <Workbench full onSelectTask={selectTask} onNavigate={navigate} onInbox={onInbox} onBoard={onBoard} dispatchFocusToken={dispatchFocusToken} />
        );
      case 'tasks':
        return (
          <Workbench full={false} onSelectTask={selectTask} onNavigate={navigate} onInbox={onInbox} onBoard={onBoard} dispatchFocusToken={dispatchFocusToken} />
        );
      case 'inbox':
        return <InboxView />;
      case 'workers':
        return <WorkersView />;
      case 'plugins':
        return <PluginsView />;
      case 'dev-tracks':
        return <DevTracksView />;
      case 'rsi':
        return <RsiView />;
      case 'factory':
        // 静态接入极轻外壳：`three` / `@react-three/*` 由壳内 `lazy()` 按需加载，
        // 首屏 `modulepreload` 因此绝不包含 3D 引擎。
        return <FactoryView />;
      case 'topology':
        // 静态接入：`TopologyView` 只是轻壳（file 内 `lazy()` 掉引擎层），
        // 所以首屏只多一个几千字节的壳，`@xyflow/react` + dagre 仍按需加载。
        return <TopologyView />;
      default:
        return (
          <Workbench full onSelectTask={selectTask} onNavigate={navigate} onInbox={onInbox} onBoard={onBoard} dispatchFocusToken={dispatchFocusToken} />
        );
    }
  })();

  return (
    <TooltipProvider delayDuration={260} skipDelayDuration={120}>
      <PersonaProvider view={route.view} drawerOpen={drawerOpen}>
        <div className="app-frame" data-rail={railState} data-drawer={drawerOpen ? 'open' : 'closed'}>
          <SideRail
            view={route.view}
            expanded={railExpanded}
            pending={inbox?.totalPending ?? 0}
            onNavigate={navigate}
            onToggle={() => setRailExpanded(!railExpanded)}
          />
          <div className="app-main-col">
            <TopBar
              connected={connected}
              pending={inbox?.totalPending ?? 0}
              onOpenPalette={() => setPaletteOpen(true)}
              onQuickDispatch={quickDispatch}
            />
            {/* 顶栏下方的遥测条：Phase 0 的两处真实只读投影（连接池水位 + 双通道发行）。
                `TopBar` 本身是既有壳层组件，这里不改它的结构，只在它下面挂一条独立
                的玻璃条——e2e 的「本机已连接」就绪信号因此完全不受影响。 */}
            <div className="top-telemetry-bar">
              <PlatformTelemetry variant="compact" />
            </div>
            <div className="flex-1">
              {/* 工厂视图是全屏沉浸大盘：不渲染常规 `.view-heading`，让画布占满视口。
                  其余视图一字不变。 */}
              {route.view !== 'overview' && route.view !== 'factory' && (
                <div className="viewport pb-0">
                  <div className="view-heading">
                    <div>
                      <div className="mini-label">AAP / {VIEW_TITLES[route.view]}</div>
                      <h1>{VIEW_TITLES[route.view]}</h1>
                    </div>
                  </div>
                </div>
              )}
              {content}
            </div>
          </div>
          <PersonaDrawer />
        </div>

        <CommandPalette
          open={paletteOpen}
          onOpenChange={setPaletteOpen}
          tasks={paletteTasks}
          selectedTaskId={route.taskId}
          onNavigate={navigate}
          onSelectTask={id => {
            navigate('tasks');
            selectTask(id);
          }}
          onQuickDispatch={quickDispatch}
        />
        <Toaster />
      </PersonaProvider>
    </TooltipProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queryClient}>
    <App />
  </QueryClientProvider>,
);
