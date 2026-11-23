import { createHash } from 'node:crypto';

import { canonicalJson } from '@aap/core';

/**
 * 通用高并发 Best-of-N 与 Pairwise 交换位置锦标赛引擎（M7 Wave 2C）。
 *
 * 本模块是**纯编排部件**：不连接数据库、不读写文件、不发起网络请求、不读取环境变量。
 * 它把「生成候选 + 确定性门禁 + 两两裁判」组织成一次可复现的多选锦标赛，供封面多选、
 * 文案多选、方案多选等任意「从 N 个候选里挑 K 个」的场景复用。多选既可以是同一模型
 * 多跑几次，也可以是同一批素材按不同视角各写一版——视角由 `perspectives` 注入，引擎
 * 不关心候选从哪来。
 *
 * 四条不可妥协的语义：
 *
 * 1. **总并发严格受限**：`generate` / `deterministicFilter` / `judgePair` 共享同一个
 *    先进先出信号量，任一时刻三者同时在飞的调用数不超过 `maxConcurrency`（1..90）。
 *    `stats.peakConcurrency` 记录的是信号量实测峰值，不是配置值——它如实反映这一局
 *    到底并行到过多少，调用方可以据此判断并发上限是否真的生效。
 * 2. **局部失败不拖垮整局**：单个生成器抛错、返回畸形对象、`id` 重复、载荷无法确定性
 *    序列化，或确定性门禁抛错/返回畸形结论，都只淘汰该候选并记入 `rejected`；只要存活
 *    数仍 ≥ `selectTopK` 就继续。存活数不足时抛 `TournamentError('insufficient_candidates')`，
 *    绝不拿更少的候选凑数当成功。配置非法一律 fail-closed 抛 `invalid_config`，不静默
 *    补默认值。
 * 3. **交换位置消除位置偏置**：`pairwiseSwap` 默认开启，每场对决并发跑正向
 *    `judgePair(left, right)` 与反向 `judgePair(right, left)`。**只有两个方向指向同一
 *    候选时才计胜**；任何一个方向判平、调用失败，或两个方向各指向不同候选，本场都记
 *    `tie` 并标 `positionBiasConflict = true`——该标记的含义是「这场结论未经双向确认」。
 *    典型正例：永远判 A 的坏裁判（两次都选第一个参数）全部记 tie + 偏置，绝不产生胜者；
 *    诚实裁判正向判 A、反向判 B（两次都指向同一候选）则正常计胜且不标偏置。
 * 4. **排序与摘要严格确定性**：名次比较的顺序是「是否进过胜者池（`eligible` 在前）
 *    → 阶段（`final` → `group` → `cut` → `none`）→ 小组赛内的组内名次 → wins 降序 →
 *    ties 降序 → `deterministicScore ?? 0` 降序 → `slotIndex` 升序」，是全序，不受并发
 *    完成顺序影响。`rankings` 公开 `eligible` / `stage` / `groupRank` / `wins` / `ties` /
 *    `losses` / `matches`，据这些字段即可完整重建 `rank`。比赛按计划顺序收集结果，
 *    `traceDigest` 只纳入与结果相关的字段（刻意排除 `peakConcurrency`、`durationMs` 与
 *    `maxConcurrency`），因此同一份候选与规则在任何并发度、任何完成顺序下都得到同一个
 *    摘要。摘要同时纳入每个存活候选载荷的 SHA-256，改一个字节就会换一个摘要。
 *
 * 规模控制：存活数 ≤ 8 时做全循环 Pairwise 锦标赛（8 人 28 场）；> 8 时先收缩到 8 强再
 * 决赛——只有**全员**带确定性分时才按分截 Top 8（稀疏分退回分组循环，避免缺分者被
 * 按 0 计而截掉真正的强候选），全员无分则按排名切成 4 组做小组循环、每组前 2 进决赛，
 * 避免 O(N²) 的对决爆炸（32 个候选全循环要 496 场）。收缩赛的决赛是真正的全循环（8 名
 * 决赛选手各打 7 场）。名次分池：决赛选手只比决赛战绩（场次严格相等），小组赛淘汰者
 * 只比「组内名次」而不是绝对场次，因此「在 4 人小组里多打一场」既不会把第 3 名抬到
 * 别组第 2 名之上，也不会让任何淘汰者靠场次压过打进决赛的候选。
 *
 * 依赖红线：只允许 `node:crypto` 与 `@aap/core` 的 `canonicalJson`，不引入任何第三方
 * 运行时依赖。候选载荷与元数据必须能被 `canonicalJson` 确定性序列化，否则在生成阶段
 * 就被判为失败（而不是等到最后算摘要时才整局崩掉）。
 */

/** 一次锦标赛最多生成的候选槽位数。 */
export const MAX_TOURNAMENT_CANDIDATES = 32;
/** 一次锦标赛最多选出的胜者数。 */
export const MAX_TOURNAMENT_WINNERS = 4;
/** generate / deterministicFilter / judgePair 共享的总并发上限。 */
export const MAX_TOURNAMENT_CONCURRENCY = 90;
/** 未显式指定 maxConcurrency 时的默认总并发。 */
export const DEFAULT_TOURNAMENT_CONCURRENCY = 8;
/** 未提供 perspectives 时每个候选槽使用的视角名。 */
export const DEFAULT_PERSPECTIVE = '通用';
/** 超过该人数就先收缩再做决赛，避免全循环 O(N²) 爆炸。 */
export const FULL_BRACKET_SIZE = 8;
/** 收缩赛的分组数。 */
export const GROUP_COUNT = 4;
/** 每个小组晋级决赛的人数。 */
export const GROUP_ADVANCE = 2;

const DIGEST_VERSION = 1;

export type TournamentErrorCode = 'invalid_config' | 'insufficient_candidates' | 'aborted';

/** 锦标赛的唯一错误类型。`code` 是稳定判据，调用方不得依赖中文文案匹配。 */
export class TournamentError extends Error {
  readonly code: TournamentErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: TournamentErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'TournamentError';
    this.code = code;
    this.details = details;
  }
}

/** 一个候选。`slotIndex` 从 0 起，`perspective` 由 `perspectives` 循环注入。 */
export interface TournamentCandidate<T> {
  readonly id: string;
  readonly slotIndex: number;
  readonly perspective: string;
  readonly payload: T;
  readonly deterministicScore?: number;
  readonly diversityKey?: string;
  readonly metadata?: Record<string, unknown>;
}

/** 确定性门禁的结论。`passed=false` 时 `reasons` 至少应说明淘汰原因。 */
export interface DeterministicFilterResult {
  readonly passed: boolean;
  readonly score?: number;
  readonly reasons: readonly string[];
}

/** 两两裁判对单次对决的结论。`A`/`B` 指本次调用的第一个/第二个参数。 */
export interface PairwiseJudgeVerdict {
  readonly winner: 'A' | 'B' | 'tie';
  readonly rationale: string;
  readonly evidence?: readonly string[];
}

/** 一场对决的完整记录，包含正反两个方向与位置偏置判定。 */
export interface PairwiseMatchRecord {
  readonly leftId: string;
  readonly rightId: string;
  readonly forwardWinner: 'A' | 'B' | 'tie';
  readonly reverseWinner?: 'A' | 'B' | 'tie';
  readonly resolvedWinner: 'left' | 'right' | 'tie';
  readonly positionBiasConflict: boolean;
  readonly rationales: readonly string[];
}

/** 生成器拿到的槽位上下文。 */
export interface TournamentSlot {
  readonly slotIndex: number;
  readonly perspective: string;
}

/** 生成器的返回值：载荷必填，其余由生成器决定。 */
export interface TournamentGeneration<T> {
  readonly payload: T;
  readonly id?: string;
  readonly deterministicScore?: number;
  readonly diversityKey?: string;
  readonly metadata?: Record<string, unknown>;
}

export type TournamentGenerator<T> = (
  slot: TournamentSlot,
  signal: AbortSignal,
) => TournamentGeneration<T> | Promise<TournamentGeneration<T>>;

export type TournamentFilter<T> = (
  candidate: TournamentCandidate<T>,
  signal: AbortSignal,
) => DeterministicFilterResult | Promise<DeterministicFilterResult>;

export type TournamentJudge<T> = (
  left: TournamentCandidate<T>,
  right: TournamentCandidate<T>,
  signal: AbortSignal,
) => PairwiseJudgeVerdict | Promise<PairwiseJudgeVerdict>;

export interface TournamentRunOptions<T> {
  /** 候选槽位数，1..32 的整数。 */
  readonly candidates: number;
  /** 最终选出的胜者数，1..4 的整数且不超过 candidates。 */
  readonly selectTopK: number;
  /** generate / deterministicFilter / judgePair 的总并发上限，1..90 的整数；默认 8。 */
  readonly maxConcurrency?: number;
  /** 每个候选槽的视角，按槽位循环注入；空数组视为非法配置。 */
  readonly perspectives?: readonly string[];
  /** 是否并发跑正反两个方向以消除位置偏置；默认 true。 */
  readonly pairwiseSwap?: boolean;
  /** 多样化选择：优先取不重复 key 的最高排位；不足时按排名补齐。 */
  readonly diversityKey?: (candidate: TournamentCandidate<T>) => string;
  readonly generate: TournamentGenerator<T>;
  readonly deterministicFilter?: TournamentFilter<T>;
  readonly judgePair?: TournamentJudge<T>;
  readonly signal?: AbortSignal;
}

/** 校验并补默认值后的配置。函数字段保持非可选，调用方无需再判空。 */
export interface NormalizedTournamentOptions<T> {
  readonly candidates: number;
  readonly selectTopK: number;
  readonly maxConcurrency: number;
  readonly perspectives: readonly string[];
  readonly pairwiseSwap: boolean;
  readonly diversityKey?: (candidate: TournamentCandidate<T>) => string;
  readonly generate: TournamentGenerator<T>;
  readonly deterministicFilter?: TournamentFilter<T>;
  readonly judgePair?: TournamentJudge<T>;
  readonly signal?: AbortSignal;
}

/**
 * 候选走到哪一步。四档互不重叠，且每一档都能从公开字段自证：
 * - `final`：进了决赛（或全员全循环时直接参赛），`wins/ties/losses` 是其决赛战绩；
 * - `group`：打了小组循环但未晋级，`groupRank` 必为 2 起的名次；
 * - `cut`：按确定性分截 8 强时被截在门外，**一场未打**（`matches === 0`）；
 * - `none`：整局没跑任何对决（存活数恰等于 `selectTopK`，或未提供 `judgePair`）。
 */
export type TournamentStage = 'final' | 'group' | 'cut' | 'none';

/** 某个存活候选的最终排名。 */
export interface TournamentRanking {
  readonly id: string;
  readonly slotIndex: number;
  readonly perspective: string;
  readonly rank: number;
  /**
   * 名次所在的阶段（见 `TournamentStage`）。排序先比阶段，`final` 一律在最前，
   * 因此「在小组赛赢过一场」不会压过打进决赛却一场未胜的候选。
   */
  readonly stage: TournamentStage;
  /**
   * 小组赛内的名次（1 起）；仅 `stage === 'group'` 时有值，其余恒为 `null`。跨组比较
   * 先看它而不是绝对胜场数——4 人组的第 3 名打了 3 场、3 人组的第 3 名只打 2 场，
   * 比场次会凭空抬高前者。
   */
  readonly groupRank: number | null;
  /**
   * 决定名次的那本账：`final` 只计决赛战绩（场次严格相等），`group` 只计小组战绩，
   * `cut` 与 `none` 恒为零。同一阶段内按 wins 降序 → ties 降序 → 分降序 → slotIndex
   * 升序即可完整重建 `rank`。
   */
  readonly wins: number;
  readonly ties: number;
  readonly losses: number;
  /** 打过的全部场次（含小组赛与决赛），如实反映样本量，不参与名次。 */
  readonly matches: number;
  /**
   * 是否进入过胜者池（`winners` 只会从这些候选里挑）。排序时它排在一切战绩之前，
   * 因此即便只看 wins/ties 也不会让小组赛淘汰者压过打进决赛的候选——这是名次口径里
   * 最不容易被下游误用的那一条。
   */
  readonly eligible: boolean;
  readonly deterministicScore: number | null;
  readonly positionBiasConflicts: number;
}

/** 被淘汰的候选及其原因（生成失败或确定性门禁淘汰）。 */
export interface TournamentRejection {
  readonly slotIndex: number;
  readonly id: string | null;
  readonly perspective: string;
  readonly stage: 'generate' | 'filter';
  readonly reasons: readonly string[];
}

export interface TournamentStats {
  readonly requested: number;
  readonly generated: number;
  readonly passedFilter: number;
  readonly failedGenerate: number;
  readonly failedFilter: number;
  readonly totalMatches: number;
  readonly peakConcurrency: number;
  readonly durationMs: number;
}

export interface TournamentResult<T> {
  /** 长度精确等于 `selectTopK`，顺序即推荐顺序。 */
  readonly winners: readonly TournamentCandidate<T>[];
  readonly rankings: readonly TournamentRanking[];
  readonly matches: readonly PairwiseMatchRecord[];
  readonly rejected: readonly TournamentRejection[];
  readonly stats: TournamentStats;
  /** 结果摘要：canonicalJson + sha256，同输入同摘要。 */
  readonly traceDigest: string;
}

type SideWinner = 'A' | 'B' | 'tie';
type ResolvedWinner = 'left' | 'right' | 'tie';

/** 单方向裁判调用的规范化结果。`failed` 表示这次调用没能给出可信结论。 */
interface JudgeAttempt {
  readonly winner: SideWinner;
  readonly rationale: string;
  readonly failed: boolean;
}

interface TournamentGate {
  run<R>(job: () => Promise<R>): Promise<R>;
  peak(): number;
}

/**
 * 先进先出信号量。三个阶段的每一次外部调用都从这里取名额，`peak` 是实测并发峰值
 * （不是配置值），因此调用方可以据此判断并发上限是否真的生效。
 *
 * 释放时若有人排队，名额直接交接给队首（`active` 不变），否则才递减。这样既保证
 * 严格 FIFO，也不会在交接瞬间出现「已释放但队首还没开始」的假空位。
 */
function createGate(limit: number): TournamentGate {
  let active = 0;
  let peak = 0;
  const waiters: Array<() => void> = [];
  return {
    async run<R>(job: () => Promise<R>): Promise<R> {
      if (active < limit) active += 1;
      else await new Promise<void>(resolve => { waiters.push(resolve); });
      if (active > peak) peak = active;
      try {
        return await job();
      } finally {
        const next = waiters.shift();
        if (next) next();
        else active -= 1;
      }
    },
    peak: () => peak,
  };
}

function invalidConfig(message: string, details: Readonly<Record<string, unknown>> = {}): never {
  throw new TournamentError('invalid_config', message, details);
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return `"${value}"`;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value);
  if (value === undefined) return 'undefined';
  if (typeof value === 'function') return '函数';
  if (Array.isArray(value)) return '数组';
  if (typeof value === 'object') return '对象';
  return typeof value;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message.trim();
    return message === '' ? error.name : `${error.name}：${message}`;
  }
  return `非 Error 抛出值（${describeValue(error)}）`;
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortSignal(value: unknown): value is AbortSignal {
  if (!isPlainObject(value)) return false;
  return typeof (value as { aborted?: unknown }).aborted === 'boolean'
    && typeof (value as { addEventListener?: unknown }).addEventListener === 'function';
}

function checkAbort(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new TournamentError('aborted', '锦标赛已被中止。');
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * 校验配置并补齐默认值。任何偏差都抛 `invalid_config`，不做「先跑起来再说」的宽容。
 */
export function validateTournamentOptions<T>(
  options: TournamentRunOptions<T>,
): NormalizedTournamentOptions<T> {
  if (!isPlainObject(options)) {
    invalidConfig(`锦标赛配置必须是对象，实际为${describeValue(options)}。`);
  }
  const raw = options as unknown as TournamentRunOptions<T>;

  if (!isIntegerInRange(raw.candidates, 1, MAX_TOURNAMENT_CANDIDATES)) {
    invalidConfig(
      `candidates 必须是 1..${MAX_TOURNAMENT_CANDIDATES} 的整数，实际为${describeValue(raw.candidates)}。`,
    );
  }
  if (!isIntegerInRange(raw.selectTopK, 1, MAX_TOURNAMENT_WINNERS)) {
    invalidConfig(
      `selectTopK 必须是 1..${MAX_TOURNAMENT_WINNERS} 的整数，实际为${describeValue(raw.selectTopK)}。`,
    );
  }
  if (raw.selectTopK > raw.candidates) {
    invalidConfig(`selectTopK（${raw.selectTopK}）不得超过 candidates（${raw.candidates}）。`);
  }

  let maxConcurrency = DEFAULT_TOURNAMENT_CONCURRENCY;
  if (raw.maxConcurrency !== undefined) {
    if (!isIntegerInRange(raw.maxConcurrency, 1, MAX_TOURNAMENT_CONCURRENCY)) {
      invalidConfig(
        `maxConcurrency 必须是 1..${MAX_TOURNAMENT_CONCURRENCY} 的整数，`
        + `实际为${describeValue(raw.maxConcurrency)}。`,
      );
    }
    maxConcurrency = raw.maxConcurrency;
  }

  let perspectives: readonly string[] = [DEFAULT_PERSPECTIVE];
  if (raw.perspectives !== undefined) {
    if (!Array.isArray(raw.perspectives) || raw.perspectives.length === 0) {
      invalidConfig('perspectives 必须是非空字符串数组；空数组无法为任何候选槽注入视角。');
    }
    for (const [index, perspective] of raw.perspectives.entries()) {
      if (!isNonEmptyText(perspective)) {
        invalidConfig(
          `perspectives 第 ${index + 1} 项必须是非空字符串，实际为${describeValue(perspective)}。`,
        );
      }
    }
    perspectives = [...raw.perspectives];
  }

  if (raw.pairwiseSwap !== undefined && typeof raw.pairwiseSwap !== 'boolean') {
    invalidConfig(`pairwiseSwap 必须是布尔值，实际为${describeValue(raw.pairwiseSwap)}。`);
  }
  if (typeof raw.generate !== 'function') {
    invalidConfig(`generate 必须是函数，实际为${describeValue(raw.generate)}。`);
  }
  if (raw.deterministicFilter !== undefined && typeof raw.deterministicFilter !== 'function') {
    invalidConfig(`deterministicFilter 必须是函数，实际为${describeValue(raw.deterministicFilter)}。`);
  }
  if (raw.judgePair !== undefined && typeof raw.judgePair !== 'function') {
    invalidConfig(`judgePair 必须是函数，实际为${describeValue(raw.judgePair)}。`);
  }
  if (raw.diversityKey !== undefined && typeof raw.diversityKey !== 'function') {
    invalidConfig(`diversityKey 必须是函数，实际为${describeValue(raw.diversityKey)}。`);
  }
  if (raw.signal !== undefined && !isAbortSignal(raw.signal)) {
    invalidConfig(`signal 必须是 AbortSignal，实际为${describeValue(raw.signal)}。`);
  }

  return {
    candidates: raw.candidates,
    selectTopK: raw.selectTopK,
    maxConcurrency,
    perspectives,
    pairwiseSwap: raw.pairwiseSwap ?? true,
    diversityKey: raw.diversityKey,
    generate: raw.generate,
    deterministicFilter: raw.deterministicFilter,
    judgePair: raw.judgePair,
    signal: raw.signal,
  };
}

/** 永不中止的信号，供未传 `signal` 的调用使用，避免在每个回调里判空。 */
const NEVER_ABORTED: AbortSignal = new AbortController().signal;

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 载荷的确定性摘要。不可序列化的载荷在生成阶段就淘汰，不拖到最后一刻整局崩掉。 */
function payloadDigestOf(payload: unknown): string {
  return sha256Text(canonicalJson(payload));
}

function effectiveSignal(signal: AbortSignal | undefined): AbortSignal {
  return signal ?? NEVER_ABORTED;
}

/** 单个槽位的生成结果。失败与中止都显式建模，不用异常穿透并发收集。 */
interface SlotOutcome<T> {
  readonly slotIndex: number;
  readonly perspective: string;
  readonly candidate: TournamentCandidate<T> | null;
  readonly payloadDigest: string | null;
  readonly metadataDigest: string | null;
  readonly rejection: TournamentRejection | null;
  readonly aborted: boolean;
}

function failedSlot<T>(slotIndex: number, perspective: string, reasons: readonly string[]): SlotOutcome<T> {
  return {
    slotIndex,
    perspective,
    candidate: null,
    payloadDigest: null,
    metadataDigest: null,
    rejection: { slotIndex, id: null, perspective, stage: 'generate', reasons },
    aborted: false,
  };
}

function abortedSlot<T>(slotIndex: number, perspective: string): SlotOutcome<T> {
  return {
    slotIndex,
    perspective,
    candidate: null,
    payloadDigest: null,
    metadataDigest: null,
    rejection: null,
    aborted: true,
  };
}

/**
 * 校验生成器返回值并构造候选。任何一处不合规都返回淘汰原因而不是抛错——生成器是
 * 外部代码，它的个别失败不该终止整局。
 */
function buildCandidate<T>(
  slot: TournamentSlot,
  generation: unknown,
): { candidate: TournamentCandidate<T>; digest: string; metadataDigest: string | null }
  | { reasons: readonly string[] } {
  if (!isPlainObject(generation)) {
    return { reasons: [`生成器必须返回对象，实际为${describeValue(generation)}。`] };
  }
  if (generation.payload === undefined) {
    return { reasons: ['生成器返回值缺少 payload。'] };
  }
  const reasons: string[] = [];
  let id = `candidate-${slot.slotIndex}`;
  if (generation.id !== undefined) {
    if (!isNonEmptyText(generation.id)) {
      reasons.push(`id 必须是非空字符串，实际为${describeValue(generation.id)}。`);
    } else {
      id = generation.id;
    }
  }
  let deterministicScore: number | undefined;
  if (generation.deterministicScore !== undefined) {
    if (typeof generation.deterministicScore !== 'number' || !Number.isFinite(generation.deterministicScore)) {
      reasons.push(
        `deterministicScore 必须是有限数字，实际为${describeValue(generation.deterministicScore)}。`,
      );
    } else {
      deterministicScore = generation.deterministicScore;
    }
  }
  let diversityKey: string | undefined;
  if (generation.diversityKey !== undefined) {
    if (typeof generation.diversityKey !== 'string') {
      reasons.push(`diversityKey 必须是字符串，实际为${describeValue(generation.diversityKey)}。`);
    } else {
      diversityKey = generation.diversityKey;
    }
  }
  let metadata: Record<string, unknown> | undefined;
  if (generation.metadata !== undefined) {
    if (!isPlainObject(generation.metadata)) {
      reasons.push(`metadata 必须是对象，实际为${describeValue(generation.metadata)}。`);
    } else {
      metadata = { ...generation.metadata };
    }
  }
  if (reasons.length > 0) return { reasons };

  let digest: string;
  let metadataDigest: string | null = null;
  try {
    digest = payloadDigestOf(generation.payload);
    if (metadata !== undefined) metadataDigest = payloadDigestOf(metadata);
  } catch (error) {
    return { reasons: [`payload 或 metadata 无法确定性序列化：${describeError(error)}`] };
  }
  const candidate: TournamentCandidate<T> = {
    id,
    slotIndex: slot.slotIndex,
    perspective: slot.perspective,
    payload: generation.payload as T,
    ...(deterministicScore === undefined ? {} : { deterministicScore }),
    ...(diversityKey === undefined ? {} : { diversityKey }),
    ...(metadata === undefined ? {} : { metadata }),
  };
  return { candidate, digest, metadataDigest };
}

/** 单槽生成：异常、畸形返回值与中止都在槽内收敛成结果对象。 */
async function generateSlot<T>(
  slot: TournamentSlot,
  options: NormalizedTournamentOptions<T>,
  gate: TournamentGate,
): Promise<SlotOutcome<T>> {
  const signal = effectiveSignal(options.signal);
  // 中止后不再发起新调用：排队中的槽位在拿到名额前就被判定为中止，绝不在用户已经
  // 喊停之后再打一次真实请求出去。
  if (signal.aborted) return abortedSlot<T>(slot.slotIndex, slot.perspective);
  try {
    const generation = await gate.run(async () => {
      if (signal.aborted) throw new TournamentError('aborted', '生成阶段已被中止。');
      return options.generate(slot, signal);
    });
    if (signal.aborted) return abortedSlot<T>(slot.slotIndex, slot.perspective);
    const built = buildCandidate<T>(slot, generation);
    if ('reasons' in built) return failedSlot<T>(slot.slotIndex, slot.perspective, built.reasons);
    return {
      slotIndex: slot.slotIndex,
      perspective: slot.perspective,
      candidate: built.candidate,
      payloadDigest: built.digest,
      metadataDigest: built.metadataDigest,
      rejection: null,
      aborted: false,
    };
  } catch (error) {
    // 只有外层 signal 真的中止才算中止。生成器内部抛出的 TournamentError('aborted')
    // （例如它自己跑了一个被中止的子锦标赛）属于该候选的局部失败，不能让整局停下。
    if (signal.aborted) return abortedSlot<T>(slot.slotIndex, slot.perspective);
    return failedSlot<T>(slot.slotIndex, slot.perspective, [`生成失败：${describeError(error)}`]);
  }
}

/** 确定性门禁规范化后的结论。结构错误与抛错一律按淘汰处理（fail-closed）。 */
interface FilterOutcome {
  readonly passed: boolean;
  readonly score: number | undefined;
  readonly reasons: readonly string[];
  readonly aborted: boolean;
}

/**
 * 调用一次确定性门禁。门禁本身抛错、返回畸形结构或判定不通过都按淘汰处理。
 *
 * 两类 `reasons` 严格区分：
 * - **结构错误**（`passed` 非布尔、`score` 非有限数、`reasons` 非字符串数组）一律 fail-closed；
 * - **诊断信息**（`passed === true` 时附带的尺寸/打分依据）只原样回传给调用方，
 *   绝不影响通过判定——真实门禁把「分辨率 2048×2048，已达标」写进 `reasons` 是常见写法，
 *   若据此淘汰，整批合格候选会被静默清空。
 */
async function runFilter<T>(
  candidate: TournamentCandidate<T>,
  options: NormalizedTournamentOptions<T>,
  gate: TournamentGate,
): Promise<FilterOutcome> {
  const filter = options.deterministicFilter;
  if (!filter) {
    return { passed: true, score: candidate.deterministicScore, reasons: [], aborted: false };
  }
  const signal = effectiveSignal(options.signal);
  if (signal.aborted) return { passed: false, score: undefined, reasons: [], aborted: true };
  try {
    const result: unknown = await gate.run(async () => {
      if (signal.aborted) throw new TournamentError('aborted', '确定性门禁阶段已被中止。');
      return filter(candidate, signal);
    });
    if (signal.aborted) return { passed: false, score: undefined, reasons: [], aborted: true };
    if (!isPlainObject(result)) {
      return {
        passed: false,
        score: undefined,
        reasons: [`确定性门禁必须返回对象，实际为${describeValue(result)}。`],
        aborted: false,
      };
    }
    const structureErrors: string[] = [];
    if (result.passed !== true && result.passed !== false) {
      structureErrors.push(`确定性门禁的 passed 必须是布尔值，实际为${describeValue(result.passed)}。`);
    }
    let score: number | undefined;
    if (result.score !== undefined) {
      if (typeof result.score !== 'number' || !Number.isFinite(result.score)) {
        structureErrors.push(`确定性门禁的 score 必须是有限数字，实际为${describeValue(result.score)}。`);
      } else {
        score = result.score;
      }
    }
    const notes: string[] = [];
    if (result.reasons !== undefined) {
      if (!Array.isArray(result.reasons) || result.reasons.some(reason => typeof reason !== 'string')) {
        structureErrors.push('确定性门禁的 reasons 必须是字符串数组。');
      } else {
        notes.push(...result.reasons);
      }
    }
    if (structureErrors.length > 0) {
      return { passed: false, score, reasons: structureErrors, aborted: false };
    }
    if (result.passed !== true) {
      return {
        passed: false,
        score,
        reasons: notes.length > 0 ? notes : ['确定性门禁未通过，但未给出说明。'],
        aborted: false,
      };
    }
    // 通过时 notes 只是诊断信息：它既不参与通过判定，也不影响名次或摘要，因此
    // 公开结果里不会带出——这里只用于在内部记录它是「来自门禁的说明」而非结构错误。
    return { passed: true, score: score ?? candidate.deterministicScore, reasons: notes, aborted: false };
  } catch (error) {
    // 只有外层 signal 真的中止才算中止；用户回调自己抛的 TournamentError('aborted')
    // 属于该候选的局部失败，不能把整局拖进中止。
    if (signal.aborted) {
      return { passed: false, score: undefined, reasons: [], aborted: true };
    }
    return {
      passed: false,
      score: undefined,
      reasons: [`确定性门禁异常：${describeError(error)}`],
      aborted: false,
    };
  }
}

/** 存活候选及其裁决所需的事实。`score` 已按「门禁分优先、生成分兜底」归并。 */
interface Survivor<T> {
  readonly candidate: TournamentCandidate<T>;
  readonly payloadDigest: string;
  readonly metadataDigest: string | null;
  readonly score: number | null;
}

/** 单个候选的对决统计。 */
interface Tally {
  wins: number;
  ties: number;
  losses: number;
  biasConflicts: number;
}

/** 排名比较器：wins 降序 → ties 降序 → 确定性分降序 → slotIndex 升序。全序，无并列。 */
function compareRanked(
  left: { readonly tally: Tally; readonly score: number | null; readonly slotIndex: number },
  right: { readonly tally: Tally; readonly score: number | null; readonly slotIndex: number },
): number {
  if (left.tally.wins !== right.tally.wins) return right.tally.wins - left.tally.wins;
  if (left.tally.ties !== right.tally.ties) return right.tally.ties - left.tally.ties;
  const leftScore = left.score ?? 0;
  const rightScore = right.score ?? 0;
  if (leftScore !== rightScore) return rightScore - leftScore;
  return left.slotIndex - right.slotIndex;
}

function emptyTally(): Tally {
  return { wins: 0, ties: 0, losses: 0, biasConflicts: 0 };
}

/** 裁判调用规范化：异常、畸形返回值与中止都变成「无有效证据」而不是让整局崩掉。 */
async function runJudgeSide<T>(
  judge: TournamentJudge<T>,
  first: TournamentCandidate<T>,
  second: TournamentCandidate<T>,
  signal: AbortSignal,
  gate: TournamentGate,
): Promise<JudgeAttempt> {
  // 与生成一致：中止后不再发起新调用。否则已排队的名额仍会真的打到裁判（真实场景
  // 就是中止之后继续烧模型调用），而且中止后拿到的结论也不能采纳。
  if (signal.aborted) {
    return { winner: 'tie', rationale: '中止后不再发起裁判调用。', failed: true };
  }
  try {
    const verdict: unknown = await gate.run(async () => {
      if (signal.aborted) throw new TournamentError('aborted', '裁判阶段已被中止。');
      return judge(first, second, signal);
    });
    if (signal.aborted) return { winner: 'tie', rationale: '中止后不再采纳裁判结论。', failed: true };
    if (!isPlainObject(verdict)) {
      return { winner: 'tie', rationale: `裁判必须返回对象，实际为${describeValue(verdict)}。`, failed: true };
    }
    if (verdict.winner !== 'A' && verdict.winner !== 'B' && verdict.winner !== 'tie') {
      return { winner: 'tie', rationale: `裁判的 winner 必须是 A/B/tie，实际为${describeValue(verdict.winner)}。`, failed: true };
    }
    if (typeof verdict.rationale !== 'string' || verdict.rationale.trim() === '') {
      return { winner: 'tie', rationale: '裁判未给出 rationale。', failed: true };
    }
    return { winner: verdict.winner, rationale: verdict.rationale, failed: false };
  } catch (error) {
    // 只有外层 signal 真的中止才算中止；裁判回调内部中止不该被当成全局中止。
    if (signal.aborted) {
      return { winner: 'tie', rationale: '裁判调用被中止。', failed: true };
    }
    return { winner: 'tie', rationale: `裁判调用失败：${describeError(error)}`, failed: true };
  }
}

/** 把「正向结论」翻译成候选维度：A = 第一个参数（left），B = 第二个参数（right）。 */
function forwardSide(attempt: JudgeAttempt): ResolvedWinner {
  if (attempt.failed || attempt.winner === 'tie') return 'tie';
  return attempt.winner === 'A' ? 'left' : 'right';
}

/** 把「反向结论」翻译成候选维度：反向调用里 A 是 right、B 是 left。 */
function reverseSide(attempt: JudgeAttempt): ResolvedWinner {
  if (attempt.failed || attempt.winner === 'tie') return 'tie';
  return attempt.winner === 'A' ? 'right' : 'left';
}

/**
 * 位置偏置判定。规格只有一条：**双向指向同一候选才算胜，否则记 tie 并标偏置**。
 * 因此在交换位置模式下，任何没能被两个方向一致确认的场次（双向都判平、一方判平、
 * 一方调用失败、两个方向各指向不同候选）都记 `positionBiasConflict = true`——它是
 * 「这场结论未经双向确认」的统一标记，不区分是裁判摇摆还是双方确实旗鼓相当。
 *
 * 关键正例（必须不误报）：诚实裁判在正向判 A、反向判 B 时，两次都指向 left，
 * `forwardSide === reverseSide`，本场计 left 胜且不标偏置。
 */
function positionBiasOf(resolvedWinner: ResolvedWinner): boolean {
  return resolvedWinner === 'tie';
}

/**
 * 跑一场对决。`pairwiseSwap` 开启时正反两个方向**并发**执行，只有双向指向同一候选
 * 才计胜；任何无法被双向确认的场次都记 tie，并统一标记 `positionBiasConflict`
 * （含义是「这场结论未经双向确认」，见 `positionBiasOf`）。关闭交换位置时只跑正向，
 * 不做该判定，`positionBiasConflict` 恒为 false。
 */
async function runMatch<T>(
  left: TournamentCandidate<T>,
  right: TournamentCandidate<T>,
  options: NormalizedTournamentOptions<T>,
  gate: TournamentGate,
): Promise<PairwiseMatchRecord> {
  if (!options.judgePair) {
    throw new TournamentError('invalid_config', '缺少 judgePair 却计划了对决。');
  }
  const signal = effectiveSignal(options.signal);
  const judge = options.judgePair;
  const forwardAttempt = runJudgeSide(judge, left, right, signal, gate);
  const reverseAttempt = options.pairwiseSwap
    ? runJudgeSide(judge, right, left, signal, gate)
    : null;
  const [forward, reverse] = await Promise.all([forwardAttempt, reverseAttempt]);

  const forwardOutcome = forwardSide(forward);
  const rationales = [forward.rationale];
  if (reverse) rationales.push(reverse.rationale);

  let resolvedWinner: ResolvedWinner;
  if (reverse) {
    const reverseOutcome = reverseSide(reverse);
    // 只有双向一致指向同一候选才计胜；否则本场没有胜者。
    resolvedWinner = forwardOutcome !== 'tie' && forwardOutcome === reverseOutcome
      ? forwardOutcome
      : 'tie';
  } else {
    resolvedWinner = forwardOutcome;
  }

  return {
    leftId: left.id,
    rightId: right.id,
    forwardWinner: forward.winner,
    ...(reverse ? { reverseWinner: reverse.winner } : {}),
    resolvedWinner,
    positionBiasConflict: reverse ? positionBiasOf(resolvedWinner) : false,
    rationales,
  };
}

/**
 * 按给定顺序做全循环对决（i < j），并发提交、按计划顺序收集结果。
 */
async function roundRobin<T>(
  entrants: readonly TournamentCandidate<T>[],
  options: NormalizedTournamentOptions<T>,
  gate: TournamentGate,
): Promise<readonly PairwiseMatchRecord[]> {
  const pairs: Array<readonly [TournamentCandidate<T>, TournamentCandidate<T>]> = [];
  for (let i = 0; i < entrants.length; i += 1) {
    for (let j = i + 1; j < entrants.length; j += 1) pairs.push([entrants[i]!, entrants[j]!]);
  }
  return Promise.all(pairs.map(([left, right]) => runMatch(left, right, options, gate)));
}

/** 把排名切成 `GROUP_COUNT` 个尽量均衡的连续分组。 */
function splitGroups<T>(entrants: readonly T[], groups: number): readonly (readonly T[])[] {
  const buckets: T[][] = Array.from({ length: groups }, () => []);
  entrants.forEach((entrant, index) => {
    buckets[Math.min(groups - 1, Math.floor((index * groups) / entrants.length))]!.push(entrant);
  });
  return buckets.filter(bucket => bucket.length > 0);
}

/** 从一组对决里汇总每个人的胜负平与位置偏置次数。 */
function tallyMatches(
  matches: readonly PairwiseMatchRecord[],
  tallies: Map<string, Tally>,
): void {
  for (const match of matches) {
    const left = tallies.get(match.leftId);
    const right = tallies.get(match.rightId);
    if (!left || !right) {
      throw new TournamentError('invalid_config', `对决记录引用了未知候选：${match.leftId} / ${match.rightId}。`);
    }
    if (match.resolvedWinner === 'left') {
      left.wins += 1;
      right.losses += 1;
    } else if (match.resolvedWinner === 'right') {
      right.wins += 1;
      left.losses += 1;
    } else {
      left.ties += 1;
      right.ties += 1;
    }
    if (match.positionBiasConflict) {
      left.biasConflicts += 1;
      right.biasConflicts += 1;
    }
  }
}

/**
 * 多样性挑选：先按排名取互不重复 `diversityKey` 的最高排位，不足再按排名补齐，
 * 保证结果长度精确等于 `selectTopK`。键函数抛错或返回非字符串按配置错误处理——
 * 它决定了「什么算重复」，错算等于把推荐结果交给一个不可信的判据。
 */
function selectWinners<T>(
  ranked: readonly Survivor<T>[],
  selectTopK: number,
  diversityKey: ((candidate: TournamentCandidate<T>) => string) | undefined,
): readonly Survivor<T>[] {
  if (!diversityKey) return ranked.slice(0, selectTopK);
  const keys = new Map<string, string>();
  for (const survivor of ranked) {
    let key: unknown;
    try {
      key = diversityKey(survivor.candidate);
    } catch (error) {
      throw new TournamentError(
        'invalid_config',
        `diversityKey 计算候选 ${survivor.candidate.id} 的多样性键失败：${describeError(error)}`,
      );
    }
    if (typeof key !== 'string') {
      throw new TournamentError(
        'invalid_config',
        `diversityKey 必须返回字符串，候选 ${survivor.candidate.id} 返回了${describeValue(key)}。`,
      );
    }
    keys.set(survivor.candidate.id, key);
  }
  const chosen: Survivor<T>[] = [];
  const used = new Set<string>();
  for (const survivor of ranked) {
    if (chosen.length >= selectTopK) break;
    const key = keys.get(survivor.candidate.id)!;
    if (used.has(key)) continue;
    used.add(key);
    chosen.push(survivor);
  }
  for (const survivor of ranked) {
    if (chosen.length >= selectTopK) break;
    if (!chosen.includes(survivor)) chosen.push(survivor);
  }
  return chosen;
}

/**
 * 跑一局锦标赛。配置非法抛 `invalid_config`，存活候选不足抛 `insufficient_candidates`，
 * 中途被中止抛 `aborted`；三者的 `code` 稳定可判，调用方不要匹配中文文案。
 */
export async function runTournament<T>(
  options: TournamentRunOptions<T>,
): Promise<TournamentResult<T>> {
  const config = validateTournamentOptions(options);
  checkAbort(config.signal);

  const startedAt = process.hrtime.bigint();
  const gate = createGate(config.maxConcurrency);

  // —— 生成阶段：每个槽位独立成败，局部失败只淘汰该候选。
  const slots: TournamentSlot[] = Array.from({ length: config.candidates }, (_, slotIndex) => ({
    slotIndex,
    perspective: config.perspectives[slotIndex % config.perspectives.length]!,
  }));
  const slotOutcomes = await Promise.all(slots.map(slot => generateSlot(slot, config, gate)));
  if (slotOutcomes.some(outcome => outcome.aborted)) {
    throw new TournamentError('aborted', '生成阶段被中止。', { stage: 'generate' });
  }

  const rejected: TournamentRejection[] = slotOutcomes
    .filter(outcome => outcome.rejection !== null)
    .map(outcome => outcome.rejection!);

  // 同一 id 只保留首个槽位，其余按生成阶段淘汰：下游依赖 id 作为对决与排名的键。
  const seenIds = new Map<string, number>();
  const generated: Survivor<T>[] = [];
  for (const outcome of slotOutcomes) {
    if (!outcome.candidate) continue;
    const candidate = outcome.candidate;
    const firstSlot = seenIds.get(candidate.id);
    if (firstSlot !== undefined) {
      rejected.push({
        slotIndex: candidate.slotIndex,
        id: candidate.id,
        perspective: candidate.perspective,
        stage: 'generate',
        reasons: [`候选 id "${candidate.id}" 与槽位 ${firstSlot} 重复，只保留先到的一份。`],
      });
      continue;
    }
    seenIds.set(candidate.id, candidate.slotIndex);
    generated.push({
      candidate,
      payloadDigest: outcome.payloadDigest!,
      metadataDigest: outcome.metadataDigest,
      score: candidate.deterministicScore ?? null,
    });
  }
  checkAbort(config.signal);

  // —— 确定性门禁：与生成共用同一个并发上限。
  const filterOutcomes = await Promise.all(generated.map(survivor => runFilter(survivor.candidate, config, gate)));
  if (filterOutcomes.some(outcome => outcome.aborted)) {
    throw new TournamentError('aborted', '确定性门禁阶段被中止。', { stage: 'filter' });
  }
  let failedFilter = 0;
  const survivors: Survivor<T>[] = [];
  generated.forEach((survivor, index) => {
    const outcome = filterOutcomes[index]!;
    if (outcome.passed) {
      survivors.push({ ...survivor, score: outcome.score ?? null });
      return;
    }
    failedFilter += 1;
    rejected.push({
      slotIndex: survivor.candidate.slotIndex,
      id: survivor.candidate.id,
      perspective: survivor.candidate.perspective,
      stage: 'filter',
      reasons: outcome.reasons,
    });
  });
  survivors.sort((left, right) => left.candidate.slotIndex - right.candidate.slotIndex);
  checkAbort(config.signal);

  if (survivors.length < config.selectTopK) {
    throw new TournamentError(
      'insufficient_candidates',
      `存活候选 ${survivors.length} 个，不足 selectTopK=${config.selectTopK}。`,
      {
        requested: config.candidates,
        generated: generated.length,
        passedFilter: survivors.length,
        selectTopK: config.selectTopK,
      },
    );
  }

  const tallies = new Map<string, Tally>(survivors.map(survivor => [survivor.candidate.id, emptyTally()]));
  const matches: PairwiseMatchRecord[] = [];
  const scoreOrdered = [...survivors].sort((left, right) => compareRanked(
    { tally: emptyTally(), score: left.score, slotIndex: left.candidate.slotIndex },
    { tally: emptyTally(), score: right.score, slotIndex: right.candidate.slotIndex },
  ));

  /** 进入胜者池的候选：全循环赛是全部存活者，收缩赛是打进决赛的 8 强。 */
  let eligible: readonly Survivor<T>[] = survivors;
  /**
   * 名次口径。与展示用的 `tallies`（覆盖打过的每一场）分开：
   * - `final`（决赛选手）按决赛战绩比较，8 人各打 7 场，场次严格相等；
   * - `group`（小组赛淘汰者）按「小组内名次」比较，消除分组规模带来的场次差；
   * - 排序先比阶段，`final` 一律在 `group` 之前。
   */
  const stageOf = new Map<string, TournamentStage>(survivors.map(survivor => [survivor.candidate.id, 'none']));
  const groupRankOf = new Map<string, number>();
  const rankTallies = new Map<string, Tally>(
    survivors.map(survivor => [survivor.candidate.id, emptyTally()]),
  );
  const needMatches = survivors.length > config.selectTopK && config.judgePair !== undefined;

  if (needMatches) {
    if (survivors.length <= FULL_BRACKET_SIZE) {
      const records = await roundRobin(scoreOrdered.map(survivor => survivor.candidate), config, gate);
      tallyMatches(records, tallies);
      tallyMatches(records, rankTallies);
      matches.push(...records);
      for (const survivor of survivors) stageOf.set(survivor.candidate.id, 'final');
    } else if (survivors.every(survivor => survivor.score !== null)) {
      // 只有在**全员**都带确定性分时才按分截 8 强：稀疏分（只有一两个候选有分）若也
      // 走截断，缺分者被按 0 计就会被 slotIndex 任意截掉真正的强候选。混合情形因此
      // 退回分组循环，由对决而不是缺失的分数来决定谁晋级。
      eligible = scoreOrdered.slice(0, FULL_BRACKET_SIZE);
      const records = await roundRobin(eligible.map(survivor => survivor.candidate), config, gate);
      tallyMatches(records, tallies);
      tallyMatches(records, rankTallies);
      matches.push(...records);
      for (const survivor of survivors) {
        // 被截在 8 强门外的候选一场未打：标 `cut` 而不是 `group`，避免下游按
        // `stage === 'group'` 展示「小组赛淘汰 + 战绩」时读到 0-0-0 的错误标签。
        stageOf.set(survivor.candidate.id, eligible.includes(survivor) ? 'final' : 'cut');
      }
    } else {
      // 全员无分：分 4 组小组循环，每组前 2 进决赛，避免 O(N²)。
      const groups = splitGroups(scoreOrdered, GROUP_COUNT);
      const groupTallies = new Map<string, Tally>(
        survivors.map(survivor => [survivor.candidate.id, emptyTally()]),
      );
      for (const group of groups) {
        const records = await roundRobin(group.map(survivor => survivor.candidate), config, gate);
        matches.push(...records);
        // 小组战绩同时进小组账本（决定谁晋级）与展示账本（如实覆盖打过的每一场）。
        tallyMatches(records, groupTallies);
        tallyMatches(records, tallies);
      }
      const orderedGroups = groups.map(group => [...group].sort((left, right) => compareRanked(
        { tally: groupTallies.get(left.candidate.id)!, score: left.score, slotIndex: left.candidate.slotIndex },
        { tally: groupTallies.get(right.candidate.id)!, score: right.score, slotIndex: right.candidate.slotIndex },
      )));
      // 未晋级者：记下组内名次（1 起）与小组战绩；跨组比较先看组内名次，
      // 「4 人组多打一场」因此不会把第 3 名抬到 3 人组第 2 名之上。
      for (const ordered of orderedGroups) {
        ordered.forEach((survivor, index) => {
          const id = survivor.candidate.id;
          groupRankOf.set(id, index + 1);
          rankTallies.set(id, groupTallies.get(id)!);
        });
      }
      eligible = orderedGroups
        .flatMap(ordered => ordered.slice(0, GROUP_ADVANCE))
        .sort((left, right) => left.candidate.slotIndex - right.candidate.slotIndex);
      const advancedIds = new Set(eligible.map(survivor => survivor.candidate.id));
      for (const survivor of survivors) {
        stageOf.set(survivor.candidate.id, advancedIds.has(survivor.candidate.id) ? 'final' : 'group');
      }
      // 决赛是真正的全循环（8 人各打 7 场）：同一对可能在小组赛和决赛各交一次手，
      // 两次记录都保留在结果里。决赛战绩只进决赛选手的名次账本，场次严格相等。
      const finalRecords = await roundRobin(eligible.map(survivor => survivor.candidate), config, gate);
      matches.push(...finalRecords);
      tallyMatches(finalRecords, tallies);
      for (const survivor of eligible) rankTallies.set(survivor.candidate.id, emptyTally());
      tallyMatches(finalRecords, rankTallies);
    }
    checkAbort(config.signal);
  }

  /** 阶段序：决赛选手在前，其次是小组赛淘汰者，再次是截断淘汰者，最后是未比赛的。 */
  const STAGE_ORDER: Readonly<Record<TournamentStage, number>> = {
    final: 0, group: 1, cut: 2, none: 3,
  };

  const eligibleIdSet = new Set(eligible.map(survivor => survivor.candidate.id));
  /** 排序键：先 eligible（决赛选手在前），再 stage，再组内名次，最后常规比较器。 */
  const orderOf = (entry: {
    readonly stage: TournamentStage;
    readonly groupRank: number | null;
    readonly rankTally: Tally;
    readonly score: number | null;
    readonly slotIndex: number;
    readonly eligible: boolean;
  }, other: typeof entry): number => {
    if (entry.eligible !== other.eligible) return entry.eligible ? -1 : 1;
    if (entry.stage !== other.stage) return STAGE_ORDER[entry.stage] - STAGE_ORDER[other.stage];
    if (entry.stage === 'group' && entry.groupRank !== other.groupRank) {
      return (entry.groupRank ?? 0) - (other.groupRank ?? 0);
    }
    return compareRanked(
      { tally: entry.rankTally, score: entry.score, slotIndex: entry.slotIndex },
      { tally: other.rankTally, score: other.score, slotIndex: other.slotIndex },
    );
  };

  const rankedAll = [...survivors]
    .map(survivor => ({
      survivor,
      tally: tallies.get(survivor.candidate.id)!,
      rankTally: rankTallies.get(survivor.candidate.id)!,
      stage: stageOf.get(survivor.candidate.id) ?? 'none',
      groupRank: groupRankOf.get(survivor.candidate.id) ?? null,
      eligible: eligibleIdSet.has(survivor.candidate.id),
      score: survivor.score,
      slotIndex: survivor.candidate.slotIndex,
    }))
    .sort(orderOf);

  const rankings: TournamentRanking[] = rankedAll.map((entry, index) => ({
    id: entry.survivor.candidate.id,
    slotIndex: entry.survivor.candidate.slotIndex,
    perspective: entry.survivor.candidate.perspective,
    rank: index + 1,
    stage: entry.stage,
    groupRank: entry.groupRank,
    // 决定名次的那本账：决赛选手只计决赛战绩、小组赛淘汰者只计小组战绩、none 恒为零。
    wins: entry.rankTally.wins,
    ties: entry.rankTally.ties,
    losses: entry.rankTally.losses,
    // 打过的全部场次（含小组赛与决赛）如实给出，供调用方判断样本量。
    matches: entry.tally.wins + entry.tally.ties + entry.tally.losses,
    eligible: entry.eligible,
    deterministicScore: entry.score,
    positionBiasConflicts: entry.rankTally.biasConflicts,
  }));

  const eligibleRanked = rankedAll
    .filter(entry => entry.eligible)
    .map(entry => entry.survivor);
  const chosen = selectWinners(eligibleRanked, config.selectTopK, config.diversityKey);
  if (chosen.length !== config.selectTopK) {
    throw new TournamentError(
      'insufficient_candidates',
      `可选胜者只有 ${chosen.length} 个，不足 selectTopK=${config.selectTopK}。`,
    );
  }

  // 摘要只纳入与结果相关的字段：peakConcurrency / durationMs / maxConcurrency 随运行时
  // 调度波动，纳入就会让同输入换摘要。候选自身以载荷摘要入账，改一个字节即换摘要。
  const digestPayload = {
    version: DIGEST_VERSION,
    request: {
      candidates: config.candidates,
      selectTopK: config.selectTopK,
      pairwiseSwap: config.pairwiseSwap,
      perspectives: config.perspectives,
    },
    candidates: [...survivors]
      .sort((left, right) => left.candidate.slotIndex - right.candidate.slotIndex)
      .map(survivor => ({
        id: survivor.candidate.id,
        slotIndex: survivor.candidate.slotIndex,
        perspective: survivor.candidate.perspective,
        payloadSha256: survivor.payloadDigest,
        score: survivor.score,
        diversityKey: survivor.candidate.diversityKey ?? null,
        metadataSha256: survivor.metadataDigest,
      })),
    winners: chosen.map(survivor => survivor.candidate.id),
    rankings,
    matches,
    rejected: [...rejected].sort((left, right) => left.slotIndex - right.slotIndex),
  };
  const traceDigest = payloadDigestOf(digestPayload);

  const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;

  return {
    winners: chosen.map(survivor => survivor.candidate),
    rankings,
    matches,
    rejected,
    stats: {
      requested: config.candidates,
      generated: generated.length,
      passedFilter: survivors.length,
      failedGenerate: rejected.filter(item => item.stage === 'generate').length,
      failedFilter,
      totalMatches: matches.length,
      peakConcurrency: gate.peak(),
      durationMs,
    },
    traceDigest,
  };
}
