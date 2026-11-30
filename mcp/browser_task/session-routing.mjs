function parseOriginEntry(entry) {
  const raw = String(entry ?? '').trim();
  if (!raw) return null;
  if (raw === '*') return { kind: 'wildcard-all' };
  // 支持 *.feishu.cn / https://*.larkoffice.com 通配子域白名单（适配飞书/SSO 多租户跳转）
  const wildcard = /^(?:(https?):\/\/)?\*\.([a-z0-9.-]+)(?::(\d+))?$/i.exec(raw);
  if (wildcard) {
    return {
      kind: 'wildcard-host',
      protocol: wildcard[1] ? `${wildcard[1].toLowerCase()}:` : null,
      suffix: `.${wildcard[2].toLowerCase()}`,
      rootHost: wildcard[2].toLowerCase(),
      port: wildcard[3] ?? null,
    };
  }
  try {
    const u = new URL(raw.includes('://') ? raw : `https://${raw}`);
    return { kind: 'exact', origin: u.origin };
  } catch {
    return null;
  }
}

export function isAllowedPageUrl(url, origins) {
  let target;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if (origins.includes(target.origin)) return true;
  const host = target.hostname.toLowerCase();
  for (const entry of origins) {
    const rule = parseOriginEntry(entry);
    if (!rule) continue;
    if (rule.kind === 'wildcard-all') return true;
    if (rule.kind === 'exact' && rule.origin === target.origin) return true;
    if (rule.kind === 'wildcard-host') {
      if (rule.protocol && target.protocol !== rule.protocol) continue;
      if (rule.port && target.port !== rule.port) continue;
      if (host === rule.rootHost || host.endsWith(rule.suffix)) return true;
    }
  }
  return false;
}

function collectAllowedOrigins(startOrigin, provider, extraOrigins = []) {
  const list = [startOrigin, ...(provider?.origins ?? []), ...(provider?.allowedDomains ?? []), ...extraOrigins];
  // 同根域名自动放行（例如 ai.feishu.cn 重定向到 yikaikaitong.feishu.cn / accounts.feishu.cn）；
  // 常见飞书/Lark 双域租户重定向自动放行，避免正常登录态跳转被误判越界。
  try {
    const startHost = new URL(startOrigin).hostname.toLowerCase();
    const parts = startHost.split('.');
    if (parts.length >= 2) {
      const rootDomain = parts.slice(-2).join('.');
      if (rootDomain === 'feishu.cn' || rootDomain === 'larkoffice.com') {
        list.push('*.feishu.cn', '*.larkoffice.com');
      } else if (rootDomain === 'bytedance.net' || rootDomain === 'bytedance.com' || rootDomain === 'byted.org') {
        list.push(`*.${rootDomain}`);
      }
    }
  } catch {
    // ignore
  }
  return [...new Set(list.filter(Boolean))];
}

export function selectSession(startUrl, session, name, providers, extraOrigins = []) {
  if (session === 'isolated') return null;
  providers = providers.filter(provider => provider.enabled !== false);
  const origin = new URL(startUrl).origin;
  const registered = providers.filter(provider => name ? provider.name === name : isAllowedPageUrl(startUrl, provider.origins ?? []));
  const candidates = !registered.length && !name ? providers.filter(provider => provider.default === true) : registered;
  if (candidates.length > 1) throw new Error('More than one browser provider matches this site. Specify provider.');
  if (candidates.length === 1) {
    return { ...candidates[0], origins: collectAllowedOrigins(origin, candidates[0], extraOrigins) };
  }
  if (session === 'existing' || name) throw new Error('No registered browser provider matches this site.');
  return null;
}

export function assertAllowedPage(url, origins) {
  if (!isAllowedPageUrl(url, origins)) {
    let actual = url;
    try { actual = new URL(url).origin; } catch {}
    throw new Error(`Browser went outside the site registered for this session (actual=${actual}, allowed=${origins.slice(0, 6).join(', ')}).`);
  }
}
