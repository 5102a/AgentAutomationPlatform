import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserBatchSteps, runBrowserBatch } from './browser-batch.mjs';

const start = 'https://example.test/form';
const signal = () => AbortSignal.timeout(2_000);

test('batch accepts only bounded documented steps', () => {
  assert.equal(browserBatchSteps.safeParse([{ op: 'fill', selector: 'input', value: '' }]).success, true);
  for (const steps of [[], [{ op: 'eval', selector: 'input' }], [{ op: 'click', selector: 'a', value: 'x' }],
    Array.from({ length: 21 }, () => ({ op: 'read', selector: 'p' }))]) {
    assert.equal(browserBatchSteps.safeParse(steps).success, false);
  }
});

test('batch runs in order across navigation and waits for an exact read', async () => {
  let url = start;
  let readCount = 0;
  const calls = [];
  const page = {
    url: () => url,
    async evaluate(_fn, args) {
      const op = (args.step ?? args).op;
      calls.push(op);
      assert.equal(args.origin, 'https://example.test');
      if (op === 'click') {
        setTimeout(() => { url = 'https://example.test/review'; }, 10);
        return 'ok';
      }
      if (op === 'read') {
        assert.equal(url, 'https://example.test/review');
        readCount += 1;
        return readCount === 1 ? { status: 'missing' } : { status: 'ok', text: 'Verified' };
      }
      return { status: 'ok' };
    },
  };
  const result = await runBrowserBatch(page, [
    { op: 'fill', selector: 'input', value: 'x' }, { op: 'click', selector: 'button', waitForNavigation: true },
    { op: 'read', selector: 'output', text: 'Verified' },
  ], start, signal());
  assert.deepEqual(calls, ['fill', 'click', 'read', 'read']);
  assert.deepEqual(result, { url, steps: [{ op: 'fill' }, { op: 'click' }, { op: 'read', text: 'Verified' }] });
});

test('batch rejects ambiguous and cross-origin targets before dispatch', async () => {
  for (const status of ['ambiguous', 'outside']) {
    const page = { url: () => start, evaluate: async () => status };
    await assert.rejects(runBrowserBatch(page, [{ op: 'click', selector: 'button' }], start, signal()),
      error => /BATCH_TARGET_AMBIGUOUS|BATCH_ORIGIN_CHANGED/.test(error.message)
        && error.batch.completedSteps === 0 && error.batch.failedStep === 1 && error.batch.effect === 'not_dispatched');
  }
});

test('batch stops on an uncertain write and never dispatches later actions', async () => {
  const calls = [];
  const page = { url: () => start, async evaluate(_fn, args) {
    const op = (args.step ?? args).op;
    calls.push(op);
    if (op === 'click') throw Error('connection lost');
    return { status: 'ok' };
  } };
  await assert.rejects(runBrowserBatch(page, [
    { op: 'fill', selector: 'input', value: 'x' }, { op: 'click', selector: 'button' },
    { op: 'click', selector: '#confirm' },
  ], start, signal()), error => error.batch.completedSteps === 1 && error.batch.failedStep === 2
    && error.batch.effect === 'unknown' && error.dispatchUncertain);
  assert.deepEqual(calls, ['fill', 'click']);
});

test('batch deadline interrupts a pending read', async () => {
  const page = { url: () => start, evaluate: () => new Promise(() => {}) };
  const keepAlive = setTimeout(() => {}, 200);
  try {
    await assert.rejects(runBrowserBatch(page, [{ op: 'read', selector: 'output' }], start, AbortSignal.timeout(30)),
      error => /BATCH_TIMEOUT_OR_CANCELLED/.test(error.message) && error.batch.effect === 'not_dispatched');
  } finally {
    clearTimeout(keepAlive);
  }
});

test('an unsuccessful post-write read does not make the completed action unacknowledged', async () => {
  const page = { url: () => start, evaluate: async (_fn, { step }) =>
    ({ status: step.op === 'read' ? 'ambiguous' : 'ok' }) };
  await assert.rejects(runBrowserBatch(page, [
    { op: 'fill', selector: 'input', value: 'x' }, { op: 'read', selector: 'output' },
  ], start, signal()), error => error.batch.completedSteps === 1 && error.batch.failedStep === 2
    && error.batch.effect === 'unknown' && error.dispatchUncertain === false);
});

test('waiting for a missing option never leaves an unacknowledged write', async () => {
  const controller = new AbortController();
  const attempted = [];
  const page = {
    url: () => start,
    async evaluate(_fn, { step, probe }) {
      attempted.push([step.selector, probe]);
      if (step.selector === '#first') return { status: 'ok' };
      if (!probe) return { status: 'missing' };
      controller.abort();
      return new Promise(() => {});
    },
  };

  await assert.rejects(runBrowserBatch(page, [
    { op: 'fill', selector: '#first', value: 'x' },
    { op: 'select', selector: '#options', value: 'value' },
  ], start, controller.signal), error => error.batch.completedSteps === 1
    && error.batch.failedStep === 2 && !error.dispatchUncertain);
  assert.deepEqual(attempted, [['#first', false], ['#options', false], ['#options', true]]);
});

test('a control becoming ready causes one dispatch after the read-only probe', async () => {
  const attempted = [];
  const page = {
    url: () => start,
    async evaluate(_fn, { probe }) {
      attempted.push(probe);
      return { status: attempted.length === 1 ? 'missing' : 'ok' };
    },
  };

  const result = await runBrowserBatch(page, [
    { op: 'select', selector: '#options', value: 'value' },
  ], start, signal());
  assert.deepEqual(attempted, [false, true, false]);
  assert.deepEqual(result.steps, [{ op: 'select' }]);
});
