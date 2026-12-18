import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { reviewSchema, runReview, isolatedReview, priorReviewEnvironment } from './review-service.mjs';

test('review rejects arbitrary locations and oversized drawing input', async () => {
  assert.throws(() => reviewSchema.parse({ op: 'verify', reportId: '../data' }));
  assert.throws(() => reviewSchema.parse({ op: 'render', marks: [{ kind: 'rect' }] }));
  assert.throws(() => reviewSchema.parse({ op: 'render', marks: Array(101).fill({ kind: 'rect', selector: 'main' }) }));
  await assert.rejects(isolatedReview(null, { op: 'open' }, {}), /paired/);
  await assert.rejects(priorReviewEnvironment('.', '../data'));
});

test('missing mask, navigation and failures never produce a successful review', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'review-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let moved = false, cleaned = false, mask;
  const page = { async evaluate(fn, input) {
    if (fn.name === 'reviewInk') {
      if (input.op === 'clear') cleaned = true;
      return { marks: [] };
    }
    if (fn.name === 'reviewAudit') return { marks: mask ? [mask] : [], issues: [] };
    if (String(fn).includes('querySelectorAll')) return [];
    return input ? !moved : { url: 'https://example.test/', epoch: 1 };
  } };
  const req = { op: 'render', marks: [{ kind: 'rect', selector: 'button' }] };
  const opts = { directory, capture: async () => { throw Error('capture failed'); } };
  mask = { kind: 'redact', missing: true };
  await assert.rejects(runReview(page, req, opts), /privacy mask/);
  mask = null;
  await assert.rejects(runReview(page, req, opts), /capture failed/);
  assert.ok(cleaned);
  moved = true;
  await assert.rejects(runReview(page, req, opts), /navigation/);
});

test('multiple findings at the same target retain individual ids but share a single visual pin', async () => {
  const { auditCaptions } = await import('./review-service.mjs');
  const issues = ['overflowNodes', 'clippedTextNodes'].map((rule, i) => ({markId: String(i), rule}));
  const marks = issues.map(i => ({ id: i.markId, box: { x: 10, y: 20, width: 90, height: 24 } }));
  const labels = auditCaptions(marks, issues);
  assert.equal(labels.length, 1);
  assert.deepEqual(issues.map(i => i.pin), [1, 1]);
  assert.match(labels[0].label, /内容溢出.*文字截断/);
});


test('verification replays the actual mobile device, never a legacy layout width', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'review-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const id = 'd53a4eb1-d3c8-4760-8368-d2c60eb8aa4c';
  const context = { width: 980, height: 2120, dpr: 3, dark: true };
  const viewport = { width: 390, height: 844, mobile: true, mobilePlatform: 'ios', deviceScaleFactor: 3 };
  const save = fields => writeFile(path.join(directory, 'review-' + id + '.json'), JSON.stringify({ id, context, ...fields }));
  await save({ mobile: true, viewport });
  assert.deepEqual(await priorReviewEnvironment(directory, id), { viewport, colorScheme: 'dark' });
  await save({ mobile: true });
  await assert.rejects(priorReviewEnvironment(directory, id), /lacks device viewport/);
  await save({ mobile: false });
  assert.deepEqual((await priorReviewEnvironment(directory, id)).viewport,
    { width: 980, height: 2120, deviceScaleFactor: 3, mobile: false });
});
