import { showBrowserAction } from './stagehand/facade/action-visual.js';
import { setTimeout as delay } from 'node:timers/promises';
import { currentViewport } from './mobile-device.mjs';
import { isAllowedPageUrl } from './session-routing.mjs';

// A tap during the end of a fling can be consumed as a scroll-stop gesture.
// Track the task tab, so a following call can wait before resolving its target.
const swipeFinished = new WeakMap();

export async function dispatchTouchAction(page, step, { signal, humanize, onDispatch, locate, showCursor = true } = {}) {
  signal?.throwIfAborted();
  const viewport = currentViewport(page);
  if (!viewport?.mobile || typeof page.sendCDP !== 'function') {
    throw new Error('TOUCH_ACTION_UNSUPPORTED: Enable mobile emulation on a CDP page first.');
  }
  const device = await page.evaluate(() => ({ points: navigator.maxTouchPoints, url: location.href }));
  if (!(device?.points > 0)) throw new Error('TOUCH_ACTION_UNSUPPORTED: This page has no active touchscreen.');
  if (!isAllowedPageUrl(device.url)) throw new Error('BATCH_ORIGIN_CHANGED: Expected an HTTP(S) page.');

  const swipe = step.op === 'swipe';
  if (!swipe && swipeFinished.has(page)) {
    const remaining = 320 - (performance.now() - swipeFinished.get(page));
    if (remaining > 0) await delay(remaining, undefined, { signal });
  }
  const from = swipe ? step.from : locate ? await locate() : { x: step.x, y: step.y };
  for (const point of swipe ? [from, step.to] : [from]) {
    if (!(Number.isFinite(point.x) && Number.isFinite(point.y)
        && point.x >= 0 && point.y >= 0 && point.x < viewport.width && point.y < viewport.height)) {
      throw new Error('TOUCH_OUT_OF_VIEWPORT: Use CSS pixels inside the mobile viewport.');
    }
  }
  const send = (type, point) => page.sendCDP('Input.dispatchTouchEvent', {
    type, touchPoints: point ? [{ x: point.x, y: point.y, id: 0 }] : [],
  });
  const natural = humanize?.config?.enabled;
  const durationMs = step.durationMs ?? 300;
  if (showCursor) {
    await showBrowserAction(page, from, swipe ? 'drag' : 'click', null, { phase: 'feedback' });
  }
  signal?.throwIfAborted();
  onDispatch?.();
  try {
    await send('touchStart', from);
    if (swipe) {
      // Compensate for CDP round trips instead of sleeping a full frame after each acknowledgement.
      const start = performance.now();
      const count = Math.min(60, Math.ceil(durationMs / 20));
      for (let i = 1; i <= count; i++) {
        // Avoid replaying stale frames on throttled tabs. Always keep at least three samples.
        if (i > 1 && count > 3) i = Math.min(i === 2 ? count - 1 : count, Math.max(i, Math.floor((performance.now() - start) * count / durationMs)));
        const t = i / count;
        const wait = durationMs * t - (performance.now() - start);
        if (wait > 0) await delay(wait, undefined, { signal });
        signal?.throwIfAborted();
        const ratio = natural ? t * t * (3 - 2 * t) : t;
        await send('touchMove', {
          x: from.x + (step.to.x - from.x) * ratio,
          y: from.y + (step.to.y - from.y) * ratio,
        });
      }
    } else if (natural) {
      await delay(55 + Math.random() * 45, undefined, { signal });
    }
    signal?.throwIfAborted();
    await send('touchEnd');
    if (swipe) {
      swipeFinished.set(page, performance.now());
      if (showCursor) await showBrowserAction(page, step.to, 'move', null, { phase: 'move' });
    }
  } catch (error) {
    try { await send('touchCancel'); } catch { /* The control guard also cancels held input on takeover. */ }
    throw error;
  }
  if (natural) await humanize.postActionPause();
  return { ok: true, op: step.op, ...(swipe ? { from, to: step.to, durationMs } : from) };
}
