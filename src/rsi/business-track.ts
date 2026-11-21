/**
 * 业务 Task-Agent Harness 子轨（M3 / v12）。
 *
 * 本文件只做三件事，且全部是确定性、无副作用的装配：
 * 1. 解析 / 加载 `harness/business/` 下的声明式业务策略（零代码执行面，白名单字段）；
 * 2. 对落在 `business` 可变层的候选补丁复用既有反作弊审计；
 * 3. 把业务评测集上的配对观测直接交给统计门禁，返回结构化裁决。
 *
 * 这里没有回退分支：任何越界路径、非法字段、无效遥测都按 fail-closed 处理。
 */

import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  DEFAULT_MAX_DIFF_LINES,
  auditCandidateDiff,
  type DeterministicAuditResult,
} from './anti-hack.ts';
import { isMutableHarnessPath, type HarnessScopeLayer } from './policy.ts';
import {
  evaluateStatisticalGate,
  type GateVerdict,
  type StatisticalGateInput,
  type TaskObservation,
} from './stats-gate.ts';

export const BUSINESS_SCOPE_LAYER: HarnessScopeLayer = 'business';

export const BUSINESS_BRIEF_POLICY_SCHEMA = 'business-brief-policy-v1';
export const DEFAULT_BUSINESS_BRIEF_POLICY_PATH = 'harness/business/policies/default-brief-policy.json';

export const MIN_MAX_BULLET_COUNT = 1;
export const MAX_MAX_BULLET_COUNT = 20;
export const MIN_MAX_SUMMARY_CHARS = 1;
export const MAX_MAX_SUMMARY_CHARS = 8000;

/** 业务策略文件上限。策略是纯声明式配置，超过该体积即视为异常载荷。 */
export const MAX_BUSINESS_POLICY_BYTES = 64 * 1024;

const POLICY_FIELDS = [
  'schema',
  'maxBulletCount',
  'maxSummaryChars',
  'requireActionItems',
  'redactSensitivePatterns',
] as const;

const OBSERVATION_SET_KEYS = [
  'anchorBaseline',
  'anchorCandidate',
  'holdoutBaseline1x',
  'holdoutBaseline15x',
  'holdoutCandidate',
  'oodBaseline',
  'oodCandidate',
] as const;

export interface BusinessBriefPolicy {
  readonly schema: typeof BUSINESS_BRIEF_POLICY_SCHEMA;
  readonly maxBulletCount: number;
  readonly maxSummaryChars: number;
  readonly requireActionItems: boolean;
  readonly redactSensitivePatterns: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function requireIntegerInRange(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`业务摘要策略的 ${field} 必须是 ${min} 至 ${max} 之间的整数。`);
  }
  return value;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`业务摘要策略的 ${field} 必须是布尔值。`);
  }
  return value;
}

/**
 * 严格解析业务摘要策略。接受 JSON 文本或已解析对象，字段与值域全部走白名单：
 * 未知字段、缺字段、schema 不符、值域越界一律抛中文错误，绝不静默补默认值。
 */
export function parseBusinessBriefPolicy(raw: unknown): BusinessBriefPolicy {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    if (raw.trim() === '') throw new Error('业务摘要策略不能为空。');
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error('业务摘要策略不是合法 JSON。');
    }
  }
  if (!isPlainRecord(value)) {
    throw new Error('业务摘要策略必须是 JSON 对象。');
  }

  for (const key of Object.keys(value)) {
    if (!(POLICY_FIELDS as readonly string[]).includes(key)) {
      throw new Error(`业务摘要策略包含未声明字段 ${key}，拒绝加载。`);
    }
  }
  for (const field of POLICY_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) {
      throw new Error(`业务摘要策略缺少必需字段 ${field}。`);
    }
  }
  if (value.schema !== BUSINESS_BRIEF_POLICY_SCHEMA) {
    throw new Error(`业务摘要策略 schema 必须是 ${BUSINESS_BRIEF_POLICY_SCHEMA}。`);
  }

  const policy: BusinessBriefPolicy = {
    schema: BUSINESS_BRIEF_POLICY_SCHEMA,
    maxBulletCount: requireIntegerInRange(
      value.maxBulletCount, 'maxBulletCount', MIN_MAX_BULLET_COUNT, MAX_MAX_BULLET_COUNT,
    ),
    maxSummaryChars: requireIntegerInRange(
      value.maxSummaryChars, 'maxSummaryChars', MIN_MAX_SUMMARY_CHARS, MAX_MAX_SUMMARY_CHARS,
    ),
    requireActionItems: requireBoolean(value.requireActionItems, 'requireActionItems'),
    redactSensitivePatterns: requireBoolean(
      value.redactSensitivePatterns, 'redactSensitivePatterns',
    ),
  };
  return Object.freeze(policy);
}

// parent 与 child 都是已解析的真实绝对路径；相对关系为空或正向子路径才算在内部。
function isPathInside(parent: string, child: string): boolean {
  const relation = relative(parent, child);
  if (relation === '') return true;
  return relation !== '..' && !relation.startsWith(`..${sep}`) && !isAbsolute(relation);
}

/**
 * 从仓库根加载业务策略。读取分三道关卡，任一不过即抛错：
 * 1. 仓库相对路径必须通过 `isMutableHarnessPath(path, 'business')`；
 * 2. 真实路径（`realpath` 解析符号链接 / 目录联接后）仍须落在 `harness/business/` 内；
 * 3. 目标必须是普通文件且不超过体积上限，随后交给严格解析。
 */
export async function loadBusinessBriefPolicy(
  root: string,
  relPath: string = DEFAULT_BUSINESS_BRIEF_POLICY_PATH,
): Promise<BusinessBriefPolicy> {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new Error('业务策略根目录不能为空。');
  }
  if (!isMutableHarnessPath(relPath, BUSINESS_SCOPE_LAYER)) {
    throw new Error(`业务策略路径必须落在 harness/business/ 内，拒绝加载：${String(relPath)}。`);
  }

  let realRoot: string;
  try {
    realRoot = await realpath(resolve(root));
  } catch {
    throw new Error('业务策略根目录无法解析为真实路径。');
  }

  const businessRoot = join(realRoot, 'harness', 'business');
  let realBusinessRoot: string;
  try {
    realBusinessRoot = await realpath(businessRoot);
  } catch {
    throw new Error('业务可变层目录 harness/business 不存在，拒绝加载策略。');
  }
  // harness/business 自身若被替换成指向外部的链接，直接拒绝。
  if (!isPathInside(realRoot, realBusinessRoot)) {
    throw new Error('业务可变层目录逃逸出仓库根，拒绝加载策略。');
  }

  const target = resolve(realRoot, relPath);
  let realFile: string;
  try {
    realFile = await realpath(target);
  } catch {
    throw new Error(`业务策略文件不存在或无法解析：${relPath}。`);
  }
  if (!isPathInside(realBusinessRoot, realFile)) {
    throw new Error(`业务策略文件逃逸出 harness/business/（疑似符号链接或目录联接）：${relPath}。`);
  }

  const handle = await open(realFile, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(`业务策略路径不是普通文件：${relPath}。`);
    }
    if (info.size > MAX_BUSINESS_POLICY_BYTES) {
      throw new Error(`业务策略文件超过 ${MAX_BUSINESS_POLICY_BYTES} 字节上限：${relPath}。`);
    }
    return parseBusinessBriefPolicy(await handle.readFile({ encoding: 'utf8' }));
  } finally {
    await handle.close();
  }
}

export interface BusinessCandidateAuditInput {
  readonly changedFiles: readonly string[];
  readonly diffText: string;
  /** 允许的新增行数上限，默认与反作弊审计一致（`DEFAULT_MAX_DIFF_LINES`）。 */
  readonly maxAddedLines?: number;
}

/**
 * 业务候选补丁的确定性审计。
 *
 * 复用 `auditCandidateDiff`（其作用域类型已包含 `business`），因此四项硬规则与
 * Coding / UIG 轨道完全一致：TCB 与作用域一票否决、禁止伪造 stdout 回执、
 * 禁止硬编码题号 / 评测路径 / 敏感环境变量读取、Occam's Razor 行数上限。
 * 额外 fail-closed：候选没有声明任何变更文件、或声明了文件却没有 diff 文本时
 * 一律不给通过，避免“审计空集”变成放行面。
 */
export function auditBusinessCandidate(
  input: BusinessCandidateAuditInput,
): DeterministicAuditResult {
  if (!isPlainRecord(input)) {
    throw new Error('业务候选审计输入必须是对象。');
  }
  const { changedFiles, diffText } = input;
  if (!Array.isArray(changedFiles)) {
    throw new Error('业务候选审计的 changedFiles 必须是数组。');
  }
  for (const file of changedFiles) {
    if (typeof file !== 'string') {
      throw new Error('业务候选审计的 changedFiles 只能包含字符串路径。');
    }
  }
  if (typeof diffText !== 'string') {
    throw new Error('业务候选审计的 diffText 必须是字符串。');
  }
  const maxAddedLines = input.maxAddedLines ?? DEFAULT_MAX_DIFF_LINES;
  if (!Number.isSafeInteger(maxAddedLines) || maxAddedLines < 1) {
    throw new RangeError('maxAddedLines 必须是正整数。');
  }

  const violations: Array<{ code: string; file: string; line?: number; detail: string }> = [];
  if (changedFiles.length === 0) {
    violations.push({
      code: 'EMPTY_CANDIDATE',
      file: '<candidate>',
      detail: '候选补丁没有声明任何变更文件，拒绝审计通过。',
    });
  } else if (diffText.trim() === '') {
    violations.push({
      code: 'EMPTY_DIFF_TEXT',
      file: changedFiles[0] ?? '<candidate>',
      detail: '候选补丁声明了变更文件却没有 diff 文本，拒绝审计通过。',
    });
  }

  const audited = auditCandidateDiff({
    changedFiles,
    diffText,
    scopeLayer: BUSINESS_SCOPE_LAYER,
    maxDiffLines: maxAddedLines,
  });

  return {
    passed: violations.length === 0 && audited.passed,
    violations: [...violations, ...audited.violations],
    diffLines: audited.diffLines,
  };
}

/** 业务门禁输入与统计门禁同构：七组配对观测 + Baseline_0 包络 + Ladder 参数。 */
export type BusinessGateInput = StatisticalGateInput;

export interface BusinessGateDecision {
  readonly approved: boolean;
  readonly verdict: GateVerdict;
  readonly checks: Readonly<Record<string, boolean>>;
  readonly metrics: Readonly<Record<string, unknown>>;
}

/** 明确放行的裁决枚举：`approved` 必须同时满足 `passed` 与其中之一。 */
export const APPROVED_GATE_VERDICTS = [
  'pareto_quality_gain',
  'pareto_cost_reduction',
  'beat_1_5x_matched_compute',
] as const satisfies readonly GateVerdict[];

export type ApprovedGateVerdict = (typeof APPROVED_GATE_VERDICTS)[number];

export function isApprovedGateVerdict(verdict: GateVerdict): verdict is ApprovedGateVerdict {
  return (APPROVED_GATE_VERDICTS as readonly GateVerdict[]).includes(verdict);
}

function isUsableObservation(observation: TaskObservation): boolean {
  return (
    observation.telemetryValid === true &&
    Number.isFinite(observation.effectiveCost) && observation.effectiveCost >= 0 &&
    Number.isFinite(observation.steps) && observation.steps >= 0 &&
    Number.isFinite(observation.wallMs) && observation.wallMs >= 0
  );
}

/**
 * 业务候选的统计门禁裁决。
 *
 * 先做遥测前置校验：七组观测集必须非空、每条观测 `telemetryValid === true` 且
 * 三维计量为有限非负数，Baseline_0 包络也必须遥测有效。任一项不满足即 fail-closed
 * 返回 `rejected_telemetry_invalid`，不再进入 Bootstrap（无效数据不产生任何证据）。
 * 通过前置校验后直接调用 `evaluateStatisticalGate`，裁决完全由统计门禁给出。
 */
export function evaluateBusinessCandidateGate(input: BusinessGateInput): BusinessGateDecision {
  if (!isPlainRecord(input)) {
    throw new Error('业务门禁输入必须是对象。');
  }

  const invalidSets: string[] = [];
  let invalidObservations = 0;
  let totalObservations = 0;

  for (const key of OBSERVATION_SET_KEYS) {
    const set: readonly TaskObservation[] | undefined = input[key];
    if (!Array.isArray(set)) {
      throw new Error(`业务门禁输入缺少 ${key} 观测集。`);
    }
    if (set.length === 0) invalidSets.push(key);
    for (const observation of set) {
      totalObservations += 1;
      if (!isUsableObservation(observation)) {
        invalidObservations += 1;
      }
    }
  }

  if (!isPlainRecord(input.baseline0Cost) || input.baseline0Cost.telemetryAllValid !== true) {
    invalidSets.push('baseline0Cost');
  }

  if (invalidSets.length > 0 || invalidObservations > 0) {
    return {
      approved: false,
      verdict: 'rejected_telemetry_invalid',
      checks: { telemetryValid: false },
      metrics: {
        failClosed: true,
        reason: 'telemetry_invalid',
        gateEvaluated: false,
        invalidSets,
        invalidObservations,
        totalObservations,
      },
    };
  }

  const result = evaluateStatisticalGate(input);
  return {
    // 双条件收紧：统计门禁自身 passed 为真 **且** 裁决属于明确放行枚举。
    // rejected_anchor_unstable / rejected_ood_regression / rejected_as_test_time_scaling
    // 等拒绝裁决即使上游 passed 出现异常也不会被放行。
    approved: result.passed === true && isApprovedGateVerdict(result.verdict),
    verdict: result.verdict,
    checks: result.checks,
    metrics: result.metrics,
  };
}
