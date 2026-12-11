import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { atomicWriteJson, readVersionedJson } from './atomic-fs.mjs';

export const HEADER_PROFILES_SCHEMA = 'aap.header-profiles';
export const HEADER_PROFILES_VERSION = 1;
export const MAX_HEADER_PROFILES = 64;
export const MAX_HEADERS_PER_PROFILE = 64;
export const MAX_PROFILE_NAME_LEN = 120;
export const MAX_HEADER_NAME_LEN = 128;
export const MAX_HEADER_VALUE_LEN = 1024;
export const PROVIDER_NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9a-z-]{1,128}$/i;
const HEADER_VALUE_RE = /^[ -~]{0,1024}$/;

export const FORBIDDEN_PROTOCOL_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'via',
  'expect',
  'date',
  '__proto__',
  'constructor',
  'prototype',
]);

// 与 mcp/browser_task/lane-headers.mjs 保持一致的 MCP 安全保留头集合
export const MCP_RESERVED_HEADER_RE = /^(?:accept|authorization|connection|content-length|cookie2?|date|dnt|expect|host|keep-alive|origin|referer|te|trailer|transfer-encoding|upgrade|via|set-cookie|user-agent|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token|x-http-method-override|x-http-method|x-method-override|__proto__|constructor|prototype)$|^(?:access-control-request-|proxy-|sec-)/i;

export const SENSITIVE_HEADER_RE = /^(?:authorization|cookie2?|set-cookie|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token|proxy-authorization)$/i;

export const CURL_NOISE_HEADER_RE = /^(?:host|content-length|connection|keep-alive|transfer-encoding|upgrade|te|trailer|via|expect|date|accept|accept-encoding|accept-language|user-agent|origin|referer|cookie2?|cache-control|pragma|priority|dnt|upgrade-insecure-requests|content-type)$|^(?:sec-|proxy-|access-control-request-)/i;

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function makeId(prefix) {
  return `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

export function classifyHeaderName(rawName) {
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  const lower = name.toLowerCase();
  if (!name) {
    return { valid: false, forbidden: false, mcpReserved: false, sensitive: false, lower: '', reason: 'Header name must be non-empty.' };
  }
  if (name.length > MAX_HEADER_NAME_LEN || !HEADER_NAME_RE.test(name)) {
    return { valid: false, forbidden: false, mcpReserved: false, sensitive: false, lower, reason: `Invalid HTTP header name "${name}".` };
  }
  if (FORBIDDEN_PROTOCOL_HEADERS.has(lower)) {
    return { valid: false, forbidden: true, mcpReserved: true, sensitive: false, lower, reason: `Protocol header "${lower}" cannot be modified.` };
  }
  const sensitive = SENSITIVE_HEADER_RE.test(lower);
  const mcpReserved = MCP_RESERVED_HEADER_RE.test(lower);
  return { valid: true, forbidden: false, mcpReserved, sensitive, lower };
}

export function normalizeHeaderEntry(entry, { allowEmptyName = false } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('Header entry must be an object with name and value.');
  }
  const rawName = typeof entry.name === 'string' ? entry.name.trim() : '';
  const rawValue = entry.value === undefined || entry.value === null ? '' : String(entry.value).trim();
  if (!rawName) {
    if (allowEmptyName) {
      return {
        id: typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim().slice(0, 64) : makeId('hdr'),
        name: '',
        value: rawValue.slice(0, MAX_HEADER_VALUE_LEN),
        enabled: entry.enabled !== false,
      };
    }
    throw new Error('Header name cannot be empty.');
  }
  const info = classifyHeaderName(rawName);
  if (!info.valid) throw new Error(info.reason);
  if (rawValue.length > MAX_HEADER_VALUE_LEN || !HEADER_VALUE_RE.test(rawValue)) {
    throw new Error(`Header "${info.lower}" contains an invalid or oversized value.`);
  }
  return {
    id: typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim().slice(0, 64) : makeId('hdr'),
    name: rawName,
    value: rawValue,
    enabled: entry.enabled !== false,
  };
}

export function normalizeHeaderProfile(profile, { allowEmptyHeaders = true } = {}) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    throw new Error('Header profile must be an object.');
  }
  const name = typeof profile.name === 'string' ? profile.name.trim() : '';
  if (!name || name.length > MAX_PROFILE_NAME_LEN) {
    throw new Error(`Header profile name must be 1-${MAX_PROFILE_NAME_LEN} characters.`);
  }
  let rawHeaders = [];
  if (Array.isArray(profile.headers)) {
    rawHeaders = profile.headers;
  } else if (isPlainObject(profile.headers)) {
    rawHeaders = Object.entries(profile.headers).map(([k, v]) => ({
      name: k,
      value: String(v ?? ''),
      enabled: true,
    }));
  } else if (profile.headers !== undefined) {
    throw new Error(`Header profile "${name}" headers must be an array or key-value object.`);
  }
  if (rawHeaders.length > MAX_HEADERS_PER_PROFILE) {
    throw new Error(`Header profile "${name}" cannot exceed ${MAX_HEADERS_PER_PROFILE} headers.`);
  }
  const headers = [];
  for (const item of rawHeaders) {
    if (!item || typeof item !== 'object') continue;
    const itemName = typeof item.name === 'string' ? item.name.trim() : '';
    if (!itemName && allowEmptyHeaders) continue;
    headers.push(normalizeHeaderEntry(item));
  }
  return {
    id: typeof profile.id === 'string' && profile.id.trim() ? profile.id.trim().slice(0, 64) : makeId('prof'),
    name,
    headers,
    ...(typeof profile.updatedAt === 'string' && profile.updatedAt ? { updatedAt: profile.updatedAt } : {}),
  };
}

export function createEmptyHeaderStore(provider = '') {
  return {
    schema: HEADER_PROFILES_SCHEMA,
    schemaVersion: HEADER_PROFILES_VERSION,
    minReaderVersion: 1,
    version: HEADER_PROFILES_VERSION,
    ...(provider ? { provider } : {}),
    masterEnabled: true,
    activeProfileId: null,
    updatedAt: '',
    profiles: [],
  };
}

export function normalizeHeaderStore(input, { provider } = {}) {
  const base = createEmptyHeaderStore(provider || (typeof input?.provider === 'string' ? input.provider.trim() : ''));
  if (!input || typeof input !== 'object' || Array.isArray(input)) return base;
  const rawProfiles = Array.isArray(input.profiles) ? input.profiles : [];
  if (rawProfiles.length > MAX_HEADER_PROFILES) {
    throw new Error(`Cannot exceed ${MAX_HEADER_PROFILES} header profiles per Chrome profile.`);
  }
  const seenNames = new Set();
  const seenIds = new Set();
  const profiles = [];
  for (const raw of rawProfiles) {
    const prof = normalizeHeaderProfile(raw);
    const nameKey = prof.name.toLowerCase();
    if (seenNames.has(nameKey)) {
      throw new Error(`Duplicate header profile name "${prof.name}".`);
    }
    seenNames.add(nameKey);
    let id = prof.id;
    while (seenIds.has(id)) id = makeId('prof');
    seenIds.add(id);
    profiles.push({ ...prof, id });
  }
  let activeProfileId = null;
  if (typeof input.activeProfileId === 'string' && input.activeProfileId.trim()) {
    const matched = profiles.find(p => p.id === input.activeProfileId.trim());
    if (matched) activeProfileId = matched.id;
  } else if (typeof input.activeProfile === 'string' && input.activeProfile.trim()) {
    const key = input.activeProfile.trim().toLowerCase();
    const matched = profiles.find(p => p.name.toLowerCase() === key);
    if (matched) activeProfileId = matched.id;
  }
  return {
    ...base,
    masterEnabled: input.masterEnabled !== false,
    activeProfileId,
    updatedAt: typeof input.updatedAt === 'string' ? input.updatedAt : '',
    profiles,
  };
}

export function headerProfilesPath(configFile, provider) {
  if (!PROVIDER_NAME_RE.test(String(provider ?? ''))) {
    throw new Error('Invalid Chrome profile provider name.');
  }
  return path.join(path.dirname(configFile), `stagehand-native-${provider}.headers.json`);
}

export async function readProviderHeaderStore(configFile, provider) {
  const filePath = headerProfilesPath(configFile, provider);
  const res = await readVersionedJson(filePath, {
    maxSupportedVersion: HEADER_PROFILES_VERSION,
    quarantineOnCorrupt: false,
    fallbackLastGood: true,
  });
  if (!res.ok) {
    throw new Error(res.error || `Failed to read header profiles for "${provider}".`);
  }
  if (res.missing || !res.data) {
    return createEmptyHeaderStore(provider);
  }
  return normalizeHeaderStore(res.data, { provider });
}

export async function writeProviderHeaderStore(configFile, provider, store) {
  const filePath = headerProfilesPath(configFile, provider);
  const normalized = normalizeHeaderStore(store, { provider });
  const stamped = {
    ...normalized,
    provider,
    schema: HEADER_PROFILES_SCHEMA,
    schemaVersion: HEADER_PROFILES_VERSION,
    minReaderVersion: 1,
    version: HEADER_PROFILES_VERSION,
    updatedAt: new Date().toISOString(),
  };
  await atomicWriteJson(filePath, stamped, { backupLastGood: true, pretty: true });
  return stamped;
}

/**
 * 提取当前选中 Profile 中面向普通标签页的生效 Header 列表：
 * 仅由总开关（masterEnabled）+ 当前切到的 Profile（activeProfileId）+ 单条 Header 开关决定。
 */
export function getEffectiveManualHeaders(store) {
  if (!store || store.masterEnabled === false || !store.activeProfileId) return [];
  const profile = (store.profiles || []).find(p => p.id === store.activeProfileId);
  if (!profile) return [];
  const map = new Map();
  for (const h of profile.headers || []) {
    if (h.enabled === false) continue;
    const info = classifyHeaderName(h.name);
    if (!info.valid) continue;
    map.set(info.lower, { name: info.lower, value: String(h.value ?? '') });
  }
  return [...map.values()];
}

/**
 * 提取某 Profile 中面向 MCP 任务的生效 Header（自动遵守 MCP 安全保留头红线，返回跳过列表名称但不泄漏值）。
 */
export function extractMcpSafeHeadersFromProfile(profile) {
  const headers = {};
  const skippedReserved = [];
  for (const h of profile?.headers || []) {
    if (h.enabled === false) continue;
    const info = classifyHeaderName(h.name);
    if (!info.valid) continue;
    if (info.mcpReserved) {
      if (!skippedReserved.includes(info.lower)) skippedReserved.push(info.lower);
      continue;
    }
    headers[info.lower] = String(h.value ?? '');
  }
  return { headers, skippedReserved };
}

/**
 * 导出标准 JSON（aap.header-profiles v1，纯 Header 结构，不含内部 ID，可选脱敏敏感头）。
 */
export function exportHeaderProfilesJson(store, { scope = 'all', profileName, redactSensitive = true } = {}) {
  const normalized = normalizeHeaderStore(store);
  const activeProf = normalized.profiles.find(p => p.id === normalized.activeProfileId) || null;
  let list = normalized.profiles;
  if (scope === 'single') {
    if (profileName) {
      const key = String(profileName).trim().toLowerCase();
      const target = normalized.profiles.find(p => p.name.toLowerCase() === key);
      if (!target) throw new Error(`Header profile "${profileName}" not found.`);
      list = [target];
    } else if (activeProf) {
      list = [activeProf];
    } else {
      list = [];
    }
  }
  return {
    schema: HEADER_PROFILES_SCHEMA,
    version: HEADER_PROFILES_VERSION,
    activeProfile: scope === 'single' ? (list[0]?.name ?? null) : (activeProf?.name ?? null),
    profiles: list.map(prof => ({
      name: prof.name,
      headers: prof.headers.map(h => {
        const info = classifyHeaderName(h.name);
        const value = redactSensitive && info.sensitive && h.value ? '<REDACTED>' : h.value;
        return {
          name: h.name,
          value,
          enabled: h.enabled !== false,
        };
      }),
    })),
  };
}

/**
 * 解析导入 JSON（兼容标准 aap.header-profiles v1、单 Profile 对象、以及 local.json lanePresets 字典）。
 */
export function parseHeaderProfilesImport(input) {
  let raw = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch {
      throw new Error('Import payload is not valid JSON.');
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Import JSON root must be an object.');
  }

  let rawProfiles = [];
  let activeProfileName = null;

  if (Array.isArray(raw.profiles)) {
    rawProfiles = raw.profiles;
    if (typeof raw.activeProfile === 'string' && raw.activeProfile.trim()) {
      activeProfileName = raw.activeProfile.trim();
    }
  } else if (typeof raw.name === 'string' && raw.name.trim() && (Array.isArray(raw.headers) || isPlainObject(raw.headers))) {
    rawProfiles = [raw];
    activeProfileName = raw.name.trim();
  } else {
    const dict = isPlainObject(raw.lanePresets) ? raw.lanePresets : raw;
    for (const [presetName, cfg] of Object.entries(dict)) {
      if (!isPlainObject(cfg) || (!isPlainObject(cfg.headers) && !Array.isArray(cfg.headers))) continue;
      rawProfiles.push({
        name: presetName,
        enabled: cfg.enabled !== false,
        headers: cfg.headers,
      });
    }
  }

  if (rawProfiles.length === 0) {
    throw new Error('No valid header profiles found in import JSON.');
  }
  if (rawProfiles.length > MAX_HEADER_PROFILES) {
    throw new Error(`Import cannot exceed ${MAX_HEADER_PROFILES} header profiles.`);
  }

  const seenNames = new Set();
  const profiles = [];
  for (const item of rawProfiles) {
    const prof = normalizeHeaderProfile(item);
    const key = prof.name.toLowerCase();
    if (seenNames.has(key)) throw new Error(`Duplicate profile name "${prof.name}" in import JSON.`);
    seenNames.add(key);
    profiles.push(prof);
  }
  return { profiles, activeProfileName };
}

/**
 * 将解析后的导入数据合并或覆盖到目标 Chrome Profile 的 Store 中。
 */
export function applyHeaderProfilesImport(store, imported, { strategy = 'merge' } = {}) {
  const base = normalizeHeaderStore(store);
  const mode = strategy === 'replace' ? 'replace' : 'merge';
  const nextProfiles = mode === 'replace' ? [] : base.profiles.map(p => ({ ...p, headers: p.headers.map(h => ({ ...h })) }));
  let added = 0;
  let updated = 0;

  for (const incoming of imported.profiles) {
    const key = incoming.name.toLowerCase();
    const idx = nextProfiles.findIndex(p => p.name.toLowerCase() === key);
    if (idx >= 0) {
      nextProfiles[idx] = { ...incoming, id: nextProfiles[idx].id };
      updated += 1;
    } else {
      nextProfiles.push({ ...incoming });
      added += 1;
    }
  }

  if (nextProfiles.length > MAX_HEADER_PROFILES) {
    throw new Error(`Resulting store exceeds maximum of ${MAX_HEADER_PROFILES} header profiles.`);
  }

  let nextActiveId = mode === 'replace' ? null : base.activeProfileId;
  if (nextActiveId && !nextProfiles.some(p => p.id === nextActiveId)) {
    nextActiveId = null;
  }
  if (mode === 'replace' && imported.activeProfileName) {
    const found = nextProfiles.find(p => p.name.toLowerCase() === imported.activeProfileName.toLowerCase());
    if (found) nextActiveId = found.id;
  }

  const nextStore = normalizeHeaderStore({
    ...base,
    profiles: nextProfiles,
    activeProfileId: nextActiveId,
  }, { provider: base.provider });

  return { store: nextStore, added, updated, total: nextStore.profiles.length };
}

function unescapeDoubleQuoted(raw) {
  return raw.replace(/\\(["\\$`])/g, '$1');
}

function unescapeAnsiC(raw) {
  return raw.replace(/\\(['"\\nrt])/g, (_, ch) => {
    if (ch === 'n') return '\n';
    if (ch === 'r') return '\r';
    if (ch === 't') return '\t';
    return ch;
  });
}

/**
 * 解析 cURL 命令中的全部 -H / --header（兼容 Bash 单双引号、$'...'、\ 续行与 Windows ^ 转义）。
 * 仅提取 Header，不提取 URL / HTTP 方法等其他字段。
 */
export function parseCurlHeaders(curlText) {
  const normalized = String(curlText ?? '')
    .replace(/\\\r?\n/g, ' ')
    .replace(/\^\r?\n/g, ' ')
    .replace(/\^"/g, '"');
  const map = new Map();
  const re = /(?:^|[\s;|&])(?:-H|--header)(?:=|\s+)(?:\$'((?:\\.|[^'\\])*)'|'([^']*)'|"((?:\\.|[^"\\])*)"|([^\s'"]+))/g;
  let match;
  while ((match = re.exec(normalized)) !== null) {
    let raw = '';
    if (match[1] !== undefined) raw = unescapeAnsiC(match[1]);
    else if (match[2] !== undefined) raw = match[2];
    else if (match[3] !== undefined) raw = unescapeDoubleQuoted(match[3]);
    else if (match[4] !== undefined) raw = match[4];
    const colon = raw.indexOf(':');
    if (colon <= 0) continue;
    const name = raw.slice(0, colon).trim();
    const value = raw.slice(colon + 1).trim();
    const info = classifyHeaderName(name);
    if (!info.valid && !info.forbidden) continue;
    if (value.length > MAX_HEADER_VALUE_LEN || !HEADER_VALUE_RE.test(value)) continue;
    const isNoise = info.forbidden || CURL_NOISE_HEADER_RE.test(info.lower);
    map.set(info.lower, {
      name,
      lower: info.lower,
      value,
      forbidden: info.forbidden,
      sensitive: info.sensitive,
      mcpReserved: info.mcpReserved,
      isNoise,
      recommended: !info.forbidden && !isNoise,
    });
  }
  return [...map.values()];
}

function quoteSingleShell(str) {
  return `'${String(str).replaceAll("'", "'\\''")}'`;
}

/**
 * 将单个 Header Profile 导出为 cURL -H 参数片段（可选带 URL 拼成完整 curl 命令）。
 */
export function exportProfileAsCurl(profile, { url, includeDisabled = false, redactSensitive = false } = {}) {
  const items = [];
  for (const h of profile?.headers || []) {
    if (!includeDisabled && h.enabled === false) continue;
    const info = classifyHeaderName(h.name);
    if (!info.valid) continue;
    const value = redactSensitive && info.sensitive && h.value ? '<REDACTED>' : String(h.value ?? '');
    items.push(`-H ${quoteSingleShell(`${h.name}: ${value}`)}`);
  }
  if (items.length === 0) return '';
  if (typeof url === 'string' && /^https?:\/\//i.test(url.trim())) {
    return `curl ${quoteSingleShell(url.trim())} \\\n  ${items.join(' \\\n  ')}`;
  }
  return items.join(' \\\n  ');
}

/**
 * 为 MCP 工具与 aap_discover 生成脱敏后的只读摘要（敏感头值自动脱敏）。
 */
export function summarizeHeaderStoreForMcp(store, providerName) {
  const normalized = normalizeHeaderStore(store, { provider: providerName });
  const activeProf = normalized.profiles.find(p => p.id === normalized.activeProfileId) || null;
  return {
    provider: providerName || normalized.provider || '',
    masterEnabled: normalized.masterEnabled,
    activeProfile: activeProf ? activeProf.name : null,
    updatedAt: normalized.updatedAt || null,
    profileCount: normalized.profiles.length,
    profiles: normalized.profiles.map(p => ({
      name: p.name,
      activeForManualTabs: p.id === normalized.activeProfileId,
      headerCount: p.headers.length,
      enabledHeaderCount: p.headers.filter(h => h.enabled).length,
      headers: p.headers.map(h => {
        const info = classifyHeaderName(h.name);
        return {
          name: h.name,
          value: info.sensitive && h.value ? '<REDACTED>' : h.value,
          enabled: h.enabled,
          ...(info.sensitive ? { sensitive: true } : {}),
          ...(info.mcpReserved ? { manualOnly: true } : {}),
        };
      }),
    })),
  };
}

/**
 * 面向 MCP 任务执行时按 Chrome Profile (provider) 解析 lanePreset：
 * - 若显式指定 provider，只查该 provider 的 .headers.json（再兜底 local.json lanePresets）。
 * - 若未指定 provider，先查 preferredProvider，再扫描全部已启用 providers（唯一命中则自动路由，重名冲突明确报错），最后兜底 local.json lanePresets。
 */
export async function resolveLanePresetAcrossProviders({
  configFile,
  browserProviders = [],
  legacyLanePresets,
  lanePreset,
  provider,
  preferredProvider,
} = {}) {
  if (!lanePreset) return null;
  const targetKey = String(lanePreset).trim().toLowerCase();
  const enabledProviders = (browserProviders || []).filter(p => p && p.enabled !== false && PROVIDER_NAME_RE.test(String(p.name ?? '')));

  const matchInProvider = async provName => {
    const store = await readProviderHeaderStore(configFile, provName).catch(() => null);
    if (!store) return null;
    const found = store.profiles.find(p => p.name.toLowerCase() === targetKey);
    if (!found) return null;
    return { provider: provName, profile: found };
  };

  let matched = null;
  if (provider) {
    if (PROVIDER_NAME_RE.test(provider)) {
      matched = await matchInProvider(provider);
    }
  } else {
    const explicitOnly = new Set(enabledProviders.filter(item => item.explicitOnly === true).map(item => item.name));
    if (preferredProvider && PROVIDER_NAME_RE.test(preferredProvider) && !explicitOnly.has(preferredProvider)) {
      matched = await matchInProvider(preferredProvider);
    }
    if (!matched) {
      const hits = [];
      for (const item of enabledProviders) {
        if (explicitOnly.has(item.name)) continue;
        const hit = await matchInProvider(item.name);
        if (hit) hits.push(hit);
      }
      if (hits.length === 1) {
        matched = hits[0];
      } else if (hits.length > 1) {
        const names = hits.map(h => h.provider).join(', ');
        throw new Error(`Header profile "${lanePreset}" exists in multiple Chrome profiles (${names}). Specify provider to choose which Chrome profile to use.`);
      }
    }
  }

  if (matched) {
    const { headers, skippedReserved } = extractMcpSafeHeadersFromProfile(matched.profile);
    if (Object.keys(headers).length === 0) {
      const detail = skippedReserved.length > 0
        ? ` Only manual-only reserved headers (${skippedReserved.join(', ')}) were enabled.`
        : ' No enabled headers found.';
      throw new Error(`Header profile "${matched.profile.name}" has no MCP-eligible enabled headers.${detail}`);
    }
    return {
      source: 'header-profile',
      provider: matched.provider,
      profileName: matched.profile.name,
      headers,
      ...(skippedReserved.length > 0 ? { skippedReserved } : {}),
    };
  }

  // 向后兼容 local.json 中的静态 lanePresets
  if (isPlainObject(legacyLanePresets) && Object.hasOwn(legacyLanePresets, lanePreset)) {
    const preset = legacyLanePresets[lanePreset];
    if (!provider && enabledProviders.some(item => item.explicitOnly === true && item.name === preset?.provider)) {
      throw new Error(`Specify provider to use the window paired for header preset "${lanePreset}".`);
    }
    return { source: 'legacy-local-json', preset };
  }
  return null;
}
