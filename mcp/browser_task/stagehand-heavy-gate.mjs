/**
 * 配对 Chrome 扩展的 `chrome.debugger` 重命令错峰闸门。
 *
 * 多个任务 Tab 共享同一个 MV3 Service Worker 与同一条 Native Messaging 管道。
 * 实测表明，多个 Tab 同时向 `chrome.debugger` 砸入重命令（创建/attach、导航、截屏、全量无障碍树）
 * 会触发底层排队拥塞与批量超时，而轻命令（Runtime.evaluate、Input.*、DOM.*）以及
 * Agent 80% 以上的 LLM 推理耗时天然可以并行。
 *
 * 本模块只对重命令限流错峰，轻命令零排队直通，并保证排队等待时间不侵占命令自身的执行超时预算。
 */

const HEAVY_EXTENSION_OPS = new Set(['open']);

const HEAVY_CDP_METHODS = new Set([
  'Page.navigate',
  'Page.reload',
  'Page.navigateToHistoryEntry',
  'Page.captureScreenshot',
  'Accessibility.getFullAXTree',
  'DOMSnapshot.captureSnapshot',
]);

export function isHeavyExtensionOp(op, args = {}) {
  if (HEAVY_EXTENSION_OPS.has(op)) return true;
  if (op === 'command' && HEAVY_CDP_METHODS.has(args?.method)) return true;
  return false;
}

export function resolveHeavyConcurrency(envValue = process.env.AAP_STAGEHAND_HEAVY_CONCURRENCY, fallback = 1) {
  const defaultLimit = Number.isInteger(fallback) && fallback >= 1 && fallback <= 8 ? fallback : 1;
  const parsed = Number.parseInt(String(envValue ?? ''), 10);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 8) return parsed;
  return defaultLimit;
}

export function createHeavyCommandGate({ maxConcurrent = resolveHeavyConcurrency() } = {}) {
  let limit = Math.max(1, Math.min(8, Number.isInteger(maxConcurrent) ? maxConcurrent : 1));
  let active = 0;
  let totalQueued = 0;
  let totalHeavy = 0;
  let maxObservedQueue = 0;
  let totalWaitMs = 0;
  const queue = [];

  function drain() {
    while (active < limit && queue.length > 0) {
      const next = queue.shift();
      if (next.cancelled) continue;
      active += 1;
      const waitMs = Math.max(0, Math.round(performance.now() - next.enqueuedAt));
      totalWaitMs += waitMs;
      next.resolve(waitMs);
    }
  }

  function acquire(signal) {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error('Aborted while waiting for heavy command slot.'));
    }
    totalHeavy += 1;
    if (active < limit) {
      active += 1;
      return Promise.resolve(0);
    }
    totalQueued += 1;
    return new Promise((resolve, reject) => {
      const entry = {
        enqueuedAt: performance.now(),
        cancelled: false,
        resolve: waitMs => {
          cleanup();
          resolve(waitMs);
        },
        reject: err => {
          cleanup();
          reject(err);
        },
      };
      const onAbort = () => {
        if (entry.cancelled) return;
        entry.cancelled = true;
        const idx = queue.indexOf(entry);
        if (idx >= 0) queue.splice(idx, 1);
        entry.reject(signal.reason ?? new Error('Aborted while waiting for heavy command slot.'));
      };
      const cleanup = () => {
        signal?.removeEventListener?.('abort', onAbort);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      queue.push(entry);
      if (queue.length > maxObservedQueue) maxObservedQueue = queue.length;
    });
  }

  function release() {
    active = Math.max(0, active - 1);
    drain();
  }

  async function run(op, args, fn, { signal } = {}) {
    if (!isHeavyExtensionOp(op, args)) {
      return await fn(0);
    }
    const waitMs = await acquire(signal);
    try {
      return await fn(waitMs);
    } finally {
      release();
    }
  }

  function setMaxConcurrent(nextLimit) {
    const parsed = Number.parseInt(String(nextLimit ?? ''), 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 8) return limit;
    limit = parsed;
    drain();
    return limit;
  }

  function stats() {
    return {
      maxConcurrent: limit,
      active,
      queued: queue.length,
      totalHeavy,
      totalQueued,
      maxObservedQueue,
      totalWaitMs,
    };
  }

  return { run, stats, setMaxConcurrent };
}
