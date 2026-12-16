import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBrowserConfigPath, resolveComputerConfigPath } from '../shared/aap-paths.mjs';
import { readVersionedJson } from '../shared/atomic-fs.mjs';
import {
  DEFAULT_ANTHROPIC_GATEWAY_URL,
  DEFAULT_L2_MODEL,
  resolveSharedGatewayAuthToken,
  resolveSharedGatewayConfig,
} from '../shared/gateway-auth.mjs';

export const DEFAULT_MODEL = DEFAULT_L2_MODEL;
export const DEFAULT_GATEWAY_URL = DEFAULT_ANTHROPIC_GATEWAY_URL;
export const MACOS_AX_DEPTH = 12;

const MODULE_ROOT = path.dirname(fileURLToPath(import.meta.url));

function asTrimmedString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

const SHARED_GATEWAY_FALLBACK_KEYS = [
  'gatewayUrl',
  'model',
  'modelRoute',
  'thinkingEffort',
  'thinking',
  'fastModel',
  'accurateModel',
  'speedTier',
  'protocol',
  'providerSort',
  'fastGatewayUrl',
  'fastCredentialSettings',
  'fastAuthToken',
  'fastProtocol',
  'accurateGatewayUrl',
  'accurateCredentialSettings',
  'accurateAuthToken',
  'accurateProtocol',
  'escalationModel',
  'escalationGatewayUrl',
  'escalationCredentialSettings',
  'escalationAuthToken',
  'escalationProtocol',
  'credentialSettings',
  'gatewayAuthToken',
  'allowEmptyAuth',
];

function hasConfiguredValue(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  return value !== undefined && value !== null;
}

/**
 * 加载 computer_use 本地配置：
 * - 读取 AAP_COMPUTER_USE_CONFIG 或 <AAP_DATA_DIR>/mcp/computer_use/local.json（经 atomic-fs 版本化容错读）；
 * - 未显式指定 AAP_COMPUTER_USE_CONFIG 时，对缺失的 L2 网关/模型/凭据字段自动回落读取同数据目录下的 browser_task/local.json，
 *   避免仅配置浏览器端网关时 desktop_task 因缺少 computer_use/local.json 报 L2_GATEWAY_UNAVAILABLE；
 * - 支持标准环境变量（AAP_GATEWAY_URL / ANTHROPIC_BASE_URL、AAP_MODEL / ANTHROPIC_MODEL）与 local.json 覆写。
 */
export async function loadComputerConfig(env = process.env) {
  const configFile = resolveComputerConfigPath(env);
  const res = await readVersionedJson(configFile, { maxSupportedVersion: 1, fallbackLastGood: true });
  if (!res.ok) {
    throw new Error(`Invalid computer_use local.json (${res.code}): ${res.error}`);
  }
  const merged = { ...(res.data ?? {}) };
  let gatewayConfigSource = res.missing ? 'default' : 'computer_local';
  const explicitComputerConfig = Boolean(asTrimmedString(env?.AAP_COMPUTER_USE_CONFIG));
  if (!explicitComputerConfig) {
    const needsFallback = SHARED_GATEWAY_FALLBACK_KEYS.some(key => !hasConfiguredValue(merged[key]));
    if (needsFallback) {
      const browserConfigFile = resolveBrowserConfigPath(env);
      const browserRes = await readVersionedJson(browserConfigFile, { maxSupportedVersion: 1, fallbackLastGood: true }).catch(() => null);
      if (browserRes?.ok && browserRes.data && typeof browserRes.data === 'object') {
        let inheritedAny = false;
        for (const key of SHARED_GATEWAY_FALLBACK_KEYS) {
          if (!hasConfiguredValue(merged[key]) && hasConfiguredValue(browserRes.data[key])) {
            merged[key] = browserRes.data[key];
            inheritedAny = true;
          }
        }
        if (inheritedAny) {
          gatewayConfigSource = res.missing ? 'browser_fallback' : 'computer_local+browser_fallback';
        }
      }
    }
  }
  const shared = resolveSharedGatewayConfig({
    config: merged,
    env,
    defaultUrl: DEFAULT_GATEWAY_URL,
    defaultModel: DEFAULT_MODEL,
    label: 'computer_use gatewayUrl',
  });
  const stateDir = path.dirname(configFile);

  return {
    configFile,
    stateDir,
    gatewayConfigSource,
    traceRoot: path.join(stateDir, 'traces'),
    screenshotRoot: path.join(stateDir, 'screenshots'),
    ...shared,
    credentialSettings: merged.credentialSettings,
    gatewayAuthToken: asTrimmedString(merged.gatewayAuthToken) ?? undefined,
    allowEmptyAuth: merged.allowEmptyAuth === true,
    helperBinary: asTrimmedString(merged.helperBinary),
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
    missingMessage: 'Gateway credential missing. Set ANTHROPIC_API_KEY / AAP_GATEWAY_AUTH_TOKEN, or configure credentialSettings / gatewayAuthToken in computer_use/local.json.',
  });
}

/**
 * 解析 Desktop Helper 启动命令（Windows 为 C# 助手，macOS 为 Rust 助手）。
 * 支持通过 AAP_COMPUTER_HELPER_BIN 注入自定义二进制或测试 Mock 脚本（.mjs/.js）。
 */
export function resolveHelperCommand(config, env = process.env, platform = process.platform, exists = existsSync) {
  const override = asTrimmedString(env.AAP_COMPUTER_HELPER_BIN) || asTrimmedString(config?.helperBinary);
  if (override) {
    if (!exists(override)) {
      throw new Error(`Configured desktop helper binary does not exist: ${override}`);
    }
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
 * 显式声明 Desktop 三端演进梯度与能力支持矩阵（与各平台真实 Helper 后端严格对齐）：
 * macOS 保留已实现的原生 AX/OCR/剪贴板/无焦点截屏，未实现的浮层/标注/窗管/视觉等待诚实标 false；
 * Windows 支持完整 Win32 UIA/浮层/引导/标注/窗管/视觉等待与 UIPI 护栏；
 * Linux 原生后端尚未实现，全部能力位诚实标 false。
 */
export function getDesktopPlatformCapabilities(platform = process.platform) {
  if (platform === 'darwin') {
    return {
      platform: 'darwin',
      tier: 'primary',
      executionPreference: ['ax_background', 'physical_input'],
      capabilities: {
        accessibility: true,
        backgroundAx: true,
        axOnlyInspect: true,
        nonFocusWindowCapture: true,
        nativeOcr: true,
        ocr: true,
        clipboard: true,
        overlayAnnotations: false,
        liveGuideOverlay: false,
        imageAnnotations: false,
        windowManage: false,
        visualWait: false,
      },
      notes: 'Primary desktop tier: prefer desktop_inspect(includeScreenshot=false) + ax_press/ax_set_value before physical input. Live overlays, image annotations, window management, and visual wait are not implemented in the macOS helper.',
    };
  }
  if (platform === 'win32') {
    return {
      platform: 'win32',
      tier: 'secondary',
      executionPreference: ['uia_background', 'window_api', 'physical_input'],
      capabilities: {
        accessibility: true,
        backgroundAx: true,
        axOnlyInspect: true,
        nonFocusWindowCapture: true,
        nativeOcr: true,
        ocr: true,
        clipboard: true,
        overlayAnnotations: true,
        liveGuideOverlay: true,
        imageAnnotations: true,
        windowManage: true,
        visualWait: true,
        uipiGuard: true,
      },
      notes: 'Secondary desktop tier: zero-console Win32 helper; elevated foreground windows trigger UIPI protection.',
    };
  }
  return {
    platform,
    tier: 'best-effort',
    executionPreference: [],
    capabilities: {
      accessibility: false,
      backgroundAx: false,
      axOnlyInspect: false,
      nonFocusWindowCapture: false,
      nativeOcr: false,
      ocr: false,
      clipboard: false,
      overlayAnnotations: false,
      liveGuideOverlay: false,
      imageAnnotations: false,
      windowManage: false,
      visualWait: false,
    },
    notes: 'Best-effort desktop tier: Linux native helper backend is not implemented in this build.',
  };
}
