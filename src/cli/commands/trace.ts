import { dirname, join } from 'node:path';
import { resolveBrowserConfigPath, resolveComputerConfigPath } from '../aap-home.ts';
import {
  CliUsageError,
  flagBool,
  flagEnum,
  flagNonNegativeInt,
  flagString,
  type ParsedArgs,
} from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, renderTable, shortId } from '../format.ts';
import {
  loadSharedModule,
  type AtomicFsModule,
  type TraceIndexModule,
} from '../shared-loader.ts';

/**
 * 零第三方依赖的 AAP 跨端 Trace 浏览与根因分析命令域：
 * - `aap trace list [--source all|browser|desktop] [--aap-version <ver>] [--tool <name>] [--status ok|failed|blocked] [--limit N] [--json]`
 * - `aap trace analyze [--source all|browser|desktop] [--aap-version <ver>] [--tool <name>] [--by-version] [--days N] [--json]`
 *
 * 聚合 Browser Use 与 Computer Use 的脱敏 `index.jsonl` 索引。
 */

const TRACE_SOURCES = ['all', 'browser', 'desktop'] as const;
export type TraceSource = (typeof TRACE_SOURCES)[number];
const TRACE_STATUSES = ['ok', 'failed', 'blocked'] as const;
export type TraceStatus = (typeof TRACE_STATUSES)[number];

export interface McpTraceRecord {
  readonly file: string;
  readonly traceId: string;
  readonly domain: 'browser' | 'desktop';
  readonly tool: string;
  readonly summary: string;
  readonly status: TraceStatus;
  readonly aapVersion: string;
  readonly componentVersion?: string;
  readonly platform?: string;
  readonly stopReason?: string;
  readonly recordedAt: string;
  readonly durationMs: number;
  readonly error?: string;
}

export interface TraceVersionSummary {
  readonly aapVersion: string;
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly blocked: number;
  readonly successRate: number;
  readonly avgDurationMs: number;
  readonly p95DurationMs: number;
}

export interface TraceToolSummary {
  readonly tool: string;
  readonly domain: 'browser' | 'desktop';
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly blocked: number;
  readonly successRate: number;
  readonly avgDurationMs: number;
  readonly p95DurationMs: number;
}

export interface TraceAnalysisReport {
  readonly source: TraceSource;
  readonly windowDays: number | null;
  readonly totalTraces: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly blocked: number;
  readonly successRate: number;
  readonly byVersion: readonly TraceVersionSummary[];
  readonly byTool: readonly TraceToolSummary[];
  readonly failureClusters: readonly {
    readonly category: string;
    readonly tool: string;
    readonly count: number;
    readonly sampleTraceIds: readonly string[];
    readonly sampleError: string;
  }[];
  readonly recommendations: readonly string[];
  readonly suggestedCommands: readonly string[];
}

function normalizeAapVersion(value: unknown): string {
  if (typeof value !== 'string') return 'unknown';
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'unknown') return 'unknown';
  return /^\d+\.\d+\.\d+/.test(trimmed) ? `v${trimmed}` : trimmed;
}

function classifyFailureReason(error: string): string {
  const lower = error.toLowerCase();
  if (/sensitive_window_blocked|sensitive_blocked|blocked_sensitive|human_takeover|approval_required|user_access_required/.test(lower)) {
    return 'safety_guard_blocked';
  }
  if (/max_steps_reached|agent_turns_exhausted/.test(lower)) return 'step_or_turn_limit';
  if (/^task_cancelled\b|cancelled by caller/.test(lower)) return 'cancelled';
  if (/429|rate.?limit|quota|额度|限流/.test(lower)) return 'quota_or_rate_limit';
  if (/timeout|timed out|超时|etimedout/.test(lower)) return 'timeout';
  if (/target_identity_changed|snapshot_changed|target_unavailable/.test(lower)) return 'target_drift';
  if (/desktop_busy|operation_busy|resource_lease_busy/.test(lower)) return 'resource_busy';
  return 'execution_error';
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function normalizeTraceEntry(
  item: Record<string, unknown>,
  indexPath: string,
  domain: 'browser' | 'desktop',
): McpTraceRecord | null {
  const traceId = typeof item.traceId === 'string' ? item.traceId.trim() : '';
  if (!traceId) return null;

  const stopReason = typeof item.stopReason === 'string' && item.stopReason.trim()
    ? item.stopReason.trim()
    : (item.blocked === 'sensitive'
      ? 'sensitive_blocked'
      : (typeof item.blocked === 'string' && item.blocked !== 'none' ? `blocked:${item.blocked}` : undefined));
  const isBlocked = stopReason === 'sensitive_blocked'
    || item.blocked === 'sensitive'
    || item.errorCode === 'SENSITIVE_WINDOW_BLOCKED';
  const status: TraceStatus = isBlocked ? 'blocked' : (item.ok === true ? 'ok' : 'failed');

  const tool = typeof item.tool === 'string' && item.tool.trim()
    ? item.tool.trim()
    : (domain === 'browser' ? 'browser_task' : 'desktop_task');
  const summary = typeof item.goal === 'string' && item.goal.trim() ? item.goal.trim() : tool;
  const errSummary = typeof item.errorSummary === 'string' ? item.errorSummary.trim() : '';
  const errorText = typeof item.errorCode === 'string' && item.errorCode.trim()
    ? `${item.errorCode.trim()}${errSummary ? `: ${errSummary}` : ''}`
    : (errSummary || (stopReason && status !== 'ok' ? stopReason : ''));

  const aapVersion = normalizeAapVersion(item.aapVersion);
  const componentVersion = typeof item.componentVersion === 'string' && item.componentVersion.trim()
    ? item.componentVersion.trim()
    : undefined;
  const platform = typeof item.platform === 'string' && item.platform.trim()
    ? item.platform.trim()
    : undefined;
  const recordedAt = typeof item.ts === 'string' ? item.ts : '';
  const durationMs = typeof item.elapsedMs === 'number' && Number.isFinite(item.elapsedMs) ? item.elapsedMs : 0;

  return {
    file: indexPath,
    traceId,
    domain,
    tool,
    summary: summary.slice(0, 120),
    status,
    aapVersion,
    ...(componentVersion ? { componentVersion } : {}),
    ...(platform ? { platform } : {}),
    ...(stopReason ? { stopReason } : {}),
    recordedAt,
    durationMs,
    ...(status !== 'ok' && errorText ? { error: errorText } : {}),
  };
}

function resolveTraceIndexTargets(
  source: TraceSource,
  env: NodeJS.ProcessEnv,
): Array<{ readonly indexPath: string; readonly domain: 'browser' | 'desktop' }> {
  const targets: Array<{ readonly indexPath: string; readonly domain: 'browser' | 'desktop' }> = [];
  if (source === 'browser' || source === 'all') {
    targets.push({
      indexPath: join(dirname(resolveBrowserConfigPath(env)), 'browser-recovery', 'traces', 'index.jsonl'),
      domain: 'browser',
    });
  }
  if (source === 'desktop' || source === 'all') {
    targets.push({
      indexPath: join(dirname(resolveComputerConfigPath(env)), 'traces', 'index.jsonl'),
      domain: 'desktop',
    });
  }
  return targets;
}

export async function readMcpArchivedTraces(
  source: TraceSource,
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly tailLimit?: number } = {},
): Promise<McpTraceRecord[]> {
  const targets = resolveTraceIndexTargets(source, env);
  const results: McpTraceRecord[] = [];
  if (typeof options.tailLimit === 'number' && options.tailLimit > 0) {
    const traceIdx = await loadSharedModule<TraceIndexModule>('trace-index.mjs', env);
    for (const target of targets) {
      const { entries } = await traceIdx.readTailJsonlEntries<Record<string, unknown>>(target.indexPath, {
        limit: options.tailLimit,
      });
      for (const item of entries) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const normalized = normalizeTraceEntry(item, target.indexPath, target.domain);
        if (normalized) results.push(normalized);
      }
    }
  } else {
    const atomicFs = await loadSharedModule<AtomicFsModule>('atomic-fs.mjs', env);
    for (const target of targets) {
      const { entries } = await atomicFs.readJsonlTolerant<Record<string, unknown>>(target.indexPath);
      for (const item of entries) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const normalized = normalizeTraceEntry(item, target.indexPath, target.domain);
        if (normalized) results.push(normalized);
      }
    }
  }
  return results.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
}

export function analyzeMcpTraces(
  records: readonly McpTraceRecord[],
  source: TraceSource = 'all',
  windowDays: number | null = null,
): TraceAnalysisReport {
  const succeeded = records.filter(r => r.status === 'ok').length;
  const failed = records.filter(r => r.status === 'failed').length;
  const blocked = records.filter(r => r.status === 'blocked').length;
  const total = records.length;
  const successRate = total > 0 ? Math.round((succeeded / total) * 1000) / 10 : 100;

  const verMap = new Map<string, McpTraceRecord[]>();
  for (const r of records) {
    const ver = r.aapVersion || 'unknown';
    const list = verMap.get(ver) ?? [];
    list.push(r);
    verMap.set(ver, list);
  }
  const byVersion: TraceVersionSummary[] = [...verMap.entries()].map(([aapVersion, items]) => {
    const okCount = items.filter(i => i.status === 'ok').length;
    const failCount = items.filter(i => i.status === 'failed').length;
    const blockCount = items.filter(i => i.status === 'blocked').length;
    const durations = items.map(i => i.durationMs).filter(v => v > 0).sort((a, b) => a - b);
    const avgDurationMs = durations.length > 0
      ? Math.round(durations.reduce((s, v) => s + v, 0) / durations.length)
      : 0;
    return {
      aapVersion,
      total: items.length,
      succeeded: okCount,
      failed: failCount,
      blocked: blockCount,
      successRate: items.length > 0 ? Math.round((okCount / items.length) * 1000) / 10 : 100,
      avgDurationMs,
      p95DurationMs: percentile(durations, 95),
    };
  }).sort((a, b) => {
    if (a.aapVersion === 'unknown') return 1;
    if (b.aapVersion === 'unknown') return -1;
    return b.aapVersion.localeCompare(a.aapVersion, undefined, { numeric: true });
  });

  const toolMap = new Map<string, McpTraceRecord[]>();
  for (const r of records) {
    const key = `${r.domain}::${r.tool}`;
    const list = toolMap.get(key) ?? [];
    list.push(r);
    toolMap.set(key, list);
  }
  const byTool: TraceToolSummary[] = [...toolMap.values()].map(items => {
    const first = items[0]!;
    const okCount = items.filter(i => i.status === 'ok').length;
    const failCount = items.filter(i => i.status === 'failed').length;
    const blockCount = items.filter(i => i.status === 'blocked').length;
    const durations = items.map(i => i.durationMs).filter(v => v > 0).sort((a, b) => a - b);
    const avgDurationMs = durations.length > 0
      ? Math.round(durations.reduce((s, v) => s + v, 0) / durations.length)
      : 0;
    return {
      tool: first.tool,
      domain: first.domain,
      total: items.length,
      succeeded: okCount,
      failed: failCount,
      blocked: blockCount,
      successRate: items.length > 0 ? Math.round((okCount / items.length) * 1000) / 10 : 100,
      avgDurationMs,
      p95DurationMs: percentile(durations, 95),
    };
  }).sort((a, b) => b.total - a.total);

  const clusterMap = new Map<string, { category: string; tool: string; count: number; sampleTraceIds: string[]; sampleError: string }>();
  for (const r of records) {
    if (r.status === 'ok' || !r.error) continue;
    const category = classifyFailureReason(r.error);
    const key = `${category}::${r.tool}`;
    const existing = clusterMap.get(key) ?? {
      category,
      tool: r.tool,
      count: 0,
      sampleTraceIds: [],
      sampleError: r.error.slice(0, 200),
    };
    existing.count += 1;
    if (existing.sampleTraceIds.length < 5 && !existing.sampleTraceIds.includes(r.traceId)) {
      existing.sampleTraceIds.push(r.traceId);
    }
    clusterMap.set(key, existing);
  }
  const failureClusters = [...clusterMap.values()].sort((a, b) => b.count - a.count);

  const recommendations: string[] = [];
  if (records.length === 0) {
    recommendations.push('当前尚无 Trace 记录；执行 Browser Use / Computer Use 任务后会自动落盘脱敏索引。');
  }
  for (const cluster of failureClusters.slice(0, 3)) {
    if (cluster.category === 'timeout') {
      recommendations.push(`工具 ${cluster.tool} 出现 ${cluster.count} 次超时，建议用 ${cluster.tool.startsWith('browser_') ? 'browser_trace' : 'desktop_trace'} 排查样本 ${cluster.sampleTraceIds[0] ?? '-'}。`);
    } else if (cluster.category === 'safety_guard_blocked') {
      recommendations.push(`工具 ${cluster.tool} 触发 ${cluster.count} 次安全拦截/人工接管，请按护栏提示确认后再携原 operationId 续跑。`);
    } else if (cluster.category === 'quota_or_rate_limit') {
      recommendations.push(`工具 ${cluster.tool} 出现 ${cluster.count} 次限流或配额不足，建议高频重复路径沉淀为确定性配方（aap recipe）。`);
    } else {
      recommendations.push(`工具 ${cluster.tool} 出现 ${cluster.count} 次异常（${cluster.category}），建议抽查样本 ${cluster.sampleTraceIds[0] ?? '-'} 定位根因。`);
    }
  }
  for (const t of byTool) {
    if (t.p95DurationMs >= 120_000) {
      recommendations.push(`工具 ${t.tool} P95 耗时达 ${Math.round(t.p95DurationMs / 1000)}s，建议将高频固定步骤固化为确定性配方（aap recipe）或改走 L0/L1 工具。`);
    }
  }
  if (records.length > 0 && recommendations.length === 0) {
    recommendations.push('近期全部跨端执行轨迹运行健康，无显著失败聚集。');
  }

  const suggestedCommands: string[] = [];
  const sampleId = failureClusters[0]?.sampleTraceIds[0];
  if (sampleId) {
    const rec = records.find(r => r.traceId === sampleId);
    suggestedCommands.push(`aap trace list --source ${rec?.domain ?? 'all'} --status failed --json`);
  }

  return {
    source,
    windowDays,
    totalTraces: total,
    succeeded,
    failed,
    blocked,
    successRate,
    byVersion,
    byTool,
    failureClusters,
    recommendations,
    suggestedCommands,
  };
}

export async function runTraceCommand(
  ctx: CliContext,
  action: string | undefined,
  _rest: readonly string[],
  args: ParsedArgs,
): Promise<void> {
  const sub = action ?? 'list';
  const source = flagEnum(args, 'source', TRACE_SOURCES) ?? 'all';
  const toolFilter = flagString(args, 'tool');
  const statusFilter = flagEnum(args, 'status', TRACE_STATUSES);
  const aapVersionFilterRaw = flagString(args, 'aap-version');
  const aapVersionFilter = aapVersionFilterRaw ? normalizeAapVersion(aapVersionFilterRaw) : undefined;
  const byVersionFlag = flagBool(args, 'by-version', false);

  const limitArg = sub === 'list' ? (flagNonNegativeInt(args, 'limit', { max: 500 }) ?? 20) : undefined;
  const listTail = sub === 'list' && !toolFilter && !statusFilter && !aapVersionFilter && limitArg !== 0
    ? 500
    : undefined;
  let records = await readMcpArchivedTraces(source, ctx.env, listTail ? { tailLimit: listTail } : {});
  if (toolFilter) records = records.filter(r => r.tool === toolFilter);
  if (statusFilter) records = records.filter(r => r.status === statusFilter);
  if (aapVersionFilter) records = records.filter(r => r.aapVersion === aapVersionFilter);

  if (sub === 'list') {
    const limit = limitArg ?? 20;
    const sliced = limit > 0 ? records.slice(0, limit) : records;
    const table = renderTable(
      ['Trace ID', 'AAP版本', '端', '工具', '状态', '耗时(s)', '时间'],
      sliced.map(r => [
        shortId(r.traceId, 12),
        r.aapVersion,
        r.domain,
        r.tool,
        r.status,
        r.durationMs > 0 ? (r.durationMs / 1000).toFixed(1) : '-',
        r.recordedAt ? r.recordedAt.slice(0, 19) : '-',
      ]),
    );
    emitResult(
      ctx,
      { source, total: records.length, traces: sliced },
      `跨端 Trace 索引（来源：${source}，共 ${records.length} 条，展示 ${sliced.length} 条）\n${table}`,
    );
    return;
  }

  if (sub === 'analyze') {
    const days = flagNonNegativeInt(args, 'days', { max: 365 });
    if (days !== undefined && days > 0) {
      const cutoff = Date.now() - days * 86_400_000;
      records = records.filter(r => {
        const ts = Date.parse(r.recordedAt);
        return Number.isFinite(ts) && ts >= cutoff;
      });
    }
    const report = analyzeMcpTraces(records, source, days ?? null);
    const lines = [
      `Trace 分析报告（来源：${report.source}${report.windowDays ? `，近 ${report.windowDays} 天` : ''}${aapVersionFilter ? `，版本 ${aapVersionFilter}` : ''}）`,
      `总计：${report.totalTraces} | 成功 ${report.succeeded} · 失败 ${report.failed} · 安全拦截 ${report.blocked} | 成功率 ${report.successRate}%`,
    ];
    if (report.byVersion.length > 0 && (byVersionFlag || report.byVersion.some(v => v.aapVersion !== 'unknown'))) {
      lines.push('\n按 AAP 版本汇总：');
      lines.push(renderTable(
        ['AAP 版本', '总数', '成功', '失败', '拦截', '成功率', '均耗(s)', 'P95(s)'],
        report.byVersion.map(v => [
          v.aapVersion,
          String(v.total),
          String(v.succeeded),
          String(v.failed),
          String(v.blocked),
          `${v.successRate}%`,
          (v.avgDurationMs / 1000).toFixed(1),
          (v.p95DurationMs / 1000).toFixed(1),
        ]),
      ));
    }
    if (report.byTool.length > 0) {
      lines.push('\n按工具汇总：');
      lines.push(renderTable(
        ['工具', '端', '总数', '成功', '失败', '拦截', '成功率', '均耗(s)', 'P95(s)'],
        report.byTool.map(t => [
          t.tool,
          t.domain,
          String(t.total),
          String(t.succeeded),
          String(t.failed),
          String(t.blocked),
          `${t.successRate}%`,
          (t.avgDurationMs / 1000).toFixed(1),
          (t.p95DurationMs / 1000).toFixed(1),
        ]),
      ));
    }
    if (report.failureClusters.length > 0) {
      lines.push('\n失败根因聚类：');
      for (const c of report.failureClusters) {
        lines.push(`- [${c.category}] ${c.tool} × ${c.count}（样本：${c.sampleTraceIds.map(id => shortId(id, 8)).join(', ')}）— ${c.sampleError}`);
      }
    }
    lines.push('\n优化建议：');
    for (const rec of report.recommendations) {
      lines.push(`- ${rec}`);
    }
    emitResult(ctx, report, lines.join('\n'));
    return;
  }

  throw new CliUsageError(`未知 trace 子命令：${sub}。支持：list、analyze`);
}
