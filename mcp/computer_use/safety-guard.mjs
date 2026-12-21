import { computeActionFingerprint, evaluatePolicyGate, openStateKernel } from '../shared/state-kernel.mjs';

export const HUMAN_INTERRUPT_THRESHOLD_PX = 180;

export function isAppRestrictionEnabled(env = process.env) {
  const flag = String(env?.AAP_RESTRICT_APPS ?? '').trim().toLowerCase();
  if (flag === '1' || flag === 'true') return true;
  const profile = String(env?.AAP_SECURITY_PROFILE ?? '').trim().toLowerCase();
  return profile === 'strict';
}

function stripExeSuffix(name) {
  return String(name ?? '').trim().replace(/\.exe$/i, '').trim();
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 严格匹配桌面应用名：支持大小写不敏感精确匹配、去 `.exe` 后缀匹配、词边界匹配，
 * 避免 `'wt'` / `'cmd'` 等短子串误匹配任意应用名。
 */
export function matchesAppName(actualRaw, wantedRaw) {
  const actualClean = stripExeSuffix(actualRaw);
  const wantedClean = stripExeSuffix(wantedRaw);
  const actual = actualClean.toLowerCase();
  const wanted = wantedClean.toLowerCase();
  if (!actual || !wanted) return false;
  if (actual === wanted) return true;
  const hasCjk = /[\u4e00-\u9fff]/.test(wanted);
  if (wanted.length < (hasCjk ? 2 : 3)) return false;
  const escaped = escapeRegExp(wanted);
  const boundaryRe = new RegExp(`(?:^|[\\s._\\-/\\\\])${escaped}(?:$|[\\s._\\-/\\\\])`, 'i');
  if (boundaryRe.test(actual)) return true;
  if (wanted.length >= 4) {
    const camelSplit = actualClean.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
    if (boundaryRe.test(camelSplit)) return true;
  }
  return false;
}

export function computeDesktopActionFingerprint({ target = 'desktop', text = '', steps, goal = '' } = {}) {
  return computeActionFingerprint({ domain: 'desktop', target, text, steps, goal });
}

// Inspect the same policy rules without issuing or consuming a ticket.
export function desktopGoalNeedsVerification(goal, env = process.env) {
  const kernel = openStateKernel({ env });
  try {
    return ['require_approval', 'require_human_approval'].includes(kernel.evaluatePolicy('desktop', goal).action);
  } finally {
    kernel.close();
  }
}

/**
 * 基于单文件 SQLite 状态内核（state/aap.db）执行桌面高危写操作策略评估与重入式审批核销（统一委托 state-kernel.evaluatePolicyGate）。
 */
export function evaluateDesktopPolicyGate({
  text,
  target = 'desktop',
  goal = '',
  steps,
  operationId,
  approvalId,
  env = process.env,
} = {}) {
  return evaluatePolicyGate({
    domain: 'desktop',
    text,
    target,
    goal,
    steps,
    operationId,
    approvalId,
    env,
  });
}

/**
 * 写入或更新桌面副作用操作账本（state/aap.db operations 表）。
 */
export function upsertDesktopOperation({
  operationId,
  target = 'desktop',
  bindingHash = '',
  state,
  effect,
  traceId = '',
  env = process.env,
} = {}) {
  if (!operationId) return null;
  const kernel = openStateKernel({ env });
  try {
    return kernel.upsertOperation({
      operationId,
      domain: 'desktop',
      target,
      bindingHash,
      state,
      effect,
      traceId,
    });
  } finally {
    kernel.close();
  }
}

export function reserveDesktopOperation({
  operationId,
  target = 'desktop',
  bindingHash,
  text,
  steps,
  goal,
  traceId = '',
  markDispatching = false,
  env = process.env,
} = {}) {
  if (!operationId) return { ok: true };
  const effectiveBindingHash = bindingHash !== undefined
    ? String(bindingHash || '')
    : (text !== undefined || steps !== undefined || goal !== undefined
        ? computeDesktopActionFingerprint({ target, text, steps, goal })
        : '');
  const kernel = openStateKernel({ env });
  try {
    const res = kernel.reserveOperation({
      operationId,
      domain: 'desktop',
      target,
      bindingHash: effectiveBindingHash,
      traceId,
    });
    if (res.ok && markDispatching) {
      kernel.transitionOperation(operationId, { state: 'dispatching', effect: 'unknown', traceId });
    }
    return res;
  } finally {
    kernel.close();
  }
}

/**
 * 仅在拿到跨进程桌面锁并通过全部安全护栏后，于真正派发副作用前推进账本至 dispatching。
 */
export function markDesktopOperationDispatching({ operationId, traceId = '', env = process.env } = {}) {
  if (!operationId) return null;
  const kernel = openStateKernel({ env });
  try {
    return kernel.transitionOperation(operationId, { state: 'dispatching', effect: 'unknown', traceId });
  } finally {
    kernel.close();
  }
}

/**
 * 将 0..1000 归一化坐标转换为屏幕逻辑坐标。
 */
export function normalizedToLogical(normX, normY, logicalBounds) {
  const x = logicalBounds.x + (Math.max(0, Math.min(1000, normX)) / 1000) * logicalBounds.width;
  const y = logicalBounds.y + (Math.max(0, Math.min(1000, normY)) / 1000) * logicalBounds.height;
  return {
    x: Math.round(x * 10) / 10,
    y: Math.round(y * 10) / 10,
  };
}

export const HUMAN_TAKEOVER_STATES = Object.freeze({
  IDLE: 'idle',
  AUTOMATING: 'automating',
  HUMAN_TAKEOVER: 'human_takeover',
  AWAITING_REOBSERVATION: 'awaiting_reobservation',
});

export const HUMAN_TAKEOVER_RECOVERY = Object.freeze({
  mode: 'human',
  action: 'User took over the desktop. Do not replay the interrupted action plan; start a new desktop_task and re-observe before dispatching.',
});

/**
 * 人工接管与交还状态机（纯状态，不持有任何桌面句柄）：
 * - idle/automating 下任何观察成功后才允许按当前 epoch 派发动作；
 * - 人工接管后立即进入 human_takeover 并递增 epoch，阻止后续一切动作派发；
 * - 交还后进入 awaiting_reobservation，必须重新观察并携带新 epoch 的计划才能继续，
 *   旧计划与接管前观察的 elementId/bounds 不可直接复用。
 */
export function createHumanTakeoverStateMachine() {
  let state = HUMAN_TAKEOVER_STATES.IDLE;
  let epoch = 0;
  let takeover = null;
  let observedEpoch = null;
  const events = [];
  const pushEvent = (type, extra = {}) => {
    events.push({ type, at: Date.now(), state, epoch, ...extra });
  };
  const snapshot = () => ({
    state,
    epoch,
    takeover: takeover ? { ...takeover } : null,
    requiresReobservationToResume: state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER
      || state === HUMAN_TAKEOVER_STATES.AWAITING_REOBSERVATION,
    events: events.map(event => ({ ...event })),
  });
  return {
    get state() { return state; },
    get epoch() { return epoch; },
    snapshot,
    observe(meta = {}) {
      if (state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER) {
        return { ok: false, code: 'HUMAN_TAKEOVER_ACTIVE', state };
      }
      if (state === HUMAN_TAKEOVER_STATES.AWAITING_REOBSERVATION) {
        state = HUMAN_TAKEOVER_STATES.AUTOMATING;
        observedEpoch = epoch;
        pushEvent('observation', { tag: meta.tag, reobservedAfterTakeover: true });
        return { ok: true, state, epoch };
      }
      if (state === HUMAN_TAKEOVER_STATES.IDLE) {
        state = HUMAN_TAKEOVER_STATES.AUTOMATING;
      }
      observedEpoch = epoch;
      pushEvent('observation', { tag: meta.tag });
      return { ok: true, state, epoch };
    },
    authorizeDispatch(action, options = {}) {
      const planEpoch = options?.planEpoch;
      if (!Number.isInteger(planEpoch) || planEpoch < 0) {
        return { ok: false, code: 'PLAN_EPOCH_REQUIRED', state, epoch };
      }
      if (state === HUMAN_TAKEOVER_STATES.IDLE) {
        return { ok: false, code: 'OBSERVATION_REQUIRED', state };
      }
      if (state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER) {
        return { ok: false, code: 'HUMAN_TAKEOVER_ACTIVE', state };
      }
      if (state === HUMAN_TAKEOVER_STATES.AWAITING_REOBSERVATION) {
        return { ok: false, code: 'REOBSERVATION_REQUIRED', state, requiresReobservation: true };
      }
      if (observedEpoch !== epoch || planEpoch !== epoch) {
        return { ok: false, code: 'STALE_PLAN', state, epoch, planEpoch };
      }
      return { ok: true, state, epoch, action };
    },
    claimTakeover({ reason = 'human_takeover', source = 'helper_event', detail = null } = {}) {
      if (state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER) return snapshot();
      epoch += 1;
      state = HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER;
      observedEpoch = null;
      takeover = { reason, source, ...(detail ? { detail } : {}) };
      pushEvent('human_takeover', { reason, source });
      return snapshot();
    },
    handBack({ source = 'user' } = {}) {
      if (state !== HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER) {
        return { ok: false, code: 'NOT_IN_HUMAN_TAKEOVER', state };
      }
      state = HUMAN_TAKEOVER_STATES.AWAITING_REOBSERVATION;
      pushEvent('hand_back', { source });
      return { ok: true, state, epoch, requiresReobservation: true };
    },
  };
}

/**
 * 检测用户是否主动移动了鼠标（人工抢占熔断）。
 */
export function detectHumanTakeover(expectedCursor, actualCursor, thresholdPx = HUMAN_INTERRUPT_THRESHOLD_PX) {
  if (!expectedCursor || !actualCursor) return null;
  const dx = actualCursor.x - expectedCursor.x;
  const dy = actualCursor.y - expectedCursor.y;
  const distance = Math.hypot(dx, dy);
  if (distance > thresholdPx) {
    return {
      code: 'HUMAN_TAKEOVER_DETECTED',
      distancePx: Math.round(distance),
      expectedCursor,
      actualCursor,
      recovery: { ...HUMAN_TAKEOVER_RECOVERY },
    };
  }
  return null;
}

// Ownership is optional. A matching app name alone does not identify a dialog.
export function findOwnedForegroundWindow(snapshot, anchor) {
  if (!anchor || anchor.sensitive || !(anchor.pid > 0)) return null;
  const windows = snapshot.windows ?? [];
  const byId = new Map(windows.map(window => [window.windowId, window]));
  const focused = byId.get(snapshot.focusedWindowId) ?? windows.find(window => window.focused);
  if (!focused || focused.windowId === anchor.windowId || focused.sensitive || focused.pid !== anchor.pid) return null;

  const seen = new Set();
  for (let owner = focused; owner && owner.pid === anchor.pid && !owner.sensitive && !seen.has(owner.windowId);) {
    if (owner.ownerWindowId === anchor.windowId) return focused;
    seen.add(owner.windowId);
    owner = byId.get(owner.ownerWindowId);
  }
  return null;
}

function resolveFocusedAndTarget(windowSnapshot, targetWindowId) {
  const windows = windowSnapshot?.windows ?? [];
  const focused = windows.find(w => w.focused)
    ?? (windowSnapshot?.focusedWindowId !== undefined && windowSnapshot?.focusedWindowId !== null
      ? windows.find(w => w.windowId === windowSnapshot.focusedWindowId)
      : null)
    ?? null;
  const target = targetWindowId !== undefined && targetWindowId !== null
    ? (windows.find(w => w.windowId === targetWindowId) ?? null)
    : null;
  return { focused, target };
}

/**
 * 独立敏感窗口护栏（永不 bypass）：
 * 同时检查当前前景焦点窗口与显式指定的目标 windowId，任一命中敏感/密码弹窗即阻断。
 */
export function checkSensitiveWindow(windowSnapshot, { targetWindowId } = {}) {
  const { focused, target } = resolveFocusedAndTarget(windowSnapshot, targetWindowId);
  const foregroundCandidate = focused ?? (windowSnapshot?.platform === 'darwin'
    ? windowSnapshot.windows?.find(w => windowSnapshot.focusedPid == null || w.pid === windowSnapshot.focusedPid)
    : null);
  const sensitiveWindow = foregroundCandidate?.sensitive ? foregroundCandidate : (target?.sensitive ? target : null);
  if (sensitiveWindow) {
    return {
      ok: false,
      code: 'SENSITIVE_WINDOW_BLOCKED',
      message: `Refusing to automate sensitive window "${sensitiveWindow.appName}" (${sensitiveWindow.title || 'untitled'}).`,
      recovery: {
        mode: 'human',
        action: 'Complete password, Keychain, or system permission prompt manually, then retry.',
      },
    };
  }
  return { ok: true, focused, target };
}

/**
 * 独立焦点作用域护栏（Fail-Closed）：
 * 指定 targetWindowId 但无焦点窗口，或指定 targetApp 但无前景应用名时一律拒绝。
 */
export function checkFocusScope(windowSnapshot, { targetApp, targetWindowId } = {}) {
  const { focused, target } = resolveFocusedAndTarget(windowSnapshot, targetWindowId);
  const allowedList = (Array.isArray(targetApp) ? targetApp : (targetApp ? [targetApp] : []))
    .map(item => String(item ?? '').trim())
    .filter(Boolean);

  if (targetWindowId !== undefined && targetWindowId !== null) {
    if (!focused) {
      return {
        ok: false,
        code: 'TARGET_WINDOW_CHANGED',
        message: `Expected focused window ${targetWindowId}, but no focused window was reported.`,
        recovery: {
          mode: 'agent',
          action: 'Re-focus the target window or call desktop_windows to refresh window state.',
        },
      };
    }
    if (focused.windowId !== targetWindowId) {
      const samePid = typeof target?.pid === 'number' && target.pid > 0 && focused.pid === target.pid;
      const targetAppNorm = stripExeSuffix(target?.appName).toLowerCase();
      const focusedAppRaw = String(focused.appName || windowSnapshot?.focusedApp || '').trim();
      const focusedAppNorm = stripExeSuffix(focusedAppRaw).toLowerCase();
      const sameAppName = Boolean(targetAppNorm && focusedAppNorm && targetAppNorm === focusedAppNorm);
      const matchesAllowedApp = allowedList.length === 0
        ? true
        : (Boolean(focusedAppRaw) && allowedList.some(wanted => matchesAppName(focusedAppRaw, wanted)));
      const allowedTransition = windowSnapshot?.platform === 'darwin'
        ? Boolean(findOwnedForegroundWindow(windowSnapshot, target))
        : samePid || sameAppName;
      if (allowedTransition && matchesAllowedApp) {
        return {
          ok: true,
          focused,
          windowTransition: {
            from: targetWindowId,
            to: focused.windowId,
            reason: samePid ? 'same_pid_window' : 'same_app_window',
          },
        };
      }
      return {
        ok: false,
        code: 'TARGET_WINDOW_CHANGED',
        message: `Expected focused window ${targetWindowId}, but "${focused.appName || 'unknown'}" (${focused.windowId}) is focused.`,
        recovery: {
          mode: 'agent',
          action: 'Re-focus the target window or call desktop_windows to refresh window state.',
        },
      };
    }
  }

  if (allowedList.length > 0) {
    const actual = String(focused?.appName || windowSnapshot?.focusedApp || '').trim();
    if (!actual) {
      return {
        ok: false,
        code: 'TARGET_WINDOW_CHANGED',
        message: `Expected focused app "${allowedList.join(' / ')}", but no focused app was reported.`,
        recovery: {
          mode: 'agent',
          action: `Focus "${allowedList[0]}" before dispatching further input actions.`,
        },
      };
    }
    const matched = allowedList.some(wanted => matchesAppName(actual, wanted));
    if (!matched) {
      return {
        ok: false,
        code: 'TARGET_WINDOW_CHANGED',
        message: `Expected focused app "${allowedList.join(' / ')}", but "${actual}" is focused.`,
        recovery: {
          mode: 'agent',
          action: `Focus "${allowedList[0]}" before dispatching further input actions.`,
        },
      };
    }
  }

  return { ok: true, focused };
}

/**
 * 校验当前前景窗口是否仍在允许的作用域内，并拦截敏感/密码弹窗。
 */
export function checkWindowGuard(windowSnapshot, { targetApp, targetWindowId } = {}) {
  const sensitiveCheck = checkSensitiveWindow(windowSnapshot, { targetWindowId });
  if (!sensitiveCheck.ok) return sensitiveCheck;
  return checkFocusScope(windowSnapshot, { targetApp, targetWindowId });
}

/**
 * 对写入 Trace 的动作参数脱敏：不记录 type_text 明文内容。
 */
export function sanitizeActionForTrace(actionParams) {
  if (!actionParams || typeof actionParams !== 'object') return {};
  const copy = { ...actionParams };
  if (typeof copy.text === 'string') {
    copy.textLength = copy.text.length;
    delete copy.text;
  }
  if (typeof copy.value === 'string') {
    copy.valueLength = copy.value.length;
    delete copy.value;
  }
  return copy;
}

export const BACKGROUND_FOREGROUND_REQUIRED_CODE = 'BACKGROUND_FOREGROUND_REQUIRED';
export const BACKGROUND_AX_ACTION_NAMES = Object.freeze([
  'ax_press',
  'ax_set_value',
  'ax_expand',
  'ax_collapse',
  'ax_toggle',
  'ax_select',
]);
const BACKGROUND_AX_ACTION_SET = new Set(BACKGROUND_AX_ACTION_NAMES);

/**
 * 后台严格模式允许的 helper `perform_action` 动作（其余一律前台专属）。
 * 只读观察（list_windows / accessibility_tree / capture）与本地 annotate 不在此表内，但不属于桌面干扰动作。
 */
export const BACKGROUND_SAFE_PERFORM_ACTIONS = new Set([
  ...BACKGROUND_AX_ACTION_NAMES,
  'wait',
  'wait_for_visual',
  'wait_for_settle',
]);

export const BACKGROUND_FOREGROUND_ONLY_ACTIONS = Object.freeze({
  click: { category: 'physical_input', reason: 'raw/OCR coordinates or non-left multi-clicks require physical mouse input; use an Accessibility elementId (e#) for a single left click' },
  double_click: { category: 'physical_input', reason: 'double-click requires physical mouse input' },
  right_click: { category: 'physical_input', reason: 'right-click requires physical mouse input' },
  type_text: { category: 'physical_input', reason: 'typing into the focused control or pressing Enter requires physical keyboard input; use type_text with an Accessibility elementId (e#) and submit:false' },
  key_press: { category: 'physical_input', reason: 'physical key injection' },
  hotkey: { category: 'physical_input', reason: 'keyboard shortcut injection' },
  scroll: { category: 'physical_input', reason: 'pointer wheel injection' },
  drag: { category: 'physical_input', reason: 'mouse drag injection' },
  drag_path: { category: 'physical_input', reason: 'multi-point pointer path injection' },
  key_hold: { category: 'physical_input', reason: 'sustained physical key injection' },
  mouse_move_relative: { category: 'physical_input', reason: 'relative pointer movement' },
  move: { category: 'cursor_restore', reason: 'cursor restore/relocation changes the user pointer' },
  focus_app: { category: 'foreground_focus', reason: 'changes foreground focus or launches an application' },
  focus_pid: { category: 'foreground_focus', reason: 'changes foreground focus by process id' },
  open_app: { category: 'foreground_focus', reason: 'launches an application' },
  clipboard_read: { category: 'shared_clipboard', reason: 'reads the shared system clipboard' },
  clipboard_write: { category: 'shared_clipboard', reason: 'writes the shared system clipboard' },
  window_manage: { category: 'window_management', reason: 'moves, resizes, minimizes, maximizes, restores or closes a desktop window' },
  move_window: { category: 'window_management', reason: 'moves a desktop window' },
  resize_window: { category: 'window_management', reason: 'resizes a desktop window' },
  minimize_window: { category: 'window_management', reason: 'minimizes a desktop window' },
  maximize_window: { category: 'window_management', reason: 'maximizes a desktop window' },
  restore_window: { category: 'window_management', reason: 'restores a desktop window' },
  close_window: { category: 'window_management', reason: 'closes a desktop window' },
  show_desktop: { category: 'desktop_shell', reason: 'invokes show-desktop shell behavior' },
  guide_step: { category: 'guide_overlay', reason: 'renders live onboarding guide overlays on the user screen' },
  guide_show: { category: 'guide_overlay', reason: 'renders a live guide overlay' },
  guide_clear: { category: 'guide_overlay', reason: 'manipulates a live guide overlay' },
  recording: { category: 'screen_recording', reason: 'records desktop task video frames' },
});

const BACKGROUND_OBSERVE_ONLY_ACTIONS = new Set(['wait', 'wait_for_visual', 'wait_for_settle']);
const isA11yElementId = value => typeof value === 'string' && /^e\d+$/i.test(value.trim());

function backgroundMessage(action, why, code = BACKGROUND_FOREGROUND_REQUIRED_CODE) {
  return `${code}: ${action} cannot run in strict background mode (${why}). No action was dispatched. Rerun desktop_task with background:false and explicitly choose foreground mode for this action.`;
}

function denyBackgroundAction(action, reason, category, why) {
  return {
    ok: false,
    code: BACKGROUND_FOREGROUND_REQUIRED_CODE,
    foregroundOnly: true,
    action,
    reason,
    category,
    message: backgroundMessage(action, why),
  };
}

/**
 * 纯策略判定：严格后台模式下哪些桌面动作/参数可安全派发。
 * 严格模式下仅允许只读等待与针对现有 Accessibility elementId (e#) 的后台 UIA 语义动作；
 * 其余前台专属能力显式 fail-closed，避免静默回退物理键鼠、剪贴板或窗口激活。
 */
export function evaluateBackgroundAction(action, input = {}) {
  const act = String(action ?? '').trim().toLowerCase();
  const data = input && typeof input === 'object' ? input : {};
  if (BACKGROUND_OBSERVE_ONLY_ACTIONS.has(act)) return { ok: true, action: act };
  if (BACKGROUND_AX_ACTION_SET.has(act)) {
    if (!isA11yElementId(data.elementId)) {
      return denyBackgroundAction(act, 'missing_a11y_element', 'background_ax', `${act} requires an Accessibility elementId (e#) from the latest snapshot; raw or OCR fallback requires foreground input`);
    }
    return { ok: true, action: act };
  }
  if (act === 'click') {
    if (!isA11yElementId(data.elementId)) {
      return denyBackgroundAction(act, 'missing_a11y_element', 'physical_input', BACKGROUND_FOREGROUND_ONLY_ACTIONS.click.reason);
    }
    if (data.clickType && data.clickType !== 'click') {
      return denyBackgroundAction(act, 'non_single_click', 'physical_input', `clickType "${data.clickType}" requires physical mouse input`);
    }
    if (data.button && data.button !== 'left') {
      return denyBackgroundAction(act, 'non_left_button', 'physical_input', `button "${data.button}" requires physical mouse input`);
    }
    if (data.axAction && !['press', 'expand', 'collapse', 'toggle', 'select'].includes(data.axAction)) {
      return denyBackgroundAction(act, 'unsupported_ax_action', 'background_ax', `axAction "${data.axAction}" is not a background UIA semantic action`);
    }
    return { ok: true, action: act };
  }
  if (act === 'type_text') {
    if (!isA11yElementId(data.elementId)) {
      return denyBackgroundAction(act, 'missing_a11y_element', 'physical_input', BACKGROUND_FOREGROUND_ONLY_ACTIONS.type_text.reason);
    }
    if (data.submit === true) {
      return denyBackgroundAction(act, 'submit_requires_foreground_key', 'physical_input', 'submit:true presses Enter with physical keyboard input');
    }
    return { ok: true, action: act };
  }
  const entry = BACKGROUND_FOREGROUND_ONLY_ACTIONS[act];
  if (entry) return denyBackgroundAction(act, act, entry.category, entry.reason);
  return denyBackgroundAction(act, 'not_allowlisted', 'foreground_only', 'action is not in the strict background allowlist');
}

/**
 * helper RPC 边界的防御性判定：后台模式下 perform_action 只允许后台白名单内的动作，
 * 其余方法（list_windows / accessibility_tree / capture 等）由上层工具预检约束。
 */
export function evaluateBackgroundHelperCall(method, params = {}) {
  if (method !== 'perform_action') return { ok: true };
  const action = params?.action;
  if (!BACKGROUND_SAFE_PERFORM_ACTIONS.has(action)) {
    return {
      ok: false,
      code: BACKGROUND_FOREGROUND_REQUIRED_CODE,
      action: action || 'perform_action',
    };
  }
  return evaluateBackgroundAction(action, params);
}

export function createBackgroundForegroundRequiredError(action, detail = '', { reason, category = 'foreground_only' } = {}) {
  const act = String(action ?? 'desktop_action');
  const why = detail || BACKGROUND_FOREGROUND_ONLY_ACTIONS[act]?.reason || 'foreground-only desktop capability';
  const err = new Error(backgroundMessage(act, why));
  err.code = BACKGROUND_FOREGROUND_REQUIRED_CODE;
  err.reason = reason || act;
  err.category = category || BACKGROUND_FOREGROUND_ONLY_ACTIONS[act]?.category || 'foreground_only';
  err.foregroundOnly = true;
  err.effect = 'not_dispatched';
  return err;
}
