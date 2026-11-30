import { setTimeout } from 'node:timers/promises';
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
 * 轻量探活：这个 provider 的宿主现在在不在。
 *
 * 只读端点文件 + 打一次 /ready，不建立 CDP 会话、不开标签页，因此几百毫秒内就能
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

export async function connectStagehandNative(config, { signal = AbortSignal.timeout(25000) } = {}) {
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
          origin = url;
          break;
        }
      }
    }
    await setTimeout(500, undefined, { signal });
  }
  if (!origin) throw new Error('AAP Stagehand is offline. Open the paired Chrome Profile.');
  const hasPayload = Boolean(config.laneHeaders || config.mockRoutes || config.foreground || config.dialogPolicy || config.downloadDir);
  const payload = {
    ...(config.laneHeaders && { laneHeaders: config.laneHeaders }),
    ...(config.mockRoutes && { mockRoutes: config.mockRoutes }),
    ...(config.foreground === true && { foreground: true }),
    ...(config.dialogPolicy && { dialogPolicy: config.dialogPolicy }),
    ...(config.downloadDir && { downloadDir: config.downloadDir }),
  };
  const response = await fetch(origin + '/tasks', {
    method: 'POST', headers: { ...headers, 'aap-background': config.foreground ? '0' : '1',
      ...(hasPayload && { 'content-type': 'application/json' }) },
    ...(hasPayload && { body: JSON.stringify(payload) }),
    signal,
  });
  const task = await response.json();
  if (!response.ok) throw new Error(task.error || 'AAP Stagehand could not create a task.');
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
  const startRecording = async ({ framesDir, maxDurationMs }) => {
    const res = await fetch(origin + '/tasks/' + task.id + '/recording/start', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ framesDir, maxDurationMs }),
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
  try {
    stage = await createStagehandRuntime(origin.replace('http:', 'ws:') + '/cdp/' + task.id + '/' + task.key);
    signal.throwIfAborted();
    await Promise.race([stage.init(), new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    })]);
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
    return { page: activePage, finish, getDiagnostics, listTabs, switchTab, openTab, setNextDialog, startRecording, stopRecording };
  } catch (error) {
    await finish();
    throw new Error(String(error.message || error).replaceAll(task.key, '[redacted]').replaceAll(binding.token, '[redacted]'));
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
  }
}
