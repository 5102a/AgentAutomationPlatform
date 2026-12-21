import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_SEGMENT_SILENCE_MS,
  LIVE_CURSOR_STATES,
  createLiveControlSession,
  createUtteranceAssembler,
} from './live-control.mjs';

const TARGET = Object.freeze({
  device: 'workstation-1',
  config: 'chrome-profile-a',
  page: 'https://orders.example.test/orders',
});

function newSession(overrides = {}) {
  return createLiveControlSession({
    taskId: 'task-live-1',
    target: { ...TARGET },
    ...overrides,
  });
}

test('LIVE-01 语音发起、文字补充、语音指向同一任务且不重启，纯文字/纯语音与无语音回退可用', () => {
  const session = newSession();
  const started = session.startTask({ source: 'voice', text: '在浏览器打开订单页', atMs: 1000 });
  assert.equal(started.accepted, true);
  assert.equal(started.source, 'voice');
  assert.equal(started.taskId, 'task-live-1');
  assert.equal(started.restartCount, 0);

  const step = session.planStep({ id: 'step-open-orders', label: '打开订单页', atMs: 1010 });
  assert.equal(step.accepted, true);
  const dispatched = session.dispatchStep({ stepId: 'step-open-orders', atMs: 1020 });
  assert.equal(dispatched.dispatched, true);
  const completed = session.resolveInFlight({ actionId: dispatched.action.actionId, outcome: 'applied', atMs: 1030 });
  assert.equal(completed.resolved, true);

  const supplemented = session.supplement({ source: 'text', text: '只看已发货订单', atMs: 1100 });
  assert.equal(supplemented.accepted, true);
  assert.equal(supplemented.taskId, 'task-live-1');
  assert.equal(supplemented.restartCount, 0);
  assert.deepEqual(supplemented.completedSteps, ['step-open-orders']);

  const pointed = session.point({ source: 'voice', text: '点开刚才那个订单', targetId: 'order-42', atMs: 1200 });
  assert.equal(pointed.accepted, true);
  assert.equal(pointed.taskId, 'task-live-1');
  assert.equal(pointed.restartCount, 0);
  assert.deepEqual(pointed.completedSteps, ['step-open-orders']);

  const summary = session.getSummary();
  assert.equal(summary.taskId, 'task-live-1');
  assert.equal(summary.createdAt, 1000);
  assert.equal(summary.restartCount, 0);
  assert.deepEqual(summary.instructionSources, ['voice', 'text', 'voice']);
  assert.deepEqual(summary.instructions.map(item => item.kind), ['goal', 'supplement', 'point']);
  assert.deepEqual(summary.target, TARGET);
  assert.deepEqual(summary.completedSteps, ['step-open-orders']);

  const textOnly = createLiveControlSession({ taskId: 'task-text', target: { ...TARGET } });
  assert.equal(textOnly.startTask({ source: 'text', text: '打开订单页', atMs: 1 }).accepted, true);
  const voiceOnly = createLiveControlSession({ taskId: 'task-voice', target: { ...TARGET } });
  assert.equal(voiceOnly.startTask({ source: 'voice', text: '打开订单页', atMs: 1 }).accepted, true);
  assert.equal(voiceOnly.getSummary().instructionSources[0], 'voice');

  const noVoice = createLiveControlSession({ taskId: 'task-no-voice', target: { ...TARGET }, voiceAvailable: false });
  const rejectedVoice = noVoice.startTask({ source: 'voice', text: '语音发起', atMs: 5 });
  assert.equal(rejectedVoice.accepted, false);
  assert.equal(rejectedVoice.code, 'VOICE_UNAVAILABLE');
  assert.equal(rejectedVoice.textFallbackAvailable, true);
  const textFallback = noVoice.startTask({ source: 'text', text: '文字发起', atMs: 10 });
  assert.equal(textFallback.accepted, true);
  assert.equal(noVoice.getSummary().taskId, 'task-no-voice');
});

test('LIVE-02 浏览器与桌面合成光标区分计划/执行中/已验证，事件携带非阻塞/跟随目标常量契约字段', () => {
  // blocking/followsTarget 是合成事件的常量契约字段，不代表真实叠加层渲染或交互行为验证。
  assert.deepEqual([...LIVE_CURSOR_STATES], ['planned', 'executing', 'verified']);
  const session = newSession({ surface: 'browser' });
  session.startTask({ source: 'voice', text: '指出保存按钮并操作', atMs: 100 });

  const plannedA = session.planCursor({
    surface: 'browser', targetId: 'btn-save', bounds: { x: 10, y: 20, width: 80, height: 30 }, atMs: 110, label: '保存按钮',
  });
  assert.equal(plannedA.state, 'planned');
  assert.equal(plannedA.blocking, false);
  assert.equal(plannedA.followsTarget, true);
  assert.equal(plannedA.surface, 'browser');

  const plannedB = session.planCursor({
    surface: 'browser', targetId: 'btn-cancel', bounds: { x: 100, y: 20, width: 80, height: 30 }, atMs: 115, label: '取消按钮',
  });
  assert.equal(plannedB.targetId, 'btn-cancel');

  assert.throws(
    () => session.executeCursor({ surface: 'browser', targetId: 'btn-unknown', atMs: 120 }),
    /CURSOR_NOT_PLANNED/,
  );

  const executingA = session.executeCursor({ surface: 'browser', targetId: 'btn-save', atMs: 130 });
  assert.equal(executingA.state, 'executing');
  const verifiedA = session.verifyCursor({ surface: 'browser', targetId: 'btn-save', atMs: 150 });
  assert.equal(verifiedA.state, 'verified');
  assert.equal(verifiedA.targetId, 'btn-save');

  const movedA = session.syncCursor({
    surface: 'browser', targetId: 'btn-save', bounds: { x: 12, y: 24, width: 80, height: 30 }, atMs: 160,
  });
  assert.equal(movedA.state, 'verified');
  assert.equal(movedA.moved, true);
  assert.deepEqual(movedA.bounds, { x: 12, y: 24, width: 80, height: 30 });

  const timeline = session.getSummary().cursorEvents;
  assert.deepEqual(timeline.map(item => item.state), ['planned', 'planned', 'executing', 'verified', 'verified']);
  assert.equal(timeline.filter(item => item.targetId === 'btn-save' && item.state === 'verified').length, 2);
  assert.equal(timeline.every(item => item.blocking === false && item.followsTarget === true), true);
  assert.equal(timeline.every(item => item.surface === 'browser'), true);

  session.planCursor({
    surface: 'desktop', targetId: 'win-1-field', windowId: 'win-1', bounds: { x: 1, y: 2, width: 40, height: 20 }, atMs: 200,
  });
  session.executeCursor({ surface: 'desktop', targetId: 'win-1-field', windowId: 'win-1', atMs: 210 });
  session.verifyCursor({ surface: 'desktop', targetId: 'win-1-field', windowId: 'win-1', atMs: 220 });
  const win2 = session.planCursor({
    surface: 'desktop', targetId: 'win-2-button', windowId: 'win-2', bounds: { x: 5, y: 6, width: 50, height: 22 }, atMs: 300,
  });
  assert.equal(win2.surface, 'desktop');
  assert.equal(win2.windowId, 'win-2');
  const desktopEvents = session.getSummary().cursorEvents.filter(item => item.surface === 'desktop');
  assert.deepEqual([...new Set(desktopEvents.map(item => item.state))], ['planned', 'executing', 'verified']);
  assert.equal(desktopEvents.every(item => item.blocking === false), true);
  assert.throws(
    () => session.planCursor({ surface: 'mobile', targetId: 'x', bounds: { x: 0, y: 0, width: 1, height: 1 }, atMs: 310 }),
    /Unsupported cursor surface/,
  );
});

test('LIVE-03 停止优先抢占排队动作、暂停后无新动作、继续先观察、取消不可恢复、在途动作单独核实', () => {
  const session = newSession({ surface: 'desktop' });
  session.startTask({ source: 'text', text: '填写表单并提交', atMs: 900 });
  session.planStep({ id: 'step-a', label: '填写字段', atMs: 910 });
  session.planStep({ id: 'step-b', label: '点击提交', atMs: 920 });
  const dispatchA = session.dispatchStep({ stepId: 'step-a', atMs: 1000 });
  assert.equal(dispatchA.dispatched, true);
  const actionA = dispatchA.action.actionId;

  const stop = session.handleInput({ source: 'voice', text: '停止', atMs: 1030 });
  assert.equal(stop.accepted, true);
  assert.equal(stop.state, 'cancelled');
  assert.equal(stop.latencyMs, 0);

  const blockedB = session.dispatchStep({ stepId: 'step-b', atMs: 1050 });
  assert.equal(blockedB.dispatched, false);
  assert.equal(blockedB.reason, 'cancelled');

  const afterStop = session.getSummary();
  assert.equal(afterStop.stopMetrics.stopLatencyMs, 0);
  assert.equal(afterStop.stopMetrics.actionsDispatchedAfterStop, 0);
  assert.equal(afterStop.actions.length, 1);
  assert.equal(afterStop.steps.find(step => step.id === 'step-b').status, 'cancelled');

  const applied = session.resolveInFlight({ actionId: actionA, outcome: 'applied', atMs: 1200 });
  assert.equal(applied.resolved, true);
  assert.equal(applied.action.status, 'applied');
  assert.equal(applied.step.status, 'verified');
  const duplicate = session.resolveInFlight({ actionId: actionA, outcome: 'applied', atMs: 1210 });
  assert.equal(duplicate.resolved, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(session.getSummary().actions.length, 1);
  assert.equal(session.getSummary().completedSteps.includes('step-a'), true);

  const paused = newSession({ surface: 'desktop' });
  paused.startTask({ source: 'text', text: '继续填写表单', atMs: 1900 });
  paused.planStep({ id: 'step-c', label: '字段一', atMs: 1910 });
  paused.planStep({ id: 'step-d', label: '字段二', atMs: 1920 });
  const dispatchC = paused.dispatchStep({ stepId: 'step-c', atMs: 2000 });
  assert.equal(dispatchC.dispatched, true);
  const pauseResult = paused.handleInput({ source: 'text', text: '暂停', atMs: 2050 });
  assert.equal(pauseResult.accepted, true);
  assert.equal(pauseResult.state, 'paused');
  assert.equal(pauseResult.latencyMs, 0);
  const blockedD = paused.dispatchStep({ stepId: 'step-d', atMs: 2060 });
  assert.equal(blockedD.dispatched, false);
  assert.equal(blockedD.reason, 'paused');
  paused.resolveInFlight({ actionId: dispatchC.action.actionId, outcome: 'applied', atMs: 2070 });
  const afterPause = paused.getSummary();
  assert.equal(afterPause.stopMetrics.actionsDispatchedAfterPause, 0);
  assert.equal(afterPause.actions.length, 1);
  assert.equal(afterPause.counters.blockedDispatchesAfterPause, 1);

  const resumeResult = paused.handleInput({ source: 'text', text: '继续', atMs: 2100 });
  assert.equal(resumeResult.accepted, true);
  assert.equal(resumeResult.state, 'resuming_observe');
  assert.equal(resumeResult.requiresObservation, true);
  const blockedBeforeObserve = paused.dispatchStep({ stepId: 'step-d', atMs: 2110 });
  assert.equal(blockedBeforeObserve.dispatched, false);
  assert.equal(blockedBeforeObserve.reason, 'observation_required');
  const observed = paused.observe({ atMs: 2120, snapshot: { window: 'win-1' } });
  assert.equal(observed.state, 'running');
  const resumedDispatch = paused.dispatchStep({ stepId: 'step-d', atMs: 2130 });
  assert.equal(resumedDispatch.dispatched, true);
  assert.equal(paused.getSummary().counters.blockedDispatchesBeforeObserve, 1);

  const cancelSession = newSession({ surface: 'desktop' });
  cancelSession.startTask({ source: 'voice', text: '填写表单', atMs: 3000 });
  cancelSession.planStep({ id: 'step-e', label: '字段三', atMs: 3010 });
  const dispatchE = cancelSession.dispatchStep({ stepId: 'step-e', atMs: 3020 });
  const cancelled = cancelSession.handleInput({ source: 'voice', text: '取消', atMs: 3030 });
  assert.equal(cancelled.state, 'cancelled');
  const resumeAfterCancel = cancelSession.handleInput({ source: 'text', text: '继续', atMs: 3040 });
  assert.equal(resumeAfterCancel.accepted, false);
  assert.equal(resumeAfterCancel.reason, 'cancelled_terminal');
  const dispatchAfterCancel = cancelSession.dispatchStep({ stepId: 'step-e', atMs: 3050 });
  assert.equal(dispatchAfterCancel.dispatched, false);
  const unknown = cancelSession.resolveInFlight({ actionId: dispatchE.action.actionId, outcome: 'unknown', atMs: 3060 });
  assert.equal(unknown.action.status, 'unknown');
  const replay = cancelSession.dispatchStep({ stepId: 'step-e', atMs: 3070 });
  assert.equal(replay.dispatched, false);
  assert.equal(replay.reason, 'cancelled');
  assert.equal(cancelSession.getSummary().counters.resumeAttemptsAfterCancel, 1);
  assert.equal(cancelSession.getSummary().actions.length, 1);

  const unknownSession = newSession({ surface: 'desktop' });
  unknownSession.startTask({ source: 'text', text: '提交表单', atMs: 4000 });
  unknownSession.planStep({ id: 'step-unknown', label: '提交', atMs: 4010 });
  const dispatchedUnknown = unknownSession.dispatchStep({ stepId: 'step-unknown', atMs: 4020 });
  const markedUnknown = unknownSession.resolveInFlight({ actionId: dispatchedUnknown.action.actionId, outcome: 'unknown', atMs: 4030 });
  assert.equal(markedUnknown.action.status, 'unknown');
  const noReplay = unknownSession.dispatchStep({ stepId: 'step-unknown', atMs: 4040 });
  assert.equal(noReplay.dispatched, false);
  assert.equal(noReplay.reason, 'unknown_not_replayable');
  assert.equal(unknownSession.getSummary().actions.length, 1);
});

test('LIVE-04 执行中改口废止冲突步骤并重核目标，越权泳道拒绝，歧义只澄清不丢指令', () => {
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

  const amendedViewport = session.handleInput({ source: 'voice', text: '把桌面视口改成移动视口', atMs: 3000 });
  assert.equal(amendedViewport.accepted, true);
  assert.equal(amendedViewport.kind, 'amend');
  assert.equal(amendedViewport.scope, 'viewport');
  assert.equal(amendedViewport.value, 'mobile');
  assert.equal(amendedViewport.feedbackLatencyMs, 0);
  assert.deepEqual(amendedViewport.supersededSteps, ['step-desktop-only', 'step-lane-a']);
  assert.deepEqual(amendedViewport.completedStepsPreserved, ['step-done']);
  assert.equal(amendedViewport.requiresObservation, true);

  const blockedSuperseded = session.dispatchStep({ stepId: 'step-desktop-only', atMs: 3010 });
  assert.equal(blockedSuperseded.dispatched, false);
  assert.equal(blockedSuperseded.reason, 'superseded');
  session.observe({ atMs: 3020, snapshot: { viewport: 'mobile' } });
  session.planStep({ id: 'step-mobile', label: '移动列操作', atMs: 3030 });
  const mobileDispatch = session.dispatchStep({ stepId: 'step-mobile', atMs: 3040 });
  assert.equal(mobileDispatch.dispatched, true);
  session.resolveInFlight({ actionId: mobileDispatch.action.actionId, outcome: 'applied', atMs: 3050 });

  session.planStep({ id: 'step-old-lane', label: '旧泳道步骤', lane: 'lane-a', atMs: 3060 });
  const amendedLane = session.handleInput({ source: 'text', text: '改到泳道 lane-b', atMs: 3100 });
  assert.equal(amendedLane.accepted, true);
  assert.equal(amendedLane.scope, 'lane');
  assert.equal(amendedLane.value, 'lane-b');
  assert.deepEqual(amendedLane.supersededSteps, ['step-old-lane']);
  assert.equal(amendedLane.requiresObservation, true);

  session.observe({ atMs: 3110, snapshot: { lane: 'lane-b' } });
  const rejectedLane = session.handleInput({ source: 'voice', text: '改到泳道 lane-c', atMs: 3200 });
  assert.equal(rejectedLane.accepted, false);
  assert.equal(rejectedLane.reason, 'lane_not_authorized');
  assert.equal(rejectedLane.lane, 'lane-b');
  assert.deepEqual(rejectedLane.authorizedLanes, ['lane-a', 'lane-b']);

  session.planStep({ id: 'step-keep', label: '继续目标步骤', atMs: 3210 });
  const ambiguous = session.handleInput({ source: 'voice', text: '不对，换成那个', atMs: 3300 });
  assert.equal(ambiguous.accepted, true);
  assert.equal(ambiguous.kind, 'clarify');
  assert.equal(ambiguous.reason, 'ambiguous_target');
  assert.equal(typeof ambiguous.question, 'string');
  assert.ok(ambiguous.question.length > 0);
  assert.equal(ambiguous.originalInstruction, '在桌面窗口填写表单');
  assert.equal(ambiguous.pendingStepsRetained, 1);
  assert.equal(ambiguous.requiresFullRestatement, false);
  assert.equal(session.getSummary().steps.find(step => step.id === 'step-keep').status, 'pending');

  const resolved = session.resolveClarification({ targetId: 'order-42', atMs: 3310 });
  assert.equal(resolved.resolved, true);
  assert.equal(resolved.targetId, 'order-42');
  assert.equal(resolved.requiresObservation, true);
  session.observe({ atMs: 3320, snapshot: { targetId: 'order-42' } });
  const continued = session.dispatchStep({ stepId: 'step-keep', atMs: 3330 });
  assert.equal(continued.dispatched, true);

  const summary = session.getSummary();
  assert.equal(summary.viewport, 'mobile');
  assert.equal(summary.lane, 'lane-b');
  assert.equal(summary.counters.supersededStepsExecuted, 0);
  assert.equal(summary.completedSteps.includes('step-done'), true);
  assert.equal(summary.clarifications.length, 1);

  const ordinary = newSession({ surface: 'desktop', viewport: 'desktop' });
  const startedOrdinary = ordinary.handleInput({ source: 'text', text: '帮我检查移动视口下的页面布局', atMs: 5000 });
  assert.equal(startedOrdinary.accepted, true);
  assert.equal(startedOrdinary.intent.kind, 'goal');
  ordinary.planStep({ id: 'step-layout', label: '检查布局', atMs: 5010 });
  const supplementOrdinary = ordinary.handleInput({ source: 'text', text: '打开移动视口文档', atMs: 5020 });
  assert.equal(supplementOrdinary.accepted, true);
  assert.equal(supplementOrdinary.intent.kind, 'goal');
  const ordinarySummary = ordinary.getSummary();
  assert.equal(ordinarySummary.viewport, 'desktop');
  assert.equal(ordinarySummary.steps.find(step => step.id === 'step-layout').status, 'pending');
});

test('LIVE-05 语音分段、重复转写、停顿与中途改口只生效一次', () => {
  assert.equal(DEFAULT_SEGMENT_SILENCE_MS, 500);
  const assembler = createUtteranceAssembler({ silenceCommitMs: DEFAULT_SEGMENT_SILENCE_MS });
  const partial = assembler.ingestSegment({ segmentId: 's1', text: '打开', final: false, atMs: 0 });
  assert.equal(partial.committed, false);
  assert.equal(partial.preview, '打开');
  assert.equal(assembler.getState().committed.length, 0);

  // 真实流式 STT 常见同一 utterance 的 partial 与 final 复用同一 segmentId，final 不得被当作重复丢弃。
  const first = assembler.ingestSegment({ segmentId: 's1', text: '打开记事本', final: true, atMs: 1000 });
  assert.equal(first.accepted, true);
  assert.equal(first.committed, false);
  assert.equal(assembler.getState().committed.length, 0);

  const dupId = assembler.ingestSegment({ segmentId: 's1', text: '打开记事本', final: true, atMs: 1010 });
  assert.equal(dupId.accepted, false);
  assert.equal(dupId.duplicate, true);
  assert.equal(dupId.duplicateOf, 'segment_id');

  const dupContent = assembler.ingestSegment({ segmentId: 's2', text: '打开记事本', final: true, atMs: 1020 });
  assert.equal(dupContent.accepted, false);
  assert.equal(dupContent.duplicate, true);
  assert.equal(dupContent.duplicateOf, 'pending_content');

  const shortPause = assembler.tick({ atMs: 1100 });
  assert.equal(shortPause.committed, false);
  assert.equal(shortPause.reason, 'silence_threshold_not_met');

  const longPause = assembler.tick({ atMs: 1600 });
  assert.equal(longPause.committed, true);
  assert.equal(longPause.text, '打开记事本');
  assert.equal(longPause.appliedCount, 1);
  const duplicateCommit = assembler.flush({ atMs: 1700 });
  assert.equal(duplicateCommit.committed, false);
  assert.equal(duplicateCommit.reason, 'nothing_pending');
  const state = assembler.getState();
  assert.equal(state.committed.length, 1);
  assert.equal(state.committed[0].appliedCount, 1);

  const amendment = createUtteranceAssembler({ silenceCommitMs: DEFAULT_SEGMENT_SILENCE_MS });
  amendment.ingestSegment({ segmentId: 'a1', text: '打开记事本', final: true, atMs: 2000 });
  const amended = amendment.ingestSegment({ segmentId: 'a2', text: '不对，改到浏览器打开订单页', final: true, atMs: 2100 });
  assert.equal(amended.accepted, true);
  assert.deepEqual(amended.supersededSegments, ['打开记事本']);
  assert.equal(amended.effectiveText, '浏览器打开订单页');
  const committed = amendment.flush({ atMs: 2200 });
  assert.equal(committed.committed, true);
  assert.equal(committed.text, '浏览器打开订单页');
  assert.equal(committed.intent.kind, 'goal');
  assert.equal(committed.intent.routeDomain, 'browser');
  assert.equal(committed.appliedCount, 1);
  assert.equal(amendment.getState().superseded.length, 1);
  assert.equal(amendment.flush({ atMs: 2300 }).committed, false);

  const stopAssembler = createUtteranceAssembler({ silenceCommitMs: DEFAULT_SEGMENT_SILENCE_MS });
  stopAssembler.ingestSegment({ segmentId: 'c1', text: '打开记事本', final: true, atMs: 3000 });
  const stop = stopAssembler.ingestSegment({ segmentId: 'c2', text: '停止', final: true, atMs: 3050 });
  assert.equal(stop.committed, true);
  assert.equal(stop.immediate, true);
  assert.equal(stop.intent.kind, 'cancel');
  assert.deepEqual(stop.supersededSegments, ['打开记事本']);
  const duplicateStop = stopAssembler.ingestSegment({ segmentId: 'c3', text: '停止', final: true, atMs: 3060 });
  assert.equal(duplicateStop.accepted, false);
  assert.equal(duplicateStop.duplicate, true);
  assert.equal(duplicateStop.duplicateOf, 'content');
  assert.equal(duplicateStop.committed, false);
  assert.equal(stopAssembler.getState().committed.length, 1);
  assert.equal(stopAssembler.getState().totalApplied, 1);
  assert.equal(stopAssembler.flush({ atMs: 3100 }).committed, false);

  const session = newSession();
  const appliedFirst = session.applyUtterance({ source: 'voice', text: '打开订单页', utteranceId: 'u1', atMs: 4000 });
  assert.equal(appliedFirst.applied, true);
  assert.equal(appliedFirst.appliedCount, 1);
  const appliedSameId = session.applyUtterance({ source: 'voice', text: '打开订单页', utteranceId: 'u1', atMs: 4010 });
  assert.equal(appliedSameId.applied, false);
  assert.equal(appliedSameId.duplicate, true);
  const appliedSameContent = session.applyUtterance({ source: 'voice', text: '打开订单页', utteranceId: 'u2', atMs: 4020 });
  assert.equal(appliedSameContent.applied, false);
  assert.equal(appliedSameContent.duplicate, true);
  assert.equal(appliedSameContent.appliedCount, 1);
  assert.equal(session.getSummary().instructions.length, 1);
  assert.equal(session.getSummary().counters.duplicateUtterancesIgnored, 2);
});
