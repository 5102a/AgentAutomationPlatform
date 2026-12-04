import { openStateKernel } from '../shared/state-kernel.mjs';

export const HUMAN_INTERRUPT_THRESHOLD_PX = 40;

/**
 * 基于单文件 SQLite 状态内核（state/aap.db）执行桌面高危写操作策略评估与重入式审批核销。
 */
export function evaluateDesktopPolicyGate({ text, operationId, approvalId, env = process.env } = {}) {
  const kernel = openStateKernel({ env });
  try {
    const policy = kernel.evaluatePolicy('desktop', text);
    if (policy.action !== 'require_approval') {
      return { allowed: true };
    }
    const opId = operationId || `op_${Date.now()}`;
    if (approvalId) {
      const verified = kernel.verifyAndConsumeApproval({ operationId: opId, approvalId });
      if (!verified.ok) {
        return {
          allowed: false,
          code: verified.code,
          operationId: opId,
          approvalId,
          message: `Approval check failed for ${opId} (${verified.code}).`,
        };
      }
      return { allowed: true, operationId: opId, approvalId };
    }
    const ticket = kernel.issueApproval({
      operationId: opId,
      kind: 'policy_guard',
      actionSummary: `${policy.matchedRule?.description || '高危桌面操作'}: ${String(text || '').slice(0, 200)}`,
    });
    return {
      allowed: false,
      approvalRequired: true,
      operationId: opId,
      approvalId: ticket.approvalId,
      matchedRule: policy.matchedRule,
      message: 'Action intercepted by safety policy. Ask the user to confirm in chat, then approve via aap_resume and retry with approvalId.',
    };
  } finally {
    kernel.close();
  }
}

/**
 * 写入或更新桌面副作用操作账本（state/aap.db operations 表）。
 */
export function upsertDesktopOperation({ operationId, target = 'desktop', state, effect, traceId = '', env = process.env } = {}) {
  if (!operationId) return null;
  const kernel = openStateKernel({ env });
  try {
    return kernel.upsertOperation({
      operationId,
      domain: 'desktop',
      target,
      state,
      effect,
      traceId,
    });
  } finally {
    kernel.close();
  }
}

export function reserveDesktopOperation({ operationId, target = 'desktop', traceId = '', env = process.env } = {}) {
  if (!operationId) return { ok: true };
  const kernel = openStateKernel({ env });
  try {
    const res = kernel.reserveOperation({ operationId, domain: 'desktop', target, traceId });
    if (res.ok) {
      kernel.transitionOperation(operationId, { state: 'dispatching', effect: 'unknown', traceId });
    }
    return res;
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

/**
 * 校验当前前景窗口是否仍在允许的作用域内，并拦截敏感/密码弹窗。
 */
export function checkWindowGuard(windowSnapshot, { targetApp, targetWindowId } = {}) {
  const focused = windowSnapshot.windows?.find(w => w.focused)
    ?? (windowSnapshot.focusedWindowId
      ? windowSnapshot.windows?.find(w => w.windowId === windowSnapshot.focusedWindowId)
      : null);

  // Automation is refused when either the focused window or the explicitly
  // targeted window is sensitive: a caller aiming at a password vault must be
  // blocked even if it could not steal foreground focus (e.g. elevated owner).
  const target = targetWindowId !== undefined
    ? windowSnapshot.windows?.find(w => w.windowId === targetWindowId)
    : null;
  const sensitiveWindow = focused?.sensitive ? focused : (target?.sensitive ? target : null);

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

  if (targetWindowId !== undefined && focused && focused.windowId !== targetWindowId) {
    // 同 PID 或同应用名的子窗口/弹窗/Sheet 切换（例如 macOS 保存框、模态弹窗、同应用多标签窗）
    // 属于同一应用上下文内流转，不误杀为 TARGET_WINDOW_CHANGED；敏感弹窗已在上一步拦截。
    const samePid = typeof target?.pid === 'number' && target.pid > 0 && focused.pid === target.pid;
    const targetAppNorm = (target?.appName || '').trim().toLowerCase();
    const focusedAppNorm = (focused.appName || '').trim().toLowerCase();
    const sameAppName = Boolean(targetAppNorm && focusedAppNorm && targetAppNorm === focusedAppNorm);
    let matchesAllowedApp = true;
    if (targetApp) {
      const allowedList = Array.isArray(targetApp) ? targetApp : [targetApp];
      matchesAllowedApp = allowedList.some(item => {
        const wanted = String(item || '').trim().toLowerCase();
        return wanted && (focusedAppNorm === wanted || focusedAppNorm.includes(wanted));
      });
    }
    if ((samePid || sameAppName) && matchesAllowedApp) {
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
      message: `Expected focused window ${targetWindowId}, but "${focused.appName}" (${focused.windowId}) is focused.`,
      recovery: {
        mode: 'agent',
        action: 'Re-focus the target window or call desktop_windows to refresh window state.',
      },
    };
  }

  if (targetApp) {
    const allowedList = Array.isArray(targetApp) ? targetApp : [targetApp];
    const actual = (focused?.appName || windowSnapshot.focusedApp || '').trim().toLowerCase();
    const matched = allowedList.some(item => {
      const wanted = String(item || '').trim().toLowerCase();
      return wanted && (actual === wanted || actual.includes(wanted));
    });
    if (actual && !matched) {
      return {
        ok: false,
        code: 'TARGET_WINDOW_CHANGED',
        message: `Expected focused app "${allowedList.join(' / ')}", but "${focused?.appName || windowSnapshot.focusedApp}" is focused.`,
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
