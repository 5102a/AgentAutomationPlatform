import { readFile } from 'node:fs/promises';
import type { Improvement } from '@aap/sdk';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { goalBody } from '../contracts.ts';
import { DEFAULT_PRODUCTION_PORT } from '../orchestration/track-preview.ts';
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

// 预览选题的证据来自线上服务的真实响应头，因此需要探活端口。
//
// Wave 1C（P2-4）：默认取 `AAP_PORT`，再回退生产端口；端口缺省值的唯一权威是
// `track-preview.ts` 的 `DEFAULT_PRODUCTION_PORT`（`main.ts` 与预览引擎的避让判定
// 都读它）。这里不另写一个 8786 字面量：两处各写一份时改端口只会改一半，预览反而
// 会跳到真实生产端口上去起服务。
//
// 允许调用方显式传入端口：回归与隔离试跑只能碰自己的 dev 端口，一旦把探活写死在
// 生产端口，测试要么打到真实线上服务（读生产状态、污染证据），要么只能整体跳过。
// 端口只在函数参数缺省时读环境变量，调用方给了值就绝不回退。
export function previewProbePort(explicit?: number): number {
  if (explicit !== undefined) {
    if (!Number.isInteger(explicit) || explicit < 1 || explicit > 65535) {
      throw new RangeError('预览探活端口必须是 1..65535 的整数。');
    }
    return explicit;
  }
  const raw = process.env.AAP_PORT;
  if (raw === undefined || raw.trim() === '') return DEFAULT_PRODUCTION_PORT;
  const parsed = Number(raw);
  // 环境变量写坏时 fail-closed 到默认生产端口，而不是拼出一个非法 URL。
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535
    ? parsed
    : DEFAULT_PRODUCTION_PORT;
}

export async function selectImprovementTrace(
  pool: Pool,
  stage: ContinuousStage,
  head: (path: string) => Promise<Response> = path =>
    fetch(`http://127.0.0.1:${previewProbePort()}${path}`, {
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
