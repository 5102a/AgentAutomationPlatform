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

/**
 * 极轻量探测 L2 本地模型网关端口可达性（纯 TCP 握手，零副作用、不发模型请求）。
 */
export async function probeL2Gateway({
  gatewayUrl = 'http://127.0.0.1:18082/v1/messages',
  timeoutMs = 450,
} = {}) {
  let parsed;
  try {
    parsed = new URL(gatewayUrl);
  } catch {
    return { available: false, gatewayUrl, reason: 'invalid_url' };
  }
  const host = parsed.hostname;
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  return await new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const sock = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      sock.destroy();
      finish({ available: false, host, port, gatewayUrl, reason: 'timeout' });
    }, Math.max(100, timeoutMs));
    timer.unref?.();
    sock.once('connect', () => {
      clearTimeout(timer);
      sock.destroy();
      finish({ available: true, host, port, gatewayUrl });
    });
    sock.once('error', err => {
      clearTimeout(timer);
      sock.destroy();
      finish({ available: false, host, port, gatewayUrl, reason: err?.code || 'connect_error' });
    });
  });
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
