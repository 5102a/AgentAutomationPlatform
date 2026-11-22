import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { createClient } from '@aap/sdk';
import {
  REQUIRED_MIGRATIONS_BY_CAPABILITY, createApi, requiredMigrationVersions,
} from '../src/server/http.ts';
import { readObservability } from '../src/server/observability.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks } from '../src/postgres/tasks.ts';
import { PgWorkerRegistry } from '../src/postgres/workers.ts';
import { PgDevTracks } from '../src/postgres/dev-tracks.ts';
import { mvWorkflow } from '../src/mv/workflow.ts';
import { jsonlWorkflow } from '../src/local/workflow.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

test('就绪门槛按已装配能力求迁移集合：worker 池与开发版本仓储必须各自带 014 / 015', () => {
  // 表是唯一权威：改表即改门槛，测试只核对「装配了什么就要求什么」。
  assert.deepEqual(REQUIRED_MIGRATIONS_BY_CAPABILITY, {
    tasks: 2, autoPolicy: 13, workers: 14, devTracks: 15,
  });
  // 基线永远计入：没有任何可选能力时，至少要求任务表迁移（002）。
  assert.deepEqual(requiredMigrationVersions({}), [2]);
  // 各能力逐项并入，并保持升序（便于错误消息逐条列出）。
  assert.deepEqual(requiredMigrationVersions({ autoPolicy: {} }), [2, 13]);
  assert.deepEqual(requiredMigrationVersions({ workers: {} }), [2, 14]);
  assert.deepEqual(requiredMigrationVersions({ devTracks: {} }), [2, 15]);
  assert.deepEqual(
    requiredMigrationVersions({ autoPolicy: {}, workers: {}, devTracks: {} }),
    [2, 13, 14, 15],
  );
});

test('SDK 公开入口保留旧调用并新增只读可观测性方法', async () => {
  const calls: string[] = [];
  const client = createClient({
    baseUrl: 'http://127.0.0.1:8786/',
    fetch: (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(JSON.stringify(calls.length === 1
        ? { phases: [], active: null, attempts: [] }
        : { generatedAt: '', tasks: { total: 0, byStatus: {} }, roadmap: [], activePhase: null,
          workOrders: [], latestFailure: null }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch,
  });
  // Existing entry points stay untouched.
  for (const key of ['listWorkflows', 'listTasks', 'getWorkbench', 'createTask', 'getTask',
    'replanTask', 'decideTask', 'eventsUrl']) {
    assert.equal(typeof (client as unknown as Record<string, unknown>)[key], 'function', key);
  }
  const roadmap = await client.getRoadmap();
  assert.equal(roadmap.active, null);
  const observability = await client.getObservability();
  assert.equal(observability.latestFailure, null);
  assert.deepEqual(calls, [
    'http://127.0.0.1:8786/api/v1/aap/roadmap',
    'http://127.0.0.1:8786/api/v1/observability',
  ]);
  assert.equal(client.eventsUrl('11111111-2222-4333-8444-555555555555', 3),
    'http://127.0.0.1:8786/api/v1/tasks/11111111-2222-4333-8444-555555555555/events?after=3');
});

test('只读可观测性复用任务、路线图与 Trace 且不泄漏秘密、路径、提示或堆栈', { skip }, async () => {
  const schema = `aap_obs_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const uiDir = await mkdtemp(join(tmpdir(), 'aap-obs-ui-'));
  try {
    await migrate(pool);
    const tasks = new PgTasks(pool);
    const mv = mvWorkflow();
    const summary = jsonlWorkflow();
    const mvId = randomUUID();
    const summaryId = randomUUID();
    await tasks.submit(mvId, { title: 'ACP 短片', input: { targetSeconds: 30, sourceRef: 'f'.repeat(64) } }, mv);
    await tasks.submit(summaryId, { title: '汇总', input: { lines: ['{"a":1}'] } }, summary);
    const claim = await tasks.claim(4000);
    assert.ok(claim);
    // A failed step records a Trace failure without exposing its raw error text.
    await tasks.finish(claim, { error: 'C:\\secret\\path /token=abc stack at line 1' });

    const observability = await readObservability(pool);
    assert.equal(observability.tasks.total, 2);
    assert.equal(observability.tasks.byStatus.failed, 1);
    assert.deepEqual(observability.roadmap.map(phase => phase.phaseNo), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(observability.activePhase, null);
    assert.deepEqual(observability.workOrders, []);
    assert.equal(observability.latestFailure?.kind, 'step.failed');
    assert.equal(observability.latestFailure?.source, 'task');
    assert.equal(observability.latestFailure?.taskId, claim.taskId);

    const serialized = JSON.stringify(observability);
    for (const leaked of ['secret', '/token', 'stack', 'targetSeconds', 'sourceRef']) {
      assert.ok(!serialized.includes(leaked), leaked);
    }

    // The HTTP route serves the same snapshot through the SDK client, read-only.
    const previousRelease = process.env.AAP_RELEASE_SHA;
    process.env.AAP_RELEASE_SHA = 'a'.repeat(40);
    // 显式指向不存在的 UIG 指针：不让用例依赖工作目录里恰好有没有 `.local/releases/`。
    const app = await createApi(tasks, null, {
      port: 8786, artifactDir: uiDir, uiDir, uigActiveFile: join(uiDir, 'uig-active.json'),
    });
    try {
      const reply = await app.inject({ method: 'GET', url: '/api/v1/observability',
        headers: { host: '127.0.0.1:8786' } });
      assert.equal(reply.statusCode, 200);
      assert.equal(reply.headers['cache-control'], 'no-store');
      const body = JSON.parse(reply.body) as {
        tasks: { total: number }; latestFailure: { kind: string };
      };
      assert.equal(body.tasks.total, 2);
      assert.equal(body.latestFailure.kind, 'step.failed');
      assert.ok(!reply.body.includes('secret'));
      // 版本回执只读，并与启动器注入的已验证发行 SHA 一致。
      const version = await app.inject({ method: 'GET', url: '/api/v1/version',
        headers: { host: '127.0.0.1:8786' } });
      assert.equal(version.statusCode, 200);
      // M6 Phase 0 追加了只读 `uig`（独立 UIG 通道指针）字段：既有的 `release` 逐字不变，
      // 这里没有活动指针，因此该字段如实为 null（区分「没有独立通道」与「旧服务端」）。
      assert.deepEqual(JSON.parse(version.body), { release: 'a'.repeat(40), uig: null });
      assert.equal(version.headers['cache-control'], 'no-store');
      // No write route was added for observability.
      const write = await app.inject({ method: 'POST', url: '/api/v1/observability',
        headers: { host: '127.0.0.1:8786' }, payload: {} });
      assert.ok(write.statusCode >= 400);
      const releaseWrite = await app.inject({ method: 'POST', url: '/api/v1/version',
        headers: { host: '127.0.0.1:8786' }, payload: {} });
      assert.ok(releaseWrite.statusCode >= 400);
    } finally {
      if (previousRelease === undefined) delete process.env.AAP_RELEASE_SHA;
      else process.env.AAP_RELEASE_SHA = previousRelease;
      await app.close();
    }
  } finally {
    await pool.end();
    await rm(uiDir, { recursive: true, force: true });
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
});

test('装配 worker 池或开发版本仓储时，/health 在缺 014 / 015 上必须拒绝而不是报健康', { skip }, async () => {
  // 与业务用例同一套隔离 schema：先完整迁移，再删掉目标迁移登记行来模拟「服务端
  // 装得比库新」。只删登记行、不删表，能把失败原因**唯一地**归到版本门槛上：若实现
  // 只是碰巧在表上失败，这里删表前后的结论就会一致，测不出来。
  const schema = `aap_obs_health_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const uiDir = await mkdtemp(join(tmpdir(), 'aap-obs-health-'));
  const appOptions = {
    port: 8786, artifactDir: uiDir, uiDir, uigActiveFile: join(uiDir, 'uig-active.json'),
  };
  const headers = { host: '127.0.0.1:8786' };
  try {
    await migrate(pool);
    const tasks = new PgTasks(pool);

    // 0) 全量装配 + 迁移到位：健康检查必须 200，响应体逐字段不变。
    const healthyApp = await createApi(tasks, null, {
      ...appOptions,
      workers: new PgWorkerRegistry(pool),
      devTracks: new PgDevTracks(pool),
    });
    try {
      const reply = await healthyApp.inject({ method: 'GET', url: '/api/v1/health', headers });
      assert.equal(reply.statusCode, 200);
      assert.deepEqual(JSON.parse(reply.body), { ok: true, release: null });
    } finally {
      await healthyApp.close();
    }

    // 1) 只装配 worker 池、库缺 014：必须 500 且明确指出缺 014。
    await pool.query('DELETE FROM schema_migrations WHERE version = 14');
    const workersOnly = await createApi(tasks, null, { ...appOptions, workers: new PgWorkerRegistry(pool) });
    try {
      const reply = await workersOnly.inject({ method: 'GET', url: '/api/v1/health', headers });
      assert.equal(reply.statusCode, 500);
      assert.match(JSON.parse(reply.body).message, /014/);
      assert.doesNotMatch(JSON.parse(reply.body).message, /015/);
    } finally {
      await workersOnly.close();
    }

    // 2) 只装配开发版本仓储、库缺 015：同样必须拒绝，且只报 015。
    await pool.query('INSERT INTO schema_migrations VALUES (14, $1) ON CONFLICT DO NOTHING', ['0'.repeat(64)]);
    await pool.query('DELETE FROM schema_migrations WHERE version = 15');
    const tracksOnly = await createApi(tasks, null, { ...appOptions, devTracks: new PgDevTracks(pool) });
    try {
      const reply = await tracksOnly.inject({ method: 'GET', url: '/api/v1/health', headers });
      assert.equal(reply.statusCode, 500);
      assert.match(JSON.parse(reply.body).message, /015/);
      assert.doesNotMatch(JSON.parse(reply.body).message, /014/);
    } finally {
      await tracksOnly.close();
    }

    // 3) 两项都缺时一次列全，运维不必连试几次才知道还缺哪一个。
    await pool.query('DELETE FROM schema_migrations WHERE version IN (14, 15)');
    const bothMissing = await createApi(tasks, null, {
      ...appOptions,
      workers: new PgWorkerRegistry(pool),
      devTracks: new PgDevTracks(pool),
    });
    try {
      const reply = await bothMissing.inject({ method: 'GET', url: '/api/v1/health', headers });
      assert.equal(reply.statusCode, 500);
      assert.match(JSON.parse(reply.body).message, /014、015/);
    } finally {
      await bothMissing.close();
    }
  } finally {
    await pool.end();
    await rm(uiDir, { recursive: true, force: true });
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
});
