/**
 * WebArena-Verified 零侵入 HAR 1.2 透明反向代理录制器（纯 node:http，零第三方依赖）。
 *
 * 作用：在不污染 AAP 生产运行时源码的前提下，为 WebArena-Verified 官方 NetworkEventEvaluator
 * 原生录制 100% 标准 HAR 1.2（包含完整 request headers、POST/PUT postData、response status/headers/
 * redirectURL/cookies 及 JSON response.content），直接喂给 `uvx webarena-verified eval-tasks` 判分。
 */
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { gunzipSync, inflateSync, brotliDecompressSync } from 'node:zlib';

const STATIC_EXT_RE = /\.(?:css|js|png|jpe?g|gif|svg|woff2?|ttf|eot|ico|webp|map)$/i;
const MAX_RECORDED_BODY_BYTES = 512 * 1024;

function parseSetCookieHeaders(rawCookies) {
  const list = Array.isArray(rawCookies) ? rawCookies : (rawCookies ? [rawCookies] : []);
  const parsed = [];
  for (const raw of list) {
    const firstPart = String(raw || '').split(';', 1)[0];
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx <= 0) continue;
    parsed.push({
      name: firstPart.slice(0, eqIdx).trim(),
      value: firstPart.slice(eqIdx + 1).trim(),
    });
  }
  return parsed;
}

function toHarHeaders(rawHeaders = {}) {
  const out = [];
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) out.push({ name, value: String(item) });
    } else {
      out.push({ name, value: String(value) });
    }
  }
  return out;
}

function parseQueryString(urlObj) {
  const out = [];
  for (const [name, value] of urlObj.searchParams.entries()) {
    out.push({ name, value });
  }
  return out;
}

function decodeResponseText(buf, contentEncoding = '') {
  if (!buf || buf.length === 0) return '';
  let raw = buf;
  const enc = String(contentEncoding || '').toLowerCase();
  try {
    if (enc.includes('gzip')) raw = gunzipSync(buf);
    else if (enc.includes('br')) raw = brotliDecompressSync(buf);
    else if (enc.includes('deflate')) raw = inflateSync(buf);
  } catch {
    raw = buf;
  }
  return raw.subarray(0, MAX_RECORDED_BODY_BYTES).toString('utf8');
}

function shouldRecordBody(mimeType = '') {
  const m = String(mimeType || '').toLowerCase();
  return m.includes('json') || m.includes('javascript') || m.includes('text/') || m.includes('xml') || m.includes('x-www-form-urlencoded');
}

/**
 * 启动本地透明 HAR 代理，将 http://listenHost:listenPort 转发至 targetOrigin。
 * 支持按任务 reset() 清空历史记录并 exportHar() 导出标准 HAR 1.2 对象。
 */
export async function startWebArenaHarProxy({
  targetOrigin,
  listenHost = '127.0.0.1',
  listenPort = 0,
  publicOrigin = null,
  recordStaticAssets = false,
  extraRequestHeaders = null,
} = {}) {
  const upstream = new URL(targetOrigin);
  let entries = [];
  let recordingEnabled = true;

  const server = createServer(async (req, res) => {
    const startedAt = new Date();
    const t0 = performance.now();
    const method = (req.method || 'GET').toUpperCase();
    const reqUrl = req.url || '/';

    const reqChunks = [];
    for await (const chunk of req) reqChunks.push(chunk);
    const reqBodyBuf = reqChunks.length > 0 ? Buffer.concat(reqChunks) : Buffer.alloc(0);

    const outHeaders = { ...req.headers };
    delete outHeaders['transfer-encoding'];
    if (extraRequestHeaders && typeof extraRequestHeaders === 'object') {
      for (const [k, v] of Object.entries(extraRequestHeaders)) {
        if (v !== undefined && v !== null) outHeaders[k] = String(v);
      }
    }
    // 保留原 Host（若指向 publicOrigin）以便后端应用生成一致的重定向与 Cookie
    const proxyRes = await new Promise((resolve, reject) => {
      const proxyReq = httpRequest({
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port || 80,
        method,
        path: reqUrl,
        headers: outHeaders,
      }, upstreamRes => resolve(upstreamRes));
      proxyReq.on('error', reject);
      if (reqBodyBuf.length > 0) proxyReq.write(reqBodyBuf);
      proxyReq.end();
    }).catch(err => {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`HAR Proxy upstream error: ${err?.message || err}`);
      return null;
    });

    if (!proxyRes) return;
    const resChunks = [];
    for await (const chunk of proxyRes) resChunks.push(chunk);
    const resBodyBuf = resChunks.length > 0 ? Buffer.concat(resChunks) : Buffer.alloc(0);

    const status = proxyRes.statusCode || 502;
    const clientHeaders = { ...proxyRes.headers };
    delete clientHeaders['transfer-encoding'];
    delete clientHeaders['connection'];
    delete clientHeaders['keep-alive'];
    if (status !== 204 && status !== 304) {
      clientHeaders['content-length'] = String(resBodyBuf.length);
    }
    res.writeHead(status, clientHeaders);
    res.end(resBodyBuf);

    if (!recordingEnabled) return;
    const effectiveOrigin = publicOrigin || `http://${req.headers.host || `${listenHost}:${server.address().port}`}`;
    const fullUrl = new URL(reqUrl, effectiveOrigin);
    if (!recordStaticAssets && STATIC_EXT_RE.test(fullUrl.pathname)) return;

    const reqMime = String(req.headers['content-type'] || '');
    const resMime = String(proxyRes.headers['content-type'] || '');
    const resEncoding = String(proxyRes.headers['content-encoding'] || '');
    const location = typeof proxyRes.headers.location === 'string' ? proxyRes.headers.location : '';
    const redirectURL = location ? new URL(location, fullUrl).href : '';

    const requestEntry = {
      method,
      url: fullUrl.href,
      httpVersion: `HTTP/${req.httpVersion || '1.1'}`,
      cookies: [],
      headers: toHarHeaders(req.headers),
      queryString: parseQueryString(fullUrl),
      headersSize: -1,
      bodySize: reqBodyBuf.length,
      ...(reqBodyBuf.length > 0 ? {
        postData: {
          mimeType: reqMime || 'application/octet-stream',
          text: reqBodyBuf.subarray(0, MAX_RECORDED_BODY_BYTES).toString('utf8'),
        },
      } : {}),
    };

    const responseEntry = {
      status,
      statusText: proxyRes.statusMessage || '',
      httpVersion: `HTTP/${proxyRes.httpVersion || '1.1'}`,
      cookies: parseSetCookieHeaders(proxyRes.headers['set-cookie']),
      headers: toHarHeaders(proxyRes.headers),
      content: {
        size: resBodyBuf.length,
        mimeType: resMime || 'application/octet-stream',
        ...(shouldRecordBody(resMime) ? { text: decodeResponseText(resBodyBuf, resEncoding) } : {}),
      },
      redirectURL,
      headersSize: -1,
      bodySize: resBodyBuf.length,
    };

    entries.push({
      startedDateTime: startedAt.toISOString(),
      time: Math.round(performance.now() - t0),
      request: requestEntry,
      response: responseEntry,
      cache: {},
      timings: { send: 0, wait: Math.round(performance.now() - t0), receive: 0 },
    });
  });

  server.listen(listenPort, listenHost);
  await once(server, 'listening');
  const { port } = server.address();
  const origin = publicOrigin || `http://${listenHost}:${port}`;

  return {
    origin,
    port,
    reset() { entries = []; },
    setRecording(enabled) { recordingEnabled = Boolean(enabled); },
    getEntriesCount() { return entries.length; },
    exportHar() {
      return {
        log: {
          version: '1.2',
          creator: { name: 'AAP WebArena HAR Proxy', version: '1.0.0' },
          entries: [...entries],
        },
      };
    },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}
