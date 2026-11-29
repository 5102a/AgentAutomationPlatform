import type { QuotaSummary } from '../delivery/quota-router.ts';

export interface WorkflowCandidateInfo {
  readonly id: string;
  readonly title: string;
  readonly appliesWhen?: string;
  readonly excludedWhen?: string;
  readonly delivery?: string;
}

export interface WorkflowRecommendation {
  readonly id: string;
  readonly title: string;
  readonly score: number;
  readonly reasons: readonly string[];
}

export interface WorkflowRecommendResult {
  readonly goal: string;
  readonly recommended: WorkflowRecommendation | null;
  readonly candidates: readonly WorkflowRecommendation[];
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s,.;:!?/\\()[\]{}"'`，。；：！？、（）【】]+/)
    .map(s => s.trim())
    .filter(s => s.length >= 2);
}

const TRACE_SIGNAL = /\b(trace|latency|bottleneck|retry|fallback|backupt3|p95)\b|轨迹|根因|慢节点|降级|自迭代/i;
const TIERED_SWARM_SIGNAL = /\b(tiered|tournament|crossover|synthesize|best-of-n|multi-version|bid)\b|阶梯蜂群|多版本|竞标|融合|最优解|最高质量/i;
const SWARM_SIGNAL = /\b(swarm|parallel|multi-review|high-assurance|critical|security-audit)\b|蜂群|多视角|高可靠|并发评审|并行评审|高并发/i;
const QUICK_FIX_SIGNAL = /\b(fix|bug|typo|hotfix|patch|lint|quick|small|tweak)\b|修复|小改|快速|补丁|微调|边界校验|报错/i;
const COMPLEX_DELIVERY_SIGNAL = /\b(architect|design|refactor|feature|migrate|cross-module|review|delivery|end-to-end|e2e)\b|重构|架构|新增|设计|独立评审|多模块|跨服务|端到端|完整交付/i;
const GENERAL_TASK_SIGNAL = /\b(research|report|summary|summarize|brief|analyze|analysis|document|doc|plan|audit|jsonl|data)\b|调研|报告|摘要|总结|分析|文档|方案|审计|整理|泛任务/i;

export interface RecommendWorkflowOptions {
  readonly quotaSummary?: QuotaSummary;
}

/**
 * 基于目标描述、工作流元数据（title / appliesWhen / excludedWhen）及可选三级配额水位进行推荐排序。
 */
export function recommendWorkflows(
  goal: string,
  workflows: readonly WorkflowCandidateInfo[],
  options: RecommendWorkflowOptions = {},
): WorkflowRecommendResult {
  const trimmedGoal = goal.trim();
  const goalTokens = new Set(tokenize(trimmedGoal));
  const hasTrace = TRACE_SIGNAL.test(trimmedGoal);
  const hasTieredSwarm = TIERED_SWARM_SIGNAL.test(trimmedGoal);
  const hasSwarm = SWARM_SIGNAL.test(trimmedGoal);
  const hasQuick = QUICK_FIX_SIGNAL.test(trimmedGoal);
  const hasComplex = COMPLEX_DELIVERY_SIGNAL.test(trimmedGoal);
  const hasGeneral = GENERAL_TASK_SIGNAL.test(trimmedGoal);
  const scarceExhausted = options.quotaSummary?.tiers.scarce.exhausted === true;

  const scored: WorkflowRecommendation[] = workflows.map(wf => {
    let score = 10;
    const reasons: string[] = [];
    const haystack = `${wf.id} ${wf.title} ${wf.appliesWhen ?? ''} ${wf.delivery ?? ''}`.toLowerCase();
    const excluded = (wf.excludedWhen ?? '').toLowerCase();
    const isTieredWorkflow = /tiered-swarm|阶梯蜂群|多版本|竞标|融合/.test(haystack);

    // 1. 语义意图与工作流定位匹配
    if (hasTrace && /trace|optimize|自迭代/.test(haystack)) {
      score += 45;
      reasons.push('目标涉及 Trace 根因诊断或流程优化');
    }
    if (hasTieredSwarm && isTieredWorkflow) {
      score += 56;
      reasons.push('目标需要三级异构阶梯蜂群（情报蒸馏 + 多路并发竞标 + 跨版本融合）');
    }
    if (hasSwarm && /swarm|蜂群|并行评审|多视角/.test(haystack) && !isTieredWorkflow) {
      score += 48;
      reasons.push('目标需要高并发蜂群多视角并行评审');
    } else if (hasSwarm && isTieredWorkflow && !hasTieredSwarm) {
      score += 38;
      reasons.push('目标涉及蜂群高可靠交付，可作为三级阶梯竞标备选');
    }
    if (hasGeneral && /general|brief|summary|jsonl|泛任务|通用|摘要|调研/.test(haystack)) {
      score += 38;
      reasons.push('目标偏向泛任务/分析/总结/文档类交付');
    }
    if (hasQuick && !hasComplex && !hasSwarm && !hasTieredSwarm && /quick|fast|单节点|快速/.test(haystack)) {
      score += 35;
      reasons.push('目标为局部快速修复，适合单节点闭环工作流');
    }
    if (hasComplex && /delivery|review|独立评审|多阶段|标准/.test(haystack)) {
      score += 32;
      reasons.push('目标涉及设计/重构/跨模块交付，适合带独立评审的标准工作流');
    }

    // 1.5 预算感知：当稀缺高阶配额（scarce / Gemini）耗尽时，自动降低强依赖稀缺模型的工作流权重，并提升替代蜂群/标准交付权重
    if (scarceExhausted && isTieredWorkflow) {
      score -= 65;
      reasons.push('配额降级：稀缺高阶模型（scarce）当前窗口已耗尽，优先推荐 Flash+GPT 蜂群或标准交付');
    } else if (scarceExhausted && hasTieredSwarm && /swarm|delivery|并行评审|标准/.test(haystack)) {
      score += 24;
      reasons.push('稀缺配额耗尽时的推荐降级替代工作流');
    }

    // 2. 关键词直接重叠加分
    let overlap = 0;
    for (const token of goalTokens) {
      if (haystack.includes(token)) overlap += 1;
    }
    if (overlap > 0) {
      const bonus = Math.min(20, overlap * 4);
      score += bonus;
      reasons.push(`与工作流适用场景存在 ${overlap} 处关键词匹配`);
    }

    // 3. excludedWhen 轻度惩罚
    let excludedHits = 0;
    for (const token of goalTokens) {
      if (excluded.includes(token)) excludedHits += 1;
    }
    if (excludedHits > 0) {
      score -= Math.min(18, excludedHits * 6);
      reasons.push(`注意：与工作流排除范围存在 ${excludedHits} 处重叠`);
    }

    // 4. 默认兜底偏好（避免无信号时完全平手）
    if (reasons.length === 0) {
      if (/general|quick/.test(wf.id)) {
        score += 5;
        reasons.push('默认通用候选工作流');
      } else {
        reasons.push('可用已注册工作流');
      }
    }

    return {
      id: wf.id,
      title: wf.title,
      score,
      reasons,
    };
  });

  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return {
    goal: trimmedGoal,
    recommended: scored[0] ?? null,
    candidates: scored,
  };
}
