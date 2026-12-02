// Serialized into the page by both Stagehand runtimes.
export function browserTargetIdentity({ paths, xpath, targetXpath, expected, op, marker, selector, origin, deltaX = 0, deltaY = 600 }) {
  const normalize = text => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 360);
  const evalStep = (root, seg) => {
    if (!root || !seg) return null;
    const ownerDoc = root.nodeType === 9 ? root : (root.ownerDocument || document);
    const isDoc = root.nodeType === 9;
    const expr = isDoc ? seg : (seg.startsWith('./') || seg.startsWith('/') ? seg.replace(/^\/+/, './') : './' + seg);
    try {
      const node = ownerDoc.evaluate(expr, root, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      if (node) return node;
    } catch {}
    // Fallback walker for ShadowRoot / Document segments like "div[1]/input[1]"
    let cur = root;
    for (const part of seg.replace(/^\/+/, '').split('/').filter(Boolean)) {
      if (part.startsWith('text()')) return cur;
      const m = /^([a-zA-Z0-9_:-]+)(?:\[(\d+)\])?$/.exec(part);
      if (!m) return null;
      const tag = m[1].toLowerCase();
      const idx = m[2] ? Number(m[2]) - 1 : 0;
      const children = Array.from(cur.children ?? []).filter(c => c.tagName.toLowerCase() === tag);
      cur = children[idx];
      if (!cur) return null;
    }
    return cur;
  };
  const evalInDoc = (doc, rawPath) => {
    if (!doc || !rawPath) return null;
    // Handle same-origin iframe hops: e.g. /html[1]/body[1]/iframe[1]/html[1]/body[1]/div[1]/input[1]
    const iframeMatch = /^(.*?\/iframe(?:\[\d+\])?)(\/html(?:\[\d+\])?\/.*)$/i.exec(rawPath);
    if (iframeMatch) {
      const iframeEl = evalInDoc(doc, iframeMatch[1]);
      let childDoc = null;
      try { childDoc = iframeEl?.contentDocument ?? null; } catch { childDoc = null; }
      if (!childDoc) return null;
      return evalInDoc(childDoc, iframeMatch[2]);
    }
    if (!rawPath.includes('//')) {
      return evalStep(doc, rawPath);
    }
    // Stagehand encodes open Shadow DOM hops with "//"
    const segments = rawPath.split('//');
    let cur = evalStep(doc, segments[0]);
    for (let i = 1; i < segments.length && cur; i++) {
      const host = cur.nodeType === 3 ? cur.parentElement : cur;
      if (!host?.shadowRoot) return null;
      cur = evalStep(host.shadowRoot, segments[i]);
    }
    return cur;
  };
  const find = path => {
    try {
      if (typeof path !== 'string' || !path) return null;
      const cur = evalInDoc(document, path);
      return cur?.nodeType === 3 ? cur.parentElement : cur;
    } catch {
      return null;
    }
  };
  const deepElementFromPoint = (doc, x, y) => {
    let hit = (doc || document).elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  const recordOf = element => element.parentElement?.closest('tr,[role="row"],li,[role="listitem"],article,[data-id],[data-key],[data-record-id],[data-record-key]');
  const describe = element => {
    if (!element || element.nodeType !== 1) return null;
    const attributes = node => Array.from(node.attributes)
      .filter(({ name }) => /^(id|name|type|href|action|role|aria-label|aria-labelledby|title|for|data-(?:id|key|testid|.*[-_]id|.*[-_]key))$/i.test(name))
      .map(({ name, value }) => [name, value]).sort();
    const record = recordOf(element);
    const labels = Array.from(element.labels ?? [], label => normalize(label.textContent));
    return JSON.stringify([element.tagName, attributes(element), normalize(element.textContent), labels,
      record && [attributes(record), normalize(record.textContent)]]);
  };
  const changes = Symbol.for('aap.snapshot.observer');
  if (op === 'watch') {
    globalThis[changes]?.stop();
    const entries = [];
    let overflow = false;
    const isAapOverlay = node => Boolean(
      node && node.nodeType === 1 && (
        node.tagName === 'AAP-VISUAL'
        || /^(?:__browser_task_|__aap_)/.test(node.id || '')
      )
    );
    const isOverlayMutation = record => {
      if (isAapOverlay(record.target)) return true;
      if (record.type === 'childList') {
        const touched = [...record.addedNodes, ...record.removedNodes];
        if (touched.length > 0 && touched.every(isAapOverlay)) return true;
      }
      return false;
    };
    const add = records => {
      const filtered = records.filter(r => !isOverlayMutation(r));
      if (!filtered.length) return;
      if (entries.length + filtered.length > 2048) overflow = true;
      if (!overflow) entries.push(...filtered);
    };
    const observer = new MutationObserver(add);
    const stop = () => {
      add(observer.takeRecords());
      observer.disconnect();
      clearTimeout(timer);
      delete globalThis[changes];
      return overflow ? null : entries;
    };
    const timer = setTimeout(stop, 15_000);
    observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    globalThis[changes] = { marker, stop };
    return;
  }
  if (paths) {
    const watch = globalThis[changes];
    if (watch?.marker !== marker) return {};
    const entries = watch.stop();
    if (!entries) return {};
    const descriptions = paths.map(path => {
      const element = find(path);
      if (!element || element.nodeType !== 1) return [path, null, true];
      const nodes = [element, recordOf(element), ...Array.from(element.labels ?? [])].filter(Boolean);
      const changed = entries.some(entry => nodes.some(node => {
        if (node.contains(entry.target)) return true;
        if (entry.type === 'childList' && entry.removedNodes?.length) {
          for (const removed of entry.removedNodes) {
            if (removed === node || removed.contains?.(node)) return true;
          }
        }
        return false;
      }));
      return [path, describe(element), changed];
    });
    return Object.fromEntries(descriptions.map(([path, identity, changed]) => [path, !changed ? identity : null]));
  }

  const guardKey = Symbol.for('aap.action.guard');
  if (op === 'finish') {
    const guard = globalThis[guardKey];
    return guard?.marker === marker ? guard.finish() : undefined;
  }
  const resolveTarget = () => {
    if (selector === undefined) return find(xpath);
    const matches = document.querySelectorAll(selector);
    if (matches.length > 1) throw new Error('ambiguous');
    return matches[0];
  };
  if (selector !== undefined && location.origin !== origin) return 'outside';
  let element;
  try { element = resolveTarget(); }
  catch (error) { return error.message === 'ambiguous' ? 'ambiguous' : 'invalid'; }
  if (selector !== undefined && !element) return 'missing';
  const valid = () => {
    try {
      return Boolean(element?.isConnected && resolveTarget() === element
        && (selector !== undefined || (expected && describe(element) === expected)));
    } catch { return false; }
  };
  if (!valid()) return 'stale';
  if (op === 'check') return 'ok';
  if (op === 'scroll') {
    if (element instanceof Element) {
      const ownerWin = (element.ownerDocument || document).defaultView || window;
      const isScrollable = el => {
        if (!el || el === document.body || el === document.documentElement) return false;
        const cs = ownerWin.getComputedStyle(el);
        const canY = /(auto|scroll|overlay)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1;
        const canX = /(auto|scroll|overlay)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1;
        return (deltaY !== 0 && canY) || (deltaX !== 0 && canX) || (canY || canX);
      };
      let scroller = element;
      while (scroller && !isScrollable(scroller)) {
        scroller = scroller.parentElement;
      }
      if (!scroller) {
        const nested = Array.from(element.querySelectorAll('*')).filter(isScrollable);
        if (nested.length === 1) scroller = nested[0];
      }
      if (scroller) {
        scroller.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const beforeTop = scroller.scrollTop;
        const beforeLeft = scroller.scrollLeft;
        scroller.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
        if (scroller.scrollTop !== beforeTop || scroller.scrollLeft !== beforeLeft) {
          scroller.dispatchEvent(new ownerWin.Event('scroll', { bubbles: false }));
        }
      } else {
        element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        window.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
      }
    } else {
      window.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
    }
    return 'ok';
  }
  if (op === 'drag') {
    const dest = targetXpath ? find(targetXpath) : null;
    if (!(element instanceof Element) || !(dest instanceof Element)) return 'blocked';
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    dest.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    if (!valid()) return 'stale';
    const dt = new DataTransfer();
    const fire = (node, type) => node.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    fire(element, 'dragstart');
    fire(dest, 'dragenter');
    fire(dest, 'dragover');
    fire(dest, 'drop');
    fire(element, 'dragend');
    return 'ok';
  }
  if (op === 'click' || op === 'dblclick' || op === 'right_click') {
    const ownerDoc = element.ownerDocument || document;
    const ownerWin = ownerDoc.defaultView || window;
    if (!(element instanceof ownerWin.HTMLElement) && !(element instanceof ownerWin.SVGElement)) return 'blocked';
    if (element.matches(':disabled') || element.closest('[inert]') || !element.getClientRects().length) return 'blocked';
    if (selector !== undefined) {
      if (element.closest('[aria-disabled="true"]') || ownerWin.getComputedStyle(element).visibility !== 'visible'
          || element.matches('input[type="file"]')) return 'blocked';
      const link = element.closest('a[href]');
      const submit = element.closest('button[type="submit"],button:not([type]),input[type="submit"],input[type="image"]');
      const form = submit?.form;
      const target = link?.target || (form && (submit.getAttribute('formtarget') ?? form.target))
        || ((link || form) && document.querySelector('base[target]')?.target);
      const action = link?.href || (form && (submit.hasAttribute('formaction') ? submit.formAction : form.action));
      if ((target && target.toLowerCase() !== '_self') || link?.hasAttribute('download')) return 'blocked';
      if (action && new URL(action, location.href).origin !== origin) return 'outside';
    }
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const matchesHit = hit => {
      if (!hit) return false;
      if (element.contains(hit) || hit.contains(element)) return true;
      const lbl = hit.closest?.('label');
      if (lbl && lbl.control === element) return true;
      return false;
    };
    const sampleHit = () => {
      const r = element.getBoundingClientRect();
      const first = element.getClientRects()[0] || r;
      const dx = Math.min(8, r.width * 0.2);
      const dy = Math.min(8, r.height * 0.2);
      const pts = [
        [r.left + r.width / 2, r.top + r.height / 2],
        [first.left + first.width / 2, first.top + first.height / 2],
        [r.left + dx, r.top + dy],
        [r.right - dx, r.top + dy],
        [r.left + dx, r.bottom - dy],
        [r.right - dx, r.bottom - dy],
      ];
      let firstHit = null;
      for (const [px, py] of pts) {
        if (px < 0 || py < 0 || px > ownerWin.innerWidth || py > ownerWin.innerHeight) continue;
        const h = deepElementFromPoint(ownerDoc, px, py);
        if (!firstHit) firstHit = h;
        if (matchesHit(h)) return { hit: h, cx: px, cy: py, ok: true };
      }
      return { hit: firstHit, cx: r.left + r.width / 2, cy: r.top + r.height / 2, ok: false };
    };
    let probe = sampleHit();
    // 若采样点被 sticky/fixed 顶栏或底栏遮挡，自动微调视口滚动避让一次
    if (!probe.ok && probe.hit) {
      const hitCs = ownerWin.getComputedStyle(probe.hit);
      if (hitCs.position === 'sticky' || hitCs.position === 'fixed' || probe.hit.closest?.('[style*="sticky"],[style*="fixed"]')) {
        const hitRect = probe.hit.getBoundingClientRect();
        const shift = hitRect.top < ownerWin.innerHeight / 2 ? -(hitRect.height + 24) : (hitRect.height + 24);
        ownerWin.scrollBy({ top: shift, behavior: 'instant' });
        probe = sampleHit();
      }
    }
    if (!probe.ok) return 'blocked';
    if (!valid()) return 'stale';
    const { cx, cy } = probe;
    if (op === 'right_click') {
      const opts = { bubbles: true, cancelable: true, composed: true, view: ownerWin, button: 2, buttons: 2, clientX: cx, clientY: cy };
      element.dispatchEvent(new ownerWin.MouseEvent('mousedown', opts));
      element.dispatchEvent(new ownerWin.MouseEvent('mouseup', opts));
      element.dispatchEvent(new ownerWin.MouseEvent('contextmenu', opts));
      return 'ok';
    }
    const triggerClick = () => {
      if (typeof element.click === 'function') {
        element.click();
      } else {
        const opts = { bubbles: true, cancelable: true, composed: true, view: ownerWin, button: 0, buttons: 1, clientX: cx, clientY: cy };
        element.dispatchEvent(new ownerWin.MouseEvent('mousedown', opts));
        element.dispatchEvent(new ownerWin.MouseEvent('mouseup', opts));
        element.dispatchEvent(new ownerWin.MouseEvent('click', opts));
      }
    };
    triggerClick();
    if (op === 'dblclick') {
      triggerClick();
      element.dispatchEvent(new ownerWin.MouseEvent('dblclick', {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: ownerWin,
        detail: 2,
        clientX: cx,
        clientY: cy,
      }));
    }
    return 'ok';
  }

  // Keep the business identity pinned until the native input actually reaches the document.
  globalThis[guardKey]?.finish();
  let invalidated = false;
  let blocked = false;
  let delivered = false;
  const events = op === 'hover'
    ? ['pointerover', 'mouseover', 'mousemove']
    : ['focus', 'keydown', 'keypress', 'keyup', 'beforeinput', 'input', 'change', 'pointerdown', 'mousedown', 'click'];
  const attribute = 'data-aap-action-target';
  const invalidate = () => {
    invalidated = true;
    if (element.getAttribute(attribute) === marker) element.removeAttribute(attribute);
  };
  const ownerDoc = element.ownerDocument || document;
  const ownerWin = ownerDoc.defaultView || window;
  const onInput = event => {
    const actualTarget = event.composedPath?.()[0] ?? event.target;
    if (event.type === "focus" && (!actualTarget || actualTarget.nodeType !== 1)) return;
    // Once a key press has already been delivered to the verified target, the app may
    // legitimately commit/unmount the input on keydown before the trailing keyup fires.
    if (delivered && op === 'press' && (event.type === 'keyup' || event.type === 'keypress')) return;
    if (invalidated || !valid() || !actualTarget || typeof actualTarget.nodeType !== 'number' || !element.contains(actualTarget)) {
      blocked = true;
      invalidate();
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    delivered = true;
  };
  const observer = new MutationObserver(() => { if (!invalidated && !valid()) invalidate(); });
  const rootNode = element.getRootNode?.();
  const isShadow = rootNode && rootNode.nodeType === 11;
  const eventTargetWin = ownerWin;
  const finish = () => {
    observer.disconnect();
    for (const event of events) {
      eventTargetWin.removeEventListener(event, onInput, true);
      if (isShadow) rootNode.removeEventListener(event, onInput, true);
    }
    if (element.getAttribute(attribute) === marker) element.removeAttribute(attribute);
    delete globalThis[guardKey];
    return blocked || (!delivered && (invalidated || !valid())) ? (delivered ? 'partial' : 'stale') : 'ok';
  };
  const isDelivered = () => delivered;
  for (const event of events) {
    eventTargetWin.addEventListener(event, onInput, true);
    if (isShadow) rootNode.addEventListener(event, onInput, true);
  }
  observer.observe(ownerDoc, { subtree: true, childList: true, characterData: true, attributes: true });
  if (isShadow) observer.observe(rootNode, { subtree: true, childList: true, characterData: true, attributes: true });
  globalThis[guardKey] = { marker, finish, isDelivered, element };
  element.setAttribute(attribute, marker);
  return 'ok';
}

export function targetXPath(xpath) {
  return xpath.replace(/\/text\(\)(\[\d+\])?$/iu, '');
}

function keyMeta(key) {
  const raw = String(key || '').trim();
  const parts = raw.split('+').map(p => p.trim()).filter(Boolean);
  const modifiers = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
  let mainKey = raw;
  if (parts.length > 1) {
    mainKey = parts[parts.length - 1];
    for (const mod of parts.slice(0, -1)) {
      const lower = mod.toLowerCase();
      if (lower === 'control' || lower === 'ctrl') modifiers.ctrlKey = true;
      else if (lower === 'meta' || lower === 'cmd' || lower === 'command') modifiers.metaKey = true;
      else if (lower === 'alt' || lower === 'option') modifiers.altKey = true;
      else if (lower === 'shift') modifiers.shiftKey = true;
    }
  }
  const k = mainKey;
  const map = {
    Enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
    Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
    Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    Space: { key: ' ', code: 'Space', keyCode: 32 },
    ' ': { key: ' ', code: 'Space', keyCode: 32 },
  };
  if (map[k]) return { ...map[k], ...modifiers };
  if (k.length === 1) {
    const upper = k.toUpperCase();
    const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(k) ? `Digit${k}` : '';
    return { key: k, code, keyCode: upper.charCodeAt(0), ...modifiers };
  }
  return { key: k, code: k, keyCode: 0, ...modifiers };
}

export async function guardedSnapshotAction(page, identity, target, action, marker, locator) {
  const result = await page.evaluate(identity, {
    ...target,
    op: action.op,
    marker,
    ...(action.op === 'scroll' ? { deltaX: action.deltaX ?? 0, deltaY: action.deltaY ?? 600 } : {}),
  });
  if (result !== 'ok' || action.op === 'click' || action.op === 'dblclick' || action.op === 'right_click' || action.op === 'scroll' || action.op === 'drag') return result;
  let failure;
  try {
    const isCrossBoundaryTarget = typeof target?.xpath === 'string' && (target.xpath.includes('//') || /\/iframe(?:\[\d+\])?\//i.test(target.xpath));
    const pinned = locator(isCrossBoundaryTarget ? ('xpath=' + target.xpath) : ("xpath=//*[@data-aap-action-target='" + marker + "']"));
    switch (action.op) {
      case 'hover': await pinned.hover(); break;
      case 'fill': {
        const isCE = await page.evaluate(marker => {
          const guard = globalThis[Symbol.for('aap.action.guard')];
          const el = (guard?.marker === marker && guard.element) || document.querySelector('[data-aap-action-target="' + marker + '"]');
          return Boolean(el && el.isContentEditable);
        }, marker);
        if (isCE) {
          await page.evaluate(({ marker, value }) => {
            const guard = globalThis[Symbol.for('aap.action.guard')];
            const el = (guard?.marker === marker && guard.element) || document.querySelector('[data-aap-action-target="' + marker + '"]');
            if (!el) return;
            el.focus?.({ preventScroll: true });
            el.textContent = value;
            el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, data: value, inputType: 'insertText' }));
            el.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }, { marker, value: action.value });
        } else {
          await pinned.fill(action.value);
        }
        break;
      }
      case 'type': await pinned.type(action.text, { delay: action.delay }); break;
      case 'select': await pinned.selectOption(action.values); break;
      case 'press': {
        const focused = await page.evaluate(marker => {
          const guard = globalThis[Symbol.for('aap.action.guard')];
          const element = (guard?.marker === marker && guard.element) || document.querySelector('[data-aap-action-target="' + marker + '"]');
          element?.focus?.({ preventScroll: true });
          const root = element?.getRootNode?.();
          const active = (root && 'activeElement' in root && root.activeElement) || document.activeElement;
          return Boolean(element && (element === active || element.contains(active)));
        }, marker);
        if (!focused) throw new Error('The target could not receive focus.');
        await page.keyPress(action.key);
        // 后台/失焦标签页中 CDP Input.dispatchKeyEvent 可能被浏览器吞掉且不触发 keydown；
        // 若未检测到事件送达目标元素，则通过标准 DOM KeyboardEvent 兜底派发，保持三端同构且不抢窗口层级。
        const meta = keyMeta(action.key);
        await page.evaluate(({ marker, meta }) => {
          const guard = globalThis[Symbol.for('aap.action.guard')];
          if (guard?.marker !== marker || guard.isDelivered?.()) return;
          const element = guard.element || document.querySelector('[data-aap-action-target="' + marker + '"]');
          if (!element) return;
          element.focus?.({ preventScroll: true });
          const init = {
            key: meta.key,
            code: meta.code,
            keyCode: meta.keyCode,
            which: meta.keyCode,
            ctrlKey: Boolean(meta.ctrlKey),
            metaKey: Boolean(meta.metaKey),
            altKey: Boolean(meta.altKey),
            shiftKey: Boolean(meta.shiftKey),
            bubbles: true,
            cancelable: true,
            composed: true,
          };
          const notCanceled = element.dispatchEvent(new KeyboardEvent('keydown', init));
          if (meta.key === 'Enter' || meta.key.length === 1) {
            element.dispatchEvent(new KeyboardEvent('keypress', init));
          }
          element.dispatchEvent(new KeyboardEvent('keyup', init));
          if (meta.key === 'Enter' && notCanceled && element instanceof HTMLInputElement && element.form) {
            try { element.form.requestSubmit(); } catch {}
          }
        }, { marker, meta });
        break;
      }
    }
  } catch (error) {
    failure = error;
  }
  const outcome = await page.evaluate(identity, { op: 'finish', marker }).catch(() => undefined);
  if (outcome === 'stale' || outcome === 'partial') return outcome;
  if (failure) throw failure;
  return 'ok';
}
