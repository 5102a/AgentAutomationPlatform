import vm from 'node:vm';

export const maxMockRoutesBytes = 262_144;
export const maxMockRoutesCount = 20;
export const maxMockHandlerChars = 16_384;
export const maxMockBodyBytes = 700_000;
export const defaultMockHandlerTimeoutMs = 500;
export const allowedMockStages = new Set(['request', 'response', 'both']);
export const allowedMockFailReasons = new Set([
  'Failed', 'Aborted', 'TimedOut', 'AccessDenied', 'ConnectionClosed',
  'ConnectionReset', 'ConnectionRefused', 'ConnectionAborted', 'ConnectionFailed',
  'NameNotResolved', 'InternetDisconnected',
]);

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9a-z-]{1,128}$/i;
const HOP_OR_ENCODING_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

export function matchWildcard(pattern, value) {
  const escaped = String(pattern ?? '').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp('^' + escaped + '$').test(String(value ?? ''));
}

export function matchUrlPattern(pattern, url) {
  return matchWildcard(pattern, url);
}

export function normalizeHeadersObject(rawHeaders, label = 'headers') {
  if (!isPlainObject(rawHeaders)) throw new Error(`${label} must be an object.`);
  const entries = Object.entries(rawHeaders);
  if (entries.length > 64) throw new Error(`${label} has too many entries (max 64).`);
  const out = {};
  for (const [k, v] of entries) {
    if (!HEADER_NAME_RE.test(k) || typeof v !== 'string' || v.length > 4096) {
      throw new Error(`${label} contains an invalid entry: ${k}`);
    }
    out[k.toLowerCase()] = v;
  }
  return out;
}

export function lowercaseHeaders(headers) {
  const out = {};
  if (!headers) return out;
  if (Array.isArray(headers)) {
    for (const item of headers) {
      if (!item || typeof item.name !== 'string') continue;
      const key = item.name.toLowerCase();
      const val = String(item.value ?? '');
      out[key] = Object.hasOwn(out, key) ? `${out[key]}, ${val}` : val;
    }
    return out;
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined || v === null) continue;
      out[k.toLowerCase()] = String(v);
    }
  }
  return out;
}

export function sanitizeFulfillHeaders(headers, { defaultContentType, forceContentType } = {}) {
  const out = {};
  if (headers) {
    const entries = Array.isArray(headers)
      ? headers.filter(h => h && typeof h.name === 'string').map(h => [h.name, String(h.value ?? '')])
      : Object.entries(headers);
    for (const [k, v] of entries) {
      if (!HEADER_NAME_RE.test(k)) continue;
      const lower = k.toLowerCase();
      if (HOP_OR_ENCODING_HEADERS.has(lower)) continue;
      out[lower] = String(v ?? '');
    }
  }
  if (forceContentType) {
    out['content-type'] = forceContentType;
  } else if (!out['content-type'] && defaultContentType) {
    out['content-type'] = defaultContentType;
  }
  return out;
}

export function isCrossOriginRequest(reqUrl, reqOrigin) {
  if (typeof reqOrigin !== 'string') return false;
  const origin = reqOrigin.trim();
  if (!origin) return false;
  if (origin === 'null') return true;
  try {
    const targetOrigin = new URL(String(reqUrl || '')).origin;
    const sourceOrigin = new URL(origin).origin;
    return Boolean(targetOrigin && sourceOrigin && targetOrigin !== sourceOrigin);
  } catch {
    return false;
  }
}

export function applyAutoCorsHeaders(responseHeaders, request, autoCors = true) {
  const out = { ...responseHeaders };
  if (autoCors === false) return out;
  const lowerReq = lowercaseHeaders(request?.headers);
  const origin = lowerReq.origin?.trim();
  if (!isCrossOriginRequest(request?.url, origin)) return out;
  if (!Object.hasOwn(out, 'access-control-allow-origin')) {
    out['access-control-allow-origin'] = origin;
    if (origin !== 'null' && !Object.hasOwn(out, 'access-control-allow-credentials')) {
      out['access-control-allow-credentials'] = 'true';
    }
    const existingVary = out.vary || '';
    const varyParts = existingVary.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    if (!varyParts.includes('origin')) {
      out.vary = existingVary ? `${existingVary}, Origin` : 'Origin';
    }
  }
  return out;
}

export function buildCorsPreflightDecision(routes, requestCtx) {
  if (String(requestCtx?.method || '').toUpperCase() !== 'OPTIONS') return null;
  const lowerReq = lowercaseHeaders(requestCtx?.headers);
  const origin = lowerReq.origin?.trim();
  const acrm = (lowerReq['access-control-request-method'] || '').trim().toUpperCase();
  if (!acrm || !isCrossOriginRequest(requestCtx?.url, origin)) return null;
  const matchedIdx = routes.findIndex(route => {
    if (route.autoCors === false) return false;
    const stage = route.stage || 'request';
    if (stage === 'response') return false;
    if (!matchUrlPattern(route.urlPattern, requestCtx.url)) return false;
    if (route.method && route.method !== acrm) return false;
    return true;
  });
  if (matchedIdx < 0) return null;
  const acrh = (lowerReq['access-control-request-headers'] || '').trim();
  const methods = [...new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', acrm])];
  const headers = {
    'access-control-allow-origin': origin,
    ...(origin !== 'null' ? { 'access-control-allow-credentials': 'true' } : {}),
    'access-control-allow-methods': methods.join(', '),
    'access-control-allow-headers': acrh || 'content-type, authorization',
    'access-control-max-age': '600',
    vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
  };
  return {
    action: 'fulfill',
    corsPreflight: true,
    status: 204,
    headers,
    body: '',
    matchedPattern: routes[matchedIdx].urlPattern,
    routeIndex: matchedIdx,
  };
}

export function jsonSubsetMatch(expected, actual) {
  if (expected === null || typeof expected !== 'object') {
    return actual === expected;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    for (let i = 0; i < expected.length; i++) {
      if (!jsonSubsetMatch(expected[i], actual[i])) return false;
    }
    return true;
  }
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false;
  for (const [key, val] of Object.entries(expected)) {
    if (!Object.hasOwn(actual, key)) return false;
    if (!jsonSubsetMatch(val, actual[key])) return false;
  }
  return true;
}

export function tryParseJson(text) {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const first = trimmed[0];
  if (first !== '{' && first !== '[' && first !== '"' && first !== '-' && !(first >= '0' && first <= '9')
      && trimmed !== 'true' && trimmed !== 'false' && trimmed !== 'null') {
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

export function matchMockRouteCondition(route, request, compiledRegex) {
  if (!matchUrlPattern(route.urlPattern, request.url)) return false;
  const reqMethod = String(request.method || 'GET').toUpperCase();
  if (route.method && route.method !== reqMethod) return false;
  if (route.requestHeaders) {
    const lowerReq = lowercaseHeaders(request.headers);
    for (const [headerName, pattern] of Object.entries(route.requestHeaders)) {
      if (!Object.hasOwn(lowerReq, headerName)) return false;
      const actual = lowerReq[headerName];
      if (pattern === '*') continue;
      if (pattern.includes('*')) {
        if (!matchWildcard(pattern, actual)) return false;
      } else if (actual !== pattern) {
        return false;
      }
    }
  }
  const postData = typeof request.postData === 'string'
    ? request.postData
    : (typeof request.body === 'string' ? request.body : '');
  if (route.requestBodyContains !== undefined) {
    if (!postData.includes(route.requestBodyContains)) return false;
  }
  if (route.requestBodyRegex !== undefined) {
    const regex = compiledRegex ?? new RegExp(route.requestBodyRegex);
    if (!regex.test(postData)) return false;
  }
  if (route.requestBodyJson !== undefined) {
    const parsed = request.json !== undefined ? request.json : tryParseJson(postData);
    if (parsed === undefined || !jsonSubsetMatch(route.requestBodyJson, parsed)) return false;
  }
  return true;
}

/**
 * 在隔离 node:vm 沙箱中预编译编码拦截器（支持箭头函数、function 表达式或函数体语句）。
 * 运行于 Node.js 侧而非浏览器扩展内，完全不受 Chrome MV3 CSP / 页面 CSP / CORS 限制，
 * 同时屏蔽 process/require/fs/eval，避免误写代码或死循环拖垮 Native Host。
 */
export function compileMockHandler(code, { timeoutMs = defaultMockHandlerTimeoutMs } = {}) {
  const source = typeof code === 'string' ? code.trim() : '';
  if (!source) throw new Error('mock handler must be a non-empty JavaScript string.');
  if (source.length > maxMockHandlerChars) {
    throw new Error(`mock handler exceeds ${maxMockHandlerChars} chars.`);
  }

  // 先尝试作为函数表达式编译；若语法不是合法表达式，则退化为函数体语句包裹。
  let wrappedSource;
  let isExpression = false;
  try {
    new vm.Script(`(${source})`, { filename: 'aap-mock-handler.js' });
    wrappedSource = `(${source})`;
    isExpression = true;
  } catch {
    try {
      new vm.Script(`(function(ctx) { const { phase, request, response, state } = ctx;\n${source}\n})`, {
        filename: 'aap-mock-handler.js',
      });
      wrappedSource = `(function(ctx) { const { phase, request, response, state } = ctx;\n${source}\n})`;
    } catch (syntaxErr) {
      throw new Error(`Invalid mock handler syntax: ${syntaxErr?.message || syntaxErr}`);
    }
  }

  // 在隔离沙箱编译并验证表达式确实求值为函数（不提供宿主 globals，且禁止 eval/Function 代码生成）。
  const probeContext = createSandboxContext();
  const probeFn = new vm.Script(wrappedSource, { filename: 'aap-mock-handler.js' }).runInContext(probeContext, {
    timeout: Math.min(timeoutMs, 200),
  });
  if (typeof probeFn !== 'function') {
    if (isExpression) {
      // 用户可能写了单一表达式（如对象字面量或条件表达式），改用函数体形式若也不合法则报错。
      throw new Error('mock handler must evaluate to a function (e.g. "({ request, response }) => ({ status: 200, body: ... })") or a function body with return.');
    }
    throw new Error('mock handler must be a JavaScript function.');
  }

  return {
    source,
    wrappedSource,
    script: new vm.Script(wrappedSource, { filename: 'aap-mock-handler.js' }),
  };
}

function createSandboxContext() {
  const sandbox = Object.create(null);
  sandbox.URL = URL;
  sandbox.URLSearchParams = URLSearchParams;
  sandbox.TextEncoder = TextEncoder;
  sandbox.TextDecoder = TextDecoder;
  sandbox.atob = atob;
  sandbox.btoa = btoa;
  return vm.createContext(sandbox, {
    name: 'aap-mock-handler-sandbox',
    codeGeneration: { strings: false, wasm: false },
  });
}

export function normalizeMockRoutes(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxMockRoutesCount) {
    throw new Error(`mockRoutes must be a non-empty array with at most ${maxMockRoutesCount} routes.`);
  }
  const normalized = value.map((route, idx) => {
    if (!isPlainObject(route)) throw new Error(`mockRoutes[${idx}] must be an object.`);
    const urlPattern = typeof route.urlPattern === 'string' ? route.urlPattern.trim() : '';
    if (!urlPattern || urlPattern.length > 512) {
      throw new Error(`mockRoutes[${idx}].urlPattern must be a non-empty string (<= 512 chars).`);
    }
    const method = route.method === undefined ? undefined : String(route.method).trim().toUpperCase();
    if (method !== undefined && !/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(method)) {
      throw new Error(`mockRoutes[${idx}].method is invalid: ${route.method}`);
    }
    const stage = route.stage === undefined ? 'request' : String(route.stage).trim().toLowerCase();
    if (!allowedMockStages.has(stage)) {
      throw new Error(`mockRoutes[${idx}].stage must be one of: request, response, both.`);
    }
    let requestHeaders;
    if (route.requestHeaders !== undefined) {
      if (!isPlainObject(route.requestHeaders)) {
        throw new Error(`mockRoutes[${idx}].requestHeaders must be an object.`);
      }
      const entries = Object.entries(route.requestHeaders);
      if (entries.length > 20) {
        throw new Error(`mockRoutes[${idx}].requestHeaders exceeds max 20 entries.`);
      }
      requestHeaders = {};
      for (const [k, v] of entries) {
        if (!HEADER_NAME_RE.test(k) || typeof v !== 'string' || v.length > 1024) {
          throw new Error(`mockRoutes[${idx}].requestHeaders contains an invalid entry: ${k}`);
        }
        requestHeaders[k.toLowerCase()] = v;
      }
    }
    let requestBodyContains;
    if (route.requestBodyContains !== undefined) {
      if (typeof route.requestBodyContains !== 'string' || route.requestBodyContains.length === 0 || route.requestBodyContains.length > 2048) {
        throw new Error(`mockRoutes[${idx}].requestBodyContains must be a non-empty string (<= 2048 chars).`);
      }
      requestBodyContains = route.requestBodyContains;
    }
    let requestBodyRegex;
    if (route.requestBodyRegex !== undefined) {
      if (typeof route.requestBodyRegex !== 'string' || route.requestBodyRegex.length === 0 || route.requestBodyRegex.length > 512) {
        throw new Error(`mockRoutes[${idx}].requestBodyRegex must be a non-empty string (<= 512 chars).`);
      }
      try {
        new RegExp(route.requestBodyRegex);
      } catch (err) {
        throw new Error(`mockRoutes[${idx}].requestBodyRegex is invalid: ${err?.message || err}`);
      }
      requestBodyRegex = route.requestBodyRegex;
    }
    let requestBodyJson;
    if (route.requestBodyJson !== undefined) {
      if (route.requestBodyJson === null || (typeof route.requestBodyJson !== 'object' && typeof route.requestBodyJson !== 'string' && typeof route.requestBodyJson !== 'number' && typeof route.requestBodyJson !== 'boolean')) {
        throw new Error(`mockRoutes[${idx}].requestBodyJson must be a valid JSON value.`);
      }
      requestBodyJson = JSON.parse(JSON.stringify(route.requestBodyJson));
    }
    let handler;
    if (route.handler !== undefined) {
      const compiled = compileMockHandler(route.handler);
      handler = compiled.source;
    }
    let autoCors;
    if (route.autoCors !== undefined) {
      if (typeof route.autoCors !== 'boolean') {
        throw new Error(`mockRoutes[${idx}].autoCors must be a boolean.`);
      }
      if (route.autoCors === false) autoCors = false;
    }
    const delayMs = route.delayMs === undefined ? undefined : Number(route.delayMs);
    if (delayMs !== undefined && (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 15_000)) {
      throw new Error(`mockRoutes[${idx}].delayMs must be an integer between 0 and 15000.`);
    }
    const failReason = route.failReason === undefined ? undefined : String(route.failReason).trim();
    if (failReason !== undefined && !allowedMockFailReasons.has(failReason)) {
      throw new Error(`mockRoutes[${idx}].failReason is invalid: ${route.failReason}`);
    }
    const status = route.status === undefined ? 200 : Number(route.status);
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      throw new Error(`mockRoutes[${idx}].status must be an HTTP status integer (100-599).`);
    }
    const isJsonBody = route.body !== undefined && typeof route.body !== 'string';
    const bodyText = route.body === undefined
      ? ''
      : (typeof route.body === 'string' ? route.body : JSON.stringify(route.body));
    const contentType = typeof route.contentType === 'string' && route.contentType.trim()
      ? route.contentType.trim()
      : (isJsonBody ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8');
    const headers = {};
    if (route.headers !== undefined) {
      if (!isPlainObject(route.headers)) throw new Error(`mockRoutes[${idx}].headers must be an object.`);
      for (const [k, v] of Object.entries(route.headers)) {
        if (!HEADER_NAME_RE.test(k) || typeof v !== 'string' || v.length > 1024) {
          throw new Error(`mockRoutes[${idx}].headers contains an invalid entry: ${k}`);
        }
        headers[k.toLowerCase()] = v;
      }
    }
    if (!headers['content-type']) headers['content-type'] = contentType;
    return {
      urlPattern,
      ...(method ? { method } : {}),
      ...(stage !== 'request' ? { stage } : {}),
      ...(requestHeaders ? { requestHeaders } : {}),
      ...(requestBodyContains !== undefined ? { requestBodyContains } : {}),
      ...(requestBodyRegex !== undefined ? { requestBodyRegex } : {}),
      ...(requestBodyJson !== undefined ? { requestBodyJson } : {}),
      ...(handler !== undefined ? { handler } : {}),
      ...(autoCors === false ? { autoCors: false } : {}),
      ...(delayMs ? { delayMs } : {}),
      ...(failReason ? { failReason } : {}),
      status,
      headers,
      body: bodyText,
    };
  });
  if (Buffer.byteLength(JSON.stringify(normalized)) > maxMockRoutesBytes) {
    throw new Error(`mockRoutes payload exceeds ${maxMockRoutesBytes} bytes.`);
  }
  return normalized;
}

export function hasAdvancedMockRoutes(routes) {
  if (!Array.isArray(routes)) return false;
  return routes.some(r => Boolean(
    (r.stage && r.stage !== 'request')
    || r.handler !== undefined
    || r.requestHeaders !== undefined
    || r.requestBodyContains !== undefined
    || r.requestBodyRegex !== undefined
    || r.requestBodyJson !== undefined
  ));
}

export function stripMockRoutesForExtension(routes) {
  return routes.map(({ handler, ...rest }) => ({
    ...rest,
    ...(handler !== undefined ? { hasHandler: true } : {}),
  }));
}

function buildRequestContext(rawRequest) {
  const urlStr = String(rawRequest?.url || '');
  let pathname = '';
  let search = '';
  let query = {};
  try {
    const parsed = new URL(urlStr);
    pathname = parsed.pathname;
    search = parsed.search;
    query = Object.fromEntries(parsed.searchParams.entries());
  } catch {
    // Non-standard or relative URL
  }
  const postData = typeof rawRequest?.postData === 'string'
    ? rawRequest.postData
    : (typeof rawRequest?.body === 'string' ? rawRequest.body : '');
  const rawHeaders = isPlainObject(rawRequest?.headers) ? { ...rawRequest.headers } : {};
  const headers = lowercaseHeaders(rawHeaders);
  return {
    url: urlStr,
    pathname,
    search,
    query,
    method: String(rawRequest?.method || 'GET').toUpperCase(),
    headers,
    rawHeaders,
    body: postData,
    postData,
    json: tryParseJson(postData),
    ...(rawRequest?.resourceType ? { resourceType: String(rawRequest.resourceType) } : {}),
  };
}

function isTextualContentType(contentType) {
  if (!contentType) return true;
  const ct = contentType.toLowerCase();
  return ct.startsWith('text/')
    || ct.includes('json')
    || ct.includes('javascript')
    || ct.includes('xml')
    || ct.includes('html')
    || ct.includes('svg')
    || ct.includes('x-www-form-urlencoded');
}

function buildResponseContext(rawResponse) {
  if (!rawResponse) return null;
  const rawHeaders = Array.isArray(rawResponse.headers) ? rawResponse.headers : [];
  const headers = lowercaseHeaders(rawResponse.headers);
  const contentType = headers['content-type'] || '';
  let body = '';
  let bodyBase64;
  if (typeof rawResponse.body === 'string') {
    if (rawResponse.base64Encoded) {
      bodyBase64 = rawResponse.body;
      if (isTextualContentType(contentType)) {
        try {
          body = Buffer.from(rawResponse.body, 'base64').toString('utf8');
        } catch {
          body = '';
        }
      }
    } else {
      body = rawResponse.body;
    }
  }
  return {
    status: Number.isInteger(rawResponse.status) ? rawResponse.status : 0,
    statusText: String(rawResponse.statusText ?? ''),
    headers,
    rawHeaders,
    body,
    json: tryParseJson(body),
    base64Encoded: Boolean(rawResponse.base64Encoded),
    ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
    ...(rawResponse.errorReason ? { errorReason: String(rawResponse.errorReason) } : {}),
    ...(rawResponse.truncated ? { truncated: true } : {}),
    ...(rawResponse.bodyUnavailable ? { bodyUnavailable: true } : {}),
  };
}

function parseDelay(rawDelay, fallback = 0) {
  if (rawDelay === undefined) return fallback;
  const n = Number(rawDelay);
  if (!Number.isInteger(n) || n < 0 || n > 15_000) {
    throw new Error(`Invalid delayMs returned by handler: ${rawDelay}`);
  }
  return n;
}

function parseStatus(rawStatus, fallback) {
  if (rawStatus === undefined) return fallback;
  const n = Number(rawStatus);
  if (!Number.isInteger(n) || n < 100 || n > 599) {
    throw new Error(`Invalid status returned by handler: ${rawStatus}`);
  }
  return n;
}

function normalizeHandlerDecision(result, { route, routeIndex, phase, requestCtx, responseCtx }) {
  if (result === null || result === undefined || result === false) {
    return null; // 未命中，继续匹配后续路由
  }
  if (result === true) {
    if (route.failReason) {
      return {
        action: 'fail',
        failReason: route.failReason,
        ...(route.delayMs ? { delayMs: route.delayMs } : {}),
        matchedPattern: route.urlPattern,
        routeIndex,
      };
    }
    return {
      action: 'fulfill',
      status: route.status ?? 200,
      headers: applyAutoCorsHeaders(sanitizeFulfillHeaders(route.headers), requestCtx, route.autoCors !== false),
      body: route.body ?? '',
      ...(route.delayMs ? { delayMs: route.delayMs } : {}),
      matchedPattern: route.urlPattern,
      routeIndex,
    };
  }
  if (typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('mock handler must return boolean, null/undefined, or a decision object.');
  }

  let action = typeof result.action === 'string' ? result.action.trim() : '';
  if (!action) {
    if (result.failReason !== undefined) action = 'fail';
    else if (result.status !== undefined || result.body !== undefined || result.bodyBase64 !== undefined) action = 'fulfill';
    else if (phase === 'request' && (result.url !== undefined || result.method !== undefined || result.postData !== undefined || result.headers !== undefined)) action = 'modifyRequest';
    else if (phase === 'response' && result.headers !== undefined) action = 'continue';
    else action = 'continue';
  }

  if (action === 'pass' || action === 'skip') {
    return null;
  }

  if (action === 'fail') {
    const failReason = String(result.failReason || route.failReason || 'Failed').trim();
    if (!allowedMockFailReasons.has(failReason)) {
      throw new Error(`Invalid failReason returned by handler: ${failReason}`);
    }
    const delayMs = parseDelay(result.delayMs, route.delayMs ?? 0);
    return {
      action: 'fail',
      failReason,
      ...(delayMs ? { delayMs } : {}),
      matchedPattern: route.urlPattern,
      routeIndex,
    };
  }

  if (action === 'continue' || action === 'modifyRequest') {
    if (phase === 'request') {
      const requestOverride = {};
      if (result.url !== undefined) {
        const nextUrl = String(result.url).trim();
        if (!/^https?:\/\//i.test(nextUrl)) throw new Error('modifyRequest url must be http(s).');
        requestOverride.url = nextUrl;
      }
      if (result.method !== undefined) {
        const nextMethod = String(result.method).trim().toUpperCase();
        if (!/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(nextMethod)) {
          throw new Error(`Invalid method returned by handler: ${result.method}`);
        }
        requestOverride.method = nextMethod;
      }
      if (result.headers !== undefined) {
        requestOverride.headers = normalizeHeadersObject(result.headers, 'handler request headers');
      }
      if (result.postData !== undefined || result.body !== undefined) {
        const rawBody = result.postData !== undefined ? result.postData : result.body;
        const bodyStr = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody);
        if (Buffer.byteLength(bodyStr, 'utf8') > maxMockBodyBytes) {
          throw new Error(`Modified request body exceeds ${maxMockBodyBytes} bytes.`);
        }
        requestOverride.postData = bodyStr;
      }
      const hasOverride = Object.keys(requestOverride).length > 0;
      return {
        action: 'continue',
        ...(hasOverride ? { requestOverride, matchedPattern: route.urlPattern, routeIndex } : {}),
      };
    }
    // response phase continueResponse
    const responseOverride = {};
    if (result.status !== undefined) {
      responseOverride.status = parseStatus(result.status, responseCtx?.status || 200);
    }
    if (result.headers !== undefined) {
      responseOverride.headers = normalizeHeadersObject(result.headers, 'handler response headers');
    }
    const hasOverride = Object.keys(responseOverride).length > 0;
    return {
      action: 'continue',
      ...(hasOverride ? { responseOverride, matchedPattern: route.urlPattern, routeIndex } : {}),
    };
  }

  if (action === 'fulfill') {
    const defaultStatus = phase === 'response' && responseCtx?.status >= 100
      ? responseCtx.status
      : (route.status ?? 200);
    const status = parseStatus(result.status, defaultStatus);
    const delayMs = parseDelay(result.delayMs, route.delayMs ?? 0);
    const hasBase64 = typeof result.bodyBase64 === 'string';
    let body = '';
    let bodyBase64;
    let isJsonBody = false;
    if (hasBase64) {
      if (result.bodyBase64.length > Math.ceil(maxMockBodyBytes * 1.4)) {
        throw new Error(`Mock response bodyBase64 exceeds limit.`);
      }
      bodyBase64 = result.bodyBase64;
    } else if (result.body !== undefined) {
      isJsonBody = typeof result.body !== 'string';
      body = isJsonBody ? JSON.stringify(result.body) : result.body;
      if (Buffer.byteLength(body, 'utf8') > maxMockBodyBytes) {
        throw new Error(`Mock response body exceeds ${maxMockBodyBytes} bytes.`);
      }
    } else if (phase === 'response' && responseCtx) {
      if (responseCtx.bodyBase64 && !responseCtx.body) {
        bodyBase64 = responseCtx.bodyBase64;
      } else {
        body = responseCtx.body;
      }
    } else {
      body = route.body ?? '';
    }

    const explicitContentType = typeof result.contentType === 'string' && result.contentType.trim()
      ? result.contentType.trim()
      : undefined;
    const baseHeaders = result.headers !== undefined
      ? normalizeHeadersObject(result.headers, 'handler response headers')
      : (phase === 'response' && responseCtx ? responseCtx.headers : route.headers);
    const defaultContentType = explicitContentType
      ?? (isJsonBody ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8');
    const headers = applyAutoCorsHeaders(
      sanitizeFulfillHeaders(baseHeaders, {
        defaultContentType,
        ...(explicitContentType ? { forceContentType: explicitContentType } : (isJsonBody && result.headers === undefined ? { forceContentType: 'application/json; charset=utf-8' } : {})),
      }),
      requestCtx,
      route.autoCors !== false,
    );

    return {
      action: 'fulfill',
      status,
      headers,
      ...(bodyBase64 !== undefined ? { bodyBase64 } : { body }),
      ...(delayMs ? { delayMs } : {}),
      matchedPattern: route.urlPattern,
      routeIndex,
    };
  }

  throw new Error(`Unsupported mock handler action: ${action}`);
}

/**
 * 为单个任务构建持久化 Mock 路由评估器（持有独立 vm 沙箱与跨请求共享 state）。
 */
export function createMockRouteEvaluator(routes, { timeoutMs = defaultMockHandlerTimeoutMs } = {}) {
  const normalized = normalizeMockRoutes(routes);
  const context = createSandboxContext();
  // 在沙箱内部 Realm 初始化 state，避免向宿主泄漏跨 Realm 对象引用。
  vm.runInContext('var __aapMockState = {};', context, { timeout: 100 });
  const invokeScript = new vm.Script(
    `(() => {
      const data = JSON.parse(__aapRunMockPayload);
      data.state = __aapMockState;
      const out = __aapRunMockFn(data);
      if (out === undefined) return undefined;
      return JSON.stringify(out);
    })()`,
    { filename: 'aap-mock-invoke.js' },
  );

  const compiled = normalized.map(route => ({
    route,
    stage: route.stage ?? 'request',
    regex: route.requestBodyRegex !== undefined ? new RegExp(route.requestBodyRegex) : undefined,
    handlerFn: route.handler !== undefined
      ? compileMockHandler(route.handler, { timeoutMs }).script.runInContext(context, { timeout: Math.min(timeoutMs, 200) })
      : undefined,
  }));

  function invokeHandler(fn, payload) {
    // 通过 JSON 序列化把 request/response 传入沙箱 Realm，并把结果序列化取回，实现完全 Realm 隔离。
    const payloadJson = JSON.stringify(payload);
    context.__aapRunMockFn = fn;
    context.__aapRunMockPayload = payloadJson;
    try {
      const rawOut = invokeScript.runInContext(context, { timeout: timeoutMs });
      return rawOut === undefined ? undefined : JSON.parse(rawOut);
    } finally {
      delete context.__aapRunMockFn;
      delete context.__aapRunMockPayload;
    }
  }

  return {
    routes: normalized,
    evaluate({ phase = 'request', request, response = null }) {
      const effectivePhase = phase === 'response' ? 'response' : 'request';
      const requestCtx = buildRequestContext(request);
      const responseCtx = effectivePhase === 'response' ? buildResponseContext(response) : null;

      const isCorsPreflight = effectivePhase === 'request'
        && requestCtx.method === 'OPTIONS'
        && Boolean(requestCtx.headers['access-control-request-method'])
        && isCrossOriginRequest(requestCtx.url, requestCtx.headers.origin);

      for (let i = 0; i < compiled.length; i++) {
        const entry = compiled[i];
        if (entry.stage !== 'both' && entry.stage !== effectivePhase) continue;
        // 跨域 OPTIONS 预检不应被省略 method 的静态路由误返回业务体；仅由显式 method:"OPTIONS" 或 handler 路由接管。
        if (isCorsPreflight && entry.route.autoCors !== false && !entry.handlerFn && entry.route.method !== 'OPTIONS') {
          continue;
        }
        if (!matchMockRouteCondition(entry.route, requestCtx, entry.regex)) continue;

        if (!entry.handlerFn) {
          if (entry.route.failReason) {
            return {
              action: 'fail',
              failReason: entry.route.failReason,
              ...(entry.route.delayMs ? { delayMs: entry.route.delayMs } : {}),
              matchedPattern: entry.route.urlPattern,
              routeIndex: i,
            };
          }
          return {
            action: 'fulfill',
            status: entry.route.status ?? 200,
            headers: applyAutoCorsHeaders(sanitizeFulfillHeaders(entry.route.headers), requestCtx, entry.route.autoCors !== false),
            body: entry.route.body ?? '',
            ...(entry.route.delayMs ? { delayMs: entry.route.delayMs } : {}),
            matchedPattern: entry.route.urlPattern,
            routeIndex: i,
          };
        }

        try {
          const rawDecision = invokeHandler(entry.handlerFn, {
            phase: effectivePhase,
            request: requestCtx,
            response: responseCtx,
          });
          const decision = normalizeHandlerDecision(rawDecision, {
            route: entry.route,
            routeIndex: i,
            phase: effectivePhase,
            requestCtx,
            responseCtx,
          });
          if (decision !== null) {
            if (isCorsPreflight && decision.action === 'continue' && !decision.requestOverride) {
              continue;
            }
            return decision;
          }
        } catch (error) {
          return {
            action: 'fail',
            failReason: 'Failed',
            handlerError: String(error?.message || error).slice(0, 500),
            matchedPattern: entry.route.urlPattern,
            routeIndex: i,
          };
        }
      }

      if (isCorsPreflight) {
        const preflight = buildCorsPreflightDecision(normalized, requestCtx);
        if (preflight) return preflight;
      }

      return { action: 'continue' };
    },
  };
}
