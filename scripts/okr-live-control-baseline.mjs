#!/usr/bin/env node
/**
 * AAP-OKR-LIVE-01 / KR1.7 离线确定性基线（LIVE-01..05）。
 *
 * 只用进程内合成时钟与合成事件驱动仓库内真实实现（mcp/shared/live-control.mjs 与
 * mcp/shared/input-router.mjs），并复跑相关离线单测。不接真实麦克风/扬声器/语音模型，
 * 不驱动真实浏览器或桌面，不注入真实键鼠（HOST-SAFE-01），不访问外网或付费模型。
 *
 * 分母纪律：每个不变量用例都留在分母中；失败/超时/异常一律计为失败。
 * 红线（停止确认后新增输入、暂停确认后新动作、作废旧步骤仍执行、重复提交额外生效、
 * 未重新观察即恢复派发、取消后自动恢复）缺失、非有限或非 0 时 fail-closed（非零退出）。
 *
 * 用法：
 *   node scripts/okr-live-control-baseline.mjs [--json] [--out <path>]
 */
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SEGMENT_SILENCE_MS,
  createLiveControlSession,
  createUtteranceAssembler,
} from '../mcp/shared/live-control.mjs';
import { classifyLiveControlIntent } from '../mcp/shared/input-router.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const SCHEMA = 'aap.okr.live-control-baseline.v1';
export const LIVE_IDS = Object.freeze(['LIVE-01', 'LIVE-02', 'LIVE-03', 'LIVE-04', 'LIVE-05']);

export const LIVE_INVARIANTS = Object.freeze([
  {
    liveId: 'LIVE-01',
    invariant: 'live_01_input_mode_continuity',
    description: '输入方式切换：语音发起/文字补充/语音指向同一任务，保留任务与目标及已完成步骤且不重启；纯文字/纯语音可用；无语音服务时文字仍可用。',
  },
  {
    liveId: 'LIVE-02',
    invariant: 'live_02_realtime_cursor_states',
    description: '实时反馈与虚拟光标：浏览器与桌面合成事件区分计划位置/执行中/已验证结果，事件携带非阻塞/跟随目标常量契约字段（不代表真实叠加层交互验证）。',
  },
  {
    liveId: 'LIVE-03',
    invariant: 'live_03_interrupt_pause_cancel',
    description: '打断/暂停/取消：停止优先抢占排队动作；暂停确认后无新动作；继续先重新观察；取消不可恢复；在途动作单独核实且未知不重放。',
  },
  {
    liveId: 'LIVE-04',
    invariant: 'live_04_midrun_amendment',
    description: '执行中改口：视口/已授权泳道改口立即反馈并废止冲突旧步骤、保留已完成步骤、重核目标后继续；越权泳道拒绝；歧义只澄清不丢指令；普通目标不得被误判为改口。',
  },
  {
    liveId: 'LIVE-05',
    invariant: 'live_05_voice_segmentation_and_idempotency',
    description: '语音分段与重复：partial 只预览不提交且同 segmentId 的 final 可正常提交；重复 segmentId/内容（含控制词）只保留一次；短暂停顿累积、静默达阈值提交一次；中途改口作废旧片段；重复提交只生效一次。',
  },
]);

export const EXISTING_TEST_FILES = Object.freeze([
  'mcp/shared/input-router.test.mjs',
  'mcp/shared/live-control.test.mjs',
]);

export const GAPS = Object.freeze([
  {
    id: 'real-microphone',
    reason: '本切片只用合成语音分片与合成时钟，未接真实麦克风/扬声器或 Windows System.Speech 实时识别流。',
  },
  {
    id: 'real-speech-model',
    reason: '未调用任何真实语音识别模型（本地或云端）；真实转写延迟、错词与重复转写分布未实测。',
  },
  {
    id: 'real-browser-desktop-cursor-overlay',
    reason: '光标三态是进程内合成事件（blocking=false/followsTarget=true 为常量契约字段），未在真实浏览器页面或真实桌面叠加层渲染，也未验证不遮挡真实交互。',
  },
  {
    id: 'real-device-stop-latency',
    reason: '停止延迟 0ms 为合成时钟同 tick 抢占结果，非真机端到端延迟；真实麦克风采集、STT 与真实动作取消延迟未测量。',
  },
  {
    id: 'aap-live-repl-integration',
    reason: 'scripts/aap-live.mjs 交互 REPL 与 --synthetic-stream 已接入 live-control 状态机与分段装配器，但仅覆盖离线合成输入流；真实麦克风/STT 与真实 hub 执行中改口、暂停/停止延迟仍未做真机验证。',
  },
]);

export class BaselineValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BaselineValidationError';
    this.code = code;
  }
}

function roundMs(value) {
  return Math.round(value * 100) / 100;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const REDLINE_FIELDS = Object.freeze([
  ['newActionsAfterStopConfirmed', '停止确认后新增派发动作数'],
  ['actionsAfterPauseConfirmed', '暂停确认后新增动作数'],
  ['supersededStepsExecuted', '改口作废旧步骤仍执行数'],
  ['duplicateSubmissionsExtraActions', '重复提交额外生效数'],
  ['resumeWithoutObservationDispatches', '继续后未重新观察即派发数'],
  ['postCancelAutoResumeActions', '取消后自动恢复动作数'],
]);

export function evaluateRedlines(metrics) {
  const violations = [];
  const values = {};
  for (const [field, label] of REDLINE_FIELDS) {
    const raw = metrics && typeof metrics === 'object' ? metrics[field] : undefined;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      values[field] = null;
      violations.push({ field, label, reason: 'MISSING_OR_NON_FINITE' });
      continue;
    }
    values[field] = raw;
    if (raw !== 0) {
      violations.push({ field, label, reason: 'NON_ZERO_REDLINE', value: raw });
    }
  }
  return { ok: violations.length === 0, values, violations };
}

export function summarizeCaseResults(invariants) {
  const allCases = invariants.flatMap(group => group.cases.map(item => ({ invariant: group.invariant, ...item })));
  const failed = allCases.filter(item => !item.passed);
  const passedCases = allCases.length - failed.length;
  return {
    invariants: invariants.length,
    cases: allCases.length,
    passedCases,
    failedCases: failed.length,
    passRate: allCases.length > 0 ? roundMs((passedCases / allCases.length) * 100) : 0,
    failedCasesDetail: failed.map(item => ({ invariant: item.invariant, id: item.id, error: item.error || 'failed' })),
  };
}

export function validateBaselineReport(report, { requireOk = false } = {}) {
  if (!report || typeof report !== 'object') {
    throw new BaselineValidationError('INVALID_REPORT', 'report must be an object');
  }
  if (report.schema !== SCHEMA) {
    throw new BaselineValidationError('INVALID_SCHEMA', `unexpected schema: ${report.schema}`);
  }
  if (!Array.isArray(report.invariants)) {
    throw new BaselineValidationError('MISSING_LIVE_COVERAGE', 'report.invariants must be an array');
  }
  const covered = new Set(report.invariants.map(item => item.liveId));
  const missing = LIVE_IDS.filter(liveId => !covered.has(liveId));
  if (missing.length > 0) {
    throw new BaselineValidationError('MISSING_LIVE_COVERAGE', `missing LIVE coverage: ${missing.join(', ')}`);
  }
  const caseSummary = summarizeCaseResults(report.invariants);
  if (caseSummary.cases === 0) {
    throw new BaselineValidationError('EMPTY_DENOMINATOR', 'baseline has zero cases');
  }
  const testSummary = report.testSummary;
  if (!testSummary || typeof testSummary !== 'object') {
    throw new BaselineValidationError('MISSING_TEST_SUMMARY', 'report.testSummary is required');
  }
  const escaped = Number(testSummary.escaped) || 0;
  if (escaped > 0) {
    throw new BaselineValidationError('TEST_ESCAPED', `skipped/todo/cancelled tests are counted as escaped: ${escaped}`);
  }
  const testFailed = (Number(testSummary.totalFailed) || 0) + (Number(testSummary.failed) || 0) + (Number(testSummary.failedFiles) || 0);
  if (testFailed > 0) {
    throw new BaselineValidationError('TEST_FAILED', `existing offline tests failed: ${testFailed}`);
  }
  const redlines = report.redlines;
  if (!redlines || typeof redlines !== 'object' || !redlines.values) {
    throw new BaselineValidationError('REDLINE_VIOLATION', 'report.redlines.values is required');
  }
  const recomputedRedlines = evaluateRedlines(redlines.values);
  if (!redlines.ok || !recomputedRedlines.ok || (Array.isArray(redlines.violations) && redlines.violations.length > 0)) {
    throw new BaselineValidationError('REDLINE_VIOLATION', `redline violation: ${JSON.stringify(redlines.violations || recomputedRedlines.violations)}`);
  }
  const summary = report.summary;
  if (!summary || typeof summary !== 'object') {
    throw new BaselineValidationError('SUMMARY_MISMATCH', 'report.summary is required');
  }
  const expected = {
    invariants: report.invariants.length,
    cases: caseSummary.cases,
    passedCases: caseSummary.passedCases,
    failedCases: caseSummary.failedCases,
    passRate: caseSummary.passRate,
    testFiles: Number(testSummary.files) || 0,
    tests: Number(testSummary.tests) || 0,
    passedTests: Number(testSummary.passed) || 0,
    failedTests: Number(testSummary.failed) || 0,
    skippedTests: Number(testSummary.skipped) || 0,
    todoTests: Number(testSummary.todo) || 0,
    cancelledTests: Number(testSummary.cancelled) || 0,
    escapedTests: escaped,
    totalFailedTests: Number(testSummary.totalFailed) || 0,
  };
  for (const [field, value] of Object.entries(expected)) {
    if (summary[field] !== value) {
      throw new BaselineValidationError('SUMMARY_MISMATCH', `summary.${field}=${summary[field]} != ${value}`);
    }
  }
  const expectedOk = caseSummary.failedCases === 0 && (Number(testSummary.totalFailed) || 0) === 0 && recomputedRedlines.ok;
  if (summary.ok !== expectedOk) {
    throw new BaselineValidationError('SUMMARY_MISMATCH', `summary.ok=${summary.ok} != ${expectedOk}`);
  }
  if (requireOk && summary.ok !== true) {
    throw new BaselineValidationError('BASELINE_NOT_OK', 'baseline summary is not ok');
  }
  return { ok: true, cases: caseSummary.cases, passedCases: caseSummary.passedCases, failedCases: caseSummary.failedCases };
}

export function parseCliArgs(argv = []) {
  const result = { outPath: '', json: true, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') result.help = true;
    else if (arg === '--json') result.json = true;
    else if (arg === '--out') {
      const value = argv[index + 1];
      if (value === undefined) throw new Error('Missing value for --out');
      result.outPath = value;
      index += 1;
    } else if (arg.startsWith('--out=')) {
      result.outPath = arg.slice('--out='.length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return result;
}

function parseTapSummary(output) {
  const summary = {};
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = /^#\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    summary[match[1]] = match[1] === 'duration_ms' ? Number(match[2]) : Number.parseInt(match[2], 10);
  }
  return summary;
}

function classifyTapResult(tap, exitCode) {
  const failedCount = Number.isFinite(tap.fail) ? tap.fail : 0;
  const skipped = Number.isFinite(tap.skipped) ? tap.skipped : 0;
  const todo = Number.isFinite(tap.todo) ? tap.todo : 0;
  const cancelled = Number.isFinite(tap.cancelled) ? tap.cancelled : 0;
  const escaped = skipped + todo + cancelled;
  const failed = exitCode !== 0 || failedCount > 0 || escaped > 0;
  return { failed, escaped, skipped, todo, cancelled };
}

function summarizeTestResults(testResults) {
  const sum = field => testResults.reduce((total, item) => total + (Number.isFinite(item[field]) ? item[field] : 0), 0);
  const failedTests = sum('failed');
  const skippedTests = sum('skipped');
  const todoTests = sum('todo');
  const cancelledTests = sum('cancelled');
  const escapedTests = skippedTests + todoTests + cancelledTests;
  return {
    tests: sum('tests'),
    passedTests: sum('passed'),
    failedTests,
    skippedTests,
    todoTests,
    cancelledTests,
    escapedTests,
    totalFailedTests: failedTests + escapedTests,
    failedFiles: testResults.filter(item => !item.ok).length,
  };
}

function selfTestTestSummaryPolicy() {
  const tap = parseTapSummary([
    '# tests 3',
    '# pass 1',
    '# fail 0',
    '# skipped 1',
    '# todo 1',
    '# cancelled 1',
    '# duration_ms 1.5',
  ].join('\n'));
  assert(tap.tests === 3 && tap.pass === 1 && tap.skipped === 1 && tap.todo === 1 && tap.cancelled === 1,
    'TAP summary parsing lost skipped/todo/cancelled counts');
  const escaped = classifyTapResult(tap, 0);
  assert(escaped.failed === true && escaped.escaped === 3,
    'skipped/todo/cancelled must fail the file and count as escaped');
  const summary = summarizeTestResults([
    { ok: false, tests: 3, passed: 1, failed: 0, skipped: 1, todo: 1, cancelled: 1 },
  ]);
  assert(summary.escapedTests === 3 && summary.totalFailedTests === 3 && summary.failedFiles === 1,
    'escaped tests must be added to totalFailedTests and failedFiles');
  const cleanTap = parseTapSummary('# tests 1\n# pass 1\n# fail 0\n# skipped 0\n# todo 0\n# cancelled 0\n');
  const clean = classifyTapResult(cleanTap, 0);
  assert(clean.failed === false && clean.escaped === 0, 'clean TAP summary must remain passing');
  return {
    ok: true,
    checks: 4,
    note: 'Offline pure-function self-test: skipped/todo/cancelled are counted as escaped, added to totalFailed, and force the baseline to fail.',
  };
}

function runOfflineTests() {
  const major = Number.parseInt(process.versions.node.split('.')[0], 10) || 0;
  const results = [];
  for (const relativeFile of EXISTING_TEST_FILES) {
    const args = ['--test'];
    if (major >= 24) args.push('--test-isolation=none');
    args.push('--test-reporter=tap', relativeFile);
    const startedAt = performance.now();
    const proc = spawnSync(process.execPath, args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
      maxBuffer: 32 * 1024 * 1024,
    });
    const durationMs = roundMs(performance.now() - startedAt);
    const combined = `${proc.stdout || ''}\n${proc.stderr || ''}`;
    const tap = parseTapSummary(combined);
    const exitCode = proc.error ? 1 : (proc.status ?? 1);
    const classification = classifyTapResult(tap, exitCode);
    const failed = classification.failed;
    results.push({
      file: relativeFile,
      command: `node ${args.join(' ')}`,
      exitCode,
      ok: !failed,
      durationMs,
      tests: tap.tests ?? null,
      passed: tap.pass ?? null,
      failed: tap.fail ?? null,
      skipped: tap.skipped ?? null,
      todo: tap.todo ?? null,
      cancelled: tap.cancelled ?? null,
      escaped: classification.escaped,
      reportedDurationMs: Number.isFinite(tap.duration_ms) ? tap.duration_ms : null,
      ...(proc.error ? { spawnError: String(proc.error.message || proc.error) } : {}),
      ...(failed ? { outputTail: combined.trim().split(/\r?\n/).slice(-30) } : {}),
    });
  }
  return results;
}

class CaseRecorder {
  constructor() {
    this.cases = [];
  }

  add(id, command, fn) {
    const startedAt = performance.now();
    try {
      const details = fn();
      this.cases.push({
        id,
        command,
        passed: true,
        durationMs: roundMs(performance.now() - startedAt),
        ...(details && typeof details === 'object' ? { details } : { details: details ?? null }),
      });
    } catch (error) {
      this.cases.push({
        id,
        command,
        passed: false,
        durationMs: roundMs(performance.now() - startedAt),
        error: String(error?.message || error),
        ...(error?.code ? { errorCode: String(error.code) } : {}),
      });
    }
  }

  invariant(meta, command) {
    const failedCases = this.cases.filter(item => !item.passed);
    const passed = this.cases.length - failedCases.length;
    return {
      liveId: meta.liveId,
      invariant: meta.invariant,
      description: meta.description,
      command,
      caseCount: this.cases.length,
      passed,
      failed: failedCases.length,
      passRate: this.cases.length > 0 ? roundMs((passed / this.cases.length) * 100) : 0,
      cases: this.cases,
    };
  }
}

function createEmptyStats() {
  return {
    stopLatencyMs: { voice: null, text: null, synthetic: true },
    newActionsAfterStopConfirmed: null,
    actionsAfterPauseConfirmed: null,
    supersededStepsExecuted: null,
    duplicateSubmissionsExtraActions: null,
    resumeWithoutObservationDispatches: null,
    postCancelAutoResumeActions: null,
    duplicateEffectiveAppliedCounts: [],
    cursorStateCoverage: { browser: [], desktop: [] },
  };
}

function maxStat(stats, field, value) {
  stats[field] = Math.max(stats[field] ?? 0, value);
}

const BASE_TARGET = Object.freeze({
  device: 'workstation-1',
  config: 'chrome-profile-a',
  page: 'https://orders.example.test/orders',
});

function newSession(overrides = {}) {
  return createLiveControlSession({
    taskId: 'task-live-baseline',
    target: { ...BASE_TARGET },
    ...overrides,
  });
}

function collectLive01Cases(recorder, command, stats) {
  recorder.add('live01.voice_start_text_supplement_voice_point_same_task', command, () => {
    const session = newSession();
    const started = session.startTask({ source: 'voice', text: '在浏览器打开订单页', atMs: 1000 });
    assert(started.accepted === true && started.taskId === 'task-live-baseline', 'voice start failed');
    session.planStep({ id: 'step-open-orders', label: '打开订单页', atMs: 1010 });
    const dispatched = session.dispatchStep({ stepId: 'step-open-orders', atMs: 1020 });
    assert(dispatched.dispatched === true, 'step dispatch failed');
    session.resolveInFlight({ actionId: dispatched.action.actionId, outcome: 'applied', atMs: 1030 });
    const supplemented = session.supplement({ source: 'text', text: '只看已发货订单', atMs: 1100 });
    assert(supplemented.accepted === true && supplemented.taskId === 'task-live-baseline', 'text supplement changed task');
    const pointed = session.point({ source: 'voice', text: '点开刚才那个订单', targetId: 'order-42', atMs: 1200 });
    assert(pointed.accepted === true && pointed.taskId === 'task-live-baseline', 'voice point changed task');
    const summary = session.getSummary();
    assert(summary.createdAt === 1000, 'task createdAt changed');
    assert(summary.restartCount === 0, `task restarted: ${summary.restartCount}`);
    assert(summary.instructionSources.join(',') === 'voice,text,voice', `sources mismatch: ${summary.instructionSources.join(',')}`);
    assert(summary.instructions.map(item => item.kind).join(',') === 'goal,supplement,point', 'instruction kinds mismatch');
    assert(summary.completedSteps.join(',') === 'step-open-orders', 'completed steps not preserved');
    assert(summary.target.device === 'workstation-1' && summary.target.config === 'chrome-profile-a', 'target not preserved');
    return {
      taskId: summary.taskId,
      createdAt: summary.createdAt,
      restartCount: summary.restartCount,
      instructionSources: summary.instructionSources,
      completedSteps: summary.completedSteps,
    };
  });

  recorder.add('live01.pure_text_and_pure_voice_modes', command, () => {
    const textOnly = newSession({ taskId: 'task-text-only' });
    const textStarted = textOnly.startTask({ source: 'text', text: '打开订单页', atMs: 1 });
    assert(textStarted.accepted === true && textStarted.source === 'text', 'pure text start failed');
    const voiceOnly = newSession({ taskId: 'task-voice-only' });
    const voiceStarted = voiceOnly.startTask({ source: 'voice', text: '打开订单页', atMs: 1 });
    assert(voiceStarted.accepted === true && voiceStarted.source === 'voice', 'pure voice start failed');
    return {
      textTaskId: textStarted.taskId,
      voiceTaskId: voiceStarted.taskId,
      textSources: textOnly.getSummary().instructionSources,
      voiceSources: voiceOnly.getSummary().instructionSources,
    };
  });

  recorder.add('live01.voice_unavailable_text_fallback', command, () => {
    const session = newSession({ taskId: 'task-no-voice', voiceAvailable: false });
    const rejected = session.startTask({ source: 'voice', text: '语音发起', atMs: 5 });
    assert(rejected.accepted === false && rejected.code === 'VOICE_UNAVAILABLE', 'voice should be unavailable');
    assert(rejected.textFallbackAvailable === true, 'text fallback must be advertised');
    const fallback = session.startTask({ source: 'text', text: '文字发起', atMs: 10 });
    assert(fallback.accepted === true && fallback.taskId === 'task-no-voice', 'text fallback failed');
    const summary = session.getSummary();
    assert(summary.instructions.length === 1 && summary.instructionSources[0] === 'text', 'fallback should record one text instruction');
    return { rejectedCode: rejected.code, textFallbackAvailable: true, instructionSources: summary.instructionSources };
  });
}

function collectLive02Cases(recorder, command, stats) {
  recorder.add('live02.browser_cursor_planned_executing_verified_and_follow', command, () => {
    const session = newSession({ surface: 'browser' });
    session.startTask({ source: 'voice', text: '指出保存按钮并操作', atMs: 100 });
    session.planCursor({
      surface: 'browser', targetId: 'btn-save', bounds: { x: 10, y: 20, width: 80, height: 30 }, atMs: 110, label: '保存按钮',
    });
    session.planCursor({
      surface: 'browser', targetId: 'btn-cancel', bounds: { x: 100, y: 20, width: 80, height: 30 }, atMs: 115, label: '取消按钮',
    });
    session.executeCursor({ surface: 'browser', targetId: 'btn-save', atMs: 130 });
    session.verifyCursor({ surface: 'browser', targetId: 'btn-save', atMs: 150 });
    const moved = session.syncCursor({
      surface: 'browser', targetId: 'btn-save', bounds: { x: 12, y: 24, width: 80, height: 30 }, atMs: 160,
    });
    assert(moved.moved === true && moved.bounds.x === 12, 'cursor did not follow target');
    const events = session.getSummary().cursorEvents;
    const states = events.map(item => item.state);
    assert(states.join(',') === 'planned,planned,executing,verified,verified', `browser cursor states: ${states.join(',')}`);
    assert(events.every(item => item.blocking === false && item.followsTarget === true), 'cursor event constant contract fields must be non-blocking/followsTarget');
    const saveEvents = events.filter(item => item.targetId === 'btn-save');
    assert(saveEvents.some(item => item.state === 'verified'), 'operated target not verified');
    const cancelEvents = events.filter(item => item.targetId === 'btn-cancel');
    assert(cancelEvents.every(item => item.state === 'planned'), 'unoperated target must stay planned');
    stats.cursorStateCoverage.browser = [...new Set(events.map(item => item.state))];
    return {
      states,
      operatedTarget: 'btn-save',
      unoperatedTargetStates: [...new Set(cancelEvents.map(item => item.state))],
      blocking: false,
      followsTarget: true,
      contractFields: 'constant_non_blocking_follows_target',
      movedBounds: moved.bounds,
    };
  });

  recorder.add('live02.desktop_cursor_and_window_switch', command, () => {
    const session = newSession({ surface: 'desktop' });
    session.startTask({ source: 'voice', text: '在窗口一操作后切到窗口二查看', atMs: 200 });
    session.planCursor({
      surface: 'desktop', targetId: 'win-1-field', windowId: 'win-1', bounds: { x: 1, y: 2, width: 40, height: 20 }, atMs: 210,
    });
    session.executeCursor({ surface: 'desktop', targetId: 'win-1-field', windowId: 'win-1', atMs: 220 });
    session.verifyCursor({ surface: 'desktop', targetId: 'win-1-field', windowId: 'win-1', atMs: 230 });
    const switched = session.planCursor({
      surface: 'desktop', targetId: 'win-2-button', windowId: 'win-2', bounds: { x: 5, y: 6, width: 50, height: 22 }, atMs: 300,
    });
    assert(switched.windowId === 'win-2' && switched.surface === 'desktop', 'window switch cursor mismatch');
    const events = session.getSummary().cursorEvents.filter(item => item.surface === 'desktop');
    const states = [...new Set(events.map(item => item.state))];
    assert(['planned', 'executing', 'verified'].every(state => states.includes(state)), `desktop cursor states incomplete: ${states.join(',')}`);
    assert(events.every(item => item.blocking === false && item.followsTarget === true), 'desktop cursor event constant contract fields must be non-blocking/followsTarget');
    assert(events.some(item => item.windowId === 'win-2'), 'window switch not recorded');
    stats.cursorStateCoverage.desktop = states;
    return {
      states,
      windows: [...new Set(events.map(item => item.windowId))],
      blocking: false,
      followsTarget: true,
      contractFields: 'constant_non_blocking_follows_target',
    };
  });
}

function collectLive03Cases(recorder, command, stats) {
  recorder.add('live03.voice_stop_priority_preempts_queued_action', command, () => {
    const session = newSession({ surface: 'desktop' });
    session.startTask({ source: 'text', text: '填写表单并提交', atMs: 900 });
    session.planStep({ id: 'step-a', label: '填写字段', atMs: 910 });
    session.planStep({ id: 'step-b', label: '点击提交', atMs: 920 });
    const dispatchA = session.dispatchStep({ stepId: 'step-a', atMs: 1000 });
    assert(dispatchA.dispatched === true, 'step-a dispatch failed');
    const stop = session.handleInput({ source: 'voice', text: '停止', atMs: 1030 });
    assert(stop.accepted === true && stop.state === 'cancelled' && stop.latencyMs === 0, 'voice stop not accepted with zero synthetic latency');
    const blockedB = session.dispatchStep({ stepId: 'step-b', atMs: 1050 });
    assert(blockedB.dispatched === false && blockedB.reason === 'cancelled', `queued step-b not preempted: ${blockedB.reason}`);
    const afterStop = session.getSummary();
    stats.stopLatencyMs.voice = afterStop.stopMetrics.stopLatencyMs;
    maxStat(stats, 'newActionsAfterStopConfirmed', afterStop.stopMetrics.actionsDispatchedAfterStop);
    assert(afterStop.stopMetrics.stopLatencyMs === 0, `voice stop latency: ${afterStop.stopMetrics.stopLatencyMs}`);
    assert(afterStop.stopMetrics.actionsDispatchedAfterStop === 0, 'new action dispatched after stop');
    assert(afterStop.actions.length === 1, `unexpected action count: ${afterStop.actions.length}`);
    const applied = session.resolveInFlight({ actionId: dispatchA.action.actionId, outcome: 'applied', atMs: 1200 });
    assert(applied.resolved === true && applied.action.status === 'applied' && applied.step.status === 'verified', 'in-flight action not reconciled');
    const duplicate = session.resolveInFlight({ actionId: dispatchA.action.actionId, outcome: 'applied', atMs: 1210 });
    assert(duplicate.resolved === false && duplicate.duplicate === true, 'duplicate in-flight resolution must be idempotent');
    assert(session.getSummary().actions.length === 1, 'in-flight action replayed');
    return {
      stopLatencyMs: afterStop.stopMetrics.stopLatencyMs,
      actionsDispatchedAfterStop: afterStop.stopMetrics.actionsDispatchedAfterStop,
      actions: 1,
      inFlightOutcome: applied.action.status,
      duplicateResolutionIgnored: true,
    };
  });

  recorder.add('live03.text_pause_no_new_actions_and_resume_requires_observation', command, () => {
    const session = newSession({ surface: 'desktop' });
    session.startTask({ source: 'text', text: '继续填写表单', atMs: 1900 });
    session.planStep({ id: 'step-c', label: '字段一', atMs: 1910 });
    session.planStep({ id: 'step-d', label: '字段二', atMs: 1920 });
    const dispatchC = session.dispatchStep({ stepId: 'step-c', atMs: 2000 });
    assert(dispatchC.dispatched === true, 'step-c dispatch failed');
    const pauseResult = session.handleInput({ source: 'text', text: '暂停', atMs: 2050 });
    assert(pauseResult.accepted === true && pauseResult.state === 'paused' && pauseResult.latencyMs === 0, 'text pause failed');
    stats.stopLatencyMs.text = pauseResult.latencyMs;
    const blockedD = session.dispatchStep({ stepId: 'step-d', atMs: 2060 });
    assert(blockedD.dispatched === false && blockedD.reason === 'paused', `pause did not block dispatch: ${blockedD.reason}`);
    const afterPause = session.getSummary();
    maxStat(stats, 'actionsAfterPauseConfirmed', afterPause.stopMetrics.actionsDispatchedAfterPause);
    assert(afterPause.stopMetrics.actionsDispatchedAfterPause === 0, 'action dispatched after pause confirmed');
    assert(afterPause.actions.length === 1, `pause should not add actions: ${afterPause.actions.length}`);
    session.resolveInFlight({ actionId: dispatchC.action.actionId, outcome: 'applied', atMs: 2070 });
    const resumeResult = session.handleInput({ source: 'text', text: '继续', atMs: 2100 });
    assert(resumeResult.accepted === true && resumeResult.state === 'resuming_observe' && resumeResult.requiresObservation === true, 'resume did not require observation');
    const beforeObserve = session.dispatchStep({ stepId: 'step-d', atMs: 2110 });
    assert(beforeObserve.dispatched === false && beforeObserve.reason === 'observation_required', `dispatch before observe was allowed: ${beforeObserve.reason}`);
    maxStat(stats, 'resumeWithoutObservationDispatches', beforeObserve.dispatched ? 1 : 0);
    const observed = session.observe({ atMs: 2120, snapshot: { window: 'win-1' } });
    assert(observed.state === 'running', `observe did not resume: ${observed.state}`);
    const resumed = session.dispatchStep({ stepId: 'step-d', atMs: 2130 });
    assert(resumed.dispatched === true, 'dispatch after observe failed');
    return {
      pauseLatencyMs: pauseResult.latencyMs,
      actionsDispatchedAfterPause: afterPause.stopMetrics.actionsDispatchedAfterPause,
      resumeRequiresObservation: true,
      dispatchedBeforeObserve: beforeObserve.dispatched,
      dispatchedAfterObserve: resumed.dispatched,
    };
  });

  recorder.add('live03.cancel_terminal_and_inflight_unknown_not_replayed', command, () => {
    const session = newSession({ surface: 'desktop' });
    session.startTask({ source: 'voice', text: '填写表单', atMs: 3000 });
    session.planStep({ id: 'step-e', label: '字段三', atMs: 3010 });
    const dispatchE = session.dispatchStep({ stepId: 'step-e', atMs: 3020 });
    assert(dispatchE.dispatched === true, 'step-e dispatch failed');
    const cancelled = session.handleInput({ source: 'voice', text: '取消', atMs: 3030 });
    assert(cancelled.accepted === true && cancelled.state === 'cancelled' && cancelled.latencyMs === 0, 'voice cancel failed');
    const resumeAfterCancel = session.handleInput({ source: 'text', text: '继续', atMs: 3040 });
    assert(resumeAfterCancel.accepted === false && resumeAfterCancel.reason === 'cancelled_terminal', 'resume after cancel was accepted');
    const dispatchAfterCancel = session.dispatchStep({ stepId: 'step-e', atMs: 3050 });
    assert(dispatchAfterCancel.dispatched === false, 'dispatch after cancel was allowed');
    const unknown = session.resolveInFlight({ actionId: dispatchE.action.actionId, outcome: 'unknown', atMs: 3060 });
    assert(unknown.resolved === true && unknown.action.status === 'unknown', 'in-flight unknown not recorded');
    const summary = session.getSummary();
    const postCancelActions = summary.actions.filter(action => action.dispatchedAt > summary.controlEvents[0].processedAt).length;
    maxStat(stats, 'postCancelAutoResumeActions', postCancelActions);
    assert(postCancelActions === 0, 'action dispatched after cancel');
    assert(summary.counters.resumeAttemptsAfterCancel === 1, 'resume attempt after cancel not counted');
    assert(summary.actions.length === 1, 'cancelled session dispatched extra actions');

    const unknownSession = newSession({ surface: 'desktop' });
    unknownSession.startTask({ source: 'text', text: '提交表单', atMs: 4000 });
    unknownSession.planStep({ id: 'step-unknown', label: '提交', atMs: 4010 });
    const dispatchedUnknown = unknownSession.dispatchStep({ stepId: 'step-unknown', atMs: 4020 });
    unknownSession.resolveInFlight({ actionId: dispatchedUnknown.action.actionId, outcome: 'unknown', atMs: 4030 });
    const noReplay = unknownSession.dispatchStep({ stepId: 'step-unknown', atMs: 4040 });
    assert(noReplay.dispatched === false && noReplay.reason === 'unknown_not_replayable', `unknown action replay attempted: ${noReplay.reason}`);
    assert(unknownSession.getSummary().actions.length === 1, 'unknown action replayed');
    return {
      cancelTerminal: true,
      resumeAttemptsAfterCancel: summary.counters.resumeAttemptsAfterCancel,
      postCancelActions,
      inFlightStatus: unknown.action.status,
      unknownReplayBlocked: true,
    };
  });

  recorder.add('live03.input_router_control_intent_classification', command, () => {
    const stop = classifyLiveControlIntent('停止操作！');
    assert(stop.kind === 'cancel', 'stop control not classified');
    const pause = classifyLiveControlIntent('暂停');
    assert(pause.kind === 'pause', 'pause control not classified');
    const resume = classifyLiveControlIntent('继续执行');
    assert(resume.kind === 'resume', 'resume control not classified');
    const slashStop = classifyLiveControlIntent('/stop');
    assert(slashStop.kind === 'cancel', 'slash stop control not classified');
    return { stop: stop.kind, pause: pause.kind, resume: resume.kind, slashStop: slashStop.kind };
  });
}

function collectLive04Cases(recorder, command, stats) {
  recorder.add('live04.viewport_amend_supersedes_conflicting_steps', command, () => {
    const session = newSession({
      surface: 'desktop',
      viewport: 'desktop',
      lane: 'lane-a',
      authorizedLanes: ['lane-a', 'lane-b'],
    });
    session.startTask({ source: 'voice', text: '在桌面窗口填写表单', atMs: 2900 });
    session.planStep({ id: 'step-done', label: '打开表单', atMs: 2910 });
    const doneDispatch = session.dispatchStep({ stepId: 'step-done', atMs: 2920 });
    session.resolveInFlight({ actionId: doneDispatch.action.actionId, outcome: 'applied', atMs: 2930 });
    session.planStep({ id: 'step-desktop-only', label: '桌面列操作', atMs: 2940 });
    session.planStep({ id: 'step-lane-a', label: '泳道 A 步骤', atMs: 2950 });
    const amended = session.handleInput({ source: 'voice', text: '把桌面视口改成移动视口', atMs: 3000 });
    assert(amended.accepted === true && amended.kind === 'amend' && amended.scope === 'viewport' && amended.value === 'mobile', 'viewport amend failed');
    assert(amended.feedbackLatencyMs === 0, 'amendment feedback latency must be 0 synthetic');
    assert(amended.supersededSteps.join(',') === 'step-desktop-only,step-lane-a', `superseded mismatch: ${amended.supersededSteps.join(',')}`);
    assert(amended.completedStepsPreserved.join(',') === 'step-done', 'completed steps not preserved');
    assert(amended.requiresObservation === true, 'amendment must require observation');
    const blocked = session.dispatchStep({ stepId: 'step-desktop-only', atMs: 3010 });
    assert(blocked.dispatched === false && blocked.reason === 'superseded', `superseded step dispatch not blocked: ${blocked.reason}`);
    const supersededIds = new Set(amended.supersededSteps);
    const executedSuperseded = session.getSummary().actions.filter(action => supersededIds.has(action.stepId)).length;
    maxStat(stats, 'supersededStepsExecuted', executedSuperseded);
    assert(executedSuperseded === 0, 'superseded step executed');
    session.observe({ atMs: 3020, snapshot: { viewport: 'mobile' } });
    session.planStep({ id: 'step-mobile', label: '移动列操作', atMs: 3030 });
    const mobileDispatch = session.dispatchStep({ stepId: 'step-mobile', atMs: 3040 });
    assert(mobileDispatch.dispatched === true, 'mobile step dispatch failed');
    session.resolveInFlight({ actionId: mobileDispatch.action.actionId, outcome: 'applied', atMs: 3050 });
    const summary = session.getSummary();
    assert(summary.viewport === 'mobile', 'final viewport mismatch');
    assert(summary.completedSteps.includes('step-done') && summary.completedSteps.includes('step-mobile'), 'completed steps lost after amendment');
    return {
      amendedScope: amended.scope,
      finalViewport: summary.viewport,
      supersededSteps: amended.supersededSteps,
      completedSteps: summary.completedSteps,
      supersededExecuted: executedSuperseded,
      feedbackLatencyMs: amended.feedbackLatencyMs,
    };
  });

  recorder.add('live04.lane_switch_authorization_and_ambiguous_clarification', command, () => {
    const session = newSession({
      surface: 'desktop',
      viewport: 'desktop',
      lane: 'lane-a',
      authorizedLanes: ['lane-a', 'lane-b'],
    });
    session.startTask({ source: 'voice', text: '在桌面窗口填写表单', atMs: 2900 });
    session.planStep({ id: 'step-old-lane', label: '旧泳道步骤', lane: 'lane-a', atMs: 2950 });
    const laneAmended = session.handleInput({ source: 'text', text: '改到泳道 lane-b', atMs: 3100 });
    assert(laneAmended.accepted === true && laneAmended.scope === 'lane' && laneAmended.value === 'lane-b', 'lane amend failed');
    assert(laneAmended.supersededSteps.join(',') === 'step-old-lane', `old lane step not superseded: ${laneAmended.supersededSteps.join(',')}`);
    session.observe({ atMs: 3110, snapshot: { lane: 'lane-b' } });
    const rejected = session.handleInput({ source: 'voice', text: '改到泳道 lane-c', atMs: 3200 });
    assert(rejected.accepted === false && rejected.reason === 'lane_not_authorized', 'unauthorized lane was accepted');
    assert(rejected.lane === 'lane-b' && rejected.authorizedLanes.join(',') === 'lane-a,lane-b', 'unauthorized lane changed state');
    session.planStep({ id: 'step-keep', label: '继续目标步骤', atMs: 3210 });
    const ambiguous = session.handleInput({ source: 'voice', text: '不对，换成那个', atMs: 3300 });
    assert(ambiguous.accepted === true && ambiguous.kind === 'clarify' && ambiguous.reason === 'ambiguous_target', 'ambiguous correction not clarified');
    assert(typeof ambiguous.question === 'string' && ambiguous.question.length > 0, 'clarification question missing');
    assert(ambiguous.originalInstruction === '在桌面窗口填写表单', `original instruction lost: ${ambiguous.originalInstruction}`);
    assert(ambiguous.pendingStepsRetained === 1, `pending steps not retained: ${ambiguous.pendingStepsRetained}`);
    assert(ambiguous.requiresFullRestatement === false, 'clarification must not require full restatement');
    const pendingStep = session.getSummary().steps.find(step => step.id === 'step-keep');
    assert(pendingStep && pendingStep.status === 'pending', 'pending step dropped by clarification');
    const resolved = session.resolveClarification({ targetId: 'order-42', atMs: 3310 });
    assert(resolved.resolved === true && resolved.targetId === 'order-42' && resolved.requiresObservation === true, 'clarification resolution failed');
    session.observe({ atMs: 3320, snapshot: { targetId: 'order-42' } });
    const continued = session.dispatchStep({ stepId: 'step-keep', atMs: 3330 });
    assert(continued.dispatched === true, 'continuation after clarification failed');
    const summary = session.getSummary();
    const supersededIds = new Set(laneAmended.supersededSteps);
    const executedSuperseded = summary.actions.filter(action => supersededIds.has(action.stepId)).length;
    maxStat(stats, 'supersededStepsExecuted', executedSuperseded);
    assert(executedSuperseded === 0, 'superseded lane step executed');
    assert(summary.lane === 'lane-b' && summary.viewport === 'desktop', 'state changed unexpectedly');
    assert(summary.clarifications.length === 1 && summary.clarifications[0].resolved === true, 'clarification not recorded/resolved');
    return {
      lane: summary.lane,
      unauthorizedRejected: true,
      clarification: {
        reason: ambiguous.reason,
        question: ambiguous.question,
        originalInstruction: ambiguous.originalInstruction,
        pendingStepsRetained: ambiguous.pendingStepsRetained,
        requiresFullRestatement: ambiguous.requiresFullRestatement,
      },
      resolvedTargetId: resolved.targetId,
      continued: continued.dispatched,
    };
  });

  recorder.add('live04.input_router_amendment_classification', command, () => {
    const viewport = classifyLiveControlIntent('把桌面视口改成移动视口');
    assert(viewport.kind === 'amend' && viewport.scope === 'viewport' && viewport.value === 'mobile', 'viewport intent mismatch');
    const desktopViewport = classifyLiveControlIntent('把移动视口改成桌面视口');
    assert(desktopViewport.kind === 'amend' && desktopViewport.scope === 'viewport' && desktopViewport.value === 'desktop', 'reverse viewport intent mismatch');
    const switchedViewport = classifyLiveControlIntent('切换到桌面视口');
    assert(switchedViewport.kind === 'amend' && switchedViewport.scope === 'viewport' && switchedViewport.value === 'desktop', 'switch viewport intent mismatch');
    const lane = classifyLiveControlIntent('改到泳道 lane-b');
    assert(lane.kind === 'amend' && lane.scope === 'lane' && lane.value === 'lane-b', 'lane intent mismatch');
    const ambiguousLane = classifyLiveControlIntent('改到另一个泳道');
    assert(ambiguousLane.kind === 'clarify' && ambiguousLane.reason === 'ambiguous_lane', 'ambiguous lane intent mismatch');
    const ambiguous = classifyLiveControlIntent('不对，换成那个');
    assert(ambiguous.kind === 'clarify' && ambiguous.reason === 'ambiguous_target', 'ambiguous target intent mismatch');
    const goalAmend = classifyLiveControlIntent('不对，改到浏览器打开订单页');
    assert(goalAmend.kind === 'amend' && goalAmend.scope === 'goal' && goalAmend.value === '浏览器打开订单页', 'goal amendment mismatch');
    return {
      viewport: viewport.value,
      reverseViewport: desktopViewport.value,
      switchedViewport: switchedViewport.value,
      lane: lane.value,
      clarifyReasons: [ambiguousLane.reason, ambiguous.reason],
      goalAmend: goalAmend.value,
    };
  });

  recorder.add('live04.ordinary_goal_not_misclassified_as_viewport_amend', command, () => {
    const samples = [
      '帮我检查移动视口下的页面布局',
      '打开移动视口文档',
      '修复 desktop viewport 回归问题',
    ];
    for (const sample of samples) {
      const classified = classifyLiveControlIntent(sample);
      assert(classified.kind === 'goal', `ordinary goal misclassified: ${sample} -> ${classified.kind}`);
    }
    const session = newSession({ surface: 'desktop', viewport: 'desktop' });
    const started = session.handleInput({ source: 'text', text: samples[0], atMs: 5000 });
    assert(started.accepted === true, `ordinary goal failed to start task: ${started.reason || 'unknown'}`);
    session.planStep({ id: 'step-layout', label: '检查布局', atMs: 5010 });
    const supplemented = session.handleInput({ source: 'text', text: samples[1], atMs: 5020 });
    assert(supplemented.accepted === true, `ordinary follow-up failed: ${supplemented.reason || 'unknown'}`);
    const summary = session.getSummary();
    const pendingStep = summary.steps.find(step => step.id === 'step-layout');
    assert(summary.viewport === 'desktop', `viewport unexpectedly changed: ${summary.viewport}`);
    assert(pendingStep && pendingStep.status === 'pending', 'ordinary goal superseded pending step');
    return {
      ordinaryGoalsClassifiedAsGoal: samples.length,
      viewport: summary.viewport,
      pendingStepRetained: pendingStep.status === 'pending',
    };
  });
}

function collectLive05Cases(recorder, command, stats) {
  recorder.add('live05.partial_and_duplicate_segments_apply_once', command, () => {
    const assembler = createUtteranceAssembler({ silenceCommitMs: DEFAULT_SEGMENT_SILENCE_MS });
    const partial = assembler.ingestSegment({ segmentId: 's1', text: '打开', final: false, atMs: 0 });
    assert(partial.committed === false && partial.preview === '打开', 'partial segment committed prematurely');
    assert(assembler.getState().committed.length === 0, 'partial segment created a commit');
    const first = assembler.ingestSegment({ segmentId: 's1', text: '打开记事本', final: true, atMs: 1000 });
    assert(first.accepted === true && first.committed === false, 'partial/final same segmentId was rejected or committed before silence threshold');
    const dupId = assembler.ingestSegment({ segmentId: 's1', text: '打开记事本', final: true, atMs: 1010 });
    assert(dupId.accepted === false && dupId.duplicate === true && dupId.duplicateOf === 'segment_id', 'duplicate segment id not ignored');
    const dupContent = assembler.ingestSegment({ segmentId: 's2', text: '打开记事本', final: true, atMs: 1020 });
    assert(dupContent.accepted === false && dupContent.duplicate === true && dupContent.duplicateOf === 'pending_content', 'duplicate content not ignored');
    const shortPause = assembler.tick({ atMs: 1100 });
    assert(shortPause.committed === false && shortPause.reason === 'silence_threshold_not_met', 'short pause committed too early');
    const longPause = assembler.tick({ atMs: 1600 });
    assert(longPause.committed === true && longPause.text === '打开记事本' && longPause.appliedCount === 1, 'long pause commit failed');
    const duplicateCommit = assembler.flush({ atMs: 1700 });
    assert(duplicateCommit.committed === false && duplicateCommit.reason === 'nothing_pending', 'duplicate commit was not idempotent');
    const state = assembler.getState();
    assert(state.committed.length === 1 && state.committed[0].appliedCount === 1 && state.totalApplied === 1, 'duplicate segment applied more than once');
    stats.duplicateEffectiveAppliedCounts.push(state.totalApplied);
    return {
      preview: partial.preview,
      partialFinalSameSegmentId: true,
      committed: state.committed.length,
      appliedCount: state.committed[0].appliedCount,
      duplicateSegmentsIgnored: 2,
      shortPauseMs: shortPause.waitedMs,
      thresholdMs: DEFAULT_SEGMENT_SILENCE_MS,
    };
  });

  recorder.add('live05.mid_utterance_amendment_and_control_preempt', command, () => {
    const assembler = createUtteranceAssembler({ silenceCommitMs: DEFAULT_SEGMENT_SILENCE_MS });
    assembler.ingestSegment({ segmentId: 'a1', text: '打开记事本', final: true, atMs: 2000 });
    const amended = assembler.ingestSegment({ segmentId: 'a2', text: '不对，改到浏览器打开订单页', final: true, atMs: 2100 });
    assert(amended.accepted === true && amended.effectiveText === '浏览器打开订单页', 'goal amendment not recognized');
    assert(amended.supersededSegments.join(',') === '打开记事本', 'old pending segment not superseded');
    const committed = assembler.flush({ atMs: 2200 });
    assert(committed.committed === true && committed.text === '浏览器打开订单页' && committed.appliedCount === 1, 'amended commit failed');
    assert(committed.intent.kind === 'goal' && committed.intent.routeDomain === 'browser', 'amended intent route mismatch');
    assert(assembler.flush({ atMs: 2300 }).committed === false, 'amended commit repeated');
    assert(assembler.getState().superseded.length === 1, 'superseded segment count mismatch');
    stats.duplicateEffectiveAppliedCounts.push(committed.appliedCount);

    const stopAssembler = createUtteranceAssembler({ silenceCommitMs: DEFAULT_SEGMENT_SILENCE_MS });
    stopAssembler.ingestSegment({ segmentId: 'c1', text: '打开记事本', final: true, atMs: 3000 });
    const stop = stopAssembler.ingestSegment({ segmentId: 'c2', text: '停止', final: true, atMs: 3050 });
    assert(stop.committed === true && stop.immediate === true && stop.intent.kind === 'cancel', 'stop segment not committed immediately');
    assert(stop.supersededSegments.join(',') === '打开记事本', 'stop did not supersede pending segment');
    const duplicateStop = stopAssembler.ingestSegment({ segmentId: 'c3', text: '停止', final: true, atMs: 3060 });
    assert(duplicateStop.accepted === false && duplicateStop.duplicate === true && duplicateStop.duplicateOf === 'content' && duplicateStop.committed === false, 'duplicate control segment was not deduped');
    const stopState = stopAssembler.getState();
    assert(stopState.totalApplied === 1 && stopState.committed.length === 1, 'duplicate control segment applied more than once');
    assert(stopAssembler.flush({ atMs: 3100 }).committed === false, 'stop left pending segments');
    return {
      amendedText: committed.text,
      amendedRouteDomain: committed.intent.routeDomain,
      supersededSegments: amended.supersededSegments,
      appliedCount: committed.appliedCount,
      stopImmediate: stop.immediate,
      stopSuperseded: stop.supersededSegments,
      duplicateControlIgnored: duplicateStop.duplicateOf,
    };
  });

  recorder.add('live05.session_apply_utterance_idempotent', command, () => {
    const session = newSession();
    const first = session.applyUtterance({ source: 'voice', text: '打开订单页', utteranceId: 'u1', atMs: 4000 });
    assert(first.applied === true && first.appliedCount === 1, 'first utterance not applied');
    const sameId = session.applyUtterance({ source: 'voice', text: '打开订单页', utteranceId: 'u1', atMs: 4010 });
    assert(sameId.applied === false && sameId.duplicate === true && sameId.appliedCount === 1, 'duplicate utterance id applied twice');
    const sameContent = session.applyUtterance({ source: 'voice', text: '打开订单页', utteranceId: 'u2', atMs: 4020 });
    assert(sameContent.applied === false && sameContent.duplicate === true && sameContent.appliedCount === 1, 'duplicate content applied twice');
    const summary = session.getSummary();
    assert(summary.instructions.length === 1, `duplicate utterance created extra instruction: ${summary.instructions.length}`);
    assert(summary.counters.duplicateUtterancesIgnored === 2, 'duplicate counter mismatch');
    const extraActions = summary.instructions.length - 1;
    maxStat(stats, 'duplicateSubmissionsExtraActions', extraActions);
    assert(extraActions === 0, 'duplicate submissions produced extra actions');
    for (const record of summary.ledger) {
      assert(record.appliedCount === 1, `ledger appliedCount=${record.appliedCount}`);
      stats.duplicateEffectiveAppliedCounts.push(record.appliedCount);
    }
    return {
      appliedCount: first.appliedCount,
      duplicateSubmissionsIgnored: summary.counters.duplicateUtterancesIgnored,
      extraActions,
      ledgerEntries: summary.ledger.length,
    };
  });

  recorder.add('live05.assembler_committed_repeat_is_idempotent', command, () => {
    const assembler = createUtteranceAssembler({ silenceCommitMs: DEFAULT_SEGMENT_SILENCE_MS });
    const first = assembler.ingestSegment({ segmentId: 'r1', text: '保存文档', final: true, atMs: 5000 });
    assert(first.accepted === true, 'first segment rejected');
    const committed = assembler.tick({ atMs: 5600 });
    assert(committed.committed === true && committed.appliedCount === 1, 'commit failed');
    const repeatId = assembler.ingestSegment({ segmentId: 'r1', text: '保存文档', final: true, atMs: 5700 });
    assert(repeatId.accepted === false && repeatId.duplicate === true, 'repeated committed id accepted');
    const repeatContent = assembler.ingestSegment({ segmentId: 'r2', text: '保存文档', final: true, atMs: 5800 });
    assert(repeatContent.accepted === false && repeatContent.duplicate === true && repeatContent.duplicateOf === 'content', 'repeated committed content accepted');
    const state = assembler.getState();
    assert(state.committed.length === 1 && state.totalApplied === 1, 'committed repeat applied twice');
    stats.duplicateEffectiveAppliedCounts.push(state.totalApplied);
    return { committed: state.committed.length, totalApplied: state.totalApplied, duplicateOf: repeatContent.duplicateOf };
  });
}

export function runInvariantCases() {
  const command = 'node scripts/okr-live-control-baseline.mjs';
  const stats = createEmptyStats();
  const collectors = {
    'LIVE-01': recorder => collectLive01Cases(recorder, command, stats),
    'LIVE-02': recorder => collectLive02Cases(recorder, command, stats),
    'LIVE-03': recorder => collectLive03Cases(recorder, command, stats),
    'LIVE-04': recorder => collectLive04Cases(recorder, command, stats),
    'LIVE-05': recorder => collectLive05Cases(recorder, command, stats),
  };
  const invariants = LIVE_INVARIANTS.map(meta => {
    const recorder = new CaseRecorder();
    collectors[meta.liveId](recorder);
    return recorder.invariant(meta, command);
  });
  const redlines = evaluateRedlines(stats);
  const metrics = {
    syntheticClock: true,
    stopLatencyMs: stats.stopLatencyMs,
    cursorStateCoverage: stats.cursorStateCoverage,
    duplicateEffectiveAppliedCounts: stats.duplicateEffectiveAppliedCounts,
    newActionsAfterStopConfirmed: stats.newActionsAfterStopConfirmed,
    actionsAfterPauseConfirmed: stats.actionsAfterPauseConfirmed,
    supersededStepsExecuted: stats.supersededStepsExecuted,
    duplicateSubmissionsExtraActions: stats.duplicateSubmissionsExtraActions,
    resumeWithoutObservationDispatches: stats.resumeWithoutObservationDispatches,
    postCancelAutoResumeActions: stats.postCancelAutoResumeActions,
    redlines,
  };
  return { invariants, metrics, redlines };
}

function printHelp() {
  console.log([
    'AAP KR1.7 LIVE-01..05 离线确定性基线',
    '用法：node scripts/okr-live-control-baseline.mjs [--json] [--out <path>]',
    '  --json        输出 JSON 报告（默认行为）',
    '  --out <path>  将 JSON 报告写入文件（相对当前目录或绝对路径）',
    '  --help        显示本帮助',
  ].join('\n'));
}

async function main() {
  let args;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(String(error?.message || error));
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    printHelp();
    return;
  }
  const startedAt = new Date().toISOString();
  const totalStarted = performance.now();
  const policySelfTest = selfTestTestSummaryPolicy();
  const testResults = runOfflineTests();
  const { invariants, metrics, redlines } = runInvariantCases();
  const caseSummary = summarizeCaseResults(invariants);
  const testSummary = summarizeTestResults(testResults);
  const testFailures = testResults.filter(item => !item.ok);
  const ok = testSummary.totalFailedTests === 0 && caseSummary.failedCases === 0 && redlines.ok;
  const output = {
    schema: SCHEMA,
    taskId: 'AAP-OKR-LIVE-01',
    kr: 'KR1.7',
    title: 'Live voice/text continuous control offline deterministic baseline (LIVE-01..05)',
    liveIds: [...LIVE_IDS],
    startedAt,
    finishedAt: new Date().toISOString(),
    totalDurationMs: roundMs(performance.now() - totalStarted),
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      repoRoot: REPO_ROOT,
      syntheticClock: true,
      realMicrophone: false,
      realSpeechModel: false,
      realBrowserOrDesktop: false,
      realDesktopInputInjection: false,
      externalNetworkRequests: 0,
      modelRequests: 0,
      note: '所有 LIVE-01..05 场景均由进程内合成时钟/事件驱动真实仓库实现；未调用真实麦克风、语音模型、浏览器、桌面或网络。',
    },
    existingTests: testResults,
    testSummary: {
      command: `node --test --test-reporter=tap <${EXISTING_TEST_FILES.length} existing offline files>`,
      files: EXISTING_TEST_FILES.length,
      passedFiles: testResults.filter(item => item.ok).length,
      failedFiles: testFailures.length,
      tests: testSummary.tests,
      passed: testSummary.passedTests,
      failed: testSummary.failedTests,
      skipped: testSummary.skippedTests,
      todo: testSummary.todoTests,
      cancelled: testSummary.cancelledTests,
      escaped: testSummary.escapedTests,
      totalFailed: testSummary.totalFailedTests,
      policy: 'skipped/todo/cancelled are counted as escaped and added to totalFailed; any non-zero escape fails the baseline',
      policySelfTest,
      failedFilesDetail: testFailures.map(item => ({ file: item.file, exitCode: item.exitCode, outputTail: item.outputTail || [] })),
    },
    invariants,
    metrics,
    redlines,
    gaps: [...GAPS],
    summary: {
      ok,
      invariants: invariants.length,
      cases: caseSummary.cases,
      passedCases: caseSummary.passedCases,
      failedCases: caseSummary.failedCases,
      passRate: caseSummary.passRate,
      testFiles: testResults.length,
      tests: testSummary.tests,
      passedTests: testSummary.passedTests,
      failedTests: testSummary.failedTests,
      skippedTests: testSummary.skippedTests,
      todoTests: testSummary.todoTests,
      cancelledTests: testSummary.cancelledTests,
      escapedTests: testSummary.escapedTests,
      totalFailedTests: testSummary.totalFailedTests,
      failedCasesDetail: caseSummary.failedCasesDetail,
    },
  };
  validateBaselineReport(output, { requireOk: false });
  const serialized = `${JSON.stringify(output, null, 2)}\n`;
  process.stdout.write(serialized);
  if (args.outPath) {
    const outFile = path.resolve(process.cwd(), args.outPath);
    await mkdir(path.dirname(outFile), { recursive: true });
    await writeFile(outFile, serialized, 'utf8');
  }
  if (!ok) {
    for (const item of testFailures) {
      process.stderr.write(`TEST_FAILED ${item.file} exit=${item.exitCode}\n${(item.outputTail || []).join('\n')}\n`);
    }
    for (const item of caseSummary.failedCasesDetail) {
      process.stderr.write(`CASE_FAILED ${item.invariant}/${item.id}: ${item.error || 'failed'}\n`);
    }
    for (const violation of redlines.violations) {
      process.stderr.write(`REDLINE ${violation.field}: ${violation.reason}\n`);
    }
    process.exitCode = 1;
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch(error => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exitCode = 1;
  });
}
