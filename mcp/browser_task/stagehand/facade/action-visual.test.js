import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { moveVirtualCursor, triggerVirtualCursorPress, updateActionHud, showBrowserAction } from './action-visual.js';

function visualPage() {
    const elements = [];
    const argsLog = [];
    const timers = new Map();
    function node(tag) {
        return {
            tag, style: {}, children: [], attrs: {},
            setAttribute(key, value) { this.attrs[key] = value; },
            append(child) { this.children.push(child); },
            querySelector(selector) {
                for (const child of this.children) {
                    if (selector === '#' + child.attrs.id || selector === child.tag) return child;
                    const match = child.querySelector(selector);
                    if (match) return match;
                }
            },
            remove() { if (elements.includes(this)) elements.splice(elements.indexOf(this), 1); },
        };
    }
    const events = new Map();
    function listen(type, fn, { signal }) {
        events.set(type,fn);
        signal.addEventListener('abort', () => events.delete(type), { once: true });
    }
    const window = { addEventListener:listen };
    function fire(type, extras) {
        if (type === 'visibilitychange') document.hidden = true;
        events.get(type)?.({ type, target:window, isTrusted:true, pointerType:'mouse',
            pointerId:1, clientX:100, clientY:120, button:0, ...extras });
    }
    const document = { addEventListener:listen,
        getElementById: id => elements.find(e => e.id === id),
        createElement: node,
        createElementNS: (_, tag) => node(tag),
        body: { append: el => elements.push(el) },
    };
    const page = {
        evaluate(fn, args) {
            argsLog.push(args);
            return runInNewContext('(' + fn.toString() + ')(args)', {
                document, window, AbortController, args, clearTimeout: id => timers.delete(id),
                setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
            });
        },
    };
    return { elements, page, argsLog, timers, fire };
}


test('browser actions render the cursor alone without highlighting the target', async () => {
    const { elements, page } = visualPage();
    let highlighted = false;
    await showBrowserAction(page, {
        centroid: async () => ({ x: 100, y: 120 }),
        highlight: async () => { highlighted = true; },
    });
    assert.equal(highlighted, false);
    assert.deepEqual(elements.map(e => e.id), ['__browser_task_virtual_pointer']);
    assert.equal(elements[0].style.transform, 'translate(96px,118px)');
});

test('showBrowserAction remains self-contained when serialized via Function.toString into isolated runner', async () => {
    const { elements, page } = visualPage();
    const detachedFn = runInNewContext(`(${showBrowserAction.toString()})`, { setTimeout });
    await detachedFn(page, { centroid: async () => ({ x: 50, y: 60 }) }, 'click', '/html/body/button[1]');
    assert.ok(elements.some(e => e.id === '__browser_task_virtual_pointer'));
    assert.equal(elements.length, 1, 'preflight must never imply a click');
});

test('folded wing tracks the six action states without exposing key or input text', async () => {
    const { page, elements, argsLog, timers, fire } = visualPage();
    const point = { x: 100, y: 120 };
    await moveVirtualCursor(page, point);
    const [cursor] = elements;
    assert.equal(cursor.attrs['data-state'], 'idle');
    assert.equal(cursor.querySelector('#__aap_wing').children[0].attrs.d, 'M4 3.6 37.3 17.9 22.1 22.1 16.6 37.1Z');
    await moveVirtualCursor(page, { ...point, label: 'HOVER' });
    assert.equal(cursor.attrs['data-state'], 'hover');
    await triggerVirtualCursorPress(page, point);
    assert.equal(cursor.attrs['data-state'], 'idle');
    fire('pointerdown');
    assert.equal(cursor.attrs['data-state'], 'press');
    assert.equal(elements[2].style.left, '84px');
    fire('pointerup');
    assert.equal(elements.length, 1);
    await triggerVirtualCursorPress(page, { ...point, op:'drag' });
    fire('pointerdown');
    await moveVirtualCursor(page, { ...point, label: 'DRAGGING' });
    assert.equal(cursor.attrs['data-state'], 'drag');
    await updateActionHud(page, { op: 'fill', showCursor: true, text: 'private-input' });
    assert.equal(cursor.attrs['data-state'], 'type');
    await triggerVirtualCursorPress(page, { ...point, op: 'press', key: 'private-key' });
    await moveVirtualCursor(page, { ...point, label: 'KEY: private-key' });
    assert.ok(!JSON.stringify(argsLog).includes('private-'));
    await updateActionHud(page, { op: 'wait', showCursor: true, showActionHud: false });
    assert.equal(cursor.attrs['data-state'], 'wait');
    assert.ok(!elements.some(e => e.id === '__browser_task_action_hud'));
    await updateActionHud(page, { op: 'move', showCursor: true });
    assert.equal(cursor.attrs['data-state'], 'idle');
    for (const callback of timers.keys()) callback();
    assert.equal(elements.length, 0);
    await triggerVirtualCursorPress(page, { ...point, showCursor: false });
    assert.deepEqual(elements.map(e => e.id), ['__browser_task_action_hud']);
    assert.equal(elements[0].style.display, 'none');
    fire('pointerdown');
    assert.equal(elements[0].style.display, 'block');
    fire('pointerup');
    assert.equal(elements.length, 0);
});

test('only matching native press and release own the ring, including cancellation', async () => {
    for (const type of ['pointerup','pointercancel','blur','pagehide','visibilitychange','cleanup']) {
        const { page, elements, fire } = visualPage();
        const point = { x: 100, y: 120 };
        await triggerVirtualCursorPress(page, point);
        const [cursor] = elements;
        const hasRing = () => elements.some(e => e.id === '__browser_task_click_ring');
        assert.equal(hasRing(),false);
        fire('pointerdown',{ isTrusted:false });
        fire('pointerdown',{ clientX:87 });
        fire('pointerdown',{ button:2 });
        assert.equal(hasRing(),false);
        fire('pointerdown');
        assert.equal(hasRing(),true);
        fire('pointerup',{ pointerId:4 });
        assert.equal(hasRing(),true);
        if (type==='cleanup') await triggerVirtualCursorPress(page,{...point,pressed:false});
        else fire(type);
        assert.equal(cursor.attrs['data-state'],'idle',type);
        assert.equal(hasRing(),false,type);
        fire('pointerdown');
        assert.equal(hasRing(),false,'no listener after release');
        assert.equal(elements.length,1);
    }
});
