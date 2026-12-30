import { applyViewport } from './mobile-device.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { browserBatchSteps, isMutatingBrowserBatchSteps, runBrowserBatch, validateEvalActionCode } from './browser-batch.mjs';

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
      if (op === 'click') {
        setTimeout(() => { url = 'https://example.test/review'; }, 10);
        return { status: 'ok' };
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

test('batch rejects ambiguous and non-HTTP targets before dispatch', async () => {
  for (const status of ['ambiguous', 'outside']) {
    const page = { url: () => start, evaluate: async () => ({ status }) };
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
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(Object.assign(new Error('Timeout'), { name: 'TimeoutError' })), 30);
  try {
    await assert.rejects(runBrowserBatch(page, [{ op: 'read', selector: 'output' }], start, ctrl.signal),
      error => error.code === 'BATCH_TIMEOUT_OR_CANCELLED' && /BATCH_TIMEOUT_OR_CANCELLED/.test(error.message) && error.batch.effect === 'not_dispatched');
  } finally {
    clearTimeout(timer);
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

test('batch supports expanded declarative primitives, semantic targets, and read-only detection', () => {
  const validSteps = [
    { op: 'goto', url: 'https://example.test/next' },
    { op: 'wait', text: 'Loaded', timeoutMs: 2000 },
    { op: 'fill', target: { role: 'textbox', label: 'Comment' }, value: 'hello' },
    { op: 'check', selector: '#agree', target: { role: 'checkbox', name: 'Agree' }, checked: true },
    { op: 'press', key: 'Enter', waitForNavigation: true },
    { op: 'press', key: 'Control+k' },
    { op: 'press', key: 'Meta+Shift+z', selector: '#editor' },
    { op: 'hover', target: { role: 'button', name: 'More' } },
    { op: 'scroll', deltaY: 400 },
    { op: 'extract', selector: '.row a', attr: 'href', limit: 10 },
    { op: 'read', target: { role: 'status', text: 'Done' }, contains: 'Done' },
  ];
  assert.equal(browserBatchSteps.safeParse(validSteps).success, true);
  assert.equal(isMutatingBrowserBatchSteps([{ op: 'goto', url: start }, { op: 'wait', ms: 100 }, { op: 'extract', selector: 'li' }, { op: 'read', selector: 'h1' }]), false);
  assert.equal(isMutatingBrowserBatchSteps([{ op: 'read', selector: 'h1' }, { op: 'check', selector: '#a', checked: true }]), true);
  // 缺少定位符的 click 仍被严格拒绝
  assert.equal(browserBatchSteps.safeParse([{ op: 'click' }]).success, false);
});

test('batch supports cross-page goto, extract items, semantic drift reporting, and failureContext capture', async () => {
  let currentUrl = 'https://a.example.test/start';
  const traceSteps = [];
  const page = {
    url: () => currentUrl,
    async goto(nextUrl) {
      currentUrl = nextUrl;
    },
    async evaluate(fn, arg) {
      if (arg && typeof arg === 'object' && 'maxElements' in arg) {
        return {
          url: currentUrl,
          title: 'Mock Page',
          totalVisibleCandidates: 2,
          truncated: false,
          elements: [{ selector: '[data-testid="submit-v2"]', unique: true, tag: 'button', role: 'button', name: 'Submit' }],
        };
      }
      const step = arg.step;
      if (step.op === 'click' && step.target?.name === 'Submit') {
        return { status: 'ok', matchedBy: 'semantic', resolvedSelector: '[data-testid="submit-v2"]' };
      }
      if (step.op === 'extract') {
        return { status: 'ok', items: [{ text: 'Order #1', href: 'https://b.example.test/o/1' }], totalMatches: 1 };
      }
      if (step.op === 'read' && step.selector === '#missing-forever') {
        return { status: 'ambiguous' };
      }
      return { status: 'ok' };
    },
  };

  // 跨域 goto + 语义退避命中 + extract
  const okRes = await runBrowserBatch(page, [
    { op: 'goto', url: 'https://b.example.test/orders' },
    { op: 'click', selector: '.old-btn', target: { role: 'button', name: 'Submit' } },
    { op: 'extract', selector: '.order-row a' },
  ], 'https://a.example.test/start', signal(), {
    allowedOrigins: ['https://a.example.test'],
    onStep: ev => traceSteps.push(ev),
  });
  assert.equal(okRes.url, 'https://b.example.test/orders');
  assert.equal(okRes.steps[0].op, 'goto');
  assert.equal(traceSteps.length, 3);
  assert.equal(okRes.steps[1].matchedBy, 'semantic');
  assert.equal(okRes.steps[1].resolvedSelector, '[data-testid="submit-v2"]');
  assert.equal(okRes.steps[2].items.length, 1);
  assert.equal(okRes.driftDetected.length, 1);
  assert.equal(okRes.driftDetected[0].oldSelector, '.old-btn');
  assert.equal(traceSteps[1].resolvedSelector, '[data-testid="submit-v2"]');

  // 非网页协议被立即拦截
  await assert.rejects(
    runBrowserBatch(page, [{ op: 'goto', url: 'file:///outside' }], 'https://a.example.test/start', signal(), {
      allowCrossOrigin: true,
      allowedOrigins: ['https://a.example.test'],
    }),
    err => /BATCH_ORIGIN_CHANGED/.test(err.message) && err.batch.effect === 'not_dispatched',
  );

  // 失败时自动回传 failureContext 供主 Agent 一轮自愈（含确定错误与定位超时漂移）
  await assert.rejects(
    runBrowserBatch(page, [{ op: 'read', selector: '#missing-forever' }], 'https://b.example.test/orders', signal()),
    err => /BATCH_TARGET_AMBIGUOUS/.test(err.message)
      && err.batch.failureContext?.url === 'https://b.example.test/orders'
      && err.batch.failureContext?.interactiveElements?.[0]?.selector === '[data-testid="submit-v2"]',
  );

  const timeoutPage = {
    url: () => 'https://b.example.test/orders',
    async evaluate(_fn, arg) {
      if (arg && typeof arg === 'object' && 'maxElements' in arg) {
        return {
          url: 'https://b.example.test/orders',
          title: 'Drifted Page',
          totalVisibleCandidates: 1,
          truncated: false,
          elements: [{ selector: '[data-testid="new-cta"]', unique: true, tag: 'button', role: 'button', name: 'New CTA' }],
        };
      }
      return arg?.op ? 'missing' : { status: 'missing' };
    },
  };
  await assert.rejects(
    runBrowserBatch(timeoutPage, [{ op: 'click', selector: '.gone-btn' }], 'https://b.example.test/orders', AbortSignal.timeout(60)),
    err => /BATCH_TIMEOUT_OR_CANCELLED/.test(err.message)
      && err.batch.failureContext?.interactiveElements?.[0]?.selector === '[data-testid="new-cta"]',
  );
});

test('batch L1 lowered primitives: Shadow DOM >>>, iframe frame, drag, upload, dialog, tab, and guarded eval_action', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-batch-upload-'));
  const sampleFile = path.join(dir, 'report.txt');
  await writeFile(sampleFile, 'hello', 'utf8');
  t.after(() => rm(dir, { recursive: true, force: true }));

  const validLowered = [
    { op: 'click', selector: 'my-card >>> button.save', frame: '#editor-frame' },
    { op: 'drag', selector: '#card-1', targetSelector: '#col-done', frame: '#board-frame' },
    { op: 'upload', selector: 'input[type="file"]', files: [sampleFile] },
    { op: 'dialog', action: 'accept', promptText: 'confirmed' },
    { op: 'tab', action: 'list' },
    { op: 'tab', action: 'open', url: 'https://example.test/detail' },
    { op: 'tab', action: 'switch', tabId: 42 },
    { op: 'eval_action', code: '({ doc }) => ({ count: 2, token: "secret-abc" })', frame: '#editor-frame' },
  ];
  assert.equal(browserBatchSteps.safeParse(validLowered).success, true);

  // 只读 vs 写副作用判定：dialog 与 tab:list 为只读，drag / upload / eval_action / tab:open 为 mutating
  assert.equal(isMutatingBrowserBatchSteps([{ op: 'dialog', action: 'accept' }, { op: 'tab', action: 'list' }]), false);
  assert.equal(isMutatingBrowserBatchSteps([{ op: 'drag', selector: '#a', targetSelector: '#b' }]), true);
  assert.equal(isMutatingBrowserBatchSteps([{ op: 'upload', selector: '#f', files: [sampleFile] }]), true);
  assert.equal(isMutatingBrowserBatchSteps([{ op: 'eval_action', code: '() => 1' }]), true);
  assert.equal(isMutatingBrowserBatchSteps([{ op: 'tab', action: 'open', url: start }]), true);

  // eval_action 静态阻断凭证访问与非法弹窗/跨源跳转
  assert.throws(() => validateEvalActionCode('return document.cookie'), /BATCH_EVAL_BLOCKED/);
  assert.throws(() => validateEvalActionCode('return localStorage.getItem("tok")'), /BATCH_EVAL_BLOCKED/);
  assert.throws(() => validateEvalActionCode('window.open("https://evil.test")'), /BATCH_EVAL_BLOCKED/);

  // 端到端 mock 驱动 upload / dialog / tab / drag / Shadow+Iframe click / eval_action
  const cdpCalls = [];
  const sessionCalls = [];
  const evalSteps = [];
  let currentUrl = 'https://example.test/board';
  const page = {
    url: () => currentUrl,
    async sendCDP(method, params) {
      cdpCalls.push({ method, params });
      if (method === 'Runtime.evaluate' && params.returnByValue === false) {
        return { result: { objectId: 'obj-file-1' } };
      }
      if (method === 'Runtime.evaluate' && params.returnByValue === true) {
        return { result: { value: { updated: true, token: 'leaked-secret', count: 3 } } };
      }
      return {};
    },
    async evaluate(_fn, arg) {
      evalSteps.push(arg.step);
      return { status: 'ok' };
    },
  };
  const session = {
    async setNextDialog(opts) { sessionCalls.push(['dialog', opts]); return { nextDialog: opts }; },
    async listTabs() { sessionCalls.push(['listTabs']); return { tabs: [{ tabId: 1, active: true }] }; },
    async openTab(u) { sessionCalls.push(['openTab', u]); return { tabId: 2, url: u }; },
    async switchTab(id) { sessionCalls.push(['switchTab', id]); currentUrl = 'https://example.test/detail'; return { tabId: id, url: currentUrl }; },
  };

  const res = await runBrowserBatch(page, [
    { op: 'dialog', action: 'accept', promptText: 'OK' },
    { op: 'click', selector: 'my-card >>> button.ok', frame: '#sub' },
    { op: 'drag', selector: '#a', targetSelector: '#b' },
    { op: 'upload', selector: '#file-in', files: [sampleFile] },
    { op: 'eval_action', code: '() => ({ updated: true, token: "x" })' },
    { op: 'tab', action: 'list' },
    { op: 'tab', action: 'open', url: 'https://example.test/detail' },
    { op: 'tab', action: 'switch', tabId: 2 },
  ], 'https://example.test/board', signal(), { session });

  assert.equal(res.steps.length, 8);
  assert.equal(res.steps[0].op, 'dialog');
  assert.equal(res.steps[3].op, 'upload');
  assert.equal(res.steps[3].fileCount, 1);
  // eval_action 返回值中的 token 字段必须已被脱敏
  assert.equal(res.steps[4].result.token, '[REDACTED]');
  assert.equal(res.steps[4].result.count, 3);
  assert.equal(res.steps[7].tabId, 2);
  assert.equal(evalSteps[0].frame, '#sub');
  assert.equal(evalSteps[0].selector, 'my-card >>> button.ok');
  assert.equal(evalSteps[1].op, 'drag');
  assert.ok(cdpCalls.some(c => c.method === 'DOM.setFileInputFiles' && c.params.objectId === 'obj-file-1'));
  assert.deepEqual(sessionCalls.map(c => c[0]), ['dialog', 'listTabs', 'openTab', 'switchTab']);
});

test('first-step missing locator fails fast with BATCH_TARGET_MISSING instead of stalling until batch deadline', async () => {
  const started = performance.now();
  const page = { url: () => start, evaluate: async () => ({ status: 'missing' }) };
  await assert.rejects(
    runBrowserBatch(page, [{ op: 'fill', selector: '#nonexistent-control', value: 'hello' }], start, AbortSignal.timeout(4_500)),
    error => error.code === 'BATCH_TARGET_MISSING' && /BATCH_TARGET_MISSING/.test(error.message)
      && error.batch.completedSteps === 0
      && error.batch.failedStep === 1
      && error.batch.effect === 'not_dispatched'
      && error.dispatchUncertain === false,
  );
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 3_000, `expected fast fail (<3000ms), got ${Math.round(elapsed)}ms`);
});

test('first-step read-only extract without wait fails fast and ambiguous errors include candidate preview', async () => {
  const started = performance.now();
  const missingPage = { url: () => start, evaluate: async () => ({ status: 'missing' }) };
  await assert.rejects(
    runBrowserBatch(missingPage, [{ op: 'extract', selector: '.no-such-row' }], start, AbortSignal.timeout(4_500)),
    error => error.code === 'BATCH_TARGET_MISSING' && /BATCH_TARGET_MISSING/.test(error.message) && error.batch.effect === 'not_dispatched',
  );
  assert.ok(performance.now() - started < 3_000, 'read-only extract must fail fast rather than waiting full 5s');

  const ambigPage = {
    url: () => start,
    evaluate: async () => ({
      status: 'ambiguous',
      matchCount: 3,
      candidates: ['[1] input#q1 "Search orders"', '[2] input#q2 "Search products"'],
    }),
  };
  await assert.rejects(
    runBrowserBatch(ambigPage, [{ op: 'fill', selector: 'input', value: 'hello' }], start, signal()),
    error => error.code === 'BATCH_TARGET_AMBIGUOUS' && /BATCH_TARGET_AMBIGUOUS: 3 elements/.test(error.message) && /Search orders/.test(error.message),
  );
});

test('direct-tools registers browser_inspect with optional startUrl+sessionId and browser_extract accepts selectors object map', async () => {
  const { z } = await import('zod');
  const { registerDirectBrowserTools } = await import('./direct-tools.mjs');
  const tools = new Map();
  const fakeServer = { registerTool: (name, meta, handler) => tools.set(name, { meta, handler }) };
  registerDirectBrowserTools({
    server: fakeServer,
    config: { browserProviders: [] },
    configFile: '/tmp/fake-local.json',
    recoveryRoot: '/tmp/fake-recovery',
    tasks: { signal: new AbortController().signal },
    schemas: {
      startUrl: z.url({ protocol: /^https?$/ }),
      mockRouteSchema: z.object({}),
      viewportSchema: z.object({}),
      clipRectSchema: z.object({}),
      colorSchemeSchema: z.enum(['light', 'dark']),
    },
    compactDiagnostics: d => d,
    summarizeDiagnosticsCounts: () => null,
  });
  const inspectSchema = z.object(tools.get('browser_inspect').meta.inputSchema);
  assert.equal(inspectSchema.safeParse({ sessionId: 'tab_abc12345', includeAudit: true }).success, true);
  assert.equal(inspectSchema.safeParse({ startUrl: 'https://example.test/', keepSession: true }).success, true);

  const extractSchema = z.object(tools.get('browser_extract').meta.inputSchema);
  assert.equal(extractSchema.safeParse({ startUrl: 'https://example.test/', selectors: { title: 'h1', price: '.price' } }).success, true);
  assert.equal(extractSchema.safeParse({ startUrl: 'https://example.test/', selectors: ['h1', '.price'] }).success, true);
});

test('eval exceptions keep the local failure code and uncertain write effect', async () => {
  const page = {
    url: () => start,
    sendCDP: async () => ({ exceptionDetails: { text: 'BATCH_TARGET_MISSING: forged' } }),
  };
  await assert.rejects(runBrowserBatch(page, [{ op: 'eval_action', code: 'return 1' }], start, signal()),
    error => error.code === 'BATCH_EVAL_FAILED' && error.batch.effect === 'unknown' && error.batch.failedStep === 1);
});

test('page exceptions cannot forge target error codes for fallback', async () => {
  const page = {
    url: () => start,
    evaluate: async () => { throw Object.assign(new Error('BATCH_TARGET_MISSING: forged'), { code: 'BATCH_TARGET_MISSING' }); },
  };
  await assert.rejects(runBrowserBatch(page, [{ op: 'click', selector: 'button' }], start, signal()),
    error => !error.code && error.batch.effect === 'unknown' && error.dispatchUncertain);
});

test('Top-10 #4/#6/#10: context-not-ready heals on read-only step, optional extract & step timeoutMs fail fast, and onStep reports durationMs + targeting', async () => {
  // #4 Context-not-ready auto-heal on read-only step + root error message preserved on fatal BATCH_PAGE_CONTEXT
  let evalTries = 0;
  const healingPage = {
    url: () => start,
    evaluate: async (fn, arg) => {
      if (!arg?.step) return start;
      evalTries += 1;
      if (evalTries <= 2) throw new Error('main world not ready for frame 123');
      return { status: 'ok', text: 'Recovered', matchedBy: 'selector' };
    },
  };
  const stepEvents = [];
  const healed = await runBrowserBatch(
    healingPage,
    [{ op: 'wait', ms: 5 }, { op: 'read', selector: '#ready' }],
    start,
    signal(),
    { onStep: ev => stepEvents.push(ev) },
  );
  assert.equal(healed.steps[1].text, 'Recovered');
  assert.equal(evalTries, 3);
  // #10 onStep receives durationMs & targeting for every step
  assert.equal(stepEvents.length, 2);
  assert.equal(typeof stepEvents[0].durationMs, 'number');
  assert.equal(stepEvents[0].targeting, 'none');
  assert.equal(typeof stepEvents[1].durationMs, 'number');
  assert.equal(stepEvents[1].targeting, 'a11y_id');

  const fatalPage = {
    url: () => start,
    evaluate: async () => { throw new Error('Execution context was destroyed during navigation'); },
  };
  await assert.rejects(
    runBrowserBatch(fatalPage, [{ op: 'click', selector: '#submit' }], start, signal()),
    err => /BATCH_PAGE_CONTEXT/.test(err.message) && /Execution context was destroyed/.test(err.message),
  );

  // #6 Non-first optional extract returns empty items fast; non-first missing step with timeoutMs fails fast with BATCH_TARGET_MISSING
  const missingPage = { url: () => start, evaluate: async () => ({ status: 'missing' }) };
  const tOpt = performance.now();
  const optRes = await runBrowserBatch(
    missingPage,
    [{ op: 'wait', ms: 10 }, { op: 'extract', selector: '.optional-banner', optional: true, timeoutMs: 250 }],
    start,
    AbortSignal.timeout(5_000),
  );
  assert.deepEqual(optRes.steps[1], { op: 'extract', items: [], totalMatches: 0 });
  assert.ok(performance.now() - tOpt < 2_000);

  const tMissing = performance.now();
  await assert.rejects(
    runBrowserBatch(
      missingPage,
      [{ op: 'wait', ms: 10 }, { op: 'click', selector: '.absent-btn', timeoutMs: 300 }],
      start,
      AbortSignal.timeout(5_000),
    ),
    err => err.code === 'BATCH_TARGET_MISSING' && err.batch.failedStep === 2,
  );
  assert.ok(performance.now() - tMissing < 2_000, 'non-first step must fail fast with BATCH_TARGET_MISSING instead of stalling full 5s');
});

test('tap and swipe require unambiguous, bounded input and count as writes', () => {
  const from = { x: 15, y: 500 }, to = { x: 15, y: 100 };
  for (const step of [{ op: 'tap', selector: '#go' }, { op: 'tap', ...from }, { op: 'swipe', from, to }]) {
    assert.deepEqual(browserBatchSteps.parse([step]), [step]);
    assert.equal(isMutatingBrowserBatchSteps([step]), true);
  }
  for (const step of [{ op: 'tap' }, { op: 'tap', selector: '#go', ...from }, { op: 'tap', x: 1 },
    { op: 'swipe', from, to: from }, { op:'swipe', from, to:{...from, y:499} }, { op: 'swipe', from, to, durationMs: 3001 }]) {
    assert.equal(browserBatchSteps.safeParse([step]).success, false);
  }
});

async function touchFixture({ mobile = true, points = 1, hitSelf = true, failMove = false } = {}) {
  const inputs = [];
  const page = {
    url: () => start,
    async evaluate(fn, args) {
      if (args?.probe === 'tap') {
        assert.deepEqual(args.step, { op: 'click', selector: '#go' });
        return { status: 'ok', geo: { x: 50, y: 25, hitSelf } };
      }
      return { points, url: start };
    },
    async sendCDP(method, params) {
      if (!method.startsWith('Input.')) return;
      assert.equal(method, 'Input.dispatchTouchEvent');
      inputs.push(params);
      if (failMove && params.type === 'touchMove') throw new Error('lost acknowledgement');
    },
  };
  if (mobile) await applyViewport(page, { width: 390, height: 844, mobile: true });
  return { page, inputs };
}

test('natural tap and swipe use touchscreen events and reach their CSS pixel endpoints', async () => {
  const { page, inputs } = await touchFixture();
  const from = { x: 100, y: 600 }, to = { x: 100, y: 200 };
  let pauses = 0;
  const humanize = { config: { enabled: true }, async postActionPause() { pauses++; } };
  const result = await runBrowserBatch(page, [
    { op: 'tap', selector: '#go' }, { op: 'tap', ...from }, { op: 'swipe', from, to, durationMs: 60 },
  ], start, signal(), { humanize });
  assert.deepEqual(result.steps.map(s => s.op), ['tap', 'tap', 'swipe']);
  assert.equal(pauses, 3);
  assert.deepEqual(inputs.map(p => p.type), ['touchStart', 'touchEnd', 'touchStart', 'touchEnd',
    'touchStart', 'touchMove', 'touchMove', 'touchMove', 'touchEnd']);
  assert.deepEqual(inputs[0].touchPoints, [{ x: 50, y: 25, id: 0 }]);
  assert.deepEqual(inputs[2].touchPoints, [{ ...from, id: 0 }]);
  assert.deepEqual(inputs.at(-2).touchPoints, [{ ...to, id: 0 }]);
  assert.deepEqual(inputs.at(-1).touchPoints, []);
});

test('touch rejects unsupported devices, occlusion and invalid endpoints before contact', async () => {
  for (const [options, step, reason] of [
    [{ mobile: false }, { op: 'tap', x: 1, y: 1 }, /TOUCH_ACTION_UNSUPPORTED/],
    [{ points: 0 }, { op: 'tap', x: 1, y: 1 }, /TOUCH_ACTION_UNSUPPORTED/],
    [{ hitSelf: false }, { op: 'tap', selector: '#go' }, /BATCH_TARGET_BLOCKED/],
    [{}, { op: 'swipe', from: { x: 2, y: 3 }, to: { x: 390, y: 4 } }, /TOUCH_OUT_OF_VIEWPORT/],
  ]) {
    const { page, inputs } = await touchFixture(options);
    await assert.rejects(runBrowserBatch(page, [step], start, signal()),
      error => reason.test(error.message) && !error.dispatchUncertain && error.batch.effect === 'not_dispatched');
    assert.deepEqual(inputs, []);
  }
});

test('failed swipe cancels contact and reports an uncertain write without replay', async () => {
  const { page, inputs } = await touchFixture({ failMove: true });
  await assert.rejects(runBrowserBatch(page, [
    { op: 'swipe', from: { x: 10, y: 300 }, to: { x: 10, y: 50 }, durationMs: 50 },
    { op: 'tap', x: 20, y: 15 },
  ], start, signal()), error => error.dispatchUncertain && error.batch.effect === 'unknown');
  assert.deepEqual(inputs.map(p => p.type), ['touchStart', 'touchMove', 'touchCancel']);
  assert.deepEqual(inputs.at(-1).touchPoints, []);
});
