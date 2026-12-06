import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const L2_GATEWAY_FALLBACK_RECOVERY = {
  mode: 'agent',
  action: 'Internal L2 model gateway is unavailable. Fall back to host-driven L0+L1 (browser_extract/desktop_inspect + browser_batch/desktop_batch), then compile to a deterministic recipe via aap_recipe.',
};

function isLoopbackHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '127.0.0.1' || h.startsWith('127.');
}

function tcpProbe(host, port, timeoutMs) {
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const sock = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      sock.destroy();
      finish({ available: false, host, port, reason: 'timeout' });
    }, Math.max(100, timeoutMs));
    timer.unref?.();
    sock.once('connect', () => {
      clearTimeout(timer);
      sock.destroy();
      finish({ available: true, host, port });
    });
    sock.once('error', err => {
      clearTimeout(timer);
      sock.destroy();
      finish({ available: false, host, port, reason: err?.code || 'connect_error' });
    });
  });
}

/**
 * 极轻量探测 L2 模型网关端口可达性（纯 TCP 握手，零副作用、不发模型请求）。
 * 本机回环保持 450ms 快速探针；远端 HTTPS/HTTP 网关放宽至 2500ms，避免跨网段误报离线。
 */
export async function probeL2Gateway({
  gatewayUrl = 'http://127.0.0.1:18082/v1/messages',
  timeoutMs,
  env = process.env,
} = {}) {
  let parsed;
  try {
    parsed = new URL(gatewayUrl);
  } catch {
    return { available: false, gatewayUrl, reason: 'invalid_url' };
  }
  const host = parsed.hostname;
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  const loopback = isLoopbackHostname(host);
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : (loopback ? 450 : 2500);

  const direct = await tcpProbe(host, port, effectiveTimeoutMs);
  if (direct.available) {
    return { ...direct, gatewayUrl };
  }
  // 远端网关若直连超时/被拒且环境配置了 HTTP(S) 代理，探测代理端点连通性以减少内网环境误报
  if (!loopback) {
    const proxyRaw = (parsed.protocol === 'https:'
      ? (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy)
      : (env.HTTP_PROXY || env.http_proxy))?.trim();
    if (proxyRaw) {
      try {
        const proxyUrl = new URL(proxyRaw);
        const proxyPort = Number(proxyUrl.port || (proxyUrl.protocol === 'https:' ? 443 : 80));
        const viaProxy = await tcpProbe(proxyUrl.hostname, proxyPort, effectiveTimeoutMs);
        if (viaProxy.available) {
          return { available: true, host, port, gatewayUrl, viaProxy: proxyUrl.origin };
        }
      } catch {}
    }
  }
  return { ...direct, gatewayUrl };
}

/**
 * 判断异常是否属于 L2 内部模型网关不可达或未配置凭据。
 */
export function isGatewayUnavailableError(error) {
  const msg = String(error?.message || error || '');
  const code = String(error?.code || error?.cause?.code || '');
  if (['ECONNREFUSED', 'EHOSTUNREACH', 'ENOTFOUND', 'ETIMEDOUT'].includes(code)) return true;
  return /gateway credential missing|econnrefused|fetch failed|connect econnrefused|127\.0\.0\.1:18082/i.test(msg);
}

/**
 * 统一解析本地网关鉴权 Token（环境变量 -> local.json -> credentialSettings -> apiKeyHelper）。
 * 不向日志或子进程泄露密钥。
 */
export async function resolveSharedGatewayAuthToken({
  config = {},
  env = process.env,
  envKeys = ['AAP_GATEWAY_AUTH_TOKEN'],
  signal,
  missingMessage = 'Gateway credential missing. Configure credentialSettings or gatewayAuthToken in local.json.',
  requireGatewayUrlForEmptyAuth = false,
} = {}) {
  let secret = '';
  for (const key of envKeys) {
    const val = env[key]?.trim();
    if (val) {
      secret = val;
      break;
    }
  }
  if (!secret) secret = config.gatewayAuthToken?.trim() || '';

  if (!secret && config.credentialSettings) {
    const settings = JSON.parse(await readFile(config.credentialSettings, 'utf8'));
    secret = settings.env?.ANTHROPIC_AUTH_TOKEN?.trim() || settings.env?.ANTHROPIC_API_KEY?.trim() || '';
    if (!secret && typeof settings.apiKeyHelper === 'string' && path.isAbsolute(settings.apiKeyHelper.trim())) {
      const helper = settings.apiKeyHelper.trim();
      const { stdout } = await execFileAsync(helper, [], {
        timeout: 10_000,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      });
      secret = stdout.trim();
    }
  }

  const allowEmpty = config.allowEmptyAuth === true && (!requireGatewayUrlForEmptyAuth || Boolean(config.gatewayUrl));
  if (!secret && !allowEmpty) {
    throw new Error(missingMessage);
  }
  return secret;
}
