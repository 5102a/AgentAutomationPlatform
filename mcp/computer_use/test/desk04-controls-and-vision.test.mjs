import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { runScenario } from './desktop-controls-harness.mjs';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function approx(actual, expected, epsilon = 0.05, label = 'value') {
  assert.ok(Number.isFinite(actual), `${label} must be finite, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= epsilon, `${label}: expected ~${expected}, got ${actual}`);
}

test('semantic controls are preferred over coordinates and foreground AX actions are labelled semantic_ax', async t => {
  const scenario = await runScenario(t, {
    script: [
      { name: 'click', input: { elementId: 'e1', x: 900, y: 900 } },
      { name: 'type_text', input: { elementId: 'e2', text: 'hello' } },
      { name: 'click', input: { elementId: 'e3', axAction: 'toggle' } },
      { name: 'finish', input: { completed: true, answer: 'semantic actions done' } },
    ],
    taskOptions: { background: false },
  });

  assert.equal(scenario.thrown, null);
  assert.equal(scenario.result.completed, true);
  assert.deepEqual(scenario.performActions.map(item => item.action), ['ax_press', 'ax_set_value', 'ax_toggle']);
  assert.equal(scenario.performActions[0].elementId, 'e1');
  assert.equal(scenario.performActions[0].x, undefined);
  assert.equal(scenario.performActions[0].y, undefined);
  assert.equal(scenario.performActions[1].elementId, 'e2');
  assert.equal(scenario.performActions[1].text, 'hello');
  assert.equal(scenario.performActions[2].elementId, 'e3');

  assert.deepEqual(scenario.result.actions.map(item => item.mode), ['semantic_ax', 'semantic_ax', 'semantic_ax']);
  assert.deepEqual(scenario.result.actions.map(item => item.targeting), ['a11y_id', 'a11y_id', 'a11y_id']);

  const actionEvents = scenario.traceEvents.filter(event => event.event === 'action');
  assert.equal(actionEvents.length, 3);
  for (const event of actionEvents) {
    assert.equal(event.executionMode, 'semantic_ax');
    assert.equal(event.targeting, 'a11y_id');
    assert.equal(event.background, false);
  }
  assert.equal(scenario.result.metrics.counts.executionMode.semantic_ax, 3);
  assert.equal(scenario.result.metrics.counts.executionMode.physical, 0);
  assert.equal(scenario.result.metrics.counts.executionMode.background_ax, 0);

  const prompt = scenario.gateway.systemText();
  assert.match(prompt, /AUTO GROUNDING MODE/);
  assert.match(prompt, /Strongly prefer listed elementId/);
});

test('foreground AX fallback is explicit and clicks the freshly observed element center', async t => {
  const scenario = await runScenario(t, {
    helperOptions: { unsupportedActions: ['ax_press'] },
    script: [
      { name: 'click', input: { elementId: 'e1', x: 900, y: 900 } },
      { name: 'finish', input: { completed: true, answer: 'fallback done' } },
    ],
    taskOptions: { background: false },
  });

  assert.equal(scenario.thrown, null);
  assert.equal(scenario.result.completed, true);
  const clicks = scenario.performActions.filter(item => item.action === 'click');
  assert.equal(clicks.length, 1);
  assert.equal(clicks[0].x, 400);
  assert.equal(clicks[0].y, 325);
  assert.ok(scenario.traceEvents.some(event => event.event === 'ax_fallback_physical' && event.elementId === 'e1'));

  assert.equal(scenario.result.actions.length, 1);
  assert.equal(scenario.result.actions[0].mode, 'physical');
  assert.equal(scenario.result.actions[0].targeting, 'a11y_id');
  assert.equal(scenario.result.actions[0].elementId, 'e1');
  assert.equal(scenario.result.metrics.counts.executionMode.physical, 1);
  assert.equal(scenario.result.metrics.counts.executionMode.semantic_ax, 0);
});

test('vision-only grounding skips accessibility, labels OCR and coordinate targeting, and discloses screen-only results', async t => {
  const scenario = await runScenario(t, {
    helperOptions: {
      ocrElements: [{
        id: 't1',
        text: 'Submit',
        center: { x: 240, y: 360 },
        normX: 233,
        normY: 520,
        bounds: { x: 200, y: 340, width: 80, height: 40 },
      }],
    },
    script: [
      { name: 'click', input: { elementId: 't1' } },
      { name: 'click', input: { x: 800, y: 800 } },
      { name: 'type_text', input: { elementId: 't1', text: 'hello' } },
      { name: 'finish', input: { completed: true, answer: 'vision done' } },
    ],
    taskOptions: { groundingMode: 'vision', background: false },
  });

  assert.equal(scenario.thrown, null);
  assert.equal(scenario.result.completed, true);
  assert.equal(scenario.helper.state.a11yCalls, 0);
  assert.equal(scenario.helper.calls.filter(call => call.method === 'accessibility_tree').length, 0);
  assert.equal(scenario.helper.calls.filter(call => call.method === 'observe_fused').length, 0);
  const observationCaptures = scenario.helper.calls.filter(call => call.method === 'capture' && !Array.isArray(call.params.annotations));
  assert.ok(observationCaptures.length >= 4);
  assert.ok(observationCaptures.every(call => call.params.includeOcr === true));

  assert.deepEqual(scenario.result.actions.map(item => item.mode), ['physical', 'physical', 'physical']);
  assert.deepEqual(scenario.result.actions.map(item => item.targeting), ['ocr_id', 'raw_coord', 'ocr_id']);

  const actionEvents = scenario.traceEvents.filter(event => event.event === 'action');
  assert.deepEqual(actionEvents.map(event => event.targeting), ['ocr_id', 'raw_coord', 'ocr_id']);
  assert.ok(actionEvents.every(event => event.executionMode === 'physical'));

  const observeEvents = scenario.traceEvents.filter(event => event.event === 'observe');
  assert.ok(observeEvents.length >= 1);
  for (const event of observeEvents) {
    assert.equal(event.a11ySkipReason, 'grounding_mode_vision');
    assert.equal(event.a11yCount, 0);
  }

  assert.deepEqual(scenario.result.grounding, {
    mode: 'vision',
    a11yEnabled: false,
    a11yElementsObserved: 0,
    screenOnly: true,
  });
  assert.equal(scenario.result.metrics.counts.axFallbackCount, 0);
  assert.equal(scenario.result.metrics.counts.targeting.a11yId, 0);
  assert.equal(scenario.result.metrics.counts.targeting.ocrId, 2);
  assert.equal(scenario.result.metrics.counts.targeting.rawCoord, 1);

  const prompt = scenario.gateway.systemText();
  assert.match(prompt, /VISION-ONLY MODE/);
  assert.match(prompt, /Accessibility tree is disabled/);
});

test('vision-only mode refuses verification before observation or dispatch', async t => {
  const scenario = await runScenario(t, {
    script: [],
    taskOptions: {
      groundingMode: 'vision',
      verify: [{ text: 'Submit' }],
      background: false,
    },
  });

  assert.equal(scenario.thrown, null);
  assert.equal(scenario.result.completed, false);
  assert.equal(scenario.result.stopReason, 'verification_unavailable');
  assert.equal(scenario.result.effect, 'not_dispatched');
  assert.deepEqual(scenario.result.grounding, {
    mode: 'vision',
    a11yEnabled: false,
    a11yElementsObserved: 0,
    screenOnly: true,
  });
  assert.equal(scenario.gateway.requests.length, 0);
  const sideEffectCalls = scenario.helper.calls.filter(call =>
    ['accessibility_tree', 'capture', 'perform_action'].includes(call.method));
  assert.deepEqual(sideEffectCalls, []);
});

test('a11y grounding discloses screenOnly when the observed accessibility tree is empty', async t => {
  const scenario = await runScenario(t, {
    helperOptions: { elements: [] },
    script: [
      { name: 'finish', input: { completed: true, answer: 'empty a11y tree observed' } },
    ],
    taskOptions: { groundingMode: 'a11y', background: false },
  });

  assert.equal(scenario.thrown, null);
  assert.equal(scenario.result.completed, true);
  assert.ok(scenario.helper.state.a11yCalls >= 1);
  assert.deepEqual(scenario.result.grounding, {
    mode: 'a11y',
    a11yEnabled: true,
    a11yElementsObserved: 0,
    screenOnly: true,
  });
});

test('annotate writes only the saved PNG, resolves fresh element bounds, and fails closed for stale targets', async t => {
  const scenario = await runScenario(t, {
    helperOptions: {
      accessibilityTree: ({ callIndex, base }) => {
        if (callIndex === 1) return base;
        if (callIndex === 2) {
          return {
            ...base,
            elements: base.elements.map(el => (el.id === 'e1'
              ? { ...el, center: { x: 550, y: 325 }, bounds: { x: 500, y: 300, width: 100, height: 50 } }
              : el)),
          };
        }
        return { ...base, elements: base.elements.filter(el => el.id !== 'e1') };
      },
    },
    script: [
      {
        name: 'annotate',
        input: {
          annotations: [
            { elementId: 'e1', label: 'Save target' },
            { box: { x: 10, y: 20, width: 100, height: 80 }, label: 'Region' },
          ],
        },
      },
      { name: 'observe', input: { windowId: 20 } },
      { name: 'annotate', input: { annotations: [{ elementId: 'e1', label: 'Moved target' }] } },
      { name: 'observe', input: { windowId: 20 } },
      { name: 'annotate', input: { annotations: [{ elementId: 'e1', label: 'Gone target' }] } },
      { name: 'finish', input: { completed: true, answer: 'annotations checked' } },
    ],
    taskOptions: { background: false },
  });

  assert.equal(scenario.thrown, null);
  const annotationCaptures = scenario.helper.calls.filter(call =>
    call.method === 'capture' && Array.isArray(call.params.annotations));
  assert.equal(annotationCaptures.length, 2, 'stale target must fail before capture');

  const first = annotationCaptures[0].params;
  assert.equal(first.annotations.length, 2);
  assert.equal(first.annotations[0].label, 'Save target');
  approx(first.annotations[0].box.x, 250 / 600 * 1000, 0.05, 'first x');
  approx(first.annotations[0].box.y, 200 / 500 * 1000, 0.05, 'first y');
  approx(first.annotations[0].box.width, 100 / 600 * 1000, 0.05, 'first width');
  approx(first.annotations[0].box.height, 50 / 500 * 1000, 0.05, 'first height');
  assert.deepEqual(first.annotations[1].box, { x: 10, y: 20, width: 100, height: 80 });
  assert.equal(first.annotations[1].label, 'Region');

  const second = annotationCaptures[1].params;
  assert.equal(second.annotations.length, 1);
  assert.equal(second.annotations[0].label, 'Moved target');
  approx(second.annotations[0].box.x, 400 / 600 * 1000, 0.05, 'refreshed x');
  assert.ok(second.annotations[0].box.x > first.annotations[0].box.x + 200, 'annotate must use fresh bounds, not stale ones');

  assert.equal(path.basename(first.outputPath), `${scenario.trace.id}-annotated-1.png`);
  assert.equal(path.basename(second.outputPath), `${scenario.trace.id}-annotated-2.png`);
  assert.notEqual(first.outputPath, second.outputPath);
  for (const file of [first.outputPath, second.outputPath]) {
    const bytes = await readFile(file);
    assert.ok(bytes.subarray(0, 8).equals(PNG_SIGNATURE), `${file} must be a PNG`);
  }

  assert.equal(scenario.result.annotations.length, 2);
  assert.equal(scenario.result.annotations[0].count, 2);
  assert.deepEqual(scenario.result.annotations[0].labels, ['Save target', 'Region']);
  assert.equal(scenario.result.annotations[1].count, 1);
  assert.deepEqual(scenario.result.annotations[1].labels, ['Moved target']);

  const annotateEvents = scenario.traceEvents.filter(event => event.event === 'annotate');
  assert.equal(annotateEvents.length, 2);
  assert.ok(annotateEvents.every(event => event.verified === true));

  const toolTexts = scenario.gateway.toolTexts();
  assert.ok(toolTexts.some(text => text.includes('Verified 2 numbered marker(s)')));
  assert.ok(toolTexts.some(text => text.includes('Annotation target "e1" not found in latest accessibility snapshot.')));

  const overlayCalls = scenario.helper.calls.filter(call =>
    ['overlay_show', 'overlay_hide', 'guide_show', 'guide_clear'].includes(call.method));
  assert.deepEqual(overlayCalls, []);
  assert.equal(scenario.helper.state.overlayVisible, false);
  assert.equal(scenario.helper.state.guideVisible, false);
  assert.ok(scenario.helper.calls.some(call => call.method === 'task_end'));
  assert.ok(scenario.helper.calls.filter(call => call.method === 'capture').every(call => !call.params.cursorOverlay));
});

test('guide_step mounts markers resolved from fresh observation and clears overlays at handoff', async t => {
  const scenario = await runScenario(t, {
    script: [
      {
        name: 'guide_step',
        input: {
          markers: [{ elementId: 'e1', title: 'Click Save', instruction: 'Press Save' }],
          banner: 'Step A',
          waitMode: 'none',
        },
      },
      {
        name: 'guide_step',
        input: {
          markers: [{ box: { x: 100, y: 200, width: 50, height: 60 }, title: 'Next' }],
          banner: 'Step B',
          waitMode: 'visual_change',
          timeoutMs: 1000,
        },
      },
      { name: 'finish', input: { completed: true, answer: 'guided' } },
    ],
    taskOptions: { guideMode: 'copilot', showIndicator: false, background: false },
  });

  assert.equal(scenario.thrown, null);
  assert.equal(scenario.result.completed, true);
  const guideShows = scenario.helper.calls.filter(call => call.method === 'guide_show');
  assert.equal(guideShows.length, 2);
  assert.equal(guideShows[0].params.windowId, 20);
  assert.equal(guideShows[0].params.banner, 'Step A');
  assert.equal(guideShows[0].params.markers.length, 1);
  approx(guideShows[0].params.markers[0].box.x, 250 / 600 * 1000, 0.05, 'guide marker x');
  approx(guideShows[0].params.markers[0].box.y, 200 / 500 * 1000, 0.05, 'guide marker y');
  assert.deepEqual(guideShows[1].params.markers[0].box, { x: 100, y: 200, width: 50, height: 60 });

  assert.ok(scenario.helper.state.guideClears >= 2);
  assert.equal(scenario.helper.state.guideVisible, false);
  assert.equal(scenario.helper.state.overlayVisible, false);
  assert.equal(scenario.helper.state.overlayShows, 0);
  assert.equal(scenario.performActions.every(item => item.action === 'wait_for_visual'), true);
  assert.equal(scenario.performActions.filter(item => ['click', 'ax_press', 'type_text', 'hotkey'].includes(item.action)).length, 0);
  assert.equal(scenario.helper.state.focusedWindowId, 10);

  const guideEvents = scenario.traceEvents.filter(event => event.event === 'guide_step');
  assert.equal(guideEvents.length, 2);
  assert.deepEqual(guideEvents.map(event => event.waitMode), ['none', 'visual_change']);
  assert.ok(guideEvents.every(event => event.shown === true));

  const toolTexts = scenario.gateway.toolTexts();
  assert.ok(toolTexts.some(text => text.includes('guide_step completed (1 markers, advance=shown)')));
  assert.ok(toolTexts.some(text => text.includes('guide_step completed (1 markers, advance=visual_change)')));
});

test('recording virtual cursor is drawn only into captured frames and temporary frames are cleaned up', async t => {
  const scenario = await runScenario(t, {
    script: [
      { name: 'recording', input: { action: 'start' } },
      { name: 'click', input: { elementId: 'e1', x: 900, y: 900 } },
      { name: 'recording', input: { action: 'stop' } },
      { name: 'finish', input: { completed: true, answer: 'recorded' } },
    ],
    taskOptions: {
      recordVideo: { mode: 'manual', format: 'html', showCursor: true, showActionHud: true },
      background: false,
    },
  });

  assert.equal(scenario.thrown, null);
  assert.equal(scenario.result.completed, true);
  assert.equal(scenario.result.recording?.format, 'html');
  assert.ok(scenario.result.recording?.path);
  const html = await readFile(scenario.result.recording.path, 'utf8');
  assert.ok(html.includes('AAP Computer Use Recording Replay'));

  const frames = scenario.helper.calls.filter(call => call.method === 'capture' && call.params.cursorOverlay);
  assert.equal(frames.length, 3);
  assert.deepEqual(frames[0].params.cursorOverlay, {
    x: 500, y: 500, showCursor: true, showActionHud: true, button: 'left', ring: false, hudText: 'Recording Start',
  });
  assert.deepEqual(frames[1].params.cursorOverlay, {
    x: 500, y: 450, showCursor: true, showActionHud: true, button: 'left', ring: true, hudText: 'Click: Save',
  });
  assert.deepEqual(frames[2].params.cursorOverlay, {
    x: 500, y: 450, showCursor: true, showActionHud: true, button: 'left', ring: false, hudText: 'Recording Stop',
  });

  assert.deepEqual(scenario.performActions.map(item => item.action), ['ax_press']);
  assert.equal(scenario.helper.state.overlayShows, 0);
  assert.equal(scenario.helper.state.guideShows, 0);
  assert.equal(scenario.result.actions[0].mode, 'semantic_ax');

  const recordingsDir = path.join(scenario.dir, 'recordings');
  const entries = await readdir(recordingsDir);
  assert.ok(entries.some(item => item.endsWith('.html')), 'encoded HTML replay must exist');
  assert.equal(entries.filter(item => item.startsWith('.frames-')).length, 0, 'temporary frames directory must be removed');
});

import * as safetyGuard from "../safety-guard.mjs";

const DUAL_DISPLAYS = [
  { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 },
  { id: 2, isMain: false, bounds: { x: 1280, y: 0, width: 1920, height: 1080 }, pixelWidth: 1920, pixelHeight: 1080, scaleFactor: 1 },
];

// 逻辑点口径：bounds 为逻辑点，pixelWidth/Height = bounds × scaleFactor。
function w106Snapshot(overrides = {}) {
  return {
    platform: 'win32',
    coordinateUnit: 'logical_pt',
    displays: [
      { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 },
    ],
    focusedApp: 'Notes',
    focusedWindowId: 20,
    windows: [
      { windowId: 10, pid: 100, appName: 'Terminal', title: 'zsh', displayId: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, sensitive: false },
      { windowId: 20, pid: 200, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 100, y: 100, width: 600, height: 500 }, sensitive: false },
    ],
    ...overrides,
  };
}

// 真实 Windows Helper 构造：bounds 与物理像素同为 1920x1080，scaleFactor=1.25（DesktopHelper.EnumerateDisplays）。
function w106WindowsPhysicalSnapshot(overrides = {}) {
  return w106Snapshot({
    coordinateUnit: 'physical_px',
    displays: [
      { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, pixelWidth: 1920, pixelHeight: 1080, scaleFactor: 1.25 },
    ],
    ...overrides,
  });
}

test('W1-06 多屏歧义离线拦截：未指定屏幕、跨屏窗口与未知屏幕一律拒绝', () => {
  const single = w106Snapshot();
  assert.equal(safetyGuard.checkDisplayScope(single, { targetWindowId: 20 }).ok, true);

  const dual = w106Snapshot({ displays: DUAL_DISPLAYS });
  const ambiguous = safetyGuard.checkDisplayScope(dual, { targetWindowId: 20 });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, 'MULTI_DISPLAY_AMBIGUOUS');
  assert.deepEqual(ambiguous.candidateDisplayIds, [1, 2]);

  assert.equal(safetyGuard.checkDisplayScope(dual, { targetWindowId: 20, displayId: 1 }).ok, true);

  const mismatch = safetyGuard.checkDisplayScope(dual, { targetWindowId: 20, displayId: 2 });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'DISPLAY_MISMATCH');

  const unknown = safetyGuard.checkDisplayScope(dual, { targetWindowId: 20, displayId: 9 });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'DISPLAY_NOT_FOUND');

  const spanning = w106Snapshot({
    displays: DUAL_DISPLAYS,
    windows: [
      { windowId: 30, pid: 300, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 1000, y: 100, width: 800, height: 500 }, sensitive: false },
    ],
    focusedWindowId: 30,
  });
  assert.equal(safetyGuard.checkDisplayScope(spanning, { targetWindowId: 30 }).code, 'MULTI_DISPLAY_AMBIGUOUS');

  const offscreen = w106Snapshot({
    windows: [
      { windowId: 40, pid: 400, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 5000, y: 5000, width: 100, height: 100 }, sensitive: false },
    ],
    focusedWindowId: 40,
  });
  assert.equal(safetyGuard.checkDisplayScope(offscreen, { targetWindowId: 40 }).code, 'DISPLAY_MISMATCH');

  assert.equal(safetyGuard.checkDisplayScope(w106Snapshot({ displays: [] }), { targetWindowId: 20 }).code, 'DISPLAY_TOPOLOGY_UNKNOWN');
  assert.equal(safetyGuard.checkDisplayScope(dual, {}).code, 'MULTI_DISPLAY_AMBIGUOUS');
});

test('W1-06 DPI 口径：真实 Windows 物理像素回报不得误杀，非法实测值严禁代填（B3）', () => {
  // 真实 Windows Helper：bounds 与像素同为 1920x1080、scale=1.25，必须放行。
  const physical = safetyGuard.checkScaleConsistency(w106WindowsPhysicalSnapshot());
  assert.equal(physical.ok, true, '真实 Windows 物理像素回报不得被误杀');
  assert.equal(physical.coordinateUnit, 'physical_px');
  assert.deepEqual(physical.scaleFactors, [1.25]);

  // 逻辑点口径：pixel = bounds × scaleFactor。
  const logical = safetyGuard.checkScaleConsistency(w106Snapshot());
  assert.equal(logical.ok, true);
  assert.equal(logical.coordinateUnit, 'logical_pt');

  // 口径与实测值矛盾必须拒绝（物理像素口径下 pixel 不等于 bounds）。
  const wrongConvention = safetyGuard.checkScaleConsistency(w106WindowsPhysicalSnapshot({
    displays: [
      { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, pixelWidth: 2400, pixelHeight: 1350, scaleFactor: 1.25 },
    ],
  }));
  assert.equal(wrongConvention.ok, false);
  assert.equal(wrongConvention.code, 'SCALE_FACTOR_MISMATCH');

  // B3 反例：实测值缺失/非数字/非正/NaN/Infinity 一律显式拒绝，严禁代填期望值。
  const invalidDisplays = [
    { label: 'pixelWidth 缺失', display: { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, pixelHeight: 1080, scaleFactor: 1.25 } },
    { label: 'pixelWidth 非数字', display: { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, pixelWidth: 'bad', pixelHeight: 1080, scaleFactor: 1.25 } },
    { label: 'pixelHeight 为 0', display: { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, pixelWidth: 1920, pixelHeight: 0, scaleFactor: 1.25 } },
    { label: 'pixelWidth 为负', display: { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, pixelWidth: -1920, pixelHeight: 1080, scaleFactor: 1.25 } },
    { label: 'pixelWidth NaN', display: { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, pixelWidth: Number.NaN, pixelHeight: 1080, scaleFactor: 1.25 } },
    { label: 'pixelHeight Infinity', display: { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, pixelWidth: 1920, pixelHeight: Number.POSITIVE_INFINITY, scaleFactor: 1.25 } },
    { label: 'scaleFactor 字符串', display: { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, pixelWidth: 1920, pixelHeight: 1080, scaleFactor: '1.25' } },
    { label: 'scaleFactor 缺失', display: { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, pixelWidth: 1920, pixelHeight: 1080 } },
    { label: 'bounds 宽度非正', display: { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 0, height: 1080 }, pixelWidth: 1920, pixelHeight: 1080, scaleFactor: 1.25 } },
  ];
  for (const { label, display } of invalidDisplays) {
    const verdict = safetyGuard.checkScaleConsistency(w106WindowsPhysicalSnapshot({ displays: [display] }));
    assert.equal(verdict.ok, false, `${label} 必须拒绝`);
    assert.equal(verdict.code, 'DISPLAY_METRICS_INVALID', `${label} 必须显式报非法实测值`);
  }

  // 口径未知不得猜测。
  const unknownUnit = safetyGuard.checkScaleConsistency(w106Snapshot({ coordinateUnit: undefined }));
  assert.equal(unknownUnit.ok, false);
  assert.equal(unknownUnit.code, 'COORDINATE_UNIT_UNKNOWN');

  assert.equal(
    safetyGuard.checkScaleConsistency(w106Snapshot({ displays: DUAL_DISPLAYS }), { displayId: 7 }).code,
    'DISPLAY_NOT_FOUND',
  );
});

test('W1-06 同名目标窗口歧义离线拦截：多候选必须拒绝并列出候选', () => {
  const unique = safetyGuard.checkAmbiguousTargetWindow(w106Snapshot(), { targetApp: 'Notes' });
  assert.equal(unique.ok, true);
  assert.equal(unique.window.windowId, 20);

  const duplicated = w106Snapshot({
    windows: [
      { windowId: 20, pid: 200, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 100, y: 100, width: 600, height: 500 }, sensitive: false },
      { windowId: 21, pid: 201, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 200, y: 200, width: 600, height: 500 }, sensitive: false },
    ],
    focusedWindowId: 20,
  });
  const ambiguous = safetyGuard.checkAmbiguousTargetWindow(duplicated, { targetApp: 'Notes' });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, 'AMBIGUOUS_TARGET_WINDOW');
  assert.deepEqual(ambiguous.candidateWindowIds, [20, 21]);

  assert.equal(safetyGuard.checkAmbiguousTargetWindow(duplicated, { targetApp: 'Notes', targetWindowId: 21 }).ok, true);
  assert.equal(safetyGuard.checkAmbiguousTargetWindow(duplicated, { targetApp: 'Notes', targetWindowId: 99 }).code, 'TARGET_WINDOW_NOT_FOUND');
  assert.equal(safetyGuard.checkAmbiguousTargetWindow(w106Snapshot(), { targetApp: 'Calculator' }).code, 'TARGET_WINDOW_NOT_FOUND');
  assert.equal(safetyGuard.checkAmbiguousTargetWindow(w106Snapshot(), { targetApp: 'Notes', targetTitle: 'Other' }).code, 'TARGET_WINDOW_NOT_FOUND');
});

test('W1-06 组合校验：显式 windowId 与 app/title/displayId 矛盾一律拒绝，并向下传递唯一窗口（B2）', () => {
  const ok = safetyGuard.checkCoordinateGrounding(w106Snapshot(), { targetApp: 'Notes', targetWindowId: 20, displayId: 1 });
  assert.equal(ok.ok, true);
  assert.equal(ok.window.windowId, 20);

  // B2 反例 1：显式 windowId 与同时传入的 app 矛盾。
  const appConflict = safetyGuard.checkCoordinateGrounding(w106Snapshot(), { targetWindowId: 20, targetApp: 'Terminal' });
  assert.equal(appConflict.ok, false);
  assert.equal(appConflict.code, 'TARGET_WINDOW_CONSTRAINT_MISMATCH');
  assert.equal(appConflict.effect, 'not_dispatched');

  // B2 反例 2：显式 windowId 与同时传入的 title 矛盾。
  const titleConflict = safetyGuard.checkCoordinateGrounding(w106Snapshot(), { targetWindowId: 20, targetTitle: 'zsh' });
  assert.equal(titleConflict.ok, false);
  assert.equal(titleConflict.code, 'TARGET_WINDOW_CONSTRAINT_MISMATCH');

  // B2 反例 3：显式 windowId 与 displayId 矛盾。
  const displayConflict = safetyGuard.checkCoordinateGrounding(w106Snapshot({ displays: DUAL_DISPLAYS }), { targetWindowId: 20, displayId: 2 });
  assert.equal(displayConflict.ok, false);
  assert.equal(displayConflict.code, 'DISPLAY_MISMATCH');

  // B2 反例 4：单窗口解析也必须把唯一窗口传给后续校验（窗口越界时不得放行）。
  const offscreen = w106Snapshot({
    windows: [
      { windowId: 20, pid: 200, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 5000, y: 5000, width: 100, height: 100 }, sensitive: false },
    ],
    focusedWindowId: 20,
  });
  assert.equal(safetyGuard.checkCoordinateGrounding(offscreen, { targetApp: 'Notes' }).code, 'DISPLAY_MISMATCH');

  // 组合校验必须复用同一 DPI 口径判定。
  const physical = safetyGuard.checkCoordinateGrounding(w106WindowsPhysicalSnapshot(), { targetApp: 'Notes', targetWindowId: 20 });
  assert.equal(physical.ok, true);

  const ambiguous = safetyGuard.checkCoordinateGrounding(w106Snapshot({
    windows: [
      { windowId: 20, pid: 200, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 100, y: 100, width: 600, height: 500 }, sensitive: false },
      { windowId: 21, pid: 201, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 200, y: 200, width: 600, height: 500 }, sensitive: false },
    ],
    focusedWindowId: 20,
  }), { targetApp: 'Notes' });
  assert.equal(ambiguous.code, 'AMBIGUOUS_TARGET_WINDOW');
  assert.equal(ambiguous.effect, 'not_dispatched');
});

test('W1-06 R3 B2：窗口声明显示器不一致、重复窗口 ID、非法矩形与越界目标坐标一律拒绝', () => {
  const windowOn = (overrides = {}) => ({
    windowId: 20, pid: 200, appName: 'Notes', title: 'Memo', displayId: 1,
    bounds: { x: 100, y: 100, width: 600, height: 500 }, sensitive: false, ...overrides,
  });

  // ① 唯一显示器 id=1 且未显式传 displayId，但窗口自称在 display 2
  const wrongDisplay = w106Snapshot({ windows: [windowOn({ displayId: 2 })], focusedWindowId: 20 });
  const mismatch = safetyGuard.checkDisplayScope(wrongDisplay, { targetWindowId: 20 });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'DISPLAY_MISMATCH');
  assert.equal(mismatch.effect, 'not_dispatched');

  // ② 重复窗口 ID 严禁静默取首项
  const duplicated = w106Snapshot({
    windows: [windowOn(), windowOn({ pid: 201, bounds: { x: 200, y: 200, width: 600, height: 500 } })],
    focusedWindowId: 20,
  });
  assert.equal(safetyGuard.checkDisplayScope(duplicated, { targetWindowId: 20 }).code, 'DUPLICATE_WINDOW_ID');
  assert.equal(safetyGuard.checkAmbiguousTargetWindow(duplicated, { targetApp: 'Notes' }).code, 'DUPLICATE_WINDOW_ID');
  assert.equal(safetyGuard.checkCoordinateGrounding(duplicated, { targetApp: 'Notes' }).code, 'DUPLICATE_WINDOW_ID');

  // ③ 负宽/负高/非正尺寸/非有限矩形一律拒绝
  for (const bounds of [
    { x: 100, y: 100, width: -600, height: 500 },
    { x: 100, y: 100, width: 600, height: 0 },
    { x: 100, y: 100, width: Number.NaN, height: 500 },
    { x: 100, y: 100, width: '600', height: 500 },
  ]) {
    const snapshot = w106Snapshot({ windows: [windowOn({ bounds })], focusedWindowId: 20 });
    const verdict = safetyGuard.checkDisplayScope(snapshot, { targetWindowId: 20 });
    assert.equal(verdict.ok, false, `bounds=${JSON.stringify(bounds)} 必须拒绝`);
    assert.equal(verdict.code, 'WINDOW_BOUNDS_INVALID');
  }

  // 目标坐标越界 / 非有限一律拒绝，界内坐标放行
  assert.equal(
    safetyGuard.checkDisplayScope(w106Snapshot(), { targetWindowId: 20, point: { x: 5000, y: 5000 } }).code,
    'TARGET_POINT_OUT_OF_DISPLAY',
  );
  assert.equal(
    safetyGuard.checkDisplayScope(w106Snapshot(), { targetWindowId: 20, point: { x: Number.NaN, y: 10 } }).code,
    'TARGET_POINT_OUT_OF_DISPLAY',
  );
  assert.equal(safetyGuard.checkDisplayScope(w106Snapshot(), { targetWindowId: 20, point: { x: 400, y: 300 } }).ok, true);
});

test('W1-06 R3 B3：显式非法坐标单位不得被合法来源覆盖；多来源冲突必须显式报错', () => {
  const physical = w106WindowsPhysicalSnapshot();

  // 任意来源显式给出非法值（null / '' / 'unknown' 等）必须立刻拒绝，不得被其他合法来源覆盖
  for (const bad of [null, '', 'unknown', 'px', 123]) {
    assert.equal(
      safetyGuard.checkScaleConsistency(physical, { coordinateUnit: bad }).code,
      'COORDINATE_UNIT_INVALID',
      `options.coordinateUnit=${JSON.stringify(bad)} 必须拒绝`,
    );
    assert.equal(
      safetyGuard.checkScaleConsistency({ ...physical, coordinateUnit: bad }).code,
      'COORDINATE_UNIT_INVALID',
      `snapshot.coordinateUnit=${JSON.stringify(bad)} 必须拒绝`,
    );
    assert.equal(
      safetyGuard.checkScaleConsistency({ ...physical, displays: [{ ...physical.displays[0], coordinateUnit: bad }] }).code,
      'COORDINATE_UNIT_INVALID',
      `display.coordinateUnit=${JSON.stringify(bad)} 必须拒绝`,
    );
  }
  const mixedInvalid = safetyGuard.checkScaleConsistency({ ...physical, coordinateUnit: null }, { coordinateUnit: 'physical_px' });
  assert.equal(mixedInvalid.ok, false);
  assert.equal(mixedInvalid.code, 'COORDINATE_UNIT_INVALID');

  // 多来源均合法但相互冲突必须显式报错并如实上报全部单位
  const conflict = safetyGuard.checkScaleConsistency(physical, { coordinateUnit: 'logical_pt' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'COORDINATE_UNIT_CONFLICT');
  assert.deepEqual([...conflict.declaredUnits].sort(), ['logical_pt', 'physical_px']);

  // 逐屏混合单位同样必须显式冲突
  const perDisplay = safetyGuard.checkScaleConsistency(w106Snapshot({
    displays: [
      { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2, coordinateUnit: 'logical_pt' },
      { id: 2, isMain: false, bounds: { x: 1280, y: 0, width: 1920, height: 1080 }, pixelWidth: 1920, pixelHeight: 1080, scaleFactor: 1, coordinateUnit: 'physical_px' },
    ],
  }));
  assert.equal(perDisplay.ok, false);
  assert.equal(perDisplay.code, 'COORDINATE_UNIT_CONFLICT');

  // 键未提供（undefined）仍按未声明处理，不算显式非法
  const none = safetyGuard.checkScaleConsistency(w106Snapshot({
    coordinateUnit: undefined,
    displays: [{ id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 }],
  }));
  assert.equal(none.ok, false);
  assert.equal(none.code, 'COORDINATE_UNIT_UNKNOWN');
});

test('W1-06 R4 P1 B2-B：目标点必须严格落入目标屏边界，而非拓扑中任意一块屏', () => {
  const dual = w106Snapshot({
    displays: DUAL_DISPLAYS,
    windows: [
      { windowId: 20, pid: 200, appName: 'Notes', title: 'Memo', displayId: 2, bounds: { x: 1400, y: 100, width: 600, height: 500 }, sensitive: false },
    ],
    focusedWindowId: 20,
  });

  // 显式 displayId=2 但点在屏 1：必须拒绝（不得只校验「落入任意一块屏」）
  const crossScreen = safetyGuard.checkDisplayScope(dual, { displayId: 2, targetWindowId: 20, point: { x: 400, y: 300 } });
  assert.equal(crossScreen.ok, false);
  assert.equal(crossScreen.code, 'TARGET_POINT_OUT_OF_DISPLAY');
  assert.equal(crossScreen.effect, 'not_dispatched');

  // 点在目标屏内才放行
  assert.equal(safetyGuard.checkDisplayScope(dual, { displayId: 2, targetWindowId: 20, point: { x: 1500, y: 300 } }).ok, true);

  // 目标窗口在屏 2、未显式传 displayId 时，点在屏 1 同样必须拒绝
  const byWindow = safetyGuard.checkDisplayScope(dual, { targetWindowId: 20, point: { x: 400, y: 300 } });
  assert.equal(byWindow.ok, false);
  assert.equal(byWindow.code, 'TARGET_POINT_OUT_OF_DISPLAY');

  // 单屏场景仍按该屏边界校验
  assert.equal(safetyGuard.checkDisplayScope(w106Snapshot(), { targetWindowId: 20, point: { x: 400, y: 300 } }).ok, true);
  assert.equal(
    safetyGuard.checkDisplayScope(w106Snapshot(), { targetWindowId: 20, point: { x: 5000, y: 5000 } }).code,
    'TARGET_POINT_OUT_OF_DISPLAY',
  );
});

test('W1-06 R4 P1 B2-A：重复 display.id 必须在三处入口显式拒绝（严禁 find 静默命中首项）', () => {
  const duplicatedDisplays = [
    { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 },
    { id: 1, isMain: false, bounds: { x: 1280, y: 0, width: 1920, height: 1080 }, pixelWidth: 1920, pixelHeight: 1080, scaleFactor: 1 },
  ];
  const snapshot = w106Snapshot({ displays: duplicatedDisplays });

  const scope = safetyGuard.checkDisplayScope(snapshot, { displayId: 1, targetWindowId: 20 });
  assert.equal(scope.ok, false);
  assert.equal(scope.code, 'DUPLICATE_DISPLAY_ID');
  assert.deepEqual(scope.duplicateDisplayIds, [1]);

  const scale = safetyGuard.checkScaleConsistency(snapshot);
  assert.equal(scale.ok, false);
  assert.equal(scale.code, 'DUPLICATE_DISPLAY_ID');

  const combined = safetyGuard.checkCoordinateGrounding(snapshot, { targetApp: 'Notes', targetWindowId: 20, displayId: 1 });
  assert.equal(combined.ok, false);
  assert.equal(combined.code, 'DUPLICATE_DISPLAY_ID');

  // 无显式 displayId 的入口同样必须拒绝
  assert.equal(safetyGuard.checkDisplayScope(snapshot, {}).code, 'DUPLICATE_DISPLAY_ID');
  assert.equal(safetyGuard.checkCoordinateGrounding(snapshot, { targetApp: 'Notes' }).code, 'DUPLICATE_DISPLAY_ID');
});

test('W1-06 R4 P2 B3-A：display.bounds.x / bounds.y 必须为有限 number', () => {
  for (const bounds of [
    { x: Number.NaN, y: 0, width: 1920, height: 1080 },
    { x: 0, y: Number.POSITIVE_INFINITY, width: 1920, height: 1080 },
    { x: '0', y: 0, width: 1920, height: 1080 },
    { x: 0, y: null, width: 1920, height: 1080 },
  ]) {
    const snapshot = w106WindowsPhysicalSnapshot({
      displays: [{ id: 1, isMain: true, bounds, pixelWidth: 1920, pixelHeight: 1080, scaleFactor: 1.25 }],
    });
    const verdict = safetyGuard.checkScaleConsistency(snapshot);
    assert.equal(verdict.ok, false, `bounds=${JSON.stringify(bounds)} 必须拒绝`);
    assert.equal(verdict.code, 'DISPLAY_METRICS_INVALID');
  }
  assert.equal(safetyGuard.checkScaleConsistency(w106WindowsPhysicalSnapshot()).ok, true);
});

test('W1-06 R5 P1 B2-A：display.id 严格类型与规范化去重（null/undefined/跨类型同值）', () => {
  assert.equal(safetyGuard.DESKTOP_GROUNDING_GUARD_CODES.DUPLICATE_DISPLAY_ID, 'DUPLICATE_DISPLAY_ID');

  const makeSnapshot = displays => w106Snapshot({ displays });
  const base = (id) => ({ id, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 });

  for (const displays of [
    [base(1), base(null), base(null)],
    [base(1), base(undefined), base(undefined)],
    [base(1), base(1)],
    [base(1), base('1')],
    [base('1'), base(' 1 ')],
    [base(''), base(1)],
    [base(Number.NaN), base(1)],
    [base(1.5), base(2)],
  ]) {
    const snapshot = makeSnapshot(displays);
    for (const [label, verdict] of [
      ['checkDisplayScope', safetyGuard.checkDisplayScope(snapshot, {})],
      ['checkScaleConsistency', safetyGuard.checkScaleConsistency(snapshot)],
      ['checkCoordinateGrounding', safetyGuard.checkCoordinateGrounding(snapshot, { targetApp: 'Notes' })],
    ]) {
      assert.equal(verdict.ok, false, `${label} 必须拒绝 displays=${JSON.stringify(displays.map(d => d.id))}`);
      assert.equal(verdict.code, 'DUPLICATE_DISPLAY_ID', `${label} 必须报 DUPLICATE_DISPLAY_ID`);
    }
  }
});

test('W1-06 R5 P1 B2-B + P2：非枚举 point 透传、半开区间点边界、严格 number bounds 与指标校验优先', () => {
  // 1) 组合入口显式透传 Object.defineProperty 定义的非枚举 point
  const snapshot = w106Snapshot({
    displays: [
      { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 },
      { id: 2, isMain: false, bounds: { x: 1280, y: 0, width: 1920, height: 1080 }, pixelWidth: 1920, pixelHeight: 1080, scaleFactor: 1 },
    ],
    windows: [
      { windowId: 20, pid: 200, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 100, y: 100, width: 600, height: 500 }, sensitive: false },
    ],
    focusedWindowId: 20,
  });
  const options = { targetWindowId: 20, targetApp: 'Notes', displayId: 1 };
  Object.defineProperty(options, 'point', { enumerable: false, value: { x: 400, y: 300 } });
  // point 落在 display 2（显式 displayId=1）之外 → 不得因丢失 point 而放行
  const crossPoint = safetyGuard.checkCoordinateGrounding(snapshot, {
    targetWindowId: 20,
    targetApp: 'Notes',
    displayId: 2,
    ...{},
  });
  // displayId=2 与窗口矛盾应拒绝；换用同屏窗口校验非枚举 point 在屏内通过 / 屏外拒绝
  assert.equal(crossPoint.ok, false);

  const dualNoWindow = w106Snapshot({
    displays: snapshot.displays,
    windows: [
      { windowId: 20, pid: 200, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 100, y: 100, width: 600, height: 500 }, sensitive: false },
    ],
    focusedWindowId: 20,
  });
  const inboundsOptions = { displayId: 1, targetWindowId: 20, targetApp: 'Notes' };
  Object.defineProperty(inboundsOptions, 'point', { enumerable: false, value: { x: 400, y: 300 } });
  assert.equal(safetyGuard.checkCoordinateGrounding(dualNoWindow, inboundsOptions).ok, true);

  const outOfBoundsOptions = { displayId: 1, targetWindowId: 20, targetApp: 'Notes' };
  Object.defineProperty(outOfBoundsOptions, 'point', { enumerable: false, value: { x: 1500, y: 300 } });
  const outVerdict = safetyGuard.checkCoordinateGrounding(dualNoWindow, outOfBoundsOptions);
  assert.equal(outVerdict.ok, false, '非枚举 point 落在其他屏时必须被拒绝');
  assert.equal(outVerdict.code, 'TARGET_POINT_OUT_OF_DISPLAY');

  // 2) 半开区间点入屏判定：1×1 探针不得把屏边界小数像素误拒
  const negativeDisplay = w106Snapshot({
    displays: [{ id: 1, isMain: true, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, pixelWidth: 1920, pixelHeight: 1080, scaleFactor: 1 }],
    windows: [],
  });
  assert.equal(safetyGuard.checkDisplayScope(negativeDisplay, { point: { x: -0.4, y: 540 } }).ok, true, '(-0.4, 540) 必须落入 [-1920, 0)');
  assert.equal(safetyGuard.checkDisplayScope(negativeDisplay, { point: { x: -1920, y: 0 } }).ok, true, '左/上边界包含');
  assert.equal(safetyGuard.checkDisplayScope(negativeDisplay, { point: { x: 0, y: 540 } }).code, 'TARGET_POINT_OUT_OF_DISPLAY', '右边界不包含');
  assert.equal(safetyGuard.checkDisplayScope(negativeDisplay, { point: { x: -1920.5, y: 540 } }).code, 'TARGET_POINT_OUT_OF_DISPLAY');

  // 3) 独立入口校验 bounds.x/bounds.y 必须严格 typeof number，拒绝字符串拼接
  for (const bounds of [
    { x: '100', y: 0, width: 1280, height: 800 },
    { x: 0, y: '100', width: 1280, height: 800 },
  ]) {
    const bad = w106Snapshot({ displays: [{ id: 1, isMain: true, bounds, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 }] });
    const verdict = safetyGuard.checkDisplayScope(bad, {});
    assert.equal(verdict.ok, false, `bounds=${JSON.stringify(bounds)} 必须拒绝`);
    assert.equal(verdict.code, 'DISPLAY_METRICS_INVALID');
  }

  // 4) 组合入口先校指标合法性再判屏匹配：非法 bounds + 冲突 displayId 报 DISPLAY_METRICS_INVALID
  const badMetrics = w106Snapshot({
    displays: [{ id: 1, isMain: true, bounds: { x: '0', y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 }],
    windows: [
      { windowId: 20, pid: 200, appName: 'Notes', title: 'Memo', displayId: 2, bounds: { x: 100, y: 100, width: 600, height: 500 }, sensitive: false },
    ],
    focusedWindowId: 20,
  });
  const combinedBad = safetyGuard.checkCoordinateGrounding(badMetrics, { targetWindowId: 20, displayId: 1 });
  assert.equal(combinedBad.ok, false);
  assert.equal(combinedBad.code, 'DISPLAY_METRICS_INVALID');
});

test('W1-06 R6 P1 B2-B：组合入口单次快照非枚举 point/displayId，抛错 getter 与 { toString: null } 结构化拒绝', () => {
  const dual = w106Snapshot({
    displays: [
      { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 },
      { id: 2, isMain: false, bounds: { x: 1280, y: 0, width: 1920, height: 1080 }, pixelWidth: 1920, pixelHeight: 1080, scaleFactor: 1 },
    ],
    windows: [
      { windowId: 20, pid: 200, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 100, y: 100, width: 600, height: 500 }, sensitive: false },
    ],
    focusedWindowId: 20,
  });

  // 非枚举 displayId 与 point 必须被单次捕获并透传
  const opts = { targetWindowId: 20, targetApp: 'Notes' };
  Object.defineProperty(opts, 'displayId', { enumerable: false, value: 2 });
  Object.defineProperty(opts, 'point', { enumerable: false, value: { x: 100, y: 100 } });
  const nonEnum = safetyGuard.checkCoordinateGrounding(dual, opts);
  assert.equal(nonEnum.ok, false, '非枚举 displayId=2 与 point 落在屏 2 之外必须拒绝');
  assert.equal(nonEnum.code, 'TARGET_POINT_OUT_OF_DISPLAY');
  const hiddenDisplayOnly = { targetWindowId: 20, targetApp: 'Notes' };
  Object.defineProperty(hiddenDisplayOnly, 'displayId', { enumerable: false, value: 2 });
  const hiddenDisplayVerdict = safetyGuard.checkCoordinateGrounding(dual, hiddenDisplayOnly);
  assert.equal(hiddenDisplayVerdict.ok, false, '非枚举 displayId=2 与窗口所在屏 1 矛盾必须拒绝');
  assert.equal(hiddenDisplayVerdict.code, 'DISPLAY_MISMATCH');

  // 双读 getter：options.point 与 point.x 均只读一次且取首次值
  let pointReads = 0;
  let xReads = 0;
  const point = {};
  Object.defineProperty(point, 'x', { enumerable: true, get() { xReads += 1; return xReads === 1 ? 1500 : 999999; } });
  Object.defineProperty(point, 'y', { enumerable: true, value: 300 });
  const getterOpts = { targetWindowId: 20, targetApp: 'Notes', displayId: 1 };
  Object.defineProperty(getterOpts, 'point', {
    enumerable: true,
    get() { pointReads += 1; return pointReads === 1 ? point : { x: 999999, y: 999999 }; },
  });
  // displayId=1 但首帧 point.x=1500（落在屏 2）→ 拒绝；若非单次快照可能被二次读覆盖
  const getterVerdict = safetyGuard.checkCoordinateGrounding(dual, getterOpts);
  assert.equal(getterVerdict.ok, false);
  assert.equal(getterVerdict.code, 'TARGET_POINT_OUT_OF_DISPLAY');
  assert.equal(pointReads, 1, 'options.point 只读一次');
  assert.equal(xReads, 1, 'point.x 只读一次');

  // 抛错 getter 必须结构化拒绝而非抛未捕获异常
  const throwingPoint = { targetWindowId: 20, targetApp: 'Notes', displayId: 1 };
  Object.defineProperty(throwingPoint, 'point', { enumerable: true, get() { throw new Error('point getter exploded'); } });
  const throwingPointVerdict = safetyGuard.checkCoordinateGrounding(dual, throwingPoint);
  assert.equal(throwingPointVerdict.ok, false);
  // R8 C3：抛错 point 在两入口统一 INVALID_TARGET_OPTIONS（不再与 DISPLAY_METRICS_INVALID 分裂）。
  assert.equal(throwingPointVerdict.code, 'INVALID_TARGET_OPTIONS');
  const throwingPointScope = safetyGuard.checkDisplayScope(dual, throwingPoint);
  assert.equal(throwingPointScope.ok, false);
  assert.equal(throwingPointScope.code, throwingPointVerdict.code, '两入口抛错 point 口径必须一致');

  const throwingX = { targetWindowId: 20, targetApp: 'Notes', displayId: 1, point: {} };
  Object.defineProperty(throwingX.point, 'x', { enumerable: true, get() { throw new Error('x getter exploded'); } });
  const throwingXVerdict = safetyGuard.checkDisplayScope(dual, throwingX);
  assert.equal(throwingXVerdict.ok, false);
  assert.equal(throwingXVerdict.code, 'TARGET_POINT_OUT_OF_DISPLAY');

  const throwingDisplay = { targetWindowId: 20, targetApp: 'Notes' };
  Object.defineProperty(throwingDisplay, 'displayId', { enumerable: true, get() { throw new Error('displayId getter exploded'); } });
  const throwingDisplayVerdict = safetyGuard.checkCoordinateGrounding(dual, throwingDisplay);
  assert.equal(throwingDisplayVerdict.ok, false);

  // display.id 抛错 getter / { toString: null } / Object.create(null) 结构化拒绝
  const throwingIdDisplay = { isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 };
  Object.defineProperty(throwingIdDisplay, 'id', { enumerable: true, get() { throw new Error('id getter exploded'); } });
  const nullProtoDisplay = Object.create(null);
  nullProtoDisplay.id = { toString: null };
  nullProtoDisplay.bounds = { x: 0, y: 0, width: 1280, height: 800 };
  for (const badDisplay of [throwingIdDisplay, nullProtoDisplay]) {
    const snap = w106Snapshot({ displays: [badDisplay] });
    for (const verdict of [
      safetyGuard.checkDisplayScope(snap, {}),
      safetyGuard.checkScaleConsistency(snap),
      safetyGuard.checkCoordinateGrounding(snap, { targetApp: 'Notes' }),
    ]) {
      assert.equal(verdict.ok, false, '畸形 display 必须结构化拒绝');
      assert.equal(verdict.code, 'DUPLICATE_DISPLAY_ID');
    }
  }
});

test('W1-06 R7 P1-4：继承越界 point 两入口口径一致、display.id 单次快照、非法 id 失败返回可 JSON 序列化', () => {
  const dual = w106Snapshot({
    displays: [
      { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 },
      { id: 2, isMain: false, bounds: { x: 1280, y: 0, width: 1920, height: 1080 }, pixelWidth: 1920, pixelHeight: 1080, scaleFactor: 1 },
    ],
  });

  // 1) 原型链继承的越界 point：独立入口与组合入口必须一致拒绝（绝不允许一拒一放）
  const inheritedPoint = Object.create({ point: { x: 99999, y: 99999 } });
  inheritedPoint.displayId = 1;
  const scopeInherited = safetyGuard.checkDisplayScope(dual, inheritedPoint);
  const combinedInherited = safetyGuard.checkCoordinateGrounding(dual, inheritedPoint);
  assert.equal(scopeInherited.ok, false, '独立入口必须拒绝继承 point');
  assert.equal(combinedInherited.ok, false, '组合入口必须拒绝继承 point');
  assert.equal(scopeInherited.code, 'INVALID_TARGET_OPTIONS');
  assert.equal(scopeInherited.code, combinedInherited.code, '两入口口径必须一致');

  // 2) point.x 原型继承：两入口同样一致拒绝
  const protoX = Object.create({ x: 99999 });
  protoX.y = 300;
  const protoXOptions = { displayId: 1, point: protoX };
  const scopeProtoX = safetyGuard.checkDisplayScope(dual, protoXOptions);
  const combinedProtoX = safetyGuard.checkCoordinateGrounding(dual, protoXOptions);
  assert.equal(scopeProtoX.ok, false, '独立入口必须拒绝继承 point.x');
  assert.equal(combinedProtoX.ok, false, '组合入口必须拒绝继承 point.x');
  assert.equal(scopeProtoX.code, combinedProtoX.code, '继承 point.x 两入口口径必须一致');
  assert.equal(scopeProtoX.code, 'INVALID_TARGET_OPTIONS');

  // 3) 非枚举越界 point 与抛错 getter：组合入口结构化拒绝，不抛未捕获异常
  const nonEnum = { displayId: 1, targetWindowId: 20, targetApp: 'Notes' };
  Object.defineProperty(nonEnum, 'point', { enumerable: false, value: { x: 99999, y: 99999 } });
  assert.equal(safetyGuard.checkCoordinateGrounding(dual, nonEnum).code, 'TARGET_POINT_OUT_OF_DISPLAY');
  const throwing = { displayId: 1, targetWindowId: 20, targetApp: 'Notes' };
  Object.defineProperty(throwing, 'point', { enumerable: true, get() { throw new Error('point getter exploded'); } });
  assert.equal(safetyGuard.checkCoordinateGrounding(dual, throwing).ok, false);

  // 4) display.id 入口单次快照：getter 漂移不得被二次读取
  let idReads = 0;
  const drift = { isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 };
  Object.defineProperty(drift, 'id', { enumerable: true, get() { idReads += 1; return idReads === 1 ? 1 : 2; } });
  const driftSnapshot = w106Snapshot({
    displays: [drift, { id: 2, isMain: false, bounds: { x: 1280, y: 0, width: 1920, height: 1080 }, pixelWidth: 1920, pixelHeight: 1080, scaleFactor: 1 }],
  });
  const driftVerdict = safetyGuard.checkDisplayScope(driftSnapshot, { displayId: 1 });
  assert.equal(idReads, 1, 'display.id 每入口只读一次');
  assert.equal(driftVerdict.ok, true);
  assert.equal(driftVerdict.displayId, 1, '必须采用首读快照值');

  // 5) 非法 display.id：Symbol / BigInt / 无原型对象 / NaN / 空串 三入口结构化拒绝且失败返回可 JSON 序列化
  for (const [label, badId] of [
    ['symbol', Symbol('disp')],
    ['bigint', 10n],
    ['nullproto', Object.create(null)],
    ['nan', Number.NaN],
    ['blank', '   '],
  ]) {
    const bad = { id: badId, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 };
    const snap = w106Snapshot({ displays: [bad] });
    for (const verdict of [
      safetyGuard.checkDisplayScope(snap, {}),
      safetyGuard.checkScaleConsistency(snap),
      safetyGuard.checkCoordinateGrounding(snap, { targetApp: 'Notes' }),
    ]) {
      assert.equal(verdict.ok, false, `${label} 必须结构化拒绝`);
      assert.equal(verdict.code, 'DUPLICATE_DISPLAY_ID');
      assert.doesNotThrow(() => JSON.stringify(verdict), `${label} 失败返回必须 100% 可 JSON 序列化`);
    }
  }
});

test('W1-06 R8 C：windows 单次快照、displays 引用去重、point 错码统一与 BigInt 安全序列化', () => {
  const dual = w106Snapshot({
    displays: [
      { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 },
      { id: 2, isMain: false, bounds: { x: 1280, y: 0, width: 1920, height: 1080 }, pixelWidth: 1920, pixelHeight: 1080, scaleFactor: 1 },
    ],
  });

  // 1) windows getter 首读双窗、次读单窗：组合入口只读一次，必须报 AMBIGUOUS_TARGET_WINDOW
  let windowReads = 0;
  const drifting = { ...dual };
  Object.defineProperty(drifting, 'windows', {
    enumerable: true,
    get() {
      windowReads += 1;
      return windowReads === 1
        ? [
          { windowId: 30, pid: 300, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 0, y: 0, width: 400, height: 300 }, sensitive: false },
          { windowId: 31, pid: 301, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 0, y: 0, width: 400, height: 300 }, sensitive: false },
        ]
        : [{ windowId: 30, pid: 300, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 0, y: 0, width: 400, height: 300 }, sensitive: false }];
    },
  });
  const ambiguous = safetyGuard.checkCoordinateGrounding(drifting, { targetApp: 'Notes', targetTitle: 'Memo' });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, 'AMBIGUOUS_TARGET_WINDOW', '次读单窗不得漏报歧义');
  assert.equal(windowReads, 1, 'windows 只读一次');

  // windows getter 抛错：结构化拒绝，绝不外泄异常
  const throwingWindows = { ...dual };
  Object.defineProperty(throwingWindows, 'windows', { enumerable: true, get() { throw new Error('windows getter exploded'); } });
  for (const verdict of [
    safetyGuard.checkCoordinateGrounding(throwingWindows, { targetApp: 'Notes' }),
    safetyGuard.checkDisplayScope(throwingWindows, {}),
    safetyGuard.checkAmbiguousTargetWindow(throwingWindows, { targetApp: 'Notes' }),
  ]) {
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, 'INVALID_TARGET_OPTIONS');
  }

  // 2) displays 复用同一对象引用（id getter 每次递增）：立即拒绝，每个屏对象只读一次
  let idReads = 0;
  const reused = { isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 };
  Object.defineProperty(reused, 'id', { enumerable: true, get() { idReads += 1; return idReads; } });
  const reusedSnapshot = w106Snapshot({ displays: [reused, reused] });
  for (const run of [
    () => safetyGuard.checkDisplayScope(reusedSnapshot, {}),
    () => safetyGuard.checkCoordinateGrounding(reusedSnapshot, { targetApp: 'Notes' }),
    () => safetyGuard.checkScaleConsistency(reusedSnapshot),
  ]) {
    idReads = 0;
    const verdict = run();
    assert.equal(verdict.ok, false, '重复屏引用必须拒绝');
    assert.equal(verdict.code, 'DUPLICATE_DISPLAY_ID');
    // R9 C：重复引用查重在读取任何屏属性之前完成，拒绝时零属性读取。
    assert.equal(idReads, 0, '重复屏引用必须零属性读取即拒绝');
  }

  // 3) BigInt / Symbol 拒绝返回必须 100% 可 JSON.stringify
  const bigPoint = { displayId: 1, point: { x: 1n, y: 2 } };
  const bigDisplay = { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2, coordinateUnit: 5n };
  for (const verdict of [
    safetyGuard.checkDisplayScope(dual, bigPoint),
    safetyGuard.checkCoordinateGrounding(dual, bigPoint),
    safetyGuard.checkScaleConsistency(w106Snapshot({ displays: [bigDisplay] })),
    safetyGuard.checkCoordinateGrounding(w106Snapshot({ displays: [bigDisplay] }), { targetApp: 'Notes' }),
  ]) {
    assert.equal(verdict.ok, false);
    assert.doesNotThrow(() => JSON.stringify(verdict), '拒绝返回必须可 JSON.stringify');
  }
});

test('W1-06 R9 C/P2：同名窗 getter 退化与缩短 displays 绕过去重归零；Symbol 目标与 sanitizeForJson 数组边界', () => {
  const spawnOptions = { windowsHide: true };
  const baseDisplay = { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 };
  const snapWith = windows => w106Snapshot({ windows });

  // 1) 同名第二窗 appName / title 为 accessor getter：绝不置占位值后放行首窗，直接结构化拒绝
  for (const field of ['appName', 'title']) {
    const first = { windowId: 30, pid: 300, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 0, y: 0, width: 400, height: 300 }, sensitive: false };
    const second = { windowId: 31, pid: 301, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 0, y: 0, width: 400, height: 300 }, sensitive: false };
    let reads = 0;
    Object.defineProperty(second, field, { enumerable: true, get() { reads += 1; return field === 'appName' ? 'Notes' : 'Memo'; } });
    const snap = snapWith([first, second]);
    for (const verdict of [
      safetyGuard.checkCoordinateGrounding(snap, { targetApp: 'Notes' }),
      safetyGuard.checkDisplayScope(snap, {}),
      safetyGuard.checkAmbiguousTargetWindow(snap, { targetApp: 'Notes' }),
    ]) {
      assert.equal(verdict.ok, false, `同名窗 ${field} getter 必须结构化拒绝`);
      assert.equal(verdict.code, 'INVALID_TARGET_OPTIONS');
      assert.doesNotThrow(() => JSON.stringify(verdict));
    }
    assert.equal(reads, 0, `${field} getter 绝不得被调用`);
  }
  // 非字符串 appName（Symbol / null 原型对象）同样结构化拒绝
  for (const bad of [Symbol('app'), Object.create(null)]) {
    const snap = snapWith([{ windowId: 30, pid: 300, appName: bad, title: 'Memo', displayId: 1, bounds: { x: 0, y: 0, width: 400, height: 300 }, sensitive: false }]);
    const verdict = safetyGuard.checkCoordinateGrounding(snap, { targetApp: 'Notes' });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, 'INVALID_TARGET_OPTIONS');
  }

  // 2) displays 第 1 屏 id getter 内缩短原数组（length=1）：仍必须按冻结 refs 识别 [d, d] 重复引用
  let idReads = 0;
  const rawDisplays = [];
  const reused = { isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 };
  Object.defineProperty(reused, 'id', { enumerable: true, get() { idReads += 1; rawDisplays.length = 1; return 1; } });
  rawDisplays.push(reused, reused);
  const shrinkSnapshot = w106Snapshot({ displays: rawDisplays });
  for (const verdict of [
    () => safetyGuard.checkDisplayScope(shrinkSnapshot, {}),
    () => safetyGuard.checkCoordinateGrounding(shrinkSnapshot, { targetApp: 'Notes' }),
    () => safetyGuard.checkScaleConsistency(shrinkSnapshot),
  ]) {
    idReads = 0;
    const res = verdict();
    assert.equal(res.ok, false, '缩短原数组不得绕过重复屏去重');
    assert.equal(res.code, 'DUPLICATE_DISPLAY_ID');
    assert.equal(idReads, 0, '重复引用在任何属性读取前即拒绝');
  }

  // 3) P2：Symbol / null 原型对象目标、应用名、窗口 ID 一律结构化拒绝，不外泄 TypeError
  for (const bad of [Symbol('target'), Object.create(null)]) {
    const targetVerdicts = [
      () => safetyGuard.checkCoordinateGrounding(w106Snapshot(), { targetApp: bad }),
      () => safetyGuard.checkCoordinateGrounding(w106Snapshot(), { targetTitle: bad }),
      () => safetyGuard.checkCoordinateGrounding(w106Snapshot(), { targetWindowId: bad }),
      () => safetyGuard.checkDisplayScope(w106Snapshot(), { targetWindowId: bad }),
      () => safetyGuard.evaluateBackgroundAction(bad, {}),
      () => safetyGuard.evaluateBackgroundHelperCall('perform_action', { action: bad }),
      () => safetyGuard.createBackgroundForegroundRequiredError(bad, '', {}),
    ];
    for (const run of targetVerdicts) {
      assert.doesNotThrow(run, '绝不外泄 Cannot convert a Symbol value to a string');
      const res = run();
      if (typeof res?.ok === 'boolean') {
        assert.equal(res.ok, false, 'Symbol / null 原型目标必须结构化拒绝');
      } else {
        assert.equal(res?.code, 'BACKGROUND_FOREGROUND_REQUIRED');
      }
    }
    // checkFocusScope 对非字符串 targetApp 不得抛错（过滤为空允许列表）
    assert.doesNotThrow(() => safetyGuard.checkFocusScope(w106Snapshot(), { targetApp: bad }));
  }

  // 4) P2：sanitizeForJson 数组边界——稀疏洞 / BigInt / Symbol / getter / 循环引用恒为纯 JSON 且不抛
  const cyclicArr = [1];
  cyclicArr.push(cyclicArr);
  const hostileArr = [];
  hostileArr.length = 4;
  hostileArr[1] = 2n;
  hostileArr[2] = Symbol('s');
  Object.defineProperty(hostileArr, '3', { enumerable: true, get() { throw new Error('arr getter'); } });
  const sanitized = safetyGuard.sanitizeForJson({ hostileArr, cyclicArr });
  assert.doesNotThrow(() => JSON.stringify(sanitized), 'sanitizeForJson 数组输出必须可 JSON 序列化');
  assert.equal(Array.isArray(sanitized.hostileArr), true);
  assert.equal(sanitized.hostileArr[0], null, '稀疏洞补 null');
  assert.equal(sanitized.hostileArr[1], '2n');
  assert.equal(sanitized.hostileArr[2], 'Symbol(s)');
  assert.equal(sanitized.hostileArr[3], '[accessor]', 'accessor 绝不执行，占位');
  assert.equal(sanitized.cyclicArr[1], '[circular]');

  // 5) P2：审计 params.action 单次描述符读取与类型判断（非字符串 / 抛错一律 ok:false，不外泄）
  const throwingAction = {};
  Object.defineProperty(throwingAction, 'action', { enumerable: true, get() { throw new Error('action getter'); } });
  for (const params of [
    { action: Symbol('click') },
    { action: Object.create(null) },
    throwingAction,
  ]) {
    const audit = safetyGuard.auditBackgroundInterference(
      [{ method: 'perform_action', params }],
      { spawnOptions },
    );
    assert.equal(audit.ok, false, '非法 action 必须计违例');
    assert.equal(audit.counts.unknown_effect, 1);
    assert.doesNotThrow(() => JSON.stringify(audit));
  }
});
