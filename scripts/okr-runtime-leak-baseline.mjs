#!/usr/bin/env node
/**
 * KR2.3 L3: offline runtime resource and lease leak-free baseline for the new
 * entry paths (SDK / LIVE / REMOTE) plus shared child-process, cross-process
 * lease, temp-dir and SQLite WAL cleanup paths.
 *
 * HOST-SAFE-01: every scenario uses real repository modules against isolated
 * temporary directories and synthetic in-temp fixtures only. No real process
 * tree, native desktop helper binary, desktop session, browser tab, user
 * profile/session, remote device, external network or real model is touched.
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

import { createAapSdk, SDK_CONTRACT_VERSION, SDK_VERSION } from '../sdk/index.mjs';
import { createSyntheticFixtureDriver } from '../sdk/synthetic-driver.mjs';
import { acquireCrossProcessLease, isProcessAlive } from '../mcp/shared/cross-process-lease.mjs';
import { openStateKernel } from '../mcp/shared/state-kernel.mjs';
import { HelperClient } from '../mcp/computer_use/helper-client.mjs';
import { createLiveControlSession } from '../mcp/shared/live-control.mjs';
import { createSyntheticRemoteAdapter } from '../examples/remote-adapter/synthetic-remote.mjs';
import { createUnifiedRemoteSdk } from '../examples/remote-adapter/sdk-driver.mjs';
import { pruneExpiredArtifacts } from '../mcp/shared/artifact-gc.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');

export const SCHEMA_VERSION = 1;
export const TASK_ID = 'AAP-OKR-RUNTIME-LEAK-01';
export const TITLE = 'KR2.3 runtime resource and lease leak-free offline baseline (L3)';
export const TEMP_ROOT_PREFIX = 'aap-okr-runtime-leak-';

export const ENTRY_KEYS = Object.freeze(['sdk', 'live', 'remote']);
export const SCENARIO_ENTRIES = Object.freeze(['sdk', 'live', 'remote', 'shared']);
export const ALLOWED_TRIGGERS = Object.freeze(['normal', 'abnormal_exit', 'cancel', 'disconnect', 'timeout']);
export const REQUIRED_TRIGGERS = Object.freeze(['abnormal_exit', 'cancel', 'disconnect', 'timeout']);
export const LEAK_KEYS = Object.freeze(['childProcesses', 'leases', 'tempDirs', 'walHandles']);

export const RESOURCE_CLASSES = Object.freeze([
  Object.freeze({
    key: 'childProcesses',
    label: '子进程',
    description: '合成子进程在取消/超时/异常退出/关闭后必须退出并被回收，存活计数为 0。',
  }),
  Object.freeze({
    key: 'leases',
    label: '跨进程租约',
    description: '临时 leases 目录在释放、取消、超时或死 pid 回收后不得残留 .lease.json，残留计数为 0。',
  }),
  Object.freeze({
    key: 'tempDirs',
    label: '临时目录',
    description: '每个场景的临时目录及 artifact-gc 合成孤儿子目录清理后必须不存在，残留计数为 0。',
  }),
  Object.freeze({
    key: 'walHandles',
    label: 'SQLite WAL 句柄',
    description: 'state-kernel 关闭后不得残留 aap.db-wal/aap.db-shm，临时库目录必须可删除，残留计数为 0。',
  }),
]);

export const INJECT_LEAK_KINDS = Object.freeze(['child', 'lease', 'tempdir', 'wal']);

export const MODULE_PATHS = Object.freeze({
  sdk: 'sdk/index.mjs',
  syntheticDriver: 'sdk/synthetic-driver.mjs',
  lease: 'mcp/shared/cross-process-lease.mjs',
  stateKernel: 'mcp/shared/state-kernel.mjs',
  helperClient: 'mcp/computer_use/helper-client.mjs',
  liveControl: 'mcp/shared/live-control.mjs',
  remoteSynthetic: 'examples/remote-adapter/synthetic-remote.mjs',
  remoteDriver: 'examples/remote-adapter/sdk-driver.mjs',
  artifactGc: 'mcp/shared/artifact-gc.mjs',
});

export const REQUIRED_MODULES = Object.freeze(Object.values(MODULE_PATHS));

export const SCENARIOS = Object.freeze([
  Object.freeze({
    id: 'sdk.cancel_inflight',
    entry: 'sdk',
    triggers: Object.freeze(['cancel']),
    title: 'SDK 取消在途 hold 写操作后释放租约、WAL 与临时目录',
  }),
  Object.freeze({
    id: 'sdk.close_inflight',
    entry: 'sdk',
    triggers: Object.freeze(['abnormal_exit']),
    title: 'SDK 在途操作期间 close 必须中止、结算并释放全部资源',
  }),
  Object.freeze({
    id: 'sdk.lease_timeout',
    entry: 'sdk',
    triggers: Object.freeze(['timeout']),
    title: 'SDK 跨进程租约争用超时返回 RESOURCE_LEASE_BUSY 且不残留锁',
  }),
  Object.freeze({
    id: 'sdk.abnormal_exit_reclaim',
    entry: 'sdk',
    triggers: Object.freeze(['abnormal_exit']),
    title: '租约持有子进程异常退出后，SDK 回收死 pid 陈旧锁并完成执行',
  }),
  Object.freeze({
    id: 'live.cancel_pending',
    entry: 'live',
    triggers: Object.freeze(['cancel']),
    title: 'LIVE 合成状态机取消后挂起步骤终止、会话不可恢复且无 OS 资源句柄',
  }),
  Object.freeze({
    id: 'remote.disconnect_revoke_cleanup',
    entry: 'remote',
    triggers: Object.freeze(['disconnect', 'cancel']),
    title: 'REMOTE 权限撤销、会话断开与 binding cancel 后租约、WAL 与临时目录清零',
  }),
  Object.freeze({
    id: 'helper.normal_close',
    entry: 'shared',
    triggers: Object.freeze(['normal']),
    title: 'HelperClient 正常 close 终止合成 helper 子进程',
  }),
  Object.freeze({
    id: 'helper.abort_blocking_call',
    entry: 'shared',
    triggers: Object.freeze(['cancel']),
    title: 'HelperClient 阻塞 RPC 被 abort 后毒化重启并终止原子进程',
  }),
  Object.freeze({
    id: 'helper.timeout_action',
    entry: 'shared',
    triggers: Object.freeze(['timeout']),
    title: 'HelperClient 写动作超时返回 HELPER_TIMEOUT_AFTER_DISPATCH 并终止子进程',
  }),
  Object.freeze({
    id: 'helper.abnormal_exit',
    entry: 'shared',
    triggers: Object.freeze(['abnormal_exit']),
    title: '合成 helper 异常退出触发 HELPER_EXITED 并清空在途请求',
  }),
  Object.freeze({
    id: 'lease.cancel_and_timeout',
    entry: 'shared',
    triggers: Object.freeze(['cancel', 'timeout']),
    title: '跨进程租约等待支持 abort 与超时且不产生额外锁文件',
  }),
  Object.freeze({
    id: 'tempdir.artifact_gc_prune',
    entry: 'shared',
    triggers: Object.freeze(['abnormal_exit']),
    title: 'artifact-gc 在受控合成根目录清理遗弃 local-browser-task-* 临时目录',
  }),
  Object.freeze({
    id: 'wal.direct_kernel_close',
    entry: 'shared',
    triggers: Object.freeze(['normal']),
    title: 'state-kernel 关闭后 -wal/-shm 消失且临时库目录可删除',
  }),
]);

const SCENARIO_BY_ID = new Map(SCENARIOS.map(def => [def.id, def]));

export const RESIDUAL_SETTLE_TIMEOUT_MS = 2000;
export const RESIDUAL_SETTLE_INTERVAL_MS = 25;
export const RESIDUAL_STABLE_SAMPLES = 2;

export const DEFINITIONS = Object.freeze({
  scope: '离线合成场景，仅使用真实仓库模块 + 系统临时目录；不触碰真实进程树、桌面、浏览器、用户会话、设备、外网或模型。',
  childProcesses: '场景内通过 process.execPath 启动的合成子进程在清理后 isProcessAlive(pid) 必须为 false；residualProcesses 采用有界稳定采样（每 25ms 采样一次、连续 2 次为 0 才判稳定、最多等待 2000ms），最终计数必须为 0。',
  leases: '扫描临时根目录下所有 *.lease.json；正常释放、取消、超时与死 pid 回收后必须为 0。',
  tempDirs: '场景结束后临时目录删除且不存在；全局审计扫描临时根目录残留条目；正常必须为 0。',
  walHandles: 'state-kernel 关闭后扫描临时根目录下 *-wal 与 *-shm 文件；正常必须为 0 且临时目录可删除。',
  abnormal_exit: '异常退出覆盖 SDK close-inflight、合成租约持有子进程 exit(7) 后回收、合成 helper crash 与遗弃临时目录清理。',
  cancel: '取消覆盖 SDK cancel in-flight、LIVE cancel、HelperClient abort 阻塞 RPC 与租约等待 abort。',
  disconnect: '断开覆盖 REMOTE 合成会话 disconnect 后 SDK dispatch 被拒并结算清理。',
  timeout: '超时覆盖 SDK 租约等待超时、HelperClient 写动作超时与跨进程租约等待超时。',
});

const DEFINITION_KEYS = Object.freeze(Object.keys(DEFINITIONS));

export const LIMITATIONS = Object.freeze([
  'HOST-SAFE-01 offline synthetic only: no real process tree, native desktop helper binary, desktop session, browser tab, user profile/session, remote device, external network or real model is touched; all data dirs, leases and SQLite DBs are temporary directories removed after each scenario.',
  'L3 verifies only resource/lease leak cleanup for the new-entry paths; it does not measure cold-start P95, 60-minute idle CPU, per-session peak or steady memory, and does not replace the formal 60m Hub idle baseline tracked by item 115.',
  'LIVE entry coverage exercises the real pure in-memory mcp/shared/live-control.mjs state machine with a synthetic clock; scripts/aap-live.mjs real voice/STT child-process bridge is not exercised here.',
  'Desktop child-process coverage uses the real mcp/computer_use/helper-client.mjs spawn/abort/timeout/close machinery against a synthetic Node helper script written into the temp dir, not the real native C#/macOS helper binary.',
  'This run executes on Windows Node v24 only; macOS/Linux behavior and cross-host lease clock skew remain unverified by this evidence.',
]);

export const GAPS = Object.freeze([
  'Uncovered: real OS-level parent hard-kill orphan cleanup (Windows Job Object / process-tree semantics) and real Computer Use helper binary lifecycle remain outside HOST-SAFE-01.',
  'Uncovered: real Browser Use extension/native-host sessions, real remote Android/Windows streaming devices, and long-duration soak/leak growth trends.',
  'Uncovered: formal item 115 60m Hub idle baseline (quiet-window CPU/memory sampling) is a separate deliverable and is not replaced by this offline leak baseline.',
  'Residual risk: HelperClient diagnostic runtime event writes are fire-and-forget; the baseline waits briefly before temp cleanup and then proves no temp/WAL/lease/child residue remains.',
]);

const FAKE_HELPER_SOURCE = `import readline from 'node:readline';
const mode = process.argv[2] || 'normal';
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === 'cancel') return;
  if (mode === 'hang') return;
  if (mode === 'ignore_actions' && msg.method === 'perform_action') return;
  if (msg.method === 'crash') process.exit(7);
  if (msg.method === 'health' || msg.method === 'ping') { send({ id: msg.id, ok: true, result: { ok: true, pid: process.pid } }); return; }
  if (msg.method === 'list_windows') { send({ id: msg.id, ok: true, result: { windows: [] } }); return; }
  send({ id: msg.id, ok: true, result: { ok: true, pid: process.pid, method: msg.method } });
});
process.stdout.write(JSON.stringify({ event: 'ready', pid: process.pid, mode }) + '\\n');
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
`;

const LEASE_HOLDER_SOURCE = `import { writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const [modulePath, dir, scope, key] = process.argv.slice(2);
const mod = await import(pathToFileURL(modulePath).href);
const lease = await mod.acquireCrossProcessLease({
  dir,
  scope,
  key,
  purpose: 'abnormal-exit-probe',
  waitTimeoutMs: 2000,
  ttlMs: 10000,
});
writeSync(1, JSON.stringify({ leased: true, lockPath: lease.lockPath, pid: process.pid }) + '\\n');
process.exit(7);
`;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = 2;
  }
}

export function zeroLeaks() {
  return { childProcesses: 0, leases: 0, tempDirs: 0, walHandles: 0 };
}

export function sumLeaks(leaksList) {
  if (!Array.isArray(leaksList)) throw new TypeError('sumLeaks requires an array');
  const total = zeroLeaks();
  for (const leaks of leaksList) {
    if (!leaks || typeof leaks !== 'object') continue;
    for (const key of LEAK_KEYS) {
      const value = Number(leaks[key]);
      if (Number.isInteger(value) && value > 0) total[key] += value;
    }
  }
  return total;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isInsideRepository(targetPath) {
  const relative = path.relative(REPO_ROOT, targetPath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function parseArgs(argv = []) {
  if (!Array.isArray(argv)) throw new UsageError('argv must be an array');
  const options = { help: false, outPath: null, analyzePath: null, injectLeak: null };
  let injectExplicit = false;
  const takeValue = (index, name, arg) => {
    if (arg === name) {
      const next = argv[index + 1];
      if (next === undefined || next === '' || String(next).startsWith('--')) {
        throw new UsageError(`${name} requires a value`);
      }
      return { value: next, consumed: 1 };
    }
    if (arg.startsWith(`${name}=`)) {
      const value = arg.slice(name.length + 1);
      if (value === '') throw new UsageError(`${name} requires a value`);
      return { value, consumed: 0 };
    }
    return null;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index]);
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    const outArg = takeValue(index, '--out', arg);
    if (outArg) {
      options.outPath = outArg.value;
      index += outArg.consumed;
      continue;
    }
    const analyzeArg = takeValue(index, '--analyze', arg);
    if (analyzeArg) {
      options.analyzePath = analyzeArg.value;
      index += analyzeArg.consumed;
      continue;
    }
    const injectArg = takeValue(index, '--inject-leak', arg);
    if (injectArg) {
      const kind = String(injectArg.value);
      if (!INJECT_LEAK_KINDS.includes(kind)) {
        throw new UsageError(`--inject-leak must be one of: ${INJECT_LEAK_KINDS.join(', ')}`);
      }
      options.injectLeak = kind;
      injectExplicit = true;
      index += injectArg.consumed;
      continue;
    }
    throw new UsageError(`Unknown argument: ${arg}`);
  }
  if (options.help) return options;
  if (options.analyzePath !== null) {
    if (options.outPath !== null || injectExplicit) {
      throw new UsageError('--analyze cannot be combined with --out or --inject-leak');
    }
    if (String(options.analyzePath).trim() === '') throw new UsageError('--analyze requires a value');
    options.analyzePath = path.resolve(options.analyzePath);
    return options;
  }
  if (options.outPath === null) {
    throw new UsageError('--out <path outside repository> is required');
  }
  if (String(options.outPath).trim() === '') throw new UsageError('--out requires a value');
  const resolvedOut = path.resolve(options.outPath);
  if (isInsideRepository(resolvedOut)) {
    throw new UsageError('--out must point outside the repository');
  }
  options.outPath = resolvedOut;
  return options;
}

export function inspectResidualProcesses(resources = process.getActiveResourcesInfo()) {
  const all = Array.isArray(resources) ? resources.map(String) : [];
  const names = [...new Set(all.filter(name => /ProcessWrap|ChildProcess|ChildProcessWrap/i.test(name)))].sort();
  return {
    count: names.length,
    names,
    activeResources: [...new Set(all)].sort(),
  };
}

export async function waitForResidualProcessesSettled({
  timeoutMs = RESIDUAL_SETTLE_TIMEOUT_MS,
  intervalMs = RESIDUAL_SETTLE_INTERVAL_MS,
  stableSamples = RESIDUAL_STABLE_SAMPLES,
  inspect = inspectResidualProcesses,
  sleepFn = sleep,
} = {}) {
  const startedAt = Date.now();
  let samples = 0;
  let consecutiveZero = 0;
  let last = inspect();
  samples += 1;
  while (true) {
    if (last.count === 0) consecutiveZero += 1;
    else consecutiveZero = 0;
    if (consecutiveZero >= stableSamples) {
      return { ...last, settled: true, waitedMs: Date.now() - startedAt, samples };
    }
    if (Date.now() - startedAt >= timeoutMs) {
      return { ...last, settled: false, waitedMs: Date.now() - startedAt, samples };
    }
    await sleepFn(intervalMs);
    last = inspect();
    samples += 1;
  }
}

export function validateBaselineDocument(document) {
  const failures = [];
  if (!isPlainObject(document)) {
    return { ok: false, failures: ['document must be a JSON object'] };
  }
  if (document.schemaVersion !== SCHEMA_VERSION) failures.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  if (document.taskId !== TASK_ID) failures.push(`taskId must be ${TASK_ID}`);
  if (!isNonEmptyString(document.title)) failures.push('title must be a non-empty string');
  if (typeof document.generatedAt !== 'string' || Number.isNaN(Date.parse(document.generatedAt))) {
    failures.push('generatedAt must be a valid ISO timestamp');
  }
  if (typeof document.commit !== 'string' || !/^[0-9a-f]{40}$/i.test(document.commit)) {
    failures.push('commit must be a 40-hex git SHA');
  }
  if (!isPlainObject(document.commitInfo) || document.commitInfo.sha !== document.commit) {
    failures.push('commitInfo.sha must match commit');
  }
  if (!isPlainObject(document.commitInfo) || document.commitInfo.dirty !== false) {
    failures.push('commitInfo.dirty must be false');
  }
  if (!isPlainObject(document.commitInfo) || document.commitInfo.exitCode !== 0 || document.commitInfo.error !== null) {
    failures.push('commitInfo must report a successful clean git inspection');
  }
  if (!isNonEmptyString(document.node)) failures.push('node must be a non-empty string');
  if (!isNonEmptyString(document.platform)) failures.push('platform must be a non-empty string');
  if (!isNonEmptyString(document.arch)) failures.push('arch must be a non-empty string');

  if (!isPlainObject(document.environment)) {
    failures.push('environment must be an object');
  } else {
    const env = document.environment;
    for (const key of ['syntheticOnly', 'hostSafe01', 'usesRealRepoModules']) {
      if (env[key] !== true) failures.push(`environment.${key} must be true`);
    }
    for (const key of [
      'realProcessTreeTouched',
      'realDesktopUsed',
      'realBrowserUsed',
      'realModelUsed',
      'realUserSessionTouched',
      'realDataDirTouched',
      'realDeviceUsed',
    ]) {
      if (env[key] !== false) failures.push(`environment.${key} must be false`);
    }
    if (env.externalNetworkRequests !== 0) failures.push('environment.externalNetworkRequests must be 0');
    if (!Array.isArray(env.modules)) {
      failures.push('environment.modules must be an array');
    } else {
      for (const required of REQUIRED_MODULES) {
        if (!env.modules.includes(required)) failures.push(`environment.modules missing ${required}`);
      }
    }
    if (env.tempRootPrefix !== TEMP_ROOT_PREFIX) {
      failures.push(`environment.tempRootPrefix must be ${TEMP_ROOT_PREFIX}`);
    }
  }

  if (!Array.isArray(document.entries)) {
    failures.push('entries must be an array');
  } else {
    for (const entry of ENTRY_KEYS) {
      if (!document.entries.includes(entry)) failures.push(`entries missing ${entry}`);
    }
  }

  if (!Array.isArray(document.resourceClasses)) {
    failures.push('resourceClasses must be an array');
  } else {
    for (const item of RESOURCE_CLASSES) {
      const found = document.resourceClasses.find(entry => isPlainObject(entry) && entry.key === item.key);
      if (!found || !isNonEmptyString(found.label) || !isNonEmptyString(found.description)) {
        failures.push(`resourceClasses missing ${item.key}`);
      }
    }
  }

  const scenarioLeakSums = zeroLeaks();
  const seenIds = new Set();
  const byEntry = { sdk: 0, live: 0, remote: 0, shared: 0 };
  const byTrigger = Object.fromEntries(ALLOWED_TRIGGERS.map(trigger => [trigger, 0]));
  const coveredEntries = new Set();
  const coveredTriggers = new Set();
  if (!Array.isArray(document.scenarios)) {
    failures.push('scenarios must be an array');
  } else {
    for (let index = 0; index < document.scenarios.length; index += 1) {
      const scenario = document.scenarios[index];
      const label = `scenarios[${index}]`;
      if (!isPlainObject(scenario)) {
        failures.push(`${label} must be an object`);
        continue;
      }
      if (!isNonEmptyString(scenario.id)) {
        failures.push(`${label}.id must be a non-empty string`);
      } else {
        if (seenIds.has(scenario.id)) failures.push(`${label}.id duplicate ${scenario.id}`);
        seenIds.add(scenario.id);
      }
      const pinned = isNonEmptyString(scenario.id) ? SCENARIO_BY_ID.get(scenario.id) : null;
      if (isNonEmptyString(scenario.id) && !pinned) {
        failures.push(`${label}.id unexpected scenario ${scenario.id}`);
      }
      if (pinned) {
        if (scenario.entry !== pinned.entry) {
          failures.push(`${label}.entry must be ${pinned.entry} for ${pinned.id}`);
        }
        if (!Array.isArray(scenario.triggers)
          || scenario.triggers.length !== pinned.triggers.length
          || scenario.triggers.some((trigger, triggerIndex) => trigger !== pinned.triggers[triggerIndex])) {
          failures.push(`${label}.triggers must match ${pinned.id} definition`);
        }
        if (scenario.title !== pinned.title) {
          failures.push(`${label}.title must match ${pinned.id} definition`);
        }
      }
      if (!SCENARIO_ENTRIES.includes(scenario.entry)) {
        failures.push(`${label}.entry is invalid`);
      } else {
        byEntry[scenario.entry] += 1;
        if (ENTRY_KEYS.includes(scenario.entry)) coveredEntries.add(scenario.entry);
      }
      if (!Array.isArray(scenario.triggers) || scenario.triggers.length === 0) {
        failures.push(`${label}.triggers must be a non-empty array`);
      } else {
        for (const trigger of scenario.triggers) {
          if (!ALLOWED_TRIGGERS.includes(trigger)) {
            failures.push(`${label}.triggers has unknown trigger ${trigger}`);
          } else {
            byTrigger[trigger] += 1;
            if (REQUIRED_TRIGGERS.includes(trigger)) coveredTriggers.add(trigger);
          }
        }
      }
      if (!isNonEmptyString(scenario.title)) failures.push(`${label}.title must be a non-empty string`);
      if (scenario.passed !== true) failures.push(`${label}.passed must be true`);
      if (scenario.error !== null) failures.push(`${label}.error must be null`);
      if (!Array.isArray(scenario.checks) || scenario.checks.length === 0) {
        failures.push(`${label}.checks must be a non-empty array`);
      } else {
        scenario.checks.forEach((check, checkIndex) => {
          if (!isPlainObject(check) || check.ok !== true || !isNonEmptyString(check.label)) {
            failures.push(`${label}.checks[${checkIndex}] must be an ok check with label`);
          }
        });
      }
      if (!isPlainObject(scenario.leaks)) {
        failures.push(`${label}.leaks must be an object`);
      } else {
        for (const key of LEAK_KEYS) {
          const value = scenario.leaks[key];
          if (!Number.isInteger(value) || value < 0) {
            failures.push(`${label}.leaks.${key} must be a non-negative integer`);
          } else {
            scenarioLeakSums[key] += value;
          }
        }
        for (const key of Object.keys(scenario.leaks)) {
          if (!LEAK_KEYS.includes(key)) failures.push(`${label}.leaks has unknown key ${key}`);
        }
      }
    }
    for (const def of SCENARIOS) {
      if (!seenIds.has(def.id)) failures.push(`scenarios missing required id ${def.id}`);
    }
    if (document.scenarios.length === SCENARIOS.length) {
      for (let index = 0; index < SCENARIOS.length; index += 1) {
        const scenario = document.scenarios[index];
        if (!isPlainObject(scenario) || scenario.id !== SCENARIOS[index].id) {
          failures.push(`scenarios[${index}].id must be ${SCENARIOS[index].id} in SCENARIOS order`);
        }
      }
    }
    for (const entry of ENTRY_KEYS) {
      if (!coveredEntries.has(entry)) failures.push(`scenarios missing entry coverage ${entry}`);
    }
    for (const trigger of REQUIRED_TRIGGERS) {
      if (!coveredTriggers.has(trigger)) failures.push(`scenarios missing trigger coverage ${trigger}`);
    }
  }

  if (!isPlainObject(document.summary)) {
    failures.push('summary must be an object');
  } else {
    const total = Array.isArray(document.scenarios) ? document.scenarios.length : -1;
    const passed = Array.isArray(document.scenarios)
      ? document.scenarios.filter(scenario => isPlainObject(scenario) && scenario.passed === true).length
      : -1;
    if (document.summary.scenarios !== total) failures.push('summary.scenarios must match scenarios length');
    if (document.summary.passed !== passed) failures.push('summary.passed must match passed scenarios');
    if (document.summary.failed !== (total >= 0 ? total - passed : -1)) failures.push('summary.failed must match failed scenarios');
    if (!isPlainObject(document.summary.byEntry)) {
      failures.push('summary.byEntry must be an object');
    } else {
      for (const key of Object.keys(byEntry)) {
        if (document.summary.byEntry[key] !== byEntry[key]) failures.push(`summary.byEntry.${key} mismatch`);
      }
    }
    if (!isPlainObject(document.summary.byTrigger)) {
      failures.push('summary.byTrigger must be an object');
    } else {
      for (const key of Object.keys(byTrigger)) {
        if (document.summary.byTrigger[key] !== byTrigger[key]) failures.push(`summary.byTrigger.${key} mismatch`);
      }
    }
  }

  if (!isPlainObject(document.globalLeaks)) {
    failures.push('globalLeaks must be an object');
  } else {
    for (const key of LEAK_KEYS) {
      const value = document.globalLeaks[key];
      if (!Number.isInteger(value) || value < 0) {
        failures.push(`globalLeaks.${key} must be a non-negative integer`);
      } else if (value !== 0) {
        failures.push(`globalLeaks.${key} must be 0`);
      }
    }
    for (const key of Object.keys(document.globalLeaks)) {
      if (!LEAK_KEYS.includes(key)) failures.push(`globalLeaks has unknown key ${key}`);
    }
  }

  if (!isPlainObject(document.leaks)) {
    failures.push('leaks must be an object');
  } else {
    let sum = 0;
    for (const key of LEAK_KEYS) {
      const value = document.leaks[key];
      if (!Number.isInteger(value) || value < 0) {
        failures.push(`leaks.${key} must be a non-negative integer`);
        continue;
      }
      sum += value;
      if (value !== 0) failures.push(`leaks.${key} must be 0`);
      const globalValue = Number.isInteger(document.globalLeaks?.[key]) ? document.globalLeaks[key] : 0;
      if (value !== scenarioLeakSums[key] + globalValue) {
        failures.push(`leaks.${key} must equal scenario sum + global leaks`);
      }
    }
    for (const key of Object.keys(document.leaks)) {
      if (!LEAK_KEYS.includes(key) && key !== 'total') failures.push(`leaks has unknown key ${key}`);
    }
    if (document.leaks.total !== sum) failures.push('leaks.total must equal sum of leak keys');
    if (document.leaks.total !== 0) failures.push('leaks.total must be 0');
  }

  if (!Array.isArray(document.leakDetails)) {
    failures.push('leakDetails must be an array');
  } else if (document.leakDetails.length > 0) {
    failures.push('leakDetails must be empty when no leaks are present');
  }

  if (!isPlainObject(document.cleanup)
    || document.cleanup.ok !== true
    || document.cleanup.tempRootAbsent !== true
    || !Array.isArray(document.cleanup.residue) || document.cleanup.residue.length !== 0
    || !Array.isArray(document.cleanup.errors) || document.cleanup.errors.length !== 0) {
    failures.push('cleanup must report ok=true, tempRootAbsent=true, empty residue and empty errors');
  }
  if (document.residualProcesses !== 0) failures.push('residualProcesses must be 0');
  if (!Array.isArray(document.residualProcessNames) || document.residualProcessNames.length !== 0) {
    failures.push('residualProcessNames must be empty');
  }
  if (document.residualProcessSettled !== true) failures.push('residualProcessSettled must be true');
  if (!Number.isFinite(document.residualProcessWaitMs) || document.residualProcessWaitMs < 0) {
    failures.push('residualProcessWaitMs must be a non-negative finite number');
  }
  if (!Number.isInteger(document.residualProcessSamples) || document.residualProcessSamples < 2) {
    failures.push('residualProcessSamples must be an integer >= 2');
  }
  if (!Array.isArray(document.setupErrors)) {
    failures.push('setupErrors must be an array');
  } else if (document.setupErrors.length > 0) {
    failures.push(`setup errors present: ${document.setupErrors.join('; ')}`);
  }
  if (!Array.isArray(document.injectedLeaks)) {
    failures.push('injectedLeaks must be an array');
  } else if (document.injectedLeaks.length > 0) {
    const kinds = document.injectedLeaks.map(item => (isPlainObject(item) ? item.kind : String(item))).join(', ');
    failures.push(`injected leaks present: ${kinds}`);
  }
  if (!isPlainObject(document.definitions)) {
    failures.push('definitions must be an object');
  } else {
    for (const key of DEFINITION_KEYS) {
      if (!isNonEmptyString(document.definitions[key])) failures.push(`definitions.${key} must be a non-empty string`);
    }
  }
  if (!isPlainObject(document.gate)
    || document.gate.ok !== true
    || document.gate.exitCode !== 0
    || !Array.isArray(document.gate.failures)
    || document.gate.failures.length !== 0) {
    failures.push('gate must report ok=true, exitCode=0 and empty failures');
  }
  if (!Array.isArray(document.limitations) || document.limitations.length === 0
    || document.limitations.some(item => !isNonEmptyString(item))) {
    failures.push('limitations must be a non-empty array of strings');
  } else if (!document.limitations.some(item => /item 115|60m|60\s*分钟/i.test(item))
    || !document.limitations.some(item => /synthetic|合成|HOST-SAFE/i.test(item))) {
    failures.push('limitations must disclose synthetic scope and item 115 boundary');
  }
  if (!Array.isArray(document.gaps) || document.gaps.length === 0
    || document.gaps.some(item => !isNonEmptyString(item))) {
    failures.push('gaps must be a non-empty array of strings');
  }
  return { ok: failures.length === 0, failures };
}

function isolatedEnv(dataDir) {
  return {
    ...process.env,
    AAP_DATA_DIR: dataDir,
    AAP_STATE_DB: '',
    AAP_UPDATE_HOME: '',
    AAP_BROWSER_TASK_CONFIG: '',
    AAP_COMPUTER_USE_CONFIG: '',
  };
}

async function listFilesRecursive(dir, predicate) {
  const matches = [];
  const walk = async current => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && predicate(entry.name)) {
        matches.push(full);
      }
    }
  };
  await walk(dir);
  return matches.sort();
}

async function listLeaseFiles(dir) {
  return await listFilesRecursive(dir, name => name.endsWith('.lease.json'));
}

async function listWalFiles(dir) {
  return await listFilesRecursive(dir, name => name.endsWith('-wal') || name.endsWith('-shm'));
}

async function removePath(targetPath) {
  try {
    await rm(targetPath, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
  } catch {
    // verified via existsSync below
  }
  return !existsSync(targetPath);
}

function waitForChildExit(child, timeoutMs = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      child.off('exit', finish);
      child.off('close', finish);
      child.off('error', finish);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    child.once('exit', finish);
    child.once('close', finish);
    child.once('error', finish);
  });
}

async function waitUntilDead(pid, timeoutMs = 4000) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(25);
  }
  return !isProcessAlive(pid);
}

function runNodeChild(scriptPath, args, { cwd = REPO_ROOT, timeoutMs = 8000, env = process.env, onSpawn = null } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(process.execPath, [scriptPath, ...args], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env,
      });
    } catch (err) {
      reject(err);
      return;
    }
    if (onSpawn && Number.isInteger(child.pid)) onSpawn(child.pid);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.once('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ pid: child.pid, code, signal, stdout, stderr, timedOut });
    });
  });
}

async function writeSupportScripts(runRoot) {
  const scriptsDir = path.join(runRoot, 'scripts');
  await mkdir(scriptsDir, { recursive: true });
  const helper = path.join(scriptsDir, 'fake-helper.mjs');
  const leaseHolder = path.join(scriptsDir, 'lease-holder.mjs');
  await writeFile(helper, FAKE_HELPER_SOURCE, 'utf8');
  await writeFile(leaseHolder, LEASE_HOLDER_SOURCE, 'utf8');
  return { dir: scriptsDir, helper, leaseHolder };
}

function waitForHelperReady(client, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    let off = null;
    const timer = setTimeout(() => {
      off?.();
      reject(new Error('synthetic helper ready timeout'));
    }, timeoutMs);
    timer.unref?.();
    off = client.onEvent(event => {
      if (event?.event === 'ready') {
        clearTimeout(timer);
        off?.();
        resolve(event);
      }
    });
  });
}

function createHelperClient(runState, ctx, mode) {
  const helperDataDir = path.join(ctx.dir, 'helper-data');
  return new HelperClient(
    { command: process.execPath, args: [runState.scripts.helper, mode] },
    { requestTimeoutMs: 4000, forceKillDelayMs: 300, env: isolatedEnv(helperDataDir) },
  );
}

async function startHelper(ctx, client) {
  const readyPromise = waitForHelperReady(client, 4000);
  await client.ensureStarted();
  const pid = client.child?.pid;
  if (Number.isInteger(pid)) ctx.trackPid(pid);
  await readyPromise;
  return pid;
}

async function verifyDataDirClosed(ctx, dataDir, label) {
  const leaseResidue = await listLeaseFiles(path.join(dataDir, 'leases'));
  ctx.check(leaseResidue.length === 0, `${label}: no lease residue before close verification`);
  const walResidue = await listWalFiles(dataDir);
  ctx.check(walResidue.length === 0, `${label}: no SQLite -wal/-shm residue after close`);
  const removed = await removePath(dataDir);
  ctx.check(removed, `${label}: temp data dir removed after close`);
}

async function setupSyntheticSdk(ctx, app = 'leak-app') {
  const driver = createSyntheticFixtureDriver({ app });
  const sdk = createAapSdk({ driver, dataDir: ctx.dataDir, env: isolatedEnv(ctx.dataDir) });
  const target = driver.addTarget({
    domain: 'browser',
    app,
    title: 'RuntimeLeakTarget',
    fields: { '#note': 'seed', '#count': 0 },
  });
  const binding = await sdk.bindTarget({
    domain: 'browser',
    app,
    targetId: target.targetId,
    readScope: ['#note', '#count'],
    writeScope: ['#note', '#count'],
  });
  if (!binding.ok) {
    await sdk.close();
    throw new Error(`bindTarget failed: ${JSON.stringify(binding.error)}`);
  }
  return { driver, sdk, target, bindingId: binding.bindingId };
}

async function scenarioSdkCancelInflight(ctx) {
  const { driver, sdk, target, bindingId } = await setupSyntheticSdk(ctx);
  driver.holdNextAction({ delayMs: 5000, when: 'before_write' });
  const holding = driver.waitForEvent('action_holding', { timeoutMs: 3000 });
  const pending = sdk.execute(bindingId, {
    operationId: 'leak-sdk-cancel-1',
    action: { type: 'set_text', selector: '#note', value: 'late' },
  });
  await holding;
  const cancelResult = await sdk.cancel({ operationId: 'leak-sdk-cancel-1' });
  const result = await pending;
  ctx.check(cancelResult.ok === true && cancelResult.stopped === true, 'cancel acknowledged stop');
  ctx.check(cancelResult.cancelledOperations.includes('leak-sdk-cancel-1'), 'cancel matched in-flight operation');
  ctx.check(cancelResult.inFlight === 0, 'no in-flight operation after cancel');
  ctx.check(cancelResult.dispatchedAfterCancel === 0 && cancelResult.writesAfterCancel === 0, 'no dispatch or write after cancel');
  ctx.check(result.ok === false && result.state === 'cancelled', 'execute settled cancelled');
  ctx.check(result.error?.code === 'TASK_CANCELLED', 'execute error code TASK_CANCELLED');
  ctx.check(result.effect === 'not_dispatched', 'cancelled effect is not_dispatched');
  const targetState = driver.getTargetState(target.targetId);
  ctx.check(targetState.fields['#note'] === 'seed' && targetState.writes.length === 0, 'held write never applied');
  const leaseResidue = await listLeaseFiles(path.join(ctx.dataDir, 'leases'));
  ctx.check(leaseResidue.length === 0, 'lease released on cancel before sdk.close');
  await sdk.close();
  await verifyDataDirClosed(ctx, ctx.dataDir, 'sdk.cancel_inflight');
  await sleep(20);
}

async function scenarioSdkCloseInflight(ctx) {
  const { driver, sdk, bindingId } = await setupSyntheticSdk(ctx);
  driver.holdNextAction({ delayMs: 5000, when: 'before_write' });
  const holding = driver.waitForEvent('action_holding', { timeoutMs: 3000 });
  const pending = sdk.execute(bindingId, {
    operationId: 'leak-sdk-close-1',
    action: { type: 'set_text', selector: '#note', value: 'late' },
  });
  await holding;
  await sdk.close();
  const result = await pending;
  ctx.check(result.ok === false && result.state === 'cancelled', 'in-flight execute settled cancelled on close');
  ctx.check(result.error?.code === 'TASK_CANCELLED', 'close abort code TASK_CANCELLED');
  ctx.check(result.effect === 'not_dispatched', 'close abort effect not_dispatched');
  await verifyDataDirClosed(ctx, ctx.dataDir, 'sdk.close_inflight');
  await sleep(20);
}

async function scenarioSdkLeaseTimeout(ctx) {
  const { sdk, target, bindingId } = await setupSyntheticSdk(ctx);
  const leasesDir = path.join(ctx.dataDir, 'leases');
  const key = `browser:${target.targetId}`;
  const blocker = await acquireCrossProcessLease({
    dir: leasesDir,
    scope: 'sdk-target',
    key,
    purpose: 'leak-blocker',
    waitTimeoutMs: 1000,
    ttlMs: 10000,
  });
  let releasedBlocker = false;
  try {
    const result = await sdk.execute(bindingId, {
      operationId: 'leak-sdk-timeout-1',
      action: { type: 'read_text', selector: '#note' },
      waitTimeoutMs: 120,
    });
    ctx.check(result.ok === false && result.error?.code === 'RESOURCE_LEASE_BUSY', `lease contention timed out with RESOURCE_LEASE_BUSY (${JSON.stringify(result.error)})`);
    ctx.check(result.state === 'failed' && result.effect === 'not_dispatched', 'lease timeout settled failed/not_dispatched');
    ctx.check((await listLeaseFiles(leasesDir)).length === 1, 'only blocker lease remains during contention');
  } finally {
    await blocker.release();
    releasedBlocker = true;
  }
  ctx.check(releasedBlocker, 'blocker lease released');
  ctx.check((await listLeaseFiles(leasesDir)).length === 0, 'blocker release leaves no lease residue');
  await sdk.close();
  await verifyDataDirClosed(ctx, ctx.dataDir, 'sdk.lease_timeout');
  await sleep(20);
}

async function scenarioSdkAbnormalExitReclaim(ctx) {
  const leasesDir = path.join(ctx.dataDir, 'leases');
  await mkdir(leasesDir, { recursive: true });
  const key = 'browser:tgt_browser_1';
  const childResult = await runNodeChild(
    ctx.runState.scripts.leaseHolder,
    [path.join(REPO_ROOT, MODULE_PATHS.lease), leasesDir, 'sdk-target', key],
    { cwd: REPO_ROOT, timeoutMs: 8000, onSpawn: pid => ctx.trackPid(pid) },
  );
  ctx.check(childResult.timedOut === false, 'abnormal-exit lease child finished without timeout');
  ctx.check(childResult.code === 7, `abnormal-exit lease child exited 7 (code=${childResult.code}, stderr=${childResult.stderr.slice(0, 200)})`);
  const lastLine = childResult.stdout.trim().split(/\r?\n/).filter(Boolean).pop() || '{}';
  const payload = JSON.parse(lastLine);
  ctx.check(payload.leased === true && Number.isInteger(payload.pid), 'lease child reported acquired lease');
  ctx.check((await listLeaseFiles(leasesDir)).length === 1, 'abnormal-exit child left one stale lease file');
  await waitUntilDead(childResult.pid, 3000);
  ctx.check(isProcessAlive(childResult.pid) === false, 'lease child pid dead before reclaim');

  const { sdk, target, bindingId } = await setupSyntheticSdk(ctx);
  ctx.check(target.targetId === 'tgt_browser_1', 'synthetic target id matches lease key');
  const result = await sdk.execute(bindingId, {
    operationId: 'leak-sdk-reclaim-1',
    action: { type: 'read_text', selector: '#note' },
  });
  ctx.check(result.ok === true && result.state === 'completed', `execute reclaimed stale lease and succeeded (${JSON.stringify(result.error)})`);
  ctx.check(result.result?.value === 'seed', 'read result returned synthetic seed');
  ctx.check((await listLeaseFiles(leasesDir)).length === 0, 'reclaimed lease released after execute');
  await sdk.close();
  await verifyDataDirClosed(ctx, ctx.dataDir, 'sdk.abnormal_exit_reclaim');
  await sleep(20);
}

async function scenarioLiveCancelPending(ctx) {
  const session = createLiveControlSession({
    taskId: 'leak-live-1',
    target: { device: 'synthetic-device', config: 'synthetic-profile', page: 'https://example.invalid/leak' },
    surface: 'browser',
  });
  ctx.check(session.startTask({ source: 'voice', text: '打开合成页面', atMs: 100 }).accepted === true, 'startTask accepted');
  ctx.check(session.planStep({ id: 'step-1', label: '步骤一', atMs: 110 }).accepted === true, 'plan step-1 accepted');
  ctx.check(session.planStep({ id: 'step-2', label: '步骤二', atMs: 120 }).accepted === true, 'plan step-2 accepted');
  const dispatched = session.dispatchStep({ stepId: 'step-1', atMs: 130 });
  ctx.check(dispatched.dispatched === true, 'dispatch step-1 accepted');
  const cancelled = session.cancel({ source: 'text', text: '停止', atMs: 200 });
  ctx.check(cancelled.accepted === true && cancelled.state === 'cancelled', 'cancel accepted');
  ctx.check(Array.isArray(cancelled.cancelledPendingSteps) && cancelled.cancelledPendingSteps.length === 1
    && cancelled.cancelledPendingSteps[0] === 'step-2', 'pending step-2 cancelled');
  ctx.check(Array.isArray(cancelled.inFlightActions) && cancelled.inFlightActions.length === 1, 'in-flight action moved to pending verification');
  const duplicate = session.cancel({ source: 'text', text: '停止', atMs: 210 });
  ctx.check(duplicate.accepted === true && duplicate.duplicate === true, 'duplicate cancel idempotent');
  const afterCancel = session.planStep({ id: 'step-3', label: '步骤三', atMs: 220 });
  ctx.check(afterCancel.accepted === false && afterCancel.reason === 'cancelled_terminal', 'no new step after cancel');
  const resume = session.resume({ source: 'text', text: '继续', atMs: 230 });
  ctx.check(resume.accepted === false && resume.reason === 'cancelled_terminal', 'cancelled session is terminal');
  const summary = session.getSummary();
  ctx.check(summary.status === 'cancelled', 'summary status cancelled');
  ctx.check(summary.steps.every(step => step.status !== 'pending'), 'no pending step remains');
  const stopMetrics = session.getStopMetrics();
  ctx.check(stopMetrics.syntheticClock === true && stopMetrics.actionsDispatchedAfterStop === 0, 'stop metrics show no dispatch after stop');
}

async function scenarioRemoteDisconnectRevoke(ctx) {
  const adapter = createSyntheticRemoteAdapter();
  const sessionId = 'leak-remote-1';
  const registered = adapter.registerSession({
    sessionId,
    platform: 'android',
    app: 'calculator',
    title: 'Synthetic Remote Leak Target',
    screen: { width: 720, height: 1280 },
    surface: { viewport: { width: 800, height: 600 } },
  });
  ctx.check(registered.ok === true, 'remote synthetic session registered');
  const { sdk } = createUnifiedRemoteSdk({ adapter, dataDir: ctx.dataDir, env: isolatedEnv(ctx.dataDir) });
  try {
    const targetsResult = await sdk.listTargets({ domain: 'host', app: 'calculator' });
    ctx.check(targetsResult.ok === true && targetsResult.targets.length >= 1, 'remote host target listed');
    const target = targetsResult.targets[0];
    const binding = await sdk.bindTarget({
      domain: 'host',
      app: 'calculator',
      targetId: target.targetId,
      readScope: ['#display'],
      writeScope: ['#display'],
    });
    ctx.check(binding.ok === true, `remote bindTarget ok (${JSON.stringify(binding.error)})`);

    const writeResult = await sdk.execute(binding.bindingId, {
      operationId: 'leak-remote-write-1',
      action: { type: 'set_text', selector: '#display', value: '7' },
    });
    ctx.check(writeResult.ok === true && writeResult.state === 'applied', `remote write applied (${JSON.stringify(writeResult.error)})`);

    const readOnly = adapter.setPermission(sessionId, 'read_only');
    ctx.check(readOnly.ok === true, 'permission set read_only');
    const readOnlyRejected = await sdk.execute(binding.bindingId, {
      operationId: 'leak-remote-readonly-1',
      action: { type: 'set_text', selector: '#display', value: '9' },
    });
    ctx.check(readOnlyRejected.ok === false && readOnlyRejected.error?.code === 'PERMISSION_READ_ONLY', `read_only rejected (${JSON.stringify(readOnlyRejected.error)})`);

    const revoked = adapter.setPermission(sessionId, 'revoked');
    ctx.check(revoked.ok === true, 'permission set revoked');
    const revokedRejected = await sdk.execute(binding.bindingId, {
      operationId: 'leak-remote-revoked-1',
      action: { type: 'set_text', selector: '#display', value: '8' },
    });
    ctx.check(revokedRejected.ok === false && revokedRejected.error?.code === 'PERMISSION_REVOKED', `revoked rejected (${JSON.stringify(revokedRejected.error)})`);

    const disconnected = adapter.disconnectSession(sessionId);
    ctx.check(disconnected.ok === true && disconnected.state === 'disconnected', 'remote session disconnected');
    const disconnectRejected = await sdk.execute(binding.bindingId, {
      operationId: 'leak-remote-disconnect-1',
      action: { type: 'read_text', selector: '#display' },
    });
    ctx.check(disconnectRejected.ok === false && disconnectRejected.error?.code === 'SESSION_DISCONNECTED', `disconnect rejected (${JSON.stringify(disconnectRejected.error)})`);
    ctx.check(disconnectRejected.effect === 'not_dispatched', 'disconnect rejection not dispatched');

    const cancelResult = await sdk.cancel({ bindingId: binding.bindingId });
    ctx.check(cancelResult.ok === true && cancelResult.inFlight === 0, 'remote binding cancel leaves no in-flight op');
    ctx.check((await listLeaseFiles(path.join(ctx.dataDir, 'leases'))).length === 0, 'remote leases empty before close');
  } finally {
    await sdk.close();
  }
  await verifyDataDirClosed(ctx, ctx.dataDir, 'remote.disconnect_revoke_cleanup');
  await sleep(20);
}

async function scenarioHelperNormalClose(ctx) {
  const client = createHelperClient(ctx.runState, ctx, 'normal');
  const pid = await startHelper(ctx, client);
  const health = await client.call('health', {});
  ctx.check(health?.ok === true, 'synthetic helper health ok');
  await client.close();
  ctx.check(await waitUntilDead(pid, 4000), 'helper child exited after normal close');
  await sleep(80);
}

async function scenarioHelperAbortBlockingCall(ctx) {
  const client = createHelperClient(ctx.runState, ctx, 'ignore_actions');
  const pid = await startHelper(ctx, client);
  const controller = new AbortController();
  const pending = client.call('perform_action', { action: 'key_hold' }, { timeoutMs: 3000, signal: controller.signal })
    .then(() => ({ ok: true }), err => ({ ok: false, code: err?.code, message: String(err?.message || err) }));
  await sleep(40);
  controller.abort();
  const outcome = await pending;
  ctx.check(outcome.ok === false && outcome.code === 'ABORTED', `blocking helper call aborted (${JSON.stringify(outcome)})`);
  ctx.check(client.child === null, 'poisonAndRestart detached child after abort');
  ctx.check(await waitUntilDead(pid, 4000), 'aborted helper child exited');
  await client.close();
  await sleep(120);
}

async function scenarioHelperTimeoutAction(ctx) {
  const client = createHelperClient(ctx.runState, ctx, 'ignore_actions');
  const pid = await startHelper(ctx, client);
  let outcome;
  try {
    await client.call('perform_action', { action: 'click' }, { timeoutMs: 150 });
    outcome = { ok: true };
  } catch (err) {
    outcome = { ok: false, code: err?.code, effect: err?.effect, message: String(err?.message || err) };
  }
  ctx.check(outcome.ok === false && outcome.code === 'HELPER_TIMEOUT_AFTER_DISPATCH', `helper timeout after dispatch (${JSON.stringify(outcome)})`);
  ctx.check(outcome.effect === 'unknown', 'helper timeout effect unknown');
  ctx.check(await waitUntilDead(pid, 4000), 'timed-out helper child exited');
  await client.close();
  await sleep(120);
}

async function scenarioHelperAbnormalExit(ctx) {
  const client = createHelperClient(ctx.runState, ctx, 'normal');
  const pid = await startHelper(ctx, client);
  let outcome;
  try {
    await client.call('crash', {});
    outcome = { ok: true };
  } catch (err) {
    outcome = { ok: false, code: err?.code, message: String(err?.message || err) };
  }
  ctx.check(outcome.ok === false && outcome.code === 'HELPER_EXITED', `helper abnormal exit surfaced (${JSON.stringify(outcome)})`);
  ctx.check(client.child === null, 'helper child detached on abnormal exit');
  ctx.check(await waitUntilDead(pid, 4000), 'crashed helper child exited');
  await client.close();
  await sleep(120);
}

async function scenarioLeaseCancelAndTimeout(ctx) {
  const dir = ctx.leasesDir;
  const holder = await acquireCrossProcessLease({
    dir,
    scope: 'leak-shared',
    key: 'resource',
    purpose: 'holder',
    waitTimeoutMs: 1000,
    ttlMs: 10000,
  });
  ctx.check(existsSync(holder.lockPath), 'holder lease file exists');
  ctx.check((await listLeaseFiles(dir)).length === 1, 'one lease file while held');

  const controller = new AbortController();
  const abortWaiter = acquireCrossProcessLease({
    dir,
    scope: 'leak-shared',
    key: 'resource',
    purpose: 'abort-waiter',
    waitTimeoutMs: 5000,
    pollIntervalMs: 20,
    signal: controller.signal,
  }).then(lease => ({ ok: true, lease }), err => ({ ok: false, code: err?.code, name: err?.name, message: String(err?.message || err) }));
  await sleep(40);
  controller.abort();
  const aborted = await abortWaiter;
  if (aborted.ok) await aborted.lease.release().catch(() => {});
  ctx.check(aborted.ok === false && (aborted.code === 'ABORT_ERR' || aborted.name === 'AbortError'), `waiting lease aborted (${JSON.stringify(aborted)})`);
  ctx.check((await listLeaseFiles(dir)).length === 1, 'aborted waiter did not leave extra lease');

  let timeoutOutcome;
  try {
    const lease = await acquireCrossProcessLease({
      dir,
      scope: 'leak-shared',
      key: 'resource',
      purpose: 'timeout-waiter',
      waitTimeoutMs: 120,
      pollIntervalMs: 20,
    });
    await lease.release().catch(() => {});
    timeoutOutcome = { ok: true };
  } catch (err) {
    timeoutOutcome = { ok: false, code: err?.code, message: String(err?.message || err) };
  }
  ctx.check(timeoutOutcome.ok === false && timeoutOutcome.code === 'RESOURCE_LEASE_BUSY', `waiting lease timeout busy (${JSON.stringify(timeoutOutcome)})`);
  ctx.check((await listLeaseFiles(dir)).length === 1, 'timed-out waiter did not leave extra lease');

  await holder.release();
  ctx.check((await listLeaseFiles(dir)).length === 0, 'released lease leaves directory clean');
}

async function scenarioTempdirArtifactGcPrune(ctx) {
  const gcRoot = path.join(ctx.tmpDir, 'gc-root');
  await mkdir(gcRoot, { recursive: true });
  const orphan = path.join(gcRoot, 'local-browser-task-orphan-1');
  await mkdir(orphan, { recursive: true });
  await writeFile(path.join(orphan, 'artifact.txt'), 'orphan', 'utf8');
  const keep = path.join(gcRoot, 'keep-other');
  await mkdir(keep, { recursive: true });
  await writeFile(path.join(keep, 'keep.txt'), 'keep', 'utf8');
  const oldTime = new Date(Date.now() - 3600_000);
  await utimes(orphan, oldTime, oldTime);
  const result = await pruneExpiredArtifacts({
    targets: [{ dir: gcRoot, prefixes: ['local-browser-task-'], maxAgeMs: 1000, maxFiles: 10 }],
    nowMs: Date.now(),
  });
  ctx.check(result.deleted === 1, `artifact-gc deleted exactly one orphan dir (got ${result.deleted})`);
  ctx.check(result.deletedPaths.length === 1 && path.resolve(result.deletedPaths[0]) === path.resolve(orphan), 'artifact-gc deleted the expected orphan path');
  ctx.check(existsSync(orphan) === false, 'orphan temp dir removed');
  ctx.check(existsSync(keep) === true, 'non-matching sibling dir preserved');
  const removed = await removePath(ctx.tmpDir);
  ctx.check(removed, 'scenario tmp dir removed');
}

async function scenarioWalDirectKernelClose(ctx) {
  const dbPath = path.join(ctx.dataDir, 'state', 'aap.db');
  const kernel = openStateKernel({ dbPath });
  try {
    kernel.reserveOperation({ operationId: 'leak-wal-direct-1', domain: 'browser', target: 'synthetic-target' });
    const liveWal = await listWalFiles(path.dirname(dbPath));
    ctx.check(liveWal.length >= 1, 'state-kernel opened SQLite WAL/SHM sidecar files');
  } finally {
    kernel.close();
  }
  const afterClose = await listWalFiles(path.dirname(dbPath));
  ctx.check(afterClose.length === 0, 'state-kernel close leaves no -wal/-shm residue');
  ctx.check(existsSync(dbPath) === true, 'closed state database file remains until temp cleanup');
  const removed = await removePath(ctx.dataDir);
  ctx.check(removed, 'temp state database dir removed after close');
}

const SCENARIO_BODIES = Object.freeze({
  'sdk.cancel_inflight': scenarioSdkCancelInflight,
  'sdk.close_inflight': scenarioSdkCloseInflight,
  'sdk.lease_timeout': scenarioSdkLeaseTimeout,
  'sdk.abnormal_exit_reclaim': scenarioSdkAbnormalExitReclaim,
  'live.cancel_pending': scenarioLiveCancelPending,
  'remote.disconnect_revoke_cleanup': scenarioRemoteDisconnectRevoke,
  'helper.normal_close': scenarioHelperNormalClose,
  'helper.abort_blocking_call': scenarioHelperAbortBlockingCall,
  'helper.timeout_action': scenarioHelperTimeoutAction,
  'helper.abnormal_exit': scenarioHelperAbnormalExit,
  'lease.cancel_and_timeout': scenarioLeaseCancelAndTimeout,
  'tempdir.artifact_gc_prune': scenarioTempdirArtifactGcPrune,
  'wal.direct_kernel_close': scenarioWalDirectKernelClose,
});

async function runScenario(runState, def) {
  const scenarioDir = path.join(runState.runRoot, def.id.replace(/[^a-zA-Z0-9._-]/g, '_'));
  const ctx = {
    id: def.id,
    runState,
    dir: scenarioDir,
    dataDir: path.join(scenarioDir, 'data'),
    leasesDir: path.join(scenarioDir, 'leases'),
    tmpDir: path.join(scenarioDir, 'tmp'),
    checks: [],
    leaks: zeroLeaks(),
    details: [],
    pids: new Set(),
    check(condition, label) {
      const ok = Boolean(condition);
      this.checks.push({ label, ok });
      if (!ok) throw new Error(`check failed: ${label}`);
    },
    trackPid(pid) {
      if (Number.isInteger(pid) && pid > 0) {
        this.pids.add(pid);
        runState.allPids.add(pid);
      }
    },
    addLeak(kind, detail) {
      if (!LEAK_KEYS.includes(kind)) return;
      this.leaks[kind] += 1;
      this.details.push({ scenario: def.id, kind, detail });
    },
  };
  await mkdir(ctx.dataDir, { recursive: true });
  await mkdir(ctx.leasesDir, { recursive: true });
  await mkdir(ctx.tmpDir, { recursive: true });

  let error = null;
  const body = SCENARIO_BODIES[def.id];
  if (!body) {
    error = `missing scenario body for ${def.id}`;
  } else {
    try {
      await body(ctx);
    } catch (err) {
      error = String(err?.message || err);
    }
  }

  for (const pid of ctx.pids) {
    if (isProcessAlive(pid)) ctx.addLeak('childProcesses', `synthetic child pid ${pid} still alive after scenario ${def.id}`);
  }
  const leaseResidue = await listLeaseFiles(ctx.dir);
  for (const file of leaseResidue) {
    ctx.addLeak('leases', `lease residue ${path.relative(ctx.dir, file)}`);
  }
  const walResidue = await listWalFiles(ctx.dir);
  for (const file of walResidue) {
    ctx.addLeak('walHandles', `SQLite WAL residue ${path.relative(ctx.dir, file)}`);
  }
  const removed = await removePath(ctx.dir);
  if (!removed) ctx.addLeak('tempDirs', `scenario temp dir residue ${def.id}`);

  const passed = error === null
    && ctx.checks.length > 0
    && ctx.checks.every(check => check.ok)
    && LEAK_KEYS.every(key => ctx.leaks[key] === 0);
  const record = {
    id: def.id,
    entry: def.entry,
    triggers: [...def.triggers],
    title: def.title,
    passed,
    error,
    checks: ctx.checks,
    leaks: ctx.leaks,
  };
  return { record, details: ctx.details };
}

async function applyInjection(kind, runRoot, runState) {
  if (kind === 'child') {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    runState.injected = { kind, child };
    if (Number.isInteger(child.pid)) runState.allPids.add(child.pid);
    await sleep(60);
    runState.injectedLeaks.push({ kind, detail: `injected synthetic child pid ${child.pid}` });
  } else if (kind === 'lease') {
    const dir = path.join(runRoot, 'injected-leases');
    const lease = await acquireCrossProcessLease({
      dir,
      scope: 'injected',
      key: 'leak',
      purpose: 'injected-leak-probe',
      waitTimeoutMs: 1000,
    });
    runState.injected = { kind, lease };
    runState.injectedLeaks.push({ kind, detail: `injected lease ${path.basename(lease.lockPath)}` });
  } else if (kind === 'tempdir') {
    const dir = path.join(runRoot, `leaked-tempdir-${process.pid}`);
    await mkdir(dir, { recursive: true });
    runState.injected = { kind, dir };
    runState.injectedLeaks.push({ kind, detail: 'injected temp dir residue' });
  } else if (kind === 'wal') {
    const dbPath = path.join(runRoot, 'injected-wal', 'state', 'aap.db');
    const kernel = openStateKernel({ dbPath });
    kernel.reserveOperation({ operationId: 'injected-leak-wal', domain: 'browser', target: 'injected' });
    runState.injected = { kind, kernel };
    runState.injectedLeaks.push({ kind, detail: 'injected open state-kernel WAL handle' });
  }
}

async function collectGlobalLeaks(runState) {
  const leaks = zeroLeaks();
  const details = [];
  const add = (kind, detail) => {
    leaks[kind] += 1;
    details.push({ scenario: 'global', kind, detail });
  };
  for (const pid of runState.allPids) {
    if (isProcessAlive(pid)) add('childProcesses', `tracked synthetic child pid ${pid} still alive`);
  }
  for (const file of await listLeaseFiles(runState.runRoot)) {
    add('leases', `lease residue ${path.relative(runState.runRoot, file)}`);
  }
  for (const file of await listWalFiles(runState.runRoot)) {
    add('walHandles', `SQLite WAL residue ${path.relative(runState.runRoot, file)}`);
  }
  let entries = [];
  try {
    entries = await readdir(runState.runRoot);
  } catch {
    entries = [];
  }
  for (const name of entries.sort()) add('tempDirs', `temp root residue ${name}`);
  return { leaks, details };
}

async function emergencyCleanup(runState, cleanupErrors) {
  const injected = runState.injected;
  if (injected?.kernel) {
    try {
      injected.kernel.close();
    } catch (err) {
      cleanupErrors.push({ phase: 'close_injected_kernel', message: String(err?.message || err) });
    }
  }
  if (injected?.lease) {
    try {
      await injected.lease.release();
    } catch (err) {
      cleanupErrors.push({ phase: 'release_injected_lease', message: String(err?.message || err) });
    }
  }
  if (injected?.child) {
    const child = injected.child;
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
    const exited = await waitForChildExit(child, 3000);
    if (!exited) cleanupErrors.push({ phase: 'kill_injected_child', message: `injected child pid ${child.pid} did not exit` });
  }
  for (const pid of runState.allPids) {
    if (isProcessAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  }
  const deadDeadline = Date.now() + 3000;
  while (Date.now() < deadDeadline && [...runState.allPids].some(pid => isProcessAlive(pid))) {
    await sleep(25);
  }
  const stillAlive = [...runState.allPids].filter(pid => isProcessAlive(pid));
  if (stillAlive.length > 0) {
    cleanupErrors.push({ phase: 'wait_tracked_pids', message: `tracked pids still alive: ${stillAlive.join(',')}` });
  }
  let removalOk = false;
  try {
    await rm(runState.runRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    removalOk = true;
  } catch (err) {
    cleanupErrors.push({ phase: 'remove_temp_root', message: String(err?.message || err) });
  }
  let absent = false;
  let residue = [];
  try {
    await stat(runState.runRoot);
    try {
      residue = (await readdir(runState.runRoot)).sort();
    } catch (err) {
      cleanupErrors.push({ phase: 'read_temp_residue', message: String(err?.message || err) });
    }
  } catch (err) {
    if (err?.code === 'ENOENT') absent = true;
    else cleanupErrors.push({ phase: 'inspect_temp_root', message: String(err?.message || err) });
  }
  return {
    cleanup: {
      ok: removalOk && absent && residue.length === 0 && cleanupErrors.length === 0,
      tempRootAbsent: absent,
      residue,
      errors: cleanupErrors,
    },
  };
}

function runGitInfo() {
  const shaProc = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  const branchProc = spawnSync('git', ['branch', '--show-current'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  const statusProc = spawnSync('git', ['status', '--porcelain'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  const stdout = String(shaProc.stdout || '').trim();
  const sha = shaProc.status === 0 && /^[0-9a-f]{40}$/i.test(stdout) ? stdout : null;
  return {
    sha,
    branch: String(branchProc.stdout || '').trim() || null,
    dirty: statusProc.status === 0 ? String(statusProc.stdout || '').trim().length > 0 : null,
    exitCode: shaProc.error ? 1 : (shaProc.status ?? 1),
    error: shaProc.error ? String(shaProc.error.message || shaProc.error) : (shaProc.status === 0 ? null : String(shaProc.stderr || '').trim() || 'git rev-parse failed'),
  };
}

export async function runLeakBaseline({ injectLeak = null } = {}) {
  if (injectLeak !== null && !INJECT_LEAK_KINDS.includes(injectLeak)) {
    throw new UsageError(`--inject-leak must be one of: ${INJECT_LEAK_KINDS.join(', ')}`);
  }
  const generatedAt = new Date().toISOString();
  const commitInfo = runGitInfo();
  const runRoot = await mkdtemp(path.join(tmpdir(), TEMP_ROOT_PREFIX));
  const setupErrors = [];
  const runState = {
    runRoot,
    scripts: null,
    allPids: new Set(),
    injected: null,
    injectedLeaks: [],
  };
  const scenarioRecords = [];
  const allDetails = [];
  const scenarioLeakTotals = zeroLeaks();
  let globalLeaks = zeroLeaks();
  let cleanup = { ok: false, tempRootAbsent: false, residue: [], errors: [] };

  try {
    runState.scripts = await writeSupportScripts(runRoot);
  } catch (err) {
    setupErrors.push(`write_support_scripts: ${String(err?.message || err)}`);
  }

  try {
    if (setupErrors.length === 0) {
      for (const def of SCENARIOS) {
        const { record, details } = await runScenario(runState, def);
        scenarioRecords.push(record);
        allDetails.push(...details);
        for (const key of LEAK_KEYS) scenarioLeakTotals[key] += record.leaks[key];
      }
      if (runState.scripts) await removePath(runState.scripts.dir);
      if (injectLeak) await applyInjection(injectLeak, runRoot, runState);
      await sleep(80);
      const globalAudit = await collectGlobalLeaks(runState);
      globalLeaks = globalAudit.leaks;
      allDetails.push(...globalAudit.details);
    }
  } catch (err) {
    setupErrors.push(`run_scenarios: ${String(err?.message || err)}`);
  }

  const cleanupErrors = [];
  let cleanupResult;
  try {
    cleanupResult = await emergencyCleanup(runState, cleanupErrors);
  } catch (err) {
    cleanupResult = {
      cleanup: {
        ok: false,
        tempRootAbsent: false,
        residue: [],
        errors: [{ phase: 'emergency_cleanup', message: String(err?.message || err) }],
      },
    };
  }
  cleanup = cleanupResult.cleanup;
  const residual = await waitForResidualProcessesSettled();

  const leaks = zeroLeaks();
  for (const key of LEAK_KEYS) leaks[key] = scenarioLeakTotals[key] + globalLeaks[key];
  leaks.total = LEAK_KEYS.reduce((sum, key) => sum + leaks[key], 0);

  const byEntry = { sdk: 0, live: 0, remote: 0, shared: 0 };
  const byTrigger = Object.fromEntries(ALLOWED_TRIGGERS.map(trigger => [trigger, 0]));
  for (const record of scenarioRecords) {
    byEntry[record.entry] = (byEntry[record.entry] || 0) + 1;
    for (const trigger of record.triggers) byTrigger[trigger] = (byTrigger[trigger] || 0) + 1;
  }
  const passedCount = scenarioRecords.filter(record => record.passed).length;

  const payload = {
    schemaVersion: SCHEMA_VERSION,
    taskId: TASK_ID,
    title: TITLE,
    generatedAt,
    commit: commitInfo.sha,
    commitInfo,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    environment: {
      syntheticOnly: true,
      hostSafe01: true,
      externalNetworkRequests: 0,
      realProcessTreeTouched: false,
      realDesktopUsed: false,
      realBrowserUsed: false,
      realModelUsed: false,
      realUserSessionTouched: false,
      realDataDirTouched: false,
      realDeviceUsed: false,
      usesRealRepoModules: true,
      modules: [...REQUIRED_MODULES],
      tempRootPrefix: TEMP_ROOT_PREFIX,
      sdkVersion: SDK_VERSION,
      sdkContractVersion: SDK_CONTRACT_VERSION,
    },
    entries: [...ENTRY_KEYS],
    resourceClasses: RESOURCE_CLASSES.map(item => ({ ...item })),
    scenarios: scenarioRecords,
    summary: {
      scenarios: scenarioRecords.length,
      passed: passedCount,
      failed: scenarioRecords.length - passedCount,
      byEntry,
      byTrigger,
    },
    leaks,
    globalLeaks,
    leakDetails: allDetails,
    cleanup,
    residualProcesses: residual.count,
    residualProcessNames: residual.names,
    residualProcessSettled: residual.settled,
    residualProcessWaitMs: residual.waitedMs,
    residualProcessSamples: residual.samples,
    setupErrors,
    injectedLeaks: runState.injectedLeaks,
    definitions: { ...DEFINITIONS },
    gate: { ok: true, exitCode: 0, failures: [] },
    limitations: [...LIMITATIONS],
    gaps: [...GAPS],
  };

  const validation = validateBaselineDocument(payload);
  payload.gate = { ok: validation.ok, exitCode: validation.ok ? 0 : 1, failures: validation.failures };
  return payload;
}

const USAGE = `Usage:
  node scripts/okr-runtime-leak-baseline.mjs --out <path outside repository> [--inject-leak <kind>]
  node scripts/okr-runtime-leak-baseline.mjs --analyze <evidence.json>
  node scripts/okr-runtime-leak-baseline.mjs --help

Options:
  --out <path>             Write fail-closed evidence JSON to a path outside the repository.
  --inject-leak <kind>     Negative probe; deliberately leaves one real leak (${INJECT_LEAK_KINDS.join('|')}),
                           expects gate failure (exit 1), emergency-cleans host residue, never writes evidence.
  --analyze <path>         Read-only validation of an existing evidence JSON document.
  --help, -h               Show this help.

Exit codes:
  0  Clean baseline or valid evidence.
  1  Gate/validation failure, injected leak, dirty worktree or malformed analyzed evidence.
  2  CLI argument error.
`;

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`INVALID_ARGS ${err?.message || String(err)}\n`);
    return Number.isInteger(err?.exitCode) ? err.exitCode : 2;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (options.analyzePath !== null) {
    let text;
    try {
      text = await readFile(options.analyzePath, 'utf8');
    } catch (err) {
      process.stderr.write(`ANALYZE_READ_FAILED ${err?.message || String(err)}\n`);
      return 1;
    }
    let document;
    try {
      document = JSON.parse(text);
    } catch (err) {
      process.stderr.write(`ANALYZE_JSON_INVALID ${err?.message || String(err)}\n`);
      return 1;
    }
    const validation = validateBaselineDocument(document);
    process.stdout.write(`${JSON.stringify({ ok: validation.ok, failures: validation.failures }, null, 2)}\n`);
    if (!validation.ok) {
      process.stderr.write(`ANALYZE_INVALID ${validation.failures.join('; ')}\n`);
      return 1;
    }
    return 0;
  }

  let payload;
  try {
    payload = await runLeakBaseline({ injectLeak: options.injectLeak });
  } catch (err) {
    process.stderr.write(`BASELINE_ERROR ${err?.stack || err?.message || String(err)}\n`);
    return 1;
  }
  if (payload.gate.ok) {
    try {
      await mkdir(path.dirname(options.outPath), { recursive: true });
      await writeFile(options.outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    } catch (err) {
      process.stderr.write(`EVIDENCE_WRITE_FAILED ${err?.message || String(err)}\n`);
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return 1;
    }
  }
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  if (!payload.gate.ok) {
    process.stderr.write(`BASELINE_FAILED ${payload.gate.failures.join('; ')}\n`);
    return 1;
  }
  return 0;
}

const isDirectEntry = (() => {
  try {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH);
  } catch {
    return false;
  }
})();

if (isDirectEntry) {
  main().then(code => {
    process.exitCode = code;
  }).catch(err => {
    process.stderr.write(`${err?.stack || err}\n`);
    process.exitCode = 1;
  });
}
