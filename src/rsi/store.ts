import type { GoalSpec } from '@aap/sdk';
import type { Pool } from 'pg';
import { continuousStages, isContinuousStage, stages, type StageId } from './plan.ts';
import {
  checkImprovement, checksOf, recipeById, recipeForStage, stageWorkOrder, workOrderKey,
  type TraceReference,
} from './review.ts';

export interface RsiRow {
  stage: StageId;
  state: string;
  updated_at: Date;
  base_sha: string;
  trace: TraceReference;
  goal: GoalSpec | null;
  project_id: string | null;
  thread_id: string | null;
  candidate_sha: string | null;
  evidence: Record<string, unknown> | null;
  // Authoritative work order id fixed by the backend for this stage. It is kept
  // stable for already persisted ledgers and existing T3 activity.
  work_order: string | null;
  // Independent dedupe key derived from the real trace version/cursor.
  dedupe_key: string | null;
  review_id: string | null;
}

export const rsiColumns = `
  stage, state, updated_at, base_sha, trace, goal, project_id, thread_id, candidate_sha,
  evidence, work_order, dedupe_key, review_id
`;

export async function readRsi(pool: Pool) {
  return (await pool.query<RsiRow>(
    `SELECT ${rsiColumns} FROM rsi_stages WHERE NOT (stage = ANY($1::text[])) ORDER BY stage`, [continuousStages])).rows;
}

export async function readRsiStage(pool: Pool, stage: string) {
  const { rows: [row] } = await pool.query<RsiRow>(
    `SELECT ${rsiColumns} FROM rsi_stages WHERE stage=$1`, [stage]);
  return row;
}

function sameTrace(left: unknown, right: TraceReference) {
  if (!left || typeof left !== 'object') return false;
  const trace = left as Partial<TraceReference>;
  return trace.taskId === right.taskId && trace.version === right.version &&
    trace.cursor === right.cursor;
}

/**
 * Seed one stage from a real trace. The authoritative work order id is fixed by
 * the backend for the stage, while the trace-derived dedupe key prevents a
 * restart from dispatching a second work order. A stage that already records a
 * different trace or baseline is a conflict, not a silent overwrite. Legacy
 * rows without a dedupe key are adopted only after the stored real trace is
 * verified to be the same trace.
 */
export async function seedRsi(
  pool: Pool,
  stage: string,
  baseSha: string,
  trace: TraceReference,
  goal?: GoalSpec,
): Promise<RsiRow> {
  const dedupe = workOrderKey(stage, trace);
  const workOrder = stageWorkOrder(stage);
  await pool.query(
    'INSERT INTO rsi_stages(stage,base_sha,trace,work_order,dedupe_key,goal) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
    [stage, baseSha, trace, workOrder, dedupe, goal ?? null]);
  const row = await readRsiStage(pool, stage);
  if (!row) throw new Error('阶段工作单创建失败。');
  if (row.dedupe_key !== null && row.dedupe_key !== dedupe) {
    throw new Error('同一阶段已绑定不同的真实 Trace 工作单。');
  }
  if (goal && (!row.goal || goal.objective !== row.goal.objective ||
      JSON.stringify(goal.acceptance) !== JSON.stringify(row.goal.acceptance) ||
      JSON.stringify(goal.constraints ?? []) !== JSON.stringify(row.goal.constraints ?? []))) {
    throw new Error('同一阶段已绑定不同的优化目标。');
  }
  if (row.base_sha !== baseSha) {
    throw new Error('同一阶段工作单的基线不一致。');
  }
  if (row.work_order !== null && row.work_order !== workOrder) {
    throw new Error('同一阶段的工作单标识与固定权威 id 不一致。');
  }
  if (row.dedupe_key === null) {
    if (!sameTrace(row.trace, trace)) {
      throw new Error('旧阶段记录没有可核对的一致真实 Trace，不能绑定工作单。');
    }
    await pool.query(
      'UPDATE rsi_stages SET dedupe_key=$2, work_order=COALESCE(work_order,$3) WHERE stage=$1 AND dedupe_key IS NULL',
      [stage, dedupe, workOrder]);
    row.dedupe_key = dedupe;
    row.work_order ??= workOrder;
  }
  return row;
}

/**
 * Promote only through the authoritative passed `rsi_reviews` row referenced by
 * `rsi_stages.review_id`. The review row must bind the exact stage, work order,
 * baseline, candidate, registered recipe and evaluator, and all of the fixed
 * server-side recipe checks must be true. The UPDATE re-binds those fields and
 * the current row, so evidence JSON alone can never advance a stage. Completed
 * history is preserved because only a `review` row may transition.
 */
export async function promoteRsi(pool: Pool, stage: string, candidate: string) {
  const row = await readRsiStage(pool, stage);
  if (!row || row.state !== 'review' || row.candidate_sha !== candidate) return false;
  if (!row.review_id || !row.work_order) return false;
  if (row.work_order !== stageWorkOrder(stage)) return false;
  const { rows: [review] } = await pool.query<{
    id: string;
    stage: string;
    work_order: string;
    recipe: string;
    evaluator: string;
    state: string;
    base_sha: string;
    candidate_sha: string;
    checks: unknown;
    baseline: unknown;
  }>(`SELECT id, stage, work_order, recipe, evaluator, state, base_sha, candidate_sha, checks,
           receipt->'baselineChecks' AS baseline
      FROM rsi_reviews WHERE id=$1`, [row.review_id]);
  if (!review || review.state !== 'passed') return false;
  if (review.stage !== row.stage || review.work_order !== row.work_order ||
      review.base_sha !== row.base_sha || review.candidate_sha !== candidate) {
    return false;
  }
  const recipe = recipeById(review.recipe);
  if (!recipe || !recipe.stages.includes(stage) || recipe.evaluator !== review.evaluator) {
    return false;
  }
  if (isContinuousStage(stage) && recipe.id !== recipeForStage(stage)?.id) return false;
  if (checkImprovement(recipe, review.baseline)) return false;
  let checks: Record<string, boolean>;
  try {
    checks = checksOf(review.checks);
  } catch {
    return false;
  }
  if (Object.values(checks).some(result => !result)) return false;
  for (const check of recipe.checks) {
    if (checks[check] !== true) return false;
  }
  const { rowCount } = await pool.query(`
    UPDATE rsi_stages AS s SET state='approved', updated_at=now(),
      evidence=COALESCE(s.evidence,'{}'::jsonb) || jsonb_build_object('promotion', 'automatic', 'reason', NULL::text)
    FROM rsi_reviews AS r
    WHERE s.stage=$1 AND s.candidate_sha=$2 AND s.state='review'
      AND s.review_id=$3 AND s.work_order=$4 AND s.base_sha=$5
      AND r.id=s.review_id AND r.id=$3 AND r.state='passed'
      AND r.stage=s.stage AND r.work_order=s.work_order
      AND r.base_sha=s.base_sha AND r.candidate_sha=s.candidate_sha
      AND r.recipe=$6 AND r.evaluator=$7
  `, [stage, candidate, row.review_id, row.work_order, row.base_sha,
    recipe.id, recipe.evaluator]);
  return rowCount === 1;
}

export function nextRsiStage(previous?: RsiRow) {
  if (!previous) return stages[0];
  if (previous.state !== 'approved' || !previous.candidate_sha) return;
  return stages[stages.findIndex(stage => stage.id === previous.stage) + 1];
}
