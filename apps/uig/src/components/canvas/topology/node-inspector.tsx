import { ArrowUpRight, GitBranch, Sparkles, X } from 'lucide-react';
import type { TopologyNode, TopologyNodeData } from './types.ts';
import { UNKNOWN_STATE_LABEL, gateLabels, gateStateLabels } from './types.ts';
import { Button } from '../../ui/button.tsx';
import { taskStatusLabels } from '../../../labels.ts';
import { shortHash } from '../../../lib/format.ts';
import { useAppStore } from '../../../lib/store.ts';
import type { PersonaTarget } from '../../../lib/projection.ts';

/**
 * 右侧详情条：点击任意节点后展开，显示该节点的**真实 SDK 字段**。
 *
 * 两条硬约束（设计文档 §2.5 / D10）：
 *
 * 1. **不复用任何冻结的 `data-testid`**。`browser.e2e.ts` 用
 *    `getByTestId('worker-row').count()` 与服务端逐行比对，多渲染一份就会当场失败。
 *    这里统一用 `data-topo-inspector` 前缀，全部是全新的、未冻结的钩子。
 * 2. **不新增写权限**。详情条只做「读 + 跳转」，跳转指向既有页面（任务 / Worker /
 *    开发轨道），写操作一律留在原有面板里，界面不因画布而放大服务端权限。
 */

export interface NodeInspectorProps {
  node: TopologyNode | null;
  onClose: () => void;
  /** 从全局 Agent 节点一键切到该任务的完整委派 DAG。 */
  onOpenTaskDag?: (taskId: string) => void;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="topo-inspector-row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** 详情条的抬头：身份 + 状态。身份文案与节点标题一致，避免两处说法分叉。 */
function headingOf(data: TopologyNodeData): { role: string; title: string; tone: string } {
  switch (data.kind) {
    case 'dispatch-hub':
      return { role: '分诊前台', title: data.workflowId, tone: data.total === null ? 'unknown' : 'ready' };
    case 'pg-queue':
      return { role: 'PG 调度中控', title: 'api 进程池', tone: data.unknown ? 'unknown' : 'running' };
    case 'worker-cluster':
      return { role: 'Worker 池', title: data.summary === null ? UNKNOWN_STATE_LABEL : `${data.summary.total} 台注册`, tone: data.unknown ? 'unknown' : 'ready' };
    case 'preview-sandbox':
      return { role: '隔离预览沙箱', title: `${data.previews.length} 个运行中`, tone: data.unknown ? 'unknown' : data.previews.length > 0 ? 'running' : 'muted' };
    case 'integration-gate':
      return { role: '集成门禁与发布前台', title: data.hasBatch ? (data.batchKey ?? '—') : '尚无批次', tone: data.unknown ? 'unknown' : 'attention' };
    case 'agent':
      return {
        role: data.roleLabel,
        title: data.name,
        tone: data.status === 'review' ? 'attention' : data.stepState,
      };
    case 'leader':
      return { role: data.crowned ? 'Leader（金冠）' : '根任务', title: data.title, tone: data.stepState };
    case 'group':
      return { role: '大组', title: data.title, tone: data.stepState };
    case 'member':
      return { role: '小组', title: data.title, tone: data.stepState };
    case 'more':
      return { role: '受控截断', title: `已展开 ${data.expandedTasks} / 共 ${data.totalTasks}`, tone: 'unknown' };
    default:
      return { role: '节点', title: '—', tone: 'muted' };
  }
}

/** 每个节点能跳到哪个既有页面。只给已有的入口，绝不新造页面。 */
function jumpTarget(data: TopologyNodeData): { href: string; label: string } | null {
  switch (data.kind) {
    case 'agent':
    case 'leader':
    case 'group':
    case 'member':
      return { href: `/?view=tasks&task=${encodeURIComponent(data.taskId)}`, label: '在任务详情打开' };
    case 'worker-cluster':
      return { href: '/?view=workers', label: '打开 Worker 池' };
    case 'preview-sandbox':
      return { href: '/?view=dev-tracks', label: '打开开发轨道' };
    case 'integration-gate':
      return { href: '/?view=dev-tracks', label: '打开集成合流' };
    case 'dispatch-hub':
      return { href: '/?view=overview', label: '回到工作台' };
    default:
      return null;
  }
}

/**
 * 把拓扑节点映射成拟人检查抽屉的实体目标（`PersonaTarget`）。
 *
 * 五类平台设施节点各自对应一座真实街区；任务 / Leader / 成员节点对应
 * 那间办公室。映射表与 `lib/projection.ts` 的 `DistrictId` 一一对应，
 * 不新增任何服务端概念——抽屉读的仍是同一份只读投影。
 *
 * `more`（受控截断标记）不对应任何实体：它描述的是画布渲染上限，不是一条
 * 可检查的记录，所以返回 `null`，界面上也就不出现这个按钮。
 */
export function personaTargetOf(data: TopologyNodeData): PersonaTarget | null {
  switch (data.kind) {
    case 'dispatch-hub':
      return { kind: 'district', id: 'dispatch', districtId: 'dispatch' };
    case 'pg-queue':
      return { kind: 'district', id: 'pg', districtId: 'pg' };
    case 'worker-cluster':
      return { kind: 'district', id: 'workshop', districtId: 'workshop' };
    case 'preview-sandbox':
      return { kind: 'district', id: 'preview', districtId: 'preview' };
    case 'integration-gate':
      return { kind: 'district', id: 'gates', districtId: 'gates' };
    case 'agent':
    case 'leader':
    case 'group':
    case 'member':
      // 办公室 ID 的构造口径与 `projection.ts` 的 `buildOffice()` 一致：`office:<taskId>`。
      return { kind: 'office', id: `office:${data.taskId}`, taskId: data.taskId };
    case 'more':
      return null;
    default:
      return null;
  }
}

function Body({ data }: { data: TopologyNodeData }) {
  switch (data.kind) {
    case 'dispatch-hub':
      return (
        <dl className="topo-inspector-list">
          <Row label="派单工作流">{data.workflowId}</Row>
          <Row label="已确认母片">{data.sourceTitle}</Row>
          <Row label="可用工作流数">{data.workflowCount ?? <span className="topo-unavailable">不可得</span>}</Row>
          <Row label="任务总数">{data.total ?? <span className="topo-unavailable">不可得</span>}</Row>
          {data.byStatus ? (
            <Row label="按状态">
              <span className="topo-inspector-tags">
                {(Object.keys(data.byStatus) as Array<keyof typeof data.byStatus>).map(status => (
                  <span key={status} className="topo-tag" data-status={status}>
                    {taskStatusLabels[status]} {data.byStatus?.[status]}
                  </span>
                ))}
              </span>
            </Row>
          ) : (
            <Row label="按状态">
              <span className="topo-unavailable">{UNKNOWN_STATE_LABEL}</span>
            </Row>
          )}
        </dl>
      );
    case 'pg-queue':
      return (
        <dl className="topo-inspector-list">
          <Row label="排队任务">{data.queued ?? <span className="topo-unavailable">不可得</span>}</Row>
          <Row label="执行中任务">{data.running ?? <span className="topo-unavailable">不可得</span>}</Row>
          {data.pool === null ? (
            <Row label="连接池">
              <span className="topo-unavailable">{UNKNOWN_STATE_LABEL}</span>
              <p className="topo-inspector-note">{data.poolNote}</p>
            </Row>
          ) : (
            <>
              <Row label="池占用">
                {data.pool.totalCount} / {data.pool.poolMax}（空闲 {data.pool.idleCount}，排队 {data.pool.waitingCount}）
              </Row>
              <Row label="数据库 max_connections">
                {data.pool.pgMaxConnections ?? <span className="topo-unavailable">不可得</span>}
              </Row>
              <Row label="口径">只报本进程（api）池；worker / rsi / 预览各有独立池，跨进程汇总不可得。</Row>
            </>
          )}
        </dl>
      );
    case 'worker-cluster':
      return (
        <dl className="topo-inspector-list">
          {data.summary ? (
            <>
              <Row label="汇总">
                共 {data.summary.total} · 存活 {data.summary.alive} · 活跃 {data.summary.active} · 排水中{' '}
                {data.summary.draining} · 停机 {data.summary.stopped}
              </Row>
              <Row label="槽位">
                {data.slots.map(slot => (
                  <div key={slot.workerId} className="topo-inspector-slot">
                    <code>{slot.workerId}</code>
                    <span>
                      {slot.inflight} / {slot.maxConcurrency}
                    </span>
                    <span data-status={slot.status}>{slot.alive ? '心跳正常' : '心跳超时'}</span>
                  </div>
                ))}
              </Row>
            </>
          ) : (
            <Row label="Worker 汇总">
              <span className="topo-unavailable">{UNKNOWN_STATE_LABEL}</span>
              <p className="topo-inspector-note">{data.error}</p>
            </Row>
          )}
          <Row label="领域插件">
            {data.pluginCount === null ? (
              <span className="topo-unavailable">不可得</span>
            ) : (
              `${data.pluginCount} 个已加载 · ${data.rejectedCount ?? 0} 个被拒载`
            )}
          </Row>
          <Row label="四轨优化器">
            {data.tracksUnknown ? (
              <span className="topo-unavailable">{data.tracksError || UNKNOWN_STATE_LABEL}</span>
            ) : (
              <span className="topo-inspector-tags">
                {data.tracks.map(track => (
                  <span key={track.track} className="topo-tag" data-selected={track.selected}>
                    {track.track} · 剩余 {track.remainingQuota ?? '—'}
                    {track.stopped ? ' · STOP' : ''}
                  </span>
                ))}
              </span>
            )}
          </Row>
        </dl>
      );
    case 'preview-sandbox':
      return (
        <dl className="topo-inspector-list">
          <Row label="开发轨道总数">{data.total ?? <span className="topo-unavailable">不可得</span>}</Row>
          {data.previews.length === 0 ? (
            <Row label="运行中的预览">服务端确认：当前没有运行中的隔离预览。</Row>
          ) : (
            data.previews.map(preview => (
              <Row key={preview.trackKey} label={preview.trackKey}>
                {preview.title}
                <div className="topo-inspector-meta">
                  {preview.port === null ? (
                    <span className="topo-unavailable">端口未知</span>
                  ) : (
                    <a href={`http://127.0.0.1:${preview.port}/`} target="_blank" rel="noreferrer">
                      127.0.0.1:{preview.port} <ArrowUpRight aria-hidden="true" size={11} />
                    </a>
                  )}
                  {preview.schema ? <code>{preview.schema}</code> : null}
                  <span>状态 {preview.status}</span>
                </div>
              </Row>
            ))
          )}
        </dl>
      );
    case 'integration-gate':
      return (
        <dl className="topo-inspector-list">
          <Row label="最近批次">
            {data.hasBatch ? (
              <>
                <code>{data.batchKey}</code> · {data.batchStatus}
              </>
            ) : (
              '服务端确认：还没有任何集成批次。'
            )}
          </Row>
          <Row label="上线前六类门禁">
            <span className="topo-inspector-tags">
              {data.gates.map(item => (
                <span key={item.name} className={`topo-tag topo-gate-${item.state}`} data-gate={item.name}>
                  {gateLabels[item.name] ?? item.name}：{gateStateLabels[item.state]}
                </span>
              ))}
            </span>
          </Row>
          <Row label="主发行 release">
            <code title={data.releaseSha ?? ''}>{shortHash(data.releaseSha, 16)}</code>
          </Row>
          <Row label="UIG 通道 bundle">
            {data.uigBundleSha256 === null ? (
              <span className="topo-unavailable">未激活独立 UIG 通道</span>
            ) : (
              <>
                <code title={data.uigBundleSha256}>{shortHash(data.uigBundleSha256, 16)}</code>
                {data.uigSourceSha ? (
                  <div className="topo-inspector-meta">
                    来源提交 <code>{shortHash(data.uigSourceSha, 12)}</code>
                  </div>
                ) : null}
              </>
            )}
          </Row>
          <Row label="待你决定">
            {data.pendingDecisions === null ? <span className="topo-unavailable">不可得</span> : `${data.pendingDecisions} 项`}
          </Row>
          <Row label="红线">集成最多推进到 ready_for_release；生产发布激活与回滚保留人工确认，绝不自动上线。</Row>
        </dl>
      );
    case 'agent':
      return (
        <dl className="topo-inspector-list">
          <Row label="任务 ID">
            <code title={data.taskId}>{data.taskId}</code>
          </Row>
          <Row label="角色">{data.roleLabel}</Row>
          <Row label="状态">{taskStatusLabels[data.status]}</Row>
          <Row label="工作流">
            <code>{data.workflow}</code> · v{data.version}
          </Row>
          {data.delegationKey ? <Row label="委派键">{data.delegationKey}</Row> : null}
          <Row label="步骤进度">
            {data.total > 0 ? `${data.done} / ${data.total}（状态灯：${data.stepState}）` : '按任务状态投影'}
          </Row>
          <Row label="产物项">{data.artifacts}</Row>
        </dl>
      );
    case 'leader':
    case 'group':
    case 'member': {
      // 三类的公共字段在这里显式取值：用 `in` 运算符收窄后 `unknown` 会漏到 JSX 里，
      // 而这里每一行都必须渲染成确定的 ReactNode。
      const task = data;
      return (
        <dl className="topo-inspector-list">
          <Row label="任务 ID">
            <code title={task.taskId}>{task.taskId}</code>
          </Row>
          <Row label="状态">{taskStatusLabels[task.status]}</Row>
          <Row label="版本">v{task.version}</Row>
          <Row label="步骤进度">
            {task.done} / {task.total}（状态灯：{task.stepState}）
          </Row>
          <Row label="产物项">{task.artifacts}</Row>
          {task.kind === 'leader' ? <Row label="工作流">{task.workflow}</Row> : null}
          {task.kind !== 'leader' && task.delegationKey ? <Row label="委派键">{task.delegationKey}</Row> : null}
          {task.kind !== 'member' ? <Row label="子任务数">{task.children}</Row> : null}
          {task.kind !== 'leader' ? <Row label="接手次数">第 {task.attempt} 次</Row> : null}
        </dl>
      );
    }
    case 'more':
      return (
        <dl className="topo-inspector-list">
          <Row label="服务端总任务数">{data.totalTasks}</Row>
          <Row label="已展开">{data.expandedTasks}</Row>
          <Row label="未展开">{data.hiddenCount}</Row>
          <Row label="说明">这是画布的渲染上限（150 节点），不是数据缺失；完整任务树见任务详情页。</Row>
        </dl>
      );
    default:
      return null;
  }
}

export function NodeInspector({ node, onClose, onOpenTaskDag }: NodeInspectorProps) {
  // hooks 必须在任何提前返回之前调用：`node === null` 时也要走同一套 hook 顺序，
  // 否则「关闭详情条 → 再点开」会因为 hook 数量变化直接抛错。
  const openPersona = useAppStore(state => state.selectEntity);
  if (node === null) return null;
  const data = node.data;
  const { role, title, tone } = headingOf(data);
  const jump = jumpTarget(data);
  const personaTarget = personaTargetOf(data);
  const stale = 'unknown' in data && data.unknown;

  return (
    <aside className="topo-inspector" data-topo-inspector="node" aria-label="节点详情">
      <header className="topo-inspector-head">
        <div>
          <span className="mini-label">{role}</span>
          <h3 title={title}>{title}</h3>
        </div>
        <Button type="button" size="icon" variant="ghost" onClick={onClose} aria-label="关闭节点详情" title="关闭">
          <X aria-hidden="true" size={14} />
        </Button>
      </header>
      <span className={`topo-inspector-tone`} data-tone={tone}>
        {tone === 'unknown' ? UNKNOWN_STATE_LABEL : tone === 'failed' ? '失败' : tone === 'running' ? '执行中' : tone === 'done' ? '完成' : tone === 'queued' ? '等待' : tone === 'ready' ? '已读取' : tone === 'attention' ? '待处理' : '空闲'}
      </span>
      {stale ? (
        <p className="topo-inspector-stale" role="note">
          该街区读取失败，展示的是「未知」而不是空数据；写操作请回到对应面板确认后再执行。
        </p>
      ) : null}
      <Body data={data} />
      {data.kind === 'agent' && onOpenTaskDag ? (
        <button
          type="button"
          className="topo-inspector-dag"
          onClick={() => onOpenTaskDag(data.rootTaskId)}
        >
          <GitBranch aria-hidden="true" size={12} />
          展开该任务的团队 DAG
        </button>
      ) : null}
      {personaTarget ? (
        <button
          type="button"
          className="topo-inspector-persona"
          // 只调 store 的 `selectEntity`：右侧毛玻璃抽屉由壳层常驻渲染，
          // 选中即滑出。这里**不新增任何 `data-testid`**，也不产生新请求——
          // 抽屉与画布读的是同一份投影，e2e 的选择器与折叠态零请求断言因此不受影响。
          onClick={() => openPersona(personaTarget)}
        >
          <Sparkles aria-hidden="true" size={12} />
          在拟人抽屉打开档案
        </button>
      ) : null}
      {jump ? (
        <a className="topo-inspector-jump" href={jump.href}>
          {jump.label}
          <ArrowUpRight aria-hidden="true" size={12} />
        </a>
      ) : null}
      <p className="topo-inspector-foot">数据来源：`@aap/sdk` 只读投影 · 画布与既有面板读同一份查询结果</p>
    </aside>
  );
}
