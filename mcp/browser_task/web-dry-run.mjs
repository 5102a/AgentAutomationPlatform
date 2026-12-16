import { createHash } from 'node:crypto';
import { sanitizeReplayUrl } from '../shared/recipe-compiler.mjs';

export const DRY_RUN_INTERCEPT_STATUS = 428;
export const READ_ONLY_SHIELD_STATUS = 403;
export const SCOPE_VIOLATION_STATUS = 403;
export const SCOPE_VIOLATION_HEADER = 'x-aap-scope-violation';
export const DRY_RUN_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

/**
 * 动态噪声键名正则：用于计算业务载荷摘要时自动剔除前端每次请求自动变化的时间戳/Nonce/追踪 ID 等字段，
 * 避免误杀合法重入，同时严格锁死业务字段（如订单号、金额、收款人、目标 ID）。
 */
export const DYNAMIC_NOISE_KEY_RE = /^(?:timestamp|ts|_ts|_t|time|nonce|requestid|request_id|reqid|req_id|traceid|trace_id|correlationid|correlation_id|clientid|client_id|sessionnonce|csrf_?token|xsrf_?token|_csrf|idempotency_?key|event_?id|sent_?at|created_?at|client_?time|random|rand|cache_?bust|cb)$/i;

const SENSITIVE_FIELD_RE = /(?:pass(?:word|wd)?|pwd|secret|token|cookie|auth|api[_-]?key|card|cvv|cvc|ssn|pin|credential)/i;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b/g;

/**
 * 通用低风险背景遥测/心跳/会话保活/CSRF 刷新路径特征（非 multipart、非 sendBeacon Ping）：
 * 避免 SPA 常驻监控上报、心跳保活与令牌刷新在 Web Dry-Run / Read-Only Shield 下触发审批风暴或阻断水合。
 */
export const TELEMETRY_OR_KEEPALIVE_PATH_RE = /(?:^|\/)(?:monitor(?:_browser)?\/collect(?:\/batch)?|telemetry|analytics|metrics\/collect|rum\/collect|log(?:s|ging)?\/(?:collect|batch|report)|report\/(?:perf|error|web|vital)|accounts\/(?:status\/heartbeat|session\/refresh|csrf)|status\/heartbeat|heartbeat|keep-?alive|session\/refresh|csrf(?:_?token)?|xsrf(?:_?token)?|web\/r\/token)(?:\/|$)/i;
export const READONLY_RPC_LIST_PATH_RE = /(?:^|\/)(?:list|mget|batch_get)(?:\/|$)/i;
const READONLY_QUERY_KEY_RE = /^(?:page|page_?no|page_?num|page_?size|pagesize|limit|offset|cursor|cursor_?token|next_?token|filter|filters|query|q|keyword|keywords|search|sort|sort_?by|order|order_?by|tab|status|statuses|type|types|category|fields|ids|id_?list|start_?time|end_?time|from|to|locale|lang|tenant_?id|workspace_?id|app_?id|include_?total|need_?total|count_?only)$/i;

function isSafeTelemetryOrReadOnlyRpcPost(urlStr, rawPostData, parsedJson = undefined) {
  let pathname = '';
  try {
    pathname = new URL(String(urlStr || '')).pathname || '';
  } catch {
    pathname = String(urlStr || '').split(/[?#]/, 1)[0];
  }
  if (!pathname) return null;
  if (TELEMETRY_OR_KEEPALIVE_PATH_RE.test(pathname)) {
    return 'telemetry_noise';
  }
  if (READONLY_RPC_LIST_PATH_RE.test(pathname)) {
    const raw = typeof rawPostData === 'string' ? rawPostData.trim() : '';
    if (!raw || raw === '{}') return 'readonly_query_post';
    let obj = parsedJson;
    if (obj === undefined && raw.startsWith('{')) {
      try { obj = JSON.parse(raw); } catch { obj = null; }
    }
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const keys = Object.keys(obj);
      if (keys.length === 0 || keys.every(k => READONLY_QUERY_KEY_RE.test(k))) {
        return 'readonly_query_post';
      }
    }
  }
  return null;
}

/**
 * 零外部依赖纯 JS SHA-256（与 node:crypto 结果逐比特一致），供宿主与 Native Host node:vm 沙箱共享单一事实源。
 */
export function sha256HexPure(input) {
  const bytes = new TextEncoder().encode(String(input ?? ''));
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(paddedLen - 4, bitLen >>> 0, false);
  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ ((~e) & g);
      const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(n => n.toString(16).padStart(8, '0')).join('');
}

/**
 * 纯函数业务载荷特征提取器（单一事实源，同时供宿主与 VM 沙箱复用）：
 * 自动剔除动态噪声键（timestamp/nonce/requestId/_t 等）、规范化排序并生成脱敏 SHA-256 业务值摘要。
 */
export function extractBusinessPayloadProfile(rawPostData, contentType = '', hashFn = sha256HexPure) {
  const noiseRe = /^(?:timestamp|ts|_ts|_t|time|nonce|requestid|request_id|reqid|req_id|traceid|trace_id|correlationid|correlation_id|clientid|client_id|sessionnonce|csrf_?token|xsrf_?token|_csrf|idempotency_?key|event_?id|sent_?at|created_?at|client_?time|random|rand|cache_?bust|cb)$/i;
  const raw = typeof rawPostData === 'string' ? rawPostData : '';
  const trimmed = raw.trim();
  if (!trimmed) {
    return { bodyKeys: [], businessValueDigest: 'bv_empty' };
  }
  const ct = String(contentType || '').toLowerCase();
  const cleanJson = (val, depth = 0) => {
    if (depth > 8 || val === null || val === undefined) return val;
    if (Array.isArray(val)) return val.map(v => cleanJson(v, depth + 1));
    if (typeof val === 'object') {
      const out = {};
      for (const k of Object.keys(val).sort()) {
        if (noiseRe.test(k)) continue;
        out[k] = cleanJson(val[k], depth + 1);
      }
      return out;
    }
    return val;
  };
  if (ct.includes('multipart/form-data')) {
    const fields = [];
    const keySet = new Set();
    const re = /content-disposition\s*:[^\r\n]*\bname="([^"]+)"(?:[^\r\n]*\bfilename="([^"]*)")?/gi;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const name = String(m[1] || '').trim();
      if (!name || noiseRe.test(name)) continue;
      keySet.add(name);
      fields.push(`${name}=${m[2] !== undefined ? `file:${m[2]}` : 'field'}`);
    }
    fields.sort();
    const keys = [...keySet].sort().slice(0, 40);
    const canonical = fields.length > 0 ? `multipart:${fields.join('&')}` : 'multipart:opaque';
    return { bodyKeys: keys, businessValueDigest: `bv_${hashFn(canonical).slice(0, 24)}` };
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      const isGqlObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.query === 'string';
      const cleaned = isGqlObj
        ? {
            operationName: typeof parsed.operationName === 'string' ? parsed.operationName.trim() : '',
            query: parsed.query.replace(/\s+/g, ' ').trim(),
            ...(parsed.variables !== undefined ? { variables: cleanJson(parsed.variables, 1) } : {}),
          }
        : cleanJson(parsed, 0);
      const bodyKeys = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? Object.keys(parsed).filter(k => !noiseRe.test(k)).sort().slice(0, 40)
        : [];
      return { bodyKeys, businessValueDigest: `bv_${hashFn(`json:${JSON.stringify(cleaned)}`).slice(0, 24)}` };
    } catch {}
  }
  const isFormUrlEncoded = ct.includes('application/x-www-form-urlencoded') || (
    !trimmed.startsWith('<')
    && !trimmed.includes('\n')
    && !trimmed.includes('\r')
    && /^[A-Za-z0-9_.~%\-[\]+]+=[A-Za-z0-9_.~%\-+/:@,!$'()*;]*(?:&[A-Za-z0-9_.~%\-[\]+]+=[A-Za-z0-9_.~%\-+/:@,!$'()*;]*)*$/.test(trimmed)
  );
  if (isFormUrlEncoded) {
    try {
      const params = new URLSearchParams(trimmed);
      const pairs = [];
      const keySet = new Set();
      for (const [k, v] of params.entries()) {
        if (noiseRe.test(k)) continue;
        keySet.add(k);
        pairs.push([k, v]);
      }
      pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)));
      const keys = [...keySet].sort().slice(0, 40);
      return { bodyKeys: keys, businessValueDigest: `bv_${hashFn(`form:${JSON.stringify(pairs)}`).slice(0, 24)}` };
    } catch {}
  }
  return { bodyKeys: [], businessValueDigest: `bv_${hashFn(`text:${trimmed}`).slice(0, 24)}` };
}

function matchSimpleWildcard(pattern, value) {
  const escaped = String(pattern ?? '').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(String(value ?? ''));
}

/**
 * 纯函数 GraphQL 载荷分析器（单一事实源，同时用于宿主侧 classifyNetworkSideEffect 与 Native Host VM 沙箱）。
 * 正确跳过 # 行注释、双引号字符串与 """ 块字符串，并在大括号深度 0 解析顶层 operation，
 * 避免字符串/注释或字段名中出现 mutation/subscription 造成误判。
 */
function inspectGraphqlPayload(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const analyzeDoc = (src, requestedOpName) => {
    let cleaned = '';
    const len = src.length;
    let i = 0;
    while (i < len) {
      const ch = src[i];
      if (ch === '#') {
        while (i < len && src[i] !== '\n' && src[i] !== '\r') i += 1;
        cleaned += ' ';
        continue;
      }
      if (ch === '"') {
        if (src.slice(i, i + 3) === '"""') {
          i += 3;
          while (i < len) {
            if (src[i] === '\\' && src.slice(i, i + 4) === '\\"""') { i += 4; continue; }
            if (src.slice(i, i + 3) === '"""') { i += 3; break; }
            i += 1;
          }
          cleaned += ' ';
          continue;
        }
        i += 1;
        while (i < len) {
          if (src[i] === '\\') { i += 2; continue; }
          if (src[i] === '"' || src[i] === '\n' || src[i] === '\r') { i += 1; break; }
          i += 1;
        }
        cleaned += ' ';
        continue;
      }
      cleaned += ch;
      i += 1;
    }

    const operations = [];
    let depth = 0;
    let pos = 0;
    const clen = cleaned.length;
    const isIdentStart = c => /[A-Za-z_]/.test(c);
    const isIdentPart = c => /[A-Za-z0-9_]/.test(c);
    const skipWsAndParens = () => {
      while (pos < clen) {
        const c = cleaned[pos];
        if (/[\s,]/.test(c)) { pos += 1; continue; }
        if (c === '(') {
          let p = 1;
          pos += 1;
          while (pos < clen && p > 0) {
            if (cleaned[pos] === '(') p += 1;
            else if (cleaned[pos] === ')') p -= 1;
            pos += 1;
          }
          continue;
        }
        break;
      }
    };
    while (pos < clen) {
      const c = cleaned[pos];
      if (c === '{') {
        if (depth === 0) operations.push({ type: 'query', name: '' });
        depth += 1;
        pos += 1;
        continue;
      }
      if (c === '}') {
        depth = Math.max(0, depth - 1);
        pos += 1;
        continue;
      }
      if (depth === 0 && isIdentStart(c)) {
        const start = pos;
        while (pos < clen && isIdentPart(cleaned[pos])) pos += 1;
        const word = cleaned.slice(start, pos);
        if (word === 'query' || word === 'mutation' || word === 'subscription') {
          let opName = '';
          let scan = pos;
          while (scan < clen && /[\s,]/.test(cleaned[scan])) scan += 1;
          if (scan < clen && isIdentStart(cleaned[scan])) {
            const nStart = scan;
            while (scan < clen && isIdentPart(cleaned[scan])) scan += 1;
            opName = cleaned.slice(nStart, scan);
            pos = scan;
          }
          skipWsAndParens();
          // 跳过指令 @dir(...)
          while (pos < clen && cleaned[pos] === '@') {
            pos += 1;
            while (pos < clen && isIdentPart(cleaned[pos])) pos += 1;
            skipWsAndParens();
          }
          if (pos < clen && cleaned[pos] === '{') {
            operations.push({ type: word, name: opName });
            depth += 1;
            pos += 1;
          }
          continue;
        }
        if (word === 'fragment') {
          // 跳过 fragment Name on TypeName，直至遇到 '{' 进入 fragment body
          while (pos < clen && cleaned[pos] !== '{') pos += 1;
          continue;
        }
        continue;
      }
      pos += 1;
    }

    if (operations.length === 0) return null;
    if (requestedOpName) {
      const target = operations.find(op => op.name === requestedOpName);
      if (target) return target.type === 'query' ? 'query' : 'mutation';
    }
    if (operations.some(op => op.type === 'mutation' || op.type === 'subscription')) return 'mutation';
    return 'query';
  };

  let sawQuery = false;
  let sawMutation = false;
  let operationName = '';
  for (const item of items) {
    if (!item || typeof item !== 'object' || typeof item.query !== 'string') continue;
    const itemOpName = typeof item.operationName === 'string' && item.operationName.trim()
      ? item.operationName.trim().slice(0, 80)
      : '';
    if (!operationName && itemOpName) operationName = itemOpName;
    const kind = analyzeDoc(item.query, itemOpName);
    if (kind === 'mutation') sawMutation = true;
    else if (kind === 'query') sawQuery = true;
  }
  if (sawMutation) return { kind: 'mutation', ...(operationName ? { operationName } : {}) };
  if (sawQuery) return { kind: 'query', ...(operationName ? { operationName } : {}) };
  return null;
}

function parseGraphqlIntent(rawPostData) {
  if (typeof rawPostData !== 'string') return null;
  const trimmed = rawPostData.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { return null; }
  return inspectGraphqlPayload(parsed);
}

/**
 * 协议层真实副作用分类器：
 * 区分纯只读查询（如 GraphQL query、显式白名单查询）与真实后端写变更（REST 写、GraphQL mutation、上传、sendBeacon）。
 */
export function classifyNetworkSideEffect({
  method = 'GET',
  url = '',
  postData = '',
  headers = {},
  resourceType = '',
  allowReadOnlyQueries = true,
  allowTelemetryNoise = true,
  readOnlyUrlPatterns = [],
} = {}) {
  const upperMethod = String(method || 'GET').toUpperCase();
  if (upperMethod === 'GET' || upperMethod === 'HEAD' || upperMethod === 'OPTIONS') {
    return { mutating: false, classification: 'readonly_http' };
  }
  if (upperMethod === 'PUT' || upperMethod === 'PATCH' || upperMethod === 'DELETE') {
    return { mutating: true, classification: 'http_write' };
  }
  const lowerHeaders = {};
  if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) lowerHeaders[String(k).toLowerCase()] = String(v ?? '');
  }
  const contentType = lowerHeaders['content-type'] || '';
  if (contentType.toLowerCase().includes('multipart/form-data')) {
    return { mutating: true, classification: 'file_upload' };
  }
  if (String(resourceType || '').toLowerCase() === 'ping') {
    return { mutating: true, classification: 'beacon_write' };
  }
  const gql = parseGraphqlIntent(postData);
  if (gql) {
    if (gql.kind === 'mutation') {
      return { mutating: true, classification: 'graphql_mutation', ...(gql.operationName ? { operationName: gql.operationName } : {}) };
    }
    if (allowReadOnlyQueries) {
      return { mutating: false, classification: 'graphql_query', ...(gql.operationName ? { operationName: gql.operationName } : {}) };
    }
  }
  if (Array.isArray(readOnlyUrlPatterns) && readOnlyUrlPatterns.length > 0) {
    if (readOnlyUrlPatterns.some(pat => matchSimpleWildcard(pat, url))) {
      return { mutating: false, classification: 'readonly_allowlisted' };
    }
  }
  if (allowTelemetryNoise || allowReadOnlyQueries) {
    const safeKind = isSafeTelemetryOrReadOnlyRpcPost(url, postData);
    if (safeKind === 'telemetry_noise' && allowTelemetryNoise) {
      return { mutating: false, classification: 'telemetry_noise' };
    }
    if (safeKind === 'readonly_query_post' && allowReadOnlyQueries) {
      return { mutating: false, classification: 'readonly_query_post' };
    }
  }
  return { mutating: true, classification: 'http_write' };
}

function buildSmartPostGuardHandler({ status, headerKey, message, allowReadOnlyQueries, allowTelemetryNoise = true, readOnlyUrlPatterns }) {
  const patternsJson = JSON.stringify(
    Array.isArray(readOnlyUrlPatterns) ? readOnlyUrlPatterns.filter(p => typeof p === 'string' && p.trim()).slice(0, 16) : [],
  );
  // 运行于 Native Host 隔离 node:vm 沙箱（零浏览器 CSP 影响），复用 inspectGraphqlPayload 单一事实源避免漂移。
  return `({ request }) => {
    const allowReadOnly = ${Boolean(allowReadOnlyQueries)};
    const allowTelemetry = ${Boolean(allowTelemetryNoise)};
    const readOnlyPatterns = ${patternsJson};
    const inspectGraphqlPayload = ${inspectGraphqlPayload.toString()};
    const TELEMETRY_OR_KEEPALIVE_PATH_RE = ${TELEMETRY_OR_KEEPALIVE_PATH_RE.toString()};
    const READONLY_RPC_LIST_PATH_RE = ${READONLY_RPC_LIST_PATH_RE.toString()};
    const READONLY_QUERY_KEY_RE = ${READONLY_QUERY_KEY_RE.toString()};
    const isSafeTelemetryOrReadOnlyRpcPost = ${isSafeTelemetryOrReadOnlyRpcPost.toString()};
    const ct = String(request.headers?.['content-type'] || '').toLowerCase();
    const resType = String(request.resourceType || '').toLowerCase();
    let classification = 'http_write';
    let operationName = '';
    if (ct.includes('multipart/form-data')) {
      classification = 'file_upload';
    } else if (resType === 'ping') {
      classification = 'beacon_write';
    } else if (request.json && typeof request.json === 'object') {
      const gql = inspectGraphqlPayload(request.json);
      if (gql) {
        if (gql.operationName) operationName = gql.operationName;
        if (gql.kind === 'mutation') classification = 'graphql_mutation';
        else if (gql.kind === 'query' && allowReadOnly) return { action: 'continue' };
      }
    }
    if (classification === 'http_write' && readOnlyPatterns.length > 0) {
      const urlStr = String(request.url || '');
      for (const pat of readOnlyPatterns) {
        const re = new RegExp('^' + pat.replace(/[.+?^\${}()|[\\]\\\\]/g, '\\\\$&').replace(/\\*/g, '.*') + '$', 'i');
        if (re.test(urlStr)) return { action: 'continue' };
      }
    }
    if (classification === 'http_write' && (allowTelemetry || allowReadOnly)) {
      const safeKind = isSafeTelemetryOrReadOnlyRpcPost(request.url, request.postData || '', request.json);
      if (safeKind === 'telemetry_noise' && allowTelemetry) return { action: 'continue' };
      if (safeKind === 'readonly_query_post' && allowReadOnly) return { action: 'continue' };
    }
    return {
      action: 'fulfill',
      status: ${status},
      headers: {
        'content-type': 'application/json',
        '${headerKey}': '1',
        'x-aap-side-effect': classification,
      },
      body: {
        aapDryRunIntercepted: ${status === DRY_RUN_INTERCEPT_STATUS},
        aapReadOnlyBlocked: ${status === READ_ONLY_SHIELD_STATUS},
        method: 'POST',
        classification,
        ...(operationName ? { operationName } : {}),
        message: ${JSON.stringify(message)},
      },
    };
  }`;
}

const MAX_COMBINED_MOCK_ROUTES = 20;

/**
 * 构造 Web Dry-Run 智能副作用写请求拦截路由（复用现有 CDP Fetch mockRoutes 通道，零扩展修改）。
 * - 安全防护路由置于数组最前（最高优先级），严禁被用户 mockRoutes 挤出或覆盖；
 * - PUT/PATCH/DELETE：零 IPC 声明式 428 拦截；
 * - POST：当 allowReadOnlyQueries=true 或配置了 readOnlyUrlPatterns 时通过 Native Host VM 沙箱自动放行只读 GraphQL Query 与白名单查询，
 *   精准拦下 REST 写入、GraphQL Mutation、文件上传与 sendBeacon。
 */
export function buildDryRunMockRoutes({
  methods = DRY_RUN_METHODS,
  urlPattern = '*',
  existingMockRoutes = [],
  allowReadOnlyQueries = true,
  readOnlyUrlPatterns = [],
} = {}) {
  const userRoutes = Array.isArray(existingMockRoutes) ? existingMockRoutes : [];
  const dryRunRoutes = methods.map(method => {
    const upper = String(method).toUpperCase();
    const base = {
      urlPattern,
      method: upper,
      stage: 'request',
      status: DRY_RUN_INTERCEPT_STATUS,
      headers: {
        'content-type': 'application/json',
        'x-aap-dry-run': '1',
      },
      body: {
        aapDryRunIntercepted: true,
        method: upper,
        message: 'Intercepted by AAP Web Dry-Run Shield before reaching remote server.',
      },
      autoCors: true,
    };
    if (upper === 'POST' && (allowReadOnlyQueries || (Array.isArray(readOnlyUrlPatterns) && readOnlyUrlPatterns.length > 0))) {
      base.handler = buildSmartPostGuardHandler({
        status: DRY_RUN_INTERCEPT_STATUS,
        headerKey: 'x-aap-dry-run',
        message: 'Intercepted by AAP Web Dry-Run Shield before reaching remote server.',
        allowReadOnlyQueries,
        readOnlyUrlPatterns,
      });
    }
    return base;
  });
  const maxUserRoutes = Math.max(0, MAX_COMBINED_MOCK_ROUTES - dryRunRoutes.length);
  return [...dryRunRoutes, ...userRoutes.slice(0, maxUserRoutes)];
}

/**
 * 构造只读探索态的物理网络写熔断锁路由（用于 browser_extract 自由只读探查期间）。
 * 在 CDP Fetch 协议层硬阻断任何意外出站写请求（返回 403），且置于最高优先级防止被用户路由绕过或截断。
 */
export function buildReadOnlyNetworkShieldRoutes({
  urlPattern = '*',
  existingMockRoutes = [],
  allowReadOnlyQueries = true,
  readOnlyUrlPatterns = [],
} = {}) {
  const userRoutes = Array.isArray(existingMockRoutes) ? existingMockRoutes : [];
  const hasExplicitPatterns = Array.isArray(readOnlyUrlPatterns) && readOnlyUrlPatterns.length > 0;
  const shieldRoutes = DRY_RUN_METHODS.map(method => {
    const base = {
      urlPattern,
      method,
      stage: 'request',
      status: READ_ONLY_SHIELD_STATUS,
      headers: {
        'content-type': 'application/json',
        'x-aap-readonly-shield': '1',
      },
      body: {
        aapReadOnlyBlocked: true,
        method,
        message: 'Blocked by AAP Read-Only Network Shield during read-only exploration.',
      },
      autoCors: true,
    };
    if (method === 'POST' && (allowReadOnlyQueries || hasExplicitPatterns)) {
      base.handler = buildSmartPostGuardHandler({
        status: READ_ONLY_SHIELD_STATUS,
        headerKey: 'x-aap-readonly-shield',
        message: 'Blocked by AAP Read-Only Network Shield during read-only exploration.',
        allowReadOnlyQueries,
        readOnlyUrlPatterns,
      });
    }
    return base;
  });
  const maxUserRoutes = Math.max(0, MAX_COMBINED_MOCK_ROUTES - shieldRoutes.length);
  return [...shieldRoutes, ...userRoutes.slice(0, maxUserRoutes)];
}

function redactObject(value, depth = 0) {
  if (depth > 4 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.slice(0, 10).map(item => redactObject(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 30)) {
      out[k] = SENSITIVE_FIELD_RE.test(k) ? '[REDACTED]' : redactObject(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string') return value.replace(JWT_RE, '[REDACTED_JWT]').slice(0, 120);
  return value;
}

/**
 * 对拦截到的写请求 Body 进行脱敏摘要（抹除密码/Token/卡号/JWT 等敏感字段）。
 */
export function redactDryRunBody(rawPostData) {
  if (typeof rawPostData !== 'string' || !rawPostData.trim()) {
    return { bodyKeys: [], preview: '' };
  }
  const trimmed = rawPostData.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      const redacted = redactObject(parsed);
      const bodyKeys = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? Object.keys(parsed).slice(0, 30)
        : [];
      return { bodyKeys, preview: JSON.stringify(redacted).slice(0, 400) };
    } catch {}
  }
  const isFormUrlEncoded = !trimmed.startsWith('<')
    && !trimmed.includes('\n')
    && !trimmed.includes('\r')
    && /^[A-Za-z0-9_.~%\-[\]+]+=[A-Za-z0-9_.~%\-+/:@,!$'()*;]*(?:&[A-Za-z0-9_.~%\-[\]+]+=[A-Za-z0-9_.~%\-+/:@,!$'()*;]*)*$/.test(trimmed);
  if (isFormUrlEncoded) {
    try {
      const params = new URLSearchParams(trimmed);
      const keys = [];
      const safe = new URLSearchParams();
      for (const [k, v] of params.entries()) {
        if (keys.length < 30 && !keys.includes(k)) keys.push(k);
        safe.append(k, SENSITIVE_FIELD_RE.test(k) ? '[REDACTED]' : v.replace(JWT_RE, '[REDACTED_JWT]').slice(0, 80));
      }
      if (keys.length > 0) {
        return { bodyKeys: keys, preview: safe.toString().slice(0, 400) };
      }
    } catch {}
  }
  return {
    bodyKeys: [],
    preview: trimmed
      .replace(JWT_RE, '[REDACTED_JWT]')
      .replace(/([a-zA-Z0-9_-]*(?:password|token|secret|key)[a-zA-Z0-9_-]*\s*[:=]\s*)([^\s,&"']+)/gi, '$1[REDACTED]')
      .slice(0, 300),
  };
}

function toLowerHeaders(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    out[String(k).toLowerCase()] = String(v ?? '');
  }
  return out;
}

function isTruthyHeaderFlag(val) {
  return typeof val === 'string' && val.trim() !== '' && val.trim() !== '0' && val.trim().toLowerCase() !== 'false';
}

function extractRequestsByStatus(diagnostics, targetStatus, targetHeader) {
  const captured = Array.isArray(diagnostics?.capturedRequests) ? diagnostics.capturedRequests : [];
  const otherHeader = targetHeader === 'x-aap-dry-run' ? 'x-aap-readonly-shield' : 'x-aap-dry-run';
  const out = [];
  for (const item of captured) {
    if (!item || typeof item !== 'object') continue;
    if (item.phase === 'response') continue;
    if (item.action === 'handlerError' || item.action === 'modifyRequest' || item.action === 'modifyResponseHeaders' || item.action === 'corsPreflight') {
      continue;
    }
    const method = String(item?.method || '').toUpperCase();
    if (!DRY_RUN_METHODS.includes(method)) continue;
    const rawRespHeaders = item.responseHeaders ?? item.response?.headers ?? null;
    if (rawRespHeaders && typeof rawRespHeaders === 'object') {
      const respHeaders = toLowerHeaders(rawRespHeaders);
      if (!isTruthyHeaderFlag(respHeaders[targetHeader])) continue;
    } else {
      const reqHeaders = toLowerHeaders(item.headers);
      if (isTruthyHeaderFlag(reqHeaders[otherHeader])) continue;
      if (!isTruthyHeaderFlag(reqHeaders[targetHeader]) && Number(item?.status) !== targetStatus) continue;
    }
    const cleanUrl = sanitizeReplayUrl(item?.url || '') || String(item?.url || '').slice(0, 300);
    let origin = '';
    let pathname = '';
    try {
      const parsed = new URL(cleanUrl);
      origin = parsed.origin;
      pathname = parsed.pathname;
    } catch {}
    const classified = classifyNetworkSideEffect({
      method,
      url: cleanUrl,
      postData: item?.postData || '',
      headers: item?.headers || {},
      resourceType: item?.resourceType || '',
      allowReadOnlyQueries: false,
      allowTelemetryNoise: true,
    });
    if (!classified.mutating && classified.classification === 'telemetry_noise') continue;
    const { bodyKeys, preview } = redactDryRunBody(item?.postData || '');
    const lowerItemHeaders = toLowerHeaders(item?.headers);
    const payloadProfile = extractBusinessPayloadProfile(item?.postData || '', lowerItemHeaders['content-type'] || '');
    out.push({
      method,
      url: cleanUrl,
      ...(origin ? { origin, pathname } : {}),
      classification: classified.classification,
      ...(classified.operationName ? { operationName: classified.operationName } : {}),
      bodyKeys,
      businessBodyKeys: payloadProfile.bodyKeys,
      businessValueDigest: payloadProfile.businessValueDigest,
      ...(preview ? { preview } : {}),
    });
  }
  return out;
}

/**
 * 从 Native Host diagnostics.capturedRequests 提取被 Dry-Run 拦截的非 GET 写请求 Diff。
 */
export function extractDryRunIntercepts(diagnostics) {
  return extractRequestsByStatus(diagnostics, DRY_RUN_INTERCEPT_STATUS, 'x-aap-dry-run');
}

/**
 * 提取只读网络写熔断锁（403）拦截到的意外出站写请求。
 */
export function extractReadOnlyBlockedWrites(diagnostics) {
  return extractRequestsByStatus(diagnostics, READ_ONLY_SHIELD_STATUS, 'x-aap-readonly-shield');
}

/**
 * 提取授权点位写锁（Authorized Write-Gate, 403）物理拦截到的越权或超次写请求。
 */
export function extractScopeViolations(diagnostics) {
  const captured = Array.isArray(diagnostics?.capturedRequests) ? diagnostics.capturedRequests : [];
  const out = [];
  for (const item of captured) {
    if (!item || typeof item !== 'object') continue;
    const respHeaders = toLowerHeaders(item.responseHeaders ?? item.response?.headers);
    if (!isTruthyHeaderFlag(respHeaders[SCOPE_VIOLATION_HEADER])) continue;
    const method = String(item.method || '').toUpperCase();
    const cleanUrl = sanitizeReplayUrl(item.url || '') || String(item.url || '').slice(0, 300);
    const reason = respHeaders['x-aap-scope-reason'] || 'unauthorized_mutation';
    const { bodyKeys, preview } = redactDryRunBody(item.postData || '');
    out.push({
      method,
      url: cleanUrl,
      reason,
      bodyKeys,
      ...(preview ? { preview } : {}),
    });
  }
  return out;
}

/**
 * 从 Dry-Run 截获的副作用全景构建精确点位授权范围（grantScope）。
 * 同一（method, origin, pathname, operationName, bodyKeys, businessValueDigest）合并累加 maxCount（默认 1，上限 5）。
 */
export function buildGrantScopeFromSideEffects(sideEffectSummary, { allowExtraOrigins = [], allowDownloadRedirectOrigins = [] } = {}) {
  const httpWrites = Array.isArray(sideEffectSummary?.httpWrites) ? sideEffectSummary.httpWrites : [];
  const wsMutations = Array.isArray(sideEffectSummary?.wsMutations) ? sideEffectSummary.wsMutations : [];
  const buckets = new Map();
  for (const item of httpWrites) {
    if (!item || !item.method || !item.origin || !item.pathname) continue;
    const method = String(item.method).toUpperCase();
    if (!DRY_RUN_METHODS.includes(method)) continue;
    const bodyKeys = Array.isArray(item.businessBodyKeys)
      ? [...item.businessBodyKeys].sort()
      : (Array.isArray(item.bodyKeys) ? item.bodyKeys.filter(k => !DYNAMIC_NOISE_KEY_RE.test(k)).sort() : []);
    const operationName = item.operationName || '';
    const businessValueDigest = item.businessValueDigest || '';
    const dedupeKey = JSON.stringify([method, item.origin, item.pathname, operationName, bodyKeys, businessValueDigest]);
    const existing = buckets.get(dedupeKey);
    if (existing) {
      existing.maxCount = Math.min(5, existing.maxCount + 1);
    } else if (buckets.size < 10) {
      buckets.set(dedupeKey, {
        method,
        origin: item.origin,
        pathname: item.pathname,
        ...(operationName ? { operationName } : {}),
        ...(item.classification ? { classification: item.classification } : {}),
        bodyKeys,
        ...(businessValueDigest ? { businessValueDigest } : {}),
        maxCount: 1,
      });
    }
  }
  const allowedWrites = [...buckets.values()];
  const allowWsMutations = Math.min(5, wsMutations.length);
  const hasAny = allowedWrites.length > 0
    || allowWsMutations > 0
    || allowExtraOrigins.length > 0
    || allowDownloadRedirectOrigins.length > 0;
  if (!hasAny) return null;
  return {
    version: 1,
    ...(allowedWrites.length > 0 ? { allowedWrites } : {}),
    ...(allowWsMutations > 0 ? { allowWsMutations } : {}),
    ...(allowExtraOrigins.length > 0 ? { allowExtraOrigins } : {}),
    ...(allowDownloadRedirectOrigins.length > 0 ? { allowDownloadRedirectOrigins } : {}),
  };
}

function compactFnSource(fn) {
  return fn.toString()
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/^\s+/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function buildAuthorizedWriteGateHandler({ method, allowedWrites, allowReadOnlyQueries, readOnlyUrlPatterns }) {
  const rulesJson = JSON.stringify(
    (Array.isArray(allowedWrites) ? allowedWrites : [])
      .filter(r => String(r?.method || '').toUpperCase() === method)
      .map((r, idx) => ({
        id: `${method}_${idx}`,
        origin: r.origin,
        pathname: r.pathname,
        operationName: r.operationName || '',
        bodyKeys: Array.isArray(r.bodyKeys) ? [...r.bodyKeys].sort() : [],
        businessValueDigest: r.businessValueDigest || '',
        maxCount: Number.isInteger(r.maxCount) && r.maxCount >= 1 ? r.maxCount : 1,
      })),
  );
  const patternsJson = JSON.stringify(
    Array.isArray(readOnlyUrlPatterns) ? readOnlyUrlPatterns.filter(p => typeof p === 'string' && p.trim()).slice(0, 16) : [],
  );
  const isPost = method === 'POST';
  const postGuardBlock = isPost ? `
    const allowReadOnly = ${Boolean(allowReadOnlyQueries)};
    const readOnlyPatterns = ${patternsJson};
    const inspectGraphqlPayload = ${compactFnSource(inspectGraphqlPayload)};
    if (!ct.includes('multipart/form-data') && resType !== 'ping' && request.json && typeof request.json === 'object') {
      const gql = inspectGraphqlPayload(request.json);
      if (gql) {
        if (gql.operationName) operationName = gql.operationName;
        if (gql.kind === 'query' && allowReadOnly) return { action: 'continue' };
      }
    }
    if (readOnlyPatterns.length > 0 && !ct.includes('multipart/form-data') && resType !== 'ping') {
      for (const pat of readOnlyPatterns) {
        const re = new RegExp('^' + pat.replace(/[.+?^\${}()|[\\]\\\\]/g, '\\\\$&').replace(/\\*/g, '.*') + '$', 'i');
        if (re.test(urlStr)) return { action: 'continue' };
      }
    }` : '';
  return `({ request, state }) => {
    const rules = ${rulesJson};
    const sha256HexPure = ${compactFnSource(sha256HexPure)};
    const extractBusinessPayloadProfile = ${compactFnSource(extractBusinessPayloadProfile)};
    const urlStr = String(request.url || '');
    const ct = String(request.headers?.['content-type'] || '').toLowerCase();
    const resType = String(request.resourceType || '').toLowerCase();
    let operationName = '';${postGuardBlock}
    let origin = '';
    let pathname = '';
    try {
      const parsedUrl = new URL(urlStr);
      origin = parsedUrl.origin;
      pathname = parsedUrl.pathname;
    } catch {}
    const profile = extractBusinessPayloadProfile(request.postData || '', ct, sha256HexPure);
    const reqKeysJson = JSON.stringify(profile.bodyKeys);
    if (!state.__aapGrantUsage) state.__aapGrantUsage = {};
    let endpointMatched = false;
    let exhausted = false;
    for (let i = 0; i < rules.length; i += 1) {
      const r = rules[i];
      if (r.origin !== origin || r.pathname !== pathname || r.operationName !== operationName) continue;
      endpointMatched = true;
      if (JSON.stringify(r.bodyKeys) !== reqKeysJson) continue;
      if (r.businessValueDigest && r.businessValueDigest !== profile.businessValueDigest) continue;
      const used = Number(state.__aapGrantUsage[r.id] || 0);
      if (used < r.maxCount) {
        state.__aapGrantUsage[r.id] = used + 1;
        return { action: 'continue' };
      }
      exhausted = true;
    }
    const reason = exhausted ? 'quota_exceeded' : (endpointMatched ? 'payload_mismatch' : 'unauthorized_mutation');
    return {
      action: 'fulfill',
      status: ${SCOPE_VIOLATION_STATUS},
      headers: {
        'content-type': 'application/json',
        '${SCOPE_VIOLATION_HEADER}': '1',
        'x-aap-scope-reason': reason,
      },
      body: {
        aapScopeViolationBlocked: true,
        reason,
        method: ${JSON.stringify(method)},
        origin,
        pathname,
        operationName,
        bodyKeys: profile.bodyKeys,
        businessValueDigest: profile.businessValueDigest,
        message: reason === 'quota_exceeded'
          ? 'Blocked by AAP Authorized Write-Gate: authorized write quota already exhausted.'
          : reason === 'payload_mismatch'
            ? 'Blocked by AAP Authorized Write-Gate: request payload deviated from the user-authorized point.'
            : 'Blocked by AAP Authorized Write-Gate: outgoing mutation is outside the user-authorized scope.',
      },
    };
  }`;
}

/**
 * 构造授权执行期的 CDP 协议层“点位白名单写锁”（Authorized Write-Gate）：
 * - 放行 GET/HEAD/OPTIONS、GraphQL Query 与白名单只读查询；
 * - 仅精准放行 grantScope.allowedWrites 中授权的写点位（校验 method + origin + pathname + operationName + 业务键 + 去噪声业务值摘要 + maxCount）；
 * - 任何越界写、篡改载荷或超次重放均在发出后端前以 403 (x-aap-scope-violation) 物理阻断。
 */
export function buildAuthorizedWriteGateRoutes({
  grantScope,
  urlPattern = '*',
  existingMockRoutes = [],
  allowReadOnlyQueries = true,
  readOnlyUrlPatterns = [],
} = {}) {
  const allowedWrites = Array.isArray(grantScope?.allowedWrites) ? grantScope.allowedWrites : [];
  const userRoutes = Array.isArray(existingMockRoutes) ? existingMockRoutes : [];
  const gateRoutes = DRY_RUN_METHODS.map(method => ({
    urlPattern,
    method,
    stage: 'request',
    status: SCOPE_VIOLATION_STATUS,
    headers: {
      'content-type': 'application/json',
      [SCOPE_VIOLATION_HEADER]: '1',
    },
    autoCors: true,
    handler: buildAuthorizedWriteGateHandler({
      method,
      allowedWrites,
      allowReadOnlyQueries,
      readOnlyUrlPatterns,
    }),
  }));
  const maxUserRoutes = Math.max(0, MAX_COMBINED_MOCK_ROUTES - gateRoutes.length);
  return [...gateRoutes, ...userRoutes.slice(0, maxUserRoutes)];
}

/**
 * 计算与前端交互形式无关的后端副作用语义指纹（只锚定真实出站协议载荷）。
 */
export function computeSideEffectFingerprint(interceptedRequests = [], wsMutations = []) {
  const canonical = JSON.stringify({
    http: (Array.isArray(interceptedRequests) ? interceptedRequests : []).map(r => ({
      method: r.method,
      origin: r.origin || '',
      pathname: r.pathname || r.url || '',
      classification: r.classification || 'http_write',
      operationName: r.operationName || '',
      bodyKeys: [...(Array.isArray(r.bodyKeys) ? r.bodyKeys : [])].sort(),
    })),
    ws: (Array.isArray(wsMutations) ? wsMutations : []).map(w => ({
      url: w.url || '',
      bodyKeys: [...(Array.isArray(w.bodyKeys) ? w.bodyKeys : [])].sort(),
    })),
  });
  return `fx_${createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16)}`;
}

function isWebSocketHeartbeatPayload(rawPayload) {
  const trimmed = String(rawPayload ?? '').trim();
  if (!trimmed) return true;
  if (/^(?:ping|pong|heartbeat|keepalive|2probe|3probe|\d+)$/i.test(trimmed)) return true;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const keys = Object.keys(obj);
        const signalVal = String(obj.type ?? obj.op ?? obj.action ?? obj.event ?? '').trim().toLowerCase();
        if (/^(?:ping|pong|heartbeat|keepalive|ka)$/.test(signalVal)) {
          const nonMetaKeys = keys.filter(k => !/^(?:type|op|action|event|id|ts|timestamp|time|seq)$/i.test(k));
          if (nonMetaKeys.length === 0) return true;
        }
      }
    } catch {}
  }
  return false;
}

/**
 * 提取完整副作用全景摘要（HTTP 写拦截 + WebSocket 出站写帧 + 协议级语义指纹）。
 */
export function extractSideEffectSummary(diagnostics) {
  const httpWrites = extractDryRunIntercepts(diagnostics);
  const rawWs = Array.isArray(diagnostics?.webSocketFrames) ? diagnostics.webSocketFrames : [];
  const wsMutations = [];
  for (const frame of rawWs) {
    if (!frame || frame.direction !== 'sent') continue;
    const payload = typeof frame.payload === 'string'
      ? frame.payload
      : (typeof frame.payloadData === 'string' ? frame.payloadData : '');
    if (isWebSocketHeartbeatPayload(payload)) continue;
    const { bodyKeys, preview } = redactDryRunBody(payload);
    wsMutations.push({
      url: sanitizeReplayUrl(frame.url || '') || String(frame.url || '').slice(0, 200),
      bodyKeys,
      ...(preview ? { preview } : {}),
    });
    if (wsMutations.length >= 10) break;
  }
  const hasMutations = httpWrites.length > 0 || wsMutations.length > 0;
  return {
    hasMutations,
    httpWrites,
    wsMutations,
    ...(hasMutations ? { sideEffectHash: computeSideEffectFingerprint(httpWrites, wsMutations) } : {}),
  };
}
