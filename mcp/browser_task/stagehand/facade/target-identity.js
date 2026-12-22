// Serialized into the page by both Stagehand runtimes.
export function browserTargetIdentity({ paths, xpath, targetXpath, expected, op, marker, selector, deltaX = 0, deltaY = 600, includeStates = false, nativePointer = false, fallbackClickIfUndelivered = false, pointerDispatched = false, chunkPhase = 'single' }, pointAt) {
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
  const IDENTITY_ATTR_RE = /^(id|name|type|href|action|role|aria-label|aria-labelledby|title|for|data-(?:id|key|testid|.*[-_]id|.*[-_]key))$/i;
  const RECORD_KEY_ATTR_RE = /^data-(?:id|key|testid|.*[-_]id|.*[-_]key)$/i;
  const VOLATILE_RECORD_NODE_SEL = '[role="alert"],[role="status"],[aria-live]';
  const FORM_CONTROL_SEL = 'input,select,textarea,[contenteditable],[role="textbox"],[role="combobox"],[role="spinbutton"],[role="checkbox"],[role="radio"],[role="switch"]';
  const RECORD_SEL = 'tr,[role="row"],li,[role="listitem"],article,[data-id],[data-key],[data-record-id],[data-record-key]';
  const hasExplicitRecordKey = node => {
    const rawAttrs = node?.attributes;
    if (!rawAttrs) return false;
    for (let i = 0; i < rawAttrs.length; i += 1) {
      const a = rawAttrs[i];
      if (a && Boolean(a.value) && RECORD_KEY_ATTR_RE.test(a.name)) return true;
    }
    return false;
  };
  const recordOf = element => {
    let cur = element.parentElement;
    while (cur) {
      if (typeof cur.matches === 'function' && cur.matches(RECORD_SEL)) {
        if ((cur.textContent || '').length <= 600) return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  };
  const recordStableText = rec => {
    try {
      const clone = rec.cloneNode(true);
      const volatile = clone.querySelectorAll?.(VOLATILE_RECORD_NODE_SEL);
      if (volatile) {
        for (let i = 0; i < volatile.length; i += 1) volatile[i]?.remove?.();
      }
      // 动态剔除被行内表单控件通过 aria-errormessage / aria-describedby 引用的错误提示节点
      const labelIds = new Set();
      const labelled = clone.querySelectorAll?.('[aria-labelledby]');
      if (labelled) {
        for (let i = 0; i < labelled.length; i += 1) {
          const attr = labelled[i].getAttribute?.('aria-labelledby') || '';
          for (const id of attr.split(/\s+/).filter(Boolean)) labelIds.add(id);
        }
      }
      const describedControls = clone.querySelectorAll?.('[aria-errormessage],[aria-describedby]');
      if (describedControls && describedControls.length > 0) {
        const refIds = new Set();
        for (let i = 0; i < describedControls.length; i += 1) {
          const ctrl = describedControls[i];
          const errAttr = ctrl.getAttribute?.('aria-errormessage') || '';
          for (const id of errAttr.split(/\s+/).filter(Boolean)) refIds.add(id);
          const descAttr = ctrl.getAttribute?.('aria-describedby') || '';
          if (descAttr && (typeof ctrl.matches !== 'function' || ctrl.matches(FORM_CONTROL_SEL))) {
            for (const id of descAttr.split(/\s+/).filter(Boolean)) {
              if (!labelIds.has(id)) refIds.add(id);
            }
          }
        }
        if (refIds.size > 0) {
          const idNodes = clone.querySelectorAll?.('[id]');
          if (idNodes) {
            for (let i = 0; i < idNodes.length; i += 1) {
              const node = idNodes[i];
              if (node && refIds.has(node.id) && !node.querySelector?.(FORM_CONTROL_SEL)) {
                node.remove?.();
              }
            }
          }
        }
      }
      return normalize(clone.textContent);
    } catch {
      return normalize(rec.textContent);
    }
  };
  const describe = element => {
    if (!element || element.nodeType !== 1) return null;
    const attributes = node => {
      const out = [];
      const rawAttrs = node.attributes;
      if (rawAttrs) {
        for (let i = 0; i < rawAttrs.length; i += 1) {
          const a = rawAttrs[i];
          if (a && IDENTITY_ATTR_RE.test(a.name)) {
            out.push([String(a.name), String(a.value ?? '')]);
          }
        }
      }
      out.sort();
      return out;
    };
    const record = recordOf(element);
    let recordIdentity = null;
    if (record) {
      const recAttrs = attributes(record);
      // 若外层记录行已具备显式业务主键属性（data-id / data-record-id / data-key 等），
      // 仅以稳定属性集合锚定业务身份，避免同批前序填表/勾选或动态角标变更行内文本误杀后续动作。
      recordIdentity = hasExplicitRecordKey(record) ? [recAttrs] : [recAttrs, recordStableText(record)];
    }
    // 禁止使用 2 参 Array.from(nodeList, mapFn)：Prototype.js 会把 Array.from 覆盖为单参 $A 并丢弃 mapFn，
    // 导致 HTMLLabelElement 原样落入数组并在带循环引用 ViewModel（如 KnockoutJS）的页面上炸掉 JSON.stringify。
    const labels = [];
    const rawLabels = element.labels;
    if (rawLabels && typeof rawLabels.length === 'number') {
      for (let i = 0; i < rawLabels.length; i += 1) {
        const lbl = rawLabels[i];
        if (lbl) labels.push(normalize(lbl.textContent));
      }
    }
    try {
      return JSON.stringify([String(element.tagName || ''), attributes(element), normalize(element.textContent), labels, recordIdentity]);
    } catch {
      return null;
    }
  };
  const describeControlState = element => {
    if (!element || element.nodeType !== 1) return null;
    const tag = element.tagName;
    const role = (element.getAttribute('role') || '').toLowerCase();
    const inputType = tag === 'INPUT' ? String(element.type || 'text').toLowerCase() : '';
    const tags = [];
    if (inputType === 'checkbox' || inputType === 'radio' || role === 'checkbox' || role === 'radio' || role === 'switch') {
      const checked = (inputType === 'checkbox' || inputType === 'radio')
        ? Boolean(element.checked)
        : element.getAttribute('aria-checked') === 'true';
      if (checked) {
        tags.push('[checked]');
      } else if (!element.closest?.('tr,[role="row"]')) {
        // 表单独立开关/复选框展示 [unchecked]，跳过表格数据行复选框以免在长列表快照中引入几十条噪音标签
        tags.push('[unchecked]');
      }
    } else {
      if (element.getAttribute('aria-selected') === 'true') tags.push('[selected]');
      const ariaPressed = element.getAttribute('aria-pressed');
      if (ariaPressed === 'true') tags.push('[pressed]');
      else if (ariaPressed === 'false') tags.push('[unpressed]');
    }
    // 无文字/极短文字纯 SVG 图标按钮的视觉激活态感知（覆盖收藏/点赞/星标/置顶/告警静默等现代 SPA 常见图标开关）
    if (
      tags.length === 0
      && (tag === 'BUTTON' || tag === 'A' || role === 'button')
      && normalize(element.textContent || '').length <= 2
      && typeof element.querySelector === 'function'
    ) {
      const svg = element.querySelector('svg');
      if (svg) {
        const rawDataState = [
          element.getAttribute('data-state'),
          element.getAttribute('data-active'),
          element.getAttribute('data-selected'),
          element.getAttribute('data-pressed'),
          element.getAttribute('data-checked'),
        ].find(v => typeof v === 'string' && v.trim().length > 0);
        const lowState = rawDataState ? rawDataState.trim().toLowerCase() : '';
        if (/^(?:on|active|true|checked|selected|pressed|filled|starred|saved|liked|favorited|pinned)$/.test(lowState)) {
          tags.push('[active]');
        } else if (/^(?:off|inactive|false|unchecked|unselected|unpressed|outline|empty)$/.test(lowState)) {
          tags.push('[inactive]');
        } else {
          const cls = typeof element.className === 'string' ? element.className : '';
          if (/(?:^|[\s_-])(?:active|is-active|selected|is-selected|favorited|starred|bookmarked|liked|saved|pinned)(?:$|[\s_-])/i.test(cls)) {
            tags.push('[active]');
          } else {
            const shape = svg.querySelector('path,polygon,circle,rect,ellipse') || svg;
            const attrFill = (shape.getAttribute?.('fill') || svg.getAttribute?.('fill') || '').trim().toLowerCase();
            if (attrFill === 'none' || attrFill === 'transparent') {
              tags.push('[icon=outline]');
            } else if (attrFill && attrFill !== 'inherit' && attrFill !== 'currentcolor') {
              tags.push('[icon=filled]');
            } else {
              try {
                const ownerWin = (element.ownerDocument || document).defaultView || window;
                const compFill = (ownerWin.getComputedStyle(shape).fill || '').trim().toLowerCase();
                if (compFill === 'none' || compFill === 'transparent' || compFill === 'rgba(0, 0, 0, 0)') {
                  tags.push('[icon=outline]');
                }
              } catch {}
            }
          }
        }
      }
    }
    if (tag === 'SELECT') {
      const opt = element.selectedOptions?.[0] || element.options?.[element.selectedIndex];
      const v = normalize(opt?.textContent || element.value || '').slice(0, 48);
      if (v) tags.push(`[val=${JSON.stringify(v)}]`);
    } else if ((tag === 'INPUT' && !['password', 'hidden', 'checkbox', 'radio', 'file', 'submit', 'button', 'reset', 'image'].includes(inputType)) || tag === 'TEXTAREA') {
      const ac = (element.getAttribute('autocomplete') || '').toLowerCase();
      const nm = `${element.name || ''} ${element.id || ''}`.toLowerCase();
      if (!ac.includes('password') && !ac.includes('one-time-code') && !/(?:passw|otp|mfa|token|secret)/i.test(nm)) {
        const v = normalize(element.value || '').slice(0, 48);
        if (v) tags.push(`[val=${JSON.stringify(v)}]`);
      }
    } else if (element.isContentEditable && (element.hasAttribute('contenteditable') || role === 'textbox')) {
      const v = normalize(element.innerText || element.textContent || '').slice(0, 48);
      if (v) tags.push(`[val=${JSON.stringify(v)}]`);
    }
    const expanded = element.getAttribute('aria-expanded');
    if (expanded === 'true') tags.push('[expanded]');
    else if (expanded === 'false') tags.push('[collapsed]');
    if (element.disabled === true || element.getAttribute('aria-disabled') === 'true') {
      tags.push('[disabled]');
    }
    const ariaInvalid = element.getAttribute('aria-invalid') === 'true';
    const hasNativeInvalid = Boolean(
      element.validity
      && element.validity.valid === false
      && element.validationMessage
      && (
        String(element.value || '').length > 0
        || (() => { try { return element.matches(':user-invalid'); } catch { return false; } })()
      ),
    );
    if (ariaInvalid || hasNativeInvalid) {
      let errMsg = '';
      const errId = element.getAttribute('aria-errormessage') || element.getAttribute('aria-describedby');
      if (errId) {
        const rootNode = element.getRootNode?.() || document;
        const errEl = rootNode.getElementById?.(errId.split(/\s+/)[0]);
        if (errEl) errMsg = normalize(errEl.innerText || errEl.textContent || '').slice(0, 60);
      }
      if (!errMsg && element.validationMessage) errMsg = normalize(element.validationMessage).slice(0, 60);
      tags.push(errMsg ? `[invalid=${JSON.stringify(errMsg)}]` : '[invalid]');
    }
    return tags.length > 0 ? tags.join(' ') : null;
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
    const isCosmeticNode = node => {
      if (!node || node.nodeType !== 1) return false;
      if (isAapOverlay(node)) return true;
      const cls = typeof node.className === 'string' ? node.className : '';
      if (/ripple|tooltip|spinner|skeleton|shimmer/i.test(cls) && !(node.textContent || '').trim()) return true;
      return false;
    };
    const isOverlayMutation = record => {
      if (isAapOverlay(record.target)) return true;
      if (record.type === 'attributes') {
        // 仅关注影响业务目标身份的属性；忽略 style/class/tabindex/aria-expanded/aria-selected 等纯视觉或交互态变更
        if (!IDENTITY_ATTR_RE.test(record.attributeName || '')) return true;
      }
      if (record.type === 'childList') {
        const touched = [...record.addedNodes, ...record.removedNodes];
        if (touched.length > 0 && touched.every(isCosmeticNode)) return true;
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
    if (watch?.marker !== marker) return includeStates ? { __withStates: true, identities: {}, states: {} } : {};
    let entries;
    if (chunkPhase === 'middle' || chunkPhase === 'last') {
      entries = watch.stopped ? watch.entries : null;
      if (chunkPhase === 'last') {
        clearTimeout(watch.cacheTimer);
        delete globalThis[changes];
      }
    } else {
      entries = watch.stop();
      if (chunkPhase === 'first' && entries) {
        const cacheTimer = setTimeout(() => {
          if (globalThis[changes]?.marker === marker) delete globalThis[changes];
        }, 15_000);
        globalThis[changes] = { marker, entries, stopped: true, cacheTimer };
      }
    }
    if (!entries) return includeStates ? { __withStates: true, identities: {}, states: {} } : {};
    const identities = {};
    const states = {};
    for (let idx = 0; idx < paths.length; idx += 1) {
      const path = paths[idx];
      const element = find(path);
      if (!element || element.nodeType !== 1) {
        identities[path] = null;
        continue;
      }
      const rec = recordOf(element);
      const recHasKey = hasExplicitRecordKey(rec);
      const selfNodes = [element];
      const rawLabels = element.labels;
      if (rawLabels && typeof rawLabels.length === 'number') {
        for (let li = 0; li < rawLabels.length; li += 1) {
          if (rawLabels[li]) selfNodes.push(rawLabels[li]);
        }
      }
      let changed = false;
      for (let ei = 0; ei < entries.length; ei += 1) {
        const entry = entries[ei];
        if (entry.type === 'attributes') {
          const allNodes = rec ? [...selfNodes, rec] : selfNodes;
          if (allNodes.some(node => node.contains(entry.target))) { changed = true; break; }
        } else if (entry.type === 'childList' && entry.removedNodes?.length) {
          let hitRemoved = false;
          for (let ri = 0; ri < entry.removedNodes.length; ri += 1) {
            const removed = entry.removedNodes[ri];
            if (selfNodes.some(node => removed === node || removed.contains?.(node))) { hitRemoved = true; break; }
          }
          if (hitRemoved) { changed = true; break; }
        }
        if (selfNodes.some(node => node.contains(entry.target))) { changed = true; break; }
        if (rec && !recHasKey && (rec.textContent || '').length <= 360 && rec.contains(entry.target)) {
          if (entry.type === 'characterData') { changed = true; break; }
          if (entry.type === 'childList') {
            const touched = [...(entry.addedNodes || []), ...(entry.removedNodes || [])];
            if (touched.some(n => (n.textContent || '').trim().length > 0)) { changed = true; break; }
          }
        }
      }
      identities[path] = !changed ? describe(element) : null;
      if (includeStates) {
        const stateTag = describeControlState(element);
        if (stateTag) states[path] = stateTag;
      }
    }
    if (!includeStates) return identities;
    return { __withStates: true, identities, states };
  }

  const guardKey = Symbol.for('aap.action.guard');
  if (op === 'finish') {
    const guard = globalThis[guardKey];
    return guard?.marker === marker ? guard.finish(fallbackClickIfUndelivered, pointerDispatched) : undefined;
  }
  const resolveTarget = () => {
    if (selector === undefined) return find(xpath);
    const matches = Array.from(document.querySelectorAll(selector));
    if (matches.length > 1) {
      const visibleMatches = matches.filter(el => {
        if (!el || !el.isConnected) return false;
        const win = el.ownerDocument?.defaultView || window;
        const cs = win.getComputedStyle?.(el);
        if (cs && (cs.display === 'none' || cs.visibility !== 'visible' || Number(cs.opacity) === 0)) return false;
        return typeof el.getClientRects === 'function' ? el.getClientRects().length > 0 : true;
      });
      if (visibleMatches.length === 1) return visibleMatches[0];
      if (visibleMatches.length > 1) throw new Error('ambiguous');
      return undefined;
    }
    return matches[0];
  };
  if (selector !== undefined && !/^https?:$/.test(new URL(location.href).protocol)) return 'outside';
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
  const nextScrollAncestor = node => {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    try {
      const root = node.getRootNode?.();
      if (root && root.nodeType === 11 && root.host) return root.host;
    } catch {}
    return null;
  };
  const captureHiddenScrollGuards = node => {
    const guards = [];
    if (!node || node.nodeType !== 1) return guards;
    const seen = new Set();
    const collectInDoc = (startNode, doc, win) => {
      if (!doc || !win || typeof win.getComputedStyle !== 'function') return;
      const recordNode = cur => {
        if (!cur || cur.nodeType !== 1 || seen.has(cur)) return;
        seen.add(cur);
        let cs = null;
        try { cs = win.getComputedStyle(cur); } catch {}
        if (!cs) return;
        let lockX = cs.overflowX === 'hidden';
        let lockY = cs.overflowY === 'hidden';
        if (cur === doc.scrollingElement && doc.body && cur !== doc.body) {
          try {
            const bcs = win.getComputedStyle(doc.body);
            if (cs.overflowX === 'visible' && bcs?.overflowX === 'hidden') lockX = true;
            if (cs.overflowY === 'visible' && bcs?.overflowY === 'hidden') lockY = true;
          } catch {}
        }
        if (lockX || lockY) {
          guards.push({ node: cur, lockX, lockY, left: Number(cur.scrollLeft) || 0, top: Number(cur.scrollTop) || 0 });
        }
      };
      let cur = nextScrollAncestor(startNode);
      while (cur) { recordNode(cur); cur = nextScrollAncestor(cur); }
      if (doc.scrollingElement) recordNode(doc.scrollingElement);
      if (doc.documentElement) recordNode(doc.documentElement);
      if (doc.body) recordNode(doc.body);
    };
    const doc = node.ownerDocument || document;
    const win = doc.defaultView || window;
    collectInDoc(node, doc, win);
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
    return guards;
  };
  const restoreHiddenScrollGuards = guards => {
    for (const g of guards) {
      try {
        if (g.lockX && (Number(g.node.scrollLeft) || 0) !== g.left) g.node.scrollLeft = g.left;
        if (g.lockY && (Number(g.node.scrollTop) || 0) !== g.top) g.node.scrollTop = g.top;
      } catch {}
    }
  };
  const scrollIntoViewSafe = (node, block = 'center') => {
    if (!node || typeof node.scrollIntoView !== 'function') return;
    const doc = node.ownerDocument || document;
    const win = doc.defaultView || window;
    const axisVisible = (start, end, size, boundStart, boundEnd) => (
      size <= (boundEnd - boundStart)
        ? (start >= boundStart - 1 && end <= boundEnd + 1)
        : (start <= boundStart + 1 && end >= boundEnd - 1)
    );
    if (win && typeof node.getBoundingClientRect === 'function') {
      const r = node.getBoundingClientRect();
      const vw = win.innerWidth || doc.documentElement?.clientWidth || 0;
      const vh = win.innerHeight || doc.documentElement?.clientHeight || 0;
      if (r && r.width > 0 && r.height > 0 && vw > 0 && vh > 0
          && axisVisible(r.left, r.right, r.width, 0, vw)
          && axisVisible(r.top, r.bottom, r.height, 0, vh)) {
        let clippedByScroller = false;
        if (typeof win.getComputedStyle === 'function') {
          let cur = nextScrollAncestor(node);
          while (cur && cur !== doc.body && cur !== doc.documentElement) {
            let cs = null;
            try { cs = win.getComputedStyle(cur); } catch {}
            if (cs) {
              const canY = /(auto|scroll|overlay)/.test(cs.overflowY) && cur.scrollHeight > cur.clientHeight + 1;
              const canX = /(auto|scroll|overlay)/.test(cs.overflowX) && cur.scrollWidth > cur.clientWidth + 1;
              if ((canY || canX) && typeof cur.getBoundingClientRect === 'function') {
                const cr = cur.getBoundingClientRect();
                if ((canY && !axisVisible(r.top, r.bottom, r.height, cr.top, cr.bottom))
                    || (canX && !axisVisible(r.left, r.right, r.width, cr.left, cr.right))) {
                  clippedByScroller = true;
                  break;
                }
              }
            }
            cur = nextScrollAncestor(cur);
          }
        }
        if (!clippedByScroller) return;
      }
    }
    const guards = captureHiddenScrollGuards(node);
    try {
      node.scrollIntoView({ block, inline: 'nearest', behavior: 'instant' });
    } finally {
      restoreHiddenScrollGuards(guards);
    }
  };
  if (op === 'scroll') {
    if (element && element.nodeType === 1) {
      const ownerDoc = element.ownerDocument || document;
      const ownerWin = ownerDoc.defaultView || window;
      const isScrollable = el => {
        if (!el || el === ownerDoc.body || el === ownerDoc.documentElement) return false;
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
        scrollIntoViewSafe(scroller);
        pointAt?.(scroller, 'scroll');
        const beforeTop = scroller.scrollTop;
        const beforeLeft = scroller.scrollLeft;
        scroller.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
        if (scroller.scrollTop !== beforeTop || scroller.scrollLeft !== beforeLeft) {
          scroller.dispatchEvent(new ownerWin.Event('scroll', { bubbles: false }));
        }
      } else {
        scrollIntoViewSafe(element);
        pointAt?.(element, 'scroll');
        ownerWin.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
      }
    } else {
      window.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
    }
    return 'ok';
  }
  if (op === 'drag') {
    const dest = targetXpath ? find(targetXpath) : null;
    if (!element || element.nodeType !== 1 || !dest || dest.nodeType !== 1) return 'blocked';
    const ownerDoc = element.ownerDocument || document;
    const ownerWin = ownerDoc.defaultView || window;
    scrollIntoViewSafe(element);
    scrollIntoViewSafe(dest);
    if (!valid()) return 'stale';
    const DtCtor = ownerWin.DataTransfer || DataTransfer;
    const dt = new DtCtor();
    const fire = (node, type) => {
      const nodeWin = (node.ownerDocument || ownerDoc).defaultView || ownerWin;
      const DragCtor = nodeWin.DragEvent || ownerWin.DragEvent || DragEvent;
      return node.dispatchEvent(new DragCtor(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    };
    pointAt?.(element, 'move');
    fire(element, 'dragstart');
    pointAt?.(dest, 'drag');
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
      if (action) {
        let actionUrl = null;
        try { actionUrl = new URL(action, location.href); } catch {}
        if (!actionUrl) return 'blocked';
        if (actionUrl.protocol === 'http:' || actionUrl.protocol === 'https:') {
          if (actionUrl.username || actionUrl.password) return 'outside';
        } else if (actionUrl.protocol !== 'javascript:') {
          return 'blocked';
        }
      }
    }
    const clickHiddenGuards = captureHiddenScrollGuards(element);
    scrollIntoViewSafe(element);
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
    const triggerSyntheticClick = () => {
      const baseOpts = { bubbles: true, cancelable: true, composed: true, view: ownerWin, clientX: cx, clientY: cy };
      if (op === 'right_click') {
        const opts = { ...baseOpts, button: 2, buttons: 2 };
        if (typeof ownerWin.PointerEvent === 'function') {
          element.dispatchEvent(new ownerWin.PointerEvent('pointerdown', { ...opts, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
        }
        element.dispatchEvent(new ownerWin.MouseEvent('mousedown', opts));
        if (typeof ownerWin.PointerEvent === 'function') {
          element.dispatchEvent(new ownerWin.PointerEvent('pointerup', { ...baseOpts, button: 2, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
        }
        element.dispatchEvent(new ownerWin.MouseEvent('mouseup', { ...baseOpts, button: 2, buttons: 0 }));
        element.dispatchEvent(new ownerWin.MouseEvent('contextmenu', { ...baseOpts, button: 2, buttons: 0 }));
        return;
      }
      const fireSingle = detail => {
        const downOpts = { ...baseOpts, button: 0, buttons: 1, detail };
        const upOpts = { ...baseOpts, button: 0, buttons: 0, detail };
        if (typeof ownerWin.PointerEvent === 'function') {
          element.dispatchEvent(new ownerWin.PointerEvent('pointerdown', { ...downOpts, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
        }
        if (typeof ownerWin.MouseEvent === 'function') {
          element.dispatchEvent(new ownerWin.MouseEvent('mousedown', downOpts));
        }
        if (typeof ownerWin.PointerEvent === 'function') {
          element.dispatchEvent(new ownerWin.PointerEvent('pointerup', { ...upOpts, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
        }
        if (typeof ownerWin.MouseEvent === 'function') {
          element.dispatchEvent(new ownerWin.MouseEvent('mouseup', upOpts));
        }
        if (typeof element.click === 'function') {
          element.click();
        } else if (typeof ownerWin.MouseEvent === 'function') {
          element.dispatchEvent(new ownerWin.MouseEvent('click', upOpts));
        }
      };
      fireSingle(1);
      if (op === 'dblclick') {
        fireSingle(2);
        if (typeof ownerWin.MouseEvent === 'function') {
          element.dispatchEvent(new ownerWin.MouseEvent('dblclick', { ...baseOpts, button: 0, buttons: 0, detail: 2 }));
        }
      }
    };
    if (!nativePointer) {
      try {
        pointAt?.(element, op);
        triggerSyntheticClick();
      } finally {
        restoreHiddenScrollGuards(clickHiddenGuards);
      }
      return 'ok';
    }
    // 使用真实 CDP Input.dispatchMouseEvent 派发受信任点击，同时挂载捕获期身份守卫防止 TOCTOU 劫持；
    // 兼容 MUI Select (onMouseDown)、Radix UI (onPointerDown)、react-date-range (onMouseDown+onMouseUp) 等现代组件。
    let vx = cx;
    let vy = cy;
    try {
      let win = ownerWin;
      while (win && win !== window && win.frameElement) {
        const fr = win.frameElement.getBoundingClientRect();
        vx += fr.left;
        vy += fr.top;
        win = win.parent;
      }
    } catch {}
    globalThis[guardKey]?.finish();
    let invalidated = false;
    let blocked = false;
    let delivered = false;
    const clickEvents = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick', 'contextmenu'];
    const rootNode = element.getRootNode?.();
    const isShadow = rootNode && rootNode.nodeType === 11;
    const invalidate = () => { invalidated = true; };
    const onPointerClick = event => {
      const actualTarget = event.composedPath?.()[0] ?? event.target;
      // 首个 pointerdown/mousedown 验证送达后，放行同一次点击的 mouseup/click/dblclick/contextmenu
      // 以便 mousedown 立即展开弹层或高亮日期格的 SPA 组件完整走完事件链。
      if (delivered) return;
      if (invalidated || !valid() || !actualTarget || typeof actualTarget.nodeType !== 'number' || !matchesHit(actualTarget)) {
        blocked = true;
        invalidate();
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      delivered = true;
    };
    const observer = new MutationObserver(() => {
      if (delivered) return;
      if (!invalidated && !valid()) invalidate();
    });
    const finish = (runFallback, wasPointerDispatched = false) => {
      observer.disconnect();
      for (const ev of clickEvents) {
        ownerWin.removeEventListener(ev, onPointerClick, true);
        if (isShadow) rootNode.removeEventListener(ev, onPointerClick, true);
      }
      delete globalThis[guardKey];
      if (!blocked && !invalidated && !delivered && runFallback && valid()) {
        try {
          triggerSyntheticClick();
        } finally {
          restoreHiddenScrollGuards(clickHiddenGuards);
        }
        return 'ok';
      }
      restoreHiddenScrollGuards(clickHiddenGuards);
      return blocked || (!delivered && (invalidated || !valid())) ? ((delivered || wasPointerDispatched) ? 'partial' : 'stale') : 'ok';
    };
    for (const ev of clickEvents) {
      ownerWin.addEventListener(ev, onPointerClick, true);
      if (isShadow) rootNode.addEventListener(ev, onPointerClick, true);
    }
    observer.observe(ownerDoc, { subtree: true, childList: true, characterData: true, attributes: true });
    if (isShadow) observer.observe(rootNode, { subtree: true, childList: true, characterData: true, attributes: true });
    globalThis[guardKey] = { marker, finish, isDelivered: () => delivered, element };
    return { status: 'dispatch_pointer', x: Math.round(vx), y: Math.round(vy) };
  }

  // Keep the business identity pinned until the native input actually reaches the document.
  globalThis[guardKey]?.finish();
  const actionHiddenGuards = captureHiddenScrollGuards(element);
  scrollIntoViewSafe(element);
  pointAt?.(element, op);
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
  const matchesEditableOrSelf = actualTarget => {
    if (!actualTarget || typeof actualTarget.nodeType !== 'number') return false;
    if (element.contains(actualTarget)) return true;
    // 富文本编辑器（Quill/ProseMirror/Draft.js/Slate）中，快照 ID 可能指向 contenteditable 内部的 <p>/<br>，
    // 键盘与输入事件会派发到外层 contenteditable 宿主节点；只要双方同属可编辑区且宿主包含目标即视为命中。
    if (element.isContentEditable && actualTarget.nodeType === 1 && actualTarget.isContentEditable && actualTarget.contains(element)) {
      return true;
    }
    return false;
  };
  const onInput = event => {
    const actualTarget = event.composedPath?.()[0] ?? event.target;
    if (event.type === "focus" && (!actualTarget || actualTarget.nodeType !== 1)) return;
    // 真实逐字键盘输入后切换焦点到下一个控件时，Chromium 会在已失焦的旧控件上派发原生 change 尾事件；
    // 该事件不属于当前输入被劫持（劫持会在新聚焦目标上触发 focus/keydown/input），安全忽略。
    if (event.type === 'change' && actualTarget && !matchesEditableOrSelf(actualTarget) && actualTarget !== ownerDoc.activeElement) {
      return;
    }
    // Once a verified input has already been delivered to the pinned element, React/SPA
    // controlled forms routinely mutate sibling helper text, counters, or labels inside the
    // enclosing record container; allow trailing input/change/keyup events as long as the
    // element itself stays connected at the same resolved target.
    if (delivered && ['fill', 'type', 'select', 'press'].includes(op)) {
      if (op === 'press' && (event.type === 'keyup' || event.type === 'keypress')) return;
      if (element?.isConnected && (resolveTarget() === element || element.isContentEditable) && matchesEditableOrSelf(actualTarget)) return;
    }
    if (invalidated || !valid() || !matchesEditableOrSelf(actualTarget)) {
      blocked = true;
      invalidate();
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    delivered = true;
  };
  const observer = new MutationObserver(() => {
    if (delivered && ['fill', 'type', 'select', 'press'].includes(op) && element?.isConnected && (resolveTarget() === element || element.isContentEditable)) return;
    if (!invalidated && !valid()) invalidate();
  });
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
    restoreHiddenScrollGuards(actionHiddenGuards);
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

export async function guardedSnapshotAction(page, identity, target, action, marker, locator, options = {}) {
  const humanize = options?.humanize?.config?.enabled ? options.humanize : null;
  const isPointerClick = action.op === 'click' || action.op === 'dblclick' || action.op === 'right_click';
  const canUseNativePointer = isPointerClick && typeof page?.sendCDP === 'function';

  // 拟人演示模式：先平滑滚入视口并沿曲线移动鼠标（真实触发沿途 hover 与虚拟光标跟手），
  // 再挂载 TOCTOU 身份守卫并执行最终落点交互，避免沿途 tooltip 误触发 TARGET_IDENTITY_CHANGED。
  let preTargetInfo = null;
  if (humanize && target?.xpath && action.op !== 'scroll' && action.op !== 'drag') {
    preTargetInfo = await humanize.ensureTargetInViewAndInspect({ xpath: target.xpath }).catch(() => null);
    if (preTargetInfo && humanize.config.cursor && !options.tap) {
      const moveLabel = action.op === 'right_click' ? 'RIGHT CLICK'
        : action.op === 'dblclick' ? 'DOUBLE CLICK'
        : action.op === 'click' ? 'LEFT CLICK'
        : action.op === 'hover' ? 'HOVER'
        : action.op === 'fill' ? 'INPUT'
        : action.op === 'type' ? 'TYPE'
        : action.op === 'select' ? 'SELECT'
        : action.op === 'press' ? `KEY: ${action.key || ''}`.trim()
        : action.op.toUpperCase();
      await humanize.moveTo(preTargetInfo.x, preTargetInfo.y, {
        label: moveLabel,
        pauseBeforeClick: isPointerClick || action.op === 'fill' || action.op === 'type' || action.op === 'select',
      });
    }
  }

  if (humanize && action.op === 'scroll' && humanize.config.scrolling) {
    const check = await page.evaluate(identity, { ...target, op: 'check', marker });
    if (check !== 'ok') return check;
    await humanize.smoothScroll({
      xpath: target?.xpath,
      deltaX: action.deltaX ?? 0,
      deltaY: action.deltaY ?? 600,
    });
    await humanize.postActionPause(0.75);
    return 'ok';
  }

  if (humanize && action.op === 'drag' && humanize.config.cursor && target?.xpath && target?.targetXpath) {
    const check = await page.evaluate(identity, { ...target, op: 'check', marker });
    if (check !== 'ok') return check;
    const srcInfo = await humanize.ensureTargetInViewAndInspect({ xpath: target.xpath }).catch(() => null);
    const dstInfo = await humanize.ensureTargetInViewAndInspect({ xpath: target.targetXpath }).catch(() => null);
    if (srcInfo && dstInfo) {
      await humanize.dragPath({ x: srcInfo.x, y: srcInfo.y }, { x: dstInfo.x, y: dstInfo.y });
      // 若页面依赖原生 HTML5 DragEvent（且 pointer drag 未已移走源节点），补发一次 DragEvent 兼容
      const stillMatches = await page.evaluate(identity, { ...target, op: 'check', marker }).catch(() => 'stale');
      if (stillMatches === 'ok') {
        await page.evaluate(identity, { ...target, op: 'drag', marker }).catch(() => 'ok');
      }
      await humanize.postActionPause();
      return 'ok';
    }
  }

  const result = await page.evaluate(identity, {
    ...target,
    op: action.op,
    marker,
    ...(canUseNativePointer ? { nativePointer: true } : {}),
    ...(action.op === 'scroll' ? { deltaX: action.deltaX ?? 0, deltaY: action.deltaY ?? 600 } : {}),
  });
  if (result && typeof result === 'object' && result.status === 'dispatch_pointer') {
    let failure;
    let pointerSent = false;
    try {
      const button = action.op === 'right_click' ? 'right' : 'left';
      const buttons = action.op === 'right_click' ? 2 : 1;
      const clicks = action.op === 'dblclick' ? 2 : 1;
      if (options.tap && action.op === 'click') {
        pointerSent = true;
        await options.tap(result.x, result.y);
      } else if (humanize) {
        const cur = humanize.getCursorPos?.();
        if (!cur || Math.hypot(result.x - cur.x, result.y - cur.y) > 4) {
          await humanize.moveTo(result.x, result.y, {
            minMs: 35,
            maxMs: 80,
            allowOvershoot: false,
            pauseBeforeClick: false,
          });
        }
        pointerSent = true;
        await humanize.pressAndReleaseAt(result.x, result.y, { op: action.op, button, clickCount: clicks });
      } else {
        for (let c = 1; c <= clicks; c += 1) {
          const point = { x: result.x, y: result.y };
          try {
            if (options.pointerPhase) await options.pointerPhase(point, 'down');
            pointerSent = true;
            await page.sendCDP('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button, buttons, clickCount: c });
            await new Promise(r => setTimeout(r, 15));
            await page.sendCDP('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button, buttons: 0, clickCount: c });
          } finally {
            if (options.pointerPhase) await options.pointerPhase(point, 'up');
          }
          if (c < clicks) await new Promise(r => setTimeout(r, 25));
        }
      }
    } catch (error) {
      failure = error;
    }
    const outcome = await page.evaluate(identity, {
      op: 'finish',
      marker,
      fallbackClickIfUndelivered: !failure && !options.tap,
      pointerDispatched: pointerSent,
    }).catch(() => undefined);
    if (outcome === 'stale' || outcome === 'partial') return outcome;
    if (failure) {
      if (pointerSent) return 'partial';
      throw failure;
    }
    if (humanize) await humanize.postActionPause();
    return 'ok';
  }
  if (result !== 'ok' || isPointerClick || action.op === 'scroll' || action.op === 'drag') return result;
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
        if (humanize?.config?.typing && typeof page?.sendCDP === 'function' && typeof action.value === 'string' && action.value.length > 0) {
          if (preTargetInfo && humanize.config.cursor) {
            await humanize.pressAndReleaseAt(preTargetInfo.x, preTargetInfo.y, { op: 'fill', button: 'left', clickCount: 1 }).catch(() => {});
          }
          await page.evaluate(({ marker, isCE }) => {
            const guard = globalThis[Symbol.for('aap.action.guard')];
            const el = (guard?.marker === marker && guard.element) || (typeof document !== 'undefined' ? document.querySelector('[data-aap-action-target="' + marker + '"]') : null);
            if (!el) return;
            const host = isCE && (el.tagName === 'BR' || !el.hasAttribute?.('contenteditable'))
              ? (el.closest?.('[contenteditable="true"],[contenteditable=""],[role="textbox"]') || el)
              : el;
            const ownerDoc = host.ownerDocument || (typeof document !== 'undefined' ? document : null);
            const ownerWin = ownerDoc?.defaultView || (typeof window !== 'undefined' ? window : globalThis);
            host.focus?.({ preventScroll: true });
            if (isCE) {
              try {
                const sel = ownerWin?.getSelection?.();
                if (sel && ownerDoc && typeof ownerDoc.createRange === 'function') {
                  const range = ownerDoc.createRange();
                  range.selectNodeContents(host);
                  sel.removeAllRanges();
                  sel.addRange(range);
                  ownerDoc.execCommand?.('delete', false);
                }
              } catch {}
            } else if (host.tagName === 'INPUT' || host.tagName === 'TEXTAREA') {
              const proto = host.tagName === 'TEXTAREA'
                ? ownerWin?.HTMLTextAreaElement?.prototype
                : ownerWin?.HTMLInputElement?.prototype;
              const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
              if (desc && typeof desc.set === 'function') desc.set.call(host, '');
              else host.value = '';
              const EventCtor = ownerWin?.Event || Event;
              host.dispatchEvent(new EventCtor('input', { bubbles: true }));
            }
          }, { marker, isCE }).catch(() => {});
          await humanize.typeViaCdp(action.value, { isSecret: Boolean(preTargetInfo?.isPassword), op: 'fill' });
          if (isCE) {
            await page.evaluate(({ marker, value }) => {
              const guard = globalThis[Symbol.for('aap.action.guard')];
              const el = (guard?.marker === marker && guard.element) || (typeof document !== 'undefined' ? document.querySelector('[data-aap-action-target="' + marker + '"]') : null);
              if (!el) return;
              const host = (el.tagName === 'BR' || !el.hasAttribute?.('contenteditable'))
                ? (el.closest?.('[contenteditable="true"],[contenteditable=""],[role="textbox"]') || el)
                : el;
              const cur = (host.innerText || host.textContent || '').replace(/\s+/g, ' ').trim();
              const expectedNorm = value.replace(/\s+/g, ' ').trim();
              if (!expectedNorm || cur.includes(expectedNorm)) return;
              const ownerDoc = host.ownerDocument || (typeof document !== 'undefined' ? document : null);
              const ownerWin = ownerDoc?.defaultView || (typeof window !== 'undefined' ? window : globalThis);
              const EventCtor = ownerWin?.Event || Event;
              const InputEventCtor = ownerWin?.InputEvent || (typeof InputEvent !== 'undefined' ? InputEvent : EventCtor);
              host.textContent = value;
              host.dispatchEvent(new InputEventCtor('input', { bubbles: true, data: value, inputType: 'insertText' }));
              host.dispatchEvent(new EventCtor('change', { bubbles: true }));
            }, { marker, value: action.value }).catch(() => {});
          } else {
            await page.evaluate(({ marker, value }) => {
              const guard = globalThis[Symbol.for('aap.action.guard')];
              const el = (guard?.marker === marker && guard.element) || (typeof document !== 'undefined' ? document.querySelector('[data-aap-action-target="' + marker + '"]') : null);
              if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return;
              const ownerDoc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
              const ownerWin = ownerDoc?.defaultView || (typeof window !== 'undefined' ? window : globalThis);
              const EventCtor = ownerWin?.Event || Event;
              const InputEventCtor = ownerWin?.InputEvent || (typeof InputEvent !== 'undefined' ? InputEvent : EventCtor);
              if (el.value !== value) {
                const proto = el.tagName === 'TEXTAREA'
                  ? ownerWin?.HTMLTextAreaElement?.prototype
                  : ownerWin?.HTMLInputElement?.prototype;
                const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
                if (desc && typeof desc.set === 'function') desc.set.call(el, value);
                else el.value = value;
                el.dispatchEvent(new InputEventCtor('input', { bubbles: true, data: value, inputType: 'insertText' }));
              }
              el.dispatchEvent(new EventCtor('change', { bubbles: true }));
            }, { marker, value: action.value }).catch(() => {});
          }
          break;
        }
        if (isCE) {
          await page.evaluate(({ marker, value }) => {
            const guard = globalThis[Symbol.for('aap.action.guard')];
            const el = (guard?.marker === marker && guard.element) || (typeof document !== 'undefined' ? document.querySelector('[data-aap-action-target="' + marker + '"]') : null);
            if (!el) return;
            const host = (el.tagName === 'BR' || !el.hasAttribute?.('contenteditable'))
              ? (el.closest?.('[contenteditable="true"],[contenteditable=""],[role="textbox"]') || el)
              : el;
            const ownerDoc = host.ownerDocument || (typeof document !== 'undefined' ? document : null);
            const ownerWin = ownerDoc?.defaultView || (typeof window !== 'undefined' ? window : globalThis);
            const EventCtor = ownerWin?.Event || Event;
            const InputEventCtor = ownerWin?.InputEvent || (typeof InputEvent !== 'undefined' ? InputEvent : EventCtor);
            host.focus?.({ preventScroll: true });
            // 优先选中全文并尝试 execCommand('insertText')，保护 ProseMirror/Slate/Quill 内部状态树
            let inserted = false;
            try {
              const sel = ownerWin?.getSelection?.();
              if (sel && ownerDoc && typeof ownerDoc.createRange === 'function' && typeof ownerDoc.execCommand === 'function') {
                const range = ownerDoc.createRange();
                range.selectNodeContents(host);
                sel.removeAllRanges();
                sel.addRange(range);
                inserted = Boolean(ownerDoc.execCommand('insertText', false, value));
                if (inserted && value === '') {
                  const curText = (host.innerText || host.textContent || '').replace(/\u200B|\n/g, '').trim();
                  if (curText.length > 0) ownerDoc.execCommand('delete', false);
                }
              }
            } catch {
              inserted = false;
            }
            if (inserted && value.length > 0) {
              const cur = (host.innerText || host.textContent || '').replace(/\s+/g, ' ').trim();
              const expectedNorm = value.replace(/\s+/g, ' ').trim();
              if (expectedNorm && !cur.includes(expectedNorm)) {
                inserted = false;
              }
            }
            if (!inserted) {
              // 不支持 execCommand 或未生效时，退回 textContent + beforeinput/input/change
              host.dispatchEvent(new InputEventCtor('beforeinput', { bubbles: true, cancelable: true, data: value, inputType: 'insertText' }));
              host.textContent = value;
              host.dispatchEvent(new InputEventCtor('input', { bubbles: true, data: value, inputType: 'insertText' }));
              host.dispatchEvent(new EventCtor('change', { bubbles: true }));
            }
          }, { marker, value: action.value });
        } else {
          await pinned.fill(action.value);
          // Input.insertText 只触发 input 不触发 change（且后台失焦标签页可能丢字），导致 KnockoutJS /
          // Angular / jQuery Validation 等依赖 change 同步的模型仍为空值；这里校验值并用原生 setter + change 同步。
          await page.evaluate(({ marker, value }) => {
            const guard = globalThis[Symbol.for('aap.action.guard')];
            const el = (guard?.marker === marker && guard.element) || (typeof document !== 'undefined' ? document.querySelector('[data-aap-action-target="' + marker + '"]') : null);
            if (!el || el.nodeType !== 1) return;
            const tag = el.tagName;
            if (tag !== 'INPUT' && tag !== 'TEXTAREA') return;
            const ownerDoc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
            const ownerWin = ownerDoc?.defaultView || (typeof window !== 'undefined' ? window : globalThis);
            const EventCtor = ownerWin?.Event || Event;
            const InputEventCtor = ownerWin?.InputEvent || (typeof InputEvent !== 'undefined' ? InputEvent : EventCtor);
            if (el.value !== value) {
              const proto = tag === 'TEXTAREA'
                ? ownerWin?.HTMLTextAreaElement?.prototype
                : ownerWin?.HTMLInputElement?.prototype;
              const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
              if (desc && typeof desc.set === 'function') desc.set.call(el, value);
              else el.value = value;
              el.dispatchEvent(new InputEventCtor('input', { bubbles: true, data: value, inputType: 'insertText' }));
            }
            el.dispatchEvent(new EventCtor('change', { bubbles: true }));
          }, { marker, value: action.value }).catch(() => {});
        }
        break;
      }
      case 'type': {
        const beforeText = await page.evaluate(marker => {
          const guard = globalThis[Symbol.for('aap.action.guard')];
          const el = (guard?.marker === marker && guard.element) || (typeof document !== 'undefined' ? document.querySelector('[data-aap-action-target="' + marker + '"]') : null);
          if (!el) return null;
          if (el.isContentEditable) {
            const host = (el.tagName === 'BR' || !el.hasAttribute?.('contenteditable'))
              ? (el.closest?.('[contenteditable="true"],[contenteditable=""],[role="textbox"]') || el)
              : el;
            return { isCE: true, text: host.innerText || host.textContent || '' };
          }
          return { isCE: false, text: typeof el.value === 'string' ? el.value : '' };
        }, marker).catch(() => null);
        if (humanize?.config?.typing && action.delay === undefined && typeof page?.sendCDP === 'function') {
          await page.evaluate(marker => {
            const guard = globalThis[Symbol.for('aap.action.guard')];
            const el = (guard?.marker === marker && guard.element) || (typeof document !== 'undefined' ? document.querySelector('[data-aap-action-target="' + marker + '"]') : null);
            el?.focus?.({ preventScroll: true });
          }, marker).catch(() => {});
          await humanize.typeViaCdp(action.text, { isSecret: Boolean(preTargetInfo?.isPassword), op: 'type' });
        } else {
          await pinned.type(action.text, { delay: action.delay });
        }
        // 后台失焦标签页中，Chrome 对 contenteditable / input 派发 CDP 键盘事件可能静默丢字；
        // 若检测到文本未发生预期追加，则安全地通过原生 setter / TextNode 补齐并派发 input+change 事件。
        if (beforeText?.isCE && typeof action.text === 'string' && action.text.length > 0) {
          await page.evaluate(({ marker, text, prev }) => {
            const guard = globalThis[Symbol.for('aap.action.guard')];
            const el = (guard?.marker === marker && guard.element) || (typeof document !== 'undefined' ? document.querySelector('[data-aap-action-target="' + marker + '"]') : null);
            if (!el) return;
            const host = (el.tagName === 'BR' || !el.hasAttribute?.('contenteditable'))
              ? (el.closest?.('[contenteditable="true"],[contenteditable=""],[role="textbox"]') || el)
              : el;
            const cur = host.innerText || host.textContent || '';
            if (cur !== prev && cur.includes(text.trim().slice(0, 12))) return;
            const ownerDoc = host.ownerDocument || (typeof document !== 'undefined' ? document : null);
            const ownerWin = ownerDoc?.defaultView || (typeof window !== 'undefined' ? window : globalThis);
            const EventCtor = ownerWin?.Event || Event;
            const InputEventCtor = ownerWin?.InputEvent || (typeof InputEvent !== 'undefined' ? InputEvent : EventCtor);
            host.focus?.({ preventScroll: true });
            host.dispatchEvent(new InputEventCtor('beforeinput', { bubbles: true, cancelable: true, data: text, inputType: 'insertText' }));
            host.appendChild(ownerDoc.createTextNode(text));
            host.dispatchEvent(new InputEventCtor('input', { bubbles: true, data: text, inputType: 'insertText' }));
          }, { marker, text: action.text, prev: beforeText.text });
        } else if (beforeText && !beforeText.isCE && typeof action.text === 'string' && action.text.length > 0) {
          await page.evaluate(({ marker, text, prev }) => {
            const guard = globalThis[Symbol.for('aap.action.guard')];
            const el = (guard?.marker === marker && guard.element) || (typeof document !== 'undefined' ? document.querySelector('[data-aap-action-target="' + marker + '"]') : null);
            if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return;
            const ownerDoc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
            const ownerWin = ownerDoc?.defaultView || (typeof window !== 'undefined' ? window : globalThis);
            const EventCtor = ownerWin?.Event || Event;
            const InputEventCtor = ownerWin?.InputEvent || (typeof InputEvent !== 'undefined' ? InputEvent : EventCtor);
            const cur = typeof el.value === 'string' ? el.value : '';
            if (cur === prev) {
              const nextVal = prev + text;
              const proto = el.tagName === 'TEXTAREA'
                ? ownerWin?.HTMLTextAreaElement?.prototype
                : ownerWin?.HTMLInputElement?.prototype;
              const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
              if (desc && typeof desc.set === 'function') desc.set.call(el, nextVal);
              else el.value = nextVal;
              el.dispatchEvent(new InputEventCtor('input', { bubbles: true, data: text, inputType: 'insertText' }));
            }
            el.dispatchEvent(new EventCtor('change', { bubbles: true }));
          }, { marker, text: action.text, prev: beforeText.text }).catch(() => {});
        }
        break;
      }
      case 'select': {
        // 原生 <select> 的 onchange 常会立即触发页面跳转/刷新（如排序、每页条数、筛选下拉），
        // 导致依赖 objectId 的 pinned.selectOption 回读结果时抛 CDP -32000 "Cannot find context with specified id"；
        // 优先页内直接置值并派发 input+change，遇导航销毁旧上下文时核对 URL 变化或页面存活后再判定已导航。
        const beforeSelectUrl = typeof page.url === 'function' ? await Promise.resolve(page.url()).catch(() => '') : '';
        const verifyContextDestroyedNavigation = async selectErr => {
          if (!/Cannot find context with specified id|Execution context was destroyed/i.test(String(selectErr?.message || selectErr))) {
            return false;
          }
          const afterSelectUrl = typeof page.url === 'function' ? await Promise.resolve(page.url()).catch(() => null) : null;
          if (afterSelectUrl && beforeSelectUrl && afterSelectUrl !== beforeSelectUrl) {
            return true;
          }
          const alive = typeof page.evaluate === 'function'
            ? await page.evaluate(() => Boolean(typeof document !== 'undefined' && document?.readyState)).catch(() => false)
            : false;
          return Boolean(alive && (afterSelectUrl !== null || typeof page.url !== 'function'));
        };
        let inPageStatus = 'fallback';
        try {
          inPageStatus = await page.evaluate(({ marker, values }) => {
            const guard = globalThis[Symbol.for('aap.action.guard')];
            const el = (guard?.marker === marker && guard.element) || (typeof document !== 'undefined' ? document.querySelector('[data-aap-action-target="' + marker + '"]') : null);
            if (!el || el.tagName !== 'SELECT') return 'fallback';
            const ownerDoc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
            const ownerWin = ownerDoc?.defaultView || (typeof window !== 'undefined' ? window : globalThis);
            const EventCtor = ownerWin?.Event || Event;
            const wanted = Array.isArray(values) ? values.map(v => String(v)) : [String(values ?? '')];
            const wantedLower = wanted.map(v => v.trim().toLowerCase());
            const matchedIndices = [];
            const opts = el.options;
            for (let i = 0; i < opts.length; i += 1) {
              const opt = opts[i];
              if (!opt || opt.disabled || opt.parentElement?.disabled) continue;
              const optVal = String(opt.value ?? '');
              const optText = String(opt.textContent ?? opt.label ?? '').replace(/\s+/g, ' ').trim();
              if (wanted.includes(optVal) || wanted.includes(optText) || wantedLower.includes(optVal.trim().toLowerCase()) || wantedLower.includes(optText.toLowerCase())) {
                matchedIndices.push(i);
                if (!el.multiple) break;
              }
            }
            if (matchedIndices.length === 0) return 'no_match';
            for (let i = 0; i < opts.length; i += 1) {
              opts[i].selected = matchedIndices.includes(i);
            }
            if (!el.multiple) el.selectedIndex = matchedIndices[0];
            el.dispatchEvent(new EventCtor('input', { bubbles: true }));
            el.dispatchEvent(new EventCtor('change', { bubbles: true }));
            return 'ok';
          }, { marker, values: action.values });
        } catch (selectErr) {
          if (await verifyContextDestroyedNavigation(selectErr)) {
            inPageStatus = 'navigated';
          } else {
            throw selectErr;
          }
        }
        if (inPageStatus === 'fallback') {
          try {
            await pinned.selectOption(action.values);
          } catch (selectErr) {
            if (await verifyContextDestroyedNavigation(selectErr)) {
              inPageStatus = 'navigated';
            } else {
              throw selectErr;
            }
          }
        } else if (inPageStatus === 'no_match') {
          throw new Error(`No <option> matched values ${JSON.stringify(action.values)} in target select.`);
        }
        break;
      }
      case 'press': {
        const focused = await page.evaluate(marker => {
          const guard = globalThis[Symbol.for('aap.action.guard')];
          const element = (guard?.marker === marker && guard.element) || (typeof document !== 'undefined' ? document.querySelector('[data-aap-action-target="' + marker + '"]') : null);
          element?.focus?.({ preventScroll: true });
          const ownerDoc = element?.ownerDocument || (typeof document !== 'undefined' ? document : null);
          const root = element?.getRootNode?.();
          const active = (root && 'activeElement' in root && root.activeElement) || ownerDoc?.activeElement;
          return Boolean(element && (element === active || element.contains(active)));
        }, marker);
        if (!focused) throw new Error('The target could not receive focus.');
        if (humanize) await humanize.showKeyPress(action.key);
        await page.keyPress(action.key);
        // 后台/失焦标签页中 CDP Input.dispatchKeyEvent 可能被浏览器吞掉且不触发 keydown；
        // 若未检测到事件送达目标元素，则通过标准 DOM KeyboardEvent 兜底派发，保持三端同构且不抢窗口层级。
        const meta = keyMeta(action.key);
        await page.evaluate(({ marker, meta }) => {
          const guard = globalThis[Symbol.for('aap.action.guard')];
          if (guard?.marker !== marker || guard.isDelivered?.()) return;
          const element = guard.element || (typeof document !== 'undefined' ? document.querySelector('[data-aap-action-target="' + marker + '"]') : null);
          if (!element) return;
          const ownerDoc = element.ownerDocument || (typeof document !== 'undefined' ? document : null);
          const ownerWin = ownerDoc?.defaultView || (typeof window !== 'undefined' ? window : globalThis);
          const EventCtor = ownerWin?.Event || Event;
          const KeyboardEventCtor = ownerWin?.KeyboardEvent || (typeof KeyboardEvent !== 'undefined' ? KeyboardEvent : EventCtor);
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
          const notCanceled = element.dispatchEvent(new KeyboardEventCtor('keydown', init));
          if (meta.key === 'Enter' || meta.key.length === 1) {
            element.dispatchEvent(new KeyboardEventCtor('keypress', init));
          }
          element.dispatchEvent(new KeyboardEventCtor('keyup', init));
          const InputCtor = ownerWin?.HTMLInputElement;
          const isInput = InputCtor ? (element instanceof InputCtor) : element.tagName === 'INPUT';
          if (meta.key === 'Enter' && notCanceled && isInput && element.form) {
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
  if (humanize) await humanize.postActionPause();
  return 'ok';
}

/**
 * 将大页面的目标 XPath 列表按 JSON 字节上限分片，防止单次 CDP Runtime.evaluate 参数超过
 * Chrome Native Messaging 1 MiB 宿主→扩展硬限制（此前大表格页面 1.4 MiB 直接触发 WS 1009 断链）。
 */
export function chunkTargetPaths(paths, maxJsonBytes = 160_000) {
  if (!Array.isArray(paths) || paths.length === 0) return [];
  const limit = Math.max(4096, Number(maxJsonBytes) || 160_000);
  const chunks = [];
  let current = [];
  let currentBytes = 2;
  for (const p of paths) {
    const itemBytes = Buffer.byteLength(JSON.stringify(p), 'utf8') + 1;
    if (current.length > 0 && currentBytes + itemBytes > limit) {
      chunks.push(current);
      current = [p];
      currentBytes = 2 + itemBytes;
    } else {
      current.push(p);
      currentBytes += itemBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * 分片采集目标业务身份与控件状态：常规页面 1 片零开销，大型表格/后台页自动分片，彻底消除 1009 超载。
 */
export async function evaluateTargetIdentitiesChunked(page, { paths, marker, includeStates = false, maxJsonBytes = 160_000 }) {
  const chunks = chunkTargetPaths(paths, maxJsonBytes);
  if (chunks.length <= 1) {
    const raw = await page.evaluate(browserTargetIdentity, { paths: chunks[0] || [], marker, includeStates, chunkPhase: 'single' });
    if (!includeStates) return raw || {};
    return raw && typeof raw === 'object' && raw.__withStates
      ? { identities: raw.identities || {}, states: raw.states || null }
      : { identities: raw || {}, states: null };
  }
  const identities = {};
  const states = includeStates ? {} : null;
  for (let i = 0; i < chunks.length; i += 1) {
    const chunkPhase = i === 0 ? 'first' : (i === chunks.length - 1 ? 'last' : 'middle');
    const raw = await page.evaluate(browserTargetIdentity, { paths: chunks[i], marker, includeStates, chunkPhase });
    if (raw && typeof raw === 'object' && raw.__withStates) {
      Object.assign(identities, raw.identities || {});
      if (states && raw.states) Object.assign(states, raw.states);
    } else if (raw && typeof raw === 'object') {
      Object.assign(identities, raw);
    }
  }
  return includeStates ? { identities, states } : identities;
}
