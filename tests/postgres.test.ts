import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks, TaskConflict, type Workflow } from '../src/postgres/tasks.ts';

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
    const initial = jobs.find(job => job?.taskId === first);
    const concurrent = jobs.find(job => job?.taskId === second);
    assert.ok(initial && concurrent);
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
