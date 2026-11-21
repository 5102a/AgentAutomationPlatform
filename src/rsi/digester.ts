import {
  createRsiArchive,
  sanitizeArchiveText,
  type DevArchiveEntry,
  type RsiArchiveOptions,
} from './archive.ts';

/**
 * 只读 Dev 分舱的根因归纳器（Digester）。
 *
 * 物理与接口双层隔离：本模块仅导入 `createRsiArchive` 并只调用
 * `readDevArchive(limit)`，完全不接触文件系统或其他归档分区，确保绝不读取
 * `_restricted/heldout` 与 `_restricted/ood` 任何明细。
 */

export type DigestPriority = 'P0' | 'P1' | 'P2' | 'P3';

export interface DigestFailureCluster {
  category: string;
  count: number;
  sampleMessage: string;
}

export interface DigestReport {
  generatedAt: string;
  analyzedRuns: number;
  failureClusters: Array<{ category: string; count: number; sampleMessage: string }>;
  wastedStepsSummary: string;
  recommendedPriority: DigestPriority;
}

export interface DigestOptions {
  readonly limit?: number;
  readonly secrets?: readonly string[];
  readonly maxChars?: number;
}

export const DEFAULT_DIGEST_MAX_CHARS = 4000;
const MIN_DIGEST_MAX_CHARS = 256;
const MAX_CLUSTER_COUNT = 8;
const MAX_SAMPLE_CHARS = 180;
const MAX_TRAVERSE_DEPTH = 6;

const WRITE_TOOL_NAMES = new Set([
  'edit',
  'edit_file',
  'write',
  'write_file',
  'apply_patch',
  'replace',
  'replace_file_content',
  'multi_replace_file_content',
  'patch',
  'str_replace',
]);

interface ToolTimingAggregate {
  calls: number;
  totalMs: number;
  maxMs: number;
}

interface FailureRecord {
  readonly category: string;
  readonly message: string;
}

interface RunStats {
  failures: FailureRecord[];
  timeoutCount: number;
  repeatEditCount: number;
  failedToolCalls: number;
  wastedSteps: number;
  toolTimings: Map<string, ToolTimingAggregate>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim() !== '') return val.trim();
  }
  return undefined;
}

function readNumber(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = nonNegativeNumber(record[key]);
    if (val !== undefined) return val;
  }
  return undefined;
}

function compactMessage(
  raw: string,
  secrets: readonly string[] | undefined,
  maxChars: number = MAX_SAMPLE_CHARS,
): string {
  const sanitized = sanitizeArchiveText(raw, secrets).replace(/\s+/g, ' ').trim();
  if (sanitized.length <= maxChars) return sanitized;
  if (maxChars <= 3) return sanitized.slice(0, Math.max(0, maxChars));
  return `${sanitized.slice(0, maxChars - 3)}...`;
}

function classifyFailure(message: string, hint?: string): string {
  const combined = `${hint ?? ''} ${message}`.toLowerCase();
  if (/(?:timed?\s*out|etimedout|deadline|超时)/.test(combined)) {
    return 'timeout';
  }
  if (/(?:repeat(?:ed)?[\s_-]*edit|duplicate[\s_-]*edit|edit[\s_-]*loop|重复编辑)/.test(combined)) {
    return 'repeat_edit';
  }
  if (/(?:context[\s_-]*length|max[\s_-]*tokens|token[\s_-]*limit|budget[\s_-]*exceeded|rate[\s_-]*limit|max[\s_-]*steps|\b429\b|预算|上下文超限)/.test(combined)) {
    return 'context_or_budget_overflow';
  }
  if (/(?:assertionerror|typecheck|syntaxerror|lint|test[\s_-]*fail|\bts\d{4}\b|compile|测试失败|类型错误)/.test(combined)) {
    return 'test_or_lint_failure';
  }
  if (/(?:enoent|eacces|eperm|spawn|command[\s_-]*failed|tool[\s_-]*error|exit[\s_-]*code|非零退出|工具失败)/.test(combined)) {
    return 'tool_error';
  }
  return 'other_failure';
}

function recordToolTiming(
  timings: Map<string, ToolTimingAggregate>,
  toolName: string,
  durationMs: number,
): void {
  const existing = timings.get(toolName);
  if (existing) {
    existing.calls += 1;
    existing.totalMs += durationMs;
    if (durationMs > existing.maxMs) existing.maxMs = durationMs;
  } else {
    timings.set(toolName, { calls: 1, totalMs: durationMs, maxMs: durationMs });
  }
}

function extractTargetFile(record: Record<string, unknown>): string | undefined {
  const direct = readString(record, ['file', 'filePath', 'path', 'targetPath', 'targetFile']);
  if (direct !== undefined) return direct;
  const args = record.args ?? record.input ?? record.params;
  if (isPlainObject(args)) {
    return readString(args, ['file', 'filePath', 'path', 'targetPath', 'targetFile']);
  }
  return undefined;
}

function inspectNode(
  node: unknown,
  stats: RunStats,
  editCounts: Map<string, number>,
  secrets: readonly string[] | undefined,
  depth: number,
): void {
  if (depth > MAX_TRAVERSE_DEPTH || node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const item of node) {
      inspectNode(item, stats, editCounts, secrets, depth + 1);
    }
    return;
  }
  if (!isPlainObject(node)) return;

  const toolName = readString(node, ['tool', 'toolName', 'name']);
  const durationMs = readNumber(node, ['durationMs', 'wallMs', 'elapsedMs', 'latencyMs']);
  if (toolName !== undefined && durationMs !== undefined) {
    recordToolTiming(stats.toolTimings, compactMessage(toolName, secrets, 48), durationMs);
  }

  if (toolName !== undefined && WRITE_TOOL_NAMES.has(toolName.toLowerCase())) {
    const target = extractTargetFile(node);
    if (target !== undefined) {
      const key = compactMessage(target, secrets, 120);
      editCounts.set(key, (editCounts.get(key) ?? 0) + 1);
    }
  }

  const explicitRepeat = readNumber(node, ['repeatEditCount', 'repeatedEdits']);
  if (explicitRepeat !== undefined && explicitRepeat > 0) {
    stats.repeatEditCount += Math.floor(explicitRepeat);
    stats.wastedSteps += Math.floor(explicitRepeat);
  }

  const explicitWasted = readNumber(node, ['wastedSteps']);
  if (explicitWasted !== undefined && explicitWasted > 0) {
    stats.wastedSteps += Math.floor(explicitWasted);
  }

  const statusText = readString(node, ['status', 'outcome', 'verdict', 'state'])?.toLowerCase();
  const explicitTimeout = node.timedOut === true || statusText === 'timeout' || statusText === 'timed_out';
  const errorText = readString(node, ['error', 'errorMessage', 'failureReason', 'stderr']);
  const exitCode = typeof node.exitCode === 'number' && Number.isFinite(node.exitCode)
    ? node.exitCode
    : undefined;
  const isFailure =
    explicitTimeout ||
    node.passed === false ||
    node.ok === false ||
    statusText === 'failed' ||
    statusText === 'error' ||
    (exitCode !== undefined && exitCode !== 0) ||
    errorText !== undefined;

  if (isFailure) {
    const fallbackMessage = explicitTimeout
      ? 'execution timed out'
      : exitCode !== undefined && exitCode !== 0
        ? `exit code ${exitCode}`
        : statusText ?? 'unspecified failure';
    const rawMessage = errorText ?? readString(node, ['message', 'reason', 'summary']) ?? fallbackMessage;
    const category = explicitTimeout
      ? 'timeout'
      : classifyFailure(rawMessage, toolName !== undefined ? `tool_error ${toolName}` : statusText);
    stats.failures.push({
      category,
      message: compactMessage(rawMessage, secrets),
    });
    if (category === 'timeout') stats.timeoutCount += 1;
    if (toolName !== undefined) {
      stats.failedToolCalls += 1;
      stats.wastedSteps += 1;
    }
  }

  for (const key of ['events', 'steps', 'toolCalls', 'tools', 'tasks', 'attempts', 'failures']) {
    const child = node[key];
    if (child !== undefined) {
      inspectNode(child, stats, editCounts, secrets, depth + 1);
    }
  }
}

function analyzeEntries(
  entries: readonly DevArchiveEntry[],
  secrets: readonly string[] | undefined,
): RunStats {
  const stats: RunStats = {
    failures: [],
    timeoutCount: 0,
    repeatEditCount: 0,
    failedToolCalls: 0,
    wastedSteps: 0,
    toolTimings: new Map<string, ToolTimingAggregate>(),
  };

  for (const entry of entries) {
    const editCounts = new Map<string, number>();
    inspectNode(entry.data, stats, editCounts, secrets, 0);
    for (const [file, count] of editCounts) {
      if (count >= 3) {
        const extra = count - 2;
        stats.repeatEditCount += extra;
        stats.wastedSteps += extra;
        stats.failures.push({
          category: 'repeat_edit',
          message: compactMessage(`file ${file} edited ${count} times in run ${entry.runId}`, secrets),
        });
      }
    }
  }

  return stats;
}

function buildFailureClusters(failures: readonly FailureRecord[]): DigestFailureCluster[] {
  const grouped = new Map<string, { count: number; sampleMessage: string }>();
  for (const failure of failures) {
    const existing = grouped.get(failure.category);
    if (existing) {
      existing.count += 1;
    } else {
      grouped.set(failure.category, { count: 1, sampleMessage: failure.message });
    }
  }
  return [...grouped.entries()]
    .sort((left, right) => right[1].count - left[1].count || left[0].localeCompare(right[0]))
    .slice(0, MAX_CLUSTER_COUNT)
    .map(([category, info]) => ({
      category,
      count: info.count,
      sampleMessage: info.sampleMessage,
    }));
}

function buildWastedStepsSummary(
  analyzedRuns: number,
  stats: RunStats,
  secrets: readonly string[] | undefined,
): string {
  if (analyzedRuns === 0) {
    return '暂无 Dev 归档轨迹可供分析。';
  }
  const topSlowTools = [...stats.toolTimings.entries()]
    .map(([name, agg]) => ({
      name,
      calls: agg.calls,
      avgMs: Math.round(agg.totalMs / agg.calls),
      totalMs: Math.round(agg.totalMs),
    }))
    .sort((left, right) => right.totalMs - left.totalMs || right.avgMs - left.avgMs || left.name.localeCompare(right.name))
    .slice(0, 3);

  const slowPart = topSlowTools.length > 0
    ? topSlowTools.map(tool => `${tool.name}(calls=${tool.calls},avg=${tool.avgMs}ms,total=${tool.totalMs}ms)`).join(', ')
    : '无显著高耗时工具记录';

  const summary =
    `分析 ${analyzedRuns} 条 Dev 轨迹；超时 ${stats.timeoutCount} 次；重复编辑 ${stats.repeatEditCount} 次；` +
    `工具失败 ${stats.failedToolCalls} 次；估算浪费步数 ${stats.wastedSteps}；高耗时工具：${slowPart}。`;
  return sanitizeArchiveText(summary, secrets);
}

function choosePriority(
  analyzedRuns: number,
  clusters: readonly DigestFailureCluster[],
  stats: RunStats,
): DigestPriority {
  if (analyzedRuns === 0) return 'P3';
  const countOf = (category: string): number =>
    clusters.find(cluster => cluster.category === category)?.count ?? 0;

  const p0Signals = countOf('timeout') + countOf('tool_error');
  if (p0Signals > 0 || stats.timeoutCount > 0 || stats.failedToolCalls >= 2) {
    return 'P0';
  }
  const p1Signals = countOf('repeat_edit') + countOf('context_or_budget_overflow');
  if (p1Signals > 0 || stats.repeatEditCount > 0 || stats.wastedSteps >= 3) {
    return 'P1';
  }
  if (clusters.length > 0) {
    return 'P2';
  }
  return 'P3';
}

function enforceCharBudget(report: DigestReport, maxChars: number): DigestReport {
  let current: DigestReport = {
    generatedAt: report.generatedAt,
    analyzedRuns: report.analyzedRuns,
    failureClusters: report.failureClusters.map(item => ({ ...item })),
    wastedStepsSummary: report.wastedStepsSummary,
    recommendedPriority: report.recommendedPriority,
  };

  if (JSON.stringify(current).length <= maxChars) return current;

  // 第一阶段：压缩 sampleMessage 长度
  for (const sampleCap of [120, 80, 48, 24]) {
    current = {
      ...current,
      failureClusters: current.failureClusters.map(cluster => ({
        category: cluster.category,
        count: cluster.count,
        sampleMessage: cluster.sampleMessage.length > sampleCap
          ? `${cluster.sampleMessage.slice(0, Math.max(0, sampleCap - 3))}...`
          : cluster.sampleMessage,
      })),
    };
    if (JSON.stringify(current).length <= maxChars) return current;
  }

  // 第二阶段：削减低频聚类
  while (current.failureClusters.length > 1 && JSON.stringify(current).length > maxChars) {
    current = {
      ...current,
      failureClusters: current.failureClusters.slice(0, current.failureClusters.length - 1),
    };
  }
  if (JSON.stringify(current).length <= maxChars) return current;

  // 第三阶段：按剩余预算截断 wastedStepsSummary；极端预算下清空聚类以确保严格收敛。
  const overhead = JSON.stringify({ ...current, wastedStepsSummary: '' }).length;
  const available = Math.max(0, maxChars - overhead - 8);
  if (current.wastedStepsSummary.length > available) {
    current = {
      ...current,
      wastedStepsSummary: available >= 4
        ? `${current.wastedStepsSummary.slice(0, available - 3)}...`
        : current.wastedStepsSummary.slice(0, available),
    };
  }
  if (JSON.stringify(current).length > maxChars && current.failureClusters.length > 0) {
    current = { ...current, failureClusters: [] };
  }
  return current;
}

/**
 * 仅从 Dev 归档分舱读取脱敏 Trace 并归纳结构化根因报告。
 * 强制通过 `createRsiArchive(archiveRoot).readDevArchive(limit)` 读取，绝不接触盲测分区。
 */
export async function digestDevArchive(
  archiveRoot: string,
  options: DigestOptions = {},
): Promise<DigestReport> {
  const maxChars = options.maxChars ?? DEFAULT_DIGEST_MAX_CHARS;
  if (!Number.isSafeInteger(maxChars) || maxChars < MIN_DIGEST_MAX_CHARS) {
    throw new RangeError(`Digest 报告字符上限必须是 ≥ ${MIN_DIGEST_MAX_CHARS} 的整数。`);
  }

  const archiveOptions: RsiArchiveOptions = options.secrets !== undefined
    ? { secrets: options.secrets }
    : {};
  const archive = createRsiArchive(archiveRoot, archiveOptions);
  const entries = options.limit !== undefined
    ? await archive.readDevArchive(options.limit)
    : await archive.readDevArchive();

  const stats = analyzeEntries(entries, options.secrets);
  const failureClusters = buildFailureClusters(stats.failures);
  const wastedStepsSummary = buildWastedStepsSummary(entries.length, stats, options.secrets);
  const recommendedPriority = choosePriority(entries.length, failureClusters, stats);

  const report: DigestReport = {
    generatedAt: new Date().toISOString(),
    analyzedRuns: entries.length,
    failureClusters,
    wastedStepsSummary,
    recommendedPriority,
  };

  return enforceCharBudget(report, maxChars);
}
