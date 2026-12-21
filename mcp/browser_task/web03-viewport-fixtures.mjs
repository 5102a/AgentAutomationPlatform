// Shared headless DOM fixtures for the WEB-03 high-zoom / modal / mobile
// viewport annotation and re-verification matrix. Pure in-memory fixtures:
// no browser, extension, desktop, network or user profile is touched.

import vm from 'node:vm';
import {
  ANNOTATE_CONTAINER_ID,
  clearAnnotationsInPage,
  renderAnnotationsInPage,
} from './annotate.mjs';
import {
  GUIDE_CONTAINER_ID,
  clearGuideInPage,
  renderGuideInPage,
} from './guide-overlay.mjs';
import { reviewAudit } from './review-audit.mjs';

export const MOBILE_390 = Object.freeze({ width: 390, height: 844, dpr: 3, mobilePlatform: 'android' });
export const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
export const DESKTOP_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const serialize = (fn, env) => vm.runInNewContext('(' + fn.toString() + ')', env);

export function annotateEnv({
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
  const makeNode = tag => ({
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
  });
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
  const addTarget = (key, rect, computedStyle = { visibility: 'visible', opacity: '1', display: 'block' }) => {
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

export function guideEnv({ innerWidth = 800, innerHeight = 600, modalOpen = false, visualViewport = null } = {}) {
  const nodes = {};
  const byId = new Map();
  const listeners = new Map();
  const window = {
    innerWidth, innerHeight,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    getComputedStyle: el => el?.computedStyle || { overflowY: 'visible' },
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

export function auditEnv({
  width = 1440, height = 900, dpr = 1,
  visualViewport = { width, height, scale: 1, offsetLeft: 0, offsetTop: 0 },
  mobile = false, ua = mobile ? ANDROID_UA : DESKTOP_UA,
  metaViewport = mobile ? 'width=device-width, initial-scale=1' : null,
  dark = false,
  targetRect = { x: 10, y: 20, width: 120, height: 24 },
  url = 'https://example.test/orders',
} = {}) {
  const rows = [];
  const modal = {
    localName: 'dialog', id: 'confirm', textContent: 'Confirm',
    contains: node => node === modal, querySelectorAll: () => [], matches: () => true, getAttribute: () => null,
  };
  const row = { textContent: 'row-1', getAttribute: () => null, closest: () => null };
  const box = { ...targetRect };
  const first = {
    localName: 'button', textContent: '确认', parentElement: row,
    getBoundingClientRect: () => box,
    getAttribute: () => null,
    hasAttribute: () => false,
    closest: css => css.includes('li,') ? row : null,
    matches: css => css.startsWith('button') || css === '*',
    contains: node => node === first,
    querySelector: () => null,
    querySelectorAll: () => [],
    checkVisibility: () => true,
  };
  rows.push(first);
  const root = {
    localName: 'html', textContent: '', parentElement: null,
    scrollWidth: width, clientWidth: width,
    getBoundingClientRect: () => ({ x: 0, y: 0, width, height }),
    getAttribute: () => null, closest: () => null,
    matches: css => css === 'html',
    contains: node => node === root || node === first,
    querySelectorAll: () => [],
  };
  const screen = mobile
    ? { width, height, orientation: { type: 'portrait-primary' } }
    : { width, height, orientation: { type: 'landscape-primary' } };
  const page = {
    document: {
      getElementById: () => null,
      getElementsByTagName: tag => tag === 'html' ? [root] : tag === 'button' ? rows : [],
      elementsFromPoint: (x, y) => page.hits(x, y),
      elementFromPoint: (x, y) => page.hits(x, y)[0] || null,
      querySelector: selector => selector === 'meta[name="viewport" i]'
        ? (metaViewport ? { content: metaViewport } : null)
        : selector === '#cta' && rows.includes(first) ? first : null,
      querySelectorAll: selector => selector === '#cta' && rows.includes(first) ? [first]
        : selector === 'html' ? [root]
          : selector === 'button,a[href],input,select,textarea,[role=button]' ? rows : [],
    },
    matchMedia: query => ({ matches:
      query === '(prefers-color-scheme: dark)' ? dark
        : query === '(pointer: coarse)' ? mobile
          : query === '(hover: hover)' ? !mobile
            : false }),
    location: { href: url },
    innerWidth: width, innerHeight: height, scrollX: 0, scrollY: 0, devicePixelRatio: dpr,
    visualViewport: visualViewport ? { ...visualViewport } : undefined,
    screen,
    navigator: { userAgent: ua, maxTouchPoints: mobile ? 5 : 0 },
    getComputedStyle: el => el?.computedStyle || { visibility: 'visible', padding: '2px', opacity: '1' },
    modalOpen: false,
    hits: () => page.modalOpen ? [modal, first] : [first],
  };
  const add = (name, text = '确认') => {
    const siblingRow = { textContent: name, getAttribute: () => null, closest: () => null };
    const el = {
      localName: 'button', textContent: text, parentElement: siblingRow,
      getBoundingClientRect: () => ({ x: 200, y: 20, width: 40, height: 20 }),
      getAttribute: () => null, hasAttribute: () => false,
      closest: css => css.includes('li,') ? siblingRow : null,
      matches: css => css.startsWith('button') || css === '*',
      contains: node => node === el,
      querySelector: () => null, querySelectorAll: () => [],
      checkVisibility: () => true,
    };
    rows.push(el);
    return el;
  };
  const run = options => vm.runInNewContext('(' + reviewAudit + ')(options)', { ...page, options });
  const setHits = nodes => {
    page.hits = nodes ? (() => nodes) : (() => page.modalOpen ? [modal, first] : [first]);
  };
  const setTargetRect = rect => { Object.assign(box, rect); };
  return { page, rows, first, modal, root, run, add, setHits, setTargetRect };
}
