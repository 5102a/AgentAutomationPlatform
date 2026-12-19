#!/usr/bin/env node
/**
 * KR3.1 Agent 首次独立验收率（A0）Q1 离线基线与证据完整率统计器。
 *
 * 仅使用 Node 内置模块；离线、确定性、零外网、不调用付费模型、不修改仓库。
 * 从冻结的 Bot Home item34 与 work 快照按事先声明的可复现规则选出固定 20 个代表性任务，
 * 计算 A0、证据完整率、缺口清单及 Q3/年末目标阈值。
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
 * 逻辑任务家族映射：仅负责把重试链 / 同会话跟进 / 返工 dispatch 归并到同一逻辑任务，
 * 并标注任务类别（执行/工具/独立复核/设计文档审计）。绝不依据验收好坏做筛选。
 */
export const TASK_FAMILY_MAP = Object.freeze({
  // Non-review families (15 distinct settled logical tasks in item34)
  ctx_1020263f2cc3: { familyKey: 'AAP-OKR-DS-01', category: 'design_doc_qa_audit', isReview: false, label: 'AAP-OKR-DS-01 设计系统 token 统一与面板迁移' },
  ctx_05bc6ab936e3: { familyKey: 'AAP-OKR-DS-01', category: 'design_doc_qa_audit', isReview: false },
  ctx_87015dd8b2cd: { familyKey: 'AAP-OKR-RECIPE-01', category: 'tooling', isReview: false, label: 'AAP-OKR-RECIPE-01 配方重入与恢复离线基线' },
  ctx_09d2ef85ddb6: { familyKey: 'AAP-OKR-RECIPE-01', category: 'tooling', isReview: false },
  ctx_2736056d678b: { familyKey: 'AAP-OKR-RECIPE-01', category: 'tooling', isReview: false },
  ctx_385fca7aedcc: { familyKey: 'AAP-OKR-RECIPE-01', category: 'tooling', isReview: false },
  ctx_2cb4b3befe49: { familyKey: 'AAP-OKR-RECIPE-01', category: 'tooling', isReview: false },
  ctx_8646cd365a82: { familyKey: 'AAP-OKR-PERF-01', category: 'tooling', isReview: false, label: 'AAP-OKR-PERF-01 Hub 冷启动与空闲资源基线工具' },
  ctx_62ab08c7cdad: { familyKey: 'AAP-OKR-PERF-01', category: 'tooling', isReview: false },
  ctx_711a633ed24e: { familyKey: 'AAP-OKR-PERF-01', category: 'tooling', isReview: false },
  ctx_e2de796296c0: { familyKey: 'AAP-OKR-PERF-01', category: 'tooling', isReview: false },
  ctx_688d0a4d4732: { familyKey: 'AAP-OKR-PERF-01', category: 'tooling', isReview: false },
  ctx_e3b9b7d264d0: { familyKey: 'AAP-OKR-DS-QA-01', category: 'design_doc_qa_audit', isReview: false, label: 'AAP-OKR-DS-QA-01 真实 Chrome 面板视觉与交互 QA' },
  ctx_f6db8e67f1f3: { familyKey: 'AAP-OKR-DS-QA-01', category: 'design_doc_qa_audit', isReview: false },
  ctx_27ec11694a13: { familyKey: 'AAP-OKR-BENCH-AUDIT-01', category: 'design_doc_qa_audit', isReview: false, label: 'AAP-OKR-BENCH-AUDIT-01 Q1 基准前提只读审计' },
  ctx_eebbe0d2b344: { familyKey: 'AAP-OKR-BENCH-GATE-01', category: 'execution', isReview: false, label: 'AAP-OKR-BENCH-GATE-01 Browser 门禁与 null grading 修复' },
  ctx_db7ed91b04ec: { familyKey: 'AAP-OKR-PERF-120M-01', category: 'execution', isReview: false, label: 'AAP-OKR-PERF-120M-01 正式 120 分钟 Hub 基线（首跑）' },
  ctx_83793949ad13: { familyKey: 'AAP-OKR-PANEL-PERF-01', category: 'tooling', isReview: false, label: 'AAP-OKR-PANEL-PERF-01 插件面板交互响应基线工具' },
  ctx_f96ffa7ef8ea: { familyKey: 'AAP-OKR-CI-BASELINE-01', category: 'tooling', isReview: false, label: 'AAP-OKR-CI-BASELINE-01 CI 速度与可信效率基线工具' },
  ctx_27a04f89ec5c: { familyKey: 'AAP-OKR-BENCH-DEPS-01', category: 'execution', isReview: false, label: 'AAP-OKR-BENCH-DEPS-01 f261a66/5225c18 fail-closed 修复' },
  ctx_1ea96f99daad: { familyKey: 'AAP-OKR-BENCH-DEPS-01', category: 'execution', isReview: false },
  ctx_9033ab2d389d: { familyKey: 'AAP-OKR-RECIPE-LATENCY-01', category: 'tooling', isReview: false, label: 'AAP-OKR-RECIPE-LATENCY-01 配方回放延迟基线' },
  ctx_766c60ed535b: { familyKey: 'AAP-OKR-RECIPE-LATENCY-01', category: 'tooling', isReview: false },
  ctx_9d773adb4ed1: { familyKey: 'AAP-OKR-LEDGER-TRACE-01', category: 'tooling', isReview: false, label: 'AAP-OKR-LEDGER-TRACE-01 账本/审批/Trace 自动验收套件基线' },
  ctx_c4449178b318: { familyKey: 'AAP-OKR-PERF-CPU-FIX-01', category: 'execution', isReview: false, label: 'AAP-OKR-PERF-CPU-FIX-01 修复空闲 CPU 采样口径' },
  ctx_69b294ab5174: { familyKey: 'AAP-OKR-PERF-CPU-FIX-01', category: 'execution', isReview: false },
  ctx_09b119bb4114: { familyKey: 'AAP-OKR-CU-MAP-01', category: 'design_doc_qa_audit', isReview: false, label: 'AAP-OKR-CU-MAP-01 Computer Use 任务映射与缺口文档' },
  ctx_96dad37a9074: { familyKey: 'AAP-OKR-CU-MAP-01', category: 'design_doc_qa_audit', isReview: false },
  ctx_2a9ce458cb3d: { familyKey: 'AAP-OKR-PERF-120M-02', category: 'execution', isReview: false, label: 'AAP-OKR-PERF-120M-02 正式 120 分钟 Hub 基线（次跑）' },

  // Review families (earliest 5 by firstStartedAt enter fixed 20; remaining 10 excluded by chronological cap)
  ctx_32994ef9f7cc: { familyKey: 'REV-DS-01', category: 'independent_review', isReview: true, label: 'AAP-OKR-DS-01 独立复核' },
  ctx_3bb4e1d733b2: { familyKey: 'REV-DS-01', category: 'independent_review', isReview: true },
  ctx_1225ca78ba5e: { familyKey: 'REV-DS-01', category: 'independent_review', isReview: true },
  ctx_fe1231dd60ff: { familyKey: 'REV-DS-QA-01-9660e52', category: 'independent_review', isReview: true, label: 'AAP-OKR-DS-QA-01 9660e52 独立复核' },
  ctx_58d442a5094e: { familyKey: 'REV-DS-QA-01-9660e52', category: 'independent_review', isReview: true },
  ctx_3019204b4d65: { familyKey: 'REV-DS-QA-01-9660e52', category: 'independent_review', isReview: true },
  ctx_e24e73dd67e7: { familyKey: 'REV-PERF-01-40ee476', category: 'independent_review', isReview: true, label: 'AAP-OKR-PERF-01 独立复核（40ee476）' },
  ctx_0c17b862e281: { familyKey: 'REV-RECIPE-01', category: 'independent_review', isReview: true, label: 'RECIPE-01 独立复核（f3329e0 / 76ad5ab 增量）' },
  ctx_dc715cfccda1: { familyKey: 'REV-RECIPE-01', category: 'independent_review', isReview: true },
  ctx_a32b43b101a2: { familyKey: 'REV-PERF-01-46c1486', category: 'independent_review', isReview: true, label: 'AAP-OKR-PERF-01 46c1486 增量独立复核' },
  ctx_8a293fa0427d: { familyKey: 'REV-BENCH-GATE-01', category: 'independent_review', isReview: true, label: 'AAP-OKR-BENCH-GATE-01 6b8f668 独立复核' },
  ctx_fa3bf874d52a: { familyKey: 'REV-PANEL-PERF-01', category: 'independent_review', isReview: true, label: 'AAP-OKR-PANEL-PERF-01 3e55640 独立复核' },
  ctx_e76b942b1074: { familyKey: 'REV-BENCH-DEPS-f261a66', category: 'independent_review', isReview: true, label: 'AAP-OKR-BENCH-DEPS-01 f261a66 独立复核' },
  ctx_d573cdcf0c50: { familyKey: 'REV-CI-BASELINE-01', category: 'independent_review', isReview: true, label: 'AAP-OKR-CI-BASELINE-01 b615bf2 独立复核' },
  ctx_2ef4e1c5e110: { familyKey: 'REV-BENCH-DEPS-5225c18', category: 'independent_review', isReview: true, label: 'AAP-OKR-BENCH-DEPS-01 5225c18 独立复核' },
  ctx_1ab87650dc1b: { familyKey: 'REV-LEDGER-TRACE-01', category: 'independent_review', isReview: true, label: 'AAP-OKR-LEDGER-TRACE-01 bc192ee 独立复核' },
  ctx_8bc685af50c1: { familyKey: 'REV-CU-MAP-da7f324', category: 'independent_review', isReview: true, label: 'AAP-OKR-CU-MAP-01 da7f324 独立复核' },
  ctx_ea3ee0e02ae6: { familyKey: 'REV-RECIPE-LATENCY-01', category: 'independent_review', isReview: true, label: 'AAP-OKR-RECIPE-LATENCY-01 bca7199 独立复核' },
  ctx_8b0f5b114470: { familyKey: 'REV-CU-MAP-37869bb', category: 'independent_review', isReview: true, label: 'AAP-OKR-CU-MAP-01 37869bb 独立复核' },
  ctx_297ae3b4cb55: { familyKey: 'REV-PERF-CPU-FIX-01', category: 'independent_review', isReview: true, label: 'AAP-OKR-PERF-CPU-FIX-01 e8122bf 独立复核' },
});

/**
 * 逐任务冻结事实核对表（全部源自 item34 JSON 的 events/links 与 work JSON，禁止编造）。
 * 对于不在冻结快照中的合成/测试输入，eval 时会走通用推断回退路径。
 */
export const FROZEN_TASK_FACTS = Object.freeze({
  'AAP-OKR-DS-01': {
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'conditional_pass',
    reviewDispatchId: 'ctx_fe1231dd60ff',
    followUpReviewDispatchId: 'ctx_2f0096d5e795',
    reworkRounds: 1,
    retryAttempts: 0,
    hadTimeout: false,
    modelReceipt: 'configured=gemini-helium/effort=high; runtime=not_exposed_by_antigravity (e443)',
    commandsAndExitCodes: 'check-design-tokens=0, --self-test=0 (14/14->18/18), design-system.test=0 (5/5->7/7), check-docs=0, check-harness=0, stagehand-extension-modules.test=1 (3/4, timeout/missing ws)->0 (4/4)',
    evidencePaths: ['commit:78417b6', 'commit:c6b99b8', 'branch:5102a/aap-okr-ds-01'],
    eventAnchors: ['e263', 'e293', 'e411', 'e428', 'e443'],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: true,
      commandAndExitCode: true,
      independentReviewReceipt: true,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: 'Antigravity 运行时不暴露 runtime 字段（见 e443），无法形成 configured=runtime 硬回执。',
    },
    classificationReason: '首轮提交 78417b6 获有条件通过（e411），含 5 项整改要求；随后在 ctx_05bc6ab936e3 整改提交 c6b99b8（e428）才经 e443 终验通过，故返工轮次=1，计首次未通过。',
  },
  'AAP-OKR-RECIPE-01': {
    firstRoundExecutionOutcome: 'failed',
    reviewVerdict: 'conditional_pass',
    reviewDispatchId: 'ctx_0c17b862e281',
    followUpReviewDispatchId: 'ctx_dc715cfccda1',
    reworkRounds: 1,
    retryAttempts: 3,
    hadTimeout: false,
    modelReceipt: 'first_attempt=missing (providerResponseFailed); retry_ctx_385fca7aedcc=configured/runtime deepseek-v4.1-flash/high (e774)',
    commandsAndExitCodes: 'first_attempt=providerResponseFailed (no valid worker_done per e381); retry_ctx_385fca7aedcc: node scripts/okr-recipe-reentry-baseline.mjs=0 (193/193)',
    evidencePaths: ['commit:f3329e04ad9b0854bcfd2ee5f981217cf6552f21', 'commit:76ad5ab31ea27e63a0917e820fb8fad525ffe19d', 'branch:5102a/aap-okr-recipe-01'],
    eventAnchors: ['e269', 'e340', 'e352', 'e381', 'e735', 'e738', 'e774', 'e778', 'e790', 'e805', 'e806', 'e820'],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: false,
      commandAndExitCode: false,
      independentReviewReceipt: true,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: 'e774 的 configured/runtime 回执归属重试 ctx_385fca7aedcc，首试 ctx_87015dd8b2cd 失败无模型回执。',
      executionReport: 'e381 明确记录首试三次均 providerResponseFailed 且尚无有效 worker_done；links[] 中文本系 Orca 回填后期重试报告。',
      commandAndExitCode: '首试失败无有效执行命令与真实退出码（links[] 文本为重试回填，不可替代首试证据）。',
    },
    classificationReason: '首试 ctx_87015dd8b2cd 及两次自动重试均 providerResponseFailed 触及 3 次熔断（e381）；第 4 次 ctx_385fca7aedcc 交付 f3329e0 后初审 e790 指出 skipped/todo/cancelled 口径遗留，返工 76ad5ab（ctx_2cb4b3befe49，e805）才通过增量复核 e806。',
  },
  'REV-DS-01': {
    firstRoundExecutionOutcome: 'failed',
    reviewVerdict: 'not_independently_reviewed',
    reviewDispatchId: null,
    reworkRounds: 0,
    retryAttempts: 3,
    hadTimeout: false,
    modelReceipt: 'missing (providerResponseFailed x3 on codex deepseek-v4.1-flash/high per e381)',
    commandsAndExitCodes: 'missing (report.body 仅通用 Worker failed on an error)',
    evidencePaths: [],
    eventAnchors: ['e294', 'e316', 'e360', 'e381', 'e820'],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: false,
      commandAndExitCode: false,
      independentReviewReceipt: false,
      evidencePathOrHash: false,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: '三次 Codex 复核尝试均 providerResponseFailed，无 runtime 回执。',
      executionReport: 'links[].report.body 仅为 Orca 通用失败模板，无执行报告。',
      commandAndExitCode: '无命令与真实退出码。',
      independentReviewReceipt: '复核任务本身失败且无二次独立复核回执。',
      evidencePathOrHash: '无提交哈希、产物路径或 sha256。',
    },
    classificationReason: '首试 ctx_32994ef9f7cc 及其后续两次 Codex 尝试（ctx_3bb4e1d733b2、ctx_1225ca78ba5e）均 providerResponseFailed（e381），后续改为 Antigravity ctx_fe1231dd60ff 执行，计首次未通过。',
  },
  'AAP-OKR-PERF-01': {
    firstRoundExecutionOutcome: 'failed',
    reviewVerdict: 'conditional_pass',
    reviewDispatchId: 'ctx_e24e73dd67e7',
    followUpReviewDispatchId: 'ctx_a32b43b101a2',
    reworkRounds: 1,
    retryAttempts: 3,
    hadTimeout: false,
    modelReceipt: 'first_attempt=missing (providerResponseFailed); retry_ctx_e2de796296c0/e849=deepseek-v4.1-flash/high',
    commandsAndExitCodes: 'first_attempt=providerResponseFailed (no valid worker_done per e391/e446); retry_ctx_e2de796296c0: 30s smoke=0, negative paths=1, check-modules=1 (env)',
    evidencePaths: ['commit:40ee4766b9f0639a5a44cbcfebaef3e852b6082d', 'commit:46c1486a4c3e37bbdcec1bc9f2e1fc7d487e670a', 'branch:5102a/aap-okr-perf-01'],
    eventAnchors: ['e295', 'e329', 'e391', 'e444', 'e446', 'e736', 'e738', 'e788', 'e789', 'e812', 'e820', 'e849', 'e859'],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: false,
      commandAndExitCode: false,
      independentReviewReceipt: true,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: '首试失败无 configured/runtime 模型回执；后续重试亦未见明确 admitted/runtime 字段。',
      executionReport: 'e391/e446 记录三次尝试均 providerResponseFailed，links[] 文本系重试报告回填。',
      commandAndExitCode: '首试失败无有效执行命令与真实退出码。',
    },
    classificationReason: '首试 ctx_8646cd365a82 及两次重试（ctx_62ab08c7cdad、ctx_711a633ed24e）均 providerResponseFailed 触及熔断（e446）；第 4 次交付 40ee476 后初审 e812 为有条件通过，返工 46c1486（e849）才通过增量复核 e859。',
  },
  'AAP-OKR-DS-QA-01': {
    firstRoundExecutionOutcome: 'stopped',
    reviewVerdict: 'passed',
    reviewDispatchId: 'ctx_3019204b4d65',
    reworkRounds: 0,
    retryAttempts: 1,
    hadTimeout: false,
    modelReceipt: 'configured=gemini-helium/effort=high; runtime=not_exposed_by_antigravity',
    commandsAndExitCodes: 'first_attempt=stopped (usage limit / restartFailed per e505); retry_ctx_f6db8e67f1f3: check-design-tokens=0, design-system.test=0, verify=1 (665/667 flaky)',
    evidencePaths: ['commit:9660e52', 'docs/okr/design-system-qa.md', 'branch:5102a/aap-okr-ds-01'],
    eventAnchors: ['e450', 'e505', 'e515', 'e606', 'e654', 'e820'],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: false,
      commandAndExitCode: false,
      independentReviewReceipt: true,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: 'Antigravity 运行时不暴露 runtime 字段，仅有自报 configured=gemini-helium/effort=high。',
      executionReport: '首试 ctx_e3b9b7d264d0 因 usage limit / restartFailed 中断（e505），links[] 文本系续作 ctx_f6db8e67f1f3 报告回填。',
      commandAndExitCode: '首试中断无独立退出码回执；且不在 work 快照中。',
    },
    classificationReason: '首试 ctx_e3b9b7d264d0 触发 usage limit / restartFailed 中断（e505），续作 ctx_f6db8e67f1f3 提交 9660e52（e606）后虽通过 ctx_3019204b4d65 复核（e654），但首试未完成且发生续作重试，计首次未通过。',
  },
  'AAP-OKR-BENCH-AUDIT-01': {
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'not_reviewed',
    reviewDispatchId: null,
    reworkRounds: 0,
    retryAttempts: 0,
    hadTimeout: false,
    modelReceipt: 'self_reported=deepseek-v4.1-flash/effort=high; runtime=missing',
    commandsAndExitCodes: 'GIT_OPTIONAL_LOCKS=0 git rev-parse HEAD=0, GIT_OPTIONAL_LOCKS=0 git status --porcelain=0 (read-only audit)',
    evidencePaths: ['commit:ad4b2069004659b3b8bb0b01d4518acd5f64a252'],
    eventAnchors: ['e506', 'e606'],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: true,
      commandAndExitCode: true,
      independentReviewReceipt: false,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: '报告仅自报 model=deepseek-v4.1-flash effort=high，无 runtime/admitted 校验回执。',
      independentReviewReceipt: 'item34 与 work 快照中无该审计任务的独立复核回执。',
    },
    classificationReason: '首试一次完工（e606），但未经过独立复核；按 KR3.1 口径“未复核均计首次未通过”。',
  },
  'REV-DS-QA-01-9660e52': {
    firstRoundExecutionOutcome: 'stopped',
    reviewVerdict: 'not_independently_reviewed',
    reviewDispatchId: null,
    reworkRounds: 0,
    retryAttempts: 1,
    hadTimeout: false,
    modelReceipt: 'first_attempt=antigravity usage limit (e620), runtime=missing',
    commandsAndExitCodes: 'first_attempt=stopped (usage limit per e620); links[] retains earlier DS-01 review text',
    evidencePaths: ['commit:9660e52'],
    eventAnchors: ['e383', 'e613', 'e620', 'e654', 'e820'],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: false,
      commandAndExitCode: false,
      independentReviewReceipt: false,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: 'Antigravity 复核 worker 再次 usage limit（e620），无 runtime 回执。',
      executionReport: 'ctx_58d442a5094e 被停止且无独立失败报告（links[] 沿用同会话早期 DS-01 复核报告），亦不在 work 快照中。',
      commandAndExitCode: '首试停止无本次 9660e52 复核的命令与真实退出码。',
      independentReviewReceipt: '复核任务本身被停止且无二次独立复核回执。',
    },
    classificationReason: '首试 ctx_fe1231dd60ff/ctx_58d442a5094e 触发 usage limit 被停止（e620），改派 Codex ctx_3019204b4d65 完成（e654），计首次未通过。',
  },
  'AAP-OKR-BENCH-GATE-01': {
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'passed',
    reviewDispatchId: 'ctx_8a293fa0427d',
    reworkRounds: 0,
    retryAttempts: 0,
    hadTimeout: false,
    modelReceipt: 'configured/runtime=deepseek-v4.1-flash/high admitted (e868; self-report consistent)',
    commandsAndExitCodes: 'gate-regression.test.mjs=0 (11/11), check-harness.mjs=0, node --check (6 files)=0, git diff --check=0, validate-only=1 (env missing sdk)',
    evidencePaths: ['commit:6b8f668', 'branch:5102a/aap-okr-bench-gate-01'],
    eventAnchors: ['e657', 'e868'],
    evidence: {
      modelReceiptConsistent: true,
      executionReport: true,
      commandAndExitCode: true,
      independentReviewReceipt: true,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {},
    classificationReason: '首试 ctx_eebbe0d2b344 一次提交 6b8f668（e868），经独立复核 ctx_8a293fa0427d 无条件通过且无返工/重试，计首次通过（A0 +1）。',
  },
  'REV-RECIPE-01': {
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'not_independently_reviewed',
    reviewDispatchId: null,
    reworkRounds: 0,
    retryAttempts: 0,
    hadTimeout: false,
    modelReceipt: 'e790/e806 note codex deepseek-v4.1-flash/high; no explicit runtime/admitted token',
    commandsAndExitCodes: 'node scripts/okr-recipe-reentry-baseline.mjs=0 (42.5s, 193/193), check-harness=0, check=0, check:docs=0',
    evidencePaths: ['commit:f3329e0', 'commit:76ad5ab'],
    eventAnchors: ['e779', 'e790', 'e806'],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: true,
      commandAndExitCode: true,
      independentReviewReceipt: false,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: 'e790/e806 仅标注 codex / deepseek-v4.1-flash / high，未显式记录 runtime/admitted 校验字段。',
      independentReviewReceipt: '复核类任务在 item34 中无二次独立复核（meta-review）回执；严格口径计未复核。',
    },
    classificationReason: '单次执行产出 f3329e0 初审（e790）及同会话 76ad5ab 增量复核（e806），但无独立二次复核回执；严格 A0 计未通过（敏感性参考见报告）。',
  },
  'REV-PERF-01-40ee476': {
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'not_independently_reviewed',
    reviewDispatchId: null,
    reworkRounds: 0,
    retryAttempts: 0,
    hadTimeout: false,
    modelReceipt: 'e812 notes codex deepseek-v4.1-flash/high; no explicit runtime/admitted token',
    commandsAndExitCodes: '15/15 cold start smoke=0, negative paths=1, check-node/docs/harness=0, check-modules=1 (env)',
    evidencePaths: ['commit:40ee4766b9f0639a5a44cbcfebaef3e852b6082d'],
    eventAnchors: ['e789', 'e812'],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: true,
      commandAndExitCode: true,
      independentReviewReceipt: false,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: 'e812 未显式记录 runtime/admitted 校验字段。',
      independentReviewReceipt: '复核类任务无二次独立复核回执；严格口径计未复核。',
    },
    classificationReason: '首试产出 40ee476 有条件通过意见（e812），但无独立二次复核回执；严格 A0 计未通过（敏感性参考见报告）。',
  },
  'REV-PERF-01-46c1486': {
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'not_independently_reviewed',
    reviewDispatchId: null,
    reworkRounds: 0,
    retryAttempts: 0,
    hadTimeout: false,
    modelReceipt: 'codex deepseek-v4.1-flash/high admitted (e859)',
    commandsAndExitCodes: 'node --check=0, --self-test --json=0, 15x30s smoke=0, check-node/check-docs/check-harness=0',
    evidencePaths: ['commit:46c1486a4c3e37bbdcec1bc9f2e1fc7d487e670a'],
    eventAnchors: ['e850', 'e859'],
    evidence: {
      modelReceiptConsistent: true,
      executionReport: true,
      commandAndExitCode: true,
      independentReviewReceipt: false,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      independentReviewReceipt: '复核类任务无二次独立复核回执；严格口径计未复核。',
    },
    classificationReason: '首试完成 46c1486 增量复核且 e859 记录 admitted 回执，但无独立二次复核回执；严格 A0 计未通过（敏感性参考见报告）。',
  },
  'AAP-OKR-PERF-120M-01': {
    firstRoundExecutionOutcome: 'failed',
    reviewVerdict: 'not_reviewed',
    reviewDispatchId: null,
    reworkRounds: 0,
    retryAttempts: 0,
    hadTimeout: false,
    modelReceipt: 'missing (events >e868 truncated)',
    commandsAndExitCodes: 'node scripts/okr-perf-baseline.mjs --json --runs 15 --idle-seconds 7200 = 1 (77.27 min OOM, invalid baseline)',
    evidencePaths: ['commit:46c1486a4c3e37bbdcec1bc9f2e1fc7d487e670a', 'okr-evidence/perf-120m-46c1486.json', 'sha256:2a9509001bae396c1bce0f81746cfa264fd3e91e5548db8a557d33b9aa1128eb'],
    eventAnchors: ['e860'],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: true,
      commandAndExitCode: true,
      independentReviewReceipt: false,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: 'report.body 与可见事件（e247..e868）均无模型 runtime 回执（e869..e1307 未导出）。',
      independentReviewReceipt: '任务失败（退出码 1），无独立复核回执。',
    },
    classificationReason: '正式 120 分钟基线运行 77.27 分钟后因内存不足退出码 1，idle CPU 不可用、判定非有效基线且无独立复核，计首次未通过。',
  },
  'AAP-OKR-PANEL-PERF-01': {
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'passed',
    reviewDispatchId: 'ctx_fa3bf874d52a',
    reworkRounds: 0,
    retryAttempts: 0,
    hadTimeout: false,
    modelReceipt: 'missing (reviewer ctx_fa3bf874d52a explicitly noted no model receipt file)',
    commandsAndExitCodes: 'node scripts/okr-panel-perf-baseline.mjs --out ...panel-perf-9660e52.json = 0 (140/140), unit 9/9=0, check:harness=0, check:docs=0',
    evidencePaths: ['commit:3e55640291f2cda976163711696a43bd547fd05', 'okr-evidence/panel-perf-9660e52.json'],
    eventAnchors: [],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: true,
      commandAndExitCode: true,
      independentReviewReceipt: true,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: 'report.body 无模型回执，且复核 ctx_fa3bf874d52a 明确指出未发现独立模型回执文件；e869..e1307 未导出。',
    },
    classificationReason: '首试 ctx_83793949ad13 一次提交 3e55640，经独立复核 ctx_fa3bf874d52a 通过（附非阻塞合成 fixture 残余风险，无返工/重试），计首次通过（A0 +1）。',
  },
  'AAP-OKR-CI-BASELINE-01': {
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'passed',
    reviewDispatchId: 'ctx_d573cdcf0c50',
    reworkRounds: 0,
    retryAttempts: 0,
    hadTimeout: false,
    modelReceipt: 'missing (reviewer ctx_d573cdcf0c50 explicitly noted no model receipt)',
    commandsAndExitCodes: 'node scripts/okr-ci-baseline.mjs --no-proxy --limit 100 --output ...ci-baseline.json = 0, check:node/build/check/check:docs/check:harness=0, pnpm test=0 (49/49), test:mcp-unit=1 (env)',
    evidencePaths: ['commit:b615bf2c192df384a5a2ee2e454a2e72d3b5fde2', 'okr-evidence/ci-baseline.json'],
    eventAnchors: [],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: true,
      commandAndExitCode: true,
      independentReviewReceipt: true,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: 'report.body 无模型回执，复核 ctx_d573cdcf0c50 明确指出未发现独立模型回执；e869..e1307 未导出。',
    },
    classificationReason: '首试 ctx_f96ffa7ef8ea 一次提交 b615bf2，经独立复核 ctx_d573cdcf0c50 通过（记录非阻塞 timed_out 重复计入 otherCount 瑕疵，当前样本 timed_out=0，无返工/重试），计首次通过（A0 +1）。',
  },
  'AAP-OKR-BENCH-DEPS-01': {
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'rejected',
    reviewDispatchId: 'ctx_e76b942b1074',
    followUpReviewDispatchId: 'ctx_2ef4e1c5e110',
    reworkRounds: 1,
    retryAttempts: 0,
    hadTimeout: false,
    modelReceipt: 'reviewer ctx_e76b942b1074 checked deepseek-v4.1-flash/high; no explicit runtime/admitted token in snapshot',
    commandsAndExitCodes: 'f261a66: 5 checks=0, 31/31 tests=0 (but rejected for fail-closed defect); fix 5225c18: validate-only=0, 31/31=0, check-modules=0, check:harness=0',
    evidencePaths: ['commit:f261a66', 'commit:5225c18378556d4bb49b62a4b382c7f2993f4782'],
    eventAnchors: [],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: true,
      commandAndExitCode: true,
      independentReviewReceipt: true,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: '快照仅见复核摘要提及 deepseek-v4.1-flash/high，缺少明确 runtime/admitted 字段；e869..e1307 未导出。',
    },
    classificationReason: '首轮提交 f261a66 被独立复核 ctx_e76b942b1074 明确判定不通过（缺 baseline 历史题被静默放行，违反 fail-closed）；返工 ctx_1ea96f99daad 提交 5225c18 后才通过 ctx_2ef4e1c5e110，计首次未通过。',
  },
  'AAP-OKR-RECIPE-LATENCY-01': {
    firstRoundExecutionOutcome: 'failed',
    reviewVerdict: 'passed',
    reviewDispatchId: 'ctx_ea3ee0e02ae6',
    reworkRounds: 0,
    retryAttempts: 1,
    hadTimeout: false,
    modelReceipt: 'first_attempt=missing (providerResponseFailed); retry_ctx_766c60ed535b=configured/runtime deepseek-v4.1-flash/high (per ctx_ea3ee0e02ae6)',
    commandsAndExitCodes: 'first_attempt=providerResponseFailed; retry_ctx_766c60ed535b: --runs 30 --json=0, check:node/build/check/check:docs/check:harness/--self-test=0',
    evidencePaths: ['commit:bca71999815154d08191eb648eccfb30a3821064', 'okr-evidence/recipe-latency-76ad5ab.json'],
    eventAnchors: [],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: false,
      commandAndExitCode: false,
      independentReviewReceipt: true,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: 'ctx_ea3ee0e02ae6 核对的 configured/runtime 归属重试 ctx_766c60ed535b，不归属首试失败 ctx_9033ab2d389d。',
      executionReport: '首试 ctx_9033ab2d389d state=failed（providerResponseFailed）；links[] 报告为重试回填。',
      commandAndExitCode: '首试失败无有效执行命令与真实退出码。',
    },
    classificationReason: '首试 ctx_9033ab2d389d state=failed（providerResponseFailed）；重试 ctx_766c60ed535b 交付 bca7199 并通过 ctx_ea3ee0e02ae6，但重试不洗首试，计首次未通过。',
  },
  'AAP-OKR-LEDGER-TRACE-01': {
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'passed',
    reviewDispatchId: 'ctx_1ab87650dc1b',
    reworkRounds: 0,
    retryAttempts: 0,
    hadTimeout: false,
    modelReceipt: 'missing (events >e868 truncated)',
    commandsAndExitCodes: 'node scripts/okr-ledger-trace-baseline.mjs=0 (30/30), --out=0, --self-test=0 (17/17), check-node/docs/harness/diff=0',
    evidencePaths: ['commit:bc192ee'],
    eventAnchors: [],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: true,
      commandAndExitCode: true,
      independentReviewReceipt: true,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: 'report.body 与复核 ctx_1ab87650dc1b 均未记录模型回执；e869..e1307 未导出。',
    },
    classificationReason: '首试 ctx_9d773adb4ed1 一次提交 bc192ee，经独立复核 ctx_1ab87650dc1b 无阻塞通过（无返工/重试），计首次通过（A0 +1）。',
  },
  'AAP-OKR-PERF-CPU-FIX-01': {
    firstRoundExecutionOutcome: 'failed',
    reviewVerdict: 'passed',
    reviewDispatchId: 'ctx_297ae3b4cb55',
    reworkRounds: 0,
    retryAttempts: 1,
    hadTimeout: false,
    modelReceipt: 'missing (events >e868 truncated)',
    commandsAndExitCodes: 'first_attempt=providerResponseFailed; retry_ctx_69b294ab5174: node --check=0, okr-perf-baseline.test.ts=0 (8/8), --self-test=0, smoke=0',
    evidencePaths: ['commit:e8122bf62a4841f700fe06b5d812e02a37c8e1ed', 'branch:5102a/aap-okr-perf-01'],
    eventAnchors: [],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: false,
      commandAndExitCode: false,
      independentReviewReceipt: true,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: 'report.body 与复核 ctx_297ae3b4cb55 均未记录模型回执；e869..e1307 未导出。',
      executionReport: '首试 ctx_c4449178b318 state=failed（providerResponseFailed）；links[] 报告为重试回填。',
      commandAndExitCode: '首试失败无有效执行命令与真实退出码。',
    },
    classificationReason: '首试 ctx_c4449178b318 state=failed（providerResponseFailed）；重试 ctx_69b294ab5174 交付 e8122bf 并通过 ctx_297ae3b4cb55，但重试不洗首试，计首次未通过。',
  },
  'AAP-OKR-CU-MAP-01': {
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'rejected',
    reviewDispatchId: 'ctx_8bc685af50c1',
    followUpReviewDispatchId: 'ctx_8b0f5b114470',
    reworkRounds: 1,
    retryAttempts: 0,
    hadTimeout: false,
    modelReceipt: 'reviewer ctx_8bc685af50c1 cites deepseek-v4.1-flash effort high; no explicit runtime/admitted token in snapshot',
    commandsAndExitCodes: 'da7f324: script/test/check=0 (but rejected for hardcoded 64 vs 41); fix 37869bb: script/test/check:node/docs/harness/diff=0',
    evidencePaths: ['commit:da7f324', 'commit:37869bb043cda3c055dbedc5685f4af90170caf8'],
    eventAnchors: [],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: true,
      commandAndExitCode: true,
      independentReviewReceipt: true,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: '快照仅见复核摘要提及 deepseek-v4.1-flash/high，无明确 runtime/admitted 字段；e869..e1307 未导出。',
    },
    classificationReason: '首轮提交 da7f324 被独立复核 ctx_8bc685af50c1 明确判定不通过（gaps 文案硬编码 64 实际为 41）；返工 ctx_96dad37a9074 提交 37869bb 后才通过 ctx_8b0f5b114470，计首次未通过。',
  },
  'AAP-OKR-PERF-120M-02': {
    firstRoundExecutionOutcome: 'failed',
    reviewVerdict: 'not_reviewed',
    reviewDispatchId: null,
    reworkRounds: 0,
    retryAttempts: 0,
    hadTimeout: false,
    modelReceipt: 'missing (events >e868 truncated)',
    commandsAndExitCodes: '120m Hub baseline supervisor exit=124 (4716.188s, physical memory 19.916% < 20% redline; 0-byte stdout JSON)',
    evidencePaths: ['commit:e8122bf', 'okr-evidence/perf-120m-e8122bf.monitor.json'],
    eventAnchors: [],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: true,
      commandAndExitCode: true,
      independentReviewReceipt: false,
      evidencePathOrHash: true,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: 'report.body 无模型 runtime 回执；e869..e1307 未导出。',
      independentReviewReceipt: '运行按内存红线中止（退出码 124），无独立复核回执。',
    },
    classificationReason: '正式 120 分钟基线次跑在 4716.188s 因物理内存红线中止（exit 124，stdout JSON 0 字节），无独立复核，计首次未通过。',
  },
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

function classifyFallbackFamily(link) {
  const title = String(link.title ?? '');
  if (/独立复核|增量复核|复核/.test(title)) {
    return { familyKey: link.ref, category: 'independent_review', isReview: true, label: title };
  }
  if (/审计|audit|设计|design|\bQA\b|映射|map/i.test(title)) {
    return { familyKey: link.ref, category: 'design_doc_qa_audit', isReview: false, label: title };
  }
  if (/基线|baseline|工具|脚本/i.test(title)) {
    return { familyKey: link.ref, category: 'tooling', isReview: false, label: title };
  }
  return { familyKey: link.ref, category: 'execution', isReview: false, label: title };
}

/**
 * 严格 fail-closed 校验冻结输入结构。
 */
export function validateSourceSnapshots(item34, work) {
  if (!item34 || typeof item34 !== 'object' || Array.isArray(item34)) {
    throw new BaselineInputError('item34 输入缺失或不是 JSON 对象');
  }
  const item = item34?.result?.item;
  const links = item?.links;
  const events = item34?.result?.events;
  if (!item || typeof item !== 'object' || !Array.isArray(links) || links.length === 0) {
    throw new BaselineInputError('item34.result.item.links 缺失或为空数组');
  }
  if (!Array.isArray(events)) {
    throw new BaselineInputError('item34.result.events 缺失或不是数组');
  }
  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    if (!link || typeof link !== 'object' || typeof link.ref !== 'string' || !link.ref.trim()) {
      throw new BaselineInputError(`item34.result.item.links[${i}] 缺少有效 ref`);
    }
    if (typeof link.state !== 'string' || !link.state.trim()) {
      throw new BaselineInputError(`item34.result.item.links[${i}] 缺少有效 state`);
    }
    if (typeof link.startedAt !== 'number' || !Number.isFinite(link.startedAt)) {
      throw new BaselineInputError(`item34.result.item.links[${i}] 缺少有效 startedAt 时间戳`);
    }
  }
  if (!work || typeof work !== 'object' || Array.isArray(work)) {
    throw new BaselineInputError('work 输入缺失或不是 JSON 对象');
  }
  const workItems = work?.result?.items;
  if (!Array.isArray(workItems)) {
    throw new BaselineInputError('work.result.items 缺失或不是数组');
  }
  return { item, links, events, workItems };
}

/**
 * 从冻结快照确定性选出固定 N=20 任务集：
 * 1. 排除仅处于 working（尚未完工）的派单；
 * 2. 按逻辑任务家族归并重试链与跟进整改，锚定最早一次 dispatchId；
 * 3. 纳入全部已结算非复核类逻辑任务（按最早 startedAt、dispatchId 升序）；
 * 4. 其余名额按最早 startedAt、dispatchId 升序从独立复核类逻辑任务中补齐至 N=20，不按结果好坏挑选。
 */
export function selectFixedCohort(item34, work, { cohortSize = FIXED_COHORT_SIZE } = {}) {
  if (!Number.isInteger(cohortSize) || cohortSize <= 0) {
    throw new BaselineInputError(`cohortSize 必须为正整数，收到：${String(cohortSize)}`);
  }
  const { links, events, workItems } = validateSourceSnapshots(item34, work);
  const workByDispatch = new Map();
  for (const w of workItems) {
    if (w && typeof w.dispatchId === 'string') workByDispatch.set(w.dispatchId, w);
  }

  // Extract earliest linked timestamp per dispatch from events to handle multi-turn reused links
  const firstEventLinkedAt = new Map();
  for (const event of events) {
    if (event?.kind !== 'linked' || !Array.isArray(event?.data?.links)) continue;
    for (const raw of event.data.links) {
      if (typeof raw !== 'string' || !raw.startsWith('dispatch:')) continue;
      const id = raw.slice('dispatch:'.length);
      const prev = firstEventLinkedAt.get(id);
      if (typeof event.at === 'number' && (prev === undefined || event.at < prev)) {
        firstEventLinkedAt.set(id, event.at);
      }
    }
  }

  const settledLinks = links.filter(link => link.state !== 'working');
  const excludedWorking = links.filter(link => link.state === 'working').map(link => ({
    dispatchId: link.ref,
    title: link.title ?? null,
    state: link.state,
    reason: 'unsettled_working_dispatch',
  }));

  const families = new Map();
  for (const link of settledLinks) {
    const mapped = TASK_FAMILY_MAP[link.ref] ?? classifyFallbackFamily(link);
    const earliestAt = Math.min(
      link.startedAt,
      firstEventLinkedAt.get(link.ref) ?? link.startedAt,
    );
    const existing = families.get(mapped.familyKey);
    const linkSummary = {
      dispatchId: link.ref,
      latestDispatchId: link.latest ?? null,
      state: link.state,
      agent: link.agent ?? null,
      startedAt: new Date(link.startedAt).toISOString(),
      firstSeenAtMs: earliestAt,
      settledAt: typeof link.settledAt === 'number' ? new Date(link.settledAt).toISOString() : null,
      title: link.title ?? null,
      workspace: workByDispatch.get(link.ref)?.workspace ?? (link.latest ? workByDispatch.get(link.latest)?.workspace ?? null : null),
      inWorkSnapshot: Boolean(workByDispatch.get(link.ref) || (link.latest && workByDispatch.get(link.latest))),
    };
    if (!existing) {
      families.set(mapped.familyKey, {
        familyKey: mapped.familyKey,
        category: mapped.category,
        isReview: mapped.isReview,
        label: mapped.label ?? link.title ?? mapped.familyKey,
        firstStartedAtMs: earliestAt,
        firstDispatch: linkSummary,
        dispatches: [linkSummary],
      });
    } else {
      existing.dispatches.push(linkSummary);
      if (mapped.label) existing.label = mapped.label;
      if (
        earliestAt < existing.firstStartedAtMs
        || (earliestAt === existing.firstStartedAtMs && link.ref.localeCompare(existing.firstDispatch.dispatchId) < 0)
      ) {
        existing.firstStartedAtMs = earliestAt;
        existing.firstDispatch = linkSummary;
      }
    }
  }

  for (const family of families.values()) {
    family.dispatches.sort((a, b) => a.firstSeenAtMs - b.firstSeenAtMs || a.dispatchId.localeCompare(b.dispatchId));
  }

  const sortChrono = (a, b) => a.firstStartedAtMs - b.firstStartedAtMs || a.firstDispatch.dispatchId.localeCompare(b.firstDispatch.dispatchId);
  const nonReviewFamilies = [...families.values()].filter(f => !f.isReview).sort(sortChrono);
  const reviewFamilies = [...families.values()].filter(f => f.isReview).sort(sortChrono);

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
  return {
    selected,
    excludedWorking,
    excludedReview,
    totalSettledLinks: settledLinks.length,
    totalNonReviewFamilies: nonReviewFamilies.length,
    totalReviewFamilies: reviewFamilies.length,
    reviewQuota,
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

function deriveGenericFacts(family) {
  const first = family.firstDispatch;
  const state = first.state;
  const outcome = state === 'completed' ? 'succeeded'
    : state === 'timeout' || state === 'timed_out' ? 'timed_out'
      : state === 'stopped' ? 'stopped'
        : state === 'failed' ? 'failed'
          : 'unknown';
  return {
    firstRoundExecutionOutcome: outcome,
    reviewVerdict: 'not_reviewed',
    reviewDispatchId: null,
    reworkRounds: 0,
    retryAttempts: Math.max(0, family.dispatches.length - 1),
    hadTimeout: outcome === 'timed_out',
    modelReceipt: 'unknown',
    commandsAndExitCodes: 'unknown',
    evidencePaths: [],
    eventAnchors: [],
    evidence: {
      modelReceiptConsistent: false,
      executionReport: false,
      commandAndExitCode: false,
      independentReviewReceipt: false,
      evidencePathOrHash: false,
    },
    missingEvidenceNotes: {
      modelReceiptConsistent: '未在冻结事实表中命中，通用回退按缺失处理（fail-closed）。',
      executionReport: '未在冻结事实表中命中，通用回退按缺失处理（fail-closed）。',
      commandAndExitCode: '未在冻结事实表中命中，通用回退按缺失处理（fail-closed）。',
      independentReviewReceipt: '未在冻结事实表中命中，通用回退按缺失处理（fail-closed）。',
      evidencePathOrHash: '未在冻结事实表中命中，通用回退按缺失处理（fail-closed）。',
    },
    classificationReason: '未命中冻结事实表，按 fail-closed 保守计未通过与缺证。',
  };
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
    const curated = FROZEN_TASK_FACTS[family.familyKey];
    const facts = curated ?? deriveGenericFacts(family);
    const acceptance = evaluateTaskAcceptance(facts);
    const evidenceCheck = evaluateEvidenceCompleteness(facts.evidence);
    return {
      index: index + 1,
      taskId: family.familyKey,
      label: family.label,
      category: family.category,
      firstDispatchId: family.firstDispatch.dispatchId,
      allDispatchIds: family.dispatches.map(d => d.dispatchId),
      latestDispatchId: family.dispatches[family.dispatches.length - 1]?.latestDispatchId
        ?? family.dispatches[family.dispatches.length - 1]?.dispatchId
        ?? null,
      agent: family.firstDispatch.agent,
      workspace: family.firstDispatch.workspace,
      firstStartedAt: new Date(family.firstStartedAtMs).toISOString(),
      firstRoundStateRaw: family.firstDispatch.state,
      firstRoundExecutionOutcome: facts.firstRoundExecutionOutcome,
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
      classificationReason: facts.classificationReason,
      inWorkSnapshot: family.firstDispatch.inWorkSnapshot,
    };
  });

  const metrics = computeAcceptanceMetrics(tasks, { expectedDenominator: cohortSize });
  const nonReviewTasks = tasks.filter(t => t.category !== 'independent_review');
  const nonReviewAccepted = nonReviewTasks.filter(t => t.firstPassAccepted).length;
  const reviewTasksCompletedFirstTry = tasks.filter(
    t => t.category === 'independent_review' && t.firstRoundExecutionOutcome === 'succeeded' && t.retryAttempts === 0,
  ).length;

  return {
    schemaVersion: 1,
    kind: 'okr-agent-acceptance-baseline',
    kr: 'KR3.1',
    generatedAt,
    command,
    git: repoMeta ?? getGitMetadata(),
    sources: sourceMeta,
    selectionRule: {
      cohortSize,
      excludeStates: ['working'],
      dedupeBy: 'logical_task_family_anchored_to_first_attempt',
      rule: '纳入全部已结算的非复核类逻辑任务（15 个），再按最早 startedAt/dispatchId 升序纳入独立复核类逻辑任务补齐至 20 个；禁止按验收好坏挑选。',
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
        note: '仅作参考：若剔除 5 个复核类任务只看 15 个非复核任务。正式 A0 仍以固定 20 任务为准。',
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
        ? `item34 仅导出了前 ${events.length} 条事件（${events[0]?.id}..${events[events.length - 1]?.id}），缺失 ${nextCursor} 之后至 ${lastEventId} 的事件正文，导致后段任务可能缺少评论锚点与 admitted/runtime 模型回执。`
        : null,
      knownSnapshotQuirks: [
        'Orca 在同一 task 重试或同会话续作时，会将后期成功/最新报告回填到早期 failed/stopped dispatch 的 links[].report；脚本严格以事件锚点与首试 state 为准，不以重试报告洗白首试。',
        'ctx_e3b9b7d264d0 与 ctx_fe1231dd60ff（stopped）未出现在 agent-acceptance-source-work.json 快照中。',
        'work 快照含 ctx_0e507e33f812（OKR-01 原稿量化增量），未关联至 item34.links，未纳入本基线分母。',
      ],
    },
    limitations: [
      '本基线为基于 2026-12-19/20 历史 dispatch 与复核记录的回溯统计（retrospective baseline），不等同于前瞻性盲测。',
      'Q3/年末要求的 20 题盲测尚未执行，当前无盲测数据。',
      '证据完整率未达 100% 主要受两项客观因素制约：Antigravity 运行时不暴露 runtime 字段；item34 快照仅导出前 50 条事件且早期部分任务缺少独立模型回执文件。',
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
