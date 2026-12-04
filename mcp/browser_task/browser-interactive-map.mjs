/**
 * 浏览器交互控件地图与稳定选择器生成器（纯页面可序列化 DOM 函数，零外部依赖）。
 * 供 browser_extract(includeInteractive) 与 browser_batch 失败断点 failureContext 共用。
 */

export function extractInteractiveMapInPage({ maxElements = 80, includeReadOnly = false } = {}) {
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

  const isVisible = el => {
    if (!el || !el.isConnected || isAapOverlay(el)) return false;
    const style = getComputedStyle(el);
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
  const isUnique = sel => {
    if (!sel) return false;
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch {
      return false;
    }
  };
  const looksDynamicId = id => /^(?:ember|react|mui|ant|rc|el|radix|headlessui|select2|__next)[:_-]?\d{2,}/i.test(id)
    || /[0-9a-f]{8,}/i.test(id);

  const computeStableSelector = el => {
    const tag = el.tagName.toLowerCase();
    for (const attr of ['data-testid', 'data-test', 'data-qa', 'data-cy']) {
      const val = el.getAttribute(attr);
      if (val && val.length <= 120) {
        const sel = `[${attr}="${escapeAttr(val)}"]`;
        if (isUnique(sel)) return { selector: sel, unique: true };
      }
    }
    if (el.id && el.id.length <= 80 && !looksDynamicId(el.id)) {
      const sel = `#${cssEscape(el.id)}`;
      if (isUnique(sel)) return { selector: sel, unique: true };
    }
    const nameAttr = el.getAttribute('name');
    if (nameAttr && nameAttr.length <= 80) {
      const typeAttr = tag === 'input' ? el.getAttribute('type') : null;
      const sel = typeAttr
        ? `${tag}[name="${escapeAttr(nameAttr)}"][type="${escapeAttr(typeAttr)}"]`
        : `${tag}[name="${escapeAttr(nameAttr)}"]`;
      if (isUnique(sel)) return { selector: sel, unique: true };
    }
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel && ariaLabel.length <= 100) {
      const sel = `${tag}[aria-label="${escapeAttr(ariaLabel)}"]`;
      if (isUnique(sel)) return { selector: sel, unique: true };
    }
    const placeholder = el.getAttribute('placeholder');
    if (placeholder && placeholder.length <= 100) {
      const sel = `${tag}[placeholder="${escapeAttr(placeholder)}"]`;
      if (isUnique(sel)) return { selector: sel, unique: true };
    }
    if (tag === 'a') {
      const href = el.getAttribute('href');
      if (href && href.length <= 120 && !href.startsWith('javascript:')) {
        const sel = `a[href="${escapeAttr(href)}"]`;
        if (isUnique(sel)) return { selector: sel, unique: true };
      }
    }
    if (el.id && el.id.length <= 80) {
      const sel = `#${cssEscape(el.id)}`;
      if (isUnique(sel)) return { selector: sel, unique: true };
    }
    // 最短唯一祖先路径退避（最多 4 层）
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++) {
      const curTag = cur.tagName.toLowerCase();
      if (cur.id && cur.id.length <= 80 && !looksDynamicId(cur.id)) {
        parts.unshift(`#${cssEscape(cur.id)}`);
        const candidate = parts.join(' > ');
        if (isUnique(candidate)) return { selector: candidate, unique: true };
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
      if (isUnique(candidate)) return { selector: candidate, unique: true };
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

  const readLabelText = el => {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy.split(/\s+/).map(id => normalize(document.getElementById(id)?.textContent)).filter(Boolean);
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
    'input:not([type="hidden"])',
    'textarea',
    'select',
    '[contenteditable="true"]',
    '[contenteditable=""]',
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
  ].join(',');

  const nodes = Array.from(document.querySelectorAll(query));
  const seen = new Set();
  const elements = [];

  for (const el of nodes) {
    if (seen.has(el) || !isVisible(el)) continue;
    seen.add(el);
    const disabled = Boolean(el.matches(':disabled') || el.closest('[inert],[aria-disabled="true"]'));
    const readOnly = Boolean(el.matches('[readonly]'));
    if (!includeReadOnly && disabled && readOnly) continue;

    const tag = el.tagName.toLowerCase();
    const role = inferRole(el);
    const ariaLabel = clip(el.getAttribute('aria-label'), 100);
    const label = readLabelText(el);
    const placeholder = clip(el.getAttribute('placeholder'), 100);
    const titleAttr = clip(el.getAttribute('title'), 80);
    const rawText = tag === 'select'
      ? clip(el.selectedOptions?.[0]?.textContent || '', 80)
      : clip(el.innerText || el.textContent || el.value || '', 100);
    const name = ariaLabel || label || (tag === 'input' || tag === 'textarea' ? placeholder : rawText) || titleAttr || '';

    const { selector, unique } = computeStableSelector(el);
    const target = {
      role,
      ...(name ? { name } : {}),
      ...(label && label !== name ? { label } : {}),
      ...(placeholder && placeholder !== name ? { placeholder } : {}),
      ...(rawText && rawText !== name && tag !== 'input' && tag !== 'textarea' ? { text: rawText } : {}),
    };

    const item = {
      selector,
      unique,
      tag,
      role,
      ...(name ? { name } : {}),
      target,
      ...(tag === 'input' ? { inputType: (el.getAttribute('type') || 'text').toLowerCase() } : {}),
      ...(el.isContentEditable ? { contentEditable: true } : {}),
      ...(disabled ? { disabled: true } : {}),
      ...(readOnly ? { readOnly: true } : {}),
    };

    if (tag === 'input' && /^(checkbox|radio)$/i.test(el.type)) {
      item.checked = Boolean(el.checked);
    } else if (role === 'checkbox' || role === 'switch' || role === 'radio') {
      const ariaChecked = el.getAttribute('aria-checked');
      if (ariaChecked === 'true' || ariaChecked === 'false') item.checked = ariaChecked === 'true';
    } else if (tag === 'input' && el.type !== 'password' && el.value) {
      item.value = clip(el.value, 80);
    } else if (tag === 'textarea' && el.value) {
      item.value = clip(el.value, 80);
    } else if (tag === 'select') {
      item.value = clip(el.value, 80);
      item.optionsCount = el.options?.length ?? 0;
    } else if (tag === 'a' && el.getAttribute('href')) {
      item.href = clip(el.getAttribute('href'), 120);
    }

    elements.push(item);
    if (elements.length >= limit) break;
  }

  return {
    url: location.href,
    title: clip(document.title || '', 160),
    totalVisibleCandidates: seen.size,
    truncated: seen.size > elements.length,
    elements,
  };
}
