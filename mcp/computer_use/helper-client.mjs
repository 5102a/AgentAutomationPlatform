import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import readline from 'node:readline';
import { appendRuntimeEvent } from '../shared/trace-engine.mjs';

function readBinaryStamp(command) {
  if (typeof command !== 'string' || !isAbsolute(command)) return null;
  try {
    const info = statSync(command);
    return `${Math.trunc(info.mtimeMs)}:${info.size}`;
  } catch {
    return null;
  }
}

export function buildHelperSpawnOptions() {
  return {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  };
}

/**
 * 终止 Helper 前先发起的协作式取消：请求 Helper 进入 ActionInterrupt 并在 finally 中释放
 * 已按下的按键/鼠标按钮，避免强杀把键鼠卡在按下态。全平台统一发送（不再仅限 Windows）。
 */
export const HELPER_CANCEL_LINE = '{"id":"__cancel__","method":"cancel","params":{}}\n';

const READ_ONLY_METHODS = new Set([
  'health', 'ping', 'list_windows', 'capture', 'accessibility_tree',
  'cursor_position', 'overlay_status', 'guide_status',
  'wait_for_visual', 'wait_for_settle',
]);
const READ_ONLY_PERFORM_ACTIONS = new Set(['wait', 'wait_for_visual', 'wait_for_settle']);

/**
 * 判定一次 RPC 失败时的副作用口径：只读观察/等待为 not_dispatched，
 * 其余（任何可能已进入派发阶段的调用）一律 unknown，必须先读回核对。
 */
export function resolveDispatchEffect(method, params = {}) {
  if (READ_ONLY_METHODS.has(method)) return 'not_dispatched';
  if (method === 'perform_action' && READ_ONLY_PERFORM_ACTIONS.has(params?.action)) return 'not_dispatched';
  return 'unknown';
}

const NOT_DISPATCHED_CODES = new Set([
  'A11Y_ELEMENT_NOT_FOUND',
  'UIA_PATTERN_UNAVAILABLE',
  'UIA_ELEMENT_STALE',
  'UIPI_BLOCKED',
  'UIPI_ELEVATED_WINDOW',
]);

function targetErrorFields(err) {
  if (err === null || err === undefined || (typeof err !== 'object' && typeof err !== 'function')) {
    return { code: null, effect: null, dispatched: undefined, unreadable: false, hasAny: false };
  }
  const readOwn = key => {
    try {
      return Object.hasOwn(err, key) ? { has: true, value: err[key] } : { has: false, value: undefined };
    } catch {
      return { has: true, value: undefined, thrown: true };
    }
  };
  const codeSlot = readOwn('code');
  const effectSlot = readOwn('effect');
  const dispatchedSlot = readOwn('dispatched');
  let code = null;
  let effect = null;
  let dispatched;
  let unreadable = Boolean(codeSlot.thrown || effectSlot.thrown || dispatchedSlot.thrown);
  if (codeSlot.has && codeSlot.value !== undefined && codeSlot.value !== null) {
    if (typeof codeSlot.value === 'string') code = codeSlot.value.trim().toUpperCase();
    else unreadable = true;
  }
  if (effectSlot.has && effectSlot.value !== undefined && effectSlot.value !== null) {
    if (typeof effectSlot.value === 'string') effect = effectSlot.value;
    else unreadable = true;
  }
  if (dispatchedSlot.has && dispatchedSlot.value !== undefined && dispatchedSlot.value !== null) {
    if (typeof dispatchedSlot.value === 'boolean') dispatched = dispatchedSlot.value;
    else unreadable = true;
  }
  const hasAny = codeSlot.has || effectSlot.has || dispatchedSlot.has;
  return { code, effect, dispatched, unreadable, hasAny };
}

function isUnknownLike(effect) {
  return typeof effect === 'string' && effect.trim().toLowerCase() === 'unknown';
}

function layerProvenNotDispatched(layer, code) {
  return layer.unreadable !== true
    && layer.effect === 'not_dispatched'
    && layer.dispatched === false
    && typeof code === 'string'
    && NOT_DISPATCHED_CODES.has(code);
}

/**
 * 为错误补齐副作用口径；已显式标记的 effect 绝不覆写（尤其 unknown 不得降级为 not_dispatched）。
 * method 可以是冻结的派发元数据快照（createDispatchMeta），此时不再读取调用方可能已篡改的 params。
 * R6：显式 effect 通过单次自有属性快照 + 严格类型（dispatched 必须 boolean、code 必须 string、
 * 精简保守判定）归一化；矛盾层 unknown 永远保守优先。
 */
export function applyDispatchEffect(err, method, params = {}) {
  const fields = targetErrorFields(err);
  if (fields.effect === null) {
    if (fields.dispatched === true) {
      err.effect = 'unknown';
    } else if (method && typeof method === 'object' && method.effect) {
      err.effect = method.effect;
    } else {
      err.effect = resolveDispatchEffect(method, params);
    }
  } else {
    const proven = fields.unreadable !== true
      && fields.effect === 'not_dispatched'
      && fields.dispatched === false
      && typeof fields.code === 'string'
      && NOT_DISPATCHED_CODES.has(fields.code);
    err.effect = proven ? 'not_dispatched' : 'unknown';
  }
  err.requiresReadback = err.effect === 'unknown';
  return err;
}

/**
 * 派发瞬间冻结派发元数据快照：method / action / effect 在写入 stdin 前定型，
 * 之后调用方篡改 params.action 不得让 close/abort/exit 降级为 not_dispatched。
 */
export function createDispatchMeta(method, params = {}) {
  const action = params?.action === undefined || params?.action === null ? null : String(params.action);
  return Object.freeze({
    method,
    action,
    effect: resolveDispatchEffect(method, { action }),
  });
}

/**
 * 克隆独立错误对象：并发 _writev 共用同一底层错误（如 EPIPE）时，每个 pending 请求必须持有
 * 自己的错误实例，避免读请求先写入 not_dispatched 污染并发写请求。
 */
export function cloneDispatchError(err) {
  const cloned = err instanceof Error ? new Error(err.message) : new Error(String(err));
  if (err?.stack) cloned.stack = err.stack;
  for (const key of ['code', 'errno', 'syscall', 'path', 'effect', 'dispatched', 'requiresReadback']) {
    if (err?.[key] !== undefined) cloned[key] = err[key];
  }
  return cloned;
}

/**
 * 解析 Helper NDJSON 错误响应：必须保留协议层自带的 error.effect 与 error.dispatched，绝不丢弃。
 */
export function createHelperProtocolError(msg, dispatchMeta = null) {
  const readOwnSafe = (obj, key) => {
    try {
      return obj !== null && obj !== undefined && (typeof obj === 'object' || typeof obj === 'function') && Object.hasOwn(obj, key)
        ? obj[key]
        : undefined;
    } catch {
      return undefined;
    }
  };
  const errorObj = readOwnSafe(msg, 'error');
  const outer = targetErrorFields(msg);
  const inner = targetErrorFields(errorObj);
  const nestedObj = readOwnSafe(errorObj, 'error');
  const third = targetErrorFields(nestedObj);
  const hasThird = nestedObj !== null && nestedObj !== undefined && (typeof nestedObj === 'object' || typeof nestedObj === 'function');
  const message = (() => {
    try {
      if (errorObj && typeof errorObj === 'object' && Object.hasOwn(errorObj, 'message') && typeof errorObj.message === 'string') {
        return errorObj.message;
      }
    } catch {}
    return 'Desktop helper returned an error.';
  })();
  const err = new Error(message);
  const rawCode = (hasThird && third.code !== null ? third.code : (inner.code !== null ? inner.code : outer.code));
  err.code = typeof rawCode === 'string' && rawCode.length > 0 ? rawCode : 'HELPER_ERROR';
  const anyTrue = outer.dispatched === true || inner.dispatched === true || third.dispatched === true;
  const anyFalse = outer.dispatched === false || inner.dispatched === false || third.dispatched === false;
  const rawDispatched = anyTrue ? true : (anyFalse ? false : undefined);
  if (rawDispatched !== undefined) err.dispatched = rawDispatched;

  const layers = [];
  // 外层仅当其自身携带 code/effect/dispatched 时参与双层一致性判定（常规协议包外层无这些字段）。
  if (outer.hasAny) layers.push(outer);
  if (inner.hasAny || errorObj !== undefined || true) layers.push(inner);
  if (hasThird) layers.push(third);

  const explicitEffect = layers.some(layer => layer.effect !== null);
  const unreadable = layers.some(layer => layer.unreadable === true);
  const unknownLike = layers.some(layer => isUnknownLike(layer.effect));
  const codeForWhitelist = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : null;

  if (unknownLike || unreadable) {
    err.effect = 'unknown';
  } else if (explicitEffect) {
    const proven = layers.every(layer => layerProvenNotDispatched(layer, codeForWhitelist));
    err.effect = proven ? 'not_dispatched' : 'unknown';
  }
  if (err.dispatched === true) err.effect = 'unknown';
  if (err.effect === 'not_dispatched' && err.dispatched !== false) err.effect = 'unknown';
  return applyDispatchEffect(err, dispatchMeta ?? msg?.method ?? 'unknown', {});
}

/**
 * 模块私有重试冻结快照表：外部无法枚举或注入。
 * 值形如 { paramsJson, frozenParams, dispatchMeta }，全程 Object.freeze。
 */
const FROZEN_RETRIES = new WeakMap();

function createRetryToken({ paramsJson, frozenParams, dispatchMeta }) {
  const token = Object.freeze({});
  FROZEN_RETRIES.set(token, Object.freeze({
    paramsJson,
    frozenParams: Object.freeze(dispatchMeta ? frozenParams : {}),
    dispatchMeta,
  }));
  return token;
}

/**
 * 管理常驻 Desktop Helper 子进程（NDJSON over stdio）。
 * - 单进程串行或并发请求按 id 精准匹配；
 * - 异常退出时拒绝在途请求并在下次调用自动重启；
 * - 检测到原生 Helper 二进制更新且当前空闲时自动热重启；
 * - 全程设置 windowsHide: true，遵守 AAP 跨平台隐藏链约束。
 */
export class HelperClient {
  constructor(launchSpec, { requestTimeoutMs = 20_000, forceKillDelayMs = 600, env = process.env, timers = {} } = {}) {
    this.launchSpec = launchSpec;
    this.requestTimeoutMs = requestTimeoutMs;
    this.forceKillDelayMs = forceKillDelayMs;
    this.env = env;
    // RPC 超时定时器可注入（确定性测试用）；默认使用全局定时器。进程强杀兜底定时器不注入。
    this.setTimeout = timers.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeout = timers.clearTimeout ?? (handle => clearTimeout(handle));
    this.child = null;
    this.rl = null;
    this.binaryStamp = null;
    this.pending = new Map();
    this.eventListeners = new Set();
    this.diagnosticListeners = new Set();
    this.closed = false;
    this._startPromise = null;
  }

  onEvent(listener) {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onDiagnostic(listener) {
    this.diagnosticListeners.add(listener);
    return () => this.diagnosticListeners.delete(listener);
  }

  emitDiagnostic(entry, { persistRuntime = false } = {}) {
    for (const listener of this.diagnosticListeners) {
      try { listener(entry); } catch {}
    }
    if (persistRuntime) {
      // 单测在 NODE_TEST_CONTEXT 下未显式隔离 AAP_DATA_DIR 时，绝不污染宿主机真实 runtime/events.jsonl
      const inUnisolatedTest = Boolean(process.env.NODE_TEST_CONTEXT) && !this.env?.AAP_DATA_DIR?.trim();
      if (!inUnisolatedTest) {
        void appendRuntimeEvent({ component: 'desktop_helper', ...entry }, { env: this.env });
      }
    }
  }

  _isChildAlive(child) {
    return Boolean(child && child.exitCode === null && child.signalCode === null);
  }

  _terminateChild(child, forceDelayMs = this.forceKillDelayMs) {
    if (!this._isChildAlive(child)) return Promise.resolve();
    return new Promise(resolve => {
      let done = false;
      let forceTimer = null;
      let safetyTimer = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (forceTimer) clearTimeout(forceTimer);
        if (safetyTimer) clearTimeout(safetyTimer);
        child.off?.('exit', finish);
        child.off?.('close', finish);
        resolve();
      };
      child.once?.('exit', finish);
      child.once?.('close', finish);
      // 全平台先发 cancel 并关闭 stdin：让 Helper 触发 ActionInterrupt 进入 finally 释放已按下的键鼠。
      // Windows 上直接 kill('SIGTERM') 等同于 TerminateProcess 硬杀，会导致正在执行的 drag/key_hold 卡死键鼠，
      // 因此 Windows 不发 SIGTERM，仅靠 cancel + stdin 关闭自然退出，超时后再 SIGKILL 兜底。
      try { child.stdin?.write(HELPER_CANCEL_LINE); } catch {}
      try { child.stdin?.end(); } catch {}
      if (process.platform !== 'win32') {
        try { child.kill('SIGTERM'); } catch {}
      }
      const effectiveForceDelay = process.platform === 'win32' ? Math.max(250, Math.min(forceDelayMs, 600)) : forceDelayMs;
      forceTimer = setTimeout(() => {
        // Node.js 中调用 kill('SIGTERM') 后 child.killed 会立即变为 true；必须检查 exitCode 与 signalCode 确认仍存活
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, effectiveForceDelay);
      forceTimer.unref?.();
      safetyTimer = setTimeout(finish, effectiveForceDelay + 1000);
      safetyTimer.unref?.();
    });
  }

  _spawnChild() {
    this.binaryStamp = readBinaryStamp(this.launchSpec.command);
    const child = spawn(this.launchSpec.command, this.launchSpec.args, buildHelperSpawnOptions());
    this.child = child;

    let stderrTail = '';
    child.stderr?.on('data', chunk => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1500);
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;
    rl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg.event && !msg.id) {
        for (const listener of this.eventListeners) {
          try { listener(msg); } catch {}
        }
        return;
      }
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      this.clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        // 协议层自带的 error.effect / error.dispatched 必须保留，绝不丢弃。
        // 任何畸形 error 字段（如 { toString: null } / 抛错 getter）都不得抛未捕获异常卡死 Promise。
        try {
          entry.reject(createHelperProtocolError(msg, entry.dispatchMeta ?? null));
        } catch {
          const fallback = new Error('Desktop helper returned an unreadable error.');
          fallback.code = 'HELPER_ERROR';
          fallback.effect = 'unknown';
          fallback.requiresReadback = true;
          entry.reject(fallback);
        }
      }
    });

    const failAll = reason => {
      // 已被 poisonAndRestart 摘除的旧子进程异步退出时，绝不误伤新启动子进程的 pending 请求
      if (this.child !== child) return;
      const entries = [...this.pending.values()];
      this.pending.clear();
      for (const entry of entries) {
        this.clearTimeout(entry.timer);
        // 每个在途请求持有独立错误对象，并按派发瞬间冻结的元数据判定副作用口径。
        const err = new Error(`${reason}${stderrTail ? ` (${stderrTail.trim()})` : ''}`);
        err.code = 'HELPER_EXITED';
        entry.reject(applyDispatchEffect(err, entry.dispatchMeta ?? entry.method, entry.params));
      }
      if (this.child === child) {
        this.child = null;
        this.rl = null;
      }
    };

    child.stdin?.on('error', err => {
      this.emitDiagnostic({ kind: 'helper_stdin_error', message: String(err?.message || err).slice(0, 200) }, { persistRuntime: true });
      failAll(`Helper stdin error: ${err.message}`);
    });
    child.on('error', err => {
      this.emitDiagnostic({ kind: 'helper_process_error', message: String(err?.message || err).slice(0, 200) }, { persistRuntime: true });
      failAll(`Helper process error: ${err.message}`);
    });
    child.on('exit', (code, signal) => {
      rl.close();
      if (!this.closed && this.child === child && code !== 0) {
        this.emitDiagnostic({
          kind: 'helper_exited',
          code,
          signal,
          pendingCount: this.pending.size,
          stderrTail: stderrTail.trim().slice(-240),
        }, { persistRuntime: true });
      }
      failAll(`Helper process exited (code=${code}, signal=${signal})`);
    });
  }

  async ensureStarted() {
    if (this.closed) throw new Error('HelperClient has been closed.');
    if (this._startPromise) {
      await this._startPromise;
      if (this._isChildAlive(this.child)) return;
    }
    if (this._isChildAlive(this.child)) {
      // 空闲时检查 Helper 二进制是否已重编/更新，若是则先等待旧进程退出/强杀再拉起新版，避免双实例抢占全局热键
      if (this.pending.size === 0 && this.binaryStamp) {
        const latestStamp = readBinaryStamp(this.launchSpec.command);
        if (latestStamp && latestStamp !== this.binaryStamp) {
          this.emitDiagnostic({ kind: 'helper_binary_reloaded', command: this.launchSpec.command }, { persistRuntime: true });
          const stale = this.child;
          this.child = null;
          this.rl?.close();
          this.rl = null;
          this._startPromise = this._terminateChild(stale).then(() => {
            this._startPromise = null;
            if (!this.closed) this._spawnChild();
          }, err => {
            this._startPromise = null;
            throw err;
          });
          await this._startPromise;
          return;
        }
      }
      return;
    }
    this._spawnChild();
  }

  poisonAndRestart(reason = 'HELPER_TIMEOUT') {
    this.emitDiagnostic({ kind: 'helper_restarted', reason, pendingCount: this.pending.size }, { persistRuntime: true });
    const child = this.child;
    this.child = null;
    this.rl?.close();
    this.rl = null;
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      this.clearTimeout(entry.timer);
      // 每个在途请求单独构造错误：派发阶段失败的副作用口径必须各自保留 unknown。
      const err = new Error(`Desktop helper poisoned and restarted (${reason}).`);
      err.code = reason;
      entry.reject(applyDispatchEffect(err, entry.dispatchMeta ?? entry.method, entry.params));
    }
    void this._terminateChild(child);
  }

  /**
   * 发起一次 RPC。外部 options 中的 _frozen / _retried 一律不接受：
   * 重试冻结快照只能通过模块私有 WeakMap 令牌在内部传递，封死外部注入。
   */
  async call(method, params = {}, { timeoutMs = this.requestTimeoutMs, signal, _retryToken = null } = {}) {
    const frozenSnapshot = _retryToken !== null && typeof _retryToken === 'object'
      ? FROZEN_RETRIES.get(_retryToken) ?? null
      : null;
    return this._callInternal(method, params, { timeoutMs, signal, retried: frozenSnapshot !== null, frozen: frozenSnapshot });
  }

  async _callInternal(method, params = {}, { timeoutMs, signal, retried = false, frozen = null } = {}) {
    if (signal?.aborted) {
      const err = new Error('Desktop helper call aborted.');
      err.code = 'ABORTED';
      applyDispatchEffect(err, frozen?.dispatchMeta ?? method, frozen?.dispatchMeta ? undefined : params);
      throw err;
    }
    await this.ensureStarted();
    // ensureStarted 等待完成后再次复查取消：已取消则绝不写入。
    if (signal?.aborted) {
      const err = new Error('Desktop helper call aborted before dispatch.');
      err.code = 'ABORTED';
      applyDispatchEffect(err, frozen?.dispatchMeta ?? method, frozen?.dispatchMeta ? undefined : params);
      throw err;
    }
    const id = randomUUID();
    // 首帧仅序列化一次并冻结原始 paramsJson 字符串（保留精确 JSON 数值）与派发元数据；
    // 超时重试复用私有冻结快照，绝不重新读取调用方可变 params。
    let paramsJson;
    let frozenParams;
    let dispatchMeta;
    if (frozen !== null) {
      paramsJson = frozen.paramsJson;
      frozenParams = frozen.frozenParams;
      dispatchMeta = frozen.dispatchMeta;
    } else {
      let serialized;
      try {
        serialized = JSON.stringify(params);
      } catch {
        serialized = '{}';
      }
      paramsJson = typeof serialized === 'string' ? serialized : '{}';
      // 派发元数据必须取自序列化后的纯数据对象：杜绝双读 getter / { toJSON, toString }
      // 导致「线缆写 click、元数据标 wait/not_dispatched」的错配。
      try {
        frozenParams = JSON.parse(paramsJson) ?? {};
      } catch {
        frozenParams = {};
      }
      dispatchMeta = createDispatchMeta(method, frozenParams);
    }
    const payloadLine = `{"id":${JSON.stringify(id)},"method":${JSON.stringify(method)},"params":${paramsJson}}`;
    const payload = payloadLine + '\n';
    const effectiveMethod = dispatchMeta.method;
    const wireParams = frozenParams;
    const isReadOnlyMethod = READ_ONLY_METHODS.has(method)
      || (method === 'perform_action' && READ_ONLY_PERFORM_ACTIONS.has(dispatchMeta.action));
    const isBlockingRpc = method === 'wait_for_visual'
      || method === 'wait_for_settle'
      || (method === 'perform_action' && ['wait_for_visual', 'wait_for_settle', 'wait', 'key_hold', 'drag', 'drag_path'].includes(dispatchMeta.action));

    const started = performance.now();
    try {
      const res = await new Promise((resolve, reject) => {
        const cleanup = () => {
          this.clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          cleanup();
          const err = new Error(`Desktop helper call '${method}' aborted.`);
          err.code = 'ABORTED';
          applyDispatchEffect(err, dispatchMeta);
          if (isBlockingRpc) {
            this.poisonAndRestart('ABORTED');
          }
          reject(err);
        };
        const timer = this.setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          cleanup();
          const err = new Error(`Desktop helper call '${method}' timed out after ${timeoutMs}ms.`);
          err.code = isReadOnlyMethod ? 'HELPER_TIMEOUT' : 'HELPER_TIMEOUT_AFTER_DISPATCH';
          // 派发后超时必须保留 unknown（严禁降级为 not_dispatched），并要求先读回核对。
          err.effect = isReadOnlyMethod ? 'not_dispatched' : 'unknown';
          applyDispatchEffect(err, dispatchMeta);
          reject(err);
        }, timeoutMs);
        timer.unref?.();

        signal?.addEventListener('abort', onAbort, { once: true });
        this.pending.set(id, {
          timer,
          method: effectiveMethod,
          params: frozenParams,
          dispatchMeta,
          resolve: value => {
            cleanup();
            resolve(value);
          },
          reject: err => {
            cleanup();
            reject(err);
          },
        });

        // 真正写入前再次复查取消；同步抛错必须立即清理 pending 并正确 reject。
        if (signal?.aborted) {
          this.pending.delete(id);
          cleanup();
          const err = new Error(`Desktop helper call '${method}' aborted before write.`);
          err.code = 'ABORTED';
          applyDispatchEffect(err, dispatchMeta);
          reject(err);
          return;
        }
        try {
          // 并发请求在超时重启后 child/stdin 可能已置空：不得抛未捕获 TypeError 卡死 Promise。
          const stdin = this.child?.stdin;
          if (!stdin || typeof stdin.write !== 'function') {
            this.pending.delete(id);
            cleanup();
            const err = new Error(`Desktop helper stdin is unavailable for '${method}' (restarting).`);
            err.code = 'HELPER_STDIN_UNAVAILABLE';
            reject(applyDispatchEffect(err, dispatchMeta));
            return;
          }
          stdin.write(payload, err => {
            if (err && this.pending.has(id)) {
              this.pending.delete(id);
              cleanup();
              // 并发 _writev 可能共用同一底层错误对象：必须克隆后再挂各自的 effect。
              reject(applyDispatchEffect(cloneDispatchError(err), dispatchMeta));
            }
          });
        } catch (writeErr) {
          if (this.pending.has(id)) this.pending.delete(id);
          cleanup();
          reject(applyDispatchEffect(cloneDispatchError(writeErr), dispatchMeta));
        }
      });
      const durationMs = Math.round(performance.now() - started);
      if (durationMs >= 1500) {
        this.emitDiagnostic({ kind: 'helper_slow_rpc', method, durationMs });
      }
      return res;
    } catch (err) {
      const durationMs = Math.round(performance.now() - started);
      if (err?.code !== 'ABORTED') {
        this.emitDiagnostic({
          kind: 'helper_rpc_error',
          method,
          code: err?.code || 'HELPER_ERROR',
          message: String(err?.message || err).slice(0, 200),
          durationMs,
        });
      }
      if (err?.code === 'HELPER_TIMEOUT' || err?.code === 'HELPER_TIMEOUT_AFTER_DISPATCH') {
        this.poisonAndRestart(err.code);
        if (isReadOnlyMethod && !retried && !signal?.aborted && frozen === null) {
          const token = createRetryToken({ paramsJson, frozenParams, dispatchMeta });
          return await this._callInternal(effectiveMethod, {}, {
            timeoutMs,
            signal,
            retried: true,
            frozen: FROZEN_RETRIES.get(token),
          });
        }
        if (isReadOnlyMethod && !retried && !signal?.aborted && frozen !== null) {
          return await this._callInternal(effectiveMethod, {}, {
            timeoutMs,
            signal,
            retried: true,
            frozen,
          });
        }
      }
      throw err;
    }
  }

  async close() {
    this.closed = true;
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      this.clearTimeout(entry.timer);
      const closeErr = new Error('Desktop helper client closed.');
      closeErr.code = 'HELPER_CLOSED';
      entry.reject(applyDispatchEffect(closeErr, entry.dispatchMeta ?? entry.method, entry.params));
    }
    const child = this.child;
    this.child = null;
    this.rl?.close();
    this.rl = null;
    await this._terminateChild(child);
  }
}
