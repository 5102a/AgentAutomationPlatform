import assert from 'node:assert/strict';
import test from 'node:test';
import { runReadReplicas } from './browser-task-parallel.mjs';

const success = (answer, source = 'https://example.test/') => ({
  structuredContent: { completed: true, answer, sources: [source] },
});
const incomplete = { structuredContent: { completed: false, answer: 'No evidence' } };
const start = (instances, strategy) => {
  const calls = [];
  const result = runReadReplicas({
    instances, strategy, signal: new AbortController().signal,
    run: signal => new Promise(resolve => calls.push({ resolve, signal })),
  });
  return { calls, result };
};

test('race ignores incomplete answers and cancels the unfinished worker', async () => {
  const { calls, result } = start(3, 'race');
  await Promise.resolve();
  calls[0].resolve(incomplete);
  calls[1].resolve(success('Result'));
  const outcome = await result;
  assert.equal(outcome.winner.structuredContent.answer, 'Result');
  assert.deepEqual(outcome.reports.map(report => report.status), ['failed', 'succeeded', 'cancelled']);
  assert.equal(calls[2].signal.aborted, true);
  calls[2].resolve(incomplete);
});

test('verify requires a strict majority and combines matching sources', async () => {
  const { calls, result } = start(3, 'verify');
  await Promise.resolve();
  calls[0].resolve(success({ code: 'ABC  123', count: 2 }));
  calls[1].resolve(success({ code: 'ABC 999', count: 2 }));
  calls[2].resolve(success({ count: 2, code: 'ABC 123' }, 'https://example.test/detail'));
  const outcome = await result;
  assert.deepEqual(outcome.matchingReplicas, [1, 3]);
  assert.deepEqual(outcome.sources, ['https://example.test/', 'https://example.test/detail']);
});

test('verify returns disagreements without selecting a winner', async () => {
  const { calls, result } = start(2, 'verify');
  await Promise.resolve();
  calls[0].resolve(success('One'));
  calls[1].resolve(success('Two'));
  const outcome = await result;
  assert.equal(outcome.winner, undefined);
  assert.deepEqual(outcome.reports.map(report => report.answer), ['One', 'Two']);
});

test('auto returns immediately on a fast result and skips the pending copies', async () => {
  const { calls, result } = start(3, 'auto');
  await Promise.resolve();
  assert.equal(calls.length, 1);
  calls[0].resolve(success('Fast'));
  const outcome = await result;
  assert.deepEqual(outcome.reports.map(r => r.status), ['succeeded', 'skipped', 'skipped']);
});

test('auto delays another replica while a running replica keeps making progress', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const result = runReadReplicas({
    instances: 3, strategy: 'auto', signal: new AbortController().signal,
    run: (signal, progress) => new Promise(resolve => calls.push({ signal, progress, resolve })),
  });

  await Promise.resolve();
  t.mock.timers.tick(3400);
  calls[0].progress();
  t.mock.timers.tick(6400);
  await Promise.resolve();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(100);
  await Promise.resolve();
  assert.equal(calls.length, 2);
  calls[1].resolve(success('Backup'));
  const outcome = await result;
  assert.deepEqual(outcome.reports.map(r => r.trigger), ['initial', 'stall', undefined]);
  assert.deepEqual(outcome.reports.map(r => r.status), ['cancelled', 'succeeded', 'skipped']);
  assert.equal(calls[0].signal.aborted, true);
  calls[0].resolve(incomplete);
});

test('auto starts a backup immediately after a failed read', async () => {
  let runs = 0;
  const outcome = await runReadReplicas({
    instances: 3, strategy: 'auto', signal: new AbortController().signal,
    run: async () => ++runs === 1 ? incomplete : success('Recovered'),
  });
  assert.deepEqual(outcome.reports.map(r => r.trigger), ['initial', 'failure', undefined]);
  assert.deepEqual(outcome.reports.map(r => r.status), ['failed', 'succeeded', 'skipped']);
});

test('cancellation returns without waiting for a stalled replica', async () => {
  const controller = new AbortController();
  let worker;
  const outcome = runReadReplicas({
    instances: 3, strategy: 'auto', signal: controller.signal,
    run: signal => new Promise(resolve => { worker = { signal, resolve }; }),
  });
  await Promise.resolve();
  controller.abort();
  const result = await outcome;
  assert.equal(result.winner, undefined);
  assert.equal(worker.signal.aborted, true);
  assert.deepEqual(result.reports.map(r => r.status), ['cancelled', 'skipped', 'skipped']);
  worker.resolve(incomplete);
});

test('auto uses an early transient signal for one backup and avoids duplicating the live backup', async () => {
  const calls = [];
  const result = runReadReplicas({
    instances: 3, strategy: 'auto', signal: new AbortController().signal,
    run: (signal, progress) => new Promise(resolve => calls.push({ signal, progress, resolve })),
  });
  await Promise.resolve();
  calls[0].progress('transient-http');
  await Promise.resolve();
  assert.equal(calls.length, 2);
  calls[0].resolve(incomplete);
  calls[1].resolve(success('Recovered'));
  const outcome = await result;
  assert.deepEqual(outcome.reports.map(r => r.trigger), ['initial', 'transient-http', undefined]);
  assert.deepEqual(outcome.reports.map(r => r.status), ['failed', 'succeeded', 'skipped']);
});
