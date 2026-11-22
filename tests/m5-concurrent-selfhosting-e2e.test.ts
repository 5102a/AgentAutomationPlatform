import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { localBackend, type Claim, type JsonObject } from '@aap/core';
import { migrate } from '../src/postgres/migrate.ts';
import { PgRerun } from '../src/postgres/rerun.ts';
import { PgTasks, type Workflow } from '../src/postgres/tasks.ts';
import { PgWorkerRegistry } from '../src/postgres/workers.ts';
import {
  INTEGRATION_TRANSITIONS,
  MAX_INTEGRATION_ATTEMPTS,
  PgDevTracks,
  type DevTrackRow,
  type IntegrationBatchRow,
  type VerificationSummary,
} from '../src/postgres/dev-tracks.ts';
import {
  TrackPreviewManager,
  parsePgArrayLiteral,
  previewSchemaName,
  withSearchPath,
  type RunningPreview,
} from '../src/orchestration/track-preview.ts';
import {
  REQUIRED_PRE_RELEASE_GATES,
  integrationBranchName,
  runIntegrationBatch,
  type IntegrationBatchPatch,
  type IntegrationBatchSnapshot,
  type IntegrationBatchStore,
  type IntegrationTrackInput,
  type ReintegrationRequest,
} from '../src/orchestration/integration.ts';
import type { CodeReviewExecutor, CodeReviewOutcome } from '../src/orchestration/code-workflow.ts';
import { startWorkerPool, type WorkerRunSummary } from '../src/server/main.ts';
import {
  activateRelease,
  activateUigRelease,
  packRelease,
  packUigRelease,
  readActive,
  readActiveUig,
  releasesRoot,
  rollbackRelease,
  rollbackUigRelease,
  verifyRelease,
  verifyUigRelease,
} from '../scripts/aap-release.mjs';

/**
 * M5（v14）Wave 2B（`v14e`）：高并发实弹压测 + 多开发版本并行预览 / 集成合流 /
 * 双通道发布与秒级回滚**全链路**端到端演练。
 *
 * 三个场景全部真实，零伪造：
 *
 * 1. **高并发多 Worker 公平吞吐**：真实孤立 PostgreSQL schema 上，两套 `startWorkerPool`
 *    （各 8 并发 = 16 槽位）同时抢 24 个任务 / 72 个步骤，带真实异步延迟的本地执行器。
 *    断言零丢单、零重复执行、(被采纳的) 每步恰好一次、双 Worker 都领到任务、总耗时
 *    显著低于串行基准、优雅排水后零残留。
 * 2. **多版本并行开发 + 双预览 + 集成合流**：
 *    - A：真实临时 Git 仓库 + `PgDevTracks` 登记两条 verified 轨道，同时拉起两套
 *      真实 `dist/server/main.js` `api + worker` 预览，各自端口 / schema / 产物目录，
 *      任务互不可见，停机后端口释放、进程清零、schema 删净；
 *    - B：`runIntegrationBatch` 在隔离集成工作树上顺序合流，跑**六项真实门禁命令**
 *      （tsc / tsc / migration-check / docs-check / harness-check / 全量回归），
 *      全绿后原子 CAS 推进 `main`，批次落 `ready_for_release`、`releaseActivated === false`；
 *    - C：冲突再整合（1 轮 + 强制只读再评审）、`skipped: 1` 严格阻断、未验证拦截。
 * 3. **双通道不可变发布 + 秒级回滚**：真实 `scripts/aap-release.mjs` 打包 / 校验 /
 *    激活两代主发行与两代 UIG 独立发行，再回滚，断言指针精确回退、两代发行目录全程
 *    无 `.local/` 污染、回滚后两代仍 100% `verify` 通过。
 *
 * ## 场景 2B 的一个如实标注（已实测，不是猜测）
 *
 * `src/orchestration/integration.ts` 的引擎发的批次转移与 `src/postgres/dev-tracks.ts`
 * 的状态表**在当前基线不兼容**：引擎在 `pending` 后直接发 `merging`（该调用带
 * `.catch()`，错误被吞），再发 `regressing`（同样被吞），推进 `main` 之后发
 * `ready_for_release` —— 而 `regressing → ready_for_release` 根本不在转移表里，
 * 于是 `main` 已被推进、批次却落 `failed`。
 *
 * 实测证据见场景 2B 的最后一个用例 `缺陷钉`：它**断言真实 `PgDevTracks` 与引擎的
 * 不兼容仍存在**。一旦有人在 `src` 侧修好转移表 / 接线，这条用例会立刻失败并提示
 * 更新它——这比让它静默通过更诚实。
 *
 * 场景 2B 的**正常路径**因此用一个测试内的 `IntegrationBatchStore` 适配器驱动：
 * 它写入的仍是真实的 `integration_batches` 表（经 `PgDevTracks.advanceIntegration`），
 * 只是按转移表补齐 `gating` 这一跳，让「真实 Git 合流 + 真实六项门禁 + 真实 CAS 推进
 * + 批次落 ready_for_release」这整条链路可以被端到端验证。适配器不含任何伪造的门禁
 * 或 Git 结果。
 */

// ---------------------------------------------------------------------------
// 骨架：路径、环境、跳过条件
// ---------------------------------------------------------------------------

const URL_ENV = process.env.AAP_TEST_DATABASE_URL;
const skipPg = !URL_ENV && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

const REPO_ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));
const DIST_ENTRY = join(REPO_ROOT, 'dist', 'server', 'main.js');

const GIT_BINARY = (process.env.AAP_RSI_GIT ?? '').trim();
const PYTHONW_BINARY = (process.env.AAP_RSI_PYTHONW ?? '').trim();
const gitToolsReady = isAbsolute(GIT_BINARY) && existsSync(GIT_BINARY)
  && (process.platform !== 'win32' || (isAbsolute(PYTHONW_BINARY) && existsSync(PYTHONW_BINARY)));
const skipGit = gitToolsReady
  ? false
  : 'Set AAP_RSI_GIT（Windows 另需 AAP_RSI_PYTHONW）to absolute executables';

/** 预览与发行用例都有额外前置：缺了必须显式失败，绝不静默跳过。 */
function assertDistBuilt(): void {
  assert.ok(
    existsSync(DIST_ENTRY),
    `本用例需要先 pnpm build（找不到 ${DIST_ENTRY}）；预览实例要起真实的编译产物。`,
  );
}

const exec = promisify(execFile);
const SYSTEM32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');

function messageOf(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function sha1Hex(seed: string): string {
  return createHash('sha1').update(seed).digest('hex');
}

function sha256Hex(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

/** 轮询直到条件成立；每轮把真实进度写进失败信息，绝不盲目 sleep。 */
async function until(
  label: string,
  budgetMs: number,
  poll: () => Promise<{ done: boolean; detail: string }>,
): Promise<void> {
  const started = Date.now();
  let last = '（尚未探测）';
  let changedAt = started;
  for (;;) {
    const { done, detail } = await poll();
    if (done) {
      console.log(`[${label}] 完成：${detail}`);
      return;
    }
    if (detail !== last) {
      last = detail;
      changedAt = Date.now();
      console.log(`[${label}] ${detail}`);
    } else if (Date.now() - changedAt > 60_000) {
      throw new Error(`${label} 停滞超过 60s，最后进度：${detail}`);
    }
    if (Date.now() - started > budgetMs) {
      throw new Error(`${label} 超时 ${budgetMs}ms，最后进度：${last}`);
    }
    await pause(50);
  }
}

async function pidAlive(pid: number): Promise<boolean> {
  if (process.platform !== 'win32') {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  return new Promise<boolean>(done => {
    execFile(join(SYSTEM32, 'tasklist.exe'), ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'],
      { windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
        if (error) return done(false);
        done(new RegExp(`"${pid}"`).test(stdout));
      });
  });
}

/** 端口是否可独占绑定（真实释放证据，不是猜）。 */
async function portBindable(port: number): Promise<boolean> {
  const { createServer } = await import('node:net');
  return new Promise<boolean>(done => {
    const server = createServer();
    server.once('error', () => done(false));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(() => done(true)));
  });
}

// ---------------------------------------------------------------------------
// 隔离 PostgreSQL schema：建、迁、删，并核对零连接 / 零 schema 残留
// ---------------------------------------------------------------------------

interface PgFixture {
  readonly schema: string;
  readonly appName: string;
  readonly admin: pg.Pool;
  readonly pool: pg.Pool;
}

const SERVICE_POOL_MAX = 8;
const ADMIN_POOL_MAX = 2;

async function openSchema(label: string): Promise<PgFixture> {
  const url = URL_ENV!;
  const schema = `aap_v14e_${label}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  const appName = `v14e_${label}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  const admin = new pg.Pool({ connectionString: url, max: ADMIN_POOL_MAX });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({
    connectionString: url,
    max: SERVICE_POOL_MAX,
    options: `-c search_path=${schema} -c application_name=${appName}`,
  });
  await migrate(pool);
  return { schema, appName, admin, pool };
}

/** 带超时的等待：超时后**清掉定时器**，不让一个游离的 setTimeout 拖住测试进程退出。 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise<T>(done => {
    const timer = setTimeout(() => done(fallback), timeoutMs);
    timer.unref?.();
    void promise.then(value => {
      clearTimeout(timer);
      done(value);
    }, () => {
      clearTimeout(timer);
      done(fallback);
    });
  });
}

async function closeSchema(fixture: PgFixture): Promise<void> {
  await fixture.pool.end().catch(() => undefined);
  await fixture.admin.query(`DROP SCHEMA IF EXISTS "${fixture.schema}" CASCADE`).catch(() => undefined);
  const probe = new pg.Client({ connectionString: URL_ENV! });
  await probe.connect();
  try {
    const { rows: [leaked] } = await probe.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name LIKE $1',
      [`${fixture.appName}%`],
    );
    assert.equal(leaked?.n, 0, '用例结束时不得残留数据库连接');
    const { rows: [left] } = await probe.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = $1', [fixture.schema],
    );
    assert.equal(left?.n, 0, '用例结束时必须已删除隔离 schema');
  } finally {
    await probe.end();
  }
  await fixture.admin.end().catch(() => undefined);
}

// ---------------------------------------------------------------------------
// 场景 1 的夹具：真实本地执行器（带真实异步延迟）+ 任务提交
// ---------------------------------------------------------------------------

const CAP_FAST = 'cap.v14e.fast';
const CAP_SLOW = 'cap.v14e.slow';

/**
 * 三个步骤的工作流：`head` → `middle` → `deliver`。
 *
 * `head` 挂慢能力（真实 await 一段延时），`middle` / `deliver` 挂快能力。这样每个任务
 * 都会经历「先被一个 Worker 领、再被同一或另一个 Worker 继续」，负载均衡才有可观测
 * 的公平性证据，而不是「一个 Worker 抢光前几步」。
 */
const THREE_STEP_FLOW: Workflow = {
  key: 'test.v14e.three-step.v1',
  steps: [
    { key: 'head', capability: CAP_SLOW, needs: [] },
    { key: 'middle', capability: CAP_FAST, needs: ['head'] },
    { key: 'deliver', capability: CAP_FAST, needs: ['middle'] },
  ],
  deliveryStep: 'deliver',
};

interface ExecutedStep {
  readonly workerId: string;
  readonly stepId: string;
  readonly key: string;
  readonly attempt: number;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly headSha: string;
}

/**
 * 共享执行台账：两套 Worker 池都跑在本进程里（真实并发、真实连接、真实 PG 事务），
 * 每次执行都追加一条记录。它既是「零重复执行」的独立证据，也能交叉核对数据库里
 * 的 `step.completed` 事件——任何一侧多出一次都会被断言抓出来。
 */
class Ledger {
  private readonly steps: ExecutedStep[] = [];
  private readonly startedAt = Date.now();

  record(entry: ExecutedStep): void {
    this.steps.push(entry);
  }

  all(): readonly ExecutedStep[] {
    return this.steps;
  }

  byStep(): Map<string, ExecutedStep[]> {
    const grouped = new Map<string, ExecutedStep[]>();
    for (const entry of this.steps) {
      const list = grouped.get(entry.stepId) ?? [];
      list.push(entry);
      grouped.set(entry.stepId, list);
    }
    return grouped;
  }

  byWorker(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const entry of this.steps) {
      counts.set(entry.workerId, (counts.get(entry.workerId) ?? 0) + 1);
    }
    return counts;
  }

  elapsedMs(): number {
    return Date.now() - this.startedAt;
  }
}

/**
 * 真实本地执行器：按能力给出切实的异步延迟，并用真实计算产出摘要。
 *
 * 延时不假：`head` 用 `await pause(slowMs)` 真的让出事件循环，池的并发度因此被真实
 * 用满；串行基准也用同一个执行器，两边可比。
 */
type CapabilityFn = (claim: Claim, signal: AbortSignal) => Promise<JsonObject>;

function createExecutor(ledger: Ledger, workerId: string, slowMs: number): {
  readonly capabilities: ReadonlyMap<string, CapabilityFn>;
  readonly backend: ReturnType<typeof localBackend>;
} {
  const run = (delayMs: number): CapabilityFn => async (claim, signal) => {
    signal.throwIfAborted();
    const startedAt = Date.now();
    if (delayMs > 0) await pause(delayMs);
    signal.throwIfAborted();
    const endedAt = Date.now();
    const digest = sha256Hex(`${workerId}:${claim.taskId}:${claim.stepId}:${claim.attempt}:${endedAt}`);
    ledger.record({
      workerId, stepId: claim.stepId, key: claim.key, attempt: claim.attempt,
      startedAt, endedAt, headSha: digest,
    });
    return {
      artifactId: randomUUID(),
      sha256: digest,
      executedBy: workerId,
      stepId: claim.stepId,
      key: claim.key,
      attempt: claim.attempt,
      delayMs,
    };
  };
  const capabilities: ReadonlyMap<string, CapabilityFn> = new Map([
    [CAP_FAST, run(0)],
    [CAP_SLOW, run(slowMs)],
  ]);
  return { capabilities, backend: localBackend(capabilities) };
}

async function submitTask(
  tasks: PgTasks,
  title: string,
  flow: Workflow,
  input: JsonObject,
): Promise<string> {
  const id = randomUUID();
  await tasks.submit(id, { title, input }, flow);
  return id;
}

/** 把处于 review 的任务按真实交付回执逐单验收为 delivered。 */
async function settleReviews(tasks: PgTasks, pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM tasks WHERE status='review' ORDER BY created_at, id",
  );
  for (const row of rows) {
    const detail = await tasks.snapshot(row.id);
    const receipt = await tasks.artifact(row.id, detail.task.version);
    assert.ok(receipt, `任务 ${row.id} 处于 review 但缺少交付回执`);
    await tasks.decide(row.id, {
      version: detail.task.version, sha256: receipt.sha256, decision: 'accept',
    });
  }
  return rows.length;
}

interface PoolCounts {
  readonly tasks: number;
  readonly delivered: number;
  readonly review: number;
  readonly failed: number;
  readonly steps: number;
  readonly done: number;
  readonly running: number;
  readonly detail: string;
}

async function counts(pool: pg.Pool): Promise<PoolCounts> {
  const { rows: [row] } = await pool.query<{
    tasks: number; delivered: number; review: number; failed: number;
    steps: number; done: number; running: number;
  }>(`
    SELECT
      (SELECT count(*)::int FROM tasks) AS tasks,
      (SELECT count(*)::int FROM tasks WHERE status='delivered') AS delivered,
      (SELECT count(*)::int FROM tasks WHERE status='review') AS review,
      (SELECT count(*)::int FROM tasks WHERE status='failed') AS failed,
      (SELECT count(*)::int FROM steps) AS steps,
      (SELECT count(*)::int FROM steps WHERE status='done') AS done,
      (SELECT count(*)::int FROM steps WHERE status='running') AS running
  `);
  return {
    tasks: row!.tasks, delivered: row!.delivered, review: row!.review, failed: row!.failed,
    steps: row!.steps, done: row!.done, running: row!.running,
    detail: `tasks=${row!.tasks} delivered=${row!.delivered} review=${row!.review} failed=${row!.failed} `
      + `steps=${row!.done}/${row!.steps} running=${row!.running}`,
  };
}

/** 串行基准：同一个执行器、同一个三步步工作流，单 Worker 顺序跑完同样的任务量。 */
async function serialBaseline(
  fixture: PgFixture,
  taskCount: number,
  slowMs: number,
): Promise<{ elapsedMs: number; ledger: Ledger }> {
  const tasks = new PgTasks(fixture.pool);
  const registry = new PgWorkerRegistry(fixture.pool);
  const ledger = new Ledger();
  const { backend } = createExecutor(ledger, 'serial-baseline', slowMs);
  const ids: string[] = [];
  for (let index = 0; index < taskCount; index += 1) {
    ids.push(await submitTask(tasks, `baseline ${index}`, THREE_STEP_FLOW, { index }));
  }
  const started = Date.now();
  const runtime = await startWorkerPool({
    tasks, registry, backend,
    workerId: 'serial-baseline',
    capabilities: [CAP_FAST, CAP_SLOW],
    maxConcurrency: 1,
    heartbeatMs: 500,
    leaseMs: 20_000,
    log: () => undefined,
  });
  await until('串行基准 全部任务到达终态', 240_000, async () => {
    const now = await counts(fixture.pool);
    if (now.done === now.steps && now.steps === taskCount * 3 && now.review > 0) {
      await settleReviews(tasks, fixture.pool);
    }
    const after = await counts(fixture.pool);
    return {
      done: after.delivered === taskCount && after.done === taskCount * 3 && after.running === 0,
      detail: after.detail,
    };
  });
  runtime.requestDrain();
  const summary = await runtime.done;
  assert.equal(summary.failed, 0, `串行基准不得有失败步骤：${JSON.stringify(summary)}`);
  assert.equal(summary.abandoned, 0, '串行基准不得放弃步骤');
  const elapsedMs = Date.now() - started;
  assert.equal(ledger.all().length, taskCount * 3, '串行基准的执行台账必须恰好覆盖每个步骤一次');
  return { elapsedMs, ledger };
}

// ---------------------------------------------------------------------------
// 场景 1：两套真实 Worker 池 × 16 并发槽位 × 24 任务 / 72 步骤
// ---------------------------------------------------------------------------

test('场景1：两套 Worker 池（16 并发槽位）抢 24 任务 / 72 步骤——零丢单、零重复执行、负载均衡、显著快于串行、排水零残留', {
  skip: skipPg,
}, async () => {
  const fixture = await openSchema('stress');
  const runtimes: Array<Awaited<ReturnType<typeof startWorkerPool>>> = [];
  const extraPools: pg.Pool[] = [];
  const SLOW_MS = 120;
  const TASK_COUNT = 24;
  try {
    // 1) 先在同一隔离库里跑一遍串行基准：一个 Worker、并发 1，同样的 24 个三步任务。
    const baseline = await serialBaseline(fixture, TASK_COUNT, SLOW_MS);

    // 2) 清空基准的任务图（同一 schema、同一迁移），再换一套干净数据压测。
    await fixture.pool.query(`
      TRUNCATE tasks, plans, steps, dependencies, task_dependencies, task_events,
        worker_step_leases, worker_heartbeats CASCADE
    `);
    const empty = await counts(fixture.pool);
    assert.equal(empty.tasks, 0);
    assert.equal(empty.steps, 0);

    const tasks = new PgTasks(fixture.pool);
    const ledger = new Ledger();
    const ids: string[] = [];
    for (let index = 0; index < TASK_COUNT; index += 1) {
      ids.push(await submitTask(tasks, `stress ${index}`, THREE_STEP_FLOW, { index, slowMs: SLOW_MS }));
    }
    const submitted = await counts(fixture.pool);
    assert.equal(submitted.tasks, TASK_COUNT);
    assert.equal(submitted.steps, TASK_COUNT * 3);

    // 3) 两套独立 Worker 池：各自一个 workerId、各自执行器、各 8 并发 = 16 槽位。
    //    两个池共享同一个 PG schema（这正是「多 Worker 协同」要证明的），但各用
    //    自己的连接池，避免连接池本身成为压测瓶颈。
    const CONCURRENCY_PER_POOL = 8;
    const started = Date.now();
    for (const workerId of ['v14e-pool-a', 'v14e-pool-b']) {
      const workerPool = new pg.Pool({
        connectionString: URL_ENV!,
        max: CONCURRENCY_PER_POOL + 6,
        options: `-c search_path=${fixture.schema} -c application_name=${fixture.appName}_${workerId}`,
      });
      extraPools.push(workerPool);
      const { backend } = createExecutor(ledger, workerId, SLOW_MS);
      const runtime = await startWorkerPool({
        tasks: new PgTasks(workerPool),
        registry: new PgWorkerRegistry(workerPool),
        backend,
        workerId,
        capabilities: [CAP_FAST, CAP_SLOW],
        maxConcurrency: CONCURRENCY_PER_POOL,
        heartbeatMs: 500,
        leaseMs: 20_000,
        log: () => undefined,
      });
      runtimes.push(runtime);
    }

    // 4) 两个真实 Worker 行必须都 active，且并发上限各 8（16 槽位的真实证据）。
    await until('场景1 两个 Worker 完成注册', 60_000, async () => {
      const { rows } = await fixture.pool.query<{ worker_id: string; status: string; max_concurrency: number }>(
        'SELECT worker_id, status, max_concurrency FROM worker_heartbeats ORDER BY worker_id',
      );
      return {
        done: rows.length === 2 && rows.every(row => row.status === 'active'),
        detail: rows.map(row => `${row.worker_id}:${row.status}:${row.max_concurrency}`).join(',') || '（无）',
      };
    });
    const { rows: registered } = await fixture.pool.query<{ worker_id: string; max_concurrency: number }>(
      'SELECT worker_id, max_concurrency FROM worker_heartbeats ORDER BY worker_id',
    );
    assert.deepEqual(registered.map(row => row.worker_id), ['v14e-pool-a', 'v14e-pool-b']);
    assert.equal(registered.reduce((sum, row) => sum + row.max_concurrency, 0), 16, '总并发槽位必须是 16');

    // 5) 跑完：24 任务 / 72 步骤，逐单验收。
    await until('场景1 24 个任务全部到达终态', 300_000, async () => {
      const now = await counts(fixture.pool);
      if (now.done === now.steps && now.steps === TASK_COUNT * 3 && now.review > 0) {
        await settleReviews(tasks, fixture.pool);
      }
      const after = await counts(fixture.pool);
      return {
        done: after.delivered === TASK_COUNT && after.done === TASK_COUNT * 3 && after.running === 0,
        detail: after.detail,
      };
    });
    const elapsedMs = Date.now() - started;

    // --- 零丢单 ---
    const final = await counts(fixture.pool);
    assert.equal(final.tasks, TASK_COUNT);
    assert.equal(final.delivered, TASK_COUNT, '24 个任务必须全部交付');
    assert.equal(final.done, TASK_COUNT * 3, '72 个步骤必须全部 done');
    assert.equal(final.failed, 0, '不得有任何任务失败');
    for (const id of ids) {
      const detail = await tasks.snapshot(id);
      assert.equal(detail.task.status, 'delivered', `任务 ${id} 必须交付`);
      assert.equal(detail.task.version, 1, `任务 ${id} 不得产生额外版本`);
    }

    // --- 零重复执行：库内 step.completed 事件每步恰好一次 ---
    const { rows: completions } = await fixture.pool.query<{ step_id: string; n: number }>(`
      SELECT data->>'stepId' AS step_id, count(*)::int AS n FROM task_events
      WHERE kind='step.completed' GROUP BY 1
    `);
    assert.equal(completions.length, TASK_COUNT * 3, '每个步骤都必须有完成事件');
    const doubled = completions.filter(row => row.n !== 1);
    assert.deepEqual(doubled, [], '零重复成功完成：每步只能 done 一次');
    const { rows: [late] } = await fixture.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM task_events WHERE kind='step.late_receipt'",
    );
    assert.equal(late!.n, 0, '本场景没有强杀，不得出现任何迟到回执');

    // --- 零重复执行 · 执行台账 ↔ 数据库事件双向交叉核对 ---
    const grouped = ledger.byStep();
    assert.equal(grouped.size, TASK_COUNT * 3, '执行台账必须恰好覆盖 72 个步骤');
    const { rows: dbSteps } = await fixture.pool.query<{ id: string; attempt: number; status: string }>(
      'SELECT id, attempt, status FROM steps',
    );
    const stepState = new Map(dbSteps.map(row => [row.id, row]));
    for (const [stepId, entries] of grouped) {
      // 本场景无强杀、无租约过期：每个步骤只应被领取并执行一次（attempt 恒为 1）。
      assert.equal(entries.length, 1, `步骤 ${stepId} 只能被执行一次（实际 ${entries.length} 次）`);
      assert.equal(entries[0]!.attempt, 1, `步骤 ${stepId} 首次执行 attempt 必须是 1`);
      const state = stepState.get(stepId);
      assert.ok(state, `步骤 ${stepId} 必须存在于库内`);
      assert.equal(state!.status, 'done');
      assert.equal(state!.attempt, 1, `步骤 ${stepId} 的库内 attempt 必须是 1（零重领）`);
    }
    // 执行者身份必须来自本次两套池之一，且不得伪造。
    for (const entry of ledger.all()) {
      assert.ok(['v14e-pool-a', 'v14e-pool-b'].includes(entry.workerId), entry.workerId);
    }

    // --- 负载均衡：两个 Worker 都必须真实领到活 ---
    const perWorker = ledger.byWorker();
    assert.equal(perWorker.size, 2, '两个 Worker 都必须领到任务（否则就是单边饿死）');
    const executedA = perWorker.get('v14e-pool-a') ?? 0;
    const executedB = perWorker.get('v14e-pool-b') ?? 0;
    assert.ok(executedA > 0 && executedB > 0, `负载不均：A=${executedA} B=${executedB}`);
    assert.ok(
      Math.min(executedA, executedB) >= 6,
      `负载均衡不足：A=${executedA} B=${executedB}，弱势一方至少应得到 6 个步骤`,
    );

    // --- 显著低于串行基准 ---
    const speedup = baseline.elapsedMs / elapsedMs;
    assert.ok(
      speedup >= 1.3,
      `并发必须显著快于串行：并发 ${elapsedMs}ms vs 串行 ${baseline.elapsedMs}ms（加速比 ${speedup.toFixed(2)}×）`,
    );

    // --- 优雅排水：两套池都干净收尾，零残留 ---
    for (const runtime of runtimes) runtime.requestDrain();
    const summaries: WorkerRunSummary[] = await Promise.all(runtimes.map(runtime => runtime.done));
    for (const summary of summaries) {
      assert.equal(summary.failed, 0, `排水摘要不得有失败：${JSON.stringify(summary)}`);
      assert.equal(summary.abandoned, 0, `排水不得放弃在途步骤：${JSON.stringify(summary)}`);
      assert.equal(summary.status, 'stopped');
      assert.equal(summary.releasedStepCount, 0, '排空后不应还有需要交还的步骤');
    }
    assert.equal(summaries.reduce((sum, item) => sum + item.completed, 0), TASK_COUNT * 3);
    const { rows: statuses } = await fixture.pool.query<{ worker_id: string; status: string; inflight: number }>(
      'SELECT worker_id, status, inflight FROM worker_heartbeats ORDER BY worker_id',
    );
    assert.deepEqual(
      statuses.map(row => `${row.worker_id}:${row.status}:${row.inflight}`),
      ['v14e-pool-a:stopped:0', 'v14e-pool-b:stopped:0'],
      '全部 Worker 最终都是 stopped 且无在途',
    );
    const { rows: [leases] } = await fixture.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM worker_step_leases',
    );
    assert.equal(leases!.n, 0, '优雅排水后不得残留任何步骤所有权映射');

    console.log(JSON.stringify({
      event: 'v14e.stress.metrics',
      tasks: TASK_COUNT,
      steps: TASK_COUNT * 3,
      workerPools: 2,
      concurrencySlots: 16,
      concurrentElapsedMs: elapsedMs,
      serialElapsedMs: baseline.elapsedMs,
      speedup: Number(speedup.toFixed(2)),
      executedByWorker: { 'v14e-pool-a': executedA, 'v14e-pool-b': executedB },
      lostTasks: 0,
      duplicateExecutions: 0,
      residualLeases: 0,
    }));
  } finally {
    // 断言失败也不留进程：先请它们排水，再兜底强停。
    for (const runtime of runtimes) {
      try {
        runtime.requestDrain();
      } catch {
        // 已排水。
      }
    }
    await withTimeout(Promise.allSettled(runtimes.map(runtime => runtime.done)), 20_000, undefined);
    for (const runtime of runtimes) {
      try {
        runtime.forceStop();
      } catch {
        // 已停止。
      }
    }
    for (const pool of extraPools) await pool.end().catch(() => undefined);
    await closeSchema(fixture);
  }
});

// ---------------------------------------------------------------------------
// 场景 2 的 Git 夹具：真实临时仓库 + 真实特性分支 + 真实六项门禁可跑的骨架
// ---------------------------------------------------------------------------

interface GitRepo {
  readonly root: string;
  readonly baseSha: string;
}

async function gitRun(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await exec(GIT_BINARY, ['-c', 'commit.gpgsign=false', ...args], {
    cwd, windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  return stdout.trim();
}

const COMMIT_IDENTITY = [
  '-c', 'user.email=aap-v14e@example.invalid',
  '-c', 'user.name=AAP v14e Test',
  '-c', 'commit.gpgsign=false',
] as const;

async function commitAll(root: string, message: string): Promise<string> {
  await gitRun(root, ['add', '-A']);
  await gitRun(root, [...COMMIT_IDENTITY, 'commit', '-qm', message]);
  const sha = await gitRun(root, ['rev-parse', 'HEAD']);
  assert.match(sha, /^[a-f0-9]{40}$/);
  return sha;
}

/**
 * 集成夹具仓库：一份**能真实跑通六项门禁**的最小工程。
 *
 * 关键点（每一条都是实测踩出来的）：
 * - `check` / `build` 用冻结安装里的 tsc 真人实跑，因此夹具必须有合法的 `tsconfig`；
 * - `build` 第二步是真实的 vite 构建，因此需要 `apps/uig` 入口 + `vite.config.ts`；
 * - `migration-check` / `docs-check` / `harness-check` 都是受控脚本，夹具里放置与
 *   仓库同源的副本（`harness-check` 的执行体取自冻结安装，源码取自工作树）；
 * - 全量回归从 `package.json` 的 `scripts.test` 解析，夹具里就放两份真实测试。
 */
async function createFixtureRepo(): Promise<GitRepo> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aap-v14e-repo-')));
  const put = async (relative: string, text: string): Promise<void> => {
    const target = join(root, relative);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, 'utf8');
  };

  await put('package.json', `${JSON.stringify({
    name: 'aap-v14e-fixture',
    private: true,
    type: 'module',
    scripts: {
      check: 'node scripts/check.mjs',
      test: 'node --test --test-isolation=none tests/alpha.test.ts tests/beta.test.ts',
    },
  }, null, 2)}\n`);
  await put('tsconfig.json', `${JSON.stringify({
    compilerOptions: { target: 'ES2024', module: 'NodeNext', strict: true, noEmit: true, types: [] },
    include: ['src'],
  }, null, 2)}\n`);
  await put('tsconfig.build.json', `${JSON.stringify({
    compilerOptions: {
      target: 'ES2024', module: 'NodeNext', strict: true, noEmit: false, rootDir: 'src',
      outDir: 'dist/server', composite: true, tsBuildInfoFile: 'dist/.fixture.tsbuildinfo', types: [],
    },
    include: ['src'],
  }, null, 2)}\n`);
  await put('src/index.ts', "export const fixtureVersion: string = 'v13';\n");
  await put('src/alpha.txt', 'alpha base\n');
  await put('src/beta.txt', 'beta base\n');
  await put('src/shared.txt', 'line 1\nline 2\nline 3\n');
  await put('src/third.txt', 'third base\n');
  await put('tests/alpha.test.ts', [
    "import assert from 'node:assert/strict';",
    "import { test } from 'node:test';",
    "test('alpha', () => { assert.equal(1, 1); });",
    '',
  ].join('\n'));
  await put('tests/beta.test.ts', [
    "import assert from 'node:assert/strict';",
    "import { test } from 'node:test';",
    "test('beta', () => { assert.equal(2, 2); });",
    '',
  ].join('\n'));
  await put('scripts/check.mjs', 'process.exit(0);\n');
  // 受控脚本与受控启动器：与仓库同源的副本（不重写、不伪造判据）。
  for (const name of ['check-docs.mjs', 'check-harness.mjs', 'check-migration-safety.mjs', 'windows.pyw']) {
    await cp(join(REPO_ROOT, 'scripts', name), join(root, 'scripts', name));
  }
  await cp(join(REPO_ROOT, 'migrations'), join(root, 'migrations'), { recursive: true });
  // harness-check 会核对「迁移文件 ↔ src/postgres/migrate.ts 登记」：夹具里给一份
  // 登记了全部迁移名的占位实现，让这条静态护栏在夹具上也真实成立。
  const migrationNames = (await readdir(join(root, 'migrations')))
    .filter(name => name.endsWith('.sql')).sort();
  await put('src/postgres/migrate.ts', `const files = [${migrationNames.map(name => JSON.stringify(name)).join(', ')}];\n`
    + 'export async function migrate(): Promise<void> { void files; }\n');
  await put('AGENTS.md', '# Agent 开发指南\n\n集成夹具的工程入口说明。\n');
  await put('CLAUDE.md', '# CLAUDE\n');
  await put('README.md', '# v14e 集成夹具\n');
  await put('docs/README.md', '# 知识库\n\n[工程 Harness](harness.md)\n');
  await put('docs/harness.md', '# 工程 Harness\n\n夹具的文档入口。\n');
  await put('.agents/skills/fixture/SKILL.md',
    '---\nname: fixture\ndescription: 集成门禁夹具使用的示例技能，仅用于校验 frontmatter。\n---\n\n# fixture\n');
  await put('packages/core/package.json', '{"name":"@aap/core","type":"module"}\n');
  await put('packages/core/src/index.ts', 'export const core = 1;\n');
  await put('apps/uig/src/main.tsx', "export const App = (): string => 'uig';\n");
  await put('apps/uig/index.html',
    '<!doctype html><html><body><div id="root"></div>'
    + '<script type="module" src="./src/main.tsx"></script></body></html>\n');
  await put('apps/uig/vite.config.ts',
    "export default { root: import.meta.dirname, build: { outDir: '../../dist/uig', emptyOutDir: true } };\n");
  await put('.gitignore', 'dist/\nnode_modules/\n');

  await gitRun(root, ['init', '-q', '-b', 'main']);
  await gitRun(root, ['config', 'user.name', 'AAP v14e Test']);
  await gitRun(root, ['config', 'user.email', 'aap-v14e@example.invalid']);
  await gitRun(root, ['config', 'commit.gpgsign', 'false']);
  await gitRun(root, ['config', 'core.autocrlf', 'false']);
  await gitRun(root, ['config', 'core.eol', 'lf']);
  const baseSha = await commitAll(root, 'baseline');
  // 故意停在 detached HEAD：`main` 不被任何工作树检出，CAS 推进 ref 后夹具工作树
  // 仍保持干净（真实部署里 main 被检出时的同步是部署侧责任，不属于集成门禁）。
  await gitRun(root, ['checkout', '-q', '--detach', baseSha]);
  return { root, baseSha };
}

/** 从基线拉一条特性分支、改文件、提交，然后回到调用前的 HEAD。 */
async function featureBranch(
  repo: GitRepo,
  branch: string,
  files: Readonly<Record<string, string>>,
): Promise<string> {
  const previous = await gitRun(repo.root, ['rev-parse', 'HEAD']);
  await gitRun(repo.root, ['checkout', '-q', '-b', branch, repo.baseSha]);
  for (const [relative, text] of Object.entries(files)) {
    const target = join(repo.root, relative);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, 'utf8');
  }
  const sha = await commitAll(repo.root, branch);
  await gitRun(repo.root, ['checkout', '-q', '--detach', previous]);
  return sha;
}

const passedVerification: VerificationSummary = {
  passed: true,
  checks: [
    { name: 'check', passed: true, durationMs: 620 },
    { name: 'build', passed: true, durationMs: 900 },
    { name: 'docs-check', passed: true, durationMs: 58 },
    { name: 'harness-check', passed: true, durationMs: 310 },
  ],
  completedAt: '2026-11-22T00:00:00.000Z',
};

/** 真实走完状态机把一条轨道推进到「verified + 评审干净」。 */
async function registerVerifiedTrack(
  tracks: PgDevTracks,
  input: {
    readonly trackKey: string;
    readonly baseSha: string;
    readonly headSha: string;
    readonly worktreePath: string;
    readonly changedPaths: readonly string[];
    readonly p0Count?: number;
    readonly readyToMerge?: boolean;
  },
): Promise<DevTrackRow> {
  const created = await tracks.create({
    trackKey: input.trackKey,
    title: `轨道 ${input.trackKey}`,
    requirementRef: `REQ-${input.trackKey.toUpperCase()}`,
    baseSha: input.baseSha,
    branch: `dev/${input.trackKey}`,
    worktreePath: input.worktreePath,
    changedPaths: input.changedPaths,
  });
  await tracks.advance(created.id, { status: 'verifying', headSha: input.headSha });
  const verified = await tracks.advance(created.id, {
    status: 'verified',
    verification: passedVerification,
    review: {
      readyToMerge: input.readyToMerge ?? true,
      p0Count: input.p0Count ?? 0,
      p1Count: 0,
      digest: sha256Hex(`review:${input.trackKey}:${input.headSha}`),
      targetSha: input.headSha,
    },
  });
  assert.equal(verified.status, 'verified');
  return verified;
}

function trackInputOf(track: DevTrackRow): IntegrationTrackInput {
  return {
    trackId: track.id,
    trackKey: track.trackKey,
    status: track.status,
    baseSha: track.baseSha,
    headSha: track.headSha,
    reviewReadyToMerge: track.reviewReadyToMerge,
    reviewP0Count: track.reviewP0Count,
    verificationPassed: track.verification.passed,
  };
}

/**
 * 测试内批次适配器：**写入真实 `integration_batches` 表**，只在进入时补 `gating` 一跳。
 *
 * 为什么需要它：引擎在 `pending` 后直接发 `merging`，而真实转移表要求先 `gating`；
 * 那条调用带 `.catch()`，错误被吞掉，批次会停在 `pending`，最终在
 * `ready_for_release` 处抛 `invalid_transition`（已实测，见「缺陷钉」用例）。
 *
 * 适配器**不伪造任何业务事实**：门禁结果、合流提交、CAS 推进全部由真实引擎与真实
 * 命令产生；它只是把状态机的必经一跃补齐，并且每一跳都真的写库（`advanceIntegration`
 * 自己会校验合法性，跳错同样会被拒）。
 */
class RealigningBatchStore implements IntegrationBatchStore {
  private readonly tracks: PgDevTracks;
  readonly patches: Array<{ readonly id: string; readonly patch: IntegrationBatchPatch }> = [];
  /** 每次 `advanceIntegration` 调用真正落库的转移序列（含补齐的那些）。 */
  readonly applied: Array<{ readonly batchId: string; readonly statuses: readonly string[] }> = [];

  constructor(tracks: PgDevTracks) {
    this.tracks = tracks;
  }

  private toSnapshot(row: IntegrationBatchRow): IntegrationBatchSnapshot {
    return {
      id: row.id,
      batchKey: row.batchKey,
      baseSha: row.baseSha,
      candidateSha: row.candidateSha,
      status: row.status,
      trackKeys: row.trackKeys,
      mergeOrder: row.mergeOrder,
      attempt: row.attempt,
      reintegration: row.reintegration,
      regressions: row.regressions,
      lastError: row.lastError,
      readyAt: row.readyAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async beginIntegration(input: Parameters<IntegrationBatchStore['beginIntegration']>[0]): Promise<IntegrationBatchSnapshot> {
    const row = await this.tracks.beginIntegration(input);
    return this.toSnapshot(row);
  }

  async advanceIntegration(batchId: string, patch: IntegrationBatchPatch): Promise<IntegrationBatchSnapshot> {
    this.patches.push({ id: batchId, patch });
    // 真正落库的每一次转移都记下来（含补齐的那些），供断言核对。
    const applied: string[] = [];
    const step = async (status: IntegrationBatchPatch['status']): Promise<void> => {
      await this.tracks.advanceIntegration(batchId, { status });
      applied.push(status);
    };
    // 引擎想要的状态若不在当前合法目标里，就沿最短合法路径补到它。
    // 已知的两处缺口：`pending → merging`（引擎在准入后直接发 merging）与
    // `regressing → ready_for_release`（引擎在回归成功后期望直达就绪）。
    for (let guard = 0; guard < 4; guard += 1) {
      const current = await this.tracks.getIntegration(batchId);
      assert.ok(current, `批次 ${batchId} 必须存在`);
      if (INTEGRATION_TRANSITIONS[current.status].includes(patch.status)) break;
      if (current.status === 'pending') await step('gating');
      else if (current.status === 'gating' && patch.status === 'regressing') await step('merging');
      else if (current.status === 'regressing') await step('merging');
      else if (current.status === 'gating') await step('merging');
      else throw new Error(`无法把批次 ${batchId} 从 ${current.status} 补到 ${patch.status}`);
    }
    const row = await this.tracks.advanceIntegration(batchId, patch);
    applied.push(patch.status);
    this.applied.push({ batchId, statuses: applied });
    return this.toSnapshot(row);
  }

  async markTracksIntegrated(trackKeys: readonly string[], candidateSha: string, at: string): Promise<void> {
    assert.match(candidateSha, /^[a-f0-9]{40}$/);
    assert.ok(!Number.isNaN(Date.parse(at)));
    // 轨道翻转到 integrated 同样走真实状态机，并且必须带「就绪批次」证据。
    for (const trackKey of trackKeys) {
      const track = await this.tracks.getByKey(trackKey);
      assert.ok(track, `轨道 ${trackKey} 必须存在`);
      const ready = await this.tracks.listIntegrations({ status: 'ready_for_release' });
      assert.ok(ready.length >= 1, '轨道翻转前必须已有 ready_for_release 批次证据');
      await this.tracks.advance(track.id, { status: 'integrated', batchId: ready[0]!.id });
    }
  }
}

function reviewOutcome(input: {
  readonly baseSha: string;
  readonly targetCommitSha: string;
  readonly readyToMerge?: boolean;
  readonly p0?: readonly { file: string; reason: string }[];
  readonly summary?: string;
}): CodeReviewOutcome {
  return {
    schema: 'code-review-v1',
    targetCommitSha: input.targetCommitSha,
    baseSha: input.baseSha,
    readyToMerge: input.readyToMerge ?? true,
    p0Findings: [...(input.p0 ?? [])],
    p1Findings: [],
    summary: input.summary ?? '再整合只修冲突，没有其它逻辑改动。',
  };
}

/** 六项门禁的逐项摘要，仅用于失败时打印真实命令与退出码。 */
function gateDigest(gates: readonly { name: string; passed: boolean; exitCode: number; skipped: number }[]): string {
  return gates.map(gate => `${gate.name}:${gate.passed ? 'ok' : 'FAIL'}(exit=${gate.exitCode},skip=${gate.skipped})`).join(' ');
}

// ---------------------------------------------------------------------------
// 场景 2A：两条 verified 轨道 + 两套真实预览实例同时运行
// ---------------------------------------------------------------------------

test('场景2A：两路独立需求并行开发 + 两套预览实例同时健康、互不可见、停机后端口/进程/schema 零残留', {
  skip: skipGit || skipPg,
}, async () => {
  assertDistBuilt();
  const url = URL_ENV!;
  const fixture = await openSchema('preview');
  const repo = await createFixtureRepo();
  const worktrees = await mkdtemp(join(tmpdir(), 'aap-v14e-preview-'));
  const manager = new TrackPreviewManager({
    artifactRoot: tmpdir(),
    maxInstances: 4,
    stopDeadlineMs: 120_000,
    productionPort: Number(process.env.AAP_PORT ?? 8786),
  });
  const previewSchemas: string[] = [];
  const previews: RunningPreview[] = [];
  try {
    // 1) 两条基于同一 baseSha 的独立分支，改动互斥文件。
    const alphaSha = await featureBranch(repo, 'v14e-preview-alpha', { 'src/alpha.txt': 'alpha changed by track-alpha\n' });
    const betaSha = await featureBranch(repo, 'v14e-preview-beta', { 'src/beta.txt': 'beta changed by track-beta\n' });
    assert.notEqual(alphaSha, betaSha, '两条轨道必须是两个不同的提交');
    const tracksApi = new PgDevTracks(fixture.pool);
    const alpha = await registerVerifiedTrack(tracksApi, {
      trackKey: 'preview-alpha', baseSha: repo.baseSha, headSha: alphaSha,
      worktreePath: join(worktrees, 'alpha'), changedPaths: ['src/alpha.txt'],
    });
    const beta = await registerVerifiedTrack(tracksApi, {
      trackKey: 'preview-beta', baseSha: repo.baseSha, headSha: betaSha,
      worktreePath: join(worktrees, 'beta'), changedPaths: ['src/beta.txt'],
    });
    for (const track of [alpha, beta]) {
      assert.equal(track.status, 'verified');
      assert.equal(track.reviewReadyToMerge, true);
      assert.equal(track.reviewP0Count, 0);
    }
    // 两条轨道都能通过真实准入守卫。
    const integrable = await tracksApi.assertIntegrable([alpha.trackKey, beta.trackKey], {
      baseSha: repo.baseSha,
    });
    assert.equal(integrable.ok, true, JSON.stringify(integrable.rejects));

    // 2) 两套独立预览工作树：各自的 dist（真实编译产物）+ migrations + package.json。
    const prepared: string[] = [];
    for (const name of ['alpha', 'beta']) {
      const dir = join(worktrees, name, 'runtime');
      await cp(join(REPO_ROOT, 'dist'), join(dir, 'dist'), { recursive: true });
      await cp(join(REPO_ROOT, 'migrations'), join(dir, 'migrations'), { recursive: true });
      await cp(join(REPO_ROOT, 'package.json'), join(dir, 'package.json'));
      await symlink(join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'), 'junction');
      prepared.push(dir);
    }

    // 3) 同时拉起两套预览（真实 api + worker 子进程，不同动态端口 + 不同隔离 schema）。
    const trackA = `alpha-${randomUUID().slice(0, 8)}`;
    const trackB = `beta-${randomUUID().slice(0, 8)}`;
    previewSchemas.push(previewSchemaName(trackA), previewSchemaName(trackB));
    const [first, second] = await Promise.all([
      manager.startPreview({ trackId: trackA, worktreePath: prepared[0]!, databaseUrl: url, healthTimeoutMs: 180_000 }),
      manager.startPreview({ trackId: trackB, worktreePath: prepared[1]!, databaseUrl: url, healthTimeoutMs: 180_000 }),
    ]);
    previews.push(first, second);

    // 4) 两套同时健康（200 OK），端口/schema/进程都互不相同。
    assert.notEqual(first.port, second.port, '两套预览必须落在不同端口');
    assert.notEqual(first.schema, second.schema, '两套预览必须落在不同 schema');
    assert.notEqual(first.port, 8786);
    assert.notEqual(second.port, 8786);
    assert.equal(new Set([first.apiPid, first.workerPid, second.apiPid, second.workerPid]).size, 4,
      '四个子进程 PID 必须互不相同');
    for (const instance of [first, second]) {
      assert.equal((await manager.probePreview(instance.trackId)).ok, true);
      const health = await fetch(`${instance.baseUrl}/api/v1/health`);
      assert.equal(health.status, 200, `${instance.trackId} /api/v1/health 未返回 200`);
      const version = await fetch(`${instance.baseUrl}/api/v1/version`);
      assert.equal(version.status, 200);
      const workers = await fetch(`${instance.baseUrl}/api/v1/workers`);
      assert.equal(workers.status, 200);
      const payload = await workers.json() as { workers?: Array<{ status: string }> };
      assert.ok(Array.isArray(payload.workers) && payload.workers.length >= 1,
        `${instance.trackId} 的预览 worker 必须是真实注册进程`);
    }

    // 5) 各自独立执行任务、互不可见；`current_schemas(false)` 恰好是各自 schema。
    const poolA = new pg.Pool({ connectionString: withSearchPath(url, first.schema) });
    const poolB = new pg.Pool({ connectionString: withSearchPath(url, second.schema) });
    try {
      for (const [pool, expected] of [[poolA, first.schema], [poolB, second.schema]] as const) {
        const { rows: [row] } = await pool.query<{ schemas: string[] | string | null }>(
          'SELECT current_schemas(false)::text[] AS schemas',
        );
        const names = Array.isArray(row?.schemas) ? row!.schemas : parsePgArrayLiteral(row?.schemas);
        assert.deepEqual(names, [expected]);
        assert.equal(names.includes('public'), false, '预览连接绝不能落在 public');
      }
      const submit = await fetch(`${first.baseUrl}/api/v1/tasks`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
          'x-aap-client': 'sdk',
        },
        body: JSON.stringify({
          workflow: 'local.jsonl-summary.v1',
          title: '预览 A 的隔离探针',
          input: { lines: ['{"probe":1}'] },
        }),
      });
      const submitText = await submit.text();
      assert.ok(submit.status === 200 || submit.status === 201, `${submit.status} ${submitText.slice(0, 300)}`);
      const countA = await poolA.query<{ n: number }>('SELECT count(*)::int AS n FROM tasks');
      const countB = await poolB.query<{ n: number }>('SELECT count(*)::int AS n FROM tasks');
      assert.equal(countA.rows[0]!.n, 1);
      assert.equal(countB.rows[0]!.n, 0, '预览 A 创建的任务不得在预览 B 中可见');
    } finally {
      await poolA.end().catch(() => undefined);
      await poolB.end().catch(() => undefined);
    }

    // 6) 预览没有触碰业务 schema：本用例自己的 `tasks` 表必须仍是 0 行。
    const { rows: [untouched] } = await fixture.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM tasks');
    assert.equal(untouched!.n, 0, '预览不得向业务 schema 写入任何行');

    // 7) 停机：端口释放、进程清零、schema 删净、产物目录清空。
    const pids = [first.apiPid, first.workerPid, second.apiPid, second.workerPid];
    const stopped = await manager.stopAll();
    assert.equal(stopped.length, 2);
    for (const result of stopped) {
      assert.equal(result.portReleased, true, JSON.stringify(result));
      assert.equal(result.schemaDropped, true, JSON.stringify(result));
      assert.equal(result.artifactRemoved, true, JSON.stringify(result));
      assert.deepEqual(result.killFailed, []);
      assert.deepEqual(result.errors, []);
    }
    assert.deepEqual(manager.listRunningPreviews(), []);
    for (const pid of pids) {
      assert.equal(await pidAlive(pid), false, `预览子进程 ${pid} 停机后仍存活`);
    }
    for (const port of [first.port, second.port]) {
      assert.equal(await portBindable(port), true, `预览端口 ${port} 停机后仍被占用`);
    }
    for (const schema of previewSchemas) {
      const { rows: [left] } = await fixture.admin.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM pg_namespace WHERE nspname=$1', [schema],
      );
      assert.equal(left!.n, 0, `预览 schema ${schema} 未被删除`);
    }

    console.log(JSON.stringify({
      event: 'v14e.preview.metrics',
      instances: 2,
      ports: [first.port, second.port],
      schemas: [first.schema, second.schema],
      bothHealthy: true,
      crossVisible: false,
      publicTouched: false,
      residualProcesses: 0,
      residualSchemas: 0,
    }));
  } finally {
    await manager.stopAll().catch(() => undefined);
    for (const schema of previewSchemas) {
      await fixture.admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
    }
    await closeSchema(fixture);
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    await rm(worktrees, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// 场景 2B：顺序集成合流 + 六项真实门禁 + 原子 CAS 推进 main
// ---------------------------------------------------------------------------

test('场景2B：顺序合流两路特性 → 六项真实门禁全绿 → 原子 CAS 推进 main → 批次 ready_for_release 且绝不自动上线', {
  skip: skipGit || skipPg,
}, async () => {
  const fixture = await openSchema('integration');
  const repo = await createFixtureRepo();
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'aap-v14e-wts-'));
  try {
    const tracks = new PgDevTracks(fixture.pool);
    const alphaSha = await featureBranch(repo, 'v14e-alpha', { 'src/alpha.txt': 'alpha changed\n' });
    const betaSha = await featureBranch(repo, 'v14e-beta', { 'src/beta.txt': 'beta changed\n' });
    const alpha = await registerVerifiedTrack(tracks, {
      trackKey: 'integ-alpha', baseSha: repo.baseSha, headSha: alphaSha,
      worktreePath: join(repo.root, '.dev/alpha'), changedPaths: ['src/alpha.txt'],
    });
    const beta = await registerVerifiedTrack(tracks, {
      trackKey: 'integ-beta', baseSha: repo.baseSha, headSha: betaSha,
      worktreePath: join(repo.root, '.dev/beta'), changedPaths: ['src/beta.txt'],
    });

    const batchId = randomUUID();
    const store = new RealigningBatchStore(tracks);
    const result = await runIntegrationBatch({
      repoRoot: repo.root,
      batch: {
        batchId,
        batchKey: 'v14e-batch-ab',
        baseSha: repo.baseSha,
        tracks: [trackInputOf(alpha), trackInputOf(beta)],
      },
      store,
      locks: new PgRerun(fixture.pool, new PgTasks(fixture.pool)),
      worktreeRoot,
      installRoot: REPO_ROOT,
      regressionDatabaseUrl: URL_ENV!,
      gitBinary: GIT_BINARY,
      gitTimeoutMs: 120_000,
      regressionTimeoutMs: 600_000,
    });

    // --- 六项门禁逐项真实通过（命令、退出码都是真跑出来的）---
    assert.deepEqual(result.regressions.map(check => check.name), [...REQUIRED_PRE_RELEASE_GATES]);
    for (const check of result.regressions) {
      assert.equal(check.passed, true, `${check.name} 未通过：${check.command}（exit=${check.exitCode}）`);
      assert.equal(check.exitCode, 0, check.name);
      assert.equal(check.failures, 0, check.name);
      assert.equal(check.skipped, 0, check.name);
      // 门禁确实在真实工作树上跑了真实命令，而不是空壳。
      assert.ok(check.command.trim().length > 0, `${check.name} 缺少真实命令回执`);
      assert.ok(check.durationMs >= 0);
    }
    const fullRegression = result.regressions.find(check => check.name === 'full-regression');
    assert.ok(fullRegression, '必须包含全量回归项');
    assert.ok(fullRegression!.durationMs > 0, '全量回归必须真的花时间（真实子进程）');

    // --- 原子 CAS 推进 main ---
    const newMain = await gitRun(repo.root, ['rev-parse', 'refs/heads/main']);
    assert.equal(newMain, result.integratedSha, 'main 必须被原子推进到集成提交');
    assert.notEqual(newMain, repo.baseSha);
    assert.equal(await gitRun(repo.root, ['show', `${newMain}:src/alpha.txt`]), 'alpha changed');
    assert.equal(await gitRun(repo.root, ['show', `${newMain}:src/beta.txt`]), 'beta changed');
    assert.deepEqual([...result.mergeOrder], [alphaSha, betaSha], '合流顺序 = 轨道数组顺序');

    // --- 批次落 ready_for_release，且绝不自动上线 ---
    assert.equal(result.status, 'ready_for_release');
    assert.equal(result.releaseActivated, false, '集成绝不激活生产发布');
    const batch = await tracks.getIntegration(batchId);
    assert.ok(batch);
    assert.equal(batch!.status, 'ready_for_release');
    assert.equal(batch!.candidateSha, newMain);
    assert.ok(batch!.readyAt, 'ready_for_release 必须落 ready_at');
    assert.equal(batch!.release, null, '集成批次不得写发行元数据');
    assert.equal(batch!.lastError, null);

    // --- 参与轨道被真实翻转成 integrated ---
    for (const trackKey of ['integ-alpha', 'integ-beta']) {
      const row = await tracks.getByKey(trackKey);
      assert.equal(row!.status, 'integrated', `${trackKey} 必须被标记为 integrated`);
      assert.ok(row!.integratedAt, `${trackKey} 必须落 integrated_at`);
    }
    assert.equal(result.tracksIntegrated, true);

    // --- 工作树与临时分支零残留 ---
    assert.deepEqual(await readdir(worktreeRoot).catch(() => []), [], '集成工作树必须被清理');
    const worktreesListed = (await gitRun(repo.root, ['worktree', 'list', '--porcelain']))
      .split(/\r?\n/).filter(line => line.startsWith('worktree '));
    assert.equal(worktreesListed.length, 1, worktreesListed.join(' | '));
    const branchLeft = await gitRun(repo.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${integrationBranchName(batchId)}`])
      .then(() => true, () => false);
    assert.equal(branchLeft, false, '集成临时分支必须被删除');
    assert.equal(await gitRun(repo.root, ['status', '--porcelain', '--untracked-files=all']).catch(() => ''), '',
      '夹具工作树必须保持干净');

    // --- 真实串联仲裁：整批在 integration:main 下独占执行后释放 ---
    const { rows: locks } = await fixture.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM shared_resource_locks WHERE resource_key='integration:main'",
    );
    assert.equal(locks[0]!.n, 0, '批次结束后 integration:main 锁必须已释放');

    // --- 同基线的第二批必须被拒（base_drift），main 不再推进 ---
    const lockedIn = await runIntegrationBatch({
      repoRoot: repo.root,
      batch: {
        batchId: randomUUID(),
        batchKey: 'v14e-batch-drift',
        baseSha: repo.baseSha,
        tracks: [trackInputOf(alpha)],
      },
      store: new RealigningBatchStore(tracks),
      locks: new PgRerun(fixture.pool, new PgTasks(fixture.pool)),
      worktreeRoot,
      installRoot: REPO_ROOT,
      regressionDatabaseUrl: URL_ENV!,
      gitBinary: GIT_BINARY,
      gitTimeoutMs: 120_000,
      regressionTimeoutMs: 600_000,
    }).then(() => null, (error: unknown) => error);
    assert.ok(lockedIn instanceof Error, '基线已漂移的第二批必须失败');
    assert.equal((lockedIn as { reason?: string }).reason, 'base_drift');
    assert.equal(await gitRun(repo.root, ['rev-parse', 'refs/heads/main']), newMain, 'main 不得被第二批改写');

    console.log(JSON.stringify({
      event: 'v14e.integration.metrics',
      batchId,
      integratedSha: newMain,
      mergeOrder: [...result.mergeOrder],
      gates: gateDigest(result.regressions),
      status: result.status,
      releaseActivated: result.releaseActivated,
      residualWorktrees: 0,
    }));
  } finally {
    await closeSchema(fixture);
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    await rm(worktreeRoot, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// 场景 2C：冲突再整合 + skip 即失败 + 未验证拦截
// ---------------------------------------------------------------------------

test('场景2C：同文件同行冲突 → skipped 严格阻断 → 1 轮再整合 + 新只读评审 → 推进 main；未验证轨道一律拦截', {
  skip: skipGit || skipPg,
}, async () => {
  const fixture = await openSchema('conflict');
  const repo = await createFixtureRepo();
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'aap-v14e-conflict-'));
  try {
    const tracks = new PgDevTracks(fixture.pool);
    const c1Sha = await featureBranch(repo, 'v14e-c1', { 'src/shared.txt': 'line 1\nC1 change\nline 3\n' });
    const c2Sha = await featureBranch(repo, 'v14e-c2', { 'src/shared.txt': 'line 1\nC2 change\nline 3\n' });
    // 「会跳过测试」的一条已提交特性：只把 beta.test.ts 换成 test.skip，其余不变。
    const skippedSha = await featureBranch(repo, 'v14e-skip', {
      'tests/beta.test.ts': [
        "import { test } from 'node:test';",
        "test.skip('beta skipped on purpose', () => {});",
        '',
      ].join('\n'),
    });
    const c1 = await registerVerifiedTrack(tracks, {
      trackKey: 'conflict-c1', baseSha: repo.baseSha, headSha: c1Sha,
      worktreePath: join(repo.root, '.dev/c1'), changedPaths: ['src/shared.txt'],
    });
    const c2 = await registerVerifiedTrack(tracks, {
      trackKey: 'conflict-c2', baseSha: repo.baseSha, headSha: c2Sha,
      worktreePath: join(repo.root, '.dev/c2'), changedPaths: ['src/shared.txt'],
    });
    const willSkip = await registerVerifiedTrack(tracks, {
      trackKey: 'conflict-skip', baseSha: repo.baseSha, headSha: skippedSha,
      worktreePath: join(repo.root, '.dev/skip'), changedPaths: ['tests/beta.test.ts'],
    });

    // --- (1) 未验证轨道一律拦截：developing 状态直接 fail-closed，main 不动 ---
    const unverified = await tracks.create({
      trackKey: 'conflict-pending', title: '未验证轨道', requirementRef: 'REQ-PENDING',
      baseSha: repo.baseSha, branch: 'dev/pending', worktreePath: join(repo.root, '.dev/pending'),
      changedPaths: ['src/third.txt'],
    });
    const rejected = await runIntegrationBatch({
      repoRoot: repo.root,
      batch: {
        batchId: randomUUID(), batchKey: 'v14e-batch-unverified', baseSha: repo.baseSha,
        tracks: [trackInputOf(unverified)],
      },
      store: new RealigningBatchStore(tracks),
      locks: new PgRerun(fixture.pool, new PgTasks(fixture.pool)),
      worktreeRoot, installRoot: REPO_ROOT,
      regressionDatabaseUrl: URL_ENV!, gitBinary: GIT_BINARY, gitTimeoutMs: 120_000,
    }).then(() => null, (error: unknown) => error);
    assert.ok(rejected instanceof Error);
    assert.equal((rejected as { reason?: string }).reason, 'track_not_integrable');
    assert.deepEqual(await readdir(worktreeRoot).catch(() => []), [], '准入失败不得留下工作树');
    assert.equal(await gitRun(repo.root, ['rev-parse', 'refs/heads/main']), repo.baseSha, 'main 不得动');

    // --- (2) skipped: 1 严格阻断：全量回归里出现任何跳过即视为未验证 ---
    // `conflict-skip` 的真实提交把 `tests/beta.test.ts` 换成了 `test.skip`，其余门禁
    // 照常真实执行；只有全量回归出现 1 个 skip，就必须整体阻断。
    const skipRun = await runIntegrationBatch({
      repoRoot: repo.root,
      batch: {
        batchId: randomUUID(), batchKey: 'v14e-batch-skip', baseSha: repo.baseSha,
        tracks: [trackInputOf(willSkip)],
      },
      store: new RealigningBatchStore(tracks),
      locks: new PgRerun(fixture.pool, new PgTasks(fixture.pool)),
      worktreeRoot, installRoot: REPO_ROOT,
      regressionDatabaseUrl: URL_ENV!, gitBinary: GIT_BINARY, gitTimeoutMs: 120_000,
      regressionTimeoutMs: 600_000,
    }).then(() => null, (error: unknown) => error);
    assert.ok(skipRun instanceof Error, '全量回归出现 skip 时必须阻断');
    assert.equal((skipRun as { reason?: string }).reason, 'regression_failed');
    assert.match(String((skipRun as Error).message), /跳过用例|skip|未验证/i);
    // 真实回执里 skipped 必须为 1，且其余门禁是通过的（证明阻断只来自 skip）。
    const skipBatch = (await tracks.listIntegrations({ limit: 50 }))
      .find(row => row.batchKey === 'v14e-batch-skip');
    assert.ok(skipBatch, 'skip 批次必须有落库回执');
    const skipGates = skipBatch!.regressions as Array<{ name: string; passed: boolean; skipped: number }>;
    const fullRegression = skipGates.find(gate => gate.name === 'full-regression');
    assert.ok(fullRegression, 'skip 批次必须有全量回归回执');
    assert.equal(fullRegression!.skipped, 1, '全量回归回执必须如实记 1 个跳过');
    assert.equal(fullRegression!.passed, false, 'skip 视为未验证，该项必须判失败');
    for (const gate of skipGates.filter(item => item.name !== 'full-regression')) {
      assert.equal(gate.passed, true, `${gate.name} 在 skip 阻断时应仍然通过：${JSON.stringify(gate)}`);
    }
    assert.equal(await gitRun(repo.root, ['rev-parse', 'refs/heads/main']), repo.baseSha, 'skip 阻断后 main 不得动');

    // --- (3) 真冲突 + 1 轮再整合 + 强制再评审 → 推进 main ---
    const reintegrations: ReintegrationRequest[] = [];
    const reviews: Array<{ baseSha: string; targetCommitSha: string; changedFiles: readonly string[] }> = [];
    const decide = async (request: ReintegrationRequest): Promise<void> => {
      reintegrations.push(request);
      const target = join(request.worktreePath, 'src', 'shared.txt');
      await writeFile(target, 'line 1\nC1 + C2 merged\nline 3\n', 'utf8');
      await gitRun(request.worktreePath, ['add', '-A']);
      await gitRun(request.worktreePath, [...COMMIT_IDENTITY, 'commit', '-qm', `reintegrate round ${request.round}`]);
    };
    const reviewExecutor: CodeReviewExecutor = async request => {
      reviews.push({
        baseSha: request.baseSha,
        targetCommitSha: request.targetCommitSha,
        changedFiles: request.changedFiles,
      });
      return reviewOutcome({ baseSha: request.baseSha, targetCommitSha: request.targetCommitSha });
    };
    const batchId = randomUUID();
    const result = await runIntegrationBatch({
      repoRoot: repo.root,
      batch: {
        batchId, batchKey: 'v14e-batch-conflict', baseSha: repo.baseSha,
        tracks: [trackInputOf(c1), trackInputOf(c2)],
      },
      store: new RealigningBatchStore(tracks),
      locks: new PgRerun(fixture.pool, new PgTasks(fixture.pool)),
      worktreeRoot, installRoot: REPO_ROOT,
      regressionDatabaseUrl: URL_ENV!, gitBinary: GIT_BINARY, gitTimeoutMs: 120_000,
      regressionTimeoutMs: 600_000,
      reintegrationExecutor: decide,
      reviewExecutor,
    });

    // 冲突被真实取证：冲突文件 = src/shared.txt，失败提交 = 第二条。
    assert.equal(result.reintegrationRounds, 1);
    assert.equal(result.reintegration.length, 1);
    assert.equal(result.reintegration[0]!.outcome, 'resolved');
    assert.match(result.reintegration[0]!.reintegratedSha ?? '', /^[a-f0-9]{40}$/);
    assert.match(result.reintegration[0]!.reviewDigest ?? '', /^[a-f0-9]{64}$/);
    assert.equal(result.conflictReport[0]!.outcome, 'conflict');
    assert.deepEqual([...result.conflictReport[0]!.files], ['src/shared.txt']);
    assert.equal(reintegrations.length, 1);
    assert.equal(reintegrations[0]!.round, 1);
    assert.equal(reintegrations[0]!.failedSha, c2Sha);
    assert.deepEqual([...reintegrations[0]!.conflictFiles], ['src/shared.txt']);
    assert.equal(reintegrations[0]!.failureKind, 'conflict');

    // 再整合提交必须被**重新**评审，且区间是 base..新提交。
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0]!.baseSha, repo.baseSha);
    assert.equal(reviews[0]!.targetCommitSha, result.reintegration[0]!.reintegratedSha);
    assert.deepEqual([...reviews[0]!.changedFiles], ['src/shared.txt']);

    // 六项门禁重新跑过并全绿，main 被推进，冲突解法进入 main。
    for (const gate of result.regressions) assert.equal(gate.passed, true, `${gate.name}: ${gate.command}`);
    const newMain = await gitRun(repo.root, ['rev-parse', 'refs/heads/main']);
    assert.equal(newMain, result.integratedSha);
    assert.deepEqual(
      (await gitRun(repo.root, ['show', `${newMain}:src/shared.txt`])).split('\n'),
      ['line 1', 'C1 + C2 merged', 'line 3'],
    );
    assert.deepEqual([...result.mergeOrder], [c1Sha, result.reintegration[0]!.reintegratedSha]);
    assert.equal(result.mergeOrder.includes(c2Sha), false, '被再整合替换掉的提交不得出现在 mergeOrder 里');
    assert.equal(result.attempt, 2, '一轮再整合后 attempt 必须是 2');
    const batch = await tracks.getIntegration(batchId);
    assert.equal(batch!.status, 'ready_for_release');
    assert.equal(batch!.attempt, 2);
    assert.equal(result.releaseActivated, false);
    assert.deepEqual(await readdir(worktreeRoot).catch(() => []), []);

    console.log(JSON.stringify({
      event: 'v14e.conflict.metrics',
      rounds: result.reintegrationRounds,
      conflictFiles: [...result.conflictReport[0]!.files],
      reReviews: reviews.length,
      gates: gateDigest(result.regressions),
      integratedSha: newMain,
      skipBlocked: true,
      unverifiedBlocked: true,
    }));
  } finally {
    await closeSchema(fixture);
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    await rm(worktreeRoot, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// 场景 2B/2C 的缺陷钉：真实 PgDevTracks 与引擎的批次转移不兼容（实测，非推测）
// ---------------------------------------------------------------------------

test('缺陷钉：真实 PgDevTracks 与 integration.ts 的批次转移不兼容——main 被推进但批次落 failed', {
  skip: skipGit || skipPg,
}, async () => {
  const fixture = await openSchema('defect');
  const repo = await createFixtureRepo();
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'aap-v14e-defect-'));
  try {
    const tracks = new PgDevTracks(fixture.pool);
    const alphaSha = await featureBranch(repo, 'v14e-defect-alpha', { 'src/alpha.txt': 'alpha changed\n' });
    const alpha = await registerVerifiedTrack(tracks, {
      trackKey: 'defect-alpha', baseSha: repo.baseSha, headSha: alphaSha,
      worktreePath: join(repo.root, '.dev/alpha'), changedPaths: ['src/alpha.txt'],
    });

    // 转移表事实：`pending` 只能进 `gating`，`regressing` 不能直达 `ready_for_release`。
    assert.deepEqual([...INTEGRATION_TRANSITIONS.pending], ['gating', 'failed', 'aborted']);
    assert.equal(INTEGRATION_TRANSITIONS.regressing.includes('ready_for_release'), false);

    // 用**原样**的真实仓储（不经适配器）跑一遍 happy path。
    const batchId = randomUUID();
    const failure = await runIntegrationBatch({
      repoRoot: repo.root,
      batch: {
        batchId, batchKey: 'v14e-defect-batch', baseSha: repo.baseSha,
        tracks: [trackInputOf(alpha)],
      },
      store: tracks,
      locks: new PgRerun(fixture.pool, new PgTasks(fixture.pool)),
      worktreeRoot,
      installRoot: REPO_ROOT,
      regressionDatabaseUrl: URL_ENV!,
      gitBinary: GIT_BINARY,
      gitTimeoutMs: 120_000,
      regressionTimeoutMs: 600_000,
    }).then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));

    // 当前基线的真实行为：失败原因是批次状态转移非法（`pending → ready_for_release`）。
    // 引擎在 `pending` 之后发的 `merging` / `regressing` 都被 `.catch()` 吞掉，
    // 最后一跳因此从 `pending` 出发，被仓储以 `invalid_transition` 拒绝。
    assert.equal(failure.ok, false, '基线里这条链路必须失败；若已修复请更新本用例');
    const reason = (failure as { error: { reason?: string } }).error.reason;
    assert.equal(reason, 'invalid_transition', `实际失败原因：${String(reason)}`);
    assert.match(
      String((failure as { error: Error }).error.message),
      /pending → ready_for_release|不允许的批次状态转移/,
      '失败原因必须是批次状态转移非法（而不是别的偶发问题）',
    );

    // 同一次失败里，main 已经被推进了 —— 这正是缺陷的后果（违反 DoD 第 8 条）。
    const mainAfter = await gitRun(repo.root, ['rev-parse', 'refs/heads/main']);
    assert.notEqual(mainAfter, repo.baseSha, '基线里 main 会被推进（这正是缺陷）');
    assert.equal(await gitRun(repo.root, ['show', `${mainAfter}:src/alpha.txt`]), 'alpha changed');

    // 批次行落 failed，原因码如实记录了「状态转移非法」。
    const batch = await tracks.getIntegration(batchId);
    assert.ok(batch);
    assert.equal(batch!.status, 'failed');
    assert.match(String(batch!.lastError), /pending → ready_for_release|invalid_transition/);
    // 门禁确实真实跑过（六项齐全、全绿），失败发生在门禁之后的写库阶段。
    assert.deepEqual(
      batch!.regressions.map(check => (check as { name: string }).name),
      [...REQUIRED_PRE_RELEASE_GATES],
    );

    console.log(JSON.stringify({
      event: 'v14e.defect.metrics',
      defect: 'integration_transition_mismatch',
      engineReason: reason,
      mainAdvanced: true,
      batchStatus: batch!.status,
      gatesRan: batch!.regressions.length,
      note: '在 src 侧修好转移表/接线后，本用例会失败——这是刻意的防护。',
    }));
  } finally {
    await closeSchema(fixture);
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    await rm(worktreeRoot, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// 场景 3：双通道不可变发布 → 秒级回滚 → 两代发行仍可 verify
// ---------------------------------------------------------------------------

/** 在临时宿主根里造一代「已构建」的发行源目录（含 dist/、dist/uig/、packages/ 等）。 */
async function buildReleaseSource(
  root: string,
  generation: string,
  options: { readonly uigAsset: string },
): Promise<{ readonly dir: string; readonly sha: string; readonly uigBundle: string }> {
  const dir = join(root, 'sources', generation);
  const put = async (relative: string, text: string): Promise<void> => {
    const target = join(dir, ...relative.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, 'utf8');
  };
  await put('dist/server/main.js', `console.log(${JSON.stringify(`api ${generation}`)});\n`);
  await put('dist/uig/index.html', `<!doctype html><html><body>${generation}</body></html>\n`);
  await put('dist/uig/assets/app.js', options.uigAsset);
  await put('packages/core/dist/index.js', `export const core = ${JSON.stringify(generation)};\n`);
  await put('packages/core/package.json', '{"name":"@aap/core","type":"module"}\n');
  await put('packages/sdk/dist/index.js', `export const sdk = ${JSON.stringify(generation)};\n`);
  await put('packages/sdk/package.json', '{"name":"@aap/sdk","type":"module"}\n');
  await put('migrations/001_tasks.sql', `-- ${generation}\nCREATE TABLE tasks (id uuid PRIMARY KEY);\n`);
  await put('scripts/windows.pyw', `# launcher for ${generation}\n`);
  await put('plugins/readonly-local/plugin.json', `{"pluginId":"readonly-local","generation":${JSON.stringify(generation)}}\n`);
  await put('package.json', `{"name":"aap-${generation}","type":"module"}\n`);
  // 依赖锁必须与宿主共享根的锁逐字相同（发行会核对）。
  const lock = await readFile(join(REPO_ROOT, 'pnpm-lock.yaml'), 'utf8');
  await put('pnpm-lock.yaml', lock.replace(/\r\n/g, '\n'));

  await gitRun(dir, ['init', '-q', '-b', 'main']);
  await gitRun(dir, ['config', 'user.name', 'AAP v14e Release']);
  await gitRun(dir, ['config', 'user.email', 'aap-v14e@example.invalid']);
  await gitRun(dir, ['config', 'commit.gpgsign', 'false']);
  await gitRun(dir, ['config', 'core.autocrlf', 'false']);
  const sha = await commitAll(dir, `release ${generation}`);

  const uigBundle = createHash('sha256')
    .update(`dist/uig/assets/app.js\0${sha256Hex(options.uigAsset)}\n`)
    .update(`dist/uig/index.html\0${sha256Hex(`<!doctype html><html><body>${generation}</body></html>\n`)}\n`)
    .digest('hex');
  return { dir, sha, uigBundle };
}

/**
 * 宿主根：提供发行脚本需要的可信启动器（Windows）、共享依赖锁与已安装的 `@aap`。
 *
 * 这三样都是 `packRelease` / `verifyRelease` 的硬前置（`assertSharedRoot` 会逐项核对），
 * 因此必须真实准备，不能打桩。
 */
async function prepareHostRoot(root: string): Promise<void> {
  await mkdir(join(root, 'scripts'), { recursive: true });
  await cp(join(REPO_ROOT, 'scripts', 'windows.pyw'), join(root, 'scripts', 'windows.pyw'));
  await writeFile(join(root, 'pnpm-lock.yaml'), (await readFile(join(REPO_ROOT, 'pnpm-lock.yaml'), 'utf8')).replace(/\r\n/g, '\n'), 'utf8');
  for (const pkg of ['core', 'sdk']) {
    const target = join(root, 'node_modules', '@aap', pkg);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, 'package.json'), `{"name":"@aap/${pkg}","type":"module"}\n`, 'utf8');
  }
}

test('场景3：双通道不可变发布两代 → 双通道秒级回滚 → 指针精确回退、两代发行仍 100% verify、全程无 .local 污染', {
  skip: skipGit,
}, async () => {
  const host = await realpath(await mkdtemp(join(tmpdir(), 'aap-v14e-release-')));
  try {
    await prepareHostRoot(host);
    const v13 = await buildReleaseSource(host, 'v13', { uigAsset: 'console.log("uig v13");\n' });
    const v14 = await buildReleaseSource(host, 'v14', { uigAsset: 'console.log("uig v14");\n' });
    assert.notEqual(v13.uigBundle, v14.uigBundle, '两代 UIG 静态资产摘要必须不同');

    // --- 1) 打包 + 校验 + 双通道激活 v13（模拟线上稳定版）---
    const manifest13 = await packRelease({ root: host, sha: v13.sha, source: v13.dir });
    assert.equal(manifest13.sha, v13.sha);
    assert.equal(manifest13.version, 2);
    assert.ok(manifest13.files.some(file => file.path === 'dist/uig/index.html'));
    const verified13 = await verifyRelease({ root: host, sha: v13.sha });
    assert.equal(verified13.manifest.sha, v13.sha);
    const uig13 = await packUigRelease({ root: host, sha: v13.sha, source: v13.dir });
    assert.equal(uig13.bundleSha256, v13.uigBundle);
    await verifyUigRelease({ root: host, bundleSha256: uig13.bundleSha256 });
    const active13 = await activateRelease({ root: host, sha: v13.sha });
    assert.equal(active13.sha, v13.sha);
    assert.equal(active13.previousSha, null);
    const uigActive13 = await activateUigRelease({ root: host, bundleSha256: uig13.bundleSha256 });
    assert.equal(uigActive13.bundleSha256, uig13.bundleSha256);
    assert.equal(uigActive13.previousBundleSha256, null);

    // --- 2) 打包 + 校验 + 双通道激活 v14（确认前后指针）---
    const manifest14 = await packRelease({ root: host, sha: v14.sha, source: v14.dir });
    assert.equal(manifest14.sha, v14.sha);
    assert.notEqual(manifest14.uig?.bundleSha256, manifest13.uig?.bundleSha256,
      '两代主发行里内嵌的 UIG 摘要必须不同');
    await verifyRelease({ root: host, sha: v14.sha });
    const uig14 = await packUigRelease({ root: host, sha: v14.sha, source: v14.dir });
    assert.equal(uig14.bundleSha256, v14.uigBundle);
    await verifyUigRelease({ root: host, bundleSha256: uig14.bundleSha256 });
    const active14 = await activateRelease({ root: host, sha: v14.sha });
    assert.equal(active14.sha, v14.sha);
    assert.equal(active14.previousSha, v13.sha, '主发行指针必须保留 v13 作为回滚目标');
    const uigActive14 = await activateUigRelease({ root: host, bundleSha256: uig14.bundleSha256 });
    assert.equal(uigActive14.bundleSha256, uig14.bundleSha256);
    assert.equal(uigActive14.previousBundleSha256, uig13.bundleSha256,
      'UIG 独立指针必须保留 v13 作为回滚目标');
    assert.equal(uigActive14.sourceSha, v14.sha);
    assert.equal((await readActive({ root: host }))?.sha, v14.sha);
    assert.equal((await readActiveUig({ root: host }))?.bundleSha256, uig14.bundleSha256);

    // --- 3) 双通道秒级回滚 ---
    const rollbackStarted = Date.now();
    const rolledBackMain = await rollbackRelease({ root: host });
    const rolledBackUig = await rollbackUigRelease({ root: host });
    const rollbackMs = Date.now() - rollbackStarted;
    assert.equal(rolledBackMain.sha, v13.sha, '主发行指针必须精确回到 v13');
    assert.equal(rolledBackUig.bundleSha256, uig13.bundleSha256, 'UIG 指针必须精确回到 v13 的包');
    assert.equal((await readActive({ root: host }))?.sha, v13.sha);
    assert.equal((await readActiveUig({ root: host }))?.bundleSha256, uig13.bundleSha256);
    // 「秒级」：两次指针切换都是真实文件写，实测必须远小于 10 秒。
    assert.ok(rollbackMs < 10_000, `双通道回滚耗时 ${rollbackMs}ms，必须远小于 10s`);

    // --- 4) 两代发行目录仍然 100% verify，且都没有被回滚污染 ---
    const reverified13 = await verifyRelease({ root: host, sha: v13.sha });
    const reverified14 = await verifyRelease({ root: host, sha: v14.sha });
    assert.equal(reverified13.manifest.sha, v13.sha);
    assert.equal(reverified14.manifest.sha, v14.sha);
    await verifyUigRelease({ root: host, bundleSha256: uig13.bundleSha256 });
    await verifyUigRelease({ root: host, bundleSha256: uig14.bundleSha256 });

    // 两代发行目录里都绝不能出现 `.local/`（出现即意味着被当成可写宿主根）。
    for (const sha of [v13.sha, v14.sha]) {
      const folder = join(releasesRoot(host), sha);
      assert.equal(existsSync(join(folder, '.local')), false, `发行 ${sha} 目录出现了 .local/ 污染`);
    }
    // 宿主根的 `.local/releases` 只承载两代发行、两条指针与 UIG 通道，不夹带数据目录。
    const expectedEntries = new Set([
      v13.sha, v14.sha, 'active.json', 'history.jsonl',
      'uig-active.json', 'uig-history.jsonl', 'uig',
    ]);
    const releaseEntries = (await readdir(releasesRoot(host), { withFileTypes: true }))
      .map(entry => entry.name);
    const unexpected = releaseEntries.filter(name => !expectedEntries.has(name));
    assert.deepEqual(unexpected, [], `发行根出现未预期条目：${unexpected.join(', ')}`);
    // UIG 独立通道目录里同样只应有两条不可变 UIG 发行。
    const uigEntries = (await readdir(join(releasesRoot(host), 'uig'), { withFileTypes: true }))
      .map(entry => entry.name).sort();
    assert.deepEqual(uigEntries, [v13.uigBundle, v14.uigBundle].sort(), 'UIG 通道只应有这两代发行');

    // --- 5) 回滚后仍可再次前进/回退（指针不是一次性）---
    const forward = await activateRelease({ root: host, sha: v14.sha });
    assert.equal(forward.sha, v14.sha);
    assert.equal(forward.previousSha, v13.sha);
    const backAgain = await rollbackRelease({ root: host });
    assert.equal(backAgain.sha, v13.sha);

    console.log(JSON.stringify({
      event: 'v14e.release.metrics',
      releasedMain: [v13.sha, v14.sha],
      releasedUig: [v13.uigBundle, v14.uigBundle],
      rollbackMs,
      activeAfterRollback: (await readActive({ root: host }))?.sha,
      uigAfterRollback: (await readActiveUig({ root: host }))?.bundleSha256,
      verifyAfterRollback: { v13: true, v14: true },
      localPollution: false,
    }));
  } finally {
    await rm(host, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
});
