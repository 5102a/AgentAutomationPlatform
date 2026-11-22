import { useCallback, useState } from 'react';
import { Cpu, RefreshCw, ShieldAlert } from 'lucide-react';
import { createClient, type ReapWorkersResult, type WorkerStatus } from '@aap/sdk';
import { fullStampTime } from '../lib/format.ts';
import { useProjection, projectionLabel } from '../lib/use-projection.ts';
import { Button } from '../components/ui/button.tsx';
import { Card } from '../components/ui/card.tsx';
import { EmptyState } from '../components/ui/empty-state.tsx';
import { Skeleton } from '../components/ui/skeleton.tsx';
import { StatusUnknown } from '../components/ui/status-unknown.tsx';

const client = createClient();

const workerStatusLabels: Record<WorkerStatus, string> = {
  active: '活跃',
  draining: '排水中',
  stopped: '已停机',
};

/**
 * Worker 池独立视图（`?view=workers`）。
 *
 * 与工作台里的运行时面板同源同口径：读不到就是「状态未知」，绝不把空列表当健康；
 * 未确认状态时禁用排水与回收——盲排水会停掉健康的 Worker，盲回收会释放仍在执行的租约。
 */
export function WorkersView() {
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState('');
  const [actionError, setActionError] = useState('');
  const [reapReceipt, setReapReceipt] = useState<ReapWorkersResult | null>(null);

  const workers = useProjection({
    queryKey: ['workers', 'view'],
    queryFn: signal => client.listWorkers(undefined, signal),
    enabled: true,
    fallbackMessage: 'Worker 池暂时无法读取。',
  });

  const data = workers.data;
  const label = projectionLabel(workers);
  const canMutate = busy === null && data !== null;

  const drain = useCallback(
    async (workerId: string) => {
      setBusy(`drain:${workerId}`);
      setFeedback('');
      setActionError('');
      try {
        await client.drainWorker(workerId);
        // 回读确认：排水是粘性状态，只信服务端最新列表。
        await workers.reload();
        setFeedback(`已请求 ${workerId} 优雅排水：不再领新单，在途步骤照常完成。`);
      } catch (failure) {
        setActionError(failure instanceof Error ? failure.message : '优雅排水失败，请稍后重试。');
      } finally {
        setBusy(null);
      }
    },
    [workers],
  );

  const reap = useCallback(async () => {
    setBusy('reap');
    setFeedback('');
    setActionError('');
    try {
      const receipt = await client.reapDeadWorkers();
      setReapReceipt(receipt);
      await workers.reload();
      setFeedback(
        receipt.reapedWorkers.length === 0
          ? '回收完成：没有心跳超时的 Worker，未释放任何在途步骤。'
          : `回收完成：${receipt.reapedWorkers.join('、')} 名下 ${receipt.releasedStepCount} 个僵尸租约已释放。`,
      );
    } catch (failure) {
      setReapReceipt(null);
      setActionError(failure instanceof Error ? failure.message : '回收僵尸租约失败，请稍后重试。');
    } finally {
      setBusy(null);
    }
  }, [workers]);

  return (
    <div className="viewport">
      {feedback && (
        <p role="status" className="inbox-feedback ok">
          {feedback}
        </p>
      )}
      {actionError && (
        <p role="alert" className="notice">
          {actionError}
        </p>
      )}

      <Card className="platform-runtime">
        <div className="work-heading">
          <div>
            <h2>
              <Cpu aria-hidden="true" size={14} className="mr-1.5 inline text-cyan-300" />
              Worker 集群
            </h2>
            <div className="mini-label">心跳快照、优雅排水与僵尸租约回收</div>
          </div>
          <div className="auto-policy-actions">
            <span className={data === null ? 'freeze-badge unknown' : 'freeze-badge'}>{label || '已读取'}</span>
            <Button type="button" size="sm" disabled={workers.loading || busy !== null} onClick={() => void workers.reload()}>
              <RefreshCw aria-hidden="true" size={13} className={workers.loading ? 'animate-spin' : undefined} />
              {workers.loading ? '读取中…' : '重新读取'}
            </Button>
          </div>
        </div>

        {workers.loading && !data && <Skeleton className="mt-3.5" lines={4} />}
        {!data && !workers.loading && label !== '' && (
          <StatusUnknown className="mt-3.5" detail={workers.error} note="状态未确认时禁止发起任何变更。" />
        )}

        {data && (
          <>
            <dl className="runtime-summary">
              <div>
                <dt>总计</dt>
                <dd>{data.summary.total}</dd>
              </div>
              <div>
                <dt>存活</dt>
                <dd>{data.summary.alive}</dd>
              </div>
              <div>
                <dt>活跃</dt>
                <dd>{data.summary.active}</dd>
              </div>
              <div>
                <dt>排水中</dt>
                <dd>{data.summary.draining}</dd>
              </div>
              <div>
                <dt>已停机</dt>
                <dd>{data.summary.stopped}</dd>
              </div>
              <div>
                <dt>失联阈值</dt>
                <dd>{Math.round(data.staleAfterMs / 1000)} 秒</dd>
              </div>
            </dl>

            {data.workers.length > 0 ? (
              <div className="auto-policy-table-wrap mt-3">
                <table className="auto-policy-table runtime-workers" aria-label="Worker 心跳快照">
                  <thead>
                    <tr>
                      <th scope="col">Worker</th>
                      <th scope="col">主机</th>
                      <th scope="col">PID</th>
                      <th scope="col">状态</th>
                      <th scope="col">心跳</th>
                      <th scope="col">在途 / 上限</th>
                      <th scope="col">能力</th>
                      <th scope="col">最后心跳</th>
                      <th scope="col">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.workers.map(worker => (
                      <tr key={worker.workerId} data-worker-id={worker.workerId} data-status={worker.status}>
                        <td>
                          <code>{worker.workerId}</code>
                        </td>
                        <td>{worker.host}</td>
                        <td>{worker.pid}</td>
                        <td data-value={worker.status}>{workerStatusLabels[worker.status]}</td>
                        <td data-value={worker.alive}>{worker.alive ? '正常' : '超时'}</td>
                        <td>
                          {worker.inflight} / {worker.maxConcurrency}
                        </td>
                        <td className="runtime-capabilities">{worker.capabilities.join('、') || '—'}</td>
                        <td>{fullStampTime(worker.lastHeartbeatAt)}</td>
                        <td>
                          {worker.status === 'active' ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="subtle"
                              disabled={!canMutate}
                              onClick={() => void drain(worker.workerId)}
                            >
                              {busy === `drain:${worker.workerId}` ? '排水中…' : '优雅排水'}
                            </Button>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <EmptyState
                className="mt-3"
                icon={<Cpu aria-hidden="true" size={20} />}
                title="当前没有任何 Worker 注册心跳"
                description="派单前请先启动 worker 进程；列表为空是服务端确认的空快照。"
              />
            )}

            <div className="runtime-actions mt-3">
              <Button type="button" size="sm" disabled={!canMutate} onClick={() => void reap()}>
                {busy === 'reap' ? '回收中…' : '回收僵尸租约'}
              </Button>
              <span className="muted flex items-start gap-1.5">
                <ShieldAlert aria-hidden="true" size={12} className="mt-0.5 shrink-0" />
                只回收心跳超时的 Worker 名下租约；排水中的 Worker 仍在跑完在途步骤。
                {data === null && ' 状态未确认时禁止发起任何变更。'}
              </span>
            </div>
            {reapReceipt && (
              <p className="muted mt-2">
                最近一次回收：回收 Worker {reapReceipt.reapedWorkers.length} 个（
                {reapReceipt.reapedWorkers.join('、') || '无'}） · 释放在途步骤 {reapReceipt.releasedStepCount} 个
              </p>
            )}
          </>
        )}
      </Card>
    </div>
  );
}
