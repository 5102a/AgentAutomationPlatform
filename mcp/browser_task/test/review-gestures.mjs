import assert from 'node:assert/strict';
import { reviewInk } from '../review-ink.mjs';

// Runs only on a disposable AAP fixture. Keep gestures on actual UI elements.
function gesture(stage) {
  try {
  const host = document.querySelector('#aap-review-ink');
  const find = selector => host.shadowRoot.querySelector(selector);
  const canvas = find('canvas');
  const panel = find('aside');
  const check = (ok, name) => { if (!ok) throw Error('Review gesture: ' + name); };
  const click = name => {
    const button = find('[data-tool="' + name + '"],[data-action="' + name + '"]');
    check(button?.getClientRects().length, name + ' control');
    button.click();
    if (button.dataset.tool) check(button.getAttribute('aria-pressed') === 'true', name);
  };
  const send = (el, type, x, y, shiftKey = false) => el.dispatchEvent(new PointerEvent('pointer' + type, {
    clientX: x, clientY: y, bubbles: true, composed: true, cancelable: true, pointerId: 1, pointerType:'mouse', isPrimary:true, shiftKey,
  }));
  const drag = (x, y, a = x, b = y, shift = false) => {
    send(canvas, 'down', x, y, shift);
    send(canvas, 'move', (x + a) / 2, b, shift);
    send(canvas, 'up', a, b, shift);
  };
  const style = (name, value) => {
    const input = find('[data-style="' + name + '"]');
    input[typeof value === 'boolean' ? 'checked' : 'value'] = value;
    input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  };
  const key = (key, ctrlKey = false) => canvas.dispatchEvent(new KeyboardEvent('keydown', {
    key, ctrlKey, bubbles: true, composed: true, cancelable: true,
  }));

  if (stage === 'toolbar') {
    const locked = () => document.documentElement.getAttribute('data-aap-annotation-lock') === 'true';
    check(locked() && panel.offsetWidth && getComputedStyle(canvas).pointerEvents === 'auto', 'open');
    check(find('main').hidden, 'compact toolbar');
    for (const key of ['pick','roundRect','arrow','pen','callout','pick']) {
      const quick = find('[data-quick="' + key + '"]');
      check(quick?.getClientRects().length, 'visible shortcut ' + key);
      quick.click();
      check(quick.getAttribute('aria-pressed') === 'true','shortcut ' + key);
    }
    click('tools');
    check(!find('main').hidden && find('main').clientWidth >= find('main').scrollWidth - 1, 'tool panel width');
    const swatch = find('[data-color="#00b58b"]');
    swatch.click();
    check(find('[data-style=color]').value === '#00b58b', 'palette');
    find('[data-color="#ff624d"]').click();
    const header = find('header');
    const move = x => {
      send(header, 'down', panel.offsetLeft + 4, panel.offsetTop + 4);
      send(header, 'move', x, 16);
      send(header, 'up', x, 16);
    };
    move(7);
    check(panel.offsetLeft === 0, 'snap left');
    move(canvas.clientWidth);
    check(Math.abs(panel.offsetLeft + panel.offsetWidth - canvas.clientWidth) < 2, 'snap right');
    key('Escape');
    check(!locked() && find('main').hidden && getComputedStyle(canvas).pointerEvents === 'none', 'collapse');
    click('collapse');
    check(locked() && !find('main').hidden, 'expand');
    const rect = document.querySelector('#target').getBoundingClientRect();
    check(rect.width > 0 && rect.height > 0, 'target');
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }

  if (stage === 'hover') {
    const r = document.querySelector('#target').getBoundingClientRect();
    const header = find('header');
    send(header, 'down', panel.offsetLeft + 4, panel.offsetTop + 4);
    send(header, 'move', r.right - 6, 16);
    send(header, 'up', r.right - 6, 16);
    check(panel.offsetLeft < r.right && panel.offsetLeft > r.x + r.width / 2, 'panel overlaps edge');
    send(canvas, 'move', r.x + r.width / 2, r.y + r.height / 2);
    const alpha = x => canvas.getContext('2d').getImageData(Math.floor(x * canvas.width / canvas.clientWidth),
      Math.floor((r.y + 10) * canvas.height / canvas.clientHeight), 1, 1).data[3];
    check(alpha(r.x) > 100 && alpha(r.x - 6) === 0, 'hover outline');
    return true;
  }
  if (stage === 'multiPick') {
    const r = document.querySelector('#target').getBoundingClientRect();
    check(panel.offsetLeft >= r.right, 'avoid selection');
    const field = document.querySelector('#field').getBoundingClientRect();
    click('multiPick');
    drag(field.x + 10, field.y + 10);
    click('multiPick');
    return true;
  }
  if (stage === 'freeze') {
    if (find('main').hidden) click('tools');
    check(find('[data-tool=pick]').disabled && !find('[data-action=unfreeze]').hidden, 'frozen controls');
    check(!find('div').hidden && !find('div').shadowRoot, 'isolated backdrop');
    click('rect');
    drag(60, 90, 180, 126);
    return true;
  }
  if (stage === 'frozenDone') {
    click('done');
    check(getComputedStyle(canvas).pointerEvents === 'auto', 'frozen hit shield');
    check(document.documentElement.getAttribute('data-aap-annotation-lock') === 'true', 'frozen lock');
    return true;
  }
  if (stage === 'unfreeze') {
    click('unfreeze');
    check(!find('[data-tool=pick]').disabled && find('div').hidden, 'backdrop removed');
    return true;
  }
  if (stage === 'pick') {
    if (find('main').hidden) click('tools');
    const target = document.querySelector('#target');
    const r = target.getBoundingClientRect();
    check(r.x + r.width / 2 < panel.offsetLeft && r.y >= 0 && r.y < innerHeight, 'target not covered');
    const before = target.textContent;
    click('pick');
    style('fill', false);
    style('dash', false);
    style('opacity', 1);
    drag(r.x + r.width / 2, r.y + r.height / 2);
    check(target.textContent === before, 'target text unchanged');
    style('label', 'Review target');
    return true;
  }

  if (stage === 'shapes') {
    const kinds = ['rect', 'roundRect', 'ellipse', 'line', 'curve', 'arrow', 'doubleArrow',
      'pen', 'highlight', 'text', 'callout', 'note', 'number', 'mask', 'spotlight', 'redact'];
    for (let i = 0; i < kinds.length; i++) {
      const x = 32 + i % 4 * 90, y = 80 + Math.floor(i / 4) * 70;
      click(kinds[i]);
      drag(x, y, x + 54, y + 35);
    }
    for (const kind of ['polygon', 'polyline']) {
      click(kind);
      drag(30, 420);
      drag(80, 390);
      drag(90, 420);
      if (kind === 'polygon') key('Enter');
      else click('finish');
    }
    const pixel = (x, y) => Array.from(canvas.getContext('2d').getImageData(
      Math.floor(x * canvas.width / canvas.clientWidth), Math.floor(y * canvas.height / canvas.clientHeight), 1, 1,
    ).data);
    check(pixel(320, 306).join(',') === '0,0,0,255', 'opaque redaction');
    check(pixel(10, 10)[3] > 0 && pixel(230, 306)[3] === 0, 'spotlight');
    return [...kinds, 'polygon', 'polyline'];
  }

  if (stage === 'edit') {
    click('select');
    drag(40, 90, 45, 100);
    drag(91, 125, 101, 135);
    for (const [name, value] of Object.entries({
      color: '#15ab94', width: 5, opacity: 0.7, fontSize: 24, fontFamily: 'serif',
      fill: true, dash: true, label: 'Edited',
    })) style(name, value);
    click('copy');
    key('Delete');
    key('z', true);
    return true;
  }

  if (stage === 'multi') {
    click('eraser');
    drag(135, 92);
    click('undo');
    click('redo');
    click('marquee');
    drag(15, 65, 369, 437);
    return true;
  }

  if (stage === 'parent') {
    click('parent');
    return document.querySelector('#target').parentElement.getBoundingClientRect().width;
  }
  if (stage === 'shift') {
    click('rect');
    drag(230, 90, 310, 145);
    click('select');
    drag(75, 103, 75, 103, true);
    return true;
  }
  if (stage === 'scroll') {
    document.scrollingElement.scrollTop = 64;
    return document.querySelector('#target').getBoundingClientRect().y;
  }
  if (stage === 'top') {
    document.scrollingElement.scrollTop = 0;
    return scrollY;
  }
  if (stage === 'hide' || stage === 'hideAll') {
    check(panel.hidden && document.documentElement.getAttribute('data-aap-annotation-lock') === 'true', 'hidden toolbar');
    const at = (x, y) => canvas.getContext('2d').getImageData(Math.floor(x * canvas.width / canvas.clientWidth),
      Math.floor(y * canvas.height / canvas.clientHeight), 1, 1).data;
    check(at(320, 306).join(',') === '0,0,0,255', 'redaction retained');
    check((at(10, 10)[3] === 0) === (stage === 'hideAll'), 'screenshot layer');
    return true;
  }
  if (stage === 'done') {
    click('done');
    check(panel.hidden && getComputedStyle(canvas).pointerEvents === 'none', 'finish');
    check(!document.documentElement.hasAttribute('data-aap-annotation-lock'), 'released');
    return true;
  }
  click(stage);
  return true;
  } catch (error) { return { failure: error.message, stage }; }
}

export async function exerciseGestures(session, trace) {
  const page = session.page;
  const ink = op => page.evaluate(reviewInk, { op });
  const act = async stage => {
    const result = await page.evaluate(gesture, stage);
    if (result?.failure) throw Error(stage + ': ' + result.failure);
    return result;
  };
  const verified = [];
  const record = async (...names) => {
    verified.push(...names);
    await trace?.record('review_gestures', { names });
  };
  const status = () => page.evaluate(() => document.querySelector('#status').textContent);
  assert.equal(await status(), 'Waiting');
  const initial = await ink('list');
  assert.equal(initial.marks.length, 0, 'Requires a fresh review page');
  assert.equal(initial.open, false);
  await ink('open');
  const rect = await act('toolbar');
  await record('compact-toolbar', 'five-shortcuts', 'palette', 'drag', 'dock', 'collapse', 'expand', 'annotation-lock');
  await act('hover');
  assert.equal((await ink('list')).marks.length, 0);
  await act('pick');
  await act('multiPick');
  const multi = await ink('list');
  assert.equal(multi.selected.length, 2);
  assert.deepEqual(multi.marks.map(m => m.selector), ['#target', '#field']);
  await act('undo');
  await act('pick');
  assert.equal(await status(), 'Waiting');
  await record('hover-outline', 'avoid-selection', 'multi-pick');
  const [target] = (await ink('list')).marks;
  assert.equal(target.selector, '#target');
  assert.deepEqual(target.box, rect);
  assert.equal(target.label, 'Review target');
  const parentWidth = await act('parent');
  const [parent] = (await ink('list')).marks;
  assert.notEqual(parent.selector, target.selector);
  assert.equal(parent.box.width, parentWidth);
  await act('undo');
  await act('shift');
  assert.equal((await ink('list')).selected.length, 2);
  const y = await act('scroll');
  const scrolled = await ink('list');
  assert.equal(y, rect.y - 64);
  assert.equal(scrolled.marks[0].box.y, y);
  assert.equal(scrolled.marks[1].box.y, 26);
  assert.equal(await act('top'), 0);
  await act('delete');
  assert.equal((await ink('list')).marks.length, 0);
  await record('pick', 'parent', 'shift-select', 'follow-scroll', 'delete');

  const kinds = await act('shapes');
  const { marks } = await ink('list');
  assert.deepEqual(marks.map(m => m.kind), kinds);
  assert.equal(new Set(marks.map(m => m.id)).size, kinds.length);
  for (const [i, mark] of marks.entries()) {
    if (i < 16) assert.deepEqual(mark.box, { x: 32 + i % 4 * 90, y: 80 + Math.floor(i / 4) * 70, width: 54, height: 35 });
    if (['line', 'arrow', 'doubleArrow'].includes(mark.kind)) assert.equal(mark.points.length, 2);
    if (['pen', 'highlight', 'curve', 'polygon', 'polyline'].includes(mark.kind)) assert.equal(mark.points.length, 3);
    if (mark.kind === 'number') assert.equal(mark.label, '1');
  }
  await record(...kinds);
  for (const mode of ['hide', 'hideAll']) {
    await ink(mode);
    await act(mode);
  }
  assert.equal((await ink('restore')).hidden, false);
  await record('hide', 'hideAll', 'restore', 'redaction-retained');

  await act('edit');
  const edited = (await ink('list')).marks;
  assert.equal(edited.length, marks.length + 1);
  assert.deepEqual(edited[0].box, { x: 37, y: 90, width: 64, height: 45 });
  assert.deepEqual(edited.at(-1).box, { x: 53, y: 106, width: 64, height: 45 });
  assert.notEqual(edited[0].id, edited.at(-1).id);
  for (const m of [edited[0], edited.at(-1)]) {
    assert.equal(m.color, '#15ab94');
    assert.equal(m.fontSize, 24);
    assert.equal(m.fontFamily, 'serif');
    assert.equal(m.opacity, 0.7);
    assert.equal(m.width, 5);
    assert.equal(m.fill, true);
    assert.equal(m.dash, true);
    assert.equal(m.label, 'Edited');
  }
  await act('redo');
  assert.equal((await ink('list')).marks.length, marks.length);
  await record('move', 'resize', 'copy', 'style', 'keyboard-delete', 'undo', 'redo');
  await act('multi');
  const remaining = await ink('list');
  assert.equal(remaining.marks.length, kinds.length - 1);
  assert.ok(!remaining.marks.some(m => m.kind === 'roundRect'));
  assert.equal(remaining.selected.length, remaining.marks.length);
  await act('delete');
  assert.equal((await ink('list')).marks.length, 0);
  await record('eraser', 'marquee');

  await ink('clear');
  const frozenPng = Buffer.from(await page.screenshot({ type: 'png' })).toString('base64');
  try {
    const frozen = await page.evaluate(reviewInk, { op: 'open', frozenPng });
    assert.equal(frozen.frozen, true);
    assert.equal(frozen.domBinding, false);
    assert.ok(frozen.viewport.width > 0 && frozen.viewport.height > 0);
    assert.ok(!JSON.stringify(frozen).includes(frozenPng));
    await act('freeze');
    await act('scroll');
    await act('frozenDone');
    const captured = await ink('hideAll');
    assert.deepEqual(captured.viewport, frozen.viewport);
    assert.equal(captured.frozen, true);
    assert.equal(captured.marks[0].domBinding, false);
    assert.equal(captured.marks[0].selector, undefined);
    assert.deepEqual(captured.marks[0].box, { x: 60, y: 90, width: 120, height: 36 });
    await ink('restore');
    await ink('open');
    await act('unfreeze');
    const live = await ink('list');
    assert.equal(live.frozen, false);
    assert.equal(live.marks[0].domBinding, false);
    await act('top');
    await record('freeze', 'freeze-scroll', 'frozen-capture', 'unfreeze');
  } finally {
    await ink('clear');
  }
  await ink('open');
  await act('pick');
  await act('done');
  const final = await ink('list');
  assert.equal(final.open, false);
  assert.equal(final.marks.length, 1);
  assert.equal(final.marks[0].selector, '#target');
  assert.equal(final.marks[0].label, 'Review target');
  assert.equal(await status(), 'Waiting');
  await record('done', 'release', 'business-click-isolated');
  return { verified, mark: final.marks[0] };
}
