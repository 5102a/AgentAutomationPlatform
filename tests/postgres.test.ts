import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../src/postgres/migrate.ts';
import { createApi } from '../src/server/http.ts';
import { ABORTED_STEP_ERROR, PgTasks, TaskConflict, type Workflow } from '../src/postgres/tasks.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const workflow: Workflow = {
  key: 'test.v1',
  steps: [
    { key: 'select', capability: 'test.select', needs: [] },
    { key: 'cut', capability: 'test.cut', needs: ['select'] },
    { key: 'verify', capability: 'test.verify', needs: ['select', 'cut'] },
  ],
  deliveryStep: 'verify',
};

test('cross-task dependencies wait for delivered upstream versions and reject cycles', {
  skip: !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const schema = `aap_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const opened: pg.Pool[] = [];
  const connect = () => {
    const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    opened.push(pool);
    return new PgTasks(pool);
  };
  const close = async () => {
    const pools = opened.splice(0);
    await Promise.all(pools.map(pool => pool.end()));
  };
  const downstream = connect();
  const worker = connect();
  const single: Workflow = {
    key: 'test.single.v1',
    steps: [{ key: 'work', capability: 'test.work', needs: [] }],
    deliveryStep: 'work',
  };
  try {
    await migrate(downstream.pool);
    const upstream = randomUUID();
    const child = randomUUID();
    await downstream.submit(upstream, { title: 'Upstream', input: {} }, single);
    await downstream.submit(child, { title: 'Downstream', input: {} }, single);
    await downstream.bind(child, 1, [{ taskId: upstream, version: 1 }]);
    assert.deepEqual(await downstream.dependencies(child, 1), [{ taskId: upstream, version: 1 }]);

    const upstreamJob = await worker.claim(4000);
    assert.ok(upstreamJob);
    assert.equal(upstreamJob.taskId, upstream);
    const sha = 'b'.repeat(64);
    assert.equal(await worker.finish(upstreamJob, { output: { artifactId: randomUUID(), sha256: sha } }), true);
    // Upstream is review, not formally delivered: the downstream must not preempt it.
    assert.equal(await worker.claim(4000), null);

    // Replanning the not-yet-delivered upstream creates version 2; the old
    // version-1 binding must not be mistaken for the new upstream version.
    assert.equal(await downstream.replan(upstream, 1, single, () => ({ revised: true })), 2);
    const revision = await worker.claim(4000);
    assert.ok(revision);
    assert.equal(revision.taskId, upstream);
    assert.equal(revision.version, 2);
    const revisedSha = 'd'.repeat(64);
    await worker.finish(revision, { output: { artifactId: randomUUID(), sha256: revisedSha } });
    assert.equal(await worker.decide(upstream, { version: 2, sha256: revisedSha, decision: 'accept' }), 'delivered');
    // The child still binds upstream version 1, so it remains blocked.
    assert.equal(await worker.claim(4000), null);

    // Rebinding to the delivered version releases the downstream task.
    await downstream.bind(child, 1, [{ taskId: upstream, version: 2 }]);
    const downstreamJob = await worker.claim(4000);
    assert.ok(downstreamJob);
    assert.equal(downstreamJob.taskId, child);
    assert.equal(await worker.finish(downstreamJob, { output: { artifactId: randomUUID(), sha256: 'c'.repeat(64) } }), true);

    // Concurrent reverse edges must serialise: exactly one topology update wins.
    const left = randomUUID();
    const right = randomUUID();
    await downstream.submit(left, { title: 'Left', input: {} }, single);
    await downstream.submit(right, { title: 'Right', input: {} }, single);
    const outcomes = await Promise.allSettled([
      downstream.bind(left, 1, [{ taskId: right, version: 1 }]),
      worker.bind(right, 1, [{ taskId: left, version: 1 }]),
    ]);
    assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
    const failures = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
    assert.equal(failures.length, 1);
    assert.ok(failures[0].reason instanceof TaskConflict);
  } finally {
    await close();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
});

test('delegation receipts survive reconnects and stale parent leases cannot delegate', {
  skip: !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const schema = `aap_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const opened: pg.Pool[] = [];
  const connect = () => {
    const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    opened.push(pool);
    return new PgTasks(pool);
  };
  const close = async () => {
    const pools = opened.splice(0);
    await Promise.all(pools.map(pool => pool.end()));
  };
  const one = connect();
  const two = connect();
  const single: Workflow = {
    key: 'test.single.v1',
    steps: [{ key: 'work', capability: 'test.work', needs: [] }],
    deliveryStep: 'work',
  };
  try {
    await migrate(one.pool);
    const parent = randomUUID();
    await one.submit(parent, { title: 'Parent', input: {} }, single);
    const claimed = await one.claim(4000);
    assert.ok(claimed);
    assert.equal(claimed.taskId, parent);

    const request = { key: 'delegate-1', title: 'Child', input: { n: 1 } };
    const [first, replay] = await Promise.all([
      one.delegate(claimed, request, single),
      two.delegate(claimed, request, single),
    ]);
    assert.equal([first, replay].filter(result => result.created).length, 1);
    assert.equal(first.id, replay.id);
    await assert.rejects(two.delegate(claimed, { ...request, input: { n: 2 } }, single), TaskConflict);
    assert.equal((await one.delegations(parent)).length, 1);

    // Recycle the parent lease: the old attempt may no longer delegate.
    await one.pool.query(
      "UPDATE steps SET lease_until=clock_timestamp() - interval '1 second' WHERE id=$1", [claimed.stepId]);
    const recovered = await two.claim(4000);
    assert.ok(recovered);
    assert.equal(recovered.stepId, claimed.stepId);
    assert.equal(recovered.attempt, 2);
    await assert.rejects(one.delegate(claimed, { key: 'delegate-stale', title: 'Stale', input: {} }, single), TaskConflict);
    const second = await two.delegate(recovered, { key: 'delegate-2', title: 'Second child', input: {} }, single);
    assert.equal(second.created, true);
    assert.equal(await two.finish(recovered, { output: { artifactId: randomUUID(), sha256: 'a'.repeat(64) } }), true);

    // Reopen the database connection: receipts and links remain queryable.
    await close();
    const reopened = connect();
    const links = await reopened.delegations(parent);
    assert.deepEqual(links.map(link => link.key), ['delegate-1', 'delegate-2']);
    assert.equal(links[0].childTaskId, first.id);
    assert.equal(links[1].childTaskId, second.id);

    const childJob = await reopened.claim(4000);
    assert.ok(childJob);
    assert.ok(childJob.taskId === first.id || childJob.taskId === second.id);
    const sha = 'f'.repeat(64);
    assert.equal(await reopened.finish(childJob, { output: { artifactId: randomUUID(), sha256: sha } }), true);
    assert.equal(await reopened.decide(childJob.taskId, { version: 1, sha256: sha, decision: 'accept' }), 'delivered');
    const child = await reopened.snapshot(childJob.taskId);
    assert.equal(child.task.status, 'delivered');
    assert.ok(child.events.some(item => item.kind === 'task.submitted'));
  } finally {
    await close();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
});

test('two workers preserve task versions, lease fencing and immutable acceptance on PostgreSQL', {
  skip: !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const schema = `aap_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const a = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const b = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const one = new PgTasks(a);
  const two = new PgTasks(b);
  try {
    await Promise.all([migrate(a), migrate(b)]);
    const first = randomUUID();
    const second = randomUUID();
    const submit = { title: 'First run', input: { rowLimit: 10 } };
    const both = await Promise.all([one.submit(first, submit, workflow), two.submit(first, submit, workflow)]);
    assert.equal(both.filter(result => result.created).length, 1);
    await assert.rejects(two.submit(first, { ...submit, input: { rowLimit: 20 } }, workflow), TaskConflict);
    await one.submit(second, { title: 'Parallel run', input: { query: 'count' } }, workflow);

    const jobs = await Promise.all([one.claim(1500), two.claim(1500)]);
    if (jobs.filter(job => job === null).length === 1) {
      // The competing SELECT can keep the pre-commit snapshot and lose the step
      // UPDATE race after the other claim commits; one extra claim recovers it.
      jobs[jobs[0] ? 1 : 0] = jobs[0] ? await two.claim(4000) : await one.claim(4000);
    }
    const initial = jobs.find(job => job?.taskId === first);
    const concurrent = jobs.find(job => job?.taskId === second);
    assert.ok(initial && concurrent);
    assert.notEqual(initial.taskId, concurrent.taskId);
    assert.notEqual(initial.stepId, concurrent.stepId);
    assert.equal(initial.key, 'select');
    assert.equal(await one.claim(1000), null);
    await two.finish(concurrent, { error: 'test task ends' });
    await a.query("UPDATE steps SET lease_until=clock_timestamp() - interval '1 second' WHERE id=$1", [initial.stepId]);

    const recovered = await two.claim(4000);
    assert.ok(recovered);
    assert.equal(recovered.stepId, initial.stepId);
    assert.equal(recovered.attempt, 2);
    assert.equal(await one.renew(initial, 3000), false);
    assert.equal(await one.finish(initial, { output: { selected: 'obsolete' } }), false);
    assert.equal(await two.finish(recovered, { output: { selected: 'current' } }), true);

    const cutting = await one.claim(4000);
    assert.ok(cutting);
    assert.equal(cutting.key, 'cut');
    assert.equal(cutting.upstreams.select.output.selected, 'current');
    await two.replan(first, 1, workflow, previous => ({ ...previous, rowLimit: 4 }));
    assert.equal(await one.finish(cutting, { output: { sha256: 'superseded' } }), false);

    const selection = await two.claim(4000);
    assert.ok(selection);
    assert.equal(selection.version, 2);
    assert.equal(selection.input.rowLimit, 4);
    await two.finish(selection, { output: { selected: 'second plan' } });
    const cut = await two.claim(4000);
    assert.ok(cut);
    const sha256 = 'f'.repeat(64);
    await two.finish(cut, { output: { artifactId: cut.stepId, sha256 } });
    const verify = await two.claim(4000);
    assert.ok(verify);
    assert.equal(verify.upstreams.cut.stepId, cut.stepId);
    assert.equal(verify.upstreams.select.output.selected, 'second plan');
    await two.finish(verify, { output: { artifactId: cut.stepId, sha256 } });

    const snapshot = await one.snapshot(first);
    assert.equal(snapshot.task.status, 'review');
    assert.equal(snapshot.delivery?.sha256, sha256);
    assert.equal(snapshot.events.filter(event => event.kind === 'step.late_receipt').length, 2);
    assert.deepEqual(snapshot.events.map(event => event.seq), Array.from({ length: snapshot.cursor }, (_, i) => i + 1));
    await assert.rejects(one.decide(first, { version: 1, sha256, decision: 'accept' }), TaskConflict);
    await assert.rejects(one.decide(first, { version: 2, sha256: 'a'.repeat(64), decision: 'accept' }), TaskConflict);
    assert.equal(await one.decide(first, { version: 2, sha256, decision: 'accept' }), 'delivered');
    assert.equal(await two.decide(first, { version: 2, sha256, decision: 'accept' }), 'delivered');
    assert.equal((await one.snapshot(first)).events.filter(event => event.kind === 'task.decided').length, 1);
    assert.equal(await one.claim(4000), null);
  } finally {
    await Promise.all([a.end(), b.end()]);
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
});

test('a failed step aborts remaining siblings so the task converges', {
  skip: !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const schema = `aap_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const a = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const b = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const one = new PgTasks(a);
  const two = new PgTasks(b);
  // fan 之后 left/right 同时可领取，二者都 done 之后才是交付步骤 verify。
  const parallel: Workflow = {
    key: 'test.parallel.v1',
    steps: [
      { key: 'fan', capability: 'test.fan', needs: [] },
      { key: 'left', capability: 'test.left', needs: ['fan'] },
      { key: 'right', capability: 'test.right', needs: ['fan'] },
      { key: 'verify', capability: 'test.verify', needs: ['left', 'right'] },
    ],
    deliveryStep: 'verify',
  };
  try {
    await migrate(a);
    const id = randomUUID();
    await one.submit(id, { title: 'Parallel branches', input: {} }, parallel);

    const fan = await one.claim(4000);
    assert.ok(fan);
    assert.equal(fan.key, 'fan');
    assert.equal(await one.finish(fan, { output: { shared: true } }), true);

    const left = await one.claim(4000);
    const right = await two.claim(4000);
    assert.ok(left && right);
    assert.deepEqual([left.key, right.key].sort(), ['left', 'right']);
    assert.notEqual(left.stepId, right.stepId);

    assert.equal(await one.finish(left, { error: 'boom' }), true);

    const failed = await one.snapshot(id);
    assert.equal(failed.task.status, 'failed');
    const queue = failed.steps.filter(step => step.version === 1);
    const sibling = queue.find(step => step.id === right.stepId);
    assert.ok(sibling);
    assert.equal(sibling.status, 'failed');
    assert.equal(sibling.error, ABORTED_STEP_ERROR);
    // 未领取的交付步骤同样被收敛，否则会永久停在 queued。
    const verify = queue.find(step => step.key === 'verify');
    assert.ok(verify);
    assert.equal(verify.status, 'failed');
    assert.equal(verify.error, ABORTED_STEP_ERROR);

    const aborted = failed.events.filter(item => item.kind === 'steps.aborted');
    assert.equal(aborted.length, 1);
    assert.equal(aborted[0].data.failedStep, left.key);
    assert.equal(aborted[0].data.stepId, left.stepId);
    const listed = (aborted[0].data.steps as { id: string; key: string }[]);
    assert.equal(listed.length, 2);
    assert.deepEqual(listed.map(step => step.key).sort(), ['right', 'verify']);
    assert.deepEqual(listed.map(step => step.id).sort(), [right.stepId, verify.id].sort());

    // 兄弟步骤的租约已被终止清空：迟到回执只记录，不翻回任何状态。
    assert.equal(await two.finish(right, { output: { artifactId: right.stepId, sha256: 'a'.repeat(64) } }), false);
    const after = await one.snapshot(id);
    assert.equal(after.events.filter(item => item.kind === 'step.late_receipt').length, 1);
    assert.equal(after.steps.find(step => step.id === right.stepId)?.status, 'failed');
    assert.equal(after.task.status, 'failed');
  } finally {
    await Promise.all([a.end(), b.end()]);
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
});

test('retirement closes only retired in-flight work, preserves receipts and rolls back if any lease is live', {
  skip: !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const schema = `aap_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const tasks = new PgTasks(pool);
  const retired = { ...workflow, key: 'local.llm-tournament.v1' };
  const submit = async (flow: Workflow, id = randomUUID()) => {
    await tasks.submit(id, { title: flow.key, input: {} }, flow);
    return id;
  };
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await migrate(pool);
    const approved = await submit({ ...retired, steps: [retired.steps[0]!], deliveryStep: 'select' });
    const approvedClaim = await tasks.claim(60_000);
    assert.ok(approvedClaim);
    assert.equal(approvedClaim.taskId, approved);
    const receipt = { artifactId: randomUUID(), sha256: 'a'.repeat(64) };
    assert.equal(await tasks.finish(approvedClaim, { output: receipt }), true);
    await tasks.decide(approved, { decision: 'accept', version: 1, sha256: receipt.sha256 });

    const running = await submit(retired, 'ffffffff-ffff-4fff-afff-ffffffffffff');
    const select = await tasks.claim(60_000);
    assert.ok(select);
    assert.equal(select.taskId, running);
    assert.equal(await tasks.finish(select, { output: { checkpoint: 'keep' } }), true);
    const runningClaim = await tasks.claim(60_000);
    assert.ok(runningClaim);
    assert.equal(runningClaim.taskId, running);

    const queued = await submit(retired, '00000000-0000-4000-a000-000000000001');
    const other = await submit(workflow);
    await assert.rejects(tasks.retireWorkflowTasks([retired.key]), /有效租约/);
    assert.equal((await tasks.snapshot(queued)).task.status, 'queued');
    assert.equal((await tasks.snapshot(running)).task.status, 'running');

    await pool.query("UPDATE steps SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [runningClaim.stepId]);
    assert.deepEqual(await tasks.retireWorkflowTasks([retired.key]), [queued, running]);
    assert.deepEqual(await tasks.retireWorkflowTasks([retired.key]), []);
    assert.equal(await tasks.finish(runningClaim, { output: { late: true } }), false);
    const closed = await tasks.snapshot(running);
    assert.equal(closed.task.status, 'failed');
    assert.deepEqual(closed.steps.map(step => step.status), ['done', 'failed', 'failed']);
    assert.deepEqual(closed.steps[0]!.output, { checkpoint: 'keep' });
    assert.match(closed.steps[1]!.error ?? '', /已退役/);
    assert.equal(closed.events.filter(event => event.kind === 'step.failed' && event.data.workflowRetired === true).length, 1);
    assert.equal((await tasks.snapshot(approved)).task.status, 'delivered');
    assert.equal((await tasks.snapshot(other)).task.status, 'queued');
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});

test('task-ID prefix route finds historical tasks beyond the recent-list limit', {
  skip: !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const schema = `aap_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const tasks = new PgTasks(pool);
  const older = 'fedcba98-1234-4567-89ab-0123456789ab';
  const other = 'fedcba98-1234-4567-89ac-0123456789ab';
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await migrate(pool);
    const single = { ...workflow, steps: [workflow.steps[0]!], deliveryStep: 'select' };
    await tasks.submit(older, { title: 'old task', input: {} }, single);
    await tasks.submit(other, { title: 'colliding old task', input: {} }, single);
    await pool.query("UPDATE tasks SET updated_at='2000-01-01' WHERE id IN ($1,$2)", [older, other]);
    for (let i = 0; i < 100; i++) {
      await tasks.submit(`00000000-0000-4000-a000-${String(i).padStart(12, '0')}`, { title: 'recent', input: {} }, single);
    }
    assert.equal((await tasks.list()).some(task => task.id === older), false);
    const app = await createApi(tasks, null, { port: 8786, artifactDir: process.cwd() });
    try {
      const query = (prefix: string) => app.inject({
        method: 'GET', url: `/api/v1/tasks/by-prefix/${prefix}`, headers: { host: '127.0.0.1:8786' },
      });
      assert.deepEqual((await query('FEDCBA98-1234-4567-89AB')).json(), [{ id: older, title: 'old task' }]);
      assert.deepEqual((await query('fedcba98')).json().map((item: { id: string }) => item.id), [older, other]);
      assert.deepEqual((await query('dead')).json(), []);
      assert.equal((await query('x%25')).statusCode, 400);
    } finally {
      await app.close();
    }
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});

test('cancelTask supersedes in-flight work, keeps late receipts out, and is idempotent', {
  skip: !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const schema = `aap_cancel_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const tasks = new PgTasks(pool);
  const single: Workflow = {
    key: 'test.cancel.v1',
    steps: [{ key: 'work', capability: 'test.cancel.work', needs: [] }],
    deliveryStep: 'work',
  };
  try {
    await migrate(pool);

    // 1. 在途持租任务被取消：步骤转 superseded、租约清空，迟到的 finish 只能记 late_receipt。
    const runningId = randomUUID();
    await tasks.submit(runningId, { title: 'in flight', input: {} }, single);
    const claim = await tasks.claim(60_000);
    assert.ok(claim);
    assert.equal(claim.taskId, runningId);

    const cancelled = await tasks.cancelTask(runningId, ' 竞速落败 ');
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.alreadyCancelled, false);
    assert.equal(cancelled.status, 'rejected');
    assert.deepEqual(cancelled.supersededStepIds, [claim.stepId]);

    // 迟到回执被拒绝，任务绝不因此重新前进
    assert.equal(await tasks.finish(claim, { output: { artifactId: randomUUID(), sha256: 'd'.repeat(64) } }), false);
    // 已取消步骤不可续租，也不可再被领取
    assert.equal(await tasks.renew(claim, 60_000), false);
    assert.equal(await tasks.claim(60_000), null);

    const afterCancel = await tasks.snapshot(runningId);
    assert.equal(afterCancel.task.status, 'rejected');
    assert.equal(afterCancel.steps[0]?.status, 'superseded');
    assert.ok(afterCancel.events.some(event => event.kind === 'step.late_receipt'));
    assert.equal(afterCancel.events.some(event => event.kind === 'task.delivered'), false);
    const cancelledEvent = afterCancel.events.find(event => event.kind === 'task.cancelled');
    assert.ok(cancelledEvent, '必须追加 task.cancelled 事件');
    assert.equal(cancelledEvent.data.previousStatus, 'running');
    assert.equal(cancelledEvent.data.reason, '竞速落败');

    // 2. 幂等重放：已 rejected 不再写事件、不再改步骤
    const replay = await tasks.cancelTask(runningId);
    assert.equal(replay.cancelled, false);
    assert.equal(replay.alreadyCancelled, true);
    assert.deepEqual(replay.supersededStepIds, []);
    assert.equal(replay.eventSeq, afterCancel.cursor);
    assert.deepEqual(
      (await tasks.snapshot(runningId)).events.filter(event => event.kind === 'task.cancelled').length,
      1,
    );

    // 3. review 状态可取消，且步骤全为 done 时没有 superseded
    const reviewId = randomUUID();
    await tasks.submit(reviewId, { title: 'pending review', input: {} }, single);
    const reviewClaim = await tasks.claim(60_000);
    assert.ok(reviewClaim);
    await tasks.finish(reviewClaim, { output: { artifactId: randomUUID(), sha256: 'e'.repeat(64) } });
    assert.equal((await tasks.snapshot(reviewId)).task.status, 'review');
    const reviewCancel = await tasks.cancelTask(reviewId);
    assert.equal(reviewCancel.cancelled, true);
    assert.deepEqual(reviewCancel.supersededStepIds, []);

    // 4. 终态一律冲突：delivered 不可取消
    const deliveredId = randomUUID();
    await tasks.submit(deliveredId, { title: 'accepted', input: {} }, single);
    const deliveredClaim = await tasks.claim(60_000);
    assert.ok(deliveredClaim);
    assert.equal(deliveredClaim.taskId, deliveredId);
    await tasks.finish(deliveredClaim, { output: { artifactId: randomUUID(), sha256: 'f'.repeat(64) } });
    await tasks.decide(deliveredId, { version: 1, sha256: 'f'.repeat(64), decision: 'accept' });
    await assert.rejects(() => tasks.cancelTask(deliveredId), TaskConflict);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
