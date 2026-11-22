import { RefreshCw, Puzzle, ShieldAlert, Sparkles } from 'lucide-react';
import { createClient, type OptimizerAllocationReason } from '@aap/sdk';
import { shortHash } from '../lib/format.ts';
import { projectionLabel, useProjection } from '../lib/use-projection.ts';
import { Button } from '../components/ui/button.tsx';
import { Card } from '../components/ui/card.tsx';
import { EmptyState } from '../components/ui/empty-state.tsx';
import { Skeleton } from '../components/ui/skeleton.tsx';
import { StatusUnknown } from '../components/ui/status-unknown.tsx';
import { DistrictPreviewPanel } from '../components/persona/team-preview.tsx';
import { AutoPolicyPanel } from '../auto-policy-panel.tsx';

const client = createClient();

const allocationReasonLabels: Record<OptimizerAllocationReason, string> = {
  round_robin_rotation: '轮转（最久未调度优先）',
  single_eligible_track: '唯一可调度轨道',
  all_tracks_halted: '全部轨道配额耗尽或已 STOP',
};

/**
 * 插件与优化器视图（`?view=plugins`）。
 *
 * 两块只读投影各自独立 fail-closed：插件目录读不到不影响优化器轨道，反之亦然。
 * 红线提示常驻，不随数据状态消失。
 */
export function PluginsView() {
  const plugins = useProjection({
    queryKey: ['plugins', 'view'],
    queryFn: signal => client.listDomainPlugins(signal),
    enabled: true,
    fallbackMessage: '领域插件目录暂时无法读取。',
  });
  const optimizer = useProjection({
    queryKey: ['optimizer', 'view'],
    queryFn: signal => client.getOptimizerTracks(signal),
    enabled: true,
    fallbackMessage: '多轨优化器状态暂时无法读取。',
  });

  const pluginData = plugins.data;
  const optimizerData = optimizer.data;
  const externalActionBlocked =
    pluginData?.rejected.some(item => item.reason === 'external_action_guard_required') ?? false;
  const reloading = plugins.loading || optimizer.loading;

  return (
    <div className="viewport">
      <div className="flex justify-end">
        <Button
          type="button"
          size="sm"
          disabled={reloading}
          onClick={() => {
            void plugins.reload();
            void optimizer.reload();
          }}
        >
          <RefreshCw aria-hidden="true" size={13} className={reloading ? 'animate-spin' : undefined} />
          {reloading ? '读取中…' : '重新读取'}
        </Button>
      </div>

      <Card className="platform-runtime">
        <div className="work-heading">
          <div>
            <h2>
              <Puzzle aria-hidden="true" size={14} className="mr-1.5 inline text-cyan-300" />
              开放领域插件目录
            </h2>
            <div className="mini-label">已加载插件与被拒载目录（只读）</div>
          </div>
          <span className={pluginData === null ? 'freeze-badge unknown' : 'freeze-badge'}>
            {projectionLabel(plugins) || '已读取'}
          </span>
        </div>

        <p className="runtime-redline" role="note" data-blocked={externalActionBlocked}>
          <strong>外部动作门禁</strong>：<code>external-action</code> 类插件受平台审批与账本强门禁约束，
          装配侧未提供经人工审批与 PgLedger 的守卫时一律拒载，绝不注册成能派单的工作流。
        </p>

        {plugins.loading && !pluginData && <Skeleton className="mt-3" lines={4} />}
        {!pluginData && !plugins.loading && <StatusUnknown className="mt-3" detail={plugins.error} />}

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
                      <tr key={`${plugin.workflow}@${plugin.version}`}>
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
              <EmptyState
                icon={<Puzzle aria-hidden="true" size={20} />}
                title="本次部署没有加载任何领域插件"
                description="目录为空或全部被拒载；这是服务端确认的结果。"
              />
            )}

            <h4 className="runtime-subhead">被拒载目录（{pluginData.rejected.length}）</h4>
            {pluginData.rejected.length > 0 ? (
              <ul className="runtime-rejected">
                {pluginData.rejected.map(item => (
                  <li key={item.dir}>
                    <code>{item.dir}</code>
                    <span className="muted">{item.pluginId ?? '（无插件标识）'}</span>
                    <span className="runtime-reason">{item.reason}</span>
                    <span className="muted">{item.detail}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">没有被拒载的插件目录。</p>
            )}
          </>
        )}
      </Card>

      <Card className="platform-runtime">
        <div className="work-heading">
          <div>
            <h2>
              <Sparkles aria-hidden="true" size={14} className="mr-1.5 inline text-cyan-300" />
              多轨受控优化器
            </h2>
            <div className="mini-label">四轨真实状态投影与本轮确定性调度计划（只读）</div>
          </div>
          <span className={optimizerData === null ? 'freeze-badge unknown' : 'freeze-badge'}>
            {projectionLabel(optimizer) || '已读取'}
          </span>
        </div>

        <p className="runtime-redline" role="note">
          <strong>永不可放宽</strong>：TCB 根目录改动与统计门禁阈值由代码强制，任何优化器提案、
          轨道权重或熔断阈值调整都放宽不了；连续拒绝只触发单轨局部 STOP，不连坐其他健康轨道。
        </p>

        {optimizer.loading && !optimizerData && <Skeleton className="mt-3" lines={4} />}
        {!optimizerData && !optimizer.loading && <StatusUnknown className="mt-3" detail={optimizer.error} />}

        {optimizerData && (
          <>
            {/* 四轨泳道：顺序固定 general / repo-aap / uig / business，由服务端决定。 */}
            <div className="track-lanes" aria-label="四轨泳道">
              {optimizerData.tracks.map(track => {
                const state = optimizerData.allocation.trackStates.find(item => item.track === track.track);
                const used = track.activeEpoch ? track.activeEpoch.maxEvals - track.activeEpoch.remainingEvals : 0;
                const max = track.activeEpoch?.maxEvals ?? 0;
                const percent = max > 0 ? Math.round((used / max) * 100) : 0;
                return (
                  <article
                    key={track.track}
                    className="track-lane"
                    data-track={track.track}
                    data-selected={state?.selected ? 'true' : 'false'}
                    data-stopped={track.stopped ? 'true' : 'false'}
                  >
                    <header>
                      <strong>{track.track}</strong>
                      <span className="track-lane-state">
                        {track.stopped ? 'STOP' : state?.selected ? '本轮选中' : state?.eligible ? '候选' : '不可调度'}
                      </span>
                    </header>
                    <div className="track-lane-ring" aria-label={`配额余 ${state?.remainingQuota ?? '不可得'}`}>
                      <span style={{ inlineSize: `${percent}%` }} />
                      <small>
                        {state ? `余 ${state.remainingQuota}` : '配额不可得'}
                        {max > 0 ? ` · ${used}/${max}` : ''}
                      </small>
                    </div>
                    <dl>
                      <div>
                        <dt>评估</dt>
                        <dd>{track.totalEvaluations}</dd>
                      </div>
                      <div>
                        <dt>晋级</dt>
                        <dd>{track.promotions}</dd>
                      </div>
                      <div>
                        <dt>连败</dt>
                        <dd data-alert={track.consecutiveRejections > 0 ? 'true' : undefined}>{track.consecutiveRejections}</dd>
                      </div>
                    </dl>
                  </article>
                );
              })}
            </div>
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
                      <tr key={track.track} data-track={track.track}>
                        <td>
                          <code>{track.track}</code>
                        </td>
                        <td>
                          {track.activeEpoch ? track.activeEpoch.remainingEvals : '—'}
                          {state ? `（调度视角 ${state.remainingQuota}）` : ''}
                        </td>
                        <td>{track.totalEvaluations}</td>
                        <td>{track.promotions}</td>
                        <td>{track.consecutiveRejections}</td>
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
            <div className="runtime-allocation">
              <div>
                <span className="mini-label">确定性调度建议</span>
                <strong>{optimizerData.allocation.selectedTrack ?? '无（全部轨道已停止）'}</strong>
              </div>
              <div>
                <span className="mini-label">原因</span>
                <span>{allocationReasonLabels[optimizerData.allocation.reason] ?? optimizerData.allocation.reason}</span>
              </div>
              <div>
                <span className="mini-label">第几轮</span>
                <span>{optimizerData.allocation.round ?? '—'}</span>
              </div>
              <div className="runtime-digest">
                <span className="mini-label">调度摘要（{optimizerData.allocation.schema}）</span>
                <code>{optimizerData.allocation.digest}</code>
              </div>
            </div>
          </>
        )}

        <p className="muted mt-3 flex items-start gap-1.5 text-[11.5px]">
          <ShieldAlert aria-hidden="true" size={12} className="mt-0.5 shrink-0" />
          优化器只读投影与确定性调度摘要同源于服务端；界面不重排轨道顺序、不推导第二份摘要。
        </p>
      </Card>

      {/* 自动放行策略与一键熔断：既有面板原样复用（冻结钩子宿主），不另造一份。 */}
      <AutoPolicyPanel />

      <DistrictPreviewPanel only="workshop" title="插件工坊与四轨调度牌 · 拟人街区" />
    </div>
  );
}
