import { createHash } from 'node:crypto';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import { canonicalJson } from '@aap/core';

/**
 * 动态组队路由器（M2 / v11 板块 ①，Wave 1.5 修复收口）。
 *
 * 本模块是**纯函数**：不连接数据库、不发起网络请求、不读写文件、不读取环境变量。
 * 它只把「子任务画像 + 预算包络 + 可用能力目录」映射成一个可复现的路由决策，
 * 由编排层（`src/orchestration/lead.ts`）在执行阶段调用并持久化结果。
 *
 * 四条不可妥协的语义：
 * 1. 单项与计划级总成本/总步数/深度均严格受预算包络约束，超预算一律显式抛错
 *    fail-closed，**绝不**静默放行超预算计划或隐式回退到最贵档；
 * 2. 深度检查按子任务自身 `requiredDepth`（默认 1，含编排能力默认 2）判断，
 *    `budget.maxDepth` 是允许的最大深度上限而非最小要求，避免宽松预算反而强迫升档；
 * 3. 子任务声明的能力不在任何 profile 中时必须报错，禁止猜测；
 * 4. 同一子任务在同一计划版本内最多替换一次；`budget_exceeded` / `validation_failed`
 *    / `capability_missing` 禁止通过升档掩盖，升档替换同样受预算包络约束。
 */

export type RoutingProfileId = 'economy' | 'balanced' | 'deep';

export interface RoutingProfile {
  readonly id: RoutingProfileId;
  /** 模型档位标签（由执行层映射到受控 RoleModelPolicy / 模型目录）。 */
  readonly modelTier: 'light' | 'standard' | 'frontier';
  /** 该档相对基准成本的系数；`balanced` 固定为 1。 */
  readonly costFactor: number;
  /** 单子任务在该档允许的最大估算成本上限（minor units）。 */
  readonly maxCostMinor: number;
  readonly maxSteps: number;
  readonly maxDepth: number;
  readonly capabilities: readonly string[];
}

export const ROUTING_PROFILES: Readonly<Record<RoutingProfileId, RoutingProfile>> = {
  economy: {
    id: 'economy',
    modelTier: 'light',
    costFactor: 0.5,
    maxCostMinor: 50,
    maxSteps: 2,
    maxDepth: 1,
    capabilities: ['local.jsonl-summary.v1'],
  },
  balanced: {
    id: 'balanced',
    modelTier: 'standard',
    costFactor: 1,
    maxCostMinor: 120,
    maxSteps: 4,
    maxDepth: 2,
    capabilities: ['local.jsonl-summary.v1', 'local.llm-brief.v1', 'local.llm-tournament.v1'],
  },
  deep: {
    id: 'deep',
    modelTier: 'frontier',
    costFactor: 2,
    maxCostMinor: 400,
    maxSteps: 8,
    maxDepth: 3,
    capabilities: ['local.jsonl-summary.v1', 'local.llm-brief.v1', 'local.llm-tournament.v1', 'agent.lead-orchestrate.v1'],
  },
};

const PROFILE_ORDER: readonly RoutingProfileId[] = ['economy', 'balanced', 'deep'];

/**
 * 档位与模型档级的**只读权威清单**（对外共享给 HTTP 边界做入参白名单）。
 *
 * 之前 `src/server/http.ts` 手抄了一份 `['economy','balanced','deep']` /
 * `['light','standard','frontier']` 做校验：新增档位时两份清单会静默漂移，
 * 表现为「路由器能产出新档、HTTP 边界却把它判成非法值」。这里由路由器导出，
 * 服务端 import 复用，编译期即强绑定。
 */
export const ROUTING_PROFILE_IDS: readonly RoutingProfileId[] = PROFILE_ORDER;
export const ROUTING_TIERS: readonly RoutingProfile['modelTier'][] = ['light', 'standard', 'frontier'];

export const MAX_ROUTING_SUBTASKS = 8;
export const MAX_ROUTING_STEPS = 64;
export const MAX_ROUTING_COST_MINOR = 1_000_000;
export const MAX_REPLACEMENTS_PER_SUBTASK = 1;
export const MAX_ROUTING_DEPTH = 3;

export class RoutingBudgetError extends Error {
  readonly rejected: readonly RoutingRejection[];

  constructor(message: string, rejected: readonly RoutingRejection[] = []) {
    super(message);
    this.name = 'RoutingBudgetError';
    this.rejected = rejected;
  }
}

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
  /** 子任务自身所需最小委派深度（默认 1，含树状编排能力时默认 2）。 */
  requiredDepth: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_ROUTING_DEPTH })),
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
export type RoutingBudget = Static<typeof budgetSchema>;

export interface RoutingRejection {
  readonly profile: RoutingProfileId;
  /** 具体否决信号，禁止写笼统的「失败」。 */
  readonly reason: string;
}

export interface RoutedSubtask {
  readonly key: string;
  readonly profile: RoutingProfileId;
  readonly modelTier: RoutingProfile['modelTier'];
  readonly rule: string;
  readonly estimatedCostMinor: number;
  readonly estimatedSteps: number;
  readonly requiredDepth: number;
  readonly rejected: readonly RoutingRejection[];
}

export interface RoutingDecision {
  readonly planKey: string;
  readonly subtasks: readonly RoutedSubtask[];
  /** 计划级总成本估算；强制落在预算包络内。 */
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
  readonly modelTier: RoutingProfile['modelTier'];
  readonly signal: RoutingFailureSignal;
  readonly detail?: string;
  readonly decisionDigest: string;
}

function fail(message: string): never {
  throw new Error(message);
}

function digestOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

function profileSupports(profile: RoutingProfile, capability: string): boolean {
  return profile.capabilities.includes(capability);
}

/**
 * 只考虑「声明能力齐备」的档位，并按档位记下每一条否决信号。
 *
 * 这是能力侧的**唯一**判定点：凡是需要知道「某子任务的能力在哪些档可用」的地方都
 * 只问它，因此不会出现两处各写一份 `capabilities.includes` 而在空串、大小写或部分
 * 匹配上产生分歧。
 */
function capableProfiles(
  subtask: Pick<RoutingSubtask, 'capabilities'>,
  rejected: RoutingRejection[],
): RoutingProfileId[] {
  return PROFILE_ORDER.filter(id => {
    const profile = ROUTING_PROFILES[id];
    const missing = subtask.capabilities.filter(item => !profileSupports(profile, item));
    if (missing.length > 0) {
      rejected.push({ profile: id, reason: `capability_missing:${missing.join(',')}` });
      return false;
    }
    return true;
  });
}

/**
 * 组装单个子任务的路由结果。
 *
 * `deep-intent` 与 `budget-fit` 两条分支的返回体此前逐字段抄了两遍：档位、模型档级、
 * 估算成本/步数与深度必须来自**同一个** profile，抄写时漏改一处就会出现「档位写 deep、
 * 档级却还是 standard」这类自相矛盾的决策。收敛到本函数后，两条分支只能给出档位与规则。
 */
function routedWith(
  subtask: RoutingSubtask,
  profileId: RoutingProfileId,
  rule: string,
  requiredDepth: number,
  rejected: RoutingRejection[],
): RoutedSubtask {
  const profile = ROUTING_PROFILES[profileId];
  const { steps, costMinor } = estimate(profile, subtask);
  return {
    key: subtask.key,
    profile: profileId,
    modelTier: profile.modelTier,
    rule,
    estimatedCostMinor: costMinor,
    estimatedSteps: steps,
    requiredDepth,
    rejected,
  };
}

function effectiveRequiredDepth(subtask: RoutingSubtask): number {
  if (subtask.requiredDepth !== undefined) return subtask.requiredDepth;
  return subtask.capabilities.includes('agent.lead-orchestrate.v1') ? 2 : 1;
}

/** 估算单个子任务在指定档位下的步数与成本；纯算术，不读取任何外部状态。 */
function estimate(profile: RoutingProfile, subtask: RoutingSubtask): { steps: number; costMinor: number } {
  const steps = Math.max(1, subtask.capabilities.length);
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
 * 1. 若子任务所需深度 `requiredDepth > budget.maxDepth`，直接 fail-closed 报错；
 * 2. 逐档检查能力、档位步数/成本上限与预算包络（记录每档具体否决信号）；
 * 3. `deep-intent`：声明 `deepIntent` 且 `deep` 档可行 -> deep；
 * 4. `budget-fit`：从低到高取第一个「能力齐备 + 步数/成本/深度均满足」的档；
 * 5. 若无任何档位可行，抛出 `RoutingBudgetError`（显式失败，绝不静默放行）。
 */
function routeOne(subtask: RoutingSubtask, budget: RoutingBudget): RoutedSubtask {
  const requiredDepth = effectiveRequiredDepth(subtask);
  if (requiredDepth > budget.maxDepth) {
    throw new RoutingBudgetError(
      `子任务 ${subtask.key} 需要深度 ${requiredDepth}，超过预算允许的最大深度 ${budget.maxDepth}。`,
    );
  }

  const rejected: RoutingRejection[] = [];
  const capable = capableProfiles(subtask, rejected);

  if (capable.length === 0) {
    fail(`子任务 ${subtask.key} 声明的能力不在任何受支持档位中：${subtask.capabilities.join(',')}。`);
  }

  const feasible = capable.filter(id => {
    const profile = ROUTING_PROFILES[id];
    const { steps, costMinor } = estimate(profile, subtask);
    if (steps > profile.maxSteps) {
      rejected.push({ profile: id, reason: `profile_steps_exceeded:${steps}>${profile.maxSteps}` });
      return false;
    }
    if (steps > budget.maxSteps) {
      rejected.push({ profile: id, reason: `steps_exceeded:${steps}>${budget.maxSteps}` });
      return false;
    }
    if (costMinor > profile.maxCostMinor) {
      rejected.push({ profile: id, reason: `profile_cost_exceeded:${costMinor}>${profile.maxCostMinor}` });
      return false;
    }
    if (costMinor > budget.maxCostMinor) {
      rejected.push({ profile: id, reason: `budget_exceeded:${costMinor}>${budget.maxCostMinor}` });
      return false;
    }
    if (profile.maxDepth < requiredDepth) {
      rejected.push({ profile: id, reason: `depth_insufficient:${profile.maxDepth}<${requiredDepth}` });
      return false;
    }
    return true;
  });

  if (subtask.deepIntent === true && feasible.includes('deep')) {
    return routedWith(subtask, 'deep', 'deep-intent', requiredDepth, rejected);
  }

  if (feasible.length > 0) {
    return routedWith(subtask, feasible[0], 'budget-fit', requiredDepth, rejected);
  }

  const details = rejected.map(item => `${item.profile}(${item.reason})`).join('; ');
  throw new RoutingBudgetError(
    `子任务 ${subtask.key} 无任何档位满足预算或深度约束：${details}`,
    rejected,
  );
}

function highestProfile(ids: readonly RoutingProfileId[]): RoutingProfileId {
  let best: RoutingProfileId = ids[0] ?? 'economy';
  for (const id of ids) {
    if (PROFILE_ORDER.indexOf(id) > PROFILE_ORDER.indexOf(best)) best = id;
  }
  return best;
}

/**
 * 计划级路由。所有子任务单项与计划整体（总成本、总步数、深度）都必须落在预算包络内；
 * 任一子任务能力缺失或预算超限即整体 fail-closed 抛错，不返回超预算决策。
 */
export function routePlan(input: unknown): RoutingDecision {
  const parsed = parseRoutingInput(input);
  const routed = parsed.subtasks.map(subtask => routeOne(subtask, parsed.budget));
  const totalCostMinor = routed.reduce((sum, item) => sum + item.estimatedCostMinor, 0);
  const totalSteps = routed.reduce((sum, item) => sum + item.estimatedSteps, 0);

  if (totalCostMinor > parsed.budget.maxCostMinor) {
    throw new RoutingBudgetError(
      `计划 ${parsed.planKey} 总估算成本 ${totalCostMinor} 超过预算上限 ${parsed.budget.maxCostMinor}。`,
    );
  }
  if (totalSteps > parsed.budget.maxSteps) {
    throw new RoutingBudgetError(
      `计划 ${parsed.planKey} 总估算步数 ${totalSteps} 超过预算上限 ${parsed.budget.maxSteps}。`,
    );
  }

  const profile = highestProfile(routed.map(item => item.profile));
  const hasDeepIntent = routed.some(item => item.rule === 'deep-intent');
  const planRule = hasDeepIntent ? 'deep-intent' : 'budget-fit';

  const decision = {
    planKey: parsed.planKey,
    budget: parsed.budget,
    subtasks: routed.map(item => ({
      key: item.key,
      profile: item.profile,
      modelTier: item.modelTier,
      rule: item.rule,
      estimatedCostMinor: item.estimatedCostMinor,
      estimatedSteps: item.estimatedSteps,
      requiredDepth: item.requiredDepth,
    })),
    totalCostMinor,
    totalSteps,
    profile,
    rule: planRule,
  };

  return {
    planKey: parsed.planKey,
    subtasks: routed,
    totalCostMinor,
    totalSteps,
    profile,
    rule: planRule,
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
 * - `budget_exceeded`、`validation_failed`、`capability_missing` 不可通过升档掩盖，直接拒绝；
 * - 升档替换时若提供 `budget` / `subtask`，必须核对目标档位仍在预算与档位上限内，避免替换击穿预算。
 */
export function selectReplacement(
  previous: {
    readonly key: string;
    readonly from: RoutingProfileId;
    readonly replacements: number;
    readonly subtask?: RoutingSubtask;
  },
  failure: RoutingFailure,
  budget?: RoutingBudget,
): RoutingReplacement {
  if (previous.replacements >= MAX_REPLACEMENTS_PER_SUBTASK) {
    fail(`子任务 ${previous.key} 已替换过一次，不允许再次替换。`);
  }
  if (failure.key !== previous.key) {
    fail(`替换失败信号属于子任务 ${failure.key}，与 ${previous.key} 不匹配。`);
  }
  if (
    failure.signal === 'validation_failed'
    || failure.signal === 'capability_missing'
    || failure.signal === 'budget_exceeded'
  ) {
    fail(`子任务 ${previous.key} 的失败信号 ${failure.signal} 不可通过升档替换修复，需人工处理或调整预算。`);
  }
  const fromIndex = PROFILE_ORDER.indexOf(previous.from);
  const to = PROFILE_ORDER[Math.min(PROFILE_ORDER.length - 1, fromIndex + 1)];
  if (to === previous.from) {
    fail(`子任务 ${previous.key} 已在最高档 ${previous.from}，没有更高档位可替换。`);
  }

  const targetProfile = ROUTING_PROFILES[to];
  if (budget && previous.subtask) {
    const { steps, costMinor } = estimate(targetProfile, previous.subtask);
    if (costMinor > budget.maxCostMinor || costMinor > targetProfile.maxCostMinor) {
      throw new RoutingBudgetError(
        `子任务 ${previous.key} 升档至 ${to} 后估算成本 ${costMinor} 超过预算或档位上限（budget=${budget.maxCostMinor}, profile=${targetProfile.maxCostMinor}）。`,
      );
    }
    if (steps > budget.maxSteps || steps > targetProfile.maxSteps) {
      throw new RoutingBudgetError(
        `子任务 ${previous.key} 升档至 ${to} 后步数 ${steps} 超过预算上限 ${budget.maxSteps}。`,
      );
    }
  }

  const payload = {
    key: previous.key,
    from: previous.from,
    to,
    modelTier: targetProfile.modelTier,
    signal: failure.signal,
    detail: failure.detail ?? null,
  };
  return {
    key: previous.key,
    from: previous.from,
    to,
    modelTier: targetProfile.modelTier,
    signal: failure.signal,
    ...(failure.detail !== undefined ? { detail: failure.detail } : {}),
    decisionDigest: digestOf(payload),
  };
}
