import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { formatPairedSnapshot, isPageLink, resolvePairedDownload, fetchPairedDownload, resolvePairedLink, waitForPairedNavigation } from './stagehand-paired-snapshot.mjs';

test('large paired snapshots prefer the main landmark and keep multiline evidence', () => {
  const tree = ['[0-1] RootWebArea: Demo', '  [0-2] navigation', '    [0-3] link: Account', '    [0-4] StaticText: ' + 'x'.repeat(12000),
    '  [0-5] main', '    [0-6] heading: Result', '    [0-7] StaticText: First line', 'Second line', '  [0-8] footer'].join('\n');
  const main = formatPairedSnapshot(tree);
  assert.match(main, /\[0-6\] heading: Result/);
  assert.match(main, /First line\nSecond line/);
  assert.doesNotMatch(main, /link: Account|footer/);
  assert.match(formatPairedSnapshot(tree, true), /link: Account/);
  assert.equal(formatPairedSnapshot('[0-1] RootWebArea: Demo'), '[0-1] RootWebArea: Demo');
});

test('large paired snapshots preserve active portal overlays (dialog/listbox) rendered outside <main>', () => {
  const tree = [
    '[0-1] RootWebArea: App',
    '  [0-2] navigation',
    '    [0-3] link: NavHidden',
    '    [0-4] StaticText: ' + 'x'.repeat(12500),
    '  [0-5] main',
    '    [0-6] heading: Workspace',
    '  [0-7] dialog: Choose Date',
    '    [0-8] button: July 17',
    '  [0-9] listbox: Options',
    '    [0-10] option: Express',
    '  [0-11] footer',
    '    [0-12] StaticText: Copyright',
  ].join('\n');
  const out = formatPairedSnapshot(tree);
  assert.match(out, /\[0-6\] heading: Workspace/);
  assert.match(out, /\[0-7\] dialog: Choose Date/);
  assert.match(out, /\[0-8\] button: July 17/);
  assert.match(out, /\[0-10\] option: Express/);
  assert.doesNotMatch(out, /NavHidden|Copyright/);
});

test('large paired snapshots preserve interactive header banner/search controls outside <main>', () => {
  const tree = [
    '[0-1] RootWebArea: StayApp',
    '  [0-2] banner',
    '    [0-3] searchbox: Where to',
    '    [0-4] button: Check in',
    '    [0-5] button: Search',
    '  [0-6] main',
    '    [0-7] heading: Listings',
    '    [0-8] StaticText: ' + 'y'.repeat(15000),
    '  [0-9] footer',
    '    [0-10] StaticText: FooterCopyright',
  ].join('\n');
  const out = formatPairedSnapshot(tree);
  assert.match(out, /Header search \/ filter controls outside <main>/);
  assert.match(out, /\[0-3\] searchbox: Where to/);
  assert.match(out, /\[0-4\] button: Check in/);
  assert.match(out, /\[0-7\] heading: Listings/);
  assert.doesNotMatch(out, /FooterCopyright/);
});

test('large raw trees that shrink under budget after div compaction keep full page without dropping non-banner search headers', () => {
  const bloatedDivs = Array.from({ length: 1000 }, (_, i) => `    [0-${100 + i}] div`).join('\n');
  const tree = [
    '[0-1] RootWebArea: RentalApp',
    '  [0-2] div',
    '    [0-3] textbox: Where',
    '    [0-4] button: Check in',
    '    [0-5] button: Search',
    '  [0-6] main',
    bloatedDivs,
    '    [0-900] link: Cozy Loft $120/night',
  ].join('\n');
  assert.ok(tree.length > 12_000, 'raw tree exceeds mainBudget before compaction');
  const out = formatPairedSnapshot(tree);
  assert.match(out, /\[0-3\] textbox: Where/);
  assert.match(out, /\[0-4\] button: Check in/);
  assert.match(out, /\[0-5\] button: Search/);
  assert.match(out, /\[0-900\] link: Cozy Loft/);
  assert.doesNotMatch(out, /Main content view/);
});

test('only authorized route changes receive navigation settling', async () => {
  const start = 'https://example.test/start';
  const origins = ['https://example.test'];
  const signal = new AbortController().signal;
  assert.equal(isPageLink('#section', start, origins), false);
  assert.equal(isPageLink('https://other.test/detail', start, origins), false);
  assert.equal(isPageLink('/detail', start, origins), true);
  let url = start;
  const waits = [];
  const page = { url: () => url, waitForLoadState: async (...args) => { waits.push(args); } };
  assert.equal(await waitForPairedNavigation(page, start, false, origins, signal), false);
  setTimeout(() => { url = 'https://example.test/detail'; }, 1);
  assert.equal(await waitForPairedNavigation(page, start, true, origins, signal), true);
  assert.deepEqual(waits, [['networkidle', 1250]]);
  url = 'https://other.test/detail';
  await assert.rejects(waitForPairedNavigation(page, start, false, origins, signal), /registered/);
  assert.equal(waits.length, 1);
});

test('link navigation uses the current observed destination and scope', async () => {
  const url = 'https://example.test/start';
  const origins = ['https://example.test'];
  const snapshot = { url, ids: { '0-1': '/a' }, links: { '0-1': '/detail' } };
  let href = 'https://example.test/detail';
  const page = { url: () => url, evaluate: async () => href };
  assert.equal(await resolvePairedLink(page, snapshot, '0-1', origins), href);
  assert.equal(await resolvePairedLink(page, snapshot, '0-2', origins), null);
  assert.equal(await resolvePairedLink(page, snapshot, '0-1', []), null);
  href = 'https://example.test/changed';
  assert.equal(await resolvePairedLink(page, snapshot, '0-1', origins), null);
});

test('paired downloads require a current observed same-origin download anchor', async () => {
  const url = 'https://example.test/start';
  const snapshot = { url, ids: { '0-1': '/a' }, links: { '0-1': '/report.csv' } };
  let liveUrl = url;
  let href = 'https://example.test/report.csv';
  let attribute = 'report.csv';
  let evaluations = 0;
  const page = {
    evaluate: async (fn, args) => {
      evaluations++;
      return runInNewContext('(' + fn.toString() + ')(args)', {
        args, location: { href: liveUrl }, XPathResult: { FIRST_ORDERED_NODE_TYPE: 9 },
        document: { evaluate: () => ({ singleNodeValue: {
          closest: () => attribute === null ? null : { href, getAttribute: () => attribute, hasAttribute: () => false },
        } }) },
      });
    },
  };
  assert.deepEqual(await resolvePairedDownload(page, snapshot, '0-1', url), {
    href, filename: 'report.csv', xpath: '/a', downloadAttribute: 'report.csv',
  });
  const before = evaluations;
  assert.equal(await resolvePairedDownload(page, snapshot, '0-2', url), null);
  assert.equal(await resolvePairedDownload(page, { ...snapshot, url: url + '?old' }, '0-1', url), null);
  for (const target of ['https://other.test/report.csv', 'https://user:secret@example.test/report.csv', 'data:text/plain,report']) {
    assert.equal(await resolvePairedDownload(page, { ...snapshot, links: { '0-1': target } }, '0-1', url), null);
  }
  assert.equal(evaluations, before);
  attribute = null;
  assert.equal(await resolvePairedDownload(page, snapshot, '0-1', url), null);
  attribute = 'report.csv';
  href = 'https://example.test/replaced.csv';
  assert.equal(await resolvePairedDownload(page, snapshot, '0-1', url), null);
  href = 'https://example.test/report.csv';
  liveUrl = url + '?changed';
  assert.equal(await resolvePairedDownload(page, snapshot, '0-1', url), null);
  liveUrl = url;
  for (const name of ['../outside.csv', 'CON.txt', 'COM1.csv', 'NUL.png', 'stream:temp']) {
    attribute = name;
    await assert.rejects(resolvePairedDownload(page, snapshot, '0-1', url), /safe filename/);
  }
});

test('paired downloads write exact bytes without replacing an existing file', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aap-paired-download-'));
  try {
    const filename = '报告 export.csv';
    const sentinel = Buffer.from('existing user file');
    await writeFile(path.join(directory, filename), sentinel);
    const bytes = Buffer.from('id,status,score\n1,pass,99\n2,pass,100\n');
    const target = { href: 'https://example.test/report.csv', filename, xpath: '/a', downloadAttribute: filename };
    let calls = 0;
    const page = { evaluate: async (_fn, args) => {
      calls++;
      assert.equal(args.href, target.href);
      assert.equal(args.url, 'https://example.test/start');
      return { base64: bytes.toString('base64'), contentType: 'text/csv; charset=utf-8' };
    } };
    const result = await fetchPairedDownload(page, target, 'https://example.test/start', directory, new AbortController().signal);
    assert.equal(calls, 1);
    assert.deepEqual(result, {
      path: path.join(await realpath(directory), '报告 export (1).csv'), filename: '报告 export (1).csv',
      bytes: bytes.length, contentType: 'text/csv; charset=utf-8', source: 'paired-link',
    });
    assert.deepEqual(await readFile(result.path), bytes);
    assert.deepEqual(await readFile(path.join(directory, filename)), sentinel);
    assert.deepEqual((await readdir(directory)).sort(), [filename, result.filename].sort());
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a refused redirect leaves no downloaded file or temporary output', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aap-paired-redirect-'));
  try {
    const target = { href: 'https://example.test/report', filename: 'report.csv', xpath: '/a', downloadAttribute: 'report.csv' };
    await assert.rejects(fetchPairedDownload({
      evaluate: async () => ({ redirectBlocked: true }),
    }, target, 'https://example.test/start', directory, AbortSignal.timeout(5000)), /DOWNLOAD_REDIRECT_BLOCKED/);
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('fetchPairedDownload forwards authorized redirect origins and still rejects unauthorized redirect targets', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aap-paired-redirect-grant-'));
  try {
    const target = { href: 'https://example.test/report', filename: 'report.csv', xpath: '/a', downloadAttribute: 'report.csv' };
    const bytes = Buffer.from('ok,1\n');
    let seenAuthorized = null;
    const okRes = await fetchPairedDownload({
      evaluate: async (_fn, args) => {
        seenAuthorized = args.authorizedOrigins;
        return { base64: bytes.toString('base64'), contentType: 'text/csv' };
      },
    }, target, 'https://example.test/start', directory, AbortSignal.timeout(5000), {
      allowedRedirectOrigins: ['https://cdn.example.test'],
    });
    assert.deepEqual(seenAuthorized, ['https://cdn.example.test']);
    assert.equal(okRes.bytes, bytes.length);

    await assert.rejects(fetchPairedDownload({
      evaluate: async () => ({ redirectBlocked: true, targetOrigin: 'https://evil.example.test' }),
    }, target, 'https://example.test/start', directory, AbortSignal.timeout(5000), {
      allowedRedirectOrigins: ['https://cdn.example.test'],
    }), /DOWNLOAD_REDIRECT_BLOCKED.*evil\.example\.test/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('formatPairedSnapshot appends live control state tags inline without duplicating existing text', () => {
  const tree = [
    '[0-0] RootWebArea: Form',
    '  [0-1] checkbox: All day',
    '  [0-2] textbox: Check-out',
    '  [0-3] button: 9',
  ].join('\n');
  const out = formatPairedSnapshot(tree, false, undefined, undefined, {
    '0-1': '[checked]',
    '0-2': '[val="Sep 9"]',
    '0-3': '[selected]',
  });
  assert.match(out, /\[0-1\] checkbox: All day \[checked\]/);
  assert.match(out, /\[0-2\] textbox: Check-out \[val="Sep 9"\]/);
  assert.match(out, /\[0-3\] button: 9 \[selected\]/);
});

test('browserTargetIdentity ignores cosmetic attribute mutations during watch and returns control states', async () => {
  const { browserTargetIdentity } = await import('./stagehand/facade/target-identity.js');
  let recordedCallback = null;
  let queued = [];
  class FakeMutationObserver {
    constructor(cb) { recordedCallback = cb; }
    observe() {}
    takeRecords() { const out = queued; queued = []; return out; }
    disconnect() {}
  }
  const makeEl = ({ tag, attrs = {}, text = '', checked = false, value = '' }) => ({
    nodeType: 1,
    tagName: tag,
    textContent: text,
    checked,
    value,
    name: attrs.name || '',
    id: attrs.id || '',
    type: attrs.type || '',
    isConnected: true,
    parentElement: null,
    labels: [],
    attributes: Object.entries(attrs).map(([name, value]) => ({ name, value })),
    getAttribute(n) { return attrs[n] ?? null; },
    contains(other) { return other === this; },
    closest() { return null; },
  });
  const chk = makeEl({ tag: 'INPUT', attrs: { id: 'allday', type: 'checkbox' }, checked: true });
  const btn = makeEl({ tag: 'BUTTON', attrs: { id: 'day-9', 'aria-selected': 'true' }, text: '9' });
  const pwd = makeEl({ tag: 'INPUT', attrs: { id: 'pwd', type: 'password' }, value: 'secret123' });
  const byPath = { '/html/body/input[1]': chk, '/html/body/button[1]': btn, '/html/body/input[2]': pwd };
  const sandbox = {
    MutationObserver: FakeMutationObserver,
    XPathResult: { FIRST_ORDERED_NODE_TYPE: 9 },
    setTimeout: () => 1,
    clearTimeout: () => {},
    document: {
      nodeType: 9,
      evaluate: expr => ({ singleNodeValue: byPath[expr] || null }),
    },
    globalThis: {},
  };
  const evalInSandbox = args => runInNewContext(`(${browserTargetIdentity.toString()})(args)`, { ...sandbox, args });
  evalInSandbox({ op: 'watch', marker: 'm1' });
  // Simulate cosmetic class/style/aria-expanded mutations during snapshot (must NOT null out identities!)
  queued.push(
    { type: 'attributes', attributeName: 'class', target: chk, addedNodes: [], removedNodes: [] },
    { type: 'attributes', attributeName: 'style', target: btn, addedNodes: [], removedNodes: [] },
    { type: 'attributes', attributeName: 'aria-expanded', target: btn, addedNodes: [], removedNodes: [] },
  );
  const res = evalInSandbox({ paths: Object.keys(byPath), marker: 'm1', includeStates: true });
  assert.equal(res.__withStates, true);
  assert.ok(res.identities['/html/body/input[1]'], 'cosmetic class mutation must not invalidate identity');
  assert.ok(res.identities['/html/body/button[1]'], 'cosmetic style/aria-expanded mutation must not invalidate identity');
  assert.equal(res.states['/html/body/input[1]'], '[checked]');
  assert.equal(res.states['/html/body/button[1]'], '[selected]');
  assert.equal(res.states['/html/body/input[2]'], undefined, 'password inputs must never leak value');

  // Identity-bearing attribute mutation (e.g. id/href) MUST still invalidate
  evalInSandbox({ op: 'watch', marker: 'm2' });
  queued.push({ type: 'attributes', attributeName: 'id', target: btn, addedNodes: [], removedNodes: [] });
  const res2 = evalInSandbox({ paths: ['/html/body/button[1]'], marker: 'm2', includeStates: true });
  assert.equal(res2.identities['/html/body/button[1]'], null);
  assert.ok(recordedCallback);
});

test('paired snapshots show grounded CSS id hints on actionable elements', () => {
  const tree = '[0-1] button: Save\n[0-2] StaticText: Example';
  const identity = JSON.stringify(['BUTTON', [['id', 'save-draft']]]);
  assert.equal(formatPairedSnapshot(tree, false, undefined, { '0-1': identity, '0-2': identity }),
    '[0-1] button: Save [CSS #save-draft]\n[0-2] StaticText: Example');
});

test('formatPairedSnapshot preserves tail portal dialogs and floating controls even without <main>', () => {
  const rows = Array.from({ length: 180 }, (_, idx) => `  [0-${idx + 10}] row: Item row ${idx} ${'x'.repeat(85)}`).join('\n');
  const dialogTree = `[0-1] RootWebArea\n${rows}\n  [0-900] dialog: New Message\n    [0-901] textbox: Recipients\n    [0-902] button: Send`;
  const withDialog = formatPairedSnapshot(dialogTree, false);
  assert.match(withDialog, /\[Active overlay \/ portal at end of page\]/);
  assert.match(withDialog, /\[0-901\] textbox: Recipients/);
  assert.match(withDialog, /\[0-902\] button: Send/);

  const floatingTree = `[0-1] RootWebArea\n${rows}\n  [0-950] heading: Composer\n    [0-951] textbox: Subject\n    [0-952] button: Submit`;
  const withFloating = formatPairedSnapshot(floatingTree, false);
  assert.match(withFloating, /\[Tail \/ floating controls\]/);
  assert.match(withFloating, /\[0-951\] textbox: Subject/);
  assert.match(withFloating, /\[0-952\] button: Submit/);
});

test('guardedSnapshotAction dispatches trusted CDP mouse press/release with TOCTOU guard and synthetic fallback', async () => {
  const { browserTargetIdentity, guardedSnapshotAction } = await import('./stagehand/facade/target-identity.js');
  const dispatchedDomEvents = [];
  const winListeners = new Map();
  let clicked = 0;

  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
      this.defaultPrevented = false;
      this.stopped = false;
    }
    preventDefault() { this.defaultPrevented = true; }
    stopImmediatePropagation() { this.stopped = true; }
  }
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; }
    observe() {}
    takeRecords() { return []; }
    disconnect() {}
  }

  class FakeHTMLElement {
    constructor({ tag, text, attrs = {} }) {
      this.nodeType = 1;
      this.tagName = tag;
      this.textContent = text;
      this.isConnected = true;
      this.parentElement = null;
      this.labels = [];
      this.attributes = Object.entries(attrs).map(([name, value]) => ({ name, value }));
      this._attrs = attrs;
    }
    getAttribute(n) { return this._attrs[n] ?? null; }
    setAttribute(n, v) { this._attrs[n] = v; }
    removeAttribute(n) { delete this._attrs[n]; }
    matches() { return false; }
    closest() { return null; }
    contains(other) { return other === this; }
    scrollIntoView() {}
    getClientRects() { return [{ left: 100, top: 200, width: 80, height: 32 }]; }
    getBoundingClientRect() { return { left: 100, top: 200, right: 180, bottom: 232, width: 80, height: 32 }; }
    getRootNode() { return doc; }
    dispatchEvent(ev) { dispatchedDomEvents.push(ev.type); return true; }
    click() { clicked += 1; dispatchedDomEvents.push('el.click'); }
  }

  const targetEl = new FakeHTMLElement({ tag: 'BUTTON', text: 'Select Date', attrs: { id: 'date-btn' } });
  const fakeWin = {
    HTMLElement: FakeHTMLElement,
    SVGElement: class FakeSVGElement {},
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => ({ position: 'static', visibility: 'visible' }),
    scrollBy: () => {},
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
  };
  const doc = {
    nodeType: 9,
    defaultView: fakeWin,
    evaluate: expr => ({ singleNodeValue: expr === '/html/body/button[1]' ? targetEl : null }),
    elementFromPoint: () => targetEl,
  };
  targetEl.ownerDocument = doc;

  const sandbox = {
    window: fakeWin,
    document: doc,
    MutationObserver: FakeMutationObserver,
    XPathResult: { FIRST_ORDERED_NODE_TYPE: 9 },
    setTimeout: () => 1,
    clearTimeout: () => {},
    globalThis: {},
  };

  const cdpCalls = [];
  const fakePage = {
    async evaluate(fn, args) {
      return runInNewContext(`(${fn.toString()})(args)`, { ...sandbox, args });
    },
    async sendCDP(method, params) {
      cdpCalls.push({ method, params });
      if (params.type === 'mousePressed') {
        for (const fn of winListeners.get('pointerdown') || []) {
          fn({ type: 'pointerdown', target: targetEl, composedPath: () => [targetEl], preventDefault() {}, stopImmediatePropagation() {} });
        }
      }
    },
  };

  const expected = JSON.stringify(['BUTTON', [['id', 'date-btn']], 'Select Date', [], null]);
  const outcome = await guardedSnapshotAction(
    fakePage,
    browserTargetIdentity,
    { xpath: '/html/body/button[1]', expected },
    { op: 'click' },
    'marker-1',
    () => { throw new Error('locator should not be called for native pointer click'); },
  );
  assert.equal(outcome, 'ok');
  assert.deepEqual(cdpCalls.map(c => c.params.type), ['mousePressed', 'mouseReleased']);
  assert.equal(cdpCalls[0].params.x, 140);
  assert.equal(cdpCalls[0].params.y, 216);
  assert.equal(clicked, 0, 'delivered CDP click must not double-fire synthetic fallback');

  // If CDP does not deliver an event (e.g. background stub), synthetic pointer+mouse+click fallback executes safely
  const silentPage = {
    evaluate: fakePage.evaluate,
    async sendCDP() {},
  };
  const outcomeFallback = await guardedSnapshotAction(
    silentPage,
    browserTargetIdentity,
    { xpath: '/html/body/button[1]', expected },
    { op: 'click' },
    'marker-2',
    () => { throw new Error('unused'); },
  );
  assert.equal(outcomeFallback, 'ok');
  assert.deepEqual(dispatchedDomEvents, ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'el.click']);
  assert.equal(clicked, 1);
});

test('chunkTargetPaths & evaluateTargetIdentitiesChunked split oversized paths and survive Prototype.js Array.from override', async () => {
  const { browserTargetIdentity, chunkTargetPaths, evaluateTargetIdentitiesChunked } = await import('./stagehand/facade/target-identity.js');
  const paths = Array.from({ length: 300 }, (_, i) => `/html[1]/body[1]/div[2]/main[1]/table[1]/tbody[1]/tr[${i + 1}]/td[1]/select[1]`);
  const chunks = chunkTargetPaths(paths, 5000);
  assert.ok(chunks.length >= 4, `expected >= 4 chunks, got ${chunks.length}`);
  assert.deepEqual(chunks.flat(), paths);

  // 模拟 Prototype.js 将 Array.from 覆盖为忽略第 2 个 mapFn 参数的 $A，并且 label 携带循环引用对象（类似 KnockoutJS）
  const circularLabel = { textContent: 'Theme Name' };
  circularLabel.self = circularLabel;
  const makeEl = (idx) => ({
    nodeType: 1,
    tagName: 'SELECT',
    textContent: `Opt ${idx}`,
    value: `v${idx}`,
    selectedOptions: [{ textContent: `Opt ${idx}` }],
    name: `field_${idx}`,
    id: `id_${idx}`,
    isConnected: true,
    parentElement: null,
    labels: [circularLabel],
    attributes: [{ name: 'id', value: `id_${idx}` }, { name: 'name', value: `field_${idx}` }],
    getAttribute() { return null; },
    contains(other) { return other === this; },
    closest() { return null; },
  });
  const byPath = Object.fromEntries(paths.map((p, i) => [p, makeEl(i)]));
  const vm = await import('node:vm');
  class FakeObserver {
    observe() {}
    takeRecords() { return []; }
    disconnect() {}
  }
  const sandbox = {
    MutationObserver: FakeObserver,
    XPathResult: { FIRST_ORDERED_NODE_TYPE: 9 },
    setTimeout: () => 1,
    clearTimeout: () => {},
    document: { nodeType: 9, evaluate: expr => ({ singleNodeValue: byPath[expr] || null }) },
    globalThis: {},
  };
  const ctx = vm.createContext(sandbox);
  // 在沙箱内复现 Prototype.js 破坏 2 参 Array.from 的场景
  vm.runInContext('Array.from = function(iterable) { var out = []; for (var i = 0; i < iterable.length; i++) out.push(iterable[i]); return out; };', ctx);
  const phases = [];
  const fakePage = {
    async evaluate(fn, arg) {
      if (arg?.chunkPhase) phases.push(arg.chunkPhase);
      return vm.runInContext(`(${fn.toString()})(${JSON.stringify(arg)})`, ctx);
    },
  };
  await fakePage.evaluate(browserTargetIdentity, { op: 'watch', marker: 'm-chunk' });
  const result = await evaluateTargetIdentitiesChunked(fakePage, {
    paths,
    marker: 'm-chunk',
    includeStates: true,
    maxJsonBytes: 5000,
  });
  assert.equal(phases[0], 'first');
  assert.equal(phases[phases.length - 1], 'last');
  assert.equal(Object.keys(result.identities).length, paths.length);
  assert.ok(result.identities[paths[0]].includes('Theme Name'));
  assert.equal(result.states[paths[0]], '[val="Opt 0"]');
  assert.equal(sandbox.globalThis[Symbol.for('aap.snapshot.observer')], undefined, 'chunk cache must be cleaned up after last chunk');
});

test('collectSnapshotVisibleIds extracts exact bracketed snapshot IDs for visible-set pruning', async () => {
  const { collectSnapshotVisibleIds } = await import('./stagehand-paired-snapshot.mjs');
  const ids = collectSnapshotVisibleIds('[0-0] RootWebArea\n  [0-12] button Save [val="ok"]\n  [1-4-9] textbox Phone');
  assert.deepEqual([...ids].sort(), ['0-0', '0-12', '1-4-9']);
  assert.equal(collectSnapshotVisibleIds('').size, 0);
});

test('dispatchPointerAction rejects out-of-viewport pointer_click instead of silently clicking empty space', async () => {
  const { dispatchPointerAction } = await import('./pointer-actions.mjs');
  const fakePage = {
    async sendCDP() { throw new Error('must not dispatch out-of-viewport'); },
    async evaluate() { return { w: 1280, h: 800 }; },
  };
  await assert.rejects(
    dispatchPointerAction(fakePage, { op: 'pointer_click', x: 640, y: 1616 }),
    /POINTER_OUT_OF_VIEWPORT/,
  );
});

test('guardedSnapshotAction select handles in-page option selection and navigation-destroyed execution context cleanly', async () => {
  const { guardedSnapshotAction } = await import('./stagehand/facade/target-identity.js');
  const events = [];
  const selectEl = {
    tagName: 'SELECT',
    multiple: false,
    selectedIndex: 0,
    options: [
      { value: '10', textContent: '10 per page', selected: true },
      { value: '20', textContent: '20 per page', selected: false },
    ],
    dispatchEvent(ev) { events.push(ev.type); },
  };
  let evalCall = 0;
  const pageInPage = {
    url: () => 'http://127.0.0.1:7780/list',
    async evaluate(fn, arg) {
      evalCall += 1;
      if (evalCall === 1) return 'ok';
      if (evalCall === 2) {
        const prev = globalThis[Symbol.for('aap.action.guard')];
        globalThis[Symbol.for('aap.action.guard')] = { marker: arg.marker, element: selectEl };
        try { return fn(arg); } finally { globalThis[Symbol.for('aap.action.guard')] = prev; }
      }
      return 'ok';
    },
  };
  const okRes = await guardedSnapshotAction(pageInPage, () => 'ok', { xpath: '/select[1]', expected: 'x' }, { op: 'select', values: ['20 per page'] }, 'm-sel-1', () => ({ selectOption: async () => { throw new Error('should not hit locator fallback'); } }));
  assert.equal(okRes, 'ok');
  assert.equal(selectEl.selectedIndex, 1);
  assert.equal(selectEl.options[1].selected, true);
  assert.deepEqual(events, ['input', 'change']);

  // 触发 onchange 即时跳转导致 CDP -32000 Cannot find context with specified id 时视为导航成功而非报错
  let navCall = 0;
  const pageNav = {
    url: () => (navCall >= 2 ? 'http://127.0.0.1:7780/list?limit=20' : 'http://127.0.0.1:7780/list'),
    async evaluate() {
      navCall += 1;
      if (navCall === 1) return 'ok';
      if (navCall === 2) throw new Error('-32000 {"code":-32000,"message":"Cannot find context with specified id"}');
      return undefined;
    },
  };
  const navRes = await guardedSnapshotAction(pageNav, () => 'ok', { xpath: '/select[1]', expected: 'x' }, { op: 'select', values: ['20'] }, 'm-sel-2', () => ({ selectOption: async () => {} }));
  assert.equal(navRes, 'ok');
});

test('browserTargetIdentity anchors keyed records on data-* key attributes while preserving record-swap protection', async () => {
  const vm = await import('node:vm');
  const { browserTargetIdentity } = await import('./stagehand/facade/target-identity.js');
  const makeRow = (recordId, rowText) => {
    const attrs = recordId ? [{ name: 'data-record-id', value: recordId }] : [];
    const row = {
      nodeType: 1,
      tagName: 'TR',
      textContent: rowText,
      attributes: attrs,
      parentElement: null,
      matches: sel => sel.includes('tr'),
      cloneNode() { return { textContent: this.textContent, querySelectorAll: () => [] }; },
    };
    const input = {
      nodeType: 1,
      tagName: 'INPUT',
      textContent: '',
      attributes: [{ name: 'id', value: 'qty' }],
      parentElement: row,
      labels: [],
      isConnected: true,
    };
    return { row, input };
  };

  class FakeMO { observe() {} takeRecords() { return []; } disconnect() {} }
  const { row, input } = makeRow('order-101', 'Order 101 Pending');
  const sandbox = {
    MutationObserver: FakeMO,
    XPathResult: { FIRST_ORDERED_NODE_TYPE: 9 },
    setTimeout: () => 1,
    clearTimeout: () => {},
    document: { nodeType: 9, evaluate: () => ({ singleNodeValue: input }) },
    globalThis: {},
  };
  const ctx = vm.createContext(sandbox);
  const runId = arg => vm.runInContext(`(${browserTargetIdentity.toString()})(${JSON.stringify(arg)})`, ctx);

  runId({ op: 'watch', marker: 'w1' });
  const snap1 = runId({ paths: ['/html/body/tr[1]/input[1]'], marker: 'w1' });
  // 同记录行内文本微调（如角标/校验提示变化）不应误判为业务目标变更
  row.textContent = 'Order 101 Updated badge +1';
  runId({ op: 'watch', marker: 'w2' });
  const snap2 = runId({ paths: ['/html/body/tr[1]/input[1]'], marker: 'w2' });
  assert.equal(snap1['/html/body/tr[1]/input[1]'], snap2['/html/body/tr[1]/input[1]']);

  // 但业务主键 data-record-id 切换时必须立刻拦截
  row.attributes[0].value = 'order-202';
  runId({ op: 'watch', marker: 'w3' });
  const snap3 = runId({ paths: ['/html/body/tr[1]/input[1]'], marker: 'w3' });
  assert.notEqual(snap1['/html/body/tr[1]/input[1]'], snap3['/html/body/tr[1]/input[1]']);
});

test('waitForPairedNavigation returns immediately without networkidle stall on SPA hash-only transitions', async () => {
  const start = 'https://example.test/app#/step1';
  const origins = ['https://example.test'];
  const signal = new AbortController().signal;
  assert.equal(isPageLink('https://example.test/app#/step2', start, origins), true);

  let url = start;
  const waits = [];
  const page = {
    url: () => url,
    evaluate: async () => url,
    waitForLoadState: async (...args) => { waits.push(args); },
  };
  setTimeout(() => { url = 'https://example.test/app#/step2'; }, 5);
  const t0 = performance.now();
  const navigated = await waitForPairedNavigation(page, start, true, origins, signal);
  const elapsedMs = performance.now() - t0;
  assert.equal(navigated, true);
  assert.deepEqual(waits, []);
  assert.ok(elapsedMs < 300, `Expected hash-only SPA settle to return quickly, took ${elapsedMs}ms`);
});
