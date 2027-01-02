import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { runDesktopAgentTask } from './agent-loop.mjs';
import { boundsToNormalizedBox } from './tools-schema.mjs';
import { HelperClient } from './helper-client.mjs';
import {
  MACOS_AX_DEPTH,
  getDesktopPlatformCapabilities,
  loadComputerConfig,
  resolveGatewayAuthToken,
  resolveHelperCommand,
} from './platform.mjs';
import { destroySharedMessageAgents } from './vlm-client.mjs';
import { buildDefaultGcTargets, pruneExpiredArtifacts, rotateJsonlIfOversized } from '../shared/artifact-gc.mjs';
import { withCrossProcessLease } from '../shared/cross-process-lease.mjs';
import {
  isGatewayUnavailableError,
  L2_GATEWAY_FALLBACK_RECOVERY,
  resolveTaskModelProfile,
} from '../shared/gateway-auth.mjs';
import { normalizeTaskCommandInput } from '../shared/input-router.mjs';
import { extractTraceContextFromMeta } from '../shared/trace-engine.mjs';
import {
  BACKGROUND_AX_ACTION_NAMES,
  BACKGROUND_FOREGROUND_REQUIRED_CODE,
  checkFocusScope,
  checkSensitiveWindow,
  checkWindowGuard,
  computeDesktopActionFingerprint,
  desktopGoalNeedsVerification,
  evaluateDesktopPolicyGate,
  HUMAN_TAKEOVER_RECOVERY,
  isAppRestrictionEnabled,
  markDesktopOperationDispatching,
  matchesAppName,
  normalizedToLogical,
  reserveDesktopOperation,
  sanitizeActionForTrace,
  upsertDesktopOperation,
} from './safety-guard.mjs';
import {
  appendDesktopTraceIndex,
  configureDesktopTraceMeta,
  createDesktopTrace,
  listDesktopTraces,
  readDesktopTrace,
} from './trace.mjs';

const config = await loadComputerConfig(process.env);
const helperSpec = resolveHelperCommand(config, process.env);
const helper = new HelperClient(helperSpec);
const activeTraceStorage = new AsyncLocalStorage();
helper.onDiagnostic(ev => {
  const activeTrace = activeTraceStorage.getStore();
  if (!activeTrace) return;
  void activeTrace.record(ev.kind || 'helper_rpc_error', ev).catch(() => {});
});

const serverDir = path.dirname(fileURLToPath(import.meta.url));
const mcpVersion = JSON.parse(await readFile(path.join(serverDir, 'mcp.json'), 'utf8')).version;
if (!mcpVersion) throw new Error('Missing version in mcp/computer_use/mcp.json.');
configureDesktopTraceMeta({
  component: 'aap_computer_use',
  componentVersion: mcpVersion,
});

// 定期滚动清理过期截图、成品录屏、帧目录与超期 Trace 明细（仅管理本组件目录，不越权轮转 hub/index.jsonl）
const stateRoot = config.stateDir || path.dirname(config.screenshotRoot);
const runDesktopGc = () => Promise.all([
  pruneExpiredArtifacts({
    targets: buildDefaultGcTargets({ computerRoot: stateRoot }),
  }),
  rotateJsonlIfOversized(path.join(config.traceRoot, 'index.jsonl'), { maxBytes: 10 * 1024 * 1024, keepLines: 5000 }),
]).catch(() => {});
void runDesktopGc();
const desktopGcTimer = setInterval(() => { void runDesktopGc(); }, 6 * 3600 * 1000);
desktopGcTimer.unref?.();

// 跨进程桌面独占互斥锁（OS 级文件锁 + 死 PID/宿主机重启自动回收）：
// 彻底防止 Claude / Codex / T3 等多宿主并发抢夺物理焦点、鼠标与系统剪贴板
async function withDesktopExclusiveLease(label, { signal, waitTimeoutMs = 30_000, lockKey = 'physical' } = {}, fn) {
  try {
    return await withCrossProcessLease({
      scope: 'desktop',
      key: lockKey,
      purpose: label,
      ttlMs: 90_000,
      waitTimeoutMs,
      signal,
    }, () => fn());
  } catch (err) {
    if (err?.code === 'RESOURCE_LEASE_BUSY') {
      const busy = new Error(`Another desktop automation task holds ${lockKey} lease (${label}): ${err.message}`);
      busy.code = 'DESKTOP_BUSY';
      throw busy;
    }
    throw err;
  }
}

const server = new McpServer({
  name: 'aap_computer_use',
  version: mcpVersion,
  title: 'AAP Computer Use',
});

const regionSchema = z.object({
  x: z.number().min(0).max(1000),
  y: z.number().min(0).max(1000),
  width: z.number().min(1).max(1000),
  height: z.number().min(1).max(1000),
});

const annotationItemSchema = z.object({
  elementId: z.string().max(32).optional().describe('Accessibility elementId (e.g. "e5") to highlight.'),
  box: regionSchema.optional().describe('Normalized 0-1000 bounding box to highlight.'),
  label: z.string().min(1).max(120).describe('Short descriptive label for this annotation.'),
  severity: z.enum(['bug', 'warning', 'ok', 'info']).optional().describe('Badge color theme (default bug).'),
});

const recordVideoSchema = z.union([
  z.boolean(),
  z.object({
    enabled: z.boolean().optional(),
    mode: z.enum(['auto', 'manual']).optional().describe('auto: record entire task; manual: model controls start/stop via recording tool.'),
    maxDurationMs: z.number().int().min(5000).max(300000).optional(),
    dir: z.string().max(500).optional().describe('Absolute output directory for recordings.'),
    format: z.enum(['auto', 'mp4', 'webm', 'html']).optional(),
    speed: z.union([z.literal('auto'), z.number().min(0.25).max(8)]).optional().describe('Uniform playback speed multiplier ("auto" or 0.25..8).'),
    trimIdle: z.boolean().optional().describe('Smoothly compress long LLM-thinking pauses while keeping boundary buffers and intermediate process checkpoints (default true).'),
    maxIdleGapMs: z.number().int().refine(v => v === 0 || (v >= 300 && v <= 15_000), '0 or 300..15000').optional().describe('Target compressed duration in ms for each long thinking/idle stretch when trimIdle is enabled (default 1500; 0 disables compression).'),
    showCursor: z.boolean().optional().describe('Show synchronized virtual cursor & click ring (default true).'),
    showActionHud: z.boolean().optional().describe('Show current action / key HUD pill (default true).'),
    region: regionSchema.optional().describe('Optional 0-1000 normalized sub-region to record.'),
    maxDimension: z.number().int().min(480).max(1920).optional(),
  }),
]);

const voiceInputSchema = z.object({
  transcript: z.string().trim().min(1).max(2000).optional(),
  chunks: z.array(z.union([z.string(), z.object({ text: z.string() })])).min(1).max(64).optional(),
  audioPath: z.string().trim().min(1).max(512).optional(),
  audioBase64: z.string().min(1).max(8_000_000).optional(),
  mimeType: z.string().trim().min(1).max(64).optional(),
  language: z.string().trim().min(1).max(24).optional(),
  sttUrl: z.string().trim().min(1).max(512).optional(),
  sttModel: z.string().trim().min(1).max(120).optional(),
  sttApiKey: z.string().trim().min(1).max(256).optional(),
  sttCommand: z.string().trim().min(1).max(256).optional(),
  sttArgs: z.array(z.string().max(128)).max(16).optional(),
}).strict().optional().describe('Optional real-time voice input converted back into text before execution (text goal stays default).');

function okResult(payload, images = []) {
  const content = [{ type: 'text', text: JSON.stringify(payload) }];
  for (const img of images) {
    if (img?.base64) {
      content.push({ type: 'image', mimeType: img.mimeType || 'image/png', data: img.base64 });
    }
  }
  return { content, structuredContent: payload };
}

function defaultDesktopRecovery(code) {
  const humanCodes = new Set([
    'SENSITIVE_WINDOW_BLOCKED',
    'FOREGROUND_LOCKED_BY_ELEVATED_WINDOW',
    'PERMISSION_DENIED',
    'DESKTOP_UNAVAILABLE',
    'HUMAN_TAKEOVER_DETECTED',
    'BLOCKED_HUMAN_TAKEOVER',
  ]);
  if (code === 'HUMAN_TAKEOVER_DETECTED' || code === 'BLOCKED_HUMAN_TAKEOVER') {
    return { ...HUMAN_TAKEOVER_RECOVERY };
  }
  if (humanCodes.has(code)) {
    return {
      mode: 'human',
      action: 'Unlock the desktop, dismiss sensitive/elevated windows, or grant OS accessibility/screen-recording permission before retrying.',
    };
  }
  if (code === 'DESKTOP_BUSY') {
    return {
      mode: 'agent',
      action: 'Wait briefly for the active desktop task to finish and retry.',
    };
  }
  if (code === BACKGROUND_FOREGROUND_REQUIRED_CODE) {
    return {
      mode: 'agent',
      action: 'In strict background mode only existing-window Accessibility elementId actions are allowed; rerun desktop_task with background:false for explicit foreground actions.',
    };
  }
  if (code === 'FOREGROUND_FOCUS_MISMATCH') {
    return {
      mode: 'agent',
      action: 'The foreground focus changed before input dispatch and no event was posted. Inspect desktop_windows or focus_app the intended window, then retry with updated parameters.',
    };
  }
  if (code === 'A11Y_TARGET_STALE') {
    return {
      mode: 'agent',
      action: 'Call desktop_inspect or observe again to obtain a fresh accessibility generation, then retry the element action.',
    };
  }
  return {
    mode: 'agent',
    action: 'Inspect desktop_windows or desktop_trace to verify target window state and retry with updated parameters.',
  };
}

function errResult(code, message, extra = {}) {
  const recovery = extra.recovery ?? defaultDesktopRecovery(code);
  const payload = { error: { code, message, recovery }, ...extra, recovery };
  return {
    isError: true,
    structuredContent: payload,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

const DEFAULT_FALLBACK_BOUNDS = { x: 0, y: 0, width: 1280, height: 720 };
const BYPASS_FOCUS_GUARD_ACTIONS = new Set([
  'focus_app', 'open_app', 'show_desktop', 'wait', 'wait_for_settle', 'wait_for_visual',
  'ax_press', 'ax_set_value', 'ax_expand', 'ax_collapse', 'ax_toggle', 'ax_select',
  'clipboard_read', 'clipboard_write',
  'move_window', 'resize_window', 'minimize_window', 'maximize_window', 'restore_window', 'close_window',
]);
const WINDOW_MANAGE_ACTIONS = new Set([
  'move_window', 'resize_window', 'minimize_window', 'maximize_window', 'restore_window', 'close_window',
]);
const VISUAL_WAIT_ACTIONS = new Set(['wait_for_settle', 'wait_for_visual']);
const CLIPBOARD_ACTIONS = new Set(['clipboard_read', 'clipboard_write']);
const BACKGROUND_AX_ACTIONS = new Set(BACKGROUND_AX_ACTION_NAMES);
const REBINDABLE_WINDOW_ERR_CODES = new Set(['WINDOW_NOT_FOUND', 'NO_TARGET_WINDOW', 'A11Y_WINDOW_NOT_FOUND']);
// Actions that post physical mouse/keyboard CGEvent input; the helper rechecks foreground focus
// immediately before the first event and aborts with FOREGROUND_FOCUS_MISMATCH when it differs.
const CG_EVENT_INPUT_ACTIONS = new Set([
  'move', 'click', 'double_click', 'right_click', 'drag', 'drag_path',
  'mouse_down', 'mouse_up', 'mouse_move_relative', 'scroll',
  'key_press', 'key_down', 'key_up', 'key_hold', 'hotkey', 'type_text',
]);
const HELPER_PRE_DISPATCH_REJECT_CODES = new Set(['FOREGROUND_FOCUS_MISMATCH', 'A11Y_TARGET_STALE']);
function resolveExpectedFocusWindowId(winSnap, step) {
  if (step && step.windowId !== undefined && step.windowId !== null) return step.windowId;
  if (winSnap?.focusedWindowId !== undefined && winSnap?.focusedWindowId !== null) return winSnap.focusedWindowId;
  return undefined;
}

function checkPlatformCapability(platform, capKey, featureDesc) {
  const info = getDesktopPlatformCapabilities(platform || process.platform);
  if (!info.capabilities?.[capKey]) {
    return {
      ok: false,
      code: 'CAPABILITY_UNSUPPORTED',
      message: `${featureDesc} is not supported on platform "${info.platform}" (capability "${capKey}" is unavailable).`,
    };
  }
  return { ok: true, info };
}

function resolveActionRequiredCapability(action) {
  if (WINDOW_MANAGE_ACTIONS.has(action)) return { capKey: 'windowManage', label: `Action "${action}"` };
  if (VISUAL_WAIT_ACTIONS.has(action)) return { capKey: 'visualWait', label: `Action "${action}"` };
  if (CLIPBOARD_ACTIONS.has(action)) return { capKey: 'clipboard', label: `Action "${action}"` };
  if (BACKGROUND_AX_ACTIONS.has(action)) return { capKey: 'backgroundAx', label: `Action "${action}"` };
  return null;
}

function findMatchingWindow(windows, { windowId, targetApp } = {}) {
  const list = Array.isArray(windows) ? windows : [];
  if (windowId !== undefined && windowId !== null) {
    const byId = list.find(w => w.windowId === windowId);
    if (byId) return byId;
  }
  if (targetApp) {
    const exact = list.find(w => String(w.appName || '').trim().toLowerCase() === String(targetApp).trim().toLowerCase());
    if (exact) return exact;
    const matched = list.find(w => matchesAppName(w.appName, targetApp));
    if (matched) return matched;
  }
  return null;
}

/**
 * 统一归一化坐标参考边界解析：
 * windowId ?? targetWindowId → targetApp → displayId → focused → mainDisplay → DEFAULT_FALLBACK_BOUNDS。
 */
function resolveNormalizedBounds(winSnap, { windowId, targetWindowId, targetApp, displayId } = {}) {
  const windows = winSnap?.windows ?? [];
  const displays = winSnap?.displays ?? [];
  const preferredWinId = windowId ?? targetWindowId;
  const byId = preferredWinId !== undefined && preferredWinId !== null
    ? windows.find(w => w.windowId === preferredWinId)
    : null;
  const byApp = !byId && targetApp
    ? findMatchingWindow(windows, { targetApp })
    : null;
  const byDisplay = !byId && !byApp && displayId !== undefined && displayId !== null
    ? displays.find(d => d.id === displayId)
    : null;
  const focusedWin = !byId && !byApp && !byDisplay
    ? (windows.find(w => w.focused)
      ?? (winSnap?.focusedWindowId !== undefined ? windows.find(w => w.windowId === winSnap.focusedWindowId) : null))
    : null;
  const mainDisp = displays.find(d => d.isMain) ?? displays[0];
  return byId?.bounds ?? byApp?.bounds ?? byDisplay?.bounds ?? focusedWin?.bounds ?? mainDisp?.bounds ?? DEFAULT_FALLBACK_BOUNDS;
}

/**
 * 统一策略门禁 + 操作账本预留（不提前置 dispatching，待拿锁并通过护栏后再推进 dispatching）。
 */
async function runDesktopPolicyAndLedgerGate({
  tool,
  trace,
  traceCtx,
  startedAt,
  text,
  target,
  goal,
  steps,
  action,
  targetApp,
  operationId,
  approvalId,
  markTraceIndexed = false,
}) {
  const policy = evaluateDesktopPolicyGate({
    text,
    target,
    goal,
    steps,
    operationId,
    approvalId,
  });
  if (!policy.allowed) {
    const elapsedMs = Math.round(performance.now() - startedAt);
    const errCode = policy.approvalRequired ? 'APPROVAL_REQUIRED' : (policy.code || 'APPROVAL_FAILED');
    await trace.record('policy_gate', {
      blocked: true,
      decision: policy.approvalRequired ? 'require_approval' : 'deny',
      code: errCode,
      operationId: policy.operationId,
      approvalId: policy.approvalId,
      elapsedMs,
    }).catch(() => {});
    await appendDesktopTraceIndex(config.traceRoot, {
      traceId: trace.id,
      ...traceCtx,
      tool,
      ...(action ? { action } : {}),
      ok: false,
      status: policy.approvalRequired ? 'blocked' : 'failed',
      ...(tool === 'desktop_task' ? { stopReason: policy.approvalRequired ? 'approval_required' : 'policy_denied' } : {}),
      ...(goal ? { goal: goal.slice(0, 120) } : {}),
      elapsedMs,
      ...(policy.operationId ? { operationId: policy.operationId } : {}),
      ...(targetApp ? { targetApp } : {}),
      errorCode: errCode,
      errorSummary: String(policy.message || `Policy gate blocked ${tool}`).slice(0, 180),
    }).catch(() => {});
    if (markTraceIndexed) trace.markIndexed?.();
    return {
      ok: false,
      response: policy.approvalRequired
        ? okResult({ status: 'approval_required', traceId: trace.id, ...policy })
        : errResult(policy.code || 'APPROVAL_FAILED', policy.message, { traceId: trace.id, operationId: policy.operationId }),
    };
  }

  let bindingHash = '';
  if (operationId) {
    bindingHash = computeDesktopActionFingerprint({ target, text, steps, goal });
    const reserved = reserveDesktopOperation({
      operationId,
      target,
      bindingHash,
      traceId: trace.id,
      markDispatching: false,
    });
    if (!reserved.ok) {
      const elapsedMs = Math.round(performance.now() - startedAt);
      await trace.record('operation_blocked', { operationId, code: reserved.code, elapsedMs }).catch(() => {});
      await appendDesktopTraceIndex(config.traceRoot, {
        traceId: trace.id,
        ...traceCtx,
        tool,
        ...(action ? { action } : {}),
        ok: false,
        ...(goal ? { goal: goal.slice(0, 120) } : {}),
        elapsedMs,
        operationId,
        ...(targetApp ? { targetApp } : {}),
        errorCode: reserved.code,
        errorSummary: `Operation ${operationId} blocked (${reserved.code}).`,
      }).catch(() => {});
      if (markTraceIndexed) trace.markIndexed?.();
      return {
        ok: false,
        response: errResult(reserved.code, `Operation ${operationId} blocked (${reserved.code}).`, {
          traceId: trace.id,
          operation: reserved.operation,
        }),
      };
    }
  }
  return { ok: true, bindingHash, requireVerification: Boolean(policy.approvalId || policy.relaxedPolicyBypass) };
}

// 1. desktop_windows: 纯只读列出显示器、窗口、前景应用与系统权限状态（可选一键唤起系统授权页）
server.registerTool('desktop_windows', {
  title: 'Desktop Windows & Permissions',
  description: 'Check accessibility and screen-recording permissions, displays, windows, focus and pointer. On macOS, promptPermissions=true requests the next missing permission. Omit it for a read-only recheck.',
  inputSchema: {
    appFilter: z.string().max(120).optional().describe('Optional case-insensitive substring filter on appName or window title.'),
    promptPermissions: z.boolean().optional().describe('Explicitly request the next missing macOS permission and open its privacy pane. Accessibility comes first when both are missing. The user grants permission in macOS.'),
  },
}, async ({ appFilter, promptPermissions = false }, extra) => {
  const started = performance.now();
  const traceCtx = extractTraceContextFromMeta(extra?._meta);
  const trace = await createDesktopTrace(config.traceRoot, { tool: 'desktop_windows', ...traceCtx });
  return await activeTraceStorage.run(trace, async () => {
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
    const elapsedMs = Math.round(performance.now() - started);
    await trace.record('desktop_windows', {
      appFilter, windowCount: windows.length, focusedApp: list.focusedApp, elapsedMs,
      promptPermissions,
      accessibilityTrusted: health.accessibilityTrusted,
      screenRecordingGranted: health.screenRecordingGranted,
    });
    await appendDesktopTraceIndex(config.traceRoot, {
      traceId: trace.id,
      ...traceCtx,
      tool: 'desktop_windows',
      ok: true,
      elapsedMs,
      windowCount: windows.length,
      focusedApp: list.focusedApp,
    }).catch(() => {});
    return okResult({
      traceId: trace.id,
      platform: list.platform,
      platformCapabilities: getDesktopPlatformCapabilities(list.platform || process.platform),
      permissions: health,
      focusedApp: list.focusedApp,
      focusedWindowId: list.focusedWindowId,
      cursor: list.cursor,
      displays: list.displays,
      windowCount: windows.length,
      windows,
    });
  } catch (err) {
    const elapsedMs = Math.round(performance.now() - started);
    await trace.record('desktop_windows_error', { code: err.code, message: err.message, elapsedMs }).catch(() => {});
    await appendDesktopTraceIndex(config.traceRoot, {
      traceId: trace.id,
      ...traceCtx,
      tool: 'desktop_windows',
      ok: false,
      elapsedMs,
      errorCode: err.code || 'DESKTOP_WINDOWS_FAILED',
      errorSummary: String(err.message || err).slice(0, 180),
    }).catch(() => {});
    return errResult(err.code || 'DESKTOP_WINDOWS_FAILED', err.message, { traceId: trace.id });
  }
  });
});

// 2. desktop_inspect: 单次只读截屏 + 可选无障碍控件树 + ROI 区域裁剪 + 缺陷标注
server.registerTool('desktop_inspect', {
  title: 'Desktop Inspect',
  description: 'Read-only capture of full screen or a specific window (optionally cropped to a normalized 0-1000 region or annotated with numbered bug/ok markers) plus optional accessibility element tree.',
  inputSchema: {
    mode: z.enum(['full', 'window']).optional().describe('Capture full display or a single window. Defaults to full unless windowId/targetApp is provided.'),
    displayId: z.number().int().optional(),
    windowId: z.number().int().optional(),
    targetApp: z.string().max(120).optional().describe('Find the frontmost matching window for this app name.'),
    includeAccessibility: z.boolean().optional().describe('Include interactive accessibility tree elements. Defaults to true.'),
    includeScreenshot: z.boolean().optional().describe('Capture display/window screenshot (default true). Set false with includeAccessibility=true for ultra-fast AX-only inspect without image capture.'),
    includeOcr: z.boolean().optional().describe('Run native OS OCR on the captured image and return clickable text anchors (t1..tN).'),
    maxDimension: z.number().int().min(320).max(3840).optional().describe('Resize longest edge to at most this many pixels (default 1280).'),
    format: z.enum(['png', 'jpeg']).optional().describe('Image format (default png).'),
    region: regionSchema.optional().describe('Optional 0-1000 normalized sub-region crop.'),
    annotations: z.array(annotationItemSchema).max(20).optional().describe('Optional numbered UI acceptance annotations to draw onto the screenshot.'),
    returnImage: z.boolean().optional().describe('Include captured image as MCP image content block. Defaults to true.'),
  },
}, async ({
  mode,
  displayId,
  windowId,
  targetApp,
  includeAccessibility = true,
  includeScreenshot = true,
  includeOcr = false,
  maxDimension = 1280,
  format = 'png',
  region,
  annotations,
  returnImage = true,
}, extra) => {
  const started = performance.now();
  const traceCtx = extractTraceContextFromMeta(extra?._meta);
  const trace = await createDesktopTrace(config.traceRoot, { tool: 'desktop_inspect', ...traceCtx, ...(targetApp ? { targetApp } : {}) });
  return await activeTraceStorage.run(trace, async () => {
  try {
    const list = await helper.call('list_windows');
    const platform = list.platform || process.platform;
    if (Array.isArray(annotations) && annotations.length > 0) {
      const capCheck = checkPlatformCapability(platform, 'imageAnnotations', 'desktop_inspect(annotations)');
      if (!capCheck.ok) {
        const elapsedMs = Math.round(performance.now() - started);
        await trace.record('inspect_error', { code: capCheck.code, message: capCheck.message, elapsedMs }).catch(() => {});
        await appendDesktopTraceIndex(config.traceRoot, {
          traceId: trace.id,
          ...traceCtx,
          tool: 'desktop_inspect',
          ok: false,
          elapsedMs,
          ...(targetApp ? { targetApp } : {}),
          errorCode: capCheck.code,
          errorSummary: capCheck.message.slice(0, 180),
        }).catch(() => {});
        return errResult(capCheck.code, capCheck.message, { traceId: trace.id });
      }
    }
    if (includeOcr) {
      const capCheck = checkPlatformCapability(platform, 'nativeOcr', 'desktop_inspect(includeOcr)');
      if (!capCheck.ok) {
        const elapsedMs = Math.round(performance.now() - started);
        await trace.record('inspect_error', { code: capCheck.code, message: capCheck.message, elapsedMs }).catch(() => {});
        await appendDesktopTraceIndex(config.traceRoot, {
          traceId: trace.id,
          ...traceCtx,
          tool: 'desktop_inspect',
          ok: false,
          elapsedMs,
          ...(targetApp ? { targetApp } : {}),
          errorCode: capCheck.code,
          errorSummary: capCheck.message.slice(0, 180),
        }).catch(() => {});
        return errResult(capCheck.code, capCheck.message, { traceId: trace.id });
      }
    }
    let currentList = list;
    let resolvedWindowId = windowId;
    let windowReboundFrom;
    if (resolvedWindowId !== undefined && targetApp && !currentList.windows?.some(w => w.windowId === resolvedWindowId)) {
      const rebound = findMatchingWindow(currentList.windows, { targetApp });
      if (rebound && rebound.windowId !== resolvedWindowId) {
        windowReboundFrom = resolvedWindowId;
        resolvedWindowId = rebound.windowId;
        await trace.record('window_rebound', {
          tool: 'desktop_inspect',
          fromWindowId: windowReboundFrom,
          toWindowId: resolvedWindowId,
          targetApp,
          phase: 'preflight',
        }).catch(() => {});
      }
    }
    if (resolvedWindowId === undefined && targetApp) {
      const match = findMatchingWindow(currentList.windows, { targetApp });
      if (!match) {
        const elapsedMs = Math.round(performance.now() - started);
        await trace.record('desktop_inspect_error', { code: 'WINDOW_NOT_FOUND', targetApp, elapsedMs }).catch(() => {});
        await appendDesktopTraceIndex(config.traceRoot, {
          traceId: trace.id,
          ...traceCtx,
          tool: 'desktop_inspect',
          ok: false,
          elapsedMs,
          errorCode: 'WINDOW_NOT_FOUND',
          errorSummary: `No visible window found for app "${targetApp}".`,
        }).catch(() => {});
        return errResult('WINDOW_NOT_FOUND', `No visible window found for app "${targetApp}".`, { traceId: trace.id });
      }
      resolvedWindowId = match.windowId;
    }

    const tryRebindInspectWindow = async (err, phase) => {
      if (!targetApp || !REBINDABLE_WINDOW_ERR_CODES.has(err?.code)) return false;
      const freshList = await helper.call('list_windows').catch(() => null);
      if (!freshList?.windows) return false;
      const rebound = findMatchingWindow(freshList.windows, { targetApp });
      if (!rebound || rebound.windowId === resolvedWindowId) return false;
      const prevId = resolvedWindowId;
      currentList = freshList;
      resolvedWindowId = rebound.windowId;
      windowReboundFrom = windowReboundFrom ?? prevId;
      await trace.record('window_rebound', {
        tool: 'desktop_inspect',
        fromWindowId: prevId,
        toWindowId: resolvedWindowId,
        targetApp,
        phase,
        errorCode: err.code,
      }).catch(() => {});
      return true;
    };

    const effectiveMode = mode ?? (resolvedWindowId !== undefined ? 'window' : 'full');
    const needA11yBeforeCap = includeAccessibility || Boolean(annotations?.some(a => a.elementId));
    let accessibility = null;
    if (needA11yBeforeCap) {
      const callA11y = () => helper.call('accessibility_tree', {
        ...(resolvedWindowId !== undefined ? { windowId: resolvedWindowId } : {}),
        maxDepth: platform === 'darwin' ? MACOS_AX_DEPTH : 8,
        maxNodes: 150,
      });
      try {
        accessibility = await callA11y();
      } catch (axErr) {
        if (await tryRebindInspectWindow(axErr, 'accessibility_tree')) {
          try {
            accessibility = await callA11y();
          } catch (retryErr) {
            if (platform === 'darwin' && REBINDABLE_WINDOW_ERR_CODES.has(retryErr.code)) throw retryErr;
            accessibility = { error: retryErr.message };
          }
        } else {
          if (platform === 'darwin' && axErr.code === 'WINDOW_NOT_FOUND') throw axErr;
          accessibility = { error: axErr.message };
        }
      }
    }

    let resolvedAnnotations;
    if (Array.isArray(annotations) && annotations.length > 0) {
      const baseRefBounds = accessibility?.windowBounds
        ?? resolveNormalizedBounds(currentList, { windowId: resolvedWindowId, targetApp, displayId });
      const refBounds = region
        ? {
            x: baseRefBounds.x + (region.x / 1000) * baseRefBounds.width,
            y: baseRefBounds.y + (region.y / 1000) * baseRefBounds.height,
            width: Math.max(1, (region.width / 1000) * baseRefBounds.width),
            height: Math.max(1, (region.height / 1000) * baseRefBounds.height),
          }
        : baseRefBounds;
      resolvedAnnotations = annotations.map(item => {
        if (item.box) {
          return { box: item.box, label: item.label, severity: item.severity || 'bug' };
        }
        const el = accessibility?.elements?.find(e => e.id === item.elementId);
        if (!el?.bounds) {
          throw new Error(`Annotation target "${item.elementId}" not found in accessibility tree.`);
        }
        return { box: boundsToNormalizedBox(el.bounds, refBounds, { minSize: 8 }), label: item.label, severity: item.severity || 'bug' };
      });
    }

    const needsCapture = includeScreenshot || includeOcr || Boolean(resolvedAnnotations?.length);
    let cap = null;
    if (needsCapture) {
      const outPath = path.join(config.screenshotRoot, `${trace.id}-inspect.${format}`);
      const callCapture = () => helper.call('capture', {
        mode: effectiveMode,
        ...(displayId !== undefined ? { displayId } : {}),
        ...(effectiveMode === 'window' ? { windowId: resolvedWindowId } : {}),
        maxDimension,
        format,
        outputPath: outPath,
        includeBase64: returnImage,
        includeOcr,
        ...(region ? { region } : {}),
        ...(resolvedAnnotations ? { annotations: resolvedAnnotations } : {}),
      });
      try {
        cap = await callCapture();
      } catch (capErr) {
        if (effectiveMode === 'window' && await tryRebindInspectWindow(capErr, 'capture')) {
          cap = await callCapture();
        } else {
          throw capErr;
        }
      }
    }

    const elapsedMs = Math.round(performance.now() - started);
    await trace.record('inspect', {
      mode: cap ? effectiveMode : 'ax_only',
      windowId: resolvedWindowId,
      ...(windowReboundFrom !== undefined ? { windowReboundFrom } : {}),
      ...(cap?.path ? { screenshotPath: cap.path } : {}),
      includeScreenshot: needsCapture,
      elementCount: accessibility?.elements?.length ?? 0,
      hasRegion: Boolean(region),
      annotationCount: resolvedAnnotations?.length ?? 0,
      elapsedMs,
    });
    const resolvedAppName = (resolvedWindowId !== undefined
      ? currentList.windows.find(w => w.windowId === resolvedWindowId)?.appName
      : undefined) || targetApp || currentList.focusedApp;
    await appendDesktopTraceIndex(config.traceRoot, {
      traceId: trace.id,
      ...traceCtx,
      tool: 'desktop_inspect',
      ok: true,
      elapsedMs,
      mode: cap ? effectiveMode : 'ax_only',
      ...(targetApp ? { targetApp } : {}),
      ...(resolvedAppName ? { focusedApp: resolvedAppName } : {}),
      windowId: resolvedWindowId,
      ...(cap?.path ? { screenshotPath: cap.path } : {}),
    }).catch(() => {});

    const payload = {
      traceId: trace.id,
      mode: cap ? cap.mode : 'ax_only',
      focusedApp: list.focusedApp,
      windowId: resolvedWindowId,
      ...(cap ? {
        screenshot: {
          path: cap.path,
          mimeType: cap.mimeType,
          imageWidth: cap.imageWidth,
          imageHeight: cap.imageHeight,
          logicalBounds: cap.logicalBounds,
          scaleX: cap.scaleX,
          scaleY: cap.scaleY,
          ...(resolvedAnnotations ? { annotationCount: resolvedAnnotations.length } : {}),
        },
      } : { screenshotSkipped: true }),
      ...(includeAccessibility ? { accessibility } : {}),
      ...(Array.isArray(cap?.ocrElements) ? { ocrElements: cap.ocrElements } : {}),
    };

    return okResult(payload, returnImage && cap?.base64 ? [{ base64: cap.base64, mimeType: cap.mimeType }] : []);
  } catch (err) {
    const elapsedMs = Math.round(performance.now() - started);
    await trace.record('inspect_error', { code: err.code, message: err.message, elapsedMs }).catch(() => {});
    await appendDesktopTraceIndex(config.traceRoot, {
      traceId: trace.id,
      ...traceCtx,
      tool: 'desktop_inspect',
      ok: false,
      elapsedMs,
      targetApp,
      errorCode: err.code || 'DESKTOP_INSPECT_FAILED',
      errorSummary: String(err.message || err).slice(0, 180),
    }).catch(() => {});
    return errResult(err.code || 'DESKTOP_INSPECT_FAILED', err.message, { traceId: trace.id });
  }
  });
});

// 3. desktop_act: 确定性原子动作（无子模型；支持 ax_press / ax_set_value / ax_expand / ax_collapse / ax_toggle / ax_select、剪贴板与窗口管理）
server.registerTool('desktop_act', {
  title: 'Desktop Atomic Action',
  description: 'Execute a single deterministic mouse, keyboard, scroll, clipboard, window-management, app-focus, or background Accessibility semantic (ax_press/ax_set_value/ax_expand/ax_collapse/ax_toggle/ax_select) action with window focus and sensitive-prompt guards. Physical input rechecks foreground focus immediately before dispatch and aborts with FOREGROUND_FOCUS_MISMATCH when it differs.',
  inputSchema: {
    action: z.enum([
      'move', 'click', 'double_click', 'right_click', 'drag', 'drag_path',
      'mouse_down', 'mouse_up', 'mouse_move_relative', 'scroll',
      'key_press', 'key_down', 'key_up', 'key_hold', 'hotkey', 'type_text',
      'clipboard_read', 'clipboard_write',
      'focus_app', 'open_app', 'show_desktop',
      'move_window', 'resize_window', 'minimize_window', 'maximize_window', 'restore_window', 'close_window',
      'ax_press', 'ax_set_value', 'ax_expand', 'ax_collapse', 'ax_toggle', 'ax_select',
      'wait', 'wait_for_settle', 'wait_for_visual',
    ]),
    coordinateSpace: z.enum(['logical', 'normalized']).optional().describe('Whether x/y/points are screen logical coordinates (default) or 0-1000 normalized within targetBounds/main display.'),
    x: z.number().optional(),
    y: z.number().optional(),
    endX: z.number().optional(),
    endY: z.number().optional(),
    dx: z.number().int().optional().describe('Relative horizontal pixel delta for mouse_move_relative.'),
    dy: z.number().int().optional().describe('Relative vertical pixel delta for mouse_move_relative.'),
    points: z.array(z.object({ x: z.number(), y: z.number() })).min(2).max(64).optional().describe('Ordered points for drag_path continuous drawing.'),
    width: z.number().optional().describe('Logical width for resize_window.'),
    height: z.number().optional().describe('Logical height for resize_window.'),
    button: z.enum(['left', 'right', 'middle']).optional(),
    deltaX: z.number().int().optional(),
    deltaY: z.number().int().optional(),
    text: z.string().max(4000).optional(),
    key: z.string().max(40).optional(),
    keys: z.array(z.string().max(40)).max(6).optional(),
    useScanCode: z.boolean().optional().describe('Send hardware scan code (Windows) for games/DirectX apps.'),
    mode: z.enum(['change', 'settle']).optional().describe('Mode for wait_for_visual.'),
    region: regionSchema.optional().describe('Optional 0-1000 normalized region for wait_for_visual / wait_for_settle.'),
    threshold: z.number().min(0.1).max(100).optional().describe('Pixel diff threshold for wait_for_visual.'),
    displayId: z.number().int().optional(),
    appName: z.string().max(120).optional(),
    elementId: z.string().max(32).optional().describe('Accessibility element ID for background ax_press / ax_set_value / ax_expand / ax_collapse / ax_toggle / ax_select.'),
    generation: z.number().int().optional().describe('Optional accessibility snapshot generation from the latest inspect for AX element actions (stale generations return A11Y_TARGET_STALE).'),
    targetState: z.enum(['on', 'off']).optional().describe('Desired state for ax_toggle ("on" | "off").'),
    windowId: z.number().int().optional().describe('Target windowId for background AX actions or window management.'),
    targetApp: z.string().max(120).optional().describe('Preferred target application name (soft hint by default; pass strictAppScope=true to enforce strict blocking).'),
    targetWindowId: z.number().int().optional().describe('Preferred target windowId (soft hint by default; pass strictAppScope=true to enforce strict blocking).'),
    strictAppScope: z.boolean().optional().describe('When true, strictly fail with TARGET_WINDOW_CHANGED if foreground differs from targetApp/targetWindowId (default false).'),
    refocusIfNeeded: z.boolean().optional().describe('When true and targetApp/targetWindowId lost focus to a non-sensitive window, attempt one focus_app recovery before dispatching input (default false).'),
    durationMs: z.number().int().min(50).max(10_000).optional(),
    operationId: z.string().max(120).optional().describe('Optional stable operation ID recorded in state/aap.db operations ledger.'),
    approvalId: z.string().max(120).optional().describe('Optional HITL approval ticket ID when a safety policy intercepts a high-risk action.'),
  },
}, async (input, extra) => {
  const started = performance.now();
  const traceCtx = extractTraceContextFromMeta(extra?._meta);
  const trace = await createDesktopTrace(config.traceRoot, { tool: 'desktop_act', ...traceCtx, ...(input.targetApp ? { targetApp: input.targetApp } : {}) });
  const { operationId, approvalId } = input;
  let dispatched = false;
  return await activeTraceStorage.run(trace, async () => {
  try {
    const isReadOnlyAct = ['wait', 'wait_for_settle', 'wait_for_visual', 'clipboard_read'].includes(input.action);
    if (!isReadOnlyAct) {
      const gate = await runDesktopPolicyAndLedgerGate({
        tool: 'desktop_act',
        trace,
        traceCtx,
        startedAt: started,
        text: `${input.action} ${input.text ?? ''} ${input.appName ?? ''}`,
        target: input.targetApp || input.appName || input.action,
        action: input.action,
        targetApp: input.targetApp,
        operationId,
        approvalId,
      });
      if (!gate.ok) return gate.response;
    }

    const isClipboardWrite = input.action === 'clipboard_write';
    const isBackgroundAx = BACKGROUND_AX_ACTIONS.has(input.action);
    const axWinId = input.windowId ?? input.targetWindowId;
    const axTargetKey = `ax:${input.targetApp || (axWinId !== undefined ? `win_${axWinId}` : 'default')}`;
    const rpcOpts = VISUAL_WAIT_ACTIONS.has(input.action)
      ? { timeoutMs: Math.max(20_000, (input.durationMs ?? 8_000) + 8_000) }
      : {};

    // 将 list_windows / 敏感窗口检查 / 焦点校验 / 坐标换算与 perform_action 统一收口进排他租约临界区，消除并发 TOCTOU
    const runAtomicInsideLease = async () => {
      let winSnap = await helper.call('list_windows');
      const reqCap = resolveActionRequiredCapability(input.action);
      if (reqCap) {
        const capCheck = checkPlatformCapability(winSnap.platform || process.platform, reqCap.capKey, reqCap.label);
        if (!capCheck.ok) {
          const elapsedMs = Math.round(performance.now() - started);
          await trace.record('atomic_action_error', { code: capCheck.code, message: capCheck.message, effect: 'not_dispatched', elapsedMs }).catch(() => {});
          await appendDesktopTraceIndex(config.traceRoot, {
            traceId: trace.id,
            ...traceCtx,
            tool: 'desktop_act',
            action: input.action,
            ok: false,
            elapsedMs,
            ...(operationId ? { operationId } : {}),
            ...(input.targetApp ? { targetApp: input.targetApp } : {}),
            errorCode: capCheck.code,
            errorSummary: capCheck.message.slice(0, 180),
          }).catch(() => {});
          if (operationId) upsertDesktopOperation({ operationId, target: input.targetApp || input.action, state: 'not_dispatched', effect: 'not_dispatched', traceId: trace.id });
          return { earlyResponse: errResult(capCheck.code, capCheck.message, { traceId: trace.id, effect: 'not_dispatched' }) };
        }
      }

      // 敏感窗口护栏永不 bypass：所有 ax_* / clipboard_* / 窗管 / 物理动作均须先过敏感窗口检查
      const sensitiveCheck = checkSensitiveWindow(winSnap, { targetWindowId: input.windowId ?? input.targetWindowId });
      if (!sensitiveCheck.ok) {
        const elapsedMs = Math.round(performance.now() - started);
        await trace.record('guard_blocked', { code: sensitiveCheck.code, message: sensitiveCheck.message, elapsedMs }).catch(() => {});
        await appendDesktopTraceIndex(config.traceRoot, {
          traceId: trace.id,
          ...traceCtx,
          tool: 'desktop_act',
          action: input.action,
          ok: false,
          elapsedMs,
          ...(operationId ? { operationId } : {}),
          ...(input.targetApp ? { targetApp: input.targetApp } : {}),
          errorCode: sensitiveCheck.code,
          errorSummary: sensitiveCheck.message.slice(0, 180),
        }).catch(() => {});
        if (operationId) upsertDesktopOperation({ operationId, target: input.targetApp || input.action, state: 'not_dispatched', effect: 'not_dispatched', traceId: trace.id });
        return { earlyResponse: errResult(sensitiveCheck.code, sensitiveCheck.message, { traceId: trace.id, recovery: sensitiveCheck.recovery, effect: 'not_dispatched' }) };
      }

      const strictFocus = Boolean(input.strictAppScope) || isAppRestrictionEnabled(process.env);
      const bypassFocusGuard = BYPASS_FOCUS_GUARD_ACTIONS.has(input.action);
      if (!bypassFocusGuard) {
        let guard = checkFocusScope(winSnap, {
          targetApp: input.targetApp,
          targetWindowId: input.targetWindowId,
        });
        if (!guard.ok && guard.code === 'TARGET_WINDOW_CHANGED' && (input.refocusIfNeeded === true || (!strictFocus && input.refocusIfNeeded !== false))) {
          const targetWin = findMatchingWindow(winSnap.windows, {
            windowId: input.targetWindowId,
            targetApp: input.targetApp,
          });
          if (targetWin && (targetWin.windowId !== undefined || targetWin.appName)) {
            await helper.call('perform_action', {
              action: 'focus_app',
              ...(targetWin.windowId !== undefined ? { windowId: targetWin.windowId } : {}),
              ...(targetWin.appName ? { appName: targetWin.appName } : {}),
            }).catch(() => {});
            winSnap = await helper.call('list_windows');
            guard = checkWindowGuard(winSnap, {
              targetApp: input.targetApp,
              targetWindowId: input.targetWindowId,
            });
          }
        }
        if (!guard.ok && (guard.code === 'SENSITIVE_WINDOW_BLOCKED' || strictFocus)) {
          const elapsedMs = Math.round(performance.now() - started);
          await trace.record('guard_blocked', { code: guard.code, message: guard.message, elapsedMs }).catch(() => {});
          await appendDesktopTraceIndex(config.traceRoot, {
            traceId: trace.id,
            ...traceCtx,
            tool: 'desktop_act',
            action: input.action,
            ok: false,
            elapsedMs,
            ...(operationId ? { operationId } : {}),
            ...(input.targetApp ? { targetApp: input.targetApp } : {}),
            errorCode: guard.code,
            errorSummary: guard.message.slice(0, 180),
          }).catch(() => {});
          if (operationId) upsertDesktopOperation({ operationId, target: input.targetApp || input.action, state: 'not_dispatched', effect: 'not_dispatched', traceId: trace.id });
          return { earlyResponse: errResult(guard.code, guard.message, { traceId: trace.id, recovery: guard.recovery, effect: 'not_dispatched' }) };
        }
      }

      const params = { ...input };
      delete params.coordinateSpace;
      delete params.targetApp;
      delete params.targetWindowId;
      delete params.refocusIfNeeded;
      delete params.operationId;
      delete params.approvalId;
      if (isBackgroundAx && params.windowId === undefined) params.windowId = input.targetWindowId;
      if (CG_EVENT_INPUT_ACTIONS.has(input.action)) {
        // Explicit windowId must be the foreground window; without one, recheck that the focus
        // observed right before dispatch is still the same window when the helper posts input.
        const expected = input.windowId ?? resolveExpectedFocusWindowId(winSnap, null);
        if (expected !== undefined && expected !== null) params.expectedWindowId = expected;
      }

      if (input.coordinateSpace === 'normalized') {
        const refBounds = resolveNormalizedBounds(winSnap, {
          windowId: input.windowId,
          targetWindowId: input.targetWindowId,
          targetApp: input.targetApp,
          displayId: input.displayId,
        });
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
        if (Array.isArray(input.points)) {
          params.points = input.points.map(pt => normalizedToLogical(pt.x, pt.y, refBounds));
        }
      }

      if (!isReadOnlyAct && operationId) {
        markDesktopOperationDispatching({ operationId, traceId: trace.id });
      }
      dispatched = true;
      const res = await helper.call('perform_action', params, rpcOpts);
      return { res, params, winSnap };
    };

    const outcome = await (isReadOnlyAct
      ? runAtomicInsideLease()
      : withDesktopExclusiveLease(
          `desktop_act:${input.action}`,
          { waitTimeoutMs: 15_000, lockKey: isClipboardWrite ? 'clipboard' : (isBackgroundAx ? axTargetKey : 'physical') },
          runAtomicInsideLease,
        ));
    if (outcome.earlyResponse) return outcome.earlyResponse;
    const { res, params, winSnap } = outcome;
    const elapsedMs = Math.round(performance.now() - started);
    if (operationId) upsertDesktopOperation({ operationId, target: input.targetApp || input.action, state: 'applied', effect: 'applied', traceId: trace.id });
    await trace.record('atomic_action', {
      ...sanitizeActionForTrace(params),
      executionMode: isBackgroundAx ? 'background_ax' : 'physical',
      cursor: res.cursor,
      elapsedMs,
    });
    await appendDesktopTraceIndex(config.traceRoot, {
      traceId: trace.id,
      ...traceCtx,
      tool: 'desktop_act',
      action: input.action,
      ok: true,
      elapsedMs,
      ...(input.targetApp ? { targetApp: input.targetApp } : {}),
      ...(winSnap.focusedApp ? { focusedApp: winSnap.focusedApp } : {}),
    }).catch(() => {});
    return okResult({
      traceId: trace.id,
      ok: true,
      ...(operationId ? { operationId, effect: 'applied' } : {}),
      result: res,
    });
  } catch (err) {
    const elapsedMs = Math.round(performance.now() - started);
    const effect = HELPER_PRE_DISPATCH_REJECT_CODES.has(err?.code)
      ? 'not_dispatched'
      : (err.effect || (!dispatched || err.code === 'DESKTOP_BUSY' ? 'not_dispatched' : 'unknown'));
    if (operationId) upsertDesktopOperation({ operationId, target: input.targetApp || input.action, state: effect === 'not_dispatched' ? 'not_dispatched' : 'unknown', effect, traceId: trace.id });
    await trace.record('atomic_action_error', { code: err.code, message: err.message, effect, elapsedMs }).catch(() => {});
    await appendDesktopTraceIndex(config.traceRoot, {
      traceId: trace.id,
      ...traceCtx,
      tool: 'desktop_act',
      action: input.action,
      ok: false,
      elapsedMs,
      ...(operationId ? { operationId } : {}),
      ...(input.targetApp ? { targetApp: input.targetApp } : {}),
      errorCode: err.code || 'DESKTOP_ACT_FAILED',
      errorSummary: String(err.message || err).slice(0, 180),
    }).catch(() => {});
    return errResult(err.code || 'DESKTOP_ACT_FAILED', err.message, { traceId: trace.id, effect });
  }
  });
});

// 3.5 desktop_batch: L1 零 VLM 确定性多步桌面批处理（首错即停、跨进程桌面锁保护）
const desktopBatchStepSchema = z.object({
  action: z.enum([
    'click', 'double_click', 'right_click', 'move', 'drag', 'scroll',
    'type_text', 'hotkey', 'key_hold', 'ax_press', 'ax_set_value',
    'ax_expand', 'ax_collapse', 'ax_toggle', 'ax_select',
    'focus_app', 'open_app', 'clipboard_read', 'clipboard_write',
    'move_window', 'resize_window', 'wait', 'wait_for_settle',
  ]),
  targetState: z.enum(['on', 'off']).optional().describe('Desired state for ax_toggle.'),
  generation: z.number().int().optional().describe('Optional accessibility snapshot generation for AX element actions.'),
  x: z.number().optional(),
  y: z.number().optional(),
  endX: z.number().optional(),
  endY: z.number().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  coordinateSpace: z.enum(['logical', 'normalized']).optional(),
  text: z.string().optional(),
  keys: z.array(z.string()).optional(),
  key: z.string().optional(),
  elementId: z.string().optional(),
  appName: z.string().optional(),
  windowId: z.number().int().optional(),
  durationMs: z.number().int().min(50).max(15_000).optional(),
  useScanCode: z.boolean().optional(),
  deltaY: z.number().optional(),
});

server.registerTool('desktop_batch', {
  title: 'Desktop Batch',
  description: 'Execute an ordered list of deterministic desktop actions without invoking the VLM (L1 muscle memory). Stops on the first error and returns step receipts.',
  inputSchema: {
    steps: z.array(desktopBatchStepSchema).min(1).max(20).describe('Ordered deterministic desktop actions to execute.'),
    targetApp: z.string().optional(),
    targetWindowId: z.number().int().optional(),
    strictAppScope: z.boolean().optional().describe('Enforce strict targetApp/targetWindowId focus scope (default false).'),
    operationId: z.string().max(120).optional().describe('Optional stable operation ID recorded in state/aap.db operations ledger.'),
    approvalId: z.string().max(120).optional().describe('Optional HITL approval ticket ID when a safety policy intercepts a high-risk batch.'),
    stopOnError: z.boolean().optional().describe('Stop immediately on first failing step (default true).'),
  },
}, async ({ steps, targetApp, targetWindowId, strictAppScope = false, operationId, approvalId, stopOnError = true }, extra) => {
  const started = performance.now();
  const traceCtx = extractTraceContextFromMeta(extra?._meta);
  const trace = await createDesktopTrace(config.traceRoot, { tool: 'desktop_batch', ...traceCtx, ...(targetApp ? { targetApp } : {}), ...(operationId ? { operationId } : {}) });
  const receipts = [];
  let lastFocusedApp;
  let dispatched = false;
  return await activeTraceStorage.run(trace, async () => {
  try {
    const hasMutating = steps.some(s => !['wait', 'wait_for_settle', 'clipboard_read'].includes(s.action));
    const onlyClipboard = hasMutating && steps.every(s => ['wait', 'wait_for_settle', 'clipboard_read', 'clipboard_write'].includes(s.action));
    const onlyBackgroundAx = hasMutating && steps.every(s => ['wait', 'wait_for_settle', ...BACKGROUND_AX_ACTION_NAMES].includes(s.action));
    if (hasMutating) {
      const gate = await runDesktopPolicyAndLedgerGate({
        tool: 'desktop_batch',
        trace,
        traceCtx,
        startedAt: started,
        text: JSON.stringify(steps),
        target: targetApp || 'desktop_batch',
        steps,
        targetApp,
        operationId,
        approvalId,
      });
      if (!gate.ok) return gate.response;
    }
    const execSteps = async () => {
      let winSnap = await helper.call('list_windows', {}, { signal: extra?.signal });
      lastFocusedApp = winSnap?.focusedApp || lastFocusedApp;
      const platform = winSnap?.platform || process.platform;
      // 启动前先核对全批次平台能力，避免执行一半才撞到不支持动作
      for (const step of steps) {
        const reqCap = resolveActionRequiredCapability(step.action);
        if (reqCap) {
          const capCheck = checkPlatformCapability(platform, reqCap.capKey, reqCap.label);
          if (!capCheck.ok) {
            const err = new Error(capCheck.message);
            err.code = capCheck.code;
            err.effect = 'not_dispatched';
            throw err;
          }
        }
      }
      let activeTargetWindowId = targetWindowId;
      if (targetApp) {
        if (activeTargetWindowId === undefined) {
          const matched = findMatchingWindow(winSnap?.windows, { targetApp });
          if (matched) activeTargetWindowId = matched.windowId;
        } else if (!winSnap?.windows?.some(w => w.windowId === activeTargetWindowId)) {
          const rebound = findMatchingWindow(winSnap?.windows, { targetApp });
          if (rebound && rebound.windowId !== activeTargetWindowId) {
            await trace.record('window_rebound', {
              tool: 'desktop_batch',
              fromWindowId: activeTargetWindowId,
              toWindowId: rebound.windowId,
              targetApp,
              phase: 'preflight',
            }).catch(() => {});
            activeTargetWindowId = rebound.windowId;
          }
        }
      }
      // 无论是否 onlyClipboard / onlyBackgroundAx，先做初始敏感窗口检查
      const initSens = checkSensitiveWindow(winSnap, { targetWindowId: activeTargetWindowId });
      if (!initSens.ok) {
        const err = new Error(initSens.message);
        err.code = initSens.code;
        err.effect = 'not_dispatched';
        throw err;
      }

      for (let i = 0; i < steps.length; i += 1) {
        extra?.signal?.throwIfAborted();
        const step = steps[i];
        if (i > 0) {
          winSnap = await helper.call('list_windows', {}, { signal: extra?.signal });
          lastFocusedApp = winSnap?.focusedApp || lastFocusedApp;
          if (targetApp && (activeTargetWindowId === undefined || !winSnap?.windows?.some(w => w.windowId === activeTargetWindowId))) {
            const refreshed = findMatchingWindow(winSnap?.windows, { targetApp });
            if (refreshed && refreshed.windowId !== activeTargetWindowId) {
              if (activeTargetWindowId !== undefined) {
                await trace.record('window_rebound', {
                  tool: 'desktop_batch',
                  step: i + 1,
                  fromWindowId: activeTargetWindowId,
                  toWindowId: refreshed.windowId,
                  targetApp,
                  phase: 'between_steps',
                }).catch(() => {});
              }
              activeTargetWindowId = refreshed.windowId;
            }
          }
        }
        // 每步执行前重检敏感窗口（永不 bypass，即便 stopOnError=false 也立即熔断）
        const stepSens = checkSensitiveWindow(winSnap, { targetWindowId: step.windowId ?? activeTargetWindowId });
        if (!stepSens.ok) {
          await trace.record('guard_blocked', { step: i + 1, code: stepSens.code, message: stepSens.message }).catch(() => {});
          const err = new Error(stepSens.message);
          err.code = stepSens.code;
          err.effect = dispatched ? 'unknown' : 'not_dispatched';
          err.failedStep = i + 1;
          err.completedSteps = receipts.filter(r => r.ok).length;
          throw err;
        }
        const strictBatchFocus = Boolean(strictAppScope) || isAppRestrictionEnabled(process.env);
        if (strictBatchFocus && !BYPASS_FOCUS_GUARD_ACTIONS.has(step.action)) {
          const scopeCheck = checkFocusScope(winSnap, { targetApp, targetWindowId: activeTargetWindowId });
          if (!scopeCheck.ok) {
            await trace.record('guard_blocked', { step: i + 1, code: scopeCheck.code, message: scopeCheck.message }).catch(() => {});
            if (stopOnError) {
              const err = new Error(scopeCheck.message);
              err.code = scopeCheck.code;
              err.effect = dispatched ? 'unknown' : 'not_dispatched';
              err.failedStep = i + 1;
              err.completedSteps = receipts.filter(r => r.ok).length;
              throw err;
            }
            receipts.push({ step: i + 1, action: step.action, ok: false, durationMs: 0, code: scopeCheck.code, error: scopeCheck.message });
            continue;
          }
        }

        const params = { ...step };
        delete params.coordinateSpace;
        if (BACKGROUND_AX_ACTIONS.has(step.action) && params.windowId === undefined && activeTargetWindowId !== undefined) {
          params.windowId = activeTargetWindowId;
        }
        if (CG_EVENT_INPUT_ACTIONS.has(step.action)) {
          const expected = resolveExpectedFocusWindowId(winSnap, step);
          if (expected !== undefined && expected !== null) params.expectedWindowId = expected;
        }
        let refBounds = resolveNormalizedBounds(winSnap, {
          windowId: params.windowId ?? step.windowId,
          targetWindowId: activeTargetWindowId,
          targetApp,
        });
        const applyNormalizedCoords = bounds => {
          if (step.coordinateSpace !== 'normalized') return;
          if (typeof step.x === 'number' && typeof step.y === 'number') {
            const pt = normalizedToLogical(step.x, step.y, bounds);
            params.x = pt.x;
            params.y = pt.y;
          }
          if (typeof step.endX === 'number' && typeof step.endY === 'number') {
            const end = normalizedToLogical(step.endX, step.endY, bounds);
            params.endX = end.x;
            params.endY = end.y;
          }
        };
        applyNormalizedCoords(refBounds);
        let traceBounds = refBounds
          ? { x: refBounds.x, y: refBounds.y, width: refBounds.width, height: refBounds.height }
          : undefined;
        const stepStart = performance.now();
        let stepRebound = false;
        try {
          if (!dispatched && hasMutating && !['wait', 'wait_for_settle', 'clipboard_read'].includes(step.action)) {
            if (operationId) markDesktopOperationDispatching({ operationId, traceId: trace.id });
            dispatched = true;
          }
          const stepRpcOpts = {
            signal: extra?.signal,
            ...(step.action === 'wait_for_settle' ? { timeoutMs: Math.max(20_000, (step.durationMs ?? 8_000) + 8_000) } : {}),
          };
          let res;
          try {
            res = await helper.call('perform_action', params, stepRpcOpts);
          } catch (firstErr) {
            if (targetApp && REBINDABLE_WINDOW_ERR_CODES.has(firstErr?.code)) {
              const freshSnap = await helper.call('list_windows', {}, { signal: extra?.signal }).catch(() => null);
              const rebound = freshSnap ? findMatchingWindow(freshSnap.windows, { targetApp }) : null;
              if (rebound && (params.windowId === undefined || rebound.windowId !== params.windowId)) {
                const reboundSens = checkSensitiveWindow(freshSnap, { targetWindowId: rebound.windowId });
                if (!reboundSens.ok) {
                  const sensErr = new Error(reboundSens.message);
                  sensErr.code = reboundSens.code;
                  sensErr.effect = dispatched ? 'unknown' : 'not_dispatched';
                  throw sensErr;
                }
                const prevId = params.windowId;
                winSnap = freshSnap;
                lastFocusedApp = winSnap?.focusedApp || lastFocusedApp;
                activeTargetWindowId = rebound.windowId;
                params.windowId = rebound.windowId;
                refBounds = resolveNormalizedBounds(winSnap, {
                  windowId: rebound.windowId,
                  targetWindowId: activeTargetWindowId,
                  targetApp,
                });
                applyNormalizedCoords(refBounds);
                traceBounds = refBounds
                  ? { x: refBounds.x, y: refBounds.y, width: refBounds.width, height: refBounds.height }
                  : undefined;
                stepRebound = true;
                if (CG_EVENT_INPUT_ACTIONS.has(step.action)) {
                  const expected = resolveExpectedFocusWindowId(winSnap, step);
                  if (expected !== undefined && expected !== null) params.expectedWindowId = expected;
                }
                await trace.record('window_rebound', {
                  tool: 'desktop_batch',
                  step: i + 1,
                  action: step.action,
                  fromWindowId: prevId,
                  toWindowId: rebound.windowId,
                  targetApp,
                  phase: 'perform_action_retry',
                  errorCode: firstErr.code,
                }).catch(() => {});
                res = await helper.call('perform_action', params, stepRpcOpts);
              } else {
                throw firstErr;
              }
            } else {
              throw firstErr;
            }
          }
          const stepMs = Math.round(performance.now() - stepStart);
          receipts.push({ step: i + 1, action: step.action, ok: true, durationMs: stepMs, ...(stepRebound ? { windowRebound: true } : {}), ...(res?.text !== undefined ? { text: res.text } : {}) });
          await trace.record('batch_step', {
            step: i + 1,
            ...sanitizeActionForTrace(params),
            ...(step.coordinateSpace === 'normalized' ? { coordinateSpace: 'normalized', x: step.x, y: step.y } : {}),
            ...(traceBounds ? { windowBounds: traceBounds } : {}),
            ...(targetApp && !params.appName ? { appName: targetApp } : {}),
            ...(stepRebound ? { windowRebound: true } : {}),
            ok: true,
            durationMs: stepMs,
          });
        } catch (stepErr) {
          const stepMs = Math.round(performance.now() - stepStart);
          receipts.push({ step: i + 1, action: step.action, ok: false, durationMs: stepMs, code: stepErr.code || 'STEP_FAILED', error: stepErr.message });
          await trace.record('batch_step', { step: i + 1, ...sanitizeActionForTrace(params), ok: false, code: stepErr.code, error: stepErr.message, durationMs: stepMs }).catch(() => {});
          if (stopOnError) {
            const err = new Error(`Desktop batch failed at step ${i + 1} (${step.action}): ${stepErr.message}`);
            err.code = stepErr.code || 'DESKTOP_BATCH_FAILED';
            err.effect = HELPER_PRE_DISPATCH_REJECT_CODES.has(stepErr.code) && !receipts.some(r => r.ok)
              ? 'not_dispatched'
              : (stepErr.effect || (receipts.some(r => r.ok) ? 'unknown' : (dispatched ? 'unknown' : 'not_dispatched')));
            err.failedStep = i + 1;
            err.completedSteps = receipts.filter(r => r.ok).length;
            throw err;
          }
        }
      }
    };
    if (hasMutating) {
      const axWinId = steps.find(s => s.windowId !== undefined)?.windowId ?? targetWindowId;
      const batchLockKey = onlyClipboard
        ? 'clipboard'
        : (onlyBackgroundAx ? `ax:${targetApp || (axWinId !== undefined ? `win_${axWinId}` : 'default')}` : 'physical');
      await withDesktopExclusiveLease(
        `desktop_batch:${targetApp || 'desktop'}`,
        { signal: extra?.signal, waitTimeoutMs: 20_000, lockKey: batchLockKey },
        execSteps,
      );
    } else {
      await execSteps();
    }
    const elapsedMs = Math.round(performance.now() - started);
    const okCount = receipts.filter(r => r.ok).length;
    const allOk = receipts.length > 0 && receipts.every(r => r.ok);
    const firstFailed = receipts.find(r => !r.ok);
    const batchEffect = allOk ? 'applied' : (okCount > 0 || dispatched ? 'unknown' : 'not_dispatched');
    if (operationId) {
      upsertDesktopOperation({
        operationId,
        target: targetApp || 'desktop_batch',
        state: allOk ? 'applied' : (batchEffect === 'not_dispatched' ? 'not_dispatched' : 'unknown'),
        effect: batchEffect,
        traceId: trace.id,
      });
    }
    const batchSummary = trace.summarize?.(elapsedMs);
    const stepAppName = steps.find(s => typeof s.appName === 'string' && s.appName.trim())?.appName?.trim();
    const focusedAppName = lastFocusedApp || stepAppName || targetApp;
    await appendDesktopTraceIndex(config.traceRoot, {
      traceId: trace.id,
      ...traceCtx,
      tool: 'desktop_batch',
      ok: allOk,
      elapsedMs,
      steps: okCount,
      ...(operationId ? { operationId } : {}),
      ...(targetApp ? { targetApp } : {}),
      ...(focusedAppName ? { focusedApp: focusedAppName } : {}),
      ...(firstFailed ? {
        errorCode: firstFailed.code || 'DESKTOP_BATCH_FAILED',
        errorSummary: String(firstFailed.error || `Step ${firstFailed.step} failed`).slice(0, 180),
      } : {}),
      ...(batchSummary ? { breakdownMs: batchSummary.breakdownMs, targeting: batchSummary.counts?.targeting, anomalyTags: batchSummary.anomalyTags } : {}),
    }).catch(() => {});
    if (!allOk) {
      return errResult(
        firstFailed?.code || 'DESKTOP_BATCH_FAILED',
        firstFailed?.error || 'One or more desktop batch steps failed.',
        {
          traceId: trace.id,
          ok: false,
          ...(operationId ? { operationId } : {}),
          effect: batchEffect,
          completedSteps: okCount,
          failedStep: firstFailed?.step,
          elapsedMs,
          receipts,
        },
      );
    }
    return okResult({
      traceId: trace.id,
      ok: true,
      ...(operationId ? { operationId, effect: 'applied' } : {}),
      completedSteps: okCount,
      elapsedMs,
      receipts,
    });
  } catch (err) {
    const elapsedMs = Math.round(performance.now() - started);
    const okCount = receipts.filter(r => r.ok).length;
    const effect = err.effect || (okCount > 0 || dispatched ? 'unknown' : 'not_dispatched');
    if (operationId) upsertDesktopOperation({ operationId, target: targetApp || 'desktop_batch', state: effect === 'not_dispatched' ? 'not_dispatched' : 'unknown', effect, traceId: trace.id });
    await trace.record('batch_failed', {
      code: err.code || 'DESKTOP_BATCH_FAILED',
      message: err.message,
      effect,
      completedSteps: err.completedSteps ?? okCount,
      failedStep: err.failedStep,
      elapsedMs,
    }).catch(() => {});
    const stepAppName = steps.find(s => typeof s.appName === 'string' && s.appName.trim())?.appName?.trim();
    const focusedAppName = lastFocusedApp || stepAppName || targetApp;
    await appendDesktopTraceIndex(config.traceRoot, {
      traceId: trace.id,
      ...traceCtx,
      tool: 'desktop_batch',
      ok: false,
      elapsedMs,
      steps: okCount,
      ...(operationId ? { operationId } : {}),
      ...(targetApp ? { targetApp } : {}),
      ...(focusedAppName ? { focusedApp: focusedAppName } : {}),
      errorCode: err.code || 'DESKTOP_BATCH_FAILED',
      errorSummary: String(err.message || err).slice(0, 180),
    }).catch(() => {});
    return errResult(err.code || 'DESKTOP_BATCH_FAILED', err.message, {
      traceId: trace.id,
      effect,
      completedSteps: err.completedSteps ?? okCount,
      failedStep: err.failedStep,
      receipts,
    });
  }
  });
});

// 4. desktop_task: 内置 VLM 子模型（Anthropic Messages 兼容，默认 claude-sonnet-4-5，可按需配置）自治闭环
server.registerTool('desktop_task', {
  title: 'Desktop Autonomous Task',
  description: 'Run a multi-step autonomous desktop task using the configured L2 VLM sub-agent (Anthropic Messages API compatible) with hybrid accessibility + vision grounding, clipboard/window management, wait_for conditions, numbered UI annotations, optional video recording, focus guards, and human-takeover protection.',
  inputSchema: {
    verify: z.array(z.object({
      text: z.string().min(1).max(119).regex(/\S/),
      title: z.string().min(1).max(119).regex(/\S/).optional(),
    }).strict()).min(1).max(8).optional().describe('Require unique exact visible AX text or a named value in the original target window before accepting completion.'),
    goal: z.string().min(1).max(2000).optional().describe('Concrete desktop goal to achieve and verify (text default; optional when voice input is supplied).'),
    targetApp: z.string().max(120).optional().describe('Preferred target application name (soft hint by default; pass strictAppScope=true to restrict to this app).'),
    targetWindowId: z.number().int().optional().describe('Preferred target windowId (soft hint by default; pass strictAppScope=true to restrict to this window).'),
    strictAppScope: z.boolean().optional().describe('When true, restrict focus/actions strictly to targetApp/targetWindowId (default false).'),
    displayId: z.number().int().optional().describe('Restrict full-screen observation to a specific display ID in multi-monitor setups.'),
    background: z.boolean().optional().describe('Strict zero-interference background mode (default false). When true, only background Accessibility elementId actions on an existing visible window are allowed (click/type_text with e# elementId, ax_expand/ax_collapse/ax_toggle/ax_select); physical input, focus_app/open_app, clipboard, window_manage, show_desktop, guideMode overlays and recordVideo are rejected fail-closed with BACKGROUND_FOREGROUND_REQUIRED.'),
    fidelity: z.enum(['auto', 'fast', 'high']).optional().describe('Adaptive visual fidelity: auto (default, adapts by A11y density, window size, and retry escalation), fast (768px JPEG), or high (1600px PNG).'),
    groundingMode: z.enum(['auto', 'a11y', 'vision', 'hybrid']).optional().describe('Element grounding strategy: auto (default), a11y (accessibility tree only), vision (pure screenshot + coordinate grid + OCR + ROI zoom, ideal for games/canvases/cross-platform apps), or hybrid (both A11y and vision/OCR).'),
    guideMode: z.enum(['off', 'narrate', 'copilot']).optional().describe('Real-time on-screen onboarding guide mode: off (default), narrate (display live step highlights while automating so screenshots/videos include onboarding callouts), or copilot (strictly read-only human-in-the-loop: draw click-through screen guide highlights and wait for the human to act before advancing).'),
    showIndicator: z.boolean().optional().describe('Show top floating status bar while Computer Use is active so the user can see it is running and click Stop or press Ctrl+Alt+F12 to abort immediately (default true).'),
    readOnly: z.boolean().optional().describe('Restrict sub-agent to read-only inspection and scrolling.'),
    maxSteps: z.number().int().min(1).max(30).optional().describe('Maximum tool actions (default 12).'),
    timeoutMs: z.number().int().min(10_000).max(300_000).optional().describe('Total task deadline in ms (default 90000).'),
    recordVideo: recordVideoSchema.optional().describe('Optional dynamic process video recording of the target window/region with synchronized virtual cursor & action HUD.'),
    returnImages: z.boolean().optional().describe('Return final screenshot as MCP image block (default true).'),
    operationId: z.string().max(120).optional().describe('Optional stable operation ID recorded in state/aap.db operations ledger.'),
    approvalId: z.string().max(120).optional().describe('Optional HITL approval ticket ID when a safety policy intercepts a high-risk task.'),
    speedTier: z.enum(['auto', 'fast', 'accurate']).optional().describe('Pulse speed/accuracy tier: auto (default), fast (prefers AAP_FAST_MODEL, thinking off, fast screenshot), or accurate (prefers AAP_ACCURATE_MODEL, high fidelity).'),
    model: z.string().trim().min(1).max(160).optional().describe('Optional explicit L2 model ID override for this task.'),
    thinking: z.string().trim().min(1).max(40).optional().describe('Optional explicit thinking effort override.'),
    voice: voiceInputSchema,
  },
}, async ({
  goal,
  verify,
  targetApp,
  targetWindowId,
  strictAppScope = false,
  displayId,
  background = false,
  fidelity = 'auto',
  groundingMode = 'auto',
  guideMode = 'off',
  showIndicator = true,
  readOnly = false,
  maxSteps = 12,
  timeoutMs = 90_000,
  recordVideo,
  returnImages = true,
  operationId,
  approvalId,
  speedTier,
  model: modelOverride,
  thinking: thinkingOverride,
  voice,
}, extra) => {
  const taskStartedAt = performance.now();
  const traceCtx = extractTraceContextFromMeta(extra?._meta);
  const trace = await createDesktopTrace(config.traceRoot, { tool: 'desktop_task', ...traceCtx, ...(targetApp ? { targetApp } : {}), ...(operationId ? { operationId } : {}) });
  return await activeTraceStorage.run(trace, async () => {
  let resolvedGoal = typeof goal === 'string' ? goal.trim() : '';
  let normalizedInput;
  try {
    normalizedInput = await normalizeTaskCommandInput({
      goal,
      voice,
      env: process.env,
      signal: extra?.signal,
    });
  } catch (inputErr) {
    const elapsedMs = Math.round(performance.now() - taskStartedAt);
    const code = inputErr?.code || 'INVALID_INPUT';
    const message = String(inputErr?.message || inputErr);
    await trace.record('task_failed', { code, stopReason: 'error', effect: 'not_dispatched', message, elapsedMs }).catch(() => {});
    await appendDesktopTraceIndex(config.traceRoot, {
      traceId: trace.id,
      ...traceCtx,
      tool: 'desktop_task',
      ok: false,
      completed: false,
      stopReason: 'error',
      elapsedMs,
      ...(operationId ? { operationId } : {}),
      ...(targetApp ? { targetApp } : {}),
      goal: (resolvedGoal || '[voice]').slice(0, 120),
      errorCode: code,
      errorSummary: message.slice(0, 180),
    }).catch(() => {});
    trace.markIndexed?.();
    return errResult(code, message, { traceId: trace.id, effect: 'not_dispatched' });
  }
  if (normalizedInput.aborted) {
    const elapsedMs = Math.round(performance.now() - taskStartedAt);
    const abortSource = normalizedInput.abortSource === 'voice' ? 'voice' : 'text';
    const abortMessage = `Desktop task cancelled by ${abortSource} command.`;
    await trace.record('task_failed', { code: 'TASK_CANCELLED', stopReason: 'user_cancelled', effect: 'not_dispatched', message: abortMessage, elapsedMs }).catch(() => {});
    await appendDesktopTraceIndex(config.traceRoot, {
      traceId: trace.id,
      ...traceCtx,
      tool: 'desktop_task',
      ok: false,
      completed: false,
      stopReason: 'user_cancelled',
      elapsedMs,
      ...(operationId ? { operationId } : {}),
      ...(targetApp ? { targetApp } : {}),
      goal: String(normalizedInput.transcript || `[${abortSource} abort]`).slice(0, 120),
      errorCode: 'TASK_CANCELLED',
      errorSummary: abortMessage,
    }).catch(() => {});
    trace.markIndexed?.();
    return errResult('TASK_CANCELLED', abortMessage, { traceId: trace.id, effect: 'not_dispatched' });
  }
  resolvedGoal = normalizedInput.resolvedGoal;

  const recordVideoEnabled = recordVideo === true || (recordVideo && typeof recordVideo === 'object' && recordVideo.enabled !== false);
  if (background && (guideMode !== 'off' || recordVideoEnabled)) {
    const code = BACKGROUND_FOREGROUND_REQUIRED_CODE;
    const feature = guideMode !== 'off' ? `guideMode="${guideMode}"` : 'recordVideo';
    const message = `${code}: ${feature} cannot run in strict background mode (guide overlays and video recording require foreground mode). No action was dispatched. Rerun desktop_task with background:false and explicitly choose foreground mode for this feature.`;
    const elapsedMs = Math.round(performance.now() - taskStartedAt);
    if (operationId) upsertDesktopOperation({ operationId, target: targetApp || 'desktop', state: 'not_dispatched', effect: 'not_dispatched', traceId: trace.id });
    await trace.record('task_failed', { code, stopReason: 'error', effect: 'not_dispatched', message, elapsedMs }).catch(() => {});
    await appendDesktopTraceIndex(config.traceRoot, {
      traceId: trace.id,
      ...traceCtx,
      tool: 'desktop_task',
      ok: false,
      completed: false,
      stopReason: 'error',
      elapsedMs,
      ...(operationId ? { operationId } : {}),
      ...(targetApp ? { targetApp } : {}),
      goal: resolvedGoal.slice(0, 120),
      errorCode: code,
      errorSummary: message.slice(0, 180),
    }).catch(() => {});
    trace.markIndexed?.();
    return errResult(code, message, { traceId: trace.id, effect: 'not_dispatched' });
  }

  const autoFastThinking = !speedTier
    && !thinkingOverride
    && !process.env.AAP_THINKING_EFFORT?.trim()
    && process.env.AAP_PRESERVE_CONFIG_THINKING !== '1'
    && fidelity !== 'high';
  const modelProfile = resolveTaskModelProfile({
    gatewayConfig: config,
    speedTier,
    explicitModel: modelOverride,
    explicitThinking: autoFastThinking ? 'off' : thinkingOverride,
    complexity: maxSteps > 15 ? 'complex' : 'standard',
    highVisualFidelity: fidelity === 'high',
  });
  const effectiveConfig = {
    ...config,
    gatewayUrl: modelProfile.gatewayUrl || config.gatewayUrl,
    credentialSettings: modelProfile.credentialSettings ?? config.credentialSettings,
    gatewayAuthToken: modelProfile.gatewayAuthToken ?? config.gatewayAuthToken,
    protocol: modelProfile.protocol || config.protocol,
    providerSort: modelProfile.providerSort || config.providerSort,
    model: modelProfile.model,
    route: modelProfile.route,
    thinking: modelProfile.thinking,
  };
  let authToken = '';
  const resolveEscalationConfig = modelProfile.escalation
    ? async sig => {
        const esc = modelProfile.escalation;
        const escCfg = {
          ...config,
          gatewayUrl: esc.gatewayUrl || effectiveConfig.gatewayUrl,
          credentialSettings: esc.credentialSettings ?? config.credentialSettings,
          gatewayAuthToken: esc.gatewayAuthToken || '',
          protocol: esc.protocol || effectiveConfig.protocol,
          providerSort: modelProfile.providerSort || config.providerSort,
          model: esc.model,
          route: esc.route,
        };
        const escNeedsSeparateCred = Boolean(
          esc.credentialSettings
          && (esc.credentialSettings !== config.credentialSettings || escCfg.gatewayUrl !== effectiveConfig.gatewayUrl),
        );
        const escToken = esc.gatewayAuthToken
          ? esc.gatewayAuthToken
          : (escNeedsSeparateCred
            ? await resolveGatewayAuthToken(escCfg, { ...process.env, AAP_GATEWAY_AUTH_TOKEN: '', AAP_COMPUTER_USE_AUTH_TOKEN: '' }, sig)
            : authToken);
        return {
          gatewayUrl: escCfg.gatewayUrl,
          authToken: escToken,
          route: escCfg.route,
          protocol: escCfg.protocol,
          providerSort: escCfg.providerSort,
        };
      }
    : null;
  const effectiveFidelity = fidelity === 'auto' && modelProfile.recommendedDesktopFidelity !== 'auto'
    ? modelProfile.recommendedDesktopFidelity
    : fidelity;

  let requireVerification = false;
  const isReadOnlyTask = Boolean(readOnly || guideMode === 'copilot');
  // Reject impossible verification before gating, reserving an operation, or launching a target app.
  const missingChecks = !isReadOnlyTask && !verify && (approvalId || desktopGoalNeedsVerification(resolvedGoal));
  if (missingChecks || (verify && groundingMode === 'vision')) {
    const errorCode = missingChecks ? 'VERIFICATION_REQUIRED' : 'VERIFICATION_UNAVAILABLE';
    const message = missingChecks
      ? 'Provide verify checks for this policy-protected task before requesting approval or dispatch.'
      : 'AX verification is unavailable in vision mode. Use auto, a11y or hybrid.';
    const receipt = {
      traceId: trace.id, completed: false, completionStatus: 'incomplete', effect: 'not_dispatched',
      errorCode, stopReason: errorCode.toLowerCase(), steps: 0, modelRequests: 0,
      ...(operationId && { operationId }),
    };
    await trace.record('task_failed', { ...receipt, message }).catch(() => {});
    await appendDesktopTraceIndex(config.traceRoot, {
      ...traceCtx, ...receipt, tool: 'desktop_task', ok: false, targetApp,
      elapsedMs: Math.round(performance.now() - taskStartedAt), errorSummary: message,
    }).catch(() => {});
    trace.markIndexed?.();
    return errResult(errorCode, message, receipt);
  }
  if (!isReadOnlyTask) {
    const gate = await runDesktopPolicyAndLedgerGate({
      tool: 'desktop_task',
      trace,
      traceCtx,
      startedAt: taskStartedAt,
      text: resolvedGoal,
      target: targetApp || 'desktop',
      goal: resolvedGoal,
      targetApp,
      operationId,
      approvalId,
      markTraceIndexed: true,
    });
    if (!gate.ok) return gate.response;
    requireVerification = gate.requireVerification;
  }
  if (guideMode !== 'off') {
    const health = await helper.call('health').catch(() => null);
    const capCheck = checkPlatformCapability(health?.platform || process.platform, 'liveGuideOverlay', `desktop_task(guideMode="${guideMode}")`);
    if (!capCheck.ok) {
      const elapsedMs = Math.round(performance.now() - taskStartedAt);
      if (operationId && !isReadOnlyTask) upsertDesktopOperation({ operationId, target: targetApp || 'desktop', state: 'not_dispatched', effect: 'not_dispatched', traceId: trace.id });
      await trace.record('task_failed', { code: capCheck.code, stopReason: 'error', effect: 'not_dispatched', message: capCheck.message, elapsedMs }).catch(() => {});
      await appendDesktopTraceIndex(config.traceRoot, {
        traceId: trace.id,
        ...traceCtx,
        tool: 'desktop_task',
        ok: false,
        completed: false,
        stopReason: 'error',
        elapsedMs,
        ...(operationId ? { operationId } : {}),
        ...(targetApp ? { targetApp } : {}),
        goal: resolvedGoal.slice(0, 120),
        errorCode: capCheck.code,
        errorSummary: capCheck.message.slice(0, 180),
      }).catch(() => {});
      trace.markIndexed?.();
      return errResult(capCheck.code, capCheck.message, { traceId: trace.id, effect: 'not_dispatched' });
    }
  }
  await trace.record('task_started', {
    goal: resolvedGoal,
    targetApp,
    targetWindowId,
    displayId,
    background,
    fidelity: effectiveFidelity,
    groundingMode,
    guideMode,
    showIndicator,
    readOnly,
    maxSteps,
    recordVideo: Boolean(recordVideo),
    model: effectiveConfig.route,
    speedTier: modelProfile.effectiveTier,
    inputSource: normalizedInput.inputSource,
  });

  const progressToken = extra?._meta?.progressToken;
  let progressSeq = 0;
  let lastProgressAt = performance.now();
  const notifyProgress = message => {
    if (progressToken === undefined || typeof extra?.sendNotification !== 'function') return;
    void extra.sendNotification({
      method: 'notifications/progress',
      params: { progressToken, progress: ++progressSeq, message },
    }).catch(() => {});
  };
  const heartbeat = setInterval(() => {
    const stalledMs = Math.round(performance.now() - lastProgressAt);
    notifyProgress(stalledMs >= 10_000
      ? `Desktop task is running (no progress for ${Math.round(stalledMs / 1000)}s)`
      : 'Desktop task is running');
  }, 7000);
  heartbeat.unref?.();

  let taskDispatched = false;
  try {
    authToken = modelProfile.gatewayAuthToken
      ? modelProfile.gatewayAuthToken
      : (modelProfile.credentialSettings && modelProfile.credentialSettings !== config.credentialSettings
        ? await resolveGatewayAuthToken(effectiveConfig, { ...process.env, AAP_GATEWAY_AUTH_TOKEN: '', AAP_COMPUTER_USE_AUTH_TOKEN: '' }, extra?.signal)
        : await resolveGatewayAuthToken(effectiveConfig, process.env, extra?.signal));
    const runTaskBody = () => runDesktopAgentTask({
      helper,
      config: effectiveConfig,
      authToken,
      resolveEscalationConfig,
      trace,
      goal: resolvedGoal,
      verify,
      requireVerification,
      targetApp,
      targetWindowId,
      strictAppScope,
      displayId,
      background,
      fidelity: effectiveFidelity,
      groundingMode,
      guideMode,
      showIndicator,
      readOnly,
      maxSteps,
      timeoutMs,
      recordVideo,
      signal: extra?.signal,
      onBeforeFirstMutation: () => {
        if (taskDispatched) return;
        if (!isReadOnlyTask && operationId) {
          markDesktopOperationDispatching({ operationId, traceId: trace.id });
        }
        taskDispatched = true;
      },
      onProgress: ev => {
        lastProgressAt = performance.now();
        if (ev?.kind === 'tool_start' && ev.tool) {
          notifyProgress(`Desktop step ${ev.step}: ${ev.tool}`);
        }
      },
    });
    // readOnly 允许物理 scroll，因此统一持跨进程桌面独占锁防止与并发任务冲突
    const result = await withDesktopExclusiveLease(`desktop_task:${targetApp || 'desktop'}`, {
      signal: extra?.signal,
      waitTimeoutMs: Math.min(timeoutMs, 30_000),
    }, runTaskBody);

    const ok = !result.error && result.completed === true;
    const { completionStatus, effect: taskEffect } = result;
    const stopReason = result.stopReason ?? (ok
      ? 'completed'
      : result.blocked === 'sensitive' || result.error?.code === 'SENSITIVE_WINDOW_BLOCKED'
        ? 'sensitive_blocked'
        : result.blocked === 'permission'
          ? 'permission_blocked'
          : result.blocked === 'user_cancelled'
            ? 'user_cancelled'
            : result.blocked && result.blocked !== 'none'
              ? `blocked:${result.blocked}`
              : result.error?.code === 'ABORT_ERR' || /timeout|aborted/i.test(String(result.error?.message || ''))
                ? 'timeout' : 'error');
    const errorSummary = !ok
      ? String(result.error?.message || result.answer || (result.blocked && result.blocked !== 'none' ? `blocked:${result.blocked}` : 'task incomplete'))
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 180)
      : undefined;
    const errorCode = !ok
      ? (result.error?.code
        || (stopReason === 'sensitive_blocked'
          ? 'SENSITIVE_WINDOW_BLOCKED'
          : (result.blocked && result.blocked !== 'none'
            ? `BLOCKED_${String(result.blocked).toUpperCase()}`
            : (result.stopReason?.toUpperCase() || 'DESKTOP_TASK_FAILED'))))
      : undefined;
    const elapsedMs = result.timings?.totalMs ?? Math.round(performance.now() - taskStartedAt);
    const takeoverRecovery = errorCode === 'HUMAN_TAKEOVER_DETECTED' || errorCode === 'BLOCKED_HUMAN_TAKEOVER'
      ? defaultDesktopRecovery(errorCode)
      : undefined;
    const receipt = {
      completionStatus, stopReason, effect: taskEffect,
      ...(result.verifiedBy && { verifiedBy: result.verifiedBy }),
      ...(errorCode && { errorCode }),
    };
    if (operationId && !isReadOnlyTask) {
      upsertDesktopOperation({
        operationId,
        target: targetApp || 'desktop',
        state: taskEffect,
        effect: taskEffect,
        traceId: trace.id,
      });
    }
    const finalSummary = trace.summarize?.(elapsedMs);
    await appendDesktopTraceIndex(config.traceRoot, {
      traceId: trace.id,
      ...traceCtx,
      tool: 'desktop_task',
      ok,
      completed: result.completed,
      blocked: result.blocked,
      ...receipt,
      targetApp,
      ...(operationId ? { operationId } : {}),
      goal: resolvedGoal.slice(0, 120),
      steps: result.steps,
      modelRequests: result.modelRequests,
      model: effectiveConfig.route,
      elapsedMs,
      ...(finalSummary ? {
        breakdownMs: finalSummary.breakdownMs,
        targeting: finalSummary.counts?.targeting,
        tokens: finalSummary.usage,
        anomalyTags: finalSummary.anomalyTags,
      } : {}),
      ...(errorSummary && { errorSummary }),
      recordingPath: result.recording?.path,
    }).catch(() => {});
    trace.markIndexed?.();

    const images = [];
    if (returnImages && result.screenshots?.length > 0) {
      const lastShot = result.screenshots[result.screenshots.length - 1];
      const bytes = await readFile(lastShot.path).catch(() => null);
      if (bytes) {
        images.push({ base64: bytes.toString('base64'), mimeType: lastShot.mimeType || 'image/png' });
      }
    }

    const enrichedResult = {
      ...result,
      ...(takeoverRecovery && result.error
        ? { error: { ...result.error, recovery: takeoverRecovery } }
        : {}),
      ...(takeoverRecovery ? { recovery: takeoverRecovery } : {}),
      speedTier: modelProfile.effectiveTier,
      model: effectiveConfig.route,
      ...(normalizedInput.inputSource === 'voice'
        ? { inputSource: 'voice', resolvedGoal, sttLatencyMs: normalizedInput.sttLatencyMs }
        : {}),
      ...receipt,
      ...(operationId ? { operationId } : {}),
    };
    if (enrichedResult.error) {
      return {
        isError: true,
        structuredContent: enrichedResult,
        content: [
          { type: 'text', text: JSON.stringify(enrichedResult) },
          ...images.map(img => ({ type: 'image', mimeType: img.mimeType, data: img.base64 })),
        ],
      };
    }

    return okResult(enrichedResult, images);
  } catch (err) {
    const isAbort = err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || /aborted|timeout/i.test(String(err?.message || ''));
    const stopReason = isAbort ? 'timeout' : 'error';
    const elapsedMs = Math.round(performance.now() - taskStartedAt);
    const effect = taskDispatched ? 'unknown' : 'not_dispatched';
    const completionStatus = taskDispatched ? 'unknown' : 'incomplete';
    if (operationId && !isReadOnlyTask) {
      upsertDesktopOperation({
        operationId,
        target: targetApp || 'desktop',
        state: effect === 'not_dispatched' ? 'not_dispatched' : 'unknown',
        effect,
        traceId: trace.id,
      });
    }
    await trace.record('task_failed', { code: err.code, stopReason, effect, message: err.message, elapsedMs }).catch(() => {});
    const partialSummary = await Promise.resolve().then(() => trace.summarize?.()).catch(() => null);
    const partialSteps = partialSummary?.counts?.actionCount ?? partialSummary?.counts?.modelRequests ?? 0;
    const gatewayUnavailable = !isAbort && isGatewayUnavailableError(err);
    const errCode = gatewayUnavailable
      ? 'L2_GATEWAY_UNAVAILABLE'
      : (err.code || (isAbort ? 'DESKTOP_TASK_TIMEOUT' : 'DESKTOP_TASK_FAILED'));
    await appendDesktopTraceIndex(config.traceRoot, {
      traceId: trace.id,
      ...traceCtx,
      tool: 'desktop_task',
      ok: false,
      completed: false,
      stopReason,
      completionStatus,
      effect,
      elapsedMs: partialSummary?.totalMs || elapsedMs,
      steps: partialSteps,
      ...(operationId ? { operationId } : {}),
      ...(partialSummary ? {
        breakdownMs: partialSummary.breakdownMs,
        targeting: partialSummary.counts?.targeting,
        tokens: partialSummary.usage,
        anomalyTags: partialSummary.anomalyTags,
      } : {}),
      errorCode: errCode,
      errorSummary: String(err.message || err).replace(/\s+/g, ' ').trim().slice(0, 180),
      targetApp,
      goal: (resolvedGoal || '').slice(0, 120),
    }).catch(() => {});
    trace.markIndexed?.();
    return errResult(errCode, err.message, {
      traceId: trace.id,
      effect,
      completionStatus,
      stopReason,
      errorCode: errCode,
      completed: false,
      ...(gatewayUnavailable ? { recovery: L2_GATEWAY_FALLBACK_RECOVERY } : {}),
    });
  } finally {
    clearInterval(heartbeat);
    if (!trace.isIndexed?.()) {
      const elapsedMs = Math.round(performance.now() - taskStartedAt);
      const partialSummary = await Promise.resolve().then(() => trace.summarize?.()).catch(() => null);
      await appendDesktopTraceIndex(config.traceRoot, {
        traceId: trace.id,
        ...traceCtx,
        tool: 'desktop_task',
        ok: false,
        completed: false,
        stopReason: 'aborted',
        elapsedMs: partialSummary?.totalMs || elapsedMs,
        steps: partialSummary?.counts?.actionCount ?? partialSummary?.counts?.modelRequests ?? 0,
        ...(operationId ? { operationId } : {}),
        errorCode: 'DESKTOP_TASK_ABORTED',
        targetApp,
        goal: (resolvedGoal || '').slice(0, 120),
      }).catch(() => {});
      trace.markIndexed?.();
    }
  }
  });
});

// 5. desktop_guide: 实时屏幕透明鼠标穿透引导浮层（支持 Onboarding 引导与人机协作）
const guideMarkerSchema = z.object({
  box: regionSchema.describe('Normalized 0-1000 bounding box on target display/window.'),
  step: z.string().max(24).optional().describe('Step badge label (e.g. "1").'),
  title: z.string().max(120).optional().describe('Short onboarding headline.'),
  instruction: z.string().max(300).optional().describe('Detailed user instruction.'),
  style: z.enum(['action', 'focus', 'warning', 'ok']).optional(),
});

server.registerTool('desktop_guide', {
  title: 'Desktop Live Guide Overlay',
  description: 'Display or clear real-time click-through onboarding highlight boxes and instruction cards directly on the live desktop screen (zero memory access, zero input injection, safe for games and elevated windows).',
  inputSchema: {
    action: z.enum(['show', 'clear', 'status']),
    displayId: z.number().int().optional().describe('Target displayId to draw the overlay on.'),
    windowId: z.number().int().optional().describe('Optional target windowId bounds.'),
    markers: z.array(guideMarkerSchema).min(1).max(12).optional().describe('Guide markers to display when action="show".'),
    banner: z.string().max(300).optional().describe('Optional bottom banner text.'),
  },
}, async ({ action, displayId, windowId, markers, banner }, extra) => {
  const started = performance.now();
  const traceCtx = extractTraceContextFromMeta(extra?._meta);
  const trace = await createDesktopTrace(config.traceRoot, { tool: 'desktop_guide', ...traceCtx });
  return await activeTraceStorage.run(trace, async () => {
  try {
    const health = await helper.call('health').catch(() => null);
    const capCheck = checkPlatformCapability(health?.platform || process.platform, 'liveGuideOverlay', `desktop_guide(${action})`);
    if (!capCheck.ok) {
      const elapsedMs = Math.round(performance.now() - started);
      await trace.record('desktop_guide_error', { action, code: capCheck.code, message: capCheck.message, elapsedMs }).catch(() => {});
      await appendDesktopTraceIndex(config.traceRoot, {
        traceId: trace.id,
        ...traceCtx,
        tool: 'desktop_guide',
        action,
        ok: false,
        elapsedMs,
        errorCode: capCheck.code,
        errorSummary: capCheck.message.slice(0, 180),
      }).catch(() => {});
      return errResult(capCheck.code, capCheck.message, { traceId: trace.id });
    }
    let res;
    if (action === 'show') {
      if (!markers?.length) {
        const elapsedMs = Math.round(performance.now() - started);
        await trace.record('desktop_guide_error', { action, code: 'INVALID_PARAMS', elapsedMs }).catch(() => {});
        await appendDesktopTraceIndex(config.traceRoot, {
          traceId: trace.id,
          ...traceCtx,
          tool: 'desktop_guide',
          action,
          ok: false,
          elapsedMs,
          errorCode: 'INVALID_PARAMS',
          errorSummary: 'desktop_guide(show) requires non-empty markers.',
        }).catch(() => {});
        return errResult('INVALID_PARAMS', 'desktop_guide(show) requires non-empty markers.', { traceId: trace.id });
      }
      res = await helper.call('guide_show', {
        ...(displayId !== undefined ? { displayId } : {}),
        ...(windowId !== undefined ? { windowId } : {}),
        markers,
        ...(banner ? { banner } : {}),
      });
    } else if (action === 'clear') {
      res = await helper.call('guide_clear', {});
    } else {
      res = await helper.call('guide_status', {});
    }
    const elapsedMs = Math.round(performance.now() - started);
    await trace.record('desktop_guide', { action, markerCount: markers?.length ?? 0, result: res, elapsedMs });
    await appendDesktopTraceIndex(config.traceRoot, {
      traceId: trace.id,
      ...traceCtx,
      tool: 'desktop_guide',
      action,
      ok: true,
      elapsedMs,
    }).catch(() => {});
    return okResult({ traceId: trace.id, ok: true, result: res });
  } catch (err) {
    const elapsedMs = Math.round(performance.now() - started);
    await trace.record('desktop_guide_error', { action, code: err.code, message: err.message, elapsedMs }).catch(() => {});
    await appendDesktopTraceIndex(config.traceRoot, {
      traceId: trace.id,
      ...traceCtx,
      tool: 'desktop_guide',
      action,
      ok: false,
      elapsedMs,
      errorCode: err.code || 'DESKTOP_GUIDE_FAILED',
      errorSummary: String(err.message || err).slice(0, 180),
    }).catch(() => {});
    return errResult(err.code || 'DESKTOP_GUIDE_FAILED', err.message, { traceId: trace.id });
  }
  });
});

// 6. desktop_trace: 只读核对轨迹与统一索引列表
server.registerTool('desktop_trace', {
  title: 'Desktop Trace',
  description: 'Read sanitized desktop automation trace events by traceId, or omit traceId to list recent indexed traces from traces/index.jsonl.',
  inputSchema: {
    traceId: z.string().min(8).max(80).optional().describe('Specific traceId to read; omit to list recent traces.'),
    limit: z.number().int().min(1).max(500).optional(),
    tool: z.enum(['desktop_task', 'desktop_inspect', 'desktop_act', 'desktop_batch', 'desktop_windows', 'desktop_guide']).optional().describe('Optional tool filter when listing traces.'),
    onlyFailed: z.boolean().optional().describe('When listing traces, only return failed or incomplete runs.'),
  },
}, async ({ traceId, limit = 100, tool, onlyFailed = false }) => {
  try {
    if (!traceId) {
      const list = await listDesktopTraces(config.traceRoot, { limit: Math.min(limit, 200), tool, onlyFailed });
      return okResult(list);
    }
    const data = await readDesktopTrace(config.traceRoot, traceId, limit);
    return okResult(data);
  } catch (err) {
    return errResult('TRACE_READ_FAILED', err.message);
  }
});

let unexpectedErrorCount = 0;
let unexpectedErrorWindowStart = Date.now();
const handleUnexpectedProcessError = (kind, err) => {
  const now = Date.now();
  if (now - unexpectedErrorWindowStart > 60_000) {
    unexpectedErrorWindowStart = now;
    unexpectedErrorCount = 0;
  }
  unexpectedErrorCount += 1;
  process.stderr.write(`[aap_computer_use] ${kind} (#${unexpectedErrorCount}): ${err?.stack || err}\n`);
  if (unexpectedErrorCount >= 10) {
    process.stderr.write('[aap_computer_use] Too many unexpected errors in 60s; exiting for supervisor restart.\n');
    void shutdown().finally(() => process.exit(1));
  }
};
process.on('unhandledRejection', reason => handleUnexpectedProcessError('unhandledRejection', reason));
process.on('uncaughtException', err => handleUnexpectedProcessError('uncaughtException', err));

const shutdown = async () => {
  clearInterval(desktopGcTimer);
  destroySharedMessageAgents();
  await helper.close().catch(() => {});
};
process.once('SIGINT', () => { void shutdown().finally(() => process.exit(0)); });
process.once('SIGTERM', () => { void shutdown().finally(() => process.exit(0)); });
process.once('beforeExit', () => { void shutdown(); });
process.stdin.once('end', () => { void shutdown(); });

const transport = new StdioServerTransport();
await server.connect(transport);
