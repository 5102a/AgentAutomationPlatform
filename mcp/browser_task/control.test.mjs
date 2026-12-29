import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { attachControl, controlInPage, pageControl } from './control.mjs';

function fixture(clock = performance) {
  const listeners = new Map();
  let tick;
  const el = () => ({
    style: {}, children: [], append(...nodes) { this.children.push(...nodes); },
    remove() { this.removed = true; }, addEventListener(type, fn) { this[type] = fn; },
    getAttribute() {}, setAttribute(name, value) { this[name] = value; },
    attachShadow({ mode }) { this.mode = mode; return this.panel = el(); },
  });
  const document = { visibilityState: 'visible', createElement: el, createElementNS: el, documentElement: el(), querySelector: () => null };
  const window = { addEventListener(type, fn) { listeners.set(type, fn); } };
  const execute = vm.runInNewContext('(' + controlInPage.toString() + ')', {
    window, document, performance: clock, location: { origin: 'https://fixture.test' }, AbortController,
    MutationObserver: class { observe() {} disconnect() {} }, setInterval(fn) { tick = fn; return 1; }, clearInterval() { tick = null; }, setTimeout,
  });
  const fire = (type, fields = {}) => listeners.get(type)({ type, isTrusted: true, ...fields });
  const inputs = [];
  const page = {
    evaluate: (_, args) => Promise.resolve(execute(args)),
    async sendCDP(method, args) {
      inputs.push(method);
      if (method === 'Input.insertText') fire('beforeinput', { data: args.text });
      if (args.type === 'mousePressed') fire('pointerdown', { clientX: args.x, clientY: args.y });
    },
  };
  return { fire, page, document, inputs, tick: () => tick?.(), probe: id => window[id].poll() };
}

test('AAP inputs are matched once, while visible human activity invalidates subsequent dispatch', async t => {
  const { page, fire, document, inputs } = fixture();
  const control = await attachControl(page);
  t.after(() => control.close());
  await page.sendCDP('Input.insertText', { text: 'abc' });
  await page.sendCDP('Input.dispatchMouseEvent', { type: 'mousePressed', x: 15, y: 25 });
  fire('pointerdown', { isTrusted: false });
  document.visibilityState = 'hidden';
  fire('wheel');
  document.visibilityState = 'visible';
  await control.check();
  fire('pointerdown', { clientX: 15, clientY: 25 });
  await assert.rejects(page.sendCDP('Input.insertText', { text: 'blocked' }), /TAKEOVER/);
  assert.deepEqual(inputs, ['Input.insertText', 'Input.dispatchMouseEvent', 'Input.cancelDragging', 'Input.dispatchMouseEvent']);
  assert.equal(control.status().epoch, 1);
  await control.close();
  assert.equal(pageControl(page), undefined);
});

test('delayed CDP input matches once only during its own dispatch', async t => {
  let now = 0;
  const { page, fire } = fixture({ now: () => now });
  const event = { clientX: 15, clientY: 25, pointerType: 'mouse', pointerId: 1 };
  page.sendCDP = async (method, args) => {
    now += 650;
    if (method === 'Input.insertText') fire('beforeinput', { data: args.text });
    if (args.type === 'mousePressed') fire('pointerdown', event);
    if (args.type === 'mouseReleased') fire('pointerup', event);
    if (args.type === 'keyDown') fire('keydown', { key: args.key });
    if (args.type === 'keyUp') fire('keyup', { key: args.key });
  };
  const control = await attachControl(page, { protectedTask: true });
  t.after(() => control.close());
  for (const type of ['mousePressed','mouseReleased']) await page.sendCDP('Input.dispatchMouseEvent', { type, x: 15, y: 25 });
  for (const type of ['keyDown','keyUp']) await page.sendCDP('Input.dispatchKeyEvent', { type, key: 'a' });
  await page.sendCDP('Input.insertText', { text: 'abc' });
  await control.check();
  fire('pointerup', event);
  await assert.rejects(control.check(), /TAKEOVER/);
});

test('rejected and unobserved input cannot consume a later trusted keystroke', async t => {
  for (const rejected of [true, false]) {
    const { page, fire } = fixture();
    page.sendCDP = async () => { if (rejected) throw Error('rejected'); };
    const control = await attachControl(page);
    t.after(() => control.close());
    const pending = page.sendCDP('Input.insertText', { text: 'abc' });
    if (rejected) await assert.rejects(pending, /rejected/);
    else await pending;
    fire('beforeinput', { data: 'abc' });
    await assert.rejects(control.check(), /TAKEOVER/);
  }
});

test('movement threshold, drag, held keys, composition and annotation lock prevent premature resumption', async t => {
  const { page, fire, probe, document } = fixture();
  const control = await attachControl(page);
  t.after(() => control.close());
  for (let i = 0; i < 3; i++) fire('pointermove');
  await control.check();
  fire('pointermove');
  await assert.rejects(control.check(), /TAKEOVER/);
  for (const [start, end] of [['pointerdown', 'pointerup'], ['keydown', 'keyup'], ['compositionstart', 'compositionend']]) {
    fire(start);
    assert.equal(probe(control.id).busy, true);
    fire(end);
    assert.equal(probe(control.id).busy, false);
  }
  document.documentElement.getAttribute = () => 'true';
  await assert.rejects(control.check(), /TAKEOVER/);
  assert.equal(control.status().state, 'locked');
});

test('unknown effects and protected tasks require reconciliation, emergency stop is irreversible', async () => {
  for (const protectedTask of [false, true]) {
    const { page, fire } = fixture();
    const control = await attachControl(page, { protectedTask });
    if (!protectedTask) control.uncertain();
    fire('wheel');
    await assert.rejects(control.recover(() => assert.fail()), /RECONCILE_REQUIRED/);
    control.command('pause');
    assert.equal(control.status().state, 'locked');
    fire('keydown', { altKey: true, shiftKey: true, code: 'KeyX' });
    await assert.rejects(control.check(), /STOPPED/);
    assert.equal(control.command('resume').state, 'stopped');
    await control.close();
  }
});

test('after quiet and stable intervals recover only from a fresh observation', async t => {
  const { page, fire } = fixture();
  const control = await attachControl(page, { signal: AbortSignal.timeout(8000) });
  t.after(() => control.close());
  fire('wheel');
  const started = performance.now();
  let observations = 0;
  const snapshot = await control.recover(() => { observations++; return 'human step completed'; });
  assert.ok(performance.now() - started >= 3000);
  assert.equal(observations, 1);
  assert.equal(snapshot, 'human step completed');
  assert.equal(control.status().state, 'active');
  await control.check();
});

test('native drag cancellation belongs to a matched pointer, queued movement does not mask human input', async t => {
  const { page, fire } = fixture();
  const control = await attachControl(page);
  t.after(() => control.close());
  await page.sendCDP('Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 10 });
  for (const x of [12, 16]) await page.sendCDP('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: 10, buttons: 1 });
  for (const x of [12, 16]) fire('pointermove', { clientX: x, clientY: 10, buttons: 1 });
  fire('dragstart');
  fire('pointercancel');
  await control.check();
  assert.equal(control.status().epoch, 0);
  fire('pointerdown', { clientX: 50, clientY: 20, pointerId: 33 });
  await assert.rejects(page.sendCDP('Input.insertText', { text: 'blocked' }), /TAKEOVER/);
  assert.equal(control.status().reason, 'pointerdown');
});

test('a human drag cancellation is never attributed to AAP', async t => {
  const { page, fire } = fixture();
  const control = await attachControl(page);
  t.after(() => control.close());
  fire('pointerdown', { pointerId: 2 });
  fire('dragstart');
  fire('pointercancel', { pointerId: 2 });
  await assert.rejects(control.check(), /TAKEOVER/);
  assert.equal(control.status().reason, 'pointercancel');
});

test('slow coalesced paths ignore only the planned mouse coordinates; physical clicks still interrupt', async t => {
  const { page, fire, probe } = fixture();
  const control = await attachControl(page);
  t.after(() => control.close());
  await control.check({ moves: [{ x: 1, y: 10, buttons: 1 }, { x: 22, y: 25, buttons: 1 }] });
  await new Promise(resolve => setTimeout(resolve, 405));
  fire('pointermove', { clientX: 22, clientY: 25, buttons: 1 });
  assert.equal(probe(control.id).seq, 0);
  fire('pointermove', { clientX: 22, clientY: 25, buttons: 1 });
  await assert.rejects(control.check(), /TAKEOVER/);
});

test('stop cancels only AAP-owned downs and never replays text or a click', async () => {
  const { page } = fixture();
  const calls = [];
  page.sendCDP = async (method, params) => { calls.push({ method, params }); };
  const control = await attachControl(page);
  await page.sendCDP('Input.dispatchKeyEvent', { type: 'keyDown', code: 'KeyB', key: 'b' });
  await page.sendCDP('Input.dispatchKeyEvent', { type: 'keyUp', code: 'KeyB', key: 'b' });
  await page.sendCDP('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', text: 'a', code: 'KeyA' });
  await page.sendCDP('Input.dispatchMouseEvent', { type: 'mousePressed', x: 55, y: 30, button: 'left' });
  control.command('stop');
  await assert.rejects(page.sendCDP('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 55, y: 30, button: 'left' }), /STOPPED/);
  await control.close();
  assert.deepEqual(calls.slice(4).map(c => c.method), ['Input.cancelDragging', 'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent']);
  assert.deepEqual(calls[5].params, { type: 'mouseReleased', button: 'left', x: -1, y: -1, buttons: 0, clickCount: 0 });
  assert.equal(calls[6].params.code, 'KeyA');
  assert.equal(calls[6].params.type, 'keyUp');
  assert.equal('text' in calls[6].params, false);
});

test('takeover during a pending down waits for its result and never releases a rejected down', async () => {
  for (const rejectDown of [false, true]) {
    const { page } = fixture();
    const calls = [];
    let acknowledge;
    const sent = new Promise(resolve => {
      page.sendCDP = async (_, params) => {
        calls.push(params.type);
        if (params.type === 'keyDown') {
          await new Promise(finish => { acknowledge = finish; resolve(); });
          if (rejectDown) throw new Error('rejected');
        }
      };
    });
    const control = await attachControl(page);
    const flight = page.sendCDP('Input.dispatchKeyEvent', { type: 'keyDown', code: 'ShiftLeft' });
    await sent;
    control.command('pause');
    acknowledge();
    if (rejectDown) await assert.rejects(flight, /rejected/);
    else await flight;
    await control.close();
    assert.deepEqual(calls, rejectDown ? ['keyDown'] : ['keyDown', 'keyUp']);
  }
});

test('unrelated trusted clicks cannot authorize a custom resume event', async t => {
  const { page, fire, document } = fixture();
  const control = await attachControl(page);
  t.after(() => control.close());
  control.command('pause');
  const resume = {};
  document.getElementById = () => ({
    [Symbol.for('aap.review.ink')]: () => {},
    shadowRoot: { querySelector: () => resume },
  });
  fire('click', { composedPath: () => [{}] });
  fire('aap-control', { detail: 'resume', isTrusted: false });
  fire('click', { composedPath: () => [resume], isTrusted: false });
  await assert.rejects(control.check(), /TAKEOVER/);
  assert.equal(control.status().state, 'locked');
  fire('click', { composedPath: () => [resume] });
  await assert.rejects(control.check(), /TAKEOVER/);
  assert.equal(control.status().state, 'paused');
});

test('a matched touch owns its pointer through scroll cancellation, never an unrelated contact', async t => {
  let now = 0;
  const { page, fire } = fixture({now:()=>now});
  const calls = [];
  page.sendCDP = async (method, params) => calls.push({ method, ...params });
  const control = await attachControl(page);
  t.after(() => control.close());
  const start = () => page.sendCDP('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 10, y: 200 }] });
  const point = { clientX: 10, clientY: 200, pointerType: 'touch', pointerId: 7 };
  await start();
  now += 3050; // first frame after a viewport switch in a background tab
  fire('pointerdown', point);
  fire('pointermove', { ...point, clientY: 130, buttons: 1 });
  fire('pointercancel', { ...point, clientX: 0, clientY: 0 });
  await page.sendCDP('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await start();
  fire('pointerdown', { ...point, pointerId: 8 });
  fire('pointerdown', { ...point, pointerId: 9 });
  await assert.rejects(control.check(), /TAKEOVER/);
  assert.deepEqual(calls.map(c => c.type), ['touchStart', 'touchEnd', 'touchStart', 'touchCancel']);
  assert.deepEqual(calls.at(-1), { method: 'Input.dispatchTouchEvent', type: 'touchCancel', touchPoints: [] });
});

test('compatibility mouse events from a touch do not mask a physical click at the same position', async t => {
  const { page, fire } = fixture();
  const control = await attachControl(page);
  t.after(() => control.close());
  const point = { clientX: 12, clientY: 21, pointerId: 5, pointerType: 'touch' };
  await page.sendCDP('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 12, y: 21 }] });
  fire('pointerdown', point);
  await page.sendCDP('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  fire('pointerup', point);
  const mouse = { ...point, pointerId: 1, pointerType: 'mouse', sourceCapabilities: { firesTouchEvents: true } };
  fire('pointerdown', mouse);
  fire('pointerup', mouse);
  await control.check();
  fire('pointerdown', { ...mouse, sourceCapabilities: { firesTouchEvents: false } });
  await assert.rejects(control.check(), /TAKEOVER/);
});

test('takeover panel centers return controls and requires trusted input to unlock or stop', async () => {
  let now = 0;
  const { page, fire, document, probe, tick } = fixture({ now: () => now });
  const control = await attachControl(page);
  fire('wheel');
  const [host] = document.documentElement.children;
  assert.equal(host.mode, 'closed');
  const [style, box] = host.panel.children;
  const [label, lock, resume, stop] = box.children;
  assert.match(label.textContent, /手动接管 · 3s/);
  assert.match(style.textContent, /justify-content:center/);
  assert.match(style.textContent, /button\[title="交还"\] \{ padding-inline:15px/);
  assert.equal(resume.children[1], '交还');
  const fixedLabel = label.style.cssText;
  assert.match(fixedLabel, /flex:none;width:80px/);
  fire('pointerdown', { pointerId: 1 });
  assert.equal(label.textContent, '手动操作中');
  assert.equal(label.style.cssText, fixedLabel);
  fire('pointerup', { pointerId: 1 });
  lock.click({ isTrusted: true });
  assert.equal(host['data-aap-control'], 'locked');
  assert.equal(label.textContent, '已锁定');
  assert.equal(label.style.cssText, fixedLabel);
  assert.equal(probe(control.id).command, 'pause');
  resume.click({ isTrusted: false });
  assert.equal(probe(control.id).command, '');
  lock.click({ isTrusted: true });
  assert.equal(probe(control.id).command, 'resume');
  lock.click({ isTrusted: true });
  resume.click({ isTrusted: true });
  assert.equal(probe(control.id).command, 'resume');
  assert.equal(label.textContent, '3s 后复查');
  now += 3000;
  tick();
  assert.equal(label.textContent, '等待复查');
  assert.equal(host['data-aap-control'], 'checking');
  fire('wheel');
  assert.equal(label.textContent, '手动接管 · 3s');
  stop.click({ isTrusted: true });
  assert.equal(probe(control.id).command, 'stop');
  assert.equal(host['data-aap-control'], 'stopped');
  assert.equal(label.textContent, '已停止');
  assert.ok([lock, resume, stop].every(button => button.removed));
  resume.click({ isTrusted: true });
  fire('wheel');
  assert.equal(probe(control.id).command, '');
  assert.equal(label.textContent, '已停止');
  await control.close();
  assert.ok(host.removed);
});
