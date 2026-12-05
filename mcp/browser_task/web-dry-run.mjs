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

function parseGraphqlIntent(rawPostData) {
  if (typeof rawPostData !== 'string') return null;
  const trimmed = rawPostData.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { return null; }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  let sawQuery = false;
  let sawMutation = false;
  let operationName = '';
  for (const item of items) {
    if (!item || typeof item !== 'object' || typeof item.query !== 'string') continue;
    if (!operationName && typeof item.operationName === 'string' && item.operationName.trim()) {
      operationName = item.operationName.trim().slice(0, 80);
    }
    const stripped = item.query.replace(/^\s*(?:#[^\r\n]*[\r\n]+|\s+)*/g, '');
    if (/^(?:mutation|subscription)\b/i.test(stripped) || /\bmutation\b\s*[A-Za-z0-9_({]/i.test(stripped)) {
      sawMutation = true;
    } else if (/^(?:query\b|\{)/i.test(stripped)) {
      sawQuery = true;
    }
  }
  if (sawMutation) return { kind: 'mutation', ...(operationName ? { operationName } : {}) };
  if (sawQuery) return { kind: 'query', ...(operationName ? { operationName } : {}) };
  return null;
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
  if (allowReadOnlyQueries && Array.isArray(readOnlyUrlPatterns) && readOnlyUrlPatterns.length > 0) {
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
  // 运行于 Native Host 隔离 node:vm 沙箱（零浏览器 CSP 影响），精准区分 GraphQL query 与真实写请求。
  return `({ request }) => {
    const allowReadOnly = ${Boolean(allowReadOnlyQueries)};
    const readOnlyPatterns = ${patternsJson};
    const ct = String(request.headers?.['content-type'] || '').toLowerCase();
    const resType = String(request.resourceType || '').toLowerCase();
    const rawBody = typeof request.postData === 'string' ? request.postData : '';
    let classification = 'http_write';
    let operationName = '';
    if (ct.includes('multipart/form-data')) {
      classification = 'file_upload';
    } else if (resType === 'ping') {
      classification = 'beacon_write';
    } else if (request.json && typeof request.json === 'object') {
      const items = Array.isArray(request.json) ? request.json : [request.json];
      let sawQuery = false;
      let sawMutation = false;
      for (const item of items) {
        if (!item || typeof item !== 'object' || typeof item.query !== 'string') continue;
        if (!operationName && typeof item.operationName === 'string') operationName = item.operationName.slice(0, 80);
        const stripped = item.query.replace(/^\\s*(?:#[^\\r\\n]*[\\r\\n]+|\\s+)*/g, '');
        if (/^(?:mutation|subscription)\\b/i.test(stripped) || /\\bmutation\\b\\s*[A-Za-z0-9_({]/i.test(stripped)) sawMutation = true;
        else if (/^(?:query\\b|\\{)/i.test(stripped)) sawQuery = true;
      }
      if (sawMutation) classification = 'graphql_mutation';
      else if (sawQuery && allowReadOnly) return { action: 'continue' };
    }
    if (allowReadOnly && classification === 'http_write' && readOnlyPatterns.length > 0) {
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

/**
 * 构造 Web Dry-Run 智能副作用写请求拦截路由（复用现有 CDP Fetch mockRoutes 通道，零扩展修改）。
 * - PUT/PATCH/DELETE：零 IPC 声明式 428 拦截；
 * - POST：当 allowReadOnlyQueries=true 时通过 Native Host VM 沙箱自动放行只读 GraphQL Query 与白名单查询，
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
  return [...userRoutes, ...dryRunRoutes].slice(0, 20);
}

/**
 * 构造只读探索态的物理网络写熔断锁路由（用于 browser_extract 自由只读探查期间）。
 * 在 CDP Fetch 协议层硬阻断任何意外出站写请求（返回 403），确保只读探查绝不修改业务后端。
 */
export function buildReadOnlyNetworkShieldRoutes({
  urlPattern = '*',
  existingMockRoutes = [],
  allowReadOnlyQueries = true,
  readOnlyUrlPatterns = [],
} = {}) {
  const userRoutes = Array.isArray(existingMockRoutes) ? existingMockRoutes : [];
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
    if (method === 'POST' && allowReadOnlyQueries) {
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
  return [...userRoutes, ...shieldRoutes].slice(0, 20);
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
  if (trimmed.includes('=') && !trimmed.includes('\n')) {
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

function extractRequestsByStatus(diagnostics, targetStatus) {
  const captured = Array.isArray(diagnostics?.capturedRequests) ? diagnostics.capturedRequests : [];
  const out = [];
  for (const item of captured) {
    const method = String(item?.method || '').toUpperCase();
    if (!DRY_RUN_METHODS.includes(method)) continue;
    if (Number(item?.status) !== targetStatus) continue;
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
  return extractRequestsByStatus(diagnostics, DRY_RUN_INTERCEPT_STATUS);
}

/**
 * 提取只读网络写熔断锁（403）拦截到的意外出站写请求。
 */
export function extractReadOnlyBlockedWrites(diagnostics) {
  return extractRequestsByStatus(diagnostics, READ_ONLY_SHIELD_STATUS);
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

/**
 * 提取完整副作用全景摘要（HTTP 写拦截 + WebSocket 出站写帧 + 协议级语义指纹）。
 */
export function extractSideEffectSummary(diagnostics) {
  const httpWrites = extractDryRunIntercepts(diagnostics);
  const rawWs = Array.isArray(diagnostics?.webSocketFrames) ? diagnostics.webSocketFrames : [];
  const wsMutations = [];
  for (const frame of rawWs) {
    if (!frame || frame.direction !== 'sent') continue;
    const payload = typeof frame.payload === 'string' ? frame.payload : '';
    if (!payload.trim() || /^(?:ping|pong|heartbeat|\d+)$/i.test(payload.trim())) continue;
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
