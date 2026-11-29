import type { BoundNode } from './composition.ts';
import type { DeliveryRole } from './protocol.ts';

const stageInstructions: Record<DeliveryRole, string> = {
  scout: '只读扫描仓库，定位所有相关文件与调用方、梳理核心接口契约与现有测试基线，产出高信噪比 contextPack 与 evidence，严禁修改任何源代码。',
  quick: '一轮定位、局部修改、实跑全部验收用例并提交本地 Git。保持单 Agent，直接交 candidateSha、逐项 criteria 和 evidence。',
  design: '只读检查仓库，给出精简方案和验证计划。通过时填写 plan、verification 和 evidence。',
  develop: '按批准方案在当前隔离工作树执行。只修改 allowedPaths 指定的路径，实际运行验证并创建本地 Git 提交。通过时填写 candidateSha 和 evidence。',
  synthesize: '对比 candidateBundles 中上游多路竞标候选的 diff 统计与实测证据：若单一候选已全面领先则采用 tournament（git reset --hard <winnerSha>）；若各有所长则采用 crossover 在隔离工作树取长补短融合并重跑验证。最终只修改 allowedPaths 内文件并提交唯一 candidateSha，填写 synthesisMode 与 evidence。',
  review: '独立评审当前候选提交和测试证据，不修改源代码。通过时 findings 写空数组，有阻塞问题时发 needs_rework，并列出证据。',
  accept: '独立核对任务单中每项验收标准，实际运行可重复的检查，不修改源代码。通过时用 criteria 逐条给出 id、passed 和 evidence。',
};

export function deliveryInstructions(stage: DeliveryRole, node?: BoundNode): string[] {
  return [...(node?.t3.basePrompt ? [node.t3.basePrompt] : []), stageInstructions[stage],
    ...(node ? [node.provider.rolePrompt] : []),
    ...(node?.strategyPrompt ? [`[本节点竞标策略] ${node.strategyPrompt}`] : []),
    ...(node?.provider.protocol === 2 ? ['评审 reviewScope 指定的基线与目标提交差异，使用 reviewOutcome 给出判断和 P0/P1 发现。'] : []),
    '依据 receiptSchema 写入 outputName。工作区的 .aap-stage 文件留作本轮回执。',
    '若发现阻塞问题需要返工，将 verdict 设为 needs_rework，并可按问题根因在 reworkTargets 中通过 reworkTarget 动态选择要回退的上游阶段（禁止原地返工）。',
    '隔离工作树不含独立 node_modules；若需运行仓库测试且依赖未变，可复用主仓依赖或直接用 node 运行，切勿修改主仓或在工作树残留未跟踪文件。',
    '实测任务单列出的要求，并核对原始需求明确要求保留的行为。验收编号以 acceptanceCriteria 为准。'];
}
