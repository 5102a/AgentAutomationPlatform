import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createDesktopHelperFacade, runDesktopAgentTask } from '../agent-loop.mjs';
import * as helperClientModule from '../helper-client.mjs';
import * as setupWindowsModule from '../setup-windows.mjs';
import { installMacosHelper } from '../scripts/install-macos-helper.mjs';
import * as safetyGuard from '../safety-guard.mjs';
import { buildDesktopSystemPrompt } from '../tools-schema.mjs';
import { createDesktopTrace } from '../trace.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HELPER_WIN_DIR = path.resolve(HERE, '..', 'helper-win');
const BACKGROUND_SAFE_ACTIONS = new Set(['wait', 'ax_press', 'ax_set_value', 'ax_expand', 'ax_collapse', 'ax_toggle', 'ax_select']);

function collectToolResultTexts(requests) {
  const texts = new Set();
  for (const body of requests) {
    for (const message of body.messages || []) {
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (block?.type !== 'tool_result') continue;
        for (const sub of block.content || []) {
          if (sub?.type === 'text') texts.add(sub.text);
        }
      }
    }
  }
  return [...texts];
}

async function startMockGateway(t, script) {
  const requests = [];
  const server = createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200);
      res.end();
      return;
    }
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      requests.push(body);
      const turn = requests.length - 1;
      const step = script[turn] || { name: 'finish', input: { completed: false, answer: 'test finished' } };
      const content = step.content || [{ type: 'tool_use', id: `tu_${turn + 1}`, name: step.name, input: step.input }];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: `m_${turn + 1}`,
        type: 'message',
        role: 'assistant',
        content,
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 10 },
      }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return {
    port: server.address().port,
    requests,
    toolTexts: () => collectToolResultTexts(requests),
  };
}

function createFakeHelper(dir, { unsupportedActions = [] } = {}) {
  const calls = [];
  const elements = [
    { id: 'e1', role: 'button', title: 'Save', automationId: 'saveBtn', value: '', enabled: true, sensitive: false, center: { x: 400, y: 325 }, normX: 500, normY: 450, bounds: { x: 350, y: 300, width: 100, height: 50 } },
    { id: 'e2', role: 'text_field', title: 'Value', automationId: 'valueField', value: '', enabled: true, sensitive: false, center: { x: 400, y: 400 }, normX: 500, normY: 600, bounds: { x: 300, y: 375, width: 200, height: 50 } },
    { id: 'e3', role: 'check_box', title: 'Auto', automationId: 'autoToggle', value: '', toggleState: 'off', enabled: true, sensitive: false, center: { x: 350, y: 475 }, normX: 450, normY: 750, bounds: { x: 325, y: 450, width: 50, height: 50 } },
    { id: 'e4', role: 'static_text', title: 'Label', automationId: 'labelText', value: '', enabled: true, sensitive: false, center: { x: 400, y: 525 }, normX: 500, normY: 850, bounds: { x: 350, y: 500, width: 100, height: 50 } },
  ];
  const windows = [
    { windowId: 10, pid: 100, appName: 'Terminal', title: 'zsh', displayId: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, sensitive: false },
    { windowId: 20, pid: 200, appName: 'Notes', title: 'Memo', displayId: 1, bounds: { x: 100, y: 100, width: 600, height: 500 }, sensitive: false },
  ];
  const state = { focusedWindowId: 10, cursor: { x: 111, y: 222 } };

  const snapshot = () => {
    const focused = windows.find(w => w.windowId === state.focusedWindowId);
    return {
      platform: 'win32',
      displays: [{ id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 } }],
      focusedApp: focused?.appName,
      focusedWindowId: state.focusedWindowId,
      focusedPid: focused?.pid,
      cursor: { ...state.cursor },
      windows: windows.map(w => ({ ...w, focused: w.windowId === state.focusedWindowId })),
    };
  };

  const helper = {
    calls,
    state,
    onEvent: () => () => {},
    async call(method, params = {}) {
      calls.push({ method, params: { ...params } });
      if (method === 'health') {
        return { capabilities: { backgroundAx: true, overlayAnnotations: false, safetyMonitor: true } };
      }
      if (method === 'task_begin') return { taskId: params.taskId, active: true, revoked: false };
      if (method === 'task_end' || method === 'task_revoke') return {};
      if (method === 'list_windows') return snapshot();
      if (method === 'overlay_show') return { shown: true };
      if (method === 'overlay_update' || method === 'overlay_hide') return {};
      if (method === 'accessibility_tree') {
        const win = windows.find(w => w.windowId === params.windowId) || windows.find(w => w.windowId === state.focusedWindowId);
        return {
          windowId: win?.windowId,
          pid: win?.pid,
          windowTitle: win?.title,
          windowBounds: win?.bounds,
          generation: 7,
          elements: elements.map(el => ({ ...el })),
        };
      }
      if (method === 'capture') {
        const win = windows.find(w => w.windowId === params.windowId);
        return {
          mode: win ? 'window' : 'full',
          imageWidth: win?.bounds?.width || 1280,
          imageHeight: win?.bounds?.height || 800,
          logicalBounds: win?.bounds || { x: 0, y: 0, width: 1280, height: 800 },
          base64: 'AA==',
          mimeType: 'image/jpeg',
          path: path.join(dir, `capture-${calls.length}.jpg`),
        };
      }
      if (method === 'perform_action') {
        const action = params.action;
        if (unsupportedActions.includes(action)) {
          const err = new Error(`UIA pattern unsupported in synthetic helper: ${action}`);
          err.code = 'A11Y_ACTION_UNSUPPORTED';
          throw err;
        }
        if (action === 'focus_app') {
          const target = params.windowId !== undefined
            ? windows.find(w => w.windowId === params.windowId)
            : windows.find(w => String(w.appName).toLowerCase() === String(params.appName || '').toLowerCase());
          if (target) state.focusedWindowId = target.windowId;
        } else if (action === 'focus_pid') {
          const target = windows.find(w => w.pid === params.pid);
          if (target) state.focusedWindowId = target.windowId;
        } else if (action === 'move') {
          state.cursor = { x: params.x, y: params.y };
        } else if (['click', 'double_click', 'right_click', 'scroll'].includes(action) && typeof params.x === 'number' && typeof params.y === 'number') {
          state.cursor = { x: params.x, y: params.y };
        } else if (action === 'ax_set_value') {
          const el = elements.find(item => item.id === params.elementId);
          if (el) el.value = String(params.text ?? '');
        } else if (action === 'ax_toggle') {
          const el = elements.find(item => item.id === params.elementId);
          if (el) el.toggleState = el.toggleState === 'on' ? 'off' : 'on';
        }
        return { ok: true, cursor: { ...state.cursor }, note: `synthetic:${action}` };
      }
      return {};
    },
  };
  return helper;
}

async function runScenario(t, { script, unsupportedActions = [], taskOptions = {} }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-cu-bg-zero-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gateway = await startMockGateway(t, script);
  const helper = createFakeHelper(dir, { unsupportedActions });
  const trace = await createDesktopTrace(dir, { tool: 'desktop_task' });
  let result = null;
  let thrown = null;
  try {
    result = await runDesktopAgentTask({
      helper,
      config: { gatewayUrl: `http://127.0.0.1:${gateway.port}`, model: 'test-model', screenshotRoot: dir, stateDir: dir },
      authToken: 'test',
      trace,
      goal: 'Background isolation synthetic probe',
      targetApp: 'Notes',
      background: true,
      showIndicator: false,
      maxSteps: 8,
      timeoutMs: 15_000,
      ...taskOptions,
    });
  } catch (err) {
    thrown = err;
  }
  const performActions = helper.calls.filter(call => call.method === 'perform_action').map(call => call.params);
  return { dir, gateway, helper, result, thrown, performActions };
}

test('background policy explicitly declares allowed Accessibility actions and rejects every foreground-only action fail-closed', () => {
  assert.equal(typeof safetyGuard.evaluateBackgroundAction, 'function', 'safety-guard must export evaluateBackgroundAction');
  assert.ok(Array.isArray(safetyGuard.BACKGROUND_AX_ACTION_NAMES), 'safety-guard must export BACKGROUND_AX_ACTION_NAMES');
  assert.ok(safetyGuard.BACKGROUND_FOREGROUND_ONLY_ACTIONS, 'safety-guard must export BACKGROUND_FOREGROUND_ONLY_ACTIONS');

  const allowed = [
    ['wait', {}],
    ['click', { elementId: 'e1' }],
    ['click', { elementId: 'e1', axAction: 'toggle', targetState: 'on' }],
    ['type_text', { elementId: 'e2', text: 'abc' }],
    ...['ax_press', 'ax_set_value', 'ax_expand', 'ax_collapse', 'ax_toggle', 'ax_select'].map(action => [action, { elementId: action === 'ax_set_value' ? 'e2' : 'e3', text: 'abc' }]),
  ];
  for (const [action, input] of allowed) {
    const verdict = safetyGuard.evaluateBackgroundAction(action, input);
    assert.equal(verdict.ok, true, `${action} ${JSON.stringify(input)} should be background-safe`);
  }

  const denied = [
    ['click', { x: 500, y: 500 }],
    ['click', { elementId: 't1' }],
    ['click', { elementId: 'e1', clickType: 'double_click' }],
    ['click', { elementId: 'e1', button: 'right' }],
    ['double_click', { elementId: 'e1' }],
    ['right_click', { elementId: 'e1' }],
    ['type_text', { text: 'abc' }],
    ['type_text', { elementId: 't1', text: 'abc' }],
    ['type_text', { elementId: 'e2', text: 'abc', submit: true }],
    ['focus_app', { appName: 'Notes' }],
    ['open_app', { appName: 'Calculator' }],
    ['clipboard_read', {}],
    ['clipboard_write', { text: 'secret' }],
    ['hotkey', { keys: ['ctrl', 's'] }],
    ['scroll', { deltaY: 240 }],
    ['drag', { x: 1, y: 1, endX: 2, endY: 2 }],
    ['drag_path', { points: [{ x: 1, y: 1 }, { x: 2, y: 2 }] }],
    ['key_hold', { key: 'w' }],
    ['mouse_move_relative', { dx: 10, dy: 0 }],
    ['window_manage', { action: 'restore' }],
    ['show_desktop', {}],
    ['ax_press', {}],
  ];
  for (const [action, input] of denied) {
    const verdict = safetyGuard.evaluateBackgroundAction(action, input);
    assert.equal(verdict.ok, false, `${action} ${JSON.stringify(input)} must be rejected in background mode`);
    assert.equal(verdict.code, 'BACKGROUND_FOREGROUND_REQUIRED');
    assert.equal(verdict.foregroundOnly, true);
    assert.match(verdict.message, /BACKGROUND_FOREGROUND_REQUIRED/);
    assert.match(verdict.message, /No action was dispatched/);
    assert.ok(verdict.reason);
  }
  assert.equal(safetyGuard.BACKGROUND_FOREGROUND_ONLY_ACTIONS.clipboard_write.category, 'shared_clipboard');
  assert.equal(safetyGuard.BACKGROUND_FOREGROUND_ONLY_ACTIONS.focus_app.category, 'foreground_focus');
  assert.equal(safetyGuard.BACKGROUND_FOREGROUND_ONLY_ACTIONS.hotkey.category, 'physical_input');
});

test('background helper RPC boundary predicate blocks non-allowlisted perform_action and accepts strict AX/wait calls', () => {
  assert.equal(typeof safetyGuard.evaluateBackgroundHelperCall, 'function', 'safety-guard must export evaluateBackgroundHelperCall');
  for (const params of [
    { action: 'focus_app', appName: 'Notes' },
    { action: 'click', x: 10, y: 20 },
    { action: 'clipboard_read' },
    { action: 'hotkey', keys: ['ctrl', 's'] },
    { action: 'ax_press' },
    {},
  ]) {
    const verdict = safetyGuard.evaluateBackgroundHelperCall('perform_action', params);
    assert.equal(verdict.ok, false, `perform_action ${JSON.stringify(params)} must be blocked at helper boundary`);
    assert.equal(verdict.code, 'BACKGROUND_FOREGROUND_REQUIRED');
  }
  for (const params of [
    { action: 'ax_press', elementId: 'e1' },
    { action: 'ax_set_value', elementId: 'e2', text: 'abc' },
    { action: 'ax_expand', elementId: 'e3' },
    { action: 'wait', durationMs: 1 },
    { action: 'wait_for_visual' },
  ]) {
    const verdict = safetyGuard.evaluateBackgroundHelperCall('perform_action', params);
    assert.equal(verdict.ok, true, `perform_action ${JSON.stringify(params)} must pass helper boundary`);
  }
  assert.equal(safetyGuard.evaluateBackgroundHelperCall('list_windows', {}).ok, true);
  assert.equal(safetyGuard.evaluateBackgroundHelperCall('accessibility_tree', { windowId: 1 }).ok, true);
  assert.equal(safetyGuard.evaluateBackgroundHelperCall('capture', {}).ok, true);
});

test('background helper facade rejects foreground perform_action before calling fake helper or marking dispatch', async () => {
  assert.equal(typeof createDesktopHelperFacade, 'function', 'agent-loop must export createDesktopHelperFacade');
  const calls = [];
  const fakeClient = {
    onEvent: () => () => {},
    async call(method, params) {
      calls.push({ method, params: { ...params } });
      return { ok: true };
    },
  };
  let mutations = 0;
  const helper = createDesktopHelperFacade(fakeClient, {
    background: true,
    onBeforeFirstMutation: () => { mutations += 1; },
  });

  for (const params of [
    { action: 'focus_app', appName: 'Notes' },
    { action: 'click', x: 100, y: 200 },
    { action: 'clipboard_read' },
    { action: 'ax_press' },
  ]) {
    await assert.rejects(
      helper.call('perform_action', params),
      err => err.code === 'BACKGROUND_FOREGROUND_REQUIRED'
        && err.effect === 'not_dispatched'
        && /helper boundary blocked a non-background action/.test(err.message),
      `helper boundary must reject ${JSON.stringify(params)}`,
    );
  }
  assert.equal(calls.length, 0, 'rejected perform_action calls must never reach the helper client');
  assert.equal(mutations, 0, 'rejected perform_action calls must not mark the operation dispatched');
  assert.equal(helper.dispatchStarted, false);

  await helper.call('list_windows', {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'list_windows');
  assert.equal(mutations, 0);
  assert.equal(helper.dispatchStarted, false);

  await helper.call('perform_action', { action: 'ax_press', elementId: 'e1' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, 'perform_action');
  assert.equal(calls[1].params.action, 'ax_press');
  assert.equal(mutations, 1);
  assert.equal(helper.dispatchStarted, true);
});

test('foreground helper facade attaches expectedWindowId only to physical perform_action calls', async () => {
  const calls = [];
  const fakeClient = {
    onEvent: () => () => {},
    async call(method, params) {
      calls.push({ method, params: { ...params } });
      return { ok: true };
    },
  };
  let expected = 42;
  const helper = createDesktopHelperFacade(fakeClient, {
    background: false,
    getExpectedFocusWindowId: () => expected,
  });
  await helper.call('perform_action', { action: 'click', x: 10, y: 20 });
  await helper.call('perform_action', { action: 'type_text', text: 'hello' });
  await helper.call('perform_action', { action: 'ax_press', elementId: 'e1', windowId: 7 });
  await helper.call('perform_action', { action: 'wait', durationMs: 10 });
  await helper.call('perform_action', { action: 'click', x: 10, y: 20, expectedWindowId: 99 });
  assert.equal(calls[0].params.expectedWindowId, 42);
  assert.equal(calls[1].params.expectedWindowId, 42);
  assert.equal(calls[2].params.expectedWindowId, undefined);
  assert.equal(calls[3].params.expectedWindowId, undefined);
  assert.equal(calls[4].params.expectedWindowId, 99, 'explicit expectedWindowId must not be overwritten');
  expected = undefined;
  await helper.call('perform_action', { action: 'hotkey', keys: ['cmd', 'k'] });
  assert.equal(calls[5].params.expectedWindowId, undefined, 'no expected window when unknown');

  const backgroundCalls = [];
  const backgroundHelper = createDesktopHelperFacade({
    onEvent: () => () => {},
    async call(method, params) { backgroundCalls.push({ method, params: { ...params } }); return { ok: true }; },
  }, { background: true, getExpectedFocusWindowId: () => 42 });
  await backgroundHelper.call('perform_action', { action: 'ax_press', elementId: 'e1', windowId: 7 });
  assert.equal(backgroundCalls[0].params.expectedWindowId, undefined, 'background AX actions must never carry a foreground focus pin');
});

test('background mode system prompt explicitly declares foreground-only restrictions', () => {
  for (const prompt of [
    buildDesktopSystemPrompt({ background: true, platform: 'win32' }),
    buildDesktopSystemPrompt({ background: true, platform: 'win32', compact: true, toolset: 'core' }),
  ]) {
    assert.match(prompt, /BACKGROUND_FOREGROUND_REQUIRED/);
    assert.match(prompt, /background Accessibility actions/i);
  }
});

test('background mode suppresses the floating status indicator even when showIndicator is true', async t => {
  const scenario = await runScenario(t, {
    taskOptions: { showIndicator: true },
    script: [{ name: 'finish', input: { completed: true, answer: 'indicator suppressed' } }],
  });
  assert.equal(scenario.thrown, null);
  assert.equal(scenario.result.completed, true);
  assert.equal(scenario.helper.calls.some(call => call.method === 'overlay_show'), false, 'background mode must never show the status overlay');
  assert.equal(scenario.helper.calls.some(call => call.method === 'overlay_update'), false, 'background mode must never update the status overlay');
});

test('background mode rejects foreground-only guideMode and recordVideo options before observing or dispatching', async t => {
  for (const taskOptions of [{ guideMode: 'narrate' }, { guideMode: 'copilot' }, { recordVideo: { mode: 'manual' } }]) {
    const scenario = await runScenario(t, {
      taskOptions,
      script: [{ name: 'finish', input: { completed: false, answer: 'should not run model' } }],
    });
    assert.ok(scenario.thrown, `${JSON.stringify(taskOptions)} must be rejected in background mode`);
    assert.equal(scenario.thrown.code, 'BACKGROUND_FOREGROUND_REQUIRED', JSON.stringify(taskOptions));
    assert.equal(scenario.performActions.length, 0, `${JSON.stringify(taskOptions)} must not dispatch actions`);
    assert.equal(scenario.helper.calls.some(call => call.method === 'guide_show' || call.method === 'overlay_show'), false);
  }
});

test('background task allows only background UIA actions and never focuses, clicks physically, uses clipboard, or shows console overlay', async t => {
  const scenario = await runScenario(t, {
    script: [
      { name: 'click', input: { elementId: 'e1' } },
      { name: 'type_text', input: { elementId: 'e2', text: 'abc' } },
      { name: 'act_batch', input: { actions: [{ type: 'ax_toggle', elementId: 'e3', targetState: 'on' }] } },
      { name: 'finish', input: { completed: true, answer: 'background ax actions completed' } },
    ],
  });
  assert.equal(scenario.thrown, null);
  assert.equal(scenario.result.completed, true);
  assert.deepEqual(scenario.performActions.map(p => p.action), ['ax_press', 'ax_set_value', 'ax_toggle']);
  assert.ok(scenario.performActions.every(p => BACKGROUND_SAFE_ACTIONS.has(p.action)));
  assert.equal(scenario.helper.state.focusedWindowId, 10, 'background task must leave Terminal foreground');
  assert.deepEqual(scenario.helper.state.cursor, { x: 111, y: 222 }, 'background task must not move user cursor');
  const taskBegin = scenario.helper.calls.find(call => call.method === 'task_begin');
  assert.equal(taskBegin.params.safetyMonitor, false);
  assert.equal(scenario.helper.calls.some(call => call.method === 'overlay_show'), false);
  assert.equal(scenario.gateway.toolTexts().some(text => text.includes('BACKGROUND_FOREGROUND_REQUIRED')), false);
});

test('background raw coordinate click fails closed without focusing or injecting mouse input', async t => {
  const scenario = await runScenario(t, {
    script: [
      { name: 'click', input: { x: 500, y: 500 } },
      { name: 'finish', input: { completed: false, answer: 'blocked' } },
    ],
  });
  assert.equal(scenario.thrown, null);
  assert.equal(scenario.performActions.filter(p => p.action !== 'wait').length, 0, `no foreground/physical action may be dispatched: ${JSON.stringify(scenario.performActions)}`);
  assert.equal(scenario.helper.state.focusedWindowId, 10);
  assert.deepEqual(scenario.helper.state.cursor, { x: 111, y: 222 });
  assert.ok(scenario.gateway.toolTexts().some(text => text.includes('BACKGROUND_FOREGROUND_REQUIRED')));
});

test('background click on a non-pressable static text element fails closed instead of physical fallback', async t => {
  const scenario = await runScenario(t, {
    script: [
      { name: 'click', input: { elementId: 'e4' } },
      { name: 'finish', input: { completed: false, answer: 'blocked' } },
    ],
  });
  assert.equal(scenario.thrown, null);
  assert.equal(scenario.performActions.filter(p => p.action !== 'wait').length, 0, `static text click must not fall back physically: ${JSON.stringify(scenario.performActions)}`);
  assert.equal(scenario.helper.state.focusedWindowId, 10);
  assert.ok(scenario.gateway.toolTexts().some(text => text.includes('BACKGROUND_FOREGROUND_REQUIRED')));
});

test('background click on macOS-normalized contract roles (text_field) is blocked by the role guard', async t => {
  const scenario = await runScenario(t, {
    script: [
      { name: 'click', input: { elementId: 'e2' } },
      { name: 'finish', input: { completed: false, answer: 'blocked' } },
    ],
  });
  assert.equal(scenario.thrown, null);
  assert.equal(scenario.performActions.filter(p => p.action !== 'wait').length, 0, `text_field click must not fall back physically: ${JSON.stringify(scenario.performActions)}`);
  assert.equal(scenario.helper.state.focusedWindowId, 10);
  const texts = scenario.gateway.toolTexts();
  assert.ok(texts.some(text => text.includes('BACKGROUND_FOREGROUND_REQUIRED')));
  assert.ok(texts.some(text => text.includes('text_field')), `role guard must identify normalized text_field: ${texts.join('\n').slice(0, 800)}`);
});

test('background raw text entry and submit text entry fail closed without physical keyboard injection', async t => {
  const scenario = await runScenario(t, {
    script: [
      { name: 'type_text', input: { text: 'hello' } },
      { name: 'type_text', input: { elementId: 'e2', text: 'hello', submit: true } },
      { name: 'finish', input: { completed: false, answer: 'blocked' } },
    ],
  });
  assert.equal(scenario.thrown, null);
  assert.equal(scenario.performActions.filter(p => p.action !== 'wait').length, 0, `text entry must not fall back to physical keyboard: ${JSON.stringify(scenario.performActions)}`);
  assert.equal(scenario.helper.state.focusedWindowId, 10);
  assert.deepEqual(scenario.helper.state.cursor, { x: 111, y: 222 });
  assert.ok(scenario.gateway.toolTexts().some(text => text.includes('BACKGROUND_FOREGROUND_REQUIRED')));
});

test('background clipboard tool rejects both read and write without touching the shared clipboard', async t => {
  const scenario = await runScenario(t, {
    script: [
      { name: 'clipboard', input: { action: 'write', text: 'do-not-touch' } },
      { name: 'clipboard', input: { action: 'read' } },
      { name: 'finish', input: { completed: false, answer: 'blocked' } },
    ],
  });
  assert.equal(scenario.thrown, null);
  assert.equal(scenario.performActions.filter(p => p.action !== 'wait').length, 0, `clipboard actions must not be dispatched: ${JSON.stringify(scenario.performActions)}`);
  const texts = scenario.gateway.toolTexts();
  assert.ok(texts.some(text => text.includes('BACKGROUND_FOREGROUND_REQUIRED') && text.includes('clipboard')));
});

test('background focus_app tool and act_batch focus_app fail closed without switching foreground', async t => {
  const scenario = await runScenario(t, {
    script: [
      { name: 'focus_app', input: { appName: 'Notes' } },
      { name: 'act_batch', input: { actions: [{ type: 'focus_app', appName: 'Notes' }] } },
      { name: 'finish', input: { completed: false, answer: 'blocked' } },
    ],
  });
  assert.equal(scenario.thrown, null);
  assert.equal(scenario.performActions.filter(p => p.action !== 'wait').length, 0, `focus_app must not be dispatched: ${JSON.stringify(scenario.performActions)}`);
  assert.equal(scenario.helper.state.focusedWindowId, 10);
  assert.ok(scenario.gateway.toolTexts().some(text => text.includes('BACKGROUND_FOREGROUND_REQUIRED')));
});

test('background mode fails closed on ALL foreground-only tool families (hotkey/scroll/drag/key_hold/mouse_move_relative/show_desktop/window_manage)', async t => {
  const scenario = await runScenario(t, {
    script: [
      { name: 'hotkey', input: { keys: ['ctrl', 's'] } },
      { name: 'scroll', input: { deltaY: 240 } },
      { name: 'drag', input: { x: 10, y: 10, endX: 20, endY: 20 } },
      { name: 'drag_path', input: { points: [{ x: 10, y: 10 }, { x: 20, y: 20 }] } },
      { name: 'key_hold', input: { key: 'w', durationMs: 100 } },
      { name: 'mouse_move_relative', input: { dx: 10, dy: 10 } },
      { name: 'show_desktop', input: {} },
      { name: 'window_manage', input: { action: 'restore' } },
      { name: 'finish', input: { completed: false, answer: 'blocked' } },
    ],
  });
  assert.equal(scenario.thrown, null);
  assert.equal(scenario.performActions.filter(p => p.action !== 'wait').length, 0, `foreground-only actions must not be dispatched: ${JSON.stringify(scenario.performActions)}`);
  assert.equal(scenario.helper.state.focusedWindowId, 10);
  assert.equal(scenario.helper.state.cursor.x, 111);
  assert.equal(scenario.helper.state.cursor.y, 222);
  assert.ok(scenario.gateway.toolTexts().some(text => text.includes('BACKGROUND_FOREGROUND_REQUIRED')));
});

test('background AX unsupported never silently falls back to physical clicks or keys', async t => {
  const scenario = await runScenario(t, {
    unsupportedActions: ['ax_press', 'ax_toggle'],
    script: [
      { name: 'click', input: { elementId: 'e1' } },
      { name: 'act_batch', input: { actions: [{ type: 'ax_toggle', elementId: 'e3', targetState: 'on' }] } },
      { name: 'finish', input: { completed: false, answer: 'blocked' } },
    ],
  });
  assert.equal(scenario.thrown, null);
  assert.deepEqual(scenario.performActions.map(p => p.action), ['ax_press', 'ax_toggle'], 'only the attempted UIA calls may reach the helper; no physical fallback');
  assert.ok(scenario.performActions.every(p => BACKGROUND_SAFE_ACTIONS.has(p.action)));
  assert.equal(scenario.helper.state.focusedWindowId, 10);
  assert.deepEqual(scenario.helper.state.cursor, { x: 111, y: 222 });
  assert.ok(scenario.gateway.toolTexts().some(text => text.includes('BACKGROUND_FOREGROUND_REQUIRED')));
});

test('background act_batch stops at first foreground-only action and never executes later safe actions', async t => {
  const scenario = await runScenario(t, {
    script: [
      { name: 'act_batch', input: { actions: [
        { type: 'ax_toggle', elementId: 'e3', targetState: 'on' },
        { type: 'hotkey', keys: ['ctrl', 's'] },
        { type: 'click', elementId: 'e1' },
      ] } },
      { name: 'finish', input: { completed: false, answer: 'blocked' } },
    ],
  });
  assert.equal(scenario.thrown, null);
  assert.deepEqual(scenario.performActions.map(p => p.action), ['ax_toggle']);
  assert.ok(scenario.gateway.toolTexts().some(text => text.includes('BACKGROUND_FOREGROUND_REQUIRED')));
});

test('background targetApp without an existing visible window fails closed instead of auto-launching or focusing', async t => {
  const scenario = await runScenario(t, {
    taskOptions: { targetApp: 'Calculator' },
    script: [{ name: 'finish', input: { completed: false, answer: 'should not run model' } }],
  });
  assert.ok(scenario.thrown, 'background task must reject before dispatching actions');
  assert.equal(scenario.thrown.code, 'BACKGROUND_FOREGROUND_REQUIRED');
  assert.match(scenario.thrown.message, /BACKGROUND_FOREGROUND_REQUIRED/);
  assert.equal(scenario.performActions.length, 0, `no focus/open action may be dispatched: ${JSON.stringify(scenario.performActions)}`);
  assert.equal(scenario.gateway.requests.length, 0, 'fail-closed target check must happen before VLM requests');
  assert.equal(scenario.helper.state.focusedWindowId, 10);
});

test('server desktop_task rejects background guideMode and recordVideo before helper spawn or model dispatch', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-cu-server-bg-'));
  const marker = path.join(dir, 'helper-spawned.marker');
  const fakeHelper = path.join(dir, 'fake-helper.mjs');
  const configPath = path.join(dir, 'local.json');
  await writeFile(fakeHelper, "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.AAP_BG_FAKE_HELPER_MARKER || '', 'spawned');\nprocess.exit(0);\n", 'utf8');
  await writeFile(configPath, JSON.stringify({ gatewayUrl: 'http://127.0.0.1:1', model: 'test-model' }), 'utf8');

  const prevConfig = process.env.AAP_COMPUTER_USE_CONFIG;
  const prevHelper = process.env.AAP_COMPUTER_HELPER_BIN;
  const prevMarker = process.env.AAP_BG_FAKE_HELPER_MARKER;
  process.env.AAP_COMPUTER_USE_CONFIG = configPath;
  process.env.AAP_COMPUTER_HELPER_BIN = fakeHelper;
  process.env.AAP_BG_FAKE_HELPER_MARKER = marker;

  const tools = new Map();
  const registryKey = '__aapBgServerTestTools';
  globalThis[registryKey] = tools;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@modelcontextprotocol/sdk/server/mcp.js') return { url: 'aap-bg-test:mcp-server', shortCircuit: true };
      if (specifier === '@modelcontextprotocol/sdk/server/stdio.js') return { url: 'aap-bg-test:mcp-stdio', shortCircuit: true };
      if (specifier === 'zod') return { url: 'aap-bg-test:zod', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'aap-bg-test:mcp-server') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export class McpServer {
  registerTool(name, schema, handler) { globalThis['${registryKey}'].set(name, { schema, handler }); }
  async connect() {}
}`,
        };
      }
      if (url === 'aap-bg-test:mcp-stdio') {
        return { format: 'module', shortCircuit: true, source: 'export class StdioServerTransport {}' };
      }
      if (url === 'aap-bg-test:zod') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `const makeNode = () => new Proxy(function () {}, {
  get(_target, prop) {
    if (prop === 'then') return undefined;
    if (prop === Symbol.toPrimitive) return () => '';
    if (prop === 'toString') return () => '';
    return makeNode();
  },
  apply() { return makeNode(); },
});
const z = new Proxy(function () {}, {
  get(_target, prop) {
    if (prop === 'then') return undefined;
    return makeNode();
  },
  apply() { return makeNode(); },
});
export { z };`,
        };
      }
      return nextLoad(url, context);
    },
  });

  t.after(async () => {
    hooks.deregister();
    delete globalThis[registryKey];
    if (prevConfig === undefined) delete process.env.AAP_COMPUTER_USE_CONFIG;
    else process.env.AAP_COMPUTER_USE_CONFIG = prevConfig;
    if (prevHelper === undefined) delete process.env.AAP_COMPUTER_HELPER_BIN;
    else process.env.AAP_COMPUTER_HELPER_BIN = prevHelper;
    if (prevMarker === undefined) delete process.env.AAP_BG_FAKE_HELPER_MARKER;
    else process.env.AAP_BG_FAKE_HELPER_MARKER = prevMarker;
    await rm(dir, { recursive: true, force: true });
  });

  const serverUrl = new URL('../server.mjs', import.meta.url);
  serverUrl.searchParams.set('bg-server-test', '1');
  await import(serverUrl.href);
  const registered = tools.get('desktop_task');
  assert.ok(registered?.handler, 'server must register desktop_task handler');

  for (const input of [
    { background: true, goal: 'test guide rejection', guideMode: 'narrate' },
    { background: true, goal: 'test recording rejection', recordVideo: { mode: 'manual', enabled: true } },
  ]) {
    const result = await registered.handler(input, {});
    assert.equal(result.isError, true, `${JSON.stringify(input)} must return an error result`);
    const payload = result.structuredContent;
    assert.equal(payload.error.code, 'BACKGROUND_FOREGROUND_REQUIRED');
    assert.equal(payload.effect, 'not_dispatched');
    assert.equal(payload.recovery.mode, 'agent');
    assert.match(payload.error.message, /No action was dispatched\./);
    if (input.guideMode) assert.match(payload.error.message, /guideMode="narrate"/);
    if (input.recordVideo) assert.match(payload.error.message, /recordVideo/);
  }
  await assert.rejects(readFile(marker), { code: 'ENOENT' }, 'background rejection must not spawn the desktop helper');
});

test('helper spawn options and compiler options are windowsHide zero-console contracts', () => {
  assert.equal(typeof helperClientModule.buildHelperSpawnOptions, 'function', 'helper-client must export buildHelperSpawnOptions');
  const spawnOptions = helperClientModule.buildHelperSpawnOptions();
  assert.deepEqual(spawnOptions.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(spawnOptions.windowsHide, true);
  assert.equal(spawnOptions.shell, undefined);

  assert.equal(typeof setupWindowsModule.buildWindowsHelperCompilerOptions, 'function', 'setup-windows must export buildWindowsHelperCompilerOptions');
  const env = { SystemRoot: 'C:\\Windows', PATHEXT: '.COM;.EXE', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
  const compileOptions = setupWindowsModule.buildWindowsHelperCompilerOptions(env, 'C:\\Windows');
  assert.equal(compileOptions.windowsHide, true);
  assert.equal(compileOptions.timeout, 60_000);
  assert.equal(compileOptions.env.PATHEXT, '.COM;.EXE');
  assert.equal(compileOptions.env.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
});

test('Windows Helper background AX source has no foreground focus, physical input, clipboard, window activation, or app launch calls', async () => {
  const inputCs = await readFile(path.join(HELPER_WIN_DIR, 'DesktopHelper.Input.cs'), 'utf8');
  const forbidden = /\b(FocusWindow|SetForegroundWindow|BringWindowToTop|AttachThreadInput|SendInput|DispatchSendInput|MoveMouseAbsolute|SendMouse|SendKey|keybd_event|Clipboard|Process\.Start|ShowWindow|SetWindowPos|focus_app|focus_pid|open_app)\b/;

  const axCaseStart = inputCs.indexOf('case "ax_press":');
  const clipboardCaseStart = inputCs.indexOf('case "clipboard_read":');
  assert.ok(axCaseStart > 0 && clipboardCaseStart > axCaseStart, 'must locate background AX action cases');
  const axCaseRegion = inputCs.slice(axCaseStart, clipboardCaseStart);
  for (const action of ['ax_press', 'ax_set_value', 'ax_expand', 'ax_collapse', 'ax_toggle', 'ax_select']) {
    assert.ok(axCaseRegion.includes(`case "${action}"`), `missing background action ${action}`);
  }
  assert.equal(forbidden.test(axCaseRegion), false, `background AX dispatch must not call foreground/input/clipboard APIs: ${axCaseRegion.match(forbidden)?.[0]}`);

  const axImplStart = inputCs.indexOf('private static string PerformAxPress');
  const axImplEnd = inputCs.indexOf('private static IntPtr ResolveWindowHandleRequired');
  assert.ok(axImplStart > 0 && axImplEnd > axImplStart, 'must locate UIA background pattern implementations');
  const axImplRegion = inputCs.slice(axImplStart, axImplEnd);
  assert.equal(forbidden.test(axImplRegion), false, `UIA pattern implementations must not call foreground/input/clipboard APIs: ${axImplRegion.match(forbidden)?.[0]}`);
  assert.ok(axImplRegion.includes('PostMessage(hostHwnd'), 'Toggle fallback must stay a window-directed message instead of global SendInput');

  const focusWindowStart = inputCs.indexOf('private static void FocusWindow');
  const focusWindowEnd = inputCs.indexOf('// 6. SendInput Helpers');
  assert.ok(focusWindowStart > 0 && focusWindowEnd > focusWindowStart, 'must locate isolated FocusWindow implementation');
  const focusRegion = inputCs.slice(focusWindowStart, focusWindowEnd);
  assert.match(focusRegion, /SetForegroundWindow/);
  assert.match(focusRegion, /keybd_event/);

  const files = (await readdir(HELPER_WIN_DIR)).filter(name => name.endsWith('.cs'));
  for (const file of files) {
    const source = await readFile(path.join(HELPER_WIN_DIR, file), 'utf8');
    assert.equal(/\bAllocConsole\b/.test(source), false, `${file} must not allocate a visible console`);
  }
});

import * as platformModule from "../platform.mjs";
import { runScenario as runHarnessScenario } from "./desktop-controls-harness.mjs";

const OVERLAY_CAPABILITIES = ["overlayAnnotations", "liveGuideOverlay", "imageAnnotations", "windowManage", "visualWait"];
const NATIVE_CAPABILITIES = ["accessibility", "backgroundAx", "axOnlyInspect", "nonFocusWindowCapture", "nativeOcr", "ocr", "clipboard"];
const SIX_ZERO_KINDS = [
  "physical_fallback",
  "focus_steal",
  "pointer_disturbance",
  "misinput",
  "clipboard_pollution",
  "console_window",
];

function assertZeroInterference(audit, label) {
  assert.equal(audit.ok, true, `${label}: 后台干扰必须为 0，实际 ${JSON.stringify(audit.counts)}`);
  for (const kind of SIX_ZERO_KINDS) {
    assert.equal(audit.counts[kind], 0, `${label}: ${kind} 必须为 0`);
  }
  assert.equal(audit.counts.visible_overlay, 0, `${label}: 浮层/引导必须为 0`);
  assert.equal(audit.counts.unknown_effect, 0, `${label}: 未知副作用必须为 0`);
  assert.deepEqual(audit.violations, []);
}

test('W1-06 Linux 原生后端显式返回 UNSUPPORTED_PLATFORM_BACKEND，且绝不静默回退到其他平台二进制', () => {
  assert.equal(platformModule.UNSUPPORTED_PLATFORM_BACKEND_CODE, 'UNSUPPORTED_PLATFORM_BACKEND');
  assert.equal(platformModule.isDesktopBackendImplemented('win32'), true);
  assert.equal(platformModule.isDesktopBackendImplemented('darwin'), true);
  assert.equal(platformModule.isDesktopBackendImplemented('linux'), false);

  for (const unsupported of ['linux', 'freebsd', 'aix']) {
    assert.throws(
      () => platformModule.resolveHelperCommand({}, {}, unsupported, () => true),
      err => err?.code === 'UNSUPPORTED_PLATFORM_BACKEND' && /UNSUPPORTED_PLATFORM_BACKEND/.test(err.message),
      `${unsupported} 必须显式拒绝`,
    );
  }

  const win = platformModule.resolveHelperCommand({}, {}, 'win32', () => true);
  assert.equal(win.backend, 'native');
  assert.equal(win.nativeBackendImplemented, true);
  assert.match(win.path, /aap-desktop-helper\.exe$/);

  const mac = platformModule.resolveHelperCommand({}, {}, 'darwin', () => true);
  assert.equal(mac.backend, 'native');
  assert.equal(mac.nativeBackendImplemented, true);

  const injected = platformModule.resolveHelperCommand({ helperBinary: '/tmp/fake-helper.mjs' }, {}, 'linux', p => p === '/tmp/fake-helper.mjs');
  assert.equal(injected.backend, 'explicit-override');
  assert.equal(injected.nativeBackendImplemented, false);
  assert.equal(injected.platform, 'linux');
});

test('macOS helper installer：优先预编译二进制并幂等安装 App Bundle，缺工具链或构建失败时显式报错', { skip: process.platform !== 'darwin' ? 'macOS-only helper installer test' : false }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-macos-helper-install-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const computerDir = path.join(root, 'computer_use');
  const home = path.join(root, 'home');
  const prebuilt = path.join(computerDir, 'bin', `darwin-${process.arch}`, 'aap-desktop-helper');
  await mkdir(path.dirname(prebuilt), { recursive: true });
  await mkdir(path.join(computerDir, 'scripts'), { recursive: true });
  await writeFile(path.join(computerDir, 'mcp.json'), JSON.stringify({ name: 'aap_computer_use', version: '9.8.7' }));
  await writeFile(prebuilt, '#!/bin/sh\necho prebuilt\n', { mode: 0o755 });
  await writeFile(path.join(computerDir, 'scripts', 'bundle-macos-app.mjs'), `
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
const app = path.join(process.env.AAP_MACOS_APP_OUT_DIR, 'AAP Desktop Helper.app');
const version = JSON.parse(await readFile(path.join(process.cwd(), 'mcp.json'), 'utf8')).version;
await mkdir(path.join(app, 'Contents', 'MacOS'), { recursive: true });
await copyFile(process.env.AAP_COMPUTER_HELPER_BIN, path.join(app, 'Contents', 'MacOS', 'aap-desktop-helper'));
await chmod(path.join(app, 'Contents', 'MacOS', 'aap-desktop-helper'), 0o755);
await writeFile(path.join(app, 'Contents', 'Info.plist'), '<key>CFBundleShortVersionString</key><string>' + version + '</string>');
`);
  const appDir = path.join(home, 'Applications', 'AAP Desktop Helper.app');
  const appBin = path.join(appDir, 'Contents', 'MacOS', 'aap-desktop-helper');
  const first = await installMacosHelper({ computerDir, home, env: { PATH: '' } });
  assert.equal(first.changed, true);
  assert.equal(first.source, 'prebuilt');
  assert.equal(first.appPath, appDir);
  assert.equal(first.binaryPath, appBin);
  assert.equal(first.version, '9.8.7');
  assert.equal(await readFile(appBin, 'utf8'), '#!/bin/sh\necho prebuilt\n');
  const second = await installMacosHelper({ computerDir, home, env: { PATH: '' } });
  assert.equal(second.changed, false);
  assert.equal(second.source, 'existing');
  const forced = await installMacosHelper({ computerDir, home, env: { PATH: '' }, force: true });
  assert.equal(forced.changed, true);
  assert.equal(forced.source, 'prebuilt');

  const missingDir = path.join(root, 'missing');
  await mkdir(missingDir, { recursive: true });
  await writeFile(path.join(missingDir, 'mcp.json'), JSON.stringify({ name: 'aap_computer_use', version: '9.8.7' }));
  await assert.rejects(() => installMacosHelper({ computerDir: missingDir, home, env: { PATH: '' } }), /未找到 cargo.*预编译/);

  await mkdir(path.join(missingDir, 'helper'), { recursive: true });
  await writeFile(path.join(missingDir, 'helper', 'Cargo.toml'), '[package]\nname = "x"\nversion = "0.1.0"\n');
  const fakeCargoDir = path.join(root, 'fake-cargo');
  await mkdir(fakeCargoDir, { recursive: true });
  await writeFile(path.join(fakeCargoDir, 'cargo'), '#!/bin/sh\necho "error: linker not found" >&2\nexit 1\n', { mode: 0o755 });
  await assert.rejects(
    () => installMacosHelper({ computerDir: missingDir, home, env: { PATH: fakeCargoDir } }),
    /cargo build --release 构建 macOS helper 失败[\s\S]*linker not found/,
  );
});

test('W1-06 能力矩阵：macOS 浮层/窗管/视觉等待与 Linux 全能力显式 UNSUPPORTED_PLATFORM_CAPABILITY', () => {
  assert.equal(platformModule.UNSUPPORTED_PLATFORM_CAPABILITY_CODE, 'UNSUPPORTED_PLATFORM_CAPABILITY');

  for (const capability of OVERLAY_CAPABILITIES) {
    const verdict = platformModule.evaluateDesktopCapabilityRequest('darwin', capability);
    assert.equal(verdict.ok, false, `darwin ${capability} 不得伪装支持`);
    assert.equal(verdict.code, 'UNSUPPORTED_PLATFORM_CAPABILITY');
    assert.equal(verdict.supported, false);
    assert.equal(verdict.fallback, 'none');
  }
  for (const capability of NATIVE_CAPABILITIES) {
    assert.equal(platformModule.evaluateDesktopCapabilityRequest('darwin', capability).ok, true, `darwin ${capability}`);
  }
  for (const capability of [...NATIVE_CAPABILITIES, ...OVERLAY_CAPABILITIES]) {
    const linux = platformModule.evaluateDesktopCapabilityRequest('linux', capability);
    assert.equal(linux.ok, false, `linux ${capability} 不得伪装支持`);
    assert.equal(linux.code, 'UNSUPPORTED_PLATFORM_CAPABILITY');
    assert.equal(platformModule.evaluateDesktopCapabilityRequest('sunos', capability).ok, false);
  }
  for (const capability of [...NATIVE_CAPABILITIES, ...OVERLAY_CAPABILITIES, 'uipiGuard']) {
    assert.equal(platformModule.evaluateDesktopCapabilityRequest('win32', capability).ok, true, `win32 ${capability}`);
  }
  const unknown = platformModule.evaluateDesktopCapabilityRequest('win32', 'teleportation');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'UNSUPPORTED_PLATFORM_CAPABILITY');
});

test('W1-06 macOS 权限状态机：撤权只能由本次重连令牌匹配的新鲜双真包解除（B1）', () => {
  const machine = platformModule.createMacPermissionStateMachine();
  assert.equal(machine.update({ accessibilityTrusted: false, screenRecordingGranted: false }).state, 'denied');
  assert.equal(machine.update({ accessibilityTrusted: true, screenRecordingGranted: true }).state, 'granted');

  const revoked = machine.update({ accessibilityTrusted: true, screenRecordingGranted: false });
  assert.equal(revoked.state, 'revoked');
  assert.equal(revoked.canAutomate, false);

  // B1 反例 1：未调用 beginReconnect 直接重放双真包，必须保持 revoked 且不可自动化。
  const replay = machine.update({ accessibilityTrusted: true, screenRecordingGranted: true });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'STALE_PERMISSION_PROBE');
  assert.equal(replay.state, 'revoked');
  assert.equal(replay.canAutomate, false);

  const reconnect = machine.beginReconnect();
  assert.equal(reconnect.ok, true);
  assert.equal(typeof reconnect.probeToken, 'string');
  assert.ok(reconnect.probeToken.length > 0);
  assert.equal(Number.isInteger(reconnect.probeSequence), true);
  assert.ok(reconnect.probeSequence >= 1);

  // B1 反例 2：伪造令牌不得恢复 granted。
  const forged = machine.update({ accessibilityTrusted: true, screenRecordingGranted: true }, { probeToken: 'mac-probe-forged' });
  assert.equal(forged.ok, false);
  assert.equal(forged.code, 'STALE_PERMISSION_PROBE');
  assert.notEqual(forged.state, 'granted');
  assert.equal(forged.canAutomate, false);

  // B1 反例 3：缺失令牌不得恢复 granted。
  const missing = machine.update({ accessibilityTrusted: true, screenRecordingGranted: true });
  assert.equal(missing.ok, false);
  assert.equal(missing.canAutomate, false);

  // R5：reconnecting 状态下旧轮次/缺失令牌的失败包直接忽略报错，不作废当前探针。
  const ignoredStaleFailure = machine.update({ accessibilityTrusted: false, screenRecordingGranted: false }, { probeToken: 'mac-probe-stale' });
  assert.equal(ignoredStaleFailure.ok, false);
  assert.equal(ignoredStaleFailure.code, 'STALE_PERMISSION_PROBE');
  assert.equal(ignoredStaleFailure.state, 'reconnecting');
  assert.equal(ignoredStaleFailure.activeProbe?.token, reconnect.probeToken);
  const ignoredMissingTokenFailure = machine.update({ accessibilityTrusted: false, screenRecordingGranted: false });
  assert.equal(ignoredMissingTokenFailure.ok, false);
  assert.equal(ignoredMissingTokenFailure.state, 'reconnecting');

  // 携带本轮有效令牌的失败包才使重连失败，旧轮次令牌必须失效。
  const failed = machine.update({ accessibilityTrusted: false, screenRecordingGranted: false }, { probeToken: reconnect.probeToken, probeSequence: reconnect.probeSequence });
  assert.equal(failed.ok, true);
  assert.equal(failed.state, 'denied');
  assert.equal(failed.canAutomate, false);

  const second = machine.beginReconnect();
  assert.equal(second.ok, true);
  assert.notEqual(second.probeToken, reconnect.probeToken);
  assert.ok(second.probeSequence > reconnect.probeSequence);

  // B1 反例 4：上一轮令牌重放必须被拒。
  const staleRound = machine.update({ accessibilityTrusted: true, screenRecordingGranted: true }, { probeToken: reconnect.probeToken });
  assert.equal(staleRound.ok, false);
  assert.equal(staleRound.canAutomate, false);
  assert.notEqual(staleRound.state, 'granted');

  const accepted = machine.update({ accessibilityTrusted: true, screenRecordingGranted: true }, { probeToken: second.probeToken });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.state, 'granted');
  assert.equal(accepted.canAutomate, true);
});

test('W1-06 后台受限：helper 失败一律 BACKGROUND_FOREGROUND_REQUIRED，派发后失败保留 effect=unknown（B5）', () => {
  assert.ok(safetyGuard.WINDOWS_BACKGROUND_STATUS_CODES);

  // R5 严格保守口径：唯有 code 属纯派发前白名单、effect 精确为 not_dispatched 且 dispatched === false
  // 才判 not_dispatched；缺 dispatched / 裸 code 一律 unknown + requiresReadback。
  const notDispatched = [
    ['A11Y_ELEMENT_NOT_FOUND', 'background_ax_element_missing'],
    ['UIA_PATTERN_UNAVAILABLE', 'background_ax_unsupported'],
    ['UIA_ELEMENT_STALE', 'background_ax_element_missing'],
    ['UIPI_BLOCKED', 'uipi_elevated_window'],
  ];
  for (const [code, reason] of notDispatched) {
    const bare = safetyGuard.classifyBackgroundHelperFailure({ code }, { platform: 'win32' });
    assert.equal(bare.ok, false, `${code} 必须 fail-closed`);
    assert.equal(bare.code, safetyGuard.BACKGROUND_FOREGROUND_REQUIRED_CODE);
    assert.equal(bare.reason, reason, `${code} reason`);
    assert.equal(bare.physicalFallback, false, `${code} 不得静默物理回退`);
    assert.equal(bare.foregroundOnly, true);
    assert.equal(bare.effect, 'unknown', `${code} 缺 dispatched 不得放行`);
    assert.equal(bare.requiresReadback, true);

    const verdict = safetyGuard.classifyBackgroundHelperFailure(
      { code, effect: 'not_dispatched', dispatched: false },
      { platform: 'win32' },
    );
    assert.equal(verdict.effect, 'not_dispatched', `${code} 严格证明未派发时保持 not_dispatched`);
    assert.equal(verdict.requiresReadback, false);
  }

  // A11Y_ACTION_UNSUPPORTED 不属纯派发前白名单（Windows Toggle 兜底派发后仍可能报此码），一律 unknown。
  const axUnsupported = safetyGuard.classifyBackgroundHelperFailure(
    { code: 'A11Y_ACTION_UNSUPPORTED', effect: 'not_dispatched', dispatched: false },
    { platform: 'win32' },
  );
  assert.equal(axUnsupported.effect, 'unknown');
  assert.equal(axUnsupported.requiresReadback, true);
  assert.equal(axUnsupported.reason, 'background_ax_unsupported');

  // B5：已进入派发阶段的失败 / 断连 / 中止必须保留 unknown，并要求先读回核对。
  for (const code of ['HELPER_TIMEOUT_AFTER_DISPATCH', 'HELPER_EXITED', 'ABORTED', 'HELPER_CLOSED', 'SOMETHING_NEW_FROM_HELPER']) {
    const verdict = safetyGuard.classifyBackgroundHelperFailure({ code }, { platform: 'win32' });
    assert.equal(verdict.effect, 'unknown', `${code} 不得被改写为 not_dispatched`);
    assert.equal(verdict.requiresReadback, true, `${code} 必须要求先读回核对`);
    assert.equal(verdict.physicalFallback, false);
  }

  // B5：入参已显式携带 effect=unknown 时严禁覆写。
  const explicit = safetyGuard.classifyBackgroundHelperFailure(
    { code: 'A11Y_ACTION_UNSUPPORTED', effect: 'unknown' },
    { platform: 'win32' },
  );
  assert.equal(explicit.effect, 'unknown');
  assert.equal(explicit.requiresReadback, true);
});

test('W1-06 后台零干扰：语义控件路径六项干扰全为 0 且前台动作在派发前被拒', async t => {
  const scenario = await runHarnessScenario(t, {
    script: [
      { name: 'click', input: { elementId: 'e1' } },
      { name: 'click', input: { x: 640, y: 400 } },
      { name: 'hotkey', input: { keys: ['ctrl', 's'] } },
      { name: 'clipboard', input: { action: 'write', text: 'pollute' } },
      { name: 'focus_app', input: { appName: 'Terminal' } },
      { name: 'finish', input: { completed: true, answer: 'semantic only' } },
    ],
    taskOptions: { background: true },
  });

  assert.equal(scenario.thrown, null);
  assert.deepEqual(scenario.performActions.map(item => item.action), ['ax_press']);
  assert.equal(scenario.helper.state.focusedWindowId, 10, '不得抢焦点');
  assert.deepEqual(scenario.helper.state.cursor, { x: 111, y: 222 }, '不得扰动指针');
  assert.equal(scenario.helper.state.overlayVisible, false);
  assert.equal(scenario.helper.state.guideVisible, false);
  assert.equal(scenario.helper.calls.some(call => call.method === 'overlay_show'), false);

  const audit = safetyGuard.auditBackgroundInterference(scenario.helper.calls, { spawnOptions: { windowsHide: true } });
  assertZeroInterference(audit, '语义控件路径');

  const errors = scenario.traceEvents.filter(event => event.event === 'action_error');
  assert.ok(errors.length >= 4, `前台动作必须全部在派发前被拒，实际 ${errors.length}`);
  for (const event of errors) {
    assert.equal(event.code, safetyGuard.BACKGROUND_FOREGROUND_REQUIRED_CODE);
    assert.equal(event.effect, 'not_dispatched');
  }
  assert.equal(scenario.result.foregroundRequired, true);
});

test('W1-06 后台零干扰：纯像素画布路径（空 A11y 树 + OCR 目标）零派发零干扰', async t => {
  const scenario = await runHarnessScenario(t, {
    helperOptions: {
      elements: [],
      ocrElements: [
        { id: 't1', text: 'Canvas', center: { x: 400, y: 300 }, bounds: { x: 350, y: 280, width: 100, height: 40 } },
      ],
    },
    script: [
      { name: 'click', input: { elementId: 't1' } },
      { name: 'click', input: { x: 400, y: 300 } },
      { name: 'type_text', input: { text: 'canvas write' } },
      { name: 'drag', input: { x: 10, y: 10, endX: 200, endY: 200 } },
      { name: 'finish', input: { completed: false, answer: 'canvas needs foreground' } },
    ],
    taskOptions: { background: true },
  });

  assert.equal(scenario.thrown, null);
  assert.deepEqual(scenario.performActions, [], '纯像素画布在后台不得派发任何动作');
  const audit = safetyGuard.auditBackgroundInterference(scenario.helper.calls, { spawnOptions: { windowsHide: true } });
  assertZeroInterference(audit, '纯像素画布路径');
  assert.equal(scenario.helper.state.focusedWindowId, 10);
  assert.deepEqual(scenario.helper.state.cursor, { x: 111, y: 222 });

  const denied = scenario.traceEvents.filter(event => event.event === 'action_error');
  assert.equal(denied.length, 4);
  for (const event of denied) {
    assert.equal(event.code, safetyGuard.BACKGROUND_FOREGROUND_REQUIRED_CODE);
    assert.equal(event.effect, 'not_dispatched');
  }
  assert.equal(scenario.result.foregroundRequired, true);
  assert.equal(scenario.result.grounding.screenOnly, true, '空 A11y 树必须如实披露 screenOnly');
});

test('W1-06 后台零干扰：语义控件失败（UIA 不支持）后零物理回退、零误输入', async t => {
  const scenario = await runHarnessScenario(t, {
    helperOptions: { unsupportedActions: ['ax_press'] },
    script: [
      { name: 'click', input: { elementId: 'e1' } },
      { name: 'finish', input: { completed: false, answer: 'ax unsupported' } },
    ],
    taskOptions: { background: true },
  });

  assert.equal(scenario.thrown, null);
  assert.deepEqual(scenario.performActions.map(item => item.action), ['ax_press'], '只允许一次语义尝试，不得追加物理回退');
  const audit = safetyGuard.auditBackgroundInterference(scenario.helper.calls, { spawnOptions: { windowsHide: true } });
  // unknown 优先判不通过：夹具如实记录已派发失败（effect=unknown），六类物理干扰仍必须全为 0。
  for (const kind of SIX_ZERO_KINDS) assert.equal(audit.counts[kind], 0, `${kind} 必须为 0`);
  assert.equal(audit.counts.visible_overlay, 0);
  assert.equal(audit.counts.unknown_effect, 1);
  assert.equal(audit.ok, false);
  assert.equal(scenario.helper.state.focusedWindowId, 10);
  assert.deepEqual(scenario.helper.state.cursor, { x: 111, y: 222 });
  const errors = scenario.traceEvents.filter(event => event.event === 'action_error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, safetyGuard.BACKGROUND_FOREGROUND_REQUIRED_CODE);
});

test('W1-06 干扰审计：按真实 RPC 动作判定，派发后超时与证据不足不得返回 ok=true（B4）', () => {
  const spawnOptions = { windowsHide: true };
  // 失败记录的 effect 由 helper-client 真实口径推导，不手填。
  const failedCall = (method, params, code) => ({
    method,
    params,
    error: { code, effect: helperClientModule.resolveDispatchEffect(method, params) },
  });

  // B4 反例 1：即使带 elementId，只要携带物理坐标就是真实物理 RPC，不得当作纯语义请求。
  const withCoordinates = safetyGuard.auditBackgroundInterference([
    { method: 'perform_action', params: { action: 'click', elementId: 'e1', x: 100, y: 200 } },
    { method: 'perform_action', params: { action: 'type_text', elementId: 'e2', text: 'abc', x: 10, y: 20 } },
  ], { spawnOptions });
  assert.equal(withCoordinates.ok, false);
  assert.equal(withCoordinates.counts.pointer_disturbance, 2);
  assert.ok(withCoordinates.counts.misinput >= 1);

  // B4 反例 2：派发后超时记录不得被跳过。
  const postDispatchTimeout = safetyGuard.auditBackgroundInterference([
    failedCall('perform_action', { action: 'ax_press', elementId: 'e1' }, 'HELPER_TIMEOUT_AFTER_DISPATCH'),
  ], { spawnOptions });
  assert.equal(postDispatchTimeout.ok, false);
  assert.equal(postDispatchTimeout.counts.unknown_effect, 1);

  // B4 反例 3：断连/中止同样未知。
  const exited = safetyGuard.auditBackgroundInterference([
    failedCall('perform_action', { action: 'ax_press', elementId: 'e1' }, 'HELPER_EXITED'),
    failedCall('perform_action', { action: 'ax_set_value', elementId: 'e2', text: 'x' }, 'ABORTED'),
  ], { spawnOptions });
  assert.equal(exited.ok, false);
  assert.equal(exited.counts.unknown_effect, 2);

  // B4 反例 4：证据不足（perform_action 缺少 action）不得静默放行。
  const insufficient = safetyGuard.auditBackgroundInterference([
    { method: 'perform_action', params: {} },
  ], { spawnOptions });
  assert.equal(insufficient.ok, false);
  assert.equal(insufficient.counts.unknown_effect, 1);

  const noisy = safetyGuard.auditBackgroundInterference([
    { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' } },
    failedCall('perform_action', { action: 'ax_press', elementId: 'e1' }, 'A11Y_ACTION_UNSUPPORTED'),
    { method: 'perform_action', params: { action: 'click', x: 10, y: 20 } },
    { method: 'perform_action', params: { action: 'key_press', key: 'enter' } },
    { method: 'perform_action', params: { action: 'focus_app', appName: 'Notes' } },
    { method: 'perform_action', params: { action: 'clipboard_write', text: 'x' } },
    { method: 'overlay_show', params: {} },
  ], { spawnOptions: { windowsHide: false } });
  assert.equal(noisy.ok, false);
  assert.equal(noisy.counts.physical_fallback, 1);
  assert.equal(noisy.counts.pointer_disturbance, 1);
  assert.equal(noisy.counts.misinput, 1);
  assert.equal(noisy.counts.focus_steal, 1);
  assert.equal(noisy.counts.clipboard_pollution, 1);
  assert.equal(noisy.counts.visible_overlay, 1);
  assert.equal(noisy.counts.console_window, 1);

  const clean = safetyGuard.auditBackgroundInterference([
    { method: 'list_windows', params: {} },
    { method: 'accessibility_tree', params: { windowId: 20 } },
    { method: 'capture', params: { windowId: 20 } },
    { method: 'perform_action', params: { action: 'ax_set_value', elementId: 'e2', text: 'abc' } },
    { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' } },
    { method: 'perform_action', params: { action: 'wait', ms: 10 } },
  ], { spawnOptions });
  assertZeroInterference(clean, '只读+语义白名单');

  // click 即使带 elementId 也是物理指针动作（R3 B4①），不再属于零干扰白名单。
  const elementClick = safetyGuard.auditBackgroundInterference([
    { method: 'perform_action', params: { action: 'click', elementId: 'e1' } },
  ], { spawnOptions });
  assert.equal(elementClick.ok, false);
  assert.equal(elementClick.counts.pointer_disturbance, 1);
});

test('W1-06 Helper 断连/中止：派发后失败保留 effect=unknown 并要求先读回核对（B5）', async () => {
  assert.equal(typeof helperClientModule.resolveDispatchEffect, 'function');
  assert.equal(helperClientModule.resolveDispatchEffect('list_windows'), 'not_dispatched');
  assert.equal(helperClientModule.resolveDispatchEffect('capture'), 'not_dispatched');
  assert.equal(helperClientModule.resolveDispatchEffect('perform_action', { action: 'click' }), 'unknown');

  // R8 B：真实在途请求（stub child 永不响应）按派发瞬间冻结的元数据结算；
  // 公开 pending 只提供只读视图，外部 set/clear/delete/伪造 resolve 100% 无法影响真实挂起请求。
  const closing = createStubClient();
  const dispatchedPending = closing.client.call('perform_action', { action: 'click' }).catch(err => err);
  const readonlyPending = closing.client.call('list_windows', {}).catch(err => err);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closing.client.pending.size, 2);
  assert.equal(closing.client.getPendingCount(), 2);
  assert.equal(typeof closing.client.pending.set, 'undefined', '公开视图不得暴露 set');
  assert.equal(typeof closing.client.pending.clear, 'undefined', '公开视图不得暴露 clear');
  assert.equal(typeof closing.client.pending.delete, 'undefined', '公开视图不得暴露 delete');
  for (const entry of closing.client.pending.values()) {
    assert.equal(typeof entry.resolve, 'undefined', '公开视图不得暴露 resolve');
    assert.equal(typeof entry.reject, 'undefined', '公开视图不得暴露 reject');
  }
  await closing.client.close();
  const [dispatchedErr, readonlyErr] = await Promise.all([dispatchedPending, readonlyPending]);
  assert.equal(dispatchedErr.code, 'HELPER_CLOSED');
  assert.equal(dispatchedErr.effect, 'unknown', '已派发请求关闭时必须保留 unknown');
  assert.equal(dispatchedErr.requiresReadback, true);
  assert.equal(readonlyErr.code, 'HELPER_CLOSED');
  assert.equal(readonlyErr.effect, 'not_dispatched');
  assert.equal(closing.client.pending.size, 0);

  const poisoned = createStubClient();
  const poisonPending = poisoned.client.call('perform_action', { action: 'type_text' }).catch(err => err);
  await new Promise(resolve => setImmediate(resolve));
  poisoned.client.poisonAndRestart('ABORTED');
  const poisonErr = await poisonPending;
  assert.equal(poisonErr.effect, 'unknown');
  assert.equal(poisonErr.requiresReadback, true);
  assert.equal(poisoned.client.pending.size, 0);

  // 已显式标记 unknown 的错误严禁被降级为 not_dispatched（即使方法本身只读）。
  const explicitUnknown = helperClientModule.applyDispatchEffect(
    Object.assign(new Error('synthetic'), { code: 'HELPER_EXITED', effect: 'unknown' }),
    'list_windows',
    {},
  );
  assert.equal(explicitUnknown.effect, 'unknown');
  assert.equal(explicitUnknown.requiresReadback, true);

  // 终止链仍必须先发 cancel 请求释放键鼠，且 spawn 恒隐藏窗口。
  assert.match(helperClientModule.HELPER_CANCEL_LINE, /"method":"cancel"/);
  assert.equal(helperClientModule.buildHelperSpawnOptions().windowsHide, true);
});

test('W1-06 R3 B1：连续 beginReconnect 每次签发新令牌并作废旧探针；token 与 probeSequence 严格绑定；跨实例不可重放', () => {
  const machine = platformModule.createMacPermissionStateMachine();
  machine.update({ accessibilityTrusted: true, screenRecordingGranted: true });
  assert.equal(machine.update({ accessibilityTrusted: true, screenRecordingGranted: false }).state, 'revoked');

  const r1 = machine.beginReconnect();
  const r2 = machine.beginReconnect();
  const r3 = machine.beginReconnect();
  for (const r of [r1, r2, r3]) assert.equal(r.ok, true, 'reconnecting 状态再次 beginReconnect 必须签发新轮次');
  assert.notEqual(r2.probeToken, r1.probeToken);
  assert.notEqual(r3.probeToken, r2.probeToken);
  assert.ok(r3.probeSequence > r2.probeSequence && r2.probeSequence > r1.probeSequence);

  // 旧探针立即作废
  const stale = machine.update({ accessibilityTrusted: true, screenRecordingGranted: true }, { probeToken: r1.probeToken, probeSequence: r1.probeSequence });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'STALE_PERMISSION_PROBE');
  assert.equal(stale.canAutomate, false);
  assert.notEqual(stale.state, 'granted');

  // token 与 probeSequence 严格绑定：第 3 轮令牌配第 2 轮序号必须拒绝
  const mismatched = machine.update({ accessibilityTrusted: true, screenRecordingGranted: true }, { probeToken: r3.probeToken, probeSequence: r2.probeSequence });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.code, 'STALE_PERMISSION_PROBE');
  assert.equal(mismatched.canAutomate, false);

  const accepted = machine.update({ accessibilityTrusted: true, screenRecordingGranted: true }, { probeToken: r3.probeToken, probeSequence: r3.probeSequence });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.state, 'granted');

  // 跨实例重放：两个实例首轮令牌不得相同
  const a = platformModule.createMacPermissionStateMachine();
  const b = platformModule.createMacPermissionStateMachine();
  for (const m of [a, b]) {
    m.update({ accessibilityTrusted: true, screenRecordingGranted: true });
    m.update({ accessibilityTrusted: true, screenRecordingGranted: false });
  }
  const tokenA = a.beginReconnect().probeToken;
  const tokenB = b.beginReconnect().probeToken;
  assert.notEqual(tokenA, tokenB, '实例级唯一 ID 必须编入 probeToken');
  const cross = b.update({ accessibilityTrusted: true, screenRecordingGranted: true }, { probeToken: tokenA, probeSequence: 1 });
  assert.equal(cross.ok, false);
  assert.equal(cross.code, 'STALE_PERMISSION_PROBE');
  assert.equal(cross.canAutomate, false);
  assert.equal(b.update({ accessibilityTrusted: true, screenRecordingGranted: true }, { probeToken: tokenB, probeSequence: 1 }).state, 'granted');
});

test('W1-06 R3 B4：纯后台语义白名单审计，物理输入与 unknown 优先判不通过', () => {
  const spawnOptions = { windowsHide: true };
  const dispatched = (action, extra = {}) => ({
    method: 'perform_action',
    params: { action, ...extra },
    dispatched: true,
    response: { ok: true },
  });

  // type_text 即使带 e1 + text 且无坐标，仍属真实物理输入/可能污染剪贴板
  const typing = safetyGuard.auditBackgroundInterference([
    dispatched('type_text', { elementId: 'e1', text: 'hello' }),
  ], { spawnOptions });
  assert.equal(typing.ok, false, 'type_text 不得被当作零干扰的纯语义请求');
  assert.equal(typing.counts.misinput, 1);
  assert.equal(typing.counts.clipboard_pollution, 1);

  // click 带数字字符串坐标必须按物理 RPC 判定
  const stringCoords = safetyGuard.auditBackgroundInterference([
    dispatched('click', { elementId: 'e1', x: '55', y: '66' }),
  ], { spawnOptions });
  assert.equal(stringCoords.ok, false);
  assert.equal(stringCoords.counts.pointer_disturbance, 1);

  // click 仅带 elementId 仍是物理指针动作
  const elementClick = safetyGuard.auditBackgroundInterference([dispatched('click', { elementId: 'e1' })], { spawnOptions });
  assert.equal(elementClick.ok, false);
  assert.equal(elementClick.counts.pointer_disturbance, 1);

  // ax_press 已派发但缺响应 → unknown_effect 且不通过
  const missingResponse = safetyGuard.auditBackgroundInterference([
    { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, dispatched: true, response: null },
  ], { spawnOptions });
  assert.equal(missingResponse.ok, false);
  assert.equal(missingResponse.counts.unknown_effect, 1);

  // A11Y_ACTION_UNSUPPORTED 且 effect=unknown → unknown 优先判不通过
  const unknownA11y = safetyGuard.auditBackgroundInterference([
    {
      method: 'perform_action',
      params: { action: 'ax_press', elementId: 'e1' },
      dispatched: true,
      response: null,
      error: { code: 'A11Y_ACTION_UNSUPPORTED', effect: 'unknown', dispatched: true },
    },
  ], { spawnOptions });
  assert.equal(unknownA11y.ok, false);
  assert.equal(unknownA11y.counts.unknown_effect, 1);

  // 纯语义白名单 + 只读观察（均有响应证据）保持零干扰
  const clean = safetyGuard.auditBackgroundInterference([
    { method: 'list_windows', params: {}, dispatched: true, response: { windows: [] } },
    { method: 'accessibility_tree', params: { windowId: 20 }, dispatched: true, response: { elements: [] } },
    { method: 'capture', params: { windowId: 20 }, dispatched: true, response: { path: 'x' } },
    dispatched('ax_press', { elementId: 'e1' }),
    dispatched('ax_set_value', { elementId: 'e2', text: 'abc' }),
    dispatched('wait', { ms: 10 }),
  ], { spawnOptions });
  assertZeroInterference(clean, '只读+纯语义白名单');
});

function createStubClient({ onWrite } = {}) {
  const writes = [];
  const handlers = {};
  const client = new helperClientModule.HelperClient(
    { command: 'synthetic-noop', args: [] },
    { timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} } },
  );
  client.ensureStarted = async () => {
    client.child = {
      exitCode: null,
      signalCode: null,
      stdin: {
        write(payload, cb) {
          writes.push(payload);
          return onWrite ? onWrite(payload, cb) : true;
        },
        on() {},
        end() {},
      },
      stderr: { on() {} },
      stdout: { on() {} },
      on() {},
      once(event, cb) { handlers[event] = cb; },
      off() {},
      kill() { handlers.exit?.(); },
    };
  };
  return { client, writes };
}

test('W1-06 R3 B5①：协议层 error.effect / error.dispatched 必须保留，unknown 绝不降级', () => {
  assert.equal(typeof helperClientModule.createHelperProtocolError, 'function');
  const protocolErr = helperClientModule.createHelperProtocolError({
    error: { code: 'A11Y_ACTION_UNSUPPORTED', message: 'pattern unavailable', effect: 'unknown', dispatched: true },
  });
  assert.equal(protocolErr.code, 'A11Y_ACTION_UNSUPPORTED');
  assert.equal(protocolErr.effect, 'unknown');
  assert.equal(protocolErr.dispatched, true);
  assert.equal(protocolErr.requiresReadback, true);

  const verdict = safetyGuard.classifyBackgroundHelperFailure(protocolErr, { platform: 'win32' });
  assert.equal(verdict.effect, 'unknown', 'A11Y 失败但已派发时不得降级');
  assert.equal(verdict.requiresReadback, true);

  const noEffect = helperClientModule.createHelperProtocolError({ error: { code: 'A11Y_ACTION_UNSUPPORTED', message: 'x' } });
  assert.equal(noEffect.effect, 'unknown', '未声明 effect 的派发阶段失败按 unknown 处理');
  assert.equal(safetyGuard.classifyBackgroundHelperFailure(noEffect, { platform: 'win32' }).effect, 'unknown');
});

test('W1-06 R3 B5②③：并发写共享错误对象必须逐请求克隆；派发元数据冻结防篡改降级', async () => {
  const shared = Object.assign(new Error('EPIPE'), { code: 'EPIPE' });
  const { client } = createStubClient({ onWrite: (_payload, cb) => { setImmediate(() => cb(shared)); return true; } });
  const [readErr, writeErr] = await Promise.all([
    client.call('list_windows', {}).catch(err => err),
    client.call('perform_action', { action: 'click' }).catch(err => err),
  ]);
  assert.notEqual(readErr, writeErr, '并发请求必须各自持有独立错误对象');
  assert.notEqual(readErr, shared);
  assert.notEqual(writeErr, shared);
  assert.equal(readErr.effect, 'not_dispatched');
  assert.equal(writeErr.effect, 'unknown');
  assert.equal(shared.effect, undefined, '共享底层错误对象不得被污染');
  assert.equal(shared.requiresReadback, undefined);

  // 派发后篡改 params.action 不得让 close 降级为 not_dispatched
  const params = { action: 'click' };
  const frozen = createStubClient();
  const pending = frozen.client.call('perform_action', params).catch(err => err);
  await new Promise(resolve => setImmediate(resolve));
  params.action = 'wait';
  await frozen.client.close();
  const closeErr = await pending;
  assert.equal(closeErr.code, 'HELPER_CLOSED');
  assert.equal(closeErr.effect, 'unknown', '派发元数据必须在派发瞬间冻结');
  assert.equal(closeErr.requiresReadback, true);
});

test('W1-06 R3 B5④：ensureStarted 后再次复查取消（绝不写入）；同步 stdin.write 抛错立即清理 pending', async () => {
  const controller = new AbortController();
  const writes = [];
  const cancelled = new helperClientModule.HelperClient(
    { command: 'synthetic-noop', args: [] },
    { timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} } },
  );
  cancelled.ensureStarted = async () => {
    controller.abort();
    cancelled.child = {
      exitCode: null,
      signalCode: null,
      stdin: { write(payload) { writes.push(payload); return true; }, on() {}, end() {} },
      on() {}, once() {}, off() {}, kill() {},
    };
  };
  const abortErr = await Promise.race([
    cancelled.call('perform_action', { action: 'click' }, { signal: controller.signal }).catch(err => err),
    new Promise(resolve => setTimeout(() => resolve({ code: 'HANG_NO_ABORT_RECHECK' }), 500)),
  ]);
  assert.equal(abortErr.code, 'ABORTED');
  assert.equal(writes.length, 0, '已取消则绝不写入');
  assert.equal(cancelled.pending.size, 0);

  const throwing = new helperClientModule.HelperClient(
    { command: 'synthetic-noop', args: [] },
    { timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} } },
  );
  throwing.ensureStarted = async () => {
    throwing.child = {
      exitCode: null,
      signalCode: null,
      stdin: {
        write() { throw Object.assign(new Error('EPIPE sync'), { code: 'EPIPE' }); },
        on() {},
        end() {},
      },
      on() {}, once() {}, off() {}, kill() {},
    };
  };
  const syncErr = await throwing.call('perform_action', { action: 'click' }).catch(err => err);
  assert.equal(syncErr.code, 'EPIPE');
  assert.equal(syncErr.effect, 'unknown');
  assert.equal(throwing.pending.size, 0, '同步写失败必须立即从 pending 清理');
});

test('W1-06 R3 R4：夹具失败记录如实携带 effect/dispatched；终止链顺序 cancel → stdin.end → SIGTERM', async t => {
  const scenario = await runHarnessScenario(t, {
    helperOptions: { unsupportedActions: ['ax_press'] },
    script: [
      { name: 'click', input: { elementId: 'e1' } },
      { name: 'finish', input: { completed: false, answer: 'ax unsupported' } },
    ],
    taskOptions: { background: true },
  });
  const failed = scenario.helper.calls.filter(call => call.error);
  assert.ok(failed.length >= 1, '夹具必须留下失败记录');
  for (const call of failed) {
    assert.equal(typeof call.error.effect, 'string', '失败记录不得漏记 effect');
    assert.equal(typeof call.error.dispatched, 'boolean', '失败记录不得漏记 dispatched');
  }
  const audit = safetyGuard.auditBackgroundInterference(scenario.helper.calls, { spawnOptions: { windowsHide: true } });
  for (const kind of SIX_ZERO_KINDS) assert.equal(audit.counts[kind], 0, `${kind} 必须为 0`);
  assert.equal(audit.counts.visible_overlay, 0);

  // 独立模拟终止链：cancel → stdin.end → SIGTERM（Windows 仅 cancel + stdin.end）
  const order = [];
  const handlers = {};
  const fakeChild = {
    exitCode: null,
    signalCode: null,
    stdin: {
      write(line) { order.push(`write:${String(line).includes('"method":"cancel"') ? 'cancel' : 'other'}`); return true; },
      end() { order.push('stdin.end'); },
      on() {},
    },
    once(event, cb) { handlers[event] = cb; },
    off() {},
    kill(signal) { order.push(`kill:${signal}`); },
  };
  const client = new helperClientModule.HelperClient({ command: 'synthetic-noop', args: [] });
  const terminated = client._terminateChild(fakeChild, 10);
  handlers.exit?.();
  await terminated;
  assert.equal(order[0], 'write:cancel');
  assert.equal(order[1], 'stdin.end');
  if (process.platform === 'win32') {
    assert.deepEqual(order, ['write:cancel', 'stdin.end']);
  } else {
    assert.deepEqual(order, ['write:cancel', 'stdin.end', 'kill:SIGTERM']);
  }
});

test('W1-06 R4 P1 B4-A：缺失 effect/dispatched 的失败记录必须保守计入 unknown_effect', () => {
  const spawnOptions = { windowsHide: true };

  // 缺失 effect 与 dispatched 的失败记录：保守判 unknown（不得因未显式标注而放行）
  for (const record of [
    { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, error: { code: 'A11Y_ACTION_UNSUPPORTED' } },
    { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, error: { code: 'HELPER_EXITED' } },
    { method: 'perform_action', params: { action: 'ax_set_value', elementId: 'e2', text: 'x' }, error: { code: 'A11Y_ELEMENT_NOT_FOUND' } },
    { method: 'list_windows', params: {}, error: { code: 'HELPER_ERROR' } },
  ]) {
    const audit = safetyGuard.auditBackgroundInterference([record], { spawnOptions });
    assert.equal(audit.ok, false, `${JSON.stringify(record.error)} 必须保守判不通过`);
    assert.equal(audit.counts.unknown_effect, 1, `${JSON.stringify(record.error)} 必须计入 unknown_effect`);
  }

  // 矛盾组合（effect=not_dispatched 但 dispatched=true）按 unknown 保守优先
  const contradictory = safetyGuard.auditBackgroundInterference([
    {
      method: 'perform_action',
      params: { action: 'ax_press', elementId: 'e1' },
      error: { code: 'A11Y_ACTION_UNSUPPORTED', effect: 'not_dispatched', dispatched: true },
    },
  ], { spawnOptions });
  assert.equal(contradictory.ok, false);
  assert.equal(contradictory.counts.unknown_effect, 1);

  // 只有外层与内层均明确 not_dispatched、双方 dispatched === false 且 code 属纯派发前白名单才不计入 unknown
  const proven = safetyGuard.auditBackgroundInterference([
    {
      method: 'perform_action',
      params: { action: 'ax_press', elementId: 'e1' },
      effect: 'not_dispatched',
      dispatched: false,
      response: null,
      error: { code: 'A11Y_ELEMENT_NOT_FOUND', effect: 'not_dispatched', dispatched: false },
    },
  ], { spawnOptions });
  assert.equal(proven.counts.unknown_effect, 0);
});

test('W1-06 R4 P2 B5-A/B：协议错误 effect 归一化与矛盾组合保守优先；元数据必须取自线缆负载', async () => {
  const upper = helperClientModule.createHelperProtocolError({ error: { code: 'HELPER_EXITED', effect: 'UNKNOWN' } });
  assert.equal(upper.effect, 'unknown');
  assert.equal(upper.requiresReadback, true);

  const contradictory = helperClientModule.createHelperProtocolError({
    error: { code: 'A11Y_ELEMENT_NOT_FOUND', effect: 'not_dispatched', dispatched: true },
  });
  assert.equal(contradictory.effect, 'unknown', '矛盾组合必须按 unknown 保守优先');
  assert.equal(contradictory.requiresReadback, true);
  const displayedUnsupported = helperClientModule.createHelperProtocolError({
    error: { code: 'A11Y_ACTION_UNSUPPORTED', effect: 'not_dispatched', dispatched: false },
  });
  assert.equal(displayedUnsupported.effect, 'unknown', 'A11Y_ACTION_UNSUPPORTED 不属纯派发前白名单');
  assert.equal(displayedUnsupported.requiresReadback, true);

  // 元数据必须取自序列化后的纯数据对象：双读 getter 不得让线缆写 click、元数据标 wait
  let reads = 0;
  const params = {};
  Object.defineProperty(params, 'action', {
    enumerable: true,
    get() { reads += 1; return reads === 1 ? 'click' : 'wait'; },
  });
  const client = new helperClientModule.HelperClient(
    { command: 'synthetic-noop', args: [] },
    { timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} } },
  );
  // 假子进程必须遵守 ChildProcess 契约：stdin.end()/kill() 后异步发出 exit/close，
  // 否则 _terminateChild 只能等待 unref 的兜底定时器，Node 22 事件循环排空时会取消测试。
  const childHandlers = new Map();
  const emitChildEvent = event => {
    const handler = childHandlers.get(event);
    childHandlers.delete(event);
    handler?.();
  };
  const exitOnNextTurn = () => queueMicrotask(() => {
    emitChildEvent('exit');
    emitChildEvent('close');
  });
  client.ensureStarted = async () => {
    client.child = {
      exitCode: null,
      signalCode: null,
      stdin: { write() { return true; }, on() {}, end: exitOnNextTurn },
      on() {},
      once(event, cb) { childHandlers.set(event, cb); },
      off(event) { childHandlers.delete(event); },
      kill: exitOnNextTurn,
    };
  };
  const pending = client.call('perform_action', params).catch(err => err);
  await new Promise(resolve => setImmediate(resolve));
  await client.close();
  const err = await pending;
  assert.equal(err.code, 'HELPER_CLOSED');
  assert.equal(err.effect, 'unknown', '线缆写的是 click，元数据不得标成 wait/not_dispatched');
  assert.equal(err.requiresReadback, true);
});

test('W1-06 R4 附带：createBackgroundForegroundRequiredError 保留 unknown 而不硬编码降级', () => {
  const explicitUnknown = safetyGuard.createBackgroundForegroundRequiredError('click', '', { effect: 'unknown' });
  assert.equal(explicitUnknown.effect, 'unknown');
  assert.equal(explicitUnknown.requiresReadback, true);

  const dispatched = safetyGuard.createBackgroundForegroundRequiredError('click', '', { dispatched: true });
  assert.equal(dispatched.effect, 'unknown');
  assert.equal(dispatched.requiresReadback, true);

  assert.equal(safetyGuard.createBackgroundForegroundRequiredError('click').effect, 'not_dispatched');
});

test('W1-06 R5 P1 B4-A：三处后台失败口径统一收敛到同一严格保守判定', () => {
  const spawnOptions = { windowsHide: true };
  assert.equal(typeof safetyGuard.resolveConservativeFailureEffect, 'function');

  // 只有外层+内层均精确 not_dispatched、dispatched === false 且 code 属纯派发前白名单才放行
  const proven = { effect: 'not_dispatched', dispatched: false, code: 'A11Y_ELEMENT_NOT_FOUND' };
  assert.equal(safetyGuard.resolveConservativeFailureEffect(proven, proven).effect, 'not_dispatched');
  assert.equal(safetyGuard.classifyBackgroundHelperFailure(proven, { platform: 'win32' }).effect, 'not_dispatched');

  // 所有伪装/缺失/矛盾组合一律 unknown + requiresReadback=true，且审计计入 unknown_effect
  const hostile = [
    { label: '大小写变体', record: { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, effect: 'NOT_DISPATCHED', dispatched: false, error: { code: 'A11Y_ELEMENT_NOT_FOUND', effect: 'NOT_DISPATCHED', dispatched: false } } },
    { label: '空白包裹', record: { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, effect: ' not_dispatched ', dispatched: false, error: { code: 'A11Y_ELEMENT_NOT_FOUND', effect: ' not_dispatched ', dispatched: false } } },
    { label: '缺 dispatched', record: { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, effect: 'not_dispatched', error: { code: 'A11Y_ELEMENT_NOT_FOUND', effect: 'not_dispatched' } } },
    { label: '无 code 仅 error.effect=unknown', record: { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, effect: 'not_dispatched', dispatched: false, error: { effect: 'unknown', dispatched: false } } },
    { label: '外层 unknown 配内层 not_dispatched', record: { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, effect: 'unknown', dispatched: false, error: { code: 'A11Y_ELEMENT_NOT_FOUND', effect: 'not_dispatched', dispatched: false } } },
    { label: 'A11Y_ACTION_UNSUPPORTED 非白名单', record: { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, effect: 'not_dispatched', dispatched: false, error: { code: 'A11Y_ACTION_UNSUPPORTED', effect: 'not_dispatched', dispatched: false } } },
    { label: '空串 effect', record: { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, effect: '', dispatched: false, error: { code: 'A11Y_ELEMENT_NOT_FOUND', effect: '', dispatched: false } } },
  ];
  for (const { label, record } of hostile) {
    const audit = safetyGuard.auditBackgroundInterference([record], { spawnOptions });
    assert.equal(audit.ok, false, `${label}: 审计必须 ok=false`);
    assert.equal(audit.counts.unknown_effect, 1, `${label}: 必须计入 unknown_effect`);
    // R6：直接传原始双层嵌套对象，绝不手工拍平，验证三处口径完全一致。
    const protocol = helperClientModule.createHelperProtocolError(record);
    assert.equal(protocol.effect, 'unknown', `${label}: helper-client 协议错误必须收敛 unknown`);
    assert.equal(protocol.requiresReadback, true, `${label}: helper-client 必须要求读回`);
    const verdict = safetyGuard.classifyBackgroundHelperFailure(record, { platform: 'win32' });
    assert.equal(verdict.effect, 'unknown', `${label}: classify 必须一致收敛 unknown`);
    assert.equal(verdict.requiresReadback, true, `${label}: classify 必须要求读回`);
  }
});

test('W1-06 R4 P2 B5-A 加固：dispatched=false 矛盾与空串 effect 一律 unknown + requiresReadback', () => {
  const contradictory = helperClientModule.createHelperProtocolError({ error: { code: 'A11Y_ELEMENT_NOT_FOUND', effect: 'dispatched', dispatched: false } });
  assert.equal(contradictory.effect, 'unknown');
  assert.equal(contradictory.requiresReadback, true);

  const empty = helperClientModule.createHelperProtocolError({ error: { code: 'A11Y_ELEMENT_NOT_FOUND', effect: '', dispatched: false } });
  assert.equal(empty.effect, 'unknown');
  assert.equal(empty.requiresReadback, true);

  const applied = helperClientModule.applyDispatchEffect(
    Object.assign(new Error('x'), { code: 'A11Y_ELEMENT_NOT_FOUND', effect: '' }),
    'perform_action',
    {},
  );
  assert.equal(applied.effect, 'unknown');
  assert.equal(applied.requiresReadback, true);
});

test('W1-06 R5 P1 B5-B：超时重试复用冻结的 payloadLine 与 dispatchMeta，绝不重读可变 params', async () => {
  const timerCallbacks = [];
  const writes = [];
  let actionReads = 0;
  let actionAfterFirstRead = 'wait';
  const params = { durationMs: 5 };
  Object.defineProperty(params, 'action', {
    enumerable: true,
    get() { actionReads += 1; return actionAfterFirstRead; },
  });

  const client = new helperClientModule.HelperClient(
    { command: 'synthetic-noop', args: [] },
    {
      timers: {
        setTimeout(fn) { timerCallbacks.push(fn); return { unref() {} }; },
        clearTimeout() {},
      },
    },
  );
  client.ensureStarted = async () => {
    client.child = {
      exitCode: null,
      signalCode: null,
      stdin: { write(payload) { writes.push(payload); return true; }, on() {}, end() {} },
      on() {}, once() {}, off() {}, kill() {},
    };
  };

  const pending = client.call('perform_action', params, { timeoutMs: 10, _retried: false }).catch(err => err);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes.length, 1);
  assert.equal(JSON.parse(writes[0]).params.action, 'wait');
  assert.equal(actionReads, 1, '首帧只读取一次 action');

  // 首帧写完后再篡改调用方 params：重试绝不能读取篡改后的 click
  actionAfterFirstRead = 'click';
  assert.equal(timerCallbacks.length, 1);
  timerCallbacks[0]();
  const rpcWrites = () => writes.map(line => JSON.parse(line)).filter(msg => msg.id !== '__cancel__');
  for (let i = 0; i < 5 && rpcWrites().length < 2; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  const retryPayload = rpcWrites()[1];
  assert.equal(rpcWrites().length, 2, '只读方法超时应重试一次');
  assert.equal(retryPayload.method, 'perform_action');
  assert.equal(retryPayload.params.action, 'wait', '重试必须复用冻结的 wait 负载，不得变成 click');
  assert.notEqual(retryPayload.id, JSON.parse(writes[0]).id, '重试帧使用新 id');
  assert.equal(actionReads, 1, '重试严禁重新读取原 params');
  assert.equal(client.pending.size, 1);
  timerCallbacks[timerCallbacks.length - 1]();
  const err = await pending;
  assert.equal(err.code, 'HELPER_TIMEOUT');
  assert.equal(client.pending.size, 0);
});

test('W1-06 R5 P2 B6-A 加固：confirmKeyRelease 拒绝 released:false/抛错 getter 且返回值浅拷贝', () => {
  const machine = safetyGuard.createHumanTakeoverStateMachine();
  assert.equal(machine.observe({ observationId: 'obs-r5-b6a', epoch: 0, taskId: 'task-r5-b6a', tag: 'initial' }).ok, true);
  const key = machine.noteKeyDown('shift');
  machine.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
  const round = machine.snapshot().releaseRequired.round;

  for (const bad of [
    { instanceId: key.instanceId, released: false },
    { instanceId: key.instanceId, released: 'yes' },
  ]) {
    const verdict = machine.confirmKeyRelease([bad], { round });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, 'KEY_RELEASE_RECEIPT_INVALID');
    assert.equal(machine.snapshot().releaseRequired.pending, true, '拒绝必须零污染');
  }

  const throwingReleased = {};
  Object.defineProperty(throwingReleased, 'instanceId', { enumerable: true, get() { return key.instanceId; } });
  Object.defineProperty(throwingReleased, 'released', { enumerable: true, get() { throw new Error('released getter exploded'); } });
  const throwingVerdict = machine.confirmKeyRelease([throwingReleased], { round });
  assert.equal(throwingVerdict.ok, false);
  assert.equal(throwingVerdict.code, 'KEY_RELEASE_RECEIPT_INVALID');
  assert.equal(machine.snapshot().releaseRequired.pending, true);

  const throwingArray = [];
  Object.defineProperty(throwingArray, 0, { enumerable: true, get() { throw new Error('index getter exploded'); } });
  throwingArray.length = 1;
  const indexVerdict = machine.confirmKeyRelease(throwingArray, { round });
  assert.equal(indexVerdict.ok, false);
  assert.equal(indexVerdict.code, 'KEY_RELEASE_RECEIPT_INVALID');
  assert.equal(machine.snapshot().releaseRequired.pending, true);

  // 抛错异常 message 的 toString 也抛错时不得外泄异常
  const hostileError = { get message() { throw new Error('message getter exploded'); } };
  const hostileItem = {};
  Object.defineProperty(hostileItem, 'instanceId', { enumerable: true, get() { return key.instanceId; } });
  Object.defineProperty(hostileItem, 'released', { enumerable: true, get() { throw hostileError; } });
  const hostileVerdict = machine.confirmKeyRelease([hostileItem], { round });
  assert.equal(hostileVerdict.ok, false);
  assert.equal(hostileVerdict.code, 'KEY_RELEASE_RECEIPT_INVALID');

  const released = machine.confirmKeyRelease([{ instanceId: key.instanceId, released: true }], { round });
  assert.equal(released.ok, true);
  released.released.push('tamper');
  released.pendingKeys.push({ instanceId: 'tamper', key: 'x' });
  const snapshot = machine.snapshot();
  assert.deepEqual(snapshot.releaseRequired.keys.map(item => item.released), [true], '调用方改写返回值不得污染内部快照');
});

test('W1-06 R5 P2 文案：createBackgroundForegroundRequiredError 在 effect=unknown 时提示先读回核对', () => {
  const err = safetyGuard.createBackgroundForegroundRequiredError('click', '', { effect: 'unknown' });
  assert.equal(err.effect, 'unknown');
  assert.equal(err.requiresReadback, true);
  assert.match(err.message, /Side effects are unknown/);
  assert.match(err.message, /read back/i);
  assert.doesNotMatch(err.message, /No action was dispatched/);
  assert.doesNotMatch(err.message, /Rerun desktop_task/);
});

test('W1-06 R5 P2 platform：granted 连续双真探针保持 granted；reconnecting 旧令牌失败包直接忽略', () => {
  const machine = platformModule.createMacPermissionStateMachine();
  machine.update({ accessibilityTrusted: true, screenRecordingGranted: true });
  for (let i = 0; i < 3; i += 1) {
    const stable = machine.update({ accessibilityTrusted: true, screenRecordingGranted: true });
    assert.equal(stable.ok, true, '已授权连续双真探针不得报 STALE_PERMISSION_PROBE');
    assert.equal(stable.state, 'granted');
    assert.equal(stable.canAutomate, true);
  }

  machine.update({ accessibilityTrusted: true, screenRecordingGranted: false });
  const round1 = machine.beginReconnect();
  const round2 = machine.beginReconnect();
  assert.equal(machine.state, 'reconnecting');

  // 旧轮次令牌的失败包必须忽略并报错，且不得作废当前轮次探针
  const staleFail = machine.update({ accessibilityTrusted: false, screenRecordingGranted: false }, { probeToken: round1.probeToken, probeSequence: round1.probeSequence });
  assert.equal(staleFail.ok, false);
  assert.equal(staleFail.code, 'STALE_PERMISSION_PROBE');
  assert.equal(staleFail.state, 'reconnecting');
  assert.equal(staleFail.activeProbe?.token, round2.probeToken);
  const missingTokenFail = machine.update({ accessibilityTrusted: false, screenRecordingGranted: false });
  assert.equal(missingTokenFail.ok, false);
  assert.equal(missingTokenFail.state, 'reconnecting');
  assert.equal(missingTokenFail.activeProbe?.token, round2.probeToken);

  const accepted = machine.update({ accessibilityTrusted: true, screenRecordingGranted: true }, { probeToken: round2.probeToken, probeSequence: round2.probeSequence });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.state, 'granted');
});

test('W1-06 R6 P1 B4-A：单次自有属性快照 + 严格类型 + 双层矛盾 unknown 三处口径一致', () => {
  const spawnOptions = { windowsHide: true };
  const E = { code: 'A11Y_ELEMENT_NOT_FOUND', effect: 'not_dispatched', dispatched: false };
  // 外层与内层均为合法纯派发前：放行
  const good = { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, ...E, error: E };
  assert.equal(safetyGuard.auditBackgroundInterference([good], { spawnOptions }).counts.unknown_effect, 0);
  assert.equal(helperClientModule.createHelperProtocolError({ error: E }).effect, 'not_dispatched');
  assert.equal(safetyGuard.classifyBackgroundHelperFailure(E, { platform: 'win32' }).effect, 'not_dispatched');

  // 原型链继承属性不得读取
  const proto = { code: 'A11Y_ELEMENT_NOT_FOUND', effect: 'not_dispatched', dispatched: false };
  const inherited = Object.create(proto);
  const inheritedRecord = { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, ...E, error: inherited };
  assert.equal(safetyGuard.auditBackgroundInterference([inheritedRecord], { spawnOptions }).counts.unknown_effect, 1);
  assert.equal(safetyGuard.classifyBackgroundHelperFailure(inherited, { platform: 'win32' }).effect, 'unknown');
  assert.equal(helperClientModule.createHelperProtocolError({ error: inherited }).effect, 'unknown');

  // 可变 getter 双读：首次返回合法、二次返回恶意 —— 单次快照后两处一致
  let effectReads = 0;
  const mutableErr = {};
  Object.defineProperty(mutableErr, 'code', { enumerable: true, value: 'A11Y_ELEMENT_NOT_FOUND' });
  Object.defineProperty(mutableErr, 'dispatched', { enumerable: true, value: false });
  Object.defineProperty(mutableErr, 'effect', {
    enumerable: true,
    get() { effectReads += 1; return effectReads === 1 ? 'not_dispatched' : 'unknown'; },
  });
  const mutableRecord = { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, ...E, error: mutableErr };
  const auditMutable = safetyGuard.auditBackgroundInterference([mutableRecord], { spawnOptions });
  assert.equal(auditMutable.ok, true);
  assert.equal(effectReads, 1, '单次快照只读取 effect 一次');
  effectReads = 0;
  const classifyMutable = safetyGuard.classifyBackgroundHelperFailure(mutableErr, { platform: 'win32' });
  assert.equal(classifyMutable.effect, 'not_dispatched');
  assert.equal(effectReads, 1);

  // 严格类型：code 非字符串 / dispatched 非 boolean 一律 unknown，且绝不抛未捕获 TypeError
  for (const bad of [
    { code: ['A11Y_ELEMENT_NOT_FOUND'], effect: 'not_dispatched', dispatched: false },
    { code: { toString: null }, effect: 'not_dispatched', dispatched: false },
    { code: 'A11Y_ELEMENT_NOT_FOUND', effect: 'not_dispatched', dispatched: 'false' },
    { code: 'A11Y_ELEMENT_NOT_FOUND', effect: 'not_dispatched', dispatched: 0 },
    { code: 'A11Y_ELEMENT_NOT_FOUND', effect: 'not_dispatched', dispatched: null },
  ]) {
    const record = { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, ...E, error: bad };
    assert.equal(safetyGuard.auditBackgroundInterference([record], { spawnOptions }).counts.unknown_effect, 1, JSON.stringify(bad));
    const protocol = helperClientModule.createHelperProtocolError({ error: bad });
    assert.equal(protocol.effect, 'unknown', JSON.stringify(bad));
    assert.equal(protocol.requiresReadback, true);
    assert.equal(safetyGuard.classifyBackgroundHelperFailure(bad, { platform: 'win32' }).effect, 'unknown', JSON.stringify(bad));
  }

  // 抛错 getter 绝不让 Promise 卡死或异常外泄
  const throwingErr = {};
  Object.defineProperty(throwingErr, 'effect', { enumerable: true, get() { throw new Error('effect exploded'); } });
  const protocolThrowing = helperClientModule.createHelperProtocolError({ error: throwingErr });
  assert.equal(protocolThrowing.effect, 'unknown');
  assert.equal(protocolThrowing.requiresReadback, true);
  assert.equal(safetyGuard.classifyBackgroundHelperFailure(throwingErr, { platform: 'win32' }).effect, 'unknown');
  assert.equal(safetyGuard.auditBackgroundInterference([{ method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, ...E, error: throwingErr }], { spawnOptions }).counts.unknown_effect, 1);

  // 双层矛盾组合直接传原始双层嵌套对象，三处完全一致
  const contradictoryRecords = [
    { ...E, effect: 'unknown', error: E },
    { ...E, error: { effect: 'unknown' } },
    { ...E, effect: ' UNKNOWN ', error: E },
  ];
  for (const record of contradictoryRecords) {
    const full = { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, ...record };
    const audit = safetyGuard.auditBackgroundInterference([full], { spawnOptions });
    assert.equal(audit.ok, false);
    assert.equal(audit.counts.unknown_effect, 1, JSON.stringify(record));
    const protocol = helperClientModule.createHelperProtocolError({ ...record });
    assert.equal(protocol.effect, 'unknown', JSON.stringify(record));
    assert.equal(protocol.requiresReadback, true);
    const verdict = safetyGuard.classifyBackgroundHelperFailure(record, { platform: 'win32' });
    assert.equal(verdict.effect, 'unknown', JSON.stringify(record));
    assert.equal(verdict.requiresReadback, true);
  }
});

test('W1-06 R6 P1 B5-B：封死 _frozen 外部注入与 pending 篡改；并发超时 stdin=null 竞态；精确数值保留', async () => {
  const timerCallbacks = [];
  const writes = [];
  const params = { durationMs: 5, action: 'wait', big: 1.2345678901234567, huge: 1e21 };
  const client = new helperClientModule.HelperClient(
    { command: 'synthetic-noop', args: [] },
    { timers: { setTimeout(fn) { timerCallbacks.push(fn); return { unref() {} }; }, clearTimeout() {} } },
  );
  let spawns = 0;
  client.ensureStarted = async () => {
    spawns += 1;
    client.child = {
      exitCode: null,
      signalCode: null,
      stdin: { write(payload) { writes.push(payload); return true; }, on() {}, end() {} },
      on() {}, once() {}, off() {}, kill() {},
    };
  };

  // 外部尝试注入 _frozen/_retried：必须被忽略，按调用方实际 method/params 真实派发（不得变成 list_windows）
  const injectedPending = client.call('perform_action', params, {
    timeoutMs: 10,
    _frozen: { payloadLine: '{"id":"x","method":"list_windows","params":{}}', frozenParams: {}, dispatchMeta: { method: 'list_windows', action: null, effect: 'not_dispatched' } },
    _retried: true,
  }).catch(err => err);
  await new Promise(r => setImmediate(r));
  const firstWrite = JSON.parse(writes[0]);
  assert.equal(firstWrite.method, 'perform_action');
  assert.equal(firstWrite.params.action, 'wait');
  const firstParamsSegment = writes[0].slice(writes[0].indexOf('"params":') + 9).trim();

  // 外部篡改 pending 条目 params 不应影响重试负载
  const pendingEntry = [...client.pending.values()][0];
  assert.ok(pendingEntry, '首帧必须进入 pending');
  assert.equal(pendingEntry.method, 'perform_action');
  assert.equal(pendingEntry.params.action, 'wait');
  // R8 B：公开视图只读且不含 resolve/reject/set/clear/delete；任何篡改尝试都不得影响真实在途请求。
  assert.throws(() => { pendingEntry.params = { action: 'click' }; }, TypeError);
  assert.throws(() => { pendingEntry.method = 'list_windows'; }, TypeError);
  assert.equal(typeof pendingEntry.resolve, 'undefined');
  assert.equal(typeof client.pending.set, 'undefined');
  assert.equal(typeof client.pending.clear, 'undefined');
  assert.equal(typeof client.pending.delete, 'undefined');
  assert.equal(client.pending.size, 1, '篡改尝试后真实在途请求仍在');
  timerCallbacks[0]();
  for (let i = 0; i < 10 && writes.length < 3; i += 1) await new Promise(r => setTimeout(r, 5));
  const rpcWrites = writes.map(w => JSON.parse(w)).filter(msg => msg.id !== '__cancel__');
  assert.equal(rpcWrites.length, 2, 'wait 应重试一次');
  assert.equal(rpcWrites[1].params.action, 'wait', '重试必须保留冻结 wait 而非被篡改 click');
  const retryParamsSegment = writes[writes.length - 1].slice(writes[writes.length - 1].indexOf('"params":') + 9).trim();
  assert.equal(retryParamsSegment, firstParamsSegment, '重试必须原样保留首帧 JSON 数值片段');
  assert.match(retryParamsSegment, /1\.2345678901234567/);
  assert.equal(spawns, 2);
  timerCallbacks[timerCallbacks.length - 1]();
  const injected = await injectedPending;
  assert.equal(injected.code, 'HELPER_TIMEOUT');

  // 并发：一个请求超时触发 poisonAndRestart 置 child=null，另一并发请求此时写入不得抛未捕获 TypeError
  const writes2 = [];
  const timers2 = [];
  const client2 = new helperClientModule.HelperClient(
    { command: 'synthetic-noop', args: [] },
    { timers: { setTimeout(fn) { timers2.push(fn); return { unref() {} }; }, clearTimeout() {} } },
  );
  let spawn2 = 0;
  client2.ensureStarted = async () => {
    spawn2 += 1;
    client2.child = {
      exitCode: null,
      signalCode: null,
      stdin: { write(payload) { writes2.push(payload); return true; }, on() {}, end() {} },
      on() {}, once() {}, off() {}, kill() {},
    };
  };
  const p1 = client2.call('health', {}, { timeoutMs: 10 }).catch(err => err);
  await new Promise(r => setImmediate(r));
  // 模拟并发请求在 child 被 poisonAndRestart 置空后的写入窗口：第二请求 ensureStarted 后 child 被清空
  const p2 = client2.call('perform_action', { action: 'click' }, { timeoutMs: 10 }).catch(err => err);
  client2.child = null;
  const r2 = await p2;
  // R7 P1-2：写入前校验不可写 → 0 帧写出，可证明未派发（不再经保守判定降级为 unknown）
  assert.equal(r2.code, 'HELPER_STDIN_UNAVAILABLE');
  assert.equal(r2.effect, 'not_dispatched');
  assert.equal(r2.dispatched, false);
  assert.equal(r2.requiresReadback, false);
  // 首个只读 health 超时按设计重试一次；再超时后以 HELPER_TIMEOUT 结算
  timers2[0]();
  for (let i = 0; i < 10 && timers2.length < 2; i += 1) await new Promise(r => setTimeout(r, 5));
  const p1First = await Promise.race([
    p1,
    new Promise(r => setTimeout(() => r('pending'), 50)),
  ]);
  assert.equal(p1First, 'pending', '只读 health 首次超时应进入重试而非直接失败');
  timers2[timers2.length - 1]();
  assert.equal((await p1).code, 'HELPER_TIMEOUT');
});

test('W1-06 R6 P2 platform：granted 旧轮失败包忽略不退回 revoked；未授权重连失败清 probe；抛错 getter 结构化', () => {
  const machine = platformModule.createMacPermissionStateMachine();
  machine.update({ accessibilityTrusted: true, screenRecordingGranted: true });
  // granted 时收到带旧令牌的失败包：直接忽略报错，不退回 revoked
  const staleFail = machine.update({ accessibilityTrusted: false, screenRecordingGranted: false }, { probeToken: 'old-token' });
  assert.equal(staleFail.ok, false);
  assert.equal(staleFail.code, 'STALE_PERMISSION_PROBE');
  assert.equal(staleFail.state, 'granted');
  assert.equal(staleFail.canAutomate, true);
  // 无令牌真实撤权仍退回 revoked
  const realRevoke = machine.update({ accessibilityTrusted: true, screenRecordingGranted: false });
  assert.equal(realRevoke.state, 'revoked');

  // 从未授权过时重连失败必须清空 activeProbe，同 token 后续不能恢复
  const never = platformModule.createMacPermissionStateMachine();
  never.update({ accessibilityTrusted: false, screenRecordingGranted: false });
  const probe = never.beginReconnect();
  assert.equal(probe.ok, true);
  const failed = never.update({ accessibilityTrusted: false, screenRecordingGranted: false }, { probeToken: probe.probeToken, probeSequence: probe.probeSequence });
  assert.equal(failed.ok, true);
  assert.equal(failed.state, 'denied');
  assert.equal(failed.activeProbe, null, '重连失败必须清空 activeProbe');
  assert.equal(never.snapshot().activeProbe, null, '快照不得残留旧探针');

  // 抛错 health getter 必须返回结构化错误且状态零污染
  const throwing = {};
  Object.defineProperty(throwing, 'accessibilityTrusted', { enumerable: true, get() { throw new Error('health getter exploded'); } });
  const verdict = machine.update(throwing);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'PERMISSION_HEALTH_UNREADABLE');
  assert.equal(machine.state, 'revoked');
});

test('W1-06 R7 P1-1/P1-2/P1-3/P2-2/P2-3：单次自有快照三处一致、私有重试通道、序列化失败拒绝、空文案回退、旧令牌永久作废', async () => {
  const spawnOptions = { windowsHide: true };
  const E = { code: 'A11Y_ELEMENT_NOT_FOUND', effect: 'not_dispatched', dispatched: false };

  // P1-1：顶层 error 只读一次；三处口径一致且无原型回退
  const makeRecord = () => {
    let reads = 0;
    const call = {
      method: 'perform_action',
      params: { action: 'ax_press', elementId: 'e1' },
      ...E,
      get error() { reads += 1; return reads === 1 ? { ...E, effect: 'unknown', dispatched: true } : E; },
    };
    return { call, reads: () => reads };
  };
  const a = makeRecord();
  assert.equal(safetyGuard.auditBackgroundInterference([a.call], { spawnOptions }).ok, false);
  assert.equal(a.reads(), 1, '顶层 error 只读一次');
  assert.equal(safetyGuard.classifyBackgroundHelperFailure(makeRecord().call, { platform: 'win32' }).effect, 'unknown');
  assert.equal(helperClientModule.createHelperProtocolError(makeRecord().call).effect, 'unknown');

  // 单参 classify 检查嵌套 error；双层矛盾与 null code 三处一致 unknown
  for (const [outer, inner] of [
    [{ code: 'HELPER_TIMEOUT_AFTER_DISPATCH', effect: 'not_dispatched', dispatched: false }, E],
    [{ ...E }, { code: null, effect: 'not_dispatched', dispatched: false }],
  ]) {
    const record = { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, ...outer, error: inner };
    assert.equal(safetyGuard.auditBackgroundInterference([record], { spawnOptions }).counts.unknown_effect, 1, JSON.stringify([outer, inner]));
    assert.equal(safetyGuard.classifyBackgroundHelperFailure(record, { platform: 'win32' }).effect, 'unknown');
    assert.equal(helperClientModule.createHelperProtocolError(record).effect, 'unknown');
  }

  // 仅带 effect=' UNKNOWN ' 的失败信号必须计入 unknown_effect
  const spaced = safetyGuard.auditBackgroundInterference([
    { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, error: { effect: ' UNKNOWN ' } },
  ], { spawnOptions });
  assert.equal(spaced.ok, false);
  assert.equal(spaced.counts.unknown_effect, 1);

  // 嵌套 code getter 删除自有 dispatched 后不得回退到原型继承 false
  const proto = { dispatched: false };
  const driftErr = Object.create(proto);
  Object.defineProperty(driftErr, 'code', { enumerable: true, get() { delete driftErr.dispatched; return 'A11Y_ELEMENT_NOT_FOUND'; } });
  Object.defineProperty(driftErr, 'dispatched', { enumerable: true, configurable: true, value: false });
  Object.defineProperty(driftErr, 'effect', { enumerable: true, value: 'not_dispatched' });
  assert.equal(safetyGuard.classifyBackgroundHelperFailure({ error: driftErr }, { platform: 'win32' }).effect, 'unknown');
  assert.equal(helperClientModule.createHelperProtocolError({ error: driftErr }).effect, 'unknown');

  // 异步 write 回调中 err.code getter 抛错不得外泄未捕获异常，必须结算 Promise
  const uncaught = [];
  const onUncaught = err => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  try {
    const writeClient = new helperClientModule.HelperClient(
      { command: 'synthetic-noop', args: [] },
      { timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} } },
    );
    writeClient.ensureStarted = async () => {
      writeClient.child = {
        exitCode: null, signalCode: null,
        stdin: {
          write(_p, cb) {
            const hostile = new Error('boom');
            Object.defineProperty(hostile, 'code', { enumerable: true, get() { throw new Error('code getter exploded'); } });
            setImmediate(() => cb(hostile));
            return true;
          },
          on() {}, end() {},
        },
        on() {}, once() {}, off() {}, kill() {},
      };
    };
    const settled = await Promise.race([
      writeClient.call('perform_action', { action: 'click' }).catch(err => err),
      new Promise(resolve => setTimeout(() => resolve({ code: 'HUNG' }), 200)),
    ]);
    assert.notEqual(settled.code, 'HUNG', 'Promise 必须结算');
    assert.equal(settled.effect, 'unknown');
    assert.equal(uncaught.length, 0, 'write 回调不得抛出未捕获异常');
    assert.equal(writeClient.pending.size, 0);
  } finally {
    process.off('uncaughtException', onUncaught);
  }

  // P1-2：无公开 _callInternal；并发超时同伴标记 causedByPeerRestart 且不连锁重启新一代
  assert.equal(typeof helperClientModule.HelperClient.prototype._callInternal, 'undefined', '内部发送入口必须私有');
  const timers = [];
  const frames = [];
  const restarts = [];
  const client = new helperClientModule.HelperClient(
    { command: 'synthetic-noop', args: [] },
    { timers: { setTimeout(fn) { timers.push(fn); return { unref() {} }; }, clearTimeout() {} } },
  );
  let generation = 0;
  client.emitDiagnostic = d => { if (d.kind === 'helper_restarted') restarts.push(generation); };
  client.ensureStarted = async () => {
    // 子进程仍存活时短接：并发请求共用同一代，仅在 poisonAndRestart 清空 child 后重启才递增。
    if (client.child) return;
    generation += 1;
    const g = generation;
    let done;
    client.child = {
      g, exitCode: null, signalCode: null, kill() {}, once(k, f) { if (k === 'exit') done = f; },
      stdin: {
        end() { queueMicrotask(() => done?.()); },
        write(line) { const msg = JSON.parse(line); if (msg.id !== '__cancel__') frames.push([g, msg.method, msg.params]); return true; },
      },
      on() {}, off() {},
    };
  };
  // 只读方法超时后按设计会重试一次（R6 用例已覆盖）；此处超时后立即置 aborted 抑制重试，
  // 否则重试注册的新定时器永不触发，测试将在事件循环耗尽后挂起。
  const healthAbort = new AbortController();
  const peerHealth = client.call('health', {}, { timeoutMs: 10, signal: healthAbort.signal }).catch(err => err);
  const peerWrite = client.call('perform_action', { action: 'click' }, { timeoutMs: 10 }).catch(err => err);
  await new Promise(resolve => setImmediate(resolve));
  // 只触发 health 的超时定时器（第一个注册）
  timers[0]();
  healthAbort.abort();
  const healthErr = await peerHealth;
  const writeErr = await peerWrite;
  assert.equal(healthErr.code, 'HELPER_TIMEOUT');
  assert.equal(writeErr.code, 'HELPER_RESTARTED_ABORTED');
  assert.equal(writeErr.causedByPeerRestart, true);
  assert.equal(writeErr.effect, 'unknown');
  assert.equal(writeErr.requiresReadback, true);
  assert.deepEqual(restarts, [1], '只毒杀第 1 代，绝不连锁重启新一代');
  assert.deepEqual(frames.filter(f => f[1] === 'perform_action'), [[1, 'perform_action', { action: 'click' }]], '同伴写请求不重发');
  await client.close();

  // 标记不可写但带 write 的假流：结构化 HELPER_STDIN_UNAVAILABLE，绝不尝试写入
  const notWritable = new helperClientModule.HelperClient(
    { command: 'synthetic-noop', args: [] },
    { timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} } },
  );
  let attempted = 0;
  notWritable.ensureStarted = async () => {
    notWritable.child = {
      exitCode: null, signalCode: null,
      stdin: { writable: false, destroyed: false, writableEnded: false, write() { attempted += 1; return true; }, on() {}, end() {} },
      on() {}, once() {}, off() {}, kill() {},
    };
  };
  const unavailable = await notWritable.call('perform_action', { action: 'click' }).catch(err => err);
  assert.equal(unavailable.code, 'HELPER_STDIN_UNAVAILABLE');
  assert.equal(unavailable.effect, 'not_dispatched');
  assert.equal(unavailable.dispatched, false);
  assert.equal(attempted, 0, '不可写流不得尝试写入');

  // P1-3：params 序列化失败必须结构化拒绝，写入 0 帧、无重试、无遗留 pending
  const serTimers = [];
  const serFrames = [];
  const serClient = new helperClientModule.HelperClient(
    { command: 'synthetic-noop', args: [] },
    { timers: { setTimeout(fn) { serTimers.push(fn); return { unref() {} }; }, clearTimeout() {} } },
  );
  serClient.ensureStarted = async () => {
    serClient.child = {
      exitCode: null, signalCode: null,
      stdin: { write(line) { serFrames.push(JSON.parse(line)); return true; }, on() {}, end() {} },
      on() {}, once() {}, off() {}, kill() {},
    };
  };
  const serErr = await serClient.call('capture', { mode: 'window', windowId: 42, get region() { throw new Error('region getter exploded'); } }).catch(err => err);
  assert.equal(serErr.code, 'HELPER_SERIALIZATION_FAILED');
  assert.equal(serErr.effect, 'not_dispatched');
  assert.equal(serErr.dispatched, false);
  assert.equal(serErr.requiresReadback, false);
  assert.equal(serFrames.length, 0, '序列化失败绝不得写入任何帧');
  assert.equal(serTimers.length, 0, '序列化失败不得注册超时重试定时器');
  assert.equal(serClient.pending.size, 0, '不得遗留 pending');

  // P2-2：非法 dispatched/effect 值一律走 unknown 文案，绝不提示可重跑
  for (const opts of [
    { dispatched: 'true' },
    { effect: ['unknown'] },
    { effect: ' NOT_DISPATCHED ' },
    { effect: 'not_dispatched', dispatched: 'false' },
  ]) {
    const err = safetyGuard.createBackgroundForegroundRequiredError('click', '', opts);
    assert.equal(err.effect, 'unknown', JSON.stringify(opts));
    assert.equal(err.requiresReadback, true);
    assert.doesNotMatch(err.message, /No action was dispatched/);
  }

  // P2-2：协议层空串/全空白 message 回退默认文案
  for (const message of ['', '   ']) {
    const err = helperClientModule.createHelperProtocolError({ error: { code: 'A11Y_ELEMENT_NOT_FOUND', message, effect: 'not_dispatched', dispatched: false } });
    assert.equal(err.message, 'Desktop helper returned an error.');
  }

  // P2-3：从未授权重连失败后旧令牌永久作废；非法/继承 token 不生效
  const never = platformModule.createMacPermissionStateMachine();
  never.update({ accessibilityTrusted: false, screenRecordingGranted: false });
  const probe = never.beginReconnect();
  never.update({ accessibilityTrusted: false, screenRecordingGranted: false }, { probeToken: probe.probeToken, probeSequence: probe.probeSequence });
  assert.equal(never.snapshot().activeProbe, null);
  const replayed = never.update({ accessibilityTrusted: true, screenRecordingGranted: true }, { probeToken: probe.probeToken, probeSequence: probe.probeSequence });
  assert.equal(replayed.canAutomate, false, '过期令牌重放绝不得进入 granted');
  assert.equal(replayed.ok, false);
  for (const badToken of [null, '', false, 123]) {
    const verdict = never.update({ accessibilityTrusted: true, screenRecordingGranted: true }, { probeToken: badToken });
    assert.equal(verdict.ok, false, `非法 token=${String(badToken)} 必须拒绝`);
    assert.equal(verdict.canAutomate, false);
  }
  const inherited = Object.create({ accessibilityTrusted: true, screenRecordingGranted: true });
  const inheritedVerdict = never.update(inherited);
  assert.equal(inheritedVerdict.canAutomate, false, '原型继承的双真字段不得生效');
});

test('W1-06 R8 A：任意深度 / 自引用 / 异常 error 层统一单读快照，三处 100% 收敛 unknown', () => {
  const spawnOptions = { windowsHide: true };
  const AX = { code: 'A11Y_ELEMENT_NOT_FOUND', effect: 'not_dispatched', dispatched: false };
  const E0 = { code: 'A11Y_ELEMENT_NOT_FOUND', effect: 'not_dispatched', dispatched: false };
  const callParams = { action: 'ax_press', elementId: 'e1' };

  // 1) 三层嵌套：最深层 effect=unknown + dispatched=true 必须让三处全部 unknown
  const deep = { method: 'perform_action', params: callParams, ...AX, error: { ...E0, error: { effect: 'unknown', dispatched: true } } };
  assert.equal(safetyGuard.auditBackgroundInterference([deep], { spawnOptions }).ok, false, '三层链审计必须 ok=false');
  assert.equal(safetyGuard.auditBackgroundInterference([deep], { spawnOptions }).counts.unknown_effect, 1);
  assert.equal(helperClientModule.createHelperProtocolError(deep).effect, 'unknown');
  assert.equal(helperClientModule.createHelperProtocolError(deep).requiresReadback, true);
  assert.equal(safetyGuard.classifyBackgroundHelperFailure(deep, { platform: 'win32' }).effect, 'unknown');

  // 2) 自引用环 r.error = r：绝不重复读取、绝不栈溢出，三处 unknown
  const cyclic = { method: 'perform_action', params: callParams, ...AX };
  cyclic.error = cyclic;
  assert.equal(safetyGuard.auditBackgroundInterference([cyclic], { spawnOptions }).counts.unknown_effect, 1);
  assert.equal(helperClientModule.createHelperProtocolError(cyclic).effect, 'unknown');
  assert.equal(safetyGuard.classifyBackgroundHelperFailure(cyclic, { platform: 'win32' }).effect, 'unknown');

  // 3) 自有 error 为非对象（'boom'）或 getter 抛错：一律 unknown
  const stringError = { method: 'perform_action', params: callParams, ...AX, error: 'boom' };
  assert.equal(safetyGuard.auditBackgroundInterference([stringError], { spawnOptions }).counts.unknown_effect, 1);
  assert.equal(helperClientModule.createHelperProtocolError(stringError).effect, 'unknown');
  assert.equal(safetyGuard.classifyBackgroundHelperFailure(stringError, { platform: 'win32' }).effect, 'unknown');
  const throwingError = { method: 'perform_action', params: callParams, ...AX };
  Object.defineProperty(throwingError, 'error', { enumerable: true, get() { throw new Error('error getter exploded'); } });
  assert.equal(safetyGuard.auditBackgroundInterference([throwingError], { spawnOptions }).counts.unknown_effect, 1);
  assert.equal(helperClientModule.createHelperProtocolError(throwingError).effect, 'unknown');
  assert.equal(safetyGuard.classifyBackgroundHelperFailure(throwingError, { platform: 'win32' }).effect, 'unknown');

  // 4) 超深链：截断并保守 unknown（不无限递归）
  let node = { effect: 'not_dispatched', dispatched: false };
  const root = node;
  for (let i = 0; i < 40; i += 1) { node.error = { effect: 'not_dispatched', dispatched: false }; node = node.error; }
  const deepChain = safetyGuard.snapshotFailureChain(root);
  assert.equal(deepChain.truncated, true, '超深链必须截断');
  assert.equal(deepChain.effect, 'unknown');

  // 5) message 单读一次：绝不读取原生 Error.stack 触发二次 message getter
  let messageReads = 0;
  const hostile = new Error('boom');
  Object.defineProperty(hostile, 'message', { enumerable: true, configurable: true, get() { messageReads += 1; return 'hostile message'; } });
  const cloned = helperClientModule.cloneDispatchError(hostile);
  assert.equal(cloned.message, 'hostile message');
  assert.equal(messageReads, 1, 'message 只读一次（不得经 stack 二次读取）');
  const protocol = helperClientModule.createHelperProtocolError({ error: hostile });
  assert.equal(protocol.message, 'hostile message');
  assert.equal(messageReads, 2, '协议错误只再读一次 message');
});

test('W1-06 R8 F/G/H：显式 effect:null 保守、探针字段不可绕过、审计 method 漏检回归与非字符串 action 拒绝', async () => {
  const spawnOptions = { windowsHide: true };

  // F：显式 { effect: null } / { effect: undefined } 绝不得提示未派发可重跑
  for (const opts of [{ effect: null }, { effect: undefined }, { effect: 'not_dispatched', dispatched: null }]) {
    const err = safetyGuard.createBackgroundForegroundRequiredError('click', '', opts);
    assert.equal(err.effect, 'unknown', JSON.stringify(opts));
    assert.equal(err.requiresReadback, true);
    assert.doesNotMatch(err.message, /No action was dispatched/);
    assert.doesNotMatch(err.message, /Rerun desktop_task/);
  }
  assert.equal(safetyGuard.createBackgroundForegroundRequiredError('click').effect, 'not_dispatched', '完全未传 effect 才默认 not_dispatched');

  // H1：method getter 抛错必须计入违例（绝不误放行）
  const throwingMethod = { params: { action: 'ax_press', elementId: 'e1' } };
  Object.defineProperty(throwingMethod, 'method', { enumerable: true, get() { throw new Error('method getter exploded'); } });
  const throwingAudit = safetyGuard.auditBackgroundInterference([throwingMethod], { spawnOptions });
  assert.equal(throwingAudit.ok, false, 'method 不可读必须 ok=false');
  assert.equal(throwingAudit.counts.unknown_effect, 1);

  // H1：原型继承 method 仍须走保守违例检测（pointer_disturbance 不得被跳过）
  const inheritedCall = Object.create({ method: 'perform_action' });
  inheritedCall.params = { action: 'click' };
  inheritedCall.dispatched = true;
  const inheritedAudit = safetyGuard.auditBackgroundInterference([inheritedCall], { spawnOptions });
  assert.equal(inheritedAudit.ok, false);
  assert.equal(inheritedAudit.counts.pointer_disturbance, 1, '继承 method 的扰动动作必须被审计');

  // H2：perform_action 非字符串 action（含 { toString: null }）结构化拒绝，0 帧写出
  const frames = [];
  const client = new helperClientModule.HelperClient(
    { command: 'synthetic-noop', args: [] },
    { timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} } },
  );
  client.ensureStarted = async () => {
    client.child = {
      exitCode: null, signalCode: null,
      stdin: { write(line) { frames.push(line); return true; }, on() {}, end() {} },
      on() {}, once() {}, off() {}, kill() {},
    };
  };
  const invalid = await client.call('perform_action', { action: { toString: null } }).catch(err => err);
  assert.equal(invalid.code, 'HELPER_INVALID_PARAMS');
  assert.equal(invalid.effect, 'not_dispatched');
  assert.equal(invalid.dispatched, false);
  assert.equal(invalid.requiresReadback, false);
  assert.equal(frames.length, 0, '非法 action 绝不得写入任何帧');

  // H3：只读方法两次超时统一 not_dispatched / requiresReadback=false
  const timers = [];
  const readOnly = new helperClientModule.HelperClient(
    { command: 'synthetic-noop', args: [] },
    { timers: { setTimeout(fn) { timers.push(fn); return { unref() {} }; }, clearTimeout() {} } },
  );
  readOnly.ensureStarted = async () => {
    readOnly.child = {
      exitCode: null, signalCode: null,
      stdin: { write() { return true; }, on() {}, end() {} },
      on() {}, once() {}, off() {}, kill() {},
    };
  };
  const healthPending = readOnly.call('health', {}, { timeoutMs: 10 }).catch(err => err);
  await new Promise(resolve => setImmediate(resolve));
  timers[0]();
  for (let i = 0; i < 10 && timers.length < 2; i += 1) await new Promise(r => setTimeout(r, 5));
  assert.equal(timers.length, 2, '只读方法首次超时后应重试一次');
  timers[timers.length - 1]();
  const healthErr = await healthPending;
  assert.equal(healthErr.code, 'HELPER_TIMEOUT');
  assert.equal(healthErr.effect, 'not_dispatched', '只读超时不得产生写入副作用口径');
  assert.equal(healthErr.requiresReadback, false);

  // G：payload 携带自有 { probeToken: undefined } / 原型继承 probeToken + probeSequence 绝不得绕过重连校验
  const machine = platformModule.createMacPermissionStateMachine();
  machine.update({ accessibilityTrusted: true, screenRecordingGranted: true });
  machine.update({ accessibilityTrusted: true, screenRecordingGranted: false });
  const round = machine.beginReconnect();
  assert.equal(machine.state, 'reconnecting');
  const ownUndefined = machine.update({ accessibilityTrusted: true, screenRecordingGranted: true, probeToken: undefined });
  assert.equal(ownUndefined.ok, false, '自有 undefined probeToken 必须按严格探针校验拒绝');
  assert.equal(ownUndefined.canAutomate, false);
  const inherited = Object.create({ probeToken: round.probeToken });
  inherited.accessibilityTrusted = true;
  inherited.screenRecordingGranted = true;
  inherited.probeSequence = round.probeSequence;
  const inheritedVerdict = machine.update(inherited);
  assert.equal(inheritedVerdict.ok, false, '原型继承 probeToken 必须拒绝（令牌必须自有）');
  assert.equal(inheritedVerdict.canAutomate, false);
  const accepted = machine.update(
    { accessibilityTrusted: true, screenRecordingGranted: true },
    { probeToken: round.probeToken, probeSequence: round.probeSequence },
  );
  assert.equal(accepted.ok, true, '自有当前令牌 + 匹配序号仍必须放行');
  assert.equal(accepted.state, 'granted');
});

test('W1-06 R9 F/A：原型继承 effect/dispatched/requiresReadback 保守 unknown；requiresReadback 三处统一口径', () => {
  const spawnOptions = { windowsHide: true };

  // F：原型链继承 effect:'unknown' / dispatched:true / requiresReadback:true 一律保守 unknown
  for (const proto of [
    { effect: 'unknown' },
    { effect: 'not_dispatched', dispatched: true },
    { requiresReadback: true },
    { effect: 'not_dispatched', dispatched: false, requiresReadback: true },
  ]) {
    const opts = Object.create(proto);
    const err = safetyGuard.createBackgroundForegroundRequiredError('click', '', opts);
    assert.equal(err.effect, 'unknown', JSON.stringify(proto));
    assert.equal(err.requiresReadback, true);
    assert.doesNotMatch(err.message, /No action was dispatched/);
  }
  // 原型链 getter 抛错亦保守 unknown，绝不外泄
  const throwingProto = Object.create({});
  Object.defineProperty(throwingProto, 'effect', { enumerable: true, get() { throw new Error('proto effect'); } });
  const throwingErr = safetyGuard.createBackgroundForegroundRequiredError('click', '', throwingProto);
  assert.equal(throwingErr.effect, 'unknown');
  assert.equal(throwingErr.requiresReadback, true);
  // 完全未提供任何字段（自有与原型链均无）才默认 not_dispatched
  assert.equal(safetyGuard.createBackgroundForegroundRequiredError('click', '', Object.create(null)).effect, 'not_dispatched');

  // A：任一层 requiresReadback === true / 非布尔 / 抛错 → 三处统一 unknown + requiresReadback:true
  const base = { code: 'A11Y_ELEMENT_NOT_FOUND', effect: 'not_dispatched', dispatched: false };
  const throwingReadback = {};
  Object.defineProperty(throwingReadback, 'requiresReadback', { enumerable: true, get() { throw new Error('rb'); } });
  const hostile = [
    { ...base, requiresReadback: true },
    { ...base, requiresReadback: 'yes' },
    { ...base, error: { ...base, requiresReadback: true } },
  ];
  const makeCall = record => ({ method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' }, ...record });
  for (const record of hostile) {
    const audit = safetyGuard.auditBackgroundInterference([makeCall(record)], { spawnOptions });
    assert.equal(audit.ok, false, 'requiresReadback 未知必须计为错误证据');
    assert.equal(audit.counts.unknown_effect, 1);
    const verdict = safetyGuard.classifyBackgroundHelperFailure(record, { platform: 'win32' });
    assert.equal(verdict.effect, 'unknown');
    assert.equal(verdict.requiresReadback, true);
    const protocol = helperClientModule.createHelperProtocolError(record);
    assert.equal(protocol.effect, 'unknown');
    assert.equal(protocol.requiresReadback, true);
  }
  // 抛错 requiresReadback getter 亦不抛未捕获异常，三处统一 unknown
  const throwingCall = { method: 'perform_action', params: { action: 'ax_press', elementId: 'e1' } };
  Object.defineProperty(throwingCall, 'requiresReadback', { enumerable: true, get() { throw new Error('rb'); } });
  const throwingAudit = safetyGuard.auditBackgroundInterference([throwingCall], { spawnOptions });
  assert.equal(throwingAudit.ok, false);
  assert.equal(throwingAudit.counts.unknown_effect, 1);
  assert.equal(safetyGuard.classifyBackgroundHelperFailure(throwingReadback, { platform: 'win32' }).effect, 'unknown');
  assert.equal(helperClientModule.createHelperProtocolError(throwingReadback).requiresReadback, true);
  // cloneDispatchError 对 requiresReadback:true 同样保守 unknown（与协议/写错/审计一致）
  const cloned = helperClientModule.cloneDispatchError(Object.assign(new Error('x'), { ...base, requiresReadback: true }));
  assert.equal(cloned.effect, 'unknown');
  assert.equal(cloned.requiresReadback, true);
  // 仅携带 requiresReadback:true 的无 code 记录也不得被审计放行
  const onlyReadback = safetyGuard.auditBackgroundInterference(
    [{ method: 'perform_action', params: { action: 'wait' }, requiresReadback: true }],
    { spawnOptions },
  );
  assert.equal(onlyReadback.ok, false);
  assert.equal(onlyReadback.counts.unknown_effect, 1);
});

test('W1-06 R9 G：探针快照先于 health 读取与旧 payload + 新 options 混合绕过一律拒绝', () => {
  const machine = platformModule.createMacPermissionStateMachine();
  machine.update({ accessibilityTrusted: true, screenRecordingGranted: true });
  machine.update({ accessibilityTrusted: false, screenRecordingGranted: false });
  const round = machine.beginReconnect();
  assert.equal(machine.state, 'reconnecting');

  // 1) health getter 中 delete payload.probeToken（payload 携带旧/作废探针）：
  //    探针字段已在读取 health 之前快照，即使被删除并按无探针降级、options 又传本轮新探针，
  //    仍必须拒绝——封死「health getter 删除探针降级放行」。
  const payload = { probeToken: 'stale-round-token', probeSequence: 99 };
  Object.defineProperty(payload, 'screenRecordingGranted', {
    enumerable: true,
    get() { delete payload.probeToken; delete payload.probeSequence; return true; },
  });
  payload.accessibilityTrusted = true;
  const verdict = machine.update(payload, { probeToken: round.probeToken, probeSequence: round.probeSequence });
  assert.equal(verdict.ok, false, 'health getter 删除探针字段不得降级放行');
  assert.equal(verdict.code, 'STALE_PERMISSION_PROBE');
  assert.equal(verdict.canAutomate, false);
  // 干净本轮探针快照（无 payload 旧字段）仍正常放行
  const cleanAccept = machine.update(
    { accessibilityTrusted: true, screenRecordingGranted: true },
    { probeToken: round.probeToken, probeSequence: round.probeSequence },
  );
  assert.equal(cleanAccept.ok, true);
  assert.equal(cleanAccept.state, 'granted');

  // 2) payload 携带旧轮/非法探针：即使 options 传本轮新探针也必须一律拒绝
  const machine2 = platformModule.createMacPermissionStateMachine();
  machine2.update({ accessibilityTrusted: true, screenRecordingGranted: true });
  machine2.update({ accessibilityTrusted: false, screenRecordingGranted: false });
  const r1 = machine2.beginReconnect();
  machine2.update({ accessibilityTrusted: false, screenRecordingGranted: false }, { probeToken: r1.probeToken, probeSequence: r1.probeSequence });
  const r2 = machine2.beginReconnect();
  assert.notEqual(r1.probeToken, r2.probeToken);
  const mixedOld = machine2.update(
    { accessibilityTrusted: true, screenRecordingGranted: true, probeToken: r1.probeToken, probeSequence: r1.probeSequence },
    { probeToken: r2.probeToken, probeSequence: r2.probeSequence },
  );
  assert.equal(mixedOld.ok, false, '旧 payload + 新 options 绝不兼容');
  assert.equal(mixedOld.code, 'STALE_PERMISSION_PROBE');
  assert.equal(mixedOld.canAutomate, false);
  // payload 自带错误的 probeSequence（token 匹配新轮）也必须拒绝
  const mixedSeq = machine2.update(
    { accessibilityTrusted: true, screenRecordingGranted: true, probeToken: r2.probeToken, probeSequence: r1.probeSequence },
    { probeToken: r2.probeToken, probeSequence: r2.probeSequence },
  );
  assert.equal(mixedSeq.ok, false);
  assert.equal(mixedSeq.code, 'STALE_PERMISSION_PROBE');
  // 干净本轮探针（options 单传）仍正常放行
  const ok = machine2.update(
    { accessibilityTrusted: true, screenRecordingGranted: true },
    { probeToken: r2.probeToken, probeSequence: r2.probeSequence },
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.state, 'granted');
});

test('W1-06 R9 B/H/P2：pending 深拷贝隔离、action toJSON 伪装写前拒绝（0 帧）、stdin error 单读', async () => {
  // B：外部改写 client.pending.get(id).params.action 对重试零影响
  const timers = [];
  const writes = [];
  const client = new helperClientModule.HelperClient(
    { command: 'synthetic-noop', args: [] },
    { timers: { setTimeout(fn) { timers.push(fn); return { unref() {} }; }, clearTimeout() {} } },
  );
  client.ensureStarted = async () => {
    client.child = {
      exitCode: null, signalCode: null,
      stdin: { write(line) { writes.push(line); return true; }, on() {}, end() {} },
      on() {}, once() {}, off() {}, kill() {},
    };
  };
  const pendingCall = client.call('perform_action', { action: 'wait', nested: { a: 1 } }, { timeoutMs: 10 }).catch(err => err);
  await new Promise(r => setImmediate(r));
  const id = [...client.pending.keys()][0];
  const entry = client.pending.get(id);
  assert.ok(entry, '首帧必须进入 pending');
  assert.throws(() => { entry.params.action = null; }, TypeError, 'params 副本必须冻结');
  assert.throws(() => { entry.params.nested.a = 99; }, TypeError, '深层 params 副本必须冻结');
  assert.equal(entry.params.action, 'wait');
  timers[0]();
  for (let i = 0; i < 10 && writes.length < 3; i += 1) await new Promise(r => setTimeout(r, 5));
  const rpcWrites = writes.map(w => JSON.parse(w)).filter(msg => msg.id !== '__cancel__');
  assert.equal(rpcWrites.length, 2, 'wait 重试一次');
  assert.equal(rpcWrites[1].params.action, 'wait');
  assert.equal(rpcWrites[1].params.nested.a, 1);
  timers[timers.length - 1]();
  assert.equal((await pendingCall).code, 'HELPER_TIMEOUT');

  // H：toJSON 伪装成 string action 在写前拒绝，0 帧写出、not_dispatched、dispatched:false、requiresReadback:false
  const frames = [];
  const client2 = new helperClientModule.HelperClient(
    { command: 'synthetic-noop', args: [] },
    { timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} } },
  );
  client2.ensureStarted = async () => {
    client2.child = {
      exitCode: null, signalCode: null,
      stdin: { write(line) { frames.push(line); return true; }, on() {}, end() {} },
      on() {}, once() {}, off() {}, kill() {},
    };
  };
  for (const params of [
    { action: { toJSON() { return 'click'; } } },
    { action: { toString: null } },
  ]) {
    const err = await client2.call('perform_action', params).catch(e => e);
    assert.equal(err.code, 'HELPER_INVALID_PARAMS');
    assert.equal(err.effect, 'not_dispatched');
    assert.equal(err.dispatched, false);
    assert.equal(err.requiresReadback, false);
  }
  assert.equal(frames.length, 0, '非法 action 绝不得写入任何帧');

  // P2：stdin / child error 事件单次读取错误字段，抛错 getter 不导致未捕获异常
  const errorClient = new helperClientModule.HelperClient(
    { command: process.execPath, args: ['-e', 'process.exit(0)'] },
    { timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} } },
  );
  const diagnostics = [];
  errorClient.onDiagnostic(entry => diagnostics.push(entry));
  errorClient._spawnChild();
  const spawned = errorClient.child;
  assert.ok(spawned, '必须真实派生子进程用于错误监听测试');
  let messageReads = 0;
  const hostileErr = new Error('boom');
  Object.defineProperty(hostileErr, 'message', { configurable: true, get() { messageReads += 1; return 'boom'; } });
  assert.doesNotThrow(() => spawned.stdin.emit('error', hostileErr));
  assert.equal(messageReads, 1, 'stdin error 的 message 必须单次读取（诊断与文案共用同一快照）');
  const stdinDiag = diagnostics.find(entry => entry.kind === 'helper_stdin_error');
  assert.ok(stdinDiag, '必须记录 helper_stdin_error 诊断');
  assert.equal(stdinDiag.message, 'boom');
  await errorClient.close();
});
