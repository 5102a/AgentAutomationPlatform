import { showBrowserAction } from './stagehand/facade/action-visual.js';
import { setTimeout as delay } from 'node:timers/promises';

const BUTTON_MASK = {
  left: 1,
  right: 2,
  middle: 4,
};

export function isCoordinatePointerOp(op) {
  return op === 'pointer_click' || op === 'pointer_drag' || op === 'pointer_wheel';
}

/**
 * 经 CDP Input.dispatchMouseEvent 派发真实坐标级鼠标点击、拖拽或滚轮事件，
 * 专为 Canvas / SVG / 流程图连线 / 表格列宽调整 / 富文本划词等弱 DOM 交互场景设计。
 */
export async function dispatchPointerAction(page, action, { signal, humanize, showCursor = true } = {}) {
  if (typeof page?.sendCDP !== 'function') {
    throw new Error(`POINTER_ACTION_UNSUPPORTED: "${action?.op}" requires CDP sendCDP support.`);
  }
  const send = (type, params) => page.sendCDP('Input.dispatchMouseEvent', { type, ...params });

  const feedback = async (x, y, op, phase, button) => {
    if (showCursor) await showBrowserAction(page, { x, y }, op, null, { phase, button, showActionHud: false });
  };

  if (action.op === 'pointer_click') {
    const x = Math.round(Number(action.x));
    const y = Math.round(Number(action.y));
    if (typeof page.evaluate === 'function') {
      const vp = await page.evaluate(() => ({ w: window.innerWidth || 0, h: window.innerHeight || 0 })).catch(() => null);
      if (vp && vp.w > 0 && vp.h > 0 && (x < 0 || y < 0 || x > vp.w || y > vp.h)) {
        throw new Error(`POINTER_OUT_OF_VIEWPORT: pointer_click (${x}, ${y}) is outside current viewport (${vp.w}x${vp.h}). Scroll the target into view first or use click({ id }) / batch({ selector }).`);
      }
    }
    const button = action.button || 'left';
    const buttons = BUTTON_MASK[button] ?? 1;
    const clickCount = Math.max(1, Math.min(3, Number(action.clickCount) || 1));
    if (humanize?.config?.enabled) {
      const visualOp = button === 'right' ? 'right_click' : clickCount >= 2 ? 'dblclick' : 'click';
      await humanize.clickAt(x, y, { op: visualOp, button, clickCount });
      await humanize.postActionPause();
      return { op: 'pointer_click', x, y, button, clickCount };
    }
    await send('mouseMoved', { x, y, button: 'none', buttons: 0 });
    for (let c = 1; c <= clickCount; c += 1) {
      signal?.throwIfAborted();
      await feedback(x, y, 'click', 'down', button);
      try {
        signal?.throwIfAborted();
        await send('mousePressed', { x, y, button, buttons, clickCount: c });
        await delay(20, undefined, { signal }).catch(() => {});
        await send('mouseReleased', { x, y, button, buttons: 0, clickCount: c });
      } finally {
        await feedback(x, y, 'click', 'up', button);
      }
      if (c < clickCount) await delay(35, undefined, { signal }).catch(() => {});
    }
    return { op: 'pointer_click', x, y, button, clickCount };
  }

  if (action.op === 'pointer_drag') {
    const fromX = Math.round(Number(action.fromX));
    const fromY = Math.round(Number(action.fromY));
    const toX = Math.round(Number(action.toX));
    const toY = Math.round(Number(action.toY));
    const button = action.button || 'left';
    const buttons = BUTTON_MASK[button] ?? 1;
    const steps = Math.max(2, Math.min(40, Number(action.steps) || 10));
    if (humanize?.config?.enabled) {
      await humanize.dragPath({ x: fromX, y: fromY }, { x: toX, y: toY }, {
        button,
        ...(action.steps !== undefined ? { steps } : {}),
      });
      await humanize.postActionPause();
      return { op: 'pointer_drag', fromX, fromY, toX, toY, steps, button };
    }

    await send('mouseMoved', { x: fromX, y: fromY, button: 'none', buttons: 0 });
    await feedback(fromX, fromY, 'drag', 'down', button);
    let lastX = fromX;
    let lastY = fromY;
    let pressed = false;
    try {
      signal?.throwIfAborted();
      await send('mousePressed', { x: fromX, y: fromY, button, buttons, clickCount: 1 });
      pressed = true;
      await delay(20, undefined, { signal }).catch(() => {});
      for (let s = 1; s <= steps; s += 1) {
        signal?.throwIfAborted();
        const ratio = s / steps;
        const cx = Math.round(fromX + (toX - fromX) * ratio);
        const cy = Math.round(fromY + (toY - fromY) * ratio);
        await send('mouseMoved', { x: cx, y: cy, button, buttons });
        lastX = cx;
        lastY = cy;
        await delay(14, undefined, { signal }).catch(() => {});
      }
      await delay(20, undefined, { signal }).catch(() => {});
      await send('mouseReleased', { x: toX, y: toY, button, buttons: 0, clickCount: 1 });
      pressed = false;
    } finally {
      if (pressed) {
        await send('mouseReleased', { x: lastX, y: lastY, button, buttons: 0, clickCount: 1 }).catch(() => {});
      }
      await feedback(lastX, lastY, 'drag', 'up', button);
    }
    return { op: 'pointer_drag', fromX, fromY, toX, toY, steps, button };
  }

  if (action.op === 'pointer_wheel') {
    const x = Math.round(Number(action.x));
    const y = Math.round(Number(action.y));
    const deltaX = Math.round(Number(action.deltaX ?? 0));
    const deltaY = Math.round(Number(action.deltaY ?? 0));
    if (humanize?.config?.enabled) {
      await humanize.wheelAt(x, y, deltaX, deltaY);
      await humanize.postActionPause(0.7);
      return { op: 'pointer_wheel', x, y, deltaX, deltaY };
    }
    await send('mouseMoved', { x, y, button: 'none', buttons: 0 });
    await feedback(x, y, 'scroll', 'move');
    signal?.throwIfAborted();
    await send('mouseWheel', { x, y, deltaX, deltaY });
    return { op: 'pointer_wheel', x, y, deltaX, deltaY };
  }

  throw new Error(`Unsupported coordinate pointer op: ${action?.op}`);
}
