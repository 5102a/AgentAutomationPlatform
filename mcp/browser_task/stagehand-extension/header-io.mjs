const FORBIDDEN_HEADERS = new Set([
  'host', 'content-length', 'connection', 'keep-alive', 'transfer-encoding',
  'upgrade', 'te', 'trailer', 'via', 'expect', 'date', '__proto__', 'constructor', 'prototype',
]);
const SENSITIVE_HEADER_RE = /^(?:authorization|cookie2?|set-cookie|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token|proxy-authorization)$/i;
const MCP_RESERVED_RE = /^(?:accept|authorization|connection|content-length|cookie2?|date|dnt|expect|host|keep-alive|origin|referer|te|trailer|transfer-encoding|upgrade|via|set-cookie|user-agent|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token|x-http-method-override|x-http-method|x-method-override|__proto__|constructor|prototype)$|^(?:access-control-request-|proxy-|sec-)/i;
const CURL_NOISE_RE = /^(?:host|content-length|connection|keep-alive|transfer-encoding|upgrade|te|trailer|via|expect|date|accept|accept-encoding|accept-language|user-agent|origin|referer|cookie2?|cache-control|pragma|priority|dnt|upgrade-insecure-requests|content-type)$|^(?:sec-|proxy-|access-control-request-)/i;
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9a-z-]{1,128}$/i;
const HEADER_VALUE_RE = /^[ -~]{0,1024}$/;

export function validateHeaderName(rawName) {
  const name = String(rawName || '').trim();
  const lower = name.toLowerCase();
  if (!name) return { level: 'empty', lower: '' };
  if (!HEADER_NAME_RE.test(name) || FORBIDDEN_HEADERS.has(lower)) {
    return { level: 'err', lower, text: `禁止修改底层协议头 "${lower || name}"` };
  }
  if (SENSITIVE_HEADER_RE.test(lower) || MCP_RESERVED_RE.test(lower)) {
    return { level: 'warn', lower, text: '敏感/保留头：仅本地普通 Tab 生效，MCP 与导出默认脱敏' };
  }
  return { level: 'ok', lower };
}

function* headerLines(input, format) {
  if (format === 'kv') {
    for (const line of input.split(/\r\n?|\n/)) {
      if (!/^\s*[a-z][\w+.-]*:\/\//i.test(line)) yield line;
    }
    return;
  }
  // Consume entire shell arguments so quoted bodies cannot supply extra -H flags.
  const command = input.replace(/(?:\\|\^)\r?\n/g, ' ');
  const part = /\^"([\s\S]*?)\^"|\$'((?:\\.|[^'\\])*)'|'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)|[^\s'"\\^$;|&]+|[$^]/gy;
  let header = false;
  while (part.lastIndex < command.length) {
    const start = part.lastIndex;
    let word = '';
    while (part.lastIndex < command.length && !/\s/.test(command[part.lastIndex])) {
      const m = part.exec(command);
      if (!m) return;
      if (m[2] !== undefined) word += m[2].replace(/\\(['"\\nrt])/g, (_, c) => ({ n: '\n', r: '\r', t: '\t' }[c] ?? c));
      else if (m[4] !== undefined) word += m[4].replace(/\\(["\\$\x60])/g, '$1');
      else word += m[1] ?? m[3] ?? m[5] ?? m[0];
    }
    const raw = command.slice(start, part.lastIndex);
    if (header) {
      yield word;
      header = false;
    } else if (raw === '-H' || raw === '--header') header = true;
    else if (/^(?:-H|--header)=/.test(raw)) yield word.slice(word.indexOf('=') + 1);
    else if (raw === '--' || raw.startsWith('#')) return;
    while (part.lastIndex < command.length && /\s/.test(command[part.lastIndex])) part.lastIndex++;
  }
}

function lineFormat(text) {
  const colon = text.indexOf(':');
  return colon > 0 && HEADER_NAME_RE.test(text.slice(0, colon).trim()) ? 'kv' : 'curl';
}

export function parseCurlHeaders(input) {
  const text = String(input ?? '').trim();
  return parseLines(text, lineFormat(text));
}

export function isMaskedHeader(h) {
  return h.value === '<REDACTED>' && SENSITIVE_HEADER_RE.test(h.name);
}

export function shouldActivateNewProfile(input, selected) {
  return !input.profiles && !selected.some(h => SENSITIVE_HEADER_RE.test(h.name));
}

function parseLines(text, format) {
  const map = new Map();
  for (const raw of headerLines(text, format)) {
    const colon = raw.indexOf(':');
    if (colon <= 0) continue;
    const name = raw.slice(0, colon).trim();
    const value = raw.slice(colon + 1).trim();
    const chk = validateHeaderName(name);
    if (!HEADER_NAME_RE.test(name) || !HEADER_VALUE_RE.test(value)) continue;
    const forbidden = chk.level === 'err';
    const isNoise = forbidden || CURL_NOISE_RE.test(chk.lower);
    map.set(chk.lower, {
      name,
      lower: chk.lower,
      value,
      forbidden,
      isNoise,
      recommended: !isNoise,
      enabled: true,
    });
  }
  return [...map.values()];
}

export { HEADER_VALUE_RE, SENSITIVE_HEADER_RE };

function jsonHeaders(headers) {
  if (!headers || typeof headers !== 'object') throw new Error('缺少有效的 headers');
  const list = Array.isArray(headers) ? headers : Object.entries(headers).map(([name, value]) => ({ name, value }));
  if (list.length > 64) throw new Error('每个 Profile 最多支持 64 条请求头');
  return list.map(item => {
    const name = typeof item?.name === 'string' ? item.name.trim() : '';
    const check = validateHeaderName(name);
    if (!name || check.level === 'err' || !['string', 'number', 'boolean'].includes(typeof item.value)
        || !HEADER_VALUE_RE.test(String(item.value))) throw new Error('JSON 中的请求头名称或值无效');
    return { name, lower: check.lower, value: String(item.value).trim(), enabled: item.enabled !== false };
  });
}

export function parseHeaderInput(input) {
  const text = typeof input === 'string' ? input.trim() : input;
  if (typeof text === 'string' && !text.startsWith('{') && !text.startsWith('[')) {
    const format = lineFormat(text);
    const headers = parseLines(text, format);
    if (!headers.length) throw new Error('未识别到请求头，请检查输入格式');
    return { format, headers };
  }

  let raw = text;
  if (typeof text === 'string') {
    try { raw = JSON.parse(text); } catch { throw new Error('JSON 格式错误，请检查引号和逗号'); }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('请提供 JSON 对象');
  let profiles;
  let activeProfile = null;
  if (Array.isArray(raw.profiles)) {
    profiles = raw.profiles;
    if (typeof raw.activeProfile === 'string') activeProfile = raw.activeProfile.trim();
  } else if (typeof raw.name === 'string' && raw.headers && typeof raw.headers === 'object') {
    profiles = [raw];
    activeProfile = raw.name.trim();
  } else if (Object.hasOwn(raw, 'lanePresets') || Object.values(raw).some(value => value && typeof value === 'object')) {
    const dict = Object.hasOwn(raw, 'lanePresets') ? raw.lanePresets : raw;
    if (!dict || typeof dict !== 'object' || Array.isArray(dict)) throw new Error('lanePresets 格式错误');
    profiles = Object.entries(dict).map(([name, item]) => ({ name, headers: item?.headers }));
  } else {
    if (!Object.keys(raw).length || Object.hasOwn(raw, 'profiles') || raw.schema === 'aap.header-profiles') {
      throw new Error('未找到有效的 Header 配置');
    }
    return { format: 'json', headers: jsonHeaders(raw) };
  }
  if (!profiles.length || profiles.length > 64) throw new Error('请导入 1 至 64 个 Profile');
  const names = new Set();
  const parsed = profiles.map(p => {
    const name = typeof p?.name === 'string' ? p.name.trim() : '';
    if (!name || name.length > 120 || names.has(name.toLowerCase())) throw new Error('Profile 名称无效或重复');
    names.add(name.toLowerCase());
    return { name, headers: jsonHeaders(p.headers) };
  });
  return { format: 'json', profiles: parsed, activeProfile };
}

// JSON carries the profile names and switches. Text exports use the enabled entries of just one profile.
export function formatHeaderExport(data, format) {
  if (format === 'json') return JSON.stringify(data, null, 2);
  if (data.profiles.length !== 1) throw new Error('请选择一个 Profile');
  const lines = [];
  for (const h of data.profiles[0].headers) {
    if (h.enabled === false) continue;
    if (!HEADER_NAME_RE.test(h.name) || !HEADER_VALUE_RE.test(h.value)) throw new Error('请求头名称或值无效');
    const line = h.name + ': ' + h.value;
    lines.push(format === 'curl' ? "-H '" + line.replaceAll("'", "'\\''") + "'" : line);
  }
  return lines.join(format === 'curl' ? ' \\\n  ' : '\n');
}
