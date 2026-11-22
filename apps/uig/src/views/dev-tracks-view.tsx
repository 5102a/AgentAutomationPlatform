import { GitBranch, Rocket, ShieldCheck } from 'lucide-react';
import { DevTracksPanel } from '../dev-tracks-panel.tsx';
import { Card } from '../components/ui/card.tsx';
import { DistrictPreviewPanel } from '../components/persona/team-preview.tsx';
import { PlatformTelemetry } from '../components/persona/platform-telemetry.tsx';
import { usePersonaSources } from '../components/persona/persona-provider.tsx';
import { gateStateOf, GATE_LABELS, GATE_ORDER } from '../lib/projection.ts';
import { shortHash } from '../lib/format.ts';

/**
 * 开发轨道与发版视图（`?view=dev-tracks`）。
 *
 * 数据主体仍复用工作台里的同一份 `DevTracksPanel`——它已经是默认折叠、折叠态零请求、
 * 两块独立 fail-closed 的实现，再造一个「总是展开」的变体会让两处口径分叉，而
 * e2e 的三态断言只覆盖一处。本视图在它外面加三块**只读**的拟人化摘要：
 *
 * 1. 轨道看板 + 玻璃预览舱卡片；
 * 2. 六门禁灯阵（顺序固定，跳过与失败同红）；
 * 3. 双通道发布投影（主发行 + Phase 0 的 `release.uig` 独立通道）。
 *
 * 这三块共享 `PersonaProvider` 的同一份 `devTracks` / `integrations` / `release` 查询，
 * 因此**不会**给折叠态加任何请求。
 */
export function DevTracksView() {
  const { devTracks, integrations, release } = usePersonaSources();
  const tracks = devTracks.data?.tracks ?? [];
  const batches = integrations.data?.batches ?? [];
  const runningPreviews = tracks.filter(track => track.preview?.status === 'running');
  const uig = release.data?.uig ?? null;

  return (
    <div className="viewport">
      <p className="muted flex items-center gap-1.5 text-[12px]">
        <GitBranch aria-hidden="true" size={12} />
        并行开发版本、隔离预览与集成合流都经 SDK 读写；折叠时不发任何请求。
      </p>

      <div className="dev-summary-row">
        <Card className="dev-summary-card">
          <header>
            <GitBranch aria-hidden="true" size={14} />
            <h3>轨道看板</h3>
            <span className="mini-label">{tracks.length} 条</span>
          </header>
          {devTracks.data === null ? (
            <p className="muted">{devTracks.loading ? '读取中…' : '尚未读取（在下方面板展开后读取）'}</p>
          ) : (
            <ul className="dev-track-chips">
              {tracks.map(track => (
                <li key={track.id} data-status={track.status}>
                  <strong>{track.trackKey}</strong>
                  <span>{track.status}</span>
                  <code title={track.headSha ?? undefined}>{track.headSha ? shortHash(track.headSha, 8) : '无提交'}</code>
                </li>
              ))}
              {tracks.length === 0 ? <li className="muted">没有开发版本。</li> : null}
            </ul>
          )}
        </Card>

        <Card className="dev-summary-card">
          <header>
            <Rocket aria-hidden="true" size={14} />
            <h3>玻璃预览舱</h3>
            <span className="mini-label">{runningPreviews.length} 运行中</span>
          </header>
          {devTracks.data === null ? (
            <p className="muted">{devTracks.loading ? '读取中…' : '尚未读取'}</p>
          ) : runningPreviews.length === 0 ? (
            <p className="muted">当前没有运行中的隔离预览。</p>
          ) : (
            <ul className="dev-booth-list">
              {runningPreviews.map(track => {
                // 门牌端口只来自服务端投影；不合法就只显示「端口不可得」，不拼坏链接。
                const port = typeof track.preview?.port === 'number' ? track.preview.port : null;
                return (
                  <li key={track.id} data-port={port ?? ''}>
                    <strong>{track.trackKey}</strong>
                    <span className="dev-booth-schema">{track.preview?.schema ?? 'schema 不可得'}</span>
                    {port !== null ? (
                      <a href={`http://127.0.0.1:${port}/`} target="_blank" rel="noreferrer">
                        127.0.0.1:{port}
                      </a>
                    ) : (
                      <span className="muted">端口不可得</span>
                    )}
                    <span className={`dev-booth-health ${track.preview?.health?.ok === true ? 'ok' : 'unknown'}`}>
                      {track.preview?.health?.ok === true ? '健康' : '健康未探测'}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>

      <Card className="dev-summary-card">
        <header>
          <ShieldCheck aria-hidden="true" size={14} />
          <h3>六门禁灯阵</h3>
          <span className="mini-label">{batches.length} 个批次</span>
        </header>
        {integrations.data === null ? (
          <p className="muted">{integrations.loading ? '读取中…' : '尚未读取（在下方面板展开后读取）'}</p>
        ) : batches.length === 0 ? (
          <p className="muted">没有集成批次。</p>
        ) : (
          <ul className="dev-gate-matrix">
            {batches.map(batch => (
              <li key={batch.batchKey} data-batch={batch.batchKey}>
                <code>{batch.batchKey}</code>
                <div className="dev-gate-matrix-lamps">
                  {GATE_ORDER.map(gate => (
                    <span
                      key={gate}
                      className={`persona-gate-lamp tone-${gateStateOf(batch, gate)}`}
                      data-gate={gate}
                      data-state={gateStateOf(batch, gate)}
                      title={`${GATE_LABELS[gate]} · ${gateStateOf(batch, gate)}`}
                    >
                      {GATE_LABELS[gate]}
                    </span>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <PlatformTelemetry variant="full" className="platform-telemetry" />
      {uig ? (
        <p className="muted flex items-center gap-1.5 text-[11.5px]">
          独立 UIG 通道已激活：bundle {shortHash(uig.bundleSha256, 12)}
          {uig.previousBundleSha256 ? ` · 上一版可回滚 ${shortHash(uig.previousBundleSha256, 8)}` : ''}
        </p>
      ) : (
        <p className="muted text-[11.5px]">独立 UIG 通道不可得：服务端未注入指针（不是「没发过版」）。</p>
      )}

      <DevTracksPanel />
      <DistrictPreviewPanel only="preview" title="隔离玻璃预览办公室 · 拟人街区" />
      <DistrictPreviewPanel only="gates" title="6 门禁安检科与双通道发布港 · 拟人街区" />
    </div>
  );
}
