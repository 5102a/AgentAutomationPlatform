import { useCallback, useEffect, useState } from 'react';
import { Check, Clock3, RefreshCw, X } from 'lucide-react';
import { createClient, type ApprovalView, type DecisionInboxView } from '@aap/sdk';
import { approvalKindLabels, taskStatusLabels } from '../labels.ts';
import { stampTime } from '../lib/format.ts';
import { Button } from '../components/ui/button.tsx';
import { Card } from '../components/ui/card.tsx';
import { EmptyState } from '../components/ui/empty-state.tsx';
import { Skeleton } from '../components/ui/skeleton.tsx';
import { StatusUnknown } from '../components/ui/status-unknown.tsx';
import { routeUrl } from '../lib/routes.ts';
import { toast } from '../components/shell/toaster.tsx';

const client = createClient();

/**
 * 决策收件箱视图（`?view=inbox`）。
 *
 * 与工作台里的 `DecisionInbox` 读同一份 `/inbox` 聚合投影，但这里是整页形态：
 * 卡片更大、审批与终验分栏、每条都能直接跳到对应任务详情。
 */
export function InboxView() {
  const [inbox, setInbox] = useState<DecisionInboxView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [acting, setActing] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const next = await client.getDecisionInbox(signal);
      if (signal?.aborted) return;
      setInbox(next);
      setError('');
    } catch (failure) {
      if (signal?.aborted) return;
      // 读不到就作废旧快照，显示未知。
      setInbox(null);
      setError(failure instanceof Error ? failure.message : '待决收件箱暂时无法读取。');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const timer = setInterval(() => {
      // 与工作台同口径：后台标签页不轮询。
      if (!document.hidden) void load(controller.signal);
    }, 1500);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [load]);

  const decide = useCallback(
    async (approval: ApprovalView, decision: 'approved' | 'rejected') => {
      setActing(approval.id);
      try {
        await client.decideApproval(approval.id, { decision, decisionBy: 'operator' });
        await load();
        toast.success(decision === 'approved' ? `已批准「${approval.title}」` : `已退回「${approval.title}」`);
      } catch (failure) {
        toast.error('审批操作失败', {
          description: failure instanceof Error ? failure.message : '请稍后重试。',
        });
      } finally {
        setActing(null);
      }
    },
    [load],
  );

  const approvals = inbox?.pendingApprovals ?? [];
  const reviews = inbox?.pendingReviews ?? [];

  return (
    <div className="viewport">
      <Card className="panel">
        <div className="work-heading">
          <div>
            <h2>
              <Clock3 aria-hidden="true" size={14} className="mr-1.5 inline text-[var(--state-attention-fg)]" />
              待我决定
            </h2>
            <div className="mini-label">
              {inbox
                ? `待审批 ${approvals.length} · 待终验 ${reviews.length} · 更新于 ${stampTime(inbox.generatedAt)}`
                : '按需读取聚合投影'}
            </div>
          </div>
          <Button type="button" size="sm" disabled={loading} onClick={() => void load()}>
            <RefreshCw aria-hidden="true" size={13} className={loading ? 'animate-spin' : undefined} />
            {loading ? '读取中…' : '重新读取'}
          </Button>
        </div>

        {error && (
          <p role="alert" className="notice mt-3">
            {error}
          </p>
        )}
        {!inbox && loading && <Skeleton className="mt-4" lines={4} />}
        {!inbox && !loading && error && (
          <StatusUnknown
            className="mt-3"
            detail={error}
            note="读取失败时不会把「读不到」渲染成「没有待办」。"
          />
        )}
        {inbox && approvals.length === 0 && reviews.length === 0 && (
          <EmptyState
            className="mt-4"
            icon={<Check aria-hidden="true" size={22} />}
            title="当前无待你决定的审批或终验事项"
            description="新的方向决策、预算审批与交付终验出现在这里。"
          />
        )}

        {approvals.length > 0 && (
          <>
            <h3 className="mt-5">待审批事项（{approvals.length}）</h3>
            <ul className="inbox-list">
              {approvals.map(approval => (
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
                    <a className="inbox-task-jump" href={routeUrl({ view: 'tasks', taskId: approval.taskId })} title={approval.taskId}>
                      所属任务 {approval.taskId.slice(0, 8)}…
                    </a>
                    <div className="inbox-actions">
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        disabled={acting === approval.id}
                        onClick={() => void decide(approval, 'approved')}
                      >
                        <Check aria-hidden="true" size={13} />
                        批准
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={acting === approval.id}
                        onClick={() => void decide(approval, 'rejected')}
                      >
                        <X aria-hidden="true" size={13} />
                        退回
                      </Button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}

        {reviews.length > 0 && (
          <>
            <h3 className="mt-5">待终验交付（{reviews.length}）</h3>
            <ul className="inbox-list">
              {reviews.map(task => (
                <li key={task.id}>
                  <a className="inbox-review-card" href={routeUrl({ view: 'tasks', taskId: task.id })}>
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
                  </a>
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>
    </div>
  );
}
