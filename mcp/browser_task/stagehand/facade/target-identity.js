// Serialized into the page by both Stagehand runtimes.
export function browserTargetIdentity({ paths, xpath, targetXpath, expected, op, marker, deltaX = 0, deltaY = 600 }) {
  const normalize = text => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 360);
  const find = path => {
    try {
      const node = document.evaluate(path, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      return node?.nodeType === 3 ? node.parentElement : node;
    } catch {
      return null;
    }
  };
  const recordOf = element => element.parentElement?.closest('tr,[role="row"],li,[role="listitem"],article,[data-id],[data-key],[data-record-id],[data-record-key]');
  const describe = element => {
    if (!(element instanceof Element)) return null;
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
    const add = records => {
      if (entries.length + records.length > 2048) overflow = true;
      if (!overflow) entries.push(...records);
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
      if (!(element instanceof Element)) return [path, null, true];
      const nodes = [element, recordOf(element), ...Array.from(element.labels ?? [])].filter(Boolean);
      const changed = entries.some(entry => nodes.some(node => node.contains(entry.target)
        || (entry.type === 'childList' && entry.target.contains(node))));
      return [path, describe(element), changed];
    });
    const count = new Map();
    for (const [, identity] of descriptions) count.set(identity, (count.get(identity) ?? 0) + 1);
    return Object.fromEntries(descriptions.map(([path, identity, changed]) => [path, !changed && count.get(identity) === 1 ? identity : null]));
  }

  const guardKey = Symbol.for('aap.action.guard');
  if (op === 'finish') {
    const guard = globalThis[guardKey];
    return guard?.marker === marker ? guard.finish() : undefined;
  }
  const element = find(xpath);
  const valid = () => Boolean(expected && element?.isConnected && find(xpath) === element && describe(element) === expected);
  if (!valid()) return 'stale';
  if (op === 'scroll') {
    if (element instanceof Element) {
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const scrollable = element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth;
      if (scrollable) element.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
      else window.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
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
    if (!(element instanceof HTMLElement) && !(element instanceof SVGElement)) return 'blocked';
    if (element.matches(':disabled') || element.closest('[inert]') || !element.getClientRects().length) return 'blocked';
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const rect = element.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    if (!hit || !element.contains(hit) || typeof element.click !== 'function') return 'blocked';
    if (!valid()) return 'stale';
    if (op === 'right_click') {
      const opts = { bubbles: true, cancelable: true, composed: true, view: window, button: 2, buttons: 2, clientX: cx, clientY: cy };
      element.dispatchEvent(new MouseEvent('mousedown', opts));
      element.dispatchEvent(new MouseEvent('mouseup', opts));
      element.dispatchEvent(new MouseEvent('contextmenu', opts));
      return 'ok';
    }
    element.click();
    if (op === 'dblclick') {
      element.click();
      element.dispatchEvent(new MouseEvent('dblclick', {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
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
  const onInput = event => {
    if (event.type === "focus" && !(event.target instanceof Element)) return;
    // Once a key press has already been delivered to the verified target, the app may
    // legitimately commit/unmount the input on keydown before the trailing keyup fires.
    if (delivered && op === 'press' && (event.type === 'keyup' || event.type === 'keypress')) return;
    if (invalidated || !valid() || !(event.target instanceof Node) || !element.contains(event.target)) {
      blocked = true;
      invalidate();
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    delivered = true;
  };
  const observer = new MutationObserver(() => { if (!invalidated && !valid()) invalidate(); });
  const finish = () => {
    observer.disconnect();
    for (const event of events) window.removeEventListener(event, onInput, true);
    if (element.getAttribute(attribute) === marker) element.removeAttribute(attribute);
    delete globalThis[guardKey];
    return blocked || (!delivered && (invalidated || !valid())) ? (delivered ? 'partial' : 'stale') : 'ok';
  };
  for (const event of events) window.addEventListener(event, onInput, true);
  observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  globalThis[guardKey] = { marker, finish };
  element.setAttribute(attribute, marker);
  return 'ok';
}

export function targetXPath(xpath) {
  return xpath.replace(/\/text\(\)(\[\d+\])?$/iu, '');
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
    const pinned = locator("xpath=//*[@data-aap-action-target='" + marker + "']");
    switch (action.op) {
      case 'hover': await pinned.hover(); break;
      case 'fill': await pinned.fill(action.value); break;
      case 'type': await pinned.type(action.text, { delay: action.delay }); break;
      case 'select': await pinned.selectOption(action.values); break;
      case 'press': {
        const focused = await page.evaluate(marker => {
          const element = document.querySelector('[data-aap-action-target="' + marker + '"]');
          element?.focus?.({ preventScroll: true });
          return Boolean(element && element.contains(document.activeElement));
        }, marker);
        if (!focused) throw new Error('The target could not receive focus.');
        await page.keyPress(action.key);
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
