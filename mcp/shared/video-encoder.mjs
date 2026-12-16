import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_RECORDING_MS = 120_000;
export const MIN_RECORDING_MS = 5_000;
export const MAX_RECORDING_MS = 300_000;
export const DEFAULT_MAX_IDLE_GAP_MS = 1_500;
export const MIN_IDLE_GAP_MS = 300;
export const MAX_IDLE_GAP_MS = 15_000;

let cachedFfmpeg;
let cachedFfmpegVersionText;
let cachedVfrFlag;

export async function resolveFfmpeg() {
  if (cachedFfmpeg !== undefined) return cachedFfmpeg;
  const candidate = process.env.AAP_FFMPEG_PATH?.trim() || 'ffmpeg';
  try {
    const { stdout } = await execFileAsync(candidate, ['-version'], { timeout: 5000, windowsHide: true });
    cachedFfmpeg = candidate;
    cachedFfmpegVersionText = stdout || '';
  } catch {
    cachedFfmpeg = null;
    cachedFfmpegVersionText = '';
  }
  return cachedFfmpeg;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function runFfmpegPipe(ffmpeg, args, inputBuffer, timeoutMs = 4000) {
  return new Promise(resolve => {
    const child = spawn(ffmpeg, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const chunks = [];
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      done(null);
    }, timeoutMs);
    timer.unref();
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.on('error', () => done(null));
    child.on('close', code => {
      if (code !== 0 || chunks.length === 0) return done(null);
      done(Buffer.concat(chunks));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(inputBuffer);
  });
}

/**
 * 本地内存管道将已有无损 PNG 缩图转码为体积受限的 JPEG 预览，
 * 避免为了内联预览再次向浏览器发多次 CDP Page.captureScreenshot。
 */
export async function transcodePngBufferToJpeg(pngBuffer, { maxBytes = 220_000, maxWidth = 1280 } = {}) {
  if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length < 8 || !pngBuffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }
  const ffmpeg = await resolveFfmpeg();
  if (!ffmpeg) return null;
  const profiles = [
    { width: maxWidth, q: 7 },
    { width: Math.min(maxWidth, 1024), q: 12 },
    { width: Math.min(maxWidth, 800), q: 18 },
  ];
  for (const { width, q } of profiles) {
    const out = await runFfmpegPipe(ffmpeg, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'image2pipe', '-vcodec', 'png', '-i', 'pipe:0',
      '-vf', `scale='min(${width},iw)':-2`,
      '-frames:v', '1', '-q:v', String(q),
      '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
    ], pngBuffer);
    if (out && out.length > 0 && out.length <= maxBytes) return out;
  }
  return null;
}

// ffmpeg 6+ replaced `-vsync` with `-fps_mode` and newer builds reject `-vsync` outright,
// so probe the installed build version and fall back cleanly if the build string is non-standard.
export async function resolveVfrFlag(ffmpeg) {
  if (cachedVfrFlag !== undefined) return cachedVfrFlag;
  let major = null;
  try {
    const versionText = (ffmpeg && ffmpeg === cachedFfmpeg && cachedFfmpegVersionText)
      ? cachedFfmpegVersionText
      : (await execFileAsync(ffmpeg, ['-version'], { timeout: 5000, windowsHide: true })).stdout;
    const m = /ffmpeg version\s+n?(\d+)\./.exec(versionText || '');
    if (m) major = Number(m[1]);
  } catch {
    major = null;
  }
  cachedVfrFlag = major !== null && major >= 6 ? ['-fps_mode', 'vfr'] : ['-vsync', 'vfr'];
  return cachedVfrFlag;
}

export function resolveUniformSpeedFromSpan(spanMs, speed = 'auto') {
  if (typeof speed === 'number' && Number.isFinite(speed)) return speed;
  const span = Math.max(0, Number(spanMs) || 0);
  if (span >= 35_000) return 2.5;
  if (span >= 18_000) return 2;
  if (span >= 10_000) return 1.5;
  return 1;
}

export function resolveUniformSpeed(frames, speed = 'auto') {
  if (typeof speed === 'number' && Number.isFinite(speed)) return speed;
  if (!Array.isArray(frames) || frames.length < 2) return 1;
  const rawSpanMs = Math.max(0, frames[frames.length - 1].timestampMs - frames[0].timestampMs);
  return resolveUniformSpeedFromSpan(rawSpanMs, speed);
}

/**
 * 零依赖快速判断相邻两帧是否存在显著视觉变化：
 * - 真实 720p/1080p JPEG 帧遇到点击、弹窗、滚动、打字、内容渲染时体积变化通常 >= 1.0% 且 >= 1KB；
 * - 静态页上仅光标闪烁或心跳重绘通常变化 < 0.5%，用于识别 LLM 思考期的静态空转段。
 * - 若帧体积未知，保守视为“有变化”，绝不误伤有效画面。
 */
export function isSignificantVisualDelta(prev, cur) {
  if (!prev || !cur) return true;
  const a = Number(prev.bytes);
  const b = Number(cur.bytes);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return true;
  const diff = Math.abs(b - a);
  const maxB = Math.max(a, b, 1);
  if (maxB < 2000) return diff / maxB >= 0.05;
  return diff >= 1000 && (diff / maxB) >= 0.01;
}

/**
 * 保留动作边界缓冲并平滑压缩模型思考空档（不粗暴删掉过程画面）：
 * 1. 动作边界保护：为每个动作（含 pre->post 执行区间）留出前缓冲（默认 1.0s）与后缓冲（默认 1.5s，末尾动作 2.0s），
 *    缓冲窗口内 100% 保留原始帧率与自然节奏，避免动作显得突兀或异常加速。
 * 2. 全片显著视觉变化保护：开场页面加载、中段异步渲染、延迟弹窗等所有显著画面变化均强制作为锚点保留。
 * 3. 模型思考/静帧平滑压缩：超出 maxIdleGapMs（默认 1.5s）的长思考/等待区段不会直接裁成 0ms，
 *    而是保留起止帧及按时间均匀采样的过程检查点（最多 3 帧），再按比例平滑压缩到目标缓冲时长内，
 *    既消掉几十秒死等，又保证观众完整看到页面过渡与过程状态。
 */
export function compactFrameTimeline(frames, {
  markers = null,
  trimIdle = true,
  maxIdleGapMs = DEFAULT_MAX_IDLE_GAP_MS,
  preActionBufferMs = 1000,
  postActionBufferMs = 1500,
  tailPostActionBufferMs = 2000,
  tailIdleCapMs = null,
  maxIdleCheckpoints = 3,
} = {}) {
  const emptyStats = list => ({
    frames: list,
    trimmedHeadMs: 0,
    trimmedTailMs: 0,
    compressedIdleMs: 0,
    compressedIdleZones: 0,
    droppedIdleFrames: 0,
    usedMarkers: false,
  });
  if (!Array.isArray(frames) || frames.length === 0) return emptyStats([]);
  const sorted = [...frames].sort((a, b) => a.timestampMs - b.timestampMs);
  const capMs = Number.isFinite(Number(maxIdleGapMs)) && Number(maxIdleGapMs) > 0
    ? Math.round(Number(maxIdleGapMs))
    : 0;
  if (!trimIdle || capMs <= 0 || sorted.length <= 2) return emptyStats(sorted);

  const firstFrameTs = sorted[0].timestampMs;
  const lastFrameTs = sorted[sorted.length - 1].timestampMs;
  const alignedMarkers = Array.isArray(markers)
    ? markers
      .filter(m => m && m.tag !== 'start' && m.tag !== 'end' && Number.isFinite(Number(m.timestampMs)))
      .map(m => ({ ...m, timestampMs: Number(m.timestampMs) }))
      .filter(m => m.timestampMs >= firstFrameTs - 60_000 && m.timestampMs <= lastFrameTs + 60_000)
      .sort((a, b) => a.timestampMs - b.timestampMs)
    : [];
  const usedMarkers = alignedMarkers.length > 0;
  const hasAllBytes = sorted.every(f => Number.isFinite(Number(f.bytes)) && Number(f.bytes) > 0);
  if (!usedMarkers && !hasAllBytes) return emptyStats(sorted);

  // 1. 构建动作保护窗口（成对 pre->post 视为同一连续执行段，头尾各留舒适边界缓冲）
  const protectedWindows = [];
  if (usedMarkers) {
    let i = 0;
    while (i < alignedMarkers.length) {
      const m = alignedMarkers[i];
      let spanStart = m.timestampMs;
      let spanEnd = m.timestampMs;
      let nextIdx = i + 1;
      if (
        m.tag === 'pre'
        && nextIdx < alignedMarkers.length
        && alignedMarkers[nextIdx].tag === 'post'
        && alignedMarkers[nextIdx].timestampMs - m.timestampMs <= 15_000
      ) {
        spanEnd = alignedMarkers[nextIdx].timestampMs;
        nextIdx += 1;
      }
      const isLastSpan = nextIdx >= alignedMarkers.length;
      const postBuf = isLastSpan ? Math.max(postActionBufferMs, tailPostActionBufferMs) : postActionBufferMs;
      const winStart = spanStart - preActionBufferMs;
      const winEnd = spanEnd + postBuf;
      const prev = protectedWindows[protectedWindows.length - 1];
      if (prev && winStart <= prev.end) {
        prev.end = Math.max(prev.end, winEnd);
      } else {
        protectedWindows.push({ start: winStart, end: winEnd });
      }
      i = nextIdx;
    }
  }
  const inProtectedWindow = (tA, tB) => {
    for (const w of protectedWindows) {
      if (tA >= w.start && tB <= w.end) return true;
    }
    return false;
  };

  // 2. 用累计锚点识别全片显著视觉变化帧，任何真实页面渲染/弹窗/流式变化都作为不可丢失边界
  const isChanged = new Array(sorted.length).fill(false);
  isChanged[0] = true;
  if (hasAllBytes) {
    let anchor = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      if (isSignificantVisualDelta(anchor, sorted[i])) {
        isChanged[i] = true;
        anchor = sorted[i];
      }
    }
  }

  // 3. 动作保护窗口内及短间隔真实视觉跳变保持 100% 原速；其余静帧/思考段归入可平滑压缩区
  const maxProtectedGapMs = Math.max(capMs, 2500);
  const edgeProtected = new Array(sorted.length - 1).fill(false);
  for (let i = 1; i < sorted.length; i++) {
    const tA = sorted[i - 1].timestampMs;
    const tB = sorted[i].timestampMs;
    const gap = Math.max(0, tB - tA);
    if (inProtectedWindow(tA, tB) && gap <= maxProtectedGapMs) {
      edgeProtected[i - 1] = true;
    } else if (isChanged[i - 1] && isChanged[i] && gap <= capMs) {
      edgeProtected[i - 1] = true;
    }
  }

  // 4. 合并连续思考/等待边（遇到显著变化帧或保护边立即断开），保留过程检查点并平滑压缩时长
  const effectiveTailCapMs = tailIdleCapMs !== null && Number.isFinite(Number(tailIdleCapMs)) && Number(tailIdleCapMs) > 0
    ? Math.round(Number(tailIdleCapMs))
    : Math.min(capMs, 1000);
  const out = [{ ...sorted[0], timestampMs: firstFrameTs }];
  let cursorTs = firstFrameTs;
  let trimmedHeadMs = 0;
  let trimmedTailMs = 0;
  let compressedIdleMs = 0;
  let compressedIdleZones = 0;
  let droppedIdleFrames = 0;

  let idx = 0;
  while (idx < sorted.length - 1) {
    if (edgeProtected[idx]) {
      const gap = Math.max(0, sorted[idx + 1].timestampMs - sorted[idx].timestampMs);
      out[out.length - 1].idleProtected = true;
      cursorTs += gap;
      out.push({ ...sorted[idx + 1], timestampMs: cursorTs });
      idx += 1;
      continue;
    }
    const startIdx = idx;
    let endIdx = idx + 1;
    while (endIdx < sorted.length - 1 && !edgeProtected[endIdx] && !isChanged[endIdx]) {
      endIdx += 1;
    }
    const rawSpan = Math.max(0, sorted[endIdx].timestampMs - sorted[startIdx].timestampMs);
    const isPureTrailingStatic = endIdx === sorted.length - 1 && !isChanged[endIdx];
    const targetCap = isPureTrailingStatic ? effectiveTailCapMs : capMs;

    if (rawSpan <= targetCap) {
      for (let k = startIdx + 1; k <= endIdx; k++) {
        const stepGap = Math.max(0, sorted[k].timestampMs - sorted[k - 1].timestampMs);
        cursorTs += stepGap;
        out.push({ ...sorted[k], timestampMs: cursorTs });
      }
    } else {
      const savedMs = rawSpan - targetCap;
      compressedIdleMs += savedMs;
      compressedIdleZones += 1;
      if (usedMarkers) {
        if (sorted[endIdx].timestampMs <= alignedMarkers[0].timestampMs) trimmedHeadMs += savedMs;
        if (sorted[startIdx].timestampMs >= alignedMarkers[alignedMarkers.length - 1].timestampMs) trimmedTailMs += savedMs;
      } else {
        if (startIdx === 0) trimmedHeadMs += savedMs;
        if (endIdx === sorted.length - 1) trimmedTailMs += savedMs;
      }

      const interiorCount = endIdx - startIdx - 1;
      const checkpointBudget = isPureTrailingStatic
        ? Math.min(2, Math.max(0, Math.floor(targetCap / 350) - 1))
        : Math.min(maxIdleCheckpoints, Math.max(0, Math.floor(targetCap / 350) - 1));
      const keptInterior = [];
      if (interiorCount > 0 && checkpointBudget > 0) {
        if (interiorCount <= checkpointBudget) {
          for (let k = startIdx + 1; k < endIdx; k++) keptInterior.push(k);
        } else {
          const chosen = new Set();
          for (let c = 1; c <= checkpointBudget; c++) {
            const targetTs = sorted[startIdx].timestampMs + (rawSpan * c) / (checkpointBudget + 1);
            let bestK = -1;
            let bestDist = Infinity;
            for (let k = startIdx + 1; k < endIdx; k++) {
              if (chosen.has(k)) continue;
              const dist = Math.abs(sorted[k].timestampMs - targetTs);
              if (dist < bestDist) {
                bestDist = dist;
                bestK = k;
              }
            }
            if (bestK !== -1) chosen.add(bestK);
          }
          keptInterior.push(...[...chosen].sort((a, b) => a - b));
        }
      }
      droppedIdleFrames += Math.max(0, interiorCount - keptInterior.length);

      const segmentIndices = [startIdx, ...keptInterior, endIdx];
      const baseStartRaw = sorted[startIdx].timestampMs;
      const baseStartOut = cursorTs;
      const scale = targetCap / rawSpan;
      for (let s = 1; s < segmentIndices.length; s++) {
        const k = segmentIndices[s];
        const mappedOffset = s === segmentIndices.length - 1
          ? targetCap
          : Math.max(1, Math.round((sorted[k].timestampMs - baseStartRaw) * scale));
        cursorTs = Math.max(cursorTs + 1, baseStartOut + mappedOffset);
        out.push({ ...sorted[k], timestampMs: cursorTs });
      }
    }
    idx = endIdx;
  }

  return {
    frames: out,
    trimmedHeadMs: Math.round(trimmedHeadMs),
    trimmedTailMs: Math.round(trimmedTailMs),
    compressedIdleMs: Math.round(compressedIdleMs),
    compressedIdleZones,
    droppedIdleFrames,
    usedMarkers,
  };
}

export function buildFrameDurations(frames, speed = 'auto', { minFrameMs = 40, fallbackMs = 250, maxIdleGapMs = 0 } = {}) {
  const capMs = Number.isFinite(Number(maxIdleGapMs)) && Number(maxIdleGapMs) > 0 ? Math.round(Number(maxIdleGapMs)) : 0;
  let effectiveSpeed;
  if (capMs > 0 && Array.isArray(frames) && frames.length >= 2) {
    let activeSpanMs = 0;
    for (let i = 0; i < frames.length - 1; i++) {
      const rawGap = Math.max(minFrameMs, frames[i + 1].timestampMs - frames[i].timestampMs);
      activeSpanMs += frames[i].idleProtected ? rawGap : Math.min(rawGap, capMs);
    }
    // 开启空闲压缩后视频本身已较紧凑，使用更温和的自动倍速阶梯（<18s 保持 1x 原速），避免动作看起来异常偏快
    if (typeof speed === 'number' && Number.isFinite(speed)) {
      effectiveSpeed = speed;
    } else if (activeSpanMs >= 35_000) {
      effectiveSpeed = 2;
    } else if (activeSpanMs >= 18_000) {
      effectiveSpeed = 1.5;
    } else {
      effectiveSpeed = 1;
    }
  } else {
    effectiveSpeed = resolveUniformSpeed(frames, speed);
  }
  const timed = [];
  for (let i = 0; i < frames.length; i++) {
    const cur = frames[i];
    const next = frames[i + 1];
    const isLast = i === frames.length - 1;
    const rawGap = next ? Math.max(minFrameMs, next.timestampMs - cur.timestampMs) : 700;
    let durMs;
    if (isLast) {
      durMs = capMs > 0
        ? Math.max(900, Math.round(1100 / Math.min(2, effectiveSpeed)))
        : Math.max(400, Math.round(700 / Math.min(2, effectiveSpeed)));
    } else {
      const scaled = Math.max(minFrameMs, Math.round(rawGap / effectiveSpeed));
      durMs = capMs > 0 && !cur.idleProtected ? Math.min(scaled, capMs) : scaled;
    }
    timed.push({ file: cur.file, durMs: Number.isFinite(durMs) ? durMs : fallbackMs });
  }
  return { timed, effectiveSpeed };
}

export async function writeHtmlReplay(timedFrames, outPath, title = 'AAP Recording Replay') {
  const embedded = [];
  for (const item of timedFrames) {
    const buf = await readFile(item.file);
    embedded.push({ src: 'data:image/jpeg;base64,' + buf.toString('base64'), durMs: item.durMs });
  }
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${title}</title>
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

export async function encodeFrameSequence({
  frames,
  framesDir,
  outDir,
  filePrefix = 'recording',
  listFileName = 'concat.txt',
  htmlTitle = 'AAP Recording Replay',
  vfFilter = 'pad=ceil(iw/2)*2:ceil(ih/2)*2',
  format = 'auto',
  speed = 'auto',
  minFrameMs = 40,
  fallbackMs = 250,
  trimIdle = false,
  maxIdleGapMs = DEFAULT_MAX_IDLE_GAP_MS,
  markers = null,
  crfH264 = '23',
  presetH264 = 'ultrafast',
  crfVp9 = '32',
  colorSpace = null,
  timeoutMs = 60_000,
}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    if (framesDir) await rm(framesDir, { recursive: true, force: true }).catch(() => {});
    return null;
  }
  await mkdir(outDir, { recursive: true });
  const rawSorted = [...frames].sort((a, b) => a.timestampMs - b.timestampMs);
  const rawDurationMs = rawSorted.length >= 2
    ? Math.max(0, Math.round(rawSorted[rawSorted.length - 1].timestampMs - rawSorted[0].timestampMs)) + 700
    : 700;
  let activeFrames = rawSorted;
  let effectiveCapMs = 0;
  let compactedStats = { trimmedHeadMs: 0, trimmedTailMs: 0, compressedIdleMs: 0, compressedIdleZones: 0, droppedIdleFrames: 0, usedMarkers: false };
  if (trimIdle) {
    effectiveCapMs = Number.isFinite(Number(maxIdleGapMs)) && Number(maxIdleGapMs) > 0
      ? Math.round(Number(maxIdleGapMs))
      : 0;
    if (effectiveCapMs > 0) {
      const enriched = await Promise.all(rawSorted.map(async f => {
        if (Number.isFinite(Number(f.bytes)) && Number(f.bytes) > 0) return f;
        const st = await stat(f.file).catch(() => null);
        return st ? { ...f, bytes: st.size } : f;
      }));
      const compacted = compactFrameTimeline(enriched, {
        markers,
        trimIdle: true,
        maxIdleGapMs: effectiveCapMs,
      });
      activeFrames = compacted.frames;
      compactedStats = compacted;
    }
  }
  const { timed, effectiveSpeed } = buildFrameDurations(activeFrames, speed, {
    minFrameMs,
    fallbackMs,
    maxIdleGapMs: effectiveCapMs,
  });
  const totalDurationMs = timed.reduce((sum, item) => sum + item.durMs, 0);
  const trimmedIdleMs = trimIdle ? Math.max(0, Math.round(rawDurationMs - totalDurationMs)) : 0;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baseName = `${filePrefix}-${stamp}-${randomUUID().slice(0, 6)}`;
  const ffmpeg = format === 'html' ? null : await resolveFfmpeg();
  let targetFormat = format === 'auto' ? (ffmpeg ? 'mp4' : 'html') : format;
  if ((targetFormat === 'mp4' || targetFormat === 'webm') && !ffmpeg) {
    targetFormat = 'html';
  }
  let outPath = path.join(outDir, `${baseName}.${targetFormat}`);
  const vfrFlag = targetFormat === 'html' ? [] : await resolveVfrFlag(ffmpeg);

  try {
    if (targetFormat === 'html') {
      await writeHtmlReplay(timed, outPath, htmlTitle);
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
      const listPath = path.join(framesDir, listFileName);
      await writeFile(listPath, concatLines.join('\n') + '\n', 'utf8');

      const effectiveVf = colorSpace === 'bt709'
        ? `${vfFilter},scale=iw:ih:flags=lanczos:in_color_matrix=bt601:out_color_matrix=bt709:in_range=full:out_range=tv,format=yuv420p`
        : vfFilter;
      const colorArgs = colorSpace === 'bt709'
        ? ['-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709']
        : [];
      const buildArgs = flag => (targetFormat === 'webm'
        ? ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-vf', effectiveVf, ...flag, '-c:v', 'libvpx-vp9', '-crf', crfVp9, '-b:v', '0', '-pix_fmt', 'yuv420p', ...colorArgs, outPath]
        : ['-hide_banner', '-loglevel', 'error', '-y', '-threads', '0', '-f', 'concat', '-safe', '0', '-i', listPath, '-vf', effectiveVf, ...flag, '-c:v', 'libx264', '-preset', presetH264, '-crf', crfH264, '-pix_fmt', 'yuv420p', ...colorArgs, '-movflags', '+faststart', outPath]);

      const alternatives = vfrFlag[0] === '-fps_mode' ? [vfrFlag, ['-vsync', 'vfr']] : [vfrFlag, ['-fps_mode', 'vfr']];
      let encodeError = null;
      for (const flag of alternatives) {
        try {
          await execFileAsync(ffmpeg, buildArgs(flag), { timeout: timeoutMs, windowsHide: true, maxBuffer: 10 * 1024 * 1024 });
          encodeError = null;
          break;
        } catch (err) {
          encodeError = err;
          const detail = `${err?.stderr || ''}${err?.message || ''}`;
          if (!/Unrecognized option|Option not found|option .* not found/i.test(detail)) break;
        }
      }
      if (encodeError) {
        await rm(outPath, { force: true }).catch(() => {});
        if (format === 'auto') {
          targetFormat = 'html';
          outPath = path.join(outDir, `${baseName}.html`);
          await writeHtmlReplay(timed, outPath, htmlTitle);
        } else {
          throw encodeError;
        }
      }
    }
    const info = await stat(outPath);
    return {
      path: outPath,
      format: targetFormat,
      frameCount: activeFrames.length,
      rawFrameCount: rawSorted.length,
      durationMs: Math.round(totalDurationMs),
      rawDurationMs: Math.round(rawDurationMs),
      trimmedIdleMs,
      trimIdle: Boolean(trimIdle),
      ...(compactedStats.droppedIdleFrames > 0 ? { droppedIdleFrames: compactedStats.droppedIdleFrames } : {}),
      speed: effectiveSpeed,
      bytes: info.size,
    };
  } finally {
    if (framesDir) await rm(framesDir, { recursive: true, force: true }).catch(() => {});
  }
}
