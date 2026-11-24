import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { appendFile, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createClient } from '@aap/sdk';
import pg from 'pg';

const repo = fileURLToPath(new URL('../', import.meta.url));
const cli = join(repo, 'dist', 'cli', 'index.js');
const launcher = join(repo, 'scripts', 'windows.pyw');
const pgBin = process.env.AAP_SERVICE_TEST_PG_BIN ?? '';
const isWindows = process.platform === 'win32';
const pythonw = process.env.AAP_RSI_PYTHONW ?? '';
const schema = 'aap_service_lifecycle';
const dbUser = 'aap_service_test';
const migrationLock = 92614001;
const receiptLock = 92614155;

interface CommandResult {
  code: number | string;
  stdout: string;
  stderr: string;
}

function run(program: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<CommandResult> {
  return new Promise(resolve => {
    const child = execFile(program, args, {
      cwd, env, windowsHide: true, encoding: 'utf8', timeout: 90_000,
    }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? error.signal ?? 'spawn error') : 0, stdout, stderr });
    });
    child.stdin?.end();
  });
}

function checked(result: CommandResult, label: string): string {
  assert.equal(result.code, 0, `${label}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

interface LifecycleReceipt {
  ok: boolean;
  instanceId?: string;
  pid?: number;
  requested?: boolean;
  ready?: boolean;
  stopped?: boolean;
}

interface ServiceChild {
  role: string;
  pid: number;
}

function receipt(result: CommandResult, label: string): LifecycleReceipt {
  const parsed = JSON.parse(checked(result, label)) as LifecycleReceipt;
  assert.equal(parsed.ok, true, label);
  return parsed;
}

async function eventually<T>(read: () => Promise<T | undefined>, label: string, waitMs = 10_000): Promise<T> {
  const deadline = performance.now() + waitMs;
  while (performance.now() < deadline) {
    const result = await read();
    if (result !== undefined) return result;
    await delay(50);
  }
  assert.fail(label);
}

async function probeBindablePort(port = 0): Promise<number> {
  const reservation = createTcpServer();
  reservation.listen({ host: '127.0.0.1', port, exclusive: true });
  await once(reservation, 'listening');
  const address = reservation.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  return address.port;
}

function getHealth(api: string): Promise<Response> {
  return fetch(`${api}/api/v1/health`, { signal: AbortSignal.timeout(1500), cache: 'no-store' });
}

function processExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    return true;
  }
}

test('native AAP lifecycle with a disposable PostgreSQL cluster', { timeout: 180_000 }, async t => {
  assert.ok(existsSync(cli) && existsSync(join(repo, 'dist', 'server', 'main.js')), '先运行 pnpm build');
  assert.ok(isAbsolute(pgBin), 'AAP_SERVICE_TEST_PG_BIN 必须指向本机 PostgreSQL bin 的绝对路径');
  if (isWindows) {
    assert.ok(isAbsolute(pythonw) && existsSync(pythonw), '需要 AAP_RSI_PYTHONW 指向绝对 pythonw.exe');
  }
  const pgExe = (command: string) => join(pgBin, isWindows ? `${command}.exe` : command);
  for (const program of ['initdb', 'postgres', 'pg_ctl', 'pg_isready']) {
    assert.ok(existsSync(pgExe(program)), `未找到 ${pgExe(program)}`);
  }

  const root = await mkdtemp(join(tmpdir(), 'aap-service-e2e-'));
  const data = join(root, 'pgdata');
  const local = join(root, '.local');
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(AAP_|PG|DATABASE_URL$|NODE_OPTIONS$)/i.test(key)));
  env.AAP_LAUNCHER_ROOT = root;
  if (isWindows) env.AAP_RSI_PYTHONW = pythonw;
  const pgCommand = (command: string, ...args: string[]) => run(pgExe(command), args, root, env);
  const service = (...args: string[]) => run(process.execPath, [cli, 'service', ...args, '--json'], root, env);
  const readChildren = async (instanceId: string): Promise<ServiceChild[]> => {
    const state = JSON.parse(await readFile(join(local, 'service', instanceId, 'state.json'), 'utf8')) as {
      children: ServiceChild[];
    };
    return state.children;
  };

  t.after(async () => {
    let stopped: CommandResult | undefined;
    if (existsSync(local)) {
      stopped = await service('stop');
    }
    if (existsSync(join(data, 'postmaster.pid'))) {
      checked(await pgCommand('pg_ctl', 'stop', '-D', data, '-m', 'fast', '-w', '-t', '20'), '清理测试 PostgreSQL');
    }
    if (stopped) checked(stopped, `清理服务进程失败，保留临时目录 ${root}`);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const port = await probeBindablePort();
  let pgPort = await probeBindablePort();
  if (port === pgPort) pgPort = await probeBindablePort();
  assert.notEqual(port, pgPort);
  const api = `http://127.0.0.1:${port}`;
  const baseDatabaseUrl = new URL(`postgres://${dbUser}@127.0.0.1:${pgPort}/postgres`);
  const databaseUrl = new URL(baseDatabaseUrl);
  databaseUrl.searchParams.set('options', `-c search_path=${schema}`);
  const db = new pg.Pool({ connectionString: databaseUrl.href, connectionTimeoutMillis: 1500 });
  const idleDatabaseErrors: Error[] = [];
  db.on('error', (error: Error & { code?: string }) => {
    // 停止本用例的数据库会中断管理连接池的空闲连接。
    if (error.code !== '57P01' && error.code !== 'ECONNRESET') idleDatabaseErrors.push(error);
  });
  const waitingOnLock = async (key: number) => {
    const result = await db.query('SELECT 1 FROM pg_locks WHERE locktype = $1 AND objid = $2 AND NOT granted',
      ['advisory', key]);
    return result.rowCount ? true : undefined;
  };
  const client = createClient({ baseUrl: api });
  const config = join(root, 'aap.service.json');
  const writeConfig = (postgresMode: 'external' | 'portable') => writeFile(config, JSON.stringify({
    defaults: {
      nodePath: process.execPath, postgresMode, pgBinDir: pgBin, pgDataDir: data,
      startTimeoutMs: 30_000, stopTimeoutMs: 30_000,
    },
  }));
  const startExternalPg = async () => checked(await pgCommand('pg_ctl', 'start', '-D', data,
    '-l', join(root, 'fixture-postgres.log'), '-o', `-h 127.0.0.1 -p ${pgPort}`, '-w', '-t', '20'), '启动测试 PostgreSQL');
  const stopExternalPg = async () => checked(await pgCommand('pg_ctl', 'stop', '-D', data,
    '-m', 'fast', '-w', '-t', '20'), '停止测试 PostgreSQL');

  try {
    // 只有构建产物指向真实仓库，配置、发行指针、日志和数据库始终落在临时根。
    await symlink(join(repo, 'dist'), join(root, 'dist'), isWindows ? 'junction' : 'dir');
    await writeFile(join(root, '.env'), [
      `AAP_PORT=${port}`,
      `AAP_DATABASE_URL=${databaseUrl.href}`,
      `AAP_DATA_DIR=${join(root, 'data')}`,
      `AAP_PLUGINS_DIR=${join(root, 'plugins')}`,
      'AAP_WORKER_COUNT=2',
      'AAP_WORKER_CONCURRENCY=1',
      'AAP_PG_POOL_MAX=4',
      'AAP_PG_SHARED_BUFFERS=32MB',
      'AAP_PG_MAX_CONNECTIONS=48',
      'AAP_WORKER_DRAIN_DEADLINE_MS=20000',
      'AAP_RSI_ENABLED=0',
    ].join('\n') + '\n');
    await writeConfig('portable');

    checked(await pgCommand('initdb', '-D', data, '--no-sync', '--locale=C', '--encoding=UTF8',
      '--auth=trust', `--username=${dbUser}`), '初始化临时 PostgreSQL 数据目录');
    if (!isWindows) await appendFile(join(data, 'postgresql.conf'), "\nunix_socket_directories = ''\n");
    await startExternalPg();
    const setup = new pg.Client({ connectionString: baseDatabaseUrl.href, connectionTimeoutMillis: 1500 });
    await setup.connect();
    try {
      await setup.query(`CREATE SCHEMA ${schema}`);
    } finally {
      await setup.end();
    }
    await stopExternalPg();

    const foreign = createServer((_, res) => {
      res.setHeader('content-type', 'application/json');
      res.setHeader('connection', 'close');
      res.setHeader('x-aap-service-instance', 'aap-service-unrelated-instance');
      res.end(JSON.stringify({ ok: true, release: null }));
    });
    foreign.listen(port, '127.0.0.1');
    await once(foreign, 'listening');
    try {
      const occupied = await service('start', '--wait-ms', '5000');
      assert.notEqual(occupied.code, 0, `外部 HTTP 200 不能作为本实例就绪回执\n${occupied.stdout}`);
      await service('stop');
      const response = await getHealth(api);
      assert.equal(response.ok, true, 'stop 不应终止外部监听器');
      assert.deepEqual(await response.json(), { ok: true, release: null });
    } finally {
      await new Promise<void>((resolve, reject) => foreign.close(error => error ? reject(error) : resolve()));
    }

    const launched = receipt(await service('start', '--no-wait'), '后台启动');
    assert.ok(launched.requested || launched.ready);
    const competingStarts = await Promise.all([service('start'), service('start')]);
    const [first, second] = competingStarts.map(result => receipt(result, '等待同一个服务实例'));
    assert.ok(first.instanceId);
    assert.equal(first.ready, true);
    assert.equal(second.ready, true);
    assert.equal(second.instanceId, first.instanceId);
    assert.equal(launched.instanceId, first.instanceId);
    const health = await getHealth(api);
    assert.equal(health.headers.get('x-aap-service-instance'), first.instanceId);
    assert.deepEqual(await health.json(), { ok: true, release: null });
    const workers = await eventually(async () => {
      const result = await client.listWorkers();
      if (result.summary.active === 2) return result.workers;
    }, '两个真实 Worker 尚未注册');
    assert.equal(workers.length, 2);
    assert.equal(new Set(workers.map(worker => worker.pid)).size, 2);
    const { rows: [version] } = await db.query<{ server_version: string }>('SHOW server_version');
    t.diagnostic(`${process.platform}/${process.arch}, Node ${process.version}, PostgreSQL ${version.server_version}`);

    let windowsPids: number[] = [];
    if (isWindows) {
      assert.ok(first.pid);
      const postgresPid = Number((await readFile(join(data, 'postmaster.pid'), 'utf8')).split(/\r?\n/, 1)[0]);
      const apiPid = (await readChildren(first.instanceId)).find(child => child.role === 'api')?.pid;
      assert.ok(apiPid && postgresPid > 0);
      const processIds = [first.pid, postgresPid, apiPid, ...workers.map(worker => worker.pid)];
      assert.equal(new Set(processIds).size, 5);
      const probe = join(repo, 'tests', 'service-windows-console.py');
      const output = checked(await run(pythonw, [probe, ...processIds.map(String)], root, env), 'Windows 进程树控制台核验');
      const evidence = JSON.parse(output) as Array<{ pid: number; hasConsole: boolean }>;
      windowsPids = evidence.map(process => process.pid);
      assert.ok(processIds.every(pid => windowsPids.includes(pid)));
      assert.ok(evidence.every(process => process.hasConsole === false));
      t.diagnostic(output.trim());
    }

    await db.query(`
      CREATE FUNCTION test_hold_verification() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(${receiptLock});
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER test_hold_verification BEFORE UPDATE ON steps FOR EACH ROW
      WHEN (OLD.status = 'running' AND NEW.status = 'done' AND NEW.key = 'verify')
      EXECUTE FUNCTION test_hold_verification()
    `);
    const gate = await db.connect();
    let stop: Promise<CommandResult>;
    let stopReturned = false;
    let taskId: string;
    try {
      await gate.query('SELECT pg_advisory_lock($1)', [receiptLock]);
      ({ id: taskId } = await client.createTask({
        workflow: 'local.jsonl-summary.v1',
        title: '服务停机排水验收',
        input: { lines: ['{"count":1}', '{"count":2}'] },
      }, randomUUID()));
      await eventually(() => waitingOnLock(receiptLock), 'Worker 尚未进入最终回执写入');

      const requested = receipt(await service('stop', '--no-wait'), '后台请求停止');
      assert.equal(requested.requested, true);
      if (isWindows) checked(await run(pythonw, [launcher, 'stop'], root, env), '原有停止快捷方式必须异步返回');
      const timedOut = await service('stop', '--wait-ms', '100');
      assert.notEqual(timedOut.code, 0, 'Worker 尚有在途回执时，短等待不能报告停止成功');
      stop = service('stop').then(result => {
        stopReturned = true;
        return result;
      });
      await eventually(async () => {
        const result = await db.query("SELECT 1 FROM worker_heartbeats WHERE status = 'draining' AND inflight = 1");
        if (result.rowCount) return true;
      }, 'Worker 未在运行中进入排水', 5000);
      assert.equal(stopReturned, false, '默认 stop 必须等待在途回执落库');
    } finally {
      try {
        await gate.query('SELECT pg_advisory_unlock($1)', [receiptLock]);
      } finally {
        gate.release();
      }
    }

    assert.equal(receipt(await stop, '等待 Worker、API 和 PostgreSQL 停止').stopped, true);
    assert.equal(await probeBindablePort(port), port);
    assert.equal(await probeBindablePort(pgPort), pgPort);
    assert.equal(existsSync(join(data, 'postmaster.pid')), false);
    if (isWindows) {
      await eventually(async () => windowsPids.every(processExited) ? true : undefined, 'Windows 进程树仍有残留');
    }

    const restarted = receipt(await service('start'), '同端口立即重启');
    assert.ok(restarted.instanceId && restarted.instanceId !== first.instanceId);
    assert.equal(restarted.ready, true);
    assert.equal((await client.getTask(taskId)).task.status, 'review');
    const drainedWorkers = (await client.listWorkers()).workers.filter(
      worker => workers.some(previous => previous.workerId === worker.workerId));
    assert.equal(drainedWorkers.length, 2);
    assert.ok(drainedWorkers.every(worker => worker.status === 'stopped' && worker.inflight === 0));
    const oldLeases = await db.query('SELECT 1 FROM worker_step_leases WHERE worker_id = ANY($1::text[])',
      [workers.map(worker => worker.workerId)]);
    assert.equal(oldLeases.rowCount, 0);
    assert.equal(receipt(await service('stop'), '停止重启后的实例').stopped, true);

    if (isWindows) await writeConfig('external');
    else await rm(config);
    await startExternalPg();
    const postgresIdentity = await db.query('SELECT pg_postmaster_start_time() AS started');
    const startupGate = await db.connect();
    try {
      // 迁移被真实数据库锁住，API 与 Worker 都还未启动。
      await startupGate.query('SELECT pg_advisory_lock($1)', [migrationLock]);
      const starting = receipt(await service('start', '--no-wait'), '接受后台启动');
      assert.equal(starting.requested, true);
      assert.notEqual(starting.ready, true);
      assert.ok(starting.instanceId);
      await eventually(() => waitingOnLock(migrationLock), '启动尚未进入迁移');
      const migrationPid = (await readChildren(starting.instanceId)).find(child => child.role === 'Database migration')?.pid;
      assert.ok(migrationPid);
      assert.equal(receipt(await service('stop'), '停止尚未就绪的实例').stopped, true);
      assert.equal(await probeBindablePort(port), port);
      assert.ok(processExited(migrationPid), '迁移子进程应已退出');
    } finally {
      try {
        await startupGate.query('SELECT pg_advisory_unlock($1)', [migrationLock]);
      } finally {
        startupGate.release();
      }
    }
    if (isWindows) {
      const direct = run(pythonw, [launcher, 'start'], root, env);
      await eventually(async () => (await getHealth(api).catch(() => undefined))?.ok ? true : undefined,
        '原有 pythonw.exe scripts/windows.pyw start 未监听', 30_000);
      checked(await run(pythonw, [launcher, 'stop'], root, env), '原有停止快捷方式');
      assert.equal(receipt(await service('stop'), '等待快捷方式发起的异步停止').stopped, true);
      checked(await direct, '原有启动快捷方式应干净退出');
    } else {
      assert.equal(receipt(await service('start'), '使用外部 PostgreSQL 启动').ready, true);
      assert.equal(receipt(await service('stop'), '停止使用外部 PostgreSQL 的实例').stopped, true);
    }
    assert.equal(await probeBindablePort(port), port);
    assert.deepEqual((await db.query('SELECT pg_postmaster_start_time() AS started')).rows, postgresIdentity.rows);
    assert.equal(receipt(await service('stop'), '重复停止').stopped, true);
    assert.deepEqual(idleDatabaseErrors, []);
  } catch (error) {
    for (const log of ['launcher.log', 'api.log', 'worker-1.log', 'worker-2.log', 'postgres.log']) {
      const lines = await readFile(join(local, log), 'utf8').catch(() => '');
      if (lines) t.diagnostic(`${log}\n${lines.slice(-4000)}`);
    }
    throw error;
  } finally {
    await db.end();
  }
});
