import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openStateKernel } from '../shared/state-kernel.mjs';
import { failedBrowserTask, runBrowserTaskWithinDeadline, runCheckedBrowserTask } from './browser-task-execution.mjs';
import { browserFailure, readBrowserTrace, readOperationStatus } from './browser-task-recovery.mjs';

const input = { actions: [{ op: 'fill', id: '0-12', value: 'test-private-value' }] };
const aborted = failedBrowserTask(browserFailure('TASK_TIMEOUT', 'browser', 'Timed out', 'agent', 'Inspect.'));
const success = { content: [{ type: 'text', text: 'done' }], structuredContent: { answer: 'done' } };

test('protected writes reconcile with their original lane and actual profile, preserving the old implicit lock', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-recovery-test-'));
  const probes = [];
  const site = createServer((req, res) => {
    probes.push([req.method, req.headers['x-test-lane'], req.headers.accept, req.headers.cookie]);
    if (req.url === '/redirect') return res.writeHead(307, { location: '/status' }).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      operationId: 'lane-write', state: 'applied',
    }));
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    site.close();
    site.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  });
  await once(site, 'listening');
  const startUrl = 'http://127.0.0.1:' + site.address().port;
  const operation = { id: 'lane-write', statusUrl: startUrl + '/status' };
  const signal = new AbortController().signal;
  const legacy = { goal: 'Submit once', startUrl };
  const selectedSession = { name: 'test', profileDirectoryName: 'Profile 2' };
  const laneHeaders = { 'x-test-lane': 'example-routing-value' };
  const args = { ...legacy, operation, selectedSession, laneHeaders };
  const run = (args, task) => runCheckedBrowserTask(root, task, args, signal);
  const lost = async (_trace, guard) => {
    await guard.callTool('run', input, async () => aborted);
    return aborted;
  };
  assert.equal((await run(args, lost)).structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  const unexpected = () => assert.fail('Recovery must not open or dispatch another task');
  for (const change of [
    { laneHeaders: { 'x-test-lane': 'other' } },
    { laneHeaders: undefined },
    { selectedSession: { ...selectedSession, profileDirectoryName: 'Profile 3' } },
  ]) {
    assert.equal((await run({ ...args, ...change }, unexpected)).structuredContent.error.code, 'OPERATION_ID_CONFLICT');
  }
  assert.deepEqual(probes, []);
  assert.equal((await run(args, unexpected)).structuredContent.effect, 'applied');
  assert.deepEqual(probes, [['GET', 'example-routing-value', 'application/json', undefined]]);
  assert.equal((await readOperationStatus({ ...operation, statusUrl: startUrl + '/redirect' }, signal, laneHeaders)).state, 'unknown');
  // 重定向被 redirect:'error' 拒绝，表现为不可达，因此会按"瞬时失败"重试两次（默认 retries=2），
  // 共 3 次请求；这是刻意的：网络层抖动不该直接升级人工。
  assert.equal(probes.length, 4);

  const firstLost = (await run(legacy, lost)).structuredContent;
  assert.equal(firstLost.error.code, 'RECONCILIATION_REQUIRED');
  assert.match(firstLost.operationId, /^browser_implicit:[a-f0-9]{24}$/);
  assert.equal(firstLost.effect, 'unknown');
  const implicit = await run({ ...legacy, selectedSession, laneHeaders }, unexpected);
  assert.equal(implicit.structuredContent.operationId, firstLost.operationId);
  const { listBrowserTraces } = await import('./browser-task-recovery.mjs');
  const row = (await listBrowserTraces(root)).find(row => row.traceId === firstLost.traceId);
  assert.equal(row.operationId, firstLost.operationId);
  assert.equal(row.reason, 'AUTHORITATIVE_STATUS_REQUIRED');
  assert.equal(row.effect, 'unknown');
  assert.equal(JSON.stringify(row).includes(legacy.goal), false);
  assert.equal(implicit.structuredContent.error.reason, 'AUTHORITATIVE_STATUS_REQUIRED');
  const kernel = openStateKernel({ env: { AAP_DATA_DIR: root } });
  try {
    const opRecord = kernel.getOperation('lane-write');
    assert.ok(opRecord);
    assert.equal(opRecord.state, 'applied');
    assert.doesNotMatch(JSON.stringify(opRecord), /example-routing-value/);
  } finally {
    kernel.close();
  }
});

test('scoped lanes bind recovery to the same prefixes and scope status request headers', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-scoped-recovery-'));
  const probes = [];
  const site = createServer((req, res) => {
    probes.push([req.url, req.headers['x-test-lane']]);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      operationId: req.url.split('/').at(-1), state: 'applied',
    }));
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    site.close();
    site.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  });
  await once(site, 'listening');
  const origin = 'http://127.0.0.1:' + site.address().port;
  for (const [id, statusPath] of [['inside', '/allowed/inside'], ['outside', '/other/outside']]) {
    const args = {
      goal: 'Submit once', startUrl: origin + '/allowed/',
      operation: { id, statusUrl: origin + statusPath },
      laneHeaders: { 'x-test-lane': 'scoped' }, laneUrlPrefixes: [origin + '/allowed/'],
      selectedSession: { name: 'test', profileDirectoryName: 'Profile 2' },
    };
    const run = (taskArgs, task) => runCheckedBrowserTask(root, task, taskArgs, new AbortController().signal);
    const result = await run(args, async (_trace, guard) => {
      await guard.callTool('run', input, async () => aborted);
      return aborted;
    });
    assert.equal(result.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
    const unexpected = () => assert.fail('Recovery must not dispatch another task');
    const conflict = await run({ ...args, laneUrlPrefixes: [origin + '/other/'] }, unexpected);
    assert.equal(conflict.structuredContent.error.code, 'OPERATION_ID_CONFLICT');
    assert.equal((await run(args, unexpected)).structuredContent.effect, 'applied');
  }
  assert.deepEqual(probes, [['/allowed/inside', 'scoped'], ['/other/outside', undefined]]);
});

test('lost receipt blocks writes until a read-only, matching final status is available', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-recovery-test-'));
  let state = 'unknown';
  let confirmations = 0;
  const methods = [];
  const site = createServer((req, res) => {
    methods.push(req.method);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ operationId: 'order-123', state }));
  });
  site.listen(0, '127.0.0.1');
  t.after(async () => {
    site.close();
    site.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  });
  await once(site, 'listening');
  const origin = 'http://127.0.0.1:' + site.address().port;
  const args = {
    goal: 'Submit order 123',
    startUrl: origin + '/orders/123',
    operation: { id: 'order-123', statusUrl: origin + '/status' },
  };
  const call = run => runCheckedBrowserTask(root, run, args, new AbortController().signal);
  const first = await call(async (_trace, guard) => {
    await guard.callTool('run', input, async () => {
      const k = openStateKernel({ env: { AAP_DATA_DIR: root } });
      try {
        const rec = k.getOperation('order-123');
        assert.equal(rec?.state, 'dispatching');
        assert.doesNotMatch(JSON.stringify(rec), /test-private-value/);
      } finally {
        k.close();
      }
      confirmations++;
      return { isError: true, content: [{ type: 'text', text: 'No response after dispatch' }] };
    });
    assert.equal((await guard.callTool('run', input, () => assert.fail('Early write replay'))).isError, true);
    return aborted;
  });
  assert.equal(first.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(first.structuredContent.error.recovery.mode, 'agent');
  const trace = await readBrowserTrace(root, first.structuredContent.traceId);
  assert.ok(trace.some(event => event.actions?.[0]?.id === '0-12'));
  assert.doesNotMatch(JSON.stringify(trace), /test-private-value/);

  const unknown = await call(() => assert.fail('The site has not settled the prior attempt'));
  assert.equal(unknown.structuredContent.error.reason, 'STATUS_NOT_FINAL');
  assert.equal(confirmations, 1);

  state = 'not_applied';
  const retry = await call(async (_trace, guard) => {
    await guard.callTool('run', input, async () => {
      confirmations++;
      state = 'applied';
      return success;
    });
    return success;
  });
  assert.equal(retry.structuredContent.effect, 'applied');
  assert.deepEqual(methods, ['GET', 'GET', 'GET']);
  assert.equal(confirmations, 2);
  assert.equal((await call(() => assert.fail('Applied writes cannot replay'))).structuredContent.effect, 'applied');
});

test('concurrent retries are excluded; a stale reference rejected before dispatch is recoverable', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-recovery-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const args = { goal: 'Update record A', startUrl: 'https://example.test/record' };
  const call = run => runCheckedBrowserTask(root, run, args, new AbortController().signal);
  const active = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = call(async (_trace, guard) => {
    active.resolve();
    await release.promise;
    await guard.callTool('run', input, async () => ({
      isError: true, content: [{ type: 'text', text: 'TARGET_IDENTITY_CHANGED (0 actions dispatched): stale' }],
    }));
    assert.equal(guard.dispatched(), false);
    return failedBrowserTask(guard.lastError());
  });
  try {
    await active.promise;
    const concurrent = await call(() => assert.fail('Concurrent writer started'));
    assert.equal(concurrent.structuredContent.error.code, 'OPERATION_BUSY');
  } finally {
    release.resolve();
    await first;
  }
  assert.equal((await first).structuredContent.error.code, 'TARGET_IDENTITY_CHANGED');
  assert.equal((await call(async () => success)).isError, undefined);
});

test('protected batches fail before dispatch and the next action checks authoritative status', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-recovery-test-'));
  let writes = 0;
  let reads = 0;
  const site = createServer((req, res) => {
    assert.equal(req.method, 'GET');
    reads++;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ operationId: 'single', state: 'applied' }));
  });
  site.listen(0, '127.0.0.1');
  t.after(async () => {
    site.close();
    site.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  });
  await once(site, 'listening');
  const origin = 'http://127.0.0.1:' + site.address().port;
  const args = { goal: 'Save once', startUrl: origin, operation: { id: 'single', statusUrl: origin } };
  const result = await runCheckedBrowserTask(root, async (_trace, guard) => {
    const activate = { op: 'click', id: '0-12' };
    const dispatched = () => { writes++; return success; };
    const duplicate = await guard.callTool('run', { actions: [activate, activate] }, dispatched);
    assert.equal(duplicate.structuredContent.error.code, 'WRITE_BATCH_REQUIRES_SINGLE_ACTION');
    assert.equal(guard.dispatched(), false);
    assert.equal(writes, 0);
    await guard.callTool('run', { actions: [activate] }, dispatched);
    const later = await guard.callTool('run', { actions: [activate] }, dispatched);
    assert.match(later.content[0].text, /OPERATION_ALREADY_APPLIED/);
    return success;
  }, args, new AbortController().signal);
  assert.equal(result.structuredContent.effect, 'applied');
  assert.equal(writes, 1);
  assert.equal(reads, 1);
});

test('deadline returns while cleanup still owns the write lock', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-recovery-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const args = { goal: 'Confirm once', startUrl: 'https://example.test/form' };
  const signal = new AbortController();
  const called = Promise.withResolvers();
  const close = Promise.withResolvers();
  const runs = runBrowserTaskWithinDeadline(root, async (_trace, guard) => {
    await guard.callTool('run', input, async () => success);
    called.resolve();
    await close.promise;
    return { ...aborted, structuredContent: { ...aborted.structuredContent, tabCleanup: { status: 'closed' } } };
  }, args, signal.signal, { budgetMs: 5000 });
  try {
    await called.promise;
    signal.abort();
    const first = await runs;
    assert.equal(first.structuredContent.error.effect, 'unknown');
    assert.equal(first.structuredContent.tabCleanup.status, 'pending');
    const busy = await runCheckedBrowserTask(root, () => assert.fail('Cleanup still owns the lock'), args, new AbortController().signal);
    assert.equal(busy.structuredContent.error.code, 'OPERATION_BUSY');
    assert.equal(busy.structuredContent.error.previousTraceId, first.structuredContent.traceId);
  } finally {
    close.resolve();
    for (let i = 0; i < 100; i++) {
      const leaseFiles = await readdir(path.join(root, 'leases')).catch(() => []);
      if (!leaseFiles.some(file => file.endsWith('.lease.json'))) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  const blocked = await runCheckedBrowserTask(root, () => assert.fail('No authoritative result'), args, new AbortController().signal);
  assert.equal(blocked.structuredContent.error.reason, 'AUTHORITATIVE_STATUS_REQUIRED');
});

test('unverified cleanup allows positive reconciliation but still blocks replay on a negative result', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-recovery-test-'));
  let state = 'not_applied';
  const site = createServer((req, res) => {
    assert.equal(req.method, 'GET');
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ operationId: 'cleanup', state }));
  });
  site.listen(0, '127.0.0.1');
  t.after(async () => {
    site.close();
    site.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  });
  await once(site, 'listening');
  const origin = 'http://127.0.0.1:' + site.address().port;
  const args = { goal: 'Save once', startUrl: origin, operation: { id: 'cleanup', statusUrl: origin } };
  const call = run => runCheckedBrowserTask(root, run, args, new AbortController().signal);
  const first = await call(async (_trace, guard) => {
    await guard.callTool('run', input, async () => success);
    return { ...aborted, structuredContent: { ...aborted.structuredContent, tabCleanup: { status: 'unverified' } } };
  });
  assert.equal(first.structuredContent.error.reason, 'CLEANUP_NOT_CONFIRMED');
  const again = await call(() => assert.fail('The previous browser may still write'));
  assert.equal(again.structuredContent.error.reason, 'CLEANUP_NOT_CONFIRMED');
  state = 'applied';
  const applied = await call(() => assert.fail('Positive proof needs no writer'));
  assert.equal(applied.structuredContent.effect, 'applied');
});

test('readonly mode without declared operation runs concurrently without OPERATION_BUSY lock contention', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-readonly-conc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const args = { goal: 'Read dashboard summary', startUrl: 'https://example.com/dash', mode: 'readonly' };
  const started = [];
  const gate = Promise.withResolvers();
  const makeRun = id => async () => {
    started.push(id);
    if (started.length === 2) gate.resolve();
    await gate.promise;
    return { structuredContent: { answer: 'ok-' + id }, content: [{ type: 'text', text: 'ok-' + id }] };
  };
  const [r1, r2] = await Promise.all([
    runCheckedBrowserTask(root, makeRun(1), args, new AbortController().signal),
    runCheckedBrowserTask(root, makeRun(2), args, new AbortController().signal),
  ]);
  assert.equal(r1.isError, undefined);
  assert.equal(r2.isError, undefined);
  assert.equal(started.length, 2);
});

test('appendBrowserTraceIndex and listBrowserTraces support unified trace indexing and filtering', async () => {
  const { appendBrowserTraceIndex, listBrowserTraces } = await import('./browser-task-recovery.mjs');
  const root = await mkdtemp(path.join(tmpdir(), 'aap-trace-index-'));
  await appendBrowserTraceIndex(root, { traceId: 't-1', tool: 'browser_extract', ok: true, elapsedMs: 210 });
  await appendBrowserTraceIndex(root, { traceId: 't-2', tool: 'browser_inspect', ok: false, elapsedMs: 420, errorCode: 'BROWSER_INSPECT_FAILED' });
  await appendBrowserTraceIndex(root, { traceId: 't-3', tool: 'browser_task', ok: true, elapsedMs: 8500, modelRequests: 3 });

  const all = await listBrowserTraces(root, { limit: 10 });
  assert.deepEqual(all.map(x => x.traceId), ['t-3', 't-2', 't-1']);

  const failedOnly = await listBrowserTraces(root, { onlyFailed: true });
  assert.deepEqual(failedOnly.map(x => x.traceId), ['t-2']);

  const extractOnly = await listBrowserTraces(root, { tool: 'browser_extract' });
  assert.deepEqual(extractOnly.map(x => x.traceId), ['t-1']);
});

test('readonly guard allows navigation press keys without write misclassification while blocking mutating actions', async t => {
  const { isMutatingAction } = await import('./browser-task-guard.mjs');
  for (const safe of [
    { op: 'scroll', id: '0-1', deltaX: 0, deltaY: 300 },
    { op: 'hover', id: '0-2' },
    { op: 'press', id: '0-3', key: 'Escape' },
    { op: 'press', id: '0-3', key: 'PageDown' },
    { op: 'press', id: '0-3', key: 'ArrowDown' },
    { op: 'press', id: '0-3', key: 'Shift+Tab' },
  ]) {
    assert.equal(isMutatingAction(safe), false);
  }
  for (const mutating of [
    { op: 'click', id: '0-4' },
    { op: 'fill', id: '0-5', value: 'hello' },
    { op: 'press', id: '0-6', key: 'Enter' },
    { op: 'press', id: '0-6', key: ' ' },
    { op: 'press', id: '0-6', key: 'Control+v' },
  ]) {
    assert.equal(isMutatingAction(mutating), true);
  }

  const root = await mkdtemp(path.join(tmpdir(), 'aap-readonly-nav-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = await runCheckedBrowserTask(root, async (_trace, guard) => {
    const navRes = await guard.callTool('run', {
      actions: [
        { op: 'press', id: '0-1', key: 'Escape' },
        { op: 'press', id: '0-1', key: 'PageDown' },
      ],
    }, async () => success);
    assert.equal(navRes.isError, undefined);
    assert.equal(guard.dispatched(), false);

    const enterRes = await guard.callTool('run', {
      actions: [{ op: 'press', id: '0-1', key: 'Enter' }],
    }, () => assert.fail('Enter must be blocked in readonly mode'));
    assert.equal(enterRes.isError, true);
    assert.match(enterRes.content[0].text, /READ_ONLY_MODE/);
    assert.match(enterRes.content[0].text, /mode="auto"/);
    return success;
  }, { goal: 'Inspect paginated list', startUrl: 'https://example.com/list', mode: 'readonly' }, new AbortController().signal);
  assert.equal(result.isError, undefined);
});

test('runCheckedBrowserTask guarantees fallback trace indexing, stamps version metadata, and resets dispatching on pre-dispatch reject', async t => {
  const { configureBrowserTraceMeta, listBrowserTraces, readBrowserTrace } = await import('./browser-task-recovery.mjs');
  configureBrowserTraceMeta({ component: 'aap_browser_use', componentVersion: '1.4.30', extensionVersion: '1.2.6' });
  const root = await mkdtemp(path.join(tmpdir(), 'aap-fallback-idx-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Pre-dispatch rejected write must reset ledger to not_dispatched AND guarantee fallback index entry
  const res1 = await runCheckedBrowserTask(root, async (_trace, guard) => {
    const rejected = await guard.callTool('run', {
      actions: [{ op: 'click', id: '0-1' }],
    }, async () => ({
      isError: true,
      content: [{ type: 'text', text: 'PRE_DISPATCH_REJECTED (0 actions dispatched): Provide exactly one of url or actions.' }],
    }));
    assert.equal(rejected.isError, true);
    assert.equal(guard.dispatched(), false);
    return { isError: true, structuredContent: { error: { code: 'BROWSER_TOOL_FAILED', message: 'pre-dispatch' } }, content: [{ type: 'text', text: 'err' }] };
  }, { goal: 'Pre-dispatch reject test', startUrl: 'https://example.com/form' }, new AbortController().signal);
  assert.equal(res1.isError, true);

  // Follow-up run with identical goal must NOT trigger RECONCILIATION_REQUIRED (no zombie dispatching!)
  const res2 = await runCheckedBrowserTask(root, async () => success, {
    goal: 'Pre-dispatch reject test', startUrl: 'https://example.com/form',
  }, new AbortController().signal);
  assert.equal(res2.isError, undefined);

  // Both traces must be present in index.jsonl with version metadata
  const indexed = await listBrowserTraces(root, { limit: 10 });
  assert.equal(indexed.length, 2);
  assert.equal(indexed[0].componentVersion, '1.4.30');
  assert.equal(indexed[0].platform, process.platform);
  const events = await readBrowserTrace(root, indexed[0].traceId);
  assert.equal(events[0].event, 'trace_started');
  assert.equal(events[0].componentVersion, '1.4.30');
});

test('copilot guideMode without operation runs unlocked and enforces readOnlyMode guard', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-copilot-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = await runCheckedBrowserTask(root, async (_trace, guard) => {
    const blocked = await guard.callTool('run', {
      actions: [{ op: 'click', id: '0-9' }],
    }, () => assert.fail('Copilot mode must not click directly'));
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /READ_ONLY_MODE/);
    return success;
  }, { goal: 'Guide user to click submit', startUrl: 'https://example.com/form', guideMode: 'copilot' }, new AbortController().signal);
  assert.equal(result.isError, undefined);
});

test('confirmed implicit applied blocks replay and returns the original ledger ID', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-implicit-applied-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const args = { goal: 'Submit', startUrl: 'https://example.test/form' };
  const run = task => runCheckedBrowserTask(root, task, args, new AbortController().signal);
  const first = await run(async (_trace, guard) => {
    await guard.callTool('run', input, async () => aborted);
    return aborted;
  });
  const { operationId } = first.structuredContent;
  const kernel = openStateKernel({ env: { AAP_DATA_DIR: root } });
  try {
    kernel.transitionOperation(operationId, { state: 'applied', effect: 'applied' });
    assert.equal(kernel.getOperation(operationId).state, 'applied');
  } finally { kernel.close(); }
  let calls = 0;
  const next = await run(() => { calls++; return aborted; });
  assert.equal(calls, 0);
  assert.equal(next.structuredContent.operationId, operationId);
  assert.equal(next.structuredContent.reconciled, true);
  assert.equal(next.structuredContent.effect, 'applied');
});

test('implicit returned can run again and does not claim a business effect', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-implicit-returned-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const args = { goal: 'Fill', startUrl: 'https://example.test/form' };
  let calls = 0;
  const run = () => runCheckedBrowserTask(root, async (_trace, guard) => {
    calls++;
    await guard.callTool('run', input, async () => ({ content: [{ type: 'text', text: 'Filled' }] }));
    return { structuredContent: { answer: 'Filled' }, content: [] };
  }, args, new AbortController().signal);
  const first = await run();
  const next = await run();
  assert.equal(calls, 2);
  assert.match(first.structuredContent.operationId, /^browser_implicit:/);
  assert.equal(next.structuredContent.operationId, first.structuredContent.operationId);
  assert.equal(next.structuredContent.effect, undefined);
});

test('resumed write with lost observation accepts only positive authoritative evidence, never another dispatch', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-resumed-'));
  const methods = [];
  let state = 'not_applied';
  let operationId;
  const site = createServer((req, res) => {
    methods.push(req.method);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ operationId, state }));
  });
  site.listen(0, '127.0.0.1');
  t.after(async () => { site.close(); site.closeAllConnections(); await rm(root, { recursive: true, force: true }); });
  await once(site, 'listening');
  const startUrl = 'http://127.0.0.1:' + site.address().port;
  for (const outcome of ['applied', 'unknown', 'not_applied']) {
    operationId = 'receipt-' + outcome;
    state = 'not_applied';
    let writes = 0;
    const execute = () => runCheckedBrowserTask(root, async (_trace, guard) => {
      await guard.callTool('run', input, async () => {
        if (++writes === 2) state = outcome;
        return { isError: true, content: [{ type: 'text', text: 'Post-action observation lost' }] };
      });
      return failedBrowserTask(browserFailure('BROWSER_EXECUTION_FAILED', 'agent', 'Observation lost', 'agent', 'Inspect.'), undefined, { tabCleanup: { status: 'closed' } });
    }, { goal: 'Test operation', startUrl, operation: { id: operationId, statusUrl: startUrl + '/status' } }, new AbortController().signal);
    methods.length = 0;
    assert.equal((await execute()).structuredContent.error.code, 'RECONCILIATION_REQUIRED');
    assert.deepEqual(methods, []);
    const second = (await execute()).structuredContent;
    if (outcome === 'applied') assert.equal(second.effect, 'applied');
    else assert.equal(second.error.code, 'RECONCILIATION_REQUIRED');
    assert.deepEqual(methods, ['GET', 'GET']);
    assert.equal(writes, 2);
    const k = openStateKernel({ env: { AAP_DATA_DIR: root } });
    try { assert.equal(k.getOperation(operationId).effect, outcome === 'applied' ? 'applied' : 'unknown'); }
    finally { k.close(); }
  }
});
