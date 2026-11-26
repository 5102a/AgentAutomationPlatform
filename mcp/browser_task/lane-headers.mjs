export const laneHeadersEnv = 'STAGEHAND_AAP_LANE_HEADERS';
export const maxLaneHeadersBytes = 4096;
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

export function resolveLaneHeaders(presets, { lanePreset, laneHeaders }) {
  if (lanePreset === undefined && laneHeaders === undefined) return {};
  let preset;
  let persistent;
  if (lanePreset !== undefined) {
    if (!isRecord(presets) || !Object.hasOwn(presets, lanePreset)) throw new Error('The requested lane preset is unavailable.');
    preset = presets[lanePreset];
    if (!isRecord(preset) || (preset.provider !== undefined && (typeof preset.provider !== 'string'
        || !preset.provider || preset.provider.length > 100 || preset.provider.trim() !== preset.provider))
        || Object.keys(preset).some(key => key !== 'provider' && key !== 'headers')) {
      throw new Error('The selected lane preset must contain headers and may specify a provider.');
    }
    persistent = normalizeLaneHeaders(preset.headers);
  }
  const temporary = laneHeaders === undefined ? undefined : normalizeLaneHeaders(laneHeaders);
  return {
    provider: preset?.provider,
    headers: persistent && temporary ? normalizeLaneHeaders({ ...persistent, ...temporary }) : persistent ?? temporary,
  };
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
