import { sanitizeReplayUrl } from '../shared/recipe-compiler.mjs';

export const DRY_RUN_INTERCEPT_STATUS = 428;
export const DRY_RUN_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

const SENSITIVE_FIELD_RE = /(?:pass(?:word|wd)?|pwd|secret|token|cookie|auth|api[_-]?key|card|cvv|cvc|ssn|pin|credential)/i;

/**
 * 构造 Web Dry-Run 写请求拦截路由（复用现有 CDP Fetch mockRoutes 通道，零扩展修改）。
 * 用户已显式配置的 mockRoutes 优先匹配，其余 POST/PUT/PATCH/DELETE 写请求在发出到业务服务器前被拦下并记入 diagnostics.capturedRequests。
 */
export function buildDryRunMockRoutes({
  methods = DRY_RUN_METHODS,
  urlPattern = '*',
  existingMockRoutes = [],
} = {}) {
  const userRoutes = Array.isArray(existingMockRoutes) ? existingMockRoutes : [];
  const dryRunRoutes = methods.map(method => ({
    urlPattern,
    method: String(method).toUpperCase(),
    stage: 'request',
    status: DRY_RUN_INTERCEPT_STATUS,
    headers: {
      'content-type': 'application/json',
      'x-aap-dry-run': '1',
    },
    body: {
      aapDryRunIntercepted: true,
      method: String(method).toUpperCase(),
      message: 'Intercepted by AAP Web Dry-Run Shield before reaching remote server.',
    },
    autoCors: true,
  }));
  return [...userRoutes, ...dryRunRoutes].slice(0, 20);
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
  if (typeof value === 'string') return value.slice(0, 120);
  return value;
}

/**
 * 对拦截到的写请求 Body 进行脱敏摘要（抹除密码/Token/卡号等敏感字段）。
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
        safe.append(k, SENSITIVE_FIELD_RE.test(k) ? '[REDACTED]' : v.slice(0, 80));
      }
      if (keys.length > 0) {
        return { bodyKeys: keys, preview: safe.toString().slice(0, 400) };
      }
    } catch {}
  }
  return {
    bodyKeys: [],
    preview: trimmed.replace(/([a-zA-Z0-9_-]*(?:password|token|secret|key)[a-zA-Z0-9_-]*\s*[:=]\s*)([^\s,&"']+)/gi, '$1[REDACTED]').slice(0, 300),
  };
}

/**
 * 从 Native Host diagnostics.capturedRequests 提取被 Dry-Run 拦截的非 GET 写请求 Diff。
 */
export function extractDryRunIntercepts(diagnostics) {
  const captured = Array.isArray(diagnostics?.capturedRequests) ? diagnostics.capturedRequests : [];
  const out = [];
  for (const item of captured) {
    const method = String(item?.method || '').toUpperCase();
    if (!DRY_RUN_METHODS.includes(method)) continue;
    if (Number(item?.status) !== DRY_RUN_INTERCEPT_STATUS) continue;
    const cleanUrl = sanitizeReplayUrl(item?.url || '') || String(item?.url || '').slice(0, 300);
    let origin = '';
    let pathname = '';
    try {
      const parsed = new URL(cleanUrl);
      origin = parsed.origin;
      pathname = parsed.pathname;
    } catch {}
    const { bodyKeys, preview } = redactDryRunBody(item?.postData || '');
    out.push({
      method,
      url: cleanUrl,
      ...(origin ? { origin, pathname } : {}),
      bodyKeys,
      ...(preview ? { preview } : {}),
    });
  }
  return out;
}
