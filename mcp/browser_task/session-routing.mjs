export function isAllowedPageUrl(url) {
  const target = URL.parse(url);
  return Boolean(target && /^https?:$/.test(target.protocol) && !target.username && !target.password);
}

export function assertAllowedPage(url) {
  if (!isAllowedPageUrl(url)) throw new Error('Expected an HTTP(S) page without embedded credentials.');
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

export function selectSession(startUrl, session, name, providers) {
  if (session === 'isolated') return null;
  providers = providers.filter(provider => provider.enabled !== false && (provider.explicitOnly !== true || provider.name === name));
  assertAllowedPage(startUrl);
  const preferred = providers.filter(provider => name ? provider.name === name : provider.default === true);
  const candidates = preferred.length || name ? preferred : providers;
  if (candidates.length > 1) throw new Error('More than one browser provider available. Specify provider.');
  if (candidates.length === 1) return candidates[0];
  if (session === 'existing' || name) throw new Error('No registered browser provider available.');
  return null;
}

/**
 * 在候选 provider 里挑一个当前真的能连上的。
 *
 * 背景：此前只按配置挑 provider（默认项优先），谁掉线都不管。装了多个 Profile 的机器上，
 * 只要默认那个的 Chrome 窗口关了，所有任务都会以 AUTH_OR_PROFILE_REQUIRED 失败——
 * 而另一个 Profile 明明好好的。真实场景里这就是"整个浏览器能力突然不可用"。
 *
 * 规则：
 * - 显式点名 provider 时不回退。用户说了用哪个，连不上就该报错，不能偷偷换一个。
 * - 自动选择时按顺序探活，第一个活着的胜出；需要跨平台，因此探活方式是传入的。
 * - 全都探不通时返回首选候选，让上游报出原本该报的错（保留诊断信息，
 *   而不是把"全都离线"伪装成配置错误）。
 */
export async function selectReachableSession(startUrl, session, name, providers, probe) {
  const primary = selectSession(startUrl, session, name, providers);
  if (!primary || name || typeof probe !== 'function') return { session: primary, fellBackFrom: null };
  const enabled = providers.filter(provider => provider.enabled !== false && provider.explicitOnly !== true);
  // 保留常规 Provider 的回退顺序，配对当前窗口只在显式指定时使用。
  const ordered = [primary, ...enabled.filter(provider => provider.name !== primary.name)];
  for (const candidate of ordered) {
    if (await probe(candidate).catch(() => false)) {
      return {
        session: candidate,
        fellBackFrom: candidate.name === primary.name ? null : primary.name,
      };
    }
  }
  return { session: primary, fellBackFrom: null };
}
