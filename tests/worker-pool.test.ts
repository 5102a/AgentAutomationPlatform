import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks, type Workflow } from '../src/postgres/tasks.ts';
import {
  DEFAULT_STALE_AFTER_MS, PgWorkerRegistry, WORKER_POOL_LOCK, WORKER_POOL_LOCK_KEY,
  WorkerRegistryError,
} from '../src/postgres/workers.ts';
import { startWorkerPool } from '../src/server/main.ts';
import { expectedMigrationVersions } from './support/migrations.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

/** 每个用例独立 schema，绝不落到 public；结束时整库删除。 */
async function isolated() {
  const schema = `aap_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pools = new Map<string, pg.Pool>();
  const open = (name: string) => {
    const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    pools.set(name, pool);
    return { pool, tasks: new PgTasks(pool), registry: new PgWorkerRegistry(pool) };
  };
  const dispose = async () => {
    await Promise.all([...pools.values()].map(pool => pool.end()));
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  };
  return { schema, admin, open, dispose };
}

const workVertex = (n: number) => `w${n}`;

test('a managed stop during Worker registration prevents the first claim', { skip }, async t => {
  const db = await isolated();
  const worker = db.open('early-stop');
  const stop = new AbortController();
  try {
    await migrate(worker.pool);
    const register = worker.registry.registerOrHeartbeat.bind(worker.registry);
    t.mock.method(worker.registry, 'registerOrHeartbeat', async (input: Parameters<typeof register>[0]) => {
      const record = await register(input);
      stop.abort();
      return record;
    });
    const claim = t.mock.method(worker.registry, 'claimFairStep');
    const runtime = await startWorkerPool({
      ...worker,
      workerId: 'early-stop',
      capabilities: ['cap.work'],
      backend: { id: 'test', async execute() { throw new Error('Worker must not execute after stop'); } },
      drainSignal: stop.signal,
    });
    try {
      assert.equal(claim.mock.callCount(), 0);
      const outcome = await runtime.done;
      assert.equal(outcome.status, 'stopped');
      assert.equal(outcome.abandoned, 0);
      assert.equal((await worker.registry.listWorkers())[0]?.status, 'stopped');
    } finally {
      runtime.forceStop();
      await runtime.done;
    }
  } finally {
    await db.dispose();
  }
});

test('migration 014 is additive: registry tables, sticky drain and honest liveness', { skip }, async () => {
  const db = await isolated();
  const primary = db.open('primary');
  try {
    await migrate(primary.pool);
    // 迁移可重复执行（版本登记已存在时只核对摘要）。
    await migrate(primary.pool);

    const { rows: applied } = await primary.pool.query<{ version: number; sha256: string }>(
      'SELECT version, sha256 FROM schema_migrations ORDER BY version');
    assert.deepEqual(applied.map(row => row.version), await expectedMigrationVersions());
    assert.equal(applied.at(-1)?.sha256.length, 64);

    // 只追加的红线：steps 的列一个也没多、一个也没少。
    const { rows: columns } = await primary.pool.query<{ column_name: string }>(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name='steps' ORDER BY column_name
    `);
    assert.deepEqual(columns.map(row => row.column_name), [
      'attempt', 'capability', 'error', 'id', 'key', 'lease_until', 'output', 'position', 'status',
      'task_id', 'version',
    ]);
    const { rows: created } = await primary.pool.query<{ table_name: string }>(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = current_schema()
        AND table_name IN ('worker_heartbeats','worker_step_leases') ORDER BY table_name
    `);
    assert.deepEqual(created.map(row => row.table_name), ['worker_heartbeats', 'worker_step_leases']);

    // 心跳 UPSERT：同一 id 反复注册只刷新心跳、保留 started_at。
    const first = await primary.registry.registerOrHeartbeat({
      workerId: 'w-alpha', host: 'box-1', pid: 4242,
      capabilities: ['cap.a', 'cap.b'], maxConcurrency: 4, releaseSha: 'a'.repeat(40),
      metadata: { role: 'primary' },
    });
    assert.equal(first.status, 'active');
    assert.deepEqual(first.capabilities, ['cap.a', 'cap.b']);
    assert.equal(first.maxConcurrency, 4);
    assert.equal(first.inflight, 0);
    const beat = await primary.registry.registerOrHeartbeat({
      workerId: 'w-alpha', host: 'box-1', pid: 4242, capabilities: ['cap.a'], maxConcurrency: 2,
    });
    assert.equal(beat.startedAt, first.startedAt, '心跳不得重置 started_at');
    assert.deepEqual(beat.capabilities, ['cap.a']);
    assert.ok(Date.parse(beat.lastHeartbeatAt) >= Date.parse(first.lastHeartbeatAt));

    // draining 是粘性的：普通心跳不得把它改回 active。
    const drained = await primary.registry.requestDrain('w-alpha');
    assert.equal(drained.status, 'draining');
    assert.equal(drained.drainedAt !== null, true, '无在途步骤时排水应已排空');
    const afterBeat = await primary.registry.registerOrHeartbeat({
      workerId: 'w-alpha', host: 'box-1', pid: 4242, capabilities: ['cap.a'], maxConcurrency: 2,
    });
    assert.equal(afterBeat.status, 'draining', '普通心跳不得撤销排水');

    // 显式恢复才回到 active。
    assert.equal((await primary.registry.resumeWorker('w-alpha')).status, 'active');

    // 停机是更终态：心跳同样不得把它复活。
    const stopped = await primary.registry.markStopped('w-alpha');
    assert.equal(stopped.status, 'stopped');
    const revived = await primary.registry.registerOrHeartbeat({
      workerId: 'w-alpha', host: 'box-1', pid: 4242, capabilities: ['cap.a'],
    });
    assert.equal(revived.status, 'stopped', '心跳不得复活已停机 Worker');

    // listWorkers 区分 active / draining / stopped / stale。
    await primary.registry.registerOrHeartbeat({
      workerId: 'w-active', host: 'box-2', pid: 1, capabilities: ['cap.a'],
    });
    await primary.registry.registerOrHeartbeat({
      workerId: 'w-draining', host: 'box-2', pid: 2, capabilities: ['cap.a'],
    });
    await primary.registry.requestDrain('w-draining');
    await primary.registry.registerOrHeartbeat({
      workerId: 'w-stale', host: 'box-3', pid: 3, capabilities: ['cap.a'],
    });
    // 真实信号：把心跳推到阈值之外，而不是伪造读侧结果。
    await primary.pool.query(
      "UPDATE worker_heartbeats SET last_heartbeat_at=clock_timestamp() - interval '10 minutes' WHERE worker_id='w-stale'");

    const snapshot = await primary.registry.listWorkers({ staleAfterMs: 60_000 });
    const byId = new Map(snapshot.map(row => [row.workerId, row]));
    assert.equal(byId.get('w-active')?.alive, true);
    assert.equal(byId.get('w-draining')?.status, 'draining');
    assert.equal(byId.get('w-draining')?.alive, true, '排水中的 Worker 仍然是活的');
    assert.equal(byId.get('w-stale')?.status, 'active');
    assert.equal(byId.get('w-stale')?.alive, false, '心跳超时必须判为失联');
    assert.equal(byId.get('w-alpha')?.status, 'stopped');
    assert.equal(byId.get('w-alpha')?.alive, false, '停机永远不是存活');

    // 默认阈值与导出的常量一致，且集合大小稳定。
    assert.equal((await primary.registry.listWorkers()).length, snapshot.length);
    assert.ok(DEFAULT_STALE_AFTER_MS > 0);
    assert.equal(WORKER_POOL_LOCK, 92614013);
    assert.equal(WORKER_POOL_LOCK_KEY, 1);

    // 入参校验：非法能力与并发上限必须显式报错，不静默改写。
    await assert.rejects(
      primary.registry.registerOrHeartbeat({ workerId: 'w-bad', host: 'h', pid: 1, capabilities: ['a', 'a'] }),
      WorkerRegistryError);
    await assert.rejects(
      primary.registry.registerOrHeartbeat({ workerId: 'w-bad', host: 'h', pid: 1, maxConcurrency: 65 }),
      WorkerRegistryError);
    await assert.rejects(
      primary.registry.registerOrHeartbeat({ workerId: 'w-bad', host: 'h', pid: 0 }),
      WorkerRegistryError);
  } finally {
    await db.dispose();
  }
});

test('capability affinity and draining gates refuse work without touching in-flight leases', { skip }, async () => {
  const db = await isolated();
  const a = db.open('a');
  const b = db.open('b');
  // 一个任务里并排两种能力的独立步骤：能力亲和必须按步骤而非按任务挑。
  const mixed: Workflow = {
    key: 'test.mixed.v1',
    steps: [
      { key: 'a1', capability: 'cap.a', needs: [] },
      { key: 'b1', capability: 'cap.b', needs: [] },
    ],
    deliveryStep: 'b1',
  };
  try {
    await migrate(a.pool);
    await a.registry.registerOrHeartbeat({
      workerId: 'wa', host: 'h', pid: 11, capabilities: ['cap.a'], maxConcurrency: 8 });
    await b.registry.registerOrHeartbeat({
      workerId: 'wb', host: 'h', pid: 12, capabilities: ['cap.b'], maxConcurrency: 8 });

    const tasks = Array.from({ length: 3 }, () => randomUUID());
    for (const [index, id] of tasks.entries()) {
      await a.tasks.submit(id, { title: `Mixed ${index}`, input: { index } }, mixed);
    }

    // 两个 Worker 并发抢单：各自只领自己能力的步骤，零交叉。
    //
    // `FOR UPDATE OF t SKIP LOCKED` 会瞬态跳过被另一 Worker 锁住的任务行，因此
    // `null` 只代表「此刻没抢到，稍后再来」，不代表队列已空——与仓储 `claim` 及
    // core 的 `work()` 完全一致。这里刻意连续几次 null 才认定领完，否则会把
    // 正常的争用当成「没有活」，让用例随机丢单。
    const grind = async (registry: PgWorkerRegistry, workerId: string, capability: string) => {
      const taken: { stepId: string; capability: string }[] = [];
      let misses = 0;
      while (misses < 50) {
        const claim = await registry.claimFairStep({ workerId, leaseMs: 30_000 });
        if (!claim) {
          misses += 1;
          await new Promise(done => setTimeout(done, 5));
          continue;
        }
        misses = 0;
        taken.push({ stepId: claim.stepId, capability: claim.capability });
      }
      return taken;
    };
    const [byA, byB] = await Promise.all([grind(a.registry, 'wa', 'cap.a'), grind(b.registry, 'wb', 'cap.b')]);
    assert.equal(byA.length, 3, 'Worker A 应领到 3 个 cap.a 步骤');
    assert.equal(byB.length, 3, 'Worker B 应领到 3 个 cap.b 步骤');
    assert.ok(byA.every(item => item.capability === 'cap.a'));
    assert.ok(byB.every(item => item.capability === 'cap.b'));
    const allSteps = [...byA, ...byB].map(item => item.stepId);
    assert.equal(new Set(allSteps).size, 6, '零双领');
    assert.equal(new Set(allSteps).size, allSteps.length);

    // 能力以外的注册项不会意外扩大领单范围。
    const { rows: claimRows } = await a.pool.query<{ capability: string }>(`
      SELECT s.capability FROM worker_step_leases w JOIN steps s ON s.id=w.step_id
      WHERE w.worker_id='wa' ORDER BY s.capability
    `);
    assert.deepEqual(claimRows.map(row => row.capability), ['cap.a', 'cap.a', 'cap.a']);

    // 排水：拒绝新单，但已在途步骤的租约照旧有效（用仓储自己的 renew 证明）。
    await a.registry.requestDrain('wa');
    assert.equal(await a.registry.claimFairStep({ workerId: 'wa' }), null);
    const inFlight = await a.pool.query<{ step_id: string }>(
      "SELECT step_id FROM worker_step_leases WHERE worker_id='wa'");
    assert.equal(inFlight.rowCount, 3, '排水不清掉在途映射');
    // 取回完整的领取凭证（renew 要求 taskId/attempt 与租约一致）。
    const held = byA[0];
    const { rows: [heldRow] } = await a.pool.query<{ task_id: string; attempt: number; key: string; capability: string }>(`
      SELECT task_id, attempt, key, capability FROM steps WHERE id=$1
    `, [held.stepId]);
    assert.equal(await a.tasks.renew({
      taskId: heldRow.task_id, stepId: held.stepId, key: heldRow.key, capability: heldRow.capability,
      version: 1, attempt: heldRow.attempt, input: {}, upstreams: {},
    }, 30_000), true, '排水不得削弱在途租约');

    // 排干后交还在途名额，drained_at 用真实信号记下来。
    const released = await a.registry.releaseStep('wa', held.stepId);
    assert.equal(released.released, true);
    assert.equal(released.inflight, 2);
    assert.equal((await a.registry.releaseStep('wa', held.stepId)).released, false, '重复交还幂等');

    // 排水中但仍有活时，另一个 Worker 照常接单；停机则交还名下步骤。
    assert.ok(await b.registry.registerOrHeartbeat({
      workerId: 'wb2', host: 'h', pid: 13, capabilities: ['cap.a'], maxConcurrency: 1 }));
    const stopped = await a.registry.markStopped('wa');
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.releasedStepCount, 2, '停机时交还仍持有的两个步骤');
    assert.equal(await a.registry.claimFairStep({ workerId: 'wa' }), null, '停机后不得领单');
    // 交还后这些步骤回到可领状态，且 attempts 不被绕过。
    const takeover = await b.registry.claimFairStep({ workerId: 'wb2', leaseMs: 30_000 });
    assert.ok(takeover, '交还的步骤必须能被其它 Worker 接手');
    assert.equal(takeover.capability, 'cap.a');
    assert.equal(takeover.attempt, 2, '接手沿用仓储的 attempt 递增契约');
  } finally {
    await db.dispose();
  }
});

test('fair claiming rotates tasks so a backlog cannot starve a later arrival', { skip }, async () => {
  const db = await isolated();
  const worker = db.open('worker');
  const backlog: Workflow = {
    key: 'test.backlog.v1',
    steps: [
      { key: 'f1', capability: 'cap.work', needs: [] },
      { key: 'f2', capability: 'cap.work', needs: [] },
      { key: 'f3', capability: 'cap.work', needs: [] },
      { key: 'f4', capability: 'cap.work', needs: [] },
      { key: 'f5', capability: 'cap.work', needs: [] },
    ],
    deliveryStep: 'f5',
  };
  const single: Workflow = {
    key: 'test.single.v1',
    steps: [{ key: 'work', capability: 'cap.work', needs: [] }],
    deliveryStep: 'work',
  };
  try {
    await migrate(worker.pool);
    for (const id of ['wa', 'wb', 'wc']) {
      await worker.registry.registerOrHeartbeat({
        workerId: id, host: 'h', pid: 21, capabilities: ['cap.work'], maxConcurrency: 2 });
    }
    const t1 = randomUUID();
    const t2 = randomUUID();
    await worker.tasks.submit(t1, { title: 'Backlog', input: {} }, backlog);
    // 后入队的 T2 人为留出「后来」的入队时间差：公平轮转依赖 tasks.created_at，
    // 同一毫秒内提交会让 FIFO 平局判据失去意义。
    await new Promise(done => setTimeout(done, 5));
    await worker.tasks.submit(t2, { title: 'Late arrival', input: {} }, single);

    const firstClaim = await worker.registry.claimFairStep({ workerId: 'wa' });
    assert.ok(firstClaim);
    assert.equal(firstClaim.taskId, t1, '空场时先到先得');
    assert.equal(firstClaim.key, 'f1');

    // T1 已有 1 个 running：第二个 Worker 必须先去领 T2，而不是继续吃 T1。
    const second = await worker.registry.claimFairStep({ workerId: 'wb' });
    assert.ok(second);
    assert.equal(second.taskId, t2, '同一任务 running 更多的一方必须让位');
    assert.equal(second.key, 'work');

    // 两边各 1 个 running 时回到平局，再按入队先后回到 T1。
    const third = await worker.registry.claimFairStep({ workerId: 'wc' });
    assert.ok(third);
    assert.equal(third.taskId, t1, '平局时回到最早入队者，形成轮转而非饿死');
    assert.notEqual(third.stepId, firstClaim.stepId);

    // 领完 T2 后 T1 的步骤仍然可领，公平只是排序而非丢弃。
    // wb 的 maxConcurrency 是 2，因此每领一单就交还一次，把 T1 剩余步骤全部走完。
    // 本轮是单 Worker 串行执行，SKIP LOCKED 不会带来瞬态 null，但沿用「连续 null
    // 才算领完」的口径，避免用例依赖调度时序。
    await worker.registry.releaseStep('wb', second.stepId);
    const remaining: string[] = [];
    let misses = 0;
    while (misses < 20 && remaining.length <= 10) {
      const claim = await worker.registry.claimFairStep({ workerId: 'wb' });
      if (!claim) {
        misses += 1;
        await new Promise(done => setTimeout(done, 5));
        continue;
      }
      misses = 0;
      assert.equal(claim.taskId, t1, 'T1 让位之后必须重新轮到它');
      remaining.push(claim.key);
      await worker.registry.releaseStep('wb', claim.stepId);
    }
    // T1 共 5 步：f1 已被 wa 领走、第三个领取也回到 T1 拿了一步，余下 3 步全部被轮转到。
    assert.equal(remaining.length, 3);
    assert.equal(new Set(remaining).size, 3);
    const running = await worker.pool.query<{ count: string }>(
      "SELECT count(*) FROM steps WHERE task_id=$1 AND status='running'", [t1]);
    assert.equal(Number(running.rows[0].count), 5, 'T1 的 5 个就绪步骤全部被领走，零丢单');
  } finally {
    await db.dispose();
  }
});

test('concurrent workers never double-claim and a dead worker is reaped within seconds', { skip }, async () => {
  const db = await isolated();
  const single: Workflow = {
    key: 'test.single.v1',
    steps: [{ key: 'work', capability: 'cap.work', needs: [] }],
    deliveryStep: 'work',
  };
  const opened = ['w1', 'w2', 'w3', 'w4'].map(name => ({ name, ...db.open(name) }));
  try {
    await migrate(opened[0].pool);
    for (const [index, worker] of opened.entries()) {
      await worker.registry.registerOrHeartbeat({
        workerId: worker.name, host: 'pool', pid: 100 + index,
        capabilities: ['cap.work'], maxConcurrency: 1 });
    }
    const pool = Array.from({ length: 8 }, () => randomUUID());
    for (const [index, id] of pool.entries()) {
      await opened[0].tasks.submit(id, { title: `Pool ${index}`, input: { index } }, single);
    }
    // 第 9 个任务专供僵尸场景：8 个步骤抢完之后它仍在排队。
    const zombieTask = randomUUID();
    await opened[0].tasks.submit(zombieTask, { title: 'Zombie', input: {} }, single);

    // 4 个 Worker 真并发抢 8 个步骤（每人上限 1）：零双领、零丢单。
    //
    // 关键点：同一轮的 4 次领取**同时**进行，且**在下一轮开始前不完成**——否则
    // 每单都被提前 finish 掉，即使实现真的双领了，`new Set` 去重后也看不出来。
    // 这里让每一轮领到的步骤都保持 running 到全部领完再统一核账，任何一次双领
    // 都会在 `taken` 里留下重复 stepId 而被 new Set 抓到。
    const taken: { worker: string; claim: NonNullable<Awaited<ReturnType<PgWorkerRegistry['claimFairStep']>>> }[] = [];
    const seenStepIds = new Set<string>();
    for (let round = 0; round < 8 && taken.length < 8; round += 1) {
      const batch = await Promise.all(opened.map(async worker => {
        const claim = await worker.registry.claimFairStep({ workerId: worker.name, leaseMs: 30_000 });
        return claim ? { worker: worker.name, registry: worker.registry, tasks: worker.tasks, claim } : null;
      }));
      const fresh = batch.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
      if (!fresh.length) break;
      for (const entry of fresh) {
        assert.equal(seenStepIds.has(entry.claim.stepId), false,
          `步骤 ${entry.claim.stepId} 被双领（${entry.worker}）`);
        seenStepIds.add(entry.claim.stepId);
      }
      taken.push(...fresh);
      // 每轮末尾才完成，让上一轮的 running 集合在下一轮候选排序里真实存在。
      for (const entry of fresh) {
        assert.equal((await entry.registry.releaseStep(entry.worker, entry.claim.stepId)).released, true);
        assert.equal(await entry.tasks.finish(entry.claim,
          { output: { artifactId: randomUUID(), sha256: 'a'.repeat(64) } }), true);
      }
    }
    const stepIds = taken.map(entry => entry.claim.stepId);
    assert.equal(taken.length, 8, '8 个步骤必须全部被领完');
    assert.equal(new Set(stepIds).size, 8, '零双领');
    assert.equal(new Set(taken.map(entry => entry.claim.taskId)).size, 8, '8 个任务各领一单');
    assert.equal(new Set(taken.map(entry => entry.worker)).size, 4, '4 个 Worker 都拿到了活');

    // 更强的双领证明：库里的领取事件必须与领取数一一对应，且每步只有一个持有者。
    const { rows: claimedEvents } = await opened[0].pool.query<{ step_id: string; n: string }>(`
      SELECT data->>'stepId' AS step_id, count(*)::text AS n
      FROM task_events WHERE kind IN ('step.claimed','step.reclaimed')
      GROUP BY 1 HAVING count(*) > 1
    `);
    assert.deepEqual(claimedEvents, [], '同一步骤不得出现两次领取事件');

    // 僵尸故障：w1 领走第 9 单后心跳失联，租约在库里仍「看似有效」。
    const victim = 'w1';
    const gate = await opened[0].registry.claimFairStep({ workerId: victim, leaseMs: 30_000 });
    assert.ok(gate, '必须还有一单可领');
    assert.equal(gate.taskId, zombieTask);
    const heldByVictim = [gate];
    assert.equal((await opened[0].pool.query(
      'SELECT inflight FROM worker_heartbeats WHERE worker_id=$1', [victim])).rows[0].inflight, 1);
    assert.equal(await opened[1].registry.claimFairStep({ workerId: 'w2' }), null, '没有剩余可领步骤');
    const probe = db.open('probe').pool;
    await probe.query(
      "UPDATE worker_heartbeats SET last_heartbeat_at=clock_timestamp() - interval '5 minutes' WHERE worker_id=$1",
      [victim]);
    const { rows: [leaked] } = await probe.query<{ count: string }>(`
      SELECT count(*) FROM steps WHERE status='running'
        AND lease_until > clock_timestamp()
        AND id = ANY($1::uuid[])
    `, [heldByVictim.map(claim => claim.stepId)]);
    assert.equal(Number(leaked.count), heldByVictim.length, '回收前租约仍是「活」的，这才叫僵尸租约');

    // 心跳阈值内的活 Worker 不受影响：回收只挑失联者。
    const survivor = opened.find(worker => worker.name !== victim)!;
    const reaped = await survivor.registry.reapDeadWorkerLeases({ staleAfterMs: 30_000 });
    assert.deepEqual(reaped.reapedWorkers, [victim]);
    assert.equal(reaped.releasedStepCount, heldByVictim.length, '失联 Worker 的僵尸租约全部交还');
    assert.equal(reaped.releasedStepCount > 0, true, '必须真的交还了东西');

    // 秒级接管：交还后存活 Worker 立刻能领到，attempts 沿仓储契约递增。
    const rescuer = db.open('rescuer');
    await rescuer.registry.registerOrHeartbeat({
      workerId: 'w-rescue', host: 'pool', pid: 200, capabilities: ['cap.work'], maxConcurrency: 8 });
    const takenOver: NonNullable<Awaited<ReturnType<PgWorkerRegistry['claimFairStep']>>>[] = [];
    for (;;) {
      const claim = await rescuer.registry.claimFairStep({ workerId: 'w-rescue', leaseMs: 30_000 });
      if (!claim) break;
      takenOver.push(claim);
    }
    assert.equal(takenOver.length, heldByVictim.length, '只接管被交还的那些步骤');
    assert.deepEqual(
      new Set(takenOver.map(claim => claim.stepId)),
      new Set(heldByVictim.map(claim => claim.stepId)));

    // 旧持有者的迟到回执必须被判为迟到（租约围栏未被绕过）。
    const stale = heldByVictim[0];
    assert.equal(await survivor.tasks.finish(stale, { output: { artifactId: randomUUID(), sha256: 'b'.repeat(64) } }),
      false, '失联 Worker 的迟到回执不得被采纳');
    const fresh = takenOver.find(claim => claim.stepId === stale.stepId)!;
    assert.equal(fresh.attempt, stale.attempt + 1, '接管沿用 attempt 递增');
    assert.equal(await rescuer.tasks.finish(fresh, { output: { artifactId: randomUUID(), sha256: 'c'.repeat(64) } }),
      true, '存活 Worker 完成接管后的步骤');

    // 回收是幂等的：再跑一轮不会重复计数。
    const again = await survivor.registry.reapDeadWorkerLeases({ staleAfterMs: 30_000 });
    assert.deepEqual(again, { reapedWorkers: [], releasedStepCount: 0 });
  } finally {
    await db.dispose();
  }
});

// ---------------------------------------------------------------------------
// 7. 长步骤保活：轻量心跳让「健康但长时间在跑」的 Worker 绝不被误判死亡。
//
// 这是 P0-3 / P1-9 的同源回归：真实事故形态是 Worker 执行 30s+ 长步骤，期间
// `reapDeadWorkerLeases` 按 staleAfterMs 判它失联，把它的在途步骤强行交还，
// 活着但慢的 Worker 于是被自己的回收逻辑「抢走」手里的活。语义要求：只要心跳
// 新鲜，回收既不置 `stopped`，也不释放它的步骤租约；同时必须保住原有强杀语义
// ——真正失联的 Worker 依旧在秒级被接管（下面的对照组与上一条用例都覆盖）。
// ---------------------------------------------------------------------------

test('持续保活的长步骤 Worker 不会被回收置 stopped，也不会被释放租约', { skip }, async () => {
  const db = await isolated();
  const longStep: Workflow = {
    key: 'test.long.v1',
    steps: [{ key: 'slow', capability: 'cap.long', needs: [] }],
    deliveryStep: 'slow',
  };
  // 阈值取小值，让 3×staleAfterMs 的墙钟时间保持在用例可接受的量级。
  const staleAfterMs = 400;
  const reaper = db.open('reaper');
  const worker = db.open('worker');
  try {
    await migrate(reaper.pool);
    await worker.registry.registerOrHeartbeat({
      workerId: 'w-long', host: 'box', pid: 501,
      capabilities: ['cap.long'], maxConcurrency: 1,
      metadata: { role: 'long-step' },
    });
    const taskId = randomUUID();
    await worker.tasks.submit(taskId, { title: 'Long step', input: {} }, longStep);
    const claim = await worker.registry.claimFairStep({ workerId: 'w-long', leaseMs: 120_000 });
    assert.ok(claim, '长步骤 Worker 必须先领到一单');
    assert.equal(claim.key, 'slow');

    // 另一条连接扮演「别的 Worker 的回收循环」，持续跑真实的 reapDeadWorkerLeases。
    // 参考时间不显式传入：回收判定必须走数据库的 clock_timestamp()，即真实时钟。
    const started = Date.now();
    const rounds: { round: number; reapedWorkers: string[]; releasedStepCount: number }[] = [];
    while (Date.now() - started < 3 * staleAfterMs) {
      // 在途健康 Worker 的保活：只刷 last_heartbeat_at，绝不改状态或元数据。
      assert.equal(await worker.registry.heartbeat('w-long'), true, '保活必须命中未停机的记录');
      const outcome = await reaper.registry.reapDeadWorkerLeases({ staleAfterMs });
      rounds.push({
        round: rounds.length + 1,
        reapedWorkers: [...outcome.reapedWorkers],
        releasedStepCount: outcome.releasedStepCount,
      });
      await new Promise(resolve => setTimeout(resolve, Math.floor(staleAfterMs / 4)));
    }
    assert.ok(rounds.length >= 3, `必须真的跑过多次回收，实际 ${rounds.length} 轮`);
    for (const round of rounds) {
      assert.deepEqual(round.reapedWorkers, [], `第 ${round.round} 轮不得回收在途健康 Worker`);
      assert.equal(round.releasedStepCount, 0, `第 ${round.round} 轮不得释放任何租约`);
    }

    // 数据库侧的真实信号：仍是 active、在途仍是 1、所有权映射仍在、元数据完好。
    const { rows: [row] } = await reaper.pool.query<{
      status: string; inflight: number; metadata: Record<string, unknown>;
    }>('SELECT status, inflight, metadata FROM worker_heartbeats WHERE worker_id=$1', ['w-long']);
    assert.equal(row!.status, 'active', '健康 Worker 必须保持 active');
    assert.equal(row!.inflight, 1, '在途计数不得被回收清零');
    assert.deepEqual(row!.metadata, { role: 'long-step' }, '保活不得改写元数据');
    const { rows: [lease] } = await reaper.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM worker_step_leases WHERE worker_id='w-long'");
    assert.equal(lease!.n, 1, '所有权映射不得被回收摘掉');
    const { rows: [alive] } = await reaper.pool.query<{ alive: boolean }>(`
      SELECT status <> 'stopped' AND last_heartbeat_at >= clock_timestamp() - $1::bigint * interval '1 millisecond' AS alive
      FROM worker_heartbeats WHERE worker_id='w-long'
    `, [staleAfterMs]);
    assert.equal(alive!.alive, true, '保活之后必须仍判为存活');

    // 租约本身也没有被提前到过去：长步骤仍由它合法持有。
    assert.equal(await worker.tasks.renew(claim, 120_000), true, '保活期间租约必须仍然有效');

    // 对照组：同一套回收在「停止保活」之后必须立刻判死并交还——证明上面的放行
    // 不是因为判定被放宽，而是保活真的在发生。
    await reaper.pool.query(
      "UPDATE worker_heartbeats SET last_heartbeat_at = clock_timestamp() - interval '10 seconds' WHERE worker_id='w-long'");
    const killed = await reaper.registry.reapDeadWorkerLeases({ staleAfterMs });
    assert.deepEqual(killed.reapedWorkers, ['w-long'], '停止保活后必须被如实判死');
    assert.equal(killed.releasedStepCount, 1, '判死后交还它的在途步骤');
    // 停机是终态：停机后的心跳不得复活。
    assert.equal(await worker.registry.heartbeat('w-long'), false, '停机后保活必须返回 false');
    const { rows: [after] } = await reaper.pool.query<{ status: string }>(
      'SELECT status FROM worker_heartbeats WHERE worker_id=$1', ['w-long']);
    assert.equal(after!.status, 'stopped', '已经停机的记录不得被保活复活');
  } finally {
    await db.dispose();
  }
});

// ---------------------------------------------------------------------------
// 8. 省略 metadata 的心跳不得抹掉已记录的元数据（P1-9）。
// ---------------------------------------------------------------------------

test('registerOrHeartbeat 省略 metadata（以及 releaseSha）时保留库内现值', { skip }, async () => {
  const db = await isolated();
  const primary = db.open('primary');
  try {
    await migrate(primary.pool);
    const original = { backend: 'local', zone: 'cn-east', slots: [1, 2] };
    const registered = await primary.registry.registerOrHeartbeat({
      workerId: 'w-meta', host: 'box-1', pid: 900,
      capabilities: ['cap.a'], maxConcurrency: 2,
      releaseSha: 'f'.repeat(40),
      metadata: original,
    });
    assert.deepEqual(registered.metadata, original);

    // 1) 完全省略 metadata / releaseSha：两者都必须原样保留。
    const bare = await primary.registry.registerOrHeartbeat({
      workerId: 'w-meta', host: 'box-1', pid: 900, capabilities: ['cap.a'], maxConcurrency: 2,
    });
    assert.deepEqual(bare.metadata, original, '省略 metadata 的心跳不得清空已记录的元数据');
    assert.equal(bare.releaseSha, 'f'.repeat(40), '省略 releaseSha 的心跳不得清空已记录的 SHA');

    // 2) 显式传 null 等价于省略（不会把 metadata 写坏）。
    const explicitNull = await primary.registry.registerOrHeartbeat({
      workerId: 'w-meta', host: 'box-1', pid: 900, capabilities: ['cap.a'], maxConcurrency: 2,
      metadata: null as unknown as undefined,
    });
    assert.deepEqual(explicitNull.metadata, original);

    // 3) 显式给出（含空对象）才是一次真实写入。
    const replaced = await primary.registry.registerOrHeartbeat({
      workerId: 'w-meta', host: 'box-1', pid: 900, capabilities: ['cap.a'], maxConcurrency: 2,
      metadata: { backend: 'herdr' },
    });
    assert.deepEqual(replaced.metadata, { backend: 'herdr' }, '显式元数据必须真正写入');
    const cleared = await primary.registry.registerOrHeartbeat({
      workerId: 'w-meta', host: 'box-1', pid: 900, capabilities: ['cap.a'], maxConcurrency: 2,
      metadata: {},
    });
    assert.deepEqual(cleared.metadata, {}, '显式空对象是一次真实的「清空」，必须被尊重');

    // 4) 轻量 heartbeat 绝不触碰 metadata / release_sha / capabilities / inflight。
    await primary.registry.registerOrHeartbeat({
      workerId: 'w-meta', host: 'box-1', pid: 900, capabilities: ['cap.a'], maxConcurrency: 2,
      metadata: { backend: 'local' },
    });
    assert.equal(await primary.registry.heartbeat('w-meta'), true);
    const { rows: [row] } = await primary.pool.query<{
      metadata: Record<string, unknown>; release_sha: string | null; capabilities: string[]; inflight: number;
    }>('SELECT metadata, release_sha, capabilities, inflight FROM worker_heartbeats WHERE worker_id=$1', ['w-meta']);
    assert.deepEqual(row!.metadata, { backend: 'local' });
    assert.equal(row!.release_sha, 'f'.repeat(40));
    assert.deepEqual(row!.capabilities, ['cap.a']);
    assert.equal(row!.inflight, 0);

    // 5) 心跳入参校验仍然 fail-closed。
    await assert.rejects(() => primary.registry.heartbeat(''), WorkerRegistryError);
  } finally {
    await db.dispose();
  }
});
