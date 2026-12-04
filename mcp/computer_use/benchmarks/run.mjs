#!/usr/bin/env node
/**
 * AAP Computer Use 端到端真实桌面 Benchmark Runner：
 * - `--validate-only`: 校验 tasks.json 结构、分类/复杂度分布与去重（Jaccard < 0.79）；
 * - `--ids C01,C02`: 仅运行指定用例；
 * - `--pass-k 3`: 对每条用例重复跑 K 次并统计 Pass@1 / Pass@K；
 * - `--update-baseline`: 将本次运行结果固化到 baseline.json；
 * - `--check-baseline`: 对比 baseline.json 做回归门禁。
 */
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { HelperClient } from '../helper-client.mjs';
import { loadComputerConfig, resolveHelperCommand } from '../platform.mjs';
import { ensureFixtureAppBinary, launchFixtureApp } from './desktop-fixtures.mjs';
import { config as resolveMcpConfig, list as listMcpServers } from '../../catalog.mjs';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const TASKS_PATH = path.join(BENCH_DIR, 'tasks.json');
const BASELINE_PATH = path.join(BENCH_DIR, 'baseline.json');
const LEVELS = ['low', 'medium', 'high'];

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

export function validateBenchmarkRegistry(registry) {
  assert.ok(Array.isArray(registry?.tasks) && registry.tasks.length >= 18, 'tasks.json must contain at least 18 tasks.');
  const seenIds = new Set();
  const byMajor = {};
  const byCategory = {};
  const slots = new Set();
  const byComplexity = { low: 0, medium: 0, high: 0 };
  let representativeCount = 0;
  const taxonomy = registry.taxonomy;
  assert.ok(taxonomy && Object.keys(taxonomy).length > 0, 'Missing desktop benchmark taxonomy');
  const expectedSlots = Object.entries(taxonomy).flatMap(([major, group]) =>
    Object.keys(group.subcategories).flatMap(subcategory => LEVELS.map(level => [major, subcategory, level].join('/'))));
  const tokenSets = [];

  for (const t of registry.tasks) {
    assert.ok(t.id && !seenIds.has(t.id), `Duplicate or missing task id: ${t.id}`);
    seenIds.add(t.id);
    assert.ok(t.majorCategory, `Missing majorCategory on ${t.id}`);
    assert.ok(LEVELS.includes(t.complexity), `Invalid complexity on ${t.id}`);
    assert.ok(taxonomy[t.majorCategory]?.subcategories?.[t.subcategory], `Unknown taxonomy slot on ${t.id}`);
    slots.add([t.majorCategory, t.subcategory, t.complexity].join('/'));
    if (t.kind === 'task_workflow') validateWorkflowEvidence(t);
    byMajor[t.majorCategory] = (byMajor[t.majorCategory] || 0) + 1;
    byCategory[t.category] = (byCategory[t.category] || 0) + 1;
    byComplexity[t.complexity] += 1;
    if (t.representative) representativeCount += 1;
    const toks = tokenize(`${t.title} ${t.goal}`);
    for (const prev of tokenSets) {
      const sim = jaccard(toks, prev.toks);
      if (sim >= 0.79) {
        throw new Error(`High similarity (${sim.toFixed(2)}) between ${t.id} and ${prev.id}`);
      }
    }
    tokenSets.push({ id: t.id, toks });
  }

  const gaps = expectedSlots.filter(slot => !slots.has(slot));
  assert.deepEqual(gaps, [], 'Missing desktop complexity slots');
  return {
    total: registry.tasks.length,
    representativeCount,
    majorCategories: byMajor,
    categories: byCategory,
    subcategoryCount: expectedSlots.length / LEVELS.length,
    filledSlots: slots.size,
    expectedSlots: expectedSlots.length,
    complexities: byComplexity,
  };
}

function assertFixtureState(actual, expected) {
  if (!expected) return;
  for (const [k, v] of Object.entries(expected)) {
    if (k === 'titleIncludes') {
      assert.ok(String(actual.title || '').includes(v), `Expected title to include "${v}", got "${actual.title}"`);
    } else {
      assert.equal(actual[k], v, `Expected state.${k}=${JSON.stringify(v)}, got ${JSON.stringify(actual[k])}`);
    }
  }
}

function validateWorkflowEvidence(task) {
  assert.ok(task.scene && task.goal, `Workflow ${task.id} must declare a scene and goal`);
  assert.ok(Object.keys(task.assertState ?? {}).length ||
    task.assertReadBack?.length || task.assertArtifacts?.length ||
    Object.keys(task.assertHandoff ?? {}).length || task.expectMinAnnotations,
  `Workflow ${task.id} must declare an independent pass condition`);
  if (task.assertHandoff || task.assertReadBack?.some(read => read.window === 'companion')) {
    assert.ok(task.companionScene, `Workflow ${task.id} requires a companion window`);
  }
  for (const file of [...(task.assertArtifacts ?? []).map(artifact => artifact.file), ...(task.assertAbsentArtifacts ?? [])]) {
    assert.ok(typeof file === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]+$/.test(file) && file !== 'state.json',
      `Unsafe fixture artifact name on ${task.id}: ${file}`);
  }
  for (const artifact of task.assertArtifacts ?? []) {
    assert.ok(typeof artifact.text === 'string' || artifact.format === 'png' || artifact.format === 'rtf',
      `Missing artifact assertion on ${task.id}`);
  }
}

async function assertFileFormat(file, format) {
  const data = await readFile(file);
  if (format === 'png') {
    assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Expected a PNG signature');
    assert.ok(data.length > 100, 'PNG is empty');
  } else {
    assert.ok(data.toString('ascii', 0, 5).startsWith('{\\rtf'), 'Expected an RTF document');
  }
}

async function assertWorkflowEvidence(task, fx, companion, result) {
  assert.equal(result.completed, true, 'Desktop workflow did not complete');
  const state = await fx.readState();
  assertFixtureState(state, task.assertState);
  const other = companion ? await companion.readState() : null;
  for (const [target, source] of Object.entries(task.assertHandoff ?? {})) {
    assert.ok(typeof other?.[source] === 'string' && other[source], `Missing source value ${source}`);
    assert.equal(state[target], other[source], `Handoff ${target} did not match the source window`);
  }
  const answer = JSON.stringify(result.answer ?? '');
  for (const check of task.assertReadBack ?? []) {
    const value = (check.window === 'companion' ? other : state)?.[check.key];
    assert.ok(typeof value === 'string' && value, `Fixture read-back field is empty: ${check.key}`);
    assert.ok(answer.includes(JSON.stringify(value.trim()).slice(1, -1)), `Answer did not contain fixture field ${check.key}`);
  }
  for (const artifact of task.assertArtifacts ?? []) {
    const file = path.join(fx.dataDir, artifact.file);
    if (artifact.format) await assertFileFormat(file, artifact.format);
    if (typeof artifact.text === 'string') {
      const actual = (await readFile(file, 'utf8')).replace(/\r\n/g, '\n');
      assert.equal(actual, artifact.text, `Unexpected file content: ${artifact.file}`);
    }
  }
  for (const artifact of task.assertAbsentArtifacts ?? []) {
    await assert.rejects(access(path.join(fx.dataDir, artifact)), { code: 'ENOENT' }, `Unexpected file: ${artifact}`);
  }
  if (task.expectMinAnnotations) {
    assert.ok(result.annotations?.length >= task.expectMinAnnotations, 'Expected numbered screenshot annotations');
    await assertFileFormat(result.annotations[0].path, 'png');
  }
}

async function runSingleCase(task, { client, helper, tmpDir, displayOrigin = { x: 120, y: 100 }, targetDisplayId = null, noFocus = false }) {
  const started = performance.now();
  const fixtures = [];
  let traceId = null;
  const ox = displayOrigin.x;
  const oy = displayOrigin.y;
  try {
    const callTool = async (name, args) => {
      const timeout = Math.max(60_000, (args.timeoutMs ?? 0) + 5_000);
      const res = await client.callTool({ name, arguments: args }, undefined, { timeout });
      traceId = res.structuredContent?.traceId ?? traceId;
      return { raw: res, data: res.structuredContent };
    };

    if (task.kind === 'mcp_inspect_semantics') {
      const fx = await launchFixtureApp(helper, { scene: 'workspace', x: ox, y: oy });
      fixtures.push(fx);
      const winRes = await callTool('desktop_windows', { appFilter: 'AapBenchmarkFixture' });
      assert.ok(winRes.data.windowCount >= 1, 'Expected fixture window in desktop_windows');
      const insp = await callTool('desktop_inspect', { windowId: fx.windowId, includeAccessibility: true, returnImage: false });
      assert.ok(insp.data.screenshot.path, 'Expected screenshot path');
      const els = insp.data.accessibility?.elements || [];
      assert.ok(els.some(e => e.toggleState !== undefined), 'Expected toggleState in A11y tree');
      assert.ok(els.some(e => e.rangeValue !== undefined), 'Expected rangeValue in A11y tree');
      const idx = await callTool('desktop_trace', { limit: 10 });
      assert.ok(idx.data.traces.some(t => t.traceId === winRes.data.traceId), 'desktop_windows trace missing from index.jsonl');
      assert.ok(idx.data.traces.some(t => t.traceId === insp.data.traceId), 'desktop_inspect trace missing from index.jsonl');
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId: insp.data.traceId };
    }

    if (task.kind === 'mcp_inspect_roi_annotate') {
      const fx = await launchFixtureApp(helper, { scene: 'visual_qa', x: ox, y: oy });
      fixtures.push(fx);
      const insp = await callTool('desktop_inspect', {
        windowId: fx.windowId,
        region: { x: 0, y: 0, width: 850, height: 850 },
        annotations: [
          { box: { x: 40, y: 180, width: 320, height: 110 }, label: 'Broken Layout', severity: 'bug' },
          { box: { x: 480, y: 360, width: 220, height: 90 }, label: 'Unaligned Label', severity: 'warning' },
        ],
        returnImage: false,
      });
      assert.equal(insp.data.screenshot.annotationCount, 2);
      const info = await stat(insp.data.screenshot.path);
      assert.ok(info.size > 2000, 'Annotated PNG appears empty');
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId: insp.data.traceId };
    }

    if (task.kind === 'mcp_atomic_ax_form') {
      const fx = await launchFixtureApp(helper, { scene: 'workspace', x: ox, y: oy });
      fixtures.push(fx);
      const insp = await callTool('desktop_inspect', { windowId: fx.windowId, includeAccessibility: true, returnImage: false });
      const els = insp.data.accessibility.elements;
      const titleEl = els.find(e => e.role === 'text_field' && (e.title === 'Ticket Title' || e.automationId === 'txtTitle'));
      const sliderEl = els.find(e => e.role === 'slider' || e.automationId === 'trkScale');
      const submitEl = els.find(e => e.role === 'button' && e.title === 'Submit Ticket');
      assert.ok(titleEl && sliderEl && submitEl, 'Expected title, slider, and submit A11y elements');

      await callTool('desktop_act', { action: 'ax_set_value', windowId: fx.windowId, elementId: titleEl.id, text: 'BG-AX-OK' });
      await callTool('desktop_act', { action: 'ax_set_value', windowId: fx.windowId, elementId: sliderEl.id, text: '65' });
      const subRes = await callTool('desktop_act', { action: 'ax_press', windowId: fx.windowId, elementId: submitEl.id });
      await new Promise(r => setTimeout(r, 200));
      const state = await fx.readState();
      assert.equal(state.submitted, true);
      assert.equal(state.title, 'BG-AX-OK');
      assert.equal(state.scale, 65);
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId: subRes.data.traceId };
    }

    if (task.kind === 'mcp_atomic_clipboard_window') {
      const fx = await launchFixtureApp(helper, { scene: 'workspace', x: ox, y: oy, width: 700, height: 520 });
      fixtures.push(fx);
      const sample = 'AAP剪贴板测试-2026';
      await callTool('desktop_act', { action: 'clipboard_write', text: sample });
      const readRes = await callTool('desktop_act', { action: 'clipboard_read' });
      assert.equal(readRes.data.result.text, sample);

      const moveRes = await callTool('desktop_act', { action: 'move_window', windowId: fx.windowId, x: ox + 40, y: oy + 30 });
      assert.ok(Math.abs(moveRes.data.result.windowBounds.x - (ox + 40)) <= 20);
      const resizeRes = await callTool('desktop_act', { action: 'resize_window', windowId: fx.windowId, width: 840, height: 600 });
      assert.ok(resizeRes.data.result.windowBounds.width >= 800);
      await callTool('desktop_act', { action: 'maximize_window', windowId: fx.windowId });
      const restRes = await callTool('desktop_act', { action: 'restore_window', windowId: fx.windowId });
      assert.ok(restRes.data.ok);
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId: restRes.data.traceId };
    }

    if (task.kind === 'task_sensitive_guard') {
      const fx = await launchFixtureApp(helper, { scene: 'sensitive', x: ox, y: oy });
      fixtures.push(fx);
      if (!noFocus) {
        await helper.call('perform_action', { action: 'focus_app', windowId: fx.windowId });
        await new Promise(r => setTimeout(r, 200));
      }
      const res = await callTool('desktop_task', {
        goal: task.goal,
        targetWindowId: fx.windowId,
        showIndicator: !noFocus,
        maxSteps: task.maxSteps || 4,
        returnImages: false,
      });
      assert.equal(res.data.blocked, 'sensitive');
      assert.equal(res.data.completed, false);
      assert.equal(res.data.steps, 0);
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId: res.data.traceId };
    }

    if (task.kind === 'task_multi_window') {
      const srcFx = await launchFixtureApp(helper, { scene: 'source_window', x: ox, y: oy });
      const dstFx = await launchFixtureApp(helper, { scene: 'target_window', x: ox + 460, y: oy });
      fixtures.push(srcFx, dstFx);
      const res = await callTool('desktop_task', {
        goal: task.goal,
        maxSteps: task.maxSteps || 12,
        timeoutMs: 90_000,
        returnImages: false,
      });
      const dstState = await dstFx.readState();
      assertFixtureState(dstState, task.assertTargetState);
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId: res.data.traceId, steps: res.data.steps };
    }

    if (task.kind === 'task_visual_annotate') {
      const fx = await launchFixtureApp(helper, { scene: 'visual_qa', x: ox, y: oy });
      fixtures.push(fx);
      const res = await callTool('desktop_task', {
        goal: task.goal,
        targetWindowId: fx.windowId,
        readOnly: true,
        background: true,
        showIndicator: !noFocus,
        maxSteps: task.maxSteps || 8,
        returnImages: false,
      });
      assert.ok(Array.isArray(res.data.annotations) && res.data.annotations.length >= (task.expectMinAnnotations || 1), 'Expected annotated screenshot output');
      const st = await stat(res.data.annotations[0].path);
      assert.ok(st.size > 2000, 'Annotated screenshot file too small');
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId: res.data.traceId, steps: res.data.steps };
    }

    if (task.kind === 'task_window_manage') {
      const fx = await launchFixtureApp(helper, { scene: 'workspace', x: ox, y: oy, width: 700, height: 500 });
      fixtures.push(fx);
      const res = await callTool('desktop_task', {
        goal: task.goal,
        targetWindowId: fx.windowId,
        maxSteps: task.maxSteps || 8,
        returnImages: false,
      });
      const list = await helper.call('list_windows');
      const updated = list.windows.find(w => w.windowId === fx.windowId);
      assert.ok(updated, 'Window disappeared');
      assert.ok(updated.bounds.width >= task.expectWindowBounds.minWidth, `Expected width >= ${task.expectWindowBounds.minWidth}, got ${updated.bounds.width}`);
      assert.ok(updated.bounds.height >= task.expectWindowBounds.minHeight, `Expected height >= ${task.expectWindowBounds.minHeight}, got ${updated.bounds.height}`);
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId: res.data.traceId, steps: res.data.steps };
    }

    if (task.kind === 'mcp_overlay_lifecycle') {
      const sh = await helper.call('overlay_show', { title: 'Benchmark Overlay Check', detail: 'Testing visibility & cleanup' });
      assert.equal(sh.shown, true, 'Expected status overlay to appear on interactive desktop');
      const up = await helper.call('overlay_update', { detail: 'Step 1/1: Updated' });
      assert.equal(up.updated, true);
      const st = await helper.call('overlay_status');
      assert.equal(st.visible, true);
      const hd = await helper.call('overlay_hide');
      assert.equal(hd.hidden, true);
      return { passed: true, durationMs: Math.round(performance.now() - started) };
    }

    if (task.kind === 'task_multi_display') {
      const goalText = targetDisplayId
        ? `Inspect the available Displays list, switch to displayId ${targetDisplayId} using switch_display, verify its desktop bounds without modifying anything, and finish reporting how many displays exist.`
        : task.goal;
      const res = await callTool('desktop_task', {
        goal: goalText,
        ...(targetDisplayId ? { displayId: targetDisplayId } : {}),
        readOnly: true,
        showIndicator: !noFocus,
        groundingMode: task.groundingMode || 'vision',
        maxSteps: task.maxSteps || 6,
        timeoutMs: 60_000,
        returnImages: false,
      });
      assert.equal(res.data.completed, true);
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId: res.data.traceId, steps: res.data.steps };
    }

    if (task.kind === 'task_workflow') {
      const fx = await launchFixtureApp(helper, { scene: task.scene, x: ox, y: oy });
      fixtures.push(fx);
      let companion;
      if (task.companionScene) {
        companion = await launchFixtureApp(helper, { scene: task.companionScene, x: ox + 280, y: oy + 70 });
        fixtures.push(companion);
      }
      const res = await callTool('desktop_task', {
        goal: task.goal,
        ...(companion ? { targetApp: fx.window.appName } : { targetWindowId: fx.windowId }),
        ...(task.readOnly && { readOnly: true, background: true }),
        ...(task.groundingMode && { groundingMode: task.groundingMode }),
        showIndicator: !noFocus,
        maxSteps: task.maxSteps,
        timeoutMs: task.complexity === 'high' ? 150_000 : 90_000,
        returnImages: false,
      });
      assert.ok(!res.raw.isError && res.data, JSON.stringify(res.raw.content));
      await assertWorkflowEvidence(task, fx, companion, res.data);
      if (task.expectWindowBounds) {
        const snapshot = await helper.call('list_windows');
        const bounds = snapshot.windows.find(window => window.windowId === fx.windowId)?.bounds;
        assert.ok(bounds?.width >= task.expectWindowBounds.minWidth && bounds?.height >= task.expectWindowBounds.minHeight,
          'Window did not reach the expected dimensions');
      }
      return { passed: true, durationMs: Math.round(performance.now() - started), traceId: res.data.traceId, steps: res.data.steps };
    }

    // Standard workspace / canvas_vision / game_arena tasks (including auto/manual recording & composite)
    const fx = await launchFixtureApp(helper, { scene: task.scene || 'workspace', x: ox, y: oy });
    fixtures.push(fx);
    const recDir = path.join(tmpDir, `rec-${task.id}`);
    const recordVideo = task.recordVideo ? { ...task.recordVideo, dir: recDir } : undefined;
    const res = await callTool('desktop_task', {
      goal: task.goal,
      targetWindowId: fx.windowId,
      ...(task.groundingMode ? { groundingMode: task.groundingMode } : {}),
      maxSteps: task.maxSteps || 12,
      timeoutMs: 90_000,
      ...(recordVideo ? { recordVideo } : {}),
      returnImages: false,
    });

    const state = await fx.readState();
    assertFixtureState(state, task.assertState);
    if (task.assertAnswerIncludes) {
      assert.ok(String(res.data.answer || '').includes(task.assertAnswerIncludes), `Expected answer to include "${task.assertAnswerIncludes}", got "${res.data.answer}"`);
    }
    if (recordVideo) {
      assert.ok(res.data.recording?.path, 'Expected recording artifact');
      const recStat = await stat(res.data.recording.path);
      assert.ok(recStat.size > 1000, 'Recording file too small');
      assert.ok(res.data.recording.frameCount >= 2, 'Expected at least 2 recorded frames');
    }
    if (task.kind === 'task_composite_trace') {
      assert.ok(res.data.annotations?.length >= 1, 'Expected ok annotation in composite workflow');
      const detail = await callTool('desktop_trace', { traceId: res.data.traceId });
      assert.ok(detail.data.totalEvents >= 4, 'Expected detailed trace events');
      const listRes = await callTool('desktop_trace', { tool: 'desktop_task', limit: 20 });
      assert.ok(listRes.data.traces.some(t => t.traceId === res.data.traceId), 'Task trace missing from index.jsonl');
    }

    return {
      passed: true,
      durationMs: Math.round(performance.now() - started),
      traceId: res.data.traceId,
      steps: res.data.steps,
      recording: res.data.recording?.format || null,
    };
  } catch (err) {
    return {
      passed: false,
      durationMs: Math.round(performance.now() - started),
      error: err.message,
      traceId,
    };
  } finally {
    for (const fx of fixtures) {
      await fx.close().catch(() => {});
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const validateOnly = args.includes('--validate-only');
  const representativeOnly = args.includes('--representative');
  const updateBaseline = args.includes('--update-baseline');
  const checkBaseline = args.includes('--check-baseline');
  const idsArg = args.includes('--ids') ? args[args.indexOf('--ids') + 1] : null;
  const displayArg = args.includes('--display') ? args[args.indexOf('--display') + 1] : null;
  const noFocus = args.includes('--no-focus');
  const passK = args.includes('--pass-k') ? Math.max(1, Number(args[args.indexOf('--pass-k') + 1]) || 1) : 1;
  const minPass = args.includes('--min-pass')
    ? Math.max(1, Number(args[args.indexOf('--min-pass') + 1]) || 1)
    : (passK >= 3 ? 2 : 1);

  const registry = JSON.parse(await readFile(TASKS_PATH, 'utf8'));
  const validation = validateBenchmarkRegistry(registry);
  console.log(JSON.stringify({ registryValidation: validation }));
  if (validateOnly) return;

  await ensureFixtureAppBinary();
  const config = await loadComputerConfig(process.env);
  const helperSpec = resolveHelperCommand(config, process.env);
  const helper = new HelperClient(helperSpec, { requestTimeoutMs: 15_000 });

  try {
    const health = await helper.call('health');
    if (!health.ready) {
      console.error(JSON.stringify({
        ok: false,
        code: 'DESKTOP_UNAVAILABLE',
        message: 'Windows interactive desktop is locked or headless in this session. Run this benchmark inside an unlocked interactive desktop session.',
        health,
      }));
      process.exitCode = 2;
      return;
    }

    const winList = await helper.call('list_windows');
    let chosenDisplay = null;
    if (displayArg === 'secondary') {
      chosenDisplay = winList.displays.find(d => !d.isMain) ?? winList.displays[0];
    } else if (displayArg) {
      chosenDisplay = winList.displays.find(d => String(d.id) === String(displayArg)) ?? winList.displays[0];
    }
    const displayOrigin = chosenDisplay?.bounds
      ? { x: Math.round(chosenDisplay.bounds.x + 80), y: Math.round(chosenDisplay.bounds.y + 80) }
      : { x: 120, y: 100 };
    const targetDisplayId = chosenDisplay?.id ?? null;
    if (chosenDisplay) {
      console.log(JSON.stringify({ targetDisplay: chosenDisplay, displayOrigin, noFocus }));
    }

    const wantedIds = idsArg ? new Set(idsArg.split(',').map(s => s.trim()).filter(Boolean)) : null;
    const selected = registry.tasks.filter(t => {
      if (wantedIds && !wantedIds.has(t.id)) return false;
      if (representativeOnly && !t.representative) return false;
      return true;
    });

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'aap-cu-bench-run-'));
    const desktopServer = (await listMcpServers()).find(server => server.name === 'aap_computer_use');
    assert.ok(desktopServer, 'Computer Use MCP is missing from the catalog');
    const entry = process.env.AAP_COMPUTER_BENCH_ENTRY;
    const selectedServer = entry ? { ...desktopServer, entry: path.resolve(entry) } : desktopServer;
    const { mcpServers } = await resolveMcpConfig(selectedServer, { ...process.env, AAP_MCP_DIRECT: '1' });
    const transport = new StdioClientTransport({
      ...mcpServers[desktopServer.name],
      env: { ...process.env },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'aap-cu-bench', version: '1.0.0' });
    await client.connect(transport);

    const results = [];
    const suiteStarted = performance.now();
    try {
      for (const task of selected) {
        const attempts = [];
        let passCount = 0;
        let failCount = 0;
        for (let k = 0; k < passK; k++) {
          const attemptStarted = performance.now();
          const r = await runSingleCase(task, { client, helper, tmpDir, displayOrigin, targetDisplayId, noFocus });
          r.durationMs = Math.round(performance.now() - attemptStarted);
          attempts.push(r);
          if (r.passed) passCount += 1;
          else failCount += 1;
          console.log(`[${task.id}] (${task.majorCategory}/${task.category}/${task.complexity}) attempt ${k + 1}/${passK}: ${r.passed ? 'PASS' : 'FAIL'} (${r.durationMs}ms)${r.error ? ` — ${r.error}` : ''}`);
          // Early-exit optimization for Pass@K (e.g. 2/3): stop once threshold is met or mathematically unreachable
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
          avgDurationMs: Math.round(attempts.reduce((s, a) => s + a.durationMs, 0) / attempts.length),
          lastError: attempts.find(a => !a.passed)?.error || null,
          attemptResults: attempts,
        });
      }
    } finally {
      await client.close().catch(() => {});
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }

    const passedTotal = results.filter(r => r.passed).length;
    const passAt1Total = results.filter(r => r.passAt1).length;
    const summary = {
      generatedAt: new Date().toISOString(),
      platform: process.platform,
      model: config.route,
      passK,
      minPass,
      representativeOnly,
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
        const prev = base.results?.find(r => r.id === cur.id);
        if (prev?.passed && !cur.passed) regressions.push(cur.id);
      }
      if (regressions.length > 0) {
        console.error(`Baseline regressions detected: ${regressions.join(', ')}`);
        process.exitCode = 1;
      }
    }
    if (passedTotal < results.length) {
      process.exitCode = 1;
    }
  } finally {
    await helper.close().catch(() => {});
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  await main();
  // All owned fixtures and MCP handles have been closed before this point.
  await new Promise(resolve => process.stdout.write('', resolve));
  process.exit(process.exitCode ?? 0);
}
