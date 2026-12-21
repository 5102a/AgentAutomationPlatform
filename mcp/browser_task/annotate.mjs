export const ANNOTATE_CONTAINER_ID = '__aap_ui_annotations';

export const SEVERITY_STYLES = {
  bug: { border: '#dd4858', fill: '#dd485814', badge: '#dd4858', text: '#ffffff' },
  warning: { border: '#d97706', fill: '#d9770614', badge: '#d97706', text: '#ffffff' },
  ok: { border: '#028569', fill: '#02856914', badge: '#028569', text: '#ffffff' },
  info: { border: '#7054dc', fill: '#7054dc14', badge: '#7054dc', text: '#ffffff' },
};

/**
 * 在浏览器页面上下文中执行的纯函数：根据 XPath / CSS 选择器 / 显式矩形绘制 UI 验收 / Bug 标注层。
 * 支持：
 * - fullPage: true（使用文档坐标叠加，配合整页长截图）
 * - spotlight: true（暗化遮罩聚焦标注区域）
 * - 自动标签防重叠排布（避免相邻缺陷胶囊互相遮挡）
 * - 高缩放/DPR 下保持 CSS 像素几何，标签限制在可视视口内
 * - 绑定原始目标节点：目标移除或隐藏时标记 missing，不追到同选择器的替换节点
 * - 弹窗/浮层打开时进入 top layer，渲染失败时清理残留
 * 返回 { placed, missing }：placed 为成功标注条目列表（含目标 rect、标签 labelRect、碰撞标记与序号），
 * missing 为显式缺失条目（index、label、reason：target_not_found / target_hidden / invalid_box）。
 */
export function renderAnnotationsInPage(payload) {
  const { containerId, items = [], styles = {}, fullPage = false, spotlight = false } = payload || {};
  const existing = document.getElementById(containerId);
  if (typeof existing?.__aapDispose === 'function') existing.__aapDispose();
  else existing?.remove?.();
  const root = document.createElement('div');
  root.id = containerId;
  root.setAttribute('aria-hidden', 'true');

  const layoutW = window.innerWidth || document.documentElement?.clientWidth || 0;
  const layoutH = window.innerHeight || document.documentElement?.clientHeight || 0;
  const initialScrollX = window.scrollX || 0;
  const initialScrollY = window.scrollY || 0;
  const sx = fullPage ? initialScrollX : 0;
  const sy = fullPage ? initialScrollY : 0;
  const canvasW = fullPage ? Math.max(layoutW, document.documentElement?.scrollWidth || layoutW) : layoutW;
  const canvasH = fullPage ? Math.max(layoutH, document.documentElement?.scrollHeight || layoutH) : layoutH;
  const posMode = fullPage ? 'absolute' : 'fixed';

  Object.assign(root.style, {
    all: 'initial',
    position: posMode,
    left: '0',
    top: '0',
    width: `${canvasW}px`,
    height: `${canvasH}px`,
    margin: '0',
    padding: '0',
    border: '0',
    background: 'transparent',
    overflow: 'visible',
    pointerEvents: 'none',
    zIndex: '2147483647',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
  });

  const resolveDeepXPath = rawPath => {
    const evalStep = (r, seg) => {
      if (!r || !seg) return null;
      const doc = r.nodeType === 9 ? r : (r.ownerDocument || document);
      const expr = r.nodeType === 9 ? seg : (seg.startsWith('./') || seg.startsWith('/') ? seg.replace(/^\/+/, './') : './' + seg);
      try {
        const n = doc.evaluate(expr, r, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
        if (n) return n;
      } catch {}
      let cur = r;
      for (const part of seg.replace(/^\/+/, '').split('/').filter(Boolean)) {
        if (part.startsWith('text()')) return cur;
        const m = /^([a-zA-Z0-9_:-]+)(?:\[(\d+)\])?$/.exec(part);
        if (!m) return null;
        const tag = m[1].toLowerCase();
        const idx = m[2] ? Number(m[2]) - 1 : 0;
        cur = Array.from(cur.children ?? []).filter(c => c.tagName.toLowerCase() === tag)[idx];
        if (!cur) return null;
      }
      return cur;
    };
    const evalInDoc = (doc, xp) => {
      if (!doc || !xp) return null;
      const im = /^(.*?\/iframe(?:\[\d+\])?)(\/html(?:\[\d+\])?\/.*)$/i.exec(xp);
      if (im) {
        const fr = evalInDoc(doc, im[1]);
        try { return fr?.contentDocument ? evalInDoc(fr.contentDocument, im[2]) : null; } catch { return null; }
      }
      // 仅对非首位的 `//` 视作 Stagehand Open Shadow DOM 边界，兼容标准 `//button[...]` 后代 XPath
      const shadowHopIdx = xp.indexOf('//', 1);
      if (shadowHopIdx === -1) return evalStep(doc, xp);
      const segs = [xp.slice(0, shadowHopIdx), ...xp.slice(shadowHopIdx + 2).split('//')];
      let cur = evalStep(doc, segs[0]);
      for (let k = 1; k < segs.length && cur; k++) {
        const host = cur.nodeType === 3 ? cur.parentElement : cur;
        if (!host?.shadowRoot) return null;
        cur = evalStep(host.shadowRoot, segs[k]);
      }
      return cur;
    };
    try { return evalInDoc(document, rawPath); } catch { return null; }
  };

  const queryDeepFirst = (rootNode, sel) => {
    const parts = String(sel || '').split(/\s*>>>\s*/).map(s => s.trim()).filter(Boolean);
    if (!parts.length || !rootNode) return null;
    if (parts.length > 1) {
      let roots = [rootNode];
      for (let idx = 0; idx < parts.length; idx += 1) {
        const next = [];
        for (const r of roots) {
          let matches = [];
          try { matches = Array.from(r.querySelectorAll(parts[idx])); } catch {}
          for (const el of matches) {
            if (idx === parts.length - 1) return el;
            if (el.shadowRoot) next.push(el.shadowRoot);
            else if (String(el.tagName || '').toLowerCase() === 'iframe') {
              try { if (el.contentDocument) next.push(el.contentDocument); } catch {}
            }
          }
        }
        roots = next;
        if (!roots.length) break;
      }
      return null;
    }
    try {
      const direct = rootNode.querySelector(parts[0]);
      if (direct) return direct;
    } catch { return null; }
    const queue = [rootNode];
    while (queue.length > 0) {
      const cur = queue.shift();
      let all = [];
      try { all = Array.from(cur.querySelectorAll('*')); } catch {}
      for (const el of all) {
        if (el.shadowRoot) {
          try {
            const hit = el.shadowRoot.querySelector(parts[0]);
            if (hit) return hit;
          } catch {}
          queue.push(el.shadowRoot);
        }
      }
    }
    return null;
  };

  const getElementTopRect = el => {
    if (!el || el.nodeType !== 1 || typeof el.getBoundingClientRect !== 'function') return null;
    let r = null;
    try { r = el.getBoundingClientRect(); } catch { return null; }
    if (!r) return null;
    const curScrollX = fullPage ? (window.scrollX || 0) : 0;
    const curScrollY = fullPage ? (window.scrollY || 0) : 0;
    let offsetX = 0;
    let offsetY = 0;
    try {
      let curWin = (el.ownerDocument || document).defaultView;
      while (curWin && curWin !== window && curWin.frameElement) {
        const fr = curWin.frameElement.getBoundingClientRect();
        offsetX += fr.left;
        offsetY += fr.top;
        curWin = curWin.parent;
      }
    } catch {}
    return { x: r.left + offsetX + curScrollX, y: r.top + offsetY + curScrollY, width: r.width, height: r.height };
  };

  const isElementHidden = el => {
    if (!el || el.nodeType !== 1) return false;
    if (typeof el.checkVisibility === 'function') {
      try { return !el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }); } catch {}
    }
    try {
      const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      if (typeof view?.getComputedStyle !== 'function') return false;
      const style = view.getComputedStyle(el);
      if (!style) return false;
      if (String(style.display || '').toLowerCase() === 'none') return true;
      const visibility = String(style.visibility || 'visible').toLowerCase();
      if (visibility === 'hidden' || visibility === 'collapse') return true;
      if (style.opacity !== undefined && style.opacity !== '' && Number(style.opacity) === 0) return true;
    } catch {}
    return false;
  };

  const resolvedTargets = [];
  const missing = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i] || {};
    let kind = null;
    let el = null;
    let rect = null;
    let reason = null;
    if (item.xpath) {
      kind = 'element';
      const node = resolveDeepXPath(item.xpath);
      el = node?.nodeType === 1 ? node : (node?.parentElement?.nodeType === 1 ? node.parentElement : null);
      if (!el) reason = 'target_not_found';
      else {
        rect = getElementTopRect(el);
        if (!rect) reason = 'target_not_found';
        else if (!(rect.width > 0) || !(rect.height > 0) || isElementHidden(el)) reason = 'target_hidden';
      }
    } else if (item.selector) {
      kind = 'element';
      const node = queryDeepFirst(document, item.selector);
      el = node?.nodeType === 1 ? node : null;
      if (!el) reason = 'target_not_found';
      else {
        rect = getElementTopRect(el);
        if (!rect) reason = 'target_not_found';
        else if (!(rect.width > 0) || !(rect.height > 0) || isElementHidden(el)) reason = 'target_hidden';
      }
    } else if (item.box) {
      kind = 'box';
      const box = item.box;
      if (!(box.width > 0) || !(box.height > 0)) reason = 'invalid_box';
      else rect = { x: box.x + sx, y: box.y + sy, width: box.width, height: box.height };
    } else {
      reason = 'target_not_found';
    }
    if (reason) {
      missing.push({ index: i + 1, label: item.label, reason });
      continue;
    }
    resolvedTargets.push({ item, kind, el, rect });
  }

  const holeEls = [];
  if (spotlight && resolvedTargets.length > 0 && typeof document.createElementNS === 'function') {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', String(canvasW));
    svg.setAttribute('height', String(canvasH));
    Object.assign(svg.style, { position: posMode, left: '0', top: '0', pointerEvents: 'none' });
    const defs = document.createElementNS(svgNS, 'defs');
    const mask = document.createElementNS(svgNS, 'mask');
    const maskId = `${containerId}_spotlight_mask`;
    mask.setAttribute('id', maskId);
    const bgRect = document.createElementNS(svgNS, 'rect');
    bgRect.setAttribute('x', '0');
    bgRect.setAttribute('y', '0');
    bgRect.setAttribute('width', String(canvasW));
    bgRect.setAttribute('height', String(canvasH));
    bgRect.setAttribute('fill', 'white');
    mask.appendChild(bgRect);
    for (const { rect } of resolvedTargets) {
      const hole = document.createElementNS(svgNS, 'rect');
      hole.setAttribute('x', String(Math.max(0, Math.round(rect.x - 4))));
      hole.setAttribute('y', String(Math.max(0, Math.round(rect.y - 4))));
      hole.setAttribute('width', String(Math.round(rect.width + 8)));
      hole.setAttribute('height', String(Math.round(rect.height + 8)));
      hole.setAttribute('rx', '11');
      hole.setAttribute('fill', 'black');
      mask.appendChild(hole);
      holeEls.push(hole);
    }
    defs.appendChild(mask);
    svg.appendChild(defs);
    const veil = document.createElementNS(svgNS, 'rect');
    veil.setAttribute('x', '0');
    veil.setAttribute('y', '0');
    veil.setAttribute('width', String(canvasW));
    veil.setAttribute('height', String(canvasH));
    veil.setAttribute('fill', 'rgba(15, 23, 42, 0.36)');
    veil.setAttribute('mask', `url(#${maskId})`);
    svg.appendChild(veil);
    root.appendChild(svg);
  }

  const viewportBounds = () => {
    if (fullPage) return { minX: 4, minY: 4, maxX: Math.max(4, canvasW - 4), maxY: Math.max(4, canvasH - 4) };
    const visual = window.visualViewport;
    const vx = visual?.offsetLeft || 0;
    const vy = visual?.offsetTop || 0;
    const vw = visual?.width || layoutW;
    const vh = visual?.height || layoutH;
    return {
      minX: vx + 4,
      minY: vy + 4,
      maxX: Math.max(vx + 4, vx + vw - 4),
      maxY: Math.max(vy + 4, vy + vh - 4),
    };
  };
  const intersectArea = (a, b) => {
    const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
    const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
    return ix * iy;
  };
  const clampBox = (x, y, w, h) => {
    const bounds = viewportBounds();
    const minX = bounds.minX;
    const maxX = Math.max(minX, bounds.maxX - w);
    const minY = bounds.minY;
    const maxY = Math.max(minY, bounds.maxY - h);
    return {
      x: Math.max(minX, Math.min(maxX, Math.round(x))),
      y: Math.max(minY, Math.min(maxY, Math.round(y))),
      width: Math.round(w),
      height: Math.round(h),
    };
  };
  const labelMaxWidth = () => {
    const available = fullPage ? canvasW : (window.visualViewport?.width || layoutW);
    return Math.max(80, Math.min(280, available - 8));
  };
  const chooseLabel = (rect, estW, estH, avoidLabels, avoidTargets) => {
    const candidates = [
      clampBox(rect.x, rect.y - estH - 6, estW, estH),
      clampBox(rect.x, rect.y + rect.height + 6, estW, estH),
      clampBox(rect.x + rect.width - estW, rect.y - estH - 6, estW, estH),
      clampBox(rect.x + rect.width - estW, rect.y + rect.height + 6, estW, estH),
      clampBox(rect.x + rect.width + 8, rect.y, estW, estH),
      clampBox(rect.x - estW - 8, rect.y, estW, estH),
      clampBox(rect.x, rect.y - (estH + 6) * 2, estW, estH),
      clampBox(rect.x, rect.y + rect.height + estH + 12, estW, estH),
    ];
    let bestLabel = candidates[0];
    let bestPenalty = Infinity;
    for (const cand of candidates) {
      let penalty = 0;
      for (const prev of avoidLabels) penalty += intersectArea(cand, prev) * 10;
      for (const tr of avoidTargets) penalty += intersectArea(cand, tr);
      if (penalty < bestPenalty) {
        bestPenalty = penalty;
        bestLabel = cand;
        if (penalty === 0) break;
      }
    }
    return bestLabel;
  };

  const placed = [];
  const bindings = [];
  const placedLabelRects = [];
  const allTargetRects = resolvedTargets.map(t => t.rect);
  let disposed = false;

  function refresh() {
    if (disposed) return;
    const scrollX = window.scrollX || 0;
    const scrollY = window.scrollY || 0;
    for (let i = 0; i < bindings.length; i++) {
      const binding = bindings[i];
      const entry = placed[i];
      if (!binding || !entry) continue;
      let targetMissing = false;
      if (binding.kind === 'element') {
        const el = binding.el;
        const connected = Boolean(el) && el.isConnected !== false;
        let selectorOk = true;
        if (connected && binding.item.selector && typeof el.matches === 'function') {
          try { selectorOk = el.matches(binding.item.selector); } catch { selectorOk = true; }
        }
        if (!connected || !selectorOk) targetMissing = true;
        else {
          const nextRect = getElementTopRect(el);
          if (!nextRect || !(nextRect.width > 0) || !(nextRect.height > 0) || isElementHidden(el)) targetMissing = true;
          else binding.rect = nextRect;
        }
      } else if (fullPage) {
        binding.rect = { ...binding.baseRect };
      } else {
        binding.rect = {
          x: binding.baseRect.x - (scrollX - binding.initialScrollX),
          y: binding.baseRect.y - (scrollY - binding.initialScrollY),
          width: binding.baseRect.width,
          height: binding.baseRect.height,
        };
      }
      if (targetMissing) {
        entry.missing = true;
        if (binding.boxEl) binding.boxEl.style.display = 'none';
        if (binding.labelEl) binding.labelEl.style.display = 'none';
        if (binding.hole) {
          binding.hole.setAttribute('width', '0');
          binding.hole.setAttribute('height', '0');
        }
        continue;
      }
      delete entry.missing;
      const rect = binding.rect;
      entry.rect = {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
      if (binding.boxEl) {
        binding.boxEl.style.display = 'block';
        binding.boxEl.style.left = `${Math.max(0, rect.x - 2)}px`;
        binding.boxEl.style.top = `${Math.max(0, rect.y - 2)}px`;
        binding.boxEl.style.width = `${Math.max(8, rect.width + 4)}px`;
        binding.boxEl.style.height = `${Math.max(8, rect.height + 4)}px`;
      }
      if (binding.hole) {
        binding.hole.setAttribute('x', String(Math.max(0, Math.round(rect.x - 4))));
        binding.hole.setAttribute('y', String(Math.max(0, Math.round(rect.y - 4))));
        binding.hole.setAttribute('width', String(Math.round(rect.width + 8)));
        binding.hole.setAttribute('height', String(Math.round(rect.height + 8)));
      }
      if (binding.labelEl) {
        const avoidLabels = placedLabelRects.filter((_, idx) => idx !== i);
        const avoidTargets = bindings.map(b => b.rect).filter(Boolean);
        const bestLabel = chooseLabel(rect, binding.estLabelW, binding.estLabelH, avoidLabels, avoidTargets);
        const labelOverlapped = avoidLabels.some(prev => intersectArea(bestLabel, prev) > 0);
        placedLabelRects[i] = bestLabel;
        entry.labelRect = bestLabel;
        entry.labelOverlapped = labelOverlapped;
        binding.labelEl.style.display = 'inline-flex';
        binding.labelEl.style.left = bestLabel.x + 'px';
        binding.labelEl.style.top = bestLabel.y + 'px';
      }
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    try {
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('scroll', refresh);
        window.removeEventListener('resize', refresh);
      }
      window.visualViewport?.removeEventListener?.('resize', refresh);
      window.visualViewport?.removeEventListener?.('scroll', refresh);
    } catch {}
    try { root.remove?.(); } catch {}
  }

  root.__aapRefresh = refresh;
  root.__aapDispose = dispose;

  let mounted = false;
  try {
    if (resolvedTargets.length) {
      const modal = typeof document.querySelector === 'function' ? document.querySelector('dialog:modal') : null;
      const host = modal || document.body || document.documentElement;
      if (typeof host?.append === 'function') {
        host.append(root);
        mounted = true;
      } else if (typeof host?.appendChild === 'function') {
        host.appendChild(root);
        mounted = true;
      }
      if (typeof root.showPopover === 'function'
        && (modal || (typeof document.querySelector === 'function' && document.querySelector(':popover-open')))) {
        try {
          root.popover = 'manual';
          root.showPopover();
        } catch {}
      }
    }

    for (let i = 0; i < resolvedTargets.length; i++) {
      const { item, kind, el, rect } = resolvedTargets[i];
      const index = placed.length + 1;
      const palette = styles?.[item.severity] || styles?.bug || {};

      const boxEl = document.createElement('div');
      boxEl.setAttribute('data-aap-severity', item.severity);
      Object.assign(boxEl.style, {
        all: 'unset',
        position: posMode,
        left: `${Math.max(0, rect.x - 2)}px`,
        top: `${Math.max(0, rect.y - 2)}px`,
        width: `${Math.max(8, rect.width + 4)}px`,
        height: `${Math.max(8, rect.height + 4)}px`,
        border: `2px solid ${palette.border}`,
        background: palette.fill,
        borderRadius: '11px',
        boxSizing: 'border-box',
        boxShadow: '0 0 0 1px rgba(255,255,255,0.85)',
      });

      const labelEl = document.createElement('div');
      labelEl.setAttribute('data-aap-label', String(index));
      Object.assign(labelEl.style, {
        all: 'unset', boxSizing: 'border-box',
        position: posMode,
        left: '0',
        top: '0',
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        padding: '4px 10px 4px 4px',
        borderRadius: '999px',
        background: '#fff',
        color: '#1b2331',
        fontSize: '12px',
        fontWeight: '600',
        lineHeight: '1.2',
        maxWidth: labelMaxWidth() + 'px',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        boxShadow: '0 4px 15px #15182730',
      });

      const numEl = document.createElement('span');
      Object.assign(numEl.style, {
        all: 'unset', color: palette.text, lineHeight: '1',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '23px',
        height: '23px',
        borderRadius: '50%',
        background: palette.badge,
        fontSize: '12px',
        fontWeight: '700',
        flexShrink: '0',
      });
      numEl.textContent = String(index);

      const textEl = document.createElement('span');
      Object.assign(textEl.style, { all: 'unset', overflow: 'hidden', textOverflow: 'ellipsis' });
      textEl.textContent = item.label;
      labelEl.append(numEl, textEl);
      root.append(boxEl, labelEl);

      // Measure actual glyph widths (including CJK), keeping collision receipts in CSS pixels.
      const estLabelW = labelEl.offsetWidth || Math.min(labelMaxWidth(), 280, 43 + String(item.label || '').length * 12);
      const estLabelH = labelEl.offsetHeight || 31;
      const bestLabel = chooseLabel(rect, estLabelW, estLabelH, placedLabelRects, allTargetRects);
      const labelOverlapped = placedLabelRects.some(prev => intersectArea(bestLabel, prev) > 0);
      placedLabelRects.push(bestLabel);

      labelEl.style.left = bestLabel.x + 'px';
      labelEl.style.top = bestLabel.y + 'px';

      placed.push({
        index,
        severity: item.severity,
        label: item.label,
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        labelRect: bestLabel,
        labelOverlapped,
      });
      bindings.push({
        kind,
        item,
        el,
        rect: { ...rect },
        baseRect: kind === 'box'
          ? { x: item.box.x + sx, y: item.box.y + sy, width: item.box.width, height: item.box.height }
          : null,
        initialScrollX,
        initialScrollY,
        boxEl,
        labelEl,
        hole: holeEls[i] || null,
        estLabelW,
        estLabelH,
      });
    }
  } catch (error) {
    dispose();
    throw error;
  }

  if (!mounted) {
    dispose();
    return { placed, missing };
  }

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('scroll', refresh, { passive: true });
    window.addEventListener('resize', refresh, { passive: true });
  }
  window.visualViewport?.addEventListener?.('resize', refresh, { passive: true });
  window.visualViewport?.addEventListener?.('scroll', refresh, { passive: true });

  return { placed, missing };
}

export function clearAnnotationsInPage(containerId) {
  const node = document.getElementById(containerId);
  if (typeof node?.__aapDispose === 'function') node.__aapDispose();
  else node?.remove();
}
