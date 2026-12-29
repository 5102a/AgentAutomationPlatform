import { resolveLanePresetAcrossProviders } from '../shared/header-profiles.mjs';

export const laneHeadersEnv = 'STAGEHAND_AAP_LANE_HEADERS';
export const maxLaneHeadersBytes = 4096;
export const maxLaneUrlPrefixesBytes = 8192;
const headerName = /^[!#$%&'*+.^_`|~0-9a-z-]{1,128}$/i;
const headerValue = /^[ -~]{0,1024}$/;
const reserved = /^(?:accept|authorization|connection|content-length|cookie2?|date|dnt|expect|host|keep-alive|origin|referer|te|trailer|transfer-encoding|upgrade|via|set-cookie|user-agent|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token|x-http-method-override|x-http-method|x-method-override|__proto__|constructor|prototype)$|^(?:access-control-request-|proxy-|sec-)/i;

function isRecord(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

export function normalizeLaneHeaders(value) {
  if (!isRecord(value)) throw new Error('Lane headers must be a non-empty object of HTTP header names and string values.');
  const entries = new Map();
  for (const [name, header] of Object.entries(value)) {
    const normalized = name.toLowerCase();
    if (!headerName.test(name) || name.trim() !== name || reserved.test(name) || typeof header !== 'string'
        || !headerValue.test(header) || header.trim() !== header || entries.has(normalized)) {
      throw new Error('Lane headers contain an invalid, reserved or duplicate header name or value.');
    }
    entries.set(normalized, header);
  }
  const headers = Object.fromEntries([...entries.keys()].sort().map(name => [name, entries.get(name)]));
  if (!entries.size || Buffer.byteLength(JSON.stringify(headers)) > maxLaneHeadersBytes) {
    throw new Error('Lane headers must be non-empty and fit within 4096 bytes.');
  }
  return Object.freeze(headers);
}

export function normalizeLaneUrlPrefixes(value) {
  const invalid = () => new Error('Lane URL prefixes must be 1–16 absolute HTTP(S) URLs without credentials, queries or fragments.');
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) throw invalid();
  const prefixes = value.map(prefix => {
    if (typeof prefix !== 'string' || !/^https?:\/\//i.test(prefix) || /[\s\\?#@\x00-\x1f\x7f]/.test(prefix)) throw invalid();
    const url = URL.parse(prefix);
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname || url.username || url.password
        || url.search || url.hash) throw invalid();
    const host = url.hostname;
    const isIpv6 = host.startsWith('[') && host.endsWith(']');
    if (!isIpv6 && (!/^[a-z0-9.-]+$/i.test(host) || host.startsWith('.') || host.endsWith('.') || host.includes('..') || host.includes('*'))) {
      throw invalid();
    }
    return url.href;
  });
  const sorted = [...new Set(prefixes)].sort();
  if (Buffer.byteLength(JSON.stringify(sorted)) > maxLaneUrlPrefixesBytes) throw invalid();
  return sorted;
}

export function resolveLaneHeaders(presets, { lanePreset, laneHeaders, laneUrlPrefixes }) {
  if (lanePreset === undefined && laneHeaders === undefined && laneUrlPrefixes === undefined) return {};
  let preset;
  let persistent;
  if (lanePreset !== undefined) {
    if (!isRecord(presets) || !Object.hasOwn(presets, lanePreset)) throw new Error('The requested lane preset is unavailable.');
    preset = presets[lanePreset];
    if (!isRecord(preset) || (preset.provider !== undefined && (typeof preset.provider !== 'string'
        || !preset.provider || preset.provider.length > 100 || preset.provider.trim() !== preset.provider))
        || Object.keys(preset).some(key => !['provider', 'headers', 'urlPrefixes'].includes(key))) {
      throw new Error('The selected lane preset must contain headers and may specify a provider and URL prefixes.');
    }
    persistent = normalizeLaneHeaders(preset.headers);
  }
  const temporary = laneHeaders === undefined ? undefined : normalizeLaneHeaders(laneHeaders);
  const scope = laneUrlPrefixes !== undefined ? laneUrlPrefixes : preset?.urlPrefixes;
  if (scope !== undefined && !persistent && !temporary) throw new Error('Lane URL prefixes require lane headers.');
  return {
    provider: preset?.provider,
    headers: persistent && temporary ? normalizeLaneHeaders({ ...persistent, ...temporary }) : persistent ?? temporary,
    ...(scope !== undefined && { urlPrefixes: normalizeLaneUrlPrefixes(scope) }),
  };
}

export async function resolveLaneHeadersWithProfiles({
  configFile,
  browserProviders = [],
  legacyLanePresets,
  lanePreset,
  laneHeaders,
  laneUrlPrefixes,
  provider,
  preferredProvider,
} = {}) {
  if (lanePreset === undefined && laneHeaders === undefined && laneUrlPrefixes === undefined) return {};
  if (lanePreset !== undefined && configFile) {
    const matched = await resolveLanePresetAcrossProviders({
      configFile,
      browserProviders,
      legacyLanePresets,
      lanePreset,
      provider,
      preferredProvider,
    });
    if (matched?.source === 'header-profile') {
      const persistent = normalizeLaneHeaders(matched.headers);
      const temporary = laneHeaders === undefined ? undefined : normalizeLaneHeaders(laneHeaders);
      const merged = temporary ? normalizeLaneHeaders({ ...persistent, ...temporary }) : persistent;
      const scope = laneUrlPrefixes !== undefined ? normalizeLaneUrlPrefixes(laneUrlPrefixes) : undefined;
      return {
        provider: matched.provider,
        lanePreset: matched.profileName,
        headers: merged,
        ...(scope !== undefined && { urlPrefixes: scope }),
        ...(matched.skippedReserved?.length ? { skippedReserved: matched.skippedReserved } : {}),
      };
    }
    if (matched?.source === 'legacy-local-json') {
      const resolved = resolveLaneHeaders(legacyLanePresets, { lanePreset, laneHeaders, laneUrlPrefixes });
      return { ...resolved, lanePreset };
    }
    throw new Error('The requested lane preset is unavailable.');
  }
  const resolved = resolveLaneHeaders(legacyLanePresets, { lanePreset, laneHeaders, laneUrlPrefixes });
  return lanePreset !== undefined ? { ...resolved, lanePreset } : resolved;
}

export function takeLaneHeadersFromEnv() {
  const value = process.env[laneHeadersEnv];
  delete process.env[laneHeadersEnv];
  if (value === undefined) return undefined;
  try {
    return normalizeLaneHeaders(JSON.parse(value));
  } catch {
    throw new Error('Invalid browser task lane headers.');
  }
}
