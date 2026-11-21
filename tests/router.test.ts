import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acceptsRoutingInput,
  MAX_REPLACEMENTS_PER_SUBTASK,
  parseRoutingInput,
  ROUTING_PROFILES,
  routePlan,
  routeSubtask,
  RoutingBudgetError,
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

test('三档 profile 齐备、含 modelTier 且能力集单调递增', () => {
  const ids: RoutingProfileId[] = ['economy', 'balanced', 'deep'];
  for (const id of ids) {
    const profile = ROUTING_PROFILES[id];
    assert.equal(profile.id, id);
    assert.ok(['light', 'standard', 'frontier'].includes(profile.modelTier));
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

test('宽松预算 maxDepth=2 不会强迫简单子任务升档，按最低可行成本选 economy', () => {
  const decision = routePlan(plan());
  assert.equal(decision.subtasks.length, 1);
  const [routed] = decision.subtasks;
  assert.equal(routed.key, 'extract');
  assert.equal(routed.profile, 'economy');
  assert.equal(routed.modelTier, 'light');
  assert.equal(routed.rule, 'budget-fit');
  assert.equal(routed.requiredDepth, 1);
  assert.match(decision.decisionDigest, /^[a-f0-9]{64}$/);
});

test('子任务声明 requiredDepth=2 时拒绝 economy 并给出 depth_insufficient 具体原因', () => {
  const decision = routePlan(plan({
    subtasks: [{ key: 'nested', capabilities: ['local.jsonl-summary.v1'], inputUnits: 500, requiredDepth: 2 }],
  }));
  const [routed] = decision.subtasks;
  assert.equal(routed.profile, 'balanced');
  assert.equal(routed.modelTier, 'standard');
  assert.ok(routed.rejected.some(item =>
    item.profile === 'economy' && item.reason === 'depth_insufficient:1<2'), JSON.stringify(routed.rejected));

  // 子任务 requiredDepth 超过预算 maxDepth 时显式 fail-closed 报错。
  assert.throws(
    () => routePlan(plan({
      budget: { maxCostMinor: 200, maxSteps: 8, maxDepth: 1 },
      subtasks: [{ key: 'too-deep', capabilities: ['local.jsonl-summary.v1'], inputUnits: 100, requiredDepth: 2 }],
    })),
    RoutingBudgetError,
  );
});

test('deepIntent 优先选 deep 档，且理由是 deep-intent', () => {
  const routed = routeSubtask(plan({
    subtasks: [{ key: 'reason', capabilities: ['local.llm-brief.v1'], inputUnits: 100, deepIntent: true }],
    budget: { maxCostMinor: 400, maxSteps: 8, maxDepth: 3 },
  }), 'reason');
  assert.equal(routed.profile, 'deep');
  assert.equal(routed.modelTier, 'frontier');
  assert.equal(routed.rule, 'deep-intent');
});

test('同输入两次调用的 decisionDigest 完全一致，顺序变化改变摘要', () => {
  const input = plan({
    subtasks: [
      { key: 'b', capabilities: ['local.jsonl-summary.v1'], inputUnits: 10 },
      { key: 'a', capabilities: ['local.llm-brief.v1'], inputUnits: 20 },
    ],
  });
  const first = routePlan(input);
  const second = routePlan(JSON.parse(JSON.stringify(input)));
  assert.equal(first.decisionDigest, second.decisionDigest);
  const reordered = routePlan({
    ...input,
    subtasks: [...input.subtasks].reverse(),
  });
  assert.notEqual(first.decisionDigest, reordered.decisionDigest);
});

test('单任务超预算与计划级总成本/总步数超预算均显式 fail-closed 抛错', () => {
  // 1. 单任务超预算：必须抛 RoutingBudgetError 并附带每档具体否决信号。
  let caught: unknown = null;
  try {
    routePlan(plan({
      budget: { maxCostMinor: 1, maxSteps: 2, maxDepth: 1 },
      subtasks: [{ key: 'heavy', capabilities: ['local.jsonl-summary.v1'], inputUnits: 100000 }],
    }));
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof RoutingBudgetError, '单任务超预算必须抛出 RoutingBudgetError');
  assert.equal(caught.rejected.length, 3, '三个档位都应留下具体否决原因');
  assert.match(caught.rejected.map(r => r.reason).join('|'), /budget_exceeded:\d+>1|profile_cost_exceeded/);

  // 2. 计划级总成本超预算：每个子任务单独都 <= 40，但 4 个加总 = 160 > 100，必须显式拦截。
  assert.throws(
    () => routePlan(plan({
      budget: { maxCostMinor: 100, maxSteps: 8, maxDepth: 2 },
      subtasks: [
        { key: 's1', capabilities: ['local.jsonl-summary.v1'], inputUnits: 80000 }, // eco cost = 40
        { key: 's2', capabilities: ['local.jsonl-summary.v1'], inputUnits: 80000 }, // eco cost = 40
        { key: 's3', capabilities: ['local.jsonl-summary.v1'], inputUnits: 80000 }, // eco cost = 40
      ],
    })),
    error => error instanceof RoutingBudgetError && /总估算成本/.test(error.message),
  );

  // 3. 计划级总步数超预算：3 个子任务各 1 步，但 maxSteps = 2，必须显式拦截。
  assert.throws(
    () => routePlan(plan({
      budget: { maxCostMinor: 500, maxSteps: 2, maxDepth: 2 },
      subtasks: [
        { key: 's1', capabilities: ['local.jsonl-summary.v1'], inputUnits: 10 },
        { key: 's2', capabilities: ['local.jsonl-summary.v1'], inputUnits: 10 },
        { key: 's3', capabilities: ['local.jsonl-summary.v1'], inputUnits: 10 },
      ],
    })),
    error => error instanceof RoutingBudgetError && /总估算步数/.test(error.message),
  );
});

test('能力缺失记录 capability_missing；全部档位均不支持时整体抛错', () => {
  const routed = routeSubtask(plan({
    budget: { maxCostMinor: 1000, maxSteps: 2, maxDepth: 2 },
    subtasks: [{ key: 'llm', capabilities: ['local.llm-brief.v1'], inputUnits: 10 }],
  }), 'llm');
  assert.equal(routed.profile, 'balanced');
  assert.ok(routed.rejected.some(item =>
    item.profile === 'economy' && item.reason === 'capability_missing:local.llm-brief.v1'));

  assert.throws(
    () => routePlan(plan({
      subtasks: [{ key: 'unknown', capabilities: ['workflow.not-registered.v1'], inputUnits: 1 }],
    })),
    /不在任何受支持档位中/,
  );
});

test('失败替换至多一次、受预算约束，且 budget_exceeded 严禁升档', () => {
  const subtask = { key: 'extract', capabilities: ['local.jsonl-summary.v1'], inputUnits: 20000 };
  const first = selectReplacement(
    { key: 'extract', from: 'economy', replacements: 0, subtask },
    { key: 'extract', signal: 'timeout', detail: '超过 90s' },
    { maxCostMinor: 50, maxSteps: 4, maxDepth: 2 },
  );
  assert.equal(first.from, 'economy');
  assert.equal(first.to, 'balanced');
  assert.equal(first.modelTier, 'standard');
  assert.match(first.decisionDigest, /^[a-f0-9]{64}$/);

  // 第二次替换必须抛错。
  assert.throws(
    () => selectReplacement(
      { key: 'extract', from: 'balanced', replacements: MAX_REPLACEMENTS_PER_SUBTASK },
      { key: 'extract', signal: 'timeout' },
    ),
    /已替换过一次/,
  );

  // 升档后超出预算包络必须抛 RoutingBudgetError。
  assert.throws(
    () => selectReplacement(
      { key: 'extract', from: 'economy', replacements: 0, subtask },
      { key: 'extract', signal: 'timeout' },
      { maxCostMinor: 10, maxSteps: 4, maxDepth: 2 },
    ),
    RoutingBudgetError,
  );

  // budget_exceeded / capability_missing / validation_failed 均不可通过升档修复。
  for (const signal of ['budget_exceeded', 'capability_missing', 'validation_failed'] as const) {
    assert.throws(
      () => selectReplacement(
        { key: 'extract', from: 'economy', replacements: 0 },
        { key: 'extract', signal },
      ),
      /不可通过升档替换修复/,
    );
  }
});

test('最高档无档可升及子任务 key 不匹配直接拒绝', () => {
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
  assert.throws(() => parseRoutingInput({ ...plan(), extra: true }), /Schema/);
  assert.throws(() => parseRoutingInput(plan({ budget: { maxCostMinor: -1, maxSteps: 8, maxDepth: 2 } })), /Schema/);
  assert.throws(
    () => parseRoutingInput(plan({ budget: { maxCostMinor: Number.POSITIVE_INFINITY, maxSteps: 8, maxDepth: 2 } })),
    /Schema/,
  );
  assert.throws(() => parseRoutingInput(plan({ budget: { maxCostMinor: 100, maxSteps: 1.5, maxDepth: 2 } })), /Schema/);
  assert.throws(
    () => parseRoutingInput(plan({ subtasks: [{ key: 'a', capabilities: [], inputUnits: 1 }] })),
    /Schema|至少声明一个能力/,
  );
  assert.throws(
    () => parseRoutingInput(plan({
      subtasks: [
        { key: 'a', capabilities: ['local.jsonl-summary.v1'], inputUnits: 1 },
        { key: 'a', capabilities: ['local.jsonl-summary.v1'], inputUnits: 2 },
      ],
    })),
    /重复/,
  );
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
