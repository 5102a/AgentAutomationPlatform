import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { closeLaunchedBrowser, observeBrowserSpawn } from './browser-exit.mjs';

function resources(error) {
  return { browser: { close: async () => { if (error) throw error; } } };
}
const raced = () => Object.assign(new Error('taskkill exited with code 255'), {code: 255});

test('Windows termination race requires the original browser exit, not a resolved SDK call or PID', async () => {
  const child = Object.assign(new EventEmitter(), {pid: 208, exitCode: null, signalCode: null});
  await assert.rejects(closeLaunchedBrowser(resources(), child, 10), /not confirmed/);
  await assert.rejects(closeLaunchedBrowser(resources(raced()), child, 10), /not confirmed/);
  assert.equal(child.listenerCount('exit'), 0);
  const receipt = closeLaunchedBrowser(resources(raced()), child, 1000);
  setImmediate(() => child.emit('exit', 0));
  assert.deepEqual(await receipt, {status:'closed',processExited:true,reconciled:'taskkill_exit_255'});
  assert.equal(child.listenerCount('exit'), 0);
});

test('read-only Chrome waits for its own pipe process to exit', async () => {
  const { observeBrowserSpawn, closeLaunchedBrowser } = await import('./browser-exit.mjs?readonly');
  const child = Object.assign(new EventEmitter(), { pid: 200, exitCode: null, signalCode: null });
  const env = { BENCH_CHROME: '/tmp/chrome', BENCH_CHROME_DATA: '/tmp/task' };
  const profile = path.join(tmpdir(), 'playwright_chromiumdev_profile-fixture');
  observeBrowserSpawn(env.BENCH_CHROME, ['--remote-debugging-pipe', '--user-data-dir=/other'], child, env);
  assert.deepEqual(await closeLaunchedBrowser(resources()), { status: 'closed' });
  observeBrowserSpawn(env.BENCH_CHROME, ['--remote-debugging-pipe', '--user-data-dir=' + profile], child, env);
  await assert.rejects(closeLaunchedBrowser(resources(), undefined, 10), /not confirmed/);
  child.exitCode = 0;
  assert.deepEqual(await closeLaunchedBrowser(resources()), { status: 'closed', processExited: true });
});

test('inherited Playwright pipes are released only after the original browser exits', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { observeBrowserSpawn, closeLaunchedBrowser } = await import('./browser-exit.mjs?drain');
  const child = Object.assign(new EventEmitter(), { pid: 215, exitCode: null, signalCode: null });
  const drained = Promise.withResolvers();
  let destroyed = false;
  child.stdio = [null, { destroy() { destroyed = true; drained.resolve(); } }];
  const env = { BENCH_CHROME: '/tmp/chrome', BENCH_CHROME_DATA: '/tmp/task' };
  const profile = path.join(tmpdir(), 'playwright_chromiumdev_profile-owned');
  observeBrowserSpawn(env.BENCH_CHROME, ['--remote-debugging-pipe', '--user-data-dir=' + profile], child, env);
  const result = closeLaunchedBrowser({ browser: { close: () => drained.promise } });
  t.mock.timers.tick(1000);
  assert.equal(destroyed, false);
  child.exitCode = 0;
  child.emit('exit', 0);
  t.mock.timers.tick(250);
  assert.equal(destroyed, true);
  assert.deepEqual(await result, { status: 'closed', processExited: true });
});

test('a stalled disposable Chrome close needs a real exit after the termination request', { skip: process.platform === 'win32' }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = Object.assign(new EventEmitter(), { pid: 201, exitCode: null, signalCode: null });
  const closing = Promise.withResolvers();
  const signals = [];
  child.kill = signal => { signals.push(signal); closing.resolve(); return true; };
  const result = closeLaunchedBrowser({ browser: { close: () => closing.promise } }, child);
  t.mock.timers.tick(4000);
  await Promise.resolve();
  assert.deepEqual(signals, ['SIGKILL']);
  child.emit('exit', null, 'SIGKILL');
  assert.deepEqual(await result, { status: 'closed', processExited: true, forced: true });
});

test('unknown child and unrelated errors cannot forge a close receipt', async () => {
  const env = {BENCH_CHROME: 'C:/Chrome/chrome.exe', BENCH_CHROME_DATA: 'D:/task/ours'};
  const child = {pid: 181, exitCode:0};
  observeBrowserSpawn(env.BENCH_CHROME,['--remote-debugging-port=1234','--user-data-dir=D:/other'],child,env);
  await assert.rejects(closeLaunchedBrowser(resources(raced())), /taskkill/);
  await assert.rejects(closeLaunchedBrowser(resources(new Error('access denied')), child), /access denied/);
  await assert.rejects(closeLaunchedBrowser(resources(Object.assign(new Error('different'),{code:255})), child), /different/);
  observeBrowserSpawn(env.BENCH_CHROME,['--remote-debugging-port=1234','--user-data-dir=D:/task/ours'],child,env);
  assert.deepEqual(await closeLaunchedBrowser(resources()), {status:'closed',processExited:true});
});
