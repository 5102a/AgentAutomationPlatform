import { randomUUID } from 'node:crypto';
import { ancestors, branchTarget, COMPOSED_CAPABILITY, descendants, pinnedSnapshot, publicWorkflowInput, skippedNodes, SNAPSHOT_KEY, snapshotWorkflow, type WorkflowSnapshot } from '../delivery/composition.ts';
import { CODE_DELIVERY, reworkStage, type DeliveryAttempt, type DeliveryProgress, type DeliveryStage, type StageReceipt } from '../delivery/protocol.ts';
import type { Pool, PoolClient } from 'pg';
import type { CancelTaskResult, GoalSpec, TaskDecision, TaskDetail, TaskEvent, TaskStatus, TaskStep, TaskSummary } from '@aap/sdk';
import { canonicalJson, planSteps, type Claim, type JsonObject, type JsonValue, type StepSpec, type WorkQueue } from '@aap/core';

export interface Workflow {
  key: string;
  steps: readonly StepSpec[];
  deliveryStep: string;
  snapshot?: WorkflowSnapshot;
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
/**
 * 当 `replan(..., { requireIdle: true })` 在任务行锁事务内检测到仍有活跃租约的 running 步骤时抛出，
 * 供 `PgRerun` 原子识别并跳过 `in-flight` 节点，彻底消灭检查与重规划之间的 TOCTOU 窗口。
 */
export class TaskBusyError extends TaskConflict {
  constructor(message = '任务当前仍有活跃执行中的步骤，拒绝原子重规划。') {
    super(message);
    this.name = 'TaskBusyError';
  }
}

/**
 * 允许主动取消的状态。
 *
 * `review` 也在内：待验收任务尚未对下游生效（`taskReady` 只认 `delivered`），
 * 放弃它是调用方的正当选择。越过这三档的终态（`delivered` / `failed`）一律拒绝——
 * 它们要么已有被依赖的交付，要么已经记录了失败证据，取消只会抹掉事实。
 */
export const CANCELLABLE_STATUSES: readonly TaskStatus[] = ['queued', 'running', 'review'];

/**
 * 步骤级「延期等待」标记。
 *
 * 编排层的终验在派发返工/复审子任务后必须**交还租约**而不是失败：它既不产出
 * 交付也不报错，只是等新子任务真正跑完再被重新领取。能力层用
 * `stepDeferral(reason, waitTaskIds)` 生成的消息表达这次延期，`finish` 识别后把
 * 该步骤退回 `queued`、释放租约，并把「还要等哪些任务」写进该步骤的 `output`
 * 作为闸门；Worker 循环随后只在闸门真正放行后才重新领取它，因此既不空转，
 * 也不会把主任务错误地推进到终态。闸门只是步骤行上的一个标记，随该步骤下一次
 * 正常完成/失败自动消失，绝不留下需要单独清理的表。
 */
export const STEP_DEFER_PREFIX = 'task.defer:';

interface StepDeferralPayload {
  readonly reason: string;
  readonly waitTaskIds: readonly string[];
  readonly requireDeliveryTaskIds?: readonly string[];
}

/** 指定 requireDeliveryTaskIds 时，等待对应任务验收，并在任一上游失败时重新领取。 */
export function stepDeferral(
  reason: string, waitTaskIds: readonly string[] = [], requireDeliveryTaskIds?: readonly string[],
): string {
  const payload: StepDeferralPayload = {
    reason, waitTaskIds: [...new Set(waitTaskIds)],
    ...(requireDeliveryTaskIds ? { requireDeliveryTaskIds: [...new Set(requireDeliveryTaskIds)] } : {}),
  };
  return `${STEP_DEFER_PREFIX}${JSON.stringify(payload)}`;
}

function parseDeferral(message: string): StepDeferralPayload {
  const raw = message.slice(STEP_DEFER_PREFIX.length);
  try {
    const parsed = JSON.parse(raw) as Partial<StepDeferralPayload>;
    const waitTaskIds = Array.isArray(parsed.waitTaskIds)
      ? parsed.waitTaskIds.filter((id): id is string => typeof id === 'string' && id !== '')
      : [];
    const requireDeliveryTaskIds = Array.isArray(parsed.requireDeliveryTaskIds)
      ? parsed.requireDeliveryTaskIds.filter((id: unknown): id is string => typeof id === 'string' && waitTaskIds.includes(id))
      : undefined;
    return { reason: typeof parsed.reason === 'string' ? parsed.reason : '', waitTaskIds,
      ...(requireDeliveryTaskIds ? { requireDeliveryTaskIds } : {}) };
  } catch {
    return { reason: raw, waitTaskIds: [] };
  }
}

// 92614001 is the migration lock and 92614002 is held by the RSI process; graph edits own 92614004.
// 编排层的步骤级等待边（自举终验门禁）同样是对任务图的编辑，必须持有同一把锁，
// 否则与并发 replan 之间存在「读旧步骤 → 插入已被取代的边」的竞态窗口。
export const GRAPH_LOCK = 92614004;

interface TaskRow {
  id: string;
  title: string;
  status: TaskStatus;
  version: number;
  event_seq: number;
  workflow: string;
}

const exposedInput = `(CASE WHEN p.input->'${SNAPSHOT_KEY}'->>'key'=t.workflow THEN p.input-'${SNAPSHOT_KEY}' ELSE p.input END)`;
const summary = `t.id, t.title, t.workflow, t.status, t.version, ${exposedInput} AS input, p.goal, t.updated_at AS "updatedAt", t.archived_at AS "archivedAt"`;
export const DELIVERY_READY = `
  ((s.capability NOT LIKE 'agent.code-delivery.v1:%' AND s.capability NOT LIKE '${COMPOSED_CAPABILITY}%') OR (
    COALESCE(s.output->'deliveryAttempt'->>'status','') <> 'waiting_for_user'
    AND COALESCE(s.output->'deliveryAttempt'->'resumeAt','0'::jsonb) <= to_jsonb((extract(epoch FROM clock_timestamp()) * 1000)::bigint)
  ))
  AND (s.capability NOT LIKE '${COMPOSED_CAPABILITY}%' OR NOT EXISTS (
    SELECT 1 FROM steps sibling WHERE sibling.task_id=s.task_id AND sibling.version=s.version
      AND sibling.id<>s.id
      AND sibling.output->'deliveryAttempt'->>'status'='waiting_for_user'
  ))`;
export const QUORUM_READY = `
  (s.capability NOT LIKE '${COMPOSED_CAPABILITY}%' OR NOT EXISTS (
    SELECT 1 FROM plans qp,
      LATERAL jsonb_array_elements(COALESCE(qp.input->'${SNAPSHOT_KEY}'->'nodes', '[]'::jsonb)) AS qn
    WHERE qp.task_id=s.task_id AND qp.version=s.version
      AND qn->>'key' = s.key
      AND qn ? 'minRequiredNeeds'
      AND (
        SELECT count(*)::int FROM dependencies qd JOIN steps qu ON qu.id=qd.upstream_id
        WHERE qd.step_id=s.id
          AND qu.status = 'done'
          AND COALESCE(qu.output->>'workflowBranchSkipped','false') <> 'true'
          AND COALESCE(qu.output->>'workflowBranchFailedTolerated','false') <> 'true'
      ) < (qn->>'minRequiredNeeds')::int
  ))`;
const runnable = `
  (s.status='queued' OR (s.status='running' AND s.lease_until <= clock_timestamp()))
  AND ${DELIVERY_READY}
  AND NOT EXISTS (
    SELECT 1 FROM dependencies d JOIN steps u ON u.id=d.upstream_id
    WHERE d.step_id=s.id AND u.status <> 'done'
  )
  AND ${QUORUM_READY}
  AND NOT EXISTS (
    -- 延期闸门：被延期的步骤在它等着的子任务落定前不得被重新领取，否则会空转。
    -- 普通交付要求通过验收。自举内部交接仍可使用已完成全部步骤的 review 回执。
    SELECT 1 FROM jsonb_array_elements_text(COALESCE(s.output->'waitTaskIds', '[]'::jsonb)) AS w(id)
    JOIN tasks wt ON wt.id::text = w.id
    WHERE NOT (
      wt.status IN ('delivered','rejected','failed')
      OR (wt.status='review' AND NOT (COALESCE(s.output->'requireDeliveryTaskIds', '[]'::jsonb) ? wt.id::text)
        AND NOT EXISTS (
          SELECT 1 FROM steps ws WHERE ws.task_id=wt.id AND ws.version=wt.version AND ws.status<>'done'
        ))
    )
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(s.output->'waitTaskIds') AS failed(id)
      JOIN tasks ft ON ft.id::text = failed.id
      WHERE s.output ? 'requireDeliveryTaskIds' AND ft.status IN ('rejected','failed')
    )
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

// 只有主 Agent 编排的终验步骤会被绑定到子任务的交付步骤上（见
// `src/orchestration/lead.ts` 的 `bindLeadVerifyGate`）。解除等待边时必须逐条
// 回验这条边的身份，绝不因为「有一条跨任务边」就放行任意工作流。
const LEAD_WORKFLOW_KEY = 'agent.lead-orchestrate.v1';
const LEAD_VERIFY_STEP_KEY = 'verify';

/**
 * 上游步骤进入终态 `failed` 时，解除等它的编排终验等待边。
 *
 * `runnable` 要求所有上游 `done`，而上游只可能停在 `failed` 永不再前进；不解除
 * 这条边，等待它的编排终验就永远不可领取，主任务会永久卡在 `running`（P0-3）。
 *
 * 解除只发生在「依赖方仍是未被领取的编排终验步骤（queued + 该计划版本的
 * delivery_step）」这一种情形；提交/验收中或已完成的步骤一律不动。解除后终验
 * 立刻可领取，进去读到子任务的失败状态并写出结构化失败回执。
 *
 * 失败上游是复用的旧子任务时同样成立：被 rebind 的边同样指向它，重试的新子任务
 * 走自己的边，不会把旧失败重新绑回来。
 */
async function unblockWaitingLeads(db: PoolClient, failedTaskId: string, failedVersion: number,
  failedStepId: string, failedStepKey: string, kind = 'subtask_failed_unblocked') {
  // 走到这里的等待边有两种：直接指向失败的交付步骤，或（历史数据/人工改图）
  // 指向该任务里任何一行步骤。失败任务的任何一步都不可能再变 done，因此按
  // 「失败任务 + 未被领取的编排终验」整体解除，绝不逐条猜是哪一步。
  const { rows } = await db.query<{ id: string; task_id: string; version: number; key: string }>(`
    SELECT DISTINCT s.id, s.task_id, s.version, s.key
    FROM dependencies d
    JOIN steps u ON u.id=d.upstream_id
    JOIN steps s ON s.id=d.step_id
    WHERE u.task_id=$1 AND s.status='queued'
  `, [failedTaskId]);
  const leads = rows.filter(row => row.task_id !== failedTaskId && row.key === LEAD_VERIFY_STEP_KEY);
  for (const lead of leads) {
    const { rows: [owner] } = await db.query<{ workflow: string; delivery_step: string }>(`
      SELECT t.workflow, p.delivery_step FROM tasks t
      JOIN plans p ON p.task_id=t.id AND p.version=$2
      WHERE t.id=$1
    `, [lead.task_id, lead.version]);
    if (!owner || owner.workflow !== LEAD_WORKFLOW_KEY || owner.delivery_step !== LEAD_VERIFY_STEP_KEY) continue;
    const removed = await db.query(`
      DELETE FROM dependencies d USING steps u
      WHERE d.step_id=$1 AND u.id=d.upstream_id AND u.task_id=$2
      RETURNING d.upstream_id
    `, [lead.id, failedTaskId]);
    await event(db, lead.task_id, lead.version, kind, {
      failedTaskId, failedVersion, failedStepKey, failedStepId, unblockedStepId: lead.id,
      removedUpstreamIds: removed.rows.map(row => (row as { upstream_id: string }).upstream_id),
    });
  }
}

async function insertTask(db: PoolClient, id: string, fields: SubmitFields, workflow: Workflow) {
  const { rows: [created] } = await db.query<TaskRow>(`
    INSERT INTO tasks(id, title, workflow) VALUES ($1,$2,$3)
    ON CONFLICT (id) DO NOTHING RETURNING *
  `, [id, fields.title, workflow.key]);
  if (!created) {
    const existing = await db.query(
      `SELECT 1 FROM tasks t JOIN plans p ON p.task_id=t.id AND p.version=1 WHERE t.id=$1 AND t.title=$2 AND t.workflow=$3 AND ${exposedInput}=$4::jsonb AND p.goal IS NOT DISTINCT FROM $5::jsonb`,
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
    [task.id, task.version, workflow.snapshot ? { ...input, [SNAPSHOT_KEY]: workflow.snapshot } : input, workflow.deliveryStep, goal ?? null]);
  for (const [position, step] of steps.entries()) {
    await db.query('INSERT INTO steps(id, task_id, version, key, capability, position) VALUES ($1,$2,$3,$4,$5,$6)',
      [step.id, task.id, task.version, step.key, step.capability, position]);
    for (const upstream of step.upstreams) {
      await db.query('INSERT INTO dependencies VALUES ($1,$2)', [step.id, upstream]);
    }
  }
}

interface StoredPlan {
  input: JsonObject;
  goal: GoalSpec | null;
  delivery_step: string;
}

async function originalWorkflow(db: PoolClient, task: TaskRow, plan: StoredPlan): Promise<Workflow> {
  const { rows: steps } = await db.query<StepSpec>(`
    SELECT s.key, s.capability, ARRAY(
      SELECT u.key FROM dependencies d JOIN steps u ON u.id=d.upstream_id
      WHERE d.step_id=s.id ORDER BY u.position
    ) AS needs
    FROM steps s WHERE s.task_id=$1 AND s.version=$2 ORDER BY s.position
  `, [task.id, task.version]);
  if (steps.some(step => step.capability.startsWith(COMPOSED_CAPABILITY))) {
    const snapshot = pinnedSnapshot(plan.input);
    if (snapshot?.key !== task.workflow) throw new TaskConflict('任务缺少原始工作流快照。');
    return snapshotWorkflow(snapshot);
  }
  return { key: task.workflow, steps, deliveryStep: plan.delivery_step };
}

async function restartPlan(db: PoolClient, task: TaskRow, workflow: Workflow, input: JsonObject, goal?: GoalSpec | null) {
  await db.query("UPDATE steps SET status='superseded', lease_until=NULL WHERE task_id=$1 AND version=$2 AND status IN ('running','queued')",
    [task.id, task.version]);
  const version = task.version + 1;
  await db.query("UPDATE tasks SET version=$2, status='queued' WHERE id=$1", [task.id, version]);
  await addPlan(db, { ...task, version }, workflow, input, goal);
  return version;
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
    // 已失败的上游版本永不再前进，绑定它等于给自己制造一条永远不可领取的边
    // （P0-3 的根因）。等待该版本的调用方必须改绑到重试产生的新版本。
    const { rows: [failed] } = await db.query(`
      SELECT 1 FROM steps WHERE task_id=$1 AND version=$2 AND status='failed' LIMIT 1
    `, [upstream.taskId, upstream.version]);
    if (failed) {
      throw new TaskConflict(`上游任务 ${upstream.taskId} v${upstream.version} 已有失败步骤，拒绝绑定到不可完成的等待边。`);
    }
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

/** 任务因某一步失败而终止时，写给同版本其余未完成步骤的终止原因。 */
export const ABORTED_STEP_ERROR = '同任务的其他步骤已失败，任务终止，本步骤未执行。';

async function failTask(db: PoolClient, task: TaskRow, failed: { id: string; key: string }, error: string) {
  await db.query("UPDATE tasks SET status='failed' WHERE id=$1", [task.id]);
  const { rows: aborted } = await db.query<{ id: string; key: string }>(`
    UPDATE steps SET status='failed', error=$3, lease_until=NULL
    WHERE task_id=$1 AND version=$2 AND status IN ('queued','running')
    RETURNING id, key
  `, [task.id, task.version, error]);
  if (aborted.length) {
    await event(db, task.id, task.version, 'steps.aborted', {
      failedStep: failed.key, stepId: failed.id,
      steps: aborted.map(step => ({ id: step.id, key: step.key })),
    });
  }
  await unblockWaitingLeads(db, task.id, task.version, failed.id, failed.key);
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
    revise: (previous: JsonObject) => JsonObject, upstreams?: readonly TaskUpstream[], goal?: GoalSpec,
    options?: { readonly requireIdle?: boolean }) {
    return this.transaction(async db => {
      await db.query(`SELECT pg_advisory_xact_lock(${GRAPH_LOCK})`);
      const task = await lockTask(db, id);
      if (task.version !== expectedVersion || task.status === 'delivered') {
        throw new TaskConflict('任务版本已变化或任务已交付。');
      }
      if (options?.requireIdle) {
        // 终轮收口 #5：在持有任务行锁的同时对所有 status='running' 步骤行加 FOR UPDATE 锁，
        // 阻塞等待并发未提交的 renew() 事务完成后再判断 lease_until，彻底消灭续租与重规划竞态！
        const { rows: runningRows } = await db.query<{ live: boolean }>(`
          SELECT (lease_until > clock_timestamp()) AS live
          FROM steps
          WHERE task_id=$1 AND version=$2 AND status='running'
          FOR UPDATE
        `, [id, task.version]);
        if (runningRows.some(row => row.live)) {
          throw new TaskBusyError();
        }
      }
      if (task.workflow !== workflow.key) throw new TaskConflict('当前版本缺少原计划的工作流。');
      const { rows: [previous] } = await db.query<StoredPlan>(
        'SELECT input, goal, delivery_step FROM plans WHERE task_id=$1 AND version=$2', [id, task.version]);
      if (!previous) throw new TaskConflict('原任务计划不存在。');
      const original = await originalWorkflow(db, task, previous);
      const { rows: bound } = await db.query<{ upstream_id: string; upstream_version: number }>(`
        SELECT upstream_id, upstream_version FROM task_dependencies
        WHERE task_id=$1 AND version=$2 ORDER BY upstream_id
      `, [id, task.version]);
      const input = revise(original.snapshot ? publicWorkflowInput(previous.input) : previous.input);
      const nextGoal = goal ?? previous.goal;
      const version = await restartPlan(db, task, original, input, nextGoal);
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
      // 执行中/待执行的步骤同样会受这条跨任务边牵制（例如编排终验要等上游交付），
      // 因此不只限于 queued：running 且无人持租的步骤也允许调整上游。已越过的
      // 步骤（done / failed / superseded）一律拒绝，避免改写既有历史。
      if (task.status !== 'queued' && task.status !== 'running' && task.status !== 'failed') {
        throw new TaskConflict('只有尚未越过执行的任务可以调整跨任务依赖。');
      }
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
        SELECT u.id,u.key,u.output FROM dependencies d JOIN steps u ON u.id=d.upstream_id WHERE d.step_id=$1 AND COALESCE(u.output->>'workflowBranchSkipped','false') <> 'true'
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

  /**
   * 把本次领取退回到「等待」：步骤回到 `queued`、租约释放、任务回到 `queued`。
   *
   * 只对仍持有本次租约的领取生效（与 `finish` 同一条竞争口径）；被抢占的旧
   * 领取返回 false 并记 `step.late_receipt`，绝不覆盖别人已经劝进的状态。
   */
  private async defer(claim: Claim, deferral: StepDeferralPayload) {
    return this.transaction(async db => {
      const task = await lockTask(db, claim.taskId);
      // 闸门写进该步骤的 output：`runnable` 直接按它判定，下一轮正常完成时被
      // 交付回执整体替换，失败时被清空，天然自愈。
      const gate: JsonObject = { waitTaskIds: [...deferral.waitTaskIds],
        ...(deferral.requireDeliveryTaskIds ? { requireDeliveryTaskIds: [...deferral.requireDeliveryTaskIds] } : {}) };
      const updated = task.version === claim.version && task.status === 'running' && (await db.query(`
        UPDATE steps SET status='queued', output=$4, error=NULL, lease_until=NULL
        WHERE id=$1 AND attempt=$2 AND task_id=$3 AND status='running' AND lease_until>clock_timestamp()
      `, [claim.stepId, claim.attempt, task.id, gate])).rowCount === 1;
      if (!updated) {
        await event(db, task.id, claim.version, 'step.late_receipt', {
          key: claim.key, stepId: claim.stepId, attempt: claim.attempt, deferred: deferral.reason,
        });
        return false;
      }
      await db.query("UPDATE tasks SET status='queued' WHERE id=$1", [task.id]);
      await event(db, task.id, claim.version, 'step.deferred', {
        key: claim.key, stepId: claim.stepId, attempt: claim.attempt,
        reason: deferral.reason, waitTaskIds: [...deferral.waitTaskIds],
      });
      return true;
    });
  }

  async renew(claim: Claim, leaseMs: number) {
    const result = await this.pool.query(`
      UPDATE steps SET lease_until=clock_timestamp() + $3::int * interval '1 millisecond'
      WHERE id=$1 AND attempt=$2 AND status='running' AND lease_until>clock_timestamp()
    `, [claim.stepId, claim.attempt, leaseMs]);
    return result.rowCount === 1;
  }

  async retireWorkflowTasks(workflows: readonly string[]): Promise<string[]> {
    return this.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock($1)', [GRAPH_LOCK]);
      const { rows: retired } = await db.query<TaskRow>(`
        SELECT * FROM tasks WHERE workflow=ANY($1::text[]) AND status IN ('queued','running')
        ORDER BY id FOR UPDATE
      `, [workflows]);
      for (const task of retired) {
        // Lock step rows as well, since lease renewal does not lock the task row.
        const { rows: pending } = await db.query<{
          id: string; key: string; attempt: number; live: boolean;
        }>(`
          SELECT id, key, attempt, status='running' AND lease_until>clock_timestamp() AS live
          FROM steps WHERE task_id=$1 AND version=$2 AND status IN ('queued','running')
          ORDER BY position FOR UPDATE
        `, [task.id, task.version]);
        if (pending.some(step => step.live)) {
          throw new TaskConflict(`退役工作流 ${task.workflow} 的任务 ${task.id} 仍持有有效租约，请先排水旧 Worker。`);
        }
        const [step] = pending;
        if (!step) throw new TaskConflict(`退役任务 ${task.id} 的状态与步骤不一致，无法收口。`);
        const error = `工作流 ${task.workflow} 已退役，平台停止调度。已有外部回执仍需核对。`;
        await db.query("UPDATE steps SET status='failed', error=$2, lease_until=NULL WHERE id=$1", [step.id, error]);
        await event(db, task.id, task.version, 'step.failed', {
          key: step.key, stepId: step.id, attempt: step.attempt, error, workflowRetired: true,
        });
        await failTask(db, task, step, error);
      }
      return retired.map(task => task.id);
    });
  }


  async deliveryCheckpoint(claim: Claim): Promise<DeliveryProgress> {
    const { rows: [step] } = await this.pool.query<{ output: DeliveryProgress | null }>(`
      SELECT s.output FROM steps s JOIN tasks t ON t.id=s.task_id AND t.version=s.version
      WHERE s.id=$1 AND t.id=$2 AND s.version=$3 AND s.attempt=$4 AND s.status='running'
        AND s.lease_until>clock_timestamp() AND s.capability=$5 AND (t.workflow=$6 OR s.capability LIKE '${COMPOSED_CAPABILITY}%')
    `, [claim.stepId, claim.taskId, claim.version, claim.attempt, claim.capability, CODE_DELIVERY]);
    if (!step) throw new TaskConflict('代码交付阶段的租约已失效。');
    return step.output ?? {};
  }

  async saveDeliveryCheckpoint(claim: Claim, output: DeliveryProgress): Promise<void> {
    await this.transaction(async db => {
      const task = await lockTask(db, claim.taskId);
      if ((task.workflow !== CODE_DELIVERY && !claim.capability.startsWith(COMPOSED_CAPABILITY)) || task.version !== claim.version || task.status !== 'running') {
        throw new TaskConflict('代码交付计划版本已变化。');
      }
      const updated = await db.query(`
        UPDATE steps SET output=$5 WHERE id=$1 AND task_id=$2 AND version=$3 AND attempt=$4 AND capability=$6
          AND status='running' AND lease_until>clock_timestamp()
      `, [claim.stepId, claim.taskId, claim.version, claim.attempt, output, claim.capability]);
      if (updated.rowCount !== 1) throw new TaskConflict('代码交付阶段的租约已失效。');
    });
  }

  async answerDelivery(id: string, questionId: string, version: number, answer: string, goal?: GoalSpec) {
    return this.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock($1)', [GRAPH_LOCK]);
      const task = await lockTask(db, id);
      const { rows: [plan] } = await db.query<StoredPlan>(
        'SELECT input,goal,delivery_step FROM plans WHERE task_id=$1 AND version=$2', [id, task.version]);
      const snapshot = plan?.input[SNAPSHOT_KEY] ? pinnedSnapshot(plan.input) : undefined;
      if (task.workflow !== CODE_DELIVERY && snapshot?.key !== task.workflow) throw new TaskConflict('该任务没有代码交付上升事项。');
      const response: JsonObject = { questionId, answer, goal: goal ? { objective: goal.objective, acceptance: [...goal.acceptance], ...(goal.constraints ? { constraints: [...goal.constraints] } : {}) } : null };
      const { rows: [earlier] } = await db.query<{ same: boolean }>(`
        SELECT data=$3::jsonb AS same FROM task_events
        WHERE task_id=$1 AND kind='delivery.answered' AND data->>'questionId'=$2
      `, [id, questionId, JSON.stringify(response)]);
      if (earlier) {
        if (!earlier.same) throw new TaskConflict('同一上升事项已提交不同的答复。');
        return;
      }
      if (task.version !== version || task.status !== 'queued') throw new TaskConflict('任务版本或上升状态已变化。');
      const { rows: [step] } = await db.query<{ id: string; output: DeliveryProgress }>(`
        SELECT id,output FROM steps WHERE task_id=$1 AND version=$2 AND status='queued'
          AND output->'deliveryAttempt'->>'status'='waiting_for_user'
          AND output->'deliveryAttempt'->>'id'=$3
      `, [id, version, questionId]);
      if (!step) throw new TaskConflict('找不到待答复的上升事项。');
      let activeVersion = version;
      let stageId = step.id;
      if (goal) {
        if (!plan) throw new TaskConflict('原任务计划不存在。');
        if (canonicalJson(goal) !== canonicalJson(plan.goal)) {
          const original = await originalWorkflow(db, task, plan);
          activeVersion = await restartPlan(db, task, original, plan.input, goal);
          const { rows: [entry] } = await db.query<{ id: string }>(
            'SELECT id FROM steps WHERE task_id=$1 AND version=$2 AND position=0', [id, activeVersion]);
          if (!entry) throw new TaskConflict('新任务入口阶段不存在。');
          stageId = entry.id;
        }
      }
      await db.query('UPDATE steps SET output=$2 WHERE id=$1', [stageId, {
        feedback: { previous: step.output.receipt ?? null, answer },
      }]);
      await event(db, task.id, activeVersion, 'delivery.answered', response);
    });
  }

  private async advanceDelivery(db: PoolClient, task: TaskRow, claim: Claim, output: JsonObject, snapshot?: WorkflowSnapshot) {
    const receipt = output.receipt as unknown as StageReceipt | undefined;
    const attempt = output.deliveryAttempt as unknown as DeliveryAttempt;
    const pause = attempt?.status === 'waiting_for_user' || attempt?.status === 'reconciling';
    if (!pause && receipt?.verdict !== 'needs_rework' && receipt?.verdict !== 'failed') return null;
    if (task.version !== claim.version || (task.status !== 'running' && task.status !== 'queued') || (await db.query(`
      SELECT 1 FROM steps WHERE id=$1 AND task_id=$2 AND version=$3 AND attempt=$4
        AND status='running' AND lease_until>clock_timestamp() FOR UPDATE
    `, [claim.stepId, task.id, claim.version, claim.attempt])).rowCount !== 1) {
      await event(db, task.id, claim.version, 'step.late_receipt', { key: claim.key, stepId: claim.stepId, attempt: claim.attempt });
      return false;
    }
    if (pause) {
      await db.query("UPDATE steps SET status='queued',output=$2,lease_until=NULL WHERE id=$1", [claim.stepId, output]);
      // 红蓝对抗加固（漏洞 #1）：仅当同版本不再有其他在途 running 步骤时，才把任务回退为 queued，
      // 防止并发兄弟节点进入 reconciling 时误改 tasks.status 导致正在运行的兄弟节点完成回执被判为 late_receipt。
      const { rows: [otherRunning] } = await db.query(
        "SELECT 1 FROM steps WHERE task_id=$1 AND version=$2 AND id<>$3 AND status='running' AND lease_until>clock_timestamp() LIMIT 1",
        [task.id, claim.version, claim.stepId],
      );
      if (!otherRunning) {
        await db.query("UPDATE tasks SET status='queued' WHERE id=$1", [task.id]);
      }
      await event(db, task.id, claim.version, 'delivery.' + attempt.status, {
        stage: claim.key, attemptId: attempt.id, ...(receipt ? { receipt: output.receipt! } : {}),
      });
      return true;
    }
    const MAX_STAGE_REWORKS = 2;
    const MAX_GLOBAL_REWORKS = 5;
    const currentNode = snapshot?.nodes.find(node => node.key === claim.key);
    let validTargets: string[];
    if (snapshot) {
      const { rows: doneRows } = await db.query<{ key: string }>(
        "SELECT key FROM steps WHERE task_id=$1 AND version=$2 AND status='done' AND COALESCE(output->>'workflowBranchSkipped','false') <> 'true'",
        [task.id, claim.version],
      );
      const executedKeys = new Set(doneRows.map(row => row.key));
      const strictAncestors = ancestors(snapshot.nodes, claim.key);
      validTargets = snapshot.nodes
        .filter(node => strictAncestors.has(node.key) && executedKeys.has(node.key))
        .map(node => node.key);
    } else {
      const { rows: doneRows } = await db.query<{ key: string }>(
        "SELECT key FROM steps WHERE task_id=$1 AND version=$2 AND status='done' AND position<(SELECT position FROM steps WHERE id=$3) ORDER BY position ASC",
        [task.id, claim.version, claim.stepId],
      );
      validTargets = doneRows.map(row => row.key);
    }
    const requestedTarget = receipt?.reworkTarget;
    const defaultTarget = snapshot
      ? currentNode?.reworkTo
      : reworkStage(claim.key as DeliveryStage);
    const target = requestedTarget ?? defaultTarget;
    const invalidTargetReason = !target || target === claim.key
      ? `阶段 ${claim.key} 未提供有效的上游返工目标，禁止原地重复返工，已终止并上升。`
      : !validTargets.includes(target)
        ? `阶段 ${claim.key} 指定的返工目标 ${target} 不在已执行的严格上游阶段内（可选：${validTargets.join('、') || '无'}），已终止并上升。`
        : undefined;
    const { rows: reworkRows } = await db.query<{ stage: string | null }>(
      "SELECT data->>'stage' AS stage FROM task_events WHERE task_id=$1 AND kind='delivery.rework'", [task.id]);
    const globalReworkCount = reworkRows.length;
    const stageReworkCount = reworkRows.filter(row => row.stage === claim.key).length;
    const limitExceededReason = stageReworkCount >= MAX_STAGE_REWORKS
      ? `阶段 ${claim.key} 自动返工已达上限（${MAX_STAGE_REWORKS} 次），已终止并上升：${receipt?.summary ?? '请人工介入处理。'}`
      : globalReworkCount >= MAX_GLOBAL_REWORKS
        ? `全局自动返工已达上限（${MAX_GLOBAL_REWORKS} 次），已终止并上升：${receipt?.summary ?? '请人工介入处理。'}`
        : undefined;
    if (receipt?.verdict === 'failed' || !target || invalidTargetReason || limitExceededReason) {
      const error = receipt?.verdict === 'failed'
        ? receipt.summary
        : (invalidTargetReason ?? limitExceededReason)!;
      if (snapshot && await this.canTolerateStepFailure(db, task, snapshot, claim.key)) {
        const toleratedOutput: JsonObject = {
          ...output,
          workflowBranchSkipped: true,
          workflowBranchFailedTolerated: true,
          toleratedError: error,
        };
        await db.query("UPDATE steps SET status='done',output=$2,error=$3,lease_until=NULL WHERE id=$1", [claim.stepId, toleratedOutput, error]);
        await event(db, task.id, claim.version, 'step.failed_tolerated', { key: claim.key, stepId: claim.stepId, error, receipt: output.receipt! });
        return true;
      }
      await db.query("UPDATE steps SET status='failed',output=$2,error=$3,lease_until=NULL WHERE id=$1", [claim.stepId, output, error]);
      await event(db, task.id, claim.version, 'step.failed', { key: claim.key, stepId: claim.stepId, error, receipt: output.receipt! });
      await failTask(db, task, { id: claim.stepId, key: claim.key }, ABORTED_STEP_ERROR);
      return true;
    }
    if (snapshot) {
      await db.query(`
        UPDATE steps SET status='queued',output=CASE WHEN key=$3 THEN $4::jsonb ELSE NULL END,error=NULL,lease_until=NULL
        WHERE task_id=$1 AND version=$2 AND key=ANY($5::text[])
      `, [task.id, claim.version, target, JSON.stringify({ feedback: output.receipt }), [...descendants(snapshot.nodes, target)]]);
      await this.recordBranchSkips(db, task, snapshot);
    } else await db.query(`
      UPDATE steps SET status='queued',output=CASE WHEN key=$3 THEN $4::jsonb ELSE NULL END,error=NULL,lease_until=NULL
      WHERE task_id=$1 AND version=$2 AND position>=(SELECT position FROM steps WHERE task_id=$1 AND version=$2 AND key=$3)
    `, [task.id, claim.version, target, JSON.stringify({ feedback: output.receipt })]);
    await db.query("UPDATE tasks SET status='queued' WHERE id=$1", [task.id]);
    await event(db, task.id, claim.version, 'delivery.rework', {
      stage: claim.key, target,
      stageReworkCount: stageReworkCount + 1,
      globalReworkCount: globalReworkCount + 1,
      receipt: output.receipt!,
    });
    return true;
  }

  /**
   * P1 并发扇出法定数降级判定（Quorum / Min-K-of-N）：
   * 仅当失败步骤的所有直接下游节点都显式声明了 `minRequiredNeeds`，且扣除所有已失败/容错失败上游后
   * 仍可能满足法定数时返回 true，允许该失败分支被隔离跳过而不判死整张任务单。
   */
  private async canTolerateStepFailure(
    db: PoolClient,
    task: TaskRow,
    snapshot: WorkflowSnapshot,
    failedKey: string,
  ): Promise<boolean> {
    const dependents = snapshot.nodes.filter(node => node.needs.includes(failedKey));
    if (dependents.length === 0) return false;
    if (dependents.some(dep => dep.minRequiredNeeds === undefined)) return false;
    const { rows } = await db.query<{ key: string; status: string; tolerated: boolean; branch_skipped: boolean }>(`
      SELECT key, status,
        COALESCE((output->>'workflowBranchFailedTolerated')::boolean, false) AS tolerated,
        COALESCE((output->>'workflowBranchSkipped')::boolean, false) AS branch_skipped
      FROM steps WHERE task_id=$1 AND version=$2
    `, [task.id, task.version]);
    const byKey = new Map(rows.map(row => [row.key, row]));
    for (const dep of dependents) {
      let unavailableCount = 0;
      for (const need of dep.needs) {
        if (need === failedKey) {
          unavailableCount += 1;
          continue;
        }
        const row = byKey.get(need);
        if (!row || row.status === 'failed' || row.tolerated || row.branch_skipped) {
          unavailableCount += 1;
        }
      }
      const possibleOk = dep.needs.length - unavailableCount;
      if (possibleOk < dep.minRequiredNeeds!) return false;
    }
    return true;
  }

  private async recordBranchSkips(db: PoolClient, task: TaskRow, snapshot: WorkflowSnapshot): Promise<boolean> {
    const { rows } = await db.query<{ key: string; receipt: StageReceipt }>(`
      SELECT key,output->'receipt' AS receipt FROM steps
      WHERE task_id=$1 AND version=$2 AND status='done' AND output->'receipt' IS NOT NULL
    `, [task.id, task.version]);
    const keys = skippedNodes(snapshot, new Map(rows.map(row => [row.key, row.receipt])));
    if (!keys.length) return false;
    const { rows: skipped } = await db.query<{ key: string; id: string }>(`
      UPDATE steps SET status='done',output='{"workflowBranchSkipped":true}'::jsonb WHERE task_id=$1 AND version=$2
        AND key=ANY($3::text[]) AND status='queued' RETURNING id,key
    `, [task.id, task.version, keys]);
    for (const step of skipped) await event(db, task.id, task.version, 'step.skipped', { key: step.key, stepId: step.id });

    // Round 3 补充 #7：业务分叉跳过（workflowBranchSkipped）同样可能导致下游汇合节点的可用上游数低于
    // minRequiredNeeds 法定数；此处检查受影响汇合节点，一旦不可能满足法定数，立即 failTask 止损，
    // 防止汇合节点被永远挂起或在非法法定数下错误执行。
    if (skipped.length > 0) {
      const skippedKeySet = new Set(skipped.map(s => s.key));
      const { rows: allSteps } = await db.query<{
        id: string; key: string; status: string; tolerated: boolean; branch_skipped: boolean;
      }>(`
        SELECT id, key, status,
          COALESCE((output->>'workflowBranchFailedTolerated')::boolean, false) AS tolerated,
          COALESCE((output->>'workflowBranchSkipped')::boolean, false) AS branch_skipped
        FROM steps WHERE task_id=$1 AND version=$2
      `, [task.id, task.version]);
      const byKey = new Map(allSteps.map(row => [row.key, row]));
      for (const node of snapshot.nodes) {
        if (node.minRequiredNeeds === undefined) continue;
        if (!node.needs.some(need => skippedKeySet.has(need))) continue;
        const nodeStep = byKey.get(node.key);
        if (!nodeStep || nodeStep.branch_skipped || nodeStep.status === 'done' || nodeStep.status === 'failed') continue;
        let unavailableCount = 0;
        for (const need of node.needs) {
          const upstream = byKey.get(need);
          if (!upstream || upstream.status === 'failed' || upstream.tolerated || upstream.branch_skipped) {
            unavailableCount += 1;
          }
        }
        const possibleOk = node.needs.length - unavailableCount;
        if (possibleOk < node.minRequiredNeeds) {
          const quorumErr = `汇合节点 ${node.key} 剩余可用上游（${possibleOk}）低于最小法定数 minRequiredNeeds=${node.minRequiredNeeds}，任务终止。`;
          await db.query("UPDATE steps SET status='failed', error=$2, lease_until=NULL WHERE id=$1", [nodeStep.id, quorumErr]);
          await event(db, task.id, task.version, 'step.failed', {
            key: node.key, stepId: nodeStep.id, error: quorumErr, quorumUnsatisfied: true,
          });
          await failTask(db, task, { id: nodeStep.id, key: node.key }, ABORTED_STEP_ERROR);
          return true;
        }
      }
    }
    return false;
  }

  async finish(claim: Claim, result: { output: JsonObject } | { error: string }) {
    // 延期等待不是失败：交还租约、把步骤退回可领取状态，等待闸门留在表里，
    // 直到真正的前置任务产生结果后才再次被领取。
    if ('error' in result && result.error.startsWith(STEP_DEFER_PREFIX)) {
      return this.defer(claim, parseDeferral(result.error));
    }
    const finished = await this.transaction(async db => {
      const task = await lockTask(db, claim.taskId);
      const data = { key: claim.key, stepId: claim.stepId, attempt: claim.attempt, ...result };
      const completed = 'output' in result;
      let snapshot: WorkflowSnapshot | undefined;
      if (claim.capability.startsWith(COMPOSED_CAPABILITY)) {
        const { rows: [plan] } = await db.query<{ input: JsonObject }>(
          'SELECT input FROM plans WHERE task_id=$1 AND version=$2', [task.id, claim.version]);
        snapshot = plan && pinnedSnapshot(plan.input);
        if (!snapshot || snapshot.key !== task.workflow) throw new Error('任务缺少已固定的工作流快照。');
      }
      const codeDelivery = task.workflow === CODE_DELIVERY || Boolean(snapshot);
      if (codeDelivery && completed) {
        const transitioned = await this.advanceDelivery(db, task, claim, result.output, snapshot);
        if (transitioned !== null) return transitioned;
      }
      const tolerateFailure = !completed && Boolean(snapshot)
        && await this.canTolerateStepFailure(db, task, snapshot!, claim.key);
      const nextStatus = completed || tolerateFailure ? 'done' : 'failed';
      const nextOutput: JsonObject | null = completed
        ? result.output
        : tolerateFailure
          ? { workflowBranchSkipped: true, workflowBranchFailedTolerated: true, toleratedError: result.error }
          : null;
      // Round 4 P1-1：
      // - 正常完成（completed）：写入新 output；
      // - 容错失败（tolerateFailure）：使用 SQL JSONB 合并 `COALESCE(output, '{}'::jsonb) || $5::jsonb`，
      //   完整保留步骤已有 checkpoint（如 deliveryAttempt / verifiedOutput）并叠加容错跳过标记；
      // - 失败（!completed && !tolerateFailure）：保留已有 output checkpoint（绝不擦除为 NULL）。
      const updated = task.version === claim.version && (task.status === 'running' || task.status === 'queued') && (await db.query(`
        UPDATE steps SET status=$4, output=CASE
          WHEN $7 THEN $5::jsonb
          WHEN $8 THEN COALESCE(output, '{}'::jsonb) || $5::jsonb
          ELSE COALESCE(output, $5::jsonb)
        END, error=$6, lease_until=NULL
        WHERE id=$1 AND attempt=$2 AND task_id=$3 AND status='running' AND lease_until>clock_timestamp()
      `, [claim.stepId, claim.attempt, task.id, nextStatus, nextOutput, completed ? null : result.error, completed, tolerateFailure])).rowCount === 1;
      if (!updated) {
        await event(db, task.id, claim.version, 'step.late_receipt', data);
        return false;
      }
      await event(
        db,
        task.id,
        claim.version,
        completed ? 'step.completed' : tolerateFailure ? 'step.failed_tolerated' : 'step.failed',
        data,
      );
      if (!completed && !tolerateFailure) {
        await failTask(db, task, { id: claim.stepId, key: claim.key }, ABORTED_STEP_ERROR);
      } else if (completed) {
        if (snapshot) {
          const node = snapshot.nodes.find(node => node.key === claim.key);
          if (node?.branches) {
            const receipt = result.output.receipt as unknown as StageReceipt;
            const target = branchTarget(node, receipt?.deliveryPath);
            if (!target || receipt.verdict !== 'passed') throw new Error('分流回执缺少唯一的已通过业务分支。');
            await event(db, task.id, claim.version, 'delivery.branch_selected', { from: node.key, to: target, path: receipt.deliveryPath! });
            const quorumFailed = await this.recordBranchSkips(db, task, snapshot);
            if (quorumFailed) return true;
          }
        }
        const { rows: [pending] } = await db.query(
          "SELECT 1 FROM steps WHERE task_id=$1 AND version=$2 AND status<>'done' LIMIT 1", [task.id, claim.version]);
        if (!pending) {
          const { rows: [receipt] } = await db.query<{ output: JsonObject }>(`
            SELECT s.output FROM plans p JOIN steps s
              ON s.task_id=p.task_id AND s.version=p.version AND s.key=p.delivery_step
            WHERE p.task_id=$1 AND p.version=$2 AND s.status='done'
          `, [task.id, claim.version]);
          const verified = delivery(receipt?.output ?? null, task.workflow);
          const status = verified ? (codeDelivery ? 'delivered' : 'review') : 'failed';
          await db.query('UPDATE tasks SET status=$2 WHERE id=$1', [task.id, status]);
          await event(db, task.id, claim.version, verified ? (status === 'delivered' ? 'task.delivered' : 'task.review') : 'task.invalid_receipt',
            verified ?? { error: '验收步骤没有返回产物版本。' });
        }
      }
      return true;
    });
    return finished;
  }

  /**
   * 记录一条任务事件（调用方自带连接与事务）。
   *
   * 供编排层在持有 `GRAPH_LOCK` 的图编辑事务里补写回执事件，保证「改图」与
   * 「记账」在同一事务里提交：要么都可见，要么都不可见。
   */
  async recordEvent(db: PoolClient, taskId: string, version: number, kind: string, data: JsonObject = {}) {
    await event(db, taskId, version, kind, data);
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
    if (task.workflow === LEAD_WORKFLOW_KEY && task.status === 'review' && status === 'delivered') {
      // 旧运行时可能已为仍在执行的子任务生成父回执，验收前再检查一次。
      const { rows: [blocked] } = await db.query<{ id: string; status: string }>(`
        WITH children AS (
          SELECT child.id, child.workflow, child.status FROM steps s
          CROSS JOIN LATERAL jsonb_array_elements_text(s.output->'childTaskIds') AS ref(id)
          JOIN tasks child ON child.id::text=ref.id
          WHERE s.task_id=$1 AND s.version=$2 AND s.key=$3
        )
        SELECT id, status FROM children WHERE status <> 'delivered'
          AND workflow <> 'agent.code-worktree.v1'
          AND (workflow <> 'agent.code-review.v1'
            OR NOT EXISTS (SELECT 1 FROM children WHERE workflow='agent.code-worktree.v1'))
        ORDER BY id LIMIT 1
      `, [id, request.version, LEAD_VERIFY_STEP_KEY]);
      if (blocked) throw new TaskConflict(`必需子任务 ${blocked.id} 尚未交付（${blocked.status}），不能验收父任务。`);
    }
    if (task.status !== status) {
      await db.query('UPDATE tasks SET status=$2 WHERE id=$1', [id, status]);
      await event(db, id, task.version, 'task.decided', { decision: request.decision, sha256: request.sha256 });
    }
    return status;
  }

  async list(options: { readonly archived?: 'exclude' | 'include' | 'only' } = {}) {
    const mode = options.archived ?? 'exclude';
    const filter = mode === 'only'
      ? 'WHERE t.archived_at IS NOT NULL'
      : mode === 'include'
        ? ''
        : 'WHERE t.archived_at IS NULL';
    const result = await this.pool.query<TaskSummary>(`
      SELECT ${summary} FROM tasks t JOIN plans p ON p.task_id=t.id AND p.version=t.version
      ${filter}
      ORDER BY t.updated_at DESC, t.id LIMIT 100
    `);
    return result.rows;
  }

  async findByIdPrefix(idPrefix: string) {
    const { rows } = await this.pool.query<Pick<TaskSummary, 'id' | 'title'>>(`
      SELECT id, title FROM tasks WHERE starts_with(id::text, lower($1)) ORDER BY id LIMIT 6
    `, [idPrefix]);
    return rows;
  }

  /**
   * 待评审任务摘要（决策收件箱的评审分区），按最近更新优先。
   *
   * 只读当前计划版本（`plans.version = tasks.version`）：旧版本的输入与目标已被
   * 重规划替换，把它们列进收件箱会让评审人看到过期需求。排序与 `list` 同口径
   * （`updated_at` 倒序 + `id` 稳定尾键），`limit` 只是读取上界。
   */
  async listReview(limit = 100): Promise<TaskSummary[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new TaskConflict('评审列表查询条数上限必须是 1 到 1000 的整数。');
    }
    const { rows } = await this.pool.query<Omit<TaskSummary, 'updatedAt'> & { updatedAt: Date | string }>(`
      SELECT t.id, t.title, t.workflow, t.status, t.version, p.input, p.goal, t.updated_at AS "updatedAt"
      FROM tasks t JOIN plans p ON p.task_id=t.id AND p.version=t.version
      WHERE t.status='review'
      ORDER BY t.updated_at DESC, t.id
      LIMIT $1
    `, [limit]);
    return rows.map(row => ({
      ...row,
      updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : new Date(row.updatedAt).toISOString(),
    }));
  }

  async snapshot(id: string): Promise<TaskDetail> {
    return this.transaction(async db => {
      const { rows: [row] } = await db.query<TaskSummary & { event_seq: number; workflow_snapshot: string | null }>(`
        SELECT ${summary},t.event_seq,p.input->'${SNAPSHOT_KEY}'->>'id' AS workflow_snapshot FROM tasks t JOIN plans p ON p.task_id=t.id AND p.version=t.version WHERE t.id=$1
      `, [id]);
      if (!row) throw new TaskMissing('任务不存在。');
      const { event_seq: cursor, workflow_snapshot, ...task } = row;
      const { rows: steps } = await db.query<TaskStep>(`
        SELECT s.id,s.key,s.version,s.status,s.attempt,s.output,s.error,
          COALESCE(s.output->>'workflowBranchSkipped','false')='true' AS skipped,
          ARRAY(SELECT d.upstream_id FROM dependencies d WHERE d.step_id=s.id ORDER BY d.upstream_id) AS "upstreamIds"
        FROM steps s WHERE task_id=$1 ORDER BY version,position
      `, [id]);
      const { rows: events } = await db.query<TaskEvent>(`
        SELECT * FROM (
          SELECT seq,kind,version,data,at FROM task_events WHERE task_id=$1 ORDER BY seq DESC LIMIT 100
        ) recent ORDER BY seq
      `, [id]);
      const receipt = await this.artifact(id, task.version, db);
      const codeDelivery = task.workflow === CODE_DELIVERY || Boolean(workflow_snapshot);
      const current = codeDelivery
        ? steps.find(step => step.version === task.version && step.status !== 'done')
        : undefined;
      const output = current?.output as DeliveryProgress | null | undefined;
      const attempt = output?.deliveryAttempt;
      return {
        task, steps, events, cursor,
        ...(workflow_snapshot ? { workflowSnapshotId: workflow_snapshot } : {}),
        ...(codeDelivery ? { deliveryProgress: {
          state: task.status === 'delivered' || task.status === 'failed' ? task.status
            : attempt?.status === 'waiting_for_user' || attempt?.status === 'reconciling' ? attempt.status : task.status,
          stage: current?.key ?? null,
          ...(attempt ? { attemptId: attempt.id } : {}),
          ...(output?.reason ? { reason: String(output.reason) } : {}),
          ...(attempt?.status === 'waiting_for_user' && output?.receipt ? { request: output.receipt as JsonObject } : {}),
        } } : {}),
        delivery: receipt && {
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

  /**
   * 主动取消任务（`POST /api/v1/tasks/:id/cancel`）。
   *
   * 语义与边界：
   * - 只有 `queued` / `running` / `review` 可取消；`delivered` / `failed` 抛
   *   `TaskConflict`。`review` 也允许：待验收任务尚未对下游生效（`taskReady` 只认
   *   `delivered`），放弃它是调用方的正当选择。
   * - 已为 `rejected` 时**幂等**返回 `cancelled=false` / `alreadyCancelled=true`，
   *   不写事件、不改步骤——重复取消（例如竞速里两路同时收口）不该被当成错误。
   * - 取消把本版本所有 `queued` / `running` 步骤翻成 `superseded` 并清空
   *   `lease_until`：这与重规划（`restartPlan`）用的是同一档状态，Worker 的
   *   `runnable` 与 Worker 池的 `RUNNABLE` 都只认 `queued`/`running`，因此取消后
   *   在途步骤即便继续跑完，`finish` 的持有租约复检也必然落空，回执只会记成
   *   `step.late_receipt`，绝不会把已取消的任务重新推回 running。
   * - 这里**不**清空 `output` / 不写 `error`：被取消的步骤保留既有输出作为现场，
   *   排查时能看清它停在哪一步；终止事实由 `task.cancelled` 事件表达。
   * - 终局解除：取消同样是「永不再前进」，等它的编排终验必须被放行，否则主任务
   *   会永久卡在 `running`（与失败路径同一口径，事件 kind 区别于
   *   `subtask_failed_unblocked`）。
   * - 任务图只在状态与步骤行上改动，没有任何 schema 变化，因此不需要迁移。
   */
  async cancelTask(id: string, reason?: string): Promise<CancelTaskResult> {
    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    return this.transaction(async db => {
      const task = await lockTask(db, id);
      if (task.status === 'rejected') {
        return { id: task.id, status: task.status, version: task.version, cancelled: false,
          alreadyCancelled: true, supersededStepIds: [], eventSeq: task.event_seq };
      }
      if (!CANCELLABLE_STATUSES.includes(task.status)) {
        throw new TaskConflict(
          `只有 queued、running 或 review 状态的任务可以取消，任务 ${task.id} 当前状态为 ${task.status}。`,
        );
      }
      // 先锁住要改的步骤行再改状态：租约续期（`renew`）只碰步骤行、不锁任务行，
      // 先取步骤锁能让「取消」与「交回执」严格串行，不留下半取消的窗口。
      const { rows: pending } = await db.query<{ id: string; key: string; attempt: number }>(`
        SELECT id, key, attempt FROM steps
        WHERE task_id=$1 AND version=$2 AND status IN ('queued','running')
        ORDER BY position FOR UPDATE
      `, [task.id, task.version]);
      if (pending.length) {
        await db.query(`
          UPDATE steps SET status='superseded', lease_until=NULL
          WHERE task_id=$1 AND version=$2 AND status IN ('queued','running')
        `, [task.id, task.version]);
      }
      await db.query("UPDATE tasks SET status='rejected' WHERE id=$1", [task.id]);
      await event(db, task.id, task.version, 'task.cancelled', {
        previousStatus: task.status,
        supersededStepIds: pending.map(step => step.id),
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      });
      // 放行等它的编排终验。锚点用第一个被取代的步骤；没有未完成步骤时（只可能
      // 是 `review` 任务，其步骤全为 done）仍然按任务 ID 解除等待边。
      const anchor = pending[0] ?? { id: '', key: '' };
      await unblockWaitingLeads(db, task.id, task.version, anchor.id, anchor.key, 'subtask_cancelled_unblocked');
      const { rows: [updated] } = await db.query<{ event_seq: number }>(
        'SELECT event_seq FROM tasks WHERE id=$1', [task.id]);
      return { id: task.id, status: 'rejected' as const, version: task.version, cancelled: true,
        alreadyCancelled: false, supersededStepIds: pending.map(step => step.id),
        eventSeq: updated?.event_seq ?? task.event_seq };
    });
  }

  /**
   * 归档终态任务：仅允许对已完成（delivered）、取消/退回（rejected）或失败（failed）的任务归档。
   * 归档保留原 status，仅设置 archived_at，使其不再出现在默认列表与 aap status 看板中。
   */
  async archiveTask(id: string): Promise<{ readonly id: string; readonly status: TaskStatus; readonly archivedAt: string }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [task] } = await client.query<{ id: string; status: TaskStatus; archived_at: Date | null }>(
        'SELECT id, status, archived_at FROM tasks WHERE id=$1 FOR UPDATE',
        [id],
      );
      if (!task) throw new TaskMissing('任务不存在。');
      if (task.status !== 'delivered' && task.status !== 'rejected' && task.status !== 'failed') {
        throw new TaskConflict(`仅允许归档已完成、已取消/退回或已失败的任务，当前状态为 ${task.status}。`);
      }
      const { rows: [updated] } = await client.query<{ archived_at: Date }>(
        'UPDATE tasks SET archived_at = COALESCE(archived_at, clock_timestamp()) WHERE id=$1 RETURNING archived_at',
        [id],
      );
      await client.query('COMMIT');
      return { id: task.id, status: task.status, archivedAt: updated!.archived_at.toISOString() };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * 恢复已归档任务：清除 archived_at，原样恢复到归档前的 status。
   */
  async unarchiveTask(id: string): Promise<{ readonly id: string; readonly status: TaskStatus; readonly archivedAt: null }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [task] } = await client.query<{ id: string; status: TaskStatus }>(
        'SELECT id, status FROM tasks WHERE id=$1 FOR UPDATE',
        [id],
      );
      if (!task) throw new TaskMissing('任务不存在。');
      await client.query('UPDATE tasks SET archived_at = NULL WHERE id=$1', [id]);
      await client.query('COMMIT');
      return { id: task.id, status: task.status, archivedAt: null };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * 仅允许物理删除已归档（archived_at IS NOT NULL）的任务，且无关联子任务或被其他任务依赖。
   * 两步安全阀：终态任务 → archive → delete，防止误删活跃或未归档的历史记录。
   */
  async deleteTask(id: string): Promise<{ readonly deleted: true; readonly id: string; readonly status: TaskStatus }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [task] } = await client.query<{ id: string; status: TaskStatus; archived_at: Date | null }>(
        'SELECT id, status, archived_at FROM tasks WHERE id=$1 FOR UPDATE',
        [id],
      );
      if (!task) throw new TaskMissing('任务不存在。');
      if (!task.archived_at) {
        throw new TaskConflict('仅允许删除已归档的任务，请先执行 aap task archive 归档。');
      }
      const { rows: [child] } = await client.query(
        'SELECT 1 FROM task_delegations WHERE parent_task_id=$1 LIMIT 1',
        [id],
      );
      if (child) throw new TaskConflict('该任务存在关联子任务，请先删除子任务。');
      const { rows: [downstream] } = await client.query(
        'SELECT 1 FROM task_dependencies WHERE upstream_id=$1 LIMIT 1',
        [id],
      );
      if (downstream) throw new TaskConflict('该任务正被其他下游任务依赖，无法删除。');

      await client.query('DELETE FROM task_delegations WHERE child_task_id=$1', [id]);
      await client.query(`
        DELETE FROM dependencies
        WHERE step_id IN (SELECT id FROM steps WHERE task_id=$1)
           OR upstream_id IN (SELECT id FROM steps WHERE task_id=$1)
      `, [id]);
      await client.query('DELETE FROM steps WHERE task_id=$1', [id]);
      await client.query('DELETE FROM task_dependencies WHERE task_id=$1', [id]);
      await client.query('DELETE FROM plans WHERE task_id=$1', [id]);
      await client.query('DELETE FROM task_events WHERE task_id=$1', [id]);
      await client.query('DELETE FROM tasks WHERE id=$1', [id]);
      await client.query('COMMIT');
      return { deleted: true, id: task.id, status: task.status };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
