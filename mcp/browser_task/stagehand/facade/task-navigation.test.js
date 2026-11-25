import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StagehandFacadeTools } from './tools.js';

test('task navigation and actions return fresh IDs and stop the batch on navigation', async () => {
    const start = 'https://example.test/start';
    const destination = 'https://example.test/result';
    let url = 'about:blank';
    const actions = [];
    const page = {
        pageId: 'page',
        url: async () => url,
        goto: async next => { url = next; },
        snapshot: async () => url === start
            ? { formattedTree: '[1] link Next', xpathMap: { 1: '/next', 2: '/input' } }
            : { formattedTree: '[3] textbox Search', xpathMap: { 3: '/search' } },
        locator: selector => ({
            async click() {
                actions.push(selector);
                url = destination;
            },
            async fill() {
                actions.push(selector);
            },
        }),
    };
    const stagehand = {
        browser: { context: { activePage: async () => page } },
        experimentalBatch: (run, input) => run({ page }, input),
    };
    const tools = new StagehandFacadeTools(stagehand, { keeperPage: false, compactSnapshot: snapshot => snapshot });

    assert.deepEqual(await tools.navigate(start), { url: start, snapshot: '[1] link Next' });
    assert.deepEqual(await tools.runActions([
        { op: 'click', id: ' [1] ' },
        { op: 'fill', id: '2', value: 'old page' },
    ]), { completed: 1, url: destination, snapshot: '[3] textbox Search' });
    await assert.rejects(tools.runActions([{ op: 'fill', id: '2', value: 'stale ID' }]), /stale/);
    await tools.runActions([{ op: 'fill', id: '3', value: 'new page' }]);
    assert.deepEqual(actions, ['xpath=/next', 'xpath=/search']);
});
