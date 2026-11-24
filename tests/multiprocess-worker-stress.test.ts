import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import pg from 'pg';
import type { Claim, JsonObject } from '@aap/core';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks, type Workflow } from '../src/postgres/tasks.ts';
import { PgWorkerRegistry } from '../src/postgres/workers.ts';

/**
 * M4（v13）Wave 2B · 多进程 Worker 故障转移与优雅排水真实压测（v13g）。
 *
 * 本文件有两个身份：
 * - 被 `node --test` 加载时（父进程）：注册两个用例，用**真实独立 OS 子进程**做压测。
 * - 被父进程用绝对 `process.execPath` 拉起时（`AAP_MP_STRESS_CHILD` 已设置）：
 *   先执行 `childMain` 再 `process.exit`，因此不会注册任何 `node:test` 用例。
 *
 * 为什么必须是独立进程：`claimFairStep` / `reapDeadWorkerLeases` 的故障转移语义
 * 只有跨进程才成立——同进程内伪造「崩溃」永远能改回内存状态。这里被强杀的
 * Worker 是真正被 `TerminateProcess` 掉的操作系统进程，它的心跳、PG 连接与
 * 在途执行同时消失，剩下的 Worker 必须在库层接管。
 *
 * 全流程只使用：
 * - 隔离 PostgreSQL schema（`aap_mp_*`，用例结束 `DROP SCHEMA CASCADE`），
 *   绝不落 `public`；
 * - `spawn(process.execPath, …)` + `windowsHide: true`，绝不弹出控制台窗口；
 * - 进度轮询（每次打印一行真实状态），不做盲目 `sleep`。
 */

const CHILD_ENV = 'AAP_MP_STRESS_CHILD';
const TEST_FILE = fileURLToPath(import.meta.url);

/** 短心跳让失联判定在秒级完成；staleAfterMs 是心跳周期的 10 倍，留足抖动余量。 */
const HEARTBEAT_MS = 150;
const STALE_AFTER_MS = 1500;
/** 租约必须显著长于慢步骤，保证被强杀时租约仍然「活着」（否则回收计数会为 0）。 */
const LEASE_MS = 15_000;

interface ChildConfig {
  readonly url: string;
  readonly schema: string;
  readonly workerId: string;
  readonly applicationName: string;
  readonly capabilities: string[];
  readonly maxConcurrency: number;
  readonly execLog: string;
  readonly stopFile: string;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 父进程侧的「可执行证据」行：每个子进程写自己的 jsonl，不跨进程写同一文件。 */
function appendRecord(path: string, entry: Record<string, unknown>): void {
  appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

/**
 * 子进程 Worker 主体：注册心跳、按能力公平抢单、并行执行至 maxConcurrency、
 * 正常提交并交还在途名额；排水时先把手里的活做完再自行停机。
 *
 * 返回进程退出码：0 表示干净退出（正常停机或排空后停机）。
 */
async function childMain(config: ChildConfig): Promise<number> {
  const pool = new pg.Pool({
    connectionString: config.url,
    max: config.maxConcurrency + 2,
    options: `-c search_path=${config.schema} -c application_name=${config.applicationName}`,
  });
  const registry = new PgWorkerRegistry(pool);
  const tasks = new PgTasks(pool);
  const record = (entry: Record<string, unknown>) => appendRecord(config.execLog, {
    at: new Date().toISOString(), workerId: config.workerId, pid: process.pid, ...entry,
  });

  let draining = false;
  let stoppedRemotely = false;
  let closed = false;
  const running = new Set<Promise<void>>();

  // 先同步登记一次，再进入领取循环：`claimFairStep` 对未注册的 Worker 会直接抛错，
  // 心跳与领单并发起跑会制造一个「还没登记就领单」的启动竞态。
  let first;
  for (let attempt = 1; ; attempt += 1) {
    try {
      first = await registry.registerOrHeartbeat({
        workerId: config.workerId,
        host: 'mp-stress',
        pid: process.pid,
        capabilities: config.capabilities,
        maxConcurrency: config.maxConcurrency,
      });
      break;
    } catch (error) {
      // 数据库尚未就绪属于启动期预期失败：降频重试，不设次数上限（与仓库重试口径一致）。
      record({ event: 'register_retry', attempt, message: messageOf(error) });
      if (attempt >= 200) throw error;
      await pause(Math.min(1000, 100 * attempt));
    }
  }
  if (first.status === 'draining') draining = true;
  if (first.status === 'stopped') stoppedRemotely = true;
  record({ event: 'registered', status: first.status });

  const beating = (async () => {
    while (!closed) {
      await pause(HEARTBEAT_MS);
      if (closed) return;
      try {
        const beat = await registry.registerOrHeartbeat({
          workerId: config.workerId,
          host: 'mp-stress',
          pid: process.pid,
          capabilities: config.capabilities,
          maxConcurrency: config.maxConcurrency,
        });
        if (beat.status === 'draining') draining = true;
        if (beat.status === 'stopped') stoppedRemotely = true;
      } catch (error) {
        record({ event: 'heartbeat_error', message: messageOf(error) });
      }
    }
  })();

  const executeStep = async (claim: Claim): Promise<JsonObject> => {
    const requested = claim.input.slowMs;
    const slowMs = typeof requested === 'number' ? requested : 0;
    const delay = claim.capability === 'cap.mp.slow' ? slowMs : 0;
    // 真实计算一小段摘要：证明输出产自这个子进程，而不是父进程代填。
    const digest = createHash('sha256')
      .update(`${claim.stepId}:${claim.attempt}:${delay}:${process.pid}`).digest('hex');
    if (delay > 0) await pause(delay);
    return {
      artifactId: randomUUID(),
      sha256: digest,
      executedBy: config.workerId,
      workerPid: process.pid,
      stepId: claim.stepId,
      attempt: claim.attempt,
      capability: claim.capability,
      delayMs: delay,
    };
  };

  const runClaim = (claim: Claim) => {
    const job = (async () => {
      record({
        event: 'claimed', taskId: claim.taskId, stepId: claim.stepId,
        key: claim.key, capability: claim.capability, attempt: claim.attempt,
      });
      let renewing = true;
      const renewer = (async () => {
        while (renewing) {
          await pause(Math.floor(LEASE_MS / 3));
          if (!renewing) return;
          try {
            if (!await tasks.renew(claim, LEASE_MS)) return;
          } catch (error) {
            record({ event: 'renew_error', stepId: claim.stepId, message: messageOf(error) });
            return;
          }
        }
      })();
      let result: { output: JsonObject } | { error: string };
      try {
        result = { output: await executeStep(claim) };
      } catch (error) {
        result = { error: messageOf(error).slice(0, 400) };
      } finally {
        renewing = false;
        await renewer;
      }
      const accepted = await tasks.finish(claim, result);
      const released = await registry.releaseStep(config.workerId, claim.stepId);
      record({
        event: 'finished', taskId: claim.taskId, stepId: claim.stepId, key: claim.key,
        attempt: claim.attempt, accepted, inflight: released.inflight,
      });
    })().catch(error => {
      record({ event: 'run_error', stepId: claim.stepId, message: messageOf(error) });
    });
    running.add(job);
    void job.finally(() => running.delete(job));
  };

  try {
    for (;;) {
      if (stoppedRemotely) break;
      if (existsSync(config.stopFile)) break;
      if (draining) {
        // 排水：不再领新单，只等手里的在途步骤自然完成。
        if (running.size === 0) break;
        await pause(50);
        continue;
      }
      if (running.size < config.maxConcurrency) {
        const claim = await registry.claimFairStep({ workerId: config.workerId, leaseMs: LEASE_MS });
        if (claim) {
          runClaim(claim);
          continue;
        }
      }
      if (running.size === 0) await pause(40);
      else await Promise.race([...running, pause(50)]);
    }
    await Promise.all([...running]);
  } finally {
    closed = true;
    await beating;
    if (!stoppedRemotely) {
      try {
        await registry.markStopped(config.workerId);
      } catch (error) {
        record({ event: 'stop_error', message: messageOf(error) });
      }
    }
    await pool.end().catch(() => undefined);
  }
  return 0;
}

const CHILD_MODE = process.env[CHILD_ENV];
if (CHILD_MODE) {
  let code = 1;
  try {
    code = await childMain(JSON.parse(CHILD_MODE) as ChildConfig);
  } catch (error) {
    console.error(`[mp-stress child] 子进程异常：${messageOf(error)}`);
    code = 1;
  }
  process.exit(code);
}

// ---------------------------------------------------------------------------
// 父进程侧：隔离 schema、真实子进程编排、强杀与残留核对
// ---------------------------------------------------------------------------

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

const SERVICE_POOL_MAX = 4;
const ADMIN_POOL_MAX = 2;
const SYSTEM32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');

const workFlow: Workflow = {
  key: 'test.mp.work.v1',
  steps: [
    { key: 'prepare', capability: 'cap.mp.work', needs: [] },
    { key: 'deliver', capability: 'cap.mp.work', needs: ['prepare'] },
  ],
  deliveryStep: 'deliver',
};

/** 带可控延时的能力：让「在途」成为可稳定观测、可精准强杀的真实状态。 */
const slowFlow: Workflow = {
  key: 'test.mp.slow.v1',
  steps: [
    { key: 'slow', capability: 'cap.mp.slow', needs: [] },
    { key: 'deliver', capability: 'cap.mp.work', needs: ['slow'] },
  ],
  deliveryStep: 'deliver',
};

interface Fixture {
  readonly schema: string;
  readonly appName: string;
  readonly admin: pg.Pool;
  readonly pool: pg.Pool;
  readonly tasks: PgTasks;
  readonly registry: PgWorkerRegistry;
  readonly dir: string;
}

async function fixture(): Promise<Fixture> {
  if (!url) throw new Error('AAP_TEST_DATABASE_URL 未设置。');
  const schema = `aap_mp_${randomUUID().replaceAll('-', '')}`;
  const appName = `mpstress_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = new pg.Pool({ connectionString: url, max: ADMIN_POOL_MAX });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({
    connectionString: url,
    max: SERVICE_POOL_MAX,
    options: `-c search_path=${schema} -c application_name=${appName}`,
  });
  await migrate(pool);
  const dir = await mkdtemp(join(tmpdir(), 'aap-mp-stress-'));
  return { schema, appName, admin, pool, tasks: new PgTasks(pool), registry: new PgWorkerRegistry(pool), dir };
}

/** 结束用例：删 schema、清临时目录，并核对零连接残留；不留下任何隔离状态。 */
async function teardown(f: Fixture): Promise<void> {
  await f.pool.end().catch(() => undefined);
  await f.admin.query(`DROP SCHEMA IF EXISTS "${f.schema}" CASCADE`).catch(() => undefined);
  const probe = new pg.Client({ connectionString: url });
  await probe.connect();
  try {
    // 连接名以用例 appName 为前缀，因此「本用例残留连接」可被精确计数。
    const { rows: [leaked] } = await probe.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name LIKE $1', [`${f.appName}%`]);
    assert.equal(leaked?.n, 0, '用例结束时不得残留数据库连接');
    const { rows: [schemaLeft] } = await probe.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = $1', [f.schema]);
    assert.equal(schemaLeft?.n, 0, '用例结束时必须已删除隔离 schema');
  } finally {
    await probe.end();
  }
  await f.admin.end().catch(() => undefined);
  await rm(f.dir, { recursive: true, force: true }).catch(() => undefined);
}

interface Spawned {
  readonly workerId: string;
  readonly child: ChildProcess;
  readonly pid: number;
  readonly execLog: string;
  readonly stopFile: string;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readonly output: () => string;
}

let spawnSeq = 0;

/**
 * 拉起一个**真实独立** OS 进程 Worker。
 *
 * 绝对 `process.execPath` + `windowsHide: true`：绝不弹控制台；子进程入口就是本文件
 * 的 `childMain` 分支，因此它跑的是与父进程完全相同的编译/类型擦除路径。
 */
function startWorker(
  f: Fixture,
  spec: { workerId: string; capabilities: string[]; maxConcurrency: number },
): Spawned {
  spawnSeq += 1;
  const execLog = join(f.dir, `${spec.workerId}.jsonl`);
  const stopFile = join(f.dir, `${spec.workerId}.stop`);
  const config: ChildConfig = {
    url: url!,
    schema: f.schema,
    workerId: spec.workerId,
    applicationName: `${f.appName}_${spawnSeq}`,
    capabilities: spec.capabilities,
    maxConcurrency: spec.maxConcurrency,
    execLog,
    stopFile,
  };
  const child = spawn(process.execPath, [TEST_FILE], {
    env: { ...process.env, [CHILD_ENV]: JSON.stringify(config) },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const chunks: string[] = [];
  const capture = (stream: NodeJS.ReadableStream | null) => {
    stream?.setEncoding('utf8');
    stream?.on('data', (chunk: string) => {
      // 只保留尾部诊断信息，避免长跑用例无界吃内存。
      chunks.push(chunk);
      if (chunks.length > 400) chunks.splice(0, 200);
    });
  };
  capture(child.stdout);
  capture(child.stderr);
  const pid = child.pid;
  assert.ok(pid, `Worker ${spec.workerId} 未获得真实进程号`);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  child.on('error', error => chunks.push(`\n[spawn error] ${messageOf(error)}\n`));
  return {
    workerId: spec.workerId,
    child,
    pid,
    execLog,
    stopFile,
    exited,
    output: () => chunks.join(''),
  };
}

/**
 * 进程是否存活。Windows 用 `tasklist`（无第三方依赖、不弹窗）；POSIX 用
 * `process.kill(pid, 0)`。**绝不能只写 Windows 分支**：`tasklist.exe` 在 macOS /
 * Linux 上必然 ENOENT，若把 ENOENT 当成「进程已死」，`killHard` 会在真正杀掉子进程
 * 之前就宣布完成，僵尸租约接管用例于是永远等不到「Worker 失联」——一条平台相关的假红。
 */
function pidAlive(pid: number): Promise<boolean> {
  if (process.platform !== 'win32') {
    try {
      process.kill(pid, 0);
      return Promise.resolve(true);
    } catch (error) {
      // EPERM = 进程存在但当前用户无权发信号；ESRCH = 已消失。
      return Promise.resolve((error as NodeJS.ErrnoException).code === 'EPERM');
    }
  }
  return new Promise(resolve => {
    execFile(join(SYSTEM32, 'tasklist.exe'), ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'],
      { windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
        if (error) return resolve(false);
        resolve(new RegExp(`"${pid}"`).test(stdout));
      });
  });
}

/** 进程崩溃/掉电的等价物：整棵进程树被强制终止，绝不给它收尾机会。 */
async function killHard(target: Spawned): Promise<void> {
  const until = Date.now() + 20_000;
  let killed = false;
  if (process.platform === 'win32') {
    // taskkill /F /T 是 Windows 上权威的整树终止。
    await new Promise<void>(resolve => {
      execFile(join(SYSTEM32, 'taskkill.exe'), ['/PID', String(target.pid), '/T', '/F'],
        { windowsHide: true }, () => resolve());
    });
  }
  while (Date.now() < until && !killed) {
    const state = await Promise.race([target.exited.then(() => true), pause(200).then(() => false)]);
    if (state) {
      killed = true;
      break;
    }
    if (!await pidAlive(target.pid)) {
      // 进程已消失，退出事件只是尚未派发；短暂等待事件到达即可。
      await Promise.race([target.exited, pause(2000)]);
      killed = true;
      break;
    }
    try {
      target.child.kill('SIGKILL');
    } catch {
      // 已经退出。
    }
    await pause(50);
  }
  assert.equal(killed, true, `Worker ${target.workerId} 未能被强制终止`);
  assert.equal(await pidAlive(target.pid), false, `Worker ${target.workerId} 强杀后不得残留进程`);
}

async function gracefulStop(target: Spawned): Promise<void> {
  await writeFile(target.stopFile, '1', 'utf8');
  const result = await Promise.race([
    target.exited,
    pause(20_000).then(() => null),
  ]);
  assert.ok(result, `Worker ${target.workerId} 未在 20s 内干净退出：${target.output()}`);
  assert.equal(result.code, 0, `Worker ${target.workerId} 应退出码 0：${target.output()}`);
  assert.equal(await pidAlive(target.pid), false, `Worker ${target.workerId} 退出后不得残留进程`);
}

async function readLog(path: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(path, 'utf8').catch(() => '');
  const entries: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    // 强杀可能截断正在写的一行：半行不是证据，跳过而不是让整份日志不可读。
    try {
      entries.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      continue;
    }
  }
  return entries;
}

type PollResult = { done: boolean; progress: string };

/** 轮询直到条件成立：每轮打印真实进度，进度停滞立即失败，不做盲目等待。 */
async function until(label: string, budgetMs: number, poll: () => Promise<PollResult>): Promise<void> {
  const started = Date.now();
  let last = '';
  let changedAt = started;
  for (;;) {
    if (Date.now() - started > budgetMs) throw new Error(`${label} 超时 ${budgetMs}ms，最后进度：${last}`);
    const { done, progress: line } = await poll();
    if (done) {
      console.log(`[${label}] 完成：${line}`);
      return;
    }
    if (line !== last) {
      last = line;
      changedAt = Date.now();
      // 真实状态一变就打一行；条件满足前的同一状态不重复刷屏。
      console.log(`[${label}] ${line}`);
    } else if (Date.now() - changedAt > 20_000) {
      throw new Error(`${label} 停滞超过 20s，进度：${line}`);
    }
    await pause(40);
  }
}

interface Progress {
  readonly tasks: number;
  readonly delivered: number;
  readonly review: number;
  readonly failed: number;
  readonly stepsTotal: number;
  readonly stepsDone: number;
  readonly running: number;
  readonly detailed: string;
}

async function progress(f: Fixture): Promise<Progress> {
  const { rows: [row] } = await f.pool.query<{
    tasks: number; delivered: number; review: number; failed: number;
    steps_total: number; steps_done: number; running: number;
  }>(`
    SELECT
      (SELECT count(*)::int FROM tasks) AS tasks,
      (SELECT count(*)::int FROM tasks WHERE status='delivered') AS delivered,
      (SELECT count(*)::int FROM tasks WHERE status='review') AS review,
      (SELECT count(*)::int FROM tasks WHERE status='failed') AS failed,
      (SELECT count(*)::int FROM steps) AS steps_total,
      (SELECT count(*)::int FROM steps WHERE status='done') AS steps_done,
      (SELECT count(*)::int FROM steps WHERE status='running') AS running
  `);
  return {
    tasks: row!.tasks, delivered: row!.delivered, review: row!.review, failed: row!.failed,
    stepsTotal: row!.steps_total, stepsDone: row!.steps_done, running: row!.running,
    detailed: `tasks=${row!.tasks} delivered=${row!.delivered} review=${row!.review} `
      + `failed=${row!.failed} steps=${row!.steps_done}/${row!.steps_total} running=${row!.running}`,
  };
}

/** 把处于 review 的任务按真实交付回执逐单验收为 delivered。 */
async function settleReview(f: Fixture): Promise<number> {
  const { rows } = await f.pool.query<{ id: string }>(
    "SELECT id FROM tasks WHERE status='review' ORDER BY created_at, id");
  for (const row of rows) {
    const detail = await f.tasks.snapshot(row.id);
    const receipt = await f.tasks.artifact(row.id, detail.task.version);
    assert.ok(receipt, `任务 ${row.id} 处于 review 但缺少交付回执`);
    await f.tasks.decide(row.id, {
      version: detail.task.version, sha256: receipt.sha256, decision: 'accept',
    });
  }
  return rows.length;
}

async function submit(f: Fixture, title: string, flow: Workflow, input: JsonObject): Promise<string> {
  const id = randomUUID();
  await f.tasks.submit(id, { title, input }, flow);
  return id;
}

// ---------------------------------------------------------------------------
// 用例 1：3 进程并发抢单 + 在途强杀 1 个 → 僵尸租约秒级接管，零丢单零双执行
// ---------------------------------------------------------------------------

test('多进程压测 1：3 进程抢单 + 在途强杀 1 个 → 僵尸租约秒级接管、零丢单零双执行', { skip }, async () => {
  const f = await fixture();
  const workers: Spawned[] = [];
  const startedAt = Date.now();
  try {
    // 12 个真实任务：11 个两步工作流 + 1 个带 6s 可控延时慢步骤的任务。
    // 慢任务先派发，让它成为公平排序里的第一个候选，被强杀时必定有在途步骤。
    const slowTaskId = await submit(f, 'slow in-flight', slowFlow, { slowMs: 6000 });
    const workIds: string[] = [];
    for (let index = 0; index < 11; index += 1) {
      workIds.push(await submit(f, `work ${index}`, workFlow, { index }));
    }
    const allTaskIds = [slowTaskId, ...workIds];
    assert.equal(allTaskIds.length, 12);

    // 3 个真实独立进程（每个并发 2），同能力集合：谁先抢到慢步骤谁就是待强杀者。
    for (const workerId of ['mp-w1', 'mp-w2', 'mp-w3']) {
      workers.push(startWorker(f, {
        workerId, capabilities: ['cap.mp.work', 'cap.mp.slow'], maxConcurrency: 2,
      }));
    }

    // 登记核对：3 个真实不同的 OS 进程号，且与库内记录逐一对上。
    await until('场景1 3 个 Worker 完成注册', 30_000, async () => {
      const { rows } = await f.pool.query<{ worker_id: string; pid: number }>(
        'SELECT worker_id, pid FROM worker_heartbeats ORDER BY worker_id');
      return {
        done: rows.length === 3,
        progress: `registered=${rows.map(row => `${row.worker_id}:${row.pid}`).join(',') || '（无）'}`,
      };
    });
    const { rows: registered } = await f.pool.query<{ worker_id: string; pid: number }>(
      'SELECT worker_id, pid FROM worker_heartbeats ORDER BY worker_id');
    assert.equal(registered.length, 3, '3 个子进程都必须登记心跳');
    assert.equal(new Set(registered.map(row => row.pid)).size, 3, '3 个子进程必须是 3 个不同真实进程');
    for (const worker of workers) {
      const row = registered.find(entry => entry.worker_id === worker.workerId);
      assert.ok(row, `Worker ${worker.workerId} 必须登记`);
      assert.equal(row.pid, worker.pid, '库里的 pid 必须是真实子进程 pid，不得伪造');
    }

    // 捕获在途：慢步骤进入 running 后立刻从父进程强杀它的持有者。
    const { rows: [slowStep] } = await f.pool.query<{ id: string }>(
      'SELECT id FROM steps WHERE task_id=$1 AND key=$2', [slowTaskId, 'slow']);
    assert.ok(slowStep, '慢步骤必须存在');
    let holder: string | null = null;
    await until('场景1 慢步骤进入在途', 60_000, async () => {
      const { rows } = await f.pool.query<{ worker_id: string; attempt: number }>(
        'SELECT worker_id, attempt FROM worker_step_leases WHERE step_id=$1', [slowStep.id]);
      holder = rows[0]?.worker_id ?? null;
      const counts = await progress(f);
      return {
        done: holder !== null,
        progress: `慢步骤持有者=${holder ?? '（未领取）'} steps=${counts.stepsDone}/${counts.stepsTotal}`,
      };
    });
    const victim = workers.find(worker => worker.workerId === holder);
    assert.ok(victim, `在途持有者 ${holder} 必须是本次启动的真实子进程之一`);

    // 强杀前的真实在途清单：这些租约在库里此刻仍然「活着」，才是真正的僵尸租约。
    const { rows: heldBefore } = await f.pool.query<{ step_id: string }>(
      'SELECT step_id FROM worker_step_leases WHERE worker_id=$1 ORDER BY step_id', [victim.workerId]);
    assert.ok(heldBefore.some(row => row.step_id === slowStep.id), '被强杀者必须持有那个慢步骤');
    const { rows: liveRows } = await f.pool.query<{ id: string }>(`
      SELECT s.id FROM steps s JOIN worker_step_leases w ON w.step_id=s.id
      WHERE w.worker_id=$1 AND s.status='running' AND s.lease_until > clock_timestamp()
      ORDER BY s.id
    `, [victim.workerId]);
    const liveStepIds = new Set(liveRows.map(row => row.id));
    assert.ok(liveStepIds.size >= 1, '强杀前必须至少有 1 个在途步骤租约仍然有效');

    await killHard(victim);
    const killedAt = Date.now();
    console.log(`[场景1] 已强杀 ${victim.workerId}（pid=${victim.pid}），在途步骤 ${heldBefore.length} 个`);

    // 失联判定 + 回收：心跳超过 staleAfterMs 即判死，租约被精确交还。
    await until('场景1 失联 Worker 被判死', 30_000, async () => {
      const snapshot = await f.registry.listWorkers({ staleAfterMs: STALE_AFTER_MS });
      const row = snapshot.find(entry => entry.workerId === victim!.workerId);
      const survivors = snapshot.filter(entry => entry.workerId !== victim!.workerId);
      return {
        done: row !== undefined && !row.alive,
        progress: `victim=${row?.status}/${row?.alive ? 'alive' : 'dead'} `
          + `survivors=${survivors.map(entry => `${entry.workerId}:${entry.alive ? 'alive' : 'dead'}`).join(',')}`,
      };
    });
    // 对账基准必须在**进程死透之后、回收之前**取：此时该 Worker 的心跳与租约都已冻结，
    // 行数不会再变。用强杀前那一次查询的 `liveStepIds.size` 当基准会漏掉「快照与强杀之间
    // 又领了一个步骤」的窗口（曾出现 2 !== 1 的假红）。
    const { rows: [frozen] } = await f.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM worker_step_leases WHERE worker_id=$1', [victim.workerId]);
    const frozenLeaseCount = frozen!.n;
    assert.ok(frozenLeaseCount >= liveStepIds.size,
      '死透之后的租约数不得少于强杀前仍在途的租约数');
    const reaped = await f.registry.reapDeadWorkerLeases({ staleAfterMs: STALE_AFTER_MS });
    const reapedAt = Date.now();
    assert.deepEqual(reaped.reapedWorkers, [victim.workerId], '只允许回收被强杀的那一个');
    // 回收计数必须精确等于该 Worker 死亡瞬间名下的全部租约：多算说明动了别人的租约，
    // 少算说明僵尸租约没被交还。
    assert.equal(reaped.releasedStepCount, frozenLeaseCount,
      '交还的僵尸租约数必须精确等于死亡瞬间该 Worker 名下的全部租约数');
    assert.ok(reaped.releasedStepCount >= 1, '必须真的交还了在途租约');
    // 精确接管：它名下的所有权映射被清空，慢步骤也包含在被交还之列。
    const { rows: [leftover] } = await f.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM worker_step_leases WHERE worker_id=$1', [victim.workerId]);
    assert.equal(leftover!.n, 0, '被回收 Worker 的步骤所有权映射必须被清空');
    const { rows: [stopped] } = await f.pool.query<{ status: string; inflight: number }>(
      'SELECT status, inflight FROM worker_heartbeats WHERE worker_id=$1', [victim.workerId]);
    assert.equal(stopped!.status, 'stopped', '失联 Worker 必须被标记为 stopped');
    assert.equal(stopped!.inflight, 0, '失联 Worker 的在途计数必须清零');
    // 幂等：同一阈值再跑一轮不得重复计数。
    assert.deepEqual(await f.registry.reapDeadWorkerLeases({ staleAfterMs: STALE_AFTER_MS }),
      { reapedWorkers: [], releasedStepCount: 0 });

    // 存活 Worker 立即接管：慢步骤在同一秒内被重新领取，attempt 按仓储契约递增。
    await until('场景1 慢步骤被存活 Worker 接管', 10_000, async () => {
      const { rows: [row] } = await f.pool.query<{ attempt: number; status: string; lease: boolean }>(`
        SELECT attempt, status, COALESCE(lease_until > clock_timestamp(), false) AS lease
        FROM steps WHERE id=$1
      `, [slowStep.id]);
      return {
        done: row?.status === 'running' && row?.attempt === 2 && row?.lease === true,
        progress: `慢步骤 status=${row?.status} attempt=${row?.attempt} 租约有效=${row?.lease}`,
      };
    });
    const { rows: [reclaimedSlow] } = await f.pool.query<{ attempt: number; status: string }>(
      'SELECT attempt, status FROM steps WHERE id=$1', [slowStep.id]);
    assert.equal(reclaimedSlow!.status, 'running', '被交还的慢步骤必须已被存活 Worker 重新领取');
    assert.equal(reclaimedSlow!.attempt, 2, '接管沿用仓储的 attempt 递增契约');

    // 全部 12 个任务跑到终态：24 个步骤全部 done，任务逐单验收为 delivered。
    await until('场景1 12 个任务全部到达终态', 240_000, async () => {
      const counts = await progress(f);
      if (counts.stepsDone === counts.stepsTotal && counts.stepsTotal === 24 && counts.review > 0) {
        await settleReview(f);
      }
      const after = await progress(f);
      return {
        done: after.delivered === 12 && after.stepsDone === 24 && after.review === 0 && after.running === 0,
        progress: after.detailed,
      };
    });
    const elapsedMs = Date.now() - startedAt;
    const takeoverMs = reapedAt - killedAt;

    // --- 零丢单：12/12 任务交付，24/24 步骤 done，零失败 ---
    const final = await progress(f);
    assert.equal(final.tasks, 12);
    assert.equal(final.delivered, 12, '12 个任务必须全部到达终态 delivered');
    assert.equal(final.stepsDone, 24, '24 个步骤必须全部 done');
    assert.equal(final.failed, 0, '不得有任何任务失败');
    for (const id of allTaskIds) {
      const detail = await f.tasks.snapshot(id);
      assert.equal(detail.task.status, 'delivered', `任务 ${id} 必须交付`);
      assert.equal(detail.task.version, 1, `任务 ${id} 不得产生额外版本`);
    }

    // --- 零双执行：每个步骤恰好一次 step.completed；attempt 只在真领取时递增 ---
    const { rows: completions } = await f.pool.query<{ step_id: string; n: number }>(`
      SELECT data->>'stepId' AS step_id, count(*)::int AS n FROM task_events
      WHERE kind='step.completed' GROUP BY 1
    `);
    assert.equal(completions.length, 24, '每个步骤都必须有完成事件');
    const doubled = completions.filter(row => row.n !== 1);
    assert.deepEqual(doubled, [], '零重复成功完成：每步只能 done 一次');
    const { rows: lateEvents } = await f.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM task_events WHERE kind='step.late_receipt'");
    assert.equal(lateEvents[0]!.n, 0, '被强杀进程没有机会发出任何回执，不得出现迟到回执');
    // --- 零双执行 · 共享统计文件 ↔ 数据库事件双向交叉核对 ---
    //
    // 子进程把每次执行的 (workerId, pid, stepId, attempt, accepted) 写进各自的
    // jsonl（强杀会截断同一行，readLog 跳过半行），父进程在这里按 stepId 汇总，
    // 再与库内 step.completed 事件逐条对齐：任何一侧多出一次提交都会被抓出来。
    const logByStep = new Map<string, Record<string, unknown>[]>();
    for (const worker of workers) {
      for (const entry of await readLog(worker.execLog)) {
        if (entry.event !== 'claimed' && entry.event !== 'finished') continue;
        const stepId = String(entry.stepId);
        const list = logByStep.get(stepId) ?? [];
        list.push({ ...entry, logWorkerId: worker.workerId, logPid: worker.pid });
        logByStep.set(stepId, list);
      }
    }
    assert.equal(logByStep.size, 24, '共享执行统计必须恰好覆盖 24 个步骤');
    const { rows: dbAttempts } = await f.pool.query<{ id: string; attempt: number }>(
      'SELECT id, attempt FROM steps');
    const attemptOf = new Map(dbAttempts.map(row => [row.id, row.attempt]));
    // 被强杀者临死前仍持有的步骤 = 一定经历过「被杀 → 接管」的那批。
    const victimStepIds = new Set(liveStepIds);
    for (const [stepId, entries] of logByStep) {
      const claims = entries.filter(entry => entry.event === 'claimed');
      const accepted = entries.filter(entry => entry.event === 'finished' && entry.accepted === true);
      assert.ok(claims.length >= 1, `步骤 ${stepId} 必须在共享统计里留下领取记录`);
      assert.equal(accepted.length, 1, `步骤 ${stepId} 只允许一次被采纳的提交`);
      for (const entry of entries) {
        // (workerId, pid) 必须与真实进程自洽——不得由父进程代写。
        assert.equal(entry.workerId, entry.logWorkerId, '共享统计的 workerId 必须自洽');
        assert.equal(entry.pid, entry.logPid, '共享统计的 pid 必须是该子进程自己的 pid');
        assert.ok(workers.some(worker => worker.pid === entry.pid), '共享统计 pid 必须是真实子进程');
      }
      const attempts = claims.map(entry => Number(entry.attempt)).sort((left, right) => left - right);
      assert.equal(attempts.at(-1), attemptOf.get(stepId),
        `步骤 ${stepId} 的最后一次领取 attempt 必须等于库内 attempt`);
      // 领取次数必须是连续的 1..n：attempt 只在真正领取时递增，不得凭空跳号。
      assert.deepEqual(attempts, Array.from({ length: attempts.length }, (_, i) => i + 1),
        `步骤 ${stepId} 的领取 attempt 必须从 1 连续递增`);
      if (!victimStepIds.has(stepId)) {
        assert.deepEqual(attempts, [1], `未被强杀波及的步骤 ${stepId} 不得被重复领取`);
        assert.equal(accepted[0]!.attempt, 1);
      } else {
        // 被强杀者名下的步骤：若它临死前抢先提交成功则只有 attempt=1；
        // 否则必然由存活者接管重领，且只有接管者的那一次会被采纳。
        assert.equal(accepted[0]!.attempt, attempts.at(-1),
          `步骤 ${stepId} 只能由最后一次领取者提交，死者不得留下完成记录`);
      }
    }
    // 该关卡真正被强杀过：慢步骤必须出现「attempt=1 被杀 + attempt=2 接管完成」。
    assert.deepEqual(
      logByStep.get(slowStep.id)!.filter(entry => entry.event === 'claimed')
        .map(entry => Number(entry.attempt)).sort((left, right) => left - right),
      [1, 2], '慢步骤必须是「被强杀的 attempt=1 + 接管的 attempt=2」');
    assert.equal(
      logByStep.get(slowStep.id)!
        .filter(entry => entry.event === 'finished' && entry.accepted === true)[0]!.attempt,
      2, '慢步骤只允许接管者提交一次');
    // 数据库侧没有对应事件的分叉提交：领取事件数必须等于共享统计里的领取数。
    const { rows: [claimedEvents] } = await f.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM task_events WHERE kind IN ('step.claimed','step.reclaimed')");
    const loggedClaims = [...logByStep.values()].flat().filter(entry => entry.event === 'claimed').length;
    assert.equal(claimedEvents!.n, loggedClaims, '库内领取事件数必须与共享统计的领取数一致');
    // 被强杀的进程只留下「领到过」，绝没有「完成」。
    const victimLog = await readLog(victim.execLog);
    assert.ok(victimLog.some(entry => entry.event === 'claimed'), '被强杀进程必须留下领取记录');
    assert.deepEqual(victimLog.filter(entry => entry.event === 'finished'), [],
      '被强杀进程不得留下任何完成记录');

    // --- 零进程泄漏：两个存活 Worker 干净退出，三个 pid 全部消失 ---
    await Promise.all(workers.filter(worker => worker !== victim).map(gracefulStop));
    for (const worker of workers) {
      assert.equal(await pidAlive(worker.pid), false, `Worker ${worker.workerId} 进程不得残留`);
    }
    // 存活 Worker 自行停机，victim 保持被回收的 stopped。
    const { rows: statuses } = await f.pool.query<{ worker_id: string; status: string; inflight: number }>(
      'SELECT worker_id, status, inflight FROM worker_heartbeats ORDER BY worker_id');
    assert.deepEqual(
      statuses.map(row => `${row.worker_id}:${row.status}:${row.inflight}`),
      ['mp-w1:stopped:0', 'mp-w2:stopped:0', 'mp-w3:stopped:0'],
      '全部 Worker 最终都是 stopped 且无在途',
    );
    const { rows: [leases] } = await f.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM worker_step_leases');
    assert.equal(leases!.n, 0, '全部完成后不得残留任何步骤所有权映射');

    console.log(
      `[场景1 指标] 任务=12 步骤=24 强杀进程=${victim.workerId} 在途租约=${heldBefore.length} `
      + `接管耗时=${takeoverMs}ms 全量耗时=${elapsedMs}ms 丢单=0 双执行=0 进程泄漏=0`,
    );
  } finally {
    // 断言失败也不留进程：先请它们收尾，超时再强杀整棵树。
    await Promise.all(workers.map(async worker => {
      await writeFile(worker.stopFile, '1', 'utf8').catch(() => undefined);
    }));
    await pause(500);
    for (const worker of workers) {
      try {
        worker.child.kill('SIGKILL');
      } catch {
        // 已退出。
      }
      await Promise.race([worker.exited, pause(5000)]);
    }
    await teardown(f);
  }
});

// ---------------------------------------------------------------------------
// 用例 2：真实多进程优雅排水——在途做完、新单一律不领、排空后自行停机
// ---------------------------------------------------------------------------

test('多进程压测 2：真实多进程优雅排水不中断在途任务且拒绝新单', { skip }, async () => {
  const f = await fixture();
  const workers: Spawned[] = [];
  const startedAt = Date.now();
  try {
    // 慢任务先入队：Worker A 独占启动，必定由它领取这条 4s 慢步骤。
    const slowTaskId = await submit(f, 'drain in-flight', slowFlow, { slowMs: 4000 });
    const workerA = startWorker(f, {
      workerId: 'drain-a', capabilities: ['cap.mp.work', 'cap.mp.slow'], maxConcurrency: 2,
    });
    workers.push(workerA);

    const { rows: [slowStep] } = await f.pool.query<{ id: string }>(
      'SELECT id FROM steps WHERE task_id=$1 AND key=$2', [slowTaskId, 'slow']);
    assert.ok(slowStep, '慢步骤必须存在');
    await until('场景2 A 领取慢步骤进入在途', 60_000, async () => {
      const { rows } = await f.pool.query<{ worker_id: string; attempt: number; status: string }>(`
        SELECT w.worker_id, w.attempt, s.status FROM worker_step_leases w JOIN steps s ON s.id=w.step_id
        WHERE w.step_id=$1
      `, [slowStep.id]);
      return {
        done: rows[0]?.worker_id === 'drain-a' && rows[0]?.status === 'running',
        progress: `慢步骤持有者=${rows[0]?.worker_id ?? '（未领取）'} 状态=${rows[0]?.status ?? '-'}`,
      };
    });

    // 第二个真实进程随后启动，此刻没有可领的步骤（慢任务下游未就绪）。
    const workerB = startWorker(f, {
      workerId: 'drain-b', capabilities: ['cap.mp.work', 'cap.mp.slow'], maxConcurrency: 2,
    });
    workers.push(workerB);
    await until('场景2 B 完成注册', 30_000, async () => {
      const { rows } = await f.pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM worker_heartbeats WHERE worker_id='drain-b'");
      return { done: rows[0]!.n === 1, progress: `B registered=${rows[0]!.n}` };
    });

    // 在途期间请求排水，随后立刻追加 6 单：排水必须对「已领的在途」零影响，对新单完全拒绝。
    const inFlightBeforeDrain = await f.pool.query<{ step_id: string }>(
      "SELECT step_id FROM worker_step_leases WHERE worker_id='drain-a'");
    assert.equal(inFlightBeforeDrain.rowCount, 1, '排水前 A 应只持有这一条在途步骤');
    const drained = await f.registry.requestDrain('drain-a');
    assert.equal(drained.status, 'draining');
    assert.equal(drained.inflight, 1, '排水不得动在途计数');
    assert.equal(drained.drainedAt, null, '仍有在途步骤时不得记录排空时刻');

    const newIds: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      newIds.push(await submit(f, `post-drain ${index}`, workFlow, { index, phase: 'post-drain' }));
    }

    // 6 个新任务 + 慢任务全部交付，且 A 的进程干净退出。
    await until('场景2 新增任务全部由 B 完成', 180_000, async () => {
      const counts = await progress(f);
      if (counts.stepsDone === counts.stepsTotal && counts.review > 0) await settleReview(f);
      const after = await progress(f);
      return {
        done: after.delivered === 7 && after.stepsDone === 14 && after.review === 0 && after.running === 0,
        progress: after.detailed,
      };
    });
    const exitedA = await Promise.race([workerA.exited, pause(20_000).then(() => null)]);
    assert.ok(exitedA, 'A 排空在途后必须自行退出');
    assert.equal(exitedA!.code, 0, `A 必须退出码 0：${workerA.output()}`);
    assert.equal(await pidAlive(workerA.pid), false, 'A 退出后不得残留进程');
    const elapsedMs = Date.now() - startedAt;

    // --- 在途任务完整做完：A 领取、A 完成、attempt 只有 1（零中断零重领）---
    const { rows: [slowFinal] } = await f.pool.query<{
      status: string; attempt: number; output: JsonObject;
    }>('SELECT status, attempt, output FROM steps WHERE id=$1', [slowStep.id]);
    assert.equal(slowFinal!.status, 'done', 'A 手上正在执行的步骤必须完整做完并提交');
    assert.equal(slowFinal!.attempt, 1, '在途步骤不得被中途丢弃后重领');
    assert.equal((slowFinal!.output as { executedBy?: string }).executedBy, 'drain-a',
      '在途步骤必须由 A 亲自完成');
    const logA = await readLog(workerA.execLog);
    assert.deepEqual(
      logA.filter(entry => entry.event === 'finished' && entry.stepId === slowStep.id)
        .map(entry => entry.accepted),
      [true], 'A 必须正常提交该步骤（被采纳）');

    // --- 新单一律不领：A 从未领过这 6 个任务，库内领取事件全部来自 B ---
    for (const taskId of newIds) {
      assert.deepEqual(logA.filter(entry => entry.taskId === taskId), [],
        `排水中 A 不得领取任务 ${taskId}`);
    }
    const { rows: claimedEvents } = await f.pool.query<{ task_id: string; backend: string; n: number }>(`
      SELECT task_id, data->>'backend' AS backend, count(*)::int AS n FROM task_events
      WHERE task_id = ANY($1::uuid[]) AND kind IN ('step.claimed','step.reclaimed')
      GROUP BY 1,2 ORDER BY 1,2
    `, [newIds]);
    assert.equal(claimedEvents.reduce((sum, row) => sum + row.n, 0), 12,
      '6 个两步任务共 12 次领取');
    assert.deepEqual([...new Set(claimedEvents.map(row => row.backend))], ['drain-b'],
      '6 个新任务必须 100% 由 B 领取，A 一单未领');
    const { rows: [aLeases] } = await f.pool.query<{ n: number }>(`
      SELECT count(*)::int AS n FROM worker_step_leases w JOIN steps s ON s.id=w.step_id
      WHERE w.worker_id='drain-a' AND s.task_id = ANY($1::uuid[])
    `, [newIds]);
    assert.equal(aLeases!.n, 0, 'A 名下不得有任何新任务步骤的所有权');

    // --- A 排空后自行 markStopped 并干净退出；B 在外层收尾前始终活着 ---
    const { rows: [rowA] } = await f.pool.query<{
      status: string; inflight: number; drained_at: string | null;
    }>('SELECT status, inflight, drained_at FROM worker_heartbeats WHERE worker_id=$1', ['drain-a']);
    assert.equal(rowA!.status, 'stopped', 'A 排空在途后必须自行停机');
    assert.equal(rowA!.inflight, 0);
    assert.notEqual(rowA!.drained_at, null, '排空必须留下真实的 drained_at 信号');
    const { rows: [rowB] } = await f.pool.query<{ status: string; alive: boolean }>(`
      SELECT status, last_heartbeat_at >= clock_timestamp() - $2::int * interval '1 millisecond' AS alive
      FROM worker_heartbeats WHERE worker_id=$1
    `, ['drain-b', STALE_AFTER_MS]);
    assert.equal(rowB!.status, 'active', 'B 在排水期间照常接单');
    assert.equal(rowB!.alive, true, 'B 必须仍在正常心跳');

    await gracefulStop(workerB);
    const { rows: [leases] } = await f.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM worker_step_leases');
    assert.equal(leases!.n, 0, '全部完成后不得残留任何步骤所有权映射');

    console.log(
      `[场景2 指标] 在途完成=1 新增任务=6 全部由 B 承接=是 A 领新单=0 `
      + `A 退出码=0 耗时=${elapsedMs}ms`,
    );
  } finally {
    await Promise.all(workers.map(async worker => {
      await writeFile(worker.stopFile, '1', 'utf8').catch(() => undefined);
    }));
    await pause(500);
    for (const worker of workers) {
      try {
        worker.child.kill('SIGKILL');
      } catch {
        // 已退出。
      }
      await Promise.race([worker.exited, pause(5000)]);
    }
    await teardown(f);
  }
});

