#!/usr/bin/env node
/**
 * Offline, reproducible cold-start and idle-resource baseline for mcp/hub.mjs.
 *
 * Uses only Node built-in modules plus OS process inspection (a persistent
 * hidden PowerShell host calling Win32 Toolhelp32/GetProcessTimes/
 * GetProcessMemoryInfo on Windows, /proc on Linux, ps on macOS). No model,
 * browser, desktop, or network calls are made. State and temp directories are
 * created outside the repository and removed before exit.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const SCRIPT_VERSION = '1.3.0';
const SCHEMA = 'aap.okr.perf-baseline';
const SCHEMA_VERSION = 1;
const REPO_ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const DEFAULT_HUB_PATH = path.join(REPO_ROOT, 'mcp', 'hub.mjs');
const HUB_SERVER_NAME = 'aap_exoskeleton';
const MAX_CAPTURE_BYTES = 64 * 1024;

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const position = (sorted.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function computePercentileStats(values, digits = 3) {
  const sorted = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  const mean = sorted.length ? sorted.reduce((sum, value) => sum + value, 0) / sorted.length : null;
  return {
    sampleCount: sorted.length,
    min: sorted.length ? round(sorted[0], digits) : null,
    p50: round(percentile(sorted, 0.50), digits),
    p95: round(percentile(sorted, 0.95), digits),
    max: sorted.length ? round(sorted[sorted.length - 1], digits) : null,
    mean: round(mean, digits),
  };
}

function computeLatencyStats(values) {
  const stats = computePercentileStats(values);
  return {
    sampleCount: stats.sampleCount,
    minMs: stats.min,
    p50Ms: stats.p50,
    p95Ms: stats.p95,
    maxMs: stats.max,
    meanMs: stats.mean,
  };
}

function computeByteStats(values) {
  const stats = computePercentileStats(values, 0);
  return {
    sampleCount: stats.sampleCount,
    minBytes: stats.min,
    p50Bytes: stats.p50,
    p95Bytes: stats.p95,
    maxBytes: stats.max,
    meanBytes: stats.mean,
  };
}

export function computeIdleCpuStats(samples, logicalCpuCount) {
  const list = Array.isArray(samples) ? samples : [];
  const first = list[0] ?? null;
  const last = list[list.length - 1] ?? null;
  const validLogicalCpuCount = Number.isInteger(logicalCpuCount) && logicalCpuCount > 0 ? logicalCpuCount : null;
  if (!first || !last || !(last.elapsedMs > first.elapsedMs)) {
    return {
      timeDeltaMs: null,
      elapsedMs: null,
      percentSingleCore: null,
      percentOfSystem: null,
      logicalCpuCount: validLogicalCpuCount,
      note: 'at least two samples over positive elapsed time are required for CPU percent',
    };
  }
  const elapsedMs = last.elapsedMs - first.elapsedMs;
  const timeDeltaMs = last.cpuTimeMs - first.cpuTimeMs;
  if (!Number.isFinite(first.cpuTimeMs) || !Number.isFinite(last.cpuTimeMs)) {
    return {
      timeDeltaMs: null,
      elapsedMs: round(elapsedMs),
      percentSingleCore: null,
      percentOfSystem: null,
      logicalCpuCount: validLogicalCpuCount,
      note: 'cpuTimeMs must be finite across the first and last samples',
    };
  }
  if (timeDeltaMs < 0) {
    return {
      timeDeltaMs: null,
      elapsedMs: round(elapsedMs),
      percentSingleCore: null,
      percentOfSystem: null,
      logicalCpuCount: validLogicalCpuCount,
      note: 'cumulative CPU time decreased across samples; CPU percent reported as null',
    };
  }
  if (validLogicalCpuCount === null) {
    return {
      timeDeltaMs: round(timeDeltaMs),
      elapsedMs: round(elapsedMs),
      percentSingleCore: null,
      percentOfSystem: null,
      logicalCpuCount: null,
      note: 'logicalCpuCount must be a positive integer to compute CPU percent',
    };
  }
  const singleCorePercent = (timeDeltaMs / elapsedMs) * 100;
  return {
    timeDeltaMs: round(timeDeltaMs),
    elapsedMs: round(elapsedMs),
    percentSingleCore: round(singleCorePercent),
    percentOfSystem: round(singleCorePercent / validLogicalCpuCount),
    logicalCpuCount: validLogicalCpuCount,
    note: null,
  };
}

function waitForDelayOrExit(delayMs, child, hasExited) {
  return new Promise(resolve => {
    if (hasExited()) {
      resolve('exit');
      return;
    }
    let settled = false;
    let timer = null;
    const finish = outcome => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child.off('exit', onExit);
      resolve(outcome);
    };
    const onExit = () => finish('exit');
    timer = setTimeout(() => finish('timer'), Math.max(0, delayMs));
    child.once('exit', onExit);
  });
}

async function writeAtomicJsonFile(filePath, payload) {
  const tmp = `${filePath}.tmp-${process.pid}`;
  try {
    await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await rename(tmp, filePath);
  } catch (error) {
    try { await rm(tmp, { force: true }); } catch { /* best-effort temp cleanup */ }
    throw error;
  }
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function usage() {
  return `AAP OKR perf baseline (${SCHEMA}/v${SCHEMA_VERSION})

Usage:
  node scripts/okr-perf-baseline.mjs [options]

Options:
  --json                         Print only machine-readable JSON to stdout.
  --runs <n>                     Cold-start samples (default: 15, minimum: 1).
  --idle-seconds <seconds>       Idle sampling window (default: 60; 7200 for formal Q1; 0 skips idle).
  --sample-interval-ms <ms>      Idle sample interval (default: 1000, minimum: 50).
  --startup-timeout-ms <ms>      Per-run handshake timeout (default: 10000).
  --shutdown-timeout-ms <ms>     Graceful stdin-close timeout (default: 5000).
  --hub-path <path>              Hub entry to measure (default: mcp/hub.mjs).
  --progress-path <path>         Atomically write partial progress JSON (for external supervision).
  --progress-interval-ms <ms>    Progress write interval (default: 10000, minimum: 500).
  --output-path <path>           Atomically write the final result JSON (independent of stdout).
  --run-mode <formal|diagnostic> Run mode recorded in the result JSON (default: diagnostic).
                                 Only formal runs with no contamination and no failures can be
                                 frozen as the Q1 baseline (see scripts/okr-perf-freeze-gate.mjs).
  --self-test                    Run offline fixture checks and print JSON.
  --help, -h                     Show this help.

Examples:
  node scripts/okr-perf-baseline.mjs --json --runs 15 --idle-seconds 30
  node scripts/okr-perf-baseline.mjs --json --runs 15 --idle-seconds 7200
`;
}

function parsePositiveNumber(name, raw, { integer = false, min = 0 } = {}) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || (integer && !Number.isInteger(value))) {
    throw new Error(`${name} must be ${integer ? 'an integer' : 'a number'} >= ${min}, got "${raw}"`);
  }
  return value;
}

function parseArgs(argv) {
  const config = {
    json: false,
    help: false,
    runs: 15,
    idleSeconds: 60,
    sampleIntervalMs: 1000,
    startupTimeoutMs: 10000,
    shutdownTimeoutMs: 5000,
    hubPath: DEFAULT_HUB_PATH,
    selfTest: false,
    progressPath: null,
    progressIntervalMs: 10000,
    outputPath: null,
    runMode: 'diagnostic',
  };
  const valueFlags = new Set([
    '--runs',
    '--idle-seconds',
    '--sample-interval-ms',
    '--startup-timeout-ms',
    '--shutdown-timeout-ms',
    '--hub-path',
    '--progress-path',
    '--progress-interval-ms',
    '--output-path',
    '--run-mode',
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      config.help = true;
      continue;
    }
    if (arg === '--json') {
      config.json = true;
      continue;
    }
    if (arg === '--self-test') {
      config.selfTest = true;
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    if (!valueFlags.has(flag)) throw new Error(`Unknown argument: ${arg}`);
    let value = eq >= 0 ? arg.slice(eq + 1) : argv[++index];
    if (value === undefined || value === '') throw new Error(`Missing value for ${flag}`);
    if (flag === '--hub-path') {
      config.hubPath = path.resolve(process.cwd(), value);
      continue;
    }
    if (flag === '--progress-path') {
      config.progressPath = path.resolve(process.cwd(), value);
      continue;
    }
    if (flag === '--progress-interval-ms') {
      config.progressIntervalMs = parsePositiveNumber(flag, value, { integer: true, min: 500 });
      continue;
    }
    if (flag === '--output-path') {
      config.outputPath = path.resolve(process.cwd(), value);
      continue;
    }
    if (flag === '--run-mode') {
      if (value !== 'formal' && value !== 'diagnostic') {
        throw new Error(`--run-mode must be "formal" or "diagnostic", got "${value}"`);
      }
      config.runMode = value;
      continue;
    }
    if (flag === '--runs') config.runs = parsePositiveNumber(flag, value, { integer: true, min: 1 });
    if (flag === '--idle-seconds') config.idleSeconds = parsePositiveNumber(flag, value, { min: 0 });
    if (flag === '--sample-interval-ms') config.sampleIntervalMs = parsePositiveNumber(flag, value, { integer: true, min: 50 });
    if (flag === '--startup-timeout-ms') config.startupTimeoutMs = parsePositiveNumber(flag, value, { integer: true, min: 1 });
    if (flag === '--shutdown-timeout-ms') config.shutdownTimeoutMs = parsePositiveNumber(flag, value, { integer: true, min: 100 });
  }
  return config;
}

function runCapture(command, args, { cwd, env, timeoutMs = 10000 } = {}) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawn(command, args, {
        cwd,
        env: env ?? process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ stdout: '', stderr: '', exitCode: null, signal: null, error: String(error?.message || error) });
      return;
    }
    child.stdout.on('data', chunk => {
      if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < MAX_CAPTURE_BYTES) stderr += chunk.toString('utf8');
    });
    child.on('error', error => {
      finish({ stdout, stderr, exitCode: null, signal: null, error: String(error?.message || error) });
    });
    child.on('close', (code, signal) => {
      finish({ stdout, stderr, exitCode: code, signal, error: null });
    });
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish({ stdout, stderr, exitCode: null, signal: null, error: `timeout after ${timeoutMs}ms` });
    }, timeoutMs);
  });
}

async function captureCommit(repoRoot) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  const result = await runCapture('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, env, timeoutMs: 10000 });
  return {
    command: 'GIT_OPTIONAL_LOCKS=0 git rev-parse HEAD',
    environment: { GIT_OPTIONAL_LOCKS: '0' },
    value: result.exitCode === 0 ? (result.stdout.trim() || null) : null,
    exitCode: result.exitCode,
    signal: result.signal,
    stderr: result.stderr.trim() || null,
    error: result.error,
  };
}

function captureEnvironment() {
  const cpus = os.cpus();
  const logicalCpuCount = typeof os.availableParallelism === 'function'
    ? os.availableParallelism()
    : cpus.length;
  return {
    nodeVersion: process.version,
    nodeVersions: {
      node: process.versions.node,
      v8: process.versions.v8,
      sqlite: process.versions.sqlite ?? null,
    },
    platform: process.platform,
    arch: process.arch,
    os: {
      type: os.type(),
      release: os.release(),
      version: os.version(),
      machine: typeof os.machine === 'function' ? os.machine() : null,
      cpuModel: cpus[0]?.model ?? null,
      logicalCpuCount,
      totalMemoryBytes: os.totalmem(),
    },
    gitCommit: null,
  };
}

function displayPath(filePath, repoRoot) {
  if (isInside(repoRoot, filePath)) return path.relative(repoRoot, filePath).split(path.sep).join('/');
  return filePath;
}

function platformSamplingInfo() {
  if (process.platform === 'win32') {
    return {
      method: 'persistent hidden PowerShell host + compiled Win32 Toolhelp32/GetProcessTimes/GetProcessMemoryInfo snapshots',
      cpuTimeSource: 'Win32 GetProcessTimes KernelTime + UserTime (100ns ticks, live each snapshot, summed over measured process tree)',
      rssSource: 'Win32 GetProcessMemoryInfo WorkingSetSize (bytes, summed over measured process tree)',
      excludedProcessNames: ['conhost.exe', 'OpenConsole.exe'],
      commitSource: 'Win32 GetProcessMemoryInfo PagefileUsage (bytes, summed over measured process tree)',
      vmmemWslSource: 'WorkingSetSize of vmmemWSL/vmmem processes (bytes, 0 when WSL is not running)',
      systemMemorySource: 'Win32 GlobalMemoryStatusEx ullAvailPhys (physicalFreeBytes) and ullAvailPageFile (commitFreeBytes)',
      notes: 'Sampler runs outside the measured tree. Each snapshot enumerates the live process tree with Toolhelp32, opens only tree PIDs, and queries current kernel+user time, working set and pagefile usage with Win32 APIs; no per-sample CIM query. Windows console hosts are excluded from RSS/CPU sums and processCount; one core = 100%.',
    };
  }
  if (process.platform === 'linux') {
    return {
      method: '/proc/<pid>/stat + /proc/<pid>/schedstat + /proc/<pid>/status',
      cpuTimeSource: 'schedstat runtime ns (fallback: utime+stime at assumed 100 Hz)',
      rssSource: 'VmRSS kB converted to bytes',
      excludedProcessNames: [],
      notes: 'Sampler runs in the parent process and is excluded from the measured tree. One core = 100%.',
    };
  }
  if (process.platform === 'darwin') {
    return {
      method: '/bin/ps -axo pid=,ppid=,rss=,time=,command=',
      cpuTimeSource: 'ps cumulative CPU time (rounded by ps)',
      rssSource: 'ps RSS KiB converted to bytes',
      excludedProcessNames: [],
      notes: 'Sampler is a sibling process and excluded from the measured tree. One core = 100%.',
    };
  }
  return {
    method: 'unsupported',
    cpuTimeSource: null,
    rssSource: null,
    excludedProcessNames: [],
    notes: `Unsupported platform: ${process.platform}`,
  };
}

async function terminateProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && Number.isInteger(child.pid)) {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const taskkill = path.join(systemRoot, 'System32', 'taskkill.exe');
    await runCapture(taskkill, ['/PID', String(child.pid), '/T', '/F'], { timeoutMs: 5000 });
  }
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
  await waitForChildClose(child, 3000);
}

function waitForChildClose(child, timeoutMs) {
  return new Promise(resolve => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child?.exitCode ?? null, signal: child?.signalCode ?? null, timedOut: false });
      return;
    }
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('close', onClose);
      resolve(result);
    };
    const onClose = (code, signal) => finish({ code, signal, timedOut: false });
    const timer = setTimeout(() => finish({
      code: child.exitCode,
      signal: child.signalCode,
      timedOut: true,
    }), timeoutMs);
    child.once('close', onClose);
  });
}

async function shutdownHub(child, timeoutMs) {
  if (!child) return { requested: false, cleanExit: false, alreadyExited: false, exitCode: null, signal: null, timedOut: false, shutdownMs: null };
  const startedAt = performance.now();
  if (child.exitCode !== null || child.signalCode !== null) {
    return {
      requested: true,
      cleanExit: child.exitCode === 0,
      alreadyExited: true,
      exitCode: child.exitCode,
      signal: child.signalCode,
      timedOut: false,
      shutdownMs: round(performance.now() - startedAt),
    };
  }
  const closePromise = waitForChildClose(child, timeoutMs);
  try { child.stdin.end(); } catch { /* ignore */ }
  let result = await closePromise;
  if (result.timedOut) {
    await terminateProcessTree(child);
    result = await waitForChildClose(child, 1000);
  }
  return {
    requested: true,
    cleanExit: !result.timedOut && result.code === 0,
    alreadyExited: false,
    exitCode: result.code ?? child.exitCode,
    signal: result.signal ?? child.signalCode,
    timedOut: Boolean(result.timedOut),
    shutdownMs: round(performance.now() - startedAt),
  };
}

function isolatedChildEnv({ stateDir, tmpDir }) {
  const env = {
    ...process.env,
    AAP_DATA_DIR: stateDir,
    AAP_STATE_DB: path.join(stateDir, 'state', 'aap.db'),
    AAP_UPDATE_HOME: path.join(stateDir, 'updates'),
    AAP_UPDATE_STATE_FILE: path.join(stateDir, 'updates', 'state.json'),
    AAP_BROWSER_TASK_CONFIG: path.join(stateDir, 'mcp', 'browser_task', 'local.json'),
    AAP_COMPUTER_USE_CONFIG: path.join(stateDir, 'mcp', 'computer_use', 'local.json'),
    TEMP: tmpDir,
    TMP: tmpDir,
    TMPDIR: tmpDir,
  };
  // Do not let a parent release override mask the checked-out repository version.
  delete env.AAP_RELEASE;
  delete env.AAP_RELEASE_SHA;
  return env;
}

async function prepareIsolation(tempRoot, label) {
  const root = path.join(tempRoot, label);
  const stateDir = path.join(root, 'state');
  const tmpDir = path.join(root, 'tmp');
  await mkdir(stateDir, { recursive: true });
  await mkdir(tmpDir, { recursive: true });
  return {
    label,
    root,
    stateDir,
    tmpDir,
    env: isolatedChildEnv({ stateDir, tmpDir }),
  };
}

function hubCommandLineError(stderr, fallback) {
  const text = String(stderr || '').trim();
  if (!text) return fallback;
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return `${fallback}: ${lines.slice(-3).join(' | ').slice(0, 1200)}`;
}

async function startHubAndHandshake({ hubPath, repoRoot, env, token, startupTimeoutMs }) {
  const startedAt = performance.now();
  let child;
  let rl;
  let stderr = '';
  try {
    child = spawn(process.execPath, [hubPath, `--okr-perf-run=${token}`], {
      cwd: repoRoot,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.on('error', () => { /* captured by request/exit handlers */ });
    child.stdin.on('error', () => { /* avoid EPIPE crash after early exit */ });
    child.stderr.on('data', chunk => {
      if (stderr.length < 8192) stderr += chunk.toString('utf8');
    });
    rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    rl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let message;
      try {
        message = JSON.parse(trimmed);
      } catch (error) {
        for (const waiter of pending.values()) {
          waiter.reject(new Error(`invalid JSON from hub stdout: ${trimmed.slice(0, 200)}`));
        }
        pending.clear();
        return;
      }
      if (message?.id !== undefined && pending.has(message.id)) {
        const waiter = pending.get(message.id);
        if (message.error) {
          waiter.reject(new Error(`JSON-RPC error ${message.error.code ?? 'unknown'}: ${message.error.message ?? 'unknown'}`));
        } else {
          waiter.resolve(message);
        }
      }
    });

    const request = (id, method, params, timeoutMs) => new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pending.delete(id);
        child.off('exit', onExit);
        child.off('error', onError);
        fn(value);
      };
      const onExit = (code, signal) => finish(reject, new Error(hubCommandLineError(
        stderr,
        `hub exited before ${method} reply (code=${code}, signal=${signal})`,
      )));
      const onError = error => finish(reject, error);
      const timer = setTimeout(() => {
        const error = new Error(`timeout waiting for ${method} after ${timeoutMs}ms`);
        error.code = 'AAP_PERF_TIMEOUT';
        finish(reject, error);
      }, Math.max(1, timeoutMs));
      pending.set(id, {
        resolve: value => finish(resolve, value),
        reject: error => finish(reject, error),
      });
      child.once('exit', onExit);
      child.once('error', onError);
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (error) {
        finish(reject, error);
      }
    });

    const initReply = await request(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'aap-okr-perf-baseline', version: SCRIPT_VERSION },
    }, startupTimeoutMs);
    const initializeMs = round(performance.now() - startedAt);
    if (initReply?.result?.serverInfo?.name !== HUB_SERVER_NAME) {
      throw new Error(`unexpected initialize serverInfo: ${JSON.stringify(initReply?.result?.serverInfo ?? null)}`);
    }
    const protocolVersion = initReply.result.protocolVersion ?? null;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    const remainingMs = startupTimeoutMs - (performance.now() - startedAt);
    if (remainingMs <= 0) {
      const error = new Error(`timeout before tools/list after ${startupTimeoutMs}ms`);
      error.code = 'AAP_PERF_TIMEOUT';
      throw error;
    }
    const toolsReply = await request(2, 'tools/list', {}, remainingMs);
    const coldStartMs = round(performance.now() - startedAt);
    const tools = toolsReply?.result?.tools;
    if (!Array.isArray(tools) || tools.length === 0) {
      throw new Error('tools/list returned no tools');
    }
    rl.close();
    child.stdout.resume();
    return {
      ok: true,
      child,
      startedAt,
      initializeMs,
      coldStartMs,
      toolsCount: tools.length,
      protocolVersion,
      error: null,
      timedOut: false,
      stderr: stderr.trim() || null,
    };
  } catch (error) {
    const elapsedMs = round(performance.now() - startedAt);
    if (rl) rl.close();
    if (child) await terminateProcessTree(child);
    return {
      ok: false,
      child: null,
      startedAt,
      initializeMs: null,
      coldStartMs: null,
      toolsCount: null,
      protocolVersion: null,
      error: String(error?.message || error),
      timedOut: error?.code === 'AAP_PERF_TIMEOUT' || /timeout/i.test(String(error?.message || error)),
      elapsedMs,
      exitCode: child?.exitCode ?? null,
      signal: child?.signalCode ?? null,
      stderr: stderr.trim() || null,
    };
  }
}

export function buildWindowsSamplerScript() {
  return `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$nativeSource = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class AapOkrWin32Sampler
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PROCESSENTRY32W
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FILETIME
    {
        public uint dwLowDateTime;
        public uint dwHighDateTime;
        public ulong Value { get { return ((ulong)dwHighDateTime << 32) | dwLowDateTime; } }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_MEMORY_COUNTERS
    {
        public uint cb;
        public uint PageFaultCount;
        public UIntPtr PeakWorkingSetSize;
        public UIntPtr WorkingSetSize;
        public UIntPtr QuotaPeakPagedPoolUsage;
        public UIntPtr QuotaPagedPoolUsage;
        public UIntPtr QuotaPeakNonPagedPoolUsage;
        public UIntPtr QuotaNonPagedPoolUsage;
        public UIntPtr PagefileUsage;
        public UIntPtr PeakPagefileUsage;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MEMORYSTATUSEX
    {
        public uint dwLength;
        public uint dwMemoryLoad;
        public ulong ullTotalPhys;
        public ulong ullAvailPhys;
        public ulong ullTotalPageFile;
        public ulong ullAvailPageFile;
        public ulong ullTotalVirtual;
        public ulong ullAvailVirtual;
        public ulong ullAvailExtendedVirtual;
    }

    private const uint TH32CS_SNAPPROCESS = 0x00000002;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint PROCESS_VM_READ = 0x0010;
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeProcessHandle OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(SafeProcessHandle hProcess, out FILETIME creation, out FILETIME exit, out FILETIME kernel, out FILETIME user);

    [DllImport("psapi.dll", SetLastError = true)]
    private static extern bool GetProcessMemoryInfo(SafeProcessHandle hProcess, out PROCESS_MEMORY_COUNTERS counters, uint cb);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GlobalMemoryStatusEx(out MEMORYSTATUSEX lpBuffer);

    public sealed class PidSnapshot
    {
        public bool ok;
        public string error;
        public string errorType;
        public string errorCode;
        public long rssBytes;
        public long commitBytes;
        public long vmmemWslRssBytes;
        public long physicalFreeBytes;
        public long commitFreeBytes;
        public double cpuTimeMs;
        public int processCount;
        public int[] pids;
        public int[] treePids;
        public int excludedProcessCount;
        public int unavailableProcessCount;
    }

    private sealed class ProcRow
    {
        public int pid;
        public int ppid;
        public string name;
    }

    public static PidSnapshot Snapshot(int rootPid)
    {
        var result = new PidSnapshot();
        try
        {
            var all = ReadProcessTable();
            var byPid = new Dictionary<int, ProcRow>();
            foreach (var row in all) byPid[row.pid] = row;
            MEMORYSTATUSEX sysMem = new MEMORYSTATUSEX();
            sysMem.dwLength = (uint)Marshal.SizeOf(typeof(MEMORYSTATUSEX));
            if (GlobalMemoryStatusEx(out sysMem))
            {
                result.physicalFreeBytes = (long)sysMem.ullAvailPhys;
                result.commitFreeBytes = (long)sysMem.ullAvailPageFile;
            }
            foreach (var row in all)
            {
                if (!string.Equals(row.name, "vmmemWSL", StringComparison.OrdinalIgnoreCase) &&
                    !string.Equals(row.name, "vmmem", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                SafeProcessHandle vmHandle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, false, (uint)row.pid);
                if (vmHandle == null || vmHandle.IsInvalid)
                {
                    if (vmHandle != null) vmHandle.Dispose();
                    continue;
                }
                PROCESS_MEMORY_COUNTERS vmMem;
                vmMem.cb = (uint)Marshal.SizeOf(typeof(PROCESS_MEMORY_COUNTERS));
                if (GetProcessMemoryInfo(vmHandle, out vmMem, vmMem.cb))
                {
                    result.vmmemWslRssBytes += (long)vmMem.WorkingSetSize.ToUInt64();
                }
                vmHandle.Dispose();
            }
            var rootExists = byPid.ContainsKey(rootPid);
            if (!rootExists)
            {
                result.ok = false;
                result.error = "root process exited before snapshot pid=" + rootPid;
                result.errorType = "RootProcessExited";
                result.errorCode = "ROOT_PROCESS_EXITED";
                return result;
            }
            var set = new HashSet<int>();
            set.Add(rootPid);
            bool changed = true;
            while (changed)
            {
                changed = false;
                foreach (var row in all)
                {
                    if (set.Contains(row.ppid) && set.Add(row.pid)) changed = true;
                }
            }
            var tree = new List<int>(set);
            tree.Sort();
            var pids = new List<int>();
            long rss = 0;
            long commit = 0;
            double cpu = 0;
            int excluded = 0;
            int unavailable = 0;
            foreach (var pid in tree)
            {
                ProcRow row;
                if (!byPid.TryGetValue(pid, out row)) continue;
                if (string.Equals(row.name, "conhost.exe", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(row.name, "OpenConsole.exe", StringComparison.OrdinalIgnoreCase))
                {
                    excluded++;
                    continue;
                }
                SafeProcessHandle handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, false, (uint)pid);
                if (handle == null || handle.IsInvalid)
                {
                    if (pid == rootPid && rootExists)
                    {
                        int err = Marshal.GetLastWin32Error();
                        if (handle != null) handle.Dispose();
                        if (err == 87 || !RootPidPresent(rootPid))
                        {
                            return RootExited(result, rootPid);
                        }
                        result.ok = false;
                        result.error = "OpenProcess failed for root pid=" + pid + " win32Error=" + err;
                        result.errorType = "Win32SamplerError";
                        result.errorCode = "ROOT_PROCESS_OPEN_FAILED";
                        return result;
                    }
                    if (handle != null) handle.Dispose();
                    unavailable++;
                    continue;
                }
                FILETIME creation, exit, kernel, user;
                bool timesOk = GetProcessTimes(handle, out creation, out exit, out kernel, out user);
                if (!timesOk)
                {
                    int err = Marshal.GetLastWin32Error();
                    if (pid == rootPid && rootExists)
                    {
                        handle.Dispose();
                        if (err == 87 || !RootPidPresent(rootPid))
                        {
                            return RootExited(result, rootPid);
                        }
                        result.ok = false;
                        result.error = "GetProcessTimes failed for root pid=" + pid + " win32Error=" + err;
                        result.errorType = "Win32SamplerError";
                        result.errorCode = "ROOT_PROCESS_TIMES_FAILED";
                        return result;
                    }
                    handle.Dispose();
                    unavailable++;
                    continue;
                }
                PROCESS_MEMORY_COUNTERS mem;
                mem.cb = (uint)Marshal.SizeOf(typeof(PROCESS_MEMORY_COUNTERS));
                ulong workingSet = 0;
                ulong pagefile = 0;
                if (GetProcessMemoryInfo(handle, out mem, mem.cb))
                {
                    workingSet = mem.WorkingSetSize.ToUInt64();
                    pagefile = mem.PagefileUsage.ToUInt64();
                }
                else
                {
                    int err = Marshal.GetLastWin32Error();
                    if (pid == rootPid && rootExists)
                    {
                        handle.Dispose();
                        if (!RootPidPresent(rootPid))
                        {
                            return RootExited(result, rootPid);
                        }
                        result.ok = false;
                        result.error = "GetProcessMemoryInfo failed for root pid=" + pid + " win32Error=" + err;
                        result.errorType = "Win32SamplerError";
                        result.errorCode = "ROOT_PROCESS_MEMORY_FAILED";
                        return result;
                    }
                    unavailable++;
                }
                handle.Dispose();
                rss += (long)workingSet;
                commit += (long)pagefile;
                cpu += kernel.Value / 10000.0 + user.Value / 10000.0;
                pids.Add(pid);
            }
            result.ok = true;
            result.rssBytes = rss;
            result.commitBytes = commit;
            result.cpuTimeMs = cpu;
            result.processCount = pids.Count;
            result.pids = pids.ToArray();
            result.treePids = tree.ToArray();
            result.excludedProcessCount = excluded;
            result.unavailableProcessCount = unavailable;
            return result;
        }
        catch (Exception ex)
        {
            result.ok = false;
            result.error = ex.Message ?? ex.GetType().FullName;
            result.errorType = ex.GetType().FullName;
            result.errorCode = ex is OutOfMemoryException ? "OUT_OF_MEMORY" : "SAMPLER_SNAPSHOT_ERROR";
            return result;
        }
    }

    private static PidSnapshot RootExited(PidSnapshot result, int rootPid)
    {
        result.ok = false;
        result.error = "root process exited before snapshot pid=" + rootPid;
        result.errorType = "RootProcessExited";
        result.errorCode = "ROOT_PROCESS_EXITED";
        return result;
    }

    private static bool RootPidPresent(int rootPid)
    {
        try
        {
            foreach (var row in ReadProcessTable())
            {
                if (row.pid == rootPid) return true;
            }
        }
        catch
        {
            // If the process table cannot be reread, keep the original Win32
            // failure rather than misclassifying it as a clean root exit.
            return true;
        }
        return false;
    }

    private static List<ProcRow> ReadProcessTable()
    {
        var rows = new List<ProcRow>();
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == INVALID_HANDLE_VALUE) throw new InvalidOperationException("CreateToolhelp32Snapshot failed: " + Marshal.GetLastWin32Error());
        try
        {
            var entry = new PROCESSENTRY32W();
            entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
            if (!Process32FirstW(snap, ref entry))
            {
                int err = Marshal.GetLastWin32Error();
                if (err == 18) return rows;
                throw new InvalidOperationException("Process32FirstW failed: " + err);
            }
            do
            {
                var row = new ProcRow();
                row.pid = (int)entry.th32ProcessID;
                row.ppid = (int)entry.th32ParentProcessID;
                row.name = entry.szExeFile ?? "";
                rows.Add(row);
            } while (Process32NextW(snap, ref entry));
        }
        finally
        {
            CloseHandle(snap);
        }
        return rows;
    }

    private sealed class SafeProcessHandle : SafeHandleZeroOrMinusOneIsInvalid
    {
        public SafeProcessHandle() : base(true) { }
        public SafeProcessHandle(IntPtr handle, bool ownsHandle) : base(ownsHandle) { SetHandle(handle); }
        protected override bool ReleaseHandle() { return CloseHandle(handle); }
    }
}
'@
try {
  Add-Type -TypeDefinition $nativeSource -Language CSharp
} catch {
  $script:SamplerInitError = [ordered]@{ message = [string]$_.Exception.Message; type = [string]$_.Exception.GetType().FullName }
}
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line -eq 'quit') { break }
  $req = $null
  try {
    $req = $line | ConvertFrom-Json
    if ($req.op -eq 'snapshot') {
      if ($script:SamplerInitError) {
        $resp = [ordered]@{ ok = $false; error = $script:SamplerInitError.message; errorType = $script:SamplerInitError.type; errorCode = 'SAMPLER_INIT_ERROR' }
      } else {
        $snap = [AapOkrWin32Sampler]::Snapshot([int]$req.rootPid)
        if ($snap.ok) {
          $resp = [ordered]@{ ok = $true; rssBytes = [int64]$snap.rssBytes; commitBytes = [int64]$snap.commitBytes; vmmemWslRssBytes = [int64]$snap.vmmemWslRssBytes; physicalFreeBytes = [int64]$snap.physicalFreeBytes; commitFreeBytes = [int64]$snap.commitFreeBytes; cpuTimeMs = [double]$snap.cpuTimeMs; processCount = [int]$snap.processCount; pids = @($snap.pids); treePids = @($snap.treePids); excludedProcessCount = [int]$snap.excludedProcessCount; unavailableProcessCount = [int]$snap.unavailableProcessCount }
        } else {
          $snapErrorType = if ($snap.errorType) { [string]$snap.errorType } else { 'Win32SamplerError' }
          $snapErrorCode = if ($snap.errorCode) { [string]$snap.errorCode } else { 'SAMPLER_SNAPSHOT_ERROR' }
          $resp = [ordered]@{ ok = $false; error = [string]$snap.error; errorType = $snapErrorType; errorCode = $snapErrorCode }
        }
      }
    } elseif ($req.op -eq 'findToken') {
      $all = @(Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine)
      $token = [string]$req.token
      $matches = New-Object 'System.Collections.Generic.List[object]'
      foreach ($p in $all) {
        if ($p.CommandLine -and ([string]$p.CommandLine).Contains($token)) {
          $matches.Add([ordered]@{ pid = [int]$p.ProcessId; name = [string]$p.Name; commandLine = [string]$p.CommandLine })
        }
      }
      $resp = [ordered]@{ ok = $true; processes = @($matches.ToArray()) }
    } else {
      $resp = [ordered]@{ ok = $false; error = 'unknown op' }
    }
  } catch {
    $exception = $_.Exception
    $exceptionType = [string]$exception.GetType().FullName
    $errorCode = if ($exceptionType -eq 'System.OutOfMemoryException' -or $exception.InnerException -is [System.OutOfMemoryException]) { 'OUT_OF_MEMORY' } else { 'SAMPLER_ERROR' }
    $resp = [ordered]@{ ok = $false; error = [string]$exception.Message; errorType = $exceptionType; errorCode = $errorCode }
  }
  if ($null -ne $req -and $req.rpcId) { $resp['rpcId'] = [string]$req.rpcId }
  [Console]::Out.WriteLine(($resp | ConvertTo-Json -Depth 6 -Compress))
  [Console]::Out.Flush()
}
`;
}

function samplerError(message, code, response = null) {
  const error = new Error(message);
  error.code = code;
  if (response?.errorCode) error.samplerErrorCode = String(response.errorCode);
  if (response?.errorType) error.samplerErrorType = String(response.errorType);
  return error;
}

function requireNonNegativeFinite(value, field, response) {
  const numeric = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
  if (!Number.isFinite(numeric) || numeric < 0) {
    throw samplerError(
      `sampler response invalid: ${field} must be a finite non-negative number (got ${JSON.stringify(value)})`,
      'SAMPLER_INVALID_RESPONSE',
      response,
    );
  }
  return numeric;
}

export function parseSnapshotResponse(response) {
  if (!response || typeof response !== 'object') {
    throw samplerError('sampler response invalid: not an object', 'SAMPLER_INVALID_RESPONSE');
  }
  if (!response.ok) {
    const message = response.error ? String(response.error) : 'sampler snapshot failed';
    const suffix = response.errorCode ? ` [${response.errorCode}]` : '';
    throw samplerError(`${message}${suffix}`, 'SAMPLER_SNAPSHOT_ERROR', response);
  }
  const rssBytes = requireNonNegativeFinite(response.rssBytes, 'rssBytes', response);
  const cpuTimeMs = requireNonNegativeFinite(response.cpuTimeMs, 'cpuTimeMs', response);
  const processCount = requireNonNegativeFinite(response.processCount, 'processCount', response);
  if (!Number.isInteger(processCount)) {
    throw samplerError(`sampler response invalid: processCount must be an integer (got ${JSON.stringify(response.processCount)})`, 'SAMPLER_INVALID_RESPONSE', response);
  }
  const validatePids = (value, field, fallback = null) => {
    const candidate = value === undefined && fallback !== null ? fallback : value;
    const invalid = pid => {
      if (typeof pid === 'number') return !Number.isSafeInteger(pid) || pid < 0;
      if (typeof pid === 'string' && /^\d+$/.test(pid.trim())) {
        const numeric = Number(pid.trim());
        return !Number.isSafeInteger(numeric) || numeric < 0;
      }
      return true;
    };
    if (!Array.isArray(candidate) || candidate.some(invalid)) {
      throw samplerError(`sampler response invalid: ${field} must be an array of non-negative integer PIDs`, 'SAMPLER_INVALID_RESPONSE', response);
    }
    return candidate.map(pid => Number(pid));
  };
  const pids = validatePids(response.pids, 'pids');
  const treePids = validatePids(response.treePids, 'treePids', pids);
  const excludedProcessCount = requireNonNegativeFinite(response.excludedProcessCount ?? 0, 'excludedProcessCount', response);
  const unavailableProcessCount = requireNonNegativeFinite(response.unavailableProcessCount ?? 0, 'unavailableProcessCount', response);
  const optionalBytes = field => response[field] == null ? null : requireNonNegativeFinite(response[field], field, response);
  return {
    rssBytes,
    cpuTimeMs,
    commitBytes: optionalBytes('commitBytes'),
    vmmemWslRssBytes: optionalBytes('vmmemWslRssBytes'),
    physicalFreeBytes: optionalBytes('physicalFreeBytes'),
    commitFreeBytes: optionalBytes('commitFreeBytes'),
    processCount,
    pids,
    treePids,
    excludedProcessCount,
    unavailableProcessCount,
  };
}

export function decodePowerShellStderr(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8');
  let text;
  try {
    // Windows PowerShell 5.1 writes localized stderr in the console code page,
    // while PowerShell 7 usually writes UTF-8. A strict UTF-8 probe keeps
    // both readable instead of turning GBK bytes into U+FFFD.
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    try {
      text = new TextDecoder('gbk').decode(buffer);
    } catch {
      text = buffer.toString('utf8');
    }
  }
  const clixml = /<Objs\b[\s\S]*<\/Objs>/i.exec(text);
  if (clixml) {
    const decodeXml = value => value
      .replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
    const errorTexts = [...clixml[0].matchAll(/<S\b[^>]*S="Error"[^>]*>([\s\S]*?)<\/S>/gi)]
      .map(match => decodeXml(match[1]));
    text = errorTexts.length ? errorTexts.join('') : clixml[0].replace(/<[^>]+>/g, ' ');
  }
  return text.replace(/\r\n/g, '\n').trim();
}

export class LineRpcSampler {
  constructor(child, platform, { cleanupDir = null } = {}) {
    this.child = child;
    this.platform = platform;
    this.pending = null;
    this.closed = false;
    this.stderrChunks = [];
    this.stderrBytes = 0;
    this.cleanupDir = cleanupDir;
    this.rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl.on('line', line => {
      if (!this.pending) return;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        const waiter = this.pending;
        this.pending = null;
        clearTimeout(waiter.timer);
        waiter.reject(samplerError(`invalid sampler output: ${line.slice(0, 200)}`, 'SAMPLER_INVALID_OUTPUT'));
        return;
      }
      // Replies carry the request's rpcId. A late reply from a timed-out
      // request is ignored instead of being attributed to the next request.
      if (this.pending.rpcId !== null && parsed?.rpcId !== this.pending.rpcId) return;
      const waiter = this.pending;
      this.pending = null;
      clearTimeout(waiter.timer);
      waiter.resolve(parsed);
    });
    child.stderr.on('data', chunk => {
      if (this.stderrBytes >= 16384) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const take = buffer.subarray(0, Math.min(buffer.length, 16384 - this.stderrBytes));
      this.stderrChunks.push(take);
      this.stderrBytes += take.length;
    });
    child.on('error', error => {
      this.closed = true;
      this.failPending(samplerError(`sampler process error: ${String(error?.message || error)}`, 'SAMPLER_PROCESS_ERROR'));
    });
    child.on('exit', (code, signal) => {
      this.closed = true;
      const stderr = this.stderrText();
      const error = samplerError(
        `sampler exited (code=${code}, signal=${signal})${stderr ? `: ${stderr.slice(0, 500)}` : ''}`,
        'SAMPLER_EXITED',
      );
      error.samplerErrorType = 'ProcessExited';
      this.failPending(error);
    });
  }

  stderrText() {
    if (!this.stderrChunks.length) return '';
    return decodePowerShellStderr(Buffer.concat(this.stderrChunks));
  }

  failPending(error) {
    if (!this.pending) return;
    const waiter = this.pending;
    this.pending = null;
    clearTimeout(waiter.timer);
    waiter.reject(error);
  }

  request(payload, timeoutMs = 15000, { rpcId = null } = {}) {
    if (this.closed) {
      const stderr = this.stderrText();
      return Promise.reject(samplerError(
        `sampler is closed${stderr ? `: ${stderr.slice(0, 500)}` : ''}`,
        'SAMPLER_CLOSED',
      ));
    }
    if (this.pending) return Promise.reject(samplerError('sampler request already pending', 'SAMPLER_BUSY'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.timer === timer) {
          this.pending = null;
        }
        reject(samplerError(`sampler timeout after ${timeoutMs}ms`, 'AAP_PERF_TIMEOUT'));
      }, timeoutMs);
      this.pending = { resolve, reject, timer, rpcId };
      try {
        const wirePayload = rpcId === null ? payload : { ...payload, rpcId };
        this.child.stdin.write(`${JSON.stringify(wirePayload)}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending = null;
        reject(error);
      }
    });
  }

  async snapshot(rootPid) {
    const response = await this.request({ op: 'snapshot', rootPid }, 15000, { rpcId: randomBytes(8).toString('hex') });
    return parseSnapshotResponse(response);
  }

  async findToken(token) {
    const response = await this.request({ op: 'findToken', token }, 15000, { rpcId: randomBytes(8).toString('hex') });
    if (!response?.ok) {
      throw samplerError(response?.error || 'sampler token scan failed', 'SAMPLER_TOKEN_SCAN_FAILED', response);
    }
    return Array.isArray(response.processes) ? response.processes : [];
  }

  async close() {
    try {
      if (!this.closed) {
        try { this.child.stdin.write('quit\n'); } catch { /* ignore */ }
        try { this.child.stdin.end(); } catch { /* ignore */ }
        const result = await waitForChildClose(this.child, 1000);
        if (result.timedOut) await terminateProcessTree(this.child);
        this.closed = true;
      }
      try { this.rl.close(); } catch { /* ignore */ }
      this.failPending(samplerError('sampler is closed', 'SAMPLER_CLOSED'));
    } catch (error) {
      const wrapped = samplerError(
        `sampler close failed: ${String(error?.message || error)}`,
        'SAMPLER_CLOSE_FAILED',
      );
      wrapped.samplerErrorType = error?.name || 'Error';
      throw wrapped;
    } finally {
      if (this.cleanupDir) {
        try { await rm(this.cleanupDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best effort */ }
      }
    }
  }
}

async function createWindowsSampler({ tempRoot = null } = {}) {
  const script = buildWindowsSamplerScript();
  let scriptDir;
  let ownsScriptDir = false;
  if (tempRoot) {
    await mkdir(tempRoot, { recursive: true });
    scriptDir = await mkdtemp(path.join(tempRoot, 'sampler-'));
  } else {
    const tempBase = os.tmpdir();
    if (isInside(REPO_ROOT, path.resolve(tempBase))) {
      throw new Error(`os.tmpdir() is inside the repository; refusing sampler script there: ${tempBase}`);
    }
    scriptDir = await mkdtemp(path.join(tempBase, 'aap-okr-sampler-'));
    ownsScriptDir = true;
  }
  const scriptPath = path.join(scriptDir, 'win32-sampler.ps1');
  // A BOM makes Windows PowerShell 5.1 read the UTF-8 script correctly.
  await writeFile(scriptPath, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(script, 'utf8')]), { flag: 'wx' });
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const candidates = [
    path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    'powershell.exe',
    'pwsh.exe',
  ];
  let lastError = null;
  for (const executable of candidates) {
    if (path.isAbsolute(executable) && !existsSync(executable)) continue;
    try {
      const child = spawn(executable, [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle', 'Hidden',
        '-File', scriptPath,
      ], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.on('error', () => { /* handled by spawn wait */ });
      child.stdin.on('error', () => { /* avoid EPIPE crash */ });
      await new Promise((resolve, reject) => {
        const onSpawn = () => { child.off('error', onError); resolve(); };
        const onError = error => { child.off('spawn', onSpawn); reject(error); };
        child.once('spawn', onSpawn);
        child.once('error', onError);
      });
      return new LineRpcSampler(child, 'win32', { cleanupDir: scriptDir });
    } catch (error) {
      lastError = error;
    }
  }
  if (ownsScriptDir) {
    try { await rm(scriptDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best effort */ }
  }
  throw new Error(`unable to start Windows process sampler: ${lastError?.message || lastError}`);
}

function parseLinuxProcStat(text) {
  const closeParen = text.lastIndexOf(')');
  if (closeParen < 0) return null;
  const rest = text.slice(closeParen + 2).trim().split(/\s+/);
  if (rest.length < 13) return null;
  return {
    state: rest[0],
    ppid: Number(rest[1]),
    utime: Number(rest[11]),
    stime: Number(rest[12]),
  };
}

function selectTreePids(processes, rootPid) {
  const set = new Set([Number(rootPid)]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const proc of processes) {
      if (set.has(proc.ppid) && !set.has(proc.pid)) {
        set.add(proc.pid);
        changed = true;
      }
    }
  }
  return set;
}

async function snapshotLinux(rootPid) {
  const entries = await readdir('/proc', { withFileTypes: true }).catch(() => []);
  const pids = entries.filter(entry => entry.isDirectory() && /^\d+$/.test(entry.name)).map(entry => Number(entry.name));
  const statResults = await Promise.all(pids.map(async pid => {
    try {
      const parsed = parseLinuxProcStat(await readFile(`/proc/${pid}/stat`, 'utf8'));
      return parsed ? { pid, ...parsed } : null;
    } catch {
      return null;
    }
  }));
  const processes = statResults.filter(Boolean);
  const tree = selectTreePids(processes, rootPid);
  const treePids = [...tree];
  const details = await Promise.all(treePids.map(async pid => {
    let rssBytes = 0;
    let cpuTimeMs = null;
    try {
      const status = await readFile(`/proc/${pid}/status`, 'utf8');
      const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
      if (match) rssBytes = Number(match[1]) * 1024;
    } catch { /* process may exit */ }
    try {
      const sched = await readFile(`/proc/${pid}/schedstat`, 'utf8');
      const runtimeNs = Number(sched.trim().split(/\s+/)[0]);
      if (Number.isFinite(runtimeNs)) cpuTimeMs = runtimeNs / 1e6;
    } catch { /* fallback below */ }
    if (cpuTimeMs === null) {
      const proc = processes.find(item => item.pid === pid);
      if (proc) cpuTimeMs = (proc.utime + proc.stime) * 10; // Linux USER_HZ assumption: 100 ticks/s
    }
    return { pid, rssBytes, cpuTimeMs: cpuTimeMs ?? 0 };
  }));
  return {
    rssBytes: details.reduce((sum, item) => sum + item.rssBytes, 0),
    cpuTimeMs: details.reduce((sum, item) => sum + item.cpuTimeMs, 0),
    commitBytes: null,
    vmmemWslRssBytes: null,
    physicalFreeBytes: null,
    commitFreeBytes: null,
    processCount: details.length,
    pids: details.map(item => item.pid),
    treePids: details.map(item => item.pid),
    excludedProcessCount: 0,
  };
}

async function findTokenLinux(token) {
  const entries = await readdir('/proc', { withFileTypes: true }).catch(() => []);
  const pids = entries.filter(entry => entry.isDirectory() && /^\d+$/.test(entry.name)).map(entry => Number(entry.name));
  const needle = Buffer.from(token);
  const matches = await Promise.all(pids.map(async pid => {
    try {
      const raw = await readFile(`/proc/${pid}/cmdline`);
      if (!raw.includes(needle)) return null;
      let name = '';
      try { name = (await readFile(`/proc/${pid}/comm`, 'utf8')).trim(); } catch { /* ignore */ }
      return { pid, name, commandLine: raw.toString('utf8').replace(/\0/g, ' ').trim() };
    } catch {
      return null;
    }
  }));
  return matches.filter(Boolean);
}

function parsePsTime(value) {
  let days = 0;
  let rest = value;
  if (rest.includes('-')) {
    const parts = rest.split('-', 2);
    days = Number(parts[0]) || 0;
    rest = parts[1];
  }
  const pieces = rest.split(':').map(Number);
  let seconds = 0;
  for (const piece of pieces) seconds = seconds * 60 + (Number.isFinite(piece) ? piece : 0);
  return (days * 86400 + seconds) * 1000;
}

async function readPsTable() {
  const result = await runCapture('/bin/ps', ['-axo', 'pid=,ppid=,rss=,time=,command='], { timeoutMs: 5000 });
  if (result.exitCode !== 0) throw new Error(`ps failed: ${result.error || result.stderr.trim()}`);
  return result.stdout.split(/\r?\n/).map(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) return null;
    return {
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rssBytes: Number(match[3]) * 1024,
      cpuTimeMs: parsePsTime(match[4]),
      commandLine: match[5] || '',
    };
  }).filter(Boolean);
}

async function snapshotDarwin(rootPid) {
  const processes = await readPsTable();
  const tree = selectTreePids(processes, rootPid);
  const details = processes.filter(proc => tree.has(proc.pid));
  return {
    rssBytes: details.reduce((sum, item) => sum + item.rssBytes, 0),
    cpuTimeMs: details.reduce((sum, item) => sum + item.cpuTimeMs, 0),
    commitBytes: null,
    vmmemWslRssBytes: null,
    physicalFreeBytes: null,
    commitFreeBytes: null,
    processCount: details.length,
    pids: details.map(item => item.pid),
    treePids: details.map(item => item.pid),
    excludedProcessCount: 0,
  };
}

async function findTokenDarwin(token) {
  const processes = await readPsTable();
  return processes
    .filter(proc => proc.commandLine.includes(token))
    .map(proc => ({ pid: proc.pid, name: null, commandLine: proc.commandLine }));
}

export async function createProcessSampler(options = {}) {
  if (process.platform === 'win32') return createWindowsSampler(options);
  if (process.platform === 'linux') {
    return {
      snapshot: snapshotLinux,
      findToken: findTokenLinux,
      close: async () => {},
    };
  }
  if (process.platform === 'darwin') {
    return {
      snapshot: snapshotDarwin,
      findToken: findTokenDarwin,
      close: async () => {},
    };
  }
  throw new Error(`unsupported platform for process sampling: ${process.platform}`);
}

async function runColdStarts({ config, repoRoot, tempRoot, rootToken }) {
  const samples = [];
  for (let run = 1; run <= config.runs; run += 1) {
    const label = `cold-${String(run).padStart(3, '0')}`;
    const isolation = await prepareIsolation(tempRoot, label);
    const session = await startHubAndHandshake({
      hubPath: config.hubPath,
      repoRoot,
      env: isolation.env,
      token: rootToken,
      startupTimeoutMs: config.startupTimeoutMs,
    });
    if (!session.ok) {
      samples.push({
        run,
        ok: false,
        coldStartMs: null,
        initializeMs: null,
        toolsCount: null,
        protocolVersion: null,
        elapsedMs: session.elapsedMs ?? round(performance.now() - session.startedAt),
        timedOut: session.timedOut,
        failureKind: session.timedOut ? 'startup-timeout' : 'handshake-failure',
        exitCode: session.exitCode ?? null,
        signal: session.signal ?? null,
        shutdownTimedOut: false,
        shutdownClean: null,
        error: session.error,
      });
      continue;
    }
    const shutdown = await shutdownHub(session.child, config.shutdownTimeoutMs);
    const shutdownClean = shutdown.cleanExit && !shutdown.alreadyExited;
    samples.push({
      run,
      ok: true,
      coldStartMs: session.coldStartMs,
      initializeMs: session.initializeMs,
      toolsCount: session.toolsCount,
      protocolVersion: session.protocolVersion,
      elapsedMs: session.coldStartMs,
      timedOut: false,
      failureKind: shutdownClean ? null : 'shutdown-failure',
      exitCode: shutdown.exitCode,
      signal: shutdown.signal,
      shutdownClean,
      shutdownTimedOut: shutdown.timedOut,
      shutdownMs: shutdown.shutdownMs,
      error: shutdownClean ? null : `shutdown failed (exitCode=${shutdown.exitCode}, signal=${shutdown.signal}, timedOut=${shutdown.timedOut}, alreadyExited=${shutdown.alreadyExited})`,
    });
  }
  const successful = samples.filter(sample => sample.ok);
  const failed = samples.filter(sample => !sample.ok);
  const shutdownFailures = successful.filter(sample => sample.shutdownClean === false).length;
  const shutdownTimeouts = successful.filter(sample => sample.shutdownTimedOut).length;
  const startupTimeouts = failed.filter(sample => sample.timedOut).length;
  const timeout = samples.filter(sample => sample.timedOut === true || sample.shutdownTimedOut === true).length;
  const cleanSuccesses = successful.filter(sample => sample.shutdownClean === true).length;
  const attemptFailures = config.runs - cleanSuccesses;
  const allAttemptsLatency = computeLatencyStats(samples.map(sample => sample.elapsedMs ?? sample.coldStartMs));
  const successfulOnlyLatency = computeLatencyStats(successful.map(sample => sample.coldStartMs));
  return {
    metric: 'spawn-to-tools/list-response-ms (includes initialize + notifications/initialized + tools/list)',
    denominator: config.runs,
    attempts: config.runs,
    success: cleanSuccesses,
    fail: attemptFailures,
    timeout,
    startupTimeouts,
    shutdownFailures,
    shutdownTimeouts,
    totalFailures: attemptFailures,
    runs: config.runs,
    handshakeSuccess: successful.length,
    handshakeFail: failed.length,
    succeeded: successful.length,
    failed: failed.length,
    percentileMethod: 'linear-interpolation-r7',
    percentileBasis: 'all attempts; successful handshakes use coldStartMs, failed or timed-out handshakes use elapsedMs until exit or timeout',
    percentileSampleCount: allAttemptsLatency.sampleCount,
    minMs: allAttemptsLatency.minMs,
    p50Ms: allAttemptsLatency.p50Ms,
    p95Ms: allAttemptsLatency.p95Ms,
    maxMs: allAttemptsLatency.maxMs,
    meanMs: allAttemptsLatency.meanMs,
    successBasis: 'handshake succeeded and graceful shutdown exited cleanly; handshake-only counts are retained as handshakeSuccess/succeeded',
    successfulOnly: {
      sampleCount: successfulOnlyLatency.sampleCount,
      minMs: successfulOnlyLatency.minMs,
      p50Ms: successfulOnlyLatency.p50Ms,
      p95Ms: successfulOnlyLatency.p95Ms,
      maxMs: successfulOnlyLatency.maxMs,
      meanMs: successfulOnlyLatency.meanMs,
    },
    warmupRuns: 0,
    cachePolicy: 'os-default-no-explicit-warmup',
    samples,
  };
}

function createIdleBase(config) {
  const skipped = config.idleSeconds === 0;
  return {
    sampled: false,
    skipped,
    attempts: skipped ? 0 : 1,
    success: 0,
    fail: 0,
    timeout: 0,
    completed: skipped ? null : false,
    earlyExit: false,
    exit: null,
    durationSeconds: config.idleSeconds,
    actualSamplingDurationMs: 0,
    sampleCount: 0,
    sampleIntervalMs: config.sampleIntervalMs,
    sampling: platformSamplingInfo(),
    rss: {
      sampleCount: 0,
      percentileSampleCount: 0,
      peakBytes: null,
      steadyBytes: null,
      steadyMethod: 'median-of-second-half-samples',
      minBytes: null,
      p50Bytes: null,
      p95Bytes: null,
      medianBytes: null,
      maxBytes: null,
      meanBytes: null,
      percentileMethod: 'linear-interpolation-r7',
      percentileBasis: 'all recorded in-window snapshots; snapshots taken after an observed hub exit are discarded',
    },
    cpu: {
      timeDeltaMs: null,
      elapsedMs: null,
      percentSingleCore: null,
      percentOfSystem: null,
      logicalCpuCount: null,
      definition: 'single-core = cpuTimeDelta / elapsed * 100; system = single-core / logicalCpuCount',
      note: null,
    },
    tree: {
      processCountMin: null,
      processCountMax: null,
      stableProcessCount: null,
      excludedProcessCountMin: null,
      excludedProcessCountMax: null,
    },
    samples: [],
    handshake: null,
    shutdown: null,
    residual: null,
    error: null,
    errorCode: null,
    errorType: null,
  };
}

export async function runIdle({
  config,
  repoRoot,
  tempRoot,
  rootToken,
  sampler,
  logicalCpuCount,
}) {
  const progressPath = config.progressPath ?? null;
  const progressIntervalMs = config.progressIntervalMs ?? 10000;
  if (config.idleSeconds === 0) {
    return {
      ...createIdleBase(config),
      reason: 'idle-seconds=0',
    };
  }
  const isolation = await prepareIsolation(tempRoot, 'idle');
  const session = await startHubAndHandshake({
    hubPath: config.hubPath,
    repoRoot,
    env: isolation.env,
    token: rootToken,
    startupTimeoutMs: config.startupTimeoutMs,
  });
  if (!session.ok) {
    const errorCode = session.timedOut ? 'HUB_HANDSHAKE_TIMEOUT' : 'HUB_HANDSHAKE_FAILED';
    const errorType = session.timedOut ? 'HubHandshakeTimeout' : 'HubHandshakeFailure';
    if (progressPath) {
      try {
        await writeAtomicJsonFile(progressPath, {
          schema: SCHEMA,
          schemaVersion: SCHEMA_VERSION,
          scriptVersion: SCRIPT_VERSION,
          partial: true,
          phase: 'idle-handshake-failed',
          updatedAt: new Date().toISOString(),
          error: session.error,
          errorCode,
          errorType,
        });
      } catch { /* progress is best-effort; the final result still reports the failure */ }
    }
    return {
      ...createIdleBase(config),
      attempts: 1,
      success: 0,
      fail: 1,
      timeout: session.timedOut ? 1 : 0,
      completed: false,
      earlyExit: false,
      exit: null,
      handshake: {
        ok: false,
        coldStartMs: null,
        initializeMs: null,
        toolsCount: null,
        protocolVersion: null,
        timedOut: session.timedOut,
        error: session.error,
      },
      error: session.error,
      errorCode,
      errorType,
    };
  }
  const samples = [];
  const startedAt = performance.now();
  const expectedDurationMs = config.idleSeconds * 1000;
  let loopError = null;
  let loopErrorCode = null;
  let loopErrorType = null;
  let idleTimeout = false;
  let exitInfo = null;
  const recordExit = (code, signal) => {
    if (exitInfo) return;
    exitInfo = {
      code: code ?? null,
      signal: signal ?? null,
      elapsedMs: round(performance.now() - startedAt),
    };
  };
  const onExit = (code, signal) => recordExit(code, signal);
  if (session.child.exitCode !== null || session.child.signalCode !== null) {
    recordExit(session.child.exitCode, session.child.signalCode);
  } else {
    session.child.once('exit', onExit);
  }
  let loopCompletedWindow = false;
  let lastProgressAt = 0;
  let progressWriteError = null;
  const writeIdleProgress = async (phase, extra = {}) => {
    if (!progressPath) return;
    const stats = values => computeByteStats(values.filter(value => value != null));
    const payload = {
      schema: SCHEMA,
      schemaVersion: SCHEMA_VERSION,
      scriptVersion: SCRIPT_VERSION,
      partial: true,
      phase,
      runMode: config.runMode ?? 'diagnostic',
      updatedAt: new Date().toISOString(),
      elapsedMs: round(performance.now() - startedAt),
      expectedDurationMs,
      sampleCount: samples.length,
      sampleIntervalMs: config.sampleIntervalMs,
      handshake: {
        ok: true,
        coldStartMs: session.coldStartMs,
        initializeMs: session.initializeMs,
        toolsCount: session.toolsCount,
      },
      rss: stats(samples.map(sample => sample.rssBytes)),
      commit: stats(samples.map(sample => sample.commitBytes)),
      vmmemWsl: stats(samples.map(sample => sample.vmmemWslRssBytes)),
      systemMemory: {
        physicalFreeBytes: stats(samples.map(sample => sample.physicalFreeBytes)),
        commitFreeBytes: stats(samples.map(sample => sample.commitFreeBytes)),
      },
      lastSample: samples.at(-1) ?? null,
      ...extra,
    };
    try {
      await writeAtomicJsonFile(progressPath, payload);
    } catch (error) {
      if (!progressWriteError) progressWriteError = String(error?.message || error);
    }
  };
  try {
    while (true) {
      if (exitInfo || session.child.exitCode !== null || session.child.signalCode !== null) {
        if (!exitInfo) recordExit(session.child.exitCode, session.child.signalCode);
        break;
      }
      const snapshotStartedAt = performance.now();
      const snapshot = await sampler.snapshot(session.child.pid);
      // Never record a post-exit snapshot as a healthy idle sample.
      if (exitInfo || session.child.exitCode !== null || session.child.signalCode !== null) {
        if (!exitInfo) recordExit(session.child.exitCode, session.child.signalCode);
        break;
      }
      const elapsedMs = performance.now() - startedAt;
      samples.push({
        elapsedMs: round(elapsedMs),
        rssBytes: snapshot.rssBytes,
        commitBytes: snapshot.commitBytes ?? null,
        vmmemWslRssBytes: snapshot.vmmemWslRssBytes ?? null,
        physicalFreeBytes: snapshot.physicalFreeBytes ?? null,
        commitFreeBytes: snapshot.commitFreeBytes ?? null,
        cpuTimeMs: round(snapshot.cpuTimeMs),
        processCount: snapshot.processCount,
        pids: snapshot.pids,
        treePids: snapshot.treePids ?? snapshot.pids,
        excludedProcessCount: snapshot.excludedProcessCount ?? 0,
        unavailableProcessCount: snapshot.unavailableProcessCount ?? 0,
      });
      if (progressPath) {
        const nowProgress = performance.now();
        if (nowProgress - lastProgressAt >= progressIntervalMs) {
          lastProgressAt = nowProgress;
          await writeIdleProgress('idle-sampling');
        }
      }
      if (elapsedMs >= expectedDurationMs) {
        loopCompletedWindow = true;
        break;
      }
      const waitMs = Math.min(
        config.sampleIntervalMs - (performance.now() - snapshotStartedAt),
        expectedDurationMs - elapsedMs,
      );
      if (waitMs > 0) {
        const wake = await waitForDelayOrExit(waitMs, session.child, () => Boolean(
          exitInfo || session.child.exitCode !== null || session.child.signalCode !== null,
        ));
        if (wake === 'exit') break;
      }
    }
  } catch (error) {
    loopError = String(error?.message || error);
    loopErrorCode = error?.samplerErrorCode || error?.code || 'IDLE_LOOP_ERROR';
    loopErrorType = error?.samplerErrorType || error?.name || 'Error';
    idleTimeout = error?.code === 'AAP_PERF_TIMEOUT' || /timeout/i.test(loopError);
    // If the hub exited while a snapshot was in flight, classify it as an
    // early exit rather than masking the hub failure with a sampler message.
    if ((loopErrorCode === 'ROOT_PROCESS_EXITED' || /root process exited/i.test(loopError))
      && (session.child.exitCode !== null || session.child.signalCode !== null)) {
      if (!exitInfo) recordExit(session.child.exitCode, session.child.signalCode);
      loopError = null;
      loopErrorCode = null;
      loopErrorType = null;
      idleTimeout = false;
    }
  }
  if (!exitInfo && (session.child.exitCode !== null || session.child.signalCode !== null)) {
    recordExit(session.child.exitCode, session.child.signalCode);
  }
  const exitedBeforeShutdown = exitInfo;
  session.child.off('exit', onExit);
  const shutdown = await shutdownHub(session.child, config.shutdownTimeoutMs);
  const shutdownClean = shutdown.cleanExit && !shutdown.alreadyExited;
  const earlyExit = Boolean(exitedBeforeShutdown && exitedBeforeShutdown.elapsedMs < expectedDurationMs);
  const rssValues = samples.map(sample => sample.rssBytes);
  const rssStats = computeByteStats(rssValues);
  const steadyStart = Math.floor(samples.length / 2);
  const steadyValues = samples.slice(steadyStart).map(sample => sample.rssBytes);
  const first = samples[0] ?? null;
  const last = samples[samples.length - 1] ?? null;
  const cpuComputation = computeIdleCpuStats(samples, logicalCpuCount);
  const processCounts = samples.map(sample => sample.processCount);
  const treeProcessCountMin = processCounts.length ? Math.min(...processCounts) : null;
  const treeProcessCountMax = processCounts.length ? Math.max(...processCounts) : null;
  const excludedProcessCounts = samples.map(sample => sample.excludedProcessCount);
  const excludedProcessCountMin = excludedProcessCounts.length ? Math.min(...excludedProcessCounts) : null;
  const excludedProcessCountMax = excludedProcessCounts.length ? Math.max(...excludedProcessCounts) : null;
  const metricStats = values => computeByteStats(values.filter(value => value != null));
  let error = null;
  let errorCode = null;
  let errorType = null;
  if (loopError) {
    error = `idle sampling loop failed: ${loopError}`;
    errorCode = loopErrorCode;
    errorType = loopErrorType;
  } else if (earlyExit) {
    error = `idle hub exited early before idle window completed (code=${exitedBeforeShutdown.code}, signal=${exitedBeforeShutdown.signal}, elapsedMs=${exitedBeforeShutdown.elapsedMs}, expectedDurationMs=${expectedDurationMs})`;
    errorCode = 'IDLE_EARLY_EXIT';
    errorType = 'IdleEarlyExit';
  } else if (!loopCompletedWindow || last?.elapsedMs < expectedDurationMs) {
    error = `idle sampling window incomplete (actualMs=${last?.elapsedMs ?? 0}, expectedMs=${expectedDurationMs})`;
    errorCode = 'IDLE_WINDOW_INCOMPLETE';
    errorType = 'IdleWindowIncomplete';
  } else if (!shutdownClean) {
    error = `idle hub shutdown failed (exitCode=${shutdown.exitCode}, signal=${shutdown.signal}, timedOut=${shutdown.timedOut}, alreadyExited=${shutdown.alreadyExited})`;
    errorCode = 'IDLE_SHUTDOWN_FAILED';
    errorType = 'IdleShutdownFailure';
  } else if (samples.length === 0) {
    error = 'idle sampling produced no in-window samples';
    errorCode = 'IDLE_NO_SAMPLES';
    errorType = 'IdleNoSamples';
  }
  const completed = Boolean(!error && loopCompletedWindow && samples.length > 0 && !earlyExit && shutdownClean);
  const idleResult = {
    sampled: samples.length > 0,
    skipped: false,
    attempts: 1,
    success: completed ? 1 : 0,
    fail: completed ? 0 : 1,
    timeout: idleTimeout || shutdown.timedOut ? 1 : 0,
    completed,
    earlyExit,
    exit: exitedBeforeShutdown
      ? {
          early: earlyExit,
          code: exitedBeforeShutdown.code,
          signal: exitedBeforeShutdown.signal,
          elapsedMs: exitedBeforeShutdown.elapsedMs,
          expectedDurationMs,
        }
      : null,
    durationSeconds: config.idleSeconds,
    actualSamplingDurationMs: round(last?.elapsedMs ?? 0),
    sampleCount: samples.length,
    sampleIntervalMs: config.sampleIntervalMs,
    sampling: platformSamplingInfo(),
    handshake: {
      ok: true,
      coldStartMs: session.coldStartMs,
      initializeMs: session.initializeMs,
      toolsCount: session.toolsCount,
      protocolVersion: session.protocolVersion,
      timedOut: false,
      error: null,
    },
    rss: {
      sampleCount: rssStats.sampleCount,
      percentileSampleCount: rssStats.sampleCount,
      peakBytes: rssStats.maxBytes,
      steadyBytes: round(median(steadyValues), 0),
      steadyMethod: 'median-of-second-half-samples',
      minBytes: rssStats.minBytes,
      p50Bytes: rssStats.p50Bytes,
      p95Bytes: rssStats.p95Bytes,
      medianBytes: round(median(rssValues), 0),
      maxBytes: rssStats.maxBytes,
      meanBytes: rssStats.meanBytes,
      percentileMethod: 'linear-interpolation-r7',
      percentileBasis: 'all recorded in-window snapshots; snapshots taken after an observed hub exit are discarded',
    },
    commit: metricStats(samples.map(sample => sample.commitBytes)),
    vmmemWsl: metricStats(samples.map(sample => sample.vmmemWslRssBytes)),
    systemMemory: {
      physicalFreeBytes: metricStats(samples.map(sample => sample.physicalFreeBytes)),
      commitFreeBytes: metricStats(samples.map(sample => sample.commitFreeBytes)),
    },
    cpu: {
      ...cpuComputation,
      definition: 'single-core = cpuTimeDelta / elapsed * 100; system = single-core / logicalCpuCount',
    },
    tree: {
      processCountMin: treeProcessCountMin,
      processCountMax: treeProcessCountMax,
      stableProcessCount: treeProcessCountMin !== null && treeProcessCountMin === treeProcessCountMax,
      excludedProcessCountMin,
      excludedProcessCountMax,
    },
    samples,
    shutdown,
    residual: null,
    error,
    errorCode,
    errorType,
    progressWriteError,
  };
  await writeIdleProgress('idle-finished', {
    completed,
    error,
    errorCode,
    errorType,
    progressWriteError,
  });
  return idleResult;
}

async function listLeaseFiles(root) {
  const found = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && /\.lease\.json$/i.test(entry.name)) {
        found.push(path.relative(root, full).split(path.sep).join('/'));
      }
    }
  }
  await walk(root);
  found.sort();
  return found;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function inspectResidual({ tempRoot, rootToken, sampler, lastIdlePids }) {
  const result = {
    checkedAt: new Date().toISOString(),
    processCount: 0,
    processes: [],
    alivePidsFromLastIdleSnapshot: [],
    leaseFilesRemaining: 0,
    leaseFiles: [],
    error: null,
  };
  try {
    await sleep(100);
    const processes = await sampler.findToken(rootToken);
    result.processes = processes.map(item => ({
      pid: item.pid ?? null,
      name: item.name ?? null,
      commandLine: item.commandLine ? String(item.commandLine).slice(0, 500) : null,
    }));
    result.processCount = result.processes.length;
    result.alivePidsFromLastIdleSnapshot = [...new Set(lastIdlePids)].filter(isPidAlive);
    result.leaseFiles = await listLeaseFiles(tempRoot);
    result.leaseFilesRemaining = result.leaseFiles.length;
  } catch (error) {
    result.error = String(error?.message || error);
  }
  return result;
}

async function cleanupTempRoot(tempRoot) {
  const result = {
    attempted: false,
    tempRoot,
    removed: false,
    remaining: true,
    error: null,
  };
  if (!tempRoot) {
    result.remaining = false;
    return result;
  }
  result.attempted = true;
  try {
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    let exists = true;
    try { await stat(tempRoot); } catch { exists = false; }
    if (exists) {
      await sleep(200);
      await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      try { await stat(tempRoot); } catch { exists = false; }
    }
    result.remaining = exists;
    result.removed = !exists;
  } catch (error) {
    result.error = String(error?.message || error);
    try {
      await stat(tempRoot);
      result.remaining = true;
    } catch {
      result.remaining = false;
      result.removed = true;
    }
  }
  return result;
}

async function runSelfTest() {
  const startedAt = new Date().toISOString();
  const checks = {
    coldStartFailureIncluded: false,
    coldStartTimeoutIncluded: false,
    idleEarlyExitDetected: false,
    idleHandshakeFailurePreserved: false,
    skippedIdleNotFailure: false,
  };
  const details = {};
  let tempRoot = null;
  let sampler = null;
  let fatalError = null;
  let cleanup = { attempted: false, removed: false, remaining: false, error: null };
  try {
    const tempBase = os.tmpdir();
    if (isInside(REPO_ROOT, path.resolve(tempBase))) {
      throw new Error(`os.tmpdir() is inside the repository; refusing self-test isolation there: ${tempBase}`);
    }
    tempRoot = await mkdtemp(path.join(tempBase, 'aap-okr-perf-selftest-'));
    const rootToken = `aap-okr-perf-selftest-${process.pid}-${randomBytes(6).toString('hex')}`;

    const failHub = path.join(tempRoot, 'fixture-fail-hub.mjs');
    await writeFile(failHub, [
      "process.stderr.write('fixture intentional startup failure\\n');",
      'process.exit(7);',
      '',
    ].join('\n'), 'utf8');
    const failCold = await runColdStarts({
      config: {
        hubPath: failHub,
        runs: 2,
        startupTimeoutMs: 5000,
        shutdownTimeoutMs: 500,
      },
      repoRoot: REPO_ROOT,
      tempRoot,
      rootToken: `${rootToken}-fail`,
    });
    checks.coldStartFailureIncluded = failCold.attempts === 2
      && failCold.success === 0
      && failCold.fail === 2
      && failCold.timeout === 0
      && failCold.totalFailures === 2
      && failCold.percentileSampleCount === 2
      && Number.isFinite(failCold.p50Ms)
      && failCold.samples.length === 2
      && failCold.samples.every(sample => sample.ok === false && typeof sample.error === 'string' && sample.error.length > 0)
      && computeExitCode({ coldStart: failCold }) === 1;
    details.coldStartFailure = {
      attempts: failCold.attempts,
      success: failCold.success,
      fail: failCold.fail,
      timeout: failCold.timeout,
      totalFailures: failCold.totalFailures,
      percentileSampleCount: failCold.percentileSampleCount,
      p50Ms: failCold.p50Ms,
      exitCode: computeExitCode({ coldStart: failCold }),
    };

    const hangHub = path.join(tempRoot, 'fixture-hang-hub.mjs');
    await writeFile(hangHub, [
      '// Deliberately never answers JSON-RPC; the baseline must time out and keep the attempt.',
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n'), 'utf8');
    const timeoutCold = await runColdStarts({
      config: {
        hubPath: hangHub,
        runs: 2,
        startupTimeoutMs: 60,
        shutdownTimeoutMs: 500,
      },
      repoRoot: REPO_ROOT,
      tempRoot,
      rootToken: `${rootToken}-timeout`,
    });
    checks.coldStartTimeoutIncluded = timeoutCold.attempts === 2
      && timeoutCold.success === 0
      && timeoutCold.fail === 2
      && timeoutCold.timeout === 2
      && timeoutCold.startupTimeouts === 2
      && timeoutCold.percentileSampleCount === 2
      && Number.isFinite(timeoutCold.p50Ms)
      && timeoutCold.samples.every(sample => sample.ok === false && sample.timedOut === true)
      && computeExitCode({ coldStart: timeoutCold }) === 1;
    details.coldStartTimeout = {
      attempts: timeoutCold.attempts,
      success: timeoutCold.success,
      fail: timeoutCold.fail,
      timeout: timeoutCold.timeout,
      percentileSampleCount: timeoutCold.percentileSampleCount,
      p50Ms: timeoutCold.p50Ms,
      exitCode: computeExitCode({ coldStart: timeoutCold }),
    };

    const earlyExitHub = path.join(tempRoot, 'fixture-early-exit-hub.mjs');
    await writeFile(earlyExitHub, [
      "import readline from 'node:readline';",
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'const send = payload => process.stdout.write(`${JSON.stringify(payload)}\\n`);',
      'rl.on("line", line => {',
      '  const message = JSON.parse(line);',
      '  if (message.method === "initialize") {',
      '    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "aap_exoskeleton", version: "fixture" }, capabilities: { tools: {} } } });',
      '  } else if (message.method === "tools/list") {',
      '    send({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "fixture_tool", description: "fixture", inputSchema: { type: "object" } }] } });',
      '    setTimeout(() => process.exit(0), 350);',
      '  }',
      '});',
      '',
    ].join('\n'), 'utf8');
    sampler = await createProcessSampler({ tempRoot });
    const earlyIdle = await runIdle({
      config: {
        hubPath: earlyExitHub,
        idleSeconds: 5,
        sampleIntervalMs: 100,
        startupTimeoutMs: 5000,
        shutdownTimeoutMs: 1500,
      },
      repoRoot: REPO_ROOT,
      tempRoot,
      rootToken: `${rootToken}-early`,
      sampler,
      logicalCpuCount: 1,
    });
    checks.idleEarlyExitDetected = earlyIdle.attempts === 1
      && earlyIdle.success === 0
      && earlyIdle.fail === 1
      && earlyIdle.completed === false
      && earlyIdle.earlyExit === true
      && earlyIdle.exit?.early === true
      && earlyIdle.exit?.code === 0
      && Number.isFinite(earlyIdle.exit?.elapsedMs)
      && earlyIdle.exit?.expectedDurationMs === 5000
      && earlyIdle.exit.elapsedMs < earlyIdle.exit.expectedDurationMs
      && earlyIdle.samples.every(sample => sample.elapsedMs <= earlyIdle.exit.elapsedMs)
      && earlyIdle.rss.sampleCount === earlyIdle.sampleCount
      && typeof earlyIdle.error === 'string'
      && earlyIdle.error.includes('exited early')
      && computeExitCode({ idle: earlyIdle }) === 1;
    details.idleEarlyExit = {
      attempts: earlyIdle.attempts,
      success: earlyIdle.success,
      fail: earlyIdle.fail,
      completed: earlyIdle.completed,
      earlyExit: earlyIdle.earlyExit,
      exit: earlyIdle.exit,
      sampleCount: earlyIdle.sampleCount,
      error: earlyIdle.error,
      errorCode: earlyIdle.errorCode,
      errorType: earlyIdle.errorType,
      exitCode: computeExitCode({ idle: earlyIdle }),
    };

    const failIdleHub = path.join(tempRoot, 'fixture-idle-handshake-fail-hub.mjs');
    await writeFile(failIdleHub, [
      "process.stderr.write('fixture intentional idle startup failure\\n');",
      'process.exit(9);',
      '',
    ].join('\n'), 'utf8');
    const failedIdleHandshake = await runIdle({
      config: {
        hubPath: failIdleHub,
        idleSeconds: 5,
        sampleIntervalMs: 100,
        startupTimeoutMs: 5000,
        shutdownTimeoutMs: 1000,
      },
      repoRoot: REPO_ROOT,
      tempRoot,
      rootToken: `${rootToken}-idle-fail`,
      sampler,
      logicalCpuCount: 1,
    });
    checks.idleHandshakeFailurePreserved = failedIdleHandshake.attempts === 1
      && failedIdleHandshake.success === 0
      && failedIdleHandshake.fail === 1
      && failedIdleHandshake.completed === false
      && failedIdleHandshake.errorCode === 'HUB_HANDSHAKE_FAILED'
      && failedIdleHandshake.errorType === 'HubHandshakeFailure'
      && typeof failedIdleHandshake.error === 'string'
      && failedIdleHandshake.error.length > 0
      && computeExitCode({ idle: failedIdleHandshake }) === 1;
    details.idleHandshakeFailure = {
      attempts: failedIdleHandshake.attempts,
      success: failedIdleHandshake.success,
      fail: failedIdleHandshake.fail,
      completed: failedIdleHandshake.completed,
      error: failedIdleHandshake.error,
      errorCode: failedIdleHandshake.errorCode,
      errorType: failedIdleHandshake.errorType,
      exitCode: computeExitCode({ idle: failedIdleHandshake }),
    };

    const skippedIdle = createIdleBase({ idleSeconds: 0, sampleIntervalMs: 100 });
    checks.skippedIdleNotFailure = skippedIdle.skipped === true
      && skippedIdle.attempts === 0
      && skippedIdle.success === 0
      && skippedIdle.fail === 0
      && skippedIdle.timeout === 0
      && skippedIdle.completed === null
      && computeExitCode({ idle: skippedIdle }) === 0;
    details.skippedIdle = {
      skipped: skippedIdle.skipped,
      attempts: skippedIdle.attempts,
      success: skippedIdle.success,
      fail: skippedIdle.fail,
      timeout: skippedIdle.timeout,
      completed: skippedIdle.completed,
      exitCode: computeExitCode({ idle: skippedIdle }),
    };
  } catch (error) {
    fatalError = String(error?.message || error);
  } finally {
    if (sampler) {
      try { await sampler.close(); } catch (error) {
        if (!fatalError) fatalError = `sampler close failed: ${String(error?.message || error)}`;
      }
    }
    cleanup = await cleanupTempRoot(tempRoot);
  }
  const cleanupOk = !cleanup.attempted || (cleanup.removed && !cleanup.remaining);
  const ok = !fatalError && cleanupOk && Object.values(checks).every(Boolean);
  const result = {
    schema: `${SCHEMA}.self-test`,
    schemaVersion: SCHEMA_VERSION,
    scriptVersion: SCRIPT_VERSION,
    collectedAt: startedAt,
    ok,
    checks,
    details,
    fatalError,
    cleanup,
    exitCode: ok ? 0 : 1,
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.exitCode;
}

export function computeExitCode(result) {
  if (result.fatalError || result.fatalErrorCode) return 1;
  const cold = result.coldStart ?? {};
  if ((cold.fail ?? 0) > 0 || (cold.failed ?? 0) > 0) return 1;
  if ((cold.timeout ?? 0) > 0) return 1;
  if ((cold.shutdownFailures ?? 0) > 0) return 1;
  if ((cold.shutdownTimeouts ?? 0) > 0) return 1;
  if ((cold.totalFailures ?? 0) > 0) return 1;
  const idle = result.idle ?? {};
  if (idle.error || idle.errorCode || idle.errorType) return 1;
  if ((idle.fail ?? 0) > 0) return 1;
  if ((idle.timeout ?? 0) > 0) return 1;
  if (idle.earlyExit) return 1;
  if (!idle.skipped && (idle.attempts ?? 0) > 0 && idle.completed !== true) return 1;
  if (idle.shutdown && !idle.shutdown.cleanExit) return 1;
  if (result.residual?.error) return 1;
  if ((result.residual?.processCount ?? 0) > 0) return 1;
  if ((result.residual?.alivePidsFromLastIdleSnapshot?.length ?? 0) > 0) return 1;
  if ((result.residual?.leaseFilesRemaining ?? 0) > 0) return 1;
  if (result.cleanup?.attempted && (!result.cleanup.removed || result.cleanup.remaining)) return 1;
  return 0;
}

function formatMiB(bytes) {
  if (!Number.isFinite(bytes)) return 'n/a';
  return `${round(bytes / (1024 * 1024), 2)} MiB`;
}

function printHuman(result) {
  const commit = result.target?.gitCommit?.value || 'unknown';
  const cold = result.coldStart ?? {};
  const idle = result.idle ?? {};
  const rss = idle.rss ?? {};
  const cpu = idle.cpu ?? {};
  const residual = result.residual ?? {};
  const lines = [
    `AAP OKR perf baseline (${result.schema}/v${result.schemaVersion})`,
    `Collected: ${result.collectedAt}`,
    `Commit: ${commit} (git rev-parse exit=${result.target?.gitCommit?.exitCode ?? 'n/a'})`,
    `Environment: Node ${result.target?.nodeVersion} on ${result.target?.platform}/${result.target?.arch}, ${result.target?.os?.logicalCpuCount ?? 'n/a'} logical CPUs`,
    `Cold start: attempts=${cold.attempts ?? cold.denominator ?? 0}, success=${cold.success ?? cold.succeeded ?? 0}, fail=${cold.fail ?? cold.failed ?? 0}, timeout=${cold.timeout ?? 0}, shutdownFailures=${cold.shutdownFailures ?? 0}, p50=${cold.p50Ms ?? 'n/a'}ms, p95=${cold.p95Ms ?? 'n/a'}ms, max=${cold.maxMs ?? 'n/a'}ms (all attempts basis, n=${cold.percentileSampleCount ?? 0})`,
  ];
  if (idle.skipped) {
    lines.push('Idle: skipped (idle-seconds=0)');
  } else {
    const cpuSingle = Number.isFinite(cpu.percentSingleCore) ? `${cpu.percentSingleCore}%` : 'n/a';
    const cpuSystem = Number.isFinite(cpu.percentOfSystem) ? `${cpu.percentOfSystem}%` : 'n/a';
    lines.push(
      `Idle: attempts=${idle.attempts ?? 0}, success=${idle.success ?? 0}, fail=${idle.fail ?? 0}, timeout=${idle.timeout ?? 0}, completed=${idle.completed === true}, earlyExit=${idle.earlyExit === true}, ${idle.durationSeconds ?? 'n/a'}s, samples=${idle.sampleCount ?? 0}`,
      `Idle RSS: peak=${formatMiB(rss.peakBytes)}, steady=${formatMiB(rss.steadyBytes)}, p50=${formatMiB(rss.p50Bytes)}, p95=${formatMiB(rss.p95Bytes)}, measured processes=${idle.tree?.processCountMin ?? 'n/a'}-${idle.tree?.processCountMax ?? 'n/a'}, excluded console hosts=${idle.tree?.excludedProcessCountMin ?? 'n/a'}-${idle.tree?.excludedProcessCountMax ?? 'n/a'}`,
      `Idle CPU: ${cpuSingle} of one core, ${cpuSystem} of system (${cpu.logicalCpuCount ?? 'n/a'} logical CPUs)`,
    );
  }
  if (idle.error) lines.push(`Idle error: ${idle.error}`);
  lines.push(
    `Residual: processes=${residual.processCount ?? 'n/a'}, lease files=${residual.leaseFilesRemaining ?? 'n/a'}`,
    `Cleanup: removed=${result.cleanup?.removed ?? false}, remaining=${result.cleanup?.remaining ?? 'n/a'}`,
    `Exit code: ${result.exitCode}`,
  );
  process.stdout.write(`${lines.join('\n')}\n`);
}

function createBaseResult(config, startedAt) {
  return {
    schema: SCHEMA,
    schemaVersion: SCHEMA_VERSION,
    scriptVersion: SCRIPT_VERSION,
    collectedAt: startedAt,
    durationMs: null,
    runMode: config.runMode,
    freezeEligible: false,
    freezeReasons: [],
    contamination: {
      detected: false,
      reasons: [],
      windows: [],
      evaluatedBy: 'baseline-script',
      note: 'Host CPU/load contamination is evaluated from supervisor monitor samples by the supervisor and by scripts/okr-perf-freeze-gate.mjs; this block only records what the baseline script itself observed.',
    },
    target: {
      hubPath: displayPath(config.hubPath, REPO_ROOT),
      repoRoot: REPO_ROOT,
      nodeVersion: process.version,
      nodeVersions: {},
      platform: process.platform,
      arch: process.arch,
      os: {},
      gitCommit: null,
    },
    config: {
      runs: config.runs,
      idleSeconds: config.idleSeconds,
      sampleIntervalMs: config.sampleIntervalMs,
      startupTimeoutMs: config.startupTimeoutMs,
      shutdownTimeoutMs: config.shutdownTimeoutMs,
      hubPath: displayPath(config.hubPath, REPO_ROOT),
      warmupRuns: 0,
      cachePolicy: 'os-default-no-explicit-warmup',
      isolation: 'fresh-state-and-temp-outside-repo-per-process',
      processSampling: platformSamplingInfo(),
    },
    coldStart: {
      metric: null,
      denominator: config.runs,
      attempts: config.runs,
      success: 0,
      fail: config.runs,
      timeout: 0,
      startupTimeouts: 0,
      shutdownTimeouts: 0,
      totalFailures: config.runs,
      runs: config.runs,
      succeeded: 0,
      failed: config.runs,
      shutdownFailures: 0,
      percentileMethod: 'linear-interpolation-r7',
      percentileBasis: 'all attempts; successful attempts use handshake coldStartMs, failed or timed-out attempts use elapsedMs until exit or timeout',
      percentileSampleCount: 0,
      minMs: null,
      p50Ms: null,
      p95Ms: null,
      maxMs: null,
      meanMs: null,
      successfulOnly: {
        sampleCount: 0,
        minMs: null,
        p50Ms: null,
        p95Ms: null,
        maxMs: null,
        meanMs: null,
      },
      warmupRuns: 0,
      cachePolicy: 'os-default-no-explicit-warmup',
      samples: [],
    },
    idle: createIdleBase(config),
    residual: {
      checkedAt: null,
      processCount: 0,
      processes: [],
      alivePidsFromLastIdleSnapshot: [],
      leaseFilesRemaining: 0,
      leaseFiles: [],
      error: null,
    },
    failures: {
      attempts: {
        coldStart: config.runs,
        idle: config.idleSeconds === 0 ? 0 : 1,
      },
      coldStartAttempts: config.runs,
      coldStartSuccess: 0,
      coldStartFail: config.runs,
      coldStartTimeout: 0,
      coldStartShutdownTimeouts: 0,
      coldStartFailures: config.runs,
      coldStartHandshakeFailures: config.runs,
      coldStartShutdownFailures: 0,
      coldStartTotalFailures: config.runs,
      idleAttempts: config.idleSeconds === 0 ? 0 : 1,
      idleSuccess: 0,
      idleFail: 0,
      idleTimeout: 0,
      idleCompleted: config.idleSeconds === 0 ? null : false,
      idleEarlyExit: false,
      idleFailure: null,
      idleFailureCode: null,
      idleFailureType: null,
      residualProcesses: 0,
      residualAlivePidsFromLastIdleSnapshot: 0,
      leaseFilesRemaining: 0,
      residualCheckError: null,
      cleanupFailed: false,
      denominators: {
        coldStart: config.runs,
        idleAttempts: config.idleSeconds === 0 ? 0 : 1,
        idleProcesses: config.idleSeconds === 0 ? 0 : 1,
      },
    },
    cleanup: { attempted: false, tempRoot: null, removed: false, remaining: false, error: null },
    fatalError: null,
    fatalErrorCode: null,
    fatalErrorType: null,
    exitCode: 1,
  };
}

export function computeFreezeEligibility(result) {
  const reasons = [];
  if (result.runMode !== 'formal') reasons.push(`run_mode_${result.runMode ?? 'missing'}`);
  if (result.contamination?.detected) reasons.push('contamination_detected');
  if (result.exitCode !== 0) reasons.push('non_zero_exit_code');
  if (result.fatalError || result.fatalErrorCode) reasons.push('fatal_error');
  if ((result.residual?.processCount ?? 0) > 0 || (result.residual?.alivePidsFromLastIdleSnapshot?.length ?? 0) > 0) {
    reasons.push('residual_processes');
  }
  if ((result.residual?.leaseFilesRemaining ?? 0) > 0) reasons.push('lease_files_remaining');
  if (!result.cleanup?.attempted || !result.cleanup?.removed || result.cleanup?.remaining) reasons.push('cleanup_incomplete');
  return { eligible: reasons.length === 0, reasons };
}

async function main() {
  const config = parseArgs(process.argv.slice(2));
  if (config.help) {
    process.stdout.write(usage());
    return 0;
  }
  if (config.selfTest) {
    return await runSelfTest();
  }
  const startedAt = new Date().toISOString();
  const wallStart = performance.now();
  const result = createBaseResult(config, startedAt);
  const environment = captureEnvironment();
  result.target.nodeVersions = environment.nodeVersions;
  result.target.platform = environment.platform;
  result.target.arch = environment.arch;
  result.target.os = environment.os;
  result.target.gitCommit = await captureCommit(REPO_ROOT);

  let tempRoot = null;
  let sampler = null;
  let lastIdlePids = [];
  try {
    const tempBase = os.tmpdir();
    if (isInside(REPO_ROOT, path.resolve(tempBase))) {
      throw new Error(`os.tmpdir() is inside the repository; refusing to isolate state there: ${tempBase}`);
    }
    tempRoot = await mkdtemp(path.join(tempBase, 'aap-okr-perf-'));
    if (isInside(REPO_ROOT, path.resolve(tempRoot))) {
      throw new Error(`refusing to use temp directory inside repository: ${tempRoot}`);
    }
    const rootToken = `aap-okr-perf-${process.pid}-${randomBytes(6).toString('hex')}`;

    result.coldStart = await runColdStarts({ config, repoRoot: REPO_ROOT, tempRoot, rootToken });
    if (config.progressPath) {
      try {
        await writeAtomicJsonFile(config.progressPath, {
          schema: SCHEMA,
          schemaVersion: SCHEMA_VERSION,
          scriptVersion: SCRIPT_VERSION,
          partial: true,
          phase: 'cold-start-complete',
          runMode: config.runMode,
          updatedAt: new Date().toISOString(),
          target: result.target,
          coldStart: {
            attempts: result.coldStart.attempts,
            success: result.coldStart.success,
            fail: result.coldStart.fail,
            p50Ms: result.coldStart.p50Ms,
            p95Ms: result.coldStart.p95Ms,
            maxMs: result.coldStart.maxMs,
          },
        });
      } catch { /* progress is best-effort */ }
    }

    // Start the OS sampler only after cold-start samples so its startup never perturbs them.
    sampler = await createProcessSampler({ tempRoot });
    result.idle = await runIdle({
      config,
      repoRoot: REPO_ROOT,
      tempRoot,
      rootToken,
      sampler,
      logicalCpuCount: environment.os.logicalCpuCount,
    });
    lastIdlePids = result.idle.samples.at(-1)?.treePids ?? result.idle.samples.at(-1)?.pids ?? [];
    result.residual = await inspectResidual({
      tempRoot,
      rootToken,
      sampler,
      lastIdlePids,
    });
    result.idle.residual = {
      processCount: result.residual.processCount,
      leaseFilesRemaining: result.residual.leaseFilesRemaining,
      checkedAt: result.residual.checkedAt,
      error: result.residual.error,
    };
    result.failures = {
      attempts: {
        coldStart: result.coldStart.attempts,
        idle: result.idle.attempts,
      },
      coldStartAttempts: result.coldStart.attempts,
      coldStartSuccess: result.coldStart.success,
      coldStartFail: result.coldStart.fail,
      coldStartTimeout: result.coldStart.timeout,
      coldStartShutdownTimeouts: result.coldStart.shutdownTimeouts,
      coldStartFailures: result.coldStart.failed,
      coldStartHandshakeFailures: result.coldStart.failed,
      coldStartShutdownFailures: result.coldStart.shutdownFailures,
      coldStartTotalFailures: result.coldStart.fail,
      idleAttempts: result.idle.attempts,
      idleSuccess: result.idle.success,
      idleFail: result.idle.fail,
      idleTimeout: result.idle.timeout,
      idleCompleted: result.idle.completed,
      idleEarlyExit: result.idle.earlyExit,
      idleFailure: result.idle.error,
      idleFailureCode: result.idle.errorCode,
      idleFailureType: result.idle.errorType,
      residualProcesses: result.residual.processCount,
      residualAlivePidsFromLastIdleSnapshot: result.residual.alivePidsFromLastIdleSnapshot.length,
      leaseFilesRemaining: result.residual.leaseFilesRemaining,
      residualCheckError: result.residual.error,
      cleanupFailed: false,
      denominators: {
        coldStart: config.runs,
        idleAttempts: result.idle.attempts,
        idleProcesses: config.idleSeconds === 0 ? 0 : 1,
      },
    };
  } catch (error) {
    result.fatalError = String(error?.message || error);
    if (config.progressPath) {
      try {
        await writeAtomicJsonFile(config.progressPath, {
          schema: SCHEMA,
          schemaVersion: SCHEMA_VERSION,
          scriptVersion: SCRIPT_VERSION,
          partial: true,
          phase: 'fatal',
          runMode: config.runMode,
          updatedAt: new Date().toISOString(),
          fatalError: result.fatalError,
          fatalErrorCode: error?.code || 'BASELINE_FATAL',
          fatalErrorType: error?.name || 'Error',
        });
      } catch { /* progress is best-effort */ }
    }
    result.fatalErrorCode = error?.code || 'BASELINE_FATAL';
    result.fatalErrorType = error?.name || 'Error';
    const message = result.fatalError;
    result.idle.error = message;
    result.idle.errorCode = result.fatalErrorCode;
    result.idle.errorType = result.fatalErrorType;
    result.idle.attempts = result.idle.attempts || (config.idleSeconds === 0 ? 0 : 1);
    result.idle.fail = Math.max(result.idle.fail || 0, config.idleSeconds === 0 ? 0 : 1);
    result.idle.completed = result.idle.completed ?? (config.idleSeconds === 0 ? null : false);
    result.failures.idleFailure = message;
    result.failures.idleFailureCode = result.fatalErrorCode;
    result.failures.idleFailureType = result.fatalErrorType;
  } finally {
    if (sampler) {
      try { await sampler.close(); } catch (error) {
        const message = String(error?.message || error);
        if (!result.fatalError) {
          result.fatalError = message;
          result.fatalErrorCode = error?.code || 'SAMPLER_CLOSE_FAILED';
          result.fatalErrorType = error?.samplerErrorType || error?.name || 'Error';
          result.failures.idleFailure = message;
          result.failures.idleFailureCode = result.fatalErrorCode;
          result.failures.idleFailureType = result.fatalErrorType;
          result.idle.error = result.idle.error || message;
          result.idle.errorCode = result.idle.errorCode || result.fatalErrorCode;
          result.idle.errorType = result.idle.errorType || result.fatalErrorType;
        }
      }
    }
    result.cleanup = await cleanupTempRoot(tempRoot);
  }

  result.durationMs = round(performance.now() - wallStart);
  result.failures.cleanupFailed = Boolean(result.cleanup.attempted && (!result.cleanup.removed || result.cleanup.remaining));
  result.exitCode = computeExitCode(result);
  const freeze = computeFreezeEligibility(result);
  result.freezeEligible = freeze.eligible;
  result.freezeReasons = freeze.reasons;
  process.exitCode = result.exitCode;
  if (config.outputPath) {
    try {
      await writeAtomicJsonFile(config.outputPath, result);
    } catch (error) {
      const message = String(error?.message || error);
      result.fatalError = result.fatalError || message;
      result.fatalErrorCode = result.fatalErrorCode || 'OUTPUT_WRITE_FAILED';
      result.fatalErrorType = result.fatalErrorType || error?.name || 'Error';
      result.exitCode = 2;
      process.exitCode = 2;
    }
  }
  if (config.progressPath) {
    try {
      await writeAtomicJsonFile(config.progressPath, {
        schema: SCHEMA,
        schemaVersion: SCHEMA_VERSION,
        scriptVersion: SCRIPT_VERSION,
        partial: false,
        phase: 'finished',
        runMode: result.runMode,
        freezeEligible: result.freezeEligible,
        freezeReasons: result.freezeReasons,
        updatedAt: new Date().toISOString(),
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        fatalError: result.fatalError,
        fatalErrorCode: result.fatalErrorCode,
        coldStart: {
          attempts: result.coldStart.attempts,
          success: result.coldStart.success,
          fail: result.coldStart.fail,
          p50Ms: result.coldStart.p50Ms,
          p95Ms: result.coldStart.p95Ms,
          maxMs: result.coldStart.maxMs,
        },
        idle: {
          completed: result.idle.completed,
          sampleCount: result.idle.sampleCount,
          actualSamplingDurationMs: result.idle.actualSamplingDurationMs,
          rss: result.idle.rss,
          commit: result.idle.commit ?? null,
          vmmemWsl: result.idle.vmmemWsl ?? null,
          systemMemory: result.idle.systemMemory ?? null,
          cpu: result.idle.cpu,
          error: result.idle.error,
          errorCode: result.idle.errorCode,
        },
        residual: {
          processCount: result.residual.processCount,
          leaseFilesRemaining: result.residual.leaseFilesRemaining,
          error: result.residual.error,
        },
        cleanup: result.cleanup,
      });
    } catch { /* progress is best-effort */ }
  }
  if (config.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    printHuman(result);
  }
  return result.exitCode;
}

const isDirectExecution = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  try {
    const code = await main();
    if (typeof code === 'number') process.exitCode = code;
  } catch (error) {
    process.stderr.write(`okr-perf-baseline fatal: ${String(error?.message || error)}\n`);
    process.exitCode = 2;
  }
}
