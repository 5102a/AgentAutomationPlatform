import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { applyRecordingViewportDpr, encodeRecordingFrames, normalizeRecordVideo, resolveFfmpeg, resolveRecordingQuality } from './screencast-recorder.mjs';
import { createPairedRecordingController } from './paired-recording.mjs';

test('normalizeRecordVideo validates boolean, object, bounds, and absolute dir', () => {
  const def = path.resolve(tmpdir(), 'aap-rec-default');
  assert.equal(normalizeRecordVideo(undefined, def), null);
  assert.equal(normalizeRecordVideo(false, def), null);
  const basic = normalizeRecordVideo(true, def);
  assert.equal(basic.enabled, true);
  assert.equal(basic.maxDurationMs, 120_000);
  assert.equal(basic.format, 'auto');
  assert.equal(basic.quality, 'high');
  assert.equal(basic.trimIdle, true);
  assert.equal(basic.maxIdleGapMs, 1500);
  assert.equal(basic.dir, def);

  const custom = normalizeRecordVideo({ maxDurationMs: 45_000, format: 'mp4', quality: 'ultra', aspectRatio: '16:9', speed: 2, trimIdle: false, maxIdleGapMs: 800 }, def);
  assert.equal(custom.maxDurationMs, 45_000);
  assert.equal(custom.format, 'mp4');
  assert.equal(custom.quality, 'ultra');
  assert.equal(custom.speed, 2);
  assert.equal(custom.trimIdle, false);
  assert.equal(custom.maxIdleGapMs, 800);
  assert.deepEqual(custom.targetViewport, { width: 1280, height: 720 });

  assert.equal(resolveRecordingQuality('standard').maxWidth, 1280);
  assert.equal(resolveRecordingQuality('high').maxWidth, 1920);
  assert.equal(resolveRecordingQuality('ultra').maxWidth, 2560);
  assert.throws(() => resolveRecordingQuality('bad'), /quality/);

  assert.deepEqual(applyRecordingViewportDpr({ width: 1280, height: 720 }, basic), { width: 1280, height: 720, deviceScaleFactor: 2 });
  assert.deepEqual(
    applyRecordingViewportDpr({ width: 1280, height: 720 }, normalizeRecordVideo({ quality: 'standard' }, def)),
    { width: 1280, height: 720, deviceScaleFactor: 1 },
  );
  assert.deepEqual(
    applyRecordingViewportDpr({ width: 1280, height: 720, deviceScaleFactor: 1 }, basic),
    { width: 1280, height: 720, deviceScaleFactor: 1 },
  );

  const customRes = normalizeRecordVideo({ resolution: { width: 1441, height: 901 } }, def);
  assert.deepEqual(customRes.targetViewport, { width: 1440, height: 900 });

  assert.throws(() => normalizeRecordVideo({ maxDurationMs: 1000 }, def), /maxDurationMs/);
  assert.throws(() => normalizeRecordVideo({ dir: 'relative/path' }, def), /absolute/);
  assert.throws(() => normalizeRecordVideo({ aspectRatio: 'bad' }, def), /aspectRatio/);
  assert.throws(() => normalizeRecordVideo({ quality: '4k' }, def), /quality/);
  assert.throws(() => normalizeRecordVideo({ maxIdleGapMs: 100 }, def), /maxIdleGapMs/);
  assert.throws(() => normalizeRecordVideo({ maxIdleGapMs: 99_999 }, def), /maxIdleGapMs/);
  assert.equal(normalizeRecordVideo({ maxIdleGapMs: 0 }, def).maxIdleGapMs, 0);
});

test('encodeRecordingFrames generates html replay without external tools and mp4 when ffmpeg is available', async () => {
  const work = await mkdtemp(path.join(tmpdir(), 'aap-rec-test-'));
  try {
    // 1x1 valid JPEG bytes
    const tinyJpeg = Buffer.from(
      '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
      'base64'
    );
    const framesDir1 = path.join(work, 'frames-html');
    const outDir = path.join(work, 'out');
    const f1 = path.join(framesDir1, 'frame-00001.jpg');
    const f2 = path.join(framesDir1, 'frame-00002.jpg');
    await (await import('node:fs/promises')).mkdir(framesDir1, { recursive: true });
    await writeFile(f1, tinyJpeg);
    await writeFile(f2, tinyJpeg);

    const htmlRes = await encodeRecordingFrames({
      frames: [{ file: f1, timestampMs: 1000 }, { file: f2, timestampMs: 1400 }],
      framesDir: framesDir1,
      outDir,
      format: 'html',
      maxDurationMs: 30_000,
    });
    assert.equal(htmlRes.format, 'html');
    assert.equal(htmlRes.frames, 2);
    assert.ok(htmlRes.bytes > 200);
    const htmlContent = await readFile(htmlRes.path, 'utf8');
    assert.ok(htmlContent.includes('data:image/jpeg;base64,'));

    const ffmpeg = await resolveFfmpeg();
    if (ffmpeg) {
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const execFileAsync = promisify(execFile);
      const framesDir2 = path.join(work, 'frames-mp4');
      const m1 = path.join(framesDir2, 'frame-00001.jpg');
      const m2 = path.join(framesDir2, 'frame-00002.jpg');
      await (await import('node:fs/promises')).mkdir(framesDir2, { recursive: true });
      await execFileAsync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64', '-frames:v', '1', m1], { windowsHide: true });
      await execFileAsync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=green:s=64x64', '-frames:v', '1', m2], { windowsHide: true });
      const mp4Res = await encodeRecordingFrames({
        frames: [{ file: m1, timestampMs: 1000 }, { file: m2, timestampMs: 1500 }],
        framesDir: framesDir2,
        outDir,
        format: 'mp4',
        maxDurationMs: 30_000,
        clip: { x: 8, y: 8, width: 32, height: 32 },
        viewport: { width: 64, height: 64 },
      });
      assert.equal(mp4Res.format, 'mp4');
      assert.equal(mp4Res.frames, 2);
      assert.deepEqual(mp4Res.clip, { x: 8, y: 8, width: 32, height: 32 });
      assert.ok(mp4Res.bytes > 200);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('paired recording controller keeps action markers without mixing captureScreenshot into screencast frames', async () => {
  const work = await mkdtemp(path.join(tmpdir(), 'aap-paired-rec-test-'));
  try {
    const tinyJpegBase64 = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
    const tinyJpeg = Buffer.from(tinyJpegBase64, 'base64');
    const outDir = path.join(work, 'out');
    let screenshotCalls = 0;
    let capturedFramesDir = null;
    let startRecordingArgs = null;
    const page = {
      async evaluate(fn) {
        return await fn();
      },
      async sendCDP(method) {
        if (method === 'Page.captureScreenshot') {
          screenshotCalls += 1;
          return { data: tinyJpegBase64 };
        }
        return {};
      },
    };
    const activeSession = {
      page,
      async startRecording(args) {
        startRecordingArgs = args;
        capturedFramesDir = args.framesDir;
      },
      async stopRecording() {
        const f1 = path.join(capturedFramesDir, 'frame-00001.jpg');
        const f2 = path.join(capturedFramesDir, 'frame-00002.jpg');
        const f3 = path.join(capturedFramesDir, 'frame-00003.jpg');
        await writeFile(f1, tinyJpeg);
        await writeFile(f2, tinyJpeg);
        await writeFile(f3, tinyJpeg);
        return {
          frames: [
            { file: f1, timestampMs: 2000 },
            { file: f2, timestampMs: 2100 },
            { file: f3, timestampMs: 2200 },
          ],
          truncatedByLimit: false,
        };
      },
    };
    const ctrl = createPairedRecordingController({
      config: {
        configFile: path.join(work, 'local.json'),
        recordVideo: { enabled: true, mode: 'auto', maxDurationMs: 30_000, dir: outDir, format: 'html', speed: 1, showCursor: true, showActionHud: true },
      },
      getActiveSession: () => activeSession,
    });

    await ctrl.start(page);
    assert.equal(screenshotCalls, 1, 'start captures one fallback anchor screenshot');
    assert.equal(startRecordingArgs?.quality, 92, 'default high quality passes JPEG quality 92');
    assert.equal(startRecordingArgs?.maxWidth, 1920, 'default high quality caps capture at 1920x1080');
    assert.equal(startRecordingArgs?.maxHeight, 1080);
    await ctrl.captureKeyframe(page, 'pre', { op: 'click' });
    await ctrl.captureKeyframe(page, 'post', { op: 'click' });
    await ctrl.captureKeyframe(page, 'pre', { op: 'fill' });
    await ctrl.captureKeyframe(page, 'post', { op: 'fill' });
    assert.equal(screenshotCalls, 1, 'intermediate pre/post markers must not trigger Page.captureScreenshot');

    const saved = await ctrl.finalize();
    assert.ok(saved, 'finalize must produce recording output');
    assert.equal(saved.quality, 'high');
    assert.equal(screenshotCalls, 1, 'finalize must not capture redundant end screenshot when screencast has frames');
    assert.equal(saved.frames, 3, 'encoded output must exclusively use the 3 homogeneous screencast frames without mixing start anchor');
    assert.equal(saved.actionMarkerCount, 4, 'timeline markers for all pre/post actions are still preserved');

    // Static page fallback: when screencast returns 0 frames, fall back cleanly to the anchor screenshot
    screenshotCalls = 0;
    const staticSession = {
      page,
      async startRecording({ framesDir }) {
        capturedFramesDir = framesDir;
      },
      async stopRecording() {
        return { frames: [], truncatedByLimit: false };
      },
    };
    const staticCtrl = createPairedRecordingController({
      config: {
        configFile: path.join(work, 'local.json'),
        recordVideo: { enabled: true, mode: 'auto', maxDurationMs: 30_000, dir: outDir, format: 'html', speed: 1, showCursor: true, showActionHud: true },
      },
      getActiveSession: () => staticSession,
    });
    await staticCtrl.start(page);
    const staticSaved = await staticCtrl.finalize();
    assert.ok(staticSaved, 'static page fallback must still produce a valid recording');
    assert.equal(staticSaved.frames, 1, 'static fallback uses the homogeneous start anchor screenshot');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('encodeRecordingFrames compacts a 41s recording with long dead stretches into a tight active clip by default and honors trimIdle=false', async () => {
  const work = await mkdtemp(path.join(tmpdir(), 'aap-rec-trim-'));
  try {
    const { mkdir } = await import('node:fs/promises');
    const outDir = path.join(work, 'out');
    const makeFrames = async sub => {
      const dir = path.join(work, sub);
      await mkdir(dir, { recursive: true });
      const specs = [
        ['f0.jpg', 100_000, 40_000],
        ['f1.jpg', 112_000, 40_050],
        ['f2.jpg', 114_000, 48_000],
        ['f3.jpg', 116_000, 56_000],
        ['f4.jpg', 128_000, 64_000],
        ['f5.jpg', 130_000, 72_000],
        ['f6.jpg', 141_000, 72_060],
      ];
      const list = [];
      for (const [name, ts, size] of specs) {
        const file = path.join(dir, name);
        await writeFile(file, Buffer.alloc(size, 0x41));
        list.push({ file, timestampMs: ts });
      }
      return { dir, list };
    };
    const markers = [
      { tag: 'start', offsetMs: 0, timestampMs: 100_000 },
      { tag: 'pre', op: 'click', offsetMs: 14_000, timestampMs: 114_000 },
      { tag: 'post', op: 'fill', offsetMs: 16_000, timestampMs: 116_000 },
      { tag: 'pre', op: 'click', offsetMs: 28_000, timestampMs: 128_000 },
      { tag: 'post', op: 'click', offsetMs: 30_000, timestampMs: 130_000 },
      { tag: 'end', offsetMs: 41_000, timestampMs: 141_000 },
    ];

    const a = await makeFrames('trim-on');
    const trimmed = await encodeRecordingFrames({
      frames: a.list,
      framesDir: a.dir,
      outDir,
      format: 'html',
      speed: 'auto',
      trimIdle: true,
      maxIdleGapMs: 1500,
      maxDurationMs: 120_000,
      markers,
    });
    assert.equal(trimmed.trimIdle, true);
    assert.equal(trimmed.speed, 1, 'compacted clip under 18s should play at natural 1x speed');
    assert.equal(trimmed.frames, 7, 'process frames including opening/ending anchors must be kept rather than chopped out');
    assert.ok(trimmed.rawDurationMs >= 41_000);
    assert.ok(trimmed.durationMs >= 8_000 && trimmed.durationMs <= 10_500, `expected smooth buffered clip ~9s, got ${trimmed.durationMs}ms`);
    assert.ok(trimmed.trimmedIdleMs >= 31_000);

    const b = await makeFrames('trim-off');
    const raw = await encodeRecordingFrames({
      frames: b.list,
      framesDir: b.dir,
      outDir,
      format: 'html',
      speed: 1,
      trimIdle: false,
      maxDurationMs: 120_000,
      markers,
    });
    assert.equal(raw.trimIdle, false);
    assert.ok(raw.durationMs >= 41_000, `trimIdle=false must preserve full 41s duration, got ${raw.durationMs}ms`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
