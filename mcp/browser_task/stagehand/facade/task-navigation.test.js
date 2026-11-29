import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StagehandFacadeTools } from './tools.js';

test('task navigation and actions return fresh IDs and stop the batch on navigation', async () => {
    const start = 'https://example.test/start';
    const destination = 'https://example.test/result';
    let url = 'about:blank';
    const actions = [];
    let captures = 0;
    const page = {
        pageId: 'page',
        url: async () => url,
        goto: async next => { url = next; },
        snapshot: async () => {
            captures++;
            return url === start
                ? { formattedTree: '[1] link Next', xpathMap: { 1: '/next', 2: '/input' } }
                : { formattedTree: '[3] textbox Search', xpathMap: { 3: '/search' } };
        },
        evaluate: async (fn, input) => {
            if (typeof input === 'string') return false;
            if (input.paths) return Object.fromEntries(input.paths.map(path => [path, path]));
            if (input.op === 'click') { actions.push('xpath=' + input.xpath); url = destination; }
            if (input.marker) page.actionPath = input.xpath;
            return 'ok';
        },
        locator: selector => ({
            async click() {
                actions.push(selector);
                url = destination;
            },
            async fill() {
                actions.push('xpath=' + page.actionPath);
            },
        }),
    };
    const stagehand = {
        browser: { context: { activePage: async () => page } },
        experimentalBatch: (run, input) => run({ page }, input),
    };
    const tools = new StagehandFacadeTools(stagehand, { keeperPage: false, compactSnapshot: snapshot => snapshot });

    assert.deepEqual(await tools.navigate(start), { url: start, snapshot: '[1] link Next' });
    assert.equal(captures, 1);
    assert.deepEqual(await tools.runActions([
        { op: 'click', id: ' [1] ' },
        { op: 'fill', id: '2', value: 'old page' },
    ]), { completed: 1, url: destination, snapshot: '[3] textbox Search' });
    await assert.rejects(tools.runActions([{ op: 'fill', id: '2', value: 'stale ID' }]), /stale/);
    await tools.snapshot({});
    await tools.runActions([{ op: 'fill', id: '3', value: 'new page' }]);
    assert.deepEqual(actions, ['xpath=/next', 'xpath=/search']);
});
