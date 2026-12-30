import {
  assertAllowedFlags,
  CliUsageError,
  flagBool,
  flagEnum,
  flagNonNegativeInt,
  flagString,
  type ParsedArgs,
} from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, renderTable, shortId } from '../format.ts';
import { loadSharedModule, type TraceEngineModule } from '../shared-loader.ts';

const TRACE_SOURCES = ['all', 'hub', 'browser', 'desktop'] as const;
export type TraceSource = (typeof TRACE_SOURCES)[number];
const TRACE_STATUSES = ['ok', 'failed', 'blocked'] as const;
export type TraceStatus = (typeof TRACE_STATUSES)[number];

export interface McpTraceRecord {
  readonly file: string;
  readonly traceId: string;
  readonly domain: 'hub' | 'browser' | 'desktop';
  readonly tool: string;
  readonly tier?: string;
  readonly summary: string;
  readonly status: TraceStatus;
  readonly aapVersion: string;
  readonly componentVersion?: string;
  readonly platform?: string;
  readonly stopReason?: string;
  readonly recordedAt: string;
  readonly durationMs: number;
  readonly error?: string;
  readonly parentTraceId?: string;
  readonly operationId?: string;
  readonly recipeName?: string;
  readonly workflowHash?: string;
  readonly completionStatus?: string;
  readonly verifiedBy?: string;
  readonly effect?: string;
  readonly target?: string;
  readonly anomalyTags?: readonly string[];
  readonly breakdownMs?: Record<string, number>;
  readonly targeting?: Record<string, number>;
  readonly tokens?: { readonly inputTokens: number; readonly outputTokens: number };
}

export interface TraceAnalysisReport {
  readonly source: TraceSource;
  readonly windowDays: number | null;
  readonly totalTraces: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly blocked: number;
  readonly successRate: number | null;
  readonly coverage: readonly Record<string, unknown>[];
  readonly taskMetrics: Record<string, number | null>;
  readonly byVersion: readonly Record<string, unknown>[];
  readonly byTool: readonly Record<string, unknown>[];
  readonly failureClusters: readonly {
    readonly category: string;
    readonly tool: string;
    readonly count: number;
    readonly sampleTraceIds: readonly string[];
    readonly sampleError: string;
  }[];
  readonly anomalySummary?: readonly { readonly tag: string; readonly count: number; readonly sampleTraceIds: readonly string[] }[];
  readonly targetingHealth?: readonly Record<string, unknown>[];
  readonly recipeCandidates?: readonly Record<string, unknown>[];
  readonly versionComparison?: Record<string, unknown> | null;
  readonly recommendations: readonly string[];
  readonly suggestedCommands: readonly string[];
}

async function getEngine(env: NodeJS.ProcessEnv = process.env): Promise<TraceEngineModule> {
  return await loadSharedModule<TraceEngineModule>('trace-engine.mjs', env);
}

export async function readMcpArchivedTraces(
  source: TraceSource,
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly tailLimit?: number } = {},
): Promise<McpTraceRecord[]> {
  const engine = await getEngine(env);
  return await engine.listUnifiedTraces(env, {
    source,
    ...(options.tailLimit ? { tailLimit: options.tailLimit } : {}),
  }) as unknown as McpTraceRecord[];
}

export async function analyzeMcpTraces(
  records: readonly McpTraceRecord[],
  source: TraceSource = 'all',
  windowDays: number | null = null,
  options: { readonly compareFrom?: string; readonly compareTo?: string; readonly includeLocalhost?: boolean; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<TraceAnalysisReport> {
  const engine = await getEngine(options.env ?? process.env);
  return await engine.analyzeStoredTraces(records as unknown as readonly Record<string, unknown>[], {
    source,
    windowDays,
    ...(options.compareFrom ? { compareFrom: options.compareFrom } : {}),
    ...(options.compareTo ? { compareTo: options.compareTo } : {}),
    ...(options.includeLocalhost ? { includeLocalhost: true } : {}),
  }, options.env) as unknown as TraceAnalysisReport;
}

function formatTraceShowText(detail: Record<string, unknown>, showEvents: boolean): string {
  const summary = (detail.summary ?? {}) as Record<string, unknown>;
  const bd = (summary.breakdownMs ?? {}) as Record<string, number>;
  const counts = (summary.counts ?? {}) as Record<string, unknown>;
  const usage = (summary.usage ?? {}) as Record<string, number>;
  const diag = (detail.diagnosis ?? {}) as Record<string, unknown>;
  const lines = [
    `Trace 详情：${String(detail.traceId)}（域：${String(detail.domain)}，工具：${String(detail.tool ?? '-')}，事件：${String(detail.totalEvents ?? 0)}）`,
    ...(detail.parentTraceId ? [`父 Trace：${String(detail.parentTraceId)}${detail.rootTraceId ? ` | 根 Trace：${String(detail.rootTraceId)}` : ''}`] : []),
    `总耗时：${((Number(summary.totalMs) || 0) / 1000).toFixed(2)}s | 拆解：model=${bd.modelMs ?? 0}ms, observe=${bd.observeMs ?? 0}ms (a11y=${bd.a11yMs ?? 0}ms, cap=${bd.captureMs ?? 0}ms), action=${bd.actionMs ?? 0}ms, settle=${bd.settleMs ?? 0}ms, ipc=${bd.ipcMs ?? 0}ms`,
    `计数：turns=${String(counts.modelRequests ?? 0)}, observes=${String(counts.observeCount ?? 0)}, actions=${String(counts.actionCount ?? 0)}, errors=${String(counts.errorCount ?? 0)}, noChange=${String(counts.noChangeCount ?? 0)} | Tokens: in=${usage.inputTokens ?? 0}, out=${usage.outputTokens ?? 0}`,
  ];
  const tags = (summary.anomalyTags ?? []) as string[];
  if (tags.length > 0) lines.push(`异常标签：${tags.join(', ')}`);
  const findings = (diag.findings ?? []) as Array<{ severity: string; code: string; title: string; evidence: string; suggestion: string }>;
  if (findings.length > 0) {
    lines.push('\n自动根因诊断：');
    for (const f of findings) {
      lines.push(`- [${f.severity.toUpperCase()}:${f.code}] ${f.title}`);
      if (f.evidence) lines.push(`  证据：${f.evidence}`);
      if (f.suggestion) lines.push(`  建议：${f.suggestion}`);
    }
  }
  const shots = (summary.screenshots ?? []) as string[];
  if (shots.length > 0) {
    lines.push(`\n关联截图（${shots.length}）：`);
    for (const s of shots.slice(0, 6)) lines.push(`- ${s}`);
  }
  const children = (detail.children ?? []) as Array<Record<string, unknown>>;
  if (children.length > 0) {
    lines.push('\n子调用链：');
    for (const c of children) {
      const cSum = (c.summary ?? {}) as Record<string, unknown>;
      lines.push(`- [${String(c.domain)}] ${String(c.traceId)} (${((Number(cSum.totalMs) || 0) / 1000).toFixed(2)}s, events=${String(c.totalEvents ?? 0)})`);
    }
  }
  if (showEvents) {
    const events = (detail.events ?? []) as Array<Record<string, unknown>>;
    lines.push(`\n关键事件时间线（展示最后 ${events.length} 条）：`);
    for (const ev of events) {
      const ts = typeof ev.ts === 'string' ? ev.ts.slice(11, 23) : '-';
      const dur = typeof ev.durationMs === 'number' ? ` ${ev.durationMs}ms` : (typeof ev.elapsedMs === 'number' ? ` ${ev.elapsedMs}ms` : '');
      const extra = ev.action || ev.tool || ev.tag || ev.code || ev.errorCode || '';
      lines.push(`  ${ts} [${String(ev.event)}]${extra ? ` ${String(extra)}` : ''}${dur}`);
    }
  }
  return lines.join('\n');
}

const TRACE_ALLOWED_FLAGS: Readonly<Record<string, readonly string[]>> = {
  suggest: ['sample', 'mode', 'receipt'],
  runtime: ['component', 'kind', 'limit'],
  show: ['source', 'id', 'tree', 'events', 'limit'],
  list: ['source', 'tool', 'status', 'aap-version', 'operation', 'recipe', 'anomaly', 'limit'],
  analyze: ['source', 'tool', 'status', 'aap-version', 'operation', 'recipe', 'anomaly', 'by-version', 'days', 'since', 'compare', 'include-localhost'],
};

export type ChooseOne = (
  args: { state: string; question: string; options: string[] }, signal: AbortSignal,
) => Promise<unknown>;

export async function runTraceCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
  chooseOne?: ChooseOne,
): Promise<void> {
  const sub = action ?? 'list';
  const allowed = TRACE_ALLOWED_FLAGS[sub];
  if (!allowed) {
    throw new CliUsageError(`未知 trace 子命令：${sub}。支持：list、show、analyze、runtime、suggest`);
  }
  assertAllowedFlags(args, allowed, `aap trace ${sub}`);
  if (sub === 'suggest') {
    const file = flagString(args, 'sample');
    const mode = flagEnum(args, 'mode', ['rules', 'prepare', 'system-one', 'replay'] as const) ?? 'rules';
    const receipt = flagString(args, 'receipt');
    if (!file || rest.length || (mode === 'replay' ? !receipt : receipt !== undefined)
      || Array.isArray(args.flags.receipt)) {
      throw new CliUsageError('用法：aap trace suggest --sample <file> [--mode rules|prepare|system-one|replay] [--receipt <file>] [--json]（仅 replay 必须提供 --receipt）');
    }
    const { previewFile } = await loadSharedModule<{
      previewFile(file: string, mode: string, chooseOne?: ChooseOne, receipt?: string): Promise<unknown>;
    }>('trace-suggestion.mjs', ctx.env);
    emitResult(ctx, await previewFile(file, mode, chooseOne, receipt));
    return;
  }
  const engine = await getEngine(ctx.env);

  if (sub === 'runtime') {
    const component = flagString(args, 'component');
    const kind = flagString(args, 'kind');
    const limit = flagNonNegativeInt(args, 'limit', { max: 200 }) ?? 30;
    const data = await engine.readRuntimeEvents(ctx.env, { limit, component, kind });
    const table = renderTable(
      ['时间', '组件', '事件', '版本', '摘要'],
      data.events.map(ev => [
        typeof ev.ts === 'string' ? ev.ts.slice(0, 19) : '-',
        String(ev.component ?? '-'),
        String(ev.kind ?? '-'),
        String(ev.aapVersion ?? '-'),
        String(ev.reason ?? ev.error ?? ev.release ?? ev.code ?? '-').slice(0, 60),
      ]),
    );
    emitResult(ctx, data, `运行态生命周期事件（共 ${data.total} 条，展示 ${data.events.length} 条）\n${table}`);
    return;
  }

  if (sub === 'show') {
    const traceId = rest[0] || flagString(args, 'id');
    if (!traceId) throw new CliUsageError('用法：aap trace show <traceId> [--source all|hub|browser|desktop] [--tree] [--events] [--limit N] [--json]');
    const source = flagEnum(args, 'source', TRACE_SOURCES) ?? 'all';
    const limit = flagNonNegativeInt(args, 'limit', { max: 500 }) ?? 100;
    const includeTree = flagBool(args, 'tree', true);
    const showEvents = flagBool(args, 'events', false);
    const detail = await engine.readTraceDetail(ctx.env, { domain: source, traceId, limit, includeTree });
    emitResult(ctx, detail, formatTraceShowText(detail, showEvents));
    return;
  }

  const source = flagEnum(args, 'source', TRACE_SOURCES) ?? 'all';
  const toolFilter = flagString(args, 'tool');
  const statusFilter = flagEnum(args, 'status', TRACE_STATUSES);
  const aapVersionFilter = flagString(args, 'aap-version');
  const operationFilter = flagString(args, 'operation');
  const recipeFilter = flagString(args, 'recipe');
  const anomalyFilter = flagString(args, 'anomaly');
  const byVersionFlag = flagBool(args, 'by-version', false);
  const limitArg = sub === 'list' ? (flagNonNegativeInt(args, 'limit', { max: 500 }) ?? 20) : undefined;

  let windowMs: number | undefined;
  let windowDays: number | null = null;
  let compareFrom: string | undefined;
  let compareTo: string | undefined;
  const includeLocalhost = sub === 'analyze' ? flagBool(args, 'include-localhost', false) : false;
  if (sub === 'analyze') {
    const days = flagNonNegativeInt(args, 'days', { max: 365 });
    const sinceRaw = flagString(args, 'since');
    if (days !== undefined && sinceRaw !== undefined) {
      throw new CliUsageError('--days 与 --since 不能同时使用。');
    }
    windowDays = days ?? null;
    if (sinceRaw) {
      const m = /^(\d+(?:\.\d+)?)\s*(h|d)$/i.exec(sinceRaw.trim());
      if (!m) throw new CliUsageError('--since 格式应为 <N>h 或 <N>d，例如 --since 48h 或 --since 7d');
      const num = Number(m[1]);
      const unit = m[2]!.toLowerCase();
      windowMs = unit === 'h' ? num * 3_600_000 : num * 86_400_000;
      if (!Number.isFinite(windowMs) || windowMs <= 0 || windowMs > 365 * 86_400_000) {
        throw new CliUsageError('--since 数值超出合法范围（最大 365d / 8760h）');
      }
      windowDays = Math.round((windowMs / 86_400_000) * 100) / 100;
    } else if (days !== undefined && days > 0) {
      windowMs = days * 86_400_000;
    }
    const compareRaw = flagString(args, 'compare');
    if (compareRaw) {
      const parts = compareRaw.split('..').map(s => s.trim()).filter(Boolean);
      if (parts.length !== 2) throw new CliUsageError('--compare 格式应为 <vA>..<vB>，例如 --compare v0.1.92..v0.1.93');
      [compareFrom, compareTo] = parts;
    }
  }

  const hasFilters = Boolean(toolFilter || statusFilter || aapVersionFilter || operationFilter || recipeFilter || anomalyFilter);
  const coverage: Record<string, unknown>[] = [];
  let records = await engine.listUnifiedTraces(ctx.env, {
    coverage,
    source,
    tool: toolFilter,
    status: statusFilter,
    aapVersion: aapVersionFilter,
    operationId: operationFilter,
    recipeName: recipeFilter,
    anomalyTag: anomalyFilter,
    tailLimit: sub === 'list' && !hasFilters && limitArg !== 0 ? 500 : undefined,
  }) as unknown as McpTraceRecord[];

  if (sub === 'list') {
    const limit = limitArg ?? 20;
    const sliced = limit > 0 ? records.slice(0, limit) : records;
    const table = renderTable(
      ['Trace ID', '版本', '域', '工具', '状态', '耗时(s)', '异常标签', '时间'],
      sliced.map(r => [
        shortId(r.traceId, 14),
        r.aapVersion,
        r.domain,
        r.tool,
        r.status,
        r.durationMs > 0 ? (r.durationMs / 1000).toFixed(1) : '-',
        r.anomalyTags?.slice(0, 2).join(',') || '-',
        r.recordedAt ? r.recordedAt.slice(0, 19) : '-',
      ]),
    );
    emitResult(
      ctx,
      { source, coverage, total: records.length, traces: sliced },
      `Trace 索引尾窗（来源：${source}，共 ${records.length} 条，展示 ${sliced.length} 条）\n${table}`,
    );
    return;
  }

  if (windowMs !== undefined && windowMs > 0) {
    const cutoff = Date.now() - windowMs;
    records = records.filter(r => {
      const ts = Date.parse(r.recordedAt);
      return Number.isFinite(ts) && ts >= cutoff;
    });
  }
  const report = await engine.analyzeStoredTraces(records as unknown as readonly Record<string, unknown>[], {
    source,
    windowDays,
    coverage, ...(compareFrom ? { compareFrom } : {}),
    ...(compareTo ? { compareTo } : {}),
    ...(includeLocalhost ? { includeLocalhost: true } : {}),
  }, ctx.env) as unknown as TraceAnalysisReport;
  const lines = [
    `Trace 分析与优化报告（来源：${report.source}${report.windowDays ? `，近 ${report.windowDays} 天` : ''}${aapVersionFilter ? `，版本 ${engine.normalizeAapVersion(aapVersionFilter)}` : ''}）`,
    `总计：${report.totalTraces} | 成功 ${report.succeeded} · 失败 ${report.failed} · 安全拦截 ${report.blocked} | 成功率 ${report.successRate == null ? '无样本' : report.successRate + '%'}`,
  ];
  const metrics = report.taskMetrics;
  if (metrics?.successes) lines.push(`每成功任务调用 ${metrics.callsPerSuccess}（P95 ${metrics.p95Calls}），Token ${metrics.tokensPerSuccess ?? '-'}（P95 ${metrics.p95Tokens ?? '-'}）`);
  if (report.versionComparison?.comparable === false) lines.push(`版本差值仅供参考，样本不可比（${String(report.versionComparison.reasons)}）`);
  if (report.byVersion.length > 0 && (byVersionFlag || report.byVersion.some(v => v.aapVersion !== 'unknown'))) {
    lines.push('\n按 AAP 版本汇总：');
    lines.push(renderTable(
      ['AAP 版本', '总数', '成功', '失败', '拦截', '成功率', '均耗(s)', 'P95(s)', '均Token'],
      report.byVersion.map(v => [
        String(v.aapVersion), String(v.total), String(v.succeeded), String(v.failed), String(v.blocked),
        `${String(v.successRate)}%`, ((Number(v.avgDurationMs) || 0) / 1000).toFixed(1),
        ((Number(v.p95DurationMs) || 0) / 1000).toFixed(1), String(v.avgTokens ?? 0),
      ]),
    ));
  }
  if (report.byTool.length > 0) {
    lines.push('\n按工具汇总（含耗时归因）：');
    lines.push(renderTable(
      ['工具', '域', '总数', '成功率', '均耗(s)', 'P95(s)', '耗时分布(M/O/A)'],
      report.byTool.map(t => {
        const bd = t.breakdownSharePct as Record<string, number> | undefined;
        const share = bd ? `${bd.model ?? 0}%/${bd.observe ?? 0}%/${bd.action ?? 0}%` : '-';
        return [
          String(t.tool), String(t.domain), String(t.total), `${String(t.successRate)}%`,
          ((Number(t.avgDurationMs) || 0) / 1000).toFixed(1), ((Number(t.p95DurationMs) || 0) / 1000).toFixed(1), share,
        ];
      }),
    ));
  }
  if (report.targetingHealth && report.targetingHealth.length > 0) {
    lines.push('\n定位健康度（按目标应用/站点）：');
    lines.push(renderTable(
      ['目标', '域', '次数', 'A11y占比', '裸坐标占比'],
      report.targetingHealth.map(h => [
        String(h.target), String(h.domain), String(h.runs), `${String(h.a11yPct)}%`, `${String(h.rawCoordPct)}%`,
      ]),
    ));
  }
  if (report.failureClusters.length > 0) {
    lines.push('\n失败根因聚类：');
    for (const c of report.failureClusters) {
      lines.push(`- [${c.category}] ${c.tool} × ${c.count}（样本：${c.sampleTraceIds.map(id => shortId(id, 10)).join(', ')}）— ${c.sampleError}`);
    }
  }
  if (report.recipeCandidates && report.recipeCandidates.length > 0) {
    lines.push('\n高频流程观察与配方候选：');
    for (const cand of report.recipeCandidates) {
      lines.push(`- ${String(cand.target)} (${String(cand.domain)}, 成功 ${String(cand.okRuns)} 次) → ${String(cand.suggestedCommand ?? '证据或收益不足，仅观察')}`);
    }
  }
  lines.push('\n优化建议：');
  for (const rec of report.recommendations) lines.push(`- ${rec}`);
  emitResult(ctx, report, lines.join('\n'));
}
