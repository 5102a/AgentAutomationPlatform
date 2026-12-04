import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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

/**
 * 零第三方依赖的 AAP Trace 归档浏览与根因/流程优化分析命令域：
 * - `aap trace list [--dir <path>] [--workflow <id>] [--status <st>] [--limit N] [--json]`
 * - `aap trace analyze [--dir <path>] [--days N] [--workflow <id>] [--json]`
 *
 * 读取 `~/.local/share/aap/traces/dev/`（或 `AAP_TRACE_ARCHIVE_ROOT` / `--dir`）下的脱敏 Trace 快照。
 */

interface ArchivedTraceStep {
  readonly key?: string;
  readonly stepKey?: string;
  readonly status?: string;
  readonly attempt?: number;
  readonly durationMs?: number;
  readonly error?: string | null;
  readonly output?: {
    readonly executionRoute?: {
      readonly provider?: string;
      readonly model?: string;
      readonly backupIndex?: number;
      readonly backupHistory?: readonly { readonly provider?: string; readonly model?: string; readonly error?: string }[];
    };
  };
}

interface ArchivedTraceNode {
  readonly taskId?: string;
  readonly title?: string;
  readonly workflow?: string;
  readonly status?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly execution?: {
    readonly totalDurationMs?: number;
    readonly retryCount?: number;
    readonly deferCount?: number;
  };
  readonly steps?: readonly ArchivedTraceStep[];
}

interface ArchivedTraceRecord {
  readonly file: string;
  readonly runId: string;
  readonly taskId: string;
  readonly title: string;
  readonly workflow: string;
  readonly status: string;
  readonly aapVersion: string;
  readonly componentVersion?: string;
  readonly platform?: string;
  readonly stopReason?: string;
  readonly recordedAt: string;
  readonly totalDurationMs: number;
  readonly retryCount: number;
  readonly deferCount: number;
  readonly backupSwitchCount: number;
  readonly failedSteps: readonly { readonly key: string; readonly error: string }[];
  readonly backupFailures: readonly { readonly provider: string; readonly model: string; readonly error: string }[];
}

function normalizeAapVersion(value: unknown): string {
  if (typeof value !== 'string') return 'legacy/unknown';
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'unknown') return 'legacy/unknown';
  return /^\d+\.\d+\.\d+/.test(trimmed) ? `v${trimmed}` : trimmed;
}

export function defaultTraceArchiveRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env.AAP_TRACE_ARCHIVE_ROOT ?? env.AAP_LLM_ARCHIVE_ROOT)?.trim();
  if (override && override.toLowerCase() !== 'off') return resolve(override);
  return join(homedir(), '.local', 'share', 'aap', 'traces');
}

function classifyFailureReason(error: string): string {
  const lower = error.toLowerCase();
  if (/sensitive_window_blocked|sensitive_blocked|blocked_sensitive|human_takeover/.test(lower)) return 'safety_guard_blocked';
  if (/max_steps_reached|max_steps_or_incomplete|agent_turns_exhausted/.test(lower)) return 'step_or_turn_limit';
  if (/^task_cancelled\b|cancelled by caller/.test(lower)) return 'cancelled';
  if (/429|rate.?limit|quota|额度|限流/.test(lower)) return 'quota_or_rate_limit';
  if (/timeout|timed out|超时|etimedout/.test(lower)) return 'timeout';
  if (/budget/.test(lower)) return 'quota_or_rate_limit';
  if (/receipt|schema|回执|验收|criteria/.test(lower)) return 'receipt_or_acceptance';
  if (/allowedpaths|越界|工作树|worktree|基线|commit/.test(lower)) return 'git_or_scope_guard';
  if (/unrecognized_model|provider|not found|未找到|不可用/.test(lower)) return 'provider_or_model_error';
  return 'execution_error';
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export async function readArchivedTraces(archiveRoot: string): Promise<ArchivedTraceRecord[]> {
  const devDir = join(archiveRoot, 'dev');
  let entries;
  try {
    entries = await readdir(devDir, { withFileTypes: true });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
    if (code === 'ENOENT') return [];
    throw error;
  }

  const records: ArchivedTraceRecord[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    const filePath = join(devDir, entry.name);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>;
    } catch {
      continue;
    }
    const nodes = Array.isArray(parsed.nodes) ? (parsed.nodes as ArchivedTraceNode[]) : [];
    const rootNode = nodes[0];
    const taskId = typeof parsed.rootTaskId === 'string'
      ? parsed.rootTaskId
      : (typeof rootNode?.taskId === 'string' ? rootNode.taskId : entry.name.replace(/\.json$/, ''));
    const workflow = typeof rootNode?.workflow === 'string'
      ? rootNode.workflow
      : (typeof parsed.workflow === 'string' ? parsed.workflow : 'unknown');
    const status = typeof rootNode?.status === 'string'
      ? rootNode.status
      : (typeof parsed.status === 'string' ? parsed.status : 'unknown');
    const title = typeof rootNode?.title === 'string' ? rootNode.title : '';
    const recordedAt = typeof rootNode?.updatedAt === 'string'
      ? rootNode.updatedAt
      : (typeof parsed.at === 'string' ? parsed.at : '');
    const totalDurationMs = typeof rootNode?.execution?.totalDurationMs === 'number'
      ? rootNode.execution.totalDurationMs
      : (typeof parsed.durationMs === 'number' ? parsed.durationMs : 0);
    const retryCount = typeof rootNode?.execution?.retryCount === 'number'
      ? rootNode.execution.retryCount
      : (typeof parsed.retryCount === 'number' ? parsed.retryCount : 0);
    const deferCount = typeof rootNode?.execution?.deferCount === 'number'
      ? rootNode.execution.deferCount
      : (typeof parsed.deferCount === 'number' ? parsed.deferCount : 0);

    const failedSteps: Array<{ key: string; error: string }> = [];
    const backupFailures: Array<{ provider: string; model: string; error: string }> = [];
    let backupSwitchCount = 0;

    const allSteps: ArchivedTraceStep[] = [];
    for (const node of nodes) {
      for (const step of node.steps ?? []) allSteps.push(step);
    }
    if (allSteps.length === 0 && Array.isArray(parsed.steps)) {
      for (const step of parsed.steps as ArchivedTraceStep[]) allSteps.push(step);
    }

    for (const step of allSteps) {
      if (step.status === 'failed' && typeof step.error === 'string' && step.error.trim()) {
        failedSteps.push({ key: step.key ?? step.stepKey ?? 'unknown', error: step.error.trim() });
      }
      const route = step.output?.executionRoute;
      if (route && typeof route.backupIndex === 'number' && route.backupIndex > 0) {
        backupSwitchCount += 1;
      }
      for (const item of route?.backupHistory ?? []) {
        backupFailures.push({
          provider: item.provider ?? 'unknown',
          model: item.model ?? 'unknown',
          error: item.error ?? 'unknown',
        });
      }
    }

    const aapObj = parsed.aap && typeof parsed.aap === 'object' && !Array.isArray(parsed.aap)
      ? (parsed.aap as Record<string, unknown>)
      : null;
    const aapVersion = normalizeAapVersion(parsed.aapVersion ?? aapObj?.release ?? aapObj?.cliVersion);
    const platform = typeof parsed.platform === 'string'
      ? parsed.platform
      : (typeof aapObj?.platform === 'string' ? aapObj.platform : undefined);

    records.push({
      file: filePath,
      runId: entry.name.replace(/\.json$/, ''),
      taskId,
      title,
      workflow,
      status,
      aapVersion,
      ...(platform ? { platform } : {}),
      recordedAt,
      totalDurationMs,
      retryCount,
      deferCount,
      backupSwitchCount,
      failedSteps,
      backupFailures,
    });
  }

  return records.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
}

export interface TraceVersionSummary {
  readonly aapVersion: string;
  readonly total: number;
  readonly delivered: number;
  readonly failed: number;
  readonly successRate: number;
  readonly avgDurationMs: number;
  readonly p95DurationMs: number;
  readonly totalRetries: number;
}

export interface TraceAnalysisReport {
  readonly archiveRoot: string;
  readonly windowDays: number | null;
  readonly totalTraces: number;
  readonly delivered: number;
  readonly failed: number;
  readonly review: number;
  readonly rejected: number;
  readonly successRate: number;
  readonly byVersion: readonly TraceVersionSummary[];
  readonly byWorkflow: readonly {
    readonly workflow: string;
    readonly total: number;
    readonly delivered: number;
    readonly failed: number;
    readonly successRate: number;
    readonly avgDurationMs: number;
    readonly p95DurationMs: number;
    readonly totalRetries: number;
    readonly backupSwitches: number;
  }[];
  readonly failureClusters: readonly {
    readonly category: string;
    readonly stepKey: string;
    readonly count: number;
    readonly sampleTaskIds: readonly string[];
    readonly sampleError: string;
  }[];
  readonly providerBackupFailures: readonly {
    readonly provider: string;
    readonly model: string;
    readonly count: number;
    readonly sampleError: string;
  }[];
  readonly recommendations: readonly string[];
  readonly suggestedCommands: readonly string[];
}

export function analyzeArchivedTraces(
  records: readonly ArchivedTraceRecord[],
  archiveRoot: string,
  windowDays: number | null,
): TraceAnalysisReport {
  const delivered = records.filter(r => r.status === 'delivered').length;
  const failed = records.filter(r => r.status === 'failed').length;
  const review = records.filter(r => r.status === 'review').length;
  const rejected = records.filter(r => r.status === 'rejected').length;
  const completedTotal = delivered + failed + rejected;
  const successRate = completedTotal > 0 ? Math.round((delivered / completedTotal) * 1000) / 10 : 100;

  const verMap = new Map<string, ArchivedTraceRecord[]>();
  for (const r of records) {
    const ver = r.aapVersion || 'legacy/unknown';
    const list = verMap.get(ver) ?? [];
    list.push(r);
    verMap.set(ver, list);
  }
  const byVersion: TraceVersionSummary[] = [...verMap.entries()].map(([aapVersion, items]) => {
    const d = items.filter(i => i.status === 'delivered').length;
    const f = items.filter(i => i.status === 'failed').length;
    const rj = items.filter(i => i.status === 'rejected').length;
    const denom = d + f + rj;
    const durations = items.map(i => i.totalDurationMs).filter(v => v > 0).sort((a, b) => a - b);
    const avgDurationMs = durations.length > 0
      ? Math.round(durations.reduce((s, v) => s + v, 0) / durations.length)
      : 0;
    return {
      aapVersion,
      total: items.length,
      delivered: d,
      failed: f,
      successRate: denom > 0 ? Math.round((d / denom) * 1000) / 10 : 100,
      avgDurationMs,
      p95DurationMs: percentile(durations, 95),
      totalRetries: items.reduce((s, i) => s + i.retryCount, 0),
    };
  }).sort((a, b) => {
    if (a.aapVersion === 'legacy/unknown') return 1;
    if (b.aapVersion === 'legacy/unknown') return -1;
    return b.aapVersion.localeCompare(a.aapVersion, undefined, { numeric: true });
  });

  const wfMap = new Map<string, ArchivedTraceRecord[]>();
  for (const r of records) {
    const list = wfMap.get(r.workflow) ?? [];
    list.push(r);
    wfMap.set(r.workflow, list);
  }

  const byWorkflow = [...wfMap.entries()].map(([workflow, items]) => {
    const d = items.filter(i => i.status === 'delivered').length;
    const f = items.filter(i => i.status === 'failed').length;
    const rj = items.filter(i => i.status === 'rejected').length;
    const denom = d + f + rj;
    const durations = items.map(i => i.totalDurationMs).filter(v => v > 0).sort((a, b) => a - b);
    const avgDurationMs = durations.length > 0
      ? Math.round(durations.reduce((s, v) => s + v, 0) / durations.length)
      : 0;
    return {
      workflow,
      total: items.length,
      delivered: d,
      failed: f,
      successRate: denom > 0 ? Math.round((d / denom) * 1000) / 10 : 100,
      avgDurationMs,
      p95DurationMs: percentile(durations, 95),
      totalRetries: items.reduce((s, i) => s + i.retryCount, 0),
      backupSwitches: items.reduce((s, i) => s + i.backupSwitchCount, 0),
    };
  }).sort((a, b) => b.total - a.total);

  const clusterMap = new Map<string, { category: string; stepKey: string; count: number; sampleTaskIds: string[]; sampleError: string }>();
  for (const r of records) {
    for (const fs of r.failedSteps) {
      const category = classifyFailureReason(fs.error);
      const key = `${category}::${fs.key}`;
      const existing = clusterMap.get(key) ?? {
        category,
        stepKey: fs.key,
        count: 0,
        sampleTaskIds: [],
        sampleError: fs.error.slice(0, 200),
      };
      existing.count += 1;
      if (existing.sampleTaskIds.length < 5 && !existing.sampleTaskIds.includes(r.taskId)) {
        existing.sampleTaskIds.push(r.taskId);
      }
      clusterMap.set(key, existing);
    }
  }
  const failureClusters = [...clusterMap.values()].sort((a, b) => b.count - a.count);

  const backupMap = new Map<string, { provider: string; model: string; count: number; sampleError: string }>();
  for (const r of records) {
    for (const bf of r.backupFailures) {
      const key = `${bf.provider}::${bf.model}`;
      const existing = backupMap.get(key) ?? {
        provider: bf.provider,
        model: bf.model,
        count: 0,
        sampleError: bf.error.slice(0, 200),
      };
      existing.count += 1;
      backupMap.set(key, existing);
    }
  }
  const providerBackupFailures = [...backupMap.values()].sort((a, b) => b.count - a.count);

  const recommendations: string[] = [];
  if (records.length === 0) {
    recommendations.push('当前归档目录尚无 Trace 记录；执行任务完成后会自动落盘到 ~/.local/share/aap/traces/dev/。');
  }
  for (const cluster of failureClusters.slice(0, 3)) {
    if (cluster.category === 'quota_or_rate_limit') {
      recommendations.push(`步骤 ${cluster.stepKey} 出现 ${cluster.count} 次限流/额度不足，建议检查主/备 Provider 顺序或降低该阶段并发/思考强度。`);
    } else if (cluster.category === 'timeout' && cluster.stepKey.startsWith('browser_')) {
      recommendations.push(`工具 ${cluster.stepKey} 出现 ${cluster.count} 次超时，先用 browser_trace 和完整 traceId 检查卡在哪个浏览器步骤。`);
    } else if (cluster.category === 'timeout') {
      recommendations.push(`步骤 ${cluster.stepKey} 出现 ${cluster.count} 次超时，建议拆分任务粒度或调低 stageEffort（如 high -> low）。`);
    } else if (cluster.category === 'receipt_or_acceptance') {
      recommendations.push(`步骤 ${cluster.stepKey} 出现 ${cluster.count} 次回执/验收校验失败，建议在对应阶段 rolePrompt 中补充回执字段约束与验收示例。`);
    } else if (cluster.category === 'git_or_scope_guard') {
      recommendations.push(`步骤 ${cluster.stepKey} 出现 ${cluster.count} 次路径/Git 边界拦截，建议派单前核对 allowedPaths 与 baseCommit。`);
    } else {
      recommendations.push(`步骤 ${cluster.stepKey} 出现 ${cluster.count} 次失败（${cluster.category}），建议抽查样本任务 ${cluster.sampleTaskIds[0] ?? '-'} 定位根因。`);
    }
  }
  for (const bf of providerBackupFailures) {
    if (bf.count >= 2) {
      recommendations.push(`Provider ${bf.provider}/${bf.model} 已触发 ${bf.count} 次 backup 降级，建议在本机 ~/.local/share/aap/workflows/ 调整其主备优先级。`);
    }
  }
  for (const wf of byWorkflow) {
    if (wf.p95DurationMs >= 300_000) {
      recommendations.push(`工作流 ${wf.workflow} P95 耗时达 ${Math.round(wf.p95DurationMs / 1000)}s，建议对可并发检查项使用 DeepSeek 4.1 Flash（90 并发）或降低非关键阶段思考强度。`);
    }
  }
  if (records.length > 0 && recommendations.length === 0) {
    recommendations.push('近期全部归档任务运行健康，无显著失败聚集或降级热点。');
  }

  const suggestedCommands: string[] = [];
  const sample = failureClusters[0]?.sampleTaskIds[0];
  if (sample) {
    const record = records.find(r => r.taskId === sample);
    if (record?.workflow.startsWith('mcp:aap_browser_use:')) {
      suggestedCommands.push('aap trace list --source browser --status failed --json');
    } else {
      suggestedCommands.push(`aap task trace ${shortId(sample, 12)} --steps --json`);
    }
  }
  if (records.some(r => !r.workflow.startsWith('mcp:aap_browser_use:') && r.failedSteps.length)
      || providerBackupFailures.some(b => b.count >= 2)) {
    suggestedCommands.push('aap run --workflow agent.trace-optimize.v1 "基于近期 Trace 失败热点优化工作流与提示词" --dry-run --json');
  }

  return {
    archiveRoot,
    windowDays,
    totalTraces: records.length,
    delivered,
    failed,
    review,
    rejected,
    successRate,
    byVersion,
    byWorkflow,
    failureClusters,
    providerBackupFailures,
    recommendations,
    suggestedCommands,
  };
}

const TRACE_SOURCES = ['workflow', 'browser', 'desktop', 'all'] as const;
type TraceSource = (typeof TRACE_SOURCES)[number];

async function readMcpIndexTraces(
  indexPath: string,
  workflowLabel: 'mcp:aap_browser_use' | 'mcp:aap_computer_use',
): Promise<ArchivedTraceRecord[]> {
  let raw: string;
  try {
    raw = await readFile(indexPath, 'utf8');
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
    if (code === 'ENOENT') return [];
    throw error;
  }
  const records: ArchivedTraceRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let item: Record<string, unknown> | null;
    try {
      item = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = typeof item.traceId === 'string' ? item.traceId : '';
    if (!id) continue;
    const stopReason = typeof item.stopReason === 'string' && item.stopReason.trim()
      ? item.stopReason.trim()
      : (item.blocked === 'sensitive'
        ? 'sensitive_blocked'
        : (typeof item.blocked === 'string' && item.blocked !== 'none' ? `blocked:${item.blocked}` : undefined));
    const isSafetyGuardBlocked = stopReason === 'sensitive_blocked'
      || item.blocked === 'sensitive'
      || item.errorCode === 'SENSITIVE_WINDOW_BLOCKED';
    const rawStatus = typeof item.status === 'string'
      ? item.status
      : (isSafetyGuardBlocked
        ? 'blocked'
        : (item.ok === true && item.completed !== false ? 'completed' : 'failed'));
    const normalizedStatus = rawStatus === 'completed' || rawStatus === 'ok' || rawStatus === 'delivered'
      ? 'delivered'
      : (rawStatus === 'blocked' ? 'rejected' : 'failed');
    const tool = typeof item.tool === 'string' ? item.tool : 'task';
    const summary = typeof item.goal === 'string'
      ? item.goal
      : (typeof item.summary === 'string' ? item.summary : tool);
    const errSummary = typeof item.errorSummary === 'string' && item.errorSummary.trim()
      ? item.errorSummary.trim()
      : (typeof item.error === 'string' && item.error.trim() ? item.error.trim() : '');
    const errText = typeof item.errorCode === 'string'
      ? `${item.errorCode}${errSummary ? `: ${errSummary}` : ''}`
      : (errSummary || (stopReason && normalizedStatus !== 'delivered' ? stopReason : ''));
    const aapVersion = normalizeAapVersion(item.aapVersion ?? item.version);
    const componentVersion = typeof item.componentVersion === 'string' && item.componentVersion.trim()
      ? item.componentVersion.trim()
      : undefined;
    const platform = typeof item.platform === 'string' && item.platform.trim()
      ? item.platform.trim()
      : undefined;
    // 兼容三类 MCP 索引时间戳与耗时字段：Browser Use 写 time/elapsedMs，Computer Use 写 ts/totalMs，通用/测试写 at/durationMs
    const recordedAt = typeof item.at === 'string'
      ? item.at
      : (typeof item.time === 'string'
        ? item.time
        : (typeof item.ts === 'string'
          ? item.ts
          : (typeof item.updatedAt === 'string' ? item.updatedAt : (typeof item.createdAt === 'string' ? item.createdAt : ''))));
    const elapsedMs = typeof item.elapsedMs === 'number'
      ? item.elapsedMs
      : (typeof item.totalMs === 'number'
        ? item.totalMs
        : (typeof item.durationMs === 'number' ? item.durationMs : 0));
    records.push({
      file: indexPath,
      runId: id,
      taskId: id,
      title: String(summary).slice(0, 120),
      workflow: `${workflowLabel}:${tool}`,
      status: normalizedStatus,
      aapVersion,
      ...(componentVersion ? { componentVersion } : {}),
      ...(platform ? { platform } : {}),
      ...(stopReason ? { stopReason } : {}),
      recordedAt,
      totalDurationMs: elapsedMs,
      retryCount: 0,
      deferCount: 0,
      backupSwitchCount: 0,
      failedSteps: normalizedStatus !== 'delivered' && errText
        ? [{ key: tool, error: errText }]
        : [],
      backupFailures: [],
    });
  }
  return records;
}

export async function readMcpArchivedTraces(
  source: Exclude<TraceSource, 'workflow'>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ArchivedTraceRecord[]> {
  const results: ArchivedTraceRecord[] = [];
  if (source === 'browser' || source === 'all') {
    const cfg = env.AAP_BROWSER_TASK_CONFIG?.trim()
      ? resolve(env.AAP_BROWSER_TASK_CONFIG.trim())
      : join(homedir(), '.local', 'share', 'aap', 'mcp', 'browser_task', 'local.json');
    const browserIndex = join(dirname(cfg), 'browser-recovery', 'traces', 'index.jsonl');
    results.push(...await readMcpIndexTraces(browserIndex, 'mcp:aap_browser_use'));
  }
  if (source === 'desktop' || source === 'all') {
    const desktopIndex = join(homedir(), '.local', 'share', 'aap', 'mcp', 'computer_use', 'traces', 'index.jsonl');
    results.push(...await readMcpIndexTraces(desktopIndex, 'mcp:aap_computer_use'));
  }
  return results.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
}

export async function runTraceCommand(
  ctx: CliContext,
  action: string | undefined,
  _rest: readonly string[],
  args: ParsedArgs,
): Promise<void> {
  const sub = action ?? 'list';
  const dirOverride = flagString(args, 'dir');
  const source = flagEnum(args, 'source', TRACE_SOURCES) ?? (dirOverride ? 'workflow' : 'all');
  const archiveRoot = dirOverride ? resolve(dirOverride) : defaultTraceArchiveRoot(ctx.env);
  const workflowFilter = flagString(args, 'workflow');
  const statusFilter = flagString(args, 'status');
  const aapVersionFilterRaw = flagString(args, 'aap-version') ?? flagString(args, 'version');
  const aapVersionFilter = aapVersionFilterRaw ? normalizeAapVersion(aapVersionFilterRaw) : undefined;
  const byVersionFlag = flagBool(args, 'by-version', false);

  let records: ArchivedTraceRecord[] = [];
  if (source === 'workflow' || source === 'all') {
    records.push(...await readArchivedTraces(archiveRoot));
  }
  if (source !== 'workflow') {
    records.push(...await readMcpArchivedTraces(source, ctx.env));
  }
  records.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
  if (workflowFilter) records = records.filter(r => r.workflow === workflowFilter);
  if (statusFilter) records = records.filter(r => r.status === statusFilter);
  if (aapVersionFilter) records = records.filter(r => r.aapVersion === aapVersionFilter);

  if (sub === 'list') {
    const limit = flagNonNegativeInt(args, 'limit', { max: 500 }) ?? 20;
    const sliced = limit > 0 ? records.slice(0, limit) : records;
    const table = renderTable(
      ['任务 ID', 'AAP版本', '工作流', '状态', '耗时(s)', '重试', '降级', '时间'],
      sliced.map(r => [
        shortId(r.taskId, 12),
        r.aapVersion,
        r.workflow,
        r.status,
        r.totalDurationMs > 0 ? (r.totalDurationMs / 1000).toFixed(1) : '-',
        String(r.retryCount),
        String(r.backupSwitchCount),
        r.recordedAt ? r.recordedAt.slice(0, 19) : '-',
      ]),
    );
    emitResult(
      ctx,
      { archiveRoot, total: records.length, traces: sliced },
      `Trace 归档目录：${archiveRoot}（共 ${records.length} 条，展示 ${sliced.length} 条）\n${table}`,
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
    const report = analyzeArchivedTraces(records, archiveRoot, days ?? null);
    const lines = [
      `Trace 分析报告（目录：${report.archiveRoot}${report.windowDays ? `，近 ${report.windowDays} 天` : ''}${aapVersionFilter ? `，版本 ${aapVersionFilter}` : ''}）`,
      `总计：${report.totalTraces} | 已交付 ${report.delivered} · 失败 ${report.failed} · 待验收 ${report.review} · 退回/拦截 ${report.rejected} | 成功率 ${report.successRate}%`,
    ];
    if (report.byVersion.length > 0 && (byVersionFlag || report.byVersion.some(v => v.aapVersion !== 'legacy/unknown'))) {
      lines.push('\n按 AAP 版本汇总：');
      lines.push(renderTable(
        ['AAP 版本', '总数', '交付', '失败', '成功率', '均耗(s)', 'P95(s)', '重试'],
        report.byVersion.map(v => [
          v.aapVersion,
          String(v.total),
          String(v.delivered),
          String(v.failed),
          `${v.successRate}%`,
          (v.avgDurationMs / 1000).toFixed(1),
          (v.p95DurationMs / 1000).toFixed(1),
          String(v.totalRetries),
        ]),
      ));
    }
    if (report.byWorkflow.length > 0) {
      lines.push('\n按工作流汇总：');
      lines.push(renderTable(
        ['工作流', '总数', '交付', '失败', '成功率', '均耗(s)', 'P95(s)', '重试', '降级'],
        report.byWorkflow.map(w => [
          w.workflow,
          String(w.total),
          String(w.delivered),
          String(w.failed),
          `${w.successRate}%`,
          (w.avgDurationMs / 1000).toFixed(1),
          (w.p95DurationMs / 1000).toFixed(1),
          String(w.totalRetries),
          String(w.backupSwitches),
        ]),
      ));
    }
    if (report.failureClusters.length > 0) {
      lines.push('\n失败根因聚类：');
      for (const c of report.failureClusters) {
        lines.push(`- [${c.category}] 步骤 ${c.stepKey} × ${c.count}（样本：${c.sampleTaskIds.map(id => shortId(id, 8)).join(', ')}）— ${c.sampleError}`);
      }
    }
    lines.push('\n流程优化建议：');
    for (const rec of report.recommendations) {
      lines.push(`- ${rec}`);
    }
    emitResult(ctx, report, lines.join('\n'));
    return;
  }

  throw new CliUsageError(`未知 trace 子命令：${sub}。支持：list、analyze`);
}
