import { computeActionFingerprint, evaluatePolicyGate, openStateKernel } from '../shared/state-kernel.mjs';

export const HUMAN_INTERRUPT_THRESHOLD_PX = 180;

export function isAppRestrictionEnabled(env = process.env) {
  const flag = String(env?.AAP_RESTRICT_APPS ?? '').trim().toLowerCase();
  if (flag === '1' || flag === 'true') return true;
  const profile = String(env?.AAP_SECURITY_PROFILE ?? '').trim().toLowerCase();
  return profile === 'strict';
}

function stripExeSuffix(name) {
  return String(name ?? '').trim().replace(/\.exe$/i, '').trim();
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 严格匹配桌面应用名：支持大小写不敏感精确匹配、去 `.exe` 后缀匹配、词边界匹配，
 * 避免 `'wt'` / `'cmd'` 等短子串误匹配任意应用名。
 */
export function matchesAppName(actualRaw, wantedRaw) {
  const actualClean = stripExeSuffix(actualRaw);
  const wantedClean = stripExeSuffix(wantedRaw);
  const actual = actualClean.toLowerCase();
  const wanted = wantedClean.toLowerCase();
  if (!actual || !wanted) return false;
  if (actual === wanted) return true;
  const hasCjk = /[\u4e00-\u9fff]/.test(wanted);
  if (wanted.length < (hasCjk ? 2 : 3)) return false;
  const escaped = escapeRegExp(wanted);
  const boundaryRe = new RegExp(`(?:^|[\\s._\\-/\\\\])${escaped}(?:$|[\\s._\\-/\\\\])`, 'i');
  if (boundaryRe.test(actual)) return true;
  if (wanted.length >= 4) {
    const camelSplit = actualClean.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
    if (boundaryRe.test(camelSplit)) return true;
  }
  return false;
}

export function computeDesktopActionFingerprint({ target = 'desktop', text = '', steps, goal = '' } = {}) {
  return computeActionFingerprint({ domain: 'desktop', target, text, steps, goal });
}

// Inspect the same policy rules without issuing or consuming a ticket.
export function desktopGoalNeedsVerification(goal, env = process.env) {
  const kernel = openStateKernel({ env });
  try {
    return ['require_approval', 'require_human_approval'].includes(kernel.evaluatePolicy('desktop', goal).action);
  } finally {
    kernel.close();
  }
}

/**
 * 基于单文件 SQLite 状态内核（state/aap.db）执行桌面高危写操作策略评估与重入式审批核销（统一委托 state-kernel.evaluatePolicyGate）。
 */
export function evaluateDesktopPolicyGate({
  text,
  target = 'desktop',
  goal = '',
  steps,
  operationId,
  approvalId,
  env = process.env,
} = {}) {
  return evaluatePolicyGate({
    domain: 'desktop',
    text,
    target,
    goal,
    steps,
    operationId,
    approvalId,
    env,
  });
}

/**
 * 写入或更新桌面副作用操作账本（state/aap.db operations 表）。
 */
export function upsertDesktopOperation({
  operationId,
  target = 'desktop',
  bindingHash = '',
  state,
  effect,
  traceId = '',
  env = process.env,
} = {}) {
  if (!operationId) return null;
  const kernel = openStateKernel({ env });
  try {
    return kernel.upsertOperation({
      operationId,
      domain: 'desktop',
      target,
      bindingHash,
      state,
      effect,
      traceId,
    });
  } finally {
    kernel.close();
  }
}

export function reserveDesktopOperation({
  operationId,
  target = 'desktop',
  bindingHash,
  text,
  steps,
  goal,
  traceId = '',
  markDispatching = false,
  env = process.env,
} = {}) {
  if (!operationId) return { ok: true };
  const effectiveBindingHash = bindingHash !== undefined
    ? String(bindingHash || '')
    : (text !== undefined || steps !== undefined || goal !== undefined
        ? computeDesktopActionFingerprint({ target, text, steps, goal })
        : '');
  const kernel = openStateKernel({ env });
  try {
    const res = kernel.reserveOperation({
      operationId,
      domain: 'desktop',
      target,
      bindingHash: effectiveBindingHash,
      traceId,
    });
    if (res.ok && markDispatching) {
      kernel.transitionOperation(operationId, { state: 'dispatching', effect: 'unknown', traceId });
    }
    return res;
  } finally {
    kernel.close();
  }
}

/**
 * 仅在拿到跨进程桌面锁并通过全部安全护栏后，于真正派发副作用前推进账本至 dispatching。
 */
export function markDesktopOperationDispatching({ operationId, traceId = '', env = process.env } = {}) {
  if (!operationId) return null;
  const kernel = openStateKernel({ env });
  try {
    return kernel.transitionOperation(operationId, { state: 'dispatching', effect: 'unknown', traceId });
  } finally {
    kernel.close();
  }
}

/**
 * 将 0..1000 归一化坐标转换为屏幕逻辑坐标。
 */
export function normalizedToLogical(normX, normY, logicalBounds) {
  const x = logicalBounds.x + (Math.max(0, Math.min(1000, normX)) / 1000) * logicalBounds.width;
  const y = logicalBounds.y + (Math.max(0, Math.min(1000, normY)) / 1000) * logicalBounds.height;
  return {
    x: Math.round(x * 10) / 10,
    y: Math.round(y * 10) / 10,
  };
}

export const HUMAN_TAKEOVER_STATES = Object.freeze({
  IDLE: 'idle',
  AUTOMATING: 'automating',
  HUMAN_TAKEOVER: 'human_takeover',
  AWAITING_REOBSERVATION: 'awaiting_reobservation',
});

export const HUMAN_TAKEOVER_RECOVERY = Object.freeze({
  mode: 'human',
  action: 'User took over the desktop. Do not replay the interrupted action plan; start a new desktop_task and re-observe before dispatching.',
});

/**
 * 人工接管与交还状态机（纯状态，不持有任何桌面句柄）：
 * - idle/automating 下任何观察成功后才允许按当前 epoch 派发动作；
 * - 人工接管后立即进入 human_takeover 并递增 epoch，阻止后续一切动作派发；
 * - 交还后进入 awaiting_reobservation，必须重新观察并携带新 epoch 的计划才能继续，
 *   旧计划与接管前观察的 elementId/bounds 不可直接复用。
 */
let takeoverMachineSeq = 0;

function nextTakeoverMachineId() {
  takeoverMachineSeq += 1;
  return `tm${takeoverMachineSeq.toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export function createHumanTakeoverStateMachine() {
  // 实例/会话级唯一标识：编入 instanceId，杜绝两个任务首键同为 key-0-1 + 轮次 1 的跨任务回执重放。
  const machineId = nextTakeoverMachineId();
  let state = HUMAN_TAKEOVER_STATES.IDLE;
  let epoch = 0;
  let takeover = null;
  let observedEpoch = null;
  let keyInstanceSeq = 0;
  let takeoverRound = 0;
  let handBackRound = 0;
  let boundTaskId = null;
  const pressedKeys = new Map();
  const seenObservationIds = new Set();
  let releaseManifest = null;
  const events = [];
  const pushEvent = (type, extra = {}) => {
    events.push({ type, at: Date.now(), state, epoch, ...extra });
  };

  const pendingFromManifest = () => {
    if (!releaseManifest) return [];
    return [...releaseManifest.entries.values()]
      .filter(entry => !entry.released)
      .map(entry => ({ instanceId: entry.instanceId, key: entry.key }));
  };
  const releaseRequired = () => {
    // 交还重观察/恢复正常自动化后按当前 pressedKeys 准确反映 releaseRequired；
    // 仅人工接管态以本轮 releaseManifest 为准。
    const inTakeover = state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER && releaseManifest;
    const entries = inTakeover
      ? [...releaseManifest.entries.values()].map(entry => ({ ...entry }))
      : [...pressedKeys.values()].map(entry => ({ ...entry, released: false }));
    const pendingKeys = entries
      .filter(entry => !entry.released)
      .map(entry => ({ instanceId: entry.instanceId, key: entry.key }));
    return {
      code: 'KEY_RELEASE_REQUIRED',
      round: inTakeover ? releaseManifest.round : takeoverRound,
      keys: entries,
      pendingKeys,
      pending: pendingKeys.length > 0,
      cancelRequested: inTakeover ? releaseManifest.cancelRequested === true : false,
    };
  };
  const snapshot = () => ({
    machineId,
    state,
    epoch,
    takeover: takeover ? { ...takeover } : null,
    takeoverRound,
    handBackRound,
    boundTaskId,
    requiresReobservationToResume: state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER
      || state === HUMAN_TAKEOVER_STATES.AWAITING_REOBSERVATION,
    releaseRequired: releaseRequired(),
    // 深拷贝 events（含 instanceIds 数组）防止外部改写内部事件快照。
    events: events.map(event => {
      const copy = { ...event };
      if (Array.isArray(event.instanceIds)) copy.instanceIds = [...event.instanceIds];
      return copy;
    }),
  });

  return {
    get state() { return state; },
    get epoch() { return epoch; },
    get machineId() { return machineId; },
    get handBackRound() { return handBackRound; },
    get pressedKeys() { return [...pressedKeys.values()].map(entry => ({ ...entry })); },
    snapshot,
    /**
     * 记录一次按键按下，生成绑定当前 epoch 的唯一按键实例（instanceId）。
     * 接管与待重观察期间一律拒绝新按下。
     */
    noteKeyDown(key) {
      if (state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER) {
        return { ok: false, code: 'HUMAN_TAKEOVER_ACTIVE', state };
      }
      if (state === HUMAN_TAKEOVER_STATES.AWAITING_REOBSERVATION) {
        return { ok: false, code: 'REOBSERVATION_REQUIRED', state };
      }
      // 入口先记录快照：key.toString() 等抛错/重入接管不得写入 pressedKeys。
      const beforeEpoch = epoch;
      const beforeState = state;
      let name;
      try {
        name = String(key ?? '').trim();
      } catch (err) {
        let reason = 'unreadable_key';
        try { reason = String(err?.message || err); } catch { reason = 'unreadable_key'; }
        return { ok: false, code: 'KEY_UNREADABLE', state, reason };
      }
      if (!name) return { ok: false, code: 'KEY_REQUIRED', state };
      if (state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER && state !== beforeState) {
        return { ok: false, code: 'HUMAN_TAKEOVER_ACTIVE', state };
      }
      if (state !== beforeState || epoch !== beforeEpoch
        || state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER
        || state === HUMAN_TAKEOVER_STATES.AWAITING_REOBSERVATION) {
        if (state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER) {
          return { ok: false, code: 'HUMAN_TAKEOVER_ACTIVE', state };
        }
        if (state === HUMAN_TAKEOVER_STATES.AWAITING_REOBSERVATION) {
          return { ok: false, code: 'REOBSERVATION_REQUIRED', state };
        }
        return { ok: false, code: 'KEY_DOWN_INTERRUPTED', state, epoch };
      }
      keyInstanceSeq += 1;
      const instance = { instanceId: `${machineId}-key-${epoch}-${keyInstanceSeq}`, key: name, epoch };
      pressedKeys.set(instance.instanceId, instance);
      pushEvent('key_down', { instanceId: instance.instanceId, key: name });
      return { ok: true, state, instanceId: instance.instanceId, key: name, epoch, pressedKeys: [...pressedKeys.values()].map(entry => ({ ...entry })) };
    },
    /**
     * 正常自动化期间观察到按键释放。接管期间必须走 confirmKeyRelease 回执确认，禁止绕过。
     */
    noteKeyUp(keyOrInstanceId) {
      if (state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER) {
        return { ok: false, code: 'USE_CONFIRM_KEY_RELEASE', state };
      }
      const wanted = String(keyOrInstanceId ?? '').trim();
      if (!wanted) return { ok: false, code: 'KEY_REQUIRED', state };
      let instanceId = pressedKeys.has(wanted) ? wanted : null;
      if (!instanceId) {
        for (const [id, entry] of pressedKeys) {
          if (entry.key === wanted) { instanceId = id; break; }
        }
      }
      if (!instanceId) return { ok: false, code: 'KEY_NOT_PRESSED', state };
      pressedKeys.delete(instanceId);
      pushEvent('key_up', { instanceId, key: wanted });
      return { ok: true, state, instanceId, pressedKeys: [...pressedKeys.values()].map(entry => ({ ...entry })) };
    },
    /**
     * 接管期间发出取消请求（请求 Helper 释放键鼠）。仅标记「已发出取消请求」，
     * 绝不等同于收到真实释放回执；handBack 仍被 KEY_RELEASE_PENDING 阻断。
     */
    requestCancel({ round } = {}) {
      if (state !== HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER || !releaseManifest) {
        return { ok: false, code: 'NOT_IN_HUMAN_TAKEOVER', state };
      }
      if (!Number.isInteger(round)) {
        return { ok: false, code: 'RELEASE_ROUND_REQUIRED', state, expectedRound: releaseManifest.round };
      }
      if (round !== releaseManifest.round) {
        return { ok: false, code: 'STALE_RELEASE_ROUND', state, round, expectedRound: releaseManifest.round };
      }
      releaseManifest.cancelRequested = true;
      pushEvent('cancel_requested', { round });
      return { ok: true, state, round, cancelRequested: true, pending: pendingFromManifest().length > 0 };
    },
    /**
     * 收到真实释放回执：必须绑定当前接管轮次与按键实例；旧轮次、未知实例、重复回执一律拒绝，
     * 且拒绝时零副作用（先完整校验，再原子提交）。
     */
    confirmKeyRelease(receipts = [], options = {}) {
      if (state !== HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER || !releaseManifest) {
        return { ok: false, code: 'NOT_IN_HUMAN_TAKEOVER', state };
      }
      // 入口记录快照：round getter / 回执项 getter 内重入 claimTakeover() 切轮时必须中止，
      // 绝不误清新一轮按键。
      const beforeEpoch = epoch;
      const beforeState = state;
      const beforeRound = releaseManifest.round;
      const beforeManifest = releaseManifest;
      // 单次读取 round（含抛错 getter 与已撤销 Proxy 捕获）。
      let round;
      let roundUnreadable = false;
      try {
        const rawRound = options === null || options === undefined ? undefined : options.round;
        round = rawRound;
      } catch (err) {
        roundUnreadable = true;
        let reason = 'unreadable_round';
        try { reason = String(err?.message || err); } catch { reason = 'unreadable_round'; }
        return { ok: false, code: 'RELEASE_ROUND_REQUIRED', state, expectedRound: beforeRound, reason };
      }
      if (!roundUnreadable && !Number.isInteger(round)) {
        return { ok: false, code: 'RELEASE_ROUND_REQUIRED', state, expectedRound: beforeRound };
      }
      if (round !== beforeRound) {
        return { ok: false, code: 'STALE_RELEASE_ROUND', state, round, expectedRound: beforeRound };
      }
      // 单次完整提取全部回执项（索引读取、instanceId/released/keys getter 与已撤销 Proxy 抛错
      // 一律结构化拒绝且状态零污染）；同一项绝不二次读取。
      const list = [];
      try {
        const rawCount = Array.isArray(receipts) ? receipts.length : 1;
        for (let index = 0; index < rawCount; index += 1) {
          const item = Array.isArray(receipts) ? receipts[index] : receipts;
          let value = null;
          if (typeof item === 'string') {
            value = item.trim();
          } else if (item && typeof item === 'object' && !Array.isArray(item)) {
            const raw = item.instanceId;
            const released = item.released;
            if (Object.hasOwn(item, 'keys')) {
              const keys = item.keys;
              if (!Array.isArray(keys)) {
                return { ok: false, code: 'KEY_RELEASE_RECEIPT_INVALID', state, expectedRound: beforeRound, reason: 'keys_invalid' };
              }
            }
            if (released === false) {
              return { ok: false, code: 'KEY_RELEASE_RECEIPT_INVALID', state, expectedRound: beforeRound, instanceId: typeof raw === 'string' ? raw.trim() || null : null, reason: 'released_false' };
            }
            if (released !== undefined && released !== true) {
              return { ok: false, code: 'KEY_RELEASE_RECEIPT_INVALID', state, expectedRound: beforeRound, reason: 'released_invalid' };
            }
            if (typeof raw === 'string') value = raw.trim();
          } else if (item === null || item === undefined || Array.isArray(item)) {
            return { ok: false, code: 'KEY_RELEASE_RECEIPT_INVALID', state, expectedRound: beforeRound };
          }
          if (!value) {
            return { ok: false, code: 'KEY_RELEASE_RECEIPT_INVALID', state, expectedRound: beforeRound };
          }
          list.push(value);
        }
      } catch (err) {
        let reason = 'unreadable_receipt';
        try { reason = String(err?.message || err); } catch { reason = 'unreadable_receipt'; }
        return { ok: false, code: 'KEY_RELEASE_RECEIPT_INVALID', state, expectedRound: beforeRound, reason };
      }
      if (list.length === 0) {
        return { ok: false, code: 'KEY_RELEASE_RECEIPT_REQUIRED', state, expectedRound: beforeRound };
      }
      if (new Set(list).size !== list.length) {
        return { ok: false, code: 'DUPLICATE_KEY_INSTANCE', state, expectedRound: beforeRound };
      }
      // 真正清键前再次核对：任何重入切轮/状态变化都必须立即中止拒绝（绝不误清轮 2 按键）。
      if (state !== beforeState || state !== HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER
        || epoch !== beforeEpoch || releaseManifest !== beforeManifest
        || releaseManifest.round !== beforeRound) {
        return { ok: false, code: 'KEY_RELEASE_INTERRUPTED', state, epoch, expectedRound: beforeRound };
      }
      for (const instanceId of list) {
        const entry = releaseManifest.entries.get(instanceId);
        if (!entry) {
          return { ok: false, code: 'UNKNOWN_KEY_INSTANCE', state, instanceId, expectedRound: beforeRound };
        }
        if (entry.released) {
          return { ok: false, code: 'KEY_ALREADY_RELEASED', state, instanceId, expectedRound: beforeRound };
        }
      }
      // 清键前最终复核（防前面校验期间任何重入）。
      if (state !== beforeState || state !== HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER
        || epoch !== beforeEpoch || releaseManifest !== beforeManifest
        || releaseManifest.round !== beforeRound) {
        return { ok: false, code: 'KEY_RELEASE_INTERRUPTED', state, epoch, expectedRound: beforeRound };
      }
      const released = [];
      for (const instanceId of list) {
        const entry = releaseManifest.entries.get(instanceId);
        entry.released = true;
        pressedKeys.delete(instanceId);
        released.push(instanceId);
      }
      pushEvent('key_release_confirmed', { round, instanceIds: released });
      const pendingKeys = pendingFromManifest();
      return {
        ok: true,
        state,
        round,
        released: [...released],
        pendingKeys: [...pendingKeys],
        pending: pendingKeys.length > 0,
      };
    },
    /**
     * 原子观察切换：先完整校验（参数、观察 ID 唯一性、epoch、任务绑定、本轮 handBack 之后的新鲜性），
     * 全部通过才切换到 automating 并更新 observedEpoch；任何失败保持原状态且零副作用。
     */
    observe(meta) {
      if (state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER) {
        return { ok: false, code: 'HUMAN_TAKEOVER_ACTIVE', state };
      }
      if (meta === null || meta === undefined || typeof meta !== 'object' || Array.isArray(meta)) {
        return { ok: false, code: 'OBSERVATION_INVALID', state };
      }
      // 在读取任何 input 属性前记录快照，防止 getter 内重入 claimTakeover() 篡改状态后仍提交观察。
      const beforeEpoch = epoch;
      const beforeState = state;
      const beforeTakeover = takeover;
      // 一次性提取全部输入字段（含可能抛错的 getter）：任何抛错都必须保持全快照不变且观察 ID 未被污染。
      let raw;
      try {
        raw = {
          observationId: meta.observationId,
          epoch: meta.epoch,
          taskId: meta.taskId,
          handBackRound: meta.handBackRound,
          tag: meta.tag,
        };
      } catch (err) {
        let reason = 'unreadable_field';
        try {
          reason = String(err?.message || err);
        } catch {
          reason = 'unreadable_field';
        }
        return { ok: false, code: 'OBSERVATION_FIELD_UNREADABLE', state, reason };
      }
      // 若读取期间发生重入接管（epoch/state/takeover 任一变化或已处于人工接管），立即中止提交。
      if (epoch !== beforeEpoch || state !== beforeState || takeover !== beforeTakeover
        || state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER) {
        return { ok: false, code: 'OBSERVATION_INTERRUPTED_BY_TAKEOVER', state, epoch };
      }

      const reobserving = state === HUMAN_TAKEOVER_STATES.AWAITING_REOBSERVATION;
      const observationId = typeof raw.observationId === 'string' ? raw.observationId.trim() : '';
      if (reobserving && !observationId) {
        return { ok: false, code: 'OBSERVATION_ID_REQUIRED', state };
      }
      if (observationId && seenObservationIds.has(observationId)) {
        return { ok: false, code: 'OBSERVATION_REUSED', state, observationId };
      }
      if (raw.epoch === undefined) {
        if (reobserving) {
          return { ok: false, code: 'STALE_OBSERVATION', state, epoch, observationEpoch: null };
        }
      } else if (!Number.isInteger(raw.epoch) || raw.epoch !== epoch) {
        return { ok: false, code: 'STALE_OBSERVATION', state, epoch, observationEpoch: raw.epoch ?? null };
      }
      const taskId = typeof raw.taskId === 'string' ? raw.taskId.trim() : '';
      if (reobserving && !taskId) {
        return { ok: false, code: 'OBSERVATION_TASK_REQUIRED', state };
      }
      if (taskId && boundTaskId !== null && taskId !== boundTaskId) {
        return { ok: false, code: 'OBSERVATION_TASK_MISMATCH', state, boundTaskId, taskId };
      }
      if (reobserving) {
        if (!Number.isInteger(raw.handBackRound) || raw.handBackRound !== handBackRound) {
          return { ok: false, code: 'OBSERVATION_NOT_AFTER_HANDBACK', state, handBackRound };
        }
      } else if (raw.handBackRound !== undefined && raw.handBackRound !== handBackRound) {
        return { ok: false, code: 'OBSERVATION_NOT_AFTER_HANDBACK', state, handBackRound };
      }

      // 提交前再次核对重入接管：任何状态/epoch 变化都必须放弃提交并保持接管态零破坏。
      if (epoch !== beforeEpoch || state !== beforeState || takeover !== beforeTakeover
        || state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER) {
        return { ok: false, code: 'OBSERVATION_INTERRUPTED_BY_TAKEOVER', state, epoch };
      }
      // 校验与提取全部成功后，先在内存中构造待追加事件与新状态，再原子提交。
      const nextState = HUMAN_TAKEOVER_STATES.AUTOMATING;
      const pendingEvent = {
        type: 'observation',
        at: Date.now(),
        state: nextState,
        epoch,
        observationId: observationId || null,
        tag: raw.tag ?? null,
        reobservedAfterTakeover: reobserving,
      };

      if (observationId) seenObservationIds.add(observationId);
      if (taskId && boundTaskId === null) boundTaskId = taskId;
      state = nextState;
      observedEpoch = epoch;
      events.push(pendingEvent);
      return {
        ok: true,
        state,
        epoch,
        observationId: observationId || null,
        reobservedAfterTakeover: reobserving,
      };
    },
    authorizeDispatch(action, options = {}) {
      const planEpoch = options?.planEpoch;
      if (!Number.isInteger(planEpoch) || planEpoch < 0) {
        return { ok: false, code: 'PLAN_EPOCH_REQUIRED', state, epoch };
      }
      if (state === HUMAN_TAKEOVER_STATES.IDLE) {
        return { ok: false, code: 'OBSERVATION_REQUIRED', state };
      }
      if (state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER) {
        return { ok: false, code: 'HUMAN_TAKEOVER_ACTIVE', state };
      }
      if (state === HUMAN_TAKEOVER_STATES.AWAITING_REOBSERVATION) {
        return { ok: false, code: 'REOBSERVATION_REQUIRED', state, requiresReobservation: true };
      }
      if (observedEpoch !== epoch || planEpoch !== epoch) {
        return { ok: false, code: 'STALE_PLAN', state, epoch, planEpoch };
      }
      return { ok: true, state, epoch, action };
    },
    claimTakeover({ reason = 'human_takeover', source = 'helper_event', detail = null } = {}) {
      if (state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER) return snapshot();
      epoch += 1;
      takeoverRound += 1;
      state = HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER;
      observedEpoch = null;
      takeover = { reason, source, ...(detail ? { detail } : {}) };
      releaseManifest = {
        round: takeoverRound,
        entries: new Map([...pressedKeys.values()].map(entry => [entry.instanceId, { ...entry, released: false }])),
        cancelRequested: false,
      };
      pushEvent('human_takeover', { reason, source, round: takeoverRound });
      if (releaseManifest.entries.size > 0) {
        pushEvent('key_release_required', {
          round: takeoverRound,
          instanceIds: [...releaseManifest.entries.keys()],
        });
      }
      return snapshot();
    },
    handBack({ source = 'user' } = {}) {
      if (state !== HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER) {
        return { ok: false, code: 'NOT_IN_HUMAN_TAKEOVER', state };
      }
      const pendingKeys = pendingFromManifest();
      if (pendingKeys.length > 0) {
        return { ok: false, code: 'KEY_RELEASE_PENDING', state, pendingKeys };
      }
      handBackRound += 1;
      state = HUMAN_TAKEOVER_STATES.AWAITING_REOBSERVATION;
      pushEvent('hand_back', { source, handBackRound });
      return { ok: true, state, epoch, requiresReobservation: true, handBackRound };
    },
  };
}

/**
 * 检测用户是否主动移动了鼠标（人工抢占熔断）。
 */
export function detectHumanTakeover(expectedCursor, actualCursor, thresholdPx = HUMAN_INTERRUPT_THRESHOLD_PX) {
  if (!expectedCursor || !actualCursor) return null;
  const dx = actualCursor.x - expectedCursor.x;
  const dy = actualCursor.y - expectedCursor.y;
  const distance = Math.hypot(dx, dy);
  if (distance > thresholdPx) {
    return {
      code: 'HUMAN_TAKEOVER_DETECTED',
      distancePx: Math.round(distance),
      expectedCursor,
      actualCursor,
      recovery: { ...HUMAN_TAKEOVER_RECOVERY },
    };
  }
  return null;
}

// Ownership is optional. A matching app name alone does not identify a dialog.
export function findOwnedForegroundWindow(snapshot, anchor) {
  if (!anchor || anchor.sensitive || !(anchor.pid > 0)) return null;
  const windows = snapshot.windows ?? [];
  const byId = new Map(windows.map(window => [window.windowId, window]));
  const focused = byId.get(snapshot.focusedWindowId) ?? windows.find(window => window.focused);
  if (!focused || focused.windowId === anchor.windowId || focused.sensitive || focused.pid !== anchor.pid) return null;

  const seen = new Set();
  for (let owner = focused; owner && owner.pid === anchor.pid && !owner.sensitive && !seen.has(owner.windowId);) {
    if (owner.ownerWindowId === anchor.windowId) return focused;
    seen.add(owner.windowId);
    owner = byId.get(owner.ownerWindowId);
  }
  return null;
}

function resolveFocusedAndTarget(windowSnapshot, targetWindowId) {
  const windows = windowSnapshot?.windows ?? [];
  const focused = windows.find(w => w.focused)
    ?? (windowSnapshot?.focusedWindowId !== undefined && windowSnapshot?.focusedWindowId !== null
      ? windows.find(w => w.windowId === windowSnapshot.focusedWindowId)
      : null)
    ?? null;
  const target = targetWindowId !== undefined && targetWindowId !== null
    ? (windows.find(w => w.windowId === targetWindowId) ?? null)
    : null;
  return { focused, target };
}

/**
 * 独立敏感窗口护栏（永不 bypass）：
 * 同时检查当前前景焦点窗口与显式指定的目标 windowId，任一命中敏感/密码弹窗即阻断。
 */
export function checkSensitiveWindow(windowSnapshot, { targetWindowId } = {}) {
  const { focused, target } = resolveFocusedAndTarget(windowSnapshot, targetWindowId);
  const foregroundCandidate = focused ?? (windowSnapshot?.platform === 'darwin'
    ? windowSnapshot.windows?.find(w => windowSnapshot.focusedPid == null || w.pid === windowSnapshot.focusedPid)
    : null);
  const sensitiveWindow = foregroundCandidate?.sensitive ? foregroundCandidate : (target?.sensitive ? target : null);
  if (sensitiveWindow) {
    return {
      ok: false,
      code: 'SENSITIVE_WINDOW_BLOCKED',
      message: `Refusing to automate sensitive window "${sensitiveWindow.appName}" (${sensitiveWindow.title || 'untitled'}).`,
      recovery: {
        mode: 'human',
        action: 'Complete password, Keychain, or system permission prompt manually, then retry.',
      },
    };
  }
  return { ok: true, focused, target };
}

/**
 * 独立焦点作用域护栏（Fail-Closed）：
 * 指定 targetWindowId 但无焦点窗口，或指定 targetApp 但无前景应用名时一律拒绝。
 */
export function checkFocusScope(windowSnapshot, { targetApp, targetWindowId } = {}) {
  const { focused, target } = resolveFocusedAndTarget(windowSnapshot, targetWindowId);
  const allowedList = (Array.isArray(targetApp) ? targetApp : (targetApp ? [targetApp] : []))
    .map(item => String(item ?? '').trim())
    .filter(Boolean);

  if (targetWindowId !== undefined && targetWindowId !== null) {
    if (!focused) {
      return {
        ok: false,
        code: 'TARGET_WINDOW_CHANGED',
        message: `Expected focused window ${targetWindowId}, but no focused window was reported.`,
        recovery: {
          mode: 'agent',
          action: 'Re-focus the target window or call desktop_windows to refresh window state.',
        },
      };
    }
    if (focused.windowId !== targetWindowId) {
      const samePid = typeof target?.pid === 'number' && target.pid > 0 && focused.pid === target.pid;
      const targetAppNorm = stripExeSuffix(target?.appName).toLowerCase();
      const focusedAppRaw = String(focused.appName || windowSnapshot?.focusedApp || '').trim();
      const focusedAppNorm = stripExeSuffix(focusedAppRaw).toLowerCase();
      const sameAppName = Boolean(targetAppNorm && focusedAppNorm && targetAppNorm === focusedAppNorm);
      const matchesAllowedApp = allowedList.length === 0
        ? true
        : (Boolean(focusedAppRaw) && allowedList.some(wanted => matchesAppName(focusedAppRaw, wanted)));
      const allowedTransition = windowSnapshot?.platform === 'darwin'
        ? Boolean(findOwnedForegroundWindow(windowSnapshot, target))
        : samePid || sameAppName;
      if (allowedTransition && matchesAllowedApp) {
        return {
          ok: true,
          focused,
          windowTransition: {
            from: targetWindowId,
            to: focused.windowId,
            reason: samePid ? 'same_pid_window' : 'same_app_window',
          },
        };
      }
      return {
        ok: false,
        code: 'TARGET_WINDOW_CHANGED',
        message: `Expected focused window ${targetWindowId}, but "${focused.appName || 'unknown'}" (${focused.windowId}) is focused.`,
        recovery: {
          mode: 'agent',
          action: 'Re-focus the target window or call desktop_windows to refresh window state.',
        },
      };
    }
  }

  if (allowedList.length > 0) {
    const actual = String(focused?.appName || windowSnapshot?.focusedApp || '').trim();
    if (!actual) {
      return {
        ok: false,
        code: 'TARGET_WINDOW_CHANGED',
        message: `Expected focused app "${allowedList.join(' / ')}", but no focused app was reported.`,
        recovery: {
          mode: 'agent',
          action: `Focus "${allowedList[0]}" before dispatching further input actions.`,
        },
      };
    }
    const matched = allowedList.some(wanted => matchesAppName(actual, wanted));
    if (!matched) {
      return {
        ok: false,
        code: 'TARGET_WINDOW_CHANGED',
        message: `Expected focused app "${allowedList.join(' / ')}", but "${actual}" is focused.`,
        recovery: {
          mode: 'agent',
          action: `Focus "${allowedList[0]}" before dispatching further input actions.`,
        },
      };
    }
  }

  return { ok: true, focused };
}

/**
 * 校验当前前景窗口是否仍在允许的作用域内，并拦截敏感/密码弹窗。
 */
export function checkWindowGuard(windowSnapshot, { targetApp, targetWindowId } = {}) {
  const sensitiveCheck = checkSensitiveWindow(windowSnapshot, { targetWindowId });
  if (!sensitiveCheck.ok) return sensitiveCheck;
  return checkFocusScope(windowSnapshot, { targetApp, targetWindowId });
}

/**
 * 对写入 Trace 的动作参数脱敏：不记录 type_text 明文内容。
 */
export function sanitizeActionForTrace(actionParams) {
  if (!actionParams || typeof actionParams !== 'object') return {};
  const copy = { ...actionParams };
  if (typeof copy.text === 'string') {
    copy.textLength = copy.text.length;
    delete copy.text;
  }
  if (typeof copy.value === 'string') {
    copy.valueLength = copy.value.length;
    delete copy.value;
  }
  return copy;
}

export const BACKGROUND_FOREGROUND_REQUIRED_CODE = 'BACKGROUND_FOREGROUND_REQUIRED';
export const BACKGROUND_AX_ACTION_NAMES = Object.freeze([
  'ax_press',
  'ax_set_value',
  'ax_expand',
  'ax_collapse',
  'ax_toggle',
  'ax_select',
]);
const BACKGROUND_AX_ACTION_SET = new Set(BACKGROUND_AX_ACTION_NAMES);

/**
 * 后台严格模式允许的 helper `perform_action` 动作（其余一律前台专属）。
 * 只读观察（list_windows / accessibility_tree / capture）与本地 annotate 不在此表内，但不属于桌面干扰动作。
 */
export const BACKGROUND_SAFE_PERFORM_ACTIONS = new Set([
  ...BACKGROUND_AX_ACTION_NAMES,
  'wait',
  'wait_for_visual',
  'wait_for_settle',
]);

export const BACKGROUND_FOREGROUND_ONLY_ACTIONS = Object.freeze({
  click: { category: 'physical_input', reason: 'raw/OCR coordinates or non-left multi-clicks require physical mouse input; use an Accessibility elementId (e#) for a single left click' },
  double_click: { category: 'physical_input', reason: 'double-click requires physical mouse input' },
  right_click: { category: 'physical_input', reason: 'right-click requires physical mouse input' },
  type_text: { category: 'physical_input', reason: 'typing into the focused control or pressing Enter requires physical keyboard input; use type_text with an Accessibility elementId (e#) and submit:false' },
  key_press: { category: 'physical_input', reason: 'physical key injection' },
  hotkey: { category: 'physical_input', reason: 'keyboard shortcut injection' },
  scroll: { category: 'physical_input', reason: 'pointer wheel injection' },
  drag: { category: 'physical_input', reason: 'mouse drag injection' },
  drag_path: { category: 'physical_input', reason: 'multi-point pointer path injection' },
  key_hold: { category: 'physical_input', reason: 'sustained physical key injection' },
  mouse_move_relative: { category: 'physical_input', reason: 'relative pointer movement' },
  move: { category: 'cursor_restore', reason: 'cursor restore/relocation changes the user pointer' },
  focus_app: { category: 'foreground_focus', reason: 'changes foreground focus or launches an application' },
  focus_pid: { category: 'foreground_focus', reason: 'changes foreground focus by process id' },
  open_app: { category: 'foreground_focus', reason: 'launches an application' },
  clipboard_read: { category: 'shared_clipboard', reason: 'reads the shared system clipboard' },
  clipboard_write: { category: 'shared_clipboard', reason: 'writes the shared system clipboard' },
  window_manage: { category: 'window_management', reason: 'moves, resizes, minimizes, maximizes, restores or closes a desktop window' },
  move_window: { category: 'window_management', reason: 'moves a desktop window' },
  resize_window: { category: 'window_management', reason: 'resizes a desktop window' },
  minimize_window: { category: 'window_management', reason: 'minimizes a desktop window' },
  maximize_window: { category: 'window_management', reason: 'maximizes a desktop window' },
  restore_window: { category: 'window_management', reason: 'restores a desktop window' },
  close_window: { category: 'window_management', reason: 'closes a desktop window' },
  show_desktop: { category: 'desktop_shell', reason: 'invokes show-desktop shell behavior' },
  guide_step: { category: 'guide_overlay', reason: 'renders live onboarding guide overlays on the user screen' },
  guide_show: { category: 'guide_overlay', reason: 'renders a live guide overlay' },
  guide_clear: { category: 'guide_overlay', reason: 'manipulates a live guide overlay' },
  recording: { category: 'screen_recording', reason: 'records desktop task video frames' },
});

const BACKGROUND_OBSERVE_ONLY_ACTIONS = new Set(['wait', 'wait_for_visual', 'wait_for_settle']);
const isA11yElementId = value => typeof value === 'string' && /^e\d+$/i.test(value.trim());

function backgroundMessage(action, why, code = BACKGROUND_FOREGROUND_REQUIRED_CODE) {
  return `${code}: ${action} cannot run in strict background mode (${why}). No action was dispatched. Rerun desktop_task with background:false and explicitly choose foreground mode for this action.`;
}

function denyBackgroundAction(action, reason, category, why) {
  return {
    ok: false,
    code: BACKGROUND_FOREGROUND_REQUIRED_CODE,
    foregroundOnly: true,
    action,
    reason,
    category,
    message: backgroundMessage(action, why),
  };
}

/**
 * 纯策略判定：严格后台模式下哪些桌面动作/参数可安全派发。
 * 严格模式下仅允许只读等待与针对现有 Accessibility elementId (e#) 的后台 UIA 语义动作；
 * 其余前台专属能力显式 fail-closed，避免静默回退物理键鼠、剪贴板或窗口激活。
 */
export function evaluateBackgroundAction(action, input = {}) {
  const act = String(action ?? '').trim().toLowerCase();
  const data = input && typeof input === 'object' ? input : {};
  if (BACKGROUND_OBSERVE_ONLY_ACTIONS.has(act)) return { ok: true, action: act };
  if (BACKGROUND_AX_ACTION_SET.has(act)) {
    if (!isA11yElementId(data.elementId)) {
      return denyBackgroundAction(act, 'missing_a11y_element', 'background_ax', `${act} requires an Accessibility elementId (e#) from the latest snapshot; raw or OCR fallback requires foreground input`);
    }
    return { ok: true, action: act };
  }
  if (act === 'click') {
    if (!isA11yElementId(data.elementId)) {
      return denyBackgroundAction(act, 'missing_a11y_element', 'physical_input', BACKGROUND_FOREGROUND_ONLY_ACTIONS.click.reason);
    }
    if (data.clickType && data.clickType !== 'click') {
      return denyBackgroundAction(act, 'non_single_click', 'physical_input', `clickType "${data.clickType}" requires physical mouse input`);
    }
    if (data.button && data.button !== 'left') {
      return denyBackgroundAction(act, 'non_left_button', 'physical_input', `button "${data.button}" requires physical mouse input`);
    }
    if (data.axAction && !['press', 'expand', 'collapse', 'toggle', 'select'].includes(data.axAction)) {
      return denyBackgroundAction(act, 'unsupported_ax_action', 'background_ax', `axAction "${data.axAction}" is not a background UIA semantic action`);
    }
    return { ok: true, action: act };
  }
  if (act === 'type_text') {
    if (!isA11yElementId(data.elementId)) {
      return denyBackgroundAction(act, 'missing_a11y_element', 'physical_input', BACKGROUND_FOREGROUND_ONLY_ACTIONS.type_text.reason);
    }
    if (data.submit === true) {
      return denyBackgroundAction(act, 'submit_requires_foreground_key', 'physical_input', 'submit:true presses Enter with physical keyboard input');
    }
    return { ok: true, action: act };
  }
  const entry = BACKGROUND_FOREGROUND_ONLY_ACTIONS[act];
  if (entry) return denyBackgroundAction(act, act, entry.category, entry.reason);
  return denyBackgroundAction(act, 'not_allowlisted', 'foreground_only', 'action is not in the strict background allowlist');
}

/**
 * helper RPC 边界的防御性判定：后台模式下 perform_action 只允许后台白名单内的动作，
 * 其余方法（list_windows / accessibility_tree / capture 等）由上层工具预检约束。
 */
export function evaluateBackgroundHelperCall(method, params = {}) {
  if (method !== 'perform_action') return { ok: true };
  const action = params?.action;
  if (!BACKGROUND_SAFE_PERFORM_ACTIONS.has(action)) {
    return {
      ok: false,
      code: BACKGROUND_FOREGROUND_REQUIRED_CODE,
      action: action || 'perform_action',
    };
  }
  return evaluateBackgroundAction(action, params);
}

export function createBackgroundForegroundRequiredError(action, detail = '', { reason, category = 'foreground_only', effect, dispatched } = {}) {
  const act = String(action ?? 'desktop_action');
  const why = detail || BACKGROUND_FOREGROUND_ONLY_ACTIONS[act]?.reason || 'foreground-only desktop capability';
  // 入参已显式携带 unknown、矛盾 effect（如 dispatched）或已派发时一律 unknown，
  // 与 helper-client.mjs 口径一致，绝不硬编码降级为 not_dispatched。
  let resolvedEffect = 'not_dispatched';
  const normalizedEffect = typeof effect === 'string' ? effect.trim().toLowerCase() : null;
  if (normalizedEffect !== null && normalizedEffect !== 'not_dispatched') {
    resolvedEffect = 'unknown';
  } else if (dispatched === true) {
    resolvedEffect = 'unknown';
  }
  const message = resolvedEffect === 'unknown'
    ? `${BACKGROUND_FOREGROUND_REQUIRED_CODE}: ${act} cannot run in strict background mode (${why}). Side effects are unknown; read back the target to verify its state before deciding whether to retry.`
    : backgroundMessage(act, why);
  const err = new Error(message);
  err.code = BACKGROUND_FOREGROUND_REQUIRED_CODE;
  err.reason = reason || act;
  err.category = category || BACKGROUND_FOREGROUND_ONLY_ACTIONS[act]?.category || 'foreground_only';
  err.foregroundOnly = true;
  err.effect = resolvedEffect;
  err.requiresReadback = err.effect === 'unknown';
  return err;
}

/**
 * Windows UIA / UIPI 等 helper 失败在严格后台模式下的显式状态码映射。
 * 任何后台无法完成的动作都必须落到 BACKGROUND_FOREGROUND_REQUIRED，且 physicalFallback 恒为 false。
 */
export const WINDOWS_BACKGROUND_STATUS_CODES = Object.freeze({
  A11Y_ACTION_UNSUPPORTED: 'background_ax_unsupported',
  A11Y_ELEMENT_NOT_FOUND: 'background_ax_element_missing',
  UIA_PATTERN_UNAVAILABLE: 'background_ax_unsupported',
  UIA_ELEMENT_STALE: 'background_ax_element_missing',
  UIPI_BLOCKED: 'uipi_elevated_window',
  UIPI_ELEVATED_WINDOW: 'uipi_elevated_window',
  HELPER_TIMEOUT_AFTER_DISPATCH: 'background_helper_timeout',
});

/**
 * 纯派发前失败码白名单：仅包含 Helper 在任何副作用发生前就能确定的错误码。
 * 注意：`A11Y_ACTION_UNSUPPORTED` 不在白名单内——Windows Toggle 兜底可能已执行派发后仍报此码，
 * 因此无法证明零副作用，一律按 unknown 保守处理。
 */
export const BACKGROUND_NOT_DISPATCHED_CODES = Object.freeze([
  'A11Y_ELEMENT_NOT_FOUND',
  'UIA_PATTERN_UNAVAILABLE',
  'UIA_ELEMENT_STALE',
  'UIPI_BLOCKED',
  'UIPI_ELEVATED_WINDOW',
]);

const pureNotDispatchedEffect = value => value === 'not_dispatched';
const KNOWN_FAILURE_EFFECTS = new Set(['not_dispatched', 'unknown', 'dispatched']);

/**
 * 单次自有属性快照：拒绝原型链继承属性，try/catch 内单次读取 code/effect/dispatched，
 * 杜绝可变 getter 与抛错 getter 外泄；类型不合法一律记为 unreadable/缺失（保守 unknown）。
 */
export function readFailureSnapshot(record) {
  const empty = { present: false, code: null, effect: null, dispatched: undefined, unreadable: false };
  if (record === null || record === undefined || (typeof record !== 'object' && typeof record !== 'function')) {
    return empty;
  }
  try {
    const hasCode = Object.hasOwn(record, 'code');
    const hasEffect = Object.hasOwn(record, 'effect');
    const hasDispatched = Object.hasOwn(record, 'dispatched');
    let code = null;
    let effect = null;
    let dispatched;
    let unreadable = false;
    if (hasCode) {
      const rawCode = record.code;
      if (typeof rawCode === 'string') {
        code = rawCode.trim().toUpperCase();
      } else {
        unreadable = true;
      }
    }
    if (hasEffect) {
      const rawEffect = record.effect;
      if (typeof rawEffect === 'string') {
        effect = rawEffect;
      } else if (rawEffect !== undefined && rawEffect !== null) {
        unreadable = true;
      }
    }
    if (hasDispatched) {
      const rawDispatched = record.dispatched;
      if (typeof rawDispatched === 'boolean') {
        dispatched = rawDispatched;
      } else if (rawDispatched !== undefined && rawDispatched !== null) {
        unreadable = true;
      }
    }
    return { present: true, code, effect, dispatched, unreadable };
  } catch {
    return { present: true, code: null, effect: null, dispatched: undefined, unreadable: true };
  }
}

function isUnknownLikeEffect(raw) {
  if (typeof raw !== 'string') return false;
  return raw.trim().toLowerCase() === 'unknown';
}

/**
 * 统一后台失败 effect 保守判定（auditBackgroundInterference / classifyBackgroundHelperFailure /
 * helper-client 共用同一口径，内部基于单次自有属性快照）：
 * 唯有外层与内层均明确精确 effect === 'not_dispatched'（不放行大小写/空白伪装变体或未知/矛盾 effect）、
 * 且双方均明确 dispatched === false（缺失 dispatched 一律不得放行）、
 * 且 code 严格为属于纯派发前白名单的字符串时，才判 not_dispatched；
 * 其余一律 unknown + requiresReadback=true。
 */
export function resolveConservativeFailureState(outerSnap, innerSnap) {
  const proven = outerSnap?.present === true
    && innerSnap?.present === true
    && outerSnap.unreadable !== true
    && innerSnap.unreadable !== true
    && pureNotDispatchedEffect(outerSnap.effect)
    && pureNotDispatchedEffect(innerSnap.effect)
    && outerSnap.dispatched === false
    && innerSnap.dispatched === false
    && typeof innerSnap.code === 'string'
    && BACKGROUND_NOT_DISPATCHED_CODES.includes(innerSnap.code);
  return {
    effect: proven ? 'not_dispatched' : 'unknown',
    requiresReadback: !proven,
  };
}

export function resolveConservativeFailureEffect(outerRecord = {}, innerRecord = undefined) {
  const outer = readFailureSnapshot(outerRecord);
  const inner = innerRecord === undefined ? outer : readFailureSnapshot(innerRecord);
  return resolveConservativeFailureState(outer, inner);
}

/**
 * 从错误对象（可能任意伪造）单次快照并归一化判定：
 * 外层与嵌套 error 双层统一保守：任意一侧显式 unknown（含空白/大小写变体）或读数失败一律 unknown。
 */
export function evaluateFailureRecord(record) {
  let outer = readFailureSnapshot(record);
  let nestedThrew = false;
  const nestedRaw = (() => {
    if (record === null || record === undefined || (typeof record !== 'object' && typeof record !== 'function')) return undefined;
    try {
      return Object.hasOwn(record, 'error') ? record.error : undefined;
    } catch {
      nestedThrew = true;
      return undefined;
    }
  })();
  const hasNested = nestedRaw !== undefined && nestedRaw !== null && typeof nestedRaw === 'object';
  const inner = hasNested ? readFailureSnapshot(nestedRaw) : outer;
  if (nestedThrew || (hasNested && inner.unreadable && !inner.present)) {
    outer = { ...outer, unreadable: true };
  }
  const outerUnknownLike = isUnknownLikeEffect(outer.effect);
  const nestedUnknownLike = hasNested && isUnknownLikeEffect(inner.effect);
  const verdict = resolveConservativeFailureState(outer, inner);
  const unknown = outerUnknownLike || nestedUnknownLike || outer.unreadable === true || (hasNested && inner.unreadable === true);
  if (unknown) {
    return {
      outer,
      inner,
      hasNested,
      effect: 'unknown',
      requiresReadback: true,
      code: (inner.code ?? outer.code ?? null),
    };
  }
  return {
    outer,
    inner,
    hasNested,
    effect: verdict.effect,
    requiresReadback: verdict.requiresReadback,
    code: (inner.code ?? outer.code ?? null),
  };
}

/**
 * 后台模式下 helper 调用失败的归类：fail-closed，绝不静默物理回退。
 * effect 严格保留：显式 unknown、断连（HELPER_EXITED）、中止（ABORTED）、派发后超时或任何
 * 无法证明未派发的失败一律 unknown + requiresReadback，严禁改写为 not_dispatched。
 */
export function classifyBackgroundHelperFailure(error, { platform = process.platform } = {}) {
  const evaluated = evaluateFailureRecord(error);
  const rawCode = evaluated.inner.present && evaluated.inner.code !== null
    ? evaluated.inner.code
    : (evaluated.outer.code ?? null);
  const helperCode = typeof rawCode === 'string' ? rawCode : '';
  const reason = WINDOWS_BACKGROUND_STATUS_CODES[helperCode] ?? 'background_helper_error';
  const { effect, requiresReadback } = evaluated;
  const category = reason.startsWith('background_ax')
    ? 'background_ax'
    : (reason === 'uipi_elevated_window' ? 'uipi_guard' : 'background_helper');
  return {
    ok: false,
    code: BACKGROUND_FOREGROUND_REQUIRED_CODE,
    foregroundOnly: true,
    platform,
    helperCode: helperCode || null,
    reason,
    category,
    physicalFallback: false,
    effect,
    requiresReadback,
    message: `${BACKGROUND_FOREGROUND_REQUIRED_CODE}: helper reported ${helperCode || 'an unknown failure'} in strict background mode (${reason}). No physical fallback was attempted.`
      + (effect === 'unknown' ? ' Side effects are unknown; read back the target before retrying.' : ''),
  };
}

export const DESKTOP_GROUNDING_GUARD_CODES = Object.freeze({
  DISPLAY_TOPOLOGY_UNKNOWN: 'DISPLAY_TOPOLOGY_UNKNOWN',
  DISPLAY_NOT_FOUND: 'DISPLAY_NOT_FOUND',
  DISPLAY_MISMATCH: 'DISPLAY_MISMATCH',
  MULTI_DISPLAY_AMBIGUOUS: 'MULTI_DISPLAY_AMBIGUOUS',
  SCALE_FACTOR_MISMATCH: 'SCALE_FACTOR_MISMATCH',
  DISPLAY_METRICS_INVALID: 'DISPLAY_METRICS_INVALID',
  COORDINATE_UNIT_UNKNOWN: 'COORDINATE_UNIT_UNKNOWN',
  COORDINATE_UNIT_INVALID: 'COORDINATE_UNIT_INVALID',
  COORDINATE_UNIT_CONFLICT: 'COORDINATE_UNIT_CONFLICT',
  AMBIGUOUS_TARGET_WINDOW: 'AMBIGUOUS_TARGET_WINDOW',
  TARGET_WINDOW_NOT_FOUND: 'TARGET_WINDOW_NOT_FOUND',
  TARGET_WINDOW_CONSTRAINT_MISMATCH: 'TARGET_WINDOW_CONSTRAINT_MISMATCH',
  DUPLICATE_WINDOW_ID: 'DUPLICATE_WINDOW_ID',
  DUPLICATE_DISPLAY_ID: 'DUPLICATE_DISPLAY_ID',
  WINDOW_BOUNDS_INVALID: 'WINDOW_BOUNDS_INVALID',
  TARGET_POINT_OUT_OF_DISPLAY: 'TARGET_POINT_OUT_OF_DISPLAY',
});

export const DESKTOP_COORDINATE_UNITS = Object.freeze(['physical_px', 'logical_pt']);

function groundingFailure(code, message, extra = {}) {
  return {
    ok: false,
    code,
    message,
    effect: 'not_dispatched',
    recovery: {
      mode: 'agent',
      action: 'Re-observe the desktop topology and re-run with an unambiguous target (explicit windowId / displayId / coordinateUnit).',
    },
    ...extra,
  };
}

function rectsContain(outer, inner) {
  if (!outer || !inner) return false;
  return inner.x >= outer.x
    && inner.y >= outer.y
    && inner.x + inner.width <= outer.x + outer.width
    && inner.y + inner.height <= outer.y + outer.height;
}

function rectsIntersect(left, right) {
  if (!left || !right) return false;
  return left.x < right.x + right.width
    && right.x < left.x + left.width
    && left.y < right.y + right.height
    && right.y < left.y + left.height;
}

const isPositiveFinite = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value);

function isValidRect(rect) {
  return Boolean(rect)
    && isFiniteNumber(rect.x)
    && isFiniteNumber(rect.y)
    && isPositiveFinite(rect.width)
    && isPositiveFinite(rect.height);
}

/**
 * windows 列表中出现重复 windowId 时显式拒绝，严禁静默取首项。
 */
function findDuplicateWindowIds(windows) {
  const seen = new Set();
  const duplicates = new Set();
  for (const window of windows) {
    const id = window?.windowId;
    if (id === undefined || id === null) continue;
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return [...duplicates];
}

/**
 * display.id 合法性判定：仅接受非空字符串或有限整数（拒绝 null/undefined/""/NaN/非整数/布尔等）。
 */
function normalizeDisplayIdRaw(id) {
  if (typeof id === 'string') return id.trim();
  if (typeof id === 'number' && Number.isFinite(id) && Number.isInteger(id)) return String(id);
  return null;
}

/**
 * displays 拓扑中出现无效或重复 id（含跨类型规范化同值 [1, "1"]、重复空 ID [1, null, null]）
 * 时显式拒绝，严禁 displays.find 静默命中首项。
 */
function safeDisplayIdRaw(display) {
  if (display === null || display === undefined || (typeof display !== 'object' && typeof display !== 'function')) {
    return { ok: false, raw: null };
  }
  try {
    const has = Object.hasOwn(display, 'id');
    if (!has) return { ok: true, raw: undefined };
    return { ok: true, raw: display.id };
  } catch {
    return { ok: false, raw: null };
  }
}

function safeStringLabel(value) {
  try {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
    return value === null || value === undefined ? String(value) : Object.prototype.toString.call(value);
  } catch {
    return '[unreadable]';
  }
}

function findDuplicateDisplayIds(displays) {
  const seen = new Set();
  const duplicates = new Map();
  const invalid = [];
  for (const display of displays) {
    const slot = safeDisplayIdRaw(display);
    const raw = slot.raw;
    const key = slot.ok ? normalizeDisplayIdRaw(raw) : null;
    if (key === null || key === '') {
      invalid.push(slot.ok ? (raw ?? null) : null);
      continue;
    }
    if (seen.has(key)) {
      if (!duplicates.has(key)) duplicates.set(key, raw);
      continue;
    }
    seen.add(key);
  }
  return { duplicateDisplayIds: [...duplicates.values()], invalidDisplayIds: invalid };
}

function duplicateDisplayFailure(displays) {
  const { duplicateDisplayIds, invalidDisplayIds } = findDuplicateDisplayIds(displays);
  if (duplicateDisplayIds.length === 0 && invalidDisplayIds.length === 0) return null;
  const parts = [];
  if (invalidDisplayIds.length > 0) parts.push(`invalid display ids (${invalidDisplayIds.map(safeStringLabel).join(', ')})`);
  if (duplicateDisplayIds.length > 0) parts.push(`duplicate display ids (${duplicateDisplayIds.map(safeStringLabel).join(', ')})`);
  return groundingFailure(
    'DUPLICATE_DISPLAY_ID',
    `Snapshot contains ${parts.join(' and ')}; refusing to silently take the first match.`,
    { duplicateDisplayIds, invalidDisplayIds },
  );
}

function isFinitePoint(point) {
  return Boolean(point) && isFiniteNumber(point.x) && isFiniteNumber(point.y);
}

/**
 * 多屏作用域护栏（离线纯函数）：
 * - 无显示拓扑 → DISPLAY_TOPOLOGY_UNKNOWN；
 * - 显式 displayId 不存在 → DISPLAY_NOT_FOUND；与目标窗口不一致或窗口越界 → DISPLAY_MISMATCH；
 * - 多屏且未显式指定 displayId → MULTI_DISPLAY_AMBIGUOUS（fail-closed，不猜屏幕）；
 * - 支持直接传入组合校验已解析出的唯一窗口对象（window），并与显式 targetWindowId 交叉核对。
 */
export function checkDisplayScope(snapshot, options = {}) {
  // 单次直接属性读取（支持非枚举属性，杜绝双读 getter 与抛错 getter 外泄）。
  let displayId;
  let targetWindowId;
  let resolvedWindow;
  let rawPoint;
  try {
    const opts = options ?? {};
    displayId = opts.displayId;
    targetWindowId = opts.targetWindowId;
    resolvedWindow = opts.window;
    rawPoint = opts.point;
  } catch (err) {
    let reason = 'unreadable_options';
    try { reason = String(err?.message || err); } catch { reason = 'unreadable_options'; }
    return groundingFailure('DISPLAY_METRICS_INVALID', `Options could not be read: ${reason}`, { reason });
  }
  let point = rawPoint;
  if (rawPoint !== undefined && rawPoint !== null) {
    if (typeof rawPoint !== 'object' && typeof rawPoint !== 'function') {
      return groundingFailure('TARGET_POINT_OUT_OF_DISPLAY', 'Target point must be finite numbers.', { point: null });
    }
    try {
      const px = rawPoint.x;
      const py = rawPoint.y;
      point = { x: px, y: py };
    } catch (err) {
      let reason = 'unreadable_point';
      try { reason = String(err?.message || err); } catch { reason = 'unreadable_point'; }
      return groundingFailure('TARGET_POINT_OUT_OF_DISPLAY', `Target point could not be read: ${reason}`, { reason });
    }
  }
  const displays = Array.isArray(snapshot?.displays) ? snapshot.displays : [];
  if (displays.length === 0) {
    return groundingFailure('DISPLAY_TOPOLOGY_UNKNOWN', 'No display topology was reported; refusing to ground coordinates.');
  }
  let duplicateDisplays;
  try {
    duplicateDisplays = duplicateDisplayFailure(displays);
  } catch (err) {
    let reason = 'unreadable_display';
    try { reason = String(err?.message || err); } catch { reason = 'unreadable_display'; }
    return groundingFailure('DUPLICATE_DISPLAY_ID', `Display topology could not be read: ${reason}`, { reason });
  }
  if (duplicateDisplays) return duplicateDisplays;
  for (const display of displays) {
    const bounds = display?.bounds;
    if (!bounds || !isFiniteNumber(bounds.x) || !isFiniteNumber(bounds.y)
      || !isPositiveFinite(bounds.width) || !isPositiveFinite(bounds.height)) {
      return groundingFailure(
        'DISPLAY_METRICS_INVALID',
        `Display ${String(display?.id)} must report finite numeric bounds (x/y number, positive width/height).`,
        { displayId: display?.id ?? null, bounds: bounds ?? null },
      );
    }
  }
  const windows = Array.isArray(snapshot?.windows) ? snapshot.windows : [];

  const duplicateIds = findDuplicateWindowIds(windows);
  if (duplicateIds.length > 0) {
    return groundingFailure(
      'DUPLICATE_WINDOW_ID',
      `Snapshot contains duplicate window ids (${duplicateIds.join(', ')}); refusing to silently take the first match.`,
      { duplicateWindowIds: duplicateIds },
    );
  }

  let target = null;
  if (resolvedWindow && typeof resolvedWindow === 'object') {
    if (targetWindowId !== undefined && targetWindowId !== null && resolvedWindow.windowId !== targetWindowId) {
      return groundingFailure(
        'TARGET_WINDOW_CONSTRAINT_MISMATCH',
        `Resolved window ${resolvedWindow.windowId} contradicts explicit targetWindowId ${targetWindowId}.`,
        { windowId: resolvedWindow.windowId, targetWindowId },
      );
    }
    target = resolvedWindow;
  } else if (targetWindowId !== undefined && targetWindowId !== null) {
    target = windows.find(window => window.windowId === targetWindowId) ?? null;
    if (!target) {
      return groundingFailure('TARGET_WINDOW_NOT_FOUND', `Target window ${targetWindowId} is not present in the latest snapshot.`, { targetWindowId });
    }
  }

  if (target && !isValidRect(target.bounds)) {
    return groundingFailure(
      'WINDOW_BOUNDS_INVALID',
      `Window ${target.windowId} reported invalid bounds; refusing to ground coordinates.`,
      { windowId: target.windowId, bounds: target.bounds ?? null },
    );
  }

  // 窗口自述的 displayId 必须存在于实际拓扑且与所在屏幕一致（即使只有一块屏、即使调用方未显式传 displayId）。
  if (target && target.displayId !== undefined && target.displayId !== null) {
    const declared = displays.find(item => item.id === target.displayId);
    if (!declared) {
      return groundingFailure(
        'DISPLAY_MISMATCH',
        `Window ${target.windowId} declares display ${target.displayId}, which is not present in the latest topology.`,
        { windowId: target.windowId, windowDisplayId: target.displayId, displayIds: displays.map(item => item.id) },
      );
    }
  }

  if (point !== undefined && point !== null) {
    if (!isFinitePoint(point)) {
      return groundingFailure('TARGET_POINT_OUT_OF_DISPLAY', 'Target point must be finite numbers.', { point });
    }
    // 目标点必须严格落入「目标屏」边界：显式 displayId 优先，其次目标窗口自述 displayId，
    // 再次唯一屏；不得只校验「落入拓扑中任意一块屏」。
    const targetDisplayId = displayId !== undefined && displayId !== null
      ? displayId
      : (target && target.displayId !== undefined && target.displayId !== null
        ? target.displayId
        : (displays.length === 1 ? displays[0].id : null));
    const targetDisplay = targetDisplayId === null ? null : displays.find(display => display.id === targetDisplayId);
    if (targetDisplayId !== null && !targetDisplay) {
      return groundingFailure('DISPLAY_NOT_FOUND', `Display ${targetDisplayId} is not present in the latest topology.`, { displayId: targetDisplayId });
    }
    // 半开区间点入屏判定：[x, x + width) × [y, y + height)，避免 1×1 探针把屏边界像素误拒。
    const pointInBounds = (bounds, px, py) => px >= bounds.x && px < bounds.x + bounds.width
      && py >= bounds.y && py < bounds.y + bounds.height;
    if (targetDisplay) {
      if (!pointInBounds(targetDisplay.bounds, point.x, point.y)) {
        return groundingFailure(
          'TARGET_POINT_OUT_OF_DISPLAY',
          `Target point (${point.x}, ${point.y}) is outside the target display ${targetDisplay.id}.`,
          { point, displayId: targetDisplay.id, displayIds: displays.map(item => item.id) },
        );
      }
    } else if (!displays.some(display => pointInBounds(display.bounds, point.x, point.y))) {
      return groundingFailure(
        'TARGET_POINT_OUT_OF_DISPLAY',
        `Target point (${point.x}, ${point.y}) is outside every reported display.`,
        { point, displayIds: displays.map(item => item.id) },
      );
    }
  }

  if (displayId !== undefined && displayId !== null) {
    const display = displays.find(item => item.id === displayId);
    if (!display) {
      return groundingFailure('DISPLAY_NOT_FOUND', `Display ${displayId} is not present in the latest topology.`, { displayId });
    }
    if (target) {
      if (target.displayId !== undefined && target.displayId !== null && target.displayId !== displayId) {
        return groundingFailure('DISPLAY_MISMATCH', `Window ${target.windowId} is on display ${target.displayId}, not ${displayId}.`, { displayId, windowId: target.windowId });
      }
      if (!rectsContain(display.bounds, target.bounds)) {
        return groundingFailure('DISPLAY_MISMATCH', `Window ${target.windowId} bounds are not contained in display ${displayId}.`, { displayId, windowId: target.windowId });
      }
    }
    return { ok: true, displayId, display };
  }

  if (displays.length > 1) {
    if (target && !displays.some(display => rectsIntersect(display.bounds, target.bounds))) {
      return groundingFailure('DISPLAY_MISMATCH', `Window ${target.windowId} does not intersect any reported display.`, { windowId: target.windowId });
    }
    return groundingFailure(
      'MULTI_DISPLAY_AMBIGUOUS',
      `Multiple displays (${displays.map(display => display.id).join(', ')}) are reported and no displayId was given; refusing to guess the target display.`,
      { candidateDisplayIds: displays.map(display => display.id) },
    );
  }

  const only = displays[0];
  if (target && !rectsContain(only.bounds, target.bounds)) {
    return groundingFailure('DISPLAY_MISMATCH', `Window ${target.windowId} bounds are outside display ${only.id}.`, { displayId: only.id, windowId: target.windowId });
  }
  return { ok: true, displayId: only.id, display: only };
}

/**
 * DPI 缩放一致性护栏（离线纯函数）：
 * - 实测 bounds / pixelWidth / pixelHeight / scaleFactor 必须是正且有限的 number，
 *   缺失、非数字、<=0、NaN、Infinity 一律 DISPLAY_METRICS_INVALID，严禁代填期望值；
 * - 必须显式声明坐标单位口径：
 *   physical_px（Windows Helper 实际构造：bounds 与物理像素同值，scaleFactor 仅信息）
 *   或 logical_pt（pixel = bounds × scaleFactor）；口径未知一律 COORDINATE_UNIT_UNKNOWN。
 */
export function checkScaleConsistency(snapshot, { displayId, coordinateUnit } = {}) {
  const displays = Array.isArray(snapshot?.displays) ? snapshot.displays : [];
  if (displays.length === 0) {
    return groundingFailure('DISPLAY_TOPOLOGY_UNKNOWN', 'No display topology was reported; refusing to trust coordinates.');
  }
  const duplicateDisplays = duplicateDisplayFailure(displays);
  if (duplicateDisplays) return duplicateDisplays;
  const scoped = displayId === undefined || displayId === null
    ? displays
    : displays.filter(display => display.id === displayId);
  if (scoped.length === 0) {
    return groundingFailure('DISPLAY_NOT_FOUND', `Display ${displayId} is not present in the latest topology.`, { displayId });
  }

  const units = [];
  const declaredUnits = [];
  for (const display of scoped) {
    // 严格区分「键未提供（undefined）」与「显式非法声明」：任意来源显式给出非法值必须立刻拒绝，
    // 不得被另一来源的合法值静默覆盖；多来源均合法但相互冲突必须显式报错并如实上报全部单位。
    const sources = [
      { source: 'options', value: coordinateUnit },
      { source: 'display', value: display?.coordinateUnit },
      { source: 'snapshot', value: snapshot?.coordinateUnit },
    ];
    const provided = sources.filter(entry => entry.value !== undefined);
    const invalid = provided.find(entry => !DESKTOP_COORDINATE_UNITS.includes(entry.value));
    if (invalid) {
      return groundingFailure(
        'COORDINATE_UNIT_INVALID',
        `Display ${display.id} declares an invalid coordinate unit from ${invalid.source}; refusing to accept another source as a silent override.`,
        { displayId: display.id, source: invalid.source, coordinateUnit: invalid.value, declaredUnits: provided.map(entry => entry.value) },
      );
    }
    for (const entry of provided) {
      if (!declaredUnits.includes(entry.value)) declaredUnits.push(entry.value);
    }
    const distinct = [...new Set(provided.map(entry => entry.value))];
    if (distinct.length > 1) {
      return groundingFailure(
        'COORDINATE_UNIT_CONFLICT',
        `Display ${display.id} declares conflicting coordinate units (${distinct.join(', ')}); refusing to guess.`,
        { displayId: display.id, declaredUnits: distinct },
      );
    }
    if (provided.length === 0) {
      return groundingFailure(
        'COORDINATE_UNIT_UNKNOWN',
        `Display ${display.id} does not declare an explicit coordinate unit (physical_px | logical_pt); refusing to guess.`,
        { displayId: display.id, coordinateUnit: null },
      );
    }
    const unit = provided[0].value;
    const bounds = display?.bounds;
    if (!bounds || !isFiniteNumber(bounds.x) || !isFiniteNumber(bounds.y)) {
      return groundingFailure(
        'DISPLAY_METRICS_INVALID',
        `Display ${display.id} must report finite numeric bounds origin (x/y).`,
        { displayId: display.id, bounds: bounds ?? null },
      );
    }
    if (!isPositiveFinite(bounds.width) || !isPositiveFinite(bounds.height)) {
      return groundingFailure('DISPLAY_METRICS_INVALID', `Display ${display.id} has invalid logical bounds.`, { displayId: display.id, bounds: bounds ?? null });
    }
    if (!isPositiveFinite(display.pixelWidth) || !isPositiveFinite(display.pixelHeight)) {
      return groundingFailure(
        'DISPLAY_METRICS_INVALID',
        `Display ${display.id} must report positive finite measured pixelWidth/pixelHeight; substitution is forbidden.`,
        { displayId: display.id, pixelWidth: display.pixelWidth ?? null, pixelHeight: display.pixelHeight ?? null },
      );
    }
    if (!isPositiveFinite(display.scaleFactor)) {
      return groundingFailure('DISPLAY_METRICS_INVALID', `Display ${display.id} must report a positive finite scaleFactor.`, { displayId: display.id, scaleFactor: display.scaleFactor ?? null });
    }

    const expectedWidth = unit === 'physical_px' ? bounds.width : Math.round(bounds.width * display.scaleFactor);
    const expectedHeight = unit === 'physical_px' ? bounds.height : Math.round(bounds.height * display.scaleFactor);
    if (Math.abs(display.pixelWidth - expectedWidth) > 1 || Math.abs(display.pixelHeight - expectedHeight) > 1) {
      return groundingFailure(
        'SCALE_FACTOR_MISMATCH',
        `Display ${display.id} pixel size ${display.pixelWidth}x${display.pixelHeight} does not match ${bounds.width}x${bounds.height} under ${unit}.`,
        {
          displayId: display.id,
          coordinateUnit: unit,
          expected: { pixelWidth: expectedWidth, pixelHeight: expectedHeight },
          actual: { pixelWidth: display.pixelWidth, pixelHeight: display.pixelHeight },
          scaleFactor: display.scaleFactor,
        },
      );
    }
    units.push(unit);
  }

  const distinctUnits = [...new Set(units)];
  if (distinctUnits.length > 1) {
    return groundingFailure(
      'COORDINATE_UNIT_CONFLICT',
      `Mixed coordinate units across displays (${distinctUnits.join(', ')}); refusing to silently take the first value.`,
      { declaredUnits: distinctUnits, displayIds: scoped.map(display => display.id) },
    );
  }
  return {
    ok: true,
    coordinateUnit: distinctUnits[0],
    declaredUnits,
    scaleFactors: scoped.map(display => display.scaleFactor),
  };
}

/**
 * 同名目标窗口歧义护栏（离线纯函数）：
 * - 未给 windowId 时按 app/title 匹配，多候选必须拒绝并列出候选窗口；
 * - 显式 windowId 与同时传入的 app/title 约束矛盾时一律 TARGET_WINDOW_CONSTRAINT_MISMATCH。
 */
export function checkAmbiguousTargetWindow(snapshot, { targetApp, targetTitle, targetWindowId } = {}) {
  const windows = Array.isArray(snapshot?.windows) ? snapshot.windows : [];
  const duplicateIds = findDuplicateWindowIds(windows);
  if (duplicateIds.length > 0) {
    return groundingFailure(
      'DUPLICATE_WINDOW_ID',
      `Snapshot contains duplicate window ids (${duplicateIds.join(', ')}); refusing to silently take the first match.`,
      { duplicateWindowIds: duplicateIds },
    );
  }
  const allowedApps = (Array.isArray(targetApp) ? targetApp : (targetApp ? [targetApp] : []))
    .map(item => String(item ?? '').trim())
    .filter(Boolean);
  const wantedTitle = String(targetTitle ?? '').trim().toLowerCase();

  if (targetWindowId !== undefined && targetWindowId !== null) {
    const window = windows.find(item => item.windowId === targetWindowId);
    if (!window) {
      return groundingFailure('TARGET_WINDOW_NOT_FOUND', `Target window ${targetWindowId} is not present in the latest snapshot.`, { targetWindowId });
    }
    if (allowedApps.length > 0 && !allowedApps.some(wanted => matchesAppName(window.appName, wanted))) {
      return groundingFailure(
        'TARGET_WINDOW_CONSTRAINT_MISMATCH',
        `Window ${targetWindowId} ("${window.appName}") contradicts explicit targetApp ${JSON.stringify(allowedApps)}.`,
        { targetWindowId, windowApp: window.appName ?? null, targetApp: allowedApps },
      );
    }
    if (wantedTitle && String(window.title ?? '').trim().toLowerCase() !== wantedTitle) {
      return groundingFailure(
        'TARGET_WINDOW_CONSTRAINT_MISMATCH',
        `Window ${targetWindowId} ("${window.title}") contradicts explicit targetTitle "${wantedTitle}".`,
        { targetWindowId, windowTitle: window.title ?? null, targetTitle: wantedTitle },
      );
    }
    return { ok: true, window, candidateWindowIds: [window.windowId] };
  }

  let candidates = windows;
  if (allowedApps.length > 0) {
    candidates = candidates.filter(window => allowedApps.some(wanted => matchesAppName(window.appName, wanted)));
  }
  if (wantedTitle) {
    candidates = candidates.filter(window => String(window.title ?? '').trim().toLowerCase() === wantedTitle);
  }
  if (candidates.length === 0) {
    return groundingFailure('TARGET_WINDOW_NOT_FOUND', 'No visible window matches the requested target.', {
      targetApp: allowedApps,
      targetTitle: wantedTitle || null,
    });
  }
  if (candidates.length > 1) {
    return groundingFailure(
      'AMBIGUOUS_TARGET_WINDOW',
      `${candidates.length} windows match the requested target; re-observe and pass an explicit windowId.`,
      { candidateWindowIds: candidates.map(window => window.windowId) },
    );
  }
  return { ok: true, window: candidates[0], candidateWindowIds: [candidates[0].windowId] };
}

/**
 * 组合坐标接地护栏：先解析唯一目标窗口（含显式约束交叉核对），再把该窗口对象向下传递给
 * 多屏作用域与 DPI 口径校验；任一失败即拒绝且不派发。
 */
export function checkCoordinateGrounding(snapshot, options = {}) {
  // 单次直接属性读取捕获全部选项（含非枚举 displayId / point 与抛错 getter 捕获），
  // 构造纯数据快照向下透传，杜绝对象展开 { ...options } 丢失非枚举属性或双读 getter。
  let displayId;
  let targetWindowId;
  let targetApp;
  let targetTitle;
  let coordinateUnit;
  let rawPoint;
  let hasPointOwn = false;
  let point;
  try {
    const opts = options ?? {};
    displayId = opts.displayId;
    targetWindowId = opts.targetWindowId;
    targetApp = opts.targetApp;
    targetTitle = opts.targetTitle;
    coordinateUnit = opts.coordinateUnit;
    let hasPoint;
    try { hasPoint = Object.hasOwn(opts, 'point'); } catch { hasPoint = false; }
    if (hasPoint) {
      hasPointOwn = true;
      rawPoint = opts.point;
      if (rawPoint !== undefined && rawPoint !== null) {
        if (typeof rawPoint !== 'object' && typeof rawPoint !== 'function') {
          return groundingFailure('TARGET_POINT_OUT_OF_DISPLAY', 'Target point must be finite numbers.', { point: null });
        }
        const px = rawPoint.x;
        const py = rawPoint.y;
        point = { x: px, y: py };
      } else {
        point = rawPoint;
      }
    }
  } catch (err) {
    let reason = 'unreadable_options';
    try { reason = String(err?.message || err); } catch { reason = 'unreadable_options'; }
    return groundingFailure('DISPLAY_METRICS_INVALID', `Options could not be read: ${reason}`, { reason });
  }
  const displays = Array.isArray(snapshot?.displays) ? snapshot.displays : [];
  if (displays.length > 0) {
    let duplicateDisplays;
    try {
      duplicateDisplays = duplicateDisplayFailure(displays);
    } catch (err) {
      let reason = 'unreadable_display';
      try { reason = String(err?.message || err); } catch { reason = 'unreadable_display'; }
      return groundingFailure('DUPLICATE_DISPLAY_ID', `Display topology could not be read: ${reason}`, { reason });
    }
    if (duplicateDisplays) return duplicateDisplays;
  }
  const ambiguity = checkAmbiguousTargetWindow(snapshot, { targetApp, targetTitle, targetWindowId });
  if (!ambiguity.ok) return ambiguity;
  // 先校验全拓扑显示指标/DPI 合法性，再判屏作用域匹配，确保非法指标优先报 DISPLAY_METRICS_INVALID。
  const preScale = checkScaleConsistency(snapshot, { coordinateUnit });
  if (!preScale.ok) return preScale;
  const scopeOptions = { displayId, targetWindowId, window: ambiguity.window };
  if (hasPointOwn) scopeOptions.point = point;
  const display = checkDisplayScope(snapshot, scopeOptions);
  if (!display.ok) return display;
  const scale = checkScaleConsistency(snapshot, { displayId: display.displayId, coordinateUnit });
  if (!scale.ok) return scale;
  return {
    ok: true,
    window: ambiguity.window,
    displayId: display.displayId,
    coordinateUnit: scale.coordinateUnit,
    scaleFactors: scale.scaleFactors,
  };
}

export const BACKGROUND_INTERFERENCE_KINDS = Object.freeze([
  'physical_fallback',
  'focus_steal',
  'pointer_disturbance',
  'misinput',
  'clipboard_pollution',
  'console_window',
  'visible_overlay',
  'unknown_effect',
]);

const AUDIT_POINTER_ACTIONS = new Set([
  'click', 'double_click', 'right_click', 'scroll', 'drag', 'drag_path',
  'move', 'mouse_move_relative', 'mouse_down', 'mouse_up',
]);
const AUDIT_KEY_ACTIONS = new Set(['type_text', 'key_press', 'key_down', 'key_up', 'key_hold', 'hotkey']);
const AUDIT_FOCUS_ACTIONS = new Set(['focus_app', 'focus_pid', 'open_app']);
const AUDIT_CLIPBOARD_ACTIONS = new Set(['clipboard_read', 'clipboard_write']);
const AUDIT_OVERLAY_METHODS = new Set([
  'overlay_show', 'overlay_update', 'overlay_hide', 'guide_show', 'guide_clear', 'guide_step', 'recording',
]);
const AUDIT_A11Y_FAILURE_CODES = new Set([
  'A11Y_ACTION_UNSUPPORTED', 'A11Y_ELEMENT_NOT_FOUND', 'UIA_PATTERN_UNAVAILABLE', 'UIA_ELEMENT_STALE',
]);
const AUDIT_RAW_COORDINATE_KEYS = ['x', 'y', 'startX', 'startY', 'endX', 'endY', 'dx', 'dy'];
// 纯后台语义白名单：只有 AX 语义动作（且带合法 elementId、无物理坐标）与纯等待属于零干扰。
const AUDIT_PURE_SEMANTIC_ACTIONS = new Set(BACKGROUND_AX_ACTION_NAMES);
const AUDIT_OBSERVE_ONLY_ACTIONS = new Set(['wait', 'wait_for_visual', 'wait_for_settle']);

function isNumericLike(value) {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === '') return false;
  return Number.isFinite(Number(trimmed));
}

function hasRawCoordinates(params) {
  if (!params || typeof params !== 'object') return false;
  for (const key of AUDIT_RAW_COORDINATE_KEYS) {
    if (isNumericLike(params[key])) return true;
  }
  return Array.isArray(params.points) && params.points.length > 0;
}

/**
 * 后台零干扰离线审计：对 helper 调用日志逐条按真实 RPC 动作与派发阶段判定
 * 六类干扰（静默物理回退 / 抢焦点 / 指针扰动 / 误输入 / 剪贴板污染 / 黑框）、浮层显示与未知副作用。
 * - 纯后台语义白名单：只有 ax_*（带合法 elementId 且无坐标）与纯等待算零干扰；click/type_text 等
 *   即使带 elementId 也按真实物理 RPC 判定（数字字符串坐标同样算物理坐标）；
 * - unknown 优先判不通过：已派发但缺响应、错误标记 effect=unknown 或 dispatched=true 的调用一律计入
 *   unknown_effect 且 ok=false，严禁据此返回 6 项干扰全 0。
 */
export function auditBackgroundInterference(helperCalls = [], { spawnOptions = null } = {}) {
  const counts = Object.fromEntries(BACKGROUND_INTERFERENCE_KINDS.map(kind => [kind, 0]));
  const violations = [];
  const record = (kind, detail) => {
    counts[kind] += 1;
    violations.push({ kind, ...detail });
  };
  let pendingPhysicalFallback = false;

  for (const call of Array.isArray(helperCalls) ? helperCalls : []) {
    const method = call?.method;
    const params = call?.params ?? {};
    // 单次自有属性快照（try/catch 内一次性读取，防可变/抛错 getter 与原型链继承属性）：
    // 与 classifyBackgroundHelperFailure / helper-client 共用同一保守判定口径。
    const hasOwnErrorField = (() => {
      if (call === null || call === undefined || (typeof call !== 'object' && typeof call !== 'function')) return false;
      try { return Object.hasOwn(call, 'error') && call.error !== undefined && call.error !== null; } catch { return false; }
    })();
    const evaluated = evaluateFailureRecord(call);
    const errorCode = typeof evaluated.code === 'string' ? evaluated.code : '';
    const errorEffect = typeof (evaluated.hasNested ? evaluated.inner.effect : evaluated.outer.effect) === 'string'
      ? (evaluated.hasNested ? evaluated.inner.effect : evaluated.outer.effect)
      : null;
    const dispatched = evaluated.outer.dispatched === true || evaluated.inner.dispatched === true;
    const hasResponse = (() => {
      try { return Object.hasOwn(call, 'response') && call.response !== undefined && call.response !== null; } catch { return false; }
    })();
    const hasError = call?.kind === 'helper_error' || Boolean(errorCode)
      || hasOwnErrorField
      || evaluated.outer.unreadable
      || evaluated.inner.unreadable
      || errorEffect === 'unknown' || errorEffect === 'not_dispatched';

    // unknown 优先：只有外层与内层均明确 not_dispatched、双方 dispatched === false 且 code 属纯派发前白名单才放行；
    // 其余一律保守计入 unknown_effect 且 ok=false。
    const provenNotDispatched = hasError && evaluated.effect === 'not_dispatched';
    if (hasError && !provenNotDispatched) {
      record('unknown_effect', { method: method ?? null, code: errorCode || null, effect: errorEffect, dispatched });
    } else if (!hasError && dispatched && !hasResponse) {
      record('unknown_effect', { method: method ?? null, code: null, effect: null, dispatched, reason: 'missing_response' });
    }
    if (hasError && AUDIT_A11Y_FAILURE_CODES.has(errorCode)) {
      pendingPhysicalFallback = true;
    }

    if (AUDIT_OVERLAY_METHODS.has(method)) {
      record('visible_overlay', { method });
      continue;
    }
    if (method !== 'perform_action') continue;

    const action = String(params.action ?? '').trim().toLowerCase();
    if (!action) {
      record('unknown_effect', { method, action: null, reason: 'missing_action' });
      continue;
    }

    const rawCoordinates = hasRawCoordinates(params);
    const pureSemantic = AUDIT_PURE_SEMANTIC_ACTIONS.has(action)
      && isA11yElementId(params.elementId)
      && !rawCoordinates;
    const observeOnly = AUDIT_OBSERVE_ONLY_ACTIONS.has(action) && !rawCoordinates;
    if (pureSemantic || observeOnly) continue;

    const detail = { method, action, elementId: params.elementId ?? null, rawCoordinates };
    if (pendingPhysicalFallback) {
      record('physical_fallback', detail);
      pendingPhysicalFallback = false;
    }
    if (AUDIT_FOCUS_ACTIONS.has(action)) record('focus_steal', detail);
    if (AUDIT_CLIPBOARD_ACTIONS.has(action)) record('clipboard_pollution', detail);
    if (action === 'type_text') {
      record('misinput', detail);
      record('clipboard_pollution', { ...detail, reason: 'type_text_may_pollute_clipboard' });
    } else if (AUDIT_KEY_ACTIONS.has(action)) {
      record('misinput', detail);
    }
    if (AUDIT_POINTER_ACTIONS.has(action) || rawCoordinates) record('pointer_disturbance', detail);
    if (!AUDIT_FOCUS_ACTIONS.has(action)
      && !AUDIT_CLIPBOARD_ACTIONS.has(action)
      && !AUDIT_POINTER_ACTIONS.has(action)
      && !AUDIT_KEY_ACTIONS.has(action)) {
      record('misinput', detail);
    }
  }

  if (spawnOptions && spawnOptions.windowsHide !== true) {
    record('console_window', { method: 'spawn', windowsHide: spawnOptions.windowsHide ?? null });
  }

  return {
    ok: violations.length === 0,
    counts,
    violations,
  };
}
