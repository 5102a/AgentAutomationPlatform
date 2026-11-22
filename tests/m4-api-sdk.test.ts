import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import pg from 'pg';
import { localBackend, type JsonObject } from '@aap/core';
import { ApiError, createClient } from '@aap/sdk';
import { PgSharedContext } from '../src/postgres/context.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks } from '../src/postgres/tasks.ts';
import { PgTraceTree } from '../src/postgres/trace-tree.ts';
import { PgWorkerRegistry } from '../src/postgres/workers.ts';
import { loadPluginsForStartup, startWorkerPool, type StartupPlugins } from '../src/server/main.ts';
import { createApi } from '../src/server/http.ts';
import {
  domainPluginSha256Bytes,
} from '../src/plugins/registry.ts';
import {
  activateRelease, releasesRoot, rollbackRelease, verifyRelease,
} from '../scripts/aap-release.mjs';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';
const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const pythonw = (process.env.AAP_RSI_PYTHONW ?? '').trim();
// 插件在 Windows 上统一经 `scripts/windows.pyw` 启动，必须显式给出绝对 pythonw。
const pluginSkip = windowsSkip();

function windowsSkip(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  if (pythonw === '' || !pythonw.endsWith('pythonw.exe')) {
    return 'Windows 需要 AAP_RSI_PYTHONW 指向绝对 pythonw.exe（插件沙箱统一经 scripts/windows.pyw 启动）';
  }
  return undefined;
}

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
  readonly plugins: StartupPlugins;
  app: Awaited<ReturnType<typeof createApi>> | null;
  runtime: Awaited<ReturnType<typeof startWorkerPool>> | null;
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
  // 插件与 api / worker 走同一条装配路径：目录不存在时为空，存在时按真实清单加载。
  const plugins = await loadPluginsForStartup(join(repoRoot, 'plugins'), { artifactDir });
  const f: Fixture = {
    schema, admin, pool, tasks,
    workers: new PgWorkerRegistry(pool),
    traceTree: new PgTraceTree(pool),
    tempRoot, artifactDir, plugins,
    app: null,
    runtime: null,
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
            plugins: f.plugins.registry,
            optimizerPool: pool,
          }),
        workflows: f.plugins.workflows.workflows.map(item => ({
          title: item.title, inputSchema: item.inputSchema, flow: item.flow, accepts: item.accepts,
        })),
      });
      f.app = app;
      const client = createClient({
        baseUrl: `http://${AUTHORITY}`,
        fetch: injectFetch(app, AUTHORITY),
      });
      return client;
    },
    async teardown() {
      if (f.runtime) {
        f.runtime.forceStop();
        await f.runtime.done.catch(() => undefined);
      }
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

async function disposeTmp(folder: string, prefix: string): Promise<void> {
  const base = await realpath(tmpdir());
  const actual = await realpath(folder).catch(() => null);
  if (actual === null) return;
  const inside = actual !== base && actual.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
  if (!inside || !basename(actual).startsWith(prefix)) {
    throw new Error(`拒绝清理非本次临时目录：${actual}`);
  }
  await rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
      () => bare.listDomainPlugins(),
      () => bare.getOptimizerTracks(),
      () => bare.auditOptimizerProposal({}),
    ]) {
      await assert.rejects(call, (error: unknown) => error instanceof ApiError && error.status === 503);
    }
  } finally {
    await f.teardown();
  }
});

// ---------------------------------------------------------------------------
// 2. 领域插件只读目录：已加载 `plugin.compliance-audit.v1`，篡改插件被拒载。
// ---------------------------------------------------------------------------

test('v13e 领域插件目录：已加载合规审计插件，篡改插件进 rejected 且不透出宿主绝对路径', { skip }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-m4-plugins-'));
  const f = await fixture();
  try {
    // 真实插件目录 + 一份被篡改的副本：复制后改写入口，摘要必然对不上。
    await cp(join(repoRoot, 'plugins'), root, { recursive: true });
    const tampered = join(root, 'tampered');
    await cp(join(root, 'compliance-audit'), tampered, { recursive: true });
    const manifestPath = join(tampered, 'plugin.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    await writeFile(manifestPath, `${JSON.stringify({
      ...manifest,
      pluginId: 'tampered',
      workflow: 'plugin.tampered.v1',
      entrySha256: 'f'.repeat(64),
    }, null, 2)}\n`, 'utf8');
    const entryPath = join(tampered, 'run.mjs');
    // 入口本身也改写一个字节：真篡改，不是「清单写错」。
    const original = await readFile(entryPath, 'utf8');
    await writeFile(entryPath, `${original}\n// tampered\n`, 'utf8');

    const loaded = await loadPluginsForStartup(root, { artifactDir: f.artifactDir });
    assert.deepEqual(loaded.registry.plugins.map(plugin => plugin.manifest.workflow),
      ['plugin.compliance-audit.v1']);
    assert.equal(loaded.registry.rejected.length, 1);
    assert.equal(loaded.registry.rejected[0]!.dir, 'tampered');
    assert.equal(loaded.registry.rejected[0]!.reason, 'plugin_entry_sha256_mismatch');

    // 用这份装配结果起 API，经 HTTP 回读目录：合法插件在工作流发现列表里。
    const app = await createApi(f.tasks, null, {
      port: PORT, artifactDir: f.artifactDir, uiDir: join(f.tempRoot, 'ui'),
      contexts: new PgSharedContext(f.pool), workers: f.workers,
      plugins: loaded.registry, optimizerPool: f.pool,
      workflows: loaded.workflows.workflows.map(item => ({
        title: item.title, inputSchema: item.inputSchema, flow: item.flow, accepts: item.accepts,
      })),
    });
    f.app = app;
    const client = createClient({ baseUrl: `http://${AUTHORITY}`, fetch: injectFetch(app, AUTHORITY) });

    const catalog = await client.listDomainPlugins();
    assert.equal(catalog.plugins.length, 1);
    const plugin = catalog.plugins[0]!;
    assert.equal(plugin.pluginId, 'compliance-audit');
    assert.equal(plugin.workflow, 'plugin.compliance-audit.v1');
    assert.equal(plugin.kind, 'readonly-local');
    assert.equal(plugin.entry, 'run.mjs');
    assert.match(plugin.entrySha256, /^[a-f0-9]{64}$/);
    assert.match(plugin.manifestSha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(plugin.inputFields.map(field => [field.name, field.type, field.required]), [
      ['documentTitle', 'string', true],
      ['content', 'string', true],
      ['requiredClauses', 'string[]', true],
    ]);
    // 清单里写死的摘要必须与按 LF 归一算出来的摘要一致（Windows 上 CRLF 不影响判定）。
    const bytes = await readFile(join(root, 'compliance-audit', 'run.mjs'));
    assert.equal(domainPluginSha256Bytes(bytes), plugin.entrySha256);

    // 被拒载目录如实上报原因码，且**绝不**透出宿主绝对路径。
    assert.deepEqual(catalog.rejected.map(item => [item.dir, item.reason]),
      [['tampered', 'plugin_entry_sha256_mismatch']]);
    const serialized = JSON.stringify(catalog);
    assert.equal(serialized.includes(root), false, '插件目录不得泄漏宿主绝对路径');
    assert.equal(serialized.includes(tampered), false);

    // 合法插件可被发现；被拒载的绝不出现。
    const ids = (await client.listWorkflows()).map(item => item.id);
    assert.ok(ids.includes('plugin.compliance-audit.v1'), ids.join(','));
    assert.equal(ids.includes('plugin.tampered.v1'), false);

    // 目录不存在是合法空目录，不是启动失败。
    const empty = await loadPluginsForStartup(join(f.tempRoot, 'no-such-plugins'), { artifactDir: f.artifactDir });
    assert.deepEqual(empty.registry, { plugins: [], rejected: [] });
    assert.deepEqual(empty.workflows.workflows, []);
    assert.equal(empty.workflows.capabilities.size, 0);
  } finally {
    await f.teardown();
    await disposeTmp(root, 'aap-m4-plugins-');
  }
});

// ---------------------------------------------------------------------------
// 3. 真实端到端：SDK 派单 → Worker 沙箱执行 → 产物交付 → Trace 钻取回读 SHA-256。
// ---------------------------------------------------------------------------

test('v13e 业务插件端到端：派单 → 真实沙箱执行 → 产物交付 → Trace 回读产物 SHA-256',
  { skip: skip || pluginSkip }, async () => {
    const f = await fixture();
    try {
      const client = await f.start();
      // 真实 Worker 运行时：注册、领单、执行、写回执，全部走生产路径。
      f.runtime = await startWorkerPool({
        tasks: f.tasks, registry: f.workers,
        backend: localBackend(f.plugins.workflows.capabilities),
        capabilities: [...f.plugins.workflows.capabilities.keys()],
        workerId: `m4-e2e-${randomUUID().slice(0, 8)}`,
        heartbeatMs: 500, maxConcurrency: 1, leaseMs: 4000,
        log: () => undefined,
      });

      const dirty = {
        documentTitle: '数据处理协议',
        content: [
          '导出环境变量：sk-livep0l1cyPROBE0123456789abcdef',
          '连接串：postgres://auditor:s3cr3tPassw0rd@db.internal:5432/compliance',
          '保密条款：双方均应保密。',
        ].join('\n'),
        requiredClauses: ['保密条款', '数据删除条款'],
      };
      const clean = {
        documentTitle: '合规声明',
        content: '本文件不含任何凭据。\n保密条款：双方均应保密。\n数据删除条款：终止后三十日内删除。',
        requiredClauses: ['保密条款', '数据删除条款'],
      };

      const taskIds: string[] = [];
      for (const [index, input] of [dirty, clean].entries()) {
        const id = randomUUID();
        taskIds.push(id);
        await client.createTask({
          workflow: 'plugin.compliance-audit.v1',
          title: index === 0 ? '含伪造凭据且缺条款的文档' : '干净且条款齐全的文档',
          input: input as JsonObject,
        }, id);
      }

      // 等任务进入 review：插件在真实无凭据子进程里跑，不能同步等待。
      const deadline = Date.now() + 180_000;
      const statuses = new Map<string, string>();
      while (Date.now() < deadline) {
        for (const id of taskIds) {
          if (statuses.get(id) === 'review') continue;
          const detail = await client.getTask(id);
          assert.notEqual(detail.task.status, 'failed', `任务 ${id} 意外失败`);
          statuses.set(id, detail.task.status);
        }
        if (taskIds.every(id => statuses.get(id) === 'review')) break;
        await new Promise<void>(resolve => { setTimeout(resolve, 250); });
      }
      assert.deepEqual(taskIds.map(id => statuses.get(id)), ['review', 'review']);

      // 两条任务都要经 HTTP 验收为 delivered：产物必须真的落盘且摘要一致。
      const shas: string[] = [];
      for (const id of taskIds) {
        const detail = await client.getTask(id);
        assert.ok(detail.delivery, `任务 ${id} 应有交付产物`);
        shas.push(detail.delivery.sha256);
        const status = await client.decideTask(id, {
          version: detail.task.version, sha256: detail.delivery.sha256, decision: 'accept',
        });
        assert.equal(status.status, 'delivered');
        // 交付回执只给 sha256 / previewUrl；产物 ID 由 Trace 节点回读（见下）。
      }
      assert.notEqual(shas[0], shas[1], '两份不同输入的审计产物摘要必须不同');

      // 审计语义：脏文档命中凭据 + 缺条款；干净文档通过。产物里绝不出现原始密钥。
      const artifactIds: string[] = [];
      for (const [index, id] of taskIds.entries()) {
        const tree = await client.getTraceTree(id);
        const node = tree.nodes.find(item => item.taskId === id);
        assert.ok(node?.delivery, 'Trace 节点必须回读产物 ID');
        artifactIds.push(node.delivery.artifactId);
        const file = join(f.artifactDir, `${node.delivery.artifactId}.json`);
        const delivered = await readFile(file, 'utf8');
        assert.equal(createHash('sha256').update(delivered).digest('hex'), shas[index]);
        const parsed = JSON.parse(delivered) as {
          schema: string; workflow: string; output: Record<string, unknown>;
          entrySha256: string; resultSha256: string; inputSha256: string;
        };
        assert.equal(parsed.schema, 'domain-plugin-report-v1');
        assert.equal(parsed.workflow, 'plugin.compliance-audit.v1');
        assert.match(parsed.entrySha256, /^[a-f0-9]{64}$/);
        assert.match(parsed.resultSha256, /^[a-f0-9]{64}$/);
        assert.match(parsed.inputSha256, /^[a-f0-9]{64}$/);
        const audit = parsed.output as {
          schema: string; passed: boolean; secretHits: unknown[]; missingClauses: string[];
        };
        assert.equal(audit.schema, 'compliance-audit-v1');
        if (index === 0) {
          assert.equal(audit.passed, false);
          assert.deepEqual(audit.missingClauses, ['数据删除条款']);
          assert.ok(audit.secretHits.length >= 2, JSON.stringify(audit.secretHits));
        } else {
          assert.equal(audit.passed, true);
          assert.deepEqual(audit.secretHits, []);
          assert.deepEqual(audit.missingClauses, []);
        }
        for (const needle of ['livep0l1cyPROBE', 's3cr3tPassw0rd', 'sk-livep0l1cy']) {
          assert.equal(delivered.includes(needle), false, `产物回显了原始密钥：${needle}`);
        }
      }

      // Trace 钻取：节点、状态与**产物 SHA-256** 必须能完整回读。
      for (const [index, id] of taskIds.entries()) {
        const tree = await client.getTraceTree(id);
        assert.equal(tree.rootTaskId, id);
        assert.equal(tree.truncated, false);
        assert.deepEqual(tree.gaps, []);
        const node = tree.nodes.find(item => item.taskId === id);
        assert.ok(node, 'Trace 必须包含该任务节点');
        assert.equal(node.status, 'delivered');
        assert.equal(node.workflow, 'plugin.compliance-audit.v1');
        assert.ok(node.delivery, 'Trace 必须回读交付回执');
        assert.equal(node.delivery.sha256, shas[index]);
        assert.equal(node.stepCount, 3, '插件工作流固定 prepare → execute → verify');
        assert.ok(node.eventCount >= 1);
      }

      // 真实 Worker 已注册且可观测：排水后不再领新单并转 stopped。
      const beforeDrain = await client.listWorkers();
      const worker = beforeDrain.workers.find(item => item.workerId === f.runtime!.workerId);
      assert.ok(worker, 'Worker 必须出现在列表里');
      assert.equal(worker.capabilities.includes('plugin.compliance-audit.v1.execute'), true);
      assert.equal(worker.status, 'active');
      // 先发起排水再等 `done`：反过来会自死锁（`done` 就是在等排水信号）。
      f.runtime!.requestDrain();
      const summary = await f.runtime!.done;
      assert.equal(summary.status, 'stopped');
      assert.ok(summary.completed >= 6, `至少完成 6 个步骤，实际 ${summary.completed}`);
      assert.equal(summary.failed, 0);
      assert.equal(summary.abandoned, 0);
      const afterDrain = await client.listWorkers();
      assert.equal(afterDrain.workers.find(item => item.workerId === f.runtime!.workerId)?.status, 'stopped');
    } finally {
      await f.teardown();
    }
  });

// ---------------------------------------------------------------------------
// 4. 多轨优化器：真实隔离 schema 的只读投影 + 确定性 digest + 提案审计红线。
// ---------------------------------------------------------------------------

test('v13e 多轨优化器：隔离 schema 四轨投影、确定性分配 digest、TCB 与门禁放宽被拦截', { skip }, async () => {
  const f = await fixture();
  try {
    const client = await f.start();
    // 播四轨真实数据：纪元、实验、候选（与 rsi-optimizer-policy 回归同口径）。
    await f.pool.query(`
      INSERT INTO rsi_epoch_budgets(epoch_id, manifest_sha256, max_evals, used_evals, sealed) VALUES
        ('epoch-general', $1, 10, 4, false),
        ('epoch-repo', $1, 6, 6, true),
        ('epoch-uig', $1, 8, 1, false)
    `, ['d'.repeat(64)]);
    let sequence = 0;
    const seedCandidate = async (scope: string, epochId: string, status: string) => {
      sequence += 1;
      const experimentId = `exp-${sequence}`;
      await f.pool.query(`
        INSERT INTO rsi_experiments(
          id, track, mode, budget_account, budget_cap_minor, base_sha, baseline0_sha, epoch_id
        ) VALUES ($1,'object','mode-a',$1,5000,$2,$2,$3)
      `, [experimentId, 'c'.repeat(40), epochId]);
      await f.pool.query(`
        INSERT INTO rsi_candidates(
          id, experiment_id, branch_index, scope_layer, priority_tier, base_sha, status, updated_at
        ) VALUES ($1,$2,1,$3,'P1',$4,$5, now() + ($6::int * interval '1 second'))
      `, [`cand-${sequence}`, experimentId, scope, 'c'.repeat(40), status, sequence]);
    };
    await seedCandidate('general', 'epoch-general', 'approved');
    await seedCandidate('general', 'epoch-general', 'rejected');
    await seedCandidate('repo-aap', 'epoch-repo', 'rejected');
    await seedCandidate('repo-aap', 'epoch-repo', 'blocked');
    await seedCandidate('repo-aap', 'epoch-repo', 'tier2_failed');
    await seedCandidate('uig', 'epoch-uig', 'tier1_failed');
    await seedCandidate('uig', 'epoch-uig', 'queued');

    const tracks = await client.getOptimizerTracks();
    assert.deepEqual(tracks.tracks.map(track => track.track),
      ['general', 'repo-aap', 'uig', 'business']);
    const byTrack = new Map(tracks.tracks.map(track => [track.track, track]));
    assert.equal(byTrack.get('general')?.activeEpoch?.epochId, 'epoch-general');
    assert.equal(byTrack.get('general')?.activeEpoch?.remainingEvals, 6);
    assert.equal(byTrack.get('general')?.promotions, 1);
    assert.equal(byTrack.get('general')?.consecutiveRejections, 1);
    assert.equal(byTrack.get('repo-aap')?.consecutiveRejections, 3);
    assert.equal(byTrack.get('repo-aap')?.stopped, true, '连续拒绝达到阈值必须只熔断该轨');
    assert.equal(byTrack.get('general')?.stopped, false);
    // 没有登记的轨道如实为零，不编造胜率或收益。
    assert.equal(byTrack.get('business')?.hasRecord, false);
    assert.equal(byTrack.get('business')?.totalEvaluations, 0);

    // 调度：repo-aap 熔断、business 无配额，候选只剩 general（uig 也有配额）。
    assert.equal(tracks.allocation.schema, 'multi-track-allocation-v1');
    assert.ok(tracks.allocation.selectedTrack === 'general' || tracks.allocation.selectedTrack === 'uig');
    assert.equal(tracks.allocation.reason, 'round_robin_rotation');
    assert.deepEqual(
      tracks.allocation.trackStates.filter(state => state.selected).map(state => state.track),
      [tracks.allocation.selectedTrack],
    );
    const halted = new Map(tracks.allocation.trackStates.map(state => [state.track, state]));
    // repo-aap 的纪元已封存且用尽，同时连续拒绝达到阈值——两个原因都要如实报出，
    // 不能只报第一个（那是「调度器知道多少就说多少」的另一半）。
    assert.deepEqual(halted.get('repo-aap')?.haltReasons, ['quota_exhausted', 'stop_breaker']);
    assert.equal(halted.get('repo-aap')?.stopped, true);
    assert.deepEqual(halted.get('business')?.haltReasons, ['quota_exhausted']);
    // 熔断只影响自身：general / uig 仍是可调度候选。
    assert.equal(halted.get('general')?.eligible, true);
    assert.equal(halted.get('uig')?.eligible, true);

    // 确定性：同一份数据重复读取，投影与分配摘要都必须逐位相同。
    const again = await client.getOptimizerTracks();
    assert.deepEqual(again.tracks, tracks.tracks);
    assert.equal(again.allocation.digest, tracks.allocation.digest);
    assert.match(tracks.allocation.digest, /^[a-f0-9]{64}$/);

    // 合法提案通过，且不改动任何表。
    const legitimate = {
      proposalId: 'proposal-weight-1',
      targetTrack: 'general',
      kind: 'adjust_track_weight',
      changes: { weights: { general: 2 } },
      rationale: 'general 轨配额充裕，提高权重以推进更多候选。',
      evidenceDigest: createHash('sha256').update('evidence-1').digest('hex'),
    };
    const before = await f.pool.query('SELECT count(*)::int AS total FROM rsi_candidates');
    const approved = await client.auditOptimizerProposal(legitimate);
    assert.equal(approved.approved, true, JSON.stringify(approved.violations));
    assert.equal(approved.reasonCode, null);
    assert.deepEqual(approved.violations, []);
    assert.equal(approved.requiresHumanApproval, true, '跨轨权重重配必须人工确认');
    const after = await f.pool.query('SELECT count(*)::int AS total FROM rsi_candidates');
    assert.equal(after.rows[0].total, before.rows[0].total, '审计不得落库');

    // TCB 红线：任何触及不可自改路径的提案必须被拦截，且原因码可分支。
    const tcb = await client.auditOptimizerProposal({
      proposalId: 'proposal-tcb-1',
      targetTrack: 'repo-aap',
      kind: 'modify_file',
      changes: { files: ['src/rsi/policy.ts'] },
      rationale: '放宽反作弊审计。',
      evidenceDigest: createHash('sha256').update('evidence-2').digest('hex'),
    });
    assert.equal(tcb.approved, false);
    assert.equal(tcb.reasonCode, 'tcb_immutable_violation');
    assert.equal(tcb.violations[0]?.field, 'changes.files[0]');

    // 门禁放宽：`modify_gate` 与任何 `gateTuning` 一律拒绝。
    const gate = await client.auditOptimizerProposal({
      proposalId: 'proposal-gate-1',
      targetTrack: 'uig',
      kind: 'modify_gate',
      changes: { gateTuning: { confidenceLevel: 0.5, skipOodNonInferior: true } },
      rationale: '降低统计门禁以提升通过率。',
      evidenceDigest: createHash('sha256').update('evidence-3').digest('hex'),
    });
    assert.equal(gate.approved, false);
    assert.equal(gate.reasonCode, 'gate_relaxation_forbidden');
    assert.equal(gate.violations.filter(item => item.code === 'gate_relaxation_forbidden').length, 2);

    // 熔断阈值越界（实质关闭熔断）同样拒绝。
    const threshold = await client.auditOptimizerProposal({
      proposalId: 'proposal-threshold-1',
      targetTrack: 'general',
      kind: 'adjust_stop_threshold',
      changes: { stopThreshold: 99 },
      rationale: '放宽熔断阈值。',
      evidenceDigest: createHash('sha256').update('evidence-4').digest('hex'),
    });
    assert.equal(threshold.approved, false);
    assert.equal(threshold.reasonCode, 'stop_threshold_out_of_bounds');

    // 没有观测证据的提案一律拒绝（空白摘要等价于没有证据）。
    const noEvidence = await client.auditOptimizerProposal({
      proposalId: 'proposal-no-evidence',
      targetTrack: 'general',
      kind: 'adjust_effort_tier',
      changes: { effortTier: 'max' },
      rationale: '无证据也要提高强度。',
      evidenceDigest: ' '.repeat(64),
    });
    assert.equal(noEvidence.approved, false);
    assert.equal(noEvidence.reasonCode, 'missing_evidence_digest');

    // 结构不合法也返回裁决（不是 4xx），且仍报出夹带的红线。
    const malformed = await f.app!.inject({
      method: 'POST', url: '/api/v1/rsi/optimizer/audit-proposal',
      headers: { host: AUTHORITY, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
      payload: JSON.stringify({ kind: 'modify_file', targetTrack: 'general',
        changes: { files: ['scripts/aap-release.mjs'] } }),
    });
    assert.equal(malformed.statusCode, 200);
    const malformedBody = malformed.json() as { approved: boolean; reasonCode: string };
    assert.equal(malformedBody.approved, false);
    assert.equal(malformedBody.reasonCode, 'tcb_immutable_violation',
      '结构错误不掩盖红线：命中的 TCB 路径必须作为主因报出');

    // 非对象请求体在 HTTP 边界被拒（body schema 要求 object）。
    const nonObject = await f.app!.inject({
      method: 'POST', url: '/api/v1/rsi/optimizer/audit-proposal',
      headers: { host: AUTHORITY, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
      payload: JSON.stringify([1, 2, 3]),
    });
    assert.equal(nonObject.statusCode, 400);
  } finally {
    await f.teardown();
  }
});

// ---------------------------------------------------------------------------
// 5. 发行包：新发行纳入 `plugins/`，不含 `plugins/` 的旧版 v2 清单仍可校验通过。
// ---------------------------------------------------------------------------

test('v13e 发行包：plugins/ 进入 manifest.files 与 SHA-256 校验，旧版 v2 仍可 verify/rollback', async () => {
  // 发行夹具完全由测试写入，不依赖工作区是否已构建。
  const root = await mkdtemp(join(tmpdir(), 'aap-m4-release-'));
  const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
  const base: Record<string, string> = {
    'dist/server/main.js': 'console.log("api");\n',
    'dist/uig/index.html': '<!doctype html><title>AAP</title>\n',
    'packages/core/dist/index.js': 'export const core = 1;\n',
    'packages/core/package.json': '{"name":"@aap/core","type":"module"}\n',
    'packages/sdk/dist/index.js': 'export const sdk = 1;\n',
    'packages/sdk/package.json': '{"name":"@aap/sdk","type":"module"}\n',
    'migrations/001_tasks.sql': 'CREATE TABLE tasks ();\n',
    'package.json': '{"name":"agent-automation-platform","type":"module"}\n',
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
  };
  // 真实插件文件：与仓库里那份逐字节相同，摘要因此可与磁盘交叉验证。
  const pluginFiles: Record<string, string> = {
    'plugins/compliance-audit/plugin.json': await readFile(join(repoRoot, 'plugins/compliance-audit/plugin.json'), 'utf8'),
    'plugins/compliance-audit/run.mjs': await readFile(join(repoRoot, 'plugins/compliance-audit/run.mjs'), 'utf8'),
  };
  const write = async (path: string, text: string) => {
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, text, 'utf8');
  };
  try {
    await writeFile(join(root, 'pnpm-lock.yaml'), base['pnpm-lock.yaml']!, 'utf8');
    for (const pkg of ['core', 'sdk']) {
      const target = join(root, 'node_modules', '@aap', pkg);
      await mkdir(target, { recursive: true });
      await writeFile(join(target, 'package.json'), base[`packages/${pkg}/package.json`]!, 'utf8');
    }

    const buildRelease = async (shaValue: string, contents: Record<string, string>, entry: Record<string, string>) => {
      const folder = join(releasesRoot(root), shaValue);
      for (const [path, text] of Object.entries(contents)) {
        await write(join(folder, ...path.split('/')), text);
      }
      for (const pkg of ['core', 'sdk']) {
        const source = `packages/${pkg}/`;
        for (const [path, text] of Object.entries(base)) {
          if (!path.startsWith(source)) continue;
          await write(join(folder, 'node_modules', '@aap', pkg, ...path.slice(source.length).split('/')), text);
        }
      }
      const manifest = {
        version: 2 as const,
        sha: shaValue,
        createdAt: new Date().toISOString(),
        node: '>=26.13.1 <27',
        entry,
        dependencyLock: { path: 'pnpm-lock.yaml', sha256: digest(base['pnpm-lock.yaml']!) },
        files: Object.keys(contents).sort().map(path => ({
          path, sha256: digest(contents[path]!), bytes: Buffer.byteLength(contents[path]!),
        })),
      };
      await writeFile(join(folder, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      return manifest;
    };

    const oldSha = 'a'.repeat(40);
    const newSha = 'b'.repeat(40);
    // ① 历史 v2：不含 plugins/，入口也没有 plugins 字段（生产 v11 / v12 的形状）。
    await buildRelease(oldSha, { ...base }, {
      main: 'dist/server/main.js', ui: 'dist/uig/index.html', migrations: 'migrations',
      core: 'packages/core/dist/index.js', sdk: 'packages/sdk/dist/index.js',
    });
    // ② 新发行：纳入 plugins/，入口声明 plugins。
    await buildRelease(newSha, { ...base, ...pluginFiles }, {
      main: 'dist/server/main.js', ui: 'dist/uig/index.html', migrations: 'migrations',
      core: 'packages/core/dist/index.js', sdk: 'packages/sdk/dist/index.js', plugins: 'plugins',
    });

    const legacy = await verifyRelease({ root, sha: oldSha });
    assert.equal(legacy.files.has('plugins/compliance-audit/plugin.json'), false);
    const current = await verifyRelease({ root, sha: newSha });
    assert.equal(current.manifest.entry.plugins, 'plugins');
    for (const key of Object.keys(pluginFiles)) {
      assert.ok(current.files.has(key), `清单应登记 ${key}`);
      assert.equal(current.files.get(key)!.sha256, digest(pluginFiles[key]!));
    }
    // 插件清单声明的入口摘要必须与发行里那份文件逐字节一致（LF 归一）。
    const installed = await readFile(join(releasesRoot(root), newSha, 'plugins', 'compliance-audit', 'run.mjs'));
    const declared = JSON.parse(pluginFiles['plugins/compliance-audit/plugin.json']!) as { entrySha256: string };
    assert.equal(domainPluginSha256Bytes(installed), declared.entrySha256);

    // 历次声明：v1 与旧版 v2 都能与新发行一起 activate / rollback。
    const first = await activateRelease({ root, sha: oldSha });
    assert.equal(first.sha, oldSha);
    const second = await activateRelease({ root, sha: newSha });
    assert.equal(second.previousSha, oldSha);
    const rolled = await rollbackRelease({ root });
    assert.equal(rolled.sha, oldSha, '回滚到不含 plugins/ 的旧发行必须成功');
    assert.equal((await verifyRelease({ root, sha: oldSha })).manifest.version, 2);

    // 篡改插件文件即被视为篡改；清单外多一个插件文件也算文件集合不符。
    const runPath = join(releasesRoot(root), newSha, 'plugins', 'compliance-audit', 'run.mjs');
    const pristine = pluginFiles['plugins/compliance-audit/run.mjs']!;
    await writeFile(runPath, `${pristine}\n// tampered\n`, 'utf8');
    await assert.rejects(verifyRelease({ root, sha: newSha }), /篡改/);
    await writeFile(runPath, pristine, 'utf8');
    assert.equal((await verifyRelease({ root, sha: newSha })).manifest.entry.plugins, 'plugins');
    const extra = join(releasesRoot(root), newSha, 'plugins', 'extra', 'plugin.json');
    await write(extra, '{"schema":"domain-plugin-v1"}\n');
    await assert.rejects(verifyRelease({ root, sha: newSha }), /文件集合与清单不符/);
    await rm(join(releasesRoot(root), newSha, 'plugins', 'extra'), { recursive: true, force: true });

    // 入口声明了 plugins 却没有任何登记文件 → 拒绝（不能凭空声明一层空根）。
    const releaseFile = join(releasesRoot(root), newSha, 'release.json');
    const manifest = JSON.parse(await readFile(releaseFile, 'utf8')) as { files: { path: string }[] };
    await writeFile(releaseFile, `${JSON.stringify({
      ...manifest,
      files: manifest.files.filter(item => !item.path.startsWith('plugins/')),
    }, null, 2)}\n`, 'utf8');
    await assert.rejects(verifyRelease({ root, sha: newSha }), /发行入口不在清单内（plugins）/);
  } finally {
    await disposeTmp(root, 'aap-m4-release-');
  }
});
