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

  // Disabled fallback has no derived operationId; an L2 error must keep recipeFallback context.
  const failed = await hub.callTool('browser_task', {
    goal: 'Submit',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'disabled-fallback-recipe', fallbackToL2: true },
  });
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.recipeFallback.reason, 'RECIPE_DISABLED');
  assert.equal(failed.structuredContent.recipeFallback.recipeVersion, 1);
  assert.equal(failed.structuredContent.recipeFallback.effect, 'not_dispatched');
  assert.equal(failed.structuredContent.executionPath, undefined, 'L2 error path must not claim a fallback success path');

  l2Mode = 'ok';
  const ok = await hub.callTool('browser_task', {
    goal: 'Submit',
    startUrl: 'https://app.example.test/orders',
    advanced: { recipe: 'disabled-fallback-recipe', fallbackToL2: true },
  });
  assert.equal(ok.isError, undefined, JSON.stringify(ok.structuredContent));
  assert.equal(ok.structuredContent.executionPath, 'l2_after_recipe_fallback');
  assert.equal(ok.structuredContent.recipeFallback.effect, 'not_dispatched');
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
