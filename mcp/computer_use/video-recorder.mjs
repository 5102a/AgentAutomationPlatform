import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_RECORDING_MS = 120_000;
export const MIN_RECORDING_MS = 5_000;
export const MAX_RECORDING_MS = 300_000;

export function normalizeRegionRect(region) {
  if (!region) return undefined;
  if (typeof region !== 'object') throw new Error('region must be an object with x, y, width, height (0..1000).');
  const x = Math.max(0, Math.min(999, Number(region.x)));
  const y = Math.max(0, Math.min(999, Number(region.y)));
  const width = Math.max(1, Math.min(1000 - x, Number(region.width)));
  const height = Math.max(1, Math.min(1000 - y, Number(region.height)));
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
    throw new Error('region requires finite x, y, width, height in 0..1000.');
  }
  return { x, y, width, height };
}

export function normalizeDesktopRecordVideo(input, defaultDir) {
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
  const region = normalizeRegionRect(input.region);
  const maxDimension = input.maxDimension === undefined
    ? 1280
    : Math.max(480, Math.min(1920, Math.round(Number(input.maxDimension) || 1280)));

  return {
    enabled: true,
    mode,
    maxDurationMs,
    dir,
    format,
    speed,
    showCursor,
    showActionHud,
    maxDimension,
    ...(region ? { region } : {}),
  };
}

let cachedFfmpeg;
let cachedVfrFlag;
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

// ffmpeg 6+ replaced `-vsync` with `-fps_mode` and newer builds reject `-vsync` outright,
// so pick the flag the installed build actually understands instead of failing the encode.
async function resolveVfrFlag(ffmpeg) {
  if (cachedVfrFlag !== undefined) return cachedVfrFlag;
  let major = null;
  try {
    const { stdout } = await execFileAsync(ffmpeg, ['-version'], { timeout: 5000, windowsHide: true });
    const m = /ffmpeg version\s+n?(\d+)\./.exec(stdout);
    if (m) major = Number(m[1]);
  } catch {
    major = null;
  }
  cachedVfrFlag = major !== null && major >= 6 ? ['-fps_mode', 'vfr'] : ['-vsync', 'vfr'];
  return cachedVfrFlag;
}

export function resolveUniformSpeed(frames, speed = 'auto') {
  if (typeof speed === 'number' && Number.isFinite(speed)) return speed;
  if (!Array.isArray(frames) || frames.length < 2) return 1;
  const rawSpanMs = Math.max(0, frames[frames.length - 1].timestampMs - frames[0].timestampMs);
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
    const rawGap = next ? Math.max(40, next.timestampMs - cur.timestampMs) : 700;
    const durMs = isLast
      ? Math.max(400, Math.round(700 / Math.min(2, effectiveSpeed)))
      : Math.max(40, Math.round(rawGap / effectiveSpeed));
    result.push({ file: cur.file, durMs: Number.isFinite(durMs) ? durMs : 250 });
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
<title>AAP Computer Use Recording Replay</title>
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

export async function encodeDesktopRecording({
  frames,
  framesDir,
  outDir,
  format = 'auto',
  speed = 'auto',
  maxDurationMs = DEFAULT_MAX_RECORDING_MS,
  truncatedByLimit = false,
}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    if (framesDir) await rm(framesDir, { recursive: true, force: true }).catch(() => {});
    return null;
  }
  await mkdir(outDir, { recursive: true });
  const { timed, effectiveSpeed } = buildFrameDurations(frames, speed);
  const totalDurationMs = timed.reduce((sum, item) => sum + item.durMs, 0);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baseName = `desktop-recording-${stamp}-${randomUUID().slice(0, 6)}`;
  const ffmpeg = format === 'html' ? null : await resolveFfmpeg();
  let targetFormat = format === 'auto' ? (ffmpeg ? 'mp4' : 'html') : format;
  if ((targetFormat === 'mp4' || targetFormat === 'webm') && !ffmpeg) {
    targetFormat = 'html';
  }
  const outPath = path.join(outDir, `${baseName}.${targetFormat}`);
  const vfrFlag = (targetFormat === 'html') ? [] : await resolveVfrFlag(ffmpeg);

  // Scale all frames to the first frame's even dimensions so window resizes never break ffmpeg concat
  const firstW = Math.max(2, (frames[0].width || 1280) - ((frames[0].width || 1280) % 2));
  const firstH = Math.max(2, (frames[0].height || 720) - ((frames[0].height || 720) % 2));
  const vfFilter = `scale=${firstW}:${firstH}:force_original_aspect_ratio=decrease,pad=${firstW}:${firstH}:(ow-iw)/2:(oh-ih)/2:color=0x0f172a`;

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
      const lastEscaped = timed[timed.length - 1].file.replace(/\\/g, '/').replace(/'/g, "'\\''");
      concatLines.push(`file '${lastEscaped}'`);
      const listPath = path.join(framesDir, 'frames.txt');
      await writeFile(listPath, concatLines.join('\n') + '\n', 'utf8');

      const buildArgs = flag => (targetFormat === 'webm'
        ? ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-vf', vfFilter, ...flag, '-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0', '-pix_fmt', 'yuv420p', outPath]
        : ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-vf', vfFilter, ...flag, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', outPath]);
      // Version probing cannot read every build string (git snapshots report `N-123456`), so retry
      // once with the other VFR flag when ffmpeg reports the option itself does not exist.
      const alternatives = vfrFlag[0] === '-fps_mode' ? [vfrFlag, ['-vsync', 'vfr']] : [vfrFlag, ['-fps_mode', 'vfr']];
      let encodeError = null;
      for (const flag of alternatives) {
        try {
          await execFileAsync(ffmpeg, buildArgs(flag), { timeout: 60_000, windowsHide: true });
          encodeError = null;
          break;
        } catch (err) {
          encodeError = err;
          const detail = `${err?.stderr || ''}${err?.message || ''}`;
          if (!/Unrecognized option|Option not found|option .* not found/i.test(detail)) break;
        }
      }
      if (encodeError) throw encodeError;
    }
    const info = await stat(outPath);
    return {
      path: outPath,
      format: targetFormat,
      frameCount: frames.length,
      durationMs: totalDurationMs,
      speed: effectiveSpeed,
      bytes: info.size,
      maxDurationMs,
      truncatedByLimit,
      width: firstW,
      height: firstH,
    };
  } finally {
    if (framesDir) await rm(framesDir, { recursive: true, force: true }).catch(() => {});
  }
}
