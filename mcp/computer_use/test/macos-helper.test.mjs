// macOS Computer Use 题集注册表/指标聚合纯函数回归 + 平台相关无需 TCC 的原生 helper 集成验证。
// 完整真机 smoke/指标/题集依赖辅助功能与录屏 TCC，仅在已授权 macOS 桌面手动运行（见 docs/computer-use-spec.md）。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  REQUIRED_MACOS_KINDS,
  validateMacosTaskRegistry,
} from '../benchmarks/macos/run.mjs';
import {
  percentile,
  rate,
  summarizeLatency,
} from '../benchmarks/macos/metrics.mjs';
import {
  createMacosHelperClient,
  ensureMacosFixtureBinary,
  launchMacosFixture,
  resolveMacosHelperBinary,
} from '../benchmarks/macos/fixtures.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MACOS_DIR = path.resolve(HERE, '..', 'benchmarks', 'macos');

test('macOS 最小题集注册表校验：14 题结构、去重与读写/输入/菜单/对话框/OCR/安全/AX 语义/sheet 覆盖', async () => {
  const registry = JSON.parse(await readFile(path.join(MACOS_DIR, 'tasks.json'), 'utf8'));
  const summary = validateMacosTaskRegistry(registry);
  assert.equal(summary.total, 14);
  assert.equal(summary.representativeCount >= 1, true);
  assert.deepEqual(summary.kinds, [...REQUIRED_MACOS_KINDS].sort());
  assert.equal(summary.complexities.low + summary.complexities.medium + summary.complexities.high, 14);

  const duplicate = { ...registry, tasks: registry.tasks.map((task, index) => (index === registry.tasks.length - 1 ? { ...task, id: registry.tasks[0].id } : task)) };
  assert.throws(() => validateMacosTaskRegistry(duplicate), /Duplicate or missing task id/);
  const missingKind = {
    ...registry,
    tasks: registry.tasks.filter(task => task.kind !== 'macos_ocr_fallback_click')
      .map(task => (task.kind === 'macos_dialog_confirm' ? { ...task, kind: 'macos_ax_tree_read' } : task)),
  };
  assert.throws(() => validateMacosTaskRegistry(missingKind), /Missing required macOS task kinds/);
  const tooFew = { ...registry, tasks: registry.tasks.slice(0, 5) };
  assert.throws(() => validateMacosTaskRegistry(tooFew), /8-16 tasks/);
  const unknownSlot = { ...registry, tasks: registry.tasks.map((task, i) => (i === 0 ? { ...task, subcategory: 'nope' } : task)) };
  assert.throws(() => validateMacosTaskRegistry(unknownSlot), /Unknown taxonomy slot/);
});

test('macOS 真机指标基线文件包含必需指标与真实字段', async () => {
  const metricsFile = JSON.parse(await readFile(path.join(MACOS_DIR, 'metrics-baseline.json'), 'utf8'));
  assert.equal(metricsFile.platform, 'darwin');
  for (const key of ['axHitRate', 'actionSuccessRate', 'zeroInterference', 'ocrFallback', 'clipboardConsistency', 'installAndAuthorization']) {
    assert.ok(metricsFile.metrics[key], `metrics baseline 缺少 ${key}`);
  }
  for (const key of ['observe_ax', 'observe_screenshot', 'observe_ocr', 'ax_press', 'click', 'type_text', 'wait_for_settle']) {
    assert.equal(typeof metricsFile.metrics.latencyMs[key].p50, 'number', `missing latency ${key} p50`);
    assert.equal(typeof metricsFile.metrics.latencyMs[key].p95, 'number', `missing latency ${key} p95`);
  }
  assert.equal(typeof metricsFile.metrics.clipboardConsistency.nonText.rate, 'number');
  assert.equal(metricsFile.metrics.installAndAuthorization.authorization.cleanMachineGrantVerified, false);

  const tasksFile = JSON.parse(await readFile(path.join(MACOS_DIR, 'tasks-baseline.json'), 'utf8'));
  assert.equal(tasksFile.platform, 'darwin');
  assert.equal(tasksFile.total, 14);
  assert.equal(tasksFile.results.length, 14);
  assert.equal(tasksFile.model, 'deterministic-oracle');
  assert.equal(typeof tasksFile.passAt1Rate, 'number');
});

test('指标聚合纯函数：线性插值百分位、延迟摘要与比率', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([10, 20, 30, 40], 50), 25);
  assert.equal(percentile([10, 20, 30, 40], 95), 38.5);
  const summary = summarizeLatency([100, 50, 200, 75, 60]);
  assert.equal(summary.n, 5);
  assert.equal(summary.min, 50);
  assert.equal(summary.max, 200);
  assert.equal(summary.p50, 75);
  assert.equal(typeof summary.p95, 'number');
  assert.equal(rate(3, 4), 0.75);
  assert.equal(rate(0, 0), null);
});

const darwinSkip = process.platform !== 'darwin' ? 'macOS-only native helper integration test' : false;

test('macOS 原生 helper 无需 TCC 的协议基线：健康检查、ping、list_windows 与未授权时显式拒绝', { skip: darwinSkip }, async () => {
  const fixture = await ensureMacosFixtureBinary();
  assert.match(fixture.binaryPath, /AapMacFixture$/);
  const info = await resolveMacosHelperBinary({ buildIfMissing: false });
  const helper = createMacosHelperClient(info.binaryPath, { requestTimeoutMs: 15_000 });
  try {
    const pong = await helper.call('ping');
    assert.equal(pong.pong, true);
    const health = await helper.call('health');
    assert.equal(health.platform, 'darwin');
    assert.equal(typeof health.accessibilityTrusted, 'boolean');
    assert.equal(typeof health.screenRecordingGranted, 'boolean');
    assert.ok(Array.isArray(health.hints));
    const list = await helper.call('list_windows');
    assert.equal(list.platform, 'darwin');
    assert.ok(Array.isArray(list.displays) && list.displays.length >= 1);
    assert.ok(list.displays[0].pixelWidth > 0 && list.displays[0].pixelHeight > 0);
    assert.ok(Array.isArray(list.windows));
    assert.equal(typeof list.cursor.x, 'number');
    assert.equal(typeof list.cursor.y, 'number');
    if (!health.accessibilityTrusted) {
      await assert.rejects(
        () => helper.call('accessibility_tree', { pid: 1 }),
        err => err.code === 'ACCESSIBILITY_NOT_TRUSTED',
        '未授权 AX 时必须显式返回 ACCESSIBILITY_NOT_TRUSTED',
      );
    }
    if (!health.screenRecordingGranted) {
      await assert.rejects(
        () => helper.call('capture', { mode: 'full', includeBase64: false }),
        err => err.code === 'CAPTURE_FAILED' && /Screen Recording permission/i.test(err.message),
        '未授权录屏时必须显式返回 CAPTURE_FAILED 并提示权限',
      );
    }
  } finally {
    await helper.close();
  }
});

const uiSkip = process.platform !== 'darwin'
  ? 'macOS-only native helper integration test'
  : (process.env.AAP_MACOS_SKIP_UI === '1' ? '已设置 AAP_MACOS_SKIP_UI=1：CI 无 TCC 授权的图形会话不启动 AppKit 夹具；由真机 smoke 手动覆盖' : false);

test('macOS 原生 helper 真机夹具：AppKit 编译、窗口探测、AX/capture 按 TCC 状态显式放行或拒绝', { skip: uiSkip }, async t => {
  const helperInfo = await resolveMacosHelperBinary({ buildIfMissing: false });
  const fixtureBuild = await ensureMacosFixtureBinary();
  const helper = createMacosHelperClient(helperInfo.binaryPath, { requestTimeoutMs: 20_000 });
  const workDir = await mkdtemp(path.join(tmpdir(), 'aap-macos-helper-test-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  try {
    const health = await helper.call('health');
    const fx = await launchMacosFixture(helper, {
      binaryPath: fixtureBuild.binaryPath,
      scene: 'workspace',
      label: 'helper-test',
      workDir,
    });
    const list = await helper.call('list_windows');
    const win = list.windows.find(item => item.windowId === fx.windowId);
    assert.ok(win, 'list_windows 未包含夹具窗口');
    assert.equal(win.pid, fx.pid);
    assert.ok(win.bounds.width >= 300 && win.bounds.height >= 200);
    assert.equal((await fx.readState()).scene, 'workspace');

    if (health.accessibilityTrusted) {
      const ax = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
      assert.ok(ax.elements.length >= 10, `AX 元素过少：${ax.elements.length}`);
      assert.ok(ax.elements.some(el => el.sensitive === true), '缺少敏感元素标记');
      const ids = ax.elements.map(el => el.id);
      assert.equal(new Set(ids).size, ids.length, 'AX 元素 id 必须唯一');
      // 第 3 批：角色归一化为契约名、语义字段真实取值、windowId/generation 与 generation 单调推进。
      assert.ok(ax.elements.every(el => /^[a-z][a-z0-9_]*$/.test(el.role)), 'AX role 必须为 snake_case 契约角色名');
      assert.ok(ax.elements.every(el => typeof el.nativeRole === 'string' && el.nativeRole.startsWith('AX')), 'AX 元素应保留 nativeRole');
      assert.equal(typeof ax.generation, 'number');
      assert.equal(ax.windowId, fx.windowId);
      assert.ok(ax.elements.every(el => el.windowId === fx.windowId && el.generation === ax.generation));
      const checkbox = ax.elements.find(el => el.role === 'check_box' && (el.title || el.description || '').includes('Urgent'));
      assert.ok(checkbox, '缺少归一化 check_box 的 Urgent 复选框');
      assert.equal(checkbox.toggleState, 'off');
      const slider = ax.elements.find(el => el.role === 'slider' && (el.title || el.description || '').includes('Scale'));
      assert.ok(slider?.rangeValue && slider.rangeValue.min === 0 && slider.rangeValue.max === 100, 'slider 缺少 rangeValue');
      const row = ax.elements.find(el => el.role === 'tree_item');
      assert.ok(row && row.expandCollapseState === 'collapsed' && row.isSelected === false, 'outline 行缺少 expandCollapseState/isSelected');
      const ax2 = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
      assert.ok(ax2.generation > ax.generation, 'fresh accessibility_tree 必须推进 generation');
    } else {
      await assert.rejects(
        () => helper.call('accessibility_tree', { windowId: fx.windowId }),
        err => err.code === 'ACCESSIBILITY_NOT_TRUSTED',
      );
    }

    if (health.screenRecordingGranted) {
      const out = path.join(workDir, 'capture.png');
      const capture = await helper.call('capture', {
        mode: 'window', windowId: fx.windowId, compositeWindow: false,
        outputPath: out, includeBase64: false, maxDimension: 640,
      });
      const data = await readFile(out);
      assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.ok((await stat(out)).size > 500);
      assert.ok(capture.imageWidth > 0 && capture.imageHeight > 0);
    } else {
      await assert.rejects(
        () => helper.call('capture', { mode: 'window', windowId: fx.windowId, compositeWindow: false, includeBase64: false }),
        err => err.code === 'CAPTURE_FAILED' && /Screen Recording permission/i.test(err.message),
      );
    }
    await fx.close();
  } finally {
    await helper.close();
  }
});
