import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { buildDaemonSpec } from '../src/cli/daemon.ts';
import { SNAPSHOT_KEY, type T3Provider } from '../src/delivery/composition.ts';
import type { StageReceipt } from '../src/delivery/protocol.ts';
import { loadWorkflowSnapshots } from '../src/delivery/workflow-catalog.ts';
import { codeDeliveryCapabilities, type DeliveryTransport } from '../src/execution/t3-delivery.ts';
import { runGit } from '../src/orchestration/code-workflow.ts';
import type { PgTasks } from '../src/postgres/tasks.ts';
import type { PgWorkerRegistry } from '../src/postgres/workers.ts';
import { AlertNotifier, signAlertBody, type AlertPayload } from '../src/server/notifier.ts';
import { ControlPlaneWatchdog } from '../src/server/watchdog.ts';

const repo = fileURLToPath(new URL('../', import.meta.url));
const launcher = join(repo, 'scripts', 'windows.pyw');

interface ReceivedWebhook {
  readonly headers: IncomingMessage['headers'];
  readonly rawBody: string;
  readonly payload: AlertPayload;
}

async function startWebhookReceiver(options: { failFirstCount?: number } = {}): Promise<{
  url: string;
  received: ReceivedWebhook[];
  close: () => Promise<void>;
}> {
  const received: ReceivedWebhook[] = [];
  let remainingFailures = options.failFirstCount ?? 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      if (remainingFailures > 0) {
        remainingFailures -= 1;
        res.statusCode = 503;
        res.end('transient failure');
        return;
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const payload = JSON.parse(rawBody) as AlertPayload;
      received.push({ headers: req.headers, rawBody, payload });
      res.statusCode = 200;
      res.end('ok');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}/webhook`,
    received,
    close: () => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())),
  };
}

async function probeBindablePort(): Promise<number> {
  const srv = createTcpServer();
  srv.listen({ host: '127.0.0.1', port: 0, exclusive: true });
  await once(srv, 'listening');
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  await new Promise<void>((resolve, reject) => srv.close(err => err ? reject(err) : resolve()));
  return addr.port;
}

function runPython(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number | string; stdout: string; stderr: string }> {
  const program = process.platform === 'win32' ? 'python.exe' : 'python3';
  return new Promise(resolve => {
    const child = execFile(program, args, {
      cwd, env, windowsHide: true, encoding: 'utf8', timeout: 30_000,
    }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? error.signal ?? 'spawn-error') : 0, stdout, stderr });
    });
    child.stdin?.end();
  });
}

async function eventually<T>(fn: () => Promise<T | undefined>, label: string, timeoutMs = 15_000): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const val = await fn();
    if (val !== undefined) return val;
    await delay(50);
  }
  assert.fail(`Timeout waiting for: ${label}`);
}

async function initTempRepo(tempDir: string): Promise<{ repoDir: string; artifactDir: string; baseCommit: string }> {
  const repoDir = join(tempDir, 'repo');
  const artifactDir = join(tempDir, 'artifacts');
  await mkdir(repoDir, { recursive: true });
  await mkdir(artifactDir, { recursive: true });
  await runGit(repoDir, ['init', '-q']);
  await runGit(repoDir, ['config', 'user.name', 'AAP 7x24 Test']);
  await runGit(repoDir, ['config', 'user.email', 'test@example.invalid']);
  await writeFile(join(repoDir, 'app.txt'), 'base\n', 'utf8');
  await runGit(repoDir, ['add', '--', 'app.txt']);
  await runGit(repoDir, ['commit', '-qm', 'init']);
  const baseCommit = await runGit(repoDir, ['rev-parse', 'HEAD']);
  return { repoDir, artifactDir, baseCommit };
}

function makeFakeTasks() {
  const checkpoints = new Map<string, Record<string, unknown>>();
  return {
    checkpoints,
    tasks: {
      deliveryCheckpoint: async (claim: { key: string }) => checkpoints.get(claim.key) ?? {},
      saveDeliveryCheckpoint: async (claim: { key: string }, value: Record<string, unknown>) => {
        checkpoints.set(claim.key, value);
      },
    } as unknown as PgTasks,
  };
}

// ============================================================================
// 故障注入 1：真实进程监督器单 Worker 崩溃隔离自愈 + 日志轮转 + 崩溃循环熔断 + Webhook 上报
// ============================================================================
test('Fault Injection 1（进程级 7×24 自愈）：强杀单个 Worker 不连坐 API/其余 Worker，自动退避拉起，超限熔断并推送 HMAC 告警', { timeout: 60_000 }, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-supervisor-heal-')));
  const webhookSecret = 'test-supervisor-secret-7x24';
  const receiver = await startWebhookReceiver();
  const apiPort = await probeBindablePort();

  // 构造一个极简假 dist/server/main.js（支持 migrate / api / worker 三角色）
  const fakeDist = join(temp, 'dist', 'server');
  await mkdir(fakeDist, { recursive: true });
  await mkdir(join(temp, '.local'), { recursive: true });
  const fakeMain = `
import http from 'node:http';
const mode = process.argv[2];
if (mode === 'migrate') {
  console.log('fake migrate ok');
  process.exit(0);
}
if (mode === 'api') {
  const port = Number(process.env.AAP_PORT);
  const instanceId = process.env.AAP_SERVICE_INSTANCE_ID || '';
  const server = http.createServer((req, res) => {
    if (req.url === '/api/v1/health') {
      res.setHeader('content-type', 'application/json');
      if (instanceId) res.setHeader('x-aap-service-instance', instanceId);
      res.end(JSON.stringify({ ok: true, release: null }));
      return;
    }
    if (req.url === '/api/v1/workers') {
      res.setHeader('content-type', 'application/json');
      const count = Number(process.env.AAP_WORKER_COUNT || 1);
      const workers = Array.from({ length: count }, (_, i) => ({
        workerId: 'aap-' + instanceId + '-' + (i + 1),
        status: 'active',
        alive: true,
      }));
      res.end(JSON.stringify({ workers }));
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  server.listen(port, '127.0.0.1', () => {
    console.log('fake api listening ' + port);
  });
  process.stdin.resume();
  process.stdin.on('end', () => { server.close(() => process.exit(0)); });
  process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
} else if (mode === 'worker') {
  console.log('fake worker started ' + (process.env.AAP_WORKER_ID || '') + ' ' + 'x'.repeat(1200));
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
}
`;
  await writeFile(join(fakeDist, 'main.js'), fakeMain, 'utf8');
  await writeFile(join(temp, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  await writeFile(join(temp, 'aap.service.json'), JSON.stringify({
    defaults: {
      nodePath: process.execPath,
      postgresMode: 'external',
      startTimeoutMs: 15000,
      stopTimeoutMs: 5000,
    },
  }), 'utf8');
  await writeFile(join(temp, '.env'), [
    `AAP_PORT=${apiPort}`,
    'AAP_DATABASE_URL=postgresql://aap:test@127.0.0.1:5432/aap',
    'AAP_WORKER_COUNT=2',
    'AAP_SUPERVISOR_AUTO_RESTART=1',
    'AAP_SUPERVISOR_MAX_RESTARTS=2',
    'AAP_SUPERVISOR_RESTART_WINDOW_S=120',
    'AAP_SUPERVISOR_BACKOFF_S=0.1,0.1',
    'AAP_LOG_MAX_BYTES=1024',
    'AAP_LOG_BACKUPS=2',
    `AAP_ALERT_WEBHOOK_URL=${receiver.url}`,
    `AAP_ALERT_WEBHOOK_SECRET=${webhookSecret}`,
  ].join('\n') + '\n', 'utf8');

  const childEnv: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(AAP_|PG|DATABASE_URL$)/i.test(k))),
    AAP_LAUNCHER_ROOT: temp,
    AAP_SERVICE_CLI_NODE: process.execPath,
  };

  let instanceId = '';
  try {
    const startRes = await runPython([launcher, 'service-start', '--wait-ms', '15000'], temp, childEnv);
    assert.equal(startRes.code, 0, `service-start failed:\n${startRes.stdout}\n${startRes.stderr}`);
    const startReceipt = JSON.parse(startRes.stdout) as { ok: boolean; ready: boolean; instanceId: string };
    assert.equal(startReceipt.ok, true);
    assert.equal(startReceipt.ready, true);
    instanceId = startReceipt.instanceId;

    const statePath = join(temp, '.local', 'service', instanceId, 'state.json');
    type SupState = {
      status: string;
      autoRestart?: boolean;
      restarts?: Record<string, number>;
      crashLoop?: { specKey: string; count: number };
      children: Array<{ role: string; specKey?: string; ordinal?: number; pid: number }>;
    };
    const readState = async () => JSON.parse(await readFile(statePath, 'utf8')) as SupState;

    const initial = await readState();
    assert.equal(initial.autoRestart, true);
    const apiChild = initial.children.find(c => c.role === 'api')!;
    const worker1 = initial.children.find(c => c.specKey === 'worker-1')!;
    const worker2 = initial.children.find(c => c.specKey === 'worker-2')!;
    assert.ok(apiChild && worker1 && worker2);

    // 注入 1：强杀 worker-1 -> 验证不连坐 API 与 worker-2，自动退避重启并触发日志轮转
    process.kill(worker1.pid);

    const afterHeal1 = await eventually(async () => {
      const st = await readState();
      const w1 = st.children.find(c => c.specKey === 'worker-1');
      if (w1 && w1.pid !== worker1.pid && (st.restarts?.['worker-1'] ?? 0) >= 1) return st;
      return undefined;
    }, 'worker-1 auto-restart #1');

    // 验证 API 和 worker-2 零中断（PID 完全没变，且健康接口仍 200 OK）
    assert.equal(afterHeal1.children.find(c => c.role === 'api')?.pid, apiChild.pid, 'API 不应被单 Worker 崩溃连坐重启');
    assert.equal(afterHeal1.children.find(c => c.specKey === 'worker-2')?.pid, worker2.pid, 'worker-2 不应被 worker-1 崩溃影响');
    const healthRes = await fetch(`http://127.0.0.1:${apiPort}/api/v1/health`);
    assert.equal(healthRes.status, 200);

    // 验证重启时触发了日志轮转（worker-1.log > 1024B -> worker-1.log.1）
    assert.equal(existsSync(join(temp, '.local', 'worker-1.log.1')), true, '超过阈值后应生成轮转备份 worker-1.log.1');

    // 验证 Webhook 收到 degraded + recovered 且 HMAC 签名有效
    await eventually(async () => {
      const events = receiver.received.map(r => r.payload.event);
      return events.includes('service.degraded') && events.includes('service.recovered') ? true : undefined;
    }, 'webhook degraded + recovered events');
    for (const item of receiver.received) {
      assert.equal(item.headers['x-aap-signature-256'], signAlertBody(item.rawBody, webhookSecret));
    }

    // 注入 2：继续强杀 worker-1 第 2 次（允许自愈）和第 3 次（超过 maxRestarts=2 -> 触发崩溃循环熔断）
    const w1SecondPid = afterHeal1.children.find(c => c.specKey === 'worker-1')!.pid;
    process.kill(w1SecondPid);
    const afterHeal2 = await eventually(async () => {
      const st = await readState();
      const w1 = st.children.find(c => c.specKey === 'worker-1');
      if (w1 && w1.pid !== w1SecondPid && (st.restarts?.['worker-1'] ?? 0) >= 2) return st;
      return undefined;
    }, 'worker-1 auto-restart #2');

    const w1ThirdPid = afterHeal2.children.find(c => c.specKey === 'worker-1')!.pid;
    process.kill(w1ThirdPid);

    const tripped = await eventually(async () => {
      const st = await readState();
      if (st.status === 'failed' && st.crashLoop?.specKey === 'worker-1') return st;
      return undefined;
    }, 'worker-1 crash-loop circuit breaker');
    assert.equal(tripped.crashLoop?.count, 3);

    await eventually(async () => {
      return receiver.received.find(r => r.payload.event === 'service.degraded' && r.payload.severity === 'critical');
    }, 'critical crash-loop webhook alert');
  } finally {
    await runPython([launcher, 'service-stop', '--wait-ms', '8000'], temp, childEnv).catch(() => {});
    await receiver.close();
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
});

// ============================================================================
// 故障注入 2：执行期「无进展卡死（No-Progress Stall）」早发现与防误杀
// ============================================================================
test('Fault Injection 2A（无进展卡死早发现）：T3 永远 running 且无进展，远早于墙钟超时即切换 backupT3 自愈', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-idle-stall-')));
  const prevQuota = process.env.AAP_QUOTA_FILE;
  process.env.AAP_QUOTA_FILE = join(temp, 'quota.json');
  try {
    const { repoDir, artifactDir, baseCommit } = await initTempRepo(temp);
    const snapshots = await loadWorkflowSnapshots({ localDir: null, extraCatalogFile: null });
    const tiered = snapshots.find(s => s.key === 'agent.tiered-swarm.v1')!;
    const { checkpoints, tasks } = makeFakeTasks();

    const transportFactory = (provider: T3Provider): DeliveryTransport => ({
      profile: `prof-${provider.key}`,
      register: async () => `proj-${provider.key}`,
      find: async () => undefined,
      async start(cwd) {
        if (provider.key !== 't3-scout-flash') {
          const job = JSON.parse(await readFile(join(cwd, '.aap-stage-input.json'), 'utf8')) as {
            expected: { taskId: string; stage: StageReceipt['stage']; attemptId: string; inputDigest: string };
          };
          const receipt: StageReceipt = {
            ...job.expected,
            verdict: 'passed',
            summary: '备用模型接管僵死主模型并完成任务',
            evidence: ['idle-stall-failover'],
            contextPack: 'app.txt:1 base',
          };
          await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify(receipt, null, 2), 'utf8');
        }
        return `thread-${provider.key}`;
      },
      async poll() {
        // 故障注入：主模型假活（永远返回 running），备用模型正常完成
        return provider.key === 't3-scout-flash' ? 'running' : 'settled';
      },
      async probeActivity() {
        // 活动水位冻结不变，模拟模型卡死无任何输出
        return 'running|msg-0|len-0';
      },
    });

    const caps = codeDeliveryCapabilities({
      tasks,
      repoRoot: repoDir,
      artifactDir,
      composedTransport: transportFactory,
      pollMs: 25,
      waitMs: 5000,
      maxStageDurationMs: 60_000, // 墙钟故意设很大（60s）
      maxStageIdleMs: 120,        // 无进展看门狗设 120ms，验证提前截断
    });

    const scoutCap = caps.get('agent.delivery.composed:scout')!;
    const claim = {
      taskId: randomUUID(),
      version: 1,
      key: 'scout',
      attempt: 1,
      input: {
        repository: 'aap',
        baseCommit,
        allowedPaths: ['app.txt'],
        originalRequest: '测试无进展看门狗早发现',
        [SNAPSHOT_KEY]: tiered,
      },
      goal: { objective: '采集情报', acceptance: ['产出 contextPack'] },
      upstreams: {},
    } as never;

    const started = performance.now();
    const firstOut = await scoutCap(claim, new AbortController().signal);
    const elapsedMs = performance.now() - started;

    assert.ok(elapsedMs < 5000, `应在远小于 60s 墙钟上限内止损，实际耗时 ${Math.round(elapsedMs)}ms`);
    const nextAttempt = firstOut.deliveryAttempt as {
      status: string;
      backupIndex: number;
      backupHistory: Array<{ error: string }>;
    };
    assert.equal(nextAttempt.status, 'reconciling');
    assert.equal(nextAttempt.backupIndex, 1);
    assert.match(nextAttempt.backupHistory[0]!.error, /无进展看门狗止损/);

    // 模拟 Worker 重入 -> backupT3[1] 立即自愈完成
    checkpoints.set('scout', firstOut);
    const secondOut = await scoutCap(claim, new AbortController().signal);
    assert.equal((secondOut.receipt as StageReceipt).verdict, 'passed');
  } finally {
    if (prevQuota === undefined) delete process.env.AAP_QUOTA_FILE;
    else process.env.AAP_QUOTA_FILE = prevQuota;
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
});

test('Fault Injection 2B（防误杀）：持续有活动进展的长耗时任务即使超过 maxStageIdleMs 也不会被误杀', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-idle-no-false-positive-')));
  const prevQuota = process.env.AAP_QUOTA_FILE;
  process.env.AAP_QUOTA_FILE = join(temp, 'quota.json');
  try {
    const { repoDir, artifactDir, baseCommit } = await initTempRepo(temp);
    const snapshots = await loadWorkflowSnapshots({ localDir: null, extraCatalogFile: null });
    const tiered = snapshots.find(s => s.key === 'agent.tiered-swarm.v1')!;
    const { tasks } = makeFakeTasks();

    let ticks = 0;
    let savedCwd = '';
    const transportFactory = (provider: T3Provider): DeliveryTransport => ({
      profile: `prof-${provider.key}`,
      register: async () => `proj-${provider.key}`,
      find: async () => undefined,
      async start(cwd) {
        savedCwd = cwd;
        return `thread-${provider.key}`;
      },
      async poll() {
        ticks += 1;
        if (ticks >= 7) {
          const job = JSON.parse(await readFile(join(savedCwd, '.aap-stage-input.json'), 'utf8')) as {
            expected: { taskId: string; stage: StageReceipt['stage']; attemptId: string; inputDigest: string };
          };
          const receipt: StageReceipt = {
            ...job.expected,
            verdict: 'passed',
            summary: '持续推进后正常交付',
            evidence: ['steady-progress'],
            contextPack: 'app.txt:1 base',
          };
          await writeFile(join(savedCwd, '.aap-stage-receipt.json'), JSON.stringify(receipt, null, 2), 'utf8');
          return 'settled';
        }
        return 'running';
      },
      async probeActivity() {
        // 每次 poll 都有新的消息进展指纹
        return `running|step-${ticks}`;
      },
    });

    const caps = codeDeliveryCapabilities({
      tasks,
      repoRoot: repoDir,
      artifactDir,
      composedTransport: transportFactory,
      pollMs: 35,
      waitMs: 5000,
      maxStageDurationMs: 60_000,
      maxStageIdleMs: 120, // 总耗时 ~245ms > 120ms，但每 35ms 都有进展 -> 绝不能误杀
    });

    const scoutCap = caps.get('agent.delivery.composed:scout')!;
    const claim = {
      taskId: randomUUID(),
      version: 1,
      key: 'scout',
      attempt: 1,
      input: {
        repository: 'aap',
        baseCommit,
        allowedPaths: ['app.txt'],
        originalRequest: '测试持续进展防误杀',
        [SNAPSHOT_KEY]: tiered,
      },
      goal: { objective: '采集情报', acceptance: ['产出 contextPack'] },
      upstreams: {},
    } as never;

    const out = await scoutCap(claim, new AbortController().signal);
    assert.equal((out.receipt as StageReceipt).verdict, 'passed');
    assert.ok(ticks >= 7);
  } finally {
    if (prevQuota === undefined) delete process.env.AAP_QUOTA_FILE;
    else process.env.AAP_QUOTA_FILE = prevQuota;
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
});

// ============================================================================
// 故障注入 3 & 4：控制面 Watchdog 巡检 + 死租约回收 + 主动 Webhook 告警（含重试/冷却/恢复）+ 孤儿资源自洁
// ============================================================================
test('Fault Injection 3 & 4（控制面 Watchdog + Webhook + 7×24 卫生自洁）：全链路告警、冷却去重、恢复通知与孤儿清理', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-watchdog-chaos-')));
  const secret = 'watchdog-hmac-secret';
  // 注入 Webhook 首次 503 瞬时失败，验证自动重试投递成功
  const receiver = await startWebhookReceiver({ failFirstCount: 1 });

  try {
    const artifactDir = join(temp, 'artifacts');
    const slotsDir = join(temp, 'slots');
    const activeAttemptId = 'attempt-active-running';
    const orphanAttemptId = 'attempt-orphan-old';
    await mkdir(join(artifactDir, '.code-delivery', activeAttemptId), { recursive: true });
    await mkdir(join(artifactDir, '.code-delivery', orphanAttemptId), { recursive: true });
    await mkdir(slotsDir, { recursive: true });

    // 把两个目录 mtime 都调成 5 小时前，验证只清孤儿、绝不误删活跃任务目录
    const fiveHoursAgo = new Date(Date.now() - 5 * 3600_000);
    await utimes(join(artifactDir, '.code-delivery', activeAttemptId), fiveHoursAgo, fiveHoursAgo);
    await utimes(join(artifactDir, '.code-delivery', orphanAttemptId), fiveHoursAgo, fiveHoursAgo);

    // 写入一个死 PID 的僵尸运行槽位
    await writeFile(join(slotsDir, 'slot-1.lease.json'), JSON.stringify({
      slotId: 1,
      leaseId: 'dead-lease-1',
      owner: 'crashed-worker',
      pid: 999999,
      frontendPort: 3100,
      backendPort: 8100,
      previewPort: 4100,
      testDbSchema: 'aap_slot_1',
      browserProfile: 'aap-slot-1',
      acquiredAt: fiveHoursAgo.toISOString(),
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    }), 'utf8');

    const baseNowMs = 1_800_000_000_000;
    let nowMs = baseNowMs;
    let activeWorkerCount = 0;
    let poolWaiting = 3;
    let reapedOnce = false;
    let includeNewFailure = false;
    let includeStalledQueued = true;
    let includeStalledRunning = true;

    const fakePool = {
      totalCount: 16,
      idleCount: 0,
      get waitingCount() { return poolWaiting; },
      async query(sql: string) {
        if (sql.includes("WHERE status = 'queued'")) {
          return {
            rows: includeStalledQueued
              ? [{ id: '11111111-1111-4111-8111-111111111111', title: '卡在排队的订单任务', workflow: 'agent.code-delivery.v1', updated_at: new Date(nowMs - 600_000) }]
              : [],
          };
        }
        if (sql.includes("WHERE t.status = 'running'")) {
          return {
            rows: includeStalledRunning
              ? [{
                  task_id: '22222222-2222-4222-8222-222222222222',
                  title: '卡在开发的页面任务',
                  workflow: 'agent.frontend-delivery.v1',
                  step_key: 'develop',
                  attempt: 2,
                  task_updated_at: new Date(nowMs - 900_000),
                  lease_until: new Date(nowMs + 10_000),
                  attempt_id: activeAttemptId,
                  started_at_ms: String(nowMs - 900_000),
                  last_progress_at_ms: String(nowMs - 700_000),
                }]
              : [],
          };
        }
        if (sql.includes("WHERE status = 'review'")) {
          return {
            rows: [{ id: '33333333-3333-4333-8333-333333333333', title: '待人工验收的需求', workflow: 'agent.code-delivery.v1', updated_at: new Date(nowMs - 900_000) }],
          };
        }
        if (sql.includes('FROM approval_requests')) {
          return { rows: [] };
        }
        if (sql.includes("WHERE status IN ('failed', 'rejected')")) {
          const rows = [
            // 历史旧失败：首次巡检应仅建立基线，不补发陈年告警
            { id: '99999999-9999-4999-8999-999999999999', title: '昨天失败的老任务', workflow: 'agent.code-delivery.v1', status: 'failed', updated_at: new Date(baseNowMs - 86_400_000) },
          ];
          if (includeNewFailure) {
            rows.unshift({
              id: '44444444-4444-4444-8444-444444444444',
              title: '刚刚失败的新任务',
              workflow: 'agent.backend-delivery.v1',
              status: 'failed',
              updated_at: new Date(baseNowMs + 5_000),
            });
          }
          return { rows };
        }
        return { rows: [] };
      },
    } as unknown as Pool;

    const fakeWorkers = {
      async reapDeadWorkerLeases() {
        if (!reapedOnce) {
          reapedOnce = true;
          return { reapedWorkers: ['dead-worker-1'], releasedStepCount: 2 };
        }
        return { reapedWorkers: [], releasedStepCount: 0 };
      },
      async listWorkers() {
        return activeWorkerCount > 0
          ? [{ workerId: 'worker-alive-1', alive: true, status: 'active' }]
          : [{ workerId: 'dead-worker-1', alive: false, status: 'stopped' }];
      },
    } as unknown as PgWorkerRegistry;

    const notifier = new AlertNotifier({
      webhookUrls: [receiver.url],
      webhookSecret: secret,
      cooldownMs: 300_000,
      retryBaseDelayMs: 20,
      now: () => nowMs,
    });

    const watchdog = new ControlPlaneWatchdog({
      pool: fakePool,
      workers: fakeWorkers,
      notifier,
      artifactDir,
      slotsDir,
      minActiveWorkers: 1,
      queuedStallMs: 300_000,
      runningStallMs: 480_000,
      humanWaitMs: 600_000,
      cleanupIntervalMs: 60_000,
      orphanWorktreeAgeMs: 3600_000,
      now: () => nowMs,
    });

    // Tick 1：回收 2 个僵尸步骤租约 + 清理 1 个死槽位 + 清理 1 个孤儿目录（保留活跃目录）+ 触发告警（含重试恢复 503）
    const tick1 = await watchdog.runTickOnce();
    assert.equal(tick1.reapedSteps, 2);
    assert.equal(tick1.reclaimedSlots, 1);
    assert.equal(tick1.cleanedOrphanWorktrees, 1);
    assert.equal(tick1.stalledQueuedTasks, 1);
    assert.equal(tick1.stalledRunningSteps, 1);
    assert.equal(tick1.waitingHumanCount, 1);
    assert.equal(tick1.newFailedTasks, 0, '历史旧失败首轮仅建基线不应误报');
    assert.equal(existsSync(join(artifactDir, '.code-delivery', orphanAttemptId)), false, '孤儿目录应被清理');
    assert.equal(existsSync(join(artifactDir, '.code-delivery', activeAttemptId)), true, '活跃任务工作树绝不可误删');

    const firstTickCount = receiver.received.length;
    assert.equal(firstTickCount, 4, '应推送 workers.low + queued.stalled + running.stalled + needs_human 共 4 条');
    for (const item of receiver.received) {
      assert.equal(item.headers['x-aap-signature-256'], signAlertBody(item.rawBody, secret));
    }

    // Tick 2（10 秒后，处于 5 分钟冷却窗口内）：重复项被冷却去重；但 poolWaiting 连续 2 轮触发拥堵告警，且新增失败任务立即告警
    nowMs += 10_000;
    includeNewFailure = true;
    const tick2 = await watchdog.runTickOnce();
    assert.equal(tick2.newFailedTasks, 1);
    const snap2 = watchdog.snapshot();
    assert.ok(snap2.notifier.suppressedCount >= 4, '冷却期内重复告警应被抑制，禁止刷屏');
    const newEventsTick2 = receiver.received.slice(firstTickCount).map(r => `${r.payload.event}:${r.payload.dedupKey}`);
    assert.ok(newEventsTick2.some(e => e.startsWith('task.failed:')), '新失败任务应第一时间上升');
    assert.ok(newEventsTick2.includes('service.degraded:service.pg_pool.waiting'), '连接池连续 2 轮排队应触发拥堵告警');

    // Tick 3：全部故障恢复 -> 推送 service.recovered 恢复通知
    const beforeRecovery = receiver.received.length;
    nowMs += 10_000;
    activeWorkerCount = 1;
    poolWaiting = 0;
    includeStalledQueued = false;
    includeStalledRunning = false;
    await watchdog.runTickOnce();

    const recoveryEvents = receiver.received.slice(beforeRecovery);
    assert.ok(recoveryEvents.every(r => r.payload.event === 'service.recovered'));
    const recoveredKeys = new Set(recoveryEvents.map(r => r.payload.dedupKey));
    assert.ok(recoveredKeys.has('service.workers.low'));
    assert.ok(recoveredKeys.has('service.pg_pool.waiting'));
    assert.ok(recoveredKeys.has('task.stalled.queued:11111111-1111-4111-8111-111111111111'));
    assert.ok(recoveredKeys.has('task.stalled.running:22222222-2222-4222-8222-222222222222:develop'));
    assert.equal(watchdog.snapshot().notifier.activeAlertKeys.length, 0);
  } finally {
    await receiver.close();
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
});

// ============================================================================
// 故障注入 5：三端（macOS / Linux / Windows）OS 级 7×24 保活守护配置校验
// ============================================================================
test('Fault Injection 5（三端适配）：macOS launchd / Linux systemd / Windows Task Scheduler 7×24 保活配置生成正确', () => {
  const mac = buildDaemonSpec({
    platform: 'darwin',
    hostRoot: '/Users/dev/aap',
    launcherPath: '/Users/dev/aap/scripts/windows.pyw',
    pythonPath: '/usr/bin/python3',
    homeDir: '/Users/dev',
  });
  assert.match(mac.configPath, /Library[\\/]LaunchAgents[\\/]com\.aap\.service\.plist$/);
  assert.match(mac.content, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(mac.content, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(mac.content, /<string>service-foreground<\/string>/);
  assert.equal(mac.installCommands.some(c => c.program === 'launchctl' && c.args[0] === 'bootstrap'), true);

  const linux = buildDaemonSpec({
    platform: 'linux',
    hostRoot: '/home/dev/aap',
    launcherPath: '/home/dev/aap/scripts/windows.pyw',
    pythonPath: '/usr/bin/python3',
    homeDir: '/home/dev',
  });
  assert.match(linux.configPath, /\.config[\\/]systemd[\\/]user[\\/]aap\.service$/);
  assert.match(linux.content, /Restart=always/);
  assert.match(linux.content, /StartLimitBurst=5/);
  assert.match(linux.content, /KillSignal=SIGTERM/);
  assert.match(linux.content, /service-foreground/);
  assert.equal(linux.installCommands.some(c => c.program === 'systemctl' && c.args.includes('enable')), true);

  const win = buildDaemonSpec({
    platform: 'win32',
    hostRoot: 'E:\\code\\AgentAutomationPlatform',
    launcherPath: 'E:\\code\\AgentAutomationPlatform\\scripts\\windows.pyw',
    pythonPath: 'C:\\Python312\\pythonw.exe',
    homeDir: 'C:\\Users\\dev',
  });
  assert.match(win.configPath, /aap-daemon-task\.xml$/);
  assert.match(win.content, /<Hidden>true<\/Hidden>/);
  assert.match(win.content, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(win.content, /<RestartOnFailure>/);
  assert.match(win.content, /pythonw\.exe/);
  assert.match(win.content, /service-foreground/);
  assert.equal(win.installCommands[0]?.args.includes('/Create'), true);
});
