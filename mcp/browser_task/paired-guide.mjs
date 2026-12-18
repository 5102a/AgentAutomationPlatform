import { z } from 'zod';
import {
  GUIDE_CONTAINER_ID,
  GUIDE_STYLE_THEME,
  clearGuideInPage,
  renderGuideInPage,
  waitForUserActionInPage,
} from './guide-overlay.mjs';
import { normalizeSnapshotId } from './stagehand/facade/contract.js';
import { targetXPath } from './stagehand/facade/target-identity.js';
import { resolveXPathGeometryInPage } from './safe-scroll.mjs';

export async function narratePairedAction(page, xpath, action, stepSeq) {
  const rect = await page.evaluate(resolveXPathGeometryInPage, { xpath, mode: 'rect' }).catch(() => null);
  if (!rect) {
    await page.evaluate(clearGuideInPage, GUIDE_CONTAINER_ID).catch(() => {});
    return;
  }
  const stepTitle = action.op;
  await page.evaluate(renderGuideInPage, {
    containerId: GUIDE_CONTAINER_ID,
    themes: GUIDE_STYLE_THEME,
    narrate: true,
    markers: [{ xpath, box: rect, step: String(stepSeq), title: stepTitle, style: 'action' }],
    banner: `步骤 ${stepSeq} · ${stepTitle}`,
    interactiveNext: false,
  }).catch(() => {});
}

export function registerPairedGuideTool({
  server,
  handle,
  getLatest,
  takeSnapshot,
  savePng,
  recording,
  toolTimings,
  text,
}) {
  server.registerTool('guide', {
    description: 'Render live click-through onboarding highlight boxes and step cards directly inside the current tab. Use action="show" with optional capture:true to return placed coordinates and a lossless PNG screenshot; use action="step" in copilot mode to highlight the target for the human, wait until the human acts or clicks Next, then clear and return a fresh snapshot.',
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
      capture: z.boolean().optional().describe('When action="show", optionally save a lossless PNG screenshot with the guide overlay rendered.'),
      waitMode: z.enum(['auto', 'manual', 'none']).optional().describe('auto (default in step): advance on user click/DOM/URL change or Next button; manual: Next button only; none: show without waiting.'),
      timeoutMs: z.number().int().min(1000).max(60000).optional(),
    },
  }, handle(async (page, { action, markers = [], banner, capture = false, waitMode, timeoutMs = 30000 }) => {
    const t0 = performance.now();
    if (action === 'clear') {
      await page.evaluate(clearGuideInPage, GUIDE_CONTAINER_ID).catch(() => {});
      toolTimings.push({ tool: 'guide', action: 'clear', totalMs: Math.round(performance.now() - t0) });
      return text(JSON.stringify({ cleared: true }));
    }
    const latest = getLatest();
    const resolved = [];
    for (const m of markers) {
      let box = m.box;
      let xpath;
      if (!box && m.id && latest?.ids) {
        const nid = normalizeSnapshotId(m.id);
        const xp = Object.hasOwn(latest.ids, nid) ? targetXPath(latest.ids[nid]) : null;
        if (xp) {
          xpath = xp;
          box = await page.evaluate(resolveXPathGeometryInPage, { xpath: xp, mode: 'rect' }).catch(() => null);
        }
      }
      resolved.push({
        ...(m.selector ? { selector: m.selector } : {}),
        ...(box ? { box } : {}),
        ...(xpath ? { xpath } : {}),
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
      banner: banner || (interactiveNext ? '完成操作后可点击「已完成，下一步」' : ''),
      interactiveNext,
    });
    if (recording.isActive()) {
      await new Promise(r => setTimeout(r, 80));
      await recording.captureKeyframe(page, 'guide', { action, count: rendered?.count ?? 0 });
    }
    if (action === 'show' || waitMode === 'none') {
      let screenshotPath = null;
      if (capture && typeof savePng === 'function') {
        const saved = await savePng(page, 'guide', (rendered?.placed ?? []).map((p, idx) => ({
          index: idx + 1,
          severity: p.style === 'warning' ? 'warning' : p.style === 'ok' ? 'ok' : 'info',
          label: p.title || p.step || `Step ${idx + 1}`,
          rect: p.rect,
        }))).catch(() => null);
        screenshotPath = saved?.filePath ?? null;
      }
      toolTimings.push({ tool: 'guide', action, count: rendered.count, totalMs: Math.round(performance.now() - t0) });
      return text(JSON.stringify({
        action,
        count: rendered.count,
        placed: rendered.placed ?? [],
        ...(banner ? { banner } : {}),
        ...(screenshotPath ? { screenshotPath } : {}),
      }));
    }
    // Keep each in-page evaluate short so extension transport never times out a long human wait.
    const totalWaitMs = Math.max(500, Math.min(60_000, timeoutMs));
    const waitDeadline = Date.now() + totalWaitMs;
    let waited = { reason: 'timeout', url: page.url() };
    try {
      while (Date.now() < waitDeadline) {
        const slice = Math.max(500, Math.min(8_000, waitDeadline - Date.now()));
        waited = await page.evaluate(waitForUserActionInPage, {
          containerId: GUIDE_CONTAINER_ID,
          waitMode: waitMode || 'auto',
          timeoutMs: slice,
        });
        if (waited.reason !== 'timeout') break;
      }
    } finally {
      await page.evaluate(clearGuideInPage, GUIDE_CONTAINER_ID).catch(() => {});
    }
    const snap = await takeSnapshot(page);
    toolTimings.push({ tool: 'guide', action: 'step', advanceReason: waited.reason, totalMs: Math.round(performance.now() - t0) });
    const status = waited.reason === 'timeout' ? 'timed out' : 'advanced';
    return text(`Guide step ${status} (${waited.reason}).\nURL: ${snap.url}\n\n${snap.formattedTree}`);
  }, 'guide'));
}
