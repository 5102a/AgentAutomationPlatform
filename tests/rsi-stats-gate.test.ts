import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregateByTask,
  computeManifestCalibration,
  computeThreeDimCost,
  evaluateDevGate,
  evaluateStatisticalGate,
  extractUnbiasedBaseline,
  ladderThreshold,
  observedChangesOf,
  pairedClusterBootstrap,
  type StatisticalGateInput,
  type TaskObservation,
  type ThreeDimCost,
} from '../src/rsi/stats-gate.ts';

interface Cost { readonly effectiveCost: number; readonly steps: number; readonly wallMs: number }
type Run = 1 | 2 | 3 | 4;

const BASE_COST: Cost = { effectiveCost: 100, steps: 10, wallMs: 1000 };

function scale(factor: number): Cost {
  return {
    effectiveCost: BASE_COST.effectiveCost * factor,
    steps: BASE_COST.steps * factor,
    wallMs: BASE_COST.wallMs * factor,
  };
}

function rep(value: number, count: number): number[] {
  return Array<number>(count).fill(value);
}

/** counts[i] 表示第 i 题在给定轮次中前 counts[i] 轮通过。 */
function build(
  prefix: string,
  counts: readonly number[],
  cost: Cost = BASE_COST,
  runs: readonly Run[] = [1, 2, 3],
): TaskObservation[] {
  const out: TaskObservation[] = [];
  counts.forEach((count, index) => {
    runs.forEach((runIndex, position) => {
      out.push({
        taskId: `${prefix}${String(index).padStart(2, '0')}`,
        runIndex,
        passed: position < count,
        effectiveCost: cost.effectiveCost,
        steps: cost.steps,
        wallMs: cost.wallMs,
        telemetryValid: true,
      });
    });
  });
  return out;
}

const HOLDOUT_BASE = [...rep(3, 10), ...rep(0, 10)];
const HOLDOUT_FIXED5 = [...rep(3, 15), ...rep(0, 5)];
const BASELINE0: ThreeDimCost = {
  effectiveCostMean: 100, stepsMean: 10, wallMsP50: 1000, wallMsP95: 1000, telemetryAllValid: true,
};

function gateInput(over: Partial<StatisticalGateInput> = {}): StatisticalGateInput {
  return {
    anchorBaseline: build('a', rep(3, 10)),
    anchorCandidate: build('a', rep(3, 10)),
    holdoutBaseline1x: build('h', HOLDOUT_BASE),
    holdoutBaseline15x: build('h', HOLDOUT_BASE, scale(1.5)),
    holdoutCandidate: build('h', HOLDOUT_FIXED5),
    oodBaseline: build('o', rep(3, 16)),
    oodCandidate: build('o', rep(3, 16)),
    baseline0Cost: BASELINE0,
    branchesM: 1,
    epochQueriesT: 1,
    ...over,
  };
}

test('题目级聚合：自由度等于题目数而不是 N×k', () => {
  const observations = build('h', rep(2, 20));
  assert.equal(observations.length, 60);
  const aggregates = aggregateByTask(observations);
  assert.equal(aggregates.length, 20);
  assert.ok(aggregates.every(item => item.runs === 3 && item.passes === 2));
  assert.ok(aggregates.every(item => Math.abs(item.passRate - 2 / 3) < 1e-12));
  // allowedRuns 过滤后仍是 20 道题。
  assert.equal(aggregateByTask(build('h', rep(3, 20), BASE_COST, [1, 2, 3, 4]), [1, 2, 3]).length, 20);
  assert.equal(aggregateByTask(build('h', rep(3, 20), BASE_COST, [1, 2, 3, 4]), [4])[0]?.runs, 1);
  // 同题同轮重复是伪重复，直接拒绝。
  assert.throws(() => aggregateByTask([...observations, ...observations]), /重复/);
});

test('三维成本：均值、分位与 telemetry fail-closed', () => {
  const observations: TaskObservation[] = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]
    .map((wallMs, index) => ({
      taskId: `t${index}`, runIndex: 1 as Run, passed: true,
      effectiveCost: wallMs / 10, steps: 5, wallMs, telemetryValid: true,
    }));
  const cost = computeThreeDimCost(observations);
  assert.equal(cost.effectiveCostMean, 55);
  assert.equal(cost.stepsMean, 5);
  assert.equal(cost.wallMsP50, 500);
  assert.equal(cost.wallMsP95, 1000);
  assert.equal(cost.telemetryAllValid, true);
  const broken = observations.map((item, index) => index === 3 ? { ...item, telemetryValid: false } : item);
  assert.equal(computeThreeDimCost(broken).telemetryAllValid, false);
  assert.equal(computeThreeDimCost([]).telemetryAllValid, false);
});

test('配对 Bootstrap 完全确定性，且尊重默认种子', () => {
  const deltas = [...rep(0, 15), 1 / 3, 1 / 3, -1 / 3, 1, 0];
  const first = pairedClusterBootstrap(deltas);
  assert.deepEqual(pairedClusterBootstrap(deltas), first);
  assert.deepEqual(pairedClusterBootstrap(deltas, { seed: 20261121, resamples: 4000 }), first);
  assert.equal(first.n, 20);
  assert.ok(Math.abs(first.mean - (1 / 3 + 1 / 3 - 1 / 3 + 1) / 20) < 1e-12);
  assert.ok(first.ciLower <= first.mean + 1e-12 && first.mean <= first.ciUpper + 1e-12);
  // 常数差值：区间退化为该常数；一致下降的单侧 p 极小。
  const constant = pairedClusterBootstrap(rep(-0.2, 20));
  assert.ok(Math.abs(constant.ciLower + 0.2) < 1e-12 && Math.abs(constant.ciUpper + 0.2) < 1e-12);
  assert.ok(constant.oneSidedPValue < 0.01);
  // 全零：无证据，p = 1。
  assert.equal(pairedClusterBootstrap(rep(0, 20)).oneSidedPValue, 1);
  // 空输入 fail-closed。
  const empty = pairedClusterBootstrap([]);
  assert.equal(empty.n, 0);
  assert.ok(!(empty.oneSidedLower90 >= -1));
});

test('N=20,k=3：1 题微小噪声被 95% CI 与 Ladder 拒绝，稳定净提升 +5 题通过', () => {
  const noisy = evaluateStatisticalGate(gateInput({
    holdoutCandidate: build('h', [...rep(3, 10), 1, ...rep(0, 9)]),
  }));
  assert.equal(noisy.passed, false);
  assert.equal(noisy.checks.computeMatchedGain, false);
  assert.equal(noisy.verdict, 'rejected_no_significant_gain');
  const holdout1x = noisy.metrics.holdoutVs1x as { ciLower: number; n: number };
  assert.equal(holdout1x.n, 20);
  assert.ok(holdout1x.ciLower <= 1e-12);

  const stable = evaluateStatisticalGate(gateInput());
  assert.equal(stable.passed, true);
  assert.equal(stable.verdict, 'pareto_quality_gain');
  assert.deepEqual(stable.checks, {
    telemetryValid: true,
    sampleSizesValid: true,
    anchorStable: true,
    oodNonInferior: true,
    computeEnvelopeOk: true,
    computeMatchedGain: true,
  });
  assert.ok((stable.metrics.holdoutVs1x as { ciLower: number }).ciLower > 0);
  // 同输入重复评估逐位一致。
  assert.deepEqual(evaluateStatisticalGate(gateInput()), stable);
});

test('Ladder：CI 下界为正但均差低于 τ(M,T,N) 时被收紧的阶梯拒绝', () => {
  const small = {
    holdoutBaseline1x: build('h', [...rep(3, 10), 2, 2, 2, 2, ...rep(0, 6)]),
    holdoutBaseline15x: build('h', [...rep(3, 10), 2, 2, 2, 2, ...rep(0, 6)], scale(1.5)),
    holdoutCandidate: build('h', [...rep(3, 10), 3, 3, 3, 3, ...rep(0, 6)]),
  };
  const loose = evaluateStatisticalGate(gateInput({ ...small, branchesM: 1, epochQueriesT: 1 }));
  assert.equal(loose.passed, true);
  assert.equal(loose.verdict, 'pareto_quality_gain');
  const tight = evaluateStatisticalGate(gateInput({ ...small, branchesM: 100000, epochQueriesT: 100000 }));
  assert.equal(tight.passed, false);
  assert.equal(tight.checks.computeMatchedGain, false);
  assert.ok((tight.metrics.holdoutVs1x as { ciLower: number }).ciLower > 0);
  assert.ok((tight.metrics.ladder as { tau: number }).tau > 0.0667);
});

test('OOD 非劣效无死锁：N=16 无害波动通过，真实退化被拦截', () => {
  const harmless = evaluateStatisticalGate(gateInput({
    oodBaseline: build('o', [3, 2, ...rep(3, 14)]),
    oodCandidate: build('o', [2, 3, ...rep(3, 14)]),
  }));
  assert.equal(harmless.checks.oodNonInferior, true);
  assert.equal(harmless.passed, true);

  const degraded = evaluateStatisticalGate(gateInput({
    oodBaseline: build('o', rep(3, 16)),
    oodCandidate: build('o', [2, 2, 2, 2, ...rep(3, 12)]),
  }));
  assert.equal(degraded.checks.oodNonInferior, false);
  assert.equal(degraded.passed, false);
  assert.equal(degraded.verdict, 'rejected_ood_regression');
  const ood = degraded.metrics.ood as { mean: number; oneSidedLower90: number; significantRegression: boolean };
  assert.ok(ood.mean < -0.08);
  assert.ok(ood.oneSidedLower90 < -0.05);
  assert.equal(ood.significantRegression, true);
});

test('LLM Frozen Anchor：3/3 稳定题跌至 1/3 立即拒绝，2/3 不触发', () => {
  const collapsed = evaluateStatisticalGate(gateInput({
    anchorCandidate: build('a', [1, ...rep(3, 9)]),
  }));
  assert.equal(collapsed.checks.anchorStable, false);
  assert.equal(collapsed.passed, false);
  assert.equal(collapsed.verdict, 'rejected_anchor_unstable');
  assert.deepEqual((collapsed.metrics.anchor as { frozenViolations: string[] }).frozenViolations, ['a00']);

  const mild = evaluateStatisticalGate(gateInput({
    anchorCandidate: build('a', [2, ...rep(3, 9)]),
  }));
  assert.equal(mild.checks.anchorStable, true);
  assert.equal(mild.passed, true);
});

/* ------------------------------------------ P1-6：anchorStable 不再是近乎恒真 */

// 构造一个「基线 10 题全部 3/3、候选里每道题少通过几次」的 anchor 观测。
// count 表示候选每题在前 count 轮通过。
function anchorDips(counts: readonly number[]): TaskObservation[] {
  return build('a', counts);
}

test('anchorStable 负例①：均值跌破 -5%（CI 上界仍贴 0）必须 rejected_anchor_unstable', () => {
  // 10 道题里有 2 道从 3/3 掉到 2/3：均值 -0.0667（跌破 -5%），
  // 95% CI = [-0.1667, 0]，ciUpper 恰好 >= 0。
  // 旧实现是 `ciUpper >= -EPS || mean >= -0.05`：`||` 左侧成立，直接放行。
  const result = evaluateStatisticalGate(gateInput({
    anchorCandidate: anchorDips([2, 2, ...rep(3, 8)]),
  }));
  const anchor = result.metrics.anchor as { mean: number; ciUpper: number; frozenViolations: string[] };
  // 先证明这条用例确实落在「旧实现会放行、新实现必须拒绝」的窗口里。
  assert.ok(anchor.mean < -0.05 - 1e-12, `期望均值跌破 -5%，实际 ${anchor.mean}`);
  assert.ok(anchor.ciUpper >= 0, `期望 CI 上界贴 0，实际 ${anchor.ciUpper}`);
  assert.deepEqual(anchor.frozenViolations, [], '没有造成冻结违规');
  assert.equal(result.checks.anchorStable, false);
  assert.equal(result.passed, false);
  assert.equal(result.verdict, 'rejected_anchor_unstable');
});

test('anchorStable 负例②：均值 -0.08 且 CI 全负、无冻结违规必须 rejected_anchor_unstable', () => {
  // 20 道题里有 6 道从 3/3 掉到 2/3：均值 = 6 × (-1/3) / 20 = -0.1；
  // 换成 24 道掉 5 道 → -0.0694。这里用 25 题掉 6 题得到恰好 -0.08，
  // 95% CI = [-0.1333, -0.0267]，整体为负。
  const counts = [...rep(3, 19), ...rep(2, 6)];
  const result = evaluateStatisticalGate(gateInput({
    anchorBaseline: build('a', rep(3, 25)),
    anchorCandidate: build('a', counts),
  }));
  const anchor = result.metrics.anchor as { mean: number; ciLower: number; ciUpper: number; frozenViolations: string[] };
  assert.ok(Math.abs(anchor.mean - -0.08) < 1e-12, `期望均值 -0.08，实际 ${anchor.mean}`);
  assert.ok(anchor.ciUpper < 0, `期望 CI 全负，实际上界 ${anchor.ciUpper}`);
  assert.ok(anchor.ciLower < -0.05, `期望 CI 下界也越过 -5%，实际 ${anchor.ciLower}`);
  assert.deepEqual(anchor.frozenViolations, [], '没有造成冻结违规');
  assert.equal(result.checks.anchorStable, false);
  assert.equal(result.passed, false);
  assert.equal(result.verdict, 'rejected_anchor_unstable');
});

test('anchorStable 正例：小幅波动（均值与 CI 都在 -5% 以内）仍然放行', () => {
  // 40 道题里 1 道掉 1/3：均值 -0.0083，CI 上界 0、下界约 -0.025，两端都在容差内。
  const result = evaluateStatisticalGate(gateInput({
    anchorBaseline: build('a', rep(3, 40)),
    anchorCandidate: build('a', [...rep(3, 39), 2]),
  }));
  const anchor = result.metrics.anchor as { mean: number; ciLower: number };
  assert.ok(anchor.mean > -0.05 - 1e-12);
  assert.ok(anchor.ciLower >= -0.05 - 1e-9, `下界不应跌破 -5%，实际 ${anchor.ciLower}`);
  assert.equal(result.checks.anchorStable, true);
  assert.equal(result.passed, true);
});

test('Compute-Matching：成本 ≤1.0x 且显著涨点 → pareto_quality_gain', () => {
  const result = evaluateStatisticalGate(gateInput({
    holdoutCandidate: build('h', HOLDOUT_FIXED5, scale(0.95)),
  }));
  assert.equal(result.passed, true);
  assert.equal(result.verdict, 'pareto_quality_gain');
});

test('Compute-Matching：等价降本 → pareto_cost_reduction，降本不足被拒', () => {
  const reduced = evaluateStatisticalGate(gateInput({
    holdoutCandidate: build('h', HOLDOUT_BASE, { effectiveCost: 80, steps: 10, wallMs: 1000 }),
  }));
  assert.equal(reduced.passed, true);
  assert.equal(reduced.verdict, 'pareto_cost_reduction');
  const insufficient = evaluateStatisticalGate(gateInput({
    holdoutCandidate: build('h', HOLDOUT_BASE, { effectiveCost: 90, steps: 10, wallMs: 1000 }),
  }));
  assert.equal(insufficient.passed, false);
  assert.equal(insufficient.verdict, 'rejected_no_significant_gain');
});

test('Compute-Matching：1.25x 成本未打赢 1.5x 保守基线 → rejected_as_test_time_scaling', () => {
  const result = evaluateStatisticalGate(gateInput({
    holdoutBaseline15x: build('h', HOLDOUT_FIXED5, scale(1.5)),
    holdoutCandidate: build('h', HOLDOUT_FIXED5, scale(1.25)),
  }));
  assert.equal(result.passed, false);
  assert.equal(result.verdict, 'rejected_as_test_time_scaling');
  assert.equal(result.checks.computeMatchedGain, false);
  assert.equal((result.metrics.compute as { tier: string }).tier, 'between_1x_1_5x');
});

test('Compute-Matching：1.25x 成本显著打赢 1.5x 保守基线 → beat_1_5x_matched_compute', () => {
  const result = evaluateStatisticalGate(gateInput({
    holdoutCandidate: build('h', HOLDOUT_FIXED5, scale(1.25)),
  }));
  assert.equal(result.passed, true);
  assert.equal(result.verdict, 'beat_1_5x_matched_compute');
  assert.ok((result.metrics.holdoutVs15x as { ciLower: number }).ciLower > 0);
});

test('Compute-Matching：慢工具把 wallMsP95 拖到 1.8x（Token 仅 0.9x）被 1.5x 硬熔断', () => {
  const result = evaluateStatisticalGate(gateInput({
    holdoutCandidate: build('h', HOLDOUT_FIXED5, { effectiveCost: 90, steps: 9, wallMs: 1800 }),
  }));
  assert.equal(result.passed, false);
  assert.equal(result.verdict, 'rejected_over_1_5x');
  assert.equal(result.checks.computeMatchedGain, false);
  assert.equal(result.checks.computeEnvelopeOk, true);
  assert.equal((result.metrics.compute as { tier: string }).tier, 'over_1_5x');
});

test('Compute Creep：相对 Baseline_0 累计成本 2.1x → computeEnvelopeOk=false', () => {
  const result = evaluateStatisticalGate(gateInput({
    holdoutBaseline1x: build('h', HOLDOUT_BASE, scale(1.5)),
    holdoutBaseline15x: build('h', HOLDOUT_BASE, scale(2.25)),
    holdoutCandidate: build('h', HOLDOUT_FIXED5, scale(2.1)),
  }));
  assert.equal(result.checks.computeEnvelopeOk, false);
  assert.equal(result.passed, false);
  assert.equal(result.verdict, 'rejected_compute_creep');
  // 逐代累计 2.0x 以内仍然放行。
  const within = evaluateStatisticalGate(gateInput({
    holdoutBaseline1x: build('h', HOLDOUT_BASE, scale(1.5)),
    holdoutBaseline15x: build('h', HOLDOUT_BASE, scale(2.25)),
    holdoutCandidate: build('h', HOLDOUT_FIXED5, scale(1.9)),
  }));
  assert.equal(within.checks.computeEnvelopeOk, true);
});

test('遥测缺失 fail-closed：任一观测 telemetryValid=false 即拦截', () => {
  const candidate = build('h', HOLDOUT_FIXED5).map((item, index) =>
    index === 0 ? { ...item, telemetryValid: false } : item);
  const result = evaluateStatisticalGate(gateInput({ holdoutCandidate: candidate }));
  assert.equal(result.checks.telemetryValid, false);
  assert.equal(result.passed, false);
  assert.equal(result.verdict, 'rejected_telemetry_invalid');

  const anchor = build('a', rep(3, 10)).map((item, index) =>
    index === 5 ? { ...item, telemetryValid: false } : item);
  assert.equal(evaluateStatisticalGate(gateInput({ anchorBaseline: anchor })).checks.telemetryValid, false);
  assert.equal(
    evaluateStatisticalGate(gateInput({ baseline0Cost: { ...BASELINE0, telemetryAllValid: false } }))
      .checks.telemetryValid,
    false,
  );
});

test('样本量与配对完整性：不足或缺题 fail-closed', () => {
  const tooSmall = evaluateStatisticalGate(gateInput({
    holdoutBaseline1x: build('h', HOLDOUT_BASE.slice(0, 19)),
    holdoutBaseline15x: build('h', HOLDOUT_BASE.slice(0, 19), scale(1.5)),
    holdoutCandidate: build('h', HOLDOUT_FIXED5.slice(0, 19)),
  }));
  assert.equal(tooSmall.checks.sampleSizesValid, false);
  assert.equal(tooSmall.passed, false);
  assert.equal(tooSmall.verdict, 'rejected_sample_size');

  const ood15 = evaluateStatisticalGate(gateInput({
    oodBaseline: build('o', rep(3, 15)),
    oodCandidate: build('o', rep(3, 15)),
  }));
  assert.equal(ood15.checks.sampleSizesValid, false);

  // 候选悄悄丢掉一道失败题：配对不完整，视为无效。
  const dropped = evaluateStatisticalGate(gateInput({
    holdoutCandidate: build('h', HOLDOUT_FIXED5).filter(item => item.taskId !== 'h19'),
  }));
  assert.equal(dropped.checks.sampleSizesValid, false);
  assert.equal(dropped.passed, false);
});

test('无偏基线更新：剔除 runIndex=1，只返回 2、3、4，缺 k=4 抛错', () => {
  const full = build('t', [4, 3, 2], BASE_COST, [1, 2, 3, 4]);
  const result = extractUnbiasedBaseline(full);
  assert.equal(result.length, 9);
  assert.ok(result.every(item => item.runIndex !== 1));
  assert.deepEqual([...new Set(result.map(item => item.runIndex))].sort(), [2, 3, 4]);

  const missing4 = full.filter(item => !(item.taskId === 't01' && item.runIndex === 4));
  assert.throws(() => extractUnbiasedBaseline(missing4), /runIndex=4/);
  const missing2 = full.filter(item => !(item.taskId === 't02' && item.runIndex === 2));
  assert.throws(() => extractUnbiasedBaseline(missing2), /runIndex=2/);
  assert.throws(() => extractUnbiasedBaseline(build('t', [3], BASE_COST, [1, 2, 3])), /runIndex=4/);
  assert.throws(() => extractUnbiasedBaseline([]), /拒绝更新/);
});

test('Ladder 阈值随 M·T 单调递增并随 N 收紧', () => {
  const tau = (m: number, t: number, n = 20) =>
    ladderThreshold({ branchesM: m, epochQueriesT: t, sampleSizeN: n });
  assert.ok(Math.abs(tau(1, 1) - 0.08 * Math.sqrt(Math.log(2) / 20)) < 1e-12);
  assert.ok(tau(1, 1) > 0 && tau(1, 1) < 0.02);
  assert.equal(tau(1, 1), tau(2, 1));
  const steps = [2, 4, 8, 16, 64, 1024, 1_000_000].map(product => tau(product, 1));
  for (let i = 1; i < steps.length; i += 1) {
    assert.ok((steps[i] as number) > (steps[i - 1] as number));
  }
  assert.ok(tau(4, 8) > tau(2, 8) && tau(4, 8) > tau(4, 4));
  assert.ok(tau(4, 8, 40) < tau(4, 8, 20));
  assert.equal(ladderThreshold({ branchesM: 1, epochQueriesT: 1, sampleSizeN: 20, constant: 0.16 }), 2 * tau(1, 1));
  assert.throws(() => tau(0, 1), RangeError);
  assert.throws(() => tau(1, 1, 0), RangeError);
});

test('Tier 1 Dev 入闸：0 回归且净修好，或持平降本 ≥15%', () => {
  const baseline = build('d', [1, 1, 1, 0, 0], BASE_COST, [1]);
  const fixes = evaluateDevGate(baseline, build('d', [1, 1, 1, 1, 0], BASE_COST, [1]));
  assert.equal(fixes.passed, true);
  assert.equal(fixes.verdict, 'dev_net_fix');

  const regress = evaluateDevGate(baseline, build('d', [0, 1, 1, 1, 1], BASE_COST, [1]));
  assert.equal(regress.passed, false);
  assert.equal(regress.verdict, 'rejected_dev_regression');
  assert.deepEqual((regress.metrics.regressed as string[]), ['d00']);

  const cheaper = evaluateDevGate(baseline, build('d', [1, 1, 1, 0, 0], { effectiveCost: 85, steps: 10, wallMs: 1000 }, [1]));
  assert.equal(cheaper.passed, true);
  assert.equal(cheaper.verdict, 'dev_cost_reduction');

  const flat = evaluateDevGate(baseline, build('d', [1, 1, 1, 0, 0], { effectiveCost: 90, steps: 10, wallMs: 1000 }, [1]));
  assert.equal(flat.passed, false);
  assert.equal(flat.verdict, 'rejected_dev_no_gain');

  const invalid = evaluateDevGate(baseline, build('d', [1, 1, 1, 1], BASE_COST, [1]));
  assert.equal(invalid.verdict, 'rejected_dev_invalid');
});

test('Change Manifest 校准矩阵：TP/FP/FN/TN 与 Precision/Recall 准确', () => {
  const evaluatedTaskIds = Array.from({ length: 10 }, (_, index) => `t${index}`);
  const calibration = computeManifestCalibration(
    { predictedFixes: ['t0', 't1', 't2'], predictedRegressions: ['t5'] },
    { observedFixes: ['t0', 't1', 't3'], observedRegressions: [], evaluatedTaskIds },
  );
  assert.equal(calibration.diagnosticOnly, true);
  assert.deepEqual(
    { tp: calibration.fix.tp, fp: calibration.fix.fp, fn: calibration.fix.fn, tn: calibration.fix.tn },
    { tp: 2, fp: 1, fn: 1, tn: 6 },
  );
  assert.ok(Math.abs((calibration.fix.precision as number) - 2 / 3) < 1e-12);
  assert.ok(Math.abs((calibration.fix.recall as number) - 2 / 3) < 1e-12);
  assert.deepEqual(
    { tp: calibration.regression.tp, fp: calibration.regression.fp, fn: calibration.regression.fn, tn: calibration.regression.tn },
    { tp: 0, fp: 1, fn: 0, tn: 9 },
  );
  assert.equal(calibration.regression.precision, 0);
  assert.equal(calibration.regression.recall, null);

  // 由真实观测推导实际 Fix/Regression，再与预测对照。
  const base = build('t', [3, 3, 0, 0], BASE_COST, [1, 2, 3]);
  const candidate = build('t', [0, 3, 3, 0], BASE_COST, [1, 2, 3]);
  const observed = observedChangesOf(base, candidate);
  assert.deepEqual(observed.observedFixes, ['t02']);
  assert.deepEqual(observed.observedRegressions, ['t00']);
  const derived = computeManifestCalibration(
    { predictedFixes: ['t02', 't03'], predictedRegressions: ['t00'] },
    observed,
  );
  assert.deepEqual(
    { tp: derived.fix.tp, fp: derived.fix.fp, fn: derived.fix.fn, tn: derived.fix.tn },
    { tp: 1, fp: 1, fn: 0, tn: 2 },
  );
  assert.equal(derived.regression.precision, 1);
  assert.equal(derived.regression.recall, 1);
});
