/**
 * 浏览器交互控件地图与稳定选择器生成器（纯页面可序列化 DOM 函数，零外部依赖）。
 * 支持穿透开放 Shadow DOM（输出 `>>>` 穿透选择器）与同源 Iframe（输出 `frame` 选择器），
 * 供 browser_extract(includeInteractive) 与 browser_batch 失败断点 failureContext 共用。
 */

export function extractInteractiveMapInPage({
  maxElements = 80,
  includeReadOnly = false,
  pierceShadow = true,
  includeIframes = true,
} = {}) {
  const limit = Math.max(1, Math.min(200, Number(maxElements) || 80));
  const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const clip = (value, max = 120) => normalize(value).slice(0, max);

  const isAapOverlay = el => Boolean(
    el && el.nodeType === 1 && (
      el.tagName === 'AAP-VISUAL'
      || /^(?:__browser_task_|__aap_)/.test(el.id || '')
      || el.closest?.('aap-visual,[id^="__browser_task_"],[id^="__aap_"]')
    ),
  );

  const isVisible = (el, viewWin) => {
    if (!el || !el.isConnected || isAapOverlay(el)) return false;
    const style = (viewWin || window).getComputedStyle(el);
    if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0) return false;
    const rects = el.getClientRects();
    if (!rects.length) return false;
    const box = el.getBoundingClientRect();
    return box.width >= 2 && box.height >= 2;
  };

  const escapeAttr = val => String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const cssEscape = val => {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(val);
    return String(val).replace(/[^a-zA-Z0-9_-]/g, ch => `\\${ch}`);
  };
  const isUniqueIn = (root, sel) => {
    if (!sel || !root) return false;
    try {
      return root.querySelectorAll(sel).length === 1;
    } catch {
      return false;
    }
  };
  const looksDynamicId = id => {
    const s = String(id || '');
    // 标准 UUID
    if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(s)) return true;
    // 框架无关的冒号包裹自增 ID（如 :r0:）
    if (/^:[a-z0-9_-]+:$/i.test(s)) return true;
    // 同时包含数字和十六进制字母的 8+ 位随机哈希（绝不误杀纯英文语义词如 #feedback / #facade）
    if (/(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}/i.test(s)) return true;
    // 任意前缀后接 5+ 位长随机数字后缀
    if (/(?:^|[:_-])\d{5,}$/.test(s)) return true;
    return false;
  };

  const computeLocalSelector = (el, queryRoot) => {
    const tag = el.tagName.toLowerCase();
    for (const attr of ['data-testid', 'data-test', 'data-qa', 'data-cy']) {
      const val = el.getAttribute(attr);
      if (val && val.length <= 120) {
        const sel = `[${attr}="${escapeAttr(val)}"]`;
        if (isUniqueIn(queryRoot, sel)) return { selector: sel, unique: true };
      }
    }
    if (el.id && el.id.length <= 80 && !looksDynamicId(el.id)) {
      const sel = `#${cssEscape(el.id)}`;
      if (isUniqueIn(queryRoot, sel)) return { selector: sel, unique: true };
    }
    const nameAttr = el.getAttribute('name');
    if (nameAttr && nameAttr.length <= 80) {
      const typeAttr = tag === 'input' ? el.getAttribute('type') : null;
      const sel = typeAttr
        ? `${tag}[name="${escapeAttr(nameAttr)}"][type="${escapeAttr(typeAttr)}"]`
        : `${tag}[name="${escapeAttr(nameAttr)}"]`;
      if (isUniqueIn(queryRoot, sel)) return { selector: sel, unique: true };
    }
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel && ariaLabel.length <= 100) {
      const sel = `${tag}[aria-label="${escapeAttr(ariaLabel)}"]`;
      if (isUniqueIn(queryRoot, sel)) return { selector: sel, unique: true };
    }
    const placeholder = el.getAttribute('placeholder');
    if (placeholder && placeholder.length <= 100) {
      const sel = `${tag}[placeholder="${escapeAttr(placeholder)}"]`;
      if (isUniqueIn(queryRoot, sel)) return { selector: sel, unique: true };
    }
    if (tag === 'a') {
      const href = el.getAttribute('href');
      if (href && href.length <= 120 && !href.startsWith('javascript:')) {
        const sel = `a[href="${escapeAttr(href)}"]`;
        if (isUniqueIn(queryRoot, sel)) return { selector: sel, unique: true };
      }
    }
    if (el.id && el.id.length <= 80) {
      const sel = `#${cssEscape(el.id)}`;
      if (isUniqueIn(queryRoot, sel)) return { selector: sel, unique: true };
    }
    // 最短唯一祖先路径退避（最多 4 层）
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++) {
      const curTag = cur.tagName.toLowerCase();
      if (cur.id && cur.id.length <= 80 && !looksDynamicId(cur.id)) {
        parts.unshift(`#${cssEscape(cur.id)}`);
        const candidate = parts.join(' > ');
        if (isUniqueIn(queryRoot, candidate)) return { selector: candidate, unique: true };
        break;
      }
      const parent = cur.parentElement;
      if (!parent) {
        parts.unshift(curTag);
        break;
      }
      const sameTagSiblings = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
      const seg = sameTagSiblings.length > 1
        ? `${curTag}:nth-of-type(${sameTagSiblings.indexOf(cur) + 1})`
        : curTag;
      parts.unshift(seg);
      const candidate = parts.join(' > ');
      if (isUniqueIn(queryRoot, candidate)) return { selector: candidate, unique: true };
      cur = parent;
    }
    return { selector: parts.join(' > ') || tag, unique: false };
  };

  const inferRole = el => {
    const explicit = normalize(el.getAttribute('role')).toLowerCase();
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
      if (type === 'search') return 'searchbox';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return tag;
  };

  const readLabelText = (el, ownerDoc) => {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const rootNode = el.getRootNode?.() || ownerDoc;
      const parts = labelledBy.split(/\s+/).map(id => {
        const node = rootNode?.getElementById?.(id) || ownerDoc?.getElementById?.(id);
        return normalize(node?.textContent);
      }).filter(Boolean);
      if (parts.length) return clip(parts.join(' '), 100);
    }
    if (el.labels?.length) {
      const joined = Array.from(el.labels).map(lbl => normalize(lbl.textContent)).filter(Boolean).join(' ');
      if (joined) return clip(joined, 100);
    }
    const parentLabel = el.closest?.('label');
    if (parentLabel) {
      const lblText = clip(parentLabel.textContent, 100);
      if (lblText) return lblText;
    }
    return '';
  };

  const query = [
    'a[href]',
    'button',
    'summary',
    'input:not([type="hidden"])',
    'textarea',
    'select',
    '[contenteditable="true"]',
    '[contenteditable=""]',
    '[draggable="true"]',
    '[role="button"]',
    '[role="link"]',
    '[role="textbox"]',
    '[role="searchbox"]',
    '[role="combobox"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="menuitemcheckbox"]',
    '[role="menuitemradio"]',
    '[role="option"]',
    '[role="slider"]',
    '[role="spinbutton"]',
    '[role="treeitem"]',
  ].join(',');

  const seen = new Set();
  const elements = [];
  const frames = [];
  let shadowElementsCount = 0;
  let iframeElementsCount = 0;
  let hasMoreBeyondLimit = false;

  const scanRoot = ({ root, ownerDoc, viewWin, shadowPrefix = [], frameSelector = '', chainUnique = true, depth = 0 }) => {
    if (!root || depth > 4 || hasMoreBeyondLimit) return;
    let nodes = [];
    try { nodes = Array.from(root.querySelectorAll(query)); } catch {}
    for (const el of nodes) {
      if (seen.has(el) || !isVisible(el, viewWin)) continue;
      seen.add(el);
      const disabled = Boolean(el.matches(':disabled') || el.closest('[inert],[aria-disabled="true"]'));
      const readOnly = Boolean(el.matches('[readonly]'));
      if (!includeReadOnly && readOnly) continue;

      if (elements.length >= limit) {
        hasMoreBeyondLimit = true;
        break;
      }

      const tag = el.tagName.toLowerCase();
      const role = inferRole(el);
      const isPassword = tag === 'input' && String(el.type || '').toLowerCase() === 'password';
      const ariaLabel = clip(el.getAttribute('aria-label'), 100);
      const label = readLabelText(el, ownerDoc);
      const placeholder = clip(el.getAttribute('placeholder'), 100);
      const titleAttr = clip(el.getAttribute('title'), 80);
      const rawText = tag === 'select'
        ? clip(el.selectedOptions?.[0]?.textContent || '', 80)
        : (isPassword ? '' : clip(el.innerText || el.textContent || el.value || '', 100));
      const name = ariaLabel || label || (tag === 'input' || tag === 'textarea' ? placeholder : rawText) || titleAttr || '';

      const localSel = computeLocalSelector(el, root);
      const fullSelector = shadowPrefix.length > 0
        ? `${shadowPrefix.join(' >>> ')} >>> ${localSel.selector}`
        : localSel.selector;

      const target = {
        role,
        ...(name ? { name } : {}),
        ...(label && label !== name ? { label } : {}),
        ...(placeholder && placeholder !== name ? { placeholder } : {}),
        ...(rawText && rawText !== name && tag !== 'input' && tag !== 'textarea' ? { text: rawText } : {}),
      };

      const item = {
        selector: fullSelector,
        unique: Boolean(chainUnique && localSel.unique),
        tag,
        role,
        ...(name ? { name } : {}),
        target,
        ...(shadowPrefix.length > 0 ? { inShadow: true } : {}),
        ...(frameSelector ? { frame: frameSelector } : {}),
        ...(tag === 'input' ? { inputType: (el.getAttribute('type') || 'text').toLowerCase() } : {}),
        ...(el.isContentEditable ? { contentEditable: true } : {}),
        ...(el.getAttribute('draggable') === 'true' ? { draggable: true } : {}),
        ...(disabled ? { disabled: true } : {}),
        ...(readOnly ? { readOnly: true } : {}),
      };

      if (tag === 'input' && /^(checkbox|radio)$/i.test(el.type)) {
        item.checked = Boolean(el.checked);
      } else if (role === 'checkbox' || role === 'switch' || role === 'radio') {
        const ariaChecked = el.getAttribute('aria-checked');
        if (ariaChecked === 'true' || ariaChecked === 'false') item.checked = ariaChecked === 'true';
      } else if (tag === 'input' && !isPassword && el.value) {
        item.value = clip(el.value, 80);
      } else if (tag === 'textarea' && el.value) {
        item.value = clip(el.value, 80);
      } else if (tag === 'select') {
        item.value = clip(el.value, 80);
        item.optionsCount = el.options?.length ?? 0;
      } else if (tag === 'a' && el.getAttribute('href')) {
        item.href = clip(el.getAttribute('href'), 120);
      }

      if (shadowPrefix.length > 0) shadowElementsCount += 1;
      if (frameSelector) iframeElementsCount += 1;
      elements.push(item);
    }

    if (hasMoreBeyondLimit) return;

    // 穿透开放 Shadow DOM
    if (pierceShadow) {
      let all = [];
      try { all = Array.from(root.querySelectorAll('*')); } catch {}
      for (const host of all) {
        if (hasMoreBeyondLimit) break;
        if (!host.shadowRoot || isAapOverlay(host)) continue;
        const hostSelRes = computeLocalSelector(host, root);
        scanRoot({
          root: host.shadowRoot,
          ownerDoc,
          viewWin,
          shadowPrefix: [...shadowPrefix, hostSelRes.selector],
          frameSelector,
          chainUnique: Boolean(chainUnique && hostSelRes.unique),
          depth: depth + 1,
        });
      }
    }

    if (hasMoreBeyondLimit) return;

    // 穿透同源 Iframe（仅在主文档顶层及直接子层，避免嵌套过深）
    if (includeIframes && !frameSelector) {
      let iframes = [];
      try { iframes = Array.from(root.querySelectorAll('iframe')); } catch {}
      for (const frameEl of iframes) {
        if (hasMoreBeyondLimit) break;
        if (!isVisible(frameEl, viewWin)) continue;
        const localFrameRes = computeLocalSelector(frameEl, root);
        const fullFrameSel = shadowPrefix.length > 0 ? `${shadowPrefix.join(' >>> ')} >>> ${localFrameRes.selector}` : localFrameRes.selector;
        let frameDoc = null;
        let frameWin = null;
        try {
          frameDoc = frameEl.contentDocument;
          frameWin = frameEl.contentWindow;
        } catch {}
        frames.push({
          selector: fullFrameSel,
          src: clip(frameEl.getAttribute('src') || '', 160),
          sameOrigin: Boolean(frameDoc),
          ...(frameDoc?.title ? { title: clip(frameDoc.title, 80) } : {}),
        });
        if (frameDoc && frameWin) {
          scanRoot({
            root: frameDoc,
            ownerDoc: frameDoc,
            viewWin: frameWin,
            shadowPrefix: [],
            frameSelector: fullFrameSel,
            chainUnique: Boolean(chainUnique && localFrameRes.unique),
            depth: depth + 1,
          });
        }
      }
    }
  };

  scanRoot({ root: document, ownerDoc: document, viewWin: window, chainUnique: true });

  return {
    url: location.href,
    title: clip(document.title || '', 160),
    totalVisibleCandidates: seen.size,
    truncated: hasMoreBeyondLimit || seen.size > elements.length,
    ...(shadowElementsCount > 0 ? { shadowElementsCount } : {}),
    ...(iframeElementsCount > 0 ? { iframeElementsCount } : {}),
    ...(frames.length > 0 ? { frames } : {}),
    elements,
  };
}
