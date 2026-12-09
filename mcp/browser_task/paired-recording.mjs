import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { DEFAULT_MAX_IDLE_GAP_MS, encodeRecordingFrames, normalizeClipRect, resolveRecordingQuality } from './screencast-recorder.mjs';
import { measureClipSelectorInPage } from './safe-scroll.mjs';

export function createPairedRecordingController({ config, getActiveSession }) {
  let recordingState = null;
  let savedRecording = null;

  async function captureAnchorScreenshot(page, state, tag) {
    if (!page?.sendCDP || !state) return;
    const img = await page.sendCDP('Page.captureScreenshot', { format: 'jpeg', quality: state.jpegQuality ?? 92 }).catch(() => null);
    if (!img?.data) return;
    const capturedAt = Date.now();
    const seq = ++state.kfSeq;
    const file = path.join(state.framesDir, `kf-${String(seq).padStart(4, '0')}-${tag}.jpg`);
    await writeFile(file, Buffer.from(img.data, 'base64')).catch(() => {});
    const prevTs = state.anchorFrames.at(-1)?.timestampMs ?? 0;
    state.anchorFrames.push({ file, timestampMs: Math.max(prevTs + 1, capturedAt) });
  }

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
    // 中间动作边界（pre/post/guide）只记录时间轴 marker，不再穿插 Page.captureScreenshot：
    // 1. HiDPI 下 screencast (如 1920x1080) 与 captureScreenshot (如 1280x720) 像素尺寸/渲染管线不同，
    //    混排进同一 ffmpeg concat 流会在每个动作前后产生全屏闪烁与文字重采样跳动；
    // 2. captureScreenshot 存在 100ms+ 异步延迟，若按调用前时间戳排序会导致画面倒跳。
    // 仅在 start 抓一张兜底锚点帧，供极静态页面（screencast < 2 帧）退回使用。
    if (tag === 'start') {
      await captureAnchorScreenshot(page, recordingState, tag);
    }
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
    const qualityPreset = resolveRecordingQuality(overrides.quality ?? baseCfg.quality ?? 'high');
    const speed = overrides.speed ?? baseCfg.speed ?? 'auto';
    const trimIdle = overrides.trimIdle !== undefined ? overrides.trimIdle : (baseCfg.trimIdle !== false);
    const maxIdleGapMs = overrides.maxIdleGapMs ?? baseCfg.maxIdleGapMs ?? DEFAULT_MAX_IDLE_GAP_MS;
    const showCursor = overrides.showCursor !== undefined ? overrides.showCursor : (baseCfg.showCursor !== false);
    const showActionHud = overrides.showActionHud !== undefined ? overrides.showActionHud : (baseCfg.showActionHud !== false);
    const outDir = baseCfg.dir;
    const clipSelector = overrides.clipSelector ?? baseCfg.clipSelector;
    let clip = overrides.clip ? normalizeClipRect(overrides.clip) : baseCfg.clip;
    const vp = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })).catch(() => null);
    if (!clip && clipSelector) {
      const rect = await page.evaluate(measureClipSelectorInPage, {
        selector: clipSelector,
        includeScrollOffset: false,
        minSize: 16,
      }).catch(() => null);
      if (rect) clip = normalizeClipRect(rect);
    }
    const captureMaxWidth = Math.max(qualityPreset.maxWidth, Math.min(3840, Math.round(baseCfg.targetViewport?.width || 0)));
    const captureMaxHeight = Math.max(qualityPreset.maxHeight, Math.min(2160, Math.round(baseCfg.targetViewport?.height || 0)));
    const framesDir = await mkdtemp(path.join(tmpdir(), 'aap-screencast-'));
    try {
      await activeSession.startRecording({
        framesDir,
        maxDurationMs,
        quality: qualityPreset.jpegQuality,
        maxWidth: captureMaxWidth,
        maxHeight: captureMaxHeight,
      });
    } catch (err) {
      await rm(framesDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
    recordingState = {
      framesDir,
      anchorFrames: [],
      markers: [],
      kfSeq: 0,
      startedAt: Date.now(),
      maxDurationMs,
      format,
      quality: qualityPreset.name,
      jpegQuality: qualityPreset.jpegQuality,
      speed,
      trimIdle,
      maxIdleGapMs,
      showCursor,
      showActionHud,
      outDir,
      clip,
      viewport: vp,
    };
    await captureKeyframe(page, 'start');
  }

  async function finalize() {
    if (!recordingState) return savedRecording;
    const state = recordingState;
    const activeSession = getActiveSession();
    try {
      const page = activeSession?.page;
      if (page) {
        await captureKeyframe(page, 'end');
        // 给浏览器合成器最多 ~180ms（双 rAF）冲刷最后一帧到 screencast 流，避免尾帧动作被截断
        if (typeof page.evaluate === 'function') {
          let settleTimer;
          await Promise.race([
            page.evaluate(() => new Promise(r => {
              if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(() => requestAnimationFrame(() => r(true)));
              } else {
                setTimeout(() => r(true), 32);
              }
            })).catch(() => null),
            new Promise(r => { settleTimer = setTimeout(r, 180); settleTimer.unref?.(); }),
          ]);
          clearTimeout(settleTimer);
        }
      }
      recordingState = null;
      const stopped = await activeSession?.stopRecording?.().catch(() => ({ frames: [], truncatedByLimit: false }));
      const screencastFrames = Array.isArray(stopped?.frames) ? stopped.frames : [];
      // 优先使用纯 screencast 单一同源流（同分辨率、同 DPR、单调递增时间戳），彻底消除双源混排闪烁与抖动；
      // 仅当 screencast 完全未产出帧（0 帧）时才退回同源的 captureScreenshot 兜底锚点帧。
      let selectedFrames;
      if (screencastFrames.length > 0) {
        selectedFrames = [...screencastFrames].sort((a, b) => a.timestampMs - b.timestampMs);
      } else {
        if (state.anchorFrames.length === 0 && page) {
          await captureAnchorScreenshot(page, state, 'end');
        }
        selectedFrames = [...state.anchorFrames].sort((a, b) => a.timestampMs - b.timestampMs);
      }
      savedRecording = await encodeRecordingFrames({
        frames: selectedFrames,
        framesDir: state.framesDir,
        outDir: state.outDir,
        format: state.format,
        quality: state.quality,
        speed: state.speed,
        trimIdle: state.trimIdle,
        maxIdleGapMs: state.maxIdleGapMs,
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
      quality: z.enum(['standard', 'high', 'ultra']).optional().describe('Optional recording quality preset: standard (720p compact), high (default, 1080p HiDPI crisp text), or ultra (2K 1440p near-lossless).'),
      speed: z.union([z.literal('auto'), z.number().min(0.25).max(8)]).optional().describe('Uniform playback speed for the entire clip ("auto", or 0.25..8x).'),
      trimIdle: z.boolean().optional().describe('Automatically trim dead head/tail pauses and compress frozen LLM-thinking gaps (default true).'),
      maxIdleGapMs: z.number().int().refine(v => v === 0 || (v >= 300 && v <= 15_000), '0 or 300..15000').optional().describe('Max playback hold ms for a single frozen gap when trimIdle is enabled (default 1200; 0 disables gap cap).'),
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
      const hasOverride = Boolean(input.clipSelector || input.clip || input.maxDurationMs || input.format || input.quality || input.speed !== undefined || input.trimIdle !== undefined || input.maxIdleGapMs !== undefined);
      if (state && !hasOverride) {
        toolTimings.push({ tool: 'recording', action: 'start:already_active', totalMs: Math.round(performance.now() - t0) });
        return text(JSON.stringify({ started: true, alreadyActive: true, clip: state.clip ?? null, quality: state.quality, maxDurationMs: state.maxDurationMs }));
      }
      if (state) await recording.finalize();
      await recording.start(page, {
        ...(input.clipSelector ? { clipSelector: input.clipSelector } : {}),
        ...(input.clip ? { clip: input.clip } : {}),
        ...(input.maxDurationMs ? { maxDurationMs: input.maxDurationMs } : {}),
        ...(input.format ? { format: input.format } : {}),
        ...(input.quality ? { quality: input.quality } : {}),
        ...(input.speed !== undefined ? { speed: input.speed } : {}),
        ...(input.trimIdle !== undefined ? { trimIdle: input.trimIdle } : {}),
        ...(input.maxIdleGapMs !== undefined ? { maxIdleGapMs: input.maxIdleGapMs } : {}),
        ...(input.showCursor !== undefined ? { showCursor: input.showCursor } : {}),
        ...(input.showActionHud !== undefined ? { showActionHud: input.showActionHud } : {}),
      });
      const nextState = recording.getState();
      toolTimings.push({ tool: 'recording', action: 'start', totalMs: Math.round(performance.now() - t0) });
      return text(JSON.stringify({ started: true, clip: nextState?.clip ?? null, quality: nextState?.quality, maxDurationMs: nextState?.maxDurationMs }));
    }
    const rec = await recording.finalize();
    toolTimings.push({ tool: 'recording', action: 'stop', totalMs: Math.round(performance.now() - t0) });
    return text(JSON.stringify({ stopped: true, recording: rec }));
  }, 'recording'));
}
