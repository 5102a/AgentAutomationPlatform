import type { Pool } from 'pg';
import type { Observability, ObservabilityFailure, TaskStatus } from '@aap/sdk';
import { PgRoadmap } from '../rsi/roadmap.ts';

const taskStatuses: readonly TaskStatus[] = ['queued', 'running', 'review', 'delivered', 'rejected', 'failed'];

function byStatus(counts: Array<{ status: string; count: number }>): Record<TaskStatus, number> {
  const result = Object.fromEntries(taskStatuses.map(status => [status, 0])) as Record<TaskStatus, number>;
  for (const { status, count } of counts) {
    if (status in result) result[status as TaskStatus] = count;
  }
  return result;
}

/**
 * Read-only observability snapshot built from the existing task, roadmap and
 * Trace tables. It exposes counts, phase numbers, bound work orders and only the
 * type/id of the latest known failure: never secrets, source paths, prompts,
 * stack traces or raw error text.
 */
export async function readObservability(pool: Pool): Promise<Observability> {
  const snapshot = await new PgRoadmap(pool).snapshot();
  const db = await pool.connect();
  let open = false;
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    open = true;
    const { rows: counts } = await db.query<{ status: string; count: number }>(
      'SELECT status, count(*)::int AS count FROM tasks GROUP BY status');
    const { rows: workOrders } = await db.query<{
      stage: string; state: string; work_order: string | null; thread_id: string | null;
      base_sha: string; candidate_sha: string | null; updated_at: Date;
    }>(`
      SELECT stage, state, work_order, thread_id, base_sha, candidate_sha, updated_at
      FROM rsi_stages ORDER BY updated_at DESC, stage
    `);
    const { rows: [taskFailure] } = await db.query<{
      kind: string; task_id: string; version: number; at: Date;
    }>(`
      SELECT kind, task_id, version, at FROM task_events
      WHERE kind IN ('step.failed', 'task.invalid_receipt')
      ORDER BY at DESC, seq DESC LIMIT 1
    `);
    await db.query('COMMIT');
    open = false;

    const failures: ObservabilityFailure[] = [];
    if (taskFailure) {
      failures.push({
        source: 'task', at: taskFailure.at.toISOString(), kind: taskFailure.kind,
        taskId: taskFailure.task_id, version: taskFailure.version,
      });
    }
    const roadmapFailure = snapshot.attempts
      .filter(attempt => attempt.status === 'failed')
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
      .at(-1);
    if (roadmapFailure) {
      failures.push({
        source: 'roadmap', at: roadmapFailure.updatedAt,
        kind: 'roadmap.attempt.failed', phaseNo: roadmapFailure.phaseNo,
      });
    }
    failures.sort((a, b) => a.at.localeCompare(b.at));

    const total = Object.values(byStatus(counts)).reduce((sum, value) => sum + value, 0);
    return {
      generatedAt: new Date().toISOString(),
      tasks: { total, byStatus: byStatus(counts) },
      roadmap: snapshot.phases.map(phase => ({
        phaseNo: phase.phaseNo,
        status: phase.status,
        baseSha: phase.baseSha,
        candidateSha: phase.candidateSha,
      })),
      activePhase: snapshot.active
        ? {
          phaseNo: snapshot.active.phaseNo,
          attemptId: snapshot.active.id,
          status: snapshot.active.status,
          threadId: snapshot.active.threadId,
        }
        : null,
      workOrders: workOrders.map(row => ({
        stage: row.stage,
        state: row.state,
        workOrder: row.work_order,
        threadId: row.thread_id,
        baseSha: row.base_sha,
        candidateSha: row.candidate_sha,
        updatedAt: row.updated_at.toISOString(),
      })),
      latestFailure: failures.at(-1) ?? null,
    };
  } catch (error) {
    if (open) await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}
