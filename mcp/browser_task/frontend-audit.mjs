export const COORD_GRID_CONTAINER_ID = '__aap_coord_grid_overlay';

/**
 * 解析 CSS rgb()/rgba() 字符串为 { r, g, b, a }。
 */
export function parseRgbaColor(cssColor) {
  if (typeof cssColor !== 'string') return null;
  const m = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(cssColor.trim());
  if (!m) return null;
  const r = Math.max(0, Math.min(255, Number(m[1])));
  const g = Math.max(0, Math.min(255, Number(m[2])));
  const b = Math.max(0, Math.min(255, Number(m[3])));
  let a = 1;
  if (m[4] !== undefined) {
    a = m[4].endsWith('%') ? Number(m[4].slice(0, -1)) / 100 : Number(m[4]);
    a = Math.max(0, Math.min(1, Number.isFinite(a) ? a : 1));
  }
  return { r, g, b, a };
}

/**
 * 标准 Porter-Duff source-over alpha 合成：将前景 fg 叠在背景 bg 之上。
 */
export function compositeRgba(fg, bg) {
  const a = fg.a + bg.a * (1 - fg.a);
  if (a <= 0) return { r: 255, g: 255, b: 255, a: 0 };
  return {
    r: Math.round((fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a),
    g: Math.round((fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a),
    b: Math.round((fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a),
    a,
  };
}

/**
 * 计算两个 RGB 颜色的 WCAG 2.1 对比度（1..21）。
 */
export function wcagContrastRatio(c1, c2) {
  const linear = ch => {
    const s = ch / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const lum = c => 0.2126 * linear(c.r) + 0.7152 * linear(c.g) + 0.0722 * linear(c.b);
  const l1 = lum(c1);
  const l2 = lum(c2);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}

/**
 * 在浏览器页面内临时渲染半透明坐标标尺网格（主线 + 半步细线 + 边缘与交点坐标标牌），
 * 同时返回视口尺寸与所有可见 Canvas/SVG 元素的精确 CSS 视口边界框，供视觉坐标交互直接对齐。
 */
export function renderCoordinateGridInPage({ containerId = '__aap_coord_grid_overlay', step = 100 } = {}) {
  document.getElementById(containerId)?.remove();
  const root = document.createElement('div');
  root.id = containerId;
  root.setAttribute('aria-hidden', 'true');
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const spacing = Math.max(40, Math.min(400, Number(step) || 100));
  const halfStep = Math.round(spacing / 2);
  Object.assign(root.style, {
    all: 'initial',
    position: 'fixed',
    inset: '0',
    pointerEvents: 'none',
    zIndex: '2147483646',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  });

  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('width', String(vw));
  svg.setAttribute('height', String(vh));
  Object.assign(svg.style, { position: 'fixed', inset: '0', pointerEvents: 'none' });

  const addLine = (x1, y1, x2, y2, major) => {
    const line = document.createElementNS(svgNS, 'line');
    line.setAttribute('x1', String(x1));
    line.setAttribute('y1', String(y1));
    line.setAttribute('x2', String(x2));
    line.setAttribute('y2', String(y2));
    line.setAttribute('stroke', major ? 'rgba(239, 68, 68, 0.34)' : 'rgba(59, 130, 246, 0.16)');
    line.setAttribute('stroke-width', '1');
    if (major) line.setAttribute('stroke-dasharray', '4,4');
    else line.setAttribute('stroke-dasharray', '2,4');
    svg.appendChild(line);
  };

  const addBadge = (text, left, top, subtle = false) => {
    const lbl = document.createElement('div');
    lbl.textContent = text;
    Object.assign(lbl.style, {
      position: 'fixed',
      left: `${left}px`,
      top: `${top}px`,
      padding: '1px 3px',
      borderRadius: '3px',
      background: subtle ? 'rgba(15, 23, 42, 0.52)' : 'rgba(15, 23, 42, 0.78)',
      color: '#f8fafc',
      fontSize: subtle ? '9px' : '10px',
      lineHeight: '1.1',
    });
    root.appendChild(lbl);
  };

  for (let x = halfStep; x < vw; x += halfStep) {
    const major = x % spacing === 0;
    addLine(x, 0, x, vh, major);
    if (major) addBadge(String(x), x + 2, 2, false);
  }
  for (let y = halfStep; y < vh; y += halfStep) {
    const major = y % spacing === 0;
    addLine(0, y, vw, y, major);
    if (major) addBadge(String(y), 2, y + 2, false);
  }
  // 在主要交点标注 (x,y) 轻量坐标，保证 clipSelector 局部截图内同样清晰可读
  const crossStep = Math.max(spacing, 100);
  for (let x = crossStep; x < vw - 36; x += crossStep * 2) {
    for (let y = crossStep; y < vh - 16; y += crossStep * 2) {
      addBadge(`${x},${y}`, x + 2, y + 2, true);
    }
  }

  root.appendChild(svg);
  (document.body || document.documentElement).appendChild(root);

  const canvases = [];
  for (const el of Array.from(document.querySelectorAll('canvas, svg'))) {
    if (el.closest?.(`#${containerId}`)) continue;
    const rect = el.getBoundingClientRect?.();
    if (!rect || rect.width < 24 || rect.height < 24) continue;
    const tag = el.tagName.toLowerCase();
    const sel = el.id ? `#${el.id}` : tag;
    canvases.push({
      tag,
      selector: sel,
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      ...(tag === 'canvas' ? { intrinsicSize: { width: el.width, height: el.height } } : {}),
    });
    if (canvases.length >= 12) break;
  }

  return {
    viewport: { width: vw, height: vh },
    scroll: { x: Math.round(window.scrollX || 0), y: Math.round(window.scrollY || 0) },
    step: spacing,
    subStep: halfStep,
    coordinateSpace: 'CSS viewport pixels (use directly with pointer_click/pointer_drag)',
    ...(canvases.length > 0 ? { canvases } : {}),
  };
}

export function clearCoordinateGridInPage(containerId = '__aap_coord_grid_overlay') {
  document.getElementById(containerId)?.remove();
}

/**
 * 轻量单次页面态遥测：在同一次 page.evaluate 中同时采集访问门禁、可见 alert/status/dialog、
 * 内部大尺寸可滚动容器（如虚拟列表/侧栏）以及累计布局偏移（CLS），零额外 CDP 往返。
 */
export function capturePageStateTelemetryInPage() {
  const isVis = el => {
    if (!el || el.nodeType !== 1) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 4 && r.height >= 4;
  };
  const normText = (el, maxLen = 160) => (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
  const shortSel = el => {
    if (el.id) return `#${el.id}`;
    const tag = el.tagName.toLowerCase();
    const cls = typeof el.className === 'string'
      ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.')
      : '';
    return cls ? `${tag}.${cls}` : tag;
  };

  let layoutShift = { cls: 0, shiftCount: 0, recentShifts: [] };
  try {
    const isSyntheticClsTime = ts => {
      const wins = window.__aapIgnoreClsWindows;
      if (!Array.isArray(wins) || wins.length === 0) return false;
      const t = Number(ts || 0);
      for (let i = 0; i < wins.length; i += 1) {
        const w = wins[i];
        if (w && t >= w[0] && t <= w[1]) return true;
      }
      return false;
    };
    // 按 Web Vitals 标准 Session Window（相邻间隔 <= 1000ms、单窗口总跨度 <= 5000ms）计算 CLS，
    // 过滤 AAP 自身视口矩阵/样式注入等合成环境切换窗口触发的非真实位移，pagehide 时清理 PerformanceObserver 防泄漏。
    const computeSessionWindowCls = entries => {
      const valid = [];
      for (const e of entries || []) {
        if (!e || e.hadRecentInput || typeof e.value !== 'number' || !(e.value > 0)) continue;
        const startTime = Number(e.startTime || 0);
        if (isSyntheticClsTime(startTime)) continue;
        valid.push({ startTime, value: e.value });
      }
      valid.sort((a, b) => a.startTime - b.startTime);
      let maxWindow = 0;
      let curWindow = 0;
      let winStart = 0;
      let prevTime = 0;
      for (const e of valid) {
        if (curWindow === 0 || (e.startTime - prevTime <= 1000 && e.startTime - winStart <= 5000)) {
          if (curWindow === 0) winStart = e.startTime;
          curWindow += e.value;
        } else {
          curWindow = e.value;
          winStart = e.startTime;
        }
        prevTime = e.startTime;
        if (curWindow > maxWindow) maxWindow = curWindow;
      }
      return {
        cls: Math.round(maxWindow * 10000) / 10000,
        shiftCount: valid.length,
        recentShifts: valid.slice(-3).map(e => ({
          value: Math.round(e.value * 10000) / 10000,
          startTime: Math.round(e.startTime),
        })),
      };
    };
    const pushDedupEntry = (state, entry) => {
      if (!entry || entry.hadRecentInput || typeof entry.value !== 'number' || !(entry.value > 0)) return;
      const key = `${Math.round(Number(entry.startTime || 0) * 100)}:${Math.round(entry.value * 1000000)}`;
      if (state.seenKeys.has(key)) return;
      state.seenKeys.add(key);
      state.entries.push({ startTime: Number(entry.startTime || 0), value: entry.value, hadRecentInput: false });
      if (state.entries.length > 500) state.entries.shift();
    };
    if (!window.__aapClsState) {
      const state = { entries: [], seenKeys: new Set(), observer: null };
      if (typeof performance?.getEntriesByType === 'function') {
        for (const e of performance.getEntriesByType('layout-shift') || []) pushDedupEntry(state, e);
      }
      if (typeof PerformanceObserver === 'function') {
        const obs = new PerformanceObserver(list => {
          for (const entry of list.getEntries()) pushDedupEntry(state, entry);
        });
        obs.observe({ type: 'layout-shift', buffered: true });
        state.observer = obs;
        const cleanupObs = () => {
          try { obs.disconnect(); } catch {}
          if (window.__aapClsState === state) state.observer = null;
        };
        window.addEventListener?.('pagehide', cleanupObs, { once: true });
      }
      window.__aapClsState = state;
    } else if (typeof performance?.getEntriesByType === 'function') {
      for (const e of performance.getEntriesByType('layout-shift') || []) pushDedupEntry(window.__aapClsState, e);
    }
    const computed = computeSessionWindowCls(window.__aapClsState.entries);
    window.__aapClsState.cls = computed.cls;
    window.__aapClsState.shiftCount = computed.shiftCount;
    layoutShift = computed;
  } catch {}

  const cssEsc = val => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
    ? CSS.escape(String(val))
    : String(val).replace(/[^a-zA-Z0-9_-]/g, ch => `\\${ch}`);
  const shortSelSafe = el => {
    if (el.id) return `#${cssEsc(el.id)}`;
    const tag = el.tagName.toLowerCase();
    const cls = typeof el.className === 'string'
      ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).map(cssEsc).join('.')
      : '';
    return cls ? `${tag}.${cls}` : tag;
  };

  // 定向语义查询（穿透开放 Shadow DOM），避免大页面 2500 节点截断漏掉挂载在 <body> 尾部的 Portal 弹窗、alert 或门禁控件
  const collectShadowRoots = (docRoot, maxRoots = 120) => {
    const roots = [docRoot];
    const queue = [docRoot];
    while (queue.length > 0 && roots.length < maxRoots) {
      const cur = queue.shift();
      let hosts = [];
      try { hosts = cur.querySelectorAll('*'); } catch {}
      for (let i = 0; i < hosts.length && roots.length < maxRoots; i += 1) {
        const sr = hosts[i].shadowRoot;
        if (sr) {
          roots.push(sr);
          queue.push(sr);
        }
      }
    }
    return roots;
  };
  const activeRoots = collectShadowRoots(document);
  const queryTargeted = sel => {
    const out = [];
    const seen = new Set();
    for (const r of activeRoots) {
      let list = [];
      try { list = r.querySelectorAll(sel); } catch {}
      for (let i = 0; i < list.length; i += 1) {
        const el = list[i];
        if (!seen.has(el)) {
          seen.add(el);
          out.push(el);
        }
      }
    }
    return out;
  };

  const labelTextFor = input => {
    const parts = [];
    if (input.id) {
      const rootNode = input.getRootNode?.() || document;
      const lbl = rootNode.querySelector?.(`label[for="${cssEsc(input.id)}"]`);
      if (lbl) parts.push(lbl.innerText || lbl.textContent || '');
    }
    const wrap = input.closest?.('label');
    if (wrap) parts.push(wrap.innerText || wrap.textContent || '');
    return parts.join(' ');
  };
  const pwInputs = queryTargeted('input[type="password"]').filter(isVis);
  const otpRe = /\b(?:mfa|2fa|otp|totp|two[- _]?factor|second[- _]?factor|verification[- _]?code|passcode|one[- _]?time)\b|动态口令|验证码|安全码|二次验证/i;
  const otpInputs = queryTargeted('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]):not([type="password"]):not([type="file"])')
    .filter(el => {
      if (!isVis(el)) return false;
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      if (ac === 'one-time-code') return true;
      const hint = [el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('name'), el.id, labelTextFor(el)].filter(Boolean).join(' ');
      return otpRe.test(hint);
    });
  const captchaIframe = queryTargeted('iframe').find(el => {
    if (!isVis(el)) return false;
    const src = (el.getAttribute('src') || '') + ' ' + (el.getAttribute('title') || '');
    return /recaptcha|hcaptcha|turnstile|captcha/i.test(src);
  });

  // 收紧密码框门禁启发式：区分真正的登录/重新认证门禁与已登录态的改密/账户设置/系统密钥配置表单
  const isPasswordSettingsForm = (anchorPw, scope) => {
    const scopePws = scope ? Array.from(scope.querySelectorAll?.('input[type="password"]') || []).filter(isVis) : pwInputs;
    const hasNewPwAutocomplete = scopePws.some(inp => (inp.getAttribute('autocomplete') || '').toLowerCase() === 'new-password');
    const pwHints = scopePws.map(inp => [
      inp.name, inp.id, inp.getAttribute('placeholder'), inp.getAttribute('aria-label'), labelTextFor(inp),
    ].filter(Boolean).join(' ')).join(' ');
    const scopeHeading = (scope?.querySelector?.('h1,h2,h3,[role="heading"]')?.innerText || document.title || '').replace(/\s+/g, ' ').trim();
    const submitTexts = scope
      ? Array.from(scope.querySelectorAll?.('button,input[type="submit"]') || []).map(b => (b.innerText || b.value || '').trim()).join(' ')
      : '';
    const loginCueRe = /\b(?:sign\s*in|log\s*in|login|signin|sso|authenticate|session\s*expired|re-?authenticate|unlock)\b|请登录|重新登录|登录账号|立即登录|账号登录|会话过期/i;
    const settingsCueRe = /\b(?:change\s*password|update\s*password|reset\s*password|set\s*password|new\s*password|confirm\s*password|current\s*password|old\s*password|password\s*settings|security\s*settings|account\s*settings|profile\s*settings|create\s*user|add\s*user|database|smtp|webhook|api\s*key|secret\s*key)\b|修改密码|更改密码|设置密码|重设密码|当前密码|旧密码|新密码|确认密码|安全设置|账户设置|个人设置|新建用户|数据库配置/i;
    const pathLooksAuth = /\/(?:login|signin|sign-in|auth|sso|oauth)\b/i.test(location.pathname || '');
    const hasLoginCue = pathLooksAuth || loginCueRe.test(`${scopeHeading} ${submitTexts}`);
    const hasSettingsCue = hasNewPwAutocomplete || scopePws.length >= 2 || settingsCueRe.test(`${scopeHeading} ${pwHints} ${submitTexts}`);
    if (hasSettingsCue && !hasLoginCue) return true;
    // 无登录语境且页面同时存在显著导航/侧栏（表明处于已登录应用内部配置页）
    const hasAppNav = Boolean(document.querySelector('nav,[role="navigation"],aside')) && !anchorPw.closest?.('[role="dialog"],[role="alertdialog"],dialog');
    if (hasAppNav && !hasLoginCue) return true;
    return false;
  };

  let accessGate = null;
  if (otpInputs.length > 0 || captchaIframe || pwInputs.length > 0) {
    const anchor = otpInputs[0] || pwInputs[0] || captchaIframe;
    const dialog = anchor.closest?.('[role="dialog"], [role="alertdialog"], dialog');
    const scope = dialog || anchor.closest?.('form') || document.body;
    const onlyPassword = otpInputs.length === 0 && !captchaIframe;
    if (!onlyPassword || !isPasswordSettingsForm(pwInputs[0], scope)) {
      const heading = (scope?.querySelector?.('h1,h2,h3,[role="heading"]')?.innerText || document.title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      const kind = captchaIframe && otpInputs.length === 0 && pwInputs.length === 0 ? 'captcha' : (otpInputs.length > 0 ? 'mfa' : 'login');
      accessGate = {
        kind,
        inModal: Boolean(dialog),
        hasPassword: pwInputs.length > 0,
        hasOtp: otpInputs.length > 0,
        ...(captchaIframe ? { hasCaptcha: true } : {}),
        ...(heading ? { heading } : {}),
      };
    }
  }

  const alerts = [];
  const seenAlerts = new Set();
  for (const el of queryTargeted('[role="alert"],[role="status"],[aria-live="assertive"],[aria-live="polite"]')) {
    if (!isVis(el)) continue;
    const txt = normText(el, 160);
    if (!txt || seenAlerts.has(txt)) continue;
    seenAlerts.add(txt);
    alerts.push(txt);
    if (alerts.length >= 4) break;
  }

  const dialogs = [];
  const seenDialogs = new Set();
  for (const el of queryTargeted('[role="dialog"],[role="alertdialog"],dialog[open]')) {
    if (!isVis(el)) continue;
    const label = (el.getAttribute?.('aria-label') || el.querySelector?.('h1,h2,h3,[role="heading"]')?.innerText || normText(el, 80) || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!label || seenDialogs.has(label)) continue;
    seenDialogs.add(label);
    dialogs.push(label);
    if (dialogs.length >= 3) break;
  }

  const scrollables = [];
  const scrollSeen = new Set();
  const scrollCandidates = [
    ...queryTargeted('[role="grid"],[role="table"],table,[aria-rowcount],[data-total-rows],[style*="overflow"],main,aside,section'),
  ];
  // 补充限量通用容器扫描以发现无语义 class 滚动区
  let extraScanned = 0;
  for (const el of document.querySelectorAll('div,ul,ol')) {
    if (extraScanned >= 1200) break;
    extraScanned += 1;
    if ((el.scrollHeight || 0) > (el.clientHeight || 0) + 120 && (el.clientHeight || 0) >= 80) {
      scrollCandidates.push(el);
    }
  }
  for (const el of scrollCandidates) {
    if (scrollSeen.has(el)) continue;
    scrollSeen.add(el);
    if (el === document.documentElement || el === document.body) continue;
    if (el.id === '__aap_coord_grid_overlay' || el.id === '__aap_ui_annotations' || el.id === '__aap_live_guide_root') continue;
    if (!isVis(el)) continue;
    const ch = el.clientHeight || 0;
    const sh = el.scrollHeight || 0;
    if (ch < 80 || sh <= ch + 120) continue;
    const st = window.getComputedStyle(el);
    if (!/(auto|scroll|overlay)/.test(st.overflowY || '')) continue;
    const top = Math.round(el.scrollTop || 0);
    const maxScroll = Math.max(1, sh - ch);
    const gridEl = el.matches?.('[role="grid"],[role="table"],table,[aria-rowcount],[data-total-rows]')
      ? el
      : el.querySelector?.('[role="grid"],[role="table"],table,[aria-rowcount],[data-total-rows]');
    const rawTotalRows = Number(gridEl?.getAttribute?.('aria-rowcount') || gridEl?.getAttribute?.('data-total-rows') || 0);
    const visibleRows = gridEl ? gridEl.querySelectorAll?.('[role="row"], tbody tr').length || 0 : 0;
    scrollables.push({
      selector: shortSelSafe(el),
      scrollTop: top,
      scrollHeight: Math.round(sh),
      clientHeight: Math.round(ch),
      scrollPct: Math.min(100, Math.round((top / maxScroll) * 100)),
      ...(Number.isFinite(rawTotalRows) && rawTotalRows > visibleRows && visibleRows > 0
        ? { visibleRows, totalRows: rawTotalRows }
        : {}),
    });
  }
  scrollables.sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight));

  const formErrors = [];
  const seenFormErrors = new Set();
  for (const el of queryTargeted('input,select,textarea')) {
    if (!isVis(el)) continue;
    const ariaInvalid = el.getAttribute?.('aria-invalid') === 'true';
    const nativeInvalid = Boolean(
      el.validity
      && el.validity.valid === false
      && el.validationMessage
      && (String(el.value || '').length > 0 || (() => { try { return el.matches(':user-invalid'); } catch { return false; } })()),
    );
    if (!ariaInvalid && !nativeInvalid) continue;
    const fieldName = (el.getAttribute?.('aria-label') || el.name || el.id || el.placeholder || el.tagName.toLowerCase()).trim().slice(0, 40);
    let reason = '';
    const errId = el.getAttribute?.('aria-errormessage');
    if (errId) {
      const rootNode = el.getRootNode?.() || document;
      const errNode = rootNode.getElementById?.(errId.split(/\s+/)[0]);
      if (errNode) reason = normText(errNode, 90);
    }
    if (!reason && el.validationMessage) reason = String(el.validationMessage).replace(/\s+/g, ' ').trim().slice(0, 90);
    const summary = reason ? `${fieldName}: ${reason}` : `${fieldName}: invalid`;
    if (seenFormErrors.has(summary)) continue;
    seenFormErrors.add(summary);
    formErrors.push(summary);
    if (formErrors.length >= 3) break;
  }

  let hasBusyIndicator = false;
  for (const el of queryTargeted('[aria-busy="true"],[role="progressbar"]')) {
    if (isVis(el)) {
      hasBusyIndicator = true;
      break;
    }
  }

  return {
    accessGate,
    alerts,
    dialogs,
    formErrors,
    scrollables: scrollables.slice(0, 3),
    layoutShift,
    hasBusyIndicator,
  };
}

/**
 * 将动作前后的页面态增量（URL/Hash 变更、新增 alert/toast、打开弹层、CLS 跳变、内部可滚动容器）
 * 压缩为极短高信号前缀，直接随快照返回给模型，避免浪费轮次猜状态。
 */
export function formatStateDeltaBanner({ prevState = null, nextState = null, prevUrl = null, nextUrl = null, hasNewErrors = false } = {}) {
  const lines = [];
  if (prevUrl && nextUrl && prevUrl !== nextUrl) {
    lines.push(`[STATE DELTA — URL CHANGED: ${prevUrl} -> ${nextUrl}]`);
  }
  if (nextState) {
    const prevAlerts = new Set(Array.isArray(prevState?.alerts) ? prevState.alerts : []);
    const newAlerts = (nextState.alerts || []).filter(t => t && !prevAlerts.has(t));
    for (const msg of newAlerts.slice(0, 2)) {
      lines.push(`[STATE DELTA — ALERT/STATUS: "${msg}"]`);
    }
    const prevDialogs = new Set(Array.isArray(prevState?.dialogs) ? prevState.dialogs : []);
    const nextDialogs = new Set(Array.isArray(nextState.dialogs) ? nextState.dialogs : []);
    const newDialogs = (nextState.dialogs || []).filter(d => d && !prevDialogs.has(d));
    for (const dlg of newDialogs.slice(0, 2)) {
      lines.push(`[STATE DELTA — DIALOG OPENED: "${dlg}"]`);
    }
    const closedDialogs = (prevState?.dialogs || []).filter(d => d && !nextDialogs.has(d));
    for (const dlg of closedDialogs.slice(0, 2)) {
      lines.push(`[STATE DELTA — DIALOG CLOSED: "${dlg}"${hasNewErrors ? ' (with new runtime/network errors — inspect above)' : ' (clean, 0 new errors)'}]`);
    }
    const prevFormErrors = new Set(Array.isArray(prevState?.formErrors) ? prevState.formErrors : []);
    const newFormErrors = (nextState.formErrors || []).filter(e => e && !prevFormErrors.has(e));
    for (const fe of newFormErrors.slice(0, 2)) {
      lines.push(`[STATE DELTA — FORM VALIDATION: "${fe}"]`);
    }
    const prevCls = Number(prevState?.layoutShift?.cls || 0);
    const nextCls = Number(nextState.layoutShift?.cls || 0);
    if (nextCls >= 0.08 && (nextCls - prevCls >= 0.04 || !prevState)) {
      lines.push(`[STATE DELTA — LAYOUT SHIFT DETECTED: CLS=${nextCls} (${nextState.layoutShift?.shiftCount || 1} unprompted shift(s))]`);
    }
    const bigScrolls = (nextState.scrollables || []).filter(s => s.scrollHeight >= s.clientHeight * 2 || (s.totalRows && s.totalRows > (s.visibleRows || 0)));
    if (bigScrolls.length > 0) {
      const desc = bigScrolls.slice(0, 2)
        .map(s => `${s.selector} scrollTop=${s.scrollTop}/${s.scrollHeight}px (${s.scrollPct}%, view=${s.clientHeight}px${s.totalRows ? `, rows=${s.visibleRows}/${s.totalRows}` : ''})`)
        .join('; ');
      lines.push(`[SCROLLABLE CONTAINER: ${desc} — prefer filter/search controls if present, or scroll with deltaY=1200..2400 instead of tiny steps.]`);
    }
  }
  return lines.length > 0 ? lines.join('\n') + '\n' : '';
}

/**
 * 在浏览器页面上下文中执行的自包含只读前端盲审 & 硬审美体检函数。
 * 一次性输出：
 * - 全树遍历：主文档 + Open Shadow DOM（`host >>> selector`）+ 同源 `<iframe>`（`iframe >>> selector`）
 * - 布局缺陷（整页与子帧横向溢出、文本裁切/元素溢出、几何重叠与 `elementFromPoint` 真实层叠点击遮挡、裂图/比例畸变）
 * - 可读性与无障碍（跨 Shadow Host 合成真实背景后的 WCAG 2.1 对比度告警、缺文案按钮/缺 alt 图片/过小点击热区）
 * - 硬审美 Design Token 摘要（字号/字族/颜色/圆角/内边距分布、4px/8px 栅格偏离、同级元素微对齐漂移）
 */
export function runFrontendAuditInPage(options = {}) {
  const maxPerCategory = Math.max(5, Math.min(50, Number(options.maxIssuesPerCategory) || 20));
  const includeDesignTokens = options.includeDesignTokens !== false;
  const includeShadow = options.includeShadow !== false;
  const includeIframes = options.includeIframes !== false;
  const rootSelector = typeof options.scopeSelector === 'string' && options.scopeSelector.trim()
    ? options.scopeSelector.trim()
    : null;
  const scopeRoot = rootSelector ? document.querySelector(rootSelector) : (document.body || document.documentElement);
  if (!scopeRoot) {
    return { error: `Scope selector "${rootSelector}" did not match any element.` };
  }

  const topVw = window.innerWidth;
  const topVh = window.innerHeight;
  const docEl = document.documentElement;
  const docOverflowPx = Math.max(0, Math.round((docEl?.scrollWidth || 0) - topVw));

  const colorCache = new Map();
  let colorCtx = null;
  const parseModernColorWithCanvas = raw => {
    if (colorCache.has(raw)) return colorCache.get(raw);
    try {
      if (!colorCtx && typeof document.createElement === 'function') {
        const cvs = document.createElement('canvas');
        cvs.width = 1;
        cvs.height = 1;
        colorCtx = cvs.getContext?.('2d', { willReadFrequently: true }) || null;
      }
      if (!colorCtx) { colorCache.set(raw, null); return null; }
      colorCtx.clearRect(0, 0, 1, 1);
      colorCtx.fillStyle = 'rgba(0, 0, 0, 0)';
      colorCtx.fillStyle = raw;
      colorCtx.fillRect(0, 0, 1, 1);
      const data = colorCtx.getImageData(0, 0, 1, 1).data;
      const parsed = { r: data[0], g: data[1], b: data[2], a: Math.round((data[3] / 255) * 1000) / 1000 };
      colorCache.set(raw, parsed);
      return parsed;
    } catch {
      colorCache.set(raw, null);
      return null;
    }
  };
  const parseRgba = str => {
    if (typeof str !== 'string') return null;
    const trimmed = str.trim();
    if (!trimmed) return null;
    if (trimmed === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
    const m = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(trimmed);
    if (m) {
      let a = 1;
      if (m[4] !== undefined) {
        a = m[4].endsWith('%') ? Number(m[4].slice(0, -1)) / 100 : Number(m[4]);
        a = Math.max(0, Math.min(1, Number.isFinite(a) ? a : 1));
      }
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a };
    }
    // 1x1 Canvas 兜底解析现代 CSS 颜色空间：oklch() / oklab() / color(srgb ...) / color(display-p3 ...) / hsl()
    if (/^(?:oklch|oklab|lab|lch|color|hsla?)\(/i.test(trimmed)) {
      return parseModernColorWithCanvas(trimmed);
    }
    return null;
  };
  const composite = (fg, bg) => {
    const a = fg.a + bg.a * (1 - fg.a);
    if (a <= 0) return { r: 255, g: 255, b: 255, a: 1 };
    return {
      r: Math.round((fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a),
      g: Math.round((fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a),
      b: Math.round((fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a),
      a,
    };
  };
  const contrast = (c1, c2) => {
    const lin = ch => {
      const s = ch / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    const l1 = 0.2126 * lin(c1.r) + 0.7152 * lin(c1.g) + 0.0722 * lin(c1.b);
    const l2 = 0.2126 * lin(c2.r) + 0.7152 * lin(c2.g) + 0.0722 * lin(c2.b);
    return Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
  };
  const fmtRgb = c => `rgb(${c.r}, ${c.g}, ${c.b})`;
  const cssEsc = val => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
    ? CSS.escape(String(val))
    : String(val).replace(/[^a-zA-Z0-9_-]/g, ch => `\\${ch}`);
  const attrEsc = val => String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const buildLocalSelector = el => {
    if (!el || el.nodeType !== 1) return '';
    const tag = el.tagName.toLowerCase();
    if (el.id) return `#${cssEsc(el.id)}`;
    const dataTestId = el.getAttribute('data-testid');
    if (dataTestId) return `${tag}[data-testid="${attrEsc(dataTestId)}"]`;
    const dataTest = el.getAttribute('data-test');
    if (dataTest) return `${tag}[data-test="${attrEsc(dataTest)}"]`;
    const cls = typeof el.className === 'string'
      ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).map(cssEsc).join('.')
      : '';
    return cls ? `${tag}.${cls}` : tag;
  };
  const getEffectiveBg = (el, viewWin) => {
    const chain = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const bg = parseRgba(viewWin.getComputedStyle(cur).backgroundColor);
      if (bg && bg.a > 0) chain.push(bg);
      if (bg && bg.a >= 0.999) break;
      if (cur.parentElement) {
        cur = cur.parentElement;
      } else {
        const rootNode = cur.getRootNode?.();
        cur = rootNode && rootNode.host ? rootNode.host : null;
      }
    }
    const prefersDark = viewWin.matchMedia?.('(prefers-color-scheme: dark)')?.matches;
    let base = prefersDark ? { r: 18, g: 18, b: 18, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      base = composite(chain[i], base);
    }
    return base;
  };
  const isVisible = (el, style, rect) => {
    if (!rect || rect.width < 1 || rect.height < 1) return false;
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    return true;
  };
  const hasDirectText = el => {
    for (const node of el.childNodes || []) {
      if (node.nodeType === 3 && String(node.textContent || '').trim().length > 0) return true;
    }
    return false;
  };
  const isAapOverlay = el => Boolean(
    el && (
      el.id === '__aap_ui_annotations'
      || el.id === '__aap_live_guide_root'
      || el.id === '__aap_coord_grid_overlay'
      || el.closest?.('#__aap_ui_annotations, #__aap_live_guide_root, #__aap_coord_grid_overlay')
    ),
  );

  const overflowNodes = [];
  const clippedTextNodes = [];
  const contrastIssues = [];
  const brokenImages = [];
  const a11yIssues = [];
  const overlaps = [];
  const overlapCandidatesByContext = new Map();
  const shadowHostsInspected = [];
  const iframeSummaries = [];

  const tokenCounters = {
    fontSizes: new Map(),
    fontFamilies: new Map(),
    textColors: new Map(),
    backgroundColors: new Map(),
    borderRadii: new Map(),
    paddings: new Map(),
  };
  const bump = (map, val) => {
    if (!val) return;
    map.set(val, (map.get(val) || 0) + 1);
  };
  let offGridSpacingCount = 0;
  const offGridSamples = [];
  const observedPaddingSamples = [];
  const siblingGroups = new Map();

  const maxNodes = 900;
  let inspectedCount = 0;
  let truncatedNodes = false;

  const collectTree = (rootEl, ctx) => {
    if (!rootEl || inspectedCount >= maxNodes) {
      if (rootEl) truncatedNodes = true;
      return;
    }
    const queue = [rootEl];
    while (queue.length > 0) {
      if (inspectedCount >= maxNodes) {
        truncatedNodes = true;
        return;
      }
      const el = queue.shift();
      if (!el || el.nodeType !== 1 || isAapOverlay(el)) continue;

      // 把子节点入队（注意 rootEl 本身在 scopeRoot 模式下也向下遍历子元素）
      if (el.children && el.children.length > 0) {
        for (let i = 0; i < el.children.length; i += 1) queue.push(el.children[i]);
      }

      if (el !== rootEl || ctx.includeRoot) {
        inspectElement(el, ctx);
      }

      if (includeShadow && el.shadowRoot && ctx.depth < 4) {
        const hostSel = ctx.prefix ? `${ctx.prefix} >>> ${buildLocalSelector(el)}` : buildLocalSelector(el);
        shadowHostsInspected.push(hostSel);
        const shadowCtx = {
          ...ctx,
          prefix: hostSel,
          contextKey: `shadow:${hostSel}`,
          rootNode: el.shadowRoot,
          depth: ctx.depth + 1,
          includeRoot: true,
        };
        for (const child of Array.from(el.shadowRoot.children || [])) {
          collectTree(child, shadowCtx);
        }
      }

      if (includeIframes && el.tagName === 'IFRAME' && ctx.depth < 2) {
        try {
          const frameDoc = el.contentDocument;
          const frameWin = el.contentWindow;
          const frameBody = frameDoc?.body || frameDoc?.documentElement;
          if (frameDoc && frameWin && frameBody) {
            const frameRect = el.getBoundingClientRect();
            const frameSel = ctx.prefix ? `${ctx.prefix} >> ${buildLocalSelector(el)}` : buildLocalSelector(el);
            const fVw = frameWin.innerWidth || Math.round(frameRect.width);
            const fVh = frameWin.innerHeight || Math.round(frameRect.height);
            const fDocOverflow = Math.max(0, Math.round((frameDoc.documentElement?.scrollWidth || 0) - fVw));
            const beforeIssues = overflowNodes.length + clippedTextNodes.length + contrastIssues.length + brokenImages.length + a11yIssues.length + overlaps.length;
            if (fDocOverflow > 2 && overflowNodes.length < maxPerCategory) {
              overflowNodes.push({
                selector: frameSel,
                axis: 'iframe-document-x',
                overflowPx: fDocOverflow,
                rect: {
                  x: Math.round(ctx.offsetX + frameRect.x),
                  y: Math.round(ctx.offsetY + frameRect.y),
                  width: Math.round(frameRect.width),
                  height: Math.round(frameRect.height),
                },
                text: String(frameDoc.title || '').slice(0, 80),
              });
            }
            const frameCtx = {
              win: frameWin,
              doc: frameDoc,
              rootNode: frameDoc,
              vw: fVw,
              vh: fVh,
              offsetX: ctx.offsetX + frameRect.left,
              offsetY: ctx.offsetY + frameRect.top,
              prefix: frameSel,
              contextKey: `iframe:${frameSel}`,
              isTopDocument: false,
              depth: ctx.depth + 1,
              includeRoot: false,
            };
            collectTree(frameBody, frameCtx);
            const afterIssues = overflowNodes.length + clippedTextNodes.length + contrastIssues.length + brokenImages.length + a11yIssues.length + overlaps.length;
            iframeSummaries.push({
              selector: frameSel,
              url: String(frameDoc.location?.href || '').slice(0, 160),
              documentHorizontalOverflowPx: fDocOverflow,
              issueCount: Math.max(0, afterIssues - beforeIssues),
            });
          }
        } catch {
          // 跨域 iframe 按浏览器同源策略跳过
        }
      }
    }
  };

  const inspectElement = (el, ctx) => {
    inspectedCount += 1;
    const style = ctx.win.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    if (!isVisible(el, style, rect)) return;

    const tag = el.tagName.toLowerCase();
    const localSel = buildLocalSelector(el);
    const sel = ctx.prefix ? `${ctx.prefix} >>> ${localSel}` : localSel;
    const roundedRect = {
      x: Math.round(ctx.offsetX + rect.x),
      y: Math.round(ctx.offsetY + rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
    const textSnippet = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);

    // 1. 元素溢出与文本截断
    const overflowX = el.scrollWidth - el.clientWidth;
    const overflowY = el.scrollHeight - el.clientHeight;
    const isScrollableX = style.overflowX === 'auto' || style.overflowX === 'scroll';
    if (overflowX > 2 && !isScrollableX && overflowNodes.length < maxPerCategory) {
      overflowNodes.push({
        selector: sel,
        axis: 'x',
        overflowPx: Math.round(overflowX),
        overflowStyle: style.overflowX,
        rect: roundedRect,
        text: textSnippet,
      });
    }
    if ((overflowX > 2 || overflowY > 2) && (style.overflow === 'hidden' || style.overflowX === 'hidden' || style.overflowY === 'hidden' || style.textOverflow === 'ellipsis') && hasDirectText(el) && clippedTextNodes.length < maxPerCategory) {
      clippedTextNodes.push({
        selector: sel,
        overflowX: Math.round(Math.max(0, overflowX)),
        overflowY: Math.round(Math.max(0, overflowY)),
        rect: roundedRect,
        text: textSnippet,
      });
    }
    const isInsideHorizontalScroller = node => {
      let cur = node.parentElement;
      while (cur && cur !== ctx.doc.body && cur !== ctx.doc.documentElement) {
        const cst = ctx.win.getComputedStyle(cur);
        if (/(auto|scroll|overlay)/.test(cst.overflowX || '') && cur.scrollWidth > cur.clientWidth + 2) {
          return true;
        }
        cur = cur.parentElement;
      }
      return false;
    };
    if (rect.right > ctx.vw + 2 && !isScrollableX && !isInsideHorizontalScroller(el) && overflowNodes.length < maxPerCategory && !overflowNodes.some(n => n.selector === sel && n.axis === 'viewport-right')) {
      overflowNodes.push({
        selector: sel,
        axis: 'viewport-right',
        overflowPx: Math.round(rect.right - ctx.vw),
        rect: roundedRect,
        text: textSnippet,
      });
    }

    // 2. 裂图与畸变图片
    if (tag === 'img' && brokenImages.length < maxPerCategory) {
      const natW = el.naturalWidth || 0;
      const natH = el.naturalHeight || 0;
      if (!el.complete || natW === 0 || natH === 0) {
        brokenImages.push({ selector: sel, kind: 'broken', src: String(el.getAttribute('src') || '').slice(0, 120), rect: roundedRect });
      } else {
        const natRatio = natW / natH;
        const renRatio = rect.width / rect.height;
        const distortion = Math.abs(natRatio - renRatio) / Math.max(natRatio, renRatio);
        if (distortion > 0.25 && style.objectFit !== 'cover' && style.objectFit !== 'contain') {
          brokenImages.push({
            selector: sel,
            kind: 'aspect-distorted',
            naturalSize: `${natW}x${natH}`,
            renderedSize: `${roundedRect.width}x${roundedRect.height}`,
            distortionPct: Math.round(distortion * 100),
            rect: roundedRect,
          });
        }
      }
      if (!el.hasAttribute('alt') && a11yIssues.length < maxPerCategory) {
        a11yIssues.push({ selector: sel, kind: 'img-missing-alt', rect: roundedRect });
      }
    }

    // 3. 合成真实背景后的 WCAG 对比度检测（跨 Shadow Host）
    const directText = hasDirectText(el);
    if (directText && textSnippet.length > 0 && contrastIssues.length < maxPerCategory) {
      const fgRaw = parseRgba(style.color);
      if (fgRaw) {
        const effBg = getEffectiveBg(el, ctx.win);
        const effFg = fgRaw.a < 0.999 ? composite(fgRaw, effBg) : fgRaw;
        const ratio = contrast(effFg, effBg);
        const fontSizePx = parseFloat(style.fontSize) || 14;
        const fontWeight = parseInt(style.fontWeight, 10) || 400;
        const isLarge = (fontSizePx >= 18.66 && fontWeight >= 700) || fontSizePx >= 24;
        const minRequired = isLarge ? 3.0 : 4.5;
        if (ratio < minRequired) {
          contrastIssues.push({
            selector: sel,
            contrastRatio: ratio,
            minRequired,
            color: fmtRgb(effFg),
            effectiveBackgroundColor: fmtRgb(effBg),
            fontSize: style.fontSize,
            rect: roundedRect,
            text: textSnippet,
          });
        }
      }
    }

    // 4. 交互元素无障碍、点击热区与真实层叠点击遮挡检测（elementFromPoint）
    const isInteractive = ['button', 'a', 'input', 'select', 'textarea'].includes(tag)
      || el.getAttribute('role') === 'button'
      || el.getAttribute('role') === 'link'
      || el.getAttribute('role') === 'tab';
    if (isInteractive && a11yIssues.length < maxPerCategory) {
      const accessibleName = textSnippet
        || (el.getAttribute('aria-label') || '').trim()
        || (el.getAttribute('title') || '').trim()
        || (el.getAttribute('placeholder') || '').trim();
      if (!accessibleName && tag !== 'input') {
        a11yIssues.push({ selector: sel, kind: 'missing-accessible-name', tag, rect: roundedRect });
      }
      if ((rect.width < 24 || rect.height < 24) && tag !== 'a') {
        a11yIssues.push({ selector: sel, kind: 'small-touch-target', size: `${roundedRect.width}x${roundedRect.height}`, rect: roundedRect, text: textSnippet });
      }
    }
    if (isInteractive && style.pointerEvents !== 'none' && overlaps.length < maxPerCategory
      && rect.width >= 6 && rect.height >= 6
      && rect.left >= 0 && rect.top >= 0 && rect.right <= ctx.vw && rect.bottom <= ctx.vh) {
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const hitRoot = typeof ctx.rootNode?.elementFromPoint === 'function' ? ctx.rootNode : ctx.doc;
      const hitEl = typeof hitRoot?.elementFromPoint === 'function' ? hitRoot.elementFromPoint(cx, cy) : null;
      const isComposedRelated = (a, b) => {
        if (!a || !b) return false;
        if (a === b || a.contains?.(b) || b.contains?.(a)) return true;
        // Shadow DOM <slot> 投影归属与跨 Shadow Host 包含豁免（避免将同一 Web Component 内部投影节点误判为遮挡）
        const aSlot = a.assignedSlot;
        const bSlot = b.assignedSlot;
        if (aSlot && (b === aSlot || b.contains?.(aSlot) || aSlot.contains?.(b))) return true;
        if (bSlot && (a === bSlot || a.contains?.(bSlot) || bSlot.contains?.(a))) return true;
        const climbsTo = (child, ancestor) => {
          let cur = child;
          for (let guard = 0; cur && guard < 24; guard += 1) {
            if (cur === ancestor) return true;
            cur = cur.assignedSlot || cur.parentElement || cur.getRootNode?.()?.host || null;
          }
          return false;
        };
        return climbsTo(a, b) || climbsTo(b, a);
      };
      if (hitEl && !isComposedRelated(el, hitEl) && !isAapOverlay(hitEl)) {
        const hitStyle = ctx.win.getComputedStyle(hitEl);
        const hitRect = hitEl.getBoundingClientRect();
        overlaps.push({
          kind: 'hit-test-occluded',
          a: { selector: sel, rect: roundedRect, text: textSnippet },
          b: {
            selector: ctx.prefix ? `${ctx.prefix} >>> ${buildLocalSelector(hitEl)}` : buildLocalSelector(hitEl),
            position: hitStyle.position,
            zIndex: hitStyle.zIndex,
            rect: {
              x: Math.round(ctx.offsetX + hitRect.x),
              y: Math.round(ctx.offsetY + hitRect.y),
              width: Math.round(hitRect.width),
              height: Math.round(hitRect.height),
            },
            text: (hitEl.innerText || hitEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60),
          },
          overlapRatio: 1,
        });
      }
    }

    // 5. 同上下文几何重叠候选（含 sticky / fixed / absolute / 交互元素 / 直接文本块）
    const isOverlayRisk = isInteractive
      || style.position === 'absolute'
      || style.position === 'fixed'
      || style.position === 'sticky'
      || (directText && rect.width <= ctx.vw * 0.9 && rect.height <= ctx.vh * 0.6);
    if (isOverlayRisk) {
      if (!overlapCandidatesByContext.has(ctx.contextKey)) overlapCandidatesByContext.set(ctx.contextKey, []);
      const bucket = overlapCandidatesByContext.get(ctx.contextKey);
      if (bucket.length < 180) {
        bucket.push({ el, selector: sel, rect: roundedRect, text: textSnippet, isInteractive, position: style.position });
      }
    }

    // 6. L1 硬审美 Design Token & 栅格 & 同级对齐采集（主文档采集防污染）
    if (includeDesignTokens && ctx.isTopDocument) {
      if (directText && textSnippet) {
        bump(tokenCounters.fontSizes, style.fontSize);
        bump(tokenCounters.fontFamilies, style.fontFamily.split(',')[0]?.trim().replace(/^["']|["']$/g, ''));
        bump(tokenCounters.textColors, style.color);
      }
      const bgParsed = parseRgba(style.backgroundColor);
      if (bgParsed && bgParsed.a > 0) bump(tokenCounters.backgroundColors, style.backgroundColor);
      if (style.borderRadius && style.borderRadius !== '0px') bump(tokenCounters.borderRadii, style.borderRadius);
      const padVals = [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft]
        .map(v => Math.round(parseFloat(v) || 0));
      if (padVals.some(v => v > 0)) {
        const padKey = `${padVals[0]}px ${padVals[1]}px ${padVals[2]}px ${padVals[3]}px`;
        bump(tokenCounters.paddings, padKey);
        if (observedPaddingSamples.length < 300) {
          observedPaddingSamples.push({ selector: sel, padding: padKey, vals: padVals.filter(v => v > 2) });
        }
      }
      if (el.parentElement && rect.width >= 60 && rect.height >= 24) {
        const pKey = `${buildLocalSelector(el.parentElement)}>${tag}.${typeof el.className === 'string' ? el.className.trim().split(/\s+/)[0] || '' : ''}`;
        if (!siblingGroups.has(pKey)) siblingGroups.set(pKey, []);
        siblingGroups.get(pKey).push({ selector: sel, rect: roundedRect });
      }
    }
  };

  collectTree(scopeRoot, {
    win: window,
    doc: document,
    rootNode: document,
    vw: topVw,
    vh: topVh,
    offsetX: 0,
    offsetY: 0,
    prefix: '',
    contextKey: 'top',
    isTopDocument: true,
    depth: 0,
    includeRoot: Boolean(rootSelector),
  });

  // 计算实质元素重叠对（按渲染上下文隔离，排除祖先-后代嵌套及已由 hit-test 报告的重复对）
  const reportedPairKeys = new Set(overlaps.map(o => [o.a.selector, o.b.selector].sort().join('|')));
  for (const candidates of overlapCandidatesByContext.values()) {
    for (let i = 0; i < candidates.length && overlaps.length < maxPerCategory; i += 1) {
      const a = candidates[i];
      for (let j = i + 1; j < candidates.length && overlaps.length < maxPerCategory; j += 1) {
        const b = candidates[j];
        if (a.el.contains?.(b.el) || b.el.contains?.(a.el)) continue;
        const ix = Math.max(0, Math.min(a.rect.x + a.rect.width, b.rect.x + b.rect.width) - Math.max(a.rect.x, b.rect.x));
        const iy = Math.max(0, Math.min(a.rect.y + a.rect.height, b.rect.y + b.rect.height) - Math.max(a.rect.y, b.rect.y));
        if (ix <= 2 || iy <= 2) continue;
        const interArea = ix * iy;
        const minArea = Math.max(1, Math.min(a.rect.width * a.rect.height, b.rect.width * b.rect.height));
        const ratio = interArea / minArea;
        if (ratio >= 0.08 && (a.isInteractive || b.isInteractive || a.position === 'absolute' || b.position === 'absolute' || a.position === 'fixed' || b.position === 'fixed' || a.position === 'sticky' || b.position === 'sticky')) {
          const pairKey = [a.selector, b.selector].sort().join('|');
          if (reportedPairKeys.has(pairKey)) continue;
          reportedPairKeys.add(pairKey);
          overlaps.push({
            a: { selector: a.selector, rect: a.rect, text: a.text },
            b: { selector: b.selector, rect: b.rect, text: b.text },
            overlapPx: { width: Math.round(ix), height: Math.round(iy) },
            overlapRatio: Math.round(ratio * 100) / 100,
          });
        }
      }
    }
  }

  // 数据驱动的间距基数一致性检测：仅当页面绝大多数间距（>=80%，至少 6 组样本）明显遵循统一基数（4px 或 5px）时，
  // 才把偏离该页面自身基数的离群 padding 标为 off-grid，避免对采用 5px/6px/10px 体系的设计硬套 4px 栅格误报。
  if (includeDesignTokens && observedPaddingSamples.length >= 6) {
    const allPos = observedPaddingSamples.flatMap(s => s.vals);
    if (allPos.length >= 6) {
      const ratio4 = allPos.filter(v => v % 4 === 0).length / allPos.length;
      const ratio5 = allPos.filter(v => v % 5 === 0).length / allPos.length;
      const inferredBase = ratio4 >= 0.8 ? 4 : (ratio5 >= 0.8 ? 5 : 0);
      if (inferredBase > 0) {
        for (const sample of observedPaddingSamples) {
          const badPad = sample.vals.find(v => v % inferredBase !== 0);
          if (badPad !== undefined) {
            offGridSpacingCount += 1;
            if (offGridSamples.length < 10) {
              offGridSamples.push({ selector: sample.selector, padding: sample.padding, offGridPx: badPad, inferredGridPx: inferredBase });
            }
          }
        }
      }
    }
  }

  // 同级组件微对齐漂移检测（例如左边缘差 1..8px 或同行顶边缘差 1..6px）
  const alignmentDrifts = [];
  if (includeDesignTokens) {
    for (const [groupKey, items] of siblingGroups.entries()) {
      if (items.length < 2 || alignmentDrifts.length >= 12) continue;
      const xs = items.map(it => it.rect.x);
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      if (maxX - minX >= 1 && maxX - minX <= 8) {
        alignmentDrifts.push({ group: groupKey, axis: 'left', driftPx: maxX - minX, count: items.length, sampleRects: items.slice(0, 4).map(it => it.rect) });
      }
      const ys = items.map(it => it.rect.y);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      if (maxY - minY >= 1 && maxY - minY <= 6 && items.every(it => Math.abs(it.rect.y - minY) <= 6)) {
        alignmentDrifts.push({ group: groupKey, axis: 'top', driftPx: maxY - minY, count: items.length, sampleRects: items.slice(0, 4).map(it => it.rect) });
      }
    }
  }

  const topEntries = (map, limit = 12) => [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([value, count]) => ({ value, count }));

  let clsScore = 0;
  let clsShiftCount = 0;
  try {
    const isSyntheticShift = ts => {
      const wins = window.__aapIgnoreClsWindows;
      if (!Array.isArray(wins) || wins.length === 0) return false;
      const t = Number(ts || 0);
      for (let i = 0; i < wins.length; i += 1) {
        const w = wins[i];
        if (w && t >= w[0] && t <= w[1]) return true;
      }
      return false;
    };
    const shiftEntries = [];
    const seenShiftKeys = new Set();
    const addShift = e => {
      if (!e || e.hadRecentInput || typeof e.value !== 'number' || !(e.value > 0)) return;
      const startTime = Number(e.startTime || 0);
      if (isSyntheticShift(startTime)) return;
      const key = `${Math.round(startTime * 100)}:${Math.round(e.value * 1000000)}`;
      if (seenShiftKeys.has(key)) return;
      seenShiftKeys.add(key);
      shiftEntries.push({ startTime, value: e.value });
    };
    if (Array.isArray(window.__aapClsState?.entries)) {
      for (const e of window.__aapClsState.entries) addShift(e);
    }
    if (typeof performance?.getEntriesByType === 'function') {
      for (const e of performance.getEntriesByType('layout-shift') || []) addShift(e);
    }
    shiftEntries.sort((a, b) => a.startTime - b.startTime);
    let maxWin = 0;
    let curWin = 0;
    let winStart = 0;
    let prevT = 0;
    for (const e of shiftEntries) {
      if (curWin === 0 || (e.startTime - prevT <= 1000 && e.startTime - winStart <= 5000)) {
        if (curWin === 0) winStart = e.startTime;
        curWin += e.value;
      } else {
        curWin = e.value;
        winStart = e.startTime;
      }
      prevT = e.startTime;
      if (curWin > maxWin) maxWin = curWin;
    }
    clsScore = Math.round(maxWin * 10000) / 10000;
    clsShiftCount = shiftEntries.length;
  } catch {}

  return {
    url: location.href,
    viewport: { width: topVw, height: topVh },
    colorScheme: window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light',
    inspectedNodes: inspectedCount,
    truncatedNodes,
    ...(shadowHostsInspected.length > 0 ? { shadowHostsInspected } : {}),
    ...(iframeSummaries.length > 0 ? { iframeSummaries } : {}),
    summary: {
      documentHorizontalOverflowPx: docOverflowPx,
      overflowCount: overflowNodes.length,
      clippedTextCount: clippedTextNodes.length,
      overlapCount: overlaps.length,
      brokenImageCount: brokenImages.length,
      contrastIssueCount: contrastIssues.length,
      a11yIssueCount: a11yIssues.length,
      offGridSpacingCount,
      alignmentDriftCount: alignmentDrifts.length,
      clsScore,
      clsShiftCount,
      ...(shadowHostsInspected.length > 0 ? { shadowHostCount: shadowHostsInspected.length } : {}),
      ...(iframeSummaries.length > 0 ? { iframeCount: iframeSummaries.length } : {}),
    },
    issues: {
      overflowNodes,
      clippedTextNodes,
      overlaps,
      brokenImages,
      contrastIssues,
      a11yIssues,
    },
    ...(includeDesignTokens ? {
      designTokens: {
        fontSizes: topEntries(tokenCounters.fontSizes),
        fontFamilies: topEntries(tokenCounters.fontFamilies, 8),
        textColors: topEntries(tokenCounters.textColors, 10),
        backgroundColors: topEntries(tokenCounters.backgroundColors, 10),
        borderRadii: topEntries(tokenCounters.borderRadii, 8),
        paddings: topEntries(tokenCounters.paddings, 10),
        offGridSpacingSamples: offGridSamples,
        alignmentDrifts,
      },
    } : {}),
  };
}

/**
 * 在单次只读调用内经 CDP 依次巡检多个 (viewport, colorScheme) 环境并自动还原原环境，
 * 供 L0 browser_inspect 与 L2 audit({ matrix: [...] }) 共享复用，避免多轮串行 LLM 往返。
 */
export async function markSyntheticClsWindow(page, durationMs = 750) {
  if (typeof page?.evaluate !== 'function') return;
  await page.evaluate(ms => {
    const now = typeof performance?.now === 'function' ? performance.now() : 0;
    const wins = Array.isArray(window.__aapIgnoreClsWindows) ? window.__aapIgnoreClsWindows : (window.__aapIgnoreClsWindows = []);
    wins.push([Math.max(0, now - 30), now + ms]);
    if (wins.length > 64) wins.shift();
  }, durationMs).catch(() => {});
}

export async function runMultiEnvFrontendAudit(page, {
  scopeSelector,
  includeDesignTokens = true,
  includeShadow = true,
  includeIframes = true,
  maxIssuesPerCategory = 20,
  matrix = [],
  restoreViewport = null,
  restoreColorScheme = null,
} = {}) {
  const baseOpts = {
    ...(scopeSelector ? { scopeSelector } : {}),
    includeDesignTokens,
    includeShadow,
    includeIframes,
    maxIssuesPerCategory,
  };
  const baseReport = await page.evaluate(runFrontendAuditInPage, baseOpts);
  if (baseReport?.error || !Array.isArray(matrix) || matrix.length === 0) {
    return baseReport;
  }
  if (typeof page?.sendCDP !== 'function') {
    return { ...baseReport, matrixUnsupported: true };
  }

  const matrixResults = [];
  const entries = matrix.slice(0, 6);
  let touchedViewport = false;
  let touchedMedia = false;

  try {
    for (let idx = 0; idx < entries.length; idx += 1) {
      const env = entries[idx] || {};
      const label = env.label || [
        env.viewport ? `${env.viewport.width}x${env.viewport.height}${env.viewport.mobile ? '-mobile' : ''}` : null,
        env.colorScheme || null,
      ].filter(Boolean).join('_') || `env_${idx + 1}`;

      if (env.viewport) {
        touchedViewport = true;
        await markSyntheticClsWindow(page, 900);
        await page.sendCDP('Emulation.setDeviceMetricsOverride', {
          width: env.viewport.width,
          height: env.viewport.height,
          deviceScaleFactor: env.viewport.deviceScaleFactor ?? 1,
          mobile: Boolean(env.viewport.mobile),
        });
      } else if (touchedViewport) {
        await markSyntheticClsWindow(page, 900);
        if (restoreViewport) {
          await page.sendCDP('Emulation.setDeviceMetricsOverride', {
            width: restoreViewport.width,
            height: restoreViewport.height,
            deviceScaleFactor: restoreViewport.deviceScaleFactor ?? 1,
            mobile: Boolean(restoreViewport.mobile),
          });
        } else {
          await page.sendCDP('Emulation.clearDeviceMetricsOverride', {});
        }
        touchedViewport = false;
      }

      if (env.colorScheme) {
        touchedMedia = true;
        await page.sendCDP('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: env.colorScheme === 'no-preference' ? '' : env.colorScheme }],
        });
      } else if (touchedMedia) {
        await page.sendCDP('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: restoreColorScheme || '' }],
        });
        touchedMedia = false;
      }

      // 强制重排并以 150ms 竞态兜底双帧 rAF，防止后台标签页 rAF 暂停导致 audit 矩阵挂死
      await page.evaluate(() => new Promise(resolve => {
        void document.documentElement?.offsetHeight;
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        const timer = setTimeout(finish, 150);
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); finish(); }));
        } else {
          clearTimeout(timer);
          finish();
        }
      })).catch(() => {});
      const subReport = await page.evaluate(runFrontendAuditInPage, {
        ...baseOpts,
        includeDesignTokens: false,
      });
      matrixResults.push({
        label,
        viewport: subReport?.viewport ?? env.viewport ?? baseReport.viewport,
        colorScheme: subReport?.colorScheme ?? env.colorScheme ?? baseReport.colorScheme,
        summary: subReport?.summary ?? null,
        issues: subReport?.issues ?? null,
        ...(subReport?.iframeSummaries ? { iframeSummaries: subReport.iframeSummaries } : {}),
      });
    }
  } finally {
    if (touchedViewport) {
      await markSyntheticClsWindow(page, 900);
      if (restoreViewport) {
        await page.sendCDP('Emulation.setDeviceMetricsOverride', {
          width: restoreViewport.width,
          height: restoreViewport.height,
          deviceScaleFactor: restoreViewport.deviceScaleFactor ?? 1,
          mobile: Boolean(restoreViewport.mobile),
        }).catch(() => {});
      } else {
        await page.sendCDP('Emulation.clearDeviceMetricsOverride', {}).catch(() => {});
      }
    }
    if (touchedMedia) {
      await page.sendCDP('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: restoreColorScheme || '' }],
      }).catch(() => {});
    }
  }

  return {
    ...baseReport,
    matrixResults,
  };
}
