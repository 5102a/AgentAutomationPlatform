import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { encodeRecordingFrames, normalizeClipRect } from './screencast-recorder.mjs';
import {
  ANNOTATE_CONTAINER_ID,
  SEVERITY_STYLES,
  clearAnnotationsInPage,
  renderAnnotationsInPage,
} from './annotate.mjs';
import {
  GUIDE_CONTAINER_ID,
  GUIDE_STYLE_THEME,
  clearGuideInPage,
  renderGuideInPage,
  waitForUserActionInPage,
} from './guide-overlay.mjs';
import { formatPairedSnapshot, isPageLink, readCurrentPageLink, resolvePairedLink, waitForPairedNavigation } from './stagehand-paired-snapshot.mjs';
import { assertAllowedPage } from './session-routing.mjs';
import { connectStagehandNative } from './stagehand-native-client.mjs';
import { showBrowserAction } from './stagehand/facade/action-visual.js';
import { normalizeSnapshotId, RefActionSchema } from './stagehand/facade/contract.js';
import { browserTargetIdentity, guardedSnapshotAction, targetXPath } from './stagehand/facade/target-identity.js';

export function createStagehandPairedBrowser(config, signal) {
  const server = new McpServer({ name: 'paired-stagehand', version: '1.0.0' });
  const text = message => ({ content: [{ type: 'text', text: message }] });
  const savedScreenshots = [];
  const toolTimings = [];
  const connectTimings = { nativeConnectMs: 0, gotoMs: 0, totalMs: 0 };
  let connection;
  let activeSession;
  let latest;
  let tail = Promise.resolve();
  let closing = false;
  let cleanup;
  let seenDialogCount = 0;
  let seenDownloadCount = 0;
  let recordingState = null;
  let savedRecording = null;
  let narrateStepSeq = 0;

  async function currentUrl(page) {
    return await page.evaluate(() => location.href).catch(() => page.url());
  }

  async function captureRawImage(page, { format = 'png', quality, fullPage = false, clipSelector, clip } = {}) {
    if (!fullPage && !clipSelector && !clip) {
      return await page.screenshot({ type: format, ...(quality !== undefined ? { quality } : {}) });
    }
    const params = {
      format,
      ...(format === 'jpeg' && quality !== undefined ? { quality } : {}),
      ...(fullPage ? { captureBeyondViewport: true } : {}),
    };
    if (clipSelector) {
      const box = await page.evaluate(sel => {
        const el = document.querySelector(sel);
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? { x: r.x, y: r.y, width: r.width, height: r.height, scale: 1 } : null;
      }, clipSelector);
      if (!box) throw new Error(`clipSelector "${clipSelector}" did not match a visible element.`);
      params.clip = box;
    } else if (clip) {
      const rect = normalizeClipRect(clip);
      params.clip = { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 };
    }
    const res = await page.sendCDP('Page.captureScreenshot', params);
    return Buffer.from(res.data, 'base64');
  }

  async function savePng(page, prefix, annotations = [], captureOpts = {}) {
    const tCap = performance.now();
    const image = await captureRawImage(page, { format: 'png', ...captureOpts });
    const captureMs = Math.round(performance.now() - tCap);
    const outDir = config.screenshotDir;
    let filePath = null;
    let writeMs = 0;
    const url = await currentUrl(page);
    if (outDir) {
      const tWrite = performance.now();
      await mkdir(outDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      filePath = path.join(outDir, `${prefix}-${stamp}-${randomUUID().slice(0, 6)}.png`);
      await writeFile(filePath, image);
      writeMs = Math.round(performance.now() - tWrite);
      savedScreenshots.push({
        path: filePath, url, annotations, bytes: image.length,
        ...(captureOpts.fullPage ? { fullPage: true } : {}),
        ...(captureOpts.clipSelector ? { clipSelector: captureOpts.clipSelector } : {}),
        ...(captureOpts.clip ? { clip: captureOpts.clip } : {}),
        timings: { captureMs, writeMs },
      });
    }
    return { image, filePath, captureMs, writeMs };
  }
  async function ensureConnected() {
    const session = await (connection ??= (async () => {
      const tConn = performance.now();
      const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]) };
      const session = await connectStagehandNative(config, options);
      connectTimings.nativeConnectMs = Math.round(performance.now() - tConn);
      try {
        assertAllowedPage(config.startUrl, config.origins);
        const tGoto = performance.now();
        await session.page.goto(config.startUrl, { waitUntil: 'domcontentloaded', timeoutMs: 20_000 });
        connectTimings.gotoMs = Math.round(performance.now() - tGoto);
        connectTimings.totalMs = Math.round(performance.now() - tConn);
        activeSession = session;
        return session;
      } catch (error) {
        await session.finish();
        throw error;
      }
    })());
    activeSession = session;
    return session.page;
  }

  async function formatRecentSideEvents() {
    if (!activeSession?.getDiagnostics) return '';
    const diag = await activeSession.getDiagnostics().catch(() => null);
    if (!diag) return '';
    const lines = [];
    if (Array.isArray(diag.dialogs) && diag.dialogs.length > seenDialogCount) {
      for (const d of diag.dialogs.slice(seenDialogCount)) {
        lines.push(`[Native Dialog handled: ${d.type}("${d.message}") -> ${d.handledAction}${d.promptText !== undefined ? ` promptText="${d.promptText}"` : ''}]`);
      }
      seenDialogCount = diag.dialogs.length;
    }
    if (Array.isArray(diag.downloads) && diag.downloads.length > seenDownloadCount) {
      for (const dl of diag.downloads.slice(seenDownloadCount)) {
        lines.push(`[Download observed: filename="${dl.suggestedFilename}" state=${dl.state} url=${dl.url}]`);
      }
      seenDownloadCount = diag.downloads.length;
    }
    return lines.length ? lines.join('\n') + '\n' : '';
  }

  function handle(operation, name) {
    return input => {
      const run = async () => {
        try {
          if (closing) throw new Error('Browser session closed.');
          signal.throwIfAborted();
          const page = await ensureConnected();
          assertAllowedPage(await currentUrl(page), config.origins);
          const result = await operation(page, input);
          assertAllowedPage(await currentUrl(page), config.origins);
          return result;
        } catch (error) {
          return { ...text(String(error.message || error)), isError: true };
        }
      };
      const response = tail.then(() => config.guard ? config.guard.callTool(name, input, run, signal) : run());
      tail = response.catch(() => {});
      return response;
    };
  }

  server.registerTool('snapshot', {
    description: 'Read the authorized page and hydrate element IDs. Set full: true to include navigation and other content outside the main area.',
    inputSchema: { full: z.boolean().optional() },
  }, handle(async (page, { full = false }) => {
    const snap = await takeSnapshot(page, full);
    toolTimings.push({ tool: 'snapshot', totalMs: snap.ms, snapshotChars: snap.formattedTree.length });
    return text('URL: ' + snap.url + '\n\n' + snap.formattedTree);
  }, 'snapshot'));

  server.registerTool('query', {
    description: 'Strictly read-only DOM & computed style query by CSS selector (supports optional Shadow DOM pierce). Returns text, href, className, title, ariaLabel, value, checked, disabled, dataset, bounding rect, and optional full CSS box-model/typography/layout metrics for UI design fidelity QA.',
    inputSchema: {
      selector: z.string().trim().min(1).max(300).describe('CSS selector to inspect'),
      limit: z.number().int().min(1).max(50).optional().describe('Max elements to return (default 30)'),
      includeShadow: z.boolean().optional().describe('Also search open Shadow DOM roots (default false)'),
      includeStyles: z.boolean().optional().describe('Include detailed CSS box model (margin/padding/borderRadius/width/height), typography (fontSize/fontWeight/lineHeight/fontFamily), and layout (display/position/zIndex/opacity/overflow) metrics (default false)'),
    },
  }, handle(async (page, { selector, limit = 30, includeShadow = false, includeStyles = false }) => {
    const t0 = performance.now();
    const matches = await page.evaluate(({ sel, max, pierce, withStyles }) => {
      const found = [];
      const collect = root => {
        if (found.length >= max) return;
        try {
          for (const el of root.querySelectorAll(sel)) {
            if (found.length >= max) break;
            found.push(el);
          }
        } catch {}
        if (pierce && found.length < max) {
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) collect(el.shadowRoot);
            if (found.length >= max) break;
          }
        }
      };
      collect(document);
      return found.map(el => {
        const r = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        const dataset = el instanceof HTMLElement && el.dataset && Object.keys(el.dataset).length > 0
          ? Object.fromEntries(Object.entries(el.dataset).slice(0, 8))
          : undefined;
        return {
          tag: el.tagName.toLowerCase(),
          text: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 240),
          ...(el instanceof HTMLAnchorElement && el.href ? { href: el.href } : {}),
          ...(typeof el.className === 'string' && el.className.trim() ? { className: el.className.trim().slice(0, 160) } : {}),
          ...(el.getAttribute('title') ? { title: el.getAttribute('title').slice(0, 120) } : {}),
          ...(el.getAttribute('aria-label') ? { ariaLabel: el.getAttribute('aria-label').slice(0, 120) } : {}),
          ...('value' in el && typeof el.value === 'string' && el.value ? { value: el.value.slice(0, 160) } : {}),
          ...('checked' in el && typeof el.checked === 'boolean' ? { checked: el.checked } : {}),
          ...('disabled' in el && typeof el.disabled === 'boolean' ? { disabled: el.disabled } : {}),
          ...(dataset ? { dataset } : {}),
          overflowX: el.scrollWidth > el.clientWidth + 1,
          overflowY: el.scrollHeight > el.clientHeight + 1,
          rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
          color: style.color,
          backgroundColor: style.backgroundColor,
          ...(withStyles ? {
            styles: {
              margin: `${style.marginTop} ${style.marginRight} ${style.marginBottom} ${style.marginLeft}`,
              padding: `${style.paddingTop} ${style.paddingRight} ${style.paddingBottom} ${style.paddingLeft}`,
              borderWidth: style.borderTopWidth,
              borderRadius: style.borderRadius,
              fontSize: style.fontSize,
              fontWeight: style.fontWeight,
              lineHeight: style.lineHeight,
              fontFamily: style.fontFamily.slice(0, 80),
              display: style.display,
              position: style.position,
              zIndex: style.zIndex,
              opacity: style.opacity,
            },
          } : {}),
        };
      });
    }, { sel: selector, max: limit, pierce: includeShadow, withStyles: includeStyles });
    toolTimings.push({ tool: 'query', totalMs: Math.round(performance.now() - t0), count: matches.length });
    return text(JSON.stringify({ url: page.url(), count: matches.length, matches }));
  }, 'query'));
  server.registerTool('diagnostics', {
    description: 'Strictly read-only runtime diagnostics for the current browser task: consoleErrors, pageErrors, failedRequests (HTTP >= 400 or network failure), handled native dialogs, observed file downloads, captured mock requests, and WebSocket frames.',
    inputSchema: {},
  }, handle(async () => {
    const t0 = performance.now();
    const diag = activeSession?.getDiagnostics
      ? await activeSession.getDiagnostics()
      : { consoleErrors: [], pageErrors: [], failedRequests: [], dialogs: [], downloads: [], capturedRequests: [], webSocketFrames: [] };
    toolTimings.push({ tool: 'diagnostics', totalMs: Math.round(performance.now() - t0) });
    return text(JSON.stringify(diag));
  }, 'diagnostics'));

  server.registerTool('devtools', {
    description: 'DevTools / CDP debugging operations on the current authorized task tab: storage_get/storage_set/storage_clear (localStorage, sessionStorage, cookies), network_emulate (offline, latencyMs, downloadKbps, uploadKbps, cacheDisabled), performance_metrics (CDP Performance.getMetrics + navigation timing), and emulate_env (timezoneId, geolocation, cpuThrottleRate).',
    inputSchema: {
      action: z.enum(['storage_get', 'storage_set', 'storage_clear', 'network_emulate', 'performance_metrics', 'emulate_env']),
      scope: z.enum(['localStorage', 'sessionStorage', 'cookies']).optional(),
      key: z.string().max(256).optional(),
      value: z.string().max(4096).optional(),
      offline: z.boolean().optional(),
      latencyMs: z.number().min(0).max(10_000).optional(),
      downloadKbps: z.number().min(-1).max(1_000_000).optional(),
      uploadKbps: z.number().min(-1).max(1_000_000).optional(),
      cacheDisabled: z.boolean().optional(),
      timezoneId: z.string().trim().min(1).max(100).optional(),
      cpuThrottleRate: z.number().min(1).max(20).optional(),
      media: z.enum(['screen', 'print']).optional(),
      reducedMotion: z.enum(['reduce', 'no-preference']).optional(),
      geolocation: z.strictObject({
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        accuracy: z.number().min(1).max(10000).optional(),
      }).optional(),
    },
  }, handle(async (page, input) => {
    const t0 = performance.now();
    const curUrl = await currentUrl(page);
    assertAllowedPage(curUrl, config.origins);
    let result;
    if (input.action === 'storage_get' || input.action === 'storage_set' || input.action === 'storage_clear') {
      const scope = input.scope || 'localStorage';
      if (scope === 'cookies') {
        if (input.action === 'storage_get') {
          const { cookies = [] } = await page.sendCDP('Network.getCookies', { urls: [curUrl] });
          const filtered = input.key ? cookies.filter(c => c.name === input.key) : cookies;
          result = { scope: 'cookies', cookies: filtered.map(c => ({ name: c.name, value: c.value, domain: c.domain, path: c.path })) };
        } else if (input.action === 'storage_set') {
          if (!input.key) throw new Error('key is required for storage_set.');
          await page.sendCDP('Network.setCookie', { name: input.key, value: input.value ?? '', url: curUrl });
          result = { scope: 'cookies', set: input.key };
        } else {
          if (input.key) {
            await page.sendCDP('Network.deleteCookies', { name: input.key, url: curUrl });
            result = { scope: 'cookies', deleted: input.key };
          } else {
            const { cookies = [] } = await page.sendCDP('Network.getCookies', { urls: [curUrl] });
            for (const c of cookies) await page.sendCDP('Network.deleteCookies', { name: c.name, url: curUrl });
            result = { scope: 'cookies', cleared: cookies.length };
          }
        }
      } else {
        result = await page.evaluate(({ action, scope, key, value }) => {
          const store = scope === 'sessionStorage' ? window.sessionStorage : window.localStorage;
          if (action === 'storage_get') {
            if (key) return { scope, key, value: store.getItem(key) };
            const entries = {};
            for (let i = 0; i < store.length; i++) {
              const k = store.key(i);
              if (k !== null) entries[k] = store.getItem(k);
            }
            return { scope, entries };
          }
          if (action === 'storage_set') {
            if (!key) throw new Error('key is required for storage_set.');
            store.setItem(key, value ?? '');
            return { scope, set: key, value: value ?? '' };
          }
          if (key) {
            store.removeItem(key);
            return { scope, removed: key };
          }
          store.clear();
          return { scope, cleared: true };
        }, { action: input.action, scope, key: input.key, value: input.value });
      }
    } else if (input.action === 'network_emulate') {
      if (input.cacheDisabled !== undefined) {
        await page.sendCDP('Network.setCacheDisabled', { cacheDisabled: input.cacheDisabled });
      }
      const offline = Boolean(input.offline);
      const latency = input.latencyMs ?? 0;
      const downloadThroughput = input.downloadKbps === undefined || input.downloadKbps < 0 ? -1 : Math.round((input.downloadKbps * 1024) / 8);
      const uploadThroughput = input.uploadKbps === undefined || input.uploadKbps < 0 ? -1 : Math.round((input.uploadKbps * 1024) / 8);
      await page.sendCDP('Network.emulateNetworkConditions', { offline, latency, downloadThroughput, uploadThroughput });
      result = { offline, latencyMs: latency, downloadThroughput, uploadThroughput, ...(input.cacheDisabled !== undefined ? { cacheDisabled: input.cacheDisabled } : {}) };
    } else if (input.action === 'performance_metrics') {
      await page.sendCDP('Performance.enable', {}).catch(() => {});
      const { metrics = [] } = await page.sendCDP('Performance.getMetrics', {});
      const picked = {};
      for (const m of metrics) {
        if (['Nodes', 'Documents', 'LayoutCount', 'RecalcStyleCount', 'JSHeapUsedSize', 'JSHeapTotalSize', 'TaskDuration', 'ScriptDuration'].includes(m.name)) {
          picked[m.name] = Math.round(m.value * 1000) / 1000;
        }
      }
      const nav = await page.evaluate(() => {
        const e = performance.getEntriesByType?.('navigation')?.[0];
        if (!e) return null;
        return {
          domContentLoadedMs: Math.round(e.domContentLoadedEventEnd),
          loadEventMs: Math.round(e.loadEventEnd),
          transferSize: e.transferSize ?? 0,
        };
      }).catch(() => null);
      result = { metrics: picked, navigation: nav };
    } else if (input.action === 'emulate_env') {
      const applied = {};
      if (input.timezoneId) {
        await page.sendCDP('Emulation.setTimezoneOverride', { timezoneId: input.timezoneId });
        applied.timezoneId = input.timezoneId;
      }
      if (input.cpuThrottleRate !== undefined) {
        await page.sendCDP('Emulation.setCPUThrottlingRate', { rate: input.cpuThrottleRate });
        applied.cpuThrottleRate = input.cpuThrottleRate;
      }
      if (input.media || input.reducedMotion) {
        const features = [];
        if (input.reducedMotion) features.push({ name: 'prefers-reduced-motion', value: input.reducedMotion });
        await page.sendCDP('Emulation.setEmulatedMedia', {
          ...(input.media ? { media: input.media } : {}),
          ...(features.length ? { features } : {}),
        });
        if (input.media) applied.media = input.media;
        if (input.reducedMotion) applied.reducedMotion = input.reducedMotion;
      }
      if (input.geolocation) {
        await page.sendCDP('Emulation.setGeolocationOverride', {
          latitude: input.geolocation.latitude,
          longitude: input.geolocation.longitude,
          accuracy: input.geolocation.accuracy ?? 50,
        });
        applied.geolocation = input.geolocation;
      }
      result = { applied };
    }
    toolTimings.push({ tool: 'devtools', action: input.action, totalMs: Math.round(performance.now() - t0) });
    return text(JSON.stringify(result));
  }, 'devtools'));

  server.registerTool('screenshot', {
    description: 'Capture the current authorized task tab. Supports fullPage: true for full scrollable page screenshots, clipSelector for element-only screenshots, or clip ({x,y,width,height}) for custom region screenshots. Set save: true to save a lossless PNG for the caller.',
    inputSchema: {
      save: z.boolean().optional().describe('Save a lossless PNG to disk and attach it to the task output.'),
      fullPage: z.boolean().optional().describe('Capture the full scrollable page beyond the viewport (default false).'),
      clipSelector: z.string().trim().min(1).max(300).optional().describe('Optional CSS selector to capture only that element bounding box.'),
      clip: z.strictObject({
        x: z.number().min(0),
        y: z.number().min(0),
        width: z.number().min(16),
        height: z.number().min(16),
      }).optional().describe('Optional custom viewport pixel region {x, y, width, height} to crop.'),
    },
  }, handle(async (page, { save = false, fullPage = false, clipSelector, clip } = {}) => {
    const t0 = performance.now();
    const captureOpts = { fullPage, ...(clipSelector ? { clipSelector } : {}), ...(clip ? { clip } : {}) };
    if (save && config.screenshotDir) {
      const { filePath, captureMs, writeMs } = await savePng(page, fullPage ? 'fullpage' : (clipSelector || clip) ? 'clip' : 'capture', [], captureOpts);
      const tPreview = performance.now();
      const preview = await captureRawImage(page, { format: 'jpeg', quality: 45, ...captureOpts });
      const previewMs = Math.round(performance.now() - tPreview);
      toolTimings.push({
        tool: 'screenshot', save: true, fullPage, ...(clipSelector ? { clipSelector } : {}), ...(clip ? { clip } : {}),
        totalMs: Math.round(performance.now() - t0), captureMs, writeMs, previewMs,
      });
      return {
        content: [
          { type: 'text', text: JSON.stringify({ saved: filePath, url: await currentUrl(page), fullPage, ...(clipSelector ? { clipSelector } : {}), ...(clip ? { clip } : {}) }) },
          { type: 'image', mimeType: 'image/jpeg', data: preview.toString('base64') },
        ],
      };
    }
    const image = await captureRawImage(page, { format: 'jpeg', quality: 45, ...captureOpts });
    toolTimings.push({ tool: 'screenshot', save: false, fullPage, ...(clipSelector ? { clipSelector } : {}), ...(clip ? { clip } : {}), totalMs: Math.round(performance.now() - t0) });
    return { content: [{ type: 'image', mimeType: 'image/jpeg', data: image.toString('base64') }] };
  }, 'screenshot'));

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
    if (input.action === 'status') {
      const info = {
        active: Boolean(recordingState),
        ...(recordingState ? { elapsedMs: Date.now() - recordingState.startedAt, clip: recordingState.clip ?? null } : {}),
        ...(savedRecording ? { lastRecording: savedRecording } : {}),
      };
      toolTimings.push({ tool: 'recording', action: 'status', totalMs: Math.round(performance.now() - t0) });
      return text(JSON.stringify(info));
    }
    if (input.action === 'start') {
      const hasOverride = Boolean(input.clipSelector || input.clip || input.maxDurationMs || input.format || input.speed !== undefined);
      if (recordingState && !hasOverride) {
        toolTimings.push({ tool: 'recording', action: 'start:already_active', totalMs: Math.round(performance.now() - t0) });
        return text(JSON.stringify({ started: true, alreadyActive: true, clip: recordingState.clip ?? null, maxDurationMs: recordingState.maxDurationMs }));
      }
      if (recordingState) await finalizeRecording();
      await startTaskRecording(page, {
        ...(input.clipSelector ? { clipSelector: input.clipSelector } : {}),
        ...(input.clip ? { clip: input.clip } : {}),
        ...(input.maxDurationMs ? { maxDurationMs: input.maxDurationMs } : {}),
        ...(input.format ? { format: input.format } : {}),
        ...(input.speed !== undefined ? { speed: input.speed } : {}),
        ...(input.showCursor !== undefined ? { showCursor: input.showCursor } : {}),
        ...(input.showActionHud !== undefined ? { showActionHud: input.showActionHud } : {}),
      });
      toolTimings.push({ tool: 'recording', action: 'start', totalMs: Math.round(performance.now() - t0) });
      return text(JSON.stringify({ started: true, clip: recordingState?.clip ?? null, maxDurationMs: recordingState?.maxDurationMs }));
    }
    const rec = await finalizeRecording();
    toolTimings.push({ tool: 'recording', action: 'stop', totalMs: Math.round(performance.now() - t0) });
    return text(JSON.stringify({ stopped: true, recording: rec }));
  }, 'recording'));

  const annotationItemSchema = z.object({
    id: z.string().min(1).max(60).optional().describe('Bracketed Stagehand element ID from the latest snapshot'),
    selector: z.string().trim().min(1).max(300).optional().describe('CSS selector of the element to highlight and label'),
    box: z.object({
      x: z.number(),
      y: z.number(),
      width: z.number().positive(),
      height: z.number().positive(),
    }).optional().describe('Fallback viewport bounding box when no snapshot ID or selector fits'),
    label: z.string().trim().min(1).max(120).describe('Short UI review / bug note shown next to the highlight'),
    severity: z.enum(['bug', 'warning', 'ok', 'info']).optional().describe('Color style: bug (red), warning (orange), ok (green), info (blue)'),
  });

  server.registerTool('annotate', {
    description: 'Draw numbered bounding boxes and labels on the page for UI review / bug reporting, capture a lossless PNG screenshot, and clean up the overlay automatically.',
    inputSchema: {
      items: z.array(annotationItemSchema).min(0).max(20).optional().describe('Elements or boxes to highlight and label'),
      capture: z.boolean().optional().describe('Capture and save a lossless PNG after drawing annotations. Defaults to true.'),
      keepOverlay: z.boolean().optional().describe('Keep the visual overlay on the page after capture (useful with keepOpen: true). Defaults to false.'),
      clearOnly: z.boolean().optional().describe('Remove any existing annotations without drawing new ones.'),
    },
  }, handle(async (page, { items = [], capture = true, keepOverlay = false, clearOnly = false } = {}) => {
    if (clearOnly) {
      await page.evaluate(clearAnnotationsInPage, ANNOTATE_CONTAINER_ID);
      return text('Cleared page annotations.');
    }
    if (items.length === 0) throw new Error('Provide at least one annotation item, or set clearOnly: true.');
    const resolved = items.map(item => {
      const severity = item.severity ?? 'bug';
      if (item.id) {
        const id = normalizeSnapshotId(item.id);
        const xpath = latest?.url === page.url() && Object.hasOwn(latest.ids, id) ? latest.ids[id] : undefined;
        if (!xpath) throw new Error(`Snapshot ID "${item.id}" is missing or stale. Take a new snapshot first.`);
        return { xpath, label: item.label, severity };
      }
      if (item.selector) return { selector: item.selector, label: item.label, severity };
      if (item.box) return { box: item.box, label: item.label, severity };
      throw new Error('Each annotation item must include either id or box.');
    });

    const t0 = performance.now();
    const tOverlay = performance.now();
    const placed = await page.evaluate(renderAnnotationsInPage, {
      containerId: ANNOTATE_CONTAINER_ID,
      items: resolved,
      styles: SEVERITY_STYLES,
    });
    const overlayMs = Math.round(performance.now() - tOverlay);
    if (!placed.length) throw new Error('No annotation targets were visible in the viewport.');

    let captureMs = 0;
    let writeMs = 0;
    let cleanupMs = 0;
    try {
      if (!capture) {
        toolTimings.push({ tool: 'annotate', count: placed.length, totalMs: Math.round(performance.now() - t0), overlayMs });
        return text(JSON.stringify({ annotated: placed }));
      }
      const saved = await savePng(page, 'annotated', placed);
      captureMs = saved.captureMs;
      writeMs = saved.writeMs;
      return text(JSON.stringify({ annotated: placed, screenshotPath: saved.filePath, url: page.url() }));
    } finally {
      if (!keepOverlay) {
        const tClean = performance.now();
        await page.evaluate(clearAnnotationsInPage, ANNOTATE_CONTAINER_ID).catch(() => {});
        cleanupMs = Math.round(performance.now() - tClean);
      }
      if (capture) {
        toolTimings.push({
          tool: 'annotate',
          count: placed.length,
          totalMs: Math.round(performance.now() - t0),
          overlayMs,
          captureMs,
          writeMs,
          cleanupMs,
        });
      }
    }
  }, 'annotate'));
  async function takeSnapshot(page, full = false) {
    const t0 = performance.now();
    latest = undefined;
    const url = await currentUrl(page);
    assertAllowedPage(url, config.origins);
    const marker = randomUUID();
    await page.evaluate(browserTargetIdentity, { op: 'watch', marker });
    const snapshot = await page.snapshot({ includeIframes: true });
    const paths = [...new Set(Object.values(snapshot.xpathMap).map(targetXPath))];
    const identities = await page.evaluate(browserTargetIdentity, { paths, marker });
    if (await currentUrl(page) !== url) throw new Error('SNAPSHOT_CHANGED: The page navigated while capturing targets. Take a fresh snapshot.');
    latest = { url, ids: snapshot.xpathMap, links: snapshot.urlMap, identities };
    return { url, formattedTree: formatPairedSnapshot(snapshot.formattedTree, full, snapshot.urlMap), ms: Math.round(performance.now() - t0) };
  }

  server.registerTool('run', {
    description: 'Navigate to an authorized URL, open an observed link by ID with follow, move browser history (back/forward/reload), wait for a condition (text/textGone/selector/ms), list/switch task tabs (tab), preset next native dialog handler (dialog), or execute 1..10 atomic actions by ID (click, dblclick, right_click, hover, fill, type, press, select, scroll, drag, upload). Returns a fresh snapshot.',
    inputSchema: {
      url: z.url({ protocol: /^https?$/ }).optional(),
      follow: z.string().max(60).optional().describe('ID of an observed link to open in this task tab for read-only navigation.'),
      history: z.enum(['back', 'forward', 'reload']).optional().describe('Navigate browser history: back, forward, or reload.'),
      wait: z.strictObject({
        text: z.string().trim().min(1).max(200).optional().describe('Wait until this visible text appears on the page.'),
        textGone: z.string().trim().min(1).max(200).optional().describe('Wait until this text disappears from the page.'),
        selector: z.string().trim().min(1).max(300).optional().describe('Wait until a DOM element matching this CSS selector exists and is visible.'),
        ms: z.number().int().min(100).max(15_000).optional().describe('Optional fixed pause in milliseconds.'),
        timeoutMs: z.number().int().min(500).max(20_000).optional().describe('Max wait time in milliseconds (default 10000).'),
      }).optional().describe('Wait for a UI condition or brief delay, then return a fresh snapshot.'),
      tab: z.strictObject({
        action: z.enum(['list', 'switch', 'open']),
        tabId: z.number().int().positive().optional().describe('Required when action is "switch".'),
        url: z.url({ protocol: /^https?$/ }).optional().describe('Required when action is "open".'),
      }).optional().describe('List tabs opened by this task, open a new child tab in this task group, or switch active CDP target to another task tab.'),
      dialog: z.strictObject({
        action: z.enum(['accept', 'dismiss']),
        promptText: z.string().max(1000).optional().describe('Optional text to submit when accepting a prompt() dialog.'),
      }).optional().describe('Preset how the next native browser alert/confirm/prompt/beforeunload dialog should be handled.'),
      actions: z.array(RefActionSchema).min(1).max(10).optional(),
    },
  }, handle(async (page, { url, follow, history, wait, tab, dialog, actions }) => {
    const t0 = performance.now();
    if ([url, follow, history, wait, tab, dialog, actions].filter(value => value !== undefined).length !== 1) {
      throw new Error('Provide exactly one of url, follow, history, wait, tab, dialog or actions.');
    }
    if (dialog !== undefined) {
      if (!activeSession?.setNextDialog) throw new Error('Native dialog control is unavailable in this session.');
      const res = await activeSession.setNextDialog(dialog);
      toolTimings.push({ tool: 'run', mode: `dialog:${dialog.action}`, totalMs: Math.round(performance.now() - t0) });
      return text(`Next native dialog handler set: ${JSON.stringify(res.nextDialog)}`);
    }
    if (tab !== undefined) {
      if (!activeSession?.listTabs || !activeSession?.switchTab) throw new Error('Tab switching is unavailable in this session.');
      if (tab.action === 'list') {
        const res = await activeSession.listTabs();
        toolTimings.push({ tool: 'run', mode: 'tab:list', totalMs: Math.round(performance.now() - t0) });
        return text(JSON.stringify(res));
      }
      if (tab.action === 'open') {
        if (!tab.url) throw new Error('tab.url is required when tab.action is "open".');
        assertAllowedPage(tab.url, config.origins);
        const created = await activeSession.openTab(tab.url);
        await new Promise(r => setTimeout(r, 350));
        toolTimings.push({ tool: 'run', mode: 'tab:open', totalMs: Math.round(performance.now() - t0) });
        return text(JSON.stringify({ opened: created }));
      }
      if (!Number.isInteger(tab.tabId)) throw new Error('tab.tabId is required when tab.action is "switch".');
      latest = undefined;
      const switched = await activeSession.switchTab(tab.tabId);
      await new Promise(resolve => setTimeout(resolve, 250));
      const newUrl = await currentUrl(page);
      assertAllowedPage(newUrl, config.origins);
      const snap = await takeSnapshot(page);
      toolTimings.push({ tool: 'run', mode: 'tab:switch', totalMs: Math.round(performance.now() - t0), snapshotMs: snap.ms });
      return text(`Switched to tab ${switched.tabId} (${snap.url})\n\n${snap.formattedTree}`);
    }
    if (wait !== undefined) {
      const deadline = Date.now() + (wait.timeoutMs ?? 10_000);
      if (wait.ms && !wait.text && !wait.textGone && !wait.selector) {
        await new Promise(resolve => setTimeout(resolve, wait.ms));
      } else {
        let matched = false;
        while (Date.now() <= deadline) {
          signal.throwIfAborted();
          const ok = await page.evaluate(({ textNeedle, goneNeedle, sel }) => {
            const bodyText = document.body?.innerText || '';
            if (textNeedle && !bodyText.includes(textNeedle)) return false;
            if (goneNeedle && bodyText.includes(goneNeedle)) return false;
            if (sel) {
              const el = document.querySelector(sel);
              if (!el) return false;
              const r = el.getBoundingClientRect();
              if (r.width === 0 && r.height === 0) return false;
            }
            return true;
          }, { textNeedle: wait.text || '', goneNeedle: wait.textGone || '', sel: wait.selector || '' }).catch(() => false);
          if (ok) { matched = true; break; }
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        if (!matched) throw new Error('WAIT_TIMEOUT: Condition did not match within timeoutMs.');
      }
      const snap = await takeSnapshot(page);
      const sideEvents = await formatRecentSideEvents();
      toolTimings.push({ tool: 'run', mode: 'wait', totalMs: Math.round(performance.now() - t0), snapshotMs: snap.ms });
      return text(`${sideEvents}Wait condition satisfied.\nURL: ${snap.url}\n\n${snap.formattedTree}`);
    }
    if (history !== undefined) {
      latest = undefined;
      if (history === 'back') await page.evaluate(() => window.history.back());
      else if (history === 'forward') await page.evaluate(() => window.history.forward());
      else await page.evaluate(() => window.location.reload());
      await new Promise(resolve => setTimeout(resolve, 450));
      const newUrl = await currentUrl(page);
      assertAllowedPage(newUrl, config.origins);
      const snap = await takeSnapshot(page);
      const sideEvents = await formatRecentSideEvents();
      toolTimings.push({ tool: 'run', mode: `history:${history}`, totalMs: Math.round(performance.now() - t0), snapshotMs: snap.ms, snapshotChars: snap.formattedTree.length });
      return text(`${sideEvents}History ${history} -> ${snap.url}\n\n${snap.formattedTree}`);
    }
    if (follow !== undefined) {
      url = await resolvePairedLink(page, latest, normalizeSnapshotId(follow), config.origins);
      if (!url) throw new Error('That ID is not a current authorized page link. Read the current page or use the appropriate UI action.');
    }
    if (url) {
      if (new URL(url).username || new URL(url).password) throw new Error('URL credentials are not accepted.');
      assertAllowedPage(url, config.origins);
      latest = undefined;
      const previousUrl = await currentUrl(page);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeoutMs: 20_000 });
      const tNavigation = performance.now();
      if (follow !== undefined) await waitForPairedNavigation(page, previousUrl, true, config.origins, signal);
      const navigationWaitMs = Math.round(performance.now() - tNavigation);
      const snap = await takeSnapshot(page);
      const sideEvents = await formatRecentSideEvents();
      toolTimings.push({ tool: 'run', mode: follow === undefined ? 'url' : 'follow', totalMs: Math.round(performance.now() - t0), snapshotMs: snap.ms, snapshotChars: snap.formattedTree.length, navigationWaitMs });
      return text(`${sideEvents}Navigated to ${snap.url}\n\n${snap.formattedTree}`);
    }
    const startPageUrl = await currentUrl(page);
    if (!latest || latest.url !== startPageUrl) {
      throw new Error('TARGET_IDENTITY_CHANGED (0 actions dispatched): Snapshot is missing or stale. Take a new snapshot.');
    }
    const resolvedXPaths = actions.map(action => {
      const id = normalizeSnapshotId(action.id);
      const xpath = Object.hasOwn(latest.ids, id) ? latest.ids[id] : undefined;
      if (!xpath) throw new Error(`TARGET_IDENTITY_CHANGED (0 actions dispatched): Snapshot ID "${action.id}" is missing or stale. Copy the exact ID text inside brackets from the latest snapshot (e.g. "[0-25]" -> "0-25"); do not strip prefixes. Take a new snapshot if needed.`);
      let targetXpath;
      if (action.op === 'drag') {
        const tid = normalizeSnapshotId(action.targetId);
        const dest = Object.hasOwn(latest.ids, tid) ? latest.ids[tid] : undefined;
        if (!dest) throw new Error(`TARGET_IDENTITY_CHANGED (0 actions dispatched): Drag target ID "${action.targetId}" is missing or stale. Take a new snapshot.`);
        targetXpath = targetXPath(dest);
      }
      return { xpath: targetXPath(xpath), targetXpath, link: latest.links?.[id], identity: latest.identities[targetXPath(xpath)] };
    });
    latest = undefined;
    let executed = 0;
    let navigationWaitMs = 0;
    let navigatedMidBatch = false;
    for (let i = 0; i < actions.length; i++) {
      const action = actions[i];
      const { xpath, targetXpath, link, identity } = resolvedXPaths[i];
      if (action.op === 'upload') {
        for (const f of action.files) {
          if (!path.isAbsolute(f)) throw new Error(`Upload file path must be absolute: ${f}`);
          await access(f).catch(() => { throw new Error(`Upload file does not exist: ${f}`); });
        }
        const evalRes = await page.sendCDP('Runtime.evaluate', {
          expression: `(() => {
            const xp = ${JSON.stringify(xpath)};
            const el = document.evaluate(xp, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
            if (!el || el.nodeType !== 1) return null;
            if (el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'file') return el;
            const nested = el.querySelector?.('input[type="file"]');
            return nested || null;
          })()`,
          returnByValue: false,
        });
        const objectId = evalRes?.result?.objectId;
        if (!objectId) throw new Error(`TARGET_UNAVAILABLE (${executed} actions dispatched): Target "${action.id}" is not a file input.`);
        await page.sendCDP('DOM.setFileInputFiles', { files: action.files, objectId });
        executed += 1;
        continue;
      }
      const target = page.deepLocator('xpath=' + xpath);
      const expectLink = action.op === 'click' && isPageLink(link, startPageUrl, config.origins)
        && Boolean(await readCurrentPageLink(page, xpath).catch(() => null));
      const blankHref = action.op === 'click' ? await page.evaluate(xp => {
        const el = document.evaluate(xp, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
        const a = el?.nodeType === 1 ? el.closest('a[target="_blank"][href]') : null;
        return a?.href || null;
      }, xpath).catch(() => null) : null;
      const beforeTabsCount = blankHref && activeSession?.listTabs
        ? (await activeSession.listTabs().catch(() => ({ tabs: [] }))).tabs.length
        : 0;
      if (config.guideMode === 'narrate') {
        narrateStepSeq += 1;
        const rect = await page.evaluate(xp => {
          const el = document.evaluate(xp, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
          const node = el?.nodeType === 3 ? el.parentElement : el;
          if (!node || node.nodeType !== 1) return null;
          node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          const r = node.getBoundingClientRect();
          return r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
        }, xpath).catch(() => null);
        if (rect) {
          const stepTitle = `${action.op}${action.value ? `: ${String(action.value).slice(0, 24)}` : ''}`;
          await page.evaluate(renderGuideInPage, {
            containerId: GUIDE_CONTAINER_ID,
            themes: GUIDE_STYLE_THEME,
            markers: [{ box: rect, step: String(narrateStepSeq), title: stepTitle, style: 'action' }],
            banner: `步骤 ${narrateStepSeq} · ${stepTitle}`,
            interactiveNext: false,
          }).catch(() => {});
        }
      }
      await showBrowserAction(page, target, action.op, xpath, {
        showCursor: recordingState ? recordingState.showCursor : (config.recordVideo?.showCursor !== false),
        showActionHud: recordingState ? recordingState.showActionHud : (config.recordVideo?.showActionHud !== false),
        ...(action.key ? { key: action.key } : {}),
      });
      if (recordingState) {
        await new Promise(r => setTimeout(r, 40));
        await captureRecordingKeyframe(page, 'pre');
      }
      const outcome = await guardedSnapshotAction(page, browserTargetIdentity, { xpath, ...(targetXpath !== undefined ? { targetXpath } : {}), expected: identity }, action,
        randomUUID(), selector => page.deepLocator(selector));
      if (outcome === 'stale' || outcome === 'partial') {
        const dispatched = executed + Number(outcome === 'partial');
        throw new Error(`TARGET_IDENTITY_CHANGED (${dispatched} actions dispatched): Snapshot ID "${action.id}" no longer matches its business target. Take a fresh snapshot.`);
      }
      if (outcome !== 'ok') throw new Error(`TARGET_UNAVAILABLE (${executed} actions dispatched): Target "${action.id}" is disabled, covered or unavailable. Take a fresh snapshot.`);
      executed += 1;
      if (recordingState) {
        await new Promise(r => setTimeout(r, 80));
        await captureRecordingKeyframe(page, 'post');
      }
      if (blankHref && activeSession?.openTab && activeSession?.listTabs) {
        await new Promise(r => setTimeout(r, 150));
        const afterTabs = await activeSession.listTabs().catch(() => ({ tabs: [] }));
        if (afterTabs.tabs.length <= beforeTabsCount) {
          try {
            assertAllowedPage(blankHref, config.origins);
            await activeSession.openTab(blankHref);
            await new Promise(r => setTimeout(r, 250));
          } catch {}
        }
      }
      if (action.op === 'scroll') {
        await new Promise(r => setTimeout(r, 50));
      }
      const tNavigation = performance.now();
      const navigated = await waitForPairedNavigation(page, startPageUrl, expectLink, config.origins, signal);
      navigationWaitMs += Math.round(performance.now() - tNavigation);
      if (navigated) {
        navigatedMidBatch = i < actions.length - 1;
        break;
      }
    }
    const snap = await takeSnapshot(page);
    const sideEvents = await formatRecentSideEvents();
    toolTimings.push({
      tool: 'run',
      mode: 'actions',
      count: executed,
      totalMs: Math.round(performance.now() - t0),
      snapshotMs: snap.ms,
      snapshotChars: snap.formattedTree.length,
      navigationWaitMs,
    });
    const note = navigatedMidBatch ? ` (stopped early after navigation to ${snap.url})` : '';
    return text(`${sideEvents}Executed ${executed}/${actions.length} action(s)${note}.\nURL: ${snap.url}\n\n${snap.formattedTree}`);
  }, 'run'));

  server.registerTool('guide', {
    description: 'Render live click-through onboarding highlight boxes and step cards directly inside the current tab. Use action="step" in copilot mode to highlight the target for the human, wait until the human clicks/changes the page or clicks Next, then clear and return a fresh snapshot.',
    inputSchema: {
      action: z.enum(['show', 'clear', 'step']),
      markers: z.array(z.strictObject({
        id: z.string().min(1).max(32).optional().describe('Snapshot element ID from latest snapshot.'),
        selector: z.string().trim().min(1).max(300).optional().describe('CSS selector to highlight.'),
        box: z.strictObject({ x: z.number(), y: z.number(), width: z.number().min(8), height: z.number().min(8) }).optional(),
        step: z.string().max(24).optional(),
        title: z.string().max(120).optional(),
        instruction: z.string().max(300).optional(),
        style: z.enum(['action', 'focus', 'warning', 'ok']).optional(),
      })).min(1).max(12).optional(),
      banner: z.string().max(300).optional(),
      waitMode: z.enum(['auto', 'manual', 'none']).optional().describe('auto (default in step): advance on user click/DOM/URL change or Next button; manual: Next button only; none: show without waiting.'),
      timeoutMs: z.number().int().min(1000).max(60000).optional(),
    },
  }, handle(async (page, { action, markers = [], banner, waitMode, timeoutMs = 30000 }) => {
    const t0 = performance.now();
    if (action === 'clear') {
      await page.evaluate(clearGuideInPage, GUIDE_CONTAINER_ID).catch(() => {});
      toolTimings.push({ tool: 'guide', action: 'clear', totalMs: Math.round(performance.now() - t0) });
      return text(JSON.stringify({ cleared: true }));
    }
    const resolved = [];
    for (const m of markers) {
      let box = m.box;
      if (!box && m.id && latest?.ids) {
        const nid = normalizeSnapshotId(m.id);
        const xp = Object.hasOwn(latest.ids, nid) ? targetXPath(latest.ids[nid]) : null;
        if (xp) {
          box = await page.evaluate(x => {
            const el = document.evaluate(x, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
            const node = el?.nodeType === 3 ? el.parentElement : el;
            if (!node || node.nodeType !== 1) return null;
            node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            const r = node.getBoundingClientRect();
            return r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }, xp).catch(() => null);
        }
      }
      resolved.push({
        ...(m.selector ? { selector: m.selector } : {}),
        ...(box ? { box } : {}),
        ...(m.step ? { step: m.step } : {}),
        ...(m.title ? { title: m.title } : {}),
        ...(m.instruction ? { instruction: m.instruction } : {}),
        style: m.style || 'action',
      });
    }
    const interactiveNext = action === 'step' && (waitMode !== 'none');
    const rendered = await page.evaluate(renderGuideInPage, {
      containerId: GUIDE_CONTAINER_ID,
      themes: GUIDE_STYLE_THEME,
      markers: resolved,
      banner: banner || (interactiveNext ? '请按高亮指引操作，完成后自动继续或点击「已完成，下一步」' : ''),
      interactiveNext,
    });
    if (recordingState) {
      await new Promise(r => setTimeout(r, 80));
      await captureRecordingKeyframe(page, 'guide');
    }
    if (action === 'show' || waitMode === 'none') {
      toolTimings.push({ tool: 'guide', action, count: rendered.count, totalMs: Math.round(performance.now() - t0) });
      return text(JSON.stringify({ action, count: rendered.count }));
    }
    // Keep each in-page evaluate short: some extension transports time out a single long
    // CDP evaluate after ~12s, which made a 45s human wait fail and forced a re-guide.
    const totalWaitMs = Math.max(500, Math.min(60_000, timeoutMs));
    const waitDeadline = Date.now() + totalWaitMs;
    let waited = { reason: 'timeout', url: page.url() };
    while (Date.now() < waitDeadline) {
      const slice = Math.max(500, Math.min(8_000, waitDeadline - Date.now()));
      waited = await page.evaluate(waitForUserActionInPage, {
        containerId: GUIDE_CONTAINER_ID,
        waitMode: waitMode || 'auto',
        timeoutMs: slice,
      });
      if (waited.reason !== 'timeout') break;
    }
    await page.evaluate(clearGuideInPage, GUIDE_CONTAINER_ID).catch(() => {});
    const snap = await takeSnapshot(page);
    toolTimings.push({ tool: 'guide', action: 'step', advanceReason: waited.reason, totalMs: Math.round(performance.now() - t0) });
    return text(`Guide step advanced (${waited.reason}).\nURL: ${snap.url}\n\n${snap.formattedTree}`);
  }, 'guide'));

  async function captureRecordingKeyframe(page, tag = 'kf') {
    if (!recordingState) return;
    if (Date.now() - recordingState.startedAt >= recordingState.maxDurationMs) return;
    const img = await page.sendCDP('Page.captureScreenshot', { format: 'jpeg', quality: 78 }).catch(() => null);
    if (!img?.data || !recordingState) return;
    const seq = ++recordingState.kfSeq;
    const file = path.join(recordingState.framesDir, `kf-${String(seq).padStart(4, '0')}-${tag}.jpg`);
    await writeFile(file, Buffer.from(img.data, 'base64')).catch(() => {});
    recordingState.anchorFrames.push({ file, timestampMs: Date.now() });
  }

  async function startTaskRecording(page, overrides = {}) {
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
    recordingState = { framesDir, anchorFrames: [], kfSeq: 0, startedAt: Date.now(), maxDurationMs, format, speed, showCursor, showActionHud, outDir, clip, viewport: vp };
    await activeSession.startRecording({
      framesDir,
      maxDurationMs,
    });
    await captureRecordingKeyframe(page, 'start');
  }

  async function finalizeRecording() {
    if (!recordingState) return savedRecording;
    const state = recordingState;
    try {
      const page = activeSession?.page;
      if (page) await captureRecordingKeyframe(page, 'end');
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
      });
    } catch {
      recordingState = null;
      savedRecording = null;
    }
    return savedRecording;
  }

  function finish(forceClose = false) {
    closing = true;
    return cleanup ??= (async () => {
      if (activeSession?.page) {
        await activeSession.page.evaluate(clearGuideInPage, GUIDE_CONTAINER_ID).catch(() => {});
      }
      await finalizeRecording().catch(() => {});
      const session = await connection?.catch(() => undefined);
      return session ? session.finish(!forceClose && config.keepOpen) : { status: 'not-opened' };
    })();
  }
  async function bootstrap() {
    signal.throwIfAborted();
    const page = await ensureConnected();
    assertAllowedPage(await currentUrl(page), config.origins);
    if (config.recordVideo?.enabled && config.recordVideo.mode !== 'manual') {
      await startTaskRecording(page).catch(() => {});
    }
    const snap = await takeSnapshot(page);
    toolTimings.push({ tool: 'preflight_snapshot', totalMs: snap.ms, snapshotChars: snap.formattedTree.length });
    return { url: snap.url, formattedTree: snap.formattedTree };
  }

  return {
    server,
    bootstrap,
    finish,
    diagnostics: async () => (activeSession?.getDiagnostics ? await activeSession.getDiagnostics().catch(() => null) : null),
    screenshots: () => [...savedScreenshots],
    recording: () => savedRecording,
    timings: () => ({
      connect: { ...connectTimings },
      tools: [...toolTimings],
      toolsTotalMs: toolTimings.reduce((sum, item) => sum + item.totalMs, 0),
    }),
  };
}
