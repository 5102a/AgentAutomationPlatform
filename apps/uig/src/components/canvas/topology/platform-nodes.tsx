import { Handle, Position, type NodeProps } from '@xyflow/react';
import {
  Cpu,
  Database,
  Inbox,
  MonitorPlay,
  ShieldCheck,
  ShieldQuestion,
} from 'lucide-react';
import type { ReactNode } from 'react';
import {
  PLATFORM_NODE_HEIGHT,
  PLATFORM_NODE_WIDTH,
  UNKNOWN_STATE_LABEL,
  gateLabels,
  gateStateLabels,
  type DispatchHubData,
  type IntegrationGateData,
  type PgQueueData,
  type PreviewSandboxData,
  type WorkerClusterData,
} from './types.ts';
import { taskStatusLabels } from '../../../labels.ts';
import { shortHash } from '../../../lib/format.ts';

/**
 * 平台全局拓扑的五类节点。
 *
 * 全部是**只读投影**：节点里出现的每个数字都能在右侧详情条与既有面板里找到
 * 同一个来源；`unknown: true` 的卡整卡熄灯并显式标「状态未知（读取失败）」，
 * 绝不把「读不到」画成「0 个」或「健康」。
 *
 * 交互约定：节点整体可点（由画布的 `onNodeClick` 接管并打开右侧详情条），
 * 节点内不放会与拖拽抢手势的按钮；确有按钮时一律加 `nodrag`。
 *
 * 样式全部来自 `styles/topology.css`（在 `topology-view.tsx` 静态导入），
 * 组件本身只写结构类名与语义 `data-*`，不写内联颜色。
 */

type Accent = 'cyan' | 'violet' | 'emerald' | 'amber';

/** 统一卡片外壳：尺寸与 `types.ts` 里 dagre 用的尺寸同源，连线端点因此不会漂。 */
function NodeShell({
  title,
  icon,
  accent,
  badge,
  unknown,
  children,
  footer,
}: {
  title: string;
  icon: ReactNode;
  accent: Accent;
  badge?: ReactNode;
  unknown?: boolean;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div
      className="topo-node"
      data-accent={accent}
      data-unknown={unknown ? 'true' : 'false'}
      style={{ width: PLATFORM_NODE_WIDTH, height: PLATFORM_NODE_HEIGHT }}
    >
      <Handle type="target" position={Position.Left} className="topo-handle" isConnectable={false} />
      <header className="topo-node-head">
        <span className="topo-node-icon" aria-hidden="true">
          {icon}
        </span>
        <h3>{title}</h3>
        {badge}
      </header>
      <div className="topo-node-body">{children}</div>
      {footer ? <footer className="topo-node-foot">{footer}</footer> : null}
      <Handle type="source" position={Position.Right} className="topo-handle" isConnectable={false} />
      <Handle id="agents" type="source" position={Position.Bottom} className="topo-handle" isConnectable={false} />
    </div>
  );
}

/** 一个读数格。值缺失时显示「不可得」——不是 0，也不是破折号。 */
function Metric({ label, value, suffix }: { label: string; value: number | null; suffix?: string }) {
  return (
    <div className="topo-metric">
      <span className="topo-metric-label">{label}</span>
      <strong className="topo-metric-value">
        {value === null ? <span className="topo-unavailable">不可得</span> : value}
        {value !== null && suffix ? <small>{suffix}</small> : null}
      </strong>
    </div>
  );
}

/** 节点内的一行「状态未知」：与 `StatusUnknown` 同一句文案，只是压成一行。 */
function UnknownStrip({ detail }: { detail?: string }) {
  return (
    <p className="topo-unknown-strip" role="note">
      <ShieldQuestion aria-hidden="true" size={12} />
      <span>{UNKNOWN_STATE_LABEL}</span>
      {detail ? <em title={detail}>{detail}</em> : null}
    </p>
  );
}

/* -------------------------------------------------------------------------- */
/* 1. 分诊前台                                                                */
/* -------------------------------------------------------------------------- */

export function DispatchHubNode({ data }: NodeProps) {
  const hub = data as unknown as DispatchHubData;
  const byStatus = hub.byStatus;
  return (
    <NodeShell
      title="分诊前台"
      icon={<Inbox size={13} />}
      accent="cyan"
      unknown={hub.total === null}
      badge={
        <span className="topo-badge">
          {hub.workflowCount === null ? '工作流不可得' : `${hub.workflowCount} 个工作流`}
        </span>
      }
      footer={<code className="topo-code">{hub.workflowId}</code>}
    >
      <p className="topo-sub" title={hub.sourceTitle}>
        {hub.sourceTitle}
      </p>
      {byStatus === null ? (
        <UnknownStrip detail="`/observability` 未读到" />
      ) : (
        <>
          <div className="topo-metric-row">
            <Metric label="任务总数" value={hub.total} />
            <Metric label="进行中" value={byStatus.running} />
            <Metric label="待验收" value={byStatus.review} />
          </div>
          <ul className="topo-status-grid" aria-label="任务状态分布">
            {(Object.keys(taskStatusLabels) as Array<keyof typeof taskStatusLabels>).map(status => (
              <li key={status} data-status={status}>
                <span className="topo-status-dot" aria-hidden="true" />
                <span>{taskStatusLabels[status]}</span>
                <strong>{byStatus[status]}</strong>
              </li>
            ))}
          </ul>
        </>
      )}
    </NodeShell>
  );
}

/* -------------------------------------------------------------------------- */
/* 2. PG 调度中控                                                             */
/* -------------------------------------------------------------------------- */

export function PgQueueNode({ data }: NodeProps) {
  const queue = data as unknown as PgQueueData;
  const pool = queue.pool;
  const usage = pool === null ? 0 : Math.min(100, Math.round((pool.totalCount / Math.max(1, pool.poolMax)) * 100));
  return (
    <NodeShell
      title="PG 调度中控"
      icon={<Database size={13} />}
      accent="violet"
      unknown={queue.unknown}
      badge={<span className="topo-badge">api 进程池</span>}
      footer={<code className="topo-code">租约 · 状态机 · 连接池</code>}
    >
      <div className="topo-metric-row">
        <Metric label="排队" value={queue.queued} />
        <Metric label="执行中" value={queue.running} />
        <Metric label="已占连接" value={pool === null ? null : pool.totalCount} />
      </div>
      {pool === null ? (
        <UnknownStrip detail={queue.poolNote} />
      ) : (
        <div className="topo-pool">
          <div className="topo-pool-bar" role="img" aria-label={`连接池占用 ${pool.totalCount} / ${pool.poolMax}`}>
            <span className="topo-pool-fill" style={{ width: `${usage}%` }} />
          </div>
          <p className="topo-pool-note">
            本池 {pool.totalCount} / {pool.poolMax} · 空闲 {pool.idleCount} · 排队 {pool.waitingCount}
          </p>
          <p className="topo-pool-note">
            数据库 max_connections：
            {pool.pgMaxConnections === null ? (
              <span className="topo-unavailable">不可得</span>
            ) : (
              pool.pgMaxConnections
            )}
            <span className="topo-scope">只报本进程池</span>
          </p>
        </div>
      )}
    </NodeShell>
  );
}

/* -------------------------------------------------------------------------- */
/* 3. Worker 池                                                               */
/* -------------------------------------------------------------------------- */

/** 单台 Worker 最多画 4 个槽位格；真实 `maxConcurrency` 仍如实写在详情条里。 */
const SLOT_CELLS_PER_WORKER = 4;
const SLOT_WORKERS_SHOWN = 3;

export function WorkerClusterNode({ data }: NodeProps) {
  const cluster = data as unknown as WorkerClusterData;
  const summary = cluster.summary;
  // 槽位总数按真实 Σ maxConcurrency 自适应（不硬编码），截图只截「显示」不截「计数」。
  const totalSlots = cluster.slots.reduce((sum, slot) => sum + Math.max(0, slot.maxConcurrency), 0);
  const occupied = cluster.slots.reduce((sum, slot) => sum + Math.max(0, slot.inflight), 0);
  const shown = cluster.slots.slice(0, SLOT_WORKERS_SHOWN);
  return (
    <NodeShell
      title="Worker 池"
      icon={<Cpu size={13} />}
      accent="emerald"
      unknown={cluster.unknown}
      badge={<span className="topo-badge">插件 {cluster.pluginCount === null ? '不可得' : cluster.pluginCount}</span>}
      footer={
        <span className="topo-foot-row">
          <span>四轨</span>
          {cluster.tracksUnknown ? (
            <span className="topo-unavailable">不可得</span>
          ) : (
            <code className="topo-code">
              {cluster.tracks.map(track => `${track.track}${track.selected ? '*' : ''}`).join(' · ')}
            </code>
          )}
        </span>
      }
    >
      {cluster.unknown || summary === null ? (
        <UnknownStrip detail={cluster.error} />
      ) : (
        <>
          <div className="topo-metric-row">
            <Metric label="Worker" value={summary.total} />
            <Metric label="存活" value={summary.alive} />
            <Metric label="槽位占用" value={totalSlots === 0 ? null : occupied} suffix={totalSlots === 0 ? undefined : `/${totalSlots}`} />
          </div>
          {cluster.slots.length === 0 ? (
            <p className="topo-sub">服务端确认：没有 Worker 注册心跳。</p>
          ) : (
            <div className="topo-slots" aria-label={`槽位占用 ${occupied} / ${totalSlots}`}>
              {shown.map(slot =>
                Array.from({ length: Math.min(slot.maxConcurrency, SLOT_CELLS_PER_WORKER) }, (_, index) => (
                  <span
                    key={`${slot.workerId}:${index}`}
                    className="topo-slot"
                    data-state={
                      !slot.alive
                        ? 'lost'
                        : slot.status === 'draining'
                          ? 'draining'
                          : index < slot.inflight
                            ? 'busy'
                            : 'idle'
                    }
                    title={`${slot.workerId} · ${slot.status}${slot.alive ? '' : ' · 心跳超时'}`}
                  />
                )),
              )}
              {cluster.slots.length > SLOT_WORKERS_SHOWN ? (
                <span className="topo-slot-more">+{cluster.slots.length - SLOT_WORKERS_SHOWN} 台</span>
              ) : null}
            </div>
          )}
        </>
      )}
    </NodeShell>
  );
}

/* -------------------------------------------------------------------------- */
/* 4. 隔离预览沙箱                                                             */
/* -------------------------------------------------------------------------- */

export function PreviewSandboxNode({ data }: NodeProps) {
  const sandbox = data as unknown as PreviewSandboxData;
  return (
    <NodeShell
      title="隔离预览沙箱"
      icon={<MonitorPlay size={13} />}
      accent="cyan"
      unknown={sandbox.unknown}
      badge={<span className="topo-badge">开发轨道 {sandbox.total === null ? '不可得' : sandbox.total}</span>}
      footer={<code className="topo-code">独立回环端口 · 独立 schema</code>}
    >
      {sandbox.unknown ? (
        <UnknownStrip detail={sandbox.error} />
      ) : sandbox.previews.length === 0 ? (
        <p className="topo-sub">服务端确认：当前没有运行中的隔离预览。</p>
      ) : (
        <ul className="topo-ports">
          {sandbox.previews.slice(0, 3).map(preview => (
            <li key={preview.trackKey}>
              <code>{preview.trackKey}</code>
              {/* 链接只由「本机回环 + 合法端口」拼出，绝不直接用服务端的自由字符串 baseUrl。 */}
              {preview.port === null ? (
                <span className="topo-unavailable">端口未知</span>
              ) : (
                <a
                  className="topo-port-link nodrag"
                  data-port={preview.port}
                  href={`http://127.0.0.1:${preview.port}/`}
                  target="_blank"
                  rel="noreferrer"
                  onClick={event => event.stopPropagation()}
                >
                  127.0.0.1:{preview.port}
                </a>
              )}
            </li>
          ))}
          {sandbox.previews.length > 3 ? (
            <li className="topo-sub">另有 {sandbox.previews.length - 3} 个预览未在此列出</li>
          ) : null}
        </ul>
      )}
    </NodeShell>
  );
}

/* -------------------------------------------------------------------------- */
/* 5. 集成门禁与发布前台                                                       */
/* -------------------------------------------------------------------------- */

export function IntegrationGateNode({ data }: NodeProps) {
  const gate = data as unknown as IntegrationGateData;
  const passed = gate.gates.filter(item => item.state === 'passed').length;
  return (
    <NodeShell
      title="集成门禁与发布前台"
      icon={<ShieldCheck size={13} />}
      accent="amber"
      unknown={gate.unknown}
      badge={
        gate.pendingDecisions === null ? (
          <span className="topo-badge">待办不可得</span>
        ) : (
          <span className="topo-badge topo-badge-attention">待决 {gate.pendingDecisions}</span>
        )
      }
      footer={
        <span className="topo-foot-row">
          <span>主发行</span>
          <code className="topo-code" title={gate.releaseSha ?? ''}>
            {shortHash(gate.releaseSha, 12)}
          </code>
          <span>· UIG</span>
          <code className="topo-code" title={gate.uigBundleSha256 ?? ''}>
            {shortHash(gate.uigBundleSha256, 12)}
          </code>
        </span>
      }
    >
      {gate.unknown ? (
        <UnknownStrip detail={gate.error} />
      ) : (
        <>
          <ul className="topo-gates" aria-label={`上线前六类门禁，已通过 ${passed} 项`}>
            {gate.gates.map(item => (
              <li
                key={item.name}
                className={`topo-gate-chip topo-gate-${item.state}`}
                data-gate={item.name}
                data-state={item.state}
              >
                <span>{gateLabels[item.name] ?? item.name}</span>
                <strong>{gateStateLabels[item.state]}</strong>
              </li>
            ))}
          </ul>
          <p className="topo-sub">
            {gate.hasBatch ? (
              <>
                最近批次 <code className="topo-code">{gate.batchKey}</code> · {gate.batchStatus}
              </>
            ) : (
              '服务端确认：还没有任何集成批次，六项门禁均为未运行。'
            )}
          </p>
        </>
      )}
    </NodeShell>
  );
}

/** 值缺失时统一的字样：它说明「读不到」，与「0」是两件不同的事。 */
export const UNAVAILABLE_LABEL = '不可得';
