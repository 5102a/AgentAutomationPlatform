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
  const hasPayload = Boolean(config.laneHeaders || config.mockRoutes);
  const payload = {
    ...(config.laneHeaders && { laneHeaders: config.laneHeaders }),
    ...(config.mockRoutes && { mockRoutes: config.mockRoutes }),
  };
  const response = await fetch(origin + '/tasks', {
    method: 'POST', headers: { ...headers, 'aap-background': '1',
      ...(hasPayload && { 'content-type': 'application/json' }) },
    ...(hasPayload && { body: JSON.stringify(payload) }),
    signal,
  });
  const task = await response.json();
  if (!response.ok) throw new Error(task.error || 'AAP Stagehand could not create a task.');
  if (!/^[a-f0-9-]{36}$/.test(task.id) || !/^[a-f0-9]{64}$/.test(task.key)) throw new Error('Invalid AAP Stagehand task.');
  let stage, cleanup;
  const finish = (keepOpen = false) => cleanup ??= (async () => {
    try {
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
    return { page: pages[0], finish };
  } catch (error) {
    await finish();
    throw new Error(String(error.message || error).replaceAll(task.key, '[redacted]').replaceAll(binding.token, '[redacted]'));
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
  }
}
