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

export async function promoteRsi(pool: Pool, stage: string, candidate: string) {
  const {rowCount} = await pool.query(`
    UPDATE rsi_stages SET state='approved', updated_at=now(),
      evidence=evidence || jsonb_build_object('promotion', 'automatic')
    WHERE stage=$1 AND candidate_sha=$2 AND state='review' AND evidence ? 'checks'
  `, [stage, candidate]);
  return rowCount === 1;
}

export function nextRsiStage(previous?: RsiRow) {
  if (!previous) return stages[0];
  if (previous.state !== 'approved' || !previous.candidate_sha) return;
  return stages[stages.findIndex(stage => stage.id === previous.stage) + 1];
}
