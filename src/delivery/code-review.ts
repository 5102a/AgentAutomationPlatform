import { Type } from 'typebox';
import { Check } from 'typebox/value';

export const CODE_REVIEW_RESULT_SCHEMA = 'code-review-v1';
export const MAX_REVIEW_FINDINGS = 200;
const sha40 = Type.String({ pattern: '^[a-f0-9]{40}$' });

const findingSchema = Type.Object({
  file: Type.String({ minLength: 1, maxLength: 512, pattern: '\\S' }),
  reason: Type.String({ minLength: 1, maxLength: 4000, pattern: '\\S' }),
}, { additionalProperties: false });

export const codeReviewOutcomeSchema = Type.Object({
  schema: Type.Literal(CODE_REVIEW_RESULT_SCHEMA),
  targetCommitSha: { ...sha40, description: '本轮实际评审的目标提交，抄写冻结的 targetCommitSha。' },
  baseSha: { ...sha40, description: '评审差异的基线，抄写冻结的 baseSha。' },
  readyToMerge: Type.Boolean({ description: '是否允许合流。存在 P0 时必须为 false。' }),
  p0Findings: Type.Array(findingSchema, { minItems: 0, maxItems: MAX_REVIEW_FINDINGS, description: '阻断合流的问题；无阻断时为 []。' }),
  p1Findings: Type.Array(findingSchema, { minItems: 0, maxItems: MAX_REVIEW_FINDINGS, description: '应告知调用方的非阻断问题；可以为空。' }),
  summary: Type.String({ minLength: 1, maxLength: 4000, pattern: '\\S' }),
}, { additionalProperties: false });

export interface CodeReviewFinding {
  readonly file: string;
  readonly reason: string;
}

export interface CodeReviewOutcome {
  readonly schema: typeof CODE_REVIEW_RESULT_SCHEMA;
  readonly targetCommitSha: string;
  readonly baseSha: string;
  readonly readyToMerge: boolean;
  readonly p0Findings: readonly CodeReviewFinding[];
  readonly p1Findings: readonly CodeReviewFinding[];
  readonly summary: string;
}

export interface CodeReviewScope {
  readonly baseSha: string;
  readonly targetCommitSha: string;
}

export function assertCodeReviewOutcome(
  value: unknown,
  expected: CodeReviewScope,
): CodeReviewOutcome {
  if (!Check(codeReviewOutcomeSchema, value)) {
    throw new Error('评审结论不符合 code-review-v1 结构约束。');
  }
  const outcome = value as CodeReviewOutcome;
  if (outcome.targetCommitSha !== expected.targetCommitSha) {
    throw new Error('评审结论的 targetCommitSha 与冻结区间不一致。');
  }
  if (outcome.baseSha !== expected.baseSha) {
    throw new Error('评审结论的 baseSha 与冻结区间不一致。');
  }
  for (const finding of [...outcome.p0Findings, ...outcome.p1Findings]) {
    if (finding.file.trim() === '' || finding.reason.trim() === '') {
      throw new Error('评审结论包含空的 file 或 reason。');
    }
  }
  if (outcome.p0Findings.length > 0 && outcome.readyToMerge) {
    throw new Error('评审结论含 P0 却声明可合流，拒绝放行。');
  }
  return outcome;
}
