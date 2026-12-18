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
