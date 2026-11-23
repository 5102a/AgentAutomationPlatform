/**
 * 样式表必须**排在所有组件导入之前**，且 `app.css` 必须排第一。
 *
 * 全站的组件样式现在都写在 Tailwind 的 `@layer components` 层里
 * （`styles/app.css`、`styles/persona.css`、`styles/topology.css`、
 * `styles/factory.css`）。层序由「哪份样式表先求值」决定：只有 `app.css`
 * 里的 `@import "tailwindcss"` 会声明 `theme → base → components →
 * utilities`。若其它样式表先求值（`views/topology-view.tsx` 与
 * `views/factory-view.tsx` 都会静态导入各自的 CSS，而它们在本文件里是普通
 * 组件导入），`components` 层会抢在 `base` 之前注册，base 的重置规则反压到
 * 组件之上——实测后果是侧栏内边距与描边当场丢失。
 *
 * 顺序固定为：`app.css` → `persona.css` → `improvements.css` → `sonner`。
 * 前两者同在 components 层、按此顺序叠加；sonner 是未分层的第三方表
 * （未分层永远胜过分层，位置不影响结果）。
 */
import './styles/app.css';
import './styles/persona.css';
import './improvements.css';
// sonner 自带样式表在构建期静态打进主 CSS；它的运行时注入会被 CSP 拒绝（见 vite.config.ts）。
import 'sonner/dist/styles.css';

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createClient,
  type CreateTask,
  type DecisionInboxView,
  type RoutingDecisionView,
  type SharedContextView,
  type TaskDetail,
  type TaskTreeView as TaskTreeData,
  type Workbench,
} from '@aap/sdk';
import { InboxView } from './views/inbox-view.tsx';
import { WorkersView } from './views/workers-view.tsx';
import { PluginsView } from './views/plugins-view.tsx';
import { DevTracksView } from './views/dev-tracks-view.tsx';
import { RsiView } from './views/rsi-view.tsx';
import { TopologyView } from './views/topology-view.tsx';
import { FactoryView } from './views/factory-view.tsx';
import { TaskBoard } from './components/workbench/task-board.tsx';
import { TaskDetailPane, currentProjectIdOf } from './components/workbench/task-detail.tsx';
import { SideRail } from './components/shell/side-rail.tsx';
import { TopBar } from './components/shell/top-bar.tsx';
import { CommandPalette } from './components/shell/command-palette.tsx';
import { Toaster, toast } from './components/shell/toaster.tsx';
import { TooltipProvider } from './components/ui/tooltip.tsx';
import { InboxDigest, DecisionInbox } from './decision-inbox.tsx';
import { DEFAULT_VIEW, parseRoute, routeUrl, VIEW_TITLES, type Route } from './lib/routes.ts';
import { queryClient } from './lib/query.ts';
import { useAppStore, type ViewId } from './lib/store.ts';
import { PersonaProvider, usePersonaSources } from './components/persona/persona-provider.tsx';
import { PersonaDrawer } from './components/persona/persona-drawer.tsx';
import { PlatformTelemetry } from './components/persona/platform-telemetry.tsx';

const client = createClient();


/* ==========================================================================
   工作台协调器（总览 / 任务列表共用的主视图）
   ========================================================================== */

/** 看板与收件箱的同步间隔：900ms 是人手可感知的决策延迟上限（沿用迁移前基线）。 */
const SYNC_INTERVAL_MS = 900;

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

/**
 * 工作台协调器：只管「取数 + 写操作 + 选中态」，版式全部交给
 * `components/workbench/task-board.tsx` 与 `task-detail.tsx`。
 *
 * **看板与收件箱的轮询交给 TanStack Query**（M7 Wave 1C / F-07）。此前是一组手写的
 * `setInterval(syncNow, 900)` 加两个 in-flight 布尔锁，同时还要自己处理
 * 「后台标签页不轮询」和「回到前台补一次」。现在这些语义由查询层的标准选项承担：
 *
 * - `refetchInterval: 900` —— 900ms 一轮，与迁移前手写定时器同一数值；
 * - `refetchIntervalInBackground: false` —— 后台标签页零轮询（查询层的定时器在
 *   失焦时不触发，而不是「触发后自己判断跳过」）；
 * - `refetchOnWindowFocus: true` —— 回到前台立即补一次，用户看到的是最新快照；
 * - 慢响应自动去重 —— 查询层对同一 key 的在途请求自带去重，不必再维护布尔锁。
 *
 * 写操作（派单 / 审批 / 验收 / 改计划）完成后用 `invalidateQueries` 触发立即重取，
 * 决策延迟仍是秒级。
 */
function Workbench({ full, onSelectTask, onNavigate, onInbox, onBoard, dispatchFocusToken }: WorkbenchProps) {
  const persona = usePersonaSources();
  const queryClient = useQueryClient();
  // 平台遥测只保留一条读取链路：数据层按 7000ms 读 `/observability`（沿用迁移前的
  // 数值），这里直接消费它的快照。自己再轮询一遍会让同一份状态出现两个请求源，
  // 也会出现「面板显示 7 个任务、抽屉显示 6 个」这类自相矛盾。
  const status = persona.observability.data;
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
  const [notice, setNotice] = useState('');
  const pendingRequest = useRef<{ key: string; payload: string } | null>(null);
  const titleRef = useRef<HTMLInputElement | null>(null);

  /* ------------------------------------------------------------------ */
  /* 数据层：看板与收件箱都由查询层同步（共享缓存键，写后立即重取）        */
  /* ------------------------------------------------------------------ */

  const boardQuery = useQuery({
    queryKey: ['workbench'],
    queryFn: ({ signal }) => client.getWorkbench(signal),
    refetchInterval: SYNC_INTERVAL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    // 900ms 的轮询本身已覆盖新鲜度，`staleTime` 保持 0，避免两次重取被判定为「不新鲜」以外的理由跳过。
    staleTime: 0,
  });
  const inboxQuery = useQuery({
    queryKey: ['workbench', 'inbox'],
    queryFn: ({ signal }) => client.getDecisionInbox(signal),
    refetchInterval: SYNC_INTERVAL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    staleTime: 0,
  });

  const board = boardQuery.data ?? null;
  const inbox = inboxQuery.data ?? null;
  const inboxError = inboxQuery.isError ? '待决收件箱暂时无法读取。' : '';
  const connected = boardQuery.isSuccess;

  // 同一份快照既留在本视图，也交给壳层（命令面板 + 顶栏），不让壳层再发一次 `/workbench`。
  useEffect(() => {
    if (boardQuery.data) onBoard(boardQuery.data);
  }, [boardQuery.data, onBoard]);
  // 收件箱同理：壳层只消费这份快照，不另发请求。
  useEffect(() => {
    if (inboxQuery.data) onInbox(inboxQuery.data);
  }, [inboxQuery.data, onInbox]);
  // 连接状态要能被壳层读到（顶栏指示）。用自定义事件而不是再起一轮请求。
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('aap:connection', { detail: connected }));
  }, [connected]);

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
        // 详情经 SSE 先到一步时，把同一个任务写回看板的查询缓存，让左侧列表的状态胶囊
        // 与详情同步刷新，而不是等下一轮 900ms 轮询。写的是缓存而不是副本：
        // 下一次轮询返回服务端快照时会照常覆盖，不会留下两份逐渐分叉的状态。
        queryClient.setQueryData<Workbench>(['workbench'], previous =>
          previous
            ? { ...previous, tasks: previous.tasks.map(task => (task.id === next.task.id ? next.task : task)) }
            : previous,
        );
        const projectId = currentProjectIdOf(next);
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
  }, [selected, queryClient]);

  useEffect(() => {
    if (detail) setRevisionTarget(Number(detail.task.input.targetSeconds));
  }, [detail?.task.id, detail?.task.version]);

  /**
   * 写操作统一出口：置 busy、清提示、跑动作、刷新看板/收件箱/遥测。
   *
   * 刷新走 `invalidateQueries`：派单与验收之后立即重取，决策延迟仍是秒级，
   * 而不用等下一轮 900ms 定时器。
   */
  const mutation = useCallback(
    async (run: () => Promise<unknown>) => {
      setBusy(true);
      setNotice('');
      try {
        await run();
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['workbench'], exact: true }),
          queryClient.invalidateQueries({ queryKey: ['workbench', 'inbox'], exact: true }),
          persona.reload(['observability']),
        ]);
      } catch (error) {
        setNotice(error instanceof Error ? error.message : '操作失败。');
      } finally {
        setBusy(false);
      }
    },
    [queryClient, persona],
  );

  const decideApproval = useCallback(
    async (approvalId: string, decision: 'approved' | 'rejected') => {
      await client.decideApproval(approvalId, { decision, decisionBy: 'operator' });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workbench', 'inbox'], exact: true }),
        queryClient.invalidateQueries({ queryKey: ['workbench'], exact: true }),
        persona.reload(['observability']),
      ]);
    },
    [queryClient, persona],
  );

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

  const dispatch = useCallback(
    (body: CreateTask) => {
      const payload = JSON.stringify(body);
      if (pendingRequest.current?.payload !== payload) pendingRequest.current = { key: crypto.randomUUID(), payload };
      const key = pendingRequest.current.key;
      void mutation(async () => {
        const task = await client.createTask(body, key);
        pendingRequest.current = null;
        selectTask(task.id);
        toast.success('任务已派单', { description: body.title });
      });
    },
    [mutation, selectTask],
  );

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!board) return;
    const fallback = `《${board.source.title}》短版试剪`;
    dispatch({ workflow: board.workflow, title: (title || fallback).trim(), input: { targetSeconds: target } });
  }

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
    if (!detail || detail.task.workflow !== 'mv.excerpt.v1') return;
    const { task } = detail;
    void mutation(() => client.replanTask(task.id, { version: task.version, input: { targetSeconds: revisionTarget } }));
  }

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
        <TaskBoard
          full={full}
          board={board}
          selectedTaskId={selected}
          busy={busy}
          connected={connected}
          status={status}
          title={title}
          target={target}
          titleRef={titleRef}
          onTitleChange={setTitle}
          onTargetChange={setTarget}
          onSubmit={submit}
          onDispatch={dispatch}
          onSelectTask={selectTask}
          onNavigate={onNavigate}
        />
        <TaskDetailPane
          selectedTaskId={selected}
          detail={detail}
          tree={tree}
          treeLoading={treeLoading}
          treeError={treeError}
          contexts={contexts}
          routing={routing}
          notice={notice}
          busy={busy}
          revisionTarget={revisionTarget}
          onRevisionTargetChange={setRevisionTarget}
          onSelectTask={selectTask}
          onDecide={decide}
          onReplan={replan}
        />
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
