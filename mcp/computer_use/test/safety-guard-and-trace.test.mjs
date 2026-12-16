import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runDesktopAgentTask } from '../agent-loop.mjs';
import { HelperClient } from '../helper-client.mjs';
import { getDesktopPlatformCapabilities, loadComputerConfig, resolveHelperCommand } from '../platform.mjs';
import { buildDesktopSystemPrompt } from '../tools-schema.mjs';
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

test('macOS window-bound input blocks a fullscreen toolbar and another profile in the same Chrome process', () => {
  const target = { windowId: 10, pid: 20, appName: 'Google Chrome', title: '扩展程序' };
  const toolbar = { windowId: 11, pid: 20, appName: 'Google Chrome', bounds: { height: 41 } };
  const otherProfile = { windowId: 12, pid: 20, appName: 'Google Chrome', title: 'Other profile' };
  const sheet = { windowId: 13, pid: 20, appName: 'Google Chrome', ownerWindowId: target.windowId };
  const guard = focusedWindowId => checkWindowGuard({
    platform: 'darwin', windows: [toolbar, otherProfile, target, sheet], focusedWindowId,
  }, { targetWindowId: target.windowId, targetApp: target.appName });
  assert.equal(guard(target.windowId).ok, true);
  assert.equal(guard(sheet.windowId).ok, true);
  assert.equal(guard(toolbar.windowId).code, 'TARGET_WINDOW_CHANGED');
  assert.equal(guard(otherProfile.windowId).code, 'TARGET_WINDOW_CHANGED');
  assert.equal(guard(null).code, 'TARGET_WINDOW_CHANGED');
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
  const cfg = await loadComputerConfig({ AAP_COMPUTER_USE_CONFIG: cfgPath });
  assert.equal(cfg.model, 'claude-sonnet-4-5');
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

  const client = new HelperClient(
    { command: process.execPath, args: [stubbornScript] },
    { requestTimeoutMs: 5_000, forceKillDelayMs: 80, env: { ...process.env, AAP_DATA_DIR: dir } },
  );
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

test('Wave 3 corner-case audit: background=false auto-focuses targetApp before physical SendInput & macOS filters Windows-only tools', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-cu-wave3-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Prompt omits Windows-only creative/game primitives on darwin
  const macPrompt = buildDesktopSystemPrompt({ platform: 'darwin' });
  const winPrompt = buildDesktopSystemPrompt({ platform: 'win32' });
  assert.equal(macPrompt.includes('drag_path'), false);
  assert.equal(winPrompt.includes('drag_path'), true);

  // 2. background=false with targetApp open in background MUST focus targetApp before physical click (not inject into user foreground)
  const seenToolNames = [];
  let turn = 0;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (turn === 0) {
        seenToolNames.push(...(body.tools || []).map(tool => tool.name));
      }
      turn += 1;
      const content = turn === 1
        ? [{ type: 'tool_use', id: 'tu_1', name: 'click', input: { x: 500, y: 500 } }]
        : [{ type: 'tool_use', id: 'tu_2', name: 'finish', input: { completed: true, answer: 'clicked target' } }];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: `m_${turn}`, type: 'message', role: 'assistant', content, stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 10 } }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = server.address().port;

  let focusedApp = 'Terminal';
  let focusedWindowId = 10;
  const actions = [];
  const fakeHelper = {
    onEvent: () => () => {},
    async call(method, params) {
      if (method === 'list_windows') {
        return {
          platform: 'darwin',
          displays: [{ id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 } }],
          focusedApp,
          focusedWindowId,
          focusedPid: focusedWindowId === 10 ? 100 : 200,
          cursor: { x: 100, y: 100 },
          windows: [
            { windowId: 10, pid: 100, appName: 'Terminal', title: 'zsh', bounds: { x: 0, y: 0, width: 800, height: 600 }, focused: focusedWindowId === 10, sensitive: false },
            { windowId: 20, pid: 200, appName: 'Notes', title: 'Memo', bounds: { x: 100, y: 100, width: 600, height: 500 }, focused: focusedWindowId === 20, sensitive: false },
          ],
        };
      }
      if (method === 'capture') {
        return { mode: 'window', imageWidth: 600, imageHeight: 500, logicalBounds: { x: 100, y: 100, width: 600, height: 500 }, base64: 'AA==', mimeType: 'image/jpeg', path: path.join(dir, 'cap.jpg') };
      }
      if (method === 'accessibility_tree') {
        return { pid: 200, windowBounds: { x: 100, y: 100, width: 600, height: 500 }, elements: [] };
      }
      if (method === 'perform_action') {
        actions.push(params.action);
        if (params.action === 'focus_app') {
          focusedApp = 'Notes';
          focusedWindowId = 20;
        }
        return { ok: true, cursor: { x: 400, y: 350 } };
      }
      return {};
    },
  };

  const trace = await createDesktopTrace(dir, { tool: 'desktop_task' });
  const result = await runDesktopAgentTask({
    helper: fakeHelper,
    config: { gatewayUrl: `http://127.0.0.1:${port}`, model: 'test-model', screenshotRoot: dir, stateDir: dir },
    authToken: 'test',
    trace,
    goal: 'Click center of Notes',
    targetApp: 'Notes',
    background: false,
    showIndicator: false,
    maxSteps: 4,
    timeoutMs: 15_000,
  });
  assert.equal(result.completed, true);
  assert.equal(actions[0], 'focus_app', 'physical click must focus background targetApp before SendInput/CGEvent');
  assert.equal(actions[1], 'click');
  for (const winOnly of ['drag_path', 'mouse_move_relative', 'key_hold', 'show_desktop']) {
    assert.equal(seenToolNames.includes(winOnly), false, `macOS tool list must exclude Windows-only tool ${winOnly}`);
  }
});

test('Top-10 #9A/#10C: loadComputerConfig falls back to browser_task/local.json when unconfigured & HelperClient suppresses unisolated test runtime logs', async t => {
  const { mkdir, stat } = await import('node:fs/promises');
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-cu-fallback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const browserDir = path.join(dir, 'mcp', 'browser_task');
  const computerDir = path.join(dir, 'mcp', 'computer_use');
  await mkdir(browserDir, { recursive: true });
  await writeFile(path.join(browserDir, 'local.json'), JSON.stringify({
    schemaVersion: 1,
    gatewayUrl: 'https://gw.fallback.test/v1/messages',
    model: 'browser-shared-model',
    credentialSettings: '/tmp/shared-creds.json',
    fastModel: 'fast-shared-model',
  }), 'utf8');

  // 1) computer_use/local.json absent -> inherits shared L2 gateway/model/credential from browser_task/local.json
  const inherited = await loadComputerConfig({ AAP_DATA_DIR: dir });
  assert.equal(inherited.gatewayConfigSource, 'browser_fallback');
  assert.equal(inherited.gatewayUrl, 'https://gw.fallback.test/v1/messages');
  assert.equal(inherited.model, 'browser-shared-model');
  assert.equal(inherited.credentialSettings, '/tmp/shared-creds.json');
  assert.equal(inherited.fastModel, 'fast-shared-model');

  // 2) computer_use/local.json overrides model while inheriting missing credentialSettings
  await mkdir(computerDir, { recursive: true });
  await writeFile(path.join(computerDir, 'local.json'), JSON.stringify({
    schemaVersion: 1,
    model: 'desktop-custom-model',
  }), 'utf8');
  const merged = await loadComputerConfig({ AAP_DATA_DIR: dir });
  assert.equal(merged.gatewayConfigSource, 'computer_local+browser_fallback');
  assert.equal(merged.model, 'desktop-custom-model');
  assert.equal(merged.credentialSettings, '/tmp/shared-creds.json');

  // 3) Explicit AAP_COMPUTER_USE_CONFIG stays strictly isolated (does not inherit browser_task/local.json)
  const isolatedPath = path.join(dir, 'isolated.json');
  await writeFile(isolatedPath, JSON.stringify({ schemaVersion: 1 }), 'utf8');
  const isolated = await loadComputerConfig({ AAP_DATA_DIR: dir, AAP_COMPUTER_USE_CONFIG: isolatedPath });
  assert.equal(isolated.gatewayConfigSource, 'computer_local');
  assert.equal(isolated.credentialSettings, undefined);

  // 4) #10C HelperClient under NODE_TEST_CONTEXT without AAP_DATA_DIR must NOT write to real runtime/events.jsonl
  const { resolveRuntimeEventsPath } = await import('../../shared/aap-paths.mjs');
  const realEventsPath = resolveRuntimeEventsPath(process.env);
  const beforeSize = await stat(realEventsPath).then(s => s.size).catch(() => -1);
  const isolatedClient = new HelperClient({ command: process.execPath, args: ['-e', 'process.exit(0)'] }, { env: {} });
  isolatedClient.emitDiagnostic({ kind: 'helper_restarted', reason: 'TEST_NO_POLLUTE' }, { persistRuntime: true });
  await new Promise(r => setTimeout(r, 60));
  const afterSize = await stat(realEventsPath).then(s => s.size).catch(() => -1);
  assert.equal(afterSize, beforeSize, 'unisolated test HelperClient must not pollute host runtime/events.jsonl');
});
