import { pageControl } from './control.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import {
  moveVirtualCursor,
  triggerVirtualCursorPress,
  updateActionHud,
} from './stagehand/facade/action-visual.js';

const BUTTON_MASK = {
  left: 1,
  right: 2,
  middle: 4,
};

export const HUMANIZE_PRESETS = Object.freeze({
  demo: Object.freeze({
    moveMinMs: 220,
    moveMaxMs: 560,
    preClickPauseMs: [70, 130],
    pressHoldMs: [55, 105],
    dblClickGapMs: [80, 125],
    postActionPauseMs: [150, 260],
    typingCharMs: [45, 95],
    punctuationExtraMs: [35, 75],
    maxTypingTotalMs: 3200,
    scrollDurationMs: [280, 480],
    dragDurationMs: [340, 640],
    curveArcRatio: 0.16,
    overshootPx: 4,
    jitterPx: 1.2,
  }),
  natural: Object.freeze({
    moveMinMs: 150,
    moveMaxMs: 400,
    preClickPauseMs: [45, 95],
    pressHoldMs: [40, 80],
    dblClickGapMs: [65, 105],
    postActionPauseMs: [80, 160],
    typingCharMs: [32, 75],
    punctuationExtraMs: [25, 55],
    maxTypingTotalMs: 2400,
    scrollDurationMs: [200, 360],
    dragDurationMs: [260, 480],
    curveArcRatio: 0.13,
    overshootPx: 3,
    jitterPx: 1.0,
  }),
  slow: Object.freeze({
    moveMinMs: 360,
    moveMaxMs: 780,
    preClickPauseMs: [120, 210],
    pressHoldMs: [80, 140],
    dblClickGapMs: [100, 150],
    postActionPauseMs: [260, 420],
    typingCharMs: [70, 135],
    punctuationExtraMs: [55, 100],
    maxTypingTotalMs: 4500,
    scrollDurationMs: [380, 620],
    dragDurationMs: [460, 820],
    curveArcRatio: 0.18,
    overshootPx: 5,
    jitterPx: 1.4,
  }),
});

function createPrng(seed) {
  if (!Number.isFinite(seed)) return () => Math.random();
  let state = (Math.floor(seed) >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3);
}

function randRange(min, max, rand) {
  return min + (max - min) * rand();
}

/**
 * 规范化可选拟人演示参数：
 * - false / null / undefined / { enabled: false } / "off" -> null（完全关闭，零开销）
 * - true -> 默认 "demo" 预设
 * - "demo" | "natural" | "slow" 或详细对象 -> 合并默认预设并做合法性校验
 */
export function normalizeHumanize(input) {
  if (!input || input === false || input === 'off') return null;
  if (input === true) {
    return {
      enabled: true,
      preset: 'demo',
      cursor: true,
      typing: true,
      scrolling: true,
      pacing: true,
      speed: 1,
      ...HUMANIZE_PRESETS.demo,
    };
  }
  if (typeof input === 'string') {
    const key = input.trim().toLowerCase();
    if (key === 'off' || key === 'false') return null;
    if (!Object.hasOwn(HUMANIZE_PRESETS, key)) {
      throw new Error(`Invalid humanize preset "${input}". Expected "demo", "natural", "slow", or "off".`);
    }
    return {
      enabled: true,
      preset: key,
      cursor: true,
      typing: true,
      scrolling: true,
      pacing: true,
      speed: 1,
      ...HUMANIZE_PRESETS[key],
    };
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('humanize must be a boolean, preset string ("demo"|"natural"|"slow"|"off"), or configuration object.');
  }
  if (input.enabled === false) return null;
  const rawPreset = input.preset === undefined ? 'demo' : String(input.preset).trim().toLowerCase();
  if (rawPreset === 'off') return null;
  if (!Object.hasOwn(HUMANIZE_PRESETS, rawPreset)) {
    throw new Error(`Invalid humanize.preset "${input.preset}". Expected "demo", "natural", "slow", or "off".`);
  }
  const speed = input.speed === undefined ? 1 : Number(input.speed);
  if (!Number.isFinite(speed) || speed < 0.25 || speed > 4) {
    throw new Error('humanize.speed must be a finite number between 0.25 and 4.');
  }
  const seed = input.seed === undefined ? undefined : Number(input.seed);
  if (seed !== undefined && !Number.isFinite(seed)) {
    throw new Error('humanize.seed must be a finite number.');
  }
  const base = HUMANIZE_PRESETS[rawPreset];
  return {
    enabled: true,
    preset: rawPreset,
    cursor: input.cursor !== false,
    typing: input.typing !== false,
    scrolling: input.scrolling !== false,
    pacing: input.pacing !== false,
    speed,
    ...(seed !== undefined ? { seed } : {}),
    ...base,
  };
}

/**
 * 生成三次贝塞尔曲线 + Fitts's Law 缓入缓出 + 轻微自然弧度与可选过冲回正的鼠标路径。
 * 保证最终点严格落在 (Math.round(to.x), Math.round(to.y))，绝不偏移目标点击点。
 */
export function generateHumanMousePath(from, to, config = HUMANIZE_PRESETS.demo, options = {}) {
  const rand = options.rand ?? createPrng(config?.seed);
  const speed = Math.max(0.25, Number(options.speed ?? config?.speed ?? 1));
  const timeScale = Math.max(0.05, Number(options.timeScale ?? 1));
  const sx = Number(from?.x ?? 0);
  const sy = Number(from?.y ?? 0);
  const tx = Number(to?.x ?? 0);
  const ty = Number(to?.y ?? 0);
  const finalX = Math.round(tx);
  const finalY = Math.round(ty);
  const dx = tx - sx;
  const dy = ty - sy;
  const dist = Math.hypot(dx, dy);

  if (!Number.isFinite(dist) || dist < 2) {
    return [{ x: finalX, y: finalY, delayMs: 0 }];
  }

  const moveMinMs = Number(options.minMs ?? config?.moveMinMs ?? 200);
  const moveMaxMs = Number(options.maxMs ?? config?.moveMaxMs ?? 560);
  const rawTotalMs = clamp(moveMinMs + Math.log2(1 + dist / 40) * 85, moveMinMs, moveMaxMs);
  const totalMs = Math.max(30, Math.round((rawTotalMs / speed) * timeScale));

  const requestedSteps = Number(options.steps);
  const autoSteps = clamp(Math.round(totalMs / 18), Math.min(4, Math.max(2, Math.ceil(dist / 6))), 32);
  const mainSteps = Number.isInteger(requestedSteps) && requestedSteps >= 2
    ? clamp(requestedSteps, 2, 48)
    : autoSteps;

  const arcRatio = Number(options.curveArcRatio ?? config?.curveArcRatio ?? 0.16);
  const jitterPx = Number(options.jitterPx ?? config?.jitterPx ?? 1.2);
  const overshootPx = options.allowOvershoot === false ? 0 : Number(config?.overshootPx ?? 4);
  const shouldOvershoot = overshootPx > 0 && dist >= 140 && mainSteps >= 8 && timeScale >= 0.5;

  const ux = dx / dist;
  const uy = dy / dist;
  // 垂直于连线的单位法向量
  const nx = -uy;
  const ny = ux;
  const sign = rand() < 0.5 ? -1 : 1;
  const arcAmp = Math.min(96, dist * arcRatio * (0.45 + 0.55 * rand())) * sign;

  // 若启用长距离轻微过冲，主曲线落向目标后方 2..overshootPx 处，再用 2 步柔和回正
  const overDist = shouldOvershoot ? randRange(Math.min(2, overshootPx), overshootPx, rand) : 0;
  const peakX = tx + ux * overDist + nx * (overDist * 0.25 * sign);
  const peakY = ty + uy * overDist + ny * (overDist * 0.25 * sign);

  const c1x = sx + dx * randRange(0.22, 0.36, rand) + nx * arcAmp * randRange(0.65, 1.15, rand);
  const c1y = sy + dy * randRange(0.22, 0.36, rand) + ny * arcAmp * randRange(0.65, 1.15, rand);
  const c2x = sx + dx * randRange(0.64, 0.80, rand) + nx * arcAmp * randRange(0.35, 0.85, rand);
  const c2y = sy + dy * randRange(0.64, 0.80, rand) + ny * arcAmp * randRange(0.35, 0.85, rand);

  const vpW = Number(options.viewport?.w || options.viewport?.width || 0);
  const vpH = Number(options.viewport?.h || options.viewport?.height || 0);
  const clampPoint = (px, py) => ({
    x: vpW > 2 ? clamp(Math.round(px), 1, vpW - 1) : Math.round(px),
    y: vpH > 2 ? clamp(Math.round(py), 1, vpH - 1) : Math.round(py),
  });

  const settleSteps = shouldOvershoot ? 2 : 0;
  const totalSteps = mainSteps + settleSteps;
  const baseStepDelay = totalMs / totalSteps;
  const points = [];

  for (let i = 1; i <= mainSteps; i += 1) {
    const u = i / mainSteps;
    const t = easeInOutCubic(u);
    const omt = 1 - t;
    const bx = omt * omt * omt * sx
      + 3 * omt * omt * t * c1x
      + 3 * omt * t * t * c2x
      + t * t * t * peakX;
    const by = omt * omt * omt * sy
      + 3 * omt * omt * t * c1y
      + 3 * omt * t * t * c2y
      + t * t * t * peakY;
    const isEnd = !shouldOvershoot && i === mainSteps;
    if (isEnd) {
      points.push({ x: finalX, y: finalY, delayMs: Math.max(8, Math.round(baseStepDelay)) });
    } else {
      const envelope = Math.sin(Math.PI * u);
      const jx = (rand() * 2 - 1) * jitterPx * envelope;
      const jy = (rand() * 2 - 1) * jitterPx * envelope;
      const pt = clampPoint(bx + jx, by + jy);
      const stepDelay = Math.max(8, Math.round(baseStepDelay * randRange(0.82, 1.18, rand)));
      points.push({ x: pt.x, y: pt.y, delayMs: stepDelay });
    }
  }

  if (shouldOvershoot) {
    const mid = clampPoint((peakX + tx) / 2, (peakY + ty) / 2);
    points.push({ x: mid.x, y: mid.y, delayMs: Math.max(10, Math.round(baseStepDelay * 1.05)) });
    points.push({ x: finalX, y: finalY, delayMs: Math.max(10, Math.round(baseStepDelay * 1.15)) });
  }

  return points;
}

/**
 * 为待输入文本生成带自然停顿和总时长封顶的逐字/分片输入计划。
 * 使用 Array.from 完整保留 Unicode 码点与中文/Emoji，避免拆断代理对。
 */
export function generateTypingPlan(text, config = HUMANIZE_PRESETS.demo, options = {}) {
  const chars = Array.from(String(text ?? ''));
  if (chars.length === 0) return [];
  const rand = options.rand ?? createPrng(config?.seed);
  const speed = Math.max(0.25, Number(options.speed ?? config?.speed ?? 1));
  const timeScale = Math.max(0.05, Number(options.timeScale ?? 1));
  const [minChar, maxChar] = config?.typingCharMs ?? [45, 95];
  const [minPunct, maxPunct] = config?.punctuationExtraMs ?? [35, 75];
  const maxTotalMs = Math.max(400, Math.round(((config?.maxTypingTotalMs ?? 3200) / speed) * timeScale));

  // 超长文本：前 24 个字符逐字自然敲击，后续按 2..4 字符短块流入，兼顾视觉流畅与总耗时可控
  const chunks = [];
  if (chars.length <= 72) {
    for (const ch of chars) chunks.push(ch);
  } else {
    const leadCount = 24;
    for (let i = 0; i < leadCount; i += 1) chunks.push(chars[i]);
    const chunkSize = chars.length > 180 ? 4 : 2;
    for (let i = leadCount; i < chars.length; i += chunkSize) {
      chunks.push(chars.slice(i, i + chunkSize).join(''));
    }
  }

  const rawPlan = chunks.map((chunk, idx) => {
    const lastCh = chunk[chunk.length - 1] || '';
    const isPunct = /[\s,.;:!?，。；：！？、\n\r]/.test(lastCh);
    const base = randRange(minChar, maxChar, rand);
    const extra = isPunct ? randRange(minPunct, maxPunct, rand) : 0;
    const rawMs = ((base + extra) / speed) * timeScale;
    return {
      chunk,
      delayMs: idx === chunks.length - 1 ? 0 : Math.max(12, Math.round(rawMs)),
    };
  });

  const sumMs = rawPlan.reduce((acc, item) => acc + item.delayMs, 0);
  if (sumMs > maxTotalMs && sumMs > 0) {
    const ratio = maxTotalMs / sumMs;
    for (let i = 0; i < rawPlan.length - 1; i += 1) {
      rawPlan[i].delayMs = Math.max(8, Math.round(rawPlan[i].delayMs * ratio));
    }
  }
  return rawPlan;
}

/**
 * 将一次滚动位移拆分为 easeOutCubic 衰减的多帧增量，且各帧之和严格等于目标位移。
 */
export function generateSmoothScrollSteps(deltaX, deltaY, config = HUMANIZE_PRESETS.demo, options = {}) {
  const tx = Math.round(Number(deltaX) || 0);
  const ty = Math.round(Number(deltaY) || 0);
  const mag = Math.hypot(tx, ty);
  if (mag === 0) return [];
  const rand = options.rand ?? createPrng(config?.seed);
  const speed = Math.max(0.25, Number(options.speed ?? config?.speed ?? 1));
  const timeScale = Math.max(0.05, Number(options.timeScale ?? 1));
  const [minDur, maxDur] = config?.scrollDurationMs ?? [280, 480];
  const rawDur = clamp(minDur + Math.log2(1 + mag / 120) * 75, minDur, maxDur);
  const totalMs = Math.max(60, Math.round((rawDur / speed) * timeScale));
  const steps = clamp(Math.round(totalMs / 24), 5, 18);
  const baseDelay = Math.max(12, Math.round(totalMs / steps));

  const out = [];
  let accX = 0;
  let accY = 0;
  for (let i = 1; i <= steps; i += 1) {
    const eased = i === steps ? 1 : easeOutCubic(i / steps);
    const nextX = i === steps ? tx : Math.round(tx * eased);
    const nextY = i === steps ? ty : Math.round(ty * eased);
    const stepDx = nextX - accX;
    const stepDy = nextY - accY;
    accX = nextX;
    accY = nextY;
    out.push({
      dx: stepDx,
      dy: stepDy,
      delayMs: i === steps ? 0 : Math.max(12, Math.round(baseDelay * randRange(0.85, 1.15, rand))),
    });
  }
  return out;
}

/**
 * 在页面上下文内按分段缓动平滑滚动（支持窗口与目标滚动容器，并保持 overflow:hidden 祖先锁保护）。
 * 供 page.evaluate 序列化执行。
 */
export async function smoothScrollInPage({ xpath, selector, frame, deltaX = 0, deltaY = 0, steps = [], controlId }) {
  const nextAncestor = node => {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    try {
      const root = node.getRootNode?.();
      if (root && root.nodeType === 11 && root.host) return root.host;
    } catch {}
    return null;
  };
  const captureHiddenGuards = (node, doc, win) => {
    const guards = [];
    const seen = new Set();
    const record = cur => {
      if (!cur || cur.nodeType !== 1 || seen.has(cur) || typeof win.getComputedStyle !== 'function') return;
      seen.add(cur);
      let cs = null;
      try { cs = win.getComputedStyle(cur); } catch {}
      if (!cs) return;
      let lockX = cs.overflowX === 'hidden';
      let lockY = cs.overflowY === 'hidden';
      if (cur === doc.scrollingElement && doc.body && cur !== doc.body) {
        try {
          const bcs = win.getComputedStyle(doc.body);
          if (cs.overflowX === 'visible' && bcs?.overflowX === 'hidden') lockX = true;
          if (cs.overflowY === 'visible' && bcs?.overflowY === 'hidden') lockY = true;
        } catch {}
      }
      if (lockX || lockY) {
        guards.push({ node: cur, lockX, lockY, left: Number(cur.scrollLeft) || 0, top: Number(cur.scrollTop) || 0 });
      }
    };
    let cur = node ? nextAncestor(node) : null;
    while (cur) { record(cur); cur = nextAncestor(cur); }
    if (doc.scrollingElement) record(doc.scrollingElement);
    if (doc.documentElement) record(doc.documentElement);
    if (doc.body) record(doc.body);
    return guards;
  };
  const restoreHiddenGuards = guards => {
    for (const g of guards) {
      try {
        if (g.lockX && (Number(g.node.scrollLeft) || 0) !== g.left) g.node.scrollLeft = g.left;
        if (g.lockY && (Number(g.node.scrollTop) || 0) !== g.top) g.node.scrollTop = g.top;
      } catch {}
    }
  };
  const evalXPath = (doc, rawPath) => {
    if (!doc || !rawPath) return null;
    const evalStep = (root, seg) => {
      if (!root || !seg) return null;
      const d = root.nodeType === 9 ? root : (root.ownerDocument || doc);
      const expr = root.nodeType === 9 ? seg : (seg.startsWith('/') ? '.' + seg : './' + seg);
      try {
        const n = d.evaluate(expr, root, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
        if (n) return n;
      } catch {}
      return null;
    };
    const iframeMatch = /^(.*?\/iframe(?:\[\d+\])?)(\/html(?:\[\d+\])?\/.*)$/i.exec(rawPath);
    if (iframeMatch) {
      const f = evalXPath(doc, iframeMatch[1]);
      let childDoc = null;
      try { childDoc = f?.contentDocument ?? null; } catch {}
      return childDoc ? evalXPath(childDoc, iframeMatch[2]) : null;
    }
    const shadowIdx = rawPath.indexOf('//', 1);
    if (shadowIdx === -1) return evalStep(doc, rawPath);
    const segs = [rawPath.slice(0, shadowIdx), ...rawPath.slice(shadowIdx + 2).split('//')];
    let cur = evalStep(doc, segs[0]);
    for (let i = 1; i < segs.length && cur; i += 1) {
      const host = cur.nodeType === 3 ? cur.parentElement : cur;
      if (!host?.shadowRoot) return null;
      cur = evalStep(host.shadowRoot, segs[i]);
    }
    return cur;
  };
  const queryDeepOne = (root, sel) => {
    if (!root || !sel) return null;
    const parts = String(sel).split(/\s*>>>\s*/).map(s => s.trim()).filter(Boolean);
    if (!parts.length) return null;
    let curRoots = [root];
    for (let i = 0; i < parts.length; i += 1) {
      const next = [];
      for (const r of curRoots) {
        let matches = [];
        try { matches = Array.from(r.querySelectorAll(parts[i])); } catch { return null; }
        for (const el of matches) {
          if (i === parts.length - 1) return el;
          if (el.shadowRoot) next.push(el.shadowRoot);
        }
      }
      curRoots = next;
      if (!curRoots.length) return null;
    }
    return null;
  };

  let targetDoc = document;
  let targetWin = window;
  if (frame) {
    const fEl = queryDeepOne(document, frame);
    if (fEl?.contentDocument) {
      targetDoc = fEl.contentDocument;
      targetWin = fEl.contentWindow || window;
    }
  }
  let el = null;
  if (xpath) {
    const raw = evalXPath(targetDoc, xpath);
    el = raw?.nodeType === 3 ? raw.parentElement : raw;
  } else if (selector) {
    el = queryDeepOne(targetDoc, selector);
  }
  if (el) {
    targetDoc = el.ownerDocument || targetDoc;
    targetWin = targetDoc.defaultView || targetWin;
  }

  let scroller = null;
  if (el && el.nodeType === 1) {
    const isScrollable = node => {
      if (!node || node === targetDoc.body || node === targetDoc.documentElement) return false;
      let cs = null;
      try { cs = targetWin.getComputedStyle(node); } catch {}
      if (!cs) return false;
      const canY = /(auto|scroll|overlay)/.test(cs.overflowY) && node.scrollHeight > node.clientHeight + 1;
      const canX = /(auto|scroll|overlay)/.test(cs.overflowX) && node.scrollWidth > node.clientWidth + 1;
      return (deltaY !== 0 && canY) || (deltaX !== 0 && canX) || (canY || canX);
    };
    let cur = el;
    while (cur && !isScrollable(cur)) cur = nextAncestor(cur);
    if (!cur) {
      try {
        const nested = Array.from(el.querySelectorAll('*')).filter(isScrollable);
        if (nested.length === 1) cur = nested[0];
      } catch {}
    }
    scroller = cur;
  }

  const guards = captureHiddenGuards(scroller || el, targetDoc, targetWin);
  const runSteps = Array.isArray(steps) && steps.length > 0 ? steps : [{ dx: deltaX, dy: deltaY, delayMs: 0 }];
  try {
    for (const s of runSteps) {
      if (controlId && window[controlId]?.interrupted()) throw new Error('BROWSER_CONTROL_TAKEOVER');
      if (scroller) {
        const bTop = scroller.scrollTop;
        const bLeft = scroller.scrollLeft;
        scroller.scrollBy({ left: s.dx, top: s.dy, behavior: 'instant' });
        if (scroller.scrollTop !== bTop || scroller.scrollLeft !== bLeft) {
          scroller.dispatchEvent(new targetWin.Event('scroll', { bubbles: false }));
        }
      } else {
        targetWin.scrollBy({ left: s.dx, top: s.dy, behavior: 'instant' });
      }
      if (s.delayMs > 0) {
        await new Promise(resolve => {
          let settled = false;
          let timerDone = false;
          let rafDone = typeof targetWin.requestAnimationFrame !== 'function';
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(minTimer);
            clearTimeout(maxTimer);
            resolve();
          };
          const minTimer = setTimeout(() => {
            timerDone = true;
            if (rafDone) finish();
          }, s.delayMs);
          // 显式挂一次 requestAnimationFrame 促使 Chromium 后台标签页逐帧提交滚动渲染与 scroll 事件；
          // 同时用 maxTimer 封顶，避免未录屏的纯后台标签页因 rAF 限频导致滚屏过慢。
          const maxTimer = setTimeout(finish, Math.max(s.delayMs + 28, 48));
          if (!rafDone) {
            targetWin.requestAnimationFrame(() => {
              rafDone = true;
              if (timerDone) finish();
            });
          }
        });
      }
    }
  } finally {
    restoreHiddenGuards(guards);
  }
  return { ok: true, usedContainer: Boolean(scroller) };
}

/**
 * 若目标元素（XPath 或 CSS 选择器）不在视口内，先计算安全滚动偏移并平滑滚动进入视口中心，
 * 返回滚入后的最新视口中心点（自动累加同源 iframe 偏移）。
 */
export function inspectTargetViewportDeltaInPage({ xpath, selector, frame }) {
  const evalXPath = (doc, rawPath) => {
    if (!doc || !rawPath) return null;
    const evalStep = (root, seg) => {
      if (!root || !seg) return null;
      const d = root.nodeType === 9 ? root : (root.ownerDocument || doc);
      const expr = root.nodeType === 9 ? seg : (seg.startsWith('/') ? '.' + seg : './' + seg);
      try {
        const n = d.evaluate(expr, root, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
        if (n) return n;
      } catch {}
      let cur = root;
      for (const part of seg.replace(/^\/+/, '').split('/').filter(Boolean)) {
        if (part.startsWith('text()')) return cur;
        const m = /^([a-zA-Z0-9_:-]+)(?:\[(\d+)\])?$/.exec(part);
        if (!m) return null;
        const tag = m[1].toLowerCase();
        const idx = m[2] ? Number(m[2]) - 1 : 0;
        const children = Array.from(cur.children ?? []).filter(c => String(c.tagName || '').toLowerCase() === tag);
        cur = children[idx];
        if (!cur) return null;
      }
      return cur;
    };
    const iframeMatch = /^(.*?\/iframe(?:\[\d+\])?)(\/html(?:\[\d+\])?\/.*)$/i.exec(rawPath);
    if (iframeMatch) {
      const f = evalXPath(doc, iframeMatch[1]);
      let childDoc = null;
      try { childDoc = f?.contentDocument ?? null; } catch {}
      return childDoc ? evalXPath(childDoc, iframeMatch[2]) : null;
    }
    const shadowIdx = rawPath.indexOf('//', 1);
    if (shadowIdx === -1) return evalStep(doc, rawPath);
    const segs = [rawPath.slice(0, shadowIdx), ...rawPath.slice(shadowIdx + 2).split('//')];
    let cur = evalStep(doc, segs[0]);
    for (let i = 1; i < segs.length && cur; i += 1) {
      const host = cur.nodeType === 3 ? cur.parentElement : cur;
      if (!host?.shadowRoot) return null;
      cur = evalStep(host.shadowRoot, segs[i]);
    }
    return cur;
  };
  const queryDeepOne = (root, sel) => {
    if (!root || !sel) return null;
    const parts = String(sel).split(/\s*>>>\s*/).map(s => s.trim()).filter(Boolean);
    if (!parts.length) return null;
    if (parts.length === 1) {
      try {
        const direct = root.querySelector(parts[0]);
        if (direct) return direct;
      } catch { return null; }
      const walk = node => {
        let all = [];
        try { all = Array.from(node.querySelectorAll('*')); } catch {}
        for (const el of all) {
          if (!el.shadowRoot) continue;
          try {
            const hit = el.shadowRoot.querySelector(parts[0]);
            if (hit) return hit;
          } catch {}
          const deeper = walk(el.shadowRoot);
          if (deeper) return deeper;
        }
        return null;
      };
      return walk(root);
    }
    let curRoots = [root];
    for (let i = 0; i < parts.length; i += 1) {
      const next = [];
      for (const r of curRoots) {
        let matches = [];
        try { matches = Array.from(r.querySelectorAll(parts[i])); } catch { return null; }
        for (const el of matches) {
          if (i === parts.length - 1) return el;
          if (el.shadowRoot) next.push(el.shadowRoot);
        }
      }
      curRoots = next;
      if (!curRoots.length) return null;
    }
    return null;
  };

  let targetDoc = document;
  if (frame) {
    const fEl = queryDeepOne(document, frame);
    if (!fEl?.contentDocument) return null;
    targetDoc = fEl.contentDocument;
  }
  let el = null;
  if (xpath) {
    const raw = evalXPath(targetDoc, xpath);
    el = raw?.nodeType === 3 ? raw.parentElement : raw;
  } else if (selector) {
    el = queryDeepOne(targetDoc, selector);
  }
  if (!el || el.nodeType !== 1 || typeof el.getBoundingClientRect !== 'function') return null;

  const ownerDoc = el.ownerDocument || targetDoc;
  const ownerWin = ownerDoc.defaultView || window;
  const r = el.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0)) return null;

  let vx = r.left + r.width / 2;
  let vy = r.top + r.height / 2;
  let frameOffX = 0;
  let frameOffY = 0;
  try {
    let win = ownerWin;
    while (win && win !== window && win.frameElement) {
      const fr = win.frameElement.getBoundingClientRect();
      frameOffX += fr.left;
      frameOffY += fr.top;
      win = win.parent;
    }
  } catch {}
  vx += frameOffX;
  vy += frameOffY;

  const vw = window.innerWidth || document.documentElement?.clientWidth || 1280;
  const vh = window.innerHeight || document.documentElement?.clientHeight || 800;
  const marginY = Math.min(80, Math.round(vh * 0.12));
  const inViewport = vy >= marginY && vy <= vh - marginY && vx >= 8 && vx <= vw - 8;
  const neededDeltaY = inViewport ? 0 : Math.round(vy - vh * 0.45);
  const isPassword = el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'password';
  return {
    x: Math.round(vx),
    y: Math.round(vy),
    width: Math.round(r.width),
    height: Math.round(r.height),
    inViewport,
    neededDeltaY,
    isPassword,
    isContentEditable: Boolean(el.isContentEditable),
    viewport: { w: vw, h: vh },
  };
}

/**
 * 会话级拟人演示控制器：
 * - 追踪本次任务内的鼠标位置 (lastX, lastY)
 * - 双通道同步派发真实 CDP Input 事件 + 页内虚拟指针/点击水波纹/按键 HUD
 * - 内置 AbortSignal 与剩余时间预算保护，临近超时自动加速或直达
 */
export function createHumanizeController(page, rawConfig, { signal, getVisualOptions, getDeadlineAt } = {}) {
  const config = normalizeHumanize(rawConfig);
  if (!config) return null;

  const rand = createPrng(config.seed);
  let cursorPos = null;
  let viewportCache = null;

  const visualOpts = () => {
    const raw = typeof getVisualOptions === 'function' ? getVisualOptions() : null;
    return {
      showCursor: raw?.showCursor !== false,
      showActionHud: raw?.showActionHud !== false,
    };
  };

  const budgetScale = () => {
    const deadlineAt = typeof getDeadlineAt === 'function' ? getDeadlineAt() : null;
    if (!Number.isFinite(deadlineAt)) return 1;
    const remaining = deadlineAt - Date.now();
    if (remaining <= 2_500) return 0.05;
    if (remaining <= 6_000) return 0.35;
    return 1;
  };

  const sleep = async ms => {
    const waitMs = Math.round(ms);
    if (waitMs <= 0) return;
    signal?.throwIfAborted();
    await delay(waitMs, undefined, { signal });
  };

  const readViewport = async () => {
    if (typeof page?.evaluate === 'function') {
      const vp = await page.evaluate(() => ({
        w: window.innerWidth || document.documentElement?.clientWidth || 1280,
        h: window.innerHeight || document.documentElement?.clientHeight || 800,
      })).catch(() => null);
      if (vp && vp.w > 0 && vp.h > 0) {
        viewportCache = vp;
        return vp;
      }
    }
    return viewportCache ?? { w: 1280, h: 800 };
  };

  const ensureStartCursor = async target => {
    const vp = await readViewport();
    if (cursorPos) return { start: cursorPos, viewport: vp };
    // 首次移动从自然起始点滑入（偏离目标点，保证首步就能在录屏里看到清晰平滑轨迹）
    const anchorX = Math.round(vp.w * randRange(0.14, 0.24, rand));
    const anchorY = Math.round(vp.h * randRange(0.16, 0.28, rand));
    const altX = Math.round(vp.w * randRange(0.72, 0.84, rand));
    const start = Math.hypot(target.x - anchorX, target.y - anchorY) >= 100
      ? { x: anchorX, y: anchorY }
      : { x: altX, y: anchorY };
    cursorPos = start;
    const vOpts = visualOpts();
    if (vOpts.showCursor) {
      await moveVirtualCursor(page, {
        x: start.x,
        y: start.y,
        showCursor: vOpts.showCursor,
        showActionHud: vOpts.showActionHud,
        instant: true,
      }).catch(() => {});
    }
    return { start, viewport: vp };
  };

  const dispatchMouseMove = async (x, y, { button = 'none', buttons = 0, label } = {}) => {
    const vOpts = visualOpts();
    const tasks = [];
    if (typeof page?.sendCDP === 'function') {
      tasks.push(page.sendCDP('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
        button,
        buttons,
      }));
    }
    if (vOpts.showCursor) {
      tasks.push(moveVirtualCursor(page, {
        x,
        y,
        label,
        showCursor: vOpts.showCursor,
        showActionHud: vOpts.showActionHud,
        instant: true,
      }).catch(() => {}));
    }
    await Promise.all(tasks);
    cursorPos = { x, y };
  };

  const followPath = async (points, options, onPoint, adaptive = false) => {
    const control = pageControl(page);
    const dispatch = async () => {
      // CDP round trips count towards the natural movement duration. Under
      // contention keep the curve's waypoints instead of replaying every
      // overdue hover frame. Drag paths and explicit step counts stay exact.
      const stride = Math.max(1, Math.floor(points.length / 4));
      let due = performance.now();
      for (const [i, pt] of points.entries()) {
        signal?.throwIfAborted();
        due += pt.delayMs;
        if (adaptive && i % stride && i < points.length - 1 && performance.now() > due) continue;
        await dispatchMouseMove(pt.x, pt.y, options.label === 'HOVER' && i < points.length - 1
          ? { ...options, label: undefined } : options);
        onPoint?.(pt);
        if (pt.delayMs > 0) await sleep(Math.min(pt.delayMs, due - performance.now()));
      }
    };
    return control ? control.moveAlong(points, options.buttons ?? 0, dispatch) : dispatch();
  };

  const moveTo = async (x, y, {
    label,
    button = 'none',
    buttons = 0,
    steps,
    pauseBeforeClick = false,
    allowOvershoot = true,
    minMs,
    maxMs,
  } = {}) => {
    const tx = Math.round(Number(x));
    const ty = Math.round(Number(y));
    if (!Number.isFinite(tx) || !Number.isFinite(ty)) return;
    if (!config.cursor) {
      await dispatchMouseMove(tx, ty, { button, buttons, label });
      return;
    }
    const { start, viewport } = await ensureStartCursor({ x: tx, y: ty });
    const scale = budgetScale();
    const pathPts = generateHumanMousePath(start, { x: tx, y: ty }, config, {
      rand,
      speed: config.speed,
      timeScale: scale,
      viewport,
      steps,
      allowOvershoot,
      minMs,
      maxMs,
    });
    await followPath(pathPts, { button, buttons, label }, null, !buttons && steps == null);
    if (pauseBeforeClick && config.pacing && scale >= 0.3) {
      const [lo, hi] = config.preClickPauseMs;
      await sleep((randRange(lo, hi, rand) / config.speed) * scale);
    }
  };

  const pressAndReleaseAt = async (x, y, { op = 'click', button = 'left', clickCount = 1 } = {}) => {
    const tx = Math.round(Number(x));
    const ty = Math.round(Number(y));
    const buttons = BUTTON_MASK[button] ?? 1;
    const clicks = Math.max(1, Math.min(3, Number(clickCount) || 1));
    const scale = budgetScale();
    const vOpts = visualOpts();
    const [holdLo, holdHi] = config.pressHoldMs;
    const [gapLo, gapHi] = config.dblClickGapMs;

    for (let c = 1; c <= clicks; c += 1) {
      signal?.throwIfAborted();
      const visualOp = button === 'right' ? 'right_click' : clicks >= 2 ? 'dblclick' : 'click';
      const show = vOpts.showCursor || vOpts.showActionHud;
      const press = pressed => triggerVirtualCursorPress(page, {
        x: tx, y: ty, op: visualOp, button, pressed, ...vOpts,
      }).catch(() => {});
      try {
        if (show) await press(true);
        if (typeof page?.sendCDP === 'function') {
          await page.sendCDP('Input.dispatchMouseEvent', { type: 'mousePressed', x: tx, y: ty, button, buttons, clickCount: c });
        }
        await sleep((randRange(holdLo, holdHi, rand) / config.speed) * scale);
        if (typeof page?.sendCDP === 'function') {
          await page.sendCDP('Input.dispatchMouseEvent', { type: 'mouseReleased', x: tx, y: ty, button, buttons: 0, clickCount: c });
        }
      } finally {
        // Only clear visual state. The input controller owns physical release.
        if (show) await press(false);
      }
      if (c < clicks) {
        await sleep((randRange(gapLo, gapHi, rand) / config.speed) * scale);
      }
    }
    cursorPos = { x: tx, y: ty };
  };

  // Semantic select/check operations do not depress the mouse.
  const pulseAt = async (x, y, { op } = {}) => {
    await updateActionHud(page, { op, ...visualOpts() }).catch(() => {});
  };

  const clickAt = async (x, y, { op = 'click', button = 'left', clickCount = 1, skipMove = false } = {}) => {
    const label = op === 'right_click' || button === 'right'
      ? 'RIGHT CLICK'
      : (op === 'dblclick' || clickCount >= 2 ? 'DOUBLE CLICK' : 'LEFT CLICK');
    if (!skipMove) {
      await moveTo(x, y, { label, pauseBeforeClick: true });
    }
    await pressAndReleaseAt(x, y, { op, button, clickCount });
  };

  const dragPath = async (from, to, { button = 'left', steps } = {}) => {
    const fx = Math.round(Number(from.x));
    const fy = Math.round(Number(from.y));
    const tx = Math.round(Number(to.x));
    const ty = Math.round(Number(to.y));
    const buttons = BUTTON_MASK[button] ?? 1;
    const scale = budgetScale();
    const vOpts = visualOpts();

    await moveTo(fx, fy, { label: 'DRAG', pauseBeforeClick: true });
    let lastX = fx;
    let lastY = fy;
    let released = false;
    try {
      if (vOpts.showCursor || vOpts.showActionHud) {
        await triggerVirtualCursorPress(page, {
          x: fx,
          y: fy,
          op: 'drag', button,
          showCursor: vOpts.showCursor,
          showActionHud: vOpts.showActionHud,
          pressed: true,
        }).catch(() => {});
      }
      if (typeof page?.sendCDP === 'function') {
        await page.sendCDP('Input.dispatchMouseEvent', { type: 'mousePressed', x: fx, y: fy, button, buttons, clickCount: 1 });
      }
      await sleep((randRange(50, 95, rand) / config.speed) * scale);
      const vp = await readViewport();
      const [dMin, dMax] = config.dragDurationMs;
      const dragPts = generateHumanMousePath({ x: fx, y: fy }, { x: tx, y: ty }, config, {
        rand,
        speed: config.speed,
        timeScale: scale,
        viewport: vp,
        steps,
        minMs: dMin,
        maxMs: dMax,
        allowOvershoot: false,
      });
      await followPath(dragPts, { button, buttons, label: 'DRAGGING' }, pt => {
        lastX = pt.x;
        lastY = pt.y;
      });
      await sleep((randRange(45, 90, rand) / config.speed) * scale);
      if (typeof page?.sendCDP === 'function') {
        await page.sendCDP('Input.dispatchMouseEvent', { type: 'mouseReleased', x: tx, y: ty, button, buttons: 0, clickCount: 1 });
      }
      released = true;
    } finally {
      if (!released && typeof page?.sendCDP === 'function') {
        await page.sendCDP('Input.dispatchMouseEvent', { type: 'mouseReleased', x: lastX, y: lastY, button, buttons: 0, clickCount: 1 }).catch(() => {});
      }
      if (vOpts.showCursor || vOpts.showActionHud) {
        await triggerVirtualCursorPress(page, {
          x: released ? tx : lastX,
          y: released ? ty : lastY,
          op: 'drag',
          showCursor: vOpts.showCursor,
          showActionHud: vOpts.showActionHud,
          pressed: false,
        }).catch(() => {});
      }
    }
    cursorPos = { x: tx, y: ty };
  };

  const wheelAt = async (x, y, deltaX = 0, deltaY = 0) => {
    const tx = Math.round(Number(x));
    const ty = Math.round(Number(y));
    const vOpts = visualOpts();
    if (config.cursor) {
      await moveTo(tx, ty, { label: 'SCROLL', pauseBeforeClick: false, allowOvershoot: false });
    } else {
      await dispatchMouseMove(tx, ty, { label: 'SCROLL' });
    }
    if (vOpts.showActionHud) {
      await updateActionHud(page, { op: 'scroll', ...vOpts }).catch(() => {});
    }
    const scale = budgetScale();
    const wheelSteps = config.scrolling
      ? generateSmoothScrollSteps(deltaX, deltaY, config, { rand, speed: config.speed, timeScale: scale })
      : [{ dx: Math.round(deltaX), dy: Math.round(deltaY), delayMs: 0 }];
    for (const s of wheelSteps) {
      signal?.throwIfAborted();
      if (typeof page?.sendCDP === 'function') {
        await page.sendCDP('Input.dispatchMouseEvent', { type: 'mouseWheel', x: tx, y: ty, deltaX: s.dx, deltaY: s.dy });
      }
      if (s.delayMs > 0) await sleep(s.delayMs);
    }
  };

  const smoothScroll = async ({ xpath, selector, frame, deltaX = 0, deltaY = 0 } = {}) => {
    const vOpts = visualOpts();
    if (vOpts.showActionHud) {
      await updateActionHud(page, { op: 'scroll', ...vOpts }).catch(() => {});
    }
    const scale = budgetScale();
    const steps = config.scrolling
      ? generateSmoothScrollSteps(deltaX, deltaY, config, { rand, speed: config.speed, timeScale: scale })
      : [{ dx: Math.round(deltaX), dy: Math.round(deltaY), delayMs: 0 }];
    if (typeof page?.evaluate === 'function') {
      const control = pageControl(page);
      await control?.check();
      await page.evaluate(smoothScrollInPage, { xpath, selector, frame, deltaX, deltaY, steps, controlId: control?.id });
    }
  };

  const ensureTargetInViewAndInspect = async ({ xpath, selector, frame } = {}) => {
    if (typeof page?.evaluate !== 'function') return null;
    let info = await page.evaluate(inspectTargetViewportDeltaInPage, { xpath, selector, frame }).catch(() => null);
    if (!info) return null;
    if (!info.inViewport && config.scrolling && Math.abs(info.neededDeltaY) >= 24) {
      await smoothScroll({ deltaX: 0, deltaY: info.neededDeltaY });
      info = await page.evaluate(inspectTargetViewportDeltaInPage, { xpath, selector, frame }).catch(() => info);
    }
    return info;
  };

  const typeViaCdp = async (text, { op = 'type' } = {}) => {
    const str = String(text ?? '');
    if (!str) return;
    const vOpts = visualOpts();
    if (vOpts.showActionHud || vOpts.showCursor) {
      await updateActionHud(page, { op, ...vOpts }).catch(() => {});
    }
    const scale = budgetScale();
    const plan = config.typing
      ? generateTypingPlan(str, config, { rand, speed: config.speed, timeScale: scale })
      : [{ chunk: str, delayMs: 0 }];
    try {
      for (const item of plan) {
        signal?.throwIfAborted();
        if (typeof page?.sendCDP === 'function') {
          const ch = item.chunk;
          if (ch === '\n' || ch === '\r') {
            await page.sendCDP('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
            await page.sendCDP('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
          } else if (ch.length === 1 && ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) <= 0x7e) {
            await page.sendCDP('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch });
            await page.sendCDP('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
          } else {
            await page.sendCDP('Input.insertText', { text: ch });
          }
        }
        if (item.delayMs > 0) await sleep(item.delayMs);
      }
      await pageControl(page)?.check();
    } finally {
      if (vOpts.showActionHud || vOpts.showCursor) {
        await updateActionHud(page, { op: 'move', ...vOpts }).catch(() => {});
      }
    }
  };

  const showKeyPress = async () => {
    await updateActionHud(page, { op: 'press', ...visualOpts() }).catch(() => {});
  };

  const showWait = async waiting => {
    if (!cursorPos || !config.cursor) return;
    await updateActionHud(page, { op: waiting ? 'wait' : 'move', ...visualOpts() }).catch(() => {});
  };

  const postActionPause = async (multiplier = 1) => {
    if (!config.pacing) return;
    const scale = budgetScale();
    if (scale < 0.3) return;
    const [lo, hi] = config.postActionPauseMs;
    await sleep((randRange(lo, hi, rand) * multiplier / config.speed) * scale);
  };

  return {
    config,
    getCursorPos: () => (cursorPos ? { ...cursorPos } : null),
    moveTo,
    clickAt,
    pressAndReleaseAt,
    pulseAt,
    dragPath,
    wheelAt,
    smoothScroll,
    ensureTargetInViewAndInspect,
    typeViaCdp,
    showKeyPress,
    showWait,
    postActionPause,
  };
}
