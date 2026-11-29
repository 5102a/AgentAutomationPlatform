import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { localBackend } from '@aap/core';
import { writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { Capability } from '@aap/core';
import { artifactName } from '../src/artifacts.ts';

function jsonlWorkflow(): Workflow {
  return {
    key: 'test.rerun-single.v1',
    steps: [{ key: 'work', capability: 'test.rerun.work', needs: [] }],
    deliveryStep: 'work',
  };
}
PgRerun.registerRerunWorkflow('test.rerun-single.v1', jsonlWorkflow);
function jsonlCapabilities(artifactDir: string): Map<string, Capability> {
  return new Map([['test.rerun.work', async (claim) => {
    const file = artifactName(claim.taskId, 'json');
    const body = JSON.stringify({ input: claim.input, version: claim.version });
    await writeFile(join(artifactDir, file), body, 'utf8');
    return {
      artifactId: file, file, mime: 'application/json', size: Buffer.byteLength(body),
      sha256: createHash('sha256').update(body).digest('hex'),
    };
  }]]);
}
import { migrate } from '../src/postgres/migrate.ts';
import { TaskConflict } from '../src/postgres/tasks.ts';
import { PgRerun, MAX_RESOURCE_KEY_CHARS } from '../src/postgres/rerun.ts';
import { PgTasks, type Workflow } from '../src/postgres/tasks.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

// 重跑按任务已持久化的工作流 key 还原计划，因此测试必须使用真实注册的工作流，
// 不能用自定义的单步替身。
const single: Workflow = jsonlWorkflow();

interface Fixture {
  admin: pg.Pool;
  pools: pg.Pool[];
  schema: string;
  tasks: PgTasks;
  rerun: PgRerun;
  artifactDir: string;
  close: () => Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const schema = `aap_rerun_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pools: pg.Pool[] = [];
  const connect = () => {
    const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    pools.push(pool);
    return pool;
  };
  const main = connect();
  await migrate(main);
  const tasks = new PgTasks(main);
  const rerun = new PgRerun(main, tasks);
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-rerun-'));
  return {
    admin,
    pools,
    schema,
    tasks,
    rerun,
    artifactDir,
    close: async () => {
      await Promise.all(pools.map(pool => pool.end().catch(() => undefined)));
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await admin.end().catch(() => undefined);
      await rm(artifactDir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

/**
 * 依次驱动指定任务的完整步骤计划直到进入 review。
 * 队列按创建顺序领取，因此遇到其它任务的可执行步骤时先完成它（这些任务尚未绑定
 * 依赖，完成它们与本用例无关），直到轮到目标任务。
 */
async function complete(tasks: PgTasks, taskId: string, artifactDir: string) {
  const capabilities = jsonlCapabilities(artifactDir);
  const backend = localBackend(capabilities);
  for (const step of single.steps) {
    let claim = await tasks.claim(4000);
    assert.ok(claim, '应当有可领取的步骤');
    while (claim.taskId !== taskId) {
      const other = await backend.execute(claim, AbortSignal.timeout(5000));
      assert.equal(await tasks.finish(claim, { output: other }), true);
      claim = await tasks.claim(4000);
      assert.ok(claim, '应当有可领取的步骤');
    }
    assert.equal(claim.key, step.key);
    const output = await backend.execute(claim, AbortSignal.timeout(5000));
    assert.equal(await tasks.finish(claim, { output }), true);
  }
}

/** 把任务从 review 推进到 delivered，模拟人工验收通过。 */
async function deliver(tasks: PgTasks, taskId: string) {
  const detail = await tasks.snapshot(taskId);
  assert.equal(detail.task.status, 'review');
  const receipt = await tasks.artifact(taskId, detail.task.version);
  assert.ok(receipt);
  await tasks.decide(taskId, {
    version: detail.task.version, sha256: receipt.sha256, decision: 'accept',
  });
}

async function createTask(tasks: PgTasks, title: string, lines: string[] = ['{"a":1}']) {
  const id = randomUUID();
  await tasks.submit(id, { title, input: { lines } }, single);
  return id;
}

test('A→B→C 链：A 重交后 B 与 C 精确重跑，A 自身不在计划内', { skip }, async () => {
  const f = await fixture();
  try {
    const a = await createTask(f.tasks, 'A');
    const b = await createTask(f.tasks, 'B');
    const c = await createTask(f.tasks, 'C');
    await f.tasks.bind(b, 1, [{ taskId: a, version: 1 }]);
    await f.tasks.bind(c, 1, [{ taskId: b, version: 1 }]);

    // 真实重交时序：A 先被重规划为 v2，之后才对 (A, v1) 触发下游重跑。
    await f.tasks.replan(a, 1, single, previous => previous);

    const plan = await f.rerun.planDownstream(a, 1);
    assert.deepEqual(plan.items.map(item => [item.taskId, item.version, item.depth]), [
      [b, 1, 1],
      [c, 1, 2],
    ].sort((left, right) => (left[2] as number) - (right[2] as number)
      || String(left[0]).localeCompare(String(right[0]))));
    assert.ok(!plan.items.some(item => item.taskId === a), 'A 自身不得进入重跑计划');

    const outcome = await f.rerun.recomputeDownstream(a, 1);
    assert.deepEqual(outcome.rerun.map(item => item.taskId).sort(), [b, c].sort());
    for (const item of outcome.rerun) {
      assert.equal(item.toVersion, 2);
    }
    assert.equal((await f.tasks.snapshot(a)).task.version, 2, '上游自身版本保持不变（已重交为 v2）');
    assert.equal((await f.tasks.snapshot(b)).task.version, 2);
    assert.equal((await f.tasks.snapshot(c)).task.version, 2);
    // 重跑必须改绑到上游新版本，而不是把下游重绑回同一个 v1。
    assert.deepEqual(await f.tasks.dependencies(b, 2), [{ taskId: a, version: 2 }]);
    assert.deepEqual(await f.tasks.dependencies(c, 2), [{ taskId: b, version: 2 }]);
  } finally {
    await f.close();
  }
});

test('根任务版本未前进时拒绝重跑下游：不改版本、不吃掉在途步骤', { skip }, async () => {
  const f = await fixture();
  try {
    const a = await createTask(f.tasks, 'A');
    const b = await createTask(f.tasks, 'B');
    await f.tasks.bind(b, 1, [{ taskId: a, version: 1 }]);

    // A 停在 v1，却对 (A, v1) 触发重跑：上游根本没有新产物可传播。
    await assert.rejects(
      f.rerun.recomputeDownstream(a, 1),
      (error: unknown) => {
        assert.ok(error instanceof TaskConflict);
        assert.match((error as Error).message, /版本尚未前进/);
        return true;
      },
    );
    // 版本未被推进，也没有产生任何绕过改动。
    assert.equal((await f.tasks.snapshot(a)).task.version, 1);
    assert.equal((await f.tasks.snapshot(b)).task.version, 1);
    assert.deepEqual(await f.tasks.dependencies(b, 1), [{ taskId: a, version: 1 }]);

    // 再次调用仍然拒绝（幂等拒绝，不累积副作用）。
    await assert.rejects(f.rerun.recomputeDownstream(a, 1), TaskConflict);
    assert.equal((await f.tasks.snapshot(b)).task.version, 1);

    // 上游真正前进后，同一 (A, v1) 的精准重跑才被接受。
    await f.tasks.replan(a, 1, single, previous => previous);
    const outcome = await f.rerun.recomputeDownstream(a, 1);
    assert.deepEqual(outcome.rerun.map(item => item.taskId), [b]);
    assert.equal((await f.tasks.snapshot(b)).task.version, 2);
    assert.deepEqual(await f.tasks.dependencies(b, 2), [{ taskId: a, version: 2 }]);
  } finally {
    await f.close();
  }
});

test('根任务版本未前进时在途下游步骤不被 superseded', { skip }, async () => {
  const f = await fixture();
  try {
    // A 已交付，B 绑定 A v1 并被 Worker 领取（在途），此时误触发 (A, v1) 重跑。
    const a = await createTask(f.tasks, 'A');
    await complete(f.tasks, a, f.artifactDir);
    await deliver(f.tasks, a);

    const b = await createTask(f.tasks, 'B');
    await f.tasks.bind(b, 1, [{ taskId: a, version: 1 }]);
    const claim = await f.tasks.claim(4000);
    assert.ok(claim, 'B 的首个步骤应当可被领取');
    assert.equal(claim.taskId, b);

    await assert.rejects(f.rerun.recomputeDownstream(a, 1), /版本尚未前进/);

    const detail = await f.tasks.snapshot(b);
    assert.equal(detail.task.version, 1, 'B 版本不得被推进');
    const running = detail.steps.find(step => step.id === claim.stepId);
    assert.equal(running?.status, 'running', '在途步骤必须仍是 running，不能被静默改派');
    assert.equal((await f.tasks.finish(claim, { output: { ok: true } })), true, '原有回执仍可采纳');
  } finally {
    await f.close();
  }
});

test('未绑定该版本的下游不受影响，版本号不变', { skip }, async () => {
  const f = await fixture();
  try {
    const a = await createTask(f.tasks, 'A');
    // D 先绑定 A v1，然后 A 被重规划为 v2；D 仍绑 v1。
    const d = await createTask(f.tasks, 'D');
    await f.tasks.bind(d, 1, [{ taskId: a, version: 1 }]);
    await f.tasks.replan(a, 1, single, previous => previous);
    assert.equal((await f.tasks.snapshot(a)).task.version, 2);

    // 对 (A, v2) 触发重跑需要根已越过 v2：再重交一次到 v3，验证没有下游绑定 v2。
    await f.tasks.replan(a, 2, single, previous => previous);
    const plan = await f.rerun.planDownstream(a, 2);
    assert.deepEqual(plan.items, [], '没有下游绑定 A 的 v2');
    const outcome = await f.rerun.recomputeDownstream(a, 2);
    assert.deepEqual(outcome.rerun, []);
    assert.equal((await f.tasks.snapshot(d)).task.version, 1, 'D 版本必须保持不变');

    // 对旧的 v1 仍能识别 D 已绑定并重跑它（根已前进到 v3，v1 是真实的上一个版本）。
    const legacy = await f.rerun.recomputeDownstream(a, 1);
    assert.deepEqual(legacy.rerun.map(item => item.taskId), [d]);
    assert.equal((await f.tasks.snapshot(d)).task.version, 2);
    assert.deepEqual(await f.tasks.dependencies(d, 2), [{ taskId: a, version: 3 }]);

    // 同一个 (A, v1) 再跑一次也不会再推进 D：它已改绑到 v3，不再绑定 v1。
    const again = await f.rerun.recomputeDownstream(a, 1);
    assert.deepEqual(again.rerun, []);
    assert.equal((await f.tasks.snapshot(d)).task.version, 2);
  } finally {
    await f.close();
  }
});

test('幂等：连续两次重跑同一 (taskId, fromVersion) 不产生额外版本', { skip }, async () => {
  const f = await fixture();
  try {
    // 真实时序：上游先完成（review）并被重交为 v2，下游仍绑 v1，随后触发精准重跑。
    const a = await createTask(f.tasks, 'A');
    const b = await createTask(f.tasks, 'B');
    await f.tasks.bind(b, 1, [{ taskId: a, version: 1 }]);
    await f.tasks.replan(a, 1, single, previous => previous);
    assert.equal((await f.tasks.snapshot(a)).task.version, 2);

    const first = await f.rerun.recomputeDownstream(a, 1);
    assert.deepEqual(first.rerun.map(item => item.taskId), [b]);
    assert.equal((await f.tasks.snapshot(b)).task.version, 2);
    // 重跑后下游改绑到上游新版本，旧的 (A, v1) 绑定不再存在。
    const rebound = await f.tasks.dependencies(b, 2);
    assert.deepEqual(rebound, [{ taskId: a, version: 2 }]);

    const second = await f.rerun.recomputeDownstream(a, 1);
    assert.deepEqual(second.rerun, [], '第二次不得再产生新版本');
    assert.equal((await f.tasks.snapshot(b)).task.version, 2, 'B 版本仍为 2');
  } finally {
    await f.close();
  }
});

test('已交付下游标记 skipped:delivered 且不产生新版本', { skip }, async () => {
  const f = await fixture();
  try {
    // 下游只有在「绑定的上游版本已交付」后才可领取；因此先让上游 v1 完成并交付。
    const a = await createTask(f.tasks, 'A');
    await complete(f.tasks, a, f.artifactDir);
    await deliver(f.tasks, a);

    const b = await createTask(f.tasks, 'B');
    await f.tasks.bind(b, 1, [{ taskId: a, version: 1 }]);
    await complete(f.tasks, b, f.artifactDir);
    await deliver(f.tasks, b);

    // 已交付任务不能再 replan，因此先手工把 A 推进到 v2 模拟重交，再以 (A, v1) 检查跳过语义。
    await f.pools[0].query('UPDATE tasks SET version=2 WHERE id=$1', [a]);
    const outcome = await f.rerun.recomputeDownstream(a, 1);
    assert.deepEqual(outcome.rerun, []);
    const skipped = outcome.skipped.find(item => item.taskId === b);
    assert.ok(skipped, '已交付下游必须出现在 skipped 中');
    assert.equal(skipped.reason, 'delivered');
    assert.equal((await f.tasks.snapshot(b)).task.version, 1);
    assert.equal((await f.tasks.snapshot(b)).task.status, 'delivered');
  } finally {
    await f.close();
  }
});

test('rejected 下游标记 skipped:rejected 且不自动重跑', { skip }, async () => {
  const f = await fixture();
  try {
    const a = await createTask(f.tasks, 'A');
    await complete(f.tasks, a, f.artifactDir);
    await deliver(f.tasks, a);

    const b = await createTask(f.tasks, 'B');
    await f.tasks.bind(b, 1, [{ taskId: a, version: 1 }]);
    await complete(f.tasks, b, f.artifactDir);
    const detail = await f.tasks.snapshot(b);
    const receipt = await f.tasks.artifact(b, detail.task.version);
    assert.ok(receipt);
    await f.tasks.decide(b, { version: detail.task.version, sha256: receipt.sha256, decision: 'reject' });

    // 上游已交付、无法再 replan；先手工推进到 v2 模拟重交，再检查 (A, v1) 对 rejected 下游的语义。
    await f.pools[0].query('UPDATE tasks SET version=2 WHERE id=$1', [a]);
    const outcome = await f.rerun.recomputeDownstream(a, 1);
    assert.deepEqual(outcome.rerun, []);
    assert.equal(outcome.skipped.find(item => item.taskId === b)?.reason, 'rejected');
    assert.equal((await f.tasks.snapshot(b)).task.version, 1);
  } finally {
    await f.close();
  }
});

test('资源锁：并发互斥、续租、过期抢占与非持有者释放报错', { skip }, async () => {
  const f = await fixture();
  try {
    const ownerA = { taskId: randomUUID(), version: 1 };
    const ownerB = { taskId: randomUUID(), version: 1 };
    const key = 'artifacts/summary.json';

    const first = await f.rerun.acquireResource(key, ownerA, 60_000);
    assert.equal(first.acquired, true);
    assert.equal(first.renewed, false);

    // 非持有者获取：返回 false 与当前持有者，不抛错。
    const blocked = await f.rerun.acquireResource(key, ownerB, 60_000);
    assert.equal(blocked.acquired, false);
    assert.equal(blocked.holder.taskId, ownerA.taskId);

    // 同 owner 重复获取只续租。
    const renewed = await f.rerun.acquireResource(key, ownerA, 60_000);
    assert.equal(renewed.acquired, true);
    assert.equal(renewed.renewed, true);

    // 非持有者释放必须报错。
    await assert.rejects(f.rerun.releaseResource(key, ownerB), TaskConflict);

    // 租约过期后可被抢占：用极短租约 + 等待。
    await f.rerun.releaseResource(key, ownerA);
    const shortLease = await f.rerun.acquireResource(key, ownerA, 1);
    assert.equal(shortLease.acquired, true);
    await new Promise(resolve => setTimeout(resolve, 30));
    const stolen = await f.rerun.acquireResource(key, ownerB, 60_000);
    assert.equal(stolen.acquired, true, '过期租约必须可被抢占');
    assert.equal(stolen.holder.taskId, ownerB.taskId);

    // 持有者释放成功；重复释放幂等返回 false。
    assert.equal(await f.rerun.releaseResource(key, ownerB), true);
    assert.equal(await f.rerun.releaseResource(key, ownerB), false);
  } finally {
    await f.close();
  }
});

test('withResource 在回调抛错时仍然释放锁', { skip }, async () => {
  const f = await fixture();
  try {
    const owner = { taskId: randomUUID(), version: 1 };
    const other = { taskId: randomUUID(), version: 1 };
    const key = 'shared/report.json';

    await assert.rejects(
      f.rerun.withResource(key, owner, 60_000, async () => {
        throw new Error('回调失败');
      }),
      /回调失败/,
    );
    // 锁已释放，其它持有者可立即获取。
    const next = await f.rerun.acquireResource(key, other, 60_000);
    assert.equal(next.acquired, true);
  } finally {
    await f.close();
  }
});

test('资源锁参数校验 fail-closed', { skip }, async () => {
  const f = await fixture();
  try {
    const owner = { taskId: randomUUID(), version: 1 };
    await assert.rejects(f.rerun.acquireResource('', owner), TaskConflict);
    await assert.rejects(
      f.rerun.acquireResource('x'.repeat(MAX_RESOURCE_KEY_CHARS + 1), owner),
      TaskConflict,
    );
    await assert.rejects(f.rerun.acquireResource('../escape', owner), TaskConflict);
    await assert.rejects(f.rerun.acquireResource('ok', { taskId: 'not-a-uuid', version: 1 }), TaskConflict);
    await assert.rejects(f.rerun.acquireResource('ok', { taskId: owner.taskId, version: 0 }), TaskConflict);
    await assert.rejects(f.rerun.acquireResource('ok', owner, 0), TaskConflict);
    await assert.rejects(f.rerun.acquireResource('ok', owner, 1.5), TaskConflict);
  } finally {
    await f.close();
  }
});

test('未知工作流与不存在的上游版本都显式拒绝', { skip }, async () => {
  const f = await fixture();
  try {
    const a = await createTask(f.tasks, 'A');
    const b = await createTask(f.tasks, 'B');
    await f.tasks.bind(b, 1, [{ taskId: a, version: 1 }]);
    // 把 B 的工作流改成未登记自动重跑规则的值。
    await f.pools[0].query("UPDATE tasks SET workflow='unknown.workflow.v1' WHERE id=$1", [b]);
    // 真实时序：先推进根版本，否则前置校验之前就会因「版本尚未前进」被拒绝。
    await f.tasks.replan(a, 1, single, previous => previous);
    await assert.rejects(f.rerun.recomputeDownstream(a, 1), /未登记自动重跑规则/);
    await assert.rejects(f.rerun.planDownstream(a, 99), /不存在/);
  } finally {
    await f.close();
  }
});

test('A→B→C 中段 B 已交付被跳过时，C 必须标记 upstream-skipped 且不产生幽灵版本', { skip }, async () => {
  const f = await fixture();
  try {
    const a = await createTask(f.tasks, 'A');
    await complete(f.tasks, a, f.artifactDir);
    await deliver(f.tasks, a);

    const b = await createTask(f.tasks, 'B');
    await f.tasks.bind(b, 1, [{ taskId: a, version: 1 }]);
    await complete(f.tasks, b, f.artifactDir);
    await deliver(f.tasks, b);

    const c = await createTask(f.tasks, 'C');
    await f.tasks.bind(c, 1, [{ taskId: b, version: 1 }]);

    // 模拟 A 被重交：A 已交付无法 replan，直接推进版本号到 v2。
    await f.pools[0].query('UPDATE tasks SET version=2 WHERE id=$1', [a]);
    const outcome = await f.rerun.recomputeDownstream(a, 1);
    assert.deepEqual(outcome.rerun, [], '中段 B 被跳过时 C 不得产生幽灵重跑版本');
    assert.equal(outcome.skipped.find(item => item.taskId === b)?.reason, 'delivered');
    assert.equal(outcome.skipped.find(item => item.taskId === c)?.reason, 'upstream-skipped');
    assert.equal((await f.tasks.snapshot(c)).task.version, 1);
  } finally {
    await f.close();
  }
});

test('下游依赖链超过 MAX_RERUN_DEPTH（10）时显式抛 TaskConflict，不静默截断', { skip }, async () => {
  const f = await fixture();
  try {
    const chain: string[] = [];
    for (let i = 0; i <= 11; i += 1) {
      const id = await createTask(f.tasks, `Node-${i}`);
      chain.push(id);
      if (i > 0) {
        await f.tasks.bind(id, 1, [{ taskId: chain[i - 1], version: 1 }]);
      }
    }
    await assert.rejects(f.rerun.planDownstream(chain[0], 1), error =>
      error instanceof TaskConflict && /超过上限/.test(error.message));
  } finally {
    await f.close();
  }
});

test('链中深层节点含未知工作流时前置拦截，前置节点不产生半截重跑', { skip }, async () => {
  const f = await fixture();
  try {
    const a = await createTask(f.tasks, 'A');
    const b = await createTask(f.tasks, 'B');
    const c = await createTask(f.tasks, 'C');
    await f.tasks.bind(b, 1, [{ taskId: a, version: 1 }]);
    await f.tasks.bind(c, 1, [{ taskId: b, version: 1 }]);
    await f.pools[0].query("UPDATE tasks SET workflow='unknown.workflow.v1' WHERE id=$1", [c]);
    // 真实时序：先推进根版本，才能走到深层工作流的前置拦截。
    await f.tasks.replan(a, 1, single, previous => previous);

    await assert.rejects(f.rerun.recomputeDownstream(a, 1), /未登记自动重跑规则/);
    assert.equal((await f.tasks.snapshot(b)).task.version, 1, 'B 不得留下半截重跑版本');
    assert.equal((await f.tasks.snapshot(c)).task.version, 1);
  } finally {
    await f.close();
  }
});

// ---------------------------------------------------------------------------
// M7 Wave 1A：存储层不再 import 任何编排/本地方块，工作流定义由各领域模块在加载时
// 自注册到 `PgRerun`。这条用例锁住「两参构造 + 未注入 resolver 也能重跑内置工作流」
// 这条兼容性契约——服务装配与其它既有测试都依赖它。
// ---------------------------------------------------------------------------

test('内置工作流随模块加载自注册，两参构造的 PgRerun 无需注入即可重跑', { skip }, async () => {
  const f = await fixture();
  try {
    // `single` 是 `jsonlWorkflow()`，它的模块已在测试文件顶部加载。
    assert.ok(
      PgRerun.registeredRerunWorkflowKeys().includes('test.rerun-single.v1'),
      '加载 local/workflow.ts 后 jsonl 的工厂必须已登记',
    );
    // 装配侧未注入 resolver：`fixture()` 里就是 `new PgRerun(main, tasks)`。
    const a = await createTask(f.tasks, 'A');
    const b = await createTask(f.tasks, 'B');
    await f.tasks.bind(b, 1, [{ taskId: a, version: 1 }]);
    await f.tasks.replan(a, 1, single, previous => previous);
    const outcome = await f.rerun.recomputeDownstream(a, 1);
    assert.deepEqual(outcome.rerun.map(item => item.taskId), [b]);
    assert.equal(outcome.rerun[0].toVersion, 2);
  } finally {
    await f.close();
  }
});

test('ACP 短片的重跑护栏在存储层，任何装配方式都挡得住', { skip }, async () => {
  const f = await fixture();
  try {
    const mv: Workflow = {
      key: 'mv.excerpt.v1',
      steps: [
        { key: 'select', capability: 'mv.pick-range', needs: [] },
        { key: 'cut', capability: 'mv.local-cut', needs: ['select'] },
        { key: 'verify', capability: 'mv.verify-file', needs: ['select', 'cut'] },
      ],
      deliveryStep: 'verify',
    };
    const upstream = randomUUID();
    await f.tasks.submit(upstream, { title: 'ACP 上游', input: { targetSeconds: 30 } }, mv);
    const downstream = randomUUID();
    await f.tasks.submit(downstream, { title: 'ACP 下游', input: { targetSeconds: 30 } }, mv);
    await f.tasks.bind(downstream, 1, [{ taskId: upstream, version: 1 }]);
    await f.tasks.replan(upstream, 1, mv, previous => previous);

    // 即使显式注入一个「什么都返回」的解析器，存储层护栏也必须先挡住。
    const permissive = new PgRerun(f.pools[0]!, f.tasks, { resolveWorkflow: () => mv });
    await assert.rejects(
      permissive.recomputeDownstream(upstream, 1),
      error => error instanceof TaskConflict && /不支持自动重跑/.test(error.message),
    );
    assert.equal((await f.tasks.snapshot(downstream)).task.version, 1);
  } finally {
    await f.close();
  }
});
