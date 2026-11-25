import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { showBrowserAction } from './action-visual.js';

test('browser actions render the cursor alone without highlighting the target', async () => {
    const elements = [];
    const document = {
        getElementById: () => undefined,
        createElement: () => ({ style: {}, setAttribute() {} }),
        body: { append: node => elements.push(node) },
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
    assert.deepEqual(elements.map(e => e.id), ['__browser_task_virtual_pointer']);
    assert.equal(elements[0].style.transform, 'translate(88px,108px)');
});
