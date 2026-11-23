import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import {
  createClient,
  type DecisionInboxView,
  type DevTrackListView,
  type DomainPluginCatalogView,
  type IntegrationBatchListView,
  type Observability,
  type OptimizerTracksView,
  type ReleaseInfo,
  type TaskDetail,
  type TaskSummary,
  type TaskTreeView,
  type WorkerListView,
} from '@aap/sdk';
import type { ViewId } from '../../lib/store.ts';
import {
  buildDistricts,
  buildOfficeBoard,
  MAX_RENDERED_OFFICES,
  type Availability,
  type DistrictBundle,
  type OfficeBoard,
  type OfficeModel,
  type SourceState,
} from '../../lib/projection.ts';

const client = createClient();

/**
 * 拟人检查抽屉的共享数据层。
 *
 * 为什么要有这一层：抽屉与业务视图必须**读同一份快照**。`docs/m6-uig-plan.md`
 * §2.4 把「折叠态零请求」写成 e2e 硬断言，而 §3.4 要求「一条状态、三个消费者」——
 * 视图、抽屉、将来的画布都从这里取数，各自再发一份请求就会让计数失真，也会出现
 * 「面板显示 3 台 Worker、抽屉显示 2 台」这类自相矛盾。
 *
 * 读取门控（唯一的开关是 `view` 与抽屉是否打开）：
 *
 * | 来源 | 什么时候真正请求 |
 * | --- | --- |
 * | `inbox` | 收件箱视图，或抽屉打开（打开时读一次，不轮询） |
 * | `observability` / `release` | 任意视图（不是折叠态白名单里的五条） |
 * | `workers` | Worker 池视图 |
 * | `plugins` / `optimizer` | 插件与优化器视图 |
 * | `devTracks` / `integrations` | 开发轨道视图 |
 * | 任务树 / 任务详情 | 抽屉打开某个任务时，按需读一次 |
 *
 * 折叠态因此**一次请求都不会发**（`enabled: false` 时 TanStack Query 不发起请求，
 * 也不在窗口聚焦时补发）。
 */

export type SourceName =
  | 'workflows'
  | 'inbox'
  | 'observability'
  | 'release'
  | 'workers'
  | 'plugins'
  | 'optimizer'
  | 'devTracks'
  | 'integrations';

export const SOURCE_KEYS: Record<SourceName, QueryKey> = {
  workflows: ['workflows'],
  inbox: ['persona', 'inbox'],
  observability: ['persona', 'observability'],
  release: ['persona', 'release'],
  workers: ['workers', 'view'],
  plugins: ['plugins', 'view'],
  optimizer: ['optimizer', 'view'],
  devTracks: ['dev-tracks', 'view'],
  integrations: ['integrations', 'view'],
};

interface TreeEntry {
  tree: TaskTreeView | null;
  message: string;
}

export interface PersonaSources {
  view: ViewId;
  drawerOpen: boolean;
  inbox: SourceState<DecisionInboxView>;
  observability: SourceState<Observability>;
  release: SourceState<ReleaseInfo>;
  workers: SourceState<WorkerListView>;
  plugins: SourceState<DomainPluginCatalogView>;
  optimizer: SourceState<OptimizerTracksView>;
  devTracks: SourceState<DevTrackListView>;
  integrations: SourceState<IntegrationBatchListView>;
  /** 重新读取某一组来源（与既有面板「重新读取」同一语义：手动触发，不轮询）。 */
  reload: (names: readonly SourceName[]) => Promise<void>;
  /** 处于 pending 审批的任务 ID（来自 `/inbox`，跨块共享的同一份事实）。 */
  awaitingApproval: ReadonlySet<string>;
  /** 按需读取的任务树：只在抽屉打开某个任务时发一次请求。 */
  trees: Readonly<Record<string, TreeEntry>>;
  ensureTree: (taskId: string) => void;
  /** 按需读取的任务详情（用于交付 SHA 与步骤时间线）。 */
  details: Readonly<Record<string, TaskDetail | null>>;
  ensureDetail: (taskId: string) => void;
  /** 当前页面的任务列表（由工作台推入，绝不另发一次 `/workbench`）。 */
  tasks: readonly TaskSummary[];
  pushTasks: (tasks: readonly TaskSummary[]) => void;
  /** 工作台已经读到的任务树 / 详情，直接交给抽屉复用，避免重复请求。 */
  pushTree: (taskId: string, tree: TaskTreeView | null, message?: string) => void;
  pushDetail: (taskId: string, detail: TaskDetail | null) => void;
  board: OfficeBoard;
  districts: DistrictBundle;
  /** 按办公室 ID 找模型（抽屉解析实体时用）。 */
  officeOf: (taskId: string) => OfficeModel | null;
  platformAvailability: Availability;
}

const PersonaContext = createContext<PersonaSources | null>(null);

/** 保险：组件不在 Provider 内时给出可读的中文错误，而不是 undefined 崩溃。 */
export function usePersonaSources(): PersonaSources {
  const value = useContext(PersonaContext);
  if (value === null) throw new Error('拟人数据层必须在 PersonaProvider 内使用。');
  return value;
}

function describe(error: unknown): { error: string; status?: number } {
  if (error && typeof error === 'object' && 'status' in error) {
    const status = Number((error as { status: unknown }).status);
    const message =
      'message' in error && typeof (error as { message: unknown }).message === 'string'
        ? String((error as { message: unknown }).message)
        : `HTTP ${status}`;
    return { error: message, status };
  }
  if (error instanceof Error) return { error: error.message };
  return { error: '' };
}

function toSource<T>(query: {
  data: T | undefined;
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  isFetching: boolean;
}): SourceState<T> {
  const problem = query.isError ? describe(query.error) : null;
  return {
    // 失败即作废旧快照：过期数据绝不当权威状态继续展示。
    data: query.isError ? null : (query.data ?? null),
    loading: query.isFetching && !query.isError,
    failed: query.isError,
    error: problem?.error ?? '',
    status: problem?.status,
  };
}

/**
 * 记忆化的 `toSource`。
 *
 * 为什么必须记忆化：`toSource` 每次调用都返回一个新对象，而它的结果是
 * `board` / `districts` 两个大 memo 的依赖项——不记忆化时，Provider 的**任何**
 * 一次重渲染（例如另一个来源的轮询到点）都会让这两个投影全部重算，2.5D 场景
 * 随之整树重绘。依赖按字段拆开：TanStack Query 对同一份数据保持引用稳定，
 * 所以「数据没变」时这里返回的就是上一次那个对象。
 */
function useSource<T>(query: {
  data: T | undefined;
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  isFetching: boolean;
}): SourceState<T> {
  const { data, isLoading, isError, error, isFetching } = query;
  return useMemo(
    () => toSource({ data, isLoading, isError, error, isFetching }),
    [data, isLoading, isError, error, isFetching],
  );
}

/** 任务摘要的字段级浅比较：服务端每次轮询都会返回新对象，但内容通常是同一份。 */
function sameTaskSummary(left: readonly TaskSummary[], right: readonly TaskSummary[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    // 引用相同即整行相同（最常见的情况：TanStack 缓存未失效）。
    if (a === b) continue;
    // 引用不同就逐字段比。这六个字段覆盖了画布 / HUD / 抽屉的全部呈现依据：
    // `workflow` 决定办公室是团队项目还是执行工位，`input` / `goal` 只随
    // `version` 变化（replan 一定提版本），因此不必逐字节比较。
    if (
      a.id !== b.id ||
      a.status !== b.status ||
      a.version !== b.version ||
      a.updatedAt !== b.updatedAt ||
      a.title !== b.title ||
      a.workflow !== b.workflow
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 五个运行面板来源的读取门控。
 *
 * 与 `docs/m6-uig-plan.md` §2.4 的「街区跟随面板」一一对应：只有进入对应视图才读，
 * 抽屉在同一视图里复用同一份查询。总览页永远不读这五条。
 *
 * **工厂视图是唯一例外**（`view === 'factory'`）：2.5D 工厂把五座基础设施街区
 * 画成真实场景，必须看到全厂满血状态；因此工厂视图下这五条全部点亮，并每
 * `FACTORY_SYNC_MS` 同步一次真实任务列表。直接访问 `/?view=factory` 的用户不经过
 * `overview`，所以任务列表与任务树的补读也由这一支负责（见 `PersonaProvider`）。
 *
 * **`overview` 折叠态零请求红线不受影响**：这条分支只在 `view === 'factory'` 时为真，
 * `tests/browser.e2e.ts` 的折叠态请求计数断言仍为 0。
 */
export function sourceEnabled(view: ViewId, name: SourceName): boolean {
  const factory = view === 'factory';
  switch (name) {
    case 'inbox':
      return view === 'inbox' || factory;
    case 'workers':
      return view === 'workers' || factory;
    case 'plugins':
    case 'optimizer':
      return view === 'plugins' || factory;
    case 'devTracks':
    case 'integrations':
      return view === 'dev-tracks' || factory;
    case 'observability':
    case 'release':
    case 'workflows':
      // 遥测胶囊、发布港与分诊前台的工作流目录都不属于折叠态白名单里的五条：
      // 页面加载即可读（与迁移前的 `/observability` 同口径）。
      return true;
    default:
      return false;
  }
}

/** 工厂视图下工作台列表的同步间隔（与总览页 900ms 同一人手感知区间）。 */
const FACTORY_SYNC_MS = 3000;

export interface PersonaProviderProps {
  view: ViewId;
  /** 抽屉是否打开：打开时补读 `/inbox`（审批动作需要它），关闭后不再请求。 */
  drawerOpen: boolean;
  children: ReactNode;
}

export function PersonaProvider({ view, drawerOpen, children }: PersonaProviderProps) {
  const queryClient = useQueryClient();
  const [tasks, setTasks] = useState<readonly TaskSummary[]>([]);
  const [trees, setTrees] = useState<Record<string, TreeEntry>>({});
  const [details, setDetails] = useState<Record<string, TaskDetail | null>>({});
  // 按需读取的去重集合：**只在组件生命周期内**记录「已经为这个任务发过请求」，
  // 不用「读过就不再读」的永久缓存——否则一次失败的读取会让抽屉永久显示旧结论。
  const attempted = useRef(new Set<string>());

  const enabled = useCallback(
    (name: SourceName) => (name === 'inbox' ? sourceEnabled(view, name) || drawerOpen : sourceEnabled(view, name)),
    [view, drawerOpen],
  );

  const workflowsQuery = useQuery({
    queryKey: SOURCE_KEYS.workflows,
    queryFn: ({ signal }) => client.listWorkflows(signal),
    enabled: enabled('workflows'),
    // 工作流目录由装配决定、运行期不变：读一次够用。
    staleTime: 5 * 60_000,
  });
  const inboxQuery = useQuery({
    queryKey: SOURCE_KEYS.inbox,
    queryFn: ({ signal }) => client.getDecisionInbox(signal),
    enabled: enabled('inbox'),
    // 收件箱视图沿用 900ms 的人手感知区间；仅为抽屉补读时不轮询。
    refetchInterval: view === 'inbox' && !document.hidden ? 900 : false,
    refetchIntervalInBackground: false,
  });
  const observabilityQuery = useQuery({
    queryKey: SOURCE_KEYS.observability,
    queryFn: ({ signal }) => client.getObservability(signal),
    enabled: enabled('observability'),
    refetchInterval: 7000,
    refetchIntervalInBackground: false,
  });
  const releaseQuery = useQuery({
    queryKey: SOURCE_KEYS.release,
    queryFn: ({ signal }) => client.getRelease(signal),
    enabled: enabled('release'),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });
  const workersQuery = useQuery({
    queryKey: SOURCE_KEYS.workers,
    queryFn: ({ signal }) => client.listWorkers(undefined, signal),
    enabled: enabled('workers'),
  });
  const pluginsQuery = useQuery({
    queryKey: SOURCE_KEYS.plugins,
    queryFn: ({ signal }) => client.listDomainPlugins(signal),
    enabled: enabled('plugins'),
  });
  const optimizerQuery = useQuery({
    queryKey: SOURCE_KEYS.optimizer,
    queryFn: ({ signal }) => client.getOptimizerTracks(signal),
    enabled: enabled('optimizer'),
  });
  const devTracksQuery = useQuery({
    queryKey: SOURCE_KEYS.devTracks,
    queryFn: ({ signal }) => client.listDevTracks({}, signal),
    enabled: enabled('devTracks'),
  });
  const integrationsQuery = useQuery({
    queryKey: SOURCE_KEYS.integrations,
    queryFn: ({ signal }) => client.listIntegrationBatches({}, signal),
    enabled: enabled('integrations'),
  });

  const inbox = useSource(inboxQuery);
  const workflows = useSource(workflowsQuery);
  const observability = useSource(observabilityQuery);
  const release = useSource(releaseQuery);
  const workers = useSource(workersQuery);
  const plugins = useSource(pluginsQuery);
  const optimizer = useSource(optimizerQuery);
  const devTracks = useSource(devTracksQuery);
  const integrations = useSource(integrationsQuery);

  const reload = useCallback(
    async (names: readonly SourceName[]) => {
      await Promise.all(
        names.map(name =>
          queryClient.refetchQueries({ queryKey: SOURCE_KEYS[name], type: 'all', exact: true }),
        ),
      );
    },
    [queryClient],
  );

  const ensureTree = useCallback((taskId: string) => {
    if (!taskId || attempted.current.has(`tree:${taskId}`) || trees[taskId]?.tree != null) return;
    attempted.current.add(`tree:${taskId}`);
    const controller = new AbortController();
    void client
      .getTaskTree(taskId, controller.signal)
      .then(tree => setTrees(current => ({ ...current, [taskId]: { tree, message: '' } })))
      .catch(error => {
        if (controller.signal.aborted) return;
        // 失败不留「已尝试」标记：下次打开抽屉会再试一次，而不是永久显示旧结论。
        attempted.current.delete(`tree:${taskId}`);
        setTrees(current => ({
          ...current,
          [taskId]: { tree: null, message: describe(error).error || '任务树暂时无法读取。' },
        }));
      });
  }, [trees]);

  const ensureDetail = useCallback(
    (taskId: string) => {
      if (!taskId || attempted.current.has(`detail:${taskId}`) || details[taskId] != null) return;
      attempted.current.add(`detail:${taskId}`);
      const controller = new AbortController();
      void client
        .getTask(taskId, controller.signal)
        .then(detail => setDetails(current => ({ ...current, [taskId]: detail })))
        .catch(() => {
          if (controller.signal.aborted) return;
          attempted.current.delete(`detail:${taskId}`);
          setDetails(current => ({ ...current, [taskId]: null }));
        });
    },
    [details],
  );

  const pushTasks = useCallback((next: readonly TaskSummary[]) => {
    setTasks(current => {
      // 字段级浅比较：轮询每 3 秒返回新对象，但内容通常一条未变；
      // 引用稳定 → `board` 不重算 → 3D 场景不重渲染。
      if (sameTaskSummary(current, next)) return current;
      return next;
    });
  }, []);

  /**
   * 工作台已经读到的任务树直接写入缓存。
   *
   * 为什么需要这条：工作台自己按选中的任务轮询 `/tasks/:id/tree`，抽屉若再发一次
   * 就会让同一份数据出现两条请求（以及两份可能不同的快照）。把它推下来之后，
   * `ensureTree` 看到缓存就不再请求——抽屉与页面永远看同一份树。
   */
  const pushTree = useCallback((taskId: string, tree: TaskTreeView | null, message = '') => {
    if (!taskId) return;
    setTrees(current => {
      const previous = current[taskId];
      if (previous && previous.tree === tree && previous.message === message) return current;
      return { ...current, [taskId]: { tree, message } };
    });
  }, []);

  const pushDetail = useCallback((taskId: string, detail: TaskDetail | null) => {
    if (!taskId) return;
    setDetails(current => {
      if (current[taskId] === detail) return current;
      return { ...current, [taskId]: detail };
    });
  }, []);

  /**
   * 工厂视图的自足取数：直接访问 `/?view=factory` 的用户不经过工作台，
   * 没有人为 `pushTasks` 提供任务列表。这里按 `FACTORY_SYNC_MS` 同步真实任务
   * 列表（同一个 `/workbench` 接口，同 key 与工作台共享缓存，不会重复请求），
   * 保证 2.5D 场景一进来就有真实办公室可画。
   *
   * 只在 `view === 'factory'` 时 `enabled`：总览页折叠态零请求红线不受影响。
   */
  const factoryWorkbench = useQuery({
    queryKey: ['workbench'],
    queryFn: ({ signal }) => client.getWorkbench(signal),
    enabled: view === 'factory',
    refetchInterval: FACTORY_SYNC_MS,
    refetchIntervalInBackground: false,
  });

  useEffect(() => {
    if (view !== 'factory') return;
    const data = factoryWorkbench.data;
    if (data) pushTasks(data.tasks);
  }, [view, factoryWorkbench.data, pushTasks]);

  /**
   * 工厂视图的按需补读：对排在前 `MAX_RENDERED_OFFICES` 的活跃 / 团队任务读一次
   * 任务树与详情，这样办公室一进来就是满血状态（Leader 金冠、工位进度、线束都齐全）。
   *
   * 只读一次：`ensureTree` / `ensureDetail` 自带「已尝试」去重，重复调用是 no-op。
   * 数据仍然只走本 Provider，画布内部零请求。
   */
  useEffect(() => {
    if (view !== 'factory') return;
    const visible = tasks.slice(0, MAX_RENDERED_OFFICES);
    for (const task of visible) {
      ensureTree(task.id);
      ensureDetail(task.id);
    }
  }, [view, tasks, ensureTree, ensureDetail]);

  const awaitingApproval = useMemo(() => {
    const set = new Set<string>();
    for (const approval of inbox.data?.pendingApprovals ?? []) {
      if (approval.status === 'pending') set.add(approval.taskId);
    }
    return set;
  }, [inbox.data]);

  const board = useMemo(
    () =>
      buildOfficeBoard({
        tasks,
        treeOf: taskId => trees[taskId] ?? { tree: null, message: '' },
        detailOf: taskId => details[taskId] ?? null,
        awaitingApproval,
        availability: observability.loading ? 'loading' : observability.failed ? availabilityOfSource(observability) : 'ready',
        message: observability.error,
      }),
    [tasks, trees, details, awaitingApproval, observability],
  );

  const districts = useMemo(
    () =>
      buildDistricts({
        workflows,
        observability,
        workers,
        plugins,
        optimizer,
        devTracks: devTracks.data
          ? { ...devTracks, data: { tracks: devTracks.data.tracks, stableReleaseSha: devTracks.data.stableReleaseSha } }
          : devTracks,
        integrations,
        release,
        expanded: {
          // 工厂视图把运行态与并行开发两块街区都画进场景，因此它始终算「已展开」；
          // 其余视图仍严格跟随各自面板（折叠态给 `folded`，不发请求）。
          runtime: view === 'workers' || view === 'plugins' || view === 'factory',
          devTracks: view === 'dev-tracks' || view === 'factory',
        },
      }),
    [workflows, observability, workers, plugins, optimizer, devTracks, integrations, release, view],
  );

  const officeOf = useCallback((taskId: string) => board.offices.find(office => office.taskId === taskId) ?? null, [board]);

  /**
   * Provider 的上下文值必须记忆化。
   *
   * 未记忆化时，`PersonaProvider` 的每一次重渲染（任一来源轮询到点、任一按需
   * 详情写入）都会给所有 `usePersonaSources()` 消费者一个新对象引用——
   * `FactoryScreen` 与 3D 场景因此整树重绘，即使 `board` / `districts` 完全没变。
   * 现在只有真正被消费的字段变化时才换引用。
   */
  const value: PersonaSources = useMemo(
    () => ({
      view,
      drawerOpen,
      inbox,
      observability,
      release,
      workers,
      plugins,
      optimizer,
      devTracks,
      integrations,
      reload,
      awaitingApproval,
      trees,
      ensureTree,
      details,
      ensureDetail,
      tasks,
      pushTasks,
      pushTree,
      pushDetail,
      board,
      districts,
      officeOf,
      platformAvailability: board.availability,
    }),
    [
      view,
      drawerOpen,
      inbox,
      observability,
      release,
      workers,
      plugins,
      optimizer,
      devTracks,
      integrations,
      reload,
      awaitingApproval,
      trees,
      ensureTree,
      details,
      ensureDetail,
      tasks,
      pushTasks,
      pushTree,
      pushDetail,
      board,
      districts,
      officeOf,
    ],
  );

  return <PersonaContext.Provider value={value}>{children}</PersonaContext.Provider>;
}

function availabilityOfSource<T>(source: SourceState<T>): Availability {
  if (source.loading) return 'loading';
  if (source.failed) return source.status === 503 ? 'unknown_503' : 'failed';
  return 'ready';
}

/** 抽屉打开时按需加载该任务的树与详情；关闭后不再发请求。 */
export function usePersonaEntityLoading(taskId: string | undefined): void {
  const { ensureTree, ensureDetail } = usePersonaSources();
  useEffect(() => {
    if (!taskId) return;
    ensureTree(taskId);
    ensureDetail(taskId);
  }, [taskId, ensureTree, ensureDetail]);
}
