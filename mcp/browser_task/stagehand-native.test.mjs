import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import WebSocket, { WebSocketServer } from 'ws';
import { createIsolatedLaneRelay } from './stagehand-isolated-lane.mjs';
import { connectStagehandNative } from './stagehand-native-client.mjs';
import { listenLoopback } from './test/loopback-port.mjs';
import {
  chromeLocalStatePaths,
  extensionIdFromManifestKey,
  nativeFiles,
  listUnregisteredChromeProfiles,
  readChromeProfileNames,
  posixNativeMessagingDirs,
  readState,
  renderPosixNativeLauncher,
  updateNativeConfig,
  pairCurrentNativeWindow,
  writeState,
} from './stagehand-native-state.mjs';

test('paired lane resumes a paused Service Worker before its Network replies, including during keepOpen', async () => {
  const laneHeaders = { 'x-test-lane': 'probe' };
  const calls = [];
  const replies = [];
  const pendingNetwork = new Map();
  const beforeResume = Promise.withResolvers();
  let onDebugEvent;
  const event = { addListener() {} };
  const port = { postMessage: reply => replies.push(reply) };
  const chrome = {
    tabs: {
      onCreated: event, onRemoved: event,
      create: async () => ({ id: 7 }),
      remove: async () => assert.fail('KeepOpen unexpectedly removed the task tab.'),
    },
    debugger: {
      onEvent: { addListener(listener) { onDebugEvent = listener; } }, onDetach: event,
      attach: async () => {},
      detach: async () => { calls.push(['detach']); },
      async sendCommand({ sessionId }, method, params) {
        calls.push([method, sessionId, JSON.stringify(params?.headers ?? params?.filter)]);
        if (sessionId?.startsWith('sw-')) {
          if (method === 'Network.enable' || method === 'Network.setExtraHTTPHeaders' && Object.keys(params.headers).length) {
            const command = Promise.withResolvers();
            const queued = pendingNetwork.get(sessionId) ?? [];
            pendingNetwork.set(sessionId, [...queued, command]);
            return command.promise;
          }
          if (sessionId === 'sw-closing' && method === 'Target.setAutoAttach') await beforeResume.promise;
          if (method === 'Runtime.runIfWaitingForDebugger') {
            assert.equal(pendingNetwork.get(sessionId).length, 2);
            for (const command of pendingNetwork.get(sessionId)) command.resolve();
          }
        }
        return { targetInfo: { targetId: 'page', type: 'page' } };
      },
    },
    windows: { getLastFocused: async () => ({ id: 1 }) },
    runtime: { onMessage: event, onInstalled: event, onStartup: event },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./stagehand-extension/worker.js', import.meta.url), 'utf8');
  const respond = runInNewContext(source + '\nnative = port; respond;', { chrome, port });
  await respond(port, { id: 1, task: 'tab', op: 'open', laneHeaders });
  assert.equal(replies.at(-1).result.targetInfo.targetId, 'page', 'Opening a page does not wait for a SharedWorker attachment.');
  const filter = [{ type: 'iframe' }, { type: 'worker' }, { type: 'shared_worker' }, { type: 'service_worker' }, { exclude: true }];
  assert.deepEqual(JSON.parse(calls.find(([method]) => method === 'Target.setAutoAttach')[2]), filter);

  const attach = (sessionId, type) => onDebugEvent({ tabId: 7 }, 'Target.attachedToTarget', {
    sessionId, targetInfo: { type }, waitingForDebugger: true,
  });
  const commands = sessionId => calls.filter(([, id]) => id === sessionId).map(([method]) => method);
  const setup = ['Network.enable', 'Network.setExtraHTTPHeaders', 'Target.setAutoAttach'];
  for (const [sessionId, type] of [['sw-running', 'service_worker'], ['shared', 'shared_worker']]) {
    attach(sessionId, type);
    await setImmediate();
    assert.deepEqual(commands(sessionId), [...setup, 'Runtime.runIfWaitingForDebugger']);
    assert.equal(replies.at(-1).params.sessionId, sessionId);
  }
  attach('sw-closing', 'service_worker');
  const closing = respond(port, { id: 2, task: 'tab', op: 'close', keepOpen: true });
  await setImmediate();
  assert.deepEqual(commands('sw-closing'), setup);
  assert.equal(calls.some(([method]) => method === 'detach'), false);
  beforeResume.resolve();
  await closing;
  assert.equal(replies.at(-1).error, undefined);
  assert.equal(replies.some(reply => reply.params?.sessionId === 'sw-closing'), false);
  assert.deepEqual(calls.slice(-6), [
    ['Runtime.runIfWaitingForDebugger', 'sw-closing', undefined],
    ...[undefined, 'sw-running', 'shared', 'sw-closing'].map(id => ['Network.setExtraHTTPHeaders', id, '{}']),
    ['detach'],
  ]);
});

test('isolated lane relay forwards a paused Service Worker to Stagehand before Network replies', { timeout: 5000 }, async t => {
  const cdp = createServer((_req, res) => res.end(JSON.stringify({
    webSocketDebuggerUrl: 'ws://127.0.0.1:' + cdp.address().port,
  })));
  const sockets = new WebSocketServer({ server: cdp });
  t.after(() => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    cdp.close();
  });
  await listenLoopback(cdp);
  const headers = { 'x-test-lane': 'probe' };
  const relay = await createIsolatedLaneRelay('http://127.0.0.1:' + cdp.address().port, headers);
  t.after(() => relay.close());
  const connected = once(sockets, 'connection');
  const stagehand = new WebSocket(relay.url);
  const [chrome] = await connected;
  await once(stagehand, 'open');
  const received = socket => {
    const messages = on(socket, 'message', { signal: t.signal });
    return async () => JSON.parse((await messages.next()).value[0]);
  };
  const nextCommand = received(chrome);
  const nextEvent = received(stagehand);
  const send = (socket, payload) => socket.send(JSON.stringify(payload));
  const attached = (sessionId, type, url = 'http://127.0.0.1/sw.js') => ({
    method: 'Target.attachedToTarget', params: { sessionId, targetInfo: { type, url }, waitingForDebugger: true },
  });
  const reply = ({ id }) => send(chrome, { id, result: {} });
  const serviceWorker = attached('site-worker', 'service_worker');
  send(chrome, serviceWorker);
  const enable = await nextCommand();
  const setHeaders = await nextCommand();
  assert.equal(enable.method, 'Network.enable');
  assert.equal(setHeaders.method, 'Network.setExtraHTTPHeaders');
  assert.deepEqual(setHeaders.params, { headers });
  assert.equal(enable.sessionId, serviceWorker.params.sessionId);
  assert.equal(setHeaders.sessionId, serviceWorker.params.sessionId);
  assert.deepEqual(await nextEvent(), serviceWorker);
  const resume = { id: 1, sessionId: serviceWorker.params.sessionId, method: 'Runtime.runIfWaitingForDebugger' };
  send(stagehand, resume);
  assert.deepEqual(await nextCommand(), resume);
  for (const command of [enable, setHeaders, resume]) reply(command);
  assert.deepEqual(await nextEvent(), { id: 1, result: {} });

  const extension = attached('extension', 'service_worker', 'chrome-extension://extension/sw.js');
  send(chrome, extension);
  assert.deepEqual(await nextEvent(), extension);
  const dedicatedWorker = attached('dedicated', 'worker');
  send(chrome, dedicatedWorker);
  for (const method of ['Network.enable', 'Network.setExtraHTTPHeaders', 'Target.setAutoAttach', 'Runtime.runIfWaitingForDebugger']) {
    const command = await nextCommand();
    assert.equal(command.sessionId, 'dedicated');
    assert.equal(command.method, method);
    reply(command);
  }
  assert.deepEqual(await nextEvent(), dedicatedWorker);

  const closingWorker = attached('closing', 'service_worker');
  send(chrome, closingWorker);
  assert.equal((await nextCommand()).sessionId, 'closing');
  assert.equal((await nextCommand()).sessionId, 'closing');
  assert.deepEqual(await nextEvent(), closingWorker);
  const closed = once(chrome, 'close');
  stagehand.terminate();
  await closed;
});

test('native browser pairing is isolated by provider and cannot be overwritten by a new approval', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-native-pairing-'));
  try {
    const config = path.join(dir, 'local.json');
    const ai = nativeFiles(config, 'ai');
    const other = nativeFiles(config, 'another');
    assert.notEqual(ai.pairing, other.pairing);
    assert.throws(() => nativeFiles(config, '../different-provider'), /Invalid Stagehand provider/);
    assert.equal(await readState(ai.pairing), null);

    const original = { version: 1, provider: 'ai', profile: 'Profile 1', instance: 'first', token: 'test-token' };
    await writeState(ai.pairing, original, true);
    await assert.rejects(writeState(ai.pairing, { ...original, instance: 'second' }, true), { code: 'EEXIST' });
    assert.deepEqual(await readState(ai.pairing), original);
    await writeState(ai.endpoint, { port: 10240 });
    await writeState(ai.endpoint, { port: 10241 });
    assert.deepEqual(await readState(ai.endpoint), { port: 10241 });
    assert.equal(await readState(other.pairing), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('POSIX native host helpers derive extension ID, manifest dirs, and safely quoted launcher', () => {
  const id = extensionIdFromManifestKey(Buffer.from('test-key').toString('base64'));
  assert.match(id, /^[a-p]{32}$/);
  // 用"必需项都在"代替深比较：目录集合随浏览器产品线增长（CfT / Brave），
  // 锁死完整数组会让"新增一个正确目录"被误报成回归。
  const darwinDirs = posixNativeMessagingDirs('darwin', '/Users/dev');
  for (const required of [
    '/Users/dev/Library/Application Support/Google/Chrome/NativeMessagingHosts',
    '/Users/dev/Library/Application Support/Chromium/NativeMessagingHosts',
  ]) assert.ok(darwinDirs.includes(required), `缺少必需目录：${required}`);
  assert.deepEqual(posixNativeMessagingDirs('linux', '/home/dev').slice(0, 3), [
    '/home/dev/.config/google-chrome/NativeMessagingHosts',
    '/home/dev/.config/chromium/NativeMessagingHosts',
    '/home/dev/.config/google-chrome-for-testing/NativeMessagingHosts',
  ]);
  assert.deepEqual(posixNativeMessagingDirs('win32', 'C:\\Users\\dev'), []);
  const darwinStates = chromeLocalStatePaths('darwin', '/Users/dev');
  for (const required of [
    '/Users/dev/Library/Application Support/Google/Chrome/Local State',
    '/Users/dev/Library/Application Support/Chromium/Local State',
  ]) assert.ok(darwinStates.includes(required), `缺少必需 Local State：${required}`);
  assert.deepEqual(chromeLocalStatePaths('win32', 'C:\\Users\\dev', {}).slice(0, 1), [
    'C:\\Users\\dev\\AppData\\Local\\Google\\Chrome\\User Data\\Local State',
  ]);
  const script = renderPosixNativeLauncher('/usr/local/bin/node', "/tmp/a'b/host.mjs", '/tmp/local.json', 'ai');
  assert.ok(script.startsWith('#!/bin/sh\n'));
  assert.ok(script.includes("'/tmp/a'\\''b/host.mjs'"), 'unsafe path segments must stay shell-quoted');
  // node 由 nvm/Homebrew 管理时升级会删掉旧 execPath，因此启动器必须带回退链，
  // 否则会在 Chrome 启动原生宿主时静默失败，表现为浏览器能力整体不可用。
  assert.ok(script.includes('[ -x \'/usr/local/bin/node\' ]'), 'preferred node path is tried first');
  assert.ok(script.includes('/opt/homebrew/bin/node'), 'macOS Apple Silicon fallback present');
  assert.ok(script.includes('command -v node'), 'falls back to PATH lookup');
  assert.ok(script.includes('exec "$NODE"'), 'runs the resolved node, not a hardcoded path');
});

function startTestNativeHost(configFile, env, requestedProvider = '*') {
  const hostScript = fileURLToPath(new URL('./stagehand-native-host.mjs', import.meta.url));
  const child = spawn(process.execPath, [hostScript, configFile, requestedProvider], {
    env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  let buf = Buffer.alloc(0);
  const waiters = [];
  const queue = [];
  child.stdout.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      const msg = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
      buf = buf.subarray(4 + len);
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else queue.push(msg);
    }
  });
  return {
    child,
    send(obj) {
      const body = Buffer.from(JSON.stringify(obj));
      const hdr = Buffer.alloc(4);
      hdr.writeUInt32LE(body.length, 0);
      child.stdin.write(Buffer.concat([hdr, body]));
    },
    next() {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for native host reply')), 5000);
        waiters.push(msg => { clearTimeout(timer); resolve(msg); });
      });
    },
    close() {
      child.stdin.end();
      child.kill();
    },
  };
}

test('multi-profile native host pairs multiple Chrome profiles independently and auto-routes reconnects', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-native-multi-'));
  const hostScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'stagehand-native-host.mjs');
  const configFile = path.join(dir, 'local.json');
  await writeState(configFile, { browserProviders: [] });
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, XDG_CONFIG_HOME: path.join(dir, '.config') };
  const [chromeStateFile] = chromeLocalStatePaths(process.platform, dir, env);
  await mkdir(path.dirname(chromeStateFile), { recursive: true });
  await writeFile(chromeStateFile, JSON.stringify({ profile: { info_cache: {
    'Profile 11': { name: '未登记测试' },
    'Profile 12': { name: ' ' },
    'Guest Profile': { name: '访客测试' },
    'Profile 18': { name: '测试 18' },
    'Profile 19': { name: '测试 19' },
    'Profile 20': { name: '停用测试' },
  } } }));
  const discoveredProfiles = [
    { profileDirectoryName: 'Profile 11', displayName: '未登记测试' },
    { profileDirectoryName: 'Profile 12', displayName: 'Profile 12' },
  ];

  const spawned = [];
  function startHost() {
    const host = startTestNativeHost(configFile, env);
    spawned.push(host.child);
    return host;
  }

  try {
    const unconfigured = spawn(process.execPath, [hostScript, configFile, 'p18'], {
      env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    });
    spawned.push(unconfigured);
    let startupError = '';
    unconfigured.stderr.setEncoding('utf8').on('data', chunk => { startupError += chunk; });
    const [exitCode] = await once(unconfigured, 'close');
    assert.equal(exitCode, 1);
    assert.match(startupError, /Stagehand native provider is not configured/);

    const config = {
      browserProviders: [
        { name: 'p18', profileDirectoryName: 'Profile 18', origins: [], enabled: true, transport: 'stagehand-native' },
        { name: 'p19', profileDirectoryName: 'Profile 19', origins: [], enabled: true, transport: 'stagehand-native' },
        { name: 'p20', profileDirectoryName: 'Profile 20', enabled: false, transport: 'stagehand-native' },
      ],
    };
    await writeState(configFile, config);

    // 1. Profile 18 pairs as p18
    const instA = randomUUID(), tokA = randomBytes(32).toString('hex');
    const hostA = startHost();
    hostA.send({ type: 'hello', instance: instA });
    const helloA = await hostA.next();
    assert.equal(helloA.canApprove, true);
    assert.deepEqual(helloA.candidates.map(c => c.name), ['p18', 'p19']);
    assert.deepEqual(helloA.discoveredProfiles, discoveredProfiles);
    const discoveredProvider = 'chrome-profile-11';
    for (const type of ['approve', 'switch']) {
      hostA.send({ type, provider: discoveredProvider, instance: instA, token: tokA });
      assert.match((await hostA.next()).message, /Unknown Stagehand provider/);
    }
    assert.deepEqual(await readState(configFile), config);
    const { pairing, endpoint } = nativeFiles(configFile, discoveredProvider);
    assert.equal(await readState(pairing), null);
    assert.equal(await readState(endpoint), null);

    hostA.send({ type: 'approve', provider: 'p18', instance: instA, token: tokA });
    const approvedA = await hostA.next();
    assert.match(approvedA.message, /已连接 AAP（/);
    assert.equal(approvedA.overview.find(item => item.name === 'p18').current, true);
    assert.deepEqual(approvedA.discoveredProfiles, discoveredProfiles);
    hostA.close();

    // 2. Profile 19 sees only p19 remaining and pairs independently
    const instB = randomUUID(), tokB = randomBytes(32).toString('hex');
    const hostB = startHost();
    hostB.send({ type: 'hello', instance: instB });
    const helloB = await hostB.next();
    assert.equal(helloB.canApprove, true);
    assert.deepEqual(helloB.candidates.map(c => c.name), ['p19']);
    hostB.send({ type: 'approve', provider: 'p19', instance: instB, token: tokB });
    const approvedB = await hostB.next();
    assert.match(approvedB.message, /已连接 AAP（/);
    assert.equal(approvedB.overview.find(item => item.name === 'p19').current, true);
    hostB.close();

    // 3. Reconnecting Profile 18 auto-routes back to p18 without prompt and exposes overview + canUnpair
    const hostA2 = startHost();
    hostA2.send({ type: 'hello', instance: instA, token: tokA });
    const reconA = await hostA2.next();
    assert.equal(reconA.canApprove, false);
    assert.equal(reconA.canUnpair, true);
    assert.equal(reconA.overview.length, 2);
    assert.equal(reconA.overview.find(item => item.name === 'p18').current, true);
    assert.match(reconA.message, /已连接 AAP/);
    const laneHeaders = { 'x-aap-example-lane': 'example' };
    const pairedConfig = { configFile, name: 'p18', profileDirectoryName: 'Profile 18', laneHeaders };
    await assert.rejects(connectStagehandNative(pairedConfig), /does not support lane headers/);

    // 4. Unpairing p18 releases the slot and lets the extension re-pair immediately
    hostA2.send({ type: 'unpair', instance: instA, token: tokA });
    const afterUnpair = await hostA2.next();
    assert.equal(afterUnpair.canApprove, true);
    assert.equal(afterUnpair.canUnpair, false);
    assert.deepEqual(afterUnpair.candidates.map(c => c.name), ['p18']);
    assert.equal(afterUnpair.overview.find(item => item.name === 'p18').paired, false);
    // Re-pair p18 with fresh token, then force-switch directly onto already-paired p19
    const tokA2 = randomBytes(32).toString('hex');
    hostA2.send({ type: 'approve', provider: 'p18', instance: instA, token: tokA2 });
    const repaired = await hostA2.next();
    assert.equal(repaired.canUnpair, true);

    hostA2.send({ type: 'switch', provider: 'p19', instance: instA, token: tokA2 });
    const switched = await hostA2.next();
    assert.equal(switched.canUnpair, true, switched.message);
    assert.equal(switched.overview.find(item => item.name === 'p19').current, true);
    assert.equal(switched.overview.find(item => item.name === 'p18').paired, false);
    // Switch back to p18 and re-pair p19 so step 5 still tests all-paired rejection
    hostA2.send({ type: 'switch', provider: 'p18', instance: instA, token: tokA2 });
    await hostA2.next();
    hostA2.close();

    const hostB2 = startHost();
    hostB2.send({ type: 'hello', instance: instB });
    await hostB2.next();
    hostB2.send({ type: 'approve', provider: 'p19', instance: instB, token: tokB });
    await hostB2.next();
    hostB2.close();

    // 5. Unknown 3rd profile is rejected once all providers are paired
    const hostC = startHost();
    hostC.send({ type: 'hello', instance: randomUUID() });
    const helloC = await hostC.next();
    assert.equal(helloC.canApprove, false);
    assert.match(helloC.message, /不匹配/);
    assert.deepEqual(helloC.discoveredProfiles, discoveredProfiles);
    hostC.close();

    const hostLane = startHost();
    hostLane.send({ type: 'hello', instance: instA, token: tokA2, laneHeaders: true });
    assert.equal((await hostLane.next()).canUnpair, true);
    const { port } = await readState(nativeFiles(configFile, 'p18').endpoint);
    const origin = 'http://127.0.0.1:' + port;
    const headers = { authorization: 'Bearer ' + tokA2 };
    const ready = await fetch(origin + '/ready', { headers }).then(response => response.json());
    assert.equal(ready.laneHeaders, true);
    assert.equal((await fetch(origin + '/ready')).status, 404);
    const create = (body, signal) => fetch(origin + '/tasks', {
      method: 'POST', headers: { ...headers, ...(body && { 'content-type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }), signal,
    });
    assert.equal((await create({ laneHeaders: { Authorization: 'sensitive-example' } })).status, 400);
    assert.equal((await create({ laneHeaders: { 'x-too-long': 'x'.repeat(4096) } })).status, 400);
    const oldCall = create();
    const oldOpen = await hostLane.next();
    assert.equal(oldOpen.op, 'open');
    assert.equal(Object.hasOwn(oldOpen, 'laneHeaders'), false);
    hostLane.send({ type: 'reply', id: oldOpen.id, result: { targetInfo: { targetId: 'page', type: 'page' } } });
    const oldResponse = await oldCall;
    assert.equal(oldResponse.status, 201);
    assert.deepEqual(Object.keys(await oldResponse.json()).sort(), ['id', 'key']);

    const cancellation = new AbortController();
    const laneCall = create({ laneHeaders }, cancellation.signal);
    const open = await hostLane.next();
    assert.equal(open.op, 'open');
    assert.deepEqual(open.laneHeaders, laneHeaders);
    cancellation.abort();
    await assert.rejects(laneCall, { name: 'AbortError' });
    const close = await hostLane.next();
    assert.equal(close.op, 'close');
    assert.equal(close.task, open.task);
    assert.equal(close.keepOpen, false);
    hostLane.send({ type: 'reply', id: close.id, result: {} });
    hostLane.send({ type: 'reply', id: open.id, error: 'Closed during open' });
    hostLane.close();

    // 6. Per-provider Header Profiles isolation & HTTP /header-profiles/sync push to extension
    const hostHdrA = startHost();
    hostHdrA.send({ type: 'hello', instance: instA, token: tokA2, laneHeaders: true, headerProfiles: true });
    assert.equal((await hostHdrA.next()).canUnpair, true);
    const initialPushA = await hostHdrA.next();
    assert.equal(initialPushA.type, 'header_profiles_updated');
    assert.equal(initialPushA.provider, 'p18');
    assert.deepEqual(initialPushA.store.profiles, []);

    hostHdrA.send({
      type: 'header_profiles_save',
      reqId: 11,
      store: {
        masterEnabled: true,
        activeProfile: 'p18-lane',
        profiles: [
          {
            name: 'p18-lane',
            enabled: true,
            headers: [{ name: 'x-p18', value: 'yes', enabled: true }],
          },
        ],
      },
    });
    const saveReplyA = await hostHdrA.next();
    assert.equal(saveReplyA.type, 'header_profiles_reply');
    assert.equal(saveReplyA.reqId, 11);
    assert.equal(saveReplyA.store.profiles[0].name, 'p18-lane');

    // HTTP sync endpoint updates p18 and pushes updated store to extension
    const { port: portA } = await readState(nativeFiles(configFile, 'p18').endpoint);
    const syncRes = await fetch('http://127.0.0.1:' + portA + '/header-profiles/sync', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tokA2, 'content-type': 'application/json' },
      body: JSON.stringify({
        store: {
          masterEnabled: true,
          activeProfile: null,
          profiles: [
            { name: 'p18-synced', enabled: true, headers: [{ name: 'x-sync', value: 'ok', enabled: true }] },
          ],
        },
      }),
    });
    assert.equal(syncRes.status, 200);
    const pushedA = await hostHdrA.next();
    assert.equal(pushedA.type, 'header_profiles_updated');
    assert.equal(pushedA.store.profiles[0].name, 'p18-synced');
    assert.equal(pushedA.store.activeProfileId, null);
    hostHdrA.close();

    // Verify p19 Chrome profile has its own completely empty independent bucket
    const hostHdrB = startHost();
    hostHdrB.send({ type: 'hello', instance: instB, token: tokB, laneHeaders: true, headerProfiles: true });
    assert.equal((await hostHdrB.next()).canUnpair, true);
    const initialPushB = await hostHdrB.next();
    assert.equal(initialPushB.type, 'header_profiles_updated');
    assert.equal(initialPushB.provider, 'p19');
    assert.deepEqual(initialPushB.store.profiles, []);
    hostHdrB.close();
  } finally {
    for (const child of spawned) {
      try { child.stdin.end(); child.kill(); } catch {}
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('native enrollment requires a valid instance credential, including concurrent enrollments', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-native-current-'));
  const configFile = path.join(dir, 'local.json');
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, XDG_CONFIG_HOME: path.join(dir, '.config'), AAP_DATA_DIR: dir, AAP_STAGEHAND_HEADLESS_PROVIDER: '' };
  const initialConfig = { browserProviders: [], timeoutMs: 1000 };
  await writeState(configFile, initialConfig);
  const windows = Array.from({ length: 2 }, () => ({
    host: startTestNativeHost(configFile, env), instance: randomUUID(), token: randomBytes(32).toString('hex'),
  }));
  t.after(async () => {
    for (const { host } of windows) host.close();
    await rm(dir, { recursive: true, force: true });
  });
  const window = windows[0];
  window.host.send({ type: 'approve_current', instance: window.instance, token: window.token });
  assert.match((await window.host.next()).message, /Invalid current-window pairing approval/);
  for (const { host, instance } of windows) {
    host.send({ type: 'hello', instance, tabReconciler: true });
    const status = await host.next();
    assert.equal(status.canApproveCurrent, true);
    assert.equal(status.canApprove, false);
    assert.equal(status.canUnpair, false);
    assert.equal(Object.hasOwn(status, 'activeTaskIds'), false);
    assert.deepEqual(status.overview, []);
  }
  for (const request of [
    { instance: randomUUID(), token: window.token },
    { instance: window.instance, token: 'invalid' },
    { instance: window.instance, token: [window.token] },
  ]) {
    window.host.send({ type: 'approve_current', ...request });
    const rejected = await window.host.next();
    assert.match(rejected.message, /Invalid current-window pairing approval/);
    assert.equal(Object.hasOwn(rejected, 'activeTaskIds'), false);
  }
  const providerName = 'chrome-' + window.instance.replaceAll('-', '');
  const pendingFiles = nativeFiles(configFile, providerName);
  assert.deepEqual(await readState(configFile), initialConfig);
  assert.equal(await readState(pendingFiles.endpoint), null);
  assert.equal(await readState(pendingFiles.pairing), null);

  for (const { host, instance, token } of windows) {
    host.send({
      type: 'approve_current', instance, token,
      provider: 'foreign-target', profileDirectoryName: 'Profile 11',
    });
  }
  const savedProviders = [];
  for (const { host, instance, token } of windows) {
    const name = 'chrome-' + instance.replaceAll('-', '');
    const result = await host.next();
    assert.equal(result.canUnpair, true);
    assert.equal(result.canApproveCurrent, undefined);
    assert.deepEqual(result.activeTaskIds, []);
    assert.deepEqual(result.overview.find(item => item.current), {
      name, displayName: 'Chrome 窗口 · ' + instance.slice(0, 8), paired: true, current: true, instanceBound: true,
    });
    assert.equal((await host.next()).type, 'reconcile_tabs');
    const { pairing, endpoint } = nativeFiles(configFile, name);
    assert.deepEqual(await readState(pairing), { version: 1, provider: name, instance, token });
    const { port } = await readState(endpoint);
    assert.equal((await fetch('http://127.0.0.1:' + port + '/ready', {
      headers: { authorization: 'Bearer ' + token },
    })).status, 200);
    savedProviders.push({
      name, displayName: 'Chrome 窗口 · ' + instance.slice(0, 8),
      transport: 'stagehand-native', enabled: true, default: false, origins: [], explicitOnly: true,
    });
  }
  const committed = await readState(configFile);
  assert.equal(committed.timeoutMs, initialConfig.timeoutMs);
  assert.deepEqual(new Set(committed.browserProviders), new Set(savedProviders));
});

test('current-window enrollment resumes a matching orphan and protects old pairings during retries and reconnects', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-native-current-retry-'));
  const configFile = path.join(dir, 'local.json');
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, XDG_CONFIG_HOME: path.join(dir, '.config'), AAP_DATA_DIR: dir, AAP_STAGEHAND_HEADLESS_PROVIDER: '' };
  const hosts = [];
  const startHost = () => {
    const host = startTestNativeHost(configFile, env);
    hosts.push(host);
    return host;
  };
  t.after(async () => {
    for (const host of hosts) host.close();
    await rm(dir, { recursive: true, force: true });
  });

  const staticProvider = { name: 'legacy', profileDirectoryName: 'Profile 2', transport: 'stagehand-native' };
  const initialConfig = { browserProviders: [staticProvider], timeoutMs: 900 };
  await writeState(configFile, initialConfig);
  const oldPairing = { version: 1, provider: 'legacy', profile: 'Profile 2', instance: randomUUID(), token: randomBytes(32).toString('hex') };
  const staticFiles = nativeFiles(configFile, 'legacy');
  await writeState(staticFiles.pairing, oldPairing, true);

  const alreadyPaired = startHost();
  alreadyPaired.send({ type: 'hello', instance: oldPairing.instance, token: randomBytes(32).toString('hex') });
  await alreadyPaired.next();
  alreadyPaired.send({ type: 'approve_current', instance: oldPairing.instance, token: randomBytes(32).toString('hex') });
  assert.match((await alreadyPaired.next()).message, /already paired to another provider/);

  await writeState(staticFiles.pairing, { ...oldPairing, provider: 'other-provider' });
  const mismatched = startHost();
  mismatched.send({ type: 'hello', instance: oldPairing.instance, token: oldPairing.token });
  assert.equal((await mismatched.next()).canUnpair, false);
  assert.equal(await readState(staticFiles.endpoint), null);
  await writeState(staticFiles.pairing, oldPairing);

  const instance = randomUUID(), token = randomBytes(32).toString('hex');
  const name = 'chrome-' + instance.replaceAll('-', '');
  const files = nativeFiles(configFile, name);
  const orphan = { version: 1, provider: name, instance, token };
  await writeState(files.pairing, orphan, true);
  const retry = startHost();
  retry.send({ type: 'hello', instance });
  assert.equal((await retry.next()).canApproveCurrent, true);
  retry.send({ type: 'approve_current', instance, token: randomBytes(32).toString('hex') });
  assert.match((await retry.next()).message, /conflicts with an existing credential/);
  assert.deepEqual(await readState(configFile), initialConfig);
  assert.equal(await readState(files.endpoint), null);
  assert.deepEqual(await readState(files.pairing), orphan);

  retry.send({ type: 'approve_current', instance, token });
  assert.equal((await retry.next()).canUnpair, true);
  const config = await readState(configFile);
  assert.equal(config.browserProviders.length, 2);
  assert.deepEqual(config.browserProviders[0], staticProvider);
  assert.equal(config.timeoutMs, initialConfig.timeoutMs);
  retry.send({ type: 'approve_current', instance, token });
  assert.match((await retry.next()).message, /Invalid current-window pairing approval/);

  const foreign = startHost();
  const foreignInstance = randomUUID(), foreignToken = randomBytes(32).toString('hex');
  foreign.send({ type: 'hello', instance: foreignInstance });
  assert.equal((await foreign.next()).canApprove, false);
  for (const type of ['approve', 'switch']) {
    foreign.send({ type, provider: name, instance: foreignInstance, token: foreignToken });
    assert.match((await foreign.next()).message, /Unknown Stagehand provider/);
  }

  const oldEndpoint = await readState(files.endpoint);
  const reconnect = startHost();
  reconnect.send({ type: 'hello', instance, token });
  assert.equal((await reconnect.next()).canUnpair, true);
  const currentEndpoint = await readState(files.endpoint);
  assert.notEqual(currentEndpoint.port, oldEndpoint.port);
  for (const type of ['unpair', 'switch']) {
    retry.send({ type, provider: 'legacy', instance, token });
    const rejected = await retry.next();
    assert.match(rejected.message, /Current-window pairing has changed/);
    assert.match(rejected.message, /Reconnect AAP/);
  }
  const stopped = once(retry.child, 'close');
  retry.child.stdin.end();
  await stopped;
  assert.deepEqual(await readState(files.endpoint), currentEndpoint);
  assert.deepEqual(await readState(files.pairing), orphan);

  const newerPairing = { ...orphan, token: randomBytes(32).toString('hex') };
  await writeState(files.pairing, newerPairing);
  reconnect.send({ type: 'unpair', instance, token });
  assert.match((await reconnect.next()).message, /Current-window pairing has changed/);
  assert.deepEqual(await readState(files.pairing), newerPairing);
  assert.deepEqual(await readState(files.endpoint), currentEndpoint);

  await writeState(files.pairing, orphan);
  reconnect.send({ type: 'unpair', instance, token });
  assert.equal((await reconnect.next()).canApproveCurrent, true);
  assert.equal(await readState(files.pairing), null);
  assert.equal(await readState(files.endpoint), null);
  const nextToken = randomBytes(32).toString('hex');
  reconnect.send({ type: 'approve_current', instance, token: nextToken });
  assert.equal((await reconnect.next()).canUnpair, true);
  assert.deepEqual(await readState(files.pairing), { ...orphan, token: nextToken });
  assert.deepEqual(await readState(staticFiles.pairing), oldPairing);
  assert.deepEqual(await readState(configFile), config);
});

test('native host maintains sliding recentFailedRequests ring buffer beyond 50 and tracks two-phase dialogState', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-native-diag-ring-'));
  const configFile = path.join(dir, 'local.json');
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, AAP_DATA_DIR: dir, AAP_STAGEHAND_HEADLESS_PROVIDER: '' };
  await writeState(configFile, { browserProviders: [] });
  const host = startTestNativeHost(configFile, env);
  const instance = randomUUID();
  const token = randomBytes(32).toString('hex');
  const providerName = 'chrome-' + instance.replaceAll('-', '');
  t.after(async () => {
    host.close();
    await rm(dir, { recursive: true, force: true });
  });

  host.send({ type: 'hello', instance });
  assert.equal((await host.next()).canApproveCurrent, true);
  host.send({ type: 'approve_current', instance, token });
  assert.equal((await host.next()).canUnpair, true);

  const ep = await readState(nativeFiles(configFile, providerName).endpoint);
  assert.ok(ep?.port > 0);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const origin = `http://127.0.0.1:${ep.port}`;
  const createResPromise = fetch(`${origin}/tasks`, { method: 'POST', headers, body: '{}' });

  let msg = await host.next();
  while (msg.op !== 'open') msg = await host.next();
  const taskId = msg.task;
  host.send({ type: 'reply', id: msg.id, result: { targetInfo: { targetId: 't-diag', type: 'page', url: 'https://diag.test' } } });

  const createRes = await createResPromise;
  assert.equal(createRes.ok, true);
  const createdTask = await createRes.json();
  assert.equal(createdTask.id, taskId);

  try {
    for (let i = 1; i <= 55; i += 1) {
      host.send({
        type: 'event',
        task: taskId,
        method: 'Network.responseReceived',
        params: {
          type: 'Fetch',
          response: { url: `https://diag.test/api/fail-${i}`, status: 500, statusText: 'Err' },
        },
      });
    }
    host.send({
      type: 'event',
      task: taskId,
      method: 'AAP.dialogOpening',
      params: { dialogSeq: 1, type: 'confirm', handledAction: 'accept' },
    });
    host.send({
      type: 'event',
      task: taskId,
      method: 'AAP.dialogHandled',
      params: { dialogSeq: 1, type: 'confirm', handledAction: 'accept' },
    });
    await new Promise(r => setTimeout(r, 50));

    const endpoint = origin + '/tasks/' + taskId + '/diagnostics';
    const counters = await (await fetch(endpoint, { headers: { ...headers, 'aap-observation-only': '1' } })).json();
    assert.equal(counters.failedRequestTotal, 55);
    assert.equal(counters.networkObservation.inFlightFetchCount, 0);
    assert.equal(counters.recentFailedRequests, undefined);
    const diagRes = await fetch(endpoint, { headers });
    const diag = await diagRes.json();
    assert.equal(diag.failedRequests.length, 50, 'legacy failedRequests caps at first 50');
    assert.equal(diag.recentFailedRequests.length, 50, 'recentFailedRequests keeps sliding 50');
    assert.equal(diag.failedRequestTotal, 55);
    assert.equal(diag.failedRequests[0].url, 'https://diag.test/api/fail-1');
    assert.equal(diag.recentFailedRequests[0].url, 'https://diag.test/api/fail-6');
    assert.equal(diag.recentFailedRequests[49].url, 'https://diag.test/api/fail-55');
    assert.equal(diag.recentFailedRequests[49].eventSeq, 55);
    assert.equal(diag.dialogState.status, 'handled');
    assert.equal(diag.dialogState.dialogSeq, 1);

    host.send({
      type: 'event',
      task: taskId,
      method: 'AAP.dialogFailed',
      params: { dialogSeq: 2, type: 'prompt', error: 'No dialog showing' },
    });
    await new Promise(r => setTimeout(r, 40));
    const diag2 = await (await fetch(`${origin}/tasks/${taskId}/diagnostics`, { headers })).json();
    assert.equal(diag2.dialogState.status, 'failed');
    assert.equal(diag2.dialogState.dialogSeq, 2);
  } finally {
    const finishPromise = fetch(`${origin}/tasks/${taskId}/finish`, { method: 'POST', headers: { ...headers, 'aap-keep-open': '0' } }).catch(() => null);
    let closeMsg = await host.next().catch(() => null);
    while (closeMsg && closeMsg.op !== 'close') closeMsg = await host.next().catch(() => null);
    if (closeMsg?.op === 'close') host.send({ type: 'reply', id: closeMsg.id, result: {} });
    await finishPromise;
  }
});

test('connectStagehandNative reuses standby tabs and restores only the attached main context', async t => {
  let activeUrl = 'about:blank';
  const mockClosed = [];
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './stagehand-profile.mjs' && context.parentURL?.includes('stagehand-native-client.mjs')) {
        const src = `
          export const pairedStagehandVersion = '3.7.4';
          export async function createStagehandRuntime(cdpUrl) {
            return {
              async init() {},
              async close() { globalThis.__aapMockStageClose?.(cdpUrl); },
              context: {
                conn: { onTransportClosed() {} },
                pages: () => [{
                  url: () => globalThis.__aapMockStandbyUrl ?? 'about:blank',
                  sendCDP: async method => globalThis.__aapAttachProbe?.(method),
                  evaluate: async () => globalThis.__aapAttachProbe('evaluate'),
                  mainFrameId: () => 'main',
                }],
              },
            };
          }
        `;
        return { url: 'data:text/javascript,' + encodeURIComponent(src), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  globalThis.__aapMockStandbyUrl = activeUrl;
  globalThis.__aapMockStageClose = u => mockClosed.push(u);
  const clientMod = await import('./stagehand-native-client.mjs?standbyTest=1');
  hooks.deregister();

  clientMod.resetStandbyNativeTabsForTest();
  t.after(async () => {
    delete globalThis.__aapMockStandbyUrl;
    delete globalThis.__aapMockStageClose;
    delete globalThis.__aapAttachProbe;
    await clientMod.closeStandbyNativeTabs({ permanent: false });
    clientMod.resetStandbyNativeTabsForTest();
  });

  const dir = await mkdtemp(path.join(tmpdir(), 'aap-standby-tab-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'local.json');
  await writeFile(configFile, '{}', 'utf8');

  const providerName = 'p-standby';
  const instance = randomUUID();
  const token = randomBytes(32).toString('hex');
  let nextTaskSeq = 0;
  let openCount = 0;
  let shieldOpenCount = 0;
  const closedTasks = [];

  const server = createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${token}`) {
      res.writeHead(404).end();
      return;
    }
    if (req.url === '/ready') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ instance, mockRoutes: true, attachExistingTab: true }));
      return;
    }
    if (req.method === 'POST' && req.url === '/tasks') {
      const rawBody = await new Response(req).text().catch(() => '');
      const parsedBody = rawBody ? JSON.parse(rawBody) : {};
      openCount += 1;
      if (Array.isArray(parsedBody?.mockRoutes) && parsedBody.mockRoutes.length > 0) shieldOpenCount += 1;
      nextTaskSeq += 1;
      const id = `00000000-0000-4000-8000-${String(nextTaskSeq).padStart(12, '0')}`;
      const key = randomBytes(32).toString('hex');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, key, attachedTab: parsedBody.attachTab && { tabId: 7, url: 'https://fixture.test/' } }));
      return;
    }
    const finishMatch = req.url?.match(/^\/tasks\/([a-f0-9-]+)\/finish$/);
    if (req.method === 'POST' && finishMatch) {
      closedTasks.push(finishMatch[1]);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'closed' }));
      return;
    }
    res.writeHead(404).end();
  });
  await listenLoopback(server);
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise(resolve => server.close(resolve));
  });

  const files = nativeFiles(configFile, providerName);
  await writeState(files.pairing, { version: 1, provider: providerName, profile: 'Profile 1', instance, token });
  await writeState(files.endpoint, { instance, port: server.address().port });

  const baseCfg = { configFile, name: providerName, profileDirectoryName: 'Profile 1', background: true, enableStandbyTab: true };

  const s1 = await clientMod.connectStagehandNative(baseCfg);
  assert.equal(openCount, 1);
  for (let i = 0; i < 40 && openCount < 2; i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(openCount, 2, 'should pre-warm 1 standby blank tab asynchronously');

  const countBeforeS2 = openCount;
  const s2 = await clientMod.connectStagehandNative(baseCfg);
  assert.equal(s2.page.url(), 'about:blank');
  assert.equal(openCount, countBeforeS2, 'second connect must immediately consume pre-warmed tab without blocking');

  const sFg = await clientMod.connectStagehandNative({ ...baseCfg, foreground: true });
  assert.ok(sFg.page);

  // #7 standbyProfile='readonly-shield' warms & hits an isolated standby pool with shield mockRoutes
  const shieldCfg = {
    ...baseCfg,
    standbyProfile: 'readonly-shield',
    mockRoutes: [{ urlPattern: '*', method: 'POST', status: 403, stage: 'request' }],
  };
  const sh1 = await clientMod.connectStagehandNative(shieldCfg);
  assert.equal(shieldOpenCount, 1);
  for (let i = 0; i < 40 && shieldOpenCount < 2; i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(shieldOpenCount, 2, 'readonly-shield profile must pre-warm its own standby tab with mockRoutes');
  const sh2 = await clientMod.connectStagehandNative(shieldCfg);
  assert.equal(sh2.page.url(), 'about:blank');
  assert.equal(shieldOpenCount, 2, 'second readonly-shield connect must immediately consume its isolated standby tab');

  const attached = { ...baseCfg, attachTab: { tabId: 7 } };
  const commands = [];
  globalThis.__aapAttachProbe = method => {
    commands.push(method);
    if (method === 'evaluate') {
      if (!commands.includes('Runtime.disable')) throw new Error('main world not ready for frame main');
      return 'https://fixture.test/';
    }
  };
  const existing = await clientMod.connectStagehandNative(attached);
  assert.ok(commands.includes('evaluate'));
  assert.deepEqual(commands.filter(m => m !== 'evaluate'), ['Runtime.disable', 'Runtime.enable']);
  await existing.finish();
  const beforeFailure = closedTasks.length;
  globalThis.__aapAttachProbe = method => {
    if (method === 'evaluate') throw new Error('main world not ready for frame main');
  };
  await assert.rejects(clientMod.connectStagehandNative(attached), { code: 'ATTACH_TAB_CONTEXT_NOT_READY' });
  assert.equal(closedTasks.length, beforeFailure + 1);
  globalThis.__aapAttachProbe = () => 'https://different.test/';
  await assert.rejects(clientMod.connectStagehandNative(attached), { code: 'ATTACH_TAB_URL_MISMATCH' });
  await s1.finish(false);
  await s2.finish(false);
  await sFg.finish(false);
  await sh1.finish(false);
  await sh2.finish(false);
  for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 20));
  await clientMod.closeStandbyNativeTabs({ permanent: true });
  assert.ok(closedTasks.length >= 3, 'closeStandbyNativeTabs should close unused standby tabs cleanly');
});

test('new profile is discovered before Local State flush, with duplicate Default names isolated', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-native-discover-'));
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, XDG_CONFIG_HOME: path.join(dir, '.config'), AAP_DATA_DIR: dir, AAP_STAGEHAND_HEADLESS_PROVIDER: '' };
  const configFile = path.join(dir, 'local.json');
  await writeState(configFile, { browserProviders: [] });
  const [chrome, chromium] = chromeLocalStatePaths(process.platform, dir, env);
  const manifest = await readState(new URL('./stagehand-extension/manifest.json', import.meta.url));
  const marker = randomUUID();
  const storage = path.join(path.dirname(chromium), 'Default', 'Local Extension Settings', extensionIdFromManifestKey(manifest.key));
  await mkdir(storage, { recursive: true });
  await writeFile(path.join(storage, '000001.log'), marker);
  await mkdir(path.dirname(chrome), { recursive: true });
  await writeState(chrome, { profile: { info_cache: { Default: { name: 'Personal' } } } });
  const host = startTestNativeHost(configFile, env);
  t.after(async () => { host.close(); await rm(dir, { recursive: true, force: true }); });
  const instance = randomUUID();
  host.send({ type: 'hello', instance });
  assert.equal((await host.next()).canApproveCurrent, true);
  host.send({ type: 'approve_current', instance, token: randomBytes(32).toString('hex'), profileMarker: marker });
  const status = await host.next();
  assert.equal(status.canUnpair, true);
  assert.match(status.overview[0].profile, /chromium\/Default/i);
  assert.equal(status.discoveredProfiles[0].displayName, 'Personal');
  const [registered] = (await readState(configFile)).browserProviders;
  assert.equal(registered.explicitOnly, true);
  delete registered.detectedProfile;
  registered.displayName = 'Chrome 窗口 · ' + instance.slice(0, 8);
  await writeState(configFile, { browserProviders: [registered] });
  await writeFile(path.join(storage, '000001.log'), instance);
  host.close();
  const next = startTestNativeHost(configFile, env);
  try {
    next.send({ type: 'hello', instance: randomUUID() });
    const inventory = await next.next();
    assert.match(inventory.overview[0].profile, /chromium\/Default/i);
    assert.equal((await readState(configFile)).browserProviders[0].detectedProfile, undefined);
  } finally {
    next.close();
  }
});

test('Firefox and Safari entries are discovery-only and do not expose absolute paths', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-profile-list-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const firefox = path.join(dir, 'Library/Application Support/Firefox');
  await mkdir(firefox, { recursive: true });
  await writeFile(path.join(firefox, 'profiles.ini'), '[Profile0]\r\nName=Work\r\nPath=/private/data\r\n[Install123]\nDefault=test');
  await mkdir(path.join(dir, 'Library/Safari/Profiles', randomUUID()), { recursive: true });
  const list = listUnregisteredChromeProfiles([], await readChromeProfileNames('darwin', dir, {}));
  assert.equal(list.length, 2);
  assert.equal(list[0].displayName, 'Firefox · Work');
  assert.ok(list.every(p => p.pairingSupported === false));
  assert.doesNotMatch(JSON.stringify(list), /private/);
});

test('a concurrent host configuration update preserves the newly enrolled instance and other settings', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-enrollment-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'local.json');
  await writeState(configFile, { timeoutMs: 1200, browserProviders: [{ name: 'work', default: true }] });
  const [registration] = await Promise.all([
    pairCurrentNativeWindow(configFile, randomUUID(), randomBytes(32).toString('hex')),
    updateNativeConfig(configFile, config => { config.browserProviders[0].transport = 'stagehand-native'; }),
  ]);
  const config = await readState(configFile);
  assert.equal(config.timeoutMs, 1200);
  assert.equal(config.browserProviders.length, 2);
  assert.equal(config.browserProviders[0].transport, 'stagehand-native');
  assert.equal(config.browserProviders[1].name, registration.provider.name);
  assert.equal(config.browserProviders[1].default, false);
});

test('failed endpoint publication disconnects for a fresh hello with the durable credential', { timeout: 12000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-native-publish-'));
  const configFile = path.join(dir, 'local.json');
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, XDG_CONFIG_HOME: path.join(dir, '.config'), AAP_DATA_DIR: dir, AAP_STAGEHAND_HEADLESS_PROVIDER: '' };
  await writeState(configFile, { browserProviders: [] });
  const instance = randomUUID(), token = randomBytes(32).toString('hex');
  const files = nativeFiles(configFile, 'chrome-' + instance.replaceAll('-', ''));
  await mkdir(files.endpoint);
  const first = startTestNativeHost(configFile, env);
  t.after(async () => { first.close(); await rm(dir, { recursive: true, force: true }); });
  first.send({ type: 'hello', instance });
  assert.equal((await first.next()).canApproveCurrent, true);
  const closed = once(first.child, 'close');
  first.send({ type: 'approve_current', instance, token });
  await closed;
  assert.equal((await readState(files.pairing)).instance, instance);
  await rm(files.endpoint, { recursive: true });
  const retry = startTestNativeHost(configFile, env);
  try {
    retry.send({ type: 'hello', instance, token });
    assert.equal((await retry.next()).canUnpair, true);
    assert.equal((await readState(configFile)).browserProviders.length, 1);
    assert.equal((await readState(files.endpoint)).instance, instance);
  } finally {
    retry.close();
  }
});
