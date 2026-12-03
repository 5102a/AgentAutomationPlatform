import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { formatPairedSnapshot, isPageLink, resolvePairedDownload, fetchPairedDownload, resolvePairedLink, waitForPairedNavigation } from './stagehand-paired-snapshot.mjs';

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

test('paired downloads require a current observed same-origin download anchor', async () => {
  const url = 'https://example.test/start';
  const snapshot = { url, ids: { '0-1': '/a' }, links: { '0-1': '/report.csv' } };
  let liveUrl = url;
  let href = 'https://example.test/report.csv';
  let attribute = 'report.csv';
  let evaluations = 0;
  const page = {
    evaluate: async (fn, args) => {
      evaluations++;
      return runInNewContext('(' + fn.toString() + ')(args)', {
        args, location: { href: liveUrl }, XPathResult: { FIRST_ORDERED_NODE_TYPE: 9 },
        document: { evaluate: () => ({ singleNodeValue: {
          closest: () => attribute === null ? null : { href, getAttribute: () => attribute, hasAttribute: () => false },
        } }) },
      });
    },
  };
  assert.deepEqual(await resolvePairedDownload(page, snapshot, '0-1', url), {
    href, filename: 'report.csv', xpath: '/a', downloadAttribute: 'report.csv',
  });
  const before = evaluations;
  assert.equal(await resolvePairedDownload(page, snapshot, '0-2', url), null);
  assert.equal(await resolvePairedDownload(page, { ...snapshot, url: url + '?old' }, '0-1', url), null);
  for (const target of ['https://other.test/report.csv', 'https://user:secret@example.test/report.csv', 'data:text/plain,report']) {
    assert.equal(await resolvePairedDownload(page, { ...snapshot, links: { '0-1': target } }, '0-1', url), null);
  }
  assert.equal(evaluations, before);
  attribute = null;
  assert.equal(await resolvePairedDownload(page, snapshot, '0-1', url), null);
  attribute = 'report.csv';
  href = 'https://example.test/replaced.csv';
  assert.equal(await resolvePairedDownload(page, snapshot, '0-1', url), null);
  href = 'https://example.test/report.csv';
  liveUrl = url + '?changed';
  assert.equal(await resolvePairedDownload(page, snapshot, '0-1', url), null);
  liveUrl = url;
  for (const name of ['../outside.csv', 'CON.txt', 'COM1.csv', 'NUL.png', 'stream:temp']) {
    attribute = name;
    await assert.rejects(resolvePairedDownload(page, snapshot, '0-1', url), /safe filename/);
  }
});

test('paired downloads write exact bytes without replacing an existing file', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aap-paired-download-'));
  try {
    const filename = '报告 export.csv';
    const sentinel = Buffer.from('existing user file');
    await writeFile(path.join(directory, filename), sentinel);
    const bytes = Buffer.from('id,status,score\n1,pass,99\n2,pass,100\n');
    const target = { href: 'https://example.test/report.csv', filename, xpath: '/a', downloadAttribute: filename };
    let calls = 0;
    const page = { evaluate: async (_fn, args) => {
      calls++;
      assert.equal(args.href, target.href);
      assert.equal(args.url, 'https://example.test/start');
      return { base64: bytes.toString('base64'), contentType: 'text/csv; charset=utf-8' };
    } };
    const result = await fetchPairedDownload(page, target, 'https://example.test/start', directory, new AbortController().signal);
    assert.equal(calls, 1);
    assert.deepEqual(result, {
      path: path.join(await realpath(directory), '报告 export (1).csv'), filename: '报告 export (1).csv',
      bytes: bytes.length, contentType: 'text/csv; charset=utf-8', source: 'paired-link',
    });
    assert.deepEqual(await readFile(result.path), bytes);
    assert.deepEqual(await readFile(path.join(directory, filename)), sentinel);
    assert.deepEqual((await readdir(directory)).sort(), [filename, result.filename].sort());
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a refused redirect leaves no downloaded file or temporary output', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aap-paired-redirect-'));
  try {
    const target = { href: 'https://example.test/report', filename: 'report.csv', xpath: '/a', downloadAttribute: 'report.csv' };
    await assert.rejects(fetchPairedDownload({
      evaluate: async () => ({ redirectBlocked: true }),
    }, target, 'https://example.test/start', directory, AbortSignal.timeout(5000)), /DOWNLOAD_REDIRECT_BLOCKED/);
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('paired snapshots show grounded CSS id hints on actionable elements', () => {
  const tree = '[0-1] button: Save\n[0-2] StaticText: Example';
  const identity = JSON.stringify(['BUTTON', [['id', 'save-draft']]]);
  assert.equal(formatPairedSnapshot(tree, false, undefined, { '0-1': identity, '0-2': identity }),
    '[0-1] button: Save [CSS #save-draft]\n[0-2] StaticText: Example');
});
