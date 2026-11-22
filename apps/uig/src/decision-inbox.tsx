import { useRef, useState } from 'react';
import { Check, Clock3 } from 'lucide-react';
import type { ApprovalView, DecisionInboxView } from '@aap/sdk';
import { approvalKindLabels, taskStatusLabels } from './labels.ts';
import { stampTime } from './lib/format.ts';
import { Button } from './components/ui/button.tsx';
import { Card } from './components/ui/card.tsx';
import { EmptyState } from './components/ui/empty-state.tsx';
import { Skeleton } from './components/ui/skeleton.tsx';

export interface DecisionInboxProps {
  inbox: DecisionInboxView | null;
  onApprove: (approvalId: string) => Promise<void>;
  onReject: (approvalId: string) => Promise<void>;
  onSelectTask: (taskId: string) => void;
  selectedTaskId?: string | null;
  error?: string;
}

/**
 * 「待我决定」聚合收件箱。
 *
 * 冻结契约（`tests/browser.e2e.ts`）——改动前逐条核对：
 * - 容器 `#decision-inbox`，审批卡 `.inbox-card`（按标题文本过滤），
 *   终验卡 `.inbox-review-card`（按标题文本过滤，可点击）。
 * - 批准后必须出现文本 `已批准「<标题>」`；退回同理为 `已退回「<标题>」`。
 * - 卡片内按钮的可及名必须精确是 `批准` / `退回`（整页还有任务详情的「退回」，
 *   所以这里不能加任何前缀或图标 alt 文本）。
 * 因此这里只换皮：结构、类名、文案全部保留。
 */
export function DecisionInbox({
  inbox,
  onApprove,
  onReject,
  onSelectTask,
  selectedTaskId,
  error,
}: DecisionInboxProps) {
  const [acting, setActing] = useState<{ id: string; decision: 'approved' | 'rejected' } | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; message: string } | null>(null);
  const inflight = useRef<Set<string>>(new Set());

  async function handleApproval(approval: ApprovalView, decision: 'approved' | 'rejected') {
    if (inflight.current.has(approval.id)) return;
    inflight.current.add(approval.id);
    setActing({ id: approval.id, decision });
    setFeedback(null);
    try {
      if (decision === 'approved') {
        await onApprove(approval.id);
        setFeedback({ kind: 'ok', message: `已批准「${approval.title}」。` });
      } else {
        await onReject(approval.id);
        setFeedback({ kind: 'ok', message: `已退回「${approval.title}」。` });
      }
    } catch (err) {
      setFeedback({
        kind: 'err',
        message: err instanceof Error ? err.message : '审批操作失败，请稍后重试。',
      });
    } finally {
      inflight.current.delete(approval.id);
      setActing(current => (current?.id === approval.id ? null : current));
    }
  }

  const approvals = inbox?.pendingApprovals ?? [];
  const reviews = inbox?.pendingReviews ?? [];
  const totalPending = inbox ? inbox.totalPending : 0;
  const hasItems = approvals.length > 0 || reviews.length > 0;

  return (
    <Card className="inbox" id="decision-inbox" aria-labelledby="decision-inbox-title">
      <div className="inbox-heading">
        <div className="inbox-title-row">
          <h2 id="decision-inbox-title">待我决定</h2>
          {inbox ? (
            <span
              className={totalPending > 0 ? 'inbox-badge has-pending' : 'inbox-badge'}
              aria-label={`共 ${totalPending} 项待决定`}
            >
              {totalPending}
            </span>
          ) : (
            <span className="mini-label">读取中…</span>
          )}
        </div>
        {inbox ? (
          <span className="mini-label">
            待审批 {approvals.length} · 待终验 {reviews.length} · 更新于 {stampTime(inbox.generatedAt)}
          </span>
        ) : (
          <Skeleton className="w-40" height={11} />
        )}
      </div>

      {error && (
        <p role="alert" className="notice inbox-alert">
          {error}
        </p>
      )}
      {feedback && (
        <p
          role={feedback.kind === 'err' ? 'alert' : 'status'}
          className={`inbox-feedback ${feedback.kind}`}
        >
          {feedback.message}
        </p>
      )}

      {inbox && !hasItems && (
        <EmptyState
          className="inbox-empty"
          icon={<Check aria-hidden="true" size={22} />}
          title="当前无待你决定的审批或终验事项"
          description="新的方向决策、预算审批与交付终验出现在这里；批准与退回都会立即写回服务端。"
        />
      )}

      {hasItems && (
        <div className={approvals.length > 0 && reviews.length > 0 ? 'inbox-grid two-col' : 'inbox-grid'}>
          {approvals.length > 0 && (
            <div className="inbox-group" aria-label="待审批事项">
              <h3>待审批事项（{approvals.length}）</h3>
              <ul className="inbox-list">
                {approvals.map(approval => {
                  const isBusy = acting?.id === approval.id;
                  return (
                    <li key={approval.id} className="inbox-card">
                      <div className="inbox-card-meta">
                        <span className={`inbox-kind ${approval.kind}`} data-kind={approval.kind}>
                          {approvalKindLabels[approval.kind]} · {approval.kind}
                        </span>
                        <span className="mini-label">
                          v{approval.taskVersion} · {stampTime(approval.createdAt)}
                        </span>
                      </div>
                      <strong className="inbox-item-title">{approval.title}</strong>
                      <p className="inbox-reason">{approval.reason}</p>
                      <div className="inbox-card-footer">
                        <button
                          type="button"
                          className="inbox-task-jump"
                          onClick={() => onSelectTask(approval.taskId)}
                          title={approval.taskId}
                        >
                          所属任务 {approval.taskId.slice(0, 8)}…
                        </button>
                        <div className="inbox-actions">
                          <Button
                            type="button"
                            variant="primary"
                            size="sm"
                            disabled={isBusy}
                            onClick={() => void handleApproval(approval, 'approved')}
                          >
                            {isBusy && acting?.decision === 'approved' ? '批准中…' : '批准'}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            disabled={isBusy}
                            onClick={() => void handleApproval(approval, 'rejected')}
                          >
                            {isBusy && acting?.decision === 'rejected' ? '退回中…' : '退回'}
                          </Button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {reviews.length > 0 && (
            <div className="inbox-group" aria-label="待终验交付">
              <h3>待终验交付（{reviews.length}）</h3>
              <ul className="inbox-list">
                {reviews.map(task => (
                  <li key={task.id}>
                    <button
                      type="button"
                      className={selectedTaskId === task.id ? 'inbox-review-card active' : 'inbox-review-card'}
                      onClick={() => onSelectTask(task.id)}
                      aria-current={selectedTaskId === task.id ? 'true' : undefined}
                    >
                      <div className="inbox-review-main">
                        <strong className="inbox-item-title">{task.title}</strong>
                        <span className="mini-label">
                          v{task.version} · {task.workflow} · 更新于 {stampTime(task.updatedAt)}
                        </span>
                      </div>
                      <div className="inbox-review-side">
                        <span className={`status ${task.status}`}>{taskStatusLabels[task.status]}</span>
                        <span className="inbox-go">去预览验收 →</span>
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

/** 收件箱的紧凑摘要，用于总览页顶部的遥测块。 */
export function InboxDigest({
  inbox,
  onOpen,
}: {
  inbox: DecisionInboxView | null;
  onOpen: () => void;
}) {
  const approvals = inbox?.pendingApprovals.length ?? 0;
  const reviews = inbox?.pendingReviews.length ?? 0;
  return (
    <div className="stat-row">
      <div className="stat-tile" data-tone={inbox && inbox.totalPending > 0 ? 'attention' : 'ready'}>
        <span>待决定</span>
        <strong>{inbox ? inbox.totalPending : '—'}</strong>
      </div>
      <div className="stat-tile" data-tone={approvals > 0 ? 'attention' : undefined}>
        <span>待审批</span>
        <strong>{inbox ? approvals : '—'}</strong>
      </div>
      <div className="stat-tile" data-tone={reviews > 0 ? 'running' : undefined}>
        <span>待终验</span>
        <strong>{inbox ? reviews : '—'}</strong>
      </div>
      <div className="stat-tile">
        <span>收件箱</span>
        <Button type="button" variant="subtle" size="sm" className="mt-1" onClick={onOpen}>
          <Clock3 aria-hidden="true" size={13} />
          打开收件箱
        </Button>
      </div>
    </div>
  );
}

/** 收件箱的紧凑摘要，用于总览页顶部的遥测块。 */
