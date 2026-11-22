import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { createClient } from '@aap/sdk';
import { createApi } from '../src/server/http.ts';
import { readObservability } from '../src/server/observability.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks } from '../src/postgres/tasks.ts';
import { mvWorkflow } from '../src/mv/workflow.ts';
import { jsonlWorkflow } from '../src/local/workflow.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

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
