import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runDesktopAgentTask } from '../agent-loop.mjs';
import { createDesktopTrace } from '../trace.mjs';

export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

export const TINY_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64',
);

export const DEFAULT_ELEMENTS = [
  {
    id: 'e1', role: 'button', title: 'Save', automationId: 'saveBtn', value: '',
    enabled: true, sensitive: false,
    center: { x: 400, y: 325 }, normX: 500, normY: 450,
    bounds: { x: 350, y: 300, width: 100, height: 50 },
  },
  {
    id: 'e2', role: 'text_field', title: 'Value', automationId: 'valueField', value: '',
    enabled: true, sensitive: false,
    center: { x: 400, y: 400 }, normX: 500, normY: 600,
    bounds: { x: 300, y: 375, width: 200, height: 50 },
  },
  {
    id: 'e3', role: 'check_box', title: 'Auto', automationId: 'autoToggle', value: '',
    toggleState: 'off', enabled: true, sensitive: false,
    center: { x: 350, y: 475 }, normX: 450, normY: 750,
    bounds: { x: 325, y: 450, width: 50, height: 50 },
  },
  {
    id: 'e4', role: 'static_text', title: 'Label', automationId: 'labelText', value: '',
    enabled: true, sensitive: false,
    center: { x: 400, y: 525 }, normX: 500, normY: 850,
    bounds: { x: 350, y: 500, width: 100, height: 50 },
  },
];

export const DEFAULT_WINDOWS = [
  {
    windowId: 10, pid: 100, appName: 'Terminal', title: 'zsh', displayId: 1,
    bounds: { x: 0, y: 0, width: 800, height: 600 }, sensitive: false,
  },
  {
    windowId: 20, pid: 200, appName: 'Notes', title: 'Memo', displayId: 1,
    bounds: { x: 100, y: 100, width: 600, height: 500 }, sensitive: false,
  },
];

function deepClone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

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

export async function startMockGateway(t, script) {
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
    systemText: () => {
      const system = requests[0]?.system;
      if (typeof system === 'string') return system;
      if (Array.isArray(system)) return system.map(block => block?.text || '').join('\n');
      return '';
    },
  };
}

export function createFakeHelper(dir, options = {}) {
  const {
    unsupportedActions = [],
    capabilities = {},
    elements: initialElements = DEFAULT_ELEMENTS,
    windows: initialWindows = DEFAULT_WINDOWS,
    focusedWindowId = 10,
    cursor = { x: 111, y: 222 },
    ocrElements = [],
    accessibilityTree = null,
    moveCursorAfterScroll = null,
    emitEventAfterAction = null,
    annotationCaptureValid = true,
    platform = 'win32',
    displays = [{ id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, pixelWidth: 2560, pixelHeight: 1600, scaleFactor: 2 }],
  } = options;
  const calls = [];
  const windows = initialWindows.map(item => ({ ...item, bounds: { ...item.bounds } }));
  let elements = initialElements.map(item => ({
    ...item,
    center: { ...item.center },
    bounds: { ...item.bounds },
  }));
  const state = {
    focusedWindowId,
    cursor: { ...cursor },
    overlayVisible: false,
    guideVisible: false,
    guideMarkers: [],
    guideShows: 0,
    guideClears: 0,
    overlayShows: 0,
    overlayHidden: 0,
    a11yCalls: 0,
    cursorMovePlan: null,
    pressedKeys: [],
  };
  const listeners = new Set();
  const emit = event => {
    for (const listener of [...listeners]) {
      try { listener(event); } catch {}
    }
  };

  const snapshot = () => {
    const focused = windows.find(item => item.windowId === state.focusedWindowId);
    return {
      platform,
      // 合成夹具显式声明坐标单位口径（逻辑点：pixel = bounds × scaleFactor）。
      coordinateUnit: 'logical_pt',
      displays: displays.map(item => ({ ...item, bounds: { ...item.bounds } })),
      focusedApp: focused?.appName,
      focusedWindowId: state.focusedWindowId,
      focusedPid: focused?.pid,
      cursor: { ...state.cursor },
      windows: windows.map(item => ({ ...item, bounds: { ...item.bounds }, focused: item.windowId === state.focusedWindowId })),
    };
  };

  const helper = {
    calls,
    state,
    windows,
    emit,
    get elements() { return elements; },
    setElements(next) {
      elements = next.map(item => ({ ...item, center: { ...item.center }, bounds: { ...item.bounds } }));
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async call(method, params = {}) {
      // 事件日志如实记录派发阶段与响应证据：成功记 response，失败记 error（含 effect / dispatched）。
      const entry = { method, params: deepClone(params), dispatched: true };
      calls.push(entry);
      try {
        const response = await helper.__dispatch(method, params);
        if (response === undefined) {
          entry.response = null;
        } else {
          try {
            entry.response = deepClone(response);
          } catch {
            entry.response = response;
          }
        }
        return response;
      } catch (err) {
        entry.response = null;
        entry.error = {
          code: err?.code ?? null,
          message: String(err?.message ?? err),
          effect: err?.effect ?? null,
          dispatched: err?.dispatched === true,
        };
        throw err;
      }
    },
    async __dispatch(method, params = {}) {
      if (method === 'health') {
        return {
          ok: true,
          capabilities: {
            backgroundAx: true,
            overlayAnnotations: true,
            liveGuideOverlay: true,
            safetyMonitor: true,
            imageAnnotations: true,
            ...capabilities,
          },
        };
      }
      if (method === 'task_begin') return { taskId: params.taskId, active: true, revoked: false };
      if (method === 'task_end' || method === 'task_revoke') return {};
      if (method === 'list_windows') {
        if (state.cursorMovePlan) {
          if (state.cursorMovePlan.listCallsUntilMove <= 0) {
            state.cursor = { ...state.cursorMovePlan.to };
            state.cursorMovePlan = null;
          } else {
            state.cursorMovePlan.listCallsUntilMove -= 1;
          }
        }
        return snapshot();
      }
      if (method === 'cursor_position') return { ...state.cursor };
      if (method === 'accessibility_tree') {
        state.a11yCalls += 1;
        const win = windows.find(item => item.windowId === params.windowId)
          || windows.find(item => item.windowId === state.focusedWindowId);
        const base = {
          windowId: win?.windowId,
          pid: win?.pid,
          appName: win?.appName,
          windowTitle: win?.title,
          windowBounds: win?.bounds ? { ...win.bounds } : undefined,
          generation: 7,
          elements: elements.map(item => ({ ...item, center: { ...item.center }, bounds: { ...item.bounds } })),
        };
        if (typeof accessibilityTree === 'function') {
          const override = accessibilityTree({ callIndex: state.a11yCalls, params, helper, base });
          if (override) return override;
        }
        return base;
      }
      if (method === 'capture') {
        const win = windows.find(item => item.windowId === params.windowId);
        const bounds = win?.bounds || { x: 0, y: 0, width: 1280, height: 800 };
        if (params.outputPath) {
          await mkdir(path.dirname(params.outputPath), { recursive: true });
          const isPng = params.format === 'png' || String(params.outputPath).toLowerCase().endsWith('.png');
          await writeFile(params.outputPath, isPng ? TINY_PNG : TINY_JPEG);
        }
        if (Array.isArray(params.annotations)) {
          return {
            mode: win ? 'window' : 'full',
            imageWidth: bounds.width,
            imageHeight: bounds.height,
            logicalBounds: { ...bounds },
            mimeType: 'image/png',
            path: params.outputPath,
            ...(annotationCaptureValid ? { annotationCount: params.annotations.length } : {}),
          };
        }
        return {
          mode: win ? 'window' : 'full',
          imageWidth: bounds.width,
          imageHeight: bounds.height,
          logicalBounds: { ...bounds },
          base64: 'AA==',
          mimeType: params.format === 'png' ? 'image/png' : 'image/jpeg',
          path: params.outputPath,
          ...(params.includeOcr ? { ocrElements: ocrElements.map(item => ({ ...item, center: { ...item.center }, bounds: { ...item.bounds } })) } : {}),
        };
      }
      if (method === 'perform_action') {
        const action = params.action;
        if (action === 'wait_for_visual') return { ok: true, note: 'visual_change' };
        if (action === 'wait_for_settle') return { ok: true, note: 'settled' };
        if (unsupportedActions.includes(action)) {
          const err = new Error(`UIA pattern unsupported in synthetic helper: ${action}`);
          err.code = 'A11Y_ACTION_UNSUPPORTED';
          // RPC 已派发到 Helper，副作用未知：协议层如实标注，供零干扰审计按 unknown 优先判定。
          err.effect = 'unknown';
          err.dispatched = true;
          throw err;
        }
        if (action === 'key_down' || action === 'key_hold') {
          const key = String(params.key ?? '').trim();
          if (key && !state.pressedKeys.includes(key)) state.pressedKeys.push(key);
        } else if (action === 'key_up' || action === 'release_keys') {
          const keys = Array.isArray(params.keys) ? params.keys : [params.key];
          state.pressedKeys = state.pressedKeys.filter(key => !keys.map(item => String(item ?? '').trim()).includes(key));
        }
        if (action === 'focus_app') {
          const target = params.windowId !== undefined
            ? windows.find(item => item.windowId === params.windowId)
            : windows.find(item => String(item.appName).toLowerCase() === String(params.appName || '').toLowerCase());
          if (target) state.focusedWindowId = target.windowId;
        } else if (action === 'focus_pid') {
          const target = windows.find(item => item.pid === params.pid);
          if (target) state.focusedWindowId = target.windowId;
        } else if (action === 'move') {
          state.cursor = { x: params.x, y: params.y };
        } else if (['click', 'double_click', 'right_click', 'scroll', 'drag'].includes(action) && typeof params.x === 'number' && typeof params.y === 'number') {
          state.cursor = { x: params.x, y: params.y };
          if (action === 'scroll' && moveCursorAfterScroll) {
            state.cursorMovePlan = {
              listCallsUntilMove: 1,
              to: { ...moveCursorAfterScroll },
            };
          }
        } else if (action === 'ax_set_value') {
          const el = elements.find(item => item.id === params.elementId);
          if (el) el.value = String(params.text ?? '');
        } else if (action === 'ax_toggle') {
          const el = elements.find(item => item.id === params.elementId);
          if (el) el.toggleState = el.toggleState === 'on' ? 'off' : 'on';
        }
        if (emitEventAfterAction && emitEventAfterAction.action === action) {
          const event = { ...emitEventAfterAction.event };
          setImmediate(() => emit(event));
        }
        return { ok: true, cursor: { ...state.cursor }, note: `synthetic:${action}` };
      }
      if (method === 'overlay_show') {
        state.overlayVisible = true;
        state.overlayShows += 1;
        return { shown: true, hotkey: 'Ctrl+Alt+F12' };
      }
      if (method === 'overlay_update') return { updated: true, aborted: false };
      if (method === 'overlay_hide') {
        state.overlayVisible = false;
        state.overlayHidden += 1;
        return { hidden: true };
      }
      if (method === 'guide_show') {
        state.guideVisible = true;
        state.guideShows += 1;
        state.guideMarkers = deepClone(params.markers) || [];
        return { shown: true, markerCount: state.guideMarkers.length };
      }
      if (method === 'guide_clear') {
        state.guideVisible = false;
        state.guideClears += 1;
        return { cleared: true };
      }
      if (method === 'guide_status') {
        return { visible: Boolean(state.guideVisible), markerCount: state.guideMarkers.length };
      }
      if (method === 'wait_for_visual') return { note: 'visual_change' };
      if (method === 'wait_for_settle') return { note: 'settled' };
      return {};
    },
  };
  return helper;
}

export async function readTraceEvents(trace) {
  const raw = await readFile(trace.file, 'utf8');
  return raw.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

export async function runScenario(t, {
  script,
  helperOptions = {},
  taskOptions = {},
  dirPrefix = 'aap-cu-desk-',
} = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), dirPrefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gateway = await startMockGateway(t, script);
  const helper = createFakeHelper(dir, helperOptions);
  const trace = await createDesktopTrace(dir, { tool: 'desktop_task' });
  let result = null;
  let thrown = null;
  try {
    result = await runDesktopAgentTask({
      helper,
      config: {
        gatewayUrl: `http://127.0.0.1:${gateway.port}`,
        model: 'test-model',
        screenshotRoot: dir,
        stateDir: dir,
      },
      authToken: 'test',
      trace,
      goal: 'Synthetic DESK-04/05 desktop probe',
      targetApp: 'Notes',
      showIndicator: false,
      maxSteps: 8,
      timeoutMs: 15_000,
      ...taskOptions,
    });
  } catch (err) {
    thrown = err;
  }
  const traceEvents = await readTraceEvents(trace);
  const performActions = helper.calls
    .filter(call => call.method === 'perform_action')
    .map(call => call.params);
  return { dir, gateway, helper, trace, traceEvents, result, thrown, performActions };
}
