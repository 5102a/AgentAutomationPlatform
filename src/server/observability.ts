import type { Pool } from 'pg';
import type { DatabasePoolView, Observability, ObservabilityFailure, TaskStatus } from '@aap/sdk';
import { PgRoadmap } from '../rsi/roadmap.ts';

const taskStatuses: readonly TaskStatus[] = ['queued', 'running', 'review', 'delivered', 'rejected', 'failed'];

/**
 * 数据库实例上限的缓存。
 *
 * `max_connections` 是实例启动参数，只会在重启后改变；而看板轮询是亚秒级的，每次
 * 轮询都发一条 `SHOW` 纯属浪费连接。按池实例缓存 60 秒：命中即零数据库往返，
 * 过期后再读一次，读不到时把「null」也缓存一小段时间，避免上游故障时每次轮询都
 * 去撞一次超时。缓存只是省开销，`/observability` 的正确性从不依赖它。
 */
const PG_MAX_TTL_MS = 60_000;
const PG_MAX_FAILURE_TTL_MS = 10_000;
const pgMaxCache = new WeakMap<Pool, { value: number | null; at: number }>();

/** 截止时间的哨兵值：与 `null` 区分开（`null` 是「读不到」的合法结论）。 */
const TIMED_OUT: unique symbol = Symbol('timed-out');

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<typeof TIMED_OUT>(resolveDeadline => {
    timer = setTimeout(() => resolveDeadline(TIMED_OUT), ms);
    timer.unref?.();
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * 读取数据库实例的 `max_connections`。
 *
 * 取值走一条**独立**的连接、只执行一条只读 `SHOW`，并带上短超时：池上限已经打满时，
 * 这条查询会排在 `waitingCount` 里；不设超时就会让 `/observability` 一起卡住，而那正是
 * 最需要看板还能响应的时候。任何失败都返回 `null`——如实表示「读不到」，不猜测上限。
 */
export async function readPgMaxConnections(
  pool: Pool,
  options: { readonly timeoutMs?: number; readonly now?: () => number } = {},
): Promise<number | null> {
  const now = (options.now ?? Date.now)();
  const cached = pgMaxCache.get(pool);
  if (cached) {
    const ttl = cached.value === null ? PG_MAX_FAILURE_TTL_MS : PG_MAX_TTL_MS;
    if (now - cached.at < ttl) return cached.value;
  }
  const value = await queryPgMaxConnections(pool, options.timeoutMs ?? 2000).catch(() => null);
  pgMaxCache.set(pool, { value, at: now });
  return value;
}

async function queryPgMaxConnections(pool: Pool, timeoutMs: number): Promise<number | null> {
  // `pg` 的池对「排队等连接」没有超时：上限打满时 `connect()` 会一直等着。版本回执是
  // 旁路信息，这里用截止时间把它掐断。
  //
  // 两个必须显式接住的迟到结局，否则会变成未处理的 rejection 把进程带崩（实测过：
  // 一条 ECONNREFUSED 就够）：① 截止时间到了而我们已返回，连接随后才失败；
  // ② 连接随后才成功——那条必须归还，绝不能泄漏。查询同理。
  const deadline = Date.now() + timeoutMs;
  const connecting = pool.connect();
  connecting.catch(() => undefined);
  const arrived = await withDeadline(connecting, timeoutMs)
    .catch((): typeof TIMED_OUT => TIMED_OUT);
  if (arrived === TIMED_OUT) {
    void connecting.then(client => client.release()).catch(() => undefined);
    return null;
  }
  let released = false;
  try {
    const query = arrived.query<{ max_connections: string }>('SHOW max_connections');
    query.catch(() => undefined);
    const result = await withDeadline(query, Math.max(1, deadline - Date.now()))
      .catch((): typeof TIMED_OUT => TIMED_OUT);
    if (result === TIMED_OUT) {
      // 超时连接的状态不可信：带错误 release，让池丢弃它而不是把半路连接还回去。
      released = true;
      arrived.release(new Error('SHOW max_connections 超时'));
      return null;
    }
    const value = Number(result.rows[0]?.max_connections);
    released = true;
    arrived.release();
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  } catch {
    // 连接已被归还时绝不二次 release（那会把同一条连接还回池两次）。
    if (!released) arrived.release(new Error('SHOW max_connections 失败'));
    return null;
  }
}

/** 进程内连接池的实时快照；未注入池时返回 undefined（该字段整体省略）。 */
export async function readDatabasePool(pool: Pool | null): Promise<DatabasePoolView | undefined> {
  if (!pool) return undefined;
  return {
    totalCount: pool.totalCount,
    idleCount: pool.idleCount,
    waitingCount: pool.waitingCount,
    poolMax: pool.options?.max ?? 0,
    pgMaxConnections: await readPgMaxConnections(pool),
  };
}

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
 *
 * `options.pool`（可选）：注入后追加进程内连接池的实时快照（`databasePool`）。
 * 它是**旁路**信息，读取实例上限失败只让 `pgMaxConnections` 为 null，绝不影响
 * 任务 / 路线图 / 失败摘要这三块既有投影，也绝不阻断整个快照。
 */
export async function readObservability(
  pool: Pool,
  options: { readonly pool?: Pool | null } = {},
): Promise<Observability> {
  const snapshot = await new PgRoadmap(pool).snapshot();
  const databasePool = await readDatabasePool(options.pool ?? null);
  const db = await pool.connect();
  let open = false;
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    open = true;
    const { rows: counts } = await db.query<{ status: string; count: number }>(
      'SELECT status, count(*)::int AS count FROM tasks WHERE archived_at IS NULL GROUP BY status');
    const { rows: [archivedRow] } = await db.query<{ archived: number }>(
      'SELECT count(*)::int AS archived FROM tasks WHERE archived_at IS NOT NULL');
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

    // 状态清零只在 `byStatus` 里发生一次；这里复用同一份结果，避免同一批计数
    // 被归一化两遍（total 与 byStatus 若走两次独立计算，将来任一处加过滤就可能
    // 出现「总数与分项之和不相等」的静默漂移）。
    const statusCounts = byStatus(counts);
    const total = Object.values(statusCounts).reduce((sum, value) => sum + value, 0);
    const archived = archivedRow?.archived ?? 0;
    return {
      generatedAt: new Date().toISOString(),
      tasks: { total, archived, byStatus: statusCounts },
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
      ...(databasePool === undefined ? {} : { databasePool }),
    };
  } catch (error) {
    if (open) await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}
