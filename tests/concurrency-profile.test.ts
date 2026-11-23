import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acceptsConcurrencyConfig,
  CONCURRENCY_MODES,
  CONCURRENCY_POINTS,
  CONCURRENCY_PRESET_IDS,
  CONCURRENCY_PRESETS,
  concurrencyConfigSchema,
  getConcurrencyPreset,
  listConcurrencyPoints,
  MAX_CANDIDATES_CEILING,
  MAX_CONCURRENCY_CEILING,
  MAX_CRITIC_PANELS_CEILING,
  MAX_TOP_K_CEILING,
  parseConcurrencyConfig,
  pointOverrideSchema,
  resolvePointPolicy,
  TOURNAMENT_STRATEGIES,
  type ConcurrencyConfig,
  type ConcurrencyPresetId,
} from '../src/orchestration/concurrency-profile.ts';

// 本测试只覆盖纯函数：不依赖数据库、网络、文件系统或环境变量。

function resolve(config: unknown, pointId: string, runOverride?: unknown) {
  return resolvePointPolicy(config as ConcurrencyConfig, pointId, runOverride);
}

// ---------------------------------------------------------------------------
// 一、三档预设不变式
// ---------------------------------------------------------------------------

test('三档预设齐备，数值与设计口径逐项一致', () => {
  assert.deepEqual([...CONCURRENCY_PRESET_IDS], ['low', 'medium', 'high']);
  for (const id of CONCURRENCY_PRESET_IDS) {
    assert.equal(getConcurrencyPreset(id).id, id);
  }
  assert.deepEqual(
    { ...CONCURRENCY_PRESETS.low },
    {
      id: 'low',
      maxTotalConcurrency: 16,
      maxTaskConcurrency: 4,
      reservedInteractiveSlots: 4,
      defaultCandidates: 3,
      defaultTopK: 1,
      pairwiseSwap: false,
      codeCandidates: 1,
      codeReviewPerspectives: 2,
      rsiNonPgConcurrency: 8,
    },
  );
  assert.deepEqual(
    { ...CONCURRENCY_PRESETS.medium },
    {
      id: 'medium',
      maxTotalConcurrency: 40,
      maxTaskConcurrency: 12,
      reservedInteractiveSlots: 10,
      defaultCandidates: 6,
      defaultTopK: 2,
      pairwiseSwap: true,
      codeCandidates: 2,
      codeReviewPerspectives: 3,
      rsiNonPgConcurrency: 32,
    },
  );
  assert.deepEqual(
    { ...CONCURRENCY_PRESETS.high },
    {
      id: 'high',
      maxTotalConcurrency: 72,
      maxTaskConcurrency: 24,
      reservedInteractiveSlots: 18,
      defaultCandidates: 12,
      defaultTopK: 2,
      pairwiseSwap: true,
      codeCandidates: 3,
      codeReviewPerspectives: 5,
      rsiNonPgConcurrency: 72,
    },
  );
});

test('三档预设的跨字段不变式：并发随档位单调、预留槽位严格小于整机、RSI 不超整机', () => {
  const order: readonly ConcurrencyPresetId[] = ['low', 'medium', 'high'];
  let previous: (typeof CONCURRENCY_PRESETS)[ConcurrencyPresetId] | null = null;
  for (const id of order) {
    const preset = CONCURRENCY_PRESETS[id];
    assert.ok(preset.maxTotalConcurrency <= MAX_CONCURRENCY_CEILING, `${id} 整机并发不得超过天花板`);
    assert.ok(preset.maxTaskConcurrency <= preset.maxTotalConcurrency, `${id} 单任务并发不得超过整机`);
    assert.ok(preset.reservedInteractiveSlots < preset.maxTotalConcurrency, `${id} 预留槽位必须留出可派单余量`);
    assert.ok(preset.reservedInteractiveSlots >= 1, `${id} 必须为交互式派单预留槽位`);
    assert.ok(preset.defaultTopK <= preset.defaultCandidates, `${id} 默认选取数不得超过默认候选数`);
    assert.ok(preset.defaultCandidates <= MAX_CANDIDATES_CEILING, `${id} 默认候选数不得超过天花板`);
    assert.ok(preset.rsiNonPgConcurrency <= preset.maxTotalConcurrency, `${id} RSI 并发不得超过整机`);
    assert.ok(preset.codeCandidates <= MAX_CANDIDATES_CEILING);
    assert.ok(preset.codeReviewPerspectives <= MAX_CRITIC_PANELS_CEILING);
    if (previous) {
      assert.ok(preset.maxTotalConcurrency > previous.maxTotalConcurrency, '整机并发必须随档位严格递增');
      assert.ok(preset.maxTaskConcurrency > previous.maxTaskConcurrency, '单任务并发必须随档位严格递增');
      assert.ok(preset.codeCandidates >= previous.codeCandidates, '编码候选数不得随档位下降');
      assert.ok(preset.codeReviewPerspectives >= previous.codeReviewPerspectives, '评审视角不得随档位下降');
      assert.ok(preset.rsiNonPgConcurrency >= previous.rsiNonPgConcurrency, 'RSI 并发不得随档位下降');
    }
    previous = preset;
  }
  // 低档关闭两两对调，中高档打开：升级档位必须真的放开对抗强度。
  assert.equal(CONCURRENCY_PRESETS.low.pairwiseSwap, false);
  assert.equal(CONCURRENCY_PRESETS.medium.pairwiseSwap, true);
  assert.equal(CONCURRENCY_PRESETS.high.pairwiseSwap, true);
  assert.throws(() => getConcurrencyPreset('ultra'), /未登记的并发预设/);
});

test('预设登记表与点位登记表都是冻结的只读常量', () => {
  assert.ok(Object.isFrozen(CONCURRENCY_PRESETS));
  assert.ok(Object.isFrozen(CONCURRENCY_PRESETS.low));
  assert.ok(Object.isFrozen(CONCURRENCY_POINTS));
  for (const point of CONCURRENCY_POINTS) assert.ok(Object.isFrozen(point));
  assert.throws(() => {
    (CONCURRENCY_PRESETS.low as unknown as { maxTotalConcurrency: number }).maxTotalConcurrency = 999;
  }, TypeError);
});

// ---------------------------------------------------------------------------
// 二、点位登记表
// ---------------------------------------------------------------------------

test('13 个 AAP/ACP 点位齐备、id 唯一且每个点位自洽', () => {
  assert.equal(CONCURRENCY_POINTS.length, 13);
  const expected = [
    'acp.song-lyrics', 'acp.screenwriting', 'acp.mv-outline', 'acp.drama-storyboard',
    'acp.prompt-enhance', 'acp.character-compile', 'acp.cover-concept', 'acp.distribution-copy',
    'aap.llm-tournament', 'aap.code-worktree', 'aap.code-review', 'aap.lead-decompose',
    'aap.rsi-dev-search',
  ];
  assert.deepEqual(CONCURRENCY_POINTS.map(point => point.id), expected);
  // 返回的必须是同一份冻结只读表本身，而不是可变浅拷贝：否则调用方可就地改写登记项。
  assert.equal(listConcurrencyPoints(), CONCURRENCY_POINTS);
  assert.ok(Object.isFrozen(listConcurrencyPoints()));
  assert.deepEqual(Object.keys(CONCURRENCY_POINTS[0]!).sort(), [
    'allowSynthesis', 'defaultStrategy', 'defaultTopK', 'id', 'maxCandidates', 'project', 'title',
  ]);
  const acp = CONCURRENCY_POINTS.filter(point => point.project === 'acp');
  const aap = CONCURRENCY_POINTS.filter(point => point.project === 'aap');
  assert.equal(acp.length, 8);
  assert.equal(aap.length, 5);
  for (const point of CONCURRENCY_POINTS) {
    assert.ok(point.id.startsWith(`${point.project}.`), `${point.id} 必须使用项目前缀`);
    assert.ok(point.title.trim().length > 0, `${point.id} 必须有中文标题`);
    assert.ok((TOURNAMENT_STRATEGIES as readonly string[]).includes(point.defaultStrategy));
    assert.ok(Number.isSafeInteger(point.defaultTopK) && point.defaultTopK >= 1, `${point.id} 默认选取数必须为正整数`);
    assert.ok(point.defaultTopK <= MAX_TOP_K_CEILING, `${point.id} 默认选取数不得超过天花板`);
    assert.ok(point.defaultTopK <= point.maxCandidates, `${point.id} 默认选取数不得超过候选上限`);
    assert.ok(point.maxCandidates >= 1 && point.maxCandidates <= MAX_CANDIDATES_CEILING);
    assert.equal(typeof point.allowSynthesis, 'boolean');
  }
  // 每个点位在最低档也能直接解析成功：登记表不能自带「一解析就爆炸」的组合。
  for (const point of CONCURRENCY_POINTS) {
    const policy = resolve({ mode: 'low' }, point.id);
    assert.equal(policy.pointId, point.id);
    assert.ok(policy.selectTopK <= policy.candidates, `${point.id} 低档也必须满足 topK <= candidates`);
  }
  assert.throws(() => resolve({ mode: 'low' }, 'acp.unknown'), /未登记的并发点位/);
  // 带运行覆写时仍以「点位不存在」为准：先判登记，再看覆写是否合法。
  assert.throws(() => resolve({ mode: 'low' }, 'acp.unknown', { candidates: 2 }), /未登记的并发点位/);
  assert.throws(() => resolve({ mode: 'low' }, 'acp.unknown', { bogus: 1 }), /未登记的并发点位/);
});

// ---------------------------------------------------------------------------
// 三、custom 全局覆写
// ---------------------------------------------------------------------------

test('custom 未指定 basePreset 时以 medium 为基线，逐项覆写只影响给定的字段', () => {
  const config = parseConcurrencyConfig({
    mode: 'custom',
    custom: { maxTotalConcurrency: 60, defaultCandidates: 8, defaultTopK: 2, codeCandidates: 3 },
  });
  assert.equal(config.mode, 'custom');
  assert.equal(config.basePreset, 'medium');

  const lyrics = resolve(config, 'acp.song-lyrics');
  // defaultCandidates 被覆写为 8，点位上限 16 不夹取；其余字段沿用 medium。
  assert.equal(lyrics.candidates, 8);
  assert.equal(lyrics.selectTopK, 2);

  const code = resolve(config, 'aap.code-worktree');
  assert.equal(code.candidates, 3, '编码点位使用覆写后的 codeCandidates');
  assert.equal(code.selectTopK, 2);

  // 未覆写的字段继续取 medium：整机 60 与单任务 12、评审视角 3、RSI 32。
  assert.equal(resolve(config, 'aap.lead-decompose').effectiveConcurrency, 12);
  assert.equal(resolve(config, 'aap.code-review').criticCount, 3);
  assert.equal(resolve(config, 'aap.rsi-dev-search').effectiveConcurrency, 32);

  // 显式指定 high 基线时，未覆写字段取 high。
  const highBase = parseConcurrencyConfig({ mode: 'custom', basePreset: 'high' });
  assert.equal(highBase.basePreset, 'high');
  assert.equal(resolve(highBase, 'aap.rsi-dev-search').effectiveConcurrency, 72);
  assert.equal(resolve(highBase, 'aap.code-review').criticCount, 5);
});

test('custom 全局覆写的关系不变式 fail-closed，不做静默夹取', () => {
  assert.throws(
    () => parseConcurrencyConfig({ mode: 'custom', custom: { maxTotalConcurrency: 91 } }),
    /不符合 Schema 约束/,
  );
  assert.throws(
    () => parseConcurrencyConfig({ mode: 'custom', custom: { maxTaskConcurrency: 41, maxTotalConcurrency: 40 } }),
    /单任务并发上限 41 不得超过整机并发上限 40/,
  );
  assert.throws(
    () => parseConcurrencyConfig({ mode: 'custom', custom: { reservedInteractiveSlots: 40 } }),
    /预留交互槽位 40 必须严格小于整机并发上限 40/,
  );
  assert.throws(
    () => parseConcurrencyConfig({ mode: 'custom', custom: { defaultCandidates: 1, defaultTopK: 2 } }),
    /默认选取数 2 不得超过默认候选数 1/,
  );
  // 整机压到 20 而 RSI 仍继承 medium 的 32：必须报错而不是偷偷夹到 20。
  assert.throws(
    () => parseConcurrencyConfig({ mode: 'custom', custom: { maxTotalConcurrency: 20, maxTaskConcurrency: 10 } }),
    /RSI 非 PG 并发 32 不得超过整机并发上限 20/,
  );
  // 同步覆写 RSI 后即可通过，说明上一条拒绝针对的是真实关系而非固定值。
  const ok = parseConcurrencyConfig({
    mode: 'custom',
    custom: { maxTotalConcurrency: 20, maxTaskConcurrency: 10, rsiNonPgConcurrency: 20 },
  });
  assert.equal(resolve(ok, 'aap.rsi-dev-search').effectiveConcurrency, 20);
});

test('非 custom 模式携带 basePreset 或 custom 一律拒绝，而非猜测优先级', () => {
  assert.throws(
    () => parseConcurrencyConfig({ mode: 'high', basePreset: 'low' }),
    /非 custom 模式（high）不得指定 basePreset/,
  );
  assert.throws(
    () => parseConcurrencyConfig({ mode: 'low', custom: { defaultCandidates: 4 } }),
    /非 custom 模式（low）不得携带 custom 覆写/,
  );
  assert.equal(acceptsConcurrencyConfig({ mode: 'high' }), true);
  assert.equal(acceptsConcurrencyConfig({ mode: 'custom' }), true);
});

// ---------------------------------------------------------------------------
// 四、四层优先级合并
// ---------------------------------------------------------------------------

test('四层优先级：预设 < custom 全局覆写 < pointOverrides < runOverride', () => {
  const config = parseConcurrencyConfig({
    mode: 'custom',
    basePreset: 'medium',
    custom: { defaultCandidates: 8, defaultTopK: 2, pairwiseSwap: false },
    pointOverrides: {
      'acp.cover-concept': { candidates: 5, selectTopK: 4, pairwiseSwap: true },
    },
  });

  // 第一层：预设（低档）被 custom 覆写。
  const plain = resolve({ mode: 'low' }, 'acp.cover-concept');
  assert.equal(plain.candidates, 3);
  assert.equal(plain.selectTopK, 3, '点位默认 topK=3 在低档不被压掉');

  // 第二层：custom 全局覆写 —— 覆盖了 medium 的 defaultCandidates=6/defaultTopK=2。
  const customOnly = resolve({ mode: 'custom', basePreset: 'medium', custom: { defaultCandidates: 8, defaultTopK: 2 } }, 'acp.song-lyrics');
  assert.equal(customOnly.candidates, 8);
  assert.equal(customOnly.selectTopK, 2);

  // 第三层：pointOverrides 覆盖 custom 全局。
  const pointOverride = resolve(config, 'acp.cover-concept');
  assert.equal(pointOverride.candidates, 5);
  assert.equal(pointOverride.selectTopK, 4);
  assert.equal(pointOverride.pairwiseSwap, true);

  // 第四层：runOverride 覆盖 pointOverrides，且未给出的字段继续沿用第三层。
  const runOverride = resolve(config, 'acp.cover-concept', { candidates: 6, selectTopK: 3, allowSynthesis: false });
  assert.equal(runOverride.candidates, 6);
  assert.equal(runOverride.selectTopK, 3);
  assert.equal(runOverride.pairwiseSwap, true, 'runOverride 未给出的字段沿用 pointOverrides');
  assert.equal(runOverride.allowSynthesis, false);

  // runOverride 不能击穿点位上限：cover 的 maxCandidates=16，但这里给 17 被 Schema 拒绝，
  // 给 16 则通过；点位上限小于拣选上限的点位（code-worktree=4）同样必须拒绝。
  assert.throws(() => resolve(config, 'aap.code-worktree', { candidates: 5 }), /候选上限 4/);
  assert.equal(resolve(config, 'aap.code-worktree', { candidates: 4 }).candidates, 4);

  // 每层都给了 mode，最终策略记录的是配置的模式而不是档位名。
  assert.equal(pointOverride.mode, 'custom');
});

test('继承来的选取数随候选数夹取，显式冲突仍然严格报错', () => {
  // 只压低候选数、不给选取数：继承的 3 选被夹到 2，属于「默认值跟随上限」。
  const clamped = resolve({ mode: 'low' }, 'acp.cover-concept', { candidates: 2 });
  assert.equal(clamped.candidates, 2);
  assert.equal(clamped.selectTopK, 2);
  assert.equal(resolve({ mode: 'low' }, 'acp.cover-concept', { candidates: 1 }).selectTopK, 1);

  // 显式同时给出候选数与更大的选取数：这是调用方的真实冲突，必须报错而非夹取。
  assert.throws(
    () => resolve({ mode: 'low' }, 'acp.cover-concept', { candidates: 2, selectTopK: 3 }),
    /选取数 3 超过候选数 2/,
  );
  assert.throws(
    () => parseConcurrencyConfig({
      mode: 'low',
      pointOverrides: { 'acp.cover-concept': { candidates: 1, selectTopK: 3 } },
    }),
    /选取数 3 超过候选数 1/,
  );
});

test('点位覆写与运行覆写在解析阶段就校验，不能把非法值带进合并', () => {
  assert.throws(
    () => parseConcurrencyConfig({ mode: 'low', pointOverrides: { 'aap.code-worktree': { candidates: 5 } } }),
    /候选上限 4/,
  );
  assert.throws(
    () => resolve({ mode: 'low' }, 'acp.song-lyrics', { selectTopK: 4 }),
    /选取数 4 超过候选数 3/,
  );
  assert.throws(
    () => resolve({ mode: 'low' }, 'acp.song-lyrics', { maxParallelPerTask: 17 }),
    /超过整机并发上限 16/,
  );
  // runOverride 的结构校验：未知键、非法策略、NaN、小数全部拒绝。
  assert.throws(() => resolve({ mode: 'low' }, 'acp.song-lyrics', { bogus: 1 }), /运行覆写不符合 Schema/);
  assert.throws(() => resolve({ mode: 'low' }, 'acp.song-lyrics', { strategy: 'winner_takes_all' }), /运行覆写不符合 Schema/);
  assert.throws(() => resolve({ mode: 'low' }, 'acp.song-lyrics', { candidates: Number.NaN }), /运行覆写不符合 Schema/);
  assert.throws(() => resolve({ mode: 'low' }, 'acp.song-lyrics', { candidates: 1.5 }), /运行覆写不符合 Schema/);
  // 未登记点位不允许合成终稿：只能显式关闭，不能凭覆写打开。
  assert.throws(
    () => resolve({ mode: 'low' }, 'acp.song-lyrics', { allowSynthesis: true }),
    /不允许合成终稿/,
  );
  assert.equal(resolve({ mode: 'low' }, 'acp.prompt-enhance', { allowSynthesis: false }).allowSynthesis, false);
});

test('enabled 覆写写入策略，默认开启', () => {
  assert.equal(resolve({ mode: 'low' }, 'acp.song-lyrics').enabled, true);
  assert.equal(resolve({ mode: 'low' }, 'acp.song-lyrics', { enabled: false }).enabled, false);
  const disabled = parseConcurrencyConfig({
    mode: 'low',
    pointOverrides: { 'acp.song-lyrics': { enabled: false } },
  });
  assert.equal(resolve(disabled, 'acp.song-lyrics').enabled, false);
  // 其它点位不受影响。
  assert.equal(resolve(disabled, 'acp.screenwriting').enabled, true);
  // 关闭状态会进入摘要。
  const on = resolve({ mode: 'low' }, 'acp.song-lyrics');
  const off = resolve({ mode: 'low' }, 'acp.song-lyrics', { enabled: false });
  assert.notEqual(on.decisionDigest, off.decisionDigest);
});

test('strategy 覆写端到端生效且改变摘要', () => {
  assert.equal(resolve({ mode: 'low' }, 'acp.song-lyrics').strategy, 'rubric_then_tournament');
  assert.equal(
    resolve({ mode: 'low' }, 'acp.song-lyrics', { strategy: 'multi_critic_panel' }).strategy,
    'multi_critic_panel',
  );
  const viaPoint = parseConcurrencyConfig({
    mode: 'low',
    pointOverrides: { 'acp.song-lyrics': { strategy: 'best_of_n_deterministic' } },
  });
  assert.equal(resolve(viaPoint, 'acp.song-lyrics').strategy, 'best_of_n_deterministic');
  assert.notEqual(
    resolve(viaPoint, 'acp.song-lyrics').decisionDigest,
    resolve({ mode: 'low' }, 'acp.song-lyrics').decisionDigest,
  );
});

test('maxParallelPerTask 合法覆写写入 effectiveConcurrency，边界 16 接受 / 17 拒绝', () => {
  // 低档单任务默认 4，覆写为 5 必须真实生效。
  assert.equal(resolve({ mode: 'low' }, 'acp.song-lyrics').effectiveConcurrency, 4);
  assert.equal(resolve({ mode: 'low' }, 'acp.song-lyrics', { maxParallelPerTask: 5 }).effectiveConcurrency, 5);
  assert.equal(resolve({ mode: 'low' }, 'acp.song-lyrics', { maxParallelPerTask: 16 }).effectiveConcurrency, 16);
  assert.throws(
    () => resolve({ mode: 'low' }, 'acp.song-lyrics', { maxParallelPerTask: 17 }),
    /超过整机并发上限 16/,
  );
  // 点位上同样生效。
  const viaPoint = parseConcurrencyConfig({
    mode: 'low',
    pointOverrides: { 'acp.screenwriting': { maxParallelPerTask: 8 } },
  });
  assert.equal(resolve(viaPoint, 'acp.screenwriting').effectiveConcurrency, 8);
});

test('点位上界逐点核对：上限值接受、上限 +1 拒绝', () => {
  const limits: ReadonlyArray<[string, number]> = [
    ['acp.cover-concept', 16],
    ['acp.song-lyrics', 16],
    ['aap.code-review', 6],
    ['aap.lead-decompose', 8],
    ['aap.llm-tournament', 32],
    ['aap.code-worktree', 4],
  ];
  for (const [pointId, limit] of limits) {
    assert.equal(
      resolve({ mode: 'high' }, pointId, { candidates: limit }).candidates,
      limit,
      `${pointId} 恰好等于上限 ${limit} 必须接受`,
    );
    // 点位上限与全局天花板重合的点位（llm-tournament = 32）由 Schema 先拦，文案不同；
    // 两条路径都必须是「拒绝」，不能静默放行。
    assert.throws(
      () => resolve({ mode: 'high' }, pointId, { candidates: limit + 1 }),
      /候选上限|不得大于/,
      `${pointId} 上限 +1 必须拒绝`,
    );
  }
});

test('天花板边界值 90 / 32 / 4 / 6 恰好取到时接受', () => {
  const atCeiling = parseConcurrencyConfig({
    mode: 'custom',
    custom: {
      maxTotalConcurrency: 90,
      maxTaskConcurrency: 90,
      reservedInteractiveSlots: 89,
      rsiNonPgConcurrency: 90,
      defaultCandidates: 32,
      defaultTopK: 4,
      codeCandidates: 32,
      codeReviewPerspectives: 6,
    },
  });
  const policy = resolve(atCeiling, 'aap.llm-tournament');
  assert.equal(policy.candidates, 32);
  assert.equal(policy.selectTopK, 4);
  assert.equal(resolve(atCeiling, 'aap.code-review').criticCount, 6);
  assert.equal(resolve(atCeiling, 'aap.rsi-dev-search').effectiveConcurrency, 90);
  assert.equal(resolve(atCeiling, 'aap.lead-decompose').effectiveConcurrency, 90);
  // 越过一格即拒绝。
  assert.equal(acceptsConcurrencyConfig({ mode: 'custom', custom: { maxTotalConcurrency: 91 } }), false);
  assert.equal(acceptsConcurrencyConfig({ mode: 'custom', custom: { defaultCandidates: 33 } }), false);
  assert.equal(acceptsConcurrencyConfig({ mode: 'custom', custom: { defaultTopK: 5 } }), false);
  assert.equal(acceptsConcurrencyConfig({ mode: 'custom', custom: { codeReviewPerspectives: 7 } }), false);
});

// ---------------------------------------------------------------------------
// 五、多选一 / 多选二 / 多选三
// ---------------------------------------------------------------------------

test('多选一：低档下常规创作点位默认只要一个终稿', () => {
  for (const pointId of ['acp.song-lyrics', 'acp.screenwriting', 'acp.mv-outline', 'acp.drama-storyboard',
    'acp.distribution-copy', 'aap.lead-decompose', 'aap.rsi-dev-search']) {
    const policy = resolve({ mode: 'low' }, pointId);
    assert.equal(policy.selectTopK, 1, `${pointId} 低档应为多选一`);
    // 低档默认候选数 3，除 lead-decompose 上限 8 之外都不夹取，可据此真正区分档位。
    assert.equal(policy.candidates, 3, `${pointId} 低档应取预设默认候选数 3`);
  }
  const code = resolve({ mode: 'low' }, 'aap.code-worktree');
  assert.equal(code.selectTopK, 1);
  assert.equal(code.candidates, 1);
});

test('多选二：中档把联赛与评审提到两路，且不越过候选数', () => {
  const tournament = resolve({ mode: 'medium' }, 'aap.llm-tournament');
  assert.equal(tournament.candidates, 6);
  assert.equal(tournament.selectTopK, 2);
  assert.equal(tournament.strategy, 'multi_critic_panel');

  const review = resolve({ mode: 'medium' }, 'aap.code-review');
  assert.equal(review.selectTopK, 2);
  assert.equal(review.candidates, 6);
  assert.equal(review.criticCount, 3);
  assert.equal(review.strategy, 'multi_critic_panel');

  const explicitTwo = resolve({ mode: 'low' }, 'acp.song-lyrics', { candidates: 4, selectTopK: 2 });
  assert.equal(explicitTwo.selectTopK, 2);
  assert.equal(explicitTwo.candidates, 4);
});

test('多选三：封面点位在高档产出三张候选并选三（镇点默认值不受低档压缩）', () => {
  const cover = resolve({ mode: 'high' }, 'acp.cover-concept');
  assert.equal(cover.candidates, 12);
  assert.equal(cover.selectTopK, 3);
  assert.equal(cover.strategy, 'multi_critic_panel');
  const lowCover = resolve({ mode: 'low' }, 'acp.cover-concept');
  assert.equal(lowCover.selectTopK, 3, '点位默认 3 选不能因为低档 defaultTopK=1 被压成 1 选');
  assert.equal(resolve({ mode: 'low' }, 'acp.cover-concept', { selectTopK: 3, candidates: 3 }).selectTopK, 3);
  // 选取数天花板 4：显式要 4 且候选足够时通过，越过 4 被拒。
  assert.equal(resolve({ mode: 'high' }, 'aap.llm-tournament', { candidates: 8, selectTopK: 4 }).selectTopK, 4);
  assert.throws(
    () => resolve({ mode: 'high' }, 'aap.llm-tournament', { candidates: 8, selectTopK: 5 }),
    /不符合 Schema 约束/,
  );
});

test('评审席位默认值与档位、上限一致', () => {
  // 钉死具体数字而非引用实现常量：用导出常量自证会让任何取值都恒真。
  assert.equal(resolve({ mode: 'low' }, 'acp.song-lyrics').criticCount, 3);
  assert.equal(resolve({ mode: 'low' }, 'aap.code-review').criticCount, 2);
  assert.equal(resolve({ mode: 'high' }, 'aap.code-review').criticCount, 5);
  assert.equal(resolve({ mode: 'high' }, 'aap.code-review', { criticCount: 6 }).criticCount, 6);
  assert.throws(
    () => resolve({ mode: 'high' }, 'aap.code-review', { criticCount: 7 }),
    /不符合 Schema 约束|不得大于/,
  );
});

// ---------------------------------------------------------------------------
// 六、非法输入 fail-closed
// ---------------------------------------------------------------------------

test('顶层非法输入全部 fail-closed', () => {
  const invalid: ReadonlyArray<[string, unknown]> = [
    ['空对象', {}],
    ['null', null],
    ['字符串', 'high'],
    ['数组', []],
    ['未知模式', { mode: 'ultra' }],
    ['模式大小写变体', { mode: 'High' }],
    ['未知顶层键', { mode: 'low', extra: true }],
    ['basePreset 非法值', { mode: 'custom', basePreset: 'ultra' }],
    ['custom 未知键', { mode: 'custom', custom: { defaultCandidates: 4, extra: 1 } }],
    ['custom 为 null', { mode: 'custom', custom: null }],
    ['pointOverrides 为数组', { mode: 'low', pointOverrides: [] }],
    ['pointOverrides 未知点位', { mode: 'low', pointOverrides: { 'acp.unknown': { candidates: 1 } } }],
    ['点位覆写未知键', { mode: 'low', pointOverrides: { 'acp.song-lyrics': { foo: 1 } } }],
    ['点位覆写非法策略', { mode: 'low', pointOverrides: { 'acp.song-lyrics': { strategy: 'x' } } }],
    ['整机并发 0', { mode: 'custom', custom: { maxTotalConcurrency: 0 } }],
    ['整机并发 91', { mode: 'custom', custom: { maxTotalConcurrency: 91 } }],
    ['整机并发 NaN', { mode: 'custom', custom: { maxTotalConcurrency: Number.NaN } }],
    ['整机并发小数', { mode: 'custom', custom: { maxTotalConcurrency: 40.5 } }],
    ['整机并发 Infinity', { mode: 'custom', custom: { maxTotalConcurrency: Number.POSITIVE_INFINITY } }],
    ['候选数 33', { mode: 'custom', custom: { defaultCandidates: 33 } }],
    ['选取数 5', { mode: 'custom', custom: { defaultTopK: 5 } }],
    ['预留槽位负数', { mode: 'custom', custom: { reservedInteractiveSlots: -1 } }],
    ['布尔值写成字符串', { mode: 'custom', custom: { pairwiseSwap: 'true' } }],
    ['点位候选数 0', { mode: 'low', pointOverrides: { 'acp.song-lyrics': { candidates: 0 } } }],
    ['点位选取数 0', { mode: 'low', pointOverrides: { 'acp.song-lyrics': { selectTopK: 0 } } }],
    ['点位评审席 7', { mode: 'low', pointOverrides: { 'aap.code-review': { criticCount: 7 } } }],
    ['点位每任务并发 91', { mode: 'low', pointOverrides: { 'acp.song-lyrics': { maxParallelPerTask: 91 } } }],
    ['整机并发写成字符串', { mode: 'custom', custom: { maxTotalConcurrency: '40' } }],
    ['候选数写成字符串', { mode: 'custom', custom: { defaultCandidates: '32' } }],
    ['点位候选数写成字符串', { mode: 'low', pointOverrides: { 'acp.song-lyrics': { candidates: '4' } } }],
    ['点位评审席写成字符串', { mode: 'low', pointOverrides: { 'aap.code-review': { criticCount: '3' } } }],
    ['点位候选数正无穷', { mode: 'low', pointOverrides: { 'acp.song-lyrics': { candidates: Number.POSITIVE_INFINITY } } }],
    ['点位候选数负无穷', { mode: 'low', pointOverrides: { 'acp.song-lyrics': { candidates: Number.NEGATIVE_INFINITY } } }],
    ['点位评审席无穷', { mode: 'low', pointOverrides: { 'aap.code-review': { criticCount: Number.POSITIVE_INFINITY } } }],
    ['自定义基准档大小写变体', { mode: 'custom', basePreset: 'High' }],
  ];
  for (const [label, input] of invalid) {
    assert.equal(acceptsConcurrencyConfig(input), false, `${label} 必须被拒绝`);
    assert.throws(() => parseConcurrencyConfig(input), Error, `${label} 必须抛错`);
  }
});

test('跨字段关系非法时 fail-closed（点位级选取数大于候选数等）', () => {
  assert.throws(
    () => parseConcurrencyConfig({
      mode: 'low',
      pointOverrides: { 'acp.song-lyrics': { candidates: 2, selectTopK: 3 } },
    }),
    /选取数 3 超过候选数 2/,
  );
  assert.throws(
    () => resolve({ mode: 'low' }, 'acp.cover-concept', { candidates: 3, selectTopK: 3, maxParallelPerTask: 17 }),
    /超过整机并发上限 16/,
  );
  assert.throws(
    () => parseConcurrencyConfig({ mode: 'custom', custom: { maxTaskConcurrency: 4, maxTotalConcurrency: 3 } }),
    /单任务并发上限 4 不得超过整机并发上限 3/,
  );
});

test('parseConcurrencyConfig 的输出幂等，且 accepts 与 parse 判定一致', () => {
  const input = {
    mode: 'custom',
    basePreset: 'high',
    custom: { maxTotalConcurrency: 80, maxTaskConcurrency: 20, rsiNonPgConcurrency: 64 },
    pointOverrides: { 'acp.screenwriting': { candidates: 4, selectTopK: 2 } },
  };
  const once = parseConcurrencyConfig(input);
  const twice = parseConcurrencyConfig(once);
  assert.deepEqual(twice, once);
  assert.equal(acceptsConcurrencyConfig(input), true);
  assert.equal(acceptsConcurrencyConfig(once), true);

  // 规范化对象被篡改后再次喂回 resolvePointPolicy 必须在解析阶段被拦下。
  const tampered = JSON.parse(JSON.stringify(once)) as { pointOverrides: Record<string, { candidates: number; selectTopK: number }> };
  tampered.pointOverrides['acp.screenwriting'].candidates = 2;
  tampered.pointOverrides['acp.screenwriting'].selectTopK = 3;
  assert.throws(
    () => resolvePointPolicy(tampered as unknown as ConcurrencyConfig, 'acp.screenwriting'),
    /选取数 3 超过候选数 2/,
  );
});

// ---------------------------------------------------------------------------
// 七、decisionDigest 确定性
// ---------------------------------------------------------------------------

test('相同输入 decisionDigest 完全一致；任一策略字段变化都会改变摘要', () => {
  const first = resolve({ mode: 'medium' }, 'acp.cover-concept');
  const second = resolve({ mode: 'medium' }, 'acp.cover-concept');
  assert.match(first.decisionDigest, /^[a-f0-9]{64}$/);
  assert.equal(first.decisionDigest, second.decisionDigest);

  // 对象键顺序不影响摘要：手写不同顺序的等价配置得出同一策略与摘要。
  const a = resolve({ mode: 'high', pointOverrides: { 'acp.cover-concept': { candidates: 6, selectTopK: 3 } } }, 'acp.cover-concept');
  const b = resolve({ mode: 'high', pointOverrides: { 'acp.cover-concept': { selectTopK: 3, candidates: 6 } } }, 'acp.cover-concept');
  assert.equal(a.decisionDigest, b.decisionDigest);

  const differentTopK = resolve({ mode: 'medium' }, 'acp.cover-concept', { selectTopK: 2 });
  assert.notEqual(first.decisionDigest, differentTopK.decisionDigest);
  const differentPoint = resolve({ mode: 'medium' }, 'acp.song-lyrics');
  assert.notEqual(first.decisionDigest, differentPoint.decisionDigest);
  const differentMode = resolve({ mode: 'high' }, 'acp.cover-concept');
  assert.notEqual(first.decisionDigest, differentMode.decisionDigest);
  const differentRun = resolve({ mode: 'medium' }, 'acp.cover-concept', { pairwiseSwap: false });
  assert.notEqual(first.decisionDigest, differentRun.decisionDigest);

  // 未登记点位没有策略，也就不存在摘要。
  assert.throws(() => resolve({ mode: 'medium' }, 'acp.nope'), /未登记的并发点位/);

  // 摘要必须覆盖**全部**策略字段，逐字段各改一处都要改变摘要。
  const base = resolve({ mode: 'high' }, 'aap.code-review');
  const variants: ReadonlyArray<[string, typeof base]> = [
    ['criticCount', resolve({ mode: 'high' }, 'aap.code-review', { criticCount: 6 })],
    ['allowSynthesis', resolve({ mode: 'high' }, 'aap.code-review', { allowSynthesis: false })],
    ['effectiveConcurrency', resolve({ mode: 'high' }, 'aap.code-review', { maxParallelPerTask: 5 })],
    ['candidates', resolve({ mode: 'high' }, 'aap.code-review', { candidates: 5 })],
    ['enabled', resolve({ mode: 'high' }, 'aap.code-review', { enabled: false })],
    ['strategy', resolve({ mode: 'high' }, 'aap.code-review', { strategy: 'rubric_then_tournament' })],
    ['selectTopK', resolve({ mode: 'high' }, 'aap.code-review', { selectTopK: 1 })],
    ['pairwiseSwap', resolve({ mode: 'high' }, 'aap.code-review', { pairwiseSwap: false })],
  ];
  for (const [field, variant] of variants) {
    assert.notEqual(variant.decisionDigest, base.decisionDigest, `改动 ${field} 必须改变摘要`);
  }
  // 每个变体之间也互不相同：不会有两组不同策略撞到同一摘要。
  const digests = new Set([base.decisionDigest, ...variants.map(([, item]) => item.decisionDigest)]);
  assert.equal(digests.size, variants.length + 1);
});

test('点位覆写键不能借原型链逃逸：__proto__ / constructor 一律按未登记点位拒绝', () => {
  // 直接字面量：`{ __proto__: {...} }` 在 JS 里是设置原型、不是普通属性。
  const viaLiteral = { mode: 'low', pointOverrides: JSON.parse('{"__proto__":{"candidates":2}}') };
  assert.equal(acceptsConcurrencyConfig(viaLiteral), false);
  assert.throws(() => parseConcurrencyConfig(viaLiteral), /未登记的并发点位/);

  const viaConstructor = { mode: 'low', pointOverrides: JSON.parse('{"constructor":{"candidates":2}}') };
  assert.equal(acceptsConcurrencyConfig(viaConstructor), false);

  // 合法输入下，返回配置只保留白名单键，且点位容器无原型（不会把键写进原型）。
  const ok = parseConcurrencyConfig({ mode: 'low', pointOverrides: { 'acp.song-lyrics': { candidates: 2 } } });
  assert.deepEqual(Object.keys(ok.pointOverrides), ['acp.song-lyrics']);
  assert.equal(Object.getPrototypeOf(ok.pointOverrides), null, '点位覆写容器必须无原型');
  assert.equal(ok.pointOverrides['acp.song-lyrics']?.candidates, 2);
  assert.equal(resolve(ok, 'acp.song-lyrics').candidates, 2);
});

test('返回的策略与规范化配置都是冻结的，事后改写不能与摘要脱节', () => {
  const policy = resolve({ mode: 'high' }, 'aap.code-review');
  assert.ok(Object.isFrozen(policy));
  assert.throws(() => {
    (policy as unknown as { candidates: number }).candidates = 99;
  }, TypeError);
  assert.equal(policy.candidates, 6, '冻结后取值必须保持不变');

  const config = parseConcurrencyConfig({ mode: 'low', pointOverrides: { 'acp.song-lyrics': { candidates: 2 } } });
  // 规范化配置本身保持可变（调用方可能继续拼装），但点位覆写表与每个覆写项是冻结的：
  // 这保证内层条目不会在两次 resolve 之间被就地改写而让摘要失真。
  assert.ok(Object.isFrozen(config.pointOverrides));
  assert.ok(Object.isFrozen(config.pointOverrides['acp.song-lyrics']));
  assert.throws(() => {
    (config.pointOverrides['acp.song-lyrics'] as unknown as { candidates: number }).candidates = 99;
  }, TypeError);
  assert.equal(config.pointOverrides['acp.song-lyrics']?.candidates, 2, '冻结后覆写值必须保持不变');
});

test('非纯对象容器一律拒绝，绝不静默吞掉配置', () => {
  class ConfigLike {
    mode = 'low';
  }
  // TypeBox 的 object 只排除 null 与数组，Map / Set / Date / 类实例都能蒙混过关；
  // 这里逐类拒绝，尤其 pointOverrides 传 Map 时 Object.entries 恒为空，会静默丢配置。
  const exotic: ReadonlyArray<[string, unknown]> = [
    ['类实例', new ConfigLike()],
    ['挂着 mode 的 Map', Object.assign(new Map<string, unknown>(), { mode: 'low' })],
    ['挂着 mode 的 Set', Object.assign(new Set<string>(), { mode: 'low' })],
    ['挂着 mode 的 Date', Object.assign(new Date(0), { mode: 'low' })],
    ['pointOverrides 为 Map', Object.assign(new Map<string, unknown>(), {
      mode: 'low',
      pointOverrides: new Map([['acp.song-lyrics', { candidates: 2 }]]),
    })],
    ['custom 为 Map', Object.assign(new Map<string, unknown>(), {
      mode: 'custom',
      custom: new Map([['defaultCandidates', 4]]),
    })],
    ['单个点位覆写为 Map', {
      mode: 'low',
      pointOverrides: { 'acp.song-lyrics': new Map([['candidates', 2]]) },
    }],
  ];
  for (const [label, input] of exotic) {
    assert.equal(acceptsConcurrencyConfig(input), false, `${label} 必须被拒绝`);
    assert.throws(() => parseConcurrencyConfig(input), /普通对象/, `${label} 必须明确报「非纯对象」`);
  }
  // 运行覆写同样只接受纯对象。
  assert.throws(
    () => resolve({ mode: 'low' }, 'acp.song-lyrics', new Map([['candidates', 2]])),
    /普通对象/,
  );
  // 原型为 null 的普通对象是合法输入（无原型容器本身就是我们要的形态）。
  const bare = Object.assign(Object.create(null) as Record<string, unknown>, { mode: 'low' });
  assert.equal(acceptsConcurrencyConfig(bare), true);
});

test('Schema 常量对外可读且与常量清单一致', () => {
  assert.deepEqual([...CONCURRENCY_MODES], ['low', 'medium', 'high', 'custom']);
  assert.deepEqual([...TOURNAMENT_STRATEGIES], ['best_of_n_deterministic', 'rubric_then_tournament', 'multi_critic_panel']);
  assert.equal(MAX_CONCURRENCY_CEILING, 90);
  assert.equal(MAX_CANDIDATES_CEILING, 32);
  assert.equal(MAX_TOP_K_CEILING, 4);
  assert.equal(MAX_CRITIC_PANELS_CEILING, 6);
  // 导出的 Schema 拒绝未知键，这是 fail-closed 的结构基础。
  assert.equal(pointOverrideSchema.type, 'object');
  assert.equal(concurrencyConfigSchema.type, 'object');
  assert.equal(acceptsConcurrencyConfig({ mode: 'low', pointOverrides: { 'acp.song-lyrics': { enabled: false } } }), true);
});

test('普通对象闸门统一口径：五个入口都带自己的定位标签，且都说明「非纯对象容器」', () => {
  // 顶层入口。
  assert.throws(() => parseConcurrencyConfig(new Map()), /^Error: 并发配置必须是普通对象.*非纯对象容器/);
  // custom 入口。
  assert.throws(
    () => parseConcurrencyConfig({ mode: 'custom', custom: new Map([['defaultCandidates', 4]]) }),
    /^Error: custom 必须是普通对象.*非纯对象容器/,
  );
  // pointOverrides 容器入口。
  assert.throws(
    () => parseConcurrencyConfig({ mode: 'low', pointOverrides: new Map([['acp.song-lyrics', { candidates: 2 }]]) }),
    /^Error: pointOverrides 必须是普通对象.*非纯对象容器/,
  );
  // 单个点位覆写入口：错误里必须带点位 id，否则多覆写时无法定位。
  assert.throws(
    () => parseConcurrencyConfig({
      mode: 'low',
      pointOverrides: { 'acp.song-lyrics': new Map([['candidates', 2]]) },
    }),
    /^Error: 点位 acp\.song-lyrics 的覆写必须是普通对象.*非纯对象容器/,
  );
  // 运行覆写入口同样带点位 id。
  assert.throws(
    () => resolve({ mode: 'low' }, 'aap.code-review', new Set(['x'])),
    /^Error: 点位 aap\.code-review 的运行覆写必须是普通对象.*非纯对象容器/,
  );
});

test('Schema 校验失败在 parse 与 resolve 两条路径上都给出可定位位置', () => {
  // 两条路径共用同一个诊断出口：都不会退化成「只说失败、不给位置」。
  assert.throws(
    () => parseConcurrencyConfig({ mode: 'low', pointOverrides: { 'acp.song-lyrics': { bogus: 1 } } }),
    /位置 .*acp\.song-lyrics.*存在未登记的字段 bogus/,
  );
  assert.throws(
    () => resolve({ mode: 'low' }, 'acp.song-lyrics', { bogus: 1 }),
    /运行覆写不符合 Schema 约束.*位置 .*存在未登记的字段 bogus/,
  );
});

test('custom 未给 basePreset 时，规范化输出记录的基线与实际参与合并的档位一致', () => {
  // 基线默认值只声明一次：解析结果里的 basePreset 必须等于合并时真正取用的档，
  // 否则「看板显示 medium、实际按 low 跑」这类漂移无法从返回值察觉。
  const config = parseConcurrencyConfig({ mode: 'custom', custom: { defaultCandidates: 8 } });
  assert.equal(config.basePreset, 'medium');
  assert.equal(
    resolve(config, 'acp.song-lyrics').candidates,
    8,
    '未覆写的字段沿用 basePreset 档的取值',
  );
  assert.equal(
    resolve(config, 'aap.code-review').criticCount,
    3,
    'medium 基线的评审视角数必须真实生效',
  );
  // 显式基线优先于默认值。
  assert.equal(parseConcurrencyConfig({ mode: 'custom', basePreset: 'low' }).basePreset, 'low');
});
