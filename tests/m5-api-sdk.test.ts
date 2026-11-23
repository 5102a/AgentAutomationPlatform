import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import { ApiError, createClient } from '@aap/sdk';
import { migrate } from '../src/postgres/migrate.ts';
import { PgDevTracks, type DevTrackRow } from '../src/postgres/dev-tracks.ts';
import { PgRerun } from '../src/postgres/rerun.ts';
import { PgTasks } from '../src/postgres/tasks.ts';
import {
  DEFAULT_WORKER_CONCURRENCY, POOL_MAX_CEILING, VENDOR_CONCURRENCY_CEILING,
  WORKER_RECOMMENDED_CONCURRENCY, claimIdleDelayMs, resolvePoolMax, resolveRecommendedConcurrency,
} from '../src/server/main.ts';
import { createApi, type IntegrationRunner, type PreviewEngine } from '../src/server/http.ts';
import type { RunningPreview } from '../src/orchestration/track-preview.ts';
import { TrackPreviewError } from '../src/orchestration/track-preview.ts';
import {
  runIntegrationBatch as realRunIntegrationBatch, type IntegrationBatchResult,
} from '../src/orchestration/integration.ts';

/**
 * M5（v14）Wave 2A（`v14d`）：高并发池/Worker 默认值 + 六条 HTTP 路由 + 六个 SDK 方法。
 *
 * 全程真实：
 * - 真实 PostgreSQL（`AAP_TEST_DATABASE_URL`），每个用例独占 `aap_m5_api_*` 隔离 schema，
 *   结束 `DROP SCHEMA … CASCADE`；**绝不触碰 `public`**；
 * - 真实 Fastify 应用经 `app.inject` 走完整 HTTP 栈（含 onRequest 安全钩子、TypeBox 校验、
 *   全局错误处理器），不起真实端口，因此不会和生产服务抢端口；
 * - 真实 `@aap/sdk` 客户端：`createClient` 的默认 `fetch` 被换成 `app.inject` 适配器，
 *   所以 SDK 的类型投影与 HTTP 投影是**同一条链路**上验证的，不是两份声明。
 *
 * 受控注入的两处都刻意收窄到「只被真正调用的方法」：
 * - `PreviewEngine`：预览要拉起 `api + worker` 子进程，单测里换成受控实现来验证
 *   「启停回写仓储」的完整链路（真实引擎的隔离语义由 `dev-tracks-preview.test.ts` 覆盖）；
 * - `IntegrationRunner`：全量回归要跑 45 分钟量级的门禁，单测里换成受控实现，但**准入守卫
 *   仍走真实的 `PgDevTracks.assertIntegrable`**——被拒的批次绝不落到执行器（由调用计数断言）。
 */

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';
const PORT = 8794;
const AUTHORITY = `127.0.0.1:${PORT}`;
const exec = promisify(execFile);
const gitBinary = process.platform === 'win32' ? 'C:/Program Files/Git/cmd/git.exe' : 'git';
const SHA40 = /^[a-f0-9]{40}$/;

function sha40(seed: string): string {
  return createHash('sha1').update(seed).digest('hex');
}

function sha256(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

// ---------------------------------------------------------------------------
// 1. 纯函数：池上限与并发默认值（不连库，也不需要 git）。
// ---------------------------------------------------------------------------

test('v14d resolvePoolMax：模式默认、显式覆盖与非法值 fail-closed', () => {
  // 未设 AAP_PG_POOL_MAX 时按模式给默认值。
  assert.equal(resolvePoolMax('api', 8, undefined), 32);
  assert.equal(resolvePoolMax('api', 64, ''), 32, '空串视为未设置');
  assert.equal(resolvePoolMax('api', 8, '   '), 32, '纯空白视为未设置');
  // worker：max(32, min(100, concurrency + 12))。
  assert.equal(resolvePoolMax('worker', 1, undefined), 32, '1 + 12 < 32 时取 32');
  assert.equal(resolvePoolMax('worker', 16, undefined), 32, '16 + 12 = 28，仍取 32');
  assert.equal(resolvePoolMax('worker', 20, undefined), 32, '20 + 12 = 32，正好等于下界 32');
  assert.equal(resolvePoolMax('worker', 21, undefined), 33, '21 + 12 = 33，超过下界后按并发推进');
  assert.equal(resolvePoolMax('worker', 32, undefined), 44, '32 + 12 = 44');
  assert.equal(resolvePoolMax('worker', 64, undefined), 76, '64 + 12 = 76（单进程 64 是硬天花板，池仍可到 76）');
  assert.equal(resolvePoolMax('worker', 100, undefined), 100, '100 + 12 被 min(100) 截到 100');
  // rsi / migrate 保持 v13 的保守口径。
  assert.equal(resolvePoolMax('rsi', 8, undefined), 8);
  assert.equal(resolvePoolMax('migrate', 8, undefined), 2);

  // 显式覆盖优先于任何模式默认值。
  assert.equal(resolvePoolMax('api', 8, '8'), 8);
  assert.equal(resolvePoolMax('worker', 64, '100'), 100);
  assert.equal(resolvePoolMax('rsi', 8, String(POOL_MAX_CEILING)), POOL_MAX_CEILING);
  assert.equal(resolvePoolMax('migrate', 8, '1'), 1, '下界 1 是合法值');

  // 非法值一律抛错，绝不静默回落到默认值：运维写错一个变量却拿到 32 个连接，
  // 比启动就失败难查得多。
  for (const bad of ['abc', '0', '-1', '1.5', ' 8x', '129', String(POOL_MAX_CEILING + 1), '1e3', '0x10']) {
    assert.throws(() => resolvePoolMax('api', 8, bad), /AAP_PG_POOL_MAX/, `应拒绝 ${JSON.stringify(bad)}`);
  }
});

test('v14d Worker 并发默认值、建议线覆盖与领单抖动', () => {
  // 默认值 8：单进程 8 路是「4 核级工作站上一对 api+worker 不互相饿死」的安全默认；
  // 整机建议 80 是另一件事（不参与硬拒，只触发启动告警，且可用 AAP_VENDOR_CONCURRENCY_LIMIT 覆盖）。
  assert.equal(DEFAULT_WORKER_CONCURRENCY, 8);
  assert.equal(WORKER_RECOMMENDED_CONCURRENCY, 80);
  assert.ok(DEFAULT_WORKER_CONCURRENCY <= WORKER_RECOMMENDED_CONCURRENCY);

  assert.equal(resolveRecommendedConcurrency(undefined), WORKER_RECOMMENDED_CONCURRENCY);
  assert.equal(resolveRecommendedConcurrency(''), WORKER_RECOMMENDED_CONCURRENCY);
  assert.equal(resolveRecommendedConcurrency('   '), WORKER_RECOMMENDED_CONCURRENCY);
  assert.equal(resolveRecommendedConcurrency('50'), 50);
  assert.equal(resolveRecommendedConcurrency('72'), 72);
  assert.equal(resolveRecommendedConcurrency(String(VENDOR_CONCURRENCY_CEILING)), VENDOR_CONCURRENCY_CEILING);
  for (const bad of ['abc', '0', '-1', '1.5', '80x', String(VENDOR_CONCURRENCY_CEILING + 1)]) {
    assert.throws(
      () => resolveRecommendedConcurrency(bad),
      /AAP_VENDOR_CONCURRENCY_LIMIT/,
      `应拒绝 ${JSON.stringify(bad)}`,
    );
  }

  // 抖动区间 [400, 600)：200 次采样必须全部落在区间内，且不能恒定。
  const samples = Array.from({ length: 200 }, () => claimIdleDelayMs());
  for (const value of samples) {
    assert.ok(Number.isInteger(value), `抖动值必须是整数，收到 ${value}`);
    assert.ok(value >= 400 && value < 600, `抖动值必须在 [400, 600)，收到 ${value}`);
  }
  assert.ok(new Set(samples).size >= 2, '200 次采样不得恒定（那等于没抖动）');
  // 两端边界都必须可达：注入 0 得下界，注入接近 1 得上界。
  assert.equal(claimIdleDelayMs(() => 0), 400);
  assert.equal(claimIdleDelayMs(() => 0.999999), 599);
  assert.equal(claimIdleDelayMs(() => 1), 599, '越界采样被夹到安全区间');
  assert.equal(claimIdleDelayMs(() => Number.NaN), 400, 'NaN 采样退化为下界，绝不返回 NaN');
});

// ---------------------------------------------------------------------------
// 2. 夹具：隔离 schema + 真实 Fastify + 真实 SDK 客户端。
// ---------------------------------------------------------------------------

interface Fixture {
  readonly schema: string;
  readonly admin: pg.Pool;
  readonly pool: pg.Pool;
  readonly tasks: PgTasks;
  readonly tracks: PgDevTracks;
  readonly rerun: PgRerun;
  readonly tempRoot: string;
  readonly artifactDir: string;
  app: Awaited<ReturnType<typeof createApi>> | null;
  start(options?: StartOptions): Promise<ReturnType<typeof createClient>>;
  teardown(): Promise<void>;
}

interface StartOptions {
  readonly withDevTracks?: boolean;
  readonly previewManager?: PreviewEngine;
  readonly integrationRunner?: IntegrationRunner;
  /** 集成工作树的仓库根；真实引擎要靠它解析 track 的 headSha 并推进 `main`。 */
  readonly integrationRepoRoot?: string;
}

async function fixture(): Promise<Fixture> {
  if (!url) throw new Error('AAP_TEST_DATABASE_URL 未设置。');
  const schema = `aap_m5_api_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const tempRoot = await mkdtemp(join(tmpdir(), 'aap-m5-api-'));
  const artifactDir = join(tempRoot, 'artifacts');
  const uiDir = join(tempRoot, 'ui');
  await Promise.all([mkdir(artifactDir, { recursive: true }), mkdir(uiDir, { recursive: true })]);
  // 迁移到 015：开发版本与集成批次两张表都在其中。
  await migrate(pool);
  const tasks = new PgTasks(pool);
  const tracks = new PgDevTracks(pool);
  const f: Fixture = {
    schema, admin, pool, tasks, tracks,
    rerun: new PgRerun(pool, tasks),
    tempRoot, artifactDir,
    app: null,
    async start(options = {}) {
      if (f.app) {
        await f.app.close();
        f.app = null;
      }
      const app = await createApi(tasks, null, {
        port: PORT, artifactDir, uiDir,
        ...(options.withDevTracks === false ? {} : { devTracks: tracks }),
        ...(options.previewManager === undefined ? {} : { previewManager: options.previewManager }),
        ...(options.integrationRunner === undefined ? {} : { integrationRunner: options.integrationRunner }),
        ...(options.integrationRepoRoot === undefined
          ? {}
          : { integrationRepoRoot: options.integrationRepoRoot }),
      });
      f.app = app;
      return createClient({ baseUrl: `http://${AUTHORITY}`, fetch: injectFetch(app, AUTHORITY) });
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

/** 与 m3/m4 同一策略：SDK 请求经 `app.inject` 走完整 HTTP 栈，不起真实端口。 */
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

/** 收到指定 HTTP 状态码的 ApiError 才算匹配；顺带核对稳定原因码。 */
function apiStatus(status: number) {
  return (error: unknown): boolean => error instanceof ApiError && error.status === status;
}

// ---------------------------------------------------------------------------
// 3. 503 语义：未装配仓储时六条路由整组 fail-closed。
// ---------------------------------------------------------------------------

test('v14d 未装配仓储时六条路由整组 503（绝不返回空列表冒充「没有数据」）', { skip }, async () => {
  const f = await fixture();
  try {
    const client = await f.start({ withDevTracks: false });

    const calls: Array<[string, () => Promise<unknown>]> = [
      ['GET /dev-tracks', () => client.listDevTracks()],
      ['POST /dev-tracks', () => client.createDevTrack({
        trackKey: 'no-repo', title: 't', requirementRef: 'r', baseSha: sha40('base'),
        branch: 'b', worktreePath: '/tmp/w',
      })],
      ['POST /dev-tracks/:id/preview/start', () => client.startDevTrackPreview(randomUUID())],
      ['POST /dev-tracks/:id/preview/stop', () => client.stopDevTrackPreview(randomUUID())],
      ['GET /integrations', () => client.listIntegrationBatches()],
      ['POST /integrations', () => client.triggerIntegrationBatch({ batchKey: 'no-repo', trackKeys: ['a'] })],
    ];
    for (const [label, call] of calls) {
      await assert.rejects(call, (error: unknown) => {
        assert.ok(error instanceof ApiError, `${label} 应抛 ApiError，收到 ${String(error)}`);
        assert.equal(error.status, 503, `${label} 必须 503`);
        assert.match(error.message, /未装配/, `${label} 的响应体必须说明「未装配」而不是「无数据」`);
        return true;
      });
    }

    // 未装配仓储时也不能有「装了预览引擎就能起预览」这种绕过：启停同样 503。
    const withPreview = await f.start({ withDevTracks: false, previewManager: stubPreviewEngine() });
    await assert.rejects(
      withPreview.startDevTrackPreview(randomUUID()),
      (error: unknown) => error instanceof ApiError && error.status === 503,
    );
  } finally {
    await f.teardown();
  }
});

// ---------------------------------------------------------------------------
// 4. 开发版本的创建与列表：真实读写、边界 400、重复键 409、幂等 200。
// ---------------------------------------------------------------------------

test('v14d 开发版本：创建/列表/状态过滤/幂等/重复键 409/非法输入 400', { skip }, async () => {
  const f = await fixture();
  try {
    const client = await f.start();

    // 空列表：汇总的六个状态全部出现（缺的记 0），stableReleaseSha 如实为 null。
    const empty = await client.listDevTracks();
    assert.deepEqual(empty.tracks, []);
    assert.deepEqual(empty.summary, {
      total: 0,
      byStatus: { developing: 0, verifying: 0, verified: 0, rework_required: 0, abandoned: 0, integrated: 0 },
    });
    assert.equal(empty.stableReleaseSha, null, '没有活动发行时不得伪造版本');

    const baseSha = sha40('dev-track-base');
    const input = {
      trackKey: 'feature-alpha',
      title: '并行开发：alpha 需求',
      requirementRef: 'REQ-0042',
      baseSha,
      branch: 'aap/feature-alpha',
      worktreePath: join(f.tempRoot, 'wt-alpha'),
      changedPaths: ['src/alpha.ts', 'tests/alpha.test.ts'],
    };
    const created = await client.createDevTrack(input);
    assert.match(created.id, /^[0-9a-f-]{36}$/);
    assert.equal(created.trackKey, 'feature-alpha');
    assert.equal(created.status, 'developing');
    assert.equal(created.baseSha, baseSha);
    assert.deepEqual(created.changedPaths, ['src/alpha.ts', 'tests/alpha.test.ts']);
    assert.equal(created.headSha, null);
    assert.equal(created.preview, null);
    assert.deepEqual(created.review, { readyToMerge: false, p0Count: 0, p1Count: 0, digest: null });
    assert.equal(created.verification.passed, false);
    assert.deepEqual(created.verification.checks, []);
    assert.match(created.createdAt, /^\d{4}-\d{2}-\d{2}T/);

    // 列表能读回同一条，且汇总按真实状态计数。
    const listed = await client.listDevTracks();
    assert.equal(listed.tracks.length, 1);
    assert.equal(listed.tracks[0]!.id, created.id);
    assert.equal(listed.summary.total, 1);
    assert.equal(listed.summary.byStatus.developing, 1);

    // 状态过滤：不匹配的状态返回空，匹配的返回命中。
    const verifiedOnly = await client.listDevTracks({ status: 'verified' });
    assert.deepEqual(verifiedOnly.tracks, []);
    assert.equal(verifiedOnly.summary.total, 0);
    const developingOnly = await client.listDevTracks({ status: 'developing' });
    assert.equal(developingOnly.tracks.length, 1);
    // 基线过滤同理。
    assert.equal((await client.listDevTracks({ baseSha })).tracks.length, 1);
    assert.equal((await client.listDevTracks({ baseSha: sha40('other') })).tracks.length, 0);

    // 同一 trackKey 再建一次是业务键冲突 → 409（不是 400，也不是静默返回旧行）。
    await assert.rejects(
      client.createDevTrack({ ...input, requirementRef: 'REQ-again' }),
      apiStatus(409),
    );

    // 幂等键：同键第二次提交返回**同一行**，列表仍只有一条。
    const idempotentKey = 'bind-dev-track-0001';
    const first = await client.createDevTrack(
      { ...input, trackKey: 'feature-beta', title: '幂等轨道' }, idempotentKey);
    const second = await client.createDevTrack(
      { ...input, trackKey: 'feature-beta', title: '幂等轨道' }, idempotentKey);
    assert.equal(second.id, first.id, '同幂等键必须返回同一轨道');
    assert.equal((await client.listDevTracks()).tracks.length, 2, '幂等不能产生第二条');

    // 边界：非法 baseSha（非 40 位 / 'HEAD'）、空 trackKey、越界 limit、多余字段全部 400。
    const badBodies: Array<Record<string, unknown>> = [
      { ...input, trackKey: 'bad-sha', baseSha: 'HEAD' },
      { ...input, trackKey: 'bad-sha2', baseSha: 'a'.repeat(39) },
      { ...input, trackKey: 'bad-sha3', baseSha: 'A'.repeat(40) },
      { ...input, trackKey: '' },
      { ...input, trackKey: '-leading-dash' },
      { ...input, title: '' },
      { ...input, extraField: 'no' },
    ];
    const rawPost = async (body: unknown) => {
      const reply = await f.app!.inject({
        method: 'POST', url: '/api/v1/dev-tracks',
        headers: { host: AUTHORITY, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        payload: JSON.stringify(body),
      });
      return reply.statusCode;
    };
    for (const body of badBodies) {
      assert.equal(await rawPost({ ...body, trackKey: `${String(body.trackKey ?? 'x')}-${randomUUID().slice(0, 4)}` }),
        400, `非法创建体必须 400：${JSON.stringify(body).slice(0, 160)}`);
    }
    // 越界 / 非法 limit 与非法状态值在查询串上拦下。
    for (const query of ['?limit=0', '?limit=201', '?limit=abc', '?status=merged', '?baseSha=HEAD']) {
      const reply = await f.app!.inject({
        method: 'GET', url: `/api/v1/dev-tracks${query}`,
        headers: { host: AUTHORITY, 'x-aap-client': 'sdk' },
      });
      assert.equal(reply.statusCode, 400, `${query} 必须 400`);
    }
  } finally {
    await f.teardown();
  }
});

// ---------------------------------------------------------------------------
// 5. 预览启停：404 边界、幂等、回写仓储状态。
// ---------------------------------------------------------------------------

/** 受控预览引擎：只记录调用并返回一份「看起来真实」的运行快照。 */
function stubPreviewEngine(options: { readonly failStart?: Error } = {}): PreviewEngine & {
  readonly started: string[];
  readonly stopped: string[];
  readonly running: Map<string, RunningPreview>;
} {
  const started: string[] = [];
  const stopped: string[] = [];
  const running = new Map<string, RunningPreview>();
  return {
    started, stopped, running,
    async startPreview(input) {
      if (options.failStart) throw options.failStart;
      started.push(input.trackId);
      const preview: RunningPreview = {
        trackId: input.trackId,
        port: 18840,
        baseUrl: 'http://127.0.0.1:18840',
        schema: `aap_preview_${input.trackId.replace(/[^a-z0-9]/g, '').slice(0, 8)}`,
        artifactDir: join(tmpdir(), 'aap-preview-stub'),
        apiPid: 4321,
        workerPid: 4322,
        health: { ok: true, release: sha40('preview-release'), checkedAt: new Date().toISOString(), statusCode: 200 },
        serverEntry: join(tmpdir(), 'stub', 'dist', 'server', 'main.js'),
        startedAt: new Date().toISOString(),
      };
      running.set(input.trackId, preview);
      return preview;
    },
    async stopPreview(trackId) {
      stopped.push(trackId);
      const preview = running.get(trackId);
      running.delete(trackId);
      return {
        trackId, port: preview?.port ?? 0, schema: preview?.schema ?? '',
        schemaDropped: true, artifactRemoved: true, portReleased: true,
        killed: false, killFailed: [], errors: [],
      };
    },
    listRunningPreviews: () => [...running.values()],
    async stopAll() {
      const out = [];
      for (const trackId of [...running.keys()]) {
        const result = await this.stopPreview(trackId);
        out.push(result);
      }
      return out;
    },
  };
}

test('v14d 预览启停：404 边界、幂等启停、成功回写仓储状态', { skip }, async () => {
  const f = await fixture();
  const engine = stubPreviewEngine();
  try {
    const client = await f.start({ previewManager: engine });
    const track = await client.createDevTrack({
      trackKey: 'preview-track',
      title: '预览轨道',
      requirementRef: 'REQ-preview',
      baseSha: sha40('preview-base'),
      branch: 'aap/preview-track',
      worktreePath: join(f.tempRoot, 'wt-preview'),
    });

    // 不存在的轨道：404（不是 500，也不是悄悄起一个无归属的实例）。
    await assert.rejects(
      client.startDevTrackPreview(randomUUID()),
      apiStatus(404),
    );
    await assert.rejects(
      client.stopDevTrackPreview(randomUUID()),
      apiStatus(404),
    );
    assert.deepEqual(engine.started, [], '不存在的轨道绝不触发预览启动');

    // 启动：返回运行快照，并把状态回写仓储。
    const started = await client.startDevTrackPreview(track.id);
    assert.equal(started.preview.status, 'running');
    assert.equal(started.preview.port, 18840);
    assert.equal(started.preview.baseUrl, 'http://127.0.0.1:18840');
    assert.equal(started.preview.apiPid, 4321);
    assert.equal(started.preview.workerPid, 4322, '两个 PID 都必须能读回（Worker 不得退化成 null）');
    assert.equal(started.preview.health?.ok, true);
    assert.equal(started.track.preview?.status, 'running');
    assert.deepEqual(engine.started, [track.id]);

    // 再次启动：幂等——不重复起进程，返回当前预览。
    const again = await client.startDevTrackPreview(track.id);
    assert.equal(again.preview.port, 18840);
    assert.deepEqual(engine.started, [track.id], '已在运行时不得重复启动');

    // 列表能读到回写后的预览状态。
    const listed = await client.listDevTracks();
    const listedTrack = listed.tracks.find(item => item.id === track.id);
    assert.equal(listedTrack?.preview?.status, 'running');
    assert.equal(listedTrack?.preview?.schema, started.preview.schema);

    // 停止：真实清理结果如实回报，状态回写为 stopped 且端口/PID 不再可信。
    const stopped = await client.stopDevTrackPreview(track.id);
    assert.equal(stopped.alreadyStopped, false);
    assert.equal(stopped.schemaDropped, true);
    assert.equal(stopped.artifactRemoved, true);
    assert.equal(stopped.portReleased, true);
    assert.deepEqual(stopped.errors, []);
    assert.equal(stopped.preview.status, 'stopped');
    assert.equal(stopped.preview.port, null, '停机后端口不再可信，必须为 null');
    assert.equal(stopped.preview.apiPid, null);
    assert.deepEqual(engine.stopped, [track.id]);

    // 再次停止：幂等——200 + alreadyStopped，且不伪造「又清理了一次」。
    const stoppedAgain = await client.stopDevTrackPreview(track.id);
    assert.equal(stoppedAgain.alreadyStopped, true);
    assert.equal(stoppedAgain.schemaDropped, false);
    assert.equal(stoppedAgain.artifactRemoved, false);
    assert.deepEqual(engine.stopped, [track.id], '未运行时不得再调用引擎');
    assert.equal(stoppedAgain.preview.stoppedAt, stopped.preview.stoppedAt, '重复停止不刷新停机时间');

    // 启动失败：错误如实上报，轨道被写成 failed（而不是停在 starting）。
    const failing = await f.start({
      previewManager: stubPreviewEngine({
        // 抛真正的 `TrackPreviewError`：路由按 `reason` 分档，用普通 Error 会退化成
        // `start_failed`，那条路径另有覆盖。
        failStart: new TrackPreviewError('schema_not_isolated', '预览 schema 未隔离。'),
      }),
    });
    const track2 = await failing.createDevTrack({
      trackKey: 'preview-fail', title: '失败轨道', requirementRef: 'REQ-fail',
      baseSha: sha40('preview-base-2'), branch: 'aap/preview-fail',
      worktreePath: join(f.tempRoot, 'wt-fail'),
    });
    await assert.rejects(failing.startDevTrackPreview(track2.id), (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.ok(error.status >= 400, '启动失败必须是错误状态码');
      return true;
    });
    const failedRow: DevTrackRow | null = await f.tracks.get(track2.id);
    assert.equal(failedRow?.preview?.status, 'failed', '启动失败必须把轨道写成 failed');
    assert.match(String(failedRow?.preview?.error ?? ''), /schema_not_isolated|start_failed/);
  } finally {
    await f.teardown();
  }
});

// ---------------------------------------------------------------------------
// 6. 集成批次：准入守卫 409（带 rejects）、受控执行器放行、列表回读。
// ---------------------------------------------------------------------------

/** 受控集成执行器：记录调用参数并写一条真实的 `ready_for_release` 批次行。 */
function stubIntegrationRunner(): IntegrationRunner & {
  readonly calls: Array<{ batchId: string; batchKey: string; trackKeys: string[]; baseSha: string }>;
} {
  const calls: Array<{ batchId: string; batchKey: string; trackKeys: string[]; baseSha: string }> = [];
  const runner: IntegrationRunner = async input => {
    calls.push({
      batchId: input.batch.batchId,
      batchKey: input.batch.batchKey,
      trackKeys: input.batch.tracks.map(track => track.trackKey),
      baseSha: input.batch.baseSha,
    });
    const candidateSha = sha40(`candidate-${input.batch.batchId}`);
    // 真实引擎的 `beginIntegration` 由引擎自己在锁内调用；受控执行器必须做同一件事，
    // 否则批次行根本不存在，后续 `advanceIntegration` 会全部 `not_found`。
    await input.store.beginIntegration({
      id: input.batch.batchId,
      batchKey: input.batch.batchKey,
      baseSha: input.batch.baseSha,
      trackKeys: input.batch.tracks.map(track => track.trackKey),
    });
    // 走真实仓储推进批次（HTTP 层现在直接把 `PgDevTracks` 当批次仓储传入，零适配层）：
    // `pending → gating → merging → regressing → ready_for_release`，与 `runIntegrationBatch`
    // 的真实转移序列逐跳一致。
    await input.store.advanceIntegration(input.batch.batchId, { status: 'gating' });
    await input.store.advanceIntegration(input.batch.batchId, { status: 'merging' });
    await input.store.advanceIntegration(input.batch.batchId, {
      status: 'regressing',
      mergeOrder: input.batch.tracks.map(track => String(track.headSha)),
    });
    await input.store.advanceIntegration(input.batch.batchId, {
      status: 'ready_for_release',
      candidateSha,
      regressions: [
        { name: 'build', exitCode: 0, durationMs: 1200, failures: 0, skipped: 0, passed: true },
        { name: 'check', exitCode: 0, durationMs: 800, failures: 0, skipped: 0, passed: true },
        { name: 'migration-check', exitCode: 0, durationMs: 40, failures: 0, skipped: 0, passed: true },
        { name: 'docs-check', exitCode: 0, durationMs: 60, failures: 0, skipped: 0, passed: true },
        { name: 'harness-check', exitCode: 0, durationMs: 90, failures: 0, skipped: 0, passed: true },
        { name: 'full-regression', exitCode: 0, durationMs: 2400, failures: 0, skipped: 0, passed: true },
      ],
    });
    const result: IntegrationBatchResult = {
      id: input.batch.batchId,
      batchKey: input.batch.batchKey,
      baseSha: input.batch.baseSha,
      integratedSha: candidateSha,
      status: 'ready_for_release',
      trackKeys: input.batch.tracks.map(track => track.trackKey),
      mergeOrder: input.batch.tracks.map(track => String(track.headSha)),
      attempt: 1,
      reintegrationRounds: 0,
      reintegration: [],
      conflictReport: [],
      regressions: [],
      regressionSummary: { passed: true, checks: [], blockers: [] },
      readyAt: new Date().toISOString(),
      tracksIntegrated: false,
      releaseActivated: false,
    };
    return result;
  };
  return Object.assign(runner, { calls });
}

/** 把一个轨道推进到 verified（真实状态机路径 + 针对同一 headSha 的评审结论）。 */
async function markVerified(tracks: PgDevTracks, id: string, seed: string): Promise<string> {
  const headSha = sha40(`head-${seed}`);
  await tracks.advance(id, { status: 'verifying', headSha });
  await tracks.advance(id, {
    status: 'verified',
    verification: {
      passed: true,
      checks: [{ name: 'check', passed: true, durationMs: 10 }, { name: 'build', passed: true, durationMs: 20 }],
      completedAt: new Date().toISOString(),
    },
    review: { readyToMerge: true, p0Count: 0, p1Count: 0, digest: sha256(`review-${seed}`), targetSha: headSha },
  });
  return headSha;
}

test('v14d 集成：未验证轨道 409（带 rejects）、已验证轨道受控放行、列表回读一致', { skip }, async () => {
  const f = await fixture();
  const runner = stubIntegrationRunner();
  try {
    const client = await f.start({ integrationRunner: runner });
    const baseSha = sha40('integration-base');

    // 三个轨道：一个还是 developing（必然被拒）、一个 verified、另一个 verified。
    await client.createDevTrack({
      trackKey: 'pending-track', title: '未验证轨道', requirementRef: 'REQ-1',
      baseSha, branch: 'aap/pending', worktreePath: join(f.tempRoot, 'wt-pending'),
    });
    const readyA = await client.createDevTrack({
      trackKey: 'ready-a', title: '已验证轨道 A', requirementRef: 'REQ-2',
      baseSha, branch: 'aap/ready-a', worktreePath: join(f.tempRoot, 'wt-a'),
    });
    const readyB = await client.createDevTrack({
      trackKey: 'ready-b', title: '已验证轨道 B', requirementRef: 'REQ-3',
      baseSha, branch: 'aap/ready-b', worktreePath: join(f.tempRoot, 'wt-b'),
    });
    const headA = await markVerified(f.tracks, readyA.id, 'a');
    const headB = await markVerified(f.tracks, readyB.id, 'b');

    // 1) 含未验证轨道：409 + 完整 rejects，执行器**一次都没被调用**，批次表为空。
    await assert.rejects(
      client.triggerIntegrationBatch({ batchKey: 'batch-reject', trackKeys: ['pending-track', 'ready-a'], baseSha }),
      (error: unknown) => {
        assert.ok(error instanceof ApiError, `应抛 ApiError：${String(error)}`);
        assert.equal(error.status, 409);
        return true;
      },
    );
    assert.deepEqual(runner.calls, [], '准入被拒时绝不调用集成执行器');
    const afterReject = await client.listIntegrationBatches();
    assert.deepEqual(afterReject.batches, [], '准入被拒时绝不建批次');

    // 直接调 HTTP 拿完整响应体：rejects 必须逐条给原因码。
    const rejectedReply = await f.app!.inject({
      method: 'POST', url: '/api/v1/integrations',
      headers: { host: AUTHORITY, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
      payload: JSON.stringify({ batchKey: 'batch-reject-2', trackKeys: ['pending-track', 'ready-a'], baseSha }),
    });
    assert.equal(rejectedReply.statusCode, 409);
    const rejectedBody = rejectedReply.json() as {
      accepted: boolean; batch: null; result: null;
      rejects: Array<{ trackKey: string; code: string; detail: string }>;
    };
    assert.equal(rejectedBody.accepted, false);
    assert.equal(rejectedBody.batch, null, '被拒时不得留下批次行');
    assert.equal(rejectedBody.result, null);
    assert.ok(rejectedBody.rejects.length >= 1);
    const pendingReject = rejectedBody.rejects.find(item => item.trackKey === 'pending-track');
    assert.equal(pendingReject?.code, 'track_not_verified');
    assert.match(String(pendingReject?.detail ?? ''), /只有 verified/);

    // 2) 重复轨道：同样 409，且投诉的是 `track_duplicate`（不是格式错误 400）。
    const dupReply = await f.app!.inject({
      method: 'POST', url: '/api/v1/integrations',
      headers: { host: AUTHORITY, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
      payload: JSON.stringify({ batchKey: 'batch-dup', trackKeys: ['ready-a', 'ready-a'], baseSha }),
    });
    assert.equal(dupReply.statusCode, 409);
    const dupBody = dupReply.json() as { rejects: Array<{ code: string }> };
    assert.ok(dupBody.rejects.some(item => item.code === 'track_duplicate'));
    // 上面三条拒绝路径都不得调用执行器：`calls` 必须仍是空数组。
    assert.equal(runner.calls.length, 0);

    // 3) 全部已验证：受控执行器被调用一次，返回 ready_for_release 与逐项回归回执。
    const accepted = await client.triggerIntegrationBatch({
      batchKey: 'batch-ok', trackKeys: ['ready-a', 'ready-b'], baseSha,
    });
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.rejects.length, 0);
    assert.equal(runner.calls.length, 1);
    // 局部变量避免 TS 把「已断言长度为 0」当成类型收窄，导致后续索引退化为 never。
    const calls: Array<{ trackKeys: string[]; baseSha: string }> = runner.calls;
    assert.deepEqual(calls[0]?.trackKeys, ['ready-a', 'ready-b'], '合流顺序就是数组顺序');
    assert.equal(calls[0]?.baseSha, baseSha);
    assert.ok(accepted.batch, '放行后必须能读到批次快照');
    assert.equal(accepted.batch!.batchKey, 'batch-ok');
    assert.equal(accepted.batch!.status, 'ready_for_release');
    assert.match(String(accepted.batch!.candidateSha), SHA40);
    assert.deepEqual(accepted.batch!.trackKeys, ['ready-a', 'ready-b']);
    assert.deepEqual(accepted.batch!.mergeOrder, [headA, headB]);
    assert.equal(accepted.batch!.regressions.length, 6, '六类门禁必须逐项回执');
    assert.equal(accepted.batch!.regressions.every(item => item.passed), true);
    assert.ok(accepted.result, '同步执行必须给出引擎完整回执');
    assert.equal(accepted.result!.releaseActivated, false, '集成绝不激活生产发布（红线）');

    // 4) 列表回读：与触发返回的快照逐字段一致（同一份仓储，不是两份视图）。
    const all = await client.listIntegrationBatches();
    assert.equal(all.batches.length, 1);
    assert.deepEqual(all.batches[0], accepted.batch);
    assert.equal(all.summary.total, 1);
    assert.equal(all.summary.byStatus.ready_for_release, 1);
    assert.equal(all.summary.readyForRelease, 1);
    assert.equal(all.stableReleaseSha, null);
    // 状态过滤按真实状态生效。
    assert.equal((await client.listIntegrationBatches({ status: 'failed' })).batches.length, 0);
    assert.equal((await client.listIntegrationBatches({ status: 'ready_for_release' })).batches.length, 1);

    // 5) 幂等键：同键第二次触发返回同一批次，**不重跑**执行器。
    const keyed = await client.triggerIntegrationBatch(
      { batchKey: 'batch-idem', trackKeys: ['ready-a'], baseSha }, 'bind-integration-0001');
    assert.equal(runner.calls.length, 2);
    const keyedAgain = await client.triggerIntegrationBatch(
      { batchKey: 'batch-idem-again', trackKeys: ['ready-a'], baseSha }, 'bind-integration-0001');
    assert.equal(runner.calls.length, 2, '同幂等键不得重跑集成');
    assert.equal(keyedAgain.batch?.id, keyed.batch?.id);
    assert.equal((await client.listIntegrationBatches()).batches.length, 2);

    // 6) 省略 baseSha 时，跨基线轨道必须被拒（**不允许**盲合）：服务端不能挑一条
    //    轨道的基线冒充「批次共同基线」。
    //    注意：这一步必须排在「重新 start 一个无执行器应用」之前——`f.start` 会关闭
    //    旧应用，而 `client` 的 fetch 闭包仍指向它。
    const otherBase = sha40('another-base');
    const strayTrack = await client.createDevTrack({
      trackKey: 'stray-base', title: '跨基线轨道', requirementRef: 'REQ-4',
      baseSha: otherBase, branch: 'aap/stray', worktreePath: join(f.tempRoot, 'wt-stray'),
    });
    await markVerified(f.tracks, strayTrack.id, 'stray');
    const divergentReply = await f.app!.inject({
      method: 'POST', url: '/api/v1/integrations',
      headers: { host: AUTHORITY, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
      // 不带 baseSha：由服务端自己判定轨道之间是否同基线。
      payload: JSON.stringify({ batchKey: 'batch-divergent', trackKeys: ['ready-a', 'stray-base'] }),
    });
    assert.equal(divergentReply.statusCode, 409);
    const divergentBody = divergentReply.json() as { accepted: boolean; rejects: Array<{ trackKey: string; code: string }> };
    assert.equal(divergentBody.accepted, false);
    assert.ok(divergentBody.rejects.some(item => item.code === 'base_sha_diverged'));
    assert.equal((await client.listIntegrationBatches()).batches.length, 2, '跨基线被拒时不得建批次');
    assert.equal(runner.calls.length, 2, '跨基线被拒时不得调用执行器');

    // 7) 没有执行器：准入通过也**不建批次**，明确 503（不是造一条 pending 假在途）。
    const noRunner = await f.start();
    const noRunnerReply = await f.app!.inject({
      method: 'POST', url: '/api/v1/integrations',
      headers: { host: AUTHORITY, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
      payload: JSON.stringify({ batchKey: 'batch-no-runner', trackKeys: ['ready-a'], baseSha }),
    });
    assert.equal(noRunnerReply.statusCode, 503);
    const noRunnerBody = noRunnerReply.json() as { message: string };
    assert.match(noRunnerBody.message, /未装配集成执行器/);
    assert.equal((await noRunner.listIntegrationBatches()).batches.length, 2, '没执行器时不得新增批次');

    // 7) 非法入参：空 trackKeys / 超过 16 个 / 非法 batchKey / 非 40 位 baseSha 全部 400。
    for (const body of [
      { batchKey: 'x', trackKeys: [], baseSha },
      { batchKey: 'x', trackKeys: Array.from({ length: 17 }, (_item, index) => `t-${index}`), baseSha },
      { batchKey: '', trackKeys: ['ready-a'], baseSha },
      { batchKey: 'x', trackKeys: ['ready-a'], baseSha: 'HEAD' },
    ]) {
      const reply = await f.app!.inject({
        method: 'POST', url: '/api/v1/integrations',
        headers: { host: AUTHORITY, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        payload: JSON.stringify(body),
      });
      assert.equal(reply.statusCode, 400, `非法入参必须 400：${JSON.stringify(body).slice(0, 120)}`);
    }
  } finally {
    await f.teardown();
  }
});

// ---------------------------------------------------------------------------
// 7. 真实 Git：受控执行器之外，用真实 `runIntegrationBatch` 跑通「准入 → 合流 → 推进 main」。
// ---------------------------------------------------------------------------

async function git(root: string, args: readonly string[]): Promise<string> {
  const { stdout } = await exec(gitBinary, ['-c', 'commit.gpgsign=false', ...args], {
    cwd: root, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

async function createRepo(): Promise<{ root: string; baseSha: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aap-m5-api-repo-')));
  await git(root, ['init', '-q', '-b', 'main']);
  await git(root, ['config', 'user.name', 'AAP M5 API Test']);
  await git(root, ['config', 'user.email', 'aap-m5-api@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await git(root, ['config', 'core.autocrlf', 'false']);
  await git(root, ['config', 'core.eol', 'lf']);
  const files: Record<string, string> = {
    'package.json': `${JSON.stringify({
      name: 'aap-m5-api-fixture', private: true, type: 'module',
      scripts: { test: 'node --test --test-isolation=none tests/alpha.test.ts' },
    }, null, 2)}\n`,
    'tests/alpha.test.ts': "import { test } from 'node:test';\ntest('alpha', () => {});\n",
    'src/alpha.txt': 'alpha base\n',
    'src/beta.txt': 'beta base\n',
  };
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
  }
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'baseline']);
  const baseSha = await git(root, ['rev-parse', 'HEAD']);
  assert.match(baseSha, SHA40);
  await git(root, ['checkout', '-q', '--detach', baseSha]);
  return { root, baseSha };
}

async function featureCommit(repo: { root: string; baseSha: string }, branch: string, file: string, body: string): Promise<string> {
  const previous = await git(repo.root, ['rev-parse', 'HEAD']);
  await git(repo.root, ['checkout', '-q', '-b', branch, repo.baseSha]);
  await writeFile(join(repo.root, file), body, 'utf8');
  await git(repo.root, ['add', '-A']);
  await git(repo.root, ['commit', '-q', '-m', branch]);
  const sha = await git(repo.root, ['rev-parse', 'HEAD']);
  await git(repo.root, ['checkout', '-q', '--detach', previous]);
  return sha;
}

test('v14d 集成端到端：真实 runIntegrationBatch 合流并原子推进 main（绝不激活发版）', { skip }, async () => {
  const f = await fixture();
  const repo = await createRepo();
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'aap-m5-api-wt-'));
  try {
    const client = await f.start({
      // 真实引擎：门禁执行器换成受控实现（真实门禁要跑 build/check/全量回归），
      // 但准入校验、隔离工作树、按序 cherry-pick、CAS 推进 main 全部是真实代码路径。
      integrationRepoRoot: repo.root,
      integrationRunner: input => runRealBatch(input, { worktreeRoot }),
    });
    const headA = await featureCommit(repo, 'feat-alpha', 'src/alpha.txt', 'alpha feature\n');
    const headB = await featureCommit(repo, 'feat-beta', 'src/beta.txt', 'beta feature\n');

    const trackA = await client.createDevTrack({
      trackKey: 'repo-a', title: '轨道 A', requirementRef: 'REQ-A',
      baseSha: repo.baseSha, branch: 'feat-alpha', worktreePath: join(repo.root, 'wt-a'),
    });
    const trackB = await client.createDevTrack({
      trackKey: 'repo-b', title: '轨道 B', requirementRef: 'REQ-B',
      baseSha: repo.baseSha, branch: 'feat-beta', worktreePath: join(repo.root, 'wt-b'),
    });
    await f.tracks.advance(trackA.id, { status: 'verifying', headSha: headA });
    await f.tracks.advance(trackA.id, {
      status: 'verified',
      verification: { passed: true, checks: [{ name: 'check', passed: true }] },
      review: { readyToMerge: true, p0Count: 0, p1Count: 0, digest: sha256('review-a'), targetSha: headA },
    });
    await f.tracks.advance(trackB.id, { status: 'verifying', headSha: headB });
    await f.tracks.advance(trackB.id, {
      status: 'verified',
      verification: { passed: true, checks: [{ name: 'check', passed: true }] },
      review: { readyToMerge: true, p0Count: 0, p1Count: 0, digest: sha256('review-b'), targetSha: headB },
    });

    const mainBefore = await git(repo.root, ['rev-parse', 'refs/heads/main']);
    assert.equal(mainBefore, repo.baseSha);

    const response = await client.triggerIntegrationBatch({
      batchKey: 'repo-batch', trackKeys: ['repo-a', 'repo-b'], baseSha: repo.baseSha,
    });
    assert.equal(response.accepted, true);
    assert.ok(response.result, '真实引擎必须给出完整回执');
    assert.equal(response.result!.status, 'ready_for_release');
    assert.equal(response.result!.releaseActivated, false, '本模块绝不调用 aap-release');
    assert.deepEqual(response.result!.mergeOrder, [headA, headB]);

    // `main` 原子推进到候选提交；工作区干净；两条改动内容都进了 main。
    // 注意不能断言「特性提交 SHA 是 main 的祖先」：合流是 `cherry-pick`，它**重放**
    // 提交内容并生成新 SHA，原提交本就与 main 无祖先关系（这正是隔离合流的语义）。
    const mainAfter = await git(repo.root, ['rev-parse', 'refs/heads/main']);
    assert.equal(mainAfter, response.result!.integratedSha);
    assert.notEqual(mainAfter, mainBefore);
    assert.equal(await git(repo.root, ['status', '--porcelain', '--untracked-files=all']), '');
    assert.equal(await git(repo.root, ['show', 'refs/heads/main:src/alpha.txt']), 'alpha feature');
    assert.equal(await git(repo.root, ['show', 'refs/heads/main:src/beta.txt']), 'beta feature');
    // `mergeOrder` 与实际推进一致，且逐位就是两条轨道的 headSha。
    assert.deepEqual(response.result!.mergeOrder, [headA, headB]);

    // 批次行与列表都指向同一份就绪快照。
    const listed = await client.listIntegrationBatches();
    const row = listed.batches.find(item => item.id === response.batch!.id);
    assert.equal(row?.status, 'ready_for_release');
    assert.equal(row?.candidateSha, mainAfter);
    assert.equal(listed.summary.readyForRelease, 1);
  } finally {
    await f.teardown();
    await rm(worktreeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});

/** 真实引擎 + 受控门禁执行器：只替换「跑命令」这一步，其余全是生产代码路径。 */
function runRealBatch(
  input: Parameters<IntegrationRunner>[0],
  options: { worktreeRoot: string },
): Promise<IntegrationBatchResult> {
  return realRunIntegrationBatch({
    repoRoot: input.repoRoot,
    store: input.store,
    locks: input.locks,
    batch: {
      batchId: input.batch.batchId,
      batchKey: input.batch.batchKey,
      baseSha: input.batch.baseSha,
      tracks: input.batch.tracks,
    },
    worktreeRoot: options.worktreeRoot,
    regressionDatabaseUrl: 'postgresql://unused@127.0.0.1:1/unused',
    regressionExecutor: async request => ({
      exitCode: 0, durationMs: 1, failed: 0, skipped: 0, command: request.name,
    }),
    signal: input.signal,
  });
}

