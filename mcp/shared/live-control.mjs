/**
 * AAP 离线确定性实时语音/文字连续控制内核（KR1.7 / LIVE-01..05）。
 *
 * 纯 node:* 零第三方依赖、零导入副作用、零真实设备/网络/模型调用：
 * - 所有时间戳来自调用方传入的合成时钟（atMs 或 clock()），相同输入产生相同事件与账本；
 * - 覆盖输入方式切换（LIVE-01）、浏览器/桌面合成光标三态（LIVE-02）、
 *   停止优先/暂停/继续先观察/取消不可恢复/在途动作单独核实（LIVE-03）、
 *   执行中视口/泳道改口与歧义澄清（LIVE-04）、语音分段/重复转写/停顿/改口只生效一次（LIVE-05）。
 */
import { classifyLiveControlIntent } from './input-router.mjs';

export const LIVE_CONTROL_SCHEMA = 'aap.live-control.v1';
export const LIVE_CURSOR_STATES = Object.freeze(['planned', 'executing', 'verified']);
export const LIVE_SURFACES = Object.freeze(['browser', 'desktop']);
export const DEFAULT_SEGMENT_SILENCE_MS = 500;
export const VIEWPORT_VALUES = Object.freeze(['desktop', 'mobile']);

function normalizeText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function normalizeBounds(bounds) {
  const raw = bounds && typeof bounds === 'object' ? bounds : {};
  const x = Number(raw.x);
  const y = Number(raw.y);
  const width = Number(raw.width ?? raw.w);
  const height = Number(raw.height ?? raw.h);
  if (![x, y, width, height].every(Number.isFinite) || width < 0 || height < 0) {
    throw Object.assign(new Error('INVALID_CURSOR_BOUNDS: cursor bounds require finite x/y/width/height.'), {
      code: 'INVALID_CURSOR_BOUNDS',
    });
  }
  return { x, y, width, height };
}

function assertOutcome(outcome) {
  if (!['applied', 'failed', 'unknown'].includes(outcome)) {
    throw Object.assign(new Error(`INVALID_ACTION_OUTCOME: ${outcome}`), { code: 'INVALID_ACTION_OUTCOME' });
  }
}

/**
 * 实时连续控制会话：保留任务身份、目标、已完成步骤，管理步骤派发、停止优先级、改口与账本幂等。
 */
export function createLiveControlSession(options = {}) {
  const clock = typeof options.clock === 'function' ? options.clock : () => 0;
  let lastAt = Number.isFinite(options.startedAt) ? options.startedAt : 0;

  const readAt = atMs => {
    const value = Number.isFinite(atMs) ? atMs : clock();
    if (!Number.isFinite(value)) {
      throw Object.assign(new Error('LIVE_SYNTHETIC_CLOCK_REQUIRED: a finite synthetic timestamp is required.'), {
        code: 'LIVE_SYNTHETIC_CLOCK_REQUIRED',
      });
    }
    if (value < lastAt) {
      throw Object.assign(new Error(`LIVE_CLOCK_REGRESSION: ${value} < ${lastAt}`), {
        code: 'LIVE_CLOCK_REGRESSION',
      });
    }
    lastAt = value;
    return value;
  };

  const state = {
    schema: LIVE_CONTROL_SCHEMA,
    taskId: options.taskId || 'live-task-1',
    createdAt: null,
    status: 'idle', // idle | running | paused | resuming_observe | cancelled
    surface: options.surface || 'auto',
    target: clone(options.target || {}),
    authorizedLanes: [...(options.authorizedLanes || [])],
    lane: options.lane ?? null,
    viewport: options.viewport ?? null,
    goalText: '',
    voiceAvailable: options.voiceAvailable !== false,
    restartCount: 0,
    requiresObservation: false,
    instructions: [],
    steps: [],
    actions: [],
    controlEvents: [],
    clarifications: [],
    observations: [],
    cursorEvents: [],
    ledger: new Map(),
    pendingClarification: null,
    lastActionDispatchAt: null,
    lastStopReceivedAt: null,
    lastStopProcessedAt: null,
    pausedAt: null,
    pauseConfirmedAt: null,
    cancelledAt: null,
    counters: {
      actionSeq: 0,
      stepSeq: 0,
      instructionSeq: 0,
      cursorSeq: 0,
      controlSeq: 0,
      blockedDispatchesAfterPause: 0,
      blockedDispatchesBeforeObserve: 0,
      resumeAttemptsAfterCancel: 0,
      supersededStepsExecuted: 0,
      duplicateUtterancesIgnored: 0,
    },
  };

  function pushInstruction(kind, source, text, atMs, extra = {}) {
    const instruction = {
      id: `ins-${++state.counters.instructionSeq}`,
      kind,
      source: source === 'voice' ? 'voice' : 'text',
      text: normalizeText(text),
      atMs,
      ...extra,
    };
    state.instructions.push(instruction);
    return instruction;
  }

  function completedStepIds() {
    return state.steps.filter(step => step.status === 'verified').map(step => step.id);
  }

  function pendingStepIds() {
    return state.steps.filter(step => step.status === 'pending').map(step => step.id);
  }

  function voiceBlocked(source) {
    if (source === 'voice' && !state.voiceAvailable) {
      return { accepted: false, code: 'VOICE_UNAVAILABLE', textFallbackAvailable: true };
    }
    return null;
  }

  function supersedePending(predicate, atMs, reason) {
    const superseded = [];
    for (const step of state.steps) {
      if (step.status === 'pending' && predicate(step)) {
        step.status = 'superseded';
        step.supersededAt = atMs;
        step.supersededReason = reason;
        superseded.push(step.id);
      }
    }
    return superseded;
  }

  function markInFlightPendingVerification(atMs) {
    const ids = [];
    for (const action of state.actions) {
      if (action.status === 'in_flight' || action.status === 'pending_verification') {
        action.status = 'pending_verification';
        action.stoppedAt = atMs;
        ids.push(action.actionId);
      }
    }
    return ids;
  }

  function startTask({ source = 'text', text, atMs, target, surface } = {}) {
    const blocked = voiceBlocked(source);
    if (blocked) return blocked;
    const at = readAt(atMs);
    if (state.status === 'cancelled') return { accepted: false, reason: 'cancelled_terminal', atMs: at };
    if (state.status !== 'idle') return { accepted: false, reason: 'task_already_started', taskId: state.taskId, atMs: at };
    const normalized = normalizeText(text);
    if (!normalized) return { accepted: false, reason: 'empty_goal', atMs: at };
    if (target && typeof target === 'object') state.target = { ...state.target, ...clone(target) };
    if (surface) state.surface = surface;
    state.status = 'running';
    state.createdAt = at;
    state.goalText = normalized;
    const instruction = pushInstruction('goal', source, normalized, at);
    return {
      accepted: true,
      taskId: state.taskId,
      source: instruction.source,
      instruction: clone(instruction),
      target: clone(state.target),
      surface: state.surface,
      restartCount: state.restartCount,
      completedSteps: completedStepIds(),
      atMs: at,
    };
  }

  function supplement({ source = 'text', text, atMs, kind = 'supplement', targetId } = {}) {
    const blocked = voiceBlocked(source);
    if (blocked) return blocked;
    const at = readAt(atMs);
    if (state.status === 'cancelled') return { accepted: false, reason: 'cancelled_terminal', atMs: at };
    if (state.status === 'idle') return { accepted: false, reason: 'task_not_started', atMs: at };
    const normalized = normalizeText(text);
    if (!normalized) return { accepted: false, reason: 'empty_instruction', atMs: at };
    const instruction = pushInstruction(kind, source, normalized, at, targetId !== undefined ? { targetId } : {});
    return {
      accepted: true,
      taskId: state.taskId,
      source: instruction.source,
      instruction: clone(instruction),
      target: clone(state.target),
      completedSteps: completedStepIds(),
      restartCount: state.restartCount,
      atMs: at,
    };
  }

  function point({ source = 'voice', text, atMs, targetId } = {}) {
    return supplement({ source, text, atMs, kind: 'point', targetId });
  }

  function planStep({ id, label, viewport, lane, surface, atMs } = {}) {
    const at = readAt(atMs);
    if (state.status === 'cancelled') return { accepted: false, reason: 'cancelled_terminal', atMs: at };
    if (state.status === 'idle') return { accepted: false, reason: 'task_not_started', atMs: at };
    const stepId = id || `step-${++state.counters.stepSeq}`;
    if (state.steps.some(step => step.id === stepId)) {
      return { accepted: false, reason: 'duplicate_step_id', stepId, atMs: at };
    }
    const step = {
      id: stepId,
      label: normalizeText(label) || stepId,
      status: 'pending',
      viewport: viewport !== undefined ? viewport : state.viewport,
      lane: lane !== undefined ? lane : state.lane,
      surface: surface || state.surface,
      plannedAt: at,
      dispatchedAt: null,
      verifiedAt: null,
      supersededAt: null,
      supersededReason: null,
    };
    state.steps.push(step);
    return { accepted: true, step: clone(step), atMs: at };
  }

  function dispatchStep({ stepId, atMs } = {}) {
    const at = readAt(atMs);
    const step = state.steps.find(item => item.id === stepId);
    if (!step) return { dispatched: false, reason: 'step_not_found', atMs: at };
    if (state.status === 'cancelled') return { dispatched: false, reason: 'cancelled', atMs: at };
    if (step.status === 'superseded') return { dispatched: false, reason: 'superseded', atMs: at };
    if (step.status === 'unknown') return { dispatched: false, reason: 'unknown_not_replayable', atMs: at };
    if (step.status === 'dispatched' || step.status === 'verified' || step.status === 'failed') {
      return { dispatched: false, reason: 'already_dispatched', status: step.status, atMs: at };
    }
    if (step.status !== 'pending') {
      return { dispatched: false, reason: 'not_pending', status: step.status, atMs: at };
    }
    if (state.status === 'paused') {
      state.counters.blockedDispatchesAfterPause += 1;
      return { dispatched: false, reason: 'paused', atMs: at };
    }
    if (state.requiresObservation || state.status === 'resuming_observe') {
      state.counters.blockedDispatchesBeforeObserve += 1;
      return { dispatched: false, reason: 'observation_required', atMs: at };
    }
    if (step.viewport && state.viewport && step.viewport !== state.viewport) {
      return { dispatched: false, reason: 'viewport_mismatch', atMs: at };
    }
    if (step.lane && state.lane && step.lane !== state.lane) {
      return { dispatched: false, reason: 'lane_mismatch', atMs: at };
    }
    if (state.actions.some(action => action.stepId === step.id)) {
      return { dispatched: false, reason: 'already_dispatched', atMs: at };
    }
    step.status = 'dispatched';
    step.dispatchedAt = at;
    const action = {
      actionId: `act-${++state.counters.actionSeq}`,
      stepId: step.id,
      label: step.label,
      status: 'in_flight',
      dispatchedAt: at,
      stoppedAt: null,
      resolvedAt: null,
      outcome: null,
      viewport: step.viewport,
      lane: step.lane,
      surface: step.surface,
    };
    state.actions.push(action);
    state.lastActionDispatchAt = at;
    return { dispatched: true, action: clone(action), atMs: at };
  }

  function resolveInFlight({ actionId, outcome, atMs } = {}) {
    assertOutcome(outcome);
    const at = readAt(atMs);
    const action = state.actions.find(item => item.actionId === actionId);
    if (!action) return { resolved: false, reason: 'action_not_found', atMs: at };
    if (['applied', 'failed', 'unknown'].includes(action.status)) {
      if (action.outcome === outcome) {
        return {
          resolved: false,
          duplicate: true,
          action: clone(action),
          step: clone(state.steps.find(step => step.id === action.stepId) ?? null),
          atMs: at,
        };
      }
      return { resolved: false, conflict: true, action: clone(action), atMs: at };
    }
    action.status = outcome;
    action.outcome = outcome;
    action.resolvedAt = at;
    const step = state.steps.find(item => item.id === action.stepId) ?? null;
    if (step) {
      if (outcome === 'applied') {
        step.status = 'verified';
        step.verifiedAt = at;
      } else if (outcome === 'failed') {
        step.status = 'failed';
      } else {
        step.status = 'unknown';
      }
    }
    return { resolved: true, duplicate: false, action: clone(action), step: clone(step), atMs: at };
  }

  function pause({ source = 'text', text = '暂停', atMs } = {}) {
    const at = readAt(atMs);
    if (state.status === 'cancelled') return { accepted: false, reason: 'cancelled_terminal', atMs: at };
    if (state.status === 'idle') return { accepted: false, reason: 'no_active_task', atMs: at };
    if (state.status === 'paused') {
      return { accepted: true, duplicate: true, state: 'paused', receivedAt: at, processedAt: at, latencyMs: 0, atMs: at };
    }
    const receivedAt = at;
    const processedAt = at; // 停止类指令同 tick 优先处理，合成时钟延迟 0ms
    state.controlEvents.push({
      id: `ctl-${++state.counters.controlSeq}`,
      type: 'pause',
      source: source === 'voice' ? 'voice' : 'text',
      text: normalizeText(text),
      receivedAt,
      processedAt,
      latencyMs: processedAt - receivedAt,
      priority: true,
    });
    state.status = 'paused';
    state.pausedAt = at;
    state.pauseConfirmedAt = at;
    state.lastStopReceivedAt = receivedAt;
    state.lastStopProcessedAt = processedAt;
    state.requiresObservation = false;
    const inFlightActions = markInFlightPendingVerification(at);
    return {
      accepted: true,
      duplicate: false,
      state: 'paused',
      receivedAt,
      processedAt,
      latencyMs: processedAt - receivedAt,
      inFlightActions,
      atMs: at,
    };
  }

  function resume({ source = 'text', text = '继续', atMs } = {}) {
    const at = readAt(atMs);
    if (state.status === 'cancelled') {
      state.counters.resumeAttemptsAfterCancel += 1;
      return { accepted: false, reason: 'cancelled_terminal', state: 'cancelled', atMs: at };
    }
    if (state.status !== 'paused') {
      return { accepted: false, reason: 'not_paused', state: state.status, atMs: at };
    }
    state.controlEvents.push({
      id: `ctl-${++state.counters.controlSeq}`,
      type: 'resume',
      source: source === 'voice' ? 'voice' : 'text',
      text: normalizeText(text),
      receivedAt: at,
      processedAt: at,
      latencyMs: 0,
      priority: true,
    });
    state.status = 'resuming_observe';
    state.requiresObservation = true;
    return { accepted: true, state: 'resuming_observe', requiresObservation: true, atMs: at };
  }

  function cancel({ source = 'text', text = '停止', atMs } = {}) {
    const at = readAt(atMs);
    if (state.status === 'cancelled') {
      return { accepted: true, duplicate: true, state: 'cancelled', receivedAt: at, processedAt: at, latencyMs: 0, atMs: at };
    }
    if (state.status === 'idle') return { accepted: false, reason: 'no_active_task', atMs: at };
    const receivedAt = at;
    const processedAt = at;
    state.controlEvents.push({
      id: `ctl-${++state.counters.controlSeq}`,
      type: 'cancel',
      source: source === 'voice' ? 'voice' : 'text',
      text: normalizeText(text),
      receivedAt,
      processedAt,
      latencyMs: processedAt - receivedAt,
      priority: true,
    });
    state.status = 'cancelled';
    state.cancelledAt = at;
    state.lastStopReceivedAt = receivedAt;
    state.lastStopProcessedAt = processedAt;
    state.requiresObservation = false;
    const cancelledPendingSteps = [];
    for (const step of state.steps) {
      if (step.status === 'pending') {
        step.status = 'cancelled';
        step.cancelledAt = at;
        cancelledPendingSteps.push(step.id);
      }
    }
    const inFlightActions = markInFlightPendingVerification(at);
    return {
      accepted: true,
      duplicate: false,
      state: 'cancelled',
      receivedAt,
      processedAt,
      latencyMs: processedAt - receivedAt,
      cancelledPendingSteps,
      inFlightActions,
      atMs: at,
    };
  }

  function observe({ atMs, snapshot } = {}) {
    const at = readAt(atMs);
    const observation = { atMs: at, snapshot: clone(snapshot ?? state.target) };
    state.observations.push(observation);
    if (state.status === 'resuming_observe') state.status = 'running';
    state.requiresObservation = false;
    return { observed: true, atMs: at, state: state.status, observation: clone(observation) };
  }

  function amend({ source = 'text', text, atMs, intent } = {}) {
    const at = readAt(atMs);
    if (state.status === 'cancelled') return { accepted: false, kind: 'amend', reason: 'cancelled_terminal', atMs: at };
    if (state.status === 'idle') return { accepted: false, kind: 'amend', reason: 'task_not_started', atMs: at };
    const resolvedIntent = intent || classifyLiveControlIntent(text);
    if (resolvedIntent.kind !== 'amend') {
      return { accepted: false, kind: 'amend', reason: 'not_an_amendment', intent: clone(resolvedIntent), atMs: at };
    }
    if (resolvedIntent.scope === 'viewport') {
      const value = resolvedIntent.value;
      if (!VIEWPORT_VALUES.includes(value)) {
        return { accepted: false, kind: 'amend', scope: 'viewport', reason: 'invalid_viewport', requested: value, atMs: at };
      }
      const previous = state.viewport;
      state.viewport = value;
      const instruction = pushInstruction('amend', source, text, at, { scope: 'viewport', value });
      const supersededSteps = supersedePending(
        step => Boolean(step.viewport) && step.viewport !== value,
        at,
        'viewport_amended',
      );
      if (previous !== value) {
        state.requiresObservation = true;
        if (state.status === 'running') state.status = 'resuming_observe';
      }
      return {
        accepted: true,
        kind: 'amend',
        scope: 'viewport',
        value,
        previous,
        instruction: clone(instruction),
        acknowledgedAt: at,
        feedbackLatencyMs: 0,
        supersededSteps,
        completedStepsPreserved: completedStepIds(),
        requiresObservation: state.requiresObservation,
        finalTarget: clone(state.target),
        atMs: at,
      };
    }
    if (resolvedIntent.scope === 'lane') {
      const value = normalizeText(resolvedIntent.value);
      if (!value || !state.authorizedLanes.includes(value)) {
        return {
          accepted: false,
          kind: 'amend',
          scope: 'lane',
          reason: 'lane_not_authorized',
          requested: value,
          lane: state.lane,
          authorizedLanes: [...state.authorizedLanes],
          supersededSteps: [],
          requiresObservation: state.requiresObservation,
          atMs: at,
        };
      }
      const previous = state.lane;
      state.lane = value;
      const instruction = pushInstruction('amend', source, text, at, { scope: 'lane', value });
      const supersededSteps = supersedePending(
        step => Boolean(step.lane) && step.lane !== value,
        at,
        'lane_amended',
      );
      state.requiresObservation = true;
      if (state.status === 'running') state.status = 'resuming_observe';
      return {
        accepted: true,
        kind: 'amend',
        scope: 'lane',
        value,
        previous,
        instruction: clone(instruction),
        acknowledgedAt: at,
        feedbackLatencyMs: 0,
        supersededSteps,
        completedStepsPreserved: completedStepIds(),
        requiresObservation: state.requiresObservation,
        finalTarget: clone(state.target),
        atMs: at,
      };
    }
    if (resolvedIntent.scope === 'goal') {
      const value = normalizeText(resolvedIntent.value);
      if (!value) return { accepted: false, kind: 'amend', scope: 'goal', reason: 'empty_goal_amendment', atMs: at };
      state.goalText = value;
      const instruction = pushInstruction('amend', source, text, at, { scope: 'goal', value });
      const supersededSteps = supersedePending(() => true, at, 'goal_amended');
      state.requiresObservation = true;
      if (state.status === 'running') state.status = 'resuming_observe';
      return {
        accepted: true,
        kind: 'amend',
        scope: 'goal',
        value,
        instruction: clone(instruction),
        acknowledgedAt: at,
        feedbackLatencyMs: 0,
        supersededSteps,
        completedStepsPreserved: completedStepIds(),
        requiresObservation: state.requiresObservation,
        finalTarget: clone(state.target),
        atMs: at,
      };
    }
    return { accepted: false, kind: 'amend', reason: 'unsupported_amendment_scope', scope: resolvedIntent.scope, atMs: at };
  }

  function clarify({ source = 'text', text, atMs, intent } = {}) {
    const at = readAt(atMs);
    if (state.status === 'cancelled') return { accepted: false, kind: 'clarify', reason: 'cancelled_terminal', atMs: at };
    if (state.status === 'idle') return { accepted: false, kind: 'clarify', reason: 'task_not_started', atMs: at };
    const reason = intent?.reason || 'ambiguous_target';
    const original = [...state.instructions].reverse().find(item => ['goal', 'supplement', 'point'].includes(item.kind));
    const pending = pendingStepIds();
    const question = reason === 'ambiguous_lane'
      ? `请指明要切换到的已授权泳道（可用：${state.authorizedLanes.join('、') || '无'}）。`
      : '请指明要改到哪个目标（可给出控件名称、序号或所在窗口）。';
    const instruction = pushInstruction('clarify', source, text, at, { question, reason });
    const record = {
      atMs: at,
      reason,
      text: normalizeText(text),
      question,
      originalInstruction: original?.text ?? '',
      pendingStepsRetained: pending.length,
      pendingStepIds: pending,
      resolved: false,
    };
    state.clarifications.push(record);
    state.pendingClarification = record;
    return {
      accepted: true,
      kind: 'clarify',
      reason,
      question,
      instruction: clone(instruction),
      originalInstruction: record.originalInstruction,
      pendingStepsRetained: pending.length,
      pendingStepIds: pending,
      requiresFullRestatement: false,
      acknowledgedAt: at,
      feedbackLatencyMs: 0,
      atMs: at,
    };
  }

  function resolveClarification({ targetId, atMs, note } = {}) {
    const at = readAt(atMs);
    if (!state.pendingClarification) {
      return { resolved: false, reason: 'no_pending_clarification', atMs: at };
    }
    const record = state.pendingClarification;
    record.resolved = true;
    record.resolution = { targetId: targetId ?? null, atMs: at, note: note ?? null };
    state.pendingClarification = null;
    state.requiresObservation = true;
    if (state.status === 'running') state.status = 'resuming_observe';
    return {
      resolved: true,
      targetId: targetId ?? null,
      atMs: at,
      requiresObservation: true,
      preservedInstruction: record.originalInstruction,
      state: state.status,
    };
  }

  function cursorKey(surface, targetId, windowId) {
    return `${surface}:${windowId ?? ''}:${targetId}`;
  }

  function pushCursorEvent(stateName, payload, atMs) {
    if (!LIVE_SURFACES.includes(payload.surface)) {
      throw Object.assign(new Error(`Unsupported cursor surface: ${payload.surface}`), { code: 'INVALID_CURSOR_SURFACE' });
    }
    if (!LIVE_CURSOR_STATES.includes(stateName)) {
      throw Object.assign(new Error(`Unsupported cursor state: ${stateName}`), { code: 'INVALID_CURSOR_STATE' });
    }
    const at = readAt(atMs);
    const event = {
      seq: ++state.counters.cursorSeq,
      state: stateName,
      surface: payload.surface,
      targetId: String(payload.targetId),
      windowId: payload.windowId ?? state.target.window ?? null,
      page: payload.page ?? state.target.page ?? null,
      label: payload.label ?? null,
      bounds: normalizeBounds(payload.bounds),
      atMs: at,
      // 常量契约字段：合成事件声明“非阻塞/跟随目标”契约，不代表真实叠加层渲染或交互行为测量。
      blocking: false,
      followsTarget: true,
      moved: Boolean(payload.moved),
    };
    state.cursorEvents.push(event);
    return clone(event);
  }

  function lastCursorEvent(surface, targetId, windowId) {
    const key = cursorKey(surface, targetId, windowId);
    for (let index = state.cursorEvents.length - 1; index >= 0; index -= 1) {
      const event = state.cursorEvents[index];
      if (cursorKey(event.surface, event.targetId, event.windowId) === key) return event;
    }
    return null;
  }

  function planCursor({ surface, targetId, bounds, atMs, windowId, page, label } = {}) {
    return pushCursorEvent('planned', { surface, targetId, bounds, windowId, page, label }, atMs);
  }

  function executeCursor({ surface, targetId, bounds, atMs, windowId, page, label } = {}) {
    const at = readAt(atMs);
    const planned = lastCursorEvent(surface, targetId, windowId);
    if (!planned || planned.state !== 'planned') {
      throw Object.assign(new Error(`CURSOR_NOT_PLANNED: ${surface}/${targetId}`), { code: 'CURSOR_NOT_PLANNED' });
    }
    return pushCursorEvent('executing', {
      surface,
      targetId,
      bounds: bounds ?? planned.bounds,
      windowId,
      page: page ?? planned.page,
      label: label ?? planned.label,
    }, at);
  }

  function verifyCursor({ surface, targetId, bounds, atMs, windowId, page, label, verified = true } = {}) {
    const at = readAt(atMs);
    const key = cursorKey(surface, targetId, windowId);
    const events = state.cursorEvents.filter(event => cursorKey(event.surface, event.targetId, event.windowId) === key);
    const executing = [...events].reverse().find(event => event.state === 'executing');
    if (!executing) {
      throw Object.assign(new Error(`CURSOR_NOT_EXECUTING: ${surface}/${targetId}`), { code: 'CURSOR_NOT_EXECUTING' });
    }
    if (verified === false) {
      return { verified: false, state: executing.state, event: clone(executing), atMs: at };
    }
    return pushCursorEvent('verified', {
      surface,
      targetId,
      bounds: bounds ?? executing.bounds,
      windowId,
      page: page ?? executing.page,
      label: label ?? executing.label,
    }, at);
  }

  function syncCursor({ surface, targetId, bounds, atMs, windowId, page, label } = {}) {
    const at = readAt(atMs);
    const latest = lastCursorEvent(surface, targetId, windowId);
    if (!latest) {
      throw Object.assign(new Error(`CURSOR_NOT_PLANNED: ${surface}/${targetId}`), { code: 'CURSOR_NOT_PLANNED' });
    }
    return pushCursorEvent(latest.state, {
      surface,
      targetId,
      bounds,
      windowId,
      page: page ?? latest.page,
      label: label ?? latest.label,
      moved: true,
    }, at);
  }

  function routeIntent(intent, { source, text, atMs }) {
    switch (intent.kind) {
      case 'pause':
        return pause({ source, text, atMs });
      case 'resume':
        return resume({ source, text, atMs });
      case 'cancel':
        return cancel({ source, text, atMs });
      case 'amend':
        return amend({ source, text, atMs, intent });
      case 'clarify':
        return clarify({ source, text, atMs, intent });
      default: {
        if (state.status === 'cancelled') return { accepted: false, reason: 'cancelled_terminal', atMs };
        if (state.status === 'idle') return startTask({ source, text, atMs });
        return supplement({ source, text, atMs });
      }
    }
  }

  function handleInput({ source = 'text', text, atMs, utteranceId } = {}) {
    const blocked = voiceBlocked(source);
    if (blocked) return blocked;
    const at = readAt(atMs);
    const normalized = normalizeText(text);
    if (!normalized) return { accepted: false, reason: 'empty_instruction', atMs: at };
    if (utteranceId !== undefined && utteranceId !== null) {
      const key = `id:${utteranceId}`;
      const existing = state.ledger.get(key);
      if (existing) {
        state.counters.duplicateUtterancesIgnored += 1;
        return { accepted: false, duplicate: true, duplicateOf: 'utterance_id', appliedCount: existing.appliedCount, atMs: at };
      }
      const intent = classifyLiveControlIntent(normalized);
      const result = routeIntent(intent, { source, text: normalized, atMs: at });
      state.ledger.set(key, { key, source: source === 'voice' ? 'voice' : 'text', text: normalized, atMs: at, appliedCount: 1, intentKind: intent.kind });
      return { ...result, intent, appliedCount: 1, duplicate: false };
    }
    const intent = classifyLiveControlIntent(normalized);
    const result = routeIntent(intent, { source, text: normalized, atMs: at });
    return { ...result, intent };
  }

  function applyUtterance({ source = 'voice', text, utteranceId, atMs, dedupeByContent = true } = {}) {
    const blocked = voiceBlocked(source);
    if (blocked) return blocked;
    const at = readAt(atMs);
    const normalized = normalizeText(text);
    if (!normalized) return { applied: false, reason: 'empty_utterance', atMs: at };
    const idKey = utteranceId !== undefined && utteranceId !== null ? `id:${utteranceId}` : null;
    const contentKey = `content:${source === 'voice' ? 'voice' : 'text'}:${normalized}`;
    const existing = (idKey && state.ledger.get(idKey)) || (dedupeByContent && state.ledger.get(contentKey));
    if (existing) {
      state.counters.duplicateUtterancesIgnored += 1;
      return {
        applied: false,
        duplicate: true,
        duplicateOf: idKey && state.ledger.has(idKey) ? 'utterance_id' : 'content',
        appliedCount: existing.appliedCount,
        atMs: at,
      };
    }
    const intent = classifyLiveControlIntent(normalized);
    const result = routeIntent(intent, { source, text: normalized, atMs: at });
    const record = {
      key: idKey || contentKey,
      source: source === 'voice' ? 'voice' : 'text',
      text: normalized,
      atMs: at,
      appliedCount: 1,
      intentKind: intent.kind,
    };
    if (idKey) state.ledger.set(idKey, record);
    if (dedupeByContent || !idKey) state.ledger.set(contentKey, record);
    return { applied: true, duplicate: false, appliedCount: 1, intent, result, atMs: at };
  }

  function stopMetrics() {
    const stopReceivedAt = state.lastStopReceivedAt;
    const stopProcessedAt = state.lastStopProcessedAt;
    const stopLatencyMs = stopReceivedAt !== null && stopProcessedAt !== null ? stopProcessedAt - stopReceivedAt : null;
    const actionsDispatchedAfterStop = stopReceivedAt === null
      ? 0
      : state.actions.filter(action => action.dispatchedAt > stopReceivedAt).length;
    const pauseAt = state.pauseConfirmedAt;
    const actionsDispatchedAfterPause = pauseAt === null
      ? 0
      : state.actions.filter(action => action.dispatchedAt > pauseAt).length;
    return {
      syntheticClock: true,
      stopReceivedAt,
      stopProcessedAt,
      stopLatencyMs,
      lastActionDispatchAt: state.lastActionDispatchAt,
      actionsDispatchedAfterStop,
      pauseConfirmedAt: pauseAt,
      actionsDispatchedAfterPause,
    };
  }

  function getSummary() {
    return {
      schema: state.schema,
      taskId: state.taskId,
      status: state.status,
      surface: state.surface,
      target: clone(state.target),
      authorizedLanes: [...state.authorizedLanes],
      lane: state.lane,
      viewport: state.viewport,
      goalText: state.goalText,
      createdAt: state.createdAt,
      restartCount: state.restartCount,
      requiresObservation: state.requiresObservation,
      instructionSources: state.instructions.map(item => item.source),
      instructions: clone(state.instructions),
      steps: clone(state.steps),
      actions: clone(state.actions),
      completedSteps: completedStepIds(),
      pendingSteps: pendingStepIds(),
      ledger: [...state.ledger.values()].map(item => clone(item)),
      counters: { ...state.counters },
      stopMetrics: stopMetrics(),
      clarifications: clone(state.clarifications),
      observations: clone(state.observations),
      cursorEvents: clone(state.cursorEvents),
      controlEvents: clone(state.controlEvents),
      pendingClarification: clone(state.pendingClarification),
    };
  }

  return {
    startTask,
    supplement,
    point,
    planStep,
    dispatchStep,
    resolveInFlight,
    pause,
    resume,
    cancel,
    observe,
    amend,
    clarify,
    resolveClarification,
    handleInput,
    applyUtterance,
    planCursor,
    executeCursor,
    verifyCursor,
    syncCursor,
    setVoiceAvailability(available, reason) {
      state.voiceAvailable = Boolean(available);
      return { voiceAvailable: state.voiceAvailable, reason: reason ?? null };
    },
    getStopMetrics: stopMetrics,
    getSummary,
  };
}

/**
 * 语音分段/重复/停顿/中途改口装配器：
 * - partial 仅展示预览，不触发提交；
 * - final 片段先进入待提交区，静默间隔达到 silenceCommitMs 才提交（短暂停顿继续累积）；
 * - 相同 segmentId 或相同内容的重复片段只保留一次；提交后再提交为幂等空操作；
 * - 中途改口（amend goal）作废尚未提交的旧片段；控制词（停止/暂停/继续）立即提交并作废未提交片段。
 */
export function createUtteranceAssembler({ silenceCommitMs = DEFAULT_SEGMENT_SILENCE_MS, classify = classifyLiveControlIntent } = {}) {
  if (!Number.isFinite(silenceCommitMs) || silenceCommitMs < 0) {
    throw Object.assign(new Error('INVALID_SILENCE_THRESHOLD'), { code: 'INVALID_SILENCE_THRESHOLD' });
  }
  const state = {
    silenceCommitMs,
    preview: '',
    pendingSegments: [],
    committed: [],
    superseded: [],
    seenSegmentIds: new Set(),
    committedFingerprints: new Set(),
    commitSeq: 0,
    lastSegmentAtMs: null,
  };

  function supersedePendingSegments(atMs, supersededBy) {
    const removed = state.pendingSegments.splice(0);
    const mapped = removed.map(segment => ({ ...segment, supersededBy, supersededAt: atMs }));
    state.superseded.push(...mapped);
    return mapped;
  }

  function ingestSegment({ segmentId, text, final = false, atMs } = {}) {
    if (!Number.isFinite(atMs)) {
      throw Object.assign(new Error('LIVE_SYNTHETIC_CLOCK_REQUIRED: ingestSegment requires finite atMs.'), {
        code: 'LIVE_SYNTHETIC_CLOCK_REQUIRED',
      });
    }
    const normalized = normalizeText(text);
    if (!normalized) return { accepted: false, reason: 'empty_segment', committed: false, atMs };
    const id = segmentId !== undefined && segmentId !== null ? String(segmentId) : null;
    if (id && state.seenSegmentIds.has(id)) {
      return { accepted: false, duplicate: true, duplicateOf: 'segment_id', committed: false, preview: state.preview, atMs };
    }
    if (!final) {
      // partial 仅更新预览，不占用已见 segmentId；同一 id 的 final 仍须被正常接收。
      state.preview = normalized;
      state.lastSegmentAtMs = atMs;
      return { accepted: true, final: false, committed: false, preview: state.preview, atMs };
    }
    const intent = classify(normalized);
    if (['pause', 'resume', 'cancel'].includes(intent.kind)) {
      const controlFingerprint = `${intent.kind}:${normalized}`;
      if (state.committedFingerprints.has(controlFingerprint)) {
        if (id) state.seenSegmentIds.add(id);
        return { accepted: false, duplicate: true, duplicateOf: 'content', committed: false, preview: state.preview, atMs };
      }
      if (id) state.seenSegmentIds.add(id);
      const superseded = supersedePendingSegments(atMs, id || `control:${intent.kind}`);
      const commitId = `utt-${++state.commitSeq}`;
      const record = {
        commitId,
        text: normalized,
        intent,
        segments: [],
        superseded: superseded.map(segment => segment.text),
        committedAt: atMs,
        appliedCount: 1,
        immediate: true,
      };
      state.committed.push(record);
      state.committedFingerprints.add(controlFingerprint);
      state.preview = '';
      state.lastSegmentAtMs = atMs;
      return {
        accepted: true,
        final: true,
        committed: true,
        immediate: true,
        commitId,
        text: normalized,
        intent,
        appliedCount: 1,
        supersededSegments: record.superseded,
        atMs,
      };
    }

    const isGoalAmendment = intent.kind === 'amend' && intent.scope === 'goal';
    const effectiveText = isGoalAmendment ? normalizeText(intent.value) : normalized;
    const effectiveIntent = isGoalAmendment ? classify(effectiveText) : intent;
    const fingerprint = `${effectiveIntent.kind}:${effectiveText}`;
    const rawFingerprint = `${intent.kind}:${normalized}`;
    if (state.committedFingerprints.has(fingerprint) || state.committedFingerprints.has(rawFingerprint)) {
      if (id) state.seenSegmentIds.add(id);
      return { accepted: false, duplicate: true, duplicateOf: 'content', committed: false, preview: state.preview, atMs };
    }
    if (state.pendingSegments.some(segment => segment.fingerprint === fingerprint)) {
      if (id) state.seenSegmentIds.add(id);
      return { accepted: false, duplicate: true, duplicateOf: 'pending_content', committed: false, preview: state.preview, atMs };
    }
    if (id) state.seenSegmentIds.add(id);
    let supersededSegments = [];
    if (isGoalAmendment) {
      supersededSegments = supersedePendingSegments(atMs, id || 'amendment').map(segment => segment.text);
    }
    state.pendingSegments.push({
      segmentId: id,
      text: normalized,
      effectiveText,
      intent: effectiveIntent,
      fingerprint,
      atMs,
    });
    state.lastSegmentAtMs = atMs;
    state.preview = effectiveText;
    return {
      accepted: true,
      final: true,
      committed: false,
      pending: true,
      preview: state.preview,
      effectiveText,
      intent: effectiveIntent,
      supersededSegments,
      atMs,
    };
  }

  function commitPending({ atMs } = {}) {
    if (!Number.isFinite(atMs)) {
      throw Object.assign(new Error('LIVE_SYNTHETIC_CLOCK_REQUIRED: commit requires finite atMs.'), {
        code: 'LIVE_SYNTHETIC_CLOCK_REQUIRED',
      });
    }
    if (state.pendingSegments.length === 0) {
      return { committed: false, reason: 'nothing_pending', atMs };
    }
    const pending = state.pendingSegments.splice(0);
    const text = pending.map(segment => segment.effectiveText).join(' ').replace(/\s+/g, ' ').trim();
    const intent = classify(text);
    const commitId = `utt-${++state.commitSeq}`;
    const record = {
      commitId,
      text,
      intent,
      segments: pending.map(segment => ({
        segmentId: segment.segmentId,
        text: segment.text,
        effectiveText: segment.effectiveText,
        atMs: segment.atMs,
      })),
      superseded: [],
      committedAt: atMs,
      appliedCount: 1,
      immediate: false,
    };
    state.committed.push(record);
    for (const segment of pending) state.committedFingerprints.add(segment.fingerprint);
    state.committedFingerprints.add(`${intent.kind}:${text}`);
    state.preview = '';
    return {
      committed: true,
      immediate: false,
      commitId,
      text,
      intent,
      appliedCount: 1,
      committedAt: atMs,
      segments: clone(record.segments),
      atMs,
    };
  }

  function tick({ atMs } = {}) {
    if (!Number.isFinite(atMs)) {
      throw Object.assign(new Error('LIVE_SYNTHETIC_CLOCK_REQUIRED: tick requires finite atMs.'), {
        code: 'LIVE_SYNTHETIC_CLOCK_REQUIRED',
      });
    }
    if (state.pendingSegments.length === 0) {
      return { committed: false, reason: 'nothing_pending', atMs };
    }
    const waitedMs = state.lastSegmentAtMs === null ? Infinity : atMs - state.lastSegmentAtMs;
    if (waitedMs < state.silenceCommitMs) {
      return { committed: false, reason: 'silence_threshold_not_met', waitedMs, thresholdMs: state.silenceCommitMs, atMs };
    }
    return commitPending({ atMs });
  }

  function flush({ atMs } = {}) {
    return commitPending({ atMs });
  }

  function getState() {
    return {
      silenceCommitMs: state.silenceCommitMs,
      preview: state.preview,
      pending: clone(state.pendingSegments),
      committed: clone(state.committed),
      superseded: clone(state.superseded),
      totalCommitted: state.committed.length,
      totalApplied: state.committed.reduce((total, record) => total + record.appliedCount, 0),
    };
  }

  return { ingestSegment, tick, flush, commitPending, getState };
}
