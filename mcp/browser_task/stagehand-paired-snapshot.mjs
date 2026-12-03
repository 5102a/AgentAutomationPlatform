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

export function formatPairedSnapshot(tree, full = false, links = undefined, identityMap = undefined) {
  let enriched = enrichSnapshotLinks(tree, links);
  if (identityMap) {
    let annotated = 0;
    enriched = enriched.split('\n').map(line => {
      const id = /^\s*\[(\d+(?:-\d+)*)\] (?:button|link|textbox|combobox|checkbox|radio|spinbutton|tab)\b/.exec(line)?.[1];
      const identity = id && identityMap[id];
      if (!identity || annotated >= 24) return line;
      const [, attributes] = JSON.parse(identity);
      const attr = attributes.find(([name, value]) => name === 'id' && /^[A-Za-z_][\w-]{0,79}$/.test(value));
      if (!attr) return line;
      annotated += 1;
      return line + ' [CSS #' + attr[1] + ']';
    }).join('\n');
  }
  const mainBudget = 12_000;
  if (full || enriched.length <= mainBudget) return compactSnapshot(enriched);
  const lines = enriched.split(/\r?\n/);
  const landmarks = lines.flatMap((line, index) => /^\s*\[[^\]]+\] main(?:$|[:,])/.test(line) ? [index] : []);
  if (landmarks.length !== 1) return compactSnapshot(enriched);

  const start = landmarks[0];
  const indent = lines[start].length - lines[start].trimStart().length;
  let end = start + 1;
  while (end < lines.length && (!/^\s*\[\d+-\d+\]/.test(lines[end]) || lines[end].length - lines[end].trimStart().length > indent)) end++;
  if (end === start + 1) return compactSnapshot(enriched);
  const main = lines.slice(start, end).map(line => line.startsWith(' '.repeat(indent)) ? line.slice(indent) : line).join('\n');
  return compactSnapshot(lines[0] + '\n[Main content view. Use snapshot({full:true}) for the rest of the page.]\n' + main, { maxChars: mainBudget });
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

export async function resolvePairedLink(page, snapshot, id, origins) {
  if (!snapshot || snapshot.url !== page.url() || !Object.hasOwn(snapshot.ids, id) || !Object.hasOwn(snapshot.links ?? {}, id)) return null;
  const observed = snapshot.links[id];
  if (!isPageLink(observed, snapshot.url, origins)) return null;
  const current = await readCurrentPageLink(page, snapshot.ids[id]);
  return current === new URL(observed, snapshot.url).href && page.url() === snapshot.url ? current : null;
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

export async function fetchPairedDownload(page, target, currentUrl, directory, signal) {
  const destination = await realpath(directory);
  const folder = await mkdtemp(path.join(destination, '.aap-download-'));
  const temporary = path.join(folder, 'response');
  try {
    signal.throwIfAborted();
    const result = await page.evaluate(async ({ href, url, xpath, downloadAttribute, limit }) => {
      if (location.href !== url) throw new Error('The page changed before the download.');
      const node = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      const anchor = (node?.nodeType === 3 ? node.parentElement : node)?.closest?.('a[download][href]');
      if (!anchor || anchor.href !== href || anchor.getAttribute('download') !== downloadAttribute || anchor.hasAttribute('onclick')) {
        throw new Error('The download link changed before dispatch.');
      }
      const response = await fetch(href, { method: 'GET', mode: 'same-origin', redirect: 'manual', signal: AbortSignal.timeout(8_000) });
      if (response.type === 'opaqueredirect') return { redirectBlocked: true };
      if (response.status !== 200 || response.url !== href || !response.body) throw new Error('The download link did not return a complete file.');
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
    }, { href: target.href, url: currentUrl, xpath: target.xpath, downloadAttribute: target.downloadAttribute, limit: 384 * 1024 });
    signal.throwIfAborted();
    if (result.redirectBlocked) throw new Error('DOWNLOAD_REDIRECT_BLOCKED: The download link redirected. Its destination was not requested.');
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
  if (expectLink && isPageLink(current, previousUrl, origins)) {
    await page.waitForLoadState('networkidle', 1250).catch(() => {});
    signal.throwIfAborted();
  }
  return true;
}
