/**
 * 页面上下文安全滚动工具（全部导出函数均为自包含纯函数，可直接传给 page.evaluate 序列化执行）。
 *
 * 解决的问题：
 * 1. 无条件调用 el.scrollIntoView({ block: 'center', inline: 'center' }) 会为了把右侧按钮/抽屉元素
 *    水平居中，强行改写外层 overflow: hidden 布局容器（如 Angular Material .app-side-nav-container）
 *    的 scrollLeft，导致整个网页向左偏移、最左侧被裁剪、最右侧留空且没有横向滚动条可恢复。
 * 2. 元素已在当前视口与可滚动祖先容器内完整可见时，跳过滚动避免无谓抖动；确实需要滚动时改用
 *    inline: 'nearest'，并在滚动前后按轴锁定所有 overflow-x/y: hidden 祖先（含 Shadow DOM 与同源
 *    iframe 外层文档及 html/body 视口传播），确保 hidden 布局壳的 scrollLeft/scrollTop 永不被篡改。
 */

export function scrollElementIntoViewSafe(el, options = {}) {
  if (!el || typeof el.scrollIntoView !== 'function') return false;
  const block = options?.block || 'center';
  const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);

  const axisVisible = (start, end, size, boundStart, boundEnd) => (
    size <= (boundEnd - boundStart)
      ? (start >= boundStart - 1 && end <= boundEnd + 1)
      : (start <= boundStart + 1 && end >= boundEnd - 1)
  );

  const nextAncestor = node => {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    try {
      const root = node.getRootNode?.();
      if (root && root.nodeType === 11 && root.host) return root.host;
    } catch {}
    return null;
  };

  const isVisible = () => {
    if (!win || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (!r || !(r.width > 0 && r.height > 0)) return false;
    const vw = win.innerWidth || doc?.documentElement?.clientWidth || 0;
    const vh = win.innerHeight || doc?.documentElement?.clientHeight || 0;
    if (vw <= 0 || vh <= 0) return false;
    if (!axisVisible(r.left, r.right, r.width, 0, vw) || !axisVisible(r.top, r.bottom, r.height, 0, vh)) {
      return false;
    }
    if (typeof win.getComputedStyle === 'function') {
      let cur = nextAncestor(el);
      while (cur && cur !== doc?.body && cur !== doc?.documentElement) {
        let cs = null;
        try { cs = win.getComputedStyle(cur); } catch {}
        if (cs) {
          const canY = /(auto|scroll|overlay)/.test(cs.overflowY) && cur.scrollHeight > cur.clientHeight + 1;
          const canX = /(auto|scroll|overlay)/.test(cs.overflowX) && cur.scrollWidth > cur.clientWidth + 1;
          if ((canY || canX) && typeof cur.getBoundingClientRect === 'function') {
            const cr = cur.getBoundingClientRect();
            if (canY && !axisVisible(r.top, r.bottom, r.height, cr.top, cr.bottom)) return false;
            if (canX && !axisVisible(r.left, r.right, r.width, cr.left, cr.right)) return false;
          }
        }
        cur = nextAncestor(cur);
      }
    }
    return true;
  };

  if (isVisible()) return false;

  const guards = [];
  const seen = new Set();
  const collectInDoc = (startNode, targetDoc, targetWin) => {
    if (!targetDoc || !targetWin || typeof targetWin.getComputedStyle !== 'function') return;
    const recordNode = node => {
      if (!node || node.nodeType !== 1 || seen.has(node)) return;
      seen.add(node);
      let cs = null;
      try { cs = targetWin.getComputedStyle(node); } catch {}
      if (!cs) return;
      let lockX = cs.overflowX === 'hidden';
      let lockY = cs.overflowY === 'hidden';
      if (node === targetDoc.scrollingElement && targetDoc.body && node !== targetDoc.body) {
        try {
          const bcs = targetWin.getComputedStyle(targetDoc.body);
          if (cs.overflowX === 'visible' && bcs?.overflowX === 'hidden') lockX = true;
          if (cs.overflowY === 'visible' && bcs?.overflowY === 'hidden') lockY = true;
        } catch {}
      }
      if (lockX || lockY) {
        guards.push({ node, lockX, lockY, left: Number(node.scrollLeft) || 0, top: Number(node.scrollTop) || 0 });
      }
    };
    let cur = nextAncestor(startNode);
    while (cur) {
      recordNode(cur);
      cur = nextAncestor(cur);
    }
    if (targetDoc.scrollingElement) recordNode(targetDoc.scrollingElement);
    if (targetDoc.documentElement) recordNode(targetDoc.documentElement);
    if (targetDoc.body) recordNode(targetDoc.body);
  };

  collectInDoc(el, doc, win);
  try {
    let curWin = win;
    while (curWin && curWin !== curWin.parent && curWin.frameElement) {
      const fe = curWin.frameElement;
      const pDoc = fe.ownerDocument;
      const pWin = pDoc?.defaultView;
      if (!pDoc || !pWin) break;
      collectInDoc(fe, pDoc, pWin);
      curWin = pWin;
    }
  } catch {}

  try {
    el.scrollIntoView({ block, inline: 'nearest', behavior: 'instant' });
  } finally {
    for (const g of guards) {
      try {
        if (g.lockX && (Number(g.node.scrollLeft) || 0) !== g.left) g.node.scrollLeft = g.left;
        if (g.lockY && (Number(g.node.scrollTop) || 0) !== g.top) g.node.scrollTop = g.top;
      } catch {}
    }
  }
  return true;
}

/**
 * 在页面内安全滚动并测量 CSS 选择器裁剪框（供 screenshot / browser_inspect / recording 共用）。
 */
export function measureClipSelectorInPage({ selector, includeScrollOffset = true, minSize = 1 }) {
  const el = document.querySelector(selector);
  if (!el) return null;
  const doc = el.ownerDocument || document;
  const win = doc.defaultView || window;
  const nextAncestor = node => {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    try {
      const root = node.getRootNode?.();
      if (root && root.nodeType === 11 && root.host) return root.host;
    } catch {}
    return null;
  };
  const axisVisible = (start, end, size, boundStart, boundEnd) => (
    size <= (boundEnd - boundStart)
      ? (start >= boundStart - 1 && end <= boundEnd + 1)
      : (start <= boundStart + 1 && end >= boundEnd - 1)
  );
  const preRect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  const vw = win.innerWidth || doc.documentElement?.clientWidth || 0;
  const vh = win.innerHeight || doc.documentElement?.clientHeight || 0;
  let visible = Boolean(
    preRect && preRect.width > 0 && preRect.height > 0 && vw > 0 && vh > 0
    && axisVisible(preRect.left, preRect.right, preRect.width, 0, vw)
    && axisVisible(preRect.top, preRect.bottom, preRect.height, 0, vh),
  );
  if (visible && typeof win.getComputedStyle === 'function') {
    let cur = nextAncestor(el);
    while (cur && cur !== doc.body && cur !== doc.documentElement) {
      let cs = null;
      try { cs = win.getComputedStyle(cur); } catch {}
      if (cs) {
        const canY = /(auto|scroll|overlay)/.test(cs.overflowY) && cur.scrollHeight > cur.clientHeight + 1;
        const canX = /(auto|scroll|overlay)/.test(cs.overflowX) && cur.scrollWidth > cur.clientWidth + 1;
        if (canY || canX) {
          const cr = cur.getBoundingClientRect();
          if ((canY && !axisVisible(preRect.top, preRect.bottom, preRect.height, cr.top, cr.bottom))
              || (canX && !axisVisible(preRect.left, preRect.right, preRect.width, cr.left, cr.right))) {
            visible = false;
            break;
          }
        }
      }
      cur = nextAncestor(cur);
    }
  }
  if (!visible && typeof el.scrollIntoView === 'function') {
    const guards = [];
    const seen = new Set();
    const recordNode = (node, targetDoc, targetWin) => {
      if (!node || node.nodeType !== 1 || seen.has(node) || typeof targetWin?.getComputedStyle !== 'function') return;
      seen.add(node);
      let cs = null;
      try { cs = targetWin.getComputedStyle(node); } catch {}
      if (!cs) return;
      let lockX = cs.overflowX === 'hidden';
      let lockY = cs.overflowY === 'hidden';
      if (node === targetDoc.scrollingElement && targetDoc.body && node !== targetDoc.body) {
        try {
          const bcs = targetWin.getComputedStyle(targetDoc.body);
          if (cs.overflowX === 'visible' && bcs?.overflowX === 'hidden') lockX = true;
          if (cs.overflowY === 'visible' && bcs?.overflowY === 'hidden') lockY = true;
        } catch {}
      }
      if (lockX || lockY) {
        guards.push({ node, lockX, lockY, left: Number(node.scrollLeft) || 0, top: Number(node.scrollTop) || 0 });
      }
    };
    let cur = nextAncestor(el);
    while (cur) { recordNode(cur, doc, win); cur = nextAncestor(cur); }
    recordNode(doc.scrollingElement, doc, win);
    recordNode(doc.documentElement, doc, win);
    recordNode(doc.body, doc, win);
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
  const r = el.getBoundingClientRect();
  if (!(r.width >= minSize && r.height >= minSize)) return null;
  if (includeScrollOffset) {
    return { x: Math.max(0, r.x + window.scrollX), y: Math.max(0, r.y + window.scrollY), width: r.width, height: r.height, scale: 1 };
  }
  return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: r.height };
}

/**
 * 在页面内安全滚动并解析 XPath（支持 Open Shadow DOM `//`）返回可见矩形或中心点。
 */
export function resolveXPathGeometryInPage({ xpath, mode = 'rect' }) {
  const evalStep = (root, seg) => {
    if (!root || !seg) return null;
    const doc = root.nodeType === 9 ? root : (root.ownerDocument || document);
    const expr = root.nodeType === 9 ? seg : (seg.startsWith('/') ? '.' + seg : './' + seg);
    try {
      const n = doc.evaluate(expr, root, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      if (n) return n;
    } catch {}
    return null;
  };
  let el = null;
  const shadowHopIdx = xpath.indexOf('//', 1);
  if (shadowHopIdx === -1) el = evalStep(document, xpath);
  else {
    const segs = [xpath.slice(0, shadowHopIdx), ...xpath.slice(shadowHopIdx + 2).split('//')];
    el = evalStep(document, segs[0]);
    for (let i = 1; i < segs.length && el; i += 1) {
      const host = el.nodeType === 3 ? el.parentElement : el;
      if (!host?.shadowRoot) { el = null; break; }
      el = evalStep(host.shadowRoot, segs[i]);
    }
  }
  if (el?.nodeType === 3) el = el.parentElement;
  if (!el || el.nodeType !== 1) return null;

  const doc = el.ownerDocument || document;
  const win = doc.defaultView || window;
  const nextAncestor = node => {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    try {
      const root = node.getRootNode?.();
      if (root && root.nodeType === 11 && root.host) return root.host;
    } catch {}
    return null;
  };
  const axisVisible = (start, end, size, boundStart, boundEnd) => (
    size <= (boundEnd - boundStart)
      ? (start >= boundStart - 1 && end <= boundEnd + 1)
      : (start <= boundStart + 1 && end >= boundEnd - 1)
  );
  const preRect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  const vw = win.innerWidth || doc.documentElement?.clientWidth || 0;
  const vh = win.innerHeight || doc.documentElement?.clientHeight || 0;
  let visible = Boolean(
    preRect && preRect.width > 0 && preRect.height > 0 && vw > 0 && vh > 0
    && axisVisible(preRect.left, preRect.right, preRect.width, 0, vw)
    && axisVisible(preRect.top, preRect.bottom, preRect.height, 0, vh),
  );
  if (visible && typeof win.getComputedStyle === 'function') {
    let cur = nextAncestor(el);
    while (cur && cur !== doc.body && cur !== doc.documentElement) {
      let cs = null;
      try { cs = win.getComputedStyle(cur); } catch {}
      if (cs) {
        const canY = /(auto|scroll|overlay)/.test(cs.overflowY) && cur.scrollHeight > cur.clientHeight + 1;
        const canX = /(auto|scroll|overlay)/.test(cs.overflowX) && cur.scrollWidth > cur.clientWidth + 1;
        if (canY || canX) {
          const cr = cur.getBoundingClientRect();
          if ((canY && !axisVisible(preRect.top, preRect.bottom, preRect.height, cr.top, cr.bottom))
              || (canX && !axisVisible(preRect.left, preRect.right, preRect.width, cr.left, cr.right))) {
            visible = false;
            break;
          }
        }
      }
      cur = nextAncestor(cur);
    }
  }
  if (!visible && typeof el.scrollIntoView === 'function') {
    const guards = [];
    const seen = new Set();
    const recordNode = node => {
      if (!node || node.nodeType !== 1 || seen.has(node) || typeof win.getComputedStyle !== 'function') return;
      seen.add(node);
      let cs = null;
      try { cs = win.getComputedStyle(node); } catch {}
      if (!cs) return;
      let lockX = cs.overflowX === 'hidden';
      let lockY = cs.overflowY === 'hidden';
      if (node === doc.scrollingElement && doc.body && node !== doc.body) {
        try {
          const bcs = win.getComputedStyle(doc.body);
          if (cs.overflowX === 'visible' && bcs?.overflowX === 'hidden') lockX = true;
          if (cs.overflowY === 'visible' && bcs?.overflowY === 'hidden') lockY = true;
        } catch {}
      }
      if (lockX || lockY) {
        guards.push({ node, lockX, lockY, left: Number(node.scrollLeft) || 0, top: Number(node.scrollTop) || 0 });
      }
    };
    let cur = nextAncestor(el);
    while (cur) { recordNode(cur); cur = nextAncestor(cur); }
    recordNode(doc.scrollingElement);
    recordNode(doc.documentElement);
    recordNode(doc.body);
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
  const r = el.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0)) return null;
  if (mode === 'center') {
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}
