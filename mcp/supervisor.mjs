#!/usr/bin/env node
/**
 * AAP MCP 热重载常驻外壳（Supervisor Shim）。
 *
 * 架构：
 *   AI Client ◄──(永不断开的 stdio JSON-RPC)──► supervisor.mjs ◄──(内部子进程 stdio)──► Worker (真实 MCP)
 *
 * 能力：
 * 1. 保持与 AI 客户端的 stdio 管道永不断开，缓存并代为重放 MCP initialize 握手；
 * 2. 自动检测入口真实路径（current symlink 切换）、.generation 标记文件或入口 mtime 变化；
 * 3. 在途请求保护（Drain-then-Reload）：有在途调用时等待完成后再切换，空闲时立即热切；
 * 4. 新 Worker 就绪后自动对比 tools/list 摘要，变化时推送标准 notifications/tools/list_changed；
 * 5. 全程零第三方依赖，Windows 子进程严格设置 windowsHide: true。
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, watch } from 'node:fs';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { resolveAapUpdateHome } from './shared/aap-paths.mjs';
import { appendRuntimeEvent } from './shared/trace-engine.mjs';

const serverName = process.argv[2]?.trim();
const rawEntryPath = process.argv[3]?.trim();

if (!serverName || !rawEntryPath) {
  process.stderr.write('Usage: node supervisor.mjs <server-name> <entry-path>\n');
  process.exit(2);
}

const entryPath = resolve(rawEntryPath);
const updateHome = resolveAapUpdateHome(process.env);
const mcpRootDir = resolveMcpRoot(entryPath);
const generationFile = process.env.AAP_MCP_GENERATION_FILE?.trim()
  ? resolve(process.env.AAP_MCP_GENERATION_FILE.trim())
  : join(mcpRootDir, '.generation');

const WORKER_INIT_TIMEOUT_MS = Number(process.env.AAP_MCP_RELOAD_TIMEOUT_MS || 15_000);
const WORKER_GRACEFUL_STOP_MS = 1_500;
const WORKER_HARD_STOP_MS = 1_500;
const BAD_FINGERPRINT_TTL_MS = (() => {
  const raw = Number(process.env.AAP_MCP_BAD_FINGERPRINT_TTL_MS || 60_000);
  return Number.isFinite(raw) && raw > 0 ? raw : 60_000;
})();
const WORKER_IDLE_SHUTDOWN_MS = (() => {
  const raw = process.env.AAP_MCP_IDLE_SHUTDOWN_MS;
  if (raw === undefined || raw === '') return 300_000;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
})();

function resolveMcpRoot(targetEntry) {
  const dir = dirname(targetEntry);
  // Recovery can temporarily remove shared files. The configured entry still
  // identifies the managed root even if the host did not inherit AAP_UPDATE_HOME.
  for (const root of [dir, dirname(dir)]) {
    if (root === resolve(root, '../../current/mcp')) return root;
  }
  // 支持一级入口（如 <mcpRoot>/hub.mjs）与二级子目录入口（如 <mcpRoot>/<dir>/<entry>.mjs）
  if (existsSync(join(dir, 'shared')) || existsSync(join(dir, 'catalog.mjs')) || existsSync(join(dir, 'supervisor.mjs'))) {
    return dir;
  }
  const parent = resolve(dir, '..');
  if (existsSync(join(parent, 'shared')) || existsSync(join(parent, 'catalog.mjs')) || existsSync(join(parent, 'supervisor.mjs'))) {
    return parent;
  }
  return join(updateHome, 'current', 'mcp');
}

function logInfo(message) {
  process.stderr.write(`[aap-mcp-supervisor:${serverName}] ${message}\n`);
}

function writeClientMessage(msg) {
  if (shuttingDown) return;
  try {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  } catch {
    // stdout 已关闭时忽略
  }
}

async function computeDirStamp(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  let latestMtime = 0;
  let totalSize = 0;
  let count = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (!name.endsWith('.mjs') || name.endsWith('.test.mjs')) continue;
    const info = await stat(join(dir, name)).catch(() => null);
    if (!info) continue;
    count += 1;
    totalSize += info.size;
    const m = Math.trunc(info.mtimeMs);
    if (m > latestMtime) latestMtime = m;
  }
  return `${count}:${latestMtime}:${totalSize}`;
}

async function computeModuleDirStamp(entryFile) {
  const dir = dirname(entryFile);
  const selfStamp = await computeDirStamp(dir);
  const sharedDir = join(resolveMcpRoot(entryFile), 'shared');
  const sharedStamp = await computeDirStamp(sharedDir);
  return `${selfStamp}#${sharedStamp}`;
}

// A managed activation writes several files and links before publishing its generation.
// Never boot an intermediate target. A stopped updater leaves this checkpoint for recovery.
const managedHome = resolve(dirname(generationFile), '../..');
const managed = generationFile === join(managedHome, 'current', 'mcp', '.generation');
const pendingActivation = join(managedHome, '.activation', 'pending.json');

function activationPending() {
  if (!managed || !existsSync(pendingActivation)) return false;
  try {
    const { paths } = JSON.parse(readFileSync(pendingActivation, 'utf8'));
    return paths.includes('current/mcp');
  } catch (error) {
    return error.code !== 'ENOENT';
  }
}

class ActivationChanged extends Error {
  constructor() { super('MCP 激活尚未完成。请核对更新状态，完成更新或回滚后重试。'); }
}

function keepActiveWorker() {
  if (workerReady && worker?.exitCode === null && workerTarget) return workerTarget;
  throw new ActivationChanged();
}

async function computeTargetFingerprint(retry = true) {
  if (activationPending()) return keepActiveWorker();
  const before = managed ? await readFile(generationFile, 'utf8').catch(() => '') : null;
  const realEntry = await realpath(entryPath).catch(() => entryPath);
  const entryStat = await stat(realEntry).catch(() => null);
  const mtime = entryStat ? `${Math.trunc(entryStat.mtimeMs)}:${entryStat.size}` : 'missing';
  const dirStamp = await computeModuleDirStamp(realEntry);
  const genText = await readFile(generationFile, 'utf8').catch(() => '');
  if (activationPending()) return keepActiveWorker();
  if (managed && before !== genText) {
    return retry ? computeTargetFingerprint(false) : keepActiveWorker();
  }
  const genTrimmed = genText.trim();
  return {
    realEntry,
    generation: genTrimmed,
    fingerprint: `${realEntry}|${mtime}|${dirStamp}|${genTrimmed}`,
  };
}

function hashTools(result) {
  try {
    const tools = Array.isArray(result?.tools) ? result.tools : [];
    const normalized = tools
      .map(t => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema ?? null }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
  } catch {
    return null;
  }
}

// 运行态
let shuttingDown = false;
let worker = null;
let workerFingerprint = null;
let workerTarget = null;
let workerStartedAt = 0;
let lastGoodTarget = null;
let workerReady = false;
/** @type {Map<string, number>} fingerprint -> expiresAtMs */
const badFingerprints = new Map();
const recentCrashTimes = [];
let savedInitializeParams = null;
let savedClientInitialized = false;
let lastToolsHash = null;
let reloadInProgress = null;
let pendingReload = false;
let internalSeq = 0;
let idleTimer = null;
let lifecycleLock = Promise.resolve();
let activeSessionLease = { activeCount: 0, busyCount: 0, maxExpiresAt: 0 };

function resetSessionLease() {
  activeSessionLease = { activeCount: 0, busyCount: 0, maxExpiresAt: 0 };
}

function hasLiveSessionLease(nowMs = Date.now()) {
  if (activeSessionLease.activeCount <= 0) return false;
  if (activeSessionLease.busyCount > 0) return true;
  return activeSessionLease.maxExpiresAt > nowMs;
}

function withLifecycleLock(fn) {
  const next = lifecycleLock.then(fn, fn);
  lifecycleLock = next.catch(() => {});
  return next;
}

function isJsonRpcRequest(msg) {
  return Boolean(
    msg
    && typeof msg === 'object'
    && typeof msg.method === 'string'
    && Object.hasOwn(msg, 'id')
    && msg.id !== null
    && msg.id !== undefined,
  );
}

function markFingerprintBad(fingerprint, nowMs = Date.now()) {
  if (!fingerprint) return;
  badFingerprints.set(fingerprint, nowMs + BAD_FINGERPRINT_TTL_MS);
}

function isFingerprintBad(fingerprint, nowMs = Date.now()) {
  if (!fingerprint) return false;
  const expiresAt = badFingerprints.get(fingerprint);
  if (expiresAt === undefined) return false;
  if (nowMs >= expiresAt) {
    badFingerprints.delete(fingerprint);
    return false;
  }
  return true;
}

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

async function spinDownIdleWorker() {
  return withLifecycleLock(async () => {
    clearIdleTimer();
    if (shuttingDown || reloadInProgress || !worker || !savedInitializeParams) return;
    if (clientInFlight.size > 0 || queuedClientMessages.length > 0) return;
    if (hasLiveSessionLease()) {
      scheduleIdleShutdown();
      return;
    }
    const oldWorker = worker;
    worker = null;
    workerReady = false;
    resetSessionLease();
    await stopWorker(oldWorker);
    logInfo(`worker 空闲超过 ${WORKER_IDLE_SHUTDOWN_MS}ms，已自动休眠释放内存（下次调用自动无感唤醒）`);
    void appendRuntimeEvent({
      component: `supervisor:${serverName}`,
      kind: 'worker_idle_spindown',
      idleMs: WORKER_IDLE_SHUTDOWN_MS,
    });
  });
}

function scheduleIdleShutdown() {
  clearIdleTimer();
  if (WORKER_IDLE_SHUTDOWN_MS <= 0 || shuttingDown || !worker || !savedInitializeParams) return;
  if (clientInFlight.size > 0 || queuedClientMessages.length > 0 || reloadInProgress) return;
  if (activeSessionLease.activeCount > 0 && activeSessionLease.busyCount > 0) return;
  const nowMs = Date.now();
  const leaseSlackMs = Math.min(5_000, Math.max(50, Math.round(WORKER_IDLE_SHUTDOWN_MS * 0.2)));
  const leaseRemainingMs = (activeSessionLease.activeCount > 0 && activeSessionLease.maxExpiresAt > nowMs)
    ? (activeSessionLease.maxExpiresAt - nowMs) + leaseSlackMs
    : 0;
  const delayMs = Math.max(WORKER_IDLE_SHUTDOWN_MS, leaseRemainingMs);
  idleTimer = setTimeout(() => {
    void spinDownIdleWorker();
  }, delayMs);
  idleTimer.unref?.();
}

/** @type {Map<string, { child: import('node:child_process').ChildProcess, resolve: (v: unknown) => void, reject: (e: Error) => void, timer: NodeJS.Timeout }>} */
const internalPending = new Map();
/** @type {Map<string | number, { id: string | number, method: string }>} */
const clientInFlight = new Map();
/** @type {Array<Record<string, unknown>>} */
const queuedClientMessages = [];

function createLineParser(onLine) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  return chunk => {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      if (line.trim()) onLine(line);
    }
  };
}

function sendToWorker(targetWorker, msg) {
  if (!targetWorker || targetWorker.exitCode !== null || targetWorker.stdin?.destroyed || targetWorker.stdin?.writableEnded) {
    throw new Error('MCP worker is not running');
  }
  targetWorker.stdin.write(`${JSON.stringify(msg)}\n`);
}

function sendInternalRequest(targetWorker, method, params, timeoutMs = WORKER_INIT_TIMEOUT_MS) {
  const id = `__aap_sup_${++internalSeq}`;
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      internalPending.delete(id);
      rejectPromise(new Error(`Internal worker request '${method}' timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    internalPending.set(id, { child: targetWorker, resolve: resolvePromise, reject: rejectPromise, timer });
    try {
      sendToWorker(targetWorker, { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
    } catch (err) {
      clearTimeout(timer);
      internalPending.delete(id);
      rejectPromise(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function forceKillWorkerTree(targetWorker) {
  if (!targetWorker || targetWorker.exitCode !== null) return;
  if (process.platform === 'win32' && Number.isInteger(targetWorker.pid) && targetWorker.pid > 0) {
    try {
      const taskkillPath = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      const killer = spawn(taskkillPath, ['/PID', String(targetWorker.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {
        try { targetWorker.kill('SIGKILL'); } catch {}
      });
      killer.unref?.();
      return;
    } catch {}
  }
  try { targetWorker.kill('SIGKILL'); } catch {}
}

async function stopWorker(targetWorker) {
  if (!targetWorker || targetWorker.exitCode !== null) return;
  await new Promise(resolveStop => {
    let settled = false;
    let hardTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(graceTimer);
      clearTimeout(hardTimer);
      resolveStop();
    };
    const graceTimer = setTimeout(() => {
      forceKillWorkerTree(targetWorker);
      hardTimer = setTimeout(finish, WORKER_HARD_STOP_MS);
      hardTimer.unref?.();
    }, WORKER_GRACEFUL_STOP_MS);
    graceTimer.unref?.();
    targetWorker.once('exit', finish);
    // 先仅关闭 stdin 让 worker 优雅收尾（Windows 下绝不同 tick 调 SIGTERM/TerminateProcess 强杀泄漏子进程树）
    try { targetWorker.stdin?.end(); } catch {}
    if (process.platform !== 'win32') {
      try { targetWorker.kill('SIGTERM'); } catch {}
    }
  });
}

function failInFlightRequests(reason) {
  for (const [key, req] of clientInFlight.entries()) {
    clientInFlight.delete(key);
    writeClientMessage({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32000, message: reason },
    });
  }
}

function attachWorkerHandlers(child) {
  const parseLine = createLineParser(line => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    // 1. 内部握手/自检请求响应
    if (typeof msg.id === 'string' && msg.id.startsWith('__aap_sup_')) {
      const pending = internalPending.get(msg.id);
      if (!pending) return;
      internalPending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. 客户端请求响应（仅非 Request 的 JSON-RPC Response 才匹配 clientInFlight，防止服务端发起请求如 elicitation/create 撞车）
    if (typeof msg.method !== 'string' && Object.hasOwn(msg, 'id') && msg.id !== null && msg.id !== undefined) {
      const req = clientInFlight.get(msg.id);
      if (req) {
        clientInFlight.delete(msg.id);
        if (!msg.error && worker === child && workerTarget && !isFingerprintBad(workerTarget.fingerprint)) {
          if (
            (!lastGoodTarget && req.method === 'initialize')
            || req.method === 'tools/call'
            || (req.method !== 'initialize' && Date.now() - workerStartedAt >= 60_000)
          ) {
            lastGoodTarget = workerTarget;
          }
        }
        if (req.method === 'tools/list' && msg.result) {
          lastToolsHash = hashTools(msg.result);
        }
      }
      writeClientMessage(msg);
      if (pendingReload && clientInFlight.size === 0 && !reloadInProgress && !shuttingDown) {
        pendingReload = false;
        void triggerReload('drained').catch(err => {
          logInfo(`热重载失败（保留现状待下次重试）：${err.message}`);
        });
      } else if (clientInFlight.size === 0 && queuedClientMessages.length === 0) {
        scheduleIdleShutdown();
      }
      return;
    }

    // 3. 内部常驻会话租约通知：仅由 Supervisor 消费以推迟空闲休眠，绝不透传给外部 AI 客户端
    if (msg.method === 'notifications/aap/session_lease' && !Object.hasOwn(msg, 'id')) {
      if (worker === child) {
        const p = msg.params && typeof msg.params === 'object' ? msg.params : {};
        activeSessionLease = {
          activeCount: Math.max(0, Number(p.activeCount) || 0),
          busyCount: Math.max(0, Number(p.busyCount) || 0),
          maxExpiresAt: Number.isFinite(Number(p.maxExpiresAt)) ? Number(p.maxExpiresAt) : 0,
        };
        if (clientInFlight.size === 0 && queuedClientMessages.length === 0) {
          scheduleIdleShutdown();
        }
      }
      return;
    }

    // 4. Worker 主动通知或服务端发起请求（如 elicitation/create），直接透传给客户端
    writeClientMessage(msg);
  });

  child.stdout.on('data', parseLine);
  child.stdin?.on('error', err => {
    logInfo(`worker stdin error: ${err instanceof Error ? err.message : String(err)}`);
  });
  child.on('error', err => {
    logInfo(`worker error: ${err instanceof Error ? err.message : String(err)}`);
    for (const [id, pending] of internalPending.entries()) {
      if (pending.child !== child) continue;
      internalPending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(err instanceof Error ? err : new Error(String(err)));
    }
  });

  child.on('exit', (code, signal) => {
    for (const [id, pending] of internalPending.entries()) {
      if (pending.child !== child) continue;
      internalPending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error(`Worker exited unexpectedly (code=${code}, signal=${signal})`));
    }
    if (worker === child) {
      const crashedTarget = workerTarget;
      const aliveMs = Date.now() - workerStartedAt;
      worker = null;
      workerReady = false;
      resetSessionLease();
      const failedCount = clientInFlight.size;
      if (failedCount > 0) {
        failInFlightRequests(`MCP worker '${serverName}' exited (code=${code}, signal=${signal}); retry will auto-restart.`);
      }
      if (!shuttingDown && code !== 0) {
        void appendRuntimeEvent({
          component: `supervisor:${serverName}`,
          kind: 'worker_exited',
          code,
          signal,
          aliveMs,
          inFlightFailed: failedCount,
        });
      }
      if (!shuttingDown && code !== 0 && aliveMs < 60_000) {
        const now = Date.now();
        recentCrashTimes.push(now);
        while (recentCrashTimes.length > 0 && now - recentCrashTimes[0] > 60_000) recentCrashTimes.shift();
        if (recentCrashTimes.length >= 3 && crashedTarget && lastGoodTarget && crashedTarget.fingerprint !== lastGoodTarget.fingerprint) {
          markFingerprintBad(crashedTarget.fingerprint, now);
          recentCrashTimes.length = 0;
          logInfo(`新版 worker 60s 内连续崩溃 3 次，拉黑坏指纹并自动回切上一稳定版本（${lastGoodTarget.realEntry}）`);
          void appendRuntimeEvent({
            component: `supervisor:${serverName}`,
            kind: 'worker_crash_rollback',
            badFingerprint: crashedTarget.fingerprint,
            restoredEntry: lastGoodTarget.realEntry,
          });
        }
      }
    }
  });
}

function assertLaunchable(target) {
  if (!managed) return;
  if (activationPending()) throw new ActivationChanged();
  // A mutable Hub path may name different code after stop or handshake.
  if (serverName === 'aap' || target.realEntry === entryPath) {
    let generation;
    try { generation = readFileSync(generationFile, 'utf8').trim(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if ((generation ?? '') !== target.generation) throw new ActivationChanged();
  }
}

async function spawnFreshWorker(target, replayHandshake) {
  assertLaunchable(target);
  const child = spawn(process.execPath, [target.realEntry], {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
    env: {
      ...process.env,
      AAP_MCP_SUPERVISED: '1',
      AAP_MCP_SERVER_NAME: serverName,
      ...(target.generation ? { AAP_MCP_GENERATION: target.generation } : {}),
    },
  });
  attachWorkerHandlers(child);

  if (replayHandshake && savedInitializeParams) {
    try {
      await sendInternalRequest(child, 'initialize', savedInitializeParams);
      if (savedClientInitialized) {
        sendToWorker(child, { jsonrpc: '2.0', method: 'notifications/initialized' });
      }
      const toolsRes = await sendInternalRequest(child, 'tools/list', {}).catch(error => {
        if (managed && serverName === 'aap') throw error;
        return null;
      });
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('MCP worker exited during handshake');
      if (managed && serverName === 'aap' && !Array.isArray(toolsRes?.tools)) throw new Error('Invalid Hub tool list');
      if (shuttingDown) throw new ActivationChanged();
      assertLaunchable(target);
      const nextHash = toolsRes ? hashTools(toolsRes) : null;
      const toolsChanged = Boolean(lastToolsHash && nextHash && nextHash !== lastToolsHash);
      return { child, toolsChanged, nextHash };
    } catch (err) {
      await stopWorker(child);
      throw err;
    }
  }

  return { child, toolsChanged: false };
}

async function ensureWorkerStarted(replayHandshake) {
  return withLifecycleLock(async () => {
    if (worker && workerReady && worker.exitCode === null) return;
    let target = await computeTargetFingerprint();
    if (isFingerprintBad(target.fingerprint) && lastGoodTarget) {
      target = lastGoodTarget;
    }
    try {
      const { child, nextHash } = await spawnFreshWorker(target, replayHandshake);
      if (nextHash) lastToolsHash = nextHash;
      worker = child;
      workerFingerprint = target.fingerprint;
      workerTarget = target;
      workerStartedAt = Date.now();
      workerReady = true;
      if (!lastGoodTarget && replayHandshake && savedInitializeParams && !isFingerprintBad(target.fingerprint)) {
        lastGoodTarget = target;
      }
    } catch (err) {
      if (err instanceof ActivationChanged) throw err;
      if (lastGoodTarget && target.fingerprint !== lastGoodTarget.fingerprint) {
        markFingerprintBad(target.fingerprint);
        logInfo(`worker 启动失败，自动回滚上一稳定版本（${lastGoodTarget.realEntry}）：${err.message}`);
        void appendRuntimeEvent({
          component: `supervisor:${serverName}`,
          kind: 'worker_start_rollback',
          error: String(err?.message || err).slice(0, 200),
          restoredEntry: lastGoodTarget.realEntry,
        });
        const { child, nextHash } = await spawnFreshWorker(lastGoodTarget, replayHandshake);
        if (nextHash) lastToolsHash = nextHash;
        worker = child;
        workerFingerprint = lastGoodTarget.fingerprint;
        workerTarget = lastGoodTarget;
        workerStartedAt = Date.now();
        workerReady = true;
        return;
      }
      throw err;
    }
  });
}

async function triggerReload(reason) {
  if (shuttingDown) return;
  if (reloadInProgress) return reloadInProgress;
  if (clientInFlight.size > 0) {
    pendingReload = true;
    return;
  }

  reloadInProgress = withLifecycleLock(async () => {
    const target = await computeTargetFingerprint();
    if (isFingerprintBad(target.fingerprint)) {
      return;
    }
    if (worker && workerReady && target.fingerprint === workerFingerprint) {
      return;
    }
    const prevTarget = workerTarget ?? lastGoodTarget;
    const oldWorker = worker;
    // The managed Hub is overwritten in place. Only its live process can
    // serve the previous generation if the candidate fails its handshake.
    const retainHub = managed && serverName === 'aap' && oldWorker?.exitCode === null && workerReady;
    if (!retainHub) {
      worker = null;
      workerReady = false;
      resetSessionLease();
      if (oldWorker) await stopWorker(oldWorker);
    }

    try {
      const verifiedInit = Boolean(savedInitializeParams);
      const { child, toolsChanged, nextHash } = await spawnFreshWorker(target, verifiedInit);
      try {
        if (shuttingDown) throw new ActivationChanged();
        assertLaunchable(target);
      } catch (error) {
        await stopWorker(child);
        throw error;
      }
      if (nextHash) lastToolsHash = nextHash;
      if (retainHub) resetSessionLease();
      worker = child;
      workerFingerprint = target.fingerprint;
      workerTarget = target;
      workerStartedAt = Date.now();
      workerReady = true;
      if (!lastGoodTarget && verifiedInit && !isFingerprintBad(target.fingerprint)) {
        lastGoodTarget = target;
      }
      if (retainHub) await stopWorker(oldWorker);
      logInfo(`已热重载新版 worker（reason=${reason}，entry=${target.realEntry}）`);
      void appendRuntimeEvent({
        component: `supervisor:${serverName}`,
        kind: 'worker_reloaded',
        reason,
        toolsChanged,
        entry: target.realEntry,
      });
      if (toolsChanged) {
        writeClientMessage({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      }
    } catch (reloadErr) {
      if (reloadErr instanceof ActivationChanged) throw reloadErr;
      markFingerprintBad(target.fingerprint);
      logInfo(`新版 worker 热切握手失败，自动拉黑并回滚旧版（reason=${reason}）：${reloadErr.message}`);
      void appendRuntimeEvent({
        component: `supervisor:${serverName}`,
        kind: 'worker_reload_rollback',
        reason,
        error: String(reloadErr?.message || reloadErr).slice(0, 200),
      });
      if (retainHub && worker === oldWorker && oldWorker.exitCode === null) return;
      if (prevTarget) {
        const { child, nextHash } = await spawnFreshWorker(prevTarget, Boolean(savedInitializeParams));
        if (nextHash) lastToolsHash = nextHash;
        worker = child;
        workerFingerprint = prevTarget.fingerprint;
        workerTarget = prevTarget;
        workerStartedAt = Date.now();
        workerReady = true;
        return;
      }
      throw reloadErr;
    }
  });

  try {
    await reloadInProgress;
  } finally {
    reloadInProgress = null;
    flushQueuedMessages();
    if (clientInFlight.size === 0 && queuedClientMessages.length === 0) {
      scheduleIdleShutdown();
    }
  }
}

async function handleClientMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  clearIdleTimer();

  // 记录 initialize 握手参数（lastGoodTarget 仅在收到 worker 成功 initialize 响应后更新）
  if (msg.method === 'initialize') {
    savedInitializeParams = msg.params ?? {};
    if (reloadInProgress) await reloadInProgress.catch(() => {});
    await withLifecycleLock(async () => {
      if (!worker || worker.exitCode !== null) {
        const target = await computeTargetFingerprint();
        const { child } = await spawnFreshWorker(target, false);
        worker = child;
        workerFingerprint = target.fingerprint;
        workerTarget = target;
        workerStartedAt = Date.now();
        workerReady = true;
      }
    });
    if (isJsonRpcRequest(msg)) {
      clientInFlight.set(msg.id, { id: msg.id, method: 'initialize' });
    }
    sendToWorker(worker, msg);
    return;
  }

  if (msg.method === 'notifications/initialized') {
    savedClientInitialized = true;
    if (reloadInProgress) await reloadInProgress.catch(() => {});
    if (worker && worker.exitCode === null) {
      sendToWorker(worker, msg);
    }
    scheduleIdleShutdown();
    return;
  }

  // 客户端对服务端请求（如 elicitation/create）的 JSON-RPC Response：绝不计入 clientInFlight，直接转发给当前活 worker
  if (typeof msg.method !== 'string' && Object.hasOwn(msg, 'id') && msg.id !== null && msg.id !== undefined) {
    if (worker && worker.exitCode === null) {
      try {
        sendToWorker(worker, msg);
      } catch (err) {
        logInfo(`转发客户端应答失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return;
  }

  // 若正在热重载，暂存消息待重载结束串行重放
  if (reloadInProgress) {
    queuedClientMessages.push(msg);
    return;
  }

  // 空闲时在转发新请求前做一次轻量版本检测，实现“零延迟自动热切”
  if (clientInFlight.size === 0) {
    const target = await computeTargetFingerprint();
    if (!worker || !workerReady || worker.exitCode !== null) {
      await ensureWorkerStarted(Boolean(savedInitializeParams));
    } else if (target.fingerprint !== workerFingerprint) {
      await triggerReload('pre-request').catch(err => {
        logInfo(`请求前热重载失败，尝试重新拉起：${err.message}`);
      });
      await ensureWorkerStarted(Boolean(savedInitializeParams));
    }
  } else {
    const target = await computeTargetFingerprint();
    if (target.fingerprint !== workerFingerprint) {
      pendingReload = true;
    }
  }

  // 等待 computeTargetFingerprint 期间，在途请求可能恰好排空并触发了 triggerReload('drained')，此时必须重新入队或确保 worker 存活
  if (reloadInProgress) {
    queuedClientMessages.push(msg);
    return;
  }
  if (!worker || !workerReady || worker.exitCode !== null) {
    await ensureWorkerStarted(Boolean(savedInitializeParams));
  }

  if (isJsonRpcRequest(msg)) {
    clientInFlight.set(msg.id, { id: msg.id, method: String(msg.method) });
  }
  try {
    sendToWorker(worker, msg);
  } catch (err) {
    if (isJsonRpcRequest(msg)) {
      clientInFlight.delete(msg.id);
      writeClientMessage({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: `Failed to dispatch to MCP worker: ${err instanceof Error ? err.message : String(err)}` },
      });
    }
  }
}

let inboundChain = Promise.resolve();

function enqueueInboundMessage(msg) {
  inboundChain = inboundChain.then(() => handleClientMessage(msg)).catch(err => {
    logInfo(`处理客户端消息失败：${err instanceof Error ? err.message : String(err)}`);
    if (isJsonRpcRequest(msg)) {
      clientInFlight.delete(msg.id);
      writeClientMessage({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      });
    }
  });
  return inboundChain;
}

function flushQueuedMessages() {
  if (reloadInProgress || shuttingDown || queuedClientMessages.length === 0) return;
  const batch = queuedClientMessages.splice(0, queuedClientMessages.length);
  for (const next of batch) {
    enqueueInboundMessage(next);
  }
}

// 监听 .generation 所在目录，支持空闲时后台主动预热并推送 tools/list_changed
let watchDebounce = null;
const watchers = [];
function startWatchers() {
  const dirsToWatch = new Set([dirname(generationFile), dirname(entryPath), join(mcpRootDir, 'shared')]);
  if (managed) dirsToWatch.add(managedHome);
  for (const dir of dirsToWatch) {
    try {
      const w = watch(dir, { persistent: false }, (_event, name) => {
        if (dir === managedHome && name && name !== '.activation') return;
        if (shuttingDown) return;
        clearTimeout(watchDebounce);
        watchDebounce = setTimeout(async () => {
          if (shuttingDown || !savedInitializeParams || !worker) return;
          const target = await computeTargetFingerprint().catch(() => null);
          if (!target || target.fingerprint === workerFingerprint) return;
          if (clientInFlight.size > 0) {
            pendingReload = true;
            return;
          }
          await triggerReload('fs-watch').catch(err => {
            logInfo(`后台监听热重载失败：${err.message}`);
          });
        }, 200);
        watchDebounce.unref?.();
      });
      w.on('error', () => {});
      watchers.push(w);
    } catch {
      // 目录尚未创建时忽略，请求前检测会自动兜底
    }
  }
}

startWatchers();

const parseClientLine = createLineParser(line => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  enqueueInboundMessage(msg);
});

process.stdin.on('data', parseClientLine);

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearIdleTimer();
  clearTimeout(watchDebounce);
  for (const w of watchers) {
    try { w.close(); } catch {}
  }
  if (worker) {
    await stopWorker(worker);
    worker = null;
  }
  process.exit(code);
}

process.stdin.on('end', () => { void shutdown(0); });
process.stdin.on('close', () => { void shutdown(0); });
process.on('SIGINT', () => { void shutdown(0); });
process.on('SIGTERM', () => { void shutdown(0); });
