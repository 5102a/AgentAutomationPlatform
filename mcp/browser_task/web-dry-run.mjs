import { createHash } from 'node:crypto';
import { sanitizeReplayUrl } from '../shared/recipe-compiler.mjs';

export const DRY_RUN_INTERCEPT_STATUS = 428;
export const READ_ONLY_SHIELD_STATUS = 403;
export const DRY_RUN_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

const SENSITIVE_FIELD_RE = /(?:pass(?:word|wd)?|pwd|secret|token|cookie|auth|api[_-]?key|card|cvv|cvc|ssn|pin|credential)/i;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b/g;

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
  return { mutating: true, classification: 'http_write' };
}

function buildSmartPostGuardHandler({ status, headerKey, message, allowReadOnlyQueries, readOnlyUrlPatterns }) {
  const patternsJson = JSON.stringify(
    Array.isArray(readOnlyUrlPatterns) ? readOnlyUrlPatterns.filter(p => typeof p === 'string' && p.trim()).slice(0, 16) : [],
  );
  // 运行于 Native Host 隔离 node:vm 沙箱（零浏览器 CSP 影响），复用 inspectGraphqlPayload 单一事实源避免漂移。
  return `({ request }) => {
    const allowReadOnly = ${Boolean(allowReadOnlyQueries)};
    const readOnlyPatterns = ${patternsJson};
    const inspectGraphqlPayload = ${inspectGraphqlPayload.toString()};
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
    });
    const { bodyKeys, preview } = redactDryRunBody(item?.postData || '');
    out.push({
      method,
      url: cleanUrl,
      ...(origin ? { origin, pathname } : {}),
      classification: classified.classification,
      ...(classified.operationName ? { operationName: classified.operationName } : {}),
      bodyKeys,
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
