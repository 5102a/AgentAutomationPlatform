import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBrowserBatch } from '../../browser-batch.mjs';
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
        url: () => 'https://example.test/',
        async evaluate(fn, args) {
            argsLog.push(args);
            return runInNewContext('(' + fn.toString() + ')(args)', {
                document, window, URL, location: { href: page.url() }, AbortController, args, clearTimeout: id => timers.delete(id),
                setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
            });
        },
    };
    return { elements, page, argsLog, timers, fire, document, window };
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
    assert.equal(elements[0].style.transform, 'translate(98px,118px)');
});

test('showBrowserAction remains self-contained when serialized via Function.toString into isolated runner', async () => {
    const { elements, page } = visualPage();
    const detachedFn = runInNewContext(`(${showBrowserAction.toString()})`, { setTimeout });
    await detachedFn(page, { centroid: async () => ({ x: 50, y: 60 }) }, 'click', '/html/body/button[1]');
    assert.ok(elements.some(e => e.id === '__browser_task_virtual_pointer'));
    assert.equal(elements.length, 1, 'preflight must never imply a click');
});

test('18px cursor draws one rounded triangle with its tip at the action point', async () => {
    const { page, elements } = visualPage();
    await moveVirtualCursor(page, { x: 10.25, y: 20.5 });
    const [cursor] = elements;
    assert.equal(cursor.style.transform, 'translate(8.25px,18.5px)');
    const svg = cursor.querySelector('#__aap_ptr_svg');
    assert.equal(svg.attrs.viewBox, '0 0 18 18');
    assert.equal(svg.style.width, '18px');
    assert.equal(svg.style.height, '18px');
    assert.equal(svg.style.left, '0');
    assert.equal(svg.style.top, '0');
    assert.equal(svg.style.filter, undefined);
    assert.equal(svg.style.overflow, 'visible');
    const wing = svg.querySelector('#__aap_wing');
    assert.equal(wing.style.transformOrigin, '2px 2px');
    assert.equal(wing.children.length, 1);
    assert.equal(wing.children[0].tag, 'path');
    assert.deepEqual(wing.children[0].attrs, {
        d: 'M1.86,3.12Q1.15,1.15 3.12,1.86L15.58,6.35Q17.76,7.14 15.62,8.05L10.92,10.05Q10.31,10.31 10.05,10.92L8.05,15.62Q7.14,17.76 6.35,15.58Z',
        fill: '#111111', stroke: 'white', 'stroke-width': 2,
        'stroke-linejoin': 'round', 'paint-order': 'stroke fill',
    });
    assert.equal(svg.querySelector('#__aap_ptr_badge').attrs.transform, 'translate(19 19) scale(.7)');
});

test('cursor tracks the six action states without exposing key or input text', async () => {
    const { page, elements, argsLog, timers, fire } = visualPage();
    const point = { x: 100, y: 120 };
    await moveVirtualCursor(page, point);
    const [cursor] = elements;
    assert.equal(cursor.attrs['data-state'], 'idle');
    const wing = cursor.querySelector('#__aap_wing');
    const badge = cursor.querySelector('#__aap_ptr_badge');
    const checkTransform = transform => {
        assert.equal(cursor.style.transform, 'translate(98px,118px)');
        assert.equal(wing.style.transformOrigin, '2px 2px');
        assert.equal(wing.style.transform, transform);
    };
    await moveVirtualCursor(page, { ...point, label: 'HOVER' });
    assert.equal(cursor.attrs['data-state'], 'hover');
    checkTransform('rotate(9deg) scale(1.06)');
    assert.equal(badge.style.display, 'none');
    await triggerVirtualCursorPress(page, point);
    assert.equal(cursor.attrs['data-state'], 'idle');
    fire('pointerdown');
    assert.equal(cursor.attrs['data-state'], 'press');
    checkTransform('scale(.84)');
    assert.equal(badge.style.display, 'none');
    assert.equal(elements[2].style.left, '84px');
    fire('pointerup');
    assert.equal(elements.length, 1);
    await triggerVirtualCursorPress(page, { ...point, op:'drag' });
    fire('pointerdown');
    await moveVirtualCursor(page, { ...point, label: 'DRAGGING' });
    assert.equal(cursor.attrs['data-state'], 'drag');
    checkTransform('rotate(-12deg)');
    assert.equal(badge.style.display, 'inline');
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

test('batch renders at dispatch without an extra evaluation, exposing input text or changing reads', async () => {
    const { page, window, document, elements, argsLog, timers } = visualPage();
    const input = {
        ownerDocument: document, isConnected: true, type: 'text', innerText: 'Ready',
        matches: () => false, closest: () => null, getClientRects: () => [{}],
        getBoundingClientRect: () => ({ left: 40, top: 80, width: 120, height: 80 }),
        dispatchEvent() {},
    };
    document.defaultView = window;
    document.querySelectorAll = () => [input];
    Object.assign(window, {
        getComputedStyle: () => ({ visibility: 'visible' }), Event: class {},
        HTMLTextAreaElement: class {}, HTMLInputElement: class {
            set value(value) { this.saved = value; }
        },
    });
    Object.setPrototypeOf(input, window.HTMLInputElement.prototype);
    const run = (step, options) => runBrowserBatch(page, [step], page.url(), AbortSignal.timeout(2000), options);
    const fill = { op: 'fill', selector: '#field', value: 'private-value' };
    await run({ op: 'read', selector: '#field' });
    const afterRead = argsLog.length;
    await run(fill, { showCursor: false });
    assert.equal(elements.length, 0);
    const afterOptOut = argsLog.length;
    await run(fill);
    assert.equal(argsLog.length - afterOptOut, afterOptOut - afterRead);
    assert.equal(input.saved, fill.value);
    assert.equal(elements.length, 1);
    assert.equal(elements[0].attrs['data-state'], 'type');
    assert.equal(elements[0].style.transform, 'translate(98px,118px)');
    assert.equal(elements[0].style.pointerEvents, 'none');
    assert.ok(!JSON.stringify(elements).includes(fill.value));
    assert.deepEqual([...timers.values()], [5000]);
    for (const expire of timers.keys()) expire();
    assert.equal(elements.length, 0);
    document.createElement = () => { throw Error('overlay unavailable'); };
    await run({ ...fill, value: 'still delivered' });
    assert.equal(input.saved, 'still delivered');
});

test('coordinate clicks and drags follow native events by default and honor recording opt-out', async () => {
    const { page, elements, fire } = visualPage();
    const samples = [];
    page.sendCDP = async (method, { type, x, y }) => {
        assert.equal(method, 'Input.dispatchMouseEvent');
        fire({ mousePressed: 'pointerdown', mouseMoved: 'pointermove', mouseReleased: 'pointerup' }[type],
            { clientX: x, clientY: y });
        samples.push([elements[0]?.attrs['data-state'], elements[0]?.style.transform, elements.length]);
    };
    const click = { op: 'pointer_click', x: 100, y: 120 };
    const run = (step, options) => runBrowserBatch(page, [step], page.url(), AbortSignal.timeout(2000), options);
    await run(click, { recording: { getState: () => ({ showCursor: false }) } });
    assert.ok(samples.every(([, , count]) => count === 0));
    await run(click);
    assert.deepEqual(samples.at(-2), ['press', 'translate(98px,118px)', 2]);
    assert.deepEqual(samples.at(-1), ['idle', 'translate(98px,118px)', 1]);
    await run({ op: 'pointer_drag', fromX: 100, fromY: 120, toX: 200, toY: 220, steps: 2 });
    assert.deepEqual(samples.at(-3), ['drag', 'translate(148px,168px)', 1]);
    assert.deepEqual(samples.at(-1), ['idle', 'translate(198px,218px)', 1]);
});
