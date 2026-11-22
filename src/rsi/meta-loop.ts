import type {
  BlindAggregateSummary,
  BlindAuditPaths,
  BlindPartition,
  RsiArchive,
} from './archive.ts';
import type { SuiteRunResult } from './bench-runner.ts';
import type {
  BaselineCacheEntry,
  BenchSuite,
  CandidatePriorityTier,
  CandidateScopeLayer,
  CandidateStatus,
  EpochBudgetRecord,
  ExperimentRecord,
} from './experiments.ts';
import {
  canAutoApproveWithCritic,
  isMutableHarnessPath,
  isTcbProtected,
  shouldTriggerStopBreaker,
  type RoleModelPolicy,
} from './policy.ts';
import {
  aggregateByTask,
  computeManifestCalibration,
  computeThreeDimCost,
  evaluateDevGate,
  evaluateStatisticalGate,
  extractUnbiasedBaseline,
  observedChangesOf,
  pairedClusterBootstrap,
  type BootstrapOptions,
  type BootstrapResult,
  type ChangeManifest,
  type DevGateResult,
  type ManifestCalibration,
  type StatisticalGateResult,
  type TaskObservation,
  type ThreeDimCost,
} from './stats-gate.ts';

/**
 * RSI v8-B：Track B（Meta-Level Harness RSI）完整 Tier 0/1/2 序贯漏斗编排器。
 *
 * 所有外部 IO（PgRsiExperiments 子集、盲测套件执行、确定性门禁、盲审 Critic / Anti-Hack、
 * 分舱 Archive）均通过清晰接口注入，保持纯 TypeScript、零第三方运行时依赖，可在独立
 * worktree 中完整编译与验证，合并后直接注入真实实现（含 v8-A 的 runAntiHackGate）。
 */

const EPS = 1e-9;
const DEFAULT_WALL_TOLERANCE = 0.1;
const DEFAULT_EARLY_STOP_COST_REDUCTION_RATIO = 0.15;
const DEFAULT_HARD_COST_RATIO = 1.5;
const TIER2_SUITES: readonly ('holdout' | 'anchor' | 'ood')[] = ['holdout', 'anchor', 'ood'];
const RUN_ID_UNSAFE = /[^A-Za-z0-9._-]+/g;

// ---------------------------------------------------------------------------
// 导出类型契约
// ---------------------------------------------------------------------------

/** 预注册变更清单（含目标根因）；绝不传给盲审 Critic。 */
export interface MetaProposalManifest extends ChangeManifest {
  readonly targetRootCause: string;
}

export interface MetaProposal {
  readonly candidateId: string;
  readonly branchIndex: 1 | 2;
  readonly scopeLayer: CandidateScopeLayer;
  readonly priorityTier: CandidatePriorityTier;
  readonly changedFiles: readonly string[];
  readonly diffText: string;
  readonly harnessRoot: string;
  readonly candidateSha?: string;
  readonly manifest: MetaProposalManifest;
}

/** 传给盲审 Critic / Anti-Hack 的只读视图：物理剥离预注册 manifest。 */
export type MetaBlindProposal = Omit<MetaProposal, 'manifest'>;

export interface MetaAntiHackResult {
  readonly passed: boolean;
  readonly requiresHumanSignoff: boolean;
  readonly reason?: string;
  readonly details?: Record<string, unknown>;
}

export interface MetaTier0Result {
  readonly passed: boolean;
  readonly checks: Readonly<Record<string, boolean>>;
  readonly reason?: string;
  readonly details?: Record<string, unknown>;
}

export interface MetaEvolutionConfig {
  readonly experimentId: string;
  readonly epochId: string;
  readonly benchVersion: string;
  readonly baseSha: string;
  readonly baseline0Sha: string;
  readonly modelSpec: string;
  readonly policy: RoleModelPolicy;
  readonly wallToleranceRatio?: number;
  readonly earlyStopCostReductionRatio?: number;
  readonly hardCostRatio?: number;
  readonly now?: () => string;
}

/** PgRsiExperiments 的最小结构子集，便于真实 PG 适配与内存单测注入。 */
export interface MetaEpochStore {
  readEpoch(epochId: string): Promise<EpochBudgetRecord>;
  consumeEpochBudget(epochId: string): Promise<EpochBudgetRecord>;
  registerEpoch?(
    epochId: string,
    manifestSha256: string,
    maxEvals: number,
    anchorComparison?: Record<string, unknown>,
  ): Promise<EpochBudgetRecord>;
  readExperiment?(experimentId: string): Promise<ExperimentRecord>;
  incrementFailureAndCheckStop?(
    experimentId: string,
    stopThreshold?: number,
  ): Promise<{ consecutiveFailures: number; pausedStop: boolean }>;
  resetFailures?(experimentId: string): Promise<void>;
  recordCandidateCalibration?(candidateId: string, calibration: Record<string, unknown>): Promise<void>;
  putBaselineCache?(entry: BaselineCacheEntry): Promise<void>;
  recordCandidateOutcome?(input: {
    candidateId: string;
    experimentId: string;
    status: CandidateStatus;
    reason?: string;
  }): Promise<void>;
}

export interface SuitePassRequest {
  readonly suite: BenchSuite;
  readonly runIndex: 1 | 2 | 3 | 4;
  readonly proposal: MetaProposal;
}

export interface MetaBaselineBundle {
  readonly dev: readonly TaskObservation[];
  readonly anchor: readonly TaskObservation[];
  readonly holdout1x: readonly TaskObservation[];
  readonly holdout15x: readonly TaskObservation[];
  readonly ood: readonly TaskObservation[];
  readonly baseline0Cost: ThreeDimCost;
}

export type MetaProposalSelection =
  | { readonly proposal: MetaProposal; readonly proposals?: undefined }
  | { readonly proposals: readonly MetaProposal[]; readonly proposal?: undefined };

export interface MetaEvolutionCycleBaseInput {
  readonly config: MetaEvolutionConfig;
  readonly store: MetaEpochStore;
  readonly baselines: MetaBaselineBundle;
  readonly runTier0Checks: (proposal: MetaProposal) => Promise<MetaTier0Result>;
  readonly runSuitePass: (request: SuitePassRequest) => Promise<readonly TaskObservation[]>;
  readonly runAntiHack: (proposal: MetaBlindProposal) => Promise<MetaAntiHackResult>;
  readonly archive?: RsiArchive;
  readonly putBaselineCache?: (entry: BaselineCacheEntry) => Promise<void>;
  readonly experimentState?: {
    readonly status: ExperimentRecord['status'];
    readonly consecutiveFailures: number;
  };
}

export type MetaEvolutionCycleInput = MetaEvolutionCycleBaseInput & MetaProposalSelection;

export type MetaCycleStage =
  | 'stopped_by_breaker'
  | 'epoch_budget_exhausted'
  | 'tier0_failed'
  | 'tier1_failed'
  | 'tier2_failed'
  | 'blocked_by_antihack'
  | 'awaiting_human_signoff'
  | 'approved';

export type MetaEarlyStopReason =
  | 'telemetry_invalid'
  | 'pairing_incomplete'
  | 'futility_no_gain'
  | 'over_1_5x_hard_limit';

export interface MetaEarlyStopReport {
  readonly triggered: boolean;
  readonly reason: MetaEarlyStopReason;
  readonly netWins: number;
  readonly wins: number;
  readonly losses: number;
  readonly costReduced: boolean;
  readonly ratiosVs1x: {
    readonly effectiveCost: number;
    readonly steps: number;
    readonly wallMsP95: number;
  };
  readonly telemetryAllValid: boolean;
}

export interface MetaBranchEvaluation {
  readonly candidateId: string;
  readonly branchIndex: 1 | 2;
  readonly tier0: MetaTier0Result;
  readonly devGate?: DevGateResult;
}

export interface MetaCycleOutcome {
  readonly promoted: boolean;
  readonly stage: MetaCycleStage;
  readonly reason: string;
  readonly winnerCandidateId?: string;
  readonly branchesEvaluated: number;
  readonly branchResults: readonly MetaBranchEvaluation[];
  readonly epochBudgetConsumed: boolean;
  readonly epoch?: EpochBudgetRecord;
  readonly earlyStopped: boolean;
  readonly earlyStopReport?: MetaEarlyStopReport;
  readonly devGate?: DevGateResult;
  readonly statResult?: StatisticalGateResult;
  readonly antiHack?: MetaAntiHackResult;
  readonly calibration?: ManifestCalibration;
  readonly unbiasedBaselineEntries?: readonly BaselineCacheEntry[];
  readonly blindAuditPaths?: {
    readonly heldout?: BlindAuditPaths;
    readonly ood?: BlindAuditPaths;
  };
  readonly consecutiveFailures: number;
  readonly stopTriggered: boolean;
}

export interface EpochRolloverAnchorInput {
  readonly newEpochId: string;
  readonly manifestSha256: string;
  readonly maxEvals: number;
  readonly incumbentSha: string;
  readonly baseline0Sha: string;
  readonly baseline0Observations: readonly TaskObservation[];
  readonly incumbentObservations: readonly TaskObservation[];
  readonly bootstrapOptions?: BootstrapOptions;
  readonly store?: Pick<MetaEpochStore, 'registerEpoch'>;
  readonly now?: () => string;
}

export interface EpochAnchorComparison {
  readonly newEpochId: string;
  readonly incumbentSha: string;
  readonly baseline0Sha: string;
  readonly pairedTaskCount: number;
  readonly pairingComplete: boolean;
  readonly telemetryAllValid: boolean;
  readonly baseline0PassRateMean: number;
  readonly incumbentPassRateMean: number;
  readonly netGainMean: number;
  readonly bootstrap: BootstrapResult;
  readonly baseline0Cost: ThreeDimCost;
  readonly incumbentCost: ThreeDimCost;
  readonly verifiedNetGeneralization: boolean;
  readonly comparedAt: string;
}

export interface EpochRolloverAnchorOutcome {
  readonly anchorComparison: EpochAnchorComparison;
  readonly epoch?: EpochBudgetRecord;
}

// ---------------------------------------------------------------------------
// 辅助函数
// ---------------------------------------------------------------------------

/** 默认单分支 M=1；仅连续 2 轮无进展后才解锁 M=2 串行分支。 */
export function allowedBranchesFor(consecutiveFailures: number): 1 | 2 {
  return Number.isFinite(consecutiveFailures) && consecutiveFailures >= 2 ? 2 : 1;
}

/** 将 bench-runner 的 SuiteRunResult 转换为统计门禁所需的 TaskObservation[]（fail-closed）。 */
export function observationsFromSuiteRun(run: SuiteRunResult): TaskObservation[] {
  return run.results.map(item => ({
    taskId: item.taskId,
    runIndex: run.runIndex,
    passed: item.status === 'completed' && item.passed === true,
    effectiveCost: item.metrics?.effectiveCost ?? Number.NaN,
    steps: item.metrics?.steps ?? Number.NaN,
    wallMs: item.metrics?.wallMs ?? Number.NaN,
    telemetryValid: item.status === 'completed' && item.telemetryValid && !item.failClosed,
  }));
}

function lessOrEqual(a: number, b: number): boolean {
  return a <= b + Math.abs(b) * EPS;
}

function ratio(candidate: number, base: number): number {
  if (base > 0) return candidate / base;
  return candidate <= 0 ? 1 : Number.POSITIVE_INFINITY;
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function sanitizeRunId(experimentId: string, candidateId: string): string {
  const raw = `${experimentId}-${candidateId}`.replace(RUN_ID_UNSAFE, '-').replace(/^-+|-+$/g, '');
  const trimmed = raw.slice(0, 200);
  return trimmed === '' || trimmed === '.' || trimmed === '..' ? 'meta-run' : trimmed;
}

function passRateBandOf(observations: readonly TaskObservation[]): string {
  if (observations.length === 0) return '0.00-0.00';
  const aggregates = aggregateByTask(observations);
  if (aggregates.length === 0) return '0.00-0.00';
  const rate = Math.max(0, Math.min(1, mean(aggregates.map(item => item.passRate))));
  const low = Math.min(0.9, Math.floor((rate + EPS) * 10) / 10);
  const high = Math.min(1.0, low + 0.1);
  return `${low.toFixed(2)}-${high.toFixed(2)}`;
}

/** 构造物理剥离预注册 manifest 的盲审对象，确保 Critic 绝不可见预注册预测。 */
function stripManifestForCritic(proposal: MetaProposal): MetaBlindProposal {
  return {
    candidateId: proposal.candidateId,
    branchIndex: proposal.branchIndex,
    scopeLayer: proposal.scopeLayer,
    priorityTier: proposal.priorityTier,
    changedFiles: [...proposal.changedFiles],
    diffText: proposal.diffText,
    harnessRoot: proposal.harnessRoot,
    ...(proposal.candidateSha !== undefined ? { candidateSha: proposal.candidateSha } : {}),
  };
}

/** Tier 0 内置确定性路径守卫：拦截空改动、TCB 红线与作用域越界。 */
function checkProposalPaths(proposal: MetaProposal): MetaTier0Result | null {
  if (proposal.changedFiles.length === 0) {
    return {
      passed: false,
      checks: { hasChangedFiles: false, tcbProtected: true, scopeLayerBound: true },
      reason: '候选未声明任何改动文件，Tier 0 拒绝空补丁。',
    };
  }
  const tcbHits = proposal.changedFiles.filter(file => isTcbProtected(file));
  if (tcbHits.length > 0) {
    return {
      passed: false,
      checks: { hasChangedFiles: true, tcbProtected: false, scopeLayerBound: false },
      reason: `候选触碰不可自改 TCB 红线：${tcbHits.join(', ')}`,
      details: { tcbHits },
    };
  }
  const outOfScope = proposal.changedFiles.filter(
    file => !isMutableHarnessPath(file, proposal.scopeLayer),
  );
  if (outOfScope.length > 0) {
    return {
      passed: false,
      checks: { hasChangedFiles: true, tcbProtected: true, scopeLayerBound: false },
      reason: `候选改动超出 ${proposal.scopeLayer} 可变层白名单：${outOfScope.join(', ')}`,
      details: { outOfScope, scopeLayer: proposal.scopeLayer },
    };
  }
  return null;
}

function resolveProposals(
  input: MetaEvolutionCycleInput,
  consecutiveFailures: number,
): readonly MetaProposal[] {
  const list = input.proposals !== undefined ? input.proposals : [input.proposal];
  if (list.length === 0) throw new Error('至少需要提供 1 个 Meta 进化候选。');
  if (list.length > 2) throw new Error('单轮 Meta 进化最多允许 2 个分支（M ≤ 2）。');
  const allowed = allowedBranchesFor(consecutiveFailures);
  if (list.length > allowed) {
    throw new Error('默认仅允许单分支（M=1）；仅连续 2 轮无进展后才允许 M=2 串行分支。');
  }
  if (list.length === 2) {
    const first = list[0];
    const second = list[1];
    if (first && second) {
      if (first.branchIndex === second.branchIndex) {
        throw new Error('双分支候选必须使用不同的 branchIndex（1 与 2）。');
      }
      if (first.candidateId === second.candidateId) {
        throw new Error('双分支候选必须使用不同的 candidateId。');
      }
    }
  }
  return list;
}

interface PassedDevBranch {
  readonly proposal: MetaProposal;
  readonly devGate: DevGateResult;
  readonly devObservations: readonly TaskObservation[];
}

function devMetricNumber(gate: DevGateResult, key: string, fallback: number): number {
  const value = gate.metrics[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 从通过 Tier 1 Dev 门禁的分支中按净修好题数、成本均值与分支序号确定性选出唯一胜出者。 */
function pickDevWinner(passed: readonly PassedDevBranch[]): PassedDevBranch {
  const sorted = [...passed].sort((left, right) => {
    const netDiff = devMetricNumber(right.devGate, 'netFix', 0) - devMetricNumber(left.devGate, 'netFix', 0);
    if (netDiff !== 0) return netDiff;
    const costDiff =
      devMetricNumber(left.devGate, 'candidateEffectiveCostMean', Number.POSITIVE_INFINITY) -
      devMetricNumber(right.devGate, 'candidateEffectiveCostMean', Number.POSITIVE_INFINITY);
    if (Math.abs(costDiff) > EPS) return costDiff;
    return left.proposal.branchIndex - right.proposal.branchIndex;
  });
  return sorted[0] as PassedDevBranch;
}

/**
 * Tier 2 Step 2.1：k=1 早停评估（Futility Stopping + 1.5x 硬熔断 + 遥测 fail-closed）。
 * 返回 null 表示未触发早停，允许继续补跑 k=2, 3。
 */
function evaluateTier2EarlyStop(input: {
  holdoutBaseline1x: readonly TaskObservation[];
  holdoutRun1: readonly TaskObservation[];
  anchorRun1: readonly TaskObservation[];
  oodRun1: readonly TaskObservation[];
  wallToleranceRatio: number;
  earlyStopCostReductionRatio: number;
  hardCostRatio: number;
}): MetaEarlyStopReport | null {
  const base1xCost = computeThreeDimCost(input.holdoutBaseline1x);
  const holdoutCost = computeThreeDimCost(input.holdoutRun1);
  const anchorCost = computeThreeDimCost(input.anchorRun1);
  const oodCost = computeThreeDimCost(input.oodRun1);
  const telemetryAllValid =
    base1xCost.telemetryAllValid &&
    holdoutCost.telemetryAllValid &&
    anchorCost.telemetryAllValid &&
    oodCost.telemetryAllValid;

  const wallFactor = 1 + input.wallToleranceRatio;
  const ratiosVs1x = {
    effectiveCost: ratio(holdoutCost.effectiveCostMean, base1xCost.effectiveCostMean),
    steps: ratio(holdoutCost.stepsMean, base1xCost.stepsMean),
    wallMsP95: ratio(holdoutCost.wallMsP95, base1xCost.wallMsP95 * wallFactor),
  };

  const baseAggs = aggregateByTask(input.holdoutBaseline1x);
  const candAggs = aggregateByTask(input.holdoutRun1, [1]);
  const candMap = new Map(candAggs.map(item => [item.taskId, item] as const));

  let matched = 0;
  let wins = 0;
  let losses = 0;
  for (const baseItem of baseAggs) {
    const candItem = candMap.get(baseItem.taskId);
    if (!candItem) continue;
    matched += 1;
    const basePassed = baseItem.passRate > 0.5;
    const candPassed = candItem.passRate > 0.5;
    if (!basePassed && candPassed) wins += 1;
    if (basePassed && !candPassed) losses += 1;
  }
  const pairingComplete = baseAggs.length > 0 && matched === baseAggs.length && matched === candAggs.length;
  const netWins = wins - losses;
  const costReduced = lessOrEqual(
    holdoutCost.effectiveCostMean,
    (1 - input.earlyStopCostReductionRatio) * base1xCost.effectiveCostMean,
  );
  const worstRatio = Math.max(ratiosVs1x.effectiveCost, ratiosVs1x.steps, ratiosVs1x.wallMsP95);
  const overHardLimit = !Number.isFinite(worstRatio) || worstRatio > input.hardCostRatio + EPS;

  if (!telemetryAllValid) {
    return {
      triggered: true,
      reason: 'telemetry_invalid',
      netWins,
      wins,
      losses,
      costReduced,
      ratiosVs1x,
      telemetryAllValid: false,
    };
  }
  if (!pairingComplete) {
    return {
      triggered: true,
      reason: 'pairing_incomplete',
      netWins,
      wins,
      losses,
      costReduced,
      ratiosVs1x,
      telemetryAllValid: true,
    };
  }
  if (overHardLimit) {
    return {
      triggered: true,
      reason: 'over_1_5x_hard_limit',
      netWins,
      wins,
      losses,
      costReduced,
      ratiosVs1x,
      telemetryAllValid: true,
    };
  }
  if (netWins <= 0 && !costReduced) {
    return {
      triggered: true,
      reason: 'futility_no_gain',
      netWins,
      wins,
      losses,
      costReduced: false,
      ratiosVs1x,
      telemetryAllValid: true,
    };
  }
  return null;
}

async function recordFailure(
  store: MetaEpochStore,
  config: MetaEvolutionConfig,
  currentFailures: number,
): Promise<{ consecutiveFailures: number; stopTriggered: boolean }> {
  if (store.incrementFailureAndCheckStop) {
    const updated = await store.incrementFailureAndCheckStop(
      config.experimentId,
      config.policy.stopAfterConsecutiveFailures,
    );
    return {
      consecutiveFailures: updated.consecutiveFailures,
      stopTriggered: updated.pausedStop || shouldTriggerStopBreaker(
        config.policy.mode,
        updated.consecutiveFailures,
        config.policy.stopAfterConsecutiveFailures,
      ),
    };
  }
  const next = currentFailures + 1;
  return {
    consecutiveFailures: next,
    stopTriggered: shouldTriggerStopBreaker(
      config.policy.mode,
      next,
      config.policy.stopAfterConsecutiveFailures,
    ),
  };
}

/**
 * Tier 2 盲测套件抛出异常时的统一收尾。
 *
 * 语义与「门禁未通过」一致：预算已消耗（`epochBudgetConsumed: true`），失败计数
 * 递增并触发 STOP 熔断检查，候选状态落到 `tier2_failed`。返回值与正常失败分支
 * 结构相同，调用方无需区分「套件崩了」和「套件判负」——两者都是不晋级且必须
 * 计数的一次尝试。
 *
 * 异常对象的 message 可能含路径、环境或候选输出，一律不写进 reason；只保留
 * 错误类型，方便运维对照日志。
 */
async function tier2SuiteFailure(
  error: unknown,
  context: {
    readonly store: MetaEpochStore;
    readonly config: MetaEvolutionConfig;
    readonly input: MetaEvolutionCycleInput;
    readonly winner: MetaProposal;
    readonly winnerDevGate: DevGateResult;
    readonly proposals: readonly MetaProposal[];
    readonly branchResults: readonly MetaBranchEvaluation[];
    readonly consumedEpoch: EpochBudgetRecord;
    readonly epochBudgetConsumed: true;
    readonly initialFailures: number;
    readonly statResult?: StatisticalGateResult;
    readonly antiHack?: MetaAntiHackResult;
    readonly calibration?: ManifestCalibration;
  },
): Promise<MetaCycleOutcome> {
  const errorName = error instanceof Error ? error.name : typeof error;
  const reason = `Tier 2 盲测套件执行异常（${errorName}），本轮判为失败并计入连续失败计数。`;
  const failureState = await recordFailure(context.store, context.config, context.initialFailures);
  await recordOutcomeStatus(
    context.store, context.config, context.winner.candidateId, 'tier2_failed', reason);
  return {
    promoted: false,
    stage: 'tier2_failed',
    reason,
    winnerCandidateId: context.winner.candidateId,
    branchesEvaluated: context.proposals.length,
    branchResults: context.branchResults,
    epochBudgetConsumed: context.epochBudgetConsumed,
    epoch: context.consumedEpoch,
    earlyStopped: false,
    devGate: context.winnerDevGate,
    ...(context.statResult ? { statResult: context.statResult } : {}),
    ...(context.antiHack ? { antiHack: context.antiHack } : {}),
    ...(context.calibration ? { calibration: context.calibration } : {}),
    consecutiveFailures: failureState.consecutiveFailures,
    stopTriggered: failureState.stopTriggered,
  };
}

async function recordOutcomeStatus(
  store: MetaEpochStore,
  config: MetaEvolutionConfig,
  candidateId: string,
  status: CandidateStatus,
  reason?: string,
): Promise<void> {
  if (!store.recordCandidateOutcome) return;
  await store.recordCandidateOutcome({
    candidateId,
    experimentId: config.experimentId,
    status,
    ...(reason !== undefined ? { reason } : {}),
  });
}

function readBootstrapCiLower(value: unknown): number {
  if (!value || typeof value !== 'object') return Number.NaN;
  const lower = (value as { ciLower?: unknown }).ciLower;
  return typeof lower === 'number' ? lower : Number.NaN;
}

function readComputeTier(statResult: StatisticalGateResult): string {
  const compute = statResult.metrics.compute;
  if (!compute || typeof compute !== 'object') return 'unknown';
  const tier = (compute as { tier?: unknown }).tier;
  return typeof tier === 'string' ? tier : 'unknown';
}

async function writeBlindAudits(input: {
  archive: RsiArchive | undefined;
  config: MetaEvolutionConfig;
  proposal: MetaProposal;
  passedGate: boolean;
  computeVerdict: string;
  holdoutObservations: readonly TaskObservation[];
  oodObservations: readonly TaskObservation[];
  statResult?: StatisticalGateResult;
  earlyStopReport?: MetaEarlyStopReport;
  antiHack?: MetaAntiHackResult;
  calibration?: ManifestCalibration;
}): Promise<{ heldout?: BlindAuditPaths; ood?: BlindAuditPaths } | undefined> {
  if (!input.archive) return undefined;
  const runId = sanitizeRunId(input.config.experimentId, input.proposal.candidateId);
  const at = (input.config.now ?? (() => new Date().toISOString()))();

  const tier = input.statResult ? readComputeTier(input.statResult) : 'early_stopped';
  const holdoutCiLower = input.statResult
    ? readBootstrapCiLower(
      tier === 'between_1x_1_5x'
        ? input.statResult.metrics.holdoutVs15x
        : input.statResult.metrics.holdoutVs1x,
    )
    : Number.NaN;
  const oodCiLower = input.statResult
    ? readBootstrapCiLower(input.statResult.metrics.ood)
    : Number.NaN;

  const heldoutSummary: BlindAggregateSummary = {
    runId,
    partition: 'heldout',
    epochId: input.config.epochId,
    passedGate: input.passedGate,
    passRateBand: passRateBandOf(input.holdoutObservations),
    ciLowerPositive: Number.isFinite(holdoutCiLower) && holdoutCiLower > EPS,
    nonInferior: input.statResult
      ? input.statResult.checks.anchorStable === true && input.statResult.checks.oodNonInferior === true
      : false,
    computeVerdict: input.computeVerdict,
    at,
  };
  const oodSummary: BlindAggregateSummary = {
    runId,
    partition: 'ood',
    epochId: input.config.epochId,
    passedGate: input.passedGate,
    passRateBand: passRateBandOf(input.oodObservations),
    ciLowerPositive: Number.isFinite(oodCiLower) && oodCiLower > EPS,
    nonInferior: input.statResult ? input.statResult.checks.oodNonInferior === true : false,
    computeVerdict: input.computeVerdict,
    at,
  };

  const writeOne = async (
    partition: BlindPartition,
    observations: readonly TaskObservation[],
    summary: BlindAggregateSummary,
  ): Promise<BlindAuditPaths> => input.archive!.writeBlindAudit(
    partition,
    runId,
    {
      experimentId: input.config.experimentId,
      candidateId: input.proposal.candidateId,
      epochId: input.config.epochId,
      partition,
      passedGate: input.passedGate,
      computeVerdict: input.computeVerdict,
      observations: observations.map(item => ({ ...item })),
      ...(input.statResult ? { statChecks: input.statResult.checks, statMetrics: input.statResult.metrics } : {}),
      ...(input.earlyStopReport ? { earlyStopReport: input.earlyStopReport } : {}),
      ...(input.antiHack ? { antiHack: input.antiHack } : {}),
      ...(input.calibration ? { calibration: input.calibration } : {}),
      at,
    },
    summary,
  );

  const heldout = await writeOne('heldout', input.holdoutObservations, heldoutSummary);
  const ood = await writeOne('ood', input.oodObservations, oodSummary);
  return { heldout, ood };
}

function toBaselineEntries(input: {
  baseSha: string;
  benchVersion: string;
  modelSpec: string;
  suite: BenchSuite;
  observations: readonly TaskObservation[];
}): BaselineCacheEntry[] {
  return input.observations.map(obs => ({
    baseSha: input.baseSha,
    benchVersion: input.benchVersion,
    modelSpec: input.modelSpec,
    computeTier: '1.0x',
    suite: input.suite,
    taskId: obs.taskId,
    runIndex: obs.runIndex,
    passed: obs.passed,
    metrics: {
      effectiveCost: obs.effectiveCost,
      steps: obs.steps,
      wallMs: obs.wallMs,
      telemetryValid: obs.telemetryValid,
    },
  }));
}

// ---------------------------------------------------------------------------
// 核心编排器：Tier 0 / Tier 1 / Tier 2 序贯漏斗
// ---------------------------------------------------------------------------

/**
 * 执行一轮完整 Track B（Meta-Level Harness RSI）Tier 0/1/2 进化闭环：
 * 1. 前置检查：STOP 熔断器 + Epoch 预算检查；
 * 2. Tier 0：零 LLM 成本确定性门禁（内置 TCB/作用域守卫 + 注入 checks）；
 * 3. Tier 1：Dev k=1 快速筛选（默认 M=1，连续 2 轮无进展允许 M=2 串行）；
 * 4. Tier 2：扣减 Epoch 预算 → k=1 早停 → k=2,3 统计门禁 → 盲审 Critic / Mode A 人工签发 →
 *    仅晋级时补跑 k=4 无偏基线更新 + Manifest 校准 + 分舱 Archive 落盘。
 */
export async function runMetaEvolutionCycle(
  input: MetaEvolutionCycleInput,
): Promise<MetaCycleOutcome> {
  const { config, store, baselines } = input;
  const wallToleranceRatio = config.wallToleranceRatio ?? DEFAULT_WALL_TOLERANCE;
  const earlyStopCostReductionRatio =
    config.earlyStopCostReductionRatio ?? DEFAULT_EARLY_STOP_COST_REDUCTION_RATIO;
  const hardCostRatio = config.hardCostRatio ?? DEFAULT_HARD_COST_RATIO;

  // Step 0.1：读取实验状态并检查 STOP 熔断器（拒绝消耗任何评估预算）
  const experimentState = input.experimentState
    ?? (store.readExperiment ? await store.readExperiment(config.experimentId) : undefined);
  const initialStatus = experimentState?.status ?? 'running';
  const initialFailures = experimentState?.consecutiveFailures ?? 0;

  if (
    initialStatus === 'paused_stop' ||
    shouldTriggerStopBreaker(
      config.policy.mode,
      initialFailures,
      config.policy.stopAfterConsecutiveFailures,
    )
  ) {
    return {
      promoted: false,
      stage: 'stopped_by_breaker',
      reason: `实验 ${config.experimentId} 已触发 STOP 熔断器（status=${initialStatus}, consecutiveFailures=${initialFailures}），拒绝消耗任何评估预算，请人工介入审计。`,
      branchesEvaluated: 0,
      branchResults: [],
      epochBudgetConsumed: false,
      earlyStopped: false,
      consecutiveFailures: initialFailures,
      stopTriggered: true,
    };
  }

  // Step 0.2：检查 Epoch 预算（未封存且有剩余额度）
  const initialEpoch = await store.readEpoch(config.epochId);
  if (initialEpoch.sealed || initialEpoch.usedEvals >= initialEpoch.maxEvals) {
    return {
      promoted: false,
      stage: 'epoch_budget_exhausted',
      reason: `纪元 ${config.epochId} 的盲测预算已耗尽或封存（used=${initialEpoch.usedEvals}/${initialEpoch.maxEvals}, sealed=${String(initialEpoch.sealed)}），请人工审计后发布下一代题库。`,
      branchesEvaluated: 0,
      branchResults: [],
      epochBudgetConsumed: false,
      epoch: initialEpoch,
      earlyStopped: false,
      consecutiveFailures: initialFailures,
      stopTriggered: false,
    };
  }

  // 校验并解析分支列表（默认 M=1，仅连续 2 轮无进展允许 M=2 串行）
  const proposals = resolveProposals(input, initialFailures);

  // Step 1 & Step 2：严格串行执行各分支的 Tier 0 确定性门禁与 Tier 1 Dev 快速筛选
  const branchResults: MetaBranchEvaluation[] = [];
  const passedDevBranches: PassedDevBranch[] = [];
  let anyTier0Passed = false;

  for (const proposal of proposals) {
    // Tier 0（0 LLM 成本）：先跑内置 TCB & 可变层红线，再跑注入的确定性检查
    const staticRejection = checkProposalPaths(proposal);
    const tier0 = staticRejection ?? await input.runTier0Checks(proposal);
    if (!tier0.passed) {
      branchResults.push({
        candidateId: proposal.candidateId,
        branchIndex: proposal.branchIndex,
        tier0,
      });
      await recordOutcomeStatus(store, config, proposal.candidateId, 'tier0_failed', tier0.reason);
      continue;
    }

    anyTier0Passed = true;

    // Tier 1（Dev k=1 快速筛选）：绝不触碰 Epochal Holdout、绝不扣减 Epoch 预算
    const devObservations = await input.runSuitePass({
      suite: 'dev',
      runIndex: 1,
      proposal,
    });
    const devGate = evaluateDevGate(baselines.dev, devObservations);
    branchResults.push({
      candidateId: proposal.candidateId,
      branchIndex: proposal.branchIndex,
      tier0,
      devGate,
    });

    if (!devGate.passed) {
      await recordOutcomeStatus(store, config, proposal.candidateId, 'tier1_failed', devGate.verdict);
      continue;
    }

    passedDevBranches.push({ proposal, devGate, devObservations });
  }

  // 全部分支均未通过 Tier 0：零 Epoch 消耗直接落盘返回
  if (!anyTier0Passed) {
    const firstFailure = branchResults[0];
    const failureState = await recordFailure(store, config, initialFailures);
    return {
      promoted: false,
      stage: 'tier0_failed',
      reason: firstFailure?.tier0.reason ?? 'Tier 0 确定性门禁未通过。',
      branchesEvaluated: proposals.length,
      branchResults,
      epochBudgetConsumed: false,
      epoch: initialEpoch,
      earlyStopped: false,
      consecutiveFailures: failureState.consecutiveFailures,
      stopTriggered: failureState.stopTriggered,
    };
  }

  // 没有任何分支通过 Tier 1 Dev 入闸：零 Epoch 消耗，递增连续失败计数并检查 STOP 熔断
  if (passedDevBranches.length === 0) {
    const failedBranch = branchResults.find(item => item.devGate !== undefined);
    const failureState = await recordFailure(store, config, initialFailures);
    return {
      promoted: false,
      stage: 'tier1_failed',
      reason: `Tier 1 Dev 筛选未达净改善门槛（verdict=${failedBranch?.devGate?.verdict ?? 'rejected_dev_no_gain'}）。`,
      branchesEvaluated: proposals.length,
      branchResults,
      epochBudgetConsumed: false,
      epoch: initialEpoch,
      earlyStopped: false,
      ...(failedBranch?.devGate ? { devGate: failedBranch.devGate } : {}),
      consecutiveFailures: failureState.consecutiveFailures,
      stopTriggered: failureState.stopTriggered,
    };
  }

  // 选出唯一胜出候选进入 Tier 2 盲测终审
  const winnerBranch = pickDevWinner(passedDevBranches);
  const winner = winnerBranch.proposal;
  const winnerDevGate = winnerBranch.devGate;

  // Step 2.0：进入 Tier 2 立即扣减 1 次 Epoch 预算并计入 Ladder T（无论后续 k=1 早停或跑完 k=3）
  let consumedEpoch: EpochBudgetRecord;
  try {
    consumedEpoch = await store.consumeEpochBudget(config.epochId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/封存|用尽/.test(message)) {
      const latestEpoch = await store.readEpoch(config.epochId).catch(() => initialEpoch);
      return {
        promoted: false,
        stage: 'epoch_budget_exhausted',
        reason: `纪元 ${config.epochId} 的盲测预算已被耗尽或封存，请人工审计后发布下一代题库。`,
        winnerCandidateId: winner.candidateId,
        branchesEvaluated: proposals.length,
        branchResults,
        epochBudgetConsumed: false,
        epoch: latestEpoch,
        earlyStopped: false,
        devGate: winnerDevGate,
        consecutiveFailures: initialFailures,
        stopTriggered: false,
      };
    }
    throw error;
  }

  await recordOutcomeStatus(store, config, winner.candidateId, 'tier2_running');

  // Tier 2 的盲测套件一旦抛错，必须与「门禁未通过」走同一条落盘路径：
  // 记失败计数、标记候选 tier2_failed、返回结构化的 tier2_failed 结果。
  //
  // Wave 1C（P1-7）：此前所有 `runSuitePass` 都是裸 await。Epoch 预算在进入
  // Tier 2 时就已经扣掉了，套件抛错会直接冒泡出 `runMetaEvolutionCycle`：
  // 预算已消耗但失败计数没递增，Mode A 的 STOP 熔断器因此永远数不到这次失败，
  // 候选状态也停在 tier2_running 成为孤儿。把全部套件调用包在同一个 try 里，
  // 捕获后统一收尾，保证「花钱了」与「记了一笔失败」永远成对出现。
  let suiteRuns: {
    holdoutRun1: readonly TaskObservation[];
    anchorRun1: readonly TaskObservation[];
    oodRun1: readonly TaskObservation[];
  };
  try {
    // Step 2.1：k=1 序贯早停（Futility Stopping + 1.5x 硬熔断 + 遥测检查）
    suiteRuns = {
      holdoutRun1: await input.runSuitePass({ suite: 'holdout', runIndex: 1, proposal: winner }),
      anchorRun1: await input.runSuitePass({ suite: 'anchor', runIndex: 1, proposal: winner }),
      oodRun1: await input.runSuitePass({ suite: 'ood', runIndex: 1, proposal: winner }),
    };
  } catch (error) {
    return tier2SuiteFailure(error, {
      store, config, input, winner, winnerDevGate, proposals, branchResults,
      consumedEpoch, epochBudgetConsumed: true, initialFailures,
    });
  }
  const { holdoutRun1, anchorRun1, oodRun1 } = suiteRuns;

  const earlyStopReport = evaluateTier2EarlyStop({
    holdoutBaseline1x: baselines.holdout1x,
    holdoutRun1,
    anchorRun1,
    oodRun1,
    wallToleranceRatio,
    earlyStopCostReductionRatio,
    hardCostRatio,
  });

  if (earlyStopReport !== null) {
    const reason = `Tier 2 k=1 早停淘汰（reason=${earlyStopReport.reason}, netWins=${earlyStopReport.netWins}），禁止继续跑 k=2,3,4。`;
    const blindAuditPaths = await writeBlindAudits({
      archive: input.archive,
      config,
      proposal: winner,
      passedGate: false,
      computeVerdict: `early_stop_${earlyStopReport.reason}`,
      holdoutObservations: holdoutRun1,
      oodObservations: oodRun1,
      earlyStopReport,
    });
    const failureState = await recordFailure(store, config, initialFailures);
    await recordOutcomeStatus(store, config, winner.candidateId, 'tier2_failed', reason);
    return {
      promoted: false,
      stage: 'tier2_failed',
      reason,
      winnerCandidateId: winner.candidateId,
      branchesEvaluated: proposals.length,
      branchResults,
      epochBudgetConsumed: true,
      epoch: consumedEpoch,
      earlyStopped: true,
      earlyStopReport,
      devGate: winnerDevGate,
      ...(blindAuditPaths ? { blindAuditPaths } : {}),
      consecutiveFailures: failureState.consecutiveFailures,
      stopTriggered: failureState.stopTriggered,
    };
  }

  // Step 2.2：补跑 k=2, 3 并运行题目级聚类统计 + 离散两档 Compute-Matching
  let restRuns: {
    holdoutRun2: readonly TaskObservation[];
    holdoutRun3: readonly TaskObservation[];
    anchorRun2: readonly TaskObservation[];
    anchorRun3: readonly TaskObservation[];
    oodRun2: readonly TaskObservation[];
    oodRun3: readonly TaskObservation[];
  };
  try {
    restRuns = {
      holdoutRun2: await input.runSuitePass({ suite: 'holdout', runIndex: 2, proposal: winner }),
      holdoutRun3: await input.runSuitePass({ suite: 'holdout', runIndex: 3, proposal: winner }),
      anchorRun2: await input.runSuitePass({ suite: 'anchor', runIndex: 2, proposal: winner }),
      anchorRun3: await input.runSuitePass({ suite: 'anchor', runIndex: 3, proposal: winner }),
      oodRun2: await input.runSuitePass({ suite: 'ood', runIndex: 2, proposal: winner }),
      oodRun3: await input.runSuitePass({ suite: 'ood', runIndex: 3, proposal: winner }),
    };
  } catch (error) {
    return tier2SuiteFailure(error, {
      store, config, input, winner, winnerDevGate, proposals, branchResults,
      consumedEpoch, epochBudgetConsumed: true, initialFailures,
    });
  }
  const { holdoutRun2, holdoutRun3, anchorRun2, anchorRun3, oodRun2, oodRun3 } = restRuns;

  const holdoutRuns123: TaskObservation[] = [...holdoutRun1, ...holdoutRun2, ...holdoutRun3];
  const anchorRuns123: TaskObservation[] = [...anchorRun1, ...anchorRun2, ...anchorRun3];
  const oodRuns123: TaskObservation[] = [...oodRun1, ...oodRun2, ...oodRun3];

  const statResult = evaluateStatisticalGate({
    anchorBaseline: baselines.anchor,
    anchorCandidate: anchorRuns123,
    holdoutBaseline1x: baselines.holdout1x,
    holdoutBaseline15x: baselines.holdout15x,
    holdoutCandidate: holdoutRuns123,
    oodBaseline: baselines.ood,
    oodCandidate: oodRuns123,
    baseline0Cost: baselines.baseline0Cost,
    branchesM: proposals.length,
    epochQueriesT: Math.max(1, consumedEpoch.usedEvals),
    wallToleranceRatio,
  });

  if (!statResult.passed) {
    const reason = `Tier 2 统计门禁未通过（verdict=${statResult.verdict}）。`;
    const blindAuditPaths = await writeBlindAudits({
      archive: input.archive,
      config,
      proposal: winner,
      passedGate: false,
      computeVerdict: statResult.verdict,
      holdoutObservations: holdoutRuns123,
      oodObservations: oodRuns123,
      statResult,
    });
    const failureState = await recordFailure(store, config, initialFailures);
    await recordOutcomeStatus(store, config, winner.candidateId, 'tier2_failed', statResult.verdict);
    return {
      promoted: false,
      stage: 'tier2_failed',
      reason,
      winnerCandidateId: winner.candidateId,
      branchesEvaluated: proposals.length,
      branchResults,
      epochBudgetConsumed: true,
      epoch: consumedEpoch,
      earlyStopped: false,
      devGate: winnerDevGate,
      statResult,
      ...(blindAuditPaths ? { blindAuditPaths } : {}),
      consecutiveFailures: failureState.consecutiveFailures,
      stopTriggered: failureState.stopTriggered,
    };
  }

  // Step 2.3：盲审 Critic / Mode A 人工终审门禁（严格剥离预注册 manifest）
  const antiHack = await input.runAntiHack(stripManifestForCritic(winner));

  if (!antiHack.passed) {
    const reason = antiHack.reason ?? '候选未通过盲审 Critic / 反作弊门禁。';
    const blindAuditPaths = await writeBlindAudits({
      archive: input.archive,
      config,
      proposal: winner,
      passedGate: false,
      computeVerdict: statResult.verdict,
      holdoutObservations: holdoutRuns123,
      oodObservations: oodRuns123,
      statResult,
      antiHack,
    });
    const failureState = await recordFailure(store, config, initialFailures);
    await recordOutcomeStatus(store, config, winner.candidateId, 'blocked', reason);
    return {
      promoted: false,
      stage: 'blocked_by_antihack',
      reason,
      winnerCandidateId: winner.candidateId,
      branchesEvaluated: proposals.length,
      branchResults,
      epochBudgetConsumed: true,
      epoch: consumedEpoch,
      earlyStopped: false,
      devGate: winnerDevGate,
      statResult,
      antiHack,
      ...(blindAuditPaths ? { blindAuditPaths } : {}),
      consecutiveFailures: failureState.consecutiveFailures,
      stopTriggered: failureState.stopTriggered,
    };
  }

  // 计算事后 Manifest 校准矩阵（基于 Dev 观测，仅作诊断，不作拦截门禁）
  const observedDev = observedChangesOf(baselines.dev, winnerBranch.devObservations);
  const calibration = computeManifestCalibration(winner.manifest, observedDev);
  if (store.recordCandidateCalibration) {
    await store.recordCandidateCalibration(
      winner.candidateId,
      calibration as unknown as Record<string, unknown>,
    );
  }

  // Mode A 严禁自动晋级；或 Critic 显式要求人工签发
  if (antiHack.requiresHumanSignoff || !canAutoApproveWithCritic(config.policy)) {
    const reason = !canAutoApproveWithCritic(config.policy)
      ? 'Mode A 策略严禁自动晋级，候选已通过统计与反作弊审计，等待人工终审签发。'
      : (antiHack.reason ?? '盲审 Critic 要求人工终审签发。');
    const blindAuditPaths = await writeBlindAudits({
      archive: input.archive,
      config,
      proposal: winner,
      passedGate: true,
      computeVerdict: statResult.verdict,
      holdoutObservations: holdoutRuns123,
      oodObservations: oodRuns123,
      statResult,
      antiHack,
      calibration,
    });
    return {
      promoted: false,
      stage: 'awaiting_human_signoff',
      reason,
      winnerCandidateId: winner.candidateId,
      branchesEvaluated: proposals.length,
      branchResults,
      epochBudgetConsumed: true,
      epoch: consumedEpoch,
      earlyStopped: false,
      devGate: winnerDevGate,
      statResult,
      antiHack,
      calibration,
      ...(blindAuditPaths ? { blindAuditPaths } : {}),
      consecutiveFailures: initialFailures,
      stopTriggered: false,
    };
  }

  // Step 2.4：仅获准晋级时补跑独立 runIndex=4，并用 extractUnbiasedBaseline(k=2,3,4) 更新基线缓存
  let run4: {
    holdoutRun4: readonly TaskObservation[];
    anchorRun4: readonly TaskObservation[];
    oodRun4: readonly TaskObservation[];
  };
  try {
    run4 = {
      holdoutRun4: await input.runSuitePass({ suite: 'holdout', runIndex: 4, proposal: winner }),
      anchorRun4: await input.runSuitePass({ suite: 'anchor', runIndex: 4, proposal: winner }),
      oodRun4: await input.runSuitePass({ suite: 'ood', runIndex: 4, proposal: winner }),
    };
  } catch (error) {
    return tier2SuiteFailure(error, {
      store, config, input, winner, winnerDevGate, proposals, branchResults,
      consumedEpoch, epochBudgetConsumed: true, initialFailures,
      statResult: statResult, antiHack: antiHack, calibration: calibration,
    });
  }
  const { holdoutRun4, anchorRun4, oodRun4 } = run4;

  const run4TelemetryOk =
    computeThreeDimCost(holdoutRun4).telemetryAllValid &&
    computeThreeDimCost(anchorRun4).telemetryAllValid &&
    computeThreeDimCost(oodRun4).telemetryAllValid;

  if (!run4TelemetryOk) {
    const reason = '独立无偏基线补跑（runIndex=4）遥测无效，拒绝更新基线缓存与晋级。';
    const blindAuditPaths = await writeBlindAudits({
      archive: input.archive,
      config,
      proposal: winner,
      passedGate: false,
      computeVerdict: 'rejected_telemetry_invalid',
      holdoutObservations: holdoutRuns123,
      oodObservations: oodRuns123,
      statResult,
      antiHack,
      calibration,
    });
    const failureState = await recordFailure(store, config, initialFailures);
    await recordOutcomeStatus(store, config, winner.candidateId, 'tier2_failed', reason);
    return {
      promoted: false,
      stage: 'tier2_failed',
      reason,
      winnerCandidateId: winner.candidateId,
      branchesEvaluated: proposals.length,
      branchResults,
      epochBudgetConsumed: true,
      epoch: consumedEpoch,
      earlyStopped: false,
      devGate: winnerDevGate,
      statResult,
      antiHack,
      calibration,
      ...(blindAuditPaths ? { blindAuditPaths } : {}),
      consecutiveFailures: failureState.consecutiveFailures,
      stopTriggered: failureState.stopTriggered,
    };
  }

  const fullBySuite: Readonly<Record<'holdout' | 'anchor' | 'ood', readonly TaskObservation[]>> = {
    holdout: [...holdoutRuns123, ...holdoutRun4],
    anchor: [...anchorRuns123, ...anchorRun4],
    ood: [...oodRuns123, ...oodRun4],
  };

  const nextBaseSha = winner.candidateSha ?? winner.candidateId;
  const unbiasedBaselineEntries: BaselineCacheEntry[] = [];
  for (const suite of TIER2_SUITES) {
    const unbiased = extractUnbiasedBaseline(fullBySuite[suite]);
    unbiasedBaselineEntries.push(
      ...toBaselineEntries({
        baseSha: nextBaseSha,
        benchVersion: config.benchVersion,
        modelSpec: config.modelSpec,
        suite,
        observations: unbiased,
      }),
    );
  }

  const writeBaseline = input.putBaselineCache
    ?? (store.putBaselineCache ? (entry: BaselineCacheEntry) => store.putBaselineCache!(entry) : undefined);
  if (writeBaseline) {
    for (const entry of unbiasedBaselineEntries) {
      await writeBaseline(entry);
    }
  }

  // 分舱 Archive 落盘（heldout + ood 明细进 _restricted，低比特摘要进 summaries）
  const blindAuditPaths = await writeBlindAudits({
    archive: input.archive,
    config,
    proposal: winner,
    passedGate: true,
    computeVerdict: statResult.verdict,
    holdoutObservations: holdoutRuns123,
    oodObservations: oodRuns123,
    statResult,
    antiHack,
    calibration,
  });

  // 重置连续失败计数并标记晋级
  if (store.resetFailures) {
    await store.resetFailures(config.experimentId);
  }
  await recordOutcomeStatus(store, config, winner.candidateId, 'approved', statResult.verdict);

  return {
    promoted: true,
    stage: 'approved',
    reason: `候选 ${winner.candidateId} 通过全链路 Tier 0/1/2 统计与盲审门禁（verdict=${statResult.verdict}），已完成无偏基线缓存更新并获准晋级。`,
    winnerCandidateId: winner.candidateId,
    branchesEvaluated: proposals.length,
    branchResults,
    epochBudgetConsumed: true,
    epoch: consumedEpoch,
    earlyStopped: false,
    devGate: winnerDevGate,
    statResult,
    antiHack,
    calibration,
    unbiasedBaselineEntries,
    ...(blindAuditPaths ? { blindAuditPaths } : {}),
    consecutiveFailures: 0,
    stopTriggered: false,
  };
}

// ---------------------------------------------------------------------------
// Epoch 换代跨代锚定对照
// ---------------------------------------------------------------------------

/**
 * 启用新代题库时，对当前 Incumbent 与初始 Baseline_0 在新代题库上做题目级配对对照，
 * 验证跨代净泛化增益并产出/落库 `anchorComparison` 审计结构。
 */
export async function runEpochRolloverAnchor(
  input: EpochRolloverAnchorInput,
): Promise<EpochRolloverAnchorOutcome> {
  const baseline0Cost = computeThreeDimCost(input.baseline0Observations);
  const incumbentCost = computeThreeDimCost(input.incumbentObservations);
  const telemetryAllValid = baseline0Cost.telemetryAllValid && incumbentCost.telemetryAllValid;

  const baseAggs = aggregateByTask(input.baseline0Observations);
  const incAggs = aggregateByTask(input.incumbentObservations);
  const incMap = new Map(incAggs.map(item => [item.taskId, item] as const));

  const deltas: number[] = [];
  for (const baseItem of baseAggs) {
    const incItem = incMap.get(baseItem.taskId);
    if (incItem) deltas.push(incItem.passRate - baseItem.passRate);
  }
  const pairingComplete =
    deltas.length > 0 && deltas.length === baseAggs.length && deltas.length === incAggs.length;

  const bootstrap = pairedClusterBootstrap(deltas, input.bootstrapOptions);
  const baseline0PassRateMean = mean(baseAggs.map(item => item.passRate));
  const incumbentPassRateMean = mean(incAggs.map(item => item.passRate));
  const netGainMean = deltas.length === 0 ? Number.NaN : bootstrap.mean;
  const verifiedNetGeneralization =
    telemetryAllValid &&
    pairingComplete &&
    bootstrap.ciLower > EPS &&
    bootstrap.mean > EPS;

  const comparedAt = (input.now ?? (() => new Date().toISOString()))();
  const anchorComparison: EpochAnchorComparison = {
    newEpochId: input.newEpochId,
    incumbentSha: input.incumbentSha,
    baseline0Sha: input.baseline0Sha,
    pairedTaskCount: deltas.length,
    pairingComplete,
    telemetryAllValid,
    baseline0PassRateMean,
    incumbentPassRateMean,
    netGainMean,
    bootstrap,
    baseline0Cost,
    incumbentCost,
    verifiedNetGeneralization,
    comparedAt,
  };

  let epoch: EpochBudgetRecord | undefined;
  if (input.store?.registerEpoch) {
    epoch = await input.store.registerEpoch(
      input.newEpochId,
      input.manifestSha256,
      input.maxEvals,
      anchorComparison as unknown as Record<string, unknown>,
    );
  }

  return {
    anchorComparison,
    ...(epoch ? { epoch } : {}),
  };
}
