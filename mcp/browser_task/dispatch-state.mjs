import { DISPATCH_STATES } from '../shared/pulse-contract.mjs';

export const DISPATCH_RECEIPT_KEY = 'dispatch';

/**
 * Tracks a single logical browser tool invocation across preflight, write dispatch,
 * partial completion, and post-dispatch observation failures so downstream guards
 * never misclassify a side effect as "not_dispatched".
 */
export function createDispatchState({ priorDispatched = false, actionCount = 0 } = {}) {
  let state = DISPATCH_STATES.NOT_DISPATCHED;
  let dispatchedCount = 0;
  let uncertain = false;
  let phase = 'preflight';
  let failureKind = null;
  let reason = null;

  const hasPrior = Boolean(priorDispatched);

  return {
    beginPreflight(nextPhase = 'preflight') {
      if (dispatchedCount === 0 && state !== DISPATCH_STATES.DISPATCHING && state !== DISPATCH_STATES.DISPATCHED && state !== DISPATCH_STATES.POST_DISPATCH_UNKNOWN) {
        state = DISPATCH_STATES.PREFLIGHT;
      }
      phase = nextPhase;
      return this.receipt();
    },

    beginWrite(nextPhase = 'write') {
      state = DISPATCH_STATES.DISPATCHING;
      phase = nextPhase;
      return this.receipt();
    },

    confirmWrite(count = 1, nextPhase = 'post_action') {
      const increment = Math.max(1, Number(count) || 1);
      dispatchedCount += increment;
      state = DISPATCH_STATES.DISPATCHED;
      phase = nextPhase;
      uncertain = false;
      return this.receipt();
    },

    markRejectedBeforeDispatch(nextReason = 'rejected_before_dispatch', nextPhase = 'preflight') {
      reason = String(nextReason || 'rejected_before_dispatch');
      phase = nextPhase;
      if (dispatchedCount > 0 || uncertain) {
        state = DISPATCH_STATES.POST_DISPATCH_UNKNOWN;
        uncertain = true;
      } else {
        state = DISPATCH_STATES.NOT_DISPATCHED;
        uncertain = false;
      }
      return this.receipt();
    },

    markUncertain(nextReason = 'dispatch_uncertain', nextPhase = 'write') {
      reason = String(nextReason || 'dispatch_uncertain');
      phase = nextPhase;
      uncertain = true;
      state = DISPATCH_STATES.POST_DISPATCH_UNKNOWN;
      return this.receipt();
    },

    markPostDispatchFailure(nextReason = 'post_dispatch_failure', nextPhase = 'post_action_observation') {
      reason = String(nextReason || 'post_dispatch_failure');
      phase = nextPhase;
      failureKind = 'post_action_observation';
      uncertain = true;
      state = DISPATCH_STATES.POST_DISPATCH_UNKNOWN;
      return this.receipt();
    },

    wasDispatched() {
      return dispatchedCount > 0 || uncertain
        || state === DISPATCH_STATES.DISPATCHING
        || state === DISPATCH_STATES.DISPATCHED
        || state === DISPATCH_STATES.POST_DISPATCH_UNKNOWN
        || state === DISPATCH_STATES.UNKNOWN;
    },

    receipt() {
      const dispatchedThisCall = this.wasDispatched();
      const effect = uncertain
        ? 'unknown'
        : dispatchedThisCall
          ? 'dispatched'
          : 'not_dispatched';
      return {
        state,
        effect,
        phase,
        dispatchedCount,
        priorDispatched: hasPrior,
        actionCount: Number(actionCount) || 0,
        dispatchUncertain: uncertain,
        ...(failureKind ? { failureKind } : {}),
        ...(reason ? { reason } : {}),
      };
    },
  };
}

/**
 * Attaches a structured dispatch receipt to an MCP tool response object without
 * stripping existing text or structuredContent fields.
 */
export function attachDispatchReceiptToResult(result, receiptOrState) {
  if (!result || typeof result !== 'object' || !receiptOrState) return result;
  const receipt = typeof receiptOrState.receipt === 'function'
    ? receiptOrState.receipt()
    : receiptOrState;
  const existingSc = (result.structuredContent && typeof result.structuredContent === 'object')
    ? result.structuredContent
    : {};
  return {
    ...result,
    structuredContent: {
      ...existingSc,
      [DISPATCH_RECEIPT_KEY]: receipt,
      effect: existingSc.effect ?? receipt.effect,
      ...(existingSc.dispatchUncertain === undefined ? { dispatchUncertain: receipt.dispatchUncertain } : {}),
    },
  };
}

/**
 * Extracts a structured dispatch receipt if present on a tool response.
 */
export function extractDispatchReceipt(result) {
  const sc = result?.structuredContent;
  if (!sc || typeof sc !== 'object') return null;
  const receipt = sc[DISPATCH_RECEIPT_KEY];
  if (!receipt || typeof receipt !== 'object') return null;
  if (typeof receipt.state !== 'string' || typeof receipt.effect !== 'string') return null;
  return receipt;
}
