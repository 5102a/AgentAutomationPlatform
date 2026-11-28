const VALID_WORKFLOW_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;

export const SCAFFOLD_TEMPLATES = ['quick', 'general', 'standard'] as const;
export type ScaffoldTemplate = (typeof SCAFFOLD_TEMPLATES)[number];

export function buildWorkflowScaffold(options: {
  readonly id: string;
  readonly template: ScaffoldTemplate;
  readonly title?: string;
  readonly appliesWhen?: string;
  readonly excludedWhen?: string;
}): Record<string, unknown> {
  const id = options.id.trim();
  if (!VALID_WORKFLOW_ID.test(id)) {
    throw new Error(`无效的工作流 ID：${options.id}（需匹配 ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$）`);
  }
  const safePrefix = id.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 48);

  if (options.template === 'quick') {
    const providerKey = `${safePrefix}.quick`;
    return {
      providers: [
        {
          key: providerKey,
          revision: 1,
          stage: 'quick',
          protocol: 1,
          rolePrompt: '在隔离工作区直接完成最小可行交付并运行必要验证，保留可复现证据。',
          requires: ['write_commit', 'single_agent'],
          defaultT3: { key: 't3-quick-flash', revision: 1 },
          backupT3: [{ key: 't3-quick-neon', revision: 1 }],
          verifyChecks: [],
        },
      ],
      workflows: [
        {
          key: id,
          revision: 1,
          title: options.title?.trim() || `自定义快速交付（${id}）`,
          appliesWhen: options.appliesWhen?.trim() || '目标清晰、改动局部且可单步验证的快速交付任务。',
          excludedWhen: options.excludedWhen?.trim() || '跨模块架构重构或需要独立交叉评审的任务。',
          delivery: '最小改动候选与可复现验证证据。',
          deliveryStep: 'quick',
          nodes: [
            {
              key: 'quick',
              stage: 'quick',
              protocol: 1,
              provider: { key: providerKey, revision: 1 },
              needs: [],
            },
          ],
        },
      ],
    };
  }

  const isGeneral = options.template === 'general';
  const planKey = `${safePrefix}.${isGeneral ? 'plan' : 'design'}`;
  const execKey = `${safePrefix}.${isGeneral ? 'deliver' : 'develop'}`;
  const reviewKey = `${safePrefix}.review`;
  const acceptKey = `${safePrefix}.accept`;
  const planNode = isGeneral ? 'plan' : 'design';
  const execNode = isGeneral ? 'deliver' : 'develop';

  return {
    providers: [
      {
        key: planKey,
        revision: 1,
        stage: 'design',
        protocol: 1,
        rolePrompt: isGeneral
          ? '针对泛任务目标拆解交付物形态、约束条件与验收清单，给出最小可执行方案。'
          : '在只读隔离工作区分析调用方与边界兼容性，给出最小改动设计与验证计划。',
        requires: ['inspect'],
        defaultT3: { key: 't3-design-gpt', revision: 1 },
        backupT3: [
          { key: 't3-accept-flash', revision: 1 },
          { key: 't3-review-neon', revision: 1 },
        ],
      },
      {
        key: execKey,
        revision: 1,
        stage: 'develop',
        protocol: 1,
        rolePrompt: isGeneral
          ? '按规划方案产出完整交付物并附真实证据，在 allowedPaths 范围内提交本地候选。'
          : '按设计方案在 allowedPaths 内实现并补齐测试，提交本地候选与实测证据。',
        requires: ['write_commit'],
        defaultT3: { key: 't3-develop-gpt', revision: 1 },
        backupT3: [
          { key: 't3-develop-flash', revision: 1 },
          { key: 't3-develop-neon', revision: 1 },
        ],
        verifyChecks: [],
      },
      {
        key: reviewKey,
        revision: 1,
        stage: 'review',
        protocol: 2,
        rolePrompt: '跨模型只读独立评审候选提交：检查目标完整性、边界安全性与回归风险，给出放行或返工结论。',
        requires: ['inspect'],
        defaultT3: { key: 't3-review-neon', revision: 1 },
        backupT3: [
          { key: 't3-design-gpt', revision: 1 },
          { key: 't3-accept-flash', revision: 1 },
        ],
      },
      {
        key: acceptKey,
        revision: 1,
        stage: 'accept',
        protocol: 1,
        rolePrompt: '对照用户原始目标与验收清单逐项核验候选交付物，确认达标后输出结构化终态摘要。',
        requires: ['inspect'],
        defaultT3: { key: 't3-accept-flash', revision: 1 },
        backupT3: [
          { key: 't3-design-gpt', revision: 1 },
          { key: 't3-review-neon', revision: 1 },
        ],
      },
    ],
    workflows: [
      {
        key: id,
        revision: 1,
        title: options.title?.trim() || (isGeneral ? `自定义泛任务交付（${id}）` : `自定义标准交付（${id}）`),
        appliesWhen: options.appliesWhen?.trim()
          || (isGeneral ? '需要规划、产出、独立评审与验收的通用泛任务。' : '需要设计、开发、独立评审与验收的标准交付任务。'),
        excludedWhen: options.excludedWhen?.trim() || '极小单步改动（可使用 quick 模板）。',
        delivery: '规划/设计方案、完整交付物、跨模型独立评审结论与逐项验收证据。',
        deliveryStep: 'accept',
        nodes: [
          { key: planNode, stage: 'design', protocol: 1, provider: { key: planKey, revision: 1 }, needs: [] },
          { key: execNode, stage: 'develop', protocol: 1, provider: { key: execKey, revision: 1 }, needs: [planNode] },
          { key: 'review', stage: 'review', protocol: 2, provider: { key: reviewKey, revision: 1 }, needs: [execNode], reworkTo: planNode },
          { key: 'accept', stage: 'accept', protocol: 1, provider: { key: acceptKey, revision: 1 }, needs: ['review'], reworkTo: planNode },
        ],
      },
    ],
  };
}
