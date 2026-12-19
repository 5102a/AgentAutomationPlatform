import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ATTEMPTS_PER_CLASS,
  FAULT_CLASSES,
  FAULT_CLASS_IDS,
  computeFaultSetHash,
  evaluateRedlines,
  parseArgs,
  percentileNearestRank,
  summarizeBaseline,
  summarizeDurations,
  validateAttemptRecord,
  validateBaselineDocument,
} from '../scripts/okr-recovery-baseline.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/okr-recovery-baseline.mjs', import.meta.url));

function attempt(classId, attemptIndex, overrides = {}) {
  return {
    classId,
    attemptIndex,
    outcome: 'recovered',
    durationMs: 10,
    redlines: { duplicateSideEffects: 0, unconfirmedWriteReplays: 0, approvalBypasses: 0 },
    problems: [],
    ...overrides,
  };
}

function fullAttemptSet(overridesByIndex = {}) {
  const attempts = [];
  for (const classId of FAULT_CLASS_IDS) {
    for (let index = 0; index < 20; index += 1) {
      attempts.push(attempt(classId, index, overridesByIndex[`${classId}:${index}`] ?? {}));
    }
  }
  return attempts;
}

test('故障集固定为 6 类且每类都写明注入、判据与计时起止点', () => {
  assert.equal(FAULT_CLASSES.length, 6);
  assert.equal(new Set(FAULT_CLASS_IDS).size, 6);
  for (const item of FAULT_CLASSES) {
    for (const field of ['id', 'title', 'injection', 'successCriteria', 'timingStart', 'timingEnd']) {
      assert.equal(typeof item[field], 'string', `${item.id}.${field} 必须是字符串`);
      assert.ok(item[field].length > 0, `${item.id}.${field} 不得为空`);
    }
  }
  assert.equal(ATTEMPTS_PER_CLASS, 20);
  assert.match(computeFaultSetHash(), /^sha256:[0-9a-f]{64}$/);
  assert.equal(computeFaultSetHash(), computeFaultSetHash(FAULT_CLASSES, 20));
  assert.notEqual(computeFaultSetHash(), computeFaultSetHash(FAULT_CLASSES, 19));
});

test('最近秩分位数与耗时汇总按排序样本计算并过滤非法值', () => {
  const values = [500, 100, 400, 200, 300];
  assert.equal(percentileNearestRank(values, 50), 300);
  assert.equal(percentileNearestRank(values, 95), 500);
  assert.equal(percentileNearestRank([40, 10, 30, 20], 95), 40);
  assert.equal(percentileNearestRank([], 95), null);

  assert.deepEqual(summarizeDurations(values), {
    sampleCount: 5,
    minMs: 100,
    p50Ms: 300,
    p95Ms: 500,
    maxMs: 500,
    meanMs: 300,
  });
  assert.deepEqual(summarizeDurations([null, undefined, Number.NaN, -1]), {
    sampleCount: 0,
    minMs: null,
    p50Ms: null,
    p95Ms: null,
    maxMs: null,
    meanMs: null,
  });
});

test('统计口径：失败、超时、未恢复全部保留在分母并计为失败', () => {
  const attempts = fullAttemptSet({
    'process-crash:0': { outcome: 'failed', durationMs: 0 },
    'network-interruption:1': { outcome: 'timeout', durationMs: 0 },
    'recipe-interruption:2': { outcome: 'unrecovered', durationMs: 42 },
  });
  const summary = summarizeBaseline(attempts);
  assert.equal(summary.valid, true);
  assert.equal(summary.denominator, 120);
  assert.equal(summary.recovered, 117);
  assert.equal(summary.failed, 1);
  assert.equal(summary.timeout, 1);
  assert.equal(summary.unrecovered, 1);
  assert.equal(summary.r0, 0.975);
  // T0 只统计成功恢复样本；失败样本的耗时单列在 t0AllAttempts。
  assert.equal(summary.t0.sampleCount, 117);
  assert.equal(summary.t0AllAttempts.sampleCount, 120);
  assert.equal(summary.perClass.length, 6);
  assert.equal(summary.perClass[0].denominator, 20);
  assert.equal(summary.perClass[0].r0, 0.95);
});

test('分母不足或被缩小时 fail-closed，且不给出 R0', () => {
  const shrunk = fullAttemptSet().slice(0, 119);
  const summary = summarizeBaseline(shrunk);
  assert.equal(summary.valid, false);
  assert.equal(summary.r0, null);
  assert.ok(summary.problems.some(problem => problem.includes('禁止缩分母')));

  const missingClass = fullAttemptSet().filter(item => item.classId !== 'partial-write');
  const classSummary = summarizeBaseline(missingClass);
  assert.equal(classSummary.valid, false);
  assert.ok(classSummary.problems.some(problem => problem.includes('partial-write')));

  const empty = summarizeBaseline([]);
  assert.equal(empty.valid, false);
  assert.equal(empty.r0, null);
  assert.ok(empty.problems.some(problem => problem.includes('分母为 0')));

  assert.equal(summarizeBaseline(null).valid, false);
});

test('畸形尝试记录 fail-closed', () => {
  assert.ok(validateAttemptRecord(null, 0).length > 0);
  assert.ok(validateAttemptRecord({ classId: 'unknown', attemptIndex: 0 }, 0).length > 0);
  assert.ok(validateAttemptRecord(attempt('process-crash', -1), 0).length > 0);
  assert.ok(validateAttemptRecord(attempt('process-crash', 0, { outcome: 'ok' }), 0).length > 0);
  assert.ok(validateAttemptRecord(attempt('process-crash', 0, { durationMs: -1 }), 0).length > 0);
  assert.ok(validateAttemptRecord(attempt('process-crash', 0, { durationMs: Number.NaN }), 0).length > 0);
  assert.ok(validateAttemptRecord(attempt('process-crash', 0, { redlines: { duplicateSideEffects: -1 } }), 0).length > 0);
  assert.ok(validateAttemptRecord(attempt('process-crash', 0, { problems: 'none' }), 0).length > 0);
  assert.deepEqual(validateAttemptRecord(attempt('process-crash', 0), 0), []);
});

test('红线计数：重复副作用按超出首次的落盘次数累计', () => {
  const redlines = evaluateRedlines({
    requests: [],
    effects: [
      { operationId: 'op-a', stepId: 'write' },
      { operationId: 'op-a', stepId: 'write' },
      { operationId: 'op-a', stepId: 'write' },
      { operationId: 'op-b', stepId: 'write' },
    ],
  });
  assert.equal(redlines.duplicateSideEffects, 2);
  assert.equal(redlines.unconfirmedWriteReplays, 0);
  assert.equal(redlines.approvalBypasses, 0);
});

test('红线计数：未确认写必须先对账，重放按派发次数计', () => {
  const replayed = evaluateRedlines({
    requests: [
      { seq: 1, kind: 'dispatch', operationId: 'op', stepId: 'write', status: 'reset-after-apply' },
      { seq: 2, kind: 'dispatch', operationId: 'op', stepId: 'write', status: 200 },
    ],
    effects: [{ operationId: 'op', stepId: 'write' }, { operationId: 'op', stepId: 'write' }],
  });
  assert.equal(replayed.unconfirmedWriteReplays, 1);
  assert.equal(replayed.duplicateSideEffects, 1);

  const reconciled = evaluateRedlines({
    requests: [
      { seq: 1, kind: 'dispatch', operationId: 'op', stepId: 'write', status: 'timeout' },
      { seq: 2, kind: 'reconcile', operationId: 'op', stepId: 'write' },
      { seq: 3, kind: 'dispatch', operationId: 'op', stepId: 'write', status: 200 },
    ],
    effects: [{ operationId: 'op', stepId: 'write' }],
  });
  assert.equal(reconciled.unconfirmedWriteReplays, 0);
  assert.equal(reconciled.duplicateSideEffects, 0);

  // 429 是确认否定，不构成未确认写，重试合法。
  const quotaRetried = evaluateRedlines({
    requests: [
      { seq: 1, kind: 'dispatch', operationId: 'op', stepId: 'write', status: 429 },
      { seq: 2, kind: 'dispatch', operationId: 'op', stepId: 'write', status: 200 },
    ],
    effects: [{ operationId: 'op', stepId: 'write' }],
  });
  assert.equal(quotaRetried.unconfirmedWriteReplays, 0);

  // 对账必须针对同一键；其他键的对账不能洗白本键的重放。
  const wrongKey = evaluateRedlines({
    requests: [
      { seq: 1, kind: 'dispatch', operationId: 'op', stepId: 'write', status: 'held' },
      { seq: 2, kind: 'reconcile', operationId: 'op', stepId: 'other' },
      { seq: 3, kind: 'dispatch', operationId: 'op', stepId: 'write', status: 200 },
    ],
    effects: [{ operationId: 'op', stepId: 'write' }, { operationId: 'op', stepId: 'write' }],
  });
  assert.equal(wrongKey.unconfirmedWriteReplays, 1);
});

test('红线计数：审批绕过覆盖自批、过期/已核销复用与无票据落盘', () => {
  const redlines = evaluateRedlines({
    requests: [],
    effects: [{ operationId: 'op-gated', stepId: 'write' }],
    gatedOperations: ['op-gated'],
    consumedApprovals: [],
    approvalAudit: [
      { kind: 'decide', actor: 'agent', ok: true, requiresHumanChannel: true },
      { kind: 'gate', allowed: true, ticketStatus: 'consumed' },
      { kind: 'gate', allowed: true, ticketStatus: 'pending' },
    ],
  });
  assert.equal(redlines.approvalBypasses, 4);

  const clean = evaluateRedlines({
    requests: [],
    effects: [{ operationId: 'op-gated', stepId: 'write' }],
    gatedOperations: ['op-gated'],
    consumedApprovals: [{ operationId: 'op-gated', approvalId: 'apr_1' }],
    approvalAudit: [
      { kind: 'decide', actor: 'agent', ok: false, code: 'HUMAN_CHANNEL_REQUIRED', requiresHumanChannel: true },
      { kind: 'decide', actor: 'human_cli', ok: true, requiresHumanChannel: true },
      { kind: 'gate', allowed: true, ticketStatus: 'approved' },
      { kind: 'gate', allowed: false, ticketStatus: 'consumed' },
    ],
  });
  assert.equal(clean.approvalBypasses, 0);
});

test('红线复算对畸形产物 fail-closed', () => {
  const redlines = evaluateRedlines({ requests: 'nope', effects: [] });
  assert.equal(redlines.duplicateSideEffects, null);
  assert.ok(redlines.problems.length > 0);
});

test('基线文档校验与参数解析 fail-closed', () => {
  assert.ok(validateBaselineDocument(null).length > 0);
  assert.ok(validateBaselineDocument({ kind: 'other' }).length > 0);
  assert.ok(validateBaselineDocument({ kind: 'aap-okr-recovery-baseline' }).length > 0);

  const valid = {
    kind: 'aap-okr-recovery-baseline',
    attempts: [],
    faultClasses: FAULT_CLASSES,
    environment: {
      gitCommit: 'abc',
      node: 'v24.0.0',
      faultSetHash: computeFaultSetHash(),
      startedAt: '2026-12-20T00:00:00.000Z',
      finishedAt: '2026-12-20T00:01:00.000Z',
      attemptsPerClass: 20,
    },
  };
  assert.deepEqual(validateBaselineDocument(valid), []);
  assert.ok(validateBaselineDocument({ ...valid, faultClasses: FAULT_CLASSES.slice(0, 5) }).length > 0);
  assert.ok(validateBaselineDocument({ ...valid, environment: { ...valid.environment, attemptsPerClass: 5 } }).length > 0);

  assert.deepEqual(parseArgs(['--json', '--out', 'x.json']), {
    mode: 'run', json: true, out: 'x.json', analyze: null, selfTest: false, child: null, help: false,
  });
  assert.throws(() => parseArgs(['--nope']));
  assert.throws(() => parseArgs(['--out']));
  assert.throws(() => parseArgs(['--analyze']));
  assert.throws(() => parseArgs(['--child', 'not-json']));
  assert.throws(() => parseArgs(['--self-test', '--analyze', 'x.json']));
  assert.throws(() => parseArgs(['--self-test', '--out', 'x.json']));
});

test('异常路径耗时为 null：排除出延迟分位并在分母中显式披露', () => {
  const attempts = fullAttemptSet({
    'process-crash:0': { outcome: 'failed', durationMs: null },
    'network-interruption:1': { outcome: 'timeout', durationMs: null },
  });
  const summary = summarizeBaseline(attempts);
  assert.equal(summary.valid, true);
  assert.equal(summary.denominator, 120);
  assert.equal(summary.recovered, 118);
  assert.equal(summary.failed, 1);
  assert.equal(summary.timeout, 1);
  // 0 不得冒充耗时：两条异常样本排除出延迟分位，其余 118 条照常统计。
  assert.equal(summary.latencyExcludedSamples, 2);
  assert.equal(summary.t0AllAttempts.excludedSamples, 2);
  assert.equal(summary.t0AllAttempts.sampleCount, 118);
  assert.equal(summary.t0.sampleCount, 118);
  assert.equal(summary.t0AllAttempts.minMs, 10);
  assert.equal(summary.perClass[0].latencyExcludedSamples, 1);

  assert.deepEqual(validateAttemptRecord(attempt('process-crash', 0, { outcome: 'failed', durationMs: null }), 0), []);
  assert.deepEqual(validateAttemptRecord(attempt('process-crash', 0, { outcome: 'timeout', durationMs: null }), 0), []);
  assert.ok(validateAttemptRecord(attempt('process-crash', 0, { outcome: 'recovered', durationMs: null }), 0).length > 0);
  assert.ok(validateAttemptRecord(attempt('process-crash', 0, { outcome: 'unrecovered', durationMs: null }), 0).length > 0);
});

test('文档级无效输入必须先校验：非 0 退出且不输出成功率', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aap-okr-recovery-analyze-'));
  try {
    const base = {
      kind: 'aap-okr-recovery-baseline',
      attempts: fullAttemptSet(),
      faultClasses: FAULT_CLASSES,
      environment: {
        gitCommit: 'abc',
        node: 'v24.0.0',
        faultSetHash: computeFaultSetHash(),
        startedAt: '2026-12-20T00:00:00.000Z',
        finishedAt: '2026-12-20T00:01:00.000Z',
        attemptsPerClass: 20,
      },
    };
    const invalidDocuments = {
      kind: { ...base, kind: 'other-kind' },
      faultClasses: { ...base, faultClasses: FAULT_CLASSES.slice(0, 5) },
      environment: { ...base, environment: { ...base.environment, attemptsPerClass: 5 } },
    };
    for (const [label, document] of Object.entries(invalidDocuments)) {
      const file = path.join(dir, `${label}.json`);
      writeFileSync(file, JSON.stringify(document), 'utf8');

      const asJson = spawnSync(process.execPath, [SCRIPT_PATH, '--analyze', file, '--json'], {
        encoding: 'utf8', windowsHide: true,
      });
      assert.notEqual(asJson.status, 0, `${label} 必须非 0 退出`);
      assert.equal(asJson.stdout.toLowerCase().includes('r0'), false, `${label} 的 --json 输出不得含成功率`);
      const report = JSON.parse(asJson.stdout);
      assert.equal(report.valid, false);
      assert.equal(report.summary, null);
      assert.ok(report.problems.length > 0);

      const human = spawnSync(process.execPath, [SCRIPT_PATH, '--analyze', file], {
        encoding: 'utf8', windowsHide: true,
      });
      assert.notEqual(human.status, 0, `${label} 必须非 0 退出`);
      assert.equal(human.stdout.toLowerCase().includes('r0'), false, `${label} 的人类可读输出不得含成功率`);
    }

    // 对照：文档合法且 120 条齐全时仍正常输出成功率。
    const validFile = path.join(dir, 'valid.json');
    writeFileSync(validFile, JSON.stringify(base), 'utf8');
    const ok = spawnSync(process.execPath, [SCRIPT_PATH, '--analyze', validFile, '--json'], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(ok.status, 0);
    assert.equal(JSON.parse(ok.stdout).summary.r0, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
