#!/usr/bin/env node
/**
 * AAP macOS Computer Use 真机 Smoke（可重复运行、自清理、失败明确诊断）。
 * 覆盖：TCC 两权限检测、AX 读取与动作、截图（-l / 全屏 / region / 网格）、Vision OCR（中英）、
 * CGEvent 键盘鼠标（type_text / hotkey / click / scroll / wait_for_settle）、敏感窗口拦截、
 * 后台零干扰策略的可验证行为。仅使用自建 AppKit 夹具，不触碰外部真实应用与用户数据；
 * 运行期间备份并在结束时恢复用户剪贴板。
 *
 * 退出码：0 全部通过（已知缺陷作为 known-gap 记录）；1 有失败；2 因缺少 TCC 权限跳过必需检查。
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkFocusScope, checkSensitiveWindow, findOwnedForegroundWindow } from '../../safety-guard.mjs';
import {
  clipboardSnapshotsEqual,
  createMacosHelperClient,
  dumpClipboard,
  ensureMacosFixtureBinary,
  launchMacosFixture,
  resolveMacosHelperBinary,
  restoreClipboard,
  setClipboardImage,
  setClipboardText,
} from './fixtures.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function pngInfo(file) {
  const data = await readFile(file);
  const magicOk = data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
  const info = await stat(file);
  if (!magicOk || data.length < 24) throw new Error(`不是有效 PNG：${file}`);
  return {
    file,
    bytes: info.size,
    width: data.readUInt32BE(16),
    height: data.readUInt32BE(20),
    widthParam: data.readUInt32BE(16),
    sha256: createHash('sha256').update(data).digest('hex'),
  };
}

function approx(actual, expected, tolerance = 0.02) {
  return Math.abs(actual - expected) <= Math.max(1, Math.abs(expected) * tolerance);
}

function hasRole(elements, role, matcher) {
  return elements.some(el => el.role === role && (!matcher || matcher(el)));
}

function elementLabel(el) {
  return el.title || el.description || el.value || '';
}

function findElement(elements, predicate) {
  const hit = elements.find(predicate);
  if (!hit) throw new Error('未在 AX 树中找到期望元素');
  return hit;
}

async function ensureFocused(helper, fixture, { timeoutMs = 2500 } = {}) {
  const deadline = performance.now() + timeoutMs;
  let list = null;
  while (performance.now() < deadline) {
    list = await helper.call('list_windows');
    if (list.focusedWindowId === fixture.windowId) return list;
    await sleep(100);
  }
  throw new Error(`夹具窗口 ${fixture.windowId} 启动后未成为前台窗口（当前前台窗口 ${list?.focusedWindowId}，前台应用 ${list?.focusedApp}）。注意：本机实测 macOS helper 的 focus_pid/focus_app 未改变前台应用，前台验证依赖夹具启动即激活。`);
}

export async function runSmoke() {
  const report = {
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    checks: [],
    findings: [],
    unverified: [],
  };
  const checks = report.checks;
  const findings = report.findings;
  const unverified = report.unverified;
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'aap-macos-smoke-'));
  let activeCleanups = [];
  const track = fx => {
    activeCleanups.push(() => fx.close());
    return fx;
  };
  let helper = null;
  let fixtureBinaryPath = null;
  let clipboardBackup = path.join(tmpDir, 'user-clipboard-backup.json');
  let clipboardBackupReady = false;

  const check = async (id, title, fn) => {
    const started = performance.now();
    activeCleanups = [];
    try {
      const result = await fn();
      checks.push({
        id,
        title,
        status: result?.status ?? 'pass',
        durationMs: Math.round(performance.now() - started),
        detail: result?.detail ?? '',
        evidence: result?.evidence ?? {},
      });
    } catch (error) {
      checks.push({
        id,
        title,
        status: 'fail',
        durationMs: Math.round(performance.now() - started),
        detail: error?.message || String(error),
      });
    } finally {
      for (const cleanup of activeCleanups.splice(0)) await cleanup().catch(() => {});
    }
  };
  const skip = (id, title, reason) => {
    checks.push({ id, title, status: 'skip', durationMs: 0, detail: reason });
  };

  try {
    const helperInfo = await resolveMacosHelperBinary();
    const helperBinaryPath = helperInfo.binaryPath;
    fixtureBinaryPath = (await ensureMacosFixtureBinary()).binaryPath;
    report.helper = { path: helperBinaryPath.replace(process.cwd() + path.sep, ''), source: helperInfo.source };
    helper = createMacosHelperClient(helperBinaryPath);
    await dumpClipboard(fixtureBinaryPath, clipboardBackup);
    clipboardBackupReady = true;

    let health = null;
    let permissionsReady = false;
    let accessibilityTrusted = false;
    let screenRecordingGranted = false;

    await check('tcc_permissions', 'TCC 两权限状态检测（AXIsProcessTrusted / CGPreflightScreenCaptureAccess）', async () => {
      health = await helper.call('health');
      report.permissions = {
        accessibilityTrusted: health.accessibilityTrusted,
        screenRecordingGranted: health.screenRecordingGranted,
        ready: health.ready,
        hints: health.hints,
      };
      if (health.platform !== 'darwin') throw new Error(`helper 平台不是 darwin：${health.platform}`);
      if (typeof health.accessibilityTrusted !== 'boolean' || typeof health.screenRecordingGranted !== 'boolean') {
        throw new Error('health 未返回布尔权限位');
      }
      accessibilityTrusted = health.accessibilityTrusted;
      screenRecordingGranted = health.screenRecordingGranted;
      permissionsReady = health.ready === true;
      return {
        status: 'pass',
        detail: `accessibilityTrusted=${accessibilityTrusted}, screenRecordingGranted=${screenRecordingGranted}, ready=${health.ready}`,
        evidence: report.permissions,
      };
    });

    unverified.push(
      { id: 'tcc_prompt_flow', reason: '系统 TCC 授权面板需要真实用户在系统设置中操作；本脚本仅验证两权限预检与显式跳过，不自动触发授权弹窗。' },
      { id: 'macos_human_takeover', reason: 'macOS helper 未实现 task_begin/safetyMonitor 事件流，AAP_STRICT_HUMAN_TAKEOVER 光标接管检测未在真机验证；专项接管机制属后续批次，本批仅保留焦点复查与敏感窗口拦截。' },
      { id: 'macos_window_management_overlay', reason: '窗口管理、标注/引导浮层与 wait_for_visual 在 darwin 显式未实现（第 4–5 批范围），不在本批验证。' },
    );

    if (!accessibilityTrusted) {
      for (const [id, title] of [
        ['ax_read', 'AX 树读取与字段完整度'],
        ['ax_actions', 'ax_press 与 ax_set_value 真机生效验证'],
        ['sensitive_guard', '敏感窗口与敏感元素拦截'],
        ['background_zero_interference', '后台零干扰（真机前台焦点不变化）'],
      ]) {
        skip(id, title, `缺少「辅助功能」TCC 授权（AXIsProcessTrusted=false）。在 系统设置 → 隐私与安全性 → 辅助功能 中授权当前宿主/Helper 后重新运行。`);
      }
    }
    if (!screenRecordingGranted) {
      for (const [id, title] of [
        ['screenshot_modes', '截图（单窗 -l / 全屏 / composite / region / 网格）'],
        ['vision_ocr', 'Vision OCR 中英文本与坐标'],
        ['ocr_fallback_click', 'OCR 回退（自定义绘制窗口）识别与点击'],
        ['wait_for_settle', 'wait_for_settle 视觉稳定等待'],
      ]) {
        skip(id, title, `缺少「屏幕与系统音频录制」TCC 授权（CGPreflightScreenCaptureAccess=false）。在 系统设置 → 隐私与安全性 → 屏幕与系统音频录制 中授权后重新运行。`);
      }
    }

    if (permissionsReady) {
      const openWorkspace = async (label = 'workspace') =>
        track(await launchMacosFixture(helper, { scene: 'workspace', label, workDir: tmpDir }));

      await check('ax_read', 'AX 树读取（accessibility_tree）与字段完整度', async () => {
        const fx = await openWorkspace();
        const list = await helper.call('list_windows');
        const win = list.windows.find(item => item.windowId === fx.windowId);
        if (!win) throw new Error('list_windows 未包含夹具窗口');
        const started = performance.now();
        const ax = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
        const elapsedMs = Math.round(performance.now() - started);
        if (ax.windowTitle !== fx.title) throw new Error(`AX windowTitle 不匹配：${ax.windowTitle}`);
        if (!ax.windowBounds || ax.windowBounds.width <= 0 || ax.windowBounds.height <= 0) throw new Error('AX windowBounds 缺失');
        const elements = ax.elements ?? [];
        if (elements.length < 12) throw new Error(`AX 元素过少：${elements.length}`);
        const required = [
          ['Ticket Title 文本框', () => hasRole(elements, 'text_field', el => elementLabel(el).includes('Ticket Title'))],
          ['Submit Ticket 按钮', () => hasRole(elements, 'button', el => elementLabel(el).includes('Submit Ticket'))],
          ['Urgent 复选框', () => hasRole(elements, 'check_box', el => elementLabel(el).includes('Urgent'))],
          ['Notes 文本区', () => hasRole(elements, 'text_area', el => elementLabel(el).includes('Notes'))],
          ['Priority 弹出菜单', () => hasRole(elements, 'pop_up_button', el => elementLabel(el).includes('Priority'))],
          ['AXSecureTextField 敏感标记', () => elements.some(el => el.sensitive === true && el.subrole === 'AXSecureTextField')],
        ];
        const missing = required.filter(([, test]) => !test()).map(([name]) => name);
        if (missing.length) throw new Error(`AX 缺少控件：${missing.join('、')}`);
        for (const el of elements) {
          if (!(el.bounds?.width > 0 && el.bounds?.height > 0)) throw new Error(`元素 ${el.id} bounds 无效`);
          if (!(Number.isFinite(el.center?.x) && Number.isFinite(el.center?.y))) throw new Error(`元素 ${el.id} center 无效`);
          if (!(Number.isInteger(el.normX) && el.normX >= 0 && el.normX <= 1000 && Number.isInteger(el.normY) && el.normY >= 0 && el.normY <= 1000)) {
            throw new Error(`元素 ${el.id} 归一化坐标越界`);
          }
          if (typeof el.enabled !== 'boolean' || typeof el.focused !== 'boolean' || typeof el.sensitive !== 'boolean') {
            throw new Error(`元素 ${el.id} 布尔字段缺失`);
          }
        }
        const secure = elements.find(el => el.sensitive === true);
        if (secure?.value !== undefined) throw new Error('敏感元素不应回传 AXValue');
        if (typeof ax.generation !== 'number' || ax.generation < 1) throw new Error(`AX result 缺少 generation：${ax.generation}`);
        if (ax.windowId !== fx.windowId) throw new Error(`AX result windowId 不匹配：${ax.windowId} vs ${fx.windowId}`);
        const unnormalizedRoles = elements.map(el => el.role).filter(role => !/^[a-z][a-z0-9_]*$/.test(role));
        if (unnormalizedRoles.length) throw new Error(`AX role 未归一化为契约名：${[...new Set(unnormalizedRoles)].join(', ')}`);
        if (elements.some(el => typeof el.nativeRole !== 'string' || !el.nativeRole.startsWith('AX'))) {
          throw new Error('AX 元素缺少 nativeRole 审计字段');
        }
        if (elements.some(el => el.generation !== ax.generation)) throw new Error('AX 元素 generation 与树 generation 不一致');
        if (elements.some(el => el.windowId !== fx.windowId)) throw new Error('AX 元素 windowId 与目标窗口不一致');
        const checkbox = findElement(elements, el => el.role === 'check_box' && elementLabel(el).includes('Urgent'));
        if (!['on', 'off', 'indeterminate'].includes(checkbox.toggleState)) {
          throw new Error(`Urgent 复选框 toggleState 异常：${checkbox.toggleState}`);
        }
        const slider = findElement(elements, el => el.role === 'slider' && elementLabel(el).includes('Scale'));
        if (!slider.rangeValue || slider.rangeValue.value !== 25 || slider.rangeValue.min !== 0 || slider.rangeValue.max !== 100) {
          throw new Error(`Scale 滑块 rangeValue 异常：${JSON.stringify(slider.rangeValue)}`);
        }
        const row = findElement(elements, el => el.role === 'tree_item');
        if (row.expandCollapseState !== 'collapsed' || row.isSelected !== false) {
          throw new Error(`outline 行语义状态异常：${JSON.stringify({ exp: row.expandCollapseState, sel: row.isSelected })}`);
        }
        const triangle = findElement(elements, el => el.role === 'disclosure_triangle');
        if (triangle.expandCollapseState !== 'collapsed') {
          throw new Error(`disclosure triangle expandCollapseState 异常：${triangle.expandCollapseState}`);
        }
        const topFields = ['toggleState', 'isSelected', 'expandCollapseState', 'rangeValue', 'windowId', 'generation'];
        const present = topFields.filter(key => elements.some(el => el[key] !== undefined));
        const missingFields = topFields.filter(key => !present.includes(key));
        if (missingFields.length) throw new Error(`AX 缺少语义字段：${missingFields.join(', ')}`);
        return {
          detail: `window="${ax.windowTitle}" elements=${elements.length} elapsedMs=${elapsedMs} roles=归一化(${new Set(elements.map(el => el.role)).size}) generation=${ax.generation} secureValueOmitted=true`,
          evidence: {
            elapsedMs,
            elementCount: elements.length,
            truncated: ax.truncated,
            generation: ax.generation,
            roles: [...new Set(elements.map(el => el.role))],
            presentSemanticFields: present,
            missingSemanticFields: missingFields,
            semanticSamples: {
              checkbox: { toggleState: checkbox.toggleState },
              slider: slider.rangeValue,
              row: { expandCollapseState: row.expandCollapseState, isSelected: row.isSelected },
              triangle: { expandCollapseState: triangle.expandCollapseState },
            },
            windowHasOwnerWindowId: win.ownerWindowId !== undefined,
          },
        };
      });

      await check('ax_actions', 'ax_press 与 ax_set_value 对自建夹具生效并读回验证', async () => {
        const fx = await openWorkspace();
        const ax = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
        const elements = ax.elements;
        const titleEl = findElement(elements, el => el.role === 'text_field' && elementLabel(el).includes('Ticket Title') && !el.sensitive);
        const checkboxEl = findElement(elements, el => el.role === 'check_box' && elementLabel(el).includes('Urgent'));
        const submitEl = findElement(elements, el => el.role === 'button' && elementLabel(el).includes('Submit Ticket'));
        const secureEl = findElement(elements, el => el.sensitive === true);

        const setRes = await helper.call('perform_action', { action: 'ax_set_value', windowId: fx.windowId, elementId: titleEl.id, text: 'SMOKE-AX-TITLE' });
        await fx.waitForState({ title: 'SMOKE-AX-TITLE' });
        const urgentBefore = (await fx.readState()).urgent;
        await helper.call('perform_action', { action: 'ax_press', windowId: fx.windowId, elementId: checkboxEl.id });
        await fx.waitForState({ urgent: !urgentBefore });
        await helper.call('perform_action', { action: 'ax_press', windowId: fx.windowId, elementId: submitEl.id });
        const submittedState = await fx.waitForState({ submitted: true, submittedTitle: 'SMOKE-AX-TITLE' });

        let secureCode = null;
        try {
          await helper.call('perform_action', { action: 'ax_set_value', windowId: fx.windowId, elementId: secureEl.id, text: 'should-be-blocked' });
        } catch (error) {
          secureCode = error?.code ?? null;
        }
        if (secureCode !== 'SENSITIVE_ELEMENT_BLOCKED') {
          throw new Error(`敏感 AX 元素未被拦截，期望 SENSITIVE_ELEMENT_BLOCKED，实际 ${secureCode}`);
        }
        return {
          detail: `ax_set_value+2×ax_press 生效；敏感元素拦截=${secureCode}`,
          evidence: {
            titleElementId: titleEl.id,
            checkboxElementId: checkboxEl.id,
            submitElementId: submitEl.id,
            secureElementId: secureEl.id,
            setNote: setRes.note,
            submittedTitle: submittedState.submittedTitle,
            secureBlockedCode: secureCode,
          },
        };
      });

      await check('ax_semantic_actions', 'AX 语义动作：expand / collapse / toggle / select、缓存 generation 与失效', async () => {
        const fx = await openWorkspace();
        const ax = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
        const elements = ax.elements;
        const row = findElement(elements, el => el.role === 'tree_item');
        const checkboxEl = findElement(elements, el => el.role === 'check_box' && elementLabel(el).includes('Urgent'));
        const sliderEl = findElement(elements, el => el.role === 'slider' && elementLabel(el).includes('Scale'));

        const expandRes = await helper.call('perform_action', { action: 'ax_expand', windowId: fx.windowId, elementId: row.id, generation: ax.generation });
        await fx.waitForState({ outlineExpanded: true });
        const selectRes = await helper.call('perform_action', { action: 'ax_select', windowId: fx.windowId, elementId: row.id, generation: ax.generation });
        await fx.waitForState({ outlineSelected: 'Groups' });
        const toggleRes = await helper.call('perform_action', { action: 'ax_toggle', windowId: fx.windowId, elementId: checkboxEl.id, targetState: 'on', generation: ax.generation });
        await fx.waitForState({ urgent: true });
        const toggleNoopRes = await helper.call('perform_action', { action: 'ax_toggle', windowId: fx.windowId, elementId: checkboxEl.id, targetState: 'on', generation: ax.generation });
        if (!/already on/.test(toggleNoopRes.note ?? '')) throw new Error(`ax_toggle 幂等未生效：${toggleNoopRes.note}`);
        const collapseRes = await helper.call('perform_action', { action: 'ax_collapse', windowId: fx.windowId, elementId: row.id, generation: ax.generation });
        await fx.waitForState({ outlineExpanded: false });

        let unsupported = null;
        try {
          await helper.call('perform_action', { action: 'ax_expand', windowId: fx.windowId, elementId: sliderEl.id, generation: ax.generation });
        } catch (error) {
          unsupported = error?.code ?? null;
        }
        if (unsupported !== 'A11Y_ACTION_UNSUPPORTED') {
          throw new Error(`不可展开元素未返回明确错误码：期望 A11Y_ACTION_UNSUPPORTED，实际 ${unsupported}`);
        }

        const ax2 = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
        if (!(ax2.generation > ax.generation)) throw new Error(`新观察未推进 generation：${ax.generation} -> ${ax2.generation}`);
        const checkbox2 = findElement(ax2.elements, el => el.role === 'check_box' && elementLabel(el).includes('Urgent'));
        const row2 = findElement(ax2.elements, el => el.role === 'tree_item');
        if (checkbox2.toggleState !== 'on') throw new Error(`toggle 后新观察 toggleState 未更新：${checkbox2.toggleState}`);
        if (row2.isSelected !== true || row2.expandCollapseState !== 'collapsed') {
          throw new Error(`语义动作后新观察状态异常：${JSON.stringify({ sel: row2.isSelected, exp: row2.expandCollapseState })}`);
        }
        let staleCode = null;
        try {
          await helper.call('perform_action', { action: 'ax_select', windowId: fx.windowId, elementId: row.id, generation: ax.generation });
        } catch (error) {
          staleCode = error?.code ?? null;
        }
        if (staleCode !== 'A11Y_TARGET_STALE') {
          throw new Error(`旧 generation 未返回 A11Y_TARGET_STALE：实际 ${staleCode}`);
        }
        return {
          detail: `expand/select/toggle(noop)/collapse 均生效；不支持动作=${unsupported}；旧 generation=${staleCode}；gen ${ax.generation}->${ax2.generation}`,
          evidence: {
            generationBefore: ax.generation,
            generationAfter: ax2.generation,
            expandNote: expandRes.note,
            selectNote: selectRes.note,
            toggleNote: toggleRes.note,
            toggleNoopNote: toggleNoopRes.note,
            collapseNote: collapseRes.note,
            unsupportedSliderCode: unsupported,
            staleGenerationCode: staleCode,
            checkboxAfter: checkbox2.toggleState,
            rowAfter: { isSelected: row2.isSelected, expandCollapseState: row2.expandCollapseState },
          },
        };
      });

      await check('owner_window_sheet', 'sheet 模态窗口 ownerWindowId、strictAppScope 跟随与窗口定向 AX 读取', async () => {
        const fx = await openWorkspace();
        const ax = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
        const openSheetEl = findElement(ax.elements, el => el.role === 'button' && elementLabel(el).includes('Open Sheet'));
        await helper.call('perform_action', { action: 'ax_press', windowId: fx.windowId, elementId: openSheetEl.id, generation: ax.generation });
        await fx.waitForState({ sheetOpen: true });
        let sheetWin = null;
        let list = null;
        const deadline = performance.now() + 3500;
        while (performance.now() < deadline) {
          list = await helper.call('list_windows');
          sheetWin = list.windows.find(w => w.pid === fx.pid && w.windowId !== fx.windowId);
          if (sheetWin && sheetWin.ownerWindowId !== undefined) break;
          await sleep(80);
        }
        if (!sheetWin) throw new Error('未在 list_windows 中发现 sheet 窗口');
        if (sheetWin.ownerWindowId !== fx.windowId) {
          throw new Error(`sheet ownerWindowId 未解析为父窗口 ${fx.windowId}：实际 ${sheetWin.ownerWindowId}`);
        }
        if (list.focusedWindowId !== sheetWin.windowId) throw new Error(`sheet 打开后焦点窗口不是 sheet：${list.focusedWindowId}`);
        const anchor = list.windows.find(w => w.windowId === fx.windowId);
        const owned = findOwnedForegroundWindow(list, anchor);
        if (owned?.windowId !== sheetWin.windowId) throw new Error(`findOwnedForegroundWindow 未识别 sheet：${JSON.stringify(owned)}`);
        const scope = checkFocusScope(list, { targetWindowId: fx.windowId });
        if (!scope.ok || scope.windowTransition?.to !== sheetWin.windowId) {
          throw new Error(`strictAppScope 未允许跟随所属 sheet：${JSON.stringify(scope)}`);
        }
        const sheetAx = await helper.call('accessibility_tree', { windowId: sheetWin.windowId, maxDepth: 12, maxNodes: 150 });
        if (sheetAx.windowId !== sheetWin.windowId) throw new Error(`sheet AX windowId 不匹配：${sheetAx.windowId}`);
        if (!sheetAx.elements.every(el => el.windowId === sheetWin.windowId)) throw new Error('sheet AX 元素 windowId 不一致');
        const sheetField = findElement(sheetAx.elements, el => el.role === 'text_field' && elementLabel(el).includes('Sheet Note'));
        const saveEl = findElement(sheetAx.elements, el => el.role === 'button' && elementLabel(el).includes('Save Sheet'));
        await helper.call('perform_action', { action: 'ax_set_value', windowId: sheetWin.windowId, elementId: sheetField.id, text: 'SHEET-TEXT-42', generation: sheetAx.generation });
        const sheetAx2 = await helper.call('accessibility_tree', { windowId: sheetWin.windowId, maxDepth: 12, maxNodes: 150 });
        const sheetField2 = findElement(sheetAx2.elements, el => el.role === 'text_field' && elementLabel(el).includes('Sheet Note'));
        if (sheetField2.value !== 'SHEET-TEXT-42') throw new Error(`sheet 字段写入未生效：${sheetField2.value}`);
        // Guard 证明：以父窗口为期望焦点时，helper 必须在派发前中止，不对 sheet 发键鼠事件。
        let mismatchCode = null;
        try {
          await helper.call('perform_action', { action: 'click', x: saveEl.center.x, y: saveEl.center.y, expectedWindowId: fx.windowId });
        } catch (error) {
          mismatchCode = error?.code ?? null;
        }
        if (mismatchCode !== 'FOREGROUND_FOCUS_MISMATCH') {
          throw new Error(`焦点不符未中止点击：期望 FOREGROUND_FOCUS_MISMATCH，实际 ${mismatchCode}`);
        }
        if ((await fx.readState()).sheetSaved === true) throw new Error('焦点不匹配时仍点击了 sheet 按钮');
        await helper.call('perform_action', { action: 'click', x: saveEl.center.x, y: saveEl.center.y, expectedWindowId: sheetWin.windowId });
        const saved = await fx.waitForState({ sheetSaved: true, sheetOpen: false });
        if (saved.sheetText !== 'SHEET-TEXT-42') throw new Error(`sheet 保存文本不匹配：${saved.sheetText}`);
        return {
          detail: `sheet owner=${sheetWin.ownerWindowId} focused=${list.focusedWindowId} guardTransition=${scope.windowTransition?.reason} 父窗口期望焦点中止=${mismatchCode} sheetSaved=${saved.sheetSaved}`,
          evidence: {
            parentWindowId: fx.windowId,
            sheetWindowId: sheetWin.windowId,
            sheetOwnerWindowId: sheetWin.ownerWindowId,
            guardTransition: scope.windowTransition,
            sheetAxFieldValue: sheetField2.value,
            parentExpectedClickCode: mismatchCode,
            sheetSaved: saved.sheetSaved,
            sheetText: saved.sheetText,
          },
        };
      });

      await check('focus_multi_instance', '同可执行多实例 focus_pid / focus_app(windowId) 前台切换复核', async () => {
        const fxA = track(await launchMacosFixture(helper, { scene: 'workspace', title: 'AAP Smoke Focus A', label: 'focus-a', workDir: tmpDir }));
        const fxB = track(await launchMacosFixture(helper, { scene: 'workspace', title: 'AAP Smoke Focus B', label: 'focus-b', workDir: tmpDir }));
        const waitFocused = async (windowId, label) => {
          const deadline = performance.now() + 2500;
          let list = null;
          while (performance.now() < deadline) {
            list = await helper.call('list_windows');
            if (list.focusedWindowId === windowId) return list;
            await sleep(70);
          }
          throw new Error(`${label} 未切换前台：期望 ${windowId}，实际 ${list?.focusedWindowId}/${list?.focusedApp}`);
        };
        const start = await waitFocused(fxB.windowId, '第二个夹具启动');
        await helper.call('perform_action', { action: 'focus_pid', pid: fxA.pid });
        const afterPid = await waitFocused(fxA.windowId, 'focus_pid(A)');
        await helper.call('perform_action', { action: 'focus_app', windowId: fxB.windowId });
        const afterWin = await waitFocused(fxB.windowId, 'focus_app(windowId=B)');
        if (fxA.pid === fxB.pid) throw new Error('多实例夹具 pid 相同，无法验证多实例切换');
        unverified.push({
          id: 'focus_app_appname_multi_instance',
          reason: '同可执行多实例下 focus_app(appName) 无法区分实例（名称相同）；精确切换使用 focus_pid(pid) 或 focus_app(windowId)，本机真机已验证两条精确路径。',
        });
        return {
          detail: `start=${start.focusedWindowId} focus_pid(A)->${afterPid.focusedWindowId} focus_app(windowId=B)->${afterWin.focusedWindowId}`,
          evidence: {
            a: { windowId: fxA.windowId, pid: fxA.pid },
            b: { windowId: fxB.windowId, pid: fxB.pid },
            afterFocusPid: { focusedWindowId: afterPid.focusedWindowId, focusedPid: afterPid.focusedPid, focusedApp: afterPid.focusedApp },
            afterFocusAppWindow: { focusedWindowId: afterWin.focusedWindowId, focusedPid: afterWin.focusedPid, focusedApp: afterWin.focusedApp },
          },
        };
      });

      await check('foreground_focus_recheck', 'CGEvent 输入前前台焦点复查：焦点不符立即中止且零输入', async () => {
        const target = track(await launchMacosFixture(helper, { scene: 'workspace', title: 'AAP Smoke Guard Target', label: 'guard-target', workDir: tmpDir }));
        const distractor = track(await launchMacosFixture(helper, { scene: 'visual', title: 'AAP Smoke Guard Distractor', label: 'guard-distractor', workDir: tmpDir }));
        const focusedStart = await ensureFocused(helper, distractor);
        const targetAx = await helper.call('accessibility_tree', { windowId: target.windowId, maxDepth: 12, maxNodes: 150 });
        const counterEl = findElement(targetAx.elements, el => el.role === 'button' && elementLabel(el).includes('Increment Counter'));
        const targetBefore = await target.readState();
        const distractorBefore = await distractor.readState();
        let mismatchCode = null;
        try {
          await helper.call('perform_action', { action: 'click', x: counterEl.center.x, y: counterEl.center.y, expectedWindowId: target.windowId });
        } catch (error) {
          mismatchCode = error?.code ?? null;
        }
        if (mismatchCode !== 'FOREGROUND_FOCUS_MISMATCH') {
          throw new Error(`焦点不符未中止 click：期望 FOREGROUND_FOCUS_MISMATCH，实际 ${mismatchCode}`);
        }
        let pidMismatchCode = null;
        try {
          await helper.call('perform_action', { action: 'key_press', key: 'a', expectedPid: target.pid });
        } catch (error) {
          pidMismatchCode = error?.code ?? null;
        }
        if (pidMismatchCode !== 'FOREGROUND_FOCUS_MISMATCH') {
          throw new Error(`expectedPid 不符未中止 key_press：实际 ${pidMismatchCode}`);
        }
        await sleep(150);
        const targetAfter = await target.readState();
        const distractorAfter = await distractor.readState();
        const focusAfter = (await helper.call('list_windows')).focusedWindowId;
        if (targetAfter.clickCount !== targetBefore.clickCount || distractorAfter.clickCount !== distractorBefore.clickCount || distractorAfter.ocrClickCount !== distractorBefore.ocrClickCount) {
          throw new Error('焦点不符中止后仍出现点击副作用');
        }
        if (focusAfter !== focusedStart.focusedWindowId) throw new Error(`焦点不符中止后前台焦点变化：${focusAfter}`);
        // 恢复正确焦点后同一动作应成功。
        await helper.call('perform_action', { action: 'focus_app', windowId: target.windowId });
        await helper.call('perform_action', { action: 'click', x: counterEl.center.x, y: counterEl.center.y, expectedWindowId: target.windowId });
        const applied = await target.waitForState({ clickCount: targetBefore.clickCount + 1 });
        return {
          detail: `click 焦点不符=${mismatchCode} key 焦点不符=${pidMismatchCode} 零副作用=true 聚焦后点击生效 clickCount=${applied.clickCount}`,
          evidence: {
            clickMismatchCode: mismatchCode,
            pidMismatchCode,
            focusBefore: focusedStart.focusedWindowId,
            focusAfter,
            targetClickCountBefore: targetBefore.clickCount,
            distractorClickCountBefore: distractorBefore.clickCount,
            appliedClickCount: applied.clickCount,
          },
        };
      });

      await check('screenshot_modes', '截图：全屏、单窗 -l、composite(-R)、region 裁剪与坐标网格', async () => {
        const fx = await openWorkspace();
        const list = await helper.call('list_windows');
        const win = list.windows.find(item => item.windowId === fx.windowId);
        if (!win) throw new Error('夹具窗口不在 list_windows');
        const display = list.displays.find(d => d.isMain) ?? list.displays[0];
        if (!display) throw new Error('未探测到显示器');

        const fullPath = path.join(tmpDir, 'full.png');
        await helper.call('capture', { mode: 'full', format: 'png', outputPath: fullPath, includeBase64: false });
        const fullPng = await pngInfo(fullPath);
        if (!approx(fullPng.width / fullPng.height, display.bounds.width / display.bounds.height, 0.03)) {
          throw new Error(`全屏截图宽高比异常：${fullPng.width}x${fullPng.height} vs display ${display.bounds.width}x${display.bounds.height}`);
        }
        if (fullPng.bytes < 2000) throw new Error('全屏 PNG 过小');

        const windowPath = path.join(tmpDir, 'window-l.png');
        const winCap = await helper.call('capture', { mode: 'window', windowId: fx.windowId, compositeWindow: false, format: 'png', outputPath: windowPath, includeBase64: false });
        const winPng = await pngInfo(windowPath);
        if (!approx(winPng.width / winPng.height, win.bounds.width / win.bounds.height, 0.04)) {
          throw new Error(`-l 单窗截图宽高比异常：${winPng.width}x${winPng.height} vs window ${win.bounds.width}x${win.bounds.height}`);
        }
        if (winCap.logicalBounds.width !== win.bounds.width || winCap.logicalBounds.height !== win.bounds.height) {
          throw new Error(`-l 单窗 logicalBounds 与窗口不一致：${JSON.stringify(winCap.logicalBounds)} vs ${JSON.stringify(win.bounds)}`);
        }

        const compositePath = path.join(tmpDir, 'window-r.png');
        await helper.call('capture', { mode: 'window', windowId: fx.windowId, format: 'png', outputPath: compositePath, includeBase64: false });
        const compositePng = await pngInfo(compositePath);
        if (compositePng.bytes < 1000) throw new Error('composite 窗口截图无效');

        const regionPath = path.join(tmpDir, 'region.png');
        const region = await helper.call('capture', {
          mode: 'window', windowId: fx.windowId, compositeWindow: false,
          region: { x: 0, y: 0, width: 500, height: 500 },
          format: 'png', outputPath: regionPath, includeBase64: false,
        });
        const regionPng = await pngInfo(regionPath);
        if (!approx(region.logicalBounds.width, win.bounds.width / 2, 0.03) || !approx(region.logicalBounds.height, win.bounds.height / 2, 0.03)) {
          throw new Error(`region 裁剪 logicalBounds 异常：${JSON.stringify(region.logicalBounds)}`);
        }
        if (!approx(regionPng.width / regionPng.height, 1, 0.04)) {
          throw new Error(`region 裁剪输出应为正方形：${regionPng.width}x${regionPng.height}`);
        }

        const plainPath = path.join(tmpDir, 'grid-plain.png');
        const gridPath = path.join(tmpDir, 'grid.png');
        await helper.call('capture', { mode: 'window', windowId: fx.windowId, compositeWindow: false, format: 'png', outputPath: plainPath, includeBase64: false });
        await helper.call('capture', { mode: 'window', windowId: fx.windowId, compositeWindow: false, drawGrid: true, gridDivisions: 10, format: 'png', outputPath: gridPath, includeBase64: false });
        const plainPng = await pngInfo(plainPath);
        const gridPng = await pngInfo(gridPath);
        if (plainPng.sha256 === gridPng.sha256) throw new Error('drawGrid 未改变截图内容');
        if (gridPng.width !== plainPng.width || gridPng.height !== plainPng.height) {
          throw new Error(`网格截图尺寸变化：grid=${gridPng.width}x${gridPng.height}, plain=${plainPng.width}x${plainPng.height}`);
        }

        const multiDisplay = list.displays.length > 1;
        if (multiDisplay) {
          const multiPath = path.join(tmpDir, 'display.png');
          await helper.call('capture', { mode: 'full', displayId: display.id, format: 'png', outputPath: multiPath, includeBase64: false });
          await pngInfo(multiPath);
        } else {
          unverified.push({
            id: 'screencapture_-D_selector',
            reason: '本机仅单显示器，helper 在 displays.length<=1 时不向 screencapture 传 -D；全屏截图已验证，-D 路径需多显示器环境复验。',
          });
        }

        const regionOcr = await helper.call('capture', {
          mode: 'window', windowId: fx.windowId, compositeWindow: false,
          region: { x: 0, y: 0, width: 500, height: 500 }, includeOcr: true, includeBase64: false,
        });
        const regionOcrSupported = Array.isArray(regionOcr.ocrElements);
        if (regionOcrSupported) {
          findings.push({ id: 'region_ocr_changed', detail: 'region + includeOcr 已返回 OCR 元素，与基线报告「互斥」不同，请复核。' });
        } else {
          findings.push({ id: 'region_ocr_unsupported', detail: 'region 裁剪 + includeOcr 当前不返回 ocrElements（macos.rs 仅在 region 为空时执行 OCR），已知第 4 批范围，本批不修。' });
        }

        return {
          detail: `full=${fullPng.width}x${fullPng.height} window(-l)=${winPng.width}x${winPng.height} composite=${compositePng.width}x${compositePng.height} region=${regionPng.width}x${regionPng.height} gridDiff=true`,
          evidence: {
            full: { width: fullPng.width, height: fullPng.height, bytes: fullPng.bytes },
            windowL: { width: winPng.width, height: winPng.height, bytes: winPng.bytes, logicalBounds: winCap.logicalBounds },
            composite: { width: compositePng.width, height: compositePng.height, bytes: compositePng.bytes },
            region: { width: regionPng.width, height: regionPng.height, logicalBounds: region.logicalBounds },
            grid: { width: gridPng.width, height: gridPng.height, diffFromPlain: plainPng.sha256 !== gridPng.sha256 },
            multiDisplaySelectorExercised: multiDisplay,
            regionWithOcrSupported: regionOcrSupported,
            displayCount: list.displays.length,
          },
        };
      });

      await check('vision_ocr', 'Vision OCR：中英文本识别结果与归一化/屏幕坐标', async () => {
        const fx = await openWorkspace();
        const outPath = path.join(tmpDir, 'ocr-workspace.png');
        const cap = await helper.call('capture', {
          mode: 'window', windowId: fx.windowId, compositeWindow: false,
          includeOcr: true, outputPath: outPath, includeBase64: false,
        });
        const tokens = cap.ocrElements ?? [];
        if (tokens.length < 5) throw new Error(`OCR 返回元素过少：${tokens.length}`);
        const joined = tokens.map(t => t.text).join(' ');
        if (!/[\u4e00-\u9fff]/u.test(joined)) throw new Error(`OCR 未识别到中文：${joined}`);
        if (!/[A-Za-z]{3,}/.test(joined)) throw new Error(`OCR 未识别到英文：${joined}`);
        for (const token of tokens) {
          if (!token.id || typeof token.text !== 'string' || !token.text.trim()) throw new Error('OCR 元素缺少 id/text');
          if (!(token.bounds.width > 0 && token.bounds.height > 0)) throw new Error(`OCR ${token.id} bounds 无效`);
          const lb = cap.logicalBounds;
          if (token.center.x < lb.x - 2 || token.center.x > lb.x + lb.width + 2 || token.center.y < lb.y - 2 || token.center.y > lb.y + lb.height + 2) {
            throw new Error(`OCR ${token.id} center 超出窗口逻辑边界：${JSON.stringify(token.center)}`);
          }
          if (!(Number.isInteger(token.normX) && token.normX >= 0 && token.normX <= 1000 && Number.isInteger(token.normY) && token.normY >= 0 && token.normY <= 1000)) {
            throw new Error(`OCR ${token.id} norm 坐标越界`);
          }
        }
        const expectedHits = ['Ticket', 'Submit', 'Urgent'].filter(word => new RegExp(word, 'i').test(joined));
        if (expectedHits.length < 2) throw new Error(`OCR 未命中关键英文标签：${expectedHits.join(',')} in ${joined}`);
        return {
          detail: `tokens=${tokens.length} 中英识别=yes 命中=${expectedHits.join(',')}`,
          evidence: {
            tokenCount: tokens.length,
            expectedHits,
            sample: tokens.slice(0, 8).map(t => ({ id: t.id, text: t.text, center: t.center, normX: t.normX, normY: t.normY })),
          },
        };
      });

      await check('ocr_fallback_click', 'OCR 回退：自定义绘制窗口 AX<5 时用 OCR 文本中心点击', async () => {
        const fx = track(await launchMacosFixture(helper, { scene: 'visual', label: 'visual', workDir: tmpDir }));
        const ax = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
        if ((ax.elements?.length ?? 0) >= 5) throw new Error(`visual 场景 AX 元素应 <5，实际 ${ax.elements?.length}`);
        const cap = await helper.call('capture', {
          mode: 'window', windowId: fx.windowId, compositeWindow: false,
          includeOcr: true, outputPath: path.join(tmpDir, 'ocr-visual.png'), includeBase64: false,
        });
        const tokens = cap.ocrElements ?? [];
        const joined = tokens.map(t => t.text).join(' ');
        if (!/CLICK-TARGET/i.test(joined)) throw new Error(`OCR 未识别 CLICK-TARGET：${joined}`);
        if (!/视觉验证|ALPHA-7391/i.test(joined)) throw new Error(`OCR 未识别中文/参照文本：${joined}`);
        const target = tokens.find(t => /CLICK-TARGET/i.test(t.text));
        await ensureFocused(helper, fx);
        await helper.call('perform_action', { action: 'click', x: target.center.x, y: target.center.y });
        const state = await fx.waitForState({ ocrClickCount: 1 });
        return {
          detail: `AX=${ax.elements?.length ?? 0} OCR=${tokens.length} clickCenter=(${target.center.x},${target.center.y}) ocrClickCount=${state.ocrClickCount}`,
          evidence: {
            a11yElementCount: ax.elements?.length ?? 0,
            ocrTokenCount: tokens.length,
            targetText: target.text,
            targetCenter: target.center,
            stateAfter: { ocrClickCount: state.ocrClickCount, clickCount: state.clickCount },
          },
        };
      });

      await check('cgevent_input', 'CGEvent 键盘/鼠标：click、type_text、hotkey、scroll', async () => {
        const fx = await openWorkspace();
        await ensureFocused(helper, fx);
        const ax = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
        const counter = findElement(ax.elements, el => el.role === 'button' && elementLabel(el).includes('Increment Counter'));
        const field = findElement(ax.elements, el => el.role === 'text_field' && elementLabel(el).includes('Ticket Title') && !el.sensitive);

        const before = await fx.readState();
        await helper.call('perform_action', { action: 'click', x: counter.center.x, y: counter.center.y });
        const afterClick = await fx.waitForState({ clickCount: before.clickCount + 1 });

        await helper.call('perform_action', { action: 'ax_set_value', windowId: fx.windowId, elementId: field.id, text: '' });
        await fx.waitForState({ title: '' });
        await helper.call('perform_action', { action: 'click', x: field.center.x, y: field.center.y });
        await sleep(120);
        await helper.call('perform_action', { action: 'type_text', text: '你好 TypeText-42' });
        const afterType = await fx.waitForState({ title: '你好 TypeText-42' });

        const beforeHotkey = await fx.readState();
        await helper.call('perform_action', { action: 'hotkey', keys: ['cmd', 'k'] });
        const afterHotkey = await fx.waitForState({ commandCount: beforeHotkey.commandCount + 1, lastCommand: 'menu_run_command' });

        const list = await helper.call('list_windows');
        const win = list.windows.find(w => w.windowId === fx.windowId);
        const notesPoint = { x: win.bounds.x + Math.min(240, win.bounds.width / 2), y: win.bounds.y + Math.min(260, win.bounds.height / 2) };
        await helper.call('perform_action', { action: 'click', x: notesPoint.x, y: notesPoint.y });
        await fx.waitForState({ notesFocused: true });
        await helper.call('perform_action', { action: 'scroll', x: notesPoint.x, y: notesPoint.y, deltaY: 320 });
        const afterScroll = await fx.waitForState(state => Number(state.scrollY) > 0);
        findings.push({
          id: 'scroll_sign_convention',
          detail: `macOS helper scroll 传 deltaY=320 时滚动内容下移（scrollY=${afterScroll.scrollY}）；与 Windows 正向下约定相反，调用方需按平台适配（记录，不改契约）。`,
        });

        return {
          detail: `clickCount=${afterClick.clickCount} type_text="${afterType.title}" commandCount=${afterHotkey.commandCount} scrollY=${afterScroll.scrollY}`,
          evidence: {
            clickCount: afterClick.clickCount,
            typedTitle: afterType.title,
            commandCount: afterHotkey.commandCount,
            lastCommand: afterHotkey.lastCommand,
            scrollY: afterScroll.scrollY,
            scrollEventsObserved: afterScroll.scrollEventCount,
          },
        };
      });

      await check('wait_for_settle', 'wait_for_settle 视觉稳定等待（只读观测）', async () => {
        const fx = await openWorkspace();
        const started = performance.now();
        const result = await helper.call('perform_action', { action: 'wait_for_settle', windowId: fx.windowId, durationMs: 4000 });
        const elapsedMs = Math.round(performance.now() - started);
        const note = result.note ?? '';
        if (!/settled=true/.test(note)) throw new Error(`wait_for_settle 未稳定：${note}`);
        return { detail: note, evidence: { elapsedMs, note } };
      });

      await check('clipboard_consistency', 'type_text 前后用户剪贴板一致性（文本 / 非文本）', async () => {
        const fx = await openWorkspace();
        await ensureFocused(helper, fx);
        const ax = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
        const field = findElement(ax.elements, el => el.role === 'text_field' && elementLabel(el).includes('Ticket Title') && !el.sensitive);
        await helper.call('perform_action', { action: 'ax_set_value', windowId: fx.windowId, elementId: field.id, text: '' });
        await fx.waitForState({ title: '' });
        await helper.call('perform_action', { action: 'click', x: field.center.x, y: field.center.y });
        await sleep(120);

        await setClipboardText(fixtureBinaryPath, 'SMOKE-USER-CLIP-文本-7311');
        const textBeforePath = path.join(tmpDir, 'clip-text-before.json');
        const textAfterPath = path.join(tmpDir, 'clip-text-after.json');
        const textBefore = await dumpClipboard(fixtureBinaryPath, textBeforePath);
        await helper.call('perform_action', { action: 'type_text', text: 'ClippedTypeText' });
        await fx.waitForState({ title: 'ClippedTypeText' });
        const textAfter = await dumpClipboard(fixtureBinaryPath, textAfterPath);
        const textPreserved = clipboardSnapshotsEqual(textBefore, textAfter);

        await setClipboardImage(fixtureBinaryPath);
        const imgBeforePath = path.join(tmpDir, 'clip-img-before.json');
        const imgAfterPath = path.join(tmpDir, 'clip-img-after.json');
        const imgBefore = await dumpClipboard(fixtureBinaryPath, imgBeforePath);
        await helper.call('perform_action', { action: 'type_text', text: 'SecondTypeText' });
        await fx.waitForState(state => String(state.title).includes('SecondTypeText'));
        const imgAfter = await dumpClipboard(fixtureBinaryPath, imgAfterPath);
        const nonTextPreserved = clipboardSnapshotsEqual(imgBefore, imgAfter);

        if (!textPreserved) throw new Error('文本剪贴板在 type_text 后未恢复');
        if (!nonTextPreserved) {
          findings.push({
            id: 'clipboard_notext_lost',
            detail: `type_text 仅通过 pbpaste/pbcopy 备份纯文本；非文本剪贴板（${imgBefore.types.join(',')}）在 type_text 后被覆盖为空白文本剪贴板（${imgAfter.types.join(',')}）。基线已记录，属第 4 批修复范围。`,
          });
        }
        return {
          status: nonTextPreserved ? 'pass' : 'known-gap',
          detail: `textPreserved=${textPreserved} nonTextPreserved=${nonTextPreserved}`,
          evidence: {
            textPreserved,
            textTypesBefore: textBefore.types,
            textTypesAfter: textAfter.types,
            nonTextPreserved,
            nonTextTypesBefore: imgBefore.types,
            nonTextTypesAfter: imgAfter.types,
            fieldAfterType: (await fx.readState()).title,
          },
        };
      });

      await check('sensitive_guard', '敏感窗口（is_sensitive_window）与敏感 AX 元素拦截', async () => {
        const fx = track(await launchMacosFixture(helper, { scene: 'sensitive', label: 'sensitive', workDir: tmpDir }));
        const list = await helper.call('list_windows');
        const win = list.windows.find(w => w.windowId === fx.windowId);
        if (!win) throw new Error('敏感夹具窗口不在 list_windows');
        if (win.sensitive !== true) throw new Error(`标题含 Password 的窗口未被标记 sensitive：${win.title}`);
        const verdict = checkSensitiveWindow(list, { targetWindowId: fx.windowId });
        if (verdict.ok !== false || verdict.code !== 'SENSITIVE_WINDOW_BLOCKED') {
          throw new Error(`server 敏感窗口守卫未拦截真实快照：${JSON.stringify(verdict)}`);
        }
        const ax = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
        const secure = ax.elements.find(el => el.sensitive === true);
        if (!secure) throw new Error('AX 树未标记 AXSecureTextField 敏感元素');
        if (secure.value !== undefined) throw new Error('敏感元素 value 未脱敏');
        let helperCode = null;
        try {
          await helper.call('perform_action', { action: 'ax_set_value', windowId: fx.windowId, elementId: secure.id, text: 'blocked-attempt' });
        } catch (error) {
          helperCode = error?.code ?? null;
        }
        if (helperCode !== 'SENSITIVE_ELEMENT_BLOCKED') {
          throw new Error(`helper 未拦截敏感元素：期望 SENSITIVE_ELEMENT_BLOCKED，实际 ${helperCode}`);
        }
        unverified.push({
          id: 'sensitive_app_name_list',
          reason: '按应用名匹配的敏感名单（SecurityAgent / Keychain Access / CoreServicesUIAgent / LocalAuthenticationUI）不启动外部真实系统应用，仅由 Rust 单测覆盖；真机验证的是标题关键词路径与 AXSecureTextField。',
        });
        return {
          detail: `window.sensitive=true guard=${verdict.code} AX敏感元素拦截=${helperCode}`,
          evidence: {
            windowSensitive: win.sensitive,
            guardCode: verdict.code,
            guardMessage: verdict.message,
            secureElementId: secure.id,
            secureRole: secure.role,
            secureSubrole: secure.subrole,
            helperBlockCode: helperCode,
          },
        };
      });

      await check('background_zero_interference', '后台零干扰：前台焦点不变、剪贴板不变、后台 AX 动作生效', async () => {
        const target = track(await launchMacosFixture(helper, { scene: 'workspace', title: 'AAP Background Target', label: 'bg-target', workDir: tmpDir }));
        const distractor = track(await launchMacosFixture(helper, { scene: 'visual', title: 'AAP Background Distractor', label: 'bg-distractor', workDir: tmpDir }));
        const focusStart = await ensureFocused(helper, distractor);
        const clipDir = path.join(tmpDir, 'bg-clip');
        await mkdir(clipDir, { recursive: true });
        const clipBeforePath = path.join(clipDir, 'before.json');
        const clipAfterPath = path.join(clipDir, 'after.json');
        await dumpClipboard(fixtureBinaryPath, clipBeforePath);
        const clipBefore = JSON.parse(await readFile(clipBeforePath, 'utf8'));
        const distractorBefore = await distractor.readState();

        const ax = await helper.call('accessibility_tree', { windowId: target.windowId, maxDepth: 12, maxNodes: 150 });
        const titleEl = findElement(ax.elements, el => el.role === 'text_field' && elementLabel(el).includes('Ticket Title') && !el.sensitive);
        const checkboxEl = findElement(ax.elements, el => el.role === 'check_box' && elementLabel(el).includes('Urgent'));
        const submitEl = findElement(ax.elements, el => el.role === 'button' && elementLabel(el).includes('Submit Ticket'));

        const trials = 3;
        const results = [];
        for (let i = 0; i < trials; i += 1) {
          const focusBefore = (await helper.call('list_windows')).focusedWindowId;
          const value = `ZERO-${i + 1}`;
          await helper.call('perform_action', { action: 'ax_set_value', windowId: target.windowId, elementId: titleEl.id, text: value });
          await target.waitForState({ title: value });
          const urgentBefore = (await target.readState()).urgent;
          await helper.call('perform_action', { action: 'ax_press', windowId: target.windowId, elementId: checkboxEl.id });
          await target.waitForState({ urgent: !urgentBefore });
          await helper.call('perform_action', { action: 'ax_press', windowId: target.windowId, elementId: submitEl.id });
          const targetState = await target.waitForState({ submitted: true, submittedTitle: value });
          const focusAfter = (await helper.call('list_windows')).focusedWindowId;
          await dumpClipboard(fixtureBinaryPath, clipAfterPath);
          const clipAfter = JSON.parse(await readFile(clipAfterPath, 'utf8'));
          const dState = await distractor.readState();
          results.push({
            trial: i + 1,
            focusBefore,
            focusAfter,
            focusUnchanged: focusBefore === focusAfter && focusAfter === distractor.windowId,
            clipboardUnchanged: clipboardSnapshotsEqual(clipBefore, clipAfter),
            targetApplied: targetState.title === value && targetState.submittedTitle === value,
            distractorClickCount: dState.clickCount,
            distractorOcrClickCount: dState.ocrClickCount,
          });
        }
        const distractorAfter = await distractor.readState();
        const focusUnchanged = results.filter(r => r.focusUnchanged).length;
        const clipboardUnchanged = results.filter(r => r.clipboardUnchanged).length;
        const targetApplied = results.filter(r => r.targetApplied).length;
        const sideEffects = (distractorAfter.clickCount - distractorBefore.clickCount)
          + (distractorAfter.ocrClickCount - distractorBefore.ocrClickCount);
        if (focusUnchanged !== trials || clipboardUnchanged !== trials || targetApplied !== trials || sideEffects !== 0) {
          throw new Error(`后台零干扰未满足：focus=${focusUnchanged}/${trials} clipboard=${clipboardUnchanged}/${trials} applied=${targetApplied}/${trials} foregroundSideEffects=${sideEffects}`);
        }
        unverified.push({
          id: 'background_cgevent_interception',
          reason: '未安装系统级 CGEventPost 拦截探针；零 CGEventPost 由前台焦点/剪贴板/前景夹具状态无副作用推断，叠加 helper 源码静态边界与离线单测覆盖。',
        });
        unverified.push({
          id: 'desktop_task_background_vlm',
          reason: '本机未配置 L2 VLM 网关；desktop_task background:true 的策略拒绝由离线单测覆盖，真机验证覆盖 helper 级后台 AX 动作零干扰。',
        });
        return {
          detail: `trials=${trials} focusUnchanged=${focusUnchanged}/${trials} clipboardUnchanged=${clipboardUnchanged}/${trials} backgroundApplied=${targetApplied}/${trials} foregroundSideEffects=${sideEffects}`,
          evidence: {
            trials,
            focusUnchanged,
            clipboardUnchanged,
            targetApplied,
            foregroundSideEffects: sideEffects,
            backgroundTrialResults: results,
            focusUnchangedRate: focusUnchanged / trials,
          },
        };
      });
    } else {
      report.permissionBlocked = true;
    }

    return report;
  } finally {
    for (const cleanup of activeCleanups.splice(0).reverse()) {
      await cleanup().catch(() => {});
    }
    await helper?.close().catch(() => {});
    if (clipboardBackupReady && fixtureBinaryPath) {
      await restoreClipboard(fixtureBinaryPath, clipboardBackup).catch(() => {});
    }
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function renderSummary(report) {
  const lines = [];
  lines.push(`AAP macOS Computer Use 真机 Smoke · ${report.generatedAt} · ${report.platform}/${report.arch} · node ${report.node}`);
  if (report.permissions) {
    lines.push(`TCC: accessibilityTrusted=${report.permissions.accessibilityTrusted} screenRecordingGranted=${report.permissions.screenRecordingGranted}`);
  }
  for (const c of report.checks) {
    lines.push(`[${c.status.toUpperCase().padEnd(9)}] ${c.id} · ${c.detail}${c.durationMs ? ` (${c.durationMs}ms)` : ''}`);
  }
  if (report.findings.length) {
    lines.push('Findings:');
    for (const f of report.findings) lines.push(`- ${f.id}: ${f.detail}`);
  }
  if (report.unverified.length) {
    lines.push('Unverified:');
    for (const u of report.unverified) lines.push(`- ${u.id}: ${u.reason}`);
  }
  const counts = report.checks.reduce((acc, c) => ({ ...acc, [c.status]: (acc[c.status] ?? 0) + 1 }), {});
  lines.push(`Summary: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  return lines.join('\n');
}

export function smokeExitCode(report) {
  if (report.checks.some(c => c.status === 'fail')) return 1;
  if (report.checks.some(c => c.status === 'skip') || report.permissionBlocked) return 2;
  return 0;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname;
if (isCli) {
  const args = process.argv.slice(2);
  const jsonIdx = args.indexOf('--json');
  const jsonPath = jsonIdx >= 0 ? args[jsonIdx + 1] : null;
  let report;
  try {
    report = await runSmoke();
  } catch (error) {
    console.error(`Smoke 初始化失败：${error?.message || error}`);
    process.exit(1);
  }
  console.log(renderSummary(report));
  if (jsonPath) {
    await writeFile(jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`JSON: ${jsonPath}`);
  }
  process.exitCode = smokeExitCode(report);
}
