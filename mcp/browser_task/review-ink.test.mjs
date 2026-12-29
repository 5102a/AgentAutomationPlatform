import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { reviewInk } from './review-ink.mjs';

function fixture() {
  const elements = [], fills = [], captions = [];
  const ctx = new Proxy({
    fillRect(...args) { fills.push({ args, alpha: this.globalAlpha, color: this.fillStyle }); },
    clearRect() { fills.length = 0; captions.length = 0; },
    measureText(text) { return { width: text.length * 8 }; },
    fillText(text,x,y) { captions.push({text,x,y}); },
  }, { get: (obj, key) => obj[key] ?? (() => {}) });
  function createElement(tag) {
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
  }
  const root = createElement('html');
  const events = {};
  const addEventListener = (type, fn) => { events[type] = fn; };
  const button = { isConnected: true, id: 'buy', getBoundingClientRect: () => ({ x: 4, y: 9, width: 20, height: 30 }) };
  const document = {
    addEventListener, documentElement: root, createElement, createElementNS: (_,tag) => createElement(tag), getElementById: id => elements.find(e => e.id === id && e.isConnected),
    elementsFromPoint: () => [button], querySelectorAll: () => [button], querySelector: selector => selector === '#buy' ? button : null,
  };
  class Observer { observe() {} disconnect() {} }
  const env = {
    document, window: { addEventListener }, requestAnimationFrame: fn => { fn(); }, CSS: { escape: s => s },
    MutationObserver: Observer, ResizeObserver: Observer, AbortController, structuredClone,
    innerWidth: 800, innerHeight: 600, scrollX: 0, scrollY: 0,
  };
  const invoke = runInNewContext('(' + reviewInk.toString() + ')', env);
  const run = (op = 'list', opts) => invoke({ op, ...opts });
  const click = key => elements.find(e => (e.dataset.action || e.dataset.tool) === key).onclick();
  function stroke(x, y, endX = x, endY = y) {
    const canvas = elements.find(e => e.tag === 'canvas');
    canvas.onpointerdown({ clientX: x, clientY: y, preventDefault() {} });
    canvas.onpointerup({ clientX: endX, clientY: endY });
  }
  function pointer(type, pointerId, x = 0) {
    const canvas = elements.find(e => e.tag === 'canvas');
    const handler = type === 'lostpointercapture' ? 'onlostpointercapture' : 'onpointer' + type;
    canvas[handler]({ pointerId, clientX: x, clientY: x, preventDefault() {} });
    return canvas.style.cursor;
  }
  return { env, root, run, fills, click, stroke, captions, pointer, events };
}

test('capture hides editing chrome, preserves opaque redactions and does not surrender human control', () => {
  const { run, root, fills, click } = fixture();
  const box = { x: 7, y: 11, width: 44, height: 33 };
  const marks = [{ kind: 'mask', box, expected: 'keep', id: 'm' }, { kind: 'redact', opacity: 0.1, box }];
  run('open', { marks });
  assert.equal(run('hide').marks[0].expected, 'keep');
  assert.equal(fills.length, 2);
  run('hideAll');
  assert.deepEqual(fills, [{ args: [7, 11, 45, 34], alpha: 1, color: '#000' }]);
  assert.equal(root['data-aap-annotation-lock'], 'true');
  run('restore');
  assert.equal(fills.length, 2);
  click('collapse');
  assert.equal(root['data-aap-annotation-lock'], undefined);
  click('collapse');
  run('clear');
  assert.equal(root['data-aap-annotation-lock'], undefined);
  assert.equal(run().marks.length, 0);
});

test('pick, resize a drawing, undo after scroll and redo with stable IDs', () => {
  const { env, run, stroke, click } = fixture();
  run('open');
  stroke(8, 10);
  assert.equal(run().marks[0].selector, '#buy');
  click('rect');
  stroke(100, 100, 140, 160);
  click('select');
  stroke(140, 160, 180, 200);
  assert.equal(run().marks[1].box.width, 80);
  env.scrollY = 15;
  click('undo');
  const [, mark] = run().marks;
  assert.equal(mark.box.width, 40);
  assert.equal(mark.box.y, 85);
  assert.equal(run().marks[0].box.y, 9);
  click('redo');
  assert.equal(run().marks[1].id, mark.id);
  assert.equal(run().marks[1].box.height, 100);
});

test('parent selection and undo/redo follow the bound nodes, never a replacement with the same selector', () => {
  const { env, run, click, stroke } = fixture();
  const child = env.document.querySelector('#buy');
  const parent = { id: 'panel', getBoundingClientRect: () => ({ x: 0, y: 0, width: 350, height: 80 }) };
  child.parentElement = parent;
  run('open');
  stroke(8, 10);
  click('parent');
  assert.equal(run().marks[0].selector, '#panel');
  assert.equal(run().marks[0].box.width, 350);
  click('undo');
  assert.equal(run().marks[0].box.width, 20);
  click('redo');
  assert.equal(run().marks[0].box.width, 350);
  child.isConnected = false;
  env.document.querySelector = () => parent;
  click('undo');
  assert.equal(run().marks[0].missing, true);
});

test('multi-click drawing stays provisional until finished and supports copy and erase', () => {
  const { run, stroke, click } = fixture();
  run('open', { tool: 'polygon' });
  stroke(10, 10);
  stroke(20, 10);
  stroke(20, 20);
  assert.equal(run().marks.length, 0);
  click('finish');
  click('copy');
  const [a, b] = run().marks;
  assert.notEqual(a.id, b.id);
  assert.equal(b.points[0].x, 26);
  click('eraser');
  stroke(10, 10);
  assert.equal(run().marks[0].id, b.id);
});

test('freeze isolates screenshot coordinates from changing DOM until explicit cleanup', async () => {
  const { run, env, click, root, stroke } = fixture();
  let closed = false;
  Object.assign(env, {
    atob, Blob, createImageBitmap: async () => ({
      width: 800, height: 600, close() { closed = true; },
    }),
  });
  const box = { x: 20, y: 30, width: 50, height: 60 };
  const state = await run('open', {
    frozenPng: 'YWJj', marks: [{ kind: 'rect', selector: '#buy', box, target: { id: 'buy' } }],
  });
  assert.ok(closed);
  assert.equal(state.frozen, true);
  assert.equal(state.domBinding, false);
  assert.equal(state.tool, 'rect');
  assert.equal(state.marks[0].selector, undefined);
  assert.equal(state.marks[0].target, undefined);
  assert.equal(state.frozenPng, undefined);
  stroke(100, 50, 140, 110);
  env.scrollY = 40;
  click('done');
  const capture = run('hideAll');
  assert.equal(root['data-aap-annotation-lock'], 'true');
  assert.equal(capture.viewport.scrollY, 0);
  assert.deepEqual({ ...capture.marks[0].box }, box);
  assert.equal(capture.marks[1].box.y, 50);
  assert.equal(capture.marks[1].domBinding, false);
  run('restore');
  click('unfreeze');
  assert.equal(root['data-aap-annotation-lock'], undefined);
  assert.equal(run().frozen, false);
  assert.equal(run().marks[1].domBinding, false);
});

test('phone labels stay visible when full-width overflow leaves no side gutters', () => {
  const { run, env, captions } = fixture();
  env.window.visualViewport = {width:375, height:812, addEventListener() {}};
  run('render',{marks:[
    {kind:'rect',caption:true,label:'#1 page',box:{x:0,y:0,width:465,height:540}},
    {kind:'rect',caption:true,label:'#2 control',box:{x:338,y:20,width:18,height:18}},
  ]});
  assert.deepEqual(captions.map(c=>c.text),['1','2']);
  assert.ok(captions.every(c=>c.x+16<=375 && c.y>=12 && c.y<=800));
  assert.ok(Math.abs(captions[0].x-captions[1].x)>=28 || Math.abs(captions[0].y-captions[1].y)>=24);
});

test('only the initiating pointer can change or commit a stroke, and editing shortcuts wait', () => {
  const { run, pointer, events } = fixture();
  run('open', { tool: 'pen' });
  pointer('down', 1, 10);
  pointer('move', 2, 400);
  pointer('up', 2, 400);
  pointer('cancel', 2);
  assert.equal(run().marks.length, 0);
  for (const key of ['Enter', 'v', 'Delete', 'z']) {
    let prevented = false;
    events.keydown({ key, ctrlKey: key === 'z', preventDefault() { prevented = true; }, stopPropagation() {} });
    assert.equal(prevented, true);
  }
  pointer('up', 1, 50);
  assert.equal(run().marks.length, 1);
  assert.equal(run().marks[0].box.width, 40);
});

test('lost capture, blur, escape and hidden document restore edits without consuming redo', () => {
  const { run, pointer, events, stroke, click, env } = fixture();
  run('open', { tool: 'rect' });
  stroke(10, 10, 60, 60);
  stroke(70, 70, 90, 90);
  click('undo');
  click('select');
  pointer('down', 1, 20);
  pointer('move', 1, 40);
  assert.equal(run().marks[0].box.x, 30);
  pointer('lostpointercapture', 1);
  assert.equal(run().marks[0].box.x, 10);
  click('eraser');
  for (const cancel of [
    () => pointer('cancel', 2),
    () => events.blur(),
    () => events.keydown({ key: 'Escape', stopPropagation() {}, preventDefault() {} }),
    () => { env.document.hidden = true; events.visibilitychange(); env.document.hidden = false; },
  ]) {
    pointer('down', 2, 20);
    assert.equal(run().marks.length, 0);
    cancel();
    pointer('up', 2, 20);
    assert.equal(run().marks.length, 1);
  }
  stroke(300, 300);
  click('redo');
  assert.equal(run().marks.length, 2);
  stroke(20, 20);
  assert.equal(run().marks.length, 1);
  click('undo');
  assert.equal(run().marks.length, 2);
});

test('normal capture release keeps polyline vertices, blur discards a pending draft', () => {
  const { run, pointer, click, events } = fixture();
  run('open', { tool: 'polyline' });
  for (const x of [10, 30, 50]) {
    pointer('down', 1, x);
    pointer('up', 1, x);
    pointer('lostpointercapture', 1);
    if (x === 10) events.blur();
  }
  click('finish');
  assert.equal(run().marks[0].points.length, 2);
  assert.equal(run().marks[0].points[0].x, 30);
});

test('scroll clears hover until a new hit test', () => {
  const { run, pointer, fills, events } = fixture();
  run('open');
  pointer('move', 1, 10);
  assert.equal(fills.length, 1);
  events.scroll({ type: 'scroll' });
  assert.equal(fills.length, 0);
  pointer('move', 1, 12);
  assert.equal(fills.length, 1);
});

test('move cursor reflects actual hit, resize handle and release outside the drawing', () => {
  const { run, pointer, click, stroke } = fixture();
  run('open', { tool: 'rect' });
  stroke(10, 10, 60, 60);
  click('select');
  assert.equal(pointer('move', 1, 90), 'default');
  assert.equal(pointer('move', 1, 20), 'move');
  assert.equal(pointer('move', 1, 60), 'nwse-resize');
  pointer('down', 1, 60);
  assert.equal(pointer('move', 1, 100), 'nwse-resize');
  assert.equal(pointer('cancel', 1), 'default');
  assert.equal(pointer('move', 1, 100), 'default');
});
