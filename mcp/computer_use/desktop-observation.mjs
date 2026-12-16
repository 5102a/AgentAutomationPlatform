import { VERIFICATION_STATES } from '../shared/pulse-contract.mjs';

/**
 * Selects `'observe_fused'` when the native helper advertises `observeFused` and
 * neither ROI crop, verification fast-path, nor empty-A11y skip prevents fused capture.
 */
export function selectObserveStrategy({
  helperCapabilities = {},
  hasRegion = false,
  allowA11y = true,
  skipCachedEmptyA11y = false,
  hasVerifyResult = false,
  skipImage = false,
} = {}) {
  if (
    helperCapabilities?.observeFused === true
    && !hasRegion
    && allowA11y
    && !skipCachedEmptyA11y
    && (!hasVerifyResult || skipImage)
  ) {
    return 'observe_fused';
  }
  return 'sequential';
}

/**
 * Formats a read-only reference banner for auxiliary detail ROI crops so the model
 * never confuses cropped ROI dimensions with main-view 0..1000 pointer coordinates.
 */
export function formatAuxiliaryRoiNote(roiBounds = {}) {
  const x = Math.max(0, Math.min(1000, Math.round(Number(roiBounds.x) || 0)));
  const y = Math.max(0, Math.min(1000, Math.round(Number(roiBounds.y) || 0)));
  const w = Math.max(1, Math.min(1000 - x, Math.round(Number(roiBounds.width) || 1000)));
  const h = Math.max(1, Math.min(1000 - y, Math.round(Number(roiBounds.height) || 1000)));
  return `[DETAIL ROI — REFERENCE ONLY: shows main view region x=${x}..${x + w}, y=${y}..${y + h} (0..1000). Always issue clicks/drags using MAIN VIEW 0..1000 coordinates.]`;
}

function findMatchingA11yElement(afterA11y, { elementId, beforeEl }) {
  const elements = Array.isArray(afterA11y?.elements) ? afterA11y.elements : [];
  if (elementId) {
    const byId = elements.find(el => el?.id === elementId);
    if (byId && (!beforeEl || byId.role === beforeEl.role)) return byId;
  }
  if (!beforeEl) return null;
  return elements.find(el =>
    el?.role === beforeEl.role
    && ((beforeEl.automationId && el.automationId === beforeEl.automationId)
      || (beforeEl.title && el.title === beforeEl.title))) || null;
}

/**
 * Verifies post-action desktop UIA state for `ax_set_value` and `ax_press` without
 * requiring an extra full-screen screenshot round trip.
 */
export function verifyDesktopAxOutcome({
  action,
  elementId,
  beforeEl = null,
  afterA11y = null,
  expectedText = undefined,
} = {}) {
  if (!action || !afterA11y) return null;
  const afterEl = findMatchingA11yElement(afterA11y, { elementId, beforeEl });

  if (action === 'ax_set_value') {
    const want = String(expectedText ?? '');
    if (!afterEl) {
      return {
        state: VERIFICATION_STATES.UNVERIFIED,
        matched: false,
        summary: `${elementId} no longer present in refreshed UIA tree`,
      };
    }
    const actual = typeof afterEl.value === 'string' ? afterEl.value : '';
    const matched = want === '' ? actual === '' : (actual === want || actual.includes(want));
    return {
      state: matched ? VERIFICATION_STATES.VERIFIED : VERIFICATION_STATES.FAILED,
      matched,
      summary: `${elementId}.value="${actual.slice(0, 60)}" (expected "${want.slice(0, 60)}")`,
    };
  }

  if (action === 'ax_press') {
    if (!afterEl && beforeEl) {
      return {
        state: VERIFICATION_STATES.VERIFIED,
        matched: true,
        summary: `${elementId} (${beforeEl.title || beforeEl.role}) closed/navigated after press`,
      };
    }
    if (afterEl && beforeEl) {
      const diffs = [];
      for (const key of ['toggleState', 'isSelected', 'expandCollapseState', 'value', 'focused']) {
        if (afterEl[key] !== beforeEl[key]) {
          diffs.push(`${key}:${String(beforeEl[key])}->${String(afterEl[key])}`);
        }
      }
      if (diffs.length > 0) {
        return {
          state: VERIFICATION_STATES.VERIFIED,
          matched: true,
          summary: `${elementId} state changed (${diffs.join(', ')})`,
        };
      }
    }
    return {
      state: VERIFICATION_STATES.UNVERIFIED,
      matched: false,
      summary: `${elementId} UIA properties unchanged after press`,
    };
  }

  return null;
}

export function formatAxVerificationBanner(receipt) {
  if (!receipt || typeof receipt !== 'object') return '';
  if (receipt.state === VERIFICATION_STATES.VERIFIED) {
    return `[AX VERIFIED: ${receipt.summary}]`;
  }
  if (receipt.state === VERIFICATION_STATES.FAILED) {
    return `[AX CONTRADICTED: ${receipt.summary}]`;
  }
  return `[AX UNCHANGED: ${receipt.summary}]`;
}
