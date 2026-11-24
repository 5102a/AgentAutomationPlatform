import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bot, GitBranch, Network, RefreshCw, ShieldQuestion, Sparkles } from 'lucide-react';
import { createClient, type TaskSummary, type TaskTreeView } from '@aap/sdk';
import {
  NodeInspector,
  TopologyCanvas,
  buildPlatformGraph,
  buildTaskGraph,
  type Block,
  type PlatformSnapshot,
  type TopologyNode,
} from './index.ts';
import { LEAD_ORCHESTRATE_WORKFLOW_ID, type AgentFilter } from './types.ts';
// `personaTargetOf` 直接从详情条模块取：`index.ts` 是画布的公开入口，
// 不在本波次的白名单里，不为了多一个导出就动它。
import { personaTargetOf } from './node-inspector.tsx';
import { Card } from '../../../components/ui/card.tsx';
import { Button } from '../../../components/ui/button.tsx';
import { StatusUnknown, UNKNOWN_STATE_LABEL } from '../../../components/ui/status-unknown.tsx';
import { useAppStore } from '../../../lib/store.ts';
import { routeUrl } from '../../../lib/routes.ts';
import { shortHash } from '../../../lib/format.ts';
// @xyflow/react 自带的主题样式在**构建期**静态打进 CSS（`cssCodeSplit: false`）。
// 该包不在运行时注入 `<style>`（已核对 dist/esm 内无 `createElement('style')` /
// `insertRule`），所以这条 import 不需要 CSP 的 `unsafe-inline`。
//
// 它必须**写在这一层**（引擎层）而不是 `views/topology-view.tsx`（外壳层）：
// 外壳里的任何静态 import 都会被 Vite 当成「外壳的依赖」写进首屏 HTML 的
// `modulepreload`，实测会把整包 `engine-flow`（242KB raw / 78KB gz）拖到首屏。
// 放在懒加载层之后，它才随 `topology-screen-*.js` 一起在进入拓扑时加载。
import '@xyflow/react/dist/style.css';

/**
 * 拓扑视图的重实现（引擎层）。由 `views/topology-view.tsx` 用 `lazy()` 加载，
 * 因此 `@xyflow/react` 与 dagre 永远只在进入拓扑视图时才下载。
 *
 * 两种模式，同一份数据层：
 *
 * - **全局平台拓扑**：分诊前台 → PG 调度中控 → Worker 池 → 隔离预览沙箱 →
 *   集成门禁与发布前台。五块节点的每个数字都来自 `@aap/sdk` 的既有只读投影。
 * - **任务团队 DAG**：选定任务后用 `getTaskTree()` 展开成
 *   Leader → 大组 → 小组 的有向图，dagre 自动分层。
 *
 * 三条硬约束（改动前逐条核对）：
 *
 * 1. **取数只在这里**。`components/canvas/topology/**` 收 props、不发请求。
 * 2. **不在拓扑视图就不发请求**。本组件只在拓扑视图挂载时渲染，只在
 *    「切换模式 / 选定任务 / 用户点重新读取」时读取；没有定时器、没有轮询，
 *    所以工作台折叠态零请求断言（`tests/browser.e2e.ts`）不受影响。
 * 3. **未知就是未知**。任一投影失败 → 该街区 `unknown`，整卡熄灯并显式标
 *    「状态未知（读取失败）」，绝不把读不到渲染成 0 或健康。
 */

const client = createClient();

type Mode = 'platform' | 'task';

function blockOf<T>(data: T | null, error: string): Block<T> {
  return { data, error };
}

function errText(failure: unknown, fallback: string): string {
  return failure instanceof Error && failure.message ? failure.message : fallback;
}

export default function TopologyScreen() {
  const storeTaskId = useAppStore(state => state.taskId);
  const [mode, setMode] = useState<Mode>('platform');
  const [agentFilter, setAgentFilter] = useState<AgentFilter>('all');
  const [taskId, setTaskId] = useState<string | null>(storeTaskId);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [inspected, setInspected] = useState<TopologyNode | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  // 任务 ID 与壳层 store 同步：命令面板或任务页选过的任务，切到拓扑后直接可看。
  // 只在本地还没有选择时采纳，避免覆盖用户手输的值。
  useEffect(() => {
    if (storeTaskId !== null) setTaskId(current => current ?? storeTaskId);
  }, [storeTaskId]);

  /* ------------------------------------------------------------------ */
  /* 数据层：六块互不阻塞的并发读取                                        */
  /* ------------------------------------------------------------------ */

  const platform = useQuery({
    queryKey: ['topology', 'platform', reloadToken],
    // 平台与任务下拉选择器共享同一份只读任务目录，切到任务模式时也能直接下拉选任务。
    enabled: mode === 'platform' || mode === 'task',
    // 这些只读投影的失败几乎都是「服务端未装配 → 503」，重试只会推迟 fail-closed。
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: 0,
    queryFn: async ({ signal }): Promise<PlatformSnapshot> => {
      const [workbench, workflows, observability, workers, plugins, optimizer, devTracks, integrations, release, inbox, tasksResult] =
        await Promise.allSettled([
          client.getWorkbench(signal),
          client.listWorkflows(signal),
          client.getObservability(signal),
          client.listWorkers(undefined, signal),
          client.listDomainPlugins(signal),
          client.getOptimizerTracks(signal),
          client.listDevTracks({}, signal),
          client.listIntegrationBatches({}, signal),
          client.getRelease(signal),
          client.getDecisionInbox(signal),
          client.listTasks(signal),
        ]);

      const take = <T,>(result: PromiseSettledResult<T>, fallback: string): Block<T> =>
        result.status === 'fulfilled'
          ? blockOf(result.value, '')
          : blockOf<T>(null, errText(result.reason, fallback));

      const tasks: TaskSummary[] = tasksResult.status === 'fulfilled' ? tasksResult.value : [];
      // 并发读取前 6 个团队编排任务的委派树，在全局拓扑中直接展开每个子 Agent 节点。
      const teamCandidates = tasks
        .filter(item => item.workflow === LEAD_ORCHESTRATE_WORKFLOW_ID)
        .slice(0, 6);
      const treePairs = await Promise.allSettled(
        teamCandidates.map(async item => [item.id, await client.getTaskTree(item.id, signal)] as const),
      );
      const taskTrees: Record<string, TaskTreeView> = {};
      for (const pair of treePairs) {
        if (pair.status === 'fulfilled') {
          taskTrees[pair.value[0]] = pair.value[1];
        }
      }

      return {
        observability: take(observability, '平台遥测暂时无法读取。'),
        workers: take(workers, 'Worker 池暂时无法读取。'),
        plugins: take(plugins, '领域插件目录暂时无法读取。'),
        optimizer: take(optimizer, '四轨优化器状态暂时无法读取。'),
        devTracks: take(devTracks, '并行开发版本暂时无法读取。'),
        integrations: take(integrations, '集成批次暂时无法读取。'),
        release: take(release, '发行信息暂时无法读取。'),
        workflowCount: workflows.status === 'fulfilled' ? workflows.value.length : null,
        workbench:
          workbench.status === 'fulfilled'
            ? { workflow: workbench.value.workflow, sourceTitle: workbench.value.source.title }
            : null,
        pendingDecisions: inbox.status === 'fulfilled' ? inbox.value.totalPending : null,
        tasks,
        taskTrees,
      };
    },
  });

  const tree = useQuery({
    queryKey: ['topology', 'tree', taskId, reloadToken],
    // 没有选定任务时不发请求：空状态是「还没选任务」，不是「读取失败」。
    enabled: mode === 'task' && taskId !== null,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: 0,
    queryFn: ({ signal }) => client.getTaskTree(taskId as string, signal),
  });

  const reload = useCallback(() => setReloadToken(token => token + 1), []);

  /* ------------------------------------------------------------------ */
  /* 派生：真实快照 → 画布图                                              */
  /* ------------------------------------------------------------------ */

  const availableTasks = platform.data?.tasks ?? [];

  // 切到「任务团队 DAG」且尚未选择任务时，自动预选最新一个团队编排任务（或最新任务），免去手动复制 UUID。
  useEffect(() => {
    if (mode !== 'task' || taskId !== null || availableTasks.length === 0) return;
    const preferred =
      availableTasks.find(item => item.workflow === LEAD_ORCHESTRATE_WORKFLOW_ID) ?? availableTasks[0];
    if (preferred) setTaskId(preferred.id);
  }, [mode, taskId, availableTasks]);

  const platformGraph = useMemo(
    () => (platform.data ? buildPlatformGraph({ ...platform.data, agentFilter }) : { nodes: [], edges: [] }),
    [platform.data, agentFilter],
  );

  const agentNodeCount = useMemo(
    () => platformGraph.nodes.filter(node => node.type === 'agent').length,
    [platformGraph.nodes],
  );

  const dag = useMemo(() => {
    const data: TaskTreeView | null = tree.data ?? null;
    return data === null ? null : buildTaskGraph(data);
  }, [tree.data]);

  const graph = mode === 'platform' ? platformGraph : (dag?.graph ?? { nodes: [], edges: [] });

  // 选中节点被换掉（切模式 / 重读后不在图里）时清空详情条，避免展示过期节点。
  useEffect(() => {
    if (selectedId === null) return;
    if (!graph.nodes.some(node => node.id === selectedId)) {
      setSelectedId(null);
      setInspected(null);
    }
  }, [graph, selectedId]);

  const handleInspect = useCallback((node: TopologyNode) => {
    setSelectedId(node.id);
    setInspected(node);
  }, []);

  /**
   * 拓扑 → 拟人抽屉（M7 Wave 1C / F-15）。
   *
   * 选中节点后，除了右侧轻量详情条，操作员还可以把该实体送进壳层常驻的
   * 毛玻璃「拟人检查抽屉」，看它的完整拟人档案（工牌、动作、办公桌进度、
   * 街区配件）。实现只有一行 store 调用：
   *
   * - 抽屉由 `main.tsx` 的壳层常驻渲染，`selectedEntity !== null` 即滑出；
   * - 不新增任何 `data-testid`，也不发新请求——抽屉与画布读同一份投影；
   * - 受控截断节点（`more`）没有对应实体，`personaTargetOf` 返回 `null`，按钮不出现。
   */
  const openPersonaDrawer = useCallback(() => {
    if (inspected === null) return;
    const target = personaTargetOf(inspected.data);
    if (target) useAppStore.getState().selectEntity(target);
  }, [inspected]);

  const switchMode = useCallback((next: Mode) => {
    setMode(next);
    setSelectedId(null);
    setInspected(null);
  }, []);

  const openTaskDag = useCallback((targetTaskId: string) => {
    setTaskId(targetTaskId);
    setMode('task');
    setSelectedId(null);
    setInspected(null);
  }, []);

  const busy = mode === 'platform' ? platform.isFetching : tree.isFetching;
  const activeData = mode === 'platform' ? platform.data : tree.data;

  /* ------------------------------------------------------------------ */
  /* 视图                                                                */
  /* ------------------------------------------------------------------ */

  return (
    <div className="viewport topo-page">
      <Card className="topo-toolbar">
        <div className="topo-toolbar-row">
          <div className="topo-toolbar-switch" role="tablist" aria-label="拓扑模式">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'platform'}
              className="topo-tab"
              data-active={mode === 'platform'}
              onClick={() => switchMode('platform')}
            >
              <Network aria-hidden="true" size={13} />
              全局平台拓扑
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'task'}
              className="topo-tab"
              data-active={mode === 'task'}
              onClick={() => switchMode('task')}
            >
              <GitBranch aria-hidden="true" size={13} />
              任务团队 DAG
            </button>
          </div>

          <div className="topo-toolbar-actions">
            {mode === 'platform' && (
              <div className="topo-filter-group" role="group" aria-label="Agent 节点筛选">
                <span className="topo-agent-counter">
                  <Bot aria-hidden="true" size={12} />
                  Agent {agentNodeCount}
                </span>
                {(
                  [
                    ['all', '全部'],
                    ['active', '活跃'],
                    ['team', '团队'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className="topo-filter-btn"
                    data-active={agentFilter === key}
                    onClick={() => setAgentFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            {mode === 'task' && (
              <label className="topo-task-picker">
                <span className="mini-label">编排任务</span>
                {availableTasks.length > 0 ? (
                  <select
                    className="topo-task-select"
                    value={availableTasks.some(item => item.id === taskId) ? (taskId ?? '') : ''}
                    onChange={event => {
                      const next = event.target.value.trim();
                      if (!next) return;
                      setTaskId(next);
                      setSelectedId(null);
                      setInspected(null);
                    }}
                    aria-label="快速选择任务展开 DAG"
                  >
                    {!availableTasks.some(item => item.id === taskId) ? (
                      <option value="">自定义任务 ID…</option>
                    ) : null}
                    {availableTasks.slice(0, 30).map(item => (
                      <option key={item.id} value={item.id}>
                        {item.workflow === LEAD_ORCHESTRATE_WORKFLOW_ID ? '[团队] ' : ''}
                        {item.title} ({shortHash(item.id, 6)})
                      </option>
                    ))}
                  </select>
                ) : null}
                <input
                  value={taskId ?? ''}
                  onChange={event => {
                    setTaskId(event.target.value.trim() || null);
                    setSelectedId(null);
                    setInspected(null);
                  }}
                  placeholder="或粘贴任务 ID"
                  spellCheck={false}
                  aria-label="要展开成 DAG 的任务 ID"
                />
              </label>
            )}
            <Button type="button" size="sm" variant="subtle" onClick={reload} disabled={busy}>
              <RefreshCw aria-hidden="true" size={12} className={busy ? 'animate-spin' : undefined} />
              {busy ? '读取中…' : '重新读取'}
            </Button>
          </div>
        </div>

        <p className="topo-toolbar-note">
          {mode === 'platform'
            ? '上支路为平台基础设施流（分诊 → PG → Worker 池 → 预览沙箱 → 集成门禁），下支路实时展开每个真实 Agent 节点及团队委派链；点击任意节点查看详情或切入 DAG。'
            : 'Leader → 大组（委派第 1 层）→ 小组（更深层），dagre 自动分层；金冠只给 agent.lead-orchestrate.v1 的根任务，普通工作流不扣皇冠。'}
        </p>

        {/*
            选中节点后给出显眼的「送进拟人抽屉」入口（M7 Wave 1C / F-15）。
            放在工具栏而不是节点内部：节点卡片上的按钮会与画布的单击选中、
            滚轮缩放抢手势（设计稿 §2.5「画布只做选中」），而工具栏这里不冲突。
            详情条里还有第二个同类入口，两处走同一个 `openPersonaDrawer`。
            这里不新增任何 `data-testid`，e2e 的选择器完全不受影响。
        */}
        {inspected !== null && personaTargetOf(inspected.data) !== null ? (
          <div className="topo-toolbar-persona">
            <button type="button" className="topo-inspector-persona" onClick={openPersonaDrawer}>
              <Sparkles aria-hidden="true" size={12} />
              在拟人抽屉打开档案
            </button>
            <span className="topo-toolbar-persona-hint">
              右侧抽屉会展示该实体的完整拟人档案；抽屉与画布读同一份投影。
            </span>
          </div>
        ) : null}

        {mode === 'task' && dag !== null && dag.truncated > 0 ? (
          <p className="topo-toolbar-note topo-note-warn" role="note">
            已展开 {dag.expandedTasks} / 共 {dag.totalTasks} 个任务（画布渲染上限）；还有 {dag.truncated}{' '}
            个未展开，完整树见任务详情页。
          </p>
        ) : null}
      </Card>

      {mode === 'platform' && platform.isError ? (
        <StatusUnknown
          className="topo-unknown"
          detail={errText(platform.error, '平台拓扑暂时无法读取。')}
          note="一个投影读不到不会连坐其它街区；已读到的街区仍按真实数据展示。"
        />
      ) : null}

      {mode === 'task' && taskId === null ? (
        <Card className="topo-hint">
          <ShieldQuestion aria-hidden="true" size={18} />
          <div>
            <strong>还没有选任务</strong>
            <p className="muted">
              从 <a href={routeUrl({ view: 'tasks' })}>任务列表</a> 或命令面板选中一个任务后会直接带过来；也可以在上面的输入框粘贴任务 ID。
            </p>
          </div>
        </Card>
      ) : null}

      {mode === 'task' && tree.isError ? (
        <StatusUnknown
          className="topo-unknown"
          detail={errText(tree.error, '任务树暂时无法读取。')}
          note="读取失败时不会画出任何半截 DAG；请确认任务 ID 正确后重试。"
        />
      ) : null}

      <div className="topo-stage" data-mode={mode} data-with-inspector={inspected === null ? 'false' : 'true'}>
        <div className="topo-canvas-wrap">
          <TopologyCanvas
            graph={graph}
            onInspect={handleInspect}
            selectedId={selectedId}
            draggableTypes={mode === 'task' ? ['leader', 'group', 'member'] : ['agent']}
            emptyHint={
              mode === 'platform'
                ? activeData === undefined
                  ? '正在读取平台投影…'
                  : '平台投影尚未读取到任何街区。'
                : tree.isLoading
                  ? '正在读取任务树…'
                  : taskId === null
                    ? '选择一个任务后展开 Leader → 大组 → 小组。'
                    : '这个任务没有可展开的委派树。'
            }
          />
        </div>
        <NodeInspector
          node={inspected}
          onOpenTaskDag={openTaskDag}
          onClose={() => {
            setInspected(null);
            setSelectedId(null);
          }}
        />
      </div>

      {mode === 'platform' && platform.data ? (
        <p className="topo-foot">
          主发行 <code>{shortHash(platform.data.release.data?.release, 12)}</code>
          {' · '}
          {platform.data.release.data?.uig ? (
            <>
              UIG 通道 <code>{shortHash(platform.data.release.data.uig.bundleSha256, 12)}</code>
            </>
          ) : platform.data.release.data ? (
            '未激活独立 UIG 通道'
          ) : (
            UNKNOWN_STATE_LABEL
          )}
        </p>
      ) : null}
    </div>
  );
}
