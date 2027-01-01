import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { registerHooks } from 'node:module';
import { z } from 'zod';
import { runBrowserBatch } from './browser-batch.mjs';
import { createAapHub } from '../hub.mjs';
import { openStateKernel } from '../shared/state-kernel.mjs';
import { listenLoopback } from './test/loopback-port.mjs';

// ---------------------------------------------------------------------------
// Minimal fake DOM/window so the real page-side resolver in browser-batch.mjs
// runs without Playwright or a real browser (loopback fixture only).
// ---------------------------------------------------------------------------

function splitTopLevel(value, delimiter) {
  const parts = [];
  let bracket = 0;
  let paren = 0;
  let buf = '';
  for (const ch of String(value || '')) {
    if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    else if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    if (ch === delimiter && bracket === 0 && paren === 0) {
      parts.push(buf.trim());
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts.filter(Boolean);
}

function splitDescendant(value) {
  const parts = [];
  let bracket = 0;
  let paren = 0;
  let buf = '';
  for (const ch of String(value || '')) {
    if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    else if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    if (/\s/.test(ch) && bracket === 0 && paren === 0) {
      if (buf.trim()) {
        parts.push(buf.trim());
        buf = '';
      }
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts;
}

function matchAttr(el, name, op, value) {
  const attr = name.toLowerCase();
  if (!op) {
    if (attr === 'class') return Boolean(el.className);
    return el.hasAttribute(attr);
  }
  const actual = attr === 'class' ? el.className : el.getAttribute(attr);
  if (actual === null) return false;
  if (op === '=') return actual === value;
  if (op === '~=') return String(actual).split(/\s+/).includes(value);
  return false;
}

function matchesCompound(el, raw) {
  let part = String(raw || '').trim();
  if (!part) return false;
  const chain = splitDescendant(part);
  if (chain.length > 1) {
    const last = chain[chain.length - 1];
    if (!matchesCompound(el, last)) return false;
    let cur = el.parentElement;
    for (let i = chain.length - 2; i >= 0; i -= 1) {
      while (cur && !matchesCompound(cur, chain[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }
  const nots = [];
  part = part.replace(/:not\(([^)]*)\)/g, (_, inner) => {
    nots.push(inner);
    return '';
  });
  let requireDisabled = false;
  if (part.includes(':disabled')) {
    requireDisabled = true;
    part = part.replace(/:disabled/g, '');
  }
  if (/:/.test(part)) return false;
  let rest = part;
  const tagMatch = /^([a-zA-Z*][a-zA-Z0-9-]*)/.exec(rest);
  if (tagMatch) {
    const tag = tagMatch[1].toLowerCase();
    rest = rest.slice(tagMatch[0].length);
    if (tag !== '*' && el.tagName.toLowerCase() !== tag) return false;
  }
  const attrRe = /\[([^\]=~*^$|]+)(?:([~*^$|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  let am;
  while ((am = attrRe.exec(rest))) {
    const name = am[1].trim();
    const op = am[2];
    const value = am[3] ?? am[4] ?? am[5] ?? '';
    if (!matchAttr(el, name, op, value)) return false;
  }
  const leftover = rest.replace(attrRe, '');
  const idRe = /#([a-zA-Z0-9_-]+)/g;
  let im;
  while ((im = idRe.exec(leftover))) {
    if (el.id !== im[1]) return false;
  }
  const classRe = /\.([a-zA-Z0-9_-]+)/g;
  const classes = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
  let cm;
  while ((cm = classRe.exec(leftover))) {
    if (!classes.has(cm[1])) return false;
  }
  if (leftover.replace(idRe, '').replace(classRe, '').trim() !== '') return false;
  if (requireDisabled && !el.hasAttribute('disabled')) return false;
  for (const inner of nots) {
    if (matchesCompound(el, inner)) return false;
  }
  return true;
}

function matchesSelector(el, selector) {
  if (!el || el.nodeType !== 1) return false;
  return splitTopLevel(selector, ',').some(part => matchesCompound(el, part));
}

function createFakeDom(initialUrl = 'http://127.0.0.1/') {
  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.defaultPrevented = false;
    }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() {}
  }
  class FakeMouseEvent extends FakeEvent {}
  class FakePointerEvent extends FakeMouseEvent {}
  class FakeKeyboardEvent extends FakeEvent {}
  class FakeInputEvent extends FakeEvent {}
  class FakeDragEvent extends FakeEvent {}
  class FakeDataTransfer {}

  class FakeHTMLElement {
    constructor(tag, attrs = {}, text = '') {
      this.nodeType = 1;
      this.tagName = String(tag).toUpperCase();
      this._attrs = {};
      for (const [key, value] of Object.entries(attrs || {})) {
        if (value === undefined || value === null || value === false) continue;
        this._attrs[key.toLowerCase()] = value === true ? '' : String(value);
      }
      this.id = this._attrs.id || '';
      this.className = this._attrs.class || '';
      this._text = String(text ?? '');
      this._children = [];
      this.parentElement = null;
      this.parentNode = null;
      this.ownerDocument = null;
      this.isConnected = false;
      this.isContentEditable = false;
      this.scrollLeft = 0;
      this.scrollTop = 0;
      this.scrollWidth = 800;
      this.scrollHeight = 600;
      this.clientWidth = 800;
      this.clientHeight = 600;
      this._style = { display: 'block', visibility: 'visible', opacity: '1', overflowX: 'visible', overflowY: 'visible' };
      this._rect = { left: 10, top: 10, width: 100, height: 32, right: 110, bottom: 42 };
      this.onClick = null;
    }
    get textContent() {
      return [this._text, ...this._children.map(child => child.textContent)].filter(Boolean).join(' ');
    }
    set textContent(value) { this._text = String(value ?? ''); }
    get innerText() { return this.textContent; }
    set innerText(value) { this._text = String(value ?? ''); }
    get children() { return this._children; }
    getAttribute(name) {
      const key = String(name).toLowerCase();
      return Object.hasOwn(this._attrs, key) ? this._attrs[key] : null;
    }
    hasAttribute(name) { return Object.hasOwn(this._attrs, String(name).toLowerCase()); }
    setAttribute(name, value) {
      const key = String(name).toLowerCase();
      this._attrs[key] = String(value);
      if (key === 'id') this.id = String(value);
      if (key === 'class') this.className = String(value);
    }
    removeAttribute(name) {
      const key = String(name).toLowerCase();
      delete this._attrs[key];
      if (key === 'id') this.id = '';
      if (key === 'class') this.className = '';
    }
    appendChild(child) {
      child.parentElement = this;
      child.parentNode = this;
      this._children.push(child);
      return child;
    }
    contains(other) {
      for (let cur = other; cur; cur = cur.parentElement) {
        if (cur === this) return true;
      }
      return false;
    }
    matches(selector) { return matchesSelector(this, selector); }
    closest(selector) {
      for (let cur = this; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (matchesSelector(cur, selector)) return cur;
      }
      return null;
    }
    getClientRects() {
      if (this._style.display === 'none' || this._style.visibility !== 'visible' || Number(this._style.opacity) === 0) return [];
      return [{ ...this._rect }];
    }
    getBoundingClientRect() { return { ...this._rect }; }
    scrollIntoView() {}
    scrollBy() {}
    focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
    blur() {}
    dispatchEvent() { return true; }
    addEventListener() {}
    removeEventListener() {}
    click() {
      if (typeof this.onClick === 'function') this.onClick(this);
    }
    getRootNode() { return this.ownerDocument; }
  }
  class FakeInputElement extends FakeHTMLElement {
    constructor(attrs = {}, text = '') {
      super('input', attrs, text);
      this.type = String(this.getAttribute('type') || 'text').toLowerCase();
      this._value = String(attrs?.value ?? '');
      this.checked = Boolean(attrs?.checked);
    }
    get value() { return this._value; }
    set value(next) { this._value = String(next ?? ''); }
  }
  class FakeTextAreaElement extends FakeHTMLElement {
    constructor(attrs = {}, text = '') {
      super('textarea', attrs, text);
      this._value = String(attrs?.value ?? '');
    }
    get value() { return this._value; }
    set value(next) { this._value = String(next ?? ''); }
  }
  class FakeSelectElement extends FakeHTMLElement {
    constructor(attrs = {}, text = '') {
      super('select', attrs, text);
      this.options = [];
      this.multiple = false;
    }
  }
  class FakeButtonElement extends FakeHTMLElement {
    constructor(attrs = {}, text = '') {
      super('button', attrs, text);
      this.type = String(this.getAttribute('type') || 'submit').toLowerCase();
    }
  }
  class FakeAnchorElement extends FakeHTMLElement {
    constructor(attrs = {}, text = '') {
      super('a', attrs, text);
    }
    get href() { return this.getAttribute('href') || ''; }
  }
  class FakeSVGElement extends FakeHTMLElement {}

  let currentUrl = initialUrl;
  const elements = [];
  const body = new FakeHTMLElement('body', {}, '');
  const documentElement = new FakeHTMLElement('html', {}, '');
  const doc = {
    nodeType: 9,
    documentElement,
    body,
    activeElement: body,
    readyState: 'complete',
    title: 'Loopback Fixture',
    location: null,
    defaultView: null,
    getElementById(id) { return elements.find(el => el.id === id) || null; },
    querySelectorAll(selector) { return elements.filter(el => matchesSelector(el, selector)); },
    querySelector(selector) { return elements.find(el => matchesSelector(el, selector)) || null; },
    elementFromPoint() { return null; },
    createRange() { return { selectNodeContents() {} }; },
    execCommand() { return true; },
    addEventListener() {},
    removeEventListener() {},
  };
  documentElement.ownerDocument = doc;
  body.ownerDocument = doc;
  documentElement.appendChild(body);
  const locationFor = () => ({ href: currentUrl, origin: new URL(currentUrl).origin });
  Object.defineProperty(doc, 'location', { get: locationFor });

  const fakeWin = {
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    HTMLElement: FakeHTMLElement,
    SVGElement: FakeSVGElement,
    HTMLInputElement: FakeInputElement,
    HTMLTextAreaElement: FakeTextAreaElement,
    HTMLSelectElement: FakeSelectElement,
    HTMLButtonElement: FakeButtonElement,
    HTMLAnchorElement: FakeAnchorElement,
    Event: FakeEvent,
    MouseEvent: FakeMouseEvent,
    PointerEvent: FakePointerEvent,
    KeyboardEvent: FakeKeyboardEvent,
    InputEvent: FakeInputEvent,
    DragEvent: FakeDragEvent,
    DataTransfer: FakeDataTransfer,
    CSS: { escape: value => String(value) },
    localStorage: { clear() {} },
    sessionStorage: { clear() {} },
    parent: null,
    frameElement: null,
    getComputedStyle(el) {
      return el?._style || { display: 'block', visibility: 'visible', opacity: '1', overflowX: 'visible', overflowY: 'visible' };
    },
    getSelection() { return null; },
  };
  Object.defineProperty(fakeWin, 'location', { get: locationFor });
  doc.defaultView = fakeWin;

  function createElement(tag, attrs = {}, text = '', onClick = null) {
    let el;
    if (tag === 'input') el = new FakeInputElement(attrs, text);
    else if (tag === 'textarea') el = new FakeTextAreaElement(attrs, text);
    else if (tag === 'select') el = new FakeSelectElement(attrs, text);
    else if (tag === 'button') el = new FakeButtonElement(attrs, text);
    else if (tag === 'a') el = new FakeAnchorElement(attrs, text);
    else el = new FakeHTMLElement(tag, attrs, text);
    if (typeof onClick === 'function') el.onClick = onClick;
    return el;
  }

  function add(tagOrEl, attrs = {}, text = '', onClick = null) {
    const el = typeof tagOrEl === 'string' ? createElement(tagOrEl, attrs, text, onClick) : tagOrEl;
    el.ownerDocument = doc;
    el.isConnected = true;
    elements.push(el);
    body.appendChild(el);
    return el;
  }

  function remove(el) {
    if (!el) return;
    const idx = elements.indexOf(el);
    if (idx >= 0) elements.splice(idx, 1);
    el.isConnected = false;
    el.parentElement = null;
    el.parentNode = null;
    body._children = body._children.filter(child => child !== el);
  }

  function removeById(id) {
    for (const el of [...elements]) {
      if (el.id === id) remove(el);
    }
  }

  function clear() {
    for (const el of elements) {
      el.isConnected = false;
      el.parentElement = null;
      el.parentNode = null;
    }
    elements.length = 0;
    body._children = [];
    doc.activeElement = body;
  }

  function setUrl(next) { currentUrl = String(next); }

  function makeContext(extra = {}) {
    return {
      ...extra,
      window: fakeWin,
      document: doc,
      location: locationFor(),
      URL,
      Event: FakeEvent,
      MouseEvent: FakeMouseEvent,
      PointerEvent: FakePointerEvent,
      KeyboardEvent: FakeKeyboardEvent,
      InputEvent: FakeInputEvent,
      DragEvent: FakeDragEvent,
      DataTransfer: FakeDataTransfer,
      setTimeout,
      clearTimeout,
    };
  }

  return {
    doc,
    win: fakeWin,
    elements,
    add,
    remove,
    removeById,
    clear,
    setUrl,
    getUrl: () => currentUrl,
    makeContext,
    createElement,
    setStyle(el, patch) { Object.assign(el._style, patch); },
  };
}

function makeFakePage(dom, { onAfterEvaluate } = {}) {
  let currentUrl = dom.getUrl();
  const page = {
    url: () => currentUrl,
    async goto(url) {
      currentUrl = String(url);
      dom.setUrl(currentUrl);
      return { status: 200 };
    },
    async waitForLoadState() {},
    async title() { return 'Loopback Fixture'; },
    async sendCDP() { return {}; },
    async evaluate(fn, arg) {
      if (typeof fn === 'string') {
        return vm.runInNewContext(fn, dom.makeContext());
      }
      if (fn?.name === 'controlInPage') {
        return { seq: 0, stamp: 1, busy: false, background: false, command: '', locked: false };
      }
      if (fn?.name === 'capturePageStateTelemetryInPage') {
        return { alerts: [], dialogs: [], accessGate: null };
      }
      if (fn?.name === 'extractInteractiveMapInPage') {
        return { elements: [], totalVisibleCandidates: 0, url: currentUrl, title: 'Loopback Fixture' };
      }
      if (arg && typeof arg === 'object' && arg.step) {
        const context = dom.makeContext({ arg });
        const result = await vm.runInNewContext(`(${fn.toString()})(arg)`, context);
        if (typeof onAfterEvaluate === 'function') await onAfterEvaluate(arg);
        return result;
      }
      return vm.runInNewContext(`(${fn.toString()})(arg)`, dom.makeContext({ arg }));
    },
  };
  return page;
}

function makeSession(dom, { onAfterEvaluate } = {}) {
  const page = makeFakePage(dom, { onAfterEvaluate });
  return {
    page,
    getDiagnostics: async () => ({
      capturedRequests: [],
      wsMutations: [],
      failedRequests: [],
      pageErrors: [],
      consoleErrors: [],
    }),
    finish: async () => ({ status: 'closed' }),
    isTransportClosed: () => false,
  };
}

// ---------------------------------------------------------------------------
// Loopback HTTP fixture servers (127.0.0.1 only, ephemeral port)
// ---------------------------------------------------------------------------

async function startLoopbackServer(handler) {
  const server = createServer(handler);
  const port = await listenLoopback(server);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try { return JSON.parse(text); } catch { return {}; }
}

function json(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

// ---------------------------------------------------------------------------
// Direct browser_batch tool harness with the real direct-tools handler.
// Only the native Chrome transport + MCP SDK server class are stubbed.
// ---------------------------------------------------------------------------

let directToolsModule = null;

async function getDirectToolsModule() {
  if (directToolsModule) return directToolsModule;
  globalThis.__aapKr12MockSessionFactory = () => {
    throw new Error('KR12 mock session factory was not configured by the test.');
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@modelcontextprotocol/sdk/server/mcp.js') {
        const source = 'export class McpServer { registerTool() {} }';
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      }
      if (specifier === './stagehand-native-client.mjs' && context.parentURL?.includes('direct-tools.mjs')) {
        const source = [
          'export async function probeNativeProvider() { return { reachable: true }; }',
          'export async function notifyNativeProviderHeaderSync() { return { synced: false, reason: "mock" }; }',
          'export async function listNativeBrowserTabs() { return { ok: true, provider: "paired-test", focusedWindowId: 1, tabs: [] }; }',
          'export async function connectStagehandNative(opts) { return globalThis.__aapKr12MockSessionFactory(opts); }',
        ].join('\n');
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  try {
    directToolsModule = await import('./direct-tools.mjs?kr12-drift-reentry=1');
  } finally {
    hooks.deregister();
  }
  return directToolsModule;
}

async function createBrowserBatchHandler({ tempRoot, makeSessionFn }) {
  const { registerDirectBrowserTools } = await getDirectToolsModule();
  globalThis.__aapKr12MockSessionFactory = () => makeSessionFn();
  const tools = new Map();
  const fakeServer = { registerTool: (name, meta, handler) => tools.set(name, { meta, handler }) };
  registerDirectBrowserTools({
    server: fakeServer,
    config: {
      browserProviders: [{ name: 'paired-test', transport: 'stagehand-native', default: true, enabled: true, origins: ['*'] }],
    },
    configFile: path.join(tempRoot, 'local.json'),
    recoveryRoot: path.join(tempRoot, 'recovery'),
    tasks: { signal: new AbortController().signal },
    schemas: {
      startUrl: z.url({ protocol: /^https?$/ }),
      mockRouteSchema: z.object({ urlPattern: z.string() }),
      viewportSchema: z.object({ width: z.number(), height: z.number() }),
      clipRectSchema: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
      colorSchemeSchema: z.enum(['light', 'dark']),
    },
    compactDiagnostics: diagnostics => diagnostics,
    summarizeDiagnosticsCounts: () => null,
  });
  return tools.get('browser_batch').handler;
}

async function withTempAapEnv(t, prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const prevDataDir = process.env.AAP_DATA_DIR;
  const prevStateDb = process.env.AAP_STATE_DB;
  process.env.AAP_DATA_DIR = dir;
  process.env.AAP_STATE_DB = path.join(dir, 'state', 'aap.db');
  const kernel = openStateKernel({ env: process.env });
  t.after(async () => {
    try { kernel.close(); } catch {}
    if (prevDataDir === undefined) delete process.env.AAP_DATA_DIR;
    else process.env.AAP_DATA_DIR = prevDataDir;
    if (prevStateDb === undefined) delete process.env.AAP_STATE_DB;
    else process.env.AAP_STATE_DB = prevStateDb;
    delete globalThis.__aapKr12MockSessionFactory;
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, kernel };
}

function createHub({ kernel, browserBatchHandler, calls, l2Handler }) {
  return createAapHub({
    kernel,
    env: process.env,
    probeGateway: async () => ({ available: true }),
    callDownstream: async (kind, toolName, args, ctx) => {
      calls?.push({ kind, toolName, args, ctx });
      if (toolName === 'browser_batch') {
        return await browserBatchHandler(args, { signal: new AbortController().signal });
      }
      if (toolName === 'browser_task') {
        if (typeof l2Handler === 'function') return await l2Handler(args);
        const payload = { ok: true, completed: true, answer: 'L2 fallback', sources: [args.startUrl] };
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }
      throw new Error(`Unexpected downstream tool: ${toolName}`);
    },
  });
}

// ---------------------------------------------------------------------------
// Test 1: selector target replacement fails closed; explicit rebind reports drift.
// ---------------------------------------------------------------------------

test('browser_batch selector conflict fails closed, duplicate names are ambiguous, and explicit semantic rebind reports drift', async () => {
  const dom = createFakeDom('http://127.0.0.1:9/form');
  let submitClicks = 0;
  let otherClicks = 0;
  const renderForm = () => {
    dom.clear();
    dom.add('input', { id: 'name', name: 'name', type: 'text', placeholder: '姓名' });
    dom.add('button', { id: 'submit', name: 'submit' }, '提交', () => { submitClicks += 1; });
    dom.add('button', { id: 'other', name: 'other' }, '提交', () => { otherClicks += 1; });
  };
  renderForm();
  const page = makeFakePage(dom);
  const signal = new AbortController().signal;

  // 1) #submit is replaced by a different control while a new same-name control appears elsewhere.
  dom.doc.getElementById('submit').innerText = '删除';
  const steps = [{ op: 'click', selector: '#submit', target: { role: 'button', name: '提交' }, timeoutMs: 300 }];
  await assert.rejects(
    () => runBrowserBatch(page, steps, 'http://127.0.0.1:9/form', signal),
    err => {
      assert.equal(err.code, 'BATCH_TARGET_CHANGED');
      assert.equal(err.batch?.effect, 'not_dispatched');
      assert.equal(err.batch?.failedStep, 1);
      return true;
    },
  );
  assert.equal(submitClicks, 0, 'replaced selector target must not be clicked');
  assert.equal(otherClicks, 0, 'a same-name control elsewhere must not be clicked when the selector still matches another control');

  // 2) Multiple visible selector matches narrowed by semantic target to two candidates -> ambiguous.
  const dupDom = createFakeDom('http://127.0.0.1:9/form');
  let dupClicks = 0;
  dupDom.add('button', { id: 'submit', name: 'submit' }, '提交', () => { dupClicks += 1; });
  dupDom.add('button', { id: 'other', name: 'other' }, '提交', () => { dupClicks += 1; });
  const dupPage = makeFakePage(dupDom);
  await assert.rejects(
    () => runBrowserBatch(dupPage, [{ op: 'click', selector: 'button', target: { role: 'button', name: '提交' }, timeoutMs: 300 }], 'http://127.0.0.1:9/form', signal),
    err => {
      assert.equal(err.code, 'BATCH_TARGET_AMBIGUOUS');
      assert.equal(err.batch?.effect, 'not_dispatched');
      return true;
    },
  );
  assert.equal(dupClicks, 0);

  // 3) Selector is removed entirely: explicit semantic re-location is allowed and reported as drift.
  dom.removeById('submit');
  otherClicks = 0;
  const rebound = await runBrowserBatch(page, steps, 'http://127.0.0.1:9/form', signal);
  assert.equal(otherClicks, 1);
  assert.equal(rebound.steps[0].matchedBy, 'semantic');
  assert.equal(rebound.steps[0].resolvedSelector, '#other');
  assert.equal(rebound.driftDetected?.length, 1);
  assert.equal(rebound.driftDetected[0].oldSelector, '#submit');
  assert.equal(rebound.driftDetected[0].resolvedSelector, '#other');

  // 4) Same identity check applies to fill inputs: placeholder/label mismatch fails closed.
  const fillDom = createFakeDom('http://127.0.0.1:9/form');
  const wrongInput = fillDom.add('input', { id: 'name', name: 'name', type: 'text', placeholder: '公司' });
  const newInput = fillDom.add('input', { id: 'name-new', name: 'name-new', type: 'text', placeholder: '姓名' });
  const fillPage = makeFakePage(fillDom);
  await assert.rejects(
    () => runBrowserBatch(
      fillPage,
      [{ op: 'fill', selector: '#name', target: { role: 'textbox', placeholder: '姓名' }, value: 'Alice', timeoutMs: 300 }],
      'http://127.0.0.1:9/form',
      signal,
    ),
    err => {
      assert.equal(err.code, 'BATCH_TARGET_CHANGED');
      assert.equal(err.batch?.effect, 'not_dispatched');
      return true;
    },
  );
  assert.equal(wrongInput.value, '');
  assert.equal(newInput.value, '');
});

test('humanize fill semantic rebind reports driftDetected', async () => {
  const dom = createFakeDom('http://127.0.0.1:9/form');
  const reboundInput = dom.add('input', { id: 'name-new', name: 'name-new', type: 'text', placeholder: '姓名' });
  const page = makeFakePage(dom);
  const humanize = {
    config: { enabled: true, cursor: false, scrolling: false, typing: true },
    async pressAndReleaseAt() {},
    async typeViaCdp(value) { reboundInput.value = value; },
    async postActionPause() {},
  };
  const result = await runBrowserBatch(
    page,
    [{ op: 'fill', selector: '#name', target: { role: 'textbox', placeholder: '姓名' }, value: 'Alice', timeoutMs: 300 }],
    'http://127.0.0.1:9/form',
    new AbortController().signal,
    { humanize },
  );
  assert.equal(reboundInput.value, 'Alice');
  assert.equal(result.steps[0].matchedBy, 'semantic');
  assert.equal(result.steps[0].resolvedSelector, '#name-new');
  assert.equal(result.driftDetected?.length, 1);
  assert.deepEqual(result.driftDetected[0], {
    stepIndex: 1,
    op: 'fill',
    oldSelector: '#name',
    resolvedSelector: '#name-new',
  });
});

// ---------------------------------------------------------------------------
// Test 2: raw-coordinate recipes are refused before dispatch (fail closed / L2 fallback).
// ---------------------------------------------------------------------------

test('browser recipe fast-path refuses raw-coordinate steps before dispatch and falls back only when allowed', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-kr12-coord-');
  const calls = [];
  const hub = createHub({
    kernel,
    calls,
    browserBatchHandler: async () => {
      throw new Error('raw-coordinate recipe must not dispatch browser_batch');
    },
  });
  t.after(async () => { await hub.close(); });

  const saved = await hub.callTool('aap_recipe', {
    op: 'save',
    name: 'canvas-pointer-click',
    domain: 'browser',
    description: 'Click a canvas coordinate',
    steps: [{ op: 'pointer_click', x: 120, y: 80 }],
  });
  assert.equal(saved.isError, undefined);

  const refused = await hub.callTool('browser_task', {
    goal: 'Click canvas',
    startUrl: 'https://app.example.test/canvas',
    advanced: { recipe: 'canvas-pointer-click', fallbackToL2: false },
  });
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.error.code, 'RECIPE_UNSAFE_COORDINATE_STEP');
  assert.equal(refused.structuredContent.operationId, undefined);
  assert.equal(calls.length, 0);

  const fallback = await hub.callTool('browser_task', {
    goal: 'Click canvas',
    startUrl: 'https://app.example.test/canvas',
    advanced: { recipe: 'canvas-pointer-click' },
  });
  assert.equal(fallback.isError, undefined);
  assert.equal(fallback.structuredContent.executionPath, 'l2_after_recipe_fallback');
  assert.equal(fallback.structuredContent.recipeFallback.reason, 'RECIPE_UNSAFE_COORDINATE_STEP');
  const fallbackOpId = fallback.structuredContent.operationId;
  assert.match(fallbackOpId, /^recipe_replay_[a-f0-9]{24}$/);
  assert.equal(fallback.structuredContent.recipeFallback.operationId, fallbackOpId);
  const status = await hub.callTool('aap_resume', { op: 'status', operationId: fallbackOpId });
  assert.equal(status.structuredContent.operation.state, 'applied');
  const replay = await hub.callTool('browser_task', {
    goal: 'Click canvas',
    startUrl: 'https://app.example.test/canvas',
    advanced: { recipe: 'canvas-pointer-click' },
  });
  assert.equal(replay.isError, true);
  assert.equal(replay.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(replay.structuredContent.operationId, fallbackOpId);
  assert.deepEqual(calls.map(call => call.toolName), ['browser_task']);
});

// ---------------------------------------------------------------------------
// Test 3: write recipe replay ledger (mock downstream): applied / unknown / not_dispatched,
// read-only recipes remain repeatable.
// ---------------------------------------------------------------------------

test('browser recipe write replay is deduplicated by ledger while read-only recipes stay repeatable', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-kr12-ledger-');
  const calls = [];
  let mode = 'ok';
  const hub = createHub({
    kernel,
    calls,
    browserBatchHandler: async args => {
      if (mode === 'ok') {
        const payload = {
          ok: true,
          finalUrl: 'https://app.example.test/orders/done',
          completedSteps: args.steps.length,
          steps: args.steps.map(step => ({ op: step.op, ...(step.op === 'read' ? { text: '已提交' } : {}) })),
        };
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }
      if (mode === 'uncertain') {
        const payload = {
          ok: false,
          dispatchUncertain: true,
          effect: 'unknown',
          error: { code: 'RECONCILIATION_REQUIRED', message: 'Write may have reached the site.', effect: 'unknown' },
        };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }
      if (mode === 'drift') {
        const payload = {
          ok: false,
          effect: 'not_dispatched',
          failedStep: 2,
          error: { code: 'BATCH_TARGET_CHANGED', message: 'Target changed before the action.' },
        };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }
      if (mode === 'timeout') throw new Error('Downstream MCP timeout for tools/call');
      throw new Error(`Unexpected mode: ${mode}`);
    },
  });
  t.after(async () => { await hub.close(); });

  await hub.callTool('aap_recipe', {
    op: 'save',
    name: 'submit-order-form',
    domain: 'browser',
    description: 'Submit an order form',
    steps: [
      { op: 'fill', selector: '#name', target: { role: 'textbox', placeholder: '姓名' }, value: '{{name}}' },
      { op: 'click', selector: '#submit', target: { role: 'button', name: '提交' } },
      { op: 'read', selector: '#status' },
    ],
  });
  await hub.callTool('aap_recipe', {
    op: 'save',
    name: 'read-order-status',
    domain: 'browser',
    description: 'Read order status',
    steps: [{ op: 'read', selector: '#status' }],
  });

  const baseArgs = {
    goal: 'Submit order',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'submit-order-form', recipeParams: { name: 'Alice' }, fallbackToL2: false },
  };

  // 1) Applied write is recorded; same replay is suppressed.
  mode = 'ok';
  calls.length = 0;
  const first = await hub.callTool('browser_task', baseArgs);
  assert.equal(first.isError, undefined);
  assert.equal(first.structuredContent.executionPath, 'recipe_fast_path');
  const opId = first.structuredContent.operationId;
  assert.match(opId, /^recipe_replay_[a-f0-9]{24}$/);
  assert.equal(calls.length, 1);
  const status = await hub.callTool('aap_resume', { op: 'status', operationId: opId });
  assert.equal(status.structuredContent.operation.state, 'applied');
  assert.equal(status.structuredContent.operation.effect, 'applied');

  const replay = await hub.callTool('browser_task', baseArgs);
  assert.equal(replay.isError, true);
  assert.equal(replay.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(replay.structuredContent.operationId, opId);
  assert.equal(replay.structuredContent.operation.state, 'applied');
  assert.equal(calls.length, 1, 'applied recipe must not dispatch browser_batch again');

  // 2) Different params produce a different operation and are allowed.
  const second = await hub.callTool('browser_task', {
    ...baseArgs,
    advanced: { ...baseArgs.advanced, recipeParams: { name: 'Bob' } },
  });
  assert.equal(second.isError, undefined);
  assert.notEqual(second.structuredContent.operationId, opId);
  assert.equal(calls.length, 2);

  // 3) Uncertain write blocks replay until reconciliation; reconcile applied keeps it blocked.
  mode = 'uncertain';
  calls.length = 0;
  const uncertainArgs = {
    ...baseArgs,
    advanced: { ...baseArgs.advanced, recipeParams: { name: 'Carol' } },
  };
  const uncertain = await hub.callTool('browser_task', uncertainArgs);
  assert.equal(uncertain.isError, true);
  assert.equal(uncertain.structuredContent.effect, 'unknown');
  const uncertainOpId = uncertain.structuredContent.operationId;
  assert.match(uncertainOpId, /^recipe_replay_[a-f0-9]{24}$/);
  assert.equal(calls.length, 1);
  const uncertainStatus = await hub.callTool('aap_resume', { op: 'status', operationId: uncertainOpId });
  assert.equal(uncertainStatus.structuredContent.operation.effect, 'unknown');

  const blocked = await hub.callTool('browser_task', uncertainArgs);
  assert.equal(blocked.isError, true);
  assert.equal(blocked.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(blocked.structuredContent.operationId, uncertainOpId);
  assert.equal(calls.length, 1, 'uncertain write must not be replayed');

  const reconciled = await hub.callTool('aap_resume', { op: 'reconcile_confirm', operationId: uncertainOpId, confirmedEffect: 'applied' });
  assert.equal(reconciled.isError, undefined);
  assert.equal(reconciled.structuredContent.operation.state, 'applied');
  const afterReconcile = await hub.callTool('browser_task', uncertainArgs);
  assert.equal(afterReconcile.isError, true);
  assert.equal(afterReconcile.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(calls.length, 1);

  // 4) Deterministic not-dispatched failure stays retryable; success then locks it.
  mode = 'drift';
  calls.length = 0;
  const retryArgs = {
    ...baseArgs,
    advanced: { ...baseArgs.advanced, recipeParams: { name: 'Dave' } },
  };
  const drift = await hub.callTool('browser_task', retryArgs);
  assert.equal(drift.isError, true);
  assert.equal(drift.structuredContent.error.code, 'BATCH_TARGET_CHANGED');
  const retryOpId = drift.structuredContent.operationId;
  assert.equal(calls.length, 1);
  const driftStatus = await hub.callTool('aap_resume', { op: 'status', operationId: retryOpId });
  assert.equal(driftStatus.structuredContent.operation.effect, 'not_dispatched');

  mode = 'ok';
  const retried = await hub.callTool('browser_task', retryArgs);
  assert.equal(retried.isError, undefined);
  assert.equal(retried.structuredContent.operationId, retryOpId);
  assert.equal(calls.length, 2);
  const retryBlocked = await hub.callTool('browser_task', retryArgs);
  assert.equal(retryBlocked.isError, true);
  assert.equal(retryBlocked.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(calls.length, 2);

  // 5) Pure read recipe replay never reserves a write operation and stays repeatable.
  mode = 'ok';
  calls.length = 0;
  const readArgs = {
    goal: 'Read order status',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'read-order-status', recipeParams: {}, fallbackToL2: false },
  };
  for (let i = 0; i < 3; i += 1) {
    const readRes = await hub.callTool('browser_task', readArgs);
    assert.equal(readRes.isError, undefined);
    assert.equal(readRes.structuredContent.executionPath, 'recipe_fast_path');
    assert.equal(readRes.structuredContent.operationId, undefined);
  }
  assert.equal(calls.length, 3);

  // 6) Dispatch timeout keeps the write ledger unknown and returns a reconcile handle.
  mode = 'timeout';
  calls.length = 0;
  const timeoutArgs = {
    ...baseArgs,
    advanced: { ...baseArgs.advanced, recipeParams: { name: 'Eve' } },
  };
  const timedOut = await hub.callTool('browser_task', timeoutArgs);
  assert.equal(timedOut.isError, true);
  assert.equal(timedOut.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(timedOut.structuredContent.effect, 'unknown');
  const timeoutOpId = timedOut.structuredContent.operationId;
  assert.match(timeoutOpId, /^recipe_replay_[a-f0-9]{24}$/);
  assert.equal(calls.length, 1);
  const timeoutStatus = await hub.callTool('aap_resume', { op: 'status', operationId: timeoutOpId });
  assert.equal(timeoutStatus.structuredContent.operation.effect, 'unknown');
  const timeoutReplay = await hub.callTool('browser_task', timeoutArgs);
  assert.equal(timeoutReplay.isError, true);
  assert.equal(timeoutReplay.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(timeoutReplay.structuredContent.operationId, timeoutOpId);
  assert.equal(calls.length, 1, 'timed-out write must not be replayed');
});

test('browser recipe fallback keeps the derived replay ledger across L2 handoff', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-kr12-fallback-ledger-');
  const calls = [];
  let l2Mode = 'ok';
  let batchMode = 'drift';
  const hub = createHub({
    kernel,
    calls,
    l2Handler: async args => {
      if (l2Mode === 'uncertain') {
        const payload = {
          ok: false,
          dispatchUncertain: true,
          effect: 'unknown',
          error: { code: 'RECONCILIATION_REQUIRED', message: 'L2 write may have landed.', effect: 'unknown' },
        };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }
      if (l2Mode === 'throw') {
        throw new Error('Downstream MCP timeout for tools/call');
      }
      if (l2Mode === 'approval') {
        const payload = {
          status: 'approval_required',
          traceId: 'trace-approval',
          operationId: 'op_l2_approval_1',
          approvalId: 'approval_1',
          actionHash: 'hash-approval',
          message: 'Approval required',
        };
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }
      if (l2Mode === 'rejected') {
        const payload = { ok: false, error: { code: 'APPROVAL_REJECTED_BY_USER', message: 'Approval rejected by user.' } };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }
      const payload = {
        ok: true,
        completed: true,
        answer: 'L2 fallback',
        sources: ['https://app.example.test/orders'],
        ...(args.approvalId ? { approvedBy: args.approvalId } : {}),
      };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
    },
    browserBatchHandler: async () => {
      if (batchMode === 'ok') {
        const payload = {
          ok: true,
          completed: true,
          completedSteps: 1,
          steps: [{ op: 'fill' }],
          finalUrl: 'https://app.example.test/orders',
        };
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }
      const payload = {
        ok: false,
        effect: 'not_dispatched',
        failedStep: 1,
        error: { code: 'BATCH_TARGET_CHANGED', message: 'Target changed before the action.' },
      };
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
    },
  });
  t.after(async () => { await hub.close(); });

  for (const name of ['fallback-ok', 'fallback-uncertain', 'fallback-throw', 'fallback-approval', 'fallback-rejected']) {
    await hub.callTool('aap_recipe', {
      op: 'save',
      name,
      domain: 'browser',
      description: 'Fallback ledger recipe',
      steps: [
        { op: 'fill', selector: '#name', value: '{{name}}' },
        { op: 'click', selector: '#submit' },
      ],
    });
  }

  // 1) Drift falls back to L2 and succeeds; ledger is applied and the replay is suppressed.
  const okArgs = {
    goal: 'Submit form',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'fallback-ok', recipeParams: { name: 'Eve' } },
  };
  const okRes = await hub.callTool('browser_task', okArgs);
  assert.equal(okRes.isError, undefined, JSON.stringify(okRes.structuredContent));
  assert.equal(okRes.structuredContent.executionPath, 'l2_after_recipe_fallback');
  const okOpId = okRes.structuredContent.operationId;
  assert.match(okOpId, /^recipe_replay_[a-f0-9]{24}$/);
  assert.equal(okRes.structuredContent.recipeFallback.operationId, okOpId);
  assert.deepEqual(calls.map(call => call.toolName), ['browser_batch', 'browser_task']);
  const okStatus = await hub.callTool('aap_resume', { op: 'status', operationId: okOpId });
  assert.equal(okStatus.structuredContent.operation.state, 'applied');
  const okReplay = await hub.callTool('browser_task', okArgs);
  assert.equal(okReplay.isError, true);
  assert.equal(okReplay.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(calls.length, 2);

  // 2) L2 handoff returns an uncertain write: ledger becomes unknown and blocks further replays.
  l2Mode = 'uncertain';
  calls.length = 0;
  const uncertainArgs = {
    goal: 'Submit form',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'fallback-uncertain', recipeParams: { name: 'Frank' } },
  };
  const uncertainRes = await hub.callTool('browser_task', uncertainArgs);
  assert.equal(uncertainRes.isError, true);
  assert.equal(uncertainRes.structuredContent.effect, 'unknown');
  const uncertainOpId = uncertainRes.structuredContent.operationId;
  assert.match(uncertainOpId, /^recipe_replay_[a-f0-9]{24}$/);
  assert.deepEqual(calls.map(call => call.toolName), ['browser_batch', 'browser_task']);
  const uncertainStatus = await hub.callTool('aap_resume', { op: 'status', operationId: uncertainOpId });
  assert.equal(uncertainStatus.structuredContent.operation.effect, 'unknown');
  const blocked = await hub.callTool('browser_task', uncertainArgs);
  assert.equal(blocked.isError, true);
  assert.equal(blocked.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(blocked.structuredContent.operationId, uncertainOpId);
  assert.equal(calls.length, 2, 'uncertain L2 fallback must not be replayed');

  // 3) L2 dispatch throws: ledger must stay dispatching/unknown with an operationId, and replay is blocked.
  l2Mode = 'throw';
  calls.length = 0;
  const throwArgs = {
    goal: 'Submit form',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'fallback-throw', recipeParams: { name: 'Grace' } },
  };
  const throwRes = await hub.callTool('browser_task', throwArgs);
  assert.equal(throwRes.isError, true);
  assert.equal(throwRes.structuredContent.effect, 'unknown');
  assert.equal(throwRes.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  const throwOpId = throwRes.structuredContent.operationId;
  assert.match(throwOpId, /^recipe_replay_[a-f0-9]{24}$/);
  assert.deepEqual(calls.map(call => call.toolName), ['browser_batch', 'browser_task']);
  const throwStatus = await hub.callTool('aap_resume', { op: 'status', operationId: throwOpId });
  assert.equal(throwStatus.structuredContent.operation.effect, 'unknown');
  assert.notEqual(throwStatus.structuredContent.operation.state, 'not_dispatched');
  const throwReplay = await hub.callTool('browser_task', throwArgs);
  assert.equal(throwReplay.isError, true);
  assert.equal(throwReplay.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(throwReplay.structuredContent.operationId, throwOpId);
  assert.equal(calls.length, 2, 'L2 exception fallback must not be replayed');

  // 4) approval_required is not dispatched: ledger not_dispatched, L2 ids preserved, retry works.
  l2Mode = 'approval';
  calls.length = 0;
  const approvalArgs = {
    goal: 'Submit form',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'fallback-approval', recipeParams: { name: 'Heidi' } },
  };
  const approvalRes = await hub.callTool('browser_task', approvalArgs);
  assert.equal(approvalRes.isError, undefined);
  assert.equal(approvalRes.structuredContent.status, 'approval_required');
  assert.equal(approvalRes.structuredContent.operationId, 'op_l2_approval_1');
  assert.equal(approvalRes.structuredContent.approvalId, 'approval_1');
  assert.notEqual(approvalRes.structuredContent.executionPath, 'l2_after_recipe_fallback');
  const approvalReplayOpId = approvalRes.structuredContent.recipeReplayOperationId;
  assert.match(approvalReplayOpId, /^recipe_replay_[a-f0-9]{24}$/);
  const approvalStatus = await hub.callTool('aap_resume', { op: 'status', operationId: approvalReplayOpId });
  assert.equal(approvalStatus.structuredContent.operation.effect, 'not_dispatched');
  batchMode = 'ok';
  const approvedRes = await hub.callTool('browser_task', { ...approvalArgs, approvalId: 'approval_1' });
  assert.equal(approvedRes.isError, undefined, JSON.stringify(approvedRes.structuredContent));
  assert.equal(calls.at(-1).args.approvalId, 'approval_1');
  const approvedStatus = await hub.callTool('aap_resume', { op: 'status', operationId: approvalReplayOpId });
  assert.equal(approvedStatus.structuredContent.operation.state, 'applied');
  batchMode = 'drift';

  // 5) Pre-dispatch rejection is recorded as not_dispatched and remains retryable.
  l2Mode = 'rejected';
  calls.length = 0;
  const rejectedArgs = {
    goal: 'Submit form',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'fallback-rejected', recipeParams: { name: 'Ivan' } },
  };
  const rejectedRes = await hub.callTool('browser_task', rejectedArgs);
  assert.equal(rejectedRes.isError, true);
  assert.equal(rejectedRes.structuredContent.error.code, 'APPROVAL_REJECTED_BY_USER');
  const rejectedOpId = rejectedRes.structuredContent.operationId;
  assert.match(rejectedOpId, /^recipe_replay_[a-f0-9]{24}$/);
  const rejectedStatus = await hub.callTool('aap_resume', { op: 'status', operationId: rejectedOpId });
  assert.equal(rejectedStatus.structuredContent.operation.effect, 'not_dispatched');
  l2Mode = 'ok';
  const retriedRejected = await hub.callTool('browser_task', rejectedArgs);
  assert.equal(retriedRejected.isError, undefined, JSON.stringify(retriedRejected.structuredContent));
});

test('recipe fast-path binds recipeParams exactly to declared placeholders and reports the executed recipe version', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-kr12-intent-params-');
  const calls = [];
  const hub = createHub({
    kernel,
    calls,
    browserBatchHandler: async args => {
      const payload = {
        ok: true,
        finalUrl: 'https://app.example.test/orders/done',
        completedSteps: args.steps.length,
        steps: args.steps.map(step => ({ op: step.op })),
      };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
    },
  });
  t.after(async () => { await hub.close(); });

  const saved = await hub.callTool('aap_recipe', {
    op: 'save',
    name: 'intent-exact-params',
    domain: 'browser',
    description: 'Submit one declared parameter',
    steps: [
      { op: 'fill', selector: '#name', value: '{{name}}' },
      { op: 'click', selector: '#submit' },
    ],
  });
  assert.equal(saved.isError, undefined);
  const recipeVersion = saved.structuredContent?.recipe?.version ?? saved.structuredContent?.recipeVersion ?? saved.structuredContent?.version;
  assert.notEqual(recipeVersion, undefined, `saved payload keys: ${Object.keys(saved.structuredContent || {}).join(",")}`);
  assert.equal(recipeVersion, 1, `saved recipe must expose version (got ${JSON.stringify(saved.structuredContent)})`);

  // Declared parameter only: one dispatch, executed recipe version reported.
  const ok = await hub.callTool('browser_task', {
    goal: 'Submit order',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'intent-exact-params', recipeParams: { name: 'Alice' }, fallbackToL2: false },
  });
  assert.equal(ok.isError, undefined, JSON.stringify(ok.structuredContent));
  assert.equal(ok.structuredContent.executionPath, 'recipe_fast_path');
  assert.equal(ok.structuredContent.recipeVersion, recipeVersion);
  assert.equal(calls.length, 1);

  // Undeclared parameter keys are never ignored silently: fail closed, zero dispatch, no ledger row.
  const unknown = await hub.callTool('browser_task', {
    goal: 'Submit order',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'intent-exact-params', recipeParams: { name: 'Bob', note: 'extra' }, fallbackToL2: false },
  });
  assert.equal(unknown.isError, true);
  assert.equal(unknown.structuredContent.error.code, 'RECIPE_PARAM_UNKNOWN');
  assert.deepEqual(unknown.structuredContent.unknownParams, ['note']);
  assert.deepEqual(unknown.structuredContent.requiredParams, ['name']);
  assert.equal(unknown.structuredContent.effect, 'not_dispatched');
  assert.equal(unknown.structuredContent.operationId, undefined);
  assert.equal(calls.length, 1, 'undeclared params must not dispatch browser_batch');

  // The rejected intent left no ledger row: the declared subset still dispatches normally.
  const bob = await hub.callTool('browser_task', {
    goal: 'Submit order',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'intent-exact-params', recipeParams: { name: 'Bob' }, fallbackToL2: false },
  });
  assert.equal(bob.isError, undefined, JSON.stringify(bob.structuredContent));
  assert.equal(calls.length, 2, 'rejected intent must not reserve a replay ledger row');

  // Even with fallbackToL2: true, a parameter violation NEVER falls back to L2: zero dispatch.
  const unknownFallback = await hub.callTool('browser_task', {
    goal: 'Submit order',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'intent-exact-params', recipeParams: { name: 'Carol', note: 'extra' }, fallbackToL2: true },
  });
  assert.equal(unknownFallback.isError, true, JSON.stringify(unknownFallback.structuredContent));
  assert.equal(unknownFallback.structuredContent.error.code, 'RECIPE_PARAM_UNKNOWN');
  assert.equal(unknownFallback.structuredContent.effect, 'not_dispatched');
  assert.equal(unknownFallback.structuredContent.recipeVersion, 1);
  assert.deepEqual(unknownFallback.structuredContent.unknownParams, ['note']);
  assert.equal(calls.length, 2, 'parameter rejection must dispatch neither browser_batch nor L2');
});

test('recipe fast-path rejects malformed recipeParams fail-closed and binds only placeholders the recipe actually uses', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-kr12-intent-shape-');
  const calls = [];
  const rendered = [];
  const hub = createHub({
    kernel,
    calls,
    browserBatchHandler: async args => {
      rendered.push(args.steps.map(step => step.value));
      const payload = {
        ok: true,
        finalUrl: 'https://app.example.test/orders/done',
        completedSteps: args.steps.length,
        steps: args.steps.map(step => ({ op: step.op })),
      };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
    },
    l2Handler: async () => {
      const payload = { ok: true, completed: true, answer: 'L2 fallback', sources: [] };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
    },
  });
  t.after(async () => { await hub.close(); });

  // `note` is declared in paramsSchema but never used by a step: it must not widen the binding.
  const saved = await hub.callTool('aap_recipe', {
    op: 'save',
    name: 'intent-param-shape',
    domain: 'browser',
    description: 'Submit one declared parameter',
    steps: [
      { op: 'fill', selector: '#name', value: '{{name}}' },
      { op: 'fill', selector: '#count', value: '{{count}}' },
      { op: 'fill', selector: '#agree', value: '{{agree}}' },
      { op: 'click', selector: '#submit' },
    ],
    paramsSchema: { properties: { note: { type: 'string' } } },
  });
  assert.equal(saved.isError, undefined);
  assert.deepEqual(saved.structuredContent.recipe.requiredParams, ['name', 'count', 'agree']);
  const call = recipeParams => hub.callTool('browser_task', {
    goal: 'Submit order',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'intent-param-shape', recipeParams, fallbackToL2: false },
  });

  // 1) Non-plain-object params: null, arrays, scalars and class instances all fail closed.
  class PseudoParams {}
  const malformed = [null, [], ['Alice'], 'Alice', 7, true, new PseudoParams()];
  for (const recipeParams of malformed) {
    calls.length = 0;
    const res = await call(recipeParams);
    assert.equal(res.isError, true, `recipeParams ${String(recipeParams)} must be rejected`);
    assert.equal(res.structuredContent.error.code, 'RECIPE_PARAM_INVALID', JSON.stringify(res.structuredContent));
    assert.equal(res.structuredContent.effect, 'not_dispatched');
    assert.equal(res.structuredContent.recipeVersion, 1);
    assert.equal(res.structuredContent.operationId, undefined);
    assert.equal(calls.length, 0, 'malformed recipeParams must dispatch nothing');
  }

  // 2) Non-scalar or non-finite values are never stringified into the write.
  const badValues = [{ a: 1 }, ['a', 'b'], NaN, Infinity, -Infinity, null, undefined];
  for (const value of badValues) {
    calls.length = 0;
    const res = await call({ name: 'Alice', count: value });
    assert.equal(res.isError, true, `param value ${String(value)} must be rejected`);
    assert.equal(res.structuredContent.error.code, 'RECIPE_PARAM_INVALID', JSON.stringify(res.structuredContent));
    assert.deepEqual(res.structuredContent.invalidParams, ['count']);
    assert.equal(res.structuredContent.effect, 'not_dispatched');
    assert.equal(calls.length, 0, 'invalid param values must dispatch nothing');
  }

  // 3) A paramsSchema-only key is undeclared: rejected, and it cannot mint a second operationId.
  const first = await call({ name: 'Alice', count: 2, agree: true });
  assert.equal(first.isError, undefined, JSON.stringify(first.structuredContent));
  assert.deepEqual(rendered.at(-1), ['Alice', '2', 'true', undefined]);
  assert.equal(first.structuredContent.recipeVersion, 1);
  const withNote = await call({ name: 'Alice', count: 2, agree: true, note: 'schema-only' });
  assert.equal(withNote.isError, true);
  assert.equal(withNote.structuredContent.error.code, 'RECIPE_PARAM_UNKNOWN');
  assert.deepEqual(withNote.structuredContent.unknownParams, ['note']);
  assert.deepEqual(withNote.structuredContent.requiredParams, ['name', 'count', 'agree']);
  assert.equal(calls.length, 1, 'schema-only key must not dispatch or widen the binding');
  const reordered = await call({ agree: true, count: 2, name: 'Alice' });
  assert.equal(reordered.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(reordered.structuredContent.operationId, first.structuredContent.operationId);

  // 4) Pre-dispatch rejections carry recipeVersion + not_dispatched; fallback carries recipeVersion.
  const missing = await call({ name: 'Alice' });
  assert.equal(missing.structuredContent.error.code, 'RECIPE_PARAM_MISSING');
  assert.equal(missing.structuredContent.effect, 'not_dispatched');
  assert.equal(missing.structuredContent.recipeVersion, 1);
  const disabled = await hub.callTool('aap_recipe', { op: 'save', name: 'intent-param-disabled', domain: 'browser', description: 'x', steps: [{ op: 'read', selector: '#s' }] });
  assert.equal(disabled.isError, undefined);
  assert.equal(kernel.recordRecipeOutcome('intent-param-disabled', false).disabled, false);
  kernel.recordRecipeOutcome('intent-param-disabled', false);
  assert.equal(kernel.recordRecipeOutcome('intent-param-disabled', false).disabled, true);
  const disabledRes = await hub.callTool('browser_task', {
    goal: 'Read status',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'intent-param-disabled', fallbackToL2: false },
  });
  assert.equal(disabledRes.structuredContent.error.code, 'RECIPE_DISABLED');
  assert.equal(disabledRes.structuredContent.effect, 'not_dispatched');
  assert.equal(disabledRes.structuredContent.recipeVersion, 1);
  const unknownFallback = await hub.callTool('browser_task', {
    goal: 'Submit order',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'intent-param-shape', recipeParams: { name: 'Bob', count: 1, agree: false, extra: 1 }, fallbackToL2: true },
  });
  assert.equal(unknownFallback.isError, true, JSON.stringify(unknownFallback.structuredContent));
  assert.equal(unknownFallback.structuredContent.error.code, 'RECIPE_PARAM_UNKNOWN');
  assert.equal(unknownFallback.structuredContent.effect, 'not_dispatched');
  assert.equal(unknownFallback.structuredContent.recipeVersion, 1);
  const invalidFallback = await hub.callTool('browser_task', {
    goal: 'Submit order',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'intent-param-shape', recipeParams: [], fallbackToL2: true },
  });
  assert.equal(invalidFallback.isError, true, JSON.stringify(invalidFallback.structuredContent));
  assert.equal(invalidFallback.structuredContent.error.code, 'RECIPE_PARAM_INVALID');
  assert.equal(invalidFallback.structuredContent.effect, 'not_dispatched');
  assert.equal(invalidFallback.structuredContent.recipeVersion, 1);
  assert.equal(rendered.length, 1, 'rejected params must never render a partially bound recipe');
  assert.equal(calls.filter(call => call.toolName === 'browser_task').length, 0, 'parameter rejection must never dispatch L2');
});

test('recipe replay operation id is invariant to parameter and attachTab key order', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-kr12-key-order-');
  const calls = [];
  const hub = createHub({
    kernel,
    calls,
    browserBatchHandler: async () => {
      const payload = {
        ok: true,
        completed: true,
        completedSteps: 1,
        steps: [{ op: 'click' }],
        finalUrl: 'https://app.example.test/orders',
      };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
    },
  });
  t.after(async () => { await hub.close(); });

  await hub.callTool('aap_recipe', {
    op: 'save',
    name: 'key-order-recipe',
    domain: 'browser',
    description: 'Key order replay recipe',
    steps: [
      { op: 'fill', selector: '#a', value: '{{a}}' },
      { op: 'fill', selector: '#b', value: '{{b_c}}/{{b_d}}' },
      { op: 'click', selector: '#submit' },
    ],
  });

  const firstArgs = {
    goal: 'Submit form',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'key-order-recipe', recipeParams: { a: '1', b_c: 2, b_d: 3 }, fallbackToL2: false },
  };
  const first = await hub.callTool('browser_task', firstArgs);
  assert.equal(first.isError, undefined, JSON.stringify(first.structuredContent));
  const firstOpId = first.structuredContent.operationId;
  assert.match(firstOpId, /^recipe_replay_[a-f0-9]{24}$/);
  assert.equal(calls.length, 1);
  const reordered = await hub.callTool('browser_task', {
    ...firstArgs,
    advanced: { recipe: 'key-order-recipe', recipeParams: { b_d: 3, b_c: 2, a: '1' }, fallbackToL2: false },
  });
  assert.equal(reordered.isError, true);
  assert.equal(reordered.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(reordered.structuredContent.operationId, firstOpId);
  assert.equal(calls.length, 1, 'reordered params must resolve to the same ledger key');

  const tabFirst = await hub.callTool('browser_task', {
    goal: 'Submit form',
    startUrl: 'https://app.example.test/orders',
    attachTab: { tabId: 42, active: true },
    advanced: { recipe: 'key-order-recipe', recipeParams: { a: '1', b_c: 2, b_d: 3 }, fallbackToL2: false },
  });
  assert.equal(tabFirst.isError, undefined, JSON.stringify(tabFirst.structuredContent));
  const tabOpId = tabFirst.structuredContent.operationId;
  assert.equal(calls.length, 2);
  const tabReordered = await hub.callTool('browser_task', {
    goal: 'Submit form',
    startUrl: 'https://app.example.test/orders',
    attachTab: { active: true, tabId: 42 },
    advanced: { recipe: 'key-order-recipe', recipeParams: { b_d: 3, b_c: 2, a: '1' }, fallbackToL2: false },
  });
  assert.equal(tabReordered.isError, true);
  assert.equal(tabReordered.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(tabReordered.structuredContent.operationId, tabOpId);
  assert.equal(calls.length, 2, 'reordered attachTab must resolve to the same ledger key');
});

// ---------------------------------------------------------------------------
// Test 4: loopback business shape A — form submit + confirmation page.
// ---------------------------------------------------------------------------

test('form submit loopback fixture: lost receipts do not duplicate submits, drift fails closed, ledger matches readback', async t => {
  const state = { submits: 0, lastName: null, mode: 'ok' };
  const server = await startLoopbackServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/api/submit') {
      const body = await readJsonBody(req);
      if (state.mode === 'fail500') {
        json(res, 500, { ok: false });
        return;
      }
      state.submits += 1;
      state.lastName = String(body.name ?? '');
      if (state.mode === 'dropAfterApply') {
        req.socket.destroy();
        return;
      }
      json(res, 200, { ok: true, confirmationId: `C-${state.submits}`, name: state.lastName });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      json(res, 200, {
        operationId: url.searchParams.get('operationId') || '',
        submits: state.submits,
        lastName: state.lastName,
        state: state.submits > 0 ? 'applied' : 'not_dispatched',
      });
      return;
    }
    if (url.pathname === '/form' || url.pathname === '/confirm') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><html><body><h1>Loopback Form</h1></body></html>');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  t.after(async () => { await server.close(); });

  const { dir, kernel } = await withTempAapEnv(t, 'aap-kr12-form-');
  const dom = createFakeDom(`${server.baseUrl}/form`);
  let pending = null;
  let otherClicks = 0;

  const renderForm = () => {
    dom.clear();
    dom.setUrl(`${server.baseUrl}/form`);
    dom.add('input', { id: 'name', name: 'name', type: 'text', placeholder: '姓名' });
    dom.add('button', { id: 'submit', name: 'submit' }, '提交', () => { pending = { type: 'submit' }; });
  };
  renderForm();

  const flushPending = async () => {
    const action = pending;
    pending = null;
    if (!action) return;
    if (action.type === 'submit') {
      const name = dom.doc.getElementById('name')?.value ?? '';
      const res = await fetch(`${server.baseUrl}/api/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      dom.clear();
      dom.setUrl(`${server.baseUrl}/confirm`);
      dom.add('div', { id: 'status' }, `已提交：${data.name}`);
    }
  };

  const browserBatchHandler = await createBrowserBatchHandler({
    tempRoot: dir,
    makeSessionFn: () => makeSession(dom, { onAfterEvaluate: flushPending }),
  });
  const calls = [];
  const hub = createHub({ kernel, calls, browserBatchHandler });
  t.after(async () => { await hub.close(); });

  const saved = await hub.callTool('aap_recipe', {
    op: 'save',
    name: 'form-submit-confirm',
    domain: 'browser',
    description: 'Fill and submit the confirmation form',
    steps: [
      { op: 'fill', selector: '#name', target: { role: 'textbox', placeholder: '姓名' }, value: '{{name}}' },
      { op: 'click', selector: '#submit', target: { role: 'button', name: '提交' } },
      { op: 'read', selector: '#status', contains: '已提交' },
    ],
    assertions: [{ type: 'url_prefix', value: `${server.baseUrl}/confirm` }],
  });
  assert.equal(saved.isError, undefined);

  const errorCodeOf = result => result?.structuredContent?.error?.code || result?.structuredContent?.code;
  const callRecipe = name => hub.callTool('browser_task', {
    goal: 'Submit the form',
    startUrl: `${server.baseUrl}/form`,
    advanced: { recipe: 'form-submit-confirm', recipeParams: { name }, fallbackToL2: false },
  });

  // 1) Happy path: one submit, confirmation page asserted, ledger applied.
  const first = await callRecipe('Alice');
  assert.equal(first.isError, undefined, JSON.stringify(first.structuredContent));
  assert.equal(first.structuredContent.executionPath, 'recipe_fast_path');
  assert.equal(state.submits, 1);
  assert.equal(state.lastName, 'Alice');
  const firstOpId = first.structuredContent.operationId;
  assert.match(firstOpId, /^recipe_replay_[a-f0-9]{24}$/);

  // 2) Replay after a lost client receipt: blocked before any new POST.
  const replay = await callRecipe('Alice');
  assert.equal(replay.isError, true);
  assert.equal(replay.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(state.submits, 1);
  const readback1 = await (await fetch(`${server.baseUrl}/api/status?operationId=${encodeURIComponent(firstOpId)}`)).json();
  assert.equal(readback1.state, 'applied');
  assert.equal(readback1.submits, 1);
  const ledger1 = await hub.callTool('aap_resume', { op: 'status', operationId: firstOpId });
  assert.equal(ledger1.structuredContent.operation.state, readback1.state);
  assert.equal(ledger1.structuredContent.operation.effect, 'applied');

  // 3) Receipt lost after the site applied the POST: ledger unknown blocks replay until reconciled.
  renderForm();
  state.mode = 'dropAfterApply';
  const lost = await callRecipe('Bob');
  assert.equal(lost.isError, true);
  assert.equal(lost.structuredContent.effect, 'unknown');
  const lostOpId = lost.structuredContent.operationId;
  assert.match(lostOpId, /^recipe_replay_[a-f0-9]{24}$/);
  assert.equal(state.submits, 2, 'the POST reached the loopback server before the response was lost');
  assert.equal(state.lastName, 'Bob');

  const lostReplay = await callRecipe('Bob');
  assert.equal(lostReplay.isError, true);
  assert.equal(lostReplay.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(lostReplay.structuredContent.operationId, lostOpId);
  assert.equal(state.submits, 2, 'unresolved write must not be replayed');
  const lostLedger = await hub.callTool('aap_resume', { op: 'status', operationId: lostOpId });
  assert.equal(lostLedger.structuredContent.operation.effect, 'unknown');
  const lostReadback = await (await fetch(`${server.baseUrl}/api/status?operationId=${encodeURIComponent(lostOpId)}`)).json();
  assert.equal(lostReadback.state, 'applied');
  assert.equal(lostReadback.submits, 2);

  const reconciledApplied = await hub.callTool('aap_resume', {
    op: 'reconcile_confirm',
    operationId: lostOpId,
    confirmedEffect: 'applied',
  });
  assert.equal(reconciledApplied.structuredContent.operation.state, 'applied');
  const afterApplied = await callRecipe('Bob');
  assert.equal(afterApplied.isError, true);
  assert.equal(afterApplied.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(state.submits, 2);

  // 4) Server rejected before apply: ledger unknown -> reconcile not_dispatched -> retry applies once.
  renderForm();
  state.mode = 'fail500';
  const failed = await callRecipe('Carol');
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.effect, 'unknown');
  const failedOpId = failed.structuredContent.operationId;
  assert.equal(state.submits, 2);
  const reconciledNotDispatched = await hub.callTool('aap_resume', {
    op: 'reconcile_confirm',
    operationId: failedOpId,
    confirmedEffect: 'not_dispatched',
  });
  assert.equal(reconciledNotDispatched.structuredContent.operation.effect, 'not_dispatched');
  state.mode = 'ok';
  const retried = await callRecipe('Carol');
  assert.equal(retried.isError, undefined, JSON.stringify(retried.structuredContent));
  assert.equal(state.submits, 3);
  assert.equal(state.lastName, 'Carol');
  const retryAgain = await callRecipe('Carol');
  assert.equal(retryAgain.isError, true);
  assert.equal(retryAgain.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(state.submits, 3);

  // 5) Control drift on the first step: #name is replaced while a same-placeholder decoy exists.
  renderForm();
  dom.doc.getElementById('name').setAttribute('placeholder', '公司');
  const decoy = dom.add('input', { id: 'name-decoy', name: 'name-decoy', type: 'text', placeholder: '姓名' });
  const drifted = await callRecipe('Dave');
  assert.equal(drifted.isError, true);
  assert.equal(errorCodeOf(drifted), 'BATCH_TARGET_CHANGED');
  assert.equal(drifted.structuredContent.effect, 'not_dispatched');
  const driftedOpId = drifted.structuredContent.operationId;
  assert.equal(state.submits, 3, 'drift must not submit');
  assert.equal(otherClicks, 0);
  assert.equal(decoy.value, '', 'decoy same-placeholder input must not be filled');
  const driftedStatus = await hub.callTool('aap_resume', { op: 'status', operationId: driftedOpId });
  assert.equal(driftedStatus.structuredContent.operation.effect, 'not_dispatched');

  // Restore the original control and retry the same operation: now it applies once.
  renderForm();
  const retriedDrift = await callRecipe('Dave');
  assert.equal(retriedDrift.isError, undefined, JSON.stringify(retriedDrift.structuredContent));
  assert.equal(state.submits, 4);
  assert.equal(state.lastName, 'Dave');
  const retriedDriftAgain = await callRecipe('Dave');
  assert.equal(retriedDriftAgain.isError, true);
  assert.equal(errorCodeOf(retriedDriftAgain), 'OPERATION_ALREADY_APPLIED');
  assert.equal(state.submits, 4);

  // 6) Pure read recipe stays repeatable and never records a write operation.
  const readSaved = await hub.callTool('aap_recipe', {
    op: 'save',
    name: 'form-confirmation-read',
    domain: 'browser',
    description: 'Read the confirmation status',
    steps: [{ op: 'read', selector: '#status', contains: '已提交' }],
  });
  assert.equal(readSaved.isError, undefined);
  const callsBeforeRead = calls.length;
  for (let i = 0; i < 3; i += 1) {
    const readRes = await hub.callTool('browser_task', {
      goal: 'Read confirmation',
      startUrl: `${server.baseUrl}/confirm`,
      advanced: { recipe: 'form-confirmation-read', recipeParams: {}, fallbackToL2: false },
    });
    assert.equal(readRes.isError, undefined, JSON.stringify(readRes.structuredContent));
    assert.equal(readRes.structuredContent.operationId, undefined);
  }
  assert.equal(calls.length - callsBeforeRead, 3);
  assert.equal(state.submits, 4);
});

// ---------------------------------------------------------------------------
// Test 5: loopback business shape B — list item selection + modal confirm.
// ---------------------------------------------------------------------------

test('list select + modal confirm loopback fixture: replay is idempotent and modal drift fails closed', async t => {
  const state = { confirmations: 0, confirmedItems: [], mode: 'ok' };
  const server = await startLoopbackServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/api/confirm') {
      const body = await readJsonBody(req);
      state.confirmations += 1;
      state.confirmedItems.push(String(body.itemId ?? ''));
      if (state.mode === 'dropAfterApply') {
        req.socket.destroy();
        return;
      }
      json(res, 200, { ok: true, itemId: String(body.itemId ?? ''), confirmations: state.confirmations });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      json(res, 200, {
        operationId: url.searchParams.get('operationId') || '',
        confirmations: state.confirmations,
        confirmedItems: state.confirmedItems,
        state: state.confirmations > 0 ? 'applied' : 'not_dispatched',
      });
      return;
    }
    if (url.pathname === '/list' || url.pathname === '/confirmed') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><html><body><h1>Loopback List</h1></body></html>');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  t.after(async () => { await server.close(); });

  const { dir, kernel } = await withTempAapEnv(t, 'aap-kr12-list-');
  const dom = createFakeDom(`${server.baseUrl}/list`);
  let pending = null;
  let decoyClicks = 0;
  let duplicateConfirm = false;
  let replaceConfirm = false;

  const renderList = () => {
    dom.clear();
    dom.setUrl(`${server.baseUrl}/list`);
    for (const item of ['A', 'B']) {
      dom.add('button', { id: `select-${item}`, name: `select-${item}` }, `选择 ${item}`, () => {
        pending = { type: 'select', itemId: item };
      });
    }
  };
  renderList();

  const closeModal = () => {
    for (const id of ['modal', 'modal-confirm', 'modal-confirm-2', 'modal-decoy', 'modal-cancel']) {
      dom.removeById(id);
    }
  };

  const flushPending = async () => {
    const action = pending;
    pending = null;
    if (!action) return;
    if (action.type === 'select') {
      closeModal();
      dom.add('div', { id: 'modal', role: 'dialog' }, `确认选择 ${action.itemId}？`);
      const confirmLabel = replaceConfirm ? '删除' : '确认';
      dom.add('button', { id: 'modal-confirm', name: 'confirm' }, confirmLabel, () => {
        pending = { type: 'confirm', itemId: action.itemId };
      });
      if (duplicateConfirm) {
        dom.add('button', { id: 'modal-confirm-2', name: 'confirm-2' }, '确认', () => {
          pending = { type: 'confirm', itemId: action.itemId };
        });
      }
      if (replaceConfirm) {
        dom.add('button', { id: 'modal-decoy', name: 'decoy' }, '确认', () => { decoyClicks += 1; });
      }
      dom.add('button', { id: 'modal-cancel', name: 'cancel' }, '取消', () => { closeModal(); });
      return;
    }
    if (action.type === 'confirm') {
      const res = await fetch(`${server.baseUrl}/api/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ itemId: action.itemId }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      closeModal();
      const existing = dom.doc.getElementById('confirmation');
      const el = existing || dom.add('div', { id: 'confirmation' }, '');
      el.innerText = `已确认：${data.itemId}（第 ${data.confirmations} 次）`;
      dom.setUrl(`${server.baseUrl}/confirmed`);
    }
  };

  const browserBatchHandler = await createBrowserBatchHandler({
    tempRoot: dir,
    makeSessionFn: () => makeSession(dom, { onAfterEvaluate: flushPending }),
  });
  const calls = [];
  const hub = createHub({ kernel, calls, browserBatchHandler });
  t.after(async () => { await hub.close(); });

  const saved = await hub.callTool('aap_recipe', {
    op: 'save',
    name: 'list-select-modal-confirm',
    domain: 'browser',
    description: 'Select list item B and confirm in the modal',
    steps: [
      { op: 'click', selector: '#select-B', target: { role: 'button', name: '选择 B' } },
      { op: 'click', selector: '#modal-confirm', target: { role: 'button', name: '确认' } },
      { op: 'read', selector: '#confirmation', contains: '已确认：B' },
    ],
    assertions: [{ type: 'url_prefix', value: `${server.baseUrl}/confirmed` }],
  });
  assert.equal(saved.isError, undefined);

  const errorCodeOf = result => result?.structuredContent?.error?.code || result?.structuredContent?.code;
  // Each run is a distinct intent bound by its start URL; params stay exactly declared (none).
  const callRecipe = (run = 'first') => hub.callTool('browser_task', {
    goal: 'Select item B and confirm',
    startUrl: `${server.baseUrl}/list?run=${run}`,
    advanced: { recipe: 'list-select-modal-confirm', recipeParams: {}, fallbackToL2: false },
  });

  // 1) Happy path applies once; replay is suppressed by the ledger.
  const first = await callRecipe();
  assert.equal(first.isError, undefined, JSON.stringify(first.structuredContent));
  assert.equal(first.structuredContent.executionPath, 'recipe_fast_path');
  assert.equal(state.confirmations, 1);
  assert.deepEqual(state.confirmedItems, ['B']);
  const opId = first.structuredContent.operationId;
  assert.match(opId, /^recipe_replay_[a-f0-9]{24}$/);
  const replay = await callRecipe();
  assert.equal(replay.isError, true);
  assert.equal(replay.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(state.confirmations, 1);
  const ledger = await hub.callTool('aap_resume', { op: 'status', operationId: opId });
  const readback = await (await fetch(`${server.baseUrl}/api/status?operationId=${encodeURIComponent(opId)}`)).json();
  assert.equal(ledger.structuredContent.operation.state, 'applied');
  assert.equal(readback.state, 'applied');
  assert.equal(readback.confirmations, 1);

  // 2) Lost confirm receipt: server applied once, ledger unknown, replay blocked until reconciled.
  renderList();
  dom.removeById('confirmation');
  state.mode = 'dropAfterApply';
  const lost = await callRecipe('lost');
  assert.equal(lost.isError, true);
  assert.equal(lost.structuredContent.effect, 'unknown');
  const lostOpId = lost.structuredContent.operationId;
  assert.notEqual(lostOpId, opId);
  assert.equal(state.confirmations, 2);
  assert.deepEqual(state.confirmedItems, ['B', 'B']);
  const lostReplay = await callRecipe('lost');
  assert.equal(lostReplay.isError, true);
  assert.equal(lostReplay.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(state.confirmations, 2, 'lost receipt must not repeat the confirm POST');
  const lostLedger = await hub.callTool('aap_resume', { op: 'status', operationId: lostOpId });
  assert.equal(lostLedger.structuredContent.operation.effect, 'unknown');
  const lostReadback = await (await fetch(`${server.baseUrl}/api/status?operationId=${encodeURIComponent(lostOpId)}`)).json();
  assert.equal(lostReadback.state, 'applied');
  assert.equal(lostReadback.confirmations, 2);
  const reconciled = await hub.callTool('aap_resume', { op: 'reconcile_confirm', operationId: lostOpId, confirmedEffect: 'applied' });
  assert.equal(reconciled.structuredContent.operation.state, 'applied');
  const afterReconcile = await callRecipe('lost');
  assert.equal(afterReconcile.isError, true);
  assert.equal(errorCodeOf(afterReconcile), 'OPERATION_ALREADY_APPLIED');
  assert.equal(state.confirmations, 2);

  // 3) Modal drift: #modal-confirm becomes "删除" while another "确认" control appears.
  state.mode = 'ok';
  renderList();
  replaceConfirm = true;
  const drifted = await callRecipe('drift');
  assert.equal(drifted.isError, true);
  assert.equal(errorCodeOf(drifted), 'BATCH_TARGET_CHANGED');
  assert.equal(state.confirmations, 2, 'drifted modal must not confirm');
  assert.equal(decoyClicks, 0, 'same-name decoy control must not be clicked');
  const driftedOpId = drifted.structuredContent.operationId;
  // Step 1 (select click) was dispatched before step 2 drifted, so the batch effect is conservatively unknown.
  assert.equal(drifted.structuredContent.effect, 'unknown');
  const driftedLedger = await hub.callTool('aap_resume', { op: 'status', operationId: driftedOpId });
  assert.equal(driftedLedger.structuredContent.operation.effect, 'unknown');
  await hub.callTool('aap_resume', { op: 'reconcile_confirm', operationId: driftedOpId, confirmedEffect: 'not_dispatched' });
  replaceConfirm = false;
  renderList();
  const retried = await callRecipe('drift');
  assert.equal(retried.isError, undefined, JSON.stringify(retried.structuredContent));
  assert.equal(retried.structuredContent.operationId, driftedOpId);
  assert.equal(state.confirmations, 3);
  assert.deepEqual(state.confirmedItems, ['B', 'B', 'B']);
  const retriedAgain = await callRecipe('drift');
  assert.equal(retriedAgain.isError, true);
  assert.equal(errorCodeOf(retriedAgain), 'OPERATION_ALREADY_APPLIED');
  assert.equal(state.confirmations, 3);

  // 4) Added duplicate confirm control with a broad selector is rejected as ambiguous.
  renderList();
  dom.removeById('confirmation');
  duplicateConfirm = true;
  const ambiguousSaved = await hub.callTool('aap_recipe', {
    op: 'save',
    name: 'list-broad-confirm',
    domain: 'browser',
    description: 'Select item B and click a broad confirm selector',
    steps: [
      { op: 'click', selector: '#select-B', target: { role: 'button', name: '选择 B' } },
      { op: 'click', selector: 'button', target: { role: 'button', name: '确认' } },
    ],
  });
  assert.equal(ambiguousSaved.isError, undefined);
  const ambiguous = await hub.callTool('browser_task', {
    goal: 'Broad confirm',
    startUrl: `${server.baseUrl}/list`,
    advanced: { recipe: 'list-broad-confirm', recipeParams: {}, fallbackToL2: false },
  });
  assert.equal(ambiguous.isError, true);
  assert.equal(errorCodeOf(ambiguous), 'BATCH_TARGET_AMBIGUOUS');
  assert.equal(state.confirmations, 3, 'ambiguous confirm must not confirm');
  duplicateConfirm = false;
});

// ---------------------------------------------------------------------------
// Test 6 (W1-05 R3): replay ledger gate precedes disabled/breaker fallback,
// parameter rejections never bypass to L2, and incompatible options fail closed.
// ---------------------------------------------------------------------------

test('disabled or circuit-broken write recipes still enforce the replay ledger before L2 fallback', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-kr12-r3-breaker-');
  const calls = [];
  let mode = 'uncertain';
  const hub = createHub({
    kernel,
    calls,
    browserBatchHandler: async args => {
      if (mode === 'uncertain') {
        const payload = {
          ok: false,
          dispatchUncertain: true,
          effect: 'unknown',
          error: { code: 'RECIPE_BATCH_FAILED', message: 'Write may have reached the site.', effect: 'unknown' },
        };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }
      const payload = { ok: true, completedSteps: args.steps.length, steps: args.steps.map(step => ({ op: step.op })), finalUrl: 'https://app.example.test/orders/done' };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
    },
  });
  t.after(async () => { await hub.close(); });

  const saved = await hub.callTool('aap_recipe', {
    op: 'save',
    name: 'breaker-write-recipe',
    domain: 'browser',
    description: 'Submit an order name',
    steps: [
      { op: 'fill', selector: '#name', value: '{{name}}' },
      { op: 'click', selector: '#submit' },
    ],
  });
  assert.equal(saved.isError, undefined, JSON.stringify(saved.structuredContent));

  const callRecipe = params => hub.callTool('browser_task', {
    goal: 'Submit the order',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'breaker-write-recipe', recipeParams: params },
  });

  // Three uncertain writes with distinct params trip the circuit breaker.
  const opIds = [];
  for (const name of ['Ann', 'Ben', 'Cal']) {
    const res = await callRecipe({ name });
    assert.equal(res.isError, true);
    assert.equal(res.structuredContent.effect, 'unknown');
    opIds.push(res.structuredContent.operationId);
  }
  const tripped = kernel.getRecipe('breaker-write-recipe');
  assert.equal(tripped.disabled, true);
  assert.equal(tripped.failureStreak, 3);
  assert.equal(calls.length, 3);

  // 4th retry of the broken intent (fallbackToL2 omitted, i.e. allowed) must be blocked by the
  // unknown ledger before the disabled fallback branch can dispatch L2.
  const blocked = await callRecipe({ name: 'Cal' });
  assert.equal(blocked.isError, true, JSON.stringify(blocked.structuredContent));
  assert.equal(blocked.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(blocked.structuredContent.operationId, opIds[2]);
  assert.equal(blocked.structuredContent.recipeVersion, 1);
  assert.equal(calls.length, 3, 'disabled fallback must not dispatch L2 while the ledger is unknown');

  // Once reconciled to applied, the same retry returns OPERATION_ALREADY_APPLIED with version.
  const reconciled = await hub.callTool('aap_resume', { op: 'reconcile_confirm', operationId: opIds[2], confirmedEffect: 'applied' });
  assert.equal(reconciled.isError, undefined);
  const appliedReplay = await callRecipe({ name: 'Cal' });
  assert.equal(appliedReplay.isError, true, JSON.stringify(appliedReplay.structuredContent));
  assert.equal(appliedReplay.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(appliedReplay.structuredContent.operationId, opIds[2]);
  assert.equal(appliedReplay.structuredContent.recipeVersion, 1);
  assert.equal(calls.length, 3, 'disabled fallback must not dispatch L2 after apply');
});

test('parameter rejection never falls back to L2 and auto-match uses the same fail-closed contract', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-kr12-r3-params-');
  const calls = [];
  const hub = createHub({
    kernel,
    calls,
    browserBatchHandler: async args => {
      const payload = { ok: true, completedSteps: args.steps.length, steps: args.steps.map(step => ({ op: step.op })), finalUrl: 'https://app.example.test/orders/done' };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
    },
  });
  t.after(async () => { await hub.close(); });

  const autoStartUrl = 'https://app.example.test/orders?tab=active';
  await hub.callTool('aap_recipe', {
    op: 'save',
    name: 'auto-param-recipe',
    domain: 'browser',
    description: 'Submit an order name',
    steps: [
      { op: 'goto', url: autoStartUrl },
      { op: 'fill', selector: '#name', value: '{{name}}' },
      { op: 'click', selector: '#submit' },
    ],
  });
  const callsBefore = calls.length;

  // Explicit recipe + undeclared key + fallbackToL2:true still zero dispatch.
  const explicitExtra = await hub.callTool('browser_task', {
    goal: 'Submit an order name',
    startUrl: autoStartUrl,
    advanced: { recipe: 'auto-param-recipe', recipeParams: { name: 'Alice', note: 'x' }, fallbackToL2: true },
  });
  assert.equal(explicitExtra.isError, true);
  assert.equal(explicitExtra.structuredContent.error.code, 'RECIPE_PARAM_UNKNOWN');
  assert.equal(explicitExtra.structuredContent.effect, 'not_dispatched');
  assert.equal(explicitExtra.structuredContent.recipeVersion, 1);

  // Auto-match (useRecipe:true) with an undeclared key returns RECIPE_PARAM_UNKNOWN, never L2.
  const autoExtra = await hub.callTool('browser_task', {
    goal: 'Submit an order name',
    startUrl: autoStartUrl,
    advanced: { useRecipe: true, recipeParams: { name: 'Alice', note: 'x' } },
  });
  assert.equal(autoExtra.isError, true, JSON.stringify(autoExtra.structuredContent));
  assert.equal(autoExtra.structuredContent.error.code, 'RECIPE_PARAM_UNKNOWN');
  assert.equal(autoExtra.structuredContent.effect, 'not_dispatched');
  assert.equal(autoExtra.structuredContent.recipeVersion, 1);
  assert.deepEqual(autoExtra.structuredContent.unknownParams, ['note']);

  // Auto-match with recipeParams:null returns RECIPE_PARAM_INVALID, never L2.
  const autoNull = await hub.callTool('browser_task', {
    goal: 'Submit an order name',
    startUrl: autoStartUrl,
    advanced: { useRecipe: true, recipeParams: null },
  });
  assert.equal(autoNull.isError, true, JSON.stringify(autoNull.structuredContent));
  assert.equal(autoNull.structuredContent.error.code, 'RECIPE_PARAM_INVALID');
  assert.equal(autoNull.structuredContent.effect, 'not_dispatched');
  assert.equal(calls.length, callsBefore, 'all parameter rejections must dispatch nothing');

  // fallbackToL2:false with incompatible L2 options or disabled recipe rejects explicitly.
  const isolated = await hub.callTool('browser_task', {
    goal: 'Submit an order name',
    startUrl: autoStartUrl,
    advanced: { recipe: 'auto-param-recipe', recipeParams: { name: 'Alice' }, fallbackToL2: false, session: 'isolated' },
  });
  assert.equal(isolated.isError, true);
  assert.equal(isolated.structuredContent.effect, 'not_dispatched');
  assert.equal(isolated.structuredContent.recipeVersion, 1);
  const mocked = await hub.callTool('browser_task', {
    goal: 'Submit an order name',
    startUrl: autoStartUrl,
    advanced: { recipe: 'auto-param-recipe', recipeParams: { name: 'Alice' }, fallbackToL2: false, mockRoutes: [{ urlPattern: '**/api/*' }] },
  });
  assert.equal(mocked.isError, true);
  assert.equal(mocked.structuredContent.effect, 'not_dispatched');
  assert.equal(mocked.structuredContent.recipeVersion, 1);
  assert.equal(calls.length, callsBefore, 'incompatible options with fallbackToL2:false must dispatch nothing');
});

test('null-prototype params preserve __proto__ keys and non-enumerable or symbol keys are rejected', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-kr12-r3-keys-');
  const calls = [];
  const hub = createHub({
    kernel,
    calls,
    browserBatchHandler: async args => {
      const payload = { ok: true, completedSteps: args.steps.length, steps: args.steps.map(step => ({ op: step.op })), finalUrl: 'https://app.example.test/orders/done' };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
    },
  });
  t.after(async () => { await hub.close(); });

  await hub.callTool('aap_recipe', {
    op: 'save',
    name: 'proto-key-recipe',
    domain: 'browser',
    description: 'Fill a proto-named parameter',
    steps: [
      { op: 'fill', selector: '#name', value: '{{__proto__}}' },
      { op: 'click', selector: '#submit' },
    ],
  });
  const call = recipeParams => hub.callTool('browser_task', {
    goal: 'Fill proto key',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'proto-key-recipe', recipeParams, fallbackToL2: false },
  });

  // Own "__proto__" key survives normalization and mints a distinct operation per value.
  const first = await call(JSON.parse('{"__proto__":"alpha"}'));
  assert.equal(first.isError, undefined, JSON.stringify(first.structuredContent));
  const firstOpId = first.structuredContent.operationId;
  assert.match(firstOpId, /^recipe_replay_[a-f0-9]{24}$/);
  const second = await call(JSON.parse('{"__proto__":"beta"}'));
  assert.equal(second.isError, undefined, JSON.stringify(second.structuredContent));
  assert.notEqual(second.structuredContent.operationId, firstOpId);

  // Non-enumerable own key (defineProperty) is rejected instead of being skipped by Object.keys.
  const hidden = {};
  Object.defineProperty(hidden, 'name', { value: 'Alice', enumerable: false });
  const hiddenRes = await call(hidden);
  assert.equal(hiddenRes.isError, true);
  assert.equal(hiddenRes.structuredContent.error.code, 'RECIPE_PARAM_INVALID');
  assert.equal(hiddenRes.structuredContent.effect, 'not_dispatched');

  for (const value of [NaN, undefined]) {
    const bad = {};
    Object.defineProperty(bad, '__proto__', { value, enumerable: true });
    const badRes = await call(bad);
    assert.equal(badRes.isError, true);
    assert.equal(badRes.structuredContent.error.code, 'RECIPE_PARAM_INVALID');
  }

  // Symbol keys are rejected.
  const withSymbol = { [Symbol('hidden')]: 'x' };
  const symbolRes = await call(withSymbol);
  assert.equal(symbolRes.isError, true);
  assert.equal(symbolRes.structuredContent.error.code, 'RECIPE_PARAM_INVALID');
  assert.equal(calls.length, 2, 'rejected key shapes must dispatch nothing beyond the two valid runs');
});

test('recipeFallback carries effect and survives L2 errors without a derived operationId', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-kr12-r3-fallback-context-');
  const calls = [];
  let l2Mode = 'error';
  const hub = createHub({
    kernel,
    calls,
    l2Handler: async () => {
      if (l2Mode === 'error') {
        const payload = { ok: false, error: { code: 'L2_FAILED', message: 'L2 could not complete.' } };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }
      if (l2Mode === 'plain') {
        return { content: [{ type: 'text', text: 'L2 completed in plain text' }] };
      }
      const payload = { ok: true, completed: true, answer: 'L2 fallback', sources: ['https://app.example.test/orders'] };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
    },
    browserBatchHandler: async () => {
      throw new Error('disabled recipe must not dispatch browser_batch');
    },
  });
  t.after(async () => { await hub.close(); });

  await hub.callTool('aap_recipe', { op: 'save', name: 'disabled-fallback-recipe', domain: 'browser', description: 'Submit', steps: [{ op: 'click', selector: '#submit' }] });
  for (let i = 0; i < 3; i += 1) kernel.recordRecipeOutcome('disabled-fallback-recipe', false);
  assert.equal(kernel.getRecipe('disabled-fallback-recipe').disabled, true);

  // Disabled write fallback now reserves its derived operationId; an L2 error must keep
  // recipeFallback context and leave that row unknown so a later normal-path retry is blocked.
  const failedArgs = {
    goal: 'Submit',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'disabled-fallback-recipe', fallbackToL2: true },
  };
  const failed = await hub.callTool('browser_task', failedArgs);
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.recipeFallback.reason, 'RECIPE_DISABLED');
  assert.equal(failed.structuredContent.recipeFallback.recipeVersion, 1);
  assert.equal(failed.structuredContent.recipeFallback.effect, 'not_dispatched');
  assert.match(failed.structuredContent.operationId, /^recipe_replay_[a-f0-9]{24}$/);
  assert.equal(failed.structuredContent.executionPath, undefined, 'L2 error path must not claim a fallback success path');

  l2Mode = 'ok';
  const blocked = await hub.callTool('browser_task', failedArgs);
  assert.equal(blocked.isError, true, JSON.stringify(blocked.structuredContent));
  assert.equal(blocked.structuredContent.error.code, 'RECONCILIATION_REQUIRED');

  // A disabled recipe with no derived operationId (explicit caller operationId is bound to L2)
  // keeps full recipeFallback context for L2 errors and plain-text replies.
  await hub.callTool('aap_recipe', { op: 'save', name: 'disabled-read-recipe', domain: 'browser', description: 'Read', steps: [{ op: 'read', selector: '#status' }] });
  for (let i = 0; i < 3; i += 1) kernel.recordRecipeOutcome('disabled-read-recipe', false);
  assert.equal(kernel.getRecipe('disabled-read-recipe').disabled, true);
  l2Mode = 'plain';
  const plainOk = await hub.callTool('browser_task', {
    goal: 'Read',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'disabled-read-recipe', fallbackToL2: true },
  });
  assert.equal(plainOk.isError, undefined);
  assert.equal(plainOk.structuredContent.executionPath, 'l2_after_recipe_fallback');
  assert.equal(plainOk.structuredContent.recipeFallback.reason, 'RECIPE_DISABLED');
  assert.equal(plainOk.structuredContent.recipeFallback.effect, 'not_dispatched');
  assert.equal(plainOk.structuredContent.effect, 'applied');
  l2Mode = 'error';
  const plainError = await hub.callTool('browser_task', {
    goal: 'Read',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'disabled-read-recipe', fallbackToL2: true },
  });
  assert.equal(plainError.isError, true);
  assert.equal(plainError.structuredContent.recipeFallback.reason, 'RECIPE_DISABLED');
  assert.equal(plainError.structuredContent.recipeFallback.effect, 'not_dispatched');
});

test('auto-match disabled write recipe enforces ledger and rejects when fallbackToL2 is false', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-kr12-r3-auto-disabled-');
  const calls = [];
  let mode = 'uncertain';
  const hub = createHub({
    kernel,
    calls,
    browserBatchHandler: async args => {
      if (mode === 'uncertain') {
        const payload = {
          ok: false,
          dispatchUncertain: true,
          effect: 'unknown',
          error: { code: 'RECIPE_BATCH_FAILED', message: 'Write may have reached the site.', effect: 'unknown' },
        };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }
      const payload = { ok: true, completedSteps: args.steps.length, steps: args.steps.map(step => ({ op: step.op })), finalUrl: 'https://app.example.test/orders/done' };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
    },
  });
  t.after(async () => { await hub.close(); });

  const startUrl = 'https://app.example.test/auto-disabled?tab=1';
  await hub.callTool('aap_recipe', {
    op: 'save',
    name: 'auto-breaker-recipe',
    domain: 'browser',
    description: 'Submit an auto disabled order',
    steps: [
      { op: 'goto', url: startUrl },
      { op: 'fill', selector: '#name', value: '{{name}}' },
      { op: 'click', selector: '#submit' },
    ],
  });
  // One uncertain explicit write leaves 'Fay' unknown in the ledger; two more recorded
  // failures trip the circuit breaker so auto-match must treat the recipe as disabled.
  const first = await hub.callTool('browser_task', {
    goal: 'Submit an auto disabled order',
    startUrl,
    advanced: { recipe: 'auto-breaker-recipe', recipeParams: { name: 'Fay' } },
  });
  assert.equal(first.isError, true, JSON.stringify(first.structuredContent));
  assert.equal(first.structuredContent.effect, 'unknown');
  const opId = first.structuredContent.operationId;
  kernel.recordRecipeOutcome('auto-breaker-recipe', false);
  kernel.recordRecipeOutcome('auto-breaker-recipe', false);
  const tripped = kernel.getRecipe('auto-breaker-recipe');
  assert.equal(tripped.disabled, true);
  assert.equal(tripped.failureStreak, 3);
  assert.equal(calls.length, 1);

  // Auto-match retry after circuit breaker: unknown ledger wins over disabled fallback.
  const blocked = await hub.callTool('browser_task', {
    goal: 'Submit an auto disabled order',
    startUrl,
    advanced: { useRecipe: true, recipeParams: { name: 'Fay' } },
  });
  assert.equal(blocked.isError, true, JSON.stringify(blocked.structuredContent));
  assert.equal(blocked.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(blocked.structuredContent.operationId, opId);
  assert.equal(blocked.structuredContent.recipeVersion, 1);
  assert.equal(blocked.structuredContent.effect, 'unknown');
  assert.equal(calls.length, 1, 'auto-match disabled fallback must not dispatch L2 while ledger is unknown');

  // fallbackToL2:false with disabled auto-matched recipe refuses even for a fresh intent.
  const refused = await hub.callTool('browser_task', {
    goal: 'Submit an auto disabled order',
    startUrl,
    advanced: { useRecipe: true, recipeParams: { name: 'Fay' }, fallbackToL2: false },
  });
  assert.equal(refused.isError, true, JSON.stringify(refused.structuredContent));
  assert.equal(refused.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(refused.structuredContent.recipeVersion, 1);

  const newIntent = await hub.callTool('browser_task', {
    goal: 'Submit an auto disabled order',
    startUrl,
    advanced: { useRecipe: true, recipeParams: { name: 'Gus' }, fallbackToL2: false },
  });
  assert.equal(newIntent.isError, true, JSON.stringify(newIntent.structuredContent));
  assert.equal(newIntent.structuredContent.error.code, 'RECIPE_DISABLED');
  assert.equal(newIntent.structuredContent.effect, 'not_dispatched');
  assert.equal(newIntent.structuredContent.recipeVersion, 1);
  assert.equal(calls.length, 1, 'disabled recipe with fallbackToL2:false must dispatch nothing');
});

// ---------------------------------------------------------------------------
// R4 regression: P1-A..G, P2-H..M, P3-N
// ---------------------------------------------------------------------------

function createR4Hub({ kernel, calls, batch, l2 }) {
  return createAapHub({
    kernel,
    env: process.env,
    probeGateway: async () => ({ available: true }),
    callDownstream: async (kind, toolName, args, ctx) => {
      calls?.push({ kind, toolName, args, ctx });
      if (toolName === 'browser_batch') {
        return await batch(args);
      }
      if (toolName === 'browser_task') return await l2(args);
      throw new Error(`Unexpected downstream tool: ${toolName}`);
    },
  });
}
const R4_START = 'https://app.example.test/orders';
const r4OkBatch = async args => {
  const payload = { ok: true, completedSteps: args.steps.length, steps: args.steps.map(step => ({ op: step.op })), finalUrl: 'https://app.example.test/done' };
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
};
const r4UnknownBatch = async () => {
  const payload = { ok: false, dispatchUncertain: true, effect: 'unknown', error: { code: 'RECIPE_BATCH_FAILED', message: 'may have applied', effect: 'unknown' } };
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
};
const r4OkL2 = async args => {
  const payload = { ok: true, completed: true, answer: 'L2', sources: [args.startUrl] };
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
};
const r4SaveWrite = (hub, name, description) => hub.callTool('aap_recipe', {
  op: 'save', name, domain: 'browser', description,
  steps: [{ op: 'fill', selector: '#name', value: '{{name}}' }, { op: 'click', selector: '#submit' }],
});

test('P1-A auto-match scans every same-shape candidate ledger (archived/disabled/low-health) and never silently falls back', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-r4-p1a-');
  const calls = [];
  let batch = r4UnknownBatch;
  const hub = createR4Hub({ kernel, calls, batch: a => batch(a), l2: r4OkL2 });
  t.after(async () => { await hub.close(); });
  const call = advanced => hub.callTool('browser_task', { goal: 'Submit an order name', startUrl: R4_START, advanced });

  // 1) Single active recipe write stays unknown in the ledger.
  await r4SaveWrite(hub, 'p1a-a', 'Submit an order name');
  const first = await call({ recipe: 'p1a-a', recipeParams: { name: 'Ann' } });
  assert.equal(first.structuredContent.effect, 'unknown');
  const opId = first.structuredContent.operationId;
  const callsAfterFirst = calls.length;

  // 2) A second active same-shape recipe appears: auto-match must still hit the unknown ledger, not return ambiguity or L2.
  await r4SaveWrite(hub, 'p1a-b', 'Submit an order name');
  const autoUnknown = await call({ useRecipe: true, recipeParams: { name: 'Ann' } });
  assert.equal(autoUnknown.isError, true, JSON.stringify(autoUnknown.structuredContent));
  assert.equal(autoUnknown.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(autoUnknown.structuredContent.operationId, opId);
  assert.equal(calls.length, callsAfterFirst, 'unknown ledger must block before any dispatch even with a duplicate candidate');

  // 3) Reconcile applied -> auto-match must still block (OPERATION_ALREADY_APPLIED) instead of resolving ambiguity to L2.
  await hub.callTool('aap_resume', { op: 'reconcile_confirm', operationId: opId, confirmedEffect: 'applied' });
  const autoApplied = await call({ useRecipe: true, recipeParams: { name: 'Ann' } });
  assert.equal(autoApplied.isError, true, JSON.stringify(autoApplied.structuredContent));
  assert.equal(autoApplied.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(autoApplied.structuredContent.operationId, opId);
  assert.equal(calls.length, callsAfterFirst);

  // 4) Two active same-shape candidates with a fresh intent and fallbackToL2:false -> structured rejection, zero dispatch.
  const { kernel: kAmb } = await withTempAapEnv(t, 'aap-r4-p1a-amb-');
  const callsAmb = [];
  const hubAmb = createR4Hub({ kernel: kAmb, calls: callsAmb, batch: r4OkBatch, l2: r4OkL2 });
  t.after(async () => { await hubAmb.close(); });
  await r4SaveWrite(hubAmb, 'p1a-amb-a', 'Submit ambiguous order name');
  await r4SaveWrite(hubAmb, 'p1a-amb-b', 'Submit ambiguous order name');
  const ambiguous = await hubAmb.callTool('browser_task', { goal: 'Submit ambiguous order name', startUrl: R4_START, advanced: { useRecipe: true, recipeParams: { name: 'Ben' }, fallbackToL2: false } });
  assert.equal(ambiguous.isError, true, JSON.stringify(ambiguous.structuredContent));
  assert.equal(ambiguous.structuredContent.error.code, 'RECIPE_AMBIGUOUS');
  assert.equal(ambiguous.structuredContent.effect, 'not_dispatched');
  assert.equal(ambiguous.structuredContent.candidates.length, 2);
  assert.equal(callsAmb.length, 0);

  // 5) Low-health candidate (not disabled) with an unknown ledger is still scanned by auto-match.
  const { kernel: k2 } = await withTempAapEnv(t, 'aap-r4-p1a-low-');
  const calls2 = [];
  let mode2 = 'unknown';
  const hub2 = createR4Hub({
    kernel: k2,
    calls: calls2,
    batch: a => (mode2 === 'unknown' ? r4UnknownBatch(a) : r4OkBatch(a)),
    l2: r4OkL2,
  });
  t.after(async () => { await hub2.close(); });
  await r4SaveWrite(hub2, 'p1a-low', 'Submit low health name');
  const lowFirst = await hub2.callTool('browser_task', { goal: 'Submit low health name', startUrl: R4_START, advanced: { recipe: 'p1a-low', recipeParams: { name: 'Ann' } } });
  assert.equal(lowFirst.structuredContent.effect, 'unknown');
  k2.recordRecipeOutcome('p1a-low', true);
  k2.recordRecipeOutcome('p1a-low', false);
  const lowRec = k2.getRecipe('p1a-low');
  assert.equal(lowRec.disabled, false);
  assert.ok(lowRec.healthScore < 60, `healthScore ${lowRec.healthScore}`);
  const callsBeforeLow = calls2.length;
  const lowUnknown = await hub2.callTool('browser_task', { goal: 'Submit low health name', startUrl: R4_START, advanced: { useRecipe: true, recipeParams: { name: 'Ann' } } });
  assert.equal(lowUnknown.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(calls2.length, callsBeforeLow);
  const lowFresh = await hub2.callTool('browser_task', { goal: 'Submit low health name', startUrl: R4_START, advanced: { useRecipe: true, recipeParams: { name: 'Cid' }, fallbackToL2: false } });
  assert.equal(lowFresh.isError, true);
  assert.equal(lowFresh.structuredContent.effect, 'not_dispatched');
  assert.equal(lowFresh.structuredContent.error.code, 'RECIPE_DISABLED');
  assert.equal(lowFresh.structuredContent.reason, 'RECIPE_LOW_HEALTH');
  assert.equal(calls2.length, callsBeforeLow);

  // 6) Archived candidate with an applied ledger still blocks auto-match.
  const { kernel: k3 } = await withTempAapEnv(t, 'aap-r4-p1a-arch-');
  const calls3 = [];
  let mode3 = 'ok';
  const hub3 = createR4Hub({ kernel: k3, calls: calls3, batch: a => (mode3 === 'failure' ? r4UnknownBatch(a) : r4OkBatch(a)), l2: r4OkL2 });
  t.after(async () => { await hub3.close(); });
  await r4SaveWrite(hub3, 'p1a-arch', 'Submit archived name');
  const archOk = await hub3.callTool('browser_task', { goal: 'Submit archived name', startUrl: R4_START, advanced: { recipe: 'p1a-arch', recipeParams: { name: 'Dawn' }, fallbackToL2: false } });
  assert.equal(archOk.isError, undefined, JSON.stringify(archOk.structuredContent));
  k3.pruneRecipes({ archiveAfterDays: 1, nowMs: Date.now() + 2 * 86_400_000, dryRun: false });
  assert.equal(k3.getRecipe('p1a-arch').archived, true);
  const callsBeforeArch = calls3.length;
  const archAuto = await hub3.callTool('browser_task', { goal: 'Submit archived name', startUrl: R4_START, advanced: { useRecipe: true, recipeParams: { name: 'Dawn' } } });
  assert.equal(archAuto.isError, true, JSON.stringify(archAuto.structuredContent));
  assert.equal(archAuto.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(archAuto.structuredContent.operationId, archOk.structuredContent.operationId);
  assert.equal(calls3.length, callsBeforeArch);
});

test('P1-B explicit recipe_replay_* operationId is blocked by the ledger before L2, and L2 execution blocks unknown prior state', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-r4-p1b-');
  const calls = [];
  let batch = r4UnknownBatch;
  const hub = createR4Hub({ kernel, calls, batch: a => batch(a), l2: r4OkL2 });
  t.after(async () => { await hub.close(); });
  await r4SaveWrite(hub, 'p1b-r', 'Submit p1b order');
  const first = await hub.callTool('browser_task', { goal: 'Submit p1b order', startUrl: R4_START, advanced: { recipe: 'p1b-r', recipeParams: { name: 'Ann' } } });
  const opId = first.structuredContent.operationId;
  assert.match(opId, /^recipe_replay_[a-f0-9]{24}$/);
  const callsAfterFirst = calls.length;

  // Explicit top-level operationId with the derived receipt id: unknown blocks, no L2 RPC.
  const explicitUnknown = await hub.callTool('browser_task', { goal: 'Submit p1b order', startUrl: R4_START, operationId: opId, advanced: { recipe: 'p1b-r', recipeParams: { name: 'Ann' } } });
  assert.equal(explicitUnknown.isError, true);
  assert.equal(explicitUnknown.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(calls.length, callsAfterFirst, 'explicit unknown receipt must not dispatch');

  // Without any recipe locator (direct fallback to L2): still blocked before RPC.
  const explicitNoLocator = await hub.callTool('browser_task', { goal: 'Submit p1b order', startUrl: R4_START, operationId: opId, advanced: {} });
  assert.equal(explicitNoLocator.isError, true);
  assert.equal(explicitNoLocator.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(calls.length, callsAfterFirst);

  // Applied receipt id: OPERATION_ALREADY_APPLIED, no extra L2 RPC.
  await hub.callTool('aap_resume', { op: 'reconcile_confirm', operationId: opId, confirmedEffect: 'applied' });
  const explicitApplied = await hub.callTool('browser_task', { goal: 'Submit p1b order', startUrl: R4_START, operationId: opId, advanced: { recipe: 'p1b-r', recipeParams: { name: 'Ann' } } });
  assert.equal(explicitApplied.isError, true);
  assert.equal(explicitApplied.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(calls.length, callsAfterFirst);

  // A fresh explicit operationId is still allowed through to L2.
  const freshId = 'op-r4-fresh-explicit';
  const fresh = await hub.callTool('browser_task', { goal: 'Submit p1b order', startUrl: R4_START, operationId: freshId, advanced: {} });
  assert.equal(fresh.isError, undefined, JSON.stringify(fresh.structuredContent));
  assert.equal(calls.length, callsAfterFirst + 1);

  // P1-B L2 side: runCheckedBrowserTask must block state/effect=unknown without dispatch or laundering to applied.
  const { runCheckedBrowserTask } = await import('./browser-task-execution.mjs');
  const l2Dir = await mkdtemp(path.join(tmpdir(), 'aap-r4-p1b-l2-'));
  t.after(async () => { await rm(l2Dir, { recursive: true, force: true }); });
  const l2Env = { AAP_DATA_DIR: l2Dir, AAP_STATE_DB: path.join(l2Dir, 'state', 'aap.db') };
  const l2Kernel = openStateKernel({ env: l2Env });
  t.after(() => { try { l2Kernel.close(); } catch {} });
  const l2OpId = 'recipe_replay_' + 'b'.repeat(24);
  l2Kernel.reserveOperation({ operationId: l2OpId, domain: 'browser', target: R4_START, bindingHash: '' });
  l2Kernel.transitionOperation(l2OpId, { state: 'unknown', effect: 'unknown' });
  let l2Ran = 0;
  const l2Result = await runCheckedBrowserTask(
    l2Dir,
    async () => { l2Ran += 1; return { structuredContent: { ok: true } }; },
    { goal: 'Submit p1b order', startUrl: R4_START, operation: { id: l2OpId } },
    new AbortController().signal,
    {},
    { dbPath: l2Env.AAP_STATE_DB, leasesDir: path.join(l2Dir, 'leases'), env: l2Env },
  );
  assert.equal(l2Ran, 0, 'unknown prior state must not execute L2');
  assert.equal(l2Result.isError, true);
  assert.equal(l2Result.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  const l2Row = l2Kernel.getOperation(l2OpId);
  assert.equal(l2Row.state, 'unknown');
  assert.equal(l2Row.effect, 'unknown', 'unknown row must not be laundered to applied');
});

test('P1-C recipe locator with advanced.steps never bypasses the recipe ledger', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-r4-p1c-');
  const calls = [];
  let batch = r4UnknownBatch;
  const hub = createR4Hub({ kernel, calls, batch: a => batch(a), l2: r4OkL2 });
  t.after(async () => { await hub.close(); });
  await r4SaveWrite(hub, 'p1c-r', 'Submit p1c order');
  const first = await hub.callTool('browser_task', { goal: 'Submit p1c order', startUrl: R4_START, advanced: { recipe: 'p1c-r', recipeParams: { name: 'Ann' } } });
  const opId = first.structuredContent.operationId;
  const callsAfterFirst = calls.length;

  // Explicit recipe + advanced.steps: must hit the unknown ledger, never the batch fast path or L2.
  const withStepsUnknown = await hub.callTool('browser_task', {
    goal: 'Submit p1c order', startUrl: R4_START,
    advanced: { recipe: 'p1c-r', recipeParams: { name: 'Ann' }, steps: [{ op: 'click', selector: '#submit' }], fallbackToL2: true },
  });
  assert.equal(withStepsUnknown.isError, true);
  assert.equal(withStepsUnknown.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(withStepsUnknown.structuredContent.operationId, opId);
  assert.equal(calls.length, callsAfterFirst);

  // Applied ledger wins over the same conflicting options.
  await hub.callTool('aap_resume', { op: 'reconcile_confirm', operationId: opId, confirmedEffect: 'applied' });
  const withStepsApplied = await hub.callTool('browser_task', {
    goal: 'Submit p1c order', startUrl: R4_START,
    advanced: { recipe: 'p1c-r', recipeParams: { name: 'Ann' }, steps: [{ op: 'click', selector: '#submit' }], fallbackToL2: true },
  });
  assert.equal(withStepsApplied.isError, true);
  assert.equal(withStepsApplied.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(calls.length, callsAfterFirst);

  // Fresh intent with conflicting steps + fallbackToL2:false -> structured rejection, zero dispatch.
  const fresh = await hub.callTool('browser_task', {
    goal: 'Submit p1c order', startUrl: R4_START,
    advanced: { recipe: 'p1c-r', recipeParams: { name: 'Ben' }, steps: [{ op: 'click', selector: '#submit' }], fallbackToL2: false },
  });
  assert.equal(fresh.isError, true);
  assert.equal(fresh.structuredContent.error.code, 'RECIPE_OPTIONS_INCOMPATIBLE');
  assert.equal(fresh.structuredContent.effect, 'not_dispatched');
  assert.equal(calls.length, callsAfterFirst);

  // Advanced.steps on a recipe-locator request must not hit tryBrowserDirectFastPath for a fresh valid recipe.
  batch = r4OkBatch;
  const freshOk = await hub.callTool('browser_task', {
    goal: 'Submit p1c order', startUrl: R4_START,
    advanced: { recipe: 'p1c-r', recipeParams: { name: 'Ben' }, steps: [{ op: 'click', selector: '#submit' }], fallbackToL2: true },
  });
  // Either rejected as incompatible or transferred to L2 with the derived ledger; never the direct batch fast path with raw steps.
  assert.notEqual(freshOk.structuredContent?.executionPath, 'browser_batch');
});

test('P1-D R2 legacy plain-object replay id stays authoritative across the R3 null-prototype upgrade', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-r4-p1d-');
  const { createHash } = await import('node:crypto');
  const calls = [];
  const hub = createR4Hub({ kernel, calls, batch: r4OkBatch, l2: r4OkL2 });
  t.after(async () => { await hub.close(); });
  await hub.callTool('aap_recipe', {
    op: 'save', name: 'p1d-proto', domain: 'browser', description: 'Fill proto parameter',
    steps: [{ op: 'fill', selector: '#name', value: '{{__proto__}}' }, { op: 'click', selector: '#submit' }],
  });
  // R2 hashed params with a plain {} so every {__proto__: value} collapsed to params: {}.
  const r2Id = name => `recipe_replay_${createHash('sha256').update(JSON.stringify({
    v: 1, recipe: name, params: {}, startUrl: R4_START, sessionId: '', attachTab: null,
  }), 'utf8').digest('hex').slice(0, 24)}`;
  const call = (name, value) => hub.callTool('browser_task', {
    goal: `Fill proto parameter ${name}`, startUrl: R4_START,
    advanced: { recipe: name, recipeParams: JSON.parse(`{"__proto__":${JSON.stringify(value)}}`), fallbackToL2: false },
  });

  const legacyApplied = r2Id('p1d-proto');
  kernel.reserveOperation({ operationId: legacyApplied, domain: 'browser', target: R4_START, bindingHash: '' });
  kernel.transitionOperation(legacyApplied, { state: 'applied', effect: 'applied' });
  const blockedApplied = await call('p1d-proto', 'alpha');
  assert.equal(blockedApplied.isError, true, JSON.stringify(blockedApplied.structuredContent));
  assert.equal(blockedApplied.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(blockedApplied.structuredContent.operationId, legacyApplied);
  assert.equal(calls.length, 0);

  await hub.callTool('aap_recipe', {
    op: 'save', name: 'p1d-proto-unknown', domain: 'browser', description: 'Fill proto parameter p1d-proto-unknown',
    steps: [{ op: 'fill', selector: '#name', value: '{{__proto__}}' }, { op: 'click', selector: '#submit' }],
  });
  const legacyUnknown = r2Id('p1d-proto-unknown');
  kernel.reserveOperation({ operationId: legacyUnknown, domain: 'browser', target: R4_START, bindingHash: '' });
  kernel.transitionOperation(legacyUnknown, { state: 'unknown', effect: 'unknown' });
  const blockedUnknown = await call('p1d-proto-unknown', 'beta');
  assert.equal(blockedUnknown.isError, true, JSON.stringify(blockedUnknown.structuredContent));
  assert.equal(blockedUnknown.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(blockedUnknown.structuredContent.operationId, legacyUnknown);
  assert.equal(calls.length, 0);

  // A fresh recipe with no legacy row executes and mints a distinct R3-safe null-prototype id.
  await hub.callTool('aap_recipe', {
    op: 'save', name: 'p1d-proto-fresh', domain: 'browser', description: 'Fill proto parameter p1d-proto-fresh',
    steps: [{ op: 'fill', selector: '#name', value: '{{__proto__}}' }, { op: 'click', selector: '#submit' }],
  });
  const fresh = await call('p1d-proto-fresh', 'gamma');
  assert.equal(fresh.isError, undefined, JSON.stringify(fresh.structuredContent));
  assert.notEqual(fresh.structuredContent.operationId, legacyApplied);
  assert.notEqual(fresh.structuredContent.operationId, legacyUnknown);
  assert.equal(calls.length, 1);
});

test('P1-E isolated L2 fallback binds the derived recipe operationId so a later normal path is blocked', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-r4-p1e-');
  const calls = [];
  let l2 = async args => {
    const payload = { ok: true, completed: true, answer: 'L2 isolated', sources: [args.startUrl] };
    return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
  };
  const hub = createR4Hub({ kernel, calls, batch: r4OkBatch, l2: args => l2(args) });
  t.after(async () => { await hub.close(); });
  await r4SaveWrite(hub, 'p1e-r', 'Submit p1e order');

  // 1) session:"isolated" falls back to L2 carrying the derived operationId; L2 success settles applied.
  const isolated = await hub.callTool('browser_task', {
    goal: 'Submit p1e order', startUrl: R4_START,
    advanced: { recipe: 'p1e-r', recipeParams: { name: 'Ann' }, session: 'isolated' },
  });
  assert.equal(isolated.isError, undefined, JSON.stringify(isolated.structuredContent));
  assert.equal(isolated.structuredContent.executionPath, 'l2_after_recipe_fallback');
  const derivedId = isolated.structuredContent.recipeFallback.operationId;
  assert.match(derivedId, /^recipe_replay_[a-f0-9]{24}$/);
  assert.equal(isolated.structuredContent.operationId, derivedId);
  const l2Call = calls.find(call => call.toolName === 'browser_task');
  assert.equal(l2Call.args.operation.id, derivedId, 'L2 RPC must carry the derived operationId');
  assert.equal(calls.filter(call => call.toolName === 'browser_batch').length, 0);
  const row = kernel.getOperation(derivedId);
  assert.equal(row.state, 'applied');
  assert.equal(row.effect, 'applied');

  // 2) Dropping session:"isolated" and taking the normal fast path must be blocked by that same row.
  const callsBefore = calls.length;
  const normal = await hub.callTool('browser_task', {
    goal: 'Submit p1e order', startUrl: R4_START,
    advanced: { recipe: 'p1e-r', recipeParams: { name: 'Ann' }, fallbackToL2: false },
  });
  assert.equal(normal.isError, true, JSON.stringify(normal.structuredContent));
  assert.equal(normal.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(normal.structuredContent.operationId, derivedId);
  assert.equal(calls.length, callsBefore);

  // 3) L2 throwing marks unknown under the same row; retry on normal path requires reconciliation.
  l2 = async () => { throw new Error('L2 transport dropped'); };
  const thrown = await hub.callTool('browser_task', {
    goal: 'Submit p1e order', startUrl: R4_START,
    advanced: { recipe: 'p1e-r', recipeParams: { name: 'Bob' }, session: 'isolated' },
  });
  assert.equal(thrown.isError, true, JSON.stringify(thrown.structuredContent));
  assert.equal(thrown.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(thrown.structuredContent.effect, 'unknown');
  const bobId = thrown.structuredContent.operationId;
  assert.match(bobId, /^recipe_replay_[a-f0-9]{24}$/);
  assert.equal(kernel.getOperation(bobId).state, 'unknown');
  assert.equal(kernel.getOperation(bobId).effect, 'unknown');
  const callsBeforeRetry = calls.length;
  const retryNormal = await hub.callTool('browser_task', {
    goal: 'Submit p1e order', startUrl: R4_START,
    advanced: { recipe: 'p1e-r', recipeParams: { name: 'Bob' }, fallbackToL2: false },
  });
  assert.equal(retryNormal.isError, true, JSON.stringify(retryNormal.structuredContent));
  assert.equal(retryNormal.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(retryNormal.structuredContent.operationId, bobId);
  assert.equal(calls.length, callsBeforeRetry);
});

test('P2-H invalid or missing startUrl for goal+useRecipe returns a structured rejection with no uncaught TypeError', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-r4-p2h-');
  const calls = [];
  const hub = createR4Hub({ kernel, calls, batch: r4OkBatch, l2: r4OkL2 });
  t.after(async () => { await hub.close(); });
  await r4SaveWrite(hub, 'p2h-r', 'Submit p2h order');

  for (const startUrl of [undefined, '', 'not a url', 'ftp://app.example.test/orders']) {
    const base = { goal: 'Submit p2h order', advanced: { useRecipe: true, recipeParams: { name: 'Ann' }, fallbackToL2: false } };
    const res = await hub.callTool('browser_task', startUrl === undefined ? base : { ...base, startUrl });
    assert.equal(res.isError, true, JSON.stringify(res.structuredContent));
    assert.equal(res.structuredContent.error.code, 'RECIPE_NOT_FOUND');
    assert.equal(res.structuredContent.effect, 'not_dispatched');
    assert.equal(res.structuredContent.reason, 'INVALID_START_URL');
    assert.equal(res.structuredContent.candidates, 0);
  }
  assert.equal(calls.length, 0, 'invalid startUrl with useRecipe must dispatch nothing');

  // fallbackToL2 allowed: missing/invalid startUrl is an empty candidate set -> L2 path, no crash.
  const fallback = await hub.callTool('browser_task', { goal: 'Submit p2h order', startUrl: '', advanced: { useRecipe: true, recipeParams: { name: 'Ann' } } });
  assert.equal(fallback.isError, undefined, JSON.stringify(fallback.structuredContent));
  assert.equal(calls.filter(call => call.toolName === 'browser_task').length, 1);
});

test('P1-F and P3-N parameter validation precedes every fallback branch and survives hostile JS values', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-r4-p1f-');
  const calls = [];
  let batch = r4OkBatch;
  const hub = createR4Hub({ kernel, calls, batch: a => batch(a), l2: r4OkL2 });
  t.after(async () => { await hub.close(); });
  await r4SaveWrite(hub, 'p1f-r', 'Submit p1f order');

  // Put an applied ledger on {name:'Ann'} so any ordering bug that checks the ledger before
  // params would return OPERATION_ALREADY_APPLIED instead of the parameter rejection.
  const applied = await hub.callTool('browser_task', { goal: 'Submit p1f order', startUrl: R4_START, advanced: { recipe: 'p1f-r', recipeParams: { name: 'Ann' }, fallbackToL2: false } });
  assert.equal(applied.isError, undefined, JSON.stringify(applied.structuredContent));
  const callsBefore = calls.length;

  // P3-N: explicit extra: undefined on an applied-intent-shaped request reports RECIPE_PARAM_UNKNOWN.
  const unknownUndef = await hub.callTool('browser_task', {
    goal: 'Submit p1f order', startUrl: R4_START,
    advanced: { recipe: 'p1f-r', recipeParams: { name: 'Ann', extra: undefined }, fallbackToL2: true },
  });
  assert.equal(unknownUndef.isError, true, JSON.stringify(unknownUndef.structuredContent));
  assert.equal(unknownUndef.structuredContent.error.code, 'RECIPE_PARAM_UNKNOWN');
  assert.equal(unknownUndef.structuredContent.effect, 'not_dispatched');

  // P1-F: each fallback-shaped branch (isolated, mockRoutes, disabled, readonly, fallbackToL2 false, useRecipe)
  // still validates parameters first and names the recipe version with zero dispatch.
  const branches = [
    { session: 'isolated' },
    { mockRoutes: [{ urlPattern: '**/api/*' }] },
    { steps: [{ op: 'click', selector: '#submit' }] },
  ];
  for (const extra of branches) {
    const missing = await hub.callTool('browser_task', { goal: 'Submit p1f order', startUrl: R4_START, advanced: { recipe: 'p1f-r', fallbackToL2: true, ...extra } });
    assert.equal(missing.isError, true, JSON.stringify(missing.structuredContent));
    assert.equal(missing.structuredContent.error.code, 'RECIPE_PARAM_MISSING', `branch ${Object.keys(extra)[0]} must validate first`);
    assert.equal(missing.structuredContent.recipeVersion, 1);
    assert.equal(missing.structuredContent.effect, 'not_dispatched');

    const badType = await hub.callTool('browser_task', { goal: 'Submit p1f order', startUrl: R4_START, advanced: { recipe: 'p1f-r', recipeParams: { name: { nested: 1 } }, fallbackToL2: true, ...extra } });
    assert.equal(badType.isError, true);
    assert.equal(badType.structuredContent.error.code, 'RECIPE_PARAM_INVALID');
    assert.equal(badType.structuredContent.recipeVersion, 1);
  }
  // Disabled recipe branch: parameters still validated before RECIPE_DISABLED.
  kernel.recordRecipeOutcome('p1f-r', false);
  kernel.recordRecipeOutcome('p1f-r', false);
  kernel.recordRecipeOutcome('p1f-r', false);
  assert.equal(kernel.getRecipe('p1f-r').disabled, true);
  const disabledMissing = await hub.callTool('browser_task', { goal: 'Submit p1f order', startUrl: R4_START, advanced: { recipe: 'p1f-r', fallbackToL2: true } });
  assert.equal(disabledMissing.structuredContent.error.code, 'RECIPE_PARAM_MISSING');
  assert.equal(disabledMissing.structuredContent.effect, 'not_dispatched');
  const disabledExtra = await hub.callTool('browser_task', { goal: 'Submit p1f order', startUrl: R4_START, advanced: { recipe: 'p1f-r', recipeParams: { name: 'Zed', note: 'x' }, fallbackToL2: false } });
  assert.equal(disabledExtra.structuredContent.error.code, 'RECIPE_PARAM_UNKNOWN');
  const autoMissing = await hub.callTool('browser_task', { goal: 'Submit p1f order', startUrl: R4_START, advanced: { useRecipe: true, fallbackToL2: false } });
  assert.equal(autoMissing.structuredContent.error.code, 'RECIPE_PARAM_MISSING');
  assert.equal(autoMissing.structuredContent.effect, 'not_dispatched');
  assert.equal(calls.length, callsBefore, 'all parameter rejections must dispatch nothing');

  // P3-N hostile JS values: BigInt, circular object, throwing getter -> structured RECIPE_PARAM_INVALID, never throw.
  const bigintRes = await hub.callTool('browser_task', { goal: 'Submit p1f order', startUrl: R4_START, advanced: { recipe: 'p1f-r', recipeParams: { name: 1n }, fallbackToL2: true } });
  assert.equal(bigintRes.isError, true);
  assert.equal(bigintRes.structuredContent.error.code, 'RECIPE_PARAM_INVALID');
  assert.equal(bigintRes.structuredContent.effect, 'not_dispatched');
  assert.deepEqual(bigintRes.structuredContent.invalidParams, ['name']);

  const circular = {};
  circular.name = circular;
  const circularRes = await hub.callTool('browser_task', { goal: 'Submit p1f order', startUrl: R4_START, advanced: { recipe: 'p1f-r', recipeParams: circular, fallbackToL2: true } });
  assert.equal(circularRes.isError, true);
  assert.equal(circularRes.structuredContent.error.code, 'RECIPE_PARAM_INVALID');
  assert.equal(circularRes.structuredContent.effect, 'not_dispatched');

  const throwing = {};
  Object.defineProperty(throwing, 'name', { enumerable: true, get() { throw new Error('getter exploded'); } });
  const getterRes = await hub.callTool('browser_task', { goal: 'Submit p1f order', startUrl: R4_START, advanced: { recipe: 'p1f-r', recipeParams: throwing, fallbackToL2: true } });
  assert.equal(getterRes.isError, true);
  assert.equal(getterRes.structuredContent.error.code, 'RECIPE_PARAM_INVALID');
  assert.equal(getterRes.structuredContent.effect, 'not_dispatched');
  assert.equal(getterRes.structuredContent.recipeVersion, 1);
  assert.equal(calls.length, callsBefore, 'hostile parameter values must dispatch nothing');
});

test('P2-M read-only disabled recipe fallback keeps recipeFallback when L2 returns plain text or throws', async t => {
  const { kernel } = await withTempAapEnv(t, 'aap-r4-p2m-');
  const calls = [];
  let l2 = async () => ({ content: [{ type: 'text', text: 'L2 plain answer' }] });
  const hub = createR4Hub({ kernel, calls, batch: r4OkBatch, l2: args => l2(args) });
  t.after(async () => { await hub.close(); });
  await hub.callTool('aap_recipe', {
    op: 'save', name: 'p2m-ro', domain: 'browser', description: 'Read-only status lookup',
    steps: [{ op: 'extract', selector: '#status', name: 'status' }],
  });
  for (let i = 0; i < 3; i += 1) kernel.recordRecipeOutcome('p2m-ro', false);
  assert.equal(kernel.getRecipe('p2m-ro').disabled, true);

  const textRes = await hub.callTool('browser_task', { goal: 'Read-only status lookup', startUrl: R4_START, advanced: { recipe: 'p2m-ro', fallbackToL2: true } });
  assert.equal(textRes.isError, undefined, JSON.stringify(textRes.structuredContent));
  assert.ok(textRes.structuredContent, 'plain-text L2 result must still carry structured context');
  assert.equal(textRes.structuredContent.recipeFallback.recipe, 'p2m-ro');
  assert.equal(textRes.structuredContent.recipeFallback.reason, 'RECIPE_DISABLED');
  assert.equal(textRes.structuredContent.recipeFallback.effect, 'not_dispatched');
  assert.equal(textRes.structuredContent.effect, 'applied');

  l2 = async () => { throw new Error('L2 link dropped'); };
  const throwRes = await hub.callTool('browser_task', { goal: 'Read-only status lookup', startUrl: R4_START, advanced: { recipe: 'p2m-ro', fallbackToL2: true } });
  assert.equal(throwRes.isError, true, JSON.stringify(throwRes.structuredContent));
  assert.equal(throwRes.structuredContent.effect, 'unknown');
  assert.equal(throwRes.structuredContent.recipeFallback.recipe, 'p2m-ro');
  assert.equal(throwRes.structuredContent.recipeFallback.reason, 'RECIPE_DISABLED');
  assert.equal(calls.filter(call => call.toolName === 'browser_task').length, 2);
});

test('P2-N unknown ledger with trusted statusUrl queries GET first: not_applied unlocks retry, applied suppresses, all other outcomes stay locked', async t => {
  const hits = [];
  const status = { mode: 'unknown', expectedId: '', redirectTo: '' };
  const server = await startLoopbackServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'GET' || url.pathname !== '/api/status') {
      json(res, 404, { ok: false });
      return;
    }
    hits.push({ mode: status.mode, expectedId: status.expectedId });
    if (status.mode === 'http500') return json(res, 500, { ok: false });
    if (status.mode === 'html') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>ok</html>');
      return;
    }
    if (status.mode === 'redirect') {
      res.writeHead(302, { location: status.redirectTo || '/api/elsewhere' });
      res.end();
      return;
    }
    if (status.mode === 'wrongid') return json(res, 200, { operationId: 'recipe_replay_ffffffffffffffffffffffff', state: 'not_applied' });
    if (status.mode === 'badstate') return json(res, 200, { operationId: status.expectedId, state: 'done' });
    return json(res, 200, { operationId: status.expectedId, state: status.mode });
  });
  t.after(async () => { await server.close(); });
  const startUrl = `${server.baseUrl}/orders`;
  const statusUrl = `${server.baseUrl}/api/status`;
  const { kernel } = await withTempAapEnv(t, 'aap-r4-p2n-');
  const calls = [];
  let batch = r4UnknownBatch;
  const hub = createR4Hub({ kernel, calls, batch: a => batch(a), l2: r4OkL2 });
  t.after(async () => { await hub.close(); });
  await r4SaveWrite(hub, 'p2n-r', 'Submit p2n order');
  const call = () => hub.callTool('browser_task', {
    goal: 'Submit p2n order', startUrl,
    advanced: { recipe: 'p2n-r', recipeParams: { name: 'Nora' }, operation: { statusUrl } },
  });

  // 1) Unknown outcome without statusUrl still blocks immediately with zero status GET and zero dispatch.
  const first = await hub.callTool('browser_task', { goal: 'Submit p2n order', startUrl, advanced: { recipe: 'p2n-r', recipeParams: { name: 'Nora' } } });
  assert.equal(first.isError, true, JSON.stringify(first.structuredContent));
  assert.equal(first.structuredContent.effect, 'unknown');
  const opId = first.structuredContent.operationId;
  assert.equal(kernel.getOperation(opId).state, 'unknown');
  assert.match(opId, /^recipe_replay_[a-f0-9]{24}$/);
  assert.equal(hits.length, 0);
  status.expectedId = opId;

  // 2) Non-authoritative status outcomes keep the operation locked and dispatch nothing.
  for (const mode of ['unknown', 'badstate', 'http500', 'html', 'redirect', 'wrongid']) {
    status.mode = mode;
    const dispatchesBefore = calls.length;
    const res = await call();
    assert.equal(res.isError, true, `${mode}: ${JSON.stringify(res.structuredContent)}`);
    assert.equal(res.structuredContent.error.code, 'RECONCILIATION_REQUIRED', mode);
    assert.equal(res.structuredContent.operationId, opId, mode);
    assert.equal(res.structuredContent.effect, 'unknown', mode);
    assert.equal(calls.length, dispatchesBefore, `${mode} must dispatch nothing`);
    assert.equal(kernel.getOperation(opId).state, 'unknown', `${mode} must not launder the ledger`);
    assert.equal(hits.at(-1)?.mode, mode, `${mode} must have queried the status endpoint`);
  }

  // 3) Untrusted status URLs are never fetched and stay locked.
  const hitsBeforeUntrusted = hits.length;
  for (const badUrl of ['http://127.0.0.1:1/api/status', `${statusUrl}#frag`, `${statusUrl.replace('http://', 'http://user:pass@')}`, 'file:///tmp/status.json', 'not-a-url']) {
    const res = await hub.callTool('browser_task', {
      goal: 'Submit p2n order', startUrl,
      advanced: { recipe: 'p2n-r', recipeParams: { name: 'Nora' }, operation: { statusUrl: badUrl } },
    });
    assert.equal(res.isError, true, badUrl);
    assert.equal(res.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
    assert.equal(calls.length, 1, `untrusted ${badUrl} must dispatch nothing`);
  }
  assert.equal(hits.length, hitsBeforeUntrusted, 'untrusted status URLs must not be fetched');

  // 4) Authoritative not_applied unlocks the same-parameter retry and preserves the operationId.
  // Blocked probes above count as recipe outcomes; reset the breaker so the explicit retry is runnable.
  kernel.recordRecipeOutcome('p2n-r', true);
  assert.equal(kernel.getRecipe('p2n-r').disabled, false);
  for (let i = 0; i < 6; i += 1) kernel.recordRecipeOutcome('p2n-r', true);
  assert.ok(kernel.getRecipe('p2n-r').healthScore >= 60, JSON.stringify(kernel.getRecipe('p2n-r')));
  status.mode = 'not_applied';
  batch = r4OkBatch;
  const dispatchesBeforeRetry = calls.length;
  const retried = await hub.callTool('browser_task', {
    goal: 'Submit p2n order', startUrl,
    advanced: { recipe: 'p2n-r', recipeParams: { name: 'Nora' }, fallbackToL2: false, operation: { statusUrl } },
  });
  assert.equal(retried.isError, undefined, JSON.stringify(retried.structuredContent));
  assert.equal(retried.structuredContent.operationId, opId);
  assert.equal(retried.structuredContent.executionPath, 'recipe_fast_path');
  assert.equal(calls.length, dispatchesBeforeRetry + 1);
  assert.equal(kernel.getOperation(opId).state, 'applied');
  const retriedReplay = await call();
  assert.equal(retriedReplay.isError, true);
  assert.equal(retriedReplay.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(calls.length, dispatchesBeforeRetry + 1);

  // 4b) Auto-match (useRecipe) on a healthy recipe also unlocks after authoritative not_applied.
  batch = r4UnknownBatch;
  await r4SaveWrite(hub, 'p2n-auto', 'Submit p2n auto order');
  const autoFirst = await hub.callTool('browser_task', { goal: 'Submit p2n auto order', startUrl, advanced: { useRecipe: true, recipeParams: { name: 'Quinn' }, fallbackToL2: false } });
  assert.equal(autoFirst.isError, true, JSON.stringify(autoFirst.structuredContent));
  assert.equal(autoFirst.structuredContent.effect, 'unknown');
  const autoOp = autoFirst.structuredContent.operationId;
  for (let i = 0; i < 6; i += 1) kernel.recordRecipeOutcome('p2n-auto', true);
  assert.ok(kernel.getRecipe('p2n-auto').healthScore >= 60, JSON.stringify(kernel.getRecipe('p2n-auto')));
  batch = r4OkBatch;
  status.expectedId = autoOp;
  status.mode = 'not_applied';
  const autoRetried = await hub.callTool('browser_task', {
    goal: 'Submit p2n auto order', startUrl,
    advanced: { useRecipe: true, recipeParams: { name: 'Quinn' }, fallbackToL2: false, operation: { statusUrl } },
  });
  assert.equal(autoRetried.isError, undefined, JSON.stringify(autoRetried.structuredContent));
  assert.equal(autoRetried.structuredContent.operationId, autoOp);
  assert.equal(autoRetried.structuredContent.executionPath, 'recipe_fast_path');
  assert.equal(kernel.getOperation(autoOp).state, 'applied');
  status.expectedId = opId;

  // 5) Authoritative applied on a separate unknown row suppresses replay with zero dispatch.
  batch = r4UnknownBatch;
  await r4SaveWrite(hub, 'p2n-applied', 'Submit p2n applied order');
  const appliedFirst = await hub.callTool('browser_task', { goal: 'Submit p2n applied order', startUrl, advanced: { recipe: 'p2n-applied', recipeParams: { name: 'Owen' } } });
  assert.equal(appliedFirst.structuredContent.effect, 'unknown');
  const appliedOp = appliedFirst.structuredContent.operationId;
  status.expectedId = appliedOp;
  status.mode = 'applied';
  const dispatchesBeforeApplied = calls.length;
  const appliedRes = await hub.callTool('browser_task', {
    goal: 'Submit p2n applied order', startUrl,
    advanced: { recipe: 'p2n-applied', recipeParams: { name: 'Owen' }, operation: { statusUrl } },
  });
  assert.equal(appliedRes.isError, true, JSON.stringify(appliedRes.structuredContent));
  assert.equal(appliedRes.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(appliedRes.structuredContent.operationId, appliedOp);
  assert.equal(appliedRes.structuredContent.effect, 'applied');
  assert.equal(calls.length, dispatchesBeforeApplied);
  assert.equal(kernel.getOperation(appliedOp).state, 'applied');

  // 5b) A cleanup_unverified row only accepts positive applied proof; not_applied keeps it locked.
  const cleanupOp = 'recipe_replay_' + 'd'.repeat(24);
  kernel.reserveOperation({ operationId: cleanupOp, domain: 'browser', target: startUrl, bindingHash: '' });
  kernel.transitionOperation(cleanupOp, { state: 'cleanup_unverified', effect: 'unknown' });
  status.expectedId = cleanupOp;
  status.mode = 'not_applied';
  const cleanupLocked = await hub.callTool('browser_task', {
    goal: 'Submit p2n cleanup order', startUrl, operationId: cleanupOp,
    advanced: { recipe: 'p2n-r', recipeParams: { name: 'Cleo' }, operation: { statusUrl } },
  });
  assert.equal(cleanupLocked.isError, true, JSON.stringify(cleanupLocked.structuredContent));
  assert.equal(cleanupLocked.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(cleanupLocked.structuredContent.statusReason, 'CLEANUP_NOT_CONFIRMED');
  assert.equal(kernel.getOperation(cleanupOp).state, 'cleanup_unverified');
  status.mode = 'applied';
  const cleanupApplied = await hub.callTool('browser_task', {
    goal: 'Submit p2n cleanup order', startUrl, operationId: cleanupOp,
    advanced: { recipe: 'p2n-r', recipeParams: { name: 'Cleo' }, operation: { statusUrl } },
  });
  assert.equal(cleanupApplied.isError, true, JSON.stringify(cleanupApplied.structuredContent));
  assert.equal(cleanupApplied.structuredContent.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(kernel.getOperation(cleanupOp).state, 'applied');

  // 6) Explicit recipe_replay_* operationId without a recipe locator also honors trusted statusUrl before L2.
  batch = r4UnknownBatch;
  await r4SaveWrite(hub, 'p2n-explicit', 'Submit p2n explicit order');
  const explicitFirst = await hub.callTool('browser_task', { goal: 'Submit p2n explicit order', startUrl, advanced: { recipe: 'p2n-explicit', recipeParams: { name: 'Pia' } } });
  assert.equal(explicitFirst.isError, true, JSON.stringify(explicitFirst.structuredContent));
  const explicitOp = explicitFirst.structuredContent.operationId;
  status.expectedId = explicitOp;
  status.mode = 'not_applied';
  const l2Before = calls.filter(c => c.toolName === 'browser_task').length;
  const explicitRes = await hub.callTool('browser_task', {
    goal: 'Submit p2n explicit order', startUrl, operationId: explicitOp,
    advanced: { operation: { statusUrl } },
  });
  assert.equal(explicitRes.isError, undefined, JSON.stringify(explicitRes.structuredContent));
  assert.equal(calls.filter(c => c.toolName === 'browser_task').length, l2Before + 1);
  assert.notEqual(kernel.getOperation(explicitOp).state, 'unknown');

  // 6b) Authoritative not_applied unlocks the recipe->L2 fallback branch (incompatible option) with the same operationId.
  batch = r4UnknownBatch;
  await r4SaveWrite(hub, 'p2n-fallback', 'Submit p2n fallback order');
  const fallbackFirst = await hub.callTool('browser_task', { goal: 'Submit p2n fallback order', startUrl, advanced: { recipe: 'p2n-fallback', recipeParams: { name: 'Rae' } } });
  assert.equal(fallbackFirst.isError, true, JSON.stringify(fallbackFirst.structuredContent));
  const fallbackOp = fallbackFirst.structuredContent.operationId;
  batch = r4OkBatch;
  const fallbackBlocked = await hub.callTool('browser_task', {
    goal: 'Submit p2n fallback order', startUrl,
    advanced: { recipe: 'p2n-fallback', recipeParams: { name: 'Rae' }, session: 'isolated' },
  });
  assert.equal(fallbackBlocked.isError, true, JSON.stringify(fallbackBlocked.structuredContent));
  assert.equal(fallbackBlocked.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  status.expectedId = fallbackOp;
  status.mode = 'not_applied';
  const l2FallbackBefore = calls.filter(c => c.toolName === 'browser_task').length;
  const fallbackRetried = await hub.callTool('browser_task', {
    goal: 'Submit p2n fallback order', startUrl,
    advanced: { recipe: 'p2n-fallback', recipeParams: { name: 'Rae' }, session: 'isolated', operation: { statusUrl } },
  });
  assert.equal(fallbackRetried.isError, undefined, JSON.stringify(fallbackRetried.structuredContent));
  assert.equal(fallbackRetried.structuredContent.executionPath, 'l2_after_recipe_fallback');
  assert.equal(fallbackRetried.structuredContent.operationId, fallbackOp);
  assert.equal(calls.filter(c => c.toolName === 'browser_task').length, l2FallbackBefore + 1);
  const fallbackL2Call = calls.filter(c => c.toolName === 'browser_task').at(-1);
  assert.equal(fallbackL2Call.args.operation.id, fallbackOp);
  assert.equal(kernel.getOperation(fallbackOp).state, 'applied');

  // 7) L2 runCheckedBrowserTask unknown row with trusted statusUrl: GET decides; non-authoritative stays locked.
  const { runCheckedBrowserTask } = await import('./browser-task-execution.mjs');
  const l2Dir = await mkdtemp(path.join(tmpdir(), 'aap-r4-p2n-l2-'));
  t.after(async () => { await rm(l2Dir, { recursive: true, force: true }); });
  const l2Env = { AAP_DATA_DIR: l2Dir, AAP_STATE_DB: path.join(l2Dir, 'state', 'aap.db') };
  const l2Kernel = openStateKernel({ env: l2Env });
  t.after(() => { try { l2Kernel.close(); } catch {} });
  const l2OpId = 'recipe_replay_' + 'c'.repeat(24);
  l2Kernel.reserveOperation({ operationId: l2OpId, domain: 'browser', target: startUrl, bindingHash: '' });
  l2Kernel.transitionOperation(l2OpId, { state: 'unknown', effect: 'unknown' });
  let l2Ran = 0;
  const l2Args = { goal: 'Submit p2n order', startUrl, operation: { id: l2OpId, statusUrl } };
  status.expectedId = l2OpId;
  status.mode = 'unknown';
  const l2Locked = await runCheckedBrowserTask(
    l2Dir, async () => { l2Ran += 1; return { structuredContent: { ok: true } }; }, l2Args,
    new AbortController().signal, {}, { dbPath: l2Env.AAP_STATE_DB, leasesDir: path.join(l2Dir, 'leases'), env: l2Env },
  );
  assert.equal(l2Ran, 0, 'unknown status must keep L2 locked');
  assert.equal(l2Locked.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(l2Kernel.getOperation(l2OpId).state, 'unknown');
  status.mode = 'not_applied';
  const l2Retried = await runCheckedBrowserTask(
    l2Dir, async () => { l2Ran += 1; return { structuredContent: { ok: true } }; }, l2Args,
    new AbortController().signal, {}, { dbPath: l2Env.AAP_STATE_DB, leasesDir: path.join(l2Dir, 'leases'), env: l2Env },
  );
  assert.equal(l2Ran, 1, 'authoritative not_applied must let L2 run once');
  assert.notEqual(l2Retried.structuredContent.error?.code, 'RECONCILIATION_REQUIRED');
  assert.notEqual(l2Kernel.getOperation(l2OpId).state, 'unknown');
});
