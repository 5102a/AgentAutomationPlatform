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

export function formatPairedSnapshot(tree, full = false, links = undefined) {
  const enriched = enrichSnapshotLinks(tree, links);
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
