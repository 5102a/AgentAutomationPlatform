import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { createClient } from '@aap/sdk';
import { createApi } from '../src/server/http.ts';
import {
  readDatabasePool, readPgMaxConnections, readObservability,
} from '../src/server/observability.ts';
import {
  asUigReleaseInfo, defaultUigActiveFile, hostRootOf, readUigReleaseInfo,
} from '../src/server/release-info.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks } from '../src/postgres/tasks.ts';
import { buildPreviewEnv } from '../src/orchestration/track-preview.ts';
import { activateUigRelease, packUigRelease, releasesRoot } from '../scripts/aap-release.mjs';

/**
 * M6 Phase 0：全屏可视化大盘前置的两处**只读**后端投影。
 *
 * 全程只造真正会被读到的那部分：
 * - 连接池遥测取自**真实 `pg.Pool`**（真实 PostgreSQL、真实计数 getter、真实
 *   `SHOW max_connections`），不是拼出来的数字。唯一「假」的输入是那条打不着的连接串，
 *   因为它要制造的正是「遥测读取失败」——此时整个投影仍必须 200。
 * - UIG 指针用**真实的 `scripts/aap-release.mjs`** 打包并激活，再经 HTTP 读回投影：
 *   字段名与真实写盘结构逐字一致，不靠手抄的假 JSON。
 *
 * 两处都要求 100% 向后兼容：未注入池时 `databasePool` 整体省略、指针缺失时 `uig` 为
 * null，既有字段（`release` / `tasks` / `roadmap` / `workOrders` / `latestFailure`）不动。
 */

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';
const PORT = 8797;
const AUTHORITY = `127.0.0.1:${PORT}`;

const sha256 = (seed: string) => createHash('sha256').update(seed).digest('hex');
const sha40 = (seed: string) => createHash('sha1').update(seed).digest('hex');

/**
 * 平台无关的绝对路径夹具。
 *
 * `defaultUigActiveFile` 只接受**真正绝对**的路径；POSIX 风格字面量在 Windows 上会被
 * `isAbsolute('\\tmp\\x')` 判为 false，于是断言测的就不是想测的分支了。
 */
const tmpAbs = (name: string) => join(tmpdir(), 'aap-m6-abs', name);

/** 隔离 schema + 迁移好的池；结束 `DROP SCHEMA … CASCADE`，绝不触碰 `public`。 */
async function withSchema(
  run: (context: { pool: pg.Pool; tasks: PgTasks }) => Promise<void>,
): Promise<void> {
  assert.ok(url, '需要 AAP_TEST_DATABASE_URL');
  const schema = `aap_m6_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 4 });
  try {
    await migrate(pool);
    await run({ pool, tasks: new PgTasks(pool) });
  } finally {
    await pool.end().catch(() => undefined);
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
}

async function makeUiDir(): Promise<string> {
  const uiDir = await mkdtemp(join(tmpdir(), 'aap-m6-ui-'));
  await writeFile(join(uiDir, 'index.html'), '<!doctype html><title>M6</title>\n', 'utf8');
  return uiDir;
}

/** 把 `app.inject` 包成 `fetch`，让真实 `@aap/sdk` 客户端走完整 HTTP 栈。 */
function adapter(app: Awaited<ReturnType<typeof createApi>>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const target = input instanceof Request ? input.url : String(input);
    const parsed = new URL(target);
    const reply = await app.inject({
      method: (init?.method ?? 'GET') as 'GET',
      url: parsed.pathname + parsed.search,
      headers: { host: AUTHORITY, ...(init?.headers as Record<string, string> | undefined) },
      ...(init?.body === undefined ? {} : { payload: String(init.body) }),
    });
    return new Response(reply.body, {
      status: reply.statusCode,
      headers: reply.headers as Record<string, string>,
    });
  }) as typeof fetch;
}

function sdkClient(app: Awaited<ReturnType<typeof createApi>>) {
  return createClient({ baseUrl: `http://${AUTHORITY}`, fetch: adapter(app) });
}

/** 一条必然连不上的回环连接串：只用于制造「遥测读取失败」这一条故障路径。 */
const DEAD_URL = 'postgresql://u:p@127.0.0.1:1/db';

// ---------------------------------------------------------------------------
// 1. 连接池遥测：纯函数、缓存与失败路径。
// ---------------------------------------------------------------------------

test('M6 readDatabasePool：未注入池时返回 undefined（该字段整体省略）', async () => {
  assert.equal(await readDatabasePool(null), undefined);
});

test('M6 readPgMaxConnections：连不上时返回 null 而不是抛错或产生未处理 rejection', async () => {
  const dead = new pg.Pool({ connectionString: DEAD_URL, max: 1, connectionTimeoutMillis: 300 });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    // 超时被刻意压到比 TCP 建连还短：走「截止时间先到、连接随后才失败」那条最危险的
    // 时序——底层 rejection 必须被接住，否则会变成未处理 rejection 把进程带崩。
    assert.equal(await readPgMaxConnections(dead, { timeoutMs: 5 }), null);
    assert.equal(await readPgMaxConnections(dead, { timeoutMs: 2000 }), null);
    // 给它足够时间让迟到的失败落地，再断言没有逃逸出来。
    await new Promise(done => setTimeout(done, 500));
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await dead.end().catch(() => undefined);
  }
  assert.deepEqual(unhandled, []);
});

test('M6 defaultUigActiveFile：显式路径优先，发行根上推到可写宿主根', () => {
  const explicit = join(tmpAbs('host'), '.local', 'releases', 'uig-active.json');
  assert.equal(defaultUigActiveFile({ AAP_UIG_ACTIVE_FILE: explicit }, tmpAbs('elsewhere')), explicit);
  // 相对路径与空串都不算显式配置：必须回退，绝不把相对路径解析成两个不同的文件。
  assert.equal(defaultUigActiveFile({ AAP_UIG_ACTIVE_FILE: 'relative.json' }, tmpAbs('x')),
    join(tmpAbs('x'), '.local', 'releases', 'uig-active.json'));
  assert.equal(defaultUigActiveFile({ AAP_UIG_ACTIVE_FILE: '   ' }, tmpAbs('y')),
    join(tmpAbs('y'), '.local', 'releases', 'uig-active.json'));
  // 发行模式：AAP_RELEASE_ROOT 是不可变目录，可写 .local 在宿主三层之上。
  const host = tmpAbs('host');
  assert.equal(hostRootOf(join(host, '.local', 'releases', sha40('r')), tmpAbs('ignored')), host);
  assert.equal(defaultUigActiveFile({ AAP_RELEASE_ROOT: join(host, '.local', 'releases', sha40('r')) },
    tmpAbs('ignored')), join(host, '.local', 'releases', 'uig-active.json'));
  // 不是「…/.local/releases/<段>」的形态一律不猜测。
  assert.equal(hostRootOf(join(host, 'some-release'), tmpAbs('cwd')), tmpAbs('cwd'));
  assert.equal(hostRootOf(join(host, '.local', 'releases'), tmpAbs('cwd')), tmpAbs('cwd'));
  assert.equal(hostRootOf('relative/releases/x', tmpAbs('cwd')), tmpAbs('cwd'));
  assert.equal(hostRootOf(undefined, tmpAbs('cwd')), tmpAbs('cwd'));
});

test('M6 asUigReleaseInfo：逐字映射真实指针字段，非法形状一律 null', () => {
  const bundle = sha256('uig-a');
  const previous = sha256('uig-b');
  assert.deepEqual(
    asUigReleaseInfo({ version: 1, bundleSha256: bundle, sourceSha: sha40('src'),
      previousBundleSha256: previous, activatedAt: '2026-11-22T13:33:45.327Z' }),
    { bundleSha256: bundle, previousBundleSha256: previous, sourceSha: sha40('src'),
      activatedAt: '2026-11-22T13:33:45.327Z' },
  );
  // 指针里缺省或为 null 的项如实为 null，绝不补默认值。
  assert.deepEqual(asUigReleaseInfo({ version: 1, bundleSha256: bundle }), {
    bundleSha256: bundle, previousBundleSha256: null, sourceSha: null, activatedAt: null,
  });
  for (const bad of [
    null, [], {}, 'x', { version: 2, bundleSha256: bundle },
    { version: 1, bundleSha256: bundle.toUpperCase() },
    { version: 1, bundleSha256: bundle.slice(0, 63) },
    { version: 1, bundleSha256: bundle, previousBundleSha256: 'nope' },
    { version: 1, bundleSha256: bundle, sourceSha: 'not-a-sha' },
    { version: 1, bundleSha256: bundle, activatedAt: 12 },
  ]) {
    assert.equal(asUigReleaseInfo(bad), null, JSON.stringify(bad));
  }
});

test('M6 readUigReleaseInfo：文件不存在或不是合法 JSON 时返回 null', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-m6-uig-'));
  try {
    assert.equal(await readUigReleaseInfo(join(dir, 'missing.json')), null);
    const broken = join(dir, 'broken.json');
    await writeFile(broken, '{ not json', 'utf8');
    assert.equal(await readUigReleaseInfo(broken), null);
    const wrongShape = join(dir, 'wrong.json');
    await writeFile(wrongShape, JSON.stringify({ version: 1, bundleSha256: 'x' }), 'utf8');
    assert.equal(await readUigReleaseInfo(wrongShape), null);
    // 目录本身（读文件会失败）同样不得抛错。
    assert.equal(await readUigReleaseInfo(dir), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('M6 buildPreviewEnv：预览实例使用自己的 UIG 指针，绝不继承宿主生产通道', () => {
  const hostPointer = join(tmpAbs('host'), '.local', 'releases', 'uig-active.json');
  const env = buildPreviewEnv(
    { AAP_UIG_ACTIVE_FILE: hostPointer, KEEP: 'yes' },
    { databaseUrl: 'postgresql://u:p@127.0.0.1:5432/db', port: 18999,
      artifactDir: tmpAbs('preview-artifacts'), schema: 'aap_preview_abcd', pluginsDir: null },
  );
  assert.equal(env.AAP_UIG_ACTIVE_FILE, join(tmpAbs('preview-artifacts'), 'uig-active.json'));
  assert.notEqual(env.AAP_UIG_ACTIVE_FILE, hostPointer);
  assert.equal(env.KEEP, 'yes');
  // 显式注入仍可覆盖（预览自己的夹具目录），这是有意留出的唯一入口。
  const injected = buildPreviewEnv({}, {
    databaseUrl: null, port: 1, artifactDir: tmpAbs('x'), schema: 'aap_preview_abcd', pluginsDir: null,
    extra: { AAP_UIG_ACTIVE_FILE: join(tmpAbs('fixture'), 'uig-active.json') },
  });
  assert.equal(injected.AAP_UIG_ACTIVE_FILE, join(tmpAbs('fixture'), 'uig-active.json'));
});

// ---------------------------------------------------------------------------
// 2. /observability：真实 PostgreSQL + 真实 HTTP 路由 + 真实 SDK 客户端。
// ---------------------------------------------------------------------------

test('M6 /observability：注入真实池时追加 databasePool，且不改变既有投影', { skip }, async () => {
  await withSchema(async ({ pool, tasks }) => {
    // 造一点真实状态，证明既有字段仍然照常工作（直接走仓储，不经 HTTP 写入口）。
    const inserted = await tasks.submit(randomUUID(), {
      title: 'M6 占位任务', input: { lines: ['{"a":1}'] },
    }, {
      key: 'm6-fixture', deliveryStep: 'report',
      steps: [{ key: 'report', capability: 'jsonl.summary', needs: [] }],
    } as never);
    assert.equal(inserted.created, true);

    const previousRelease = process.env.AAP_RELEASE_SHA;
    process.env.AAP_RELEASE_SHA = 'b'.repeat(40);
    const uiDir = await makeUiDir();
    try {
      // ① 未注入池：字段整体省略（旧版消费方零感知）。
      const legacy = await createApi(tasks, null, { port: PORT, artifactDir: uiDir, uiDir });
      try {
        const reply = await legacy.inject({ method: 'GET', url: '/api/v1/observability',
          headers: { host: AUTHORITY } });
        assert.equal(reply.statusCode, 200);
        const body = JSON.parse(reply.body) as Record<string, unknown>;
        assert.equal('databasePool' in body, false, '未注入池时不得出现 databasePool');
        assert.equal(typeof body.generatedAt, 'string');
        assert.equal((body.tasks as { total: number }).total, 1);
      } finally {
        await legacy.close();
      }

      // ② 注入真实池：四个计数来自 pg.Pool 的实时 getter，实例上限来自真实 SHOW。
      const app = await createApi(tasks, null, {
        port: PORT, artifactDir: uiDir, uiDir, observabilityPool: pool,
      });
      try {
        const reply = await app.inject({ method: 'GET', url: '/api/v1/observability',
          headers: { host: AUTHORITY } });
        assert.equal(reply.statusCode, 200);
        assert.equal(reply.headers['cache-control'], 'no-store');
        const body = JSON.parse(reply.body) as {
          databasePool: {
            totalCount: number; idleCount: number; waitingCount: number;
            poolMax: number; pgMaxConnections: number | null;
          };
          tasks: { total: number };
          roadmap: unknown[];
          workOrders: unknown[];
          latestFailure: unknown;
        };
        const view = body.databasePool;
        assert.ok(view, '注入池后必须出现 databasePool');
        // 字段集合恰好是契约里的五个，不多不少。
        assert.deepEqual(Object.keys(view).sort(),
          ['idleCount', 'pgMaxConnections', 'poolMax', 'totalCount', 'waitingCount']);
        assert.equal(view.poolMax, 4, 'poolMax 必须等于该池真实上限');
        assert.ok(view.totalCount >= 1, '投影自己用过的连接必须计入 totalCount');
        assert.ok(view.idleCount >= 0 && view.idleCount <= view.totalCount);
        assert.equal(view.waitingCount, 0);
        // 实例上限必须与数据库自己报告的 max_connections 一致（同一条真实来源）。
        const { rows: [truth] } = await pool.query<{ max_connections: string }>('SHOW max_connections');
        assert.equal(view.pgMaxConnections, Number(truth.max_connections));
        // 既有字段逐字段不变。
        assert.equal(body.tasks.total, 1);
        assert.equal(body.roadmap.length, 8);
        assert.deepEqual(body.workOrders, []);
        assert.equal(body.latestFailure, null);

        // ③ SDK 客户端读到同一份投影：类型投影与 HTTP 投影在同一条链路上验证。
        const viaSdk = await sdkClient(app).getObservability();
        assert.deepEqual(viaSdk.databasePool, view);
        assert.equal(viaSdk.tasks.total, 1);
      } finally {
        await app.close();
      }
    } finally {
      await rm(uiDir, { recursive: true, force: true }).catch(() => undefined);
      if (previousRelease === undefined) delete process.env.AAP_RELEASE_SHA;
      else process.env.AAP_RELEASE_SHA = previousRelease;
    }
  });
});

test('M6 /observability：池读不到实例上限时 pgMaxConnections 为 null，其余字段照常返回', {
  skip,
}, async () => {
  await withSchema(async ({ tasks }) => {
    const dead = new pg.Pool({ connectionString: DEAD_URL, max: 2, connectionTimeoutMillis: 300 });
    const uiDir = await makeUiDir();
    const app = await createApi(tasks, null, {
      port: PORT, artifactDir: uiDir, uiDir, observabilityPool: dead,
    });
    try {
      const reply = await app.inject({ method: 'GET', url: '/api/v1/observability',
        headers: { host: AUTHORITY } });
      assert.equal(reply.statusCode, 200, '遥测读取失败不得让 /observability 变 500');
      const body = JSON.parse(reply.body) as {
        databasePool: { poolMax: number; pgMaxConnections: number | null };
        tasks: { total: number };
      };
      // 池自己的计数与上限仍如实给出；只有读不到的实例上限为 null。
      assert.equal(body.databasePool.poolMax, 2);
      assert.equal(body.databasePool.pgMaxConnections, null);
      assert.equal(body.tasks.total, 0);
    } finally {
      await app.close();
      await dead.end().catch(() => undefined);
      await rm(uiDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

test('M6 readObservability：池遥测失败不影响任务/路线图/失败摘要三块既有投影', { skip }, async () => {
  await withSchema(async ({ tasks }) => {
    const dead = new pg.Pool({ connectionString: DEAD_URL, max: 2, connectionTimeoutMillis: 300 });
    try {
      const snapshot = await readObservability(tasks.pool, { pool: dead });
      assert.equal(snapshot.databasePool?.pgMaxConnections, null);
      assert.equal(snapshot.databasePool?.poolMax, 2);
      assert.equal(snapshot.tasks.total, 0);
      assert.equal(snapshot.roadmap.length, 8);
      assert.equal(snapshot.latestFailure, null);
      // 不注入池时该字段必须整个消失（不是 null）：旧版消费方对形状零感知。
      const withoutPool = await readObservability(tasks.pool);
      assert.equal('databasePool' in withoutPool, false);
    } finally {
      await dead.end().catch(() => undefined);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. /version：独立 UIG 通道指针（用真实发行脚本写盘，再读 HTTP）。
// ---------------------------------------------------------------------------

const gitBin = process.env.AAP_RSI_GIT ?? '';
const pythonwBin = process.env.AAP_RSI_PYTHONW ?? '';
const gitReady = gitBin !== '' && (process.platform !== 'win32' || pythonwBin !== '');
const skipGit = gitReady
  ? false
  : 'Set AAP_RSI_GIT（Windows 另需 AAP_RSI_PYTHONW）to absolute executables';

/**
 * 独立 UIG 打包的来源目录：只需一棵 `dist/uig/` 树。非 Git 目录不锚定 SHA，
 * 打包只做普通文件校验，因此不必为夹具建临时仓库。
 */
async function fixtureCheckout(
  root: string, name: string, files: Record<string, string>,
): Promise<string> {
  const dir = join(root, name);
  for (const [rel, text] of Object.entries(files)) {
    const target = join(dir, ...rel.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, 'utf8');
  }
  return dir;
}

/**
 * 临时发行根需要可信启动器：`packUigRelease` 的 Git 探测在 Windows 上一律经
 * `scripts/windows.pyw` 启动（与 `release-uig-track.test.ts` 同一前置）。从仓库原样
 * 复制一份，让临时根具备与线上相同的启动链。
 */
async function seedLauncher(root: string): Promise<void> {
  if (process.platform !== 'win32') return;
  const target = join(root, 'scripts', 'windows.pyw');
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, await readFile(new URL('../scripts/windows.pyw', import.meta.url), 'utf8'));
}

test('M6 /version：uig 字段逐字映射真实 uig-active.json，且既有 release 保持不变', {
  skip: skip || skipGit,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-m6-release-'));
  const uiDir = await makeUiDir();
  try {
    // 真实发行链：打包两份独立 UIG，先激活第一份再激活第二份，
    // 于是第二份的 `previousBundleSha256` 就是第一份（回滚目标），而不是 null。
    await seedLauncher(root);
    const first = await packUigRelease({
      root, source: await fixtureCheckout(root, 'uig-v1', { 'dist/uig/index.html': 'v1\n' }),
    });
    const second = await packUigRelease({
      root, source: await fixtureCheckout(root, 'uig-v2', {
        'dist/uig/index.html': 'v2\n', 'dist/uig/assets/app.js': 'console.log(1);\n',
      }),
    });
    await activateUigRelease({ root, bundleSha256: first.bundleSha256 });
    const pointer = await activateUigRelease({ root, bundleSha256: second.bundleSha256 });
    const activeFile = join(releasesRoot(root), 'uig-active.json');

    await withSchema(async ({ tasks }) => {
      const previousRelease = process.env.AAP_RELEASE_SHA;
      process.env.AAP_RELEASE_SHA = 'c'.repeat(40);
      try {
        const app = await createApi(tasks, null, {
          port: PORT, artifactDir: uiDir, uiDir, uigActiveFile: activeFile,
        });
        try {
          const reply = await app.inject({ method: 'GET', url: '/api/v1/version',
            headers: { host: AUTHORITY } });
          assert.equal(reply.statusCode, 200);
          assert.equal(reply.headers['cache-control'], 'no-store');
          const body = JSON.parse(reply.body) as {
            release: string | null;
            uig: {
              bundleSha256: string; previousBundleSha256: string | null;
              sourceSha: string | null; activatedAt: string | null;
            } | null;
          };
          // 既有字段保持不变。
          assert.equal(body.release, 'c'.repeat(40));
          // 新增字段与真实写盘指针逐字一致（不是手抄的假 JSON）。
          assert.deepEqual(body.uig, {
            bundleSha256: pointer.bundleSha256,
            previousBundleSha256: pointer.previousBundleSha256,
            sourceSha: pointer.sourceSha,
            activatedAt: pointer.activatedAt,
          });
          assert.equal(body.uig?.bundleSha256, second.bundleSha256);
          assert.equal(body.uig?.previousBundleSha256, first.bundleSha256);
          // 未指定 --sha 打包：来源未锚定，如实为 null，不伪造。
          assert.equal(body.uig?.sourceSha, null);
          // 激活时刻是真实时间戳，不是空串。
          assert.ok(typeof body.uig?.activatedAt === 'string' && body.uig.activatedAt.length > 0);

          // SDK 客户端读到同一份投影，且旧方法签名与返回形状不变。
          const viaSdk = await sdkClient(app).getRelease();
          assert.deepEqual(viaSdk, body);
        } finally {
          await app.close();
        }
      } finally {
        if (previousRelease === undefined) delete process.env.AAP_RELEASE_SHA;
        else process.env.AAP_RELEASE_SHA = previousRelease;
      }

      // 指针缺失：平稳返回 null，绝不 500；既有 release 仍照常。
      const missing = await createApi(tasks, null, {
        port: PORT, artifactDir: uiDir, uiDir,
        uigActiveFile: join(root, 'nope', 'uig-active.json'),
      });
      try {
        const reply = await missing.inject({ method: 'GET', url: '/api/v1/version',
          headers: { host: AUTHORITY } });
        assert.equal(reply.statusCode, 200, '指针缺失不得让 /version 变 500');
        const body = JSON.parse(reply.body) as { release: string | null; uig: unknown };
        assert.equal('release' in body, true);
        assert.equal(body.uig, null);
      } finally {
        await missing.close();
      }
    });
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
    await rm(uiDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
