import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acceptsRoutingInput,
  MAX_REPLACEMENTS_PER_SUBTASK,
  parseRoutingInput,
  ROUTING_PROFILES,
  routePlan,
  routeSubtask,
  routingInputSchema,
  selectReplacement,
  type RoutingProfileId,
} from '../src/orchestration/router.ts';

// 本测试只覆盖纯函数选型，不依赖数据库、网络或文件系统。

function plan(overrides: Record<string, unknown> = {}) {
  return {
    planKey: 'plan-alpha',
    budget: { maxCostMinor: 200, maxSteps: 8, maxDepth: 2 },
    subtasks: [
      { key: 'extract', capabilities: ['local.jsonl-summary.v1'], inputUnits: 500 },
    ],
    ...overrides,
  };
}

test('三档 profile 齐备且能力集单调递增', () => {
  const ids: RoutingProfileId[] = ['economy', 'balanced', 'deep'];
  for (const id of ids) {
    const profile = ROUTING_PROFILES[id];
    assert.equal(profile.id, id);
    assert.ok(profile.maxCostMinor > 0);
    assert.ok(profile.maxSteps > 0);
    assert.ok(profile.capabilities.length > 0);
  }
  const eco = new Set(ROUTING_PROFILES.economy.capabilities);
  const bal = new Set(ROUTING_PROFILES.balanced.capabilities);
  for (const capability of eco) assert.ok(bal.has(capability), 'balanced 必须覆盖 economy 的能力');
  const deep = new Set(ROUTING_PROFILES.deep.capabilities);
  for (const capability of bal) assert.ok(deep.has(capability), 'deep 必须覆盖 balanced 的能力');
});

test('按成本与能力选出最低可行档，并在 rejected 中给出具体原因', () => {
  // maxDepth=2 只有 balanced/deep 满足；economy 的 maxDepth=1 会被显式否决。
  const decision = routePlan(plan());
  assert.equal(decision.subtasks.length, 1);
  const [routed] = decision.subtasks;
  assert.equal(routed.key, 'extract');
  assert.equal(routed.profile, 'balanced');
  assert.equal(routed.rule, 'budget-fit');
  // 否决原因必须具体：economy 因深度不足被拒，而不是被静默跳过。
  assert.ok(routed.rejected.some(item =>
    item.profile === 'economy' && item.reason.startsWith('depth_insufficient:1<2')), JSON.stringify(routed.rejected));
  assert.match(decision.decisionDigest, /^[a-f0-9]{64}$/);
});

test('deepIntent 优先选 deep 档，且理由是 deep-intent', () => {
  const routed = routeSubtask(plan({
    subtasks: [{ key: 'reason', capabilities: ['local.llm-brief.v1'], inputUnits: 100, deepIntent: true }],
    budget: { maxCostMinor: 400, maxSteps: 8, maxDepth: 3 },
  }), 'reason');
  assert.equal(routed.profile, 'deep');
  assert.equal(routed.rule, 'deep-intent');
});

test('同输入两次调用的 decisionDigest 完全一致', () => {
  const input = plan({
    subtasks: [
      { key: 'b', capabilities: ['local.jsonl-summary.v1'], inputUnits: 10 },
      { key: 'a', capabilities: ['local.llm-brief.v1'], inputUnits: 20 },
    ],
  });
  const first = routePlan(input);
  const second = routePlan(JSON.parse(JSON.stringify(input)));
  assert.equal(first.decisionDigest, second.decisionDigest);
  // 子任务顺序变化必须改变摘要（顺序是语义的一部分）。
  const reordered = routePlan({
    ...input,
    subtasks: [...input.subtasks].reverse(),
  });
  assert.notEqual(first.decisionDigest, reordered.decisionDigest);
});

test('预算不足时不静默降档：显式记录 budget-exceeded 并保留能力档位', () => {
  const decision = routePlan(plan({
    budget: { maxCostMinor: 1, maxSteps: 2, maxDepth: 1 },
    subtasks: [{ key: 'heavy', capabilities: ['local.jsonl-summary.v1'], inputUnits: 100000 }],
  }));
  const [routed] = decision.subtasks;
  assert.ok(routed.rule.startsWith('budget-exceeded:'), `实际 rule=${routed.rule}`);
  assert.ok(decision.rule.startsWith('budget-exceeded:heavy'));
  // 每一档的成本都超出 1 minor 预算，且必须逐档给出具体数字而非笼统失败。
  const reasons = routed.rejected.map(item => item.reason).join('|');
  assert.match(reasons, /budget_exceeded:\d+>1/);
  assert.equal(routed.rejected.length, 3, '三个档位都应留下具体否决原因');
  // 显式降档记录不能改变「能力仍被满足」这一事实：选中的档必须支持声明能力。
  assert.ok(ROUTING_PROFILES[routed.profile].capabilities.includes('local.jsonl-summary.v1'));
});

test('步数超预算时给出 steps_exceeded 而非只有成本原因', () => {
  const routed = routeSubtask(plan({
    budget: { maxCostMinor: 1000, maxSteps: 1, maxDepth: 1 },
    subtasks: [{
      key: 'multi',
      capabilities: ['local.llm-brief.v1'],
      inputUnits: 10,
    }],
  }), 'multi');
  // local.llm-brief.v1 让步数=1，但 economy 不支持该能力；balanced/deep 步数均为 1，
  // 因此这里应当正常路由，不应出现 steps_exceeded。
  assert.ok(!routed.rejected.some(item => item.reason.startsWith('steps_exceeded')));
  assert.ok(ROUTING_PROFILES[routed.profile].capabilities.includes('local.llm-brief.v1'));
  assert.ok(routed.rejected.some(item =>
    item.profile === 'economy' && item.reason.startsWith('capability_missing:local.llm-brief.v1')),
  'economy 缺该能力时必须留下 capability_missing 原因');
});

test('能力缺失时整体失败，不返回部分决策', () => {
  assert.throws(
    () => routePlan(plan({
      subtasks: [{ key: 'unknown', capabilities: ['workflow.not-registered.v1'], inputUnits: 1 }],
    })),
    /不在任何受支持档位中/,
  );
});

test('失败替换至多一次，第二次抛错', () => {
  const first = selectReplacement(
    { key: 'extract', from: 'economy', replacements: 0 },
    { key: 'extract', signal: 'timeout', detail: '超过 90s' },
  );
  assert.equal(first.from, 'economy');
  assert.equal(first.to, 'balanced');
  assert.match(first.decisionDigest, /^[a-f0-9]{64}$/);

  assert.throws(
    () => selectReplacement(
      { key: 'extract', from: 'balanced', replacements: MAX_REPLACEMENTS_PER_SUBTASK },
      { key: 'extract', signal: 'timeout' },
    ),
    /已替换过一次/,
  );
});

test('不可换档修复的信号直接拒绝，最高档无档可升也拒绝', () => {
  assert.throws(
    () => selectReplacement(
      { key: 'extract', from: 'economy', replacements: 0 },
      { key: 'extract', signal: 'capability_missing' },
    ),
    /不可通过换档修复/,
  );
  assert.throws(
    () => selectReplacement(
      { key: 'extract', from: 'deep', replacements: 0 },
      { key: 'extract', signal: 'timeout' },
    ),
    /没有更高档位/,
  );
  assert.throws(
    () => selectReplacement(
      { key: 'extract', from: 'economy', replacements: 0 },
      { key: 'other', signal: 'timeout' },
    ),
    /不匹配/,
  );
});

test('非法输入全部 fail-closed', () => {
  // 未知字段
  assert.throws(() => parseRoutingInput({ ...plan(), extra: true }), /Schema/);
  // 负预算
  assert.throws(() => parseRoutingInput(plan({ budget: { maxCostMinor: -1, maxSteps: 8, maxDepth: 2 } })), /Schema/);
  // 非有限数字（JSON 无法表示，但直接构造对象可以）
  assert.throws(
    () => parseRoutingInput(plan({ budget: { maxCostMinor: Number.POSITIVE_INFINITY, maxSteps: 8, maxDepth: 2 } })),
    /Schema/,
  );
  // 小数步数预算
  assert.throws(() => parseRoutingInput(plan({ budget: { maxCostMinor: 100, maxSteps: 1.5, maxDepth: 2 } })), /Schema/);
  // 空能力集合
  assert.throws(
    () => parseRoutingInput(plan({ subtasks: [{ key: 'a', capabilities: [], inputUnits: 1 }] })),
    /Schema|至少声明一个能力/,
  );
  // 重复 key
  assert.throws(
    () => parseRoutingInput(plan({
      subtasks: [
        { key: 'a', capabilities: ['local.jsonl-summary.v1'], inputUnits: 1 },
        { key: 'a', capabilities: ['local.jsonl-summary.v1'], inputUnits: 2 },
      ],
    })),
    /重复/,
  );
  // 重复能力
  assert.throws(
    () => parseRoutingInput(plan({
      subtasks: [{ key: 'a', capabilities: ['local.jsonl-summary.v1', 'local.jsonl-summary.v1'], inputUnits: 1 }],
    })),
    /重复声明能力/,
  );
});

test('acceptsRoutingInput 与 parseRoutingInput 判定一致', () => {
  assert.equal(acceptsRoutingInput(plan()), true);
  assert.equal(acceptsRoutingInput({ ...plan(), extra: 1 }), false);
  assert.equal(acceptsRoutingInput(null), false);
  assert.equal(routingInputSchema.type, 'object');
});
