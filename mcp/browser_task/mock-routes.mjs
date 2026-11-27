export const maxMockRoutesBytes = 65536;
export const maxMockRoutesCount = 20;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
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
        if (!/^[!#$%&'*+.^_`|~0-9a-z-]{1,128}$/i.test(k) || typeof v !== 'string' || v.length > 1024) {
          throw new Error(`mockRoutes[${idx}].headers contains an invalid entry: ${k}`);
        }
        headers[k.toLowerCase()] = v;
      }
    }
    if (!headers['content-type']) headers['content-type'] = contentType;
    return {
      urlPattern,
      ...(method ? { method } : {}),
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
