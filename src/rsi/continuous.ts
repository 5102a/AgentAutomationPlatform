import type { Improvement } from '@aap/sdk';
import type { Pool } from 'pg';
import { heartbeatStage } from './plan.ts';
import type { TraceReference } from './review.ts';

export async function selectHeartbeatTrace(pool: Pool) {
  const { rows: [trace] } = await pool.query<TraceReference>(`
    SELECT t.id AS "taskId", t.version, e.seq AS cursor,
           ARRAY(SELECT h.kind FROM task_events h
                 WHERE h.task_id=t.id AND h.version=t.version AND h.seq<=e.seq
                 ORDER BY h.seq DESC LIMIT 24) AS events
    FROM tasks t JOIN task_events e ON e.task_id=t.id AND e.version=t.version
    WHERE t.status IN ('review','delivered') AND e.kind='task.review'
    ORDER BY e.at DESC, t.id, e.seq DESC LIMIT 1
  `);
  return trace;
}

export async function continuousWorkOrders(pool: Pool) {
  return (await pool.query<Improvement>(`
    SELECT s.stage, 'SSE 空闲连接缺少心跳' AS title, s.state AS status,
           s.base_sha AS "baseSha", s.candidate_sha AS "candidateSha", s.trace,
           s.thread_id AS "sessionId", r.id AS "reviewId", r.checks,
           r.receipt->'baselineChecks' AS "baselineChecks",
           s.evidence->>'diff' AS diff, s.evidence->>'reason' AS reason,
           s.updated_at AS "updatedAt"
    FROM rsi_stages s LEFT JOIN rsi_reviews r
      ON r.id=s.review_id AND r.stage=s.stage AND r.work_order=s.work_order
      AND r.candidate_sha=s.candidate_sha AND r.base_sha=s.base_sha
    WHERE s.stage=$1 ORDER BY s.updated_at DESC
  `, [heartbeatStage])).rows;
}
