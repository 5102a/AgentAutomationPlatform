import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_TOURNAMENT_CONCURRENCY,
  FULL_BRACKET_SIZE,
  GROUP_ADVANCE,
  GROUP_COUNT,
  MAX_TOURNAMENT_CANDIDATES,
  MAX_TOURNAMENT_CONCURRENCY,
  MAX_TOURNAMENT_WINNERS,
  TournamentError,
  runTournament,
  validateTournamentOptions,
  type PairwiseJudgeVerdict,
  type TournamentCandidate,
  type TournamentGeneration,
  type TournamentRunOptions,
} from '../src/orchestration/tournament.ts';

/**
 * M7 Wave 2C：通用高并发 Best-of-N 与 Pairwise 交换位置锦标赛引擎的单测。
 *
 * 这里不测「能跑通」，而是逐条钉死**哪一类输入必须被拒绝、哪一类结论必须不被采信**：
 * 每一组负样本都对应一种真实事故——配置写错却静默降级、并发上限名义生效实际打穿、
 * 局部生成失败拖垮整局、裁判只会说「A」却仍被判出胜者、同输入两次跑出两个摘要。
 */

const tick = (ms = 0): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms); });

/** 构造一份最小可用配置，测试只覆盖自己关心的字段。 */
function options<T>(
  patch: Partial<TournamentRunOptions<T>> & Pick<TournamentRunOptions<T>, 'generate'>,
): TournamentRunOptions<T> {
  return { candidates: 4, selectTopK: 1, ...patch };
}

/** 生成器：把槽位编号写进载荷，便于断言视角与槽位映射。 */
function payloadGenerator<T extends object>(
  extra: (slotIndex: number, perspective: string) => T,
): (slot: { slotIndex: number; perspective: string }) => TournamentGeneration<T> {
  return slot => ({
    id: `cand-${slot.slotIndex}`,
    payload: { slot: slot.slotIndex, perspective: slot.perspective, ...extra(slot.slotIndex, slot.perspective) },
  });
}

/** 按载荷里的 `quality` 判胜负的「诚实裁判」。 */
function qualityJudge<T extends { quality: number }>(): (
  left: TournamentCandidate<T>,
  right: TournamentCandidate<T>,
) => PairwiseJudgeVerdict {
  return (left, right) => {
    if (left.payload.quality === right.payload.quality) {
      return { winner: 'tie', rationale: '质量相同。' };
    }
    const winner = left.payload.quality > right.payload.quality ? 'A' : 'B';
    return { winner, rationale: `质量 ${Math.max(left.payload.quality, right.payload.quality)} 更高。` };
  };
}

/** 记录真实并发峰值的探针。 */
function concurrencyProbe() {
  let active = 0;
  let peak = 0;
  return {
    async enter(): Promise<void> {
      active += 1;
      if (active > peak) peak = active;
      await tick(5);
    },
    leave(): void {
      active -= 1;
    },
    get peak(): number { return peak; },
  };
}

async function expectTournamentError(
  promise: Promise<unknown>,
  code: TournamentError['code'],
): Promise<TournamentError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof TournamentError, `应抛 TournamentError，实际为 ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`应抛 TournamentError(${code})，实际正常返回。`);
}

// ---------------------------------------------------------------------------
// 一、配置非法一律 fail-closed
// ---------------------------------------------------------------------------

test('配置非法时 validateTournamentOptions 与 runTournament 都抛 invalid_config', async () => {
  const generate = payloadGenerator(() => ({}));
  const cases: Array<[string, Record<string, unknown>]> = [
    ['candidates 为 0', { candidates: 0 }],
    ['candidates 超上限', { candidates: MAX_TOURNAMENT_CANDIDATES + 1 }],
    ['candidates 非整数', { candidates: 2.5 }],
    ['candidates 为字符串', { candidates: '4' }],
    ['selectTopK 为 0', { selectTopK: 0 }],
    ['selectTopK 超上限', { selectTopK: MAX_TOURNAMENT_WINNERS + 1 }],
    ['selectTopK 大于 candidates', { candidates: 2, selectTopK: 3 }],
    ['maxConcurrency 为 0', { maxConcurrency: 0 }],
    ['maxConcurrency 超上限', { maxConcurrency: MAX_TOURNAMENT_CONCURRENCY + 1 }],
    ['maxConcurrency 非整数', { maxConcurrency: 1.5 }],
    ['perspectives 为空数组', { perspectives: [] }],
    ['perspectives 含空串', { perspectives: ['正面', '  '] }],
    ['perspectives 非数组', { perspectives: '正面' }],
    ['perspectives 含非字符串', { perspectives: ['正面', 7] }],
    ['pairwiseSwap 非布尔', { pairwiseSwap: 'yes' }],
    ['generate 非函数', { generate: 42 }],
    ['deterministicFilter 非函数', { deterministicFilter: {} }],
    ['judgePair 非函数', { judgePair: 'judge' }],
    ['diversityKey 非函数', { diversityKey: true }],
    ['signal 非 AbortSignal', { signal: {} }],
  ];
  for (const [label, patch] of cases) {
    const raw = { ...options({ generate }), ...patch } as unknown as TournamentRunOptions<object>;
    assert.throws(
      () => validateTournamentOptions(raw),
      (error: unknown) => error instanceof TournamentError && error.code === 'invalid_config',
      `${label} 应在校验阶段被拒。`,
    );
    await expectTournamentError(runTournament(raw), 'invalid_config');
  }
  // 非对象配置同样拒绝，不做隐式包装。
  await expectTournamentError(
    runTournament(null as unknown as TournamentRunOptions<object>),
    'invalid_config',
  );
  // 默认值只在缺省时补齐，且必须落在合法区间内。
  const normalized = validateTournamentOptions(options({ generate }));
  assert.equal(normalized.maxConcurrency, DEFAULT_TOURNAMENT_CONCURRENCY);
  assert.equal(normalized.pairwiseSwap, true);
  assert.deepEqual(normalized.perspectives, ['通用']);
});

// ---------------------------------------------------------------------------
// 二、并发信号量：实测峰值等于上限、绝不打穿
// ---------------------------------------------------------------------------

test('generate 与 judgePair 共享一个 FIFO 信号量，实测峰值等于上限且不超限', async () => {
  const probe = concurrencyProbe();
  const limit = 3;
  const result = await runTournament({
    candidates: 12,
    selectTopK: 2,
    maxConcurrency: limit,
    generate: async slot => {
      await probe.enter();
      try {
        return { id: `cand-${slot.slotIndex}`, payload: { quality: slot.slotIndex } };
      } finally {
        probe.leave();
      }
    },
    judgePair: async (left, right) => {
      await probe.enter();
      try {
        await tick(2);
        return left.payload.quality > right.payload.quality
          ? { winner: 'A', rationale: '左更高。' }
          : { winner: 'B', rationale: '右更高。' };
      } finally {
        probe.leave();
      }
    },
  });
  assert.equal(result.stats.peakConcurrency, limit);
  assert.equal(probe.peak, limit);
  assert.ok(probe.peak <= limit, '任一时刻在飞调用数不得超过 maxConcurrency。');
  assert.equal(result.stats.requested, 12);
  assert.equal(result.stats.generated, 12);
  assert.equal(result.stats.passedFilter, 12);
  assert.ok(result.stats.totalMatches > 0);
  assert.equal(result.winners.length, 2);
});

test('maxConcurrency 为 1 时所有外部调用严格串行', async () => {
  const probe = concurrencyProbe();
  const result = await runTournament({
    candidates: 5,
    selectTopK: 1,
    maxConcurrency: 1,
    generate: async slot => {
      await probe.enter();
      try {
        return { id: `cand-${slot.slotIndex}`, payload: { quality: slot.slotIndex } };
      } finally {
        probe.leave();
      }
    },
    deterministicFilter: async candidate => {
      await probe.enter();
      try {
        return { passed: true, score: candidate.deterministicScore, reasons: [] };
      } finally {
        probe.leave();
      }
    },
    judgePair: async (left, right) => {
      await probe.enter();
      try {
        return left.payload.quality > right.payload.quality
          ? { winner: 'A', rationale: '左更高。' }
          : { winner: 'B', rationale: '右更高。' };
      } finally {
        probe.leave();
      }
    },
  });
  assert.equal(probe.peak, 1);
  assert.equal(result.stats.peakConcurrency, 1);
  assert.equal(result.stats.totalMatches, 10); // 5 人全循环
});

// ---------------------------------------------------------------------------
// 三、多选一 / 多选二 / 多样化多选三
// ---------------------------------------------------------------------------

test('selectTopK=1 时按交换位置对决选出唯一最优候选', async () => {
  const result = await runTournament({
    candidates: 6,
    selectTopK: 1,
    generate: payloadGenerator(slotIndex => ({ quality: [3, 9, 1, 7, 5, 2][slotIndex]! })),
    judgePair: qualityJudge(),
  });
  assert.equal(result.winners.length, 1);
  assert.equal(result.winners[0]!.id, 'cand-1');
  assert.equal(result.rankings[0]!.id, 'cand-1');
  assert.equal(result.rankings[0]!.wins, 5);
  assert.equal(result.rankings[0]!.positionBiasConflicts, 0);
  assert.equal(result.stats.totalMatches, 15);
  // 全循环每对恰好一战，正反两方向都跑过。
  assert.equal(new Set(result.matches.map(m => `${m.leftId}|${m.rightId}`)).size, 15);
  assert.ok(result.matches.every(m => m.reverseWinner !== undefined));
});

test('selectTopK=2 时返回两个胜者且排序稳定', async () => {
  const run = () => runTournament({
    candidates: 6,
    selectTopK: 2,
    generate: payloadGenerator(slotIndex => ({ quality: [3, 9, 1, 7, 5, 2][slotIndex]! })),
    judgePair: qualityJudge(),
  });
  const first = await run();
  const second = await run();
  assert.deepEqual(first.winners.map(w => w.id), ['cand-1', 'cand-3']);
  assert.deepEqual(second.winners.map(w => w.id), ['cand-1', 'cand-3']);
  assert.deepEqual(first.rankings.map(r => r.id), ['cand-1', 'cand-3', 'cand-4', 'cand-0', 'cand-5', 'cand-2']);
  assert.equal(first.traceDigest, second.traceDigest);
});

test('selectTopK=3 且提供 diversityKey 时优先取不同 key 的高排位候选', async () => {
  // 排名：cand-1(9) > cand-3(8) > cand-4(7) > cand-0(6) > cand-2(1)；
  // 多样性键：cand-1 / cand-3 / cand-0 同为「暖色」，cand-4 / cand-2 为「冷色」。
  const result = await runTournament({
    candidates: 5,
    selectTopK: 3,
    pairwiseSwap: false,
    generate: slot => ({
      id: `cand-${slot.slotIndex}`,
      payload: { quality: [6, 9, 1, 8, 7][slot.slotIndex]! },
      diversityKey: ['暖色', '暖色', '冷色', '暖色', '冷色'][slot.slotIndex]!,
    }),
    diversityKey: candidate => candidate.diversityKey ?? '',
    judgePair: qualityJudge(),
  });
  assert.equal(result.winners.length, 3);
  // 第一轮只认不重复的键：取最高排位的 cand-1（暖色），再取最高排位的冷色 cand-4。
  // 第二个冷色候选 cand-2 排位太低，不构成更高的多样化选择。第三个名额按排名
  // 补回下一个未选的最高排位 cand-3（暖色），长度精确等于 selectTopK。
  assert.deepEqual(result.winners.map(w => w.id), ['cand-1', 'cand-4', 'cand-3']);
});

test('diversityKey 返回非字符串时按配置错误拒绝，不把推荐交给不可信判据', async () => {
  await expectTournamentError(
    runTournament({
      candidates: 3,
      selectTopK: 2,
      pairwiseSwap: false,
      generate: payloadGenerator(() => ({ quality: 1 })),
      judgePair: qualityJudge(),
      diversityKey: () => 42 as unknown as string,
    }),
    'invalid_config',
  );
});

// ---------------------------------------------------------------------------
// 四、确定性门禁淘汰
// ---------------------------------------------------------------------------

test('确定性门禁淘汰低分候选并记录原因，合格数仍够时照常出结果', async () => {
  const result = await runTournament<{ quality: number }>({
    candidates: 6,
    selectTopK: 2,
    generate: payloadGenerator(slotIndex => ({ quality: slotIndex })),
    deterministicFilter: candidate => (candidate.slotIndex % 2 === 0
      ? { passed: true, score: candidate.slotIndex, reasons: [] }
      : { passed: false, score: candidate.slotIndex, reasons: ['分辨率不达标', '文案含违禁词'] }),
    judgePair: qualityJudge(),
  });
  assert.equal(result.stats.passedFilter, 3);
  assert.equal(result.stats.failedFilter, 3);
  assert.equal(result.rejected.length, 3);
  for (const rejection of result.rejected) {
    assert.equal(rejection.stage, 'filter');
    assert.ok(rejection.reasons.includes('分辨率不达标'));
  }
  assert.equal(result.winners.length, 2);
  // 存活者只有 3 个（0/2/4），全循环 3 场。
  assert.equal(result.stats.totalMatches, 3);
  assert.ok(result.rankings.every(r => r.slotIndex % 2 === 0));
});

test('门禁返回 passed:true 且附带诊断信息时，候选照常通过', async () => {
  // 真实门禁常把「分辨率 2048×2048，已达标」这类说明写进 reasons；它只是诊断信息，
  // 绝不能因此把整批合格候选清空。
  const result = await runTournament({
    candidates: 5,
    selectTopK: 2,
    generate: payloadGenerator(slotIndex => ({ quality: slotIndex })),
    deterministicFilter: () => ({ passed: true, score: 1, reasons: ['分辨率 2048×2048，已达标'] }),
    judgePair: qualityJudge(),
  });
  assert.equal(result.stats.passedFilter, 5);
  assert.equal(result.stats.failedFilter, 0);
  assert.deepEqual(result.rejected, []);
  assert.equal(result.winners.length, 2);
});

test('门禁抛错、返回畸形结构或缺原因时一律按淘汰处理（fail-closed）', async () => {
  const result = await runTournament({
    candidates: 5,
    selectTopK: 1,
    generate: payloadGenerator(slotIndex => ({ quality: slotIndex })),
    deterministicFilter: candidate => {
      if (candidate.slotIndex === 0) throw new Error('门禁崩了');
      if (candidate.slotIndex === 1) return null as unknown as never;
      if (candidate.slotIndex === 2) return { passed: 'yes' } as unknown as never;
      if (candidate.slotIndex === 3) return { passed: false, reasons: [] };
      return { passed: true, score: 100, reasons: [] };
    },
    judgePair: undefined,
  });
  assert.equal(result.stats.passedFilter, 1);
  assert.equal(result.stats.failedFilter, 4);
  assert.equal(result.winners.length, 1);
  assert.equal(result.winners[0]!.id, 'cand-4');
  const reasons = result.rejected.flatMap(item => item.reasons).join('\n');
  assert.match(reasons, /门禁异常/);
  assert.match(reasons, /必须返回对象/);
  assert.match(reasons, /passed 必须是布尔值/);
  assert.match(reasons, /未给出说明/);
});

test('存活数等于 selectTopK 时直接返回，不跑任何冗余对决', async () => {
  let judged = 0;
  const result = await runTournament({
    candidates: 4,
    selectTopK: 2,
    generate: payloadGenerator(slotIndex => ({ quality: slotIndex })),
    deterministicFilter: candidate => (candidate.slotIndex < 2
      ? { passed: true, score: candidate.slotIndex, reasons: [] }
      : { passed: false, reasons: ['淘汰'] }),
    judgePair: () => {
      judged += 1;
      return { winner: 'A', rationale: '不应被调用。' };
    },
  });
  assert.equal(judged, 0);
  assert.equal(result.stats.totalMatches, 0);
  assert.deepEqual(result.matches, []);
  assert.equal(result.winners.length, 2);
  // 无对决时按确定性分降序 → slotIndex 升序。
  assert.deepEqual(result.winners.map(w => w.id), ['cand-1', 'cand-0']);
});

// ---------------------------------------------------------------------------
// 五、Pairwise 交换位置：位置偏置检出
// ---------------------------------------------------------------------------

test('永远判 A 胜的坏裁判：全部对决记 tie 并标 positionBiasConflict', async () => {
  let calls = 0;
  const quality = [4, 9, 2, 7, 5];
  const result = await runTournament({
    candidates: 5,
    selectTopK: 2,
    generate: slot => ({
      id: `cand-${slot.slotIndex}`,
      payload: { quality: quality[slot.slotIndex]! },
      deterministicScore: quality[slot.slotIndex]!,
    }),
    judgePair: () => {
      calls += 1;
      return { winner: 'A', rationale: '第一个总是更好。' };
    },
  });
  // 5 人 10 场，每场正反两次调用。
  assert.equal(result.stats.totalMatches, 10);
  assert.equal(calls, 20);
  assert.ok(result.matches.every(m => m.forwardWinner === 'A'), '正向永远 A。');
  assert.ok(result.matches.every(m => m.reverseWinner === 'A'), '反向也永远 A。');
  assert.ok(result.matches.every(m => m.positionBiasConflict), '每场都应标记位置偏置。');
  assert.ok(result.matches.every(m => m.resolvedWinner === 'tie'), '偏置裁判不得判出任何胜者。');
  assert.ok(result.rankings.every(r => r.wins === 0 && r.losses === 0));
  assert.ok(result.rankings.every(r => r.ties === 4));
  assert.ok(result.rankings.every(r => r.positionBiasConflicts === 4));
  // 全平后只能按确定性分排序，绝不凭空产生胜者。
  assert.deepEqual(result.winners.map(w => w.id), ['cand-1', 'cand-3']);
});

test('只在一部分对决里放水的裁判：这些场次记 tie 并标偏置，其余照常判胜', async () => {
  const result = await runTournament<{ quality: number }>({
    candidates: 3,
    selectTopK: 1,
    generate: payloadGenerator(slotIndex => ({ quality: [6, 4, 2][slotIndex]! })),
    // 只要对决里出现 cand-2 就老老实实按质量判；其余场次一律选第一个参数（位置偏置）。
    judgePair: (left, right) => {
      if (left.id === 'cand-2' || right.id === 'cand-2') {
        return left.payload.quality > right.payload.quality
          ? { winner: 'A', rationale: '质量更高。' }
          : { winner: 'B', rationale: '质量更高。' };
      }
      return { winner: 'A', rationale: '永远选第一个。' };
    },
  });
  const conflicted = result.matches.filter(m => m.positionBiasConflict);
  assert.equal(conflicted.length, 1, '只有 cand-0 对 cand-1 那场是纯位置偏置。');
  assert.deepEqual(
    { left: conflicted[0]!.leftId, right: conflicted[0]!.rightId },
    { left: 'cand-0', right: 'cand-1' },
  );
  for (const match of conflicted) {
    assert.equal(match.resolvedWinner, 'tie');
    assert.ok(match.forwardWinner !== 'tie' && match.reverseWinner !== 'tie');
  }
  // 其余两场按质量判出胜者，不受偏置场次牵连：cand-0 胜 cand-2、cand-1 胜 cand-2。
  assert.equal(result.rankings.find(r => r.id === 'cand-0')!.wins, 1);
  assert.equal(result.rankings.find(r => r.id === 'cand-1')!.wins, 1);
  assert.equal(result.rankings.find(r => r.id === 'cand-2')!.losses, 2);
  // 偏置那场记平，所以两个人的平局数各 1。
  assert.equal(result.rankings.find(r => r.id === 'cand-0')!.ties, 1);
  assert.equal(result.rankings.find(r => r.id === 'cand-1')!.ties, 1);
  // 胜者仍是质量最高、且在诚实对决里被双向确认的 cand-0。
  assert.equal(result.winners[0]!.id, 'cand-0');
});

test('pairwiseSwap=false 时只跑正向，不做位置偏置判定', async () => {
  let calls = 0;
  const result = await runTournament<{ quality: number }>({
    candidates: 4,
    selectTopK: 1,
    pairwiseSwap: false,
    generate: payloadGenerator(slotIndex => ({ quality: [1, 4, 2, 3][slotIndex]! })),
    judgePair: (left, right) => {
      calls += 1;
      return left.payload.quality > right.payload.quality
        ? { winner: 'A', rationale: '左更高。' }
        : { winner: 'B', rationale: '右更高。' };
    },
  });
  assert.equal(calls, 6);
  assert.ok(result.matches.every(m => m.reverseWinner === undefined));
  assert.ok(result.matches.every(m => m.positionBiasConflict === false));
  assert.equal(result.winners[0]!.id, 'cand-1');
});

test('裁判抛错或返回畸形结论按「无有效证据」记 tie，不凭空判胜', async () => {
  const result = await runTournament({
    candidates: 3,
    selectTopK: 1,
    generate: payloadGenerator(slotIndex => ({ quality: [3, 1, 2][slotIndex]! })),
    judgePair: (left) => {
      if (left.id === 'cand-0') throw new Error('裁判超时');
      if (left.id === 'cand-1') return { winner: 'maybe', rationale: '乱写' } as unknown as never;
      return { winner: 'A', rationale: '正常结论。' };
    },
  });
  assert.ok(result.matches.length === 3);
  const failureRationales = result.matches.flatMap(m => m.rationales).join('\n');
  assert.match(failureRationales, /裁判调用失败/);
  assert.match(failureRationales, /winner 必须是 A\/B\/tie/);
  assert.equal(result.winners.length, 1);
});

test('单向平局或单向裁判失败时同样记 tie 并标 positionBiasConflict（未经双向确认）', async () => {
  // 坏裁判只在 cand-0 出现在第一参数时才作答，其余方向一律判平；只有 cand-1 对
  // cand-2 那场两个方向都诚实。于是同一局里同时出现「未被双向确认」与「被双向确认」
  // 两类场次，可以逐场核对判定口径。
  const result = await runTournament<{ quality: number }>({
    candidates: 3,
    selectTopK: 1,
    generate: payloadGenerator(slotIndex => ({ quality: [3, 2, 1][slotIndex]! })),
    judgePair: (left, right) => {
      const honest = (): PairwiseJudgeVerdict => (left.payload.quality > right.payload.quality
        ? { winner: 'A', rationale: '左更高。' }
        : { winner: 'B', rationale: '右更高。' });
      if (left.id === 'cand-0' || right.id === 'cand-0') {
        return left.id === 'cand-0' ? honest() : { winner: 'tie', rationale: '这一侧看不出差别。' };
      }
      return honest();
    },
  });
  const withCand0 = result.matches.filter(m => m.leftId === 'cand-0' || m.rightId === 'cand-0');
  assert.equal(withCand0.length, 2);
  for (const match of withCand0) {
    assert.equal(match.resolvedWinner, 'tie', '未被双向确认的场次不得判胜。');
    assert.equal(match.positionBiasConflict, true, '未经双向确认的场次必须标偏置。');
    assert.ok(match.forwardWinner !== 'tie' && match.reverseWinner === 'tie');
  }
  // 诚实的双向一致仍然计胜：cand-1 对 cand-2，正向判 A、反向判 B，两次都指向 cand-1。
  const honest = result.matches.find(m => [m.leftId, m.rightId].sort().join('|') === 'cand-1|cand-2');
  assert.ok(honest);
  assert.equal(honest.forwardWinner, 'A');
  assert.equal(honest.reverseWinner, 'B');
  assert.equal(honest.resolvedWinner, 'left');
  assert.equal(honest.positionBiasConflict, false);
  // 未被双向确认的场次一律记平，因此 cand-0 一场未胜（两平）；cand-1 赢下唯一一场
  // 被双向确认的对决，按「wins 降序」居首——没有证据的候选不会被抬成胜者。
  assert.equal(result.winners[0]!.id, 'cand-1');
  assert.equal(result.rankings.find(r => r.id === 'cand-0')!.wins, 0);
  assert.equal(result.rankings.find(r => r.id === 'cand-0')!.ties, 2);
  assert.equal(result.rankings.find(r => r.id === 'cand-1')!.wins, 1);
});

// ---------------------------------------------------------------------------
// 六、局部生成失败容错与存活不足 fail-closed
// ---------------------------------------------------------------------------

test('局部生成失败只淘汰该候选，存活数仍够时整局继续', async () => {
  const result = await runTournament({
    candidates: 8,
    selectTopK: 2,
    generate: slot => {
      if (slot.slotIndex === 2) throw new Error('模型 502');
      if (slot.slotIndex === 5) return { id: '  ', payload: { quality: 0 } };
      return { id: `cand-${slot.slotIndex}`, payload: { quality: slot.slotIndex } };
    },
    judgePair: qualityJudge(),
  });
  assert.equal(result.stats.requested, 8);
  assert.equal(result.stats.generated, 6);
  assert.equal(result.stats.failedGenerate, 2);
  assert.equal(result.stats.passedFilter, 6);
  assert.equal(result.winners.length, 2);
  assert.equal(result.winners[0]!.id, 'cand-7');
  const generateRejections = result.rejected.filter(item => item.stage === 'generate');
  assert.equal(generateRejections.length, 2);
  assert.match(generateRejections.map(item => item.reasons.join()).join('\n'), /模型 502/);
  assert.match(generateRejections.map(item => item.reasons.join()).join('\n'), /id 必须是非空字符串/);
});

test('重复 id 只保留首个槽位，其余按生成阶段淘汰（不静默合并）', async () => {
  const result = await runTournament({
    candidates: 4,
    selectTopK: 3,
    generate: slot => ({ id: slot.slotIndex === 3 ? 'cand-0' : `cand-${slot.slotIndex}`, payload: { quality: slot.slotIndex } }),
    judgePair: qualityJudge(),
  });
  assert.equal(result.stats.generated, 3);
  assert.equal(result.stats.failedGenerate, 1);
  const duplicate = result.rejected.find(item => item.stage === 'generate');
  assert.ok(duplicate);
  assert.equal(duplicate.id, 'cand-0');
  assert.match(duplicate.reasons.join(), /重复/);
  // 存活 3 个恰好等于 selectTopK，不跑对决；无确定性分时按 slotIndex 升序。
  assert.equal(result.stats.totalMatches, 0);
  assert.deepEqual(result.winners.map(w => w.id), ['cand-0', 'cand-1', 'cand-2']);
});

test('载荷不可确定性序列化时在生成阶段淘汰，不拖到摘要计算', async () => {
  const result = await runTournament<unknown>({
    candidates: 4,
    selectTopK: 2,
    generate: slot => {
      // BigInt 无法 JSON.stringify；自引用对象会无限递归。
      if (slot.slotIndex === 1) return { id: 'bigint', payload: { value: 1n } };
      if (slot.slotIndex === 2) {
        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        return { id: 'cyclic', payload: cyclic };
      }
      return { id: `cand-${slot.slotIndex}`, payload: { quality: slot.slotIndex } };
    },
    judgePair: (left, right) => {
      const leftQuality = (left.payload as { quality?: number }).quality ?? 0;
      const rightQuality = (right.payload as { quality?: number }).quality ?? 0;
      if (leftQuality === rightQuality) return { winner: 'tie', rationale: '质量相同。' };
      return { winner: leftQuality > rightQuality ? 'A' : 'B', rationale: '质量更高。' };
    },
  });
  assert.equal(result.stats.failedGenerate, 2);
  assert.equal(result.winners.length, 2);
  assert.match(result.rejected.map(item => item.reasons.join()).join('\n'), /无法确定性序列化/);
});

test('存活候选不足 selectTopK 时抛 insufficient_candidates，绝不拿更少候选凑数', async () => {
  const error = await expectTournamentError(
    runTournament({
      candidates: 6,
      selectTopK: 3,
      generate: slot => {
        if (slot.slotIndex < 4) throw new Error('全部失败');
        return { id: `cand-${slot.slotIndex}`, payload: { quality: slot.slotIndex } };
      },
    }),
    'insufficient_candidates',
  );
  assert.equal(error.details.passedFilter, 2);
  assert.equal(error.details.selectTopK, 3);
  // 边界：存活 3、要 3 恰好够，不抛错。
  const ok = await runTournament({
    candidates: 6,
    selectTopK: 3,
    generate: slot => {
      if (slot.slotIndex < 3) throw new Error('全部失败');
      return { id: `cand-${slot.slotIndex}`, payload: { quality: slot.slotIndex } };
    },
  });
  assert.equal(ok.winners.length, 3);
  // 门禁把所有候选淘汰同样是 insufficient_candidates。
  await expectTournamentError(
    runTournament({
      candidates: 3,
      selectTopK: 2,
      generate: payloadGenerator(() => ({ quality: 1 })),
      deterministicFilter: () => ({ passed: false, reasons: ['全灭'] }),
    }),
    'insufficient_candidates',
  );
});

// ---------------------------------------------------------------------------
// 七、存活 > 8 时的分组晋级赛
// ---------------------------------------------------------------------------

test('存活 12 个且无确定性分时走 4 组小组赛 + 8 强决赛全循环，不对决爆炸', async () => {
  const result = await runTournament({
    candidates: 12,
    selectTopK: 2,
    generate: payloadGenerator(slotIndex => ({ quality: slotIndex })),
    judgePair: qualityJudge(),
  });
  // 4 组 × C(3,2)=3 场 = 12 场小组赛；8 强决赛必须是真全循环 C(8,2)=28 场，
  // 即每位决赛选手场次严格相等（各 7 场），名次才不会被「小组多打一场」抬高。
  const groupMatchCount = GROUP_COUNT * (3 * 2) / 2;
  const finalPairs = (FULL_BRACKET_SIZE * (FULL_BRACKET_SIZE - 1)) / 2;
  assert.equal(result.stats.totalMatches, groupMatchCount + finalPairs);
  assert.ok(result.stats.totalMatches < (12 * 11) / 2, '必须显著少于全循环 66 场。');
  // 决赛选手的分区账（决定名次的那本）场次严格相等：各 7 场。公开的 wins/ties/losses
  // 就是这本账，`matches` 另给出含小组赛的全部场次（2 + 7 = 9）。
  const finalists = new Set(result.matches.slice(groupMatchCount).flatMap(m => [m.leftId, m.rightId]));
  assert.equal(finalists.size, GROUP_COUNT * GROUP_ADVANCE);
  for (const ranking of result.rankings) {
    if (!finalists.has(ranking.id)) continue;
    assert.equal(
      ranking.wins + ranking.ties + ranking.losses,
      FULL_BRACKET_SIZE - 1,
      `${ranking.id} 的决赛分区账应恰好 7 场。`,
    );
    assert.equal(ranking.matches, 2 + (FULL_BRACKET_SIZE - 1), `${ranking.id} 总场次应为 9。`);
  }
  assert.equal(result.winners.length, 2);
  assert.equal(result.winners[0]!.id, 'cand-11');
  assert.equal(result.winners[1]!.id, 'cand-10');
});

test('分组规模不等（存活 10，切分 3/2/3/2）不会让 3 人组的晋级者压过更强的对手', async () => {
  // 10 个存活按排名切成 (3,2,3,2) 四组 → 小组赛 C(3,2)+C(2,2)+C(3,2)+C(2,2)=3+1+3+1=8 场。
  // 3 人组的晋级者比 2 人组多赢一场未晋级的弱对手；若按总胜场排序，cand-7（3 人组）
  // 会盖过质量更高、且头对头战胜它的 cand-8。
  const result = await runTournament({
    candidates: 10,
    selectTopK: 2,
    generate: payloadGenerator(slotIndex => ({ quality: slotIndex })),
    judgePair: qualityJudge(),
  });
  const finalPairs = (FULL_BRACKET_SIZE * (FULL_BRACKET_SIZE - 1)) / 2;
  assert.equal(result.stats.totalMatches, 8 + finalPairs, '小组 8 场 + 决赛 28 场。');
  assert.deepEqual(result.winners.map(w => w.id), ['cand-9', 'cand-8']);
  // cand-8 在决赛里直接战胜 cand-7，名次必须在 cand-7 之前。
  const rankOf = (id: string) => result.rankings.find(r => r.id === id)!.rank;
  assert.ok(rankOf('cand-8') < rankOf('cand-7'), 'cand-8 应排在 cand-7 之前。');
  const headToHead = result.matches.filter(
    m => [m.leftId, m.rightId].sort().join('|') === 'cand-7|cand-8',
  );
  assert.ok(headToHead.length >= 1);
});

test('全员全平且无确定性分时走分组路径，胜者不被「3 人组多一个平局」抬高', async () => {
  // 10 个存活、全员无分 → 按排名切成 (3,2,3,2)。3 人组每人比 2 人组多打一场（多一个 tie）；
  // 若按绝对 tie 数排序，3 人组里 slotIndex 靠后的候选会盖过 2 人组里靠前的候选。
  // 正确口径：全平后按 slotIndex 升序，名次与分组规模无关。
  const result = await runTournament({
    candidates: 10,
    selectTopK: 3,
    generate: payloadGenerator(() => ({ quality: 0 })),
    judgePair: () => ({ winner: 'tie', rationale: '旗鼓相当。' }),
  });
  // 该场景确实走了分组路径（小组 8 场 + 决赛 28 场 = 36），不是按分截断的 28 场。
  const finalPairs = (FULL_BRACKET_SIZE * (FULL_BRACKET_SIZE - 1)) / 2;
  assert.equal(result.stats.totalMatches, 8 + finalPairs, '必须是分组路径的 36 场。');
  // 切分为 [0,1,2] [3,4] [5,6,7] [8,9]，每组前 2 进决赛 → [0,1] [3,4] [5,6] [8,9]；
  // cand-2 在自己组里排第三淘汰，cand-7 同理。全平后决赛名次按 slotIndex，前三为 0/1/3。
  assert.deepEqual(result.winners.map(w => w.id), ['cand-0', 'cand-1', 'cand-3']);
  // 决赛选手：stage='final'，公开账各 7 平（场次严格相等）。
  const finalists = result.rankings.filter(r => r.stage === 'final');
  assert.equal(finalists.length, GROUP_COUNT * GROUP_ADVANCE);
  assert.ok(finalists.every(r => r.ties === FULL_BRACKET_SIZE - 1 && r.wins === 0 && r.losses === 0));
  // 决赛选手在自己的小组里名次为 1 或 2（他们正是各组前 2）。
  assert.ok(finalists.every(r => r.groupRank !== null && r.groupRank <= GROUP_ADVANCE));
  // 小组赛淘汰者：stage='group'，带组内名次（第 2 名起），且一律排在决赛选手之后。
  const eliminated = result.rankings.filter(r => r.stage === 'group');
  assert.equal(eliminated.length, 10 - GROUP_COUNT * GROUP_ADVANCE);
  assert.ok(eliminated.every(r => r.groupRank !== null && r.groupRank >= 2));
  // 淘汰者都真打过小组赛，matches 至少 1 场（2 人组第 2 名打 1 场，3 人组第 3 名打 2 场）。
  assert.ok(eliminated.every(r => r.matches >= 1));
  assert.ok(Math.max(...finalists.map(r => r.rank)) < Math.min(...eliminated.map(r => r.rank)));
  // 淘汰者的名次严格按组内名次：第 2 名一律排在所有第 3 名之前，与分组规模无关。
  const byRank = [...eliminated].sort((a, b) => a.rank - b.rank);
  for (let index = 1; index < byRank.length; index += 1) {
    assert.ok(
      (byRank[index - 1]!.groupRank ?? 0) <= (byRank[index]!.groupRank ?? 0),
      '淘汰者必须按组内名次非降序排列。',
    );
  }
  // 同阶段内按公开账（wins → ties → slotIndex）重排与 rank 一致。
  for (const tier of [finalists, eliminated]) {
    const sorted = [...tier].sort((a, b) => (a.wins !== b.wins
      ? b.wins - a.wins
      : a.ties !== b.ties ? b.ties - a.ties : a.slotIndex - b.slotIndex));
    assert.deepEqual(sorted.map(r => r.id), tier.map(r => r.id), '同一阶段内按公开账重排应与 rank 一致。');
  }
});

test('按分截断的淘汰者标 stage=cut 且一场未打，不与小组赛淘汰者混淆', async () => {
  // 12 个存活、全员有分 → 按分截 8 强。被截的 4 个一场未打，必须标 cut 而不是 group，
  // 否则下游按 stage==='group' 展示「小组赛淘汰 + 战绩」会读到 0-0-0 的错误标签。
  const result = await runTournament({
    candidates: 12,
    selectTopK: 2,
    generate: slot => ({
      id: `cand-${slot.slotIndex}`,
      payload: { quality: slot.slotIndex },
      deterministicScore: 100 - slot.slotIndex,
    }),
    judgePair: qualityJudge(),
  });
  const cut = result.rankings.filter(r => r.stage === 'cut');
  assert.equal(cut.length, 12 - FULL_BRACKET_SIZE);
  assert.ok(cut.every(r => r.groupRank === null));
  assert.ok(cut.every(r => r.matches === 0 && r.wins === 0 && r.ties === 0 && r.losses === 0));
  assert.ok(cut.every(r => r.eligible === false));
  // 决赛选手都被标 final，且 stage 序把它们排在 cut 之前。
  assert.ok(Math.max(...result.rankings.filter(r => r.stage === 'final').map(r => r.rank))
    < Math.min(...cut.map(r => r.rank)));
  // 公开字段仍能完整重建 rank。
  const STAGE: Readonly<Record<string, number>> = { final: 0, group: 1, cut: 2, none: 3 };
  const resorted = [...result.rankings].sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (a.stage !== b.stage) return STAGE[a.stage]! - STAGE[b.stage]!;
    if (a.stage === 'group' && a.groupRank !== b.groupRank) return (a.groupRank ?? 0) - (b.groupRank ?? 0);
    if (a.wins !== b.wins) return b.wins - a.wins;
    if (a.ties !== b.ties) return b.ties - a.ties;
    if ((a.deterministicScore ?? 0) !== (b.deterministicScore ?? 0)) {
      return (b.deterministicScore ?? 0) - (a.deterministicScore ?? 0);
    }
    return a.slotIndex - b.slotIndex;
  });
  assert.deepEqual(resorted.map(r => r.id), result.rankings.map(r => r.id));
});

test('稀疏确定性分（只有个别候选有分）不得按 0 计把强候选挤出决赛', async () => {
  // 12 个存活、只有 cand-0 带分：若按「有分即截 8 强」处理，缺分者按 0 计会被
  // slotIndex 任意截掉，质量最高的 cand-11 根本进不了决赛。正确口径是退回分组循环。
  const result = await runTournament({
    candidates: 12,
    selectTopK: 1,
    generate: slot => ({
      id: `cand-${slot.slotIndex}`,
      payload: { quality: slot.slotIndex },
      ...(slot.slotIndex === 0 ? { deterministicScore: 1 } : {}),
    }),
    judgePair: qualityJudge(),
  });
  assert.equal(result.winners[0]!.id, 'cand-11', '质量最高的候选必须进决赛并胜出。');
  // 走的是分组路径（40 场），不是按分截断（28 场）。
  assert.ok(result.stats.totalMatches > (FULL_BRACKET_SIZE * (FULL_BRACKET_SIZE - 1)) / 2);
});

test('存活 12 个且全员有确定性分时按分截 8 强直接决赛', async () => {
  // 确定性分与质量相反：晋级只由确定性分决定，最终名次由对决决定。
  const result = await runTournament({
    candidates: 12,
    selectTopK: 2,
    generate: slot => ({
      id: `cand-${slot.slotIndex}`,
      payload: { quality: slot.slotIndex },
      deterministicScore: 100 - slot.slotIndex,
    }),
    judgePair: qualityJudge(),
  });
  const finalMatchCount = (FULL_BRACKET_SIZE * (FULL_BRACKET_SIZE - 1)) / 2;
  assert.equal(result.stats.totalMatches, finalMatchCount);
  const played = new Set(result.matches.flatMap(m => [m.leftId, m.rightId]));
  assert.equal(played.size, FULL_BRACKET_SIZE);
  // 分最高的是 cand-0..cand-7，cand-8..cand-11 未进决赛。
  for (const id of ['cand-8', 'cand-9', 'cand-10', 'cand-11']) {
    assert.ok(!played.has(id), `${id} 不应进入决赛。`);
  }
  // 决赛里质量最高的 cand-7 胜出。
  assert.equal(result.winners[0]!.id, 'cand-7');
});

test('存活恰好 8 个时做全循环，不做收缩', async () => {
  const result = await runTournament({
    candidates: FULL_BRACKET_SIZE,
    selectTopK: 3,
    generate: payloadGenerator(slotIndex => ({ quality: slotIndex })),
    judgePair: qualityJudge(),
  });
  assert.equal(result.stats.totalMatches, (FULL_BRACKET_SIZE * (FULL_BRACKET_SIZE - 1)) / 2);
  assert.deepEqual(result.winners.map(w => w.id), ['cand-7', 'cand-6', 'cand-5']);
});

// ---------------------------------------------------------------------------
// 八、AbortSignal 中止
// ---------------------------------------------------------------------------

test('已中止的信号在进入时立即抛 aborted，且一次外部调用都不发生', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const error = await expectTournamentError(
    runTournament({
      candidates: 4,
      selectTopK: 1,
      signal: controller.signal,
      generate: slot => {
        calls += 1;
        return { id: `cand-${slot.slotIndex}`, payload: { quality: slot.slotIndex } };
      },
    }),
    'aborted',
  );
  assert.equal(calls, 0, '中止后不得再发起生成调用。');
  assert.match(error.message, /中止/);
});

test('生成中途中止整局抛 aborted，不返回残缺结果', async () => {
  const controller = new AbortController();
  const started: number[] = [];
  const pending = runTournament({
    candidates: 10,
    selectTopK: 2,
    maxConcurrency: 2,
    signal: controller.signal,
    generate: async slot => {
      started.push(slot.slotIndex);
      await tick(5);
      if (started.length === 3) controller.abort();
      return { id: `cand-${slot.slotIndex}`, payload: { quality: slot.slotIndex } };
    },
  });
  await expectTournamentError(pending, 'aborted');
  assert.ok(started.length < 10, '中止后不应再继续生成全部候选。');
});

test('门禁阶段中止同样抛 aborted，且不进入对决', async () => {
  const controller = new AbortController();
  let judged = 0;
  await expectTournamentError(
    runTournament({
      candidates: 4,
      selectTopK: 1,
      signal: controller.signal,
      generate: payloadGenerator(slotIndex => ({ quality: slotIndex })),
      deterministicFilter: () => {
        controller.abort();
        return { passed: true, reasons: [] };
      },
      judgePair: () => {
        judged += 1;
        return { winner: 'A', rationale: '不应被调用。' };
      },
    }),
    'aborted',
  );
  assert.equal(judged, 0);
});

test('中止后不再发起新的门禁与裁判调用，已排队的名额也不会打出去', async () => {
  const controller = new AbortController();
  let filterCalls = 0;
  let judgeCalls = 0;
  await expectTournamentError(
    runTournament({
      candidates: 10,
      selectTopK: 2,
      maxConcurrency: 3,
      signal: controller.signal,
      generate: async slot => {
        // 第 4 个候选生成完成时中止，此时还有 6 个名额在排队。
        if (slot.slotIndex === 3) controller.abort();
        return { id: `cand-${slot.slotIndex}`, payload: { quality: slot.slotIndex } };
      },
      deterministicFilter: async () => {
        filterCalls += 1;
        await tick(1);
        return { passed: true, reasons: [] };
      },
      judgePair: () => {
        judgeCalls += 1;
        return { winner: 'A', rationale: '不应被调用。' };
      },
    }),
    'aborted',
  );
  // 中止发生在生成阶段，门禁与裁判一次都不该进入。
  assert.equal(filterCalls, 0, '生成阶段中止后不得再发起门禁调用。');
  assert.equal(judgeCalls, 0, '生成阶段中止后不得再发起裁判调用。');
});

test('用户回调自己抛 TournamentError(aborted) 但外层未中止时，按局部失败处理', async () => {
  // 生成器内部可能跑了一个被中止的子锦标赛并把异常原样上抛；外层信号没中止，
  // 就不能整局停下，只能淘汰这个候选。
  const result = await runTournament({
    candidates: 5,
    selectTopK: 2,
    generate: slot => {
      if (slot.slotIndex === 1) throw new TournamentError('aborted', '子锦标赛被中止。');
      return { id: `cand-${slot.slotIndex}`, payload: { quality: slot.slotIndex } };
    },
    judgePair: qualityJudge(),
  });
  assert.equal(result.stats.failedGenerate, 1);
  assert.equal(result.stats.passedFilter, 4);
  assert.equal(result.winners.length, 2);
  assert.match(result.rejected.map(item => item.reasons.join()).join('\n'), /生成失败/);

  // 门禁抛同类异常同样只淘汰该候选，不把整局拖进中止。
  const filtered = await runTournament<{ quality: number }>({
    candidates: 5,
    selectTopK: 2,
    generate: payloadGenerator(slotIndex => ({ quality: slotIndex })),
    deterministicFilter: candidate => {
      if (candidate.slotIndex === 0) throw new TournamentError('aborted', '子任务中止。');
      return { passed: true, score: candidate.slotIndex, reasons: [] };
    },
    judgePair: qualityJudge(),
  });
  assert.equal(filtered.stats.failedFilter, 1);
  assert.equal(filtered.winners.length, 2);
});

// ---------------------------------------------------------------------------
// 九、traceDigest 稳定性
// ---------------------------------------------------------------------------

test('traceDigest 与并发度、完成顺序无关：同输入同摘要', async () => {
  const build = (maxConcurrency: number, delays: Readonly<Record<number, number>>) => ({
    candidates: 6,
    selectTopK: 2,
    maxConcurrency,
    generate: async (slot: { slotIndex: number; perspective: string }) => {
      await tick(delays[slot.slotIndex] ?? 0);
      return {
        id: `cand-${slot.slotIndex}`,
        payload: { quality: [3, 9, 1, 7, 5, 2][slot.slotIndex]! },
        metadata: { slot: slot.slotIndex },
      };
    },
    judgePair: qualityJudge<{ quality: number }>(),
  });
  const serial = await runTournament(build(1, { 0: 5, 1: 0, 2: 3, 3: 1, 4: 4, 5: 2 }));
  const parallel = await runTournament(build(6, { 0: 0, 1: 5, 2: 0, 3: 4, 4: 0, 5: 3 }));
  assert.equal(serial.traceDigest, parallel.traceDigest);
  assert.match(serial.traceDigest, /^[0-9a-f]{64}$/);
  // 峰值并发不同，但摘要刻意不纳入这一类运行时量。
  assert.notEqual(serial.stats.peakConcurrency, parallel.stats.peakConcurrency);
  // 重复运行同一配置仍稳定。
  const rerun = await runTournament(build(6, { 0: 0, 1: 5, 2: 0, 3: 4, 4: 0, 5: 3 }));
  assert.equal(rerun.traceDigest, parallel.traceDigest);
});

test('候选载荷改一个字节，traceDigest 随之改变', async () => {
  const base = {
    candidates: 3,
    selectTopK: 1,
    generate: (slot: { slotIndex: number }) => ({
      id: `cand-${slot.slotIndex}`,
      payload: { text: `文案-${slot.slotIndex}` },
      deterministicScore: slot.slotIndex,
    }),
  };
  const first = await runTournament(base);
  const changed = await runTournament({
    ...base,
    generate: (slot: { slotIndex: number }) => ({
      id: `cand-${slot.slotIndex}`,
      payload: { text: slot.slotIndex === 1 ? '文案-1改' : `文案-${slot.slotIndex}` },
      deterministicScore: slot.slotIndex,
    }),
  });
  assert.notEqual(first.traceDigest, changed.traceDigest);
  // 元数据改动同样应换摘要。
  const metaChanged = await runTournament({
    ...base,
    generate: (slot: { slotIndex: number }) => ({
      id: `cand-${slot.slotIndex}`,
      payload: { text: `文案-${slot.slotIndex}` },
      deterministicScore: slot.slotIndex,
      metadata: { reviewer: slot.slotIndex === 0 ? '甲' : '乙' },
    }),
  });
  assert.notEqual(first.traceDigest, metaChanged.traceDigest);
});

test('traceDigest 对键序不敏感：canonicalJson 口径一致', async () => {
  const build = (payload: Record<string, unknown>) => runTournament({
    candidates: 2,
    selectTopK: 1,
    generate: slot => ({ id: `cand-${slot.slotIndex}`, payload: { ...payload }, deterministicScore: slot.slotIndex }),
  });
  const left = await build({ alpha: 1, beta: 2 });
  const right = await build({ beta: 2, alpha: 1 });
  assert.equal(left.traceDigest, right.traceDigest);
});

// ---------------------------------------------------------------------------
// 十、结果结构与统计自洽
// ---------------------------------------------------------------------------

test('结果结构与统计字段自洽：胜者数精确等于 selectTopK，统计恒等式成立', async () => {
  const result = await runTournament({
    candidates: 9,
    selectTopK: 4,
    maxConcurrency: 4,
    perspectives: ['正面', '背面', '侧面'],
    generate: slot => ({
      id: `cand-${slot.slotIndex}`,
      payload: { quality: slot.slotIndex, perspective: slot.perspective },
      deterministicScore: slot.slotIndex,
      diversityKey: String(slot.slotIndex % 3),
      metadata: { perspective: slot.perspective },
    }),
    deterministicFilter: candidate => (candidate.slotIndex === 4
      ? { passed: false, reasons: ['尺寸不符'] }
      : { passed: true, score: candidate.deterministicScore, reasons: [] }),
    judgePair: qualityJudge<{ quality: number }>(),
  });
  assert.equal(result.winners.length, result.rankings.length > 0 ? 4 : 0);
  assert.equal(result.stats.requested, 9);
  assert.equal(result.stats.generated, 9);
  assert.equal(result.stats.failedGenerate + result.stats.passedFilter + result.stats.failedFilter, 9);
  assert.equal(result.stats.failedFilter, 1);
  assert.equal(result.stats.totalMatches, result.matches.length);
  assert.ok(result.stats.peakConcurrency <= 4);
  assert.ok(result.stats.durationMs >= 0);
  // 排名名次从 1 起连续；这本账是「决定名次的分区账」，恒等式按 `matches` 核对。
  assert.deepEqual(result.rankings.map(r => r.rank), result.rankings.map((_, index) => index + 1));
  const playedMatches = result.rankings.reduce((sum, r) => sum + r.matches, 0);
  assert.equal(playedMatches, result.stats.totalMatches * 2, '每人 matches 之和应等于每场对决两人次之和。');
  const wins = result.rankings.reduce((sum, r) => sum + r.wins, 0);
  const losses = result.rankings.reduce((sum, r) => sum + r.losses, 0);
  assert.equal(wins, losses);
  // 公开字段足以完整重建 rank：阶段序 → （小组赛内）组内名次 → wins → ties → 分 → slotIndex。
  const STAGE_ORDER: Readonly<Record<string, number>> = { final: 0, group: 1, none: 2 };
  const resorted = [...result.rankings].sort((a, b) => {
    if (a.stage !== b.stage) return STAGE_ORDER[a.stage]! - STAGE_ORDER[b.stage]!;
    if (a.stage === 'group' && a.groupRank !== b.groupRank) return (a.groupRank ?? 0) - (b.groupRank ?? 0);
    if (a.wins !== b.wins) return b.wins - a.wins;
    if (a.ties !== b.ties) return b.ties - a.ties;
    if ((a.deterministicScore ?? 0) !== (b.deterministicScore ?? 0)) {
      return (b.deterministicScore ?? 0) - (a.deterministicScore ?? 0);
    }
    return a.slotIndex - b.slotIndex;
  });
  assert.deepEqual(resorted.map(r => r.id), result.rankings.map(r => r.id), '公开字段应能完整重建 rank。');
  // 视角按槽位循环注入。
  assert.deepEqual(
    result.winners.map(w => w.perspective),
    result.winners.map(w => ['正面', '背面', '侧面'][w.slotIndex % 3]),
  );
});
