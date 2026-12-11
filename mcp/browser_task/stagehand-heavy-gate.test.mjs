import assert from 'node:assert/strict';
import test from 'node:test';
import { createHeavyCommandGate, isHeavyExtensionOp, resolveHeavyConcurrency } from './stagehand-heavy-gate.mjs';

test('isHeavyExtensionOp classifies heavy vs light extension commands accurately', () => {
  assert.equal(isHeavyExtensionOp('open'), true);
  assert.equal(isHeavyExtensionOp('command', { method: 'Page.navigate' }), true);
  assert.equal(isHeavyExtensionOp('command', { method: 'Page.captureScreenshot' }), true);
  assert.equal(isHeavyExtensionOp('command', { method: 'Accessibility.getFullAXTree' }), true);
  assert.equal(isHeavyExtensionOp('command', { method: 'DOMSnapshot.captureSnapshot' }), true);

  assert.equal(isHeavyExtensionOp('close'), false);
  assert.equal(isHeavyExtensionOp('list_tabs'), false);
  assert.equal(isHeavyExtensionOp('command', { method: 'Runtime.evaluate' }), false);
  assert.equal(isHeavyExtensionOp('command', { method: 'Input.dispatchMouseEvent' }), false);
});

test('heavy command gate serializes heavy ops while letting light ops pass concurrently', async () => {
  const gate = createHeavyCommandGate({ maxConcurrent: 1 });
  const order = [];
  let releaseFirst;

  const first = gate.run('command', { method: 'Page.navigate' }, async () => {
    order.push('heavy1:start');
    await new Promise(resolve => { releaseFirst = resolve; });
    order.push('heavy1:end');
    return 'h1';
  });

  const second = gate.run('command', { method: 'Page.captureScreenshot' }, async waitMs => {
    order.push('heavy2:start');
    assert.ok(waitMs >= 0);
    return 'h2';
  });

  await Promise.resolve();
  // 轻命令不排队，必须在 heavy1 还没结束时就立刻完成
  const light = await gate.run('command', { method: 'Runtime.evaluate' }, async () => {
    order.push('light:done');
    return 'ok';
  });
  assert.equal(light, 'ok');
  assert.deepEqual(order, ['heavy1:start', 'light:done']);
  assert.equal(gate.stats().active, 1);
  assert.equal(gate.stats().queued, 1);

  releaseFirst();
  assert.deepEqual(await Promise.all([first, second]), ['h1', 'h2']);
  assert.deepEqual(order, ['heavy1:start', 'light:done', 'heavy1:end', 'heavy2:start']);
  assert.equal(gate.stats().active, 0);
  assert.equal(gate.stats().queued, 0);
  assert.equal(gate.stats().totalHeavy, 2);
  assert.equal(gate.stats().totalQueued, 1);
});

test('heavy command gate cleans up aborted waiters without leaking slots', async () => {
  const gate = createHeavyCommandGate({ maxConcurrent: 1 });
  let releaseFirst;
  const first = gate.run('open', {}, () => new Promise(resolve => { releaseFirst = resolve; }));

  const controller = new AbortController();
  const abortedWaiter = gate.run('command', { method: 'Page.navigate' }, async () => 'never', { signal: controller.signal });
  controller.abort(new Error('caller cancelled'));
  await assert.rejects(abortedWaiter, /caller cancelled/);
  assert.equal(gate.stats().queued, 0);

  releaseFirst('opened');
  assert.equal(await first, 'opened');
  assert.equal(gate.stats().active, 0);
});

test('resolveHeavyConcurrency parses valid bounds and respects optional fallback', () => {
  assert.equal(resolveHeavyConcurrency(undefined), 1);
  assert.equal(resolveHeavyConcurrency('0'), 1);
  assert.equal(resolveHeavyConcurrency('99'), 1);
  assert.equal(resolveHeavyConcurrency('2'), 2);
  assert.equal(resolveHeavyConcurrency(undefined, 2), 2);
  assert.equal(resolveHeavyConcurrency('3', 2), 3);
});

test('heavy command gate supports live setMaxConcurrent scaling and drains queued ops', async () => {
  const gate = createHeavyCommandGate({ maxConcurrent: 1 });
  let releaseFirst;
  let releaseSecond;
  let secondStarted = false;

  const first = gate.run('command', { method: 'Page.navigate' }, () => new Promise(resolve => { releaseFirst = resolve; }));
  const second = gate.run('command', { method: 'Page.captureScreenshot' }, () => {
    secondStarted = true;
    return new Promise(resolve => { releaseSecond = resolve; });
  });

  await Promise.resolve();
  assert.equal(secondStarted, false);
  assert.equal(gate.stats().queued, 1);

  assert.equal(gate.setMaxConcurrent(2), 2);
  await Promise.resolve();
  assert.equal(secondStarted, true);
  assert.equal(gate.stats().active, 2);
  assert.equal(gate.stats().queued, 0);

  releaseFirst('ok1');
  releaseSecond('ok2');
  assert.deepEqual(await Promise.all([first, second]), ['ok1', 'ok2']);
});
