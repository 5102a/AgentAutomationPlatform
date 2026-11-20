import type { Pool } from 'pg';
import { stages, type StageId } from './plan.ts';

export interface RsiRow {
  stage: StageId;
  state: string;
  updated_at: Date;
  base_sha: string;
  trace: { taskId: string; version: number; cursor: number; events: string[] };
  project_id: string | null;
  thread_id: string | null;
  candidate_sha: string | null;
  evidence: Record<string, unknown> | null;
}

export async function readRsi(pool: Pool) {
  return (await pool.query<RsiRow>('SELECT * FROM rsi_stages ORDER BY stage')).rows;
}

export async function decideRsi(pool: Pool, stage: string, candidate: string, approve: boolean) {
  const state = approve ? 'approved' : 'rejected';
  const {rowCount} = await pool.query(`
    UPDATE rsi_stages SET state=$3, updated_at=now()
    WHERE stage=$1 AND candidate_sha=$2 AND state IN ('review',$3)
  `, [stage, candidate, state]);
  return rowCount === 1;
}

export function nextRsiStage(previous?: RsiRow) {
  if (!previous) return stages[0];
  if (previous.state !== 'approved' || !previous.candidate_sha) return;
  return stages[stages.findIndex(stage => stage.id === previous.stage) + 1];
}
