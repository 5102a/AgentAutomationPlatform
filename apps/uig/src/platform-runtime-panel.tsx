import { useCallback, useEffect, useRef, useState } from 'react';
import { Cpu, Gauge, Puzzle } from 'lucide-react';
import {
  createClient,
  type DomainPluginCatalogView,
  type OptimizerAllocationReason,
  type OptimizerTracksView,
  type ReapWorkersResult,
  type WorkerListView,
  type WorkerStatus,
} from '@aap/sdk';
import { fullStampTime, shortHash } from './lib/format.ts';
import { Button } from './components/ui/button.tsx';
import { Card } from './components/ui/card.tsx';
import { EmptyState } from './components/ui/empty-state.tsx';
import { StatusUnknown, UNKNOWN_STATE_LABEL } from './components/ui/status-unknown.tsx';

const client = createClient();

const workerStatusLabels: Record<WorkerStatus, string> = {
  active: '活跃',
  draining: '排水中',
  stopped: '已停机',
};

const allocationReasonLabels: Record<OptimizerAllocationReason, string> = {
  round_robin_rotation: '轮转（最久未调度优先）',
  single_eligible_track: '唯一可调度轨道',
  all_tracks_halted: '全部轨道配额耗尽或已 STOP',
};

/**
 * 单个只读区块的三态。`data === null` 表示「还没读到或读取失败」，
 * 绝不能当成「空列表」或「健康」——把未知说成空，运维会以为能力已装配但没数据。
 */
interface BlockState<T> {
  data: T | null;
  loading: boolean;
  failed: boolean;
  error: string;
}

function emptyBlock<T>(): BlockState<T> {
  return { data: null, loading: false, failed: false, error: '' };
}

function blockLabel<T>(block: BlockState<T>): string {
  if (block.loading) return '读取中…';
  if (block.failed) return UNKNOWN_STATE_LABEL;
  if (block.data === null) return '尚未读取';
  return '';
}

interface DrainReceipt {
  workerId: string;
  status: WorkerStatus;
  confirmed: boolean;
  at: string;
}

/**
 * 平台运行时观测：Worker 池（①）、开放领域插件目录（③）与多轨受控优化器（④）。
 *
 * 性能约束（与 `AutoPolicyPanel` 同口径）：默认折叠，折叠态**不发任何请求**，
 * 也不新增任何后台定时器；展开后一次性并发读取三块只读投影，此后只在用户点
 * 「重新读取」或执行排水 / 回收变更时才再读。工作台既有的四入口与决策时延因此
 * 不受本面板影响。
 *
 * fail-closed：三块各自独立判定，任一块读取失败（未装配 503、网络错误、超时）时
 * 立刻作废该块旧快照并显示「状态未知（读取失败）」；Worker 块未知时禁用全部变更
 * 按钮（优雅排水、回收僵尸租约），绝不在没读到真实状态时盲发写请求。
 *
 * 冻结契约（`tests/browser.e2e.ts`）——改动前逐条核对：
 * - 展开按钮可及名 `展开运行时面板` / `收起运行时面板`。
 * - `workers-state` / `plugins-state` / `optimizer-state` 读到后 innerText 必须是 `已读取`。
 * - `worker-row` 行数、`data-worker-id` / `data-status` / `data-alive` 与服务端逐行一致。
 * - `workers-summary` 内 `[data-metric="total"]` / `[data-metric="alive"]` 必须是纯数字。
 * - 每个 active Worker 一个 `worker-drain`；`worker-reap` 在已知态可用、未知态禁用。
 * - `plugin-row` 的 `data-plugin-id/workflow/kind` 与目录一致；`.runtime-sha` 的 `title`
 *   是完整 entrySha256。
 * - `optimizer-track` 4 行顺序固定；`optimizer-digest` 是 64 位 hex 且与服务端一致。
 */
export function PlatformRuntimePanel() {
  const [open, setOpen] = useState(false);
  const [workers, setWorkers] = useState<BlockState<WorkerListView>>(emptyBlock);
  const [plugins, setPlugins] = useState<BlockState<DomainPluginCatalogView>>(emptyBlock);
  const [optimizer, setOptimizer] = useState<BlockState<OptimizerTracksView>>(emptyBlock);
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState('');
  const [actionError, setActionError] = useState('');
  const [drainReceipt, setDrainReceipt] = useState<DrainReceipt | null>(null);
  const [reapReceipt, setReapReceipt] = useState<ReapWorkersResult | null>(null);
  const controller = useRef<AbortController | null>(null);

  const loadWorkers = useCallback(async (signal?: AbortSignal) => {
    setWorkers(current => ({ ...current, loading: true, error: '' }));
    try {
      const next = await client.listWorkers(undefined, signal);
      if (signal?.aborted) return;
      setWorkers({ data: next, loading: false, failed: false, error: '' });
    } catch (failure) {
      if (signal?.aborted) return;
      // 作废旧快照：读取失败后旧数据不再是权威状态。
      setWorkers({
        data: null,
        loading: false,
        failed: true,
        error: failure instanceof Error ? failure.message : 'Worker 池暂时无法读取。',
      });
    }
  }, []);

  const loadPlugins = useCallback(async (signal?: AbortSignal) => {
    setPlugins(current => ({ ...current, loading: true, error: '' }));
    try {
      const next = await client.listDomainPlugins(signal);
      if (signal?.aborted) return;
      setPlugins({ data: next, loading: false, failed: false, error: '' });
    } catch (failure) {
      if (signal?.aborted) return;
      setPlugins({
        data: null,
        loading: false,
        failed: true,
        error: failure instanceof Error ? failure.message : '领域插件目录暂时无法读取。',
      });
    }
  }, []);

  const loadOptimizer = useCallback(async (signal?: AbortSignal) => {
    setOptimizer(current => ({ ...current, loading: true, error: '' }));
    try {
      const next = await client.getOptimizerTracks(signal);
      if (signal?.aborted) return;
      setOptimizer({ data: next, loading: false, failed: false, error: '' });
    } catch (failure) {
      if (signal?.aborted) return;
      setOptimizer({
        data: null,
        loading: false,
        failed: true,
        error: failure instanceof Error ? failure.message : '多轨优化器状态暂时无法读取。',
      });
    }
  }, []);

  const reload = useCallback(async () => {
    controller.current?.abort();
    const next = new AbortController();
    controller.current = next;
    // 三块只读投影并发读取：互不阻塞，单块失败不影响另外两块。
    await Promise.all([loadWorkers(next.signal), loadPlugins(next.signal), loadOptimizer(next.signal)]);
  }, [loadWorkers, loadPlugins, loadOptimizer]);

  useEffect(() => {
    if (!open) return;
    void reload();
    return () => controller.current?.abort();
  }, [open, reload]);

  async function drain(workerId: string) {
    if (busy !== null || workers.data === null) return;
    setBusy(`drain:${workerId}`);
    setFeedback('');
    setActionError('');
    try {
      const receipt = await client.drainWorker(workerId);
      // 回读确认：排水是粘性状态，必须由服务端最新列表确认，而不是相信回执本身。
      const reread = await client.listWorkers();
      setWorkers({ data: reread, loading: false, failed: false, error: '' });
      const confirmed = reread.workers.find(worker => worker.workerId === workerId)?.status !== 'active';
      setDrainReceipt({ workerId, status: receipt.status, confirmed, at: new Date().toISOString() });
      if (confirmed) {
        setFeedback(`已请求 ${workerId} 优雅排水：不再领新单，在途步骤照常完成。`);
      } else {
        setActionError(`回读与服务端回执不一致：${workerId} 仍处于活跃状态，请重新读取确认。`);
      }
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : '优雅排水失败，请稍后重试。');
    } finally {
      setBusy(null);
    }
  }

  async function reap() {
    if (busy !== null || workers.data === null) return;
    setBusy('reap');
    setFeedback('');
    setActionError('');
    try {
      const receipt = await client.reapDeadWorkers();
      setReapReceipt(receipt);
      await loadWorkers();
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
  }

  const workerData = workers.data;
  // 未确认 Worker 状态时不允许发起任何变更：盲排水会停掉一座可能本就健康的 Worker，
  // 盲回收会释放可能仍在执行的在途租约。
  const canMutate = busy === null && workerData !== null;
  const workerLabel = blockLabel(workers);
  const pluginLabel = blockLabel(plugins);
  const optimizerLabel = blockLabel(optimizer);
  const pluginData = plugins.data;
  const optimizerData = optimizer.data;
  const externalActionBlocked = pluginData?.rejected.some(item => item.reason === 'external_action_guard_required') ?? false;

  return (
    <Card className="platform-runtime" aria-labelledby="platform-runtime-title" data-testid="platform-runtime-panel">
      <div className="work-heading">
        <div>
          <h2 id="platform-runtime-title">平台运行时观测</h2>
          <div className="mini-label">Worker 池 / 领域插件目录 / 多轨受控优化器</div>
        </div>
        <div className="auto-policy-actions">
          <Button type="button" size="sm" onClick={() => setOpen(current => !current)} aria-expanded={open}>
            <Gauge aria-hidden="true" size={13} />
            {open ? '收起运行时面板' : '展开运行时面板'}
          </Button>
          {open && (
            <Button
              type="button"
              size="sm"
              data-testid="runtime-reload"
              disabled={busy !== null || workers.loading || plugins.loading || optimizer.loading}
              onClick={() => void reload()}
            >
              {workers.loading || plugins.loading || optimizer.loading ? '读取中…' : '重新读取'}
            </Button>
          )}
        </div>
      </div>

      {!open && (
        <p className="muted auto-policy-hint">
          按需读取：展开后才并发读取三块只读投影，折叠时不发任何请求、不参与后台轮询。
        </p>
      )}

      {open && (
        <>
          {feedback && (
            <p role="status" className="inbox-feedback ok">
              {feedback}
            </p>
          )}
          {actionError && (
            <p role="alert" className="notice auto-policy-alert">
              {actionError}
            </p>
          )}

          {/* ---- 区块 A：Worker 集群与优雅排水 ---- */}
          <section className="runtime-block" aria-labelledby="runtime-workers-title">
            <div className="runtime-block-head">
              <h3 id="runtime-workers-title">
                <Cpu aria-hidden="true" size={12} className="mr-1.5 inline" />
                Worker 集群与优雅排水
              </h3>
              <span className={workerData === null ? 'freeze-badge unknown' : 'freeze-badge'} data-testid="workers-state">
                {workerLabel || '已读取'}
              </span>
            </div>
            {workerLabel !== '' && (
              <p className="runtime-note" data-testid="workers-unknown">
                {workerLabel}
                {workers.error ? `：${workers.error}` : ''}
              </p>
            )}
            {workerData && (
              <>
                <dl className="runtime-summary" data-testid="workers-summary">
                  <div>
                    <dt>总计</dt>
                    <dd data-metric="total">{workerData.summary.total}</dd>
                  </div>
                  <div>
                    <dt>存活</dt>
                    <dd data-metric="alive">{workerData.summary.alive}</dd>
                  </div>
                  <div>
                    <dt>活跃</dt>
                    <dd data-metric="active">{workerData.summary.active}</dd>
                  </div>
                  <div>
                    <dt>排水中</dt>
                    <dd data-metric="draining">{workerData.summary.draining}</dd>
                  </div>
                  <div>
                    <dt>已停机</dt>
                    <dd data-metric="stopped">{workerData.summary.stopped}</dd>
                  </div>
                  <div>
                    <dt>失联阈值</dt>
                    <dd>{Math.round(workerData.staleAfterMs / 1000)} 秒</dd>
                  </div>
                </dl>
                {workerData.workers.length > 0 ? (
                  <div className="auto-policy-table-wrap">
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
                        {workerData.workers.map(worker => (
                          <tr
                            key={worker.workerId}
                            data-testid="worker-row"
                            data-worker-id={worker.workerId}
                            data-status={worker.status}
                            data-alive={worker.alive}
                          >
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
                                  className="runtime-action"
                                  data-testid="worker-drain"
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
                    icon={<Cpu aria-hidden="true" size={20} />}
                    title="当前没有任何 Worker 注册心跳"
                    description="派单前请先启动 worker 进程；列表为空是服务端确认的空快照，不是读取失败。"
                  />
                )}
              </>
            )}
            {/* 变更按钮始终渲染：未知态下显示为禁用，操作员能看到「有这条能力但当前不可用」，
                而不是以为面板根本没有回收入口。 */}
            <div className="runtime-actions">
              <Button type="button" size="sm" data-testid="worker-reap" disabled={!canMutate} onClick={() => void reap()}>
                {busy === 'reap' ? '回收中…' : '回收僵尸租约'}
              </Button>
              <span className="muted">
                只回收心跳超时的 Worker 名下租约；排水中的 Worker 仍在跑完在途步骤。
                {workerData === null && ' 状态未确认时禁止发起任何变更。'}
              </span>
            </div>
            {drainReceipt && (
              <p className="muted" data-testid="drain-receipt">
                最近一次排水：{drainReceipt.workerId} · 服务端回读状态 {workerStatusLabels[drainReceipt.status]} ·{' '}
                {fullStampTime(drainReceipt.at)} {drainReceipt.confirmed ? '（已确认不再领新单）' : '（尚未确认，请重新读取）'}
              </p>
            )}
            {reapReceipt && (
              <p className="muted" data-testid="reap-receipt">
                最近一次回收：回收 Worker {reapReceipt.reapedWorkers.length} 个 （
                {reapReceipt.reapedWorkers.join('、') || '无'}） · 释放在途步骤 {reapReceipt.releasedStepCount} 个
              </p>
            )}
          </section>

          {/* ---- 区块 B：开放领域插件目录（只读） ---- */}
          <section className="runtime-block" aria-labelledby="runtime-plugins-title">
            <div className="runtime-block-head">
              <h3 id="runtime-plugins-title">
                <Puzzle aria-hidden="true" size={12} className="mr-1.5 inline" />
                开放领域插件目录
              </h3>
              <span className={pluginData === null ? 'freeze-badge unknown' : 'freeze-badge'} data-testid="plugins-state">
                {pluginLabel || '已读取'}
              </span>
            </div>
            {pluginLabel !== '' && (
              <p className="runtime-note" data-testid="plugins-unknown">
                {pluginLabel}
                {plugins.error ? `：${plugins.error}` : ''}
              </p>
            )}
            <p className="runtime-redline" role="note" data-testid="plugin-external-notice" data-blocked={externalActionBlocked}>
              <strong>外部动作门禁</strong>：<code>external-action</code> 类插件受平台审批与账本强门禁约束，
              装配侧未提供经人工审批与 PgLedger 的守卫时一律拒载，绝不注册成能派单的工作流。
            </p>
            {pluginData && (
              <>
                <h4 className="runtime-subhead">已加载插件（{pluginData.plugins.length}）</h4>
                {pluginData.plugins.length > 0 ? (
                  <div className="auto-policy-table-wrap">
                    <table className="auto-policy-table" aria-label="已加载领域插件">
                      <thead>
                        <tr>
                          <th scope="col">插件</th>
                          <th scope="col">工作流</th>
                          <th scope="col">版本</th>
                          <th scope="col">类型</th>
                          <th scope="col">入口摘要</th>
                          <th scope="col">超时</th>
                        </tr>
                      </thead>
                      <tbody>
                        {pluginData.plugins.map(plugin => (
                          <tr
                            key={`${plugin.workflow}@${plugin.version}`}
                            data-testid="plugin-row"
                            data-plugin-id={plugin.pluginId}
                            data-workflow={plugin.workflow}
                            data-kind={plugin.kind}
                          >
                            <td>
                              <code>{plugin.pluginId}</code>
                              <div className="muted">{plugin.title}</div>
                            </td>
                            <td>
                              <code>{plugin.workflow}</code>
                            </td>
                            <td>{plugin.version}</td>
                            <td data-value={plugin.kind}>{plugin.kind}</td>
                            <td>
                              <code className="runtime-sha" title={plugin.entrySha256}>
                                {shortHash(plugin.entrySha256, 16)}
                              </code>
                            </td>
                            <td>{plugin.timeoutMs} 毫秒</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="muted">本次部署没有加载任何领域插件（目录为空或全部被拒载）。</p>
                )}

                <h4 className="runtime-subhead">被拒载目录（{pluginData.rejected.length}）</h4>
                {pluginData.rejected.length > 0 ? (
                  <ul className="runtime-rejected" data-testid="plugin-rejected-list">
                    {pluginData.rejected.map(item => (
                      <li key={item.dir} data-testid="plugin-rejected" data-reason={item.reason}>
                        <code>{item.dir}</code>
                        <span className="muted">{item.pluginId ?? '（无插件标识）'}</span>
                        <span className="runtime-reason">{item.reason}</span>
                        <span className="muted">{item.detail}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted" data-testid="plugin-rejected-empty">
                    没有被拒载的插件目录。
                  </p>
                )}
              </>
            )}
            {!pluginData && pluginLabel !== '' && (
              <StatusUnknown note="插件目录读取失败时，不会把「读不到」渲染成「没有插件」；错误原文见上方提示条。" />
            )}
          </section>

          {/* ---- 区块 C：多轨受控优化器状态（只读） ---- */}
          <section className="runtime-block" aria-labelledby="runtime-optimizer-title">
            <div className="runtime-block-head">
              <h3 id="runtime-optimizer-title">
                <Gauge aria-hidden="true" size={12} className="mr-1.5 inline" />
                多轨受控优化器
              </h3>
              <span
                className={optimizerData === null ? 'freeze-badge unknown' : 'freeze-badge'}
                data-testid="optimizer-state"
              >
                {optimizerLabel || '已读取'}
              </span>
            </div>
            {optimizerLabel !== '' && (
              <p className="runtime-note" data-testid="optimizer-unknown">
                {optimizerLabel}
                {optimizer.error ? `：${optimizer.error}` : ''}
              </p>
            )}
            <p className="runtime-redline" role="note" data-testid="optimizer-redline">
              <strong>永不可放宽</strong>：TCB 根目录改动与统计门禁阈值由代码强制，任何优化器提案、
              轨道权重或熔断阈值调整都放宽不了；连续拒绝只触发单轨局部 STOP，不连坐其他健康轨道。
            </p>
            {optimizerData && (
              <>
                <div className="auto-policy-table-wrap">
                  <table className="auto-policy-table" aria-label="多轨优化器状态">
                    <thead>
                      <tr>
                        <th scope="col">轨道</th>
                        <th scope="col">剩余配额</th>
                        <th scope="col">评估数</th>
                        <th scope="col">晋级数</th>
                        <th scope="col">连败数</th>
                        <th scope="col">局部 STOP</th>
                        <th scope="col">本轮调度</th>
                      </tr>
                    </thead>
                    <tbody>
                      {optimizerData.tracks.map(track => {
                        const state = optimizerData.allocation.trackStates.find(item => item.track === track.track);
                        return (
                          <tr
                            key={track.track}
                            data-testid="optimizer-track"
                            data-track={track.track}
                            data-stopped={track.stopped}
                            data-eligible={state?.eligible ?? false}
                          >
                            <td>
                              <code>{track.track}</code>
                            </td>
                            <td data-metric="remaining">
                              {track.activeEpoch ? track.activeEpoch.remainingEvals : '—'}
                              {state ? `（调度视角 ${state.remainingQuota}）` : ''}
                            </td>
                            <td data-metric="evaluations">{track.totalEvaluations}</td>
                            <td data-metric="promotions">{track.promotions}</td>
                            <td data-metric="rejections">{track.consecutiveRejections}</td>
                            <td data-value={track.stopped}>
                              {track.stopped ? `STOP（阈值 ${track.stopAfterConsecutiveRejections}）` : '正常'}
                            </td>
                            <td>{state?.selected ? '本轮选中' : state?.eligible ? '候选' : '不可调度'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div className="runtime-allocation" data-testid="optimizer-allocation">
                  <div>
                    <span className="mini-label">确定性调度建议</span>
                    <strong data-testid="optimizer-selected">
                      {optimizerData.allocation.selectedTrack ?? '无（全部轨道已停止）'}
                    </strong>
                  </div>
                  <div>
                    <span className="mini-label">原因</span>
                    <span data-testid="optimizer-reason">
                      {allocationReasonLabels[optimizerData.allocation.reason] ?? optimizerData.allocation.reason}
                    </span>
                  </div>
                  <div>
                    <span className="mini-label">第几轮</span>
                    <span>{optimizerData.allocation.round ?? '—'}</span>
                  </div>
                  <div className="runtime-digest">
                    <span className="mini-label">调度摘要（{optimizerData.allocation.schema}）</span>
                    <code data-testid="optimizer-digest">{optimizerData.allocation.digest}</code>
                  </div>
                </div>
              </>
            )}
            {!optimizerData && optimizerLabel !== '' && (
              <StatusUnknown note="优化器轨道读取失败时不会渲染任何一份伪造的调度建议；错误原文见上方提示条。" />
            )}
          </section>
        </>
      )}
    </Card>
  );
}
