import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const clientModule = './stagehand-native-client.mjs';
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === clientModule && context.parentURL?.endsWith('/stagehand-paired-browser.mjs')) {
      const source = 'export async function connectStagehandNative(config) { return config.testSession; }';
      return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { capturePairedScreenshot, createStagehandPairedBrowser } = await import('./stagehand-paired-browser.mjs');
hooks.deregister();

async function pairedTools(t, { screenshotDir, capture, navigation, allowBatch = false, evaluateBatch, calls = [], renderResult } = {}) {
  const origin = 'http://127.0.0.1:9753';
  const location = { href: origin + '/' };
  const dom = {
    location,
    document: {
      body: { innerText: 'Visible button' },
      querySelector(selector) {
        if (selector === '[') throw new SyntaxError('Invalid selector');
        return { visibility: selector === '#hidden' ? 'hidden' : 'visible', getBoundingClientRect: () => ({ width: 30, height: 20 }) };
      },
    },
    getComputedStyle: el => ({ visibility: el.visibility }),
  };
  const page = {
    goto: async url => {
      location.href = navigation?.redirect && url.endsWith('/next') ? navigation.redirect : url;
      return { status: 200 };
    },
    waitForLoadState: async state => { navigation?.loadStates.push(state); },
    url: () => location.href,
    evaluate: async (expression, input) => {
      if (typeof expression === 'string') return { currentUrl: location.href, readyState: 'complete', hasMainContent: true };
      calls.push({ name: expression.name, input });
      if (navigation && input === '/html/body/a') return origin + '/next';
      if (evaluateBatch && (expression.name === 'inspectOrSet' || input?.op === 'click')) return evaluateBatch(expression, input);
      if (expression.name === 'renderAnnotationsInPage') return renderResult ?? [{ label: 'Fixture target' }];
      if (['browserTargetIdentity', 'clearGuideInPage', 'clearAnnotationsInPage'].includes(expression.name)) return {};
      return runInNewContext('(' + expression + ')(input)', { ...dom, input });
    },
    snapshot: async () => navigation && location.href === origin + '/'
      ? { xpathMap: { '0-1': '/html/body/a' }, urlMap: { '0-1': origin + '/next' }, formattedTree: '[0-1] link Next page' }
      : { xpathMap: {}, urlMap: {}, formattedTree: '[0-1] button Visible button' },
    sendCDP: capture,
    screenshot: async ({ type }) => Buffer.from((await capture('Page.captureScreenshot', { format: type })).data, 'base64'),
  };
  const task = createStagehandPairedBrowser({
    origins: [origin], startUrl: location.href, screenshotDir, allowBatch,
    testSession: { page, finish: async () => ({ status: 'closed' }) },
  }, AbortSignal.timeout(5_000));
  const client = new Client({ name: 'paired-tools-test', version: '1.0.0' });
  const [clientPort, serverPort] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await task.finish(true); await client.close(); await task.server.close(); });
  await task.server.connect(serverPort);
  await client.connect(clientPort);
  const call = (name, args) => client.callTool({ name, arguments: args });
  call.task = task;
  return call;
}

test('paired wait rejects empty or invalid conditions and waits for a visible element', async t => {
  const call = await pairedTools(t);
  const empty = await call('run', { wait: {} });
  assert.equal(empty.isError, true);
  assert.match(empty.content[0].text, /Provide at least one/);
  const bad = await call('run', { wait: { selector: '[' } });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /INVALID_WAIT_SELECTOR/);
  const hidden = await call('run', { wait: { selector: '#hidden', timeoutMs: 500 } });
  assert.equal(hidden.isError, true);
  assert.match(hidden.content[0].text, /WAIT_TIMEOUT/);
  const visible = await call('run', { wait: { selector: '#visible', text: 'Visible button' } });
  assert.equal(visible.isError, undefined);
  assert.match(visible.content[0].text, /Wait condition satisfied/);
});

test('paired screenshot reports a saved PNG even when the inline preview fails', async t => {
  const screenshotDir = await mkdtemp(path.join(tmpdir(), 'aap-paired-tools-'));
  t.after(() => rm(screenshotDir, { recursive: true, force: true }));
  const png = Buffer.alloc(230_000, 123);
  const captures = [];
  const call = await pairedTools(t, { screenshotDir, capture: async (_method, { format, optimizeForSpeed }) => {
    captures.push({ format, optimizeForSpeed });
    return { data: png.toString('base64') };
  } });
  const result = await call('screenshot', { save: true, fullPage: true });
  assert.equal(result.isError, undefined);
  const receipt = JSON.parse(result.content[0].text);
  assert.equal(receipt.previewUnavailable, true);
  assert.deepEqual(await readFile(receipt.saved), png);
  assert.deepEqual(captures, [{ format: 'png', optimizeForSpeed: true }]);
  assert.equal(result.content.length, 1);
});

test('paired screenshot does not attach an oversized inline preview', async t => {
  const encoded = Buffer.alloc(230_000).toString('base64');
  const call = await pairedTools(t, { capture: async () => ({ data: encoded }) });
  const result = await call('screenshot', { clip: { x: 0, y: 0, width: 50, height: 50 } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /INLINE_SCREENSHOT_TOO_LARGE/);
  assert.equal(result.content.some(item => item.type === 'image'), false);
});

test('paired full-page screenshot reuses the small PNG for its preview', async t => {
  const screenshotDir = await mkdtemp(path.join(tmpdir(), 'aap-paired-tools-'));
  t.after(() => rm(screenshotDir, { recursive: true, force: true }));
  const formats = [];
  const call = await pairedTools(t, { screenshotDir, capture: async (_method, { format }) => {
    formats.push(format);
    return { data: Buffer.from('synthetic image').toString('base64') };
  } });
  const result = await call('screenshot', { save: true, fullPage: true });
  assert.equal(result.isError, undefined);
  assert.deepEqual(formats, ['png']);
  assert.equal(result.content[1].mimeType, 'image/png');
});

test('paired annotation reports missing targets explicitly and cleans up on failure', async t => {
  const calls = [];
  const call = await pairedTools(t, {
    calls,
    renderResult: { placed: [], missing: [{ index: 1, label: 'Fixture target', reason: 'target_not_found' }] },
  });
  const result = await call('annotate', { items: [{ selector: 'button', label: 'Fixture target' }] });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /target_not_found/);
  assert.ok(calls.some(entry => entry.name === 'clearAnnotationsInPage'));
});

test('paired annotation keeps partial results with missing reasons', async t => {
  const call = await pairedTools(t, {
    renderResult: {
      placed: [{ index: 1, label: 'Fixture target', severity: 'bug', rect: { x: 1, y: 2, width: 3, height: 4 }, labelRect: { x: 1, y: 2, width: 3, height: 4 }, labelOverlapped: false }],
      missing: [{ index: 2, label: 'Hidden', reason: 'target_hidden' }],
    },
  });
  const result = await call('annotate', { items: [{ selector: 'button', label: 'Fixture target' }], capture: false });
  assert.equal(result.isError, undefined);
  const receipt = JSON.parse(result.content[0].text);
  assert.equal(receipt.annotated.length, 1);
  assert.deepEqual(receipt.missing, [{ index: 2, label: 'Hidden', reason: 'target_hidden' }]);
});

test('paired finish clears a kept annotation overlay so no layer outlives the task', async t => {
  const calls = [];
  const call = await pairedTools(t, { calls });
  const result = await call('annotate', { items: [{ selector: 'button', label: 'Fixture target' }], keepOverlay: true, capture: false });
  assert.equal(result.isError, undefined);
  assert.ok(calls.some(entry => entry.name === 'renderAnnotationsInPage'));
  assert.equal(calls.some(entry => entry.name === 'clearAnnotationsInPage'), false);
  await call.task.finish(true);
  assert.ok(calls.some(entry => entry.name === 'clearAnnotationsInPage'));
});

test('paired annotation returns its existing capture for visual verification', async t => {
  const screenshotDir = await mkdtemp(path.join(tmpdir(), 'aap-paired-annotation-'));
  t.after(() => rm(screenshotDir, { recursive: true, force: true }));
  let captures = 0;
  const png = Buffer.from('test image');
  const call = await pairedTools(t, { screenshotDir, capture: async () => {
    captures += 1;
    return { data: png.toString('base64') };
  } });
  const result = await call('annotate', { items: [{ selector: 'button', label: 'Fixture target' }] });
  assert.equal(result.isError, undefined);
  const receipt = JSON.parse(result.content[0].text);
  assert.equal(receipt.annotated.length, 1);
  assert.deepEqual(await readFile(receipt.screenshotPath), png);
  assert.equal(result.content[1].mimeType, 'image/png');
  assert.equal(result.content[1].data, png.toString('base64'));
  assert.equal(captures, 1);
});

test('paired run supports compound url+wait, rejects ambiguous combos with PRE_DISPATCH_REJECTED, and self-heals stale snapshot with fresh snapshot', async t => {
  const call = await pairedTools(t);
  // 1. Compound url + wait executes cleanly in 1 call
  const navWait = await call('run', { url: 'http://127.0.0.1:9753/', wait: { text: 'Visible button' } });
  assert.equal(navWait.isError, undefined);
  assert.match(navWait.content[0].text, /Navigated to http:\/\/127\.0\.0\.1:9753\/ \(wait satisfied\)/);

  // 2. Ambiguous combo url + actions fails pre-dispatch with 0 actions dispatched
  const badCombo = await call('run', { url: 'http://127.0.0.1:9753/', actions: [{ op: 'click', id: '0-1' }] });
  assert.equal(badCombo.isError, true);
  assert.match(badCombo.content[0].text, /PRE_DISPATCH_REJECTED \(0 actions dispatched\)/);

  // 3. Stale/missing snapshot ID attaches fresh snapshot directly to error text
  const stale = await call('run', { actions: [{ op: 'click', id: '9-999' }] });
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /TARGET_IDENTITY_CHANGED \(0 actions dispatched\)/);
  assert.match(stale.content[0].text, /Fresh snapshot attached below/);
  assert.match(stale.content[0].text, /\[0-1\] button Visible button/);

  // 4. WAIT_TIMEOUT also attaches current page snapshot
  const waitTimeout = await call('run', { wait: { selector: '#hidden', timeoutMs: 500 } });
  assert.equal(waitTimeout.isError, true);
  assert.match(waitTimeout.content[0].text, /WAIT_TIMEOUT:/);
  assert.match(waitTimeout.content[0].text, /Current page snapshot/);
});

test('paired follow uses the committed document, with optional explicit readiness and no second network-idle wait', async t => {
  const navigation = { loadStates: [] };
  const call = await pairedTools(t, { navigation });
  assert.match((await call('snapshot', {})).content[0].text, /Next page/);
  const result = await call('run', { follow: '0-1', wait: { text: 'Visible button' } });
  assert.equal(result.isError, undefined);
  assert.match(result.content[0].text, /Navigated to http:\/\/127\.0\.0\.1:9753\/next \(wait satisfied\)/);
  assert.deepEqual(navigation.loadStates, []);
});

test('paired follow reads the target after a cross-origin redirect', async t => {
  const navigation = { loadStates: [], redirect: 'https://outside.example/landing' };
  const call = await pairedTools(t, { navigation });
  await call('snapshot', {});
  const result = await call('run', { follow: '0-1', wait: { text: 'Visible button' } });
  assert.equal(result.isError, undefined);
  assert.match(result.content[0].text, /Visible button/);
  assert.match(result.content[0].text, /https:\/\/outside\.example\/landing/);
  assert.deepEqual(navigation.loadStates, []);
});

test('paired batch runs ordered steps on the current tab and returns verified evidence', async t => {
  const executed = [];
  const call = await pairedTools(t, { allowBatch: true, evaluateBatch: (_fn, input) => {
    executed.push(input.step?.op ?? input.op);
    if (input.op === 'click') return 'ok';
    return input.step.op === 'read' ? { status: 'ok', text: 'Saved' } : { status: 'ok' };
  } });
  const result = await call('batch', { steps: [
    { op: 'fill', selector: '#name', value: 'Example' },
    { op: 'click', selector: '#save' },
    { op: 'read', selector: '#status', text: 'Saved' },
  ] });
  assert.equal(result.isError, undefined);
  assert.deepEqual(executed, ['fill', 'click', 'read']);
  assert.equal(JSON.parse(result.content[0].text).steps.at(-1).text, 'Saved');
});

test('a stalled paired screenshot wakes and stops a temporary screencast', async () => {
  const calls = [];
  const capture = Promise.withResolvers();
  const keepAlive = setTimeout(() => capture.reject(new Error('Capture did not wake')), 2_000);
  try {
    const result = await capturePairedScreenshot({ async sendCDP(method) {
      calls.push(method);
      if (method === 'Page.captureScreenshot') return capture.promise;
      if (method === 'Page.startScreencast') capture.resolve({ data: 'frame' });
    } }, { format: 'png' });
    assert.equal(result.data, 'frame');
    assert.deepEqual(calls, ['Page.captureScreenshot', 'Page.startScreencast', 'Page.stopScreencast']);
  } finally {
    clearTimeout(keepAlive);
  }
});

test('paired browser reuses pooled session without reloading when startUrl omitted/unchanged, syncs diagnostics cursor, and delegates finish', async () => {
  const origin = 'http://127.0.0.1:9753';
  const gotoUrls = [];
  const finishEvents = [];
  const location = { href: origin + '/upload?draft=1' };
  const diag = {
    consoleErrors: [{ text: 'old-console-err' }],
    pageErrors: [],
    failedRequests: [],
    dialogs: [],
    downloads: [],
    lateReplies: [],
  };
  const page = {
    goto: async url => {
      gotoUrls.push(url);
      location.href = url;
      return { status: 200 };
    },
    waitForLoadState: async () => {},
    url: () => location.href,
    evaluate: async expression => expression.name === 'controlInPage' ? { seq: 0 } : typeof expression === 'string'
      ? { currentUrl: location.href, readyState: 'complete', hasMainContent: true }
      : expression.name === 'clearGuideInPage'
        ? {}
        : location.href,
    snapshot: async () => ({ xpathMap: {}, urlMap: {}, formattedTree: '[0-1] button Upload 43%' }),
    sendCDP: async () => ({}),
  };
  const reusedSession = {
    page,
    isTransportClosed: () => null,
    getDiagnostics: async () => diag,
    finish: async () => { throw new Error('must not call direct session.finish when onFinishSession is supplied'); },
  };

  // 1) 未传 explicitStartUrl：零 goto，直接原地 bootstrap，且不重复回报旧诊断
  const task1 = createStagehandPairedBrowser({
    origins: [origin],
    startUrl: location.href,
    reusedSession,
    explicitStartUrl: undefined,
    onFinishSession: async (sess, opts) => {
      finishEvents.push({ same: sess === reusedSession, forceClose: opts.forceClose });
      return { status: 'kept_alive', sessionId: 'tab_reused1234', idleTtlMs: 600_000, expiresAt: Date.now() + 600_000 };
    },
  }, AbortSignal.timeout(5_000));
  const snap1 = await task1.bootstrap();
  assert.equal(snap1.url, origin + '/upload?draft=1');
  assert.deepEqual(gotoUrls, [], 'omitting explicitStartUrl must not reload reused tab');
  assert.equal(task1.timings().connect.reusedSession, true);
  assert.equal(task1.timings().connect.nativeConnectMs, 0);
  const cleanup1 = await task1.finish(false);
  assert.equal(cleanup1.status, 'kept_alive');
  assert.deepEqual(finishEvents, [{ same: true, forceClose: false }]);

  // 2) 传入相同 explicitStartUrl：同样零 goto
  const task2 = createStagehandPairedBrowser({
    origins: [origin],
    startUrl: origin + '/upload?draft=1',
    reusedSession,
    explicitStartUrl: origin + '/upload?draft=1',
    onFinishSession: async () => ({ status: 'kept_alive' }),
  }, AbortSignal.timeout(5_000));
  await task2.bootstrap();
  assert.deepEqual(gotoUrls, [], 'matching explicitStartUrl must not reload reused tab');
  await task2.finish(false);

  // 3) 传入不同 explicitStartUrl：导航到新 URL
  const task3 = createStagehandPairedBrowser({
    origins: [origin],
    startUrl: origin + '/publish',
    reusedSession,
    explicitStartUrl: origin + '/publish',
    onFinishSession: async () => ({ status: 'closed' }),
  }, AbortSignal.timeout(5_000));
  const snap3 = await task3.bootstrap();
  assert.equal(snap3.url, origin + '/publish');
  assert.deepEqual(gotoUrls, [origin + '/publish']);
  await task3.finish(false);
});

test('paired run localVerify requires at least one check to transition false -> true across actions', async t => {
  const origin = 'http://127.0.0.1:9754';
  let submitted = false;
  let receipt = '';
  const page = {
    goto: async () => ({ status: 200 }),
    waitForLoadState: async () => {},
    url: () => origin + '/',
    sendCDP: async (method, params) => {
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
        submitted = true;
      }
      return {};
    },
    evaluate: async (expression, input) => {
      if (typeof expression === 'string') {
        return { currentUrl: origin + '/', readyState: 'complete', hasMainContent: true };
      }
      if (['renderAnnotationsInPage', 'browserTargetIdentity', 'clearGuideInPage', 'clearAnnotationsInPage'].includes(expression.name)) {
        return {};
      }
      const dom = {
        window: { innerWidth: 800, innerHeight: 600 },
        location: { href: origin + '/' },
        document: {
          body: { innerText: submitted ? 'Already Visible | Saved OK' : 'Already Visible' },
          querySelector: () => ({ visibility: 'visible', getBoundingClientRect: () => ({ width: 20, height: 20 }) }),
        },
      };
      return runInNewContext('(' + expression + ')(input)', { ...dom, input });
    },
    snapshot: async () => ({
      xpathMap: { '0-1': '/html/body/button[1]' },
      urlMap: {},
      formattedTree: '[0-1] button Save' + (submitted ? receipt : ''),
    }),
  };
  const config = {
    origins: [origin], startUrl: origin + '/', goal: 'Save',
    testSession: { page, finish: async () => ({ status: 'closed' }) },
  };
  const task = createStagehandPairedBrowser(config, AbortSignal.timeout(5_000));
  const client = new Client({ name: 'paired-local-verify-test', version: '1.0.0' });
  const [clientPort, serverPort] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await task.finish(true); await client.close(); await task.server.close(); });
  await task.server.connect(serverPort);
  await client.connect(clientPort);

  await client.callTool({ name: 'snapshot', arguments: {} });
  // Case B: pre-existing text ("Already Visible") without transition must reject localFinish
  const rejected = await client.callTool({
    name: 'run',
    arguments: {
      actions: [{ op: 'pointer_click', x: 50, y: 50 }],
      verify: [{ text: 'Already Visible' }],
      finishAnswer: 'stale',
    },
  });
  assert.equal(rejected.structuredContent?.localFinish, undefined);
  assert.match(rejected.content[0].text, /LOCAL VERIFY REJECTED/);

  // Case A: check flips false -> true across the action and finishes locally
  submitted = false;
  const accepted = await client.callTool({
    name: 'run',
    arguments: {
      actions: [{ op: 'pointer_click', x: 50, y: 50 }],
      verify: [{ text: 'Saved OK' }],
      finishAnswer: { saved: true },
    },
  });
  assert.deepEqual(accepted.structuredContent?.localFinish, {
    completed: true,
    answer: { saved: true },
    sources: [origin + '/'],
  });
  assert.match(accepted.content[0].text, /LOCAL VERIFY PASSED/);

  for (const [goal, line, message] of [
    ['Save and attach a screenshot', '', /screenshot/],
    ['保存后截图留证', '', /screenshot/],
    ['Report the save confirmation', '\nSaved OK | count=42', /receipt/],
  ]) {
    submitted = false;
    receipt = line;
    config.goal = goal;
    const pending = await client.callTool({
      name: 'run', arguments: {
        actions: [{ op: 'pointer_click', x: 50, y: 50 }],
        verify: [{ text: 'Saved OK' }], finishAnswer: 'Saved OK',
      },
    });
    assert.equal(pending.structuredContent?.localFinish, undefined);
    assert.match(pending.content[0].text, message);
  }
});
