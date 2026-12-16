import { link, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { compactSnapshot } from './platform.mjs';
import { assertAllowedPage } from './session-routing.mjs';

function enrichSnapshotLinks(tree, links) {
  if (!links || typeof links !== 'object') return tree;
  return tree.split(/\r?\n/).map(line => {
    const match = /^\s*\[(\d+(?:-\d+)*)\]\s+link\b/.exec(line);
    if (!match) return line;
    const rawHref = links[match[1]];
    if (typeof rawHref !== 'string') return line;
    const href = rawHref.trim();
    if (!href || href === '#' || /^javascript:/i.test(href) || line.includes(href)) return line;
    const clipped = href.length > 120 ? href.slice(0, 117) + '...' : href;
    return `${line} (${clipped})`;
  }).join('\n');
}

export function collectSnapshotVisibleIds(formattedTree) {
  const ids = new Set();
  if (typeof formattedTree !== 'string' || !formattedTree) return ids;
  const re = /\[(\d+(?:-\d+)*)\]/g;
  let m;
  while ((m = re.exec(formattedTree)) !== null) {
    ids.add(m[1]);
  }
  return ids;
}

function applySnapshotAnnotations(text, identityMap, controlStates) {
  let out = text;
  if (controlStates && typeof controlStates === 'object') {
    let stateAnnotated = 0;
    out = out.split('\n').map(line => {
      if (stateAnnotated >= 80) return line;
      const id = /^\s*\[(\d+(?:-\d+)*)\]\s+\S+/.exec(line)?.[1];
      const tag = id && controlStates[id];
      if (!tag || line.includes(tag)) return line;
      stateAnnotated += 1;
      return `${line} ${tag}`;
    }).join('\n');
  }
  if (identityMap) {
    let annotated = 0;
    out = out.split('\n').map(line => {
      const id = /^\s*\[(\d+(?:-\d+)*)\] (?:button|link|textbox|combobox|checkbox|radio|spinbutton|tab)\b/.exec(line)?.[1];
      const identity = id && identityMap[id];
      if (!identity || annotated >= 24) return line;
      let attributes;
      try {
        const parsed = JSON.parse(identity);
        attributes = Array.isArray(parsed) && Array.isArray(parsed[1]) ? parsed[1] : null;
      } catch {
        attributes = null;
      }
      if (!attributes) return line;
      const attr = attributes.find(item => Array.isArray(item) && item[0] === 'id' && /^[A-Za-z_][\w-]{0,79}$/.test(item[1]));
      if (!attr) return line;
      annotated += 1;
      return line + ' [CSS #' + attr[1] + ']';
    }).join('\n');
  }
  return out;
}

export function formatPairedSnapshot(tree, full = false, links = undefined, identityMap = undefined, controlStates = undefined) {
  const enriched = enrichSnapshotLinks(tree, links);
  const finalize = body => applySnapshotAnnotations(body, identityMap, controlStates);
  const mainBudget = 12_000;
  const nonMainBudget = full ? 24_000 : 16_000;
  const PORTAL_OVERLAY_RE = /^\s*\[[^\]]+\] (?:dialog|alertdialog|menu|listbox|grid)(?:$|[:,])/;
  const HEADER_SEARCH_RE = /^\s*\[[^\]]+\] (?:banner|search)(?:$|[:,])/;
  const INTERACTIVE_INPUT_RE = /\b(?:textbox|searchbox|combobox|spinbutton|checkbox|radio|slider)\b/;
  const INTERACTIVE_TAIL_RE = /\b(?:textbox|searchbox|combobox|checkbox|radio|button)\b/;

  const extractSubtree = (allLines, idx) => {
    const baseIndent = allLines[idx].length - allLines[idx].trimStart().length;
    let endIdx = idx + 1;
    while (endIdx < allLines.length && (!/^\s*\[\d+(?:-\d+)*\]/.test(allLines[endIdx]) || allLines[endIdx].length - allLines[endIdx].trimStart().length > baseIndent)) {
      endIdx += 1;
    }
    const text = allLines.slice(idx, endIdx).map(line => line.startsWith(' '.repeat(baseIndent)) ? line.slice(baseIndent) : line).join('\n');
    return { endIdx, text };
  };

  // 先执行结构降噪压缩与 <main>/浮层裁剪，再在最终保留节点上施加 controlStates(80) 与 [CSS #id](24) 上限，
  // 避免被裁掉的导航栏/侧栏提前消耗完状态标签与 CSS id 提示名额。
  const preCompacted = compactSnapshot(enriched, { maxChars: 120_000 });
  if (preCompacted.length <= mainBudget) return finalize(compactSnapshot(preCompacted));
  if (full && preCompacted.length <= nonMainBudget) return finalize(preCompacted);

  const lines = preCompacted.split(/\r?\n/);
  const landmarks = !full
    ? lines.flatMap((line, index) => /^\s*\[[^\]]+\] main(?:$|[:,])/.test(line) ? [index] : [])
    : [];

  // 即使页面没有 <main> 语义标签（或 full: true 超 24KB），裁剪时也必须保留挂载在文档尾部的活动浮层/Portal
  // （如 Compose 弹窗、MUI Select/Popover、日期弹层、结算抽屉），防止被线性截断导致“失明”。
  if (landmarks.length !== 1) {
    if (preCompacted.length <= nonMainBudget) return finalize(preCompacted);
    const headBudget = Math.max(8_000, nonMainBudget - 5_200);
    const tailOverlays = [];
    let charPos = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const lineLen = lines[i].length + 1;
      if (charPos >= headBudget - 1_000 && PORTAL_OVERLAY_RE.test(lines[i])) {
        const { endIdx, text } = extractSubtree(lines, i);
        tailOverlays.push(text);
        for (let k = i; k < endIdx; k += 1) charPos += lines[k].length + 1;
        i = endIdx - 1;
        continue;
      }
      charPos += lineLen;
    }
    if (tailOverlays.length > 0) {
      const overlayBlock = compactSnapshot(tailOverlays.join('\n'), { maxChars: 5_500 });
      const headLimit = Math.max(6_500, nonMainBudget - overlayBlock.length - 200);
      const headBlock = compactSnapshot(preCompacted, { maxChars: headLimit });
      return finalize(`${headBlock}\n\n[Active overlay / portal at end of page]\n${overlayBlock}`);
    }
    // 部分框架弹窗挂载于 <body> 末尾且未标 role="dialog"；若尾部包含交互表单控件则执行头尾保留裁剪
    const tailSliceStart = Math.max(headBudget, preCompacted.length - 4_500);
    const tailLineStart = preCompacted.indexOf('\n', tailSliceStart);
    const tailText = tailLineStart !== -1 ? preCompacted.slice(tailLineStart + 1) : '';
    if (tailText.length >= 120 && INTERACTIVE_TAIL_RE.test(tailText)) {
      const headLimit = Math.max(6_500, nonMainBudget - tailText.length - 180);
      const cut = Math.max(0, headLimit);
      const lastNl = preCompacted.lastIndexOf('\n', cut);
      const headPart = preCompacted.slice(0, lastNl > cut * 0.6 ? lastNl : cut);
      const omitted = Math.max(0, preCompacted.length - headPart.length - tailText.length);
      return finalize(`${headPart}\n... [middle truncated: ${omitted} chars omitted — use query or scroll to inspect] ...\n[Tail / floating controls]\n${tailText}`);
    }
    return finalize(compactSnapshot(preCompacted, { maxChars: nonMainBudget }));
  }

  const start = landmarks[0];
  const indent = lines[start].length - lines[start].trimStart().length;
  let end = start + 1;
  while (end < lines.length && (!/^\s*\[\d+(?:-\d+)*\]/.test(lines[end]) || lines[end].length - lines[end].trimStart().length > indent)) end++;
  if (end === start + 1) return finalize(compactSnapshot(preCompacted, { maxChars: nonMainBudget }));
  const main = lines.slice(start, end).map(line => line.startsWith(' '.repeat(indent)) ? line.slice(indent) : line).join('\n');

  // 现代 SPA（React/Vue/Radix/MUI/AntD）常将 Modal/DatePicker/Popover/Menu 通过 Portal 挂载在 <main> 之外，
  // 并将全局搜索栏/日期选择器放在 <header>(banner)/search 区域；裁剪为 <main> 时自动保留活动浮层与含交互输入控件的顶部搜索区，
  // 避免点击顶部搜索/日期弹层后快照“失明”。
  const overlays = [];
  const headerControls = [];
  for (let i = 1; i < lines.length; i += 1) {
    if (i >= start && i < end) continue;
    const isPortal = PORTAL_OVERLAY_RE.test(lines[i]);
    const isHeaderSearch = !isPortal && HEADER_SEARCH_RE.test(lines[i]);
    if (!isPortal && !isHeaderSearch) continue;
    const { endIdx, text: subtree } = extractSubtree(lines, i);
    if (isPortal) {
      overlays.push(subtree);
    } else if (INTERACTIVE_INPUT_RE.test(subtree)) {
      headerControls.push(subtree);
    }
    i = endIdx - 1;
  }

  if (overlays.length > 0 || headerControls.length > 0) {
    const headerBlock = headerControls.length > 0
      ? compactSnapshot(headerControls.join('\n'), { maxChars: 2_800 })
      : '';
    const overlayBlock = overlays.length > 0
      ? compactSnapshot(overlays.join('\n'), { maxChars: 5_000 })
      : '';
    const used = headerBlock.length + overlayBlock.length + 220;
    const mainLimit = Math.max(5_000, mainBudget - used);
    const mainBlock = compactSnapshot(main, { maxChars: mainLimit });
    const sections = [
      lines[0],
      '[Main content view + active header search/overlays. Use snapshot({full:true}) for full navigation/footer.]',
      ...(headerBlock ? ['\n[Header search / filter controls outside <main>]\n' + headerBlock] : []),
      mainBlock,
      ...(overlayBlock ? ['\n[Active overlay / portal outside <main>]\n' + overlayBlock] : []),
    ];
    return finalize(sections.join('\n'));
  }
  return finalize(compactSnapshot(lines[0] + '\n[Main content view. Use snapshot({full:true}) for the rest of the page.]\n' + main, { maxChars: mainBudget }));
}

export function isPageLink(href, currentUrl, origins) {
  if (typeof href !== 'string' || !href) return false;
  const target = URL.parse(href, currentUrl);
  const current = new URL(currentUrl);
  const isSpaHashRoute = target?.hash?.startsWith('#/') && target.hash !== current.hash;
  return Boolean(target && /^https?:$/.test(target.protocol) && !target.username && !target.password
    && origins.includes(target.origin)
    && (target.origin !== current.origin || target.pathname !== current.pathname || target.search !== current.search || isSpaHashRoute));
}

export async function readCurrentPageLink(page, xpath) {
  return page.evaluate(selector => {
    const element = document.evaluate(selector, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
    const anchor = element?.closest?.('a[href]');
    const target = anchor?.target || document.querySelector('base[target]')?.target;
    return anchor && !anchor.hasAttribute('download') && (!target || target.toLowerCase() === '_self') ? anchor.href : null;
  }, xpath);
}

export async function resolvePairedLink(page, snapshot, id, origins, currentUrl = page.url()) {
  if (!snapshot || snapshot.url !== currentUrl || !Object.hasOwn(snapshot.ids, id) || !Object.hasOwn(snapshot.links ?? {}, id)) return null;
  const observed = snapshot.links[id];
  if (!isPageLink(observed, snapshot.url, origins)) return null;
  const current = await readCurrentPageLink(page, snapshot.ids[id]);
  return current === new URL(observed, snapshot.url).href ? current : null;
}

export async function resolvePairedDownload(page, snapshot, id, currentUrl) {
  if (snapshot?.url !== currentUrl || !Object.hasOwn(snapshot.ids, id) || !Object.hasOwn(snapshot.links ?? {}, id)) return null;
  const observed = URL.parse(snapshot.links[id], currentUrl);
  if (!observed || !/^https?:$/.test(observed.protocol) || observed.origin !== new URL(currentUrl).origin
      || observed.username || observed.password || observed.hash || observed.href === currentUrl) return null;
  const proposed = await page.evaluate(({ xpath, url, href }) => {
    if (location.href !== url) return null;
    const node = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
    const anchor = (node?.nodeType === 3 ? node.parentElement : node)?.closest?.('a[download][href]');
    return anchor && anchor.href === href && !anchor.hasAttribute('onclick') ? anchor.getAttribute('download') : null;
  }, { xpath: snapshot.ids[id], url: currentUrl, href: observed.href });
  if (typeof proposed !== 'string') return null;
  const filename = proposed || decodeURIComponent(observed.pathname.split('/').at(-1));
  if (!filename || filename.length > 180 || /[<>:"/\\|?*\x00-\x1f]|^[ .]|[ .]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(filename)) {
    throw new Error('The download link does not provide a safe filename.');
  }
  return { href: observed.href, filename, xpath: snapshot.ids[id], downloadAttribute: proposed };
}

export async function fetchPairedDownload(page, target, currentUrl, directory, signal, { allowedRedirectOrigins = [] } = {}) {
  const destination = await realpath(directory);
  const folder = await mkdtemp(path.join(destination, '.aap-download-'));
  const temporary = path.join(folder, 'response');
  const authorizedOrigins = Array.isArray(allowedRedirectOrigins)
    ? [...new Set(allowedRedirectOrigins.filter(o => typeof o === 'string' && /^https?:\/\//i.test(o)))]
    : [];
  try {
    signal.throwIfAborted();
    const result = await page.evaluate(async ({ href, url, xpath, downloadAttribute, limit, authorizedOrigins }) => {
      if (location.href !== url) throw new Error('The page changed before the download.');
      const node = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      const anchor = (node?.nodeType === 3 ? node.parentElement : node)?.closest?.('a[download][href]');
      if (!anchor || anchor.href !== href || anchor.getAttribute('download') !== downloadAttribute || anchor.hasAttribute('onclick')) {
        throw new Error('The download link changed before dispatch.');
      }
      const allowRedirect = Array.isArray(authorizedOrigins) && authorizedOrigins.length > 0;
      const response = await fetch(href, {
        method: 'GET',
        mode: allowRedirect ? 'cors' : 'same-origin',
        redirect: allowRedirect ? 'follow' : 'manual',
        signal: AbortSignal.timeout(8_000),
      });
      if (response.type === 'opaqueredirect') return { redirectBlocked: true };
      const finalUrl = response.url || href;
      const expectedOrigin = new URL(href).origin;
      let finalOrigin = '';
      try { finalOrigin = new URL(finalUrl).origin; } catch {}
      const redirectAllowed = finalUrl === href
        || (allowRedirect && finalOrigin && (finalOrigin === expectedOrigin || authorizedOrigins.includes(finalOrigin)));
      if (!redirectAllowed) return { redirectBlocked: true, targetOrigin: finalOrigin };
      if (response.status !== 200 || !response.body) throw new Error('The download link did not return a complete file.');
      const reader = response.body.getReader();
      let bytes = 0;
      let value = '';
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          bytes += next.value.length;
          if (bytes > limit) throw new Error('The download exceeds the 384 KiB paired link export limit.');
          for (let offset = 0; offset < next.value.length; offset += 8192) {
            value += String.fromCharCode(...next.value.subarray(offset, offset + 8192));
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      return { base64: btoa(value), contentType: response.headers.get('content-type') ?? undefined };
    }, { href: target.href, url: currentUrl, xpath: target.xpath, downloadAttribute: target.downloadAttribute, limit: 384 * 1024, authorizedOrigins });
    signal.throwIfAborted();
    if (result.redirectBlocked) {
      const targetHint = result.targetOrigin ? ` (redirect target origin: ${result.targetOrigin})` : '';
      throw new Error(`DOWNLOAD_REDIRECT_BLOCKED: The download link redirected${targetHint}. Its destination was not requested.`);
    }
    const content = Buffer.from(result.base64, 'base64');
    if (content.length > 384 * 1024) throw new Error('The download exceeds the 384 KiB paired link export limit.');
    await writeFile(temporary, content, { flag: 'wx' });
    const ext = path.extname(target.filename);
    for (let index = 0; index < 100; index++) {
      signal.throwIfAborted();
      const filename = index ? path.basename(target.filename, ext) + ' (' + index + ')' + ext : target.filename;
      const actual = path.join(destination, filename);
      try {
        await link(temporary, actual);
        return { path: actual, filename, bytes: content.length, contentType: result.contentType, source: 'paired-link' };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    throw new Error('Could not allocate an unused download filename.');
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

function isHashOnlyNavigation(previousUrl, currentUrl) {
  try {
    const prev = new URL(previousUrl);
    const cur = new URL(currentUrl);
    return prev.origin === cur.origin
      && prev.pathname === cur.pathname
      && prev.search === cur.search
      && prev.hash !== cur.hash;
  } catch {
    return false;
  }
}

export async function waitForPairedNavigation(page, previousUrl, expectLink, origins, signal) {
  const readHref = () => (typeof page.evaluate === 'function'
    ? page.evaluate(() => location.href).catch(() => page.url())
    : Promise.resolve(page.url()));
  if (expectLink) {
    const deadline = performance.now() + 850;
    while (await readHref() === previousUrl && performance.now() < deadline) {
      await setTimeout(30, undefined, { signal });
    }
  }
  const current = await readHref();
  if (current === previousUrl) return false;
  assertAllowedPage(current, origins);
  if (expectLink && isPageLink(current, previousUrl, origins) && !isHashOnlyNavigation(previousUrl, current)) {
    await page.waitForLoadState('networkidle', 1250).catch(() => {});
    signal.throwIfAborted();
  }
  return true;
}
