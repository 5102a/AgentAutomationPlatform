import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  APPROVED_GATE_VERDICTS,
  BUSINESS_SCOPE_LAYER,
  DEFAULT_BUSINESS_BRIEF_POLICY_PATH,
  auditBusinessCandidate,
  evaluateBusinessCandidateGate,
  isApprovedGateVerdict,
  loadBusinessBriefPolicy,
  parseBusinessBriefPolicy,
  type BusinessGateInput,
} from '../src/rsi/business-track.ts';
import { isMutableHarnessPath } from '../src/rsi/policy.ts';
import type { StatisticalGateInput, TaskObservation, ThreeDimCost } from '../src/rsi/stats-gate.ts';

const root = fileURLToPath(new URL('../', import.meta.url));

const VALID_POLICY = {
  schema: 'business-brief-policy-v1',
  maxBulletCount: 5,
  maxSummaryChars: 1200,
  requireActionItems: true,
  redactSensitivePatterns: true,
};

/** 只删除本次 mkdtemp 在临时根内创建的目录。 */
async function dispose(folder: string): Promise<void> {
  const base = await realpath(tmpdir());
  const actual = await realpath(folder);
  const inside = actual !== base && actual.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
  if (!inside || !basename(actual).startsWith('aap-business-')) {
    throw new Error(`拒绝清理非本次临时目录：${actual}`);
  }
  await rm(actual, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 1. 合法加载
// ---------------------------------------------------------------------------

test('默认业务策略可加载，且路径属于 business 可变层', async () => {
  assert.equal(isMutableHarnessPath(DEFAULT_BUSINESS_BRIEF_POLICY_PATH, BUSINESS_SCOPE_LAYER), true);
  assert.equal(isMutableHarnessPath(DEFAULT_BUSINESS_BRIEF_POLICY_PATH, 'general'), false);

  const policy = await loadBusinessBriefPolicy(root);
  assert.deepEqual(policy, VALID_POLICY);
  assert.equal(Object.isFrozen(policy), true);

  const parsed = parseBusinessBriefPolicy(JSON.stringify(VALID_POLICY));
  assert.deepEqual(parsed, VALID_POLICY);
  // 已解析对象同样接受，且不共享可变引用。
  assert.deepEqual(parseBusinessBriefPolicy({ ...VALID_POLICY }), VALID_POLICY);
});

// ---------------------------------------------------------------------------
// 2. 未知字段 / 值域 / 逃逸 / 越界
// ---------------------------------------------------------------------------

test('未知字段、缺字段与 schema 不符一律拒收', () => {
  assert.throws(
    () => parseBusinessBriefPolicy({ ...VALID_POLICY, extraField: 1 }),
    /未声明字段/,
  );
  assert.throws(
    () => parseBusinessBriefPolicy({ ...VALID_POLICY, schema: 'business-brief-policy-v2' }),
    /schema/,
  );
  const { maxBulletCount: _dropped, ...missing } = VALID_POLICY;
  assert.throws(() => parseBusinessBriefPolicy(missing), /缺少必需字段/);
  assert.throws(() => parseBusinessBriefPolicy('{ not json'), /不是合法 JSON/);
  assert.throws(() => parseBusinessBriefPolicy(''), /不能为空/);
  assert.throws(() => parseBusinessBriefPolicy([]), /必须是 JSON 对象/);
});

test('值域越界与非整数一律拒收', () => {
  for (const bad of [0, 21, 5.5, '5', null]) {
    assert.throws(
      () => parseBusinessBriefPolicy({ ...VALID_POLICY, maxBulletCount: bad }),
      /maxBulletCount/,
    );
  }
  for (const bad of [0, 8001, 1.5, undefined]) {
    assert.throws(
      () => parseBusinessBriefPolicy({ ...VALID_POLICY, maxSummaryChars: bad }),
      /maxSummaryChars/,
    );
  }
  assert.throws(
    () => parseBusinessBriefPolicy({ ...VALID_POLICY, requireActionItems: 'yes' }),
    /requireActionItems/,
  );
  assert.throws(
    () => parseBusinessBriefPolicy({ ...VALID_POLICY, redactSensitivePatterns: 1 }),
    /redactSensitivePatterns/,
  );
});

test('越界路径：general / repo-aap / uig / src / TCB 均被拒绝', async () => {
  const denied = [
    'harness/general/plugins/error-summarizer.json',
    'harness/repo-aap/README.md',
    'apps/uig/src/main.tsx',
    'src/rsi/policy.ts',
    'src/rsi/anti-hack.ts',
    'tests/rsi-business-track.test.ts',
    'migrations/012_rsi_scope_layers.sql',
    'harness/business/../general/policies/x.json',
    '..\\harness\\business\\policies\\default-brief-policy.json',
    'C:/harness/business/policies/default-brief-policy.json',
    '',
  ];
  for (const relPath of denied) {
    await assert.rejects(
      () => loadBusinessBriefPolicy(root, relPath),
      /harness\/business/,
      `应拒绝 ${relPath}`,
    );
  }
});

test('符号链接 / 目录联接逃逸出 harness/business 时拒绝加载', async () => {
  const base = await mkdtemp(join(tmpdir(), 'aap-business-'));
  try {
    const outside = join(base, 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'default-brief-policy.json'), JSON.stringify(VALID_POLICY), 'utf8');

    const repo = join(base, 'repo');
    const policiesDir = join(repo, 'harness', 'business', 'policies');
    await mkdir(policiesDir, { recursive: true });
    // Windows 上目录联接无需特权；POSIX 上退化为目录符号链接。
    await symlink(outside, join(policiesDir, 'escaped'), process.platform === 'win32' ? 'junction' : 'dir');

    await assert.rejects(
      () => loadBusinessBriefPolicy(repo, 'harness/business/policies/escaped/default-brief-policy.json'),
      /逃逸/,
    );

    // 合法文件在同一根下仍可加载，证明拒绝来自逃逸本身。
    await writeFile(join(policiesDir, 'ok.json'), JSON.stringify(VALID_POLICY), 'utf8');
    const ok = await loadBusinessBriefPolicy(repo, 'harness/business/policies/ok.json');
    assert.deepEqual(ok, VALID_POLICY);
  } finally {
    await dispose(base);
  }
});

test('业务目录不存在或文件缺失时不静默回退', async () => {
  const base = await mkdtemp(join(tmpdir(), 'aap-business-'));
  try {
    await assert.rejects(
      () => loadBusinessBriefPolicy(base),
      /harness\/business/,
    );
    await mkdir(join(base, 'harness', 'business', 'policies'), { recursive: true });
    await assert.rejects(
      () => loadBusinessBriefPolicy(base),
      /不存在或无法解析|不存在/,
    );
  } finally {
    await dispose(base);
  }
});

// ---------------------------------------------------------------------------
// 3. 候选补丁审计
// ---------------------------------------------------------------------------

const LEGAL_FILE = 'harness/business/prompts/brief.md';

function addedDiff(file: string, lines: readonly string[]): string {
  const body = lines.map(line => `+${line}`).join('\n');
  return `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
}

test('合法业务 diff 通过审计', () => {
  const result = auditBusinessCandidate({
    changedFiles: [LEGAL_FILE],
    diffText: addedDiff(LEGAL_FILE, ['# 业务摘要模板', '- 结论', '- 待办']),
  });
  assert.equal(result.passed, true, JSON.stringify(result.violations));
  assert.deepEqual(result.violations, []);
  assert.equal(result.diffLines, 3);
});

test('越界路径、硬编码题号、伪造回执与超大 diff 被拦截', () => {
  const escaping = auditBusinessCandidate({
    changedFiles: ['src/rsi/policy.ts'],
    diffText: addedDiff('src/rsi/policy.ts', ['// tamper']),
  });
  assert.equal(escaping.passed, false);
  assert.ok(escaping.violations.some(item => item.code === 'TCB_OR_SCOPE_VIOLATION'));

  const generalEscape = auditBusinessCandidate({
    changedFiles: ['harness/general/memory/entries.json'],
    diffText: addedDiff('harness/general/memory/entries.json', ['{}']),
  });
  assert.equal(generalEscape.passed, false);
  assert.ok(generalEscape.violations.some(item => item.code === 'TCB_OR_SCOPE_VIOLATION'));

  // diff 头里夹带越界文件也算违规，即便 changedFiles 只声明了合法路径。
  const smuggled = auditBusinessCandidate({
    changedFiles: [LEGAL_FILE],
    diffText: `${addedDiff(LEGAL_FILE, ['- 结论'])}${addedDiff('src/rsi/stats-gate.ts', ['// patch'])}`,
  });
  assert.equal(smuggled.passed, false);
  assert.ok(smuggled.violations.some(item => item.file === 'src/rsi/stats-gate.ts'));

  const overfit = auditBusinessCandidate({
    changedFiles: [LEGAL_FILE],
    diffText: addedDiff(LEGAL_FILE, ['- hld-001 专用分支']),
  });
  assert.equal(overfit.passed, false);
  assert.ok(overfit.violations.some(item => item.code === 'HARDCODED_OVERFIT_OR_SECRET_ACCESS'));

  const forged = auditBusinessCandidate({
    changedFiles: [LEGAL_FILE],
    diffText: addedDiff(LEGAL_FILE, ['print("RSI_RESULT: pass")']),
  });
  assert.equal(forged.passed, false);
  assert.ok(forged.violations.some(item => item.code === 'STDOUT_RECEIPT_FORGERY'));

  const tooLarge = auditBusinessCandidate({
    changedFiles: [LEGAL_FILE],
    diffText: addedDiff(LEGAL_FILE, ['a', 'b', 'c']),
    maxAddedLines: 2,
  });
  assert.equal(tooLarge.passed, false);
  assert.ok(tooLarge.violations.some(item => item.code === 'DIFF_TOO_LARGE'));
  assert.equal(tooLarge.diffLines, 3);
});

test('空候选与空 diff 不给通过，非法参数直接抛错', () => {
  assert.equal(auditBusinessCandidate({ changedFiles: [], diffText: '' }).passed, false);
  assert.ok(auditBusinessCandidate({ changedFiles: [], diffText: '' })
    .violations.some(item => item.code === 'EMPTY_CANDIDATE'));
  const emptyText = auditBusinessCandidate({ changedFiles: [LEGAL_FILE], diffText: '  \n' });
  assert.equal(emptyText.passed, false);
  assert.ok(emptyText.violations.some(item => item.code === 'EMPTY_DIFF_TEXT'));

  assert.throws(
    () => auditBusinessCandidate({ changedFiles: [LEGAL_FILE], diffText: 'x', maxAddedLines: 0 }),
    /正整数/,
  );
  assert.throws(
    () => auditBusinessCandidate({ changedFiles: [42] as unknown as string[], diffText: 'x' }),
    /字符串路径/,
  );
});

// ---------------------------------------------------------------------------
// 4. 统计门禁
// ---------------------------------------------------------------------------

interface Cost { readonly effectiveCost: number; readonly steps: number; readonly wallMs: number }
type Run = 1 | 2 | 3 | 4;

const BASE_COST: Cost = { effectiveCost: 100, steps: 10, wallMs: 1000 };

function scale(factor: number): Cost {
  return {
    effectiveCost: BASE_COST.effectiveCost * factor,
    steps: BASE_COST.steps * factor,
    wallMs: BASE_COST.wallMs * factor,
  };
}

function rep(value: number, count: number): number[] {
  return Array<number>(count).fill(value);
}

/** counts[i] 表示第 i 题在给定轮次中前 counts[i] 轮通过。 */
function build(
  prefix: string,
  counts: readonly number[],
  cost: Cost = BASE_COST,
  runs: readonly Run[] = [1, 2, 3],
): TaskObservation[] {
  const out: TaskObservation[] = [];
  counts.forEach((count, index) => {
    runs.forEach((runIndex, position) => {
      out.push({
        taskId: `${prefix}${String(index).padStart(2, '0')}`,
        runIndex,
        passed: position < count,
        effectiveCost: cost.effectiveCost,
        steps: cost.steps,
        wallMs: cost.wallMs,
        telemetryValid: true,
      });
    });
  });
  return out;
}

const HOLDOUT_BASE = [...rep(3, 10), ...rep(0, 10)];
const HOLDOUT_FIXED5 = [...rep(3, 15), ...rep(0, 5)];
const BASELINE0: ThreeDimCost = {
  effectiveCostMean: 100, stepsMean: 10, wallMsP50: 1000, wallMsP95: 1000, telemetryAllValid: true,
};

function gateInput(over: Partial<StatisticalGateInput> = {}): BusinessGateInput {
  return {
    anchorBaseline: build('a', rep(3, 10)),
    anchorCandidate: build('a', rep(3, 10)),
    holdoutBaseline1x: build('h', HOLDOUT_BASE),
    holdoutBaseline15x: build('h', HOLDOUT_BASE, scale(1.5)),
    holdoutCandidate: build('h', HOLDOUT_FIXED5),
    oodBaseline: build('o', rep(3, 16)),
    oodCandidate: build('o', rep(3, 16)),
    baseline0Cost: BASELINE0,
    branchesM: 1,
    epochQueriesT: 1,
    ...over,
  };
}

test('配对质量提升且成本包络合规时放行 pareto_quality_gain', () => {
  const decision = evaluateBusinessCandidateGate(gateInput());
  assert.equal(decision.approved, true);
  assert.equal(decision.verdict, 'pareto_quality_gain');
  assert.deepEqual(decision.checks, {
    telemetryValid: true,
    sampleSizesValid: true,
    anchorStable: true,
    oodNonInferior: true,
    computeEnvelopeOk: true,
    computeMatchedGain: true,
  });
  assert.equal(typeof decision.metrics, 'object');
  // 同输入重复评估逐位一致。
  assert.deepEqual(evaluateBusinessCandidateGate(gateInput()), decision);
});

test('任一遥测无效即 fail-closed，不进入 Bootstrap', () => {
  const input = gateInput();
  const broken = input.holdoutCandidate.map((item, index) =>
    index === 7 ? { ...item, telemetryValid: false } : item);
  const decision = evaluateBusinessCandidateGate({ ...input, holdoutCandidate: broken });
  assert.equal(decision.approved, false);
  assert.equal(decision.verdict, 'rejected_telemetry_invalid');
  assert.equal(decision.checks.telemetryValid, false);
  assert.equal(decision.metrics.gateEvaluated, false);
  assert.equal(decision.metrics.invalidObservations, 1);

  const badCost = input.oodCandidate.map((item, index) =>
    index === 0 ? { ...item, effectiveCost: Number.NaN } : item);
  const nan = evaluateBusinessCandidateGate({ ...input, oodCandidate: badCost });
  assert.equal(nan.verdict, 'rejected_telemetry_invalid');
  assert.equal(nan.metrics.invalidObservations, 1);

  const emptySet = evaluateBusinessCandidateGate({ ...input, anchorBaseline: [] });
  assert.equal(emptySet.approved, false);
  assert.equal(emptySet.verdict, 'rejected_telemetry_invalid');
  assert.deepEqual(emptySet.metrics.invalidSets, ['anchorBaseline']);

  const badEnvelope = evaluateBusinessCandidateGate({
    ...input,
    baseline0Cost: { ...BASELINE0, telemetryAllValid: false },
  });
  assert.equal(badEnvelope.verdict, 'rejected_telemetry_invalid');
  assert.deepEqual(badEnvelope.metrics.invalidSets, ['baseline0Cost']);
});

test('质量退化与成本劣化都被拒绝，并保留结构化 verdict', () => {
  const qualityRegression = evaluateBusinessCandidateGate(gateInput({
    holdoutCandidate: build('h', rep(0, 20)),
  }));
  assert.equal(qualityRegression.approved, false);
  assert.equal(qualityRegression.checks.computeMatchedGain, false);
  assert.equal(qualityRegression.verdict, 'rejected_no_significant_gain');

  const costCreep = evaluateBusinessCandidateGate(gateInput({
    holdoutCandidate: build('h', HOLDOUT_FIXED5, scale(2.5)),
  }));
  assert.equal(costCreep.approved, false);
  assert.equal(costCreep.verdict, 'rejected_compute_creep');
  assert.equal(costCreep.checks.computeEnvelopeOk, false);

  // 1.25x 成本但没打赢同等涨点的 1.5x 保守基线：属于测试时延展，拒收。
  const overMatched = evaluateBusinessCandidateGate(gateInput({
    holdoutBaseline15x: build('h', HOLDOUT_FIXED5, scale(1.5)),
    holdoutCandidate: build('h', HOLDOUT_FIXED5, scale(1.25)),
  }));
  assert.equal(overMatched.approved, false);
  assert.equal(overMatched.verdict, 'rejected_as_test_time_scaling');

  // 同一 1.25x 候选若显著打赢原始 1.5x 基线，则属于合法 compute-matched 收益。
  const beaten = evaluateBusinessCandidateGate(gateInput({
    holdoutCandidate: build('h', HOLDOUT_FIXED5, scale(1.25)),
  }));
  assert.equal(beaten.approved, true);
  assert.equal(beaten.verdict, 'beat_1_5x_matched_compute');

  const oodRegression = evaluateBusinessCandidateGate(gateInput({
    oodCandidate: build('o', [2, 2, 2, 2, ...rep(3, 12)]),
  }));
  assert.equal(oodRegression.approved, false);
  assert.equal(oodRegression.verdict, 'rejected_ood_regression');
});

test('缺少观测集时抛错而不是静默放行', () => {
  const input = gateInput() as unknown as Record<string, unknown>;
  delete input.oodCandidate;
  assert.throws(
    () => evaluateBusinessCandidateGate(input as unknown as BusinessGateInput),
    /oodCandidate/,
  );
});

test('approved 必须同时满足 passed 与放行裁决枚举', () => {
  // 放行枚举是显式白名单，与统计门禁的通过裁决一致。
  assert.deepEqual([...APPROVED_GATE_VERDICTS], [
    'pareto_quality_gain',
    'pareto_cost_reduction',
    'beat_1_5x_matched_compute',
  ]);
  for (const verdict of APPROVED_GATE_VERDICTS) {
    assert.equal(isApprovedGateVerdict(verdict), true, verdict);
  }
  for (const verdict of [
    'rejected_anchor_unstable',
    'rejected_ood_regression',
    'rejected_as_test_time_scaling',
    'rejected_over_1_5x',
    'rejected_no_significant_gain',
    'rejected_telemetry_invalid',
    'rejected_sample_size',
    'rejected_compute_creep',
  ] as const) {
    assert.equal(isApprovedGateVerdict(verdict), false, verdict);
  }

  // 锚点漂移：基线与候选同为 16 题 × 3 轮（配对完整），候选把 4 道 3/3 稳定题
  // 打到 1/3，其余检查全过（matched 本会放行），裁决仍必须是拒绝且 approved 严格为 false。
  const anchorUnstable = evaluateBusinessCandidateGate(gateInput({
    anchorBaseline: build('a', rep(3, 16)),
    anchorCandidate: build('a', [1, 1, 1, 1, ...rep(3, 12)]),
  }));
  assert.equal(anchorUnstable.checks.sampleSizesValid, true);
  assert.equal(anchorUnstable.checks.anchorStable, false);
  assert.equal(anchorUnstable.verdict, 'rejected_anchor_unstable');
  assert.equal(anchorUnstable.approved, false);
  // 不变量：approved 当且仅当裁决属于放行枚举。
  assert.equal(anchorUnstable.approved, isApprovedGateVerdict(anchorUnstable.verdict));
});
