import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * 统一解析本地网关鉴权 Token（环境变量 -> local.json -> credentialSettings -> apiKeyHelper）。
 * 不向日志或子进程泄露密钥。
 */
export async function resolveSharedGatewayAuthToken({
  config = {},
  env = process.env,
  envKeys = ['AAP_BROWSER_TASK_AUTH_TOKEN'],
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
