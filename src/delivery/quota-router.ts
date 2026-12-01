import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { QuotaTier } from './composition.ts';

/**
 * 异构模型三级配额账本与预算感知路由（Tiered Heterogeneous Swarm Step 3）。
 *
 * 面向“能力-预算倒挂”的三级梯队：
 * - `unlimited`（如 DeepSeek v4.1 Flash）：无限配额，承担前置 scout 情报蒸馏、多路并发竞标与验证自愈；
 * - `moderate`（如 GPT 6.2 Sol）：中等配额，承担多候选融合（synthesize）、主力评审与常规方案；
 * - `scarce`（如 Gemini 4 Neon）：极低配额，只承担高杠杆战略架构定案与关键 Diff 终审。
 */

export const QUOTA_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MODERATE_WINDOW_LIMIT = 60;
export const DEFAULT_SCARCE_WINDOW_LIMIT = 10;

export interface QuotaUsageRecord {
  readonly timestamp: number;
  readonly tier: QuotaTier;
  readonly model: string;
  readonly provider: string;
  readonly stage?: string;
  readonly taskId?: string;
}

export interface QuotaLedgerFile {
  readonly schemaVersion: 1;
  readonly records: readonly QuotaUsageRecord[];
}

export interface QuotaTierStatus {
  readonly tier: QuotaTier;
  readonly used: number;
  readonly limit: number | null;
  readonly remaining: number | null;
  readonly exhausted: boolean;
}

export type RoutingPolicy = 'conserve' | 'unlimited_quality';

/**
 * 解析当前配额路由策略：
 * - `conserve`（默认）：配额稀缺优先保护稀缺模型，低难度任务先快修再升档；
 * - `unlimited_quality`：无限 Token / 质量与低延迟优先，跳过快修试错，直接启动分权并发或阶梯蜂群。
 */
export function resolveRoutingPolicy(env: NodeJS.ProcessEnv = process.env): RoutingPolicy {
  const raw = env.AAP_ROUTING_POLICY?.trim().toLowerCase();
  if (raw === 'unlimited_quality' || raw === 'unlimited' || raw === 'quality') {
    return 'unlimited_quality';
  }
  return 'conserve';
}

export interface QuotaSummary {
  readonly windowMs: number;
  readonly generatedAt: string;
  readonly routingPolicy: RoutingPolicy;
  readonly tiers: Readonly<Record<QuotaTier, QuotaTierStatus>>;
}

export type TaskComplexity = 'trivial' | 'standard' | 'complex' | 'critical';

export interface TieredStrategyPlan {
  readonly complexity: TaskComplexity;
  readonly routingPolicy: RoutingPolicy;
  readonly preferredWorkflow: string;
  readonly escalationWorkflows: readonly string[];
  readonly scarceAvailable: boolean;
  readonly moderateAvailable: boolean;
  readonly degraded: boolean;
  readonly reasons: readonly string[];
}

function parsePositiveLimit(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveQuotaLedgerFile(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_QUOTA_FILE?.trim();
  if (override) return override;
  const home = env.AAP_HOME?.trim() || join(homedir(), '.aap');
  return join(home, 'quota-ledger.json');
}

function isQuotaUsageRecord(r: unknown): r is QuotaUsageRecord {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
  const obj = r as Partial<QuotaUsageRecord>;
  return typeof obj.timestamp === 'number'
    && Number.isFinite(obj.timestamp)
    && (obj.tier === 'unlimited' || obj.tier === 'moderate' || obj.tier === 'scarce')
    && typeof obj.model === 'string'
    && typeof obj.provider === 'string';
}

/**
 * 统一账本解析器（Round 4 补充 #8）：
 * - 原生解析零锁原子追加的 NDJSON（每行一条独立 JSON 记录，自动跳过空行与任何残缺/损坏行）；
 * - 向前兼容旧版单 JSON 对象 `{ schemaVersion: 1, records: [...] }`（甚至允许旧版 JSON 对象后面
 *   已由新进程直接追加了若干 NDJSON 行，按结构切分全部无损读出！）。
 */
function parseQuotaLedgerContent(rawText: string): QuotaUsageRecord[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  // 快速路径：完整旧版 JSON 对象（且后面无追加 NDJSON 行）
  if (trimmed.startsWith('{')) {
    try {
      const whole = JSON.parse(trimmed) as Partial<QuotaLedgerFile> | QuotaUsageRecord;
      if (whole && typeof whole === 'object' && Array.isArray((whole as Partial<QuotaLedgerFile>).records)) {
        return (whole as Partial<QuotaLedgerFile>).records!.filter(isQuotaUsageRecord);
      }
      if (isQuotaUsageRecord(whole)) {
        return [whole];
      }
    } catch {
      // 可能是多行 NDJSON，或「旧版多行 JSON 对象 + 尾部追加 NDJSON 行」混合态，继续走混合解析
    }
  }

  const records: QuotaUsageRecord[] = [];
  let remainder = rawText;

  // 若开头是旧版多行 pretty-printed `{ "schemaVersion": 1, "records": [...] }` 且尾部被追加了 NDJSON 行，
  // 先剥离并解析开头的顶层 JSON 对象，再逐行解析剩余 NDJSON 行，确保零丢账。
  if (trimmed.startsWith('{') && trimmed.includes('"records"')) {
    const startIdx = rawText.indexOf('{');
    let depth = 0;
    let inString = false;
    let escaped = false;
    let endIdx = -1;
    for (let i = startIdx; i < rawText.length; i += 1) {
      const ch = rawText[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
      } else if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
    }
    if (endIdx > startIdx) {
      try {
        const head = JSON.parse(rawText.slice(startIdx, endIdx + 1)) as Partial<QuotaLedgerFile> | QuotaUsageRecord;
        if (head && typeof head === 'object' && Array.isArray((head as Partial<QuotaLedgerFile>).records)) {
          for (const rec of (head as Partial<QuotaLedgerFile>).records!) {
            if (isQuotaUsageRecord(rec)) records.push(rec);
          }
          remainder = rawText.slice(endIdx + 1);
        }
      } catch {
        // 忽略开头不合法片段，交由逐行 NDJSON 解析器尽力恢复
      }
    }
  }

  for (const line of remainder.split(/\r?\n/)) {
    const item = line.trim();
    if (!item) continue;
    try {
      const parsed = JSON.parse(item) as unknown;
      if (isQuotaUsageRecord(parsed)) {
        records.push(parsed);
      } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Partial<QuotaLedgerFile>).records)) {
        for (const rec of (parsed as Partial<QuotaLedgerFile>).records!) {
          if (isQuotaUsageRecord(rec)) records.push(rec);
        }
      }
    } catch {
      // 自动跳过任何残缺或半写行，绝不拖垮账本读取
    }
  }
  return records;
}

export async function readQuotaLedger(env: NodeJS.ProcessEnv = process.env): Promise<QuotaLedgerFile> {
  const file = resolveQuotaLedgerFile(env);
  try {
    const text = await readFile(file, 'utf8');
    return { schemaVersion: 1, records: parseQuotaLedgerContent(text) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { schemaVersion: 1, records: [] };
    }
    return { schemaVersion: 1, records: [] };
  }
}

const WINDOWS_TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

async function withWindowsFsRetry(fn: () => Promise<void>): Promise<void> {
  const maxAttempts = 6;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fn();
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (attempt < maxAttempts && code && WINDOWS_TRANSIENT_FS_CODES.has(code)) {
        await delay(10 * attempt);
        continue;
      }
      throw error;
    }
  }
}

/** 零锁原子追加 NDJSON 配额记录：通过 OS 级 `O_APPEND` 消除跨进程文件锁竞态，前导+尾随换行隔离残缺尾行。 */
export async function recordQuotaUsage(
  entry: Omit<QuotaUsageRecord, 'timestamp'> & { readonly timestamp?: number },
  env: NodeJS.ProcessEnv = process.env,
): Promise<QuotaLedgerFile> {
  const file = resolveQuotaLedgerFile(env);
  await mkdir(dirname(file), { recursive: true });
  const record: QuotaUsageRecord = {
    timestamp: entry.timestamp ?? Date.now(),
    tier: entry.tier,
    model: entry.model,
    provider: entry.provider,
    ...(entry.stage ? { stage: entry.stage } : {}),
    ...(entry.taskId ? { taskId: entry.taskId } : {}),
  };
  await withWindowsFsRetry(() => appendFile(file, `\n${JSON.stringify(record)}\n`, 'utf8'));
  return readQuotaLedger(env);
}

export async function resetQuotaLedger(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const file = resolveQuotaLedgerFile(env);
  await mkdir(dirname(file), { recursive: true });
  await withWindowsFsRetry(() => writeFile(file, '', 'utf8'));
}

export function summarizeQuotaLedger(
  ledger: QuotaLedgerFile,
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
): QuotaSummary {
  const windowStart = nowMs - QUOTA_WINDOW_MS;
  const recent = ledger.records.filter(r => r.timestamp >= windowStart && r.timestamp <= nowMs + 60_000);
  const moderateLimit = parsePositiveLimit(env.AAP_QUOTA_MODERATE_LIMIT, DEFAULT_MODERATE_WINDOW_LIMIT);
  const scarceLimit = parsePositiveLimit(env.AAP_QUOTA_SCARCE_LIMIT, DEFAULT_SCARCE_WINDOW_LIMIT);

  const count = (tier: QuotaTier) => recent.filter(r => r.tier === tier).length;
  const unlimitedUsed = count('unlimited');
  const moderateUsed = count('moderate');
  const scarceUsed = count('scarce');

  return {
    windowMs: QUOTA_WINDOW_MS,
    generatedAt: new Date(nowMs).toISOString(),
    routingPolicy: resolveRoutingPolicy(env),
    tiers: {
      unlimited: {
        tier: 'unlimited',
        used: unlimitedUsed,
        limit: null,
        remaining: null,
        exhausted: false,
      },
      moderate: {
        tier: 'moderate',
        used: moderateUsed,
        limit: moderateLimit,
        remaining: Math.max(0, moderateLimit - moderateUsed),
        exhausted: moderateUsed >= moderateLimit,
      },
      scarce: {
        tier: 'scarce',
        used: scarceUsed,
        limit: scarceLimit,
        remaining: Math.max(0, scarceLimit - scarceUsed),
        exhausted: scarceUsed >= scarceLimit,
      },
    },
  };
}

export async function getQuotaSummary(
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
): Promise<QuotaSummary> {
  const ledger = await readQuotaLedger(env);
  return summarizeQuotaLedger(ledger, env, nowMs);
}

const CRITICAL_SIGNAL = /\b(tiered|tournament|crossover|synthesize|best-of-n|architecture|protocol|migration|security|concurrent)\b|阶梯蜂群|多版本|竞标|融合|最优解|最高质量|核心架构|协议变更|安全审计|并发竞态/i;
const COMPLEX_SIGNAL = /\b(refactor|feature|cross-module|end-to-end|e2e|swarm|parallel|multi-review)\b|重构|新增|设计|多模块|跨服务|端到端|完整交付|蜂群|并行评审/i;
const TRIVIAL_SIGNAL = /\b(typo|lint|format|comment|rename|hotfix|small|tweak|patch)\b|错别字|注释|小改|微调|单行|补丁|快速修复/i;

export function classifyTaskComplexity(goal: string): TaskComplexity {
  const text = goal.trim();
  if (CRITICAL_SIGNAL.test(text)) return 'critical';
  if (COMPLEX_SIGNAL.test(text)) return 'complex';
  if (TRIVIAL_SIGNAL.test(text)) return 'trivial';
  return text.length >= 160 ? 'complex' : 'standard';
}

/**
 * 基于任务复杂度、路由策略与三级配额实时水位，给出最优端到端编排与失败升档策略。
 */
export function selectTieredStrategy(
  goal: string,
  quota: QuotaSummary,
  options: { readonly routingPolicy?: RoutingPolicy } = {},
): TieredStrategyPlan {
  const complexity = classifyTaskComplexity(goal);
  const routingPolicy = options.routingPolicy ?? quota.routingPolicy ?? 'conserve';
  const scarceAvailable = routingPolicy === 'unlimited_quality' || !quota.tiers.scarce.exhausted;
  const moderateAvailable = routingPolicy === 'unlimited_quality' || !quota.tiers.moderate.exhausted;
  const reasons: string[] = [];

  if (routingPolicy === 'unlimited_quality') {
    if (complexity === 'trivial') {
      reasons.push('unlimited_quality 模式下的极简微调：先快速闭环，失败立即升档至三权分立交付。');
      return {
        complexity,
        routingPolicy,
        preferredWorkflow: 'agent.code-quick-fix.v1',
        escalationWorkflows: ['agent.separation-delivery.v1'],
        scarceAvailable,
        moderateAvailable,
        degraded: false,
        reasons,
      };
    }
    if (complexity === 'critical') {
      reasons.push('unlimited_quality 模式高复杂度任务：跳过试错，直接启动三级异构阶梯蜂群（情报蒸馏 + 3路竞标融合 + 独立终审）。');
      return {
        complexity,
        routingPolicy,
        preferredWorkflow: 'agent.tiered-swarm.v1',
        escalationWorkflows: ['agent.separation-delivery.v1'],
        scarceAvailable,
        moderateAvailable,
        degraded: false,
        reasons,
      };
    }
    reasons.push('unlimited_quality 模式：取消快修试错，直接启动三权分立交付（契约 + 开发//红队隔离并行 + 物理盲审与极简审计）。');
    return {
      complexity,
      routingPolicy,
      preferredWorkflow: 'agent.separation-delivery.v1',
      escalationWorkflows: ['agent.tiered-swarm.v1'],
      scarceAvailable,
      moderateAvailable,
      degraded: false,
      reasons,
    };
  }

  if (complexity === 'trivial') {
    reasons.push('任务为轻量局部改动，优先由无限预算模型（DeepSeek Flash）单节点闭环处理，零消耗稀缺配额。');
    return {
      complexity,
      routingPolicy,
      preferredWorkflow: 'agent.code-quick-fix.v1',
      escalationWorkflows: moderateAvailable ? ['agent.code-delivery.v1'] : [],
      scarceAvailable,
      moderateAvailable,
      degraded: false,
      reasons,
    };
  }

  if (complexity === 'critical') {
    if (scarceAvailable && moderateAvailable) {
      reasons.push('高复杂度/高质量要求且三级配额健康：启用三级异构阶梯蜂群（Flash 情报+3路竞标 -> GPT 融合 -> Gemini 战略定案与终审）。');
      return {
        complexity,
        routingPolicy,
        preferredWorkflow: 'agent.tiered-swarm.v1',
        escalationWorkflows: ['agent.swarm-delivery.v1'],
        scarceAvailable,
        moderateAvailable,
        degraded: false,
        reasons,
      };
    }
    reasons.push(
      !scarceAvailable
        ? '高复杂度任务，但稀缺高阶配额（Gemini）当前窗口已耗尽：自动降级为蜂群多视角并行评审工作流（以 Flash+GPT 为主）。'
        : '高复杂度任务，但中等配额（GPT）当前窗口已耗尽：自动降级为蜂群并行评审工作流并依赖无限预算模型兜底。',
    );
    return {
      complexity,
      routingPolicy,
      preferredWorkflow: 'agent.swarm-delivery.v1',
      escalationWorkflows: ['agent.code-delivery.v1'],
      scarceAvailable,
      moderateAvailable,
      degraded: true,
      reasons,
    };
  }

  if (complexity === 'complex') {
    if (moderateAvailable) {
      reasons.push('中等偏复杂任务：默认启用标准多阶段交付（含独立评审），失败后可自动升档至蜂群/阶梯竞标。');
      return {
        complexity,
        routingPolicy,
        preferredWorkflow: 'agent.code-delivery.v1',
        escalationWorkflows: scarceAvailable
          ? ['agent.tiered-swarm.v1', 'agent.swarm-delivery.v1']
          : ['agent.swarm-delivery.v1'],
        scarceAvailable,
        moderateAvailable,
        degraded: !scarceAvailable,
        reasons,
      };
    }
    reasons.push('中等配额（GPT）已耗尽：使用蜂群/无限预算路径执行并避免高配额消耗。');
    return {
      complexity,
      routingPolicy,
      preferredWorkflow: 'agent.swarm-delivery.v1',
      escalationWorkflows: ['agent.code-quick-fix.v1'],
      scarceAvailable,
      moderateAvailable,
      degraded: true,
      reasons,
    };
  }

  // standard
  reasons.push('常规任务：先走低成本快修/标准路径，失败时按阶梯自动升档至标准交付或三级阶梯蜂群。');
  return {
    complexity,
    routingPolicy,
    preferredWorkflow: 'agent.code-quick-fix.v1',
    escalationWorkflows: scarceAvailable
      ? ['agent.code-delivery.v1', 'agent.tiered-swarm.v1']
      : ['agent.code-delivery.v1'],
    scarceAvailable,
    moderateAvailable,
    degraded: false,
    reasons,
  };
}
