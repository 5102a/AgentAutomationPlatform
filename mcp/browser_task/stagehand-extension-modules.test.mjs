import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createExtensionModuleHost } from './stagehand-extension-modules.mjs';
import { nativeFiles, readState, writeState } from './stagehand-native-state.mjs';

test('extension modules hot reload and receive only the browser capability API', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-extension-modules-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'demo.mjs');
  const calls = [];
  await writeFile(file, `api => ({ ping: input => ({
    input,
    canReadProcess: typeof process !== 'undefined',
    canUseEval: typeof eval !== 'undefined'
  }) })`);
  const host = createExtensionModuleHost({
    root,
    call: async (op, task, args) => {
      calls.push({ op, task, args });
      return { ok: true };
    },
  });

  assert.deepEqual(await host.invoke('demo', 'ping', { nonce: 'one' }), {
    input: { nonce: 'one' },
    canReadProcess: false,
    canUseEval: false,
  });
  await writeFile(file, `api => ({ ping: async input => {
    const task = await api.browser.open({ url: 'https://example.test/' });
    await api.browser.command(task.taskId, 'Runtime.evaluate', { expression: '1+1' });
    await api.browser.close(task.taskId);
    return { input, calls: [${calls.length}] };
  } })`);
  assert.deepEqual(await host.invoke('demo', 'ping', { nonce: 'two' }), {
    input: { nonce: 'two' },
    calls: [0],
  });
  assert.deepEqual(calls.map(x => x.op), ['open', 'command', 'command', 'close']);
  assert.deepEqual(await host.reload(), [{ id: 'demo', methods: ['ping'] }]);
});

test('extension modules reject invalid ids and methods', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-extension-modules-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'safe.mjs'), `api => ({ ok: () => true })`);
  const host = createExtensionModuleHost({ root, call: async () => ({}) });
  await assert.rejects(host.invoke('../safe', 'ok', null), /Invalid extension module id/);
  await assert.rejects(host.invoke('safe', 'missing', null), /has no method missing/);
});

test('extension modules intercept only their own task and always release paused requests', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-extension-modules-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'bridge.mjs'), `api => {
    const seen = [];
    return {
      open: async () => {
        const task = await api.browser.open({ taskId: 'bridge-task', url: 'https://example.test/' });
        await api.browser.intercept(task.taskId, {
          patterns: [{ urlPattern: '*://example.test/*', requestStage: 'Response' }],
          handle: async ({ params }) => {
            seen.push(params.request.url);
            if (params.request.url.endsWith('/fail')) throw new Error('handler failed');
            if (params.request.url.endsWith('/body')) await api.browser.responseBody(task.taskId, params.requestId);
            return { action: 'continue' };
          },
        });
        return task;
      },
      seen: () => seen,
    };
  }`);
  const calls = [];
  const host = createExtensionModuleHost({
    root,
    call: async (op, task, args) => {
      calls.push({ op, task, method: args?.method });
      if (op === 'command' && args.method === 'Fetch.getResponseBody') {
        return { body: '{"ok":true}', base64Encoded: false };
      }
      return {};
    },
  });

  assert.deepEqual(await host.invoke('bridge', 'open', null), { taskId: 'bridge-task' });
  assert.equal(await host.emit('another-task', 'Fetch.requestPaused', {
    requestId: 'other', request: { url: 'https://example.test/other' },
  }), false);
  assert.equal(await host.emit('bridge-task', 'Fetch.requestPaused', {
    requestId: 'one', responseStatusCode: 200, request: { url: 'https://example.test/body' },
  }), true);
  assert.equal(await host.emit('bridge-task', 'Fetch.requestPaused', {
    requestId: 'two', requestStage: 'Response', request: { url: 'https://example.test/fail' },
  }), true);
  assert.deepEqual(await host.invoke('bridge', 'seen', null), [
    'https://example.test/body',
    'https://example.test/fail',
  ]);
  assert.deepEqual(calls.slice(-3).map(item => item.method), [
    'Fetch.getResponseBody',
    'Fetch.continueResponse',
    'Fetch.continueResponse',
  ]);

  await host.reload();
  assert.equal(await host.emit('bridge-task', 'Fetch.requestPaused', {
    requestId: 'three', request: { url: 'https://example.test/after-reload' },
  }), false);
  assert.ok(calls.some(item => item.method === 'Fetch.disable'));
  assert.ok(calls.some(item => item.op === 'close' && item.task === 'bridge-task'));
});

test('native host exposes hot-reloaded modules over its authenticated local endpoint', { timeout: 10_000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-extension-host-'));
  const modules = path.join(root, 'modules');
  const configFile = path.join(root, 'local.json');
  await mkdir(modules);
  await writeState(configFile, {
    browserProviders: [{ name: 'ai', profileDirectoryName: 'Profile 1', origins: [], enabled: true, transport: 'stagehand-native' }],
  });
  await writeFile(path.join(modules, 'ping.mjs'), 'api => ({ ping: input => ({ version: 1, input }) })');

  const hostScript = fileURLToPath(new URL('./stagehand-native-host.mjs', import.meta.url));
  const child = spawn(process.execPath, [hostScript, configFile, '*'], {
    cwd: path.dirname(hostScript),
    env: { ...process.env, AAP_EXTENSION_MODULES_DIR: modules },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  t.after(async () => {
    child.stdin.end();
    child.kill();
    await rm(root, { recursive: true, force: true });
  });

  let buffer = Buffer.alloc(0);
  const messages = [];
  const waiters = [];
  child.stdout.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const size = buffer.readUInt32LE(0);
      if (buffer.length < size + 4) break;
      const message = JSON.parse(buffer.subarray(4, size + 4).toString('utf8'));
      buffer = buffer.subarray(size + 4);
      const waiter = waiters.shift();
      if (waiter) waiter(message);
      else messages.push(message);
    }
  });
  const next = () => messages.length > 0
    ? Promise.resolve(messages.shift())
    : new Promise(resolve => waiters.push(resolve));
  const send = value => {
    const body = Buffer.from(JSON.stringify(value));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    child.stdin.write(Buffer.concat([header, body]));
  };

  const instance = randomUUID();
  const token = randomBytes(32).toString('hex');
  send({ type: 'hello', instance });
  assert.equal((await next()).canApprove, true);
  send({ type: 'approve', provider: 'ai', instance, token });
  assert.equal((await next()).canUnpair, true);

  const endpoint = await readState(nativeFiles(configFile, 'ai').endpoint);
  const call = async () => {
    const response = await fetch(`http://127.0.0.1:${endpoint.port}/extension-modules/ping/ping`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ nonce: 'one' }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(await call(), { ok: true, result: { version: 1, input: { nonce: 'one' } } });
  await writeFile(path.join(modules, 'ping.mjs'), 'api => ({ ping: input => ({ version: 2, input }) })');
  assert.deepEqual(await call(), { ok: true, result: { version: 2, input: { nonce: 'one' } } });
});
