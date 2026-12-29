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

function w106Snapshot(overrides = {}) {
  return {
    platform: "win32",
    displays: [
      { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 },
    ],
    focusedApp: "Notes",
    focusedWindowId: 20,
    windows: [
      { windowId: 10, pid: 100, appName: "Terminal", title: "zsh", displayId: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, sensitive: false },
      { windowId: 20, pid: 200, appName: "Notes", title: "Memo", displayId: 1, bounds: { x: 100, y: 100, width: 600, height: 500 }, sensitive: false },
    ],
    ...overrides,
  };
}

test('W1-06 多屏歧义离线拦截：未指定屏幕、跨屏窗口与未知屏幕一律拒绝', () => {
  const single = w106Snapshot();
  assert.equal(safetyGuard.checkDisplayScope(single, { targetWindowId: 20 }).ok, true);

  const dual = w106Snapshot({ displays: DUAL_DISPLAYS });
  const ambiguous = safetyGuard.checkDisplayScope(dual, { targetWindowId: 20 });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, 'MULTI_DISPLAY_AMBIGUOUS');
  assert.deepEqual(ambiguous.candidateDisplayIds, [1, 2]);

  const explicit = safetyGuard.checkDisplayScope(dual, { targetWindowId: 20, displayId: 1 });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.displayId, 1);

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
  const spanned = safetyGuard.checkDisplayScope(spanning, { targetWindowId: 30 });
  assert.equal(spanned.ok, false);
  assert.equal(spanned.code, 'MULTI_DISPLAY_AMBIGUOUS');

  const offscreen = w106Snapshot({
    windows: [
      { windowId: 40, pid: 400, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 5000, y: 5000, width: 100, height: 100 }, sensitive: false },
    ],
    focusedWindowId: 40,
  });
  assert.equal(safetyGuard.checkDisplayScope(offscreen, { targetWindowId: 40 }).code, 'DISPLAY_MISMATCH');

  const noTopology = w106Snapshot({ displays: [] });
  assert.equal(safetyGuard.checkDisplayScope(noTopology, { targetWindowId: 20 }).code, 'DISPLAY_TOPOLOGY_UNKNOWN');

  // 无目标窗口且多屏时必须显式指定屏幕。
  assert.equal(safetyGuard.checkDisplayScope(dual, {}).code, 'MULTI_DISPLAY_AMBIGUOUS');
});

test('W1-06 DPI 缩放离线拦截：逻辑尺寸与像素尺寸不一致必须拒绝', () => {
  const consistent = safetyGuard.checkScaleConsistency(w106Snapshot());
  assert.equal(consistent.ok, true);
  assert.deepEqual(consistent.scaleFactors, [2]);

  const wrongPixels = w106Snapshot({
    displays: [
      { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 1280, pixelHeight: 800, scaleFactor: 2 },
    ],
  });
  const mismatch = safetyGuard.checkScaleConsistency(wrongPixels);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'SCALE_FACTOR_MISMATCH');
  assert.equal(mismatch.displayId, 1);

  const missingScale = w106Snapshot({
    displays: [{ id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 } }],
  });
  assert.equal(safetyGuard.checkScaleConsistency(missingScale).code, 'SCALE_FACTOR_MISMATCH');

  const unknownDisplay = safetyGuard.checkScaleConsistency(w106Snapshot({ displays: DUAL_DISPLAYS }), { displayId: 7 });
  assert.equal(unknownDisplay.ok, false);
  assert.equal(unknownDisplay.code, 'DISPLAY_NOT_FOUND');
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

test('W1-06 组合坐标接地护栏：任一子护栏失败即拒绝且不派发', () => {
  const ok = safetyGuard.checkCoordinateGrounding(w106Snapshot(), { targetApp: 'Notes', targetWindowId: 20, displayId: 1 });
  assert.equal(ok.ok, true);

  const dual = w106Snapshot({ displays: DUAL_DISPLAYS });
  assert.equal(safetyGuard.checkCoordinateGrounding(dual, { targetWindowId: 20 }).code, 'MULTI_DISPLAY_AMBIGUOUS');
  assert.equal(
    safetyGuard.checkCoordinateGrounding(w106Snapshot({
      displays: [{ id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 1280, pixelHeight: 800, scaleFactor: 2 }],
    }), { targetWindowId: 20 }).code,
    'SCALE_FACTOR_MISMATCH',
  );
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
