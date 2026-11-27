import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_RECORDING_MS = 120_000;
export const MIN_RECORDING_MS = 5_000;
export const MAX_RECORDING_MS = 300_000;

const ASPECT_PRESETS = {
  '16:9': { width: 1280, height: 720 },
  '16:10': { width: 1280, height: 800 },
  '4:3': { width: 1024, height: 768 },
  '1:1': { width: 800, height: 800 },
  '9:16': { width: 406, height: 720 },
};

export function resolveRecordingDimensions({ aspectRatio = 'auto', resolution } = {}) {
  if (resolution) {
    const w = Math.round(Number(resolution.width));
    const h = Math.round(Number(resolution.height));
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 320 || w > 1920 || h < 320 || h > 1200) {
      throw new Error('recordVideo.resolution requires width in 320..1920 and height in 320..1200.');
    }
    return { width: w - (w % 2), height: h - (h % 2) };
  }
  if (!aspectRatio || aspectRatio === 'auto') return undefined;
  if (ASPECT_PRESETS[aspectRatio]) return { ...ASPECT_PRESETS[aspectRatio] };
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(String(aspectRatio).trim());
  if (!m) throw new Error(`Invalid recordVideo.aspectRatio: ${aspectRatio}`);
  const rw = Number(m[1]);
  const rh = Number(m[2]);
  if (!(rw > 0) || !(rh > 0)) throw new Error(`Invalid recordVideo.aspectRatio: ${aspectRatio}`);
  const isPortrait = rh > rw;
  let width = isPortrait ? Math.round((720 * rw) / rh) : 1280;
  let height = isPortrait ? 720 : Math.round((1280 * rh) / rw);
  width = Math.max(320, Math.min(1920, width));
  height = Math.max(320, Math.min(1200, height));
  return { width: width - (width % 2), height: height - (height % 2) };
}

export function normalizeClipRect(clip) {
  if (!clip) return undefined;
  if (typeof clip !== 'object') throw new Error('clip must be an object with x, y, width, height.');
  const x = Math.max(0, Math.round(Number(clip.x)));
  const y = Math.max(0, Math.round(Number(clip.y)));
  const width = Math.round(Number(clip.width));
  const height = Math.round(Number(clip.height));
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height) || width < 16 || height < 16) {
    throw new Error('clip requires finite x>=0, y>=0, width>=16, height>=16.');
  }
  return { x, y, width, height };
}

export function normalizeRecordVideo(input, defaultDir) {
  if (!input) return null;
  if (input === true) {
    return {
      enabled: true,
      mode: 'auto',
      maxDurationMs: DEFAULT_MAX_RECORDING_MS,
      dir: defaultDir,
      format: 'auto',
      speed: 'auto',
      showCursor: true,
      showActionHud: true,
    };
  }
  if (typeof input !== 'object' || input.enabled === false) return null;
  const mode = input.mode || 'auto';
  if (mode !== 'auto' && mode !== 'manual') {
    throw new Error('recordVideo.mode must be "auto" or "manual".');
  }
  const maxDurationMs = input.maxDurationMs === undefined ? DEFAULT_MAX_RECORDING_MS : Number(input.maxDurationMs);
  if (!Number.isInteger(maxDurationMs) || maxDurationMs < MIN_RECORDING_MS || maxDurationMs > MAX_RECORDING_MS) {
    throw new Error(`recordVideo.maxDurationMs must be an integer between ${MIN_RECORDING_MS} and ${MAX_RECORDING_MS}.`);
  }
  const dir = input.dir?.trim()
    ? (path.isAbsolute(input.dir.trim()) ? input.dir.trim() : (() => { throw new Error('recordVideo.dir must be an absolute path.'); })())
    : defaultDir;
  const format = input.format || 'auto';
  if (!['auto', 'mp4', 'webm', 'html'].includes(format)) {
    throw new Error(`Unsupported recordVideo.format: ${format}`);
  }
  const rawSpeed = input.speed === undefined ? 'auto' : input.speed;
  if (rawSpeed !== 'auto') {
    const num = Number(rawSpeed);
    if (!Number.isFinite(num) || num < 0.25 || num > 8) {
      throw new Error('recordVideo.speed must be "auto" or a number between 0.25 and 8.');
    }
  }
  const speed = rawSpeed === 'auto' ? 'auto' : Number(rawSpeed);
  const showCursor = input.showCursor !== false;
  const showActionHud = input.showActionHud !== false;
  const aspectRatio = input.aspectRatio || 'auto';
  const targetViewport = resolveRecordingDimensions({ aspectRatio, resolution: input.resolution });
  const clip = normalizeClipRect(input.clip);
  const clipSelector = typeof input.clipSelector === 'string' && input.clipSelector.trim() ? input.clipSelector.trim() : undefined;
  return {
    enabled: true,
    mode,
    maxDurationMs,
    dir,
    format,
    speed,
    showCursor,
    showActionHud,
    aspectRatio,
    ...(targetViewport ? { targetViewport } : {}),
    ...(clip ? { clip } : {}),
    ...(clipSelector ? { clipSelector } : {}),
  };
}

let cachedFfmpeg;
export async function resolveFfmpeg() {
  if (cachedFfmpeg !== undefined) return cachedFfmpeg;
  const candidate = process.env.AAP_FFMPEG_PATH?.trim() || 'ffmpeg';
  try {
    await execFileAsync(candidate, ['-version'], { timeout: 5000, windowsHide: true });
    cachedFfmpeg = candidate;
  } catch {
    cachedFfmpeg = null;
  }
  return cachedFfmpeg;
}

function resolveUniformSpeed(frames, speed = 'auto') {
  if (typeof speed === 'number' && Number.isFinite(speed)) return speed;
  if (frames.length < 2) return 1;
  const rawSpanMs = Math.max(0, frames[frames.length - 1].timestampMs - frames[0].timestampMs);
  // 整段统一恒定倍速：按总耗时挑选自然倍速，保持所有动效与操作之间的真实相对比例
  if (rawSpanMs >= 35_000) return 2.5;
  if (rawSpanMs >= 18_000) return 2;
  if (rawSpanMs >= 10_000) return 1.5;
  return 1;
}

function buildFrameDurations(frames, speed = 'auto') {
  const effectiveSpeed = resolveUniformSpeed(frames, speed);
  const result = [];
  for (let i = 0; i < frames.length; i++) {
    const cur = frames[i];
    const next = frames[i + 1];
    const isLast = i === frames.length - 1;
    const rawGap = next ? Math.max(20, next.timestampMs - cur.timestampMs) : 700;
    const durMs = isLast
      ? Math.max(400, Math.round(700 / Math.min(2, effectiveSpeed)))
      : Math.max(20, Math.round(rawGap / effectiveSpeed));
    result.push({ file: cur.file, durMs: Number.isFinite(durMs) ? durMs : 200 });
  }
  return { timed: result, effectiveSpeed };
}

async function writeHtmlReplay(timedFrames, outPath) {
  const embedded = [];
  for (const item of timedFrames) {
    const buf = await readFile(item.file);
    embedded.push({ src: 'data:image/jpeg;base64,' + buf.toString('base64'), durMs: item.durMs });
  }
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>AAP Browser Recording Replay</title>
<style>
  body { margin: 0; background: #0f172a; color: #f8fafc; font-family: system-ui, sans-serif; display: flex; flex-direction: column; align-items: center; padding: 16px; }
  img { max-width: 100%; max-height: 82vh; border: 1px solid #334155; border-radius: 8px; background: #000; }
  .bar { margin-top: 12px; display: flex; gap: 10px; align-items: center; }
  button { padding: 6px 14px; border-radius: 6px; border: 1px solid #475569; background: #1e293b; color: #fff; cursor: pointer; }
</style>
</head>
<body>
  <img id="screen" alt="recording frame" />
  <div class="bar">
    <button id="toggle">Pause</button>
    <input id="seek" type="range" min="0" max="${Math.max(0, embedded.length - 1)}" value="0" style="width:320px;" />
    <span id="info"></span>
  </div>
  <script>
    const frames = ${JSON.stringify(embedded)};
    let idx = 0, playing = true, timer = null;
    const img = document.getElementById('screen');
    const seek = document.getElementById('seek');
    const info = document.getElementById('info');
    const toggle = document.getElementById('toggle');
    function show(i) {
      idx = Math.max(0, Math.min(frames.length - 1, i));
      if (!frames.length) return;
      img.src = frames[idx].src;
      seek.value = String(idx);
      info.textContent = (idx + 1) + ' / ' + frames.length;
    }
    function tick() {
      clearTimeout(timer);
      if (!playing || frames.length <= 1) return;
      timer = setTimeout(() => { show((idx + 1) % frames.length); tick(); }, frames[idx].durMs);
    }
    toggle.onclick = () => { playing = !playing; toggle.textContent = playing ? 'Pause' : 'Play'; if (playing) tick(); else clearTimeout(timer); };
    seek.oninput = () => { show(Number(seek.value)); if (playing) tick(); };
    show(0); tick();
  </script>
</body>
</html>`;
  await writeFile(outPath, html, 'utf8');
}

export async function encodeRecordingFrames({ frames, framesDir, outDir, format = 'auto', speed = 'auto', maxDurationMs, truncatedByLimit = false, clip, viewport }) {
  if (!Array.isArray(frames) || frames.length === 0) {
    await rm(framesDir, { recursive: true, force: true }).catch(() => {});
    return null;
  }
  await mkdir(outDir, { recursive: true });
  const { timed, effectiveSpeed } = buildFrameDurations(frames, speed);
  const totalDurationMs = timed.reduce((sum, item) => sum + item.durMs, 0);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baseName = `recording-${stamp}-${randomUUID().slice(0, 6)}`;
  const ffmpeg = format === 'html' ? null : await resolveFfmpeg();
  let targetFormat = format === 'auto' ? (ffmpeg ? 'mp4' : 'html') : format;
  if ((targetFormat === 'mp4' || targetFormat === 'webm') && !ffmpeg) {
    targetFormat = 'html';
  }
  const outPath = path.join(outDir, `${baseName}.${targetFormat}`);

  let vfFilter = 'pad=ceil(iw/2)*2:ceil(ih/2)*2';
  if (clip && viewport?.width > 0 && viewport?.height > 0) {
    const rx = Math.max(0, Math.min(0.95, clip.x / viewport.width));
    const ry = Math.max(0, Math.min(0.95, clip.y / viewport.height));
    const rw = Math.max(0.05, Math.min(1 - rx, clip.width / viewport.width));
    const rh = Math.max(0.05, Math.min(1 - ry, clip.height / viewport.height));
    vfFilter = `crop=w=max(16\\,trunc(iw*${rw.toFixed(6)})):h=max(16\\,trunc(ih*${rh.toFixed(6)})):x=trunc(iw*${rx.toFixed(6)}):y=trunc(ih*${ry.toFixed(6)}),pad=ceil(iw/2)*2:ceil(ih/2)*2`;
  } else if (clip) {
    vfFilter = `crop=w=min(iw\\,${clip.width}):h=min(ih\\,${clip.height}):x=min(iw-16\\,${clip.x}):y=min(ih-16\\,${clip.y}),pad=ceil(iw/2)*2:ceil(ih/2)*2`;
  }

  try {
    if (targetFormat === 'html') {
      await writeHtmlReplay(timed, outPath);
    } else {
      const concatLines = [];
      for (const item of timed) {
        const escaped = item.file.replace(/\\/g, '/').replace(/'/g, "'\\''");
        concatLines.push(`file '${escaped}'`);
        concatLines.push(`duration ${(item.durMs / 1000).toFixed(3)}`);
      }
      // ffmpeg concat demuxer requires repeating the final file entry so its duration is respected
      const lastEscaped = timed[timed.length - 1].file.replace(/\\/g, '/').replace(/'/g, "'\\''");
      concatLines.push(`file '${lastEscaped}'`);
      const listPath = path.join(framesDir, 'concat.txt');
      await writeFile(listPath, concatLines.join('\n') + '\n', 'utf8');
      const args = targetFormat === 'webm'
        ? ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-vf', vfFilter, '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '34', '-pix_fmt', 'yuv420p', outPath]
        : ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-vf', vfFilter, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', outPath];
      await execFileAsync(ffmpeg, args, { timeout: 30_000, windowsHide: true });
    }
    const st = await stat(outPath);
    return {
      path: outPath,
      format: targetFormat,
      frames: frames.length,
      durationMs: Math.round(totalDurationMs),
      speed: effectiveSpeed,
      bytes: st.size,
      maxDurationMs,
      truncatedByLimit: Boolean(truncatedByLimit),
      ...(clip ? { clip } : {}),
    };
  } finally {
    await rm(framesDir, { recursive: true, force: true }).catch(() => {});
  }
}
