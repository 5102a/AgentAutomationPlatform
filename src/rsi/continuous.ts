import { readFile } from 'node:fs/promises';
import type { Improvement } from '@aap/sdk';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { goalBody } from '../contracts.ts';
import type { Pool } from 'pg';
import { continuousStages, continuousTopics, isContinuousStage, type ContinuousStage } from './plan.ts';
import type { TraceReference } from './review.ts';
import { rsiColumns, type RsiRow } from './store.ts';

const policySchema = Type.Object({
  objective: goalBody.properties.objective,
  constraints: goalBody.properties.constraints,
  topics: Type.Array(Type.String(), { minItems: 1, uniqueItems: true }),
}, { additionalProperties: false });

export async function loadImprovementGoal(file: string) {
  const policy: unknown = JSON.parse(await readFile(file, 'utf8'));
  if (!Check(policySchema, policy) || !policy.topics.every(isContinuousStage)) {
    throw new Error('优化目标配置无效，topics 必须使用已登记的选题 ID。');
  }
  return policy;
}

export async function selectImprovementTrace(
  pool: Pool,
  stage: ContinuousStage,
  head: (path: string) => Promise<Response> = path =>
    fetch(`http://127.0.0.1:${process.env.AAP_PORT ?? 8786}${path}`, {
      method: 'HEAD', signal: AbortSignal.timeout(5000), redirect: 'error',
    }),
): Promise<TraceReference | undefined> {
  const preview = continuousTopics.find(topic => topic.id === stage)?.evidence === 'public-preview';
  const { rows } = await pool.query<TraceReference & {
    artifactId: string | null; sha256: string | null; workflow: string;
  }>(`
    SELECT t.id AS "taskId", t.version, e.seq AS cursor, t.workflow,
           e.data->>'artifactId' AS "artifactId", e.data->>'sha256' AS sha256,
           ARRAY(SELECT h.kind FROM task_events h
                 WHERE h.task_id=t.id AND h.version=t.version AND h.seq<=e.seq
                 ORDER BY h.seq DESC LIMIT 24) AS events
    FROM tasks t JOIN task_events e ON e.task_id=t.id AND e.version=t.version
    WHERE t.status IN ('review','delivered') AND e.kind='task.review'
      AND (NOT $1::boolean OR (e.data->>'artifactId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           AND e.data->>'sha256' ~ '^[0-9a-f]{64}$'))
    ORDER BY e.at DESC, t.id, e.seq DESC LIMIT 1
  `, [preview]);
  const row = rows[0];
  if (!row) return;
  const { artifactId, sha256, workflow, ...trace } = row;
  if (!preview) return trace;
  if (!artifactId || !sha256) return;
  const response = await head(`/api/v1/tasks/${encodeURIComponent(trace.taskId)}/preview/${trace.version}`).catch(() => null);
  const cacheControl = response?.headers.get('cache-control');
  if (response?.status !== 200 || !cacheControl || !/\bpublic\b/i.test(cacheControl) || /\bno-store\b/i.test(cacheControl)) return;
  return { ...trace, preview: { artifactId, sha256, workflow, cacheControl } };
}

export async function readContinuousRsi(pool: Pool) {
  return (await pool.query<RsiRow>(`
    SELECT ${rsiColumns} FROM rsi_stages WHERE stage=ANY($1::text[]) ORDER BY stage
  `, [continuousStages])).rows;
}

export async function continuousWorkOrders(pool: Pool) {
  const { rows } = await pool.query<Omit<Improvement, 'title'>>(`
    SELECT s.stage, s.goal, s.state AS status, s.base_sha AS "baseSha", s.candidate_sha AS "candidateSha", s.trace,
           s.thread_id AS "sessionId", r.id AS "reviewId", r.checks,
           r.receipt->'baselineChecks' AS "baselineChecks",
           s.evidence->>'diff' AS diff, s.evidence->>'reason' AS reason,
           s.updated_at AS "updatedAt"
    FROM rsi_stages s LEFT JOIN rsi_reviews r
      ON r.id=s.review_id AND r.stage=s.stage AND r.work_order=s.work_order
      AND r.candidate_sha=s.candidate_sha AND r.base_sha=s.base_sha
    WHERE s.stage=ANY($1::text[]) ORDER BY s.updated_at DESC
  `, [continuousStages]);
  return rows.map(row => ({ ...row, title: continuousTopics.find(topic => topic.id === row.stage)?.title ?? row.stage }));
}
