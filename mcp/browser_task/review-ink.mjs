// Serialized into the page. Keep the controller and its dependencies in this function.
export function reviewInk(request) {
  const root = document.documentElement;
  const id = 'aap-review-ink';
  const slot = Symbol.for('aap.review.ink');
  const current = document.getElementById(id);
  if (current?.[slot]) return current[slot](request);
  if (!['open', 'render'].includes(request.op)) {
    return { marks: [], open: false, frozen: false, hidden: false, selected: [], tool: 'pick' };
  }

  const host = document.createElement('div');
  host.id = id;
  host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important';
  const shadow = host.attachShadow({ mode: 'open' });
  function element(parent, tag, props = {}) {
    const el = Object.assign(document.createElement(tag), props);
    parent.append(el);
    return el;
  }
  element(shadow, 'style', { textContent: `
    canvas{position:absolute;inset:0;width:100%;height:100%;touch-action:none;cursor:crosshair}
    *{box-sizing:border-box}
    aside{position:absolute;right:12px;top:12px;display:flex;flex-direction:column;align-items:flex-end;gap:7px;
      max-width:calc(100% - 16px);max-height:calc(100% - 16px);width:max-content;user-select:none;
      font:13px/1.4 system-ui,sans-serif;color-scheme:light dark;--bg:light-dark(#fff,#1e2027);
      --fg:light-dark(#20232c,#ecedf3);--muted:light-dark(#676f80,#adb4c2);--edge:light-dark(#e0e3eb,#363944);
      --soft:light-dark(#f4f5f9,#2a2e39);--accent:light-dark(#5145dc,#b7afff);--hl:light-dark(#efedff,#38325b)}
    header,main{pointer-events:auto;max-width:100%;border-radius:14px;box-shadow:0 5px 18px #11132938;
      overflow:auto;overscroll-behavior:contain;scrollbar-width:thin}
    header,section,nav,footer,label{display:flex;flex-wrap:wrap;align-items:center;gap:4px}
    header{background:#1b1f2ff5;color:#f9faff;padding:5px;border:1px solid #ffffff40;cursor:grab;touch-action:none;flex:none;max-height:100%}
    header:active{cursor:grabbing}
    header>svg{color:#bfc1cd;stroke-width:3;width:22px;height:34px}
    svg{width:18px;height:18px;pointer-events:none;flex:none}
    button,input,select{font:inherit;border:none;border-radius:8px;cursor:pointer;color:inherit;background:var(--soft);padding:5px 8px;min-width:0}
    button{display:flex;align-items:center;justify-content:center;gap:4px}
    button:hover{background:var(--edge)}
    button:disabled{opacity:.42;cursor:not-allowed}
    header button:disabled:hover{background:transparent}
    button[aria-pressed=true]{color:var(--accent);background:var(--hl)}
    header button{background:transparent;min-width:32px;height:34px;padding:6px}
    header button:hover{background:#ffffff24}
    header button[aria-pressed=true],header button[aria-expanded=true]{background:white;color:#5141cb}
    header [data-collapsed=true] svg{display:none}
    header [data-action=done]{background:#6756f1}
    header [data-action=unfreeze]{color:#ffdc8b}
    header nav{display:contents}
    header [data-action=undo]{margin-left:3px}
    main{contain:inline-size;background:var(--bg);color:var(--fg);border:1px solid var(--edge);width:100%;padding:12px;accent-color:#6756f1}
    section,footer{margin-top:10px;padding-top:10px;border-top:1px solid var(--edge)}
    footer{margin:0;padding:0;border:0}
    strong{margin-right:auto;font-size:14px}
    [data-action=stop],[data-action=delete]{color:light-dark(#bf2635,#ff949f)}
    .palette{display:grid;grid-template-columns:repeat(5,minmax(0,1fr))}
    .palette button{flex-direction:column;font-size:11px;min-height:48px;padding:3px 0;background:transparent}
    .palette button:hover{background:var(--soft)}
    .palette button[aria-pressed=true]{background:var(--hl)}
    .settings{gap:9px 12px}
    label{color:var(--muted);gap:5px}
    input,select{color:var(--fg);margin:0}
    input[type=number]{width:54px}
    input[type=range]{width:95px;padding:0}
    input[type=color]{padding:2px;width:34px;height:26px}
    .colors,.caption,input[type=text]{width:100%}
    input[type=text]{padding:8px;cursor:text}
    .colors button{width:24px;height:24px;border-radius:50%;border:3px solid var(--bg);box-shadow:inset 0 0 0 1px #8885}
    .colors button[aria-pressed=true]{outline:2px solid var(--accent)}
    .actions button{flex:auto}
    small{display:block;color:var(--muted);margin-top:10px}
    @media(max-width:440px){
      header,nav{gap:1px}
      header button{min-width:28px;padding:5px}
      .palette{grid-template-columns:repeat(4,minmax(0,1fr))}
    }
    aside[data-narrow=true]{width:100%}
    aside[data-narrow=true] header{width:100%;display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:3px}
    aside[data-narrow=true] header>svg{justify-self:center}
    aside[data-narrow=true] header button{height:40px;margin:0}
    aside[data-narrow=true] header [data-action=undo]{grid-column:2}
    aside[data-narrow=true] header [data-action=unfreeze]{grid-column:1/-1}
    [hidden],header nav[hidden]{display:none}
  ` });
  // Keep captured pixels out of the editable canvas and all DOM attributes.
  const backdrop = element(shadow, 'div', { hidden: true });
  const canvas = element(shadow, 'canvas', { tabIndex: -1, ariaLabel: '页面标注画布' });
  const ctx = canvas.getContext('2d');
  const panel = element(shadow, 'aside', { ariaLabel: 'AAP 页面标注' });
  const header = element(panel, 'header', { title: '拖动标注栏' });
  const body = element(panel, 'main');
  const tools = {
    pick: '点选元素', select: '移动', marquee: '框选', rect: '矩形', roundRect: '圆角', ellipse: '椭圆',
    polygon: '多边形', line: '直线', polyline: '折线', curve: '曲线', arrow: '箭头', doubleArrow: '双箭头',
    pen: '画笔', highlight: '荧光', eraser: '橡皮', text: '文字', callout: '浮注', note: '便签',
    number: '序号', mask: '遮罩', spotlight: '聚光', redact: '隐私遮挡',
  };
  const defaults = { color: '#ff624d', width: 3, fontSize: 16, fontFamily: 'system-ui', opacity: 1, fill: false, dash: false, label: '' };
  const style = { ...defaults };
  const controls = {};
  const buttons = {};
  const history = [], future = [];
  const boundNodes = new Map();
  const copy = value => structuredClone(value);
  const abort = new AbortController();
  const clamp = (v, max) => Math.max(0, Math.min(v, max));
  let marks = [], selected = [], tool = 'pick', open = false, hidden = false, collapsed = false;
  let frozen, background, hoverNode, multiPick = false;
  let drag, draft, movePanel, frame, sx = scrollX, sy = scrollY, counter = 0;
  const uid = () => 'ink-' + Date.now().toString(36) + '-' + (++counter);
  const boxOf = ({ x, y, width, height }) => ({ x, y, width, height });
  function bounds(points) {
    let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
    for (const p of points) {
      x = Math.min(x, p.x);
      y = Math.min(y, p.y);
      right = Math.max(right, p.x);
      bottom = Math.max(bottom, p.y);
    }
    return { x, y, width: right - x, height: bottom - y };
  }
  function target(selector) {
    try {
      if (selector.startsWith('/') || selector.startsWith('xpath=')) {
        return document.evaluate(selector.replace(/^xpath=/, ''), document, null, 9, null).singleNodeValue;
      }
      return document.querySelector(selector);
    } catch { return null; }
  }
  function selectorOf(node) {
    const path = [];
    for (let el = node; el; el = el.parentElement) {
      if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) {
        path.unshift('#' + CSS.escape(el.id));
        break;
      }
      const n = el.parentElement ? Array.from(el.parentElement.children).indexOf(el) + 1 : 1;
      path.unshift(CSS.escape(el.localName) + ':nth-child(' + n + ')');
    }
    return path.join(' > ');
  }
  function translate(m, dx, dy) {
    for (const p of [m.box, ...(m.points || [])]) {
      if (p) { p.x += dx; p.y += dy; }
    }
  }
  function viewport() {
    return { width: innerWidth, height: innerHeight, scrollX, scrollY, dpr: window.devicePixelRatio || 1 };
  }
  function removeBackground() {
    if (background) background.width = background.height = 0;
    backdrop.hidden = true;
    frozen = null;
    sx = scrollX;
    sy = scrollY;
  }
  async function freeze({ frozenPng, viewport: original = viewport(), ...req }) {
    const raw = atob(frozenPng.replace(/^data:image\/png;base64,/, ''));
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(raw, ch => ch.charCodeAt(0))], { type: 'image/png' }));
    try {
      if (abort.signal.aborted) throw Error('Review closed before freeze');
      if (!background) {
        const layer = backdrop.attachShadow({ mode: 'closed' });
        background = element(layer, 'canvas');
        background.style.cssText = 'position:absolute;top:0;left:0;pointer-events:none';
        backdrop.style.cssText = 'position:absolute;inset:0;overflow:hidden;background:#152334';
      }
      background.width = bitmap.width;
      background.height = bitmap.height;
      background.style.width = original.width + 'px';
      background.style.height = original.height + 'px';
      background.getContext('2d').drawImage(bitmap, 0, 0);
      backdrop.hidden = false;
      frozen = copy(original);
      history.length = future.length = 0;
      return command(req);
    } finally { bitmap.close(); }
  }
  function sync() {
    for (const m of marks) {
      if (frozen || m.domBinding === false) {
        m.domBinding = false;
        delete m.selector;
        delete m.target;
        if (!m.box && m.points?.length) m.box = bounds(m.points);
        continue;
      }
      if (m.selector) {
        let bindings = boundNodes.get(m.id);
        if (!bindings) {
          bindings = new Map();
          boundNodes.set(m.id, bindings);
        }
        if (!bindings.has(m.selector)) bindings.set(m.selector, target(m.selector));
        const node = bindings.get(m.selector);
        if (node && node.isConnected !== false && typeof node.getBoundingClientRect === 'function') {
          m.box = boxOf(node.getBoundingClientRect());
          delete m.missing;
          continue;
        }
        m.missing = true;
        if (!m.box && m.points?.length) m.box = bounds(m.points);
        continue;
      }
      if (!m.box && m.points?.length) m.box = bounds(m.points);
      if (sx !== scrollX || sy !== scrollY) translate(m, sx - scrollX, sy - scrollY);
    }
    sx = scrollX;
    sy = scrollY;
  }

  function arrow(a, b, width) {
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    const length = Math.min(10 + width, Math.hypot(b.x - a.x, b.y - a.y) * .45);
    ctx.save();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(b.x - length * Math.cos(angle - .48), b.y - length * Math.sin(angle - .48));
    ctx.lineTo(b.x, b.y);
    ctx.lineTo(b.x - length * Math.cos(angle + .48), b.y - length * Math.sin(angle + .48));
    ctx.stroke();
    ctx.restore();
  }

  // The middle baseline centers the em square, not the actual glyphs.
  function centeredText(text, x, y, maxWidth, align = 'left') {
    ctx.textAlign = align;
    ctx.textBaseline = 'alphabetic';
    const { actualBoundingBoxAscent: up, actualBoundingBoxDescent: down } = ctx.measureText(text);
    if (Number.isFinite(up) && Number.isFinite(down)) y += (up - down) / 2;
    else ctx.textBaseline = 'middle';
    ctx.fillText(text, x, y, maxWidth);
  }
  function pill(x, y, w, h, fill, radius = 9) {
    ctx.save();
    ctx.fillStyle = fill;
    ctx.shadowColor = '#10182830';
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 2;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, radius);
    ctx.fill();
    ctx.restore();
  }
  function number(text, x, y, radius, color) {
    ctx.save();
    ctx.fillStyle = color;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, 2 * Math.PI);
    ctx.fill();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = Math.min(2, radius * .14);
    ctx.stroke();
    // Canvas normalizes CSS colors on assignment. Light swatches need dark ink.
    const rgb = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(ctx.fillStyle);
    const brightness = rgb && (.299 * parseInt(rgb[1],16) + .587 * parseInt(rgb[2],16) + .114 * parseInt(rgb[3],16));
    ctx.fillStyle = brightness > 158 ? '#172033' : '#fff';
    centeredText(text, x, y, Math.max(1, radius * 1.55), 'center');
    ctx.restore();
  }
  function paint(mark) {
    const m = { ...defaults, ...mark };
    const { x, y, width: w, height: h } = m.box;
    const { kind, points: ps, fontSize: size } = m;
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle = m.color;
    ctx.globalAlpha = m.opacity;
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.lineWidth = m.width;
    ctx.font = '600 ' + size + 'px ' + m.fontFamily + ',sans-serif';
    if (m.dash) ctx.setLineDash([7, 6]);
    ctx.beginPath();
    if (kind === 'redact') {
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#000';
      ctx.fillRect(Math.floor(x), Math.floor(y), Math.ceil(w) + 1, Math.ceil(h) + 1);
    } else if (kind === 'mask') {
      ctx.globalAlpha *= .52;
      ctx.fillRect(x, y, w, h);
    } else if (kind === 'number') {
      const radius = Math.max(w,h) / 2;
      ctx.font = '650 ' + Math.max(1,Math.min(size, radius * 1.2)) + 'px ' + m.fontFamily + ',sans-serif';
      number(m.label || String(marks.indexOf(mark) + 1), x + w/2, y + h/2, radius, m.color);
    } else if (['text', 'note', 'callout'].includes(kind)) {
      if (kind === 'callout') {
        ctx.fillStyle = '#fff';
        ctx.moveTo(x + w * .12, y + h - 1);
        ctx.lineTo(x + w * .12 + 6, y + h + 7);
        ctx.lineTo(x + w * .12 + 12, y + h - 1);
        ctx.fill();
        pill(x,y,w,h,'#fff');
        ctx.fillStyle = m.color;
        ctx.beginPath();
        ctx.arc(x + 10, y + h/2, 3, 0, Math.PI*2);
        ctx.fill();
        ctx.fillStyle = '#202436';
      } else if (kind === 'note') {
        pill(x,y,w,h,'#ffed9e');
        ctx.fillStyle = '#49380e';
      } else {
        ctx.shadowColor = '#10182842';
        ctx.shadowBlur = 3;
      }
      const pad = kind === 'callout' ? 18 : 8;
      centeredText(m.label || tools[kind], x + pad, y + h / 2, Math.max(1, w - pad - 7));
    } else if (ps?.length) {
      if (kind === 'highlight') {
        ctx.globalAlpha *= 0.45;
        ctx.lineWidth *= 5;
      }
      ctx.moveTo(ps[0].x, ps[0].y);
      for (let i = 1; i < ps.length; i++) {
        const p = ps[i], next = ps[i + 1];
        if (kind === 'curve' && next) ctx.quadraticCurveTo(p.x, p.y, (next.x + p.x) / 2, (next.y + p.y) / 2);
        else ctx.lineTo(p.x, p.y);
      }
      if (kind === 'polygon') {
        ctx.closePath();
        if (m.fill) ctx.fill();
      }
      ctx.stroke();
      if (ps.length > 1 && ['arrow', 'doubleArrow'].includes(kind)) {
        arrow(ps.at(-2), ps.at(-1), m.width);
        if (kind === 'doubleArrow') arrow(ps[1], ps[0], m.width);
      }
    } else {
      if (kind === 'ellipse') ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
      else ctx.roundRect(x, y, w, h, kind === 'roundRect' || m.caption || kind === 'pick' ? 10 : 0);
      if (m.fill && kind !== 'spotlight') ctx.fill();
      ctx.stroke();
    }
    if (m.label && !['number', 'text', 'callout', 'note', 'redact'].includes(kind)) {
      ctx.fillStyle = m.color;
      ctx.fillText(m.label, x, y >= size + 5 ? y - 5 : y + size);
    }
    ctx.restore();
  }
  // Keep the evidence visible. Group findings with the same screen target
  // and place short numbered captions in unused space on either side.
  function captions(items) {
    const w = Math.min(canvas.clientWidth || innerWidth, window.visualViewport?.width || innerWidth);
    const h = Math.min(canvas.clientHeight || innerHeight, window.visualViewport?.height || innerHeight);
    function badge(x, y, width, text, color) {
      const [pin, ...rest] = text.split(' ');
      pill(x,y,width,24,'#fff',12);
      ctx.save();
      ctx.font = '650 11px system-ui,sans-serif';
      number(pin.slice(1), x+12, y+12, 10, color);
      ctx.restore();
      if (rest.length) {
        ctx.fillStyle = '#202436';
        centeredText(rest.join(' '), x+27, y+12, width-32);
      }
    }
    const occupied = items.map(m => m.box);
    const fits = (x, y, width) => x >= 4 && x + width <= w - 4 && y >= 4 && y + 24 <= h - 4
      && occupied.every(b => x + width + 3 <= b.x || b.x + b.width + 3 <= x || y + 27 <= b.y || b.y + b.height + 3 <= y);
    ctx.save();
    ctx.font = '600 13px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    const gutter = Math.max(0, ...items.map(m => m.box.x + m.box.width)) + 32;
    const stack = gutter + 210 < w && items.length * 29 < h - 12;
    let floor = 6;
    for (const [index, item] of items.entries()) {
      const b = item.box, mid = b.y + b.height / 2;
      if (b.y + b.height < 0 || b.y > h || b.x > w || b.x + b.width < 0) continue;
      let found;
      for (const text of [item.label, item.label.split(' ')[0]]) {
        const width = text.includes(' ') ? Math.ceil(ctx.measureText(text.slice(text.indexOf(' ') + 1)).width) + 35 : 24;
        const right = b.x + b.width;
        for (let n = 0; n < 20 && !found; n++) {
          const y = stack ? Math.max(floor, Math.min(mid - 12, h - 6 - (items.length - index) * 29))
            : Math.max(5, clamp(mid - 12 + (n % 2 ? -1 : 1) * Math.ceil(n / 2) * 29, h - 29));
          for (const x of stack ? [gutter] : [right + 22, b.x - 22 - width, right + 160, right + 330]) {
            if (!fits(x, y, width)) continue;
            found = { x, y, width, height: 24 };
            const toRight = x >= right;
            const ax = toRight ? right : b.x;
            const bx = toRight ? x : x + width;
            ctx.strokeStyle = ctx.fillStyle = item.color;
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(ax, mid);
            if (stack) ctx.lineTo(Math.min(gutter - 20, ax + 16), mid);
            ctx.lineTo(bx, y + 12);
            floor = y + 29;
            ctx.stroke();
            badge(x, y, width, text, item.color);
            occupied.push(found);
            break;
          }
        }
        if (found) break;
      }
      // On phones there may be no side gutter at all. Keep a numbered pin
      // against the visible edge, including when an overflow box fills the page.
      if (!found) {
        const text = item.label.split(' ')[0];
        const width = 24;
        const pins = occupied.slice(items.length);
        const corner = Math.min(w - width - 4, Math.max(4, b.x + b.width - width));
        const left = Math.max(4, Math.min(w - width - 4, b.x));
        const top = Math.max(4, Math.min(h - 28, b.y));
        for (const rawY of [top - 26, top, top + 26, b.y + b.height + 2, top + 52]) {
          const y = Math.min(h - 28, Math.max(4, rawY));
          const x = [corner, left, left + width + 3, corner - width - 3].find(x =>
            x >= 4 && x + width <= w - 4 && pins.every(p =>
              x + width + 2 <= p.x || p.x + p.width + 2 <= x || y + 26 <= p.y || p.y + p.height + 2 <= y));
          if (x == null) continue;
          badge(x, y, width, text, item.color);
          occupied.push({ x, y, width, height: 24 });
          break;
        }
      }
    }
    ctx.restore();
  }
  function draw() {
    undo.disabled = !history.length || !!drag;
    redo.disabled = !future.length || !!drag;
    // Chrome's mobile layout viewport can be wider than the visible page.
    // Keep the toolbar docked inside the visible area without shifting marks.
    const visual = window.visualViewport;
    if (visual && visual.width && visual.height) {
      const dx = Math.max(0, canvas.clientWidth - visual.width - (visual.offsetLeft || 0));
      panel.dataset.narrow = String(visual.width <= 420 && open && !collapsed);
      panel.style.maxWidth = Math.max(1, visual.width - 24) + 'px';
      panel.style.maxHeight = Math.max(1, visual.height - 24) + 'px';
      if (panel.style.left && panel.style.left !== 'auto') {
        panel.style.left = clamp(panel.offsetLeft, canvas.clientWidth - dx - panel.offsetWidth) + 'px';
      } else {
        panel.style.right = (dx + (panel.style.left === 'auto' ? 0 : 12)) + 'px';
      }
    }
    sync();
    const ratio = window.devicePixelRatio || 1;
    const w = Math.ceil((canvas.clientWidth || innerWidth) * ratio), h = Math.ceil((canvas.clientHeight || innerHeight) * ratio);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    const visible = marks.filter(m => (hidden !== 'hideAll' || m.kind === 'redact') && m.box && (!m.missing || m.kind === 'redact'));
    const spots = visible.filter(m => m.kind === 'spotlight');
    if (spots.length) {
      ctx.fillStyle = '#07152e8c';
      ctx.fillRect(0, 0, innerWidth, innerHeight);
      for (const { box: b } of spots) ctx.clearRect(b.x, b.y, b.width, b.height);
    }
    const labels = visible.filter(m => m.caption);
    for (const m of visible) if (m.kind !== 'redact') paint(m.caption ? { ...m, label: '' } : m);
    if (labels.length) captions(labels);
    for (const m of visible) if (m.kind === 'redact') paint(m);
    if (!open || hidden || collapsed) return;
    if (hoverNode?.isConnected && tool === 'pick' && !frozen) {
      const b = hoverNode.getBoundingClientRect();
      ctx.save();
      ctx.fillStyle = '#6756f126';
      ctx.strokeStyle = '#6756f1';
      ctx.lineWidth = 2;
      ctx.fillRect(b.x, b.y, b.width, b.height);
      ctx.strokeRect(b.x, b.y, b.width, b.height);
      ctx.restore();
    }
    if (draft) paint(draft);
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle = '#6756f1';
    ctx.setLineDash([4, 3]);
    for (const m of visible) {
      if (!selected.includes(m.id)) continue;
      const { x, y, width, height } = m.box;
      ctx.strokeRect(x - 2, y - 2, width + 4, height + 4);
      ctx.fillRect(x + width - 4, y + height - 4, 9, 9);
    }
    ctx.restore();
  }

  function snapshot() { return { marks: copy(marks), sx, sy }; }
  function remember(before = snapshot()) {
    history.push(before);
    if (history.length > 50) history.shift();
    future.length = 0;
  }
  function travel(from, to) {
    if (!from.length) return;
    to.push(snapshot());
    ({ marks, sx, sy } = from.pop());
    draft = drag = null;
    choose([]);
  }
  function choose(ids) {
    selected = ids;
    const m = marks.find(item => item.id === ids[0]);
    for (const [key, input] of Object.entries(controls)) {
      input[input.type === 'checkbox' ? 'checked' : 'value'] = m?.[key] ?? (m ? defaults : style)[key];
    }
    syncColors();
    draw();
    avoidSelection();
  }
  function finish() {
    if (draft && draft.points?.length >= (draft.kind === 'polygon' ? 3 : 2)) {
      remember();
      marks.push(draft);
      selected = [draft.id];
    }
    draft = drag = null;
    choose(selected);
  }
  function switchTo(next) {
    hoverNode = null;
    if (frozen && (!next || next === 'pick')) next = 'rect';
    tool = Object.hasOwn(tools, next) ? next : 'pick';
    title.textContent = tools[tool];
    for (const [key, button] of Object.entries(buttons)) {
      shortcuts[key]?.setAttribute('aria-pressed', String(key === tool));
      button.setAttribute('aria-pressed', String(key === tool));
    }
    draft = drag = null;
    updateCursor();
    choose(['select', 'marquee'].includes(tool) ? selected : []);
  }
  function refresh() {
    panel.hidden = (!open && !frozen) || !!hidden;
    done.hidden = !open;
    fold.hidden = !open;
    fold.title = fold.ariaLabel = collapsed ? '展开标注' : '收起';
    foldLabel.hidden = !collapsed;
    fold.dataset.collapsed = String(collapsed);
    quick.hidden = toggle.hidden = !open || collapsed;
    unfreeze.hidden = !frozen;
    shortcuts.pick.disabled = buttons.pick.disabled = parentButton.disabled = multiButton.disabled = !!frozen;
    if (panel.hidden || collapsed) hoverNode = null;
    body.hidden = !open || collapsed || !expanded;
    toggle.setAttribute('aria-expanded', String(!body.hidden));
    if (!panel.hidden && panel.style.left) place(panel.offsetLeft, panel.offsetTop);
    updateCursor();
    canvas.tabIndex = open && !collapsed && !hidden ? 0 : -1;
    canvas.style.pointerEvents = frozen || (open && !collapsed) ? 'auto' : 'none';
    if (frozen || (open && !collapsed)) root.setAttribute('data-aap-annotation-lock', 'true');
    else root.removeAttribute('data-aap-annotation-lock');
    draw();
  }
  function remove() {
    if (!selected.length) return;
    remember();
    marks = marks.filter(m => !selected.includes(m.id));
    choose([]);
  }
  function duplicate() {
    if (!selected.length) return;
    remember();
    const added = copy(marks.filter(m => selected.includes(m.id)));
    for (const m of added) {
      delete m.selector;
      m.id = uid();
      translate(m, 16, 16);
    }
    marks.push(...added);
    switchTo('select');
    choose(added.map(m => m.id));
  }
  function parent() {
    remember();
    for (const m of marks) {
      if (!selected.includes(m.id) || !m.selector) continue;
      const bindings = boundNodes.get(m.id);
      const node = bindings?.get(m.selector);
      if (node?.isConnected !== false && node?.parentElement) {
        m.selector = selectorOf(node.parentElement);
        bindings.set(m.selector, node.parentElement);
      }
    }
    draw();
  }
  const paths = {
    rect: 'M3 5H21V19H3Z',
    roundRect: 'M7 5H17Q21 5 21 9V15Q21 19 17 19H7Q3 19 3 15V9Q3 5 7 5Z',
    ellipse: 'M21 12a9 7 0 1 1-18 0 9 7 0 1 1 18 0',
    polygon: 'M12 3 22 10 18 21 6 21 2 10Z',
    line: 'M4 20 20 4',
    polyline: 'M3 6H13V18H21',
    curve: 'M2 17C9-10 16 34 22 7',
    arrow: 'M4 20 20 4M9 4H20V15',
    doubleArrow: 'M3 12H21M8 7 3 12 8 17M16 7 21 12 16 17',
    pen: 'M2 16C4 11 14-2 12 6S1 25 9 17 14 12 14 15 18 11 22 13',
    highlight: 'M3 21H17M5 17 9 13 12 16 10 18ZM8 12 17 3 22 8 13 17Z',
    text: 'M4 7V4H20V7M12 4V20M8 20H16',
    callout: 'M4 4H20V16H12L6 21V16H4ZM8 9H16M8 12H13',
    note: 'M4 3H20V14L14 21H4ZM14 21V14H20M8 8H16M8 11H12',
    number: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M10 9 13 7V17M10 17H16',
    mask: 'M3 5H21V19H3ZM3 12 10 5M3 18 16 5M9 19 21 7M15 19 21 13',
    spotlight: 'M3 8V3H8M16 3H21V8M21 16V21H16M8 21H3V16M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0',
    redact: 'M2 12Q12-2 22 12Q12 26 2 12ZM3 3 21 21M9 9a4 4 0 0 0 6 6',
    eraser: 'M4 16 15 4Q16 3 17 4L21 8Q22 9 21 10L11 20H8ZM8 12 15 16M10 20H22',
    undo: 'M9 5 3 11 9 17M3 11H15Q21 11 21 18',
    redo: 'M15 5 21 11 15 17M21 11H9Q3 11 3 18',
    grip: 'M9 6h.1M15 6h.1M9 12h.1M15 12h.1M9 18h.1M15 18h.1',
    lock: 'M5 10H19V21H5ZM8 10V7a4 4 0 0 1 8 0V10M12 14V17',
    pick: 'M3 8V3H8M16 3H21V8M21 16V21H16M8 21H3V16M9 9H15V15H9Z',
    select: 'M12 2V22M2 12H22M8 6L12 2 16 6M8 18L12 22 16 18M6 8L2 12 6 16M18 8L22 12 18 16',
    marquee: 'M3 9V5H7M10 5H14M17 5H21V9M21 15V19H17M14 19H10M7 19H3V15M3 11V13M21 11V13',
    tools: 'M3 6H9M13 6H21M3 12H15M19 12H21M3 18H6M10 18H21M9 4V8M15 10V14M10 16V20',
    collapse: 'M5 12H19',
    done: 'M4 12L10 18 20 6',
  };
  function icon(parent, name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', paths[name]);
    svg.append(path);
    parent.append(svg);
  }
  function action(container, key, title, run) {
    const button = element(container, 'button', { type: 'button', title, ariaLabel: title, onclick: run });
    if (paths[key]) icon(button, key);
    else button.textContent = title;
    button.dataset.action = key;
    return button;
  }
  function toolButton(container, key, shortcut) {
    const title = tools[key];
    const button = element(container, 'button', { type: 'button', title, ariaLabel: title, onclick: () => {
      switchTo(key);
      if (!shortcut && panel.dataset.narrow === 'true' && !['text','note','callout'].includes(key)) {
        expanded = false;
        refresh();
      }
    } });
    button.dataset[shortcut ? 'quick' : 'tool'] = key;
    icon(button, key);
    if (!shortcut) element(button, 'span', { textContent: title });
    return button;
  }
  icon(header, 'grip');
  const quick = element(header, 'nav', { ariaLabel: '常用工具' });
  const shortcuts = {};
  for (const key of ['pick', 'roundRect', 'arrow', 'pen', 'callout']) shortcuts[key] = toolButton(quick, key, true);
  const undo = action(quick, 'undo', '撤销', () => travel(history, future));
  const redo = action(quick, 'redo', '重做', () => travel(future, history));
  let expanded = false;
  const toggle = action(header, 'tools', '标注工具与样式', () => {
    expanded = !expanded;
    refresh();
    avoidSelection();
  });
  const fold = action(header, 'collapse', '收起', () => {
    finish();
    collapsed = !collapsed;
    refresh();
  });
  const foldLabel = element(fold, 'span', { textContent: '展开标注' });
  const done = action(header, 'done', '完成', () => { finish(); open = false; refresh(); });
  const unfreeze = action(header, 'unfreeze', '已冻结 · 取消冻结', () => {
    finish();
    removeBackground();
    refresh();
  });
  const safety = element(body, 'footer');
  const title = element(safety, 'strong');
  for (const [key, name] of Object.entries({ pause: '暂停', resume: '恢复', stop: '紧急停止' })) {
    action(safety, key, name, event => {
      if (!event.isTrusted) return;
      if (key === 'resume') { finish(); removeBackground(); collapsed = true; refresh(); }
      window.dispatchEvent(new CustomEvent('aap-control', { detail: key }));
    });
  }
  const palette = element(body, 'section', { className: 'palette', ariaLabel: '全部工具' });
  for (const key of Object.keys(tools)) buttons[key] = toolButton(palette, key, false);
  const settings = element(body, 'section', { className: 'settings' });
  const colors = element(settings, 'nav', { className: 'colors', ariaLabel: '常用笔色' });
  const swatches = [];
  for (const [name, color] of [['珊瑚', '#ff624d'], ['金黄', '#ffbf38'], ['青绿', '#00b58b'],
    ['蓝紫', '#6756f1'], ['白色', '#ffffff'], ['墨黑', '#1b1f2f']]) {
    const button = element(colors, 'button', { type: 'button', title: name, ariaLabel: name, onclick: () => {
      controls.color.value = color;
      controls.color.oninput();
    } });
    button.style.background = button.dataset.color = color;
    swatches.push(button);
  }
  function syncColors() {
    for (const button of swatches) button.setAttribute('aria-pressed', String(button.dataset.color === controls.color.value));
  }
  for (const [key, name, type, min, max, step] of [
    ['color', '颜色', 'color'], ['width', '粗细', 'number', 1, 40, 1], ['fontSize', '字号', 'number', 8, 96, 1],
    ['opacity', '透明度', 'range', 0.05, 1, 0.05], ['fill', '填充', 'checkbox'], ['dash', '虚线', 'checkbox'],
    ['label', '', 'text'],
  ]) {
    const label = element(type === 'color' ? colors : settings, 'label', { textContent: name });
    if (key === 'label') label.className = 'caption';
    const input = element(label, 'input', { type, ariaLabel: name || '批注文字', placeholder: '批注文字' });
    if (min) Object.assign(input, { min, max, step });
    input.dataset.style = key;
    controls[key] = input;
    input.oninput = () => {
      if (!input.validity.valid || (min && !input.value)) return;
      const value = type === 'checkbox' ? input.checked : min ? Number(input.value) : input.value;
      if (selected.length) {
        remember();
        for (const m of marks) if (selected.includes(m.id)) m[key] = value;
      }
      if (!selected.length || key !== 'label') style[key] = value;
      if (key === 'color') syncColors();
      draw();
    };
  }
  const font = element(settings, 'select', { ariaLabel: '字体' });
  font.dataset.style = 'fontFamily';
  controls.fontFamily = font;
  for (const [value, textContent] of [['system-ui', '系统字体'], ['serif', '衬线'], ['monospace', '等宽']]) {
    element(font, 'option', { value, textContent });
  }
  font.onchange = () => {
    if (selected.length) remember();
    style.fontFamily = font.value;
    for (const m of marks) if (selected.includes(m.id)) m.fontFamily = font.value;
    draw();
  };
  const actions = element(body, 'section', { className: 'actions' });
  const parentButton = action(actions, 'parent', '选父级', parent);
  const multiButton = action(actions, 'multiPick', '多选元素', () => {
    if (tool !== 'pick') switchTo('pick');
    multiPick = !multiPick;
    multiButton.setAttribute('aria-pressed', String(multiPick));
  });
  action(actions, 'finish', '结束连点', finish);
  action(actions, 'copy', '复制', duplicate);
  action(actions, 'delete', '删除', remove);
  element(body, 'small', { textContent: 'Shift 多选 · 移动时拖紫点缩放 · 多边形/折线按 Enter 完成 · Esc 收起 · Ctrl Z / Y 撤销重做' });

  function place(left, top) {
    const right = canvas.clientWidth - panel.offsetWidth;
    panel.style.left = left >= right ? 'auto' : clamp(left, right) + 'px';
    panel.style.top = clamp(top, canvas.clientHeight - panel.offsetHeight) + 'px';
    panel.style.right = left >= right ? '0px' : 'auto';
  }
  header.onpointerdown = e => {
    if (e.button || e.isPrimary === false || e.target !== header || movePanel || drag) return;
    if (e.isTrusted) header.setPointerCapture(e.pointerId);
    movePanel = { id: e.pointerId, x: e.clientX - panel.offsetLeft, y: e.clientY - panel.offsetTop };
  };
  header.onpointermove = e => {
    if (movePanel && movePanel.id === e.pointerId) place(e.clientX - movePanel.x, e.clientY - movePanel.y);
  };
  header.onlostpointercapture = header.onpointercancel = e => {
    if (movePanel && movePanel.id === e.pointerId) movePanel = null;
  };
  header.onpointerup = e => {
    if (!movePanel || movePanel.id !== e.pointerId) return;
    const right = canvas.clientWidth - panel.offsetWidth;
    if (panel.offsetLeft < 40 || panel.offsetLeft > right - 40) place(panel.offsetLeft < 40 ? 0 : right, panel.offsetTop);
    movePanel = null;
  };

  const point = e => ({ x: e.clientX, y: e.clientY });
  function hit(p) {
    return marks.findLast(({ box: b, missing }) => b && !missing &&
      p.x >= b.x - 6 && p.y >= b.y - 6 && p.x <= b.x + b.width + 6 && p.y <= b.y + b.height + 6);
  }
  function resizeHit(p, b) {
    return Math.hypot(p.x - b.x - b.width, p.y - b.y - b.height) < 10;
  }
  function updateCursor(p) {
    let cursor = 'default';
    if (hidden || !open || collapsed) cursor = frozen ? 'not-allowed' : 'default';
    else if (tool !== 'select') cursor = 'crosshair';
    else if (drag) cursor = drag.resize ? 'nwse-resize' : 'move';
    else if (p) {
      const m = hit(p);
      if (m) cursor = resizeHit(p, m.box) ? 'nwse-resize' : 'move';
    }
    if (canvas.style.cursor !== cursor) canvas.style.cursor = cursor;
  }
  function erase(p) {
    const m = hit(p);
    if (m) { marks = marks.filter(item => item !== m); draw(); }
  }
  function elementUnder(e) {
    const node = document.elementsFromPoint(e.clientX, e.clientY).find(el => el !== host);
    return e.altKey ? node?.parentElement : node;
  }
  function avoidSelection() {
    if (movePanel || panel.hidden || collapsed || !panel.offsetWidth) return;
    const boxes = marks.filter(m => selected.includes(m.id) && m.box && !m.missing).map(m => m.box);
    if (!boxes.length) return;
    const w = panel.offsetWidth, h = panel.offsetHeight;
    const right = canvas.clientWidth - w, bottom = canvas.clientHeight - h;
    const overlap = (x, y) => boxes.reduce((sum, b) => sum +
      Math.max(0, Math.min(x + w, b.x + b.width + 8) - Math.max(x, b.x - 8)) *
      Math.max(0, Math.min(y + h, b.y + b.height + 8) - Math.max(y, b.y - 8)), 0);
    let best = overlap(panel.offsetLeft, panel.offsetTop);
    if (!best) return;
    for (const [x, y] of [[right, 0], [0, 0], [right, bottom], [0, bottom]]) {
      const area = overlap(x, y);
      if (area < best) { place(x, y); best = area; }
    }
  }
  function pick(node, shift) {
    if (!node || node === host) return;
    const selector = selectorOf(node);
    const old = marks.find(m => m.selector === selector);
    if (old) {
      choose(shift ? selected.includes(old.id) ? selected.filter(v => v !== old.id) : [...selected, old.id] : [old.id]);
      return;
    }
    remember();
    const mark = { ...style, kind: 'pick', selector, id: uid() };
    marks.push(mark);
    choose(shift ? [...selected, mark.id] : [mark.id]);
  }
  canvas.onpointerdown = e => {
    if (e.button || e.isPrimary === false || drag || movePanel || hidden || !open || collapsed) return;
    e.preventDefault();
    canvas.focus({ preventScroll: true });
    if (e.isTrusted) canvas.setPointerCapture(e.pointerId);
    const p = point(e);
    if (tool === 'pick') {
      hoverNode = null;
      if (!frozen) pick(elementUnder(e), e.shiftKey || multiPick);
      return;
    }
    if (tool === 'select') {
      const m = hit(p);
      if (!m) { choose([]); return; }
      if (e.shiftKey && selected.includes(m.id)) { choose(selected.filter(v => v !== m.id)); return; }
      if (!selected.includes(m.id)) choose(e.shiftKey ? [...selected, m.id] : [m.id]);
      drag = { pointerId: e.pointerId, p, before: snapshot(), resize: resizeHit(p, m.box) };
      updateCursor();
      return;
    }
    if (tool === 'eraser') {
      drag = { pointerId: e.pointerId, p, before: snapshot() };
      erase(p);
      return;
    }
    if (['polygon', 'polyline'].includes(tool)) {
      drag = { pointerId: e.pointerId, multiClick: true };
      draft ||= { ...style, id: uid(), kind: tool, points: [] };
      draft.points.push(p);
      draft.box = bounds(draft.points);
      draw();
      return;
    }
    drag = { pointerId: e.pointerId, p, shift: e.shiftKey };
    draft = { ...style, kind: tool, id: uid(), box: bounds([p]) };
    if (['line', 'arrow', 'doubleArrow', 'curve', 'pen', 'highlight'].includes(tool)) draft.points = [p];
    if (tool === 'marquee') Object.assign(draft, { color: '#6756f1', dash: true, fill: false, label: '' });
  };
  canvas.onpointerleave = () => { if (hoverNode) { hoverNode = null; draw(); } };
  canvas.onpointermove = e => {
    if (e.isPrimary === false || movePanel) return;
    if (tool === 'select' && !drag) updateCursor(point(e));
    if (tool === 'pick' && !frozen && open && !hidden && !collapsed) {
      const node = elementUnder(e);
      if (hoverNode !== node) { hoverNode = node; draw(); }
      return;
    }
    if (!drag || drag.pointerId !== e.pointerId || drag.multiClick) return;
    const p = point(e);
    const dx = p.x - drag.p.x, dy = p.y - drag.p.y;
    if (tool === 'eraser') { erase(p); return; }
    if (tool === 'select') {
      if (!dx && !dy && !drag.moved) return;
      drag.moved = true;
      marks = copy(drag.before.marks);
      for (const m of marks) {
        if (!selected.includes(m.id) || !m.box) continue;
        delete m.selector;
        if (!drag.resize) { translate(m, dx, dy); continue; }
        const b = m.box;
        const width = Math.max(1, b.width + dx), height = Math.max(1, b.height + dy);
        for (const pt of m.points || []) {
          pt.x = b.x + (pt.x - b.x) * width / (b.width || 1);
          pt.y = b.y + (pt.y - b.y) * height / (b.height || 1);
        }
        Object.assign(b, { width, height });
      }
    } else {
      if (draft.points) {
        if (['line', 'arrow', 'doubleArrow'].includes(tool)) draft.points[1] = p;
        else draft.points.push(p);
      }
      draft.box = bounds(draft.points || [drag.p, p]);
    }
    draw();
  };
  canvas.onpointerup = e => {
    if (!drag || drag.pointerId !== e.pointerId) return;
    if (drag.multiClick) { drag = null; return; }
    if (tool !== 'eraser') canvas.onpointermove(e);
    if (tool === 'eraser') {
      if (marks.length !== drag.before.marks.length) remember(drag.before);
    } else if (tool === 'select') {
      if (drag.moved) remember(drag.before);
    } else if (tool === 'marquee') {
      const a = draft.box;
      const ids = marks.filter(({ box: b }) => b && a.x <= b.x + b.width && a.y <= b.y + b.height &&
        b.x <= a.x + a.width && b.y <= a.y + a.height).map(m => m.id);
      selected = drag.shift ? [...new Set([...selected, ...ids])] : ids;
    } else if (draft) {
      const b = draft.box;
      if (['text', 'note', 'callout', 'number'].includes(tool)) {
        if (b.width < 10) b.width = tool === 'number' ? Math.max(30, draft.fontSize + 10) : Math.max(130, draft.label.length * draft.fontSize + 12);
        if (b.height < 10) b.height = tool === 'number' ? Math.max(30, draft.fontSize + 10) : draft.fontSize + 17;
        if (tool === 'number' && !draft.label) draft.label = String(1 + marks.filter(m => m.kind === 'number').length);
        style.label = '';
      }
      remember();
      marks.push(draft);
      selected = [draft.id];
    }
    drag = draft = null;
    choose(selected);
    updateCursor(point(e));
  };
  function cancelGesture() {
    movePanel = null;
    if (!hoverNode && !drag && !draft) { updateCursor(); return; }
    if (drag?.before) ({ marks, sx, sy } = drag.before);
    hoverNode = draft = drag = null;
    updateCursor();
    draw();
  }
  // Normal pointerup also fires lostpointercapture. Preserve completed polygon vertices.
  canvas.onlostpointercapture = canvas.onpointercancel = e => {
    if (drag && drag.pointerId === e.pointerId) cancelGesture();
  };
  window.addEventListener('blur', cancelGesture, { signal: abort.signal });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cancelGesture();
  }, { signal: abort.signal });
  // A second hand may use the toolbar before the drawing hand lifts.
  panel.addEventListener('pointerdown', () => {
    if (drag) cancelGesture();
  }, { capture: true, signal: abort.signal });

  // Keep edit gestures inside the shadow tree. Leave browser zoom and scrolling available.
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick',
    'input', 'change', 'contextmenu', 'keypress', 'keyup']) {
    shadow.addEventListener(type, e => e.stopPropagation());
  }
  function keydown(e) {
    if (!open || collapsed || hidden) return;
    if (e.altKey && e.shiftKey) return;
    e.stopPropagation();
    if (e.isComposing) return;
    if ((drag || movePanel) && e.key !== 'Escape') {
      if (['Enter', 'Tab', 'Delete', 'Backspace', ' ', 'v', 'p'].includes(e.key) ||
          ((e.ctrlKey || e.metaKey) && ['d', 'z', 'y'].includes(e.key.toLowerCase()))) e.preventDefault();
      return;
    }
    if (e.key === 'Tab') {
      const tabs = [canvas, ...panel.querySelectorAll('button,input,select')].filter(node => !node.disabled && node.getClientRects().length);
      const index = tabs.indexOf(shadow.activeElement);
      tabs[(index + tabs.length + (e.shiftKey ? -1 : 1)) % tabs.length].focus();
    } else if (e.key === 'Escape') {
      if (draft || drag || movePanel) cancelGesture();
      else { collapsed = true; refresh(); }
    } else if (['INPUT', 'SELECT'].includes(e.composedPath()[0].tagName)) return;
    else if (e.ctrlKey || e.metaKey) {
      if (e.key.toLowerCase() === 'z' && !e.shiftKey) travel(history, future);
      else if (['y', 'z'].includes(e.key.toLowerCase())) travel(future, history);
      else if (e.key.toLowerCase() === 'd') duplicate();
      else return;
    } else if (e.key === 'Delete' || e.key === 'Backspace') remove();
    else if (e.key === 'Enter' && draft) finish();
    else if (e.key === 'v') switchTo('select');
    else if (e.key === 'p') switchTo('pen');
    else return;
    e.preventDefault();
  }
  canvas.addEventListener('wheel', e => { if (frozen && !e.ctrlKey) e.preventDefault(); }, { passive: false });
  window.addEventListener('keydown', keydown, { capture: true, signal: abort.signal });
  function update(event) {
    if (event?.type === 'scroll' || event?.type === 'resize') {
      hoverNode = null;
      updateCursor();
    }
    if (!host.isConnected) { dispose(); return; }
    if (!frame) frame = requestAnimationFrame(() => {
      frame = null;
      if (!panel.hidden && panel.style.left) place(panel.offsetLeft, panel.offsetTop);
      draw();
    });
  }
  for (const type of ['scroll', 'resize']) {
    window.addEventListener(type, update, { capture: true, signal: abort.signal });
    window.visualViewport?.addEventListener(type, update, { signal: abort.signal });
  }
  const observer = new MutationObserver(update);
  observer.observe(root, { childList: true, subtree: true, attributes: true });
  const resize = new ResizeObserver(update);
  resize.observe(panel);
  function dispose() {
    observer.disconnect();
    resize.disconnect();
    abort.abort();
    removeBackground();
    if (frame) cancelAnimationFrame(frame);
    if (document.getElementById(id) === host || !document.getElementById(id)) root.removeAttribute('data-aap-annotation-lock');
    host.remove();
  }
  function command(req) {
    const { op, marks: input, tool: next } = req;
    if (op === 'open' || op === 'render' || (drag && (op === 'hide' || op === 'hideAll'))) cancelGesture();
    if (op === 'open' && req.frozenPng) return freeze(req);
    if (op === 'clear') {
      dispose();
      return { marks: [], open: false, frozen: false, hidden: false, selected: [], tool };
    }
    if (op === 'render' || op === 'open') {
      sync();
      if (Array.isArray(input)) {
        marks = copy(input);
        boundNodes.clear();
        for (const mark of marks) mark.id ??= uid();
        selected = [];
        history.length = future.length = 0;
      }
      open = op === 'open';
      hidden = collapsed = false;
      switchTo(next || tool);
      refresh();
      if (open) canvas.focus({ preventScroll: true });
    } else if (op === 'hide' || op === 'hideAll' || op === 'restore') {
      hidden = op === 'restore' ? false : op;
      refresh();
    } else draw();
    return { frozen: !!frozen, viewport: copy(frozen || viewport()), domBinding: !frozen,
      marks: copy(marks), open, collapsed, hidden: !!hidden, selected: [...selected], tool };
  }
  host[slot] = command;
  // A native modal is in the browser's top layer, above any z-index.
  const modal = document.querySelector?.('dialog:modal');
  (modal || root).append(host);
  try {
    if (host.showPopover && (modal || document.querySelector(':popover-open'))) {
      host.popover = 'manual';
      host.showPopover();
    }
    const result = command(request);
    return result instanceof Promise ? result.catch(error => { dispose(); throw error; }) : result;
  }
  catch (error) { dispose(); throw error; }
}
