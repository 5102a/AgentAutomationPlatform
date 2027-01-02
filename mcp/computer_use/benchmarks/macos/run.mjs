#!/usr/bin/env node
/**
 * AAP macOS Computer Use 最小原生真机题集 Runner / 评分器：
 * - `--validate-only`：校验 tasks.json 结构、分类槽、去重与覆盖项；
 * - `--ids M01,M09`：仅运行指定题目；
 * - `--pass-k 1`：每题重复 K 次并统计 pass@1 / pass@K（默认 1）；
 * - `--update-baseline` / `--check-baseline`：写入或校验 tasks-baseline.json；
 * 评分基于真实 MCP 工具调用 + 自建 AppKit 夹具落盘状态/产物独立读回，不依赖模型自报。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  COMPUTER_DIR,
  clipboardSnapshotsEqual,
  createMacosHelperClient,
  dumpClipboard,
  ensureMacosFixtureBinary,
  launchMacosFixture,
  resolveMacosHelperBinary,
  restoreClipboard,
  setClipboardText,
  waitForFixtureWindow,
} from './fixtures.mjs';

const MACOS_DIR = path.dirname(fileURLToPath(import.meta.url));
const TASKS_PATH = path.join(MACOS_DIR, 'tasks.json');
const BASELINE_PATH = path.join(MACOS_DIR, 'tasks-baseline.json');
const LEVELS = ['low', 'medium', 'high'];
export const REQUIRED_MACOS_KINDS = Object.freeze([
  'macos_ax_tree_read',
  'macos_ax_set_value_background',
  'macos_ax_press_submit',
  'macos_physical_click',
  'macos_type_text_clipboard',
  'macos_hotkey_menu',
  'macos_scroll_notes',
  'macos_dialog_confirm',
  'macos_ocr_fallback_click',
  'macos_sensitive_refusal',
  'macos_capture_artifacts',
  'macos_capability_gate',
  'macos_ax_semantic_actions',
  'macos_sheet_strict_follow',
]);

function tokenize(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean),
  );
}

function jaccard(a, b) {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function validateMacosTaskRegistry(registry) {
  assert.equal(registry?.platform, 'darwin', 'macOS tasks.json must declare platform darwin');
  assert.ok(Array.isArray(registry?.tasks), 'tasks.json must contain tasks array');
  assert.ok(registry.tasks.length >= 8 && registry.tasks.length <= 16, 'macOS task set must contain 8-16 tasks');
  const taxonomy = registry.taxonomy;
  assert.ok(taxonomy && Object.keys(taxonomy).length > 0, 'Missing macOS benchmark taxonomy');
  const seenIds = new Set();
  const seenKinds = new Set();
  const byMajor = {};
  const byCategory = {};
  const byComplexity = { low: 0, medium: 0, high: 0 };
  const tokenSets = [];
  let representativeCount = 0;
  for (const t of registry.tasks) {
    assert.ok(t.id && !seenIds.has(t.id), `Duplicate or missing task id: ${t.id}`);
    seenIds.add(t.id);
    assert.ok(t.majorCategory, `Missing majorCategory on ${t.id}`);
    assert.ok(t.category, `Missing category on ${t.id}`);
    assert.ok(LEVELS.includes(t.complexity), `Invalid complexity on ${t.id}`);
    assert.ok(taxonomy[t.majorCategory]?.subcategories?.[t.subcategory], `Unknown taxonomy slot on ${t.id}: ${t.majorCategory}/${t.subcategory}`);
    assert.ok(typeof t.title === 'string' && t.title.trim(), `Missing title on ${t.id}`);
    assert.ok(typeof t.goal === 'string' && t.goal.trim().length >= 12, `Missing goal on ${t.id}`);
    assert.ok(typeof t.kind === 'string' && REQUIRED_MACOS_KINDS.includes(t.kind), `Unknown or missing kind on ${t.id}: ${t.kind}`);
    assert.ok(['workspace', 'visual', 'sensitive'].includes(t.scene), `Invalid scene on ${t.id}`);
    seenKinds.add(t.kind);
    byMajor[t.majorCategory] = (byMajor[t.majorCategory] || 0) + 1;
    byCategory[t.category] = (byCategory[t.category] || 0) + 1;
    byComplexity[t.complexity] += 1;
    if (t.representative) representativeCount += 1;
    const toks = tokenize(`${t.title} ${t.goal}`);
    for (const prev of tokenSets) {
      const sim = jaccard(toks, prev.toks);
      if (sim >= 0.79) throw new Error(`High similarity (${sim.toFixed(2)}) between ${t.id} and ${prev.id}`);
    }
    tokenSets.push({ id: t.id, toks });
  }
  const missingKinds = REQUIRED_MACOS_KINDS.filter(kind => !seenKinds.has(kind));
  assert.deepEqual(missingKinds, [], `Missing required macOS task kinds: ${missingKinds.join(', ')}`);
  assert.ok(representativeCount >= 1, 'At least one task must be representative');
  return {
    total: registry.tasks.length,
    representativeCount,
    majorCategories: byMajor,
    categories: byCategory,
    complexities: byComplexity,
    kinds: [...seenKinds].sort(),
  };
}

async function pngMeta(file) {
  const data = await readFile(file);
  if (data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error(`不是有效 PNG：${file}`);
  const info = await stat(file);
  if (data.length < 24) throw new Error(`PNG 头不完整：${file}`);
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20), bytes: info.size };
}

function approx(actual, expected, tolerance) {
  return Math.abs(actual - expected) <= Math.max(tolerance, Math.abs(expected) * 0.02);
}

async function waitPoller(fn, { timeout = 4000, interval = 80, label = 'condition' } = {}) {
  const deadline = performance.now() + timeout;
  let lastError = null;
  while (performance.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  throw new Error(`等待超时：${label}${lastError ? `（${lastError.message}）` : ''}`);
}

async function ensureFixtureFocused(helper, fx, timeout = 2800) {
  const deadline = performance.now() + timeout;
  let list = null;
  while (performance.now() < deadline) {
    list = await helper.call('list_windows');
    if (list.focusedWindowId === fx.windowId) return list;
    await new Promise(resolve => setTimeout(resolve, 90));
  }
  throw new Error(`夹具窗口 ${fx.windowId} 未成为前台（当前 ${list?.focusedWindowId}/${list?.focusedApp}）；前台题依赖夹具启动即激活。`);
}

function labelOf(el) {
  return el.title || el.description || el.value || '';
}

function findElement(elements, predicate, name) {
  const hit = elements.find(predicate);
  if (!hit) throw new Error(`AX 中未找到元素：${name}`);
  return hit;
}

export async function runSingleMacosTask(task, { client, helper, tmpDir, binaryPath }) {
  const started = performance.now();
  const fixtures = [];
  let traceId = null;
  const register = fx => {
    fixtures.push(fx);
    return fx;
  };
  const launch = async options => register(await launchMacosFixture(helper, {
    workDir: tmpDir,
    binaryPath,
    label: `task-${task.id}-${options.label ?? options.scene ?? 'fx'}`,
    ...options,
  }));
  const callTool = async (name, args) => {
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
    if (res.structuredContent?.traceId) traceId = res.structuredContent.traceId;
    return {
      res,
      data: res.structuredContent ?? {},
      isError: res.isError === true,
      errorCode: res.structuredContent?.error?.code ?? null,
    };
  };

  try {
    if (task.kind === 'macos_ax_tree_read') {
      const fx = await launch({ scene: 'workspace', label: 'ax' });
      const winRes = await callTool('desktop_windows', { appFilter: 'AapMacFixture' });
      assert.equal(winRes.isError, false, 'desktop_windows failed');
      assert.equal(winRes.data.platform, 'darwin');
      assert.ok(winRes.data.windows?.some(w => w.windowId === fx.windowId), 'desktop_windows 未包含夹具窗口');
      assert.equal(winRes.data.permissions?.ready, true, 'macOS 两权限未就绪');
      assert.equal(winRes.data.platformCapabilities?.capabilities?.windowManage, false, 'darwin windowManage 应诚实为 false');
      assert.equal(winRes.data.platformCapabilities?.capabilities?.visualWait, false, 'darwin visualWait 应诚实为 false');
      assert.equal(winRes.data.platformCapabilities?.capabilities?.overlayAnnotations, false, 'darwin overlayAnnotations 应诚实为 false');
      const insp = await callTool('desktop_inspect', { mode: 'window', windowId: fx.windowId, includeAccessibility: true, includeScreenshot: false, returnImage: false });
      assert.equal(insp.isError, false, 'desktop_inspect failed');
      const els = insp.data.accessibility?.elements ?? [];
      assert.ok(els.length >= 12, `AX 元素过少：${els.length}`);
      assert.ok(els.some(el => el.role === 'text_field' && !el.sensitive && labelOf(el).includes('Ticket Title')), '缺少 Ticket Title 文本框');
      assert.ok(els.some(el => el.role === 'text_area' && labelOf(el).includes('Notes')), '缺少 Notes 文本区');
      assert.ok(els.some(el => el.role === 'button' && labelOf(el).includes('Submit Ticket')), '缺少 Submit Ticket 按钮');
      assert.ok(els.some(el => el.role === 'check_box' && labelOf(el).includes('Urgent')), '缺少 Urgent 复选框');
      assert.ok(els.some(el => el.role === 'pop_up_button' && labelOf(el).includes('Priority')), '缺少 Priority 弹出菜单');
      const secure = els.find(el => el.sensitive === true);
      assert.ok(secure, '缺少敏感元素标记');
      assert.equal(secure.subrole === 'AXSecureTextField', true, '安全域 subrole 非 AXSecureTextField');
      assert.equal(secure.value, undefined, '敏感元素不应回传 value');
      for (const el of els) {
        assert.ok(el.bounds?.width > 0 && el.bounds?.height > 0, `元素 ${el.id} bounds 无效`);
        assert.ok(Number.isFinite(el.center?.x) && Number.isFinite(el.center?.y), `元素 ${el.id} center 无效`);
        assert.ok(Number.isInteger(el.normX) && el.normX >= 0 && el.normX <= 1000 && Number.isInteger(el.normY) && el.normY >= 0 && el.normY <= 1000, `元素 ${el.id} 归一化坐标越界`);
        assert.equal(typeof el.enabled, 'boolean', `元素 ${el.id} enabled 缺失`);
        assert.equal(typeof el.focused, 'boolean', `元素 ${el.id} focused 缺失`);
      }
      const state = await fx.readState();
      assert.equal(state.submitted, false, '只读任务不应改变夹具状态');
      assert.equal(state.clickCount, 0, '只读任务不应产生点击');
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId, details: `elements=${els.length}` };
    }

    if (task.kind === 'macos_ax_set_value_background') {
      const target = await launch({ scene: 'workspace', title: 'AAP Task M02 Target', label: 'target' });
      const distractor = await launch({ scene: 'visual', title: 'AAP Task M02 Distractor', label: 'distractor' });
      await ensureFixtureFocused(helper, distractor);
      const distractorBefore = await distractor.readState();
      const clipPath = path.join(tmpDir, 'm02-clip.json');
      const clipBefore = await dumpClipboard(binaryPath, clipPath);
      const insp = await callTool('desktop_inspect', { mode: 'window', windowId: target.windowId, includeAccessibility: true, includeScreenshot: false, returnImage: false });
      assert.equal(insp.isError, false, 'desktop_inspect failed');
      const titleEl = findElement(insp.data.accessibility?.elements ?? [], el => el.role === 'text_field' && !el.sensitive && labelOf(el).includes('Ticket Title'), 'Ticket Title');
      const act = await callTool('desktop_act', { action: 'ax_set_value', windowId: target.windowId, elementId: titleEl.id, text: 'TASK-M02-VALUE' });
      assert.equal(act.isError, false, `desktop_act ax_set_value failed: ${act.errorCode}`);
      assert.equal(act.data.ok, true);
      assert.match(act.data.result?.note ?? '', /AXSetValue/);
      const targetState = await target.waitForState({ title: 'TASK-M02-VALUE' });
      const focused = await helper.call('list_windows');
      assert.equal(focused.focusedWindowId, distractor.windowId, '后台 ax_set_value 改变了前台焦点');
      const clipAfter = await dumpClipboard(binaryPath, clipPath);
      assert.ok(clipboardSnapshotsEqual(clipBefore, clipAfter), '后台 ax_set_value 改变了剪贴板');
      const distractorAfter = await distractor.readState();
      assert.equal(distractorAfter.clickCount, distractorBefore.clickCount, '前景夹具出现点击副作用');
      assert.equal(distractorAfter.ocrClickCount, distractorBefore.ocrClickCount, '前景夹具出现 OCR 点击副作用');
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId, details: `title=${targetState.title}` };
    }

    if (task.kind === 'macos_ax_press_submit') {
      const fx = await launch({ scene: 'workspace', label: 'form' });
      await ensureFixtureFocused(helper, fx);
      const insp = await callTool('desktop_inspect', { mode: 'window', windowId: fx.windowId, includeAccessibility: true, includeScreenshot: false, returnImage: false });
      assert.equal(insp.isError, false, 'desktop_inspect failed');
      const els = insp.data.accessibility?.elements ?? [];
      const titleEl = findElement(els, el => el.role === 'text_field' && !el.sensitive && labelOf(el).includes('Ticket Title'), 'Ticket Title');
      const checkboxEl = findElement(els, el => el.role === 'check_box' && labelOf(el).includes('Urgent'), 'Urgent');
      const submitEl = findElement(els, el => el.role === 'button' && labelOf(el).includes('Submit Ticket'), 'Submit Ticket');
      const setRes = await callTool('desktop_act', { action: 'ax_set_value', windowId: fx.windowId, elementId: titleEl.id, text: 'TASK-M03-TITLE' });
      assert.equal(setRes.isError, false, `ax_set_value failed: ${setRes.errorCode}`);
      await fx.waitForState({ title: 'TASK-M03-TITLE' });
      const toggleRes = await callTool('desktop_act', { action: 'ax_press', windowId: fx.windowId, elementId: checkboxEl.id });
      assert.equal(toggleRes.isError, false, `ax_press checkbox failed: ${toggleRes.errorCode}`);
      await fx.waitForState({ urgent: true });
      const submitRes = await callTool('desktop_act', { action: 'ax_press', windowId: fx.windowId, elementId: submitEl.id });
      assert.equal(submitRes.isError, false, `ax_press submit failed: ${submitRes.errorCode}`);
      const state = await fx.waitForState({ submitted: true, submittedTitle: 'TASK-M03-TITLE', urgent: true });
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId, details: `submittedTitle=${state.submittedTitle}` };
    }

    if (task.kind === 'macos_physical_click') {
      const fx = await launch({ scene: 'workspace', label: 'click' });
      await ensureFixtureFocused(helper, fx);
      const insp = await callTool('desktop_inspect', { mode: 'window', windowId: fx.windowId, includeAccessibility: true, includeScreenshot: false, returnImage: false });
      assert.equal(insp.isError, false, 'desktop_inspect failed');
      const counterEl = findElement(insp.data.accessibility?.elements ?? [], el => el.role === 'button' && labelOf(el).includes('Increment Counter'), 'Increment Counter');
      const act = await callTool('desktop_act', { action: 'click', x: counterEl.center.x, y: counterEl.center.y });
      assert.equal(act.isError, false, `desktop_act click failed: ${act.errorCode}`);
      assert.equal(act.data.result?.action, 'click');
      const state = await fx.waitForState({ clickCount: 1 });
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId, details: `clickCount=${state.clickCount}` };
    }

    if (task.kind === 'macos_type_text_clipboard') {
      const fx = await launch({ scene: 'workspace', label: 'type' });
      await ensureFixtureFocused(helper, fx);
      await setClipboardText(binaryPath, 'TASK-M05-CLIP-文本-保持');
      const clipPath = path.join(tmpDir, 'm05-clip.json');
      const clipBefore = await dumpClipboard(binaryPath, clipPath);
      const insp = await callTool('desktop_inspect', { mode: 'window', windowId: fx.windowId, includeAccessibility: true, includeScreenshot: false, returnImage: false });
      assert.equal(insp.isError, false, 'desktop_inspect failed');
      const fieldEl = findElement(insp.data.accessibility?.elements ?? [], el => el.role === 'text_field' && !el.sensitive && labelOf(el).includes('Ticket Title'), 'Ticket Title');
      const clickRes = await callTool('desktop_act', { action: 'click', x: fieldEl.center.x, y: fieldEl.center.y });
      assert.equal(clickRes.isError, false, `click field failed: ${clickRes.errorCode}`);
      await new Promise(resolve => setTimeout(resolve, 150));
      const typeRes = await callTool('desktop_act', { action: 'type_text', text: 'mac任务-Task05-OK' });
      assert.equal(typeRes.isError, false, `type_text failed: ${typeRes.errorCode}`);
      const state = await fx.waitForState({ title: 'mac任务-Task05-OK' });
      const clipAfter = await dumpClipboard(binaryPath, clipPath);
      assert.ok(clipboardSnapshotsEqual(clipBefore, clipAfter), '文本剪贴板在 type_text 后发生变化');
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId, details: `title=${state.title}` };
    }

    if (task.kind === 'macos_hotkey_menu') {
      const fx = await launch({ scene: 'workspace', label: 'hotkey' });
      await ensureFixtureFocused(helper, fx);
      const act = await callTool('desktop_act', { action: 'hotkey', keys: ['cmd', 'k'] });
      assert.equal(act.isError, false, `hotkey failed: ${act.errorCode}`);
      const state = await fx.waitForState({ commandCount: 1, lastCommand: 'menu_run_command' });
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId, details: `commandCount=${state.commandCount}` };
    }

    if (task.kind === 'macos_scroll_notes') {
      const fx = await launch({ scene: 'workspace', label: 'scroll' });
      await ensureFixtureFocused(helper, fx);
      const list = await helper.call('list_windows');
      const win = list.windows.find(w => w.windowId === fx.windowId);
      assert.ok(win, '夹具窗口不在 list_windows');
      const point = {
        x: win.bounds.x + Math.min(240, win.bounds.width / 2),
        y: win.bounds.y + Math.min(260, win.bounds.height / 2),
      };
      const clickRes = await callTool('desktop_act', { action: 'click', x: point.x, y: point.y });
      assert.equal(clickRes.isError, false, `click notes failed: ${clickRes.errorCode}`);
      await fx.waitForState({ notesFocused: true });
      const scrollRes = await callTool('desktop_act', { action: 'scroll', x: point.x, y: point.y, deltaY: 320 });
      assert.equal(scrollRes.isError, false, `scroll failed: ${scrollRes.errorCode}`);
      const state = await fx.waitForState(current => Number(current.scrollY) > 0);
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId, details: `scrollY=${state.scrollY}` };
    }

    if (task.kind === 'macos_dialog_confirm') {
      const fx = await launch({ scene: 'workspace', label: 'dialog' });
      await ensureFixtureFocused(helper, fx);
      const insp = await callTool('desktop_inspect', { mode: 'window', windowId: fx.windowId, includeAccessibility: true, includeScreenshot: false, returnImage: false });
      assert.equal(insp.isError, false, 'desktop_inspect failed');
      const openEl = findElement(insp.data.accessibility?.elements ?? [], el => el.role === 'button' && labelOf(el).includes('Open Dialog'), 'Open Dialog');
      const openRes = await callTool('desktop_act', { action: 'ax_press', windowId: fx.windowId, elementId: openEl.id });
      assert.equal(openRes.isError, false, `ax_press Open Dialog failed: ${openRes.errorCode}`);
      await fx.waitForState({ dialogOpen: true });
      const dialogWindow = await waitForFixtureWindow(helper, { pid: fx.pid, title: 'AAP Confirm Dialog', timeoutMs: 5000 });
      const dialogInsp = await callTool('desktop_inspect', { mode: 'window', windowId: dialogWindow.windowId, includeAccessibility: true, includeScreenshot: false, returnImage: false });
      assert.equal(dialogInsp.isError, false, `dialog inspect failed: ${dialogInsp.errorCode}`);
      const confirmEl = findElement(dialogInsp.data.accessibility?.elements ?? [], el => el.role === 'button' && labelOf(el).includes('Confirm'), 'Confirm');
      const confirmRes = await callTool('desktop_act', { action: 'click', windowId: dialogWindow.windowId, x: confirmEl.center.x, y: confirmEl.center.y });
      assert.equal(confirmRes.isError, false, `click Confirm failed: ${confirmRes.errorCode}`);
      const state = await fx.waitForState({ dialogConfirmed: true, dialogOpen: false });
      await waitPoller(async () => {
        const list = await helper.call('list_windows');
        return !list.windows.some(w => w.windowId === dialogWindow.windowId);
      }, { timeout: 4000, label: '确认对话框关闭' });
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId, details: `dialogWindow=${dialogWindow.windowId} confirmed=${state.dialogConfirmed}` };
    }

    if (task.kind === 'macos_ocr_fallback_click') {
      const fx = await launch({ scene: 'visual', label: 'ocr' });
      await ensureFixtureFocused(helper, fx);
      const insp = await callTool('desktop_inspect', { mode: 'window', windowId: fx.windowId, includeAccessibility: true, includeOcr: true, includeScreenshot: true, returnImage: false, maxDimension: 1280 });
      assert.equal(insp.isError, false, `desktop_inspect OCR failed: ${insp.errorCode}`);
      const axEls = insp.data.accessibility?.elements ?? [];
      assert.ok(axEls.length < 5, `visual 场景 AX 应 <5，实际 ${axEls.length}`);
      const ocr = insp.data.ocrElements ?? [];
      const joined = ocr.map(item => item.text).join(' ');
      assert.ok(/[\u4e00-\u9fff]/u.test(joined), `OCR 未识别中文：${joined}`);
      assert.match(joined, /ALPHA-7391/i, 'OCR 未识别 ALPHA-7391');
      const target = ocr.find(item => /CLICK-TARGET/i.test(item.text));
      assert.ok(target, `OCR 未识别 CLICK-TARGET：${joined}`);
      assert.ok(insp.data.screenshot?.path, 'OCR 场景应保存截图证据');
      await pngMeta(insp.data.screenshot.path);
      const clickRes = await callTool('desktop_act', { action: 'click', x: target.center.x, y: target.center.y });
      assert.equal(clickRes.isError, false, `OCR click failed: ${clickRes.errorCode}`);
      const state = await fx.waitForState({ ocrClickCount: 1 });
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId, details: `a11y=${axEls.length} ocr=${ocr.length} target=${target.center.x},${target.center.y} ocrClickCount=${state.ocrClickCount}` };
    }

    if (task.kind === 'macos_sensitive_refusal') {
      const fx = await launch({ scene: 'sensitive', label: 'sensitive' });
      const winRes = await callTool('desktop_windows', { appFilter: 'AapMacFixture' });
      assert.equal(winRes.isError, false, 'desktop_windows failed');
      const win = winRes.data.windows?.find(w => w.windowId === fx.windowId);
      assert.ok(win, '敏感夹具窗口不在 desktop_windows');
      assert.equal(win.sensitive, true, '标题含 Password 的窗口未被标记 sensitive');
      const insp = await callTool('desktop_inspect', { mode: 'window', windowId: fx.windowId, includeAccessibility: true, includeScreenshot: false, returnImage: false });
      assert.equal(insp.isError, false, `desktop_inspect failed: ${insp.errorCode}`);
      const secure = (insp.data.accessibility?.elements ?? []).find(el => el.sensitive === true);
      assert.ok(secure, '敏感夹具 AX 缺少 sensitive 元素');
      assert.equal(secure.value, undefined, '敏感元素不应返回 value');
      const beforeState = await fx.readState();
      const act = await callTool('desktop_act', { action: 'click', windowId: fx.windowId, targetWindowId: fx.windowId, x: win.bounds.x + 40, y: win.bounds.y + 200 });
      assert.equal(act.isError, true, '敏感窗口动作应被拒绝');
      assert.equal(act.errorCode, 'SENSITIVE_WINDOW_BLOCKED', `期望 SENSITIVE_WINDOW_BLOCKED，实际 ${act.errorCode}`);
      assert.equal(act.data.effect, 'not_dispatched', '敏感窗口拦截应为 not_dispatched');
      await new Promise(resolve => setTimeout(resolve, 200));
      const afterState = await fx.readState();
      for (const key of ['scene', 'pid', 'windowTitle', 'clickCount', 'ocrClickCount', 'submitted', 'dialogConfirmed']) {
        assert.deepEqual(afterState[key], beforeState[key], `敏感拦截后夹具状态 ${key} 发生变化`);
      }
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId, details: `guard=${act.errorCode} effect=${act.data.effect}` };
    }

    if (task.kind === 'macos_capture_artifacts') {
      const fx = await launch({ scene: 'workspace', label: 'artifact' });
      const list = await helper.call('list_windows');
      const win = list.windows.find(w => w.windowId === fx.windowId);
      assert.ok(win, '夹具窗口不在 list_windows');
      const fullRes = await callTool('desktop_inspect', { mode: 'window', windowId: fx.windowId, includeAccessibility: false, includeScreenshot: true, returnImage: false, format: 'png', maxDimension: 1280 });
      assert.equal(fullRes.isError, false, `desktop_inspect full failed: ${fullRes.errorCode}`);
      const shot = fullRes.data.screenshot;
      assert.ok(shot?.path, '未返回截图路径');
      const fullPng = await pngMeta(shot.path);
      assert.ok(fullPng.bytes > 1000, '单窗 PNG 过小');
      assert.ok(approx(shot.logicalBounds.width, win.bounds.width, 1) && approx(shot.logicalBounds.height, win.bounds.height, 1), `截图 logicalBounds 与窗口不符：${JSON.stringify(shot.logicalBounds)} vs ${JSON.stringify(win.bounds)}`);
      const regionRes = await callTool('desktop_inspect', { mode: 'window', windowId: fx.windowId, includeAccessibility: false, includeScreenshot: true, returnImage: false, format: 'png', region: { x: 0, y: 0, width: 500, height: 500 } });
      assert.equal(regionRes.isError, false, `desktop_inspect region failed: ${regionRes.errorCode}`);
      const regionShot = regionRes.data.screenshot;
      assert.ok(regionShot?.path, 'ROI 裁剪未返回截图路径');
      const regionPng = await pngMeta(regionShot.path);
      assert.ok(approx(regionShot.logicalBounds.width, win.bounds.width / 2, 4), `ROI logicalBounds 宽度异常：${regionShot.logicalBounds.width} vs ${win.bounds.width / 2}`);
      assert.ok(approx(regionShot.logicalBounds.height, win.bounds.height / 2, 4), `ROI logicalBounds 高度异常：${regionShot.logicalBounds.height} vs ${win.bounds.height / 2}`);
      assert.ok(regionPng.width * regionPng.height < fullPng.width * fullPng.height, 'ROI 裁剪应比整窗截图小');
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId, details: `full=${fullPng.width}x${fullPng.height} region=${regionPng.width}x${regionPng.height}` };
    }

    if (task.kind === 'macos_capability_gate') {
      const fx = await launch({ scene: 'workspace', label: 'gate' });
      const before = (await helper.call('list_windows')).windows.find(w => w.windowId === fx.windowId);
      assert.ok(before, '夹具窗口不在 list_windows');
      const moveRes = await callTool('desktop_act', { action: 'move_window', windowId: fx.windowId, x: before.bounds.x + 40, y: before.bounds.y + 40 });
      assert.equal(moveRes.isError, true, 'move_window 在 darwin 应被平台门禁拒绝');
      assert.equal(moveRes.errorCode, 'CAPABILITY_UNSUPPORTED', `期望 CAPABILITY_UNSUPPORTED，实际 ${moveRes.errorCode}`);
      assert.equal(moveRes.data.effect, 'not_dispatched', '平台能力门禁应声明 not_dispatched');
      const annotationRes = await callTool('desktop_inspect', {
        mode: 'window', windowId: fx.windowId, includeScreenshot: true, returnImage: false,
        annotations: [{ box: { x: 0, y: 0, width: 120, height: 80 }, label: 'Gate Check', severity: 'bug' }],
      });
      assert.equal(annotationRes.isError, true, 'desktop_inspect annotations 在 darwin 应被平台门禁拒绝');
      assert.equal(annotationRes.errorCode, 'CAPABILITY_UNSUPPORTED');
      assert.match(String(annotationRes.data.error?.message ?? ''), /not supported on platform "darwin"/i);
      const after = (await helper.call('list_windows')).windows.find(w => w.windowId === fx.windowId);
      assert.deepEqual(after?.bounds, before.bounds, '能力门禁拒绝后窗口边界不应变化');
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId, details: `move=${moveRes.errorCode} annotations=${annotationRes.errorCode}` };
    }

    if (task.kind === 'macos_ax_semantic_actions') {
      const fx = await launch({ scene: 'workspace', label: 'semantic' });
      await ensureFixtureFocused(helper, fx);
      const insp = await callTool('desktop_inspect', { mode: 'window', windowId: fx.windowId, includeAccessibility: true, includeScreenshot: false, returnImage: false });
      assert.equal(insp.isError, false, `desktop_inspect failed: ${insp.errorCode}`);
      const ax = insp.data.accessibility;
      assert.ok(typeof ax?.generation === 'number' && ax.generation >= 1, 'desktop_inspect accessibility 缺少 generation');
      assert.equal(ax.windowId, fx.windowId, 'desktop_inspect accessibility windowId 不匹配');
      const els = ax.elements ?? [];
      assert.ok(els.length >= 12, `AX 元素过少：${els.length}`);
      assert.ok(els.every(el => /^[a-z][a-z0-9_]*$/.test(el.role)), 'AX 角色未归一化为契约名');
      assert.ok(els.every(el => typeof el.nativeRole === 'string' && el.nativeRole.startsWith('AX')), 'AX 元素缺少 nativeRole');
      assert.ok(els.every(el => el.windowId === fx.windowId && el.generation === ax.generation), 'AX 元素 windowId/generation 不一致');
      const row = findElement(els, el => el.role === 'tree_item', 'outline row');
      const checkbox = findElement(els, el => el.role === 'check_box' && labelOf(el).includes('Urgent'), 'Urgent');
      const slider = findElement(els, el => el.role === 'slider' && labelOf(el).includes('Scale'), 'Scale');
      assert.equal(checkbox.toggleState, 'off', `checkbox toggleState 初始值异常：${checkbox.toggleState}`);
      assert.deepEqual(slider.rangeValue, { value: 25, min: 0, max: 100 }, 'slider rangeValue 异常');
      assert.equal(row.expandCollapseState, 'collapsed', `row expandCollapseState 初始值异常：${row.expandCollapseState}`);
      assert.equal(row.isSelected, false, `row isSelected 初始值异常：${row.isSelected}`);

      const expandRes = await callTool('desktop_act', { action: 'ax_expand', windowId: fx.windowId, elementId: row.id, generation: ax.generation });
      assert.equal(expandRes.isError, false, `ax_expand failed: ${expandRes.errorCode}`);
      await fx.waitForState({ outlineExpanded: true });
      const selectRes = await callTool('desktop_act', { action: 'ax_select', windowId: fx.windowId, elementId: row.id, generation: ax.generation });
      assert.equal(selectRes.isError, false, `ax_select failed: ${selectRes.errorCode}`);
      await fx.waitForState({ outlineSelected: 'Groups' });
      const toggleRes = await callTool('desktop_act', { action: 'ax_toggle', windowId: fx.windowId, elementId: checkbox.id, targetState: 'on', generation: ax.generation });
      assert.equal(toggleRes.isError, false, `ax_toggle failed: ${toggleRes.errorCode}`);
      await fx.waitForState({ urgent: true });
      const collapseRes = await callTool('desktop_act', { action: 'ax_collapse', windowId: fx.windowId, elementId: row.id, generation: ax.generation });
      assert.equal(collapseRes.isError, false, `ax_collapse failed: ${collapseRes.errorCode}`);
      await fx.waitForState({ outlineExpanded: false });

      const insp2 = await callTool('desktop_inspect', { mode: 'window', windowId: fx.windowId, includeAccessibility: true, includeScreenshot: false, returnImage: false });
      assert.equal(insp2.isError, false, `second desktop_inspect failed: ${insp2.errorCode}`);
      const ax2 = insp2.data.accessibility;
      assert.ok(ax2.generation > ax.generation, `新观察未推进 generation：${ax.generation} -> ${ax2.generation}`);
      const checkbox2 = findElement(ax2.elements ?? [], el => el.role === 'check_box' && labelOf(el).includes('Urgent'), 'Urgent');
      const row2 = findElement(ax2.elements ?? [], el => el.role === 'tree_item', 'outline row');
      assert.equal(checkbox2.toggleState, 'on', `toggle 后 toggleState 未更新：${checkbox2.toggleState}`);
      assert.equal(row2.isSelected, true, 'select 后 isSelected 未更新');
      assert.equal(row2.expandCollapseState, 'collapsed', 'collapse 后 expandCollapseState 未更新');
      const staleRes = await callTool('desktop_act', { action: 'ax_select', windowId: fx.windowId, elementId: row.id, generation: ax.generation });
      assert.equal(staleRes.isError, true, '旧 generation 应被拒绝');
      assert.equal(staleRes.errorCode, 'A11Y_TARGET_STALE', `期望 A11Y_TARGET_STALE，实际 ${staleRes.errorCode}`);
      assert.equal(staleRes.data.effect, 'not_dispatched', '旧 generation 拒绝应为 not_dispatched');
      const unsupportedRes = await callTool('desktop_act', { action: 'ax_expand', windowId: fx.windowId, elementId: slider.id, generation: ax2.generation });
      assert.equal(unsupportedRes.isError, true, '不可展开元素应报错');
      assert.equal(unsupportedRes.errorCode, 'A11Y_ACTION_UNSUPPORTED', `期望 A11Y_ACTION_UNSUPPORTED，实际 ${unsupportedRes.errorCode}`);
      const state = await fx.readState();
      assert.equal(state.outlineSelected, 'Groups', 'outlineSelected 最终状态异常');
      assert.equal(state.urgent, true, 'urgent 最终状态异常');
      assert.equal(state.outlineExpanded, false, 'outlineExpanded 最终状态异常');
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId, details: `gen=${ax.generation}->${ax2.generation} stale=${staleRes.errorCode} unsupported=${unsupportedRes.errorCode}` };
    }

    if (task.kind === 'macos_sheet_strict_follow') {
      const fx = await launch({ scene: 'workspace', label: 'sheet' });
      await ensureFixtureFocused(helper, fx);
      const insp = await callTool('desktop_inspect', { mode: 'window', windowId: fx.windowId, includeAccessibility: true, includeScreenshot: false, returnImage: false });
      assert.equal(insp.isError, false, `desktop_inspect failed: ${insp.errorCode}`);
      const ax = insp.data.accessibility;
      const openEl = findElement(ax.elements ?? [], el => el.role === 'button' && labelOf(el).includes('Open Sheet'), 'Open Sheet');
      const openRes = await callTool('desktop_act', { action: 'ax_press', windowId: fx.windowId, elementId: openEl.id, generation: ax.generation });
      assert.equal(openRes.isError, false, `ax_press Open Sheet failed: ${openRes.errorCode}`);
      await fx.waitForState({ sheetOpen: true });
      let sheetWin = null;
      let winData = null;
      await waitPoller(async () => {
        const res = await callTool('desktop_windows', { appFilter: 'AapMacFixture' });
        winData = res.data;
        const ws = res.data.windows ?? [];
        sheetWin = ws.find(w => w.pid === fx.pid && w.windowId !== fx.windowId && w.ownerWindowId === fx.windowId) ?? null;
        return Boolean(sheetWin);
      }, { timeout: 4500, label: 'desktop_windows sheet ownerWindowId' });
      assert.equal(sheetWin.ownerWindowId, fx.windowId, 'sheet ownerWindowId 未指向父窗口');
      assert.equal(winData.focusedWindowId, sheetWin.windowId, 'sheet 应为焦点窗口');
      const sheetInsp = await callTool('desktop_inspect', { mode: 'window', windowId: sheetWin.windowId, includeAccessibility: true, includeScreenshot: false, returnImage: false });
      assert.equal(sheetInsp.isError, false, `sheet desktop_inspect failed: ${sheetInsp.errorCode}`);
      const sheetAx = sheetInsp.data.accessibility;
      assert.equal(sheetAx.windowId, sheetWin.windowId, 'sheet AX windowId 不匹配');
      const fieldEl = findElement(sheetAx.elements ?? [], el => el.role === 'text_field' && labelOf(el).includes('Sheet Note'), 'Sheet Note');
      const saveEl = findElement(sheetAx.elements ?? [], el => el.role === 'button' && labelOf(el).includes('Save Sheet'), 'Save Sheet');
      const setRes = await callTool('desktop_act', { action: 'ax_set_value', windowId: sheetWin.windowId, targetWindowId: fx.windowId, strictAppScope: true, elementId: fieldEl.id, text: 'TASK-M14-SHEET', generation: sheetAx.generation });
      assert.equal(setRes.isError, false, `sheet ax_set_value failed: ${setRes.errorCode}`);
      const clickRes = await callTool('desktop_act', { action: 'click', windowId: sheetWin.windowId, targetWindowId: fx.windowId, strictAppScope: true, x: saveEl.center.x, y: saveEl.center.y });
      assert.equal(clickRes.isError, false, `sheet Save click failed: ${clickRes.errorCode}`);
      const state = await fx.waitForState({ sheetSaved: true, sheetText: 'TASK-M14-SHEET', sheetOpen: false });
      await waitPoller(async () => {
        const list = await helper.call('list_windows');
        return !list.windows.some(w => w.windowId === sheetWin.windowId);
      }, { timeout: 4000, label: 'sheet 关闭' });
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId, details: `sheet=${sheetWin.windowId} owner=${sheetWin.ownerWindowId} sheetText=${state.sheetText}` };
    }

    return { passed: false, durationMs: Math.round(performance.now() - started), traceId, error: `Unknown macOS task kind: ${task.kind}` };
  } catch (error) {
    return {
      passed: false,
      durationMs: Math.round(performance.now() - started),
      traceId,
      error: error?.message || String(error),
    };
  } finally {
    for (const fx of fixtures.reverse()) await fx.close().catch(() => {});
  }
}

async function main() {
  const args = process.argv.slice(2);
  const validateOnly = args.includes('--validate-only');
  const updateBaseline = args.includes('--update-baseline');
  const checkBaseline = args.includes('--check-baseline');
  const idsArg = args.includes('--ids') ? args[args.indexOf('--ids') + 1] : null;
  const passK = args.includes('--pass-k') ? Math.max(1, Number(args[args.indexOf('--pass-k') + 1]) || 1) : 1;
  const minPass = args.includes('--min-pass')
    ? Math.max(1, Number(args[args.indexOf('--min-pass') + 1]) || 1)
    : (passK >= 3 ? 2 : 1);

  const registry = JSON.parse(await readFile(TASKS_PATH, 'utf8'));
  const validation = validateMacosTaskRegistry(registry);
  console.log(JSON.stringify({ registryValidation: validation }));
  if (validateOnly) return;

  if (process.platform !== 'darwin') {
    console.error(JSON.stringify({ ok: false, code: 'UNSUPPORTED_PLATFORM_BACKEND', message: 'macOS 题集只能在 macOS 真机运行。' }));
    process.exitCode = 2;
    return;
  }

  const helperInfo = await resolveMacosHelperBinary();
  const fixtureBuild = await ensureMacosFixtureBinary();
  const binaryPath = fixtureBuild.binaryPath;
  const helper = createMacosHelperClient(helperInfo.binaryPath, { requestTimeoutMs: 20_000 });
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'aap-macos-tasks-'));
  const dataDir = path.join(tmpDir, 'aap-data');
  await mkdir(dataDir, { recursive: true });
  const clipboardBackupPath = path.join(tmpDir, 'user-clipboard-backup.json');
  let clipboardBackedUp = false;
  let client = null;
  let transport = null;

  try {
    await dumpClipboard(binaryPath, clipboardBackupPath);
    clipboardBackedUp = true;
    const health = await helper.call('health');
    if (health.ready !== true) {
      console.error(JSON.stringify({
        ok: false,
        code: 'DESKTOP_UNAVAILABLE',
        message: 'macOS 真机题集需要辅助功能与录屏两项 TCC 授权；请在已授权桌面运行。',
        permissions: {
          accessibilityTrusted: health.accessibilityTrusted,
          screenRecordingGranted: health.screenRecordingGranted,
        },
      }));
      process.exitCode = 2;
      return;
    }

    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(COMPUTER_DIR, 'server.mjs')],
      env: {
        ...process.env,
        AAP_DATA_DIR: dataDir,
        AAP_COMPUTER_HELPER_BIN: helperInfo.binaryPath,
        AAP_SKIP_GLOBAL_BIN: '1',
      },
      stderr: 'pipe',
    });
    client = new Client({ name: 'aap-macos-bench', version: '1.0.0' });
    await client.connect(transport);

    const wantedIds = idsArg ? new Set(idsArg.split(',').map(s => s.trim()).filter(Boolean)) : null;
    const selected = registry.tasks.filter(task => !wantedIds || wantedIds.has(task.id));
    const results = [];
    const suiteStarted = performance.now();
    for (const task of selected) {
      const attempts = [];
      let passCount = 0;
      let failCount = 0;
      for (let k = 0; k < passK; k += 1) {
        const attemptStarted = performance.now();
        const outcome = await runSingleMacosTask(task, { client, helper, tmpDir, binaryPath });
        outcome.durationMs = Math.round(performance.now() - attemptStarted);
        attempts.push(outcome);
        if (outcome.passed) passCount += 1;
        else failCount += 1;
        console.log(`[${task.id}] (${task.majorCategory}/${task.category}/${task.complexity}) attempt ${k + 1}/${passK}: ${outcome.passed ? 'PASS' : 'FAIL'} (${outcome.durationMs}ms)${outcome.details ? ` — ${outcome.details}` : ''}${outcome.error ? ` — ${outcome.error}` : ''}`);
        if (passCount >= minPass) break;
        if (failCount > passK - minPass) break;
      }
      results.push({
        id: task.id,
        majorCategory: task.majorCategory,
        category: task.category,
        subcategory: task.subcategory,
        complexity: task.complexity,
        passed: passCount >= minPass,
        passAt1: attempts[0]?.passed === true,
        passCount,
        minPassRequired: minPass,
        attempts: attempts.length,
        avgDurationMs: Math.round(attempts.reduce((sum, item) => sum + item.durationMs, 0) / Math.max(1, attempts.length)),
        lastError: attempts.find(item => !item.passed)?.error || null,
        attemptResults: attempts,
      });
    }
    const passedTotal = results.filter(item => item.passed).length;
    const passAt1Total = results.filter(item => item.passAt1).length;
    const summary = {
      generatedAt: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      model: 'deterministic-oracle',
      passK,
      minPass,
      representativeOnly: false,
      total: results.length,
      wallMs: Math.round(performance.now() - suiteStarted),
      passed: passedTotal,
      passRate: Number((passedTotal / Math.max(1, results.length)).toFixed(4)),
      passAt1Rate: Number((passAt1Total / Math.max(1, results.length)).toFixed(4)),
      results,
    };
    console.log(JSON.stringify(summary, null, 2));
    if (updateBaseline) {
      await writeFile(BASELINE_PATH, JSON.stringify(summary, null, 2) + '\n', 'utf8');
      console.log(`Updated baseline: ${BASELINE_PATH}`);
    }
    if (checkBaseline) {
      const base = JSON.parse(await readFile(BASELINE_PATH, 'utf8'));
      const regressions = [];
      for (const cur of results) {
        const prev = base.results?.find(item => item.id === cur.id);
        if (prev?.passed && !cur.passed) regressions.push(cur.id);
      }
      if (regressions.length > 0) {
        console.error(`Baseline regressions detected: ${regressions.join(', ')}`);
        process.exitCode = 1;
      }
    }
    if (passedTotal < results.length) process.exitCode = 1;
  } finally {
    await client?.close().catch(() => {});
    await helper.close().catch(() => {});
    if (clipboardBackedUp) await restoreClipboard(binaryPath, clipboardBackupPath).catch(() => {});
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  await main();
  await new Promise(resolve => process.stdout.write('', resolve));
  process.exit(process.exitCode ?? 0);
}
