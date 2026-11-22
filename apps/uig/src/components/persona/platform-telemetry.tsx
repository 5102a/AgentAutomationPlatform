import { Database, GitBranch, Radio, Waves } from 'lucide-react';
import { shortHash } from '../../lib/format.ts';
import { usePersonaSources } from './persona-provider.tsx';

/**
 * 顶部遥测：Phase 0 两处真实只读投影的正式页面落点。
 *
 * - `observability.databasePool`：服务端 api 进程内的 `pg.Pool` 实时快照
 *   （`totalCount` / `idleCount` / `waitingCount` / `poolMax` / `pgMaxConnections`）；
 * - `release.uig`：独立 UIG 通道的活动指针（`bundleSha256` / `sourceSha` / `activatedAt`），
 *   与 `release.release` 的主发行 SHA 分开呈现。
 *
 * 诚实口径（设计稿 §2.7）：
 *
 * 1. **池只报本进程**：worker / rsi / 预览各有独立池，这个进程读不到；界面明确写
 *    「api 进程池」，绝不把三个进程的池相加冒充平台总数。
 * 2. **缺失即不可得**：服务端没注入池探针（旧版服务端）或没注入 UIG 指针时，对应
 *    读数显示「不可得」并说明原因，绝不填 0、也绝不把「未注入」画成「没发过版」。
 */

export interface PlatformTelemetryProps {
  /** `compact` 用于顶栏胶囊；`full` 用于状态卡。 */
  variant?: 'compact' | 'full';
  className?: string;
}

export function PlatformTelemetry({ variant = 'compact', className }: PlatformTelemetryProps) {
  const { observability, release } = usePersonaSources();
  const pool = observability.data?.databasePool ?? null;
  const uig = release.data?.uig ?? null;
  const mainSha = release.data?.release ?? null;

  const poolUnavailable = observability.data === null || pool === null;
  const poolLabel = poolUnavailable
    ? '不可得'
    : `${pool.totalCount} / ${pool.poolMax}${pool.waitingCount > 0 ? ` · 排队 ${pool.waitingCount}` : ''}`;

  if (variant === 'compact') {
    return (
      <span className={className ?? 'top-telemetry'} data-persona-telemetry="compact">
        <span
          className="telemetry-capsule"
          data-metric="database-pool"
          data-availability={poolUnavailable ? 'unavailable' : 'ready'}
          title={
            poolUnavailable
              ? '服务端未注入连接池探针：读数不可得（绝不填 0）'
              : `api 进程池占用 ${pool.totalCount} / 上限 ${pool.poolMax} · 空闲 ${pool.idleCount} · 排队 ${pool.waitingCount}`
          }
        >
          <Database aria-hidden="true" size={12} />
          池 {poolLabel}
        </span>
        <span
          className="telemetry-capsule"
          data-metric="main-release"
          data-availability={release.data === null ? 'unavailable' : 'ready'}
          title={mainSha ?? '当前服务使用默认构建，没有活动发行'}
        >
          <GitBranch aria-hidden="true" size={12} />
          主发行 {mainSha ? shortHash(mainSha, 8) : '不可得'}
        </span>
        <span
          className="telemetry-capsule"
          data-metric="uig-release"
          data-availability={uig ? 'ready' : 'unavailable'}
          title={
            uig
              ? `UIG 独立通道 bundleSha256=${uig.bundleSha256}${uig.sourceSha ? ` · sourceSha=${uig.sourceSha}` : ''}${uig.activatedAt ? ` · 激活于 ${uig.activatedAt}` : ''}`
              : '本通道不可得：服务端未注入 UIG 通道指针（不是「没发过版」）'
          }
        >
          <Waves aria-hidden="true" size={12} />
          UIG {uig ? shortHash(uig.bundleSha256, 8) : '不可得'}
        </span>
      </span>
    );
  }

  return (
    <div className={className ?? 'platform-telemetry'} data-persona-telemetry="full">
      <section className="telemetry-card" data-metric="database-pool">
        <header>
          <Database aria-hidden="true" size={14} />
          <h3>连接池 · api 进程池</h3>
          <span className="telemetry-tag">{pool ? '已读取' : '不可得'}</span>
        </header>
        {pool ? (
          <dl className="telemetry-facts">
            <div>
              <dt>占用 / 上限</dt>
              <dd>
                {pool.totalCount} / {pool.poolMax}
              </dd>
            </div>
            <div>
              <dt>空闲</dt>
              <dd>{pool.idleCount}</dd>
            </div>
            <div>
              <dt>排队</dt>
              <dd data-alert={pool.waitingCount > 0 ? 'true' : undefined}>{pool.waitingCount}</dd>
            </div>
            <div>
              <dt>实例上限</dt>
              <dd>{pool.pgMaxConnections === null ? '不可得' : pool.pgMaxConnections}</dd>
            </div>
          </dl>
        ) : (
          <p className="muted">
            {observability.loading
              ? '读取中…'
              : '服务端未注入连接池探针（旧版服务端或本进程未持有池）：读数不可得，不显示任何数字。'}
          </p>
        )}
        <p className="telemetry-note">
          <Radio aria-hidden="true" size={11} />
          只报本进程。worker / rsi / 预览各自独立的池在本进程不可得，不做汇总。
        </p>
      </section>

      <section className="telemetry-card" data-metric="release-channels">
        <header>
          <GitBranch aria-hidden="true" size={14} />
          <h3>双通道发布</h3>
          <span className="telemetry-tag">{mainSha || uig ? '已读取' : '不可得'}</span>
        </header>
        <dl className="telemetry-facts">
          <div>
            <dt>主发行</dt>
            <dd>
              <code title={mainSha ?? undefined}>{mainSha ? shortHash(mainSha, 16) : '不可得'}</code>
            </dd>
          </div>
          <div>
            <dt>UIG 通道</dt>
            <dd>
              <code title={uig?.bundleSha256 ?? undefined}>{uig ? shortHash(uig.bundleSha256, 16) : '不可得'}</code>
            </dd>
          </div>
          <div>
            <dt>UIG 来源提交</dt>
            <dd>
              <code title={uig?.sourceSha ?? undefined}>{uig?.sourceSha ? shortHash(uig.sourceSha, 12) : '未锚定'}</code>
            </dd>
          </div>
          <div>
            <dt>上一版可回滚</dt>
            <dd>
              <code title={uig?.previousBundleSha256 ?? undefined}>
                {uig?.previousBundleSha256 ? shortHash(uig.previousBundleSha256, 12) : '无'}
              </code>
            </dd>
          </div>
        </dl>
        <p className="telemetry-note">
          {uig
            ? `独立通道激活于 ${uig.activatedAt ?? '未登记时刻'}。切换指针后仍需重启服务才会真正换掉所服务的 UI 目录。`
            : '本通道不可得：服务端未注入 UIG 指针。这不是「没发过版」，只是这个进程看不到指针。'}
        </p>
      </section>
    </div>
  );
}
