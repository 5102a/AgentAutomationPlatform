import { Type, type Static } from 'typebox';
import { Check, Errors } from 'typebox/value';
import type { JsonObject } from '@aap/core';
import type { GoalSpec } from '@aap/sdk';
import { assertCodeReviewOutcome, codeReviewOutcomeSchema, type CodeReviewScope } from './code-review.ts';

export const CODE_DELIVERY = 'agent.code-delivery.v1';
export const deliveryStages = ['design', 'develop', 'review', 'accept'] as const;
export type DeliveryStage = typeof deliveryStages[number];
export const deliveryStageSchema = Type.Union([
  Type.Literal('scout'),
  Type.Literal('design'),
  Type.Literal('develop'),
  Type.Literal('redteam'),
  Type.Literal('synthesize'),
  Type.Literal('review'),
  Type.Literal('accept'),
  Type.Literal('quick'),
], {
  description: '当前派发的阶段角色。逐字抄写 expected.stage，与 DAG 节点名称可能不同。',
});
export type DeliveryRole = Static<typeof deliveryStageSchema>;

const text = (description: string) => Type.String({ minLength: 1, maxLength: 8000, pattern: '\\S', description });
const sha = (description: string) => Type.String({ pattern: '^[a-f0-9]{40}$', description });
const id = (description: string) => Type.String({ pattern: '^[a-f0-9-]{36}$', description });

export const codeDeliveryInput = Type.Object({
  originalRequest: text('发起人的原始需求。保留其中要求兼容的既有行为、边界和约束。'),
  repository: Type.String({
    minLength: 1, maxLength: 120, pattern: '^[A-Za-z0-9._-]+$',
    description: '候选改动所在的目标仓库标识（如项目名或已登记仓库键）。',
  }),
  baseCommit: sha('本次隔离工作区的 Git 基线，填写完整 40 位提交 SHA。阶段新产生的提交写在回执 candidateSha。'),
  allowedPaths: Type.Array(Type.String({ minLength: 1, maxLength: 240, pattern: '^[A-Za-z0-9._/-]+$' }), {
    minItems: 1, maxItems: 20, uniqueItems: true,
    description: '可修改的仓库相对路径。文件允许精确改动，目录允许其子路径。超出范围时提出澄清。',
  }),
  context: Type.Optional(Type.Array(Type.Object({
    source: text('补充资料、历史回执或原始记录的出处。'),
    excerpt: text('与目标、约束或执行有关的上下文。额外测试属于 evidence，验收编号由 goal.acceptance 决定。'),
  }, { additionalProperties: false }), { maxItems: 8, description: '带出处的补充事实、示例和历史证据。' })),
  stageEffort: Type.Optional(Type.Record(
    Type.String({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$' }),
    Type.Union([
      Type.Literal('none'),
      Type.Literal('low'),
      Type.Literal('medium'),
      Type.Literal('high'),
      Type.Literal('xhigh'),
      Type.Literal('max'),
      Type.Literal('ultra'),
    ]),
    { description: '可选：按节点名或阶段名（如 design / develop / review / accept / quick）覆写本次任务的思考强度。' },
  )),
}, { additionalProperties: false, description: '代码交付的业务输入。问题目标、验收标准和边界约束通过同级 goal 提交。' });

export function acceptsDeliveryInput(input: unknown): input is Static<typeof codeDeliveryInput> {
  return Check(codeDeliveryInput, input) && input.allowedPaths.every(path =>
    path.split('/').every(part => part !== '' && part !== '.' && part !== '..'
      && !['.git', '.local', '.agents', '.env', 'node_modules', 'dist'].includes(part.toLowerCase())));
}

export function codeDeliveryWorkflow() {
  return {
    key: CODE_DELIVERY,
    steps: deliveryStages.map((key, index) => ({
      key, capability: CODE_DELIVERY + ':' + key, needs: deliveryStages.slice(0, index),
    })),
    deliveryStep: 'accept',
  };
}

const textList = (description: string) => Type.Array(text('一项具体、可核对的记录。'), {
  minItems: 1, maxItems: 25, description,
});
const checks = '逐项对应本轮 acceptanceCriteria。每个已登记 AC 编号恰好一次。额外兼容性或回归检查写入顶层 evidence。';
const criterion = Type.Object({
  id: Type.String({ pattern: '^AC-[1-9][0-9]*$', description: '从本轮 acceptanceCriteria 逐字抄写已登记的编号。' }),
  passed: Type.Boolean({ description: '这项标准的实测结论。通过回执中的每一项都为 true。' }),
  evidence: text('本项实际执行的方法和结果，例如命令、测试输入及退出码。'),
}, { additionalProperties: false });

export const stageReceiptSchema = Type.Object({
  taskId: id('从本轮 expected.taskId 逐字抄写。'),
  stage: deliveryStageSchema,
  attemptId: id('从本轮 expected.attemptId 逐字抄写。'),
  inputDigest: Type.String({ pattern: '^[a-f0-9]{64}$', description: '从本轮 expected.inputDigest 逐字抄写。' }),
  verdict: Type.Union([
    Type.Literal('passed', { description: '本阶段产物及门槛已通过。请按本轮 Schema 填写对应的必填字段。' }),
    Type.Literal('needs_user_input', { description: '需要秘书或用户答复后才能继续，填写 items 和 impact。' }),
    Type.Literal('needs_rework', { description: '发现需要返工的问题，填写实际证据，由 AAP 决定回到哪个节点。' }),
    Type.Literal('failed', { description: '阶段无法交付且本轮无法继续，填写失败原因与执行证据。' }),
  ], { description: '选择一个结论，它决定 AAP 是推进、上升、返工还是结束。' }),
  summary: text('用一句话说明本阶段结论及主要事实。'),
  deliveryPath: Type.Optional(Type.String({
    pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$',
    description: '仅有业务分叉的节点填写。使用本轮 Schema 列出的固定分支值，选择依据写入 evidence。',
  })),
  evidence: Type.Optional(textList('顶层执行证据，passed、needs_rework 或 failed 时必填。记录检查方法和实际结果。补充的兼容性、边界和回归检查也放这里。')),
  contextPack: Type.Optional(text('情报采集阶段通过时交精炼上下文包（含关键文件路径与行号、调用方、核心类型契约、测试基线与风险点），供下游高阶设计直接使用。')),
  plan: Type.Optional(text('设计通过时交可执行方案，含计划改动范围及需保留的行为。')),
  verification: Type.Optional(textList('设计通过时交验证计划，写明如何检查新行为和受影响的既有行为。')),
  candidateSha: Type.Optional(sha('开发、融合或快速修复通过时交本轮实际产生的本地提交。评审与验收逐字抄写本轮收到的候选提交。')),
  selectedCandidateSha: Type.Optional(sha('融合阶段采用纯竞标择优（tournament）时胜出的上游候选提交 SHA。')),
  synthesisMode: Type.Optional(Type.Union([Type.Literal('tournament'), Type.Literal('crossover')], {
    description: '融合阶段采用的策略：tournament（直接择优采用某一候选）或 crossover（综合多个候选优点合成新提交）。',
  })),
  reviewOutcome: Type.Optional(codeReviewOutcomeSchema),
  findings: Type.Optional(Type.Array(text('一项阻塞问题，说明影响和复现证据。'), {
    maxItems: 25, description: '独立评审通过时显式填写空数组 []。',
  })),
  criteria: Type.Optional(Type.Array(criterion, { minItems: 1, maxItems: 30, description: checks })),
  items: Type.Optional(textList('上升时请秘书或用户逐项回答的问题。')),
  impact: Type.Optional(text('上升时说明缺少答复会挡住哪些后续工作。')),
  reworkTarget: Type.Optional(text('当 verdict 为 needs_rework 时，可按问题根因动态指定回退的严格上游阶段 key（必须从本轮 reworkTargets 中选择，禁止原地自环）。')),
}, { additionalProperties: false, description: '本阶段回执文件的内容。写成一个 UTF-8 JSON 对象，直接保存在 outputName。' });

export type StageReceipt = Static<typeof stageReceiptSchema>;
type ReceiptIdentity = Pick<StageReceipt, 'taskId' | 'stage' | 'attemptId' | 'inputDigest'>;
export type DeliveryAttempt = JsonObject & {
  id: string;
  status: 'dispatching' | 'running' | 'waiting_for_user' | 'reconciling';
  inputDigest: string;
  profile: string;
  backupIndex?: number;
  backupHistory?: Array<{ provider: string; model: string; error: string }>;
  threadId?: string;
  projectId?: string;
  resumeAt?: number;
  repairAsked?: boolean;
  unknownCount?: number;
  lastErrorFingerprint?: string;
  identicalErrorStreak?: number;
  startedAt?: number;
  lastProgressAt?: number;
  lastProgressSignature?: string;
};
export type DeliveryProgress = JsonObject & {
  deliveryAttempt?: DeliveryAttempt;
  /** 阶段校验通过后、销毁隔离工作树前落盘的已验证终态输出，防止 finish() 前崩溃丢失唯一证据。 */
  verifiedOutput?: JsonObject;
  verifiedInputDigest?: string;
};

const passedFields = {
  scout: ['contextPack'],
  design: ['plan', 'verification'], develop: ['candidateSha'], redteam: ['candidateSha'], synthesize: ['candidateSha'], review: ['findings'],
  accept: ['criteria'], quick: ['candidateSha', 'criteria'],
} as const satisfies Record<DeliveryRole, readonly (keyof StageReceipt)[]>;

function requiredReceiptFields(stage: DeliveryRole, verdict: StageReceipt['verdict'], reviewScope?: CodeReviewScope): readonly (keyof StageReceipt)[] {
  if (verdict === 'needs_user_input') return ['items', 'impact'];
  if (reviewScope && (verdict === 'passed' || verdict === 'needs_rework')) return ['evidence', 'reviewOutcome'];
  return verdict === 'passed' ? ['evidence', ...passedFields[stage]] : ['evidence'];
}

export function receiptContract(expected: ReceiptIdentity, goal: GoalSpec, candidateSha?: string,
  branchChoices?: readonly string[], reviewScope?: CodeReviewScope, reworkTargets?: readonly string[]) {
  const acceptanceCriteria = goal.acceptance.map((requirement, index) => ({ id: 'AC-' + (index + 1), requirement }));
  const ids = acceptanceCriteria.map(item => item.id);
  const identity = Object.fromEntries(Object.entries(expected).map(([key, value]) => [key, Type.Literal(value, {
    description: '从本轮 expected.' + key + ' 逐字抄写。',
  })]));
  const bindsCandidate = expected.stage === 'review' || expected.stage === 'accept';
  const byVerdict = (['passed', 'needs_user_input', 'needs_rework', 'failed'] as const).map(verdict => ({
    if: { properties: { verdict: { const: verdict } }, required: ['verdict'] },
    then: {
      required: [...requiredReceiptFields(expected.stage, verdict, reviewScope), ...(verdict === 'passed' && branchChoices ? ['deliveryPath'] : [])],
      ...(verdict === 'passed' && expected.stage === 'review' && !reviewScope ? { properties: { findings: { maxItems: 0 } } } : {}),
      ...(verdict === 'passed' && (expected.stage === 'accept' || expected.stage === 'quick') ? { properties: { criteria: {
        ...stageReceiptSchema.properties.criteria,
        minItems: ids.length, maxItems: ids.length,
        items: { ...criterion, properties: { ...criterion.properties, id: { ...criterion.properties.id, enum: ids },
          passed: Type.Literal(true, { description: '该条通过了实际验证。' }) } },
        allOf: ids.map(id => ({ contains: { properties: { id: { const: id } }, required: ['id'] } })),
      } } } : {}),
    },
  }));
  return { acceptanceCriteria, ...(reworkTargets ? { reworkTargets: [...reworkTargets] } : {}), receiptSchema: Type.Unsafe<StageReceipt>({
    ...stageReceiptSchema,
    properties: {
      ...stageReceiptSchema.properties, ...identity,
      ...(bindsCandidate && candidateSha ? { candidateSha: Type.Literal(candidateSha, {
        description: '本轮评审或验收绑定的候选提交，逐字抄写此值。',
      }) } : {}),
      ...(reviewScope ? { reviewOutcome: { ...codeReviewOutcomeSchema, properties: { ...codeReviewOutcomeSchema.properties,
        baseSha: Type.Literal(reviewScope.baseSha), targetCommitSha: Type.Literal(reviewScope.targetCommitSha),
        ...(reviewScope.requireP0Evidence ? {
          p0Findings: {
            ...codeReviewOutcomeSchema.properties.p0Findings,
            description: '阻断合流的问题（无证据不得否决：每条 P0 必须附带 evidence 或 contractRef）；无阻断时为 []。',
          },
        } : {}),
      } } } : {}),
      ...(branchChoices ? { deliveryPath: { ...stageReceiptSchema.properties.deliveryPath, enum: branchChoices } } : {}),
      ...(reworkTargets?.length ? { reworkTarget: { ...stageReceiptSchema.properties.reworkTarget, enum: [...reworkTargets] } } : {}),
    },
    required: [...stageReceiptSchema.required, ...(bindsCandidate ? ['candidateSha'] : [])],
    allOf: byVerdict,
  }) };
}

export function receiptError(
  raw: unknown,
  expected: ReceiptIdentity,
  goal: GoalSpec,
  candidateSha?: string,
  reviewScope?: CodeReviewScope,
  reworkTargets?: readonly string[],
): string | undefined {
  if (!Check(stageReceiptSchema, raw)) {
    const errors = Errors(stageReceiptSchema, raw);
    const issue = errors.find(error => error.keyword === 'required' || error.keyword === 'additionalProperties')
      ?? errors.find(error => error.keyword !== 'boolean');
    if (!issue) return '回执必须是一个符合本轮 Schema 的 JSON 对象。';
    const field = JSON.stringify(issue.instancePath || '/').slice(0, 140);
    return '回执字段 ' + field + ' 格式不符（' + issue.message + '）。';
  }
  const identities: readonly (keyof ReceiptIdentity)[] = ['taskId', 'stage', 'attemptId', 'inputDigest'];
  const mismatched = identities.filter(field => raw[field] !== expected[field]);
  if (mismatched.length) return '回执的任务、轮次或输入不匹配。请按 expected 抄写 ' + mismatched.join('、') + '。';
  if ((raw.stage === 'review' || raw.stage === 'accept') && (!candidateSha || raw.candidateSha !== candidateSha)) {
    return '回执 candidateSha 必须抄写本轮输入的候选提交。';
  }
  if (raw.reworkTarget !== undefined) {
    if (raw.verdict !== 'needs_rework') {
      return '只有在 verdict 为 needs_rework 时才允许填写 reworkTarget。';
    }
    if (reworkTargets !== undefined) {
      if (!reworkTargets.length) return '当前阶段没有可回退的上游阶段，禁止填写 reworkTarget（如需确认请改用 needs_user_input）。';
      if (!reworkTargets.includes(raw.reworkTarget)) {
        return '回执 reworkTarget 必须从本轮可选上游阶段中选择：' + reworkTargets.join('、') + '。';
      }
    }
  }
  const missing = requiredReceiptFields(raw.stage, raw.verdict, reviewScope).filter(field => raw[field] === undefined);
  if (missing.length) return '回执缺少顶层字段 ' + missing.join('、') + '。按本轮 receiptSchema 填写。';
  if (reviewScope && (raw.verdict === 'passed' || raw.verdict === 'needs_rework')) {
    try {
      const validated = assertCodeReviewOutcome(raw.reviewOutcome, reviewScope);
      if (validated.readyToMerge !== (raw.verdict === 'passed')) return '评审 verdict 与 reviewOutcome.readyToMerge 不一致。';
    } catch (error) {
      return error instanceof Error ? error.message : '评审结论无法核验。';
    }
  }
  if (raw.verdict !== 'passed') return undefined;
  if (raw.stage === 'review' && !reviewScope && raw.findings?.length) return '评审通过时回执 findings 必须是空数组 []。';
  if (raw.stage === 'accept' || raw.stage === 'quick') {
    const required = new Set(goal.acceptance.map((_, i) => 'AC-' + (i + 1)));
    const counted = new Set<string>();
    const findings = [];
    let unexpected = 0;
    let duplicate = 0;
    for (const check of raw.criteria ?? []) {
      if (!required.has(check.id)) unexpected++;
      if (counted.has(check.id)) duplicate++;
      counted.add(check.id);
      if (required.has(check.id) && !check.passed) findings.push(check.id);
    }
    const absent = [...required].filter(id => !counted.has(id));
    if (unexpected || duplicate || findings.length || absent.length) {
      const details = [
        ...(absent.length ? ['缺少 ' + absent.join('、')] : []),
        ...(findings.length ? ['尚未通过 ' + findings.join('、')] : []),
        ...(unexpected ? ['多了 ' + unexpected + ' 个未登记编号'] : []),
        ...(duplicate ? ['有 ' + duplicate + ' 个重复编号'] : []),
      ];
      return '回执 criteria ' + details.join('，') + '。只填写 ' + [...required].join('、') + '，每项一次。其他检查写入顶层 evidence。';
    }
  }
  return undefined;
}

export function reworkStage(stage: DeliveryStage): DeliveryStage | undefined {
  if (stage === 'design') return undefined;
  if (stage === 'develop') return 'design';
  return 'develop';
}
