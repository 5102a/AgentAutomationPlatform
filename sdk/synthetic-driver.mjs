/**
 * AAP SDK 内置合成 fixture 驱动（零外部依赖、HOST-SAFE-01）。
 *
 * 仅操作内存中的合成目标模型：不启动浏览器、不触碰真实桌面、不抢焦点、不注入键鼠、
 * 不读写剪贴板。目标身份由创建时分配的不可变 targetId / instanceToken 决定，
 * 名称与位置仅用于展示和显式选择器匹配；关闭后重建的同名同位置对象会获得新身份。
 */
const DOMAINS = new Set(['browser', 'desktop', 'host']);
const ACTION_TYPES = ['read_text', 'set_text', 'click'];

function clone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function normalizePosition(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  return {
    x: Number.isFinite(Number(value.x)) ? Number(value.x) : 0,
    y: Number.isFinite(Number(value.y)) ? Number(value.y) : 0,
    width: Number.isFinite(Number(value.width)) ? Number(value.width) : 800,
    height: Number.isFinite(Number(value.height)) ? Number(value.height) : 600,
  };
}

const ACTION_KEYS_BY_TYPE = {
  read_text: new Set(['type', 'selector']),
  set_text: new Set(['type', 'selector', 'value']),
  click: new Set(['type', 'selector']),
};

function normalizeAction(action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) return null;
  const type = String(action.type || '');
  if (!Object.hasOwn(ACTION_KEYS_BY_TYPE, type)) return null;
  const allowedKeys = ACTION_KEYS_BY_TYPE[type];
  if (!allowedKeys) return null;
  for (const key of Object.keys(action)) {
    if (!allowedKeys.has(key)) return null;
  }
  if (typeof action.selector !== 'string' || !action.selector.trim()) return null;
  if (type === 'set_text' && typeof action.value !== 'string') return null;
  return {
    type,
    selector: action.selector,
    ...(type === 'set_text' ? { value: action.value } : {}),
  };
}

export function createSyntheticFixtureDriver({ app = 'demo-app' } = {}) {
  const defaultApp = String(app || 'demo-app');
  const device = Object.freeze({ id: 'synthetic-device', screen: 'primary' });
  const targets = new Map();
  const tombstones = new Map();
  const events = [];
  const waiters = new Set();
  let targetSeq = 0;
  let eventSeq = 0;
  let pendingHold = null;
  let pendingReceiptLoss = null;

  function emit(type, data = {}) {
    const event = { seq: ++eventSeq, type, at: new Date().toISOString(), ...data };
    events.push(event);
    for (const waiter of [...waiters]) {
      if (waiter.type !== type) continue;
      if (waiter.predicate && !waiter.predicate(event)) continue;
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(clone(event));
    }
    return event;
  }

  function descriptor(target) {
    return {
      targetId: target.targetId,
      instanceToken: target.instanceToken,
      domain: target.domain,
      app: target.app,
      title: target.title,
      position: { ...target.position },
      ...(target.url !== undefined ? { url: target.url } : {}),
      focused: Boolean(target.focused),
      device: { ...device },
      dispatchTarget: target.targetId,
    };
  }

  function snapshot(target) {
    return {
      targetId: target.targetId,
      instanceToken: target.instanceToken,
      domain: target.domain,
      app: target.app,
      title: target.title,
      position: { ...target.position },
      ...(target.url !== undefined ? { url: target.url } : {}),
      focused: Boolean(target.focused),
      fields: clone(target.fields),
      writeCount: target.writes.length,
      writes: clone(target.writes),
    };
  }

  function addTarget({
    domain = 'browser',
    app: targetApp = defaultApp,
    title = 'Untitled',
    position,
    url,
    fields = {},
    focused = false,
  } = {}) {
    if (!DOMAINS.has(domain)) throw Object.assign(new Error(`Unsupported synthetic domain: ${domain}`), { code: 'INVALID_DOMAIN' });
    const id = `tgt_${domain}_${++targetSeq}`;
    let resolveClosed;
    const closedPromise = new Promise(resolve => { resolveClosed = resolve; });
    const target = {
      targetId: id,
      instanceToken: `inst_${domain}_${targetSeq}`,
      domain,
      app: String(targetApp || defaultApp),
      title: String(title || 'Untitled'),
      position: normalizePosition(position),
      ...(url !== undefined ? { url: String(url) } : {}),
      focused: false,
      fields: clone(fields && typeof fields === 'object' ? fields : {}),
      writes: [],
      closedPromise,
      resolveClosed,
    };
    targets.set(id, target);
    if (focused) {
      for (const other of targets.values()) other.focused = false;
      target.focused = true;
      emit('focus_changed', { targetId: id, previousTargetId: null });
    }
    emit('target_created', { targetId: id, domain, app: target.app, title: target.title, position: { ...target.position } });
    return descriptor(target);
  }

  function listTargets({ domain, app: targetApp } = {}) {
    return [...targets.values()]
      .filter(target => (!domain || target.domain === domain) && (!targetApp || target.app === targetApp))
      .map(descriptor);
  }

  function inspectTarget({ targetId } = {}) {
    const target = targets.get(targetId);
    if (!target) return null;
    return { ...descriptor(target), fields: clone(target.fields), writeCount: target.writes.length };
  }

  function focusTarget(targetId) {
    const target = targets.get(targetId);
    if (!target) return null;
    const previousTargetId = [...targets.values()].find(item => item.focused)?.targetId ?? null;
    for (const item of targets.values()) item.focused = false;
    target.focused = true;
    emit('focus_changed', { targetId, previousTargetId });
    return descriptor(target);
  }

  function closeTarget(targetId) {
    const target = targets.get(targetId);
    if (!target) return false;
    targets.delete(targetId);
    target.focused = false;
    tombstones.set(targetId, snapshot(target));
    target.resolveClosed();
    emit('target_closed', { targetId, domain: target.domain, app: target.app, title: target.title, position: { ...target.position } });
    return true;
  }

  function getTargetState(targetId) {
    const live = targets.get(targetId);
    if (live) return { exists: true, ...snapshot(live) };
    const dead = tombstones.get(targetId);
    if (dead) return { exists: false, ...clone(dead) };
    return null;
  }

  function holdNextAction({ delayMs = 50, when = 'before_write' } = {}) {
    const phase = String(when || 'before_write');
    if (!['before_write', 'after_write'].includes(phase)) {
      throw Object.assign(new Error(`Unsupported hold phase: ${phase}`), { code: 'INVALID_ARGS' });
    }
    pendingHold = { delayMs: Math.max(0, Number(delayMs) || 0), when: phase };
  }

  function loseNextReceipt({ mode = 'unknown' } = {}) {
    pendingReceiptLoss = { mode: String(mode || 'unknown') === 'throw' ? 'throw' : 'unknown' };
  }

  function waitForEvent(type, { predicate = null, timeoutMs = 2_000 } = {}) {
    return new Promise((resolve, reject) => {
      const waiter = { type: String(type), predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(Object.assign(new Error(`Timed out waiting for synthetic driver event "${type}".`), { code: 'WAIT_TIMEOUT' }));
      }, Math.max(1, Number(timeoutMs) || 2_000));
      waiters.add(waiter);
    });
  }

  async function waitForHoldOrAbort(target, signal, delayMs) {
    if (signal?.aborted) return { aborted: true, targetClosed: false };
    let timer = null;
    let onAbort = null;
    try {
      const delayPromise = new Promise(resolve => {
        timer = setTimeout(() => resolve({ aborted: false, targetClosed: false, timedOut: true }), delayMs);
      });
      const abortPromise = new Promise(resolve => {
        onAbort = () => resolve({ aborted: true, targetClosed: false });
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      const closedPromise = target.closedPromise.then(() => ({ aborted: false, targetClosed: true }));
      return await Promise.race([delayPromise, abortPromise, closedPromise]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  async function performAction({ domain, targetId, action: rawAction, operationId = '', signal, expectedInstanceToken } = {}) {
    const action = normalizeAction(rawAction);
    if (!action) {
      return { ok: false, effect: 'not_dispatched', error: { code: 'INVALID_ACTION', message: 'Unsupported synthetic action.' } };
    }
    emit('action_requested', { targetId, operationId, actionType: action.type, selector: action.selector, domain });
    if (signal?.aborted) {
      emit('action_aborted', { targetId, operationId, actionType: action.type, reason: 'cancelled' });
      return { ok: false, effect: 'not_dispatched', error: { code: 'TASK_CANCELLED', message: 'Action cancelled before dispatch.' } };
    }
    const target = targets.get(targetId);
    if (!target || (domain && target.domain !== domain)) {
      emit('action_blocked', { targetId, operationId, actionType: action.type, reason: 'target_unavailable' });
      return {
        ok: false,
        effect: 'not_dispatched',
        error: { code: 'TARGET_UNAVAILABLE', message: 'Bound target no longer exists; rebind required.', requiresRebind: true },
        requiresRebind: true,
      };
    }
    if (expectedInstanceToken && target.instanceToken !== expectedInstanceToken) {
      emit('action_blocked', { targetId, operationId, actionType: action.type, reason: 'identity_changed' });
      return {
        ok: false,
        effect: 'not_dispatched',
        error: { code: 'TARGET_IDENTITY_CHANGED', message: 'Bound target identity changed; rebind required.', requiresRebind: true },
        requiresRebind: true,
      };
    }

    if (pendingHold && pendingHold.when === 'before_write') {
      const hold = pendingHold;
      pendingHold = null;
      emit('action_holding', { targetId, operationId, actionType: action.type, selector: action.selector, delayMs: hold.delayMs });
      const outcome = await waitForHoldOrAbort(target, signal, hold.delayMs);
      if (outcome.aborted) {
        emit('action_aborted', { targetId, operationId, actionType: action.type, reason: 'cancelled' });
        return { ok: false, effect: 'not_dispatched', error: { code: 'TASK_CANCELLED', message: 'Action cancelled before dispatch.' } };
      }
      if (outcome.targetClosed || !targets.has(targetId)) {
        emit('action_blocked', { targetId, operationId, actionType: action.type, reason: 'target_unavailable' });
        return {
          ok: false,
          effect: 'not_dispatched',
          error: { code: 'TARGET_UNAVAILABLE', message: 'Bound target closed before dispatch; rebind required.', requiresRebind: true },
          requiresRebind: true,
        };
      }
      if (signal?.aborted) {
        emit('action_aborted', { targetId, operationId, actionType: action.type, reason: 'cancelled' });
        return { ok: false, effect: 'not_dispatched', error: { code: 'TASK_CANCELLED', message: 'Action cancelled before dispatch.' } };
      }
    }

    if (action.type === 'read_text') {
      const value = Object.prototype.hasOwnProperty.call(target.fields, action.selector) ? target.fields[action.selector] : null;
      const result = { selector: action.selector, value };
      emit('action_completed', { targetId, operationId, actionType: action.type, selector: action.selector });
      return { ok: true, effect: 'not_dispatched', result, targetId, operationId, actionType: action.type };
    }

    const before = action.type === 'set_text'
      ? (Object.prototype.hasOwnProperty.call(target.fields, action.selector) ? target.fields[action.selector] : null)
      : (Number.isFinite(Number(target.fields[action.selector])) ? Number(target.fields[action.selector]) : 0);
    const after = action.type === 'set_text' ? action.value : before + 1;
    target.fields[action.selector] = after;
    const write = {
      seq: target.writes.length + 1,
      operationId,
      type: action.type,
      selector: action.selector,
      before,
      after,
      at: new Date().toISOString(),
    };
    target.writes.push(write);
    emit('write_applied', { targetId, operationId, actionType: action.type, selector: action.selector, before, after });
    if (pendingHold && pendingHold.when === 'after_write') {
      // Write is already applied; receipt is withheld until the hold resolves.
      // Cancellation or target close during this window yields an unknown
      // outcome (write happened, receipt never delivered).
      const hold = pendingHold;
      pendingHold = null;
      emit('action_holding', { targetId, operationId, actionType: action.type, selector: action.selector, delayMs: hold.delayMs, when: 'after_write' });
      const outcome = await waitForHoldOrAbort(target, signal, hold.delayMs);
      if (outcome.aborted || outcome.targetClosed || !targets.has(targetId) || signal?.aborted) {
        emit('receipt_lost', { targetId, operationId, actionType: action.type, selector: action.selector, mode: 'cancelled_after_write' });
        return {
          ok: false,
          effect: 'unknown',
          error: { code: 'EFFECT_UNKNOWN', message: 'Write was applied before cancellation but its receipt was not delivered; verify target state before retrying.' },
        };
      }
    }
    if (pendingReceiptLoss) {
      const loss = pendingReceiptLoss;
      pendingReceiptLoss = null;
      emit('receipt_lost', { targetId, operationId, actionType: action.type, selector: action.selector, mode: loss.mode });
      const message = 'Write was applied but its receipt was lost before delivery; verify target state before retrying.';
      if (loss.mode === 'throw') {
        throw Object.assign(new Error(message), { code: 'EFFECT_UNKNOWN' });
      }
      return { ok: false, effect: 'unknown', error: { code: 'EFFECT_UNKNOWN', message } };
    }
    emit('action_completed', { targetId, operationId, actionType: action.type, selector: action.selector });
    return { ok: true, effect: 'applied', result: { selector: action.selector, before, after }, targetId, operationId, actionType: action.type };
  }

  function capabilities() {
    const limitation = {
      code: 'SYNTHETIC_FIXTURE',
      reason: 'Actions run against an in-memory fixture; no real browser, profile, network, desktop window, input injection, clipboard, or user account is touched.',
    };
    return {
      name: 'synthetic',
      synthetic: true,
      domains: {
        browser: {
          available: true,
          operations: [...ACTION_TYPES],
          limitations: [{ ...limitation }],
        },
        desktop: {
          available: true,
          operations: [...ACTION_TYPES],
          limitations: [{ ...limitation }],
        },
        host: {
          available: true,
          operations: [...ACTION_TYPES],
          limitations: [{ ...limitation }],
        },
      },
      limitations: [{ ...limitation }],
    };
  }

  return {
    name: 'synthetic',
    synthetic: true,
    capabilities,
    getDevice: () => ({ ...device }),
    addTarget,
    listTargets,
    inspectTarget,
    focusTarget,
    closeTarget,
    getTargetState,
    holdNextAction,
    loseNextReceipt,
    waitForEvent,
    performAction,
    events: () => clone(events),
  };
}
