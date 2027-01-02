import { computeActionFingerprint, evaluatePolicyGate, openStateKernel } from '../shared/state-kernel.mjs';

export const HUMAN_INTERRUPT_THRESHOLD_PX = 180;

export function isAppRestrictionEnabled(env = process.env) {
  const flag = String(env?.AAP_RESTRICT_APPS ?? '').trim().toLowerCase();
  if (flag === '1' || flag === 'true') return true;
  const profile = String(env?.AAP_SECURITY_PROFILE ?? '').trim().toLowerCase();
  return profile === 'strict';
}

function stripExeSuffix(name) {
  // R9 P2：Symbol / null 原型对象绝不直接 String() 强转抛裸 TypeError。
  if (typeof name !== 'string') return '';
  return name.trim().replace(/\.exe$/i, '').trim();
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

const ACCESSOR_PLACEHOLDER = '[accessor]';
const CIRCULAR_PLACEHOLDER = '[circular]';
const UNREADABLE_PLACEHOLDER = '[unreadable]';

/**
 * R8 E：安全纯数据深拷贝（入口立即快照，快照期绝不调用外部 getter）：
 * - 仅用 Object.getOwnPropertyDescriptor 复制纯数据自有属性；accessor 一律占位字符串（绝不执行 getter）；
 * - 循环引用安全断开为占位字符串；任何抛错一律降级为占位字符串，绝不外泄异常；
 * - 不调用 toString / valueOf / Symbol.toPrimitive，绝不触发外部重入状态机。
 */
export function safeDataClone(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean' || type === 'bigint') return value;
  if (type === 'symbol') return String(value);
  if (type === 'function') return '[function]';
  if (seen.has(value)) return CIRCULAR_PLACEHOLDER;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = [];
      const length = Number.isInteger(value.length) && value.length >= 0 ? value.length : 0;
      for (let index = 0; index < length; index += 1) {
        let desc;
        try { desc = Object.getOwnPropertyDescriptor(value, String(index)); } catch { out.push(UNREADABLE_PLACEHOLDER); continue; }
        if (!desc) { out.push(undefined); continue; }
        out.push(Object.prototype.hasOwnProperty.call(desc, 'value')
          ? safeDataClone(desc.value, seen)
          : ACCESSOR_PLACEHOLDER);
      }
      return out;
    }
    const out = {};
    let keys;
    try { keys = Object.getOwnPropertyNames(value); } catch { return UNREADABLE_PLACEHOLDER; }
    for (const key of keys) {
      let desc;
      try { desc = Object.getOwnPropertyDescriptor(value, key); } catch { out[key] = UNREADABLE_PLACEHOLDER; continue; }
      if (!desc) continue;
      out[key] = Object.prototype.hasOwnProperty.call(desc, 'value')
        ? safeDataClone(desc.value, seen)
        : ACCESSOR_PLACEHOLDER;
    }
    return out;
  } catch {
    return UNREADABLE_PLACEHOLDER;
  } finally {
    seen.delete(value);
  }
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
  // R8 D：严格递增的内部变更序号；任何状态变更（按下/抬起/接管/回执/交还/观察）均自增，
  // 供 noteKeyUp 等入口在参数字符串强转后校验「同轮零重入」。
  let keyMutationSeq = 0;
  const bumpKeyMutation = () => { keyMutationSeq += 1; };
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
    takeover: takeover ? safeDataClone(takeover) : null,
    takeoverRound,
    handBackRound,
    boundTaskId,
    requiresReobservationToResume: state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER
      || state === HUMAN_TAKEOVER_STATES.AWAITING_REOBSERVATION,
    releaseRequired: releaseRequired(),
    // R8 E：纯数据深拷贝 events（绝不执行外部 getter）防止外部改写内部事件快照。
    events: events.map(event => safeDataClone(event)),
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
      const beforeRound = takeoverRound;
      const beforeState = state;
      const beforeKeyMutationSeq = keyMutationSeq;
      let name;
      try {
        name = String(key ?? '').trim();
      } catch (err) {
        let reason = 'unreadable_key';
        try { reason = String(err?.message || err); } catch { reason = 'unreadable_key'; }
        return { ok: false, code: 'KEY_UNREADABLE', state, reason };
      }
      if (!name) return { ok: false, code: 'KEY_REQUIRED', state };
      if (keyMutationSeq !== beforeKeyMutationSeq
        || state !== beforeState || epoch !== beforeEpoch || takeoverRound !== beforeRound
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
      bumpKeyMutation();
      return { ok: true, state, instanceId: instance.instanceId, key: name, epoch, pressedKeys: [...pressedKeys.values()].map(entry => ({ ...entry })) };
    },
    /**
     * 正常自动化期间观察到按键释放。接管期间必须走 confirmKeyRelease 回执确认，禁止绕过。
     */
    noteKeyUp(keyOrInstanceId) {
      if (state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER) {
        return { ok: false, code: 'USE_CONFIRM_KEY_RELEASE', state };
      }
      // 入口先记录快照：key.toString() 内重入接管/切轮/交还/再观察/按键必须立即中止，绝不误删新轮按键。
      const beforeEpoch = epoch;
      const beforeRound = takeoverRound;
      const beforeState = state;
      // R8 D：同轮 toString 内先 noteKeyUp 再 noteKeyDown('shift') 必须被 keyMutationSeq 变化捕获，
      // 绝不误删新按键实例。
      const beforeKeyMutationSeq = keyMutationSeq;
      let wanted;
      try {
        wanted = String(keyOrInstanceId ?? '').trim();
      } catch (err) {
        let reason = 'unreadable_key';
        try { reason = String(err?.message || err); } catch { reason = 'unreadable_key'; }
        return { ok: false, code: 'KEY_UNREADABLE', state, reason };
      }
      if (keyMutationSeq !== beforeKeyMutationSeq
        || state !== beforeState || epoch !== beforeEpoch || takeoverRound !== beforeRound
        || state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER
        || state === HUMAN_TAKEOVER_STATES.AWAITING_REOBSERVATION) {
        if (state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER) {
          return { ok: false, code: 'USE_CONFIRM_KEY_RELEASE', state };
        }
        if (state === HUMAN_TAKEOVER_STATES.AWAITING_REOBSERVATION) {
          return { ok: false, code: 'REOBSERVATION_REQUIRED', state };
        }
        return { ok: false, code: 'KEY_UP_INTERRUPTED', state, epoch };
      }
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
      bumpKeyMutation();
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
      const beforeKeyMutationSeq = keyMutationSeq;
      // 单次读取自有 round（含抛错 getter 与已撤销 Proxy 捕获；拒绝原型继承 round）。
      let round;
      let roundUnreadable = false;
      try {
        const slot = readOwnPropertySlot(options, 'round');
        if (slot.state === 'thrown') throw new Error('unreadable round');
        round = slot.state === 'value' ? slot.value : undefined;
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
          // R9 D：单步原子读取自有索引描述符（绝不 hasOwn 后再索引双读）：
          // - 自有项缺失（稀疏数组 + 原型链继承 instanceId）一律 inherited_index 拒绝；
          // - 自有数据项直接取 desc.value；accessor 最多调用一次 get（抛错结构化拒绝）；
          // 彻底消除 hasOwn 与索引读取之间「删除自有 null → 回退原型链」竞态窗口。
          let item;
          if (Array.isArray(receipts)) {
            let desc;
            try {
              desc = Object.getOwnPropertyDescriptor(receipts, String(index));
            } catch {
              return { ok: false, code: 'KEY_RELEASE_RECEIPT_INVALID', state, expectedRound: beforeRound, reason: 'unreadable_receipt' };
            }
            if (desc === undefined) {
              return { ok: false, code: 'KEY_RELEASE_RECEIPT_INVALID', state, expectedRound: beforeRound, reason: 'inherited_index' };
            }
            if (Object.prototype.hasOwnProperty.call(desc, 'value')) {
              item = desc.value;
            } else if (typeof desc.get === 'function') {
              try {
                item = desc.get.call(receipts);
              } catch {
                return { ok: false, code: 'KEY_RELEASE_RECEIPT_INVALID', state, expectedRound: beforeRound, reason: 'unreadable_receipt' };
              }
            } else {
              return { ok: false, code: 'KEY_RELEASE_RECEIPT_INVALID', state, expectedRound: beforeRound, reason: 'inherited_index' };
            }
          } else {
            item = receipts;
          }
          let value = null;
          if (typeof item === 'string') {
            value = item.trim();
          } else if (item && typeof item === 'object' && !Array.isArray(item)) {
            // 仅接受自有属性：原型链继承的 instanceId / released / keys 一律不读取（视为缺失/非法）。
            const idSlot = readOwnPropertySlot(item, 'instanceId');
            const releasedSlot = readOwnPropertySlot(item, 'released');
            const keysSlot = readOwnPropertySlot(item, 'keys');
            if (idSlot.state === 'thrown' || releasedSlot.state === 'thrown' || keysSlot.state === 'thrown') {
              return { ok: false, code: 'KEY_RELEASE_RECEIPT_INVALID', state, expectedRound: beforeRound, reason: 'unreadable_receipt' };
            }
            const raw = idSlot.state === 'value' ? idSlot.value : undefined;
            const released = releasedSlot.state === 'value' ? releasedSlot.value : undefined;
            if (keysSlot.state === 'value' && !Array.isArray(keysSlot.value)) {
              return { ok: false, code: 'KEY_RELEASE_RECEIPT_INVALID', state, expectedRound: beforeRound, reason: 'keys_invalid' };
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
      if (keyMutationSeq !== beforeKeyMutationSeq
        || state !== beforeState || state !== HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER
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
      if (keyMutationSeq !== beforeKeyMutationSeq
        || state !== beforeState || state !== HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER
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
      bumpKeyMutation();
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
      // R9 E：入口快照 → 先单读 + 纯数据克隆 tag（绝不执行嵌套 getter）→ 克隆完成后立即复核零重入；
      // Proxy ownKeys / getOwnPropertyDescriptor trap 内重入 claimTakeover() 一律中止，
      // 绝不把 human_takeover 改回 automating 放行 authorizeDispatch。
      const beforeEpoch = epoch;
      const beforeState = state;
      const beforeTakeover = takeover;
      const beforeKeyMutationSeq = keyMutationSeq;
      const tagSlot = readOwnPropertySlot(meta, 'tag');
      if (tagSlot.state === 'thrown') {
        return { ok: false, code: 'OBSERVATION_FIELD_UNREADABLE', state, reason: 'unreadable_field' };
      }
      const clonedTag = tagSlot.state === 'value' && tagSlot.value !== undefined
        ? safeDataClone(tagSlot.value)
        : null;
      if (epoch !== beforeEpoch || state !== beforeState || takeover !== beforeTakeover
        || keyMutationSeq !== beforeKeyMutationSeq) {
        return { ok: false, code: 'OBSERVATION_INTERRUPTED_BY_TAKEOVER', state, epoch };
      }
      if (state === HUMAN_TAKEOVER_STATES.HUMAN_TAKEOVER) {
        return { ok: false, code: 'HUMAN_TAKEOVER_ACTIVE', state };
      }
      if (meta === null || meta === undefined || typeof meta !== 'object' || Array.isArray(meta)) {
        return { ok: false, code: 'OBSERVATION_INVALID', state };
      }
      // 一次性提取全部剩余输入字段（含可能抛错的 getter）：任何抛错都必须保持全快照不变且观察 ID 未被污染。
      let raw;
      try {
        raw = {
          observationId: meta.observationId,
          epoch: meta.epoch,
          taskId: meta.taskId,
          handBackRound: meta.handBackRound,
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
      // 若读取期间发生重入接管（epoch/state/takeover/keyMutationSeq 任一变化或已处于人工接管），立即中止提交。
      if (epoch !== beforeEpoch || state !== beforeState || takeover !== beforeTakeover
        || keyMutationSeq !== beforeKeyMutationSeq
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

      // 提交前再次核对重入接管：任何状态/epoch/keyMutationSeq 变化都必须放弃提交并保持接管态零破坏。
      if (epoch !== beforeEpoch || state !== beforeState || takeover !== beforeTakeover
        || keyMutationSeq !== beforeKeyMutationSeq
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
        // R9 E：tag 已在入口单读并纯数据深拷贝（绝不执行嵌套 getter），提交后外部改写原对象不污染内部事件。
        tag: clonedTag,
        reobservedAfterTakeover: reobserving,
      };

      if (observationId) seenObservationIds.add(observationId);
      if (taskId && boundTaskId === null) boundTaskId = taskId;
      state = nextState;
      observedEpoch = epoch;
      events.push(pendingEvent);
      bumpKeyMutation();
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
    claimTakeover(options = undefined) {
      // R9 E：入口快照 → 先纯数据克隆 reason / source / detail（绝不执行 getter）→ 克隆完成后
      // 立即复核 epoch / state / keyMutationSeq 零重入；Proxy ownKeys 等 trap 期间重入调用
      // claimTakeover() / handBack() / observe() 一律中止，绝不改写状态。
      const beforeEpoch = epoch;
      const beforeState = state;
      const beforeKeyMutationSeq = keyMutationSeq;
      const opts = options === null || options === undefined ? {} : options;
      const reasonSlot = readOwnPropertySlot(opts, 'reason');
      const sourceSlot = readOwnPropertySlot(opts, 'source');
      const detailSlot = readOwnPropertySlot(opts, 'detail');
      const reason = reasonSlot.state === 'value' && reasonSlot.value !== undefined
        ? safeDataClone(reasonSlot.value)
        : 'human_takeover';
      const source = sourceSlot.state === 'value' && sourceSlot.value !== undefined
        ? safeDataClone(sourceSlot.value)
        : 'helper_event';
      const detail = detailSlot.state === 'value' && detailSlot.value !== undefined
        ? safeDataClone(detailSlot.value)
        : null;
      if (epoch !== beforeEpoch || state !== beforeState || keyMutationSeq !== beforeKeyMutationSeq) {
        return { ok: false, code: 'TAKEOVER_CLAIM_INTERRUPTED', state, epoch };
      }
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
      pushEvent('human_takeover', { reason: safeDataClone(reason), source: safeDataClone(source), round: takeoverRound });
      bumpKeyMutation();
      if (releaseManifest.entries.size > 0) {
        pushEvent('key_release_required', {
          round: takeoverRound,
          instanceIds: [...releaseManifest.entries.keys()],
        });
      }
      return snapshot();
    },
    handBack(options = undefined) {
      // R9 E：入口快照 → 先纯数据克隆 source（绝不执行 getter）→ 克隆后立即复核零重入。
      const beforeEpoch = epoch;
      const beforeState = state;
      const beforeKeyMutationSeq = keyMutationSeq;
      const opts = options === null || options === undefined ? {} : options;
      const sourceSlot = readOwnPropertySlot(opts, 'source');
      const source = sourceSlot.state === 'value' && sourceSlot.value !== undefined
        ? safeDataClone(sourceSlot.value)
        : 'user';
      if (epoch !== beforeEpoch || state !== beforeState || keyMutationSeq !== beforeKeyMutationSeq) {
        return { ok: false, code: 'HAND_BACK_INTERRUPTED', state, epoch };
      }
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
      bumpKeyMutation();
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
  // R9 P2：目标应用名非字符串（Symbol / null 原型对象）一律安全标签化，绝不 String() 抛错。
  const allowedList = (Array.isArray(targetApp) ? targetApp : (targetApp ? [targetApp] : []))
    .map(item => (typeof item === 'string' ? item.trim() : ''))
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
      const focusedAppRaw = typeof focused.appName === 'string' ? focused.appName.trim()
        : (typeof windowSnapshot?.focusedApp === 'string' ? windowSnapshot.focusedApp.trim() : '');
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
    const actual = typeof focused?.appName === 'string' ? focused.appName.trim()
      : (typeof windowSnapshot?.focusedApp === 'string' ? windowSnapshot.focusedApp.trim() : '');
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
  // R9 P2：非字符串 action（含 Symbol / null 原型对象）结构化拒绝，绝不 String() 抛错。
  if (action !== undefined && action !== null && typeof action !== 'string') {
    return denyBackgroundAction(safeStringLabel(action), 'invalid_action', 'foreground_only', 'action must be a string');
  }
  const act = typeof action === 'string' ? action.trim().toLowerCase() : '';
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

export function createBackgroundForegroundRequiredError(action, detail = '', options = undefined) {
  // R9 P2：action 绝不直接 String() 强转（Symbol / null 原型对象一律安全标签化，绝不外泄 TypeError）。
  const act = action === null || action === undefined ? 'desktop_action'
    : (typeof action === 'string' ? action : safeStringLabel(action));
  const why = detail || BACKGROUND_FOREGROUND_ONLY_ACTIONS[act]?.reason || 'foreground-only desktop capability';
  // R9 F：effect / dispatched / requiresReadback 同时检查自有与原型链（`key in options`，单次 try/catch 读取）。
  // 只有调用方完全未提供任何此类字段（自有与原型链均不存在）时才默认 not_dispatched；
  // 自有或原型链存在 effect: 'unknown' / dispatched: true / requiresReadback: true（或任何无法证伪的取值）
  // 一律保守返回 effect: 'unknown' + requiresReadback: true，绝不提示「未派发可重跑」。
  const opts = options === null || options === undefined ? {} : options;
  const probeKeys = ['effect', 'dispatched', 'requiresReadback'];
  const probeValues = {};
  let unreadable = false;
  for (const key of probeKeys) {
    const slot = readOwnPropertySlot(opts, key);
    if (slot.state === 'thrown') {
      unreadable = true;
      probeValues[key] = { present: true, value: undefined };
      continue;
    }
    if (slot.state === 'value') {
      probeValues[key] = { present: true, value: slot.value };
      continue;
    }
    // R9 F：原型链继承字段也必须单读（沿原型逐层 getOwnPropertyDescriptor，绝不经 opts[key] 二次读取）。
    let inherited = false;
    let inheritedValue;
    try {
      inherited = key in opts;
      if (inherited) {
        let cursor = opts;
        while (cursor !== null && cursor !== undefined) {
          const desc = Object.getOwnPropertyDescriptor(cursor, key);
          if (desc) {
            if (Object.prototype.hasOwnProperty.call(desc, 'value')) inheritedValue = desc.value;
            else if (typeof desc.get === 'function') inheritedValue = desc.get.call(opts);
            else inheritedValue = undefined;
            break;
          }
          cursor = Object.getPrototypeOf(cursor);
        }
      }
    } catch {
      unreadable = true;
      inherited = true;
    }
    probeValues[key] = { present: inherited, value: inheritedValue };
  }
  const reasonSlot = readOwnPropertySlot(opts, 'reason');
  const categorySlot = readOwnPropertySlot(opts, 'category');
  const effectProbe = probeValues.effect;
  const dispatchedProbe = probeValues.dispatched;
  const readbackProbe = probeValues.requiresReadback;
  const effectExplicit = effectProbe.present;
  const effectPureNotDispatched = effectProbe.value === 'not_dispatched';
  const dispatchedPureFalseOrAbsent = !dispatchedProbe.present || dispatchedProbe.value === false;
  const readbackPureFalseOrAbsent = !readbackProbe.present || readbackProbe.value === false;
  const resolvedEffect = unreadable
    || (effectExplicit && !effectPureNotDispatched)
    || !dispatchedPureFalseOrAbsent
    || !readbackPureFalseOrAbsent
    ? 'unknown'
    : 'not_dispatched';
  const reason = reasonSlot.state === 'value' ? reasonSlot.value : undefined;
  const category = categorySlot.state === 'value' && categorySlot.value
    ? categorySlot.value
    : 'foreground_only';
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
  'A11Y_TARGET_STALE',
  'UIA_PATTERN_UNAVAILABLE',
  'UIA_ELEMENT_STALE',
  'UIPI_BLOCKED',
  'UIPI_ELEVATED_WINDOW',
  'FOREGROUND_FOCUS_MISMATCH',
]);

const pureNotDispatchedEffect = value => value === 'not_dispatched';
const KNOWN_FAILURE_EFFECTS = new Set(['not_dispatched', 'unknown', 'dispatched']);

/**
 * 原子读取自有属性描述符并只取值一次：不存在返回 absent；描述符查询/取值抛错返回 thrown；
 * accessor 最多调用一次 desc.get.call(obj)，绝不先 hasOwn 再 obj[key] 造成双读或原型回退。
 */
export function readOwnPropertySlot(obj, key) {
  if (obj === null || obj === undefined || (typeof obj !== 'object' && typeof obj !== 'function')) {
    return { state: 'absent' };
  }
  let desc;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    return { state: 'thrown' };
  }
  if (desc === undefined) return { state: 'absent' };
  try {
    if (Object.prototype.hasOwnProperty.call(desc, 'value')) {
      return { state: 'value', value: desc.value };
    }
    if (typeof desc.get === 'function') {
      return { state: 'value', value: desc.get.call(obj) };
    }
    return { state: 'value', value: undefined };
  } catch {
    return { state: 'thrown' };
  }
}

function failureLayer(present) {
  return {
    present,
    code: null,
    effect: null,
    dispatched: undefined,
    requiresReadback: undefined,
    unreadable: false,
    codePresent: false,
    effectPresent: false,
    dispatchedPresent: false,
    requiresReadbackPresent: false,
  };
}

/**
 * 单次自有属性快照：拒绝原型链继承属性，try/catch 内用 getOwnPropertyDescriptor 一次性读取
 * code/effect/dispatched，杜绝可变 getter、双读漂移与抛错 getter 外泄；
 * 类型不合法一律记为 unreadable（保守 unknown）。
 */
export function readFailureSnapshot(record) {
  const empty = failureLayer(false);
  if (record === null || record === undefined || (typeof record !== 'object' && typeof record !== 'function')) {
    return empty;
  }
  const snap = failureLayer(true);
  const codeSlot = readOwnPropertySlot(record, 'code');
  const effectSlot = readOwnPropertySlot(record, 'effect');
  const dispatchedSlot = readOwnPropertySlot(record, 'dispatched');
  if (codeSlot.state === 'thrown') {
    snap.codePresent = true;
    snap.unreadable = true;
  } else if (codeSlot.state === 'value') {
    snap.codePresent = true;
    if (typeof codeSlot.value === 'string') snap.code = codeSlot.value.trim().toUpperCase();
    else snap.unreadable = true;
  }
  if (effectSlot.state === 'thrown') {
    snap.effectPresent = true;
    snap.unreadable = true;
  } else if (effectSlot.state === 'value') {
    snap.effectPresent = true;
    if (typeof effectSlot.value === 'string') snap.effect = effectSlot.value;
    else if (effectSlot.value !== undefined && effectSlot.value !== null) snap.unreadable = true;
  }
  if (dispatchedSlot.state === 'thrown') {
    snap.dispatchedPresent = true;
    snap.unreadable = true;
  } else if (dispatchedSlot.state === 'value') {
    snap.dispatchedPresent = true;
    if (typeof dispatchedSlot.value === 'boolean') snap.dispatched = dispatchedSlot.value;
    else if (dispatchedSlot.value !== undefined && dispatchedSlot.value !== null) snap.unreadable = true;
  }
  // R9 A：单次自有描述符读取 requiresReadback——true / 非严格布尔值 / 读取抛错一律判定
  // 「该层未能证明免读回 / 未派发」，三处（审计 / classify / helper-client）统一 unknown + requiresReadback。
  const readbackSlot = readOwnPropertySlot(record, 'requiresReadback');
  if (readbackSlot.state === 'thrown') {
    snap.requiresReadbackPresent = true;
    snap.unreadable = true;
  } else if (readbackSlot.state === 'value') {
    snap.requiresReadbackPresent = true;
    if (typeof readbackSlot.value === 'boolean') snap.requiresReadback = readbackSlot.value;
    else if (readbackSlot.value !== undefined && readbackSlot.value !== null) snap.unreadable = true;
  }
  return snap;
}

function isUnknownLikeEffect(raw) {
  if (typeof raw !== 'string') return false;
  return raw.trim().toLowerCase() === 'unknown';
}

function layerCodeValid(layer) {
  if (!layer?.codePresent) return true;
  return typeof layer.code === 'string' && BACKGROUND_NOT_DISPATCHED_CODES.includes(layer.code);
}

/**
 * 唯一真相源：auditBackgroundInterference / classifyBackgroundHelperFailure / helper-client 共用。
 * 外层与内层各自独立满足：无读取抛错、存在 code 时必须是白名单字符串、dispatched 严格 false、
 * effect 严格 not_dispatched；且至少内层给出合法白名单 code。任一不满足即 unknown + requiresReadback。
 */
function layerHasFailureEvidence(layer) {
  return Boolean(layer)
    && (layer.unreadable === true
      || layer.codePresent === true
      || layer.effectPresent === true
      || layer.dispatchedPresent === true
      // R9 A：requiresReadback 字段存在即计为失败证据（含 true / 非严格布尔 / 抛错）。
      || layer.requiresReadbackPresent === true);
}

function layerProven(layer) {
  return layer?.present === true
    && layer.unreadable !== true
    && pureNotDispatchedEffect(layer.effect)
    && layer.dispatched === false
    // R9 A：任一层 requiresReadback === true 即无法证明免读回，一律保守 unknown。
    && layer.requiresReadback !== true
    && layerCodeValid(layer);
}

/**
 * 逐层独立保守判定：带任何失败证据的层都必须自身满足 effect 严格 not_dispatched、
 * dispatched 严格 false、code 若存在必须属白名单；纯协议信封层（无任何失败字段）不参与证明；
 * 至少存在一层带白名单 code 的证明层。任一层矛盾/畸形/抛错一律 unknown + requiresReadback。
 */
export function resolveConservativeFailureLayers(layers) {
  const list = (Array.isArray(layers) ? layers : []).filter(layer => layer && layer.present === true);
  const evidenceLayers = list.filter(layer => layerHasFailureEvidence(layer) || layer.required === true);
  const proven = evidenceLayers.length > 0
    && evidenceLayers.every(layer => layerProven(layer))
    && evidenceLayers.some(layer => layer.codePresent === true
      && typeof layer.code === 'string'
      && BACKGROUND_NOT_DISPATCHED_CODES.includes(layer.code));
  return {
    effect: proven ? 'not_dispatched' : 'unknown',
    requiresReadback: !proven,
  };
}

export function resolveConservativeFailureState(outerSnap, innerSnap) {
  return resolveConservativeFailureLayers([outerSnap, innerSnap]);
}

export function resolveConservativeFailureEffect(outerRecord = {}, innerRecord = undefined) {
  const outer = readFailureSnapshot(outerRecord);
  const inner = innerRecord === undefined ? outer : readFailureSnapshot(innerRecord);
  return resolveConservativeFailureState(outer, inner);
}

export const MAX_FAILURE_CHAIN_DEPTH = 8;

function unreadableFailureLayer() {
  return {
    ...failureLayer(true),
    unreadable: true,
    codePresent: true,
    effectPresent: true,
    dispatchedPresent: true,
    required: true,
  };
}

/**
 * 唯一共享链式快照（审计 / classify / helper-client 协议·写错·克隆三处共用）：
 * - 沿自有 `error` 逐层单读（readOwnPropertySlot），覆盖任意深度嵌套；
 * - WeakSet 防自引用环、MAX_FAILURE_CHAIN_DEPTH 防超深，任一即追加不可读层；
 * - 自有 error getter 抛错、或自有 error 存在但非 null/undefined 且非对象（如 'boom'）一律不可读；
 * - message 逐层只读一次描述符，绝不读取原生 Error.stack（避免二次触发 message getter）。
 */
export function snapshotFailureChain(root) {
  const layers = [];
  const messages = [];
  const seen = new WeakSet();
  let hasErrorField = false;
  let truncated = false;
  const isObjectLike = value => value !== null && (typeof value === 'object' || typeof value === 'function');
  if (!isObjectLike(root)) {
    return { layers: [failureLayer(false)], hasNested: false, hasErrorField: false, truncated: false, message: '', code: null, effect: 'unknown', requiresReadback: true };
  }
  let node = root;
  for (let depth = 0; ; depth += 1) {
    if (depth >= MAX_FAILURE_CHAIN_DEPTH || seen.has(node)) {
      truncated = true;
      layers.push(unreadableFailureLayer());
      break;
    }
    seen.add(node);
    const layer = depth === 0 ? readFailureSnapshot(node) : { ...readFailureSnapshot(node), required: true };
    const messageSlot = readOwnPropertySlot(node, 'message');
    if (messageSlot.state === 'value' && typeof messageSlot.value === 'string') messages.push({ depth, text: messageSlot.value });
    const errorSlot = readOwnPropertySlot(node, 'error');
    if (errorSlot.state === 'thrown') {
      hasErrorField = true;
      layers.push(layer, unreadableFailureLayer());
      break;
    }
    if (errorSlot.state === 'absent' || errorSlot.value === null || errorSlot.value === undefined) {
      layers.push(layer);
      break;
    }
    hasErrorField = true;
    if (!isObjectLike(errorSlot.value)) {
      layers.push(layer, unreadableFailureLayer());
      break;
    }
    layers.push(layer);
    node = errorSlot.value;
  }
  const verdict = resolveConservativeFailureLayers(layers);
  let code = null;
  for (let index = layers.length - 1; index >= 0; index -= 1) {
    const candidate = layers[index].code;
    if (typeof candidate === 'string' && candidate) { code = candidate; break; }
  }
  const message = (messages.find(entry => entry.depth > 0 && entry.text.trim().length > 0)
    ?? messages.find(entry => entry.text.trim().length > 0))?.text ?? '';
  return {
    layers,
    hasNested: layers.length > 1,
    hasErrorField,
    truncated,
    message,
    code,
    effect: verdict.effect,
    requiresReadback: verdict.requiresReadback,
  };
}

/**
 * 从错误对象（可能任意伪造）单次快照并归一化判定：沿自有 error 任意深度统一保守。
 * 任一层抛错、非法类型、非白名单 code 或矛盾值一律 unknown。
 */
export function evaluateFailureRecord(record) {
  const chain = snapshotFailureChain(record);
  const layers = chain.layers;
  const outer = layers[0];
  const inner = layers[layers.length - 1];
  return {
    outer,
    inner,
    layers,
    hasNested: chain.hasNested,
    hasErrorField: chain.hasErrorField,
    truncated: chain.truncated,
    effect: chain.effect,
    requiresReadback: chain.requiresReadback,
    code: chain.code,
  };
}

/**
 * 后台模式下 helper 调用失败的归类：fail-closed，绝不静默物理回退。
 * effect 严格保留：显式 unknown、断连（HELPER_EXITED）、中止（ABORTED）、派发后超时或任何
 * 无法证明未派发的失败一律 unknown + requiresReadback，严禁改写为 not_dispatched。
 */
export function classifyBackgroundHelperFailure(error, { platform = process.platform } = {}) {
  const evaluated = evaluateFailureRecord(error);
  const rawCode = evaluated.code;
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

/**
 * R8 C4：错误返回前的安全序列化清洗（100% 可 JSON.stringify，绝不抛 TypeError）：
 * BigInt → 安全字符串描述、Symbol → 安全字符串、函数/accessor → 占位、循环引用断开；
 * 只读自有数据属性，绝不执行外部 getter。
 */
export function sanitizeForJson(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === 'bigint') return `${value.toString()}n`;
  if (type === 'symbol') {
    try { return value.toString(); } catch { return '[symbol]'; }
  }
  if (type === 'function') return '[function]';
  if (type !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    // R9 P2：数组一律按自有索引描述符逐项清洗（绝不 value.map 触发宿主 getter / Proxy trap），
    // 稀疏洞补 null、accessor 占位、抛错占位、循环引用断开，结果恒为纯 JSON 数组且不抛异常。
    if (Array.isArray(value)) {
      let length = 0;
      try {
        length = Number.isInteger(value.length) && value.length >= 0 ? value.length : 0;
      } catch {
        return '[unreadable]';
      }
      const items = [];
      for (let index = 0; index < length; index += 1) {
        let desc;
        try {
          desc = Object.getOwnPropertyDescriptor(value, String(index));
        } catch {
          items.push('[unreadable]');
          continue;
        }
        if (!desc) { items.push(null); continue; }
        items.push(Object.prototype.hasOwnProperty.call(desc, 'value')
          ? sanitizeForJson(desc.value, seen)
          : '[accessor]');
      }
      return items;
    }
    const out = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc) continue;
      out[key] = Object.prototype.hasOwnProperty.call(desc, 'value')
        ? sanitizeForJson(desc.value, seen)
        : '[accessor]';
    }
    return out;
  } catch {
    return '[unreadable]';
  } finally {
    seen.delete(value);
  }
}

function groundingFailure(code, message, extra = {}) {
  return sanitizeForJson({
    ok: false,
    code,
    message,
    effect: 'not_dispatched',
    recovery: {
      mode: 'agent',
      action: 'Re-observe the desktop topology and re-run with an unambiguous target (explicit windowId / displayId / coordinateUnit).',
    },
    ...extra,
  });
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
 * display.id 合法性判定：仅接受非空字符串或有限整数（拒绝 null/undefined/""/NaN/非整数/布尔/Symbol/BigInt/对象等）。
 */
function normalizeDisplayIdRaw(id) {
  if (typeof id === 'string') {
    const trimmed = id.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof id === 'number' && Number.isFinite(id) && Number.isInteger(id)) return String(id);
  return null;
}

function safeStringLabel(value) {
  try {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (typeof value === 'bigint') return `${value.toString()}n`;
    if (typeof value === 'symbol') return value.toString();
    if (typeof value === 'function') return '[function]';
    return value === null || value === undefined ? String(value) : Object.prototype.toString.call(value);
  } catch {
    return '[unreadable]';
  }
}

function safeRawLabel(value) {
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return safeStringLabel(value);
}

/**
 * 读取 display 的单个自有属性值（不存在返回 undefined，抛错返回 { thrown: true }）。
 */
function readDisplayField(display, key) {
  const slot = readOwnPropertySlot(display, key);
  if (slot.state === 'thrown') return { thrown: true, value: undefined };
  return { thrown: false, value: slot.state === 'value' ? slot.value : undefined };
}

/**
 * displays 入口单次快照：每个 display 的 id/bounds/pixelWidth/pixelHeight/scaleFactor/coordinateUnit
 * 只读取一次并归一化为纯对象，后续查重、匹配、边界校验与返回信息全部只用该快照。
 * 返回 { ok, displays, failure }；非法或重复 id 统一报 DUPLICATE_DISPLAY_ID（失败对象 100% 可 JSON 序列化）。
 */
function snapshotDisplayTopology(snapshot) {
  let rawDisplays;
  try {
    const slot = readOwnPropertySlot(snapshot, 'displays');
    if (slot.state === 'thrown') {
      return {
        ok: false,
        displays: [],
        failure: groundingFailure('DISPLAY_METRICS_INVALID', 'Display topology could not be read.', { reason: 'unreadable_displays' }),
      };
    }
    rawDisplays = slot.state === 'value' && Array.isArray(slot.value) ? slot.value : [];
  } catch {
    return {
      ok: false,
      displays: [],
      failure: groundingFailure('DISPLAY_METRICS_INVALID', 'Display topology could not be read.', { reason: 'unreadable_displays' }),
    };
  }
  // R9 C：先把 displays 按索引自有描述符一次性冻结拷贝为本地引用数组（length 只读一次），
  // 并在任何屏属性读取之前完成重复引用查重——彻底杜绝「读第 1 个屏 id getter 时执行
  // displays.length = 1 缩短原数组」绕过重复屏去重；之后全部属性只从 refs 逐个单读。
  let rawLength = 0;
  try {
    rawLength = Number.isInteger(rawDisplays.length) && rawDisplays.length >= 0 ? rawDisplays.length : 0;
  } catch {
    rawLength = 0;
  }
  const refs = [];
  for (let index = 0; index < rawLength; index += 1) {
    let item;
    try {
      const slot = readOwnPropertySlot(rawDisplays, String(index));
      if (slot.state === 'thrown') throw new Error('unreadable display entry');
      item = slot.state === 'value' ? slot.value : undefined;
    } catch {
      item = undefined;
    }
    refs.push(item);
  }
  const seenDisplayRefs = new Set();
  for (const item of refs) {
    if (item === null || item === undefined || (typeof item !== 'object' && typeof item !== 'function')) continue;
    // 同一屏对象引用重复出现（即使 id getter 每次递增）立即结构化拒绝，保证每个屏对象只被读取一次。
    if (seenDisplayRefs.has(item)) {
      return {
        ok: false,
        displays: [],
        failure: groundingFailure(
          'DUPLICATE_DISPLAY_ID',
          'Snapshot reuses the same display object reference more than once; refusing to read a display twice.',
          { reason: 'duplicate_display_reference' },
        ),
      };
    }
    seenDisplayRefs.add(item);
  }
  const displays = [];
  const seen = new Set();
  const duplicates = [];
  const invalid = [];
  for (const item of refs) {
    if (item === null || item === undefined || (typeof item !== 'object' && typeof item !== 'function')) {
      invalid.push(null);
      continue;
    }
    const idField = readDisplayField(item, 'id');
    const rawId = idField.value;
    const idThrown = idField.thrown;
    const key = idThrown ? null : normalizeDisplayIdRaw(rawId);
    if (key === null) {
      invalid.push(idThrown ? '[unreadable]' : safeRawLabel(rawId));
      continue;
    }
    if (seen.has(key)) {
      if (!duplicates.some(entry => entry.key === key)) duplicates.push({ key, raw: safeRawLabel(rawId) });
      continue;
    }
    seen.add(key);
    const boundsField = readDisplayField(item, 'bounds');
    let bounds = null;
    if (!boundsField.thrown && boundsField.value && typeof boundsField.value === 'object') {
      const bx = readDisplayField(boundsField.value, 'x');
      const by = readDisplayField(boundsField.value, 'y');
      const bw = readDisplayField(boundsField.value, 'width');
      const bh = readDisplayField(boundsField.value, 'height');
      bounds = {
        x: bx.thrown ? NaN : bx.value,
        y: by.thrown ? NaN : by.value,
        width: bw.thrown ? NaN : bw.value,
        height: bh.thrown ? NaN : bh.value,
      };
    }
    const pixelWidthField = readDisplayField(item, 'pixelWidth');
    const pixelHeightField = readDisplayField(item, 'pixelHeight');
    const scaleField = readDisplayField(item, 'scaleFactor');
    const unitField = readDisplayField(item, 'coordinateUnit');
    displays.push({
      key,
      id: typeof rawId === 'string' ? rawId.trim() : rawId,
      rawId: safeRawLabel(rawId),
      bounds,
      pixelWidth: pixelWidthField.thrown ? NaN : pixelWidthField.value,
      pixelHeight: pixelHeightField.thrown ? NaN : pixelHeightField.value,
      scaleFactor: scaleField.thrown ? NaN : scaleField.value,
      coordinateUnitPresent: !unitField.thrown && unitField.value !== undefined,
      coordinateUnit: unitField.thrown ? undefined : unitField.value,
      coordinateUnitThrown: unitField.thrown,
    });
  }
  if (duplicates.length > 0 || invalid.length > 0) {
    const duplicateDisplayIds = duplicates.map(entry => entry.raw);
    const parts = [];
    if (invalid.length > 0) parts.push(`invalid display ids (${invalid.map(safeStringLabel).join(', ')})`);
    if (duplicateDisplayIds.length > 0) parts.push(`duplicate display ids (${duplicateDisplayIds.map(safeStringLabel).join(', ')})`);
    return {
      ok: false,
      displays: [],
      failure: groundingFailure(
        'DUPLICATE_DISPLAY_ID',
        `Snapshot contains ${parts.join(' and ')}; refusing to silently take the first match.`,
        { duplicateDisplayIds, invalidDisplayIds: invalid },
      ),
    };
  }
  return { ok: true, displays, failure: null };
}

function readOptionSlot(options, key) {
  const slot = readOwnPropertySlot(options, key);
  if (slot.state === 'absent') {
    try {
      if (options !== null && options !== undefined
        && (typeof options === 'object' || typeof options === 'function')
        && Reflect.has(options, key)) {
        return { state: 'inherited' };
      }
    } catch {
      return { state: 'thrown' };
    }
  }
  return slot;
}

function optionValue(slot) {
  return slot.state === 'value' ? slot.value : undefined;
}

function invalidOptionsFailure(reason) {
  return groundingFailure('INVALID_TARGET_OPTIONS', `Target options could not be read safely (${reason}).`, { reason });
}

function normalizeOptionDisplayId(value) {
  if (value === undefined || value === null) return { present: false, key: null };
  const key = normalizeDisplayIdRaw(value);
  if (key === null) return { present: true, key: null, invalid: true };
  return { present: true, key };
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
  // 单次自有属性描述符读取（支持非枚举属性，拒绝原型继承与抛错 getter，杜绝双读）。
  const opts = options === null || options === undefined ? {} : options;
  const displayIdSlot = readOptionSlot(opts, 'displayId');
  const targetWindowIdSlot = readOptionSlot(opts, 'targetWindowId');
  const resolvedWindowSlot = readOptionSlot(opts, 'window');
  const pointSlot = readOptionSlot(opts, 'point');
  for (const slot of [displayIdSlot, targetWindowIdSlot, resolvedWindowSlot, pointSlot]) {
    if (slot.state === 'thrown') {
      // R8 C3：两入口统一 INVALID_TARGET_OPTIONS（不再与 DISPLAY_METRICS_INVALID 分裂）。
      return invalidOptionsFailure('unreadable_options');
    }
    if (slot.state === 'inherited') {
      return invalidOptionsFailure('inherited_option');
    }
  }
  const rawDisplayId = displayIdSlot.state === 'value' ? displayIdSlot.value : undefined;
  const targetWindowId = targetWindowIdSlot.state === 'value' ? targetWindowIdSlot.value : undefined;
  const resolvedWindow = resolvedWindowSlot.state === 'value' ? resolvedWindowSlot.value : undefined;
  const rawPoint = pointSlot.state === 'value' ? pointSlot.value : undefined;
  const displayIdInfo = normalizeOptionDisplayId(rawDisplayId);
  if (displayIdInfo.invalid) {
    return groundingFailure('INVALID_TARGET_OPTIONS', 'Display id option must be a non-empty string or finite integer.', { reason: 'invalid_display_id' });
  }
  const displayId = displayIdInfo.present ? displayIdInfo.key : undefined;
  // R9 P2：targetWindowId / window 选项类型闸（Symbol 与 null 原型对象一律结构化拒绝）。
  const windowIdInfo = normalizeTargetIdOption(targetWindowId);
  if (windowIdInfo.invalid) return invalidOptionsFailure('invalid_target_window_id');
  let point = rawPoint;
  if (rawPoint !== undefined && rawPoint !== null) {
    if (typeof rawPoint !== 'object' && typeof rawPoint !== 'function') {
      return groundingFailure('TARGET_POINT_OUT_OF_DISPLAY', 'Target point must be finite numbers.', { point: null });
    }
    const xSlot = readOptionSlot(rawPoint, 'x');
    const ySlot = readOptionSlot(rawPoint, 'y');
    if (xSlot.state === 'thrown' || ySlot.state === 'thrown') {
      return groundingFailure('TARGET_POINT_OUT_OF_DISPLAY', 'Target point could not be read safely.', { reason: 'unreadable_point' });
    }
    // 与组合入口 checkCoordinateGrounding 完全一致：原型链继承的 point.x/y 一律结构化拒绝，
    // 绝不允许独立入口与组合入口对同一越界继承点给出不同口径。
    if (xSlot.state === 'inherited' || ySlot.state === 'inherited') {
      return invalidOptionsFailure('inherited_point');
    }
    point = {
      x: xSlot.state === 'value' ? xSlot.value : undefined,
      y: ySlot.state === 'value' ? ySlot.value : undefined,
    };
  }
  const topology = snapshotDisplayTopology(snapshot);
  if (!topology.ok) return topology.failure;
  const windowList = snapshotWindowList(snapshot);
  if (!windowList.ok) return windowList.failure;
  // R9 P2：任何宿主对象 getter / Symbol 强转异常一律结构化拒绝，绝不外泄 TypeError。
  try {
    return evaluateDisplayScope(topology.displays, windowList.windows, { displayId, targetWindowId, resolvedWindow, point });
  } catch {
    return invalidOptionsFailure('unreadable_target');
  }
}

function evaluateDisplayScope(displays, windows, { displayId, targetWindowId, resolvedWindow, point }) {
  if (displays.length === 0) {
    return groundingFailure('DISPLAY_TOPOLOGY_UNKNOWN', 'No display topology was reported; refusing to ground coordinates.');
  }
  for (const display of displays) {
    const bounds = display.bounds;
    if (!bounds || !isFiniteNumber(bounds.x) || !isFiniteNumber(bounds.y)
      || !isPositiveFinite(bounds.width) || !isPositiveFinite(bounds.height)) {
      return groundingFailure(
        'DISPLAY_METRICS_INVALID',
        `Display ${display.id} must report finite numeric bounds (x/y number, positive width/height).`,
        { displayId: display.id, bounds: bounds ?? null },
      );
    }
  }

  const duplicateIds = findDuplicateWindowIds(windows);
  if (duplicateIds.length > 0) {
    return groundingFailure(
      'DUPLICATE_WINDOW_ID',
      `Snapshot contains duplicate window ids (${duplicateIds.join(', ')}); refusing to silently take the first match.`,
      { duplicateWindowIds: duplicateIds },
    );
  }

  const matchesDisplay = (display, rawId) => normalizeDisplayIdRaw(rawId) === display.key;
  const publicDisplay = display => ({
    id: display.id,
    bounds: display.bounds ? { ...display.bounds } : null,
    pixelWidth: display.pixelWidth,
    pixelHeight: display.pixelHeight,
    scaleFactor: display.scaleFactor,
    ...(display.coordinateUnitPresent ? { coordinateUnit: display.coordinateUnit } : {}),
  });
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
    const declared = displays.find(item => matchesDisplay(item, target.displayId));
    if (!declared) {
      return groundingFailure(
        'DISPLAY_MISMATCH',
        `Window ${target.windowId} declares display ${safeStringLabel(target.displayId)}, which is not present in the latest topology.`,
        { windowId: target.windowId, windowDisplayId: safeRawLabel(target.displayId), displayIds: displays.map(item => item.id) },
      );
    }
  }

  if (point !== undefined && point !== null) {
    if (!isFinitePoint(point)) {
      return groundingFailure('TARGET_POINT_OUT_OF_DISPLAY', 'Target point must be finite numbers.', { point });
    }
    // 目标点必须严格落入「目标屏」边界：显式 displayId 优先，其次目标窗口自述 displayId，
    // 再次唯一屏；不得只校验「落入拓扑中任意一块屏」。
    const targetDisplayKey = displayId !== undefined && displayId !== null
      ? displayId
      : (target && target.displayId !== undefined && target.displayId !== null
        ? normalizeDisplayIdRaw(target.displayId)
        : (displays.length === 1 ? displays[0].key : null));
    const targetDisplay = targetDisplayKey === null ? null : displays.find(display => display.key === targetDisplayKey);
    if (targetDisplayKey !== null && !targetDisplay) {
      return groundingFailure('DISPLAY_NOT_FOUND', `Display ${safeStringLabel(targetDisplayKey)} is not present in the latest topology.`, { displayId: targetDisplayKey });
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
    const display = displays.find(item => item.key === displayId);
    if (!display) {
      return groundingFailure('DISPLAY_NOT_FOUND', `Display ${safeStringLabel(displayId)} is not present in the latest topology.`, { displayId });
    }
    if (target) {
      const targetDisplayKey = target.displayId !== undefined && target.displayId !== null
        ? normalizeDisplayIdRaw(target.displayId)
        : null;
      if (targetDisplayKey !== null && targetDisplayKey !== displayId) {
        return groundingFailure('DISPLAY_MISMATCH', `Window ${target.windowId} is on display ${target.displayId}, not ${display.id}.`, { displayId: display.id, windowId: target.windowId });
      }
      if (!rectsContain(display.bounds, target.bounds)) {
        return groundingFailure('DISPLAY_MISMATCH', `Window ${target.windowId} bounds are not contained in display ${display.id}.`, { displayId: display.id, windowId: target.windowId });
      }
    }
    return { ok: true, displayId: display.id, display: publicDisplay(display) };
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
  return { ok: true, displayId: only.id, display: publicDisplay(only) };
}

/**
 * DPI 缩放一致性护栏（离线纯函数）：
 * - 实测 bounds / pixelWidth / pixelHeight / scaleFactor 必须是正且有限的 number，
 *   缺失、非数字、<=0、NaN、Infinity 一律 DISPLAY_METRICS_INVALID，严禁代填期望值；
 * - 必须显式声明坐标单位口径：
 *   physical_px（Windows Helper 实际构造：bounds 与物理像素同值，scaleFactor 仅信息）
 *   或 logical_pt（pixel = bounds × scaleFactor）；口径未知一律 COORDINATE_UNIT_UNKNOWN。
 */
export function checkScaleConsistency(snapshot, options = {}) {
  const opts = options === null || options === undefined ? {} : options;
  const displayIdSlot = readOptionSlot(opts, 'displayId');
  const unitSlot = readOptionSlot(opts, 'coordinateUnit');
  for (const slot of [displayIdSlot, unitSlot]) {
    if (slot.state === 'thrown') {
      return groundingFailure('DISPLAY_METRICS_INVALID', 'Options could not be read safely.', { reason: 'unreadable_options' });
    }
    if (slot.state === 'inherited') {
      return groundingFailure('INVALID_TARGET_OPTIONS', 'Options must provide own properties only.', { reason: 'inherited_option' });
    }
  }
  const rawDisplayId = displayIdSlot.state === 'value' ? displayIdSlot.value : undefined;
  const coordinateUnit = unitSlot.state === 'value' ? unitSlot.value : undefined;
  const displayIdInfo = normalizeOptionDisplayId(rawDisplayId);
  if (displayIdInfo.invalid) {
    return groundingFailure('INVALID_TARGET_OPTIONS', 'Display id option must be a non-empty string or finite integer.', { reason: 'invalid_display_id' });
  }
  const displayId = displayIdInfo.present ? displayIdInfo.key : undefined;
  const topology = snapshotDisplayTopology(snapshot);
  if (!topology.ok) return topology.failure;
  const displays = topology.displays;
  if (displays.length === 0) {
    return groundingFailure('DISPLAY_TOPOLOGY_UNKNOWN', 'No display topology was reported; refusing to trust coordinates.');
  }
  const scoped = displayId === undefined
    ? displays
    : displays.filter(display => display.key === displayId);
  if (scoped.length === 0) {
    return groundingFailure('DISPLAY_NOT_FOUND', `Display ${safeStringLabel(displayId)} is not present in the latest topology.`, { displayId });
  }
  const snapshotUnitSlot = readOptionSlot(snapshot, 'coordinateUnit');
  if (snapshotUnitSlot.state === 'thrown') {
    return groundingFailure('COORDINATE_UNIT_INVALID', 'Snapshot coordinate unit could not be read safely.', { reason: 'unreadable_coordinate_unit' });
  }
  const snapshotUnit = snapshotUnitSlot.state === 'value' ? snapshotUnitSlot.value : undefined;
  return evaluateScaleConsistency(displays, snapshotUnit, { displayId, coordinateUnit });
}

function evaluateScaleConsistency(displays, snapshotUnit, { displayId, coordinateUnit }) {
  if (displays.length === 0) {
    return groundingFailure('DISPLAY_TOPOLOGY_UNKNOWN', 'No display topology was reported; refusing to trust coordinates.');
  }
  const scoped = displayId === undefined
    ? displays
    : displays.filter(display => display.key === displayId);
  if (scoped.length === 0) {
    return groundingFailure('DISPLAY_NOT_FOUND', `Display ${safeStringLabel(displayId)} is not present in the latest topology.`, { displayId });
  }

  const units = [];
  const declaredUnits = [];
  for (const display of scoped) {
    if (display.coordinateUnitThrown) {
      return groundingFailure('COORDINATE_UNIT_INVALID', `Display ${display.id} declares an unreadable coordinate unit.`, { displayId: display.id, reason: 'unreadable_coordinate_unit' });
    }
    // 严格区分「键未提供（undefined）」与「显式非法声明」：任意来源显式给出非法值必须立刻拒绝，
    // 不得被另一来源的合法值静默覆盖；多来源均合法但相互冲突必须显式报错并如实上报全部单位。
    const sources = [
      { source: 'options', value: coordinateUnit },
      { source: 'display', value: display.coordinateUnitPresent ? display.coordinateUnit : undefined },
      { source: 'snapshot', value: snapshotUnit },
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
/**
 * R8 C1：windows 单次快照——只读一次自有 `windows` 并立即快照全部窗口项（纯数据深拷贝，
 * 绝不执行 getter）；getter 抛错一律结构化拒绝 INVALID_TARGET_OPTIONS，绝不外泄异常。
 * 组合入口与独立入口共用同一份快照，杜绝「首读双窗、次读单窗」漏报 AMBIGUOUS_TARGET_WINDOW。
 */
const WINDOW_STRING_FIELDS = Object.freeze(['appName', 'title']);
const WINDOW_ID_FIELDS = Object.freeze(['windowId', 'id', 'displayId', 'ownerWindowId']);

/**
 * R9 C：窗口字段纯数据克隆——任何自有 accessor getter、描述符读取抛错、稀疏洞、循环引用、
 * Symbol/函数值一律结构化拒绝（绝不静默替换占位字符串后继续选中首窗）。
 */
function cloneWindowValue(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return { ok: true, value };
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean' || type === 'bigint') return { ok: true, value };
  if (type === 'symbol' || type === 'function') return { ok: false, reason: 'non_data_window_field' };
  if (seen.has(value)) return { ok: false, reason: 'circular_window_field' };
  seen.add(value);
  try {
    let names;
    try {
      names = Array.isArray(value) ? null : Object.getOwnPropertyNames(value);
    } catch {
      return { ok: false, reason: 'unreadable_window_field' };
    }
    if (names === null) {
      let length = 0;
      try {
        length = Number.isInteger(value.length) && value.length >= 0 ? value.length : 0;
      } catch {
        return { ok: false, reason: 'unreadable_window_field' };
      }
      const out = [];
      for (let index = 0; index < length; index += 1) {
        let desc;
        try {
          desc = Object.getOwnPropertyDescriptor(value, String(index));
        } catch {
          return { ok: false, reason: 'unreadable_window_field' };
        }
        if (!desc) return { ok: false, reason: 'sparse_window_field' };
        if (!Object.prototype.hasOwnProperty.call(desc, 'value')) return { ok: false, reason: 'accessor_window_field' };
        const cloned = cloneWindowValue(desc.value, seen);
        if (!cloned.ok) return cloned;
        out.push(cloned.value);
      }
      return { ok: true, value: out };
    }
    const out = {};
    for (const key of names) {
      let desc;
      try {
        desc = Object.getOwnPropertyDescriptor(value, key);
      } catch {
        return { ok: false, reason: 'unreadable_window_field' };
      }
      if (!desc) continue;
      if (!Object.prototype.hasOwnProperty.call(desc, 'value')) return { ok: false, reason: 'accessor_window_field' };
      const cloned = cloneWindowValue(desc.value, seen);
      if (!cloned.ok) return cloned;
      out[key] = cloned.value;
    }
    return { ok: true, value: out };
  } finally {
    seen.delete(value);
  }
}

/**
 * R9 C：windows 单次快照——只读一次自有 `windows`，先把索引自有描述符冻结为本地引用数组
 * （length 只读一次），再逐窗纯数据克隆；任何窗口关键字段存在 accessor getter / 读取抛错 /
 * 非字符串（appName、title）或非法 id（Symbol / 对象 / 非有限数）一律结构化拒绝，
 * 绝不静默替换为占位字符串后继续选中首窗（封死同名窗 getter 退化）。
 */
function snapshotWindowList(snapshot) {
  const slot = readOwnPropertySlot(snapshot, 'windows');
  if (slot.state === 'thrown') {
    return { ok: false, windows: [], failure: invalidOptionsFailure('unreadable_windows') };
  }
  const raw = slot.state === 'value' && Array.isArray(slot.value) ? slot.value : [];
  let rawLength = 0;
  try {
    rawLength = Number.isInteger(raw.length) && raw.length >= 0 ? raw.length : 0;
  } catch {
    rawLength = 0;
  }
  const refs = [];
  for (let index = 0; index < rawLength; index += 1) {
    const itemSlot = readOwnPropertySlot(raw, String(index));
    if (itemSlot.state === 'thrown') {
      return { ok: false, windows: [], failure: invalidOptionsFailure('unreadable_window_entry') };
    }
    refs.push(itemSlot.state === 'value' ? itemSlot.value : undefined);
  }
  const windows = [];
  for (const item of refs) {
    if (item === null || item === undefined || (typeof item !== 'object' && typeof item !== 'function')) {
      return { ok: false, windows: [], failure: invalidOptionsFailure('unreadable_window_entry') };
    }
    const cloned = cloneWindowValue(item);
    if (!cloned.ok) return { ok: false, windows: [], failure: invalidOptionsFailure(cloned.reason) };
    const window = cloned.value;
    for (const key of WINDOW_STRING_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(window, key)) continue;
      if (typeof window[key] !== 'string') {
        return { ok: false, windows: [], failure: invalidOptionsFailure('non_string_window_field') };
      }
    }
    for (const key of WINDOW_ID_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(window, key)) continue;
      const value = window[key];
      if (value === null || value === undefined) continue;
      if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) continue;
      return { ok: false, windows: [], failure: invalidOptionsFailure('invalid_window_id_field') };
    }
    windows.push(window);
  }
  return { ok: true, windows, failure: null };
}

export function checkAmbiguousTargetWindow(snapshot, options = {}) {
  // R9 P2：选项一律单次自有描述符读取（抛错 getter / 原型继承 / Symbol 一律结构化拒绝，绝不外泄 TypeError）。
  const opts = options === null || options === undefined ? {} : options;
  const appSlot = readOptionSlot(opts, 'targetApp');
  const titleSlot = readOptionSlot(opts, 'targetTitle');
  const idSlot = readOptionSlot(opts, 'targetWindowId');
  for (const slot of [appSlot, titleSlot, idSlot]) {
    if (slot.state === 'thrown') return invalidOptionsFailure('unreadable_options');
    if (slot.state === 'inherited') return invalidOptionsFailure('inherited_option');
  }
  const list = snapshotWindowList(snapshot);
  if (!list.ok) return list.failure;
  try {
    return resolveAmbiguousTargetWindow(list.windows, {
      targetApp: optionValue(appSlot),
      targetTitle: optionValue(titleSlot),
      targetWindowId: optionValue(idSlot),
    });
  } catch {
    return invalidOptionsFailure('unreadable_target');
  }
}

/**
 * R9 P2：目标 windowId 选项类型闸——仅接受字符串或有限数字；Symbol / null 原型对象 / 对象一律
 * 结构化拒绝，绝不外泄 "Cannot convert a Symbol value to a string"。
 */
function normalizeTargetIdOption(value) {
  if (value === undefined || value === null) return { present: false, value: null };
  if (typeof value === 'string') return { present: true, value };
  if (typeof value === 'number' && Number.isFinite(value)) return { present: true, value };
  return { present: true, invalid: true };
}

/**
 * R9 P2：目标 app 列表选项类型闸——仅接受字符串；非字符串（Symbol / 对象 / null 原型对象）一律结构化拒绝。
 */
function normalizeStringListOption(value) {
  const items = Array.isArray(value) ? value : (value === undefined || value === null ? [] : [value]);
  const list = [];
  for (const item of items) {
    if (item === undefined || item === null) continue;
    if (typeof item !== 'string') return { ok: false, list: [] };
    const trimmed = item.trim();
    if (trimmed) list.push(trimmed);
  }
  return { ok: true, list };
}

function resolveAmbiguousTargetWindow(windows, { targetApp, targetTitle, targetWindowId } = {}) {
  const duplicateIds = findDuplicateWindowIds(windows);
  if (duplicateIds.length > 0) {
    return groundingFailure(
      'DUPLICATE_WINDOW_ID',
      `Snapshot contains duplicate window ids (${duplicateIds.map(safeStringLabel).join(', ')}); refusing to silently take the first match.`,
      { duplicateWindowIds: duplicateIds.map(safeRawLabel) },
    );
  }
  const appInfo = normalizeStringListOption(targetApp);
  if (!appInfo.ok) return invalidOptionsFailure('invalid_target_app');
  const allowedApps = appInfo.list;
  if (targetTitle !== undefined && targetTitle !== null && typeof targetTitle !== 'string') {
    return invalidOptionsFailure('invalid_target_title');
  }
  const wantedTitle = typeof targetTitle === 'string' ? targetTitle.trim().toLowerCase() : '';
  const idInfo = normalizeTargetIdOption(targetWindowId);
  if (idInfo.invalid) return invalidOptionsFailure('invalid_target_window_id');

  if (idInfo.present) {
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
  // 单次自有属性描述符快照捕获全部选项（支持非枚举属性，拒绝原型继承与抛错 getter），
  // 与 checkDisplayScope / checkScaleConsistency 共享同一显示拓扑与选项快照。
  const opts = options === null || options === undefined ? {} : options;
  const displayIdSlot = readOptionSlot(opts, 'displayId');
  const targetWindowIdSlot = readOptionSlot(opts, 'targetWindowId');
  const targetAppSlot = readOptionSlot(opts, 'targetApp');
  const targetTitleSlot = readOptionSlot(opts, 'targetTitle');
  const coordinateUnitSlot = readOptionSlot(opts, 'coordinateUnit');
  const pointSlot = readOptionSlot(opts, 'point');
  const optionSlots = [displayIdSlot, targetWindowIdSlot, targetAppSlot, targetTitleSlot, coordinateUnitSlot, pointSlot];
  for (const slot of optionSlots) {
    if (slot.state === 'thrown') {
      // R8 C3：两入口统一 INVALID_TARGET_OPTIONS（不再与 DISPLAY_METRICS_INVALID 分裂）。
      return invalidOptionsFailure('unreadable_options');
    }
    if (slot.state === 'inherited') {
      return invalidOptionsFailure('inherited_option');
    }
  }
  const displayIdInfo = normalizeOptionDisplayId(optionValue(displayIdSlot));
  if (displayIdInfo.invalid) {
    return invalidOptionsFailure('invalid_display_id');
  }
  const displayId = displayIdInfo.present ? displayIdInfo.key : undefined;
  const targetWindowId = optionValue(targetWindowIdSlot);
  const targetApp = optionValue(targetAppSlot);
  const targetTitle = optionValue(targetTitleSlot);
  const coordinateUnit = optionValue(coordinateUnitSlot);
  let point = optionValue(pointSlot);
  if (point !== undefined && point !== null) {
    if (typeof point !== 'object' && typeof point !== 'function') {
      return groundingFailure('TARGET_POINT_OUT_OF_DISPLAY', 'Target point must be finite numbers.', { point: null });
    }
    const xSlot = readOptionSlot(point, 'x');
    const ySlot = readOptionSlot(point, 'y');
    if (xSlot.state === 'thrown' || ySlot.state === 'thrown') {
      return groundingFailure('TARGET_POINT_OUT_OF_DISPLAY', 'Target point could not be read safely.', { reason: 'unreadable_point' });
    }
    if (xSlot.state === 'inherited' || ySlot.state === 'inherited') {
      return invalidOptionsFailure('inherited_point');
    }
    point = { x: optionValue(xSlot), y: optionValue(ySlot) };
  }
  const topology = snapshotDisplayTopology(snapshot);
  if (!topology.ok) return topology.failure;
  const displays = topology.displays;
  // R8 C1：windows 只读一次并立即快照；组合入口与歧义解析共用同一份快照。
  const windowList = snapshotWindowList(snapshot);
  if (!windowList.ok) return windowList.failure;
  const windows = windowList.windows;
  const snapshotUnitSlot = readOptionSlot(snapshot, 'coordinateUnit');
  if (snapshotUnitSlot.state === 'thrown') {
    return groundingFailure('COORDINATE_UNIT_INVALID', 'Snapshot coordinate unit could not be read safely.', { reason: 'unreadable_coordinate_unit' });
  }
  const snapshotUnit = optionValue(snapshotUnitSlot);
  // R9 P2：任何宿主对象 getter / Symbol 强转异常一律结构化拒绝，绝不外泄 TypeError。
  try {
    const ambiguity = resolveAmbiguousTargetWindow(windows, { targetApp, targetTitle, targetWindowId });
    if (!ambiguity.ok) return ambiguity;
    // 先校验全拓扑显示指标/DPI 合法性，再判屏作用域匹配，确保非法指标优先报 DISPLAY_METRICS_INVALID。
    const preScale = evaluateScaleConsistency(displays, snapshotUnit, { coordinateUnit });
    if (!preScale.ok) return preScale;
    const display = evaluateDisplayScope(displays, windows, { displayId, targetWindowId, resolvedWindow: ambiguity.window, point });
    if (!display.ok) return display;
    const scale = evaluateScaleConsistency(displays, snapshotUnit, { displayId: normalizeDisplayIdRaw(display.displayId), coordinateUnit });
    if (!scale.ok) return scale;
    return {
      ok: true,
      window: ambiguity.window,
      displayId: display.displayId,
      coordinateUnit: scale.coordinateUnit,
      scaleFactors: scale.scaleFactors,
    };
  } catch {
    return invalidOptionsFailure('unreadable_target');
  }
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
    const methodSlot = readOwnPropertySlot(call, 'method');
    // 违例/黑名单检测必须覆盖可观测属性：自有 method 缺失时仍读原型继承值；
    // 白名单放行才要求严格自有属性。method getter 抛错一律计违例（绝不误放行）。
    let method = optionValue(methodSlot);
    let methodUnreadable = methodSlot.state === 'thrown';
    if (methodSlot.state === 'absent') {
      try {
        const observable = call === null || call === undefined ? undefined : call.method;
        if (observable !== undefined) method = observable;
      } catch {
        methodUnreadable = true;
      }
    }
    const paramsSlot = readOwnPropertySlot(call, 'params');
    const params = optionValue(paramsSlot) ?? {};
    const kindSlot = readOwnPropertySlot(call, 'kind');
    const kind = optionValue(kindSlot);
    const responseSlot = readOwnPropertySlot(call, 'response');
    const hasResponse = responseSlot.state === 'value' && responseSlot.value !== undefined && responseSlot.value !== null;
    // 单次自有属性快照（getOwnPropertyDescriptor 一次读取 error/code/effect/dispatched）：
    // 与 classifyBackgroundHelperFailure / helper-client 共用同一保守判定口径。
    const evaluated = evaluateFailureRecord(call);
    const errorCode = typeof evaluated.code === 'string' ? evaluated.code : '';
    const effectLayer = evaluated.hasNested ? evaluated.inner : evaluated.outer;
    const errorEffect = typeof effectLayer.effect === 'string' ? effectLayer.effect : null;
    const dispatched = evaluated.layers.some(layer => layer.dispatched === true);
    // R9 A：任一层 requiresReadback === true（或非严格布尔 / 读取抛错）即计为错误证据，
    // 绝不允许「仅带 requiresReadback: true」的无 code 记录被当作零干扰放行。
    const hasError = kind === 'helper_error' || Boolean(errorCode)
      || evaluated.hasErrorField
      || evaluated.layers.some(layer => layer.unreadable === true || layer.codePresent || layer.effectPresent
        || layer.requiresReadback === true)
      || (typeof errorEffect === 'string' && errorEffect.trim().toLowerCase() === 'unknown');

    // unknown 优先：只有所有层均明确 not_dispatched、dispatched === false 且 code 属纯派发前白名单才放行；
    // 其余一律保守计入 unknown_effect 且 ok=false。
    const provenNotDispatched = hasError && evaluated.effect === 'not_dispatched';
    if (methodUnreadable) {
      record('unknown_effect', { method: null, code: errorCode || null, effect: errorEffect, dispatched, reason: 'unreadable_method' });
    } else if (hasError && !provenNotDispatched) {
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

    // R9 P2：params.action / elementId / 坐标一律单次描述符读取 + 严格类型判断；
    // 非字符串 action、读取抛错一律计违例（ok:false），绝不 String(action) 抛错外泄。
    let action = '';
    let elementId = null;
    let rawCoordinates = false;
    try {
      const actionSlot = readOwnPropertySlot(params, 'action');
      if (actionSlot.state === 'thrown') throw new Error('unreadable_action');
      const rawAction = actionSlot.state === 'value' ? actionSlot.value : undefined;
      if (rawAction !== undefined && rawAction !== null && typeof rawAction !== 'string') {
        record('unknown_effect', { method, action: null, reason: 'invalid_action' });
        continue;
      }
      action = typeof rawAction === 'string' ? rawAction.trim().toLowerCase() : '';
      const elementIdSlot = readOwnPropertySlot(params, 'elementId');
      if (elementIdSlot.state === 'thrown') throw new Error('unreadable_element_id');
      elementId = elementIdSlot.state === 'value' ? elementIdSlot.value : null;
      rawCoordinates = hasRawCoordinates(params);
    } catch {
      record('unknown_effect', { method, action: null, reason: 'unreadable_params' });
      continue;
    }
    if (!action) {
      record('unknown_effect', { method, action: null, reason: 'missing_action' });
      continue;
    }

    const pureSemantic = AUDIT_PURE_SEMANTIC_ACTIONS.has(action)
      && isA11yElementId(elementId)
      && !rawCoordinates;
    const observeOnly = AUDIT_OBSERVE_ONLY_ACTIONS.has(action) && !rawCoordinates;
    if (pureSemantic || observeOnly) continue;

    const detail = { method, action, elementId: safeRawLabel(elementId), rawCoordinates };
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
