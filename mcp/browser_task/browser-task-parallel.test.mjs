import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveEffectiveParallel, runReadReplicas, synthesizeReadReplicaResults } from './browser-task-parallel.mjs';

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

test('resolveEffectiveParallel defaults side-effect-free readonly tasks to 3-way merge and allows explicit opt-out', () => {
  assert.deepEqual(
    resolveEffectiveParallel({ mode: 'readonly', goal: 'Read status' }, undefined, {}),
    { instances: 3, strategy: 'merge', autoDefault: true },
  );
  // 写操作、前台、保留标签页、常驻会话、录屏、导览模式不自动并发
  assert.equal(resolveEffectiveParallel({ mode: 'readonly', operation: { id: 'op1' } }, undefined, {}), null);
  assert.equal(resolveEffectiveParallel({ mode: 'readonly', keepOpen: true }, undefined, {}), null);
  assert.equal(resolveEffectiveParallel({ mode: 'readonly', sessionId: 'tab_1234567890ab' }, undefined, {}), null);
  assert.equal(resolveEffectiveParallel({ mode: 'readonly', keepSession: true }, undefined, {}), null);
  assert.equal(resolveEffectiveParallel({ mode: 'readonly', sessionTtlMs: 600_000 }, undefined, {}), null);
  assert.equal(resolveEffectiveParallel({ mode: 'readonly', foreground: true }, undefined, {}), null);
  assert.equal(resolveEffectiveParallel({ mode: 'readonly', recordVideo: true }, undefined, {}), null);
  assert.equal(resolveEffectiveParallel({ mode: 'readonly', guideMode: 'copilot' }, undefined, {}), null);
  assert.equal(resolveEffectiveParallel({ mode: 'readonly', downloadDir: '/tmp/aap-downloads' }, undefined, {}), null);
  assert.equal(resolveEffectiveParallel({ mode: 'readonly', recordVideo: { enabled: false } }, undefined, {})?.instances, 3);
  assert.equal(resolveEffectiveParallel({ mode: 'auto' }, undefined, {}), null);
  // 显式传 instances: 1 或配置 defaultReadOnlyParallel: false 关闭默认三并发
  assert.equal(resolveEffectiveParallel({ mode: 'readonly' }, { instances: 1, strategy: 'merge' }, {}), null);
  assert.equal(resolveEffectiveParallel({ mode: 'readonly' }, undefined, { defaultReadOnlyParallel: false }), null);
  assert.deepEqual(
    resolveEffectiveParallel({ mode: 'readonly' }, undefined, { defaultReadOnlyParallel: 2 }),
    { instances: 2, strategy: 'merge', autoDefault: true },
  );
  // 配对 Chrome 路由下默认不把单只读任务裂变 3 副本，避免挤占同一 chrome.debugger 通道；
  // 显式传 parallel 或配置 defaultPairedReadOnlyParallel 仍可开启。
  assert.equal(resolveEffectiveParallel({ mode: 'readonly', goal: 'Read status' }, undefined, {}, { paired: true }), null);
  assert.deepEqual(
    resolveEffectiveParallel({ mode: 'readonly', goal: 'Read status' }, undefined, { defaultPairedReadOnlyParallel: 2 }, { paired: true }),
    { instances: 2, strategy: 'merge', autoDefault: true },
  );
  assert.deepEqual(
    resolveEffectiveParallel({ mode: 'readonly', goal: 'Read status' }, { instances: 3, strategy: 'race' }, {}, { paired: true }),
    { instances: 3, strategy: 'race' },
  );
});

test('merge strategy early-exits on majority consensus across 3 parallel lanes', async () => {
  const { calls, result } = start(3, 'merge');
  await Promise.resolve();
  assert.equal(calls.length, 3);
  calls[0].resolve(success({ title: 'Report', total: 42 }, 'https://example.test/a'));
  calls[2].resolve(success({ total: 42, title: 'Report' }, 'https://example.test/b'));
  const outcome = await result;
  assert.equal(outcome.synthesis.mode, 'consensus');
  assert.deepEqual(outcome.matchingReplicas, [1, 3]);
  assert.deepEqual(outcome.sources, ['https://example.test/a', 'https://example.test/b']);
  assert.equal(calls[1].signal.aborted, true);
  calls[1].resolve(incomplete);
});

test('merge strategy combines complementary fields across succeeded and partial lanes', async () => {
  const { calls, result } = start(3, 'merge');
  await Promise.resolve();
  // 赛道 1 完整成功但缺少 stock；赛道 2 部分成功拿到了 stock 与 rating；赛道 3 完整成功且与赛道 1 在 title 上达成共识
  calls[0].resolve(success({ title: 'Widget', price: 99, stock: 'N/A' }, 'https://example.test/p1'));
  calls[1].resolve({
    structuredContent: {
      completed: false,
      answer: { stock: 18, rating: 4.9 },
      sources: ['https://example.test/p2'],
    },
  });
  calls[2].resolve(success({ title: 'Widget', price: 99, sku: 'W-100' }, 'https://example.test/p3'));
  const outcome = await result;
  assert.equal(outcome.synthesis.mode, 'object_merge');
  assert.equal(outcome.synthesis.partialMerged, false);
  assert.deepEqual(outcome.winner.structuredContent.answer, {
    title: 'Widget',
    price: 99,
    stock: 18,
    sku: 'W-100',
    rating: 4.9,
  });
  assert.deepEqual([...outcome.sources].sort(), [
    'https://example.test/p1',
    'https://example.test/p2',
    'https://example.test/p3',
  ]);
});

test('merge strategy unions deduplicated items from array answers and salvages partial results when all lanes are partial', () => {
  const arrayOutcome = synthesizeReadReplicaResults([
    { id: 1, status: 'succeeded', elapsedMs: 1000, result: success([{ id: 1, name: 'A' }, { id: 2, name: 'B' }], 'https://a.test/') },
    { id: 2, status: 'succeeded', elapsedMs: 1200, result: success([{ id: 2, name: 'B' }, { id: 3, name: 'C' }], 'https://b.test/') },
    { id: 3, status: 'failed', elapsedMs: 1500, result: { isError: true, content: [{ type: 'text', text: 'timeout' }] } },
  ]);
  assert.equal(arrayOutcome.synthesis.mode, 'array_merge');
  assert.deepEqual(arrayOutcome.winner.structuredContent.answer, [
    { id: 1, name: 'A' },
    { id: 2, name: 'B' },
    { id: 3, name: 'C' },
  ]);
  assert.deepEqual(arrayOutcome.sources, ['https://a.test/', 'https://b.test/']);

  // 三条赛道都只完成了部分子任务时，组合各赛道已成功部分而非直接丢弃
  const partialOutcome = synthesizeReadReplicaResults([
    { id: 1, status: 'failed', elapsedMs: 800, result: { structuredContent: { completed: false, answer: { stepA: 'ok-a' }, sources: ['https://s1.test/'] } } },
    { id: 2, status: 'failed', elapsedMs: 900, result: { structuredContent: { completed: false, answer: { stepB: 'ok-b' }, sources: ['https://s2.test/'] } } },
    { id: 3, status: 'failed', elapsedMs: 1100, result: { isError: true, content: [{ type: 'text', text: 'network error' }] } },
  ]);
  assert.equal(partialOutcome.synthesis.mode, 'partial_object_merge');
  assert.equal(partialOutcome.synthesis.partialMerged, true);
  assert.equal(partialOutcome.winner.structuredContent.partialMerged, true);
  assert.equal(partialOutcome.winner.structuredContent.completed, false);
  assert.deepEqual(partialOutcome.winner.structuredContent.answer, { stepA: 'ok-a', stepB: 'ok-b' });
  assert.deepEqual(partialOutcome.sources, ['https://s1.test/', 'https://s2.test/']);
});
