export const ANNOTATE_CONTAINER_ID = '__aap_ui_annotations';

export const SEVERITY_STYLES = {
  bug: { border: '#d92d20', fill: 'rgba(217, 45, 32, 0.12)', badge: '#d92d20', text: '#ffffff' },
  warning: { border: '#dc6803', fill: 'rgba(220, 104, 3, 0.12)', badge: '#dc6803', text: '#ffffff' },
  ok: { border: '#067647', fill: 'rgba(6, 118, 71, 0.12)', badge: '#067647', text: '#ffffff' },
  info: { border: '#155eef', fill: 'rgba(21, 94, 239, 0.12)', badge: '#155eef', text: '#ffffff' },
};

/**
 * 在浏览器页面上下文中执行的纯函数：根据 XPath 或显式矩形绘制 UI 验收 / Bug 标注层。
 * 返回实际成功标注的条目列表（含视口坐标与序号），便于调用方回执校验。
 */
export function renderAnnotationsInPage(payload) {
  const { containerId, items, styles } = payload;
  document.getElementById(containerId)?.remove();
  const root = document.createElement('div');
  root.id = containerId;
  root.setAttribute('aria-hidden', 'true');
  Object.assign(root.style, {
    all: 'initial',
    position: 'fixed',
    inset: '0',
    pointerEvents: 'none',
    zIndex: '2147483647',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
  });

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const placed = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    let rect = null;
    if (item.xpath) {
      let node = null;
      try {
        node = document.evaluate(item.xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      } catch {}
      const el = node instanceof Element ? node : node?.parentElement;
      if (el instanceof Element) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          rect = { x: r.left, y: r.top, width: r.width, height: r.height };
        }
      }
    } else if (item.selector) {
      let el = null;
      try {
        el = document.querySelector(item.selector);
      } catch {}
      if (el instanceof Element) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          rect = { x: r.left, y: r.top, width: r.width, height: r.height };
        }
      }
    } else if (item.box) {
      rect = item.box;
    }
    if (!rect) continue;

    const index = placed.length + 1;
    const palette = styles[item.severity] || styles.bug;

    const boxEl = document.createElement('div');
    Object.assign(boxEl.style, {
      position: 'fixed',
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

    const labelEl = document.createElement('div');
    const placeBelow = rect.y < 34;
    const nearRight = rect.x > vw - 220;
    Object.assign(labelEl.style, {
      position: 'fixed',
      left: nearRight ? 'auto' : `${Math.max(4, Math.min(rect.x, vw - 240))}px`,
      right: nearRight ? `${Math.max(4, vw - (rect.x + rect.width))}px` : 'auto',
      top: placeBelow ? `${Math.min(vh - 28, rect.y + rect.height + 6)}px` : `${Math.max(4, rect.y - 28)}px`,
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
