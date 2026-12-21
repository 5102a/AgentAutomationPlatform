import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  ANNOTATE_CONTAINER_ID,
  SEVERITY_STYLES,
  clearAnnotationsInPage,
  renderAnnotationsInPage,
} from './annotate.mjs';
import {
  GUIDE_CONTAINER_ID,
  GUIDE_STYLE_THEME,
  clearGuideInPage,
  renderGuideInPage,
} from './guide-overlay.mjs';
import { reviewAudit } from './review-audit.mjs';
import { reviewInk } from './review-ink.mjs';

const serialize = (fn, env) => vm.runInNewContext('(' + fn.toString() + ')', env);

// WEB-03 state matrix: deterministic in-page fixtures for annotation overlays,
// guide overlays and review re-verification across desktop, high zoom, modal
// and mobile viewports. No real browser, desktop or user profile is touched.

function annotateEnv({
  innerWidth = 1440, innerHeight = 900, dpr = 1, scrollX = 0, scrollY = 0,
  visualViewport = null, modalOpen = false, popoverOpen = false,
  scrollWidth = innerWidth, scrollHeight = innerHeight,
} = {}) {
  const byId = new Map();
  const listeners = new Map();
  const window = {
    innerWidth, innerHeight, scrollX, scrollY, devicePixelRatio: dpr,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    getComputedStyle: el => el?.computedStyle || { visibility: 'visible', opacity: '1' },
  };
  if (visualViewport) {
    window.visualViewport = {
      ...visualViewport,
      addEventListener(type, fn) { listeners.set('visualViewport:' + type, fn); },
      removeEventListener(type) { listeners.delete('visualViewport:' + type); },
    };
  }
  const makeNode = tag => {
    const node = {
      nodeType: 1, tagName: String(tag).toUpperCase(), id: '', style: {}, children: [], attrs: {},
      isConnected: false, offsetWidth: 161, offsetHeight: 31,
      setAttribute(name, value) { this.attrs[name] = String(value); if (name === 'id') this.id = String(value); },
      getAttribute(name) { return this.attrs[name] ?? null; },
      append(...nodes) { for (const child of nodes) this.appendChild(child); },
      appendChild(child) {
        if (!child) return child;
        child.parentElement = this;
        child.isConnected = true;
        this.children.push(child);
        if (child.id) byId.set(child.id, child);
        return child;
      },
      remove() {
        this.removed = true;
        this.isConnected = false;
        if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this);
        if (this.id && byId.get(this.id) === this) byId.delete(this.id);
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
      showPopover() { this.popoverShown = true; },
      addEventListener() {},
      removeEventListener() {},
    };
    return node;
  };
  const body = makeNode('body');
  const documentElement = makeNode('html');
  Object.assign(documentElement, { scrollWidth, scrollHeight, clientWidth: innerWidth, clientHeight: innerHeight });
  const modal = makeNode('dialog');
  const popover = makeNode('div');
  const targets = new Map();
  const document = {
    body, documentElement,
    getElementById: id => byId.get(id) || null,
    createElement: makeNode,
    createElementNS: (_ns, tag) => makeNode(tag),
    querySelector(sel) {
      if (sel === 'dialog:modal') return modalOpen ? modal : null;
      if (sel === ':popover-open') return popoverOpen ? popover : null;
      return targets.get(sel)?.el || null;
    },
    querySelectorAll(sel) {
      if (sel === '*') return [];
      const target = targets.get(sel)?.el;
      return target ? [target] : [];
    },
    evaluate(xpath) { return { singleNodeValue: targets.get(xpath)?.el || null }; },
  };
  const sandbox = { window, document, XPathResult: { FIRST_ORDERED_NODE_TYPE: 9 }, Element: class {} };
  const addTarget = (key, rect, computedStyle = null) => {
    const state = { rect: { left: 0, top: 0, width: 0, height: 0, ...rect } };
    const el = {
      nodeType: 1, tagName: 'BUTTON', isConnected: true,
      computedStyle,
      ownerDocument: { defaultView: window },
      getBoundingClientRect: () => {
        const r = state.rect;
        return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.left + r.width, bottom: r.top + r.height };
      },
      matches: () => true, closest: () => null, querySelectorAll: () => [], querySelector: () => null,
      getAttribute: () => null,
    };
    targets.set(key, { el, state });
    return { el, state };
  };
  return {
    window, document, body, documentElement, modal, popover, byId, targets, listeners, addTarget,
    render: payload => serialize(renderAnnotationsInPage, sandbox)(payload),
    clear: () => serialize(clearAnnotationsInPage, sandbox)(ANNOTATE_CONTAINER_ID),
  };
}

function guideEnv({ innerWidth = 800, innerHeight = 600, modalOpen = false, visualViewport = null } = {}) {
  const nodes = {};
  const byId = new Map();
  const listeners = new Map();
  const window = {
    innerWidth, innerHeight,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    getComputedStyle: () => ({ overflowY: 'visible' }),
    requestAnimationFrame: fn => { listeners.set('raf', fn); return 1; },
    cancelAnimationFrame() { listeners.delete('raf'); },
    setTimeout: fn => { listeners.set('timer', fn); return 1; },
    clearTimeout() { listeners.delete('timer'); },
  };
  if (visualViewport) {
    window.visualViewport = {
      ...visualViewport,
      addEventListener(type, fn) { listeners.set('visualViewport:' + type, fn); },
      removeEventListener(type) { listeners.delete('visualViewport:' + type); },
    };
  }
  const makeNode = tag => ({
    tagName: String(tag).toUpperCase(), nodeType: 1, style: {}, children: [], attrs: {},
    offsetWidth: 239, offsetHeight: 124, isConnected: false,
    appendChild(node) {
      node.parentElement = this;
      node.isConnected = true;
      this.children.push(node);
      if (node.id) byId.set(node.id, node);
    },
    setAttribute(name, value) { this.attrs[name] = String(value); if (name === 'data-aap-guide') nodes[value] = this; },
    addEventListener(name, fn) { this[name] = fn; },
    remove() {
      this.removed = true;
      this.isConnected = false;
      if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this);
      if (this.id && byId.get(this.id) === this) byId.delete(this.id);
    },
    querySelectorAll: () => [],
    showPopover() { this.popoverShown = true; },
  });
  const body = makeNode('body');
  const modal = makeNode('dialog');
  const targets = new Map();
  const document = {
    body,
    getElementById: id => byId.get(id) || null,
    createElement: makeNode,
    querySelector(sel) {
      if (sel === 'dialog:modal') return modalOpen ? modal : null;
      if (sel === ':popover-open') return null;
      return targets.get(sel) || null;
    },
  };
  const sandbox = { window, document, XPathResult: { FIRST_ORDERED_NODE_TYPE: 9 } };
  return {
    window, document, body, modal, nodes, byId, listeners, targets,
    render: params => serialize(renderGuideInPage, sandbox)(params),
    clear: () => serialize(clearGuideInPage, sandbox)(GUIDE_CONTAINER_ID),
  };
}

function auditEnv({
  width = 1440, height = 900, dpr = 1,
  visualViewport = { width: 1440, height: 900, scale: 1, offsetLeft: 0, offsetTop: 0 },
} = {}) {
  const rows = [];
  const modal = {
    localName: 'dialog', id: '', textContent: 'Confirm',
    contains: node => node === modal, querySelectorAll: () => [], matches: () => true, getAttribute: () => null,
  };
  const add = (name, rect = { x: 10, y: 20, width: 120, height: 24 }, text = '确认') => {
    const row = { textContent: name, getAttribute: () => null, closest: () => null };
    const r = { ...rect };
    const el = {
      localName: 'button', textContent: text, parentElement: row, rect: r,
      get previousElementSibling() { return rows[rows.indexOf(el) - 1] || null; },
      getBoundingClientRect: () => r,
      getAttribute: () => null,
      hasAttribute: () => false,
      closest: css => css.includes('li,') ? row : null,
      matches: css => css.startsWith('button') || css === '*',
      contains: node => node === el,
      querySelector: () => null,
      querySelectorAll: () => [],
      checkVisibility: () => true,
    };
    rows.push(el);
    return el;
  };
  const first = add('row-1');
  const page = {
    document: {
      getElementById: () => null,
      getElementsByTagName: tag => tag === 'button' ? rows : [],
      elementsFromPoint: () => page.modalOpen ? [modal, first] : [first],
      elementFromPoint: () => page.modalOpen ? modal : first,
      querySelector: selector => selector === '#cta' && rows.includes(first) ? first : null,
      querySelectorAll: selector => selector === '#cta' && rows.includes(first) ? [first] : [],
    },
    matchMedia: () => ({ matches: false }),
    location: { href: 'https://example.test/orders' },
    innerWidth: width, innerHeight: height, scrollX: 0, scrollY: 0, devicePixelRatio: dpr,
    visualViewport: { ...visualViewport },
    getComputedStyle: () => ({ visibility: 'visible', padding: '2px' }),
    modalOpen: false,
  };
  const run = options => vm.runInNewContext('(' + reviewAudit + ')(options)', { ...page, options });
  return { page, rows, first, modal, run };
}

function inkEnv() {
  const elements = [];
  const fills = [];
  const captions = [];
  const ctx = new Proxy({
    fillRect(...args) { fills.push({ args, alpha: this.globalAlpha, color: this.fillStyle }); },
    clearRect() { fills.length = 0; captions.length = 0; },
    measureText: text => ({ width: text.length * 8 }),
    fillText(text, x, y) { captions.push({ text, x, y }); },
  }, { get: (obj, key) => obj[key] ?? (() => {}) });
  const rect = { x: 4, y: 9, width: 20, height: 30 };
  const original = {
    isConnected: true, id: 'buy',
    getBoundingClientRect: () => ({ ...rect }),
  };
  let current = original;
  const createElement = tag => {
    const el = {
      tag, dataset: {}, style: {}, validity: { valid: true },
      append(node) { node.isConnected = true; },
      remove() { this.isConnected = false; },
      attachShadow() { return createElement('shadow'); },
      setAttribute(key, val) { this[key] = val; },
      removeAttribute(key) { delete this[key]; },
      focus() {}, addEventListener() {}, getContext() { return ctx; },
    };
    elements.push(el);
    return el;
  };
  const root = createElement('html');
  const document = {
    addEventListener() {}, documentElement: root, createElement,
    createElementNS: (_, tag) => createElement(tag),
    getElementById: id => elements.find(el => el.id === id && el.isConnected),
    elementsFromPoint: () => [current],
    querySelectorAll: () => [current],
    querySelector: selector => selector === '#buy' ? current : null,
  };
  class Observer { observe() {} disconnect() {} }
  const env = {
    document, window: { addEventListener() {} }, requestAnimationFrame: fn => { fn(); },
    CSS: { escape: s => s }, MutationObserver: Observer, ResizeObserver: Observer, AbortController,
    structuredClone, innerWidth: 800, innerHeight: 600, scrollX: 0, scrollY: 0,
  };
  const invoke = vm.runInNewContext('(' + reviewInk.toString() + ')', env);
  return {
    rect, original, elements, fills, captions,
    setCurrent: node => { current = node; },
    run: (op = 'list', opts) => invoke({ op, ...opts }),
  };
}

test('WEB-03 state 1: missing annotation targets report explicit reasons instead of silent drops', () => {
  const env = annotateEnv({ innerWidth: 390, innerHeight: 844, dpr: 3 });
  env.addTarget('#visible', { left: 20, top: 30, width: 100, height: 40 });
  env.addTarget('#hidden', { left: 0, top: 0, width: 0, height: 0 });
  const result = env.render({
    containerId: ANNOTATE_CONTAINER_ID,
    styles: SEVERITY_STYLES,
    items: [
      { selector: '#visible', label: '可见目标', severity: 'bug' },
      { selector: '#hidden', label: '隐藏目标', severity: 'warning' },
      { selector: '#missing', label: '缺失目标', severity: 'info' },
      { box: { x: 10, y: 10, width: 0, height: 20 }, label: '无效框', severity: 'ok' },
    ],
  });
  assert.equal(Array.isArray(result), false);
  assert.equal(result.placed.length, 1);
  assert.deepEqual({ ...result.placed[0].rect }, { x: 20, y: 30, width: 100, height: 40 });
  assert.deepEqual(Array.from(result.missing, item => [item.index, item.reason]), [
    [2, 'target_hidden'],
    [3, 'target_not_found'],
    [4, 'invalid_box'],
  ]);
});

test('WEB-03 state 2: high zoom and DPR keep layout boxes and clamp labels inside the visual viewport', () => {
  const zoomed = annotateEnv({
    innerWidth: 1180, innerHeight: 820, dpr: 3,
    visualViewport: { width: 590, height: 410, scale: 2, offsetLeft: 300, offsetTop: 200 },
  });
  zoomed.addTarget('#target', { left: 320, top: 220, width: 80, height: 40 });
  const result = zoomed.render({
    containerId: ANNOTATE_CONTAINER_ID,
    styles: SEVERITY_STYLES,
    items: [{ selector: '#target', label: '高缩放下的标注标签需要保持在可视区域', severity: 'bug' }],
  });
  assert.equal(result.placed.length, 1);
  assert.deepEqual({ ...result.placed[0].rect }, { x: 320, y: 220, width: 80, height: 40 });
  const root = zoomed.byId.get(ANNOTATE_CONTAINER_ID);
  assert.equal(root.style.width, '1180px');
  assert.equal(root.style.height, '820px');
  const { x, y, width, height } = result.placed[0].labelRect;
  assert.ok(x >= 304 && x + width <= 300 + 590 - 4, `label x bounds: ${x}..${x + width}`);
  assert.ok(y >= 204 && y + height <= 200 + 410 - 4, `label y bounds: ${y}..${y + height}`);
  const boxEl = root.children.find(node => node.attrs['data-aap-severity'] === 'bug');
  assert.equal(boxEl.style.left, '318px');
  assert.equal(boxEl.style.top, '218px');

  const plain = annotateEnv({ innerWidth: 1180, innerHeight: 820, dpr: 1 });
  plain.addTarget('#target', { left: 320, top: 220, width: 80, height: 40 });
  const baseline = plain.render({
    containerId: ANNOTATE_CONTAINER_ID,
    styles: SEVERITY_STYLES,
    items: [{ selector: '#target', label: '高缩放下的标注标签需要保持在可视区域', severity: 'bug' }],
  });
  assert.deepEqual({ ...result.placed[0].rect }, { ...baseline.placed[0].rect }, 'DPR must not rescale CSS pixel geometry');
});

test('WEB-03 state 3: annotation overlay follows its bound node and never drifts to a replacement', () => {
  const env = annotateEnv({ innerWidth: 1180, innerHeight: 820 });
  const original = env.addTarget('#item', { left: 20, top: 30, width: 100, height: 40 });
  const result = env.render({
    containerId: ANNOTATE_CONTAINER_ID,
    styles: SEVERITY_STYLES,
    spotlight: true,
    items: [{ selector: '#item', label: '跟随目标', severity: 'warning' }],
  });
  const root = env.byId.get(ANNOTATE_CONTAINER_ID);
  assert.equal(typeof root.__aapRefresh, 'function');
  assert.equal(typeof root.__aapDispose, 'function');
  const boxEl = root.children.find(node => node.attrs['data-aap-severity'] === 'warning');
  const labelEl = root.children.find(node => node.attrs['data-aap-label']);
  const svg = root.children.find(node => node.tagName === 'SVG');
  const defs = svg.children.find(node => node.tagName === 'DEFS');
  const mask = defs.children.find(node => node.tagName === 'MASK');
  const hole = mask.children[1];
  assert.equal(hole.attrs.x, '16');

  original.state.rect = { left: 60, top: 90, width: 100, height: 40 };
  root.__aapRefresh();
  assert.equal(result.placed[0].rect.x, 60);
  assert.equal(result.placed[0].rect.y, 90);
  assert.equal(boxEl.style.left, '58px');
  assert.equal(boxEl.style.top, '88px');
  assert.equal(hole.attrs.x, '56');
  assert.equal(hole.attrs.y, '86');

  original.el.isConnected = false;
  env.addTarget('#item', { left: 300, top: 300, width: 100, height: 40 });
  root.__aapRefresh();
  assert.equal(result.placed[0].missing, true);
  assert.equal(result.placed[0].rect.x, 60, 'removed target must not retarget a replacement');
  assert.equal(boxEl.style.display, 'none');
  assert.equal(labelEl.style.display, 'none');

  original.el.isConnected = true;
  original.state.rect = { left: 80, top: 100, width: 100, height: 40 };
  root.__aapRefresh();
  assert.ok(!result.placed[0].missing);
  assert.equal(result.placed[0].rect.x, 80);
  assert.notEqual(boxEl.style.display, 'none');

  env.clear();
  assert.equal(root.removed, true);
  assert.equal(env.byId.has(ANNOTATE_CONTAINER_ID), false);
});

test('WEB-03 state 4: free region boxes translate with scroll only outside fullPage mode', () => {
  const env = annotateEnv({ innerWidth: 1180, innerHeight: 820 });
  env.render({
    containerId: ANNOTATE_CONTAINER_ID,
    styles: SEVERITY_STYLES,
    items: [{ box: { x: 40, y: 200, width: 80, height: 30 }, label: '自由区域', severity: 'info' }],
  });
  const root = env.byId.get(ANNOTATE_CONTAINER_ID);
  env.window.scrollY = 120;
  env.window.scrollX = 15;
  root.__aapRefresh();
  const boxEl = root.children.find(node => node.attrs['data-aap-severity'] === 'info');
  assert.equal(boxEl.style.left, '23px');
  assert.equal(boxEl.style.top, '78px');

  const full = annotateEnv({ innerWidth: 1180, innerHeight: 820, scrollX: 15, scrollY: 120, scrollWidth: 1180, scrollHeight: 2000 });
  full.render({
    containerId: ANNOTATE_CONTAINER_ID,
    styles: SEVERITY_STYLES,
    fullPage: true,
    items: [{ box: { x: 40, y: 200, width: 80, height: 30 }, label: '整页区域', severity: 'info' }],
  });
  const fullRoot = full.byId.get(ANNOTATE_CONTAINER_ID);
  full.window.scrollY = 500;
  fullRoot.__aapRefresh();
  const fullBox = fullRoot.children.find(node => node.attrs['data-aap-severity'] === 'info');
  assert.equal(fullBox.style.left, '53px');
  assert.equal(fullBox.style.top, '318px');
});

test('WEB-03 state 5: failed annotation rendering leaves no overlay residue', () => {
  const env = annotateEnv({ innerWidth: 1180, innerHeight: 820 });
  env.addTarget('#a', { left: 20, top: 30, width: 100, height: 40 });
  env.addTarget('#b', { left: 20, top: 120, width: 100, height: 40 });
  const create = env.document.createElement;
  let spans = 0;
  env.document.createElement = tag => {
    if (tag === 'span' && ++spans === 2) throw new Error('synthetic label failure');
    return create(tag);
  };
  assert.throws(() => env.render({
    containerId: ANNOTATE_CONTAINER_ID,
    styles: SEVERITY_STYLES,
    items: [
      { selector: '#a', label: 'A', severity: 'bug' },
      { selector: '#b', label: 'B', severity: 'bug' },
    ],
  }), /synthetic label failure/);
  assert.equal(env.body.children.some(node => node.id === ANNOTATE_CONTAINER_ID), false);
  assert.equal(env.byId.has(ANNOTATE_CONTAINER_ID), false);
});

test('WEB-03 state 6: annotation overlay enters the top layer above modal dialogs and open popovers', () => {
  const modalEnv = annotateEnv({ innerWidth: 1440, innerHeight: 900, modalOpen: true });
  modalEnv.addTarget('#in-modal', { left: 100, top: 100, width: 120, height: 36 });
  modalEnv.render({
    containerId: ANNOTATE_CONTAINER_ID,
    styles: SEVERITY_STYLES,
    items: [{ selector: '#in-modal', label: '弹窗内目标', severity: 'info' }],
  });
  const modalRoot = modalEnv.byId.get(ANNOTATE_CONTAINER_ID);
  assert.ok(modalEnv.modal.children.includes(modalRoot), 'overlay mounts inside the modal top layer');
  assert.equal(modalRoot.popoverShown, true);

  const popEnv = annotateEnv({ innerWidth: 1440, innerHeight: 900, popoverOpen: true });
  popEnv.addTarget('#t', { left: 100, top: 100, width: 120, height: 36 });
  popEnv.render({
    containerId: ANNOTATE_CONTAINER_ID,
    styles: SEVERITY_STYLES,
    items: [{ selector: '#t', label: '浮层目标', severity: 'info' }],
  });
  const popRoot = popEnv.byId.get(ANNOTATE_CONTAINER_ID);
  assert.equal(popRoot.popoverShown, true);
  assert.ok(popEnv.body.children.includes(popRoot));
});

test('WEB-03 state 7: guide overlay clips and places cards inside the visual viewport under pinch zoom', () => {
  const env = guideEnv({
    innerWidth: 800, innerHeight: 600,
    visualViewport: { width: 400, height: 300, scale: 2, offsetLeft: 200, offsetTop: 100 },
  });
  env.targets.set('#item', {
    isConnected: true, matches: () => true, scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 450, top: 250, right: 510, bottom: 290, width: 60, height: 40 }),
  });
  const result = env.render({
    containerId: GUIDE_CONTAINER_ID,
    themes: GUIDE_STYLE_THEME,
    interactiveNext: true,
    markers: [{ selector: '#item', title: '弹窗按钮' }],
  });
  assert.equal(result.count, 1);
  assert.equal(env.nodes.frame.style.display, 'block');
  assert.equal(parseInt(env.nodes.frame.style.left, 10), 446);
  const left = parseInt(env.nodes.card.style.left, 10);
  const top = parseInt(env.nodes.card.style.top, 10);
  assert.ok(left >= 210 && left + 239 <= 590, `card x ${left}`);
  assert.ok(top >= 110 && top + 124 <= 390, `card y ${top}`);
});

test('WEB-03 state 8: guide overlay enters the top layer above modals and tolerates missing themes', () => {
  const env = guideEnv({ innerWidth: 800, innerHeight: 600, modalOpen: true });
  env.render({
    containerId: GUIDE_CONTAINER_ID,
    themes: GUIDE_STYLE_THEME,
    markers: [{ box: { x: 20, y: 30, width: 120, height: 40 }, step: '1', title: '步骤' }],
  });
  const root = env.byId.get(GUIDE_CONTAINER_ID);
  assert.ok(env.modal.children.includes(root), 'guide mounts inside the modal top layer');
  assert.equal(root.popoverShown, true);
  env.clear();
  assert.equal(root.removed, true);
  assert.doesNotThrow(() => env.render({
    containerId: GUIDE_CONTAINER_ID,
    markers: [{ box: { x: 20, y: 30, width: 120, height: 40 }, step: '1', title: '无主题' }],
  }));
});

test('WEB-03 state 9: guide anchor hides instead of following a replacement element', () => {
  const env = guideEnv({ innerWidth: 800, innerHeight: 600 });
  const original = {
    isConnected: true, matches: () => true, scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 40, top: 60, right: 100, bottom: 100, width: 60, height: 40 }),
  };
  env.targets.set('#item', original);
  const result = env.render({
    containerId: GUIDE_CONTAINER_ID,
    themes: GUIDE_STYLE_THEME,
    interactiveNext: true,
    markers: [{ selector: '#item', title: '目标' }],
  });
  assert.equal(result.count, 1);
  original.isConnected = false;
  env.targets.set('#item', {
    isConnected: true, matches: () => true,
    getBoundingClientRect: () => ({ left: 500, top: 400, right: 560, bottom: 440, width: 60, height: 40 }),
  });
  env.listeners.get('raf')?.();
  assert.equal(env.nodes.frame.style.display, 'none');
  assert.equal(env.nodes.missing.style.display, 'block');
});

test('WEB-03 state 10: review verification marks modal occlusion and zoom changes as incomparable', () => {
  const env = auditEnv();
  const baseline = env.run({ op: 'bind', marks: [{ id: 'w', selector: '#cta', expected: { width: 120 } }] });
  assert.equal(baseline.issues[0].status, 'open');
  assert.equal(baseline.issues[0].reason, undefined);
  const verify = () => env.run({ ...baseline, op: 'verify' }).issues[0];

  let result = verify();
  assert.equal(result.status, 'resolved');
  assert.equal(result.reason, null);
  assert.equal(result.comparison.passed, true);

  env.page.modalOpen = true;
  result = verify();
  assert.equal(result.status, 'needs_review');
  assert.equal(result.reason, 'target_occluded');
  assert.equal(result.comparison.comparable, false);
  assert.equal(result.comparison.passed, null);
  env.page.modalOpen = false;

  env.page.visualViewport.scale = 1.5;
  env.page.visualViewport.offsetLeft = 40;
  result = verify();
  assert.equal(result.status, 'needs_review');
  assert.equal(result.reason, 'context_changed');
  assert.equal(result.comparison.comparable, false);
  env.page.visualViewport = { width: 1440, height: 900, scale: 1, offsetLeft: 0, offsetTop: 0 };

  env.first.rect.width = 0;
  result = verify();
  assert.equal(result.reason, 'target_missing_hidden_or_ambiguous');
  env.first.rect.width = 120;

  env.rows.length = 0;
  result = verify();
  assert.equal(result.status, 'needs_review');
  assert.equal(result.reason, 'target_missing_hidden_or_ambiguous');
});

test('WEB-03 state 11: missing marks never re-bind to a replacement selector', () => {
  const env = auditEnv();
  const baseline = env.run({
    op: 'bind',
    marks: [{ id: 'gone', selector: '#cta', missing: true, expected: { width: 120 } }],
  });
  assert.equal(baseline.issues[0].status, 'needs_review');
  assert.equal(baseline.issues[0].reason, 'target_unavailable');
  assert.equal(baseline.marks[0].missing, true);
});

test('WEB-03 state 12: review ink binds selector marks to the original node and hides missing targets', () => {
  const env = inkEnv();
  env.run('render', {
    marks: [{ id: 'm', kind: 'rect', selector: '#buy', box: { x: 4, y: 9, width: 20, height: 30 } }],
  });
  assert.equal(env.run('list').marks[0].box.x, 4);

  env.rect.x = 30;
  env.rect.y = 40;
  let state = env.run('list');
  assert.equal(state.marks[0].box.x, 30);
  assert.equal(state.marks[0].box.y, 40);

  env.original.isConnected = false;
  env.setCurrent({ isConnected: true, id: 'buy', getBoundingClientRect: () => ({ x: 300, y: 400, width: 20, height: 30 }) });
  state = env.run('list');
  assert.equal(state.marks[0].missing, true);
  assert.equal(state.marks[0].box.x, 30, 'replacement element must not steal the mark');
  assert.equal(state.marks[0].box.y, 40);

  env.original.isConnected = true;
  env.setCurrent(env.original);
  state = env.run('list');
  assert.ok(!state.marks[0].missing);
  assert.equal(state.marks[0].box.x, 30);
});

test('WEB-03 state 13: guide box anchors re-clamp when visualViewport offset changes and detach listeners', () => {
  const env = guideEnv({
    innerWidth: 800, innerHeight: 600,
    visualViewport: { width: 400, height: 300, scale: 2, offsetLeft: 0, offsetTop: 0 },
  });
  env.render({
    containerId: GUIDE_CONTAINER_ID,
    themes: GUIDE_STYLE_THEME,
    markers: [{ box: { x: 20, y: 30, width: 120, height: 40 }, step: '1', title: '自由框' }],
  });
  assert.equal(typeof env.listeners.get('visualViewport:scroll'), 'function');
  assert.equal(typeof env.listeners.get('visualViewport:resize'), 'function');
  const before = parseInt(env.nodes.card.style.left, 10);
  assert.ok(before >= 10 && before + 239 <= 390, `initial card x ${before}`);
  env.window.visualViewport.offsetLeft = 300;
  env.window.visualViewport.offsetTop = 100;
  env.listeners.get('visualViewport:scroll')();
  const left = parseInt(env.nodes.card.style.left, 10);
  const top = parseInt(env.nodes.card.style.top, 10);
  assert.ok(left >= 310 && left + 239 <= 690, `offset card x ${left}`);
  assert.ok(top >= 110 && top + 124 <= 390, `offset card y ${top}`);
  env.clear();
  assert.equal(env.listeners.has('visualViewport:scroll'), false);
  assert.equal(env.listeners.has('visualViewport:resize'), false);
});

test('WEB-03 state 14: annotation visibility hidden, display none and opacity zero targets are reported missing', () => {
  const env = annotateEnv({ innerWidth: 800, innerHeight: 600 });
  env.addTarget('#visible', { left: 20, top: 30, width: 100, height: 40 });
  env.addTarget('#visibility-hidden', { left: 20, top: 100, width: 100, height: 40 }, { visibility: 'hidden', opacity: '1' });
  env.addTarget('#opacity-zero', { left: 20, top: 170, width: 100, height: 40 }, { visibility: 'visible', opacity: '0' });
  env.addTarget('#display-none', { left: 20, top: 240, width: 100, height: 40 }, { display: 'none', visibility: 'visible', opacity: '1' });
  const result = env.render({
    containerId: ANNOTATE_CONTAINER_ID,
    styles: SEVERITY_STYLES,
    items: [
      { selector: '#visible', label: '可见', severity: 'bug' },
      { selector: '#visibility-hidden', label: 'visibility', severity: 'warning' },
      { selector: '#opacity-zero', label: 'opacity', severity: 'ok' },
      { selector: '#display-none', label: 'display', severity: 'info' },
    ],
  });
  assert.equal(result.placed.length, 1);
  assert.deepEqual(Array.from(result.missing, item => [item.index, item.reason]), [
    [2, 'target_hidden'],
    [3, 'target_hidden'],
    [4, 'target_hidden'],
  ]);
});

test('WEB-03 state 15: annotation rebuild disposes the previous overlay and all-missing renders leave no listeners', () => {
  const env = annotateEnv({
    innerWidth: 800, innerHeight: 600,
    visualViewport: { width: 400, height: 300, scale: 2, offsetLeft: 0, offsetTop: 0 },
  });
  env.addTarget('#item', { left: 20, top: 30, width: 100, height: 40 });
  env.render({
    containerId: ANNOTATE_CONTAINER_ID,
    styles: SEVERITY_STYLES,
    items: [{ selector: '#item', label: 'A', severity: 'bug' }],
  });
  const first = env.byId.get(ANNOTATE_CONTAINER_ID);
  assert.equal(typeof first.__aapDispose, 'function');
  assert.equal(env.listeners.size, 4);
  let disposed = 0;
  const originalDispose = first.__aapDispose;
  first.__aapDispose = () => { disposed += 1; originalDispose(); };
  const empty = env.render({
    containerId: ANNOTATE_CONTAINER_ID,
    styles: SEVERITY_STYLES,
    items: [{ selector: '#missing', label: '缺失', severity: 'warning' }],
  });
  assert.equal(empty.placed.length, 0);
  assert.equal(empty.missing.length, 1);
  assert.equal(disposed, 1, 'rebuild must dispose the previous overlay');
  assert.equal(first.removed, true);
  assert.equal(env.byId.has(ANNOTATE_CONTAINER_ID), false);
  assert.equal(env.listeners.size, 0, 'all-missing render must not leave listeners behind');
  env.render({
    containerId: ANNOTATE_CONTAINER_ID,
    styles: SEVERITY_STYLES,
    items: [{ selector: '#missing', label: '缺失', severity: 'warning' }],
  });
  assert.equal(env.listeners.size, 0);
});

test('WEB-03 state 16: direct browser_inspect fails on all-missing annotations with or without screenshot capture', async t => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'aap-web03-inspect-'));
  const prevDataDir = process.env.AAP_DATA_DIR;
  const prevStateDb = process.env.AAP_STATE_DB;
  process.env.AAP_DATA_DIR = tempRoot;
  process.env.AAP_STATE_DB = path.join(tempRoot, 'state', 'aap.db');
  t.after(async () => {
    if (prevDataDir === undefined) delete process.env.AAP_DATA_DIR;
    else process.env.AAP_DATA_DIR = prevDataDir;
    if (prevStateDb === undefined) delete process.env.AAP_STATE_DB;
    else process.env.AAP_STATE_DB = prevStateDb;
    delete globalThis.__aapWeb03InspectSessionFactory;
    await rm(tempRoot, { recursive: true, force: true });
  });
  const origin = 'https://example.test';
  let screenshotCalls = 0;
  globalThis.__aapWeb03InspectSessionFactory = () => ({
    page: {
      url: () => origin + '/page',
      goto: async () => ({ status: 200 }),
      evaluate: async (fn, arg) => {
        if (typeof fn === 'string') return { currentUrl: origin + '/page', readyState: 'complete', hasMainContent: true };
        if (fn?.name === 'renderAnnotationsInPage') {
          return { placed: [], missing: [{ index: 1, label: '缺失目标', reason: 'target_not_found' }] };
        }
        return {};
      },
      snapshot: async () => ({ formattedTree: '[0-1] button' }),
      sendCDP: async method => {
        if (method === 'Page.captureScreenshot') screenshotCalls += 1;
        return { data: Buffer.from('fake-png').toString('base64') };
      },
    },
    getDiagnostics: async () => ({}),
    finish: async () => ({ status: 'closed' }),
  });
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './stagehand-native-client.mjs' && context.parentURL?.includes('direct-tools.mjs')) {
        const source = [
          'export async function probeNativeProvider() { return { reachable: true }; }',
          'export async function notifyNativeProviderHeaderSync() { return { synced: false, reason: "mock" }; }',
          'export async function listNativeBrowserTabs() { return { ok: true, provider: "web03-test", focusedWindowId: 1, tabs: [] }; }',
          'export async function connectStagehandNative() { return globalThis.__aapWeb03InspectSessionFactory(); }',
        ].join('\n');
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  let registerDirectBrowserTools;
  try {
    ({ registerDirectBrowserTools } = await import('./direct-tools.mjs?web03=1'));
  } finally {
    hooks.deregister();
  }
  const { z } = await import('zod');
  const tools = new Map();
  registerDirectBrowserTools({
    server: { registerTool: (name, meta, handler) => tools.set(name, { meta, handler }) },
    config: {
      browserProviders: [{ name: 'web03-test', transport: 'stagehand-native', default: true, enabled: true, origins: [origin] }],
    },
    configFile: path.join(tempRoot, 'local.json'),
    recoveryRoot: path.join(tempRoot, 'recovery'),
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
  const inspect = tools.get('browser_inspect').handler;
  for (const captureScreenshot of [false, true]) {
    const res = await inspect({
      startUrl: origin + '/page',
      captureScreenshot,
      annotations: [{ selector: '#missing', label: '缺失目标' }],
    }, { signal: new AbortController().signal });
    assert.equal(res.isError, true, `captureScreenshot=${captureScreenshot} must fail on all-missing annotations`);
    assert.match(res.content[0].text, /No annotation targets were visible in the viewport/);
    assert.match(res.content[0].text, /target_not_found/);
  }
  assert.equal(screenshotCalls, 0, 'all-missing annotations must not silently capture an unannotated screenshot');
});
