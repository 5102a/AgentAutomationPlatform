export const GUIDE_CONTAINER_ID = '__aap_live_guide_root';

export const GUIDE_STYLE_THEME = {
  action: { border: '#6756f1', glow: 'rgba(103,86,241,0.28)', badge: '#6756f1' },
  focus: { border: '#a855f7', glow: 'rgba(168,85,247,0.28)', badge: '#7e22ce' },
  warning: { border: '#f59e0b', glow: 'rgba(245,158,11,0.28)', badge: '#d97706' },
  ok: { border: '#10b981', glow: 'rgba(16,185,129,0.28)', badge: '#059669' },
};

/**
 * 在当前浏览器标签页内渲染实时 Onboarding 引导叠加层（严格 Tab 隔离、仅下一步按钮接收点击）。
 * - markers: [{ selector?, box?: {x,y,width,height}, step?, title?, instruction?, style? }]
 * - banner: 底部居中步骤横幅
 * - interactiveNext: copilot 模式下在引导卡内显示可点击的「已完成，下一步」按钮
 */
export function renderGuideInPage({ containerId, themes, markers, banner, interactiveNext, narrate = false }) {
  const existing = document.getElementById(containerId);
  existing?.__aapDispose?.();
  existing?.remove();
  window.__aapGuideNextClicked = false;

  const root = document.createElement('div');
  root.id = containerId;
  if (!interactiveNext) root.setAttribute('aria-hidden', 'true');
  Object.assign(root.style, {
    all: 'initial',
    position: 'fixed',
    inset: '0',
    margin: '0',
    padding: '0',
    border: '0',
    background: 'transparent',
    pointerEvents: 'none',
    zIndex: '2147483647',
    fontFamily: 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif',
  });

  const anchors = [];
  const placed = [];
  let idx = 0;
  for (const m of markers || []) {
    idx += 1;
    let rect = null;
    let anchor;
    if (m.selector) {
      try {
        const el = document.querySelector(m.selector);
        if (el) {
          const r0 = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
          const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
          const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
          const inView = Boolean(
            r0 && r0.width > 0 && r0.height > 0 && vw > 0 && vh > 0
            && (r0.width <= vw ? (r0.left >= -1 && r0.right <= vw + 1) : (r0.left <= 1 && r0.right >= vw - 1))
            && (r0.height <= vh ? (r0.top >= -1 && r0.bottom <= vh + 1) : (r0.top <= 1 && r0.bottom >= vh - 1)),
          );
          if (!inView && typeof el.scrollIntoView === 'function') {
            const guards = [];
            if (typeof window.getComputedStyle === 'function') {
              const seen = new Set();
              const addGuard = node => {
                if (!node || node.nodeType !== 1 || seen.has(node)) return;
                seen.add(node);
                let cs = null;
                try { cs = window.getComputedStyle(node); } catch {}
                if (!cs) return;
                const lockX = cs.overflowX === 'hidden';
                const lockY = cs.overflowY === 'hidden';
                if (lockX || lockY) guards.push({ node, lockX, lockY, left: Number(node.scrollLeft) || 0, top: Number(node.scrollTop) || 0 });
              };
              let cur = el.parentElement;
              while (cur) { addGuard(cur); cur = cur.parentElement; }
              addGuard(document.scrollingElement);
              addGuard(document.documentElement);
              addGuard(document.body);
            }
            try {
              el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
            } finally {
              for (const g of guards) {
                try {
                  if (g.lockX && (Number(g.node.scrollLeft) || 0) !== g.left) g.node.scrollLeft = g.left;
                  if (g.lockY && (Number(g.node.scrollTop) || 0) !== g.top) g.node.scrollTop = g.top;
                } catch {}
              }
            }
          }
          anchor = el;
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            rect = { x: r.left, y: r.top, width: r.width, height: r.height };
          }
        }
      } catch {}
    }
    if (!rect && m.box && !m.selector) {
      if (m.xpath && !m.xpath.includes('//', 1)) {
        try {
          const found = document.evaluate(m.xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
          anchor = found?.nodeType === 3 ? found.parentElement : found;
        } catch {}
        if (!anchor) continue;
      }
      rect = { x: m.box.x, y: m.box.y, width: m.box.width, height: m.box.height };
    }
    if (!rect) continue;

    anchors.push({ anchor, selector: m.selector });
    placed.push({
      step: m.step || String(idx),
      title: m.title || '',
      instruction: m.instruction || '',
      style: m.style || 'action',
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    });
  }

  const element = (parent, kind, css, text, tag = 'div') => {
    const node = document.createElement(tag);
    node.setAttribute('data-aap-guide', kind);
    node.style.cssText = 'all:unset;box-sizing:border-box;display:block;' + css;
    if (text) node.textContent = text;
    parent.appendChild(node);
    return node;
  };
  let width, height;
  const shade = placed.length && element(root, 'spotlight', 'position:absolute;inset:0;background:#07152e8c');
  const frames = placed.map(() => element(root, 'frame', 'position:absolute;border:2px solid white;border-radius:11px;box-shadow:0 0 0 3px #ffffff3d;background:#ffffff14'));
  const modalCandidate = typeof document.querySelector === 'function' ? document.querySelector('dialog:modal') : null;
  const modal = typeof modalCandidate?.appendChild === 'function' ? modalCandidate : null;
  (modal || document.body || document.documentElement)?.appendChild(root);
  if (typeof root.showPopover === 'function'
    && (modal || (typeof document.querySelector === 'function' && document.querySelector(':popover-open')))) {
    try {
      root.popover = 'manual';
      root.showPopover();
    } catch {}
  }

  // Prefer the space immediately below the target. Measure wrapped text before
  // choosing another edge, and account for earlier cards on multi-marker steps.
  const occupied = [];
  let offsetX = 0;
  let offsetY = 0;
  const position = (node, r) => {
    const w = node.offsetWidth, h = node.offsetHeight;
    const minX = offsetX + 10;
    const maxX = Math.max(minX, offsetX + width - w - 10);
    const minY = offsetY + 10;
    const maxY = Math.max(minY, offsetY + height - h - 10);
    const candidates = [
      [r.x, r.y + r.height + 16], [r.x, r.y - h - 16],
      [r.x - w - 16, r.y + (r.height - h) / 2], [r.x + r.width + 16, r.y + (r.height - h) / 2],
      [minX, minY], [maxX, minY], [minX, maxY], [maxX, maxY],
    ];
    let best, score = Infinity;
    for (const [left, top] of candidates) {
      const x = Math.max(minX, Math.min(maxX, Math.round(left)));
      const y = Math.max(minY, Math.min(maxY, Math.round(top)));
      const overlap = occupied.reduce((sum, b) =>
        sum + Math.max(0, Math.min(x + w, b.x + b.width + 6) - Math.max(x, b.x - 6))
          * Math.max(0, Math.min(y + h, b.y + b.height + 6) - Math.max(y, b.y - 6)), 0);
      if (overlap < score) {
        best = { x, y, width: w, height: h };
        score = overlap;
        if (!score) break;
      }
    }
    node.style.left = best.x + 'px';
    node.style.top = best.y + 'px';
    occupied.push(best);
  };
  const cardStyle = 'position:absolute;max-width:calc(100% - 20px);max-height:calc(100% - 20px);background:white;color:#1e2433;box-shadow:0 8px 32px #17233b3b;border-radius:14px;overflow-wrap:anywhere;font:13px/1.45 system-ui,sans-serif';
  const bar = banner && element(root, 'banner', cardStyle + ';width:max-content;padding:9px 16px;text-align:center;overflow:hidden', banner);
  const missing = '未定位到目标，请核对当前页面';
  const cards = placed.length ? placed : interactiveNext ? [{ title: missing, style: 'action' }] : [];
  const panels = cards.map(({ step, title, instruction, style }, i) => {
    const next = interactiveNext && i === 0;
    const compact = !title && !instruction && !next;
    const card = element(root, 'card', cardStyle + ';display:flex;flex-direction:column;overflow:hidden;' +
      (compact ? 'padding:3px;width:max-content' : 'padding:14px;width:239px;gap:6px'));
    const header = element(card, 'header', 'display:flex;align-items:center;gap:8px;overflow:hidden;font-weight:650');
    if (step) {
      const badge = element(header, 'step', 'display:inline-flex;align-items:center;justify-content:center;min-width:23px;min-height:23px;padding:5px;flex:none;max-width:50%;border-radius:14px;color:white;font:600 12px/1 system-ui,sans-serif', step);
      badge.style.background = (themes?.[style] || themes?.action || { badge: '#6756f1' }).badge;
    }
    if (title) element(header, 'title', 'min-width:0', title);
    const detail = instruction && element(card, 'instruction', 'color:#586477;font-size:12px;line-height:1.6;overflow:hidden', instruction);
    if (next) {
      const btn = element(card, 'next', 'align-self:flex-end;flex:none;margin-top:4px;display:inline-flex;align-items:center;justify-content:center;gap:6px;pointer-events:auto;cursor:pointer;background:#5748da;color:white;border-radius:7px;padding:7px 11px;font:550 12px/1.4 system-ui,sans-serif;outline:revert', '已完成，下一步', 'button');
      btn.type = 'button';
      btn.addEventListener('click', e => {
        e.stopPropagation();
        window.__aapGuideNextClicked = true;
      });
    }
    const fallback = next && placed.length && element(card, 'missing', 'font-weight:650', missing);
    return { card, header, detail, fallback, next };
  });

  // Bind each selector to the original node. Never scroll again or silently
  // retarget a replacement. Re-read after all initial scrolls, including the
  // last marker's scroll, and only touch overlay styles when geometry changes.
  const clipped = new Set();
  const observer = typeof IntersectionObserver === 'function' && anchors.some(a => a.anchor)
    ? new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) clipped.delete(entry.target);
        else clipped.add(entry.target);
      }
    }) : null;
  for (const { anchor } of anchors) if (anchor) observer?.observe(anchor);
  let previous = [];
  let boxesValid = true;
  let layoutWidth = 0;
  let layoutHeight = 0;
  let previousOffsetX = 0;
  let previousOffsetY = 0;
  const layout = () => {
    const visual = window.visualViewport;
    offsetX = visual?.offsetLeft || 0;
    offsetY = visual?.offsetTop || 0;
    const vw = visual?.width || window.innerWidth;
    const vh = visual?.height || window.innerHeight;
    const nextLayoutWidth = window.innerWidth || vw;
    const nextLayoutHeight = window.innerHeight || vh;
    const viewRight = offsetX + vw;
    const viewBottom = offsetY + vh;
    const rects = anchors.map(({ anchor, selector }, i) => {
      if (!anchor) return boxesValid ? placed[i].rect : null;
      if (!anchor.isConnected || clipped.has(anchor) || (selector && !anchor.matches(selector))) return null;
      if (anchor.checkVisibility && !anchor.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })) return null;
      const r = anchor.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.right <= offsetX || r.bottom <= offsetY || r.left >= viewRight || r.top >= viewBottom) return null;
      return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    });
    if (width === vw && height === vh && layoutWidth === nextLayoutWidth && layoutHeight === nextLayoutHeight
      && previousOffsetX === offsetX && previousOffsetY === offsetY
      && rects.every((r, i) =>
        r === previous[i] || (r && previous[i] && r.x === previous[i].x && r.y === previous[i].y &&
          r.width === previous[i].width && r.height === previous[i].height))) return;
    previous = rects;
    width = vw;
    height = vh;
    layoutWidth = nextLayoutWidth;
    layoutHeight = nextLayoutHeight;
    previousOffsetX = offsetX;
    previousOffsetY = offsetY;
    root.style.width = layoutWidth + 'px';
    root.style.height = layoutHeight + 'px';
    const targets = rects.filter(Boolean);
    occupied.length = 0;
    occupied.push(...targets);
    if (shade) {
      shade.style.display = targets.length ? 'block' : 'none';
      const holes = targets.map(r => 'linear-gradient(black 0 0) ' + (r.x - 4) + 'px ' + (r.y - 4)
        + 'px / ' + (r.width + 8) + 'px ' + (r.height + 8) + 'px no-repeat');
      shade.style.mask = ['linear-gradient(black 0 0)', ...holes].join(',');
      shade.style.maskComposite = ['subtract', ...holes.map(() => 'add')].join(',');
    }
    frames.forEach((frame, i) => {
      const r = rects[i];
      frame.style.display = r ? 'block' : 'none';
      if (r) Object.assign(frame.style, { left: r.x - 4 + 'px', top: r.y - 4 + 'px', width: r.width + 8 + 'px', height: r.height + 8 + 'px' });
    });
    const center = node => ({ x: offsetX + (width - node.offsetWidth) / 2, y: offsetY, width: 0, height: 0 });
    if (bar) {
      bar.style.display = !targets.length && markers?.length ? 'none' : 'block';
      if (bar.style.display !== 'none') position(bar, { ...center(bar), y: offsetY + height });
    }
    panels.forEach(({ card, header, detail, fallback, next }, i) => {
      const r = rects[i];
      card.style.display = r || next ? 'flex' : 'none';
      if (!r && !next) return;
      if (fallback) {
        header.style.display = r ? 'flex' : 'none';
        if (detail) detail.style.display = r ? 'block' : 'none';
        fallback.style.display = r ? 'none' : 'block';
      }
      position(card, r || center(card));
    });
  };
  layout();
  let frameId, timer;
  const refresh = () => {
    if (!root.isConnected) return root.__aapDispose();
    layout();
    frameId = window.requestAnimationFrame(refresh);
  };
  const invalidateBoxes = () => {
    boxesValid = false;
    layout();
  };
  root.__aapDispose = () => {
    observer?.disconnect();
    if (frameId != null) window.cancelAnimationFrame(frameId);
    if (timer != null) window.clearTimeout(timer);
    window.removeEventListener?.('scroll', invalidateBoxes, true);
    window.removeEventListener?.('resize', invalidateBoxes);
    window.visualViewport?.removeEventListener?.('scroll', layout);
    window.visualViewport?.removeEventListener?.('resize', layout);
  };
  if (anchors.some(a => a.anchor) && window.requestAnimationFrame) frameId = window.requestAnimationFrame(refresh);
  if (anchors.some(a => !a.anchor)) {
    window.addEventListener?.('scroll', invalidateBoxes, true);
    window.addEventListener?.('resize', invalidateBoxes);
    window.visualViewport?.addEventListener?.('scroll', layout, { passive: true });
    window.visualViewport?.addEventListener?.('resize', layout, { passive: true });
  }
  if (narrate) timer = window.setTimeout(() => {
    root.__aapDispose();
    root.remove();
  }, 3000);
  const visible = placed.flatMap((item, i) => previous[i] ? [{ ...item, rect: previous[i] }] : []);
  return { count: visible.length, placed: visible };
}

export function clearGuideInPage(containerId) {
  const existing = document.getElementById(containerId);
  existing?.__aapDispose?.();
  existing?.remove();
  window.__aapGuideNextClicked = false;
  return { cleared: true };
}

/**
 * 在页面内等待人工完成操作（copilot 模式）：
 * 任一条件触发即推进：
 * 1) 用户点击了引导横幅上的「已完成，下一步」按钮；
 * 2) 用户点击了页面上的非引导区域（document click 捕获）；
 * 3) 页面 DOM 发生实质变化（排除引导层自身）或 URL 变化。
 */
export function waitForUserActionInPage({ containerId, waitMode = 'auto', timeoutMs = 30000 }) {
  return new Promise(resolve => {
    const startUrl = location.href;
    let settled = false;
    const finish = reason => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      try { observer?.disconnect(); } catch {}
      try { document.removeEventListener('click', onClick, true); } catch {}
      resolve({ reason, url: location.href });
    };

    const onClick = ev => {
      const guideRoot = document.getElementById(containerId);
      if (guideRoot && guideRoot.contains(ev.target)) return;
      if (waitMode === 'auto') {
        setTimeout(() => finish('user_click'), 180);
      }
    };

    let observer = null;
    if (waitMode === 'auto' && typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(mutations => {
        const guideRoot = document.getElementById(containerId);
        const external = mutations.some(m => !guideRoot || !guideRoot.contains(m.target));
        if (external) setTimeout(() => finish('dom_changed'), 200);
      });
      if (document.body) {
        observer.observe(document.body, { childList: true, subtree: true, attributes: true });
      }
    }

    document.addEventListener('click', onClick, true);
    const poll = setInterval(() => {
      if (window.__aapGuideNextClicked) {
        finish('manual_next');
      } else if (location.href !== startUrl) {
        finish('url_changed');
      }
    }, 120);
    const timer = setTimeout(() => finish('timeout'), Math.max(500, Math.min(60000, timeoutMs)));
  });
}
