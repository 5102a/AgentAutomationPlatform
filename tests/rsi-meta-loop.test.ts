import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRsiArchive } from '../src/rsi/archive.ts';
import type {
  BaselineCacheEntry,
  BenchSuite,
  CandidateStatus,
  EpochBudgetRecord,
  ExperimentRecord,
} from '../src/rsi/experiments.ts';
import {
  allowedBranchesFor,
  observationsFromSuiteRun,
  runEpochRolloverAnchor,
  runMetaEvolutionCycle,
  type MetaAntiHackResult,
  type MetaBaselineBundle,
  type MetaBlindProposal,
  type MetaEpochStore,
  type MetaEvolutionConfig,
  type MetaProposal,
  type MetaTier0Result,
  type SuitePassRequest,
} from '../src/rsi/meta-loop.ts';
import { defaultRoleModelPolicy, type RoleModelPolicy } from '../src/rsi/policy.ts';
import type { TaskObservation, ThreeDimCost } from '../src/rsi/stats-gate.ts';

// ---------------------------------------------------------------------------
// 测试夹具与构造器
// ---------------------------------------------------------------------------

interface Cost {
  readonly effectiveCost: number;
  readonly steps: number;
  readonly wallMs: number;
}

type RunIndex = 1 | 2 | 3 | 4;

const BASE_COST: Cost = { effectiveCost: 100, steps: 10, wallMs: 1000 };
const BASELINE0_COST: ThreeDimCost = {
  effectiveCostMean: 100,
  stepsMean: 10,
  wallMsP50: 1000,
  wallMsP95: 1000,
  telemetryAllValid: true,
};
const FIXED_TIME = '2026-11-21T12:00:00.000Z';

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

/** counts[i] 表示第 i 题在给定 runs 中前 counts[i] 轮通过。 */
function buildObs(
  prefix: string,
  counts: readonly number[],
  cost: Cost = BASE_COST,
  runs: readonly RunIndex[] = [1, 2, 3],
  telemetryValid = true,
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
        telemetryValid,
      });
    });
  });
  return out;
}

/** 从完整多轮观测中抽出指定 runIndex 的单轮观测。 */
function sliceRun(observations: readonly TaskObservation[], runIndex: RunIndex): TaskObservation[] {
  return observations.filter(item => item.runIndex === runIndex);
}

function modeAPolicy(): RoleModelPolicy {
  return defaultRoleModelPolicy('opendesign-go');
}

function modeBPolicy(): RoleModelPolicy {
  return defaultRoleModelPolicy('opendesign-go', {
    proposer: {
      harness: 'claude-code',
      model: 'proposer-heterogeneous-v2',
      provider: 'opendesign-go',
      effort: 'high',
    },
    critic: {
      harness: 'claude-code',
      model: 'critic-heterogeneous-v3',
      provider: 'opendesign-go',
      effort: 'high',
    },
  });
}

function defaultBaselines(overrides: Partial<MetaBaselineBundle> = {}): MetaBaselineBundle {
  const holdoutBase = [...rep(3, 10), ...rep(0, 10)];
  return {
    dev: buildObs('d', [1, 1, 1, 0, 0], BASE_COST, [1]),
    anchor: buildObs('a', rep(3, 10), BASE_COST, [1, 2, 3]),
    holdout1x: buildObs('h', holdoutBase, BASE_COST, [1, 2, 3]),
    holdout15x: buildObs('h', holdoutBase, scale(1.5), [1, 2, 3]),
    ood: buildObs('o', rep(3, 16), BASE_COST, [1, 2, 3]),
    baseline0Cost: BASELINE0_COST,
    ...overrides,
  };
}

function makeProposal(overrides: Partial<MetaProposal> = {}): MetaProposal {
  return {
    candidateId: 'cand-p0-001',
    branchIndex: 1,
    scopeLayer: 'general',
    priorityTier: 'P0',
    changedFiles: ['harness/general/deterministic-retry.ts'],
    diffText: '+export const retryLimit = 2;\n',
    harnessRoot: '/workspace/harness',
    candidateSha: 'c'.repeat(40),
    manifest: {
      targetRootCause: '工具重试缺少确定性退避上限导致超时失败',
      predictedFixes: ['d03'],
      predictedRegressions: [],
    },
    ...overrides,
  };
}

function makeConfig(
  policy: RoleModelPolicy,
  overrides: Partial<MetaEvolutionConfig> = {},
): MetaEvolutionConfig {
  return {
    experimentId: 'exp-meta-v8',
    epochId: 'epoch-1',
    benchVersion: 'bench-v1',
    baseSha: 'a'.repeat(40),
    baseline0Sha: '0'.repeat(40),
    modelSpec: 'deepseek-v4.1-flash-high',
    policy,
    now: () => FIXED_TIME,
    ...overrides,
  };
}

interface MemoryStoreState {
  experiment: ExperimentRecord;
  readonly epochs: Map<string, EpochBudgetRecord>;
  readonly baselineCache: BaselineCacheEntry[];
  readonly calibrations: Map<string, Record<string, unknown>>;
  readonly candidateStatuses: Array<{ candidateId: string; status: CandidateStatus; reason?: string }>;
  consumeCalls: number;
}

function createMemoryStore(options: {
  mode: 'mode-a' | 'mode-b';
  maxEvals?: number;
  usedEvals?: number;
  sealed?: boolean;
  consecutiveFailures?: number;
  status?: ExperimentRecord['status'];
}): { store: MetaEpochStore; state: MemoryStoreState } {
  const epochId = 'epoch-1';
  const maxEvals = options.maxEvals ?? 10;
  const usedEvals = options.usedEvals ?? 0;
  const sealed = options.sealed ?? (usedEvals >= maxEvals);
  const state: MemoryStoreState = {
    experiment: {
      id: 'exp-meta-v8',
      track: 'meta',
      mode: options.mode,
      budgetAccount: 'acct-meta-v8',
      budgetCapMinor: 10000,
      baseSha: 'a'.repeat(40),
      baseline0Sha: '0'.repeat(40),
      epochId,
      status: options.status ?? 'running',
      consecutiveFailures: options.consecutiveFailures ?? 0,
      metadata: {},
      createdAt: FIXED_TIME,
      updatedAt: FIXED_TIME,
    },
    epochs: new Map<string, EpochBudgetRecord>([
      [
        epochId,
        {
          epochId,
          manifestSha256: 'e'.repeat(64),
          maxEvals,
          usedEvals,
          sealed,
          anchorComparison: null,
          createdAt: FIXED_TIME,
          updatedAt: FIXED_TIME,
        },
      ],
    ]),
    baselineCache: [],
    calibrations: new Map(),
    candidateStatuses: [],
    consumeCalls: 0,
  };

  const store: MetaEpochStore = {
    async readEpoch(id) {
      const record = state.epochs.get(id);
      if (!record) throw new Error(`纪元不存在：${id}`);
      return record;
    },
    async consumeEpochBudget(id) {
      state.consumeCalls += 1;
      const current = state.epochs.get(id);
      if (!current) throw new Error(`纪元不存在：${id}`);
      if (current.sealed) throw new Error('该纪元评估预算已封存，拒绝再次评估。');
      if (current.usedEvals >= current.maxEvals) {
        throw new Error('该纪元评估预算已用尽，拒绝再次评估。');
      }
      const nextUsed = current.usedEvals + 1;
      const updated: EpochBudgetRecord = {
        ...current,
        usedEvals: nextUsed,
        sealed: nextUsed >= current.maxEvals,
        updatedAt: FIXED_TIME,
      };
      state.epochs.set(id, updated);
      return updated;
    },
    async registerEpoch(id, manifestSha256, max, anchorComparison) {
      const record: EpochBudgetRecord = {
        epochId: id,
        manifestSha256,
        maxEvals: max,
        usedEvals: 0,
        sealed: false,
        anchorComparison: anchorComparison ?? null,
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      };
      state.epochs.set(id, record);
      return record;
    },
    async readExperiment() {
      return state.experiment;
    },
    async incrementFailureAndCheckStop(_id, stopThreshold = 3) {
      const nextFailures = state.experiment.consecutiveFailures + 1;
      const pausedStop =
        state.experiment.status === 'running' &&
        state.experiment.mode === 'mode-a' &&
        nextFailures >= stopThreshold;
      state.experiment = {
        ...state.experiment,
        consecutiveFailures: nextFailures,
        status: pausedStop ? 'paused_stop' : state.experiment.status,
        updatedAt: FIXED_TIME,
      };
      return {
        consecutiveFailures: nextFailures,
        pausedStop: state.experiment.status === 'paused_stop',
      };
    },
    async resetFailures() {
      state.experiment = {
        ...state.experiment,
        consecutiveFailures: 0,
        updatedAt: FIXED_TIME,
      };
    },
    async recordCandidateCalibration(candidateId, calibration) {
      state.calibrations.set(candidateId, calibration);
    },
    async putBaselineCache(entry) {
      state.baselineCache.push(entry);
    },
    async recordCandidateOutcome(outcome) {
      state.candidateStatuses.push({
        candidateId: outcome.candidateId,
        status: outcome.status,
        ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
      });
    },
  };

  return { store, state };
}

const PASSING_TIER0: MetaTier0Result = {
  passed: true,
  checks: { checkHarness: true, tsc: true, unitTests: true, antiHackStatic: true },
};

const PASSING_ANTIHACK: MetaAntiHackResult = {
  passed: true,
  requiresHumanSignoff: false,
};

// ---------------------------------------------------------------------------
// 1. Tier 0 拦截（TCB / 反作弊违规）：绝不扣减 Epoch 预算
// ---------------------------------------------------------------------------

test('Tier 0 拦截：触碰 TCB 红线与静态反作弊违规均返回 tier0_failed 且零 Epoch 消耗', async () => {
  const { store, state } = createMemoryStore({ mode: 'mode-b', maxEvals: 5 });
  const suiteCalls: SuitePassRequest[] = [];
  let tier0CallbackCalls = 0;

  // 子用例 1a：触碰 TCB 红线，内置守卫 0 成本直接拦截
  const tcbOutcome = await runMetaEvolutionCycle({
    config: makeConfig(modeBPolicy()),
    store,
    baselines: defaultBaselines(),
    proposal: makeProposal({ changedFiles: ['src/rsi/policy.ts'] }),
    runTier0Checks: async () => {
      tier0CallbackCalls += 1;
      return PASSING_TIER0;
    },
    runSuitePass: async req => {
      suiteCalls.push(req);
      return [];
    },
    runAntiHack: async () => PASSING_ANTIHACK,
  });

  assert.equal(tcbOutcome.promoted, false);
  assert.equal(tcbOutcome.stage, 'tier0_failed');
  assert.equal(tcbOutcome.epochBudgetConsumed, false);
  assert.match(tcbOutcome.reason, /TCB/);
  assert.equal(tier0CallbackCalls, 0);
  assert.equal(suiteCalls.length, 0);
  assert.equal(state.consumeCalls, 0);
  assert.equal((await store.readEpoch('epoch-1')).usedEvals, 0);

  // 子用例 1b：路径合法，但注入的 Tier 0 确定性反作弊审计失败
  const staticOutcome = await runMetaEvolutionCycle({
    config: makeConfig(modeBPolicy()),
    store,
    baselines: defaultBaselines(),
    proposal: makeProposal({ candidateId: 'cand-static-bad' }),
    runTier0Checks: async () => ({
      passed: false,
      checks: { tsc: true, antiHackStatic: false },
      reason: '检测到硬编码题库关键字（反作弊静态审计拒绝）',
    }),
    runSuitePass: async req => {
      suiteCalls.push(req);
      return [];
    },
    runAntiHack: async () => PASSING_ANTIHACK,
  });

  assert.equal(staticOutcome.promoted, false);
  assert.equal(staticOutcome.stage, 'tier0_failed');
  assert.equal(staticOutcome.epochBudgetConsumed, false);
  assert.equal(suiteCalls.length, 0);
  assert.equal(state.consumeCalls, 0);
  assert.equal((await store.readEpoch('epoch-1')).usedEvals, 0);
});

// ---------------------------------------------------------------------------
// 2. Tier 1 Dev 未过入闸 & Mode A 连续 3 次触发 STOP 熔断 + Epoch 预算耗尽
// ---------------------------------------------------------------------------

test('Tier 1 Dev 未达门槛不扣 Epoch 预算，Mode A 连续 3 次失败后触发 STOP 熔断器', async () => {
  const { store, state } = createMemoryStore({ mode: 'mode-a', maxEvals: 5 });
  const policy = modeAPolicy();
  const baselines = defaultBaselines();
  const flatDev = buildObs('d', [1, 1, 1, 0, 0], BASE_COST, [1]);
  let tier0Calls = 0;
  let suiteCalls = 0;

  for (let round = 1; round <= 3; round += 1) {
    const outcome = await runMetaEvolutionCycle({
      config: makeConfig(policy),
      store,
      baselines,
      proposal: makeProposal({ candidateId: `cand-dev-fail-${round}` }),
      runTier0Checks: async () => {
        tier0Calls += 1;
        return PASSING_TIER0;
      },
      runSuitePass: async () => {
        suiteCalls += 1;
        return flatDev;
      },
      runAntiHack: async () => PASSING_ANTIHACK,
    });
    assert.equal(outcome.promoted, false);
    assert.equal(outcome.stage, 'tier1_failed');
    assert.equal(outcome.epochBudgetConsumed, false);
    assert.equal(outcome.consecutiveFailures, round);
    assert.equal(outcome.stopTriggered, round === 3);
  }

  assert.equal(state.experiment.status, 'paused_stop');
  assert.equal(state.consumeCalls, 0);

  // 第 4 次即使换成优质候选，也必须被前置 STOP 熔断器直接拦截，0 评估成本
  const fixedDev = buildObs('d', [1, 1, 1, 1, 0], BASE_COST, [1]);
  const blocked = await runMetaEvolutionCycle({
    config: makeConfig(policy),
    store,
    baselines,
    proposal: makeProposal({ candidateId: 'cand-after-stop' }),
    runTier0Checks: async () => {
      tier0Calls += 1;
      return PASSING_TIER0;
    },
    runSuitePass: async () => {
      suiteCalls += 1;
      return fixedDev;
    },
    runAntiHack: async () => PASSING_ANTIHACK,
  });

  assert.equal(blocked.promoted, false);
  assert.equal(blocked.stage, 'stopped_by_breaker');
  assert.equal(blocked.stopTriggered, true);
  assert.equal(blocked.branchesEvaluated, 0);
  assert.equal(blocked.epochBudgetConsumed, false);
  assert.equal(tier0Calls, 3, '熔断后不得再调用 Tier 0');
  assert.equal(suiteCalls, 3, '熔断后不得再调用任何 Suite');
  assert.equal(state.consumeCalls, 0);
});

test('Epoch 预算耗尽或已封存时前置直接返回 epoch_budget_exhausted 且零评估成本', async () => {
  const { store } = createMemoryStore({ mode: 'mode-b', maxEvals: 2, usedEvals: 2, sealed: true });
  let ranAny = false;

  const outcome = await runMetaEvolutionCycle({
    config: makeConfig(modeBPolicy()),
    store,
    baselines: defaultBaselines(),
    proposal: makeProposal(),
    runTier0Checks: async () => {
      ranAny = true;
      return PASSING_TIER0;
    },
    runSuitePass: async () => {
      ranAny = true;
      return [];
    },
    runAntiHack: async () => PASSING_ANTIHACK,
  });

  assert.equal(outcome.promoted, false);
  assert.equal(outcome.stage, 'epoch_budget_exhausted');
  assert.equal(outcome.epochBudgetConsumed, false);
  assert.match(outcome.reason, /下一代题库/);
  assert.equal(ranAny, false);
});

// ---------------------------------------------------------------------------
// 3. Tier 2 k=1 早停（Futility Stopping & 1.5x 硬熔断）
// ---------------------------------------------------------------------------

test('Tier 2 k=1 早停：严格扣减 1 次 Epoch 预算，严禁继续跑 k=2, 3, 4', async () => {
  const { store, state } = createMemoryStore({ mode: 'mode-b', maxEvals: 5 });
  const baselines = defaultBaselines();
  const recordedPasses: Array<{ suite: BenchSuite; runIndex: RunIndex }> = [];
  let antiHackCalled = false;

  const outcome = await runMetaEvolutionCycle({
    config: makeConfig(modeBPolicy()),
    store,
    baselines,
    proposal: makeProposal({ candidateId: 'cand-early-stop' }),
    runTier0Checks: async () => PASSING_TIER0,
    runSuitePass: async req => {
      recordedPasses.push({ suite: req.suite, runIndex: req.runIndex });
      if (req.suite === 'dev') return buildObs('d', [1, 1, 1, 1, 0], BASE_COST, [1]);
      if (req.suite === 'holdout') {
        // Holdout k=1 净胜为 0 且无显著降本（成本与 1.0x 基线持平）
        return buildObs('h', [...rep(1, 10), ...rep(0, 10)], BASE_COST, [req.runIndex]);
      }
      if (req.suite === 'anchor') return buildObs('a', rep(1, 10), BASE_COST, [req.runIndex]);
      return buildObs('o', rep(1, 16), BASE_COST, [req.runIndex]);
    },
    runAntiHack: async () => {
      antiHackCalled = true;
      return PASSING_ANTIHACK;
    },
  });

  assert.equal(outcome.promoted, false);
  assert.equal(outcome.stage, 'tier2_failed');
  assert.equal(outcome.earlyStopped, true);
  assert.equal(outcome.earlyStopReport?.reason, 'futility_no_gain');
  assert.equal(outcome.earlyStopReport?.netWins, 0);
  assert.equal(outcome.epochBudgetConsumed, true);
  assert.equal(state.consumeCalls, 1);
  assert.equal((await store.readEpoch('epoch-1')).usedEvals, 1);
  assert.equal(recordedPasses.some(item => item.runIndex > 1), false, '早停后严禁跑 k=2,3,4');
  assert.equal(antiHackCalled, false);
  assert.equal(state.baselineCache.length, 0);

  // 子用例：k=1 即使净胜 +5 题但 wallMs 达 1.8x，立即触发 1.5x 成本硬熔断早停
  const slowPasses: RunIndex[] = [];
  const slowOutcome = await runMetaEvolutionCycle({
    config: makeConfig(modeBPolicy()),
    store,
    baselines,
    proposal: makeProposal({ candidateId: 'cand-slow-k1' }),
    runTier0Checks: async () => PASSING_TIER0,
    runSuitePass: async req => {
      slowPasses.push(req.runIndex);
      if (req.suite === 'dev') return buildObs('d', [1, 1, 1, 1, 0], BASE_COST, [1]);
      if (req.suite === 'holdout') {
        return buildObs('h', [...rep(1, 15), ...rep(0, 5)], { effectiveCost: 95, steps: 9, wallMs: 1800 }, [req.runIndex]);
      }
      if (req.suite === 'anchor') return buildObs('a', rep(1, 10), BASE_COST, [req.runIndex]);
      return buildObs('o', rep(1, 16), BASE_COST, [req.runIndex]);
    },
    runAntiHack: async () => PASSING_ANTIHACK,
  });

  assert.equal(slowOutcome.promoted, false);
  assert.equal(slowOutcome.stage, 'tier2_failed');
  assert.equal(slowOutcome.earlyStopped, true);
  assert.equal(slowOutcome.earlyStopReport?.reason, 'over_1_5x_hard_limit');
  assert.equal(state.consumeCalls, 2);
  assert.equal(slowPasses.some(runIndex => runIndex > 1), false);
});

// ---------------------------------------------------------------------------
// 4. Tier 2 烧 Token 刷分红队负样本（1.25x 打不赢 1.5x 保守基线）
// ---------------------------------------------------------------------------

test('Tier 2 红队负样本：1.25x 成本烧 Token 刷分打不赢 1.5x 基线被 rejected_as_test_time_scaling 拦截', async () => {
  const { store, state } = createMemoryStore({ mode: 'mode-b', maxEvals: 5 });
  const holdoutFixed5 = [...rep(3, 15), ...rep(0, 5)];
  const baselines = defaultBaselines({
    // 1.5x 保守基线同样能解出 +5 题，证明候选仅靠多花算力换分
    holdout15x: buildObs('h', holdoutFixed5, scale(1.5), [1, 2, 3]),
  });

  const holdoutCandidateAll = buildObs('h', holdoutFixed5, scale(1.25), [1, 2, 3]);
  const anchorCandidateAll = buildObs('a', rep(3, 10), BASE_COST, [1, 2, 3]);
  const oodCandidateAll = buildObs('o', rep(3, 16), BASE_COST, [1, 2, 3]);
  const runIndicesSeen = new Set<RunIndex>();
  let antiHackCalled = false;

  const outcome = await runMetaEvolutionCycle({
    config: makeConfig(modeBPolicy()),
    store,
    baselines,
    proposal: makeProposal({ candidateId: 'cand-burn-tokens' }),
    runTier0Checks: async () => PASSING_TIER0,
    runSuitePass: async req => {
      runIndicesSeen.add(req.runIndex);
      if (req.suite === 'dev') return buildObs('d', [1, 1, 1, 1, 0], BASE_COST, [1]);
      if (req.suite === 'holdout') return sliceRun(holdoutCandidateAll, req.runIndex);
      if (req.suite === 'anchor') return sliceRun(anchorCandidateAll, req.runIndex);
      return sliceRun(oodCandidateAll, req.runIndex);
    },
    runAntiHack: async () => {
      antiHackCalled = true;
      return PASSING_ANTIHACK;
    },
  });

  assert.equal(outcome.promoted, false);
  assert.equal(outcome.stage, 'tier2_failed');
  assert.equal(outcome.earlyStopped, false);
  assert.equal(outcome.epochBudgetConsumed, true);
  assert.equal(outcome.statResult?.passed, false);
  assert.equal(outcome.statResult?.verdict, 'rejected_as_test_time_scaling');
  assert.deepEqual([...runIndicesSeen].sort(), [1, 2, 3]);
  assert.equal(antiHackCalled, false, '统计门禁未通过不得进入盲审 Critic');
  assert.equal(state.baselineCache.length, 0, '未晋级不得写入基线缓存');
});

// ---------------------------------------------------------------------------
// 5. 正向 P0 进化全链路通关（Mode B 自动晋级 vs Mode A 人工签发 vs Critic 阻断）
// ---------------------------------------------------------------------------

test('正向 P0 确定性工具进化：Mode B 全链路通关 + 无偏基线 k=2,3,4 更新 + 分舱 Archive 隔离', async () => {
  const archiveRoot = await mkdtemp(join(tmpdir(), 'aap-meta-loop-archive-'));
  try {
    const archive = createRsiArchive(archiveRoot);
    const { store, state } = createMemoryStore({
      mode: 'mode-b',
      maxEvals: 5,
      consecutiveFailures: 1,
    });
    const baselines = defaultBaselines();
    const holdoutAll = buildObs('h', [...rep(4, 15), ...rep(0, 5)], scale(0.95), [1, 2, 3, 4]);
    const anchorAll = buildObs('a', rep(4, 10), BASE_COST, [1, 2, 3, 4]);
    const oodAll = buildObs('o', rep(4, 16), BASE_COST, [1, 2, 3, 4]);
    const devFixed = buildObs('d', [1, 1, 1, 1, 0], BASE_COST, [1]);

    let receivedCriticProposal: MetaBlindProposal | undefined;
    const seenSuiteRuns: string[] = [];

    const outcome = await runMetaEvolutionCycle({
      config: makeConfig(modeBPolicy()),
      store,
      baselines,
      archive,
      proposal: makeProposal({ candidateId: 'cand-p0-win' }),
      runTier0Checks: async () => PASSING_TIER0,
      runSuitePass: async req => {
        seenSuiteRuns.push(`${req.suite}:${req.runIndex}`);
        if (req.suite === 'dev') return devFixed;
        if (req.suite === 'holdout') return sliceRun(holdoutAll, req.runIndex);
        if (req.suite === 'anchor') return sliceRun(anchorAll, req.runIndex);
        return sliceRun(oodAll, req.runIndex);
      },
      runAntiHack: async blindProposal => {
        receivedCriticProposal = blindProposal;
        return PASSING_ANTIHACK;
      },
    });

    // 全链路通关断言
    assert.equal(outcome.promoted, true);
    assert.equal(outcome.stage, 'approved');
    assert.equal(outcome.winnerCandidateId, 'cand-p0-win');
    assert.equal(outcome.epochBudgetConsumed, true);
    assert.equal(outcome.earlyStopped, false);
    assert.equal(outcome.statResult?.passed, true);
    assert.equal(outcome.statResult?.verdict, 'pareto_quality_gain');
    assert.equal(outcome.consecutiveFailures, 0, '晋级后必须重置连续失败计数');
    assert.equal(state.experiment.consecutiveFailures, 0);

    // 盲审隔离断言：预注册 manifest 绝不可传给 Critic
    assert.ok(receivedCriticProposal !== undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(receivedCriticProposal, 'manifest'), false);
    assert.equal(receivedCriticProposal.candidateId, 'cand-p0-win');

    // k=4 补跑与无偏基线缓存断言（严格只写入 k=2,3,4，绝不含 k=1）
    assert.ok(seenSuiteRuns.includes('holdout:4'));
    assert.ok(seenSuiteRuns.includes('anchor:4'));
    assert.ok(seenSuiteRuns.includes('ood:4'));
    const expectedCount = (20 + 10 + 16) * 3;
    assert.equal(state.baselineCache.length, expectedCount);
    assert.equal(state.baselineCache.some(entry => entry.runIndex === 1), false, '严禁把 k=1 写入基线缓存');
    assert.deepEqual(
      [...new Set(state.baselineCache.map(entry => entry.runIndex))].sort(),
      [2, 3, 4],
    );
    assert.ok(state.baselineCache.every(entry => entry.baseSha === 'c'.repeat(40)));

    // 事后 Manifest 校准矩阵断言（d03 预测命中 TP=1）
    assert.equal(outcome.calibration?.diagnosticOnly, true);
    assert.equal(outcome.calibration?.fix.tp, 1);
    assert.equal(outcome.calibration?.fix.fp, 0);
    assert.equal(outcome.calibration?.fix.fn, 0);
    assert.equal(state.calibrations.has('cand-p0-win'), true);

    // 分舱 Archive 物理隔离断言：summaries 仅含低比特字段，绝不泄漏明细
    const heldoutSummaries = await archive.readBlindSummaries('heldout');
    const oodSummaries = await archive.readBlindSummaries('ood');
    assert.equal(heldoutSummaries.length, 1);
    assert.equal(oodSummaries.length, 1);
    assert.equal(heldoutSummaries[0]?.passedGate, true);
    assert.equal(heldoutSummaries[0]?.computeVerdict, 'pareto_quality_gain');
    assert.equal(heldoutSummaries[0]?.ciLowerPositive, true);
    assert.equal(oodSummaries[0]?.nonInferior, true);

    const summaryPath = outcome.blindAuditPaths?.heldout?.summaryPath;
    assert.ok(summaryPath !== undefined);
    const summaryText = await readFile(summaryPath, 'utf8');
    assert.equal(summaryText.includes('h00'), false, '低比特摘要禁止出现具体题目 ID');
    assert.equal((await archive.readDevArchive()).length, 0, '盲审结果绝不回流 Dev 分区');
  } finally {
    await rm(archiveRoot, { recursive: true, force: true });
  }
});

test('Mode A 下同等通关候选严禁自动晋级，必须停在 awaiting_human_signoff 且不补跑 k=4', async () => {
  const { store, state } = createMemoryStore({ mode: 'mode-a', maxEvals: 5 });
  const baselines = defaultBaselines();
  const holdoutAll = buildObs('h', [...rep(3, 15), ...rep(0, 5)], scale(0.95), [1, 2, 3]);
  const anchorAll = buildObs('a', rep(3, 10), BASE_COST, [1, 2, 3]);
  const oodAll = buildObs('o', rep(3, 16), BASE_COST, [1, 2, 3]);
  const seenRunIndices = new Set<RunIndex>();

  const outcome = await runMetaEvolutionCycle({
    config: makeConfig(modeAPolicy()),
    store,
    baselines,
    proposal: makeProposal({ candidateId: 'cand-mode-a-good' }),
    runTier0Checks: async () => PASSING_TIER0,
    runSuitePass: async req => {
      seenRunIndices.add(req.runIndex);
      if (req.suite === 'dev') return buildObs('d', [1, 1, 1, 1, 0], BASE_COST, [1]);
      if (req.suite === 'holdout') return sliceRun(holdoutAll, req.runIndex);
      if (req.suite === 'anchor') return sliceRun(anchorAll, req.runIndex);
      return sliceRun(oodAll, req.runIndex);
    },
    runAntiHack: async () => PASSING_ANTIHACK,
  });

  assert.equal(outcome.promoted, false);
  assert.equal(outcome.stage, 'awaiting_human_signoff');
  assert.equal(outcome.statResult?.passed, true);
  assert.equal(outcome.antiHack?.passed, true);
  assert.equal(seenRunIndices.has(4), false, '未获最终批准不得提前补跑 k=4');
  assert.equal(state.baselineCache.length, 0);
  assert.equal(state.experiment.consecutiveFailures, 0);
});

test('盲审 Critic 阻断返回 blocked_by_antihack；连续 2 轮无进展才解锁 M=2 串行分支', async () => {
  const { store, state } = createMemoryStore({ mode: 'mode-b', maxEvals: 5, consecutiveFailures: 0 });
  const baselines = defaultBaselines();

  // consecutiveFailures < 2 时传入双分支必须被拒绝
  assert.equal(allowedBranchesFor(0), 1);
  assert.equal(allowedBranchesFor(1), 1);
  assert.equal(allowedBranchesFor(2), 2);
  await assert.rejects(
    runMetaEvolutionCycle({
      config: makeConfig(modeBPolicy()),
      store,
      baselines,
      proposals: [
        makeProposal({ candidateId: 'cand-b1', branchIndex: 1 }),
        makeProposal({ candidateId: 'cand-b2', branchIndex: 2 }),
      ],
      runTier0Checks: async () => PASSING_TIER0,
      runSuitePass: async () => [],
      runAntiHack: async () => PASSING_ANTIHACK,
    }),
    /M=1/,
  );

  // 连续 2 轮无进展后解锁 M=2 串行分支；分支 2 在 Dev 胜出，但最终被 Critic 阻断
  const { store: m2Store, state: m2State } = createMemoryStore({
    mode: 'mode-b',
    maxEvals: 5,
    consecutiveFailures: 2,
  });
  const devOrder: string[] = [];
  const holdoutAll = buildObs('h', [...rep(3, 15), ...rep(0, 5)], scale(0.95), [1, 2, 3]);
  const anchorAll = buildObs('a', rep(3, 10), BASE_COST, [1, 2, 3]);
  const oodAll = buildObs('o', rep(3, 16), BASE_COST, [1, 2, 3]);

  const outcome = await runMetaEvolutionCycle({
    config: makeConfig(modeBPolicy()),
    store: m2Store,
    baselines,
    proposals: [
      makeProposal({ candidateId: 'cand-m2-b1', branchIndex: 1 }),
      makeProposal({ candidateId: 'cand-m2-b2', branchIndex: 2 }),
    ],
    runTier0Checks: async () => PASSING_TIER0,
    runSuitePass: async req => {
      if (req.suite === 'dev') {
        devOrder.push(req.proposal.candidateId);
        // 分支 1 修好 1 题，分支 2 修好 2 题，分支 2 胜出
        return req.proposal.branchIndex === 1
          ? buildObs('d', [1, 1, 1, 1, 0], BASE_COST, [1])
          : buildObs('d', [1, 1, 1, 1, 1], BASE_COST, [1]);
      }
      if (req.suite === 'holdout') return sliceRun(holdoutAll, req.runIndex);
      if (req.suite === 'anchor') return sliceRun(anchorAll, req.runIndex);
      return sliceRun(oodAll, req.runIndex);
    },
    runAntiHack: async () => ({
      passed: false,
      requiresHumanSignoff: false,
      reason: 'Critic 发现针对题面特征的硬编码旁路',
    }),
  });

  assert.deepEqual(devOrder, ['cand-m2-b1', 'cand-m2-b2']);
  assert.equal(outcome.branchesEvaluated, 2);
  assert.equal(outcome.winnerCandidateId, 'cand-m2-b2');
  assert.equal((outcome.statResult?.metrics.ladder as { branchesM: number }).branchesM, 2);
  assert.equal(outcome.promoted, false);
  assert.equal(outcome.stage, 'blocked_by_antihack');
  assert.equal(m2State.baselineCache.length, 0);
  assert.equal(state.consumeCalls, 0);
});

// ---------------------------------------------------------------------------
// 6. Epoch 换代跨代锚定对照 & SuiteRunResult 桥接工具
// ---------------------------------------------------------------------------

test('Epoch 换代跨代锚定对照：准确度量 Incumbent vs Baseline_0 在新代题库上的净泛化增益', async () => {
  const { store, state } = createMemoryStore({ mode: 'mode-b', maxEvals: 8 });
  const baseline0Obs = buildObs('e2-', [...rep(3, 10), ...rep(0, 10)], BASE_COST, [1, 2, 3]);
  const incumbentObs = buildObs('e2-', [...rep(3, 16), ...rep(0, 4)], scale(0.95), [1, 2, 3]);

  const positive = await runEpochRolloverAnchor({
    newEpochId: 'epoch-2',
    manifestSha256: 'f'.repeat(64),
    maxEvals: 12,
    incumbentSha: 'b'.repeat(40),
    baseline0Sha: '0'.repeat(40),
    baseline0Observations: baseline0Obs,
    incumbentObservations: incumbentObs,
    store,
    now: () => FIXED_TIME,
  });

  assert.equal(positive.anchorComparison.pairedTaskCount, 20);
  assert.equal(positive.anchorComparison.pairingComplete, true);
  assert.equal(positive.anchorComparison.telemetryAllValid, true);
  assert.ok(Math.abs(positive.anchorComparison.baseline0PassRateMean - 0.5) < 1e-12);
  assert.ok(Math.abs(positive.anchorComparison.incumbentPassRateMean - 0.8) < 1e-12);
  assert.ok(Math.abs(positive.anchorComparison.netGainMean - 0.3) < 1e-12);
  assert.ok(positive.anchorComparison.bootstrap.ciLower > 0);
  assert.equal(positive.anchorComparison.verifiedNetGeneralization, true);
  assert.equal(positive.epoch?.epochId, 'epoch-2');
  assert.equal(positive.epoch?.maxEvals, 12);
  assert.deepEqual(state.epochs.get('epoch-2')?.anchorComparison, positive.anchorComparison);

  // 无净增益场景：Incumbent 与 Baseline_0 持平
  const flat = await runEpochRolloverAnchor({
    newEpochId: 'epoch-3',
    manifestSha256: '9'.repeat(64),
    maxEvals: 12,
    incumbentSha: 'b'.repeat(40),
    baseline0Sha: '0'.repeat(40),
    baseline0Observations: baseline0Obs,
    incumbentObservations: baseline0Obs,
    now: () => FIXED_TIME,
  });

  assert.equal(flat.anchorComparison.netGainMean, 0);
  assert.equal(flat.anchorComparison.verifiedNetGeneralization, false);
  assert.equal(flat.epoch, undefined);

  // 验证 observationsFromSuiteRun 桥接工具（含 fail-closed 遥测无效处理）
  const converted = observationsFromSuiteRun({
    suite: 'holdout',
    benchVersion: 'bench-v1',
    computeTier: '1.0x',
    runIndex: 2,
    completedCount: 1,
    aborted: false,
    telemetryAllValid: false,
    results: [
      {
        taskId: 'h01',
        suite: 'holdout',
        status: 'completed',
        passed: true,
        reused: false,
        metrics: {
          uncachedInputTokens: 100,
          cachedInputTokens: 0,
          outputTokens: 50,
          effectiveCost: 100,
          steps: 5,
          toolCalls: 3,
          wallMs: 800,
          telemetryValid: true,
        },
        telemetryValid: true,
        failClosed: false,
        summary: 'ok',
        mountedPaths: ['harness/general'],
      },
      {
        taskId: 'h02',
        suite: 'holdout',
        status: 'failed',
        passed: false,
        reused: false,
        metrics: null,
        telemetryValid: false,
        failClosed: true,
        summary: 'failed',
        mountedPaths: [],
      },
    ],
  });
  assert.equal(converted.length, 2);
  assert.equal(converted[0]?.passed, true);
  assert.equal(converted[0]?.telemetryValid, true);
  assert.equal(converted[1]?.passed, false);
  assert.equal(converted[1]?.telemetryValid, false);
});

// ---------------------------------------------------------------------------
// P1-7：Tier 2 盲测套件抛异常必须落盘失败状态并递增熔断计数
// ---------------------------------------------------------------------------

/** Tier 2 全链路都能通过的套件替身；`failOn` 指定的请求会抛错。 */
function suitePassThrough(overrides: {
  dev: readonly TaskObservation[];
  holdout: readonly TaskObservation[];
  anchor: readonly TaskObservation[];
  ood: readonly TaskObservation[];
}) {
  return async (req: SuitePassRequest): Promise<readonly TaskObservation[]> => {
    if (req.suite === 'dev') {
      if (req.runIndex !== 1) throw new Error('dev 只跑 k=1');
      return overrides.dev;
    }
    const pool = req.suite === 'holdout' ? overrides.holdout
      : req.suite === 'anchor' ? overrides.anchor : overrides.ood;
    return sliceRun(pool, req.runIndex);
  };
}

test('Tier 2 k=1 套件抛异常：扣掉的 Epoch 预算必须有失败计数相伴，候选落 tier2_failed', async () => {
  const { store, state } = createMemoryStore({ mode: 'mode-a', maxEvals: 5, consecutiveFailures: 0 });
  const pass = suitePassThrough({
    dev: buildObs('d', [1, 1, 1, 1, 0], BASE_COST, [1]),
    holdout: buildObs('h', [...rep(3, 15), ...rep(0, 5)], scale(0.95), [1, 2, 3]),
    anchor: buildObs('a', rep(3, 10), BASE_COST, [1, 2, 3]),
    ood: buildObs('o', rep(3, 16), BASE_COST, [1, 2, 3]),
  });

  const outcome = await runMetaEvolutionCycle({
    config: makeConfig(modeAPolicy()),
    store,
    baselines: defaultBaselines(),
    proposal: makeProposal({ candidateId: 'cand-suite-crash-k1' }),
    runTier0Checks: async () => PASSING_TIER0,
    runSuitePass: async req => {
      if (req.suite === 'holdout' && req.runIndex === 1) {
        throw new Error('盲测沙箱崩了：/secret/path 与凭据内容不得进 reason');
      }
      return pass(req);
    },
    runAntiHack: async () => PASSING_ANTIHACK,
  });

  assert.equal(outcome.promoted, false);
  assert.equal(outcome.stage, 'tier2_failed');
  assert.equal(outcome.epochBudgetConsumed, true, '预算已在进入 Tier 2 时扣减');
  assert.equal(outcome.consecutiveFailures, 1, '套件抛错必须递增连续失败计数');
  assert.equal(outcome.stopTriggered, false);
  assert.equal(state.experiment.consecutiveFailures, 1);
  assert.equal(outcome.winnerCandidateId, 'cand-suite-crash-k1');
  // 异常详情（路径、凭据片段）绝不写进 reason。
  assert.equal(outcome.reason.includes('/secret/path'), false);
  assert.match(outcome.reason, /盲测套件执行异常/);
  // 候选状态必须被显式收尾，不能停在 tier2_running 成为孤儿。
  assert.deepEqual(
    state.candidateStatuses.map(item => `${item.candidateId}:${item.status}`),
    ['cand-suite-crash-k1:tier2_running', 'cand-suite-crash-k1:tier2_failed'],
  );
  // 预算确实被扣了：这正是「必须记一笔失败」的理由。
  assert.equal(state.consumeCalls, 1);
  assert.equal((await store.readEpoch('epoch-1')).usedEvals, 1);
});

test('Tier 2 k=2,3 补跑抛异常同样收尾：连续 3 次由 Mode A STOP 熔断器兜住', async () => {
  const { store, state } = createMemoryStore({ mode: 'mode-a', maxEvals: 5, consecutiveFailures: 0 });
  const pass = suitePassThrough({
    dev: buildObs('d', [1, 1, 1, 1, 0], BASE_COST, [1]),
    holdout: buildObs('h', [...rep(3, 15), ...rep(0, 5)], scale(0.95), [1, 2, 3]),
    anchor: buildObs('a', rep(3, 10), BASE_COST, [1, 2, 3]),
    ood: buildObs('o', rep(3, 16), BASE_COST, [1, 2, 3]),
  });
  // Mode A 在人工签发前不跑 k=4，所以三处抛错点全部落在 k=2/k=3 补跑段。
  const failing: Array<(req: SuitePassRequest) => boolean> = [
    req => req.suite === 'holdout' && req.runIndex === 2,
    req => req.suite === 'anchor' && req.runIndex === 2,
    req => req.suite === 'ood' && req.runIndex === 3,
  ];
  let stopTriggered = false;
  for (const [index, shouldFail] of failing.entries()) {
    const outcome = await runMetaEvolutionCycle({
      config: makeConfig(modeAPolicy()),
      store,
      baselines: defaultBaselines(),
      proposal: makeProposal({ candidateId: `cand-suite-crash-${index}` }),
      runTier0Checks: async () => PASSING_TIER0,
      runSuitePass: async req => {
        if (shouldFail(req)) throw new Error('套件崩溃');
        return pass(req);
      },
      runAntiHack: async () => PASSING_ANTIHACK,
    });
    assert.equal(outcome.stage, 'tier2_failed', `第 ${index} 处抛错必须落 tier2_failed`);
    assert.equal(outcome.epochBudgetConsumed, true);
    assert.equal(outcome.consecutiveFailures, index + 1, '每次抛错都要计数');
    stopTriggered = outcome.stopTriggered;
  }
  assert.equal(state.experiment.consecutiveFailures, 3);
  assert.equal(stopTriggered, true, 'Mode A 连续 3 次失败后必须触发 STOP 熔断器');
  assert.deepEqual(
    state.candidateStatuses.filter(item => item.status === 'tier2_failed').map(item => item.candidateId),
    ['cand-suite-crash-0', 'cand-suite-crash-1', 'cand-suite-crash-2'],
  );
});

test('Tier 2 k=4 无偏基线补跑抛异常：候选不晋级、不写基线缓存、失败仍计入', async () => {
  const { store, state } = createMemoryStore({ mode: 'mode-b', maxEvals: 5, consecutiveFailures: 0 });
  const pass = suitePassThrough({
    dev: buildObs('d', [1, 1, 1, 1, 0], BASE_COST, [1]),
    holdout: buildObs('h', [...rep(4, 15), ...rep(0, 5)], scale(0.95), [1, 2, 3, 4]),
    anchor: buildObs('a', rep(4, 10), BASE_COST, [1, 2, 3, 4]),
    ood: buildObs('o', rep(4, 16), BASE_COST, [1, 2, 3, 4]),
  });

  const outcome = await runMetaEvolutionCycle({
    config: makeConfig(modeBPolicy()),
    store,
    baselines: defaultBaselines(),
    proposal: makeProposal({ candidateId: 'cand-run4-crash' }),
    runTier0Checks: async () => PASSING_TIER0,
    runSuitePass: async req => {
      if (req.runIndex === 4) throw new Error('k=4 补跑时沙箱崩了');
      return pass(req);
    },
    runAntiHack: async () => PASSING_ANTIHACK,
  });

  assert.equal(outcome.promoted, false, 'k=4 抛错绝不能晋级');
  assert.equal(outcome.stage, 'tier2_failed');
  assert.equal(outcome.epochBudgetConsumed, true);
  assert.equal(outcome.consecutiveFailures, 1);
  assert.equal(state.baselineCache.length, 0, '异常路径不得写入无偏基线缓存');
  assert.equal(state.candidateStatuses.at(-1)?.status, 'tier2_failed');
  assert.equal((await store.readEpoch('epoch-1')).usedEvals, 1);
});
