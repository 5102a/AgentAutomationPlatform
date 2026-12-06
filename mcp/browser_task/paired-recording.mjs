import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { encodeRecordingFrames, normalizeClipRect } from './screencast-recorder.mjs';

export function createPairedRecordingController({ config, getActiveSession }) {
  let recordingState = null;
  let savedRecording = null;

  async function captureKeyframe(page, tag = 'kf', meta = null) {
    if (!recordingState) return;
    const now = Date.now();
    const offsetMs = Math.max(0, now - recordingState.startedAt);
    if (offsetMs >= recordingState.maxDurationMs) return;
    recordingState.markers.push({
      tag,
      offsetMs,
      timestampMs: now,
      ...(meta && typeof meta === 'object' ? meta : {}),
    });
    const img = await page.sendCDP('Page.captureScreenshot', { format: 'jpeg', quality: 78 }).catch(() => null);
    if (!img?.data || !recordingState) return;
    const seq = ++recordingState.kfSeq;
    const file = path.join(recordingState.framesDir, `kf-${String(seq).padStart(4, '0')}-${tag}.jpg`);
    await writeFile(file, Buffer.from(img.data, 'base64')).catch(() => {});
    recordingState.anchorFrames.push({ file, timestampMs: now });
  }

  async function start(page, overrides = {}) {
    const activeSession = getActiveSession();
    if (!activeSession?.startRecording || recordingState) return;
    const baseCfg = config.recordVideo ?? {
      enabled: true,
      mode: 'manual',
      maxDurationMs: 120_000,
      dir: config.recordingDir || path.join(path.dirname(config.configFile), 'recordings'),
      format: 'auto',
    };
    const maxDurationMs = overrides.maxDurationMs ?? baseCfg.maxDurationMs ?? 120_000;
    const format = overrides.format ?? baseCfg.format ?? 'auto';
    const speed = overrides.speed ?? baseCfg.speed ?? 'auto';
    const showCursor = overrides.showCursor !== undefined ? overrides.showCursor : (baseCfg.showCursor !== false);
    const showActionHud = overrides.showActionHud !== undefined ? overrides.showActionHud : (baseCfg.showActionHud !== false);
    const outDir = baseCfg.dir;
    const clipSelector = overrides.clipSelector ?? baseCfg.clipSelector;
    let clip = overrides.clip ? normalizeClipRect(overrides.clip) : baseCfg.clip;
    const vp = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })).catch(() => null);
    if (!clip && clipSelector) {
      const rect = await page.evaluate(sel => {
        const el = document.querySelector(sel);
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        return r.width >= 16 && r.height >= 16 ? { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: r.height } : null;
      }, clipSelector).catch(() => null);
      if (rect) clip = normalizeClipRect(rect);
    }
    const framesDir = await mkdtemp(path.join(tmpdir(), 'aap-screencast-'));
    try {
      await activeSession.startRecording({
        framesDir,
        maxDurationMs,
      });
    } catch (err) {
      await rm(framesDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
    recordingState = { framesDir, anchorFrames: [], markers: [], kfSeq: 0, startedAt: Date.now(), maxDurationMs, format, speed, showCursor, showActionHud, outDir, clip, viewport: vp };
    await captureKeyframe(page, 'start');
  }

  async function finalize() {
    if (!recordingState) return savedRecording;
    const state = recordingState;
    const activeSession = getActiveSession();
    try {
      const page = activeSession?.page;
      if (page) await captureKeyframe(page, 'end');
      recordingState = null;
      const stopped = await activeSession?.stopRecording?.().catch(() => ({ frames: [], truncatedByLimit: false }));
      const allFrames = [
        ...state.anchorFrames,
        ...(stopped?.frames ?? []),
      ].sort((a, b) => a.timestampMs - b.timestampMs);
      savedRecording = await encodeRecordingFrames({
        frames: allFrames,
        framesDir: state.framesDir,
        outDir: state.outDir,
        format: state.format,
        speed: state.speed,
        maxDurationMs: state.maxDurationMs,
        truncatedByLimit: stopped?.truncatedByLimit,
        clip: state.clip,
        viewport: state.viewport,
        markers: state.markers,
      });
    } catch {
      recordingState = null;
      savedRecording = null;
    }
    return savedRecording;
  }

  return {
    isActive: () => Boolean(recordingState),
    getState: () => recordingState,
    getSaved: () => savedRecording,
    captureKeyframe,
    start,
    finalize,
  };
}

export function registerPairedRecordingTool({ server, handle, recording, toolTimings, text }) {
  server.registerTool('recording', {
    description: 'Control in-viewport dynamic video recording at exact action boundaries: start (optionally cropped to clipSelector or custom clip {x,y,width,height}), stop (finalizes and saves video), or status.',
    inputSchema: {
      action: z.enum(['start', 'stop', 'status']),
      clipSelector: z.string().trim().min(1).max(300).optional().describe('Optional CSS selector to crop the recorded video to this element region.'),
      clip: z.strictObject({
        x: z.number().min(0),
        y: z.number().min(0),
        width: z.number().min(16),
        height: z.number().min(16),
      }).optional().describe('Optional custom viewport pixel region {x, y, width, height} to record.'),
      maxDurationMs: z.number().int().min(5_000).max(300_000).optional().describe('Optional max recording duration in milliseconds.'),
      format: z.enum(['auto', 'mp4', 'webm', 'html']).optional().describe('Optional video format override.'),
      speed: z.union([z.literal('auto'), z.number().min(0.25).max(8)]).optional().describe('Uniform playback speed for the entire clip ("auto", or 0.25..8x).'),
      showCursor: z.boolean().optional().describe('Show virtual cursor arrow and click ring in the recording (default true).'),
      showActionHud: z.boolean().optional().describe('Show left/right click badge and keyboard key HUD in the recording (default true).'),
    },
  }, handle(async (page, input) => {
    const t0 = performance.now();
    const state = recording.getState();
    if (input.action === 'status') {
      const saved = recording.getSaved();
      const info = {
        active: Boolean(state),
        ...(state ? { elapsedMs: Date.now() - state.startedAt, clip: state.clip ?? null } : {}),
        ...(saved ? { lastRecording: saved } : {}),
      };
      toolTimings.push({ tool: 'recording', action: 'status', totalMs: Math.round(performance.now() - t0) });
      return text(JSON.stringify(info));
    }
    if (input.action === 'start') {
      const hasOverride = Boolean(input.clipSelector || input.clip || input.maxDurationMs || input.format || input.speed !== undefined);
      if (state && !hasOverride) {
        toolTimings.push({ tool: 'recording', action: 'start:already_active', totalMs: Math.round(performance.now() - t0) });
        return text(JSON.stringify({ started: true, alreadyActive: true, clip: state.clip ?? null, maxDurationMs: state.maxDurationMs }));
      }
      if (state) await recording.finalize();
      await recording.start(page, {
        ...(input.clipSelector ? { clipSelector: input.clipSelector } : {}),
        ...(input.clip ? { clip: input.clip } : {}),
        ...(input.maxDurationMs ? { maxDurationMs: input.maxDurationMs } : {}),
        ...(input.format ? { format: input.format } : {}),
        ...(input.speed !== undefined ? { speed: input.speed } : {}),
        ...(input.showCursor !== undefined ? { showCursor: input.showCursor } : {}),
        ...(input.showActionHud !== undefined ? { showActionHud: input.showActionHud } : {}),
      });
      const nextState = recording.getState();
      toolTimings.push({ tool: 'recording', action: 'start', totalMs: Math.round(performance.now() - t0) });
      return text(JSON.stringify({ started: true, clip: nextState?.clip ?? null, maxDurationMs: nextState?.maxDurationMs }));
    }
    const rec = await recording.finalize();
    toolTimings.push({ tool: 'recording', action: 'stop', totalMs: Math.round(performance.now() - t0) });
    return text(JSON.stringify({ stopped: true, recording: rec }));
  }, 'recording'));
}
