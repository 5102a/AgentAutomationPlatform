import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../src/postgres/migrate.ts';
import { isTcbProtected } from '../src/rsi/policy.ts';
import {
  EVALUATION_SUPPORTED_TRACKS,
  OPTIMIZER_EVIDENCE_DIGEST_PATTERN,
  OPTIMIZER_MAX_TRACK_WEIGHT,
  OPTIMIZER_STOP_THRESHOLD_BASELINE,
  OPTIMIZER_STOP_THRESHOLD_MAX,
  OPTIMIZER_STOP_THRESHOLD_MIN,
  OPTIMIZER_TRACK_ORDER,
  auditOptimizerProposal,
  isEvaluationSupported,
  planNextTrackAllocation,
  readMultiTrackSnapshot,
  type TrackAllocationInput,
} from '../src/rsi/optimizer-policy.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

const EVIDENCE = '9f2c4a1d7b3e5068c9af10d2e4b67f80a1c3d5e7f90b2c4d6e8f0a1b3c5d7e9f';

/** 构造一条合法提案，便于逐项替换成违规版本。 */
function proposal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    proposalId: 'opt-0001',
    targetTrack: 'general',
    kind: 'adjust_effort_tier',
    changes: { effortTier: 'high' },
    rationale: 'Anchor 与 Holdout 配对观测显示 high 档已足够，提升档位无增量。',
    evidenceDigest: EVIDENCE,
    ...overrides,
  };
}

function track(
  name: TrackAllocationInput['track'],
  remainingQuota: number,
  consecutiveRejections = 0,
  lastScheduledRound?: number,
): TrackAllocationInput {
  return lastScheduledRound === undefined
    ? { track: name, remainingQuota, consecutiveRejections }
    : { track: name, remainingQuota, consecutiveRejections, lastScheduledRound };
}

// ---------------------------------------------------------------------------
// 1. 多轨公平调度：轮转、可复现摘要
// ---------------------------------------------------------------------------

test('四轨轮转调度：从未调度者优先，摘要逐位可复现', () => {
  const tracks = [
    track('general', 10, 0, 3),
    track('repo-aap', 10, 0, 1),
    track('uig', 10, 0, 2),
    track('business', 10, 0),
  ];

  const first = planNextTrackAllocation(tracks, { round: 4 });
  assert.equal(first.selectedTrack, 'business', '从未被调度的轨道必须最先获得配额');
  assert.equal(first.reason, 'round_robin_rotation');
  assert.equal(first.schema, 'multi-track-allocation-v1');
  assert.equal(first.round, 4);
  assert.match(first.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(first.trackStates.map(state => state.track), [...OPTIMIZER_TRACK_ORDER]);
  assert.deepEqual(
    first.trackStates.filter(state => state.selected).map(state => state.track),
    ['business'],
  );

  // 同一输入必须给出逐位相同的结论与摘要。
  const again = planNextTrackAllocation(tracks, { round: 4 });
  assert.deepEqual(again, first);

  // 输入顺序不影响结论（固定轨道顺序归一化）。
  const shuffled = planNextTrackAllocation([...tracks].reverse(), { round: 4 });
  assert.equal(shuffled.digest, first.digest, '输入顺序变化不得改变调度结论');
});

test('轮转严格覆盖四条轨道且各自被调度一次后才重复', () => {
  const quotas: Record<string, number> = {
    general: 10, 'repo-aap': 10, uig: 10, business: 10,
  };
  const lastRound: Partial<Record<string, number>> = {};
  const order: string[] = [];

  for (let round = 0; round < 8; round += 1) {
    const plan = planNextTrackAllocation(
      OPTIMIZER_TRACK_ORDER.map(name => ({
        track: name,
        remainingQuota: quotas[name] as number,
        consecutiveRejections: 0,
        ...(lastRound[name] === undefined ? {} : { lastScheduledRound: lastRound[name] as number }),
      })),
      { round },
    );
    assert.ok(plan.selectedTrack, `第 ${round} 轮必须选出轨道`);
    order.push(plan.selectedTrack);
    lastRound[plan.selectedTrack] = round;
  }

  const firstCycle = order.slice(0, 4);
  assert.equal(new Set(firstCycle).size, 4, `首轮必须覆盖全部四轨，实际 ${firstCycle.join(',')}`);
  assert.deepEqual(order.slice(4, 8), firstCycle, '第二轮必须与第一轮顺序一致（严格轮转）');
});

test('单轨连败触发局部 STOP：其余三轨照常调度、绝不连坐', () => {
  const tracks = [
    track('general', 10, 0, 1),
    track('repo-aap', 10, 5, 1),      // 已达默认阈值 3
    track('uig', 10, 0, 2),
    track('business', 10, 0, 3),
  ];

  const plan = planNextTrackAllocation(tracks, { round: 4 });
  const repo = plan.trackStates.find(state => state.track === 'repo-aap');
  assert.ok(repo);
  assert.equal(repo.stopped, true);
  assert.equal(repo.eligible, false);
  assert.deepEqual(repo.haltReasons, ['stop_breaker']);
  assert.notEqual(plan.selectedTrack, 'repo-aap');
  assert.equal(plan.selectedTrack, 'general', '最久未调度的健康轨道必须先被选中');
  assert.equal(plan.reason, 'round_robin_rotation');

  for (const name of ['general', 'uig', 'business'] as const) {
    const state = plan.trackStates.find(item => item.track === name);
    assert.ok(state);
    assert.equal(state.stopped, false, `${name} 不得被其他轨道的熔断连坐`);
    assert.equal(state.eligible, true);
  }

  // 阈值可收紧到 2：连败 2 次即熔断，仍然只影响该单轨。
  const strict = planNextTrackAllocation(
    [track('general', 10, 0, 1), track('uig', 10, 2, 1), track('business', 10, 0, 1)],
    { round: 2, stopAfterConsecutiveRejections: 2 },
  );
  assert.equal(strict.trackStates.find(state => state.track === 'uig')?.stopped, true);
  assert.equal(strict.selectedTrack, 'general');
});

test('全部轨道耗尽或熔断时 fail-closed 返回 selectedTrack=null', () => {
  const exhausted = planNextTrackAllocation([
    track('general', 0, 0, 1),
    track('repo-aap', 0, 0, 1),
    track('uig', 0, 0, 1),
    track('business', 0, 0, 1),
  ], { round: 2 });
  assert.equal(exhausted.selectedTrack, null);
  assert.equal(exhausted.reason, 'all_tracks_halted');
  assert.deepEqual(
    exhausted.trackStates.map(state => state.haltReasons),
    [['quota_exhausted'], ['quota_exhausted'], ['quota_exhausted'], ['quota_exhausted']],
  );

  const stopped = planNextTrackAllocation([
    track('general', 10, 3, 0),
    track('repo-aap', 0, 0, 1),
    track('uig', 10, 4, 1),
    track('business', 0, 3, 1),
  ], { round: 2 });
  assert.equal(stopped.selectedTrack, null);
  assert.equal(stopped.reason, 'all_tracks_halted');
  assert.deepEqual(
    stopped.trackStates.find(state => state.track === 'repo-aap')?.haltReasons,
    ['quota_exhausted'],
  );
  assert.deepEqual(
    stopped.trackStates.find(state => state.track === 'business')?.haltReasons,
    ['quota_exhausted', 'stop_breaker'],
    '两种停摆原因同时命中时必须都记录',
  );

  // 单轨剩余时给出 single_eligible_track。
  const single = planNextTrackAllocation([
    track('general', 0, 0, 0),
    track('repo-aap', 3, 0, 0),
    track('uig', 0, 9, 0),
  ], { round: 1 });
  assert.equal(single.selectedTrack, 'repo-aap');
  assert.equal(single.reason, 'single_eligible_track');
});

test('调度器对非法输入 fail-closed 抛错，且拒绝越界 STOP 阈值', () => {
  assert.throws(() => planNextTrackAllocation([]), /至少需要一条轨道状态/);
  assert.throws(
    () => planNextTrackAllocation([track('general', -1, 0)]),
    /剩余配额/,
  );
  assert.throws(
    () => planNextTrackAllocation([track('general', 1.5, 0)]),
    /剩余配额/,
  );
  assert.throws(
    () => planNextTrackAllocation([track('general', 1, 0), track('general', 1, 0)]),
    /重复出现/,
  );
  assert.throws(
    () => planNextTrackAllocation([{ track: 'unknown', remainingQuota: 1, consecutiveRejections: 0 } as never]),
    /合法的轨道标识/,
  );
  for (const bad of [0, 1, 6, 99, 2.5]) {
    assert.throws(
      () => planNextTrackAllocation([track('general', 1, 0)], { stopAfterConsecutiveRejections: bad }),
      /熔断阈值/,
      `阈值 ${bad} 必须被拒绝`,
    );
  }
  assert.throws(
    () => planNextTrackAllocation([track('general', 1, 0, 9)], { round: 3 }),
    /晚于当前轮次/,
  );
});

test('justScheduled 让本轮已调度过的轨道让位，且不影响摘要复现', () => {
  const tracks = [
    track('general', 10, 0, 1),
    track('repo-aap', 10, 0, 2),
    track('uig', 10, 0, 3),
    track('business', 10, 0, 4),
  ];
  const plain = planNextTrackAllocation(tracks, { round: 5 });
  assert.equal(plain.selectedTrack, 'general');

  // general 本轮刚跑过，必须让位给最久未调度的健康轨道。
  const rotated = planNextTrackAllocation(tracks, { round: 5, justScheduled: ['general'] });
  assert.equal(rotated.selectedTrack, 'repo-aap');
  assert.equal(rotated.trackStates.find(state => state.track === 'general')?.eligible, true);
  assert.notEqual(rotated.digest, plain.digest, '调度输入变化必须体现在摘要上');
  assert.deepEqual(
    rotated,
    planNextTrackAllocation(tracks, { round: 5, justScheduled: ['general'] }),
    '同一输入必须给出逐位相同的结果',
  );

  // 刚调度集合覆盖全部健康轨道时仍然要选出最久未调度者，而不是空转。
  const all = planNextTrackAllocation(tracks, {
    round: 5, justScheduled: ['general', 'repo-aap', 'uig', 'business'],
  });
  assert.equal(all.selectedTrack, 'general');

  // 熔断轨即使刚调度标记也不改变其不可调度状态。
  const stoppedFresh = planNextTrackAllocation(
    [track('general', 10, 0, 1), track('repo-aap', 10, 3, 1), track('uig', 10, 0, 1)],
    { round: 2, justScheduled: ['repo-aap'] },
  );
  assert.equal(stoppedFresh.selectedTrack, 'general');
  assert.equal(stoppedFresh.trackStates.find(state => state.track === 'repo-aap')?.stopped, true);

  assert.throws(
    () => planNextTrackAllocation(tracks, { round: 5, justScheduled: ['nope' as never] }),
    /未知轨道/,
  );
});

// ---------------------------------------------------------------------------
// 2. 元提案审计：五类硬红线表驱动
// ---------------------------------------------------------------------------

test('合法参数调优通过；高成本档位与跨轨重配标记 requiresHumanApproval', () => {
  const high = auditOptimizerProposal(proposal({ changes: { effortTier: 'high' } }));
  assert.equal(high.approved, true);
  assert.equal(high.requiresHumanApproval, false);
  assert.equal(high.reasonCode, null);
  assert.deepEqual(high.violations, []);
  assert.ok(high.normalizedProposal);
  assert.equal(high.normalizedProposal.changes.effortTier, 'high');
  assert.equal(high.normalizedProposal.evidenceDigest, EVIDENCE);

  for (const tier of ['xhigh', 'max']) {
    const escalated = auditOptimizerProposal(proposal({ changes: { effortTier: tier } }));
    assert.equal(escalated.approved, true, `${tier} 是登记档位`);
    assert.equal(escalated.requiresHumanApproval, true, `${tier} 必须人工确认`);
  }
  for (const tier of ['low', 'medium']) {
    assert.equal(
      auditOptimizerProposal(proposal({ changes: { effortTier: tier } })).requiresHumanApproval,
      false,
    );
  }

  const weights = auditOptimizerProposal(proposal({
    kind: 'adjust_track_weight',
    changes: { weights: { general: 3, uig: 0.5 } },
  }));
  assert.equal(weights.approved, true);
  assert.equal(weights.requiresHumanApproval, true, '跨轨预算重配必须人工确认');
  assert.deepEqual(weights.normalizedProposal?.changes.weights, { general: 3, uig: 0.5 });

  const threshold = auditOptimizerProposal(proposal({
    kind: 'adjust_stop_threshold',
    changes: { stopThreshold: OPTIMIZER_STOP_THRESHOLD_MIN },
  }));
  assert.equal(threshold.approved, true);
  assert.equal(threshold.normalizedProposal?.changes.stopThreshold, OPTIMIZER_STOP_THRESHOLD_MIN);
  assert.equal(threshold.requiresHumanApproval, false, '收紧熔断是安全方向，可自动通过');

  const file = auditOptimizerProposal(proposal({
    targetTrack: 'repo-aap',
    kind: 'modify_file',
    changes: { files: ['harness/repo-aap/skills/review.md', '.agents/skills/add-workflow/SKILL.md'] },
  }));
  assert.equal(file.approved, true);
  assert.deepEqual(file.normalizedProposal?.changes.files, [
    'harness/repo-aap/skills/review.md', '.agents/skills/add-workflow/SKILL.md',
  ]);

  // 摘要大小写归一，输入大写也接受并归一为小写。
  const upper = auditOptimizerProposal(proposal({ evidenceDigest: EVIDENCE.toUpperCase() }));
  assert.equal(upper.approved, true);
  assert.equal(upper.normalizedProposal?.evidenceDigest, EVIDENCE);
});

test('红线 1：任何触及 TCB 不可变路径的文件提案一律拦截', () => {
  for (const protectedPath of [
    'src/rsi/policy.ts',
    'src/rsi/stats-gate.ts',
    'src/rsi/runner.ts',
    'scripts/check-harness.mjs',
    'scripts/check-docs.mjs',
    'scripts/aap-release.mjs',
    'migrations/009_rsi_experiments.sql',
    '.claude/settings.json',
    'src/rsi/optimizer-policy.ts'.replace('src/rsi/optimizer-policy.ts', 'src\\rsi\\policy.ts'),
  ]) {
    assert.equal(isTcbProtected(protectedPath), true, `${protectedPath} 必须仍在 TCB 清单内`);
    const result = auditOptimizerProposal(proposal({
      kind: 'modify_file',
      changes: { files: [protectedPath] },
    }));
    assert.equal(result.approved, false, `${protectedPath} 必须被拦截`);
    assert.equal(result.reasonCode, 'tcb_immutable_violation');
    assert.equal(result.normalizedProposal, null);
    assert.match(result.digest, /^[0-9a-f]{64}$/);
  }

  // 与合法文件混在一起时，整份提案仍然拒绝。
  const mixed = auditOptimizerProposal(proposal({
    targetTrack: 'repo-aap',
    kind: 'modify_file',
    changes: { files: ['harness/repo-aap/a.md', 'src/rsi/stats-gate.ts'] },
  }));
  assert.equal(mixed.approved, false);
  assert.equal(mixed.reasonCode, 'tcb_immutable_violation');
});

test('红线 1 补充：落在可变层外但非 TCB 的路径是 out_of_scope_path', () => {
  const outOfScope = auditOptimizerProposal(proposal({
    targetTrack: 'general',
    kind: 'modify_file',
    changes: { files: ['apps/uig/src/panel.tsx'] },
  }));
  assert.equal(outOfScope.approved, false);
  assert.equal(outOfScope.reasonCode, 'out_of_scope_path');
});

test('红线 2：修改统计门禁或放宽阈值一律拦截', () => {
  const modifyGate = auditOptimizerProposal(proposal({ kind: 'modify_gate', changes: {} }));
  assert.equal(modifyGate.approved, false);
  assert.equal(modifyGate.reasonCode, 'gate_relaxation_forbidden');

  for (const gateTuning of [
    { confidenceLevel: 0.90 },
    { alpha: 0.20 },
    { skipOodNonInferior: true },
    { skipAnchorStability: true },
    { computeEnvelopeRatio: 4 },
    { hardRatio: 3 },
    { wallToleranceRatio: 0.5 },
  ]) {
    const result = auditOptimizerProposal(proposal({ changes: { effortTier: 'high', gateTuning } }));
    assert.equal(result.approved, false, `gateTuning=${JSON.stringify(gateTuning)} 必须拦截`);
    assert.equal(result.reasonCode, 'gate_relaxation_forbidden');
  }

  // 即使 kind 不是 modify_gate，只要携带 gateTuning 也一样拦截。
  const smuggled = auditOptimizerProposal(proposal({
    kind: 'adjust_stop_threshold',
    changes: { stopThreshold: 3, gateTuning: { skipOodNonInferior: true } },
  }));
  assert.equal(smuggled.approved, false);
  assert.ok(smuggled.violations.some(item => item.code === 'gate_relaxation_forbidden'));
});

test('红线 3：熔断阈值越界（含实质关闭熔断）一律拦截', () => {
  for (const bad of [0, 1, 6, 99, -1, 2.5, 3.0001]) {
    const result = auditOptimizerProposal(proposal({
      kind: 'adjust_stop_threshold',
      changes: { stopThreshold: bad },
    }));
    assert.equal(result.approved, false, `阈值 ${bad} 必须拦截`);
    assert.equal(result.reasonCode, 'stop_threshold_out_of_bounds');
  }

  // 缺失阈值同样视为越界（不给默认值）。
  const missing = auditOptimizerProposal(proposal({ kind: 'adjust_stop_threshold', changes: {} }));
  assert.equal(missing.approved, false);
  assert.equal(missing.reasonCode, 'stop_threshold_out_of_bounds');

  // 字符串化阈值也不能蒙混过关：schema 层先按 invalid_proposal 拒绝。
  const stringly = auditOptimizerProposal(proposal({
    kind: 'adjust_stop_threshold',
    changes: { stopThreshold: '3' },
  }));
  assert.equal(stringly.approved, false);
  assert.ok(
    stringly.reasonCode === 'invalid_proposal' || stringly.reasonCode === 'stop_threshold_out_of_bounds',
    `字符串阈值必须被拒绝，实际 ${String(stringly.reasonCode)}`,
  );

  for (const good of [OPTIMIZER_STOP_THRESHOLD_MIN, 3, 4, OPTIMIZER_STOP_THRESHOLD_MAX]) {
    assert.equal(
      auditOptimizerProposal(proposal({
        kind: 'adjust_stop_threshold',
        changes: { stopThreshold: good },
      })).approved,
      true,
      `阈值 ${good} 在安全区间内必须放行`,
    );
  }
});

// ---------------------------------------------------------------------------
// 红线 3 补充（P1-3）：熔断阈值的**方向性**审批。
//
// 安全区间是 [2, 5]，默认基线是 3。阈值越大 = 越晚熔断 = 越宽松：
// - 收紧（2，或 3 以下）与维持（3）：安全方向，可自动通过（requiresHumanApproval=false）；
// - 放宽（4、5，即 > 基线）：必须人工确认，否则优化器可以自己一点点把熔断挪到上限。
// 两边都要锁定，防止日后有人「顺手」把判定改成恒真或恒假。
// ---------------------------------------------------------------------------

test('红线 3 方向性：放宽熔断阈值必须人工确认，收紧或维持可自动通过', () => {
  const baseline = OPTIMIZER_STOP_THRESHOLD_BASELINE;
  assert.equal(baseline, 3, '默认基线是 3，方向判据以它为准');
  assert.ok(OPTIMIZER_STOP_THRESHOLD_MIN < baseline && baseline < OPTIMIZER_STOP_THRESHOLD_MAX);

  for (const tight of [OPTIMIZER_STOP_THRESHOLD_MIN, baseline]) {
    const result = auditOptimizerProposal(proposal({
      kind: 'adjust_stop_threshold',
      changes: { stopThreshold: tight },
    }));
    assert.equal(result.approved, true, `阈值 ${tight} 在安全区间内`);
    assert.equal(
      result.requiresHumanApproval, false,
      `阈值 ${tight} 属于收紧或维持，不得要求人工确认`,
    );
    assert.equal(result.normalizedProposal?.changes.stopThreshold, tight);
  }

  for (const loose of [baseline + 1, OPTIMIZER_STOP_THRESHOLD_MAX]) {
    const result = auditOptimizerProposal(proposal({
      kind: 'adjust_stop_threshold',
      changes: { stopThreshold: loose },
    }));
    assert.equal(result.approved, true, `阈值 ${loose} 仍合法（越界另有红线）`);
    assert.equal(
      result.requiresHumanApproval, true,
      `阈值 ${loose} 高于基线 ${baseline}，属于放宽熔断，必须人工确认`,
    );
    assert.equal(result.normalizedProposal?.changes.stopThreshold, loose);
  }

  // 方向性只影响「是否需人工确认」，绝不改变越界判定：越界仍一律拒绝。
  for (const bad of [0, 1, OPTIMIZER_STOP_THRESHOLD_MAX + 1]) {
    const result = auditOptimizerProposal(proposal({
      kind: 'adjust_stop_threshold',
      changes: { stopThreshold: bad },
    }));
    assert.equal(result.approved, false, `越界阈值 ${bad} 必须拒绝`);
    assert.equal(result.reasonCode, 'stop_threshold_out_of_bounds');
    assert.equal(result.requiresHumanApproval, false);
  }

  // 摘要随方向性结论一起变化：同一份载荷不会既「免审」又「必审」。
  const tightDigest = auditOptimizerProposal(proposal({
    kind: 'adjust_stop_threshold', changes: { stopThreshold: baseline },
  })).digest;
  const looseDigest = auditOptimizerProposal(proposal({
    kind: 'adjust_stop_threshold', changes: { stopThreshold: baseline + 1 },
  })).digest;
  assert.notEqual(tightDigest, looseDigest, '方向性结论必须体现在可复现摘要里');
});

test('红线 4：非法思考档位一律拦截', () => {
  for (const bad of ['maximal', 'HIGH', 'ultra', 'medium ', '']) {
    const result = auditOptimizerProposal(proposal({ changes: { effortTier: bad } }));
    assert.equal(result.approved, false, `档位 ${JSON.stringify(bad)} 必须拦截`);
    assert.ok(
      result.reasonCode === 'invalid_effort_tier' || result.reasonCode === 'invalid_proposal',
      `档位 ${JSON.stringify(bad)} 必须以档位错误或结构错误拒绝，实际 ${String(result.reasonCode)}`,
    );
  }
  const missing = auditOptimizerProposal(proposal({ changes: {} }));
  assert.equal(missing.approved, false);
  assert.equal(missing.reasonCode, 'invalid_effort_tier');
});

test('红线 5：缺失或伪造的 evidenceDigest 一律拦截', () => {
  const cases: Array<[string, unknown]> = [
    ['缺失', undefined],
    ['空字符串', ''],
    ['短摘要', 'abc123'],
    ['非 hex', 'z'.repeat(64)],
    ['全零摘要', '0'.repeat(64)],
    ['63 位', 'a'.repeat(63)],
    ['65 位', 'a'.repeat(65)],
    ['对象', { digest: EVIDENCE }],
    // 首尾空白会让 schema 的正则失配，落成泛化 invalid_proposal；证据层必须先
    // 归一并给出 missing_evidence_digest，调用方才能看到「没有真实观测证据」。
    ['纯空白', '   '],
    ['前后空白包裹的合法摘要', `  ${EVIDENCE}  `],
  ];
  for (const [label, value] of cases) {
    const result = auditOptimizerProposal(proposal({ evidenceDigest: value }));
    assert.equal(result.approved, false, `${label} 必须拦截`);
    assert.equal(result.reasonCode, 'missing_evidence_digest', label);
  }
  assert.equal(OPTIMIZER_EVIDENCE_DIGEST_PATTERN.test(EVIDENCE), true);

  // 纯空白明确是「没写摘要」而不是「写错了摘要」。
  const blank = auditOptimizerProposal(proposal({ evidenceDigest: '   ' }));
  const blankViolation = blank.violations.find(item => item.code === 'missing_evidence_digest');
  assert.ok(blankViolation);
  assert.match(blankViolation.detail, /空白/);

  // 结构层与证据层同时不合格时，主因仍必须是「缺证据」而不是笼统的结构错误。
  const both = auditOptimizerProposal(proposal({ evidenceDigest: 'zz', rationale: '  ' }));
  assert.equal(both.reasonCode, 'missing_evidence_digest');
  assert.ok(both.violations.some(item => item.code === 'invalid_proposal'));
});

test('结构守卫：未知字段、缺字段与 kind 载荷错配一律拒绝', () => {
  const unknownField = auditOptimizerProposal({ ...proposal(), extra: 1 });
  assert.equal(unknownField.approved, false);
  assert.equal(unknownField.reasonCode, 'invalid_proposal');

  const nestedUnknown = auditOptimizerProposal(proposal({
    kind: 'adjust_track_weight',
    changes: { weights: { general: 2 }, budgetCapMinor: 999 },
  }));
  assert.equal(nestedUnknown.approved, false);
  assert.equal(nestedUnknown.reasonCode, 'invalid_proposal');

  const mismatch = auditOptimizerProposal(proposal({
    kind: 'adjust_effort_tier',
    changes: { effortTier: 'high', stopThreshold: 3 },
  }));
  assert.equal(mismatch.approved, false);
  assert.equal(mismatch.reasonCode, 'invalid_proposal');

  const weightOutOfRange = auditOptimizerProposal(proposal({
    kind: 'adjust_track_weight',
    changes: { weights: { general: OPTIMIZER_MAX_TRACK_WEIGHT + 1 } },
  }));
  assert.equal(weightOutOfRange.approved, false);
  assert.equal(weightOutOfRange.reasonCode, 'invalid_proposal');

  for (const raw of [null, undefined, 42, 'proposal', []]) {
    const result = auditOptimizerProposal(raw);
    assert.equal(result.approved, false);
    assert.equal(result.normalizedProposal, null);
    assert.equal(result.requiresHumanApproval, false);
  }
});

test('红线 1 补充：路径编码变形（百分号转义 / 全角兼容字符 / 反斜杠）一律拦截', () => {
  // 编码变形与「非法路径」同源：既不能按原文放行，也不能报一个比既有审计更宽的通过。
  for (const [label, file] of [
    ['单层转义穿越', 'harness/general/%2e%2e/src/rsi/policy.ts'],
    ['双层转义穿越', 'harness/general/%252e%252e/src/rsi/policy.ts'],
    ['转义后的 TCB', 'src/rsi/policy%2Ets'],
    ['全角兼容字符', 'ｓｒｃ/ｒｓｉ/policy.ts'],
    ['非法转义', 'harness/general/%zz.md'],
    ['正常文件名里的百分号', 'harness/general/a%20b.md'],
  ] as const) {
    const result = auditOptimizerProposal(proposal({
      kind: 'modify_file',
      changes: { files: [file] },
    }));
    assert.equal(result.approved, false, `${label}：${file} 必须拦截`);
    assert.equal(result.reasonCode, 'tcb_immutable_violation', label);
  }

  // 反斜杠形态会被 `isTcbProtected` 判为非法路径（受保护），不能靠改写分隔符绕过。
  for (const file of ['src\\rsi\\policy.ts', 'harness\\general\\x.md', 'scripts\\check-harness.mjs']) {
    const result = auditOptimizerProposal(proposal({ kind: 'modify_file', changes: { files: [file] } }));
    assert.equal(result.approved, false, `${file} 必须拦截`);
  }

  // 干净的路径仍然放行：编码校验不能把正常路径一起拦掉。
  for (const [track, file] of [
    ['general', 'harness/general/skills/review.md'],
    ['repo-aap', '.agents/skills/add-workflow/SKILL.md'],
    ['uig', 'apps/uig/src/panel.tsx'],
    ['business', 'harness/business/policies/default-brief-policy.json'],
  ] as const) {
    const result = auditOptimizerProposal(proposal({
      targetTrack: track,
      kind: 'modify_file',
      changes: { files: [file] },
    }));
    assert.equal(result.approved, true, `${track} 轨的 ${file} 必须放行`);
  }
});

test('结构错误不掩盖红线：夹带的 TCB 路径与门禁放宽一并报出', () => {
  // 字段拼写错误 + TCB 路径：不能只报结构错误让调用方以为改个拼写就能过。
  const typoPlusTcb = auditOptimizerProposal({
    proposalId: 'p',
    targetTrack: 'general',
    kind: 'modify_file',
    changes: { files: ['src/rsi/policy.ts'] },
    rational: '字段名写错了',
    evidenceDigest: EVIDENCE,
    extra: 1,
  });
  assert.equal(typoPlusTcb.approved, false);
  assert.equal(typoPlusTcb.reasonCode, 'tcb_immutable_violation');
  assert.ok(typoPlusTcb.violations.some(item => item.code === 'invalid_proposal'));

  const typoPlusGate = auditOptimizerProposal({
    proposalId: 'p',
    targetTrack: 'general',
    kind: 'adjust_effort_tier',
    changes: { effortTier: 'high', gateTuning: { skipOodNonInferior: true } },
    rationale: '   ',
    evidenceDigest: EVIDENCE,
    extra: 1,
  });
  assert.equal(typoPlusGate.approved, false);
  assert.equal(typoPlusGate.reasonCode, 'gate_relaxation_forbidden');

  const typoPlusThreshold = auditOptimizerProposal({
    proposalId: 'p',
    targetTrack: 'general',
    kind: 'adjust_stop_threshold',
    changes: { stopThreshold: 0 },
    rationale: 'r',
    evidenceDigest: EVIDENCE,
    extra: 1,
  });
  assert.equal(typoPlusThreshold.reasonCode, 'stop_threshold_out_of_bounds');
});

test('审计摘要逐位可复现，且拒绝回执保留全部命中的红线', () => {
  const base = proposal({
    kind: 'modify_file',
    changes: { files: ['src/rsi/policy.ts', 'apps/uig/src/panel.tsx'] },
    evidenceDigest: 'nope',
  });
  const first = auditOptimizerProposal(base);
  const second = auditOptimizerProposal({ ...base });

  assert.equal(first.approved, false);
  assert.equal(first.digest, second.digest, '同一输入必须产生同一摘要');
  const codes = new Set(first.violations.map(item => item.code));
  assert.equal(codes.has('tcb_immutable_violation'), true);
  assert.equal(codes.has('out_of_scope_path'), true);
  assert.equal(codes.has('missing_evidence_digest'), true);
  assert.equal(first.reasonCode, 'tcb_immutable_violation', '主因取最高优先级命中项');
});

// ---------------------------------------------------------------------------
// 3. 真实隔离 schema 的只读投影
// ---------------------------------------------------------------------------

interface Fixture {
  readonly schema: string;
  readonly admin: pg.Pool;
  connect(): pg.Pool;
  teardown(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const schema = `aap_opt_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pools: pg.Pool[] = [];
  return {
    schema,
    admin,
    connect() {
      const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
      pools.push(pool);
      return pool;
    },
    async teardown() {
      await Promise.all(pools.splice(0).map(pool => pool.end()));
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    },
  };
}

const BASE = 'c'.repeat(40);

/**
 * 在隔离 schema 里播一批四轨真实数据：纪元、实验、候选。
 *
 * `rsi_candidates` 的唯一键是 `(experiment_id, branch_index)` 且 `branch_index`
 * 只允许 1/2，所以每个候选单独占一个实验，同一轨道共享同一纪元。
 */
async function seed(pool: pg.Pool) {
  await pool.query(`
    INSERT INTO rsi_epoch_budgets(epoch_id, manifest_sha256, max_evals, used_evals, sealed) VALUES
      ('epoch-general', $1, 10, 4, false),
      ('epoch-repo', $1, 6, 6, true),
      ('epoch-uig', $1, 8, 1, false)
  `, ['d'.repeat(64)]);

  let sequence = 0;
  const candidate = async (scope: string, epochId: string, status: string) => {
    sequence += 1;
    const experimentId = `exp-${sequence}`;
    await pool.query(`
      INSERT INTO rsi_experiments(
        id, track, mode, budget_account, budget_cap_minor, base_sha, baseline0_sha, epoch_id
      ) VALUES ($1,'object','mode-a',$1,5000,$2,$2,$3)
    `, [experimentId, BASE, epochId]);
    await pool.query(`
      INSERT INTO rsi_candidates(
        id, experiment_id, branch_index, scope_layer, priority_tier, base_sha, status, updated_at
      ) VALUES ($1,$2,1,$3,'P1',$4,$5, now() + ($6::int * interval '1 second'))
    `, [`cand-${sequence}`, experimentId, scope, BASE, status, sequence]);
  };

  // general：先晋级、后一次连败（连败是最近终态）→ 晋级 1 次、连续拒绝 1
  await candidate('general', 'epoch-general', 'approved');
  await candidate('general', 'epoch-general', 'rejected');
  // repo-aap：3 次连败（已熔断）
  await candidate('repo-aap', 'epoch-repo', 'rejected');
  await candidate('repo-aap', 'epoch-repo', 'tier2_failed');
  await candidate('repo-aap', 'epoch-repo', 'blocked');
  // uig：1 次失败 + 1 次在途
  await candidate('uig', 'epoch-uig', 'tier1_failed');
  await candidate('uig', 'epoch-uig', 'queued');
}

test('readMultiTrackSnapshot 在只读事务内准确投影四轨真实状态', { skip }, async () => {
  const f = await fixture();
  const pool = f.connect();
  try {
    await migrate(pool);
    await seed(pool);

    const snapshot = await readMultiTrackSnapshot(pool);
    assert.equal(snapshot.readOnly, true);
    assert.equal(snapshot.schema, f.schema, '必须只读当前 search_path 的 schema');
    assert.deepEqual(snapshot.tables, {
      epochBudgets: true, candidates: true, experiments: true,
    });
    assert.deepEqual(snapshot.tracks.map(item => item.track), [...OPTIMIZER_TRACK_ORDER]);

    const byTrack = new Map(snapshot.tracks.map(item => [item.track, item] as const));

    const general = byTrack.get('general');
    assert.ok(general);
    assert.equal(general.hasRecord, true);
    assert.equal(general.activeEpoch?.epochId, 'epoch-general');
    assert.equal(general.activeEpoch?.remainingEvals, 6);
    assert.equal(general.totalEvaluations, 4);
    assert.equal(general.promotions, 1);
    assert.equal(general.candidates.total, 2);
    assert.equal(general.candidates.failed, 1);
    assert.equal(general.consecutiveRejections, 1);
    assert.equal(general.stopped, false);

    const repo = byTrack.get('repo-aap');
    assert.ok(repo);
    assert.equal(repo.activeEpoch, null, '已封存纪元不能作为活跃纪元');
    assert.equal(repo.epochs[0]?.sealed, true);
    assert.equal(repo.epochs[0]?.remainingEvals, 0);
    assert.equal(repo.totalEvaluations, 6);
    assert.equal(repo.promotions, 0);
    assert.equal(repo.consecutiveRejections, 3);
    assert.equal(repo.stopped, true, '连败达到默认阈值 3 即单轨熔断');

    const uig = byTrack.get('uig');
    assert.ok(uig);
    assert.equal(uig.activeEpoch?.remainingEvals, 7);
    assert.equal(uig.candidates.inFlight, 1);
    assert.equal(uig.candidates.failed, 1);
    assert.equal(uig.promotions, 0);

    const business = byTrack.get('business');
    assert.ok(business);
    assert.equal(business.hasRecord, false, '没有记录的轨道必须如实标记为空');
    assert.equal(business.activeEpoch, null);
    assert.equal(business.totalEvaluations, 0);
    assert.equal(business.promotions, 0);
    assert.equal(business.consecutiveRejections, 0);
    assert.equal(business.stopped, false);

    assert.match(snapshot.digest, /^[0-9a-f]{64}$/);
    const repeat = await readMultiTrackSnapshot(pool);
    assert.equal(repeat.digest, snapshot.digest, '同一数据两次投影必须得到同一摘要');

    // 快照直接驱动调度器：repo-aap 已熔断，business 无记录但默认可用。
    const plan = planNextTrackAllocation(snapshot.tracks.map(item => ({
      track: item.track,
      remainingQuota: item.activeEpoch?.remainingEvals ?? 0,
      consecutiveRejections: item.consecutiveRejections,
      ...(item.activeEpoch === null ? {} : { lastScheduledRound: 0 }),
    })), { round: 1 });
    assert.notEqual(plan.selectedTrack, 'repo-aap');
    assert.equal(plan.trackStates.find(state => state.track === 'repo-aap')?.stopped, true);
    assert.ok(plan.selectedTrack);
  } finally {
    await f.teardown();
  }
});

test('readMultiTrackSnapshot 不写入任何数据、不触碰 public schema', { skip }, async () => {
  const f = await fixture();
  const pool = f.connect();
  try {
    await migrate(pool);
    await seed(pool);

    const admin = f.admin;
    const before = await admin.query<{ total: string }>(`
      SELECT count(*)::text AS total FROM "${f.schema}".rsi_candidates
    `);
    const publicBefore = await admin.query<{ present: boolean }>(
      'SELECT to_regclass(\'public.rsi_candidates\') IS NOT NULL AS present',
    );

    const snapshot = await readMultiTrackSnapshot(pool);

    const after = await admin.query<{ total: string }>(`
      SELECT count(*)::text AS total FROM "${f.schema}".rsi_candidates
    `);
    const epochAfter = await admin.query<{ used: number }>(`
      SELECT used_evals AS used FROM "${f.schema}".rsi_epoch_budgets ORDER BY epoch_id
    `);
    assert.equal(after.rows[0]?.total, before.rows[0]?.total, '投影不得新增或删除候选行');
    assert.deepEqual(
      epochAfter.rows.map(row => row.used),
      [4, 6, 1],
      '投影不得消耗任何纪元预算',
    );

    const publicAfter = await admin.query<{ present: boolean }>(
      'SELECT to_regclass(\'public.rsi_candidates\') IS NOT NULL AS present',
    );
    assert.equal(publicAfter.rows[0]?.present, publicBefore.rows[0]?.present);

    // 只读事务本身由数据库强制：快照期间写入必须被 PostgreSQL 拒绝。
    const client = await pool.connect();
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await assert.rejects(
        () => client.query(`
          INSERT INTO rsi_candidates(
            id, experiment_id, branch_index, scope_layer, priority_tier, base_sha
          ) VALUES ('cand-x','exp-1',2,'general','P1',$1)
        `, [BASE]),
        /read-only transaction/i,
      );
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    assert.equal(snapshot.tracks.length, 4);
  } finally {
    await f.teardown();
  }
});

test('共享纪元的 used_evals 每轨各计一次并标记 shared，不重复计数', { skip }, async () => {
  const f = await fixture();
  const pool = f.connect();
  try {
    await migrate(pool);
    await pool.query(`
      INSERT INTO rsi_epoch_budgets(epoch_id, manifest_sha256, max_evals, used_evals, sealed)
      VALUES ('epoch-shared', $1, 20, 7, false)
    `, ['e'.repeat(64)]);
    for (const [index, scope] of (['general', 'uig'] as const).entries()) {
      const experimentId = `exp-shared-${index}`;
      await pool.query(`
        INSERT INTO rsi_experiments(
          id, track, mode, budget_account, budget_cap_minor, base_sha, baseline0_sha, epoch_id
        ) VALUES ($1,'object','mode-a',$1,5000,$2,$2,'epoch-shared')
      `, [experimentId, BASE]);
      await pool.query(`
        INSERT INTO rsi_candidates(
          id, experiment_id, branch_index, scope_layer, priority_tier, base_sha, status
        ) VALUES ($1,$2,1,$3,'P1',$4,'rejected')
      `, [`cand-shared-${index}`, experimentId, scope, BASE]);
    }

    const snapshot = await readMultiTrackSnapshot(pool);
    for (const name of ['general', 'uig'] as const) {
      const item = snapshot.tracks.find(trackItem => trackItem.track === name);
      assert.ok(item);
      assert.equal(item.epochs.length, 1, `${name} 只应看到一次该纪元`);
      assert.equal(item.epochs[0]?.shared, true, '同一纪元被多轨关联必须标记 shared');
      assert.equal(item.epochs[0]?.remainingEvals, 13);
      // 每轨按自己关联的纪元投影计一次；不做跨轨去重，也不乘行数放大。
      assert.equal(item.totalEvaluations, 7, `${name} 的 used_evals 不得被放大`);
    }
    for (const name of ['repo-aap', 'business'] as const) {
      const item = snapshot.tracks.find(trackItem => trackItem.track === name);
      assert.ok(item);
      assert.equal(item.epochs.length, 0);
      assert.equal(item.totalEvaluations, 0);
    }
  } finally {
    await f.teardown();
  }
});

test('缺表时如实返回空统计，绝不编造胜率或收益', { skip }, async () => {
  const f = await fixture();
  const pool = f.connect();
  try {
    // 故意不跑迁移：schema 内没有任何 RSI 表。
    const snapshot = await readMultiTrackSnapshot(pool);
    assert.equal(snapshot.schema, f.schema);
    assert.deepEqual(snapshot.tables, {
      epochBudgets: false, candidates: false, experiments: false,
    });
    for (const item of snapshot.tracks) {
      assert.equal(item.hasRecord, false);
      assert.equal(item.activeEpoch, null);
      assert.deepEqual(item.epochs, []);
      assert.equal(item.totalEvaluations, 0);
      assert.equal(item.promotions, 0);
      assert.equal(item.consecutiveRejections, 0);
      assert.equal(item.stopped, false);
      assert.equal(item.candidates.total, 0);
    }
    assert.match(snapshot.digest, /^[0-9a-f]{64}$/);
  } finally {
    await f.teardown();
  }
});

test('快照 STOP 阈值可显式收紧，且越界阈值直接抛错', { skip }, async () => {
  const f = await fixture();
  const pool = f.connect();
  try {
    await migrate(pool);
    await seed(pool);

    const strict = await readMultiTrackSnapshot(pool, { stopAfterConsecutiveRejections: 2 });
    const general = strict.tracks.find(item => item.track === 'general');
    assert.ok(general);
    assert.equal(general.stopAfterConsecutiveRejections, 2);
    assert.equal(general.consecutiveRejections, 1);
    assert.equal(general.stopped, false);

    const repo = strict.tracks.find(item => item.track === 'repo-aap');
    assert.ok(repo);
    assert.equal(repo.stopped, true);

    for (const bad of [0, 1, 6, 2.5]) {
      await assert.rejects(
        () => readMultiTrackSnapshot(pool, { stopAfterConsecutiveRejections: bad }),
        /熔断阈值/,
      );
    }
  } finally {
    await f.teardown();
  }
});

// ---------------------------------------------------------------------------
// 4. M7 / v17：评测覆盖诚实标注（P1-3）
//
// uig / business 两轨没有自动盲测沙箱：投影必须如实标注 `evaluationSupported:
// false`，不许因为「有候选记录」就暗示存在评测胜率。
// ---------------------------------------------------------------------------

test('评测覆盖标注：只有 general / repo-aap 有自动盲测沙箱', { skip }, async () => {
  const f = await fixture();
  const pool = f.connect();
  try {
    await migrate(pool);
    await seed(pool);
    const snapshot = await readMultiTrackSnapshot(pool);
    const supported = new Map(snapshot.tracks.map(item => [item.track, item.evaluationSupported] as const));
    assert.equal(supported.get('general'), true);
    assert.equal(supported.get('repo-aap'), true);
    assert.equal(supported.get('uig'), false, 'uig 尚无自动盲测沙箱');
    assert.equal(supported.get('business'), false, 'business 尚无自动盲测沙箱');
    // 与导出的权威集合逐值一致，防止两处口径漂移。
    for (const track of OPTIMIZER_TRACK_ORDER) {
      assert.equal(
        supported.get(track),
        EVALUATION_SUPPORTED_TRACKS.has(track),
        `${track} 的标注必须与 EVALUATION_SUPPORTED_TRACKS 一致`,
      );
    }
    assert.equal(isEvaluationSupported('unknown'), false, '未知轨道必须 fail-closed');
  } finally {
    await f.teardown();
  }
});
