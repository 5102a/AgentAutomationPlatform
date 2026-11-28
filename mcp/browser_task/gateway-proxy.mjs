import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Agent as HttpAgent, createServer, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { resolveSharedGatewayAuthToken } from '../shared/gateway-auth.mjs';

const sharedHttpAgent = new HttpAgent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 30_000 });
const sharedHttpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 30_000 });
const RETRYABLE_UPSTREAM_STATUSES = new Set([502, 503, 504]);
const UPSTREAM_HEADER_TIMEOUT_MS = 18_000;

export function destroyGatewayAgents() {
  sharedHttpAgent.destroy();
  sharedHttpsAgent.destroy();
}

export async function openBrowserGateway({ config, gateway, route, signal, allowedTools }) {
  const secret = await resolveSharedGatewayAuthToken({
    config,
    env: process.env,
    envKeys: ['AAP_BROWSER_TASK_AUTH_TOKEN'],
    signal,
    missingMessage: 'AsterGate credential missing from the configured local profile',
    requireGatewayUrlForEmptyAuth: true,
  });

  const isHttps = gateway.startsWith('https:');
  const upstreamRequest = isHttps ? httpsRequest : httpRequest;
  const keepAliveAgent = isHttps ? sharedHttpsAgent : sharedHttpAgent;
  const proxyToken = randomUUID();
  const upstreams = new Set();
  const models = new Set();
  let requests = 0;
  let retries = 0;
  const requestDurationsMs = [];

  const proxy = createServer(async (incoming, response) => {
    if (incoming.headers.authorization !== 'Bearer ' + proxyToken || incoming.method !== 'POST'
        || incoming.url?.split('?')[0] !== '/v1/messages') {
      response.writeHead(404).end();
      return;
    }
    try {
      const reqStart = performance.now();
      const payload = JSON.parse(await new Response(incoming).text());
      payload.model = route;
      payload.thinking = { type: 'disabled' };
      payload.stream = true;
      delete payload.output_config;
      delete payload.reasoning_effort;
      payload.max_tokens = 1536;
      if (Array.isArray(payload.tools)) payload.tools = payload.tools.filter(tool => allowedTools.includes(tool.name));
      const body = JSON.stringify(payload);

      const forwardAttempt = attempt => {
        if (signal?.aborted || response.destroyed || response.writableEnded) return;
        let retried = false;
        let headersReceived = false;
        const retryOnce = () => {
          if (retried || attempt > 0 || response.headersSent || signal?.aborted || response.destroyed) return false;
          retried = true;
          retries++;
          setTimeout(() => forwardAttempt(1), 300).unref?.();
          return true;
        };
        const upstream = upstreamRequest(gateway, {
          method: 'POST',
          agent: keepAliveAgent,
          signal,
          headers: {
            ...(secret ? { authorization: 'Bearer ' + secret, 'x-api-key': secret } : {}),
            'anthropic-version': '2023-06-01', 'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
        }, reply => {
          headersReceived = true;
          clearTimeout(headerTimer);
          const status = reply.statusCode ?? 502;
          if (RETRYABLE_UPSTREAM_STATUSES.has(status) && retryOnce()) {
            reply.resume();
            return;
          }
          requests++;
          reply.on('end', () => requestDurationsMs.push(Math.round(performance.now() - reqStart)));
          response.writeHead(status, {
            'content-type': reply.headers['content-type'] || 'application/json',
          });
          if (String(reply.headers['content-type']).includes('event-stream')) {
            let buffer = '';
            reply.setEncoding('utf8');
            reply.on('data', chunk => {
              buffer += chunk;
              let end;
              while ((end = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, end);
                buffer = buffer.slice(end + 1);
                if (line.startsWith('data:')) {
                  try {
                    const metadata = JSON.parse(line.slice(5));
                    if (metadata.message?.model) models.add(metadata.message.model);
                  } catch {}
                }
              }
            });
          }
          reply.on('error', () => response.destroy());
          reply.pipe(response);
        });
        const headerTimer = setTimeout(() => {
          if (!headersReceived) upstream.destroy(new Error('upstream_header_timeout'));
        }, UPSTREAM_HEADER_TIMEOUT_MS);
        headerTimer.unref?.();
        upstreams.add(upstream);
        upstream.on('close', () => {
          clearTimeout(headerTimer);
          upstreams.delete(upstream);
        });
        upstream.on('error', () => {
          clearTimeout(headerTimer);
          if (retryOnce()) return;
          if (!response.headersSent) response.writeHead(502);
          response.end();
        });
        response.once('close', () => { if (!response.writableEnded) upstream.destroy(); });
        upstream.end(body);
      };
      forwardAttempt(0);
    } catch {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    }
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  return {
    url: 'http://127.0.0.1:' + proxy.address().port,
    token: proxyToken,
    models,
    requests: () => requests,
    timings: () => ({
      requestDurationsMs: [...requestDurationsMs],
      totalMs: requestDurationsMs.reduce((sum, ms) => sum + ms, 0),
      ...(retries > 0 && { retries }),
    }),
    close() {
      for (const upstream of upstreams) upstream.destroy();
      proxy.closeAllConnections();
      proxy.close();
    },
  };
}
