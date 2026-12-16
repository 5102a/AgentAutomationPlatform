import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { computeActionFingerprint, openStateKernel } from '../../shared/state-kernel.mjs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { resolveAdaptiveCaptureSpec } from '../tools-schema.mjs';
import { MAX_RETAINED_IMAGES, pruneMessageImages } from '../vlm-client.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(ROOT, 'aap-computer.mjs');

// 1x1 transparent PNG
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

async function writeMockHelper(dir, stateFile) {
  const scriptPath = path.join(dir, 'mock-helper.mjs');
  const source = `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const stateFile = ${JSON.stringify(stateFile)};
const pngBytes = Buffer.from(${JSON.stringify(TINY_PNG_BASE64)}, 'base64');

function readState() {
  return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
}
function writeState(s) {
  fs.writeFileSync(stateFile, JSON.stringify(s));
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const req = JSON.parse(trimmed);
  const state = readState();
  let result;
  if (req.method === 'health' || req.method === 'request_permissions') {
    if (req.method === 'request_permissions') {
      state.permissionRequests = [...(state.permissionRequests ?? []), req.params];
      writeState(state);
    }
    const accessibilityTrusted = state.accessibilityTrusted ?? true;
    const screenRecordingGranted = state.screenRecordingGranted ?? true;
    result = { platform: state.platform || 'win32', accessibilityTrusted, screenRecordingGranted, ready: accessibilityTrusted && screenRecordingGranted, hints: [] };
  } else if (req.method === 'overlay_show') {
    state.overlayShown = (state.overlayShown || 0) + 1;
    state.overlayVisible = true;
    writeState(state);
    result = { shown: true, hotkey: 'Ctrl+Alt+F12' };
    if (state.emitAbortAfterOverlayMs > 0) {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ event: 'user_abort', reason: 'overlay_button' }) + '\\n');
      }, state.emitAbortAfterOverlayMs);
    }
  } else if (req.method === 'overlay_update') {
    state.overlayUpdates = (state.overlayUpdates || 0) + 1;
    writeState(state);
    result = { updated: true, aborted: false };
  } else if (req.method === 'overlay_hide') {
    state.overlayVisible = false;
    state.overlayHidden = (state.overlayHidden || 0) + 1;
    writeState(state);
    result = { hidden: true };
  } else if (req.method === 'guide_show') {
    state.guideShown = (state.guideShown || 0) + 1;
    state.guideVisible = true;
    state.lastGuideMarkers = req.params?.markers || [];
    writeState(state);
    result = { shown: true, markerCount: state.lastGuideMarkers.length };
    if (state.emitNextAfterGuideMs > 0) {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ event: 'user_next', reason: 'hotkey_ctrl_alt_n' }) + '\\n');
      }, state.emitNextAfterGuideMs);
    }
  } else if (req.method === 'guide_clear') {
    state.guideVisible = false;
    state.guideCleared = (state.guideCleared || 0) + 1;
    writeState(state);
    result = { cleared: true };
  } else if (req.method === 'guide_status') {
    result = { visible: Boolean(state.guideVisible), markerCount: (state.lastGuideMarkers || []).length };
  } else if (req.method === 'list_windows') {
    result = {
      platform: state.platform || 'win32',
      displays: state.displays || [
        { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1440, height: 900 }, pixelWidth: 2880, pixelHeight: 1800, scaleFactor: 2 },
        { id: 2, isMain: false, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, pixelWidth: 1920, pixelHeight: 1080, scaleFactor: 1 },
      ],
      windows: state.windows,
      focusedApp: state.windows.find(w => w.focused)?.appName ?? null,
      focusedPid: state.windows.find(w => w.focused)?.pid ?? null,
      focusedWindowId: state.windows.find(w => w.focused)?.windowId ?? null,
      cursor: state.cursor,
    };
  } else if (req.method === 'cursor_position') {
    result = state.cursor;
  } else if (req.method === 'capture') {
    if (state.pendingModalClose === req.params?.windowId && state.pendingModalClose !== undefined) {
      state.windows = state.windows.filter(w => w.windowId !== state.pendingModalClose);
      state.windows.find(w => w.windowId === 501).focused = true;
      delete state.pendingModalClose;
      writeState(state);
      process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: { code: 'WINDOW_NOT_FOUND', message: 'Window closed before capture' } }) + '\\n');
      return;
    }
    if (req.params?.outputPath) {
      fs.mkdirSync(path.dirname(req.params.outputPath), { recursive: true });
      fs.writeFileSync(req.params.outputPath, pngBytes);
    }
    const win = state.windows.find(w => w.windowId === req.params?.windowId);
    const disp = (state.displays || [
      { id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1440, height: 900 } },
      { id: 2, isMain: false, bounds: { x: 1440, y: 0, width: 1920, height: 1080 } },
    ]).find(d => d.id === req.params?.displayId);
    const bounds = win?.bounds ?? disp?.bounds ?? { x: 0, y: 0, width: 1440, height: 900 };
    state.captures = state.captures || [];
    state.captures.push({ mode: req.params?.mode, displayId: req.params?.displayId, drawGrid: req.params?.drawGrid, includeOcr: req.params?.includeOcr });
    writeState(state);
    result = {
      mode: req.params?.mode || 'full',
      mimeType: 'image/png',
      imageWidth: 1,
      imageHeight: 1,
      logicalBounds: bounds,
      scaleX: bounds.width,
      scaleY: bounds.height,
      path: req.params?.outputPath ?? null,
      annotationCount: req.params?.annotations?.length,
      base64: req.params?.includeBase64 === false ? undefined : ${JSON.stringify(TINY_PNG_BASE64)},
      ...(req.params?.includeOcr ? {
        ocrElements: [
          { id: 't1', text: 'Play Daily Quest', center: { x: bounds.x + 200, y: bounds.y + 150 }, normX: 140, normY: 160, bounds: { x: bounds.x + 150, y: bounds.y + 135, width: 100, height: 30 } },
        ],
      } : {}),
    };
  } else if (req.method === 'accessibility_tree') {
    if (state.platform === 'darwin' && req.params?.windowId !== undefined && !state.windows.some(w => w.windowId === req.params.windowId)) {
      process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: { code: 'WINDOW_NOT_FOUND', message: 'Target window is no longer visible' } }) + '\\n');
      return;
    }
    result = {
      pid: 101,
      appName: 'Calculator',
      windowTitle: 'Calculator',
      windowBounds: { x: 100, y: 100, width: 320, height: 420 },
      truncated: false,
      elements: [
        { id: 'e1', role: 'AXButton', title: '7', bounds: { x: 120, y: 200, width: 50, height: 50 }, center: { x: 145, y: 225 }, normX: 140, normY: 298, enabled: true, focused: false, sensitive: false },
        { id: 'e2', role: 'AXStaticText', title: 'Display', value: state.displayValue.slice(0, 120), bounds: { x: 120, y: 120, width: 280, height: 40 }, center: { x: 260, y: 140 }, normX: 500, normY: 95, enabled: true, focused: false, sensitive: false },
      ],
    };
  } else if (req.method === 'perform_action') {
    if (state.elevatedFocusLock && (req.params.action === 'focus_app' || req.params.action === 'focus_pid')) {
      process.stdout.write(JSON.stringify({
        id: req.id,
        ok: false,
        error: {
          code: 'FOREGROUND_LOCKED_BY_ELEVATED_WINDOW',
          message: "Foreground is held by elevated process 'AdminGame' (pid=9999); Windows UIPI prevents non-elevated focus switch.",
        },
      }) + '\\n');
      return;
    }
    state.actions.push(req.params);
    if (req.params.action === 'click') {
      state.cursor = { x: req.params.x, y: req.params.y };
      state.displayValue = '7';
    } else if (req.params.action === 'ax_press') {
      state.displayValue = '7';
      if (state.closeOnPress === req.params.windowId && state.closeOnPress !== undefined) state.pendingModalClose = state.closeOnPress;
    } else if (req.params.action === 'type_text' || req.params.action === 'ax_set_value') {
      state.displayValue = req.params.text;
    } else if (req.params.action === 'clipboard_write') {
      state.clipboard = req.params.text ?? '';
    } else if (req.params.action === 'clipboard_read') {
      writeState(state);
      result = { action: 'clipboard_read', cursor: state.cursor, text: state.clipboard ?? '' };
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + '\\n');
      return;
    } else if (req.params.action === 'move_window') {
      const w = state.windows.find(x => x.windowId === req.params.windowId) ?? state.windows[0];
      if (w) { w.bounds.x = req.params.x; w.bounds.y = req.params.y; }
      writeState(state);
      result = { action: 'move_window', cursor: state.cursor, windowBounds: w?.bounds };
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + '\\n');
      return;
    } else if (req.params.action === 'resize_window') {
      const w = state.windows.find(x => x.windowId === req.params.windowId) ?? state.windows[0];
      if (w) { w.bounds.width = req.params.width; w.bounds.height = req.params.height; }
      writeState(state);
      result = { action: 'resize_window', cursor: state.cursor, windowBounds: w?.bounds };
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + '\\n');
      return;
    } else if (['minimize_window', 'maximize_window', 'restore_window', 'close_window'].includes(req.params.action)) {
      const w = state.windows.find(x => x.windowId === req.params.windowId) ?? state.windows[0];
      writeState(state);
      result = { action: req.params.action, cursor: state.cursor, windowBounds: w?.bounds };
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + '\\n');
      return;
    } else if (req.params.action === 'wait_for_visual' || req.params.action === 'wait_for_settle') {
      writeState(state);
      result = { action: req.params.action, cursor: state.cursor, note: 'visual_changed=180ms diff=4.2' };
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + '\\n');
      return;
    } else if (req.params.action === 'focus_app' || req.params.action === 'focus_pid') {
      const target = state.windows.find(w =>
        (req.params.windowId !== undefined && w.windowId === req.params.windowId)
        || (req.params.pid !== undefined && w.pid === req.params.pid)
        || (req.params.appName && String(w.appName || '').toLowerCase() === String(req.params.appName).toLowerCase()),
      );
      if (target) {
        for (const w of state.windows) w.focused = (w.windowId === target.windowId);
      }
    } else if (req.params.action === 'key_press' && state.failKeyPress) {
      process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: { code: 'KEY_FAILED', message: 'Simulated key failure' } }) + '\\n');
      return;
    }
    writeState(state);
    result = { action: req.params.action, cursor: state.cursor };
  } else {
    process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: { code: 'UNKNOWN_METHOD', message: req.method } }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + '\\n');
});
`;
  await writeFile(scriptPath, source, 'utf8');
  return scriptPath;
}

test('pruneMessageImages keeps only the latest N screenshots and compacts old UI element lists', () => {
  const mkImg = id => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: `img-${id}` } });
  const bigElements = 'Focused app: Demo\nObserved desktop elements:\n' + Array.from({ length: 40 }, (_, i) => `t${i} [OCR] (100,100) "Item ${i}"`).join('\n') + '\nEnd of desktop elements.';
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: bigElements }, mkImg(0)] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: '1', content: [{ type: 'text', text: bigElements }, mkImg(1)] }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: '2', content: [{ type: 'text', text: bigElements }, mkImg(2)] }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: '3', content: [{ type: 'text', text: bigElements }, mkImg(3)] }] },
  ];
  const pruned = pruneMessageImages(msgs, MAX_RETAINED_IMAGES);
  assert.equal(pruned[0].content[1].type, 'text');
  assert.equal(pruned[0].content[0].text.includes('[earlier UI element list omitted]'), true);
  assert.equal(pruned[1].content[0].content[1].type, 'text');
  assert.equal(pruned[1].content[0].content[0].text.includes('[earlier UI element list omitted]'), true);
  assert.equal(pruned[2].content[0].content[1].type, 'image');
  assert.equal(pruned[2].content[0].content[0].text.includes('Item 39'), true);
  assert.equal(pruned[3].content[0].content[1].type, 'image');
});

test('compacts only old visual blocks and keeps adjacent receipts and fresh controls', () => {
  const observation = `Observed desktop elements:\n${'A11y control '.repeat(35)}\nEnd of desktop elements.`;
  const makeResult = (id, note, screen) => ({
    type: 'tool_result', tool_use_id: id,
    content: [{ type: 'text', text: `Action accepted: ${note}\n${observation}\nRetain this receipt` }, screen],
  });
  const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_BASE64 } };
  const input = [{ role: 'user', content: [makeResult('old', 'first', img), makeResult('new', 'second', img)] }];
  const [oldResult, freshResult] = pruneMessageImages(input, 1)[0].content;
  assert.match(oldResult.content[0].text, /earlier UI element list omitted/);
  assert.match(oldResult.content[0].text, /Retain this receipt/);
  assert.match(freshResult.content[0].text, /A11y control/);
  assert.equal(freshResult.content[1], img);
});

test('resolveAdaptiveCaptureSpec selects fast / balanced / high automatically without app-specific hardcoding', () => {
  // Structured A11y-rich compact window -> fast (768px JPEG, no grid)
  assert.deepEqual(
    resolveAdaptiveCaptureSpec({ fidelity: 'auto', a11yCount: 20, windowBounds: { width: 400, height: 500 } }),
    { tier: 'fast', format: 'jpeg', maxDimension: 768, drawGrid: false, gridDivisions: 0 },
  );
  // Sparse A11y (Electron/Canvas) -> balanced (1280px JPEG + 10x10 grid)
  assert.deepEqual(
    resolveAdaptiveCaptureSpec({ fidelity: 'auto', a11yCount: 0, windowBounds: { width: 1920, height: 1080 } }),
    { tier: 'balanced', format: 'jpeg', maxDimension: 1280, drawGrid: true, gridDivisions: 10 },
  );
  // Escalated after repeated failure or ROI region zoom -> high (1600px PNG + 20x20 fine grid)
  assert.deepEqual(
    resolveAdaptiveCaptureSpec({ fidelity: 'auto', a11yCount: 10, escalated: true }),
    { tier: 'high', format: 'png', maxDimension: 1600, drawGrid: false, gridDivisions: 0 },
  );
  assert.deepEqual(
    resolveAdaptiveCaptureSpec({ fidelity: 'auto', a11yCount: 10, hasRegion: true }),
    { tier: 'high', format: 'png', maxDimension: 1600, drawGrid: true, gridDivisions: 20 },
  );
});

test('macOS permission recheck is read-only and AX-only inspection fails for a missing explicit window', async t => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'aap-cu-permissions-'));
  const stateFile = path.join(workDir, 'state.json');
  const initial = { platform: 'darwin', accessibilityTrusted: false, screenRecordingGranted: false, windows: [] };
  await writeFile(stateFile, JSON.stringify(initial));
  const mockHelper = await writeMockHelper(workDir, stateFile);
  const client = new Client({ name: 'computer-use-permissions-test', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    await rm(workDir, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: {
      ...process.env,
      AAP_DATA_DIR: workDir,
      AAP_COMPUTER_USE_CONFIG: path.join(workDir, 'local.json'),
      AAP_COMPUTER_HELPER_BIN: mockHelper,
    },
  }));

  const windows = async args => {
    const result = await client.callTool({ name: 'desktop_windows', arguments: args });
    assert.equal(result.isError, undefined);
    return result.structuredContent.permissions;
  };
  const readState = async () => JSON.parse(await readFile(stateFile, 'utf8'));

  const before = await windows({});
  assert.equal(before.accessibilityTrusted, false);
  assert.equal(before.screenRecordingGranted, false);
  assert.equal((await readState()).permissionRequests, undefined);
  await windows({ promptPermissions: true });
  const afterRequest = await readState();
  assert.deepEqual(afterRequest.permissionRequests, [{ openSettings: true }]);

  await writeFile(stateFile, JSON.stringify({ ...afterRequest, accessibilityTrusted: true }));
  const recheck = await windows({ promptPermissions: false });
  assert.equal(recheck.accessibilityTrusted, true);
  assert.equal(recheck.screenRecordingGranted, false);
  assert.equal(recheck.ready, false);
  assert.deepEqual((await readState()).permissionRequests, [{ openSettings: true }]);

  const vanished = await client.callTool({ name: 'desktop_inspect', arguments: {
    windowId: 501, includeAccessibility: true, includeScreenshot: false,
  } });
  assert.equal(vanished.isError, true);
  assert.equal(vanished.structuredContent.error.code, 'WINDOW_NOT_FOUND');
});

test('aap_computer_use end-to-end: windows, inspect, act, VLM task loop, focus guard, human takeover, and sanitized trace', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'aap-cu-e2e-'));
  const stateFile = path.join(workDir, 'state.json');
  await writeFile(stateFile, JSON.stringify({
    cursor: { x: 145, y: 225 },
    displayValue: '0',
    actions: [],
    windows: [
      { windowId: 501, pid: 101, appName: 'Calculator', title: 'Calculator', bounds: { x: 100, y: 100, width: 320, height: 420 }, focused: true, sensitive: false },
    ],
  }));
  const mockHelper = await writeMockHelper(workDir, stateFile);

  // Fake Anthropic /v1/messages server asserting default model claude-sonnet-4-5
  const receivedModels = [];
  const receivedTools = [];
  let turn = 0;
  const fakeGateway = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    receivedModels.push(body.model);
    receivedTools.push(body.tools.map(tool => tool.name));
    turn += 1;

    let responseBody;
    if (turn === 1 || turn === 3 || turn === 4) {
      responseBody = {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        stop_reason: 'tool_use',
        usage: { input_tokens: 120, output_tokens: 35 },
        content: [{
          type: 'tool_use',
          id: 'tu_1',
          name: 'act_batch',
          input: {
            actions: [
              { type: 'click', elementId: 'e1' },
              { type: 'type_text', elementId: 'e2', text: turn === 1 ? 'SECRET_TOKEN_42' : turn === 3 ? '924' : '7'.repeat(121), submit: false },
            ],
            verify: [{ title: 'Display', text: turn === 4 ? '7'.repeat(120) : '924' }],
            finishAnswer: 'Display verified.',
          },
        }],
      };
    } else if (turn === 6) {
      responseBody = { stop_reason: 'tool_use', content: [
        { type: 'tool_use', id: 'modal_click', name: 'click', input: { elementId: 'e1' } },
      ] };
    } else {
      if (turn === 7) {
        const result = body.messages.at(-1).content.find(block => block.tool_use_id === 'modal_click');
        assert.equal(result.is_error, undefined);
        assert.match(result.content[0].text, /Action "click" succeeded/);
      }
      responseBody = {
        id: 'msg_2',
        type: 'message',
        role: 'assistant',
        stop_reason: 'tool_use',
        usage: { input_tokens: 150, output_tokens: 20 },
        content: [{ type: 'tool_use', id: 'tu_2', name: 'finish', input: { completed: true, answer: 'Batched click and value entry.', blocked: 'none' } }],
      };
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(responseBody));
  });

  await new Promise(resolve => fakeGateway.listen(0, '127.0.0.1', resolve));
  const { port } = fakeGateway.address();
  const configFile = path.join(workDir, 'local.json');
  await writeFile(configFile, JSON.stringify({
    gatewayUrl: `http://127.0.0.1:${port}/v1/messages`,
    gatewayAuthToken: 'test-token',
  }));

  const baseEnv = { ...process.env };
  delete baseEnv.ANTHROPIC_MODEL;
  delete baseEnv.AAP_VLM_MODEL;
  delete baseEnv.AAP_COMPUTER_MODEL;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: {
      ...baseEnv,
      AAP_DATA_DIR: workDir,
      AAP_COMPUTER_USE_CONFIG: configFile,
      AAP_COMPUTER_HELPER_BIN: mockHelper,
    },
  });
  const client = new Client({ name: 'computer-use-e2e-client', version: '1.0.0' });

  try {
    await client.connect(transport);

    // 1. desktop_windows
    const winRes = await client.callTool({ name: 'desktop_windows', arguments: {} });
    assert.equal(winRes.isError, undefined);
    assert.equal(winRes.structuredContent.focusedApp, 'Calculator');
    assert.equal(winRes.structuredContent.permissions.ready, true);
    assert.ok(['primary', 'secondary', 'best-effort'].includes(winRes.structuredContent.platformCapabilities?.tier));

    // 2. desktop_inspect (full + AX-only fast path)
    const inspectRes = await client.callTool({ name: 'desktop_inspect', arguments: { targetApp: 'Calculator' } });
    assert.equal(inspectRes.isError, undefined);
    assert.equal(inspectRes.structuredContent.accessibility.elements.length, 2);
    assert.equal(inspectRes.content.some(c => c.type === 'image'), true);

    const axOnlyInspect = await client.callTool({
      name: 'desktop_inspect',
      arguments: { targetApp: 'Calculator', includeAccessibility: true, includeScreenshot: false },
    });
    assert.equal(axOnlyInspect.isError, undefined);
    assert.equal(axOnlyInspect.structuredContent.mode, 'ax_only');
    assert.equal(axOnlyInspect.structuredContent.screenshotSkipped, true);
    assert.equal(axOnlyInspect.structuredContent.accessibility.elements.length, 2);
    assert.equal(axOnlyInspect.content.some(c => c.type === 'image'), false);

    // 3. desktop_act (strictAppScope: true enforces focus guard; default allows cross-app operation freely)
    const blockedAct = await client.callTool({
      name: 'desktop_act',
      arguments: { action: 'click', x: 200, y: 200, targetApp: 'Finder', strictAppScope: true },
    });
    assert.equal(blockedAct.isError, true);
    assert.equal(blockedAct.structuredContent.error.code, 'TARGET_WINDOW_CHANGED');

    const crossAppAct = await client.callTool({
      name: 'desktop_act',
      arguments: { action: 'click', x: 200, y: 200, targetApp: 'Finder' },
    });
    assert.equal(crossAppAct.isError, undefined, crossAppAct.content?.[0]?.text);

    // 4. desktop_task (background non-intrusive AX mode while Finder stays focused!)
    const stateBeforeTask = JSON.parse(await readFile(stateFile, 'utf8'));
    stateBeforeTask.windows = [
      { windowId: 500, pid: 100, appName: 'Finder', title: 'Desktop', bounds: { x: 0, y: 0, width: 1440, height: 900 }, displayId: 1, focused: true, sensitive: false },
      { windowId: 501, pid: 101, appName: 'Calculator', title: 'Calculator', bounds: { x: 100, y: -500, width: 320, height: 420 }, displayId: 2, focused: false, sensitive: false },
    ];
    await writeFile(stateFile, JSON.stringify(stateBeforeTask));

    // 4a. desktop_batch 纯后台 AX 在非前台窗口下不触发焦点守卫，也不抢物理鼠标锁
    const bgAxBatch = await client.callTool({
      name: 'desktop_batch',
      arguments: {
        targetApp: 'Calculator',
        steps: [
          { action: 'ax_press', elementId: 'e1' },
          { action: 'ax_set_value', elementId: 'e2', text: '77' },
        ],
      },
    });
    assert.equal(bgAxBatch.isError, undefined);
    assert.equal(bgAxBatch.structuredContent.completedSteps, 2);

    const taskRes = await client.callTool({
      name: 'desktop_task',
      arguments: { goal: 'Click 7 and type value', targetApp: 'Calculator', background: true, maxSteps: 1 },
    });
    assert.equal(taskRes.isError, undefined);
    assert.equal(taskRes.structuredContent.completed, true);
    assert.equal(taskRes.structuredContent.steps, 1);
    assert.equal(taskRes.structuredContent.actions.length, 2);
    assert.equal(taskRes.structuredContent.actions[0].mode, 'background_ax');
    assert.equal(taskRes.structuredContent.actions[1].mode, 'background_ax');
    assert.equal(taskRes.structuredContent.modelRequests, 2);
    assert.deepEqual(receivedTools[1], ['finish']);
    assert.deepEqual(receivedModels, ['claude-sonnet-4-5', 'claude-sonnet-4-5']);

    // 5. desktop_trace verifies sanitized text AND structured step timing/count summary
    const traceRes = await client.callTool({
      name: 'desktop_trace',
      arguments: { traceId: taskRes.structuredContent.traceId },
    });
    const traceRaw = JSON.stringify(traceRes.structuredContent);
    assert.equal(traceRaw.includes('SECRET_TOKEN_42'), false);
    assert.equal(traceRaw.includes('"textLength":15'), true);
    assert.equal(typeof taskRes.structuredContent.timings.modelMs, 'number');
    assert.equal(typeof taskRes.structuredContent.timings.observeMs, 'number');
    assert.equal(typeof taskRes.structuredContent.timings.actionMs, 'number');
    assert.equal(traceRes.structuredContent.summary.counts.modelRequests, 2);
    assert.equal(traceRes.structuredContent.summary.counts.actionCount, 2);
    assert.equal(traceRes.structuredContent.summary.counts.targeting.a11yId, 2);
    assert.equal(Array.isArray(traceRes.structuredContent.summary.slowestSteps), true);

    const capturesBeforeVerification = JSON.parse(await readFile(stateFile, 'utf8')).captures.length;
    const locallyVerified = await client.callTool({
      name: 'desktop_task',
      arguments: { goal: 'Set the display to 924', targetApp: 'Calculator', background: true, maxSteps: 1 },
    });
    assert.equal(locallyVerified.structuredContent.completed, true);
    assert.equal(locallyVerified.structuredContent.verifiedBy, 'batch');
    assert.equal(locallyVerified.structuredContent.answer, 'Display verified.');
    assert.equal(locallyVerified.structuredContent.modelRequests, 1);
    assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).captures.length - capturesBeforeVerification, 1);

    const clippedValue = await client.callTool({
      name: 'desktop_task',
      arguments: { goal: 'Set a long value', targetApp: 'Calculator', background: true, maxSteps: 1 },
    });
    assert.equal(clippedValue.structuredContent.modelRequests, 2);
    assert.deepEqual(receivedTools[4], ['finish']);

    const modalState = JSON.parse(await readFile(stateFile, 'utf8'));
    modalState.windows = [
      { ...modalState.windows[1], focused: false },
      { ...modalState.windows[1], windowId: 503, ownerWindowId: 501, focused: true },
    ];
    modalState.closeOnPress = 503;
    await writeFile(stateFile, JSON.stringify(modalState));
    const modalTask = await client.callTool({
      name: 'desktop_task',
      arguments: { goal: 'Confirm the modal once', targetWindowId: 501, maxSteps: 1 },
    });
    assert.equal(modalTask.structuredContent.completed, true);
    assert.equal(modalTask.structuredContent.actions.length, 1);

    // 6. Sensitive window blocks automation immediately
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    state.windows = [
      { windowId: 999, pid: 999, appName: 'SecurityAgent', title: 'Enter Password', bounds: { x: 200, y: 200, width: 400, height: 240 }, focused: true, sensitive: true },
    ];
    await writeFile(stateFile, JSON.stringify(state));
    const sensitiveRes = await client.callTool({
      name: 'desktop_act',
      arguments: { action: 'click', x: 300, y: 300 },
    });
    assert.equal(sensitiveRes.isError, true);
    assert.equal(sensitiveRes.structuredContent.error.code, 'SENSITIVE_WINDOW_BLOCKED');

    // 7. New v1.1 capabilities: clipboard, window management, annotated ROI inspect, and unified trace index
    state.windows = [
      { windowId: 501, pid: 101, appName: 'Calculator', title: 'Calculator', bounds: { x: 100, y: 100, width: 320, height: 420 }, focused: true, sensitive: false },
    ];
    await writeFile(stateFile, JSON.stringify(state));

    const clipWrite = await client.callTool({ name: 'desktop_act', arguments: { action: 'clipboard_write', text: 'AAP-CLIP-E2E' } });
    assert.equal(clipWrite.isError, undefined);
    const clipRead = await client.callTool({ name: 'desktop_act', arguments: { action: 'clipboard_read' } });
    assert.equal(clipRead.structuredContent.result.text, 'AAP-CLIP-E2E');

    const winResize = await client.callTool({ name: 'desktop_act', arguments: { action: 'resize_window', windowId: 501, width: 860, height: 620 } });
    assert.equal(winResize.structuredContent.result.windowBounds.width, 860);

    const annInspect = await client.callTool({
      name: 'desktop_inspect',
      arguments: {
        windowId: 501,
        region: { x: 0, y: 0, width: 800, height: 800 },
        annotations: [{ elementId: 'e1', label: 'Key 7', severity: 'ok' }],
        returnImage: false,
      },
    });
    assert.equal(annInspect.isError, undefined);
    assert.equal(annInspect.structuredContent.screenshot.annotationCount, 1);

    const traceListAll = await client.callTool({ name: 'desktop_trace', arguments: { limit: 20 } });
    assert.ok(traceListAll.structuredContent.total >= 5);
    const traceListFailed = await client.callTool({ name: 'desktop_trace', arguments: { onlyFailed: true, limit: 20 } });
    assert.ok(traceListFailed.structuredContent.total >= 1);
  } finally {
    await client.close().catch(() => {});
    await new Promise(resolve => fakeGateway.close(resolve));
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap_computer_use v1.1 VLM loop: clipboard, window_manage, wait_for, annotate, and recordVideo', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'aap-cu-v11-'));
  const stateFile = path.join(workDir, 'state.json');
  const recDir = path.join(workDir, 'recordings');
  await writeFile(stateFile, JSON.stringify({
    cursor: { x: 145, y: 225 },
    displayValue: 'READY_TOKEN',
    clipboard: '',
    actions: [],
    windows: [
      { windowId: 601, pid: 101, appName: 'Calculator', title: 'Calculator', bounds: { x: 100, y: 100, width: 640, height: 480 }, focused: true, sensitive: false },
    ],
  }));
  const mockHelper = await writeMockHelper(workDir, stateFile);

  let turn = 0;
  const fakeGateway = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    turn += 1;
    let content;
    if (turn === 1) {
      content = [
        { type: 'tool_use', id: 't1', name: 'clipboard', input: { action: 'write', text: 'SYNC-99' } },
        { type: 'tool_use', id: 't2', name: 'window_manage', input: { action: 'resize', width: 800, height: 600 } },
        { type: 'tool_use', id: 't3', name: 'wait_for', input: { condition: 'text_appear', text: 'READY_TOKEN', timeoutMs: 1000 } },
        { type: 'tool_use', id: 't4', name: 'annotate', input: { annotations: [{ elementId: 'e1', label: 'Verified Button', severity: 'ok' }] } },
      ];
    } else if (turn === 2) {
      const annotationResult = body.messages.at(-1).content.find(block => block.tool_use_id === 't4');
      assert.equal(annotationResult.content.length, 1);
      assert.match(annotationResult.content[0].text, /Verified 1 numbered marker/);
      content = [
        { type: 'tool_use', id: 't5', name: 'finish', input: { completed: true, answer: 'All v1.1 desktop tools verified.', blocked: 'none' } },
      ];
    } else {
      content = [{ type: 'tool_use', id: 't6', name: 'annotate', input: {
        annotations: [{ elementId: 'e1', label: 'Saved Button', severity: 'ok' }], finishAnswer: 'Evidence saved.',
      } }];
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: `msg_${turn}`,
      type: 'message',
      role: 'assistant',
      stop_reason: 'tool_use',
      usage: { input_tokens: 100, output_tokens: 40 },
      content,
    }));
  });

  await new Promise(resolve => fakeGateway.listen(0, '127.0.0.1', resolve));
  const { port } = fakeGateway.address();
  const configFile = path.join(workDir, 'local.json');
  await writeFile(configFile, JSON.stringify({
    gatewayUrl: `http://127.0.0.1:${port}/v1/messages`,
    gatewayAuthToken: 'test-token',
  }));

  const baseEnv = { ...process.env };
  delete baseEnv.ANTHROPIC_MODEL;
  delete baseEnv.AAP_VLM_MODEL;
  delete baseEnv.AAP_COMPUTER_MODEL;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: {
      ...baseEnv,
      AAP_DATA_DIR: workDir,
      AAP_COMPUTER_USE_CONFIG: configFile,
      AAP_COMPUTER_HELPER_BIN: mockHelper,
    },
  });
  const client = new Client({ name: 'computer-use-v11-client', version: '1.0.0' });

  try {
    await client.connect(transport);
    // 4a. desktop_batch 纯后台 AX 在非前台窗口下不触发焦点守卫，也不抢物理鼠标锁
    const bgAxBatch = await client.callTool({
      name: 'desktop_batch',
      arguments: {
        targetApp: 'Calculator',
        steps: [
          { action: 'ax_press', elementId: 'e1' },
          { action: 'ax_set_value', elementId: 'e2', text: '77' },
        ],
      },
    });
    assert.equal(bgAxBatch.isError, undefined);
    assert.equal(bgAxBatch.structuredContent.completedSteps, 2);

    const taskRes = await client.callTool({
      name: 'desktop_task',
      arguments: {
        goal: 'Exercise clipboard, window_manage, wait_for, annotate, and recording.',
        targetWindowId: 601,
        recordVideo: { mode: 'auto', format: 'html', speed: 1.5, dir: recDir, showCursor: true, showActionHud: true },
        returnImages: false,
      },
    });
    assert.equal(taskRes.isError, undefined);
    const data = taskRes.structuredContent;
    assert.equal(data.completed, true);
    assert.equal(data.annotations.length, 1);
    assert.equal(data.annotations[0].count, 1);
    assert.ok(data.recording?.path);
    assert.equal(data.recording.format, 'html');
    assert.equal(data.recording.speed, 1.5);
    assert.ok(data.recording.frameCount >= 2);

    const verifiedAnnotation = await client.callTool({
      name: 'desktop_task',
      arguments: { goal: 'Save an annotated screenshot', targetWindowId: 601, returnImages: false },
    });
    assert.equal(verifiedAnnotation.structuredContent.completed, true);
    assert.equal(verifiedAnnotation.structuredContent.verifiedBy, 'annotation');
    assert.equal(verifiedAnnotation.structuredContent.modelRequests, 1);
    assert.match(verifiedAnnotation.structuredContent.answer, /Verified 1 numbered marker/);
    assert.deepEqual(verifiedAnnotation.structuredContent.annotations[0].labels, ['Saved Button']);
  } finally {
    await client.close().catch(() => {});
    await new Promise(resolve => fakeGateway.close(resolve));
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap_computer_use v1.2: vision-only mode, OCR, multi-display, drag_path, key_hold, visual wait, and user overlay abort', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'aap-cu-v12-'));
  const stateFile = path.join(workDir, 'state.json');
  await writeFile(stateFile, JSON.stringify({
    cursor: { x: 100, y: 100 },
    displayValue: '0',
    actions: [],
    captures: [],
    windows: [],
  }));
  const mockHelper = await writeMockHelper(workDir, stateFile);

  let mode = 'vision_flow';
  let turn = 0;
  const fakeGateway = createServer(async (req, res) => {
    for await (const _ of req) {}
    turn += 1;
    if (mode === 'slow_for_abort') {
      // Delay long enough so user_abort event fires mid-request
      await new Promise(r => setTimeout(r, 1500));
    }
    let content;
    if (turn === 1) {
      content = [
        { type: 'tool_use', id: 'v1', name: 'show_desktop', input: {} },
        { type: 'tool_use', id: 'v2', name: 'switch_display', input: { displayId: 2 } },
        { type: 'tool_use', id: 'v3', name: 'drag_path', input: { points: [{ x: 100, y: 100 }, { x: 300, y: 100 }, { x: 300, y: 300 }], durationMs: 200 } },
        { type: 'tool_use', id: 'v4', name: 'key_hold', input: { key: 'w', durationMs: 300, useScanCode: true } },
        { type: 'tool_use', id: 'v5', name: 'mouse_move_relative', input: { dx: 40, dy: -15 } },
        { type: 'tool_use', id: 'v6', name: 'wait_for', input: { condition: 'visual_change', timeoutMs: 1000 } },
      ];
    } else {
      content = [
        { type: 'tool_use', id: 'v7', name: 'finish', input: { completed: true, answer: 'Vision + multi-display + paint/game primitives verified.', blocked: 'none' } },
      ];
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: `msg_v12_${turn}`,
      type: 'message',
      role: 'assistant',
      stop_reason: 'tool_use',
      usage: { input_tokens: 90, output_tokens: 30 },
      content,
    }));
  });

  await new Promise(resolve => fakeGateway.listen(0, '127.0.0.1', resolve));
  const { port } = fakeGateway.address();
  const configFile = path.join(workDir, 'local.json');
  await writeFile(configFile, JSON.stringify({
    gatewayUrl: `http://127.0.0.1:${port}/v1/messages`,
    gatewayAuthToken: 'test-token',
  }));

  const baseEnv = { ...process.env };
  delete baseEnv.ANTHROPIC_MODEL;
  delete baseEnv.AAP_VLM_MODEL;
  delete baseEnv.AAP_COMPUTER_MODEL;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: {
      ...baseEnv,
      AAP_DATA_DIR: workDir,
      AAP_COMPUTER_USE_CONFIG: configFile,
      AAP_COMPUTER_HELPER_BIN: mockHelper,
    },
  });
  const client = new Client({ name: 'computer-use-v12-client', version: '1.0.0' });

  try {
    await client.connect(transport);

    // 1. Vision-only mode across multi-display with paint/game primitives + overlay lifecycle
    const res = await client.callTool({
      name: 'desktop_task',
      arguments: {
        goal: 'Switch to display 2, draw a path, hold W, rotate view, and wait for visual change.',
        groundingMode: 'vision',
        showIndicator: true,
        returnImages: false,
      },
    });
    assert.equal(res.isError, undefined, res.content?.[0]?.text);
    assert.equal(res.structuredContent.completed, true);

    const st1 = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.ok(st1.overlayShown >= 1, 'Expected overlay_show to be invoked');
    assert.equal(st1.overlayVisible, false, 'Expected overlay_hide on task exit');
    assert.ok(st1.captures.some(c => c.drawGrid === true && c.includeOcr === true), 'Expected vision mode to enable grid + OCR');
    assert.ok(st1.captures.some(c => c.displayId === 2), 'Expected switch_display to capture display 2');
    assert.ok(st1.actions.some(a => a.action === 'drag_path' && a.points.length === 3));
    assert.ok(st1.actions.some(a => a.action === 'key_hold' && a.useScanCode === true));
    assert.ok(st1.actions.some(a => a.action === 'mouse_move_relative' && a.dx === 40));
    assert.ok(st1.actions.some(a => a.action === 'wait_for_visual'));

    // 2. Manual user abort via overlay stop button immediately cancels running task
    mode = 'slow_for_abort';
    turn = 0;
    st1.emitAbortAfterOverlayMs = 120;
    await writeFile(stateFile, JSON.stringify(st1));

    const abortRes = await client.callTool({
      name: 'desktop_task',
      arguments: {
        goal: 'Long task that user will manually stop via overlay.',
        groundingMode: 'vision',
        showIndicator: true,
        returnImages: false,
      },
    });
    assert.equal(abortRes.isError, undefined);
    assert.equal(abortRes.structuredContent.completed, false);
    assert.equal(abortRes.structuredContent.blocked, 'user_cancelled');
    assert.ok(abortRes.structuredContent.answer.includes('overlay_button'));

    const st2 = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(st2.overlayVisible, false, 'Overlay must hide after user abort');
  } finally {
    await client.close().catch(() => {});
    await new Promise(resolve => fakeGateway.close(resolve));
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap_computer_use v1.3: desktop_guide, narrate mode, and copilot human-in-the-loop mode', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'aap-cu-v13-'));
  const stateFile = path.join(workDir, 'state.json');
  await writeFile(stateFile, JSON.stringify({
    cursor: { x: 100, y: 100 },
    displayValue: '0',
    actions: [],
    captures: [],
    emitNextAfterGuideMs: 80,
    windows: [
      { windowId: 701, pid: 101, appName: 'Calculator', title: 'Calculator', bounds: { x: 100, y: 100, width: 640, height: 480 }, focused: true, sensitive: false },
    ],
  }));
  const mockHelper = await writeMockHelper(workDir, stateFile);

  let scenario = 'narrate';
  let turn = 0;
  let copilotToolsReceived = [];
  const fakeGateway = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    turn += 1;
    let content;
    if (scenario === 'narrate') {
      content = turn === 1
        ? [{ type: 'tool_use', id: 'n1', name: 'click', input: { elementId: 'e1' } }]
        : [{ type: 'tool_use', id: 'n2', name: 'finish', input: { completed: true, answer: 'Narrated click done.', blocked: 'none' } }];
    } else {
      copilotToolsReceived = (body.tools || []).map(t => t.name);
      content = turn === 1
        ? [{ type: 'tool_use', id: 'c1', name: 'guide_step', input: { markers: [{ box: { x: 100, y: 100, width: 120, height: 60 }, step: '1', title: 'Click Equip' }], waitMode: 'manual', timeoutMs: 2000 } }]
        : [{ type: 'tool_use', id: 'c2', name: 'finish', input: { completed: true, answer: 'Human completed guided step.', blocked: 'none' } }];
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: `msg_v13_${scenario}_${turn}`,
      type: 'message',
      role: 'assistant',
      stop_reason: 'tool_use',
      usage: { input_tokens: 80, output_tokens: 25 },
      content,
    }));
  });

  await new Promise(resolve => fakeGateway.listen(0, '127.0.0.1', resolve));
  const { port } = fakeGateway.address();
  const configFile = path.join(workDir, 'local.json');
  await writeFile(configFile, JSON.stringify({
    gatewayUrl: `http://127.0.0.1:${port}/v1/messages`,
    gatewayAuthToken: 'test-token',
  }));

  const baseEnv = { ...process.env };
  delete baseEnv.ANTHROPIC_MODEL;
  delete baseEnv.AAP_VLM_MODEL;
  delete baseEnv.AAP_COMPUTER_MODEL;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: {
      ...baseEnv,
      AAP_DATA_DIR: workDir,
      AAP_COMPUTER_USE_CONFIG: configFile,
      AAP_COMPUTER_HELPER_BIN: mockHelper,
    },
  });
  const client = new Client({ name: 'computer-use-v13-client', version: '1.0.0' });

  try {
    await client.connect(transport);

    // 1. Direct desktop_guide tool (show / status / clear)
    const gShow = await client.callTool({
      name: 'desktop_guide',
      arguments: {
        action: 'show',
        displayId: 1,
        markers: [{ box: { x: 120, y: 200, width: 180, height: 70 }, step: '1', title: 'Open Bag', instruction: 'Click here' }],
        banner: 'Step 1 of 2',
      },
    });
    assert.equal(gShow.isError, undefined);
    assert.equal(gShow.structuredContent.result.shown, true);
    const gClear = await client.callTool({ name: 'desktop_guide', arguments: { action: 'clear' } });
    assert.equal(gClear.structuredContent.result.cleared, true);

    // 2. Narrate mode shows live guide before action and cleans up on finish
    scenario = 'narrate';
    turn = 0;
    const narrateRes = await client.callTool({
      name: 'desktop_task',
      arguments: { goal: 'Click 7 with onboarding narration', targetWindowId: 701, guideMode: 'narrate', returnImages: false },
    });
    assert.equal(narrateRes.structuredContent.completed, true);
    const stAfterNarrate = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.ok(stAfterNarrate.guideShown >= 2);
    assert.equal(stAfterNarrate.guideVisible, false);

    // 3. Copilot mode blocks mutating tools, renders guide_step, advances on user_next hotkey, and clears guide
    scenario = 'copilot';
    turn = 0;
    const copilotRes = await client.callTool({
      name: 'desktop_task',
      arguments: { goal: 'Guide human to click Equip tab', targetWindowId: 701, guideMode: 'copilot', groundingMode: 'vision', returnImages: false },
    });
    assert.equal(copilotRes.structuredContent.completed, true);
    assert.equal(copilotToolsReceived.includes('click'), false, 'Copilot mode must not expose mutating click tool');
    assert.equal(copilotToolsReceived.includes('guide_step'), true, 'Copilot mode must expose guide_step');
    const stAfterCopilot = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(stAfterCopilot.guideVisible, false);

    // 4. Elevated foreground lock (Windows UIPI) fast-fails immediately with blocked='permission'
    const lockedState = JSON.parse(await readFile(stateFile, 'utf8'));
    lockedState.elevatedFocusLock = true;
    await writeFile(stateFile, JSON.stringify(lockedState));
    const uipiRes = await client.callTool({
      name: 'desktop_task',
      arguments: { goal: 'Open Notepad while elevated window holds focus', targetApp: 'Notepad', returnImages: false },
    });
    assert.equal(uipiRes.structuredContent.completed, false);
    assert.equal(uipiRes.structuredContent.blocked, 'permission');
    assert.equal(uipiRes.structuredContent.error?.code, 'FOREGROUND_LOCKED_BY_ELEVATED_WINDOW');
    assert.match(uipiRes.structuredContent.answer, /UIPI/);
    assert.match(uipiRes.structuredContent.answer, /copilot/);
  } finally {
    await client.close().catch(() => {});
    await new Promise(resolve => fakeGateway.close(resolve));
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap_computer_use P0 security, macOS honest capabilities, stopOnError=false, sandbox focus_app, and plain-text incomplete', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'aap-cu-p0-'));
  const stateFile = path.join(workDir, 'state.json');
  await writeFile(stateFile, JSON.stringify({
    platform: 'win32',
    cursor: { x: 145, y: 225 },
    displayValue: '0',
    actions: [],
    windows: [
      { windowId: 999, pid: 999, appName: 'SecurityAgent', title: 'Enter Password', bounds: { x: 200, y: 200, width: 400, height: 240 }, focused: true, sensitive: true },
    ],
  }));
  const mockHelper = await writeMockHelper(workDir, stateFile);

  let mode = 'sandbox_escape';
  let darwinToolsReceived = [];
  let escapeToolResult = null;
  const fakeGateway = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    let content;
    if (mode === 'sandbox_escape') {
      if (body.messages.length === 1) {
        content = [{ type: 'tool_use', id: 'esc1', name: 'focus_app', input: { appName: 'Terminal' } }];
      } else {
        escapeToolResult = body.messages.at(-1).content.find(b => b.tool_use_id === 'esc1');
        content = [{ type: 'tool_use', id: 'esc2', name: 'finish', input: { completed: false, answer: 'Blocked from focusing Terminal.', blocked: 'none' } }];
      }
    } else if (mode === 'repeat_observe') {
      content = [{ type: 'tool_use', id: 'o' + body.messages.length, name: 'observe', input: {} }];
    } else if (mode === 'stalled') {
      content = [{ type: 'tool_use', id: 'k' + body.messages.length, name: 'hotkey', input: { keys: ['END'] } }];
    } else if (mode === 'plain_text_no_finish') {
      content = [{ type: 'text', text: 'I think it might be done without calling finish.' }];
    } else if (mode === 'darwin_caps') {
      darwinToolsReceived = (body.tools || []).map(t => t.name);
      content = [{ type: 'tool_use', id: 'd1', name: 'finish', input: { completed: true, answer: 'Inspected on macOS.', blocked: 'none' } }];
    } else if (mode === 'win_single_click') {
      if (body.messages.length === 1) {
        content = [{ type: 'tool_use', id: 'c1', name: 'click', input: { x: 500, y: 500 } }];
      } else {
        content = [{ type: 'tool_use', id: 'c2', name: 'finish', input: { completed: true, answer: 'Single click done.', blocked: 'none' } }];
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_p0', type: 'message', role: 'assistant', stop_reason: 'tool_use', usage: { input_tokens: 50, output_tokens: 20 }, content }));
  });

  await new Promise(resolve => fakeGateway.listen(0, '127.0.0.1', resolve));
  const { port } = fakeGateway.address();
  const configFile = path.join(workDir, 'local.json');
  await writeFile(configFile, JSON.stringify({ gatewayUrl: `http://127.0.0.1:${port}/v1/messages`, gatewayAuthToken: 'test-token' }));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: { ...process.env, AAP_DATA_DIR: workDir, AAP_STATE_DB: path.join(workDir, 'test.db'), AAP_APPROVAL_POLICY_MODE: 'relaxed', AAP_COMPUTER_USE_CONFIG: configFile, AAP_COMPUTER_HELPER_BIN: mockHelper },
  });
  const client = new Client({ name: 'computer-use-p0-client', version: '1.0.0' });

  try {
    await client.connect(transport);

    // 1. Sensitive window NEVER bypassed by ax_press / clipboard / resize_window / desktop_batch
    for (const args of [
      { action: 'ax_press', elementId: 'e1' },
      { action: 'clipboard_read' },
      { action: 'clipboard_write', text: 'nope' },
      { action: 'resize_window', windowId: 999, width: 500, height: 400 },
    ]) {
      const r = await client.callTool({ name: 'desktop_act', arguments: args });
      assert.equal(r.isError, true, `Expected sensitive block for ${args.action}`);
      assert.equal(r.structuredContent.error.code, 'SENSITIVE_WINDOW_BLOCKED');
    }
    for (const steps of [
      [{ action: 'ax_press', elementId: 'e1' }],
      [{ action: 'clipboard_write', text: 'nope' }],
    ]) {
      const b = await client.callTool({ name: 'desktop_batch', arguments: { steps } });
      assert.equal(b.isError, true);
      assert.equal(b.structuredContent.error.code, 'SENSITIVE_WINDOW_BLOCKED');
    }

    // 2. Non-sensitive state: desktop_batch stopOnError=false reports ok=false & accurate completedSteps
    await writeFile(stateFile, JSON.stringify({
      platform: 'win32',
      cursor: { x: 145, y: 225 },
      displayValue: '0',
      actions: [],
      failKeyPress: true,
      windows: [
        { windowId: 500, pid: 100, appName: 'Explorer', title: 'Desktop', bounds: { x: 0, y: 0, width: 1440, height: 900 }, focused: true, sensitive: false },
        { windowId: 501, pid: 101, appName: 'Calculator', title: 'Calculator', bounds: { x: 100, y: 100, width: 320, height: 420 }, focused: false, sensitive: false },
      ],
    }));
    const batchPartial = await client.callTool({
      name: 'desktop_batch',
      arguments: {
        targetApp: 'Calculator',
        strictAppScope: true,
        stopOnError: false,
        steps: [
          { action: 'ax_press', elementId: 'e1' },
          { action: 'hotkey', keys: ['ctrl', 'c'] },
        ],
      },
    });
    // Step 2 (hotkey) is blocked by focus guard because Explorer is focused, NOT Calculator
    assert.equal(batchPartial.isError, true);
    assert.equal(batchPartial.structuredContent.ok, false);
    assert.equal(batchPartial.structuredContent.completedSteps, 1);
    assert.equal(batchPartial.structuredContent.failedStep, 2);

    // 3. Windows unfocused click sends ONLY 1 click (not double-clicked like macOS activation)
    mode = 'win_single_click';
    const clickTask = await client.callTool({
      name: 'desktop_task',
      arguments: { goal: 'Click once on Calculator', operationId: 'single', targetWindowId: 501, returnImages: false },
    });
    assert.equal(clickTask.structuredContent.completed, true);
    assert.equal(clickTask.structuredContent.completionStatus, 'self_reported');
    assert.equal(clickTask.structuredContent.effect, 'unknown');
    const stAfterClick = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(stAfterClick.actions.filter(a => a.action === 'click').length, 1);

    const replay = await client.callTool({
      name: 'desktop_task',
      arguments: { goal: 'Click once on Calculator', operationId: 'single', targetWindowId: 501, returnImages: false },
    });
    assert.equal(replay.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
    const run = async args => (await client.callTool({
      name: 'desktop_task', arguments: { goal: 'Check display', targetWindowId: 501, returnImages: false, ...args },
    })).structuredContent;
    const mismatch = await run({ verify: [{ title: 'Display', text: '999' }] });
    assert.equal(mismatch.completed, false);
    assert.equal(mismatch.errorCode, 'VERIFICATION_FAILED');
    assert.equal(mismatch.completionStatus, 'partial');
    assert.equal(mismatch.effect, 'unknown');
    const checked = await run({ verify: [{ title: 'Display', text: '7' }] });
    assert.equal(checked.verifiedBy, 'goal');
    assert.equal(checked.completionStatus, 'verified');
    assert.equal(checked.effect, 'unknown'); // 7 -> 7 is a state match only
    const stateBefore = JSON.parse(await readFile(stateFile, 'utf8'));
    await writeFile(stateFile, JSON.stringify({ ...stateBefore, displayValue: '0' }));
    const changed = await run({ targetApp: '计算器', verify: [{ title: 'Display', text: '7' }] });
    assert.equal(changed.verifiedBy, 'goal');
    assert.equal(changed.effect, 'applied'); // 0 -> 7
    const beforeRisk = JSON.parse(await readFile(stateFile, 'utf8')).actions;

    // Even a permitted high-risk task cannot establish success via an agent assertion.
    const risk = await run({ goal: 'Confirm payment' });
    assert.equal(risk.errorCode, 'VERIFICATION_REQUIRED');
    assert.equal(risk.effect, 'not_dispatched');
    const kernel = openStateKernel({ env: { AAP_STATE_DB: path.join(workDir, 'test.db'), AAP_APPROVAL_POLICY_MODE: 'standard' } });
    assert.equal(kernel.dbPath, path.join(workDir, 'test.db'));
    let vision;
    try {
      const goal = 'Check display';
      const actionHash = computeActionFingerprint({ domain: 'desktop', target: 'desktop', goal, text: goal });
      const { approvalId } = kernel.issueApproval({ operationId: 'vision', actionHash, actionSummary: 'mock' });
      assert.equal(kernel.decideApproval(approvalId, 'approve_once').ok, true);
      vision = await run({ groundingMode: 'vision', verify: [{ text: '7' }], operationId: 'vision', approvalId });
      assert.equal(vision.errorCode, 'VERIFICATION_UNAVAILABLE');
      assert.equal(vision.effect, 'not_dispatched');
      assert.equal(kernel.getApproval(approvalId).status, 'approved');
      assert.equal(kernel.getOperation('vision'), null);
      assert.equal(kernel.getOperation('single').effect, 'unknown');
    } finally {
      kernel.close();
    }
    assert.deepEqual(JSON.parse(await readFile(stateFile, 'utf8')).actions, beforeRisk);

    mode = 'darwin_caps';
    const read = await run({ readOnly: true, operationId: 'single', verify: [{ title: 'Display', text: '7' }] });
    assert.equal(read.completionStatus, 'verified');
    assert.equal(read.effect, 'not_dispatched');
    const missing = await run({ readOnly: true, verify: [{ text: '7' }] });
    assert.equal(missing.completionStatus, 'incomplete'); // ambiguous: button label and display value

    mode = 'stalled';
    const keys = await run({ maxSteps: 4 });
    assert.equal(keys.steps, 4); // AX summary alone cannot show caret progress.
    mode = 'repeat_observe';
    const stalled = await run({ maxSteps: 6 });
    assert.equal(stalled.steps, 3); // first observation followed by two explicit duplicate rejections
    assert.equal(stalled.stopReason, 'no_progress');
    mode = 'stalled';
    const exhausted = await run({ maxSteps: 1 });
    assert.equal(exhausted.errorCode, 'MAX_STEPS_REACHED');
    assert.equal(exhausted.steps, 1);
    assert.equal(exhausted.modelRequests, 2); // one action, one finish-only request
    const refused = await run({ readOnly: true });
    assert.equal(refused.blocked, 'permission');
    assert.equal(refused.effect, 'not_dispatched');
    const indexed = await client.callTool({ name: 'desktop_trace', arguments: { limit: 20 } });
    for (const result of [mismatch, checked, changed, risk, vision, stalled, exhausted]) {
      const entry = indexed.structuredContent.traces.find(row => row.traceId === result.traceId);
      for (const key of ['completionStatus', 'stopReason', 'effect', 'verifiedBy', 'errorCode']) assert.equal(entry[key], result[key], key);
    }

    // 4. Sandbox escape prevention for focus_app only when strictAppScope is explicitly enabled
    mode = 'sandbox_escape';
    const escTask = await client.callTool({
      name: 'desktop_task',
      arguments: { goal: 'Stay inside Calculator', targetApp: 'Calculator', strictAppScope: true, returnImages: false },
    });
    assert.equal(escTask.structuredContent.completed, false);
    assert.equal(escTask.structuredContent.stopReason, 'model_incomplete');
    assert.equal(escTask.structuredContent.effect, 'not_dispatched');
    assert.equal(escapeToolResult?.is_error, true);
    assert.match(escapeToolResult?.content?.[0]?.text || '', /Refusing to focus "Terminal" outside restricted target scope/);

    // 5. Plain text without finish tool call marks completed=false
    mode = 'plain_text_no_finish';
    const noFinishTask = await client.callTool({
      name: 'desktop_task',
      arguments: { goal: 'Verify plain text stop', targetApp: 'Calculator', returnImages: false },
    });
    assert.equal(noFinishTask.structuredContent.completed, false);
    assert.equal(noFinishTask.structuredContent.errorCode, 'NO_FINISH_TOOL_CALL');

    // 6. macOS honest capability gating (CAPABILITY_UNSUPPORTED + pruned activeTools)
    await writeFile(stateFile, JSON.stringify({
      platform: 'darwin',
      cursor: { x: 145, y: 225 },
      displayValue: '0',
      actions: [],
      windows: [
        { windowId: 501, pid: 101, appName: 'Calculator', title: 'Calculator', bounds: { x: 100, y: 100, width: 320, height: 420 }, focused: true, sensitive: false },
      ],
    }));
    const macGuide = await client.callTool({ name: 'desktop_guide', arguments: { action: 'status' } });
    assert.equal(macGuide.isError, true);
    assert.equal(macGuide.structuredContent.error.code, 'CAPABILITY_UNSUPPORTED');

    const macAnn = await client.callTool({
      name: 'desktop_inspect',
      arguments: { windowId: 501, annotations: [{ box: { x: 10, y: 10, width: 100, height: 100 }, label: 'Bug' }], returnImage: false },
    });
    assert.equal(macAnn.isError, true);
    assert.equal(macAnn.structuredContent.error.code, 'CAPABILITY_UNSUPPORTED');

    const macResize = await client.callTool({
      name: 'desktop_act',
      arguments: { action: 'resize_window', windowId: 501, width: 500, height: 400 },
    });
    assert.equal(macResize.isError, true);
    assert.equal(macResize.structuredContent.error.code, 'CAPABILITY_UNSUPPORTED');

    mode = 'darwin_caps';
    const macTask = await client.callTool({
      name: 'desktop_task',
      arguments: { goal: 'Check available tools on macOS', targetApp: 'Calculator', returnImages: false },
    });
    assert.equal(macTask.structuredContent.completed, true);
    assert.equal(darwinToolsReceived.includes('window_manage'), false);
    assert.equal(darwinToolsReceived.includes('annotate'), false);
    assert.equal(darwinToolsReceived.includes('guide_step'), false);
    assert.equal(darwinToolsReceived.includes('clipboard'), true);
    const macStateAfter = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(macStateAfter.overlayShown, undefined);
  } finally {
    await client.close().catch(() => {});
    await new Promise(resolve => fakeGateway.close(resolve));
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap_computer_use semantic UIA (ax_expand/ax_toggle fallback) and single-action no-change model cascade', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'aap-cu-cascade-'));
  const helperScript = path.join(workDir, 'helper-cascade.mjs');
  const dispatched = [];

  await writeFile(helperScript, `
import readline from 'node:readline';
const state = {
  toggleUnsupported: true,
  expanded: false,
  selected: false,
  dispatched: [],
};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  const { id, method, params } = req;
  if (method === 'health') {
    process.stdout.write(JSON.stringify({ id, ok: true, result: { platform: 'win32', capabilities: { windowManage: true, clipboard: true, observeFused: true } } }) + '\\n');
    continue;
  }
  if (method === 'list_windows') {
    process.stdout.write(JSON.stringify({ id, ok: true, result: {
      platform: 'win32',
      focusedWindowId: 700,
      focusedPid: 700,
      focusedApp: 'FixtureApp',
      displays: [{ id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 720 }, scaleFactor: 1 }],
      windows: [{ windowId: 700, pid: 700, appName: 'FixtureApp', title: 'Workspace', bounds: { x: 0, y: 0, width: 800, height: 600 }, displayId: 1, focused: true, sensitive: false }],
      cursor: { x: 100, y: 100 },
    } }) + '\\n');
    continue;
  }
  if (method === 'observe_fused') {
    process.stdout.write(JSON.stringify({ id, ok: true, result: {
      capture: { mimeType: 'image/jpeg', base64: 'AAAA', width: 800, height: 600, logicalBounds: { x: 0, y: 0, width: 800, height: 600 } },
      a11y: {
        windowId: 700, pid: 700, generation: 1, appName: 'FixtureApp', windowTitle: 'Workspace',
        elements: [
          { id: 'e1', role: 'tree_item', title: 'RootBranch', normX: 120, normY: 160, center: { x: 96, y: 96 }, enabled: true, expandCollapseState: state.expanded ? 'expanded' : 'collapsed' },
          { id: 'e2', role: 'list_item', title: 'ItemAlpha', normX: 140, normY: 220, center: { x: 112, y: 132 }, enabled: true },
          { id: 'e3', role: 'button', title: 'StaticBtn', normX: 300, normY: 300, center: { x: 240, y: 180 }, enabled: true },
        ],
      },
      timings: { wallMs: 25, a11yMs: 12, captureMs: 12 },
    } }) + '\\n');
    continue;
  }
  if (method === 'perform_action') {
    state.dispatched.push(params.action + (params.key ? ':' + params.key : ''));
    if (params.action === 'ax_toggle' && state.toggleUnsupported) {
      process.stdout.write(JSON.stringify({ id, ok: false, error: { code: 'A11Y_ACTION_UNSUPPORTED', message: 'No TogglePattern' } }) + '\\n');
      continue;
    }
    if (params.action === 'ax_expand') state.expanded = true;
    if (params.action === 'clipboard_read') {
      process.stdout.write(JSON.stringify({ id, ok: true, result: { action: 'clipboard_read', text: 'COPIED_VAL_99', cursor: { x: 100, y: 100 } } }) + '\\n');
      continue;
    }
    process.stdout.write(JSON.stringify({ id, ok: true, result: { action: params.action, cursor: { x: 100, y: 100 }, note: 'ok' } }) + '\\n');
    continue;
  }
  if (method === 'ocr_image') {
    process.stdout.write(JSON.stringify({ id, ok: true, result: { elements: [] } }) + '\\n');
    continue;
  }
  process.stdout.write(JSON.stringify({ id, ok: true, result: {} }) + '\\n');
}
`, 'utf8');

  const gateway = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    dispatched.push({ model: body.model, toolsCount: (body.tools || []).length });
    const turn = dispatched.length;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emitTool = (id, name, input) => {
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: body.model, usage: { input_tokens: 10 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 10 } })}\n\n`);
      res.end();
    };
    if (turn === 1) {
      // Action causing no A11y state change #1
      emitTool('t1', 'click', { x: 400, y: 400 });
    } else if (turn === 2) {
      // Action causing no A11y state change #2 -> must trigger streak >= 2 & escalate to strong model
      emitTool('t2', 'click', { x: 450, y: 450 });
    } else if (turn === 3) {
      emitTool('t3', 'act_batch', {
        actions: [
          { type: 'ax_expand', elementId: 'e1' },
          { type: 'ax_toggle', elementId: 'e2' },
          { type: 'clipboard_read' },
        ],
      });
    } else {
      const lastUser = JSON.stringify(body.messages.at(-1));
      assert.match(lastUser, /COPIED_VAL_99/);
      emitTool('t4', 'finish', { completed: true, answer: 'cascaded_ok' });
    }
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const gwPort = gateway.address().port;

  const client = new Client({ name: 'cu-cascade-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve('mcp/computer_use/server.mjs')],
    env: {
      ...process.env,
      AAP_DATA_DIR: workDir,
      AAP_COMPUTER_USE_HELPER_BIN: helperScript,
      AAP_COMPUTER_HELPER_BIN: helperScript,
      AAP_GATEWAY_URL: `http://127.0.0.1:${gwPort}/v1/messages`,
      AAP_GATEWAY_AUTH_TOKEN: 'test-token',
      AAP_FAST_MODEL: 'fast-cu-v1',
      AAP_ESCALATION_MODEL: 'strong-cu-v2',
      AAP_SPEED_TIER: 'fast',
    },
  });
  try {
    await client.connect(transport);
    const res = await client.callTool({
      name: 'desktop_task',
      arguments: { goal: 'Expand branch, toggle item, read clipboard', targetWindowId: 700, returnImages: false, maxSteps: 12 },
    });
    assert.equal(res.structuredContent.completed, true);
    assert.equal(res.structuredContent.answer, 'cascaded_ok');
    assert.equal(dispatched[0].model, 'fast-cu-v1');
    assert.equal(dispatched[1].model, 'fast-cu-v1');
    assert.equal(dispatched[2].model, 'strong-cu-v2', 'single-action no-change streak >= 2 must escalate to strong model');
    assert.ok(res.structuredContent.actions.some(a => a.tool === 'ax_expand'));
    assert.ok(res.structuredContent.actions.some(a => a.tool === 'ax_toggle'));
    assert.ok(res.structuredContent.actions.some(a => a.tool === 'clipboard_read'));
  } finally {
    await client.close().catch(() => {});
    await new Promise(resolve => gateway.close(resolve));
    await rm(workDir, { recursive: true, force: true });
  }
});

test('Top-10 #9B: desktop_inspect & desktop_batch auto-resolve targetWindowId from targetApp and rebind on stale windowId', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'aap-cu-rebind-'));
  const helperScript = path.join(workDir, 'rebind-helper.mjs');
  await writeFile(helperScript, `
import readline from 'node:readline';
let activeWinId = 501;
let axCalls = 0;
const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const { id, method, params } = JSON.parse(line);
  if (method === 'list_windows') {
    process.stdout.write(JSON.stringify({ id, ok: true, result: {
      platform: 'darwin',
      displays: [{ id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1280, height: 800 } }],
      focusedApp: 'Calculator',
      focusedWindowId: activeWinId,
      windows: [{ windowId: activeWinId, pid: 101, appName: 'Calculator', title: 'Calculator', bounds: { x: 10, y: 10, width: 320, height: 420 }, focused: true, sensitive: false }],
    } }) + '\\n');
    continue;
  }
  if (method === 'accessibility_tree') {
    if (params.windowId !== activeWinId) {
      process.stdout.write(JSON.stringify({ id, ok: false, error: { code: 'WINDOW_NOT_FOUND', message: 'Stale window' } }) + '\\n');
      continue;
    }
    process.stdout.write(JSON.stringify({ id, ok: true, result: {
      pid: 101,
      windowBounds: { x: 10, y: 10, width: 320, height: 420 },
      elements: [{ id: 'e1', role: 'AXButton', title: '1', bounds: { x: 20, y: 20, width: 40, height: 40 } }],
    } }) + '\\n');
    continue;
  }
  if (method === 'perform_action') {
    if (params.action === 'ax_press') {
      axCalls += 1;
      if (params.windowId === undefined) {
        process.stdout.write(JSON.stringify({ id, ok: false, error: { code: 'NO_TARGET_WINDOW', message: 'Missing windowId' } }) + '\\n');
        continue;
      }
      if (axCalls === 2 && params.windowId === 501) {
        // Simulate window recreated with new ID 502 right before step 2 executes
        activeWinId = 502;
        process.stdout.write(JSON.stringify({ id, ok: false, error: { code: 'WINDOW_NOT_FOUND', message: 'Window handle 501 replaced by 502' } }) + '\\n');
        continue;
      }
      if (params.windowId !== activeWinId) {
        process.stdout.write(JSON.stringify({ id, ok: false, error: { code: 'WINDOW_NOT_FOUND', message: 'Wrong windowId' } }) + '\\n');
        continue;
      }
      process.stdout.write(JSON.stringify({ id, ok: true, result: { ok: true, usedWindowId: params.windowId } }) + '\\n');
      continue;
    }
    process.stdout.write(JSON.stringify({ id, ok: true, result: { ok: true } }) + '\\n');
    continue;
  }
  process.stdout.write(JSON.stringify({ id, ok: true, result: {} }) + '\\n');
}
`, 'utf8');

  const client = new Client({ name: 'cu-rebind-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve('mcp/computer_use/server.mjs')],
    env: {
      ...process.env,
      AAP_DATA_DIR: workDir,
      AAP_COMPUTER_USE_CONFIG: path.join(workDir, 'local.json'),
      AAP_COMPUTER_HELPER_BIN: helperScript,
    },
  });
  try {
    await client.connect(transport);
    // 1. desktop_inspect with stale windowId=999 + targetApp='Calculator' rebounds to 501
    const insp = await client.callTool({
      name: 'desktop_inspect',
      arguments: { windowId: 999, targetApp: 'Calculator', includeAccessibility: true, includeScreenshot: false },
    });
    assert.equal(insp.isError, undefined);
    assert.equal(insp.structuredContent.accessibility.elements[0].id, 'e1');

    // 2. desktop_batch with targetApp='Calculator' (no targetWindowId) resolves 501 for step 1, then rebounds 501->502 mid-batch on step 2
    const batch = await client.callTool({
      name: 'desktop_batch',
      arguments: {
        targetApp: 'Calculator',
        steps: [
          { action: 'ax_press', elementId: 'e1' },
          { action: 'ax_press', elementId: 'e1' },
        ],
      },
    });
    assert.equal(batch.isError, undefined);
    assert.equal(batch.structuredContent.ok, true);
    assert.equal(batch.structuredContent.receipts.length, 2);
    assert.equal(batch.structuredContent.receipts[1].windowRebound, true);
  } finally {
    await client.close().catch(() => {});
    await rm(workDir, { recursive: true, force: true });
  }
});
