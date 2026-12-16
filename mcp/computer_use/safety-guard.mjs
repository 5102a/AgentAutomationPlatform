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
      recovery: {
        mode: 'human',
        action: 'User moved the pointer during automation. Task paused to avoid fighting for control.',
      },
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
