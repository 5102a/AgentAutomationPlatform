import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { ApiError, createClient } from '@aap/sdk';
import { PgSharedContext } from '../src/postgres/context.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks } from '../src/postgres/tasks.ts';
import { PgTraceTree } from '../src/postgres/trace-tree.ts';
import { PgWorkerRegistry } from '../src/postgres/workers.ts';
import { createApi } from '../src/server/http.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

const PORT = 8791;
const AUTHORITY = `127.0.0.1:${PORT}`;

interface Fixture {
  readonly schema: string;
  readonly admin: pg.Pool;
  readonly pool: pg.Pool;
  readonly tasks: PgTasks;
  readonly workers: PgWorkerRegistry;
  readonly traceTree: PgTraceTree;
  readonly tempRoot: string;
  readonly artifactDir: string;
  app: Awaited<ReturnType<typeof createApi>> | null;
  start(options?: { withRepositories?: boolean }): Promise<ReturnType<typeof createClient>>;
  teardown(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  if (!url) throw new Error('AAP_TEST_DATABASE_URL 未设置。');
  const schema = `aap_m4_api_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const tempRoot = await mkdtemp(join(tmpdir(), 'aap-m4-api-'));
  const artifactDir = join(tempRoot, 'artifacts');
  const uiDir = join(tempRoot, 'ui');
  await Promise.all([mkdir(artifactDir, { recursive: true }), mkdir(uiDir, { recursive: true })]);
  await migrate(pool);
  const tasks = new PgTasks(pool);
  const f: Fixture = {
    schema, admin, pool, tasks,
    workers: new PgWorkerRegistry(pool),
    traceTree: new PgTraceTree(pool),
    tempRoot, artifactDir,
    app: null,
    async start(options = {}) {
      if (f.app) {
        await f.app.close();
        f.app = null;
      }
      const app = await createApi(tasks, null, {
        port: PORT, artifactDir, uiDir,
        ...(options.withRepositories === false
          ? {}
          : {
            contexts: new PgSharedContext(pool),
            traceTree: f.traceTree,
            workers: f.workers,
          }),
      });
      f.app = app;
      const client = createClient({
        baseUrl: `http://${AUTHORITY}`,
        fetch: injectFetch(app, AUTHORITY),
      });
      return client;
    },
    async teardown() {
      if (f.app) await f.app.close().catch(() => undefined);
      await pool.end().catch(() => undefined);
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    },
  };
  return f;
}

// 与 m3-api-sdk 同一策略：SDK 请求经 `app.inject` 走完整 HTTP 栈，不起真实端口。
function injectFetch(app: Awaited<ReturnType<typeof createApi>>, authority: string): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const headers: Record<string, string> = { host: authority };
    if (init?.headers) {
      for (const [key, value] of new Headers(init.headers).entries()) headers[key] = value;
    }
    const response = await app.inject({
      method: (init?.method ?? 'GET') as 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH',
      url: parsed.pathname + parsed.search,
      headers,
      ...(init?.body !== undefined ? { payload: String(init.body) } : {}),
    });
    const replyHeaders = new Headers();
    for (const [key, value] of Object.entries(response.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const item of value) replyHeaders.append(key, item);
      else replyHeaders.set(key, String(value));
    }
    return new Response(response.body, { status: response.statusCode, headers: replyHeaders });
  }) as typeof fetch;
}

// ---------------------------------------------------------------------------
// 1. Worker 池 HTTP 契约：列表 / 排水 / 僵尸回收 + 参数边界。
// ---------------------------------------------------------------------------

test('v13e Worker 池 API：列表汇总、优雅排水、僵尸回收与 404/400 边界', { skip }, async () => {
  const f = await fixture();
  try {
    const client = await f.start();

    // 空池：汇总全为 0，`staleAfterMs` 回显本次判定阈值。
    const empty = await client.listWorkers();
    assert.deepEqual(empty.workers, []);
    assert.deepEqual(empty.summary, { total: 0, active: 0, draining: 0, stopped: 0, alive: 0 });
    assert.equal(empty.staleAfterMs, 30_000);

    // 真实注册三条记录：本用例只验证 API 投影，领单能力由后面的端到端用例覆盖。
    await f.workers.registerOrHeartbeat({
      workerId: 'w-live', host: 'box-a', pid: 101, capabilities: ['cap.x'], maxConcurrency: 2,
    });
    await f.workers.registerOrHeartbeat({
      workerId: 'w-draining', host: 'box-a', pid: 102, capabilities: ['cap.x'], maxConcurrency: 1,
    });
    await f.workers.requestDrain('w-draining');
    await f.workers.registerOrHeartbeat({
      workerId: 'w-stale', host: 'box-b', pid: 103, capabilities: ['cap.y'], maxConcurrency: 1,
    });
    // 真实信号：把心跳推到阈值之外，而不是伪造读侧结果。
    await f.pool.query(
      "UPDATE worker_heartbeats SET last_heartbeat_at = clock_timestamp() - interval '10 minutes' WHERE worker_id = 'w-stale'");

    const listed = await client.listWorkers();
    assert.equal(listed.workers.length, 3);
    // `active` 只看状态：`w-stale` 的状态仍是 active，只是心跳超时而 `alive: false`。
    // 两个维度必须分开计数，否则运维分不清「进程还在领单」与「进程失联」。
    assert.deepEqual(listed.summary, { total: 3, active: 2, draining: 1, stopped: 0, alive: 2 });
    const byId = new Map(listed.workers.map(worker => [worker.workerId, worker]));
    assert.equal(byId.get('w-live')?.alive, true);
    assert.equal(byId.get('w-stale')?.alive, false, '心跳超阈值必须判为失联');
    assert.equal(byId.get('w-draining')?.status, 'draining');
    assert.deepEqual(byId.get('w-live')?.capabilities, ['cap.x']);
    assert.match(byId.get('w-live')!.lastHeartbeatAt, /^\d{4}-\d{2}-\d{2}T/);

    // 更宽的阈值让同一条记录重新判为存活：阈值必须真的参与判定，不是常量。
    const wide = await client.listWorkers(3_600_000);
    assert.equal(wide.staleAfterMs, 3_600_000);
    assert.equal(wide.workers.find(worker => worker.workerId === 'w-stale')?.alive, true);
    assert.equal(wide.summary.alive, 3);

    // 排水：存在则返回更新后的快照，且状态粘性。
    const drained = await client.drainWorker('w-live');
    assert.equal(drained.workerId, 'w-live');
    assert.equal(drained.status, 'draining');
    assert.equal(drained.alive, true, '排水中的 Worker 仍然是活的');
    const afterDrainList = await client.listWorkers();
    assert.equal(afterDrainList.summary.draining, 2);
    assert.equal(afterDrainList.summary.active, 1, '排水只改变状态，不改变存活判定');

    // 不存在 → 404（不是 400，也不是 500）。
    await assert.rejects(
      client.drainWorker(`nope-${randomUUID()}`),
      (error: unknown) => error instanceof ApiError && error.status === 404,
    );
    // 含 NUL / 控制字符的 ID 在 HTTP 边界就落 400，绝不漏到 PostgreSQL 变成 500。
    for (const target of ['/api/v1/workers/a%00b/drain', '/api/v1/workers/a%0Ab/drain', '/api/v1/workers/%20/drain']) {
      const reply = await f.app!.inject({
        method: 'POST', url: target,
        headers: { host: AUTHORITY, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        payload: '{}',
      });
      assert.equal(reply.statusCode, 400, target);
    }

    // 僵尸回收：`w-stale` 被置为 stopped，其余不受影响。
    const reaped = await client.reapDeadWorkers();
    assert.deepEqual(reaped.reapedWorkers, ['w-stale']);
    assert.equal(reaped.releasedStepCount, 0, '该 Worker 名下没有步骤，交还数必须如实为 0');
    const afterReap = await client.listWorkers();
    assert.equal(afterReap.summary.stopped, 1);
    assert.equal(afterReap.workers.find(worker => worker.workerId === 'w-stale')?.alive, false);
    // 幂等：再回收一次没有任何命中。
    assert.deepEqual(await client.reapDeadWorkers(), { reapedWorkers: [], releasedStepCount: 0 });

    // 阈值越界在 HTTP 边界被拒（5000..3600000），两侧都试。
    for (const body of [{ staleAfterMs: 4999 }, { staleAfterMs: 3_600_001 }, { staleAfterMs: 0 },
      { staleAfterMs: 'x' }, { extra: 1 }]) {
      const reply = await f.app!.inject({
        method: 'POST', url: '/api/v1/workers/reap',
        headers: { host: AUTHORITY, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        payload: JSON.stringify(body),
      });
      assert.equal(reply.statusCode, 400, JSON.stringify(body));
    }
    for (const query of ['?staleAfterMs=4999', '?staleAfterMs=3600001', '?staleAfterMs=abc', '?nope=1']) {
      const reply = await f.app!.inject({
        method: 'GET', url: `/api/v1/workers${query}`, headers: { host: AUTHORITY },
      });
      assert.equal(reply.statusCode, 400, query);
    }

    // 未装配注册表时整组 503，绝不返回空列表冒充「本机没有 Worker」。
    const bare = await f.start({ withRepositories: false });
    for (const call of [
      () => bare.listWorkers(),
      () => bare.drainWorker('w-live'),
      () => bare.reapDeadWorkers(),
    ]) {
      await assert.rejects(call, (error: unknown) => error instanceof ApiError && error.status === 503);
    }
  } finally {
    await f.teardown();
  }
});
