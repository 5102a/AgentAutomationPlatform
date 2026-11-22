import { useEffect, useState, type CSSProperties } from 'react';
import { Radar } from 'lucide-react';
import {
  createClient,
  type TraceTreeGapKind,
  type TraceTreeGapView,
  type TraceTreeNodeView,
  type TraceTreeSnapshotView,
} from '@aap/sdk';
import { approvalKindLabels, approvalStatusLabels, taskStatusLabels } from './labels.ts';
import { countOf, shortId, triState } from './lib/format.ts';
import { Button } from './components/ui/button.tsx';
import { Card } from './components/ui/card.tsx';
import { EmptyState } from './components/ui/empty-state.tsx';
import { Skeleton } from './components/ui/skeleton.tsx';

const client = createClient();

// 受控上界截断与「数据本身缺失」是两类问题：前者说明返回值只是真实链路的子集，
// 后者说明某个环节读不回来或不可采信。两者都如实列出，只是标题不同。
// 契约里只有 `*_truncated` 会把 `truncated` 置为 true，因此按后缀判定而不是复制一份枚举，
// 服务端以后新增截断类型时这里不会漏判成「数据缺失」。
const gapKindLabels: Record<TraceTreeGapKind, string> = {
  depth_truncated: '深度截断',
  nodes_truncated: '节点数截断',
  contexts_truncated: '共享上下文截断',
  events_truncated: '事件回读截断',
  operation_keys_truncated: '操作键截断',
  unattributed_context: '未归属上下文已拒绝采信',
  invalid_routing_payload: '路由载荷非法',
  missing_ledger_operation: '账本查无记录',
};

function isTruncation(kind: TraceTreeGapKind): boolean {
  return kind.endsWith('_truncated');
}

function GapList({ gaps }: { gaps: readonly TraceTreeGapView[] }) {
  if (gaps.length === 0) {
    return (
      <p className="muted" data-testid="trace-gaps-empty">
        接口未报告任何缺口（gaps 为空数组）。
      </p>
    );
  }
  return (
    <ul className="trace-gaps" data-testid="trace-gaps">
      {gaps.map((gap, index) => (
        <li key={`${gap.kind}:${gap.taskId ?? ''}:${index}`} data-kind={gap.kind}>
          <span className={isTruncation(gap.kind) ? 'gap-tag truncated' : 'gap-tag missing'}>
            {isTruncation(gap.kind) ? '受控截断' : '数据缺失'}
          </span>
          <strong>{gapKindLabels[gap.kind]}</strong>
          <code className="gap-kind">{gap.kind}</code>
          {gap.taskId && (
            <code className="trace-id" title={gap.taskId}>
              {shortId(gap.taskId)}
            </code>
          )}
          <p className="gap-detail">{gap.detail}</p>
        </li>
      ))}
    </ul>
  );
}

function NodeCard({ node }: { node: TraceTreeNodeView }) {
  const { routing, codeArtifacts, delivery } = node;
  const hasCode =
    codeArtifacts.commitSha !== null ||
    codeArtifacts.branch !== null ||
    codeArtifacts.reviewReadyToMerge !== null ||
    codeArtifacts.p0Count !== null;
  // 冻结结构（e2e 依赖）：节点是 `data-testid="trace-node"` + `data-task-id`，
  // 第 4 列粒度按 depth 缩进；`.trace-delivery .trace-sha` 的文本必须是完整 SHA-256，
  // e2e 会用它与服务端回执逐字节比对（`^[a-f0-9]{64}$`）。所以这里不能截断。
  return (
    <li
      className="trace-node"
      data-testid="trace-node"
      data-task-id={node.taskId}
      data-depth={node.depth}
      style={{ '--trace-depth': Math.min(node.depth, 12) } as CSSProperties}
    >
      <div className="trace-node-head">
        <span className="trace-depth" aria-label={`层级 ${node.depth}`}>
          L{node.depth}
        </span>
        <strong className="trace-node-title">{node.title}</strong>
        <span className={`status ${node.status}`}>{taskStatusLabels[node.status]}</span>
      </div>
      <dl className="trace-node-meta">
        <div>
          <dt>任务</dt>
          <dd>
            <code className="trace-id">{node.taskId}</code>
          </dd>
        </div>
        <div>
          <dt>工作流</dt>
          <dd>
            <code>{node.workflow}</code>
          </dd>
        </div>
        <div>
          <dt>版本</dt>
          <dd>v{node.version}</dd>
        </div>
        <div>
          <dt>步骤 / 事件</dt>
          <dd>
            {node.stepCount} / {node.eventCount}
          </dd>
        </div>
        {node.parentTaskId && (
          <div>
            <dt>父任务</dt>
            <dd>
              <code className="trace-id">{node.parentTaskId}</code>
            </dd>
          </div>
        )}
      </dl>

      {routing ? (
        // e2e 用 /路由\s+\w+/ 校验这段文本：`路由` 与档位之间只能有空白。
        <p className="trace-routing" data-testid="trace-routing">
          路由 <strong>{routing.profile}</strong>（{routing.rule}） · 摘要 <code>{routing.decisionDigest}</code>{' '}
          · 预估成本 {routing.totalCostMinor} 分 · 步数 {routing.totalSteps}
        </p>
      ) : (
        <p className="muted trace-absent">该节点未记录路由决策摘要。</p>
      )}

      {hasCode && (
        <p className="trace-code">
          代码关联：
          <span>
            提交 <code className="trace-sha">{codeArtifacts.commitSha ?? '未记录'}</code>
          </span>
          <span>
            分支 <code>{codeArtifacts.branch ?? '未记录'}</code>
          </span>
          <span>
            评审结论 <strong>{triState(codeArtifacts.reviewReadyToMerge)}</strong>
          </span>
          <span>
            P0 <strong>{countOf(codeArtifacts.p0Count)}</strong>
          </span>
          <span className="muted">（Trace 契约只提供可合入结论与 P0 数，未提供 P1 数或自由文本结论）</span>
        </p>
      )}

      <div className="trace-node-lists">
        <div>
          <h4>人工审批（{node.approvals.length}）</h4>
          {node.approvals.length > 0 ? (
            <ul className="trace-chip-list">
              {node.approvals.map(approval => (
                <li key={approval.id} className="trace-chip" data-status={approval.status}>
                  <span>{approvalKindLabels[approval.kind]}</span>
                  <span className={`trace-chip-state ${approval.status}`}>{approvalStatusLabels[approval.status]}</span>
                  <span className="muted">决定人 {approval.decisionBy ?? '—'}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted trace-absent">该节点没有审批记录。</p>
          )}
        </div>
        <div>
          <h4>声明的外部操作键（{node.operationKeys.length}）</h4>
          {node.operationKeys.length > 0 ? (
            <ul className="trace-chip-list">
              {node.operationKeys.map(key => (
                <li key={key} className="trace-chip">
                  <code title={key}>{key}</code>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted trace-absent">该节点未声明 operationKey。</p>
          )}
        </div>
      </div>

      {delivery ? (
        <p className="trace-delivery">
          产物 SHA-256 <code className="trace-sha">{delivery.sha256}</code> · 制品{' '}
          <code className="trace-id">{delivery.artifactId}</code>
          {delivery.summary && <span className="muted"> · {delivery.summary}</span>}
        </p>
      ) : (
        <p className="muted trace-absent">该节点尚无交付产物。</p>
      )}
    </li>
  );
}

export interface TraceDrilldownProps {
  /** 选中的根任务；为空时面板只展示操作提示，不发任何请求。 */
  taskId: string | null;
}

/**
 * 全链路 Trace 钻取（只读）。
 *
 * 按需加载：折叠时不发请求，展开才读一次，之后只能由「重新读取」手动刷新，
 * 避免多出一个高频轮询把工作台的决策延迟基线拖慢。
 *
 * 截断与缺口必须原样呈现：`truncated === true` 时给出醒目提示，`gaps` 逐条列出，
 * 绝不把受控子集说成完整链路，也绝不为缺失环节补空对象。
 */
export function TraceDrilldown({ taskId }: TraceDrilldownProps) {
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<TraceTreeSnapshotView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

  // 切换任务时丢弃上一条链路的快照，避免把另一个任务的链路显示成当前任务。
  useEffect(() => {
    setSnapshot(null);
    setError('');
  }, [taskId]);

  useEffect(() => {
    if (!open || !taskId) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    client
      .getTraceTree(taskId, {}, controller.signal)
      .then(next => {
        if (controller.signal.aborted) return;
        setSnapshot(next);
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        // 503 表示服务端未装配仓储：如实说明，绝不伪造一棵空树。
        const message = reason instanceof Error ? reason.message : 'Trace 钻取暂时无法读取。';
        setSnapshot(null);
        setError(message);
        setLoading(false);
      });
    return () => controller.abort();
  }, [open, taskId, reloadKey]);

  const nodes = snapshot?.nodes ?? [];
  const rootNode = nodes.find(node => node.depth === 0) ?? null;

  return (
    <Card className="trace-drilldown" aria-labelledby="trace-drilldown-title" data-testid="trace-drilldown">
      <div className="work-heading">
        <div>
          <h2 id="trace-drilldown-title">Trace 钻取</h2>
          <div className="mini-label">全链路只读视图：任务树、路由摘要、审批、外部动作账本与产物哈希</div>
        </div>
        <div className="trace-actions">
          {snapshot && !loading && <span className="mini-label">{nodes.length} 个节点</span>}
          <Button
            type="button"
            size="sm"
            onClick={() => setOpen(current => !current)}
            disabled={!taskId}
            aria-expanded={open}
          >
            <Radar aria-hidden="true" size={13} />
            {open ? '收起 Trace 钻取' : '展开 Trace 钻取'}
          </Button>
          {open && taskId && (
            <Button type="button" size="sm" onClick={() => setReloadKey(key => key + 1)} disabled={loading}>
              {loading ? '读取中…' : '重新读取'}
            </Button>
          )}
        </div>
      </div>

      {!taskId && <p className="muted trace-hint">选择一个任务后可读取它的全链路 Trace。</p>}
      {taskId && !open && <p className="muted trace-hint">按需读取，展开时不会刷新整页。</p>}
      {open && loading && !snapshot && <Skeleton className="mt-3.5" lines={3} />}
      {error && (
        <p role="alert" className="notice trace-alert">
          {error}
        </p>
      )}

      {open && snapshot && (
        <>
          {snapshot.truncated && (
            <p role="alert" className="trace-truncated" data-testid="trace-truncated">
              链路不完整：接口返回 truncated = true，下列 {nodes.length} 个节点只是真实任务树的受控子集，
              不能当作完整链路使用。缺失的深层或超出上限的部分见下方缺口清单。
            </p>
          )}

          <div className="trace-summary" data-testid="trace-summary">
            <div className="mini-label">
              根任务 <code className="trace-id">{snapshot.rootTaskId}</code>
              {rootNode ? ` · ${rootNode.title} · ${rootNode.workflow} · ${taskStatusLabels[rootNode.status]}` : ''}
            </div>
            <dl className="trace-cost">
              <div>
                <dt>路由预估成本合计</dt>
                <dd>{snapshot.costSummary.estimatedRoutingCostMinor} 分</dd>
              </div>
              <div>
                <dt>账本在途预留</dt>
                <dd>{snapshot.costSummary.ledgerReservedMinor} 分</dd>
              </div>
              <div>
                <dt>账本已结算</dt>
                <dd>{snapshot.costSummary.ledgerSettledMinor} 分</dd>
              </div>
              <div>
                <dt>外部动作数</dt>
                <dd>{snapshot.costSummary.externalOperationCount}</dd>
              </div>
              <div>
                <dt>审批数 / 待决定</dt>
                <dd>
                  {snapshot.costSummary.approvalCount} / {snapshot.costSummary.pendingApprovalCount}
                </dd>
              </div>
            </dl>
          </div>

          <h3>链路节点（{nodes.length}）</h3>
          <ol className="trace-nodes" aria-label="全链路节点">
            {nodes.map(node => (
              <NodeCard key={node.taskId} node={node} />
            ))}
          </ol>

          <h3>外部动作账本（{snapshot.externalReceipts.length}）</h3>
          {snapshot.externalReceipts.length > 0 ? (
            <div className="trace-ledger-wrap">
              <table className="trace-ledger" aria-label="外部动作账本">
                <thead>
                  <tr>
                    <th scope="col">operationKey</th>
                    <th scope="col">动作 / 范围</th>
                    <th scope="col">状态</th>
                    <th scope="col">预留 / 结算（分）</th>
                    <th scope="col">外部请求 / 回执</th>
                  </tr>
                </thead>
                <tbody>
                  {snapshot.externalReceipts.map(receipt => (
                    <tr key={receipt.key}>
                      <td>
                        <code title={receipt.key}>{receipt.key}</code>
                      </td>
                      <td>
                        <code>{receipt.action}</code>
                        <span className="muted"> · {receipt.scope}</span>
                      </td>
                      <td>
                        <span className="trace-ledger-status" data-status={receipt.status}>
                          {receipt.status}
                        </span>
                      </td>
                      <td>
                        {receipt.reservedMinor} / {receipt.settledMinor ?? '—'}
                      </td>
                      <td>
                        <code className="trace-id">{receipt.externalRequestId ?? '—'}</code>{' '}
                        <code className="trace-id">{receipt.receiptId ?? '—'}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted">
              {snapshot.truncated
                ? // 截断时 operationKey 的采集本身可能不全，「没有记录」只代表在这份受控子集里没有。
                  '这份受控子集里没有可核对的外部动作记录；链路已被截断，未展开部分可能仍有外部动作，见下方缺口清单。'
                : '账本中没有与本链路相关的外部动作记录。'}
            </p>
          )}

          <h3>完整性缺口（{snapshot.gaps.length}）</h3>
          <GapList gaps={snapshot.gaps} />
        </>
      )}

      {open && !snapshot && !loading && !error && taskId && (
        <EmptyState className="mt-3.5" title="尚未读取到链路" description="点「重新读取」再试一次。" />
      )}
    </Card>
  );
}
