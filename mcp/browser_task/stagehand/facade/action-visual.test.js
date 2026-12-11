import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { showBrowserAction } from './action-visual.js';

test('browser actions render the cursor alone without highlighting the target', async () => {
    const elements = [];
    const byId = new Map();
    const document = {
        getElementById: id => byId.get(id),
        createElement: () => ({ style: {}, setAttribute() {}, querySelector: () => null, remove() {} }),
        body: { append: node => { elements.push(node); if (node.id) byId.set(node.id, node); } },
    };
    const page = {
        evaluate: (fn, args) => runInNewContext('(' + fn.toString() + ')(args)', {
            document, args, clearTimeout() {}, setTimeout() {},
        }),
    };
    let highlighted = false;
    await showBrowserAction(page, {
        centroid: async () => ({ x: 100, y: 120 }),
        highlight: async () => { highlighted = true; },
    });
    assert.equal(highlighted, false);
    assert.deepEqual(elements.map(e => e.id), [
        '__browser_task_virtual_pointer',
        '__browser_task_click_ring',
        '__browser_task_action_hud',
    ]);
    assert.equal(elements[0].style.transform, 'translate(96px,118px)');
});

test('showBrowserAction remains self-contained when serialized via Function.toString into isolated runner', async () => {
    const elements = [];
    const byId = new Map();
    const document = {
        getElementById: id => byId.get(id),
        createElement: () => ({ style: {}, setAttribute() {}, querySelector: () => null, remove() {} }),
        body: { append: node => { elements.push(node); if (node.id) byId.set(node.id, node); } },
    };
    const page = {
        evaluate: (fn, args) => runInNewContext('(' + fn.toString() + ')(args)', {
            document, args, clearTimeout() {}, setTimeout() {},
        }),
    };
    const detachedFn = runInNewContext(`(${showBrowserAction.toString()})`, { setTimeout });
    await detachedFn(page, { centroid: async () => ({ x: 50, y: 60 }) }, 'click', '/html/body/button[1]');
    assert.ok(elements.some(e => e.id === '__browser_task_virtual_pointer'));
    assert.ok(elements.some(e => e.id === '__browser_task_click_ring'));
});
