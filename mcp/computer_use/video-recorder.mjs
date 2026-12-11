import path from 'node:path';
import {
  DEFAULT_MAX_IDLE_GAP_MS,
  DEFAULT_MAX_RECORDING_MS,
  MAX_IDLE_GAP_MS,
  MAX_RECORDING_MS,
  MIN_IDLE_GAP_MS,
  MIN_RECORDING_MS,
  encodeFrameSequence,
  resolveUniformSpeed,
} from '../shared/video-encoder.mjs';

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
      trimIdle: true,
      maxIdleGapMs: DEFAULT_MAX_IDLE_GAP_MS,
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
  const trimIdle = input.trimIdle !== false;
  const maxIdleGapMs = input.maxIdleGapMs === undefined ? DEFAULT_MAX_IDLE_GAP_MS : Number(input.maxIdleGapMs);
  if (!Number.isInteger(maxIdleGapMs) || (maxIdleGapMs !== 0 && (maxIdleGapMs < MIN_IDLE_GAP_MS || maxIdleGapMs > MAX_IDLE_GAP_MS))) {
    throw new Error(`recordVideo.maxIdleGapMs must be 0 or an integer between ${MIN_IDLE_GAP_MS} and ${MAX_IDLE_GAP_MS}.`);
  }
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
    trimIdle,
    maxIdleGapMs,
    showCursor,
    showActionHud,
    maxDimension,
    ...(region ? { region } : {}),
  };
}

export async function encodeDesktopRecording({
  frames,
  framesDir,
  outDir,
  format = 'auto',
  speed = 'auto',
  trimIdle = true,
  maxIdleGapMs = DEFAULT_MAX_IDLE_GAP_MS,
  maxDurationMs = DEFAULT_MAX_RECORDING_MS,
  truncatedByLimit = false,
}) {
  // Scale all frames to the first frame's even dimensions so window resizes never break ffmpeg concat
  const firstW = Math.max(2, (frames?.[0]?.width || 1280) - ((frames?.[0]?.width || 1280) % 2));
  const firstH = Math.max(2, (frames?.[0]?.height || 720) - ((frames?.[0]?.height || 720) % 2));
  const vfFilter = `scale=${firstW}:${firstH}:force_original_aspect_ratio=decrease,pad=${firstW}:${firstH}:(ow-iw)/2:(oh-ih)/2:color=0x0f172a`;

  const encoded = await encodeFrameSequence({
    frames,
    framesDir,
    outDir,
    filePrefix: 'desktop-recording',
    listFileName: 'frames.txt',
    htmlTitle: 'AAP Computer Use Recording Replay',
    vfFilter,
    format,
    speed,
    trimIdle,
    maxIdleGapMs,
    minFrameMs: 40,
    fallbackMs: 250,
    crfH264: '23',
    crfVp9: '32',
    timeoutMs: 60_000,
  });
  if (!encoded) return null;
  return {
    ...encoded,
    maxDurationMs,
    truncatedByLimit,
    width: firstW,
    height: firstH,
  };
}
