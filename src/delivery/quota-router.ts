import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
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

export interface QuotaSummary {
  readonly windowMs: number;
  readonly generatedAt: string;
  readonly tiers: Readonly<Record<QuotaTier, QuotaTierStatus>>;
}

export type TaskComplexity = 'trivial' | 'standard' | 'complex' | 'critical';

export interface TieredStrategyPlan {
  readonly complexity: TaskComplexity;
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

export async function readQuotaLedger(env: NodeJS.ProcessEnv = process.env): Promise<QuotaLedgerFile> {
  const file = resolveQuotaLedgerFile(env);
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as Partial<QuotaLedgerFile>;
    const records = Array.isArray(raw.records)
      ? raw.records.filter((r): r is QuotaUsageRecord =>
        Boolean(r)
        && typeof r === 'object'
        && typeof r.timestamp === 'number'
        && Number.isFinite(r.timestamp)
        && (r.tier === 'unlimited' || r.tier === 'moderate' || r.tier === 'scarce')
        && typeof r.model === 'string'
        && typeof r.provider === 'string')
      : [];
    return { schemaVersion: 1, records };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { schemaVersion: 1, records: [] };
    }
    return { schemaVersion: 1, records: [] };
  }
}

export async function recordQuotaUsage(
  entry: Omit<QuotaUsageRecord, 'timestamp'> & { readonly timestamp?: number },
  env: NodeJS.ProcessEnv = process.env,
): Promise<QuotaLedgerFile> {
  const now = entry.timestamp ?? Date.now();
  const cutoff = now - QUOTA_WINDOW_MS * 2;
  const current = await readQuotaLedger(env);
  const nextRecords = [
    ...current.records.filter(r => r.timestamp >= cutoff),
    {
      timestamp: now,
      tier: entry.tier,
      model: entry.model,
      provider: entry.provider,
      ...(entry.stage ? { stage: entry.stage } : {}),
      ...(entry.taskId ? { taskId: entry.taskId } : {}),
    },
  ];
  const next: QuotaLedgerFile = { schemaVersion: 1, records: nextRecords };
  const file = resolveQuotaLedgerFile(env);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

export async function resetQuotaLedger(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const file = resolveQuotaLedgerFile(env);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ schemaVersion: 1, records: [] }, null, 2)}\n`, 'utf8');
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
 * 基于任务复杂度与三级配额实时水位，给出最优端到端编排与失败升档策略。
 */
export function selectTieredStrategy(goal: string, quota: QuotaSummary): TieredStrategyPlan {
  const complexity = classifyTaskComplexity(goal);
  const scarceAvailable = !quota.tiers.scarce.exhausted;
  const moderateAvailable = !quota.tiers.moderate.exhausted;
  const reasons: string[] = [];

  if (complexity === 'trivial') {
    reasons.push('任务为轻量局部改动，优先由无限预算模型（DeepSeek Flash）单节点闭环处理，零消耗稀缺配额。');
    return {
      complexity,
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
