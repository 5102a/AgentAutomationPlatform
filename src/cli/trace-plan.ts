import { validateDeliverPlan, type DeliverNodeSpec, type DeliverPlan } from './deliver-engine.ts';

/**
 * `aap trace analyze --emit-plan` 的纯函数层：把 Trace 分析结论翻译成可直接
 * `aap deliver --plan` 执行的 DAG 计划，接通「Trace 分析 → 自改进派单」飞轮。
 *
 * 输入只依赖分析报告的结构子集（`TracePlanSource`），因此本模块不导入命令层，
 * 也不会与 `commands/trace.ts` 形成循环依赖。所有计划在返回前都必须通过
 * `validateDeliverPlan`，保证产物始终是合法 DeliverPlan。
 */

export const TRACE_PLAN_DEFAULT_WORKFLOW = 'agent.code-quick-fix.v1';

/** 一次自改进计划的节点上限：高频问题再多也只开 3 个并行可修的节点。 */
export const TRACE_PLAN_MAX_NODES = 3;

/** 与 `trace analyze` 的建议阈值保持一致：P95 达到 5 分钟即视为慢节点。 */
export const SLOW_WORKFLOW_P95_MS = 300_000;

export interface TracePlanFailureCluster {
  readonly category: string;
  readonly stepKey: string;
  readonly count: number;
  readonly sampleTaskIds?: readonly string[];
  readonly sampleError?: string;
}

export interface TracePlanWorkflowSummary {
  readonly workflow: string;
  readonly total?: number;
  readonly delivered?: number;
  readonly failed?: number;
  readonly successRate?: number;
  readonly avgDurationMs?: number;
  readonly p95DurationMs?: number;
  readonly totalRetries?: number;
  readonly backupSwitches?: number;
}

export interface TracePlanBackupFailure {
  readonly provider: string;
  readonly model: string;
  readonly count: number;
  readonly sampleError?: string;
}

/** `TraceAnalysisReport` 的结构子集；字段全部可选，便于局部夹具与前后兼容。 */
export interface TracePlanSource {
  readonly totalTraces?: number;
  readonly delivered?: number;
  readonly failed?: number;
  readonly windowDays?: number | null;
  readonly failureClusters?: readonly TracePlanFailureCluster[];
  readonly providerBackupFailures?: readonly TracePlanBackupFailure[];
  readonly byWorkflow?: readonly TracePlanWorkflowSummary[];
  readonly recommendations?: readonly string[];
}

export interface TraceDeliverPlanOptions {
  /** 节点工作流，缺省 `agent.code-quick-fix.v1`。 */
  readonly workflow?: string;
  /** 节点上限（1..3），缺省 3。 */
  readonly maxNodes?: number;
  readonly repository?: string;
  readonly baseCommit?: string;
  /** 节点允许改动的路径白名单；缺省不写，由交付引擎沿用工作区默认值。 */
  readonly allowedPaths?: readonly string[];
  readonly title?: string;
}

function windowLabel(windowDays: number | null | undefined): string {
  return typeof windowDays === 'number' && windowDays > 0 ? `近 ${windowDays} 天` : '全部归档';
}

function uniqueStrings(values: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const text = value?.trim();
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

/** 按出现次数降序取高频失败根因（同次数保持分析报告的原有顺序）。 */
export function topFailureReasons(
  analysis: TracePlanSource,
  limit = TRACE_PLAN_MAX_NODES,
): TracePlanFailureCluster[] {
  return [...(analysis.failureClusters ?? [])]
    .filter(cluster => cluster.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}

/** P95 达到 5 分钟的工作流，按 P95 降序；`trace analyze` 报告里没有步骤级耗时。 */
export function slowSteps(
  analysis: TracePlanSource,
  limit = TRACE_PLAN_MAX_NODES,
): TracePlanWorkflowSummary[] {
  return [...(analysis.byWorkflow ?? [])]
    .filter(w => typeof w.p95DurationMs === 'number' && w.p95DurationMs >= SLOW_WORKFLOW_P95_MS)
    .sort((a, b) => (b.p95DurationMs ?? 0) - (a.p95DurationMs ?? 0))
    .slice(0, limit);
}

/** 触发过至少 2 次 backup 降级的 Provider/模型组合，按次数降序。 */
export function providerBackupFailures(
  analysis: TracePlanSource,
  limit = TRACE_PLAN_MAX_NODES,
): TracePlanBackupFailure[] {
  return [...(analysis.providerBackupFailures ?? [])]
    .filter(item => item.count >= 2)
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}

/** 每类失败根因对应的最小可行修复方向；没有专用方向时退化为「抽查样本定位根因」。 */
function categoryGuidance(category: string): string {
  switch (category) {
    case 'quota_or_rate_limit':
      return '收敛主/备 Provider 降级链与并发/思考强度配置以降低限流风险，不要改动服务端调度语义。';
    case 'timeout':
      return '拆分或降低该步骤耗时，必要时调低非关键阶段的思考强度。';
    case 'receipt_or_acceptance':
      return '补齐该阶段的回执字段约束与验收示例，使回执可逐项核对。';
    case 'git_or_scope_guard':
      return '核对该任务派单的 allowedPaths 与 baseCommit，修正会导致越界拦截的配置或文档。';
    case 'provider_or_model_error':
      return '修正工作流/Provider 目录中不可用的模型或实例引用，并补一条可复现的校验。';
    default:
      return '抽查样本任务定位根因，做最小可行修复并补回归。';
  }
}

function seconds(ms: number | undefined): string {
  return typeof ms === 'number' && ms > 0 ? `${(ms / 1000).toFixed(1)}s` : '-';
}

function matchingRecommendations(analysis: TracePlanSource, needle: string): string[] {
  return (analysis.recommendations ?? []).filter(rec => needle !== '' && rec.includes(needle));
}

/**
 * 依据 Trace 分析结论生成合法 DeliverPlan。
 *
 * 节点来源按优先级：高频失败根因 → 慢工作流 → backup 降级热点；最多 3 个，
 * id 依次为 `fix-1..fix-N`。没有任何异常/建议时生成一个基线巡检与性能基线巩固节点，
 * 因此返回值恒为可通过 `validateDeliverPlan` 的计划。
 */
export function buildDeliverPlanFromTraceAnalysis(
  analysis: TracePlanSource,
  options: TraceDeliverPlanOptions = {},
): DeliverPlan {
  const workflow = options.workflow?.trim() || TRACE_PLAN_DEFAULT_WORKFLOW;
  const maxNodes = options.maxNodes ?? TRACE_PLAN_MAX_NODES;
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1 || maxNodes > TRACE_PLAN_MAX_NODES) {
    throw new Error(`maxNodes 必须是 1..${TRACE_PLAN_MAX_NODES} 的整数，收到：${String(options.maxNodes)}`);
  }
  const allowedPaths = uniqueStrings([...(options.allowedPaths ?? [])]);
  const label = windowLabel(analysis.windowDays);
  const nodes: DeliverNodeSpec[] = [];

  const pushNode = (title: string, goal: string, acceptance: readonly string[]): void => {
    if (nodes.length >= maxNodes) return;
    nodes.push({
      id: `fix-${nodes.length + 1}`,
      title,
      goal,
      workflow,
      ...(allowedPaths.length > 0 ? { allowedPaths } : {}),
      acceptance: [...acceptance],
    });
  };

  for (const cluster of topFailureReasons(analysis, maxNodes)) {
    const samples = (cluster.sampleTaskIds ?? []).slice(0, 3).map(id => id.slice(0, 8));
    const advice = matchingRecommendations(analysis, cluster.stepKey).slice(0, 1);
    pushNode(
      `高频失败根因：${cluster.category} / ${cluster.stepKey}`,
      [
        `针对 Trace 高频失败根因 ${cluster.category}（${label}内 ${cluster.count} 次，步骤 ${cluster.stepKey}`,
        `${samples.length > 0 ? `样本任务 ${samples.join('、')}` : '无样本任务'}`,
        `${cluster.sampleError ? `，最近错误：${cluster.sampleError}` : ''}）做最小可行修复：${categoryGuidance(cluster.category)}`,
        advice.length > 0 ? `对应分析建议：${advice[0]}` : '',
        '修复后复跑相关验收命令，并在回执中给出证据。',
      ].filter(Boolean).join(''),
      [
        `修复后 ${cluster.stepKey} 的 ${cluster.category} 失败聚类不再复现，回执附复跑命令与退出码。`,
        '改动文件全部落在 allowedPaths 内，并附 git diff --name-only 结果。',
      ],
    );
  }

  for (const slow of slowSteps(analysis, maxNodes)) {
    const advice = matchingRecommendations(analysis, slow.workflow).slice(0, 1);
    pushNode(
      `慢节点优化：${slow.workflow}`,
      [
        `优化工作流 ${slow.workflow} 的 P95 耗时（${label}内 ${slow.total ?? 0} 条，均耗 ${seconds(slow.avgDurationMs)}，P95 ${seconds(slow.p95DurationMs)}）：`,
        '定位耗时最长的阶段，优先通过降低非关键阶段思考强度、并发化独立检查或缩小任务粒度缩短 P95，不得削减必做验收判据。',
        advice.length > 0 ? `对应分析建议：${advice[0]}` : '',
      ].filter(Boolean).join(''),
      [
        '回执给出优化点与可复现的耗时测量方法（命令与样本），说明优化前后的可比口径。',
        '不改动验收判据与对外契约，改动文件全部落在 allowedPaths 内。',
      ],
    );
  }

  for (const backup of providerBackupFailures(analysis, maxNodes)) {
    pushNode(
      `降级热点：${backup.provider}/${backup.model}`,
      [
        `排查 Provider ${backup.provider}/${backup.model} 在${label}内的 ${backup.count} 次 backup 降级失败`,
        `${backup.sampleError ? `（最近错误：${backup.sampleError}）` : ''}：`,
        '在仓库内补齐 Provider/实例引用的可复现校验（如 aap doctor t3-providers 的回归用例、工作流配置示例或文档），',
        '帮助换绑前提前发现缺失实例；不要改动仓库之外的用户本机设置。',
      ].join(''),
      [
        '回执给出降级链排查结论与可复现的校验命令及退出码。',
        '只修改仓库内文件，并以 git diff --name-only 证明未触碰 allowedPaths 之外的内容。',
      ],
    );
  }

  if (nodes.length === 0) {
    pushNode(
      '基线巡检与性能基线巩固',
      [
        `当前${label} Trace 未发现显著失败聚集、慢工作流或降级热点（共 ${analysis.totalTraces ?? 0} 条，失败 ${analysis.failed ?? 0} 条）。`,
        '在允许路径内巩固基线：复核 Trace 归档与交付链路的回归断言、补齐一条可复现的巡检/耗时基线记录，',
        '确保后续自改进有可比对的起点，不引入任何行为变更。',
      ].join(''),
      [
        '回执给出基线巡检命令、实际结果与确认无回归的证据。',
        '改动文件全部落在 allowedPaths 内，且不改变既有对外行为。',
      ],
    );
  }

  const recommendations = uniqueStrings([...(analysis.recommendations ?? [])].slice(0, 5));
  const goalLines = [
    `基于${label}的 ${analysis.totalTraces ?? 0} 条 Trace（失败 ${analysis.failed ?? 0} 条）自动生成的自改进交付计划，共 ${nodes.length} 个节点。`,
    recommendations.length > 0 ? `[Trace 优化建议]\n${recommendations.map(rec => `- ${rec}`).join('\n')}` : '',
  ].filter(Boolean);

  const rawPlan = {
    title: options.title?.trim()
      || (nodes.length === 1 && nodes[0]!.title === '基线巡检与性能基线巩固'
        ? `Trace 基线巡检与性能基线巩固：${label}`
        : `Trace 自改进：${label} ${nodes.length} 项`),
    goal: goalLines.join('\n'),
    ...(options.repository?.trim() ? { repository: options.repository.trim() } : {}),
    ...(options.baseCommit?.trim() ? { baseCommit: options.baseCommit.trim() } : {}),
    nodes,
  };

  return validateDeliverPlan(rawPlan).plan;
}
