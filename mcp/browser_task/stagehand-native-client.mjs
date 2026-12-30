import { assertAttachTabStartUrlCompatible } from './attach-tab.mjs';
import { evaluateWhenReady, isContextNotReadyError } from './stagehand-navigation-heal.mjs';
import { applyViewport, currentViewport } from './mobile-device.mjs';
import { setTimeout } from 'node:timers/promises';
import { hasAdvancedMockRoutes } from './mock-routes.mjs';
import { createStagehandRuntime } from './stagehand-profile.mjs';
import { nativeFiles, readState } from './stagehand-native-state.mjs';

const STANDBY_TTL_MS = 15_000;
const standbyTabs = new Map();
const standbyWarming = new Set();
const standbyScheduleTimers = new Map();
let standbyPoolClosed = false;

function standbyKeyFor(config) {
  if (!config?.configFile || !config?.name) return '';
  const profile = config?.standbyProfile ? `::${config.standbyProfile}` : '';
  return `${config.configFile}::${config.name}${profile}`;
}

function isStandbyEligible(config) {
  const allowShieldMock = config?.standbyProfile === 'readonly-shield';
  return Boolean(config?.enableStandbyTab)
    && process.env.AAP_BROWSER_STANDBY_TAB !== '0'
    && !config.foreground
    && !config.attachTab
    && !config.laneHeaders
    && !config.laneUrlPrefixes
    && !config.lanePreset
    && (!config.mockRoutes || allowShieldMock)
    && !config.dialogPolicy
    && !config.downloadDir
    && !config.viewport
    && !config.colorScheme;
}

async function warmStandbyBlankTab(key, config) {
  if (!key || standbyPoolClosed || standbyTabs.has(key) || standbyWarming.has(key)) return;
  standbyWarming.add(key);
  try {
    const session = await openFreshNativeSession({
      name: config.name,
      profileDirectoryName: config.profileDirectoryName,
      configFile: config.configFile,
      background: true,
      ...(config.standbyProfile === 'readonly-shield' && config.mockRoutes ? { mockRoutes: config.mockRoutes } : {}),
    }, { signal: AbortSignal.timeout(12_000) });
    if (standbyPoolClosed || standbyTabs.has(key)) {
      await session.finish(false).catch(() => {});
      return;
    }
    const timer = globalThis.setTimeout(() => {
      const cur = standbyTabs.get(key);
      if (!cur || cur.session !== session) return;
      standbyTabs.delete(key);
      void session.finish(false).catch(() => {});
    }, STANDBY_TTL_MS);
    timer.unref?.();
    standbyTabs.set(key, { session, timer });
  } catch {
    // 预热失败静默降级，不阻塞正常开页
  } finally {
    standbyWarming.delete(key);
  }
}

function scheduleStandbyReplenish(key, config) {
  if (!key || standbyPoolClosed || standbyTabs.has(key) || standbyWarming.has(key) || standbyScheduleTimers.has(key)) {
    return;
  }
  const t = globalThis.setTimeout(() => {
    standbyScheduleTimers.delete(key);
    void warmStandbyBlankTab(key, config);
  }, 25);
  t.unref?.();
  standbyScheduleTimers.set(key, t);
}

/**
 * 清理并关闭所有尚未使用的预热空白标签页，确保 MCP 退出或 Idle 回收时零驻留标签页。
 */
export async function closeStandbyNativeTabs({ permanent = false } = {}) {
  if (permanent) standbyPoolClosed = true;
  for (const timer of standbyScheduleTimers.values()) clearTimeout(timer);
  standbyScheduleTimers.clear();
  const entries = [...standbyTabs.values()];
  standbyTabs.clear();
  await Promise.allSettled(entries.map(e => {
    clearTimeout(e.timer);
    return e.session.finish(false).catch(() => {});
  }));
}

export function resetStandbyNativeTabsForTest() {
  standbyPoolClosed = false;
  for (const timer of standbyScheduleTimers.values()) clearTimeout(timer);
  standbyScheduleTimers.clear();
  for (const e of standbyTabs.values()) {
    clearTimeout(e.timer);
    void e.session?.finish?.(false).catch(() => {});
  }
  standbyTabs.clear();
  standbyWarming.clear();
}

export async function readNativeBinding(config) {
  const files = nativeFiles(config.configFile, config.name);
  const binding = await readState(files.pairing);
  if (binding?.version !== 1 || binding.provider !== config.name || binding.profile !== config.profileDirectoryName
      || !/^[0-9a-f-]{36}$/.test(binding.instance) || !/^[0-9a-f]{64}$/.test(binding.token)) {
    throw new Error('Pair AAP Stagehand Runtime with this Chrome Profile from the extension icon first.');
  }
  return binding;
}

/**
 * 建任务时带独立超时与一次重试。
 *
 * MV3 扩展的 Service Worker 可能正好在请求到达的瞬间被回收，表现为连接挂住或
 * 立刻断开。此前这条请求完全依赖外层 signal，宿主一旦卡住就一直挂着；现在给它
 * 自己的超时，并在"没有创建成功"时重试一次——创建任务本身是幂等的（宿主每次
 * 发一个新 id），重试安全。
 */
async function createTaskWithRetry(origin, headers, payload, hasPayload, signal) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    try {
      // MV3 扩展 Service Worker 休眠丢首包时，首试 6s 快速超时重试，避免死等 14s 才重发导致 15s+ 建连尖刺
      const timeout = AbortSignal.timeout(attempt === 0 ? 6_000 : 12_000);
      const response = await fetch(origin + '/tasks', {
        method: 'POST',
        headers: {
          ...headers,
          'aap-background': payload.foreground === true ? '0' : '1',
          ...(hasPayload && { 'content-type': 'application/json' }),
        },
        ...(hasPayload && { body: JSON.stringify(payload) }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(body.error || 'AAP Stagehand could not create a task.');
        const code = /^(ATTACH_TAB_[A-Z_]+|INVALID_ATTACH_TAB):/.exec(error.message)?.[1];
        if (code) error.code = code;
        throw error;
      }
      return body;
    } catch (error) {
      lastError = error;
      if (signal.aborted) throw error;
      // 404/401 及确定性 attachTab 失败（未找到/多候选/已占用/不支持/未升级扩展）无需重试。
      if (/pair|unauthor|forbid|ATTACH_TAB_|INVALID_ATTACH_TAB/i.test(String(error.message ?? ''))) throw error;
      // 注意：本模块的 setTimeout 来自 node:timers/promises，是"等待 ms 毫秒"，
      // 不是回调风格。此前这里写成 setTimeout(resolve, 300)，delay 收到的是函数，
      // 于是每一次重试都会抛 ERR_INVALID_ARG_TYPE，把真实的首个错误盖掉。
      if (attempt < 1) await setTimeout(300);
    }
  }
  throw lastError;
}

/**
 * 轻量探活：这个 provider 的宿主现在在不在。
 *
 * 在多个 Profile 之间挑出真正可用的那个。Windows 与 macOS 走完全相同的路径
 * （端点文件在用户目录，127.0.0.1 回环），不需要任何平台分支。
 */
export async function probeNativeProvider(config, { signal = AbortSignal.timeout(2500) } = {}) {
  const files = nativeFiles(config.configFile, config.name);
  const binding = await readState(files.pairing);
  if (binding?.version !== 1 || binding.provider !== config.name
      || !/^[0-9a-f-]{36}$/.test(binding.instance) || !/^[0-9a-f]{64}$/.test(binding.token)) {
    return { reachable: false, reason: 'not-paired' };
  }
  const endpoint = await readState(files.endpoint);
  if (endpoint?.instance !== binding.instance
      || !Number.isInteger(endpoint.port) || endpoint.port <= 0 || endpoint.port > 65535) {
    return { reachable: false, reason: 'no-endpoint' };
  }
  try {
    const res = await fetch('http://127.0.0.1:' + endpoint.port + '/ready', {
      headers: { authorization: 'Bearer ' + binding.token },
      signal,
    });
    if (!res.ok) return { reachable: false, reason: 'not-ready' };
    const status = await res.json();
    if (status.instance !== binding.instance) return { reachable: false, reason: 'instance-mismatch' };
    return { reachable: true, reason: 'ready' };
  } catch {
    return { reachable: false, reason: 'unreachable' };
  }
}

/**
 * 通知在线的指定 Chrome Profile Native Host 重新拉取并向扩展推送最新 Header Profiles。
 * 离线或未配对时静默返回 synced=false（已写盘，下次 Chrome 打开自动同步）。
 */
export async function notifyNativeProviderHeaderSync(configFile, providerName, { signal = AbortSignal.timeout(2500) } = {}) {
  let files;
  try {
    files = nativeFiles(configFile, providerName);
  } catch {
    return { synced: false, reason: 'invalid-provider' };
  }
  const binding = await readState(files.pairing).catch(() => null);
  if (binding?.version !== 1 || binding.provider !== providerName
      || !/^[0-9a-f-]{36}$/.test(binding.instance) || !/^[0-9a-f]{64}$/.test(binding.token)) {
    return { synced: false, reason: 'not-paired' };
  }
  const endpoint = await readState(files.endpoint).catch(() => null);
  if (endpoint?.instance !== binding.instance
      || !Number.isInteger(endpoint.port) || endpoint.port <= 0 || endpoint.port > 65535) {
    return { synced: false, reason: 'no-endpoint' };
  }
  try {
    const res = await fetch('http://127.0.0.1:' + endpoint.port + '/header-profiles/sync', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + binding.token,
        'content-type': 'application/json',
      },
      body: '{}',
      signal,
    });
    if (!res.ok) return { synced: false, reason: `http-${res.status}` };
    const data = await res.json().catch(() => ({}));
    return { synced: true, pushed: data.pushed === true, provider: providerName };
  } catch {
    return { synced: false, reason: 'unreachable' };
  }
}

/**
 * 只读列出指定配对 Chrome Profile 下所有已打开的标签页（供 browser_tabs / aap_discover(topic='tabs') / attachTab 定位使用）。
 */
export async function listNativeBrowserTabs(config, { signal = AbortSignal.timeout(5000) } = {}) {
  const files = nativeFiles(config.configFile, config.name);
  const binding = await readNativeBinding(config);
  const endpoint = await readState(files.endpoint);
  if (endpoint?.instance !== binding.instance
      || !Number.isInteger(endpoint.port) || endpoint.port <= 0 || endpoint.port > 65535) {
    throw Object.assign(new Error(`AAP Stagehand is offline for profile "${config.name}". Open the paired Chrome Profile.`), {
      code: 'PROFILE_UNAVAILABLE',
    });
  }
  const res = await fetch('http://127.0.0.1:' + endpoint.port + '/tabs', {
    headers: { authorization: 'Bearer ' + binding.token },
    signal,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = body.code || (res.status === 501 ? 'ATTACH_TAB_RUNTIME_UNAVAILABLE' : 'BROWSER_TABS_LIST_FAILED');
    throw Object.assign(new Error(body.error || 'Could not list open tabs from the paired Chrome profile.'), { code });
  }
  return body;
}

async function openFreshNativeSession(config, { signal = AbortSignal.timeout(30_000) } = {}) {
  const files = nativeFiles(config.configFile, config.name);
  const binding = await readNativeBinding(config);
  const headers = { authorization: 'Bearer ' + binding.token };
  const READY_POLL_DELAYS_MS = [60, 120, 200, 300, 450, 500];
  let origin;
  for (let attempt = 0; attempt < 20; attempt++) {
    signal.throwIfAborted();
    const endpoint = await readState(files.endpoint);
    if (endpoint?.instance === binding.instance && Number.isInteger(endpoint.port) && endpoint.port > 0 && endpoint.port <= 65535) {
      const url = 'http://127.0.0.1:' + endpoint.port;
      const ready = await fetch(url + '/ready', { headers, signal }).catch(() => null);
      if (ready?.ok) {
        const status = await ready.json();
        if (status.instance === binding.instance) {
          if (config.laneUrlPrefixes && status.laneUrlPrefixes !== true) {
            throw Object.assign(new Error('The paired browser runtime does not support scoped lane headers.'), {
              code: 'LANE_RUNTIME_UNAVAILABLE',
            });
          }
          if (config.laneHeaders && status.laneHeaders !== true) {
            throw Object.assign(new Error('The paired browser runtime does not support lane headers.'), {
              code: 'LANE_RUNTIME_UNAVAILABLE',
            });
          }
          if (config.mockRoutes && status.mockRoutes !== true) {
            throw Object.assign(new Error('The paired browser runtime does not support mock routes. Reload the AAP extension.'), {
              code: 'MOCK_RUNTIME_UNAVAILABLE',
            });
          }
          if (config.mockRoutes && hasAdvancedMockRoutes(config.mockRoutes) && status.mockRouteHandlers !== true) {
            throw Object.assign(new Error('The paired browser runtime does not support programmable/composite mock routes. Update and reload the AAP extension.'), {
              code: 'MOCK_RUNTIME_UNAVAILABLE',
            });
          }
          if (config.attachTab && status.attachExistingTab !== true) {
            throw Object.assign(new Error('ATTACH_TAB_RUNTIME_UNAVAILABLE: The paired browser runtime does not support attaching existing tabs yet. Update and reload the AAP extension.'), {
              code: 'ATTACH_TAB_RUNTIME_UNAVAILABLE',
            });
          }
          origin = url;
          break;
        }
      }
    }
    const pollDelay = READY_POLL_DELAYS_MS[Math.min(attempt, READY_POLL_DELAYS_MS.length - 1)];
    await setTimeout(pollDelay, undefined, { signal });
  }
  if (!origin) throw new Error('AAP Stagehand is offline. Open the paired Chrome Profile.');
  const hasPayload = Boolean(config.laneHeaders || config.laneUrlPrefixes || config.lanePreset || config.mockRoutes || config.foreground || config.dialogPolicy || config.downloadDir || config.attachTab);
  const payload = {
    ...(config.laneHeaders && { laneHeaders: config.laneHeaders }),
    ...(config.laneUrlPrefixes && { laneUrlPrefixes: config.laneUrlPrefixes }),
    ...(config.lanePreset && { lanePreset: config.lanePreset }),
    ...(config.mockRoutes && { mockRoutes: config.mockRoutes }),
    ...(config.foreground === true && { foreground: true }),
    ...(config.dialogPolicy && { dialogPolicy: config.dialogPolicy }),
    ...(config.downloadDir && { downloadDir: config.downloadDir }),
    ...(config.attachTab && { attachTab: config.attachTab }),
  };
  const task = await createTaskWithRetry(origin, headers, payload, hasPayload, signal);
  if (!/^[a-f0-9-]{36}$/.test(task.id) || !/^[a-f0-9]{64}$/.test(task.key)) throw new Error('Invalid AAP Stagehand task.');
  let stage, cleanup;
  let activePage;
  const isUserOwned = Boolean(config.attachTab);
  const finish = (keepOpen = false) => cleanup ??= (async () => {
    try {
      if ((keepOpen || isUserOwned) && activePage && (currentViewport(activePage) || config.colorScheme)) {
        if (currentViewport(activePage)) await applyViewport(activePage, null).catch(() => {});
        if (config.colorScheme) await activePage.sendCDP('Emulation.setEmulatedMedia', { features: [] }).catch(() => {});
      }
      const result = await fetch(origin + '/tasks/' + task.id + '/finish', {
        method: 'POST', headers: { ...headers, 'aap-keep-open': (keepOpen || isUserOwned) ? '1' : '0' }, signal: AbortSignal.timeout(14000),
      });
      return result.ok ? await result.json() : { status: 'unverified' };
    } catch {
      return { status: 'unverified' };
    } finally {
      await stage?.close().catch(() => {});
    }
  })();
  const getDiagnostics = async ({ observationOnly = false } = {}) => {
    const res = await fetch(origin + '/tasks/' + task.id + '/diagnostics', {
      headers: observationOnly ? { ...headers, 'aap-observation-only': '1' } : headers,
      signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    return res?.ok ? await res.json() : { consoleErrors: [], pageErrors: [], failedRequests: [], dialogs: [], downloads: [], capturedRequests: [] };
  };
  const listTabs = async () => {
    const res = await fetch(origin + '/tasks/' + task.id + '/tabs', { headers, signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Could not list task tabs.');
    return await res.json();
  };
  const switchTab = async tabId => {
    const res = await fetch(origin + '/tasks/' + task.id + '/switch-tab', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ tabId }),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not switch task tab.');
    if (currentViewport(activePage)) await applyViewport(activePage, currentViewport(activePage));
    return data;
  };
  const openTab = async url => {
    const res = await fetch(origin + '/tasks/' + task.id + '/open-tab', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not open task tab.');
    return data;
  };
  const setNextDialog = async ({ action, promptText }) => {
    const res = await fetch(origin + '/tasks/' + task.id + '/dialog', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ action, ...(promptText !== undefined ? { promptText } : {}) }),
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not configure dialog handler.');
    return data;
  };
  const startRecording = async ({ framesDir, maxDurationMs, quality, maxWidth, maxHeight }) => {
    const res = await fetch(origin + '/tasks/' + task.id + '/recording/start', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        framesDir,
        maxDurationMs,
        ...(quality !== undefined ? { quality } : {}),
        ...(maxWidth !== undefined ? { maxWidth } : {}),
        ...(maxHeight !== undefined ? { maxHeight } : {}),
      }),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not start screencast recording.');
    return data;
  };
  const stopRecording = async () => {
    const res = await fetch(origin + '/tasks/' + task.id + '/recording/stop', {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not stop screencast recording.');
    return data;
  };
  let abort;
  let transportClosedReason = null;
  try {
    stage = await createStagehandRuntime(origin.replace('http:', 'ws:') + '/cdp/' + task.id + '/' + task.key);
    signal.throwIfAborted();
    await Promise.race([stage.init(), new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    })]);
    const cdpConn = stage.context?.conn ?? stage.conn;
    cdpConn?.onTransportClosed?.(why => {
      if (!transportClosedReason) transportClosedReason = String(why || 'closed');
    });
    const pages = stage.context.pages();
    if (pages.length !== 1 || (!isUserOwned && pages[0].url() !== 'about:blank')) {
      throw new Error(isUserOwned ? 'Stagehand did not attach to the requested existing tab.' : 'Stagehand did not receive a fresh task tab.');
    }
    activePage = pages[0];
    if (isUserOwned) {
      if (!task.attachedTab || (config.attachTab.tabId != null && config.attachTab.tabId !== task.attachedTab.tabId)) {
        throw Object.assign(new Error('The attached tab identity changed.'), { code: 'ATTACH_TAB_URL_MISMATCH' });
      }
      // The extension enabled Runtime before Stagehand subscribed. Re-emit existing contexts without navigating.
      signal.throwIfAborted();
      await activePage.sendCDP('Runtime.disable');
      await activePage.sendCDP('Runtime.enable');
      try {
        const url = await evaluateWhenReady(async () => {
          const frame = activePage.mainFrameId();
          const href = await activePage.evaluate('location.href');
          if (!href || frame !== activePage.mainFrameId()) throw new Error('Main world not ready after frame change.');
          return href;
        }, { retries: 2, timeoutMs: 1500, signal });
        signal.throwIfAborted();
        assertAttachTabStartUrlCompatible(url, task.attachedTab.url, task.attachedTab.tabId);
      } catch (error) {
        if (!isContextNotReadyError(error) && !error.probeTimeout) throw error;
        throw Object.assign(new Error('Attached tab main frame is not ready. No action was dispatched.'), {
          code: 'ATTACH_TAB_CONTEXT_NOT_READY',
        });
      }
    }
    if (config.viewport) await applyViewport(activePage, config.viewport);
    if (config.colorScheme) {
      await activePage.sendCDP('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: config.colorScheme }],
      });
    }
    return {
      page: activePage,
      finish,
      getDiagnostics,
      listTabs,
      switchTab,
      openTab,
      setNextDialog,
      startRecording,
      stopRecording,
      userOwned: isUserOwned,
      attachedTab: task.attachedTab ?? null,
      isTransportClosed: () => transportClosedReason,
    };
  } catch (error) {
    await finish();
    signal.throwIfAborted();
    const sanitized = new Error(String(error.message || error).replaceAll(task.key, '[redacted]').replaceAll(binding.token, '[redacted]'));
    if (typeof error.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(error.code)) sanitized.code = error.code;
    throw sanitized;
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
  }
}

export async function connectStagehandNative(config, opts = {}) {
  const key = isStandbyEligible(config) ? standbyKeyFor(config) : '';
  if (key && !standbyPoolClosed) {
    const entry = standbyTabs.get(key);
    if (entry) {
      standbyTabs.delete(key);
      clearTimeout(entry.timer);
      let reusable = false;
      try {
        reusable = !entry.session?.isTransportClosed?.() && entry.session?.page?.url?.() === 'about:blank';
      } catch {
        reusable = false;
      }
      if (reusable) {
        scheduleStandbyReplenish(key, config);
        return entry.session;
      }
      void entry.session?.finish?.(false).catch(() => {});
    }
    const session = await openFreshNativeSession(config, opts);
    scheduleStandbyReplenish(key, config);
    return session;
  }
  return await openFreshNativeSession(config, opts);
}
