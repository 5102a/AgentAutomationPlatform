import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  ANNOTATE_CONTAINER_ID,
  SEVERITY_STYLES,
  clearAnnotationsInPage,
  renderAnnotationsInPage,
} from './annotate.mjs';
import { compactSnapshot } from './platform.mjs';
import { assertAllowedPage } from './session-routing.mjs';
import { connectStagehandProfile, profileBinding } from './stagehand-profile.mjs';
import { connectStagehandNative } from './stagehand-native-client.mjs';
import { showBrowserAction } from './stagehand/facade/action-visual.js';
import { normalizeSnapshotId, RefActionSchema } from './stagehand/facade/contract.js';

export function createStagehandPairedBrowser(config, signal) {
  const server = new McpServer({ name: 'paired-stagehand', version: '1.0.0' });
  const text = message => ({ content: [{ type: 'text', text: message }] });
  const savedScreenshots = [];
  const toolTimings = [];
  const connectTimings = { nativeConnectMs: 0, gotoMs: 0, totalMs: 0 };
  let connection;
  let latest;
  let tail = Promise.resolve();
  let closing = false;
  let cleanup;

  async function savePng(page, prefix, annotations = []) {
    const tCap = performance.now();
    const image = await page.screenshot({ type: 'png' });
    const captureMs = Math.round(performance.now() - tCap);
    const outDir = config.screenshotDir;
    let filePath = null;
    let writeMs = 0;
    if (outDir) {
      const tWrite = performance.now();
      await mkdir(outDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      filePath = path.join(outDir, `${prefix}-${stamp}-${randomUUID().slice(0, 6)}.png`);
      await writeFile(filePath, image);
      writeMs = Math.round(performance.now() - tWrite);
      savedScreenshots.push({
        path: filePath, url: page.url(), annotations, bytes: image.length,
        timings: { captureMs, writeMs },
      });
    }
    return { image, filePath, captureMs, writeMs };
  }
  async function ensureConnected() {
    const { page } = await (connection ??= (async () => {
      const tConn = performance.now();
      const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]) };
      const session = config.transport === 'stagehand-native'
        ? await connectStagehandNative(config, options)
        : await connectStagehandProfile(config, (await profileBinding(config)).token, options);
      connectTimings.nativeConnectMs = Math.round(performance.now() - tConn);
      try {
        assertAllowedPage(config.startUrl, config.origins);
        const tGoto = performance.now();
        await session.page.goto(config.startUrl, { waitUntil: 'domcontentloaded', timeoutMs: 20_000 });
        connectTimings.gotoMs = Math.round(performance.now() - tGoto);
        connectTimings.totalMs = Math.round(performance.now() - tConn);
        return session;
      } catch (error) {
        await session.finish();
        throw error;
      }
    })());
    return page;
  }

  function handle(operation) {
    return input => {
      const response = tail.then(async () => {
        try {
          if (closing) throw new Error('Browser session closed.');
          signal.throwIfAborted();
          const page = await ensureConnected();
          assertAllowedPage(page.url(), config.origins);
          const result = await operation(page, input);
          assertAllowedPage(page.url(), config.origins);
          return result;
        } catch (error) {
          return { ...text(String(error.message || error)), isError: true };
        }
      });
      tail = response.catch(() => {});
      return response;
    };
  }

  server.registerTool('snapshot', {
    description: 'Read the authorized page. Use bracketed Stagehand element IDs from the latest snapshot.',
    inputSchema: {},
  }, handle(async page => {
    const snap = await takeSnapshot(page);
    toolTimings.push({ tool: 'snapshot', totalMs: snap.ms });
    return text(snap.formattedTree);
  }));
  server.registerTool('screenshot', {
    description: 'Capture the current authorized task tab. Set save: true to save a high-res PNG for the caller.',
    inputSchema: {
      save: z.boolean().optional().describe('Save a lossless PNG to disk and attach it to the task output.'),
    },
  }, handle(async (page, { save = false } = {}) => {
    const t0 = performance.now();
    if (save && config.screenshotDir) {
      const { filePath, captureMs, writeMs } = await savePng(page, 'capture');
      const tPreview = performance.now();
      const preview = await page.screenshot({ type: 'jpeg', quality: 45 });
      const previewMs = Math.round(performance.now() - tPreview);
      toolTimings.push({
        tool: 'screenshot', save: true, totalMs: Math.round(performance.now() - t0),
        captureMs, writeMs, previewMs,
      });
      return {
        content: [
          { type: 'text', text: JSON.stringify({ saved: filePath, url: page.url() }) },
          { type: 'image', mimeType: 'image/jpeg', data: preview.toString('base64') },
        ],
      };
    }
    const image = await page.screenshot({ type: 'jpeg', quality: 45 });
    toolTimings.push({ tool: 'screenshot', save: false, totalMs: Math.round(performance.now() - t0) });
    return { content: [{ type: 'image', mimeType: 'image/jpeg', data: image.toString('base64') }] };
  }));

  const annotationItemSchema = z.object({
    id: z.string().min(1).max(60).optional().describe('Bracketed Stagehand element ID from the latest snapshot'),
    box: z.object({
      x: z.number(),
      y: z.number(),
      width: z.number().positive(),
      height: z.number().positive(),
    }).optional().describe('Fallback viewport bounding box when no snapshot ID fits'),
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
  }));
  async function takeSnapshot(page) {
    const t0 = performance.now();
    const snapshot = await page.snapshot({ includeIframes: false });
    const ms = Math.round(performance.now() - t0);
    latest = { url: page.url(), ids: snapshot.xpathMap };
    return { formattedTree: compactSnapshot(snapshot.formattedTree), ms };
  }

  server.registerTool('run', {
    description: 'Navigate to a URL on the registered site, or execute 1..10 sequential actions by bracketed IDs from the latest snapshot. Automatically returns the updated page snapshot so no follow-up snapshot call is needed.',
    inputSchema: {
      url: z.url({ protocol: /^https?$/ }).optional(),
      actions: z.array(RefActionSchema).min(1).max(10).optional(),
    },
  }, handle(async (page, { url, actions }) => {
    const t0 = performance.now();
    if (Boolean(url) === Boolean(actions)) throw new Error('Provide either url or actions (1..10).');
    if (url) {
      if (new URL(url).username || new URL(url).password) throw new Error('URL credentials are not accepted.');
      assertAllowedPage(url, config.origins);
      latest = undefined;
      await page.goto(url, { waitUntil: 'domcontentloaded', timeoutMs: 20_000 });
      const snap = await takeSnapshot(page);
      toolTimings.push({ tool: 'run', mode: 'url', totalMs: Math.round(performance.now() - t0), snapshotMs: snap.ms });
      return text(`Navigated to ${page.url()}\n\n${snap.formattedTree}`);
    }
    const startPageUrl = page.url();
    if (!latest || latest.url !== startPageUrl) {
      throw new Error('Snapshot is missing or stale. Take a new snapshot.');
    }
    const resolvedXPaths = actions.map(action => {
      const id = normalizeSnapshotId(action.id);
      const xpath = Object.hasOwn(latest.ids, id) ? latest.ids[id] : undefined;
      if (!xpath) throw new Error(`Snapshot ID "${action.id}" is missing or stale. Take a new snapshot.`);
      return xpath;
    });
    latest = undefined;
    let executed = 0;
    let navigatedMidBatch = false;
    for (let i = 0; i < actions.length; i++) {
      const action = actions[i];
      const xpath = resolvedXPaths[i];
      const target = page.deepLocator('xpath=' + xpath);
      if (!(await target.isVisible())) throw new Error(`Target "${action.id}" is no longer visible.`);
      await showBrowserAction(page, target);
      if (!config.background) await setTimeout(i === actions.length - 1 ? 180 : 120, undefined, { signal });
      switch (action.op) {
        case 'click': {
          if (!config.background) {
            await target.click();
            break;
          }
          const clicked = await page.evaluate(selector => {
            const element = document.evaluate(selector, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
            if (!(element instanceof HTMLElement) || element.matches(':disabled')) return false;
            element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            const rect = element.getBoundingClientRect();
            const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            if (!hit || !element.contains(hit)) return false;
            element.click();
            return true;
          }, xpath);
          if (!clicked) await target.click();
          break;
        }
        case 'hover': await target.hover(); break;
        case 'fill': await target.fill(action.value); break;
        case 'type': await target.type(action.text, { delay: action.delay }); break;
        case 'select': await target.selectOption(action.values); break;
        case 'press': {
          const focused = await page.evaluate(selector => {
            const element = document.evaluate(selector, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
            element?.focus?.({ preventScroll: true });
            return Boolean(element && (element === document.activeElement || element.contains(document.activeElement)));
          }, xpath);
          if (!focused) throw new Error('The target could not receive focus.');
          await page.keyPress(action.key);
          break;
        }
      }
      executed += 1;
      if (page.url() !== startPageUrl) {
        assertAllowedPage(page.url(), config.origins);
        navigatedMidBatch = i < actions.length - 1;
        break;
      }
    }
    const snap = await takeSnapshot(page);
    toolTimings.push({
      tool: 'run',
      mode: 'actions',
      count: executed,
      totalMs: Math.round(performance.now() - t0),
      snapshotMs: snap.ms,
    });
    const note = navigatedMidBatch ? ` (stopped early after navigation to ${page.url()})` : '';
    return text(`Executed ${executed}/${actions.length} action(s)${note}.\nURL: ${page.url()}\n\n${snap.formattedTree}`);
  }));

  function finish() {
    closing = true;
    return cleanup ??= (async () => {
      const session = await connection?.catch(() => undefined);
      return session ? session.finish(config.keepOpen) : { status: 'not-opened' };
    })();
  }
  async function bootstrap() {
    signal.throwIfAborted();
    const page = await ensureConnected();
    assertAllowedPage(page.url(), config.origins);
    const snap = await takeSnapshot(page);
    toolTimings.push({ tool: 'preflight_snapshot', totalMs: snap.ms });
    return { url: page.url(), formattedTree: snap.formattedTree };
  }

  return {
    server,
    bootstrap,
    finish,
    screenshots: () => [...savedScreenshots],
    timings: () => ({
      connect: { ...connectTimings },
      tools: [...toolTimings],
      toolsTotalMs: toolTimings.reduce((sum, item) => sum + item.totalMs, 0),
    }),
  };
}
