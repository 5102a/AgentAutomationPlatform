import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { allocateUniquePath, deliverDownloadedFile, sanitizeDownloadFilename } from './stagehand-download-delivery.mjs';

test('sanitizeDownloadFilename strips unsafe path characters and traversal segments', () => {
  assert.equal(sanitizeDownloadFilename('../../report:2026?.csv'), 'report_2026_.csv');
  assert.equal(sanitizeDownloadFilename(''), 'download');
  assert.equal(sanitizeDownloadFilename('..'), 'download');
});

test('deliverDownloadedFile moves file into targetDir without overwriting existing files', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-dl-delivery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'chrome-default');
  const targetDir = path.join(root, 'task-target');
  await deliverDownloadedFile(
    await (async () => {
      const { mkdir } = await import('node:fs/promises');
      await mkdir(sourceDir, { recursive: true });
      await mkdir(targetDir, { recursive: true });
      await writeFile(path.join(targetDir, 'export.csv'), 'existing');
      const src = path.join(sourceDir, 'export.csv');
      await writeFile(src, 'fresh-payload-123');
      return src;
    })(),
    targetDir,
    'export.csv',
  ).then(async receipt => {
    assert.equal(receipt.moved, true);
    assert.equal(path.basename(receipt.path), 'export (1).csv');
    assert.equal(receipt.bytes, Buffer.byteLength('fresh-payload-123'));
    assert.equal(await readFile(path.join(targetDir, 'export.csv'), 'utf8'), 'existing');
    assert.equal(await readFile(receipt.path, 'utf8'), 'fresh-payload-123');
  });
});

test('deliverDownloadedFile keeps file in place when already inside targetDir', async t => {
  const targetDir = await mkdtemp(path.join(tmpdir(), 'aap-dl-inplace-'));
  t.after(() => rm(targetDir, { recursive: true, force: true }));
  const filePath = path.join(targetDir, 'already.bin');
  await writeFile(filePath, 'ok');
  const receipt = await deliverDownloadedFile(filePath, targetDir);
  assert.equal(receipt.moved, false);
  assert.equal(path.resolve(receipt.path), path.resolve(filePath));
  assert.equal(receipt.bytes, 2);
});

test('allocateUniquePath increments suffix cleanly', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-dl-unique-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'a.txt'), '0');
  await writeFile(path.join(dir, 'a (1).txt'), '1');
  const next = await allocateUniquePath(dir, 'a.txt');
  assert.equal(path.basename(next), 'a (2).txt');
});
