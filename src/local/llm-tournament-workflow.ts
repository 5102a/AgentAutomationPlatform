import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, open, readFile, rmdir, stat, unlink } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import { canonicalJson, type Capability, type Claim, type JsonObject } from '@aap/core';
import { artifactName, fileSha256 } from '../artifacts.ts';
import {
  concurrencyConfigSchema,
  listConcurrencyPoints,
  parseConcurrencyConfig,
  pointOverrideSchema,
  resolvePointPolicy,
  type ConcurrencyConfig,
  type PointOverride,
  type ResolvedPointPolicy,
} from '../orchestration/concurrency-profile.ts';
import {
  DEFAULT_PERSPECTIVE,
  runTournament,
  type DeterministicFilterResult,
  type PairwiseJudgeVerdict,
  type PairwiseMatchRecord,
  type TournamentCandidate,
  type TournamentRanking,
  type TournamentRejection,
  type TournamentResult,
  type TournamentStats,
} from '../orchestration/tournament.ts';
import { PgRerun } from '../postgres/rerun.ts';
import type { Workflow } from '../postgres/tasks.ts';
import { createRsiArchive, sanitizeArchiveObject, sanitizeArchiveText } from '../rsi/archive.ts';
import type { ProxySessionHandle, ProxyTelemetry } from '../rsi/llm-proxy.ts';

/**
 * AAP 受控高并发锦标赛业务工作流（`local.llm-tournament.v1`）。
 *
 * 本模块把「并发档位配置中心」（`concurrency-profile.ts`）与「Best-of-N / 交换位置
 * Pairwise 锦标赛引擎」（`tournament.ts`）接成一条可派单、可重跑、可验收的业务链路：
 *
 * - **prepare**：严格解析输入，用 `resolvePointPolicy` 冻结出该点位的确定性策略
 *   （候选数、选取数、是否交换位置、并发预算），并把策略摘要与输入摘要一并冻结；
 * - **execute**：只允许经本机回环 TCB Local LLM Proxy 出网。每个候选槽注入一个视角
 *   并发生成候选文本，先做零成本确定性硬过滤，再（策略允许时）对幸存候选并发执行
 *   正反两向盲评以消除位置偏置；最终汇总代理侧**权威 usage**，遥测无效一律
 *   fail-closed 报错，绝不产出伪造的零成本结果；
 * - **verify**：复核胜者数量与 SHA-256，把 JSON 产物原子落盘（fsync + hardlink），
 *   可选把脱敏摘要回流 Dev Archive（只写 `dev/` 分舱，绝不触碰 `_restricted/`）。
 *
 * 三条与本模块强绑定的红线：
 * 1. `parseLlmTournamentInput` 是 HTTP 派单边界与 Worker 共用的唯一校验口径，拒绝
 *    未登记点位、未知字段、空白文本、重复关键词与越界数值，绝不静默截断；
 * 2. 胜者数量恒等于 `policy.selectTopK`（支持多选一/二/三/四），存活不足由引擎抛
 *    `insufficient_candidates`，上游不得拿更少的候选凑数；
 * 3. 产物内容只由冻结的输入与执行回执决定，同内容幂等复用，异内容拒绝覆盖。
 */

export const LLM_TOURNAMENT_WORKFLOW_ID = 'local.llm-tournament.v1';
export const DEFAULT_TOURNAMENT_POINT_ID = 'aap.llm-tournament';
export const DEFAULT_LLM_TOURNAMENT_MODEL = 'deepseek-v4.1-flash';
export const DEFAULT_LLM_TOURNAMENT_MAX_TOKENS = 512;

export const MAX_PROMPT_CHARS = 4000;
export const MAX_CONTEXT_CHARS = 8000;
export const MAX_PERSPECTIVES = 32;
export const MAX_PERSPECTIVE_CHARS = 120;
export const MAX_RUBRIC_CHARS = 2000;
export const MAX_KEYWORDS = 32;
export const MAX_KEYWORD_CHARS = 120;
export const MAX_MIN_OUTPUT_CHARS = 8000;
export const MIN_MAX_TOKENS = 16;
export const MAX_MAX_TOKENS = 2048;
export const MAX_MODEL_CHARS = 120;

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_RUBRIC = '请按准确性、完整性与可执行性综合比较两份候选，只依据候选内容本身判断。';
const MAX_TRACE_EXCERPT_CHARS = 1000;

const GENERATION_SYSTEM_PROMPT =
  'You are an AAP business task agent. Produce exactly one complete candidate answer for the '
  + 'given task from the perspective 【{perspective}】. Output only the candidate text, no preamble.';

const JUDGE_SYSTEM_PROMPT =
  'You are an AAP blind tournament judge. Compare the two anonymous candidates A and B and reply '
  + 'with a single strict JSON object: {"winner":"A"|"B"|"tie","rationale":"..."}. '
  + 'Do not add prose, code fences or extra keys.';

const checksum = Type.String({ pattern: '^[a-f0-9]{64}$' });

export const llmTournamentInput = Type.Object({
  prompt: Type.String({ minLength: 1, maxLength: MAX_PROMPT_CHARS }),
  context: Type.Optional(Type.String({ minLength: 0, maxLength: MAX_CONTEXT_CHARS })),
  pointId: Type.Optional(Type.String({ minLength: 1, maxLength: 64, pattern: '\\S' })),
  concurrencyConfig: Type.Optional(concurrencyConfigSchema),
  runOverride: Type.Optional(pointOverrideSchema),
  perspectives: Type.Optional(Type.Array(
    Type.String({ minLength: 1, maxLength: MAX_PERSPECTIVE_CHARS }),
    { minItems: 1, maxItems: MAX_PERSPECTIVES },
  )),
  rubric: Type.Optional(Type.String({ minLength: 0, maxLength: MAX_RUBRIC_CHARS })),
  minOutputChars: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_MIN_OUTPUT_CHARS })),
  requiredKeywords: Type.Optional(Type.Array(
    Type.String({ minLength: 1, maxLength: MAX_KEYWORD_CHARS }),
    { maxItems: MAX_KEYWORDS },
  )),
  forbiddenKeywords: Type.Optional(Type.Array(
    Type.String({ minLength: 1, maxLength: MAX_KEYWORD_CHARS }),
    { maxItems: MAX_KEYWORDS },
  )),
  maxTokens: Type.Optional(Type.Integer({ minimum: MIN_MAX_TOKENS, maximum: MAX_MAX_TOKENS })),
  model: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_MODEL_CHARS })),
}, { additionalProperties: false });

export type LlmTournamentInput = Static<typeof llmTournamentInput>;

/** 严格解析后的输入。`policy` 已按点位登记表冻结，摘要与调用方无关。 */
export interface ParsedLlmTournamentInput {
  readonly prompt: string;
  readonly context: string;
  readonly pointId: string;
  readonly concurrencyConfig: ConcurrencyConfig;
  readonly runOverride?: Readonly<PointOverride>;
  readonly policy: ResolvedPointPolicy;
  readonly perspectives: readonly string[];
  readonly rubric: string;
  readonly minOutputChars: number;
  readonly requiredKeywords: readonly string[];
  readonly forbiddenKeywords: readonly string[];
  readonly maxTokens: number;
  readonly model?: string;
  readonly inputSha256: string;
}

export interface LlmTournamentCapabilityOptions {
  readonly artifactDir: string;
  readonly defaultModel?: string;
  readonly requestTimeoutMs?: number;
  /**
   * 推荐：为每次 execute 创建一次性 TCB Local LLM Proxy 会话，所有生成与裁判调用
   * 共用同一会话，调用结束时在 finally 中自动 close()。
   */
  readonly proxyFactory?: (claim: Claim) => Promise<ProxySessionHandle>;
  /**
   * 可选：复用宿主 TCB 已有的本地回环代理端点与一次性会话 Token；
   * 必须同时提供 readTelemetry 以读取权威遥测（fail-closed）。
   */
  readonly proxyEndpoint?: string;
  readonly sessionToken?: string;
  readonly readTelemetry?: () => ProxyTelemetry;
  /** 可选：Dev Archive 根目录；配置后只写 `dev/` 分舱的脱敏摘要。 */
  readonly devArchiveRoot?: string;
  readonly archiveSecrets?: readonly string[];
  readonly now?: () => string;
}

export interface LlmTournamentTraceInput {
  readonly taskId: string;
  readonly version: number;
  readonly stepId: string;
  readonly runId?: string;
  readonly model: string;
  readonly promptExcerpt?: string;
  readonly outputExcerpt?: string;
  readonly error?: string;
  readonly inputSha256: string;
  readonly artifactId?: string;
  readonly artifactSha256?: string;
  readonly bytes?: number;
  readonly usage?: {
    readonly uncachedInputTokens: number;
    readonly cachedInputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
  };
  readonly effectiveCost?: number;
  readonly telemetryValid: boolean;
  readonly secrets?: readonly string[];
  readonly at?: string;
}

const policySchema = Type.Object({
  enabled: Type.Boolean(),
  pointId: Type.String({ minLength: 1, maxLength: 64 }),
  mode: Type.Union([
    Type.Literal('low'),
    Type.Literal('medium'),
    Type.Literal('high'),
    Type.Literal('custom'),
  ]),
  strategy: Type.Union([
    Type.Literal('best_of_n_deterministic'),
    Type.Literal('rubric_then_tournament'),
    Type.Literal('multi_critic_panel'),
  ]),
  effectiveConcurrency: Type.Integer({ minimum: 1, maximum: 90 }),
  candidates: Type.Integer({ minimum: 1, maximum: 32 }),
  selectTopK: Type.Integer({ minimum: 1, maximum: 4 }),
  pairwiseSwap: Type.Boolean(),
  criticCount: Type.Integer({ minimum: 1, maximum: 6 }),
  allowSynthesis: Type.Boolean(),
  decisionDigest: checksum,
}, { additionalProperties: false });

const prepareOutputSchema = Type.Object({
  pointId: Type.String({ minLength: 1, maxLength: 64 }),
  prompt: Type.String({ minLength: 1, maxLength: MAX_PROMPT_CHARS }),
  context: Type.String({ minLength: 0, maxLength: MAX_CONTEXT_CHARS }),
  model: Type.String({ minLength: 1, maxLength: MAX_MODEL_CHARS }),
  maxTokens: Type.Integer({ minimum: MIN_MAX_TOKENS, maximum: MAX_MAX_TOKENS }),
  perspectives: Type.Array(
    Type.String({ minLength: 1, maxLength: MAX_PERSPECTIVE_CHARS }),
    { minItems: 1, maxItems: MAX_PERSPECTIVES },
  ),
  rubric: Type.String({ minLength: 0, maxLength: MAX_RUBRIC_CHARS }),
  minOutputChars: Type.Integer({ minimum: 0, maximum: MAX_MIN_OUTPUT_CHARS }),
  requiredKeywords: Type.Array(Type.String({ minLength: 1, maxLength: MAX_KEYWORD_CHARS }), { maxItems: MAX_KEYWORDS }),
  forbiddenKeywords: Type.Array(Type.String({ minLength: 1, maxLength: MAX_KEYWORD_CHARS }), { maxItems: MAX_KEYWORDS }),
  inputSha256: checksum,
  decisionDigest: checksum,
  policy: policySchema,
}, { additionalProperties: false });

const usageOutputSchema = Type.Object({
  uncachedInputTokens: Type.Integer({ minimum: 0 }),
  cachedInputTokens: Type.Integer({ minimum: 0 }),
  outputTokens: Type.Integer({ minimum: 0 }),
  totalTokens: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });

const winnerOutputSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  slotIndex: Type.Integer({ minimum: 0 }),
  perspective: Type.String({ minLength: 1 }),
  rank: Type.Integer({ minimum: 1, maximum: 4 }),
  text: Type.String({ minLength: 1 }),
  deterministicScore: Type.Union([Type.Number(), Type.Null()]),
}, { additionalProperties: false });

const statsOutputSchema = Type.Object({
  requested: Type.Integer({ minimum: 1 }),
  generated: Type.Integer({ minimum: 0 }),
  passedFilter: Type.Integer({ minimum: 0 }),
  failedGenerate: Type.Integer({ minimum: 0 }),
  failedFilter: Type.Integer({ minimum: 0 }),
  totalMatches: Type.Integer({ minimum: 0 }),
  peakConcurrency: Type.Integer({ minimum: 0 }),
  durationMs: Type.Number({ minimum: 0 }),
}, { additionalProperties: false });

const executeOutputSchema = Type.Object({
  pointId: Type.String({ minLength: 1, maxLength: 64 }),
  model: Type.String({ minLength: 1, maxLength: MAX_MODEL_CHARS }),
  inputSha256: checksum,
  decisionDigest: checksum,
  policy: policySchema,
  winners: Type.Array(winnerOutputSchema, { minItems: 1, maxItems: 4 }),
  winnersSha256: checksum,
  rankings: Type.Array(Type.Object({
    id: Type.String({ minLength: 1 }),
    slotIndex: Type.Integer({ minimum: 0 }),
    perspective: Type.String({ minLength: 1 }),
    rank: Type.Integer({ minimum: 1 }),
    stage: Type.Union([
      Type.Literal('final'),
      Type.Literal('group'),
      Type.Literal('cut'),
      Type.Literal('none'),
    ]),
    groupRank: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
    wins: Type.Integer({ minimum: 0 }),
    ties: Type.Integer({ minimum: 0 }),
    losses: Type.Integer({ minimum: 0 }),
    matches: Type.Integer({ minimum: 0 }),
    eligible: Type.Boolean(),
    deterministicScore: Type.Union([Type.Number(), Type.Null()]),
    positionBiasConflicts: Type.Integer({ minimum: 0 }),
  }, { additionalProperties: false }), { minItems: 1 }),
  matches: Type.Array(Type.Object({
    leftId: Type.String({ minLength: 1 }),
    rightId: Type.String({ minLength: 1 }),
    forwardWinner: Type.Union([Type.Literal('A'), Type.Literal('B'), Type.Literal('tie')]),
    reverseWinner: Type.Optional(Type.Union([Type.Literal('A'), Type.Literal('B'), Type.Literal('tie')])),
    resolvedWinner: Type.Union([Type.Literal('left'), Type.Literal('right'), Type.Literal('tie')]),
    positionBiasConflict: Type.Boolean(),
    rationales: Type.Array(Type.String()),
  }, { additionalProperties: false })),
  rejected: Type.Array(Type.Object({
    slotIndex: Type.Integer({ minimum: 0 }),
    id: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    perspective: Type.String(),
    stage: Type.Union([Type.Literal('generate'), Type.Literal('filter')]),
    reasons: Type.Array(Type.String()),
  }, { additionalProperties: false })),
  stats: statsOutputSchema,
  traceDigest: checksum,
  usage: usageOutputSchema,
  effectiveCost: Type.Number({ minimum: 0 }),
  telemetryValid: Type.Literal(true),
}, { additionalProperties: false });

type PrepareOutput = Static<typeof prepareOutputSchema>;
type ExecuteOutput = Static<typeof executeOutputSchema>;

const REDACTED = '[REDACTED]';
const EXTRA_POSTGRES_URL = /postgres(?:ql)?:\/\/[^\s"'<>]+/gi;
const EXTRA_BEARER_TOKEN = /Bearer\s+[^\s"'`,;)}\]]+/gi;
const EXTRA_SK_KEY = /\bsk-[A-Za-z0-9._-]+/gi;

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function digestOf(value: unknown): string {
  return sha256Text(canonicalJson(value));
}

function stringArray(input: unknown, label: string, maxChars: number, maxItems: number): readonly string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new Error(`${label} 必须是字符串数组。`);
  if (input.length > maxItems) throw new Error(`${label} 最多 ${maxItems} 项。`);
  const items: string[] = [];
  const seen = new Set<string>();
  input.forEach((raw, index) => {
    if (typeof raw !== 'string') throw new Error(`${label} 第 ${index + 1} 项必须是字符串。`);
    if (raw.includes('\0')) throw new Error(`${label} 第 ${index + 1} 项不允许包含空字节。`);
    if (raw.length > maxChars) throw new Error(`${label} 第 ${index + 1} 项长度不能超过 ${maxChars} 字符。`);
    const text = normalizeNewlines(raw).trim();
    if (text.length === 0) throw new Error(`${label} 第 ${index + 1} 项不能为空或仅包含空白字符。`);
    if (seen.has(text)) throw new Error(`${label} 包含重复项「${text}」。`);
    seen.add(text);
    items.push(text);
  });
  return Object.freeze(items);
}

function registeredPoint(pointId: string): string {
  const point = listConcurrencyPoints().find(item => item.id === pointId);
  if (!point) {
    throw new Error(`未登记的并发点位：${pointId}（必须使用 CONCURRENCY_POINTS 中登记的点位）。`);
  }
  return point.id;
}

/**
 * 严格领域解析：HTTP 派单边界 `acceptsLlmTournamentInput` 与 Worker 共用同一套规则。
 * 不做静默截断；点位必须已登记；`concurrencyConfig`/`runOverride` 会真实解析一遍，
 * 因此「看起来生效、实际没生效」的覆写在这里就被拒绝。
 */
export function parseLlmTournamentInput(input: unknown): ParsedLlmTournamentInput {
  if (!isPlainRecord(input)) {
    throw new Error('LLM 锦标赛输入必须是 JSON 对象。');
  }
  if (!Check(llmTournamentInput, input)) {
    throw new Error('LLM 锦标赛输入包含未声明字段或不符合 Schema 约束。');
  }

  const rawPrompt = input.prompt;
  if (typeof rawPrompt !== 'string') throw new Error('prompt 必须是字符串。');
  if (rawPrompt.includes('\0')) throw new Error('prompt 不允许包含空字节。');
  if (rawPrompt.length > MAX_PROMPT_CHARS) {
    throw new Error(`prompt 长度不能超过 ${MAX_PROMPT_CHARS} 字符（禁止静默截断）。`);
  }
  const prompt = normalizeNewlines(rawPrompt).trim();
  if (prompt.length < 1) throw new Error('prompt 不能为空或仅包含空白字符。');

  let context = '';
  if (input.context !== undefined) {
    if (typeof input.context !== 'string') throw new Error('context 必须是字符串。');
    if (input.context.includes('\0')) throw new Error('context 不允许包含空字节。');
    if (input.context.length > MAX_CONTEXT_CHARS) {
      throw new Error(`context 长度不能超过 ${MAX_CONTEXT_CHARS} 字符（禁止静默截断）。`);
    }
    context = normalizeNewlines(input.context).trim();
  }

  let pointId = DEFAULT_TOURNAMENT_POINT_ID;
  if (input.pointId !== undefined) {
    if (typeof input.pointId !== 'string' || input.pointId.trim() === '') {
      throw new Error('pointId 必须是非空字符串。');
    }
    pointId = registeredPoint(input.pointId.trim());
  } else {
    registeredPoint(pointId);
  }

  if (input.concurrencyConfig !== undefined && !isPlainRecord(input.concurrencyConfig)) {
    throw new Error('concurrencyConfig 必须是普通对象（不允许 Map / Set / Date / 类实例）。');
  }
  if (input.runOverride !== undefined && !isPlainRecord(input.runOverride)) {
    throw new Error('runOverride 必须是普通对象（不允许 Map / Set / Date / 类实例）。');
  }
  const concurrencyConfig = parseConcurrencyConfig(
    input.concurrencyConfig === undefined ? { mode: 'medium' } : input.concurrencyConfig,
  );
  const runOverride = input.runOverride === undefined
    ? undefined
    : Object.freeze({ ...input.runOverride }) as Readonly<PointOverride>;
  const policy = resolvePointPolicy(concurrencyConfig, pointId, runOverride);

  let perspectives: readonly string[] = [DEFAULT_PERSPECTIVE];
  if (input.perspectives !== undefined) {
    if (!Array.isArray(input.perspectives) || input.perspectives.length < 1) {
      throw new Error('perspectives 必须是非空字符串数组。');
    }
    if (input.perspectives.length > MAX_PERSPECTIVES) {
      throw new Error(`perspectives 最多 ${MAX_PERSPECTIVES} 项。`);
    }
    // 视角按槽位循环注入，重复视角是合法用法（同一个视角多采样几次），因此不拒绝重复。
    perspectives = Object.freeze(input.perspectives.map((raw, index) => {
      if (typeof raw !== 'string') throw new Error(`perspectives 第 ${index + 1} 项必须是字符串。`);
      if (raw.includes('\0')) throw new Error(`perspectives 第 ${index + 1} 项不允许包含空字节。`);
      if (raw.length > MAX_PERSPECTIVE_CHARS) {
        throw new Error(`perspectives 第 ${index + 1} 项长度不能超过 ${MAX_PERSPECTIVE_CHARS} 字符。`);
      }
      const text = normalizeNewlines(raw).trim();
      if (text.length === 0) throw new Error(`perspectives 第 ${index + 1} 项不能为空或仅包含空白字符。`);
      return text;
    }));
  }

  let rubric = DEFAULT_RUBRIC;
  if (input.rubric !== undefined) {
    if (typeof input.rubric !== 'string') throw new Error('rubric 必须是字符串。');
    if (input.rubric.includes('\0')) throw new Error('rubric 不允许包含空字节。');
    if (input.rubric.length > MAX_RUBRIC_CHARS) {
      throw new Error(`rubric 长度不能超过 ${MAX_RUBRIC_CHARS} 字符。`);
    }
    const text = normalizeNewlines(input.rubric).trim();
    rubric = text.length > 0 ? text : DEFAULT_RUBRIC;
  }

  let minOutputChars = 0;
  if (input.minOutputChars !== undefined) {
    if (
      typeof input.minOutputChars !== 'number'
      || !Number.isSafeInteger(input.minOutputChars)
      || input.minOutputChars < 0
      || input.minOutputChars > MAX_MIN_OUTPUT_CHARS
    ) {
      throw new Error(`minOutputChars 必须是 0 至 ${MAX_MIN_OUTPUT_CHARS} 之间的整数。`);
    }
    minOutputChars = input.minOutputChars;
  }

  const requiredKeywords = stringArray(input.requiredKeywords, 'requiredKeywords', MAX_KEYWORD_CHARS, MAX_KEYWORDS);
  const forbiddenKeywords = stringArray(input.forbiddenKeywords, 'forbiddenKeywords', MAX_KEYWORD_CHARS, MAX_KEYWORDS);
  const overlap = requiredKeywords.filter(keyword => forbiddenKeywords.includes(keyword));
  if (overlap.length > 0) {
    throw new Error(`关键词同时出现在必备与违禁列表中：${overlap.join('、')}，拒绝执行自相矛盾的规则。`);
  }

  let maxTokens = DEFAULT_LLM_TOURNAMENT_MAX_TOKENS;
  if (input.maxTokens !== undefined) {
    if (
      typeof input.maxTokens !== 'number'
      || !Number.isSafeInteger(input.maxTokens)
      || input.maxTokens < MIN_MAX_TOKENS
      || input.maxTokens > MAX_MAX_TOKENS
    ) {
      throw new Error(`maxTokens 必须是 ${MIN_MAX_TOKENS} 至 ${MAX_MAX_TOKENS} 之间的整数。`);
    }
    maxTokens = input.maxTokens;
  }

  let model: string | undefined;
  if (input.model !== undefined) {
    if (typeof input.model !== 'string') throw new Error('model 必须是字符串。');
    if (input.model.includes('\0')) throw new Error('model 不允许包含空字节。');
    if (input.model.length > MAX_MODEL_CHARS) throw new Error(`model 长度不能超过 ${MAX_MODEL_CHARS} 字符。`);
    const normalized = input.model.trim();
    if (normalized.length < 1) throw new Error('model 不能为空或仅包含空白字符。');
    model = normalized;
  }

  const inputSha256 = digestOf({
    context,
    concurrencyConfig,
    forbiddenKeywords: [...forbiddenKeywords],
    maxTokens,
    minOutputChars,
    model: model ?? null,
    perspectives: [...perspectives],
    pointId,
    prompt,
    requiredKeywords: [...requiredKeywords],
    rubric,
    runOverride: runOverride ?? null,
  });

  return {
    prompt,
    context,
    pointId,
    concurrencyConfig,
    ...(runOverride !== undefined ? { runOverride } : {}),
    policy,
    perspectives,
    rubric,
    minOutputChars,
    requiredKeywords,
    forbiddenKeywords,
    maxTokens,
    ...(model !== undefined ? { model } : {}),
    inputSha256,
  };
}

/** 供 HTTP 派单/重规划边界复用的纯校验入口，与 Worker 内部解析完全一致。 */
export function acceptsLlmTournamentInput(input: unknown): boolean {
  if (!Check(llmTournamentInput, input)) return false;
  try {
    parseLlmTournamentInput(input);
    return true;
  } catch {
    return false;
  }
}

export function llmTournamentWorkflow(): Workflow {
  return {
    key: LLM_TOURNAMENT_WORKFLOW_ID,
    steps: [
      { key: 'prepare', capability: 'local.llm-tournament.prepare', needs: [] },
      { key: 'execute', capability: 'local.llm-tournament.execute', needs: ['prepare'] },
      { key: 'verify', capability: 'local.llm-tournament.verify', needs: ['prepare', 'execute'] },
    ],
    deliveryStep: 'verify',
  };
}

// 重跑工厂自注册：存储层不 import 本模块，因此在加载时把工厂交给它。
PgRerun.registerRerunWorkflow(LLM_TOURNAMENT_WORKFLOW_ID, llmTournamentWorkflow);

function assertLoopbackProxyUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('TCB Local LLM Proxy 地址无效。');
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('TCB Local LLM Proxy 仅允许本机 HTTP 回环协议。');
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
    throw new Error('禁止绕过 TCB Local LLM Proxy 直连非回环上游地址。');
  }
  return parsed;
}

interface ProxyHttpResponse {
  readonly status: number;
  readonly body: unknown;
  readonly rawText: string;
}

// 纯 node:http 调用本地回环代理，避免 undici bad-port 与残留 keep-alive 连接。
function postProxyChatCompletion(
  proxyEndpoint: string,
  sessionToken: string,
  payloadBody: Record<string, unknown>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<ProxyHttpResponse> {
  const baseUrl = assertLoopbackProxyUrl(proxyEndpoint);
  if (typeof sessionToken !== 'string' || sessionToken.trim() === '') {
    throw new Error('TCB Local LLM Proxy 缺少一次性会话 Token。');
  }
  const basePath = baseUrl.pathname.replace(/\/+$/, '');
  const targetUrl = new URL(`${basePath}/v1/chat/completions`, baseUrl.origin);
  const effectiveSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  if (effectiveSignal.aborted) {
    return Promise.reject(
      effectiveSignal.reason instanceof Error
        ? effectiveSignal.reason
        : new Error('LLM 代理请求已取消。'),
    );
  }

  return new Promise<ProxyHttpResponse>((resolveCall, rejectCall) => {
    const payload = Buffer.from(JSON.stringify(payloadBody), 'utf8');
    let settled = false;

    const cleanup = () => {
      effectiveSignal.removeEventListener('abort', onAbort);
    };
    const finishResolve = (value: ProxyHttpResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveCall(value);
    };
    const finishReject = (reason: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectCall(reason);
    };

    const req = httpRequest(
      targetUrl,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${sessionToken}`,
          'content-type': 'application/json',
          'content-length': String(payload.length),
          connection: 'close',
        },
      },
      incoming => {
        const chunks: Buffer[] = [];
        incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
        incoming.on('error', finishReject);
        incoming.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          let body: unknown = undefined;
          if (rawText.trim() !== '') {
            try {
              body = JSON.parse(rawText);
            } catch {
              body = undefined;
            }
          }
          finishResolve({ status: incoming.statusCode ?? 0, body, rawText });
        });
      },
    );

    const onAbort = () => {
      const abortError = effectiveSignal.reason instanceof Error
        ? effectiveSignal.reason
        : new Error('LLM 代理请求已取消或超时。');
      req.destroy(abortError);
      finishReject(abortError);
    };

    effectiveSignal.addEventListener('abort', onAbort, { once: true });
    req.on('error', finishReject);
    req.end(payload);
  });
}

function extractChatCompletion(body: unknown): { readonly content: string; readonly model?: string } {
  if (!isPlainRecord(body)) {
    throw new Error('TCB LLM Proxy 返回的响应不是有效的 JSON 对象。');
  }
  const choices = body.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error('LLM 响应缺少 choices 字段。');
  }
  const first = choices[0];
  if (!isPlainRecord(first) || !isPlainRecord(first.message)) {
    throw new Error('LLM 响应 choices[0] 缺少 message 对象。');
  }
  const rawContent = first.message.content;
  let contentText: string | undefined;
  if (typeof rawContent === 'string') {
    contentText = rawContent;
  } else if (Array.isArray(rawContent)) {
    const parts: string[] = [];
    for (const part of rawContent) {
      if (isPlainRecord(part) && typeof part.text === 'string') parts.push(part.text);
    }
    if (parts.length > 0) contentText = parts.join('');
  }
  if (contentText === undefined || contentText.trim().length === 0) {
    throw new Error('LLM 响应内容为空，拒绝产出空候选。');
  }
  const rawModel = body.model;
  const model = typeof rawModel === 'string' && rawModel.trim().length > 0 && rawModel.trim().length <= MAX_MODEL_CHARS
    ? rawModel.trim()
    : undefined;
  return {
    content: normalizeNewlines(contentText).trim(),
    ...(model !== undefined ? { model } : {}),
  };
}

function readProxyErrorTag(body: unknown): string {
  if (isPlainRecord(body) && typeof body.error === 'string' && body.error.trim() !== '') {
    return body.error.trim();
  }
  if (isPlainRecord(body) && isPlainRecord(body.error) && typeof body.error.message === 'string') {
    return body.error.message.trim();
  }
  return 'unknown_error';
}

/** 严格解析裁判输出：只接受 `{winner, rationale}`，fenced JSON 允许剥离围栏。 */
function parseJudgeVerdict(text: string): PairwiseJudgeVerdict {
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('裁判未输出 JSON 对象。');
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    throw new Error('裁判输出不是合法 JSON。');
  }
  if (!isPlainRecord(parsed)) throw new Error('裁判输出必须是 JSON 对象。');
  const winner = parsed.winner;
  if (winner !== 'A' && winner !== 'B' && winner !== 'tie') {
    throw new Error('裁判输出的 winner 必须是 A / B / tie。');
  }
  const rationale = parsed.rationale;
  if (typeof rationale !== 'string' || rationale.trim() === '') {
    throw new Error('裁判输出缺少 rationale。');
  }
  return { winner, rationale: rationale.trim() };
}

function policyToJson(policy: ResolvedPointPolicy): JsonObject {
  return {
    enabled: policy.enabled,
    pointId: policy.pointId,
    mode: policy.mode,
    strategy: policy.strategy,
    effectiveConcurrency: policy.effectiveConcurrency,
    candidates: policy.candidates,
    selectTopK: policy.selectTopK,
    pairwiseSwap: policy.pairwiseSwap,
    criticCount: policy.criticCount,
    allowSynthesis: policy.allowSynthesis,
    decisionDigest: policy.decisionDigest,
  };
}

function rankingsToJson(rankings: readonly TournamentRanking[]): JsonObject[] {
  return rankings.map(ranking => ({
    id: ranking.id,
    slotIndex: ranking.slotIndex,
    perspective: ranking.perspective,
    rank: ranking.rank,
    stage: ranking.stage,
    groupRank: ranking.groupRank,
    wins: ranking.wins,
    ties: ranking.ties,
    losses: ranking.losses,
    matches: ranking.matches,
    eligible: ranking.eligible,
    deterministicScore: ranking.deterministicScore,
    positionBiasConflicts: ranking.positionBiasConflicts,
  }));
}

function matchesToJson(matches: readonly PairwiseMatchRecord[]): JsonObject[] {
  return matches.map(match => ({
    leftId: match.leftId,
    rightId: match.rightId,
    forwardWinner: match.forwardWinner,
    ...(match.reverseWinner !== undefined ? { reverseWinner: match.reverseWinner } : {}),
    resolvedWinner: match.resolvedWinner,
    positionBiasConflict: match.positionBiasConflict,
    rationales: [...match.rationales],
  }));
}

function rejectedToJson(rejected: readonly TournamentRejection[]): JsonObject[] {
  return rejected.map(item => ({
    slotIndex: item.slotIndex,
    id: item.id,
    perspective: item.perspective,
    stage: item.stage,
    reasons: [...item.reasons],
  }));
}

function statsToJson(stats: TournamentStats): JsonObject {
  return {
    requested: stats.requested,
    generated: stats.generated,
    passedFilter: stats.passedFilter,
    failedGenerate: stats.failedGenerate,
    failedFilter: stats.failedFilter,
    totalMatches: stats.totalMatches,
    peakConcurrency: stats.peakConcurrency,
    durationMs: Math.round(stats.durationMs * 1000) / 1000,
  };
}

function renderTournamentArtifact(prepared: PrepareOutput, executed: ExecuteOutput): string {
  const ordered: JsonObject = {
    schema: 'llm-tournament-v1',
    pointId: prepared.pointId,
    decisionDigest: prepared.decisionDigest,
    effectiveCost: executed.effectiveCost,
    inputSha256: prepared.inputSha256,
    matches: executed.matches,
    model: executed.model,
    policy: executed.policy,
    rankings: executed.rankings,
    rejected: executed.rejected,
    stats: executed.stats,
    telemetryValid: true,
    traceDigest: executed.traceDigest,
    usage: {
      cachedInputTokens: executed.usage.cachedInputTokens,
      outputTokens: executed.usage.outputTokens,
      totalTokens: executed.usage.totalTokens,
      uncachedInputTokens: executed.usage.uncachedInputTokens,
    },
    winners: executed.winners,
    winnersSha256: executed.winnersSha256,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

// 原子落盘：先写临时文件并 fsync，再 hard link 到目标路径。同内容幂等复用，异内容拒绝覆盖。
async function materialize(path: string, content: string, signal: AbortSignal): Promise<void> {
  const existing = await readFile(path, 'utf8').catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  });
  if (existing !== null) {
    if (existing !== content) {
      throw new Error('同名产物已存在且内容不同，拒绝覆盖已确认的交付物。');
    }
    return;
  }
  const dir = dirname(path);
  const stagedDir = await mkdtemp(join(dir, '.llm-tournament-'));
  const staged = join(stagedDir, 'tournament.json');
  try {
    const file = await open(staged, 'w');
    try {
      await file.writeFile(content, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    signal.throwIfAborted();
    await link(staged, path).catch((error: unknown) => {
      if (errorCode(error) !== 'EEXIST') throw error;
    });
  } finally {
    await unlink(staged).catch((error: unknown) => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    await rmdir(stagedDir);
  }
  if (await readFile(path, 'utf8') !== content) {
    throw new Error('同名产物已存在且内容不同，拒绝覆盖已确认的交付物。');
  }
}

function sanitizeBusinessText(input: string, extraSecrets?: readonly string[]): string {
  const base = sanitizeArchiveText(input, extraSecrets);
  return base
    .replace(EXTRA_POSTGRES_URL, REDACTED)
    .replace(EXTRA_BEARER_TOKEN, REDACTED)
    .replace(EXTRA_SK_KEY, REDACTED);
}

function sanitizeBusinessExcerpt(input: string, extraSecrets?: readonly string[]): string {
  const cleaned = sanitizeBusinessText(input, extraSecrets);
  if (cleaned.length <= MAX_TRACE_EXCERPT_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_TRACE_EXCERPT_CHARS)}...[TRUNCATED]`;
}

function deriveSafeRunId(trace: LlmTournamentTraceInput): string {
  if (trace.runId !== undefined) return trace.runId;
  const raw = `biz-${trace.taskId}-v${trace.version}-${trace.stepId.slice(0, 8)}`;
  return raw.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 180);
}

/**
 * 把锦标赛执行摘要脱敏后写入 Dev Archive（`dev/` 分舱），
 * 严禁写入 Token / API Key / 连接串，绝不触碰 `_restricted/`。
 */
export async function exportSanitizedTournamentTrace(
  archiveRoot: string,
  trace: LlmTournamentTraceInput,
): Promise<string> {
  if (typeof archiveRoot !== 'string' || archiveRoot.trim() === '') {
    throw new Error('Dev Archive 根目录不能为空。');
  }
  const extraSecrets = (trace.secrets ?? []).filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  );
  const runId = deriveSafeRunId(trace);
  const payload: Record<string, unknown> = {
    schema: 'aap-business-llm-trace-v1',
    track: 'business',
    workflow: LLM_TOURNAMENT_WORKFLOW_ID,
    taskId: trace.taskId,
    version: trace.version,
    stepId: trace.stepId,
    status: trace.error === undefined ? 'succeeded' : 'failed',
    model: sanitizeBusinessText(trace.model, extraSecrets),
    inputSha256: trace.inputSha256,
    telemetryValid: trace.telemetryValid,
    at: trace.at ?? new Date().toISOString(),
    ...(trace.promptExcerpt !== undefined
      ? { promptExcerpt: sanitizeBusinessExcerpt(trace.promptExcerpt, extraSecrets) }
      : {}),
    ...(trace.outputExcerpt !== undefined
      ? { outputExcerpt: sanitizeBusinessExcerpt(trace.outputExcerpt, extraSecrets) }
      : {}),
    ...(trace.error !== undefined ? { error: sanitizeBusinessExcerpt(trace.error, extraSecrets) } : {}),
    ...(trace.artifactId !== undefined ? { artifactId: trace.artifactId } : {}),
    ...(trace.artifactSha256 !== undefined ? { artifactSha256: trace.artifactSha256 } : {}),
    ...(trace.bytes !== undefined ? { bytes: trace.bytes } : {}),
    ...(trace.usage !== undefined ? { usage: { ...trace.usage } } : {}),
    ...(trace.effectiveCost !== undefined ? { effectiveCost: trace.effectiveCost } : {}),
  };
  const sanitizedPayload = sanitizeArchiveObject(payload, extraSecrets);
  const archive = createRsiArchive(
    archiveRoot,
    extraSecrets.length > 0 ? { secrets: extraSecrets } : {},
  );
  return archive.writeDevTrace(runId, sanitizedPayload);
}

interface ResolvedProxySession {
  readonly endpoint: string;
  readonly sessionToken: string;
  readTelemetry(): ProxyTelemetry;
  close(): Promise<void>;
}

async function acquireProxySession(
  options: LlmTournamentCapabilityOptions,
  claim: Claim,
): Promise<ResolvedProxySession> {
  if (options.proxyFactory) {
    const handle = await options.proxyFactory(claim);
    assertLoopbackProxyUrl(handle.url);
    return {
      endpoint: handle.url,
      sessionToken: handle.sessionToken,
      readTelemetry: () => handle.telemetry(),
      close: () => handle.close(),
    };
  }
  if (options.proxyEndpoint !== undefined && options.sessionToken !== undefined) {
    assertLoopbackProxyUrl(options.proxyEndpoint);
    if (!options.readTelemetry) {
      throw new Error('复用 TCB Local LLM Proxy 必须提供 readTelemetry，拒绝无权威遥测放行。');
    }
    const readTelemetry = options.readTelemetry;
    return {
      endpoint: options.proxyEndpoint,
      sessionToken: options.sessionToken,
      readTelemetry,
      close: async () => undefined,
    };
  }
  throw new Error(
    '未配置 TCB Local LLM Proxy（需要 proxyFactory 或 proxyEndpoint + sessionToken + readTelemetry），禁止绕过代理直连上游。',
  );
}

function validatePreparedUpstream(
  claim: Claim,
  parsed: ParsedLlmTournamentInput,
  defaultModel: string,
): PrepareOutput {
  const upstream = claim.upstreams.prepare?.output;
  const expectedPolicy = policyToJson(parsed.policy);
  if (
    !Check(prepareOutputSchema, upstream)
    || upstream.inputSha256 !== parsed.inputSha256
    || upstream.decisionDigest !== parsed.policy.decisionDigest
    || upstream.pointId !== parsed.pointId
    || upstream.prompt !== parsed.prompt
    || upstream.context !== parsed.context
    || upstream.model !== (parsed.model ?? defaultModel)
    || upstream.maxTokens !== parsed.maxTokens
    || upstream.rubric !== parsed.rubric
    || upstream.minOutputChars !== parsed.minOutputChars
    || upstream.perspectives.length !== parsed.perspectives.length
    || upstream.perspectives.some((item, index) => item !== parsed.perspectives[index])
    || upstream.requiredKeywords.length !== parsed.requiredKeywords.length
    || upstream.requiredKeywords.some((item, index) => item !== parsed.requiredKeywords[index])
    || upstream.forbiddenKeywords.length !== parsed.forbiddenKeywords.length
    || upstream.forbiddenKeywords.some((item, index) => item !== parsed.forbiddenKeywords[index])
    || canonicalJson(upstream.policy) !== canonicalJson(expectedPolicy)
  ) {
    throw new Error('下游步骤需要与冻结输入一致的完整 prepare 回执。');
  }
  return upstream;
}

function winnerDigest(winners: readonly { id: string; text: string }[]): string {
  return digestOf(winners.map(winner => ({ id: winner.id, text: winner.text })));
}

function generationSystemPrompt(perspective: string, rubric: string): string {
  return `${GENERATION_SYSTEM_PROMPT.replace('{perspective}', perspective)}\n\nRubric: ${rubric}`;
}

export function llmTournamentCapabilities(
  options: LlmTournamentCapabilityOptions,
): Map<string, Capability> {
  if (typeof options.artifactDir !== 'string' || options.artifactDir.trim() === '') {
    throw new Error('artifactDir 必须是非空目录路径。');
  }
  const dir = resolve(options.artifactDir);
  const defaultModel = (options.defaultModel ?? DEFAULT_LLM_TOURNAMENT_MODEL).trim();
  if (defaultModel.length < 1 || defaultModel.length > MAX_MODEL_CHARS) {
    throw new Error(`默认模型名长度必须在 1 至 ${MAX_MODEL_CHARS} 字符之间。`);
  }
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100) {
    throw new Error('requestTimeoutMs 必须是不小于 100 的有限毫秒数。');
  }

  const prepare: Capability = async claim => {
    const parsed = parseLlmTournamentInput(claim.input);
    if (!parsed.policy.enabled) {
      throw new Error(`并发点位 ${parsed.pointId} 已被禁用，拒绝规划锦标赛。`);
    }
    return {
      pointId: parsed.pointId,
      prompt: parsed.prompt,
      context: parsed.context,
      model: parsed.model ?? defaultModel,
      maxTokens: parsed.maxTokens,
      perspectives: [...parsed.perspectives],
      rubric: parsed.rubric,
      minOutputChars: parsed.minOutputChars,
      requiredKeywords: [...parsed.requiredKeywords],
      forbiddenKeywords: [...parsed.forbiddenKeywords],
      inputSha256: parsed.inputSha256,
      decisionDigest: parsed.policy.decisionDigest,
      policy: policyToJson(parsed.policy),
    };
  };

  const execute: Capability = async (claim, signal) => {
    signal.throwIfAborted();
    const parsed = parseLlmTournamentInput(claim.input);
    const prepared = validatePreparedUpstream(claim, parsed, defaultModel);
    const policy = parsed.policy;
    if (!policy.enabled) {
      throw new Error(`并发点位 ${parsed.pointId} 已被禁用，拒绝执行。`);
    }

    const session = await acquireProxySession(options, claim);
    try {
      const before = session.readTelemetry();
      if (before.revoked) throw new Error('TCB Local LLM Proxy 会话已吊销，拒绝执行。');
      if (!before.telemetryValid) {
        throw new Error('TCB Local LLM Proxy 遥测状态已失效，强制 fail-closed 拒绝执行。');
      }

      const callModel = async (system: string, user: string): Promise<string> => {
        const response = await postProxyChatCompletion(
          session.endpoint,
          session.sessionToken,
          {
            model: prepared.model,
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: user },
            ],
            max_tokens: prepared.maxTokens,
            temperature: 0,
          },
          signal,
          timeoutMs,
        );
        if (response.status === 429) {
          throw new Error(
            `TCB Local LLM Proxy 预算熔断拦截（HTTP 429: ${readProxyErrorTag(response.body)}），拒绝继续执行。`,
          );
        }
        if (response.status === 403) {
          throw new Error(`TCB Local LLM Proxy 拒绝请求（HTTP 403: ${readProxyErrorTag(response.body)}）。`);
        }
        if (response.status < 200 || response.status >= 300) {
          throw new Error(
            `TCB Local LLM Proxy 调用失败（HTTP ${response.status}: ${readProxyErrorTag(response.body)}）。`,
          );
        }
        return extractChatCompletion(response.body).content;
      };

      const taskContent = prepared.context.length > 0
        ? `${prepared.prompt}\n\nContext:\n${prepared.context}`
        : prepared.prompt;

      const filter = (candidate: TournamentCandidate<string>): DeterministicFilterResult => {
        const text = candidate.payload;
        const reasons: string[] = [];
        if (text.trim().length === 0) reasons.push('候选文本为空。');
        if (text.length < prepared.minOutputChars) {
          reasons.push(`候选长度 ${text.length} 小于下限 ${prepared.minOutputChars}。`);
        }
        for (const keyword of prepared.requiredKeywords) {
          if (!text.includes(keyword)) reasons.push(`缺少必备关键词「${keyword}」。`);
        }
        for (const keyword of prepared.forbiddenKeywords) {
          if (text.includes(keyword)) reasons.push(`出现违禁关键词「${keyword}」。`);
        }
        return { passed: reasons.length === 0, score: text.length, reasons };
      };

      const judgePair = async (
        left: TournamentCandidate<string>,
        right: TournamentCandidate<string>,
      ): Promise<PairwiseJudgeVerdict> => {
        const user = [
          `评审标准：${prepared.rubric}`,
          '',
          '候选 A:',
          left.payload,
          '',
          '候选 B:',
          right.payload,
        ].join('\n');
        return parseJudgeVerdict(await callModel(JUDGE_SYSTEM_PROMPT, user));
      };

      const result: TournamentResult<string> = await runTournament<string>({
        candidates: policy.candidates,
        selectTopK: policy.selectTopK,
        maxConcurrency: policy.effectiveConcurrency,
        perspectives: prepared.perspectives,
        pairwiseSwap: policy.pairwiseSwap,
        signal,
        generate: async (slot, slotSignal) => {
          const text = await callModel(
            generationSystemPrompt(slot.perspective, prepared.rubric),
            taskContent,
          );
          slotSignal.throwIfAborted();
          return {
            id: `slot-${slot.slotIndex}`,
            payload: text,
            metadata: {
              perspective: slot.perspective,
              slotIndex: slot.slotIndex,
              model: prepared.model,
            },
          };
        },
        deterministicFilter: filter,
        ...(policy.strategy !== 'best_of_n_deterministic' ? { judgePair } : {}),
      });

      signal.throwIfAborted();
      const after = session.readTelemetry();
      if (!after.telemetryValid) {
        throw new Error('TCB Local LLM Proxy 权威遥测无效（上游缺少权威 usage），强制 fail-closed 拒绝放行。');
      }
      if (after.budgetExceeded) {
        throw new Error('TCB Local LLM Proxy 成本预算已超限，强制拒绝放行。');
      }
      if (after.revoked) {
        throw new Error('TCB Local LLM Proxy 会话在调用期间被吊销，拒绝采纳输出。');
      }
      if (after.requests <= before.requests) {
        throw new Error('TCB Local LLM Proxy 未记录到本次请求的权威遥测，强制 fail-closed 拒绝放行。');
      }

      const uncachedInputTokens = after.uncachedInputTokens - before.uncachedInputTokens;
      const cachedInputTokens = after.cachedInputTokens - before.cachedInputTokens;
      const outputTokens = after.outputTokens - before.outputTokens;
      const rawDeltaCost = after.effectiveCost - before.effectiveCost;
      const effectiveCost = Math.round(rawDeltaCost * 1_000_000) / 1_000_000;

      if (
        !Number.isSafeInteger(uncachedInputTokens) || uncachedInputTokens < 0
        || !Number.isSafeInteger(cachedInputTokens) || cachedInputTokens < 0
        || !Number.isSafeInteger(outputTokens) || outputTokens < 0
        || !Number.isFinite(effectiveCost) || effectiveCost < 0
      ) {
        throw new Error('TCB Local LLM Proxy 遥测计量数据异常，强制 fail-closed 拒绝放行。');
      }

      if (result.winners.length !== policy.selectTopK) {
        throw new Error(
          `锦标赛胜者数量 ${result.winners.length} 与策略要求 ${policy.selectTopK} 不一致，拒绝放行。`,
        );
      }

      const scoreById = new Map(result.rankings.map(ranking => [ranking.id, ranking.deterministicScore]));
      const winners = result.winners.map((winner, index) => ({
        id: winner.id,
        slotIndex: winner.slotIndex,
        perspective: winner.perspective,
        rank: index + 1,
        text: winner.payload,
        deterministicScore: scoreById.get(winner.id) ?? winner.deterministicScore ?? null,
      }));
      const totalTokens = uncachedInputTokens + cachedInputTokens + outputTokens;

      return {
        pointId: prepared.pointId,
        model: prepared.model,
        inputSha256: prepared.inputSha256,
        decisionDigest: prepared.decisionDigest,
        policy: prepared.policy,
        winners,
        winnersSha256: winnerDigest(winners),
        rankings: rankingsToJson(result.rankings),
        matches: matchesToJson(result.matches),
        rejected: rejectedToJson(result.rejected),
        stats: statsToJson(result.stats),
        traceDigest: result.traceDigest,
        usage: {
          uncachedInputTokens,
          cachedInputTokens,
          outputTokens,
          totalTokens,
        },
        effectiveCost,
        telemetryValid: true,
      };
    } finally {
      await session.close().catch(() => undefined);
    }
  };

  const verify: Capability = async (claim, signal) => {
    signal.throwIfAborted();
    const parsed = parseLlmTournamentInput(claim.input);
    const prepared = validatePreparedUpstream(claim, parsed, defaultModel);
    const executed = claim.upstreams.execute?.output;

    if (!Check(executeOutputSchema, executed)) {
      throw new Error('验收失败：execute 回执缺失、胜者结构非法或权威遥测 telemetryValid 不为 true。');
    }
    if (executed.inputSha256 !== prepared.inputSha256 || executed.decisionDigest !== prepared.decisionDigest) {
      throw new Error('验收失败：execute 回执与冻结输入或策略摘要不一致。');
    }
    if (canonicalJson(executed.policy) !== canonicalJson(prepared.policy)) {
      throw new Error('验收失败：execute 回执中的策略与 prepare 冻结策略不一致。');
    }
    if (executed.model !== prepared.model) {
      throw new Error('验收失败：execute 回执的模型与 prepare 冻结模型不一致。');
    }
    if (executed.winners.length !== parsed.policy.selectTopK) {
      throw new Error(
        `验收失败：胜者数量 ${executed.winners.length} 不等于策略要求的 ${parsed.policy.selectTopK}。`,
      );
    }
    // 胜者顺序即推荐顺序：rank 必须是 1..K 的连续序列，id 互不重复，槽位落在候选范围内。
    const winnerIds = new Set<string>();
    executed.winners.forEach((winner, index) => {
      if (winner.rank !== index + 1) {
        throw new Error(`验收失败：胜者 ${winner.id} 的名次 ${winner.rank} 与推荐顺序 ${index + 1} 不一致。`);
      }
      if (winnerIds.has(winner.id)) {
        throw new Error(`验收失败：胜者 id ${winner.id} 重复。`);
      }
      winnerIds.add(winner.id);
      if (winner.slotIndex >= parsed.policy.candidates) {
        throw new Error(
          `验收失败：胜者 ${winner.id} 的槽位 ${winner.slotIndex} 超出候选数 ${parsed.policy.candidates}。`,
        );
      }
    });
    const expectedWinnersDigest = winnerDigest(executed.winners);
    if (executed.winnersSha256 !== expectedWinnersDigest) {
      throw new Error('验收失败：胜者 SHA-256 与胜者内容不一致，疑似被篡改。');
    }
    const expectedTotal =
      executed.usage.uncachedInputTokens + executed.usage.cachedInputTokens + executed.usage.outputTokens;
    if (executed.usage.totalTokens !== expectedTotal) {
      throw new Error('验收失败：execute usage 汇总与分项 Token 不一致。');
    }
    if (!Number.isFinite(executed.effectiveCost) || executed.effectiveCost < 0) {
      throw new Error('验收失败：effectiveCost 非法。');
    }

    await mkdir(dir, { recursive: true });
    const artifactId = claim.stepId;
    const outputPath = join(dir, artifactName(artifactId, 'json'));
    const rendered = renderTournamentArtifact(prepared, executed);
    await materialize(outputPath, rendered, signal);

    const sha256 = await fileSha256(outputPath, signal);
    const bytes = (await stat(outputPath)).size;
    if (bytes < 1) throw new Error('验收失败：落盘产物为空文件。');

    if (options.devArchiveRoot) {
      const secrets: string[] = [...(options.archiveSecrets ?? [])];
      if (options.sessionToken) secrets.push(options.sessionToken);
      await exportSanitizedTournamentTrace(options.devArchiveRoot, {
        taskId: claim.taskId,
        version: claim.version,
        stepId: claim.stepId,
        model: executed.model,
        promptExcerpt: prepared.prompt,
        outputExcerpt: executed.winners[0]?.text,
        inputSha256: prepared.inputSha256,
        artifactId,
        artifactSha256: sha256,
        bytes,
        usage: {
          uncachedInputTokens: executed.usage.uncachedInputTokens,
          cachedInputTokens: executed.usage.cachedInputTokens,
          outputTokens: executed.usage.outputTokens,
          totalTokens: executed.usage.totalTokens,
        },
        effectiveCost: executed.effectiveCost,
        telemetryValid: true,
        at: options.now ? options.now() : new Date().toISOString(),
        ...(secrets.length > 0 ? { secrets } : {}),
      });
    }

    return {
      artifactId,
      sha256,
      bytes,
      winnerCount: executed.winners.length,
      winnersSha256: executed.winnersSha256,
      decisionDigest: prepared.decisionDigest,
      inputSha256: prepared.inputSha256,
      effectiveCost: executed.effectiveCost,
      model: executed.model,
      telemetryValid: true,
    };
  };

  return new Map<string, Capability>([
    ['local.llm-tournament.prepare', prepare],
    ['local.llm-tournament.execute', execute],
    ['local.llm-tournament.verify', verify],
  ]);
}
