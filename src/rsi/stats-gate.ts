/**
 * RSI v7-B 统计门禁：题目级聚类检验、Ladder 自适应阈值、无偏基线更新与
 * 三维离散两档 Compute-Matching。
 *
 * 纯 TypeScript、零第三方依赖、完全确定性：Bootstrap 与置换检验都使用
 * mulberry32 伪随机数（固定种子），任意复验结果逐位一致。所有判定都落成
 * 布尔 `checks` 与完整数值 `metrics`，可直接放进 `ReviewReceipt`。
 * 任何缺失、非有限或不完整的输入一律按 fail-closed 处理。
 */

export interface TaskObservation {
  readonly taskId: string;
  readonly runIndex: 1 | 2 | 3 | 4;
  readonly passed: boolean;
  readonly effectiveCost: number;
  readonly steps: number;
  readonly wallMs: number;
  readonly telemetryValid: boolean;
}

export interface ThreeDimCost {
  readonly effectiveCostMean: number;
  readonly stepsMean: number;
  readonly wallMsP50: number;
  readonly wallMsP95: number;
  readonly telemetryAllValid: boolean;
}

/** 题目级聚合结果。自由度等于题目数 N，而不是 N × k。 */
export interface TaskAggregate {
  readonly taskId: string;
  readonly runs: number;
  readonly passes: number;
  readonly passRate: number;
  readonly effectiveCostMean: number;
  readonly stepsMean: number;
  readonly wallMsMean: number;
}

export interface BootstrapOptions {
  readonly resamples?: number;
  readonly alpha?: number;
  readonly seed?: number;
}

export interface BootstrapResult {
  readonly n: number;
  readonly mean: number;
  readonly ciLower: number;
  readonly ciUpper: number;
  readonly oneSidedLower90: number;
  readonly oneSidedPValue: number;
}

export interface LadderInput {
  readonly branchesM: number;
  readonly epochQueriesT: number;
  readonly sampleSizeN: number;
  readonly constant?: number;
}

export type GateVerdict =
  | 'pareto_quality_gain'
  | 'pareto_cost_reduction'
  | 'beat_1_5x_matched_compute'
  | 'rejected_over_1_5x'
  | 'rejected_as_test_time_scaling'
  | 'rejected_no_significant_gain'
  | 'rejected_telemetry_invalid'
  | 'rejected_sample_size'
  | 'rejected_compute_creep'
  | 'rejected_anchor_unstable'
  | 'rejected_ood_regression';

export interface StatisticalGateInput {
  readonly anchorBaseline: readonly TaskObservation[];
  readonly anchorCandidate: readonly TaskObservation[];
  readonly holdoutBaseline1x: readonly TaskObservation[];
  readonly holdoutBaseline15x: readonly TaskObservation[];
  readonly holdoutCandidate: readonly TaskObservation[];
  readonly oodBaseline: readonly TaskObservation[];
  readonly oodCandidate: readonly TaskObservation[];
  readonly baseline0Cost: ThreeDimCost;
  readonly branchesM: number;
  readonly epochQueriesT: number;
  readonly wallToleranceRatio?: number;
}

export interface StatisticalGateResult {
  readonly passed: boolean;
  readonly verdict: GateVerdict;
  readonly checks: Record<string, boolean>;
  readonly metrics: Record<string, unknown>;
}

export type DevGateVerdict =
  | 'dev_net_fix'
  | 'dev_cost_reduction'
  | 'rejected_dev_regression'
  | 'rejected_dev_no_gain'
  | 'rejected_dev_invalid';

export interface DevGateResult {
  readonly passed: boolean;
  readonly verdict: DevGateVerdict;
  readonly checks: Record<string, boolean>;
  readonly metrics: Record<string, unknown>;
}

export interface ChangeManifest {
  readonly predictedFixes: readonly string[];
  readonly predictedRegressions: readonly string[];
}

export interface ObservedChanges {
  readonly observedFixes: readonly string[];
  readonly observedRegressions: readonly string[];
  /** 评测覆盖的全部题目；缺省时取所有出现过的题目并集。 */
  readonly evaluatedTaskIds?: readonly string[];
}

export interface ConfusionMatrix {
  readonly tp: number;
  readonly fp: number;
  readonly fn: number;
  readonly tn: number;
  readonly precision: number | null;
  readonly recall: number | null;
}

export interface ManifestCalibration {
  readonly fix: ConfusionMatrix;
  readonly regression: ConfusionMatrix;
  /** 仅诊断，不作为拦截门禁。 */
  readonly diagnosticOnly: true;
}

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const EPS = 1e-9;
const DEFAULT_RESAMPLES = 4000;
const DEFAULT_ALPHA = 0.05;
const DEFAULT_SEED = 20261121;
const DEFAULT_LADDER_CONSTANT = 0.08;
const DEFAULT_WALL_TOLERANCE = 0.1;
const HOLDOUT_RUNS: readonly number[] = [1, 2, 3];
const ANCHOR_RUNS: readonly number[] = [1, 2, 3];
const MIN_ANCHOR_N = 10;
const MIN_HOLDOUT_N = 20;
const MIN_OOD_N = 16;
const OOD_MARGIN = 0.05;
const OOD_REGRESSION_P = 0.10;
const ANCHOR_MEAN_DROP = 0.05;
const COST_REDUCTION_NON_INFERIOR = 0.02;
const COST_REDUCTION_RATIO = 0.85;
const DEV_COST_REDUCTION_RATIO = 0.85;
const HARD_RATIO = 1.5;
const ENVELOPE_RATIO = 2.0;

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function quantileSorted(sorted: Float64Array, q: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)));
  return sorted[index] as number;
}

function nearestRank(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)));
  return sorted[rank - 1] as number;
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** a <= b，容许相对 1e-9 的浮点误差；NaN 一律为 false。 */
function lessOrEqual(a: number, b: number): boolean {
  return a <= b + Math.abs(b) * EPS;
}

function ratio(candidate: number, base: number): number {
  if (base > 0) return candidate / base;
  return candidate <= 0 ? 1 : Number.POSITIVE_INFINITY;
}

// ---------------------------------------------------------------------------
// 题目级聚合
// ---------------------------------------------------------------------------

/**
 * 按 taskId 聚合。每道题只产生一个观测（均值通过率与成本均值），因此后续
 * 统计的自由度严格等于题目数 N。同一 (taskId, runIndex) 重复出现视为伪重复，
 * 直接抛错。
 */
export function aggregateByTask(
  observations: readonly TaskObservation[],
  allowedRuns?: readonly number[],
): TaskAggregate[] {
  const allowed = allowedRuns ? new Set<number>(allowedRuns) : undefined;
  const seen = new Set<string>();
  const groups = new Map<string, TaskObservation[]>();
  for (const observation of observations) {
    const key = `${observation.taskId}\u0000${observation.runIndex}`;
    if (seen.has(key)) {
      throw new Error(`题目 ${observation.taskId} 的 runIndex=${observation.runIndex} 重复，拒绝伪重复观测。`);
    }
    seen.add(key);
    if (allowed && !allowed.has(observation.runIndex)) continue;
    const group = groups.get(observation.taskId);
    if (group) group.push(observation);
    else groups.set(observation.taskId, [observation]);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => compareText(left, right))
    .map(([taskId, runs]) => {
      const passes = runs.filter(run => run.passed).length;
      return {
        taskId,
        runs: runs.length,
        passes,
        passRate: passes / runs.length,
        effectiveCostMean: mean(runs.map(run => run.effectiveCost)),
        stepsMean: mean(runs.map(run => run.steps)),
        wallMsMean: mean(runs.map(run => run.wallMs)),
      };
    });
}

/** 三维成本。任一观测遥测无效或数值非法，则 telemetryAllValid 整体为 false。 */
export function computeThreeDimCost(observations: readonly TaskObservation[]): ThreeDimCost {
  const finite = (value: number) => Number.isFinite(value) && value >= 0;
  const telemetryAllValid = observations.length > 0 && observations.every(item =>
    item.telemetryValid === true && finite(item.effectiveCost) &&
    finite(item.steps) && finite(item.wallMs));
  const walls = observations.map(item => item.wallMs).sort((a, b) => a - b);
  return {
    effectiveCostMean: mean(observations.map(item => item.effectiveCost)),
    stepsMean: mean(observations.map(item => item.steps)),
    wallMsP50: nearestRank(walls, 0.5),
    wallMsP95: nearestRank(walls, 0.95),
    telemetryAllValid,
  };
}

// ---------------------------------------------------------------------------
// 配对 Bootstrap
// ---------------------------------------------------------------------------

/**
 * 题目级配对差值上的确定性 Bootstrap。
 * - ciLower/ciUpper：均值的百分位 (1-alpha) 双侧区间，默认 95%。
 * - oneSidedLower90：单侧 90% 置信下界（Bootstrap 均值的 10% 分位）。
 * - oneSidedPValue：符号翻转置换检验下，均值不高于观测值的单侧 p 值
 *   （零假设为配对差值对称于 0；观测均值越低 p 越小）。
 * n = 0 时所有统计量为 NaN，任何比较均为 false，调用方自然 fail-closed。
 */
export function pairedClusterBootstrap(
  deltas: readonly number[],
  options: BootstrapOptions = {},
): BootstrapResult {
  const resamples = options.resamples ?? DEFAULT_RESAMPLES;
  const alpha = options.alpha ?? DEFAULT_ALPHA;
  const seed = options.seed ?? DEFAULT_SEED;
  if (!Number.isSafeInteger(resamples) || resamples < 1) throw new RangeError('resamples 必须是正整数。');
  if (!(alpha > 0 && alpha < 1)) throw new RangeError('alpha 必须在 (0, 1) 内。');
  if (!Number.isSafeInteger(seed)) throw new RangeError('seed 必须是整数。');
  if (deltas.some(value => !Number.isFinite(value))) throw new RangeError('配对差值必须是有限数。');
  const n = deltas.length;
  if (n === 0) {
    return {
      n: 0, mean: Number.NaN, ciLower: Number.NaN, ciUpper: Number.NaN,
      oneSidedLower90: Number.NaN, oneSidedPValue: Number.NaN,
    };
  }
  const observedMean = mean(deltas);

  const bootstrapRandom = mulberry32(seed);
  const means = new Float64Array(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) sum += deltas[Math.floor(bootstrapRandom() * n)] as number;
    means[r] = sum / n;
  }
  means.sort();

  const permutationRandom = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  let atOrBelow = 0;
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      const value = deltas[i] as number;
      sum += permutationRandom() < 0.5 ? -value : value;
    }
    if (sum / n <= observedMean + EPS) atOrBelow += 1;
  }

  return {
    n,
    mean: observedMean,
    ciLower: quantileSorted(means, alpha / 2),
    ciUpper: quantileSorted(means, 1 - alpha / 2),
    oneSidedLower90: quantileSorted(means, 0.10),
    oneSidedPValue: (atOrBelow + 1) / (resamples + 1),
  };
}

// ---------------------------------------------------------------------------
// Ladder 阈值
// ---------------------------------------------------------------------------

/** τ = c · sqrt(ln(max(2, M·T)) / N)，随 M·T 单调收紧。 */
export function ladderThreshold(input: LadderInput): number {
  const constant = input.constant ?? DEFAULT_LADDER_CONSTANT;
  if (!Number.isFinite(input.branchesM) || input.branchesM < 1) throw new RangeError('branchesM 必须 ≥ 1。');
  if (!Number.isFinite(input.epochQueriesT) || input.epochQueriesT < 1) throw new RangeError('epochQueriesT 必须 ≥ 1。');
  if (!Number.isFinite(input.sampleSizeN) || input.sampleSizeN < 1) throw new RangeError('sampleSizeN 必须 ≥ 1。');
  if (!Number.isFinite(constant) || constant <= 0) throw new RangeError('Ladder 常数必须为正。');
  return constant * Math.sqrt(Math.log(Math.max(2, input.branchesM * input.epochQueriesT)) / input.sampleSizeN);
}

// ---------------------------------------------------------------------------
// 无偏基线更新
// ---------------------------------------------------------------------------

/**
 * 只取独立于 k=1 序贯早停筛选轮的 runIndex 2、3、4，避免基线被向上偏置。
 * 任何题目缺少 runIndex=4（或 2、3）都抛错，拒绝更新 rsi_baseline_cache。
 */
export function extractUnbiasedBaseline(
  candidateObservations: readonly TaskObservation[],
): TaskObservation[] {
  if (candidateObservations.length === 0) throw new Error('没有候选观测，拒绝更新基线缓存。');
  const runsByTask = new Map<string, Set<number>>();
  const seen = new Set<string>();
  for (const observation of candidateObservations) {
    const key = `${observation.taskId}\u0000${observation.runIndex}`;
    if (seen.has(key)) {
      throw new Error(`题目 ${observation.taskId} 的 runIndex=${observation.runIndex} 重复，拒绝更新基线缓存。`);
    }
    seen.add(key);
    const runs = runsByTask.get(observation.taskId);
    if (runs) runs.add(observation.runIndex);
    else runsByTask.set(observation.taskId, new Set([observation.runIndex]));
  }
  for (const required of [4, 2, 3]) {
    for (const [taskId, runs] of runsByTask) {
      if (!runs.has(required)) {
        throw new Error(`题目 ${taskId} 缺少 runIndex=${required} 的独立观测，拒绝更新基线缓存。`);
      }
    }
  }
  return candidateObservations.filter(item => item.runIndex >= 2);
}

// ---------------------------------------------------------------------------
// 配对与四层门禁
// ---------------------------------------------------------------------------

interface Pairing {
  readonly deltas: number[];
  readonly complete: boolean;
}

function pairDeltas(base: readonly TaskAggregate[], candidate: readonly TaskAggregate[]): Pairing {
  const candidates = new Map(candidate.map(item => [item.taskId, item] as const));
  const deltas: number[] = [];
  for (const item of base) {
    const other = candidates.get(item.taskId);
    if (other) deltas.push(other.passRate - item.passRate);
  }
  return { deltas, complete: deltas.length === base.length && deltas.length === candidate.length };
}

function inRuns(observations: readonly TaskObservation[], runs: readonly number[]): TaskObservation[] {
  return observations.filter(item => runs.includes(item.runIndex));
}

interface MatchedGain {
  readonly passed: boolean;
  readonly verdict: GateVerdict;
  readonly tier: 'within_1x' | 'between_1x_1_5x' | 'over_1_5x';
}

export function evaluateStatisticalGate(input: StatisticalGateInput): StatisticalGateResult {
  const tolerance = input.wallToleranceRatio ?? DEFAULT_WALL_TOLERANCE;
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new RangeError('wallToleranceRatio 必须是非负有限数。');

  const allSets = [
    input.anchorBaseline, input.anchorCandidate, input.holdoutBaseline1x,
    input.holdoutBaseline15x, input.holdoutCandidate, input.oodBaseline, input.oodCandidate,
  ];
  const telemetryValid = allSets.every(set => computeThreeDimCost(set).telemetryAllValid) &&
    input.baseline0Cost.telemetryAllValid === true;

  // 题目级聚合：Anchor 与 Holdout 只取 runIndex 1..3，OOD 取全部已有轮次。
  const anchorBase = aggregateByTask(input.anchorBaseline, ANCHOR_RUNS);
  const anchorCand = aggregateByTask(input.anchorCandidate, ANCHOR_RUNS);
  const holdoutBase = aggregateByTask(input.holdoutBaseline1x, HOLDOUT_RUNS);
  const holdoutBase15 = aggregateByTask(input.holdoutBaseline15x, HOLDOUT_RUNS);
  const holdoutCand = aggregateByTask(input.holdoutCandidate, HOLDOUT_RUNS);
  const oodBase = aggregateByTask(input.oodBaseline);
  const oodCand = aggregateByTask(input.oodCandidate);

  const anchorPair = pairDeltas(anchorBase, anchorCand);
  const holdoutPair1x = pairDeltas(holdoutBase, holdoutCand);
  const holdoutPair15x = pairDeltas(holdoutBase15, holdoutCand);
  const oodPair = pairDeltas(oodBase, oodCand);

  const anchorN = anchorPair.deltas.length;
  const holdoutN = Math.min(holdoutPair1x.deltas.length, holdoutPair15x.deltas.length);
  const oodN = oodPair.deltas.length;
  const sampleSizesValid =
    anchorPair.complete && holdoutPair1x.complete && holdoutPair15x.complete && oodPair.complete &&
    anchorN >= MIN_ANCHOR_N && holdoutN >= MIN_HOLDOUT_N && oodN >= MIN_OOD_N;

  const anchorStat = pairedClusterBootstrap(anchorPair.deltas);
  const holdoutStat1x = pairedClusterBootstrap(holdoutPair1x.deltas);
  const holdoutStat15x = pairedClusterBootstrap(holdoutPair15x.deltas);
  const oodStat = pairedClusterBootstrap(oodPair.deltas);

  // Anchor：基线 3/3 稳定通过的题，候选 k=3 通过次数不得跌至 ≤ 1；此外均值降幅
  // 不得超过 ANCHOR_MEAN_DROP，且 95% 置信区间不得整体显著为负。
  //
  // Wave 1C（P1-6）：原来的判定是
  //   `anchorStat.ciUpper >= -EPS || anchorStat.mean >= -ANCHOR_MEAN_DROP - EPS`
  // 用的是 `||`。均值恒有 `ciUpper >= mean`，所以只要 `ciUpper >= -EPS` 成立，
  // 第二个条件就永远不起作用；当区间整体为负（`ciUpper < 0`）时，第二个条件又
  // 只要求「均值不太低」。结果是均值跌破 -5%、CI 却恰好贴到 0 的情形被放行——
  // 那正是「锚定题整体退步但还没退到显著」的窗口，也正是锚定要及时拦下的情形。
  // 改成 `&&` 之后两个条件各自独立生效：均值降幅有上限，区间也不能整体为负。
  const anchorCandidates = new Map(anchorCand.map(item => [item.taskId, item] as const));
  const frozenViolations = anchorBase
    .filter(item => item.runs === 3 && item.passes === 3)
    .filter(item => {
      const other = anchorCandidates.get(item.taskId);
      return !other || other.passes <= 1;
    })
    .map(item => item.taskId);
  const anchorStable = anchorPair.complete && frozenViolations.length === 0 &&
    anchorStat.mean >= -ANCHOR_MEAN_DROP - EPS &&
    anchorStat.ciUpper >= -EPS;

  // 随机 OOD：单侧 90% 下界非劣，且不出现显著回归。
  const oodSignificantRegression = oodStat.mean < -OOD_MARGIN - EPS && oodStat.oneSidedPValue < OOD_REGRESSION_P;
  const oodNonInferior = oodPair.complete && oodStat.oneSidedLower90 >= -OOD_MARGIN - EPS &&
    !oodSignificantRegression;

  // 成本：候选、1.0x 基线与 1.5x 基线都只取 Holdout runIndex 1..3。
  const candidateCost = computeThreeDimCost(inRuns(input.holdoutCandidate, HOLDOUT_RUNS));
  const base1xCost = computeThreeDimCost(inRuns(input.holdoutBaseline1x, HOLDOUT_RUNS));
  const base15xCost = computeThreeDimCost(inRuns(input.holdoutBaseline15x, HOLDOUT_RUNS));
  const baseline0 = input.baseline0Cost;
  const wallFactor = 1 + tolerance;

  // 防跨代 Compute Creep：相对 Baseline_0 的累计成本。
  const computeEnvelopeOk =
    lessOrEqual(candidateCost.effectiveCostMean, ENVELOPE_RATIO * baseline0.effectiveCostMean) &&
    lessOrEqual(candidateCost.wallMsP95, ENVELOPE_RATIO * baseline0.wallMsP95 * wallFactor);

  // 三维离散两档 Compute-Matching。
  const ratios = {
    effectiveCost: ratio(candidateCost.effectiveCostMean, base1xCost.effectiveCostMean),
    steps: ratio(candidateCost.stepsMean, base1xCost.stepsMean),
    wallMsP95: ratio(candidateCost.wallMsP95, base1xCost.wallMsP95 * wallFactor),
  };
  const worst = Math.max(ratios.effectiveCost, ratios.steps, ratios.wallMsP95);
  const tier: MatchedGain['tier'] = !Number.isFinite(worst) || worst > HARD_RATIO + EPS
    ? 'over_1_5x'
    : worst <= 1 + EPS ? 'within_1x' : 'between_1x_1_5x';

  const tau = ladderThreshold({
    branchesM: input.branchesM,
    epochQueriesT: input.epochQueriesT,
    sampleSizeN: Math.max(1, holdoutN),
  });
  const strictGain = (stat: BootstrapResult) => stat.ciLower > EPS && stat.mean >= tau - EPS;

  const matched: MatchedGain = ((): MatchedGain => {
    if (tier === 'over_1_5x') return { passed: false, verdict: 'rejected_over_1_5x', tier };
    if (tier === 'within_1x') {
      if (strictGain(holdoutStat1x)) return { passed: true, verdict: 'pareto_quality_gain', tier };
      const costReduction = holdoutStat1x.oneSidedLower90 >= -COST_REDUCTION_NON_INFERIOR - EPS &&
        lessOrEqual(candidateCost.effectiveCostMean, COST_REDUCTION_RATIO * base1xCost.effectiveCostMean) &&
        lessOrEqual(candidateCost.wallMsP50, base1xCost.wallMsP50 * wallFactor);
      if (costReduction) return { passed: true, verdict: 'pareto_cost_reduction', tier };
      return { passed: false, verdict: 'rejected_no_significant_gain', tier };
    }
    return strictGain(holdoutStat15x)
      ? { passed: true, verdict: 'beat_1_5x_matched_compute', tier }
      : { passed: false, verdict: 'rejected_as_test_time_scaling', tier };
  })();

  const checks: Record<string, boolean> = {
    telemetryValid,
    sampleSizesValid,
    anchorStable,
    oodNonInferior,
    computeEnvelopeOk,
    computeMatchedGain: matched.passed,
  };
  const passed = Object.values(checks).every(Boolean);

  let verdict: GateVerdict;
  if (!telemetryValid) verdict = 'rejected_telemetry_invalid';
  else if (!sampleSizesValid) verdict = 'rejected_sample_size';
  else if (!computeEnvelopeOk) verdict = 'rejected_compute_creep';
  else if (!matched.passed) verdict = matched.verdict;
  else if (!anchorStable) verdict = 'rejected_anchor_unstable';
  else if (!oodNonInferior) verdict = 'rejected_ood_regression';
  else verdict = matched.verdict;

  return {
    passed,
    verdict,
    checks,
    metrics: {
      sampleSizes: {
        anchor: anchorN, holdout: holdoutN, ood: oodN,
        minimums: { anchor: MIN_ANCHOR_N, holdout: MIN_HOLDOUT_N, ood: MIN_OOD_N },
        pairingComplete: {
          anchor: anchorPair.complete, holdout1x: holdoutPair1x.complete,
          holdout15x: holdoutPair15x.complete, ood: oodPair.complete,
        },
      },
      ladder: {
        branchesM: input.branchesM, epochQueriesT: input.epochQueriesT,
        sampleSizeN: holdoutN, tau,
      },
      anchor: { ...anchorStat, frozenViolations },
      holdoutVs1x: holdoutStat1x,
      holdoutVs15x: holdoutStat15x,
      ood: { ...oodStat, significantRegression: oodSignificantRegression },
      compute: {
        tier: matched.tier,
        verdict: matched.verdict,
        wallToleranceRatio: tolerance,
        candidate: candidateCost,
        baseline1x: base1xCost,
        baseline15x: base15xCost,
        baseline0,
        ratiosVs1x: ratios,
        envelope: {
          effectiveCostVsBaseline0: ratio(candidateCost.effectiveCostMean, baseline0.effectiveCostMean),
          wallMsP95VsBaseline0: ratio(candidateCost.wallMsP95, baseline0.wallMsP95 * wallFactor),
        },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Tier 1 Dev 入闸
// ---------------------------------------------------------------------------

function classifyTasks(base: readonly TaskAggregate[], candidate: readonly TaskAggregate[]) {
  const candidates = new Map(candidate.map(item => [item.taskId, item] as const));
  const fixed: string[] = [];
  const regressed: string[] = [];
  for (const item of base) {
    const other = candidates.get(item.taskId);
    if (!other) continue;
    const basePassed = item.passRate > 0.5;
    const candidatePassed = other.passRate > 0.5;
    if (!basePassed && candidatePassed) fixed.push(item.taskId);
    if (basePassed && !candidatePassed) regressed.push(item.taskId);
  }
  return { fixed, regressed };
}

/** 由基线与候选观测推导实际修好/回归的题目，供校准矩阵使用。 */
export function observedChangesOf(
  baseline: readonly TaskObservation[],
  candidate: readonly TaskObservation[],
): ObservedChanges {
  const base = aggregateByTask(baseline);
  const { fixed, regressed } = classifyTasks(base, aggregateByTask(candidate));
  return {
    observedFixes: fixed,
    observedRegressions: regressed,
    evaluatedTaskIds: base.map(item => item.taskId),
  };
}

/**
 * Dev 0 回归：任何基线通过的题候选不得失败；且至少净修好 1 道基线失败题，
 * 或通过情况持平且 effectiveCost 降幅 ≥ 15%。题目“通过”指通过率严格过半。
 */
export function evaluateDevGate(
  baselineDev: readonly TaskObservation[],
  candidateDev: readonly TaskObservation[],
): DevGateResult {
  const base = aggregateByTask(baselineDev);
  const candidate = aggregateByTask(candidateDev);
  const pairing = pairDeltas(base, candidate);
  const telemetryValid = computeThreeDimCost(baselineDev).telemetryAllValid &&
    computeThreeDimCost(candidateDev).telemetryAllValid;
  const pairingComplete = base.length > 0 && pairing.complete;
  const { fixed, regressed } = classifyTasks(base, candidate);
  const baseCost = computeThreeDimCost(baselineDev).effectiveCostMean;
  const candidateCost = computeThreeDimCost(candidateDev).effectiveCostMean;
  const costReduced = lessOrEqual(candidateCost, DEV_COST_REDUCTION_RATIO * baseCost);
  const noRegression = pairingComplete && regressed.length === 0;
  const netFix = fixed.length - regressed.length;
  const netFixOrCostReduction = noRegression && (netFix >= 1 || (netFix === 0 && costReduced));

  let verdict: DevGateVerdict;
  if (!telemetryValid || !pairingComplete) verdict = 'rejected_dev_invalid';
  else if (regressed.length > 0) verdict = 'rejected_dev_regression';
  else if (netFix >= 1) verdict = 'dev_net_fix';
  else if (costReduced) verdict = 'dev_cost_reduction';
  else verdict = 'rejected_dev_no_gain';

  const checks: Record<string, boolean> = {
    telemetryValid, pairingComplete, noRegression, netFixOrCostReduction,
  };
  return {
    passed: Object.values(checks).every(Boolean),
    verdict,
    checks,
    metrics: {
      tasks: base.length,
      fixed, regressed, netFix,
      baselineEffectiveCostMean: baseCost,
      candidateEffectiveCostMean: candidateCost,
      costRatio: ratio(candidateCost, baseCost),
    },
  };
}

// ---------------------------------------------------------------------------
// Change Manifest 事后校准矩阵
// ---------------------------------------------------------------------------

function confusion(
  predicted: readonly string[],
  observed: readonly string[],
  universe: ReadonlySet<string>,
): ConfusionMatrix {
  const predictedSet = new Set(predicted);
  const observedSet = new Set(observed);
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (const id of predictedSet) {
    if (observedSet.has(id)) tp += 1;
    else fp += 1;
  }
  for (const id of observedSet) if (!predictedSet.has(id)) fn += 1;
  const tn = universe.size - tp - fp - fn;
  return {
    tp, fp, fn, tn,
    precision: tp + fp === 0 ? null : tp / (tp + fp),
    recall: tp + fn === 0 ? null : tp / (tp + fn),
  };
}

/** 预测 Fix / Regression 对照实际结果的诊断矩阵，不作拦截门禁。 */
export function computeManifestCalibration(
  manifest: ChangeManifest,
  observed: ObservedChanges,
): ManifestCalibration {
  const universe = new Set<string>([
    ...(observed.evaluatedTaskIds ?? []),
    ...manifest.predictedFixes, ...manifest.predictedRegressions,
    ...observed.observedFixes, ...observed.observedRegressions,
  ]);
  return {
    fix: confusion(manifest.predictedFixes, observed.observedFixes, universe),
    regression: confusion(manifest.predictedRegressions, observed.observedRegressions, universe),
    diagnosticOnly: true,
  };
}
