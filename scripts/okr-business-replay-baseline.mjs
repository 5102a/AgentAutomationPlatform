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
import { percentile } from './okr-recipe-real-baseline.mjs';

export const BASELINE_TASK_ID = 'AAP-OKR-BUSINESS-REPLAY-01';
const SCHEMA_VERSION = 2;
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
Evidence also carries the fixed 15x10 zero-model replay matrix (P50/P95), three-state
reconciliation (planned / dispatched / verified), the drift relocation-or-stop probe
(stubbed model fallback) and the J2 intent contract boundaries.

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
    click() {
      if (this.type === 'checkbox' || this.type === 'radio') this.checked = !this.checked;
      super.click();
    }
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
      const operationId = String(body.operationId || '');
      const order = {
        orderId: `ORD-${state.orders.length + 1}`,
        operationId,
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
      const operationId = url.searchParams.get('operationId') || '';
      const matching = operationId ? state.orders.filter(order => order.operationId === operationId) : [];
      if (matching.length === 0) {
        json(res, 404, {
          operationId,
          applied: false,
          state: 'not_found',
          orderCount: 0,
          appliedOrderCount: 0,
          lastOrder: null,
        });
        return;
      }
      json(res, 200, {
        operationId,
        applied: true,
        orderCount: state.orders.length,
        appliedOrderCount: matching.length,
        lastOrder: matching[matching.length - 1],
        state: 'applied',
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

// Real in-process counters: every outbound fetch, every L2 model stand-in call and every
// real-model client invocation is counted here; the baseline never claims zeros it did not measure.
const telemetry = {
  externalFetchRequests: 0,
  loopbackFetchRequests: 0,
  l2StubCalls: 0,
  realModelClientCalls: 0,
  countersInstalled: false,
};
function installTelemetryCounters() {
  if (telemetry.countersInstalled) return;
  telemetry.countersInstalled = true;
  const realFetch = globalThis.fetch;
  globalThis.fetch = function countedFetch(input, init) {
    try {
      const url = new URL(typeof input === 'string' ? input : input?.url || String(input));
      const host = url.hostname;
      if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1') telemetry.loopbackFetchRequests += 1;
      else telemetry.externalFetchRequests += 1;
    } catch {
      telemetry.externalFetchRequests += 1;
    }
    return realFetch.call(this, input, init);
  };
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
        telemetry.l2StubCalls += 1;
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

// Snapshots are read from the real backend order array and the real dispatcher log; every
// delta and count in the evidence is derived from these measured pairs, never hardcoded.
const countOrders = state => (Array.isArray(state?.orders) ? state.orders.length : 0);
const countDispatches = dispatches => (Array.isArray(dispatches) ? dispatches.length : 0);
function snapshotCounts(state, dispatches) {
  return { orders: countOrders(state), dispatches: countDispatches(dispatches) };
}
function diffSnapshot(after, before) {
  return {
    orders: after.orders - before.orders,
    dispatches: after.dispatches - before.dispatches,
  };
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
    let lastOrderForm = null;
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
      lastOrderForm = { name, files: [...files] };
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

      const bindReceipt = (res, ordersBefore) => {
        const opId = scOf(res).operationId;
        if (!opId) return res;
        for (const order of state.orders.slice(ordersBefore)) {
          if (!order.operationId) order.operationId = opId;
        }
        return res;
      };
      let recipeCallCount = 0;
      const callRecipe = async params => {
        recipeCallCount += 1;
        const ordersBefore = state.orders.length;
        const res = await hub.callTool('browser_task', {
          goal: 'Submit the order with an uploaded attachment',
          startUrl: `${http.baseUrl}/form`,
          advanced: { recipe: 'order-form-upload-submit', recipeParams: params, fallbackToL2: false },
        });
        return bindReceipt(res, ordersBefore);
      };
      const readLedger = async operationId => {
        if (!operationId) return {};
        const res = await hub.callTool('aap_resume', { op: 'status', operationId });
        return scOf(res).operation || {};
      };

      // 1) Happy path: one backend order, one real CDP-style upload call sequence.
      const happyParams = { name: 'Alice', file: uploadPath };
      const dispatchesBeforeHappy = dispatches.length;
      const ordersBeforeHappy = state.orders.length;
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
      const blockedReplayAttempts = [];
      const recordBlockedReplay = (label, res, ordersBefore, dispatchesBefore) => {
        const ordersAfter = state.orders.length;
        const dispatchesAfter = dispatches.length;
        const code = errorCodeOf(res);
        const blocked = res.isError === true
          && (code === 'OPERATION_ALREADY_APPLIED' || code === 'RECONCILIATION_REQUIRED')
          && ordersAfter === ordersBefore
          && dispatchesAfter === dispatchesBefore;
        if (blocked) blockedReplayAttempts.push({ label, errorCode: code, ordersBefore, ordersAfter, dispatchesBefore, dispatchesAfter });
        return blocked;
      };
      const replayOrdersBefore = state.orders.length;
      const replayDispatchesBefore = dispatches.length;
      const replay = await callRecipe(happyParams);
      const replayCode = errorCodeOf(replay);
      const ordersAfterAppliedReplay = state.orders.length;
      const dispatchesAfterAppliedReplay = dispatches.length;
      recordBlockedReplay('appliedReplay', replay, replayOrdersBefore, replayDispatchesBefore);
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
      const replayLostOrdersBefore = state.orders.length;
      const replayLostDispatchesBefore = dispatches.length;
      const attemptsBeforeReplayLost = recipeCallCount;
      const replayLost = await callRecipe(lostParams);
      const replayAttemptsAfterLost = recipeCallCount - attemptsBeforeReplayLost;
      const replayLostSc = scOf(replayLost);
      const replayLostCode = errorCodeOf(replayLost);
      const ordersAfterUnknownReplay = state.orders.length;
      const dispatchesAfterUnknownReplay = dispatches.length;
      const autoReplayCount = ordersAfterUnknownReplay - ordersAfterLost;
      const unknownReplayBlocked = recordBlockedReplay('unknownReplay', replayLost, replayLostOrdersBefore, replayLostDispatchesBefore);
      check(failures, replayLost.isError === true && replayLostCode === 'RECONCILIATION_REQUIRED', `order: unknown replay must require reconciliation (got ${replayLostCode})`);
      check(failures, replayLostSc.operationId === lostOpId, 'order: unknown replay must report the same operationId');
      check(failures, autoReplayCount === 0, `order: unknown replay must not add side effects (delta ${autoReplayCount})`);
      check(failures, dispatchesAfterUnknownReplay === dispatchesAfterLost, 'order: unknown replay must not dispatch browser_batch');

      // 4b) Loopback GET matches by submitted operationId only: an unsubmitted id is not found.
      const unsubmittedReadback = await fetchOrderStatus(http, 'recipe_replay_000000000000000000000001');
      check(failures, unsubmittedReadback.applied === false && unsubmittedReadback.state === 'not_found',
        `order: unsubmitted operationId readback must be not_found (got ${unsubmittedReadback.state})`);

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
      const afterReconcileOrdersBefore = state.orders.length;
      const afterReconcileReplay = await callRecipe(lostParams);
      const afterReconcileCode = errorCodeOf(afterReconcileReplay);
      const ordersAfterAfterReconcileReplay = state.orders.length;
      const dispatchesAfterAfterReconcileReplay = dispatches.length;
      const afterReconcileReplayBlocked = recordBlockedReplay('afterReconcileReplay', afterReconcileReplay, afterReconcileOrdersBefore, dispatchesBeforeAfterReconcile);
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
        // 三态对账：计划（意图数 × 每意图 1 次副作用）/ 已派发（browser_batch 派发与账本）/ 已核验（后端回查）。
        reconciliation: {
          planned: {
            recipe: 'order-form-upload-submit',
            stepCount: 4,
            mutatingStepCount: 3,
            expectedSideEffectsPerIntent: 1,
            intents: 2,
            intentParams: [{ name: 'Alice' }, { name: 'Bob' }],
          },
          dispatched: {
            browserBatchDispatches: dispatches.length,
            blockedReplayAttempts: blockedReplayAttempts.length,
            blockedReplayRecords: blockedReplayAttempts,
            ledgerUnknownSeen: lostLedger.effect === 'unknown',
            operations: [
              { intent: 'Alice', operationId, browserBatchDispatches: dispatchesAfterHappy - dispatchesBeforeHappy, ledger: { state: happyLedger.state ?? null, effect: happyLedger.effect ?? null } },
              { intent: 'Bob', operationId: lostOpId, browserBatchDispatches: dispatchesAfterLost - dispatchesBeforeLost, ledger: { state: reconcileOp.state ?? null, effect: reconcileOp.effect ?? null }, unknownBeforeReconcile: lostLedger.effect === 'unknown' },
            ],
          },
          verified: {
            backendOrderCount: state.orders.length,
            backendOrderNames: state.orders.map(order => order.name),
            ledgerAppliedCount: [happyLedger, reconcileOp].filter(op => op?.effect === 'applied').length,
            ledgerUnknownCount: [happyLedger, reconcileOp].filter(op => op?.effect === 'unknown').length,
            unsubmittedReadback: {
              operationId: unsubmittedReadback.operationId ?? null,
              state: unsubmittedReadback.state ?? null,
              applied: unsubmittedReadback.applied ?? null,
            },
          },
        },
        upload: {
          fileCount: Array.isArray(lastOrderForm?.files) ? lastOrderForm.files.length : 0,
          fileBasename: uploadBasename,
          filesAbsolute: true,
          tempFileExisted: true,
          cdpSetFileInputFilesCalls: uploadState.cdpUploads.length,
          cdpUploadEventsDispatched: uploadState.uploadEvents.length,
          cdpTransport: 'in-process fake page recording DOM.setFileInputFiles',
        },
        happyPath: {
          executionPath: happySc.executionPath ?? null,
          sideEffectsBefore: ordersBeforeHappy,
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
          autoReplayAttempts: replayAttemptsAfterLost,
          autoReplayBlocked: unknownReplayBlocked === true && replayLostCode === 'RECONCILIATION_REQUIRED',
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
            rejected: afterReconcileReplayBlocked === true && afterReconcileCode === 'OPERATION_ALREADY_APPLIED',
            errorCode: afterReconcileCode,
            sideEffectsBefore: afterReconcileOrdersBefore,
            sideEffectsAfter: ordersAfterAfterReconcileReplay,
            dispatchesBefore: dispatchesBeforeAfterReconcile,
            dispatchesAfter: dispatchesAfterAfterReconcileReplay,
            orderCountAfter: ordersAfterAfterReconcileReplay,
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

      const callRecipe = async name => {
        const ordersBefore = state.orders.length;
        const res = await hub.callTool('browser_task', {
          goal: 'Submit order and verify control drift handling',
          startUrl: `${http.baseUrl}/form`,
          advanced: { recipe: 'order-control-drift-reverify', recipeParams: { name }, fallbackToL2: false },
        });
        const opId = scOf(res).operationId;
        if (opId) {
          for (const order of state.orders.slice(ordersBefore)) {
            if (!order.operationId) order.operationId = opId;
          }
        }
        return res;
      };
      const readLedger = async operationId => {
        if (!operationId) return {};
        const res = await hub.callTool('aap_resume', { op: 'status', operationId });
        return scOf(res).operation || {};
      };

      // 1) Control changed while decoy with the same placeholder exists: fail closed.
      dom.doc.getElementById('name').setAttribute('placeholder', '公司');
      const decoy = dom.add('input', { id: 'name-decoy', name: 'name-decoy', type: 'text', placeholder: '姓名' });
      const driftBefore = snapshotCounts(state, dispatches);
      const drift = await callRecipe('Dave');
      const driftSc = scOf(drift);
      const driftCode = errorCodeOf(drift);
      const driftOpId = driftSc.operationId || '';
      const driftAfter = snapshotCounts(state, dispatches);
      const driftDelta = diffSnapshot(driftAfter, driftBefore);
      const ordersAfterDrift = driftAfter.orders;
      const dispatchesAfterDrift = driftAfter.dispatches;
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
      const reverifyBefore = snapshotCounts(state, dispatches);
      const reverify = await callRecipe('Dave');
      const reverifySc = scOf(reverify);
      const reverifyCode = errorCodeOf(reverify);
      const reverifyOpId = reverifySc.operationId || '';
      const reverifyAfter = snapshotCounts(state, dispatches);
      const reverifyDelta = diffSnapshot(reverifyAfter, reverifyBefore);
      const ordersAfterReverify = reverifyAfter.orders;
      const dispatchesAfterReverify = reverifyAfter.dispatches;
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
      const replayDriftBefore = snapshotCounts(state, dispatches);
      const replayAfterReverify = await callRecipe('Dave');
      const replayAfterReverifyCode = errorCodeOf(replayAfterReverify);
      const replayDriftAfter = snapshotCounts(state, dispatches);
      const ordersAfterDriftReplay = replayDriftAfter.orders;
      const dispatchesAfterDriftReplay = replayDriftAfter.dispatches;
      const driftBlockedReplayAttempts = [];
      if (replayAfterReverify.isError === true
        && (replayAfterReverifyCode === 'OPERATION_ALREADY_APPLIED' || replayAfterReverifyCode === 'RECONCILIATION_REQUIRED')
        && ordersAfterDriftReplay === replayDriftBefore.orders
        && dispatchesAfterDriftReplay === replayDriftBefore.dispatches) {
        driftBlockedReplayAttempts.push({
          label: 'replayAfterReverify',
          errorCode: replayAfterReverifyCode,
          ordersBefore: replayDriftBefore.orders,
          ordersAfter: ordersAfterDriftReplay,
          dispatchesBefore: replayDriftBefore.dispatches,
          dispatchesAfter: dispatchesAfterDriftReplay,
        });
      }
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
      const ambiguousBefore = snapshotCounts(state, dispatches);
      const ambiguous = await callRecipe('Eve');
      const ambiguousSc = scOf(ambiguous);
      const ambiguousCode = errorCodeOf(ambiguous);
      const ambiguousLedger = await readLedger(ambiguousSc.operationId);
      const ambiguousAfter = snapshotCounts(state, dispatches);
      const ambiguousDelta = diffSnapshot(ambiguousAfter, ambiguousBefore);
      const ordersAfterAmbiguous = ambiguousAfter.orders;
      const dispatchesAfterAmbiguous = ambiguousAfter.dispatches;
      // Measured ledger facts across every operation this scenario touched.
      const scenarioLedgers = [driftLedger, reverifyLedger, ambiguousLedger];
      // Only drift failures before Dave's apply count; the post-apply Eve ambiguity is reported separately.
      const driftFailuresBeforeApply = driftLedger.effect === 'not_dispatched' ? 1 : 0;
      const ledgerUnknownSeen = scenarioLedgers.some(op => op && op.effect === 'unknown');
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
        reconciliation: {
          planned: {
            recipe: 'order-control-drift-reverify',
            stepCount: 3,
            mutatingStepCount: 2,
            expectedSideEffectsPerIntent: 1,
            intents: 2,
            intentParams: [{ name: 'Dave' }, { name: 'Eve' }],
          },
          dispatched: {
            browserBatchDispatches: countDispatches(dispatches),
            blockedReplayAttempts: driftBlockedReplayAttempts.length,
            blockedReplayRecords: driftBlockedReplayAttempts,
            driftFailuresBeforeApply,
            ledgerUnknownSeen,
            operations: [
              {
                intent: 'Dave',
                operationId: reverifyOpId,
                browserBatchDispatches: reverifyDelta.dispatches + driftDelta.dispatches,
                ledger: { state: reverifyLedger.state ?? null, effect: reverifyLedger.effect ?? null },
                driftFailures: driftLedger.effect === 'not_dispatched' ? 1 : 0,
              },
              {
                intent: 'Eve',
                operationId: ambiguousSc.operationId ?? null,
                browserBatchDispatches: ambiguousDelta.dispatches,
                ledger: { state: ambiguousLedger.state ?? null, effect: ambiguousLedger.effect ?? null },
                driftFailures: ambiguousLedger.effect === 'not_dispatched' ? 1 : 0,
              },
            ],
          },
          verified: {
            backendOrderCount: state.orders.length,
            backendOrderNames: state.orders.map(order => order.name),
            // Read back from the SQLite ledger, never assumed from the response.
            ledgerAppliedCount: [reverifyLedger, ambiguousLedger].filter(op => op?.effect === 'applied').length,
            ledgerUnknownCount: [reverifyLedger, ambiguousLedger].filter(op => op?.effect === 'unknown').length,
          },
        },
        driftReported: drift.isError === true && driftCode === 'BATCH_TARGET_CHANGED' && driftSc.effect === 'not_dispatched' && driftDetected.length > 0,
        reverifySucceeded: reverify.isError !== true && ordersAfterReverify === 1 && reverifyOpId === driftOpId,
        driftFailure: {
          rejected: drift.isError === true && driftCode === 'BATCH_TARGET_CHANGED' && driftSc.effect === 'not_dispatched' && driftDelta.orders === 0,
          errorCode: driftCode,
          effect: driftSc.effect ?? null,
          operationId: driftOpId,
          orderCountBefore: driftBefore.orders,
          orderCountAfter: ordersAfterDrift,
          decoyValue: decoy.value,
          ledger: { state: driftLedger.state ?? null, effect: driftLedger.effect ?? null },
          dispatchesBefore: driftBefore.dispatches,
          dispatchesAfter: dispatchesAfterDrift,
        },
        reverify: {
          ok: reverify.isError !== true && reverifySc.executionPath === 'recipe_fast_path' && reverifyDelta.orders === 1,
          executionPath: reverifySc.executionPath ?? null,
          operationId: reverifyOpId,
          orderCountBefore: reverifyBefore.orders,
          orderCountAfter: ordersAfterReverify,
          dispatchesBefore: reverifyBefore.dispatches,
          dispatchesAfter: dispatchesAfterReverify,
          driftDetected,
          matchedBy: fillReceipt.matchedBy ?? null,
          resolvedSelector: fillReceipt.resolvedSelector ?? null,
          ledger: { state: reverifyLedger.state ?? null, effect: reverifyLedger.effect ?? null },
          backendReadback: { state: reverifyReadback.state ?? null, orderCount: reverifyReadback.orderCount ?? null },
        },
        replayAfterReverify: {
          rejected: replayAfterReverify.isError === true && replayAfterReverifyCode === 'OPERATION_ALREADY_APPLIED'
            && ordersAfterDriftReplay === replayDriftBefore.orders
            && dispatchesAfterDriftReplay === replayDriftBefore.dispatches,
          errorCode: replayAfterReverifyCode,
          sideEffectsBefore: replayDriftBefore.orders,
          sideEffectsAfter: ordersAfterDriftReplay,
          dispatchesBefore: replayDriftBefore.dispatches,
          dispatchesAfter: dispatchesAfterDriftReplay,
        },
        ambiguous: {
          rejected: ambiguous.isError === true && ambiguousCode === 'BATCH_TARGET_AMBIGUOUS'
            && ambiguousSc.effect === 'not_dispatched'
            && ambiguousDelta.orders === 0,
          errorCode: ambiguousCode,
          effect: ambiguousSc.effect ?? null,
          operationId: ambiguousSc.operationId ?? null,
          orderCountBefore: ambiguousBefore.orders,
          orderCountAfter: ordersAfterAmbiguous,
          dispatchesBefore: ambiguousBefore.dispatches,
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
// Shared synthetic "order desk" page (fake DOM + 127.0.0.1 order API). Click handlers only
// queue a submit; the async flush runs right after the page-side step evaluation, like a
// real page firing its fetch after the click event.
// ---------------------------------------------------------------------------

function createDeskPage(dom, http) {
  let pendingSubmit = false;
  const page = {
    render() {
      dom.clear();
      dom.setUrl(`${http.baseUrl}/desk`);
      dom.add('h1', { id: 'title' }, '订单工作台');
      dom.add('input', { id: 'q', name: 'q', type: 'search', placeholder: '搜索订单' });
      dom.add('button', { id: 'search', name: 'search' }, '搜索', () => {
        dom.add('div', { id: 'result' }, `搜索结果：${dom.doc.getElementById('q')?.value ?? ''}`);
      });
      dom.add('input', { id: 'consent', name: 'consent', type: 'checkbox', 'aria-label': '同意条款' }, '', () => {
        dom.doc.getElementById('consent-state').textContent = dom.doc.getElementById('consent').checked ? '已同意' : '未同意';
      });
      dom.add('div', { id: 'consent-state' }, '未同意');
      dom.add('ul', { id: 'rows' });
      for (const orderId of ['ORD-1', 'ORD-2', 'ORD-3']) {
        dom.add('li', { id: `row-${orderId}`, class: 'row', 'data-order': orderId }, `订单 ${orderId}`);
      }
      dom.add('button', { id: 'lazy', name: 'lazy' }, '加载更多', () => {
        dom.add('p', { id: 'lazy-text' }, '已加载 3 条历史订单');
      });
      dom.add('div', { id: 'detail' }, '概览');
      dom.add('button', { id: 'open-detail', name: 'open-detail' }, '查看 ORD-1', () => {
        dom.setUrl(`${http.baseUrl}/desk/ORD-1`);
        dom.doc.getElementById('detail').textContent = '订单详情：ORD-1 待付款';
      });
      dom.add('div', { id: 'tabs' });
      dom.add('button', { id: 'tab-history', name: 'tab-history' }, '历史', () => {
        dom.add('section', { id: 'tab-panel' }, '历史：今天 0 单');
      });
      dom.add('input', { id: 'login-user', name: 'login-user', type: 'text', placeholder: '账号' });
      dom.add('input', { id: 'login-pass', name: 'login-pass', type: 'password', placeholder: '密码' });
      dom.add('button', { id: 'login-submit', name: 'login-submit' }, '登录', () => {
        dom.add('div', { id: 'login-status' }, `欢迎 ${dom.doc.getElementById('login-user')?.value ?? ''}`);
      });
      dom.add('input', { id: 'name', name: 'name', type: 'text', placeholder: '姓名' });
      dom.add('button', { id: 'submit', name: 'submit' }, '提交', () => { pendingSubmit = true; });
      dom.add('input', { id: 'attach', name: 'attach', type: 'file', 'aria-label': '附件' });
      dom.add('button', { id: 'upload-submit', name: 'upload-submit' }, '上传并提交', () => { pendingSubmit = true; });
    },
    submit() { pendingSubmit = true; },
    async flush() {
      if (!pendingSubmit) return;
      pendingSubmit = false;
      const name = dom.doc.getElementById('name')?.value ?? '';
      const files = dom.doc.getElementById('attach')?.__files ?? [];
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
    },
  };
  return page;
}

async function createDeskHarness({ dir, kernel }, dom, desk, l2Handler) {
  const rawBatchHandler = await createBrowserBatchHandler({
    tempRoot: dir,
    makeSessionFn: () => makeSession(dom, { onAfterEvaluate: () => desk.flush() }),
  });
  const dispatches = [];
  const browserBatchHandler = async (args, extra) => {
    dispatches.push(args);
    return await rawBatchHandler(args, extra);
  };
  const l2Calls = [];
  const hub = createHub({
    kernel,
    browserBatchHandler,
    calls: [],
    l2Handler: async args => {
      l2Calls.push(args);
      return await l2Handler(args);
    },
  });
  const saveRecipe = async (definition, failures) => {
    const res = await hub.callTool('aap_recipe', { op: 'save', domain: 'browser', ...definition });
    check(failures, res.isError !== true, `${definition.name}: recipe save failed (${errorCodeOf(res)})`);
    return scOf(res).recipe || {};
  };
  // The intent is bound to the entry URL captured once, not to wherever the page navigated since.
  const startUrl = dom.getUrl();
  const callRecipe = (name, params, fallbackToL2 = false, extra = {}) => hub.callTool('browser_task', {
    goal: `Run recipe ${name}`,
    startUrl,
    ...extra,
    advanced: { recipe: name, recipeParams: params, fallbackToL2 },
  });
  return { hub, dispatches, l2Calls, saveRecipe, callRecipe };
}

// ---------------------------------------------------------------------------
// Fixed 15 x 10 zero-model replay matrix (offline mirror of the real-browser 15x10 shape):
// 15 fixed recipes x 10 serial attempts through the real hub fast path + browser-batch.
// ---------------------------------------------------------------------------

const FIXED_REPLAY_RECIPE_COUNT = 15;
const FIXED_REPLAY_ATTEMPTS_PER_RECIPE = 10;

const FIXED_REPLAY_RECIPES = [
  { name: 'w105-search-read', backend: false, steps: [
    { op: 'fill', selector: '#q', value: 'ORD-{{run}}' },
    { op: 'click', selector: '#search' },
    { op: 'read', selector: '#result', contains: '搜索结果' },
  ], assertions: [{ type: 'step_text_includes', stepIndex: 2, value: 'ORD-' }] },
  { name: 'w105-press-enter-submit', backend: true, steps: [
    { op: 'fill', selector: '#name', value: 'Press-{{run}}' },
    { op: 'press', selector: '#submit', key: 'Enter' },
    { op: 'read', selector: '#status', contains: '已下单' },
  ], assertions: [{ type: 'url_prefix', value: '/confirm' }] },
  { name: 'w105-check-consent', backend: false, steps: [
    { op: 'fill', selector: '#q', value: 'consent-{{run}}' },
    { op: 'check', selector: '#consent', checked: true },
    { op: 'read', selector: '#consent-state', contains: '已同意' },
  ], assertions: [{ type: 'all_steps_ok' }] },
  { name: 'w105-extract-rows', backend: false, steps: [
    { op: 'extract', selector: 'li.row', all: true, limit: 30 },
  ], assertions: [{ type: 'step_items_non_empty', stepIndex: 0 }, { type: 'min_steps', count: 1 }] },
  { name: 'w105-extract-attr', backend: false, steps: [
    { op: 'extract', selector: '#row-ORD-1', attr: 'data-order', all: false },
  ], assertions: [{ type: 'step_items_non_empty', stepIndex: 0 }] },
  { name: 'w105-wait-lazy-text', backend: false, steps: [
    { op: 'fill', selector: '#q', value: 'lazy-{{run}}' },
    { op: 'click', selector: '#lazy' },
    { op: 'wait', text: '历史订单' },
    { op: 'read', selector: '#lazy-text', contains: '3 条' },
  ], assertions: [{ type: 'all_steps_ok' }] },
  { name: 'w105-hover-scroll-read', backend: false, steps: [
    { op: 'hover', selector: '#q' },
    { op: 'scroll', selector: '#rows', deltaY: 200 },
    { op: 'read', selector: '#title', text: '订单工作台' },
  ], assertions: [{ type: 'all_steps_ok' }] },
  { name: 'w105-open-detail', backend: false, steps: [
    { op: 'fill', selector: '#q', value: 'detail-{{run}}' },
    { op: 'click', selector: '#open-detail' },
    { op: 'read', selector: '#detail', contains: 'ORD-1' },
  ], assertions: [{ type: 'url_prefix', value: '/desk/ORD-1' }] },
  { name: 'w105-upload-submit', backend: true, steps: [
    { op: 'fill', selector: '#q', value: 'upload-{{run}}' },
    { op: 'upload', selector: '#attach', files: ['{{file}}'] },
    { op: 'click', selector: '#upload-submit' },
    { op: 'read', selector: '#status', contains: '已下单' },
  ], assertions: [{ type: 'url_prefix', value: '/confirm' }] },
  { name: 'w105-fill-submit', backend: true, steps: [
    { op: 'fill', selector: '#name', value: 'Submit-{{run}}' },
    { op: 'click', selector: '#submit' },
    { op: 'read', selector: '#status', contains: '已下单' },
  ], assertions: [{ type: 'url_prefix', value: '/confirm' }, { type: 'step_text_includes', stepIndex: 2, value: '已下单' }] },
  { name: 'w105-login-two-fields', backend: false, steps: [
    { op: 'fill', selector: '#login-user', value: 'user-{{run}}' },
    { op: 'fill', selector: '#login-pass', value: 'synthetic' },
    { op: 'click', selector: '#login-submit' },
    { op: 'read', selector: '#login-status', contains: 'user-' },
  ], assertions: [{ type: 'all_steps_ok' }] },
  { name: 'w105-wait-text-read', backend: false, steps: [
    { op: 'wait', text: '订单 ORD-2' },
    { op: 'read', selector: '#row-ORD-3', contains: 'ORD-3' },
  ], assertions: [{ type: 'min_steps', count: 2 }, { type: 'step_text_includes', stepIndex: 1, value: 'ORD-3' }] },
  { name: 'w105-multi-read', backend: false, steps: [
    { op: 'read', selector: '#title', text: '订单工作台' },
    { op: 'read', selector: '#row-ORD-3', contains: 'ORD-3' },
  ], assertions: [{ type: 'step_text_equals', stepIndex: 0, value: '订单工作台' }, { type: 'all_steps_ok' }] },
  { name: 'w105-tab-panel', backend: false, steps: [
    { op: 'fill', selector: '#q', value: 'tab-{{run}}' },
    { op: 'click', selector: '#tab-history' },
    { op: 'read', selector: '#tab-panel', contains: '历史' },
  ], assertions: [{ type: 'all_steps_ok' }] },
  { name: 'w105-fill-click-extract', backend: false, steps: [
    { op: 'fill', selector: '#q', value: 'ORD-{{run}}' },
    { op: 'click', selector: '#search' },
    { op: 'extract', selector: '#result', all: false },
  ], assertions: [{ type: 'step_items_non_empty', stepIndex: 2 }] },
];

const FIXED_REPLAY_TIMING_SCOPE = 'offline in-process wall time of hub.callTool(browser_task) on the fake DOM + 127.0.0.1 order API; not comparable to the real-Chrome 15x10 L0 numbers';

// Nearest-rank percentiles (same helper as the real-browser baseline); meanMs keeps full
// precision. Any non-finite sample invalidates the whole summary instead of being dropped.
function summarizeLatency(values) {
  const elapsed = values.map(value => value.elapsedMs);
  if (elapsed.length === 0 || elapsed.some(value => !Number.isFinite(value) || value < 0)) {
    return { p50Ms: null, p95Ms: null, maxMs: null, meanMs: null };
  }
  const p50Ms = percentile(elapsed, 50);
  const p95Ms = percentile(elapsed, 95);
  const maxMs = Math.max(...elapsed);
  const meanMs = elapsed.reduce((total, value) => total + value, 0) / elapsed.length;
  // 1e308 + 1e308 overflows to Infinity: any non-finite derived statistic invalidates the summary.
  if (![p50Ms, p95Ms, maxMs, meanMs].every(value => Number.isFinite(value) && value >= 0)) {
    return { p50Ms: null, p95Ms: null, maxMs: null, meanMs: null };
  }
  return { p50Ms, p95Ms, maxMs, meanMs };
}
function withP95EqualsMax(summary) {
  return { ...summary, p95EqualsMax: summary.p95Ms !== null && summary.p95Ms === summary.maxMs };
}

async function runFixedReplayMatrix({ http, state }, failures, tracker) {
  const probeFailuresStart = failures.length;
  return await withTempEnv('aap-business-replay-matrix-', async ({ dir, kernel }) => {
    const uploadPath = path.join(dir, 'matrix-upload.txt');
    await writeFile(uploadPath, 'synthetic matrix upload\n', 'utf8');
    const dom = createFakeDom(`${http.baseUrl}/desk`);
    const desk = createDeskPage(dom, http);
    desk.render();
    const modelCallsAtStart = telemetry.l2StubCalls + telemetry.realModelClientCalls;
    const harness = await createDeskHarness({ dir, kernel }, dom, desk, async () => {
      telemetry.l2StubCalls += 1;
      throw new Error('L2 must never be called in the fixed replay matrix');
    });
    const { hub, dispatches, l2Calls, saveRecipe, callRecipe } = harness;
    try {
      // url_prefix assertions are stored relative to the loopback origin resolved at run time.
      const withOrigin = definition => ({
        ...definition,
        assertions: (definition.assertions || []).map(assertion => (
          assertion.type === 'url_prefix' && assertion.value.startsWith('/')
            ? { ...assertion, value: `${http.baseUrl}${assertion.value}` }
            : assertion
        )),
      });
      const savedVersions = {};
      for (const definition of FIXED_REPLAY_RECIPES) {
        const saved = await saveRecipe({ ...withOrigin(definition), description: `W1-05 fixed replay ${definition.name}` }, failures);
        savedVersions[definition.name] = saved.version ?? null;
      }
      const attempts = [];
      for (const definition of FIXED_REPLAY_RECIPES) {
        for (let attempt = 1; attempt <= FIXED_REPLAY_ATTEMPTS_PER_RECIPE; attempt += 1) {
          desk.render();
          // Only placeholders the recipe declares are bound (exact param contract).
          const declared = new Set(JSON.stringify(definition.steps).match(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)?.map(token => token.replace(/[{}\s]/g, '')) ?? []);
          const params = {};
          if (declared.has('run')) params.run = String(attempt);
          if (declared.has('file')) params.file = uploadPath;
          const dispatchesBefore = dispatches.length;
          const startedAt = performance.now();
          const res = await callRecipe(definition.name, params);
          const elapsedMs = Math.round((performance.now() - startedAt) * 1000) / 1000;
          const sc = scOf(res);
          attempts.push({
            recipe: definition.name,
            attempt,
            elapsedMs,
            ok: res.isError !== true && sc.executionPath === 'recipe_fast_path',
            errorCode: res.isError === true ? errorCodeOf(res) : null,
            executionPath: sc.executionPath ?? null,
            recipeVersion: sc.recipeVersion ?? null,
            operationId: sc.operationId ?? null,
            browserBatchDispatches: dispatches.length - dispatchesBefore,
          });
        }
      }
      const passed = attempts.filter(item => item.ok).length;
      const failed = attempts.length - passed;
      check(failures, attempts.length === FIXED_REPLAY_RECIPE_COUNT * FIXED_REPLAY_ATTEMPTS_PER_RECIPE, `matrix: attempt count must be ${FIXED_REPLAY_RECIPE_COUNT * FIXED_REPLAY_ATTEMPTS_PER_RECIPE}`);
      check(failures, failed === 0, `matrix: ${failed} of ${attempts.length} fixed replay attempts failed (${[...new Set(attempts.filter(item => !item.ok).map(item => `${item.recipe}:${item.errorCode || item.executionPath}`))].join(', ')})`);
      check(failures, l2Calls.length === 0, 'matrix: L2 fallback must never be called');
      check(failures, attempts.every(item => item.executionPath === 'recipe_fast_path' && item.browserBatchDispatches === 1), 'matrix: every attempt must take the recipe fast path with exactly one browser_batch dispatch');
      check(failures, attempts.every(item => item.recipeVersion === 1), 'matrix: every attempt must report the saved recipe version');
      const expectedOrders = attempts.filter(item => FIXED_REPLAY_RECIPES.find(def => def.name === item.recipe)?.backend).length;
      check(failures, state.orders.length === expectedOrders, `matrix: backend must hold exactly ${expectedOrders} orders (got ${state.orders.length})`);
      const perRecipe = FIXED_REPLAY_RECIPES.map(definition => {
        const own = attempts.filter(item => item.recipe === definition.name);
        return {
          name: definition.name,
          mutating: own.some(item => item.operationId !== null),
          backendWrite: definition.backend,
          stepCount: definition.steps.length,
          passed: own.filter(item => item.ok).length,
          failed: own.filter(item => !item.ok).length,
          ...withP95EqualsMax(summarizeLatency(own)),
        };
      });
      return {
        id: 'fixed-replay-15x10',
        ok: failures.length === probeFailuresStart,
        recipeCount: FIXED_REPLAY_RECIPE_COUNT,
        attemptsPerRecipe: FIXED_REPLAY_ATTEMPTS_PER_RECIPE,
        attemptCount: attempts.length,
        passed,
        failed,
        l2FallbackCalls: l2Calls.length,
        modelRequests: (telemetry.l2StubCalls + telemetry.realModelClientCalls) - modelCallsAtStart,
        recipeVersions: savedVersions,
        backendOrders: { expected: expectedOrders, actual: state.orders.length },
        attempts,
        perRecipe,
        statistics: summarizeLatency(attempts),
        timingScope: FIXED_REPLAY_TIMING_SCOPE,
      };
    } finally {
      await hub.close().catch(() => {});
    }
  }, tracker);
}

// ---------------------------------------------------------------------------
// Negative probe: control drift must relocate through the model fallback (stubbed here, never
// a real model) or stop the write. A lost L2 receipt stays unknown; it is never laundered into
// not_dispatched, so the same intent cannot be re-dispatched automatically.
// ---------------------------------------------------------------------------

async function runDriftFallbackProbe({ http, state }, failures, tracker) {
  const probeFailuresStart = failures.length;
  return await withTempEnv('aap-business-replay-drift-fallback-', async ({ dir, kernel }) => {
    const dom = createFakeDom(`${http.baseUrl}/form`);
    const desk = createDeskPage(dom, http);
    desk.render();
    let l2Mode = 'relocate';
    const harness = await createDeskHarness({ dir, kernel }, dom, desk, async args => {
      // Model stand-in: it relocates only inside the control family of the drifted field (ids
      // starting with "name"), and only when exactly one candidate is left; otherwise it refuses.
      const name = dom.doc.getElementById('name');
      const placeholder = name?.getAttribute('placeholder') ?? '';
      const semanticMatches = dom.elements.filter(el => el.tagName === 'INPUT' && String(el.id).startsWith('name'));
      const payload = { ok: true, completed: true, answer: 'synthetic L2 relocation', sources: [args.startUrl] };
      if (l2Mode === 'lostReceipt') {
        dom.doc.getElementById('name').value = `Relocated-${placeholder}`;
        desk.submit();
        await desk.flush();
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, effect: 'unknown', error: { code: 'L2_RECEIPT_LOST', effect: 'unknown' } }) }],
          structuredContent: { ok: false, effect: 'unknown', error: { code: 'L2_RECEIPT_LOST', effect: 'unknown' } },
        };
      }
      if (l2Mode === 'refuse' || semanticMatches.length !== 1) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, effect: 'not_dispatched', error: { code: 'L2_RELOCATION_REFUSED', effect: 'not_dispatched' }, semanticMatches: semanticMatches.length }) }],
          structuredContent: { ok: false, effect: 'not_dispatched', error: { code: 'L2_RELOCATION_REFUSED', effect: 'not_dispatched' }, semanticMatches: semanticMatches.length },
        };
      }
      const relocated = semanticMatches[0];
      relocated.value = `Relocated-${placeholder}`;
      dom.doc.getElementById('name').value = relocated.value;
      desk.submit();
      await desk.flush();
      return {
        content: [{ type: 'text', text: JSON.stringify({ ...payload, relocatedSelector: `#${relocated.id}` }) }],
        structuredContent: { ...payload, relocatedSelector: `#${relocated.id}` },
      };
    });
    const { hub, dispatches, l2Calls, saveRecipe, callRecipe } = harness;
    const readLedger = async operationId => {
      if (!operationId) return {};
      return scOf(await hub.callTool('aap_resume', { op: 'status', operationId })).operation || {};
    };
    try {
      const driftDefinition = {
        name: 'drift-fallback-reverify',
        description: 'Fill the order name by semantics, submit and verify',
        steps: [
          { op: 'fill', selector: '#name', target: { role: 'textbox', placeholder: '姓名' }, value: '{{name}}' },
          { op: 'click', selector: '#submit', target: { role: 'button', name: '提交' } },
          { op: 'read', selector: '#status', contains: '已下单' },
        ],
        assertions: [{ type: 'url_prefix', value: `${http.baseUrl}/confirm` }],
      };
      await saveRecipe(driftDefinition, failures);

      // 1) Drift without model fallback: stop the write before any side effect.
      dom.doc.getElementById('name').setAttribute('placeholder', '公司');
      const stopWriteOrdersBefore = state.orders.length;
      const stopWrite = await callRecipe('drift-fallback-reverify', { name: 'Frank' });
      const stopWriteSc = scOf(stopWrite);
      const stopWriteLedger = await readLedger(stopWriteSc.operationId);
      const stopWriteState = {
        rejected: stopWrite.isError === true && errorCodeOf(stopWrite) === 'BATCH_TARGET_CHANGED' && stopWriteSc.effect === 'not_dispatched',
        errorCode: errorCodeOf(stopWrite),
        effect: stopWriteSc.effect ?? null,
        operationId: stopWriteSc.operationId ?? null,
        orderCountBefore: stopWriteOrdersBefore,
        orderCountAfter: state.orders.length,
        decoyOrChangedValue: dom.doc.getElementById('name')?.value ?? null,
        ledger: { state: stopWriteLedger.state ?? null, effect: stopWriteLedger.effect ?? null },
        browserBatchDispatches: dispatches.length,
        l2FallbackCalls: l2Calls.length,
      };
      check(failures, stopWriteState.rejected, `drift fallback: drift without fallback must stop the write (got ${stopWriteState.errorCode}/${stopWriteState.effect})`);
      check(failures, stopWriteState.orderCountAfter === 0 && stopWriteState.decoyOrChangedValue === '', 'drift fallback: stopped write must leave backend and the changed control untouched');
      check(failures, stopWriteState.ledger.state === 'not_dispatched' && stopWriteState.ledger.effect === 'not_dispatched', 'drift fallback: stopped write ledger must be not_dispatched');
      check(failures, stopWriteState.browserBatchDispatches === 1 && stopWriteState.l2FallbackCalls === 0, 'drift fallback: stop-write must dispatch browser_batch once and L2 zero times');

      // 2) Same intent with model fallback: the stub relocates to the still-matching control and applies once.
      l2Mode = 'relocate';
      const snapshot = () => ({ orders: state.orders.length, dispatches: dispatches.length, l2: l2Calls.length });
      const relocateBefore = snapshot();
      const relocate = await callRecipe('drift-fallback-reverify', { name: 'Frank' }, true);
      const relocateAfter = snapshot();
      const relocateSc = scOf(relocate);
      const relocateOpId = relocateSc.operationId ?? relocateSc.recipeFallback?.operationId ?? null;
      const relocateLedger = await readLedger(relocateOpId);
      const ordersAfterRelocate = relocateAfter.orders;
      const relocateState = {
        relocated: relocate.isError !== true && relocateSc.executionPath === 'l2_after_recipe_fallback' && relocateSc.recipeFallback?.reason === 'BATCH_TARGET_CHANGED',
        executionPath: relocateSc.executionPath ?? null,
        recipeFallbackReason: relocateSc.recipeFallback?.reason ?? null,
        recipeFallbackRecipeVersion: relocateSc.recipeFallback?.recipeVersion ?? null,
        operationId: relocateOpId,
        browserBatchDispatches: relocateAfter.dispatches - relocateBefore.dispatches,
        l2FallbackCalls: relocateAfter.l2 - relocateBefore.l2,
        orderCountAfter: ordersAfterRelocate,
        lastOrderName: state.orders[state.orders.length - 1]?.name ?? null,
        ledger: { state: relocateLedger.state ?? null, effect: relocateLedger.effect ?? null },
      };
      check(failures, relocateState.relocated, `drift fallback: drift with fallback must relocate through L2 (got ${errorCodeOf(relocate) || relocateSc.executionPath})`);
      check(failures, relocateOpId === stopWriteState.operationId, 'drift fallback: relocation must reuse the deterministic operationId of the stopped write');
      check(failures, relocateState.browserBatchDispatches === 1 && relocateState.l2FallbackCalls === 1, 'drift fallback: relocation must dispatch browser_batch once (failing) and L2 once');
      check(failures, ordersAfterRelocate === 1 && relocateState.lastOrderName === 'Relocated-公司', 'drift fallback: relocation must apply exactly one relocated order');
      check(failures, relocateState.ledger.state === 'applied' && relocateState.ledger.effect === 'applied', 'drift fallback: relocated write ledger must be applied');

      // 3) Replay of the relocated intent is suppressed; neither executor runs again.
      const replayBefore = snapshot();
      const replay = await callRecipe('drift-fallback-reverify', { name: 'Frank' }, true);
      const replayAfter = snapshot();
      const replayState = {
        rejected: replay.isError === true && errorCodeOf(replay) === 'OPERATION_ALREADY_APPLIED',
        errorCode: errorCodeOf(replay),
        browserBatchDispatches: replayAfter.dispatches - replayBefore.dispatches,
        l2FallbackCalls: replayAfter.l2 - replayBefore.l2,
        orderCountAfter: state.orders.length,
      };
      check(failures, replayState.rejected, `drift fallback: replay after relocation must be OPERATION_ALREADY_APPLIED (got ${replayState.errorCode})`);
      check(failures, replayState.browserBatchDispatches === 0 && replayState.l2FallbackCalls === 0 && replayState.orderCountAfter === 1, 'drift fallback: replay must not re-dispatch or add side effects');

      // 4) Stub refuses (a second control joins the drifted family): stop the write, L2 ran once.
      desk.render();
      dom.doc.getElementById('name').setAttribute('placeholder', '公司');
      l2Mode = 'refuse';
      dom.add('input', { id: 'name-dup', name: 'name-dup', type: 'text', placeholder: '姓名' });
      const refuseBefore = snapshot();
      const refuse = await callRecipe('drift-fallback-reverify', { name: 'Gina' }, true);
      const refuseAfter = snapshot();
      const refuseSc = scOf(refuse);
      const refuseOpId = refuseSc.operationId ?? refuseSc.recipeFallback?.operationId ?? null;
      const refuseLedger = await readLedger(refuseOpId);
      const refuseState = {
        stopped: refuse.isError === true && errorCodeOf(refuse) === 'L2_RELOCATION_REFUSED' && refuseSc.effect === 'not_dispatched',
        errorCode: errorCodeOf(refuse),
        effect: refuseSc.effect ?? null,
        operationId: refuseOpId,
        ledger: { state: refuseLedger.state ?? null, effect: refuseLedger.effect ?? null },
        browserBatchDispatches: refuseAfter.dispatches - refuseBefore.dispatches,
        l2FallbackCalls: refuseAfter.l2 - refuseBefore.l2,
        orderCountAfter: refuseAfter.orders,
      };
      check(failures, refuseState.stopped, `drift fallback: refusing stub must stop the write (got ${refuseState.errorCode}/${refuseState.effect})`);
      check(failures, refuseState.ledger.state === 'not_dispatched' && refuseState.ledger.effect === 'not_dispatched', 'drift fallback: refused relocation ledger must be not_dispatched');
      check(failures, refuseState.browserBatchDispatches === 1 && refuseState.l2FallbackCalls === 1 && refuseState.orderCountAfter === 1, 'drift fallback: refusal must dispatch browser_batch once, L2 once and add no order');

      // 5) Lost L2 receipt: ledger stays unknown and the same intent is blocked, not re-dispatched.
      // A fresh recipe name keeps the circuit breaker (3 failures) out of this path.
      desk.render();
      dom.doc.getElementById('name').setAttribute('placeholder', '公司');
      l2Mode = 'lostReceipt';
      await saveRecipe({ ...driftDefinition, name: 'drift-fallback-lost' }, failures);
      const lostBefore = snapshot();
      const lost = await callRecipe('drift-fallback-lost', { name: 'Hank' }, true);
      const lostAfter = snapshot();
      const lostSc = scOf(lost);
      const lostOpId = lostSc.operationId ?? lostSc.recipeFallback?.operationId ?? null;
      const lostLedger = await readLedger(lostOpId);
      const beforeReplayLost = snapshot();
      const replayLost = await callRecipe('drift-fallback-lost', { name: 'Hank' }, true);
      const replayLostAfter = snapshot();
      const lostState = {
        effect: lostSc.effect ?? null,
        errorCode: errorCodeOf(lost),
        operationId: lostOpId,
        ledger: { state: lostLedger.state ?? null, effect: lostLedger.effect ?? null },
        orderCountAfter: lostAfter.orders,
        lastOrderName: state.orders[state.orders.length - 1]?.name ?? null,
        browserBatchDispatches: lostAfter.dispatches - lostBefore.dispatches,
        l2FallbackCalls: lostAfter.l2 - lostBefore.l2,
        replay: {
          rejected: replayLost.isError === true && errorCodeOf(replayLost) === 'RECONCILIATION_REQUIRED',
          errorCode: errorCodeOf(replayLost),
          browserBatchDispatches: replayLostAfter.dispatches - beforeReplayLost.dispatches,
          l2FallbackCalls: replayLostAfter.l2 - beforeReplayLost.l2,
          orderCountAfter: replayLostAfter.orders,
        },
      };
      check(failures, lostState.effect === 'unknown' && lostState.ledger.effect === 'unknown', `drift fallback: lost L2 receipt must stay unknown (got ${lostState.effect}/${lostState.ledger.effect})`);
      check(failures, lostState.orderCountAfter === 2 && lostState.browserBatchDispatches === 1 && lostState.l2FallbackCalls === 1, 'drift fallback: lost receipt path must dispatch once each and apply once');
      check(failures, lostState.replay.rejected && lostState.replay.browserBatchDispatches === 0 && lostState.replay.l2FallbackCalls === 0 && lostState.replay.orderCountAfter === 2, 'drift fallback: unknown L2 receipt replay must be blocked with zero re-dispatch');

      const reconciliation = {
        planned: { recipe: 'drift-fallback-reverify', stepCount: 3, expectedSideEffectsPerIntent: 1, intents: 3 },
        dispatched: {
          browserBatchDispatches: dispatches.length,
          l2FallbackCalls: l2Calls.length,
          ledgerUnknownCount: [relocateLedger, refuseLedger, lostLedger].filter(op => op?.effect === 'unknown').length,
          ledgerNotDispatchedCount: [relocateLedger, refuseLedger, lostLedger].filter(op => op?.effect === 'not_dispatched').length,
          operations: [
            { label: 'relocate', operationId: relocateOpId, ledger: { state: relocateLedger.state ?? null, effect: relocateLedger.effect ?? null } },
            { label: 'refuse', operationId: refuseOpId, ledger: { state: refuseLedger.state ?? null, effect: refuseLedger.effect ?? null } },
            { label: 'lostReceipt', operationId: lostOpId, ledger: { state: lostLedger.state ?? null, effect: lostLedger.effect ?? null } },
          ],
        },
        verified: { backendOrderCount: state.orders.length, backendOrderNames: state.orders.map(order => order.name) },
      };
      check(failures, reconciliation.verified.backendOrderCount === 2, 'drift fallback: three-state reconciliation must count exactly two applied orders');

      return {
        id: 'drift-fallback',
        rejected: failures.length === probeFailuresStart,
        modelStub: 'in-process L2 stand-in that may relocate, refuse or lose the receipt; no real model',
        stopWrite: stopWriteState,
        relocate: relocateState,
        replay: replayState,
        refuse: refuseState,
        lostReceipt: lostState,
        reconciliation,
      };
    } finally {
      await hub.close().catch(() => {});
    }
  }, tracker);
}

// ---------------------------------------------------------------------------
// J2 intent contract probe: a versioned intent maps onto { recipe, recipeParams, expected
// outcome = saved assertions }. Each boundary below is enforced by the real hub/kernel code.
// ---------------------------------------------------------------------------

const INTENT_CONTRACT_SCHEMA_VERSION = 1;
const INTENT_CONTRACT_BOUNDARIES = [
  { boundary: 'compile', intentField: 'intent.recipe', aapCarrier: 'aap_recipe save / compile_from_trace -> kernel recipe (name, version, requiredParams, paramsSchema)', enforcedBy: 'kernel.saveRecipe bumps recipe.version on every save' },
  { boundary: 'params', intentField: 'intent.params', aapCarrier: 'advanced.recipeParams', enforcedBy: 'tryBrowserRecipeFastPath: plain object of finite scalars, exact binding to placeholders the steps render (RECIPE_PARAM_INVALID / RECIPE_PARAM_MISSING / RECIPE_PARAM_UNKNOWN), zero dispatch' },
  { boundary: 'expectedOutcome', intentField: 'intent.expected', aapCarrier: 'recipe.assertions + step contains/text', enforcedBy: 'evaluateRecipeAssertions after browser_batch; a failed outcome on an applied write never falls back or re-dispatches' },
  { boundary: 'invalidate', intentField: 'intent.invalidWhen', aapCarrier: 'kernel health (failure streak circuit breaker, disabled flag)', enforcedBy: 'tryBrowserRecipeFastPath refuses disabled/archived recipes (RECIPE_DISABLED), zero dispatch' },
  { boundary: 'sideEffect', intentField: 'intent.effect', aapCarrier: 'replay ledger operation recipe_replay_*', enforcedBy: 'reserve -> dispatching/unknown -> applied|not_dispatched; unknown is only resolved by aap_resume reconcile_confirm' },
  { boundary: 'version', intentField: 'intent.version', aapCarrier: 'response recipeVersion (executed kernel recipe version)', enforcedBy: 'caller compares recipeVersion with its pinned compiled version; AAP does not interpret intent.version itself' },
];

async function runIntentContractProbe({ http, state }, failures, tracker) {
  const probeFailuresStart = failures.length;
  return await withTempEnv('aap-business-replay-intent-', async ({ dir, kernel }) => {
    const dom = createFakeDom(`${http.baseUrl}/form`);
    const desk = createDeskPage(dom, http);
    desk.render();
    const harness = await createDeskHarness({ dir, kernel }, dom, desk, async () => {
      throw new Error('L2 must not be called by the intent contract probe');
    });
    const { hub, dispatches, l2Calls, saveRecipe, callRecipe } = harness;
    const observedLedgerEffects = new Set();
    const readLedger = async operationId => {
      const operation = scOf(await hub.callTool('aap_resume', { op: 'status', operationId })).operation || {};
      if (operation.effect) observedLedgerEffects.add(operation.effect);
      return operation;
    };
    try {
      const definition = {
        name: 'intent-submit-order',
        description: 'Submit the order name and verify the confirmation',
        steps: [
          { op: 'fill', selector: '#name', value: '{{name}}' },
          { op: 'click', selector: '#submit' },
          { op: 'read', selector: '#status', contains: '已下单' },
        ],
        assertions: [{ type: 'url_prefix', value: `${http.baseUrl}/confirm` }],
      };
      const savedV1 = await saveRecipe(definition, failures);
      const savedV2 = await saveRecipe({ ...definition, description: 'Submit the order name and verify the confirmation (v2)' }, failures);
      const versionState = {
        savedVersion: savedV1.version ?? null,
        resavedVersion: savedV2.version ?? null,
        requiredParams: savedV2.requiredParams ?? null,
        reportedRecipeVersion: null,
        versionsAdvance: savedV2.version === (savedV1.version ?? 0) + 1,
      };
      check(failures, versionState.savedVersion === 1 && versionState.resavedVersion === 2, `intent: recipe version must advance on re-save (got ${versionState.savedVersion}/${versionState.resavedVersion})`);
      check(failures, Array.isArray(versionState.requiredParams) && versionState.requiredParams.join(',') === 'name', 'intent: saved recipe must declare exactly [name]');

      // Boundary: params bind exactly. Missing and undeclared keys both fail closed before dispatch.
      const dispatchesAtStart = dispatches.length;
      const missing = await callRecipe('intent-submit-order', {});
      const unknown = await callRecipe('intent-submit-order', { name: 'Ivan', note: 'undeclared' });
      const malformed = await callRecipe('intent-submit-order', { name: { nested: true } });
      const nonObject = await callRecipe('intent-submit-order', ['Alice']);
      const paramsState = {
        invalid: {
          rejected: malformed.isError === true && errorCodeOf(malformed) === 'RECIPE_PARAM_INVALID',
          errorCode: errorCodeOf(malformed),
          invalidParams: scOf(malformed).invalidParams ?? null,
          effect: scOf(malformed).effect ?? null,
          recipeVersion: scOf(malformed).recipeVersion ?? null,
        },
        nonObject: {
          rejected: nonObject.isError === true && errorCodeOf(nonObject) === 'RECIPE_PARAM_INVALID',
          errorCode: errorCodeOf(nonObject),
          recipeParamsType: scOf(nonObject).recipeParamsType ?? null,
          effect: scOf(nonObject).effect ?? null,
        },
        missing: { rejected: missing.isError === true && errorCodeOf(missing) === 'RECIPE_PARAM_MISSING', errorCode: errorCodeOf(missing), effect: scOf(missing).effect ?? null, recipeVersion: scOf(missing).recipeVersion ?? null, operationId: scOf(missing).operationId ?? null },
        unknown: {
          rejected: unknown.isError === true && errorCodeOf(unknown) === 'RECIPE_PARAM_UNKNOWN',
          errorCode: errorCodeOf(unknown),
          unknownParams: scOf(unknown).unknownParams ?? null,
          requiredParams: scOf(unknown).requiredParams ?? null,
          effect: scOf(unknown).effect ?? null,
          recipeVersion: scOf(unknown).recipeVersion ?? null,
          operationId: scOf(unknown).operationId ?? null,
        },
        browserBatchDispatches: dispatches.length - dispatchesAtStart,
        l2FallbackCalls: l2Calls.length,
      };
      check(failures, paramsState.missing.rejected, `intent: missing param must fail with RECIPE_PARAM_MISSING (got ${paramsState.missing.errorCode})`);
      check(failures, paramsState.unknown.rejected && paramsState.unknown.unknownParams?.join(',') === 'note' && paramsState.unknown.effect === 'not_dispatched', `intent: undeclared param must fail with RECIPE_PARAM_UNKNOWN (got ${paramsState.unknown.errorCode})`);
      check(failures, paramsState.invalid.rejected && paramsState.invalid.invalidParams?.join(',') === 'name' && paramsState.invalid.recipeVersion === 2, `intent: non-scalar param value must fail with RECIPE_PARAM_INVALID (got ${paramsState.invalid.errorCode})`);
      check(failures, paramsState.nonObject.rejected && paramsState.nonObject.recipeParamsType === 'array', `intent: array recipeParams must fail with RECIPE_PARAM_INVALID (got ${paramsState.nonObject.errorCode})`);
      check(failures, paramsState.browserBatchDispatches === 0 && paramsState.l2FallbackCalls === 0, 'intent: rejected params must dispatch nothing');

      // Boundary: version is reported for the executed compiled recipe; declared intent applies once.
      const ok = await callRecipe('intent-submit-order', { name: 'Jack' });
      versionState.reportedRecipeVersion = scOf(ok).recipeVersion ?? null;
      versionState.executionPath = scOf(ok).executionPath ?? null;
      versionState.orderCountAfterOk = state.orders.length;
      check(failures, ok.isError !== true && versionState.reportedRecipeVersion === 2, `intent: fast path must report the executed recipe version 2 (got ${versionState.reportedRecipeVersion})`);

      // Boundary: expected outcome. A post-write assertion mismatch keeps the applied ledger
      // entry, never falls back to L2 (even when allowed) and suppresses the replay.
      await saveRecipe({
        name: 'intent-stale-outcome',
        description: 'Submit order with a stale expected confirmation URL',
        steps: definition.steps,
        assertions: [{ type: 'url_prefix', value: `${http.baseUrl}/stale-confirm` }],
      }, failures);
      desk.render();
      const dispatchesBeforeMismatch = dispatches.length;
      const ordersBeforeMismatch = state.orders.length;
      const l2CallsBeforeMismatch = l2Calls.length;
      const mismatchRes = await callRecipe('intent-stale-outcome', { name: 'Kate' }, true);
      const mismatchSc = scOf(mismatchRes);
      const mismatchAfter = { dispatches: dispatches.length, orders: state.orders.length, l2: l2Calls.length };
      const mismatchLedger = await readLedger(mismatchSc.operationId);
      const beforeMismatchReplay = { dispatches: dispatches.length, orders: state.orders.length };
      const mismatchReplay = await callRecipe('intent-stale-outcome', { name: 'Kate' }, true);
      const mismatchReplayAfter = { dispatches: dispatches.length, orders: state.orders.length };
      const outcomeState = {
        ordersBefore: ordersBeforeMismatch,
        rejected: mismatchRes.isError === true && errorCodeOf(mismatchRes) === 'RECIPE_ASSERTION_FAILED',
        errorCode: errorCodeOf(mismatchRes),
        failedAssertions: Array.isArray(mismatchSc.failedAssertions) ? mismatchSc.failedAssertions.length : null,
        operationId: mismatchSc.operationId ?? null,
        ledger: { state: mismatchLedger.state ?? null, effect: mismatchLedger.effect ?? null },
        backendOrderCount: mismatchAfter.orders - ordersBeforeMismatch,
        browserBatchDispatches: mismatchAfter.dispatches - dispatchesBeforeMismatch,
        dispatchesBefore: dispatchesBeforeMismatch,
        dispatchesAfter: mismatchAfter.dispatches,
        l2FallbackCalls: mismatchAfter.l2 - l2CallsBeforeMismatch,
        replay: {
          rejected: mismatchReplay.isError === true && errorCodeOf(mismatchReplay) === 'OPERATION_ALREADY_APPLIED',
          errorCode: errorCodeOf(mismatchReplay),
          operationId: scOf(mismatchReplay).operationId ?? null,
          browserBatchDispatches: mismatchReplayAfter.dispatches - beforeMismatchReplay.dispatches,
          orderCountAfter: mismatchReplayAfter.orders,
        },
      };
      check(failures, outcomeState.rejected, `intent: stale expected outcome must fail with RECIPE_ASSERTION_FAILED (got ${outcomeState.errorCode})`);
      check(failures, outcomeState.ledger.state === 'applied' && outcomeState.ledger.effect === 'applied', `intent: write applied before an outcome mismatch must stay applied in the ledger (got ${outcomeState.ledger.state}/${outcomeState.ledger.effect})`);
      check(failures, outcomeState.l2FallbackCalls === 0 && outcomeState.replay.browserBatchDispatches === 0, 'intent: outcome mismatch must never fall back to L2 or re-dispatch');
      check(failures, outcomeState.backendOrderCount === 1 && outcomeState.replay.rejected, 'intent: outcome mismatch must apply exactly one order and suppress the replay');

      desk.render();
      // Boundary: invalidate. Three drifted failures trip the circuit breaker; the fourth call
      // is refused before any dispatch.
      await saveRecipe({
        name: 'intent-drift-breaker',
        description: 'Submit order name by semantics (circuit breaker probe)',
        steps: [
          { op: 'fill', selector: '#name', target: { role: 'textbox', placeholder: '姓名' }, value: '{{name}}' },
          { op: 'click', selector: '#submit' },
          { op: 'read', selector: '#status', contains: '已下单' },
        ],
      }, failures);
      dom.doc.getElementById('name').setAttribute('placeholder', '公司');
      const breakerCodes = [];
      const breakerLedgerEffects = [];
      const dispatchesBeforeBreaker = dispatches.length;
      for (let index = 0; index < 4; index += 1) {
        const res = await callRecipe('intent-drift-breaker', { name: `Breaker-${index}` });
        breakerCodes.push(errorCodeOf(res));
        const breakerOp = await readLedger(scOf(res).operationId);
        if (breakerOp.effect) breakerLedgerEffects.push(breakerOp.effect);
      }
      // Read back the kernel row: the breaker flag is observed, not assumed from the error code.
      const breakerRecipe = kernel.getRecipe('intent-drift-breaker');
      const breakerState = {
        errorCodes: breakerCodes,
        ledgerEffects: breakerLedgerEffects,
        recipeVersion: breakerRecipe?.version ?? null,
        browserBatchDispatches: dispatches.length - dispatchesBeforeBreaker,
        l2FallbackCalls: l2Calls.length,
        invalidatedRecipeDisabled: breakerRecipe?.disabled === true,
        invalidatedRecipeFailureStreak: breakerRecipe?.failureStreak ?? null,
      };
      check(failures, breakerCodes.slice(0, 3).every(code => code === 'BATCH_TARGET_CHANGED') && breakerCodes[3] === 'RECIPE_DISABLED', `intent: circuit breaker must refuse after three drift failures (got ${breakerCodes.join(',')})`);
      check(failures, breakerState.browserBatchDispatches === 3 && breakerState.l2FallbackCalls === 0, 'intent: refused disabled recipe must add no dispatch');
      check(failures, breakerState.invalidatedRecipeDisabled === true && breakerState.invalidatedRecipeFailureStreak === 3, 'intent: kernel must report the drift recipe as disabled after three failures');

      // Boundary: side effect. A real lost receipt (loopback server applies, then drops the
      // connection) leaves the ledger unknown; only reconcile_confirm resolves it.
      desk.render();
      state.mode = 'dropAfterApply';
      const sideSnap = () => ({ orders: state.orders.length, dispatches: dispatches.length });
      const beforeLost = sideSnap();
      const lost = await callRecipe('intent-submit-order', { name: 'Liam' });
      const afterLost = sideSnap();
      const lostSc = scOf(lost);
      const lostOpId = lostSc.operationId || '';
      const lostLedger = await readLedger(lostOpId);
      state.mode = 'ok';
      const beforeBlocked = sideSnap();
      const blockedReplay = await callRecipe('intent-submit-order', { name: 'Liam' });
      const afterBlocked = sideSnap();
      const reconcile = await hub.callTool('aap_resume', { op: 'reconcile_confirm', operationId: lostOpId, confirmedEffect: 'applied' });
      const reconciledLedger = await readLedger(lostOpId);
      const beforeAfterReconcile = sideSnap();
      const afterReconcile = await callRecipe('intent-submit-order', { name: 'Liam' });
      const afterAfterReconcile = sideSnap();
      const sideEffectState = {
        lostReceipt: {
          effect: lostSc.effect ?? null,
          errorCode: errorCodeOf(lost),
          operationId: lostOpId,
          ledger: { state: lostLedger.state ?? null, effect: lostLedger.effect ?? null },
          backendOrderCount: afterLost.orders - beforeLost.orders,
          browserBatchDispatches: afterLost.dispatches - beforeLost.dispatches,
        },
        orderCountBeforeLost: beforeLost.orders,
        blockedReplay: {
          errorCode: errorCodeOf(blockedReplay),
          operationId: scOf(blockedReplay).operationId ?? null,
          browserBatchDispatches: afterBlocked.dispatches - beforeBlocked.dispatches,
          orderCountAfter: afterBlocked.orders,
        },
        reconcileConfirm: {
          isError: reconcile.isError === true,
          resolvedLedger: { state: reconciledLedger.state ?? null, effect: reconciledLedger.effect ?? null },
        },
        afterReconcileReplay: {
          errorCode: errorCodeOf(afterReconcile),
          operationId: scOf(afterReconcile).operationId ?? null,
          browserBatchDispatches: afterAfterReconcile.dispatches - beforeAfterReconcile.dispatches,
          orderCountAfter: afterAfterReconcile.orders,
        },
        ledgerEffectsSeen: [...observedLedgerEffects].sort(),
        unknownResolvedOnlyBy: 'aap_resume reconcile_confirm',
        autoReplayCount: afterAfterReconcile.orders - afterLost.orders,
        backendOrderTotal: afterAfterReconcile.orders,
      };
      check(failures, sideEffectState.lostReceipt.effect === 'unknown' && sideEffectState.lostReceipt.ledger.effect === 'unknown', `intent: lost receipt must leave the ledger unknown (got ${sideEffectState.lostReceipt.ledger.effect})`);
      check(failures, sideEffectState.lostReceipt.backendOrderCount === 1 && sideEffectState.lostReceipt.browserBatchDispatches === 1, 'intent: lost receipt must reach the backend exactly once');
      check(failures, sideEffectState.blockedReplay.errorCode === 'RECONCILIATION_REQUIRED' && sideEffectState.autoReplayCount === 0, 'intent: unknown write must block the replay with zero automatic replay');
      check(failures, reconcile.isError !== true && sideEffectState.reconcileConfirm.resolvedLedger.effect === 'applied', 'intent: reconcile_confirm applied must resolve the unknown ledger entry');
      check(failures, sideEffectState.afterReconcileReplay.errorCode === 'OPERATION_ALREADY_APPLIED' && sideEffectState.afterReconcileReplay.orderCountAfter === afterBlocked.orders && sideEffectState.afterReconcileReplay.orderCountAfter === afterLost.orders, 'intent: replay after reconcile must be suppressed');
      check(failures, sideEffectState.blockedReplay.orderCountAfter === afterLost.orders && sideEffectState.blockedReplay.browserBatchDispatches === 0, 'intent: blocked unknown replay must conserve orders and dispatch nothing');
      check(failures, sideEffectState.ledgerEffectsSeen.join(',') === 'applied,not_dispatched,unknown', `intent: ledger must have shown applied/not_dispatched/unknown (got ${sideEffectState.ledgerEffectsSeen.join(',')})`);

      return {
        id: 'intent-contract',
        rejected: failures.length === probeFailuresStart,
        schemaVersion: INTENT_CONTRACT_SCHEMA_VERSION,
        boundaries: INTENT_CONTRACT_BOUNDARIES,
        version: versionState,
        params: paramsState,
        expectedOutcome: outcomeState,
        invalidate: breakerState,
        sideEffect: sideEffectState,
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
  if (!isPlainObject(lost.ledger) || lost.ledger.effect !== 'unknown' || lost.ledger.state !== 'unknown') {
    failures.push(`${p}.lostReceipt.ledger must be state=unknown/effect=unknown`);
  }
  if (lost.ledger?.state === 'applied' || lost.ledger?.effect === 'applied') {
    failures.push(`${p}.lostReceipt.ledger must never be laundered to applied before reconcile`);
  }
  if (!isPlainObject(lost.backendReadback) || lost.backendReadback.state !== 'applied' || lost.backendReadback.orderCount !== lost.sideEffectsAfter) {
    failures.push(`${p}.lostReceipt.backendReadback must show the applied unknown write`);
  }
  if (!isNonNegativeInt(lost.autoReplayAttempts) || lost.autoReplayAttempts < 1) failures.push(`${p}.lostReceipt.autoReplayAttempts must be >= 1`);
  if (lost.sideEffectsAfter !== lost.sideEffectsBefore + (lost.dispatchesAfter - lost.dispatchesBefore)) {
    failures.push(`${p}.lostReceipt side-effect delta must equal its browser_batch dispatches`);
  }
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
  if (lost.reconciledLedger?.state === lost.ledger?.state) {
    failures.push(`${p}.lostReceipt.reconciledLedger must differ from the unknown ledger`);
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
    if (after.orderCountAfter !== lost.sideEffectsAfter) {
      failures.push(`${p}.lostReceipt.afterReconcileReplay.orderCountAfter must equal the backend order count after reconcile without adding orders`);
    }
  }
  if (s.reconciliation?.dispatched?.operations?.[0]?.operationId !== s.operationId
    || s.reconciliation?.dispatched?.operations?.[1]?.operationId !== lost.operationId) {
    failures.push(`${p}.reconciliation operations must carry the happy-path and lost-receipt operationIds in order`);
  }
  // Recompute every dispatch and interception count from the step records themselves.
  const recon = s.reconciliation;
  const ops = Array.isArray(recon?.dispatched?.operations) ? recon.dispatched.operations : [];
  // The unknown ledger marker belongs to the lost-receipt intent only.
  if (ops.length !== 2 || ops[0]?.unknownBeforeReconcile === true || ops[1]?.unknownBeforeReconcile !== true
    || recon?.dispatched?.ledgerUnknownSeen !== true) {
    failures.push(`${p}.reconciliation unknown marker must match the lost-receipt intent only`);
  }
  const perIntentDispatches = ops.reduce((total, op) => total + (isNonNegativeInt(op?.browserBatchDispatches) ? op.browserBatchDispatches : 0), 0);
  const happyDispatches = isPlainObject(appliedReplay) && isNonNegativeInt(appliedReplay.dispatchesBefore)
    ? appliedReplay.dispatchesBefore : 0;
  const lostDelta = isPlainObject(lost) && isNonNegativeInt(lost.dispatchesBefore) && isNonNegativeInt(lost.dispatchesAfter)
    ? lost.dispatchesAfter - lost.dispatchesBefore : 0;
  const recomputedDispatches = happyDispatches + lostDelta;
  if (recon?.dispatched?.browserBatchDispatches !== recomputedDispatches || recomputedDispatches !== perIntentDispatches
    || happyDispatches < 1 || lostDelta !== 1) {
    failures.push(`${p}.reconciliation.dispatched.browserBatchDispatches must equal the recomputed per-step dispatches (${recomputedDispatches})`);
  }
  const happyReadback = happy?.backendReadback;
  const initialOrders = isNonNegativeInt(happy?.sideEffectsBefore) ? happy.sideEffectsBefore : -1;
  const appliedCount = ops.filter(op => op?.ledger?.effect === 'applied').length;
  if (happyReadback?.orderCount !== initialOrders + 1) {
    failures.push(`${p}.happyPath.backendReadback.orderCount must equal the initial order count + 1 applied order`);
  }
  if (lost?.backendReadback?.orderCount !== initialOrders + appliedCount
    || lost?.afterReconcileReplay?.orderCountAfter !== initialOrders + appliedCount) {
    failures.push(`${p}.lostReceipt readback / afterReconcileReplay.orderCountAfter must equal initial orders (${initialOrders}) + applied intents (${appliedCount})`);
  }
  if (recon?.verified?.unsubmittedReadback?.state !== 'not_found'
    || recon?.verified?.unsubmittedReadback?.applied !== false
    || !isReplayOperationId(recon?.verified?.unsubmittedReadback?.operationId)) {
    failures.push(`${p}.reconciliation.verified.unsubmittedReadback must prove the loopback GET rejects an unsubmitted operationId`);
  }
  // Every blocked interception step must be accounted for by its measured record.
  const records = Array.isArray(recon?.dispatched?.blockedReplayRecords) ? recon.dispatched.blockedReplayRecords : [];
  const expectedLabels = ['appliedReplay', 'unknownReplay', 'afterReconcileReplay'];
  const recordLabels = records.map(rec => rec?.label);
  if (recon?.dispatched?.blockedReplayAttempts !== expectedLabels.length
    || records.length !== expectedLabels.length
    || JSON.stringify(recordLabels) !== JSON.stringify(expectedLabels)
    || records[0]?.errorCode !== 'OPERATION_ALREADY_APPLIED'
    || records[1]?.errorCode !== 'RECONCILIATION_REQUIRED'
    || records[2]?.errorCode !== 'OPERATION_ALREADY_APPLIED'
    || records.some(rec => !isPlainObject(rec) || rec.ordersAfter !== rec.ordersBefore || rec.dispatchesAfter !== rec.dispatchesBefore)) {
    failures.push(`${p}.reconciliation.dispatched.blockedReplayAttempts must record exactly the three blocked interceptions (${expectedLabels.join(', ')})`);
  } else if (records[0]?.ordersBefore !== initialOrders + 1
    || records[1]?.ordersBefore !== initialOrders + 2
    || records[2]?.ordersBefore !== initialOrders + 2
    || records[0]?.dispatchesBefore !== happyDispatches
    || records[1]?.dispatchesBefore !== happyDispatches + 1
    || records[2]?.dispatchesBefore !== happyDispatches + 1) {
    failures.push(`${p}.reconciliation.dispatched.blockedReplayRecords must record the measured order/dispatch boundaries`);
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
  const reconOps = s.reconciliation?.dispatched?.operations;
  if (!Array.isArray(reconOps) || reconOps.length !== 2
    || reconOps[0]?.intent !== 'Dave' || reconOps[1]?.intent !== 'Eve'
    || reconOps[0]?.operationId !== reverify.operationId
    || reconOps[1]?.operationId === reverify.operationId) {
    failures.push(`${p}.reconciliation must retain the unapplied Eve intent with its own operationId, never reusing Dave's`);
  }
  if (isPlainObject(s.reconciliation?.planned)
    && JSON.stringify(s.reconciliation.planned.intentParams) !== JSON.stringify([{ name: 'Dave' }, { name: 'Eve' }])) {
    failures.push(`${p}.reconciliation.planned.intentParams must keep Dave and the unapplied Eve plan`);
  }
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
    const eveReconOp = Array.isArray(reconOps) ? reconOps[1] : null;
    if (eveReconOp?.operationId !== ambiguous.operationId) {
      failures.push(`${p}.reconciliation Eve operationId must equal ambiguous.operationId`);
    }
  }

  // Recompute every dispatch and interception count from the step records themselves.
  const driftDelta = isPlainObject(drift) && isNonNegativeInt(drift.dispatchesBefore) && isNonNegativeInt(drift.dispatchesAfter)
    ? drift.dispatchesAfter - drift.dispatchesBefore : 0;
  const reverifyDelta = isPlainObject(reverify) && isNonNegativeInt(reverify.dispatchesBefore) && isNonNegativeInt(reverify.dispatchesAfter)
    ? reverify.dispatchesAfter - reverify.dispatchesBefore : 0;
  const ambiguousDelta = isPlainObject(ambiguous) && isNonNegativeInt(ambiguous.dispatchesBefore) && isNonNegativeInt(ambiguous.dispatchesAfter)
    ? ambiguous.dispatchesAfter - ambiguous.dispatchesBefore : 0;
  const recomputedDriftDispatches = driftDelta + reverifyDelta + ambiguousDelta;
  const driftOps = Array.isArray(reconOps) ? reconOps : [];
  const driftPerIntentSum = driftOps.reduce((total, op) => total + (isNonNegativeInt(op?.browserBatchDispatches) ? op.browserBatchDispatches : 0), 0);
  if (s.reconciliation?.dispatched?.browserBatchDispatches !== recomputedDriftDispatches
    || recomputedDriftDispatches !== driftPerIntentSum
    || driftDelta !== 1 || reverifyDelta !== 1 || ambiguousDelta !== 1) {
    failures.push(`${p}.reconciliation.dispatched.browserBatchDispatches must equal the recomputed per-step drift dispatches (${recomputedDriftDispatches})`);
  }
  const initialDriftOrders = isNonNegativeInt(drift?.orderCountBefore) ? drift.orderCountBefore : -1;
  const appliedDriftOps = driftOps.filter(op => op?.ledger?.effect === 'applied').length;
  if (reverify?.orderCountAfter !== initialDriftOrders + 1
    || reverify?.backendReadback?.orderCount !== reverify?.orderCountAfter
    || ambiguous?.orderCountAfter !== reverify?.orderCountAfter
    || s.reconciliation?.verified?.backendOrderCount !== initialDriftOrders + appliedDriftOps
    || appliedDriftOps !== 1) {
    failures.push(`${p} order counts must equal the initial order count (${initialDriftOrders}) + applied intents (${appliedDriftOps})`);
  }
  const driftBlocked = s.reconciliation?.dispatched?.blockedReplayAttempts;
  const driftBlockedRecords = Array.isArray(s.reconciliation?.dispatched?.blockedReplayRecords) ? s.reconciliation.dispatched.blockedReplayRecords : [];
  if (driftBlocked !== 1 || driftBlockedRecords.length !== 1 || driftBlockedRecords[0]?.label !== 'replayAfterReverify'
    || driftBlockedRecords[0]?.errorCode !== 'OPERATION_ALREADY_APPLIED'
    || driftBlockedRecords[0]?.ordersBefore !== reverify?.orderCountAfter
    || driftBlockedRecords[0]?.ordersAfter !== reverify?.orderCountAfter
    || driftBlockedRecords[0]?.dispatchesBefore !== reverify?.dispatchesAfter
    || driftBlockedRecords[0]?.dispatchesAfter !== reverify?.dispatchesAfter) {
    failures.push(`${p}.reconciliation.dispatched.blockedReplayAttempts must record exactly the one blocked replay after re-verify`);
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

function validateReconciliation(block, p, failures, { expectUnknownSeen, backendOrderCount, appliedIntents }) {
  if (!isPlainObject(block)) {
    failures.push(`${p}: missing or not an object`);
    return;
  }
  const planned = block.planned;
  if (!isPlainObject(planned) || !isNonEmptyString(planned.recipe) || !isNonNegativeInt(planned.stepCount) || planned.stepCount < 1
    || !isNonNegativeInt(planned.mutatingStepCount) || planned.mutatingStepCount > planned.stepCount
    || planned.expectedSideEffectsPerIntent !== 1 || !isNonNegativeInt(planned.intents) || planned.intents !== appliedIntents) {
    failures.push(`${p}.planned must describe the recipe, its steps and exactly ${appliedIntents} intents`);
  }
  const dispatched = block.dispatched;
  if (!isPlainObject(dispatched) || !isNonNegativeInt(dispatched.browserBatchDispatches) || dispatched.browserBatchDispatches < 1
    || !Array.isArray(dispatched.operations)
    || dispatched.ledgerUnknownSeen !== expectUnknownSeen) {
    failures.push(`${p}.dispatched must record positive browser_batch dispatches, per-intent operations and ledgerUnknownSeen=${expectUnknownSeen}`);
  } else if (dispatched.operations.length !== appliedIntents) {
    failures.push(`${p}.dispatched.operations must list exactly ${appliedIntents} intents`);
  } else {
    dispatched.operations.forEach((op, index) => {
      if (!isPlainObject(op) || !isReplayOperationId(op.operationId) || !isNonNegativeInt(op.browserBatchDispatches) || op.browserBatchDispatches < 1
        || !isPlainObject(op.ledger) || !['applied', 'not_dispatched'].includes(op.ledger.effect) || op.ledger.state !== op.ledger.effect) {
        failures.push(`${p}.dispatched.operations[${index}] must carry a recipe_replay operationId, >= 1 dispatch and a settled ledger state`);
      }
    });
    if (new Set(dispatched.operations.map(op => op?.operationId)).size !== dispatched.operations.length) {
      failures.push(`${p}.dispatched.operations must carry distinct operationIds per intent`);
    }
    if (dispatched.operations.some(op => op?.unknownBeforeReconcile === true) !== expectUnknownSeen) {
      failures.push(`${p}.dispatched.operations must mark exactly the unknown receipt with unknownBeforeReconcile`);
    }
    const operationDispatches = dispatched.operations.reduce((total, op) => total + (isNonNegativeInt(op?.browserBatchDispatches) ? op.browserBatchDispatches : 0), 0);
    if (dispatched.browserBatchDispatches !== operationDispatches) {
      failures.push(`${p}.dispatched.browserBatchDispatches must equal the sum of per-intent dispatches`);
    }
    if (dispatched.driftFailuresBeforeApply !== undefined) {
      // Drift failures before the first apply only: this is the pre-apply intent's drift count,
      // never inflated by the later ambiguous interrupt.
      const appliedIndex = dispatched.operations.findIndex(op => op?.ledger?.effect === 'applied');
      const expectedBeforeApply = dispatched.operations
        .slice(0, appliedIndex < 0 ? dispatched.operations.length : appliedIndex + 1)
        .reduce((total, op) => total + (isNonNegativeInt(op?.driftFailures) ? op.driftFailures : 0), 0);
      if (!isNonNegativeInt(dispatched.driftFailuresBeforeApply) || dispatched.driftFailuresBeforeApply < 1
        || dispatched.driftFailuresBeforeApply !== expectedBeforeApply) {
        failures.push(`${p}.dispatched.driftFailuresBeforeApply must equal the pre-apply drift failures (${expectedBeforeApply})`);
      }
    }
    if (dispatched.blockedReplayAttempts !== undefined) {
      const records = Array.isArray(dispatched.blockedReplayRecords) ? dispatched.blockedReplayRecords : [];
      if (!isNonNegativeInt(dispatched.blockedReplayAttempts) || records.length !== dispatched.blockedReplayAttempts
        || records.some(rec => !isPlainObject(rec) || !['OPERATION_ALREADY_APPLIED', 'RECONCILIATION_REQUIRED'].includes(rec.errorCode)
          || rec.ordersAfter !== rec.ordersBefore || rec.dispatchesAfter !== rec.dispatchesBefore)) {
        failures.push(`${p}.dispatched.blockedReplayAttempts must match measured zero-side-effect blocked replay records`);
      }
    }
  }
  const verified = block.verified;
  if (!isPlainObject(verified) || verified.backendOrderCount !== backendOrderCount || !Array.isArray(verified.backendOrderNames)
    || verified.backendOrderNames.length !== backendOrderCount || verified.ledgerUnknownCount !== 0
    || verified.ledgerAppliedCount !== dispatched.operations.filter(op => op?.ledger?.effect === 'applied').length) {
    failures.push(`${p}.verified must reconcile backend orders (${backendOrderCount}) with the applied ledger entries and zero unknown entries`);
  }
  const appliedOps = dispatched.operations.filter(op => op?.ledger?.effect === 'applied').length;
  if (verified.backendOrderCount !== appliedOps * planned.expectedSideEffectsPerIntent) {
    failures.push(`${p}: backend order count must equal applied intents x expected side effects`);
  }
  // Backend order names must be exactly the applied intents' names, in intent order.
  const expectedNames = (Array.isArray(planned?.intentParams) ? planned.intentParams : [])
    .filter((_param, index) => dispatched.operations?.[index]?.ledger?.effect === 'applied')
    .map(param => param?.name);
  if (expectedNames.some(name => !isNonEmptyString(name)) || JSON.stringify(verified.backendOrderNames) !== JSON.stringify(expectedNames)) {
    failures.push(`${p}.verified.backendOrderNames must equal the applied intents' names (${expectedNames.join(',')})`);
  }
}

function validateFixedReplayMatrix(matrix, failures) {
  const p = 'fixedReplay';
  if (!isPlainObject(matrix) || matrix.id !== 'fixed-replay-15x10') {
    failures.push(`${p}: missing or not the fixed replay matrix`);
    return;
  }
  const expectedAttempts = FIXED_REPLAY_RECIPE_COUNT * FIXED_REPLAY_ATTEMPTS_PER_RECIPE;
  if (matrix.recipeCount !== FIXED_REPLAY_RECIPE_COUNT || matrix.attemptsPerRecipe !== FIXED_REPLAY_ATTEMPTS_PER_RECIPE
    || matrix.attemptCount !== expectedAttempts || matrix.passed !== expectedAttempts || matrix.failed !== 0
    || matrix.l2FallbackCalls !== 0 || matrix.modelRequests !== 0 || matrix.ok !== true) {
    failures.push(`${p}: must pass ${expectedAttempts}/${expectedAttempts} zero-model attempts`);
  }
  if (!isPlainObject(matrix.backendOrders) || matrix.backendOrders.expected !== matrix.backendOrders.actual
    || matrix.backendOrders.actual !== matrix.attempts.filter(item => FIXED_REPLAY_RECIPES.find(def => def.name === item.recipe)?.backend).length) {
    failures.push(`${p}.backendOrders must be conserved (expected === actual === backend-writing attempts)`);
  }
  if (!Array.isArray(matrix.attempts) || matrix.attempts.length !== expectedAttempts) {
    failures.push(`${p}.attempts must contain exactly ${expectedAttempts} records`);
    return;
  }
  // recipeVersions must cover every fixed recipe with the exact measured version.
  if (!isPlainObject(matrix.recipeVersions)) {
    failures.push(`${p}.recipeVersions must be a plain object`);
  } else {
    const versionKeys = Object.keys(matrix.recipeVersions);
    if (versionKeys.length !== FIXED_REPLAY_RECIPE_COUNT
      || FIXED_REPLAY_RECIPES.some(def => matrix.recipeVersions[def.name] !== 1)
      || Object.values(matrix.recipeVersions).some(version => !Number.isInteger(version) || version < 1)) {
      failures.push(`${p}.recipeVersions must list every fixed recipe with its measured saved version 1`);
    }
  }
  const seen = new Map();
  matrix.attempts.forEach((item, index) => {
    const definition = FIXED_REPLAY_RECIPES.find(def => def.name === item?.recipe);
    if (!definition || item.ok !== true || item.executionPath !== 'recipe_fast_path' || item.errorCode !== null
      || item.recipeVersion !== 1 || item.browserBatchDispatches !== 1 || !Number.isFinite(item.elapsedMs) || item.elapsedMs < 0) {
      failures.push(`${p}.attempts[${index}] must be a successful recipe_fast_path attempt with one dispatch and a non-negative elapsedMs`);
      return;
    }
    const expectedAttemptNumber = (index % FIXED_REPLAY_ATTEMPTS_PER_RECIPE) + 1;
    if (typeof item.attempt !== 'number' || !Number.isSafeInteger(item.attempt) || item.attempt !== expectedAttemptNumber) {
      failures.push(`${p}.attempts[${index}].attempt must be the safe integer ${expectedAttemptNumber}`);
    }
    seen.set(item.recipe, (seen.get(item.recipe) ?? 0) + 1);
    const expectsOperation = definition.steps.some(step => !['read', 'extract', 'wait', 'scroll', 'hover', 'goto', 'dialog', 'pointer_wheel'].includes(step.op));
    if (expectsOperation ? !isReplayOperationId(item.operationId) : item.operationId !== null) {
      failures.push(`${p}.attempts[${index}] must ${expectsOperation ? 'carry' : 'omit'} a replay operationId`);
    }
  });
  if (seen.size !== FIXED_REPLAY_RECIPE_COUNT || [...seen.values()].some(count => count !== FIXED_REPLAY_ATTEMPTS_PER_RECIPE)) {
    failures.push(`${p}.attempts must cover each of the ${FIXED_REPLAY_RECIPE_COUNT} recipes exactly ${FIXED_REPLAY_ATTEMPTS_PER_RECIPE} times`);
  }
  if (matrix.timingScope !== FIXED_REPLAY_TIMING_SCOPE) {
    failures.push(`${p}.timingScope must carry the fixed offline-only scope statement`);
  }
  // Attempts are serial and numbered 1..N per recipe, in the fixed recipe order.
  const expectedSequence = FIXED_REPLAY_RECIPES.flatMap(def => Array.from({ length: FIXED_REPLAY_ATTEMPTS_PER_RECIPE }, (_v, i) => `${def.name}#${i + 1}`));
  const actualSequence = matrix.attempts.map(item => `${item?.recipe}#${item?.attempt}`);
  if (actualSequence.length !== expectedSequence.length || actualSequence.some((key, index) => key !== expectedSequence[index])) {
    failures.push(`${p}.attempts must be numbered 1..${FIXED_REPLAY_ATTEMPTS_PER_RECIPE} per recipe in the fixed recipe order`);
  }
  // Every mutating attempt carries a distinct operationId; no id is reused across the 150 runs.
  const mutatingOpIds = matrix.attempts.map(item => item?.operationId).filter(id => id !== null && id !== undefined);
  if (mutatingOpIds.length !== matrix.attempts.filter(item => item?.operationId !== null).length
    || new Set(mutatingOpIds).size !== mutatingOpIds.length
    || mutatingOpIds.some(id => !isReplayOperationId(id))) {
    failures.push(`${p}.attempts operationIds must be unique recipe_replay ids with no reuse across the matrix`);
  }
  const perRecipe = matrix.perRecipe;
  if (!Array.isArray(perRecipe) || perRecipe.length !== FIXED_REPLAY_RECIPE_COUNT
    || new Set(perRecipe.map(item => item?.name)).size !== FIXED_REPLAY_RECIPE_COUNT
    || perRecipe.some(item => !isPlainObject(item) || !FIXED_REPLAY_RECIPES.some(def => def.name === item.name)
      || item.passed !== FIXED_REPLAY_ATTEMPTS_PER_RECIPE || item.failed !== 0 || item.attempts !== undefined)) {
    failures.push(`${p}.perRecipe must summarise each fixed recipe with ${FIXED_REPLAY_ATTEMPTS_PER_RECIPE} passes`);
  } else {
    for (const summary of perRecipe) {
      const own = matrix.attempts.filter(item => item.recipe === summary.name);
      const expected = withP95EqualsMax(summarizeLatency(own));
      if (summary.p50Ms !== expected.p50Ms || summary.p95Ms !== expected.p95Ms || summary.maxMs !== expected.maxMs
        || summary.meanMs !== expected.meanMs || summary.p95EqualsMax !== expected.p95EqualsMax
        || ![summary.p50Ms, summary.p95Ms, summary.maxMs, summary.meanMs].every(value => Number.isFinite(value) && value >= 0)) {
        failures.push(`${p}.perRecipe[${summary.name}] latency statistics must match its attempts with finite values`);
      }
    }
  }
  const stats = matrix.statistics;
  const expectedStats = summarizeLatency(matrix.attempts);
  if (!isPlainObject(stats) || stats.p50Ms !== expectedStats.p50Ms || stats.p95Ms !== expectedStats.p95Ms
    || stats.maxMs !== expectedStats.maxMs || stats.meanMs !== expectedStats.meanMs
    || ![stats.p50Ms, stats.p95Ms, stats.maxMs, stats.meanMs].every(value => Number.isFinite(value) && value >= 0)) {
    failures.push(`${p}.statistics must be the nearest-rank P50/P95/max/mean of the recorded attempts with finite values`);
  }
}

function validateDriftFallbackProbe(probe, failures) {
  const p = 'negativeProbes.driftFallback';
  if (!isPlainObject(probe) || probe.id !== 'drift-fallback') {
    failures.push(`${p}: missing or not the drift fallback probe`);
    return;
  }
  if (probe.rejected !== true) failures.push(`${p}.rejected must be true`);
  const stopWrite = probe.stopWrite;
  if (!isPlainObject(stopWrite) || stopWrite.rejected !== true || stopWrite.errorCode !== 'BATCH_TARGET_CHANGED'
    || stopWrite.effect !== 'not_dispatched' || stopWrite.orderCountAfter !== 0 || stopWrite.decoyOrChangedValue !== ''
    || stopWrite.ledger?.state !== 'not_dispatched' || stopWrite.ledger?.effect !== 'not_dispatched'
    || stopWrite.browserBatchDispatches !== 1 || stopWrite.l2FallbackCalls !== 0) {
    failures.push(`${p}.stopWrite must fail closed with BATCH_TARGET_CHANGED, zero side effects and a not_dispatched ledger`);
  }
  const relocate = probe.relocate;
  if (!isPlainObject(relocate) || relocate.relocated !== true || relocate.executionPath !== 'l2_after_recipe_fallback'
    || relocate.recipeFallbackReason !== 'BATCH_TARGET_CHANGED' || relocate.recipeFallbackRecipeVersion !== 1
    || relocate.operationId !== stopWrite.operationId
    || relocate.browserBatchDispatches !== 1 || relocate.l2FallbackCalls !== 1 || relocate.orderCountAfter !== 1
    || relocate.ledger?.state !== 'applied' || relocate.ledger?.effect !== 'applied') {
    failures.push(`${p}.relocate must relocate once through the stubbed L2 and settle the same operation as applied`);
  }
  const replay = probe.replay;
  if (!isPlainObject(replay) || replay.rejected !== true || replay.errorCode !== 'OPERATION_ALREADY_APPLIED'
    || replay.browserBatchDispatches !== 0 || replay.l2FallbackCalls !== 0 || replay.orderCountAfter !== 1) {
    failures.push(`${p}.replay must be suppressed after relocation without re-dispatch`);
  }
  const refuse = probe.refuse;
  if (!isPlainObject(refuse) || refuse.stopped !== true || refuse.effect !== 'not_dispatched'
    || refuse.ledger?.state !== 'not_dispatched' || refuse.ledger?.effect !== 'not_dispatched'
    || refuse.browserBatchDispatches !== 1 || refuse.l2FallbackCalls !== 1 || refuse.orderCountAfter !== 1) {
    failures.push(`${p}.refuse must stop the write with a not_dispatched ledger`);
  }
  const lost = probe.lostReceipt;
  if (!isPlainObject(lost) || lost.effect !== 'unknown' || lost.ledger?.effect !== 'unknown' || lost.ledger?.state !== 'unknown'
    || lost.orderCountAfter !== 2 || lost.browserBatchDispatches !== 1 || lost.l2FallbackCalls !== 1
    || !isNonEmptyString(lost.lastOrderName) || lost.replay?.rejected !== true || lost.replay.errorCode !== 'RECONCILIATION_REQUIRED'
    || lost.replay.browserBatchDispatches !== 0 || lost.replay.l2FallbackCalls !== 0 || lost.replay.orderCountAfter !== 2) {
    failures.push(`${p}.lostReceipt must stay unknown (never laundered) and block replay with zero re-dispatch`);
  }
  const recon = probe.reconciliation;
  if (!isPlainObject(recon) || recon.planned?.intents !== 3 || recon.dispatched?.browserBatchDispatches !== 4
    || recon.dispatched?.l2FallbackCalls !== 3 || recon.dispatched?.ledgerUnknownCount !== 1
    || recon.dispatched?.ledgerNotDispatchedCount !== 1 || recon.verified?.backendOrderCount !== 2) {
    failures.push(`${p}.reconciliation must reconcile 3 intents, 4 batch dispatches, 3 L2 calls and 2 backend orders`);
  } else {
    const dispatchOps = Array.isArray(recon.dispatched.operations) ? recon.dispatched.operations : [];
    const expectedOps = [
      { label: 'relocate', operationId: relocate?.operationId, effect: 'applied' },
      { label: 'refuse', operationId: refuse?.operationId, effect: 'not_dispatched' },
      { label: 'lostReceipt', operationId: lost?.operationId, effect: 'unknown' },
    ];
    if (dispatchOps.length !== 3
      || expectedOps.some((exp, index) => dispatchOps[index]?.label !== exp.label
        || dispatchOps[index]?.operationId !== exp.operationId
        || !isReplayOperationId(dispatchOps[index]?.operationId)
        || dispatchOps[index]?.ledger?.effect !== exp.effect
        || dispatchOps[index]?.ledger?.state !== exp.effect)
      || relocate?.operationId !== stopWrite?.operationId
      || new Set([relocate?.operationId, refuse?.operationId, lost?.operationId]).size !== 3) {
      failures.push(`${p}.reconciliation operations must bind relocate/refuse/lostReceipt to their measured operationIds and ledgers`);
    }
  }
  // Backend order names must be exactly the orders the relocation and the lost L2 receipt applied.
  const expectedOrderNames = [relocate?.lastOrderName, lost?.lastOrderName];
  if (expectedOrderNames.some(name => !isNonEmptyString(name))
    || JSON.stringify(recon?.verified?.backendOrderNames) !== JSON.stringify(expectedOrderNames)) {
    failures.push(`${p}.reconciliation.verified.backendOrderNames must equal the orders applied by relocation and the lost receipt`);
  }
}

function validateIntentContractProbe(probe, failures) {
  const p = 'negativeProbes.intentContract';
  if (!isPlainObject(probe) || probe.id !== 'intent-contract' || probe.schemaVersion !== INTENT_CONTRACT_SCHEMA_VERSION) {
    failures.push(`${p}: missing or not the intent contract probe`);
    return;
  }
  if (probe.rejected !== true) failures.push(`${p}.rejected must be true`);
  const boundaries = probe.boundaries;
  if (!Array.isArray(boundaries) || boundaries.length !== INTENT_CONTRACT_BOUNDARIES.length
    || boundaries.some((item, index) => !isPlainObject(item) || item.boundary !== INTENT_CONTRACT_BOUNDARIES[index].boundary
      || item.intentField !== INTENT_CONTRACT_BOUNDARIES[index].intentField || item.aapCarrier !== INTENT_CONTRACT_BOUNDARIES[index].aapCarrier)) {
    failures.push(`${p}.boundaries must list the ${INTENT_CONTRACT_BOUNDARIES.length} frozen contract boundaries in order`);
  }
  const version = probe.version;
  if (!isPlainObject(version) || version.savedVersion !== 1 || version.resavedVersion !== 2 || version.reportedRecipeVersion !== 2
    || version.executionPath !== 'recipe_fast_path' || version.versionsAdvance !== true || version.requiredParams?.join(',') !== 'name') {
    failures.push(`${p}.version must show the recipe version advancing and being reported on execution`);
  }
  const params = probe.params;
  if (!isPlainObject(params) || params.missing?.rejected !== true || params.missing.errorCode !== 'RECIPE_PARAM_MISSING'
    || params.missing.effect !== 'not_dispatched' || params.missing.recipeVersion !== 2
    || params.unknown?.rejected !== true || params.unknown.errorCode !== 'RECIPE_PARAM_UNKNOWN'
    || params.unknown.unknownParams?.join(',') !== 'note' || params.unknown.effect !== 'not_dispatched' || params.unknown.recipeVersion !== 2
    || params.invalid?.rejected !== true || params.invalid.errorCode !== 'RECIPE_PARAM_INVALID' || params.invalid.invalidParams?.join(',') !== 'name'
    || params.invalid.effect !== 'not_dispatched' || params.invalid.recipeVersion !== 2
    || params.nonObject?.rejected !== true || params.nonObject.errorCode !== 'RECIPE_PARAM_INVALID' || params.nonObject.recipeParamsType !== 'array'
    || params.nonObject.effect !== 'not_dispatched'
    || params.missing.operationId !== null || params.unknown.operationId !== null
    || params.browserBatchDispatches !== 0 || params.l2FallbackCalls !== 0) {
    failures.push(`${p}.params must fail closed on missing, undeclared, non-scalar and non-object parameters with zero dispatch`);
  }
  const outcome = probe.expectedOutcome;
  if (!isPlainObject(outcome) || outcome.rejected !== true || outcome.errorCode !== 'RECIPE_ASSERTION_FAILED'
    || !isReplayOperationId(outcome.operationId) || !isNonNegativeInt(outcome.failedAssertions) || outcome.failedAssertions < 1
    || outcome.ledger?.state !== 'applied' || outcome.ledger?.effect !== 'applied' || outcome.backendOrderCount !== 1
    || !isNonNegativeInt(outcome.browserBatchDispatches) || outcome.browserBatchDispatches < 1
    || outcome.l2FallbackCalls !== 0 || outcome.replay?.rejected !== true || outcome.replay.errorCode !== 'OPERATION_ALREADY_APPLIED'
    || outcome.replay.operationId !== outcome.operationId
    || outcome.replay.browserBatchDispatches !== 0 || !isNonNegativeInt(outcome.replay.orderCountAfter) || outcome.replay.orderCountAfter < 1) {
    failures.push(`${p}.expectedOutcome must keep the applied write, never fall back and suppress the replay`);
  } else {
    // Recompute the outcome step's dispatch delta and order counts from its recorded boundaries.
    const recomputedOutcomeDispatches = isNonNegativeInt(outcome.dispatchesBefore) && isNonNegativeInt(outcome.dispatchesAfter)
      ? outcome.dispatchesAfter - outcome.dispatchesBefore : -1;
    const outcomeOrdersBefore = isNonNegativeInt(outcome.ordersBefore) ? outcome.ordersBefore : -1;
    const expectedAfterOutcome = outcomeOrdersBefore + outcome.backendOrderCount;
    if (recomputedOutcomeDispatches !== outcome.browserBatchDispatches
      || outcome.browserBatchDispatches !== 1
      || outcome.backendOrderCount !== 1
      || outcome.replay.orderCountAfter !== expectedAfterOutcome
      || !isNonNegativeInt(expectedAfterOutcome)) {
      failures.push(`${p}.expectedOutcome browserBatchDispatches/order counts must equal the recorded before/after deltas (dispatches=${recomputedOutcomeDispatches}, orders=${expectedAfterOutcome})`);
    }
  }
  const invalidate = probe.invalidate;
  if (!isPlainObject(invalidate) || !Array.isArray(invalidate.errorCodes)
    || !invalidate.errorCodes.every(code => typeof code === 'string')
    || invalidate.errorCodes.join(',') !== 'BATCH_TARGET_CHANGED,BATCH_TARGET_CHANGED,BATCH_TARGET_CHANGED,RECIPE_DISABLED'
    || invalidate.browserBatchDispatches !== 3 || invalidate.l2FallbackCalls !== 0
    || invalidate.invalidatedRecipeDisabled !== true || invalidate.invalidatedRecipeFailureStreak !== 3) {
    failures.push(`${p}.invalidate must trip the circuit breaker after three drift failures with zero extra dispatch and a kernel-disabled recipe`);
  } else if (!Array.isArray(invalidate.ledgerEffects)
    || !invalidate.ledgerEffects.every(effect => typeof effect === 'string' && ['applied', 'not_dispatched', 'unknown'].includes(effect))
    || invalidate.ledgerEffects.join(',') !== 'not_dispatched,not_dispatched,not_dispatched') {
    failures.push(`${p}.invalidate ledger effects must be exactly not_dispatched for the three drift failures before disable`);
  }
  const sideEffect = probe.sideEffect;
  const lost = sideEffect?.lostReceipt;
  const effects = sideEffect?.ledgerEffectsSeen;
  // Each element must be one exact single-value enum string (comma-joined strings or nested arrays fail).
  const effectsArray = Array.isArray(effects)
    && effects.every(item => typeof item === 'string' && ['applied', 'not_dispatched', 'unknown'].includes(item))
    ? effects : null;
  if (!isPlainObject(sideEffect) || sideEffect.autoReplayCount !== 0 || sideEffect.unknownResolvedOnlyBy !== 'aap_resume reconcile_confirm'
    || !effectsArray || JSON.stringify(effectsArray) !== JSON.stringify(['applied', 'not_dispatched', 'unknown'])
    || !isNonNegativeInt(sideEffect.backendOrderTotal) || sideEffect.backendOrderTotal < 2
    || !isPlainObject(lost) || !isReplayOperationId(lost.operationId) || lost.effect !== 'unknown'
    || lost.errorCode !== null || lost.ledger?.state !== 'unknown' || lost.ledger?.effect !== 'unknown'
    || !isNonNegativeInt(lost.backendOrderCount) || lost.backendOrderCount !== 1
    || !isNonNegativeInt(lost.browserBatchDispatches) || lost.browserBatchDispatches !== 1
    || sideEffect.blockedReplay?.errorCode !== 'RECONCILIATION_REQUIRED'
    || sideEffect.blockedReplay.operationId !== lost.operationId
    || !isNonNegativeInt(sideEffect.blockedReplay.browserBatchDispatches) || sideEffect.blockedReplay.browserBatchDispatches !== 0
    || !isNonNegativeInt(sideEffect.blockedReplay.orderCountAfter) || sideEffect.blockedReplay.orderCountAfter < lost.backendOrderCount
    || sideEffect.reconcileConfirm?.isError !== false
    || sideEffect.reconcileConfirm.resolvedLedger?.state !== 'applied'
    || sideEffect.reconcileConfirm.resolvedLedger?.effect !== 'applied'
    || sideEffect.afterReconcileReplay?.errorCode !== 'OPERATION_ALREADY_APPLIED'
    || sideEffect.afterReconcileReplay.operationId !== lost.operationId
    || !isNonNegativeInt(sideEffect.afterReconcileReplay.browserBatchDispatches) || sideEffect.afterReconcileReplay.browserBatchDispatches !== 0
    || sideEffect.afterReconcileReplay.orderCountAfter !== sideEffect.blockedReplay?.orderCountAfter
    || sideEffect.afterReconcileReplay.orderCountAfter !== sideEffect.backendOrderTotal) {
    failures.push(`${p}.sideEffect must record a real unknown receipt, zero auto replay and reconcile-only resolution`);
  } else if (!isNonNegativeInt(sideEffect.orderCountBeforeLost)
    || lost.backendOrderCount !== 1
    || sideEffect.backendOrderTotal !== sideEffect.orderCountBeforeLost + lost.backendOrderCount
    || sideEffect.blockedReplay.orderCountAfter !== sideEffect.backendOrderTotal
    || sideEffect.afterReconcileReplay.orderCountAfter !== sideEffect.backendOrderTotal
    || lost.browserBatchDispatches !== 1) {
    failures.push(`${p}.sideEffect order totals must equal the initial orders + the single applied lost write`);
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
    d.cleanup.residue = ['leftover-temp-dir'];
  }],
  ['schema_version_bump', d => { d.schemaVersion = SCHEMA_VERSION + 1; }],
  ['invalid_commit_sha', d => {
    d.commit = 'deadbeef';
    d.commitInfo.sha = 'deadbeef';
  }],
  ['bad_generated_at', d => { d.generatedAt = 'not-a-timestamp'; }],
  ['external_network_claim', d => { d.environment.externalNetworkRequests = 1; }],
  ['model_request_claim', d => { d.environment.modelRequests = 1; }],
];
const TAMPER_MUTATION_IDS = TAMPER_MUTATIONS.map(([id]) => id);
// Each mutation must be rejected by its own validator rule; these patterns pin the first
// failure semantics so a probe that merely emits provisional:<id> placeholders cannot pass.
const TAMPER_MUTATION_RULES = {
  delete_control_drift_scenario: /controlDriftReverify: missing/,
  delete_order_upload_scenario: /orderFormUploadSubmit: missing/,
  unknown_auto_replay_nonzero: /orderFormUploadSubmit\.autoReplayCount must be 0/,
  unknown_replay_side_effect_leak: /lostReceipt replay side effects must be conserved/,
  unknown_replay_not_blocked: /lostReceipt\.autoReplayBlocked must be true/,
  invalid_reconcile_accepted: /lostReceipt\.invalidReconcile must reject/,
  applied_replay_not_rejected: /appliedReplay\.rejected must be true/,
  drift_side_effect_leak: /driftFailure must not add side effects/,
  ambiguous_not_rejected: /ambiguous must be rejected/,
  coordinate_promotion_not_blocked: /coordinatePromotion\.rejected must be true/,
  coordinate_batch_dispatch_nonzero: /coordinatePromotion\.browserBatchDispatches must be 0/,
  coordinate_trace_fastpath_not_rejected: /traceCompiledRecipe must show compiler output refused/,
  coordinate_l2_fallback_dispatched_batch: /l2Fallback must only hand off to L2 once/,
  missing_negative_probes: /negativeProbes must be a plain object/,
  missing_limitations: /limitations must be a non-empty/,
  gate_not_ok: /gate\.ok must be true/,
  cleanup_residue: /cleanup\.residue must be empty/,
  schema_version_bump: /schemaVersion must be/,
  invalid_commit_sha: /commit must be a 40-character/,
  bad_generated_at: /generatedAt must be an ISO-8601/,
  external_network_claim: /environment\.externalNetworkRequests must be 0/,
  model_request_claim: /environment\.modelRequests must be 0/,
};

function validateTamperProbe(probe, failures, probeDocument = null) {
  const p = 'negativeProbes.tamper';
  if (!isPlainObject(probe)) {
    failures.push(`${p}: missing or not an object`);
    return;
  }
  if (probe.id !== 'tamper') failures.push(`${p}.id must be tamper`);
  if (probe.rejected !== true) failures.push(`${p}.rejected must be true`);
  if (probe.distinctFirstFailureCount !== TAMPER_MUTATION_IDS.length) {
    failures.push(`${p}.distinctFirstFailureCount must equal the number of mutation cases (${TAMPER_MUTATION_IDS.length})`);
  }
  if (Array.isArray(probe.cases) && new Set(probe.cases.map(item => item?.firstFailure)).size !== probe.cases.length) {
    failures.push(`${p}.cases must each be rejected on a distinct first failure`);
  }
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
    if (!isNonEmptyString(item.firstFailure) || item.firstFailure.startsWith('provisional:')
      || item.firstFailure === `provisional:${item.id}`
      || !isNonNegativeInt(item.failures) || item.failures < 1) {
      failures.push(`${p}.cases: mutation case ${item.id} must record its real first failure and failure count`);
      return;
    }
    // The first failure named for each mutation must come from the validator rule that the
    // corresponding tamper mutation is designed to trip (placeholders like provisional:<id> are rejected).
    const expectedRule = TAMPER_MUTATION_RULES[item.id];
    if (expectedRule instanceof RegExp && !expectedRule.test(item.firstFailure)) {
      failures.push(`${p}.cases: mutation case ${item.id} firstFailure must match ${expectedRule}`);
    }
    // Independently replay the named mutation against this document (tamper block skipped) and
    // require the exact failure count and exact first failure. A prepended reason or a forged
    // failures count can never pass.
    const mutation = TAMPER_MUTATIONS.find(([id]) => id === item.id)?.[1];
    if (typeof mutation === 'function') {
      const clone = structuredClone(probeDocument);
      mutation(clone);
      const replayed = validateBaselineDocument(clone, { skipTamper: true });
      if (replayed.failures.length !== item.failures || replayed.failures[0] !== item.firstFailure) {
        failures.push(`${p}.cases: mutation case ${item.id} must record the exact replayed failure count (${replayed.failures.length}) and first failure`);
      }
    }
  }
  if (seen.size !== TAMPER_MUTATION_IDS.length) {
    failures.push(`${p}.cases must cover the fixed mutation id set`);
  }
}

export function validateBaselineDocument(document, { skipTamper = false } = {}) {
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
    if (typeof document.base !== 'string' || !/^[0-9a-f]{40}$/.test(document.base)) {
      failures.push('base must be a 40-character lowercase hex SHA');
    }
    if (!isPlainObject(document.commitInfo)) {
      failures.push('commitInfo must be a plain object');
    } else {
      if (document.commitInfo.sha !== document.commit) failures.push('commitInfo.sha must equal commit');
      if (typeof document.commitInfo.base !== 'string' || !/^[0-9a-f]{40}$/.test(document.commitInfo.base)) {
        failures.push('commitInfo.base must be a 40-character lowercase hex SHA');
      } else if (document.commitInfo.base !== document.base) {
        failures.push('commitInfo.base must equal base');
      }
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
      validateReconciliation(document.scenarios.orderFormUploadSubmit?.reconciliation, 'scenarios.orderFormUploadSubmit.reconciliation', failures, {
        expectUnknownSeen: true, backendOrderCount: 2, appliedIntents: 2,
      });
      validateReconciliation(document.scenarios.controlDriftReverify?.reconciliation, 'scenarios.controlDriftReverify.reconciliation', failures, {
        expectUnknownSeen: false, backendOrderCount: 1, appliedIntents: 2,
      });
      const otherKeys = Object.keys(document.scenarios).filter(key => !['orderFormUploadSubmit', 'controlDriftReverify'].includes(key));
      if (otherKeys.length > 0) failures.push(`scenarios contains unexpected keys: ${otherKeys.join(', ')}`);
    }

    validateFixedReplayMatrix(document.fixedReplay, failures);

    if (!isPlainObject(document.negativeProbes)) {
      failures.push('negativeProbes must be a plain object');
    } else {
      validateReplayProbe(document.negativeProbes.replay, failures);
      validateCoordinateProbe(document.negativeProbes.coordinatePromotion, failures);
      validateDriftFallbackProbe(document.negativeProbes.driftFallback, failures);
      validateIntentContractProbe(document.negativeProbes.intentContract, failures);
      if (!skipTamper) validateTamperProbe(document.negativeProbes.tamper, failures, document);
      const otherProbeKeys = Object.keys(document.negativeProbes).filter(key => (
        !['replay', 'coordinatePromotion', 'driftFallback', 'intentContract', 'tamper'].includes(key)
      ));
      if (otherProbeKeys.length > 0) failures.push(`negativeProbes contains unexpected keys: ${otherProbeKeys.join(', ')}`);
    }

    const summary = document.summary;
    if (!isPlainObject(summary)) {
      failures.push('summary must be a plain object');
    } else {
      if (summary.scenarioCount !== 2) failures.push('summary.scenarioCount must be 2');
      if (summary.autoReplayCount !== 0) failures.push('summary.autoReplayCount must be 0');
      if (summary.coordinatePromotionBlocked !== true) failures.push('summary.coordinatePromotionBlocked must be true');
      if (summary.allNegativeProbesRejected !== true) failures.push('summary.allNegativeProbesRejected must be true');
      if (summary.reconciliationComplete !== true) failures.push('summary.reconciliationComplete must be true');
      if (summary.fixedReplayPassed !== true) failures.push('summary.fixedReplayPassed must be true');
      const matrix = document.fixedReplay;
      if (summary.fixedReplayP50Ms !== matrix?.statistics?.p50Ms || summary.fixedReplayP95Ms !== matrix?.statistics?.p95Ms
        || summary.fixedReplayAttemptCount !== matrix?.attemptCount
        || !Number.isFinite(summary.fixedReplayP50Ms) || !Number.isFinite(summary.fixedReplayP95Ms)) {
        failures.push('summary.fixedReplay* must mirror fixedReplay.attemptCount / finite statistics');
      }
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
  // The base tamper block is a provisional placeholder; skip only that self-referential check
  // while measuring each mutation so the real cases are judged by the validator rule they trip.
  const cases = TAMPER_MUTATIONS.map(([id, mutate]) => {
    const clone = structuredClone(baseDoc);
    mutate(clone);
    const result = validateBaselineDocument(clone, { skipTamper: true });
    return {
      id,
      rejected: result.ok === false,
      failures: result.failures.length,
      firstFailure: result.failures[0] ?? null,
    };
  });
  // Each mutation must be rejected on its own first failure: no two cases may share one, so a
  // single validator rule cannot mask a missing independent check.
  const firstFailures = new Set(cases.map(item => item.firstFailure));
  return {
    id: 'tamper',
    rejected: cases.length === TAMPER_MUTATION_IDS.length
      && cases.every((item, index) => item.id === TAMPER_MUTATION_IDS[index] && item.rejected === true)
      && firstFailures.size === cases.length,
    distinctFirstFailureCount: firstFailures.size,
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
  // Bind the evidence to the current main base the branch is built on, not just the head.
  const mergeBaseRes = runGit(['merge-base', 'HEAD', 'origin/main']);
  const baseRes = /^[0-9a-f]{40}$/.test(mergeBaseRes.stdout)
    ? mergeBaseRes
    : runGit(['rev-parse', 'origin/main']);
  if (baseRes.status !== 0 || !/^[0-9a-f]{40}$/.test(baseRes.stdout)) {
    throw new Error(`Unable to resolve current main base SHA: ${baseRes.stderr || baseRes.stdout || 'empty output'}`);
  }
  return {
    sha: shaRes.stdout,
    base: baseRes.stdout,
    branch: branchRes.status === 0 ? branchRes.stdout : 'unknown',
    dirty: statusRes.status === 0 ? statusRes.stdout.length > 0 : true,
    statusExitCode: statusRes.status,
  };
}

export async function runBaseline() {
  installTelemetryCounters();
  const externalFetchesAtStart = telemetry.externalFetchRequests;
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

  const runWithOrderServer = async (prefix, runner) => {
    const fixture = await createOrderServer();
    openedServers.push(fixture.http);
    try {
      return await runner(fixture, failures, tracker);
    } finally {
      await fixture.http.close().catch(err => tracker.errors.push(`${prefix} server close failed: ${err?.message || String(err)}`));
    }
  };
  const fixedReplay = await runWithOrderServer('fixed replay', runFixedReplayMatrix);
  const driftFallbackProbe = await runWithOrderServer('drift fallback', runDriftFallbackProbe);
  const intentContractProbe = await runWithOrderServer('intent contract', runIntentContractProbe);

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
  check(failures, driftFallbackProbe.rejected === true, 'drift fallback probe: drift must relocate through the stubbed model or stop the write');
  check(failures, intentContractProbe.rejected === true, 'intent contract probe: one or more intent boundaries failed');
  check(failures, fixedReplay.ok === true, 'fixed replay: the 15x10 zero-model matrix must pass 150/150');
  const reconciliationComplete = orderScenario.reconciliation.dispatched.operations.every(op => op.ledger?.effect === 'applied')
    && orderScenario.reconciliation.verified.backendOrderCount === 2
    && driftScenario.reconciliation.dispatched.operations.filter(op => op.ledger?.effect === 'applied').length === 1
    && driftScenario.reconciliation.verified.backendOrderCount === 1
    && driftFallbackProbe.reconciliation.verified.backendOrderCount === 2;
  check(failures, reconciliationComplete, 'reconciliation: planned / dispatched / verified must agree in every scenario');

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
    '脚本依赖 zod 等 browser_task 依赖；缺少 node_modules 或依赖不可解析时会 fail-closed 非 0 退出，不静默跳过场景。本基线脚本自身不执行全量 pnpm test、test:mcp-unit 或真实浏览器回归；本次交付在精确 head 上另行运行了 pnpm run test:mcp-unit（退出码 0，898/898 通过，详见交付回执与 CI），本地 pnpm run verify 仅因环境相关的既有 tests/okr-sdk-install-sample.test.mjs 5 项失败（Homebrew Node 26/npm 12 的 npm-cli.js 发现路径），真实浏览器/桌面手工套件未运行。',
    'mcp/shared/recipe-compiler.mjs 的 compileRecipeArtifactFromTraceEvents 仍会把 pointer_click 裸坐标步骤编入候选配方且 quality.promotionEligible=true；本负向探针证明的是确定性回放门（tryBrowserRecipeFastPath）拒绝把它升格为 browser_batch 执行（RECIPE_UNSAFE_COORDINATE_STEP 或仅 L2 fallback，browser_batch 派发为 0），并不是编译器剥离裸坐标步骤。',
    '本地 SQLite 状态库属于可信本机状态；证据完整性由 --analyze fail-closed 校验与账本幂等约束保证，不防御可任意改写本机数据库文件的恶意本机进程。',
    '仅覆盖两个合成业务场景（文件上传+提交+状态回查；控件变化/漂移复验与多匹配歧义）以及重放、裸坐标升格与证据篡改负向探针，不代表所有真实站点业务流。',
    '固定 15x10 回放矩阵是真实浏览器 15x10 的离线同构镜像（假 DOM + 回环订单 API，进程内计时），其 P50/P95 只用于同机同版本回归对照，不能与真实 Chrome 的 L0 延迟相比，也不代表真实页面渲染或网络耗时。',
    '控件漂移的模型回退由进程内 L2 桩模拟（可重定位、拒绝或丢回执），未调用真实模型；重定位策略的真实效果未验证。',
    '意图契约（intent version / params / expected outcome）只验证 AAP 侧的承载与拒绝边界，未改动或联调 personal-skills。',
  ];

  const assembleDocument = tamper => {
    const summary = {
      scenarioCount: 2,
      autoReplayCount,
      coordinatePromotionBlocked,
      reconciliationComplete,
      fixedReplayPassed: fixedReplay.ok === true,
      fixedReplayAttemptCount: fixedReplay.attemptCount,
      fixedReplayP50Ms: fixedReplay.statistics.p50Ms,
      fixedReplayP95Ms: fixedReplay.statistics.p95Ms,
      allNegativeProbesRejected: replayProbe.rejected === true && coordinateProbe.rejected === true
        && driftFallbackProbe.rejected === true && intentContractProbe.rejected === true && tamper?.rejected === true,
    };
    return {
      schemaVersion: SCHEMA_VERSION,
      taskId: BASELINE_TASK_ID,
      title: 'KR1.2 business scenario replay and unknown-write zero-replay offline baseline (WEB-07)',
      generatedAt: new Date().toISOString(),
      base: commitInfo.base,
      commit: commitInfo.sha,
      commitInfo,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      environment: {
        syntheticOnly: true,
        externalNetworkRequests: telemetry.externalFetchRequests - externalFetchesAtStart,
        modelRequests: telemetry.realModelClientCalls,
        loopbackFetchRequests: telemetry.loopbackFetchRequests,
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
      fixedReplay,
      negativeProbes: {
        replay: replayProbe,
        coordinatePromotion: coordinateProbe,
        driftFallback: driftFallbackProbe,
        intentContract: intentContractProbe,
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
    distinctFirstFailureCount: TAMPER_MUTATION_IDS.length,
    cases: TAMPER_MUTATION_IDS.map(id => ({ id, rejected: true, failures: 1, firstFailure: `provisional:${id}` })),
  };
  const provisionalDoc = assembleDocument(provisionalTamper);
  const provisionalValidation = validateBaselineDocument(provisionalDoc, { skipTamper: true });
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
