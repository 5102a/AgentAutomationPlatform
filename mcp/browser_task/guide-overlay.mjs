export const GUIDE_CONTAINER_ID = '__aap_live_guide_root';

export const GUIDE_STYLE_THEME = {
  action: { border: '#38bdf8', glow: 'rgba(56,189,248,0.28)', badge: '#0284c7' },
  focus: { border: '#a855f7', glow: 'rgba(168,85,247,0.28)', badge: '#7e22ce' },
  warning: { border: '#f59e0b', glow: 'rgba(245,158,11,0.28)', badge: '#d97706' },
  ok: { border: '#10b981', glow: 'rgba(16,185,129,0.28)', badge: '#059669' },
};

/**
 * 在当前浏览器标签页内渲染实时 Onboarding 引导叠加层（严格 Tab 隔离、鼠标 100% 穿透）。
 * - markers: [{ selector?, box?: {x,y,width,height}, step?, title?, instruction?, style? }]
 * - banner: 底部居中步骤横幅
 * - interactiveNext: copilot 模式下在横幅右侧显示可点击的「已完成，下一步」按钮
 */
export function renderGuideInPage({ containerId, themes, markers, banner, interactiveNext }) {
  const existing = document.getElementById(containerId);
  if (existing) existing.remove();
  window.__aapGuideNextClicked = false;

  const root = document.createElement('div');
  root.id = containerId;
  root.setAttribute('aria-hidden', 'true');
  Object.assign(root.style, {
    all: 'initial',
    position: 'fixed',
    inset: '0',
    pointerEvents: 'none',
    zIndex: '2147483647',
    fontFamily: 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif',
  });

  const styleEl = document.createElement('style');
  styleEl.textContent = `
    @keyframes aapGuidePulse {
      0%, 100% { box-shadow: 0 0 0 3px var(--aap-glow, rgba(56,189,248,0.35)); }
      50% { box-shadow: 0 0 0 9px var(--aap-glow, rgba(56,189,248,0.12)); }
    }
  `;
  root.appendChild(styleEl);

  const placed = [];
  let idx = 0;
  for (const m of markers || []) {
    idx += 1;
    let rect = null;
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
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            rect = { x: r.left, y: r.top, width: r.width, height: r.height };
          }
        }
      } catch {}
    }
    if (!rect && m.box) {
      rect = { x: m.box.x, y: m.box.y, width: m.box.width, height: m.box.height };
    }
    if (!rect) continue;

    const theme = themes[m.style || 'action'] || themes.action;
    const boxEl = document.createElement('div');
    Object.assign(boxEl.style, {
      position: 'fixed',
      left: `${Math.round(rect.x - 4)}px`,
      top: `${Math.round(rect.y - 4)}px`,
      width: `${Math.round(Math.max(18, rect.width + 8))}px`,
      height: `${Math.round(Math.max(18, rect.height + 8))}px`,
      border: `2.5px solid ${theme.border}`,
      borderRadius: '8px',
      background: theme.glow.replace('0.28', '0.10'),
      pointerEvents: 'none',
      boxSizing: 'border-box',
      animation: 'aapGuidePulse 1.6s ease-in-out infinite',
    });
    boxEl.style.setProperty('--aap-glow', theme.glow);
    root.appendChild(boxEl);

    const badge = document.createElement('div');
    badge.textContent = m.step || String(idx);
    Object.assign(badge.style, {
      position: 'fixed',
      left: `${Math.max(6, Math.round(rect.x - 10))}px`,
      top: `${Math.max(6, Math.round(rect.y - 30))}px`,
      minWidth: '24px',
      height: '24px',
      padding: '0 7px',
      borderRadius: '12px',
      background: theme.badge,
      color: '#ffffff',
      fontSize: '12px',
      fontWeight: '700',
      lineHeight: '24px',
      textAlign: 'center',
      boxShadow: '0 2px 8px rgba(0,0,0,0.35)',
      pointerEvents: 'none',
    });
    root.appendChild(badge);

    if (m.title || m.instruction) {
      const card = document.createElement('div');
      const cardTop = rect.y + rect.height + 12 + 70 < window.innerHeight
        ? Math.round(rect.y + rect.height + 12)
        : Math.max(8, Math.round(rect.y - 78));
      const cardLeft = Math.max(8, Math.min(window.innerWidth - 320, Math.round(rect.x)));
      Object.assign(card.style, {
        position: 'fixed',
        left: `${cardLeft}px`,
        top: `${cardTop}px`,
        maxWidth: '300px',
        padding: '8px 12px',
        borderRadius: '8px',
        background: 'rgba(15, 23, 42, 0.94)',
        border: `1.5px solid ${theme.border}`,
        color: '#f8fafc',
        boxShadow: '0 6px 20px rgba(0,0,0,0.35)',
        pointerEvents: 'none',
      });
      if (m.title) {
        const t = document.createElement('div');
        t.textContent = m.title;
        Object.assign(t.style, { fontSize: '13px', fontWeight: '700', marginBottom: m.instruction ? '3px' : '0' });
        card.appendChild(t);
      }
      if (m.instruction) {
        const d = document.createElement('div');
        d.textContent = m.instruction;
        Object.assign(d.style, { fontSize: '12px', color: '#cbd5e1', lineHeight: '1.35' });
        card.appendChild(d);
      }
      root.appendChild(card);
    }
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

  if (banner || interactiveNext) {
    const bar = document.createElement('div');
    Object.assign(bar.style, {
      position: 'fixed',
      left: '50%',
      bottom: '18px',
      transform: 'translateX(-50%)',
      display: 'flex',
      alignItems: 'center',
      gap: '12px',
      padding: '9px 16px',
      borderRadius: '999px',
      background: 'rgba(15, 23, 42, 0.94)',
      border: '1.5px solid #38bdf8',
      color: '#f8fafc',
      fontSize: '13px',
      fontWeight: '600',
      boxShadow: '0 8px 24px rgba(0,0,0,0.4)',
      pointerEvents: interactiveNext ? 'auto' : 'none',
    });
    const span = document.createElement('span');
    span.textContent = banner || '请按高亮指引操作';
    bar.appendChild(span);

    if (interactiveNext) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '已完成，下一步';
      Object.assign(btn.style, {
        all: 'unset',
        padding: '4px 12px',
        borderRadius: '999px',
        background: '#0284c7',
        color: '#ffffff',
        fontSize: '12px',
        fontWeight: '700',
        cursor: 'pointer',
      });
      btn.addEventListener('click', e => {
        e.stopPropagation();
        window.__aapGuideNextClicked = true;
      });
      bar.appendChild(btn);
    }
    root.appendChild(bar);
  }

  (document.body || document.documentElement).appendChild(root);
  return { count: placed.length, placed };
}

export function clearGuideInPage(containerId) {
  const existing = document.getElementById(containerId);
  if (existing) existing.remove();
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
