import test from 'node:test';
import assert from 'node:assert/strict';
import { formatPairedSnapshot, isPageLink, resolvePairedLink, waitForPairedNavigation } from './stagehand-paired-snapshot.mjs';

test('large paired snapshots prefer the main landmark and keep multiline evidence', () => {
  const tree = ['[0-1] RootWebArea: Demo', '  [0-2] navigation', '    [0-3] link: Account', '    [0-4] StaticText: ' + 'x'.repeat(12000),
    '  [0-5] main', '    [0-6] heading: Result', '    [0-7] StaticText: First line', 'Second line', '  [0-8] footer'].join('\n');
  const main = formatPairedSnapshot(tree);
  assert.match(main, /\[0-6\] heading: Result/);
  assert.match(main, /First line\nSecond line/);
  assert.doesNotMatch(main, /link: Account|footer/);
  assert.match(formatPairedSnapshot(tree, true), /link: Account/);
  assert.equal(formatPairedSnapshot('[0-1] RootWebArea: Demo'), '[0-1] RootWebArea: Demo');
});

test('only authorized route changes receive navigation settling', async () => {
  const start = 'https://example.test/start';
  const origins = ['https://example.test'];
  const signal = new AbortController().signal;
  assert.equal(isPageLink('#section', start, origins), false);
  assert.equal(isPageLink('https://other.test/detail', start, origins), false);
  assert.equal(isPageLink('/detail', start, origins), true);
  let url = start;
  const waits = [];
  const page = { url: () => url, waitForLoadState: async (...args) => { waits.push(args); } };
  assert.equal(await waitForPairedNavigation(page, start, false, origins, signal), false);
  setTimeout(() => { url = 'https://example.test/detail'; }, 1);
  assert.equal(await waitForPairedNavigation(page, start, true, origins, signal), true);
  assert.deepEqual(waits, [['networkidle', 1250]]);
  url = 'https://other.test/detail';
  await assert.rejects(waitForPairedNavigation(page, start, false, origins, signal), /registered/);
  assert.equal(waits.length, 1);
});

test('link navigation uses the current observed destination and scope', async () => {
  const url = 'https://example.test/start';
  const origins = ['https://example.test'];
  const snapshot = { url, ids: { '0-1': '/a' }, links: { '0-1': '/detail' } };
  let href = 'https://example.test/detail';
  const page = { url: () => url, evaluate: async () => href };
  assert.equal(await resolvePairedLink(page, snapshot, '0-1', origins), href);
  assert.equal(await resolvePairedLink(page, snapshot, '0-2', origins), null);
  assert.equal(await resolvePairedLink(page, snapshot, '0-1', []), null);
  href = 'https://example.test/changed';
  assert.equal(await resolvePairedLink(page, snapshot, '0-1', origins), null);
});
