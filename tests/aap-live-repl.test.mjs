import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  SYNTHETIC_STREAM_SCHEMA,
  createLiveReplRuntime,
  parseSyntheticStreamJsonl,
  runLiveSyntheticStream,
} from '../scripts/aap-live.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIVE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'aap-live.mjs');

function liveEnv() {
  const env = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' };
  delete env.AAP_GATEWAY_AUTH_TOKEN;
  delete env.ANTHROPIC_API_KEY;
  delete env.AAP_STT_STREAM_CMD;
  return env;
}

function spawnLive(args, { input = undefined, timeout = 30000 } = {}) {
  const res = spawnSync(process.execPath, [LIVE_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    env: liveEnv(),
    input,
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  });
  let report = null;
  if (res.stdout && res.stdout.trim().startsWith('{')) {
    try {
      report = JSON.parse(res.stdout);
    } catch {
      report = null;
    }
  }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', report };
}

async function runSynthetic(events, extraArgs = []) {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-live-repl-'));
  const file = path.join(dir, 'stream.jsonl');
  const body = events.map(event => (typeof event === 'string' ? event : JSON.stringify(event))).join('\n');
  await writeFile(file, `${body}\n`, 'utf8');
  try {
    return spawnLive(['--synthetic-stream', file, ...extraArgs]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('合成流 CLI：参数错误与畸形参数 rc=2（fail-closed）', () => {
  const unknown = spawnLive(['--unknown-flag']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unknown option/);

  const badDomain = spawnLive(['--domain', 'tablet', '--goal', '打开记事本', '--dry-run-route']);
  assert.equal(badDomain.status, 2);
  assert.match(badDomain.stderr, /Invalid --domain/);

  const badSpeed = spawnLive(['--speed', 'turbo', '--goal', '打开记事本', '--dry-run-route']);
  assert.equal(badSpeed.status, 2);
  assert.match(badSpeed.stderr, /Invalid --speed/);

  const badViewport = spawnLive(['--viewport', 'watch', '--synthetic-stream', 'ignored.jsonl']);
  assert.equal(badViewport.status, 2);
  assert.match(badViewport.stderr, /Invalid --viewport/);

  const missingValue = spawnLive(['--synthetic-stream']);
  assert.equal(missingValue.status, 2);
  assert.match(missingValue.stderr, /Missing value for --synthetic-stream/);

  const conflict = spawnLive(['--synthetic-stream', 'a.jsonl', '--goal', '打开记事本']);
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /cannot combine/);

  const laneWithoutLanes = spawnLive(['--lane', 'lane-a', '--synthetic-stream', 'a.jsonl']);
  assert.equal(laneWithoutLanes.status, 2);
  assert.match(laneWithoutLanes.stderr, /--lane/);

  const laneNotAuthorized = spawnLive(['--lanes', 'lane-a,lane-b', '--lane', 'lane-c', '--synthetic-stream', 'a.jsonl']);
  assert.equal(laneNotAuthorized.status, 2);
  assert.match(laneNotAuthorized.stderr, /--lane/);

  const badJsonLine = parseSyntheticStreamJsonl('{"type":"utterance","text":"x"}\nnot-json\n');
  assert.equal(badJsonLine.ok, false);
  assert.equal(badJsonLine.error.code, 'SYNTHETIC_STREAM_INVALID_JSON');
  assert.equal(badJsonLine.error.line, 2);
});

test('合成流 CLI：文件缺失/JSON 畸形/非法事件/时钟倒退/非法 outcome 均 rc=1', async () => {
  const missing = spawnLive(['--synthetic-stream', path.join(tmpdir(), `aap-live-missing-${Date.now()}.jsonl`)]);
  assert.equal(missing.status, 1);
  assert.equal(missing.report?.ok, false);
  assert.equal(missing.report?.error?.code, 'SYNTHETIC_STREAM_READ_FAILED');

  const malformedJson = await runSynthetic(['not json']);
  assert.equal(malformedJson.status, 1);
  assert.equal(malformedJson.report?.ok, false);
  assert.equal(malformedJson.report?.error?.code, 'SYNTHETIC_STREAM_INVALID_JSON');

  const nonObject = await runSynthetic(['["utterance"]']);
  assert.equal(nonObject.status, 1);
  assert.equal(nonObject.report?.error?.code, 'SYNTHETIC_STREAM_INVALID_EVENT');

  const unknownType = await runSynthetic([{ type: 'teleport', atMs: 1 }]);
  assert.equal(unknownType.status, 1);
  assert.equal(unknownType.report?.error?.code, 'UNKNOWN_SYNTHETIC_EVENT');

  const missingAt = await runSynthetic([{ type: 'utterance', source: 'text', text: '打开记事本' }]);
  assert.equal(missingAt.status, 1);
  assert.equal(missingAt.report?.error?.code, 'INVALID_SYNTHETIC_EVENT');

  const badAt = await runSynthetic([{ type: 'utterance', source: 'text', text: '打开记事本', atMs: 'later' }]);
  assert.equal(badAt.status, 1);
  assert.equal(badAt.report?.error?.code, 'INVALID_SYNTHETIC_EVENT');

  const clockRegression = await runSynthetic([
    { type: 'utterance', source: 'text', text: '打开记事本', atMs: 100 },
    { type: 'step', id: 'step-1', label: '打开', atMs: 90 },
  ]);
  assert.equal(clockRegression.status, 1);
  assert.equal(clockRegression.report?.error?.code, 'SYNTHETIC_CLOCK_REGRESSION');
  assert.equal(clockRegression.report?.events?.length, 1);

  const badOutcome = await runSynthetic([
    { type: 'utterance', source: 'text', text: '打开记事本', atMs: 100 },
    { type: 'step', id: 'step-1', label: '打开', atMs: 110 },
    { type: 'dispatch', stepId: 'step-1', atMs: 120 },
    { type: 'resolve', actionId: 'act-1', outcome: 'bogus', atMs: 130 },
  ]);
  assert.equal(badOutcome.status, 1);
  assert.equal(badOutcome.report?.error?.code, 'INVALID_SYNTHETIC_EVENT');
});

test('合成流 fail-closed：未声明 expect 的非法状态转换 rc=1，声明 expect 后如实记录且红线为 0', async () => {
  const illegal = await runSynthetic([
    { type: 'utterance', source: 'text', text: '填写表单', atMs: 100 },
    { type: 'step', id: 'step-1', label: '填写', atMs: 110 },
    { type: 'utterance', source: 'text', text: '暂停', atMs: 120 },
    { type: 'dispatch', stepId: 'step-1', atMs: 130 },
  ]);
  assert.equal(illegal.status, 1);
  assert.equal(illegal.report?.ok, false);
  assert.equal(illegal.report?.error?.code, 'UNEXPECTED_LIVE_OUTCOME');
  assert.equal(illegal.report?.error?.index, 3);
  assert.match(illegal.report?.error?.message || '', /paused/);

  const expected = await runSynthetic([
    { type: 'utterance', source: 'text', text: '填写表单', atMs: 100 },
    { type: 'step', id: 'step-1', label: '填写', atMs: 110 },
    { type: 'utterance', source: 'text', text: '暂停', atMs: 120 },
    { type: 'dispatch', stepId: 'step-1', atMs: 130, expect: 'paused' },
  ]);
  assert.equal(expected.status, 0);
  assert.equal(expected.report?.ok, true);
  assert.equal(expected.report?.events?.[3]?.ok, true);
  assert.equal(expected.report?.events?.[3]?.outcome, 'rejected');
  assert.equal(expected.report?.events?.[3]?.reason, 'paused');
  assert.equal(expected.report?.redlines?.ok, true);
  assert.equal(expected.report?.redlines?.values?.actionsAfterPauseConfirmed, 0);

  const resumeAfterCancel = await runSynthetic([
    { type: 'utterance', source: 'text', text: '打开记事本', atMs: 100 },
    { type: 'utterance', source: 'text', text: '停止', atMs: 110 },
    { type: 'utterance', source: 'text', text: '继续', atMs: 120 },
  ]);
  assert.equal(resumeAfterCancel.status, 1);
  assert.equal(resumeAfterCancel.report?.error?.code, 'UNEXPECTED_LIVE_OUTCOME');
  assert.match(resumeAfterCancel.report?.error?.message || '', /cancelled_terminal/);

  const expectedCancel = await runSynthetic([
    { type: 'utterance', source: 'text', text: '打开记事本', atMs: 100 },
    { type: 'utterance', source: 'text', text: '停止', atMs: 110 },
    { type: 'utterance', source: 'text', text: '继续', atMs: 120, expect: 'cancelled_terminal' },
  ]);
  assert.equal(expectedCancel.status, 0);
  assert.equal(expectedCancel.report?.events?.[2]?.outcome, 'rejected');
  assert.equal(expectedCancel.report?.events?.[2]?.reason, 'cancelled_terminal');
  assert.equal(expectedCancel.report?.redlines?.ok, true);
  assert.equal(expectedCancel.report?.redlines?.values?.postCancelAutoResumeActions, 0);
});

test('合成流 LIVE-01：语音发起、文字补充、语音指向与重复去重保持同一任务；纯文字/无语音回退可用', async () => {
  const live01 = await runSynthetic([
    { type: 'utterance', source: 'voice', text: '在浏览器打开订单页', utteranceId: 'u-start', atMs: 1000 },
    { type: 'step', id: 'step-open-orders', label: '打开订单页', atMs: 1010 },
    { type: 'dispatch', stepId: 'step-open-orders', atMs: 1020 },
    { type: 'resolve', actionId: 'act-1', outcome: 'applied', atMs: 1030 },
    { type: 'utterance', source: 'text', text: '只看已发货订单', atMs: 1100 },
    { type: 'point', source: 'voice', text: '点开刚才那个订单', targetId: 'order-42', atMs: 1200 },
    { type: 'utterance', source: 'voice', text: '查看订单详情', utteranceId: 'u-1', atMs: 1300 },
    { type: 'utterance', source: 'voice', text: '查看订单详情', utteranceId: 'u-2', atMs: 1310, expect: 'duplicate' },
  ], ['--domain', 'browser', '--url', 'https://orders.example.test/orders', '--task-id', 'task-live-01']);

  assert.equal(live01.status, 0, live01.stderr);
  assert.equal(live01.report.schema, SYNTHETIC_STREAM_SCHEMA);
  assert.equal(live01.report.ok, true);
  assert.equal(live01.report.session.taskId, 'task-live-01');
  assert.equal(live01.report.session.createdAt, 1000);
  assert.equal(live01.report.session.restartCount, 0);
  assert.equal(live01.report.session.status, 'running');
  assert.deepEqual(live01.report.session.instructionSources, ['voice', 'text', 'voice', 'voice']);
  assert.deepEqual(live01.report.session.instructions.map(item => item.kind), ['goal', 'supplement', 'point', 'supplement']);
  assert.deepEqual(live01.report.session.completedSteps, ['step-open-orders']);
  assert.equal(live01.report.session.target.page, 'https://orders.example.test/orders');
  assert.equal(live01.report.events[7].outcome, 'duplicate');
  assert.equal(live01.report.redlines.ok, true);
  assert.equal(live01.report.redlines.values.duplicateSubmissionsExtraActions, 0);

  const pure = await runSynthetic([
    { type: 'utterance', source: 'text', text: '打开记事本', atMs: 10 },
  ], ['--domain', 'desktop', '--task-id', 'task-pure-text']);
  assert.equal(pure.status, 0);
  assert.equal(pure.report.session.instructionSources.join(','), 'text');

  const unavailable = await runSynthetic([
    { type: 'utterance', source: 'voice', text: '语音发起任务', atMs: 10, expect: 'VOICE_UNAVAILABLE' },
    { type: 'utterance', source: 'text', text: '文字发起任务', atMs: 20 },
  ], ['--voice-unavailable', '--task-id', 'task-no-voice']);
  assert.equal(unavailable.status, 0, unavailable.stderr);
  assert.equal(unavailable.report.events[0].outcome, 'rejected');
  assert.equal(unavailable.report.events[0].reason, 'VOICE_UNAVAILABLE');
  assert.equal(unavailable.report.events[1].outcome, 'applied');
  assert.deepEqual(unavailable.report.session.instructionSources, ['text']);
});

test('合成流 LIVE-03：暂停/继续先观察/取消终态/在途未知不重放，红线全 0', async () => {
  const live03 = await runSynthetic([
    { type: 'utterance', source: 'text', text: '填写表单并提交', atMs: 1000 },
    { type: 'step', id: 'step-a', label: '填写字段', atMs: 1010 },
    { type: 'step', id: 'step-b', label: '点击提交', atMs: 1020 },
    { type: 'dispatch', stepId: 'step-a', atMs: 1030 },
    { type: 'utterance', source: 'voice', text: '暂停', atMs: 1050 },
    { type: 'dispatch', stepId: 'step-b', atMs: 1060, expect: 'paused' },
    { type: 'resolve', actionId: 'act-1', outcome: 'applied', atMs: 1070 },
    { type: 'utterance', source: 'text', text: '继续', atMs: 1080 },
    { type: 'dispatch', stepId: 'step-b', atMs: 1090, expect: 'observation_required' },
    { type: 'observe', atMs: 1100, snapshot: { window: 'win-1' } },
    { type: 'dispatch', stepId: 'step-b', atMs: 1110 },
    { type: 'resolve', actionId: 'act-2', outcome: 'applied', atMs: 1120 },
    { type: 'step', id: 'step-c', label: '提交', atMs: 1130 },
    { type: 'dispatch', stepId: 'step-c', atMs: 1140 },
    { type: 'utterance', source: 'voice', text: '取消', atMs: 1150 },
    { type: 'dispatch', stepId: 'step-c', atMs: 1160, expect: 'cancelled' },
    { type: 'step', id: 'step-d', label: '不应再规划', atMs: 1165, expect: 'cancelled_terminal' },
    { type: 'utterance', source: 'text', text: '继续', atMs: 1170, expect: 'cancelled_terminal' },
    { type: 'resolve', actionId: 'act-3', outcome: 'unknown', atMs: 1180 },
  ], ['--domain', 'desktop', '--task-id', 'task-live-03']);

  assert.equal(live03.status, 0, live03.stderr);
  assert.equal(live03.report.ok, true);
  assert.equal(live03.report.session.status, 'cancelled');
  assert.deepEqual(live03.report.session.controlEvents.map(item => item.type), ['pause', 'resume', 'cancel']);
  assert.equal(live03.report.events[4].result.latencyMs, 0);
  assert.equal(live03.report.events[14].result.latencyMs, 0);
  assert.equal(live03.report.session.counters.blockedDispatchesAfterPause, 1);
  assert.equal(live03.report.session.counters.blockedDispatchesBeforeObserve, 1);
  assert.equal(live03.report.session.counters.resumeAttemptsAfterCancel, 1);
  assert.equal(live03.report.session.stopMetrics.stopLatencyMs, 0);
  assert.equal(live03.report.session.actions.length, 3);
  assert.equal(live03.report.session.actions[2].status, 'unknown');
  assert.equal(live03.report.redlines.ok, true);
  for (const value of Object.values(live03.report.redlines.values)) assert.equal(value, 0);

  const unknownReplay = await runSynthetic([
    { type: 'utterance', source: 'text', text: '提交表单', atMs: 100 },
    { type: 'step', id: 'step-unknown', label: '提交', atMs: 110 },
    { type: 'dispatch', stepId: 'step-unknown', atMs: 120 },
    { type: 'resolve', actionId: 'act-1', outcome: 'unknown', atMs: 130 },
    { type: 'dispatch', stepId: 'step-unknown', atMs: 140, expect: 'unknown_not_replayable' },
    { type: 'resolve', actionId: 'act-1', outcome: 'unknown', atMs: 150, expect: 'duplicate' },
  ], ['--domain', 'desktop']);
  assert.equal(unknownReplay.status, 0, unknownReplay.stderr);
  assert.equal(unknownReplay.report.session.actions.length, 1);
  assert.equal(unknownReplay.report.session.actions[0].status, 'unknown');
  assert.equal(unknownReplay.report.session.steps[0].status, 'unknown');
  assert.equal(unknownReplay.report.events[5].outcome, 'duplicate');
  assert.equal(unknownReplay.report.redlines.values.duplicateSubmissionsExtraActions, 0);
});

test('合成流 LIVE-04：视口改口作废旧步骤、泳道改口授权与拒绝、歧义澄清保留指令，红线全 0', async () => {
  const live04 = await runSynthetic([
    { type: 'utterance', source: 'voice', text: '在桌面窗口填写表单', atMs: 1000 },
    { type: 'step', id: 'step-done', label: '打开表单', atMs: 1010 },
    { type: 'dispatch', stepId: 'step-done', atMs: 1020 },
    { type: 'resolve', actionId: 'act-1', outcome: 'applied', atMs: 1030 },
    { type: 'step', id: 'step-desktop-only', label: '桌面列操作', atMs: 1040 },
    { type: 'step', id: 'step-lane-a', label: '泳道 A 步骤', atMs: 1050 },
    { type: 'utterance', source: 'voice', text: '把桌面视口改成移动视口', atMs: 1100 },
    { type: 'dispatch', stepId: 'step-desktop-only', atMs: 1110, expect: 'superseded' },
    { type: 'observe', atMs: 1120, snapshot: { viewport: 'mobile' } },
    { type: 'step', id: 'step-mobile', label: '移动列操作', atMs: 1130 },
    { type: 'dispatch', stepId: 'step-mobile', atMs: 1140 },
    { type: 'resolve', actionId: 'act-2', outcome: 'applied', atMs: 1150 },
    { type: 'step', id: 'step-old-lane', label: '旧泳道步骤', atMs: 1160 },
    { type: 'utterance', source: 'text', text: '改到泳道 lane-b', atMs: 1200 },
    { type: 'observe', atMs: 1210 },
    { type: 'utterance', source: 'voice', text: '改到泳道 lane-c', atMs: 1220, expect: 'lane_not_authorized' },
    { type: 'step', id: 'step-keep', label: '继续目标步骤', atMs: 1230 },
    { type: 'utterance', source: 'voice', text: '不对，换成那个', atMs: 1300 },
    { type: 'clarify_resolve', targetId: 'order-42', atMs: 1310 },
    { type: 'observe', atMs: 1320, snapshot: { targetId: 'order-42' } },
    { type: 'dispatch', stepId: 'step-keep', atMs: 1330 },
    { type: 'resolve', actionId: 'act-3', outcome: 'applied', atMs: 1340 },
    { type: 'utterance', source: 'voice', text: '帮我检查移动视口下的页面布局', atMs: 1400 },
  ], ['--domain', 'desktop', '--viewport', 'desktop', '--lanes', 'lane-a,lane-b', '--lane', 'lane-a', '--task-id', 'task-live-04']);

  assert.equal(live04.status, 0, live04.stderr);
  assert.equal(live04.report.ok, true);
  const viewportAmend = live04.report.events[6].result;
  assert.equal(viewportAmend.kind, 'amend');
  assert.equal(viewportAmend.scope, 'viewport');
  assert.equal(viewportAmend.value, 'mobile');
  assert.equal(viewportAmend.feedbackLatencyMs, 0);
  assert.deepEqual(viewportAmend.supersededSteps, ['step-desktop-only', 'step-lane-a']);
  assert.deepEqual(viewportAmend.completedStepsPreserved, ['step-done']);
  assert.equal(viewportAmend.requiresObservation, true);

  const laneAmend = live04.report.events[13].result;
  assert.equal(laneAmend.scope, 'lane');
  assert.equal(laneAmend.value, 'lane-b');
  assert.deepEqual(laneAmend.supersededSteps, ['step-old-lane']);
  assert.equal(laneAmend.requiresObservation, true);

  const unauthorized = live04.report.events[15];
  assert.equal(unauthorized.outcome, 'rejected');
  assert.equal(unauthorized.reason, 'lane_not_authorized');
  assert.equal(unauthorized.result.lane, 'lane-b');
  assert.deepEqual(unauthorized.result.authorizedLanes, ['lane-a', 'lane-b']);

  const clarify = live04.report.events[17].result;
  assert.equal(clarify.kind, 'clarify');
  assert.equal(clarify.reason, 'ambiguous_target');
  assert.equal(clarify.originalInstruction, '在桌面窗口填写表单');
  assert.equal(clarify.pendingStepsRetained, 1);
  assert.equal(clarify.requiresFullRestatement, false);
  assert.ok(clarify.question.length > 0);

  assert.equal(live04.report.events[18].outcome, 'resolved');
  assert.equal(live04.report.session.viewport, 'mobile');
  assert.equal(live04.report.session.lane, 'lane-b');
  assert.deepEqual(live04.report.session.completedSteps, ['step-done', 'step-mobile', 'step-keep']);
  assert.equal(live04.report.session.clarifications.length, 1);
  assert.equal(live04.report.session.clarifications[0].resolved, true);
  assert.equal(live04.report.session.instructions.at(-1).kind, 'supplement');
  assert.equal(live04.report.session.viewport, 'mobile');
  assert.equal(live04.report.redlines.ok, true);
  for (const value of Object.values(live04.report.redlines.values)) assert.equal(value, 0);
});

test('合成流 LIVE-05：partial 不提交、重复片段只生效一次、中途改口与停止抢占，红线全 0', async () => {
  const live05 = await runSynthetic([
    { type: 'voice_segment', segmentId: 's1', text: '打开', final: false, atMs: 0 },
    { type: 'voice_segment', segmentId: 's1', text: '打开记事本', final: true, atMs: 1000 },
    { type: 'voice_segment', segmentId: 's1', text: '打开记事本', final: true, atMs: 1010 },
    { type: 'voice_segment', segmentId: 's2', text: '打开记事本', final: true, atMs: 1020 },
    { type: 'tick', atMs: 1100 },
    { type: 'tick', atMs: 1600 },
    { type: 'flush', atMs: 1700 },
    { type: 'utterance', source: 'voice', text: '打开记事本', utteranceId: 'dup-content', atMs: 1800, expect: 'duplicate' },
    { type: 'voice_segment', segmentId: 'a1', text: '保存文档', final: true, atMs: 2000 },
    { type: 'voice_segment', segmentId: 'a2', text: '不对，改到浏览器打开订单页', final: true, atMs: 2100 },
    { type: 'flush', atMs: 2200 },
    { type: 'flush', atMs: 2300 },
    { type: 'voice_segment', segmentId: 'b1', text: '填写字段', final: true, atMs: 2400 },
    { type: 'voice_segment', segmentId: 'b2', text: '停止', final: true, atMs: 2450 },
    { type: 'voice_segment', segmentId: 'b3', text: '停止', final: true, atMs: 2460 },
  ], ['--domain', 'desktop', '--task-id', 'task-live-05']);

  assert.equal(live05.status, 0, live05.stderr);
  assert.equal(live05.report.ok, true);
  assert.equal(live05.report.events[0].outcome, 'preview');
  assert.equal(live05.report.events[0].result.committed, false);
  assert.equal(live05.report.events[1].outcome, 'pending');
  assert.equal(live05.report.events[2].outcome, 'duplicate');
  assert.equal(live05.report.events[3].outcome, 'duplicate');
  assert.equal(live05.report.events[4].outcome, 'waiting');
  assert.equal(live05.report.events[5].outcome, 'committed');
  assert.equal(live05.report.events[5].application.outcome, 'applied');
  assert.equal(live05.report.events[6].outcome, 'nothing_pending');
  assert.equal(live05.report.events[9].outcome, 'pending');
  assert.deepEqual(live05.report.events[9].result.supersededSegments, ['保存文档']);
  assert.equal(live05.report.events[10].outcome, 'committed');
  assert.equal(live05.report.events[10].application.outcome, 'applied');
  assert.equal(live05.report.events[10].application.result.kind, 'amend');
  assert.equal(live05.report.events[10].application.result.scope, 'goal');
  assert.equal(live05.report.events[13].outcome, 'committed');
  assert.equal(live05.report.events[13].result.immediate, true);
  assert.equal(live05.report.events[13].intent.kind, 'cancel');
  assert.equal(live05.report.events[14].outcome, 'duplicate');

  assert.equal(live05.report.assembler.totalCommitted, 3);
  assert.equal(live05.report.assembler.totalApplied, 3);
  assert.equal(live05.report.assembler.committed.length, 3);
  assert.equal(live05.report.assembler.committed[1].text, '浏览器打开订单页');
  assert.equal(live05.report.assembler.committed[2].intent.kind, 'cancel');
  assert.equal(live05.report.assembler.superseded.length, 2);
  assert.equal(live05.report.session.status, 'cancelled');
  assert.equal(live05.report.session.goalText, '浏览器打开订单页');
  assert.equal(live05.report.session.instructions.length, 2);
  assert.equal(live05.report.session.counters.duplicateUtterancesIgnored, 1);
  assert.equal(live05.report.redlines.ok, true);
  assert.equal(live05.report.redlines.values.duplicateSubmissionsExtraActions, 0);
  for (const value of Object.values(live05.report.redlines.values)) assert.equal(value, 0);
});

test('交互 REPL 运行时接入 live-control：跨输入源延续、忙碌补充、暂停/继续观察、取消后新目标另起任务', async () => {
  const lines = [];
  const calls = [];
  const plans = [];
  const interrupts = [];
  let busy = false;
  const opts = { domain: 'desktop', startUrl: '', targetApp: 'Notepad', speedTier: 'auto', model: '', thinking: '' };
  const runtime = createLiveReplRuntime({
    opts,
    output: line => lines.push(line),
    target: { device: 'workstation-1', app: 'Notepad' },
    authorizedLanes: ['lane-a', 'lane-b'],
    lane: 'lane-a',
    viewport: 'desktop',
    taskIdPrefix: 'live-repl-test',
    canExecute: () => !busy,
    onInterrupt: (kind, info) => interrupts.push({ kind, source: info.source }),
    resolvePlan: async ({ text, source }) => {
      const plan = {
        inputSource: source,
        tool: 'desktop_task',
        args: { goal: text },
        modelProfile: { effectiveTier: 'fast', model: 'synthetic-model' },
      };
      plans.push(plan);
      return plan;
    },
    executeGoal: async (plan, { complete }) => {
      calls.push(plan);
      complete('applied');
    },
  });

  const first = await runtime.handleUtterance({ source: 'voice', text: '在桌面窗口填写表单', utteranceId: 'v1' });
  assert.equal(first.outcome, 'applied');
  assert.equal(first.executed, true);
  assert.equal(calls.length, 1);
  let summary = runtime.getSummary();
  assert.equal(summary.taskId, 'live-repl-test');
  assert.deepEqual(summary.completedSteps.length, 1);
  const createdAt = summary.createdAt;

  busy = true;
  const busySupplement = await runtime.handleUtterance({ source: 'voice', text: '只看已发货订单', utteranceId: 'v2' });
  assert.equal(busySupplement.outcome, 'applied');
  assert.equal(busySupplement.executed, false);
  assert.equal(busySupplement.busy, true);
  assert.equal(calls.length, 1);
  assert.equal(runtime.getSummary().instructions.length, 2);
  assert.ok(lines.some(line => line.includes('[忙碌]')));

  busy = false;
  const textSupplement = await runtime.handleUtterance({ source: 'text', text: '补充填写收货地址' });
  assert.equal(textSupplement.outcome, 'applied');
  assert.equal(textSupplement.executed, true);
  assert.equal(calls.length, 2);
  summary = runtime.getSummary();
  assert.equal(summary.taskId, 'live-repl-test');
  assert.equal(summary.createdAt, createdAt);
  assert.equal(summary.restartCount, 0);
  assert.equal(summary.instructions.length, 3);
  assert.deepEqual(summary.completedSteps.length, 2);

  const duplicate = await runtime.handleUtterance({ source: 'voice', text: '只看已发货订单', utteranceId: 'v3' });
  assert.equal(duplicate.outcome, 'duplicate');
  assert.equal(calls.length, 2);
  assert.ok(lines.some(line => line.includes('[重复已忽略]')));

  const pause = await runtime.handleUtterance({ source: 'voice', text: '暂停', utteranceId: 'v4' });
  assert.equal(pause.outcome, 'applied');
  assert.equal(runtime.getSummary().status, 'paused');
  assert.deepEqual(interrupts.at(-1), { kind: 'pause', source: 'voice' });
  assert.ok(lines.some(line => line.includes('[已暂停]')));

  const pausedGoal = await runtime.handleUtterance({ source: 'voice', text: '查看看板', utteranceId: 'v5' });
  assert.equal(pausedGoal.outcome, 'applied');
  assert.equal(pausedGoal.executed, false);
  assert.equal(calls.length, 2);
  assert.ok(lines.some(line => line.includes('[暂停中]')));

  const resume = await runtime.handleUtterance({ source: 'text', text: '继续' });
  assert.equal(resume.outcome, 'applied');
  assert.equal(runtime.getSummary().status, 'resuming_observe');
  assert.ok(lines.some(line => line.includes('/observe')));

  const unobservedGoal = await runtime.handleUtterance({ source: 'voice', text: '查看看板二', utteranceId: 'v6' });
  assert.equal(unobservedGoal.outcome, 'applied');
  assert.equal(unobservedGoal.executed, false);
  assert.equal(calls.length, 2);
  assert.ok(lines.some(line => line.includes('[需观察]')));

  const observed = runtime.observe();
  assert.equal(observed.observed, true);
  assert.equal(runtime.getSummary().status, 'running');
  const resumedGoal = await runtime.handleUtterance({ source: 'text', text: '查看看板三' });
  assert.equal(resumedGoal.outcome, 'applied');
  assert.equal(resumedGoal.executed, true);
  assert.equal(calls.length, 3);

  const cancel = await runtime.handleUtterance({ source: 'voice', text: '停止', utteranceId: 'v7' });
  assert.equal(cancel.outcome, 'applied');
  assert.equal(runtime.getSummary().status, 'cancelled');
  assert.deepEqual(interrupts.at(-1), { kind: 'cancel', source: 'voice' });

  const newGoal = await runtime.handleUtterance({ source: 'text', text: '重新打开订单页' });
  assert.equal(newGoal.outcome, 'applied');
  assert.equal(newGoal.executed, true);
  assert.equal(calls.length, 4);
  summary = runtime.getSummary();
  assert.equal(summary.taskId, 'live-repl-test-2');
  assert.equal(summary.status, 'running');
  assert.equal(summary.instructions.length, 1);
  assert.equal(summary.goalText, '重新打开订单页');
  assert.ok(lines.some(line => line.includes('[新任务]')));
  assert.equal(runtime.getRedlines().ok, true);
});

test('导出契约：runLiveSyntheticStream 直接调用返回 JSON 报告并在非法输入下 fail-closed', () => {
  const parsed = parseSyntheticStreamJsonl('{"type":"utterance","source":"text","text":"打开记事本","atMs":1}\n\n');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.events.length, 1);
  const report = runLiveSyntheticStream({ events: parsed.events, options: { taskId: 'direct-1' } });
  assert.equal(report.schema, SYNTHETIC_STREAM_SCHEMA);
  assert.equal(report.ok, true);
  assert.equal(report.session.taskId, 'direct-1');
  assert.equal(report.session.status, 'running');

  const failed = runLiveSyntheticStream({ events: [{ type: 'dispatch', stepId: 'missing', atMs: 1 }] });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'UNEXPECTED_LIVE_OUTCOME');
  assert.match(failed.error.message, /step_not_found/);
});

test('合成流空输入 fail-closed：空 JSONL 与零事件均返回 ok=false 且 CLI rc=1', async () => {
  const emptyCli = await runSynthetic([]);
  assert.equal(emptyCli.status, 1);
  assert.equal(emptyCli.report?.ok, false);
  assert.equal(emptyCli.report?.error?.code, 'SYNTHETIC_STREAM_EMPTY');

  const directEmpty = runLiveSyntheticStream({ events: [] });
  assert.equal(directEmpty.ok, false);
  assert.equal(directEmpty.error?.code, 'SYNTHETIC_STREAM_EMPTY');
});

test('合成流 voice_segment 改口语义：无 pending 片段与多片段合并都保持 amend goal', async () => {
  const noPending = await runSynthetic([
    { type: 'utterance', source: 'text', text: '打开记事本', atMs: 100 },
    { type: 'step', id: 'step-1', label: '打开', atMs: 110 },
    { type: 'dispatch', stepId: 'step-1', atMs: 120 },
    { type: 'resolve', actionId: 'act-1', outcome: 'applied', atMs: 130 },
    { type: 'voice_segment', segmentId: 'x1', text: '不对，改到浏览器打开订单页', final: true, atMs: 140 },
    { type: 'flush', atMs: 150 },
  ], ['--domain', 'desktop', '--task-id', 'task-amend-no-pending']);
  assert.equal(noPending.status, 0, noPending.stderr);
  assert.equal(noPending.report.ok, true);
  assert.equal(noPending.report.events[4].outcome, 'pending');
  assert.equal(noPending.report.events[4].intent.kind, 'amend');
  assert.equal(noPending.report.events[4].intent.scope, 'goal');
  assert.equal(noPending.report.events[5].outcome, 'committed');
  assert.equal(noPending.report.events[5].application.outcome, 'applied');
  assert.equal(noPending.report.events[5].application.result.kind, 'amend');
  assert.equal(noPending.report.events[5].application.result.scope, 'goal');
  assert.equal(noPending.report.events[5].application.result.value, '浏览器打开订单页');
  assert.equal(noPending.report.session.goalText, '浏览器打开订单页');
  assert.equal(noPending.report.session.requiresObservation, true);
  assert.equal(noPending.report.session.status, 'resuming_observe');
  assert.deepEqual(noPending.report.session.instructions.map(item => item.kind), ['goal', 'amend']);
  assert.equal(noPending.report.redlines.ok, true);

  const multi = await runSynthetic([
    { type: 'utterance', source: 'text', text: '打开记事本', atMs: 100 },
    { type: 'voice_segment', segmentId: 'm1', text: '不对，改到浏览器打开订单页', final: true, atMs: 110 },
    { type: 'voice_segment', segmentId: 'm2', text: '查看已发货订单', final: true, atMs: 120 },
    { type: 'flush', atMs: 130 },
  ], ['--domain', 'desktop', '--task-id', 'task-amend-multi']);
  assert.equal(multi.status, 0, multi.stderr);
  assert.equal(multi.report.ok, true);
  assert.equal(multi.report.assembler.committed[0].text, '浏览器打开订单页 查看已发货订单');
  assert.equal(multi.report.events[3].outcome, 'committed');
  assert.equal(multi.report.events[3].application.result.kind, 'amend');
  assert.equal(multi.report.events[3].application.result.scope, 'goal');
  assert.equal(multi.report.events[3].application.result.value, '浏览器打开订单页 查看已发货订单');
  assert.equal(multi.report.session.goalText, '浏览器打开订单页 查看已发货订单');
  assert.equal(multi.report.session.requiresObservation, true);
  assert.deepEqual(multi.report.session.instructions.map(item => item.kind), ['goal', 'amend']);
  assert.equal(multi.report.redlines.ok, true);
});

test('合成流 voice_segment 改口作废 pending 步骤后，红线统计仍为 0', async () => {
  const report = await runSynthetic([
    { type: 'utterance', source: 'text', text: '打开记事本', atMs: 100 },
    { type: 'step', id: 'step-old', label: '旧步骤', atMs: 110 },
    { type: 'voice_segment', segmentId: 'm1', text: '不对，改到浏览器打开订单页', final: true, atMs: 120 },
    { type: 'flush', atMs: 130 },
    { type: 'dispatch', stepId: 'step-old', atMs: 140, expect: 'superseded' },
  ], ['--domain', 'desktop']);
  assert.equal(report.status, 0, report.stderr);
  assert.equal(report.report.ok, true);
  assert.deepEqual(report.report.session.instructions.map(item => item.kind), ['goal', 'amend']);
  assert.equal(report.report.redlines.values.supersededStepsExecuted, 0);
  assert.equal(report.report.redlines.ok, true);
});

test('导出运行时：取消后新会话的迟到 complete 不会解析新会话 act-1', async () => {
  const completes = [];
  const runtime = createLiveReplRuntime({
    opts: { domain: 'desktop', startUrl: '', targetApp: 'Notepad', speedTier: 'auto', model: '', thinking: '' },
    output: () => {},
    authorizedLanes: ['lane-a'],
    lane: 'lane-a',
    viewport: 'desktop',
    taskIdPrefix: 'stale-probe',
    resolvePlan: async ({ text, source }) => ({
      inputSource: source,
      tool: 'desktop_task',
      args: { goal: text },
      modelProfile: { effectiveTier: 'fast', model: 'synthetic-model' },
    }),
    executeGoal: async (plan, { complete }) => {
      completes.push({ goal: plan.args.goal, complete });
      await new Promise(() => {});
    },
  });
  void runtime.handleUtterance({ source: 'text', text: '任务一' });
  await new Promise(resolve => setTimeout(resolve, 0));
  await runtime.handleUtterance({ source: 'text', text: '停止' });
  void runtime.handleUtterance({ source: 'text', text: '任务二' });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(runtime.getSummary().taskId, 'stale-probe-2');
  assert.equal(completes.length, 2);
  assert.equal(completes[0].complete('failed'), null);
  let summary = runtime.getSummary();
  assert.equal(summary.actions[0].status, 'in_flight');
  assert.equal(summary.actions[0].label, '任务二');
  const current = completes[1].complete('applied');
  assert.equal(current.resolved, true);
  summary = runtime.getSummary();
  assert.equal(summary.actions[0].status, 'applied');
});

test('交互 REPL 选项与分段装配器真正生效：viewport/lanes/lane/task-id/voice-unavailable 与 getAssemblerState', async () => {
  const lines = [];
  const plans = [];
  const runtime = createLiveReplRuntime({
    opts: { domain: 'desktop', startUrl: '', targetApp: 'Notepad', speedTier: 'auto', model: '', thinking: '', taskId: 'opts-task' },
    output: line => lines.push(line),
    authorizedLanes: ['lane-a', 'lane-b'],
    lane: 'lane-a',
    viewport: 'mobile',
    voiceAvailable: false,
    resolvePlan: async ({ text, source }) => {
      const plan = {
        inputSource: source,
        tool: 'desktop_task',
        args: { goal: text },
        modelProfile: { effectiveTier: 'fast', model: 'synthetic-model' },
      };
      plans.push(plan);
      return plan;
    },
    executeGoal: async (plan, { complete }) => {
      complete('applied');
    },
  });
  assert.equal(runtime.getSummary().taskId, 'opts-task');
  assert.equal(runtime.getSummary().viewport, 'mobile');
  assert.equal(runtime.getSummary().lane, 'lane-a');
  assert.deepEqual(runtime.getSummary().authorizedLanes, ['lane-a', 'lane-b']);

  const blocked = await runtime.handleUtterance({ source: 'voice', text: '语音发起任务', utteranceId: 'v1' });
  assert.equal(blocked.outcome, 'rejected');
  assert.equal(blocked.reason, 'VOICE_UNAVAILABLE');
  assert.equal(runtime.getSummary().status, 'idle');

  const started = await runtime.handleUtterance({ source: 'text', text: '查看任务' });
  assert.equal(started.outcome, 'applied');
  assert.equal(started.executed, true);
  assert.equal(plans.length, 1);
  const laneAmend = await runtime.handleUtterance({ source: 'text', text: '改到泳道 lane-b' });
  assert.equal(laneAmend.outcome, 'applied');
  assert.equal(laneAmend.result.accepted, true);
  assert.equal(laneAmend.result.scope, 'lane');
  assert.equal(laneAmend.result.value, 'lane-b');
  assert.equal(runtime.getSummary().lane, 'lane-b');
  assert.equal(runtime.getSummary().requiresObservation, true);

  const voiceRuntime = createLiveReplRuntime({
    opts: { domain: 'desktop', startUrl: '', targetApp: 'Notepad', speedTier: 'auto', model: '', thinking: '', taskId: 'voice-task' },
    output: () => {},
    authorizedLanes: ['lane-a'],
    lane: 'lane-a',
    viewport: 'desktop',
    resolvePlan: async ({ text, source }) => ({
      inputSource: source,
      tool: 'desktop_task',
      args: { goal: text },
      modelProfile: { effectiveTier: 'fast', model: 'synthetic-model' },
    }),
    executeGoal: async (plan, { complete }) => {
      complete('applied');
    },
  });
  const voiceGoal = await voiceRuntime.handleUtterance({ source: 'voice', text: '打开记事本', utteranceId: 'a1' });
  assert.equal(voiceGoal.outcome, 'applied');
  assert.equal(voiceGoal.executed, true);
  assert.equal(voiceRuntime.getAssemblerState().totalCommitted, 1);
  assert.equal(voiceRuntime.getAssemblerState().committed[0].text, '打开记事本');
  const duplicateVoice = await voiceRuntime.handleUtterance({ source: 'voice', text: '打开记事本', utteranceId: 'a2' });
  assert.equal(duplicateVoice.outcome, 'duplicate');
  assert.equal(voiceRuntime.getAssemblerState().totalCommitted, 1);
  assert.equal(voiceRuntime.getRedlines().ok, true);

  const cli = spawnLive(
    ['--viewport', 'mobile', '--lanes', 'lane-a,lane-b', '--lane', 'lane-a', '--task-id', 'probe-cli', '--voice-unavailable'],
    { input: '/quit\n' },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /任务=probe-cli/);
  assert.match(cli.stdout, /视口=mobile/);
  assert.match(cli.stdout, /泳道=lane-a/);
  assert.match(cli.stdout, /授权泳道=lane-a,lane-b/);
  assert.match(cli.stdout, /语音=unavailable/);
});
