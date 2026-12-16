import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_ANTHROPIC_GATEWAY_URL = 'https://api.anthropic.com/v1/messages';
export const DEFAULT_L2_MODEL = 'claude-sonnet-4-5';
export const SPEED_TIERS = Object.freeze(['auto', 'fast', 'accurate']);

export function normalizeSpeedTier(raw, fallback = 'auto') {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return SPEED_TIERS.includes(value) ? value : fallback;
}

export const L2_GATEWAY_FALLBACK_RECOVERY = {
  mode: 'agent',
  action: 'Internal L2 model gateway is unavailable. Fall back to host-driven L0+L1 (browser_extract/desktop_inspect + browser_batch/desktop_batch), then compile to a deterministic recipe via aap_recipe.',
};

/**
 * 规范化 Anthropic Messages API 端点：
 * - 允许传完整 URL（如 https://api.anthropic.com/v1/messages 或 http://127.0.0.1:8080/v1/messages）；
 * - 也允许传标准 ANTHROPIC_BASE_URL（如 https://api.anthropic.com 或 https://proxy.example.com/v1），自动补齐 /v1/messages 或 /messages；
 * - 拒绝非 http(s) 协议或嵌入明文账密的 URL。
 */
export function normalizeMessagesEndpoint(rawUrl, label = 'gatewayUrl') {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return '';
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported ${label} protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not embed credentials.`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (!cleanPath) {
    parsed.pathname = '/v1/messages';
  } else if (/\/chat\/completions$/i.test(cleanPath)) {
    parsed.pathname = cleanPath;
  } else if (cleanPath.endsWith('/v1')) {
    parsed.pathname = `${cleanPath}/messages`;
  } else if (!cleanPath.endsWith('/messages')) {
    parsed.pathname = `${cleanPath}/v1/messages`;
  }
  return parsed.toString();
}

function normalizeOptionalGatewayUrl(rawUrl, label) {
  const trimmed = String(rawUrl ?? '').trim();
  return trimmed ? normalizeMessagesEndpoint(trimmed, label) : '';
}

/**
 * 统一解析 L2 子模型网关与模型配置：
 * - 网关优先级：AAP_GATEWAY_URL > local.json gatewayUrl > ANTHROPIC_BASE_URL > 默认官方 Anthropic Messages 端点；
 * - 模型优先级：AAP_MODEL > local.json model > ANTHROPIC_MODEL > 默认通用模型；
 * - configured 标记用户是否已显式配置 L2 端点或凭据（未配置时 L0/L1 零模型工具照常完全可用）。
 */
export function resolveSharedGatewayConfig({
  config = {},
  env = process.env,
  defaultUrl = DEFAULT_ANTHROPIC_GATEWAY_URL,
  defaultModel = DEFAULT_L2_MODEL,
  label = 'gatewayUrl',
} = {}) {
  const envUrl = env?.AAP_GATEWAY_URL?.trim() || '';
  const cfgUrl = typeof config?.gatewayUrl === 'string' ? config.gatewayUrl.trim() : '';
  const anthropicBase = env?.ANTHROPIC_BASE_URL?.trim() || '';
  const rawUrl = envUrl || cfgUrl || anthropicBase || defaultUrl;
  const gatewayUrl = normalizeMessagesEndpoint(rawUrl, label);

  const envModel = env?.AAP_MODEL?.trim() || '';
  const cfgModel = typeof config?.model === 'string' ? config.model.trim() : '';
  const anthropicModel = env?.ANTHROPIC_MODEL?.trim() || '';
  const model = envModel || cfgModel || anthropicModel || defaultModel;
  const route = envModel || (typeof config?.modelRoute === 'string' ? config.modelRoute.trim() : '') || model;

  const hasCredential = Boolean(
    env?.AAP_GATEWAY_AUTH_TOKEN?.trim()
    || env?.AAP_COMPUTER_USE_AUTH_TOKEN?.trim()
    || env?.ANTHROPIC_API_KEY?.trim()
    || env?.ANTHROPIC_AUTH_TOKEN?.trim()
    || (typeof config?.gatewayAuthToken === 'string' && config.gatewayAuthToken.trim())
    || (typeof config?.credentialSettings === 'string' && config.credentialSettings.trim())
    || config?.allowEmptyAuth === true,
  );
  const configured = Boolean(envUrl || cfgUrl || anthropicBase || hasCredential);

  const envThinking = env?.AAP_THINKING_EFFORT?.trim() || '';
  const cfgThinking = typeof config?.thinkingEffort === 'string' && config.thinkingEffort.trim()
    ? config.thinkingEffort.trim()
    : (typeof config?.thinking === 'string' ? config.thinking.trim() : '');
  const thinking = envThinking || cfgThinking || 'off';

  const fastModel = env?.AAP_FAST_MODEL?.trim()
    || (typeof config?.fastModel === 'string' ? config.fastModel.trim() : '')
    || '';
  const accurateModel = env?.AAP_ACCURATE_MODEL?.trim()
    || (typeof config?.accurateModel === 'string' ? config.accurateModel.trim() : '')
    || '';
  const speedTier = normalizeSpeedTier(env?.AAP_SPEED_TIER ?? config?.speedTier, 'auto');

  const protocol = String(env?.AAP_GATEWAY_PROTOCOL ?? config?.protocol ?? 'auto').trim().toLowerCase() || 'auto';
  const providerSort = String(env?.AAP_OPENROUTER_PROVIDER_SORT ?? config?.providerSort ?? '').trim().toLowerCase();

  const fastGatewayUrl = normalizeOptionalGatewayUrl(
    env?.AAP_FAST_GATEWAY_URL ?? config?.fastGatewayUrl ?? '',
    `${label} (fast)`,
  );
  const fastCredentialSettings = String(env?.AAP_FAST_CREDENTIAL_SETTINGS ?? config?.fastCredentialSettings ?? '').trim();
  const fastAuthToken = String(env?.AAP_FAST_AUTH_TOKEN ?? config?.fastAuthToken ?? '').trim();
  const fastProtocol = String(env?.AAP_FAST_PROTOCOL ?? config?.fastProtocol ?? '').trim().toLowerCase();

  const accurateGatewayUrl = normalizeOptionalGatewayUrl(
    env?.AAP_ACCURATE_GATEWAY_URL ?? config?.accurateGatewayUrl ?? '',
    `${label} (accurate)`,
  );
  const accurateCredentialSettings = String(env?.AAP_ACCURATE_CREDENTIAL_SETTINGS ?? config?.accurateCredentialSettings ?? '').trim();
  const accurateAuthToken = String(env?.AAP_ACCURATE_AUTH_TOKEN ?? config?.accurateAuthToken ?? '').trim();
  const accurateProtocol = String(env?.AAP_ACCURATE_PROTOCOL ?? config?.accurateProtocol ?? '').trim().toLowerCase();

  const escalationModel = String(env?.AAP_ESCALATION_MODEL ?? config?.escalationModel ?? accurateModel ?? '').trim();
  const escalationGatewayUrl = normalizeOptionalGatewayUrl(
    env?.AAP_ESCALATION_GATEWAY_URL ?? config?.escalationGatewayUrl ?? accurateGatewayUrl ?? '',
    `${label} (escalation)`,
  );
  const escalationCredentialSettings = String(
    env?.AAP_ESCALATION_CREDENTIAL_SETTINGS ?? config?.escalationCredentialSettings ?? accurateCredentialSettings ?? '',
  ).trim();
  const escalationAuthToken = String(env?.AAP_ESCALATION_AUTH_TOKEN ?? config?.escalationAuthToken ?? accurateAuthToken ?? '').trim();
  const escalationProtocol = String(env?.AAP_ESCALATION_PROTOCOL ?? config?.escalationProtocol ?? accurateProtocol ?? protocol ?? 'auto').trim().toLowerCase() || 'auto';

  return {
    gatewayUrl,
    model,
    route,
    thinking,
    fastModel,
    accurateModel,
    speedTier,
    protocol,
    providerSort,
    fastGatewayUrl,
    fastCredentialSettings,
    fastAuthToken,
    fastProtocol,
    accurateGatewayUrl,
    accurateCredentialSettings,
    accurateAuthToken,
    accurateProtocol,
    escalationModel,
    escalationGatewayUrl,
    escalationCredentialSettings,
    escalationAuthToken,
    escalationProtocol,
    configured,
    hasCredential,
  };
}

/**
 * 解析单次任务的速度档位、模型路由与脉冲增量策略（支持 fast / accurate / auto 任意自定义模型 ID，如 Deepseek V4.1 Flash 1214、D1.3 Ultra）。
 */
export function resolveTaskModelProfile({
  gatewayConfig = {},
  speedTier,
  explicitModel,
  explicitThinking,
  complexity = 'standard',
  highVisualFidelity = false,
} = {}) {
  const requestedTier = normalizeSpeedTier(speedTier ?? gatewayConfig?.speedTier, 'auto');
  const effectiveTier = requestedTier !== 'auto'
    ? requestedTier
    : ((highVisualFidelity || complexity === 'complex') ? 'accurate' : 'fast');

  const overrideModel = typeof explicitModel === 'string' ? explicitModel.trim() : '';
  const fallbackModel = gatewayConfig?.route || gatewayConfig?.model || DEFAULT_L2_MODEL;
  const selectedModel = overrideModel
    || (effectiveTier === 'fast'
      ? (gatewayConfig?.fastModel || fallbackModel)
      : (gatewayConfig?.accurateModel || fallbackModel));

  const overrideThinking = typeof explicitThinking === 'string' ? explicitThinking.trim() : '';
  const selectedThinking = overrideThinking
    || (effectiveTier === 'fast' ? 'off' : (gatewayConfig?.thinking || 'off'));

  const resolvedGatewayUrl = (!overrideModel && effectiveTier === 'fast' && gatewayConfig?.fastGatewayUrl)
    ? gatewayConfig.fastGatewayUrl
    : ((!overrideModel && effectiveTier === 'accurate' && gatewayConfig?.accurateGatewayUrl)
      ? gatewayConfig.accurateGatewayUrl
      : (gatewayConfig?.gatewayUrl || DEFAULT_ANTHROPIC_GATEWAY_URL));
  const resolvedCredentialSettings = (!overrideModel && effectiveTier === 'fast' && gatewayConfig?.fastCredentialSettings)
    ? gatewayConfig.fastCredentialSettings
    : ((!overrideModel && effectiveTier === 'accurate' && gatewayConfig?.accurateCredentialSettings)
      ? gatewayConfig.accurateCredentialSettings
      : (gatewayConfig?.credentialSettings || ''));
  const resolvedAuthToken = (!overrideModel && effectiveTier === 'fast' && gatewayConfig?.fastAuthToken)
    ? gatewayConfig.fastAuthToken
    : ((!overrideModel && effectiveTier === 'accurate' && gatewayConfig?.accurateAuthToken)
      ? gatewayConfig.accurateAuthToken
      : (gatewayConfig?.gatewayAuthToken || ''));
  const resolvedProtocol = (!overrideModel && effectiveTier === 'fast' && gatewayConfig?.fastProtocol)
    ? gatewayConfig.fastProtocol
    : ((!overrideModel && effectiveTier === 'accurate' && gatewayConfig?.accurateProtocol)
      ? gatewayConfig.accurateProtocol
      : (gatewayConfig?.protocol || 'auto'));

  const escModel = gatewayConfig?.escalationModel || '';
  const escGatewayUrl = gatewayConfig?.escalationGatewayUrl || gatewayConfig?.gatewayUrl || DEFAULT_ANTHROPIC_GATEWAY_URL;
  const hasEscalation = Boolean(
    escModel
    && (escModel !== selectedModel || (escGatewayUrl && escGatewayUrl !== resolvedGatewayUrl)),
  );
  const escalation = hasEscalation
    ? {
        model: escModel,
        route: escModel,
        gatewayUrl: escGatewayUrl,
        credentialSettings: gatewayConfig?.escalationCredentialSettings || gatewayConfig?.credentialSettings || '',
        gatewayAuthToken: gatewayConfig?.escalationAuthToken || gatewayConfig?.gatewayAuthToken || '',
        protocol: gatewayConfig?.escalationProtocol || gatewayConfig?.protocol || 'auto',
      }
    : null;

  const enableSnapshotDelta = effectiveTier === 'fast' && !highVisualFidelity;
  const recommendedDesktopFidelity = requestedTier === 'fast'
    ? 'fast'
    : (requestedTier === 'accurate' ? 'high' : 'auto');

  return {
    requestedTier,
    effectiveTier,
    model: selectedModel,
    route: selectedModel,
    thinking: selectedThinking,
    gatewayUrl: resolvedGatewayUrl,
    credentialSettings: resolvedCredentialSettings || undefined,
    gatewayAuthToken: resolvedAuthToken || undefined,
    protocol: resolvedProtocol,
    providerSort: gatewayConfig?.providerSort || '',
    escalation,
    enableSnapshotDelta,
    recommendedDesktopFidelity,
  };
}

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
  gatewayUrl = DEFAULT_ANTHROPIC_GATEWAY_URL,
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
  return /gateway credential missing|econnrefused|fetch failed|connect econnrefused/i.test(msg);
}

/**
 * 统一解析网关鉴权 Token（显式 AAP_* 环境变量 -> local.json -> credentialSettings -> ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN -> allowEmptyAuth）。
 * 不向日志或子进程泄露密钥。
 */
export async function resolveSharedGatewayAuthToken({
  config = {},
  env = process.env,
  envKeys = ['AAP_GATEWAY_AUTH_TOKEN'],
  fallbackEnvKeys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  signal,
  missingMessage = 'Gateway credential missing. Set ANTHROPIC_API_KEY / AAP_GATEWAY_AUTH_TOKEN, or configure gatewayAuthToken / credentialSettings in local.json.',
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
    secret = settings.env?.ANTHROPIC_AUTH_TOKEN?.trim()
      || settings.env?.ANTHROPIC_API_KEY?.trim()
      || settings.env?.OPENROUTER_API_KEY?.trim()
      || settings.env?.OPENAI_API_KEY?.trim()
      || (typeof settings.api_key === 'string' ? settings.api_key.trim() : '')
      || (typeof settings.apiKey === 'string' ? settings.apiKey.trim() : '')
      || '';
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

  const isOpenRouterUrl = (() => {
    try {
      return /openrouter\.ai$/i.test(new URL(String(config?.gatewayUrl || '')).hostname);
    } catch {
      return false;
    }
  })();
  const effectiveFallbackEnvKeys = isOpenRouterUrl && !fallbackEnvKeys.includes('OPENROUTER_API_KEY')
    ? ['OPENROUTER_API_KEY', ...fallbackEnvKeys]
    : fallbackEnvKeys;

  if (!secret) {
    for (const key of effectiveFallbackEnvKeys) {
      const val = env[key]?.trim();
      if (val) {
        secret = val;
        break;
      }
    }
  }

  const allowEmpty = config.allowEmptyAuth === true && (!requireGatewayUrlForEmptyAuth || Boolean(config.gatewayUrl));
  if (!secret && !allowEmpty) {
    throw new Error(missingMessage);
  }
  return secret;
}
