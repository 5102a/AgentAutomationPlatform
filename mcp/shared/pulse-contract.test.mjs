import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DISPATCH_STATES,
  OBSERVATION_DELTAS,
  PULSE_CONTRACT_VERSION,
  VERIFICATION_SCOPES,
  VERIFICATION_STATES,
  buildPulseSummary,
  computeNormalizedSemanticHash,
  createMonotonicEventBuffer,
  createObservationStamp,
  resolveFoldBoundary,
} from './pulse-contract.mjs';

test('pulse-contract exports immutable enums and deterministic normalized semantic hashes', () => {
  assert.equal(typeof PULSE_CONTRACT_VERSION, 'string');
  assert.equal(Object.isFrozen(DISPATCH_STATES), true);
  assert.equal(Object.isFrozen(OBSERVATION_DELTAS), true);
  assert.equal(Object.isFrozen(VERIFICATION_STATES), true);
  assert.equal(Object.isFrozen(VERIFICATION_SCOPES), true);

  const hashA = computeNormalizedSemanticHash({
    timestamp: 1000,
    capturedAt: 1000,
    latencyMs: 12,
    b: '  Hello   World ',
    a: 42,
  });
  const hashB = computeNormalizedSemanticHash({
    a: 42,
    b: 'Hello World',
    latencyMs: 980,
    capturedAt: 999999,
    seq: 77,
  });
  assert.equal(hashA, hashB);
});

test('createObservationStamp and resolveFoldBoundary protect epoch transitions and unresolved dispatches', () => {
  const s1 = createObservationStamp({
    stepIndex: 1,
    epoch: 1,
    documentEpoch: 1,
    generation: 5,
    url: 'https://example.test/form',
    windowId: '101',
    verificationState: VERIFICATION_STATES.VERIFIED,
  });
  const s2Same = createObservationStamp({
    stepIndex: 2,
    epoch: 1,
    documentEpoch: 1,
    generation: 5,
    url: 'https://example.test/form',
    windowId: '101',
    verificationState: VERIFICATION_STATES.VERIFIED,
  });
  const s3Nav = createObservationStamp({
    stepIndex: 3,
    epoch: 2,
    documentEpoch: 2,
    generation: 6,
    url: 'https://example.test/done',
    windowId: '101',
  });

  assert.deepEqual(resolveFoldBoundary({ prev: s1, next: s2Same }), {
    canFold: true,
    reason: 'unchanged_semantic_hash',
  });
  assert.deepEqual(resolveFoldBoundary({ prev: s1, next: s2Same, dispatched: true }), {
    canFold: false,
    reason: 'dispatch_barrier',
  });
  assert.deepEqual(resolveFoldBoundary({ prev: s2Same, next: s3Nav }), {
    canFold: false,
    reason: 'epoch_changed',
  });

  const batch = resolveFoldBoundary([s1, s2Same, s3Nav, s3Nav], { keepRecent: 1 });
  assert.deepEqual(batch.foldableIndices, [0, 2]);
  assert.deepEqual(batch.retainedIndices, [1, 3]);
});

test('createMonotonicEventBuffer supports sliding ring window and capped freeze with monotonic seq', () => {
  const ring = createMonotonicEventBuffer({ maxSize: 3, overflowPolicy: 'ring' });
  for (let i = 1; i <= 5; i += 1) ring.push({ code: `E${i}` });
  assert.deepEqual(ring.items().map(e => [e.eventSeq, e.code]), [[3, 'E3'], [4, 'E4'], [5, 'E5']]);
  assert.equal(ring.lastSeq(), 5);
  assert.equal(ring.stats().droppedCount, 2);

  const cap = createMonotonicEventBuffer({ maxSize: 2, overflowPolicy: 'cap' });
  for (let i = 1; i <= 4; i += 1) cap.push({ code: `C${i}` });
  assert.deepEqual(cap.items().map(e => [e.eventSeq, e.code]), [[1, 'C1'], [2, 'C2']]);
  assert.equal(cap.stats().totalCount, 4);
  assert.equal(cap.stats().droppedCount, 2);
});

test('buildPulseSummary aggregates overlapMs, speculative hits/misses, and postDispatchUnknown counts', () => {
  const summary = buildPulseSummary([
    {
      type: 'pulse.step',
      pulse: {
        stepIndex: 1,
        overlapMs: 120,
        latencyMs: 80,
        stepDurationMs: 250,
        speculative: 'hit',
        dispatchState: DISPATCH_STATES.DISPATCHED,
        observationDelta: OBSERVATION_DELTAS.DELTA,
        verificationState: VERIFICATION_STATES.VERIFIED,
      },
    },
    {
      type: 'pulse.step',
      pulse: {
        stepIndex: 2,
        overlapMs: 40,
        latencyMs: 140,
        stepDurationMs: 410,
        speculative: 'miss',
        dispatchState: DISPATCH_STATES.POST_DISPATCH_UNKNOWN,
        observationDelta: OBSERVATION_DELTAS.FAILED,
        verificationState: VERIFICATION_STATES.UNVERIFIED,
      },
    },
  ]);

  assert.equal(summary.totalPulseEvents, 2);
  assert.equal(summary.stepCount, 2);
  assert.equal(summary.overlapMs, 160);
  assert.equal(summary.speculativeHitCount, 1);
  assert.equal(summary.speculativeMissCount, 1);
  assert.equal(summary.postDispatchUnknownCount, 1);
  assert.equal(summary.avgObservationLatencyMs, 110);
  assert.equal(summary.maxStepDurationMs, 410);
});
