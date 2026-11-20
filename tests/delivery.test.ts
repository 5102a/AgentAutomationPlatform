import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { localBackend, planSteps, type Claim, type JsonObject } from '@aap/core';
import { artifactFile, artifactName } from '../src/artifacts.ts';
import { clipInput, jsonlInput } from '../src/contracts.ts';
import { jsonlCapabilities, jsonlWorkflow, parseJsonLines } from '../src/local/workflow.ts';
import { mvWorkflow } from '../src/mv/workflow.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks, type Workflow } from '../src/postgres/tasks.ts';
import { runTask } from './support/local-run.ts';
import { Check } from 'typebox/value';

const url = process.env.AAP_TEST_DATABASE_URL;
const directory = () => mkdtemp(join(tmpdir(), 'aap-delivery-'));

function claimOf(workflow: Workflow, key: string, input: JsonObject, stepId: string,
  upstreams: Claim['upstreams'] = {}): Claim {
  const step = planSteps(workflow.steps).find(item => item.key === key);
  assert.ok(step);
  return {
    taskId: randomUUID(), stepId, key: step.key, capability: step.capability,
    version: 1, attempt: 1, input, upstreams,
  };
}

test('非 ACP 汇总只接受 JSON 对象行并拒绝超量或非字符串输入', () => {
  assert.equal(Check(clipInput, { targetSeconds: 30 }), true);
  assert.equal(Check(jsonlInput, { lines: ['{"a":1}', '{"b":2}'] }), true);
  assert.equal(Check(jsonlInput, { lines: ['[1,2]'] }), true);
  assert.equal(Check(jsonlInput, { lines: [] }), false);
  assert.equal(Check(jsonlInput, { lines: [1] }), false);
  assert.equal(Check(jsonlInput, { lines: ['{"a":1}'], extra: true }), false);
  assert.throws(() => parseJsonLines({ lines: ['[1,2]'] }), /JSON 对象/);
  assert.throws(() => parseJsonLines({ lines: ['"text"'] }), /JSON 对象/);
  assert.throws(() => parseJsonLines({ lines: ['{bad}'] }), /无法解析/);
  assert.throws(() => parseJsonLines({ lines: ['  '] }), /空行/);
  assert.throws(() => parseJsonLines({ lines: Array.from({ length: 201 }, () => '{}') }), /1 至 200/);
  assert.throws(() => parseJsonLines({ lines: [`{"a":"${'x'.repeat(1100)}"}`] }), /1024/);
  const parsed = parseJsonLines({ lines: ['{"b":1,"a":2}', ' {"a":3} '] });
  assert.equal(parsed.count, 2);
  assert.deepEqual(parsed.fields, { b: 1, a: 2 });
});

test('ACP 与非 ACP 工作流共用步骤规划但领域产物不同', () => {
  assert.deepEqual(mvWorkflow().steps.map(step => step.capability),
    ['mv.pick-range', 'mv.local-cut', 'mv.verify-file']);
  assert.deepEqual(jsonlWorkflow().steps.map(step => step.capability),
    ['local.parse-jsonl', 'local.write-summary', 'local.verify-summary']);
  const id = randomUUID();
  assert.equal(artifactName(id), `${id}.mp4`);
  assert.equal(artifactName(id, 'json'), `${id}.json`);
});

test('本地汇总稳定生成可读 JSON，并按内容幂等且拒绝覆盖不同文件', async () => {
  const dir = await directory();
  try {
    const backend = localBackend(jsonlCapabilities(dir));
    const input = { lines: ['{"b":1,"a":2}', '{"a":3}'] };
    const parse = await backend.execute(claimOf(jsonlWorkflow(), 'parse', input, randomUUID()),
      AbortSignal.timeout(5000));
    assert.equal(parse.count, 2);
    assert.deepEqual(parse.fields, { a: 2, b: 1 });
    const writeId = randomUUID();
    const upstreams = { parse: { stepId: randomUUID(), output: parse } };
    const write = await backend.execute(claimOf(jsonlWorkflow(), 'summarize', input, writeId, upstreams),
      AbortSignal.timeout(5000));
    assert.equal(write.artifactId, writeId);
    assert.equal(await readFile(join(dir, artifactName(writeId, 'json')), 'utf8'),
      `${JSON.stringify({ schema: 'jsonl-summary-v1', count: 2, fields: { a: 2, b: 1 },
        inputSha256: parse.inputSha256 }, null, 2)}\n`);
    // Replaying the same step reuses the identical bytes.
    const replay = await backend.execute(claimOf(jsonlWorkflow(), 'summarize', input, writeId, upstreams),
      AbortSignal.timeout(5000));
    assert.equal(replay.sha256, write.sha256);
    // A different input cannot overwrite the already written artifact.
    const other = { lines: ['{"a":1}'] };
    const otherParse = await backend.execute(claimOf(jsonlWorkflow(), 'parse', other, randomUUID()),
      AbortSignal.timeout(5000));
    await assert.rejects(backend.execute(claimOf(jsonlWorkflow(), 'summarize', other, writeId,
      { parse: { stepId: randomUUID(), output: otherParse } }), AbortSignal.timeout(5000)), /内容不同/);
    // Verification only accepts the frozen receipt and the exact bytes.
    const verified = await backend.execute(claimOf(jsonlWorkflow(), 'verify', input, randomUUID(),
      { ...upstreams, summarize: { stepId: writeId, output: write } }), AbortSignal.timeout(5000));
    assert.equal(verified.sha256, write.sha256);
    await writeFile(join(dir, artifactName(writeId, 'json')), 'tampered');
    await assert.rejects(backend.execute(claimOf(jsonlWorkflow(), 'verify', input, randomUUID(),
      { ...upstreams, summarize: { stepId: writeId, output: write } }), AbortSignal.timeout(5000)), /不一致/);
    assert.equal(await artifactFile(dir, writeId).then(file => file?.extension), 'json');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('旧 .mp4 产物仍按原路径路由', async () => {
  const dir = await directory();
  try {
    const id = randomUUID();
    await writeFile(join(dir, artifactName(id)), 'video');
    assert.deepEqual(await artifactFile(dir, id).then(file => file && [file.name, file.extension]),
      [`${id}.mp4`, 'mp4']);
    assert.equal(await artifactFile(dir, randomUUID()), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('两类工作流共用持久任务、幂等派单、验收回执与重启恢复', {
  skip: !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const schema = `aap_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const restartedPool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const tasks = new PgTasks(pool);
  const dir = await directory();
  try {
    await migrate(pool);
    const mv = mvWorkflow();
    const summary = jsonlWorkflow();
    const capabilities = jsonlCapabilities(dir);
    const mvId = randomUUID();
    const summaryId = randomUUID();
    const mvInput = { targetSeconds: 30, sourceRef: 'f'.repeat(64) };
    const summaryInput = { lines: ['{"a":1}', '{"a":2,"b":3}'] };
    assert.equal((await tasks.submit(mvId, { title: 'ACP 短片', input: mvInput }, mv)).created, true);
    assert.equal((await tasks.submit(mvId, { title: 'ACP 短片', input: mvInput }, mv)).created, false);
    await assert.rejects(tasks.submit(mvId, { title: 'ACP 短片', input: { targetSeconds: 21 } }, mv), /另一组输入/);
    assert.equal((await tasks.submit(summaryId, { title: '汇总', input: summaryInput }, summary)).created, true);

    // ACP keeps its existing steps and media receipts.
    const selection = await tasks.claim(4000);
    assert.ok(selection && selection.taskId === mvId && selection.key === 'select');
    await tasks.finish(selection, { output: { selected: 'range', sourceSha256: 'f'.repeat(64) } });
    for (const artifactId of [randomUUID(), randomUUID()]) {
      const claim = await tasks.claim(4000);
      assert.ok(claim && claim.taskId === mvId);
      await tasks.finish(claim, { output: { artifactId, sha256: 'a'.repeat(64) } });
    }
    // The non-ACP task runs the real domain capabilities through the same queue.
    await runTask(tasks, summaryId, summary, summaryInput, capabilities);
    const delivery = (await tasks.snapshot(summaryId)).delivery;
    assert.ok(delivery);
    assert.equal(await artifactFile(dir, (await tasks.artifact(summaryId, 1))!.artifactId)
      .then(file => file?.extension), 'json');

    const restarted = new PgTasks(restartedPool);
    assert.equal((await restarted.snapshot(mvId)).task.status, 'review');
    assert.equal((await restarted.snapshot(summaryId)).task.status, 'review');
    assert.equal(await restarted.decide(summaryId,
      { version: 1, sha256: delivery.sha256, decision: 'accept' }), 'delivered');
    assert.equal(await restarted.claim(4000), null);
  } finally {
    await Promise.all([pool.end(), restartedPool.end()]);
    await rm(dir, { recursive: true, force: true });
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
});
