/**
 * Synthetic remote-stream adapter sample for AAP KR1.8 (REMOTE-01..04).
 *
 * This module is an offline, in-process test double. It never opens a socket,
 * never touches the local desktop input stack and never calls a real remote
 * device or AD service. Every action is routed to one explicit synthetic
 * session (`sessionId` / `deviceId`) and recorded in a per-session input log.
 *
 * Public concepts:
 *   - session: one remote stream target (android / windows / ...), with its own
 *     identityToken, epoch, permissions, surface transform, calculator state,
 *     frame counter, control owner and operation ledger.
 *   - observation: immutable snapshot of a delivered frame plus control points
 *     mapped into the current viewport. Actions must reference an observation;
 *     stale observations, old epochs, read-only/revoked/disconnected sessions,
 *     human-taken-over sessions and duplicate/unconfirmed operations are
 *     refused before any input is applied.
 *   - act: the only input path. Healthy writes require a newer frame after
 *     dispatch; frozen or delayed streams return effect=unknown/unconfirmed.
 */

import {
  CoordinateMappingError,
  createSurfaceTransform,
  describeTransform,
  deviceToViewport,
  viewportToDevice,
} from './coordinate-mapping.mjs';

export const REMOTE_ADAPTER_VERSION = '1.0.0';

export const CALCULATOR_KEY_ROWS = Object.freeze([
  Object.freeze(['#key-7', '#key-8', '#key-9', '#key-div']),
  Object.freeze(['#key-4', '#key-5', '#key-6', '#key-times']),
  Object.freeze(['#key-1', '#key-2', '#key-3', '#key-minus']),
  Object.freeze(['#key-0', '#key-dot', '#key-eq', '#key-plus']),
]);

const KEY_BY_SELECTOR = Object.freeze({
  '#key-0': { kind: 'digit', value: '0' },
  '#key-1': { kind: 'digit', value: '1' },
  '#key-2': { kind: 'digit', value: '2' },
  '#key-3': { kind: 'digit', value: '3' },
  '#key-4': { kind: 'digit', value: '4' },
  '#key-5': { kind: 'digit', value: '5' },
  '#key-6': { kind: 'digit', value: '6' },
  '#key-7': { kind: 'digit', value: '7' },
  '#key-8': { kind: 'digit', value: '8' },
  '#key-9': { kind: 'digit', value: '9' },
  '#key-dot': { kind: 'dot' },
  '#key-eq': { kind: 'equals' },
  '#key-plus': { kind: 'operator', value: '+' },
  '#key-minus': { kind: 'operator', value: '-' },
  '#key-times': { kind: 'operator', value: '*' },
  '#key-div': { kind: 'operator', value: '/' },
});

const PERMISSIONS = Object.freeze(['control', 'read_only', 'revoked']);
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function fail(code, message, extra = {}) {
  return { ok: false, error: { code, message }, ...extra };
}

function emptyMetrics() {
  return {
    observations: 0,
    readsCompleted: 0,
    inputsApplied: 0,
    inputsBySession: {},
    inputsRejected: 0,
    staleObservationRejected: 0,
    outOfOrderFramesDropped: 0,
    staleEpochFramesDropped: 0,
    letterboxRejected: 0,
    outsideViewportRejected: 0,
    coordinateTargetMismatchRejected: 0,
    noTargetRejected: 0,
    unknownSelectorRejected: 0,
    readOnlyRejected: 0,
    revokedRejected: 0,
    disconnectedRejected: 0,
    humanTakeoverRejected: 0,
    epochMismatchRejected: 0,
    crossDeviceRejected: 0,
    identityMismatchRejected: 0,
    duplicateOperationRejected: 0,
    reconciliationRequiredRejected: 0,
    expiredReplayBlocked: 0,
    pendingOpsInvalidated: 0,
    frozenUnconfirmed: 0,
    delayedUnconfirmed: 0,
    takeovers: 0,
    takeoversReleased: 0,
  };
}

export function createCalculatorLayout(screen) {
  const width = screen.width;
  const height = screen.height;
  const shortcut = Math.min(width, height);
  const pad = Math.max(8, Math.round(shortcut * 0.04));
  const displayHeight = Math.max(40, Math.round(height * 0.16));
  const displayRect = { x: pad, y: pad, width: width - 2 * pad, height: displayHeight };
  const gap = Math.max(4, Math.round(shortcut * 0.015));
  const gridTop = pad + displayHeight + pad;
  const cols = CALCULATOR_KEY_ROWS[0].length;
  const rows = CALCULATOR_KEY_ROWS.length;
  const gridHeight = height - gridTop - pad;
  const cellWidth = Math.floor((width - 2 * pad - gap * (cols - 1)) / cols);
  const cellHeight = Math.floor((gridHeight - gap * (rows - 1)) / rows);

  const controls = {};
  const addControl = (selector, kind, rect) => {
    controls[selector] = {
      selector,
      kind,
      rect: { ...rect },
      center: {
        x: rect.x + Math.floor(rect.width / 2),
        y: rect.y + Math.floor(rect.height / 2),
      },
    };
  };
  addControl('#display', 'field', displayRect);
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      addControl(CALCULATOR_KEY_ROWS[row][col], 'button', {
        x: pad + col * (cellWidth + gap),
        y: gridTop + row * (cellHeight + gap),
        width: cellWidth,
        height: cellHeight,
      });
    }
  }
  return controls;
}

function applyOperator(left, operator, right) {
  switch (operator) {
    case '+':
      return left + right;
    case '-':
      return left - right;
    case '*':
      return left * right;
    case '/':
      return right === 0 ? Number.NaN : left / right;
    default:
      return right;
  }
}

function createCalculatorState(initialDisplay) {
  let display = String(initialDisplay ?? '0');
  let buffer = display === '0' ? '' : display;
  let accumulator = null;
  let operator = null;

  return {
    click(selector) {
      const key = KEY_BY_SELECTOR[selector];
      if (!key) throw new Error(`Unknown calculator key: ${selector}`);
      const before = display;
      if (key.kind === 'digit') {
        buffer = buffer === '' ? key.value : buffer + key.value;
        display = buffer;
      } else if (key.kind === 'dot') {
        if (!buffer.includes('.')) {
          buffer = buffer === '' ? '0.' : `${buffer}.`;
          display = buffer;
        }
      } else if (key.kind === 'operator') {
        if (accumulator !== null && operator !== null && buffer !== '') {
          accumulator = applyOperator(accumulator, operator, Number(buffer));
        } else if (buffer !== '') {
          accumulator = Number(buffer);
        } else if (accumulator === null) {
          accumulator = Number.isFinite(Number(display)) ? Number(display) : 0;
        }
        operator = key.value;
        buffer = '';
        display = Number.isFinite(accumulator) ? String(accumulator) : 'ERROR';
      } else if (key.kind === 'equals') {
        if (accumulator !== null && operator !== null && buffer !== '') {
          const result = applyOperator(accumulator, operator, Number(buffer));
          display = Number.isFinite(result) ? String(result) : 'ERROR';
          accumulator = Number.isFinite(result) ? result : 0;
          operator = null;
          buffer = '';
        } else if (buffer !== '') {
          accumulator = Number(buffer);
          display = buffer;
          buffer = '';
        }
      }
      return { before, after: display };
    },
    setText(value) {
      const before = display;
      display = String(value);
      buffer = display;
      accumulator = null;
      operator = null;
      return { before, after: display };
    },
    readText(selector) {
      if (selector !== '#display') throw new Error(`Unknown text selector: ${selector}`);
      return display;
    },
  };
}

function parsePoint(point) {
  if (!point || typeof point !== 'object') return null;
  if (typeof point.x !== 'number' || typeof point.y !== 'number') return null;
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  return { x: point.x, y: point.y };
}

function normalizeTransform(screen, surface = {}) {
  const viewport = surface.viewport ?? { width: screen.width, height: screen.height };
  return createSurfaceTransform({
    deviceSize: screen,
    ...(surface.crop !== undefined ? { crop: surface.crop } : {}),
    rotation: surface.rotation ?? 0,
    viewport,
  });
}

function parseAction(action) {
  if (!action || typeof action !== 'object') return fail('INVALID_ACTION', 'action 必须是对象');
  const type = action.type;
  if (!['read_text', 'click', 'set_text'].includes(type)) {
    return fail('INVALID_ACTION', 'action.type 必须是 read_text、click 或 set_text');
  }
  if (type === 'read_text') {
    if (typeof action.selector !== 'string' || action.selector.length === 0) {
      return fail('INVALID_ACTION', 'read_text 需要非空 selector');
    }
    return { ok: true, action: { type, selector: action.selector } };
  }
  if (type === 'set_text') {
    if (typeof action.selector !== 'string' || action.selector.length === 0) {
      return fail('INVALID_ACTION', 'set_text 需要非空 selector');
    }
    if (typeof action.value !== 'string') {
      return fail('INVALID_ACTION', 'set_text 需要字符串 value');
    }
    return { ok: true, action: { type, selector: action.selector, value: action.value } };
  }
  const hasSelector = action.selector !== undefined && action.selector !== null;
  const hasPoint = action.point !== undefined && action.point !== null;
  if (!hasSelector && !hasPoint) return fail('INVALID_ACTION', 'click 需要 selector 或视口坐标 point');
  if (hasSelector && (typeof action.selector !== 'string' || action.selector.length === 0)) {
    return fail('INVALID_ACTION', 'click 的 selector 必须是非空字符串');
  }
  if (hasPoint && !parsePoint(action.point)) {
    return fail('INVALID_ACTION', 'click 的 point 需要有限数 x/y');
  }
  return {
    ok: true,
    action: {
      type,
      selector: hasSelector ? action.selector : null,
      ...(hasPoint ? { point: parsePoint(action.point) } : {}),
    },
  };
}

export function createSyntheticRemoteAdapter() {
  const sessions = new Map();
  const observations = new Map();
  const metrics = emptyMetrics();
  const events = [];
  let eventSeq = 0;
  const nonReplayableSince = new Map();

  function makeFrame(session, frameSeq) {
    return {
      frameSeq,
      surfaceVersion: session.surfaceVersion,
      epoch: session.epoch,
      display: session.calculator.readText('#display'),
      inputCount: session.inputLog.length,
    };
  }

  function sessionSummary(session) {
    return {
      sessionId: session.sessionId,
      targetId: session.targetId,
      deviceId: session.deviceId,
      platform: session.platform,
      app: session.app,
      title: session.title,
      connection: session.connection,
      permission: session.permission,
      epoch: session.epoch,
      instanceToken: session.instanceToken,
      frameSeq: session.frameSeq,
      deliveredFrameSeq: session.deliveredFrame ? session.deliveredFrame.frameSeq : 0,
      surfaceVersion: session.surfaceVersion,
      controlVersion: session.controlVersion,
      controlOwner: { ...session.controlOwner },
      frozen: session.frozen,
      deliveryPaused: session.deliveryPaused,
      viewport: { ...session.transform.viewport },
    };
  }

  function resolveObservationRef(ref) {
    if (typeof ref === 'string') return observations.get(ref) || null;
    if (ref && typeof ref === 'object' && typeof ref.observationId === 'string') {
      return observations.get(ref.observationId) || null;
    }
    return null;
  }

  function registerSession(spec = {}) {
    if (!spec || typeof spec !== 'object') return fail('INVALID_ARGS', '注册会话需要对象');
    const sessionId = spec.sessionId;
    if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) {
      return fail('INVALID_SESSION_ID', 'sessionId 必须是 1-64 位字母/数字/._-');
    }
    if (sessions.has(sessionId)) return fail('DUPLICATE_SESSION', `会话已存在：${sessionId}`);
    const screen = spec.screen;
    if (!screen || typeof screen !== 'object'
        || !Number.isFinite(screen.width) || !Number.isFinite(screen.height)
        || screen.width <= 0 || screen.height <= 0) {
      return fail('INVALID_SCREEN', 'screen 必须是宽高为正的有限数对象');
    }
    if (typeof spec.platform !== 'string' || spec.platform.length === 0) {
      return fail('INVALID_PLATFORM', 'platform 必须是非空字符串');
    }
    let transform;
    try {
      transform = normalizeTransform(screen, spec.surface ?? {});
    } catch (error) {
      if (error instanceof CoordinateMappingError) {
        return fail('INVALID_SURFACE', error.message, { cause: error.code });
      }
      throw error;
    }
    const permission = spec.permission ?? 'control';
    if (!PERMISSIONS.includes(permission)) {
      return fail('INVALID_PERMISSION', `permission 必须是 ${PERMISSIONS.join('/')} 之一`);
    }
    const session = {
      sessionId,
      targetId: `remote_${sessionId}`,
      deviceId: `${spec.platform}-${sessionId}`,
      platform: spec.platform,
      app: typeof spec.app === 'string' && spec.app ? spec.app : 'calculator',
      title: typeof spec.title === 'string' && spec.title ? spec.title : `Remote ${spec.platform} ${sessionId}`,
      screen: { width: screen.width, height: screen.height },
      identityToken: typeof spec.identityToken === 'string' ? spec.identityToken : `identity-${sessionId}`,
      permission,
      connection: 'connected',
      epoch: 0,
      instanceToken: `inst_${sessionId}_e0`,
      surfaceVersion: 1,
      frameSeq: 1,
      controlVersion: 0,
      controlOwner: { kind: 'agent', agentId: 'aap' },
      frozen: false,
      deliveryPaused: false,
      queuedFrames: [],
      controls: createCalculatorLayout(screen),
      calculator: createCalculatorState(spec.initialDisplay),
      transform,
      inputLog: [],
      humanInputLog: [],
      operationLedger: new Map(),
      pendingOperations: [],
      observationCounter: 0,
      deliveredFrame: null,
    };
    session.deliveredFrame = makeFrame(session, session.frameSeq);
    sessions.set(sessionId, session);
    return { ok: true, session: sessionSummary(session) };
  }

  function observe(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return fail('SESSION_NOT_FOUND', `会话不存在：${sessionId}`);
    if (session.connection !== 'connected') return fail('SESSION_DISCONNECTED', `会话已断连：${sessionId}`);
    const controls = [];
    for (const control of Object.values(session.controls)) {
      const mapped = deviceToViewport(session.transform, control.center);
      if (!mapped.ok) continue;
      controls.push({
        selector: control.selector,
        kind: control.kind,
        point: mapped.viewport,
      });
    }
    const observationId = `${sessionId}_obs_${++session.observationCounter}`;
    const observation = {
      observationId,
      sessionId: session.sessionId,
      targetId: session.targetId,
      deviceId: session.deviceId,
      platform: session.platform,
      app: session.app,
      instanceToken: session.instanceToken,
      epoch: session.epoch,
      controlVersion: session.controlVersion,
      frameSeq: session.deliveredFrame.frameSeq,
      surfaceVersion: session.surfaceVersion,
      viewport: { ...session.transform.viewport },
      layout: describeTransform(session.transform),
      frame: { ...session.deliveredFrame },
      controls,
    };
    observations.set(observationId, {
      observation,
      sessionId,
      transform: session.transform,
    });
    metrics.observations += 1;
    return { ok: true, ...clone(observation) };
  }

  function rejection(observation, code, message, extra = {}) {
    return {
      ok: false,
      effect: 'not_dispatched',
      confirmed: false,
      completed: false,
      operationId: extra.operationId ?? null,
      sessionId: observation?.sessionId ?? null,
      error: { code, message },
    };
  }

  function hitTest(session, devicePoint) {
    for (const control of Object.values(session.controls)) {
      if (control.kind !== 'button') continue;
      const { rect } = control;
      if (devicePoint.x >= rect.x && devicePoint.x <= rect.x + rect.width
          && devicePoint.y >= rect.y && devicePoint.y <= rect.y + rect.height) {
        return control;
      }
    }
    return null;
  }

  function invalidatePending(session, reason) {
    if (session.pendingOperations.length === 0) return [];
    const ids = [];
    for (const pending of session.pendingOperations) {
      pending.status = 'invalidated';
      pending.reason = reason;
      ids.push(pending.operationId);
      const key = `${session.sessionId}:${pending.operationId}`;
      session.operationLedger.set(pending.operationId, {
        ...(session.operationLedger.get(pending.operationId) || {}),
        status: 'invalidated',
        reason,
      });
      nonReplayableSince.set(key, ++eventSeq);
    }
    session.pendingOperations = [];
    metrics.pendingOpsInvalidated += ids.length;
    return ids;
  }

  function dispatchResult(observation, session, operationId, actionType, selector, devicePoint, before, after) {
    metrics.inputsApplied += 1;
    metrics.inputsBySession[session.sessionId] = (metrics.inputsBySession[session.sessionId] || 0) + 1;
    const appliedSeq = ++eventSeq;
    const key = `${session.sessionId}:${operationId}`;
    const entry = {
      appliedSeq,
      opKey: key,
      sessionId: session.sessionId,
      observationSessionId: observation.sessionId,
      deviceId: session.deviceId,
      targetId: session.targetId,
      platform: session.platform,
      targetKind: 'remote-session',
      operationId,
      actionType,
      selector,
      devicePoint: devicePoint ? { ...devicePoint } : null,
      before,
      after,
      observationFrameSeq: observation.frameSeq,
      appliedAgainstFrameSeq: session.deliveredFrame.frameSeq,
      controlOwner: { ...session.controlOwner },
    };
    session.inputLog.push(entry);
    events.push({
      seq: ++eventSeq,
      type: 'write_applied',
      sessionId: session.sessionId,
      targetId: session.targetId,
      operationId,
      actionType,
      selector,
    });

    const result = {
      selector,
      before,
      after,
      devicePoint: devicePoint ? { ...devicePoint } : null,
      targetKind: 'remote-session',
    };

    if (session.frozen) {
      session.pendingOperations.push({
        operationId,
        actionType,
        selector,
        status: 'unconfirmed',
        reason: 'frozen',
        frameBeforeSeq: session.deliveredFrame.frameSeq,
        appliedSeq,
      });
      session.operationLedger.set(operationId, { status: 'unconfirmed', actionType, selector, reason: 'frozen', appliedSeq });
      nonReplayableSince.set(key, ++eventSeq);
      metrics.frozenUnconfirmed += 1;
      return {
        ok: false,
        effect: 'unknown',
        confirmed: false,
        unconfirmed: true,
        completed: false,
        operationId,
        sessionId: session.sessionId,
        frameBeforeSeq: session.deliveredFrame.frameSeq,
        observedFrameSeq: session.deliveredFrame.frameSeq,
        surfaceVersion: session.surfaceVersion,
        error: {
          code: 'FRAME_UNCONFIRMED',
          message: '远端画面流已冻结；输入已转发，但无新画面确认效果。',
          reason: 'frozen',
        },
        result: { ...result, frameSeq: session.deliveredFrame.frameSeq },
      };
    }

    if (session.deliveryPaused) {
      session.frameSeq += 1;
      const frame = makeFrame(session, session.frameSeq);
      session.queuedFrames.push(frame);
      session.pendingOperations.push({
        operationId,
        actionType,
        selector,
        status: 'unconfirmed',
        reason: 'delayed',
        frameBeforeSeq: session.deliveredFrame.frameSeq,
        appliedSeq,
      });
      session.operationLedger.set(operationId, { status: 'unconfirmed', actionType, selector, reason: 'delayed', appliedSeq });
      nonReplayableSince.set(key, ++eventSeq);
      metrics.delayedUnconfirmed += 1;
      return {
        ok: false,
        effect: 'unknown',
        confirmed: false,
        unconfirmed: true,
        completed: false,
        operationId,
        sessionId: session.sessionId,
        frameBeforeSeq: session.deliveredFrame.frameSeq,
        observedFrameSeq: session.deliveredFrame.frameSeq,
        surfaceVersion: session.surfaceVersion,
        error: {
          code: 'FRAME_UNCONFIRMED',
          message: '新画面帧尚未送达；输入已转发，但当前无法确认效果。',
          reason: 'delayed',
        },
        result: { ...result, frameSeq: session.deliveredFrame.frameSeq },
      };
    }

    session.frameSeq += 1;
    session.deliveredFrame = makeFrame(session, session.frameSeq);
    session.operationLedger.set(operationId, { status: 'applied', actionType, selector, appliedSeq });
    const frameAfterSeq = session.deliveredFrame.frameSeq;
    return {
      ok: true,
      effect: 'applied',
      confirmed: true,
      completed: true,
      operationId,
      sessionId: session.sessionId,
      frameBeforeSeq: observation.frameSeq,
      observedFrameSeq: frameAfterSeq,
      frameAfterSeq,
      surfaceVersion: session.surfaceVersion,
      result: { ...result, frameSeq: frameAfterSeq },
    };
  }

  function act(params = {}) {
    if (!params || typeof params !== 'object') return rejection(null, 'INVALID_ARGS', 'act 需要对象参数');
    const observationEntry = resolveObservationRef(params.observationId)
      || resolveObservationRef(params.observation);
    if (!observationEntry) return rejection(null, 'OBSERVATION_NOT_FOUND', '观察不存在或已失效');
    const { observation } = observationEntry;
    const session = sessions.get(observation.sessionId);
    if (!session) return rejection(observation, 'OBSERVATION_NOT_FOUND', `会话不存在：${observation.sessionId}`);
    const operationId = params.operationId;
    if (typeof operationId !== 'string' || operationId.length === 0) {
      metrics.inputsRejected += 1;
      return rejection(observation, 'INVALID_OPERATION_ID', 'operationId 必须是非空字符串');
    }
    const rejectWithMetric = (metricKey, code, message) => {
      metrics.inputsRejected += 1;
      if (metricKey && metricKey in metrics) metrics[metricKey] += 1;
      return rejection(observation, code, message, { operationId });
    };

    if (params.sessionId !== undefined && params.sessionId !== observation.sessionId) {
      return rejectWithMetric('crossDeviceRejected', 'CROSS_DEVICE_TARGET',
        `观察属于 ${observation.sessionId}，不能派发到 ${params.sessionId}`);
    }
    if (observation.deviceId !== session.deviceId || observation.targetId !== session.targetId) {
      return rejectWithMetric('crossDeviceRejected', 'CROSS_DEVICE_TARGET', '观察目标与当前会话不一致');
    }

    const ledger = session.operationLedger.get(operationId);
    if (ledger) {
      if (ledger.status === 'applied') {
        return rejectWithMetric('duplicateOperationRejected', 'OPERATION_ALREADY_APPLIED',
          `operationId 已应用，拒绝重放：${operationId}`);
      }
      if (ledger.status === 'unconfirmed' || ledger.status === 'invalidated') {
        if (ledger.status === 'invalidated') metrics.expiredReplayBlocked += 1;
        return rejectWithMetric('reconciliationRequiredRejected', 'RECONCILIATION_REQUIRED',
          `操作 ${operationId} 处于 ${ledger.status} 状态，必须先对账，禁止重放`);
      }
    }

    const parsed = parseAction(params.action);
    if (!parsed.ok) return rejectWithMetric(null, parsed.error.code, parsed.error.message);
    const action = parsed.action;
    const isWrite = action.type !== 'read_text';

    if (observation.epoch !== session.epoch) {
      return rejectWithMetric('epochMismatchRejected', 'SESSION_EPOCH_MISMATCH',
        '观察来自旧会话纪元，重连后的新会话必须重新观察');
    }
    if (session.connection !== 'connected') {
      return rejectWithMetric('disconnectedRejected', 'SESSION_DISCONNECTED', `会话已断连：${session.sessionId}`);
    }
    if (isWrite) {
      if (session.permission === 'read_only') {
        return rejectWithMetric('readOnlyRejected', 'PERMISSION_READ_ONLY', '只读连接不允许定向输入');
      }
      if (session.permission === 'revoked') {
        return rejectWithMetric('revokedRejected', 'PERMISSION_REVOKED', '控制权限已被撤销，拒绝新输入');
      }
      if (session.controlOwner.kind !== 'agent') {
        return rejectWithMetric('humanTakeoverRejected', 'CONTROL_HUMAN_TAKEOVER', '远端已被人工接管，代理输入被拒绝');
      }
    }
    if (observation.frameSeq !== session.deliveredFrame.frameSeq
        || observation.surfaceVersion !== session.surfaceVersion
        || observation.controlVersion !== session.controlVersion) {
      return rejectWithMetric('staleObservationRejected', 'STALE_OBSERVATION',
        '观察已过期：画面帧、屏幕变换或控制权已变化，请重新观察');
    }

    if (action.type === 'read_text') {
      if (!session.controls[action.selector]) {
        return rejectWithMetric('unknownSelectorRejected', 'UNKNOWN_SELECTOR', `未知选择器：${action.selector}`);
      }
      const value = session.calculator.readText(action.selector);
      session.operationLedger.set(operationId, { status: 'applied', actionType: 'read_text', selector: action.selector });
      metrics.readsCompleted += 1;
      return {
        ok: true,
        effect: 'not_dispatched',
        confirmed: true,
        completed: true,
        operationId,
        sessionId: session.sessionId,
        frameBeforeSeq: observation.frameSeq,
        observedFrameSeq: session.deliveredFrame.frameSeq,
        surfaceVersion: session.surfaceVersion,
        result: {
          selector: action.selector,
          value,
          frameSeq: session.deliveredFrame.frameSeq,
        },
      };
    }

    if (action.type === 'set_text') {
      if (action.selector !== '#display' || !session.controls['#display']) {
        return rejectWithMetric('unknownSelectorRejected', 'UNKNOWN_SELECTOR',
          `只有 #display 支持 set_text：${action.selector}`);
      }
      const outcome = session.calculator.setText(action.value);
      return dispatchResult(observation, session, operationId, 'set_text', '#display', null, outcome.before, outcome.after);
    }

    let targetSelector = action.selector;
    let devicePoint = null;
    let explicitPoint = null;
    if (action.point) {
      explicitPoint = action.point;
    } else {
      const visible = observation.controls.find(control => control.selector === action.selector);
      const deviceControl = session.controls[action.selector];
      if (!deviceControl || deviceControl.kind !== 'button' || !visible) {
        return rejectWithMetric('unknownSelectorRejected', 'UNKNOWN_SELECTOR',
          `当前画面不存在可点击控件：${action.selector}`);
      }
      explicitPoint = visible.point;
    }

    const mapped = viewportToDevice(observationEntry.transform, explicitPoint);
    if (!mapped.ok) {
      if (mapped.error.code === 'POINT_IN_LETTERBOX') {
        return rejectWithMetric('letterboxRejected', 'POINT_IN_LETTERBOX', mapped.error.message);
      }
      if (mapped.error.code === 'POINT_OUTSIDE_VIEWPORT') {
        return rejectWithMetric('outsideViewportRejected', 'POINT_OUTSIDE_VIEWPORT', mapped.error.message);
      }
      return rejectWithMetric(null, mapped.error.code, mapped.error.message);
    }
    devicePoint = mapped.rounded;

    const hit = hitTest(session, devicePoint);
    if (action.point) {
      if (!hit) {
        return rejectWithMetric('noTargetRejected', 'NO_TARGET_AT_POINT',
          `视口点映射到设备点 (${devicePoint.x}, ${devicePoint.y}) 后未命中任何控件`);
      }
      targetSelector = hit.selector;
    } else if (!hit || hit.selector !== targetSelector) {
      return rejectWithMetric('coordinateTargetMismatchRejected', 'COORDINATE_TARGET_MISMATCH',
        `坐标映射落点 (${devicePoint.x}, ${devicePoint.y}) 未命中期望控件 ${targetSelector}`);
    }

    const clickOutcome = session.calculator.click(targetSelector);
    return dispatchResult(observation, session, operationId, 'click', targetSelector, devicePoint,
      clickOutcome.before, clickOutcome.after);
  }

  function emitFrame(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return fail('SESSION_NOT_FOUND', `会话不存在：${sessionId}`);
    if (session.connection !== 'connected') return fail('SESSION_DISCONNECTED', `会话已断连：${sessionId}`);
    if (session.frozen) {
      return { ok: true, frozen: true, frameSeq: session.deliveredFrame.frameSeq };
    }
    session.frameSeq += 1;
    const frame = makeFrame(session, session.frameSeq);
    if (session.deliveryPaused) {
      session.queuedFrames.push(frame);
      return {
        ok: true,
        queued: true,
        frameSeq: frame.frameSeq,
        deliveredFrameSeq: session.deliveredFrame.frameSeq,
      };
    }
    session.deliveredFrame = frame;
    return { ok: true, frameSeq: frame.frameSeq, frame: { ...frame } };
  }

  function deliverFrame(sessionId, frame) {
    const session = sessions.get(sessionId);
    if (!session) return fail('SESSION_NOT_FOUND', `会话不存在：${sessionId}`);
    if (session.connection !== 'connected') return fail('SESSION_DISCONNECTED', `会话已断连：${sessionId}`);
    if (!frame || typeof frame !== 'object' || !Number.isInteger(frame.frameSeq) || frame.frameSeq <= 0) {
      return fail('INVALID_FRAME', 'frame 需要正整数 frameSeq');
    }
    if (frame.epoch !== undefined && frame.epoch !== session.epoch) {
      metrics.staleEpochFramesDropped += 1;
      return fail('STALE_EPOCH_FRAME_DROPPED', `旧纪元帧被丢弃：epoch=${frame.epoch}`);
    }
    if (frame.frameSeq <= session.deliveredFrame.frameSeq) {
      metrics.outOfOrderFramesDropped += 1;
      return fail('OUT_OF_ORDER_FRAME_DROPPED',
        `乱序旧帧被丢弃：收到 ${frame.frameSeq}，当前 ${session.deliveredFrame.frameSeq}`);
    }
    const next = {
      frameSeq: frame.frameSeq,
      surfaceVersion: frame.surfaceVersion ?? session.surfaceVersion,
      epoch: session.epoch,
      display: typeof frame.display === 'string' ? frame.display : session.calculator.readText('#display'),
      inputCount: Number.isInteger(frame.inputCount) ? frame.inputCount : session.inputLog.length,
    };
    session.frameSeq = Math.max(session.frameSeq, next.frameSeq);
    session.deliveredFrame = next;
    return { ok: true, frameSeq: next.frameSeq, frame: { ...next } };
  }

  function setFrameDeliveryPaused(sessionId, paused) {
    const session = sessions.get(sessionId);
    if (!session) return fail('SESSION_NOT_FOUND', `会话不存在：${sessionId}`);
    session.deliveryPaused = Boolean(paused);
    return { ok: true, deliveryPaused: session.deliveryPaused, queuedFrames: session.queuedFrames.length };
  }

  function flushQueuedFrames(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return fail('SESSION_NOT_FOUND', `会话不存在：${sessionId}`);
    const queued = session.queuedFrames.slice().sort((a, b) => a.frameSeq - b.frameSeq);
    session.queuedFrames = [];
    let delivered = 0;
    let dropped = 0;
    for (const frame of queued) {
      const res = deliverFrame(sessionId, frame);
      if (res.ok) delivered += 1;
      else dropped += 1;
    }
    return { ok: true, delivered, dropped, deliveredFrameSeq: session.deliveredFrame.frameSeq };
  }

  function markFrameFrozen(sessionId, frozen) {
    const session = sessions.get(sessionId);
    if (!session) return fail('SESSION_NOT_FOUND', `会话不存在：${sessionId}`);
    session.frozen = Boolean(frozen);
    return { ok: true, frozen: session.frozen, frameSeq: session.deliveredFrame.frameSeq };
  }

  function setSurface(sessionId, surface) {
    const session = sessions.get(sessionId);
    if (!session) return fail('SESSION_NOT_FOUND', `会话不存在：${sessionId}`);
    if (session.connection !== 'connected') return fail('SESSION_DISCONNECTED', `会话已断连：${sessionId}`);
    let transform;
    try {
      transform = normalizeTransform(session.screen, surface ?? {});
    } catch (error) {
      if (error instanceof CoordinateMappingError) {
        return fail('INVALID_SURFACE', error.message, { cause: error.code });
      }
      throw error;
    }
    session.transform = transform;
    session.surfaceVersion += 1;
    session.frameSeq += 1;
    session.deliveredFrame = makeFrame(session, session.frameSeq);
    return {
      ok: true,
      surfaceVersion: session.surfaceVersion,
      frameSeq: session.frameSeq,
      layout: describeTransform(transform),
    };
  }

  function setPermission(sessionId, permission) {
    const session = sessions.get(sessionId);
    if (!session) return fail('SESSION_NOT_FOUND', `会话不存在：${sessionId}`);
    if (!PERMISSIONS.includes(permission)) {
      return fail('INVALID_PERMISSION', `permission 必须是 ${PERMISSIONS.join('/')} 之一`);
    }
    session.permission = permission;
    const invalidatedOperations = permission === 'control'
      ? []
      : invalidatePending(session, `permission_${permission}`);
    return { ok: true, permission, invalidatedOperations };
  }

  function disconnectSession(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return fail('SESSION_NOT_FOUND', `会话不存在：${sessionId}`);
    if (session.connection === 'disconnected') {
      return { ok: true, state: 'disconnected', invalidatedOperations: [] };
    }
    session.connection = 'disconnected';
    const invalidatedOperations = invalidatePending(session, 'disconnected');
    return { ok: true, state: 'disconnected', invalidatedOperations };
  }

  function reconnectSession(sessionId, options = {}) {
    const session = sessions.get(sessionId);
    if (!session) return fail('SESSION_NOT_FOUND', `会话不存在：${sessionId}`);
    if (session.connection !== 'disconnected') {
      return fail('NOT_DISCONNECTED', `会话当前未断连：${sessionId}`);
    }
    if (options.identityToken !== session.identityToken) {
      metrics.identityMismatchRejected += 1;
      return fail('IDENTITY_MISMATCH', '重连身份校验失败：identityToken 不匹配');
    }
    const permission = options.permission ?? session.permission;
    if (!PERMISSIONS.includes(permission)) {
      return fail('INVALID_PERMISSION', `permission 必须是 ${PERMISSIONS.join('/')} 之一`);
    }
    const invalidatedOperations = invalidatePending(session, 'reconnect');
    session.connection = 'connected';
    session.epoch += 1;
    session.instanceToken = `inst_${session.sessionId}_e${session.epoch}`;
    session.permission = permission;
    session.frozen = false;
    session.deliveryPaused = false;
    session.queuedFrames = [];
    session.controlOwner = { kind: 'agent', agentId: 'aap' };
    session.controlVersion += 1;
    session.frameSeq += 1;
    session.deliveredFrame = makeFrame(session, session.frameSeq);
    return {
      ok: true,
      sessionId: session.sessionId,
      epoch: session.epoch,
      instanceToken: session.instanceToken,
      permission,
      identityVerified: true,
      identityToken: session.identityToken,
      surfaceVersion: session.surfaceVersion,
      frameSeq: session.deliveredFrame.frameSeq,
      frame: { ...session.deliveredFrame },
      invalidatedOperations,
    };
  }

  function takeoverSession(sessionId, options = {}) {
    const session = sessions.get(sessionId);
    if (!session) return fail('SESSION_NOT_FOUND', `会话不存在：${sessionId}`);
    if (session.connection !== 'connected') return fail('SESSION_DISCONNECTED', `会话已断连：${sessionId}`);
    const humanId = typeof options.humanId === 'string' && options.humanId ? options.humanId : 'human-operator';
    if (session.controlOwner.kind === 'human') {
      if (session.controlOwner.humanId === humanId) {
        return { ok: true, controlOwner: { ...session.controlOwner }, controlVersion: session.controlVersion };
      }
      return fail('CONTROL_ALREADY_TAKEN', `会话已被 ${session.controlOwner.humanId} 接管`);
    }
    session.controlOwner = { kind: 'human', humanId };
    session.controlVersion += 1;
    metrics.takeovers += 1;
    return { ok: true, controlOwner: { ...session.controlOwner }, controlVersion: session.controlVersion };
  }

  function humanAct(sessionId, action = {}) {
    const session = sessions.get(sessionId);
    if (!session) return fail('SESSION_NOT_FOUND', `会话不存在：${sessionId}`);
    if (session.connection !== 'connected') return fail('SESSION_DISCONNECTED', `会话已断连：${sessionId}`);
    if (session.controlOwner.kind !== 'human') {
      return fail('NOT_TAKEN_OVER', `会话未由人工接管：${sessionId}`);
    }
    if (!action || typeof action !== 'object' || typeof action.type !== 'string') {
      return fail('INVALID_ACTION', 'humanAct 需要包含 type 的 action 对象');
    }
    let selector;
    let before;
    let after;
    if (action.type === 'click') {
      if (typeof action.selector !== 'string'
          || !session.controls[action.selector]
          || session.controls[action.selector].kind !== 'button') {
        return fail('UNKNOWN_SELECTOR', `当前画面不存在可点击控件：${action.selector}`);
      }
      selector = action.selector;
      const outcome = session.calculator.click(selector);
      before = outcome.before;
      after = outcome.after;
    } else if (action.type === 'set_text') {
      if (action.selector !== '#display' || !session.controls['#display']) {
        return fail('UNKNOWN_SELECTOR', `只有 #display 支持 set_text：${action.selector}`);
      }
      if (typeof action.value !== 'string') return fail('INVALID_ACTION', 'set_text 需要字符串 value');
      selector = '#display';
      const outcome = session.calculator.setText(action.value);
      before = outcome.before;
      after = outcome.after;
    } else if (action.type === 'read_text') {
      if (typeof action.selector !== 'string' || !session.controls[action.selector]) {
        return fail('UNKNOWN_SELECTOR', `未知选择器：${action.selector}`);
      }
      return {
        ok: true,
        effect: 'not_dispatched',
        result: { selector: action.selector, value: session.calculator.readText(action.selector) },
      };
    } else {
      return fail('INVALID_ACTION', `humanAct 不支持动作类型：${action.type}`);
    }

    session.frameSeq += 1;
    const entry = {
      sessionId: session.sessionId,
      humanId: session.controlOwner.humanId,
      actionType: action.type,
      selector,
      before,
      after,
      frameSeq: session.frameSeq,
    };
    session.humanInputLog.push(entry);
    events.push({
      seq: ++eventSeq,
      type: 'human_input_applied',
      sessionId: session.sessionId,
      humanId: session.controlOwner.humanId,
      actionType: action.type,
      selector,
    });
    return {
      ok: true,
      effect: 'applied',
      confirmed: true,
      sessionId: session.sessionId,
      humanId: session.controlOwner.humanId,
      frameSeq: session.frameSeq,
      result: { ...entry, targetKind: 'human-input' },
    };
  }

  function releaseTakeover(sessionId, options = {}) {
    const session = sessions.get(sessionId);
    if (!session) return fail('SESSION_NOT_FOUND', `会话不存在：${sessionId}`);
    if (session.connection !== 'connected') return fail('SESSION_DISCONNECTED', `会话已断连：${sessionId}`);
    if (session.controlOwner.kind !== 'human') {
      return fail('NOT_TAKEN_OVER', `会话未被人工接管：${sessionId}`);
    }
    if (typeof options.humanId === 'string' && options.humanId !== session.controlOwner.humanId) {
      return fail('TAKEOVER_OWNER_MISMATCH', `只能由接管人 ${session.controlOwner.humanId} 交还控制权`);
    }
    session.controlOwner = { kind: 'agent', agentId: 'aap' };
    session.controlVersion += 1;
    session.frameSeq += 1;
    session.deliveredFrame = makeFrame(session, session.frameSeq);
    metrics.takeoversReleased += 1;
    return {
      ok: true,
      controlOwner: { ...session.controlOwner },
      controlVersion: session.controlVersion,
      frameSeq: session.deliveredFrame.frameSeq,
    };
  }

  function resolveMapEntry(observationId) {
    const entry = resolveObservationRef(observationId);
    if (!entry) return fail('OBSERVATION_NOT_FOUND', '观察不存在或已失效');
    return { ok: true, entry };
  }

  function mapObservationPointToDevice(observationId, point) {
    const resolved = resolveMapEntry(observationId);
    if (!resolved.ok) return resolved;
    return viewportToDevice(resolved.entry.transform, point);
  }

  function mapDevicePointToObservation(observationId, point) {
    const resolved = resolveMapEntry(observationId);
    if (!resolved.ok) return resolved;
    return deviceToViewport(resolved.entry.transform, point);
  }

  function getSession(sessionId) {
    const session = sessions.get(sessionId);
    return session ? sessionSummary(session) : null;
  }

  function listSessions() {
    return [...sessions.values()].map(sessionSummary);
  }

  function getDeviceState(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return null;
    const controls = {};
    for (const [selector, control] of Object.entries(session.controls)) {
      controls[selector] = clone(control);
    }
    return {
      sessionId: session.sessionId,
      targetId: session.targetId,
      deviceId: session.deviceId,
      platform: session.platform,
      identityToken: session.identityToken,
      connection: session.connection,
      permission: session.permission,
      epoch: session.epoch,
      instanceToken: session.instanceToken,
      frameSeq: session.frameSeq,
      surfaceVersion: session.surfaceVersion,
      controlVersion: session.controlVersion,
      controlOwner: { ...session.controlOwner },
      frozen: session.frozen,
      deliveryPaused: session.deliveryPaused,
      queuedFrames: clone(session.queuedFrames),
      deliveredFrame: session.deliveredFrame ? { ...session.deliveredFrame } : null,
      pendingOperations: clone(session.pendingOperations),
      controls,
      inputCount: session.inputLog.length,
    };
  }

  function getOperation(sessionId, operationId) {
    const session = sessions.get(sessionId);
    if (!session) return null;
    const record = session.operationLedger.get(operationId);
    return record ? { ...record } : null;
  }

  function getInputLog(sessionId) {
    const session = sessions.get(sessionId);
    return session ? clone(session.inputLog) : [];
  }

  function getHumanInputLog(sessionId) {
    const session = sessions.get(sessionId);
    return session ? clone(session.humanInputLog) : [];
  }

  function auditInputLogs() {
    const all = [];
    for (const session of sessions.values()) all.push(...session.inputLog);
    const counts = new Map();
    for (const entry of all) {
      const key = `${entry.sessionId}:${entry.operationId}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    let duplicateInputApplied = 0;
    for (const count of counts.values()) duplicateInputApplied += Math.max(0, count - 1);
    const expiredActionReplays = all.filter(entry => (
      nonReplayableSince.has(entry.opKey) && entry.appliedSeq > nonReplayableSince.get(entry.opKey)
    )).length;
    const crossDeviceMisroutes = all.filter(entry => {
      const session = sessions.get(entry.sessionId);
      return !session
        || entry.deviceId !== session.deviceId
        || entry.targetId !== session.targetId
        || entry.targetKind !== 'remote-session'
        || entry.observationSessionId !== entry.sessionId;
    }).length;
    const localInputs = all.filter(entry => (
      !entry.sessionId || !sessions.has(entry.sessionId) || entry.targetKind !== 'remote-session'
    )).length;
    const staleFrameActionsApplied = all.filter(entry => (
      entry.observationFrameSeq !== entry.appliedAgainstFrameSeq
    )).length;
    const unapprovedTakeoverInputs = all.filter(entry => entry.controlOwner?.kind !== 'agent').length;
    return {
      totalInputs: all.length,
      expiredActionReplays,
      crossDeviceMisroutes,
      localInputs,
      staleFrameActionsApplied,
      duplicateInputApplied,
      unapprovedTakeoverInputs,
      inputsBySession: { ...metrics.inputsBySession },
    };
  }

  function eventsList() {
    return events.map(event => ({ ...event }));
  }

  function metricsSnapshot() {
    return clone(metrics);
  }

  return {
    version: REMOTE_ADAPTER_VERSION,
    registerSession,
    listSessions,
    getSession,
    observe,
    act,
    mapObservationPointToDevice,
    mapDevicePointToObservation,
    emitFrame,
    deliverFrame,
    setFrameDeliveryPaused,
    flushQueuedFrames,
    markFrameFrozen,
    setSurface,
    setPermission,
    disconnectSession,
    reconnectSession,
    takeoverSession,
    humanAct,
    releaseTakeover,
    getDeviceState,
    getOperation,
    getInputLog,
    getHumanInputLog,
    auditInputLogs,
    events: eventsList,
    metrics: metricsSnapshot,
  };
}
