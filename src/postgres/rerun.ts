import type { Pool } from 'pg';
import { jsonlWorkflow } from '../local/workflow.ts';
import { leadOrchestrateWorkflow } from '../orchestration/lead.ts';
import { llmBriefWorkflow } from '../local/llm-workflow.ts';
import { TaskConflict, TaskMissing, type PgTasks, type TaskUpstream, type Workflow } from './tasks.ts';

/**
 * 上游重交精准重跑 + 共享资源写序仲裁锁（M2 / v11 板块 ②）。
 *
 * 两件事必须分开理解：
 *
 * 1. **重跑计划**完全由 `task_dependencies` 的版本绑定推导：只有**真正绑定到
 *    被重交版本**的下游才会进入计划。未绑定该版本、或已交付的下游一律不动，
 *    并给出具体原因。重跑复用 `PgTasks.replan` 产生新版本，绝不改写旧版本行。
 *
 * 2. **写序锁**按 `resource_key` 粒度互斥，持有者由 `(owner_task_id, owner_version)`
 *    标识，租约到期即视为无人持有。锁与既有 advisory lock 域分离。
 */

// 92614001 迁移、92614002 RSI、92614003 委派、92614004 图、92614005..92614008 账本、
// 92614009 共享上下文、92614010 审批；共享资源锁独占 92614011。
const RESOURCE_LOCK = 92614011;

export const MAX_RERUN_DEPTH = 10;
export const DEFAULT_RESOURCE_LEASE_MS = 30_000;
export const MAX_RESOURCE_LEASE_MS = 600_000;
export const MAX_RESOURCE_KEY_CHARS = 200;

export type RerunSkipReason = 'delivered' | 'rejected' | 'already-replanned' | 'in-flight';

export interface RerunPlanItem {
  readonly taskId: string;
  readonly version: number;
  /** 该下游实际绑定到的被重交版本；恒等于入参 `fromVersion`。 */
  readonly bindsVersion: number;
  /** 距被重交任务的依赖深度，根下游为 1。 */
  readonly depth: number;
}

export interface RerunPlannedEntry extends RerunPlanItem {
  readonly toVersion?: number;
  readonly reason?: RerunSkipReason;
}

export interface RerunPlan {
  readonly taskId: string;
  readonly fromVersion: number;
  readonly items: readonly RerunPlanItem[];
}

export interface RerunOutcome {
  readonly taskId: string;
  readonly fromVersion: number;
  readonly planned: readonly RerunPlannedEntry[];
  readonly rerun: readonly RerunPlannedEntry[];
  readonly skipped: readonly RerunPlannedEntry[];
}

export interface ResourceOwner {
  readonly taskId: string;
  readonly version: number;
}

export interface ResourceHolder extends ResourceOwner {
  readonly resourceKey: string;
  readonly leaseUntil: string;
  readonly acquiredAt: string;
}

export type ResourceAcquisition =
  | { readonly acquired: true; readonly holder: ResourceHolder; readonly renewed: boolean }
  | { readonly acquired: false; readonly holder: ResourceHolder };

interface DependencyRow {
  task_id: string;
  version: number;
  depth: number;
}

interface ResourceRow {
  resource_key: string;
  owner_task_id: string;
  owner_version: number;
  lease_until: Date | string;
  acquired_at: Date | string;
}

interface TaskStateRow {
  id: string;
  version: number;
  status: string;
  workflow: string;
  input: Record<string, unknown>;
}

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string') throw new TaskConflict(`${label}必须是字符串。`);
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > max) {
    throw new TaskConflict(`${label}必须是长度 1 到 ${max} 的非空字符串。`);
  }
  return trimmed;
}

function taskIdOf(value: unknown): string {
  const id = text(value, '任务 id', 64);
  if (!UUID.test(id)) throw new TaskConflict('任务 id 必须是 36 位小写 UUID。');
  return id;
}

function versionOf(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new TaskConflict(`${label}必须是大于等于 1 的整数。`);
  }
  return value as number;
}

function resourceKeyOf(value: unknown): string {
  const key = text(value, '共享资源 key', MAX_RESOURCE_KEY_CHARS);
  if (key.includes('\\') || key.startsWith('/') || key.split('/').includes('..')) {
    throw new TaskConflict('共享资源 key 不得包含反斜杠、绝对路径或 .. 段。');
  }
  return key;
}

function leaseMsOf(value: unknown): number {
  const lease = value ?? DEFAULT_RESOURCE_LEASE_MS;
  if (!Number.isSafeInteger(lease) || (lease as number) < 1 || (lease as number) > MAX_RESOURCE_LEASE_MS) {
    throw new TaskConflict(`资源锁租约必须是 1 到 ${MAX_RESOURCE_LEASE_MS} 之间的整数毫秒。`);
  }
  return lease as number;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function holderOf(row: ResourceRow): ResourceHolder {
  return {
    resourceKey: row.resource_key,
    taskId: row.owner_task_id,
    version: row.owner_version,
    leaseUntil: iso(row.lease_until),
    acquiredAt: iso(row.acquired_at),
  };
}

/**
 * 按任务已持久化的工作流 key 还原成可重跑的计划。未知工作流一律拒绝，
 * 不猜也不回退到任意默认工作流。
 */
function workflowFor(key: string): Workflow {
  if (key === 'mv.excerpt.v1') {
    // ACP 工作流依赖服务端冻结的母片引用，缺该上下文时不重建。
    throw new TaskConflict('ACP 短片工作流不支持自动重跑，请走人工重规划。');
  }
  if (key === 'local.jsonl-summary.v1') return jsonlWorkflow();
  if (key === 'local.llm-brief.v1') return llmBriefWorkflow();
  if (key === 'agent.lead-orchestrate.v1') return leadOrchestrateWorkflow();
  throw new TaskConflict(`工作流 ${key} 未登记自动重跑规则。`);
}

export class PgRerun {
  readonly pool: Pool;
  readonly tasks: PgTasks;

  constructor(pool: Pool, tasks: PgTasks) {
    this.pool = pool;
    this.tasks = tasks;
  }

  /**
   * 反向遍历 `task_dependencies`，只收集**真正绑定到 `fromVersion`** 的下游。
   * 结果按 `(depth, taskId)` 稳定排序，直接用于展示与重跑。
   */
  async planDownstream(taskId: string, fromVersion: number): Promise<RerunPlan> {
    const root = taskIdOf(taskId);
    const version = versionOf(fromVersion, '上游版本');
    const exists = await this.pool.query('SELECT 1 FROM plans WHERE task_id=$1 AND version=$2', [root, version]);
    if (!exists.rowCount) throw new TaskMissing('被重交的任务版本不存在。');

    // 只沿「绑定的上游版本 == 被重交版本」的边向下扩散；深度上限防止异常图导致失控。
    const { rows } = await this.pool.query<DependencyRow>(`
      WITH RECURSIVE downstream(task_id, version, depth) AS (
        SELECT d.task_id, d.version, 1
        FROM task_dependencies d
        WHERE d.upstream_id = $1 AND d.upstream_version = $2 AND d.task_id <> $1
        UNION
        SELECT d.task_id, d.version, w.depth + 1
        FROM downstream w
        JOIN task_dependencies d
          ON d.upstream_id = w.task_id AND d.upstream_version = w.version
        WHERE d.task_id <> w.task_id AND w.depth < $3
      )
      SELECT task_id, version, MIN(depth)::int AS depth
      FROM downstream
      GROUP BY task_id, version
      ORDER BY depth, task_id
    `, [root, version, MAX_RERUN_DEPTH]);

    if (rows.some(row => row.depth > MAX_RERUN_DEPTH)) {
      throw new TaskConflict(`下游依赖深度超过上限 ${MAX_RERUN_DEPTH}，拒绝自动重跑。`);
    }

    return {
      taskId: root,
      fromVersion: version,
      items: rows.map(row => ({
        taskId: row.task_id,
        version: row.version,
        bindsVersion: version,
        depth: row.depth,
      })),
    };
  }

  /**
   * 重跑受影响的下游。
   *
   * 语义（写进代码即契约）：
   * - `delivered` 下游**不自动重跑**，在 `skipped` 中标记 `delivered`；
   * - `rejected` 下游**不自动重跑**，标记 `rejected`；
   * - 仍有在途步骤（`running`）的下游标记 `in-flight`，不抢占；
   * - 其余下游逐个 `replan` 产生新版本，并在 `rerun` 中记录 `toVersion`。
   *
   * 幂等：重跑后下游新版本不再绑定旧版本，因此对同一 `(taskId, fromVersion)`
   * 再次调用时该下游已不在计划内，不会产生额外版本。
   */
  async recomputeDownstream(taskId: string, fromVersion: number): Promise<RerunOutcome> {
    const plan = await this.planDownstream(taskId, fromVersion);
    const planned: RerunPlannedEntry[] = [];
    const rerun: RerunPlannedEntry[] = [];
    const skipped: RerunPlannedEntry[] = [];
    // 改绑用的「上游新版本」映射。重跑根若已前进到新版本（典型的重交时序），
    // 以它当前版本入表；否则保持 fromVersion 不变，避免把依赖指向不存在的版本。
    const advanced = new Map<string, number>();
    const { rows: [rootState] } = await this.pool.query<{ version: number }>(
      'SELECT version FROM tasks WHERE id=$1', [plan.taskId]);
    if (rootState && rootState.version !== plan.fromVersion) {
      advanced.set(plan.taskId, rootState.version);
    }

    // 按深度升序处理，保证上游下游先于更深层重跑。
    for (const item of [...plan.items].sort((a, b) => a.depth - b.depth || (a.taskId < b.taskId ? -1 : 1))) {
      const { rows: [state] } = await this.pool.query<TaskStateRow>(`
        SELECT t.id, t.version, t.status, t.workflow, p.input
        FROM tasks t JOIN plans p ON p.task_id=t.id AND p.version=t.version
        WHERE t.id=$1
      `, [item.taskId]);
      if (!state) {
        skipped.push({ ...item, reason: 'already-replanned' });
        continue;
      }
      // 计划里的版本是绑定了旧上游的那一版；若任务已前进到别的版本，说明它已被重跑过。
      if (state.version !== item.version) {
        planned.push({ ...item, toVersion: state.version, reason: 'already-replanned' });
        skipped.push({ ...item, toVersion: state.version, reason: 'already-replanned' });
        continue;
      }
      if (state.status === 'delivered') {
        planned.push(item);
        skipped.push({ ...item, reason: 'delivered' });
        continue;
      }
      if (state.status === 'rejected') {
        planned.push(item);
        skipped.push({ ...item, reason: 'rejected' });
        continue;
      }
      const { rows: [running] } = await this.pool.query<{ live: boolean }>(`
        SELECT EXISTS (
          SELECT 1 FROM steps
          WHERE task_id=$1 AND version=$2 AND status='running' AND lease_until > clock_timestamp()
        ) AS live
      `, [item.taskId, item.version]);
      if (running?.live) {
        planned.push(item);
        skipped.push({ ...item, reason: 'in-flight' });
        continue;
      }

      planned.push(item);
      const workflow = workflowFor(state.workflow);
      // 重跑保留原输入与目标，只重建步骤计划；随后把跨任务依赖从「旧上游版本」
      // 改绑到本次重跑后的「新上游版本」，否则下一次重跑会再次命中同一批下游。
      const rebound = await this.reboundUpstreams(item.taskId, item.version, advanced);
      const toVersion = await this.tasks.replan(
        item.taskId,
        item.version,
        workflow,
        previous => previous,
        rebound,
      );
      advanced.set(item.taskId, toVersion);
      rerun.push({ ...item, toVersion });
    }

    return {
      taskId: plan.taskId,
      fromVersion: plan.fromVersion,
      planned,
      rerun,
      skipped,
    };
  }

  /**
   * 计算重跑后的跨任务依赖：凡是上游出现在本次重跑结果中的，改用其新版本，
   * 其余保持原绑定不变。这样重跑只影响真正受牵连的边。
   */
  private async reboundUpstreams(
    taskId: string,
    version: number,
    advanced: ReadonlyMap<string, number>,
  ): Promise<readonly TaskUpstream[]> {
    const { rows } = await this.pool.query<{ upstream_id: string; upstream_version: number }>(`
      SELECT upstream_id, upstream_version FROM task_dependencies
      WHERE task_id=$1 AND version=$2 ORDER BY upstream_id
    `, [taskId, version]);
    return rows.map(row => ({
      taskId: row.upstream_id,
      version: advanced.get(row.upstream_id) ?? row.upstream_version,
    }));
  }

  /**
   * 获取（或续租）共享资源写序锁。
   *
   * - 同一 owner 重复获取只续租，返回 `renewed: true`；
   * - 他人持有且租约未过期时返回 `acquired: false` 与当前持有者，**不抛错**；
   * - 租约已过期则直接抢占。
   */
  async acquireResource(
    resourceKey: string,
    owner: ResourceOwner,
    leaseMs: number = DEFAULT_RESOURCE_LEASE_MS,
  ): Promise<ResourceAcquisition> {
    const key = resourceKeyOf(resourceKey);
    const ownerTaskId = taskIdOf(owner?.taskId);
    const ownerVersion = versionOf(owner?.version, '持有者版本');
    const lease = leaseMsOf(leaseMs);

    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock($1, hashtext($2::text))', [RESOURCE_LOCK, key]);
      const { rows: [existing] } = await db.query<ResourceRow>(
        'SELECT * FROM shared_resource_locks WHERE resource_key=$1 FOR UPDATE', [key]);

      if (existing) {
        const sameOwner = existing.owner_task_id === ownerTaskId && existing.owner_version === ownerVersion;
        const { rows: [{ live }] } = await db.query<{ live: boolean }>(
          'SELECT lease_until > clock_timestamp() AS live FROM shared_resource_locks WHERE resource_key=$1', [key]);
        if (sameOwner) {
          const { rows: [renewed] } = await db.query<ResourceRow>(`
            UPDATE shared_resource_locks
            SET lease_until = clock_timestamp() + $2::int * interval '1 millisecond'
            WHERE resource_key=$1 RETURNING *
          `, [key, lease]);
          await db.query('COMMIT');
          return { acquired: true, holder: holderOf(renewed), renewed: true };
        }
        if (live) {
          await db.query('COMMIT');
          return { acquired: false, holder: holderOf(existing) };
        }
        const { rows: [taken] } = await db.query<ResourceRow>(`
          UPDATE shared_resource_locks
          SET owner_task_id=$2, owner_version=$3,
              lease_until = clock_timestamp() + $4::int * interval '1 millisecond',
              acquired_at = clock_timestamp()
          WHERE resource_key=$1 RETURNING *
        `, [key, ownerTaskId, ownerVersion, lease]);
        await db.query('COMMIT');
        return { acquired: true, holder: holderOf(taken), renewed: false };
      }

      const { rows: [created] } = await db.query<ResourceRow>(`
        INSERT INTO shared_resource_locks(resource_key, owner_task_id, owner_version, lease_until)
        VALUES ($1, $2, $3, clock_timestamp() + $4::int * interval '1 millisecond')
        RETURNING *
      `, [key, ownerTaskId, ownerVersion, lease]);
      await db.query('COMMIT');
      return { acquired: true, holder: holderOf(created), renewed: false };
    } catch (error) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      db.release();
    }
  }

  /**
   * 释放共享资源锁。只有当前持有者可以释放；锁本就不存在时返回 false（幂等）。
   */
  async releaseResource(resourceKey: string, owner: ResourceOwner): Promise<boolean> {
    const key = resourceKeyOf(resourceKey);
    const ownerTaskId = taskIdOf(owner?.taskId);
    const ownerVersion = versionOf(owner?.version, '持有者版本');

    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock($1, hashtext($2::text))', [RESOURCE_LOCK, key]);
      const { rows: [existing] } = await db.query<ResourceRow>(
        'SELECT * FROM shared_resource_locks WHERE resource_key=$1 FOR UPDATE', [key]);
      if (!existing) {
        await db.query('COMMIT');
        return false;
      }
      if (existing.owner_task_id !== ownerTaskId || existing.owner_version !== ownerVersion) {
        throw new TaskConflict(
          `共享资源 ${key} 当前由任务 ${existing.owner_task_id} v${existing.owner_version} 持有，非持有者不能释放。`,
        );
      }
      await db.query('DELETE FROM shared_resource_locks WHERE resource_key=$1', [key]);
      await db.query('COMMIT');
      return true;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      db.release();
    }
  }

  /**
   * 在持有写序锁的前提下执行 `fn`；无论 `fn` 成功或抛错都会释放锁。
   */
  async withResource<T>(
    resourceKey: string,
    owner: ResourceOwner,
    leaseMs: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    const acquisition = await this.acquireResource(resourceKey, owner, leaseMs);
    if (!acquisition.acquired) {
      throw new TaskConflict(
        `共享资源 ${acquisition.holder.resourceKey} 正由任务 ${acquisition.holder.taskId} `
        + `v${acquisition.holder.version} 持有，租约至 ${acquisition.holder.leaseUntil}。`,
      );
    }
    try {
      return await fn();
    } finally {
      await this.releaseResource(resourceKey, owner).catch(() => undefined);
    }
  }
}
