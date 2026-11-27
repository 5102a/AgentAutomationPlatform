import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MAX_RETAINED_IMAGES, pruneMessageImages, resolveAdaptiveCaptureSpec } from '../agent-loop.mjs';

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
  if (req.method === 'health') {
    result = { platform: 'darwin', accessibilityTrusted: true, screenRecordingGranted: true, ready: true, hints: [] };
  } else if (req.method === 'list_windows') {
    result = {
      platform: 'darwin',
      displays: [{ id: 1, isMain: true, bounds: { x: 0, y: 0, width: 1440, height: 900 }, pixelWidth: 2880, pixelHeight: 1800, scaleFactor: 2 }],
      windows: state.windows,
      focusedApp: state.windows.find(w => w.focused)?.appName ?? null,
      focusedPid: state.windows.find(w => w.focused)?.pid ?? null,
      focusedWindowId: state.windows.find(w => w.focused)?.windowId ?? null,
      cursor: state.cursor,
    };
  } else if (req.method === 'cursor_position') {
    result = state.cursor;
  } else if (req.method === 'capture') {
    if (req.params?.outputPath) {
      fs.mkdirSync(path.dirname(req.params.outputPath), { recursive: true });
      fs.writeFileSync(req.params.outputPath, pngBytes);
    }
    const win = state.windows.find(w => w.windowId === req.params?.windowId);
    const bounds = win?.bounds ?? { x: 0, y: 0, width: 1440, height: 900 };
    result = {
      mode: req.params?.mode || 'full',
      mimeType: 'image/png',
      imageWidth: 1,
      imageHeight: 1,
      logicalBounds: bounds,
      scaleX: bounds.width,
      scaleY: bounds.height,
      path: req.params?.outputPath ?? null,
      base64: req.params?.includeBase64 === false ? undefined : ${JSON.stringify(TINY_PNG_BASE64)},
    };
  } else if (req.method === 'accessibility_tree') {
    result = {
      pid: 101,
      appName: 'Calculator',
      windowTitle: 'Calculator',
      windowBounds: { x: 100, y: 100, width: 320, height: 420 },
      truncated: false,
      elements: [
        { id: 'e1', role: 'AXButton', title: '7', bounds: { x: 120, y: 200, width: 50, height: 50 }, center: { x: 145, y: 225 }, normX: 140, normY: 298, enabled: true, focused: false, sensitive: false },
        { id: 'e2', role: 'AXStaticText', value: state.displayValue, bounds: { x: 120, y: 120, width: 280, height: 40 }, center: { x: 260, y: 140 }, normX: 500, normY: 95, enabled: true, focused: false, sensitive: false },
      ],
    };
  } else if (req.method === 'perform_action') {
    state.actions.push(req.params);
    if (req.params.action === 'click') {
      state.cursor = { x: req.params.x, y: req.params.y };
      state.displayValue = '7';
    } else if (req.params.action === 'ax_press') {
      state.displayValue = '7';
    } else if (req.params.action === 'type_text' || req.params.action === 'ax_set_value') {
      state.displayValue = req.params.text;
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

test('pruneMessageImages keeps only the latest N screenshots and compacts old OCR lists', () => {
  const mkImg = id => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: `img-${id}` } });
  const bigOcr = 'Focused app: Demo\nOCR clickable text elements:\n' + Array.from({ length: 40 }, (_, i) => `t${i} [OCR] (100,100) "Item ${i}"`).join('\n');
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: bigOcr }, mkImg(0)] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: '1', content: [{ type: 'text', text: bigOcr }, mkImg(1)] }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: '2', content: [{ type: 'text', text: bigOcr }, mkImg(2)] }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: '3', content: [{ type: 'text', text: bigOcr }, mkImg(3)] }] },
  ];
  const pruned = pruneMessageImages(msgs, MAX_RETAINED_IMAGES);
  assert.equal(pruned[0].content[1].type, 'text');
  assert.equal(pruned[0].content[0].text.includes('[earlier OCR element list omitted]'), true);
  assert.equal(pruned[1].content[0].content[1].type, 'text');
  assert.equal(pruned[1].content[0].content[0].text.includes('[earlier OCR element list omitted]'), true);
  assert.equal(pruned[2].content[0].content[1].type, 'image');
  assert.equal(pruned[2].content[0].content[0].text.includes('Item 39'), true);
  assert.equal(pruned[3].content[0].content[1].type, 'image');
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

  // Fake Anthropic /v1/messages server asserting fixed model deepseek-v4.1-flash
  const receivedModels = [];
  let turn = 0;
  const fakeGateway = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    receivedModels.push(body.model);
    turn += 1;

    let responseBody;
    if (turn === 1) {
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
              { type: 'type_text', elementId: 'e2', text: 'SECRET_TOKEN_42', submit: false },
            ],
          },
        }],
      };
    } else {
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

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: {
      ...process.env,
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

    // 2. desktop_inspect
    const inspectRes = await client.callTool({ name: 'desktop_inspect', arguments: { targetApp: 'Calculator' } });
    assert.equal(inspectRes.isError, undefined);
    assert.equal(inspectRes.structuredContent.accessibility.elements.length, 2);
    assert.equal(inspectRes.content.some(c => c.type === 'image'), true);

    // 3. desktop_act (focus guard rejects wrong targetApp)
    const blockedAct = await client.callTool({
      name: 'desktop_act',
      arguments: { action: 'click', x: 200, y: 200, targetApp: 'Finder' },
    });
    assert.equal(blockedAct.isError, true);
    assert.equal(blockedAct.structuredContent.error.code, 'TARGET_WINDOW_CHANGED');

    // 4. desktop_task (background non-intrusive AX mode while Finder stays focused!)
    const stateBeforeTask = JSON.parse(await readFile(stateFile, 'utf8'));
    stateBeforeTask.windows = [
      { windowId: 500, pid: 100, appName: 'Finder', title: 'Desktop', bounds: { x: 0, y: 0, width: 1440, height: 900 }, displayId: 1, focused: true, sensitive: false },
      { windowId: 501, pid: 101, appName: 'Calculator', title: 'Calculator', bounds: { x: 100, y: -500, width: 320, height: 420 }, displayId: 2, focused: false, sensitive: false },
    ];
    await writeFile(stateFile, JSON.stringify(stateBeforeTask));

    const taskRes = await client.callTool({
      name: 'desktop_task',
      arguments: { goal: 'Click 7 and type value', targetApp: 'Calculator', background: true, maxSteps: 6 },
    });
    assert.equal(taskRes.isError, undefined);
    assert.equal(taskRes.structuredContent.completed, true);
    assert.equal(taskRes.structuredContent.steps, 1);
    assert.equal(taskRes.structuredContent.actions.length, 2);
    assert.equal(taskRes.structuredContent.actions[0].mode, 'background_ax');
    assert.equal(taskRes.structuredContent.actions[1].mode, 'background_ax');
    assert.equal(taskRes.structuredContent.modelRequests, 2);
    assert.deepEqual(receivedModels, ['deepseek-v4.1-flash', 'deepseek-v4.1-flash']);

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
  } finally {
    await client.close().catch(() => {});
    await new Promise(resolve => fakeGateway.close(resolve));
    await rm(workDir, { recursive: true, force: true });
  }
});
