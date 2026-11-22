import { ExternalLink, Gauge, ListChecks, RotateCcw, ShieldAlert } from 'lucide-react';
import { Improvements } from '../improvements.tsx';
import { Card } from '../components/ui/card.tsx';
import { PlatformTelemetry } from '../components/persona/platform-telemetry.tsx';
import { usePersonaSources } from '../components/persona/persona-provider.tsx';
import { shortHash } from '../lib/format.ts';

/**
 * 自迭代视图（`?view=rsi`）。
 *
 * 站内给出候选队列、评测结论与四轨调度快照；`/rsi.html` 那个独立的静态阶段页
 * **仍然保留**，这里只做「在哪儿能找到它」的明确指引，不复制它的一份实现。
 *
 * 四轨读数复用 `PersonaProvider` 的同一份 `getOptimizerTracks` 查询——注意它只在
 * 「插件与优化器」视图里被请求，所以本页在没进过那个视图时显示的是「尚未读取」，
 * 而不是自己再发一次请求（否则折叠态零请求的计数会因切页而失真）。
 */
export function RsiView() {
  const { optimizer, observability } = usePersonaSources();
  const tracks = optimizer.data?.tracks ?? [];
  const allocation = optimizer.data?.allocation ?? null;
  const activePhase = observability.data?.activePhase ?? null;

  return (
    <div className="viewport">
      <Card className="panel rsi-hero">
        <div className="work-heading">
          <div>
            <h2>
              <RotateCcw aria-hidden="true" size={14} className="mr-1.5 inline text-cyan-300" />
              自迭代控制台
            </h2>
            <div className="mini-label">真实 Trace 取证 → 隔离开发 → 独立评测 → 自动验收</div>
          </div>
          <a href="/rsi.html" className="inline-flex items-center gap-1.5 text-[12.5px]">
            <ExternalLink aria-hidden="true" size={12} />
            打开阶段记录页
          </a>
        </div>

        <div className="rsi-facts">
          <div className="stat-tile">
            <span>推进方式</span>
            <strong className="text-[13px] font-[600]">
              <ListChecks aria-hidden="true" size={13} className="mr-1.5 inline text-emerald-300" />
              自动选题 + 受控派单
            </strong>
          </div>
          <div className="stat-tile">
            <span>四轨配额</span>
            <strong className="text-[13px] font-[600]">
              {allocation ? `本轮选中 ${allocation.selectedTrack ?? '无（全部停止）'}` : '尚未读取'}
            </strong>
          </div>
          <div className="stat-tile">
            <span>进行中阶段</span>
            <strong className="text-[13px] font-[600]">
              {activePhase ? `阶段 ${activePhase.phaseNo} · ${activePhase.status}` : '无进行中阶段'}
            </strong>
          </div>
          <div className="stat-tile">
            <span>硬约束</span>
            <strong className="text-[13px] font-[600]">TCB 与统计门禁永不可放宽</strong>
          </div>
        </div>

        <p className="runtime-redline mt-3" role="note">
          <strong>永不可放宽</strong>：TCB 根目录改动、统计门禁阈值、不可逆外部副作用都由代码强制；
          任何候选、轨道权重或熔断阈值调整都绕过不了。连续拒绝只触发单轨局部 STOP，不连坐健康轨道。
        </p>

        {tracks.length > 0 ? (
          <ul className="rsi-track-list" aria-label="四轨状态">
            {tracks.map(track => (
              <li key={track.track} data-track={track.track} data-stopped={track.stopped ? 'true' : 'false'}>
                <strong>{track.track}</strong>
                <span>评估 {track.totalEvaluations}</span>
                <span>晋级 {track.promotions}</span>
                <span>连败 {track.consecutiveRejections}</span>
                <span className="rsi-track-state">
                  {track.stopped ? `STOP（阈值 ${track.stopAfterConsecutiveRejections}）` : '正常'}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted mt-3 flex items-start gap-1.5 text-[11.5px]">
            <Gauge aria-hidden="true" size={12} className="mt-0.5 shrink-0" />
            四轨快照在「插件与优化器」视图中读取；本页复用同一份投影，不另发请求。
          </p>
        )}

        {allocation ? (
          <p className="muted mt-2 flex items-start gap-1.5 text-[11.5px]">
            <ShieldAlert aria-hidden="true" size={12} className="mt-0.5 shrink-0" />
            调度摘要 <code title={allocation.digest}>{shortHash(allocation.digest, 16)}</code> · 原因 {allocation.reason}
          </p>
        ) : null}
      </Card>

      <PlatformTelemetry variant="full" className="platform-telemetry" />
      <Improvements />
    </div>
  );
}
