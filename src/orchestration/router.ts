import { createHash } from 'node:crypto';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';

/**
 * 动态组队路由器（M2 / v11 板块 ①）。
 *
 * 本模块是**纯函数**：不连接数据库、不发起网络请求、不读写文件、不读取环境变量。
 * 它只把「子任务画像 + 预算包络 + 可用能力目录」映射成一个可复现的路由决策，
 * 由编排层（`src/orchestration/lead.ts`）在执行阶段调用并持久化结果。
 *
 * 三条不可妥协的语义：
 * 1. 预算/深度/步数任一超限时，要么显式降档并在 `rule` 中写明，要么直接失败，
 *    **绝不**静默回退到最贵档；
 * 2. 子任务声明的能力不在任何 profile 中时必须报错，禁止猜测；
 * 3. 同一子任务在同一计划版本内最多替换一次，第二次替换必须失败。
 */

export type RoutingProfileId = 'economy' | 'balanced' | 'deep';

export interface RoutingProfile {
  readonly id: RoutingProfileId;
  /** 该档相对基准成本的系数；`balanced` 固定为 1。 */
  readonly costFactor: number;
  readonly maxCostMinor: number;
  readonly maxSteps: number;
  readonly maxDepth: number;
  readonly capabilities: readonly string[];
}

export const ROUTING_PROFILES: Readonly<Record<RoutingProfileId, RoutingProfile>> = {
  economy: {
    id: 'economy',
    costFactor: 0.5,
    maxCostMinor: 50,
    maxSteps: 2,
    maxDepth: 1,
    capabilities: ['local.jsonl-summary.v1'],
  },
  balanced: {
    id: 'balanced',
    costFactor: 1,
    maxCostMinor: 120,
    maxSteps: 4,
    maxDepth: 2,
    capabilities: ['local.jsonl-summary.v1', 'local.llm-brief.v1'],
  },
  deep: {
    id: 'deep',
    costFactor: 2,
    maxCostMinor: 400,
    maxSteps: 8,
    maxDepth: 3,
    capabilities: ['local.jsonl-summary.v1', 'local.llm-brief.v1', 'agent.lead-orchestrate.v1'],
  },
};

const PROFILE_ORDER: readonly RoutingProfileId[] = ['economy', 'balanced', 'deep'];

export const MAX_ROUTING_SUBTASKS = 8;
export const MAX_ROUTING_STEPS = 64;
export const MAX_ROUTING_COST_MINOR = 1_000_000;
export const MAX_REPLACEMENTS_PER_SUBTASK = 1;
export const MAX_ROUTING_DEPTH = 3;

const subtaskKeySchema = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$',
});

/** 子任务画像：只描述「要做什么」，不携带执行结果。 */
const subtaskSchema = Type.Object({
  key: subtaskKeySchema,
  /** 该子任务声明需要的能力（工作流 id）。 */
  capabilities: Type.Array(Type.String({ minLength: 1, maxLength: 120, pattern: '\\S' }), {
    minItems: 1,
    maxItems: 8,
  }),
  /** 输入规模提示，用于成本估算；单位由调用方定义（例如行数、字符数）。 */
  inputUnits: Type.Integer({ minimum: 0, maximum: 1_000_000 }),
  /** 是否需要深任务能力（例如多轮推理）。 */
  deepIntent: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

/** 预算包络：由调用方给出，路由器不得自行放宽。 */
const budgetSchema = Type.Object({
  maxCostMinor: Type.Integer({ minimum: 1, maximum: MAX_ROUTING_COST_MINOR }),
  maxSteps: Type.Integer({ minimum: 1, maximum: MAX_ROUTING_STEPS }),
  maxDepth: Type.Integer({ minimum: 1, maximum: MAX_ROUTING_DEPTH }),
}, { additionalProperties: false });

export const routingInputSchema = Type.Object({
  planKey: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
  budget: budgetSchema,
  subtasks: Type.Array(subtaskSchema, { minItems: 1, maxItems: MAX_ROUTING_SUBTASKS }),
}, { additionalProperties: false });

export type RoutingInput = Static<typeof routingInputSchema>;
export type RoutingSubtask = Static<typeof subtaskSchema>;

export interface RoutingRejection {
  readonly profile: RoutingProfileId;
  /** 具体否决信号，禁止写笼统的「失败」。 */
  readonly reason: string;
}

export interface RoutedSubtask {
  readonly key: string;
  readonly profile: RoutingProfileId;
  readonly rule: string;
  readonly estimatedCostMinor: number;
  readonly estimatedSteps: number;
  readonly rejected: readonly RoutingRejection[];
}

export interface RoutingDecision {
  readonly planKey: string;
  readonly subtasks: readonly RoutedSubtask[];
  /** 计划级总成本估算；必须落在预算包络内。 */
  readonly totalCostMinor: number;
  readonly totalSteps: number;
  readonly profile: RoutingProfileId;
  readonly rule: string;
  readonly decisionDigest: string;
}

export type RoutingFailureSignal =
  | 'timeout'
  | 'budget_exceeded'
  | 'capability_missing'
  | 'validation_failed';

export interface RoutingFailure {
  readonly key: string;
  readonly signal: RoutingFailureSignal;
  readonly detail?: string;
}

export interface RoutingReplacement {
  readonly key: string;
  readonly from: RoutingProfileId;
  readonly to: RoutingProfileId;
  readonly signal: RoutingFailureSignal;
  readonly decisionDigest: string;
}

function fail(message: string): never {
  throw new Error(message);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries: string[] = [];
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) entries.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
    }
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function digestOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

function profileSupports(profile: RoutingProfile, capability: string): boolean {
  return profile.capabilities.includes(capability);
}

/** 估算单个子任务在指定档位下的步数与成本；纯算术，不读取任何外部状态。 */
function estimate(profile: RoutingProfile, subtask: RoutingSubtask): { steps: number; costMinor: number } {
  const steps = Math.min(profile.maxSteps, Math.max(1, subtask.capabilities.length));
  const baseUnits = Math.max(1, subtask.inputUnits);
  // 单位成本基准 1 minor / 1000 input units，再乘档位系数；向上取整避免低估。
  const rawCost = Math.ceil((baseUnits / 1000) * profile.costFactor) * steps;
  return { steps, costMinor: Math.max(1, rawCost) };
}

/**
 * 严格解析路由输入。未知字段、非法数字、空能力集合一律 fail-closed。
 * 校验与 HTTP 边界共享同一套规则，业务校验只写在这里。
 */
export function parseRoutingInput(input: unknown): RoutingInput {
  if (!Check(routingInputSchema, input)) {
    fail('路由输入不符合 Schema 约束。');
  }
  const parsed = input as RoutingInput;
  const planKey = parsed.planKey.trim();
  if (!planKey) fail('planKey 不能为空。');

  const seen = new Set<string>();
  for (const subtask of parsed.subtasks) {
    if (seen.has(subtask.key)) fail(`子任务 key 重复：${subtask.key}`);
    seen.add(subtask.key);
    if (subtask.capabilities.length === 0) fail(`子任务 ${subtask.key} 至少声明一个能力。`);
    const duplicated = subtask.capabilities.filter((item, index) => subtask.capabilities.indexOf(item) !== index);
    if (duplicated.length > 0) fail(`子任务 ${subtask.key} 重复声明能力：${duplicated[0]}`);
    for (const capability of subtask.capabilities) {
      if (!capability.trim()) fail(`子任务 ${subtask.key} 的能力名不能为空。`);
    }
  }
  return { planKey, budget: parsed.budget, subtasks: parsed.subtasks };
}

export function acceptsRoutingInput(input: unknown): boolean {
  try {
    parseRoutingInput(input);
    return true;
  } catch {
    return false;
  }
}

/**
 * 为单个子任务选档。
 *
 * 规则顺序（先到先得，第一条命中即为 `rule`）：
 * 1. `deep-intent`：声明 `deepIntent` 且 `deep` 档满足能力 -> deep；
 * 2. `budget-fit`：从低到高取第一个「能力齐备 + 步数/成本不超预算」的档；
 * 3. 若没有任何档位同时满足能力与预算，则按能力优先选最低可用档，
 *    并在 `rule` 中记为 `budget-exceeded:<profile>`（显式记录，不静默）。
 * 能力完全缺失时直接报错。
 */
function routeOne(subtask: RoutingSubtask, budget: RoutingInput['budget']): RoutedSubtask {
  const rejected: RoutingRejection[] = [];
  const capable = PROFILE_ORDER.filter(id => {
    const profile = ROUTING_PROFILES[id];
    const missing = subtask.capabilities.filter(item => !profileSupports(profile, item));
    if (missing.length > 0) {
      rejected.push({ profile: id, reason: `capability_missing:${missing.join(',')}` });
      return false;
    }
    return true;
  });

  if (capable.length === 0) {
    fail(`子任务 ${subtask.key} 声明的能力不在任何受支持档位中：${subtask.capabilities.join(',')}。`);
  }

  const feasible = capable.filter(id => {
    const profile = ROUTING_PROFILES[id];
    const { steps, costMinor } = estimate(profile, subtask);
    if (steps > budget.maxSteps) {
      rejected.push({ profile: id, reason: `steps_exceeded:${steps}>${budget.maxSteps}` });
      return false;
    }
    if (costMinor > budget.maxCostMinor) {
      rejected.push({ profile: id, reason: `budget_exceeded:${costMinor}>${budget.maxCostMinor}` });
      return false;
    }
    if (profile.maxDepth < budget.maxDepth) {
      rejected.push({ profile: id, reason: `depth_insufficient:${profile.maxDepth}<${budget.maxDepth}` });
      return false;
    }
    return true;
  });

  if (subtask.deepIntent === true && feasible.includes('deep')) {
    const { steps, costMinor } = estimate(ROUTING_PROFILES.deep, subtask);
    return { key: subtask.key, profile: 'deep', rule: 'deep-intent', estimatedCostMinor: costMinor, estimatedSteps: steps, rejected };
  }

  if (feasible.length > 0) {
    const chosen = feasible[0];
    const { steps, costMinor } = estimate(ROUTING_PROFILES[chosen], subtask);
    return { key: subtask.key, profile: chosen, rule: 'budget-fit', estimatedCostMinor: costMinor, estimatedSteps: steps, rejected };
  }

  // 没有档位同时满足能力与预算：能力优先选最低可用档，但必须显式记录超预算。
  const fallback = capable[0];
  const { steps, costMinor } = estimate(ROUTING_PROFILES[fallback], subtask);
  return {
    key: subtask.key,
    profile: fallback,
    rule: `budget-exceeded:${fallback}`,
    estimatedCostMinor: costMinor,
    estimatedSteps: steps,
    rejected,
  };
}

function highestProfile(ids: readonly RoutingProfileId[]): RoutingProfileId {
  let best: RoutingProfileId = ids[0] ?? 'economy';
  for (const id of ids) {
    if (PROFILE_ORDER.indexOf(id) > PROFILE_ORDER.indexOf(best)) best = id;
  }
  return best;
}

/**
 * 计划级路由。所有子任务都必须路由成功；任一子任务能力缺失即整体失败，
 * 不返回「部分成功」的决策，避免调用方误用不完整结果。
 */
export function routePlan(input: unknown): RoutingDecision {
  const parsed = parseRoutingInput(input);
  const routed = parsed.subtasks.map(subtask => routeOne(subtask, parsed.budget));
  const totalCostMinor = routed.reduce((sum, item) => sum + item.estimatedCostMinor, 0);
  const totalSteps = routed.reduce((sum, item) => sum + item.estimatedSteps, 0);
  const profile = highestProfile(routed.map(item => item.profile));
  const overBudget = routed.filter(item => item.rule.startsWith('budget-exceeded:')).map(item => item.key);

  const decision = {
    planKey: parsed.planKey,
    budget: parsed.budget,
    subtasks: routed.map(item => ({
      key: item.key,
      profile: item.profile,
      rule: item.rule,
      estimatedCostMinor: item.estimatedCostMinor,
      estimatedSteps: item.estimatedSteps,
    })),
    totalCostMinor,
    totalSteps,
    profile,
  };

  return {
    planKey: parsed.planKey,
    subtasks: routed,
    totalCostMinor,
    totalSteps,
    profile,
    rule: overBudget.length > 0 ? `budget-exceeded:${overBudget.join(',')}` : 'budget-fit',
    decisionDigest: digestOf(decision),
  };
}

export function routeSubtask(input: unknown, key: string): RoutedSubtask {
  const decision = routePlan(input);
  const found = decision.subtasks.find(item => item.key === key);
  if (!found) fail(`路由决策中不存在子任务 ${key}。`);
  return found;
}

/**
 * 失败替换：同一子任务在同一计划版本内至多替换一次。
 *
 * `previous` 必须是该子任务**已经替换过**的结果（`from`）时才会再做一次替换；
 * 第二次调用直接失败。替换只能升档，不能降档到更弱的档位，避免用降级掩盖失败。
 */
export function selectReplacement(
  previous: { readonly key: string; readonly from: RoutingProfileId; readonly replacements: number },
  failure: RoutingFailure,
): RoutingReplacement {
  if (previous.replacements >= MAX_REPLACEMENTS_PER_SUBTASK) {
    fail(`子任务 ${previous.key} 已替换过一次，不允许再次替换。`);
  }
  if (failure.key !== previous.key) {
    fail(`替换失败信号属于子任务 ${failure.key}，与 ${previous.key} 不匹配。`);
  }
  if (failure.signal === 'validation_failed' || failure.signal === 'capability_missing') {
    fail(`子任务 ${previous.key} 的失败信号 ${failure.signal} 不可通过换档修复，需人工处理。`);
  }
  const fromIndex = PROFILE_ORDER.indexOf(previous.from);
  const to = PROFILE_ORDER[Math.min(PROFILE_ORDER.length - 1, fromIndex + 1)];
  if (to === previous.from) {
    fail(`子任务 ${previous.key} 已在最高档 ${previous.from}，没有更高档位可替换。`);
  }
  const payload = {
    key: previous.key,
    from: previous.from,
    to,
    signal: failure.signal,
    detail: failure.detail ?? null,
  };
  return {
    key: previous.key,
    from: previous.from,
    to,
    signal: failure.signal,
    ...(failure.detail !== undefined ? { detail: failure.detail } : {}),
    decisionDigest: digestOf(payload),
  };
}
