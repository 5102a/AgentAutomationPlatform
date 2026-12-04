import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveComputerConfigPath } from '../shared/aap-paths.mjs';
import { readVersionedJson } from '../shared/atomic-fs.mjs';
import { resolveSharedGatewayAuthToken } from '../shared/gateway-auth.mjs';

export const DEFAULT_MODEL = 'deepseek-v4.1-flash';
export const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:18082/v1/messages';

const MODULE_ROOT = path.dirname(fileURLToPath(import.meta.url));

/**
 * 加载 computer_use 本地配置：
 * - 读取 AAP_COMPUTER_USE_CONFIG 或 <AAP_DATA_DIR>/mcp/computer_use/local.json（经 atomic-fs 版本化容错读）；
 * - 模型默认固定为 deepseek-v4.1-flash（可在 local.json 显式覆盖）。
 */
export async function loadComputerConfig(env = process.env) {
  const configFile = resolveComputerConfigPath(env);
  const res = await readVersionedJson(configFile, { maxSupportedVersion: 1, fallbackLastGood: true });
  if (!res.ok) {
    throw new Error(`Invalid computer_use local.json (${res.code}): ${res.error}`);
  }
  const merged = res.data ?? {};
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
  return await resolveSharedGatewayAuthToken({
    config,
    env,
    envKeys: ['AAP_COMPUTER_USE_AUTH_TOKEN', 'AAP_GATEWAY_AUTH_TOKEN'],
    signal,
    missingMessage: 'Gateway credential missing. Configure credentialSettings or gatewayAuthToken in computer_use/local.json.',
  });
}

/**
 * 解析 Desktop Helper 启动命令（Windows 为 C# 助手，macOS 为 Rust 助手）。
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
  const candidates = platform === 'win32'
    ? [path.join(MODULE_ROOT, 'bin', `win32-${process.arch}`, binName)]
    : [
        path.join(MODULE_ROOT, 'bin', `${platform}-${process.arch}`, binName),
        path.join(MODULE_ROOT, 'helper', 'target', 'release', binName),
        path.join(MODULE_ROOT, 'helper', 'target', 'debug', binName),
        ...(platform === 'darwin' ? [path.join(homedir(), 'Applications', 'AAP Desktop Helper.app', 'Contents', 'MacOS', binName)] : []),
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
