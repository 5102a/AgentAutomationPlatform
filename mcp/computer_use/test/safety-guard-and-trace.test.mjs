import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { HelperClient } from '../helper-client.mjs';
import { getDesktopPlatformCapabilities, loadComputerConfig, resolveHelperCommand } from '../platform.mjs';
import {
  checkFocusScope,
  checkSensitiveWindow,
  checkWindowGuard,
  findOwnedForegroundWindow,
  markDesktopOperationDispatching,
  matchesAppName,
  reserveDesktopOperation,
} from '../safety-guard.mjs';
import { appendDesktopTraceIndex, configureDesktopTraceMeta, createDesktopTrace } from '../trace.mjs';
import { openStateKernel } from '../../shared/state-kernel.mjs';

test('follows only a proven owned non-sensitive foreground window', () => {
  const anchor = { windowId: 10, pid: 20 };
  const dialog = { windowId: 11, ownerWindowId: 10, pid: 20 };
  const nested = { windowId: 12, ownerWindowId: 11, pid: 20 };
  const focused = properties => {
    const child = { ...nested, ...properties };
    return findOwnedForegroundWindow({ windows: [anchor, dialog, child], focusedWindowId: child.windowId }, anchor);
  };
  assert.deepEqual(focused({}), nested);
  for (const rejected of [{ ownerWindowId: undefined }, { ownerWindowId: 12 }, { pid: 21 }, { sensitive: true }]) {
    assert.equal(focused(rejected), null);
  }
});

test('checkWindowGuard allows same-PID and same-app child window transitions while blocking sensitive or other apps', () => {
  const samePidSnap = {
    focusedApp: 'Feishu',
    focusedWindowId: 202,
    windows: [
      { windowId: 101, pid: 4242, appName: 'Feishu', title: 'Main', focused: false, sensitive: false },
      { windowId: 202, pid: 4242, appName: 'Feishu', title: 'Save Sheet', focused: true, sensitive: false },
    ],
  };
  const samePidRes = checkWindowGuard(samePidSnap, { targetApp: 'Feishu', targetWindowId: 101 });
  assert.equal(samePidRes.ok, true);
  assert.equal(samePidRes.windowTransition?.reason, 'same_pid_window');

  const sameAppSnap = {
    focusedApp: 'Google Chrome',
    focusedWindowId: 303,
    windows: [
      { windowId: 101, pid: 1001, appName: 'Google Chrome', title: 'Window 1', focused: false, sensitive: false },
      { windowId: 303, pid: 1002, appName: 'Google Chrome', title: 'Dialog', focused: true, sensitive: false },
    ],
  };
  const sameAppRes = checkWindowGuard(sameAppSnap, { targetApp: 'Google Chrome', targetWindowId: 101 });
  assert.equal(sameAppRes.ok, true);
  assert.equal(sameAppRes.windowTransition?.reason, 'same_app_window');

  const otherAppSnap = {
    focusedApp: 'Terminal',
    focusedWindowId: 404,
    windows: [
      { windowId: 101, pid: 1001, appName: 'Google Chrome', title: 'Window 1', focused: false, sensitive: false },
      { windowId: 404, pid: 2002, appName: 'Terminal', title: 'zsh', focused: true, sensitive: false },
    ],
  };
  const otherAppRes = checkWindowGuard(otherAppSnap, { targetApp: 'Google Chrome', targetWindowId: 101 });
  assert.equal(otherAppRes.ok, false);
  assert.equal(otherAppRes.code, 'TARGET_WINDOW_CHANGED');

  const sensitiveChildSnap = {
    focusedApp: 'Feishu',
    focusedWindowId: 505,
    windows: [
      { windowId: 101, pid: 4242, appName: 'Feishu', title: 'Main', focused: false, sensitive: false },
      { windowId: 505, pid: 4242, appName: 'Feishu', title: 'Password Prompt', focused: true, sensitive: true },
    ],
  };
  const sensitiveRes = checkWindowGuard(sensitiveChildSnap, { targetApp: 'Feishu', targetWindowId: 101 });
  assert.equal(sensitiveRes.ok, false);
  assert.equal(sensitiveRes.code, 'SENSITIVE_WINDOW_BLOCKED');
});

test('createDesktopTrace and appendDesktopTraceIndex stamp AAP version metadata and track indexing', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-cu-trace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  configureDesktopTraceMeta({ component: 'aap_computer_use', componentVersion: '1.3.6' });

  const trace = await createDesktopTrace(root, { aapVersion: 'v0.1.76' });
  assert.equal(trace.isIndexed(), false);
  await trace.record('task_started', { goal: 'test version stamp' });
  await trace.record('task_summary', { totalMs: 120 });

  await appendDesktopTraceIndex(root, {
    traceId: trace.id,
    tool: 'desktop_task',
    ok: false,
    completed: false,
    stopReason: 'sensitive_blocked',
    aapVersion: 'v0.1.76',
    errorCode: 'SENSITIVE_WINDOW_BLOCKED',
  });
  trace.markIndexed();
  assert.equal(trace.isIndexed(), true);

  const events = (await readFile(trace.file, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(events[0].aapVersion, 'v0.1.76');
  assert.equal(events[0].componentVersion, '1.3.6');
  assert.equal(events[0].platform, process.platform);

  const indexLines = (await readFile(path.join(root, 'index.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(indexLines.length, 1);
  assert.equal(indexLines[0].aapVersion, 'v0.1.76');
  assert.equal(indexLines[0].componentVersion, '1.3.6');
  assert.equal(indexLines[0].stopReason, 'sensitive_blocked');
});

test('getDesktopPlatformCapabilities declares macOS primary > Windows secondary > Linux best-effort tiers truthfully', () => {
  const mac = getDesktopPlatformCapabilities('darwin');
  assert.equal(mac.tier, 'primary');
  assert.equal(mac.capabilities.backgroundAx, true);
  assert.equal(mac.capabilities.axOnlyInspect, true);
  assert.equal(mac.capabilities.clipboard, true);
  assert.equal(mac.capabilities.overlayAnnotations, false);
  assert.equal(mac.capabilities.liveGuideOverlay, false);
  assert.equal(mac.capabilities.imageAnnotations, false);
  assert.equal(mac.capabilities.windowManage, false);
  assert.equal(mac.capabilities.visualWait, false);
  assert.equal(mac.executionPreference[0], 'ax_background');

  const win = getDesktopPlatformCapabilities('win32');
  assert.equal(win.tier, 'secondary');
  assert.equal(win.capabilities.uipiGuard, true);
  assert.equal(win.capabilities.liveGuideOverlay, true);
  assert.equal(win.capabilities.windowManage, true);

  const linux = getDesktopPlatformCapabilities('linux');
  assert.equal(linux.tier, 'best-effort');
  assert.ok(Object.values(linux.capabilities).every(v => v === false));
});

test('checkSensitiveWindow / checkFocusScope: fail-closed, never bypass sensitive, and tight app matching', () => {
  // Sensitive target window blocked even when another non-sensitive window has focus
  const bgSensitiveSnap = {
    focusedApp: 'Calculator',
    focusedWindowId: 101,
    windows: [
      { windowId: 101, pid: 10, appName: 'Calculator', title: 'Calc', focused: true, sensitive: false },
      { windowId: 202, pid: 20, appName: '1Password', title: 'Unlock', focused: false, sensitive: true },
    ],
  };
  assert.equal(checkSensitiveWindow(bgSensitiveSnap, { targetWindowId: 202 }).code, 'SENSITIVE_WINDOW_BLOCKED');

  // Fail-Closed when focused is missing with targetWindowId, or focusedApp empty with targetApp
  const emptySnap = { focusedApp: '', focusedWindowId: null, windows: [] };
  assert.equal(checkFocusScope(emptySnap, { targetWindowId: 101 }).code, 'TARGET_WINDOW_CHANGED');
  assert.equal(checkWindowGuard(emptySnap, { targetApp: 'Calculator' }).code, 'TARGET_WINDOW_CHANGED');

  // Tight app name matching rejects short substring false positives ('wt' / 'cmd')
  assert.equal(matchesAppName('SoftwareCenter', 'wt'), false);
  assert.equal(matchesAppName('acmdtool', 'cmd'), false);
  assert.equal(matchesAppName('Notepad.exe', 'notepad'), true);
  assert.equal(matchesAppName('Google Chrome', 'Chrome'), true);
  assert.equal(matchesAppName('CalculatorApp', 'Calculator'), true);
  assert.equal(checkWindowGuard({
    focusedApp: 'SoftwareCenter',
    focusedWindowId: 1,
    windows: [{ windowId: 1, pid: 1, appName: 'SoftwareCenter', focused: true, sensitive: false }],
  }, { targetApp: 'wt' }).code, 'TARGET_WINDOW_CHANGED');
});

test('reserveDesktopOperation persists bindingHash without prematurely dispatching until markDesktopOperationDispatching', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-cu-ledger-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, AAP_DATA_DIR: dir };

  const res = reserveDesktopOperation({
    operationId: 'op_desk_1',
    target: 'Calculator',
    text: 'click 7',
    traceId: 'cu_trace001',
    env,
  });
  assert.equal(res.ok, true);
  assert.equal(res.operation.state, 'reserved');
  assert.equal(res.operation.effect, 'not_dispatched');
  assert.ok(res.operation.bindingHash.startsWith('act_'));

  // Mismatched bindingHash must be blocked
  const mismatch = reserveDesktopOperation({
    operationId: 'op_desk_1',
    target: 'Calculator',
    text: 'delete everything',
    traceId: 'cu_trace002',
    env,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'OPERATION_BINDING_MISMATCH');

  // Transition to dispatching only when explicitly marked
  const disp = markDesktopOperationDispatching({ operationId: 'op_desk_1', traceId: 'cu_trace001', env });
  assert.equal(disp.state, 'dispatching');
  assert.equal(disp.effect, 'unknown');

  const k = openStateKernel({ env });
  try {
    assert.equal(k.getOperation('op_desk_1')?.state, 'dispatching');
  } finally {
    k.close();
  }
});

test('loadComputerConfig handles non-string values safely and resolveHelperCommand validates existence', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-cu-cfg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cfgPath = path.join(dir, 'local.json');
  await writeFile(cfgPath, JSON.stringify({ model: 123, gatewayUrl: false, helperBinary: path.join(dir, 'missing-bin.exe') }), 'utf8');
  const cfg = await loadComputerConfig({ ...process.env, AAP_COMPUTER_USE_CONFIG: cfgPath });
  assert.equal(cfg.model, 'deepseek-v4.1-flash');
  assert.throws(() => resolveHelperCommand(cfg, {}), /does not exist/);
});

test('createDesktopTrace writes trace_started immediately with link metadata', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-cu-start-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const trace = await createDesktopTrace(dir, { tool: 'desktop_act', parentTraceId: 'hub_12345678', rootTraceId: 'hub_12345678', sessionId: 'sess-1' });
  const events = (await readFile(trace.file, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'trace_started');
  assert.equal(events[0].tool, 'desktop_act');
  assert.equal(events[0].parentTraceId, 'hub_12345678');
  assert.equal(events[0].sessionId, 'sess-1');
});

test('HelperClient SIGKILL fallback on poisonAndRestart, close rejects pending with HELPER_CLOSED, and blocking abort restarts', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-cu-hc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stubbornScript = path.join(dir, 'stubborn-helper.mjs');
  // Ignores SIGTERM and hangs on wait_for_visual so we verify SIGKILL + HELPER_CLOSED + ABORTED poison
  await writeFile(stubbornScript, `
import readline from 'node:readline';
process.on('SIGTERM', () => {});
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const req = JSON.parse(line);
  if (req.method === 'ping') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { pong: true, pid: process.pid } }) + '\\n');
  }
  // Never respond to wait_for_visual or hang
});
setInterval(() => {}, 10_000);
`, 'utf8');

  const client = new HelperClient({ command: process.execPath, args: [stubbornScript] }, { requestTimeoutMs: 5_000, forceKillDelayMs: 80 });
  try {
    const p1 = await client.call('ping');
    assert.equal(p1.pong, true);
    const firstPid = p1.pid;

    // Abort blocking wait_for_visual -> triggers poisonAndRestart('ABORTED') and SIGKILLs stubborn child
    const ac = new AbortController();
    const waitPromise = client.call('perform_action', { action: 'wait_for_visual', mode: 'change' }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(() => waitPromise, err => err.code === 'ABORTED');

    // Wait past forceKillDelayMs and verify new ping spawns a new child pid (old was killed)
    await new Promise(r => setTimeout(r, 200));
    const p2 = await client.call('ping');
    assert.equal(p2.pong, true);
    assert.notEqual(p2.pid, firstPid);

    // close() must reject pending calls with HELPER_CLOSED
    const hanging = client.call('hang');
    await new Promise(r => setTimeout(r, 20));
    const closePromise = client.close();
    await assert.rejects(() => hanging, err => err.code === 'HELPER_CLOSED');
    await closePromise;
  } finally {
    await client.close().catch(() => {});
  }
});
