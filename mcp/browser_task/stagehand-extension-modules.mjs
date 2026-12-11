import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

const MAX_MODULE_BYTES = 256 * 1024;
const MAX_METHODS = 64;
const MAX_PATTERNS = 32;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REQUEST_STAGES = new Set(['Request', 'Response']);

function sandbox() {
  const context = vm.createContext({
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    eval: undefined,
    Function: undefined,
    setTimeout,
    clearTimeout,
  }, {
    name: 'aap-extension-module',
    codeGeneration: { strings: false, wasm: false },
  });
  return context;
}

function compile(source, filename) {
  let fn;
  try {
    fn = new vm.Script(`(${source})`, { filename }).runInContext(sandbox(), { timeout: 1000 });
  } catch (error) {
    throw new Error(`Invalid extension module ${filename}: ${error.message}`);
  }
  if (typeof fn !== 'function') throw new Error(`Extension module ${filename} must export a factory function.`);
  return fn;
}

function makeBrowserApiSet(call) {
  const states = new Map();
  function forModule(owner) {
    let state = states.get(owner);
    if (state) return state.api;

    const tasks = new Map();
    const interceptors = new Map();
    const api = Object.freeze({
      newTaskId: () => randomUUID(),
      async open({ taskId = randomUUID(), url, foreground = false } = {}) {
        if (!TASK_ID_RE.test(taskId)) throw new Error('Invalid browser task id.');
        if (tasks.has(taskId)) throw new Error('Browser task id is already open.');
        await call('open', taskId, { foreground: foreground === true, extensionEvents: true });
        tasks.set(taskId, { url: '' });
        if (url) {
          await api.command(taskId, 'Page.navigate', { url: String(url) });
          tasks.get(taskId).url = String(url);
        }
        return { taskId };
      },
      async command(taskId, method, params = {}) {
        if (!tasks.has(taskId)) throw new Error('Browser task is not open.');
        return call('command', taskId, { method: String(method), params });
      },
      async responseBody(taskId, requestId) {
        if (!tasks.has(taskId)) throw new Error('Browser task is not open.');
        return call('command', taskId, {
          method: 'Fetch.getResponseBody',
          params: { requestId: String(requestId) },
        });
      },
      async intercept(taskId, { patterns, handle } = {}) {
        if (!tasks.has(taskId)) throw new Error('Browser task is not open.');
        if (typeof handle !== 'function') throw new Error('Interceptor handle must be a function.');
        if (!Array.isArray(patterns) || patterns.length === 0 || patterns.length > MAX_PATTERNS) {
          throw new Error(`Interceptor patterns must contain 1-${MAX_PATTERNS} entries.`);
        }
        const normalized = patterns.map(pattern => {
          if (!pattern || typeof pattern !== 'object'
              || typeof pattern.urlPattern !== 'string' || !pattern.urlPattern
              || !REQUEST_STAGES.has(pattern.requestStage || 'Request')) {
            throw new Error('Invalid interceptor pattern.');
          }
          return { urlPattern: pattern.urlPattern, requestStage: pattern.requestStage || 'Request' };
        });
        await api.unintercept(taskId);
        await call('command', taskId, { method: 'Fetch.enable', params: { patterns: normalized } });
        interceptors.set(taskId, { handle, queue: Promise.resolve() });
        return { patterns: normalized };
      },
      async unintercept(taskId) {
        if (!interceptors.delete(taskId)) return { disabled: false };
        await call('command', taskId, { method: 'Fetch.disable', params: {} }).catch(() => {});
        return { disabled: true };
      },
      async close(taskId) {
        if (!tasks.has(taskId)) return { closed: false };
        await api.unintercept(taskId);
        tasks.delete(taskId);
        await call('close', taskId, {});
        return { closed: true };
      },
    });

    async function emit(taskId, method, params = {}) {
      if (!tasks.has(taskId)) return false;
      const interceptor = interceptors.get(taskId);
      if (!interceptor) return false;
      if (method !== 'Fetch.requestPaused' && method !== 'Fetch.authRequired') return false;
      interceptor.queue = interceptor.queue.then(async () => {
        if (interceptors.get(taskId) !== interceptor || !tasks.has(taskId)) return;
        let action;
        try {
          action = await interceptor.handle({ method, params });
        } catch {}
        try {
          if (method === 'Fetch.authRequired') {
            await call('command', taskId, {
              method: 'Fetch.continueWithAuth',
              params: { requestId: params.requestId, authChallengeResponse: { response: 'CancelAuth' } },
            });
            return;
          }
          if (action?.action === 'fulfill') {
            await call('command', taskId, {
              method: 'Fetch.fulfillRequest',
              params: {
                requestId: params.requestId,
                responseCode: Number(action.responseCode),
                responseHeaders: action.responseHeaders || [],
                body: action.bodyBase64 || Buffer.from(String(action.body ?? ''), 'utf8').toString('base64'),
              },
            });
            return;
          }
          const isResponse = params.requestStage === 'Response'
            || params.responseStatusCode !== undefined
            || params.responseErrorReason !== undefined;
          await call('command', taskId, {
            method: isResponse ? 'Fetch.continueResponse' : 'Fetch.continueRequest',
            params: { requestId: params.requestId },
          });
        } catch {}
      });
      await interceptor.queue;
      return true;
    }

    async function cleanup() {
      await Promise.all([...tasks.keys()].map(taskId => api.close(taskId).catch(() => {})));
      interceptors.clear();
      states.delete(owner);
    }

    state = { api, emit, cleanup };
    states.set(owner, state);
    return api;
  }

  return {
    forModule,
    async emit(taskId, method, params) {
      for (const state of states.values()) {
        if (await state.emit(taskId, method, params)) return true;
      }
      return false;
    },
    async cleanup(owner) {
      await states.get(owner)?.cleanup();
    },
    async cleanupAll() {
      await Promise.all([...states.keys()].map(owner => states.get(owner)?.cleanup()));
    },
  };
}

export function createExtensionModuleHost({ root, call }) {
  if (typeof root !== 'string' || !root) throw new Error('Extension module root is required.');
  if (typeof call !== 'function') throw new Error('Extension module browser call is required.');
  const browsers = makeBrowserApiSet(call);
  const cache = new Map();
  const queues = new Map();

  const fileFor = id => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) throw new Error('Invalid extension module id.');
    return path.join(root, `${id}.mjs`);
  };

  async function load(id) {
    const filename = fileFor(id);
    const info = await stat(filename);
    if (!info.isFile()) throw new Error('Extension module not found.');
    if (info.size > MAX_MODULE_BYTES) throw new Error('Extension module is too large.');
    const stamp = `${info.mtimeMs}:${info.size}`;
    const hit = cache.get(id);
    if (hit?.stamp === stamp) return hit.exports;
    const source = (await readFile(filename, 'utf8')).replace(/^\uFEFF/, '').trim();
    const factory = compile(source, `${id}.mjs`);
    if (hit) await browsers.cleanup(id);
    const browser = browsers.forModule(id);
    const exports = factory(Object.freeze({ browser }));
    if (!exports || typeof exports !== 'object' || Array.isArray(exports)) {
      throw new Error(`Extension module ${id} factory must return an object.`);
    }
    const methods = Object.keys(exports);
    if (methods.length > MAX_METHODS) throw new Error('Extension module exposes too many methods.');
    for (const name of methods) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) || typeof exports[name] !== 'function') {
        throw new Error(`Extension module ${id} exposes an invalid method: ${name}`);
      }
    }
    cache.set(id, { stamp, exports: Object.freeze(exports) });
    return cache.get(id).exports;
  }

  async function invoke(id, method, input) {
    const key = `${id}:${method}`;
    const previous = queues.get(key) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(async () => {
      const exports = await load(id);
      const fn = exports[method];
      if (typeof fn !== 'function') throw new Error(`Extension module ${id} has no method ${method}.`);
      const output = await fn(input);
      return output === undefined ? undefined : JSON.parse(JSON.stringify(output));
    });
    queues.set(key, run);
    try {
      return await run;
    } finally {
      if (queues.get(key) === run) queues.delete(key);
    }
  }

  async function reload() {
    await browsers.cleanupAll();
    cache.clear();
    const names = (await readdir(root, { withFileTypes: true }).catch(() => []))
      .filter(entry => entry.isFile() && entry.name.endsWith('.mjs'))
      .map(entry => entry.name.slice(0, -4))
      .sort();
    const modules = [];
    for (const id of names) {
      try {
        modules.push({ id, methods: Object.keys(await load(id)) });
      } catch (error) {
        modules.push({ id, error: String(error?.message || error) });
      }
    }
    return modules;
  }

  return {
    invoke,
    reload,
    emit: (taskId, method, params) => browsers.emit(taskId, method, params),
    cleanup: () => browsers.cleanupAll(),
  };
}
