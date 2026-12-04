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

/**
 * 显式声明 Desktop 三端演进梯度与能力支持矩阵（与 docs/roadmap.md 演进宪章对齐）：
 * macOS 为第一梯队（原生 AX 能力最全、后台效率优先），Windows 次之（稳健可用、无黑框基线），Linux 保持基础契约与显式降级。
 */
export function getDesktopPlatformCapabilities(platform = process.platform) {
  if (platform === 'darwin') {
    return {
      platform: 'darwin',
      tier: 'primary',
      executionPreference: ['ax_background', 'window_api', 'physical_input'],
      capabilities: {
        backgroundAx: true,
        axOnlyInspect: true,
        nonFocusWindowCapture: true,
        nativeOcr: true,
        overlayAnnotations: true,
        clipboard: true,
      },
      notes: 'Primary desktop tier: prefer desktop_inspect(includeScreenshot=false) + ax_press/ax_set_value before physical input.',
    };
  }
  if (platform === 'win32') {
    return {
      platform: 'win32',
      tier: 'secondary',
      executionPreference: ['uia_background', 'window_api', 'physical_input'],
      capabilities: {
        backgroundAx: true,
        axOnlyInspect: true,
        nonFocusWindowCapture: true,
        nativeOcr: true,
        overlayAnnotations: true,
        clipboard: true,
        uipiGuard: true,
      },
      notes: 'Secondary desktop tier: zero-console Win32 helper; elevated foreground windows trigger UIPI protection.',
    };
  }
  return {
    platform,
    tier: 'best-effort',
    executionPreference: ['ax_background', 'physical_input'],
    capabilities: {
      backgroundAx: true,
      axOnlyInspect: true,
      nonFocusWindowCapture: false,
      nativeOcr: false,
      overlayAnnotations: false,
      clipboard: true,
    },
    notes: 'Best-effort desktop tier: explicit degradation depending on X11/Wayland AT-SPI availability.',
  };
}
