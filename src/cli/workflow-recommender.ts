import type { QuotaSummary, RoutingPolicy } from '../delivery/quota-router.ts';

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
const SEPARATION_SIGNAL = /\b(separation|redteam|red-team|blind-review|adversarial|checks-and-balances)\b|分权|三权分立|红队|盲审|对抗评审|反过度设计/i;
const FRONTEND_SIGNAL = /\b(frontend|react|vue|css|html|ui|ux|component|page|responsive|browser-accept|playwright)\b|前端|页面|组件|交互|视觉|动效|表单|弹窗|状态矩阵|浏览器验收/i;
const BACKEND_SIGNAL = /\b(backend|api|endpoint|rest|graphql|database|sql|schema|idempotent|concurrency|transaction|auth)\b|后端|接口|数据库|表结构|幂等|越权|事务|并发/i;
const SWARM_SIGNAL = /\b(swarm|parallel|multi-review|high-assurance|critical|security-audit)\b|蜂群|多视角|高可靠|并发评审|并行评审|高并发/i;
const QUICK_FIX_SIGNAL = /\b(fix|bug|typo|hotfix|patch|lint|quick|small|tweak)\b|修复|小改|快速|补丁|微调|边界校验|报错/i;
const COMPLEX_DELIVERY_SIGNAL = /\b(architect|design|refactor|feature|migrate|cross-module|review|delivery|end-to-end|e2e)\b|重构|架构|新增|设计|独立评审|多模块|跨服务|端到端|完整交付/i;
const GENERAL_TASK_SIGNAL = /\b(research|report|summary|summarize|brief|analyze|analysis|document|doc|plan|audit|jsonl|data)\b|调研|报告|摘要|总结|分析|文档|方案|审计|整理|泛任务/i;

export interface RecommendWorkflowOptions {
  readonly quotaSummary?: QuotaSummary;
  readonly routingPolicy?: RoutingPolicy;
}

/**
 * 基于目标描述、工作流元数据（title / appliesWhen / excludedWhen）及可选三级配额水位/路由策略进行推荐排序。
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
  const hasSeparation = SEPARATION_SIGNAL.test(trimmedGoal);
  const hasFrontend = FRONTEND_SIGNAL.test(trimmedGoal);
  const hasBackend = BACKEND_SIGNAL.test(trimmedGoal);
  const hasSwarm = SWARM_SIGNAL.test(trimmedGoal);
  const hasQuick = QUICK_FIX_SIGNAL.test(trimmedGoal);
  const hasComplex = COMPLEX_DELIVERY_SIGNAL.test(trimmedGoal);
  const hasGeneral = GENERAL_TASK_SIGNAL.test(trimmedGoal);
  const routingPolicy: RoutingPolicy = options.routingPolicy ?? options.quotaSummary?.routingPolicy ?? 'conserve';
  const isUnlimitedQuality = routingPolicy === 'unlimited_quality';
  const scarceExhausted = !isUnlimitedQuality && options.quotaSummary?.tiers.scarce.exhausted === true;

  const scored: WorkflowRecommendation[] = workflows.map(wf => {
    let score = 10;
    const reasons: string[] = [];
    const haystack = `${wf.id} ${wf.title} ${wf.appliesWhen ?? ''} ${wf.delivery ?? ''}`.toLowerCase();
    const excluded = (wf.excludedWhen ?? '').toLowerCase();
    const isTieredWorkflow = /tiered-swarm|阶梯蜂群|多版本|竞标|融合/.test(haystack);
    const isFrontendWorkflow = /frontend-delivery|前端/.test(haystack);
    const isBackendWorkflow = /backend-delivery|后端/.test(haystack);
    const isSeparationWorkflow = /separation-delivery|三权分立/.test(haystack)
      || (/分权/.test(haystack) && !isFrontendWorkflow && !isBackendWorkflow);

    // 1. 语义意图与工作流定位匹配
    if (hasTrace && /trace|optimize|自迭代/.test(haystack)) {
      score += 45;
      reasons.push('目标涉及 Trace 根因诊断或流程优化');
    }
    if (hasTieredSwarm && isTieredWorkflow) {
      score += 56;
      reasons.push('目标需要三级异构阶梯蜂群（情报蒸馏 + 多路并发竞标 + 跨版本融合）');
    }
    if (hasFrontend && !hasBackend && isFrontendWorkflow) {
      score += 52;
      reasons.push('目标为前端产品开发，匹配状态矩阵 + 盲审 + 真机浏览器硬裁判工作流');
    }
    if (hasBackend && !hasFrontend && isBackendWorkflow) {
      score += 52;
      reasons.push('目标为后端服务开发，匹配红队隔离测试 + 并发幂等/越权盲审工作流');
    }
    if (hasSeparation && isSeparationWorkflow) {
      score += 54;
      reasons.push('目标明确要求三权分立（红队隔离测试 + 物理盲审 + 反过度设计审计）');
    } else if (hasSeparation && ((hasFrontend && !hasBackend && isFrontendWorkflow) || (hasBackend && !hasFrontend && isBackendWorkflow))) {
      score += 10;
      reasons.push('目标同时要求分权盲审与垂直领域验收');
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
    if (hasQuick && !hasComplex && !hasSwarm && !hasTieredSwarm && !hasSeparation && !isUnlimitedQuality && /quick|fast|单节点|快速/.test(haystack)) {
      score += 35;
      reasons.push('目标为局部快速修复，适合单节点闭环工作流');
    }
    if (hasComplex && /delivery|review|独立评审|多阶段|标准/.test(haystack)) {
      score += 32;
      reasons.push('目标涉及设计/重构/跨模块交付，适合带独立评审的标准工作流');
    }

    // 1.5 预算与无限算力路由感知
    if (isUnlimitedQuality) {
      if (isSeparationWorkflow) {
        score += 24;
        reasons.push('unlimited_quality 策略：优先启用三权分立/红队盲审交付而非快修试错');
      } else if (isFrontendWorkflow || isBackendWorkflow) {
        score += 22;
        reasons.push('unlimited_quality 策略：优先启用三权分立/红队盲审交付而非快修试错');
      } else if (isTieredWorkflow && (hasComplex || hasSwarm || hasTieredSwarm)) {
        score += 20;
        reasons.push('unlimited_quality 策略：高复杂度任务直接启用三级阶梯竞标融合');
      } else if (/quick/.test(wf.id) && !/typo|错别字|注释|format/.test(trimmedGoal)) {
        score -= 15;
        reasons.push('unlimited_quality 策略：非极简微调避免先快修试错拉长墙钟耗时');
      }
    } else if (scarceExhausted && isTieredWorkflow) {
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
