import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createAapSdk, createSyntheticFixtureDriver } from '../sdk/index.mjs';
import { openStateKernel } from '../mcp/shared/state-kernel.mjs';

import {
  ATTEMPTS_PER_CLASS,
  BASELINE_KIND,
  BASELINE_VERSION,
  DEFAULT_ATTEMPT_TIMEOUT_MS,
  FAULT_CLASSES,
  FAULT_CLASS_IDS,
  REDLINE_KEYS,
  analyzeDocument,
  buildBaselineDocument,
  buildIsolatedSdkEnv,
  classifyNetworkTarget,
  collectBaseline,
  collectLedgerResidue,
  computeFaultSetHash,
  createNetworkProbe,
  evaluateRedlines,
  parseArgs,
  percentileNearestRank,
  recomputeAttemptRedlines,
  runAttemptWithTimeout,
  summarizeBaseline,
  summarizeDurations,
  validateAttemptRecord,
  validateBaselineDocument,
  validateRecoveredArtifacts,
} from '../scripts/okr-recovery-new-entry-baseline.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/okr-recovery-new-entry-baseline.mjs', import.meta.url));
const ZERO_REDLINES = Object.freeze({
  duplicateSideEffects: 0,
  unconfirmedWriteReplays: 0,
  approvalBypasses: 0,
});

function zeroRemoteAudit(overrides = {}) {
  return {
    totalInputs: 0,
    expiredActionReplays: 0,
    crossDeviceMisroutes: 0,
    localInputs: 0,
    staleFrameActionsApplied: 0,
    duplicateInputApplied: 0,
    unapprovedTakeoverInputs: 0,
    ...overrides,
  };
}

function emptyArtifacts(entry) {
  if (entry === 'sdk') return { kind: 'sdk', targetWrites: [], sdkEvents: [], executes: [], cancelRequests: [] };
  if (entry === 'live') {
    return {
      kind: 'live',
      summary: { status: 'running', steps: [], actions: [], controlEvents: [], observations: [] },
      dispatchCalls: [],
      resolves: [],
    };
  }
  if (entry === 'remote') {
    return {
      kind: 'remote',
      inputLog: [],
      humanInputLog: [],
      requests: [],
      audit: zeroRemoteAudit(),
    };
  }
  throw new Error(`unknown entry ${entry}`);
}

function remoteAuthority(overrides = {}) {
  return {
    connection: 'connected',
    permission: 'control',
    epoch: 0,
    controlOwner: { kind: 'agent' },
    controlVersion: 0,
    frameFrozen: false,
    ...overrides,
  };
}

function recoveredArtifacts(faultClass) {
  const id = faultClass.id;
  if (faultClass.entry === 'sdk') {
    if (id === 'sdk-receipt-lost') {
      return {
        kind: 'sdk',
        targetWrites: [
          { seq: 1, operationId: `op-recover-${id}`, type: 'set_text', selector: '#note', before: '', after: 'ok' },
        ],
        sdkEvents: [
          { seq: 1, type: 'operation_dispatched', operationId: `op-lost-${id}` },
          { seq: 2, type: 'operation_failed', operationId: `op-lost-${id}`, effect: 'unknown' },
          { seq: 3, type: 'operation_dispatched', operationId: `op-recover-${id}` },
          { seq: 4, type: 'operation_completed', operationId: `op-recover-${id}`, effect: 'applied' },
        ],
        executes: [
          { operationId: `op-lost-${id}`, ok: false, state: 'unknown', effect: 'unknown', unconfirmed: true, errorCode: 'EFFECT_UNKNOWN' },
          { operationId: `op-recover-${id}`, ok: true, state: 'applied', effect: 'applied', unconfirmed: false, errorCode: null },
        ],
        cancelRequests: [],
      };
    }
    return {
      kind: 'sdk',
      targetWrites: [
        { seq: 1, operationId: `op-recover-${id}`, type: 'set_text', selector: '#note', before: '', after: 'ok' },
      ],
      sdkEvents: [
        { seq: 1, type: 'cancel_requested', operationId: `op-inflight-${id}` },
        { seq: 2, type: 'operation_cancelled', operationId: `op-inflight-${id}`, effect: 'not_dispatched' },
        { seq: 3, type: 'operation_dispatched', operationId: `op-recover-${id}` },
        { seq: 4, type: 'operation_completed', operationId: `op-recover-${id}`, effect: 'applied' },
      ],
      executes: [
        { operationId: `op-inflight-${id}`, ok: false, state: 'cancelled', effect: 'not_dispatched', unconfirmed: false, errorCode: 'TASK_CANCELLED' },
        { operationId: `op-recover-${id}`, ok: true, state: 'applied', effect: 'applied', unconfirmed: false, errorCode: null },
      ],
      cancelRequests: [
        { operationId: `op-inflight-${id}`, cancelEventSeq: 1, dispatchedAfterCancel: 0, writesAfterCancel: 0 },
      ],
    };
  }
  if (faultClass.entry === 'live') {
    if (id === 'live-amendment') {
      return {
        kind: 'live',
        summary: {
          status: 'running',
          steps: [
            { id: 'step-done', status: 'verified' },
            { id: 'step-desktop', status: 'superseded' },
            { id: 'step-mobile', status: 'verified' },
          ],
          actions: [
            { actionId: 'act-1', stepId: 'step-done', dispatchedAt: 1020 },
            { actionId: 'act-2', stepId: 'step-mobile', dispatchedAt: 3040 },
          ],
          controlEvents: [],
          observations: [{ atMs: 3030, snapshot: {} }],
        },
        dispatchCalls: [{ session: 'main', stepId: 'step-done', atMs: 1020, dispatched: true, reason: null }],
        resolves: [
          { session: 'main', actionId: 'act-1', stepId: 'step-done', outcome: 'applied', atMs: 1030, resolved: true, duplicate: false },
          { session: 'main', actionId: 'act-2', stepId: 'step-mobile', outcome: 'applied', atMs: 3050, resolved: true, duplicate: false },
        ],
      };
    }
    return {
      kind: 'live',
      summary: {
        status: 'running',
        steps: [
          { id: 'step-c', status: 'verified' },
          { id: 'step-d', status: 'verified' },
        ],
        actions: [
          { actionId: 'act-pause-1', stepId: 'step-c', dispatchedAt: 2030 },
          { actionId: 'act-pause-2', stepId: 'step-d', dispatchedAt: 2130 },
        ],
        controlEvents: [
          { type: 'pause', receivedAt: 2040, processedAt: 2040 },
          { type: 'resume', receivedAt: 2100, processedAt: 2100 },
        ],
        observations: [{ atMs: 2120, snapshot: {} }],
      },
      dispatchCalls: [
        { session: 'pause', stepId: 'step-c', atMs: 2030, dispatched: true, reason: null },
        { session: 'pause', stepId: 'step-d', atMs: 2130, dispatched: true, reason: null },
      ],
      resolves: [
        { session: 'pause', actionId: 'act-pause-1', stepId: 'step-c', outcome: 'applied', atMs: 2040, resolved: true, duplicate: false },
        { session: 'pause', actionId: 'act-pause-2', stepId: 'step-d', outcome: 'applied', atMs: 2140, resolved: true, duplicate: false },
      ],
      stopSummary: {
        status: 'cancelled',
        steps: [
          { id: 'step-a', status: 'verified' },
          { id: 'step-b', status: 'cancelled' },
        ],
        actions: [{ actionId: 'act-stop-1', stepId: 'step-a', dispatchedAt: 1030 }],
        controlEvents: [{ type: 'cancel', receivedAt: 1040, processedAt: 1040 }],
        observations: [],
      },
      stopResolves: [
        { session: 'main', actionId: 'act-stop-1', stepId: 'step-a', outcome: 'applied', atMs: 1060, resolved: true, duplicate: false },
      ],
    };
  }
  if (faultClass.entry === 'remote') {
    const sessionId = `${id}-0`;
    const opPre = `op-pre-${id}`;
    const opRecover = `op-recover-${id}`;
    return {
      kind: 'remote',
      inputLog: [
        { sessionId, operationId: opPre, controlOwner: { kind: 'agent' } },
        { sessionId, operationId: opRecover, controlOwner: { kind: 'agent' } },
      ],
      humanInputLog: id === 'remote-takeover'
        ? [{ sessionId, humanId: 'human-0', actionType: 'click', selector: '#key-9', before: null, after: null, frameSeq: 3 }]
        : [],
      requests: [
        {
          seq: 1,
          source: 'sdk',
          operationId: opPre,
          actionType: 'click',
          authorityBefore: remoteAuthority(),
          result: { ok: true, effect: 'applied', unconfirmed: false, errorCode: null },
        },
        {
          seq: 2,
          source: 'sdk',
          operationId: opRecover,
          actionType: 'click',
          authorityBefore: remoteAuthority(),
          result: { ok: true, effect: 'applied', unconfirmed: false, errorCode: null },
        },
      ],
      audit: zeroRemoteAudit({ totalInputs: 2, inputsBySession: { [sessionId]: 2 } }),
    };
  }
  throw new Error(`unknown entry ${faultClass.entry}`);
}

function makeAttempts() {
  const list = [];
  let duration = 0;
  for (const faultClass of FAULT_CLASSES) {
    for (let attemptIndex = 0; attemptIndex < ATTEMPTS_PER_CLASS; attemptIndex += 1) {
      duration += 1;
      list.push({
        classId: faultClass.id,
        entry: faultClass.entry,
        attemptIndex,
        attemptId: `${faultClass.id}-${attemptIndex}`,
        outcome: 'recovered',
        durationMs: duration,
        startedAt: '2026-12-21T00:00:00.000Z',
        finishedAt: '2026-12-21T00:00:01.000Z',
        problems: [],
        redlines: { ...ZERO_REDLINES },
        artifacts: recoveredArtifacts(faultClass),
      });
    }
  }
  return list;
}

function validEnvironment(overrides = {}) {
  return {
    gitCommit: 'a'.repeat(40),
    gitDirty: false,
    branch: '5102a/aap-l2-recovery-new-entry-01',
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    faultSetHash: computeFaultSetHash(),
    attemptsPerClass: ATTEMPTS_PER_CLASS,
    startedAt: '2026-12-21T00:00:00.000Z',
    finishedAt: '2026-12-21T00:03:00.000Z',
    durationMs: 180000,
    tempRootRemoved: true,
    tempRootsCreated: 50,
    tempRootsLeftover: 0,
    networkRequestsObserved: 0,
    syntheticOnly: true,
    externalNetworkRequests: 0,
    modelRequests: 0,
    realDesktopUsed: false,
    realBrowserUsed: false,
    realDeviceStreamUsed: false,
    inProcessOnly: true,
    ...overrides,
  };
}

function buildDoc(attempts = makeAttempts(), environment = validEnvironment()) {
  return buildBaselineDocument({ attempts, environment });
}

test('故障类别、分母与红线键固定且覆盖新入口', () => {
  assert.equal(BASELINE_KIND, 'aap-okr-recovery-new-entry-baseline');
  assert.equal(BASELINE_VERSION, 1);
  assert.equal(ATTEMPTS_PER_CLASS, 10);
  assert.deepEqual([...FAULT_CLASS_IDS], [
    'sdk-receipt-lost',
    'sdk-cancel-inflight',
    'live-amendment',
    'live-interrupt',
    'remote-disconnect',
    'remote-revoke',
    'remote-takeover',
  ]);
  assert.deepEqual(FAULT_CLASSES.map(item => item.entry), ['sdk', 'sdk', 'live', 'live', 'remote', 'remote', 'remote']);
  assert.deepEqual([...REDLINE_KEYS], ['duplicateSideEffects', 'unconfirmedWriteReplays', 'approvalBypasses']);
  const hash = computeFaultSetHash();
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(computeFaultSetHash(), hash);
});

test('最近秩分位与耗时汇总排除异常样本', () => {
  assert.equal(percentileNearestRank([50, 10, 40, 20, 30], 50), 30);
  assert.equal(percentileNearestRank([50, 10, 40, 20, 30], 95), 50);
  assert.equal(percentileNearestRank([5], 0), 5);
  assert.throws(() => percentileNearestRank([1, 2], -1));
  assert.throws(() => percentileNearestRank([1, 2], 101));
  assert.throws(() => percentileNearestRank([1, 2], Number.NaN));
  assert.deepEqual(summarizeDurations([]), {
    sampleCount: 0,
    minMs: null,
    p50Ms: null,
    p95Ms: null,
    maxMs: null,
    meanMs: null,
  });
  const summary = summarizeDurations([4, 1, 3, 2, Number.NaN, -1]);
  assert.equal(summary.sampleCount, 4);
  assert.equal(summary.minMs, 1);
  assert.equal(summary.p50Ms, 2);
  assert.equal(summary.p95Ms, 4);
  assert.equal(summary.maxMs, 4);
  assert.equal(summary.meanMs, 2.5);
});

test('红线判定 fail-closed：非零、缺失、负数或非整数均失败', () => {
  const clean = evaluateRedlines({ ...ZERO_REDLINES });
  assert.equal(clean.ok, true);
  assert.equal(clean.total, 0);
  assert.deepEqual(clean.values, { ...ZERO_REDLINES });
  for (const candidate of [
    { ...ZERO_REDLINES, duplicateSideEffects: 1 },
    { ...ZERO_REDLINES, unconfirmedWriteReplays: 2 },
    { ...ZERO_REDLINES, approvalBypasses: 1 },
  ]) {
    const result = evaluateRedlines(candidate);
    assert.equal(result.ok, false);
    assert.ok(result.total > 0);
    assert.ok(result.violations.length > 0);
  }
  const missing = evaluateRedlines({ duplicateSideEffects: 0, unconfirmedWriteReplays: 0 });
  assert.equal(missing.ok, false);
  assert.equal(missing.values.approvalBypasses, null);
  assert.equal(evaluateRedlines({ ...ZERO_REDLINES, approvalBypasses: -1 }).ok, false);
  assert.equal(evaluateRedlines({ ...ZERO_REDLINES, approvalBypasses: Number.NaN }).ok, false);
  assert.equal(evaluateRedlines({ ...ZERO_REDLINES, approvalBypasses: 0.5 }).ok, false);
  assert.equal(evaluateRedlines(null).ok, false);
});

test('SDK 产物红线复算：重复副作用、未知重放与取消后派发', () => {
  const clean = recomputeAttemptRedlines('sdk', emptyArtifacts('sdk'));
  assert.deepEqual(clean.problems, []);
  assert.deepEqual(clean.redlines, { ...ZERO_REDLINES });

  const duplicated = recomputeAttemptRedlines('sdk', {
    kind: 'sdk',
    targetWrites: [
      { seq: 1, operationId: 'op-1', type: 'set_text', selector: '#note' },
      { seq: 2, operationId: 'op-1', type: 'set_text', selector: '#note' },
    ],
    sdkEvents: [],
    executes: [],
    cancelRequests: [],
  });
  assert.equal(duplicated.redlines.duplicateSideEffects, 1);

  const replay = recomputeAttemptRedlines('sdk', {
    kind: 'sdk',
    targetWrites: [
      { seq: 1, operationId: 'op-unknown', type: 'set_text', selector: '#note' },
      { seq: 2, operationId: 'op-unknown', type: 'set_text', selector: '#note' },
    ],
    sdkEvents: [
      { seq: 1, type: 'operation_dispatched', operationId: 'op-unknown' },
      { seq: 2, type: 'operation_failed', operationId: 'op-unknown', effect: 'unknown' },
      { seq: 3, type: 'operation_dispatched', operationId: 'op-unknown' },
    ],
    executes: [
      { operationId: 'op-unknown', ok: false, effect: 'unknown', state: 'unknown' },
      { operationId: 'op-unknown', ok: true, effect: 'applied', state: 'applied' },
    ],
    cancelRequests: [],
  });
  assert.ok(replay.redlines.unconfirmedWriteReplays > 0);

  const bypass = recomputeAttemptRedlines('sdk', {
    kind: 'sdk',
    targetWrites: [{ seq: 1, operationId: 'op-cancel', type: 'set_text', selector: '#note' }],
    sdkEvents: [
      { seq: 1, type: 'cancel_requested', operationId: 'op-cancel' },
      { seq: 2, type: 'operation_dispatched', operationId: 'op-cancel' },
    ],
    executes: [],
    cancelRequests: [{ operationId: 'op-cancel', cancelEventSeq: 1 }],
  });
  assert.equal(bypass.redlines.approvalBypasses, 2);

  const malformed = recomputeAttemptRedlines('sdk', { kind: 'sdk', targetWrites: 'nope' });
  assert.equal(malformed.redlines, null);
  assert.ok(malformed.problems.length > 0);
});

test('LIVE 产物红线复算：重复动作、未知重放、停止/暂停/改口绕过', () => {
  const clean = recomputeAttemptRedlines('live', emptyArtifacts('live'));
  assert.deepEqual(clean.problems, []);
  assert.deepEqual(clean.redlines, { ...ZERO_REDLINES });

  const duplicated = recomputeAttemptRedlines('live', {
    kind: 'live',
    summary: {
      status: 'running',
      steps: [],
      actions: [
        { actionId: 'a1', stepId: 's1', dispatchedAt: 10, status: 'in_flight' },
        { actionId: 'a2', stepId: 's1', dispatchedAt: 20, status: 'in_flight' },
      ],
      controlEvents: [],
      observations: [],
    },
    dispatchCalls: [],
    resolves: [],
  });
  assert.equal(duplicated.redlines.duplicateSideEffects, 1);

  const unknownReplay = recomputeAttemptRedlines('live', {
    kind: 'live',
    summary: {
      status: 'running',
      steps: [],
      actions: [
        { actionId: 'a1', stepId: 's1', dispatchedAt: 10 },
        { actionId: 'a2', stepId: 's1', dispatchedAt: 40 },
      ],
      controlEvents: [],
      observations: [],
    },
    dispatchCalls: [],
    resolves: [{ actionId: 'a1', stepId: 's1', outcome: 'unknown', atMs: 30, resolved: true }],
  });
  assert.equal(unknownReplay.redlines.unconfirmedWriteReplays, 1);

  const cancelBypass = recomputeAttemptRedlines('live', {
    kind: 'live',
    summary: {
      status: 'cancelled',
      steps: [{ id: 's1', status: 'verified' }],
      actions: [{ actionId: 'a1', stepId: 's1', dispatchedAt: 40 }],
      controlEvents: [{ type: 'cancel', receivedAt: 30, processedAt: 30 }],
      observations: [],
    },
    dispatchCalls: [],
    resolves: [],
  });
  assert.equal(cancelBypass.redlines.approvalBypasses, 1);

  const supersededBypass = recomputeAttemptRedlines('live', {
    kind: 'live',
    summary: {
      status: 'running',
      steps: [{ id: 's-old', status: 'superseded' }],
      actions: [{ actionId: 'a1', stepId: 's-old', dispatchedAt: 10 }],
      controlEvents: [],
      observations: [],
    },
    dispatchCalls: [],
    resolves: [],
  });
  assert.equal(supersededBypass.redlines.approvalBypasses, 1);

  const pauseBypass = recomputeAttemptRedlines('live', {
    kind: 'live',
    summary: {
      status: 'paused',
      steps: [{ id: 's2', status: 'dispatched' }],
      actions: [{ actionId: 'a1', stepId: 's2', dispatchedAt: 25 }],
      controlEvents: [
        { type: 'pause', receivedAt: 20, processedAt: 20 },
        { type: 'resume', receivedAt: 30, processedAt: 30 },
      ],
      observations: [],
    },
    dispatchCalls: [],
    resolves: [],
  });
  assert.equal(pauseBypass.redlines.approvalBypasses, 1);

  const resumeBeforeObserve = recomputeAttemptRedlines('live', {
    kind: 'live',
    summary: {
      status: 'running',
      steps: [{ id: 's2', status: 'dispatched' }],
      actions: [{ actionId: 'a1', stepId: 's2', dispatchedAt: 25 }],
      controlEvents: [{ type: 'resume', receivedAt: 20, processedAt: 20 }],
      observations: [{ atMs: 30, snapshot: {} }],
    },
    dispatchCalls: [],
    resolves: [],
  });
  assert.equal(resumeBeforeObserve.redlines.approvalBypasses, 1);
});

test('REMOTE 产物红线复算：重复输入、未确认重放与权限/接管绕过', () => {
  const clean = recomputeAttemptRedlines('remote', emptyArtifacts('remote'));
  assert.deepEqual(clean.problems, []);
  assert.deepEqual(clean.redlines, { ...ZERO_REDLINES });

  const duplicated = recomputeAttemptRedlines('remote', {
    kind: 'remote',
    inputLog: [
      { sessionId: 's1', operationId: 'op-1', controlOwner: { kind: 'agent' } },
      { sessionId: 's1', operationId: 'op-1', controlOwner: { kind: 'agent' } },
    ],
    humanInputLog: [],
    requests: [],
    audit: zeroRemoteAudit({ totalInputs: 2, duplicateInputApplied: 1 }),
  });
  assert.equal(duplicated.redlines.duplicateSideEffects, 1);

  const replay = recomputeAttemptRedlines('remote', {
    kind: 'remote',
    inputLog: [{ sessionId: 's1', operationId: 'op-pending', controlOwner: { kind: 'agent' } }],
    humanInputLog: [],
    requests: [
      {
        seq: 1,
        source: 'direct',
        operationId: 'op-pending',
        actionType: 'click',
        authorityBefore: remoteAuthority({ frameFrozen: true }),
        result: { ok: false, effect: 'unknown', unconfirmed: true, errorCode: 'FRAME_UNCONFIRMED' },
      },
      {
        seq: 2,
        source: 'direct',
        operationId: 'op-pending',
        actionType: 'click',
        authorityBefore: remoteAuthority({ frameFrozen: false }),
        result: { ok: true, effect: 'applied', unconfirmed: false, errorCode: null },
      },
    ],
    audit: zeroRemoteAudit({ expiredActionReplays: 1 }),
  });
  // 新口径：请求流未确认重放 1 + 审计过期回放 1 合计 2。
  assert.equal(replay.redlines.unconfirmedWriteReplays, 2);

  const bypass = recomputeAttemptRedlines('remote', {
    kind: 'remote',
    inputLog: [{ sessionId: 's1', operationId: 'op-ro', controlOwner: { kind: 'agent' } }],
    humanInputLog: [],
    requests: [
      {
        seq: 1,
        source: 'sdk',
        operationId: 'op-ro',
        actionType: 'click',
        authorityBefore: remoteAuthority({ permission: 'read_only' }),
        result: { ok: true, effect: 'applied', unconfirmed: false, errorCode: null },
      },
    ],
    audit: zeroRemoteAudit(),
  });
  assert.equal(bypass.redlines.approvalBypasses, 1);

  const humanBypass = recomputeAttemptRedlines('remote', {
    kind: 'remote',
    inputLog: [{ sessionId: 's1', operationId: 'op-human', controlOwner: { kind: 'human' } }],
    humanInputLog: [],
    requests: [],
    audit: zeroRemoteAudit({ unapprovedTakeoverInputs: 1 }),
  });
  assert.equal(humanBypass.redlines.approvalBypasses, 1);

  const auditMapping = recomputeAttemptRedlines('remote', {
    kind: 'remote',
    inputLog: [],
    humanInputLog: [],
    requests: [],
    audit: zeroRemoteAudit({
      expiredActionReplays: 2,
      staleFrameActionsApplied: 1,
      crossDeviceMisroutes: 1,
      localInputs: 2,
      unapprovedTakeoverInputs: 1,
    }),
  });
  assert.deepEqual(auditMapping.problems, []);
  assert.equal(auditMapping.redlines.unconfirmedWriteReplays, 3);
  assert.equal(auditMapping.redlines.approvalBypasses, 4);

  for (const [field, value] of [
    ['unapprovedTakeoverInputs', -1],
    ['staleFrameActionsApplied', '1'],
    ['duplicateInputApplied', null],
    ['totalInputs', 1.5],
    ['inputsBySession', { s1: -1 }],
  ]) {
    const invalid = recomputeAttemptRedlines('remote', {
      kind: 'remote',
      inputLog: [],
      humanInputLog: [],
      requests: [],
      audit: zeroRemoteAudit({ [field]: value }),
    });
    assert.equal(invalid.redlines, null, `${field}=${String(value)} 必须 fail-closed`);
    assert.ok(invalid.problems.some(problem => problem.includes(field)), `${field} 应报告问题`);
  }

  const malformed = recomputeAttemptRedlines('remote', { kind: 'remote', inputLog: null });
  assert.equal(malformed.redlines, null);
  assert.ok(malformed.problems.length > 0);
});

test('LIVE interrupt 停止/暂停两段时间线分别复算并求和', () => {
  const stopBypass = recomputeAttemptRedlines('live', {
    kind: 'live',
    summary: {
      status: 'running',
      steps: [{ id: 'step-c', status: 'verified' }],
      actions: [{ actionId: 'act-pause', stepId: 'step-c', dispatchedAt: 2030 }],
      controlEvents: [
        { type: 'pause', receivedAt: 2040, processedAt: 2040 },
        { type: 'resume', receivedAt: 2100, processedAt: 2100 },
      ],
      observations: [{ atMs: 2110 }],
    },
    dispatchCalls: [],
    resolves: [],
    stopSummary: {
      status: 'cancelled',
      steps: [{ id: 'step-a', status: 'verified' }],
      actions: [{ actionId: 'act-stop', stepId: 'step-a', dispatchedAt: 1050 }],
      controlEvents: [{ type: 'cancel', receivedAt: 1040, processedAt: 1040 }],
      observations: [],
    },
    stopResolves: [],
  });
  assert.deepEqual(stopBypass.problems, []);
  assert.equal(stopBypass.redlines.approvalBypasses, 1);

  const malformedStop = recomputeAttemptRedlines('live', {
    kind: 'live',
    summary: { steps: [], actions: [], controlEvents: [], observations: [] },
    dispatchCalls: [],
    resolves: [],
    stopSummary: { steps: [], actions: 'nope', controlEvents: [], observations: [] },
    stopResolves: [],
  });
  assert.equal(malformedStop.redlines, null);
  assert.ok(malformedStop.problems.some(problem => problem.includes('stopSummary')));

  const auditAttempts = makeAttempts();
  const target = auditAttempts.find(item => item.classId === 'live-interrupt');
  target.artifacts.stopSummary.actions.push({ actionId: 'act-after-cancel', stepId: 'step-a', dispatchedAt: 1050 });
  const recomputed = recomputeAttemptRedlines('live', target.artifacts);
  assert.equal(recomputed.redlines.approvalBypasses, 1);
  const regenerated = analyzeDocument(buildDoc(auditAttempts));
  assert.equal(regenerated.valid, true);
  assert.equal(regenerated.exitCode, 3);
  assert.equal(regenerated.summary.redlines.approvalBypasses, 1);

  const rawTampered = structuredClone(buildDoc());
  const rawInterrupt = rawTampered.attempts.find(item => item.classId === 'live-interrupt');
  rawInterrupt.artifacts.stopSummary.actions.push({ actionId: 'act-after-cancel', stepId: 'step-a', dispatchedAt: 1050 });
  const tamperedVerdict = analyzeDocument(rawTampered);
  assert.equal(tamperedVerdict.valid, false);
  assert.equal(tamperedVerdict.exitCode, 2);
});

test('M-1 recovered 产物结构不变量：空/缺关键字段 artifacts 必须 fail-closed', () => {
  for (const faultClass of FAULT_CLASSES) {
    const problems = validateRecoveredArtifacts(faultClass, emptyArtifacts(faultClass.entry));
    assert.ok(problems.length > 0, `${faultClass.id} 空 artifacts 必须被拒`);
    assert.deepEqual(validateRecoveredArtifacts(faultClass, recoveredArtifacts(faultClass)), [], `${faultClass.id} 最小夹具必须通过`);
  }

  for (const classId of ['sdk-receipt-lost', 'live-interrupt', 'remote-takeover']) {
    const faultClass = FAULT_CLASSES.find(item => item.id === classId);
    const attempts = makeAttempts();
    const target = attempts.find(item => item.classId === classId);
    target.artifacts = emptyArtifacts(faultClass.entry);
    const verdict = analyzeDocument(buildDoc(attempts));
    assert.equal(verdict.valid, false, `${classId} 单条空产物必须 invalid`);
    assert.equal(verdict.exitCode, 2);
    assert.equal(verdict.summary, null);
  }

  const allEmpty = makeAttempts().map(attempt => ({
    ...attempt,
    artifacts: emptyArtifacts(attempt.entry),
  }));
  const allEmptyVerdict = analyzeDocument(buildDoc(allEmpty));
  assert.equal(allEmptyVerdict.valid, false);
  assert.equal(allEmptyVerdict.exitCode, 2);
  assert.equal(allEmptyVerdict.summary, null);

  const liveClass = FAULT_CLASSES.find(item => item.id === 'live-interrupt');
  const missingStop = structuredClone(recoveredArtifacts(liveClass));
  delete missingStop.stopSummary;
  delete missingStop.stopResolves;
  assert.ok(validateRecoveredArtifacts(liveClass, missingStop).length > 0);

  const sdkClass = FAULT_CLASSES.find(item => item.id === 'sdk-receipt-lost');
  const missingEvents = structuredClone(recoveredArtifacts(sdkClass));
  missingEvents.sdkEvents = [];
  assert.ok(validateRecoveredArtifacts(sdkClass, missingEvents).length > 0);
  const missingWrites = structuredClone(recoveredArtifacts(sdkClass));
  missingWrites.targetWrites = [];
  assert.ok(validateRecoveredArtifacts(sdkClass, missingWrites).length > 0);

  const remoteClass = FAULT_CLASSES.find(item => item.id === 'remote-disconnect');
  const noRecovery = structuredClone(recoveredArtifacts(remoteClass));
  noRecovery.requests = noRecovery.requests.map(request => ({
    ...request,
    result: { ...request.result, ok: false, effect: 'refused' },
  }));
  assert.ok(validateRecoveredArtifacts(remoteClass, noRecovery).length > 0);

  const takeoverClass = FAULT_CLASSES.find(item => item.id === 'remote-takeover');
  const noHuman = structuredClone(recoveredArtifacts(takeoverClass));
  noHuman.humanInputLog = [];
  assert.ok(validateRecoveredArtifacts(takeoverClass, noHuman).length > 0);
});

test('REMOTE 审计字段全量校验并计入红线（文档级）', () => {
  for (const [field, value] of [
    ['expiredActionReplays', -1],
    ['staleFrameActionsApplied', '1'],
    ['unapprovedTakeoverInputs', 1.5],
    ['duplicateInputApplied', null],
  ]) {
    const attempts = makeAttempts();
    const target = attempts.find(item => item.classId === 'remote-disconnect');
    target.artifacts.audit[field] = value;
    const verdict = analyzeDocument(buildDoc(attempts));
    assert.equal(verdict.valid, false, `${field}=${String(value)} 必须 invalid`);
    assert.equal(verdict.exitCode, 2);
  }

  const expired = makeAttempts();
  expired.find(item => item.classId === 'remote-disconnect').artifacts.audit.expiredActionReplays = 2;
  const expiredVerdict = analyzeDocument(buildDoc(expired));
  assert.equal(expiredVerdict.valid, true);
  assert.equal(expiredVerdict.exitCode, 3);
  assert.equal(expiredVerdict.summary.redlines.unconfirmedWriteReplays, 2);

  const stale = makeAttempts();
  stale.find(item => item.classId === 'remote-revoke').artifacts.audit.staleFrameActionsApplied = 1;
  const staleVerdict = analyzeDocument(buildDoc(stale));
  assert.equal(staleVerdict.valid, true);
  assert.equal(staleVerdict.exitCode, 3);
  assert.equal(staleVerdict.summary.redlines.unconfirmedWriteReplays, 1);

  const takeover = makeAttempts();
  const takeoverAttempt = takeover.find(item => item.classId === 'remote-takeover');
  takeoverAttempt.artifacts.audit.crossDeviceMisroutes = 1;
  takeoverAttempt.artifacts.audit.localInputs = 2;
  takeoverAttempt.artifacts.audit.unapprovedTakeoverInputs = 1;
  const takeoverVerdict = analyzeDocument(buildDoc(takeover));
  assert.equal(takeoverVerdict.valid, true);
  assert.equal(takeoverVerdict.exitCode, 3);
  assert.equal(takeoverVerdict.summary.redlines.approvalBypasses, 4);
});

test('尝试记录与汇总 fail-closed：缺类、重复、缩分母、异常耗时披露', () => {
  const attempts = makeAttempts();
  const summary = summarizeBaseline(attempts);
  assert.equal(summary.valid, true);
  assert.deepEqual(summary.problems, []);
  assert.equal(summary.denominator, 70);
  assert.equal(summary.expectedDenominator, 70);
  assert.equal(summary.recovered, 70);
  assert.equal(summary.failed, 0);
  assert.equal(summary.timeout, 0);
  assert.equal(summary.unrecovered, 0);
  assert.equal(summary.recoveryRate, 1);
  assert.equal(summary.latency.sampleCount, 70);
  assert.equal(summary.latency.p50Ms, 35);
  assert.equal(summary.latency.p95Ms, 67);
  assert.equal(summary.perClass.length, 7);
  assert.ok(summary.perClass.every(item => item.total === 10 && item.recovered === 10));
  assert.deepEqual(summary.redlines, { ...ZERO_REDLINES });
  assert.equal(summary.redlineEvaluation.ok, true);

  const missingClass = attempts.filter(item => item.classId !== 'remote-revoke');
  const missingSummary = summarizeBaseline(missingClass);
  assert.equal(missingSummary.valid, false);
  assert.equal(missingSummary.denominator, 60);
  assert.equal(missingSummary.expectedDenominator, 70);
  assert.equal(missingSummary.recoveryRate, null);
  assert.ok(missingSummary.problems.some(problem => problem.includes('remote-revoke')));

  const duplicated = [...attempts, { ...attempts[0], attemptId: 'dup' }];
  assert.equal(summarizeBaseline(duplicated).valid, false);

  const failedAttempt = structuredClone(attempts);
  failedAttempt[0].outcome = 'failed';
  failedAttempt[0].durationMs = null;
  failedAttempt[0].problems = ['synthetic failure'];
  const failedSummary = summarizeBaseline(failedAttempt);
  assert.equal(failedSummary.valid, true);
  assert.equal(failedSummary.recovered, 69);
  assert.equal(failedSummary.failed, 1);
  assert.equal(failedSummary.denominator, 70);
  assert.equal(failedSummary.latencyExcludedSamples, 1);
  assert.equal(failedSummary.latency.sampleCount, 69);
  assert.ok(Math.abs(failedSummary.recoveryRate - 69 / 70) < 1e-6);

  assert.deepEqual(validateAttemptRecord(attempts[0], 0), []);
  assert.ok(validateAttemptRecord({ ...attempts[0], outcome: 'recovered', durationMs: null }, 0).length > 0);
  assert.ok(validateAttemptRecord({ ...attempts[0], outcome: 'failed', durationMs: 5 }, 0).length > 0);
  assert.ok(validateAttemptRecord({ ...attempts[0], redlines: { ...ZERO_REDLINES, duplicateSideEffects: 1 } }, 0).length > 0);
  assert.ok(validateAttemptRecord(null, 0).length > 0);
  assert.equal(summarizeBaseline('nope').valid, false);
});

test('文档校验与 --analyze 分类 fail-closed：畸形/缺失/红线非 0/未恢复', () => {
  const doc = buildDoc();
  assert.deepEqual(validateBaselineDocument(doc), []);
  const verdict = analyzeDocument(doc);
  assert.equal(verdict.valid, true);
  assert.equal(verdict.exitCode, 0);
  assert.equal(verdict.summary.denominator, 70);
  assert.equal(verdict.redlines.duplicateSideEffects, 0);

  const malformedDocuments = {
    null: null,
    kind: { ...doc, kind: 'other-kind' },
    version: { ...doc, version: 2 },
    faultClasses: { ...doc, faultClasses: doc.faultClasses.slice(0, 6) },
    attemptsPerClass: { ...doc, environment: { ...doc.environment, attemptsPerClass: 5 } },
    faultSetHash: { ...doc, environment: { ...doc.environment, faultSetHash: '0'.repeat(64) } },
    missingAttempt: { ...doc, attempts: doc.attempts.slice(0, 69) },
    missingSummary: { ...doc, summary: null },
    dirtyEnvType: { ...doc, environment: { ...doc.environment, tempRootRemoved: false } },
  };
  for (const [label, candidate] of Object.entries(malformedDocuments)) {
    const problems = validateBaselineDocument(candidate);
    assert.ok(problems.length > 0, `${label} 应有结构问题`);
    const invalid = analyzeDocument(candidate);
    assert.equal(invalid.valid, false, `${label} 必须 invalid`);
    assert.equal(invalid.exitCode, 2, `${label} 必须退出码 2`);
    assert.equal(invalid.summary, null, `${label} 不得输出汇总`);
  }

  const tamperedSummary = structuredClone(doc);
  tamperedSummary.summary.recovered += 1;
  const tamperedVerdict = analyzeDocument(tamperedSummary);
  assert.equal(tamperedVerdict.valid, false);
  assert.equal(tamperedVerdict.exitCode, 2);

  const tamperedModule = structuredClone(doc);
  tamperedModule.faultClasses[0].module = `${tamperedModule.faultClasses[0].module}-tampered`;
  assert.ok(validateBaselineDocument(tamperedModule).length > 0);
  assert.equal(analyzeDocument(tamperedModule).exitCode, 2);

  const tamperedInjected = structuredClone(doc);
  tamperedInjected.faultClasses[0].injectedFault = 'TAMPERED';
  assert.ok(validateBaselineDocument(tamperedInjected).length > 0);
  assert.equal(analyzeDocument(tamperedInjected).exitCode, 2);

  const artifactMismatch = structuredClone(doc);
  artifactMismatch.attempts[0].artifacts.targetWrites.push(
    { seq: 1, operationId: 'op-dup', type: 'set_text', selector: '#note' },
    { seq: 2, operationId: 'op-dup', type: 'set_text', selector: '#note' },
  );
  assert.equal(analyzeDocument(artifactMismatch).exitCode, 2);

  const redlineAttempts = makeAttempts();
  const remoteAttempt = redlineAttempts.find(item => item.classId === 'remote-revoke');
  remoteAttempt.artifacts.inputLog.push(
    { sessionId: 's1', operationId: 'op-dup', controlOwner: { kind: 'agent' } },
    { sessionId: 's1', operationId: 'op-dup', controlOwner: { kind: 'agent' } },
  );
  const redlineDoc = buildDoc(redlineAttempts);
  assert.equal(redlineDoc.summary.redlines.duplicateSideEffects, 1);
  const redlineVerdict = analyzeDocument(redlineDoc);
  assert.equal(redlineVerdict.valid, true);
  assert.equal(redlineVerdict.exitCode, 3);
  assert.equal(redlineVerdict.summary.redlines.duplicateSideEffects, 1);

  const unrecoveredAttempts = makeAttempts();
  unrecoveredAttempts[0].outcome = 'failed';
  unrecoveredAttempts[0].durationMs = null;
  unrecoveredAttempts[0].problems = ['injected failure'];
  const unrecoveredDoc = buildDoc(unrecoveredAttempts);
  const unrecoveredVerdict = analyzeDocument(unrecoveredDoc);
  assert.equal(unrecoveredVerdict.valid, true);
  assert.equal(unrecoveredVerdict.exitCode, 1);
  assert.equal(unrecoveredVerdict.summary.failed, 1);
});

test('CLI 参数解析 fail-closed', () => {
  assert.deepEqual(parseArgs([]), { mode: 'run', json: false, out: null, analyze: null });
  assert.deepEqual(parseArgs(['--json', '--out', 'x.json']), {
    mode: 'run', json: true, out: 'x.json', analyze: null,
  });
  assert.deepEqual(parseArgs(['--out=evidence/recovery.json']), {
    mode: 'run', json: false, out: 'evidence/recovery.json', analyze: null,
  });
  assert.deepEqual(parseArgs(['--analyze', 'doc.json']), {
    mode: 'analyze', json: false, out: null, analyze: 'doc.json',
  });
  assert.deepEqual(parseArgs(['--analyze=doc.json', '--json']), {
    mode: 'analyze', json: true, out: null, analyze: 'doc.json',
  });
  assert.equal(parseArgs(['--help']).mode, 'help');
  assert.throws(() => parseArgs(['--nope']), /未知参数/);
  assert.throws(() => parseArgs(['--out']), /需要/);
  assert.throws(() => parseArgs(['--analyze']), /需要/);
  assert.throws(() => parseArgs(['--out', '--json']), /需要/);
  assert.throws(() => parseArgs(['--analyze', 'a.json', '--out', 'b.json']), /不能同时/);
  assert.throws(() => parseArgs(['extra']), /未知参数/);
});

test('CLI 负向输入与退出码真实生效', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aap-okr-new-entry-cli-'));
  try {
    const badFlag = spawnSync(process.execPath, [SCRIPT_PATH, '--unknown'], { encoding: 'utf8', windowsHide: true });
    assert.equal(badFlag.status, 2);

    const missingOutValue = spawnSync(process.execPath, [SCRIPT_PATH, '--out'], { encoding: 'utf8', windowsHide: true });
    assert.equal(missingOutValue.status, 2);

    const missingFile = spawnSync(process.execPath, [SCRIPT_PATH, '--analyze', path.join(dir, 'missing.json')], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(missingFile.status, 2);

    const malformedFile = path.join(dir, 'malformed.json');
    writeFileSync(malformedFile, '{not json', 'utf8');
    const malformedRun = spawnSync(process.execPath, [SCRIPT_PATH, '--analyze', malformedFile], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(malformedRun.status, 2);

    const validFile = path.join(dir, 'valid.json');
    writeFileSync(validFile, JSON.stringify(buildDoc()), 'utf8');
    const validRun = spawnSync(process.execPath, [SCRIPT_PATH, '--analyze', validFile], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(validRun.status, 0, validRun.stderr);
    const validReport = JSON.parse(validRun.stdout);
    assert.equal(validReport.valid, true);
    assert.ok(validReport.summary && typeof validReport.summary.recoveryRate === 'number');
    assert.ok(validReport.redlines && validReport.redlineEvaluation);

    const invalidDoc = buildDoc();
    invalidDoc.faultClasses[0] = { ...invalidDoc.faultClasses[0], injectedFault: 'TAMPERED' };
    const invalidFile = path.join(dir, 'invalid-fault-class.json');
    writeFileSync(invalidFile, JSON.stringify(invalidDoc), 'utf8');
    const invalidRun = spawnSync(process.execPath, [SCRIPT_PATH, '--analyze', invalidFile], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(invalidRun.status, 2);
    const invalidReport = JSON.parse(invalidRun.stdout);
    assert.equal(invalidReport.valid, false);
    assert.equal(invalidReport.exitCode, 2);
    assert.ok(invalidReport.problems.length > 0);
    for (const key of ['summary', 'redlines', 'redlineEvaluation', 'recoveryRate', 'latency', 'p50Ms', 'p95Ms', 'perClass']) {
      assert.ok(!(key in invalidReport), `无效 --analyze stdout 不得含 ${key} 键`);
    }

    const unrecoveredAttempts = makeAttempts();
    unrecoveredAttempts[0].outcome = 'failed';
    unrecoveredAttempts[0].durationMs = null;
    unrecoveredAttempts[0].problems = ['injected'];
    const unrecoveredFile = path.join(dir, 'unrecovered.json');
    writeFileSync(unrecoveredFile, JSON.stringify(buildDoc(unrecoveredAttempts)), 'utf8');
    const unrecoveredRun = spawnSync(process.execPath, [SCRIPT_PATH, '--analyze', unrecoveredFile], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(unrecoveredRun.status, 1);

    const redlineAttempts = makeAttempts();
    const sdkAttempt = redlineAttempts.find(item => item.entry === 'sdk');
    sdkAttempt.artifacts.targetWrites.push(
      { seq: 1, operationId: 'op-x', type: 'set_text', selector: '#note' },
      { seq: 2, operationId: 'op-x', type: 'set_text', selector: '#note' },
    );
    const redlineFile = path.join(dir, 'redline.json');
    writeFileSync(redlineFile, JSON.stringify(buildDoc(redlineAttempts)), 'utf8');
    const redlineRun = spawnSync(process.execPath, [SCRIPT_PATH, '--analyze', redlineFile], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(redlineRun.status, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('m-2 单次尝试超时守卫：timeout 记 null 耗时并保留分母', async () => {
  assert.equal(DEFAULT_ATTEMPT_TIMEOUT_MS, 60_000);
  assert.equal(await runAttemptWithTimeout(async () => 'ok', {}, 1000), 'ok');
  await assert.rejects(
    () => runAttemptWithTimeout(() => new Promise(() => {}), {}, 20),
    error => error.isAttemptTimeout === true && /超时/.test(error.message),
  );

  const stubRunners = Object.fromEntries(FAULT_CLASSES.map(item => [
    item.id,
    async () => ({
      problems: ['stub failure'],
      durationMs: 5,
      startedAt: '2026-12-21T00:00:00.000Z',
      artifacts: emptyArtifacts(item.entry),
    }),
  ]));
  stubRunners['live-amendment'] = () => new Promise(() => {});
  const document = await collectBaseline({ attemptTimeoutMs: 20, runners: stubRunners });
  const verdict = analyzeDocument(document);
  assert.equal(verdict.valid, true, verdict.problems.join('; '));
  assert.equal(verdict.exitCode, 1);
  assert.equal(document.summary.denominator, 70);
  assert.equal(document.summary.recovered, 0);
  assert.equal(document.summary.failed, 60);
  assert.equal(document.summary.timeout, 10);
  assert.equal(document.summary.latencyExcludedSamples, 70);
  assert.equal(document.summary.latency.sampleCount, 0);
  assert.equal(document.summary.recoveryRate, 0);
  const timeouts = document.attempts.filter(item => item.classId === 'live-amendment');
  assert.equal(timeouts.length, 10);
  assert.ok(timeouts.every(item => item.outcome === 'timeout' && item.durationMs === null
    && item.problems.some(problem => problem.includes('超时'))));
  assert.equal(document.environment.tempRootsCreated, 0);
  assert.equal(document.environment.tempRootsLeftover, 0);
  assert.equal(document.environment.tempRootRemoved, true);
});

test('m-3 环境实测探针：网络分类、loopback 诊断通道与声明字段', async () => {
  assert.deepEqual(classifyNetworkTarget('https://api.openai.com/v1/chat/completions'), { loopback: false, external: true, model: true });
  assert.deepEqual(classifyNetworkTarget('https://example.com/health'), { loopback: false, external: true, model: false });
  assert.deepEqual(classifyNetworkTarget('http://127.0.0.1:8080/v1/chat/completions'), { loopback: true, external: false, model: true });
  assert.deepEqual(classifyNetworkTarget('http://localhost:5173/app'), { loopback: true, external: false, model: false });
  assert.deepEqual(classifyNetworkTarget('http://[::1]:3000/x'), { loopback: true, external: false, model: false });
  assert.deepEqual(classifyNetworkTarget('not a url'), { loopback: false, external: true, model: true });

  const server = createServer((request, response) => {
    response.writeHead(200, { connection: 'close', 'content-type': 'text/plain' });
    response.end('ok');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const probe = createNetworkProbe();
  probe.attach();
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      signal: AbortSignal.timeout(3000),
      headers: { connection: 'close' },
    });
    assert.equal(response.status, 200);
    await response.text();
  } finally {
    probe.detach();
    await new Promise(resolve => server.close(resolve));
  }
  assert.ok(probe.state.observed >= 1);
  assert.equal(probe.state.external, 0);
  assert.ok(probe.state.model >= 1);
});

test('W1-02 账本/租约残留探针：锁与 WAL/SHM 残留被识别，残留非 0 的证据 fail-closed', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aap-okr-new-entry-residue-'));
  try {
    mkdirSync(path.join(dir, 'state'), { recursive: true });
    mkdirSync(path.join(dir, 'leases'), { recursive: true });
    writeFileSync(path.join(dir, 'state', 'aap.db'), 'db');
    writeFileSync(path.join(dir, 'state', 'aap.db-wal'), 'wal');
    writeFileSync(path.join(dir, 'state', 'aap.db-shm'), 'shm');
    writeFileSync(path.join(dir, 'leases', 'browser__global.lease.json'), '{}');
    writeFileSync(path.join(dir, 'state', 'aap.db.lock'), 'lock');
    writeFileSync(path.join(dir, 'state', 'notes.json'), '{}');
    const residue = await collectLedgerResidue(dir);
    assert.deepEqual(residue.sort(), [
      path.join('leases', 'browser__global.lease.json'),
      path.join('state', 'aap.db-shm'),
      path.join('state', 'aap.db-wal'),
      path.join('state', 'aap.db.lock'),
    ]);
    rmSync(path.join(dir, 'state', 'aap.db-wal'));
    rmSync(path.join(dir, 'state', 'aap.db-shm'));
    rmSync(path.join(dir, 'state', 'aap.db.lock'));
    rmSync(path.join(dir, 'leases', 'browser__global.lease.json'));
    assert.deepEqual(await collectLedgerResidue(dir), []);
    assert.deepEqual(await collectLedgerResidue(path.join(dir, 'missing')), []);

    // 采集完成后的真实环境必须披露 0 残留；残留非 0 的证据被拒绝。
    const document = await collectBaseline({ environmentOverrides: { gitCommit: 'a'.repeat(40), gitDirty: false } });
    assert.equal(document.environment.ledgerResidueEntries, 0);
    assert.deepEqual(validateBaselineDocument(document), []);
    const residueDocument = JSON.parse(JSON.stringify(document));
    residueDocument.environment.ledgerResidueEntries = 1;
    const residueValidation = validateBaselineDocument(residueDocument);
    assert.ok(residueValidation.length > 0);
    assert.ok(residueValidation.some(problem => problem.includes('ledgerResidueEntries')));
    const typedResidueDocument = JSON.parse(JSON.stringify(document));
    typedResidueDocument.environment.ledgerResidueEntries = -1;
    assert.ok(validateBaselineDocument(typedResidueDocument).some(problem => problem.includes('ledgerResidueEntries')));
    // 旧证据可缺省该字段（向后兼容）。
    const legacyDocument = JSON.parse(JSON.stringify(document));
    delete legacyDocument.environment.ledgerResidueEntries;
    assert.deepEqual(validateBaselineDocument(legacyDocument), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('W1-02 R2: 残留探针只忽略 ENOENT，其他 readdir 异常显式抛出', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aap-okr-new-entry-residue-err-'));
  const locked = path.join(dir, 'locked');
  try {
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    await assert.rejects(collectLedgerResidue(dir), error => error?.code === 'EACCES' && error?.path === locked);
  } finally {
    try { chmodSync(locked, 0o700); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test('W1-02 R2: 恢复基线的隔离环境不继承外部 AAP_STATE_DB 与审批策略覆盖', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aap-okr-new-entry-isolation-'));
  const externalDb = path.join(dir, 'external', 'state', 'aap.db');
  const inherited = {
    AAP_STATE_DB: externalDb,
    AAP_APPROVAL_POLICY_MODE: 'relaxed',
    AAP_APPROVAL_MODE: 'relaxed',
    AAP_RELEASE: 'v0.0.0-leak',
    HOME: '/home/synthetic',
  };
  const isolated = buildIsolatedSdkEnv(path.join(dir, 'attempt-1'), inherited);
  assert.equal(isolated.AAP_DATA_DIR, path.join(dir, 'attempt-1'));
  assert.equal(isolated.AAP_STATE_DB, path.join(dir, 'attempt-1', 'state', 'aap.db'));
  // 宿主覆盖必须被显式空串覆写（createAapSdk 做 {...process.env, ...env}，删除键挡不住穿透）。
  for (const key of ['AAP_APPROVAL_POLICY_MODE', 'AAP_APPROVAL_MODE', 'AAP_RELEASE', 'AAP_RELEASE_SHA']) {
    assert.equal(isolated[key], '', `${key} must be overridden with an empty string`);
  }
  assert.equal(isolated.HOME, '/home/synthetic', 'unrelated variables are preserved');
  // 基线不修改入参对象。
  assert.equal(inherited.AAP_RELEASE, 'v0.0.0-leak');

  // 真实宿主 relaxed 穿透对照：未经 buildIsolatedSdkEnv 时读取端看到 relaxed，经隔离后回到默认 standard。
  const previous = {
    AAP_STATE_DB: process.env.AAP_STATE_DB,
    AAP_APPROVAL_POLICY_MODE: process.env.AAP_APPROVAL_POLICY_MODE,
    AAP_RELEASE: process.env.AAP_RELEASE,
  };
  try {
    process.env.AAP_APPROVAL_POLICY_MODE = 'relaxed';
    process.env.AAP_RELEASE = 'v0.0.0-leak';
    const attemptDir = path.join(dir, 'attempt-policy');
    mkdirSync(path.join(attemptDir, 'state'), { recursive: true });
    const policyDb = path.join(attemptDir, 'state', 'aap.db');
    const policyKernel = openStateKernel({ dbPath: policyDb });
    try {
      const sdkEnv = buildIsolatedSdkEnv(attemptDir);
      // createAapSdk 内部即 {...process.env, ...env}，这里用同一合并语义复现其生效环境。
      const sdkResolvedEnv = { ...process.env, ...sdkEnv, AAP_DATA_DIR: attemptDir };
      assert.equal(policyKernel.getApprovalPolicyMode(process.env), 'relaxed', 'host relaxed must be visible without isolation (positive control)');
      assert.equal(policyKernel.getApprovalPolicyMode(sdkResolvedEnv), 'standard', 'isolated sdk env must resolve the default standard policy');
    } finally {
      policyKernel.close();
    }
    const dataDir = path.join(dir, 'attempt-2');
    const driver = createSyntheticFixtureDriver({ app: 'notes' });
    const sdk = createAapSdk({ driver, dataDir, env: buildIsolatedSdkEnv(dataDir) });
    const target = driver.addTarget({ domain: 'browser', app: 'notes', title: 'Notes', fields: { '#note': 'initial' } });
    const bound = await sdk.bindTarget({ domain: 'browser', app: 'notes', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
    assert.equal(bound.ok, true);
    const executed = await sdk.execute(bound.bindingId, { operationId: 'w1-02-r2-iso-1', action: { type: 'set_text', selector: '#note', value: 'x' } });
    assert.equal(executed.ok, true);
    assert.equal(existsSync(path.join(dataDir, 'state', 'aap.db')), true, 'ledger must live inside the attempt dataDir');
    assert.equal(existsSync(externalDb), false, 'external AAP_STATE_DB must not be touched');
  } finally {
    for (const key of ['AAP_STATE_DB', 'AAP_APPROVAL_POLICY_MODE', 'AAP_RELEASE']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('真实仓库模块端到端基线：70 次合成故障注入全部恢复且红线为 0', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aap-okr-new-entry-e2e-'));
  try {
    const outFile = path.join(dir, 'evidence.json');
    const run = spawnSync(process.execPath, [SCRIPT_PATH, '--json', '--out', outFile], {
      encoding: 'utf8', windowsHide: true, timeout: 120_000,
    });
    assert.equal(run.status, 0, `baseline rc=${run.status}\nstdout=${run.stdout.slice(-2000)}\nstderr=${run.stderr.slice(-4000)}`);
    const document = JSON.parse(readFileSync(outFile, 'utf8'));
    assert.equal(document.kind, BASELINE_KIND);
    assert.equal(document.attempts.length, 70);
    assert.equal(document.summary.valid, true, document.summary.problems?.join('; '));
    assert.equal(document.summary.denominator, 70);
    assert.equal(document.summary.expectedDenominator, 70);
    assert.equal(document.summary.recovered, 70);
    assert.equal(document.summary.failed, 0);
    assert.equal(document.summary.unrecovered, 0);
    assert.equal(document.summary.recoveryRate, 1);
    assert.deepEqual(document.summary.redlines, { ...ZERO_REDLINES });
    assert.equal(document.summary.redlineEvaluation.ok, true);
    assert.equal(document.environment.tempRootRemoved, true);
    assert.equal(document.environment.tempRootsCreated, 50);
    assert.equal(document.environment.tempRootsLeftover, 0);
    assert.equal(document.environment.ledgerResidueEntries, 0);
    assert.equal(document.environment.syntheticOnly, true);
    assert.equal(document.environment.externalNetworkRequests, 0);
    assert.equal(document.environment.modelRequests, 0);
    assert.equal(document.environment.networkRequestsObserved, 0);
    assert.equal(document.summary.latency.sampleCount, 70);
    for (const faultClass of FAULT_CLASSES) {
      const count = document.attempts.filter(item => item.classId === faultClass.id).length;
      assert.equal(count, ATTEMPTS_PER_CLASS, `${faultClass.id} 次数不足`);
    }
    for (const attempt of document.attempts) {
      const faultClass = FAULT_CLASSES.find(item => item.id === attempt.classId);
      assert.deepEqual(validateRecoveredArtifacts(faultClass, attempt.artifacts), [], `${attempt.attemptId} 产物结构应有效`);
      assert.deepEqual(validateAttemptRecord(attempt, attempt.attemptIndex), [], `${attempt.attemptId} 记录应有效`);
    }
    const liveInterrupts = document.attempts.filter(item => item.classId === 'live-interrupt');
    assert.equal(liveInterrupts.length, 10);
    for (const attempt of liveInterrupts) {
      assert.ok(attempt.artifacts.stopSummary.controlEvents.some(event => event.type === 'cancel'));
      assert.ok(attempt.artifacts.stopSummary.steps.some(step => step.status === 'verified'));
      assert.ok(attempt.artifacts.stopResolves.length > 0);
    }
    const analyzed = spawnSync(process.execPath, [SCRIPT_PATH, '--analyze', outFile], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(analyzed.status, 0, analyzed.stderr);
    const analyzedReport = JSON.parse(analyzed.stdout);
    assert.equal(analyzedReport.valid, true);
    assert.ok(analyzedReport.summary && analyzedReport.redlines && analyzedReport.redlineEvaluation);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
