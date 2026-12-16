function parseOriginEntry(entry) {
  const raw = String(entry ?? '').trim();
  if (!raw) return null;
  if (raw === '*') return { kind: 'wildcard-all' };
  // 支持 *.example.com / https://*.tenant.example.com 通配子域白名单（适配多租户与同域 SSO 跳转）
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

export function extractGoalOrigins(goal, maxOrigins = 6) {
  if (typeof goal !== 'string' || !goal) return [];
  const out = [];
  const seen = new Set();
  const re = /\bhttps?:\/\/[^\s"'<>)\],;]+/gi;
  let m;
  while ((m = re.exec(goal)) !== null) {
    const raw = m[0].replace(/[.,;:!?]+$/, '');
    try {
      const parsed = new URL(raw);
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !seen.has(parsed.origin)) {
        seen.add(parsed.origin);
        out.push(parsed.origin);
        if (out.length >= maxOrigins) break;
      }
    } catch {
      // ignore malformed URL fragments
    }
  }
  return out;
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

export function isDomainRestrictionEnabled(env = process.env) {
  const restrictFlag = String(env?.AAP_RESTRICT_DOMAINS ?? '').trim().toLowerCase();
  if (restrictFlag === '1' || restrictFlag === 'true') return true;
  const profile = String(env?.AAP_SECURITY_PROFILE ?? '').trim().toLowerCase();
  return profile === 'strict';
}

export function withUnrestrictedOrigins(selected, env = process.env) {
  if (!selected || typeof selected !== 'object') return selected;
  if (isDomainRestrictionEnabled(env) || selected.restrictOrigins === true) return selected;
  const origins = [...new Set([...(selected.origins ?? []), '*'])];
  return { ...selected, origins };
}

function collectAllowedOrigins(startOrigin, provider, extraOrigins = [], { unrestrictedDomains = false } = {}) {
  const list = [
    startOrigin,
    ...(provider?.origins ?? []),
    ...(provider?.allowedDomains ?? []),
    ...(provider?.authOrigins ?? []),
    ...extraOrigins,
  ];
  if (unrestrictedDomains && provider?.restrictOrigins !== true) {
    list.push('*');
  }
  // 同根域名自动放行（例如 app.example.com 重定向到 tenant.example.com / auth.example.com）；
  // 可通过 provider.allowSubdomains === false 关闭，跨根域 SSO 请配置 provider.authOrigins / allowedDomains。
  if (provider?.allowSubdomains !== false) {
    try {
      const startHost = new URL(startOrigin).hostname.toLowerCase();
      const parts = startHost.split('.');
      const isIp = /^\d+(?:\.\d+){3}$/.test(startHost) || startHost.includes(':');
      const commonSecondLevel = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac']);
      if (!isIp && parts.length >= 2) {
        const rootDomain = parts.length >= 3 && parts.at(-1).length === 2 && commonSecondLevel.has(parts.at(-2))
          ? parts.slice(-3).join('.')
          : parts.slice(-2).join('.');
        if (rootDomain.includes('.')) {
          list.push(`*.${rootDomain}`);
        }
      }
    } catch {
      // ignore
    }
  }
  return [...new Set(list.filter(Boolean))];
}

const AUTH_HOST_PATTERN = /^(?:accounts|passport|sso|login|signin|auth|oauth|idp)\./i;

export function isAuthRedirectUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    return AUTH_HOST_PATTERN.test(parsed.hostname) || /^\/(?:oauth|sso|login|signin|auth)\b/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * 带短 TTL 负缓存的 Provider 探活包装器：
 * 避免离线默认 Profile（如已关闭的 Chrome 窗口）在连续任务中被重复探活数百次。
 * 仅缓存 `false`（离线），并在超过 `negativeTtlMs` 或显式 `invalidate()` 后重新探活。
 */
export function createCachedProviderProbe(probe, { negativeTtlMs = 30_000, now = () => Date.now() } = {}) {
  const negativeCache = new Map();
  const cachedProbe = async candidate => {
    const key = candidate?.name ? `${candidate.name}::${candidate.profileDirectoryName ?? ''}` : null;
    if (key) {
      const expiresAt = negativeCache.get(key);
      if (expiresAt !== undefined && now() < expiresAt) return false;
    }
    const reachable = await probe(candidate).catch(() => false);
    if (key) {
      if (reachable) negativeCache.delete(key);
      else negativeCache.set(key, now() + negativeTtlMs);
    }
    return reachable;
  };
  cachedProbe.invalidate = name => {
    if (!name) {
      negativeCache.clear();
      return;
    }
    for (const key of negativeCache.keys()) {
      if (key.startsWith(`${name}::`)) negativeCache.delete(key);
    }
  };
  cachedProbe.clear = () => negativeCache.clear();
  return cachedProbe;
}

export function selectSession(startUrl, session, name, providers, extraOrigins = [], options = {}) {
  if (session === 'isolated') return null;
  const unrestrictedDomains = options?.unrestrictedDomains === true;
  providers = providers.filter(provider => provider.enabled !== false && (provider.explicitOnly !== true || provider.name === name));
  const origin = new URL(startUrl).origin;
  const registered = providers.filter(provider => name ? provider.name === name : isAllowedPageUrl(startUrl, provider.origins ?? []));
  let candidates = !registered.length && !name ? providers.filter(provider => provider.default === true) : registered;
  if (!candidates.length && !name && unrestrictedDomains && providers.length > 0) {
    candidates = [providers[0]];
  }
  if (candidates.length > 1) throw new Error('More than one browser provider matches this site. Specify provider.');
  if (candidates.length === 1) {
    return {
      ...candidates[0],
      origins: collectAllowedOrigins(origin, candidates[0], extraOrigins, { unrestrictedDomains }),
    };
  }
  if (session === 'existing' || name) throw new Error('No registered browser provider matches this site.');
  return null;
}

export async function selectReachableSession(startUrl, session, name, providers, extraOrigins, probe, options = {}) {
  const unrestrictedDomains = options?.unrestrictedDomains === true;
  const primary = selectSession(startUrl, session, name, providers, extraOrigins, options);
  if (!primary || name || typeof probe !== 'function') return { session: primary, fellBackFrom: null };
  const enabled = providers.filter(provider => provider.enabled !== false && provider.explicitOnly !== true);
  // 保留常规 Provider 的回退顺序，配对当前窗口只在显式指定时使用。
  const ordered = [primary, ...enabled.filter(provider => provider.name !== primary.name)];
  for (const candidate of ordered) {
    if (await probe(candidate).catch(() => false)) {
      return {
        session: {
          ...candidate,
          origins: collectAllowedOrigins(new URL(startUrl).origin, candidate, extraOrigins, { unrestrictedDomains }),
        },
        fellBackFrom: candidate.name === primary.name ? null : primary.name,
      };
    }
  }
  return { session: primary, fellBackFrom: null };
}

export function assertAllowedPage(url, origins) {
  if (!isAllowedPageUrl(url, origins)) {
    let actual = url;
    let validOrigin = '';
    try {
      const parsed = new URL(url);
      actual = parsed.origin;
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        validOrigin = parsed.origin;
      }
    } catch {}
    if (isAuthRedirectUrl(url)) {
      throw new Error(`AUTH_REDIRECT_REQUIRED: Browser redirected to authentication page (${actual}) outside registered site origins (${origins.slice(0, 6).join(', ')}). Sign in manually or add this origin to provider.authOrigins.`);
    }
    const err = new Error(`Browser went outside the site registered for this session (actual=${actual}, allowed=${origins.slice(0, 6).join(', ')}).`);
    if (validOrigin) {
      err.code = 'ORIGIN_OUTSIDE_SCOPE';
      err.targetOrigin = validOrigin;
    }
    throw err;
  }
}
