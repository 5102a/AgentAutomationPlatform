import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { ApiError, createClient } from '@aap/sdk';
import type { PgTasks } from '../src/postgres/tasks.ts';
import { createApi } from '../src/server/http.ts';

/**
 * 并发档位配置中心 HTTP 路由与工作流发现端到端回归。
 *
 * 经真实 Fastify 实例（`createApi` + `app.inject`）与真实 `@aap/sdk` 客户端验证：
 * - `GET  /api/v1/workflows` 暴露 `local.llm-tournament.v1`；
 * - `GET  /api/v1/concurrency-profile` 默认返回内置中档（`source: 'builtin'`）、3 档预设、13 点位与 `no-store`；
 * - `PUT  /api/v1/concurrency-profile` 原子落盘 `concurrency-profile.json` 并在重启后保持生效；
 * - `POST /api/v1/concurrency-profile/resolve` 正确合并持久化配置与单次 `runOverride`；
 * - 越界、未知字段、未知点位、跨源写入与损坏配置文件一律 fail-closed。
 *
 * 不依赖 PostgreSQL，因此在任何隔离工作区均可 100% 实跑、零跳过。
 */

const PORT = 8796;
const AUTHORITY = `127.0.0.1:${PORT}`;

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

function stubTasks(): PgTasks {
  return {} as unknown as PgTasks;
}

interface HttpFixture {
  readonly root: string;
  readonly artifactDir: string;
  readonly uiDir: string;
  readonly profileFile: string;
  app: Awaited<ReturnType<typeof createApi>>;
  client: ReturnType<typeof createClient>;
  restart(): Promise<void>;
  close(): Promise<void>;
}

async function createFixture(): Promise<HttpFixture> {
  const root = await mkdtemp(join(tmpdir(), 'aap-concurrency-http-'));
  const artifactDir = join(root, 'artifacts');
  const uiDir = join(root, 'ui');
  await Promise.all([mkdir(artifactDir, { recursive: true }), mkdir(uiDir, { recursive: true })]);
  const profileFile = join(dirname(artifactDir), 'concurrency-profile.json');

  const boot = async () => {
    const app = await createApi(stubTasks(), null, { port: PORT, artifactDir, uiDir });
    const client = createClient({ baseUrl: `http://${AUTHORITY}`, fetch: injectFetch(app, AUTHORITY) });
    return { app, client };
  };

  let running = await boot();
  const f: HttpFixture = {
    root, artifactDir, uiDir, profileFile,
    get app() { return running.app; },
    get client() { return running.client; },
    async restart() {
      await running.app.close();
      running = await boot();
    },
    async close() {
      await running.app.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    },
  };
  return f;
}

test('workflows 发现端点暴露 local.llm-tournament.v1 且含输入 Schema', async () => {
  const f = await createFixture();
  try {
    const workflows = await f.client.listWorkflows();
    const tournament = workflows.find(item => item.id === 'local.llm-tournament.v1');
    assert.ok(tournament, '应暴露受控高并发锦标赛工作流');
    assert.equal(tournament.title, '受控高并发锦标赛');
    assert.equal(tournament.inputSchema.type, 'object');
    const props = tournament.inputSchema.properties as Record<string, unknown>;
    assert.ok('prompt' in props && 'pointId' in props && 'concurrencyConfig' in props && 'runOverride' in props);
  } finally {
    await f.close();
  }
});

test('GET /api/v1/concurrency-profile 默认返回内置中档、3 档预设、13 点位与 no-store', async () => {
  const f = await createFixture();
  try {
    const raw = await f.app.inject({
      method: 'GET',
      url: '/api/v1/concurrency-profile',
      headers: { host: AUTHORITY },
    });
    assert.equal(raw.statusCode, 200);
    assert.equal(raw.headers['cache-control'], 'no-store');

    const snapshot = await f.client.getConcurrencyProfile();
    assert.equal(snapshot.source, 'builtin');
    assert.equal(snapshot.config.mode, 'medium');
    assert.deepEqual(Object.keys(snapshot.presets).sort(), ['high', 'low', 'medium']);
    assert.equal(snapshot.points.length, 13);
    assert.ok(snapshot.points.some(point => point.id === 'acp.screenwriting' && point.project === 'acp'));
    assert.ok(snapshot.points.some(point => point.id === 'aap.llm-tournament' && point.project === 'aap'));
  } finally {
    await f.close();
  }
});

test('PUT 落盘保存 custom + 点位覆写并在服务重启后保持生效，POST resolve 正确叠加 runOverride', async () => {
  const f = await createFixture();
  try {
    const saved = await f.client.updateConcurrencyProfile({
      mode: 'custom',
      basePreset: 'medium',
      custom: {
        maxTotalConcurrency: 64,
        maxTaskConcurrency: 10,
      },
      pointOverrides: {
        'acp.screenwriting': {
          enabled: true,
          candidates: 8,
          selectTopK: 2,
          pairwiseSwap: true,
        },
        'aap.llm-tournament': {
          enabled: true,
          candidates: 6,
          selectTopK: 1,
        },
      },
    });
    assert.equal(saved.source, 'configured');
    assert.equal(saved.config.mode, 'custom');
    assert.equal(saved.config.basePreset, 'medium');
    assert.equal(saved.config.custom?.maxTotalConcurrency, 64);
    assert.equal(saved.config.pointOverrides?.['acp.screenwriting']?.candidates, 8);
    assert.equal(saved.config.pointOverrides?.['acp.screenwriting']?.selectTopK, 2);

    // 磁盘文件必须存在且为合法 JSON。
    const diskText = await readFile(f.profileFile, 'utf8');
    const diskJson = JSON.parse(diskText) as { config: { mode: string }; updatedAt: string };
    assert.equal(diskJson.config.mode, 'custom');
    assert.equal(diskJson.updatedAt, saved.updatedAt);

    // 模拟 API 进程重启：新实例读取磁盘配置而不是回落 builtin。
    await f.restart();
    const afterRestart = await f.client.getConcurrencyProfile();
    assert.equal(afterRestart.source, 'configured');
    assert.equal(afterRestart.config.mode, 'custom');
    assert.equal(afterRestart.config.custom?.maxTotalConcurrency, 64);
    assert.equal(afterRestart.config.pointOverrides?.['acp.screenwriting']?.candidates, 8);

    // 解析持久化的点位策略。
    const persistedPolicy = await f.client.resolveConcurrencyPoint('acp.screenwriting');
    assert.equal(persistedPolicy.pointId, 'acp.screenwriting');
    assert.equal(persistedPolicy.candidates, 8);
    assert.equal(persistedPolicy.selectTopK, 2);
    assert.equal(persistedPolicy.pairwiseSwap, true);
    assert.match(persistedPolicy.decisionDigest, /^[a-f0-9]{64}$/);

    // 叠加单次 runOverride（只影响本次解析，不污染持久化配置）。
    const overriddenPolicy = await f.client.resolveConcurrencyPoint('acp.screenwriting', {
      candidates: 4,
      selectTopK: 1,
    });
    assert.equal(overriddenPolicy.candidates, 4);
    assert.equal(overriddenPolicy.selectTopK, 1);
    assert.notEqual(overriddenPolicy.decisionDigest, persistedPolicy.decisionDigest);

    // 再次无覆写解析，确认持久化策略未被改动。
    const unchanged = await f.client.resolveConcurrencyPoint('acp.screenwriting');
    assert.equal(unchanged.decisionDigest, persistedPolicy.decisionDigest);

    // 切回高档预设。
    const highSaved = await f.client.updateConcurrencyProfile({ mode: 'high' });
    assert.equal(highSaved.config.mode, 'high');
    const highResolved = await f.client.resolveConcurrencyPoint('acp.prompt-enhance');
    assert.equal(highResolved.mode, 'high');
    assert.ok(highResolved.candidates >= 8);
  } finally {
    await f.close();
  }
});

test('边界校验与来源护栏：非法入参 400、跨源写入 403、损坏配置文件 fail-closed 500', async () => {
  const f = await createFixture();
  try {
    // 1. 缺来源头（既非本机同源又非 SDK）的 PUT/POST 一律 403。
    const unauthPut = await f.app.inject({
      method: 'PUT',
      url: '/api/v1/concurrency-profile',
      headers: { host: AUTHORITY, 'content-type': 'application/json' },
      payload: JSON.stringify({ mode: 'low' }),
    });
    assert.equal(unauthPut.statusCode, 403);

    // 2. 非法 mode、超硬顶并发、未知点位、selectTopK > candidates 一律 400。
    await assert.rejects(
      () => f.client.updateConcurrencyProfile({ mode: 'turbo' as unknown as 'high' }),
      (error: unknown) => error instanceof ApiError && error.status === 400,
    );
    await assert.rejects(
      () => f.client.updateConcurrencyProfile({
        mode: 'custom',
        basePreset: 'high',
        custom: { maxTotalConcurrency: 999 },
      }),
      (error: unknown) => error instanceof ApiError && error.status === 400,
    );
    await assert.rejects(
      () => f.client.updateConcurrencyProfile({
        mode: 'medium',
        pointOverrides: { 'acp.screenwriting': { candidates: 2, selectTopK: 3 } },
      }),
      (error: unknown) => error instanceof ApiError && error.status === 400,
    );
    await assert.rejects(
      () => f.client.resolveConcurrencyPoint('acp.unknown-point'),
      (error: unknown) => error instanceof ApiError && error.status === 400,
    );

    // 3. resolve 带未登记字段一律 400。
    const extraField = await f.app.inject({
      method: 'POST',
      url: '/api/v1/concurrency-profile/resolve',
      headers: { host: AUTHORITY, 'x-aap-client': 'sdk', 'content-type': 'application/json' },
      payload: JSON.stringify({ pointId: 'aap.llm-tournament', unknownField: true }),
    });
    assert.equal(extraField.statusCode, 400);

    // 4. 磁盘文件损坏时 fail-closed（绝不静默回退到内置默认）。
    await writeFile(f.profileFile, '{"corrupted":true}\n', 'utf8');
    await assert.rejects(
      () => f.client.getConcurrencyProfile(),
      (error: unknown) => error instanceof ApiError && error.status === 500,
    );
  } finally {
    await f.close();
  }
});
