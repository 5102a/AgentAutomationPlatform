/**
 * 显式附着用户已打开浏览器 Tab（Attach Existing Tab）的纯逻辑归一化、可附着性判定与目标解析工具。
 * 零第三方依赖，供 stagehand-native-host、server.mjs 与 direct-tools.mjs 共享。
 */

const ALLOWED_ATTACH_TAB_KEYS = new Set([
  'tabId',
  'active',
  'url',
  'urlContains',
  'titleContains',
  'windowId',
]);

const CHROME_WEB_STORE_RE = /^https:\/\/(?:chrome\.google\.com\/webstore(?:\/|$)|chromewebstore\.google\.com(?:\/|$))/i;

export function classifyTabAttachability(tab) {
  const tabId = tab?.tabId ?? tab?.id;
  if (!Number.isInteger(tabId) || tabId < 0) {
    return { attachable: false, reason: 'invalid_tab_id' };
  }
  const rawUrl = String(tab?.url || tab?.pendingUrl || '').trim();
  if (!rawUrl) {
    return { attachable: false, reason: 'empty_url' };
  }
  if (!/^https?:\/\//i.test(rawUrl)) {
    return { attachable: false, reason: 'non_http_url' };
  }
  if (CHROME_WEB_STORE_RE.test(rawUrl)) {
    return { attachable: false, reason: 'chrome_web_store_restricted' };
  }
  return { attachable: true, reason: null };
}

export function normalizeAttachTab(raw) {
  if (raw === undefined || raw === null || raw === false) return null;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw Object.assign(
        new Error('INVALID_ATTACH_TAB: attachTab numeric shorthand must be a non-negative integer tabId.'),
        { code: 'INVALID_ATTACH_TAB' },
      );
    }
    return { tabId: raw };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === 'active') return { active: true };
    throw Object.assign(
      new Error('INVALID_ATTACH_TAB: attachTab string shorthand only supports "active". Pass a numeric tabId or selector object.'),
      { code: 'INVALID_ATTACH_TAB' },
    );
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(
      new Error('INVALID_ATTACH_TAB: attachTab must be a tabId integer, "active", or a selector object ({ tabId?, active?, url?, urlContains?, titleContains?, windowId? }).'),
      { code: 'INVALID_ATTACH_TAB' },
    );
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_ATTACH_TAB_KEYS.has(key)) {
      throw Object.assign(
        new Error(`INVALID_ATTACH_TAB: Unsupported attachTab property "${key}".`),
        { code: 'INVALID_ATTACH_TAB' },
      );
    }
  }
  const out = {};
  if (raw.tabId !== undefined) {
    if (typeof raw.tabId !== 'number' || !Number.isSafeInteger(raw.tabId) || raw.tabId < 0) {
      throw Object.assign(new Error('INVALID_ATTACH_TAB: attachTab.tabId must be a non-negative integer.'), { code: 'INVALID_ATTACH_TAB' });
    }
    out.tabId = raw.tabId;
  }
  if (raw.windowId !== undefined) {
    if (typeof raw.windowId !== 'number' || !Number.isSafeInteger(raw.windowId) || raw.windowId < 0) {
      throw Object.assign(new Error('INVALID_ATTACH_TAB: attachTab.windowId must be a non-negative integer.'), { code: 'INVALID_ATTACH_TAB' });
    }
    out.windowId = raw.windowId;
  }
  if (raw.active !== undefined) {
    if (typeof raw.active !== 'boolean') {
      throw Object.assign(new Error('INVALID_ATTACH_TAB: attachTab.active must be a boolean.'), { code: 'INVALID_ATTACH_TAB' });
    }
    if (raw.active) out.active = true;
  }
  if (raw.url !== undefined) {
    if (typeof raw.url !== 'string' || !raw.url.trim() || raw.url.trim().length > 2048) {
      throw Object.assign(new Error('INVALID_ATTACH_TAB: attachTab.url must be a non-empty string (<= 2048 chars).'), { code: 'INVALID_ATTACH_TAB' });
    }
    out.url = raw.url.trim();
  }
  if (raw.urlContains !== undefined) {
    if (typeof raw.urlContains !== 'string' || !raw.urlContains.trim() || raw.urlContains.trim().length > 512) {
      throw Object.assign(new Error('INVALID_ATTACH_TAB: attachTab.urlContains must be a non-empty string (<= 512 chars).'), { code: 'INVALID_ATTACH_TAB' });
    }
    out.urlContains = raw.urlContains.trim();
  }
  if (raw.titleContains !== undefined) {
    if (typeof raw.titleContains !== 'string' || !raw.titleContains.trim() || raw.titleContains.trim().length > 256) {
      throw Object.assign(new Error('INVALID_ATTACH_TAB: attachTab.titleContains must be a non-empty string (<= 256 chars).'), { code: 'INVALID_ATTACH_TAB' });
    }
    out.titleContains = raw.titleContains.trim();
  }
  if (out.tabId === undefined && out.active !== true && !out.url && !out.urlContains && !out.titleContains) {
    throw Object.assign(
      new Error('INVALID_ATTACH_TAB: attachTab must specify at least one selector (tabId, active: true, url, urlContains, or titleContains).'),
      { code: 'INVALID_ATTACH_TAB' },
    );
  }
  return out;
}

function normalizeUrlForExactMatch(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.origin}${pathname}${u.search}${u.hash}`;
  } catch {
    return String(rawUrl || '').trim();
  }
}

function formatTabBrief(tab) {
  const parts = [];
  if (tab.provider) parts.push(`provider=${tab.provider}`);
  parts.push(`tabId=${tab.tabId}`);
  if (tab.active) parts.push('active');
  if (tab.groupTitle) parts.push(`group="${tab.groupTitle}"`);
  if (tab.title) parts.push(`title="${String(tab.title).slice(0, 60)}"`);
  parts.push(`url=${String(tab.url || '').slice(0, 140)}`);
  return parts.join(' ');
}

function summarizeCandidates(list, limit = 10) {
  return list.slice(0, limit).map(t => ({
    ...(t.provider ? { provider: t.provider } : {}),
    tabId: t.tabId,
    windowId: t.windowId,
    active: Boolean(t.active),
    title: String(t.title || ''),
    url: String(t.url || ''),
    ...(t.groupTitle ? { groupTitle: t.groupTitle } : {}),
    attachable: Boolean(t.attachable),
    ...(t.unattachableReason ? { unattachableReason: t.unattachableReason } : {}),
  }));
}

export function selectMatchingBrowserTabs(rawTabs, rawSelector) {
  const selector = normalizeAttachTab(rawSelector);
  if (!selector) return { ok: false, code: 'INVALID_ATTACH_TAB', message: 'attachTab selector is empty.' };
  const tabs = Array.isArray(rawTabs) ? rawTabs : [];

  if (selector.tabId !== undefined) {
    const exactMatches = tabs.filter(t => t.tabId === selector.tabId
      && (selector.windowId === undefined || t.windowId === selector.windowId));
    if (exactMatches.length === 0) {
      const available = tabs.filter(t => !t.inAapGroup && t.attachable && !t.attachedByAap && !t.debuggerAttached);
      const hint = available.length > 0
        ? ` Available attachable tabs: ${available.slice(0, 5).map(formatTabBrief).join('; ')}`
        : ' No attachable HTTP(S) tabs are currently open.';
      return {
        ok: false,
        code: 'ATTACH_TAB_NOT_FOUND',
        message: `ATTACH_TAB_NOT_FOUND: Tab ${selector.tabId} does not exist in the selected Chrome profile(s).${hint}`,
        candidates: summarizeCandidates(available),
      };
    }
    if (exactMatches.length > 1) {
      return {
        ok: false,
        code: 'ATTACH_TAB_AMBIGUOUS',
        message: `ATTACH_TAB_AMBIGUOUS: Tab ID ${selector.tabId} exists in multiple online Chrome profiles (${exactMatches.map(formatTabBrief).join('; ')}). Pass provider explicitly.`,
        candidates: summarizeCandidates(exactMatches),
      };
    }
    const target = exactMatches[0];
    if (target.attachedByAap) {
      return {
        ok: false,
        code: 'ATTACH_TAB_BUSY',
        message: `ATTACH_TAB_BUSY: Tab ${target.tabId} is already attached by another active AAP task.`,
      };
    }
    if (target.debuggerAttached) {
      return {
        ok: false,
        code: 'ATTACH_TAB_BUSY',
        message: `ATTACH_TAB_BUSY: Tab ${target.tabId} already has an active debugger (e.g. Chrome DevTools). Close DevTools on that tab and retry.`,
      };
    }
    if (!target.attachable) {
      return {
        ok: false,
        code: 'ATTACH_TAB_UNSUPPORTED',
        message: `ATTACH_TAB_UNSUPPORTED: Tab ${target.tabId} (${target.url || 'unknown URL'}) cannot be attached (${target.unattachableReason || 'restricted'}). Only standard HTTP(S) pages can be attached.`,
      };
    }
    return { ok: true, tab: target };
  }

  let pool = tabs.filter(t => !t.inAapGroup && !t.attachedByAap);
  if (selector.windowId !== undefined) {
    pool = pool.filter(t => t.windowId === selector.windowId);
  }
  if (selector.active === true) {
    pool = pool.filter(t => t.active === true);
    const focused = pool.filter(t => t.inFocusedWindow === true);
    if (focused.length > 0) pool = focused;
  }
  if (selector.url) {
    const wantedExact = normalizeUrlForExactMatch(selector.url);
    pool = pool.filter(t => t.url === selector.url || normalizeUrlForExactMatch(t.url) === wantedExact);
  }
  if (selector.urlContains) {
    const needle = selector.urlContains.toLowerCase();
    pool = pool.filter(t => String(t.url || '').toLowerCase().includes(needle));
  }
  if (selector.titleContains) {
    const needle = selector.titleContains.toLowerCase();
    pool = pool.filter(t => String(t.title || '').toLowerCase().includes(needle));
  }

  if (pool.length === 0) {
    const available = tabs.filter(t => !t.inAapGroup && t.attachable && !t.attachedByAap && !t.debuggerAttached);
    const hint = available.length > 0
      ? ` Available attachable tabs: ${available.slice(0, 5).map(formatTabBrief).join('; ')}`
      : ' No attachable HTTP(S) tabs are currently open.';
    return {
      ok: false,
      code: 'ATTACH_TAB_NOT_FOUND',
      message: `ATTACH_TAB_NOT_FOUND: No open browser tab matched ${JSON.stringify(selector)}.${hint}`,
      candidates: summarizeCandidates(available),
    };
  }

  const ready = pool.filter(t => t.attachable && !t.debuggerAttached && !t.attachedByAap);
  if (ready.length === 0) {
    if (pool.every(t => t.debuggerAttached || t.attachedByAap)) {
      return {
        ok: false,
        code: 'ATTACH_TAB_BUSY',
        message: `ATTACH_TAB_BUSY: Matched tab(s) already have an active debugger or AAP task (${pool.map(formatTabBrief).join('; ')}). Close DevTools on the target tab and retry.`,
        candidates: summarizeCandidates(pool),
      };
    }
    return {
      ok: false,
      code: 'ATTACH_TAB_UNSUPPORTED',
      message: `ATTACH_TAB_UNSUPPORTED: Matched tab(s) cannot be attached (${pool.map(t => `${formatTabBrief(t)} [${t.unattachableReason || 'restricted'}]`).join('; ')}). Switch to or select a standard HTTP(S) tab.`,
      candidates: summarizeCandidates(pool),
    };
  }

  if (ready.length > 1) {
    return {
      ok: false,
      code: 'ATTACH_TAB_AMBIGUOUS',
      message: `ATTACH_TAB_AMBIGUOUS: ${ready.length} open tabs matched ${JSON.stringify(selector)}: ${ready.slice(0, 6).map(formatTabBrief).join('; ')}. Specify exact attachTab.tabId (and provider if multiple profiles are open).`,
      candidates: summarizeCandidates(ready),
    };
  }

  return { ok: true, tab: ready[0] };
}

export function assertAttachTabStartUrlCompatible(liveUrl, startUrl, tabId) {
  if (!startUrl) return;
  let liveOrigin;
  let requestedOrigin;
  try {
    liveOrigin = new URL(liveUrl).origin;
    requestedOrigin = new URL(startUrl).origin;
  } catch {
    return;
  }
  if (liveOrigin !== requestedOrigin) {
    throw Object.assign(
      new Error(
        `ATTACH_TAB_URL_MISMATCH: Attached tab ${tabId ?? ''} is currently at "${liveUrl}" (origin ${liveOrigin}), which differs from startUrl "${startUrl}" (origin ${requestedOrigin}). Omit startUrl to operate on this tab in-place without reloading, or select the intended tab.`,
      ),
      { code: 'ATTACH_TAB_URL_MISMATCH', liveUrl, startUrl },
    );
  }
}

export async function resolveAttachTabTarget({
  attachTab,
  provider,
  startUrl,
  providers = [],
  listTabsForProvider,
  probeProvider,
  signal,
}) {
  const selector = normalizeAttachTab(attachTab);
  if (!selector) return null;

  const nativeProviders = (Array.isArray(providers) ? providers : [])
    .filter(item => item && item.enabled !== false && item.transport === 'stagehand-native' && (item.explicitOnly !== true || item.name === provider));

  let candidates;
  if (provider) {
    const matched = nativeProviders.find(item => item.name === provider);
    if (!matched) {
      throw Object.assign(
        new Error(`PROFILE_UNAVAILABLE: Paired Chrome profile "${provider}" is not configured or not enabled.`),
        { code: 'PROFILE_UNAVAILABLE' },
      );
    }
    candidates = [matched];
  } else {
    candidates = [...nativeProviders].sort((a, b) => Number(b.default === true) - Number(a.default === true));
  }

  if (candidates.length === 0) {
    throw Object.assign(
      new Error('PROFILE_UNAVAILABLE: No paired stagehand-native Chrome profile is configured.'),
      { code: 'PROFILE_UNAVAILABLE' },
    );
  }

  const onlineCandidates = [];
  if (typeof probeProvider === 'function') {
    const checks = await Promise.all(candidates.map(async item => ({
      item,
      reachable: await probeProvider(item).catch(() => false),
    })));
    for (const c of checks) {
      if (c.reachable) onlineCandidates.push(c.item);
    }
  } else {
    onlineCandidates.push(...candidates);
  }

  if (onlineCandidates.length === 0) {
    throw Object.assign(
      new Error(provider
        ? `PROFILE_UNAVAILABLE: Paired Chrome profile "${provider}" is currently offline. Open that Chrome profile and retry.`
        : 'PROFILE_UNAVAILABLE: No paired Chrome profile is currently online. Open a paired Chrome profile and retry.'),
      { code: 'PROFILE_UNAVAILABLE' },
    );
  }

  const allTabs = [];
  const providerMap = new Map();
  let runtimeUnavailableError = null;
  const listed = await Promise.allSettled(onlineCandidates.map(async item => {
    providerMap.set(item.name, item);
    const res = await listTabsForProvider(item, { signal });
    const tabs = Array.isArray(res?.tabs) ? res.tabs : [];
    return tabs.map(t => ({ ...t, provider: item.name }));
  }));

  for (const outcome of listed) {
    if (outcome.status === 'fulfilled') {
      allTabs.push(...outcome.value);
    } else if (outcome.reason?.code === 'ATTACH_TAB_RUNTIME_UNAVAILABLE' && !runtimeUnavailableError) {
      runtimeUnavailableError = outcome.reason;
    }
  }

  if (allTabs.length === 0 && runtimeUnavailableError) {
    throw runtimeUnavailableError;
  }

  const picked = selectMatchingBrowserTabs(allTabs, selector);
  if (!picked.ok) {
    throw Object.assign(new Error(picked.message), {
      code: picked.code,
      ...(picked.candidates ? { candidates: picked.candidates } : {}),
    });
  }

  const tab = picked.tab;
  const selected = providerMap.get(tab.provider) ?? onlineCandidates[0];
  assertAttachTabStartUrlCompatible(tab.url, startUrl, tab.tabId);

  return {
    selected,
    tab,
    attachTab: { tabId: tab.tabId },
    liveUrl: tab.url,
  };
}
