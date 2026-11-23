import { createHash } from 'node:crypto';
import { Type, type Static, type TSchema } from 'typebox';
import { Check, Errors } from 'typebox/value';
import { canonicalJson } from '@aap/core';

/**
 * AAP 统一「并发三档预设 + 自定义配置中心」（纯函数模块）。
 *
 * 本模块不连接数据库、不发起网络请求、不读写文件、不读取环境变量：它只把
 * 「运维选择的并发模式 + 全局自定义数值 + 点位覆写 + 单次运行覆写」映射成每个
 * 业务点位可执行的**确定性策略**，由编排层与派单入口在构造任务时调用。
 *
 * 三层语义：
 * 1. **三档预设**（`low` / `medium` / `high`）给出整机与单任务的并发预算；
 *    `custom` 不是第四档，而是「以某一档为基线、再逐项自定义」的模式，基线缺省
 *    为 `medium`。
 * 2. **点位登记**（`CONCURRENCY_POINTS`）为 13 个 AAP/ACP 点位声明项目归属、默认
 *    对抗策略、默认选取数 `defaultTopK`、候选数上限 `maxCandidates` 与是否允许
 *    合成终稿。点位上限是**权威**：全局默认值被它夹取，点位级/运行级显式覆写
 *    越过它一律抛错。
 * 3. **四层合并**：预设（`CONCURRENCY_PRESETS`）→ custom 全局覆写 →
 *    `pointOverrides[pointId]` → 单次运行 `runOverride`。后一层只覆盖显式给出的
 *    字段，未给出的字段沿用前一层，绝不隐式回退到最宽档。
 *
 * fail-closed 红线（任何一条都不得放宽）：
 * - 未知模式 / 未知策略 / 未知点位 / 未知字段 / NaN / 小数 / 越界一律抛中文错误；
 * - `selectTopK <= candidates`、`candidates <= point.maxCandidates`、
 *   `maxParallelPerTask <= maxTotalConcurrency` 三条关系在解析与合并两处都要成立；
 * - 非 `custom` 模式携带 `basePreset` / `custom` 属于语义含糊，直接拒绝，而不是
 *   猜一个优先级；
 * - 未登记不允许合成终稿的点位，覆写只能显式关闭 `allowSynthesis`，不能打开。
 */

export const CONCURRENCY_PRESET_IDS = ['low', 'medium', 'high'] as const;
export type ConcurrencyPresetId = (typeof CONCURRENCY_PRESET_IDS)[number];

export const CONCURRENCY_MODES = ['low', 'medium', 'high', 'custom'] as const;
export type ConcurrencyMode = (typeof CONCURRENCY_MODES)[number];

export const TOURNAMENT_STRATEGIES = [
  'best_of_n_deterministic',
  'rubric_then_tournament',
  'multi_critic_panel',
] as const;
export type TournamentStrategy = (typeof TOURNAMENT_STRATEGIES)[number];

/** 整机并发天花板：对齐上游 90 并发池（50 Max + 4×10），与 `MAX_NON_PG_CONCURRENCY` 同口径。 */
export const MAX_CONCURRENCY_CEILING = 90;
/** 单点位候选数天花板（与高并发档的全局默认候选数同量级）。 */
export const MAX_CANDIDATES_CEILING = 32;
/** 单点位入选数天花板：覆盖「多选一 / 多选二 / 多选三 / 至多四选」。 */
export const MAX_TOP_K_CEILING = 4;
/** 多评审面板的评审席位数天花板。 */
export const MAX_CRITIC_PANELS_CEILING = 6;
/** `multi_critic_panel` 策略未继承到专用档位旋钮时的默认评审席位数。 */
export const DEFAULT_CRITIC_PANELS = 3;

/**
 * custom 模式未显式给出 `basePreset` 时使用的基线档。
 *
 * 只有这一个声明点：`parseConcurrencyConfig` 的规范化输出与 `presetIdOf` 的合并
 * 路径都必须引用它，否则两处各写一个 `'medium'`，改基线时会静默只改一半
 * （解析出的 `basePreset` 与实际参与合并的档位不一致）。
 */
const DEFAULT_CUSTOM_BASE_PRESET: ConcurrencyPresetId = 'medium';

export interface ConcurrencyPoint {
  readonly id: string;
  readonly project: 'aap' | 'acp';
  readonly title: string;
  /** 该点位默认使用的对抗/择优策略。 */
  readonly defaultStrategy: TournamentStrategy;
  /** 该点位默认入选数（点位下限，见 `resolvePointPolicy` 的基线规则）。 */
  readonly defaultTopK: number;
  /** 该点位候选数硬上限；任何显式覆写不得超过它。 */
  readonly maxCandidates: number;
  /** 是否允许把多个候选合成为终稿。 */
  readonly allowSynthesis: boolean;
}

/**
 * 13 个 AAP/ACP 并发点位登记表。新增点位只在这里追加一行：
 * `resolvePointPolicy` 会按登记项校验覆写键，未登记点位一律拒绝。
 */
const POINT_DEFINITIONS = [
  {
    id: 'acp.song-lyrics',
    project: 'acp',
    title: '歌曲歌词',
    defaultStrategy: 'rubric_then_tournament',
    defaultTopK: 1,
    maxCandidates: 16,
    allowSynthesis: false,
  },
  {
    id: 'acp.screenwriting',
    project: 'acp',
    title: '影视剧本',
    defaultStrategy: 'rubric_then_tournament',
    defaultTopK: 1,
    maxCandidates: 16,
    allowSynthesis: false,
  },
  {
    id: 'acp.mv-outline',
    project: 'acp',
    title: 'MV 分镜大纲',
    defaultStrategy: 'rubric_then_tournament',
    defaultTopK: 1,
    maxCandidates: 16,
    allowSynthesis: false,
  },
  {
    id: 'acp.drama-storyboard',
    project: 'acp',
    title: '短剧分镜',
    defaultStrategy: 'rubric_then_tournament',
    defaultTopK: 1,
    maxCandidates: 16,
    allowSynthesis: false,
  },
  {
    id: 'acp.prompt-enhance',
    project: 'acp',
    title: '提示词增强',
    defaultStrategy: 'best_of_n_deterministic',
    defaultTopK: 1,
    maxCandidates: 16,
    allowSynthesis: true,
  },
  {
    id: 'acp.character-compile',
    project: 'acp',
    title: '角色设定编译',
    defaultStrategy: 'best_of_n_deterministic',
    defaultTopK: 1,
    maxCandidates: 16,
    allowSynthesis: true,
  },
  {
    id: 'acp.cover-concept',
    project: 'acp',
    title: '封面概念',
    defaultStrategy: 'multi_critic_panel',
    defaultTopK: 3,
    maxCandidates: 16,
    allowSynthesis: false,
  },
  {
    id: 'acp.distribution-copy',
    project: 'acp',
    title: '分发文案',
    defaultStrategy: 'rubric_then_tournament',
    defaultTopK: 1,
    maxCandidates: 16,
    allowSynthesis: true,
  },
  {
    id: 'aap.llm-tournament',
    project: 'aap',
    title: 'LLM 对抗联赛',
    defaultStrategy: 'multi_critic_panel',
    defaultTopK: 2,
    maxCandidates: MAX_CANDIDATES_CEILING,
    allowSynthesis: true,
  },
  {
    id: 'aap.code-worktree',
    project: 'aap',
    title: '隔离编码',
    defaultStrategy: 'best_of_n_deterministic',
    defaultTopK: 1,
    maxCandidates: 4,
    allowSynthesis: false,
  },
  {
    id: 'aap.code-review',
    project: 'aap',
    title: '交叉评审',
    defaultStrategy: 'multi_critic_panel',
    defaultTopK: 2,
    maxCandidates: 6,
    allowSynthesis: true,
  },
  {
    id: 'aap.lead-decompose',
    project: 'aap',
    title: '主 Agent 分解',
    defaultStrategy: 'rubric_then_tournament',
    defaultTopK: 1,
    maxCandidates: 8,
    allowSynthesis: true,
  },
  {
    id: 'aap.rsi-dev-search',
    project: 'aap',
    title: 'RSI 选题搜索',
    defaultStrategy: 'best_of_n_deterministic',
    defaultTopK: 1,
    maxCandidates: 8,
    allowSynthesis: false,
  },
] as const satisfies readonly ConcurrencyPoint[];

export type ConcurrencyPointId = (typeof POINT_DEFINITIONS)[number]['id'];

/** 只读点位登记表（数组与每个条目都已冻结，调用方不能就地篡改）。 */
export const CONCURRENCY_POINTS: readonly ConcurrencyPoint[] = Object.freeze(
  POINT_DEFINITIONS.map(point => Object.freeze(point)),
);

const POINT_INDEX: ReadonlyMap<string, ConcurrencyPoint> = new Map(
  CONCURRENCY_POINTS.map(point => [point.id, point]),
);

export interface ConcurrencyPreset {
  readonly id: ConcurrencyPresetId;
  /** 整机可用并发槽位总数。 */
  readonly maxTotalConcurrency: number;
  /** 单个任务最多同时推进的并行数。 */
  readonly maxTaskConcurrency: number;
  /** 从整机槽位中预留给交互式派单的份额，必须严格小于整机上限。 */
  readonly reservedInteractiveSlots: number;
  /** 默认候选数（按点位上限夹取后使用）。 */
  readonly defaultCandidates: number;
  /** 档位期望的默认选取数；与点位 `defaultTopK` 取较大者作为基线。 */
  readonly defaultTopK: number;
  /** 是否启用两两对调式对抗。 */
  readonly pairwiseSwap: boolean;
  /** 编码点位（`aap.code-worktree`）的默认候选数。 */
  readonly codeCandidates: number;
  /** 交叉评审点位（`aap.code-review`）的默认评审席位数。 */
  readonly codeReviewPerspectives: number;
  /** RSI 非 PG 选题搜索的默认并发。 */
  readonly rsiNonPgConcurrency: number;
}

const PRESET_DEFINITIONS = [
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
] as const satisfies readonly ConcurrencyPreset[];

export const CONCURRENCY_PRESETS: Readonly<Record<ConcurrencyPresetId, ConcurrencyPreset>> = Object.freeze(
  Object.fromEntries(
    PRESET_DEFINITIONS.map(preset => [preset.id, Object.freeze(preset)]),
  ) as Record<ConcurrencyPresetId, ConcurrencyPreset>,
);

const modeSchema = Type.Union([
  Type.Literal('low'),
  Type.Literal('medium'),
  Type.Literal('high'),
  Type.Literal('custom'),
]);

const presetSchema = Type.Union([
  Type.Literal('low'),
  Type.Literal('medium'),
  Type.Literal('high'),
]);

const strategySchema = Type.Union([
  Type.Literal('best_of_n_deterministic'),
  Type.Literal('rubric_then_tournament'),
  Type.Literal('multi_critic_panel'),
]);

/** 单点位覆写：所有字段可选，未给出的字段沿用下一层，`additionalProperties: false` 拒绝未知键。 */
export const pointOverrideSchema = Type.Object({
  enabled: Type.Optional(Type.Boolean()),
  strategy: Type.Optional(strategySchema),
  candidates: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_CANDIDATES_CEILING })),
  selectTopK: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_TOP_K_CEILING })),
  pairwiseSwap: Type.Optional(Type.Boolean()),
  criticCount: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_CRITIC_PANELS_CEILING })),
  allowSynthesis: Type.Optional(Type.Boolean()),
  maxParallelPerTask: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_CONCURRENCY_CEILING })),
}, { additionalProperties: false });

export type PointOverride = Static<typeof pointOverrideSchema>;

/** custom 模式的全局覆写：数值上界与预设同口径，关系不变式在解析阶段校验。 */
const customOverridesSchema = Type.Object({
  maxTotalConcurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_CONCURRENCY_CEILING })),
  maxTaskConcurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_CONCURRENCY_CEILING })),
  reservedInteractiveSlots: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_CONCURRENCY_CEILING })),
  defaultCandidates: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_CANDIDATES_CEILING })),
  defaultTopK: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_TOP_K_CEILING })),
  pairwiseSwap: Type.Optional(Type.Boolean()),
  codeCandidates: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_CANDIDATES_CEILING })),
  codeReviewPerspectives: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_CRITIC_PANELS_CEILING })),
  rsiNonPgConcurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_CONCURRENCY_CEILING })),
}, { additionalProperties: false });

export type ConcurrencyOverrides = Static<typeof customOverridesSchema>;

export const concurrencyConfigSchema = Type.Object({
  mode: modeSchema,
  /** 仅 custom 模式使用；缺省为 `medium`。非 custom 模式携带它即判非法。 */
  basePreset: Type.Optional(presetSchema),
  /** 仅 custom 模式使用；非 custom 模式携带它即判非法。 */
  custom: Type.Optional(customOverridesSchema),
  /** 键必须是已登记点位 id，解析阶段逐条核对。 */
  pointOverrides: Type.Optional(Type.Record(
    Type.String({ minLength: 1, maxLength: 64, pattern: '\\S' }),
    pointOverrideSchema,
  )),
}, { additionalProperties: false });

export type ConcurrencyConfigInput = Static<typeof concurrencyConfigSchema>;

/** 规范化后的并发配置：`parseConcurrencyConfig` 的输出可再次喂回自身（幂等）。 */
export interface ConcurrencyConfig {
  readonly mode: ConcurrencyMode;
  /** 只在 `mode === 'custom'` 时出现，等于实际生效的基线档。 */
  readonly basePreset?: ConcurrencyPresetId;
  readonly custom?: Readonly<ConcurrencyOverrides>;
  readonly pointOverrides: Readonly<Record<string, Readonly<PointOverride>>>;
}

/** 四层合并后的单点位策略。 */
export interface ResolvedPointPolicy {
  readonly enabled: boolean;
  readonly pointId: string;
  readonly mode: ConcurrencyMode;
  readonly strategy: TournamentStrategy;
  /** 该点位允许的同时并行数（整机上限之内的每任务预算）。 */
  readonly effectiveConcurrency: number;
  readonly candidates: number;
  readonly selectTopK: number;
  readonly pairwiseSwap: boolean;
  readonly criticCount: number;
  readonly allowSynthesis: boolean;
  /** 由策略全字段经 `canonicalJson` + SHA-256 得出；同输入同摘要。 */
  readonly decisionDigest: string;
}

interface EffectiveGlobals {
  readonly maxTotalConcurrency: number;
  readonly maxTaskConcurrency: number;
  readonly reservedInteractiveSlots: number;
  readonly defaultCandidates: number;
  readonly defaultTopK: number;
  readonly pairwiseSwap: boolean;
  readonly codeCandidates: number;
  readonly codeReviewPerspectives: number;
  readonly rsiNonPgConcurrency: number;
}

interface PolicyDraft {
  enabled: boolean;
  strategy: TournamentStrategy;
  effectiveConcurrency: number;
  candidates: number;
  selectTopK: number;
  pairwiseSwap: boolean;
  criticCount: number;
  allowSynthesis: boolean;
}

function fail(message: string): never {
  throw new Error(message);
}

/**
 * 纯对象判定（原型必须是 `Object.prototype` 或 `null`）。
 *
 * TypeBox 的 `type: 'object'` 只排除 `null` 与数组，`Map` / `Set` / `Date` / 类实例
 * 全都能通过校验。这在配置入口是真实漏洞：
 * - `Object.assign(new Map(), { mode: 'low' })` 能通过 Schema，行为与普通对象一致，
 *   但它可能自带 getter 或内部槽，取值语义不由本模块掌控；
 * - 更糟的是 `pointOverrides` 传 `Map` 时，`Object.entries(map)` 恒为空数组，覆写被
 *   **静默丢弃**——用户以为设了候选数，实际按预设跑，正是 fail-closed 禁止的
 *   「看起来生效、实际没生效」。
 *
 * 因此所有对象入口都必须先过这道判定：宁可拒绝一种怪写法，也不接受静默丢配置。
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 所有对象入口共用的普通对象闸门：判定只在 `isPlainRecord` 里写一次，错误口径也
 * 只在这里拼一次。五处入口（顶层配置、`custom`、`pointOverrides` 容器、单个点位
 * 覆写、运行覆写）此前各写一句文案，新增入口时很容易复制出「只说不行、不说为什么
 * 不行」的半截错误；统一后每个入口都必须给出 `label` 定位。
 */
function requirePlainRecord(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    fail(`${label}必须是普通对象（不允许 Map / Set / Date / 类实例等非纯对象容器）。`);
  }
}

/**
 * Schema 校验 + 诊断的统一出口。
 *
 * 判定完全交给 `Check`（规则不在这里重写），失败时只把「首个可定位错误」拼进调用方
 * 给的中文前缀里；`describeSchemaFailure` 取不到条目时返回空串，错误依然抛出。
 * `parseConcurrencyConfig` 与 `resolvePointPolicy` 的两次校验因此不会出现
 * 「一处带位置、一处只报笼统失败」的口径漂移。
 */
function assertSchema(schema: TSchema, value: unknown, message: string): void {
  if (!Check(schema, value)) fail(`${message}${describeSchemaFailure(schema, value)}。`);
}

function digestOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

/**
 * 把 TypeBox 的首个校验错误翻译成一句可定位的中文说明。
 *
 * 只用于**诊断**：判定本身完全交给 `Check`/`Errors`，这里不重写任何规则，也不
 * 因为翻译失败而放行——取不到错误条目时回落成通用文案，调用方照样抛错。
 */
function describeSchemaFailure(schema: TSchema, input: unknown): string {
  const keywords = ['additionalProperties', 'required', 'const', 'type', 'minimum', 'maximum', 'minLength', 'maxLength'];
  type Entry = { keyword: string; instancePath: string; schemaPath: string; params: Record<string, unknown> };
  let best: Entry | null = null;
  let bestRank = -1;
  for (const raw of Errors(schema, input)) {
    const entry = raw as unknown as Entry;
    // `additionalProperties: false` 会先产出一条伪布尔错误（`schema is false`），
    // 直接展示它会掩盖真正的「未登记字段」条目。
    if (entry.keyword === 'boolean' && entry.schemaPath.endsWith('/additionalProperties')) continue;
    const rank = keywords.indexOf(entry.keyword);
    const score = rank < 0 ? 0 : keywords.length - rank;
    const depth = entry.instancePath.split('/').length;
    if (best === null || score > bestRank
      || (score === bestRank && depth > best.instancePath.split('/').length)) {
      best = entry;
      bestRank = score;
    }
  }
  if (best === null) return '';
  const located: Entry = best;
  const at = located.instancePath === '' ? '顶层对象' : located.instancePath;
  const detail = (() => {
    // 联合字面量只报第一条 `const` 会误导（「取值必须是 low」），这里给出完整候选集。
    if (located.schemaPath.includes('/properties/mode')) return `取值必须是 ${CONCURRENCY_MODES.join(' / ')} 之一`;
    if (located.schemaPath.includes('/properties/strategy')) {
      return `取值必须是 ${TOURNAMENT_STRATEGIES.join(' / ')} 之一`;
    }
    if (located.schemaPath.includes('/properties/basePreset')) {
      return `取值必须是 ${CONCURRENCY_PRESET_IDS.join(' / ')} 之一`;
    }
    switch (located.keyword) {
      case 'additionalProperties': {
        const names = located.params.additionalProperties;
        return `存在未登记的字段 ${Array.isArray(names) ? names.join('、') : ''}`;
      }
      case 'required': {
        const names = located.params.requiredProperties;
        return `缺少必填字段 ${Array.isArray(names) ? names.join('、') : ''}`;
      }
      case 'const':
        return `取值必须是 ${JSON.stringify(located.params.allowedValue)}`;
      case 'minimum':
        return `不得小于 ${String(located.params.limit)}`;
      case 'maximum':
        return `不得大于 ${String(located.params.limit)}`;
      case 'type': {
        const type = String(located.params.type);
        if (type === 'integer') return '必须是整数（NaN、小数与无穷大均不允许）';
        if (type === 'object') return '必须是对象';
        if (type === 'boolean') return '必须是布尔值';
        return `必须是 ${type} 类型`;
      }
      case 'minLength':
        return '长度不足';
      case 'maxLength':
        return '长度超限';
      default:
        return `不满足 ${located.keyword} 约束`;
    }
  })();
  return `（位置 ${at}：${detail}）`;
}

function isPresetId(value: string): value is ConcurrencyPresetId {
  return (CONCURRENCY_PRESET_IDS as readonly string[]).includes(value);
}

function presetOf(id: string): ConcurrencyPreset {
  if (!isPresetId(id)) fail(`未登记的并发预设：${id}（只允许 ${CONCURRENCY_PRESET_IDS.join(' / ')}）。`);
  return CONCURRENCY_PRESETS[id];
}

function pointOf(pointId: string): ConcurrencyPoint {
  const point = POINT_INDEX.get(pointId);
  if (!point) {
    fail(`未登记的并发点位：${pointId}（只允许 CONCURRENCY_POINTS 中登记的 ${CONCURRENCY_POINTS.length} 个点位）。`);
  }
  return point;
}

/** 档位基线 + custom 全局覆写合并成有效全局数值，并校验档内关系不变式。 */
function mergeGlobals(config: Pick<ConcurrencyConfig, 'mode' | 'basePreset' | 'custom'>): EffectiveGlobals {
  const base = presetOf(presetIdOf(config));
  const custom = config.custom ?? {};
  const globals: EffectiveGlobals = {
    maxTotalConcurrency: custom.maxTotalConcurrency ?? base.maxTotalConcurrency,
    maxTaskConcurrency: custom.maxTaskConcurrency ?? base.maxTaskConcurrency,
    reservedInteractiveSlots: custom.reservedInteractiveSlots ?? base.reservedInteractiveSlots,
    defaultCandidates: custom.defaultCandidates ?? base.defaultCandidates,
    defaultTopK: custom.defaultTopK ?? base.defaultTopK,
    pairwiseSwap: custom.pairwiseSwap ?? base.pairwiseSwap,
    codeCandidates: custom.codeCandidates ?? base.codeCandidates,
    codeReviewPerspectives: custom.codeReviewPerspectives ?? base.codeReviewPerspectives,
    rsiNonPgConcurrency: custom.rsiNonPgConcurrency ?? base.rsiNonPgConcurrency,
  };
  if (globals.maxTotalConcurrency > MAX_CONCURRENCY_CEILING) {
    fail(`整机并发上限 ${globals.maxTotalConcurrency} 超过天花板 ${MAX_CONCURRENCY_CEILING}。`);
  }
  if (globals.maxTaskConcurrency > globals.maxTotalConcurrency) {
    fail(
      `单任务并发上限 ${globals.maxTaskConcurrency} 不得超过整机并发上限 ${globals.maxTotalConcurrency}。`,
    );
  }
  if (globals.reservedInteractiveSlots >= globals.maxTotalConcurrency) {
    fail(
      `预留交互槽位 ${globals.reservedInteractiveSlots} 必须严格小于整机并发上限 ${globals.maxTotalConcurrency}，`
      + '否则交互式派单没有任何可用槽位。',
    );
  }
  if (globals.defaultTopK > globals.defaultCandidates) {
    fail(`默认选取数 ${globals.defaultTopK} 不得超过默认候选数 ${globals.defaultCandidates}。`);
  }
  if (globals.rsiNonPgConcurrency > globals.maxTotalConcurrency) {
    fail(
      `RSI 非 PG 并发 ${globals.rsiNonPgConcurrency} 不得超过整机并发上限 ${globals.maxTotalConcurrency}。`,
    );
  }
  return globals;
}

/** custom 模式取其基线档，其余模式 mode 本身即档位。 */
function presetIdOf(config: Pick<ConcurrencyConfig, 'mode' | 'basePreset'>): ConcurrencyPresetId {
  if (config.mode !== 'custom') return config.mode;
  return config.basePreset ?? DEFAULT_CUSTOM_BASE_PRESET;
}

/**
 * 点位基线：预设（含 custom 全局覆写）给出候选数、策略与并发预算。
 *
 * 两条基线规则（测试逐条覆盖）：
 * - 候选数：编码点位用 `codeCandidates`，其余用 `defaultCandidates`，再按点位
 *   `maxCandidates` 夹取。点位上限是权威，全局默认不得击穿它。
 * - 选取数：点位 `defaultTopK`（如封面 3）与档位 `defaultTopK` 取较大者，
 *   档位越高默认多选越多，同时不会被低档把点位下限压掉；随后按候选数夹取。
 *   夹取只针对**继承来的默认值**——点位级与运行级的显式覆写一旦越界一律抛错，
 *   绝不静默夹紧。
 */
function basePolicy(globals: EffectiveGlobals, point: ConcurrencyPoint): PolicyDraft {
  const branchCandidates = point.id === 'aap.code-worktree'
    ? globals.codeCandidates
    : globals.defaultCandidates;
  const criticCount = point.id === 'aap.code-review'
    ? Math.min(globals.codeReviewPerspectives, MAX_CRITIC_PANELS_CEILING)
    : DEFAULT_CRITIC_PANELS;
  const effectiveConcurrency = point.id === 'aap.rsi-dev-search'
    ? globals.rsiNonPgConcurrency
    : globals.maxTaskConcurrency;
  const candidates = Math.min(branchCandidates, point.maxCandidates);
  return {
    enabled: true,
    strategy: point.defaultStrategy,
    effectiveConcurrency,
    candidates,
    selectTopK: Math.min(Math.max(globals.defaultTopK, point.defaultTopK), candidates),
    pairwiseSwap: globals.pairwiseSwap,
    criticCount,
    allowSynthesis: point.allowSynthesis,
  };
}

/**
 * 把一层覆写叠加到草稿上。`path` 只用于错误定位（`pointOverrides[<id>]` 或 `runOverride`）。
 * 点位级与运行级是**显式**请求，越过点位上限/整机上限一律抛错，不做夹取。
 */
function applyOverride(
  draft: PolicyDraft,
  point: ConcurrencyPoint,
  globals: EffectiveGlobals,
  override: Readonly<PointOverride>,
  path: string,
): void {
  if (override.enabled !== undefined) draft.enabled = override.enabled;
  if (override.strategy !== undefined) draft.strategy = override.strategy;
  if (override.candidates !== undefined) {
    if (override.candidates > point.maxCandidates) {
      fail(
        `${path}.candidates=${override.candidates} 超过点位 ${point.id} 的候选上限 ${point.maxCandidates}。`,
      );
    }
    draft.candidates = override.candidates;
    // 只调低候选数、没有显式给出选取数时，把继承自下层的选取数夹到新候选数之内；
    // 显式给出 `selectTopK` 的冲突仍由 `assertPolicyInvariants` 严格报错。
    if (override.selectTopK === undefined && draft.selectTopK > override.candidates) {
      draft.selectTopK = override.candidates;
    }
  }
  if (override.selectTopK !== undefined) draft.selectTopK = override.selectTopK;
  if (override.pairwiseSwap !== undefined) draft.pairwiseSwap = override.pairwiseSwap;
  if (override.criticCount !== undefined) draft.criticCount = override.criticCount;
  if (override.allowSynthesis !== undefined) {
    if (override.allowSynthesis && !point.allowSynthesis) {
      fail(`点位 ${point.id} 不允许合成终稿，${path}.allowSynthesis 只能显式关闭。`);
    }
    draft.allowSynthesis = override.allowSynthesis;
  }
  if (override.maxParallelPerTask !== undefined) {
    if (override.maxParallelPerTask > globals.maxTotalConcurrency) {
      fail(
        `${path}.maxParallelPerTask=${override.maxParallelPerTask} 超过整机并发上限 `
        + `${globals.maxTotalConcurrency}。`,
      );
    }
    draft.effectiveConcurrency = override.maxParallelPerTask;
  }
}

/** 合并完成后必须仍然成立的跨字段关系。 */
function assertPolicyInvariants(point: ConcurrencyPoint, draft: PolicyDraft): void {
  if (draft.selectTopK > draft.candidates) {
    fail(
      `点位 ${point.id} 的选取数 ${draft.selectTopK} 超过候选数 ${draft.candidates}；`
      + '请提高 candidates 或降低 selectTopK。',
    );
  }
  if (draft.selectTopK > MAX_TOP_K_CEILING) {
    fail(`点位 ${point.id} 的选取数 ${draft.selectTopK} 超过天花板 ${MAX_TOP_K_CEILING}。`);
  }
  if (draft.criticCount > MAX_CRITIC_PANELS_CEILING) {
    fail(`点位 ${point.id} 的评审席位数 ${draft.criticCount} 超过天花板 ${MAX_CRITIC_PANELS_CEILING}。`);
  }
  if (draft.effectiveConcurrency < 1) {
    fail(`点位 ${point.id} 的有效并发 ${draft.effectiveConcurrency} 必须为正整数。`);
  }
}

/**
 * 严格解析并发配置。未知字段、未知点位、错误模式组合、NaN/小数/越界与跨字段关系
 * 不一致一律抛出中文错误。输出是规范化配置，可再次喂回本函数（幂等）。
 */
export function parseConcurrencyConfig(input: unknown): ConcurrencyConfig {
  requirePlainRecord(input, '并发配置');
  assertSchema(
    concurrencyConfigSchema,
    input,
    '并发配置不符合 Schema 约束：存在未知字段、类型错误或数值越界（NaN、小数与超上限值均不允许）',
  );
  const raw = input as ConcurrencyConfigInput;

  if (raw.custom !== undefined) requirePlainRecord(raw.custom, 'custom ');
  if (raw.pointOverrides !== undefined) {
    requirePlainRecord(raw.pointOverrides, 'pointOverrides ');
    for (const [pointId, override] of Object.entries(raw.pointOverrides)) {
      requirePlainRecord(override, `点位 ${pointId} 的覆写`);
    }
  }

  if (raw.mode !== 'custom') {
    if (raw.basePreset !== undefined) {
      fail(
        `非 custom 模式（${raw.mode}）不得指定 basePreset；如需在某一档基础上自定义，`
        + '请使用 mode=custom 并指定 basePreset。',
      );
    }
    if (raw.custom !== undefined) {
      fail(`非 custom 模式（${raw.mode}）不得携带 custom 覆写；如需自定义全局数值，请使用 mode=custom。`);
    }
  }

  // 承载点位覆写的容器必须**无原型**：`JSON.parse('{"__proto__":{...}}')` 会产生
  // 一个名为 `__proto__` 的自有键，用普通对象字面量承接时 `obj['__proto__'] = …`
  // 会被解释成「设置原型」而不是「写入属性」，于是这条未登记键从 `Object.entries`
  // 里消失、绕过「未登记点位」判定，同时悄悄改写该配置对象的原型。用
  // `Object.create(null)` + 先校验点位再写入，把这条路彻底堵死。
  const pointOverrides: Record<string, Readonly<PointOverride>> = Object.create(null);
  for (const [pointId, override] of Object.entries(raw.pointOverrides ?? {})) {
    // 先生效「点位必须已登记」，未登记键（含 `__proto__` / `constructor`）在写入前即被拒绝。
    pointOf(pointId);
    pointOverrides[pointId] = Object.freeze({ ...override });
  }

  const config: ConcurrencyConfig = {
    mode: raw.mode,
    ...(raw.mode === 'custom'
      ? { basePreset: raw.basePreset ?? DEFAULT_CUSTOM_BASE_PRESET }
      : {}),
    ...(raw.custom !== undefined ? { custom: Object.freeze({ ...raw.custom }) } : {}),
    pointOverrides: Object.freeze(pointOverrides),
  };

  const globals = mergeGlobals(config);

  // 预先核对点位覆写：点位必须已登记，显式值必须落在点位上限与整机上限之内。
  for (const [pointId, override] of Object.entries(config.pointOverrides)) {
    const point = pointOf(pointId);
    const draft = basePolicy(globals, point);
    applyOverride(draft, point, globals, override, `pointOverrides[${pointId}]`);
    assertPolicyInvariants(point, draft);
  }

  return config;
}

export function acceptsConcurrencyConfig(input: unknown): boolean {
  try {
    parseConcurrencyConfig(input);
    return true;
  } catch {
    return false;
  }
}

/** 只读点位清单（返回已冻结的登记表本身，调用方不得就地修改）。 */
export function listConcurrencyPoints(): readonly ConcurrencyPoint[] {
  return CONCURRENCY_POINTS;
}

export function getConcurrencyPreset(id: string): ConcurrencyPreset {
  return presetOf(id);
}

/**
 * 四层合并出单点位策略：
 * 预设（含 custom 全局覆写）→ `pointOverrides[pointId]` → 单次运行 `runOverride`。
 *
 * 传入配置会重新走一遍严格解析，因此把手工拼装、被篡改或不完整的对象直接传进来
 * 也会 fail-closed，不会产出半可信策略。
 */
export function resolvePointPolicy(
  config: ConcurrencyConfig,
  pointId: string,
  runOverride?: unknown,
): ResolvedPointPolicy {
  const parsed = parseConcurrencyConfig(config);
  const point = pointOf(pointId);
  const globals = mergeGlobals(parsed);

  if (runOverride !== undefined) {
    requirePlainRecord(runOverride, `点位 ${pointId} 的运行覆写`);
    assertSchema(
      pointOverrideSchema,
      runOverride,
      `点位 ${pointId} 的运行覆写不符合 Schema 约束（未知字段、类型错误或数值越界）`,
    );
  }

  const draft = basePolicy(globals, point);

  const pointOverride = parsed.pointOverrides[point.id];
  if (pointOverride !== undefined) {
    applyOverride(draft, point, globals, pointOverride, `pointOverrides[${point.id}]`);
  }
  if (runOverride !== undefined) {
    applyOverride(draft, point, globals, runOverride as PointOverride, `runOverride[${point.id}]`);
  }
  assertPolicyInvariants(point, draft);

  if (draft.effectiveConcurrency > globals.maxTotalConcurrency) {
    fail(
      `点位 ${point.id} 的有效并发 ${draft.effectiveConcurrency} 超过整机并发上限 `
      + `${globals.maxTotalConcurrency}。`,
    );
  }

  const policy = {
    enabled: draft.enabled,
    pointId: point.id,
    mode: parsed.mode,
    strategy: draft.strategy,
    effectiveConcurrency: draft.effectiveConcurrency,
    candidates: draft.candidates,
    selectTopK: draft.selectTopK,
    pairwiseSwap: draft.pairwiseSwap,
    criticCount: draft.criticCount,
    allowSynthesis: draft.allowSynthesis,
  };
  // 必须冻结：摘要只对「生成那一刻的策略」成立。若调用方能在事后改写 candidates /
  // selectTopK 再继续使用，就会出现「策略与 decisionDigest 对不上」的静默漂移，
  // 而下游凭摘要判定一致性时无法察觉。`readonly` 只是编译期约束，运行期要真正做到。
  return Object.freeze({ ...policy, decisionDigest: digestOf(policy) });
}
