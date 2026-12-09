import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildDesktopSystemPrompt } from '../tools-schema.mjs';
import { appendDesktopTraceIndex, listDesktopTraces } from '../trace.mjs';
import { resolveUniformSpeed } from '../../shared/video-encoder.mjs';
import {
  encodeDesktopRecording,
  normalizeDesktopRecordVideo,
  normalizeRegionRect,
} from '../video-recorder.mjs';

// Minimal valid 1x1 JPEG bytes for html fallback & ffmpeg smoke test
const TINY_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64',
);

test('normalizeDesktopRecordVideo defaults and validation', () => {
  assert.equal(normalizeDesktopRecordVideo(false, 'C:\\tmp'), null);
  const def = normalizeDesktopRecordVideo(true, 'C:\\tmp');
  assert.equal(def.enabled, true);
  assert.equal(def.mode, 'auto');
  assert.equal(def.speed, 'auto');
  assert.equal(def.trimIdle, true);
  assert.equal(def.maxIdleGapMs, 1500);
  assert.equal(def.showCursor, true);
  assert.equal(def.showActionHud, true);

  const custom = normalizeDesktopRecordVideo({
    mode: 'manual',
    speed: 1.5,
    trimIdle: false,
    maxIdleGapMs: 900,
    showCursor: false,
    showActionHud: true,
    maxDurationMs: 20_000,
    region: { x: 100, y: 100, width: 600, height: 500 },
  }, 'C:\\tmp');
  assert.equal(custom.mode, 'manual');
  assert.equal(custom.speed, 1.5);
  assert.equal(custom.trimIdle, false);
  assert.equal(custom.maxIdleGapMs, 900);
  assert.equal(custom.showCursor, false);
  assert.deepEqual(custom.region, { x: 100, y: 100, width: 600, height: 500 });

  assert.throws(() => normalizeDesktopRecordVideo({ speed: 20 }, 'C:\\tmp'));
  assert.throws(() => normalizeDesktopRecordVideo({ mode: 'bad' }, 'C:\\tmp'));
  assert.throws(() => normalizeDesktopRecordVideo({ maxIdleGapMs: 150 }, 'C:\\tmp'));
  assert.throws(() => normalizeRegionRect('bad'));
});

test('resolveUniformSpeed picks natural constant speed', () => {
  assert.equal(resolveUniformSpeed([{ timestampMs: 0 }, { timestampMs: 4000 }], 'auto'), 1);
  assert.equal(resolveUniformSpeed([{ timestampMs: 0 }, { timestampMs: 12000 }], 'auto'), 1.5);
  assert.equal(resolveUniformSpeed([{ timestampMs: 0 }, { timestampMs: 22000 }], 'auto'), 2);
  assert.equal(resolveUniformSpeed([{ timestampMs: 0 }, { timestampMs: 40000 }], 'auto'), 2.5);
  assert.equal(resolveUniformSpeed([{ timestampMs: 0 }, { timestampMs: 40000 }], 1.25), 1.25);
});

test('encodeDesktopRecording writes HTML replay cleanly and cleans framesDir', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aap-cu-rec-'));
  try {
    const framesDir = path.join(root, 'frames');
    const outDir = path.join(root, 'out');
    await writeFile(path.join(root, 'placeholder'), 'ok');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(framesDir, { recursive: true });
    const f1 = path.join(framesDir, 'frame-0001.jpg');
    const f2 = path.join(framesDir, 'frame-0002.jpg');
    await writeFile(f1, TINY_JPEG);
    await writeFile(f2, TINY_JPEG);

    const rec = await encodeDesktopRecording({
      frames: [
        { file: f1, timestampMs: 1000, width: 640, height: 480 },
        { file: f2, timestampMs: 1500, width: 640, height: 480 },
      ],
      framesDir,
      outDir,
      format: 'html',
      speed: 1,
    });

    assert.equal(rec.format, 'html');
    assert.equal(rec.frameCount, 2);
    assert.equal(rec.speed, 1);
    assert.ok(rec.bytes > 200);
    const html = await readFile(rec.path, 'utf8');
    assert.ok(html.includes('AAP Computer Use Recording Replay'));
    await assert.rejects(() => stat(framesDir));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('buildDesktopSystemPrompt adapts shortcuts per OS', () => {
  const winPrompt = buildDesktopSystemPrompt({ platform: 'win32', recordVideoMode: 'manual' });
  assert.ok(winPrompt.includes('Windows desktop operator'));
  assert.ok(winPrompt.includes('["ctrl", "c"]'));
  assert.ok(winPrompt.includes('RECORDING (MANUAL MODE)'));

  const macPrompt = buildDesktopSystemPrompt({ platform: 'darwin' });
  assert.ok(macPrompt.includes('macOS desktop operator'));
  assert.ok(macPrompt.includes('["cmd", "c"]'));
});

test('unified desktop trace index appends and filters entries', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aap-cu-trace-idx-'));
  try {
    await appendDesktopTraceIndex(root, { traceId: 'cu_1111111111111111', tool: 'desktop_inspect', ok: true });
    await appendDesktopTraceIndex(root, { traceId: 'cu_2222222222222222', tool: 'desktop_task', ok: false, completed: false });
    await appendDesktopTraceIndex(root, { traceId: 'cu_3333333333333333', tool: 'desktop_act', ok: true });

    const all = await listDesktopTraces(root, { limit: 10 });
    assert.equal(all.total, 3);
    assert.equal(all.traces[0].traceId, 'cu_3333333333333333');

    const failed = await listDesktopTraces(root, { onlyFailed: true });
    assert.equal(failed.total, 1);
    assert.equal(failed.traces[0].traceId, 'cu_2222222222222222');

    const byTool = await listDesktopTraces(root, { tool: 'desktop_inspect' });
    assert.equal(byTool.total, 1);
    assert.equal(byTool.traces[0].traceId, 'cu_1111111111111111');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
