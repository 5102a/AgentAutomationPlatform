import { useCallback, useState } from 'react';
import { Cpu, RefreshCw, ShieldAlert } from 'lucide-react';
import { createClient, type ReapWorkersResult, type WorkerStatus } from '@aap/sdk';
import { fullStampTime } from '../lib/format.ts';
import { useProjection, projectionLabel } from '../lib/use-projection.ts';
import { workerSlots } from '../lib/projection.ts';
import { Button } from '../components/ui/button.tsx';
import { Card } from '../components/ui/card.tsx';
import { EmptyState } from '../components/ui/empty-state.tsx';
import { Skeleton } from '../components/ui/skeleton.tsx';
import { StatusUnknown } from '../components/ui/status-unknown.tsx';
import { DistrictPreviewPanel } from '../components/persona/team-preview.tsx';
import { usePersonaSources } from '../components/persona/persona-provider.tsx';
import { ConcurrencyProfilePanel } from '../components/concurrency/concurrency-profile-panel.tsx';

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
  // 槽位点阵只由真实 `maxConcurrency` 展开：一台 Worker 几格，全看服务端怎么说，
  // 绝不写死 32 格，也绝不在读不到时画成一排空格子（那看起来像「32 个空位」）。
  const slots = data ? workerSlots(data.workers) : [];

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

  const { observability } = usePersonaSources();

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

            {/* 自适应槽位点阵：格数 = Σ maxConcurrency，占用 = inflight。
                列数按槽位总数收敛（每格目标约 22px），格子用固定尺寸而不是 1fr 拉伸——
                66 个槽位撑满整行会把每格拉成 80px 的大方块，看着像「一排大按钮」。 */}
            {slots.length > 0 ? (
              <section className="slot-board" aria-label="并发槽位点阵">
                <div className="slot-board-head">
                  <span className="mini-label">
                    并发槽位 {slots.filter(slot => slot.occupied).length} / {slots.length}（Σ maxConcurrency）
                  </span>
                  <span className="mini-label">
                    api 进程池 {observability.data?.databasePool ? `${observability.data.databasePool.totalCount} / ${observability.data.databasePool.poolMax}` : '不可得'}
                  </span>
                </div>
                <div
                  className="slot-grid"
                  style={{
                    gridTemplateColumns: `repeat(${Math.min(48, Math.max(8, Math.ceil(Math.sqrt(slots.length * 2.6))))}, 18px)`,
                  }}
                >
                  {slots.map(slot => (
                    <span
                      key={slot.id}
                      className="slot-cell"
                      data-tone={slot.tone}
                      data-occupied={slot.occupied ? 'true' : 'false'}
                      data-status={slot.status}
                      title={`${slot.workerId} · ${slot.host}:${slot.pid} · 槽位 ${slot.slot + 1} · ${slot.occupied ? '在途' : '空闲'}`}
                    />
                  ))}
                </div>
              </section>
            ) : null}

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

      <ConcurrencyProfilePanel />

      <DistrictPreviewPanel only="workshop" title="Worker 执行机房 · 拟人街区" />
      <DistrictPreviewPanel only="pg" title="PG 调度中控 · 连接池水位" />
    </div>
  );
}
