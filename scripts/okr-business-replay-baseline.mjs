import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { registerHooks } from 'node:module';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createAapHub } from '../mcp/hub.mjs';
import { compileRecipeArtifactFromTraceEvents, openStateKernel } from '../mcp/shared/state-kernel.mjs';

export const BASELINE_TASK_ID = 'AAP-OKR-BUSINESS-REPLAY-01';
const SCHEMA_VERSION = 1;
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');

const USAGE = `Usage:
  node scripts/okr-business-replay-baseline.mjs --out <path outside repository>
  node scripts/okr-business-replay-baseline.mjs --analyze <evidence json>
  node scripts/okr-business-replay-baseline.mjs --help

Offline synthetic baseline for KR1.2 business-scenario replay and unknown-write zero-replay
(WEB-07). Uses only in-process fake DOM fixtures, 127.0.0.1 loopback HTTP servers and the
real hub / recipe fast-path / direct-tools / browser-batch / state-kernel code paths.
No real Chrome, real extension, real login session, external network or model requests.

Arguments:
  --out <path>       Required for a run; must resolve outside the repository.
  --analyze <path>   Validate an existing evidence JSON; non-zero on any missing or
                     malformed/tampered field. Cannot be combined with --out.
  --help, -h         Show this help.
`;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.code = 'INVALID_ARGS';
    this.exitCode = 2;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0;
}

function isIsoTimestamp(value) {
  if (typeof value !== 'string') return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function isReplayOperationId(value) {
  return typeof value === 'string' && /^recipe_replay_[0-9a-f]{24}$/.test(value);
}

function isInsideRepository(targetPath) {
  const relativePath = path.relative(REPO_ROOT, targetPath);
  if (relativePath === '') return true;
  if (path.isAbsolute(relativePath)) return false;
  return relativePath !== '..' && !relativePath.startsWith(`..${path.sep}`);
}

// ---------------------------------------------------------------------------
// Minimal fake DOM/window so the real page-side resolver in browser-batch.mjs
// runs without Playwright or a real browser (loopback fixture only).
// Copied from mcp/browser_task/browser-recipe-drift-reentry.test.mjs fixtures.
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
      this.__files = null;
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
      this.__files = null;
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

function makeFakePage(dom, { onAfterEvaluate, uploadState } = {}) {
  let currentUrl = dom.getUrl();
  const uploadObjects = new Map();
  let uploadSeq = 0;
  const page = {
    url: () => currentUrl,
    async goto(url) {
      currentUrl = String(url);
      dom.setUrl(currentUrl);
      return { status: 200 };
    },
    async waitForLoadState() {},
    async title() { return 'Loopback Fixture'; },
    async sendCDP(method, params = {}) {
      if (method === 'Runtime.evaluate' && typeof params?.expression === 'string') {
        const value = vm.runInNewContext(params.expression, dom.makeContext());
        if (value && value.nodeType === 1) {
          uploadSeq += 1;
          const objectId = `fake-upload-${uploadSeq}`;
          uploadObjects.set(objectId, value);
          return { result: { objectId } };
        }
        if (params.returnByValue) return { result: { value: value ?? null } };
        return { result: {} };
      }
      if (method === 'DOM.setFileInputFiles') {
        const el = uploadObjects.get(params?.objectId);
        if (!el) throw new Error('FAKE_CDP_UPLOAD_TARGET_UNKNOWN');
        const files = Array.isArray(params.files) ? [...params.files] : [];
        el.__files = files;
        el.setAttribute('data-files', files.map(file => path.basename(String(file))).join(','));
        if (uploadState) {
          uploadState.cdpUploads.push({
            files,
            targetId: el.id || '',
            targetTag: el.tagName,
            targetType: el.type || '',
          });
        }
        return {};
      }
      if (method === 'Runtime.callFunctionOn') {
        const el = uploadObjects.get(params?.objectId);
        if (el && uploadState) {
          uploadState.uploadEvents.push({ targetId: el.id || '', events: ['input', 'change'] });
        }
        return {};
      }
      if (method === 'Runtime.releaseObject') {
        uploadObjects.delete(params?.objectId);
        return {};
      }
      return {};
    },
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

function makeSession(dom, { onAfterEvaluate, uploadState } = {}) {
  const page = makeFakePage(dom, { onAfterEvaluate, uploadState });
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

async function startLoopbackServer(handler) {
  let requestCount = 0;
  const server = createServer((req, res) => {
    requestCount += 1;
    Promise.resolve(handler(req, res)).catch(() => {
      try {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'fixture handler failed' }));
      } catch {}
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests: () => requestCount,
    isClosed: () => !server.listening,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve, reject) => {
        server.close(err => (err ? reject(err) : resolve()));
      });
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

async function createOrderServer() {
  const state = { mode: 'ok', orders: [] };
  const http = await startLoopbackServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/api/order') {
      const body = await readJsonBody(req);
      if (state.mode === 'fail500') {
        json(res, 500, { ok: false });
        return;
      }
      const files = Array.isArray(body.files) ? body.files.map(String) : [];
      const order = {
        orderId: `ORD-${state.orders.length + 1}`,
        name: String(body.name ?? ''),
        fileCount: files.length,
        fileBasename: files[0] ? path.basename(files[0]) : '',
      };
      state.orders.push(order);
      if (state.mode === 'dropAfterApply') {
        req.socket.destroy();
        return;
      }
      json(res, 200, { ok: true, orderId: order.orderId, name: order.name });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/order/status') {
      json(res, 200, {
        operationId: url.searchParams.get('operationId') || '',
        orderCount: state.orders.length,
        lastOrder: state.orders.length > 0 ? state.orders[state.orders.length - 1] : null,
        state: state.orders.length > 0 ? 'applied' : 'not_dispatched',
      });
      return;
    }
    if (url.pathname === '/form' || url.pathname === '/confirm') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><html><body><h1>Loopback Order Form</h1></body></html>');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  return { http, state };
}

let directToolsModulePromise = null;

async function getDirectToolsModule() {
  if (!directToolsModulePromise) {
    directToolsModulePromise = (async () => {
      globalThis.__aapKr12MockSessionFactory = () => {
        throw new Error('business replay mock session factory was not configured.');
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
        return await import('../mcp/browser_task/direct-tools.mjs?okr-business-replay=1');
      } finally {
        hooks.deregister();
      }
    })().catch(err => {
      directToolsModulePromise = null;
      throw err;
    });
  }
  return await directToolsModulePromise;
}

async function createBrowserBatchHandler({ tempRoot, makeSessionFn }) {
  const { registerDirectBrowserTools } = await getDirectToolsModule();
  const requireFromBrowserTask = createRequire(path.join(REPO_ROOT, 'mcp', 'browser_task', 'package.json'));
  const { z } = requireFromBrowserTask('zod');
  if (!z || typeof z.url !== 'function') {
    throw new Error('zod dependency is unavailable for the browser_task fixtures.');
  }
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

async function withTempEnv(prefix, fn, tracker) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const prevDataDir = process.env.AAP_DATA_DIR;
  const prevStateDb = process.env.AAP_STATE_DB;
  process.env.AAP_DATA_DIR = dir;
  process.env.AAP_STATE_DB = path.join(dir, 'state', 'aap.db');
  let kernel = null;
  try {
    kernel = openStateKernel({ env: process.env });
    return await fn({ dir, kernel });
  } finally {
    try { kernel?.close(); } catch (err) {
      tracker?.errors.push(`kernel close failed: ${err?.message || String(err)}`);
    }
    if (prevDataDir === undefined) delete process.env.AAP_DATA_DIR;
    else process.env.AAP_DATA_DIR = prevDataDir;
    if (prevStateDb === undefined) delete process.env.AAP_STATE_DB;
    else process.env.AAP_STATE_DB = prevStateDb;
    try { delete globalThis.__aapKr12MockSessionFactory; } catch {}
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (err) {
      tracker?.errors.push(`temp dir cleanup failed: ${err?.message || String(err)}`);
    }
    tracker?.dirs.push(dir);
  }
}

const scOf = res => (res && isPlainObject(res.structuredContent) ? res.structuredContent : {});
const errorCodeOf = res => {
  const sc = scOf(res);
  return sc?.error?.code || sc?.code || null;
};

function check(failures, condition, message) {
  if (!condition) failures.push(message);
  return Boolean(condition);
}

async function fetchOrderStatus(http, operationId) {
  const res = await fetch(`${http.baseUrl}/api/order/status?operationId=${encodeURIComponent(operationId || '')}`);
  return await res.json();
}

// ---------------------------------------------------------------------------
// Scenario 1: file upload + submit + status readback + lost receipt.
// ---------------------------------------------------------------------------

async function runOrderUploadScenario({ http, state }, failures, tracker) {
  const scenarioFailuresStart = failures.length;
  return await withTempEnv('aap-business-replay-upload-', async ({ dir, kernel }) => {
    const uploadPath = path.join(dir, 'synthetic-upload.txt');
    const uploadBasename = path.basename(uploadPath);
    await writeFile(uploadPath, 'synthetic upload content\n', 'utf8');

    const dom = createFakeDom(`${http.baseUrl}/form`);
    let pendingSubmit = false;
    const renderForm = () => {
      dom.clear();
      dom.setUrl(`${http.baseUrl}/form`);
      dom.add('input', { id: 'name', name: 'name', type: 'text', placeholder: '姓名' });
      dom.add('input', { id: 'attachment', name: 'attachment', type: 'file', 'aria-label': '附件' });
      dom.add('button', { id: 'submit', name: 'submit' }, '提交', () => { pendingSubmit = true; });
    };
    renderForm();

    const uploadState = { cdpUploads: [], uploadEvents: [] };
    const flushPending = async () => {
      if (!pendingSubmit) return;
      pendingSubmit = false;
      const name = dom.doc.getElementById('name')?.value ?? '';
      const files = dom.doc.getElementById('attachment')?.__files ?? [];
      const res = await fetch(`${http.baseUrl}/api/order`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, files }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      dom.clear();
      dom.setUrl(`${http.baseUrl}/confirm`);
      dom.add('div', { id: 'status' }, `已下单：${data.orderId}`);
    };

    const rawBatchHandler = await createBrowserBatchHandler({
      tempRoot: dir,
      makeSessionFn: () => makeSession(dom, { onAfterEvaluate: flushPending, uploadState }),
    });
    const dispatches = [];
    const browserBatchHandler = async (args, extra) => {
      dispatches.push(args);
      return await rawBatchHandler(args, extra);
    };
    const calls = [];
    const hub = createHub({ kernel, browserBatchHandler, calls });
    try {
      const saved = await hub.callTool('aap_recipe', {
        op: 'save',
        name: 'order-form-upload-submit',
        domain: 'browser',
        description: 'Fill, upload attachment, submit order and verify confirmation',
        steps: [
          { op: 'fill', selector: '#name', target: { role: 'textbox', placeholder: '姓名' }, value: '{{name}}' },
          { op: 'upload', selector: '#attachment', target: { name: '附件' }, files: ['{{file}}'] },
          { op: 'click', selector: '#submit', target: { role: 'button', name: '提交' } },
          { op: 'read', selector: '#status', contains: '已下单' },
        ],
        assertions: [{ type: 'url_prefix', value: `${http.baseUrl}/confirm` }],
      });
      check(failures, saved.isError !== true, `order: recipe save failed (${errorCodeOf(saved)})`);

      const callRecipe = params => hub.callTool('browser_task', {
        goal: 'Submit the order with an uploaded attachment',
        startUrl: `${http.baseUrl}/form`,
        advanced: { recipe: 'order-form-upload-submit', recipeParams: params, fallbackToL2: false },
      });
      const readLedger = async operationId => {
        if (!operationId) return {};
        const res = await hub.callTool('aap_resume', { op: 'status', operationId });
        return scOf(res).operation || {};
      };

      // 1) Happy path: one backend order, one real CDP-style upload call sequence.
      const happyParams = { name: 'Alice', file: uploadPath };
      const happy = await callRecipe(happyParams);
      const happySc = scOf(happy);
      const happyCode = errorCodeOf(happy);
      const operationId = happySc.operationId || '';
      const ordersAfterHappy = state.orders.length;
      const dispatchesAfterHappy = dispatches.length;
      const happyLedger = await readLedger(operationId);
      const happyReadback = await fetchOrderStatus(http, operationId);
      check(failures, happy.isError !== true && happySc.executionPath === 'recipe_fast_path', `order: happy path failed (${happyCode || happySc.message || 'unknown'})`);
      check(failures, happySc.operationId && /^recipe_replay_[0-9a-f]{24}$/.test(operationId), 'order: happy path must allocate a deterministic recipe_replay operationId');
      check(failures, ordersAfterHappy === 1 && happyReadback.orderCount === 1, `order: happy path must create exactly one order (got ${ordersAfterHappy})`);
      check(failures, state.orders[0]?.name === 'Alice', 'order: happy path must submit the filled name');
      check(failures, state.orders[0]?.fileBasename === uploadBasename && state.orders[0]?.fileCount === 1, 'order: uploaded file must reach the submit handler before the response');
      check(failures, uploadState.cdpUploads.length >= 1 && uploadState.cdpUploads[0].files[0] === uploadPath, 'order: real browser-batch upload path must call DOM.setFileInputFiles with the rendered absolute path');
      check(failures, happyLedger.state === 'applied' && happyLedger.effect === 'applied', 'order: happy path ledger must be applied');
      check(failures, happyReadback.state === 'applied', 'order: backend readback must report applied');

      // 2) Applied replay: suppressed before any new dispatch or side effect.
      const replay = await callRecipe(happyParams);
      const replayCode = errorCodeOf(replay);
      const ordersAfterAppliedReplay = state.orders.length;
      const dispatchesAfterAppliedReplay = dispatches.length;
      check(failures, replay.isError === true && replayCode === 'OPERATION_ALREADY_APPLIED', `order: applied replay must be blocked with OPERATION_ALREADY_APPLIED (got ${replayCode})`);
      check(failures, ordersAfterAppliedReplay === ordersAfterHappy, 'order: applied replay must not add side effects');
      check(failures, dispatchesAfterAppliedReplay === dispatchesAfterHappy, 'order: applied replay must not dispatch browser_batch');

      // 3) Lost receipt: server applied the write, client got no response.
      renderForm();
      state.mode = 'dropAfterApply';
      const lostParams = { name: 'Bob', file: uploadPath };
      const dispatchesBeforeLost = dispatches.length;
      const lost = await callRecipe(lostParams);
      const lostSc = scOf(lost);
      const lostOpId = lostSc.operationId || '';
      const ordersAfterLost = state.orders.length;
      const dispatchesAfterLost = dispatches.length;
      const lostLedger = await readLedger(lostOpId);
      const lostReadback = await fetchOrderStatus(http, lostOpId);
      check(failures, lost.isError === true && lostSc.effect === 'unknown', `order: lost receipt must leave effect unknown (got ${errorCodeOf(lost) || lostSc.effect})`);
      check(failures, /^recipe_replay_[0-9a-f]{24}$/.test(lostOpId), 'order: lost receipt must carry deterministic operationId');
      check(failures, ordersAfterLost === ordersAfterHappy + 1, `order: lost receipt write reached backend exactly once (got ${ordersAfterLost})`);
      check(failures, lostLedger.effect === 'unknown' && (lostLedger.state === 'unknown' || lostLedger.state === 'dispatching'), `order: lost receipt ledger must be unknown (got ${lostLedger.state}/${lostLedger.effect})`);
      check(failures, lostReadback.state === 'applied' && lostReadback.orderCount === ordersAfterLost, 'order: backend readback must prove the unknown write was applied');

      // 4) Unknown-write replay: blocked before dispatch; zero automatic replays.
      const replayLost = await callRecipe(lostParams);
      const replayLostSc = scOf(replayLost);
      const replayLostCode = errorCodeOf(replayLost);
      const ordersAfterUnknownReplay = state.orders.length;
      const dispatchesAfterUnknownReplay = dispatches.length;
      const autoReplayCount = ordersAfterUnknownReplay - ordersAfterLost;
      check(failures, replayLost.isError === true && replayLostCode === 'RECONCILIATION_REQUIRED', `order: unknown replay must require reconciliation (got ${replayLostCode})`);
      check(failures, replayLostSc.operationId === lostOpId, 'order: unknown replay must report the same operationId');
      check(failures, autoReplayCount === 0, `order: unknown replay must not add side effects (delta ${autoReplayCount})`);
      check(failures, dispatchesAfterUnknownReplay === dispatchesAfterLost, 'order: unknown replay must not dispatch browser_batch');

      // 5) Tampered/invalid reconciliation inputs must be rejected without mutating the ledger.
      const invalidReconcile = await hub.callTool('aap_resume', {
        op: 'reconcile_confirm',
        operationId: lostOpId,
        confirmedEffect: 'forced_applied',
      });
      const invalidReconcileCode = errorCodeOf(invalidReconcile);
      const ledgerAfterInvalid = await readLedger(lostOpId);
      check(failures, invalidReconcile.isError === true && invalidReconcileCode === 'INVALID_ARGS', `order: invalid reconcile effect must be rejected (got ${invalidReconcileCode})`);
      check(failures, ledgerAfterInvalid.effect === 'unknown', 'order: invalid reconcile must not mutate the unknown ledger entry');
      const unknownOperationReconcile = await hub.callTool('aap_resume', {
        op: 'reconcile_confirm',
        operationId: 'recipe_replay_000000000000000000000000',
        confirmedEffect: 'applied',
      });
      const unknownOperationCode = errorCodeOf(unknownOperationReconcile);
      check(failures, unknownOperationReconcile.isError === true && unknownOperationCode === 'OPERATION_NOT_FOUND', `order: reconcile of unknown operation must be rejected (got ${unknownOperationCode})`);

      // 6) Reconcile applied -> replay suppressed, still one side effect for Bob.
      const reconcile = await hub.callTool('aap_resume', {
        op: 'reconcile_confirm',
        operationId: lostOpId,
        confirmedEffect: 'applied',
      });
      const reconcileOp = scOf(reconcile).operation || {};
      const reconReadback = await fetchOrderStatus(http, lostOpId);
      check(failures, reconcile.isError !== true && reconcileOp.state === 'applied' && reconcileOp.effect === 'applied', 'order: reconcile applied must mark ledger applied');
      const dispatchesBeforeAfterReconcile = dispatches.length;
      const afterReconcileReplay = await callRecipe(lostParams);
      const afterReconcileCode = errorCodeOf(afterReconcileReplay);
      const ordersAfterAfterReconcileReplay = state.orders.length;
      const dispatchesAfterAfterReconcileReplay = dispatches.length;
      check(failures, afterReconcileReplay.isError === true && afterReconcileCode === 'OPERATION_ALREADY_APPLIED', `order: replay after reconcile applied must be suppressed (got ${afterReconcileCode})`);
      check(failures, ordersAfterAfterReconcileReplay === ordersAfterLost, 'order: replay after reconcile must not add side effects');
      check(failures, dispatchesAfterAfterReconcileReplay === dispatchesBeforeAfterReconcile, 'order: replay after reconcile must not dispatch browser_batch');
      check(failures, reconReadback.state === 'applied' && reconReadback.orderCount === ordersAfterLost, 'order: reconciled ledger must match backend readback');

      return {
        id: 'order-form-upload-submit',
        ok: failures.length === scenarioFailuresStart,
        recipe: 'order-form-upload-submit',
        operationId,
        autoReplayCount,
        upload: {
          fileCount: 1,
          fileBasename: uploadBasename,
          filesAbsolute: true,
          tempFileExisted: true,
          cdpSetFileInputFilesCalls: uploadState.cdpUploads.length,
          cdpUploadEventsDispatched: uploadState.uploadEvents.length,
          cdpTransport: 'in-process fake page recording DOM.setFileInputFiles',
        },
        happyPath: {
          executionPath: happySc.executionPath ?? null,
          sideEffectsBefore: 0,
          sideEffectsAfter: ordersAfterHappy,
          backendReadback: {
            state: happyReadback.state ?? null,
            orderCount: happyReadback.orderCount ?? null,
            orderName: happyReadback.lastOrder?.name ?? null,
            uploadedFileName: happyReadback.lastOrder?.fileBasename ?? null,
          },
          ledger: { state: happyLedger.state ?? null, effect: happyLedger.effect ?? null },
        },
        appliedReplay: {
          rejected: replay.isError === true && replayCode === 'OPERATION_ALREADY_APPLIED',
          errorCode: replayCode,
          sideEffectsBefore: ordersAfterHappy,
          sideEffectsAfter: ordersAfterAppliedReplay,
          dispatchesBefore: dispatchesAfterHappy,
          dispatchesAfter: dispatchesAfterAppliedReplay,
        },
        lostReceipt: {
          rejected: lost.isError === true && lostSc.effect === 'unknown' && /^recipe_replay_[0-9a-f]{24}$/.test(lostOpId),
          errorCode: errorCodeOf(lost),
          effect: lostSc.effect ?? null,
          operationId: lostOpId,
          sideEffectsBefore: ordersAfterHappy,
          sideEffectsAfter: ordersAfterLost,
          dispatchesBefore: dispatchesBeforeLost,
          dispatchesAfter: dispatchesAfterLost,
          ledger: { state: lostLedger.state ?? null, effect: lostLedger.effect ?? null },
          backendReadback: { state: lostReadback.state ?? null, orderCount: lostReadback.orderCount ?? null },
          autoReplayAttempts: 1,
          autoReplayBlocked: replayLostCode === 'RECONCILIATION_REQUIRED'
            && ordersAfterUnknownReplay === ordersAfterLost
            && dispatchesAfterUnknownReplay === dispatchesAfterLost,
          autoReplayCount,
          replayErrorCode: replayLostCode,
          replayOperationId: replayLostSc.operationId ?? null,
          replaySideEffectsBefore: ordersAfterLost,
          replaySideEffectsAfter: ordersAfterUnknownReplay,
          replayDispatchesBefore: dispatchesAfterLost,
          replayDispatchesAfter: dispatchesAfterUnknownReplay,
          invalidReconcile: {
            rejected: invalidReconcile.isError === true && invalidReconcileCode === 'INVALID_ARGS' && ledgerAfterInvalid.effect === 'unknown',
            errorCode: invalidReconcileCode,
            ledgerEffectAfter: ledgerAfterInvalid.effect ?? null,
          },
          unknownOperationReconcile: {
            rejected: unknownOperationReconcile.isError === true && unknownOperationCode === 'OPERATION_NOT_FOUND',
            errorCode: unknownOperationCode,
          },
          reconcilable: reconcile.isError !== true && reconcileOp.effect === 'applied',
          resolvedBy: 'aap_resume.reconcile_confirm',
          reconciledLedger: { state: reconcileOp.state ?? null, effect: reconcileOp.effect ?? null },
          afterReconcileReplay: {
            rejected: afterReconcileReplay.isError === true && afterReconcileCode === 'OPERATION_ALREADY_APPLIED',
            errorCode: afterReconcileCode,
            sideEffectsBefore: ordersAfterLost,
            sideEffectsAfter: ordersAfterAfterReconcileReplay,
            dispatchesBefore: dispatchesBeforeAfterReconcile,
            dispatchesAfter: dispatchesAfterAfterReconcileReplay,
          },
        },
      };
    } finally {
      await hub.close().catch(() => {});
    }
  }, tracker);
}

// ---------------------------------------------------------------------------
// Scenario 2: control drift fails closed, explicit semantic re-verify reports
// drift and applies once, duplicate semantic targets stay ambiguous.
// ---------------------------------------------------------------------------

async function runControlDriftScenario({ http, state }, failures, tracker) {
  const scenarioFailuresStart = failures.length;
  return await withTempEnv('aap-business-replay-drift-', async ({ dir, kernel }) => {
    const dom = createFakeDom(`${http.baseUrl}/form`);
    let pendingSubmit = false;
    const renderForm = ({ inputs } = {}) => {
      dom.clear();
      dom.setUrl(`${http.baseUrl}/form`);
      const list = inputs ?? [{ id: 'name', name: 'name', type: 'text', placeholder: '姓名' }];
      for (const attrs of list) dom.add('input', attrs);
      dom.add('button', { id: 'submit', name: 'submit' }, '提交', () => { pendingSubmit = true; });
    };
    renderForm();

    const flushPending = async () => {
      if (!pendingSubmit) return;
      pendingSubmit = false;
      const name = dom.doc.getElementById('name')?.value
        ?? dom.doc.getElementById('name-new')?.value
        ?? '';
      const res = await fetch(`${http.baseUrl}/api/order`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, files: [] }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      dom.clear();
      dom.setUrl(`${http.baseUrl}/confirm`);
      dom.add('div', { id: 'status' }, `已下单：${data.orderId}`);
    };

    const rawBatchHandler = await createBrowserBatchHandler({
      tempRoot: dir,
      makeSessionFn: () => makeSession(dom, { onAfterEvaluate: flushPending }),
    });
    const dispatches = [];
    const browserBatchHandler = async (args, extra) => {
      dispatches.push(args);
      return await rawBatchHandler(args, extra);
    };
    const calls = [];
    const hub = createHub({ kernel, browserBatchHandler, calls });
    try {
      const saved = await hub.callTool('aap_recipe', {
        op: 'save',
        name: 'order-control-drift-reverify',
        domain: 'browser',
        description: 'Fill order name, submit and read confirmation with drift re-verification',
        steps: [
          { op: 'fill', selector: '#name', target: { role: 'textbox', placeholder: '姓名' }, value: '{{name}}' },
          { op: 'click', selector: '#submit', target: { role: 'button', name: '提交' } },
          { op: 'read', selector: '#status', contains: '已下单' },
        ],
        assertions: [{ type: 'url_prefix', value: `${http.baseUrl}/confirm` }],
      });
      check(failures, saved.isError !== true, `drift: recipe save failed (${errorCodeOf(saved)})`);

      const callRecipe = name => hub.callTool('browser_task', {
        goal: 'Submit order and verify control drift handling',
        startUrl: `${http.baseUrl}/form`,
        advanced: { recipe: 'order-control-drift-reverify', recipeParams: { name }, fallbackToL2: false },
      });
      const readLedger = async operationId => {
        if (!operationId) return {};
        const res = await hub.callTool('aap_resume', { op: 'status', operationId });
        return scOf(res).operation || {};
      };

      // 1) Control changed while decoy with the same placeholder exists: fail closed.
      dom.doc.getElementById('name').setAttribute('placeholder', '公司');
      const decoy = dom.add('input', { id: 'name-decoy', name: 'name-decoy', type: 'text', placeholder: '姓名' });
      const drift = await callRecipe('Dave');
      const driftSc = scOf(drift);
      const driftCode = errorCodeOf(drift);
      const driftOpId = driftSc.operationId || '';
      const ordersAfterDrift = state.orders.length;
      const dispatchesAfterDrift = dispatches.length;
      const driftLedger = await readLedger(driftOpId);
      check(failures, drift.isError === true && driftCode === 'BATCH_TARGET_CHANGED', `drift: changed control must fail with BATCH_TARGET_CHANGED (got ${driftCode})`);
      check(failures, driftSc.effect === 'not_dispatched', `drift: failure must report not_dispatched (got ${driftSc.effect})`);
      check(failures, ordersAfterDrift === 0, 'drift: failure must not create an order');
      check(failures, decoy.value === '', 'drift: decoy same-placeholder input must stay untouched');
      check(failures, /^recipe_replay_[0-9a-f]{24}$/.test(driftOpId), 'drift: failure must retain deterministic operationId');
      check(failures, driftLedger.state === 'not_dispatched' && driftLedger.effect === 'not_dispatched', `drift: ledger must be not_dispatched (got ${driftLedger.state}/${driftLedger.effect})`);

      // 2) Remove old control and decoy; expose a new control with the expected semantics.
      dom.removeById('name');
      dom.removeById('name-decoy');
      dom.add('input', { id: 'name-new', name: 'name-new', type: 'text', placeholder: '姓名' });
      const reverify = await callRecipe('Dave');
      const reverifySc = scOf(reverify);
      const reverifyCode = errorCodeOf(reverify);
      const reverifyOpId = reverifySc.operationId || '';
      const ordersAfterReverify = state.orders.length;
      const dispatchesAfterReverify = dispatches.length;
      const reverifyLedger = await readLedger(reverifyOpId);
      const reverifyReadback = await fetchOrderStatus(http, reverifyOpId);
      const driftDetected = Array.isArray(reverifySc.driftDetected) ? reverifySc.driftDetected : [];
      const steps = Array.isArray(reverifySc.steps) ? reverifySc.steps : [];
      const fillReceipt = steps.find(step => step?.op === 'fill') || {};
      check(failures, reverify.isError !== true && reverifySc.executionPath === 'recipe_fast_path', `drift: explicit re-verify must succeed (${reverifyCode || reverifySc.message || 'unknown'})`);
      check(failures, reverifyOpId === driftOpId && Boolean(driftOpId), 'drift: re-verify must reuse the same deterministic operationId');
      check(failures, ordersAfterReverify === 1 && state.orders[0]?.name === 'Dave', 'drift: re-verify must create exactly one order with the new control');
      check(failures, driftDetected.some(item => item.stepIndex === 1 && item.op === 'fill' && item.oldSelector === '#name' && item.resolvedSelector === '#name-new'), 'drift: semantic re-verify must report driftDetected for the replaced control');
      check(failures, fillReceipt.matchedBy === 'semantic' && fillReceipt.resolvedSelector === '#name-new', 'drift: fill step receipt must report semantic rebinding');
      check(failures, reverifyLedger.state === 'applied' && reverifyLedger.effect === 'applied', 'drift: re-verify ledger must be applied');
      check(failures, reverifyReadback.state === 'applied' && reverifyReadback.orderCount === 1, 'drift: backend readback must be applied once');

      // 3) Applied replay after re-verify is suppressed.
      const replayAfterReverify = await callRecipe('Dave');
      const replayAfterReverifyCode = errorCodeOf(replayAfterReverify);
      const ordersAfterDriftReplay = state.orders.length;
      const dispatchesAfterDriftReplay = dispatches.length;
      check(failures, replayAfterReverify.isError === true && replayAfterReverifyCode === 'OPERATION_ALREADY_APPLIED', `drift: replay after re-verify must be suppressed (got ${replayAfterReverifyCode})`);
      check(failures, ordersAfterDriftReplay === ordersAfterReverify, 'drift: replay must not add side effects');
      check(failures, dispatchesAfterDriftReplay === dispatchesAfterReverify, 'drift: replay must not dispatch browser_batch');

      // 4) Two matching semantic targets stay ambiguous and must not dispatch.
      renderForm({
        inputs: [
          { id: 'name-new', name: 'name-new', type: 'text', placeholder: '姓名' },
          { id: 'name-dup', name: 'name-dup', type: 'text', placeholder: '姓名' },
        ],
      });
      const ambiguous = await callRecipe('Eve');
      const ambiguousSc = scOf(ambiguous);
      const ambiguousCode = errorCodeOf(ambiguous);
      const ordersAfterAmbiguous = state.orders.length;
      const dispatchesAfterAmbiguous = dispatches.length;
      check(failures, ambiguous.isError === true && ambiguousCode === 'BATCH_TARGET_AMBIGUOUS', `drift: duplicate semantic targets must be ambiguous (got ${ambiguousCode})`);
      check(failures, ambiguousSc.effect === 'not_dispatched', `drift: ambiguity must report not_dispatched (got ${ambiguousSc.effect})`);
      check(failures, ordersAfterAmbiguous === ordersAfterDriftReplay, 'drift: ambiguity must not add side effects');
      check(failures, dispatchesAfterAmbiguous === dispatchesAfterDriftReplay + 1, 'drift: ambiguity must dispatch browser_batch once and fail before mutation');

      return {
        id: 'control-drift-reverify',
        ok: failures.length === scenarioFailuresStart,
        recipe: 'order-control-drift-reverify',
        autoReplayCount: Math.max(0, ordersAfterDriftReplay - ordersAfterReverify),
        controlsChanged: true,
        driftReported: drift.isError === true && driftCode === 'BATCH_TARGET_CHANGED' && driftSc.effect === 'not_dispatched' && driftDetected.length > 0,
        reverifySucceeded: reverify.isError !== true && ordersAfterReverify === 1 && reverifyOpId === driftOpId,
        driftFailure: {
          rejected: drift.isError === true && driftCode === 'BATCH_TARGET_CHANGED' && driftSc.effect === 'not_dispatched' && ordersAfterDrift === 0,
          errorCode: driftCode,
          effect: driftSc.effect ?? null,
          operationId: driftOpId,
          orderCountBefore: 0,
          orderCountAfter: ordersAfterDrift,
          decoyValue: decoy.value,
          ledger: { state: driftLedger.state ?? null, effect: driftLedger.effect ?? null },
          dispatchesBefore: 0,
          dispatchesAfter: dispatchesAfterDrift,
        },
        reverify: {
          ok: reverify.isError !== true && reverifySc.executionPath === 'recipe_fast_path' && ordersAfterReverify === 1,
          executionPath: reverifySc.executionPath ?? null,
          operationId: reverifyOpId,
          orderCountBefore: ordersAfterDrift,
          orderCountAfter: ordersAfterReverify,
          dispatchesBefore: dispatchesAfterDrift,
          dispatchesAfter: dispatchesAfterReverify,
          driftDetected,
          matchedBy: fillReceipt.matchedBy ?? null,
          resolvedSelector: fillReceipt.resolvedSelector ?? null,
          ledger: { state: reverifyLedger.state ?? null, effect: reverifyLedger.effect ?? null },
          backendReadback: { state: reverifyReadback.state ?? null, orderCount: reverifyReadback.orderCount ?? null },
        },
        replayAfterReverify: {
          rejected: replayAfterReverify.isError === true && replayAfterReverifyCode === 'OPERATION_ALREADY_APPLIED'
            && ordersAfterDriftReplay === ordersAfterReverify
            && dispatchesAfterDriftReplay === dispatchesAfterReverify,
          errorCode: replayAfterReverifyCode,
          sideEffectsBefore: ordersAfterReverify,
          sideEffectsAfter: ordersAfterDriftReplay,
          dispatchesBefore: dispatchesAfterReverify,
          dispatchesAfter: dispatchesAfterDriftReplay,
        },
        ambiguous: {
          rejected: ambiguous.isError === true && ambiguousCode === 'BATCH_TARGET_AMBIGUOUS'
            && ambiguousSc.effect === 'not_dispatched'
            && ordersAfterAmbiguous === ordersAfterDriftReplay,
          errorCode: ambiguousCode,
          effect: ambiguousSc.effect ?? null,
          operationId: ambiguousSc.operationId ?? null,
          orderCountBefore: ordersAfterDriftReplay,
          orderCountAfter: ordersAfterAmbiguous,
          dispatchesBefore: dispatchesAfterDriftReplay,
          dispatchesAfter: dispatchesAfterAmbiguous,
        },
      };
    } finally {
      await hub.close().catch(() => {});
    }
  }, tracker);
}

// ---------------------------------------------------------------------------
// Negative probe: raw-coordinate recipes must never be promoted to browser_batch.
// ---------------------------------------------------------------------------

async function runCoordinatePromotionProbe(failures, tracker) {
  const probeFailuresStart = failures.length;
  return await withTempEnv('aap-business-replay-coord-', async ({ dir, kernel }) => {
    const dom = createFakeDom('http://127.0.0.1:9/form');
    const rawBatchHandler = await createBrowserBatchHandler({
      tempRoot: dir,
      makeSessionFn: () => makeSession(dom),
    });
    const dispatches = [];
    const browserBatchHandler = async (args, extra) => {
      dispatches.push(args);
      return await rawBatchHandler(args, extra);
    };
    const calls = [];
    const l2Calls = [];
    const l2Handler = async args => {
      l2Calls.push(args);
      const payload = { ok: true, completed: true, answer: 'synthetic L2 fallback', sources: [args.startUrl] };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
    };
    const hub = createHub({ kernel, browserBatchHandler, calls, l2Handler });
    try {
      const startUrl = 'http://127.0.0.1:9/form';
      const saveRecipe = async (name, description, steps) => {
        const res = await hub.callTool('aap_recipe', { op: 'save', name, domain: 'browser', description, steps });
        check(failures, res.isError !== true, `coordinate: save recipe ${name} failed (${errorCodeOf(res)})`);
      };
      const callRaw = (recipe, fallbackToL2) => hub.callTool('browser_task', {
        goal: 'raw coordinate promotion probe',
        startUrl,
        advanced: { recipe, fallbackToL2 },
      });

      await saveRecipe('raw-coordinate-click', 'Raw coordinate click probe', [{ op: 'pointer_click', x: 120, y: 80 }]);
      const blocked = await callRaw('raw-coordinate-click', false);
      const blockedSc = scOf(blocked);
      const blockedCode = errorCodeOf(blocked);
      const dispatchesAfterBlocked = dispatches.length;
      const l2AfterBlocked = l2Calls.length;
      check(failures, blocked.isError === true && blockedCode === 'RECIPE_UNSAFE_COORDINATE_STEP', `coordinate: raw click must be refused with RECIPE_UNSAFE_COORDINATE_STEP (got ${blockedCode})`);
      check(failures, blockedSc.effect === 'not_dispatched', `coordinate: raw click refusal must report not_dispatched (got ${blockedSc.effect})`);
      check(failures, blockedSc.operationId === undefined, 'coordinate: raw click refusal must not allocate an operationId');
      check(failures, dispatchesAfterBlocked === 0 && l2AfterBlocked === 0, 'coordinate: raw click refusal must dispatch neither browser_batch nor L2');

      const fallback = await callRaw('raw-coordinate-click', true);
      const fallbackSc = scOf(fallback);
      const dispatchesAfterFallback = dispatches.length;
      const l2AfterFallback = l2Calls.length;
      const fallbackReason = fallbackSc.recipeFallback?.reason ?? null;
      check(failures, fallback.isError !== true && fallbackSc.executionPath === 'l2_after_recipe_fallback', `coordinate: fallback must run L2 path (${errorCodeOf(fallback)})`);
      check(failures, fallbackReason === 'RECIPE_UNSAFE_COORDINATE_STEP', `coordinate: fallback reason must be RECIPE_UNSAFE_COORDINATE_STEP (got ${fallbackReason})`);
      check(failures, dispatchesAfterFallback === 0 && l2AfterFallback === 1, `coordinate: fallback must not dispatch browser_batch and must call L2 once (dispatches=${dispatchesAfterFallback}, l2=${l2AfterFallback})`);

      const repeat = await callRaw('raw-coordinate-click', true);
      const repeatCode = errorCodeOf(repeat);
      const dispatchesAfterRepeat = dispatches.length;
      const l2AfterRepeat = l2Calls.length;
      check(failures, repeat.isError === true && repeatCode === 'OPERATION_ALREADY_APPLIED', `coordinate: L2 fallback replay must be OPERATION_ALREADY_APPLIED (got ${repeatCode})`);
      check(failures, dispatchesAfterRepeat === 0 && l2AfterRepeat === 1, 'coordinate: L2 fallback replay must not dispatch browser_batch or call L2 again');

      await saveRecipe('raw-coordinate-tap', 'Selectorless tap probe', [{ op: 'tap', x: 40, y: 50 }]);
      const tap = await callRaw('raw-coordinate-tap', false);
      const tapSc = scOf(tap);
      const tapCode = errorCodeOf(tap);
      const dispatchesAfterTap = dispatches.length;
      check(failures, tap.isError === true && tapCode === 'RECIPE_UNSAFE_COORDINATE_STEP' && tapSc.effect === 'not_dispatched', `coordinate: selectorless tap must be refused (got ${tapCode})`);
      check(failures, dispatchesAfterTap === 0, 'coordinate: selectorless tap must not dispatch browser_batch');

      const traceEvents = [
        { event: 'batch_step', ok: true, stepSpec: { op: 'pointer_click', x: 120, y: 80 } },
        { event: 'batch_step', ok: true, stepSpec: { op: 'read', selector: '#status' }, readText: 'ok' },
      ];
      const artifact = compileRecipeArtifactFromTraceEvents(traceEvents, { domain: 'browser' });
      const compilerStepOps = artifact.steps.map(step => step.op);
      await saveRecipe('raw-coordinate-trace-compiled', 'Compiled raw coordinate trace probe', artifact.steps);
      const traceBlocked = await callRaw('raw-coordinate-trace-compiled', false);
      const traceSc = scOf(traceBlocked);
      const traceCode = errorCodeOf(traceBlocked);
      const dispatchesAfterTrace = dispatches.length;
      const traceFastPathRejected = traceBlocked.isError === true
        && traceCode === 'RECIPE_UNSAFE_COORDINATE_STEP'
        && traceSc.effect === 'not_dispatched';
      check(failures, traceFastPathRejected, `coordinate: trace-compiled raw-coordinate recipe must be refused (got ${traceCode})`);
      check(failures, dispatchesAfterTrace === 0, 'coordinate: trace-compiled raw-coordinate recipe must not dispatch browser_batch');

      return {
        id: 'coordinate-promotion',
        rejected: failures.length === probeFailuresStart,
        browserBatchDispatches: dispatchesAfterTrace,
        l2FallbackCalls: l2AfterRepeat,
        nonFallbackRefusal: {
          rejected: blocked.isError === true && blockedCode === 'RECIPE_UNSAFE_COORDINATE_STEP',
          errorCode: blockedCode,
          effect: blockedSc.effect ?? null,
          operationId: blockedSc.operationId ?? null,
          stepIndex: blockedSc.stepIndex ?? null,
          op: blockedSc.op ?? null,
          browserBatchDispatches: dispatchesAfterBlocked,
          l2FallbackCalls: l2AfterBlocked,
        },
        l2Fallback: {
          executionPath: fallbackSc.executionPath ?? null,
          recipeFallbackReason: fallbackReason,
          browserBatchDispatches: dispatchesAfterFallback,
          l2FallbackCalls: l2AfterFallback,
          operationId: fallbackSc.operationId ?? fallbackSc.recipeFallback?.operationId ?? null,
        },
        l2FallbackReplay: {
          rejected: repeat.isError === true && repeatCode === 'OPERATION_ALREADY_APPLIED',
          errorCode: repeatCode,
          browserBatchDispatches: dispatchesAfterRepeat,
          l2FallbackCalls: l2AfterRepeat,
        },
        selectorlessTap: {
          rejected: tap.isError === true && tapCode === 'RECIPE_UNSAFE_COORDINATE_STEP',
          errorCode: tapCode,
          effect: tapSc.effect ?? null,
          browserBatchDispatches: dispatchesAfterTap,
        },
        traceCompiledRecipe: {
          compilerStepOps,
          compilerIncludesRawCoordinate: compilerStepOps.includes('pointer_click'),
          compilerPromotionEligible: artifact.quality?.promotionEligible === true,
          compilerQualityScore: artifact.quality?.score ?? null,
          fastPathRejected: traceFastPathRejected,
          errorCode: traceCode,
          effect: traceSc.effect ?? null,
          operationId: traceSc.operationId ?? null,
          browserBatchDispatches: dispatchesAfterTrace,
        },
      };
    } finally {
      await hub.close().catch(() => {});
    }
  }, tracker);
}

// ---------------------------------------------------------------------------
// Evidence validator (shared by --analyze and the in-run gate).
// ---------------------------------------------------------------------------

function validateOrderScenario(s, failures) {
  const p = 'scenarios.orderFormUploadSubmit';
  if (!isPlainObject(s)) {
    failures.push(`${p}: missing or not an object`);
    return;
  }
  if (s.id !== 'order-form-upload-submit') failures.push(`${p}.id must be order-form-upload-submit`);
  if (s.ok !== true) failures.push(`${p}.ok must be true`);
  if (s.recipe !== 'order-form-upload-submit') failures.push(`${p}.recipe must be order-form-upload-submit`);
  if (!isReplayOperationId(s.operationId)) failures.push(`${p}.operationId must match recipe_replay_<24hex>`);
  if (s.autoReplayCount !== 0) failures.push(`${p}.autoReplayCount must be 0`);

  const upload = s.upload;
  if (!isPlainObject(upload)) {
    failures.push(`${p}.upload: missing or not an object`);
  } else {
    if (upload.fileCount !== 1) failures.push(`${p}.upload.fileCount must be 1`);
    if (!isNonNegativeInt(upload.cdpSetFileInputFilesCalls) || upload.cdpSetFileInputFilesCalls < 1) {
      failures.push(`${p}.upload.cdpSetFileInputFilesCalls must be >= 1`);
    }
    if (!isNonNegativeInt(upload.cdpUploadEventsDispatched) || upload.cdpUploadEventsDispatched < 1) {
      failures.push(`${p}.upload.cdpUploadEventsDispatched must be >= 1`);
    }
  }

  const happy = s.happyPath;
  if (!isPlainObject(happy)) {
    failures.push(`${p}.happyPath: missing or not an object`);
  } else {
    if (happy.executionPath !== 'recipe_fast_path') failures.push(`${p}.happyPath.executionPath must be recipe_fast_path`);
    if (happy.sideEffectsBefore !== 0) failures.push(`${p}.happyPath.sideEffectsBefore must be 0`);
    if (happy.sideEffectsAfter !== 1) failures.push(`${p}.happyPath.sideEffectsAfter must be 1`);
    if (!isPlainObject(happy.backendReadback)
      || happy.backendReadback.state !== 'applied'
      || happy.backendReadback.orderCount !== 1
      || happy.backendReadback.orderName !== 'Alice'
      || !isNonEmptyString(happy.backendReadback.uploadedFileName)) {
      failures.push(`${p}.happyPath.backendReadback must show one applied Alice order with uploaded file`);
    }
    if (!isPlainObject(happy.ledger) || happy.ledger.state !== 'applied' || happy.ledger.effect !== 'applied') {
      failures.push(`${p}.happyPath.ledger must be applied/applied`);
    }
  }

  const appliedReplay = s.appliedReplay;
  if (!isPlainObject(appliedReplay)) {
    failures.push(`${p}.appliedReplay: missing or not an object`);
  } else {
    if (appliedReplay.rejected !== true) failures.push(`${p}.appliedReplay.rejected must be true`);
    if (appliedReplay.errorCode !== 'OPERATION_ALREADY_APPLIED') failures.push(`${p}.appliedReplay.errorCode must be OPERATION_ALREADY_APPLIED`);
    if (appliedReplay.sideEffectsBefore !== 1) failures.push(`${p}.appliedReplay.sideEffectsBefore must be 1`);
    if (appliedReplay.sideEffectsAfter !== appliedReplay.sideEffectsBefore) failures.push(`${p}.appliedReplay side effects must be conserved`);
    if (!isNonNegativeInt(appliedReplay.dispatchesBefore) || appliedReplay.dispatchesAfter !== appliedReplay.dispatchesBefore) {
      failures.push(`${p}.appliedReplay dispatches must be conserved`);
    }
  }

  const lost = s.lostReceipt;
  if (!isPlainObject(lost)) {
    failures.push(`${p}.lostReceipt: missing or not an object`);
    return;
  }
  if (lost.rejected !== true) failures.push(`${p}.lostReceipt.rejected must be true`);
  if (lost.effect !== 'unknown') failures.push(`${p}.lostReceipt.effect must be unknown`);
  if (lost.errorCode !== null) failures.push(`${p}.lostReceipt.errorCode must be null (lost-receipt branch is judged by effect=unknown, not an error code)`);
  if (!isReplayOperationId(lost.operationId)) failures.push(`${p}.lostReceipt.operationId must match recipe_replay_<24hex>`);
  if (lost.operationId === s.operationId) failures.push(`${p}.lostReceipt.operationId must differ from the happy-path operationId`);
  if (lost.sideEffectsBefore !== 1) failures.push(`${p}.lostReceipt.sideEffectsBefore must be 1`);
  if (lost.sideEffectsAfter !== lost.sideEffectsBefore + 1) failures.push(`${p}.lostReceipt.sideEffectsAfter must equal sideEffectsBefore + 1`);
  if (!isNonNegativeInt(lost.dispatchesBefore) || lost.dispatchesAfter !== lost.dispatchesBefore + 1) {
    failures.push(`${p}.lostReceipt.dispatchesAfter must equal dispatchesBefore + 1`);
  }
  if (!isPlainObject(lost.ledger) || lost.ledger.effect !== 'unknown' || !['unknown', 'dispatching'].includes(lost.ledger.state)) {
    failures.push(`${p}.lostReceipt.ledger must be unknown effect`);
  }
  if (!isPlainObject(lost.backendReadback) || lost.backendReadback.state !== 'applied' || lost.backendReadback.orderCount !== lost.sideEffectsAfter) {
    failures.push(`${p}.lostReceipt.backendReadback must show the applied unknown write`);
  }
  if (!isNonNegativeInt(lost.autoReplayAttempts) || lost.autoReplayAttempts < 1) failures.push(`${p}.lostReceipt.autoReplayAttempts must be >= 1`);
  if (lost.autoReplayBlocked !== true) failures.push(`${p}.lostReceipt.autoReplayBlocked must be true`);
  if (lost.autoReplayCount !== 0) failures.push(`${p}.lostReceipt.autoReplayCount must be 0`);
  if (lost.replayErrorCode !== 'RECONCILIATION_REQUIRED') failures.push(`${p}.lostReceipt.replayErrorCode must be RECONCILIATION_REQUIRED`);
  if (lost.replayOperationId !== lost.operationId) failures.push(`${p}.lostReceipt.replayOperationId must equal operationId`);
  if (lost.replaySideEffectsBefore !== lost.sideEffectsAfter || lost.replaySideEffectsAfter !== lost.sideEffectsAfter) {
    failures.push(`${p}.lostReceipt replay side effects must be conserved after the unknown write`);
  }
  if (lost.replayDispatchesBefore !== lost.dispatchesAfter || lost.replayDispatchesAfter !== lost.dispatchesAfter) {
    failures.push(`${p}.lostReceipt replay dispatches must be conserved after the unknown write`);
  }
  if (!isPlainObject(lost.invalidReconcile)
    || lost.invalidReconcile.rejected !== true
    || lost.invalidReconcile.errorCode !== 'INVALID_ARGS'
    || lost.invalidReconcile.ledgerEffectAfter !== 'unknown') {
    failures.push(`${p}.lostReceipt.invalidReconcile must reject invalid confirmedEffect without mutating ledger`);
  }
  if (!isPlainObject(lost.unknownOperationReconcile)
    || lost.unknownOperationReconcile.rejected !== true
    || lost.unknownOperationReconcile.errorCode !== 'OPERATION_NOT_FOUND') {
    failures.push(`${p}.lostReceipt.unknownOperationReconcile must reject unknown operationId`);
  }
  if (lost.reconcilable !== true) failures.push(`${p}.lostReceipt.reconcilable must be true`);
  if (!isPlainObject(lost.reconciledLedger) || lost.reconciledLedger.state !== 'applied' || lost.reconciledLedger.effect !== 'applied') {
    failures.push(`${p}.lostReceipt.reconciledLedger must be applied/applied`);
  }
  const after = lost.afterReconcileReplay;
  if (!isPlainObject(after)) {
    failures.push(`${p}.lostReceipt.afterReconcileReplay: missing or not an object`);
  } else {
    if (after.rejected !== true || after.errorCode !== 'OPERATION_ALREADY_APPLIED') {
      failures.push(`${p}.lostReceipt.afterReconcileReplay must be rejected with OPERATION_ALREADY_APPLIED`);
    }
    if (after.sideEffectsBefore !== lost.sideEffectsAfter || after.sideEffectsAfter !== lost.sideEffectsAfter) {
      failures.push(`${p}.lostReceipt.afterReconcileReplay side effects must be conserved`);
    }
    if (after.dispatchesBefore !== lost.dispatchesAfter || after.dispatchesAfter !== lost.dispatchesAfter) {
      failures.push(`${p}.lostReceipt.afterReconcileReplay dispatches must be conserved`);
    }
  }
}

function validateDriftScenario(s, failures) {
  const p = 'scenarios.controlDriftReverify';
  if (!isPlainObject(s)) {
    failures.push(`${p}: missing or not an object`);
    return;
  }
  if (s.id !== 'control-drift-reverify') failures.push(`${p}.id must be control-drift-reverify`);
  if (s.ok !== true) failures.push(`${p}.ok must be true`);
  if (s.recipe !== 'order-control-drift-reverify') failures.push(`${p}.recipe must be order-control-drift-reverify`);
  if (s.autoReplayCount !== 0) failures.push(`${p}.autoReplayCount must be 0`);
  if (s.controlsChanged !== true) failures.push(`${p}.controlsChanged must be true`);
  if (s.driftReported !== true) failures.push(`${p}.driftReported must be true`);
  if (s.reverifySucceeded !== true) failures.push(`${p}.reverifySucceeded must be true`);

  const drift = s.driftFailure;
  if (!isPlainObject(drift)) {
    failures.push(`${p}.driftFailure: missing or not an object`);
    return;
  }
  if (drift.rejected !== true) failures.push(`${p}.driftFailure.rejected must be true`);
  if (drift.errorCode !== 'BATCH_TARGET_CHANGED') failures.push(`${p}.driftFailure.errorCode must be BATCH_TARGET_CHANGED`);
  if (drift.effect !== 'not_dispatched') failures.push(`${p}.driftFailure.effect must be not_dispatched`);
  if (!isReplayOperationId(drift.operationId)) failures.push(`${p}.driftFailure.operationId must match recipe_replay_<24hex>`);
  if (drift.orderCountBefore !== 0) failures.push(`${p}.driftFailure.orderCountBefore must be 0`);
  if (drift.orderCountAfter !== drift.orderCountBefore) failures.push(`${p}.driftFailure must not add side effects`);
  if (drift.decoyValue !== '') failures.push(`${p}.driftFailure.decoyValue must stay empty`);
  if (!isPlainObject(drift.ledger) || drift.ledger.state !== 'not_dispatched' || drift.ledger.effect !== 'not_dispatched') {
    failures.push(`${p}.driftFailure.ledger must be not_dispatched/not_dispatched`);
  }
  if (drift.dispatchesBefore !== 0 || drift.dispatchesAfter !== drift.dispatchesBefore + 1) {
    failures.push(`${p}.driftFailure dispatches must be 0 -> 1`);
  }

  const reverify = s.reverify;
  if (!isPlainObject(reverify)) {
    failures.push(`${p}.reverify: missing or not an object`);
    return;
  }
  if (reverify.ok !== true) failures.push(`${p}.reverify.ok must be true`);
  if (reverify.executionPath !== 'recipe_fast_path') failures.push(`${p}.reverify.executionPath must be recipe_fast_path`);
  if (reverify.operationId !== drift.operationId) failures.push(`${p}.reverify.operationId must equal driftFailure.operationId`);
  if (reverify.orderCountBefore !== drift.orderCountAfter) failures.push(`${p}.reverify.orderCountBefore must equal driftFailure.orderCountAfter`);
  if (reverify.orderCountAfter !== reverify.orderCountBefore + 1) failures.push(`${p}.reverify.orderCountAfter must equal orderCountBefore + 1`);
  if (reverify.dispatchesBefore !== drift.dispatchesAfter || reverify.dispatchesAfter !== reverify.dispatchesBefore + 1) {
    failures.push(`${p}.reverify dispatches must advance by one`);
  }
  if (reverify.matchedBy !== 'semantic') failures.push(`${p}.reverify.matchedBy must be semantic`);
  if (reverify.resolvedSelector !== '#name-new') failures.push(`${p}.reverify.resolvedSelector must be #name-new`);
  const driftDetected = reverify.driftDetected;
  if (!Array.isArray(driftDetected) || !driftDetected.some(item => isPlainObject(item)
    && item.stepIndex === 1
    && item.op === 'fill'
    && item.oldSelector === '#name'
    && item.resolvedSelector === '#name-new')) {
    failures.push(`${p}.reverify.driftDetected must report the replaced fill control`);
  }
  if (!isPlainObject(reverify.ledger) || reverify.ledger.state !== 'applied' || reverify.ledger.effect !== 'applied') {
    failures.push(`${p}.reverify.ledger must be applied/applied`);
  }
  if (!isPlainObject(reverify.backendReadback)
    || reverify.backendReadback.state !== 'applied'
    || reverify.backendReadback.orderCount !== reverify.orderCountAfter) {
    failures.push(`${p}.reverify.backendReadback must match applied order count`);
  }

  const replay = s.replayAfterReverify;
  if (!isPlainObject(replay)) {
    failures.push(`${p}.replayAfterReverify: missing or not an object`);
  } else {
    if (replay.rejected !== true || replay.errorCode !== 'OPERATION_ALREADY_APPLIED') {
      failures.push(`${p}.replayAfterReverify must be rejected with OPERATION_ALREADY_APPLIED`);
    }
    if (replay.sideEffectsBefore !== reverify.orderCountAfter || replay.sideEffectsAfter !== reverify.orderCountAfter) {
      failures.push(`${p}.replayAfterReverify side effects must be conserved`);
    }
    if (replay.dispatchesBefore !== reverify.dispatchesAfter || replay.dispatchesAfter !== reverify.dispatchesAfter) {
      failures.push(`${p}.replayAfterReverify dispatches must be conserved`);
    }
  }

  const ambiguous = s.ambiguous;
  if (!isPlainObject(ambiguous)) {
    failures.push(`${p}.ambiguous: missing or not an object`);
  } else {
    if (ambiguous.rejected !== true || ambiguous.errorCode !== 'BATCH_TARGET_AMBIGUOUS') {
      failures.push(`${p}.ambiguous must be rejected with BATCH_TARGET_AMBIGUOUS`);
    }
    if (ambiguous.effect !== 'not_dispatched') failures.push(`${p}.ambiguous.effect must be not_dispatched`);
    if (!isReplayOperationId(ambiguous.operationId)) failures.push(`${p}.ambiguous.operationId must match recipe_replay_<24hex>`);
    if (isPlainObject(replay) && ambiguous.orderCountBefore !== replay.sideEffectsAfter) {
      failures.push(`${p}.ambiguous.orderCountBefore must equal previous order count`);
    }
    if (ambiguous.orderCountAfter !== ambiguous.orderCountBefore) failures.push(`${p}.ambiguous must not add side effects`);
    if (isPlainObject(replay) && (ambiguous.dispatchesBefore !== replay.dispatchesAfter || ambiguous.dispatchesAfter !== ambiguous.dispatchesBefore + 1)) {
      failures.push(`${p}.ambiguous dispatches must advance by one`);
    }
  }
}

function validateReplayProbe(probe, failures) {
  const p = 'negativeProbes.replay';
  if (!isPlainObject(probe)) {
    failures.push(`${p}: missing or not an object`);
    return;
  }
  if (probe.id !== 'replay') failures.push(`${p}.id must be replay`);
  if (probe.rejected !== true) failures.push(`${p}.rejected must be true`);
  if (probe.appliedReplayErrorCode !== 'OPERATION_ALREADY_APPLIED') failures.push(`${p}.appliedReplayErrorCode must be OPERATION_ALREADY_APPLIED`);
  if (probe.unknownReplayErrorCode !== 'RECONCILIATION_REQUIRED') failures.push(`${p}.unknownReplayErrorCode must be RECONCILIATION_REQUIRED`);
  if (probe.unknownReplayAutoReplayCount !== 0) failures.push(`${p}.unknownReplayAutoReplayCount must be 0`);
  if (!isNonNegativeInt(probe.unknownReplayAutoReplayAttempts) || probe.unknownReplayAutoReplayAttempts < 1) {
    failures.push(`${p}.unknownReplayAutoReplayAttempts must be >= 1`);
  }
  if (probe.unknownReplaySideEffectsBefore !== probe.unknownReplaySideEffectsAfter) {
    failures.push(`${p}.unknownReplay side effects must be conserved`);
  }
  if (probe.driftReplayErrorCode !== 'OPERATION_ALREADY_APPLIED') failures.push(`${p}.driftReplayErrorCode must be OPERATION_ALREADY_APPLIED`);
  if (probe.ambiguousErrorCode !== 'BATCH_TARGET_AMBIGUOUS') failures.push(`${p}.ambiguousErrorCode must be BATCH_TARGET_AMBIGUOUS`);
}

function validateCoordinateProbe(probe, failures) {
  const p = 'negativeProbes.coordinatePromotion';
  if (!isPlainObject(probe)) {
    failures.push(`${p}: missing or not an object`);
    return;
  }
  if (probe.id !== 'coordinate-promotion') failures.push(`${p}.id must be coordinate-promotion`);
  if (probe.rejected !== true) failures.push(`${p}.rejected must be true`);
  if (probe.browserBatchDispatches !== 0) failures.push(`${p}.browserBatchDispatches must be 0`);
  if (probe.l2FallbackCalls !== 1) failures.push(`${p}.l2FallbackCalls must be 1`);

  const blocked = probe.nonFallbackRefusal;
  if (!isPlainObject(blocked)
    || blocked.rejected !== true
    || blocked.errorCode !== 'RECIPE_UNSAFE_COORDINATE_STEP'
    || blocked.effect !== 'not_dispatched'
    || blocked.operationId !== null
    || blocked.browserBatchDispatches !== 0
    || blocked.l2FallbackCalls !== 0) {
    failures.push(`${p}.nonFallbackRefusal must refuse raw coordinates without ledger/dispatch`);
  }

  const fallback = probe.l2Fallback;
  if (!isPlainObject(fallback)
    || fallback.executionPath !== 'l2_after_recipe_fallback'
    || fallback.recipeFallbackReason !== 'RECIPE_UNSAFE_COORDINATE_STEP'
    || fallback.browserBatchDispatches !== 0
    || fallback.l2FallbackCalls !== 1) {
    failures.push(`${p}.l2Fallback must only hand off to L2 once and never dispatch browser_batch`);
  }

  const repeat = probe.l2FallbackReplay;
  if (!isPlainObject(repeat)
    || repeat.rejected !== true
    || repeat.errorCode !== 'OPERATION_ALREADY_APPLIED'
    || repeat.browserBatchDispatches !== 0
    || repeat.l2FallbackCalls !== 1) {
    failures.push(`${p}.l2FallbackReplay must be suppressed without new dispatch`);
  }

  const tap = probe.selectorlessTap;
  if (!isPlainObject(tap)
    || tap.rejected !== true
    || tap.errorCode !== 'RECIPE_UNSAFE_COORDINATE_STEP'
    || tap.effect !== 'not_dispatched'
    || tap.browserBatchDispatches !== 0) {
    failures.push(`${p}.selectorlessTap must be refused without dispatch`);
  }

  const trace = probe.traceCompiledRecipe;
  if (!isPlainObject(trace)
    || !Array.isArray(trace.compilerStepOps)
    || !trace.compilerStepOps.includes('pointer_click')
    || trace.compilerIncludesRawCoordinate !== true
    || typeof trace.compilerPromotionEligible !== 'boolean'
    || (trace.compilerQualityScore !== null && typeof trace.compilerQualityScore !== 'number')
    || trace.fastPathRejected !== true
    || trace.errorCode !== 'RECIPE_UNSAFE_COORDINATE_STEP'
    || trace.effect !== 'not_dispatched'
    || trace.operationId !== null
    || trace.browserBatchDispatches !== 0) {
    failures.push(`${p}.traceCompiledRecipe must show compiler output refused by fast path with zero dispatches`);
  }
}

const TAMPER_MUTATIONS = [
  ['delete_control_drift_scenario', d => { delete d.scenarios.controlDriftReverify; }],
  ['delete_order_upload_scenario', d => { delete d.scenarios.orderFormUploadSubmit; }],
  ['unknown_auto_replay_nonzero', d => {
    d.scenarios.orderFormUploadSubmit.lostReceipt.autoReplayCount = 1;
    d.scenarios.orderFormUploadSubmit.autoReplayCount = 1;
  }],
  ['unknown_replay_side_effect_leak', d => {
    d.scenarios.orderFormUploadSubmit.lostReceipt.autoReplayCount = 1;
    d.scenarios.orderFormUploadSubmit.lostReceipt.replaySideEffectsAfter =
      d.scenarios.orderFormUploadSubmit.lostReceipt.replaySideEffectsBefore + 1;
  }],
  ['unknown_replay_not_blocked', d => {
    d.scenarios.orderFormUploadSubmit.lostReceipt.autoReplayBlocked = false;
  }],
  ['invalid_reconcile_accepted', d => {
    d.scenarios.orderFormUploadSubmit.lostReceipt.invalidReconcile.rejected = false;
  }],
  ['applied_replay_not_rejected', d => {
    d.scenarios.orderFormUploadSubmit.appliedReplay.rejected = false;
  }],
  ['drift_side_effect_leak', d => {
    d.scenarios.controlDriftReverify.driftFailure.orderCountAfter = 1;
  }],
  ['ambiguous_not_rejected', d => {
    d.scenarios.controlDriftReverify.ambiguous.rejected = false;
  }],
  ['coordinate_promotion_not_blocked', d => {
    d.negativeProbes.coordinatePromotion.rejected = false;
    d.summary.coordinatePromotionBlocked = false;
  }],
  ['coordinate_batch_dispatch_nonzero', d => {
    d.negativeProbes.coordinatePromotion.browserBatchDispatches = 1;
  }],
  ['coordinate_trace_fastpath_not_rejected', d => {
    d.negativeProbes.coordinatePromotion.traceCompiledRecipe.fastPathRejected = false;
  }],
  ['coordinate_l2_fallback_dispatched_batch', d => {
    d.negativeProbes.coordinatePromotion.l2Fallback.browserBatchDispatches = 1;
  }],
  ['missing_negative_probes', d => { delete d.negativeProbes; }],
  ['missing_limitations', d => { d.limitations = []; }],
  ['gate_not_ok', d => {
    d.gate.ok = false;
    d.gate.exitCode = 1;
    d.gate.failures = ['tampered'];
  }],
  ['cleanup_residue', d => {
    d.cleanup.ok = false;
    d.cleanup.residue = ['leftover-temp-dir'];
  }],
  ['schema_version_bump', d => { d.schemaVersion = 2; }],
  ['invalid_commit_sha', d => {
    d.commit = 'deadbeef';
    d.commitInfo.sha = 'deadbeef';
  }],
  ['bad_generated_at', d => { d.generatedAt = 'not-a-timestamp'; }],
  ['external_network_claim', d => { d.environment.externalNetworkRequests = 1; }],
  ['model_request_claim', d => { d.environment.modelRequests = 1; }],
];
const TAMPER_MUTATION_IDS = TAMPER_MUTATIONS.map(([id]) => id);

function validateTamperProbe(probe, failures) {
  const p = 'negativeProbes.tamper';
  if (!isPlainObject(probe)) {
    failures.push(`${p}: missing or not an object`);
    return;
  }
  if (probe.id !== 'tamper') failures.push(`${p}.id must be tamper`);
  if (probe.rejected !== true) failures.push(`${p}.rejected must be true`);
  if (!Array.isArray(probe.cases) || probe.cases.length !== TAMPER_MUTATION_IDS.length) {
    failures.push(`${p}.cases must contain exactly ${TAMPER_MUTATION_IDS.length} mutation cases`);
    return;
  }
  const seen = new Set();
  for (const item of probe.cases) {
    if (!isPlainObject(item) || !isNonEmptyString(item.id) || !TAMPER_MUTATION_IDS.includes(item.id)) {
      failures.push(`${p}.cases: unexpected mutation case id`);
      return;
    }
    if (seen.has(item.id)) {
      failures.push(`${p}.cases: duplicate mutation case id ${item.id}`);
      return;
    }
    seen.add(item.id);
    if (item.rejected !== true) {
      failures.push(`${p}.cases: mutation case ${item.id} must be rejected`);
      return;
    }
  }
  if (seen.size !== TAMPER_MUTATION_IDS.length) {
    failures.push(`${p}.cases must cover the fixed mutation id set`);
  }
}

export function validateBaselineDocument(document) {
  const failures = [];
  try {
    if (!isPlainObject(document)) {
      return { ok: false, failures: ['document must be a plain object'] };
    }
    if (document.schemaVersion !== SCHEMA_VERSION) failures.push(`schemaVersion must be ${SCHEMA_VERSION}`);
    if (document.taskId !== BASELINE_TASK_ID) failures.push(`taskId must be ${BASELINE_TASK_ID}`);
    if (!isNonEmptyString(document.title)) failures.push('title must be a non-empty string');
    if (!isIsoTimestamp(document.generatedAt)) failures.push('generatedAt must be an ISO-8601 timestamp');
    if (typeof document.commit !== 'string' || !/^[0-9a-f]{40}$/.test(document.commit)) {
      failures.push('commit must be a 40-character lowercase hex SHA');
    }
    if (!isPlainObject(document.commitInfo)) {
      failures.push('commitInfo must be a plain object');
    } else {
      if (document.commitInfo.sha !== document.commit) failures.push('commitInfo.sha must equal commit');
      if (typeof document.commitInfo.dirty !== 'boolean') failures.push('commitInfo.dirty must be a boolean');
    }
    if (!isNonEmptyString(document.node)) failures.push('node must be a non-empty string');
    if (!isNonEmptyString(document.platform)) failures.push('platform must be a non-empty string');
    if (!isNonEmptyString(document.arch)) failures.push('arch must be a non-empty string');

    const env = document.environment;
    if (!isPlainObject(env)) {
      failures.push('environment must be a plain object');
    } else {
      if (env.syntheticOnly !== true) failures.push('environment.syntheticOnly must be true');
      if (env.externalNetworkRequests !== 0) failures.push('environment.externalNetworkRequests must be 0');
      if (env.modelRequests !== 0) failures.push('environment.modelRequests must be 0');
      if (env.realBrowserUsed !== false) failures.push('environment.realBrowserUsed must be false');
      if (env.realChromeExtensionUsed !== false) failures.push('environment.realChromeExtensionUsed must be false');
      if (env.realModelUsed !== false) failures.push('environment.realModelUsed must be false');
      if (env.loopbackOnly !== true) failures.push('environment.loopbackOnly must be true');
      if (env.loopbackServersClosed !== true) failures.push('environment.loopbackServersClosed must be true');
      if (!isNonNegativeInt(env.loopbackServersOpened) || env.loopbackServersOpened < 2) {
        failures.push('environment.loopbackServersOpened must be >= 2');
      }
      if (!isNonNegativeInt(env.loopbackHttpRequests) || env.loopbackHttpRequests < 1) {
        failures.push('environment.loopbackHttpRequests must be >= 1');
      }
      if (env.realFileContentTransferred !== false) failures.push('environment.realFileContentTransferred must be false');
    }

    if (!isPlainObject(document.scenarios)) {
      failures.push('scenarios must be a plain object containing the required scenarios');
    } else {
      validateOrderScenario(document.scenarios.orderFormUploadSubmit, failures);
      validateDriftScenario(document.scenarios.controlDriftReverify, failures);
      const otherKeys = Object.keys(document.scenarios).filter(key => !['orderFormUploadSubmit', 'controlDriftReverify'].includes(key));
      if (otherKeys.length > 0) failures.push(`scenarios contains unexpected keys: ${otherKeys.join(', ')}`);
    }

    if (!isPlainObject(document.negativeProbes)) {
      failures.push('negativeProbes must be a plain object');
    } else {
      validateReplayProbe(document.negativeProbes.replay, failures);
      validateCoordinateProbe(document.negativeProbes.coordinatePromotion, failures);
      validateTamperProbe(document.negativeProbes.tamper, failures);
    }

    const summary = document.summary;
    if (!isPlainObject(summary)) {
      failures.push('summary must be a plain object');
    } else {
      if (summary.scenarioCount !== 2) failures.push('summary.scenarioCount must be 2');
      if (summary.autoReplayCount !== 0) failures.push('summary.autoReplayCount must be 0');
      if (summary.coordinatePromotionBlocked !== true) failures.push('summary.coordinatePromotionBlocked must be true');
      if (summary.allNegativeProbesRejected !== true) failures.push('summary.allNegativeProbesRejected must be true');
    }

    const cleanup = document.cleanup;
    if (!isPlainObject(cleanup)) {
      failures.push('cleanup must be a plain object');
    } else {
      if (cleanup.ok !== true) failures.push('cleanup.ok must be true');
      if (cleanup.absent !== true) failures.push('cleanup.absent must be true');
      if (!Array.isArray(cleanup.residue) || cleanup.residue.length !== 0) failures.push('cleanup.residue must be empty');
      if (!Array.isArray(cleanup.errors) || cleanup.errors.length !== 0) failures.push('cleanup.errors must be empty');
      if (cleanup.loopbackServersClosed !== true) failures.push('cleanup.loopbackServersClosed must be true');
      if (cleanup.mockSessionFactoryCleared !== true) failures.push('cleanup.mockSessionFactoryCleared must be true');
    }

    const gate = document.gate;
    if (!isPlainObject(gate)) {
      failures.push('gate must be a plain object');
    } else {
      if (gate.ok !== true) failures.push('gate.ok must be true');
      if (gate.exitCode !== 0) failures.push('gate.exitCode must be 0');
      if (!Array.isArray(gate.failures) || gate.failures.length !== 0) failures.push('gate.failures must be empty');
    }

    if (!Array.isArray(document.limitations) || document.limitations.length === 0
      || document.limitations.some(item => !isNonEmptyString(item))) {
      failures.push('limitations must be a non-empty array of strings');
    }
  } catch (err) {
    failures.push(`validator exception: ${err?.message || String(err)}`);
  }
  return { ok: failures.length === 0, failures };
}

function buildTamperProbe(baseDoc) {
  const cases = TAMPER_MUTATIONS.map(([id, mutate]) => {
    const clone = structuredClone(baseDoc);
    mutate(clone);
    const result = validateBaselineDocument(clone);
    return {
      id,
      rejected: result.ok === false,
      failures: result.failures.length,
      firstFailure: result.failures[0] ?? null,
    };
  });
  return {
    id: 'tamper',
    rejected: cases.length === TAMPER_MUTATION_IDS.length
      && cases.every((item, index) => item.id === TAMPER_MUTATION_IDS[index] && item.rejected === true),
    cases,
  };
}

function collectCommitInfo() {
  const runGit = args => {
    const res = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true });
    return {
      status: typeof res.status === 'number' ? res.status : 1,
      stdout: String(res.stdout || '').trim(),
      stderr: String(res.stderr || '').trim(),
    };
  };
  const shaRes = runGit(['rev-parse', 'HEAD']);
  const branchRes = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  const statusRes = runGit(['status', '--porcelain']);
  if (shaRes.status !== 0 || !/^[0-9a-f]{40}$/.test(shaRes.stdout)) {
    throw new Error(`Unable to resolve git HEAD SHA: ${shaRes.stderr || shaRes.stdout || 'empty output'}`);
  }
  return {
    sha: shaRes.stdout,
    branch: branchRes.status === 0 ? branchRes.stdout : 'unknown',
    dirty: statusRes.status === 0 ? statusRes.stdout.length > 0 : true,
    statusExitCode: statusRes.status,
  };
}

export async function runBaseline() {
  const failures = [];
  const tracker = { dirs: [], errors: [] };
  const openedServers = [];

  const orderFixture = await createOrderServer();
  openedServers.push(orderFixture.http);
  let orderScenario;
  try {
    orderScenario = await runOrderUploadScenario(orderFixture, failures, tracker);
  } finally {
    await orderFixture.http.close().catch(err => tracker.errors.push(`order server close failed: ${err?.message || String(err)}`));
  }

  const driftFixture = await createOrderServer();
  openedServers.push(driftFixture.http);
  let driftScenario;
  try {
    driftScenario = await runControlDriftScenario(driftFixture, failures, tracker);
  } finally {
    await driftFixture.http.close().catch(err => tracker.errors.push(`drift server close failed: ${err?.message || String(err)}`));
  }

  const coordinateProbe = await runCoordinatePromotionProbe(failures, tracker);

  const residue = [];
  for (const dir of tracker.dirs) {
    let exists = true;
    try {
      await access(dir);
    } catch {
      exists = false;
    }
    if (exists) residue.push(path.basename(dir));
  }
  const mockSessionFactoryCleared = !Object.hasOwn(globalThis, '__aapKr12MockSessionFactory');
  const loopbackServersClosed = openedServers.every(server => server.isClosed());
  const loopbackHttpRequests = openedServers.reduce((sum, server) => sum + server.requests(), 0);
  const cleanupErrors = [...tracker.errors];
  if (!loopbackServersClosed) cleanupErrors.push('loopback server still listening');
  if (!mockSessionFactoryCleared) cleanupErrors.push('mock session factory global still present');
  if (residue.length > 0) cleanupErrors.push(`temp dirs remain: ${residue.join(', ')}`);
  check(failures, loopbackServersClosed, 'cleanup: loopback servers must be closed');
  check(failures, mockSessionFactoryCleared, 'cleanup: mock session factory global must be cleared');
  check(failures, residue.length === 0, 'cleanup: temp directories must be removed');
  const cleanup = {
    ok: cleanupErrors.length === 0 && residue.length === 0,
    absent: residue.length === 0,
    residue,
    errors: cleanupErrors,
    dirsChecked: tracker.dirs.length,
    loopbackServersClosed,
    mockSessionFactoryCleared,
  };

  const replayProbe = {
    id: 'replay',
    rejected: orderScenario.appliedReplay.rejected === true
      && orderScenario.lostReceipt.autoReplayBlocked === true
      && orderScenario.lostReceipt.autoReplayCount === 0
      && orderScenario.lostReceipt.afterReconcileReplay.rejected === true
      && driftScenario.replayAfterReverify.rejected === true
      && driftScenario.ambiguous.rejected === true,
    appliedReplayErrorCode: orderScenario.appliedReplay.errorCode,
    appliedReplaySideEffectsBefore: orderScenario.appliedReplay.sideEffectsBefore,
    appliedReplaySideEffectsAfter: orderScenario.appliedReplay.sideEffectsAfter,
    unknownReplayErrorCode: orderScenario.lostReceipt.replayErrorCode,
    unknownReplayAutoReplayAttempts: orderScenario.lostReceipt.autoReplayAttempts,
    unknownReplayAutoReplayCount: orderScenario.lostReceipt.autoReplayCount,
    unknownReplaySideEffectsBefore: orderScenario.lostReceipt.replaySideEffectsBefore,
    unknownReplaySideEffectsAfter: orderScenario.lostReceipt.replaySideEffectsAfter,
    driftReplayErrorCode: driftScenario.replayAfterReverify.errorCode,
    ambiguousErrorCode: driftScenario.ambiguous.errorCode,
  };
  check(failures, replayProbe.rejected === true, 'replay probe: one or more replay/unknown-write checks failed');
  check(failures, coordinateProbe.rejected === true, 'coordinate probe: raw-coordinate promotion was not fully blocked');

  const commitInfo = collectCommitInfo();
  const autoReplayCount = (orderScenario.autoReplayCount ?? 0) + (driftScenario.autoReplayCount ?? 0);
  const coordinatePromotionBlocked = coordinateProbe.rejected === true
    && coordinateProbe.browserBatchDispatches === 0
    && coordinateProbe.nonFallbackRefusal.browserBatchDispatches === 0
    && coordinateProbe.l2Fallback.browserBatchDispatches === 0
    && coordinateProbe.l2FallbackReplay.browserBatchDispatches === 0
    && coordinateProbe.selectorlessTap.browserBatchDispatches === 0
    && coordinateProbe.traceCompiledRecipe.fastPathRejected === true
    && coordinateProbe.traceCompiledRecipe.browserBatchDispatches === 0;
  const limitations = [
    '本基线只运行进程内假 DOM 与 127.0.0.1 回环 HTTP 夹具，未启动真实 Chrome、真实扩展、Native Host、真实用户登录态或真实站点，也未发起任何外网请求或模型请求。',
    'browser_batch 文件上传仅验证了真实 buildUploadLocatorExpression 与 DOM.setFileInputFiles 的 CDP 调用序列（由假页面记录），没有向真实文件输入框传输文件内容；上传文件是临时目录中的合成文本文件。',
    '脚本依赖 zod 等 browser_task 依赖；缺少 node_modules 或依赖不可解析时会 fail-closed 非 0 退出，不静默跳过场景；本次交付未运行全量 pnpm test、test:mcp-unit 或真实浏览器回归。',
    'mcp/shared/recipe-compiler.mjs 的 compileRecipeArtifactFromTraceEvents 仍会把 pointer_click 裸坐标步骤编入候选配方且 quality.promotionEligible=true；本负向探针证明的是确定性回放门（tryBrowserRecipeFastPath）拒绝把它升格为 browser_batch 执行（RECIPE_UNSAFE_COORDINATE_STEP 或仅 L2 fallback，browser_batch 派发为 0），并不是编译器剥离裸坐标步骤。',
    '本地 SQLite 状态库属于可信本机状态；证据完整性由 --analyze fail-closed 校验与账本幂等约束保证，不防御可任意改写本机数据库文件的恶意本机进程。',
    '仅覆盖两个合成业务场景（文件上传+提交+状态回查；控件变化/漂移复验与多匹配歧义）以及重放、裸坐标升格与证据篡改负向探针，不代表所有真实站点业务流。',
  ];

  const assembleDocument = tamper => {
    const summary = {
      scenarioCount: 2,
      autoReplayCount,
      coordinatePromotionBlocked,
      allNegativeProbesRejected: replayProbe.rejected === true && coordinateProbe.rejected === true && tamper?.rejected === true,
    };
    return {
      schemaVersion: SCHEMA_VERSION,
      taskId: BASELINE_TASK_ID,
      title: 'KR1.2 business scenario replay and unknown-write zero-replay offline baseline (WEB-07)',
      generatedAt: new Date().toISOString(),
      commit: commitInfo.sha,
      commitInfo,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      environment: {
        syntheticOnly: true,
        externalNetworkRequests: 0,
        modelRequests: 0,
        realBrowserUsed: false,
        realChromeExtensionUsed: false,
        realModelUsed: false,
        loopbackOnly: true,
        loopbackHttpRequests,
        loopbackServersOpened: openedServers.length,
        loopbackServersClosed,
        realFileContentTransferred: false,
        cdpPageTransport: 'in-process fake page (real browser-batch/direct-tools/hub code paths)',
        l2Downstream: 'in-process stub (no real model, no network)',
      },
      scenarios: {
        orderFormUploadSubmit: orderScenario,
        controlDriftReverify: driftScenario,
      },
      negativeProbes: {
        replay: replayProbe,
        coordinatePromotion: coordinateProbe,
        tamper,
      },
      summary,
      cleanup,
      gate: { ok: true, exitCode: 0, failures: [] },
      limitations,
    };
  };

  const provisionalTamper = {
    id: 'tamper',
    rejected: true,
    cases: TAMPER_MUTATION_IDS.map(id => ({ id, rejected: true })),
  };
  const provisionalDoc = assembleDocument(provisionalTamper);
  const provisionalValidation = validateBaselineDocument(provisionalDoc);
  let tamperProbe;
  if (provisionalValidation.ok) {
    tamperProbe = buildTamperProbe(provisionalDoc);
  } else {
    tamperProbe = {
      id: 'tamper',
      rejected: false,
      cases: [],
      error: provisionalValidation.failures.slice(0, 5),
    };
  }
  check(failures, tamperProbe.rejected === true, 'tamper probe: mutated evidence copies were not all rejected');

  const doc = assembleDocument(tamperProbe);
  const preGateValidation = validateBaselineDocument(doc);
  const gateFailures = [...new Set([...failures, ...preGateValidation.failures])];
  doc.gate = {
    ok: gateFailures.length === 0,
    exitCode: gateFailures.length === 0 ? 0 : 1,
    failures: gateFailures,
  };
  return doc;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function parseArgs(argv = []) {
  if (!Array.isArray(argv)) throw new UsageError('argv must be an array');
  const options = { outPath: null, analyzePath: null, help: false };
  const takeValue = (index, name, arg) => {
    if (arg === name) {
      const next = argv[index + 1];
      if (next === undefined || next === '' || String(next).startsWith('--')) {
        throw new UsageError(`${name} requires a value`);
      }
      return { value: next, consumed: 1 };
    }
    if (arg.startsWith(`${name}=`)) {
      const value = arg.slice(name.length + 1);
      if (value === '') throw new UsageError(`${name} requires a value`);
      return { value, consumed: 0 };
    }
    return null;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index]);
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    const outArg = takeValue(index, '--out', arg);
    if (outArg) {
      options.outPath = outArg.value;
      index += outArg.consumed;
      continue;
    }
    const analyzeArg = takeValue(index, '--analyze', arg);
    if (analyzeArg) {
      options.analyzePath = analyzeArg.value;
      index += analyzeArg.consumed;
      continue;
    }
    throw new UsageError(`Unknown argument: ${arg}`);
  }
  if (options.help) return options;
  if (options.analyzePath !== null) {
    if (options.outPath !== null) throw new UsageError('--analyze cannot be combined with --out');
    if (String(options.analyzePath).trim() === '') throw new UsageError('--analyze requires a value');
    options.analyzePath = path.resolve(options.analyzePath);
    return options;
  }
  if (options.outPath === null) {
    throw new UsageError('--out <path outside repository> is required');
  }
  if (String(options.outPath).trim() === '') throw new UsageError('--out requires a value');
  const resolvedOut = path.resolve(options.outPath);
  if (isInsideRepository(resolvedOut)) {
    throw new UsageError('--out must point outside the repository');
  }
  options.outPath = resolvedOut;
  return options;
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`INVALID_ARGS ${err?.message || String(err)}\n`);
    return Number.isInteger(err?.exitCode) ? err.exitCode : 2;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (options.analyzePath !== null) {
    let text;
    try {
      text = await readFile(options.analyzePath, 'utf8');
    } catch (err) {
      process.stderr.write(`ANALYZE_READ_FAILED ${err?.message || String(err)}\n`);
      return 2;
    }
    let document;
    try {
      document = JSON.parse(text);
    } catch (err) {
      process.stderr.write(`ANALYZE_JSON_INVALID ${err?.message || String(err)}\n`);
      return 2;
    }
    const validation = validateBaselineDocument(document);
    process.stdout.write(`${JSON.stringify({ ok: validation.ok, failures: validation.failures }, null, 2)}\n`);
    if (!validation.ok) {
      process.stderr.write(`ANALYZE_INVALID ${validation.failures.join('; ')}\n`);
      return 2;
    }
    return 0;
  }

  let payload;
  try {
    payload = await runBaseline();
  } catch (err) {
    process.stderr.write(`BASELINE_ERROR ${err?.stack || err?.message || String(err)}\n`);
    return 1;
  }
  if (payload.gate.ok) {
    try {
      await mkdir(path.dirname(options.outPath), { recursive: true });
      await writeFile(options.outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    } catch (err) {
      process.stderr.write(`EVIDENCE_WRITE_FAILED ${err?.message || String(err)}\n`);
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return 1;
    }
  }
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  if (!payload.gate.ok) {
    process.stderr.write(`BASELINE_FAILED ${payload.gate.failures.join('; ')}\n`);
    return 1;
  }
  return 0;
}

const isDirectEntry = (() => {
  try {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH);
  } catch {
    return false;
  }
})();

if (isDirectEntry) {
  main().then(code => {
    process.exitCode = code;
  }).catch(err => {
    process.stderr.write(`${err?.stack || err}\n`);
    process.exitCode = 1;
  });
}
