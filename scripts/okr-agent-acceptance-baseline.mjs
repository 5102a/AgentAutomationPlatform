#!/usr/bin/env node
/**
 * KR3.1 Agent 首次独立验收率（A0）Q1 离线基线与证据完整率统计器。
 *
 * 仅使用 Node 内置模块；离线、确定性、零外网、不调用付费模型、不修改仓库。
 *
 * 设计约束（复核整改版）：
 * 1. 输入 fail-closed：item34 / work 快照缺失、畸形、空数组、dispatch 未被源快照佐证、
 *    事件未覆盖、任务数不等于固定分母时，一律抛 BaselineInputError 并以非零码退出，
 *    stdout 不产出任何指标。
 * 2. 结论全部派生：任务家族映射与逐任务结论（首轮结果 / 重试 / 返工 / 超时 / 复核结论 /
 *    5 项证据布尔值）一律由源快照 item34（links + events）与 work（items）按本文档与
 *    RULES 中公开写明的确定性规则抽取；不再存在任何按任务 ID 硬编码的结论表。
 *    无法从源快照验证的字段按保守值处理（计未通过 / 计缺证）并在 limitations 与
 *    逐任务 derivationNotes 中写明原因。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const FIXED_COHORT_SIZE = 20;
export const DEFAULT_OKR_EVIDENCE_DIR = join(homedir(), '.orca', 'bots', 'aap', 'okr-evidence');
export const DEFAULT_ITEM34_PATH = join(DEFAULT_OKR_EVIDENCE_DIR, 'agent-acceptance-source-item34.json');
export const DEFAULT_WORK_PATH = join(DEFAULT_OKR_EVIDENCE_DIR, 'agent-acceptance-source-work.json');
export const DEFAULT_OUT_PATH = join(DEFAULT_OKR_EVIDENCE_DIR, 'agent-acceptance-baseline.json');

export const REQUIRED_EVIDENCE_FIELDS = Object.freeze([
  'modelReceiptConsistent',
  'executionReport',
  'commandAndExitCode',
  'independentReviewReceipt',
  'evidencePathOrHash',
]);

export const PASS_REVIEW_VERDICTS = new Set(['passed', 'unconditional_pass']);
export const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = 2;
  }
}

export class BaselineInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BaselineInputError';
    this.exitCode = 1;
  }
}

/**
 * 公开写明的确定性抽取规则（标签字典 + 正则）。规则只做「从源文本/结构中识别事实」，
 * 不包含任何按任务 ID 写死的结论。
 */
export const RULES = Object.freeze({
  /** Orca dispatch id 形态；不符合即视为畸形/合成输入。 */
  dispatchId: /^ctx_[0-9a-f]{12}$/,
  /** 任务代码：完整形态 AAP-OKR-XXX-01。 */
  codeFull: /AAP-OKR-[A-Z0-9]+(?:-[A-Z0-9]+)*/g,
  /** 任务代码：裸形态（如 RECIPE-01 / PERF-01 / CU-MAP），归一化时补 AAP-OKR- 前缀。 */
  codeBare: /(?<![A-Za-z0-9-])([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)(?![A-Za-z0-9-])/g,
  /** 提交短哈希 / 长哈希（排除紧邻下划线或连字符的 id 片段，如 worker_/task_/ctx_/UUID）。 */
  commitHash: /(?<![0-9a-fA-F_-])[0-9a-f]{7,40}(?![0-9a-fA-F_-])/g,
  /** 标题含「复核」视为复核类派单。 */
  reviewTitle: /复核/,
  /** 标题含「整改/小修/修复/补证」视为整改返工派单（不是独立复核）。 */
  reworkTitle: /整改|小修|修复|补证/,
  /** Orca 通用失败模板（provider 失败 / 未产出 worker_done）。 */
  genericFailureReport: /Worker failed on an error/,
  /** 首轮报告标题自述失败 / 基线无效 / 中止 → 首轮结果判 failed（即使 link state 为 completed）。 */
  selfDeclaredFailureSubject: /失败|非有效基线|无效基线|基线无效|中止|终止|红线|invalid baseline/i,
  /** 首轮报告正文中的窄口径「基线无效」声明。 */
  selfDeclaredFailureBody: /非有效基线|无效基线|基线无效|invalid baseline/i,
  /** 命令与真实退出码证据。 */
  exitCode: /(?:退出码|退出|exit(?:\s*code)?)\s*(?:为|是)?\s*[=:：]?\s*\d+|\bexit\s+\d+|[=＝]\s*\d+(?![\d.])/i,
  /** 模型回执正向证据（configured 与 runtime/admitted 同时成立）。 */
  receiptPositive: /回执\s*admitted|\badmitted\b|configured\s*=[^\s，,；;]{0,60}\bruntime\s*=/i,
  /** 模型回执反向证据（runtime 未暴露 / 明确缺回执）。 */
  receiptNegative: /不暴露\s*runtime|runtime\s*字段[^。；;]{0,20}(?:未|不|缺)|(?:无|未(?:记录|发现|见)|缺少)[^。；;]{0,16}(?:模型)?回执|no\s+model\s+receipt|runtime\s*=\s*missing/i,
  /** 复核结论陈述标记。 */
  reviewStatement: /复核/,
  /** 复核结论标签字典（按文本中最早出现位置判定；同位置按数组顺序优先）。 */
  verdicts: Object.freeze([
    { verdict: 'rejected', re: /不通过|未通过|拒绝|rejected/i },
    { verdict: 'conditional_pass', re: /有条件通过|条件通过|conditional|通过但有[^。]{0,60}(?:遗留|整改|要求)/i },
    { verdict: 'passed', re: /复核通过|验收通过|无条件通过|结论通过|通过|passed/i },
  ]),
  /** 执行完工陈述（用于无 dispatch id 的完工评论归属）。 */
  executionCompletion: /完成|完工|提交/,
  /** 证据路径 / sha256 证据。 */
  evidencePath: /[\w./-]+\.(?:json|md|mjs|ts|tsx|txt|log)\b|sha256\s*[:：]?\s*[0-9a-f]{64}|\bcommit\s*[:：]?\s*[0-9a-f]{7,40}/i,
  /** 任务类别标签字典（先按标题命中，标题无命中时回退到家族报告正文；按顺序命中即定类）。 */
  categories: Object.freeze([
    { category: 'design_doc_qa_audit', re: /审计|audit|设计|design|\bQA\b|映射|\bmap\b/i },
    { category: 'execution', re: /正式\s*\d+\s*分钟|正式[^，。；;]{0,12}基线|修复|缺陷|\bfix\b/i },
    { category: 'tooling', re: /基线|baseline|工具|脚本/i },
  ]),
  /** 未完工状态（计为需要补跑的尝试）。 */
  unfinishedStates: Object.freeze(['failed', 'stopped', 'timeout', 'timed_out']),
  /** 超时状态。 */
  timeoutStates: Object.freeze(['timeout', 'timed_out']),
});

function round(value, digits = 6) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function roundPercent(ratio) {
  if (!Number.isFinite(ratio)) return null;
  return round(ratio * 100, 2);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function reportText(link) {
  const subject = typeof link?.report?.subject === 'string' ? link.report.subject : '';
  const body = typeof link?.report?.body === 'string' ? link.report.body : '';
  return `${subject}\n${body}`.trim();
}

function matchAll(text, re) {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  return [...String(text ?? '').matchAll(new RegExp(re.source, flags))].map(m => m[0]);
}

/**
 * 严格 fail-closed 校验冻结输入结构与内部一致性。
 * 任何缺失 / 畸形 / 空 / 无法佐证的输入都抛 BaselineInputError。
 */
export function validateSourceSnapshots(item34, work) {
  if (!item34 || typeof item34 !== 'object' || Array.isArray(item34)) {
    throw new BaselineInputError('item34 输入缺失或不是 JSON 对象');
  }
  if (item34.ok !== true) {
    throw new BaselineInputError('item34 快照缺少 ok=true 响应信封');
  }
  const result = item34.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new BaselineInputError('item34.result 缺失或不是 JSON 对象');
  }
  const item = result.item;
  const links = item?.links;
  const events = result.events;
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new BaselineInputError('item34.result.item 缺失或不是 JSON 对象');
  }
  if (!nonEmptyString(item.uid)) {
    throw new BaselineInputError('item34.result.item.uid 缺失或为空');
  }
  if (!nonEmptyString(item.lastEventId)) {
    throw new BaselineInputError('item34.result.item.lastEventId 缺失或为空');
  }
  if (!Array.isArray(links) || links.length === 0) {
    throw new BaselineInputError('item34.result.item.links 缺失或为空数组');
  }
  if (!Array.isArray(events) || events.length === 0) {
    throw new BaselineInputError('item34.result.events 缺失或为空数组');
  }

  const nextCursor = result.nextCursor ?? null;
  if (nextCursor !== null && !nonEmptyString(nextCursor)) {
    throw new BaselineInputError('item34.result.nextCursor 畸形');
  }

  // events 结构与单调性
  const eventIds = new Set();
  let prevAt = -Infinity;
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      throw new BaselineInputError(`item34.result.events[${i}] 不是对象`);
    }
    if (!nonEmptyString(event.id)) {
      throw new BaselineInputError(`item34.result.events[${i}] 缺少有效 id`);
    }
    if (eventIds.has(event.id)) {
      throw new BaselineInputError(`item34.result.events[${i}] id 重复：${event.id}`);
    }
    eventIds.add(event.id);
    if (!nonEmptyString(event.kind)) {
      throw new BaselineInputError(`item34.result.events[${i}] 缺少有效 kind`);
    }
    if (typeof event.at !== 'number' || !Number.isFinite(event.at)) {
      throw new BaselineInputError(`item34.result.events[${i}] 缺少有效 at 时间戳`);
    }
    if (event.at < prevAt) {
      throw new BaselineInputError(`item34.result.events[${i}] 时间戳乱序（${event.id}）`);
    }
    prevAt = event.at;
    if (!event.data || typeof event.data !== 'object' || Array.isArray(event.data)) {
      throw new BaselineInputError(`item34.result.events[${i}] 缺少有效 data 对象`);
    }
  }
  if (nextCursor !== null && events[events.length - 1].id !== nextCursor) {
    throw new BaselineInputError(
      `item34 事件导出与 nextCursor 不一致：末条事件 ${events[events.length - 1].id} != nextCursor ${nextCursor}`,
    );
  }
  const eventsTruncated = Boolean(nextCursor && item.lastEventId && nextCursor !== item.lastEventId);

  // links 结构
  const linkRefs = new Set();
  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    if (!link || typeof link !== 'object' || Array.isArray(link)) {
      throw new BaselineInputError(`item34.result.item.links[${i}] 不是对象`);
    }
    if (link.kind !== 'dispatch') {
      throw new BaselineInputError(`item34.result.item.links[${i}] kind 非 dispatch`);
    }
    if (!nonEmptyString(link.ref) || !RULES.dispatchId.test(link.ref)) {
      throw new BaselineInputError(`item34.result.item.links[${i}] 缺少有效 ref（须匹配 ${RULES.dispatchId}）`);
    }
    if (linkRefs.has(link.ref)) {
      throw new BaselineInputError(`item34.result.item.links[${i}] ref 重复：${link.ref}`);
    }
    linkRefs.add(link.ref);
    if (!nonEmptyString(link.state)) {
      throw new BaselineInputError(`item34.result.item.links[${i}] 缺少有效 state`);
    }
    if (typeof link.startedAt !== 'number' || !Number.isFinite(link.startedAt)) {
      throw new BaselineInputError(`item34.result.item.links[${i}] 缺少有效 startedAt 时间戳`);
    }
    if (!nonEmptyString(link.title)) {
      throw new BaselineInputError(`item34.result.item.links[${i}] 缺少有效 title`);
    }
    if (!nonEmptyString(link.agent)) {
      throw new BaselineInputError(`item34.result.item.links[${i}] 缺少有效 agent`);
    }
    if (link.settledAt !== null && link.settledAt !== undefined) {
      if (typeof link.settledAt !== 'number' || !Number.isFinite(link.settledAt) || link.settledAt < link.startedAt) {
        throw new BaselineInputError(`item34.result.item.links[${i}] settledAt 畸形`);
      }
    }
    if (link.latest !== null && link.latest !== undefined && !RULES.dispatchId.test(String(link.latest))) {
      throw new BaselineInputError(`item34.result.item.links[${i}] latest 畸形`);
    }
    if (link.report !== null && link.report !== undefined) {
      if (typeof link.report !== 'object' || Array.isArray(link.report)) {
        throw new BaselineInputError(`item34.result.item.links[${i}] report 畸形`);
      }
    }
  }

  // work 结构
  if (!work || typeof work !== 'object' || Array.isArray(work)) {
    throw new BaselineInputError('work 输入缺失或不是 JSON 对象');
  }
  if (work.ok !== true) {
    throw new BaselineInputError('work 快照缺少 ok=true 响应信封');
  }
  const workItems = work?.result?.items;
  if (!Array.isArray(workItems) || workItems.length === 0) {
    throw new BaselineInputError('work.result.items 缺失或为空数组');
  }
  const workByDispatch = new Map();
  for (let i = 0; i < workItems.length; i += 1) {
    const w = workItems[i];
    if (!w || typeof w !== 'object' || Array.isArray(w)) {
      throw new BaselineInputError(`work.result.items[${i}] 不是对象`);
    }
    if (!nonEmptyString(w.dispatchId) || !RULES.dispatchId.test(w.dispatchId)) {
      throw new BaselineInputError(`work.result.items[${i}] 缺少有效 dispatchId`);
    }
    if (!nonEmptyString(w.state)) {
      throw new BaselineInputError(`work.result.items[${i}] 缺少有效 state`);
    }
    if (!nonEmptyString(w.title)) {
      throw new BaselineInputError(`work.result.items[${i}] 缺少有效 title`);
    }
    if (typeof w.startedAt !== 'number' || !Number.isFinite(w.startedAt)) {
      throw new BaselineInputError(`work.result.items[${i}] 缺少有效 startedAt 时间戳`);
    }
    if (workByDispatch.has(w.dispatchId)) {
      throw new BaselineInputError(`work.result.items[${i}] dispatchId 重复：${w.dispatchId}`);
    }
    workByDispatch.set(w.dispatchId, w);
  }

  // 事件引用的 dispatch 必须存在于 links 或 work（links 属于同一源快照）
  const eventLinkedDispatches = new Set();
  for (const event of events) {
    if (event.kind !== 'linked') continue;
    const raw = event.data?.links;
    if (raw === undefined || raw === null) continue;
    if (!Array.isArray(raw)) {
      throw new BaselineInputError(`事件 ${event.id} 的 data.links 畸形`);
    }
    for (const entry of raw) {
      if (typeof entry !== 'string' || !entry.startsWith('dispatch:')) continue;
      const id = entry.slice('dispatch:'.length);
      if (!RULES.dispatchId.test(id)) {
        throw new BaselineInputError(`事件 ${event.id} 引用畸形 dispatch：${id}`);
      }
      if (!linkRefs.has(id) && !workByDispatch.has(id)) {
        throw new BaselineInputError(`事件 ${event.id} 引用了不在源快照中的 dispatch：${id}`);
      }
      eventLinkedDispatches.add(id);
    }
  }

  // 每条 link 必须被事件或 work 快照佐证，且与 work 记录一致
  let eventCorroboratedLinks = 0;
  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    const inEvents = eventLinkedDispatches.has(link.ref);
    const workSelf = workByDispatch.get(link.ref);
    const workLatest = link.latest ? workByDispatch.get(String(link.latest)) : undefined;
    if (inEvents) eventCorroboratedLinks += 1;
    for (const [label, w] of [['自身', workSelf], ['latest', workLatest]]) {
      if (!w) continue;
      if (w.state !== link.state) {
        throw new BaselineInputError(
          `links[${i}] ${link.ref} 与 work ${label}记录 state 不一致：${link.state} vs ${w.state}`,
        );
      }
      if (w.startedAt !== link.startedAt) {
        throw new BaselineInputError(
          `links[${i}] ${link.ref} 与 work ${label}记录 startedAt 不一致：${link.startedAt} vs ${w.startedAt}`,
        );
      }
    }
    if (!inEvents && !workSelf && !workLatest) {
      throw new BaselineInputError(
        `links[${i}] ${link.ref} 未被任何事件或 work 记录佐证（疑似合成/未知 dispatch）`,
      );
    }
  }
  if (eventCorroboratedLinks === 0) {
    throw new BaselineInputError('item34 事件未覆盖任何 link（links 与 events 不属于同一源快照）');
  }

  return {
    item,
    links,
    events,
    workItems,
    workByDispatch,
    eventLinkedDispatches,
    eventsTruncated,
    nextCursor,
  };
}

function extractCodes(text) {
  const full = matchAll(text, RULES.codeFull);
  const bare = matchAll(text, RULES.codeBare)
    .map(t => t.replace(/^AAP-OKR-/, ''))
    .filter(t => !t.startsWith('AAP-OKR-'));
  return { full, bare };
}

function normalizeBareCode(bare) {
  return `AAP-OKR-${bare}`;
}

/**
 * 从源快照派生逻辑任务家族（替代硬编码 TASK_FAMILY_MAP）：
 * 1. 任务代码取自 link/work 标题（完整 AAP-OKR-* 优先，其次裸代码补前缀）；
 * 2. 标题无代码时，按标题中的提交短哈希回溯引用同一提交的复核派单，沿用其任务代码；
 * 3. 代码不在已知代码集合时，按唯一前缀匹配解析，无法唯一解析即 fail-closed；
 * 4. 标题含「复核」且不含「整改/小修/修复/补证」→ 独立复核类；
 * 5. 同一任务代码存在多个复核家族时，用被复核提交短哈希消歧。
 */
export function deriveTaskFamilies(item34, work) {
  const validated = validateSourceSnapshots(item34, work);
  const { links, workItems, workByDispatch } = validated;

  const titles = [
    ...links.map(l => l.title),
    ...workItems.map(w => w.title),
  ];
  const knownCodes = new Set();
  for (const title of titles) {
    for (const code of extractCodes(title).full) knownCodes.add(code);
  }

  const resolveCode = (candidate, contextLabel) => {
    if (knownCodes.has(candidate)) return candidate;
    const prefixed = [...knownCodes].filter(code => code.startsWith(candidate));
    if (prefixed.length === 1) return prefixed[0];
    throw new BaselineInputError(
      `无法从源快照唯一解析任务代码 ${candidate}（${contextLabel}）；候选：${prefixed.join(', ') || '无'}`,
    );
  };

  // 复核派单标题索引：短哈希 -> 任务代码集合
  const reviewTitleByHash = new Map();
  for (const link of links) {
    const isReview = RULES.reviewTitle.test(link.title) && !RULES.reworkTitle.test(link.title);
    if (!isReview) continue;
    const codes = extractCodes(link.title).full;
    if (codes.length === 0) continue;
    for (const hash of matchAll(link.title, RULES.commitHash)) {
      const set = reviewTitleByHash.get(hash) ?? new Set();
      set.add(resolveCode(codes[0], `复核标题 ${link.title}`));
      reviewTitleByHash.set(hash, set);
    }
  }

  const assignments = new Map();
  for (const link of links) {
    const { full, bare } = extractCodes(link.title);
    let code = null;
    let codeRule = null;
    if (full.length > 0) {
      code = resolveCode(full[0], `link ${link.ref}`);
      codeRule = 'title_code_full';
    } else if (bare.length > 0) {
      code = resolveCode(normalizeBareCode(bare[0]), `link ${link.ref}`);
      codeRule = 'title_code_bare';
    } else {
      const hashes = matchAll(link.title, RULES.commitHash);
      const candidates = new Set();
      for (const hash of hashes) {
        for (const c of reviewTitleByHash.get(hash) ?? []) candidates.add(c);
      }
      if (candidates.size !== 1) {
        throw new BaselineInputError(
          `link ${link.ref}（${link.title}）无法从源快照派生任务家族：标题无任务代码且提交引用不唯一`,
        );
      }
      code = [...candidates][0];
      codeRule = 'reviewed_commit_reference';
    }
    const isReview = RULES.reviewTitle.test(link.title) && !RULES.reworkTitle.test(link.title);
    assignments.set(link.ref, {
      code,
      codeRule,
      isReview,
      subjectHashes: matchAll(link.title, RULES.commitHash),
    });
  }

  // 家族分组：复核类按「任务代码 + 标题中的被复核提交哈希」分组，避免不同提交的复核被合并
  const families = new Map();
  for (const link of links) {
    const assign = assignments.get(link.ref);
    const baseKey = assign.isReview
      ? `REV-${assign.code.replace(/^AAP-OKR-/, '')}`
      : assign.code;
    const groupKey = assign.isReview
      ? `${baseKey}|${assign.subjectHashes[0] ?? ''}`
      : baseKey;
    const existing = families.get(groupKey);
    if (!existing) {
      families.set(groupKey, {
        familyKey: baseKey,
        baseKey,
        code: assign.code,
        isReview: assign.isReview,
        links: [link],
        subjectHashes: [...assign.subjectHashes],
        codeRules: [assign.codeRule],
      });
    } else {
      existing.links.push(link);
      existing.subjectHashes.push(...assign.subjectHashes);
      existing.codeRules.push(assign.codeRule);
    }
  }

  // 复核家族消歧：同一 baseKey 存在多个复核家族时追加被复核提交短哈希
  const baseKeyCount = new Map();
  for (const family of families.values()) {
    if (!family.isReview) continue;
    baseKeyCount.set(family.baseKey, (baseKeyCount.get(family.baseKey) ?? 0) + 1);
  }
  for (const family of families.values()) {
    if (!family.isReview) continue;
    if ((baseKeyCount.get(family.baseKey) ?? 0) < 2) continue;
    let hash = family.subjectHashes[0] ?? null;
    if (!hash) {
      for (const link of family.links) {
        const found = matchAll(reportText(link), RULES.commitHash)[0];
        if (found) {
          hash = found;
          break;
        }
      }
    }
    if (!hash) {
      throw new BaselineInputError(
        `复核家族 ${family.baseKey} 无法从源快照派生被复核提交短哈希用于消歧`,
      );
    }
    family.familyKey = `${family.baseKey}-${hash.slice(0, 7)}`;
  }

  // 家族内 dispatch 明细 + latest 续作链
  const eventFirstLinkedAt = new Map();
  for (const event of validated.events) {
    if (event.kind !== 'linked' || !Array.isArray(event.data?.links)) continue;
    for (const raw of event.data.links) {
      if (typeof raw !== 'string' || !raw.startsWith('dispatch:')) continue;
      const id = raw.slice('dispatch:'.length);
      const prev = eventFirstLinkedAt.get(id);
      if (prev === undefined || event.at < prev) eventFirstLinkedAt.set(id, event.at);
    }
  }

  const linkRefSet = new Set(links.map(l => l.ref));
  const result = [];
  for (const family of families.values()) {
    const dispatches = family.links.map(link => {
      const firstSeenAtMs = Math.min(link.startedAt, eventFirstLinkedAt.get(link.ref) ?? link.startedAt);
      const workSelf = workByDispatch.get(link.ref);
      const workLatest = link.latest ? workByDispatch.get(String(link.latest)) : undefined;
      return {
        dispatchId: link.ref,
        latestDispatchId: link.latest ?? null,
        state: link.state,
        agent: link.agent,
        startedAt: new Date(link.startedAt).toISOString(),
        settledAt: typeof link.settledAt === 'number' ? new Date(link.settledAt).toISOString() : null,
        firstSeenAtMs,
        title: link.title,
        workspace: workSelf?.workspace ?? workLatest?.workspace ?? null,
        inWorkSnapshot: Boolean(workSelf || workLatest),
        inEventSnapshot: eventFirstLinkedAt.has(link.ref),
        report: link.report ?? null,
        link,
      };
    });

    const continuations = [];
    const unresolvedContinuations = [];
    for (const d of dispatches) {
      if (!d.latestDispatchId) continue;
      if (linkRefSet.has(d.latestDispatchId)) continue;
      const w = workByDispatch.get(d.latestDispatchId);
      if (!w) {
        unresolvedContinuations.push({ fromDispatchId: d.dispatchId, dispatchId: d.latestDispatchId });
        continue;
      }
      continuations.push({
        fromDispatchId: d.dispatchId,
        dispatchId: w.dispatchId,
        title: w.title,
        state: w.state,
        agent: w.agent,
        workspace: w.workspace ?? null,
        startedAtMs: w.startedAt,
        startedAt: new Date(w.startedAt).toISOString(),
        isReviewTitle: RULES.reviewTitle.test(w.title) && !RULES.reworkTitle.test(w.title),
        isReworkTitle: RULES.reworkTitle.test(w.title),
      });
    }

    dispatches.sort((a, b) => a.firstSeenAtMs - b.firstSeenAtMs || a.dispatchId.localeCompare(b.dispatchId));
    const firstDispatch = dispatches[0];
    const category = deriveCategory(family, dispatches, continuations);

    result.push({
      familyKey: family.familyKey,
      code: family.code,
      isReview: family.isReview,
      category,
      label: deriveLabel(family, dispatches),
      firstStartedAtMs: firstDispatch.firstSeenAtMs,
      firstDispatch,
      dispatches,
      continuations,
      unresolvedContinuations,
      codeRules: [...new Set(family.codeRules)],
    });
  }

  return { families: result, validated };
}

function familyTitleText(dispatches, continuations) {
  return [
    ...dispatches.map(d => d.title),
    ...continuations.map(c => c.title),
  ].join('\n');
}

function familyCorpusText(dispatches, continuations) {
  const parts = [];
  for (const d of dispatches) {
    parts.push(d.title);
    parts.push(reportText(d.link));
  }
  for (const c of continuations) parts.push(c.title);
  return parts.join('\n');
}

function deriveCategory(family, dispatches, continuations) {
  if (family.isReview) return 'independent_review';
  for (const text of [familyTitleText(dispatches, continuations), familyCorpusText(dispatches, continuations)]) {
    for (const rule of RULES.categories) {
      if (rule.re.test(text)) return rule.category;
    }
  }
  return 'execution';
}

function deriveLabel(family, dispatches) {
  // 优先使用含完整任务代码的标题，其次首条 dispatch 标题
  const withCode = dispatches.find(d => extractCodes(d.title).full.length > 0);
  return (withCode ?? dispatches[0]).title;
}

/**
 * 从冻结快照确定性选出固定 N=20 任务集：
 * 1. 排除仅处于 working（尚未完工）的派单；
 * 2. 按派生家族归并重试链与跟进整改，锚定最早一次 dispatchId；
 * 3. 纳入全部已结算非复核类逻辑任务（按最早 startedAt、dispatchId 升序）；
 * 4. 其余名额按最早 startedAt、dispatchId 升序从独立复核类逻辑任务中补齐至 N=20，不按结果好坏挑选。
 */
export function selectFixedCohort(item34, work, { cohortSize = FIXED_COHORT_SIZE } = {}) {
  if (!Number.isInteger(cohortSize) || cohortSize <= 0) {
    throw new BaselineInputError(`cohortSize 必须为正整数，收到：${String(cohortSize)}`);
  }
  const { families, validated } = deriveTaskFamilies(item34, work);
  const { links, eventsTruncated } = validated;

  const settledFamilies = families.filter(f => f.dispatches.some(d => d.state !== 'working'));
  const excludedWorking = [];
  for (const family of families) {
    for (const d of family.dispatches) {
      if (d.state === 'working') {
        excludedWorking.push({
          dispatchId: d.dispatchId,
          title: d.title,
          state: d.state,
          reason: 'unsettled_working_dispatch',
        });
      }
    }
  }
  const settled = settledFamilies
    .map(f => ({
      ...f,
      dispatches: f.dispatches.filter(d => d.state !== 'working'),
    }))
    .map(f => ({ ...f, firstDispatch: f.dispatches[0], firstStartedAtMs: f.dispatches[0].firstSeenAtMs }));

  const sortChrono = (a, b) => a.firstStartedAtMs - b.firstStartedAtMs
    || a.firstDispatch.dispatchId.localeCompare(b.firstDispatch.dispatchId);
  const nonReviewFamilies = settled.filter(f => !f.isReview).sort(sortChrono);
  const reviewFamilies = settled.filter(f => f.isReview).sort(sortChrono);

  if (nonReviewFamilies.length + reviewFamilies.length < cohortSize) {
    throw new BaselineInputError(
      `已结算逻辑任务总数 ${nonReviewFamilies.length + reviewFamilies.length} 小于固定分母 ${cohortSize}`,
    );
  }

  const selectedNonReview = nonReviewFamilies.slice(0, cohortSize);
  const reviewQuota = Math.max(0, cohortSize - selectedNonReview.length);
  const selectedReview = reviewFamilies.slice(0, reviewQuota);
  const excludedReview = reviewFamilies.slice(reviewQuota).map(f => ({
    familyKey: f.familyKey,
    firstDispatchId: f.firstDispatch.dispatchId,
    label: f.label,
    firstStartedAt: new Date(f.firstStartedAtMs).toISOString(),
    reason: 'beyond_chronological_review_quota',
  }));

  const selected = [...selectedNonReview, ...selectedReview].sort(sortChrono);

  // 事件未截断时，入选家族必须有事件覆盖；截断时允许但必须显式标注
  for (const family of selected) {
    const covered = family.dispatches.some(d => d.inEventSnapshot);
    if (!covered && !eventsTruncated) {
      throw new BaselineInputError(
        `入选任务 ${family.familyKey} 无任何事件覆盖，且事件导出未被截断（无法确认任务真实存在）`,
      );
    }
    family.eventCoverage = covered ? 'covered' : 'uncovered_truncated_export';
  }

  return {
    selected,
    excludedWorking,
    excludedReview,
    totalSettledLinks: links.filter(l => l.state !== 'working').length,
    totalNonReviewFamilies: nonReviewFamilies.length,
    totalReviewFamilies: reviewFamilies.length,
    reviewQuota,
    eventsTruncated,
    context: {
      events: validated.events,
      workByDispatch: validated.workByDispatch,
      allFamilies: families,
    },
  };
}

/**
 * 纯函数：判定单个任务是否计入 A0（首次独立验收通过）。
 * 返工、重试、fix 轮、失败、超时、未复核均计首次未通过。
 */
export function evaluateTaskAcceptance(task) {
  if (!task || typeof task !== 'object') {
    throw new BaselineInputError('任务记录缺失或无效');
  }
  const reasons = [];
  const outcome = task.firstRoundExecutionOutcome ?? 'unknown';
  if (outcome !== 'succeeded') {
    reasons.push(`first_round_${outcome}`);
  }
  if (task.hadTimeout === true) {
    reasons.push('timeout');
  }
  if (Number(task.retryAttempts ?? 0) > 0) {
    reasons.push(`retried_${Number(task.retryAttempts)}`);
  }
  if (Number(task.reworkRounds ?? 0) > 0) {
    reasons.push(`rework_${Number(task.reworkRounds)}`);
  }
  const verdict = task.reviewVerdict ?? 'not_reviewed';
  if (!PASS_REVIEW_VERDICTS.has(verdict)) {
    reasons.push(`review_${verdict}`);
  }
  return {
    firstPassAccepted: reasons.length === 0,
    failureReasons: reasons,
  };
}

/**
 * 纯函数：检查单任务 5 项必需证据字段是否完整。
 */
export function evaluateEvidenceCompleteness(evidence) {
  if (!evidence || typeof evidence !== 'object') {
    return {
      completeCount: 0,
      totalRequired: REQUIRED_EVIDENCE_FIELDS.length,
      complete: false,
      missingFields: [...REQUIRED_EVIDENCE_FIELDS],
    };
  }
  const missingFields = [];
  for (const field of REQUIRED_EVIDENCE_FIELDS) {
    if (evidence[field] !== true) missingFields.push(field);
  }
  return {
    completeCount: REQUIRED_EVIDENCE_FIELDS.length - missingFields.length,
    totalRequired: REQUIRED_EVIDENCE_FIELDS.length,
    complete: missingFields.length === 0,
    missingFields,
  };
}

/**
 * 纯函数：计算固定分母 A0、证据完整率、类别分布及 Q3/年末目标阈值。
 * 失败、超时、未复核及缺失证据任务一律保留在分母中，禁止剔除。
 */
export function computeAcceptanceMetrics(tasks, { expectedDenominator = FIXED_COHORT_SIZE } = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new BaselineInputError('任务列表为空，分母不可为 0');
  }
  if (!Number.isInteger(expectedDenominator) || expectedDenominator <= 0) {
    throw new BaselineInputError(`expectedDenominator 必须为正整数，收到：${String(expectedDenominator)}`);
  }
  if (tasks.length !== expectedDenominator) {
    throw new BaselineInputError(`分母不符合固定口径：期望 ${expectedDenominator}，实际 ${tasks.length}`);
  }

  let a0Numerator = 0;
  let evidenceFieldsComplete = 0;
  let tasksWithCompleteEvidence = 0;
  const missingByField = Object.fromEntries(REQUIRED_EVIDENCE_FIELDS.map(field => [field, []]));
  const byCategory = {};
  const failureReasonCounts = {};

  for (const task of tasks) {
    const acceptance = evaluateTaskAcceptance(task);
    const ev = evaluateEvidenceCompleteness(task.evidence);
    if (acceptance.firstPassAccepted) a0Numerator += 1;
    else {
      for (const reason of acceptance.failureReasons) {
        const key = reason.replace(/_\d+$/, '');
        failureReasonCounts[key] = (failureReasonCounts[key] ?? 0) + 1;
      }
    }
    evidenceFieldsComplete += ev.completeCount;
    if (ev.complete) tasksWithCompleteEvidence += 1;
    for (const field of ev.missingFields) {
      missingByField[field].push(task.taskId ?? task.firstDispatchId ?? 'unknown');
    }

    const cat = task.category ?? 'unknown';
    if (!byCategory[cat]) {
      byCategory[cat] = {
        total: 0,
        firstPassAccepted: 0,
        a0Rate: 0,
        evidenceFieldsComplete: 0,
        evidenceFieldsTotal: 0,
        tasksWithCompleteEvidence: 0,
      };
    }
    byCategory[cat].total += 1;
    if (acceptance.firstPassAccepted) byCategory[cat].firstPassAccepted += 1;
    byCategory[cat].evidenceFieldsComplete += ev.completeCount;
    byCategory[cat].evidenceFieldsTotal += ev.totalRequired;
    if (ev.complete) byCategory[cat].tasksWithCompleteEvidence += 1;
  }

  for (const entry of Object.values(byCategory)) {
    entry.a0Rate = round(entry.firstPassAccepted / entry.total, 6);
    entry.a0Percent = roundPercent(entry.a0Rate);
    entry.evidenceFieldCompletenessRate = round(entry.evidenceFieldsComplete / entry.evidenceFieldsTotal, 6);
    entry.evidenceFieldCompletenessPercent = roundPercent(entry.evidenceFieldCompletenessRate);
  }

  const a0Denominator = tasks.length;
  const a0Rate = round(a0Numerator / a0Denominator, 6);
  const evidenceFieldsTotal = tasks.length * REQUIRED_EVIDENCE_FIELDS.length;
  const evidenceFieldCompletenessRate = round(evidenceFieldsComplete / evidenceFieldsTotal, 6);
  const taskEvidenceCompletenessRate = round(tasksWithCompleteEvidence / tasks.length, 6);

  return {
    a0: {
      numerator: a0Numerator,
      denominator: a0Denominator,
      rate: a0Rate,
      percent: roundPercent(a0Rate),
      formula: '首轮交付即通过独立复核且无返工/重试/失败/超时任务数 / 固定 20 任务分母',
    },
    evidenceCompleteness: {
      requiredFields: [...REQUIRED_EVIDENCE_FIELDS],
      fieldsComplete: evidenceFieldsComplete,
      fieldsTotal: evidenceFieldsTotal,
      fieldRate: evidenceFieldCompletenessRate,
      fieldPercent: roundPercent(evidenceFieldCompletenessRate),
      tasksComplete: tasksWithCompleteEvidence,
      tasksTotal: tasks.length,
      taskRate: taskEvidenceCompletenessRate,
      taskPercent: roundPercent(taskEvidenceCompletenessRate),
      meetsQ1Target100Percent: evidenceFieldsComplete === evidenceFieldsTotal,
      missingByField: Object.fromEntries(
        Object.entries(missingByField).map(([field, ids]) => [
          field,
          { count: ids.length, taskIds: ids },
        ]),
      ),
    },
    targets: {
      q3FixedMinRate: round(Math.max(0.80, a0Rate + 0.10), 6),
      q3BlindMinRate: 0.75,
      yearEndFixedMinRate: round(Math.max(0.90, a0Rate + 0.15), 6),
      yearEndBlindMinRate: 0.85,
    },
    failureReasonCounts,
    byCategory,
  };
}

function extractVerdict(text) {
  let best = null;
  for (const rule of RULES.verdicts) {
    const match = rule.re.exec(text);
    if (!match) continue;
    if (best === null || match.index < best.index) {
      best = { verdict: rule.verdict, index: match.index, token: match[0] };
    }
  }
  return best;
}

function firstDispatchIdIn(text) {
  const match = /ctx_[0-9a-f]{12}/.exec(text);
  return match ? match[0] : null;
}

/** 规则正则可能带 /g，直接 test 会受 lastIndex 影响；统一用无状态副本判定。 */
function testRule(re, text) {
  return new RegExp(re.source, re.flags.replace(/g/g, '')).test(text);
}

/** 语句级切分：只按句号与换行切分，保留分号，保证「代码 + 结论 + dispatch id」同句可判定。 */
function splitClauses(text) {
  return String(text ?? '')
    .split(/[。\n]/)
    .map(s => s.trim())
    .filter(s => s.length > 0);
}

/**
 * 从源快照派生单个任务的全部结论与证据布尔值（无任何硬编码结论）。
 */
export function deriveTaskFacts(family, context) {
  const events = context?.events ?? [];
  const first = family.firstDispatch;
  const ownReports = family.dispatches.map(d => ({ dispatchId: d.dispatchId, text: reportText(d.link) }));
  const firstReport = reportText(first.link);
  const derivationNotes = [];
  const anchors = new Set();

  // ---- 首轮执行结果 ----
  const state = first.state;
  let outcome;
  let outcomeRule;
  if (state === 'completed') {
    const subject = typeof first.link?.report?.subject === 'string' ? first.link.report.subject : '';
    const selfDeclared = RULES.selfDeclaredFailureSubject.test(subject)
      || RULES.selfDeclaredFailureBody.test(firstReport);
    if (selfDeclared) {
      outcome = 'failed';
      outcomeRule = 'completed_state_but_report_self_declares_failure';
      derivationNotes.push('首轮 link state=completed，但首轮报告标题自述失败/中止/红线，或正文声明基线无效，按 failed 计。');
    } else {
      outcome = 'succeeded';
      outcomeRule = 'first_dispatch_state_completed';
    }
  } else if (state === 'failed') {
    outcome = 'failed';
    outcomeRule = 'first_dispatch_state_failed';
  } else if (state === 'stopped') {
    outcome = 'stopped';
    outcomeRule = 'first_dispatch_state_stopped';
  } else if (RULES.timeoutStates.includes(state)) {
    outcome = 'timed_out';
    outcomeRule = 'first_dispatch_state_timeout';
  } else {
    throw new BaselineInputError(`任务 ${family.familyKey} 首轮 dispatch ${first.dispatchId} state 未知：${state}`);
  }

  const hadTimeout = RULES.timeoutStates.includes(state);

  // ---- 重试与返工 ----
  const retryAttempts = family.dispatches.filter(d => RULES.unfinishedStates.includes(d.state)).length;
  const reworkContinuations = family.continuations.filter(c => !c.isReviewTitle);
  const reworkRounds = reworkContinuations.length;
  if (family.continuations.length > reworkRounds) {
    derivationNotes.push('存在复核类续作 dispatch（增量复核），不计返工轮次。');
  }
  for (const c of family.unresolvedContinuations) {
    derivationNotes.push(`续作 dispatch ${c.dispatchId} 不在 work 快照中，无法验证，按无返工证据处理（fail-closed）。`);
  }
  if (RULES.reworkTitle.test(first.title)) {
    derivationNotes.push('快照中该家族最早可见 dispatch 本身即为整改/修复派单，原始首轮交付 dispatch 不在 item34.links 内；首轮结论按可见最早 dispatch 派生。');
  }

  // ---- 复核结论 ----
  const codeTokens = new Set([family.code, family.code.replace(/^AAP-OKR-/, '')]);
  const mentionsCode = text => [...codeTokens].some(token => text.includes(token));

  const candidates = [];
  if (!family.isReview) {
    // 候选来源 1：同任务代码、已完工的复核类 dispatch 报告
    for (const other of context?.allFamilies ?? []) {
      if (!other.isReview || other.code !== family.code) continue;
      for (const d of other.dispatches) {
        if (d.state !== 'completed') continue;
        const text = reportText(d.link);
        const hit = extractVerdict(text);
        if (!hit) continue;
        candidates.push({
          ts: d.link.settledAt ?? d.link.startedAt,
          dispatchId: d.dispatchId,
          verdict: hit.verdict,
          text,
          source: `review_dispatch_report:${d.dispatchId}`,
        });
      }
    }
  }
  // 候选来源 2：事件评论中「同时提及任务代码 + 复核标记 + 可抽取结论」的语句
  for (const event of events) {
    if (event.kind !== 'commented') continue;
    const text = typeof event.data?.text === 'string' ? event.data.text : '';
    if (!text) continue;
    for (const clause of splitClauses(text)) {
      if (!mentionsCode(clause)) continue;
      // 映射 / 汇总类语句（箭头串联多个 dispatch）不是复核结论陈述
      if (clause.includes('->') || clause.includes('→')) continue;
      const reviewMatch = RULES.reviewStatement.exec(clause);
      if (!reviewMatch) continue;
      const hit = extractVerdict(clause);
      if (!hit) continue;
      const idMatch = /ctx_[0-9a-f]{12}/.exec(clause);
      // 复核结论陈述的复核 dispatch id 必须位于复核标记之后；先出现 id 的多主题语句丢弃
      if (idMatch && idMatch.index < reviewMatch.index) continue;
      candidates.push({
        ts: event.at,
        dispatchId: idMatch ? idMatch[0] : null,
        verdict: hit.verdict,
        text: clause,
        source: `event_comment:${event.id}`,
      });
    }
  }
  candidates.sort((a, b) => a.ts - b.ts || String(a.source).localeCompare(String(b.source)));

  // 同一复核 dispatch 可能同时出现在报告与评论中：按 dispatchId 去重，保留最早一条结论
  const reviewCandidates = [];
  const seenReviewIds = new Set();
  for (const candidate of candidates) {
    if (candidate.dispatchId) {
      if (seenReviewIds.has(candidate.dispatchId)) continue;
      seenReviewIds.add(candidate.dispatchId);
    }
    reviewCandidates.push(candidate);
  }

  let reviewVerdict;
  let reviewDispatchId = null;
  let followUpReviewDispatchId = null;
  if (family.isReview) {
    // 复核类任务需要针对其自身的二次独立复核（meta-review）回执
    const ownIds = new Set(family.dispatches.map(d => d.dispatchId));
    const meta = reviewCandidates.find(c => {
      const id = c.dispatchId;
      return id && !ownIds.has(id) && family.dispatches.some(d => c.text.includes(d.dispatchId));
    });
    if (meta) {
      reviewVerdict = meta.verdict;
      reviewDispatchId = meta.dispatchId;
      anchors.add(meta.source);
    } else {
      reviewVerdict = 'not_independently_reviewed';
      derivationNotes.push('源快照中不存在针对该复核任务自身的二次独立复核（meta-review）回执，按未复核计。');
    }
  } else if (reviewCandidates.length === 0) {
    reviewVerdict = 'not_reviewed';
    derivationNotes.push('源快照中未找到该任务的独立复核结论，按未复核计（fail-closed）。');
  } else {
    const firstReview = reviewCandidates[0];
    reviewVerdict = firstReview.verdict;
    reviewDispatchId = firstReview.dispatchId;
    anchors.add(firstReview.source);
    const second = reviewCandidates.find(c => c.dispatchId && c.dispatchId !== reviewDispatchId);
    if (second) {
      followUpReviewDispatchId = second.dispatchId;
      anchors.add(second.source);
    }
  }

  // ---- 证据布尔值 ----
  const executionReport = state === 'completed'
    && firstReport.length > 0
    && !RULES.genericFailureReport.test(firstReport);
  const commandAndExitCode = executionReport && RULES.exitCode.test(firstReport);

  const evidencePathOrHash = ownReports.some(
    r => testRule(RULES.commitHash, r.text) || RULES.evidencePath.test(r.text),
  );

  // 模型回执：仅采信首轮 dispatch 自身报告 + 明确指向首轮 dispatch 的评论语句
  // + 提及本任务代码且为完工陈述（不含复核标记）的无 dispatch id 语句
  const receiptCorpus = [];
  if (state === 'completed') receiptCorpus.push(...splitClauses(firstReport));
  for (const event of events) {
    if (event.kind !== 'commented') continue;
    const text = typeof event.data?.text === 'string' ? event.data.text : '';
    if (!text) continue;
    for (const clause of splitClauses(text)) {
      const id = firstDispatchIdIn(clause);
      if (id === first.dispatchId) {
        receiptCorpus.push(clause);
        continue;
      }
      if (!id && mentionsCode(clause) && RULES.executionCompletion.test(clause) && !RULES.reviewStatement.test(clause)) {
        receiptCorpus.push(clause);
      }
    }
  }
  const receiptText = receiptCorpus.join('\n');
  const receiptPositive = RULES.receiptPositive.test(receiptText);
  const receiptNegative = RULES.receiptNegative.test(receiptText);
  const modelReceiptConsistent = receiptPositive && !receiptNegative;

  const independentReviewReceipt = family.isReview
    ? reviewVerdict !== 'not_independently_reviewed'
    : reviewCandidates.length > 0 && Boolean(reviewDispatchId);

  const evidence = {
    modelReceiptConsistent,
    executionReport,
    commandAndExitCode,
    independentReviewReceipt,
    evidencePathOrHash,
  };

  const missingEvidenceNotes = {};
  if (!modelReceiptConsistent) {
    missingEvidenceNotes.modelReceiptConsistent = receiptNegative
      ? '首轮证据文本明确指出 runtime 未暴露或缺少模型回执。'
      : '首轮证据文本中未找到 configured 与 runtime/admitted 同时成立的模型回执。';
  }
  if (!executionReport) {
    missingEvidenceNotes.executionReport = state === 'completed'
      ? '首轮报告为空或为 Orca 通用失败模板。'
      : `首轮 dispatch state=${state}，未产出可归因的首轮执行报告（links 文本可能为后续重试回填）。`;
  }
  if (!commandAndExitCode) {
    missingEvidenceNotes.commandAndExitCode = executionReport
      ? '首轮报告未包含可核验的命令与真实退出码。'
      : '首轮无有效执行报告，因而无命令与真实退出码。';
  }
  if (!independentReviewReceipt) {
    missingEvidenceNotes.independentReviewReceipt = family.isReview
      ? '复核类任务缺少二次独立复核（meta-review）回执。'
      : '源快照中未找到该任务的独立复核回执。';
  }
  if (!evidencePathOrHash) {
    missingEvidenceNotes.evidencePathOrHash = '家族自身 dispatch 报告中未找到提交哈希、证据路径或 sha256。';
  }

  const modelReceipt = {
    verified: modelReceiptConsistent,
    positiveToken: receiptPositive ? (receiptText.match(RULES.receiptPositive)?.[0] ?? null) : null,
    negativeToken: receiptNegative ? (receiptText.match(RULES.receiptNegative)?.[0] ?? null) : null,
  };
  const commandsAndExitCodes = executionReport
    ? [...new Set(matchAll(firstReport, RULES.exitCode))].slice(0, 12)
    : [];
  const evidencePaths = [...new Set([
    ...ownReports.flatMap(r => matchAll(r.text, RULES.commitHash)),
    ...ownReports.flatMap(r => matchAll(r.text, /[\w./-]+\.(?:json|md|mjs|ts|tsx|txt|log)\b/g)),
  ])].slice(0, 12);

  return {
    firstRoundExecutionOutcome: outcome,
    outcomeRule,
    reviewVerdict,
    reviewDispatchId,
    followUpReviewDispatchId,
    reworkRounds,
    retryAttempts,
    hadTimeout,
    modelReceipt,
    commandsAndExitCodes,
    evidencePaths,
    eventAnchors: [...anchors].sort(),
    evidence,
    missingEvidenceNotes,
    derivationNotes,
    classificationReason: buildClassificationReason({
      family,
      outcome,
      outcomeRule,
      reviewVerdict,
      reviewDispatchId,
      retryAttempts,
      reworkRounds,
    }),
  };
}

function buildClassificationReason({ family, outcome, outcomeRule, reviewVerdict, reviewDispatchId, retryAttempts, reworkRounds }) {
  const parts = [
    `家族 ${family.familyKey} 由标题任务代码派生（规则：${family.codeRules.join('/')}）`,
    `首轮 dispatch ${family.firstDispatch.dispatchId} state=${family.firstDispatch.state} → ${outcome}（${outcomeRule}）`,
  ];
  if (retryAttempts > 0) parts.push(`家族内未完工 dispatch ${retryAttempts} 次 → 重试计 ${retryAttempts}`);
  if (reworkRounds > 0) parts.push(`存在 ${reworkRounds} 次可验证整改续作 → 返工计 ${reworkRounds}`);
  parts.push(
    reviewDispatchId
      ? `复核结论 ${reviewVerdict}（来源 dispatch ${reviewDispatchId}）`
      : `复核结论 ${reviewVerdict}（源快照无可归因复核回执）`,
  );
  return parts.join('；');
}

function getGitMetadata(repoRoot = DEFAULT_ROOT) {
  const readGit = args => {
    try {
      return execFileSync('git', args, {
        cwd: repoRoot,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null;
    } catch {
      return null;
    }
  };
  return {
    commit: readGit(['rev-parse', 'HEAD']),
    branch: readGit(['rev-parse', '--abbrev-ref', 'HEAD']),
    dirty: Boolean(readGit(['status', '--porcelain'])),
  };
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function buildBaselineReport({
  item34,
  work,
  sourceMeta = {},
  repoMeta = null,
  generatedAt = new Date().toISOString(),
  command = 'node scripts/okr-agent-acceptance-baseline.mjs',
  cohortSize = FIXED_COHORT_SIZE,
} = {}) {
  const selection = selectFixedCohort(item34, work, { cohortSize });
  const item = item34.result.item;
  const events = item34.result.events;
  const nextCursor = item34.result.nextCursor ?? null;
  const lastEventId = item.lastEventId ?? null;
  const eventsTruncated = Boolean(nextCursor && lastEventId && nextCursor !== lastEventId);

  const tasks = selection.selected.map((family, index) => {
    const facts = deriveTaskFacts(family, selection.context);
    const acceptance = evaluateTaskAcceptance(facts);
    const evidenceCheck = evaluateEvidenceCompleteness(facts.evidence);
    const latestDispatch = family.dispatches[family.dispatches.length - 1];
    return {
      index: index + 1,
      taskId: family.familyKey,
      taskCode: family.code,
      label: family.label,
      category: family.category,
      firstDispatchId: family.firstDispatch.dispatchId,
      allDispatchIds: family.dispatches.map(d => d.dispatchId),
      continuationDispatchIds: family.continuations.map(c => c.dispatchId),
      latestDispatchId: latestDispatch?.latestDispatchId ?? latestDispatch?.dispatchId ?? null,
      agent: family.firstDispatch.agent,
      workspace: family.firstDispatch.workspace,
      firstStartedAt: new Date(family.firstStartedAtMs).toISOString(),
      firstRoundStateRaw: family.firstDispatch.state,
      firstRoundExecutionOutcome: facts.firstRoundExecutionOutcome,
      outcomeRule: facts.outcomeRule,
      reviewVerdict: facts.reviewVerdict,
      reviewDispatchId: facts.reviewDispatchId ?? null,
      followUpReviewDispatchId: facts.followUpReviewDispatchId ?? null,
      reworkRounds: facts.reworkRounds,
      retryAttempts: facts.retryAttempts,
      hadTimeout: facts.hadTimeout,
      firstPassAccepted: acceptance.firstPassAccepted,
      failureReasons: acceptance.failureReasons,
      modelReceipt: facts.modelReceipt,
      commandsAndExitCodes: facts.commandsAndExitCodes,
      evidencePaths: facts.evidencePaths,
      eventAnchors: facts.eventAnchors,
      evidence: facts.evidence,
      evidenceCheck,
      missingEvidenceNotes: facts.missingEvidenceNotes,
      derivationNotes: facts.derivationNotes,
      classificationReason: facts.classificationReason,
      inWorkSnapshot: family.firstDispatch.inWorkSnapshot,
      eventCoverage: family.eventCoverage,
      familyCodeRules: family.codeRules,
    };
  });

  const metrics = computeAcceptanceMetrics(tasks, { expectedDenominator: cohortSize });
  const nonReviewTasks = tasks.filter(t => t.category !== 'independent_review');
  const nonReviewAccepted = nonReviewTasks.filter(t => t.firstPassAccepted).length;
  const reviewTasksCompletedFirstTry = tasks.filter(
    t => t.category === 'independent_review' && t.firstRoundExecutionOutcome === 'succeeded' && t.retryAttempts === 0,
  ).length;

  return {
    schemaVersion: 2,
    kind: 'okr-agent-acceptance-baseline',
    kr: 'KR3.1',
    generatedAt,
    command,
    git: repoMeta ?? getGitMetadata(),
    sources: sourceMeta,
    derivationPolicy: {
      failClosed: '输入缺失/畸形/空/无法佐证/任务数不等于固定分母时非零退出且不产出指标。',
      familyMapping: '由 link/work 标题任务代码派生；无代码时按被复核提交短哈希回溯；无法唯一解析即 fail-closed。',
      outcome: '首轮 dispatch state 映射；state=completed 但报告自述失败/基线无效时判 failed。',
      retry: '家族内 state ∈ {failed,stopped,timeout,timed_out} 的 dispatch 计数。',
      rework: '家族内可验证（存在于 work 快照）且非复核类标题的 latest 续作 dispatch 计数。',
      review: '复核结论取自「同任务代码的已完成复核 dispatch 报告」与「提及该任务代码且含复核结论的事件评论」，按时间取最早；复核类任务需 meta-review。',
      evidence: {
        modelReceiptConsistent: '首轮 dispatch 自身报告 + 明确指向首轮 dispatch 的评论中同时存在 configured 与 runtime/admitted 正向回执且无反向声明。',
        executionReport: '首轮 dispatch state=completed 且报告非空、非 Orca 通用失败模板。',
        commandAndExitCode: 'executionReport 成立且首轮报告含可核验退出码。',
        independentReviewReceipt: '存在可归因的独立复核 dispatch 与结论（复核类任务需 meta-review）。',
        evidencePathOrHash: '家族自身 dispatch 报告含提交哈希、证据路径或 sha256。',
      },
      unverifiableHandling: '无法从源快照验证的字段一律取保守值（未通过 / 缺证）并在 derivationNotes 与 limitations 写明。',
    },
    selectionRule: {
      cohortSize,
      excludeStates: ['working'],
      dedupeBy: 'logical_task_family_derived_from_source_titles',
      rule: '纳入全部已结算的非复核类逻辑任务，再按最早 startedAt/dispatchId 升序纳入独立复核类逻辑任务补齐至 20 个；禁止按验收好坏挑选。',
      totalSettledLinksInItem34: selection.totalSettledLinks,
      totalNonReviewFamilies: selection.totalNonReviewFamilies,
      totalReviewFamilies: selection.totalReviewFamilies,
      reviewQuotaUsed: selection.reviewQuota,
      excludedWorkingDispatches: selection.excludedWorking,
      excludedReviewFamilies: selection.excludedReview,
    },
    metrics,
    sensitivityNotes: {
      nonReviewSubset: {
        accepted: nonReviewAccepted,
        total: nonReviewTasks.length,
        rate: nonReviewTasks.length > 0 ? round(nonReviewAccepted / nonReviewTasks.length, 6) : null,
        percent: nonReviewTasks.length > 0 ? roundPercent(nonReviewAccepted / nonReviewTasks.length) : null,
        note: '仅作参考：若剔除复核类任务只看非复核任务。正式 A0 仍以固定 20 任务为准。',
      },
      ifSingleRoundReviewsSelfAccepted: {
        accepted: metrics.a0.numerator + reviewTasksCompletedFirstTry,
        total: tasks.length,
        rate: round((metrics.a0.numerator + reviewTasksCompletedFirstTry) / tasks.length, 6),
        percent: roundPercent((metrics.a0.numerator + reviewTasksCompletedFirstTry) / tasks.length),
        note: `仅作上界敏感性参考：若将 ${reviewTasksCompletedFirstTry} 个首试完成的复核任务视为无需二次复核，则 +${reviewTasksCompletedFirstTry}。正式 A0 仍按严格口径（未复核计未通过）。`,
      },
    },
    dataQuality: {
      eventsExportedCount: events.length,
      eventsFirstId: events[0]?.id ?? null,
      eventsLastId: events[events.length - 1]?.id ?? null,
      itemLastEventId: lastEventId,
      eventsNextCursor: nextCursor,
      eventsTruncated,
      truncationImpact: eventsTruncated
        ? `item34 仅导出了前 ${events.length} 条事件（${events[0]?.id}..${events[events.length - 1]?.id}），缺失 ${nextCursor} 之后至 ${lastEventId} 的事件正文；未覆盖事件的任务仅能由 links/work 报告派生，且已在 eventCoverage 标注。`
        : null,
      knownSnapshotQuirks: [
        'Orca 在同一 task 重试或同会话续作时，会将后期成功/最新报告回填到早期 failed/stopped dispatch 的 links[].report；派生规则一律以首轮 dispatch state 为准，不以回填报告洗白首试。',
        'item34.links 存在条目复用（同一 dispatch id 先后承载不同任务），因此复核结论优先取事件评论中的显式陈述。',
        'work 快照含未关联至 item34.links 的 dispatch（未纳入本基线分母）。',
      ],
    },
    limitations: [
      '本基线为基于 2026-12-19/20 历史 dispatch 与复核记录的回溯统计（retrospective baseline），不等同于前瞻性盲测。',
      'Q3/年末要求的 20 题盲测尚未执行，当前无盲测数据。',
      'item34 事件导出被截断，未覆盖事件的任务只能依据 links/work 报告派生，模型回执等字段按 fail-closed 保守处理。',
      '部分家族在快照中最早可见 dispatch 本身即为整改/修复派单（原始首轮交付 dispatch 不在 item34.links 内），其首轮结论按可见最早 dispatch 派生并已在 derivationNotes 标注。',
      '严格口径下独立复核类任务本身缺乏二次独立复核（meta-review）回执，已单列敏感性参考。',
    ],
    tasks,
  };
}

export function runSelfTest() {
  const results = [];
  const check = (name, fn) => {
    try {
      fn();
      results.push({ name, passed: true });
    } catch (error) {
      results.push({ name, passed: false, error: String(error?.message ?? error) });
    }
  };

  check('rework_counts_as_first_pass_failure', () => {
    const r = evaluateTaskAcceptance({
      firstRoundExecutionOutcome: 'succeeded',
      reviewVerdict: 'passed',
      reworkRounds: 1,
      retryAttempts: 0,
      hadTimeout: false,
    });
    if (r.firstPassAccepted !== false) throw new Error('expected rework to fail first-pass');
  });

  check('retry_counts_as_first_pass_failure', () => {
    const r = evaluateTaskAcceptance({
      firstRoundExecutionOutcome: 'succeeded',
      reviewVerdict: 'passed',
      reworkRounds: 0,
      retryAttempts: 1,
      hadTimeout: false,
    });
    if (r.firstPassAccepted !== false) throw new Error('expected retry to fail first-pass');
  });

  check('failure_and_timeout_stay_in_denominator', () => {
    const sample = [
      { taskId: 't1', category: 'execution', firstRoundExecutionOutcome: 'succeeded', reviewVerdict: 'passed', reworkRounds: 0, retryAttempts: 0, hadTimeout: false, evidence: Object.fromEntries(REQUIRED_EVIDENCE_FIELDS.map(k => [k, true])) },
      { taskId: 't2', category: 'execution', firstRoundExecutionOutcome: 'failed', reviewVerdict: 'not_reviewed', reworkRounds: 0, retryAttempts: 0, hadTimeout: false, evidence: Object.fromEntries(REQUIRED_EVIDENCE_FIELDS.map(k => [k, false])) },
      { taskId: 't3', category: 'tooling', firstRoundExecutionOutcome: 'timed_out', reviewVerdict: 'not_reviewed', reworkRounds: 0, retryAttempts: 0, hadTimeout: true, evidence: Object.fromEntries(REQUIRED_EVIDENCE_FIELDS.map(k => [k, false])) },
      { taskId: 't4', category: 'tooling', firstRoundExecutionOutcome: 'succeeded', reviewVerdict: 'not_reviewed', reworkRounds: 0, retryAttempts: 0, hadTimeout: false, evidence: Object.fromEntries(REQUIRED_EVIDENCE_FIELDS.map(k => [k, true])) },
    ];
    const m = computeAcceptanceMetrics(sample, { expectedDenominator: 4 });
    if (m.a0.denominator !== 4 || m.a0.numerator !== 1 || m.a0.rate !== 0.25) {
      throw new Error(`unexpected metrics: ${JSON.stringify(m.a0)}`);
    }
    if (m.evidenceCompleteness.fieldsComplete !== 10 || m.evidenceCompleteness.fieldsTotal !== 20) {
      throw new Error(`unexpected evidence completeness: ${JSON.stringify(m.evidenceCompleteness)}`);
    }
  });

  check('empty_and_malformed_inputs_fail_closed', () => {
    let threwEmpty = false;
    try {
      computeAcceptanceMetrics([], { expectedDenominator: 20 });
    } catch {
      threwEmpty = true;
    }
    if (!threwEmpty) throw new Error('expected empty task list to throw');

    let threwBadSource = false;
    try {
      validateSourceSnapshots({}, {});
    } catch {
      threwBadSource = true;
    }
    if (!threwBadSource) throw new Error('expected malformed snapshot to throw');
  });

  check('empty_events_and_work_items_fail_closed', () => {
    const baseLink = {
      kind: 'dispatch',
      ref: 'ctx_000000000001',
      state: 'completed',
      startedAt: 1000,
      title: 'AAP-OKR-SELFTEST-01 自检任务',
      agent: 'codex',
      report: { subject: 'ok', body: 'commit 1234567 exit 0' },
    };
    const item34 = {
      ok: true,
      result: {
        item: { uid: 'u', lastEventId: 'e2', links: [baseLink] },
        events: [{ id: 'e1', kind: 'linked', at: 900, data: { links: ['dispatch:ctx_000000000001'] } }],
        nextCursor: 'e1',
      },
    };
    const work = {
      ok: true,
      result: { items: [{ dispatchId: 'ctx_000000000001', state: 'completed', title: baseLink.title, startedAt: 1000, workspace: 'w' }] },
    };
    // 基线输入应通过校验
    validateSourceSnapshots(item34, work);
    const emptyEvents = { ...item34, result: { ...item34.result, events: [] } };
    let threw = false;
    try {
      validateSourceSnapshots(emptyEvents, work);
    } catch {
      threw = true;
    }
    if (!threw) throw new Error('expected empty events to throw');
    const emptyWork = { ok: true, result: { items: [] } };
    threw = false;
    try {
      validateSourceSnapshots(item34, emptyWork);
    } catch {
      threw = true;
    }
    if (!threw) throw new Error('expected empty work items to throw');
    const unknownLink = {
      ...item34,
      result: {
        ...item34.result,
        item: { ...item34.result.item, links: [{ ...baseLink, ref: 'ctx_000000000002' }] },
      },
    };
    threw = false;
    try {
      validateSourceSnapshots(unknownLink, { ok: true, result: { items: [] } });
    } catch {
      threw = true;
    }
    if (!threw) throw new Error('expected uncorroborated link to throw');
  });

  check('missing_evidence_fields_detected', () => {
    const ev = evaluateEvidenceCompleteness({
      modelReceiptConsistent: false,
      executionReport: true,
      commandAndExitCode: true,
      independentReviewReceipt: false,
      evidencePathOrHash: true,
    });
    if (ev.complete !== false || ev.completeCount !== 3 || ev.missingFields.length !== 2) {
      throw new Error(`unexpected evidence check: ${JSON.stringify(ev)}`);
    }
  });

  check('verdict_dictionary_precedence', () => {
    const rejected = extractVerdict('独立复核结论：判定不通过，需返工');
    if (rejected?.verdict !== 'rejected') throw new Error(`expected rejected, got ${rejected?.verdict}`);
    const conditional = extractVerdict('独立复核结果：有条件通过，0 阻塞回归');
    if (conditional?.verdict !== 'conditional_pass') throw new Error(`expected conditional_pass, got ${conditional?.verdict}`);
    const passed = extractVerdict('只读复核通过：门禁变更');
    if (passed?.verdict !== 'passed') throw new Error(`expected passed, got ${passed?.verdict}`);
  });

  const failed = results.filter(r => !r.passed);
  return {
    ok: failed.length === 0,
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    results,
  };
}

export function parseArgs(argv) {
  const options = {
    json: false,
    out: null,
    selfTest: false,
    item34Path: DEFAULT_ITEM34_PATH,
    workPath: DEFAULT_WORK_PATH,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--self-test') {
      options.selfTest = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--out' || arg === '--output') {
      const value = argv[++i];
      if (!value) throw new UsageError(`${arg} 需要路径参数`);
      options.out = value;
    } else if (arg.startsWith('--out=')) {
      const value = arg.slice('--out='.length);
      if (!value) throw new UsageError('--out 需要路径参数');
      options.out = value;
    } else if (arg.startsWith('--output=')) {
      const value = arg.slice('--output='.length);
      if (!value) throw new UsageError('--output 需要路径参数');
      options.out = value;
    } else if (arg === '--item34') {
      const value = argv[++i];
      if (!value) throw new UsageError('--item34 需要路径参数');
      options.item34Path = value;
    } else if (arg.startsWith('--item34=')) {
      const value = arg.slice('--item34='.length);
      if (!value) throw new UsageError('--item34 需要路径参数');
      options.item34Path = value;
    } else if (arg === '--work') {
      const value = argv[++i];
      if (!value) throw new UsageError('--work 需要路径参数');
      options.workPath = value;
    } else if (arg.startsWith('--work=')) {
      const value = arg.slice('--work='.length);
      if (!value) throw new UsageError('--work 需要路径参数');
      options.workPath = value;
    } else {
      throw new UsageError(`未知参数：${arg}`);
    }
  }
  return options;
}

function formatTextReport(report) {
  const { a0, evidenceCompleteness, targets, byCategory } = report.metrics;
  const lines = [
    `KR3.1 Agent 首次独立验收率 Q1 基线（固定 ${a0.denominator} 任务）`,
    `生成时间: ${report.generatedAt}`,
    `Git: ${report.git?.branch ?? 'unknown'} @ ${report.git?.commit ?? 'unknown'} (dirty=${report.git?.dirty ?? 'unknown'})`,
    `A0: ${a0.numerator}/${a0.denominator} = ${a0.percent}% (${a0.rate})`,
    `证据字段完整率: ${evidenceCompleteness.fieldsComplete}/${evidenceCompleteness.fieldsTotal} = ${evidenceCompleteness.fieldPercent}% (Q1 100% 达标: ${evidenceCompleteness.meetsQ1Target100Percent})`,
    `全字段完整任务数: ${evidenceCompleteness.tasksComplete}/${evidenceCompleteness.tasksTotal} = ${evidenceCompleteness.taskPercent}%`,
    `Q3 目标: 固定集 >= ${roundPercent(targets.q3FixedMinRate)}%, 盲测 >= ${roundPercent(targets.q3BlindMinRate)}%`,
    `年末目标: 固定集 >= ${roundPercent(targets.yearEndFixedMinRate)}%, 盲测 >= ${roundPercent(targets.yearEndBlindMinRate)}%`,
    '缺失证据字段:',
    ...Object.entries(evidenceCompleteness.missingByField).map(
      ([field, info]) => `  - ${field}: ${info.count}/${a0.denominator} 缺失`,
    ),
    '分类统计:',
    ...Object.entries(byCategory).map(
      ([cat, info]) => `  - ${cat}: A0 ${info.firstPassAccepted}/${info.total} (${info.a0Percent}%), 证据字段 ${info.evidenceFieldsComplete}/${info.evidenceFieldsTotal} (${info.evidenceFieldCompletenessPercent}%)`,
    ),
  ];
  return lines.join('\n');
}

function printHelp() {
  console.log([
    '用法: node scripts/okr-agent-acceptance-baseline.mjs [选项]',
    '',
    '选项:',
    '  --json              输出结构化 JSON 到 stdout',
    '  --out <path>        将 JSON 报告写入指定路径（自动创建父目录）',
    '  --self-test         运行离线纯函数自检并退出',
    '  --item34 <path>     覆盖 item34 冻结 JSON 路径',
    '  --work <path>       覆盖 work list 冻结 JSON 路径',
    '  --help, -h          显示帮助信息',
  ].join('\n'));
}

async function readJsonFile(path, label) {
  let buf;
  try {
    buf = await readFile(path);
  } catch (error) {
    throw new BaselineInputError(`无法读取 ${label} 文件（${path}）：${error?.message ?? error}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch (error) {
    throw new BaselineInputError(`${label} 不是合法 JSON（${path}）：${error?.message ?? error}`);
  }
  return {
    parsed,
    meta: {
      path: resolve(path),
      bytes: buf.length,
      sha256: sha256Hex(buf),
    },
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return 0;
  }
  if (options.selfTest) {
    const result = runSelfTest();
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`self-test: ${result.passed}/${result.total} passed (ok=${result.ok})`);
    return result.ok ? 0 : 1;
  }

  const [item34File, workFile] = await Promise.all([
    readJsonFile(options.item34Path, 'item34'),
    readJsonFile(options.workPath, 'work'),
  ]);

  const commandParts = ['node', 'scripts/okr-agent-acceptance-baseline.mjs', ...process.argv.slice(2)];
  const report = buildBaselineReport({
    item34: item34File.parsed,
    work: workFile.parsed,
    sourceMeta: {
      item34: item34File.meta,
      work: workFile.meta,
    },
    command: commandParts.join(' '),
  });

  const serialized = JSON.stringify(report, null, 2);
  if (options.out) {
    const outPath = resolve(options.out);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, `${serialized}\n`, 'utf8');
  }
  if (options.json) {
    console.log(serialized);
  } else {
    console.log(formatTextReport(report));
    if (options.out) console.log(`已写入: ${resolve(options.out)}`);
  }
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`[okr-agent-acceptance-baseline] ${error?.message ?? error}`);
    process.exitCode = typeof error?.exitCode === 'number' ? error.exitCode : 1;
  }
}
