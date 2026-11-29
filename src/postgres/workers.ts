import { DELIVERY_READY, QUORUM_READY } from './tasks.ts';
import type { Pool, PoolClient } from 'pg';
import type { Claim, JsonObject } from '@aap/core';

/**
 * 多 Worker 进程的注册、健康、能力亲和、公平领单、优雅排水与失联租约接管
 * （M4 / v13a）。
 *
 * 设计边界（与 [任务仓储](./tasks.ts) 的分工，硬约束）：
 * - 步骤租约的**权威**仍是 `steps.lease_until` 与 `steps.status`，只由
 *   [任务仓储](./tasks.ts) 的 claim / renew / finish 写。本模块新增的
 *   `worker_step_leases` 只是「某 Worker 声明持有某步骤」的从属记录，用来把失联
 *   Worker 的租约**精确**接管，绝不引入第二套状态机，也不改写 `attempts`。
 * - 接管沿用仓储自己的回收契约：把 `lease_until` 提前到过去，让仓储既有的
 *   「running 且租约过期即可重领」分支自然接手，因此旧 Worker 迟到的
 *   `finish` / `renew` 会被既有的租约围栏判为迟到回执，不会覆盖新持有者的结果。
 * - 咨询锁只用于回收侧（`pg_advisory_xact_lock(92614013, 1)`）。领单侧靠
 *   `FOR UPDATE SKIP LOCKED` 消除惊群，不取全局锁，否则多 Worker 会被串行化。
 */

/** 本模块独占的咨询锁键空间；92614001–92614012 已被迁移、RSI、派单、图编辑与审批占用。 */
export const WORKER_POOL_LOCK = 92614013;
/** 失联 Worker 租约回收使用的子键。 */
export const WORKER_POOL_LOCK_KEY = 1;

export const WORKER_STATUSES = ['active', 'draining', 'stopped'] as const;
export type WorkerStatus = (typeof WORKER_STATUSES)[number];

/** 与迁移 014 的 CHECK 约束一致：单 Worker 并发上限。 */
export const WORKER_MAX_CONCURRENCY = 64;
/** 单次能力集合上限，防止把整张表塞进心跳行。 */
export const WORKER_MAX_CAPABILITIES = 256;
/** 未显式给出存活阈值时的判定窗口。 */
export const DEFAULT_STALE_AFTER_MS = 30_000;

export class WorkerRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerRegistryError';
  }
}

/** 注册表中的一条 Worker 记录（不含存活判定）。 */
export interface WorkerRecord {
  readonly workerId: string;
  readonly host: string;
  readonly pid: number;
  readonly capabilities: string[];
  readonly maxConcurrency: number;
  readonly inflight: number;
  readonly status: WorkerStatus;
  readonly releaseSha: string | null;
  readonly startedAt: string;
  readonly lastHeartbeatAt: string;
  readonly drainedAt: string | null;
  readonly metadata: JsonObject;
}

/** `listWorkers` 的视图：在记录之上补出按给定时间点计算的 `alive`。 */
export interface WorkerSnapshot extends WorkerRecord {
  readonly alive: boolean;
}

export interface RegisterWorkerInput {
  readonly workerId: string;
  readonly host: string;
  readonly pid: number;
  readonly capabilities?: readonly string[];
  readonly maxConcurrency?: number;
  /** 显式上报在途数（重启后重同步用）；省略时保留库内现值。 */
  readonly inflight?: number;
  readonly releaseSha?: string | null;
  readonly metadata?: JsonObject;
  /**
   * 显式自愈复活标志（Round 4 P1-2b）：
   * 仅当同一存活 Worker 进程因瞬态网络/DB 抖动被超时回收为 `stopped` 时，传 `revive: true`
   * 将 `stopped` 记录原子恢复为 `active`（绝不撤销外部运维显式下发的 `draining`）。
   * 省略或 `false` 时保持既有粘性语义：普通心跳不会把 `stopped`/`draining` 改回 `active`。
   */
  readonly revive?: boolean;
}

export interface ListWorkersOptions {
  /** 心跳超过这个毫秒数即判为失联。 */
  readonly staleAfterMs?: number;
  /** 参与存活判定的参考时间点；省略为数据库当前时间，测试可显式给定。 */
  readonly now?: Date | string;
}

export interface ReapDeadWorkerLeasesOptions {
  readonly staleAfterMs: number;
  readonly now?: Date | string;
}

export interface ReapDeadWorkerLeasesResult {
  readonly reapedWorkers: string[];
  readonly releasedStepCount: number;
}

export interface ClaimFairStepOptions {
  readonly workerId: string;
  /** 租约时长，与 `WorkQueue.claim` 同口径；默认 9000ms。 */
  readonly leaseMs?: number;
}

export interface ReleaseStepResult {
  readonly workerId: string;
  /** 这次调用是否真的摘掉了一条所有权映射（重复调用为 false）。 */
  readonly released: boolean;
  readonly inflight: number;
}

export interface StoppedWorkerResult {
  readonly workerId: string;
  readonly status: WorkerStatus;
  /** 停机时交还的、原本仍被它持有的步骤数。 */
  readonly releasedStepCount: number;
  readonly inflight: number;
}

interface WorkerRow {
  worker_id: string;
  host: string;
  pid: number;
  capabilities: string[];
  max_concurrency: number;
  inflight: number;
  status: WorkerStatus;
  release_sha: string | null;
  started_at: Date | string;
  last_heartbeat_at: Date | string;
  drained_at: Date | string | null;
  metadata: JsonObject;
}

/**
 * 与 [任务仓储](./tasks.ts) 的 `runnable` 逐字一致。
 *
 * 领单条件必须与仓储完全相同，否则会出现「本模块认为可领、仓储认为已完成」的
 * 双真相。两端是同一份契约的两处实现，**任何一侧修改都必须同步另一侧**；
 * tests/worker-pool.test.ts 用真实步骤图交叉验证两者口径一致。
 */
const RUNNABLE = `
  (s.status='queued' OR (s.status='running' AND s.lease_until <= clock_timestamp()))
  AND ${DELIVERY_READY}
  AND NOT EXISTS (
    SELECT 1 FROM dependencies d JOIN steps u ON u.id=d.upstream_id
    WHERE d.step_id=s.id AND u.status <> 'done'
  )
  AND ${QUORUM_READY}
  AND NOT EXISTS (
    -- 延期闸门：被延期的步骤在它等着的子任务落定前不得被重新领取，否则会空转。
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

/** 与 [任务仓储](./tasks.ts) 的 `taskReady` 逐字一致（跨任务版本绑定放行条件）。 */
const TASK_READY = `NOT EXISTS (
  SELECT 1 FROM task_dependencies d JOIN tasks u ON u.id=d.upstream_id
  WHERE d.task_id=t.id AND d.version=t.version
    AND (u.status <> 'delivered' OR u.version <> d.upstream_version)
)`;

/** 一条步骤的所有权映射仍然代表它「活着被持有」：运行中、未被重领、租约未过期。 */
const LIVE_LEASE = `s.status='running' AND s.attempt=w.attempt AND s.lease_until > clock_timestamp()`;

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function nonEmptyText(value: unknown, label: string, max = 200): string {
  if (typeof value !== 'string') throw new WorkerRegistryError(`${label}必须是长度 1 到 ${max} 的字符串。`);
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > max) {
    throw new WorkerRegistryError(`${label}必须是长度 1 到 ${max} 的字符串。`);
  }
  return trimmed;
}

function boundedInteger(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new WorkerRegistryError(`${label}必须是 ${min} 到 ${max} 的整数。`);
  }
  return value;
}

function milliseconds(value: unknown, label: string): number {
  return boundedInteger(value, label, 1, 86_400_000);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertJson(value: unknown, seen: Set<object>, path: string): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new WorkerRegistryError(`Worker 元数据 ${path} 不能包含非有限数字。`);
    return;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new WorkerRegistryError('Worker 元数据不能包含循环引用。');
    seen.add(value);
    value.forEach((item, index) => assertJson(item, seen, `${path}[${index}]`));
    seen.delete(value);
    return;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) throw new WorkerRegistryError('Worker 元数据不能包含循环引用。');
    seen.add(value);
    for (const [entryKey, entryValue] of Object.entries(value)) {
      if (entryValue === undefined) throw new WorkerRegistryError(`Worker 元数据 ${path}.${entryKey} 不能为 undefined。`);
      assertJson(entryValue, seen, `${path}.${entryKey}`);
    }
    seen.delete(value);
    return;
  }
  throw new WorkerRegistryError(`Worker 元数据 ${path} 必须是合法 JSON 值。`);
}

/**
 * 能力集合：非空字符串、不带首尾空白、不重复。
 *
 * 不做静默去重或裁剪——能力名是匹配用的精确标识，悄悄改写只会制造
 * 「注册了却永远领不到」或「领到不该领的」这类难查问题。
 */
function capabilityList(value: unknown): string[] {
  if (!Array.isArray(value)) throw new WorkerRegistryError('Worker 能力必须是字符串数组。');
  if (value.length > WORKER_MAX_CAPABILITIES) {
    throw new WorkerRegistryError(`Worker 能力最多 ${WORKER_MAX_CAPABILITIES} 项。`);
  }
  const seen = new Set<string>();
  return value.map(entry => {
    if (typeof entry !== 'string') throw new WorkerRegistryError('Worker 能力必须是字符串数组。');
    if (entry.length < 1 || entry.length > 200 || entry !== entry.trim()) {
      throw new WorkerRegistryError('Worker 能力必须是长度 1 到 200、不带首尾空白的字符串。');
    }
    if (seen.has(entry)) throw new WorkerRegistryError(`Worker 能力 ${entry} 重复。`);
    seen.add(entry);
    return entry;
  });
}

function metadataObject(value: unknown): JsonObject {
  if (value === undefined) return {};
  if (!isPlainObject(value)) throw new WorkerRegistryError('Worker 元数据必须是纯 JSON 对象。');
  // 根对象本身不入 seen：assertJson 在字典分支里自行加入，先加会让它误判为环。
  assertJson(value, new Set<object>(), 'metadata');
  return value as JsonObject;
}

function recordOf(row: WorkerRow): WorkerRecord {
  return {
    workerId: row.worker_id,
    host: row.host,
    pid: row.pid,
    capabilities: row.capabilities,
    maxConcurrency: row.max_concurrency,
    inflight: row.inflight,
    status: row.status,
    releaseSha: row.release_sha,
    startedAt: iso(row.started_at),
    lastHeartbeatAt: iso(row.last_heartbeat_at),
    drainedAt: row.drained_at === null ? null : iso(row.drained_at),
    metadata: row.metadata,
  };
}

/**
 * 多 Worker 注册表与公平领单仓储。
 *
 * 一个进程一个 `workerId`；同一 id 反复调用 `registerOrHeartbeat` 只刷新心跳。
 * `draining` / `stopped` 是**粘性**状态：普通心跳不会把它们改回 `active`，
 * 只有显式 `resumeWorker`（或换一个新的 `workerId`）才能重新接单。这样
 * 「优雅排水」不会被下一次心跳悄悄撤销，被回收的僵尸 Worker 也无法靠心跳复活。
 */
export class PgWorkerRegistry {
  readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  private async transaction<T>(run: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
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

  /**
   * 注册或刷新心跳（UPSERT）。
   *
   * 已存在时只刷新主机、能力、并发上限，并保留 `started_at`、`status` 与在途计数
   * （除非显式传入 `inflight`）。`status` 刻意不出现在更新列里，排水与停机因此是
   * 粘性的。
   *
   * 可选字段一律「省略即保留」：`release_sha` 与 `metadata` 只有在本次调用**显式
   * 提供**时才更新（与迁移 014 的 UPSERT 语义同型）。否则一次随手的心跳或一次
   * 只带能力集合的重注册就会把发布 SHA / 运维元数据悄悄抹成空，事后无法分辨
   * 「确实没配」与「被心跳清掉了」。
   */
  async registerOrHeartbeat(input: RegisterWorkerInput): Promise<WorkerRecord> {
    if (!input || typeof input !== 'object') throw new WorkerRegistryError('Worker 注册参数不能为空。');
    const workerId = nonEmptyText(input.workerId, 'Worker ID');
    const host = nonEmptyText(input.host, 'Worker 主机名');
    const pid = boundedInteger(input.pid, 'Worker 进程号', 1, 2_147_483_647);
    const capabilities = capabilityList(input.capabilities ?? []);
    const maxConcurrency = boundedInteger(
      input.maxConcurrency ?? 1, 'Worker 并发上限', 1, WORKER_MAX_CONCURRENCY);
    const inflight = input.inflight === undefined
      ? null
      : boundedInteger(input.inflight, 'Worker 在途数', 0, 2_147_483_647);
    const releaseSha = input.releaseSha === undefined || input.releaseSha === null
      ? null
      : nonEmptyText(input.releaseSha, 'Worker 版本 SHA');
    // 省略（undefined / null）时传 null，让 SQL 走 COALESCE 保留库内现值；
    // 显式给出的对象（含空对象）才是一次真实的元数据写入。
    const metadata = input.metadata === undefined || input.metadata === null
      ? null
      : metadataObject(input.metadata);
    const revive = input.revive === true;

    const { rows: [row] } = await this.pool.query<WorkerRow>(`
      INSERT INTO worker_heartbeats(
        worker_id, host, pid, capabilities, max_concurrency, inflight, status,
        release_sha, metadata, started_at, last_heartbeat_at, drained_at
      ) VALUES ($1,$2,$3,$4::jsonb,$5,COALESCE($6::int,0),'active',$7,
        COALESCE($8::jsonb,'{}'::jsonb), clock_timestamp(), clock_timestamp(), NULL)
      ON CONFLICT (worker_id) DO UPDATE SET
        host = EXCLUDED.host,
        pid = EXCLUDED.pid,
        capabilities = EXCLUDED.capabilities,
        max_concurrency = EXCLUDED.max_concurrency,
        -- release_sha 是可选的启动期元数据：心跳省略它时不得把已记录的 SHA 抹掉。
        release_sha = COALESCE(EXCLUDED.release_sha, worker_heartbeats.release_sha),
        -- metadata 同一口径：省略时保留库内现值，绝不静默清空；若已有显式排水意图（_drainRequested），心跳不得将其覆盖抹除。
        metadata = CASE
          WHEN COALESCE((worker_heartbeats.metadata->>'_drainRequested')::boolean, false)
            THEN COALESCE($8::jsonb, worker_heartbeats.metadata) || '{"_drainRequested":true}'::jsonb
          ELSE COALESCE($8::jsonb, worker_heartbeats.metadata)
        END,
        inflight = COALESCE($6::int, worker_heartbeats.inflight),
        -- 粘性保护：普通心跳不改 status；仅当显式 revive=true 且库内为未显式排水的 stopped（非 _drainRequested）时自愈恢复 active，绝不撤销 draining→stopped 意图。
        status = CASE
          WHEN $9::boolean AND worker_heartbeats.status = 'stopped'
            AND COALESCE((worker_heartbeats.metadata->>'_drainRequested')::boolean, false) = false
          THEN 'active'
          ELSE worker_heartbeats.status
        END,
        drained_at = CASE
          WHEN $9::boolean AND worker_heartbeats.status = 'stopped'
            AND COALESCE((worker_heartbeats.metadata->>'_drainRequested')::boolean, false) = false
          THEN NULL
          ELSE worker_heartbeats.drained_at
        END,
        last_heartbeat_at = clock_timestamp()
      RETURNING *
    `, [workerId, host, pid, JSON.stringify(capabilities), maxConcurrency, inflight,
      releaseSha, metadata === null ? null : JSON.stringify(metadata), revive]);
    if (!row) throw new WorkerRegistryError('Worker 注册失败。');
    return recordOf(row);
  }

  /**
   * 只刷新 `last_heartbeat_at` 的轻量保活，返回「这条记录是否仍然接受保活」。
   *
   * 与 `registerOrHeartbeat` 的区别是本方法**没有任何可覆写面**：不碰 `status`、
   * `metadata`、`capabilities`、`inflight`、`release_sha`，因此长时间运行的步骤
   * 可以高频保活，而不必担心把排水状态、能力集合或运维元数据写坏。
   *
   * `WHERE status <> 'stopped'` 让停机保持终态：已停机 / 已被回收的 Worker 心跳
   * 无法复活，调用方拿到 `false` 后应当停止保活并如实记录。
   */
  async heartbeat(workerId: string): Promise<boolean> {
    const id = nonEmptyText(workerId, 'Worker ID');
    const { rowCount } = await this.pool.query(`
      UPDATE worker_heartbeats SET last_heartbeat_at=clock_timestamp()
      WHERE worker_id=$1 AND status <> 'stopped'
      RETURNING worker_id
    `, [id]);
    return (rowCount ?? 0) > 0;
  }

  /** 显式结束排水或停机，让该 id 重新接单；同时刷新心跳、清除排水标记并可选重置在途数。 */
  async resumeWorker(workerId: string, at?: Date | string): Promise<WorkerRecord> {
    const id = nonEmptyText(workerId, 'Worker ID');
    const { rows: [row] } = await this.pool.query<WorkerRow>(`
      UPDATE worker_heartbeats SET status='active', drained_at=NULL, inflight=0,
        metadata = COALESCE(metadata, '{}'::jsonb) - '_drainRequested',
        last_heartbeat_at=COALESCE($2::timestamptz, clock_timestamp())
      WHERE worker_id=$1
      RETURNING *
    `, [id, at === undefined ? null : iso(at)]);
    if (!row) throw new WorkerRegistryError(`Worker ${id} 未注册。`);
    return recordOf(row);
  }

  /**
   * 请求排水：不再领新单，已在途的步骤照常完成。
   *
   * 幂等；已 `stopped` 的记录不会被降级回 `draining`（停机更终态）。
   * 请求排水时若本来就没有在途步骤，直接记下排空时刻；同时在 metadata 中持久化 `_drainRequested` 标记，
   * 确保即使后续被超时回收为 `stopped`，存活进程也不得经 `revive: true` 绕过排水意图恢复接单。
   */
  async requestDrain(workerId: string, at?: Date | string): Promise<WorkerRecord> {
    const id = nonEmptyText(workerId, 'Worker ID');
    const { rows: [row] } = await this.pool.query<WorkerRow>(`
      UPDATE worker_heartbeats
      SET status='draining',
        metadata = COALESCE(metadata, '{}'::jsonb) || '{"_drainRequested":true}'::jsonb,
        drained_at = CASE WHEN inflight = 0
          THEN COALESCE(drained_at, COALESCE($2::timestamptz, clock_timestamp()))
          ELSE NULL END
      WHERE worker_id=$1 AND status <> 'stopped'
      RETURNING *
    `, [id, at === undefined ? null : iso(at)]);
    if (row) return recordOf(row);
    const { rows: [existing] } = await this.pool.query<WorkerRow>(
      'SELECT * FROM worker_heartbeats WHERE worker_id=$1', [id]);
    if (!existing) throw new WorkerRegistryError(`Worker ${id} 未注册。`);
    return recordOf(existing);
  }

  /**
   * 标记停机：终态，并立即交还它仍然持有的步骤。
   *
   * 「交还」沿用仓储的租约回收契约——把租约提前到过去而不是改步骤状态，
   * 步骤仍可被任意 Worker 重新领取、`attempts` 照常递增。停机时若仍有步骤在跑，
   * 它们的旧持有者随后的 `finish` 会被租约围栏判为迟到回执。
   */
  async markStopped(workerId: string, at?: Date | string): Promise<StoppedWorkerResult> {
    const id = nonEmptyText(workerId, 'Worker ID');
    const moment = at === undefined ? null : iso(at);
    return this.transaction(async db => {
      const { rows: [row] } = await db.query<WorkerRow>(`
        UPDATE worker_heartbeats
        SET status='stopped', inflight=0,
          drained_at=COALESCE(drained_at, COALESCE($2::timestamptz, clock_timestamp()))
        WHERE worker_id=$1
        RETURNING *
      `, [id, moment]);
      if (!row) throw new WorkerRegistryError(`Worker ${id} 未注册。`);
      const releasedStepCount = await this.releaseLeases(db, [id], moment);
      return { workerId: id, status: row.status, releasedStepCount, inflight: 0 };
    });
  }

  /**
   * 全部 Worker 快照，附按 `staleAfterMs` 与参考时间点计算的 `alive`。
   *
   * `alive = status !== 'stopped' && 距 last_heartbeat_at 不超过 staleAfterMs`。
   * 排水中的 Worker 仍然是活的——它只是在把手里的活做完。
   */
  async listWorkers(options: ListWorkersOptions = {}): Promise<WorkerSnapshot[]> {
    const staleAfterMs = options.staleAfterMs === undefined
      ? DEFAULT_STALE_AFTER_MS
      : milliseconds(options.staleAfterMs, '失联阈值');
    const at = options.now === undefined ? null : iso(options.now);
    const { rows } = await this.pool.query<WorkerRow & { alive: boolean }>(`
      SELECT *,
        status <> 'stopped' AND last_heartbeat_at >=
          COALESCE($2::timestamptz, clock_timestamp()) - $1::bigint * interval '1 millisecond' AS alive
      FROM worker_heartbeats
      ORDER BY status, last_heartbeat_at DESC, worker_id
    `, [staleAfterMs, at]);
    return rows.map(row => ({ ...recordOf(row), alive: row.alive }));
  }

  /**
   * 回收失联 Worker 的僵尸租约。
   *
   * 全流程在一条事务里持 `pg_advisory_xact_lock(92614013, 1)`：并发回收不会
   * 重复计数，也不会与另一轮回收交叉改状态。心跳超时的非 `stopped` Worker 先被
   * 标为 `stopped`（在途清零），它仍持有的步骤随即被提前到可重领。
   */
  async reapDeadWorkerLeases(options: ReapDeadWorkerLeasesOptions): Promise<ReapDeadWorkerLeasesResult> {
    if (!options || typeof options !== 'object') throw new WorkerRegistryError('回收参数不能为空。');
    const staleAfterMs = milliseconds(options.staleAfterMs, '失联阈值');
    const at = options.now === undefined ? null : iso(options.now);
    return this.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock($1,$2)', [WORKER_POOL_LOCK, WORKER_POOL_LOCK_KEY]);
      const { rows: dead } = await db.query<{ worker_id: string }>(`
        UPDATE worker_heartbeats
        SET status='stopped', inflight=0,
          drained_at=COALESCE(drained_at, $2::timestamptz, clock_timestamp())
        WHERE status <> 'stopped'
          AND last_heartbeat_at < COALESCE($2::timestamptz, clock_timestamp())
            - $1::bigint * interval '1 millisecond'
        RETURNING worker_id
      `, [staleAfterMs, at]);
      if (!dead.length) return { reapedWorkers: [], releasedStepCount: 0 };
      const reapedWorkers = dead.map(row => row.worker_id);
      const releasedStepCount = await this.releaseLeases(db, reapedWorkers, at);
      return { reapedWorkers, releasedStepCount };
    });
  }

  /**
   * 交还指定 Worker 名下仍然活着的步骤，并清掉它们的所有权映射。
   *
   * 围栏：只动「运行中、未被他人重新领取（attempt 未变）、租约尚未过期」的步骤，
   * 把 `lease_until` 挪到参考时间点之前 1 毫秒——这正是仓储既有的
   * 「running 且租约过期」回收分支，因此 `attempts` 不动、状态机不被绕过。
   */
  private async releaseLeases(db: PoolClient, workerIds: readonly string[], at: string | null): Promise<number> {
    if (!workerIds.length) return 0;
    const { rowCount } = await db.query(`
      UPDATE steps AS s
      SET lease_until = COALESCE($2::timestamptz, clock_timestamp()) - interval '1 millisecond'
      FROM worker_step_leases w
      WHERE w.step_id = s.id AND w.worker_id = ANY($1::text[])
        AND ${LIVE_LEASE}
      RETURNING s.id
    `, [[...workerIds], at]);
    await db.query('DELETE FROM worker_step_leases WHERE worker_id = ANY($1::text[])', [[...workerIds]]);
    return rowCount ?? 0;
  }

  /**
   * 当前 Worker 名下真正在跑的步骤数（所有权映射 + 步骤仍活着），
   * 顺手清掉已失效的映射。并发领单在同一 Worker 行锁下串行，因此这个数不会少算。
   */
  private async syncInflight(db: PoolClient, workerId: string): Promise<number> {
    await db.query(`
      DELETE FROM worker_step_leases w USING steps s
      WHERE s.id=w.step_id AND w.worker_id=$1 AND NOT (${LIVE_LEASE})
    `, [workerId]);
    const { rows: [counted] } = await db.query<{ inflight: number }>(`
      SELECT count(*)::int AS inflight FROM worker_step_leases w
      JOIN steps s ON s.id=w.step_id
      WHERE w.worker_id=$1 AND ${LIVE_LEASE}
    `, [workerId]);
    return counted?.inflight ?? 0;
  }

  /**
   * 完成（或放弃）一次领取后交还在途名额。
   *
   * 领单侧只加不减，因此执行完一步必须调这里；它既是计数器，也是所有权映射的
   * 清理点。幂等：重复调用返回 `released: false` 且计数不变。
   * 排水中的 Worker 在在途清零时记下 `drained_at`，作为「排空完成」的真实信号。
   */
  async releaseStep(workerId: string, stepId: string, at?: Date | string): Promise<ReleaseStepResult> {
    const id = nonEmptyText(workerId, 'Worker ID');
    const step = nonEmptyText(stepId, '步骤 ID', 200);
    return this.transaction(async db => {
      const { rows: [worker] } = await db.query<WorkerRow>(
        'SELECT * FROM worker_heartbeats WHERE worker_id=$1 FOR UPDATE', [id]);
      if (!worker) throw new WorkerRegistryError(`Worker ${id} 未注册。`);
      const { rowCount } = await db.query(
        'DELETE FROM worker_step_leases WHERE worker_id=$1 AND step_id=$2', [id, step]);
      const inflight = await this.syncInflight(db, id);
      await db.query(`
        UPDATE worker_heartbeats SET inflight=$2, last_heartbeat_at=clock_timestamp(),
          drained_at = CASE WHEN $3 = 'draining' AND $2 = 0
            THEN COALESCE(drained_at, clock_timestamp()) ELSE drained_at END
        WHERE worker_id=$1
      `, [id, inflight, worker.status]);
      return { workerId: id, released: (rowCount ?? 0) > 0, inflight };
    });
  }

  /**
   * 按能力亲和 + 公平轮转安全领单，成功时返回与 `WorkQueue.claim` 同形的 `Claim`。
   *
   * 门槛（任何一条不满足都返回 `null`，绝不领新单）：
   * - Worker 必须已注册且 `status='active'`（`draining` / `stopped` 一律不接）；
   * - 真正在途数必须小于 `maxConcurrency`。
   *
   * 候选步骤与 [任务仓储](./tasks.ts) 的 `claim` 完全同源：任务版本当前有效、
   * 跨任务上游已按版本交付、步骤自身的上游全部 `done`、延期闸门已放行；
   * 再叠加 `capability = ANY(该 Worker 注册的能力)`。
   *
   * 公平：先按「同任务当前在跑的步骤数」升序，再按任务出队先后（`created_at`），
   * 最后按任务内 `position`。因此一个任务堆了 5 个就绪步骤时，第二个 Worker
   * 会先去领别的任务，而不是被它饿死。
   *
   * 并发：候选先把任务行 `FOR UPDATE SKIP LOCKED` 锁住（与仓储同序：任务行 →
   * 步骤行），步骤更新带完整 `runnable` 复检，因此多 Worker 抢单不会双领。
   *
   * 返回 `null` 的语义与仓储 `claim` 相同：**只表示此刻没抢到**，不是「队列已空」。
   * `SKIP LOCKED` 会瞬态跳过被另一 Worker 锁住的任务行，多 Worker 争抢时正常
   * 出现 `null`；调用方应像 core 的 `work()` 一样短暂退避后重试，而不是据此停机。
   */
  async claimFairStep(options: ClaimFairStepOptions): Promise<Claim | null> {
    if (!options || typeof options !== 'object') throw new WorkerRegistryError('领单参数不能为空。');
    const workerId = nonEmptyText(options.workerId, 'Worker ID');
    const leaseMs = options.leaseMs === undefined
      ? 9000
      : boundedInteger(options.leaseMs, '租约时长', 1, 86_400_000);

    return this.transaction(async db => {
      // 同一 Worker 的领单在它自己的注册行上串行：在途数不会因并发少算。
      const { rows: [worker] } = await db.query<WorkerRow>(
        'SELECT * FROM worker_heartbeats WHERE worker_id=$1 FOR UPDATE', [workerId]);
      if (!worker) throw new WorkerRegistryError(`Worker ${workerId} 未注册，不能领取任务。`);

      const inflight = await this.syncInflight(db, workerId);
      if (worker.status !== 'active' || inflight >= worker.max_concurrency) {
        if (inflight !== worker.inflight) {
          await db.query('UPDATE worker_heartbeats SET inflight=$2 WHERE worker_id=$1', [workerId, inflight]);
        }
        return null;
      }

      const { rows: [candidate] } = await db.query<{
        stepId: string; taskId: string; version: number;
      }>(`
        SELECT s.id AS "stepId", s.task_id AS "taskId", s.version AS "version"
        FROM steps s
        JOIN tasks t ON t.id=s.task_id AND t.version=s.version
        JOIN plans p ON p.task_id=t.id AND p.version=t.version
        WHERE t.status IN ('queued','running')
          AND ${TASK_READY}
          AND s.capability = ANY($1::text[])
          AND ${RUNNABLE}
        ORDER BY (
          SELECT count(*) FROM steps r
          WHERE r.task_id=s.task_id AND r.version=s.version
            AND r.status='running' AND r.lease_until > clock_timestamp()
        ) ASC, t.created_at ASC, s.position ASC, s.id
        LIMIT 1
        FOR UPDATE OF t SKIP LOCKED
      `, [worker.capabilities]);
      if (!candidate) return null;

      // 复检式更新：与仓储同一围栏，抢输的一方拿到 0 行（不重试、不阻塞）。
      const { rows: [step] } = await db.query<{ id: string; key: string; capability: string; attempt: number }>(`
        UPDATE steps AS s
        SET status='running', attempt=s.attempt+1,
          lease_until=clock_timestamp() + $2::int * interval '1 millisecond'
        WHERE s.id=$1 AND ${RUNNABLE}
        RETURNING s.id, s.key, s.capability, s.attempt
      `, [candidate.stepId, leaseMs]);
      if (!step) return null;

      const { rows: [plan] } = await db.query<{ input: JsonObject; goal: JsonObject | null }>(
        'SELECT input, goal FROM plans WHERE task_id=$1 AND version=$2', [candidate.taskId, candidate.version]);
      // 步骤已置 running。此后任何异常都必须抛出以回滚，绝不能 return null——
      // 返回 null 会提交事务，留下「已置 running、有租约、却无所有权行、也未计入
      // inflight」的孤儿步骤。候选查询已 JOIN plans，正常不会到这里。
      if (!plan) throw new WorkerRegistryError('领取步骤失败：计划缺失，已回滚。');
      const { rows: dependencies } = await db.query<{ id: string; key: string; output: JsonObject }>(`
        SELECT u.id,u.key,u.output FROM dependencies d JOIN steps u ON u.id=d.upstream_id WHERE d.step_id=$1 AND COALESCE(u.output->>'workflowBranchSkipped','false') <> 'true'
      `, [step.id]);

      await db.query("UPDATE tasks SET status='running' WHERE id=$1", [candidate.taskId]);
      // 与仓储同形的领取事件：UIG 与 Trace 都按 step.claimed / step.reclaimed 读。
      // 任务行锁已在上面持有，事件游标不会与其它写入者交错。
      const { rows: [cursor] } = await db.query<{ event_seq: number }>(`
        UPDATE tasks SET event_seq=event_seq+1, updated_at=clock_timestamp()
        WHERE id=$1 RETURNING event_seq
      `, [candidate.taskId]);
      if (!cursor) throw new WorkerRegistryError('领取步骤失败：任务事件游标缺失，已回滚。');
      await db.query('INSERT INTO task_events(task_id, seq, version, kind, data) VALUES ($1,$2,$3,$4,$5)', [
        candidate.taskId, cursor.event_seq, candidate.version,
        step.attempt === 1 ? 'step.claimed' : 'step.reclaimed', {
          key: step.key, stepId: step.id, attempt: step.attempt,
          backend: workerId, upstreamIds: dependencies.map(row => row.id),
        },
      ]);

      await db.query(`
        INSERT INTO worker_step_leases(step_id, worker_id, attempt, claimed_at)
        VALUES ($1,$2,$3,clock_timestamp())
        ON CONFLICT (step_id) DO UPDATE SET
          worker_id=EXCLUDED.worker_id, attempt=EXCLUDED.attempt, claimed_at=EXCLUDED.claimed_at
      `, [step.id, workerId, step.attempt]);
      await db.query(`
        UPDATE worker_heartbeats SET inflight=$2, last_heartbeat_at=clock_timestamp()
        WHERE worker_id=$1
      `, [workerId, inflight + 1]);

      const upstreams = Object.fromEntries(
        dependencies.map(row => [row.key, { stepId: row.id, output: row.output }]));
      return {
        taskId: candidate.taskId, stepId: step.id, key: step.key, capability: step.capability,
        version: candidate.version, attempt: step.attempt, input: plan.input, upstreams,
        ...(plan.goal ? { goal: plan.goal } : {}),
      };
    });
  }
}
