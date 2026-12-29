// Serialized directly into the page. Keep helpers local, return no DOM nodes,
// page text, URLs, field values or raw audit snippets.
export function reviewAudit({ op, viewport, marks = [], issues = [], audit, selector, selectors = [], styles = {}, limit = 40 }) {
  const round = n => Math.round(n * 100) / 100;
  const box = el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x: round(x), y: round(y), width: round(width), height: round(height) };
  };
  const hash = value => {
    let n = 2166136261;
    for (const ch of JSON.stringify(value)) n = Math.imul(n ^ ch.codePointAt(0), 16777619);
    return (n >>> 0).toString(36);
  };
  const mobile = !!viewport?.mobile;
  const display = globalThis.screen;
  const visual = globalThis.visualViewport;
  const ua = globalThis.navigator?.userAgent || '';
  const mobilePlatform = /iPhone|iPod|iPad/i.test(ua) ? 'ios' : /Android/i.test(ua) ? 'android' : null;
  // Expose only known viewport directives. Arbitrary meta content can contain private data.
  const meta = document.querySelector?.('meta[name="viewport" i]');
  const directives = meta?.content || '';
  const initial = directives.match(/(?:^|[,;\s])initial-scale\s*=\s*(\d+(?:\.\d+)?)(?=$|[,;\s])/i);
  const context = {
    route: hash(location.href), width: innerWidth, height: innerHeight,
    scrollX, scrollY, dpr: devicePixelRatio, dark: matchMedia('(prefers-color-scheme: dark)').matches,
    mobile, screen: display && { width: display.width, height: display.height },
    visualViewport: visual && { width: visual.width, height: visual.height, scale: visual.scale,
      offsetLeft: visual.offsetLeft, offsetTop: visual.offsetTop },
    maxTouchPoints: globalThis.navigator?.maxTouchPoints ?? 0,
    coarse: matchMedia('(pointer: coarse)').matches, hover: matchMedia('(hover: hover)').matches,
    mobileUA: /Mobile/i.test(ua), mobilePlatform, orientation: display?.orientation?.type ?? null,
    metaViewport: { present: !!meta, deviceWidth: /(?:^|[,;\s])width\s*=\s*device-width(?=$|[,;\s])/i.test(directives),
      initialScale: initial ? Number(initial[1]) : null },
  };
  const viewportMatches = Boolean(viewport) && display?.width === viewport.width && display?.height === viewport.height
    && (viewport.deviceScaleFactor == null || Math.abs(viewport.deviceScaleFactor - context.dpr) < 0.001);
  context.mobileVerified = mobile && context.mobileUA && !!mobilePlatform
    && (!viewport?.mobilePlatform || viewport.mobilePlatform === mobilePlatform)
    && viewportMatches
    && context.maxTouchPoints > 0 && context.coarse && !context.hover;
  if (mobile && !context.mobileVerified) throw Error('Mobile review requires matching screen, DPR, phone UA and touch emulation');
  const width = Number(innerWidth);
  context.viewportClass = mobile ? 'mobile-emulated'
    : (!Number.isFinite(width) || width <= 0 ? 'unknown' : (width < 1024 ? 'narrow' : 'desktop'));
  const result = { context, issues: [], marks: [] };
  const unique = css => {
    if (!css) return null;
    try {
      if (css.startsWith('/') || css.startsWith('xpath=')) {
        const list = document.evaluate(css.replace(/^xpath=/, ''), document, null, 7, null);
        return list.snapshotLength === 1 && list.snapshotItem(0).nodeType === 1 ? list.snapshotItem(0) : null;
      }
      const all = document.querySelectorAll(css);
      return all.length === 1 ? all[0] : null;
    } catch { return null; }
  };
  const required = css => {
    const el = unique(css);
    if (!el) throw Error('Review requires a unique CSS selector');
    return el;
  };
  const previewId = '__aap_review_preview_v1';
  const previewNode = document.getElementById(previewId);
  if (op === 'reset' || op === 'preview') {
    if (previewNode && !previewNode.matches('style[data-aap-review-preview]')) throw Error('Preview id conflict');
    if (op === 'reset') {
      previewNode?.remove();
      return { ...result, reset: Boolean(previewNode) };
    }
    const el = required(selector);
    const props = Object.entries(styles).map(([key, value]) => {
      const name = key.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
      const allowed = /^(?:(?:min-|max-)?(?:width|height)|(?:padding|margin)(?:-(?:top|right|bottom|left))?|(?:row-|column-)?gap|font-size|font-weight|line-height|letter-spacing|border-radius|color|background-color|text-align|align-items|justify-content|flex-wrap)$/;
      if (!allowed.test(name) || !/^(?:#[\da-f]{3,8}|[a-z-]+|[-\d.% a-z]+|rgba?\([\d.,% /]+\))$/i.test(value)
          || String(value).length > 80 || !CSS.supports(name, value)) throw Error('Unsupported review preview style');
      return [name, value];
    });
    if (!props.length) throw Error('Preview styles required');
    const node = document.createElement('style');
    node.id = previewId;
    node.dataset.aapReviewPreview = '1';
    document.head.append(node);
    try {
      // Assign through CSSOM so user input cannot add rules or @imports.
      const sheet = node.sheet;
      const rule = sheet.cssRules[sheet.insertRule(':root {}')];
      rule.selectorText = selector;
      if (!rule.selectorText || unique(rule.selectorText) !== el) throw Error('Unsupported preview selector');
      for (const [k, v] of props) rule.style.setProperty(k, v, 'important');
      previewNode?.remove();
    } catch (error) {
      node.remove();
      throw error;
    }
    return { ...result, preview: true, box: box(el) };
  }

  const visible = el => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === 'visible'
      && (!el.checkVisibility || el.checkVisibility({ opacityProperty: true }));
  };
  const viewBounds = () => {
    const left = visual?.offsetLeft ?? 0;
    const top = visual?.offsetTop ?? 0;
    return { left, top, right: left + (visual?.width ?? innerWidth), bottom: top + (visual?.height ?? innerHeight) };
  };
  const onScreen = r => {
    const view = viewBounds();
    const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    return r.x < view.right && r.x + r.width > view.left && r.y < view.bottom && r.y + r.height > view.top
      && cx >= view.left && cx <= view.right && cy >= view.top && cy <= view.bottom;
  };
  const path = el => {
    const parts = [];
    for (let node = el; node && node.parentElement; node = node.parentElement) {
      let i = 1;
      for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) i++;
      parts.unshift(':nth-child(' + i + ')');
    }
    return [':root', ...parts].join('>');
  };
  const key = el => ['data-key', 'data-id', 'data-testid', 'id', 'name', 'href'].map(k => el.getAttribute(k));
  const content = el => (el.textContent || '').trim().replace(/\s+/g, ' ');
  const fingerprint = el => {
    const row = el.closest('li,tr,[role=row],[role=listitem],[data-key],[data-id],article');
    const scope = el.closest('form,dialog,section,main,nav,[role=dialog]');
    const ancestor = el.parentElement?.closest?.('[data-id],[data-key],[data-testid],li,tr,article,[role=row],[role=listitem]');
    return hash([ancestor && [key(ancestor), content(ancestor)], el.localName, el.getAttribute('role'), key(el), el.getAttribute('type'),
      el.matches('button,a,label,[role=button]') && [el.getAttribute('aria-label'), content(el)],
      row && [key(row), content(row)], scope && key(scope)]);
  };
  const cache = new Map();
  const target = el => el && ({
    selector: path(el), tag: el.localName, role: el.getAttribute('role')?.match(/^[a-z]{1,24}$/)?.[0],
    fingerprint: fingerprint(el), box: box(el),
    ambiguous: locate({ tag: el.localName, fingerprint: fingerprint(el) }) !== el,
  });
  const rectMark = (id, rect, label) => ({ id, kind: 'rect', box: rect, label });
  if (op === 'measure') {
    const keys = selectors.length ? selectors : [selector];
    const measurements = keys.slice(0, 20).map((css, i) => {
      const el = required(css);
      const style = getComputedStyle(el);
      const names = ['margin', 'padding', 'gap', 'fontSize', 'lineHeight', 'fontWeight', 'color',
        'backgroundColor', 'display', 'borderRadius', 'borderWidth', 'alignItems', 'justifyContent'];
      const t = target(el);
      const { width, height } = t.box;
      result.marks.push({ ...rectMark('measure-' + i, t.box, width + ' × ' + height + ' px'), target: t, context });
      return { target: t, box: t.box, styles: Object.fromEntries(names.map(name => [name, style[name]])) };
    });
    const alignment = measurements.slice(1).map(({ box: b }, i) => {
      const a = measurements[i].box;
      const dx = b.x - a.x, dy = b.y - a.y;
      return {
        from: i, to: i + 1, left: round(dx), top: round(dy),
        right: round(dx + b.width - a.width), bottom: round(dy + b.height - a.height),
        centerX: round(dx + (b.width - a.width) / 2), centerY: round(dy + (b.height - a.height) / 2),
        gapX: round(Math.max(0, dx - a.width, -dx - b.width)),
        gapY: round(Math.max(0, dy - a.height, -dy - b.height)),
      };
    });
    function line(id, x, y, endX, endY, label, dash = false) {
      if (x === endX && y === endY) return;
      const points = [{ x: round(x), y: round(y) }, { x: round(endX), y: round(endY) }];
      const bounds = { x: round(Math.min(x, endX)), y: round(Math.min(y, endY)),
        width: round(Math.abs(x - endX)), height: round(Math.abs(y - endY)) };
      result.marks.push({ id, kind: dash ? 'line' : 'doubleArrow', points, box: bounds,
        label, dash, color: dash ? '#7c3aed' : '#007d87', width: 1.5, fontSize: 12 });
    }
    // Keep rectangles first for the default detail crop. At most 98 marks
    // for 20 elements: 20 boxes, 40 dimensions, 38 gaps or guides.
    for (const [i, item] of measurements.entries()) {
      const { x, y, width, height } = item.box;
      const bottom = y + height, right = x + width;
      const yy = bottom + 22 <= innerHeight ? bottom + 18 : y + 5;
      const xx = right + 48 <= innerWidth ? right + 6 : Math.max(1, x - 6);
      line('width-' + i, x, yy, right, yy, width + ' px');
      line('height-' + i, xx, y, xx, bottom, height + ' px');
    }
    for (const pair of alignment) {
      const a = measurements[pair.from].box, b = measurements[pair.to].box;
      const [left, right] = a.x <= b.x ? [a, b] : [b, a];
      const [top, bottom] = a.y <= b.y ? [a, b] : [b, a];
      if (pair.gapX > 0) {
        const y = pair.gapY ? top.y + top.height : (bottom.y + Math.min(a.y + a.height, b.y + b.height)) / 2;
        line('gap-x-' + pair.from, left.x + left.width, y, right.x, y, pair.gapX + ' px');
      } else {
        const x = left.x;
        line('align-x-' + pair.from, x, top.y, x, Math.max(a.y + a.height, b.y + b.height), 'Δx ' + pair.left + ' px', true);
      }
      if (pair.gapY > 0) {
        const x = pair.gapX ? bottom.x : (right.x + Math.min(a.x + a.width, b.x + b.width)) / 2;
        line('gap-y-' + pair.from, x, top.y + top.height, x, bottom.y, pair.gapY + ' px');
      } else {
        const y = top.y;
        line('align-y-' + pair.from, left.x, y, Math.max(a.x + a.width, b.x + b.width), y, 'Δy ' + pair.top + ' px', true);
      }
    }
    return { ...result, measurements, alignment };
  }

  function locate(t) {
    if (t?.ambiguous || !t?.fingerprint || !/^[a-z][a-z0-9-]*$/.test(t.tag)) return null;
    if (!cache.has(t.tag)) {
      const nodes = document.getElementsByTagName(t.tag);
      const index = new Map();
      if (nodes.length <= 5000) {
        for (const node of nodes) {
          const id = fingerprint(node);
          index.set(id, index.has(id) ? null : node);
        }
      }
      cache.set(t.tag, index);
    }
    return cache.get(t.tag).get(t.fingerprint) || null;
  }
  function hitAt(x, y) {
    const overlays = new Set(['aap-review-ink', '__aap_ui_annotations', '__aap_live_guide_root']);
    return document.elementsFromPoint
      ? document.elementsFromPoint(x, y).find(el => !overlays.has(el.id)) || null
      : document.elementFromPoint(x, y);
  }
  function bind(mark) {
    if (mark.domBinding === false || mark.missing) return null;
    if (mark.target) return mark.context?.route === context.route ? locate(mark.target) : null;
    if (mark.selector) return unique(mark.selector);
    const r = mark.box;
    const point = r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : mark.points?.[0];
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
    return hitAt(point.x, point.y);
  }
  function follow(mark, t, prior) {
    const copy = { ...mark, target: t || prior, context };
    if (!t) {
      // A drawing layer may use querySelector (first match). Never let it
      // silently pick one candidate after our uniqueness check failed.
      delete copy.selector;
      if (mark.selector) {
        copy.missing = true;
        delete copy.box;
      }
      return copy;
    }
    if (mark.selector) copy.selector = t.selector;
    const dx = t.box.x - (prior?.box.x ?? t.box.x), dy = t.box.y - (prior?.box.y ?? t.box.y);
    if (mark.box) copy.box = { ...mark.box, x: mark.box.x + dx, y: mark.box.y + dy };
    if (mark.points) copy.points = mark.points.map(p => ({ x: p.x + dx, y: p.y + dy }));
    if (!mark.points && (!mark.box || (prior && ['x','y','width','height'].every(k => mark.box[k] === prior.box[k])))) copy.box = t.box;
    return copy;
  }
  const inspect = el => {
    const r = box(el), style = getComputedStyle(el);
    return { ...r, color: style.color, backgroundColor: style.backgroundColor, fontSize: style.fontSize,
      padding: style.padding, margin: style.margin, gap: style.gap, zIndex: style.zIndex, display: style.display };
  };
  const matches = (actual, expected) => {
    if (!actual || !expected || typeof expected !== 'object' || !Object.keys(expected).length) return null;
    let pass = true;
    for (const [name, value] of Object.entries(expected)) {
      if (/^(min|max)(Width|Height)$/.test(name) && Number.isFinite(value)) {
        const n = name.endsWith('Width') ? actual.width : actual.height;
        pass &&= name.startsWith('min') ? n >= value : n <= value;
      } else if (Object.hasOwn(actual, name) && typeof actual[name] === typeof value) {
        pass &&= actual[name] === value;
      } else return null;
    }
    return pass;
  };
  if (op === 'bind') {
    for (const mark of marks) {
      const el = bind(mark);
      const t = target(el);
      const actual = el && inspect(el);
      const judgment = matches(actual, mark.expected) == null ? 'human' : 'program';
      result.marks.push(follow(mark, t, mark.target));
      result.issues.push({
        id: 'mark-' + mark.id, markId: mark.id, target: t, context, actual, judgment,
        expected: mark.expected ?? mark.label ?? '人工确认', rule: 'annotation',
        severity: mark.severity ?? 'medium', status: el && !t.ambiguous ? 'open' : 'needs_review',
        ...(!el ? { reason: 'target_unavailable' } : t.ambiguous ? { reason: 'ambiguous_identity' } : {}),
      });
    }
    return result;
  }

  const named = el => Boolean(el.getAttribute('aria-label')?.trim() || el.getAttribute('title')?.trim()
    || el.getAttribute('aria-labelledby')?.split(/\s+/).some(id => document.getElementById(id)?.textContent.trim())
    || Array.from(el.labels || []).some(label => content(label)));
  const field = 'input:not([type=hidden],[type=button],[type=image],[type=submit],[type=reset]),textarea,select';
  const loading = '[aria-busy=true],progress,[role=progressbar],[data-state=loading],[data-loading=true]';
  const empty = '[data-state=empty],[data-empty=true],.empty-state';
  const error = '[role=alert],[data-state=error],[data-error=true],.error-message';
  const modal = 'dialog[open],[role=dialog],[role=alertdialog]';
  const action = 'button,[role=button],a[href]';
  const linked = (el, attr) => el.getAttribute(attr)?.split(/\s+/)
    .some(id => document.getElementById(id)?.textContent.trim()) || false;
  const actionName = el => named(el) || !!content(el) || !!el.querySelector('img[alt]:not([alt=""])');
  const stateEvidence = el => ({
    hasText: !!content(el), named: named(el),
    actions: Array.from(el.querySelectorAll(action)).filter(visible).length,
    announced: el.matches('[role=status],[role=alert],[aria-live=polite],[aria-live=assertive]'),
  });
  const touchControls = 'button,a[href],input,select,textarea,[role=button]';
  const pageRule = name => name === 'mobile-viewport' || name === 'responsive-width';
  const checks = {
    ...(mobile && {
      'mobile-viewport': ['html', '声明移动视口 width=device-width 或 initial-scale=1',
        () => context.metaViewport, a => a.present && (a.deviceWidth || a.initialScale === 1)],
    }),
    'responsive-width': ['html', '页面宽度适配当前视口', el => ({
      scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, excess: el.scrollWidth - el.clientWidth,
    }), a => a.excess <= 1],
    'small-touch-target': [mobile ? touchControls : '*',
      '点击区域至少 24 × 24 CSS px', box, a => a.width >= 24 && a.height >= 24],
    'loading-feedback': [loading, '核实加载状态是否有说明或进度反馈', el => ({
      ...stateEvidence(el), busy: el.matches('[aria-busy=true]'),
      progress: el.matches('progress,[role=progressbar]') || !!el.querySelector('progress,[role=progressbar]'),
    }), a => a.hasText || a.named || a.progress],
    'empty-feedback': [empty, '确认空状态有原因说明和可用下一步', stateEvidence, a => a.hasText && a.actions > 0],
    'error-feedback': [error, '核对错误提示、原因和可恢复操作', el => ({
      ...stateEvidence(el), explicit: el.matches('[data-state=error],[data-error=true],.error-message'),
    }), a => !a.explicit || a.hasText && (a.announced || a.actions > 0)],
    'dialog-actions': [modal, '确认弹窗提供可见的操作或退出途径', el => ({
      actions: Array.from(el.querySelectorAll(action + ',input[type=submit],input[type=button]'))
        .filter(node => visible(node) && !node.matches(':disabled,[aria-disabled=true]')).length,
    }), a => a.actions > 0],
    'table-actions': [':is(table,[role=table],[role=grid]) :is(button,[role=button],a[href])',
      '核对表格操作按钮的可访问名称与所属记录', el => ({
        named: actionName(el), inRow: !!el.closest('tr,[role=row]'),
      }), a => a.named],
    'interaction-keyboard': ['[role=button]:not(button,input,a[href],summary)',
      '确认自定义按钮可通过键盘聚焦和操作', el => ({
        tabIndex: el.tabIndex, grouped: !!el.closest('[role=toolbar],[role=grid],[role=menu]'),
      }), a => a.tabIndex >= 0 || a.grouped],
    'interaction-feedback': ['[aria-expanded],[aria-pressed]', '检查展开或切换状态与反馈区域是否一致', el => {
      const ids = el.getAttribute('aria-controls')?.trim().split(/\s+/).filter(Boolean) || [];
      const controlled = ids.map(id => document.getElementById(id));
      const expanded = el.getAttribute('aria-expanded');
      const pressed = el.getAttribute('aria-pressed');
      return { expanded: expanded == null ? null : expanded === 'true', pressed: pressed == null ? null : pressed === 'true',
        controls: ids.length, found: controlled.filter(Boolean).length, visible: controlled.filter(node => node && visible(node)).length,
        valid: [null, 'true', 'false'].includes(expanded) && [null, 'true', 'false', 'mixed'].includes(pressed) };
    }, a => a.valid && (!a.expanded || !a.controls || a.visible > 0)],
    'form-label': [field, '为表单项关联标签或可访问名称', el => ({ named: named(el) }), a => a.named],
    'form-error': ['[aria-invalid=true]', '确认错误说明和修正路径', el => ({
      described: !!el.getAttribute('aria-describedby'), descriptionFound: linked(el, 'aria-describedby'),
      errorMessage: linked(el, 'aria-errormessage'),
    }), a => a.descriptionFound || a.errorMessage],
    'table-headers': ['table,[role=table]', '确认数据表具有行或列标题', el => ({
      headers: el.querySelectorAll('th,[role=columnheader],[role=rowheader]').length,
    }), a => a.headers > 0],
    'dialog-name': ['dialog[open],[role=dialog],[role=alertdialog]', '为弹窗关联标题', el => ({ named: named(el) }), a => a.named],
    'dialog-focus': ['[aria-modal=true],dialog[open]', '核对焦点进入、退出和键盘关闭方式',
      el => ({ focused: el.contains(document.activeElement) }), a => a.focused],
    'resource-image': ['img[src],img[srcset]', '确认图片加载成功', el => ({
      complete: el.complete, width: el.naturalWidth,
    }), a => a.complete ? a.width > 0 : null],
    'state-feedback': ['[aria-busy=true],[role=status],[role=alert]', '确认加载、空态或异常反馈可理解', el => ({
      busy: el.getAttribute('aria-busy') === 'true', hasText: !!content(el),
    }), () => true],
    'interaction-hit': [touchControls, '确认控件中心可点击，排查遮挡和层级', el => {
      const r = box(el);
      const hit = hitAt(r.x + r.width / 2, r.y + r.height / 2);
      return { hit: hit ? el.contains(hit) : null, zIndex: getComputedStyle(el).zIndex, blocker: hit?.localName };
    }, a => a.hit],
    'img-missing-alt': ['img', '为图片提供 alt 属性', el => ({ alt: el.hasAttribute('alt') }), a => a.alt],
  };
  const observations = new Set(['loading-feedback', 'error-feedback', 'empty-feedback', 'state-feedback',
    'table-actions', 'dialog-actions', 'interaction-feedback', 'interaction-keyboard', 'form-error']);
  const subjective = new Set([...observations, 'table-headers', 'dialog-focus', 'interaction-hit']);
  function sameEnvironment(previous) {
    if (!previous || typeof previous !== 'object') return false;
    if (previous.dpr !== context.dpr || previous.dark !== context.dark || !!previous.mobile !== mobile) return false;
    if (previous.viewportClass !== context.viewportClass) return false;
    if (context.viewportClass === 'unknown' || previous.viewportClass === 'unknown') return false;
    const beforeVisual = previous.visualViewport;
    const afterVisual = context.visualViewport;
    if (Boolean(beforeVisual) !== Boolean(afterVisual)) return false;
    const close = (a, b) => Math.abs((a ?? 0) - (b ?? 0)) < 0.001;
    if (!close(beforeVisual?.scale ?? 1, afterVisual?.scale ?? 1)
      || !close(beforeVisual?.offsetLeft, afterVisual?.offsetLeft)
      || !close(beforeVisual?.offsetTop, afterVisual?.offsetTop)
      || (beforeVisual?.width != null && afterVisual?.width != null && !close(beforeVisual.width, afterVisual.width))
      || (beforeVisual?.height != null && afterVisual?.height != null && !close(beforeVisual.height, afterVisual.height))) return false;
    if (!mobile) return previous.width === context.width && previous.height === context.height;
    // Adding a viewport meta tag can change layout dimensions on the same phone.
    return previous.mobileVerified && previous.mobilePlatform === mobilePlatform
      && previous.screen?.width === display.width && previous.screen?.height === display.height
      && previous.orientation === context.orientation;
  }
  if (op === 'verify') {
    for (const issue of issues) {
      const el = locate(issue.target);
      const current = target(el);
      let actual = null, passed = null, reason = 'manual_confirmation';
      const r = el && !pageRule(issue.rule) ? box(el) : null;
      const center = r && r.width > 0 && r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
      const inView = !r || Boolean(center && onScreen(r));
      const hitTesting = typeof document.elementsFromPoint === 'function' || typeof document.elementFromPoint === 'function';
      const hit = center && inView && hitTesting ? hitAt(center.x, center.y) : null;
      const occluded = Boolean(el && center && inView && hitTesting
        && (hit === null || (hit !== el && !el.contains?.(hit) && !hit.contains?.(el))));
      if (!el || (!pageRule(issue.rule) && !visible(el))) reason = 'target_missing_hidden_or_ambiguous';
      else if (issue.context?.route !== context.route) reason = 'route_changed';
      else if (r && !inView) reason = 'target_outside_viewport';
      else if (occluded) reason = 'target_occluded';
      else {
        const rule = Object.hasOwn(checks, issue.rule) && checks[issue.rule];
        if (issue.rule === 'annotation') {
          actual = inspect(el);
          passed = matches(actual, issue.expected);
        } else if (rule && el.matches(rule[0])) {
          actual = rule[2](el);
          passed = rule[3]?.(actual);
        }
        if (previewNode) reason = 'preview_active';
        else if (!sameEnvironment(issue.context)) reason = 'context_changed';
        else if (issue.judgment === 'program' && typeof passed === 'boolean') reason = null;
        const original = marks.find(m => m.id === issue.markId);
        result.marks.push(original ? follow(original, current, original.target || issue.target)
          : rectMark(issue.markId, current.box, issue.rule));
      }
      const comparison = {
        before: issue.actual, after: actual,
        comparable: !!actual && (reason === null || reason === 'manual_confirmation') && typeof passed === 'boolean',
        passed: reason === null ? passed : null,
      };
      result.issues.push({ ...issue, actual, currentTarget: current, verificationContext: context, reason, comparison,
        status: reason ? 'needs_review' : passed ? 'resolved' : 'open' });
    }
    return result;
  }

  if (op !== 'audit') throw Error('Unknown review operation');
  const cap = Math.min(100, Math.max(1, Number(limit) || 40));
  const seen = new Set();
  result.states = [];
  function add(rule, el, rect, expected, actual, automatic) {
    if (result.issues.length >= cap) { result.truncated = true; return; }
    const t = target(el);
    const id = rule + '-' + hash([context.route, t?.fingerprint, t && locate(t) ? null : t?.selector || rect]);
    if (seen.has(id)) return;
    seen.add(id);
    const markId = 'review-' + id;
    const judgment = automatic && el && !t.ambiguous ? 'program' : 'human';
    result.issues.push({ id, rule, markId, judgment, context, target: t, expected, actual,
      severity: ['resource-image','responsive-width','dialog-name'].includes(rule) ? 'high' : 'medium',
      status: judgment === 'program' ? 'open' : 'needs_review' });
    if (rect) result.marks.push({ ...rectMark(markId, rect, rule), target: t, context });
  }
  for (const [rule, [css, expected, measure, pass]] of Object.entries(checks)) {
    if (css === '*' || rule === 'img-missing-alt') continue;
    const nodes = document.querySelectorAll(css);
    if (nodes.length > 500) result.truncated = true;
    for (const el of Array.from(nodes).slice(0, 500)) {
      if (!pageRule(rule) && (!visible(el) || el.matches(':disabled,[aria-disabled=true]'))) continue;
      const actual = measure(el);
      const passed = pass?.(actual);
      if (observations.has(rule)) {
        if (result.states.length < 80) {
          result.states.push({ rule, box: box(el), actual, candidate: passed === false });
        } else result.truncated = true;
      }
      if (pass && passed !== false) continue;
      add(rule, el, box(el), expected, actual, pass && !subjective.has(rule));
      if (result.issues.length >= cap) { result.truncated = true; break; }
    }
  }
  const labels = {
    overflowNodes: '核对内容是否越界', clippedTextNodes: '核对截断内容能否完整阅读',
    overlaps: '核对层级及遮挡', brokenImages: '检查资源和显示比例',
    contrastIssues: '核对前景与背景对比度', a11yIssues: '核对可访问名称和操作区域',
  };
  for (const [group, label] of Object.entries(labels)) {
    for (const item of audit?.issues?.[group] || []) {
      if (result.issues.length >= cap) { result.truncated = true; return result; }
      const source = item.a || item;
      const rect = source.rect;
      const candidate = unique(source.selector);
      const atRect = node => {
        const bounds = box(node);
        return Object.keys(bounds).every(k => Math.abs(bounds[k] - rect[k]) <= 1);
      };
      let el = candidate && rect && atRect(candidate) ? candidate : null;
      if (!el && rect && source.selector && !source.selector.includes('>>>')) {
        try {
          const hits = Array.from(document.querySelectorAll(source.selector)).filter(atRect);
          if (hits.length === 1) el = hits[0];
        } catch { /* Non-CSS selectors retain their region only. */ }
      }
      const rule = item.kind || group;
      const check = ['small-touch-target','img-missing-alt'].includes(rule) && checks[rule];
      const actual = check && el ? check[2](el) : {
        box: rect, other: item.b?.rect, ratio: item.contrastRatio, minimum: item.minRequired,
      };
      add(rule, el, rect, check ? check[1] : label, actual, Boolean(check));
    }
  }
  return result;
}
