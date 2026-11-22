import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { GoalSpec, TaskDecision, TaskDetail, TaskEvent, TaskStatus, TaskStep, TaskSummary } from '@aap/sdk';
import { planSteps, type Claim, type JsonObject, type JsonValue, type StepSpec, type WorkQueue } from '@aap/core';

export interface Workflow {
  key: string;
  steps: readonly StepSpec[];
  deliveryStep: string;
}

export interface TaskUpstream {
  taskId: string;
  version: number;
}

export interface DelegationRequest {
  key: string;
  title: string;
  input: JsonObject;
  goal?: GoalSpec;
}

type SubmitFields = Pick<DelegationRequest, 'title' | 'input' | 'goal'>;

function goalData(goal?: GoalSpec | null): JsonObject {
  return goal ? { goal: { objective: goal.objective, acceptance: [...goal.acceptance],
    ...(goal.constraints ? { constraints: [...goal.constraints] } : {}) } } : {};
}

export class TaskConflict extends Error {}
export class TaskMissing extends Error {}

// 92614001 is the migration lock and 92614002 is held by the RSI process; graph edits own 92614004.
const GRAPH_LOCK = 92614004;

interface TaskRow {
  id: string;
  title: string;
  status: TaskStatus;
  version: number;
  event_seq: number;
  workflow: string;
}

const summary = `t.id, t.title, t.workflow, t.status, t.version, p.input, p.goal, t.updated_at AS "updatedAt"`;
const runnable = `
  (s.status='queued' OR (s.status='running' AND s.lease_until <= clock_timestamp()))
  AND NOT EXISTS (
    SELECT 1 FROM dependencies d JOIN steps u ON u.id=d.upstream_id
    WHERE d.step_id=s.id AND u.status <> 'done'
  )`;
const taskReady = `NOT EXISTS (
  SELECT 1 FROM task_dependencies d JOIN tasks u ON u.id=d.upstream_id
  WHERE d.task_id=t.id AND d.version=t.version
    AND (u.status <> 'delivered' OR u.version <> d.upstream_version)
)`;

async function lockTask(db: PoolClient, id: string) {
  const { rows: [task] } = await db.query<TaskRow>('SELECT * FROM tasks WHERE id=$1 FOR UPDATE', [id]);
  if (!task) throw new TaskMissing('任务不存在。');
  return task;
}

// All writers take the task row first. Its event cursor then follows commit order.
async function event(db: PoolClient, id: string, version: number, kind: string, data: JsonObject = {}) {
  const { rows: [cursor] } = await db.query<{ event_seq: number }>(`
    UPDATE tasks SET event_seq=event_seq+1, updated_at=clock_timestamp() WHERE id=$1 RETURNING event_seq
  `, [id]);
  await db.query('INSERT INTO task_events(task_id, seq, version, kind, data) VALUES ($1,$2,$3,$4,$5)',
    [id, cursor.event_seq, version, kind, data]);
}

async function insertTask(db: PoolClient, id: string, fields: SubmitFields, workflow: Workflow) {
  const { rows: [created] } = await db.query<TaskRow>(`
    INSERT INTO tasks(id, title, workflow) VALUES ($1,$2,$3)
    ON CONFLICT (id) DO NOTHING RETURNING *
  `, [id, fields.title, workflow.key]);
  if (!created) {
    const existing = await db.query(
      'SELECT 1 FROM tasks t JOIN plans p ON p.task_id=t.id AND p.version=1 WHERE t.id=$1 AND t.title=$2 AND t.workflow=$3 AND p.input=$4::jsonb AND p.goal IS NOT DISTINCT FROM $5::jsonb',
      [id, fields.title, workflow.key, fields.input, fields.goal ?? null]);
    if (!existing.rowCount) throw new TaskConflict('这次派单的请求 ID 已绑定另一组输入。');
    return { created: false, task: null };
  }
  await addPlan(db, created, workflow, fields.input, fields.goal);
  return { created: true, task: created };
}

async function addPlan(db: PoolClient, task: TaskRow, workflow: Workflow, input: JsonObject, goal?: GoalSpec | null) {
  const steps = planSteps(workflow.steps);
  if (steps.at(-1)?.key !== workflow.deliveryStep) throw new Error('验收步骤必须位于计划末尾。');
  await db.query('INSERT INTO plans(task_id, version, input, delivery_step, goal) VALUES ($1,$2,$3,$4,$5)',
    [task.id, task.version, input, workflow.deliveryStep, goal ?? null]);
  for (const [position, step] of steps.entries()) {
    await db.query('INSERT INTO steps(id, task_id, version, key, capability, position) VALUES ($1,$2,$3,$4,$5,$6)',
      [step.id, task.id, task.version, step.key, step.capability, position]);
    for (const upstream of step.upstreams) {
      await db.query('INSERT INTO dependencies VALUES ($1,$2)', [step.id, upstream]);
    }
  }
}

async function assertAcyclic(db: PoolClient, taskId: string, version: number) {
  const { rows } = await db.query(`
    WITH RECURSIVE reach(task_id, version) AS (
      SELECT d.upstream_id, d.upstream_version FROM task_dependencies d
      WHERE d.task_id=$1 AND d.version=$2
      UNION
      SELECT d.upstream_id, d.upstream_version FROM reach r
      JOIN task_dependencies d ON d.task_id=r.task_id AND d.version=r.version
    )
    SELECT 1 FROM reach WHERE task_id=$1 AND version=$2 LIMIT 1
  `, [taskId, version]);
  if (rows.length) throw new TaskConflict('任务依赖会形成环。');
}

async function addUpstreams(db: PoolClient, taskId: string, version: number, upstreams: readonly TaskUpstream[]) {
  const seen = new Set<string>();
  for (const upstream of upstreams) {
    if (upstream.taskId === taskId) throw new TaskConflict('任务不能依赖自己。');
    if (seen.has(upstream.taskId)) throw new TaskConflict('同一上游任务只能绑定一个版本。');
    if (!Number.isInteger(upstream.version) || upstream.version < 1) throw new TaskConflict('上游任务版本无效。');
    seen.add(upstream.taskId);
    const { rowCount } = await db.query('SELECT 1 FROM plans WHERE task_id=$1 AND version=$2',
      [upstream.taskId, upstream.version]);
    if (!rowCount) throw new TaskConflict('上游任务的版本不存在。');
    await db.query(`
      INSERT INTO task_dependencies(task_id, version, upstream_id, upstream_version) VALUES ($1,$2,$3,$4)
      ON CONFLICT DO NOTHING
    `, [taskId, version, upstream.taskId, upstream.version]);
  }
  await assertAcyclic(db, taskId, version);
}

function upstreamData(upstreams: readonly TaskUpstream[]): JsonObject {
  const list: JsonValue[] = upstreams.map(upstream => ({ taskId: upstream.taskId, version: upstream.version }));
  return { upstreams: list };
}

function delivery(output: JsonObject | null, workflow: string) {
  const id = output?.artifactId;
  const sha = output?.sha256;
  if (typeof id !== 'string' || typeof sha !== 'string') return null;
  return { artifactId: id, sha256: sha, workflow };
}

export class PgTasks implements WorkQueue {
  readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async transaction<T>(run: (db: PoolClient) => Promise<T>, repeatableRead = false): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query(repeatableRead ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
      const result = await run(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }

  async submit(id: string, fields: SubmitFields, workflow: Workflow) {
    const title = fields.title.trim();
    if (!title) throw new TaskConflict('任务名称不能为空。');
    return this.transaction(async db => {
      const result = await insertTask(db, id, { ...fields, title }, workflow);
      if (result.task) await event(db, id, result.task.version, 'task.submitted', { input: fields.input, ...goalData(fields.goal) });
      return { id, created: result.created };
    });
  }

  async replan(id: string, expectedVersion: number, workflow: Workflow,
    revise: (previous: JsonObject) => JsonObject, upstreams?: readonly TaskUpstream[], goal?: GoalSpec) {
    return this.transaction(async db => {
      await db.query(`SELECT pg_advisory_xact_lock(${GRAPH_LOCK})`);
      const task = await lockTask(db, id);
      if (task.version !== expectedVersion || task.status === 'delivered') {
        throw new TaskConflict('任务版本已变化或任务已交付。');
      }
      if (task.workflow !== workflow.key) throw new TaskConflict('当前版本缺少原计划的工作流。');
      const { rows: [previous] } = await db.query<{ input: JsonObject; goal: GoalSpec | null }>(
        'SELECT input, goal FROM plans WHERE task_id=$1 AND version=$2', [id, task.version]);
      const { rows: bound } = await db.query<{ upstream_id: string; upstream_version: number }>(`
        SELECT upstream_id, upstream_version FROM task_dependencies
        WHERE task_id=$1 AND version=$2 ORDER BY upstream_id
      `, [id, task.version]);
      const input = revise(previous.input);
      await db.query(`
        UPDATE steps SET status='superseded', lease_until=NULL
        WHERE task_id=$1 AND version=$2 AND status IN ('running','queued')
      `, [id, task.version]);
      const version = task.version + 1;
      await db.query("UPDATE tasks SET version=$2, status='queued' WHERE id=$1", [id, version]);
      const nextGoal = goal ?? previous.goal;
      await addPlan(db, { ...task, version }, workflow, input, nextGoal);
      const next = upstreams ?? bound.map(row => ({ taskId: row.upstream_id, version: row.upstream_version }));
      await addUpstreams(db, id, version, next);
      await event(db, id, version, 'task.replanned', { previousVersion: task.version, input, ...goalData(nextGoal), ...upstreamData(next) });
      return version;
    });
  }

  async bind(id: string, expectedVersion: number, upstreams: readonly TaskUpstream[]) {
    return this.transaction(async db => {
      await db.query(`SELECT pg_advisory_xact_lock(${GRAPH_LOCK})`);
      const task = await lockTask(db, id);
      if (task.version !== expectedVersion) throw new TaskConflict('任务版本已变化。');
      if (task.status !== 'queued') throw new TaskConflict('只有尚未开始执行的任务可以调整跨任务依赖。');
      await db.query('DELETE FROM task_dependencies WHERE task_id=$1 AND version=$2', [id, expectedVersion]);
      await addUpstreams(db, id, expectedVersion, upstreams);
      await event(db, id, expectedVersion, 'task.bound', upstreamData(upstreams));
      return upstreams;
    });
  }

  async dependencies(id: string, version: number) {
    const { rows } = await this.pool.query<{ taskId: string; version: number }>(`
      SELECT upstream_id AS "taskId", upstream_version AS version FROM task_dependencies
      WHERE task_id=$1 AND version=$2 ORDER BY upstream_id
    `, [id, version]);
    return rows;
  }

  async delegate(parent: Claim, request: DelegationRequest, workflow: Workflow) {
    const title = request.title.trim();
    if (!title) throw new TaskConflict('任务名称不能为空。');
    if (!request.key || request.key.length > 200) throw new TaskConflict('委派缺少有效的幂等键。');
    const params = { title, workflow: workflow.key, input: request.input, ...goalData(request.goal) };
    return this.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock(92614003, hashtext($1::text))', [request.key]);
      const { rows: [existing] } = await db.query<{
        child_task_id: string; parent_task_id: string; parent_version: number; parent_step_id: string; same: boolean;
      }>(`
        SELECT child_task_id, parent_task_id, parent_version, parent_step_id, request = $2::jsonb AS same
        FROM task_delegations WHERE idempotency_key=$1
      `, [request.key, params]);
      if (existing) {
        if (!existing.same || existing.parent_task_id !== parent.taskId ||
            existing.parent_version !== parent.version || existing.parent_step_id !== parent.stepId) {
          throw new TaskConflict('这次委派的幂等键已绑定另一组输入或另一父任务。');
        }
        return { id: existing.child_task_id, created: false };
      }
      const { rows: [parentRow] } = await db.query<{
        version: number; status: TaskStatus; step: string; attempt: number; live: boolean;
      }>(`
        SELECT t.version, t.status, s.status AS step, s.attempt,
          COALESCE(s.lease_until > clock_timestamp(), false) AS live
        FROM tasks t JOIN steps s ON s.task_id=t.id AND s.version=t.version
        WHERE t.id=$1 AND s.id=$2
        FOR UPDATE OF t, s
      `, [parent.taskId, parent.stepId]);
      if (!parentRow || parentRow.version !== parent.version || parentRow.status !== 'running' ||
          parentRow.step !== 'running' || parentRow.attempt !== parent.attempt || !parentRow.live) {
        throw new TaskConflict('父任务领取凭证已失效，不能发起新委派。');
      }
      const id = randomUUID();
      const created = await insertTask(db, id, { title, input: request.input, goal: request.goal }, workflow);
      if (!created.task) throw new TaskConflict('子任务创建失败。');
      await event(db, id, created.task.version, 'task.submitted', { input: request.input, ...goalData(request.goal) });
      await db.query(`
        INSERT INTO task_delegations(
          idempotency_key, parent_task_id, parent_version, parent_step_id, parent_attempt, child_task_id, request
        ) VALUES ($1,$2,$3,$4,$5,$6,$7)
      `, [request.key, parent.taskId, parent.version, parent.stepId, parent.attempt, id, params]);
      await event(db, parent.taskId, parent.version, 'task.delegated', {
        key: request.key, childTaskId: id, stepId: parent.stepId, attempt: parent.attempt,
      });
      return { id, created: true };
    });
  }

  async delegations(parentTaskId: string) {
    const { rows } = await this.pool.query<{
      key: string; childTaskId: string; parentVersion: number; parentStepId: string; attempt: number; at: string;
    }>(`
      SELECT idempotency_key AS key, child_task_id AS "childTaskId", parent_version AS "parentVersion",
        parent_step_id AS "parentStepId", parent_attempt AS attempt, created_at AS at
      FROM task_delegations WHERE parent_task_id=$1 ORDER BY created_at, idempotency_key
    `, [parentTaskId]);
    return rows;
  }

  async claim(leaseMs: number, backendId = 'local'): Promise<Claim | null> {
    return this.transaction(async db => {
      const { rows: [task] } = await db.query<TaskRow>(`
        SELECT t.* FROM tasks t WHERE t.status IN ('queued','running') AND ${taskReady} AND EXISTS (
          SELECT 1 FROM steps s WHERE s.task_id=t.id AND s.version=t.version AND ${runnable}
        ) ORDER BY t.created_at, t.id LIMIT 1 FOR UPDATE OF t SKIP LOCKED
      `);
      if (!task) return null;
      const { rows: [step] } = await db.query<{ id: string; key: string; capability: string; attempt: number }>(`
        UPDATE steps SET status='running', attempt=attempt+1, lease_until=clock_timestamp() + $3::int * interval '1 millisecond'
        WHERE id=(
          SELECT s.id FROM steps s WHERE s.task_id=$1 AND s.version=$2 AND ${runnable}
          ORDER BY s.position LIMIT 1
        ) RETURNING id, key, capability, attempt
      `, [task.id, task.version, leaseMs]);
      if (!step) return null;
      const { rows: [plan] } = await db.query<{ input: JsonObject; goal: JsonObject | null }>(
        'SELECT input, goal FROM plans WHERE task_id=$1 AND version=$2', [task.id, task.version]);
      const { rows: dependencies } = await db.query<{ id: string; key: string; output: JsonObject }>(`
        SELECT u.id,u.key,u.output FROM dependencies d JOIN steps u ON u.id=d.upstream_id WHERE d.step_id=$1
      `, [step.id]);
      await db.query("UPDATE tasks SET status='running' WHERE id=$1", [task.id]);
      const upstreams = Object.fromEntries(dependencies.map(row => [row.key, { stepId: row.id, output: row.output }]));
      await event(db, task.id, task.version, step.attempt === 1 ? 'step.claimed' : 'step.reclaimed', {
        key: step.key, stepId: step.id, attempt: step.attempt, backend: backendId, upstreamIds: dependencies.map(row => row.id),
      });
      return {
        taskId: task.id, stepId: step.id, key: step.key, capability: step.capability,
        version: task.version, attempt: step.attempt, input: plan.input, upstreams,
        ...(plan.goal ? { goal: plan.goal } : {}),
      };
    });
  }

  async renew(claim: Claim, leaseMs: number) {
    const result = await this.pool.query(`
      UPDATE steps SET lease_until=clock_timestamp() + $3::int * interval '1 millisecond'
      WHERE id=$1 AND attempt=$2 AND status='running' AND lease_until>clock_timestamp()
    `, [claim.stepId, claim.attempt, leaseMs]);
    return result.rowCount === 1;
  }

  async finish(claim: Claim, result: { output: JsonObject } | { error: string }) {
    return this.transaction(async db => {
      const task = await lockTask(db, claim.taskId);
      const data = { key: claim.key, stepId: claim.stepId, attempt: claim.attempt, ...result };
      const completed = 'output' in result;
      const updated = task.version === claim.version && task.status === 'running' && (await db.query(`
        UPDATE steps SET status=$4, output=$5, error=$6, lease_until=NULL
        WHERE id=$1 AND attempt=$2 AND task_id=$3 AND status='running' AND lease_until>clock_timestamp()
      `, [claim.stepId, claim.attempt, task.id, completed ? 'done' : 'failed',
        completed ? result.output : null, completed ? null : result.error])).rowCount === 1;
      if (!updated) {
        await event(db, task.id, claim.version, 'step.late_receipt', data);
        return false;
      }
      await event(db, task.id, claim.version, completed ? 'step.completed' : 'step.failed', data);
      if (!completed) {
        await db.query("UPDATE tasks SET status='failed' WHERE id=$1", [task.id]);
      } else {
        const { rows: [pending] } = await db.query(
          "SELECT 1 FROM steps WHERE task_id=$1 AND version=$2 AND status<>'done' LIMIT 1", [task.id, claim.version]);
        if (!pending) {
          const { rows: [receipt] } = await db.query<{ output: JsonObject }>(`
            SELECT s.output FROM plans p JOIN steps s
              ON s.task_id=p.task_id AND s.version=p.version AND s.key=p.delivery_step
            WHERE p.task_id=$1 AND p.version=$2 AND s.status='done'
          `, [task.id, claim.version]);
          const verified = delivery(receipt?.output ?? null, task.workflow);
          await db.query('UPDATE tasks SET status=$2 WHERE id=$1', [task.id, verified ? 'review' : 'failed']);
          await event(db, task.id, claim.version, verified ? 'task.review' : 'task.invalid_receipt',
            verified ?? { error: '验收步骤没有返回产物版本。' });
        }
      }
      return true;
    });
  }

  /**
   * 落一次验收决定。
   *
   * 传入 `outer` 时复用它所在的连接与**已开启的事务**：自动放行必须让
   * 「持策略锁 → 评估 → accept」共处一个事务，此时按 id 自取连接会跨连接请求
   * 同一把 advisory lock，形成自死锁。事务归属始终由最外层调用方决定，这里
   * 既不 BEGIN 也不 COMMIT——回滚与释放都留给持有事务的人。
   */
  async decide(id: string, request: TaskDecision, outer?: PoolClient) {
    if (outer) return this.decideWithin(outer, id, request);
    return this.transaction(db => this.decideWithin(db, id, request));
  }

  private async decideWithin(db: PoolClient, id: string, request: TaskDecision) {
    const task = await lockTask(db, id);
    const status = request.decision === 'accept' ? 'delivered' : 'rejected';
    const receipt = await this.artifact(id, request.version, db);
    if (task.version !== request.version || receipt?.sha256 !== request.sha256 ||
        (task.status !== 'review' && task.status !== status)) {
      throw new TaskConflict('决定必须绑定当前待验收产物。');
    }
    if (task.status !== status) {
      await db.query('UPDATE tasks SET status=$2 WHERE id=$1', [id, status]);
      await event(db, id, task.version, 'task.decided', { decision: request.decision, sha256: request.sha256 });
    }
    return status;
  }

  async list() {
    const result = await this.pool.query<TaskSummary>(`
      SELECT ${summary} FROM tasks t JOIN plans p ON p.task_id=t.id AND p.version=t.version
      ORDER BY t.updated_at DESC, t.id LIMIT 100
    `);
    return result.rows;
  }

  async snapshot(id: string): Promise<TaskDetail> {
    return this.transaction(async db => {
      const { rows: [row] } = await db.query<TaskSummary & { event_seq: number }>(`
        SELECT ${summary},t.event_seq FROM tasks t JOIN plans p ON p.task_id=t.id AND p.version=t.version WHERE t.id=$1
      `, [id]);
      if (!row) throw new TaskMissing('任务不存在。');
      const { event_seq: cursor, ...task } = row;
      const { rows: steps } = await db.query<TaskStep>(`
        SELECT s.id,s.key,s.version,s.status,s.attempt,s.output,s.error,
          ARRAY(SELECT d.upstream_id FROM dependencies d WHERE d.step_id=s.id ORDER BY d.upstream_id) AS "upstreamIds"
        FROM steps s WHERE task_id=$1 ORDER BY version,position
      `, [id]);
      const { rows: events } = await db.query<TaskEvent>(`
        SELECT * FROM (
          SELECT seq,kind,version,data,at FROM task_events WHERE task_id=$1 ORDER BY seq DESC LIMIT 100
        ) recent ORDER BY seq
      `, [id]);
      const receipt = await this.artifact(id, task.version, db);
      return {
        task, steps, events, cursor, delivery: receipt && {
          sha256: receipt.sha256,
          previewUrl: `/api/v1/tasks/${id}/preview/${task.version}`,
        },
      };
    }, true);
  }

  async eventCursor(id: string): Promise<number> {
    const { rows: [row] } = await this.pool.query<{ event_seq: number }>(
      'SELECT event_seq FROM tasks WHERE id=$1', [id]);
    if (!row) throw new TaskMissing('任务不存在。');
    return row.event_seq;
  }

  async eventsAfter(id: string, seq: number) {
    return (await this.pool.query<TaskEvent>(`
      SELECT seq,kind,version,data,at FROM task_events WHERE task_id=$1 AND seq>$2 ORDER BY seq LIMIT 100
    `, [id, seq])).rows;
  }

  async artifact(id: string, version: number, db: Pool | PoolClient = this.pool) {
    const { rows: [receipt] } = await db.query<{ output: JsonObject; workflow: string }>(`
      SELECT s.output, t.workflow FROM tasks t
      JOIN plans p ON p.task_id=t.id AND p.version=t.version
      JOIN steps s ON s.task_id=p.task_id AND s.version=p.version AND s.key=p.delivery_step
      WHERE t.id=$1 AND t.version=$2 AND t.status IN ('review','delivered','rejected') AND s.status='done'
    `, [id, version]);
    return delivery(receipt?.output ?? null, receipt?.workflow ?? '');
  }
}
