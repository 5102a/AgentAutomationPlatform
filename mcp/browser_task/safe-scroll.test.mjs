import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  measureClipSelectorInPage,
  resolveXPathGeometryInPage,
  scrollElementIntoViewSafe,
} from './safe-scroll.mjs';
import { runBrowserBatch } from './browser-batch.mjs';
import { browserTargetIdentity } from './stagehand/facade/target-identity.js';

function createDomFixture({
  viewport = { width: 1920, height: 900 },
  shellOverflowX = 'hidden',
  shellOverflowY = 'hidden',
  drawerOverflowY = 'auto',
  drawerScrollHeight = 1600,
  drawerClientHeight = 800,
  targetRect = { left: 1560, top: 200, width: 280, height: 36 },
  drawerRect = { left: 1440, top: 56, width: 480, height: 844 },
  mutateShellScrollLeftOnScrollIntoView = 420,
  mutateDrawerScrollTopOnScrollIntoView = 320,
} = {}) {
  const styles = new Map();
  const scrollCalls = [];

  const docEl = {
    nodeType: 1,
    tagName: 'HTML',
    scrollLeft: 0,
    scrollTop: 0,
    clientWidth: viewport.width,
    clientHeight: viewport.height,
    scrollWidth: viewport.width,
    scrollHeight: viewport.height,
    parentElement: null,
  };
  const body = {
    nodeType: 1,
    tagName: 'BODY',
    scrollLeft: 0,
    scrollTop: 0,
    clientWidth: viewport.width,
    clientHeight: viewport.height,
    scrollWidth: viewport.width,
    scrollHeight: viewport.height,
    parentElement: docEl,
  };
  const shell = {
    nodeType: 1,
    tagName: 'MAT-SIDENAV-CONTAINER',
    className: 'app-side-nav-container',
    scrollLeft: 0,
    scrollTop: 0,
    clientWidth: viewport.width,
    clientHeight: viewport.height,
    scrollWidth: viewport.width + 480,
    scrollHeight: viewport.height,
    parentElement: body,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: viewport.width, bottom: viewport.height, width: viewport.width, height: viewport.height }),
  };
  const drawer = {
    nodeType: 1,
    tagName: 'DIV',
    className: 'ix-slide-in-drawer',
    scrollLeft: 0,
    scrollTop: 0,
    clientWidth: drawerRect.width,
    clientHeight: drawerClientHeight,
    scrollWidth: drawerRect.width,
    scrollHeight: drawerScrollHeight,
    parentElement: shell,
    getBoundingClientRect: () => ({
      left: drawerRect.left,
      top: drawerRect.top,
      right: drawerRect.left + drawerRect.width,
      bottom: drawerRect.top + drawerRect.height,
      width: drawerRect.width,
      height: drawerRect.height,
    }),
  };

  let curRect = { ...targetRect };
  const win = {
    innerWidth: viewport.width,
    innerHeight: viewport.height,
    scrollX: 0,
    scrollY: 0,
    getComputedStyle: node => ({ display: 'block', visibility: 'visible', opacity: '1', overflowX: 'visible', overflowY: 'visible', ...(styles.get(node) || {}) }),
  };
  const doc = {
    nodeType: 9,
    documentElement: docEl,
    body,
    scrollingElement: docEl,
    defaultView: win,
  };
  docEl.ownerDocument = doc;
  body.ownerDocument = doc;
  shell.ownerDocument = doc;
  drawer.ownerDocument = doc;

  const target = {
    nodeType: 1,
    tagName: 'BUTTON',
    ownerDocument: doc,
    parentElement: drawer,
    getBoundingClientRect: () => ({
      x: curRect.left,
      y: curRect.top,
      left: curRect.left,
      top: curRect.top,
      right: curRect.left + curRect.width,
      bottom: curRect.top + curRect.height,
      width: curRect.width,
      height: curRect.height,
    }),
    scrollIntoView: opts => {
      scrollCalls.push(opts);
      // 模拟真实 Chromium：只要触发 scrollIntoView，就可能把外层 overflow:hidden 的 app-side-nav-container 横向滚偏
      shell.scrollLeft = mutateShellScrollLeftOnScrollIntoView;
      drawer.scrollTop = mutateDrawerScrollTopOnScrollIntoView;
      curRect = { ...curRect, top: 420 };
    },
  };

  styles.set(docEl, { overflowX: 'visible', overflowY: 'visible' });
  styles.set(body, { overflowX: 'visible', overflowY: 'visible' });
  styles.set(shell, { overflowX: shellOverflowX, overflowY: shellOverflowY });
  styles.set(drawer, { overflowX: 'hidden', overflowY: drawerOverflowY });

  return { doc, win, docEl, body, shell, drawer, target, styles, scrollCalls };
}

test('scrollElementIntoViewSafe skips scrolling when right-side target is already visible in viewport and scroll ancestors', () => {
  const f = createDomFixture({
    targetRect: { left: 1560, top: 200, width: 280, height: 36 },
  });
  const scrolled = scrollElementIntoViewSafe(f.target);
  assert.equal(scrolled, false);
  assert.equal(f.scrollCalls.length, 0);
  assert.equal(f.shell.scrollLeft, 0);
});

test('scrollElementIntoViewSafe uses inline:nearest and restores overflow-x:hidden ancestor scrollLeft while preserving vertical drawer scroll', () => {
  // 目标在抽屉下方（超出视口与抽屉底边），必须滚动抽屉，但绝不能让外层 overflow:hidden 容器被横向推偏
  const f = createDomFixture({
    targetRect: { left: 1560, top: 1180, width: 280, height: 36 },
    mutateShellScrollLeftOnScrollIntoView: 420,
    mutateDrawerScrollTopOnScrollIntoView: 360,
  });
  const scrolled = scrollElementIntoViewSafe(f.target);
  assert.equal(scrolled, true);
  assert.equal(f.scrollCalls.length, 1);
  assert.deepEqual(f.scrollCalls[0], { block: 'center', inline: 'nearest', behavior: 'instant' });
  assert.equal(f.shell.scrollLeft, 0, 'overflow-x:hidden outer container scrollLeft must be restored to 0');
  assert.equal(f.drawer.scrollTop, 360, 'overflow-y:auto drawer vertical scroll must be preserved');
});

test('scrollElementIntoViewSafe guards viewport overflow-x:hidden propagated from body to scrollingElement', () => {
  const f = createDomFixture({
    targetRect: { left: 1560, top: 1180, width: 280, height: 36 },
  });
  f.styles.set(f.body, { overflowX: 'hidden', overflowY: 'visible' });
  f.target.scrollIntoView = opts => {
    f.scrollCalls.push(opts);
    f.docEl.scrollLeft = 280;
    f.docEl.scrollTop = 500;
  };
  scrollElementIntoViewSafe(f.target);
  assert.equal(f.docEl.scrollLeft, 0, 'body overflow-x:hidden propagated to scrollingElement must be restored');
  assert.equal(f.docEl.scrollTop, 500, 'vertical document scroll must stay intact when overflow-y is visible');
});

test('scrollElementIntoViewSafe restores overflow:hidden ancestors across shadow DOM and same-origin iframe boundaries', () => {
  const outer = createDomFixture({
    targetRect: { left: 1500, top: 1200, width: 120, height: 30 },
  });
  const innerDocEl = { nodeType: 1, scrollLeft: 0, scrollTop: 0, clientWidth: 600, clientHeight: 400, parentElement: null };
  const innerWin = {
    innerWidth: 600,
    innerHeight: 400,
    parent: outer.win,
    frameElement: outer.drawer,
    getComputedStyle: () => ({ overflowX: 'visible', overflowY: 'visible' }),
  };
  const innerDoc = { nodeType: 9, documentElement: innerDocEl, body: innerDocEl, scrollingElement: innerDocEl, defaultView: innerWin };
  const shadowHost = { nodeType: 1, ownerDocument: innerDoc, parentElement: innerDocEl };
  const shadowRoot = { nodeType: 11, host: shadowHost };
  const btn = {
    nodeType: 1,
    ownerDocument: innerDoc,
    parentElement: null,
    getRootNode: () => shadowRoot,
    getBoundingClientRect: () => ({ left: 400, top: 700, right: 520, bottom: 730, width: 120, height: 30 }),
    scrollIntoView: () => {
      outer.shell.scrollLeft = 390;
    },
  };
  scrollElementIntoViewSafe(btn);
  assert.equal(outer.shell.scrollLeft, 0, 'outer document overflow:hidden container must be restored across iframe + shadow host');
});

test('browser_batch click keeps overflow-x:hidden app shell scrollLeft at 0 even when click/focus mutates it', async () => {
  const f = createDomFixture({
    targetRect: { left: 1560, top: 1180, width: 120, height: 36 },
  });
  let clicked = false;
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origLoc = globalThis.location;

  class MockHTMLElement {}
  class MockSVGElement {}
  class MockEvent { constructor(type, init) { this.type = type; Object.assign(this, init); } }

  let btnTop = 1180;
  const btn = Object.assign(new MockHTMLElement(), {
    nodeType: 1,
    tagName: 'BUTTON',
    isConnected: true,
    innerText: '添加',
    textContent: '添加',
    ownerDocument: f.doc,
    parentElement: f.drawer,
    matches: () => false,
    closest: () => null,
    getAttribute: () => null,
    getClientRects: () => [{ width: 120, height: 36 }],
    getBoundingClientRect: () => ({ left: 1560, top: btnTop, right: 1680, bottom: btnTop + 36, width: 120, height: 36 }),
    scrollIntoView: opts => {
      f.scrollCalls.push(opts);
      btnTop = 420;
      f.shell.scrollLeft = 415;
    },
    contains: other => other === btn,
    dispatchEvent: () => true,
    click: () => {
      clicked = true;
      // 即使浏览器原生 click 隐式聚焦再次改动 scrollLeft，也会在 click 结束后复位
      f.shell.scrollLeft = 415;
    },
  });

  f.win.HTMLElement = MockHTMLElement;
  f.win.SVGElement = MockSVGElement;
  f.win.PointerEvent = MockEvent;
  f.win.MouseEvent = MockEvent;
  f.doc.querySelector = () => btn;
  f.doc.querySelectorAll = () => [btn];
  f.doc.elementFromPoint = () => btn;

  globalThis.document = f.doc;
  globalThis.window = f.win;
  globalThis.location = new URL('http://nas.example.test/ui/credentials/users');

  try {
    const fakePage = {
      url: () => 'http://nas.example.test/ui/credentials/users',
      evaluate: async (fn, arg) => fn(arg),
    };
    // 1) selector click（走 browserTargetIdentity 快路径）
    const res1 = await runBrowserBatch(
      fakePage,
      [{ op: 'click', selector: '[data-test="add-user"]' }],
      'http://nas.example.test/ui/credentials/users',
      new AbortController().signal,
    );
    assert.equal(res1.steps[0].op, 'click');
    assert.equal(clicked, true);
    assert.equal(f.shell.scrollLeft, 0, 'browser_batch selector click must keep overflow-x:hidden shell scrollLeft=0');
    assert.equal(f.scrollCalls[0]?.inline, 'nearest');

    // 2) semantic target click（走 inspectOrSet 路径，对应侧边抽屉页点击「添加」）
    clicked = false;
    btnTop = 1180;
    f.scrollCalls.length = 0;
    const res2 = await runBrowserBatch(
      fakePage,
      [{ op: 'click', target: { text: '添加', exact: true } }],
      'http://nas.example.test/ui/credentials/users',
      new AbortController().signal,
    );
    assert.equal(res2.steps[0].op, 'click');
    assert.equal(clicked, true);
    assert.equal(f.shell.scrollLeft, 0, 'browser_batch semantic click must keep overflow-x:hidden shell scrollLeft=0');
    assert.equal(f.scrollCalls[0]?.inline, 'nearest');
  } finally {
    globalThis.document = origDoc;
    globalThis.window = origWin;
    globalThis.location = origLoc;
  }
});

test('browserTargetIdentity click and guarded finish restore overflow-x:hidden shell scrollLeft', () => {
  const f = createDomFixture({
    targetRect: { left: 1560, top: 1180, width: 120, height: 36 },
  });
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origLoc = globalThis.location;

  class MockHTMLElement {}
  class MockSVGElement {}
  class MockEvent { constructor(type, init) { this.type = type; Object.assign(this, init); } }

  const btn = Object.assign(new MockHTMLElement(), {
    nodeType: 1,
    tagName: 'BUTTON',
    isConnected: true,
    innerText: '保存',
    textContent: '保存',
    ownerDocument: f.doc,
    parentElement: f.drawer,
    matches: () => false,
    closest: () => null,
    getAttribute: () => null,
    setAttribute: () => {},
    removeAttribute: () => {},
    getClientRects: () => [{ width: 120, height: 36 }],
    getBoundingClientRect: () => ({ left: 1560, top: 420, right: 1680, bottom: 456, width: 120, height: 36 }),
    scrollIntoView: opts => {
      f.scrollCalls.push(opts);
      f.shell.scrollLeft = 430;
    },
    contains: other => other === btn,
    dispatchEvent: () => true,
    click: () => { f.shell.scrollLeft = 430; },
  });

  f.win.HTMLElement = MockHTMLElement;
  f.win.SVGElement = MockSVGElement;
  f.win.PointerEvent = MockEvent;
  f.win.MouseEvent = MockEvent;
  f.doc.querySelectorAll = () => [btn];
  f.doc.elementFromPoint = () => btn;
  f.doc.querySelector = () => null;

  globalThis.document = f.doc;
  globalThis.window = f.win;
  globalThis.location = new URL('http://nas.example.test/ui/credentials/users');

  try {
    // 1. 直接合成点击时，scrollLeft 必须保持 0（元素已在视口内则完全不滚动）
    const res1 = browserTargetIdentity({ selector: '#save', origin: 'http://nas.example.test', op: 'click', marker: 'm1' });
    assert.equal(res1, 'ok');
    assert.equal(f.shell.scrollLeft, 0);
    assert.equal(f.scrollCalls.length, 0);

    // 2. 元素在视口外需要滚动时，scrollIntoView 使用 inline:'nearest' 并复位 shell.scrollLeft
    let scrolledOnce = false;
    btn.getBoundingClientRect = () => (scrolledOnce
      ? { left: 1560, top: 420, right: 1680, bottom: 456, width: 120, height: 36 }
      : { left: 1560, top: 1200, right: 1680, bottom: 1236, width: 120, height: 36 });
    btn.scrollIntoView = opts => {
      scrolledOnce = true;
      f.scrollCalls.push(opts);
      f.shell.scrollLeft = 430;
    };
    const res2 = browserTargetIdentity({ selector: '#save', origin: 'http://nas.example.test', op: 'click', marker: 'm2' });
    assert.equal(res2, 'ok');
    assert.equal(f.shell.scrollLeft, 0);
    assert.equal(f.scrollCalls[0]?.inline, 'nearest');
  } finally {
    globalThis.document = origDoc;
    globalThis.window = origWin;
    globalThis.location = origLoc;
  }
});

test('measureClipSelectorInPage and resolveXPathGeometryInPage never shift overflow-x:hidden layout shell', () => {
  const f = createDomFixture({
    targetRect: { left: 1560, top: 1180, width: 280, height: 120 },
  });
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origXPathResult = globalThis.XPathResult;

  f.doc.querySelector = () => f.target;
  f.doc.evaluate = () => ({ singleNodeValue: f.target });
  globalThis.document = f.doc;
  globalThis.window = f.win;
  globalThis.XPathResult = { FIRST_ORDERED_NODE_TYPE: 9 };

  try {
    const clip = measureClipSelectorInPage({ selector: '.drawer-card', includeScrollOffset: true, minSize: 1 });
    assert.ok(clip && clip.width === 280 && clip.height === 120);
    assert.equal(f.shell.scrollLeft, 0);
    assert.equal(f.scrollCalls[0]?.inline, 'nearest');

    const pt = resolveXPathGeometryInPage({ xpath: '//button', mode: 'center' });
    assert.ok(pt && pt.x === 1700);
    assert.equal(f.shell.scrollLeft, 0);
  } finally {
    globalThis.document = origDoc;
    globalThis.window = origWin;
    globalThis.XPathResult = origXPathResult;
  }
});
