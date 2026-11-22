import type { ViewId } from './store.ts';

/**
 * 纯 query 参数路由：`?view=<视图>&task=<任务>`。
 *
 * 设计要求（来自 `docs/uig-m6-plan.md` 第二节）：
 *
 * 1. **只用 query 参数**。服务端只有 `/` 一条静态入口，任何 `pathname` 形态的
 *    路由（`/tasks/xxx`）都会落到 `@fastify/static` 的 404 —— `browser.e2e.ts`
 *    把「除刻意注入外不得出现失败请求」写成了硬断言。
 * 2. **100% 兼容既有 `?task=`**。旧书签与自迭代页（`/rsi.html` 里
 *    `href="/?task=…"`）只带 `task`，不带 `view`；此时必须落到「任务」视图，
 *    而不是因为缺 `view` 就渲染空壳。
 * 3. **解析永远成功**。未知 `view` 值退化为默认视图，未知 `task` 值原样保留，
 *    交给服务端 404 → 界面上的错误提示，不在前端悄悄丢掉用户的选择。
 */

export const DEFAULT_VIEW: ViewId = 'overview';

const VIEW_IDS: readonly ViewId[] = [
  'overview',
  'tasks',
  'inbox',
  'workers',
  'plugins',
  'dev-tracks',
  'rsi',
  'factory',
  'topology',
];

export interface Route {
  view: ViewId;
  taskId: string | null;
}

function isViewId(value: string | null): value is ViewId {
  return value !== null && (VIEW_IDS as readonly string[]).includes(value);
}

/** 从一个 `URLSearchParams`（或任何同形对象）解析路由，永不抛错。 */
export function parseRoute(search: URLSearchParams | string = ''): Route {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search;
  const rawView = params.get('view');
  const rawTask = params.get('task');
  const taskId = rawTask && rawTask.trim() ? rawTask.trim() : null;

  if (isViewId(rawView)) {
    // 显式给了 view 就尊重它；但旧链接只带 task 且没有 view 的情况下面另作处理。
    return { view: rawView, taskId };
  }
  // 兼容旧书签：只有 `?task=xxx` 时进任务视图，而不是默认总览。
  if (taskId) return { view: 'tasks', taskId };
  return { view: DEFAULT_VIEW, taskId: null };
}

/** 把路由序列化回查询串（不含问号）。空字段一律省略，保持 URL 干净。 */
export function formatRoute(route: Partial<Route>): string {
  const params = new URLSearchParams();
  if (route.view !== undefined) params.set('view', route.view);
  if (route.taskId) params.set('task', route.taskId);
  return params.toString();
}

/** 完整 URL（绝对路径 + 查询串），用于 `history.replaceState` 与 `<a href>`。 */
export function routeUrl(route: Partial<Route>): string {
  const query = formatRoute(route);
  return query ? `/?${query}` : '/';
}

/** 视图的可读名称；导航、命令面板与页头共用一份。 */
export const VIEW_TITLES: Record<ViewId, string> = {
  overview: '工作台总览',
  tasks: '任务列表',
  inbox: '决策收件箱',
  workers: 'Worker 池',
  plugins: '插件与优化器',
  'dev-tracks': '开发轨道与发版',
  rsi: '自迭代',
  factory: '2.5D 工厂',
  topology: '拓扑图',
};

export const VIEW_IDS_ALL = VIEW_IDS;
