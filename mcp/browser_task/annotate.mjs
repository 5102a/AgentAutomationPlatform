export const ANNOTATE_CONTAINER_ID = '__aap_ui_annotations';

export const SEVERITY_STYLES = {
  bug: { border: '#d92d20', fill: 'rgba(217, 45, 32, 0.12)', badge: '#d92d20', text: '#ffffff' },
  warning: { border: '#dc6803', fill: 'rgba(220, 104, 3, 0.12)', badge: '#dc6803', text: '#ffffff' },
  ok: { border: '#067647', fill: 'rgba(6, 118, 71, 0.12)', badge: '#067647', text: '#ffffff' },
  info: { border: '#155eef', fill: 'rgba(21, 94, 239, 0.12)', badge: '#155eef', text: '#ffffff' },
};

/**
 * 在浏览器页面上下文中执行的纯函数：根据 XPath / CSS 选择器 / 显式矩形绘制 UI 验收 / Bug 标注层。
 * 支持：
 * - fullPage: true（使用文档坐标叠加，配合整页长截图）
 * - spotlight: true（暗化遮罩聚焦标注区域）
 * - 自动标签防重叠排布（避免相邻缺陷胶囊互相遮挡）
 * 返回实际成功标注的条目列表（含目标 rect、标签 labelRect、碰撞标记与序号），便于回执与几何 IoU 校验。
 */
export function renderAnnotationsInPage(payload) {
  const { containerId, items, styles, fullPage = false, spotlight = false } = payload;
  document.getElementById(containerId)?.remove();
  const root = document.createElement('div');
  root.id = containerId;
  root.setAttribute('aria-hidden', 'true');

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const sx = fullPage ? (window.scrollX || 0) : 0;
  const sy = fullPage ? (window.scrollY || 0) : 0;
  const canvasW = fullPage ? Math.max(vw, document.documentElement?.scrollWidth || vw) : vw;
  const canvasH = fullPage ? Math.max(vh, document.documentElement?.scrollHeight || vh) : vh;
  const posMode = fullPage ? 'absolute' : 'fixed';

  Object.assign(root.style, {
    all: 'initial',
    position: posMode,
    left: '0',
    top: '0',
    width: `${canvasW}px`,
    height: `${canvasH}px`,
    pointerEvents: 'none',
    zIndex: '2147483647',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
  });

  const placed = [];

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
    const r = el.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return null;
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
    return { x: r.left + offsetX + sx, y: r.top + offsetY + sy, width: r.width, height: r.height };
  };

  const resolvedTargets = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    let rect = null;
    if (item.xpath) {
      const node = resolveDeepXPath(item.xpath);
      const el = node?.nodeType === 1 ? node : (node?.parentElement?.nodeType === 1 ? node.parentElement : null);
      if (el) rect = getElementTopRect(el);
    } else if (item.selector) {
      const el = queryDeepFirst(document, item.selector);
      if (el?.nodeType === 1) rect = getElementTopRect(el);
    } else if (item.box) {
      rect = { x: item.box.x + sx, y: item.box.y + sy, width: item.box.width, height: item.box.height };
    }
    if (rect) resolvedTargets.push({ item, rect });
  }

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
      hole.setAttribute('rx', '6');
      hole.setAttribute('fill', 'black');
      mask.appendChild(hole);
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

  const intersectArea = (a, b) => {
    const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
    const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
    return ix * iy;
  };
  const clampBox = (x, y, w, h) => ({
    x: Math.max(4, Math.min(Math.max(4, canvasW - w - 4), Math.round(x))),
    y: Math.max(4, Math.min(Math.max(4, canvasH - h - 4), Math.round(y))),
    width: Math.round(w),
    height: Math.round(h),
  });
  const placedLabelRects = [];
  const allTargetRects = resolvedTargets.map(t => t.rect);

  for (let i = 0; i < resolvedTargets.length; i++) {
    const { item, rect } = resolvedTargets[i];
    const index = placed.length + 1;
    const palette = styles[item.severity] || styles.bug;

    const boxEl = document.createElement('div');
    Object.assign(boxEl.style, {
      position: posMode,
      left: `${Math.max(0, rect.x - 2)}px`,
      top: `${Math.max(0, rect.y - 2)}px`,
      width: `${Math.max(8, rect.width + 4)}px`,
      height: `${Math.max(8, rect.height + 4)}px`,
      border: `2.5px solid ${palette.border}`,
      background: palette.fill,
      borderRadius: '4px',
      boxSizing: 'border-box',
      boxShadow: '0 0 0 1px rgba(255,255,255,0.85)',
    });

    const estLabelW = Math.min(280, Math.max(88, 38 + String(item.label || '').length * 10));
    const estLabelH = 26;
    const candidates = [
      clampBox(rect.x, rect.y - estLabelH - 6, estLabelW, estLabelH),
      clampBox(rect.x, rect.y + rect.height + 6, estLabelW, estLabelH),
      clampBox(rect.x + rect.width - estLabelW, rect.y - estLabelH - 6, estLabelW, estLabelH),
      clampBox(rect.x + rect.width - estLabelW, rect.y + rect.height + 6, estLabelW, estLabelH),
      clampBox(rect.x + rect.width + 8, rect.y, estLabelW, estLabelH),
      clampBox(rect.x - estLabelW - 8, rect.y, estLabelW, estLabelH),
      clampBox(rect.x, rect.y - (estLabelH + 6) * 2, estLabelW, estLabelH),
      clampBox(rect.x, rect.y + rect.height + estLabelH + 12, estLabelW, estLabelH),
    ];
    let bestLabel = candidates[0];
    let bestPenalty = Infinity;
    for (const cand of candidates) {
      let penalty = 0;
      for (const prev of placedLabelRects) penalty += intersectArea(cand, prev) * 10;
      for (const tr of allTargetRects) penalty += intersectArea(cand, tr);
      if (penalty < bestPenalty) {
        bestPenalty = penalty;
        bestLabel = cand;
        if (penalty === 0) break;
      }
    }
    const labelOverlapped = placedLabelRects.some(prev => intersectArea(bestLabel, prev) > 0);
    placedLabelRects.push(bestLabel);

    const labelEl = document.createElement('div');
    Object.assign(labelEl.style, {
      position: posMode,
      left: `${bestLabel.x}px`,
      top: `${bestLabel.y}px`,
      display: 'inline-flex',
      alignItems: 'center',
      gap: '6px',
      padding: '3px 8px 3px 4px',
      borderRadius: '999px',
      background: palette.badge,
      color: palette.text,
      fontSize: '12px',
      fontWeight: '600',
      lineHeight: '1.2',
      maxWidth: '280px',
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      boxShadow: '0 2px 8px rgba(0,0,0,0.28)',
    });

    const numEl = document.createElement('span');
    Object.assign(numEl.style, {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: '18px',
      height: '18px',
      borderRadius: '50%',
      background: 'rgba(255,255,255,0.22)',
      fontSize: '11px',
      fontWeight: '700',
      flexShrink: '0',
    });
    numEl.textContent = String(index);

    const textEl = document.createElement('span');
    textEl.textContent = item.label;
    labelEl.append(numEl, textEl);
    root.append(boxEl, labelEl);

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
  }

  if (placed.length > 0) {
    (document.body || document.documentElement).append(root);
  }
  return placed;
}

export function clearAnnotationsInPage(containerId) {
  document.getElementById(containerId)?.remove();
}
