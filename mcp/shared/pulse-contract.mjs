import { createHash } from 'node:crypto';

export const PULSE_CONTRACT_VERSION = 'pulse/2.0';

export const DISPATCH_STATES = Object.freeze({
  IDLE: 'idle',
  PREFLIGHT: 'preflight',
  NOT_DISPATCHED: 'not_dispatched',
  DISPATCHING: 'dispatching',
  DISPATCHED: 'dispatched',
  POST_DISPATCH_UNKNOWN: 'post_dispatch_unknown',
  FAILED_BEFORE_DISPATCH: 'failed_before_dispatch',
  UNKNOWN: 'unknown',
});

export const OBSERVATION_DELTAS = Object.freeze({
  FULL: 'full',
  DELTA: 'delta',
  SKIPPED: 'skipped',
  STALE: 'stale',
  FAILED: 'failed',
});

export const VERIFICATION_STATES = Object.freeze({
  PENDING: 'pending',
  VERIFIED: 'verified',
  UNVERIFIED: 'unverified',
  SKIPPED: 'skipped',
  FAILED: 'failed',
});

export const VERIFICATION_SCOPES = Object.freeze({
  NONE: 'none',
  TARGET_DOM: 'target_dom',
  VISUAL_REGION: 'visual_region',
  ACCESSIBILITY_NODE: 'a11y_node',
  FULL_OBSERVATION: 'full_observation',
});

const DEFAULT_VOLATILE_KEYS = new Set([
  'timestamp',
  'capturedAt',
  'latencyMs',
  'durationMs',
  'elapsedMs',
  'requestId',
  'eventSeq',
  'seq',
  'screenshotId',
]);

function normalizeForHash(value, ignoreKeys) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.trim().replace(/\s+/g, ' ');
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForHash(item, ignoreKeys));
  }
  if (typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value).sort();
    for (const key of keys) {
      if (ignoreKeys.has(key)) continue;
      const normalized = normalizeForHash(value[key], ignoreKeys);
      if (normalized !== undefined) out[key] = normalized;
    }
    return out;
  }
  return String(value);
}

/**
 * Computes a deterministic SHA-256 hex digest over normalized semantic state,
 * ignoring volatile timing and sequence fields by default.
 */
export function computeNormalizedSemanticHash(payload, { ignoreKeys = DEFAULT_VOLATILE_KEYS } = {}) {
  const ignoreSet = ignoreKeys instanceof Set ? ignoreKeys : new Set(ignoreKeys);
  const normalized = normalizeForHash(payload ?? null, ignoreSet);
  const serialized = JSON.stringify(normalized);
  return createHash('sha256').update(serialized, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Builds an immutable observation stamp binding step/epoch/generation metadata
 * to a normalized semantic hash.
 */
export function createObservationStamp({
  stepIndex = 0,
  epoch = 0,
  documentEpoch = 0,
  generation = 0,
  treeVersion = 0,
  url = '',
  windowId = '',
  capturedAt = Date.now(),
  latencyMs = 0,
  delta = OBSERVATION_DELTAS.FULL,
  hash = null,
  semanticPayload = null,
  verificationState = VERIFICATION_STATES.PENDING,
  verificationScope = VERIFICATION_SCOPES.NONE,
} = {}) {
  const resolvedHash = typeof hash === 'string' && hash.length > 0
    ? hash
    : computeNormalizedSemanticHash(semanticPayload ?? {
      epoch,
      documentEpoch,
      generation,
      treeVersion,
      url,
      windowId,
    });
  return Object.freeze({
    version: PULSE_CONTRACT_VERSION,
    stepIndex: Number(stepIndex) || 0,
    epoch: Number(epoch) || 0,
    documentEpoch: Number(documentEpoch) || 0,
    generation: Number(generation) || 0,
    treeVersion: Number(treeVersion) || 0,
    url: typeof url === 'string' ? url : String(url ?? ''),
    windowId: typeof windowId === 'string' ? windowId : String(windowId ?? ''),
    capturedAt: Number(capturedAt) || 0,
    latencyMs: Number(latencyMs) || 0,
    delta: Object.values(OBSERVATION_DELTAS).includes(delta) ? delta : OBSERVATION_DELTAS.FULL,
    hash: resolvedHash,
    verificationState: Object.values(VERIFICATION_STATES).includes(verificationState)
      ? verificationState
      : VERIFICATION_STATES.PENDING,
    verificationScope: Object.values(VERIFICATION_SCOPES).includes(verificationScope)
      ? verificationScope
      : VERIFICATION_SCOPES.NONE,
  });
}

/**
 * Determines safe observation-folding boundaries so screenshots or snapshots across
 * unresolved dispatches, epoch transitions, or failed verifications are never hidden.
 */
export function resolveFoldBoundary(stampsOrPair, options = {}) {
  if (!Array.isArray(stampsOrPair)) {
    const prev = stampsOrPair?.prev ?? null;
    const next = stampsOrPair?.next ?? null;
    const dispatched = Boolean(stampsOrPair?.dispatched ?? options.dispatched);
    const unresolved = Boolean(stampsOrPair?.unresolved ?? options.unresolved);
    if (!prev || !next) return { canFold: false, reason: 'missing_stamp' };
    if (unresolved || dispatched) return { canFold: false, reason: 'dispatch_barrier' };
    if (prev.verificationState === VERIFICATION_STATES.FAILED || prev.verificationState === VERIFICATION_STATES.UNVERIFIED) {
      return { canFold: false, reason: 'unverified_observation' };
    }
    if ((prev.epoch ?? 0) !== (next.epoch ?? 0) || (prev.documentEpoch ?? 0) !== (next.documentEpoch ?? 0)) {
      return { canFold: false, reason: 'epoch_changed' };
    }
    if ((prev.windowId ?? '') !== (next.windowId ?? '') || (prev.url ?? '') !== (next.url ?? '')) {
      return { canFold: false, reason: 'target_context_changed' };
    }
    return {
      canFold: true,
      reason: prev.hash === next.hash ? 'unchanged_semantic_hash' : 'superseded_same_context',
    };
  }

  const keepRecent = Math.max(1, Number(options.keepRecent ?? 2));
  const total = stampsOrPair.length;
  const protectedThreshold = Math.max(0, total - keepRecent);
  const foldableIndices = [];
  const retainedIndices = [];

  for (let i = 0; i < total; i += 1) {
    const entry = stampsOrPair[i];
    if (i >= protectedThreshold || entry?.pinned || entry?.hasUnresolvedDispatch) {
      retainedIndices.push(i);
      continue;
    }
    const nextEntry = stampsOrPair[i + 1];
    const verdict = resolveFoldBoundary({
      prev: entry,
      next: nextEntry,
      dispatched: Boolean(entry?.dispatchedAfter),
      unresolved: Boolean(entry?.unresolved),
    });
    if (verdict.canFold) foldableIndices.push(i);
    else retainedIndices.push(i);
  }

  return {
    total,
    foldableIndices,
    retainedIndices,
    cutoffIndex: foldableIndices.length > 0 ? foldableIndices[foldableIndices.length - 1] + 1 : 0,
  };
}

/**
 * Bounded monotonic event ring buffer that assigns strictly increasing eventSeq
 * numbers while supporting either sliding-window retention ('ring') or frozen
 * initial retention ('cap').
 */
export function createMonotonicEventBuffer({ maxSize = 50, overflowPolicy = 'ring' } = {}) {
  const limit = Math.max(1, Number(maxSize) || 50);
  const policy = overflowPolicy === 'cap' ? 'cap' : 'ring';
  const items = [];
  let seq = 0;
  let totalCount = 0;
  let droppedCount = 0;

  return {
    push(payload) {
      seq += 1;
      totalCount += 1;
      const event = (payload && typeof payload === 'object' && !Array.isArray(payload))
        ? { ...payload, eventSeq: seq }
        : { value: payload, eventSeq: seq };
      if (items.length < limit) {
        items.push(event);
      } else if (policy === 'ring') {
        items.shift();
        items.push(event);
        droppedCount += 1;
      } else {
        droppedCount += 1;
      }
      return event;
    },
    items() {
      return items.slice();
    },
    lastSeq() {
      return seq;
    },
    stats() {
      return {
        maxSize: limit,
        overflowPolicy: policy,
        retainedCount: items.length,
        totalCount,
        droppedCount,
        lastSeq: seq,
      };
    },
    clear() {
      items.length = 0;
      droppedCount = 0;
    },
  };
}

/**
 * Aggregates pulse timing, overlap savings, dispatch safety states, and verification
 * outcomes across trace events without mutating caller inputs.
 */
export function buildPulseSummary(events = []) {
  const summary = {
    version: PULSE_CONTRACT_VERSION,
    totalPulseEvents: 0,
    stepCount: 0,
    overlapMs: 0,
    speculativeHitCount: 0,
    speculativeMissCount: 0,
    postDispatchUnknownCount: 0,
    dispatchStates: {},
    observationDeltas: {},
    verificationStates: {},
    maxStepDurationMs: 0,
    avgObservationLatencyMs: null,
  };

  if (!Array.isArray(events) || events.length === 0) return summary;

  let observationLatencySum = 0;
  let observationLatencyCount = 0;

  for (const raw of events) {
    if (!raw || typeof raw !== 'object') continue;
    const pulse = raw.pulse && typeof raw.pulse === 'object'
      ? raw.pulse
      : (raw.type?.startsWith?.('pulse.') || raw.dispatchState || raw.observationDelta || raw.verificationState ? raw : null);
    if (!pulse) continue;

    summary.totalPulseEvents += 1;
    if (raw.type === 'pulse.step' || pulse.stepIndex !== undefined) {
      summary.stepCount += 1;
    }

    const overlapMs = Number(pulse.overlapMs ?? raw.overlapMs ?? 0);
    if (Number.isFinite(overlapMs) && overlapMs > 0) {
      summary.overlapMs += overlapMs;
    }

    const obsLatency = Number(pulse.observationLatencyMs ?? pulse.latencyMs);
    if (Number.isFinite(obsLatency) && obsLatency >= 0) {
      observationLatencySum += obsLatency;
      observationLatencyCount += 1;
    }

    const stepDuration = Number(pulse.stepDurationMs ?? raw.durationMs);
    if (Number.isFinite(stepDuration) && stepDuration > summary.maxStepDurationMs) {
      summary.maxStepDurationMs = stepDuration;
    }

    if (pulse.speculative === 'hit') summary.speculativeHitCount += 1;
    else if (pulse.speculative === 'miss') summary.speculativeMissCount += 1;

    const dState = pulse.dispatchState ?? raw.dispatchState;
    if (typeof dState === 'string' && dState) {
      summary.dispatchStates[dState] = (summary.dispatchStates[dState] ?? 0) + 1;
      if (dState === DISPATCH_STATES.POST_DISPATCH_UNKNOWN) {
        summary.postDispatchUnknownCount += 1;
      }
    }

    const delta = pulse.observationDelta ?? raw.observationDelta;
    if (typeof delta === 'string' && delta) {
      summary.observationDeltas[delta] = (summary.observationDeltas[delta] ?? 0) + 1;
    }

    const vState = pulse.verificationState ?? raw.verificationState;
    if (typeof vState === 'string' && vState) {
      summary.verificationStates[vState] = (summary.verificationStates[vState] ?? 0) + 1;
    }
  }

  if (observationLatencyCount > 0) {
    summary.avgObservationLatencyMs = Math.round(observationLatencySum / observationLatencyCount);
  }

  return summary;
}
