import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { MACOS_AX_DEPTH, getDesktopPlatformCapabilities } from './platform.mjs';
import {
  HUMAN_INTERRUPT_THRESHOLD_PX,
  checkFocusScope,
  checkSensitiveWindow,
  checkWindowGuard,
  createBackgroundForegroundRequiredError,
  createHumanTakeoverStateMachine,
  detectHumanTakeover,
  evaluateBackgroundAction,
  evaluateBackgroundHelperCall,
  findOwnedForegroundWindow,
  isAppRestrictionEnabled,
  matchesAppName,
  normalizedToLogical,
  sanitizeActionForTrace,
} from './safety-guard.mjs';
import {
  INTERNAL_DESKTOP_TOOLS,
  boundsToNormalizedBox,
  buildDesktopSystemPrompt,
  resolveAdaptiveCaptureSpec,
} from './tools-schema.mjs';
import {
  MAX_RETAINED_IMAGES,
  callMessagesApi,
  formatElementsSummary,
  pruneMessageImages,
} from './vlm-client.mjs';
import { encodeDesktopRecording, normalizeDesktopRecordVideo } from './video-recorder.mjs';
import { formatAxVerificationBanner, selectObserveStrategy, verifyDesktopAxOutcome } from './desktop-observation.mjs';
import { DESKTOP_CORE_TOOL_NAMES, classifyTaskRoute } from '../shared/decision-router.mjs';
import { sanitizeToolInputKeys, warmGatewayConnection } from '../shared/messages-client.mjs';
import { sanitizeTraceText } from '../shared/trace-engine.mjs';

function countImagesInMessages(messages) {
  let count = 0;
  for (const m of messages || []) {
    if (!Array.isArray(m?.content)) continue;
    for (const b of m.content) {
      if (b?.type === 'image') count += 1;
      else if (b?.type === 'tool_result' && Array.isArray(b.content)) {
        for (const sub of b.content) {
          if (sub?.type === 'image') count += 1;
        }
      }
    }
  }
  return count;
}

function parseFiniteNumber(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}

const KNOWN_DESKTOP_ACTION_KEYS = new Set([
  'type', 'action', 'op', 'elementId', 'element_id', 'targetId', 'target_id', 'ref', 'id',
  'x', 'y', 'endX', 'endY', 'coordinate', 'coordinates', 'point', 'coords', 'position', 'start', 'end',
  'text', 'value', 'keys', 'key', 'button', 'clickType', 'deltaX', 'deltaY', 'durationMs',
  'submit', 'clearFirst', 'appName', 'app_name', 'app', 'windowId', 'window_id', 'axAction', 'targetState', 'target_state', 'state',
]);

/**
 * 归一化不同模型在 desktop 单步动作或 act_batch 中常用的参数别名，保持原有合法输入零改动。
 */
export function normalizeDesktopActionItem(rawItem, defaultType = undefined) {
  if (!rawItem || typeof rawItem !== 'object') {
    return defaultType ? { type: defaultType } : {};
  }
  rawItem = sanitizeToolInputKeys(rawItem);
  const out = { ...rawItem };
  for (const [k, v] of Object.entries(rawItem)) {
    if (!KNOWN_DESKTOP_ACTION_KEYS.has(k) && /\s/.test(k)) {
      const base = k.split(/\s+/)[0].replace(/[:;?,]+$/g, '');
      if (KNOWN_DESKTOP_ACTION_KEYS.has(base) && out[base] === undefined) {
        out[base] = v;
      }
    }
  }
  const rawType = typeof out.type === 'string' && out.type.trim()
    ? out.type
    : (typeof out.action === 'string' && out.action.trim()
      ? out.action
      : (typeof out.op === 'string' && out.op.trim() ? out.op : defaultType));
  if (typeof rawType === 'string' && rawType.trim()) {
    out.type = rawType.trim().toLowerCase();
  }

  if (typeof out.elementId !== 'string' || !out.elementId.trim() || /^(undefined|null|none)$/i.test(out.elementId.trim())) {
    const aliasEl = out.element_id
      ?? out.targetId
      ?? out.target_id
      ?? out.ref
      ?? (typeof out.id === 'string' && /^[et]\d+$/i.test(out.id.trim()) ? out.id : undefined);
    if (typeof aliasEl === 'string' && aliasEl.trim() && !/^(undefined|null|none)$/i.test(aliasEl.trim())) {
      out.elementId = aliasEl.trim();
    } else {
      delete out.elementId;
    }
  } else {
    out.elementId = out.elementId.trim();
  }

  let nx = parseFiniteNumber(out.x);
  let ny = parseFiniteNumber(out.y);
  if (nx === undefined || ny === undefined) {
    const pair = out.coordinate ?? out.coordinates ?? out.point ?? out.coords ?? out.position;
    if (Array.isArray(pair) && pair.length >= 2) {
      const px = parseFiniteNumber(pair[0]);
      const py = parseFiniteNumber(pair[1]);
      if (px !== undefined && py !== undefined) {
        nx = nx ?? px;
        ny = ny ?? py;
      }
    } else if (pair && typeof pair === 'object') {
      const px = parseFiniteNumber(pair.x);
      const py = parseFiniteNumber(pair.y);
      if (px !== undefined && py !== undefined) {
        nx = nx ?? px;
        ny = ny ?? py;
      }
    }
  }
  if (nx !== undefined) out.x = nx;
  if (ny !== undefined) out.y = ny;

  if (typeof out.appName !== 'string' || !out.appName.trim()) {
    const aliasApp = out.app_name ?? out.app;
    if (typeof aliasApp === 'string' && aliasApp.trim()) out.appName = aliasApp.trim();
  }
  const winId = parseFiniteNumber(out.windowId ?? out.window_id);
  if (winId !== undefined) out.windowId = winId;

  if (out.text === undefined && typeof out.value === 'string') {
    out.text = out.value;
  }
  if (out.targetState === undefined) {
    const rawState = out.target_state ?? out.state;
    if (typeof rawState === 'string') {
      const lowered = rawState.trim().toLowerCase();
      if (lowered === 'on' || lowered === 'off') out.targetState = lowered;
    }
  }
  if (!Array.isArray(out.keys) && typeof out.key === 'string' && out.key.trim()) {
    out.keys = [out.key.trim()];
  }
  return out;
}

function compactElementMeta(el) {
  if (!el || typeof el !== 'object') return undefined;
  return {
    id: el.id,
    ...(el.role ? { role: el.role } : {}),
    ...(el.title ? { title: sanitizeTraceText(String(el.title), 60) } : {}),
    ...(el.bounds ? { bounds: el.bounds } : {}),
  };
}

function matchesResult(a11y, { text, title }) {
  // Windows clips at 120 code units; macOS uses a trailing ellipsis for clipped text.
  if (a11y?.truncated || [text, title].some(field => field && (field.length >= 120 || field.endsWith('…')))) return false;
  const matches = a11y?.elements?.filter(el => !el.sensitive && el.bounds?.width > 0 && el.bounds?.height > 0
    && (title ? el.title === title : [el.title, el.value].includes(text)));
  return matches?.length === 1 && (!title || matches[0].value === text);
}

async function hasPngHeader(file) {
  const handle = await open(file, 'r');
  try {
    const header = Buffer.alloc(24);
    const { bytesRead } = await handle.read(header);
    return bytesRead === header.length && header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      && header.toString('ascii', 12, 16) === 'IHDR'
      && header.readUInt32BE(16) > 0 && header.readUInt32BE(20) > 0;
  } finally {
    await handle.close();
  }
}

function isElevatedFocusLockError(err) {
  if (!err) return false;
  return err.code === 'FOREGROUND_LOCKED_BY_ELEVATED_WINDOW'
    || /FOREGROUND_LOCKED_BY_ELEVATED_WINDOW/.test(String(err.message || ''));
}

function buildElevatedFocusLockAnswer(err) {
  const detail = String(err?.message || 'Foreground is held by an elevated window.');
  return `${detail} Windows UIPI 阻止普通权限进程切换前台焦点或注入输入。建议先最小化/切离管理员权限窗口后重试，或改用 guideMode: "copilot" 人机协作引导模式。`;
}

// macOS 常见系统应用中英文名称映射（用户/模型传中文名如「计算器」时，open -a 需要英文 bundle 名）
const MACOS_APP_ALIASES = new Map([
  ['计算器', 'Calculator'],
  ['访达', 'Finder'],
  ['终端', 'Terminal'],
  ['备忘录', 'Notes'],
  ['日历', 'Calendar'],
  ['邮件', 'Mail'],
  ['信息', 'Messages'],
  ['音乐', 'Music'],
  ['照片', 'Photos'],
  ['预览', 'Preview'],
  ['文本编辑', 'TextEdit'],
  ['活动监视器', 'Activity Monitor'],
  ['系统设置', 'System Settings'],
  ['系统偏好设置', 'System Settings'],
  ['提醒事项', 'Reminders'],
  ['地图', 'Maps'],
  ['时钟', 'Clock'],
  ['天气', 'Weather'],
  ['语音备忘录', 'Voice Memos'],
  ['快捷指令', 'Shortcuts'],
  ['微信', 'WeChat'],
  ['飞书', 'Feishu'],
]);

// Windows 常见系统与主流桌面应用中英文/进程名映射（适配 Win32 进程名与窗口标题匹配）
const WINDOWS_APP_ALIASES = new Map([
  ['计算器', ['CalculatorApp', 'Calculator']],
  ['记事本', ['notepad', 'Notepad']],
  ['画图', ['mspaint', 'Paint']],
  ['文件资源管理器', ['explorer', 'Explorer']],
  ['资源管理器', ['explorer', 'Explorer']],
  ['终端', ['WindowsTerminal', 'PowerShell']],
  ['Windows 终端', ['WindowsTerminal']],
  ['命令提示符', ['Command Prompt']],
  ['任务管理器', ['Taskmgr']],
  ['设置', ['SystemSettings', 'Settings']],
  ['系统设置', ['SystemSettings', 'Settings']],
  ['照片', ['Photos', 'Microsoft.Photos']],
  ['浏览器', ['msedge', 'Microsoft Edge']],
  ['Edge', ['msedge', 'Microsoft Edge']],
  ['Chrome', ['chrome', 'Google Chrome']],
  ['谷歌浏览器', ['chrome', 'Google Chrome']],
  ['微信', ['WeChat', 'Weixin']],
  ['飞书', ['Feishu', 'Lark']],
  ['企微', ['WXWork']],
  ['企业微信', ['WXWork']],
  ['钉钉', ['DingTalk']],
]);

const MACOS_APP_ALIASES_CI = new Map([...MACOS_APP_ALIASES.entries()].map(([k, v]) => [k.toLowerCase(), v]));
const WINDOWS_APP_ALIASES_CI = new Map([...WINDOWS_APP_ALIASES.entries()].map(([k, v]) => [k.toLowerCase(), v]));

/**
 * Desktop helper RPC boundary. Marks dispatch only after scope/argument checks pass,
 * and in strict background mode rejects non-background perform_action calls fail-closed.
 */
const PHYSICAL_INPUT_ACTIONS = new Set([
  'move', 'click', 'double_click', 'right_click', 'drag', 'drag_path',
  'scroll', 'key_press', 'key_down', 'key_up', 'key_hold', 'hotkey', 'type_text',
  'mouse_down', 'mouse_up', 'mouse_move_relative',
]);

export function createDesktopHelperFacade(client, { background = false, onBeforeFirstMutation, getExpectedFocusWindowId } = {}) {
  let dispatchStarted = false;
  return {
    get dispatchStarted() { return dispatchStarted; },
    onEvent: client.onEvent?.bind(client),
    async call(method, params, options) {
      if (background && method === 'perform_action') {
        const verdict = evaluateBackgroundHelperCall(method, params);
        if (!verdict.ok) {
          const action = params?.action;
          throw createBackgroundForegroundRequiredError(
            action || 'perform_action',
            'helper boundary blocked a non-background action in strict background mode',
            { reason: action || 'perform_action', category: 'foreground_only' },
          );
        }
      }
      if (!dispatchStarted && method === 'perform_action'
        && !['clipboard_read', 'wait', 'wait_for_visual', 'wait_for_settle'].includes(params.action)) {
        onBeforeFirstMutation?.();
        dispatchStarted = true;
      }
      // Foreground mode only: attach the currently authorized target window so the native helper
      // rechecks focus immediately before any physical CGEvent input and aborts on mismatch.
      let dispatchedParams = params;
      if (!background && method === 'perform_action' && params && typeof params === 'object'
        && PHYSICAL_INPUT_ACTIONS.has(params.action)
        && params.expectedWindowId === undefined && params.expectedPid === undefined
        && typeof getExpectedFocusWindowId === 'function') {
        const expected = getExpectedFocusWindowId();
        if (typeof expected === 'number' && Number.isFinite(expected)) {
          dispatchedParams = { ...params, expectedWindowId: expected };
        }
      }
      return client.call(method, dispatchedParams, options);
    },
  };
}

export function resolveDesktopAppCandidates(appName, platform = process.platform) {
  const trimmed = String(appName ?? '').trim();
  if (!trimmed) return [];
  const list = [trimmed];
  const key = trimmed.toLowerCase();
  if (platform === 'darwin') {
    const mapped = MACOS_APP_ALIASES_CI.get(key);
    if (mapped && !list.includes(mapped)) list.push(mapped);
  } else if (platform === 'win32') {
    const mapped = WINDOWS_APP_ALIASES_CI.get(key);
    if (mapped) {
      for (const alias of mapped) {
        if (!list.includes(alias)) list.push(alias);
      }
    }
  }
  return list;
}

function compactA11yStateSignature(a11y) {
  if (!a11y || !Array.isArray(a11y.elements)) return '';
  return a11y.elements
    .slice(0, 80)
    .map(el => `${el.id}|${el.role}|${el.title || ''}|${el.value || ''}|${el.toggleState || ''}|${el.isSelected ? 1 : 0}|${el.expandCollapseState || ''}|${el.focused ? 1 : 0}`)
    .join(';');
}

export async function runDesktopAgentTask({
  helper: client,
  config,
  authToken,
  resolveEscalationConfig = null,
  trace,
  goal,
  verify,
  requireVerification = false,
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
  screenshotDir,
  recordVideo = null,
  signal,
  onProgress,
  onBeforeFirstMutation,
}) {
  const backgroundErrorForVerdict = verdict => {
    const err = new Error(verdict.message);
    err.code = verdict.code;
    err.action = verdict.action;
    err.reason = verdict.reason;
    err.category = verdict.category;
    err.foregroundOnly = true;
    err.effect = 'not_dispatched';
    return err;
  };

  // Move the ledger to dispatching only after scope and argument checks, at the helper boundary.
  const helper = createDesktopHelperFacade(client, {
    background,
    onBeforeFirstMutation,
    getExpectedFocusWindowId: () => effectiveWindowId ?? latestWinSnap?.focusedWindowId,
  });

  const recConfig = normalizeDesktopRecordVideo(
    recordVideo,
    path.join(config.stateDir || path.dirname(config.screenshotRoot), 'recordings'),
  );
  if (background && (guideMode !== 'off' || recConfig)) {
    const feature = guideMode !== 'off' ? `guideMode="${guideMode}"` : 'recordVideo';
    throw createBackgroundForegroundRequiredError(
      feature,
      `strict background mode does not support guide overlays or video recording (${feature})`,
      { reason: 'foreground_only_feature', category: guideMode !== 'off' ? 'guide_overlay' : 'screen_recording' },
    );
  }
  const effectiveShowIndicator = background ? false : showIndicator;

  const startedAt = performance.now();
  const userAbortController = new AbortController();
  const takeoverMachine = createHumanTakeoverStateMachine();
  let humanTakeoverSnapshot = null;
  let foregroundRequiredObserved = false;
  let a11yElementsObserved = 0;
  let lastObservationA11yCount = null;
  let userAbortedReason = null;
  let revokedByHuman = false;
  let helperCapabilities = {};
  let latestDirtyRegions = [];
  const userNextWaiters = new Set();
  const currentGroundingSummary = () => {
    const a11yEnabled = groundingMode !== 'vision';
    const screenOnly = !a11yEnabled || lastObservationA11yCount === 0;
    return { mode: groundingMode, a11yEnabled, a11yElementsObserved, screenOnly };
  };
  const takeoverSummary = extra => {
    const snap = takeoverMachine.snapshot();
    return {
      state: snap.state,
      epoch: snap.epoch,
      reason: snap.takeover?.reason ?? 'human_takeover',
      source: snap.takeover?.source ?? 'helper_event',
      requiresReobservationToResume: true,
      resume: 'Start a new desktop_task; it must re-observe before dispatching any new action plan.',
      ...extra,
    };
  };
  const unsubscribeEvents = typeof helper.onEvent === 'function'
    ? helper.onEvent(ev => {
        if (ev?.event === 'user_abort') {
          userAbortedReason = ev.reason || 'user';
          userAbortController.abort(new Error(`User aborted Computer Use (${userAbortedReason})`));
        } else if (ev?.event === 'safety_revoked') {
          revokedByHuman = Boolean(ev.humanTakeover);
          userAbortedReason = ev.reason || 'safety_revoked';
          if (revokedByHuman) {
            takeoverMachine.claimTakeover({ reason: userAbortedReason, source: 'helper_event' });
            humanTakeoverSnapshot = takeoverSummary();
          }
          userAbortController.abort(new Error(`Safety revoked Computer Use (${userAbortedReason})`));
        } else if (ev?.event === 'user_next') {
          for (const resolve of userNextWaiters) resolve(ev.reason || 'hotkey');
          userNextWaiters.clear();
        }
      })
    : () => {};

  const deadline = AbortSignal.any([
    ...(signal ? [signal] : []),
    userAbortController.signal,
    AbortSignal.timeout(timeoutMs),
  ]);

  const effectiveReadOnly = readOnly || guideMode === 'copilot';
  let fullTools = effectiveReadOnly
    ? INTERNAL_DESKTOP_TOOLS.filter(t => [
        'list_windows', 'observe', 'switch_display', 'scroll', 'wait', 'wait_for', 'clipboard', 'annotate', 'recording',
        ...(guideMode !== 'off' ? ['guide_step'] : []),
        'finish',
      ].includes(t.name))
    : (guideMode === 'off'
        ? INTERNAL_DESKTOP_TOOLS.filter(t => t.name !== 'guide_step')
        : INTERNAL_DESKTOP_TOOLS);
  if (guideMode === 'copilot') {
    fullTools = fullTools.filter(t => !['scroll', 'clipboard'].includes(t.name));
  }
  if (!recConfig) {
    fullTools = fullTools.filter(t => t.name !== 'recording');
  }
  const taskRoute = classifyTaskRoute({
    domain: 'desktop',
    goal,
    readOnly: effectiveReadOnly,
    highVisualFidelity: fidelity === 'high',
    groundingMode,
    guideMode,
    recordVideo: Boolean(recConfig),
    speedTier: fidelity === 'high' ? 'accurate' : fidelity === 'fast' ? 'fast' : 'auto',
  });
  let activeTools = (!effectiveReadOnly && taskRoute.toolset === 'core' && process.env.AAP_DYNAMIC_TOOLSET !== '0')
    ? fullTools.filter(t => DESKTOP_CORE_TOOL_NAMES.includes(t.name))
    : fullTools;
  const usingCoreToolset = activeTools.length < fullTools.length;
  let activeThinking = config.thinking;
  let activeGatewayUrl = config.gatewayUrl;
  let activeAuthToken = authToken;
  let activeRoute = config.route;
  let activeProtocol = config.protocol;
  let activeProviderSort = config.providerSort;
  let escalatedModelActive = false;
  let promotedToFullTools = !usingCoreToolset;

  let expectedCursor = null;
  let latestCapture = null;
  let latestFullCaptureBounds = null;
  let latestViewBounds = null;
  let latestA11y = null;
  let latestOcrElements = [];
  let latestWinSnap = null;
  let platformCaps = getDesktopPlatformCapabilities(process.platform).capabilities;
  let overlayShownByTask = false;
  let stepCount = 0;
  let modelRequests = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  const screenshots = [];
  const annotatedShots = [];
  const actionLog = [];
  const allowedApps = targetApp ? resolveDesktopAppCandidates(targetApp) : [];
  let effectiveWindowId = targetWindowId;
  let ownedWindowAnchorId;
  let effectiveDisplayId = displayId;
  let lastActionErrorStreak = 0;
  let lastToolWasPlainObserve = false;
  let lastPhysicalClick = null;
  const emptyA11yStreakByWindow = new Map();
  const latestA11yByWindow = new Map();
  const saveWindowObservationCache = (winId, entry) => {
    if (typeof winId !== 'number' || !entry?.a11y) return;
    if (latestA11yByWindow.has(winId)) latestA11yByWindow.delete(winId);
    latestA11yByWindow.set(winId, entry);
    while (latestA11yByWindow.size > 6) {
      const oldestKey = latestA11yByWindow.keys().next().value;
      latestA11yByWindow.delete(oldestKey);
    }
  };
  const restoreWindowObservationCache = winId => {
    if (typeof winId !== 'number') return false;
    const cached = latestA11yByWindow.get(winId);
    if (!cached?.a11y) return false;
    latestA11y = cached.a11y;
    latestOcrElements = cached.ocrElements ?? [];
    if (cached.capture) latestCapture = cached.capture;
    if (cached.viewBounds) latestViewBounds = cached.viewBounds;
    return true;
  };

  const recState = recConfig
    ? {
        active: false,
        frames: [],
        framesDir: path.join(recConfig.dir, `.frames-${trace.id}-${randomUUID().slice(0, 6)}`),
        startedAtMs: 0,
        truncatedByLimit: false,
        lastNormPt: { x: 500, y: 500 },
        encoded: null,
      }
    : null;

  const startRecordingSession = async () => {
    if (!recConfig || !recState || recState.active) return;
    await mkdir(recState.framesDir, { recursive: true });
    recState.active = true;
    recState.startedAtMs = Date.now();
    await trace.record('recording_started', { mode: recConfig.mode, speed: recConfig.speed, showCursor: recConfig.showCursor, showActionHud: recConfig.showActionHud });
  };

  const captureRecordingFrame = async ({ normX, normY, button, ring = false, hudText = '' } = {}) => {
    if (!recConfig || !recState || !recState.active) return;
    const elapsed = Date.now() - recState.startedAtMs;
    if (elapsed > recConfig.maxDurationMs) {
      recState.truncatedByLimit = true;
      recState.active = false;
      return;
    }
    if (typeof normX === 'number' && typeof normY === 'number') {
      recState.lastNormPt = { x: normX, y: normY };
    }
    const idx = recState.frames.length + 1;
    const framePath = path.join(recState.framesDir, `frame-${String(idx).padStart(4, '0')}.jpg`);
    const useWin = effectiveWindowId !== undefined;
    try {
      const cap = await helper.call('capture', {
        mode: useWin ? 'window' : 'full',
        ...(useWin ? { windowId: effectiveWindowId, compositeWindow: !background } : effectiveDisplayId !== undefined ? { displayId: effectiveDisplayId } : {}),
        ...(guideMode !== 'off' ? { forceScreen: true } : {}),
        maxDimension: recConfig.maxDimension || 1280,
        format: 'jpeg',
        outputPath: framePath,
        includeBase64: false,
        ...(recConfig.region ? { region: recConfig.region } : {}),
        cursorOverlay: {
          x: recState.lastNormPt.x,
          y: recState.lastNormPt.y,
          showCursor: recConfig.showCursor,
          showActionHud: recConfig.showActionHud,
          button: button || 'left',
          ring: Boolean(ring),
          hudText,
          ...(guideMode !== 'off' ? { hudPosition: 'guide' } : {}),
        },
      }, { signal: deadline });
      recState.frames.push({
        file: framePath,
        timestampMs: Date.now(),
        width: cap.imageWidth,
        height: cap.imageHeight,
      });
    } catch {
      // Never abort the main task due to a transient recording frame error
    }
  };

  const stopAndEncodeRecording = async () => {
    if (!recConfig || !recState || recState.encoded) return recState?.encoded ?? null;
    recState.active = false;
    if (recState.frames.length === 0) return null;
    const encoded = await encodeDesktopRecording({
      frames: recState.frames,
      framesDir: recState.framesDir,
      outDir: recConfig.dir,
      format: recConfig.format,
      speed: recConfig.speed,
      trimIdle: recConfig.trimIdle,
      maxIdleGapMs: recConfig.maxIdleGapMs,
      maxDurationMs: recConfig.maxDurationMs,
      truncatedByLimit: recState.truncatedByLimit,
    });
    recState.encoded = encoded;
    if (encoded) {
      await trace.record('recording_saved', encoded).catch(() => {});
    }
    return encoded;
  };

  const NARRATE_A11Y_ACTIONS = new Set(['ax_press', 'ax_set_value']);
  const NARRATE_PHYSICAL_ACTIONS = new Set(['click', 'double_click', 'right_click', 'type_text', 'drag', 'drag_path', 'hotkey', 'key_hold']);
  let narrateStepSeq = 0;
  const NARRATE_VERBS = {
    click: '点击', double_click: '双击', right_click: '右键点击', type_text: '输入', drag: '拖动', drag_path: '绘制',
    hotkey: '按键', key_hold: '按住', ax_press: '点击', ax_set_value: '填写',
  };
  /**
   * Narrate 模式：在每个可操作步骤前，把目标元素放大高亮到桌面浮层，并让该帧进入录屏。
   * 覆盖单步动作与 act_batch 批量动作，避免模型批量执行时漏掉引导。
   */
  const narrateAction = async (toolName, toolInput, step) => {
    if (guideMode !== 'narrate' || !platformCaps?.liveGuideOverlay) return;
    if (!NARRATE_A11Y_ACTIONS.has(toolName) && !NARRATE_PHYSICAL_ACTIONS.has(toolName)) return;
    let narrateBox = null;
    let el = null;
    if (toolInput?.elementId) {
      el = latestA11y?.elements?.find(e => e.id === toolInput.elementId)
        || latestOcrElements?.find(e => e.id === toolInput.elementId)
        || null;
      const refB = latestFullCaptureBounds || latestA11y?.windowBounds || latestCapture?.logicalBounds || { x: 0, y: 0, width: 1280, height: 720 };
      if (el?.bounds) {
        narrateBox = boundsToNormalizedBox(el.bounds, refB, { minSize: 24 });
      }
    } else if (typeof toolInput?.x === 'number' && typeof toolInput?.y === 'number') {
      narrateBox = { x: Math.max(0, toolInput.x - 30), y: Math.max(0, toolInput.y - 20), width: 60, height: 40 };
    }
    if (!narrateBox) return;
    const nStep = ++narrateStepSeq;
    const verb = NARRATE_VERBS[toolName] || '操作';
    const nTitle = `${verb}${el?.title ? `：${el.title}` : ''}`.slice(0, 80);
    const narrateGuide = await helper.call('guide_show', {
      ...(effectiveWindowId !== undefined ? { windowId: effectiveWindowId } : effectiveDisplayId !== undefined ? { displayId: effectiveDisplayId } : {}),
      markers: [{ box: narrateBox, step: String(nStep), title: nTitle, style: 'action' }],
      banner: `自动演示 · 步骤 ${nStep}: ${nTitle}`,
    }, { signal: deadline }).catch(err => ({ shown: false, error: err?.message }));
    await trace.record('narrate_guide', {
      step: nStep, modelStep: step, action: toolName, elementId: toolInput?.elementId ?? null, windowId: effectiveWindowId ?? null,
      shown: narrateGuide?.shown ?? null, error: narrateGuide?.error ?? null, box: narrateBox,
    });
    await new Promise(resolve => setTimeout(resolve, 350));
    await captureRecordingFrame({ hudText: `Step ${nStep}: ${nTitle}` });
  };

  const resolveMatchingWindow = winSnap => {
    if (effectiveWindowId !== undefined) {
      const byId = winSnap.windows?.find(w => w.windowId === effectiveWindowId);
      if (byId) return byId;
    }
    if (ownedWindowAnchorId !== undefined) {
      const anchor = winSnap.windows?.find(w => w.windowId === ownedWindowAnchorId);
      ownedWindowAnchorId = undefined;
      if (anchor) return anchor;
    }
    for (const candidate of allowedApps) {
      const lower = candidate.toLowerCase();
      const exact = winSnap.windows?.find(w => w.appName?.toLowerCase() === lower);
      if (exact) return exact;
      const matched = winSnap.windows?.find(w => matchesAppName(w.appName, candidate));
      if (matched) return matched;
    }
    return null;
  };

  const resolveValidWindowId = async candidateId => {
    if (typeof candidateId !== 'number' || !Number.isFinite(candidateId) || candidateId <= 0) {
      return false;
    }
    if (
      candidateId === effectiveWindowId
      || candidateId === targetWindowId
      || candidateId === latestA11y?.windowId
      || latestWinSnap?.windows?.some(w => w.windowId === candidateId)
    ) {
      return true;
    }
    const fresh = await helper.call('list_windows', {}, { signal: deadline }).catch(() => null);
    if (fresh) {
      latestWinSnap = fresh;
      if (fresh.windows?.some(w => w.windowId === candidateId)) return true;
    }
    return false;
  };

  const captureObservation = async (
    tag,
    mode = effectiveWindowId ? 'window' : 'full',
    includeA11y = true,
    { overrideDisplayId, highDetail = false, region, prefetchedWinSnap = null, exactWindow = false, verifyResult, skipCaptureOnMatch = false, skipImage = false, windowCaptureError } = {},
  ) => {
    const obsStart = performance.now();
    const listStart = performance.now();
    const winSnap = prefetchedWinSnap || await helper.call('list_windows', {}, { signal: deadline });
    latestWinSnap = winSnap;
    const listWindowsMs = prefetchedWinSnap ? 0 : Math.round(performance.now() - listStart);
    let matchedWin = resolveMatchingWindow(winSnap);
    if (windowCaptureError && !matchedWin) throw windowCaptureError;
    if (!exactWindow && mode === 'window' && matchedWin) {
      const anchor = winSnap.windows?.find(w => w.windowId === ownedWindowAnchorId) ?? matchedWin;
      const owned = findOwnedForegroundWindow(winSnap, anchor);
      if (owned) {
        ownedWindowAnchorId = anchor.windowId;
        matchedWin = owned;
      }
    }
    // Auto-rebind if previously bound windowId closed/recreated; in free mode clear stale windowId if gone
    if (matchedWin && matchedWin.windowId !== effectiveWindowId) {
      effectiveWindowId = matchedWin.windowId;
    } else if (!matchedWin && !targetApp && targetWindowId === undefined) {
      effectiveWindowId = undefined;
      ownedWindowAnchorId = undefined;
    }
    const resolvedWinId = matchedWin?.windowId;

    let a11y = null;
    let a11yMs = 0;
    const winKey = resolvedWinId ?? 'global';
    const allowA11y = includeA11y && groundingMode !== 'vision';
    const skipCachedEmptyA11y = groundingMode === 'auto' && (emptyA11yStreakByWindow.get(winKey) ?? 0) >= 2 && !highDetail && !region;
    const canSkipImage = Boolean(skipImage && !highDetail && !region && tag !== 'step-0' && allowA11y);
    const obsStrategy = selectObserveStrategy({
      helperCapabilities,
      hasRegion: Boolean(region),
      allowA11y,
      skipCachedEmptyA11y,
      hasVerifyResult: Boolean(verifyResult),
      skipImage: canSkipImage,
    });

    if (obsStrategy === 'observe_fused') {
      const fusedSpec = resolveAdaptiveCaptureSpec({
        fidelity,
        groundingMode,
        a11yCount: latestA11y?.elements?.length ?? 20,
        windowBounds: matchedWin?.bounds ?? null,
        escalated: lastActionErrorStreak >= 2,
        highDetail,
        hasRegion: false,
      });
      const useWindowModeFused = mode === 'window' && resolvedWinId !== undefined;
      const targetDispIdFused = overrideDisplayId ?? effectiveDisplayId ?? matchedWin?.displayId;
      const extFused = fusedSpec.format === 'png' ? 'png' : 'jpg';
      const shotPathFused = path.join(screenshotDir || config.screenshotRoot, `${trace.id}-${tag}.${extFused}`);
      const needOcrFused = !canSkipImage && groundingMode !== 'a11y'
        && (groundingMode === 'vision' || groundingMode === 'hybrid' || (latestA11y?.elements?.length ?? 20) < 5);
      const fusedDirty = latestDirtyRegions;
      latestDirtyRegions = [];
      try {
        const fusedRes = await helper.call('observe_fused', {
          mode: useWindowModeFused ? 'window' : 'full',
          ...(useWindowModeFused
            ? { windowId: resolvedWinId, compositeWindow: !background }
            : targetDispIdFused !== undefined ? { displayId: targetDispIdFused } : {}),
          maxDepth: winSnap.platform === 'darwin' ? MACOS_AX_DEPTH : 10,
          maxNodes: 120,
          maxDimension: fusedSpec.maxDimension,
          format: fusedSpec.format,
          outputPath: shotPathFused,
          includeBase64: !canSkipImage,
          drawGrid: fusedSpec.drawGrid,
          gridDivisions: fusedSpec.drawGrid ? fusedSpec.gridDivisions : 0,
          includeOcr: needOcrFused,
          ...(canSkipImage ? { capturePolicy: 'metadata_only' } : {}),
          ...(fusedDirty.length ? { dirtyRegions: fusedDirty } : {}),
        }, { signal: deadline });
        const fusedA11y = fusedRes?.a11y || null;
        let fusedCap = fusedRes?.capture || null;
        const verifiedFused = verifyResult?.(fusedA11y, resolvedWinId, winSnap) === true;
        if (!fusedCap && (!canSkipImage || ((fusedA11y?.elements?.length ?? 0) < 5 && !(verifiedFused && skipCaptureOnMatch)))) {
          fusedCap = await helper.call('capture', {
            mode: useWindowModeFused ? 'window' : 'full',
            ...(useWindowModeFused ? { windowId: resolvedWinId, compositeWindow: !background } : targetDispIdFused !== undefined ? { displayId: targetDispIdFused } : {}),
            maxDimension: fusedSpec.maxDimension,
            format: fusedSpec.format,
            outputPath: shotPathFused,
            includeBase64: true,
            drawGrid: fusedSpec.drawGrid,
            gridDivisions: fusedSpec.drawGrid ? fusedSpec.gridDivisions : 0,
            includeOcr: groundingMode !== 'a11y' && (groundingMode === 'vision' || groundingMode === 'hybrid' || (fusedA11y?.elements?.length ?? 0) < 5),
          }, { signal: deadline });
        }
        if (fusedCap || ((fusedA11y?.elements?.length ?? 0) >= 5 && canSkipImage) || (verifiedFused && skipCaptureOnMatch)) {
          if ((fusedA11y?.elements?.length ?? 0) === 0) {
            emptyA11yStreakByWindow.set(winKey, (emptyA11yStreakByWindow.get(winKey) ?? 0) + 1);
          } else {
            emptyA11yStreakByWindow.set(winKey, 0);
          }
          latestA11y = fusedA11y;
          if (fusedCap) {
            latestCapture = fusedCap;
            latestViewBounds = fusedCap.logicalBounds;
            latestFullCaptureBounds = fusedCap.logicalBounds;
            latestOcrElements = Array.isArray(fusedCap.ocrElements) ? fusedCap.ocrElements : [];
            if (fusedCap.path) screenshots.push({ tag, path: fusedCap.path, mimeType: fusedCap.mimeType, fidelityTier: fusedSpec.tier });
          } else {
            latestOcrElements = [];
          }
          saveWindowObservationCache(fusedA11y?.windowId ?? resolvedWinId, {
            a11y: fusedA11y,
            ocrElements: latestOcrElements,
            capture: fusedCap,
            viewBounds: latestViewBounds,
          });
          const wallMs = Number(fusedRes?.timings?.wallMs) || Math.round(performance.now() - obsStart);
          const a11yMsFused = Number(fusedRes?.timings?.a11yMs) || 0;
          const capMsFused = Number(fusedRes?.timings?.captureMs) || 0;
          const overlapMs = Number(fusedRes?.timings?.overlapMs) || 0;
          await trace.record('observe', {
            tag,
            fused: true,
            windowId: resolvedWinId,
            ownerWindowId: matchedWin?.ownerWindowId,
            focusedApp: winSnap.focusedApp,
            ...(matchedWin?.title ? { windowTitle: sanitizeTraceText(matchedWin.title, 80) } : {}),
            windowBounds: matchedWin?.bounds ?? fusedCap?.logicalBounds ?? fusedA11y?.windowBounds,
            ...(fusedCap?.path ? { screenshotPath: fusedCap.path } : {}),
            ...(canSkipImage && !fusedCap ? { capturePolicy: 'metadata_only' } : {}),
            durationMs: Math.round(performance.now() - obsStart),
            listWindowsMs,
            a11yMs: a11yMsFused,
            captureMs: capMsFused,
            overlapMs,
            fidelityTier: fusedSpec.tier,
            format: fusedSpec.format,
            maxDimension: fusedSpec.maxDimension,
            drawGrid: fusedSpec.drawGrid,
            gridDivisions: fusedSpec.drawGrid ? fusedSpec.gridDivisions : 0,
            a11yCount: fusedA11y?.elements?.length ?? 0,
            a11yTruncated: Boolean(fusedA11y?.truncated),
            ocrCount: latestOcrElements.length,
            hasRegion: false,
          });
          await trace.record('pulse.step', {
            pulse: {
              stepIndex: stepCount,
              overlapMs,
              latencyMs: wallMs,
              observationDelta: (canSkipImage && !fusedCap) ? 'metadata_only' : 'full',
            },
          }).catch(() => {});
          lastObservationA11yCount = fusedA11y?.elements?.length ?? 0;
          a11yElementsObserved = Math.max(a11yElementsObserved, lastObservationA11yCount);
          takeoverMachine.observe({ tag });
          return { winSnap, cap: fusedCap, a11y: fusedA11y, ocrElements: latestOcrElements, spec: fusedSpec, verified: verifiedFused };
        }
      } catch (fusedErr) {
        if (fusedErr?.code === 'WINDOW_NOT_FOUND' && useWindowModeFused && !exactWindow && !windowCaptureError) {
          await trace.record('observation_window_changed', { tag, windowId: resolvedWinId });
          return await captureObservation(tag, mode, includeA11y, {
            overrideDisplayId, highDetail, region, verifyResult, skipCaptureOnMatch, windowCaptureError: fusedErr,
          });
        }
        if (fusedErr?.code !== 'UNKNOWN_METHOD') throw fusedErr;
      }
    }
    if (allowA11y && !skipCachedEmptyA11y) {
      const a11yStart = performance.now();
      try {
        a11y = await helper.call('accessibility_tree', {
          ...(resolvedWinId !== undefined ? { windowId: resolvedWinId } : {}),
          maxDepth: winSnap.platform === 'darwin' ? MACOS_AX_DEPTH : 10,
          maxNodes: 120,
        }, { signal: deadline });
        if ((a11y?.elements?.length ?? 0) === 0) {
          emptyA11yStreakByWindow.set(winKey, (emptyA11yStreakByWindow.get(winKey) ?? 0) + 1);
        } else {
          emptyA11yStreakByWindow.set(winKey, 0);
        }
      } catch {
        a11y = null;
      }
      a11yMs = Math.round(performance.now() - a11yStart);
    }
    latestA11y = a11y;
    const verified = verifyResult?.(a11y, resolvedWinId, winSnap) === true;
    if (verified && skipCaptureOnMatch) {
      await trace.record('observe', {
        tag,
        windowId: resolvedWinId,
        focusedApp: winSnap.focusedApp,
        ...(matchedWin?.title ? { windowTitle: sanitizeTraceText(matchedWin.title, 80) } : {}),
        ...(matchedWin?.bounds ? { windowBounds: matchedWin.bounds } : {}),
        durationMs: Math.round(performance.now() - obsStart),
        listWindowsMs,
        a11yMs,
        captureMs: 0,
        a11yCount: a11y.elements.length,
        a11yTruncated: Boolean(a11y?.truncated),
      });
      lastObservationA11yCount = a11y.elements.length;
      a11yElementsObserved = Math.max(a11yElementsObserved, lastObservationA11yCount);
      takeoverMachine.observe({ tag });
      return { verified: true };
    }
    const spec = resolveAdaptiveCaptureSpec({
      fidelity,
      groundingMode,
      a11yCount: a11y?.elements?.length ?? 0,
      windowBounds: matchedWin?.bounds ?? null,
      escalated: lastActionErrorStreak >= 2,
      highDetail,
      hasRegion: Boolean(region),
    });

    const useWindowMode = mode === 'window' && resolvedWinId !== undefined;
    const targetDispId = overrideDisplayId ?? effectiveDisplayId ?? matchedWin?.displayId;
    const ext = spec.format === 'png' ? 'png' : 'jpg';
    const shotPath = path.join(screenshotDir || config.screenshotRoot, `${trace.id}-${tag}.${ext}`);
    const needOcr = groundingMode !== 'a11y' && !region
      && (groundingMode === 'vision' || groundingMode === 'hybrid' || (a11y?.elements?.length ?? 0) < 5);
    const drawGrid = spec.drawGrid;
    const gridDivisions = drawGrid ? spec.gridDivisions : 0;
    const capStart = performance.now();
    let cap;
    try {
      cap = await helper.call('capture', {
        mode: useWindowMode ? 'window' : 'full',
        ...(useWindowMode ? { windowId: resolvedWinId, compositeWindow: !background } : targetDispId !== undefined ? { displayId: targetDispId } : {}),
        maxDimension: spec.maxDimension,
        format: spec.format,
        outputPath: shotPath,
        includeBase64: true,
        drawGrid,
        gridDivisions,
        includeOcr: needOcr,
        ...(region ? { region } : {}),
      }, { signal: deadline });
    } catch (err) {
      if (err.code !== 'WINDOW_NOT_FOUND' || !useWindowMode || exactWindow || windowCaptureError) throw err;
      await trace.record('observation_window_changed', { tag, windowId: resolvedWinId });
      return await captureObservation(tag, mode, includeA11y, {
        overrideDisplayId, highDetail, region, verifyResult, skipCaptureOnMatch, windowCaptureError: err,
      });
    }
    const captureMs = Math.round(performance.now() - capStart);
    const durationMs = Math.round(performance.now() - obsStart);
    latestCapture = cap;
    latestViewBounds = cap.logicalBounds;
    if (!region) {
      latestFullCaptureBounds = cap.logicalBounds;
    }
    latestOcrElements = Array.isArray(cap.ocrElements) ? cap.ocrElements : [];
    saveWindowObservationCache(a11y?.windowId ?? resolvedWinId, {
      a11y,
      ocrElements: latestOcrElements,
      capture: cap,
      viewBounds: latestViewBounds,
    });
    if (cap.path) screenshots.push({ tag, path: cap.path, mimeType: cap.mimeType, fidelityTier: spec.tier });
    await trace.record('observe', {
      tag,
      windowId: resolvedWinId,
      ownerWindowId: matchedWin?.ownerWindowId,
      focusedApp: winSnap.focusedApp,
      ...(matchedWin?.title ? { windowTitle: sanitizeTraceText(matchedWin.title, 80) } : {}),
      windowBounds: matchedWin?.bounds ?? cap.logicalBounds,
      ...(cap.path ? { screenshotPath: cap.path } : {}),
      durationMs,
      listWindowsMs,
      a11yMs,
      captureMs,
      fidelityTier: spec.tier,
      format: spec.format,
      maxDimension: spec.maxDimension,
      drawGrid: spec.drawGrid,
      gridDivisions: spec.gridDivisions,
      a11yCount: a11y?.elements?.length ?? 0,
      a11yTruncated: Boolean(a11y?.truncated),
      ...(skipCachedEmptyA11y ? { a11ySkipReason: 'cached_empty_a11y' } : (!allowA11y ? { a11ySkipReason: 'grounding_mode_vision' } : {})),
      ocrCount: latestOcrElements.length,
      hasRegion: Boolean(region),
    });
    lastObservationA11yCount = a11y?.elements?.length ?? 0;
    a11yElementsObserved = Math.max(a11yElementsObserved, lastObservationA11yCount);
    takeoverMachine.observe({ tag });
    return { winSnap, cap, a11y, ocrElements: latestOcrElements, spec, verified };
  };

  /**
   * 执行单步动作（供 click/type_text/hotkey/scroll/wait 与 act_batch 共享）。
   * - background=true 为严格零干扰模式：仅允许已通过 evaluateBackgroundAction 的后台 UIA 语义动作，
   *   AX 失败或前台专属动作 fail-closed，绝不回退物理键鼠；
   * - background=false 执行物理动作前按需聚焦目标窗口（前台模式）。
   */
  const executeSingleAction = async (actType, rawActInput, stepNum, prefetchedWinSnap = null) => {
    const actInput = normalizeDesktopActionItem(rawActInput, actType);
    actType = actInput.type || actType;
    if (background) {
      const backgroundVerdict = evaluateBackgroundAction(actType, actInput);
      if (!backgroundVerdict.ok) throw backgroundErrorForVerdict(backgroundVerdict);
    }
    const isA11yId = typeof actInput.elementId === 'string' && actInput.elementId.startsWith('e');
    const canAxClick = isA11yId
      && actType === 'click'
      && (!actInput.clickType || actInput.clickType === 'click')
      && (!actInput.button || actInput.button === 'left');
    const canAxType = isA11yId
      && actType === 'type_text'
      && !actInput.submit;

    const runWithMicroBorrow = async fn => {
      if (background) {
        throw createBackgroundForegroundRequiredError(
          'physical_input',
          'strict background mode refuses foreground focus, physical input, and cursor restoration',
          { reason: 'micro_borrow_blocked', category: 'physical_input' },
        );
      }
      if (targetApp || effectiveWindowId !== undefined) {
        const snap = prefetchedWinSnap || latestWinSnap || await helper.call('list_windows', {}, { signal: deadline });
        const scopeCheck = checkFocusScope(snap, {
          targetApp: allowedApps.length ? allowedApps : undefined,
          targetWindowId: effectiveWindowId,
        });
        const needsExactWindowFocus = effectiveWindowId !== undefined && snap.focusedWindowId !== effectiveWindowId;
        if (!scopeCheck.ok || needsExactWindowFocus) {
          const matched = resolveMatchingWindow(snap);
          if (needsExactWindowFocus || (matched && (matched.windowId !== undefined || matched.appName || matched.pid))) {
            if (needsExactWindowFocus) {
              await helper.call('perform_action', {
                action: 'focus_app',
                windowId: effectiveWindowId,
              }, { signal: deadline }).catch(async err => {
                if (isElevatedFocusLockError(err)) throw err;
                if (matched?.windowId !== undefined || matched?.appName) {
                  await helper.call('perform_action', {
                    action: 'focus_app',
                    ...(matched.windowId !== undefined ? { windowId: matched.windowId } : {}),
                    ...(matched.appName ? { appName: matched.appName } : {}),
                  }, { signal: deadline });
                }
              });
            } else if (matched.windowId !== undefined || matched.appName) {
              await helper.call('perform_action', {
                action: 'focus_app',
                ...(matched.windowId !== undefined ? { windowId: matched.windowId } : {}),
                ...(matched.appName ? { appName: matched.appName } : {}),
              }, { signal: deadline });
            } else if (matched.pid) {
              await helper.call('perform_action', { action: 'focus_pid', pid: matched.pid }, { signal: deadline });
            }
            await new Promise(r => setTimeout(r, 35));
            const refocusedSnap = await helper.call('list_windows', {}, { signal: deadline });
            latestWinSnap = refocusedSnap;
            const postGuard = checkWindowGuard(refocusedSnap, {
              targetApp: allowedApps.length ? allowedApps : undefined,
              targetWindowId: effectiveWindowId,
            });
            if (!postGuard.ok && (postGuard.code === 'SENSITIVE_WINDOW_BLOCKED' || isAppRestrictionEnabled(process.env))) {
              throw Object.assign(new Error(postGuard.message), { code: postGuard.code });
            }
          }
        }
      }
      return await fn();
    };

    const AX_NON_PRESSABLE_ROLES = new Set(['text_field', 'text_area', 'static_text', 'scroll_bar', 'window', 'pane', 'group', 'image']);
    const semanticAxMode = background ? 'background_ax' : 'semantic_ax';
    const actStart = performance.now();
    const explicitAxAction = (actType === 'ax_expand' || actType === 'ax_collapse' || actType === 'ax_toggle' || actType === 'ax_select')
      ? actType
      : (actType === 'click' && actInput.axAction && actInput.axAction !== 'press' ? `ax_${actInput.axAction}` : null);
    if (explicitAxAction) {
      const el = actInput.elementId ? latestA11y?.elements?.find(item => item.id === actInput.elementId) : null;
      if (!el) throw new Error(`Element "${actInput.elementId || '(missing)'}" not found in latest accessibility snapshot (got keys: [${Object.keys(actInput).join(', ')}]).`);
      if (el.sensitive) throw new Error(`Refusing to interact with sensitive element "${actInput.elementId}".`);
      const axWindowId = latestA11y?.windowId ?? effectiveWindowId;
      try {
        const axParams = {
          action: explicitAxAction,
          elementId: actInput.elementId,
          ...(explicitAxAction === 'ax_toggle' && actInput.targetState ? { targetState: actInput.targetState } : {}),
          ...(axWindowId !== undefined ? { windowId: axWindowId } : {}),
          ...(latestA11y?.generation !== undefined ? { generation: latestA11y.generation } : {}),
          ...(latestA11y?.pid ? { pid: latestA11y.pid } : {}),
        };
        const res = await helper.call('perform_action', axParams, { signal: deadline });
        const durationMs = Math.round(performance.now() - actStart);
        await captureRecordingFrame({ normX: el.normX, normY: el.normY, button: 'left', ring: true, hudText: `${explicitAxAction}: ${el.title || actInput.elementId}` });
        actionLog.push({ step: stepNum, tool: explicitAxAction, mode: semanticAxMode, targeting: 'a11y_id', durationMs, elementId: actInput.elementId, ...(res?.note ? { note: res.note } : {}) });
        await trace.record('action', {
          step: stepNum,
          action: explicitAxAction,
          elementId: actInput.elementId,
          elementMeta: compactElementMeta(el),
          executionMode: semanticAxMode,
          targeting: 'a11y_id',
          durationMs,
          background: Boolean(background),
        });
        return res;
      } catch (axErr) {
        if (background && ['A11Y_ACTION_UNSUPPORTED', 'A11Y_ELEMENT_NOT_FOUND'].includes(axErr?.code)) {
          await trace.record('background_ax_fallback_blocked', { step: stepNum, action: explicitAxAction, elementId: actInput.elementId, reason: axErr.code }).catch(() => {});
          throw createBackgroundForegroundRequiredError(
            explicitAxAction,
            `UIA action failed (${axErr.code}); silent physical fallback is disabled in strict background mode`,
            { reason: axErr.code, category: 'background_ax' },
          );
        }
        if (!['A11Y_ACTION_UNSUPPORTED', 'A11Y_ELEMENT_NOT_FOUND'].includes(axErr?.code) || !el.center) {
          throw axErr;
        }
        await trace.record('ax_fallback_physical', { step: stepNum, action: explicitAxAction, elementId: actInput.elementId, reason: axErr.message });
        const role = String(el.role || '').toLowerCase();
        const res = await runWithMicroBorrow(async () => {
          if (explicitAxAction === 'ax_toggle' && (role === 'list_item' || role === 'tree_item') && actInput.elementId) {
            let selectedViaAx = false;
            try {
              await helper.call('perform_action', {
                action: 'ax_select',
                elementId: actInput.elementId,
                ...(axWindowId !== undefined ? { windowId: axWindowId } : {}),
                ...(latestA11y?.generation !== undefined ? { generation: latestA11y.generation } : {}),
                ...(latestA11y?.pid ? { pid: latestA11y.pid } : {}),
              }, { signal: deadline });
              selectedViaAx = true;
              await new Promise(r => setTimeout(r, 25));
              await helper.call('perform_action', { action: 'key_press', key: 'space' }, { signal: deadline });
            } catch {
              selectedViaAx = false;
            }
            if (!selectedViaAx) {
              await helper.call('perform_action', {
                action: 'click',
                x: el.center.x,
                y: el.center.y,
                button: 'left',
                restoreCursor: true,
              }, { signal: deadline });
              await new Promise(r => setTimeout(r, 25));
              await helper.call('perform_action', { action: 'key_press', key: 'space' }, { signal: deadline });
            }
            return { action: explicitAxAction, fallback: selectedViaAx ? 'ax_select_space' : 'physical' };
          }
          await helper.call('perform_action', {
            action: 'click',
            x: el.center.x,
            y: el.center.y,
            button: 'left',
            restoreCursor: true,
          }, { signal: deadline });
          if (explicitAxAction === 'ax_expand' || explicitAxAction === 'ax_collapse') {
            await helper.call('perform_action', {
              action: 'key_press',
              key: explicitAxAction === 'ax_expand' ? 'right' : 'left',
            }, { signal: deadline });
          }
          return { action: explicitAxAction, fallback: 'physical' };
        });
        const durationMs = Math.round(performance.now() - actStart);
        actionLog.push({ step: stepNum, tool: explicitAxAction, mode: background ? 'micro_borrow' : 'physical', targeting: 'a11y_id', durationMs, elementId: actInput.elementId });
        return res;
      }
    }

    if (actType === 'clipboard_read') {
      const res = await helper.call('perform_action', { action: 'clipboard_read' }, { signal: deadline });
      const durationMs = Math.round(performance.now() - actStart);
      actionLog.push({ step: stepNum, tool: 'clipboard_read', mode: 'clipboard', targeting: 'none', durationMs, textLength: (res.text || '').length });
      await trace.record('action', { step: stepNum, action: 'clipboard_read', durationMs, textLength: (res.text || '').length });
      return res;
    }

    if (actType === 'clipboard_write') {
      const text = String(actInput.text ?? '');
      const res = await helper.call('perform_action', { action: 'clipboard_write', text }, { signal: deadline });
      const durationMs = Math.round(performance.now() - actStart);
      actionLog.push({ step: stepNum, tool: 'clipboard_write', mode: 'clipboard', targeting: 'none', durationMs, textLength: text.length });
      await trace.record('action', { step: stepNum, action: 'clipboard_write', durationMs, textLength: text.length });
      return res;
    }

    if (actType === 'focus_app') {
      const curPlatform = latestWinSnap?.platform || process.platform;
      const appNameInput = String(actInput.appName || '').trim();
      const hasWinId = typeof actInput.windowId === 'number';
      if (!appNameInput && !hasWinId) {
        throw new Error('focus_app in act_batch requires appName or windowId.');
      }
      const candidates = appNameInput ? resolveDesktopAppCandidates(appNameInput, curPlatform) : [];
      let res = null;
      let lastErr = null;
      if (hasWinId) {
        res = await helper.call('perform_action', { action: 'focus_app', windowId: actInput.windowId }, { signal: deadline });
        effectiveWindowId = actInput.windowId;
        ownedWindowAnchorId = undefined;
        restoreWindowObservationCache(actInput.windowId);
      } else {
        let focusedOk = false;
        for (const cand of candidates.length ? candidates : [appNameInput]) {
          try {
            res = await helper.call('perform_action', { action: 'focus_app', appName: cand }, { signal: deadline });
            focusedOk = true;
            break;
          } catch (focusErr) {
            if (isElevatedFocusLockError(focusErr)) throw focusErr;
            lastErr = focusErr;
          }
        }
        if (!focusedOk && lastErr) throw lastErr;
        if (targetWindowId === undefined) {
          effectiveWindowId = undefined;
          ownedWindowAnchorId = undefined;
        }
      }
      const durationMs = Math.round(performance.now() - actStart);
      actionLog.push({ step: stepNum, tool: 'focus_app', targeting: 'none', durationMs, appName: appNameInput || String(actInput.windowId) });
      await trace.record('action', { step: stepNum, action: 'focus_app', durationMs, appName: appNameInput, ...(hasWinId ? { windowId: actInput.windowId } : {}) });
      return res;
    }

    if (actType === 'click' || actType === 'double_click' || actType === 'right_click') {
      const targetRole = String(latestA11y?.elements?.find(item => item.id === actInput.elementId)?.role || '').toLowerCase();
      let axPressToggleFallback = false;
      let axFallbackWindowId = effectiveWindowId;
      if (background) {
        const targetEl = latestA11y?.elements?.find(item => item.id === actInput.elementId);
        if (!targetEl) throw new Error(`Element "${actInput.elementId}" not found in latest accessibility snapshot.`);
        if (AX_NON_PRESSABLE_ROLES.has(targetRole)) {
          throw createBackgroundForegroundRequiredError(
            actType,
            `accessibility element "${actInput.elementId}" has role "${targetRole}" without a background UIA press pattern; physical fallback is disabled`,
            { reason: 'non_pressable_role', category: 'background_ax' },
          );
        }
      }
      if (canAxClick && !AX_NON_PRESSABLE_ROLES.has(targetRole)) {
        const el = latestA11y?.elements?.find(item => item.id === actInput.elementId);
        if (!el) throw new Error(`Element "${actInput.elementId || '(missing)'}" not found in latest accessibility snapshot (got keys: [${Object.keys(actInput).join(', ')}]).`);
        if (el.sensitive) throw new Error(`Refusing to interact with sensitive element "${actInput.elementId}".`);
        try {
          const axWindowId = latestA11y?.windowId ?? effectiveWindowId;
          axFallbackWindowId = axWindowId;
          const axParams = {
            action: 'ax_press',
            elementId: actInput.elementId,
            ...(axWindowId !== undefined ? { windowId: axWindowId } : {}),
            ...(latestA11y?.generation !== undefined ? { generation: latestA11y.generation } : {}),
            ...(latestA11y?.pid ? { pid: latestA11y.pid } : {}),
          };
          const res = await helper.call('perform_action', axParams, { signal: deadline });
          const durationMs = Math.round(performance.now() - actStart);
          await captureRecordingFrame({
            normX: el.normX,
            normY: el.normY,
            button: 'left',
            ring: true,
            hudText: `Click: ${el.title || actInput.elementId}`,
          });
          actionLog.push({ step: stepNum, tool: actType, mode: semanticAxMode, targeting: 'a11y_id', durationMs, elementId: actInput.elementId });
          await trace.record('action', {
            step: stepNum,
            action: 'ax_press',
            elementId: actInput.elementId,
            elementMeta: compactElementMeta(el),
            executionMode: semanticAxMode,
            targeting: 'a11y_id',
            durationMs,
            background: Boolean(background),
          });
          return res;
        } catch (axErr) {
          if (background && ['A11Y_ACTION_UNSUPPORTED', 'A11Y_ELEMENT_NOT_FOUND'].includes(axErr?.code)) {
            await trace.record('background_ax_fallback_blocked', { step: stepNum, action: 'ax_press', elementId: actInput.elementId, reason: axErr.code }).catch(() => {});
            throw createBackgroundForegroundRequiredError(
              'ax_press',
              `UIA press failed (${axErr.code}); silent physical click fallback is disabled in strict background mode`,
              { reason: axErr.code, category: 'background_ax' },
            );
          }
          if (!['A11Y_ACTION_UNSUPPORTED', 'A11Y_ELEMENT_NOT_FOUND'].includes(axErr?.code)) throw axErr;
          if (axErr?.code === 'A11Y_ACTION_UNSUPPORTED' && el.toggleState && (targetRole === 'list_item' || targetRole === 'tree_item')) {
            axPressToggleFallback = true;
          }
          await trace.record('ax_fallback_physical', { step: stepNum, elementId: actInput.elementId, reason: axErr.message });
        }
      }
      if (background) {
        throw createBackgroundForegroundRequiredError(
          actType,
          'strict background mode refuses the physical mouse click fallback path',
          { reason: 'physical_path_blocked', category: 'physical_input' },
        );
      }
      let logicalPt;
      let targeting = 'raw_coord';
      let matchedElMeta;
      if (actInput.elementId) {
        const a11yEl = latestA11y?.elements?.find(item => item.id === actInput.elementId);
        const ocrEl = latestOcrElements?.find(item => item.id === actInput.elementId);
        const el = a11yEl || ocrEl;
        if (!el) throw new Error(`Element "${actInput.elementId}" not found in latest accessibility/OCR snapshot.`);
        if (el.sensitive) throw new Error(`Refusing to interact with sensitive element "${actInput.elementId}".`);
        logicalPt = el.center;
        targeting = a11yEl ? 'a11y_id' : 'ocr_id';
        matchedElMeta = compactElementMeta(el);
      } else if (typeof actInput.x === 'number' && typeof actInput.y === 'number') {
        logicalPt = normalizedToLogical(actInput.x, actInput.y, latestViewBounds || latestCapture.logicalBounds);
      } else {
        throw new Error(`${actType} requires elementId (e.g. "e5") or numeric (x, y) — got keys: [${Object.keys(actInput).join(', ')}].`);
      }
      // Guard against dead-loop repeated clicks at the exact same unresponsive coordinates
      if (lastPhysicalClick
        && lastPhysicalClick.step === stepNum - 1
        && Math.hypot(logicalPt.x - lastPhysicalClick.x, logicalPt.y - lastPhysicalClick.y) < 15
        && !actInput.elementId) {
        const err = new Error(
          `DUPLICATE_INEFFECTIVE_CLICK: Already clicked near (${logicalPt.x}, ${logicalPt.y}) on the previous step. Choose a listed elementId (e.../t...), adjust coordinates significantly, or use a keyboard shortcut.`,
        );
        err.code = 'DUPLICATE_INEFFECTIVE_CLICK';
        throw err;
      }

      const actName = actType === 'click'
        ? (actInput.clickType || (actInput.button === 'right' ? 'right_click' : 'click'))
        : actType;
      // On macOS only, clicking an unfocused Electron/Web window often consumes the 1st click solely for activation.
      // Never apply on Windows/Linux where it turns a single click into an unintended double click.
      const targetWasUnfocused = (latestWinSnap?.platform || process.platform) === 'darwin'
        && !background
        && actName === 'click'
        && effectiveWindowId !== undefined
        && latestWinSnap?.focusedWindowId !== undefined
        && latestWinSnap.focusedWindowId !== effectiveWindowId;

      const params = {
        action: actName,
        x: logicalPt.x,
        y: logicalPt.y,
        button: actInput.button || 'left',
        restoreCursor: !targetWasUnfocused,
      };
      const useBurst = Boolean(helperCapabilities.actionBurst && !background);
      if (useBurst) {
        await helper.call('pulse_baseline', {
          ...(effectiveWindowId !== undefined ? { windowId: effectiveWindowId } : {}),
        }, { signal: deadline }).catch(() => null);
      }
      let res = await runWithMicroBorrow(async () => {
        if (axPressToggleFallback && actInput.elementId) {
          let selectedViaAx = false;
          try {
            await helper.call('perform_action', {
              action: 'ax_select',
              elementId: actInput.elementId,
              ...(axFallbackWindowId !== undefined ? { windowId: axFallbackWindowId } : {}),
              ...(latestA11y?.generation !== undefined ? { generation: latestA11y.generation } : {}),
              ...(latestA11y?.pid ? { pid: latestA11y.pid } : {}),
            }, { signal: deadline });
            selectedViaAx = true;
            await new Promise(r => setTimeout(r, 25));
            await helper.call('perform_action', { action: 'key_press', key: 'space' }, { signal: deadline });
          } catch {
            selectedViaAx = false;
          }
          if (selectedViaAx) {
            return { fallback: 'ax_select_space' };
          }
          const clickRes = await helper.call('perform_action', params, { signal: deadline });
          await new Promise(r => setTimeout(r, 25));
          await helper.call('perform_action', { action: 'key_press', key: 'space' }, { signal: deadline });
          return clickRes;
        }
        return await helper.call('perform_action', params, { signal: deadline });
      });
      if (targetWasUnfocused) {
        await new Promise(r => setTimeout(r, 55));
        res = await helper.call('perform_action', { ...params, restoreCursor: true }, { signal: deadline });
      }
      if (useBurst) {
        const burst = await helper.call('pulse_burst', {
          ...(effectiveWindowId !== undefined ? { windowId: effectiveWindowId } : {}),
          maxMs: 240,
        }, { signal: deadline }).catch(() => null);
        if (burst && typeof burst === 'object') {
          latestDirtyRegions = Array.isArray(burst.dirtyRegions) ? burst.dirtyRegions : [];
          await trace.record('pulse.step', {
            pulse: {
              stepIndex: stepNum,
              latencyMs: Number(burst.waitedMs) || 0,
              observationDelta: burst.changed ? 'delta' : 'skipped',
              dirtyCoverage: Number(burst.dirtyCoverage) || 0,
            },
          }).catch(() => {});
        }
      }
      const fullRecBounds = latestFullCaptureBounds || latestCapture?.logicalBounds;
      const normRec = fullRecBounds
        ? {
            x: Math.round(((logicalPt.x - fullRecBounds.x) / Math.max(1, fullRecBounds.width)) * 1000),
            y: Math.round(((logicalPt.y - fullRecBounds.y) / Math.max(1, fullRecBounds.height)) * 1000),
          }
        : { x: 500, y: 500 };
      const hudLabel = actName === 'right_click' ? 'Right Click' : actName === 'double_click' ? 'Double Click' : 'Left Click';
      await captureRecordingFrame({
        normX: normRec.x,
        normY: normRec.y,
        button: actName === 'right_click' ? 'right' : (actName === 'double_click' ? 'double' : 'left'),
        ring: true,
        hudText: actInput.elementId ? `${hudLabel}: ${actInput.elementId}` : hudLabel,
      });
      lastPhysicalClick = { x: logicalPt.x, y: logicalPt.y, step: stepNum };
      const durationMs = Math.round(performance.now() - actStart);
      if (!background && !params.restoreCursor && !targetWasUnfocused) expectedCursor = res.cursor ?? logicalPt;
      else if (params.restoreCursor && !targetWasUnfocused) expectedCursor = null;
      const execMode = background ? 'micro_borrow' : 'physical';
      actionLog.push({ step: stepNum, tool: actType, mode: execMode, targeting, durationMs, ...sanitizeActionForTrace(params), elementId: actInput.elementId });
      await trace.record('action', {
        step: stepNum,
        executionMode: execMode,
        targeting,
        durationMs,
        ...sanitizeActionForTrace(params),
        normPt: normRec,
        ...(fullRecBounds ? { windowBounds: fullRecBounds } : {}),
        ...(actInput.elementId ? { elementId: actInput.elementId } : {}),
        ...(matchedElMeta ? { elementMeta: matchedElMeta } : {}),
      });
      return res;
    }

    if (actType === 'type_text') {
      const axTargetEl = isA11yId
        ? (latestA11y?.elements?.find(item => item.id === actInput.elementId) ?? null)
        : null;
      const ocrTargetEl = actInput.elementId && !axTargetEl
        ? (latestOcrElements?.find(item => item.id === actInput.elementId) ?? null)
        : null;
      const focusTargetEl = axTargetEl || ocrTargetEl;
      if (actInput.elementId && !focusTargetEl) {
        throw new Error(`Element "${actInput.elementId}" not found in latest accessibility/OCR snapshot.`);
      }
      if (focusTargetEl?.sensitive) {
        throw new Error(`Refusing to interact with sensitive element "${actInput.elementId}".`);
      }
      if (canAxType && axTargetEl && !axTargetEl.sensitive) {
        try {
          const axWindowId = latestA11y?.windowId ?? effectiveWindowId;
          const axParams = {
            action: 'ax_set_value',
            elementId: actInput.elementId,
            text: String(actInput.text ?? ''),
            ...(axWindowId !== undefined ? { windowId: axWindowId } : {}),
            ...(latestA11y?.generation !== undefined ? { generation: latestA11y.generation } : {}),
            ...(latestA11y?.pid ? { pid: latestA11y.pid } : {}),
          };
          const res = await helper.call('perform_action', axParams, { signal: deadline });
          const durationMs = Math.round(performance.now() - actStart);
          await captureRecordingFrame({ hudText: `Type: ${String(actInput.text ?? '').slice(0, 28)}` });
          actionLog.push({ step: stepNum, tool: 'type_text', mode: semanticAxMode, targeting: 'a11y_id', durationMs, ...sanitizeActionForTrace(axParams) });
          await trace.record('action', {
            step: stepNum,
            executionMode: semanticAxMode,
            targeting: 'a11y_id',
            elementMeta: compactElementMeta(axTargetEl),
            durationMs,
            ...sanitizeActionForTrace(axParams),
            background: Boolean(background),
          });
          return res;
        } catch (axErr) {
          if (background && ['A11Y_ACTION_UNSUPPORTED', 'A11Y_ELEMENT_NOT_FOUND'].includes(axErr?.code)) {
            await trace.record('background_ax_fallback_blocked', { step: stepNum, action: 'ax_set_value', elementId: actInput.elementId, reason: axErr.code }).catch(() => {});
            throw createBackgroundForegroundRequiredError(
              'ax_set_value',
              `UIA value set failed (${axErr.code}); physical typing fallback is disabled in strict background mode`,
              { reason: axErr.code, category: 'background_ax' },
            );
          }
          if (!['A11Y_ACTION_UNSUPPORTED', 'A11Y_ELEMENT_NOT_FOUND'].includes(axErr?.code)) throw axErr;
          await trace.record('ax_fallback_physical', { step: stepNum, elementId: actInput.elementId, reason: axErr.message });
        }
      }
      if (background) {
        throw createBackgroundForegroundRequiredError(
          actType,
          'strict background mode refuses physical keyboard typing fallback',
          { reason: 'physical_path_blocked', category: 'physical_input' },
        );
      }
      if (actInput.elementId && !focusTargetEl?.center) {
        throw new Error(`Element "${actInput.elementId}" has no clickable bounds for physical text entry.`);
      }
      const params = { action: 'type_text', text: String(actInput.text ?? '') };
      const res = await runWithMicroBorrow(async () => {
        if (focusTargetEl?.center) {
          await helper.call('perform_action', {
            action: 'click',
            x: focusTargetEl.center.x,
            y: focusTargetEl.center.y,
            button: 'left',
            restoreCursor: false,
          }, { signal: deadline });
          await new Promise(r => setTimeout(r, 40));
        }
        const r = await helper.call('perform_action', params, { signal: deadline });
        if (actInput.submit) {
          await helper.call('perform_action', { action: 'key_press', key: 'Enter' }, { signal: deadline });
        }
        return r;
      });
      const durationMs = Math.round(performance.now() - actStart);
      await captureRecordingFrame({ hudText: `Type: ${String(actInput.text ?? '').slice(0, 28)}${actInput.submit ? ' ↵' : ''}` });
      const execMode = background ? 'micro_borrow' : 'physical';
      const focusTargeting = focusTargetEl ? (axTargetEl ? 'a11y_id' : 'ocr_id') : 'none';
      actionLog.push({ step: stepNum, tool: 'type_text', mode: execMode, targeting: focusTargeting, durationMs, ...sanitizeActionForTrace(params), submit: Boolean(actInput.submit) });
      await trace.record('action', {
        step: stepNum,
        executionMode: execMode,
        targeting: focusTargeting,
        ...(focusTargetEl ? { elementMeta: compactElementMeta(focusTargetEl) } : {}),
        durationMs,
        ...sanitizeActionForTrace(params),
        submit: Boolean(actInput.submit),
      });
      return res;
    }

    if (actType === 'hotkey') {
      const params = { action: 'hotkey', keys: actInput.keys };
      const res = await runWithMicroBorrow(() => helper.call('perform_action', params, { signal: deadline }));
      const durationMs = Math.round(performance.now() - actStart);
      await captureRecordingFrame({ hudText: `Key: ${(actInput.keys || []).join('+')}` });
      actionLog.push({ step: stepNum, tool: 'hotkey', mode: background ? 'micro_borrow' : 'physical', targeting: 'none', durationMs, keys: actInput.keys });
      await trace.record('action', { step: stepNum, action: 'hotkey', targeting: 'none', durationMs, keys: actInput.keys });
      return res;
    }

    if (actType === 'scroll') {
      const viewBounds = latestViewBounds || latestCapture?.logicalBounds;
      const pt = (typeof actInput.x === 'number' && typeof actInput.y === 'number' && viewBounds)
        ? normalizedToLogical(actInput.x, actInput.y, viewBounds)
        : {};
      const params = {
        action: 'scroll',
        ...pt,
        deltaX: Math.round(actInput.deltaX ?? 0),
        deltaY: Math.round(actInput.deltaY ?? 240),
      };
      const res = await runWithMicroBorrow(() => helper.call('perform_action', params, { signal: deadline }));
      const durationMs = Math.round(performance.now() - actStart);
      if (!background && typeof pt.x === 'number') expectedCursor = res.cursor ?? pt;
      actionLog.push({ step: stepNum, tool: 'scroll', targeting: typeof pt.x === 'number' ? 'raw_coord' : 'none', durationMs, ...params });
      await trace.record('action', { step: stepNum, targeting: typeof pt.x === 'number' ? 'raw_coord' : 'none', durationMs, ...params });
      return res;
    }

    if (actType === 'drag') {
      const viewBounds = latestViewBounds || latestCapture.logicalBounds;
      const start = normalizedToLogical(actInput.x, actInput.y, viewBounds);
      const end = normalizedToLogical(actInput.endX, actInput.endY, viewBounds);
      const params = { action: 'drag', x: start.x, y: start.y, endX: end.x, endY: end.y };
      const res = await runWithMicroBorrow(() => helper.call('perform_action', params, { signal: deadline }));
      const durationMs = Math.round(performance.now() - actStart);
      if (!background) expectedCursor = res.cursor ?? end;
      actionLog.push({ step: stepNum, tool: 'drag', targeting: 'raw_coord', durationMs, ...params });
      await trace.record('action', { step: stepNum, targeting: 'raw_coord', durationMs, ...params });
      return res;
    }

    if (actType === 'drag_path') {
      const rawPts = Array.isArray(actInput.points) ? actInput.points : [];
      if (rawPts.length < 2) throw new Error('drag_path requires at least 2 points.');
      const viewBounds = latestViewBounds || latestCapture.logicalBounds;
      const pts = rawPts.map(pt => normalizedToLogical(pt.x, pt.y, viewBounds));
      const params = {
        action: 'drag_path',
        points: pts,
        button: actInput.button || 'left',
        durationMs: actInput.durationMs ?? 500,
      };
      const res = await runWithMicroBorrow(() => helper.call('perform_action', params, { signal: deadline }));
      const durationMs = Math.round(performance.now() - actStart);
      const fullBounds = latestFullCaptureBounds || viewBounds;
      const lastLogical = pts[pts.length - 1];
      const lastNorm = fullBounds
        ? {
            x: Math.round(((lastLogical.x - fullBounds.x) / Math.max(1, fullBounds.width)) * 1000),
            y: Math.round(((lastLogical.y - fullBounds.y) / Math.max(1, fullBounds.height)) * 1000),
          }
        : rawPts[rawPts.length - 1];
      await captureRecordingFrame({ normX: lastNorm.x, normY: lastNorm.y, button: 'drag', ring: true, hudText: `Draw Path (${pts.length} pts)` });
      if (!background) expectedCursor = res.cursor ?? pts[pts.length - 1];
      actionLog.push({ step: stepNum, tool: 'drag_path', targeting: 'raw_coord', durationMs, pointCount: pts.length });
      await trace.record('action', { step: stepNum, action: 'drag_path', targeting: 'raw_coord', durationMs, pointCount: pts.length });
      return res;
    }

    if (actType === 'key_hold') {
      const params = {
        action: 'key_hold',
        key: String(actInput.key || ''),
        durationMs: actInput.durationMs ?? 500,
        useScanCode: Boolean(actInput.useScanCode),
      };
      const res = await runWithMicroBorrow(() => helper.call('perform_action', params, { signal: deadline }));
      const durationMs = Math.round(performance.now() - actStart);
      await captureRecordingFrame({ hudText: `Hold: ${params.key} (${params.durationMs}ms)` });
      actionLog.push({ step: stepNum, tool: 'key_hold', targeting: 'none', durationMs, ...params });
      await trace.record('action', { step: stepNum, targeting: 'none', durationMs, ...params });
      return res;
    }

    if (actType === 'mouse_move_relative') {
      const params = { action: 'mouse_move_relative', dx: Math.round(actInput.dx ?? 0), dy: Math.round(actInput.dy ?? 0) };
      const res = await runWithMicroBorrow(() => helper.call('perform_action', params, { signal: deadline }));
      const durationMs = Math.round(performance.now() - actStart);
      if (!background && res?.cursor) expectedCursor = res.cursor;
      actionLog.push({ step: stepNum, tool: 'mouse_move_relative', targeting: 'none', durationMs, ...params });
      await trace.record('action', { step: stepNum, targeting: 'none', durationMs, ...params });
      return res;
    }

    if (actType === 'show_desktop') {
      const res = await helper.call('perform_action', { action: 'show_desktop' }, { signal: deadline });
      const durationMs = Math.round(performance.now() - actStart);
      effectiveWindowId = undefined;
      ownedWindowAnchorId = undefined;
      await captureRecordingFrame({ hudText: 'Show Desktop' });
      actionLog.push({ step: stepNum, tool: 'show_desktop', targeting: 'none', durationMs });
      await trace.record('action', { step: stepNum, action: 'show_desktop', targeting: 'none', durationMs });
      return res;
    }

    if (actType === 'wait') {
      const params = { action: 'wait', durationMs: actInput.durationMs ?? 500 };
      const res = await helper.call('perform_action', params, { signal: deadline });
      const durationMs = Math.round(performance.now() - actStart);
      actionLog.push({ step: stepNum, tool: 'wait', targeting: 'none', durationMs });
      await trace.record('action', { step: stepNum, action: 'wait', targeting: 'none', durationMs });
      return res;
    }

    throw new Error(`Unsupported action type: ${actType}`);
  };

  // Bind caller checks to the original window. Never follow an agent-selected replacement.
  let goalWindow;
  let goalInitiallyUnmet = false;
  const checkGoal = async () => {
    if (!goalWindow || groundingMode === 'vision') return false;
    const { windowId, pid, appName } = goalWindow;
    const snap = await helper.call('list_windows', {}, { signal: deadline });
    if (!snap.windows?.some(w => w.windowId === windowId && w.pid === pid && w.appName === appName)
      || !checkSensitiveWindow(snap, { targetWindowId: windowId }).ok) return false;
    const tree = await helper.call('accessibility_tree', {
      windowId, maxDepth: snap.platform === 'darwin' ? MACOS_AX_DEPTH : 10, maxNodes: 120,
    }, { signal: deadline });
    return (tree?.windowId == null || tree.windowId === windowId)
      && (tree?.pid == null || tree.pid === pid)
      && verify.every(check => matchesResult(tree, check));
  };

  const finalizeResult = async payload => {
    if (recState?.active) {
      await captureRecordingFrame({ hudText: payload.completed ? 'Done' : 'End' });
    }
    const recording = await stopAndEncodeRecording().catch(async err => {
      await trace.record('recording_failed', { error: String(err?.message || err).slice(0, 300) }).catch(() => {});
      return null;
    });
    const totalMs = Math.round(performance.now() - startedAt);
    const summary = trace.summarize(totalMs);
    await trace.record('task_summary', summary).catch(() => {});
    const completionStatus = payload.completed
      ? (payload.verifiedBy ? 'verified' : 'self_reported')
      : payload.actions?.some(action => !['wait', 'clipboard_read'].includes(action.tool) && action.action !== 'read')
        ? 'partial' : helper.dispatchStarted ? 'unknown' : 'incomplete';
    const effect = !helper.dispatchStarted ? 'not_dispatched'
      : payload.verifiedBy === 'batch' || (payload.verifiedBy === 'goal' && goalInitiallyUnmet) ? 'applied' : 'unknown';
    return {
      ...payload,
      completionStatus,
      effect,
      grounding: currentGroundingSummary(),
      ...(foregroundRequiredObserved ? { foregroundRequired: true } : {}),
      ...(humanTakeoverSnapshot ? { humanTakeover: humanTakeoverSnapshot } : {}),
      ...(annotatedShots.length ? { annotations: annotatedShots } : {}),
      ...(recording ? { recording } : {}),
      timings: { totalMs, ...summary.breakdownMs },
      metrics: { counts: summary.counts, slowestSteps: summary.slowestSteps },
    };
  };

  const finishTask = async ({ completed, blocked = 'none', answer, verifiedBy, stopReason }) => {
    if (blocked !== 'none') completed = false;
    if (completed && (verify || requireVerification)) {
      verifiedBy = undefined;
      if (verify && await checkGoal().catch(() => false)) {
        verifiedBy = 'goal';
      } else {
        completed = false;
        stopReason = 'verification_failed';
        answer = 'Completion could not be verified. Check the target before retrying.';
      }
    }
    if (!completed && blocked === 'none') stopReason ??= 'model_incomplete';
    const receipt = { ...(verifiedBy && { verifiedBy }), ...(stopReason && { stopReason }) };
    // 已通过本地确定性断言验证的结果，不再被临界超时推翻
    if (!verifiedBy) deadline.throwIfAborted();
    await trace.record('task_finished', {
      completed,
      blocked,
      ...receipt,
      ...(answer !== undefined ? { answerPreview: sanitizeTraceText(String(answer), 300) } : {}),
    });
    return await finalizeResult({
      completed,
      ...receipt,
      blocked,
      answer,
      steps: stepCount,
      actions: actionLog,
      modelRequests,
      usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
      screenshots,
      traceId: trace.id,
    });
  };

  const desktopTaskId = trace?.id || `desk-${Date.now()}`;
  const onDeadlineAbort = () => {
    void helper.call('task_revoke', { taskId: desktopTaskId, reason: userAbortedReason || 'aborted' }, { timeoutMs: 1500 }).catch(() => {});
  };
  deadline.addEventListener('abort', onDeadlineAbort, { once: true });

  const runLoop = async () => {
  if ((requireVerification && !verify) || (verify && groundingMode === 'vision')) {
    return await finishTask({
      completed: false, stopReason: verify ? 'verification_unavailable' : 'verification_required',
      answer: 'Provide AX checks and a compatible grounding mode before dispatch.',
    });
  }
  void warmGatewayConnection(config.gatewayUrl).catch(() => {});
  const healthInfo = await helper.call('health', {}, { signal: deadline }).catch(() => null);
  helperCapabilities = healthInfo?.capabilities || {};
  await helper.call('task_begin', {
    taskId: desktopTaskId,
    safetyMonitor: Boolean(helperCapabilities.safetyMonitor && !effectiveReadOnly && !background),
  }, { signal: deadline }).catch(err => {
    if (err?.code !== 'UNKNOWN_METHOD') throw err;
  });
  // Preserve existing window order by default: if targetApp already has a visible window,
  // bind its windowId & localized alias without stealing or changing window focus.
  // Only launch targetApp if no visible window exists yet.
  let initialWinSnap = null;
  if (targetApp && !effectiveReadOnly) {
    const beforeFocus = await helper.call('list_windows', {}, { signal: deadline });
    for (const alias of resolveDesktopAppCandidates(targetApp, beforeFocus.platform || process.platform)) {
      if (!allowedApps.some(item => item.toLowerCase() === alias.toLowerCase())) allowedApps.push(alias);
    }
    const existingMatch = resolveMatchingWindow(beforeFocus);
    if (existingMatch) {
      initialWinSnap = beforeFocus;
      if (effectiveWindowId === undefined) effectiveWindowId = existingMatch.windowId;
      if (existingMatch.appName && !allowedApps.some(item => item.toLowerCase() === existingMatch.appName.toLowerCase())) {
        allowedApps.push(existingMatch.appName);
      }
    } else {
      if (background) {
        await trace.record('blocked', {
          code: 'BACKGROUND_FOREGROUND_REQUIRED',
          reason: 'background_target_window_missing',
          targetApp,
        }).catch(() => {});
        throw createBackgroundForegroundRequiredError(
          'focus_app',
          `targetApp "${targetApp}" has no existing visible window; launching or focusing it requires foreground mode`,
          { reason: 'target_window_missing', category: 'foreground_focus' },
        );
      }
      const candidates = resolveDesktopAppCandidates(targetApp, beforeFocus.platform || process.platform);
      let focused = false;
      let lastFocusErr = null;
      for (const candidate of candidates) {
        try {
          await helper.call('perform_action', { action: 'focus_app', appName: candidate }, { signal: deadline });
          if (!allowedApps.some(item => item.toLowerCase() === candidate.toLowerCase())) allowedApps.push(candidate);
          focused = true;
          break;
        } catch (err) {
          lastFocusErr = err;
        }
      }
      if (!focused && lastFocusErr) throw lastFocusErr;
      const afterFocus = await helper.call('list_windows', {}, { signal: deadline });
      initialWinSnap = afterFocus;
      if (afterFocus.focusedApp && afterFocus.focusedApp !== beforeFocus.focusedApp) {
        if (!allowedApps.some(item => item.toLowerCase() === afterFocus.focusedApp.toLowerCase())) allowedApps.push(afterFocus.focusedApp);
        if (effectiveWindowId === undefined && afterFocus.focusedWindowId) {
          effectiveWindowId = afterFocus.focusedWindowId;
        }
      }
      await trace.record('auto_focus_app', { targetApp, resolvedApp: afterFocus.focusedApp, resolvedWindowId: effectiveWindowId });
    }
  }

  const initialObs = await captureObservation('step-0', targetApp || effectiveWindowId ? 'window' : 'full', true, {
    prefetchedWinSnap: initialWinSnap,
  });
  const goalId = targetWindowId ?? effectiveWindowId ?? initialObs.winSnap.focusedWindowId;
  goalWindow = initialObs.winSnap.windows?.find(w => w.windowId === goalId && goalId != null
    && (!targetApp || resolveDesktopAppCandidates(targetApp, initialObs.winSnap.platform)
      .some(candidate => matchesAppName(w.appName, candidate))));
  // A matching final value proves current state only. Require a comparable pre-dispatch observation for an effect.
  const before = initialObs.a11y;
  if (verify && !helper.dispatchStarted && goalWindow && effectiveWindowId === goalId
    && before?.elements?.length && !before.truncated
    && (before.windowId == null || before.windowId === goalId)
    && (before.pid == null || before.pid === goalWindow.pid)) {
    goalInitiallyUnmet = verify.some(check => !matchesResult(before, check));
  }
  const runtimePlatform = initialObs.winSnap?.platform || process.platform;
  platformCaps = getDesktopPlatformCapabilities(runtimePlatform).capabilities;
  const WINDOWS_ONLY_TOOLS = new Set(['drag_path', 'mouse_move_relative', 'key_hold', 'show_desktop']);
  const filterPlatformTools = toolsList => toolsList
    .filter(t => {
      if (runtimePlatform !== 'win32' && WINDOWS_ONLY_TOOLS.has(t.name)) return false;
      if (t.name === 'window_manage' && !platformCaps.windowManage) return false;
      if (t.name === 'annotate' && !platformCaps.imageAnnotations) return false;
      if (t.name === 'guide_step' && !platformCaps.liveGuideOverlay) return false;
      if (t.name === 'clipboard' && !platformCaps.clipboard) return false;
      return true;
    })
    .map(t => {
      if (t.name === 'wait_for' && !platformCaps.visualWait) {
        return {
          ...t,
          input_schema: {
            ...t.input_schema,
            properties: {
              ...t.input_schema.properties,
              condition: {
                ...t.input_schema.properties.condition,
                enum: ['text_appear', 'text_disappear', 'window_appear', 'window_disappear'],
              },
            },
          },
        };
      }
      return t;
    });
  fullTools = filterPlatformTools(fullTools);
  activeTools = filterPlatformTools(activeTools);
  if (effectiveShowIndicator && platformCaps.overlayAnnotations) {
    const ovRes = await helper.call('overlay_show', {
      title: 'AAP Computer Use 运行中',
      detail: `${goal.slice(0, 42)} · Ctrl+Alt+F12 退出`,
    }, { signal: deadline }).catch(() => null);
    if (ovRes?.shown) overlayShownByTask = true;
  }
  if (recConfig?.mode === 'auto') {
    await startRecordingSession();
    await captureRecordingFrame({ hudText: 'Start' });
  }
  // 仅在 Helper 真正执行过鼠标定位动作后再记录 expectedCursor，避免用户在首轮模型思考期间挪动鼠标误触发熔断
  expectedCursor = null;

  const initialGuard = checkWindowGuard(initialObs.winSnap, {
    targetApp: allowedApps.length ? allowedApps : undefined,
    targetWindowId: effectiveWindowId,
  });
  if (!initialGuard.ok && initialGuard.code === 'SENSITIVE_WINDOW_BLOCKED') {
    await trace.record('blocked', { code: initialGuard.code });
    return await finalizeResult({
      completed: false,
      blocked: 'sensitive',
      answer: initialGuard.message,
      error: initialGuard,
      steps: 0,
      modelRequests: 0,
      usage: { inputTokens: 0, outputTokens: 0 },
      screenshots,
      traceId: trace.id,
    });
  }

  const system = buildDesktopSystemPrompt({
    targetApp,
    readOnly: effectiveReadOnly,
    background,
    platform: initialObs.winSnap?.platform || process.platform,
    recordVideoMode: recConfig?.mode || null,
    groundingMode,
    guideMode,
    compact: taskRoute.compactPrompt && process.env.AAP_COMPACT_PROMPT !== '0',
    toolset: usingCoreToolset ? 'core' : 'full',
  });
  const displaysSummary = Array.isArray(initialObs.winSnap?.displays)
    ? initialObs.winSnap.displays.map(d => `displayId=${d.id}${d.isMain ? '(MAIN)' : ''} bounds=${JSON.stringify(d.bounds)} scale=${d.scaleFactor}`).join('; ')
    : 'unknown';
  const messages = [
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text: [
            `Goal: ${goal}`,
            ...(targetApp ? [`Target app hint: ${targetApp}`] : []),
            `Grounding mode: ${groundingMode}`,
            `Displays: ${displaysSummary}`,
            `Focused app: ${initialObs.winSnap.focusedApp || 'unknown'}`,
            `Logical capture bounds: ${JSON.stringify(initialObs.cap.logicalBounds)}`,
            'Initial UI elements:',
            formatElementsSummary(initialObs.a11y, initialObs.ocrElements),
          ].join('\n'),
        },
        ...(initialObs.cap?.base64
          ? [{
              type: 'image',
              source: {
                type: 'base64',
                media_type: initialObs.cap.mimeType || 'image/png',
                data: initialObs.cap.base64,
              },
            }]
          : []),
      ],
    },
  ];

  let finishNudged = false;
  let stagnantKey;
  let stagnantCount = 0;
  while (stepCount <= maxSteps) {
    deadline.throwIfAborted();
    const midpointEscalate = stepCount >= 5 && stepCount >= Math.floor(maxSteps * 0.5);
    if (!promotedToFullTools && (lastActionErrorStreak >= 2 || midpointEscalate)) {
      promotedToFullTools = true;
      activeTools = fullTools;
    }
    if ((activeThinking === 'off' || !activeThinking) && lastActionErrorStreak >= 2 && process.env.AAP_ADAPTIVE_THINKING !== '0') {
      activeThinking = 'low';
    }
    let escalatedJustActivated = false;
    if (!escalatedModelActive && resolveEscalationConfig && (lastActionErrorStreak >= 2 || midpointEscalate)) {
      escalatedModelActive = true;
      escalatedJustActivated = true;
      const esc = await resolveEscalationConfig(deadline).catch(() => null);
      if (esc?.route) {
        activeGatewayUrl = esc.gatewayUrl || activeGatewayUrl;
        activeAuthToken = esc.authToken || activeAuthToken;
        activeRoute = esc.route;
        activeProtocol = esc.protocol || activeProtocol;
        activeProviderSort = esc.providerSort ?? activeProviderSort;
      }
    }
    const verificationOnly = stepCount === maxSteps;
    const baseRetainedImages = Math.max(MAX_RETAINED_IMAGES, Number.parseInt(process.env.AAP_RETAINED_IMAGES || '3', 10) || 3);
    const maxImages = escalatedModelActive ? Math.min(baseRetainedImages, 2) : baseRetainedImages;
    const foldStride = escalatedModelActive ? (escalatedJustActivated ? 1 : 2) : 2;
    const prunedMessages = pruneMessageImages(messages, maxImages, { compactText: true, foldStride });
    let outboundMessages = prunedMessages;
    if (verificationOnly) {
      const budgetNote = {
        type: 'text',
        text: 'The action budget is exhausted. Call finish({ completed, answer, blocked }) now based on the observed evidence (preserve exact observed IDs/values verbatim). Do not request another action or observation.',
      };
      const lastMsg = prunedMessages[prunedMessages.length - 1];
      if (lastMsg?.role === 'user' && Array.isArray(lastMsg.content)) {
        outboundMessages = [...prunedMessages.slice(0, -1), { ...lastMsg, content: [...lastMsg.content, budgetNote] }];
      } else {
        outboundMessages = [...prunedMessages, { role: 'user', content: [budgetNote] }];
      }
    }
    modelRequests += 1;
    const reqStart = performance.now();
    const { body } = await callMessagesApi({
      gatewayUrl: activeGatewayUrl,
      authToken: activeAuthToken,
      route: activeRoute,
      protocol: activeProtocol,
      providerSort: activeProviderSort,
      thinking: activeThinking,
      system,
      messages: outboundMessages,
      tools: verificationOnly ? activeTools.filter(tool => tool.name === 'finish') : activeTools,
      maxTokens: activeThinking === 'off' ? 1024 : 2048,
      signal: deadline,
      onProgress: () => onProgress?.({ kind: 'model_stream', turn: modelRequests }),
    });
    onProgress?.({ kind: 'model_turn', turn: modelRequests });
    const reqMs = Math.round(performance.now() - reqStart);
    const cacheReadTok = body.usage?.cache_read_input_tokens ?? 0;
    totalInputTokens += body.usage?.input_tokens ?? 0;
    totalOutputTokens += body.usage?.output_tokens ?? 0;
    totalCacheReadTokens += cacheReadTok;
    const assistantContent = Array.isArray(body.content) ? body.content : [];
    const toolUses = assistantContent.filter(b => b.type === 'tool_use' && (!verificationOnly || b.name === 'finish'));
    const thoughtSummary = sanitizeTraceText(
      assistantContent.filter(b => b.type === 'text').map(b => b.text).join(' '),
      200,
    );
    await trace.record('model_turn', {
      turn: modelRequests,
      model: activeRoute,
      thinkingEffort: activeThinking || 'off',
      ...(escalatedModelActive ? { escalated: true } : {}),
      durationMs: reqMs,
      stopReason: body.stop_reason,
      inputTokens: body.usage?.input_tokens ?? 0,
      outputTokens: body.usage?.output_tokens ?? 0,
      ...(cacheReadTok > 0 ? { cacheReadInputTokens: cacheReadTok } : {}),
      messageCount: prunedMessages.length,
      imageCount: countImagesInMessages(prunedMessages),
      plannedTools: toolUses.map(t => t.name),
      ...(thoughtSummary ? { thoughtSummary } : {}),
    });

    messages.push({ role: 'assistant', content: assistantContent });
    if (toolUses.length === 0) {
      if (verificationOnly) break;
      if (!finishNudged && stepCount <= maxSteps) {
        finishNudged = true;
        messages.push({
          role: 'user',
          content: [{
            type: 'text',
            text: 'You stopped without calling the required "finish" tool. Call finish({ completed: true, answer: "..." }) now if the task is complete and verified (preserving exact observed IDs/values verbatim), or call the next action tool.',
          }],
        });
        continue;
      }
      const textAnswer = assistantContent
        .filter(b => b.type === 'text')
        .map(b => b.text)
        .join('\n')
        .trim();
      return await finishTask({
        completed: false,
        stopReason: 'no_finish_tool_call',
        answer: textAnswer || 'Model stopped without calling finish to confirm completion.',
      });
    }

    const toolResults = [];
    for (const call of toolUses) {
      if (deadline.aborted) break;
      onProgress?.({ kind: 'tool_start', tool: call.name, step: stepCount + 1 });
      const input = call.input ?? {};
      const localAnswer = toolUses.length === 1 && guideMode === 'off' && recConfig?.mode !== 'manual'
        && typeof input.finishAnswer === 'string' ? input.finishAnswer.trim() : '';
      if (call.name === 'finish') {
        return await finishTask({
          completed: input.completed === true,
          blocked: input.blocked ?? 'none',
          answer: String(input.answer ?? ''),
        });
      }

      if (stepCount >= maxSteps) {
        toolResults.push({ type: 'tool_result', tool_use_id: call.id, is_error: true, content: [{
          type: 'text', text: 'The action budget is exhausted. No action was dispatched.',
        }] });
        continue;
      }
      // Count identical ineffective requests only. A changed target or a new strategy resets the streak.
      const actionKey = JSON.stringify([effectiveWindowId, call.name, input.actions ?? input]);
      if (actionKey !== stagnantKey) stagnantCount = 0;
      if (stagnantCount >= 2) {
        return await finishTask({
          completed: false, stopReason: 'no_progress',
          answer: 'Repeated action produced no observable progress. Inspect the target before retrying.',
        });
      }
      stagnantKey = actionKey;
      const previousCount = stagnantCount;
      stagnantCount = 0;
      stepCount += 1;
      if (effectiveShowIndicator && overlayShownByTask) {
        void helper.call('overlay_update', {
          detail: `Step ${stepCount}/${maxSteps}: ${call.name} · Ctrl+Alt+F12 退出`,
        }).catch(() => {});
      }
      const isReadOnlyTool = ['list_windows', 'observe', 'switch_display', 'wait', 'wait_for', 'annotate', 'recording', 'guide_step'].includes(call.name)
        || (call.name === 'clipboard' && input.action === 'read');
      const isMutating = !isReadOnlyTool;

      if (effectiveReadOnly && isMutating && !(call.name === 'scroll' && guideMode !== 'copilot')) {
        return await finishTask({ completed: false, blocked: 'permission', answer: 'Action disallowed in read-only mode.' });
      }

      // Guard before mutating actions:
      // - Always block sensitive windows (Keychain / password prompts) on BOTH focused and target window.
      // - Detect human mouse takeover (>=40px manual cursor movement) and yield immediately.
      // - Do NOT force-require the target window to be focused beforehand so we preserve original window order.
      let preActionWinSnap = null;
      if (isMutating) {
        if (call.name !== 'focus_app') {
          preActionWinSnap = await helper.call('list_windows', {}, { signal: deadline });
          const guard = checkWindowGuard(preActionWinSnap, { targetWindowId: effectiveWindowId });
          if (!guard.ok && guard.code === 'SENSITIVE_WINDOW_BLOCKED') {
            await trace.record('guard_blocked', { code: guard.code, message: guard.message });
            return await finalizeResult({
              completed: false,
              blocked: 'sensitive',
              answer: guard.message,
              error: guard,
              steps: stepCount,
              actions: actionLog,
              modelRequests,
              usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
              screenshots,
              traceId: trace.id,
            });
          }
          if (process.env.AAP_STRICT_HUMAN_TAKEOVER === '1' && !background && expectedCursor && preActionWinSnap?.cursor && call.name !== 'clipboard') {
            const takeover = detectHumanTakeover(expectedCursor, preActionWinSnap.cursor, HUMAN_INTERRUPT_THRESHOLD_PX);
            if (takeover) {
              takeoverMachine.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
              const summary = takeoverSummary({
                distancePx: takeover.distancePx,
                expectedCursor,
                actualCursor: preActionWinSnap.cursor,
              });
              humanTakeoverSnapshot = summary;
              const msg = `Human mouse movement detected (${takeover.distancePx}px away from expected cursor). Yielding control immediately. Start a new desktop_task and re-observe before dispatching again.`;
              await trace.record('human_takeover', {
                step: stepCount,
                ...summary,
                expectedCursor,
                actualCursor: preActionWinSnap.cursor,
              });
              await trace.record('user_aborted', {
                reason: 'cursor_movement',
                humanTakeover: true,
                steps: stepCount,
                state: summary.state,
                epoch: summary.epoch,
                requiresReobservationToResume: true,
              });
              actionLog.push({
                step: stepCount,
                tool: 'human_takeover',
                mode: 'blocked',
                targeting: 'none',
                effect: 'not_dispatched',
                state: summary.state,
                epoch: summary.epoch,
                reason: summary.reason,
                source: summary.source,
                requiresReobservationToResume: true,
                distancePx: takeover.distancePx,
              });
              return await finalizeResult({
                completed: false,
                blocked: 'human_takeover',
                answer: msg,
                error: {
                  ...takeover,
                  state: summary.state,
                  epoch: summary.epoch,
                  requiresReobservationToResume: true,
                },
                steps: stepCount,
                actions: actionLog,
                modelRequests,
                usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
                screenshots,
                traceId: trace.id,
              });
            }
          }
        }
      }

      try {
        if (background) {
          const backgroundTool = call.name === 'clipboard'
            ? (input.action === 'read' ? 'clipboard_read' : 'clipboard_write')
            : call.name;
          const backgroundVerdict = ['list_windows', 'observe', 'switch_display', 'wait', 'wait_for', 'annotate', 'finish', 'act_batch'].includes(backgroundTool)
            ? { ok: true }
            : evaluateBackgroundAction(backgroundTool, input);
          if (!backgroundVerdict.ok) throw backgroundErrorForVerdict(backgroundVerdict);
        }
        if (preActionWinSnap && ownedWindowAnchorId !== undefined && effectiveWindowId !== undefined &&
            !preActionWinSnap.windows?.some(window => window.windowId === effectiveWindowId)) {
          throw Object.assign(new Error('The owned window closed before this action was dispatched.'), { code: 'WINDOW_NOT_FOUND' });
        }
        if (call.name === 'list_windows') {
          const winSnap = await helper.call('list_windows', {}, { signal: deadline });
          const needle = input.appFilter?.trim().toLowerCase();
          const filtered = needle
            ? winSnap.windows.filter(w => w.appName?.toLowerCase().includes(needle) || w.title?.toLowerCase().includes(needle))
            : winSnap.windows;
          toolResults.push({
            type: 'tool_result',
            tool_use_id: call.id,
            content: [{
              type: 'text',
              text: JSON.stringify({
                displays: winSnap.displays,
                focusedApp: winSnap.focusedApp,
                focusedWindowId: winSnap.focusedWindowId,
                windows: filtered.slice(0, 30),
              }),
            }],
          });
          continue;
        }

        if (call.name === 'observe') {
          const isPlainObserve = !input.region && !input.highDetail && typeof input.windowId !== 'number' && typeof input.displayId !== 'number';
          if (isPlainObserve && lastToolWasPlainObserve) {
            stagnantCount = previousCount + 1;
            toolResults.push({
              type: 'tool_result',
              tool_use_id: call.id,
              is_error: true,
              content: [{ type: 'text', text: 'You already have the latest observation. Take an action (click/act_batch/hotkey/scroll), pass region/highDetail to inspect closer, or call finish.' }],
            });
            continue;
          }
          lastToolWasPlainObserve = isPlainObserve;
          let hasValidInputWindowId = false;
          if (typeof input.windowId === 'number' && await resolveValidWindowId(input.windowId)) {
            hasValidInputWindowId = true;
            effectiveWindowId = input.windowId;
            ownedWindowAnchorId = undefined;
          }
          const obs = await captureObservation(
            `step-${stepCount}`,
            input.mode || (targetApp || effectiveWindowId ? 'window' : 'full'),
            input.includeAccessibility !== false,
            {
              overrideDisplayId: input.displayId,
              highDetail: Boolean(input.highDetail),
              region: input.region,
              exactWindow: hasValidInputWindowId,
            },
          );
          toolResults.push({
            type: 'tool_result',
            tool_use_id: call.id,
            content: [
              {
                type: 'text',
                text: [
                  `Active windowId=${obs.a11y?.windowId ?? effectiveWindowId ?? 'unknown'} ("${obs.a11y?.windowTitle || ''}") — listed element IDs belong only to this window.`,
                  `Focused app: ${obs.winSnap.focusedApp || 'unknown'} (fidelity: ${obs.spec.tier})`,
                  `Logical capture bounds: ${JSON.stringify(obs.cap.logicalBounds)}`,
                  formatElementsSummary(obs.a11y, obs.ocrElements),
                ].join('\n'),
              },
              ...(obs.cap.base64
                ? [{
                    type: 'image',
                    source: {
                      type: 'base64',
                      media_type: obs.cap.mimeType || 'image/jpeg',
                      data: obs.cap.base64,
                    },
                  }]
                : []),
            ],
          });
          continue;
        }

        if (call.name === 'act_batch') {
          lastToolWasPlainObserve = false;
          const batch = Array.isArray(input.actions) ? input.actions.slice(0, 8) : [];
          if (batch.length === 0) throw new Error('act_batch requires at least one action.');
          if (typeof input.windowId === 'number' && await resolveValidWindowId(input.windowId)) {
            effectiveWindowId = input.windowId;
            ownedWindowAnchorId = undefined;
            restoreWindowObservationCache(input.windowId);
          }
          const resultWindowId = effectiveWindowId;
          const checks = input.verify;
          const hasChecks = Array.isArray(checks) && checks.length >= 1 && checks.length <= 8
            && checks.every(check => typeof check?.text === 'string' && check.text.trim()
              && (check.title === undefined || (typeof check.title === 'string' && check.title.trim())));
          const changedChecks = hasChecks && latestA11y && checks.some(check => !matchesResult(latestA11y, check));
          const completedInBatch = [];
          const batchNotes = [];
          let batchError = null;
          let failedIndex = -1;
          for (let i = 0; i < batch.length; i++) {
            const item = normalizeDesktopActionItem(batch[i]);
            batch[i] = item;
            try {
              await narrateAction(item.type, item, stepCount);
              const stepRes = await executeSingleAction(item.type, item, stepCount, i === 0 ? preActionWinSnap : null);
              completedInBatch.push(`${item.type}${item.elementId ? `(${item.elementId})` : item.appName ? `(${item.appName})` : ''}`);
              if (item.type === 'clipboard_read' && stepRes?.text !== undefined) {
                batchNotes.push(`Clipboard text: ${JSON.stringify(stepRes.text)}`);
              }
            } catch (err) {
              if (isElevatedFocusLockError(err)) throw err;
              batchError = err;
              failedIndex = i;
              break;
            }
          }
          if (batchError) {
            stagnantCount = previousCount + 1;
            lastActionErrorStreak += 1;
            const failedItem = batch[failedIndex];
            const remaining = batch.slice(failedIndex).map(it => `${it.type}${it.elementId ? `(${it.elementId})` : ''}`);
            await trace.record('action_error', {
              step: stepCount,
              tool: 'act_batch',
              failedIndex,
              failedType: failedItem?.type,
              failedItemKeys: failedItem && typeof failedItem === 'object' ? Object.keys(failedItem) : [],
              completedCount: completedInBatch.length,
              totalCount: batch.length,
              code: batchError.code,
              message: batchError.message,
            });
            const escalateDetail = lastActionErrorStreak >= 2;
            const postObs = await captureObservation(`step-${stepCount}`, targetApp || effectiveWindowId ? 'window' : 'full', true, {
              highDetail: escalateDetail,
            });
            toolResults.push({
              type: 'tool_result',
              tool_use_id: call.id,
              is_error: true,
              content: [
                {
                  type: 'text',
                  text: [
                    `Batch stopped at step ${failedIndex + 1}/${batch.length} (${failedItem?.type || 'unknown'}${failedItem?.elementId ? `:${failedItem.elementId}` : ''}): ${batchError.message}`,
                    `Already executed (${completedInBatch.length}): ${completedInBatch.length > 0 ? completedInBatch.join(' -> ') : 'none'}`,
                    `Remaining unexecuted (${remaining.length}): ${remaining.join(' -> ')}`,
                    'Do NOT repeat already executed steps; continue from the remaining steps using the fresh observation below.',
                    ...(escalateDetail
                      ? ['ESCALATION: Repeated errors/no-change detected. Upgraded capture to high detail — prefer A11y elementId (e#), ax_press, or hotkey over raw coordinates.']
                      : []),
                    `Focused app: ${postObs.winSnap.focusedApp || 'unknown'} (fidelity: ${postObs.spec.tier})`,
                    formatElementsSummary(postObs.a11y, postObs.ocrElements),
                  ].join('\n'),
                },
                ...(postObs.cap.base64
                  ? [{
                      type: 'image',
                      source: {
                        type: 'base64',
                        media_type: postObs.cap.mimeType || 'image/jpeg',
                        data: postObs.cap.base64,
                      },
                    }]
                  : []),
              ],
            });
            continue;
          }
          // Only run wait_for_settle when explicitly requested via waitForSettleMs and batch does not end with wait
          const endsWithWait = batch[batch.length - 1]?.type === 'wait';
          const settleMs = !endsWithWait && typeof input.waitForSettleMs === 'number' && input.waitForSettleMs > 0
            ? input.waitForSettleMs
            : 0;
          let settleNote = '';
          let sawNoChange = false;
          if (settleMs > 0) {
            const settleStart = performance.now();
            const settleRes = await helper.call('perform_action', {
              action: 'wait_for_settle',
              ...(effectiveWindowId !== undefined ? { windowId: effectiveWindowId } : {}),
              durationMs: settleMs,
            }, { signal: deadline, timeoutMs: Math.max(20_000, settleMs + 8_000) }).catch(() => null);
            const settleDurationMs = Math.round(performance.now() - settleStart);
            if (settleRes?.note) {
              settleNote = ` (${settleRes.note})`;
              sawNoChange = settleRes.note.includes('sawChange=false');
              if (sawNoChange) lastActionErrorStreak += 1;
              else lastActionErrorStreak = 0;
              await trace.record('wait_for_settle', { step: stepCount, durationMs: settleDurationMs, note: settleRes.note });
            }
          }
          const escalateNoChange = sawNoChange && lastActionErrorStreak >= 2;
          const canVerify = changedChecks && resultWindowId !== undefined;
          const prevFocusedApp = latestWinSnap?.focusedApp;
          const prevA11yCount = latestA11y?.elements?.length ?? 0;
          const useA11yFirstBatchFollowup = process.env.AAP_DESKTOP_A11Y_FIRST === '1'
            && taskRoute.skipFollowupImages
            && !escalateNoChange
            && !sawNoChange
            && lastActionErrorStreak === 0
            && !hasChecks
            && (latestA11y?.elements?.length ?? 0) >= 5;
          const postObs = await captureObservation(`step-${stepCount}`, targetApp || effectiveWindowId ? 'window' : 'full', true, {
            highDetail: escalateNoChange,
            skipImage: useA11yFirstBatchFollowup,
            verifyResult: canVerify ? (a11y, windowId, snap) => windowId === resultWindowId
              && checkSensitiveWindow(snap, { targetWindowId: resultWindowId }).ok && checks.every(check => matchesResult(a11y, check)) : undefined,
            skipCaptureOnMatch: Boolean(localAnswer),
          });
          if (!background && expectedCursor && postObs?.winSnap?.cursor) {
            expectedCursor = postObs.winSnap.cursor;
          }
          if (postObs?.winSnap) {
            const afterA11yCount = postObs.a11y?.elements?.length ?? 0;
            await trace.record('action_effect', {
              step: stepCount,
              focusedAppBefore: prevFocusedApp,
              focusedAppAfter: postObs.winSnap.focusedApp,
              focusChanged: Boolean(prevFocusedApp && postObs.winSnap.focusedApp && prevFocusedApp !== postObs.winSnap.focusedApp),
              a11yCountBefore: prevA11yCount,
              a11yCountAfter: afterA11yCount,
              a11yDelta: afterA11yCount - prevA11yCount,
              sawChange: !sawNoChange,
            }).catch(() => {});
          }
          if (hasChecks) {
            await trace.record('batch_verification', { step: stepCount, checkCount: checks.length, verified: postObs.verified === true });
          }
          if (localAnswer && postObs.verified) {
            return await finishTask({ completed: true, answer: localAnswer, verifiedBy: 'batch' });
          }
          toolResults.push({
            type: 'tool_result',
            tool_use_id: call.id,
            content: [
              {
                type: 'text',
                text: [
                  `Batch succeeded (${completedInBatch.length} actions): ${completedInBatch.join(' -> ')}${settleNote}`,
                  ...batchNotes,
                  ...(input.verify !== undefined ? [postObs.verified
                    ? 'Exact result checks passed in the fresh accessibility state.'
                    : 'Exact result checks were not confirmed. Inspect this fresh state before continuing.'] : []),
                  ...(escalateNoChange
                    ? ['ESCALATION: 2+ consecutive actions caused no UI change. Upgraded observation to high detail. Stop using raw coordinates — use a listed A11y elementId (e# / ax_press), OCR id (t#), or a keyboard shortcut (hotkey) instead.']
                    : sawNoChange
                      ? ['WARNING: No visual UI change was detected after this batch. Do NOT repeat the exact same coordinates—adjust coordinates, pick an A11y/OCR elementId, or use a hotkey.']
                      : []),
                  `Focused app: ${postObs.winSnap.focusedApp || 'unknown'} (fidelity: ${postObs.spec?.tier || 'metadata_only'})`,
                  formatElementsSummary(postObs.a11y, postObs.ocrElements),
                ].join('\n'),
              },
              ...(postObs.cap?.base64
                ? [{
                    type: 'image',
                    source: {
                      type: 'base64',
                      media_type: postObs.cap.mimeType || 'image/jpeg',
                      data: postObs.cap.base64,
                    },
                  }]
                : []),
            ],
          });
          continue;
        }

        if (call.name === 'clipboard') {
          lastToolWasPlainObserve = false;
          const actStart = performance.now();
          if (input.action === 'read') {
            const res = await helper.call('perform_action', { action: 'clipboard_read' }, { signal: deadline });
            const durationMs = Math.round(performance.now() - actStart);
            actionLog.push({ step: stepCount, tool: 'clipboard', action: 'read', durationMs });
            await trace.record('action', { step: stepCount, action: 'clipboard_read', durationMs, textLength: (res.text || '').length });
            toolResults.push({
              type: 'tool_result',
              tool_use_id: call.id,
              content: [{ type: 'text', text: JSON.stringify({ action: 'read', text: res.text ?? '' }) }],
            });
          } else {
            const text = String(input.text ?? '');
            await helper.call('perform_action', { action: 'clipboard_write', text }, { signal: deadline });
            const durationMs = Math.round(performance.now() - actStart);
            await captureRecordingFrame({ hudText: `Clipboard Write (${text.length} chars)` });
            actionLog.push({ step: stepCount, tool: 'clipboard', action: 'write', durationMs, textLength: text.length });
            await trace.record('action', { step: stepCount, action: 'clipboard_write', durationMs, textLength: text.length });
            toolResults.push({
              type: 'tool_result',
              tool_use_id: call.id,
              content: [{ type: 'text', text: `Clipboard updated (${text.length} characters).` }],
            });
          }
          continue;
        }

        if (call.name === 'switch_display') {
          lastToolWasPlainObserve = false;
          effectiveDisplayId = Number(input.displayId);
          effectiveWindowId = undefined;
          ownedWindowAnchorId = undefined;
          const obs = await captureObservation(`step-${stepCount}`, 'full', groundingMode !== 'vision', {
            overrideDisplayId: effectiveDisplayId,
          });
          await trace.record('switch_display', { step: stepCount, displayId: effectiveDisplayId });
          toolResults.push({
            type: 'tool_result',
            tool_use_id: call.id,
            content: [
              {
                type: 'text',
                text: [
                  `Switched active display to displayId=${effectiveDisplayId}.`,
                  `Logical capture bounds: ${JSON.stringify(obs.cap.logicalBounds)}`,
                  formatElementsSummary(obs.a11y, obs.ocrElements),
                ].join('\n'),
              },
              ...(obs.cap.base64
                ? [{ type: 'image', source: { type: 'base64', media_type: obs.cap.mimeType || 'image/jpeg', data: obs.cap.base64 } }]
                : []),
            ],
          });
          continue;
        }

        if (call.name === 'wait_for') {
          lastToolWasPlainObserve = false;
          const waitStart = performance.now();
          const maxWait = Math.max(500, Math.min(20_000, Number(input.timeoutMs) || 8_000));
          const needle = String(input.text || input.appFilter || '').trim().toLowerCase();
          let matched = false;
          let visualNote = '';
          if (input.condition === 'visual_change' || input.condition === 'visual_settle') {
            if (!platformCaps.visualWait) {
              throw Object.assign(new Error(`wait_for("${input.condition}") is not supported on this platform.`), { code: 'CAPABILITY_UNSUPPORTED' });
            }
            const vRes = await helper.call('perform_action', {
              action: 'wait_for_visual',
              mode: input.condition === 'visual_change' ? 'change' : 'settle',
              ...(effectiveWindowId !== undefined ? { windowId: effectiveWindowId } : effectiveDisplayId !== undefined ? { displayId: effectiveDisplayId } : {}),
              ...(input.region ? { region: input.region } : {}),
              timeoutMs: maxWait,
            }, { signal: deadline, timeoutMs: Math.max(20_000, maxWait + 8_000) });
            visualNote = vRes?.note || '';
            matched = visualNote.includes('visual_changed=') || visualNote.includes('settled=');
          } else {
          while (performance.now() - waitStart < maxWait) {
            deadline.throwIfAborted();
            if (input.condition === 'window_appear' || input.condition === 'window_disappear') {
              const snap = await helper.call('list_windows', {}, { signal: deadline });
              const found = snap.windows.some(w =>
                !needle || w.appName?.toLowerCase().includes(needle) || w.title?.toLowerCase().includes(needle));
              if ((input.condition === 'window_appear' && found) || (input.condition === 'window_disappear' && !found)) {
                matched = true;
                break;
              }
            } else {
              const a11y = await helper.call('accessibility_tree', {
                ...(effectiveWindowId !== undefined ? { windowId: effectiveWindowId } : {}),
                maxDepth: latestWinSnap?.platform === 'darwin' ? MACOS_AX_DEPTH : 10,
                maxNodes: 150,
              }, { signal: deadline }).catch(() => null);
              const hay = (a11y?.elements || [])
                .map(e => `${e.title || ''} ${e.value || ''} ${e.description || ''}`)
                .join('\n')
                .toLowerCase();
              const found = needle ? hay.includes(needle) : (a11y?.elements?.length ?? 0) > 0;
              if ((input.condition === 'text_appear' && found) || (input.condition === 'text_disappear' && !found)) {
                matched = true;
                break;
              }
            }
            await new Promise(r => setTimeout(r, 250));
          }
          }
          const durationMs = Math.round(performance.now() - waitStart);
          await trace.record('wait_for', { step: stepCount, condition: input.condition, text: input.text, matched, note: visualNote || undefined, durationMs });
          const obs = await captureObservation(`step-${stepCount}`, targetApp || effectiveWindowId ? 'window' : 'full', true);
          toolResults.push({
            type: 'tool_result',
            tool_use_id: call.id,
            content: [
              {
                type: 'text',
                text: [
                  `wait_for(${input.condition}${needle ? `, "${needle}"` : ''}) ${matched ? 'matched' : 'timed out'} in ${durationMs}ms.${visualNote ? ` (${visualNote})` : ''}`,
                  `Focused app: ${obs.winSnap.focusedApp || 'unknown'}`,
                  formatElementsSummary(obs.a11y, obs.ocrElements),
                ].join('\n'),
              },
              ...(obs.cap.base64
                ? [{ type: 'image', source: { type: 'base64', media_type: obs.cap.mimeType || 'image/jpeg', data: obs.cap.base64 } }]
                : []),
            ],
          });
          continue;
        }

        if (call.name === 'annotate') {
          if (!platformCaps.imageAnnotations) {
            throw Object.assign(new Error('annotate is not supported on this platform.'), { code: 'CAPABILITY_UNSUPPORTED' });
          }
          lastToolWasPlainObserve = false;
          const items = Array.isArray(input.annotations) ? input.annotations : [];
          if (items.length === 0) throw new Error('annotate requires at least one annotation.');
          const winBounds = latestFullCaptureBounds || latestA11y?.windowBounds || latestCapture?.logicalBounds || { x: 0, y: 0, width: 1280, height: 720 };
          const annRefBounds = input.region
            ? {
                x: winBounds.x + (input.region.x / 1000) * winBounds.width,
                y: winBounds.y + (input.region.y / 1000) * winBounds.height,
                width: Math.max(1, (input.region.width / 1000) * winBounds.width),
                height: Math.max(1, (input.region.height / 1000) * winBounds.height),
              }
            : winBounds;
          const resolved = items.map(item => {
            if (item.box) {
              return { box: item.box, label: item.label, severity: item.severity || 'bug' };
            }
            const el = latestA11y?.elements?.find(e => e.id === item.elementId);
            if (!el?.bounds) {
              throw new Error(`Annotation target "${item.elementId}" not found in latest accessibility snapshot.`);
            }
            return { box: boundsToNormalizedBox(el.bounds, annRefBounds, { minSize: 8 }), label: item.label, severity: item.severity || 'bug' };
          });
          const annPath = path.join(screenshotDir || config.screenshotRoot, `${trace.id}-annotated-${annotatedShots.length + 1}.png`);
          const useWin = effectiveWindowId !== undefined;
          const cap = await helper.call('capture', {
            mode: useWin ? 'window' : 'full',
            ...(useWin ? { windowId: effectiveWindowId, compositeWindow: !background } : effectiveDisplayId !== undefined ? { displayId: effectiveDisplayId } : {}),
            maxDimension: 1600,
            format: 'png',
            outputPath: annPath,
            includeBase64: false,
            ...(input.region ? { region: input.region } : {}),
            annotations: resolved,
          }, { signal: deadline });
          if (cap.path !== annPath || cap.mimeType !== 'image/png' || !await hasPngHeader(annPath)) {
            throw new Error('The annotation capture did not save a valid PNG at the requested output path.');
          }
          const withinImage = ({ box: { x, y, width, height } }) =>
            [x, y, width, height].every(Number.isFinite) && x >= 0 && y >= 0 && width > 0 && height > 0
            && x + width <= 1000 && y + height <= 1000;
          const refFullBounds = latestFullCaptureBounds || latestCapture?.logicalBounds;
          const sameBounds = cap.logicalBounds && refFullBounds
            && ['x', 'y', 'width', 'height'].every(key => cap.logicalBounds[key] === refFullBounds[key]);
          const verified = cap.annotationCount === resolved.length && sameBounds && !input.region && resolved.every(withinImage);
          const entry = { path: cap.path, count: resolved.length, labels: resolved.map(r => r.label) };
          annotatedShots.push(entry);
          screenshots.push({ tag: `annotated-${annotatedShots.length}`, path: cap.path, mimeType: 'image/png', fidelityTier: 'high' });
          await trace.record('annotate', { ...entry, verified });
          const receipt = verified
            ? `Annotation capture succeeded. Verified ${entry.count} numbered marker(s) in the PNG saved at ${entry.path}.`
            : `PNG saved at ${entry.path}. Review the saved preview to confirm the requested markers.`;
          if (verified && localAnswer && !input.includePreview) {
            return await finishTask({ completed: true, answer: `${localAnswer}\n${receipt}`, verifiedBy: 'annotation' });
          }
          const preview = input.includePreview || !verified ? await readFile(annPath, { signal: deadline }) : null;
          toolResults.push({
            type: 'tool_result',
            tool_use_id: call.id,
            content: [
              { type: 'text', text: receipt },
              ...(preview ? [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: preview.toString('base64') } }] : []),
            ],
          });
          continue;
        }

        if (call.name === 'guide_step') {
          if (!platformCaps.liveGuideOverlay) {
            throw Object.assign(new Error('guide_step is not supported on this platform.'), { code: 'CAPABILITY_UNSUPPORTED' });
          }
          lastToolWasPlainObserve = false;
          const items = Array.isArray(input.markers) ? input.markers : [];
          if (items.length === 0) throw new Error('guide_step requires at least one marker.');
          const refBounds = latestFullCaptureBounds || latestA11y?.windowBounds || latestCapture?.logicalBounds || { x: 0, y: 0, width: 1280, height: 720 };
          const resolvedMarkers = items.map((m, i) => {
            let box = m.box;
            if (!box && m.elementId) {
              const el = latestA11y?.elements?.find(e => e.id === m.elementId)
                || latestOcrElements?.find(e => e.id === m.elementId);
              if (el?.bounds) {
                box = boundsToNormalizedBox(el.bounds, refBounds, { minSize: 12 });
              }
            }
            if (!box) throw new Error(`guide_step marker #${i + 1} requires box or resolvable elementId.`);
            return {
              box,
              step: m.step || String(stepCount),
              title: m.title || '',
              instruction: m.instruction || '',
              style: m.style || 'action',
            };
          });
          const banner = input.banner
            || (guideMode === 'copilot'
              ? `步骤 ${stepCount}：请按高亮指引操作（完成后自动继续，或按 Ctrl+Alt+N 下一步 / Ctrl+Alt+F12 退出）`
              : `步骤 ${stepCount}：${resolvedMarkers[0]?.title || ''}`);
          const guideShowRes = await helper.call('guide_show', {
            ...(effectiveWindowId !== undefined ? { windowId: effectiveWindowId } : effectiveDisplayId !== undefined ? { displayId: effectiveDisplayId } : {}),
            markers: resolvedMarkers,
            banner,
          }, { signal: deadline }).catch(err => ({ shown: false, error: err.message }));
          await captureRecordingFrame({ hudText: `Guide: ${resolvedMarkers[0]?.title || banner.slice(0, 32)}` });
          await trace.record('guide_step', { step: stepCount, markerCount: resolvedMarkers.length, waitMode: input.waitMode || (guideMode === 'copilot' ? 'visual_change' : 'none'), shown: guideShowRes?.shown });

          const waitMode = input.waitMode || (guideMode === 'copilot' ? 'visual_change' : 'none');
          let advanceReason = 'shown';
          if (waitMode !== 'none') {
            const maxWait = Math.max(1000, Math.min(60_000, Number(input.timeoutMs) || 30_000));
            let nextFn = null;
            let onWaitAbort = null;
            let manualTimer = null;
            const nextPromise = new Promise(resolve => {
              nextFn = reason => resolve({ reason });
              onWaitAbort = () => resolve({ reason: 'aborted' });
              userNextWaiters.add(nextFn);
              deadline.addEventListener('abort', onWaitAbort, { once: true });
            });
            let visualAbort = null;
            try {
              if (waitMode === 'manual') {
                const timerP = new Promise(resolve => {
                  manualTimer = setTimeout(() => resolve({ reason: 'timeout' }), maxWait);
                  manualTimer.unref?.();
                });
                const res = await Promise.race([nextPromise, timerP]);
                advanceReason = res.reason;
              } else {
                visualAbort = new AbortController();
                const visualSignal = AbortSignal.any([deadline, visualAbort.signal]);
                const visualP = helper.call('perform_action', {
                  action: 'wait_for_visual',
                  mode: 'change',
                  ...(effectiveWindowId !== undefined ? { windowId: effectiveWindowId } : effectiveDisplayId !== undefined ? { displayId: effectiveDisplayId } : {}),
                  timeoutMs: maxWait,
                }, { signal: visualSignal, timeoutMs: Math.max(20_000, maxWait + 8_000) })
                  .then(r => ({ reason: r?.note || 'visual_change', visualDone: true }))
                  .catch(() => ({ reason: 'visual_error', visualDone: true }));
                const res = await Promise.race([nextPromise, visualP]);
                advanceReason = res.reason;
                if (!res.visualDone) {
                  // Ctrl+Alt+N 在原生 Helper 中已同步触发 SignalVisualWaitInterrupt，等待 visualP 自然退出以避免误杀进程丢失浮层和热键
                  const settled = await Promise.race([
                    visualP.then(() => true),
                    new Promise(r => {
                      const t = setTimeout(() => r(false), 500);
                      t.unref?.();
                    }),
                  ]);
                  if (!settled) {
                    visualAbort.abort();
                    if (showIndicator && overlayShownByTask && platformCaps.overlayAnnotations) {
                      void helper.call('overlay_show', {
                        title: 'AAP Computer Use 运行中',
                        detail: `${goal.slice(0, 42)} · Ctrl+Alt+F12 退出`,
                      }, { signal: deadline }).catch(() => {});
                    }
                  }
                }
              }
            } finally {
              if (manualTimer) clearTimeout(manualTimer);
              if (nextFn) userNextWaiters.delete(nextFn);
              if (onWaitAbort) deadline.removeEventListener('abort', onWaitAbort);
            }
            await helper.call('guide_clear', {}).catch(() => {});
          }

          const postObs = await captureObservation(`step-${stepCount}`, targetApp || effectiveWindowId ? 'window' : 'full', groundingMode !== 'vision');
          toolResults.push({
            type: 'tool_result',
            tool_use_id: call.id,
            content: [
              {
                type: 'text',
                text: [
                  `guide_step completed (${resolvedMarkers.length} markers, advance=${advanceReason}).`,
                  `Focused app: ${postObs.winSnap.focusedApp || 'unknown'}`,
                  formatElementsSummary(postObs.a11y, postObs.ocrElements),
                ].join('\n'),
              },
              ...(postObs.cap.base64
                ? [{ type: 'image', source: { type: 'base64', media_type: postObs.cap.mimeType || 'image/jpeg', data: postObs.cap.base64 } }]
                : []),
            ],
          });
          continue;
        }

        if (call.name === 'recording') {
          if (!recConfig || !recState) {
            toolResults.push({
              type: 'tool_result',
              tool_use_id: call.id,
              is_error: true,
              content: [{ type: 'text', text: 'Recording is not enabled for this task.' }],
            });
            continue;
          }
          if (input.action === 'start') {
            await startRecordingSession();
            await captureRecordingFrame({ hudText: 'Recording Start' });
            toolResults.push({
              type: 'tool_result',
              tool_use_id: call.id,
              content: [{ type: 'text', text: JSON.stringify({ active: true, frameCount: recState.frames.length }) }],
            });
          } else if (input.action === 'stop') {
            await captureRecordingFrame({ hudText: 'Recording Stop' });
            const encoded = await stopAndEncodeRecording();
            toolResults.push({
              type: 'tool_result',
              tool_use_id: call.id,
              content: [{ type: 'text', text: JSON.stringify({ active: false, recording: encoded }) }],
            });
          } else {
            toolResults.push({
              type: 'tool_result',
              tool_use_id: call.id,
              content: [{ type: 'text', text: JSON.stringify({ active: recState.active, frameCount: recState.frames.length, encoded: Boolean(recState.encoded) }) }],
            });
          }
          continue;
        }

        if (call.name === 'window_manage') {
          if (!platformCaps.windowManage) {
            throw Object.assign(new Error('window_manage is not supported on this platform.'), { code: 'CAPABILITY_UNSUPPORTED' });
          }
          lastToolWasPlainObserve = false;
          const actStart = performance.now();
          const mapAction = {
            move: 'move_window',
            resize: 'resize_window',
            minimize: 'minimize_window',
            maximize: 'maximize_window',
            restore: 'restore_window',
            close: 'close_window',
          };
          const helperAction = mapAction[input.action];
          if (!helperAction) throw new Error(`Unsupported window_manage action: ${input.action}`);
          const winParams = {
            action: helperAction,
            windowId: input.windowId ?? effectiveWindowId,
            ...(typeof input.x === 'number' ? { x: input.x } : {}),
            ...(typeof input.y === 'number' ? { y: input.y } : {}),
            ...(typeof input.width === 'number' ? { width: input.width } : {}),
            ...(typeof input.height === 'number' ? { height: input.height } : {}),
          };
          const res = await helper.call('perform_action', winParams, { signal: deadline });
          const durationMs = Math.round(performance.now() - actStart);
          await captureRecordingFrame({ hudText: `Window: ${input.action}` });
          actionLog.push({ step: stepCount, tool: 'window_manage', action: helperAction, durationMs, windowBounds: res.windowBounds });
          await trace.record('action', { step: stepCount, action: helperAction, durationMs, windowBounds: res.windowBounds });
          const postObs = input.action === 'close'
            ? null
            : await captureObservation(`step-${stepCount}`, targetApp || effectiveWindowId ? 'window' : 'full', true);
          toolResults.push({
            type: 'tool_result',
            tool_use_id: call.id,
            content: [
              {
                type: 'text',
                text: [
                  `window_manage(${input.action}) succeeded.${res.windowBounds ? ` New bounds: ${JSON.stringify(res.windowBounds)}` : ''}`,
                  ...(postObs ? [`Focused app: ${postObs.winSnap.focusedApp || 'unknown'}`, formatElementsSummary(postObs.a11y, postObs.ocrElements)] : []),
                ].join('\n'),
              },
              ...(postObs?.cap?.base64
                ? [{ type: 'image', source: { type: 'base64', media_type: postObs.cap.mimeType || 'image/jpeg', data: postObs.cap.base64 } }]
                : []),
            ],
          });
          continue;
        }

        lastToolWasPlainObserve = false;
        await narrateAction(call.name, input, stepCount);
        if (call.name === 'focus_app') {
          const focusStart = performance.now();
          const curPlatform = latestWinSnap?.platform || process.platform;
          const appNameInput = String(input.appName || '').trim();
          const hasFocusWinId = typeof input.windowId === 'number';
          if (!appNameInput && !hasFocusWinId) {
            throw new Error('focus_app requires appName or windowId.');
          }
          const candidates = appNameInput ? resolveDesktopAppCandidates(appNameInput, curPlatform) : [];
          const strictScope = Boolean(strictAppScope) || isAppRestrictionEnabled(process.env);
          if (strictScope && (targetApp || targetWindowId !== undefined)) {
            const pinnedWin = targetWindowId !== undefined
              ? latestWinSnap?.windows?.find(w => w.windowId === targetWindowId)
              : null;
            const scopeApps = [
              ...allowedApps,
              ...(pinnedWin?.appName ? resolveDesktopAppCandidates(pinnedWin.appName, curPlatform) : []),
            ];
            const inScope = hasFocusWinId
              ? (targetWindowId === undefined || input.windowId === targetWindowId)
              : (scopeApps.length > 0 && candidates.some(cand =>
                  scopeApps.some(allowed => matchesAppName(cand, allowed) || matchesAppName(allowed, cand)),
                ));
            if (!inScope) {
              throw Object.assign(
                new Error(`Refusing to focus "${appNameInput || `windowId=${input.windowId}`}" outside restricted target scope (${targetApp || `windowId=${targetWindowId}`}).`),
                { code: 'SCOPE_VIOLATION' },
              );
            }
          }
          let focusedCandidate = appNameInput || `windowId=${input.windowId}`;
          let lastFocusErr = null;
          let focusedOk = false;
          if (hasFocusWinId) {
            await helper.call('perform_action', { action: 'focus_app', windowId: input.windowId }, { signal: deadline });
            focusedOk = true;
            effectiveWindowId = input.windowId;
            ownedWindowAnchorId = undefined;
            restoreWindowObservationCache(input.windowId);
          } else {
            for (const cand of candidates.length ? candidates : [appNameInput]) {
              try {
                await helper.call('perform_action', { action: 'focus_app', appName: cand }, { signal: deadline });
                focusedCandidate = cand;
                focusedOk = true;
                break;
              } catch (focusErr) {
                if (isElevatedFocusLockError(focusErr)) throw focusErr;
                lastFocusErr = focusErr;
              }
            }
            if (!focusedOk && lastFocusErr) throw lastFocusErr;
            if (targetWindowId === undefined) {
              effectiveWindowId = undefined;
              ownedWindowAnchorId = undefined;
            }
          }
          const durationMs = Math.round(performance.now() - focusStart);
          actionLog.push({ step: stepCount, tool: 'focus_app', targeting: 'none', durationMs, appName: focusedCandidate });
          await trace.record('action', { step: stepCount, action: 'focus_app', targeting: 'none', durationMs, appName: focusedCandidate, ...(hasFocusWinId ? { windowId: input.windowId } : {}) });
          const postFocusObs = await captureObservation(`step-${stepCount}`, targetApp || effectiveWindowId ? 'window' : 'full', true);
          toolResults.push({
            type: 'tool_result',
            tool_use_id: call.id,
            content: [
              {
                type: 'text',
                text: [
                  `Focused "${focusedCandidate}" (active windowId=${postFocusObs.a11y?.windowId ?? effectiveWindowId ?? 'unknown'}).`,
                  `Focused app: ${postFocusObs.winSnap.focusedApp || 'unknown'} (fidelity: ${postFocusObs.spec?.tier || 'metadata_only'})`,
                  formatElementsSummary(postFocusObs.a11y, postFocusObs.ocrElements),
                ].join('\n'),
              },
              ...(postFocusObs.cap?.base64
                ? [{
                    type: 'image',
                    source: {
                      type: 'base64',
                      media_type: postFocusObs.cap.mimeType || 'image/jpeg',
                      data: postFocusObs.cap.base64,
                    },
                  }]
                : []),
            ],
          });
          continue;
        } else {
          const preActionEl = (input.elementId && latestA11y?.elements)
            ? (latestA11y.elements.find(item => item.id === input.elementId) ?? null)
            : null;
          const beforeStateSig = compactA11yStateSignature(latestA11y);
          await executeSingleAction(call.name, input, stepCount, preActionWinSnap);
          const useA11yFirstSingleFollowup = process.env.AAP_DESKTOP_A11Y_FIRST === '1'
            && taskRoute.skipFollowupImages
            && lastActionErrorStreak === 0
            && call.name !== 'drag'
            && call.name !== 'drag_path'
            && call.name !== 'scroll'
            && (latestA11y?.elements?.length ?? 0) >= 5;
          const postObs = await captureObservation(`step-${stepCount}`, targetApp || effectiveWindowId ? 'window' : 'full', true, {
            skipImage: useA11yFirstSingleFollowup,
          });
          if (expectedCursor) expectedCursor = postObs.winSnap.cursor ?? expectedCursor;
          const lastLog = actionLog.at(-1);
          const axVerify = (preActionEl && (lastLog?.mode === 'background_ax' || lastLog?.mode === 'semantic_ax') && (call.name === 'click' || call.name === 'type_text'))
            ? verifyDesktopAxOutcome({
                action: call.name === 'type_text' ? 'ax_set_value' : 'ax_press',
                elementId: input.elementId,
                beforeEl: preActionEl,
                afterA11y: postObs.a11y,
                expectedText: input.text,
              })
            : null;
          const afterStateSig = compactA11yStateSignature(postObs.a11y);
          const singleNoChange = call.name !== 'scroll'
            && call.name !== 'wait'
            && ((axVerify && axVerify.ok === false) || (beforeStateSig && afterStateSig && beforeStateSig === afterStateSig));
          // AX summaries and settle samples can miss caret, canvas or off-tree changes.
          // Escalate observation but reserve the hard stop for explicit failures.
          if (singleNoChange) {
            lastActionErrorStreak += 1;
          } else {
            lastActionErrorStreak = 0;
          }
          const axVerifyLine = formatAxVerificationBanner(axVerify);
          toolResults.push({
            type: 'tool_result',
            tool_use_id: call.id,
            content: [
              {
                type: 'text',
                text: [
                  `Action "${call.name}" succeeded.`,
                  ...(axVerifyLine ? [axVerifyLine] : []),
                  ...(singleNoChange && lastActionErrorStreak >= 2
                    ? ['[NO A11Y STATE CHANGE DETECTED across consecutive actions — prefer explicit axAction ("expand"|"collapse"|"toggle"|"select"), act_batch, or keyboard shortcuts.]']
                    : []),
                  `Focused app: ${postObs.winSnap.focusedApp || 'unknown'} (fidelity: ${postObs.spec?.tier || 'metadata_only'})`,
                  formatElementsSummary(postObs.a11y, postObs.ocrElements),
                ].join('\n'),
              },
              ...(postObs.cap?.base64
                ? [{
                    type: 'image',
                    source: {
                      type: 'base64',
                      media_type: postObs.cap.mimeType || 'image/jpeg',
                      data: postObs.cap.base64,
                    },
                  }]
                : []),
            ],
          });
          continue;
        }
      } catch (err) {
        if (deadline.aborted || err?.code === 'ABORTED' || err?.name === 'AbortError') {
          throw err;
        }
        if (isElevatedFocusLockError(err)) {
          await trace.record('blocked', { code: 'FOREGROUND_LOCKED_BY_ELEVATED_WINDOW', step: stepCount, tool: call.name, message: err.message });
          return await finalizeResult({
            completed: false,
            blocked: 'permission',
            answer: buildElevatedFocusLockAnswer(err),
            error: { code: 'FOREGROUND_LOCKED_BY_ELEVATED_WINDOW', message: err.message },
            steps: stepCount,
            actions: actionLog,
            modelRequests,
            usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
            screenshots,
            traceId: trace.id,
          });
        }
        stagnantCount = previousCount + 1;
        lastActionErrorStreak += 1;
        if (err.code === 'BACKGROUND_FOREGROUND_REQUIRED' || err.foregroundOnly) foregroundRequiredObserved = true;
        await trace.record('action_error', {
          step: stepCount,
          tool: call.name,
          code: err.code,
          message: err.message,
          ...(err.foregroundOnly ? { foregroundOnly: true, effect: err.effect || 'not_dispatched' } : {}),
        });
        const ownedWindowClosed = err.code === 'WINDOW_NOT_FOUND' && ownedWindowAnchorId !== undefined;
        const escalateOnDuplicateOrStreak = err.code === 'DUPLICATE_INEFFECTIVE_CLICK' || lastActionErrorStreak >= 2;
        if (ownedWindowClosed || escalateOnDuplicateOrStreak) {
          const freshObs = await captureObservation(`step-${stepCount}-esc`, targetApp || effectiveWindowId ? 'window' : 'full', true, {
            highDetail: escalateOnDuplicateOrStreak,
          }).catch(() => null);
          toolResults.push({
            type: 'tool_result',
            tool_use_id: call.id,
            is_error: true,
            content: [
              {
                type: 'text',
                text: [
                  `Action "${call.name}" failed: ${err.message}`,
                  ownedWindowClosed
                    ? 'The previous dialog is no longer available. Inspect the fresh window evidence before deciding what to do next; do not reuse the old dialog targets.'
                    : 'ESCALATION: Upgraded observation to high detail. Stop using repeated raw coordinates — use an A11y elementId (e# / ax_press), OCR id (t#), or a keyboard shortcut (hotkey).',
                  ...(freshObs ? [`Focused app: ${freshObs.winSnap.focusedApp || 'unknown'} (fidelity: ${freshObs.spec.tier})`, formatElementsSummary(freshObs.a11y, freshObs.ocrElements)] : []),
                ].join('\n'),
              },
              ...(freshObs?.cap?.base64
                ? [{
                    type: 'image',
                    source: {
                      type: 'base64',
                      media_type: freshObs.cap.mimeType || 'image/jpeg',
                      data: freshObs.cap.base64,
                    },
                  }]
                : []),
            ],
          });
        } else {
          toolResults.push({
            type: 'tool_result',
            tool_use_id: call.id,
            is_error: true,
            content: [{ type: 'text', text: `Action "${call.name}" failed: ${err.message}` }],
          });
        }
      }
    }

    messages.push({ role: 'user', content: toolResults });
  }

  await trace.record('max_steps_reached', { maxSteps });
  return await finalizeResult({
    completed: false,
    blocked: 'none',
    stopReason: 'max_steps_reached',
    answer: `Reached maxSteps (${maxSteps}) before verifying completion.`,
    steps: stepCount,
    actions: actionLog,
    modelRequests,
    usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
    screenshots,
    traceId: trace.id,
  });
  };

  try {
    return await runLoop();
  } catch (err) {
    if (isElevatedFocusLockError(err)) {
      await trace.record('blocked', { code: 'FOREGROUND_LOCKED_BY_ELEVATED_WINDOW', steps: stepCount, message: err.message }).catch(() => {});
      return await finalizeResult({
        completed: false,
        blocked: 'permission',
        answer: buildElevatedFocusLockAnswer(err),
        error: { code: 'FOREGROUND_LOCKED_BY_ELEVATED_WINDOW', message: err.message },
        steps: stepCount,
        actions: actionLog,
        modelRequests,
        usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
        screenshots,
        traceId: trace.id,
      });
    }
    if (userAbortedReason) {
      const isSensitiveAbort = typeof userAbortedReason === 'string' && userAbortedReason.startsWith('sensitive_window');
      if (isSensitiveAbort) {
        await trace.record('sensitive_blocked', { reason: userAbortedReason, steps: stepCount }).catch(() => {});
        return await finalizeResult({
          completed: false,
          blocked: 'sensitive',
          answer: `Blocked sensitive desktop window (${userAbortedReason}).`,
          error: { code: 'SENSITIVE_WINDOW_BLOCKED', message: `Sensitive desktop window detected (${userAbortedReason}).` },
          steps: stepCount,
          actions: actionLog,
          modelRequests,
          usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
          screenshots,
          traceId: trace.id,
        });
      }
      if (revokedByHuman) {
        if (!humanTakeoverSnapshot || takeoverMachine.state !== 'human_takeover') {
          takeoverMachine.claimTakeover({ reason: userAbortedReason, source: 'helper_event' });
        }
        humanTakeoverSnapshot = takeoverSummary();
        actionLog.push({
          step: stepCount,
          tool: 'human_takeover',
          mode: 'blocked',
          targeting: 'none',
          effect: 'not_dispatched',
          state: humanTakeoverSnapshot.state,
          epoch: humanTakeoverSnapshot.epoch,
          reason: humanTakeoverSnapshot.reason,
          source: humanTakeoverSnapshot.source,
          requiresReobservationToResume: true,
        });
        await trace.record('human_takeover', {
          step: stepCount,
          ...humanTakeoverSnapshot,
        }).catch(() => {});
      }
      await trace.record('user_aborted', {
        reason: userAbortedReason,
        humanTakeover: revokedByHuman,
        steps: stepCount,
        ...(revokedByHuman ? {
          state: humanTakeoverSnapshot?.state,
          epoch: humanTakeoverSnapshot?.epoch,
          requiresReobservationToResume: true,
        } : {}),
      }).catch(() => {});
      return await finalizeResult({
        completed: false,
        blocked: revokedByHuman ? 'human_takeover' : 'user_cancelled',
        answer: `User manually stopped AAP Computer Use (${userAbortedReason}).`,
        steps: stepCount,
        actions: actionLog,
        modelRequests,
        usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
        screenshots,
        traceId: trace.id,
      });
    }
    throw err;
  } finally {
    deadline.removeEventListener('abort', onDeadlineAbort);
    await helper.call('task_end', { taskId: desktopTaskId }, { timeoutMs: 1500 }).catch(() => {});
    unsubscribeEvents();
    if (recState?.framesDir) {
      await rm(recState.framesDir, { recursive: true, force: true }).catch(() => {});
    }
    if (guideMode !== 'off' && platformCaps?.liveGuideOverlay) {
      await helper.call('guide_clear').catch(() => {});
    }
    if (overlayShownByTask) {
      await helper.call('overlay_hide').catch(() => {});
    }
  }
}
