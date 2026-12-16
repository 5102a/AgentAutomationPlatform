import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensureFixtureAppBinary } from '../benchmarks/desktop-fixtures.mjs';
import { validateBenchmarkRegistry } from '../benchmarks/run.mjs';
import { resolveDesktopAppCandidates } from '../agent-loop.mjs';
import { HelperClient } from '../helper-client.mjs';
import { buildWindowsHelper } from '../setup-windows.mjs';

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skip = process.platform !== 'win32' ? 'Windows-only native desktop helper integration test' : false;

test('Windows 原生桌面 Helper：编译、NDJSON 协议、多屏探测与截屏/等待调用', { skip }, async () => {
  const built = await buildWindowsHelper();
  assert.ok(built.exePath.endsWith('aap-desktop-helper.exe'));

  const client = new HelperClient({ command: built.exePath, args: [] }, { requestTimeoutMs: 10_000 });
  try {
    const pong = await client.call('ping');
    assert.equal(pong.pong, true);

    const health = await client.call('health');
    assert.equal(health.platform, 'win32');
    assert.equal(health.accessibilityTrusted, true);
    assert.equal(typeof health.ready, 'boolean');
    assert.ok(Array.isArray(health.hints) && health.hints.length > 0);

    const list = await client.call('list_windows');
    assert.equal(list.platform, 'win32');
    assert.ok(Array.isArray(list.displays) && list.displays.length >= 1);
    assert.ok(list.displays[0].pixelWidth > 0 && list.displays[0].pixelHeight > 0);
    assert.ok(Array.isArray(list.windows));
    assert.equal(typeof list.cursor.x, 'number');
    assert.equal(typeof list.cursor.y, 'number');

    const cur = await client.call('cursor_position');
    assert.equal(typeof cur.x, 'number');
    assert.equal(typeof cur.y, 'number');

    const waited = await client.call('perform_action', { action: 'wait', durationMs: 50 });
    assert.equal(waited.action, 'wait');

    // 状态浮窗与手动退出接口契约校验（在未解锁会话下应优雅返回 shown: false 而不报错）
    const ovShow = await client.call('overlay_show', { title: 'Test', detail: 'SelfCheck' });
    assert.equal(typeof ovShow.shown, 'boolean');
    const ovStat = await client.call('overlay_status');
    assert.equal(typeof ovStat.aborted, 'boolean');
    const ovHide = await client.call('overlay_hide');
    assert.equal(ovHide.hidden, true);

    // 若当前桌面已解锁则校验真实 PNG/JPEG 截屏与网格绘制；若锁屏/无交互桌面则明确返回 DESKTOP_UNAVAILABLE。
    if (health.ready) {
      const cap = await client.call('capture', {
        mode: 'full',
        format: 'jpeg',
        maxDimension: 640,
        drawGrid: true,
        includeBase64: true,
      });
      assert.equal(cap.mimeType, 'image/jpeg');
      assert.ok(cap.imageWidth > 0 && cap.imageWidth <= 640);
      assert.ok(cap.base64 && cap.base64.length > 100);
    } else {
      await assert.rejects(
        () => client.call('capture', { mode: 'full', format: 'jpeg', maxDimension: 640, includeBase64: true }),
        err => err.code === 'DESKTOP_UNAVAILABLE',
      );
    }
  } finally {
    await client.close();
  }
});

test('Windows 原生桌面基准套件：tasks.json 去重校验与 WinForms FixtureApp 零依赖编译', { skip }, async () => {
  const registry = JSON.parse(await readFile(path.join(MODULE_ROOT, 'benchmarks', 'tasks.json'), 'utf8'));
  const summary = validateBenchmarkRegistry(registry);
  assert.equal(summary.total, 65);
  assert.equal(summary.subcategoryCount, 17);
  assert.equal(summary.filledSlots, 51);
  assert.equal(summary.expectedSlots, 51);
  const workflow = registry.tasks.find(task => task.kind === 'task_workflow' && task.assertArtifacts);
  const unsafeArtifacts = { ...registry, tasks: registry.tasks.map(task => task.id === workflow.id
    ? { ...task, assertArtifacts: [{ file: '../outside.txt', text: '' }] } : task) };
  assert.throws(() => validateBenchmarkRegistry(unsafeArtifacts), /Unsafe fixture artifact name/);
  const uniqueSlot = registry.tasks.find(task => registry.tasks.filter(other => other.majorCategory === task.majorCategory
    && other.subcategory === task.subcategory && other.complexity === task.complexity).length === 1);
  assert.throws(() => validateBenchmarkRegistry({ ...registry, tasks: registry.tasks.filter(task => task.id !== uniqueSlot.id) }),
    /Missing desktop complexity slots/);

  const built = await ensureFixtureAppBinary();
  assert.ok(built.exePath.endsWith('AapBenchmarkFixture.exe'));
});

test('resolveDesktopAppCandidates 支持 Windows 与 macOS 应用名大小写不敏感别名映射且不含危险短别名', () => {
  assert.deepEqual(resolveDesktopAppCandidates('记事本', 'win32'), ['记事本', 'notepad', 'Notepad']);
  assert.deepEqual(resolveDesktopAppCandidates('微信', 'win32'), ['微信', 'WeChat', 'Weixin']);
  assert.deepEqual(resolveDesktopAppCandidates('飞书', 'win32'), ['飞书', 'Feishu', 'Lark']);
  assert.deepEqual(resolveDesktopAppCandidates('edge', 'win32'), ['edge', 'msedge', 'Microsoft Edge']);
  assert.equal(resolveDesktopAppCandidates('终端', 'win32').includes('wt'), false);
  assert.equal(resolveDesktopAppCandidates('终端', 'win32').includes('cmd'), false);
  assert.equal(resolveDesktopAppCandidates('命令提示符', 'win32').includes('cmd'), false);
  assert.deepEqual(resolveDesktopAppCandidates('计算器', 'darwin'), ['计算器', 'Calculator']);
  assert.deepEqual(resolveDesktopAppCandidates('Notepad', 'win32'), ['Notepad']);
});

test('Windows DesktopHelper.Input.cs 滚轮方向与倍率规范换算（正 deltaY 向下为负 Win32 wheel delta）', async () => {
  const src = await readFile(path.join(MODULE_ROOT, 'helper-win', 'DesktopHelper.Input.cs'), 'utf8');
  assert.match(src, /NormalizeWheelDelta\(dy,\s*true\)/);
  assert.match(src, /NormalizeWheelDelta\(dx,\s*false\)/);
  assert.doesNotMatch(src, /SendMouseWheel\(MOUSEEVENTF_WHEEL,\s*dy\s*\*\s*120\)/);
});

test('Windows 原生桌面 Helper：capabilities 对齐、A11y 代次锁与单向 TaskRevoked 撤销锁', { skip }, async () => {
  const built = await buildWindowsHelper();
  const client = new HelperClient({ command: built.exePath, args: [] }, { requestTimeoutMs: 10_000 });
  try {
    const health = await client.call('health');
    assert.equal(health.capabilities?.generationLock, true);
    assert.equal(health.capabilities?.taskRevocation, true);
    assert.equal(health.capabilities?.uipiGuard, true);
    assert.equal(health.capabilities?.observeFused, true);
    assert.equal(health.capabilities?.safetyMonitor, true);
    assert.equal(health.capabilities?.actionBurst, true);
    assert.equal(health.capabilities?.mtaA11y, true);
    assert.equal(health.capabilities?.backgroundRoiDirect, true);

    const begun = await client.call('task_begin', { taskId: 'win-p0-lock-test', safetyMonitor: true });
    assert.equal(begun.active, true);
    assert.equal(begun.revoked, false);

    const okWait = await client.call('perform_action', { action: 'wait', durationMs: 5 });
    assert.equal(okWait.action, 'wait');

    const revoked = await client.call('task_revoke', { taskId: 'win-p0-lock-test', reason: 'unit_test_abort' });
    assert.equal(revoked.revoked, true);

    await assert.rejects(
      () => client.call('perform_action', { action: 'wait', durationMs: 5 }),
      err => err.code === 'TASK_REVOKED',
    );

    const cur = await client.call('cursor_position');
    const restored = await client.call('perform_action', { action: 'move', x: cur.x, y: cur.y, isRestore: true });
    assert.equal(restored.action, 'move');

    // Human takeover revocation blocks EVEN isRestore:true cursor/focus steals!
    const begunHuman = await client.call('task_begin', { taskId: 'win-p1b-human-lock', safetyMonitor: true });
    assert.equal(begunHuman.revoked, false);
    const humanRevoked = await client.call('task_revoke', {
      taskId: 'win-p1b-human-lock',
      reason: 'human_cursor_takeover',
      humanTakeover: true,
    });
    assert.equal(humanRevoked.revoked, true);
    await assert.rejects(
      () => client.call('perform_action', { action: 'move', x: cur.x, y: cur.y, isRestore: true }),
      err => err.code === 'TASK_REVOKED',
    );

    const rebound = await client.call('task_begin', { taskId: 'win-p0-lock-test-2' });
    assert.equal(rebound.revoked, false);
    const waitAfterReset = await client.call('perform_action', { action: 'wait', durationMs: 5 });
    assert.equal(waitAfterReset.action, 'wait');

    if (health.ready) {
      const a11y = await client.call('accessibility_tree', { maxDepth: 4, maxNodes: 30 });
      assert.equal(typeof a11y.windowId, 'number');
      assert.ok(typeof a11y.generation === 'number' && a11y.generation >= 1);
      if (a11y.elements.length > 0) {
        const firstId = a11y.elements[0].id;
        await assert.rejects(
          () => client.call('perform_action', {
            action: 'ax_press',
            windowId: a11y.windowId,
            elementId: firstId,
            generation: a11y.generation - 1,
          }),
          err => err.code === 'A11Y_TARGET_STALE',
        );
        await assert.rejects(
          () => client.call('perform_action', {
            action: 'ax_press',
            windowId: 999999999999,
            elementId: firstId,
          }),
          err => err.code === 'A11Y_ELEMENT_NOT_FOUND',
        );
      }

      const fused = await client.call('observe_fused', {
        mode: 'full',
        maxDepth: 3,
        maxNodes: 20,
        maxDimension: 640,
        format: 'jpeg',
        includeBase64: false,
      });
      assert.ok(fused.capture && fused.capture.imageWidth > 0);
      assert.ok(fused.a11y && typeof fused.a11y.generation === 'number');
      assert.equal(typeof fused.timings?.wallMs, 'number');
      assert.equal(typeof fused.timings?.overlapMs, 'number');

      const base = await client.call('pulse_baseline', {});
      assert.equal(base.ok, true);
      assert.ok(base.frameSeq >= 1);
      const burst = await client.call('pulse_burst', { maxMs: 70 });
      assert.ok(burst.frameSeq > base.frameSeq);
      assert.ok(Array.isArray(burst.dirtyRegions));
      assert.equal(typeof burst.dirtyCoverage, 'number');
    }
    await client.call('task_end', { taskId: 'win-p0-lock-test-2' });
  } finally {
    await client.close();
  }
});
