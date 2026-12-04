import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { getDesktopPlatformCapabilities } from '../platform.mjs';
import { checkWindowGuard, findOwnedForegroundWindow } from '../safety-guard.mjs';
import { appendDesktopTraceIndex, configureDesktopTraceMeta, createDesktopTrace } from '../trace.mjs';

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

test('getDesktopPlatformCapabilities declares macOS primary > Windows secondary > Linux best-effort tiers', () => {
  const mac = getDesktopPlatformCapabilities('darwin');
  assert.equal(mac.tier, 'primary');
  assert.equal(mac.capabilities.backgroundAx, true);
  assert.equal(mac.capabilities.axOnlyInspect, true);
  assert.equal(mac.executionPreference[0], 'ax_background');

  const win = getDesktopPlatformCapabilities('win32');
  assert.equal(win.tier, 'secondary');
  assert.equal(win.capabilities.uipiGuard, true);

  const linux = getDesktopPlatformCapabilities('linux');
  assert.equal(linux.tier, 'best-effort');
  assert.equal(linux.capabilities.nonFocusWindowCapture, false);
});
