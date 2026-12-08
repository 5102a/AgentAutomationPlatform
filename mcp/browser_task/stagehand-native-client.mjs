import { setTimeout } from 'node:timers/promises';
import { hasAdvancedMockRoutes } from './mock-routes.mjs';
import { createStagehandRuntime } from './stagehand-profile.mjs';
import { nativeFiles, readState } from './stagehand-native-state.mjs';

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
      const timeout = AbortSignal.timeout(14_000);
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
      if (!response.ok) throw new Error(body.error || 'AAP Stagehand could not create a task.');
      return body;
    } catch (error) {
      lastError = error;
      if (signal.aborted) throw error;
      // 404/401 是确定性的配对问题，重试无益。
      if (/pair|unauthor|forbid/i.test(String(error.message ?? ''))) throw error;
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

export async function connectStagehandNative(config, { signal = AbortSignal.timeout(30_000) } = {}) {
  const files = nativeFiles(config.configFile, config.name);
  const binding = await readNativeBinding(config);
  const headers = { authorization: 'Bearer ' + binding.token };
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
          origin = url;
          break;
        }
      }
    }
    await setTimeout(500, undefined, { signal });
  }
  if (!origin) throw new Error('AAP Stagehand is offline. Open the paired Chrome Profile.');
  const hasPayload = Boolean(config.laneHeaders || config.laneUrlPrefixes || config.lanePreset || config.mockRoutes || config.foreground || config.dialogPolicy || config.downloadDir);
  const payload = {
    ...(config.laneHeaders && { laneHeaders: config.laneHeaders }),
    ...(config.laneUrlPrefixes && { laneUrlPrefixes: config.laneUrlPrefixes }),
    ...(config.lanePreset && { lanePreset: config.lanePreset }),
    ...(config.mockRoutes && { mockRoutes: config.mockRoutes }),
    ...(config.foreground === true && { foreground: true }),
    ...(config.dialogPolicy && { dialogPolicy: config.dialogPolicy }),
    ...(config.downloadDir && { downloadDir: config.downloadDir }),
  };
  const task = await createTaskWithRetry(origin, headers, payload, hasPayload, signal);
  if (!/^[a-f0-9-]{36}$/.test(task.id) || !/^[a-f0-9]{64}$/.test(task.key)) throw new Error('Invalid AAP Stagehand task.');
  let stage, cleanup;
  let activePage;
  const finish = (keepOpen = false) => cleanup ??= (async () => {
    try {
      if (keepOpen && activePage && (config.viewport || config.colorScheme)) {
        if (config.viewport) await activePage.sendCDP('Emulation.clearDeviceMetricsOverride', {}).catch(() => {});
        if (config.colorScheme) await activePage.sendCDP('Emulation.setEmulatedMedia', { features: [] }).catch(() => {});
      }
      const result = await fetch(origin + '/tasks/' + task.id + '/finish', {
        method: 'POST', headers: { ...headers, 'aap-keep-open': keepOpen ? '1' : '0' }, signal: AbortSignal.timeout(14000),
      });
      return result.ok ? await result.json() : { status: 'unverified' };
    } catch {
      return { status: 'unverified' };
    } finally {
      await stage?.close().catch(() => {});
    }
  })();
  const getDiagnostics = async () => {
    const res = await fetch(origin + '/tasks/' + task.id + '/diagnostics', { headers, signal: AbortSignal.timeout(5000) }).catch(() => null);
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
    if (pages.length !== 1 || pages[0].url() !== 'about:blank') throw new Error('Stagehand did not receive a fresh task tab.');
    activePage = pages[0];
    if (config.viewport) {
      await activePage.sendCDP('Emulation.setDeviceMetricsOverride', {
        width: config.viewport.width,
        height: config.viewport.height,
        deviceScaleFactor: config.viewport.deviceScaleFactor ?? 1,
        mobile: Boolean(config.viewport.mobile),
      });
    }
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
      isTransportClosed: () => transportClosedReason,
    };
  } catch (error) {
    await finish();
    throw new Error(String(error.message || error).replaceAll(task.key, '[redacted]').replaceAll(binding.token, '[redacted]'));
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
  }
}
