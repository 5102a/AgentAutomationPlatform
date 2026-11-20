import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planSteps, work, type WorkQueue } from '@aap/core';
import { chooseRange } from '../src/mv/source.ts';

test('plans have separately addressable steps and reject forward or cyclic dependencies', () => {
  const steps = planSteps([
    { key: 'data', capability: 'select', needs: [] },
    { key: 'clip', capability: 'render', needs: ['data'] },
    { key: 'qc', capability: 'verify', needs: ['data', 'clip'] },
  ]);
  assert.deepEqual(steps[2].upstreams, [steps[0].id, steps[1].id]);
  assert.throws(() => planSteps([
    { key: 'a', capability: 'select', needs: ['b'] },
    { key: 'b', capability: 'render', needs: ['a'] },
  ]), /尚未定义/);
});

test('a new target can change the selected whole-verse range', () => {
  const ranges = [
    { id: 'invalid', start: 0, end: 8, lineCount: 1 },
    { id: 'first', start: 40.083, end: 67.85, lineCount: 4 },
    { id: 'second', start: 133.5, end: 154.267, lineCount: 3 },
  ];
  assert.equal(chooseRange(ranges, 30).id, 'first');
  assert.equal(chooseRange(ranges, 21).id, 'second');
  assert.throws(() => chooseRange(ranges.slice(0, 1), 30), /没有/);
});

test('a Worker uses the injected execution backend and records its identity', async () => {
  const stop = new AbortController();
  const claim = { taskId: 'task', stepId: 'step', key: 'run', capability: 'fixture.echo',
    version: 2, attempt: 1, input: { message: 'hello' }, upstreams: {} };
  const queue: WorkQueue = {
    async claim(lease, backendId) {
      assert.ok(lease > 0);
      assert.equal(backendId, 'test-backend');
      return claim;
    },
    async renew() { return true; },
    async finish(job, result) {
      assert.equal(job, claim);
      assert.deepEqual(result, { output: { message: 'hello' } });
      stop.abort();
      return true;
    },
  };
  await work(queue, {
    id: 'test-backend',
    async execute(job, signal) {
      assert.equal(job, claim);
      signal.throwIfAborted();
      return job.input;
    },
  }, stop.signal);
});
