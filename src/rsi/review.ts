import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { harnessContextStage, harnessGuardrailsStage, harnessSkillsStage, heartbeatStage, previewCacheStage } from './plan.ts';

export type ReviewEvaluatorKind = 'rsi-eval' | 'roadmap';
export type ReviewState = 'running' | 'failed' | 'passed';

export interface TraceReference {
  readonly taskId: string;
  readonly version: number;
  readonly cursor: number;
  readonly events: readonly string[];
  readonly preview?: { readonly artifactId: string; readonly sha256: string; readonly workflow: string; readonly cacheControl: string };
}

export interface RegisteredRecipe {
  readonly id: string;
  readonly stages: readonly string[];
  readonly evaluator: ReviewEvaluatorKind;
  readonly checks: readonly string[];
  readonly improvements?: readonly string[];
  readonly supersedes?: string;
}

const SSE_CHECKS = [
  'cursorQueries', 'replayed', 'missingStatus', 'invalidCursorStatus', 'traceCursor',
] as const;
const PHASE05_CHECKS = ['traceRetained', 'pathBound', 'receiptBound'] as const;
const AAP_STAGES = [
  '03-aap-phase-01', '04-aap-phase-02', '05-aap-phase-03',
  '06-aap-phase-04', '07-aap-phase-05', '08-aap-phase-06', '09-aap-phase-07',
  '10-aap-phase-08',
] as const;

// The stage row's trace-derived work order is its dedupe key. Evaluations and
// the execution ledger keep the stage's original authoritative id so already
// persisted attempts and T3 activity are never invalidated by this draft.
const AUTHORITATIVE_WORK_ORDERS: Readonly<Record<string, string>> = {
  '07-aap-phase-05': 'aap-phase-05',
  '08-aap-phase-06': 'aap-phase-06',
  '09-aap-phase-07': 'aap-phase-07',
  '10-aap-phase-08': 'aap-phase-08',
};

export function stageWorkOrder(stage: string): string {
  return AUTHORITATIVE_WORK_ORDERS[stage] ?? stage;
}

// Only these recipes may ever produce an automatic promotion. A stage or recipe
// missing here keeps its evidence and waits; it is never promoted by guesswork.
export const reviewRecipes: readonly RegisteredRecipe[] = [
  {
    id: 'sse-cursor-v1',
    stages: ['01-cursor-query'],
    evaluator: 'rsi-eval',
    checks: SSE_CHECKS,
  },
  {
    id: 'sse-drain-v1',
    stages: ['02-drain-backlog'],
    evaluator: 'rsi-eval',
    checks: SSE_CHECKS,
  },
  {
    id: 'sse-heartbeat-v2',
    stages: [heartbeatStage],
    evaluator: 'rsi-eval',
    checks: ['replayed', 'idleHeartbeat', 'heartbeatIsComment', 'missingStatus', 'invalidCursorStatus'],
    improvements: ['idleHeartbeat', 'heartbeatIsComment'],
    supersedes: 'sse-heartbeat-v1',
  },
  {
    id: 'sse-heartbeat-v1',
    stages: [heartbeatStage],
    evaluator: 'rsi-eval',
    checks: ['replayed', 'idleHeartbeat', 'heartbeatIsComment', 'missingStatus', 'invalidCursorStatus'],
  },
  {
    id: 'preview-no-store-v1',
    stages: [previewCacheStage],
    evaluator: 'rsi-eval',
    checks: ['headNoStore', 'rangeNoStore', 'headContract', 'rangeContract', 'missingVersion', 'integrityGuard'],
    improvements: ['headNoStore', 'rangeNoStore'],
  },
  {
    id: 'harness-context-v1',
    stages: [harnessContextStage],
    evaluator: 'rsi-eval',
    checks: [
      'docsLinksValid', 'existingContractsIntact', 'harnessDocPresent',
      'contextNavigationLinked', 'moduleBoundariesCovered',
    ],
    improvements: ['harnessDocPresent', 'contextNavigationLinked', 'moduleBoundariesCovered'],
  },
  {
    id: 'harness-skills-v1',
    stages: [harnessSkillsStage],
    evaluator: 'rsi-eval',
    checks: ['docsLinksValid', 'harnessDocPresent', 'skillsFrontmatterValid', 'coreSkillsComplete', 'skillsIndexed'],
    improvements: ['skillsFrontmatterValid', 'coreSkillsComplete', 'skillsIndexed'],
  },
  {
    id: 'harness-guardrails-v1',
    stages: [harnessGuardrailsStage],
    evaluator: 'rsi-eval',
    checks: [
      'docsLinksValid', 'skillsFrontmatterValid', 'guardrailRunsClean',
      'guardrailCatchesViolations', 'launcherAndPkgWired', 'harnessTestPasses',
    ],
    improvements: ['guardrailRunsClean', 'guardrailCatchesViolations', 'launcherAndPkgWired', 'harnessTestPasses'],
  },
  {
    id: 'phase05-independent-v1',
    stages: ['07-aap-phase-05'],
    evaluator: 'rsi-eval',
    checks: PHASE05_CHECKS,
  },
  {
    id: 'aap-roadmap-v1',
    stages: AAP_STAGES,
    evaluator: 'roadmap',
    checks: [],
  },
];

export function recipeForStage(
  stage: string,
  evaluator: ReviewEvaluatorKind = 'rsi-eval',
): RegisteredRecipe | undefined {
  return reviewRecipes.find(recipe =>
    recipe.evaluator === evaluator && recipe.stages.includes(stage));
}

export function recipeById(id: string): RegisteredRecipe | undefined {
  return reviewRecipes.find(recipe => recipe.id === id);
}

function traceReference(value: TraceReference): TraceReference {
  if (!value || typeof value !== 'object') throw new Error('缺少真实 Trace。');
  if (typeof value.taskId !== 'string' || value.taskId.length < 1) {
    throw new Error('Trace 任务 id 无效。');
  }
  if (!Number.isInteger(value.version) || value.version < 1) {
    throw new Error('Trace 版本无效。');
  }
  if (!Number.isInteger(value.cursor) || value.cursor < 0) {
    throw new Error('Trace 游标无效。');
  }
  if (!Array.isArray(value.events) || value.events.some(event => typeof event !== 'string')) {
    throw new Error('Trace 事件类型无效。');
  }
  return value;
}

// One stable work order per stage and real trace. Restarting with the same
// trace therefore resolves to the same work order instead of dispatching again.
export function workOrderKey(stage: string, trace: TraceReference): string {
  const value = traceReference(trace);
  return `rsi:${stage}:${value.taskId}:v${value.version}:c${value.cursor}`;
}

export interface ReviewReceipt {
  readonly recipeId: string;
  readonly workOrder: string;
  readonly baseSha: string;
  readonly candidateSha: string;
  readonly evaluator: string;
  readonly checks: Record<string, boolean>;
  readonly baselineChecks?: Record<string, boolean>;
  // Optional peer metrics (for example RSI bench aggregates). They never take
  // part in the boolean check gate and are stored alongside the receipt.
  readonly metrics?: Record<string, unknown>;
  readonly at: string;
  readonly stage?: string;
  readonly attemptId?: string;
}

export interface ReviewEvaluationInput {
  readonly recipe: RegisteredRecipe;
  readonly stage: string;
  readonly trace: TraceReference;
  readonly workOrder: string;
  readonly baseSha: string;
  readonly candidateSha: string;
  readonly candidateDir: string;
  readonly baselineDir?: string;
  readonly attemptId?: string;
}

export interface ReviewExpectation {
  readonly stage: string;
  readonly workOrder: string;
  readonly baseSha: string;
  readonly candidateSha: string;
  readonly recipeId: string;
  readonly evaluator?: string;
}

export interface TrustedEvaluator {
  readonly id: ReviewEvaluatorKind;
  evaluate(input: ReviewEvaluationInput): Promise<ReviewReceipt>;
}

export interface ReviewOutcome {
  readonly passed: boolean;
  readonly reason?: string;
  readonly receipt?: ReviewReceipt;
}

export function checksOf(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('独立评测证据必须包含布尔检查项。');
  }
  const checks: Record<string, boolean> = {};
  for (const [name, result] of Object.entries(value)) {
    if (typeof result !== 'boolean') {
      throw new Error('每项独立评测结果都必须是布尔值。');
    }
    checks[name] = result;
  }
  return checks;
}

function recipeForExpectation(expected: ReviewExpectation) {
  const recipe = recipeById(expected.recipeId);
  if (!recipe) return { recipe: undefined, reason: '未登记可信评测配方。' } as const;
  if (!recipe.stages.includes(expected.stage)) {
    return { recipe: undefined, reason: '可信评测配方不属于该阶段。' } as const;
  }
  if (expected.evaluator && recipe.evaluator !== expected.evaluator) {
    return { recipe: undefined, reason: '可信评测配方不属于该评测入口。' } as const;
  }
  return { recipe } as const;
}

export function checkImprovement(recipe: RegisteredRecipe, baselineChecks: unknown): string | null {
  if (!recipe.improvements) return null;
  let baseline: Record<string, boolean>;
  try {
    baseline = checksOf(baselineChecks);
  } catch {
    return '缺少同一 Trace 的基线评测回执。';
  }
  if (recipe.checks.some(check => baseline[check] === undefined) ||
      recipe.checks.some(check => !recipe.improvements!.includes(check) && baseline[check] !== true)) {
    return '基线回放不完整或对照检查未通过。';
  }
  return recipe.improvements.some(check => baseline[check] === false) ? null : '候选未证明比基线有改进。';
}

export function verifyReview(receipt: ReviewReceipt, expected: ReviewExpectation): string | null {
  const { recipe, reason: recipeReason } = recipeForExpectation(expected);
  if (!recipe) return recipeReason ?? '未登记可信评测配方。';
  if (receipt.recipeId !== recipe.id) return '评测回执的配方与工作单不符。';
  if (expected.evaluator && receipt.evaluator !== expected.evaluator) {
    return '评测回执不是可信评测入口。';
  }
  if (receipt.workOrder !== expected.workOrder) return '评测回执的工作单不符。';
  if (receipt.baseSha !== expected.baseSha) return '评测回执的基线不符。';
  if (receipt.candidateSha !== expected.candidateSha) return '评测回执的候选 SHA 不符。';
  let checks: Record<string, boolean>;
  try {
    checks = checksOf(receipt.checks);
  } catch (error) {
    return error instanceof Error ? error.message : '缺少独立评测证据。';
  }
  if (Object.keys(checks).length === 0) return '缺少独立评测证据。';
  if (Object.values(checks).some(result => !result)) return '独立评测存在未通过项。';
  for (const check of recipe.checks) {
    if (checks[check] !== true) return `独立评测缺少通过证明（${check}）。`;
  }
  return checkImprovement(recipe, receipt.baselineChecks);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export interface StoredReviewEvidence {
  readonly recipe: string;
  readonly evaluator: string;
  readonly workOrder: string;
  readonly baseSha: string;
  readonly candidateSha: string;
  readonly state: string;
  readonly checks?: Record<string, boolean>;
  readonly baselineChecks?: Record<string, boolean>;
  readonly metrics?: Record<string, unknown>;
}

// Metrics are a peer of the boolean checks: they are carried through evidence
// unchanged but never relax the checks gate.
function metricsOf(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function verifyReviewEvidence(
  value: unknown,
  expected: Pick<ReviewExpectation, 'stage' | 'workOrder' | 'baseSha' | 'candidateSha'>,
): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return '缺少独立评测证据。';
  }
  const evidence = value as Partial<StoredReviewEvidence>;
  if (typeof evidence.recipe !== 'string' || evidence.recipe.length === 0) {
    return '缺少已登记的评测配方。';
  }
  if (evidence.state !== 'passed') return '独立评测尚未通过，保留等待状态。';
  if (typeof evidence.evaluator !== 'string' || evidence.evaluator.length === 0) {
    return '缺少可信评测入口。';
  }
  if (typeof evidence.workOrder !== 'string' ||
      typeof evidence.baseSha !== 'string' ||
      typeof evidence.candidateSha !== 'string') {
    return '评测证据未绑定工作单、基线或候选。';
  }
  if (!evidence.checks || typeof evidence.checks !== 'object') {
    return '缺少独立评测证据。';
  }
  // The evaluator must narrow to the approved recipe's evaluator, never an unchecked string.
  const recipe = recipeById(evidence.recipe);
  if (!recipe || !recipe.stages.includes(expected.stage)) {
    return '未登记可信评测配方。';
  }
  if (evidence.evaluator !== recipe.evaluator) return '评测回执不是可信评测入口。';
  const evaluator = recipe.evaluator;
  return verifyReview({
    recipeId: evidence.recipe,
    evaluator,
    workOrder: evidence.workOrder,
    baseSha: evidence.baseSha,
    candidateSha: evidence.candidateSha,
    checks: evidence.checks,
    ...(evidence.baselineChecks ? { baselineChecks: evidence.baselineChecks } : {}),
    at: '',
  }, {
    stage: expected.stage,
    workOrder: expected.workOrder,
    baseSha: expected.baseSha,
    candidateSha: expected.candidateSha,
    recipeId: evidence.recipe,
    evaluator,
  });
}

export interface EvaluatorRunOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeout?: number;
}

export type EvaluatorRun = (
  argv: readonly string[],
  options: EvaluatorRunOptions,
) => Promise<string>;

export interface RsiEvaluatorConfig {
  readonly node: string;
  readonly script: string;
  readonly run: EvaluatorRun;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeout?: number;
}

/**
 * Fixed independent evaluator. The argv and script are chosen by the trusted
 * supervisor, never by the candidate. Binding fields in the returned receipt
 * are taken from the persisted input, so candidate output cannot forge a work
 * order, baseline, candidate SHA, stage or attempt. A nonce is deliberately not
 * used as a security boundary: it would be readable by the evaluated code.
 */
export function createRsiEvaluator(config: RsiEvaluatorConfig): TrustedEvaluator {
  return {
    id: 'rsi-eval',
    async evaluate(input) {
      const marker = 'RSI_RESULT ';
      const replay = async (checkout: string) => {
        const stdout = await config.run([
          config.node,
          config.script,
          checkout,
          input.stage,
          input.trace.taskId,
          String(input.trace.cursor),
          String(input.trace.version),
          ...(input.trace.preview ? [JSON.stringify(input.trace.preview)] : []),
        ], {
          cwd: config.cwd ?? process.cwd(),
          ...(config.env ? { env: { ...config.env } } : {}),
          timeout: config.timeout ?? 30000,
        });
        const line = stdout.split(/\r?\n/).filter(item => item.startsWith(marker)).at(-1);
        if (!line) throw new Error('未收到绑定工作单的独立评测回执。');
        let payload: unknown;
        try {
          payload = JSON.parse(line.slice(marker.length));
        } catch {
          throw new Error('独立评测回执不是有效 JSON。');
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          throw new Error('独立评测回执格式错误。');
        }
        return checksOf((payload as { checks?: unknown }).checks);
      };
      const baselineChecks = input.baselineDir ? await replay(input.baselineDir) : undefined;
      const checks = await replay(input.candidateDir);
      return {
        recipeId: input.recipe.id,
        workOrder: input.workOrder,
        baseSha: input.baseSha,
        candidateSha: input.candidateSha,
        evaluator: 'rsi-eval',
        checks,
        ...(baselineChecks ? { baselineChecks } : {}),
        at: new Date().toISOString(),
        stage: input.stage,
        ...(input.attemptId ? { attemptId: input.attemptId } : {}),
      };
    },
  };
}

export async function runTrustedReview(
  evaluator: TrustedEvaluator,
  input: ReviewEvaluationInput,
  expected: ReviewExpectation,
): Promise<ReviewOutcome> {
  const raw = await evaluator.evaluate(input);
  // The trusted wrapper stamps the binding fields from its persisted input so a
  // receipt from any registered evaluator is bound to the real run row.
  const receipt: ReviewReceipt = {
    ...raw,
    recipeId: input.recipe.id,
    evaluator: evaluator.id,
    workOrder: input.workOrder,
    baseSha: input.baseSha,
    candidateSha: input.candidateSha,
    stage: input.stage,
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
  };
  const reason = verifyReview(receipt, expected);
  return reason === null
    ? { passed: true, receipt }
    : { passed: false, reason, receipt };
}

interface ReviewRow {
  id: string;
  stage: string;
  work_order: string;
  recipe: string;
  evaluator: string;
  state: ReviewState;
  base_sha: string;
  candidate_sha: string;
  attempt: number;
  checks: Record<string, boolean> | null;
  receipt: Record<string, unknown> | null;
  reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ReviewRecord {
  readonly id: string;
  readonly stage: string;
  readonly workOrder: string;
  readonly recipeId: string;
  readonly evaluator: string;
  readonly state: ReviewState;
  readonly baseSha: string;
  readonly candidateSha: string;
  readonly attempt: number;
  readonly checks: Record<string, boolean> | null;
  readonly receipt: Record<string, unknown> | null;
  readonly reason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

// 独立评测尝试的串行化锁键。
//
// 键空间登记（单参 bigint 与双参 (int, int) 在本仓库里是两个互不相交的命名空间，
// 这里用的是双参形式 `pg_advisory_xact_lock(<键>, hashtext(<评测绑定>))`）：
//   92614001 迁移、92614002 RSI 主进程、92614003 委派、92614004 图编辑、
//   92614005..92614008 账本、92614009 共享上下文、92614010 审批、
//   92614011 共享资源、92614012 自动放行策略、92614013 Worker 池、
//   92614014 开发轨道、92614015 独立评测尝试（本模块）。
//
// Wave 1C（P2-1）：此前这里写的是 92614009，与 `src/postgres/context.ts:60` 的
// `CONTEXT_VERSION_LOCK` 撞在同一个键空间里。两者都是双参锁且第二参是 hashtext，
// 现实中几乎不可能真的撞到同一对 (键, 哈希)，但「撞键」意味着任何一次重构都可能
// 让两个毫不相干的子系统互相阻塞，且从锁等待日志上完全看不出来。迁移到本模块
// 独占的 92614015 是最小且可核验的修法。
export const RSI_REVIEW_ADVISORY_LOCK = 92614015;
// 内部引用旧名，避免两处常量漂移。
const reviewLock = RSI_REVIEW_ADVISORY_LOCK;

function reviewOf(row: ReviewRow): ReviewRecord {
  return {
    id: row.id,
    stage: row.stage,
    workOrder: row.work_order,
    recipeId: row.recipe,
    evaluator: row.evaluator,
    state: row.state,
    baseSha: row.base_sha,
    candidateSha: row.candidate_sha,
    attempt: row.attempt,
    checks: row.checks,
    receipt: row.receipt,
    reason: row.reason,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function bindingId(input: {
  stage: string;
  workOrder: string;
  baseSha: string;
  candidateSha: string;
}) {
  const digest = createHash('sha256').update([
    input.stage, input.workOrder, input.baseSha, input.candidateSha,
  ].join('\n')).digest('hex').slice(0, 40);
  return `rsi-review:${digest}`;
}

export interface ReviewClaim {
  readonly stage: string;
  readonly workOrder: string;
  readonly recipeId: string;
  readonly evaluator: string;
  readonly baseSha: string;
  readonly candidateSha: string;
}

/**
 * Persist one evaluation attempt for a binding. A restart sees running work and
 * resumes it; a failed attempt is archived and the next claim is a new attempt
 * of exactly the same work order, baseline and candidate.
 */
export async function claimReview(pool: Pool, input: ReviewClaim): Promise<ReviewRecord> {
  const recipe = recipeById(input.recipeId);
  if (!recipe || !recipe.stages.includes(input.stage) || recipe.evaluator !== input.evaluator) {
    throw new Error('未登记可信评测配方，保留等待状态。');
  }
  const binding = bindingId(input);
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock($1, hashtext($2::text))',
      [reviewLock, binding]);
    const { rows: [latest] } = await db.query<ReviewRow>(`
      SELECT * FROM rsi_reviews
      WHERE stage=$1 AND work_order=$2 AND base_sha=$3 AND candidate_sha=$4
      ORDER BY attempt DESC LIMIT 1 FOR UPDATE
    `, [input.stage, input.workOrder, input.baseSha, input.candidateSha]);
    if (latest && recipe.supersedes === latest.recipe && latest.state === 'running') {
      await db.query("UPDATE rsi_reviews SET state='failed', reason=$2, updated_at=now() WHERE id=$1",
        [latest.id, '评测配方升级，改用基线和候选的对照评测。']);
    }
    if (latest && recipe.supersedes !== latest.recipe && (latest.state === 'passed' || latest.state === 'running')) {
      // A binding may only ever use one registered recipe. A different recipe on
      // the same binding is a conflict, never a silent continuation.
      if (latest.recipe !== recipe.id || latest.evaluator !== input.evaluator) {
        throw new Error('同一评测绑定已使用不同配方，拒绝改写。');
      }
      await db.query('COMMIT');
      return reviewOf(latest);
    }
    const attempt = (latest?.attempt ?? 0) + 1;
    const { rows: [inserted] } = await db.query<ReviewRow>(`
      INSERT INTO rsi_reviews(
        id, stage, work_order, recipe, evaluator, state, base_sha, candidate_sha, attempt
      ) VALUES ($1,$2,$3,$4,$5,'running',$6,$7,$8)
      RETURNING *
    `, [
      `${binding}:${attempt}`, input.stage, input.workOrder, recipe.id,
      input.evaluator, input.baseSha, input.candidateSha, attempt,
    ]);
    if (!inserted) throw new Error('无法记录独立评测尝试。');
    await db.query('COMMIT');
    return reviewOf(inserted);
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export interface ReviewFinish {
  readonly passed: boolean;
  readonly checks: Record<string, boolean>;
  readonly receipt: Record<string, unknown>;
  readonly reason?: string;
}
export async function readReview(pool: Pool, id: string): Promise<ReviewRecord | null> {
  const { rows: [row] } = await pool.query<ReviewRow>(
    'SELECT * FROM rsi_reviews WHERE id=$1', [id]);
  return row ? reviewOf(row) : null;
}

export interface ReviewBinding {
  readonly stage: string;
  readonly workOrder: string;
  readonly baseSha: string;
  readonly candidateSha: string;
}

export async function latestReview(
  pool: Pool,
  binding: ReviewBinding,
): Promise<ReviewRecord | null> {
  const { rows: [row] } = await pool.query<ReviewRow>(`
    SELECT * FROM rsi_reviews
    WHERE stage=$1 AND work_order=$2 AND base_sha=$3 AND candidate_sha=$4
    ORDER BY attempt DESC LIMIT 1
  `, [binding.stage, binding.workOrder, binding.baseSha, binding.candidateSha]);
  return row ? reviewOf(row) : null;
}

export async function finishReview(
  pool: Pool,
  id: string,
  result: ReviewFinish,
): Promise<ReviewRecord> {
  const state: ReviewState = result.passed ? 'passed' : 'failed';
  const reason = result.reason ?? (result.passed ? null : '独立评测未通过。');
  const { rows: [record] } = await pool.query<ReviewRow>(
    'SELECT * FROM rsi_reviews WHERE id=$1', [id]);
  if (!record) throw new Error('评测尝试不存在。');
  if (result.passed) {
    // The persisted run row is the only authority. The receipt must bind every
    // field, and the fixed server recipe decides which checks are required.
    const recipe = recipeById(record.recipe);
    if (!recipe || !recipe.stages.includes(record.stage) || recipe.evaluator !== record.evaluator) {
      throw new Error('未登记可信评测配方，不能通过。');
    }
    const receipt = result.receipt;
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
      throw new Error('缺少绑定评测回执。');
    }
    const bound: Array<[string, unknown]> = [
      ['recipeId', record.recipe], ['evaluator', record.evaluator],
      ['workOrder', record.work_order], ['baseSha', record.base_sha],
      ['candidateSha', record.candidate_sha], ['stage', record.stage],
      ['attemptId', record.id],
    ];
    for (const [field, expected] of bound) {
      if (receipt[field] !== expected) throw new Error(`评测回执的 ${field} 与持久运行行不符。`);
    }
    let receiptChecks: Record<string, boolean>;
    let resultChecks: Record<string, boolean>;
    try {
      receiptChecks = checksOf(receipt.checks);
      resultChecks = checksOf(result.checks);
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : '缺少独立评测证据。');
    }
    if (canonicalJson(receiptChecks) !== canonicalJson(resultChecks)) {
      throw new Error('评测回执的检查项与结果不一致。');
    }
    if (Object.keys(resultChecks).length === 0) throw new Error('缺少独立评测证据。');
    if (Object.values(resultChecks).some(value => !value)) {
      throw new Error('独立评测存在未通过项，不能标记为通过。');
    }
    for (const check of recipe.checks) {
      if (resultChecks[check] !== true) throw new Error(`独立评测缺少通过证明（${check}）。`);
    }
    const comparison = checkImprovement(recipe, receipt.baselineChecks);
    if (comparison) throw new Error(comparison);
  }
  const { rows: [updated] } = await pool.query<ReviewRow>(`
    UPDATE rsi_reviews
    SET state=$2, checks=$3::jsonb, receipt=$4::jsonb, reason=$5, updated_at=now()
    WHERE id=$1 AND state='running'
    RETURNING *
  `, [id, state, JSON.stringify(result.checks), JSON.stringify(result.receipt), reason]);
  if (updated) return reviewOf(updated);
  const { rows: [existing] } = await pool.query<ReviewRow>(
    'SELECT * FROM rsi_reviews WHERE id=$1', [id]);
  if (!existing) throw new Error('评测尝试不存在。');
  // Idempotent replay only when the complete JSONB payload is identical. Any
  // old receipt with different checks or binding fields must never rewrite history.
  if (existing.state === state &&
      canonicalJson(existing.checks) === canonicalJson(result.checks) &&
      canonicalJson(existing.receipt) === canonicalJson(result.receipt) &&
      existing.reason === reason) {
    return reviewOf(existing);
  }
  throw new Error('评测尝试已结束，旧回执不能改写。');
}

export function reviewEvidenceOf(record: ReviewRecord): StoredReviewEvidence {
  const metrics = metricsOf(record.receipt?.metrics);
  return {
    recipe: record.recipeId,
    evaluator: record.evaluator,
    workOrder: record.workOrder,
    baseSha: record.baseSha,
    candidateSha: record.candidateSha,
    state: record.state,
    ...(record.checks ? { checks: record.checks } : {}),
    ...(record.receipt?.baselineChecks ? { baselineChecks: checksOf(record.receipt.baselineChecks) } : {}),
    ...(metrics ? { metrics } : {}),
  };
}
