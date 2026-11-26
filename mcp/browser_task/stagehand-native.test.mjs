import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectStagehandNative } from './stagehand-native-client.mjs';
import {
  chromeLocalStatePaths,
  extensionIdFromManifestKey,
  nativeFiles,
  posixNativeMessagingDirs,
  readState,
  renderPosixNativeLauncher,
  writeState,
} from './stagehand-native-state.mjs';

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
  assert.deepEqual(posixNativeMessagingDirs('darwin', '/Users/dev'), [
    '/Users/dev/Library/Application Support/Google/Chrome/NativeMessagingHosts',
    '/Users/dev/Library/Application Support/Chromium/NativeMessagingHosts',
  ]);
  assert.deepEqual(posixNativeMessagingDirs('linux', '/home/dev'), [
    '/home/dev/.config/google-chrome/NativeMessagingHosts',
    '/home/dev/.config/chromium/NativeMessagingHosts',
  ]);
  assert.deepEqual(posixNativeMessagingDirs('win32', 'C:\\Users\\dev'), []);
  assert.deepEqual(chromeLocalStatePaths('darwin', '/Users/dev'), [
    '/Users/dev/Library/Application Support/Google/Chrome/Local State',
    '/Users/dev/Library/Application Support/Chromium/Local State',
  ]);
  assert.deepEqual(chromeLocalStatePaths('win32', 'C:\\Users\\dev', {}), [
    'C:\\Users\\dev\\AppData\\Local\\Google\\Chrome\\User Data\\Local State',
  ]);
  const script = renderPosixNativeLauncher('/usr/local/bin/node', "/tmp/a'b/host.mjs", '/tmp/local.json', 'ai');
  assert.ok(script.startsWith('#!/bin/sh\nexec '));
  assert.ok(script.includes("'/tmp/a'\\''b/host.mjs'"));
});

test('multi-profile native host pairs multiple Chrome profiles independently and auto-routes reconnects', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-native-multi-'));
  const hostScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'stagehand-native-host.mjs');
  const configFile = path.join(dir, 'local.json');
  await writeState(configFile, {
    browserProviders: [
      { name: 'p18', profileDirectoryName: 'Profile 18', origins: [], enabled: true, transport: 'stagehand-native' },
      { name: 'p19', profileDirectoryName: 'Profile 19', origins: [], enabled: true, transport: 'stagehand-native' },
    ],
  });

  const spawned = [];
  function startHost() {
    const child = spawn(process.execPath, [hostScript, configFile, '*'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    spawned.push(child);
    let buf = Buffer.alloc(0);
    const waiters = [];
    child.stdout.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readUInt32LE(0);
        if (buf.length < 4 + len) break;
        const msg = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
        buf = buf.subarray(4 + len);
        waiters.shift()?.(msg);
      }
    });
    return {
      send(obj) {
        const body = Buffer.from(JSON.stringify(obj));
        const hdr = Buffer.alloc(4);
        hdr.writeUInt32LE(body.length, 0);
        child.stdin.write(Buffer.concat([hdr, body]));
      },
      next() {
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

  try {
    // 1. Profile 18 pairs as p18
    const instA = randomUUID(), tokA = randomBytes(32).toString('hex');
    const hostA = startHost();
    hostA.send({ type: 'hello', instance: instA });
    const helloA = await hostA.next();
    assert.equal(helloA.canApprove, true);
    assert.deepEqual(helloA.candidates.map(c => c.name), ['p18', 'p19']);
    hostA.send({ type: 'approve', provider: 'p18', instance: instA, token: tokA });
    const approvedA = await hostA.next();
    assert.match(approvedA.message, /已连接 AAP（/);
    assert.equal(approvedA.overview.find(item => item.name === 'p18').current, true);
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
  } finally {
    for (const child of spawned) {
      try { child.stdin.end(); child.kill(); } catch {}
    }
    await rm(dir, { recursive: true, force: true });
  }
});
