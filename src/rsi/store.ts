import type { Pool } from 'pg';
import type { StageId } from './plan.ts';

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
