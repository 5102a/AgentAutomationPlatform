import { useRef, useState } from 'react';
import type { ApprovalKind, ApprovalView, DecisionInboxView, TaskStatus } from '@aap/sdk';

const approvalKindLabels: Record<ApprovalKind, string> = {
  direction: '方向决策',
  budget: '预算审批',
  external_action: '外部动作',
  delivery: '交付确认',
};

const reviewStatusLabels: Record<TaskStatus, string> = {
  queued: '待执行',
  running: '进行中',
  review: '待你验收',
  delivered: '已交付',
  rejected: '已退回',
  failed: '失败',
};

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : timeFormat.format(date);
}

export interface DecisionInboxProps {
  inbox: DecisionInboxView | null;
  onApprove: (approvalId: string) => Promise<void>;
  onReject: (approvalId: string) => Promise<void>;
  onSelectTask: (taskId: string) => void;
  selectedTaskId?: string | null;
  error?: string;
}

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
    <section className="panel inbox" id="decision-inbox" aria-labelledby="decision-inbox-title">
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
        {inbox && (
          <span className="mini-label">
            待审批 {approvals.length} · 待终验 {reviews.length} · 更新于 {formatTime(inbox.generatedAt)}
          </span>
        )}
      </div>

      {error && <p role="alert" className="notice inbox-alert">{error}</p>}
      {feedback && (
        <p
          role={feedback.kind === 'err' ? 'alert' : 'status'}
          className={`inbox-feedback ${feedback.kind}`}
        >
          {feedback.message}
        </p>
      )}

      {inbox && !hasItems && (
        <p className="muted inbox-empty">当前无待你决定的审批或终验事项</p>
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
                          v{approval.taskVersion} · {formatTime(approval.createdAt)}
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
                          <button
                            type="button"
                            className="primary"
                            disabled={isBusy}
                            onClick={() => void handleApproval(approval, 'approved')}
                          >
                            {isBusy && acting?.decision === 'approved' ? '批准中…' : '批准'}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleApproval(approval, 'rejected')}
                          >
                            {isBusy && acting?.decision === 'rejected' ? '退回中…' : '退回'}
                          </button>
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
                          v{task.version} · {task.workflow} · 更新于 {formatTime(task.updatedAt)}
                        </span>
                      </div>
                      <div className="inbox-review-side">
                        <span className={`status ${task.status}`}>{reviewStatusLabels[task.status]}</span>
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
    </section>
  );
}
