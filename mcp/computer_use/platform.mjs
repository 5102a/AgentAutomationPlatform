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

export const UNSUPPORTED_PLATFORM_BACKEND_CODE = 'UNSUPPORTED_PLATFORM_BACKEND';
export const UNSUPPORTED_PLATFORM_CAPABILITY_CODE = 'UNSUPPORTED_PLATFORM_CAPABILITY';
export const DESKTOP_BACKEND_PLATFORMS = Object.freeze(['win32', 'darwin']);

/**
 * 该平台的原生 Desktop Helper 后端是否已实现。Linux 等未实现平台必须显式拒绝，
 * 不得伪装支持，也不得静默回退到其他平台二进制或物理输入。
 */
export function isDesktopBackendImplemented(platform = process.platform) {
  return DESKTOP_BACKEND_PLATFORMS.includes(platform);
}

export function createUnsupportedPlatformBackendError(platform, detail = '') {
  const err = new Error(
    `${UNSUPPORTED_PLATFORM_BACKEND_CODE}: no native desktop helper backend is implemented for platform "${platform}"`
    + `${detail ? ` (${detail})` : ''}. No fallback binary was selected and no desktop action was dispatched.`,
  );
  err.code = UNSUPPORTED_PLATFORM_BACKEND_CODE;
  err.platform = platform;
  err.effect = 'not_dispatched';
  err.fallback = 'none';
  return err;
}

/**
 * 解析 Desktop Helper 启动命令（Windows 为 C# 助手，macOS 为 Rust 助手）。
 * 支持通过 AAP_COMPUTER_HELPER_BIN 注入自定义二进制或测试 Mock 脚本（.mjs/.js）。
 * 未实现原生后端的平台（Linux 等）显式抛出 UNSUPPORTED_PLATFORM_BACKEND，不做任何回退。
 */
export function resolveHelperCommand(config, env = process.env, platform = process.platform, exists = existsSync) {
  const override = asTrimmedString(env.AAP_COMPUTER_HELPER_BIN) || asTrimmedString(config?.helperBinary);
  if (override) {
    if (!exists(override)) {
      throw new Error(`Configured desktop helper binary does not exist: ${override}`);
    }
    // 显式注入不是“原生后端已支持”，返回值如实标注，避免把测试替身读成平台能力。
    const injected = {
      platform,
      backend: 'explicit-override',
      nativeBackendImplemented: isDesktopBackendImplemented(platform),
    };
    if (override.endsWith('.mjs') || override.endsWith('.js') || override.endsWith('.cjs')) {
      return { command: process.execPath, args: [override], path: override, ...injected };
    }
    return { command: override, args: [], path: override, ...injected };
  }

  if (!isDesktopBackendImplemented(platform)) {
    throw createUnsupportedPlatformBackendError(platform);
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
      return { command: candidate, args: [], path: candidate, platform, backend: 'native', nativeBackendImplemented: true };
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

/**
 * 单项桌面能力请求的平台判定（纯函数，不启动 Helper、不触碰桌面）：
 * 未实现的能力一律显式返回 UNSUPPORTED_PLATFORM_CAPABILITY，绝不伪装支持或静默降级。
 */
export function evaluateDesktopCapabilityRequest(platform = process.platform, capability) {
  const name = String(capability ?? '').trim();
  const info = getDesktopPlatformCapabilities(platform);
  const supported = Object.prototype.hasOwnProperty.call(info.capabilities, name) && info.capabilities[name] === true;
  if (supported) {
    return { ok: true, platform, capability: name, supported: true, tier: info.tier };
  }
  return {
    ok: false,
    code: UNSUPPORTED_PLATFORM_CAPABILITY_CODE,
    platform,
    capability: name,
    supported: false,
    tier: info.tier,
    backendImplemented: isDesktopBackendImplemented(platform),
    fallback: 'none',
    effect: 'not_dispatched',
    message: `${UNSUPPORTED_PLATFORM_CAPABILITY_CODE}: desktop capability "${name || 'unknown'}" is not implemented on ${platform}. No fallback was attempted and nothing was dispatched.`,
    recovery: {
      mode: 'human',
      action: 'Run this step manually, or use a platform where the capability is implemented.',
    },
  };
}

export const MACOS_PERMISSION_STATES = Object.freeze({
  UNKNOWN: 'unknown',
  GRANTED: 'granted',
  DENIED: 'denied',
  REVOKED: 'revoked',
  RECONNECTING: 'reconnecting',
});

/**
 * macOS 辅助功能/屏幕录制权限状态机（纯状态，不请求真实权限、不打开系统设置）：
 * - 从未授权且缺权限 → denied；两项齐全 → granted；
 * - 曾授权后任一项变假 → revoked：只有本轮 beginReconnect() 签发的探针令牌匹配的新鲜双真
 *   health 包才能恢复 granted；直接重放旧双真包、缺失令牌或旧轮次令牌一律保持 revoked 且
 *   canAutomate=false（零副作用，不改写已观测 health）；
 * - 重连期间仍缺权限 → denied，并作废当前探针，累计重连次数；
 * - 浮层/引导能力在 macOS 恒不可用（见 getDesktopPlatformCapabilities）。
 */
let macPermissionMachineSeq = 0;
let macPermissionNonce = 0;

function nextMacInstanceId() {
  macPermissionMachineSeq += 1;
  macPermissionNonce = (macPermissionNonce + 1) % 0xffffff;
  return `${macPermissionMachineSeq.toString(36)}${macPermissionNonce.toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export function createMacPermissionStateMachine() {
  const instanceId = nextMacInstanceId();
  let state = MACOS_PERMISSION_STATES.UNKNOWN;
  let health = { accessibilityTrusted: false, screenRecordingGranted: false };
  let everGranted = false;
  let reconnectAttempts = 0;
  let probeSequence = 0;
  let activeProbe = null;
  const events = [];
  const pushEvent = (type, extra = {}) => events.push({ type, state, ...extra });

  const missingPermissions = () => {
    const missing = [];
    if (!health.accessibilityTrusted) missing.push('accessibility');
    if (!health.screenRecordingGranted) missing.push('screen_recording');
    return missing;
  };
  const snapshot = () => ({
    platform: 'darwin',
    instanceId,
    state,
    health: { ...health },
    missingPermissions: missingPermissions(),
    canAutomate: state === MACOS_PERMISSION_STATES.GRANTED,
    requiresReconnect: state === MACOS_PERMISSION_STATES.REVOKED || state === MACOS_PERMISSION_STATES.RECONNECTING,
    reconnectAttempts,
    probeRequired: everGranted && state !== MACOS_PERMISSION_STATES.GRANTED,
    activeProbe: activeProbe ? { ...activeProbe } : null,
    overlaySupported: false,
    events: events.map(event => ({ ...event })),
  });

  const probeMatches = (probeToken, probeSequenceHint) => {
    if (activeProbe === null) return false;
    if (typeof probeToken !== 'string' || probeToken !== activeProbe.token) return false;
    // 令牌与当前探针序号严格绑定：第 3 轮令牌配第 2 轮序号必须拒绝。
    if (probeSequenceHint !== undefined && probeSequenceHint !== activeProbe.sequence) return false;
    return true;
  };

  return {
    get state() { return state; },
    get instanceId() { return instanceId; },
    get reconnectAttempts() { return reconnectAttempts; },
    snapshot,
    /**
     * 上报一次 health 观察。撤权之后必须携带本轮 beginReconnect() 签发的 probeToken
     * （以及与该令牌严格绑定的 probeSequence），否则一律拒绝且不产生任何状态副作用。
     */
    update(next = {}, options = {}) {
      const previous = state;
      // 单次读取 health 字段并捕获抛错 getter（已撤销 Proxy / 抛错 getter 一律结构化错误、零副作用）。
      let observed;
      let probeToken;
      let probeSequenceHint;
      try {
        const accessibilityTrusted = next === null || next === undefined ? false : next.accessibilityTrusted === true;
        const screenRecordingGranted = next === null || next === undefined ? false : next.screenRecordingGranted === true;
        observed = { accessibilityTrusted, screenRecordingGranted };
        const opts = options === null || options === undefined ? {} : options;
        probeToken = opts.probeToken;
        probeSequenceHint = opts.probeSequence;
      } catch (err) {
        let reason = 'unreadable_health';
        try { reason = String(err?.message || err); } catch { reason = 'unreadable_health'; }
        return { ok: false, code: 'PERMISSION_HEALTH_UNREADABLE', state, reason };
      }
      const allGranted = observed.accessibilityTrusted && observed.screenRecordingGranted;
      const tokenMatches = probeMatches(probeToken, probeSequenceHint);

      if (everGranted) {
        // 已处于 granted 时收到连续双真 health 探针：正常保持 granted，不报 STALE_PERMISSION_PROBE。
        if (state === MACOS_PERMISSION_STATES.GRANTED && allGranted) {
          health = observed;
          pushEvent('health_update', { previousState: previous, ...observed, accepted: true });
          return { ...snapshot(), ok: true };
        }
        // 已处于 granted 状态时，携带 probeToken 的失败包视为旧轮次/不匹配探针失败：
        // 直接忽略报错，不得把 granted 误退回 revoked；无令牌的健康检查仍按真实撤权处理。
        if (state === MACOS_PERMISSION_STATES.GRANTED && !allGranted && probeToken !== undefined) {
          pushEvent('health_update', {
            previousState: previous,
            ...observed,
            accepted: false,
            reason: 'STALE_PERMISSION_PROBE',
          });
          return { ...snapshot(), ok: false, code: 'STALE_PERMISSION_PROBE' };
        }
        if (state === MACOS_PERMISSION_STATES.GRANTED && allGranted) {
          health = observed;
          pushEvent('health_update', { previousState: previous, ...observed, accepted: true });
          return { ...snapshot(), ok: true };
        }
        if (!allGranted) {
          // reconnecting 状态下旧轮次/不匹配令牌的失败包必须直接忽略并报错，绝不作废当前新轮次探针。
          if (state === MACOS_PERMISSION_STATES.RECONNECTING && !tokenMatches) {
            pushEvent('health_update', {
              previousState: previous,
              ...observed,
              accepted: false,
              reason: 'STALE_PERMISSION_PROBE',
            });
            return { ...snapshot(), ok: false, code: 'STALE_PERMISSION_PROBE' };
          }
          health = observed;
          if (state === MACOS_PERMISSION_STATES.RECONNECTING) {
            state = MACOS_PERMISSION_STATES.DENIED;
            activeProbe = null;
          } else {
            state = MACOS_PERMISSION_STATES.REVOKED;
          }
          pushEvent('health_update', { previousState: previous, ...observed, accepted: true });
          return { ...snapshot(), ok: true };
        }
        if (state === MACOS_PERMISSION_STATES.RECONNECTING && tokenMatches) {
          health = observed;
          state = MACOS_PERMISSION_STATES.GRANTED;
          activeProbe = null;
          pushEvent('health_update', { previousState: previous, ...observed, accepted: true, probeToken });
          return { ...snapshot(), ok: true };
        }
        pushEvent('health_update', {
          previousState: previous,
          ...observed,
          accepted: false,
          reason: 'STALE_PERMISSION_PROBE',
        });
        return { ...snapshot(), ok: false, code: 'STALE_PERMISSION_PROBE' };
      }

      if (state === MACOS_PERMISSION_STATES.RECONNECTING && !tokenMatches) {
        pushEvent('health_update', {
          previousState: previous,
          ...observed,
          accepted: false,
          reason: 'STALE_PERMISSION_PROBE',
        });
        return { ...snapshot(), ok: false, code: 'STALE_PERMISSION_PROBE' };
      }

      health = observed;
      if (allGranted) {
        everGranted = true;
        state = MACOS_PERMISSION_STATES.GRANTED;
        activeProbe = null;
      } else {
        state = MACOS_PERMISSION_STATES.DENIED;
        // 从未授权过时重连失败必须清空 activeProbe，防同 token 后续恢复。
        if (previous === MACOS_PERMISSION_STATES.RECONNECTING) activeProbe = null;
      }
      pushEvent('health_update', { previousState: previous, ...observed, accepted: true });
      return { ...snapshot(), ok: true };
    },
    /**
     * 发起新一轮重连并签发单调递增的探针序号与令牌。
     * 每次调用都签发新轮次独立令牌并立即作废旧探针（reconnecting 状态下重复调用同样签发新令牌）；
     * 令牌编入实例级唯一 ID，杜绝跨实例重放。
     */
    beginReconnect() {
      if (state !== MACOS_PERMISSION_STATES.REVOKED
        && state !== MACOS_PERMISSION_STATES.DENIED
        && state !== MACOS_PERMISSION_STATES.RECONNECTING) {
        return { ok: false, code: 'RECONNECT_NOT_REQUIRED', state };
      }
      const supersededToken = activeProbe ? activeProbe.token : null;
      reconnectAttempts += 1;
      probeSequence += 1;
      const token = `mac-probe-${instanceId}-${reconnectAttempts}-${probeSequence}`;
      activeProbe = { round: reconnectAttempts, token, sequence: probeSequence, issuedAt: Date.now() };
      state = MACOS_PERMISSION_STATES.RECONNECTING;
      pushEvent('reconnect_begin', {
        attempt: reconnectAttempts,
        probeToken: token,
        probeSequence,
        supersededToken,
      });
      return {
        ok: true,
        state,
        instanceId,
        attempt: reconnectAttempts,
        probeToken: token,
        probeSequence,
        supersededToken,
        requiresFreshHealth: true,
      };
    },
  };
}
