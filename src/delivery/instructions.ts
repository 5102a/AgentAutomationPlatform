import type { BoundNode } from './composition.ts';
import type { DeliveryRole } from './protocol.ts';

const stageInstructions: Record<DeliveryRole, string> = {
  scout: '只读扫描仓库，定位所有相关文件与调用方、梳理核心接口契约与现有测试基线，产出高信噪比 contextPack 与 evidence，严禁修改任何源代码。',
  quick: '一轮定位、局部修改、实跑全部验收用例并提交本地 Git。保持单 Agent，直接交 candidateSha、逐项 criteria 和 evidence。',
  design: '只读检查仓库，给出精简方案、冻结契约和验证计划。通过时填写 plan、verification 和 evidence。',
  develop: '按批准方案在当前隔离工作树执行。只修改 allowedPaths 指定的路径，实际运行验证并创建本地 Git 提交。通过时填写 candidateSha 和 evidence。',
  redteam: '你是独立红队验收测试工程师（只看冻结契约与验收标准，不看业务实现）。在隔离工作树中仅编写测试目录（tests/e2e/spec）下的对抗性/边界/契约测试并提交本地 Git，通过时填写 candidateSha 和 evidence，严禁修改业务源码。',
  synthesize: '对比 candidateBundles 中上游多路竞标候选的 diff 统计与实测证据：若单一候选已全面领先则采用 tournament（git reset --hard <winnerSha>）；若各有所长则采用 crossover 在隔离工作树取长补短融合并重跑验证。最终只修改 allowedPaths 内文件并提交唯一 candidateSha，填写 synthesisMode 与 evidence。',
  review: '独立评审当前候选提交和测试证据，不修改源代码。通过时 findings 写空数组，有阻塞问题时发 needs_rework，并列出证据。',
  accept: '独立核对任务单中每项验收标准，实际运行可重复的检查，不修改源代码。通过时用 criteria 逐条给出 id、passed 和 evidence。',
};

export function deliveryInstructions(stage: DeliveryRole, node?: BoundNode): string[] {
  const effectiveProjection = node?.upstreamProjection ?? node?.provider.upstreamProjection;
  const effectivePathGuard = node?.pathGuard ?? node?.provider.pathGuard;
  const requireP0Evidence = node?.requireP0Evidence ?? node?.provider.requireP0Evidence ?? false;
  const needsRuntimeSlot = node?.needsRuntimeSlot ?? node?.provider.needsRuntimeSlot ?? false;
  return [...(node?.t3.basePrompt ? [node.t3.basePrompt] : []), stageInstructions[stage],
    ...(node ? [node.provider.rolePrompt] : []),
    ...(node?.strategyPrompt ? [`[本节点竞标策略] ${node.strategyPrompt}`] : []),
    ...(effectiveProjection === 'blind_diff' ? ['[物理盲审隔离] 本轮输入已物理剥离开发阶段的自证摘要与辩解，请仅依据冻结契约与实际 Git Diff 独立裁决。'] : []),
    ...(effectiveProjection === 'contract_only' ? ['[契约隔离] 本轮仅注入冻结契约与侦察情报，不透传其他实现节点内容，请严格按契约独立工作。'] : []),
    ...(effectivePathGuard === 'tests_only' ? ['[写目录硬分权] 本节点只允许提交测试文件（tests/test/__tests__/e2e/spec 或 *.test.*/*.spec.*），触碰生产代码将被宿主直接拒收。'] : []),
    ...(effectivePathGuard === 'source_only' ? ['[写目录硬分权] 本节点只允许修改业务源码，禁止改写红队测试文件，违者将被宿主直接拒收。'] : []),
    ...(node?.provider.protocol === 2 ? [
      requireP0Evidence
        ? '评审 reviewScope 指定的基线与目标提交差异，使用 reviewOutcome 给出判断和 P0/P1 发现；每条 P0 阻塞项必须附带可核验的 evidence（复现命令/报错/反例）或 contractRef（违背的契约条款），无证据否决将被宿主直接拒收。'
        : '评审 reviewScope 指定的基线与目标提交差异，使用 reviewOutcome 给出判断和 P0/P1 发现。',
    ] : []),
    ...(stage === 'accept' ? ['若输入包含 redteamBundles（上游独立红队测试提交），请先核验或应用红队测试用例对当前候选执行对抗验证，并将结果写入 criteria 与 evidence。'] : []),
    ...(needsRuntimeSlot ? ['[动态运行槽位] 本轮输入已注入独占 runtimeSlot（frontendPort/backendPort/previewPort/testDbSchema/browserProfile），启动本地服务或浏览器验收时请绑定该槽位端口与配置，避免与并发任务冲突。'] : []),
    '依据 receiptSchema 写入 outputName。工作区的 .aap-stage 文件留作本轮回执。',
    '若发现阻塞问题需要返工，将 verdict 设为 needs_rework，并可按问题根因在 reworkTargets 中通过 reworkTarget 动态选择要回退的上游阶段（禁止原地返工）。',
    '隔离工作树不含独立 node_modules；若需运行仓库测试且依赖未变，可复用主仓依赖或直接用 node 运行，切勿修改主仓或在工作树残留未跟踪文件。',
    '实测任务单列出的要求，并核对原始需求明确要求保留的行为。验收编号以 acceptanceCriteria 为准。'];
}
