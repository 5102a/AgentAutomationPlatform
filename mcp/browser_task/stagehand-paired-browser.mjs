import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  ANNOTATE_CONTAINER_ID,
  SEVERITY_STYLES,
  clearAnnotationsInPage,
  renderAnnotationsInPage,
} from './annotate.mjs';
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
      const session = await connectStagehandNative(config, options);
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

  function handle(operation, name) {
    return input => {
      const run = async () => {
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
  }, 'screenshot'));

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
    const url = page.url();
    assertAllowedPage(url, config.origins);
    const marker = randomUUID();
    await page.evaluate(browserTargetIdentity, { op: 'watch', marker });
    const snapshot = await page.snapshot({ includeIframes: true });
    const paths = [...new Set(Object.values(snapshot.xpathMap).map(targetXPath))];
    const identities = await page.evaluate(browserTargetIdentity, { paths, marker });
    if (page.url() !== url) throw new Error('SNAPSHOT_CHANGED: The page navigated while capturing targets. Take a fresh snapshot.');
    latest = { url, ids: snapshot.xpathMap, links: snapshot.urlMap, identities };
    return { url, formattedTree: formatPairedSnapshot(snapshot.formattedTree, full, snapshot.urlMap), ms: Math.round(performance.now() - t0) };
  }

  server.registerTool('run', {
    description: 'Navigate to an authorized URL, open an observed link by ID with follow, move browser history (back/forward/reload), or execute 1..10 atomic actions by ID (click, dblclick, right_click, hover, fill, type, press, select, scroll, drag). Every option returns a fresh snapshot.',
    inputSchema: {
      url: z.url({ protocol: /^https?$/ }).optional(),
      follow: z.string().max(60).optional().describe('ID of an observed link to open in this task tab for read-only navigation.'),
      history: z.enum(['back', 'forward', 'reload']).optional().describe('Navigate browser history: back, forward, or reload.'),
      actions: z.array(RefActionSchema).min(1).max(10).optional(),
    },
  }, handle(async (page, { url, follow, history, actions }) => {
    const t0 = performance.now();
    if ([url, follow, history, actions].filter(value => value !== undefined).length !== 1) {
      throw new Error('Provide exactly one of url, follow, history or actions.');
    }
    if (history !== undefined) {
      latest = undefined;
      if (history === 'back') await page.evaluate(() => window.history.back());
      else if (history === 'forward') await page.evaluate(() => window.history.forward());
      else await page.evaluate(() => window.location.reload());
      await new Promise(resolve => setTimeout(resolve, 450));
      assertAllowedPage(page.url(), config.origins);
      const snap = await takeSnapshot(page);
      toolTimings.push({ tool: 'run', mode: `history:${history}`, totalMs: Math.round(performance.now() - t0), snapshotMs: snap.ms, snapshotChars: snap.formattedTree.length });
      return text(`History ${history} -> ${page.url()}\n\n${snap.formattedTree}`);
    }
    if (follow !== undefined) {
      url = await resolvePairedLink(page, latest, normalizeSnapshotId(follow), config.origins);
      if (!url) throw new Error('That ID is not a current authorized page link. Read the current page or use the appropriate UI action.');
    }
    if (url) {
      if (new URL(url).username || new URL(url).password) throw new Error('URL credentials are not accepted.');
      assertAllowedPage(url, config.origins);
      latest = undefined;
      const previousUrl = page.url();
      await page.goto(url, { waitUntil: 'domcontentloaded', timeoutMs: 20_000 });
      const tNavigation = performance.now();
      if (follow !== undefined) await waitForPairedNavigation(page, previousUrl, true, config.origins, signal);
      const navigationWaitMs = Math.round(performance.now() - tNavigation);
      const snap = await takeSnapshot(page);
      toolTimings.push({ tool: 'run', mode: follow === undefined ? 'url' : 'follow', totalMs: Math.round(performance.now() - t0), snapshotMs: snap.ms, snapshotChars: snap.formattedTree.length, navigationWaitMs });
      return text(`Navigated to ${page.url()}\n\n${snap.formattedTree}`);
    }
    const startPageUrl = page.url();
    if (!latest || latest.url !== startPageUrl) {
      throw new Error('TARGET_IDENTITY_CHANGED (0 actions dispatched): Snapshot is missing or stale. Take a new snapshot.');
    }
    const resolvedXPaths = actions.map(action => {
      const id = normalizeSnapshotId(action.id);
      const xpath = Object.hasOwn(latest.ids, id) ? latest.ids[id] : undefined;
      if (!xpath) throw new Error(`TARGET_IDENTITY_CHANGED (0 actions dispatched): Snapshot ID "${action.id}" is missing or stale. Take a new snapshot.`);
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
      const target = page.deepLocator('xpath=' + xpath);
      const expectLink = action.op === 'click' && isPageLink(link, startPageUrl, config.origins)
        && Boolean(await readCurrentPageLink(page, xpath).catch(() => null));
      await showBrowserAction(page, target);
      const outcome = await guardedSnapshotAction(page, browserTargetIdentity, { xpath, ...(targetXpath !== undefined ? { targetXpath } : {}), expected: identity }, action,
        randomUUID(), selector => page.deepLocator(selector));
      if (outcome === 'stale' || outcome === 'partial') {
        const dispatched = executed + Number(outcome === 'partial');
        throw new Error(`TARGET_IDENTITY_CHANGED (${dispatched} actions dispatched): Snapshot ID "${action.id}" no longer matches its business target. Take a fresh snapshot.`);
      }
      if (outcome !== 'ok') throw new Error(`TARGET_UNAVAILABLE (${executed} actions dispatched): Target "${action.id}" is disabled, covered or unavailable. Take a fresh snapshot.`);
      executed += 1;
      const tNavigation = performance.now();
      const navigated = await waitForPairedNavigation(page, startPageUrl, expectLink, config.origins, signal);
      navigationWaitMs += Math.round(performance.now() - tNavigation);
      if (navigated) {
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
      snapshotChars: snap.formattedTree.length,
      navigationWaitMs,
    });
    const note = navigatedMidBatch ? ` (stopped early after navigation to ${page.url()})` : '';
    return text(`Executed ${executed}/${actions.length} action(s)${note}.\nURL: ${page.url()}\n\n${snap.formattedTree}`);
  }, 'run'));

  function finish(forceClose = false) {
    closing = true;
    return cleanup ??= (async () => {
      const session = await connection?.catch(() => undefined);
      return session ? session.finish(!forceClose && config.keepOpen) : { status: 'not-opened' };
    })();
  }
  async function bootstrap() {
    signal.throwIfAborted();
    const page = await ensureConnected();
    assertAllowedPage(page.url(), config.origins);
    const snap = await takeSnapshot(page);
    toolTimings.push({ tool: 'preflight_snapshot', totalMs: snap.ms, snapshotChars: snap.formattedTree.length });
    return { url: snap.url, formattedTree: snap.formattedTree };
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
