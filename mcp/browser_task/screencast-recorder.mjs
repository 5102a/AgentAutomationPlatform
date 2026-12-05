import path from 'node:path';
import {
  DEFAULT_MAX_RECORDING_MS,
  MAX_RECORDING_MS,
  MIN_RECORDING_MS,
  encodeFrameSequence,
  resolveFfmpeg,
} from '../shared/video-encoder.mjs';

export {
  DEFAULT_MAX_RECORDING_MS,
  MAX_RECORDING_MS,
  MIN_RECORDING_MS,
  resolveFfmpeg,
};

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

export async function encodeRecordingFrames({ frames, framesDir, outDir, format = 'auto', speed = 'auto', maxDurationMs, truncatedByLimit = false, clip, viewport, markers }) {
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

  const encoded = await encodeFrameSequence({
    frames,
    framesDir,
    outDir,
    filePrefix: 'recording',
    listFileName: 'concat.txt',
    htmlTitle: 'AAP Browser Recording Replay',
    vfFilter,
    format,
    speed,
    minFrameMs: 20,
    fallbackMs: 200,
    crfH264: '24',
    crfVp9: '34',
    timeoutMs: 60_000,
  });
  if (!encoded) return null;
  const cleanMarkers = Array.isArray(markers) && markers.length > 0
    ? markers.map(m => ({
        tag: m.tag,
        offsetMs: Math.max(0, Math.round(Number(m.offsetMs) || 0)),
        ...(m.op ? { op: m.op } : {}),
      }))
    : undefined;
  let timelineStats;
  if (cleanMarkers && cleanMarkers.length > 0) {
    const actionMarkers = cleanMarkers.filter(m => m.tag !== 'start' && m.tag !== 'end');
    const lastMarkerMs = cleanMarkers.at(-1)?.offsetMs || 0;
    const totalEndMs = lastMarkerMs > 0 ? lastMarkerMs : Math.max(encoded.durationMs || 0, 0);
    if (actionMarkers.length > 0) {
      const firstActionMs = actionMarkers[0].offsetMs;
      const lastActionMs = actionMarkers.at(-1).offsetMs;
      timelineStats = {
        markers: cleanMarkers,
        actionMarkerCount: actionMarkers.length,
        leadInMs: firstActionMs,
        activeSpanMs: Math.max(0, lastActionMs - firstActionMs),
        leadOutMs: Math.max(0, totalEndMs - lastActionMs),
      };
    } else {
      timelineStats = {
        markers: cleanMarkers,
        actionMarkerCount: 0,
      };
    }
  }
  return {
    path: encoded.path,
    format: encoded.format,
    frames: encoded.frameCount,
    durationMs: encoded.durationMs,
    speed: encoded.speed,
    bytes: encoded.bytes,
    maxDurationMs,
    truncatedByLimit: Boolean(truncatedByLimit),
    ...(clip ? { clip } : {}),
    ...(timelineStats ?? {}),
  };
}
