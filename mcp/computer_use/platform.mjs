import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_MODEL = 'deepseek-v4.1-flash';
export const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:18082/v1/messages';

const MODULE_ROOT = path.dirname(fileURLToPath(import.meta.url));

export function defaultConfigPaths(home = homedir()) {
  return {
    primary: path.join(home, '.local', 'share', 'aap', 'mcp', 'computer_use', 'local.json'),
    browserFallback: path.join(home, '.local', 'share', 'aap', 'mcp', 'browser_task', 'local.json'),
  };
}

async function readJsonOptional(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * 加载 computer_use 本地配置：
 * - 优先读取 AAP_COMPUTER_USE_CONFIG 或 ~/.local/share/aap/mcp/computer_use/local.json；
 * - 若不存在或缺少 gatewayUrl/credentialSettings，自动回退继承 browser_task/local.json 的网关与凭据；
 * - 模型默认固定为 deepseek-v4.1-flash（可在 local.json 显式覆盖）。
 */
export async function loadComputerConfig(env = process.env, home = homedir()) {
  const paths = defaultConfigPaths(home);
  const explicit = env.AAP_COMPUTER_USE_CONFIG?.trim();
  const configFile = explicit || paths.primary;
  const primary = await readJsonOptional(configFile);
  const fallback = explicit ? null : await readJsonOptional(paths.browserFallback);
  const merged = {
    ...(fallback
      ? {
          gatewayUrl: fallback.gatewayUrl,
          credentialSettings: fallback.credentialSettings,
          gatewayAuthToken: fallback.gatewayAuthToken,
          allowEmptyAuth: fallback.allowEmptyAuth,
        }
      : {}),
    ...(primary ?? {}),
  };

  const model = merged.model?.trim() || DEFAULT_MODEL;
  const route = merged.modelRoute?.trim() || model;
  const gatewayUrl = merged.gatewayUrl?.trim() || DEFAULT_GATEWAY_URL;
  const stateDir = path.dirname(configFile);

  return {
    configFile,
    stateDir,
    traceRoot: path.join(stateDir, 'traces'),
    screenshotRoot: path.join(stateDir, 'screenshots'),
    model,
    route,
    gatewayUrl,
    credentialSettings: merged.credentialSettings,
    gatewayAuthToken: merged.gatewayAuthToken,
    allowEmptyAuth: merged.allowEmptyAuth === true,
    helperBinary: merged.helperBinary?.trim() || null,
  };
}

/**
 * 解析网关鉴权 Token（不泄露到日志或子进程）。
 */
export async function resolveGatewayAuthToken(config, env = process.env, signal) {
  let secret = env.AAP_COMPUTER_USE_AUTH_TOKEN?.trim()
    || env.AAP_BROWSER_TASK_AUTH_TOKEN?.trim()
    || config.gatewayAuthToken?.trim();

  if (!secret && config.credentialSettings) {
    const settings = JSON.parse(await readFile(config.credentialSettings, 'utf8'));
    secret = settings.env?.ANTHROPIC_AUTH_TOKEN?.trim() || settings.env?.ANTHROPIC_API_KEY?.trim();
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

  if (!secret && !config.allowEmptyAuth) {
    throw new Error('Gateway credential missing. Configure credentialSettings or gatewayAuthToken in local.json.');
  }
  return secret || '';
}

/**
 * 解析 Rust Desktop Helper 启动命令。
 * 支持通过 AAP_COMPUTER_HELPER_BIN 注入自定义二进制或测试 Mock 脚本（.mjs/.js）。
 */
export function resolveHelperCommand(config, env = process.env, platform = process.platform, exists = existsSync) {
  const override = env.AAP_COMPUTER_HELPER_BIN?.trim() || config.helperBinary;
  if (override) {
    if (override.endsWith('.mjs') || override.endsWith('.js') || override.endsWith('.cjs')) {
      return { command: process.execPath, args: [override], path: override };
    }
    return { command: override, args: [], path: override };
  }

  const ext = platform === 'win32' ? '.exe' : '';
  const binName = `aap-desktop-helper${ext}`;
  const candidates = [
    path.join(MODULE_ROOT, 'bin', `${platform}-${process.arch}`, binName),
    path.join(MODULE_ROOT, 'helper', 'target', 'release', binName),
    path.join(MODULE_ROOT, 'helper', 'target', 'debug', binName),
  ];

  for (const candidate of candidates) {
    if (exists(candidate)) {
      return { command: candidate, args: [], path: candidate };
    }
  }

  const buildHint = platform === 'win32'
    ? 'node mcp/computer_use/setup-windows.mjs (or "aap mcp install aap_computer_use")'
    : 'cd mcp/computer_use/helper && cargo build --release';
  throw new Error(
    `Desktop helper binary not found. Build it with "${buildHint}" or set AAP_COMPUTER_HELPER_BIN. Searched: ${candidates.join(', ')}`,
  );
}
