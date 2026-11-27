import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { runDesktopAgentTask } from './agent-loop.mjs';
import { HelperClient } from './helper-client.mjs';
import { loadComputerConfig, resolveGatewayAuthToken, resolveHelperCommand } from './platform.mjs';
import {
  checkWindowGuard,
  normalizedToLogical,
  sanitizeActionForTrace,
} from './safety-guard.mjs';
import { createDesktopTrace, readDesktopTrace } from './trace.mjs';

const config = await loadComputerConfig(process.env);
const helperSpec = resolveHelperCommand(config, process.env);
const helper = new HelperClient(helperSpec);

const server = new McpServer({
  name: 'aap_computer_use',
  version: '1.0.0',
  title: 'AAP Computer Use',
});

function okResult(payload, images = []) {
  const content = [{ type: 'text', text: JSON.stringify(payload) }];
  for (const img of images) {
    if (img?.base64) {
      content.push({ type: 'image', mimeType: img.mimeType || 'image/png', data: img.base64 });
    }
  }
  return { content, structuredContent: payload };
}

function errResult(code, message, extra = {}) {
  const payload = { error: { code, message }, ...extra };
  return {
    isError: true,
    structuredContent: payload,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

// 1. desktop_windows: 纯只读列出显示器、窗口、前景应用与系统权限状态（可选一键唤起系统授权页）
server.registerTool('desktop_windows', {
  title: 'Desktop Windows & Permissions',
  description: 'Check OS accessibility/screen-recording permissions, active displays, visible windows, focused app, and pointer location. Set promptPermissions=true on macOS to register the host app in System Settings and open the privacy pane automatically.',
  inputSchema: {
    appFilter: z.string().max(120).optional().describe('Optional case-insensitive substring filter on appName or window title.'),
    promptPermissions: z.boolean().optional().describe('If true and permissions are missing on macOS, trigger the native macOS permission registration prompt and open System Settings.'),
  },
}, async ({ appFilter, promptPermissions = false }) => {
  try {
    const [health, list] = await Promise.all([
      promptPermissions
        ? helper.call('request_permissions', { openSettings: true })
        : helper.call('health'),
      helper.call('list_windows'),
    ]);
    const needle = appFilter?.trim().toLowerCase();
    const windows = needle
      ? list.windows.filter(w =>
          w.appName?.toLowerCase().includes(needle) || w.title?.toLowerCase().includes(needle))
      : list.windows;
    return okResult({
      platform: list.platform,
      permissions: health,
      focusedApp: list.focusedApp,
      focusedWindowId: list.focusedWindowId,
      cursor: list.cursor,
      displays: list.displays,
      windowCount: windows.length,
      windows,
    });
  } catch (err) {
    return errResult(err.code || 'DESKTOP_WINDOWS_FAILED', err.message);
  }
});

// 2. desktop_inspect: 单次只读截屏 + 可选无障碍控件树
server.registerTool('desktop_inspect', {
  title: 'Desktop Inspect',
  description: 'Read-only capture of full screen or a specific window plus optional accessibility element tree.',
  inputSchema: {
    mode: z.enum(['full', 'window']).optional().describe('Capture full display or a single window. Defaults to full unless windowId/targetApp is provided.'),
    displayId: z.number().int().optional(),
    windowId: z.number().int().optional(),
    targetApp: z.string().max(120).optional().describe('Find the frontmost matching window for this app name.'),
    includeAccessibility: z.boolean().optional().describe('Include interactive accessibility tree elements. Defaults to true.'),
    maxDimension: z.number().int().min(320).max(3840).optional().describe('Resize longest edge to at most this many pixels (default 1280).'),
    format: z.enum(['png', 'jpeg']).optional().describe('Image format (default png).'),
    returnImage: z.boolean().optional().describe('Include captured image as MCP image content block. Defaults to true.'),
  },
}, async ({
  mode,
  displayId,
  windowId,
  targetApp,
  includeAccessibility = true,
  maxDimension = 1280,
  format = 'png',
  returnImage = true,
}) => {
  try {
    const list = await helper.call('list_windows');
    let resolvedWindowId = windowId;
    if (resolvedWindowId === undefined && targetApp) {
      const lower = targetApp.trim().toLowerCase();
      const match = list.windows.find(w => w.appName?.toLowerCase() === lower)
        ?? list.windows.find(w => w.appName?.toLowerCase().includes(lower));
      if (!match) {
        return errResult('WINDOW_NOT_FOUND', `No visible window found for app "${targetApp}".`);
      }
      resolvedWindowId = match.windowId;
    }

    const effectiveMode = mode ?? (resolvedWindowId !== undefined ? 'window' : 'full');
    const trace = await createDesktopTrace(config.traceRoot);
    const outPath = path.join(config.screenshotRoot, `${trace.id}-inspect.${format}`);
    const cap = await helper.call('capture', {
      mode: effectiveMode,
      ...(displayId !== undefined ? { displayId } : {}),
      ...(effectiveMode === 'window' ? { windowId: resolvedWindowId } : {}),
      maxDimension,
      format,
      outputPath: outPath,
      includeBase64: returnImage,
    });

    let accessibility = null;
    if (includeAccessibility) {
      try {
        accessibility = await helper.call('accessibility_tree', {
          ...(resolvedWindowId !== undefined ? { windowId: resolvedWindowId } : {}),
          maxDepth: 6,
          maxNodes: 120,
        });
      } catch (axErr) {
        accessibility = { error: axErr.message };
      }
    }

    await trace.record('inspect', {
      mode: effectiveMode,
      windowId: resolvedWindowId,
      screenshotPath: cap.path,
      elementCount: accessibility?.elements?.length ?? 0,
    });

    const payload = {
      traceId: trace.id,
      mode: cap.mode,
      focusedApp: list.focusedApp,
      windowId: resolvedWindowId,
      screenshot: {
        path: cap.path,
        mimeType: cap.mimeType,
        imageWidth: cap.imageWidth,
        imageHeight: cap.imageHeight,
        logicalBounds: cap.logicalBounds,
        scaleX: cap.scaleX,
        scaleY: cap.scaleY,
      },
      accessibility,
    };

    return okResult(payload, returnImage && cap.base64 ? [{ base64: cap.base64, mimeType: cap.mimeType }] : []);
  } catch (err) {
    return errResult(err.code || 'DESKTOP_INSPECT_FAILED', err.message);
  }
});

// 3. desktop_act: 确定性原子动作（无子模型；支持 ax_press / ax_set_value 后台零干扰操作）
server.registerTool('desktop_act', {
  title: 'Desktop Atomic Action',
  description: 'Execute a single deterministic mouse, keyboard, scroll, app-focus, or background Accessibility (ax_press/ax_set_value) action with window focus and sensitive-prompt guards.',
  inputSchema: {
    action: z.enum(['move', 'click', 'double_click', 'right_click', 'drag', 'scroll', 'key_press', 'hotkey', 'type_text', 'focus_app', 'open_app', 'ax_press', 'ax_set_value', 'wait']),
    coordinateSpace: z.enum(['logical', 'normalized']).optional().describe('Whether x/y are screen logical coordinates (default) or 0-1000 normalized within targetBounds/main display.'),
    x: z.number().optional(),
    y: z.number().optional(),
    endX: z.number().optional(),
    endY: z.number().optional(),
    button: z.enum(['left', 'right', 'middle']).optional(),
    deltaX: z.number().int().optional(),
    deltaY: z.number().int().optional(),
    text: z.string().max(4000).optional(),
    key: z.string().max(40).optional(),
    keys: z.array(z.string().max(40)).max(6).optional(),
    appName: z.string().max(120).optional(),
    elementId: z.string().max(32).optional().describe('Accessibility element ID for background ax_press / ax_set_value.'),
    windowId: z.number().int().optional().describe('Target windowId for background ax_press / ax_set_value.'),
    targetApp: z.string().max(120).optional().describe('Enforce that this app is focused before dispatching physical input.'),
    targetWindowId: z.number().int().optional().describe('Enforce that this windowId is focused before dispatching physical input.'),
    durationMs: z.number().int().min(50).max(10_000).optional(),
  },
}, async (input) => {
  const trace = await createDesktopTrace(config.traceRoot);
  try {
    const winSnap = await helper.call('list_windows');
    if (!['focus_app', 'open_app', 'wait', 'ax_press', 'ax_set_value'].includes(input.action)) {
      const guard = checkWindowGuard(winSnap, {
        targetApp: input.targetApp,
        targetWindowId: input.targetWindowId,
      });
      if (!guard.ok) {
        await trace.record('guard_blocked', { code: guard.code, message: guard.message });
        return errResult(guard.code, guard.message, { traceId: trace.id, recovery: guard.recovery });
      }
    }

    const params = { ...input };
    delete params.coordinateSpace;
    delete params.targetApp;
    delete params.targetWindowId;

    if (input.coordinateSpace === 'normalized') {
      const refWindow = input.targetWindowId !== undefined
        ? winSnap.windows.find(w => w.windowId === input.targetWindowId)
        : winSnap.windows.find(w => w.focused);
      const refBounds = refWindow?.bounds
        ?? winSnap.displays.find(d => d.isMain)?.bounds
        ?? { x: 0, y: 0, width: 1440, height: 900 };
      if (typeof input.x === 'number' && typeof input.y === 'number') {
        const pt = normalizedToLogical(input.x, input.y, refBounds);
        params.x = pt.x;
        params.y = pt.y;
      }
      if (typeof input.endX === 'number' && typeof input.endY === 'number') {
        const end = normalizedToLogical(input.endX, input.endY, refBounds);
        params.endX = end.x;
        params.endY = end.y;
      }
    }

    const res = await helper.call('perform_action', params);
    await trace.record('atomic_action', { ...sanitizeActionForTrace(params), cursor: res.cursor });
    return okResult({
      traceId: trace.id,
      ok: true,
      result: res,
    });
  } catch (err) {
    await trace.record('atomic_action_error', { code: err.code, message: err.message });
    return errResult(err.code || 'DESKTOP_ACT_FAILED', err.message, { traceId: trace.id });
  }
});

// 4. desktop_task: 内置 VLM 子模型（固定默认 deepseek-v4.1-flash）自治闭环
server.registerTool('desktop_task', {
  title: 'Desktop Autonomous Task',
  description: 'Run a multi-step autonomous desktop task using the built-in VLM sub-agent (default deepseek-v4.1-flash) with hybrid accessibility + vision grounding, focus guards, and human-takeover protection.',
  inputSchema: {
    goal: z.string().min(1).max(2000).describe('Concrete desktop goal to achieve and verify.'),
    targetApp: z.string().max(120).optional().describe('Restrict automation to this desktop application.'),
    targetWindowId: z.number().int().optional().describe('Restrict automation to this specific window ID.'),
    displayId: z.number().int().optional().describe('Restrict full-screen observation to a specific display ID in multi-monitor setups.'),
    background: z.boolean().optional().describe('Strict background micro-borrow mode that restores previous app focus after every physical action (default false: preserves existing window order without forcing focus back and forth).'),
    fidelity: z.enum(['auto', 'fast', 'high']).optional().describe('Adaptive visual fidelity: auto (default, adapts by A11y density, window size, and retry escalation), fast (768px JPEG), or high (1600px PNG).'),
    readOnly: z.boolean().optional().describe('Restrict sub-agent to read-only inspection and scrolling.'),
    maxSteps: z.number().int().min(1).max(30).optional().describe('Maximum tool actions (default 12).'),
    timeoutMs: z.number().int().min(10_000).max(300_000).optional().describe('Total task deadline in ms (default 90000).'),
    returnImages: z.boolean().optional().describe('Return final screenshot as MCP image block (default true).'),
  },
}, async ({
  goal,
  targetApp,
  targetWindowId,
  displayId,
  background = false,
  fidelity = 'auto',
  readOnly = false,
  maxSteps = 12,
  timeoutMs = 90_000,
  returnImages = true,
}, extra) => {
  const trace = await createDesktopTrace(config.traceRoot);
  await trace.record('task_started', {
    goal,
    targetApp,
    targetWindowId,
    displayId,
    background,
    fidelity,
    readOnly,
    maxSteps,
    model: config.route,
  });

  try {
    const authToken = await resolveGatewayAuthToken(config, process.env, extra?.signal);
    const result = await runDesktopAgentTask({
      helper,
      config,
      authToken,
      trace,
      goal,
      targetApp,
      targetWindowId,
      displayId,
      background,
      fidelity,
      readOnly,
      maxSteps,
      timeoutMs,
      signal: extra?.signal,
    });

    const images = [];
    if (returnImages && result.screenshots?.length > 0) {
      const lastShot = result.screenshots[result.screenshots.length - 1];
      const bytes = await readFile(lastShot.path).catch(() => null);
      if (bytes) {
        images.push({ base64: bytes.toString('base64'), mimeType: lastShot.mimeType || 'image/png' });
      }
    }

    if (result.error) {
      return {
        isError: true,
        structuredContent: result,
        content: [
          { type: 'text', text: JSON.stringify(result) },
          ...images.map(img => ({ type: 'image', mimeType: img.mimeType, data: img.base64 })),
        ],
      };
    }

    return okResult(result, images);
  } catch (err) {
    await trace.record('task_failed', { code: err.code, message: err.message });
    return errResult(err.code || 'DESKTOP_TASK_FAILED', err.message, { traceId: trace.id });
  }
});

// 5. desktop_trace: 只读核对轨迹与截图路径
server.registerTool('desktop_trace', {
  title: 'Desktop Trace',
  description: 'Read sanitized desktop automation trace events by traceId.',
  inputSchema: {
    traceId: z.string().min(8).max(80),
    limit: z.number().int().min(1).max(500).optional(),
  },
}, async ({ traceId, limit = 100 }) => {
  try {
    const data = await readDesktopTrace(config.traceRoot, traceId, limit);
    return okResult(data);
  } catch (err) {
    return errResult('TRACE_READ_FAILED', err.message);
  }
});

const shutdown = async () => {
  await helper.close().catch(() => {});
};
process.once('SIGINT', () => { void shutdown().finally(() => process.exit(0)); });
process.once('SIGTERM', () => { void shutdown().finally(() => process.exit(0)); });
process.once('beforeExit', () => { void shutdown(); });

const transport = new StdioServerTransport();
await server.connect(transport);
