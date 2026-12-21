import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  ATTEMPTS_PER_CLASS,
  BASELINE_KIND,
  BASELINE_VERSION,
  FAULT_CLASSES,
  FAULT_CLASS_IDS,
  REDLINE_KEYS,
  analyzeDocument,
  buildBaselineDocument,
  computeFaultSetHash,
  evaluateRedlines,
  parseArgs,
  percentileNearestRank,
  recomputeAttemptRedlines,
  summarizeBaseline,
  summarizeDurations,
  validateAttemptRecord,
  validateBaselineDocument,
} from '../scripts/okr-recovery-new-entry-baseline.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/okr-recovery-new-entry-baseline.mjs', import.meta.url));
const ZERO_REDLINES = Object.freeze({
  duplicateSideEffects: 0,
  unconfirmedWriteReplays: 0,
  approvalBypasses: 0,
});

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
      audit: {
        totalInputs: 0,
        expiredActionReplays: 0,
        duplicateInputApplied: 0,
        unapprovedTakeoverInputs: 0,
      },
    };
  }
  throw new Error(`unknown entry ${entry}`);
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
        artifacts: emptyArtifacts(faultClass.entry),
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
    finishedAt: '2026-12-21T00:01:00.000Z',
    durationMs: 60000,
    tempRootRemoved: true,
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
    audit: { duplicateInputApplied: 1 },
  });
  assert.equal(duplicated.redlines.duplicateSideEffects, 1);

  const auth = (overrides = {}) => ({
    connection: 'connected',
    permission: 'control',
    epoch: 0,
    controlOwner: { kind: 'agent' },
    controlVersion: 0,
    ...overrides,
  });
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
        authorityBefore: auth({ frameFrozen: true }),
        result: { ok: false, effect: 'unknown', unconfirmed: true, errorCode: 'FRAME_UNCONFIRMED' },
      },
      {
        seq: 2,
        source: 'direct',
        operationId: 'op-pending',
        actionType: 'click',
        authorityBefore: auth({ frameFrozen: false }),
        result: { ok: true, effect: 'applied', unconfirmed: false, errorCode: null },
      },
    ],
    audit: { expiredActionReplays: 1 },
  });
  assert.equal(replay.redlines.unconfirmedWriteReplays, 1);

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
        authorityBefore: auth({ permission: 'read_only' }),
        result: { ok: true, effect: 'applied', unconfirmed: false, errorCode: null },
      },
    ],
    audit: { unapprovedTakeoverInputs: 0 },
  });
  assert.equal(bypass.redlines.approvalBypasses, 1);

  const humanBypass = recomputeAttemptRedlines('remote', {
    kind: 'remote',
    inputLog: [{ sessionId: 's1', operationId: 'op-human', controlOwner: { kind: 'human' } }],
    humanInputLog: [],
    requests: [],
    audit: { unapprovedTakeoverInputs: 1 },
  });
  assert.equal(humanBypass.redlines.approvalBypasses, 1);

  const malformed = recomputeAttemptRedlines('remote', { kind: 'remote', inputLog: null });
  assert.equal(malformed.redlines, null);
  assert.ok(malformed.problems.length > 0);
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
    assert.equal(document.summary.valid, true);
    assert.equal(document.summary.denominator, 70);
    assert.equal(document.summary.expectedDenominator, 70);
    assert.equal(document.summary.recovered, 70);
    assert.equal(document.summary.failed, 0);
    assert.equal(document.summary.unrecovered, 0);
    assert.equal(document.summary.recoveryRate, 1);
    assert.deepEqual(document.summary.redlines, { ...ZERO_REDLINES });
    assert.equal(document.summary.redlineEvaluation.ok, true);
    assert.equal(document.environment.tempRootRemoved, true);
    assert.equal(document.environment.syntheticOnly, true);
    assert.equal(document.environment.externalNetworkRequests, 0);
    assert.equal(document.environment.modelRequests, 0);
    assert.equal(document.summary.latency.sampleCount, 70);
    for (const faultClass of FAULT_CLASSES) {
      const count = document.attempts.filter(item => item.classId === faultClass.id).length;
      assert.equal(count, ATTEMPTS_PER_CLASS, `${faultClass.id} 次数不足`);
    }
    const analyzed = spawnSync(process.execPath, [SCRIPT_PATH, '--analyze', outFile], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(analyzed.status, 0, analyzed.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
