import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import pg from 'pg';
import {
  localBackend,
  work,
  type Capability,
  type ExecutionBackend,
  type JsonObject,
  type JsonValue,
} from '@aap/core';
import { artifactName, fileSha256 } from '../src/artifacts.ts';
import {
  createGuardedExternalExecutor,
  type ApprovalGate,
  type ExternalActionAdapter,
  type ExternalActionRequest,
  type ExternalDispatchResult,
  type ExternalInspectResult,
} from '../src/execution/external-action.ts';
import { jsonlCapabilities, jsonlWorkflow } from '../src/local/workflow.ts';
import {
  advanceLeadApprovalStep,
  leadOrchestrateCapabilities,
  leadOrchestrateWorkflow,
  parseLeadOrchestrateInput,
} from '../src/orchestration/lead.ts';
import { ApprovalConflict, PgApprovals } from '../src/postgres/approvals.ts';
import { AutoPolicyError, PgAutoPolicy } from '../src/postgres/auto-policy.ts';
import { PgSharedContext } from '../src/postgres/context.ts';
import { PgLedger } from '../src/postgres/ledger.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgRerun } from '../src/postgres/rerun.ts';
import { PgTasks, TaskConflict, type Workflow } from '../src/postgres/tasks.ts';
import { PgTraceTree } from '../src/postgres/trace-tree.ts';

/**
 * M3（v12）Wave 2 · 目标中态总验收长期压测套件（v12g）。
 *
 * 四个场景都在真实 PostgreSQL 上运行真实的多 Worker 并发，不使用任何内存替身：
 * 1. 多单耦合并发 + 共享资源写序仲裁锁竞争；
 * 2. 审批休眠释放租约 → 停机重启 → 批量恢复续跑；
 * 3. 上游重交精准级联重跑 + 在途步骤保护；
 * 4. 停机在途收敛 + 外部副作用零重发 + 自动放行原子熔断。
 *
 * 连接预算：便携 PostgreSQL `max_connections = 24`。每个用例的数据连接池上限 6，
 * 管理连接池上限 2；用例结束在 `finally` 完整 `DROP SCHEMA CASCADE` + `pool.end()`，
 * 并显式核对 `pg_stat_activity` 中不再残留本用例的 `application_name` 连接。
 */

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

const SERVICE_POOL_MAX = 6;
const ADMIN_POOL_MAX = 2;
const LEASE_MS = 30_000;
const WORKER_PAUSE_MS = 400;

const jsonl: Workflow = jsonlWorkflow();
const leadWorkflow: Workflow = leadOrchestrateWorkflow();

interface Fixture {
  readonly schema: string;
  readonly appName: string;
  readonly admin: pg.Pool;
  readonly pool: pg.Pool;
  readonly tasks: PgTasks;
  readonly contexts: PgSharedContext;
  readonly approvals: PgApprovals;
  readonly rerun: PgRerun;
  readonly tree: PgTraceTree;
  readonly ledger: PgLedger;
  readonly policy: PgAutoPolicy;
  readonly artifactDir: string;
}

async function fixture(): Promise<Fixture> {
  if (!url) throw new Error('AAP_TEST_DATABASE_URL 未设置。');
  const schema = `aap_midstate_${randomUUID().replaceAll('-', '')}`;
  const appName = `midstate_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const admin = new pg.Pool({ connectionString: url, max: ADMIN_POOL_MAX });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({
    connectionString: url,
    max: SERVICE_POOL_MAX,
    options: `-c search_path=${schema} -c application_name=${appName}`,
  });
  await migrate(pool);
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-midstate-'));
  const tasks = new PgTasks(pool);
  return {
    schema,
    appName,
    admin,
    pool,
    tasks,
    contexts: new PgSharedContext(pool),
    approvals: new PgApprovals(pool),
    rerun: new PgRerun(pool, tasks),
    tree: new PgTraceTree(pool),
    ledger: new PgLedger(pool),
    policy: new PgAutoPolicy(pool),
    artifactDir,
  };
}

/** 结束用例：关闭数据池、删除隔离 schema、清理临时产物，并核对零残留。 */
async function teardown(f: Fixture): Promise<void> {
  await rm(f.artifactDir, { recursive: true, force: true }).catch(() => undefined);
  await f.pool.end().catch(() => undefined);
  await f.admin.query(`DROP SCHEMA IF EXISTS "${f.schema}" CASCADE`).catch(() => undefined);
  const probe = new pg.Client({ connectionString: url });
  await probe.connect();
  try {
    const { rows: [leaked] } = await probe.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1', [f.appName]);
    assert.equal(leaked?.n, 0, '用例结束时不得残留数据库连接');
    const { rows: [schemaLeft] } = await probe.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = $1', [f.schema]);
    assert.equal(schemaLeft?.n, 0, '用例结束时必须已删除隔离 schema');
  } finally {
    await probe.end();
  }
  await f.admin.end().catch(() => undefined);
  assert.equal(
    await stat(f.artifactDir).then(() => true, () => false),
    false,
    '用例结束时必须清理临时产物目录',
  );
}

type PollResult = { done: boolean; progress: string };

/** 轮询直到完成：每轮打印真实进度，状态停滞 20 秒立刻失败，不做盲目等待。 */
async function until(label: string, budgetMs: number, poll: () => Promise<PollResult>): Promise<void> {
  const started = Date.now();
  let lastProgress = '';
  let lastChange = started;
  for (;;) {
    if (Date.now() - started > budgetMs) {
      throw new Error(`${label} 超时 ${budgetMs}ms，最后进度：${lastProgress || '（无）'}`);
    }
    const { done, progress } = await poll();
    if (done) {
      console.log(`[${label}] 完成：${progress}`);
      return;
    }
    if (progress !== lastProgress) {
      lastProgress = progress;
      lastChange = Date.now();
    } else if (Date.now() - lastChange > 20_000) {
      throw new Error(`${label} 停滞超过 20s，进度：${progress}`);
    }
    console.log(`[${label}] ${progress}`);
    await pause(60);
  }
}

async function liveLeases(f: Fixture): Promise<number> {
  const { rows: [row] } = await f.pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM steps WHERE lease_until IS NOT NULL OR status='running'");
  return row?.n ?? -1;
}

async function statusCounts(f: Fixture): Promise<string> {
  const { rows } = await f.pool.query<{ status: string; n: number }>(
    'SELECT status, count(*)::int AS n FROM tasks GROUP BY status ORDER BY status');
  return rows.map(row => `${row.status}=${row.n}`).join(' ');
}

/** 把处于 review 的任务按验收回执逐单接受交付；返回本轮接受数。 */
async function acceptReviewTasks(f: Fixture): Promise<number> {
  const { rows } = await f.pool.query<{ id: string; status: string }>(
    "SELECT id, status FROM tasks WHERE status='review' ORDER BY created_at, id");
  let accepted = 0;
  for (const row of rows) {
    const detail = await f.tasks.snapshot(row.id);
    const receipt = await f.tasks.artifact(row.id, detail.task.version);
    assert.ok(receipt, `任务 ${row.id} 处于 review 但缺少交付回执`);
    await f.tasks.decide(row.id, {
      version: detail.task.version, sha256: receipt.sha256, decision: 'accept',
    });
    accepted += 1;
  }
  return accepted;
}

/**
 * 只接受「被委派子任务」的 review：父任务保持 review 供断言，
 * 跨任务依赖要求上游子任务正式交付后下游子任务才可领取。
 */
async function acceptChildReviews(f: Fixture): Promise<number> {
  const { rows } = await f.pool.query<{ id: string }>(`
    SELECT t.id FROM tasks t
    WHERE t.status='review'
      AND EXISTS (SELECT 1 FROM task_delegations d WHERE d.child_task_id = t.id)
    ORDER BY t.created_at, t.id
  `);
  let accepted = 0;
  for (const row of rows) {
    const detail = await f.tasks.snapshot(row.id);
    const receipt = await f.tasks.artifact(row.id, detail.task.version);
    assert.ok(receipt, `子任务 ${row.id} 处于 review 但缺少交付回执`);
    await f.tasks.decide(row.id, {
      version: detail.task.version, sha256: receipt.sha256, decision: 'accept',
    });
    accepted += 1;
  }
  return accepted;
}

function capabilityBackend(id: string, capabilities: ReadonlyMap<string, Capability>): ExecutionBackend {
  const inner = localBackend(capabilities);
  return { id, execute: (claim, signal) => inner.execute(claim, signal) };
}

function startWorkers(
  backends: readonly ExecutionBackend[],
  queue: PgTasks,
  signals: readonly AbortSignal[],
) {
  assert.equal(backends.length, signals.length, '每个 Worker 必须绑定一个独立的停止信号');
  return backends.map((backend, index) => work(queue, backend, signals[index]!, LEASE_MS));
}

/** 停止 Worker：先中止领取循环，再等待在途步骤自然收敛（不强行打断已领取的步骤）。 */
async function stopWorkers(controllers: readonly AbortController[], running: readonly Promise<void>[]) {
  for (const controller of controllers) controller.abort();
  for (const promise of running) await promise.catch(() => undefined);
}

async function artifactSha(f: Fixture, artifactId: string): Promise<string> {
  return fileSha256(join(f.artifactDir, artifactName(artifactId, 'json')));
}

function seededLines(seed: string, count = 2): string[] {
  return Array.from({ length: count }, (_, index) => JSON.stringify({ seed, index }));
}

function leadInputFor(projectId: string, seed: string, requireApproval = false): JsonObject {
  return {
    projectId,
    ...(requireApproval ? { requireApproval: true, approvalTitle: `压测审批 ${seed}` } : {}),
    maxDepth: 2,
    subtasks: [
      {
        key: 'ingest',
        title: `${seed} 采集`,
        workflow: 'local.jsonl-summary.v1',
        input: { lines: seededLines(`${seed}-ingest`) },
      },
      {
        key: 'merge',
        title: `${seed} 聚合`,
        workflow: 'local.jsonl-summary.v1',
        input: { lines: seededLines(`${seed}-merge`, 3) },
        needs: ['ingest'],
      },
    ],
  };
}

function leadCapabilities(f: Fixture): Map<string, Capability> {
  return new Map([
    ...jsonlCapabilities(f.artifactDir),
    ...leadOrchestrateCapabilities({
      tasks: f.tasks,
      contexts: f.contexts,
      approvals: f.approvals,
      rerun: f.rerun,
      artifactDir: f.artifactDir,
    }),
  ]);
}

// ---------------------------------------------------------------------------
// 场景 1：共享资源写序仲裁锁竞争
// ---------------------------------------------------------------------------

interface SharedWriteStats {
  claims: number;
  writes: number;
  retries: number;
  maxRetriesForOneStep: number;
}

const SHARED_DOC = 'shared-stress-doc';
const SHARED_HOLD_MS = 8;

/**
 * 把每个能力包一层「完成后在共享资源锁内做 read-modify-write」。
 * 锁内先读 `writes` 再回写 `writes + 1`，因此只要互斥被破坏就必然丢更新；
 * `stress_lock_intervals` 的 `seq` 主键也会把同一序号的并发双写变成硬失败。
 */
function contendedCapabilities(
  f: Fixture,
  base: ReadonlyMap<string, Capability>,
  stats: SharedWriteStats,
): Map<string, Capability> {
  const wrapped = new Map<string, Capability>();
  for (const [name, capability] of base) {
    wrapped.set(name, async (claim, signal) => {
      const output = await capability(claim, signal);
      signal.throwIfAborted();
      stats.claims += 1;
      const token = `${claim.taskId}:${claim.key}:${claim.attempt}`;
      const owner = { taskId: claim.taskId, version: claim.version };
      const startedAt = Date.now();
      let attempt = 0;
      for (;;) {
        attempt += 1;
        try {
          await f.rerun.withResource(SHARED_DOC, owner, LEASE_MS, async () => {
            const { rows: [{ ts: entered }] } = await f.pool.query<{ ts: Date }>(
              'SELECT clock_timestamp() AS ts');
            const { rows: [doc] } = await f.pool.query<{ writes: number; tokens: JsonValue[] }>(
              'SELECT writes, tokens FROM stress_shared_doc WHERE id=1');
            assert.ok(doc, '共享文档必须存在');
            await pause(SHARED_HOLD_MS);
            const seq = doc.writes + 1;
            const tokens = [...doc.tokens, token];
            await f.pool.query(
              'UPDATE stress_shared_doc SET writes=$1, tokens=$2::jsonb WHERE id=1',
              [seq, JSON.stringify(tokens)]);
            const { rows: [{ ts: exited }] } = await f.pool.query<{ ts: Date }>(
              'SELECT clock_timestamp() AS ts');
            await f.pool.query(`
              INSERT INTO stress_lock_intervals(seq, token, task_id, step_id, entered_at, exited_at)
              VALUES ($1,$2,$3,$4,$5,$6)
            `, [seq, token, claim.taskId, claim.stepId, entered, exited]);
            stats.writes += 1;
          });
          stats.maxRetriesForOneStep = Math.max(stats.maxRetriesForOneStep, attempt - 1);
          return output;
        } catch (error) {
          // 锁被他人持有属于预期竞争，降频重试直到拿到；其它错误一律上抛。
          if (!(error instanceof TaskConflict) || !error.message.includes('租约至')) throw error;
          stats.retries += 1;
          if (Date.now() - startedAt > 60_000) {
            throw new Error(`共享资源锁竞争超时：单步已重试 ${attempt} 次仍未获取 ${SHARED_DOC}`);
          }
          await pause(3 + (attempt % 5));
        }
      }
    });
  }
  return wrapped;
}

test('中态压测 1：多单耦合并发 + 共享资源写序锁竞争（2 Worker / 3 棵依赖树 / 12 个任务）', { skip }, async () => {
  const f = await fixture();
  const signals = [new AbortController(), new AbortController()];
  const running: Promise<void>[] = [];
  const stats: SharedWriteStats = { claims: 0, writes: 0, retries: 0, maxRetriesForOneStep: 0 };
  try {
    await f.pool.query(`
      CREATE TABLE stress_shared_doc (
        id int PRIMARY KEY,
        writes int NOT NULL,
        tokens jsonb NOT NULL
      )
    `);
    await f.pool.query("INSERT INTO stress_shared_doc(id, writes, tokens) VALUES (1, 0, '[]'::jsonb)");
    await f.pool.query(`
      CREATE TABLE stress_lock_intervals (
        seq int PRIMARY KEY,
        token text NOT NULL,
        task_id text NOT NULL,
        step_id text NOT NULL,
        entered_at timestamptz NOT NULL,
        exited_at timestamptz NOT NULL
      )
    `);

    const capabilities = contendedCapabilities(f, leadCapabilities(f), stats);

    // 并发派发 6 单：3 棵「主 Agent 编排 + 2 子任务」依赖树（每棵 3 节点）与 3 个独立本地任务。
    const leadIds: string[] = [];
    const localIds: string[] = [];
    const dispatches: Promise<unknown>[] = [];
    for (let tree = 0; tree < 3; tree += 1) {
      const id = randomUUID();
      leadIds.push(id);
      dispatches.push(f.tasks.submit(id, {
        title: `压测编排树 ${tree}`,
        input: leadInputFor(`proj-stress-${tree}`, `tree-${tree}`),
        goal: {
          objective: `压测编排树 ${tree} 在并发竞争下完成交付`,
          acceptance: ['子任务零重复委派', '交付 SHA-256 可回读校验'],
        },
      }, leadWorkflow));
    }
    for (let solo = 0; solo < 3; solo += 1) {
      const id = randomUUID();
      localIds.push(id);
      dispatches.push(f.tasks.submit(id, {
        title: `压测本地任务 ${solo}`,
        input: { lines: seededLines(`solo-${solo}`, 4) },
      }, jsonl));
    }
    const submitted = await Promise.all(dispatches);
    assert.ok(submitted.every(item => item !== undefined));
    const allTaskIds = [...leadIds, ...localIds];
    assert.equal(allTaskIds.length, 6, '并发派发 6 单');

    // 2 个并发 Worker 同时争抢任务与同一共享资源锁。
    const backends = [
      capabilityBackend('stress-worker-a', capabilities),
      capabilityBackend('stress-worker-b', capabilities),
    ];
    const startedAt = Date.now();
    running.push(...startWorkers(backends, f.tasks, signals.map(c => c.signal)));

    await until('场景1 全部任务交付', 180_000, async () => {
      await acceptReviewTasks(f);
      const { rows: [{ n: total }] } = await f.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM tasks');
      const { rows: [{ n: delivered }] } = await f.pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM tasks WHERE status='delivered'");
      const { rows: [{ n: documents }] } = await f.pool.query<{ n: number }>(
        'SELECT writes AS n FROM stress_shared_doc WHERE id=1');
      const leases = await liveLeases(f);
      return {
        done: total === 12 && delivered === 12 && leases === 0,
        progress: `tasks=${total} delivered=${delivered} sharedWrites=${documents} `
          + `claims=${stats.claims} lockRetries=${stats.retries} leases=${leases} ${await statusCounts(f)}`,
      };
    });
    const elapsedMs = Date.now() - startedAt;
    await stopWorkers(signals, running);

    // 全部 12 个任务到达终态 delivered，版本均为 1，且无活跃租约残留。
    for (const id of allTaskIds) {
      const detail = await f.tasks.snapshot(id);
      assert.equal(detail.task.status, 'delivered', `任务 ${id} 必须到达终态`);
      assert.equal(detail.task.version, 1, `任务 ${id} 不得产生额外版本`);
    }
    assert.equal(await liveLeases(f), 0, '全部步骤完成后不得残留活跃租约');

    // 3 棵依赖树共 9 个节点 + 3 个独立任务 = 12 个任务。
    const { rows: [{ n: treeNodes }] } = await f.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM task_delegations');
    assert.equal(treeNodes, 6, '3 棵树各委派 2 个子任务，共 6 次委派');

    // --- 共享资源写序锁：严格互斥、零交叉覆盖、写入序列无丢更新 ---
    const { rows: [doc] } = await f.pool.query<{ writes: number; tokens: string[] }>(
      'SELECT writes, tokens FROM stress_shared_doc WHERE id=1');
    const { rows: completed } = await f.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM task_events WHERE kind='step.completed'");
    const expectedWrites = completed[0]!.n;
    assert.equal(doc!.writes, expectedWrites, '共享文档写入次数必须等于已完成步骤数（零丢更新）');
    assert.equal(doc!.tokens.length, expectedWrites, '共享文档 token 数量必须与写入次数一致');
    assert.equal(stats.writes, expectedWrites, '进程内写入计数必须与数据库一致');
    assert.equal(new Set(doc!.tokens).size, doc!.tokens.length, '每个步骤的 token 只能写入一次');

    const { rows: intervals } = await f.pool.query<{
      seq: number; token: string; task_id: string; entered_at: Date; exited_at: Date;
    }>('SELECT seq, token, task_id, entered_at, exited_at FROM stress_lock_intervals ORDER BY seq');
    assert.equal(intervals.length, expectedWrites, '区间记录必须覆盖每一次写入');
    intervals.forEach((row, index) => {
      assert.equal(row.seq, index + 1, '写入序号必须从 1 连续递增');
      assert.equal(row.token, doc!.tokens[index], '写入序列必须与文档内容逐位一致');
      assert.ok(row.entered_at < row.exited_at, '锁内区间必须非空');
      if (index > 0) {
        assert.ok(
          row.entered_at.getTime() >= intervals[index - 1]!.exited_at.getTime(),
          `第 ${row.seq} 次写入与第 ${row.seq - 1} 次重叠：互斥被破坏`,
        );
      }
    });

    // --- 每棵依赖树的 Trace 回读：节点数、产物 SHA、路由成本完全自洽 ---
    let routingCostTotal = 0;
    for (const [index, leadId] of leadIds.entries()) {
      const input = leadInputFor(`proj-stress-${index}`, `tree-${index}`);
      const parsed = parseLeadOrchestrateInput(input);
      const delegations = await f.tasks.delegations(leadId);
      assert.equal(delegations.length, 2, '每棵树必须恰好委派 2 个子任务');
      const snapshot = await f.tree.readTraceTree(leadId);
      assert.equal(snapshot.nodes.length, 3, '每棵树回读 3 个节点（根 + 2 子任务）');
      const childIds = delegations.map(item => item.childTaskId);
      assert.deepEqual(
        new Set(snapshot.nodes.map(node => node.taskId)),
        new Set([leadId, ...childIds]),
      );
      for (const node of snapshot.nodes) {
        assert.ok(node.delivery, `节点 ${node.taskId} 必须有交付物`);
        const receipt = await f.tasks.artifact(node.taskId, node.version);
        assert.ok(receipt, `节点 ${node.taskId} 的交付回执必须可回读`);
        assert.equal(node.delivery.sha256, receipt.sha256, '节点交付 SHA 必须与任务回执一致');
        assert.equal(
          node.delivery.sha256,
          await artifactSha(f, node.delivery.artifactId),
          '节点交付 SHA 必须与磁盘产物哈希一致',
        );
        assert.equal(node.status, 'delivered');
      }
      const rootNode = snapshot.nodes.find(node => node.taskId === leadId)!;
      assert.equal(rootNode.depth, 0);
      assert.equal(rootNode.parentTaskId, null);
      assert.deepEqual(rootNode.routing, {
        profile: parsed.routing.profile,
        rule: parsed.routing.rule,
        decisionDigest: parsed.routing.decisionDigest,
        totalCostMinor: parsed.routing.totalCostMinor,
        totalSteps: parsed.routing.totalSteps,
      });
      for (const childId of childIds) {
        const child = snapshot.nodes.find(node => node.taskId === childId)!;
        assert.equal(child.depth, 1);
        assert.equal(child.parentTaskId, leadId);
        assert.equal(child.routing, null, '子任务不得透出路由摘要');
      }
      assert.equal(snapshot.costSummary.estimatedRoutingCostMinor, parsed.routing.totalCostMinor);
      assert.equal(snapshot.externalReceipts.length, 0);
      assert.equal(snapshot.costSummary.approvalCount, 0);
      routingCostTotal += parsed.routing.totalCostMinor;
    }

    for (const localId of localIds) {
      const snapshot = await f.tree.readTraceTree(localId);
      assert.equal(snapshot.nodes.length, 1);
      const node = snapshot.nodes[0]!;
      assert.equal(node.routing, null);
      const receipt = await f.tasks.artifact(localId, 1);
      assert.ok(receipt);
      assert.equal(node.delivery?.sha256, receipt.sha256);
      assert.equal(node.delivery?.sha256, await artifactSha(f, receipt.artifactId));
      assert.equal(snapshot.costSummary.estimatedRoutingCostMinor, 0);
    }

    console.log(
      `[场景1 指标] 任务=12 步骤完成=${expectedWrites} 共享写入=${doc!.writes} `
      + `锁竞争重试=${stats.retries} 单步最大重试=${stats.maxRetriesForOneStep} `
      + `路由成本合计=${routingCostTotal} 耗时=${elapsedMs}ms`,
    );
  } finally {
    await stopWorkers(signals, running);
    await teardown(f);
  }
});

// ---------------------------------------------------------------------------
// 场景 2：审批休眠释放租约 → 停机重启 → 批量恢复续跑
// ---------------------------------------------------------------------------

async function pendingDirectionApprovals(f: Fixture, taskIds: readonly string[]) {
  const pending = await f.approvals.listPending();
  return pending.filter(item => item.kind === 'direction' && taskIds.includes(item.taskId));
}

test('中态压测 2：审批休眠释放租约 → 停机重启 → 批量恢复续跑（4 单 / 批准 3 / 驳回 1）', { skip }, async () => {
  const f = await fixture();
  const workerOneSignals = [new AbortController()];
  const workerOne: Promise<void>[] = [];
  const workerTwoSignals = [new AbortController()];
  const workerTwo: Promise<void>[] = [];
  const stats = { approvedResumed: 0, rejectedFrozen: 0 };
  try {
    const capabilities = leadCapabilities(f);
    const leadIds: string[] = [];
    const dispatches: Promise<unknown>[] = [];
    for (let index = 0; index < 4; index += 1) {
      const id = randomUUID();
      leadIds.push(id);
      dispatches.push(f.tasks.submit(id, {
        title: `审批休眠压测 ${index}`,
        input: leadInputFor(`proj-approval-${index}`, `approval-${index}`, true),
        goal: {
          objective: `审批休眠压测 ${index} 在批准后准确续跑`,
          acceptance: ['未批准前零委派', '批准后续跑至 review 且子任务不重复'],
        },
      }, leadWorkflow));
    }
    await Promise.all(dispatches);
    assert.equal(leadIds.length, 4);

    // Worker 1：跑到 4 单全部挂起在 pending 审批并释放租约。
    workerOne.push(...startWorkers(
      [capabilityBackend('approval-worker-1', capabilities)], f.tasks,
      workerOneSignals.map(c => c.signal)));
    await until('场景2 Worker1 全部挂起', 90_000, async () => {
      const gates = await pendingDirectionApprovals(f, leadIds);
      const { rows } = await f.pool.query<{ id: string; status: string }>(
        'SELECT id, status FROM tasks WHERE id = ANY($1::uuid[])', [leadIds]);
      const statuses = rows.map(row => row.status).sort();
      const leases = await liveLeases(f);
      return {
        done: gates.length === 4 && statuses.every(status => status === 'failed') && leases === 0,
        progress: `pendingApprovals=${gates.length} statuses=${statuses.join(',')} liveLeases=${leases}`,
      };
    });

    // 模拟停机：Worker 1 中止，租约必须已全部释放。
    await stopWorkers(workerOneSignals, workerOne);
    assert.equal(await liveLeases(f), 0, '审批休眠后不得残留活跃租约');
    for (const id of leadIds) {
      const detail = await f.tasks.snapshot(id);
      assert.equal(detail.task.version, 1, '未批准前不得推进版本');
      assert.equal(detail.task.status, 'failed', '审批挂起时任务应停在失败态等待人工');
      assert.deepEqual(await f.tasks.delegations(id), [], '未批准前不得产生任何委派子任务');
    }

    // 批量决定：批准 3 单，驳回 1 单。
    const gates = await pendingDirectionApprovals(f, leadIds);
    assert.equal(gates.length, 4);
    const rejectedLeadId = leadIds[3]!;
    const rejectedGate = gates.find(item => item.taskId === rejectedLeadId)!;
    assert.ok(rejectedGate, '驳回单必须有对应的审批请求');
    const approvedGates = gates.filter(item => item.taskId !== rejectedLeadId);

    await f.approvals.decideApproval(rejectedGate.id, {
      status: 'rejected', decisionBy: 'stress-operator', decisionNote: '压测：驳回该单',
    });
    // 驳回单：即使强行调用续跑推进也必须被拒绝，任务保持终态且零委派。
    await assert.rejects(
      advanceLeadApprovalStep(f.tasks, f.approvals, rejectedLeadId),
      (error: unknown) => error instanceof ApprovalConflict,
    );
    const rejectedDetail = await f.tasks.snapshot(rejectedLeadId);
    assert.equal(rejectedDetail.task.status, 'failed', '驳回任务必须稳定停在终态');
    assert.equal(rejectedDetail.task.version, 1);
    assert.deepEqual(await f.tasks.delegations(rejectedLeadId), []);
    assert.equal(
      rejectedDetail.events.filter(event => event.kind === 'task.delegated').length, 0,
      '驳回任务不得留下任何委派事件');
    assert.equal(
      rejectedDetail.steps.find(step => step.key === 'verify')?.status, 'queued',
      '驳回任务的验收步骤不得被执行');
    stats.rejectedFrozen += 1;

    for (const gate of approvedGates) {
      await f.approvals.decideApproval(gate.id, {
        status: 'approved', decisionBy: 'stress-operator', decisionNote: '压测：批量批准',
      });
      const advanced = await advanceLeadApprovalStep(f.tasks, f.approvals, gate.taskId);
      assert.equal(advanced.version, 2, '批准后续跑必须推进到新计划版本 v2');
      assert.equal(advanced.approvalId, gate.id);
      const detail = await f.tasks.snapshot(gate.taskId);
      assert.equal(detail.task.version, 2);
      assert.ok(
        detail.task.status === 'queued' || detail.task.status === 'running',
        `批准后应恢复排队/执行，实际 ${detail.task.status}`,
      );
      assert.ok(detail.events.some(event => event.kind === 'task.replanned' && event.version === 2));
      stats.approvedResumed += 1;
    }

    // 全新 Worker 2（全新能力实例 + 全新领取循环）负责恢复续跑。
    const restarted = leadCapabilities(f);
    workerTwo.push(...startWorkers(
      [capabilityBackend('approval-worker-2', restarted)], f.tasks,
      workerTwoSignals.map(c => c.signal)));
    const approvedIds = approvedGates.map(gate => gate.taskId);
    const childIdsByLead = new Map<string, string[]>();
    await until('场景2 批准单续跑至 review', 120_000, async () => {
      // 跨任务依赖要求上游子任务正式交付后下游子任务才可领取，因此持续验收子任务。
      await acceptChildReviews(f);
      for (const approvedId of approvedIds) {
        if (childIdsByLead.has(approvedId)) continue;
        const delegations = await f.tasks.delegations(approvedId);
        if (delegations.length === 2) {
          childIdsByLead.set(approvedId, delegations.map(item => item.childTaskId));
        }
      }
      const { rows } = await f.pool.query<{ id: string; status: string; version: number }>(
        'SELECT id, status, version FROM tasks WHERE id = ANY($1::uuid[])', [approvedIds]);
      const allChildren = [...childIdsByLead.values()].flat();
      let childrenReady = 0;
      if (allChildren.length > 0) {
        const { rows: [{ n }] } = await f.pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM tasks WHERE id = ANY($1::uuid[]) AND status='delivered'",
          [allChildren]);
        childrenReady = n;
      }
      const leases = await liveLeases(f);
      return {
        done: rows.length === 3
          && rows.every(row => row.status === 'review' && row.version === 2)
          && childIdsByLead.size === 3 && allChildren.length === 6
          && childrenReady === 6 && leases === 0,
        progress: `leads=${rows.map(row => `${row.status}/v${row.version}`).sort().join(',')} `
          + `children=${childrenReady}/${allChildren.length} liveLeases=${leases}`,
      };
    });
    await stopWorkers(workerTwoSignals, workerTwo);

    // 批准单：准确续跑至 review，子任务零重复创建。
    for (const approvedId of approvedIds) {
      const detail = await f.tasks.snapshot(approvedId);
      assert.equal(detail.task.status, 'review');
      assert.equal(detail.task.version, 2);
      const delegations = await f.tasks.delegations(approvedId);
      assert.equal(delegations.length, 2, '每个批准单必须恰好委派 2 个子任务');
      assert.deepEqual(
        delegations.map(item => item.parentVersion), [2, 2],
        '只允许在续跑后的 v2 上委派一次',
      );
      assert.equal(new Set(delegations.map(item => item.childTaskId)).size, 2, '子任务不得重复创建');
      assert.deepEqual(
        delegations.map(item => item.key).sort(),
        [`lead:${approvedId}:v2:ingest`, `lead:${approvedId}:v2:merge`],
      );
      for (const delegation of delegations) {
        const child = await f.tasks.snapshot(delegation.childTaskId);
        assert.equal(child.task.workflow, jsonl.key);
        assert.ok(
          child.task.status === 'review' || child.task.status === 'delivered',
          `子任务 ${delegation.childTaskId} 应已跑完，实际 ${child.task.status}`,
        );
      }
      const snapshot = await f.tree.readTraceTree(approvedId);
      assert.equal(snapshot.nodes.length, 3);
      assert.equal(snapshot.costSummary.approvalCount, 1);
      assert.equal(snapshot.costSummary.pendingApprovalCount, 0);
      assert.equal(snapshot.nodes[0]!.approvals[0]?.status, 'approved');
    }

    // 驳回单：终态稳定、零委派、零子任务。
    const finalRejected = await f.tasks.snapshot(rejectedLeadId);
    assert.equal(finalRejected.task.status, 'failed');
    assert.equal(finalRejected.task.version, 1);
    assert.deepEqual(await f.tasks.delegations(rejectedLeadId), []);
    const rejectedSnapshot = await f.tree.readTraceTree(rejectedLeadId);
    assert.equal(rejectedSnapshot.nodes.length, 1, '驳回单不得产生任何子节点');
    assert.equal(rejectedSnapshot.costSummary.approvalCount, 1);
    assert.equal(rejectedSnapshot.nodes[0]!.approvals[0]?.status, 'rejected');
    // 其它任务不得因此被污染：批准单总委派数仍为 6。
    const { rows: [{ n: totalDelegations }] } = await f.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM task_delegations');
    assert.equal(totalDelegations, 6);
    assert.equal(await liveLeases(f), 0);

    console.log(
      `[场景2 指标] 批准续跑=${stats.approvedResumed} 驳回冻结=${stats.rejectedFrozen} `
      + `委派总数=${totalDelegations} 零重复子任务=是`,
    );
  } finally {
    await stopWorkers(workerOneSignals, workerOne);
    await stopWorkers(workerTwoSignals, workerTwo);
    await teardown(f);
  }
});

// ---------------------------------------------------------------------------
// 场景 3：上游重交精准级联重跑 + 在途步骤保护
// ---------------------------------------------------------------------------

async function runToReview(f: Fixture, taskId: string) {
  const backend = localBackend(jsonlCapabilities(f.artifactDir));
  for (let index = 0; index < jsonl.steps.length; index += 1) {
    const claim = await f.tasks.claim(4000, 'test-driver');
    assert.ok(claim, '应当有可领取的步骤');
    assert.equal(claim.taskId, taskId);
    assert.equal(claim.key, jsonl.steps[index]!.key);
    const output = await backend.execute(claim, AbortSignal.timeout(5000));
    assert.equal(await f.tasks.finish(claim, { output }), true);
  }
}

async function deliverTask(f: Fixture, taskId: string) {
  const detail = await f.tasks.snapshot(taskId);
  assert.equal(detail.task.status, 'review');
  const receipt = await f.tasks.artifact(taskId, detail.task.version);
  assert.ok(receipt);
  assert.equal(await f.tasks.decide(taskId, {
    version: detail.task.version, sha256: receipt.sha256, decision: 'accept',
  }), 'delivered');
}

async function submitLocal(f: Fixture, title: string): Promise<string> {
  const id = randomUUID();
  await f.tasks.submit(id, { title, input: { lines: seededLines(title) } }, jsonl);
  return id;
}

test('中态压测 3：上游重交精准级联重跑 + 在途步骤保护（共享上游的两棵树）', { skip }, async () => {
  const f = await fixture();
  try {
    // --- 在途步骤保护：上游未前进时拒绝，且不破坏在途步骤 ---
    const upstreamDelivered = await submitLocal(f, 'in-flight 上游');
    await runToReview(f, upstreamDelivered);
    await deliverTask(f, upstreamDelivered);

    const inFlight = await submitLocal(f, 'in-flight 下游');
    await f.tasks.bind(inFlight, 1, [{ taskId: upstreamDelivered, version: 1 }]);
    const claimed = await f.tasks.claim(4000, 'test-driver');
    assert.ok(claimed, '下游首步应可领取');
    assert.equal(claimed.taskId, inFlight);
    await assert.rejects(
      f.rerun.recomputeDownstream(upstreamDelivered, 1),
      (error: unknown) => {
        assert.ok(error instanceof TaskConflict);
        assert.match((error as Error).message, /版本尚未前进/);
        return true;
      },
    );
    const midFlight = await f.tasks.snapshot(inFlight);
    assert.equal(midFlight.task.version, 1, '在途下游版本不得被推进');
    assert.equal(
      midFlight.steps.find(step => step.id === claimed.stepId)?.status, 'running',
      '在途步骤必须仍然是 running，不能被静默改派',
    );
    assert.equal(await f.tasks.finish(claimed, {
      output: { artifactId: claimed.stepId, sha256: 'a'.repeat(64) },
    }), true, '原有回执仍可采纳');
    // 幂等拒绝：再次调用仍然拒绝且不累积副作用。
    await assert.rejects(f.rerun.recomputeDownstream(upstreamDelivered, 1), TaskConflict);

    // --- 两棵共享同一上游 A、分别绑定 v1 与 v2 的下游树 ---
    const a = await submitLocal(f, '共享上游 A');
    const b1 = await submitLocal(f, 'v1 树 B1');
    const c1 = await submitLocal(f, 'v1 树 C1');
    await f.tasks.bind(b1, 1, [{ taskId: a, version: 1 }]);
    await f.tasks.bind(c1, 1, [{ taskId: b1, version: 1 }]);

    // A 重交为 v2 后，v2 树才绑定到新版本。
    const versionA = await f.tasks.replan(a, 1, jsonl, previous => previous);
    assert.equal(versionA, 2);
    const b2 = await submitLocal(f, 'v2 树 B2');
    const c2 = await submitLocal(f, 'v2 树 C2');
    await f.tasks.bind(b2, 1, [{ taskId: a, version: 2 }]);
    await f.tasks.bind(c2, 1, [{ taskId: b2, version: 1 }]);
    const unaffected = await submitLocal(f, '无关独立任务 E');

    // 两棵树被版本绑定清晰区分。
    const planV1 = await f.rerun.planDownstream(a, 1);
    assert.deepEqual(
      planV1.items.map(item => [item.taskId, item.depth]),
      [[b1, 1], [c1, 2]],
      '只有真正绑定 A v1 的下游进入重跑计划',
    );
    const planV2 = await f.rerun.planDownstream(a, 2);
    assert.deepEqual(planV2.items.map(item => [item.taskId, item.depth]), [[b2, 1], [c2, 2]]);

    // 对已前进到的 A v2 再重跑：上游未越过 v2，仍然 fail-closed。
    await assert.rejects(f.rerun.recomputeDownstream(a, 2), TaskConflict);
    for (const taskId of [b2, c2, unaffected]) {
      assert.equal((await f.tasks.snapshot(taskId)).task.version, 1, `${taskId} 版本不得被推进`);
    }

    // 精准重建：v1 树级联重跑到 v2，v2 树与无关任务版本严格不变。
    const outcome = await f.rerun.recomputeDownstream(a, 1);
    assert.deepEqual(outcome.rerun.map(item => item.taskId).sort(), [b1, c1].sort());
    assert.ok(outcome.rerun.every(item => item.toVersion === 2));
    assert.deepEqual(await f.tasks.dependencies(b1, 2), [{ taskId: a, version: 2 }]);
    assert.deepEqual(await f.tasks.dependencies(c1, 2), [{ taskId: b1, version: 2 }]);
    for (const taskId of [b2, c2, unaffected]) {
      assert.equal((await f.tasks.snapshot(taskId)).task.version, 1, '未受影响下游版本号必须严格不变');
    }
    assert.deepEqual(await f.tasks.dependencies(b2, 1), [{ taskId: a, version: 2 }]);
    assert.deepEqual(await f.tasks.dependencies(unaffected, 1), []);

    // 幂等：同一 (A, v1) 再触发不得产生额外版本。
    const again = await f.rerun.recomputeDownstream(a, 1);
    assert.deepEqual(again.rerun, []);
    assert.equal((await f.tasks.snapshot(b1)).task.version, 2);
    assert.equal((await f.tasks.snapshot(c1)).task.version, 2);
    assert.equal((await f.tasks.snapshot(a)).task.version, 2, '上游自身版本保持不变');

    console.log(
      `[场景3 指标] 级联重跑=${outcome.rerun.length} 跳过=${outcome.skipped.length} `
      + `未受影响版本不变=3 在途步骤保护=1`,
    );
  } finally {
    await teardown(f);
  }
});

// ---------------------------------------------------------------------------
// 场景 4：停机在途收敛 + 外部副作用零重发 + 自动放行原子熔断
//
// 本场景**不**执行发布回滚：回滚属于 `aap-release` 的权威入口，平台测试只跑
// 受控的临时仓库与回环权威 stub，不去动真实发行指针。这里验证的是「停机在途
// 收敛」与「熔断提交后绝无放行越界」，不要读成回滚覆盖。
// ---------------------------------------------------------------------------

interface LoopbackAuthority {
  readonly server: Server;
  readonly endpoint: string;
  readonly postCount: () => number;
  readonly getCount: () => number;
  readonly received: Promise<void>;
  close(): Promise<void>;
}

/**
 * 回环权威 stub：POST 到达后挂起不回（模拟外部系统在途），GET 返回权威终态。
 * 只监听 127.0.0.1，端口由系统分配，避免与其它用例冲突。
 */
async function loopbackAuthority(settledMinor: number): Promise<LoopbackAuthority> {
  let posts = 0;
  let gets = 0;
  let releaseReceived: () => void = () => undefined;
  const received = new Promise<void>(resolve => {
    releaseReceived = resolve;
  });
  const server = createServer((request, response) => {
    request.resume();
    if (request.method === 'POST') {
      posts += 1;
      releaseReceived();
      // 故意不响应：外部系统“在途未决”，由 Worker 侧超时/中止收敛。
      return;
    }
    gets += 1;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      status: 'succeeded', receiptId: 'rcpt-loopback-1', settledMinor,
    }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('回环服务未获得端口');
  return {
    server,
    endpoint: `http://127.0.0.1:${address.port}`,
    postCount: () => posts,
    getCount: () => gets,
    received,
    async close() {
      await new Promise<void>(resolve => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}

function liveAdapter(endpoint: string, stop: AbortSignal): ExternalActionAdapter {
  const request = (action: string) => `${endpoint}/actions/${encodeURIComponent(action)}`;
  return {
    id: 'acp-loopback-live',
    domain: 'acp',
    mode: 'live',
    validate(): void {
      // 参数契约由 guarded executor 的前置校验覆盖；此处不再重复。
    },
    async dispatch(payload: ExternalActionRequest): Promise<ExternalDispatchResult> {
      try {
        const response = await fetch(request(payload.action), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'Idempotency-Key': payload.externalRequestId,
            'X-Operation-Key': payload.key,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.any([stop, AbortSignal.timeout(10_000)]),
        });
        return { status: 'unknown', reason: `意外响应 ${response.status}，按 unknown 处理。` };
      } catch (error) {
        const reason = error instanceof Error ? error.message : '外部派发异常';
        return { status: 'unknown', reason: `在途中止/超时：${reason}` };
      }
    },
    async inspect(externalRequestId: string): Promise<ExternalInspectResult> {
      const response = await fetch(`${endpoint}/requests/${encodeURIComponent(externalRequestId)}`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      const parsed = await response.json() as {
        status?: string; receiptId?: string; settledMinor?: number;
      };
      return {
        status: parsed.status === 'succeeded' ? 'succeeded' : 'unknown',
        ...(parsed.receiptId ? { receiptId: parsed.receiptId } : {}),
        ...(parsed.settledMinor === undefined ? {} : { settledMinor: parsed.settledMinor }),
      };
    },
  };
}

async function seedDelivered(pool: pg.Pool, workflow: string, updatedAt: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`
    INSERT INTO tasks(id, title, workflow, status, updated_at)
    VALUES ($1, $2, $3, 'delivered', $4::timestamptz)
  `, [id, `task-${workflow}`, workflow, updatedAt]);
  return id;
}

/**
 * 造一行「待验收 + 完整交付回执」的真实任务，供 `autoReleaseAtomically` 走真正的
 * `tasks.decide(accept)`：计划、交付步骤都必须存在，否则 `decide` 会以
 * 「决定必须绑定当前待验收产物」拒绝，测不到放行本身。
 */
async function seedReviewWithDelivery(
  pool: pg.Pool,
  workflow: string,
): Promise<{ taskId: string; sha256: string }> {
  const id = randomUUID();
  await pool.query(`
    INSERT INTO tasks(id, title, workflow, status)
    VALUES ($1, $2, $3, 'review')
  `, [id, `review-${workflow}`, workflow]);
  await pool.query(
    "INSERT INTO plans(task_id, version, input, delivery_step) VALUES ($1, 1, '{}'::jsonb, 'work')",
    [id]);
  await pool.query(
    "INSERT INTO steps(id, task_id, version, key, capability, position) VALUES ($1, $2, 1, 'work', 'test.work', 0)",
    [randomUUID(), id]);
  const sha256 = randomUUID().replaceAll('-', '').padEnd(64, '0');
  await pool.query(
    "UPDATE steps SET status='done', output=$2::jsonb WHERE task_id=$1 AND key='work'",
    [id, JSON.stringify({ artifactId: randomUUID(), sha256 })],
  );
  return { taskId: id, sha256 };
}

test('中态压测 4：停机在途收敛零重发 + 自动放行原子熔断（真实账本 / 回环权威 stub / 真实 accept）', { skip }, async () => {
  const f = await fixture();
  const authority = await loopbackAuthority(150);
  try {
    // ---- A. 外部副作用：在途中止 → unknown → 恢复后只读对账，dispatch 严格 1 次 ----
    const account = 'acct-midstate';
    const authorizationId = 'auth-midstate';
    const operation = {
      key: 'midstate-op-1',
      externalRequestId: 'midstate-ext-1',
      authorizationId,
      subject: 'agent-stress',
      taskId: randomUUID(),
      domain: 'acp' as const,
      action: 'acp.publish-release',
      scope: 'asset:midstate',
      budgetAccount: account,
      amountMinor: 200,
      approvalId: 'appr-midstate-1',
      payload: { assetId: 'asset-midstate', artifactSha256: 'b'.repeat(64) },
    };
    await f.ledger.openBudget(account, 1000);
    await f.ledger.grant({
      authorizationId,
      subject: operation.subject,
      action: operation.action,
      scope: operation.scope,
      budgetAccount: account,
    });
    const gate: ApprovalGate = { async assertApproved() { /* 已批准 */ } };

    // Worker 1：外部派发在途时收到中止信号，收敛为 unknown 并保留占用。
    const stopping = new AbortController();
    const firstExecutor = createGuardedExternalExecutor({
      ledger: f.ledger, adapter: liveAdapter(authority.endpoint, stopping.signal), approvalGate: gate,
    });
    const pending = firstExecutor.execute(operation);
    await authority.received;
    stopping.abort();
    const firstOutcome = await pending;
    assert.equal(firstOutcome.status, 'unknown', '在途中止必须收敛为 unknown 而非成功/失败');
    assert.equal(firstOutcome.reused, false);
    assert.equal(authority.postCount(), 1, '外部派发只能发出一次');
    const afterAbort = await f.ledger.operation(operation.key);
    assert.equal(afterAbort?.status, 'unknown');
    assert.deepEqual(await f.ledger.budget(account), {
      account, capMinor: 1000, reservedMinor: 200, spentMinor: 0,
    });

    // Worker 2（停机重启）：同一请求重放，走只读 reconcile，绝不重发。
    const restarted = createGuardedExternalExecutor({
      ledger: f.ledger,
      adapter: liveAdapter(authority.endpoint, new AbortController().signal),
      approvalGate: gate,
    });
    const replay = await restarted.execute(operation);
    assert.equal(replay.status, 'succeeded');
    assert.equal(replay.reused, true, '重放必须复用已派发记录，不得重新派发');
    assert.equal(replay.receiptId, 'rcpt-loopback-1');
    assert.equal(authority.postCount(), 1, '恢复重放后 dispatchCalls 必须仍为 1');
    assert.equal(authority.getCount(), 1, '恢复重放必须走一次只读对账');
    assert.deepEqual(await f.ledger.budget(account), {
      account, capMinor: 1000, reservedMinor: 0, spentMinor: 150,
    }, '账本余额必须零差错');
    assert.deepEqual(
      (await f.ledger.events(operation.key)).map(event => event.kind),
      ['operation.reserved', 'operation.dispatched', 'operation.unknown', 'operation.settled'],
    );
    // 再次 reconcile 也必须只读复用，不产生新的外部调用。
    const settledAgain = await restarted.reconcile(operation);
    assert.equal(settledAgain.status, 'succeeded');
    assert.equal(authority.postCount(), 1);
    assert.equal(authority.getCount(), 1, '已结算操作的只读对账不得再次访问外部系统');

    // ---- B. 自动放行：并发「真放行」中途 freezeAll → 熔断提交后既不再放行，也不再执行 accept ----
    //
    // 这里刻意不用只读的 `evaluateAutoRelease`：只读判定即使出现「判定放行 → 熔断提交
    // → accept 落地」的窗口也看不出来。升级后用 `autoReleaseAtomically` 在**同一连接、
    // 同一事务**里直接跑真实 `tasks.decide(..., 'accept')`，断言最强的性质：
    //   （1）每个并发调用的 decision 只能落在 auto_approved / blocked_frozen 两者之一；
    //   （2）auto_approved ⟺ 真的接受了交付（value 非空且任务变成 delivered）；
    //   （3）blocked_frozen ⟹ 绝不执行 accept：任务必须仍是 review，版本未变；
    //   （4）freezeAll 返回之后发起的调用一律 blocked_frozen，且 accept 调用计数不增。
    // 任何「熔断后仍被放行 accept」的竞态都会让 (2)(3)(4) 之一失败。
    const autoWorkflow = 'local.jsonl-summary.v1';
    const irreversibleWorkflow = 'acp.publish-release.v1';
    await f.policy.upsertPolicy({
      workflow: autoWorkflow, enabled: true, minConsecutivePasses: 1, maxCostMinor: 500,
      updatedBy: 'stress-operator',
    });
    await seedDelivered(f.pool, autoWorkflow, '2026-01-01T00:00:00Z');

    const irreversibleInput = {
      taskId: randomUUID(),
      taskVersion: 1,
      workflow: irreversibleWorkflow,
      verificationPassed: true,
      actions: ['git.push', 'acp.publish-release'],
    };
    assert.equal((await f.policy.evaluateAutoRelease(irreversibleInput)).decision, 'blocked_irreversible');

    // 每个并发放行针对一行真实的「待验收 + 已交付」任务，走真正的 decide(accept)。
    const concurrency = 10;
    const concurrentSeeds = [];
    for (let index = 0; index < concurrency; index += 1) {
      concurrentSeeds.push(await seedReviewWithDelivery(f.pool, autoWorkflow));
    }
    // accept 只在放行的分支里被调用；计数用来证明熔断后没有任何 accept 落地。
    let acceptCalls = 0;
    const releaseOnce = (seed: { taskId: string; sha256: string }) => f.policy.autoReleaseAtomically({
      taskId: seed.taskId,
      taskVersion: 1,
      workflow: autoWorkflow,
      verificationPassed: true,
      estimatedCostMinor: 100,
    }, db => {
      acceptCalls += 1;
      return f.tasks.decide(seed.taskId, { version: 1, sha256: seed.sha256, decision: 'accept' }, db);
    });

    const releasing = concurrentSeeds.map(seed => releaseOnce(seed));
    const freezing = f.policy.freezeAll('stress-operator', '压测一键熔断');
    const [concurrentResults, frozen] = await Promise.all([Promise.all(releasing), freezing]);
    assert.equal(frozen.control.globalFreeze, true);
    assert.equal(frozen.control.freezeReason, '压测一键熔断');
    assert.equal(frozen.affectedPolicies, 1);

    // 并发落点逐单核对：决策合法、放行与 accept 严格同真同假、熔断后任务留在 review。
    const statuses = new Map<string, { status: string }>();
    for (const [index, outcome] of concurrentResults.entries()) {
      const seed = concurrentSeeds[index]!;
      const { verdict, value } = outcome;
      assert.ok(
        verdict.decision === 'auto_approved' || verdict.decision === 'blocked_frozen',
        `并发放行只允许 auto_approved/blocked_frozen，实际 ${verdict.decision}`,
      );
      assert.equal(verdict.allowed, verdict.decision === 'auto_approved');
      if (verdict.decision === 'auto_approved') {
        assert.equal(value, 'delivered', '放行的判定必须真正把任务接受为 delivered');
      } else {
        assert.equal(value, null, '熔断后绝不允许执行 accept');
      }
      const { rows: [row] } = await f.pool.query<{ status: string }>(
        'SELECT status FROM tasks WHERE id=$1', [seed.taskId]);
      statuses.set(seed.taskId, { status: row!.status });
    }
    const approvedSeeds = concurrentSeeds.filter((_, index) =>
      concurrentResults[index]!.verdict.decision === 'auto_approved');
    const frozenSeeds = concurrentSeeds.filter((_, index) =>
      concurrentResults[index]!.verdict.decision === 'blocked_frozen');
    assert.equal(approvedSeeds.length + frozenSeeds.length, concurrency);
    assert.equal(acceptCalls, approvedSeeds.length, 'accept 调用次数必须恰好等于放行次数');
    for (const seed of approvedSeeds) {
      assert.equal(statuses.get(seed.taskId)!.status, 'delivered', '放行后任务必须是 delivered');
    }
    for (const seed of frozenSeeds) {
      assert.equal(
        statuses.get(seed.taskId)!.status, 'review',
        '熔断窗口内的判定不得让 accept 越过熔断落地（任务必须仍在 review）',
      );
    }

    // freezeAll 已提交之后发起的放行：一律 blocked_frozen，accept 计数不再增长。
    const acceptCallsAfterFreeze = acceptCalls;
    const postFreezeSeeds = [];
    for (let index = 0; index < 6; index += 1) {
      postFreezeSeeds.push(await seedReviewWithDelivery(f.pool, autoWorkflow));
    }
    const postFreezeVerdicts = [];
    for (const seed of postFreezeSeeds) {
      const { verdict, value } = await releaseOnce(seed);
      postFreezeVerdicts.push(verdict);
      assert.equal(verdict.decision, 'blocked_frozen');
      assert.equal(value, null, '熔断提交后的放行不得执行 accept');
    }
    assert.equal(acceptCalls, acceptCallsAfterFreeze, '熔断提交后不得再执行任何 accept');
    assert.match(postFreezeVerdicts[0]!.reason, /熔断/);
    const postFreezeTasks = await f.pool.query<{ status: string }>(
      'SELECT status FROM tasks WHERE id = ANY($1::uuid[]) ORDER BY id',
      [postFreezeSeeds.map(seed => seed.taskId)]);
    assert.equal(postFreezeTasks.rows.length, postFreezeSeeds.length);
    assert.ok(
      postFreezeTasks.rows.every(row => row.status === 'review'),
      '熔断期间的放行必须让任务留在 review',
    );
    // 熔断期间也不得逐行解除熔断绕过全局开关。
    await assert.rejects(f.policy.upsertPolicy({
      workflow: autoWorkflow, enabled: true, minConsecutivePasses: 1, maxCostMinor: 500,
      emergencyFreeze: false, updatedBy: 'stress-operator',
    }), AutoPolicyError);
    assert.equal((await f.policy.evaluateAutoRelease(irreversibleInput)).decision, 'blocked_irreversible');

    // unfreezeAll 之后自动放行恢复（仍然真放行一次），但不可逆红线永久保留。
    const thawed = await f.policy.unfreezeAll('stress-operator');
    assert.equal(thawed.control.globalFreeze, false);
    assert.equal((await f.policy.getPolicy(autoWorkflow))?.emergencyFreeze, false);
    const resumedSeed = await seedReviewWithDelivery(f.pool, autoWorkflow);
    const resumed = await releaseOnce(resumedSeed);
    assert.equal(resumed.verdict.decision, 'auto_approved', '撤销熔断后应恢复自动放行');
    assert.equal(resumed.value, 'delivered');
    const { rows: [resumedRow] } = await f.pool.query<{ status: string }>(
      'SELECT status FROM tasks WHERE id=$1', [resumedSeed.taskId]);
    assert.equal(resumedRow?.status, 'delivered');
    const stillIrreversible = await f.policy.evaluateAutoRelease(irreversibleInput);
    assert.equal(
      stillIrreversible.decision, 'blocked_irreversible',
      '撤销熔断后外部副作用仍必须永久豁免自动放行',
    );

    // 审计完整留痕：每次判定（含拒绝）一条，决策分布与并发竞争的落点严格对应。
    const concurrentFrozen = frozenSeeds.length;
    const audit = await f.policy.listAudit(undefined, 1000);
    const expectedAudits =
      concurrentResults.length // 并发原子放行（含判定）
      + postFreezeSeeds.length // 熔断后的 6 次原子放行
      + 1 // 撤销熔断后的恢复放行
      + 3; // 不可逆红线 3 次判定
    assert.equal(audit.length, expectedAudits, '审计条数必须与判定次数一致');
    const counts = new Map<string, number>();
    for (const record of audit) counts.set(record.decision, (counts.get(record.decision) ?? 0) + 1);
    assert.equal(
      counts.get('blocked_frozen'), concurrentFrozen + postFreezeSeeds.length,
      '每一次落在熔断窗口内的判定都必须留痕为 blocked_frozen',
    );
    assert.equal(
      counts.get('auto_approved'), approvedSeeds.length + 1,
      '并发判定与撤销熔断后的恢复判定留痕为 auto_approved',
    );
    assert.equal(counts.get('blocked_irreversible'), 3, '不可逆红线三次判定都必须留痕');
    assert.ok(
      audit.every(record => record.reason.trim().length > 0 && /^[a-f0-9-]{36}$/.test(record.id)),
    );
    for (const result of concurrentResults) {
      assert.ok(
        audit.some(record => record.id === result.verdict.auditId),
        '每次判定都必须有对应审计行',
      );
    }
    assert.equal(audit.length, [...counts.values()].reduce((sum, value) => sum + value, 0));

    const finalBudget = await f.ledger.budget(account);
    console.log(
      `[场景4 指标] dispatchCalls=${authority.postCount()} 外部对账=${authority.getCount()} `
      + `结算=${finalBudget.spentMinor} 并发真放行=${concurrentResults.length} `
      + `放行落地=${approvedSeeds.length} 熔断拦截=${concurrentFrozen} `
      + `acceptCalls=${acceptCalls} 不可逆红线=${counts.get('blocked_irreversible')} `
      + `审计=${audit.length}`,
    );
  } finally {
    await authority.close();
    await teardown(f);
  }
});
