#!/usr/bin/env node
/**
 * KR3.4 本地 verify 记录器与聚合工具（零第三方依赖，纯 node:*）。
 *
 * 用途：为 item 117（本地 `pnpm run verify` ≥30 次 L0 基线）提供可离线验证的
 * 逐次记录、断点续跑、聚合与 fail-closed 校验能力。本工具只运行调用方显式传入的
 * 命令，不注入任何缓存/跳过参数，也不会自行执行 ≥30 次 verify。
 *
 * 子命令：
 *   record    --out <仓库外目录> --runs <N> --command <命令> [--resume]
 *   validate  --in <记录目录|JSON> [--expected <N>]
 *   aggregate --in <记录目录|JSON> [--expected <N>] [--out <仓库外JSON>]
 *
 * 退出码：0 成功；1 校验失败/fail-closed（缺次、重复、非 0 退出、时间戳畸形、字段缺失等）；2 用法错误。
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

export const PLAN_SCHEMA = 'aap.okr.local-verify-plan.v1';
export const RUN_SCHEMA = 'aap.okr.local-verify-run.v1';
export const VALIDATION_SCHEMA = 'aap.okr.local-verify-validation.v1';
export const AGGREGATE_SCHEMA = 'aap.okr.local-verify-aggregate.v1';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-](\d{2}):(\d{2}))$/;
const RUN_FILE = /^run-(\d+)\.json$/;
const REQUIRED_STRING_FIELDS = ['command', 'commit', 'nodeVersion', 'platform'];
const REQUIRED_TIME_FIELDS = ['startedAt', 'finishedAt'];
const RUN_OUTCOMES = new Set(['passed', 'failed', 'signaled', 'spawn_error']);
export const CACHE_STATUSES = Object.freeze(['hit', 'miss', 'unknown']);
const OPTIONAL_DURATION_FIELDS = Object.freeze(['queueMs', 'runMs']);

function readOptionalDuration(run, field) {
  const value = run?.[field];
  if (value === undefined) return { state: 'unknown', value: null };
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return { state: 'known', value };
  return { state: 'invalid', value: null };
}

function readCacheStatus(run) {
  const value = run?.cacheStatus;
  if (value === undefined) return { state: 'unknown', value: 'unknown' };
  if (typeof value === 'string' && CACHE_STATUSES.includes(value)) return { state: 'known', value };
  return { state: 'invalid', value: null };
}

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = 2;
  }
}

function round(value, digits = 6) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function percentileNearestRank(values, percentile) {
  if (!Number.isFinite(percentile) || percentile < 0 || percentile > 100) {
    throw new RangeError('percentile must be between 0 and 100');
  }
  const sorted = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const rank = Math.ceil((percentile / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

export function summarizeDurations(values) {
  const finite = values.filter(value => Number.isFinite(value) && value >= 0);
  if (finite.length === 0) {
    return { sampleCount: 0, minMs: null, p50Ms: null, p95Ms: null, maxMs: null, meanMs: null };
  }
  const sum = finite.reduce((total, value) => total + value, 0);
  return {
    sampleCount: finite.length,
    minMs: Math.min(...finite),
    p50Ms: percentileNearestRank(finite, 50),
    p95Ms: percentileNearestRank(finite, 95),
    maxMs: Math.max(...finite),
    meanMs: round(sum / finite.length, 3),
  };
}

export function classifyFailure(run) {
  if (run?.error) return 'spawn_error';
  if (run?.signal) return `signal_${run.signal}`;
  if (run?.exitCode === 0) return 'passed';
  return `exit_${run?.exitCode}`;
}

function isValidTimestamp(value) {
  if (typeof value !== 'string') return false;
  const match = ISO_TIMESTAMP.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day < 1 || day > daysInMonth) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (match[8] !== 'Z') {
    const offsetHour = Number(match[9]);
    const offsetMinute = Number(match[10]);
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  return Number.isFinite(Date.parse(value));
}

export function validateLedger({ runs, expectedRuns, plan = null, loadErrors = [] }) {
  const errors = [...loadErrors];
  const hasExpected = Number.isInteger(expectedRuns) && expectedRuns >= 1;
  if (expectedRuns !== null && expectedRuns !== undefined && !hasExpected) {
    throw new UsageError('expectedRuns 必须是正整数');
  }
  if (plan) {
    if (plan.schema !== undefined && plan.schema !== PLAN_SCHEMA) {
      errors.push({ code: 'invalid_schema', message: `plan schema 非法：${String(plan.schema)}` });
    }
    if (plan.expectedRuns === undefined) {
      errors.push({ code: 'invalid_plan', message: 'plan 缺少 expectedRuns' });
    } else if (!Number.isInteger(plan.expectedRuns) || plan.expectedRuns < 1) {
      errors.push({ code: 'invalid_plan', message: `plan 中的 expectedRuns 必须是正整数：${String(plan.expectedRuns)}` });
    } else if (hasExpected && plan.expectedRuns !== expectedRuns) {
      errors.push({
        code: 'expected_mismatch',
        message: `期望次数 ${expectedRuns} 与计划文件 ${plan.expectedRuns} 不一致`,
      });
    }
  }
  if (!Array.isArray(runs)) {
    errors.push({ code: 'invalid_input', message: '记录必须是数组' });
    return { ok: false, errors, expectedRuns: hasExpected ? expectedRuns : null, runCount: 0 };
  }

  const seen = new Map();
  for (const [position, run] of runs.entries()) {
    if (!run || typeof run !== 'object' || Array.isArray(run)) {
      errors.push({ code: 'missing_field', index: position + 1, message: '记录不是对象' });
      continue;
    }
    const index = run.index;
    if (run.schema === undefined || run.schema === null) {
      errors.push({ code: 'missing_field', index, field: 'schema', message: '缺少字段 schema' });
    } else if (run.schema !== RUN_SCHEMA) {
      errors.push({ code: 'invalid_schema', index, message: `run schema 非法：${String(run.schema)}` });
    }
    if (!Number.isInteger(index) || index < 1) {
      errors.push({ code: 'invalid_index', message: `第 ${position + 1} 条记录 index 非法：${String(index)}` });
    } else {
      seen.set(index, (seen.get(index) ?? 0) + 1);
      if (seen.get(index) === 2) {
        errors.push({ code: 'duplicate_index', index, message: `重复的 run index=${index}` });
      }
      if (hasExpected && index > expectedRuns) {
        errors.push({ code: 'unexpected_index', index, message: `run index=${index} 超出期望次数 ${expectedRuns}` });
      }
    }
    for (const field of REQUIRED_STRING_FIELDS) {
      if (typeof run[field] !== 'string' || run[field].trim() === '') {
        errors.push({ code: 'missing_field', index, field, message: `缺少字段 ${field}` });
      }
    }
    for (const field of REQUIRED_TIME_FIELDS) {
      if (run[field] === undefined || run[field] === null) {
        errors.push({ code: 'missing_field', index, field, message: `缺少字段 ${field}` });
      } else if (!isValidTimestamp(run[field])) {
        errors.push({ code: 'malformed_timestamp', index, field, message: `时间戳畸形 ${field}=${String(run[field])}` });
      }
    }
    if (typeof run.durationMs !== 'number' || !Number.isFinite(run.durationMs) || run.durationMs < 0) {
      errors.push({ code: 'invalid_duration', index, message: `durationMs 非法：${String(run.durationMs)}` });
    }
    for (const field of OPTIONAL_DURATION_FIELDS) {
      const value = run[field];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        errors.push({ code: 'invalid_duration', index, field, message: `${field} 非法：${String(value)}` });
      }
    }
    if (run.cacheStatus !== undefined
      && (typeof run.cacheStatus !== 'string' || !CACHE_STATUSES.includes(run.cacheStatus))) {
      errors.push({ code: 'invalid_field_type', index, field: 'cacheStatus', message: `cacheStatus 非法：${String(run.cacheStatus)}` });
    }
    if (!Number.isInteger(run.exitCode)) {
      errors.push({ code: 'invalid_exit_code', index, message: `exitCode 必须是整数：${String(run.exitCode)}` });
    } else if (run.exitCode !== 0) {
      errors.push({ code: 'nonzero_exit', index, message: `第 ${index} 次退出码非 0：${run.exitCode}` });
    }
    if (run.signal !== undefined && run.signal !== null && typeof run.signal !== 'string') {
      errors.push({ code: 'invalid_field_type', index, field: 'signal', message: 'signal 必须是字符串或 null' });
    }
    if (run.error !== undefined && run.error !== null && typeof run.error !== 'string') {
      errors.push({ code: 'invalid_field_type', index, field: 'error', message: 'error 必须是字符串或 null' });
    }
    if (run.failureClass !== undefined && run.failureClass !== null && typeof run.failureClass !== 'string') {
      errors.push({ code: 'invalid_field_type', index, field: 'failureClass', message: 'failureClass 必须是字符串或 null' });
    }
    if (run.outcome !== undefined && (typeof run.outcome !== 'string' || !RUN_OUTCOMES.has(run.outcome))) {
      errors.push({ code: 'invalid_field_type', index, field: 'outcome', message: `outcome 非法：${String(run.outcome)}` });
    }
    if (run.dirty !== undefined && run.dirty !== null && typeof run.dirty !== 'boolean') {
      errors.push({ code: 'invalid_field_type', index, field: 'dirty', message: 'dirty 必须是布尔值或 null' });
    }
    if (run.branch !== undefined && (typeof run.branch !== 'string' || run.branch.trim() === '')) {
      errors.push({ code: 'invalid_field_type', index, field: 'branch', message: 'branch 必须是非空字符串' });
    }
    if (run.arch !== undefined && (typeof run.arch !== 'string' || run.arch.trim() === '')) {
      errors.push({ code: 'invalid_field_type', index, field: 'arch', message: 'arch 必须是非空字符串' });
    }
    if (run.recordedAt !== undefined && !isValidTimestamp(run.recordedAt)) {
      errors.push({ code: 'malformed_timestamp', index, field: 'recordedAt', message: `时间戳畸形 recordedAt=${String(run.recordedAt)}` });
    }
    if (isValidTimestamp(run.startedAt) && isValidTimestamp(run.finishedAt)
      && Date.parse(run.finishedAt) < Date.parse(run.startedAt)) {
      errors.push({ code: 'invalid_time_order', index, message: `finishedAt 早于 startedAt（index=${index}）` });
    }
  }

  // 只能在期望次数可确定时判定缺次；期望次数不可得时由 loadErrors/plan 错误 fail-closed。
  if (hasExpected) {
    for (let index = 1; index <= expectedRuns; index += 1) {
      if (!seen.has(index)) {
        errors.push({ code: 'missing_runs', index, message: `缺少第 ${index} 次记录（期望 ${expectedRuns} 次）` });
      }
    }
  }

  errors.sort((a, b) => (a.index ?? 0) - (b.index ?? 0) || String(a.code).localeCompare(String(b.code)));
  return { ok: errors.length === 0, errors, expectedRuns: hasExpected ? expectedRuns : null, runCount: runs.length };
}

export function aggregateLedger({ runs, expectedRuns, plan = null, loadErrors = [] }) {
  const safeRuns = Array.isArray(runs) ? runs.filter(run => run && typeof run === 'object') : [];
  const validation = validateLedger({ runs: Array.isArray(runs) ? runs : [], expectedRuns, plan, loadErrors });

  const sorted = [...safeRuns].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const durationsAll = [];
  const durationsPassed = [];
  const durationsFailed = [];
  const durationsQueue = [];
  const durationsRun = [];
  const queueUnknownIndexes = [];
  const queueInvalidIndexes = [];
  const runUnknownIndexes = [];
  const runInvalidIndexes = [];
  const cache = { hit: 0, miss: 0, unknown: 0, unknownIndexes: [], invalidIndexes: [] };
  const exitCodeHistogram = {};
  const failureClasses = {};
  let nonzeroExitCount = 0;

  for (const run of sorted) {
    if (typeof run.durationMs === 'number' && Number.isFinite(run.durationMs) && run.durationMs >= 0) {
      durationsAll.push(run.durationMs);
      if (run.exitCode === 0) durationsPassed.push(run.durationMs);
      else durationsFailed.push(run.durationMs);
    }
    const queue = readOptionalDuration(run, 'queueMs');
    if (queue.state === 'known') durationsQueue.push(queue.value);
    else if (queue.state === 'unknown') queueUnknownIndexes.push(run.index ?? null);
    else queueInvalidIndexes.push(run.index ?? null);
    const execution = readOptionalDuration(run, 'runMs');
    if (execution.state === 'known') durationsRun.push(execution.value);
    else if (execution.state === 'unknown') runUnknownIndexes.push(run.index ?? null);
    else runInvalidIndexes.push(run.index ?? null);
    const cacheState = readCacheStatus(run);
    if (cacheState.state === 'invalid') {
      cache.invalidIndexes.push(run.index ?? null);
    } else {
      const status = cacheState.state === 'known' ? cacheState.value : 'unknown';
      cache[status] += 1;
      if (status === 'unknown') cache.unknownIndexes.push(run.index ?? null);
    }
    if (Number.isInteger(run.exitCode)) {
      const key = String(run.exitCode);
      exitCodeHistogram[key] = (exitCodeHistogram[key] ?? 0) + 1;
      if (run.exitCode !== 0) nonzeroExitCount += 1;
    }
    const failureClass = classifyFailure(run);
    failureClasses[failureClass] = (failureClasses[failureClass] ?? 0) + 1;
  }

  const sampleCount = sorted.length;
  const passedCount = sorted.filter(run => run.exitCode === 0).length;
  const failedCount = nonzeroExitCount;
  const expected = Number.isInteger(expectedRuns) && expectedRuns >= 1 ? expectedRuns : null;
  const allPassed = validation.ok && expected !== null && sampleCount === expected && failedCount === 0;

  return {
    schema: AGGREGATE_SCHEMA,
    generatedAt: new Date().toISOString(),
    ok: validation.ok,
    validation,
    plan: plan
      ? {
        schema: plan.schema ?? PLAN_SCHEMA,
        expectedRuns: plan.expectedRuns ?? expectedRuns,
        command: plan.command ?? null,
        commit: plan.commit ?? null,
        branch: plan.branch ?? null,
        nodeVersion: plan.nodeVersion ?? null,
        platform: plan.platform ?? null,
      }
      : { expectedRuns: expected, command: null, commit: null, branch: null, nodeVersion: null, platform: null },
    summary: {
      expectedRuns: expected,
      sampleCount,
      passedCount,
      failedCount,
      nonzeroExitCount,
      missingCount: validation.errors.filter(error => error.code === 'missing_runs').length,
      duplicateCount: validation.errors.filter(error => error.code === 'duplicate_index').length,
      errorCount: validation.errors.length,
      allPassed,
      mixedOutcomes: passedCount > 0 && failedCount > 0,
      instabilityRate: sampleCount > 0 ? round(failedCount / sampleCount, 6) : null,
      exitCodeHistogram,
      failureClasses,
      queueUnknownCount: queueUnknownIndexes.length,
      queueUnknownIndexes,
      queueInvalidIndexes,
      runUnknownCount: runUnknownIndexes.length,
      runUnknownIndexes,
      runInvalidIndexes,
      cache,
    },
    durations: {
      all: summarizeDurations(durationsAll),
      passed: summarizeDurations(durationsPassed),
      failed: summarizeDurations(durationsFailed),
      queue: summarizeDurations(durationsQueue),
      run: summarizeDurations(durationsRun),
    },
    runs: sorted.map(run => ({
      index: run.index,
      exitCode: run.exitCode,
      outcome: run.outcome ?? classifyFailure(run),
      failureClass: classifyFailure(run),
      durationMs: run.durationMs,
      queueMs: readOptionalDuration(run, 'queueMs').value,
      runMs: readOptionalDuration(run, 'runMs').value,
      cacheStatus: readCacheStatus(run).value,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      commit: run.commit,
      nodeVersion: run.nodeVersion,
      platform: run.platform,
    })),
  };
}

function assertOutsideRepo(target, label) {
  if (typeof target !== 'string' || target.trim() === '') throw new UsageError(`${label} 不能为空`);
  const resolved = resolve(target);
  const rel = relative(REPO_ROOT, resolved);
  const inside = rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
  if (inside) throw new UsageError(`${label} 必须位于仓库之外：${resolved}`);
  return resolved;
}

function parsePositiveInt(value, label) {
  if (value === undefined || !/^\d+$/.test(String(value)) || Number(value) < 1) {
    throw new UsageError(`${label} 必须是正整数`);
  }
  return Number(value);
}

function parseCli(argv) {
  const command = argv[0];
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    return { subcommand: 'help' };
  }
  if (!['record', 'validate', 'aggregate'].includes(command)) {
    throw new UsageError(`未知子命令：${command}`);
  }
  const options = { subcommand: command };
  for (let i = 1; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--help' || flag === '-h') {
      options.help = true;
      continue;
    }
    if (flag === '--resume') {
      options.resume = true;
      continue;
    }
    if (['--out', '--in', '--runs', '--command', '--expected'].includes(flag)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} 需要一个值`);
      options[flag.slice(2)] = value;
      i += 1;
      continue;
    }
    throw new UsageError(`未知参数：${flag}`);
  }
  return options;
}

function usageText() {
  return [
    '用法：',
    '  node scripts/okr-local-verify-ledger.mjs record --out <仓库外目录> --runs <N> --command <命令> [--resume]',
    '  node scripts/okr-local-verify-ledger.mjs validate --in <记录目录|JSON> [--expected <N>]',
    '  node scripts/okr-local-verify-ledger.mjs aggregate --in <记录目录|JSON> [--expected <N>] [--out <仓库外JSON>]',
    '',
    '说明：record 逐次原样运行 --command（不注入跳过/缓存参数），每次落盘退出码、耗时、起止时间、commit、Node 版本、平台、架构；',
    '缺次/重复 index/退出码非 0/时间戳畸形/字段缺失均 fail-closed 非 0 退出。',
  ].join('\n');
}

async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  try {
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

function gitState() {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true,
  });
  const status = spawnSync('git', ['status', '--porcelain=v1', '--branch'], {
    cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true,
  });
  let branch = 'unknown';
  let dirty = null;
  if (status.status === 0) {
    const lines = status.stdout.split(/\r?\n/);
    const header = lines[0] ?? '';
    if (header.startsWith('## ')) {
      let rest = header.slice(3).trim();
      if (rest.startsWith('No commits yet on ')) rest = rest.slice('No commits yet on '.length);
      else if (rest.startsWith('Initial commit on ')) rest = rest.slice('Initial commit on '.length);
      else if (rest === 'HEAD (no branch)') rest = 'HEAD';
      const dots = rest.indexOf('...');
      if (dots >= 0) rest = rest.slice(0, dots);
      const space = rest.indexOf(' [');
      if (space >= 0) rest = rest.slice(0, space);
      branch = rest || 'unknown';
    }
    dirty = lines.slice(1).some(line => line.trim() !== '');
  }
  const commit = head.status === 0 ? (head.stdout.trim() || 'unknown') : 'unknown';
  return { commit, branch, dirty };
}

function runCommand(command) {
  return new Promise(resolvePromise => {
    const startedAt = new Date().toISOString();
    const startedMono = performance.now();
    let settled = false;
    const finish = (exitCode, signal, error) => {
      if (settled) return;
      settled = true;
      const durationMs = Math.max(0, round(performance.now() - startedMono, 3));
      const finishedAt = new Date().toISOString();
      resolvePromise({ startedAt, finishedAt, durationMs, exitCode, signal, error });
    };
    let child;
    try {
      child = spawn(command, {
        cwd: REPO_ROOT,
        shell: true,
        windowsHide: true,
        stdio: 'inherit',
        env: process.env,
      });
    } catch (error) {
      finish(-1, null, String(error?.message ?? error).slice(0, 300));
      return;
    }
    child.on('error', error => finish(-1, null, String(error?.message ?? error).slice(0, 300)));
    child.on('close', (code, signal) => {
      finish(Number.isInteger(code) ? code : -1, signal ?? null, null);
    });
  });
}

async function loadPlan(ledgerDir) {
  try {
    const text = await readFile(join(ledgerDir, 'plan.json'), 'utf8');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { plan: null, error: { code: 'invalid_plan', message: 'plan.json 必须是 JSON 对象' } };
    }
    if (parsed.schema !== PLAN_SCHEMA) {
      return { plan: null, error: { code: 'invalid_plan', message: `plan.json schema 非法：${String(parsed.schema)}` } };
    }
    return { plan: parsed, error: null };
  } catch (error) {
    if (error?.code === 'ENOENT') return { plan: null, error: null };
    return { plan: null, error: { code: 'invalid_plan', message: `plan.json 无法解析：${error.message}` } };
  }
}

async function loadRunDir(ledgerDir) {
  const loadErrors = [];
  const runs = [];
  const { plan, error: planError } = await loadPlan(ledgerDir);
  if (planError) {
    loadErrors.push(planError);
  } else if (!plan) {
    loadErrors.push({ code: 'missing_plan', message: '记录目录缺少 plan.json' });
  }
  let names;
  try {
    names = await readdir(ledgerDir);
  } catch (error) {
    loadErrors.push({ code: 'input_unreadable', message: `无法读取记录目录：${error.message}` });
    return { runs, plan, loadErrors };
  }
  const runFiles = names.filter(name => RUN_FILE.test(name)).sort();
  for (const name of runFiles) {
    const fileIndex = Number(RUN_FILE.exec(name)[1]);
    let parsed;
    try {
      parsed = JSON.parse(await readFile(join(ledgerDir, name), 'utf8'));
    } catch (error) {
      loadErrors.push({ code: 'invalid_json', index: fileIndex, message: `${name} 不是合法 JSON：${error.message}` });
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      loadErrors.push({ code: 'invalid_json', index: fileIndex, message: `${name} 不是 JSON 对象` });
      continue;
    }
    if (parsed.index !== fileIndex) {
      loadErrors.push({
        code: 'index_filename_mismatch',
        index: fileIndex,
        message: `${name} 文件名 index=${fileIndex} 与记录 index=${String(parsed.index)} 不一致`,
      });
    }
    runs.push(parsed);
  }
  return { runs, plan, loadErrors };
}

async function loadInput(inputPath) {
  const resolved = resolve(inputPath);
  let info;
  try {
    info = await stat(resolved);
  } catch (error) {
    return { runs: [], plan: null, loadErrors: [{ code: 'input_unreadable', message: `无法读取输入：${error.message}` }], kind: 'missing' };
  }
  if (info.isDirectory()) {
    const { runs, plan, loadErrors } = await loadRunDir(resolved);
    return { runs, plan, loadErrors, kind: 'directory' };
  }
  try {
    const parsed = JSON.parse(await readFile(resolved, 'utf8'));
    if (Array.isArray(parsed)) {
      return { runs: parsed, plan: null, loadErrors: [], kind: 'json-array' };
    }
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.runs)) {
      if (parsed.plan !== undefined && (!parsed.plan || typeof parsed.plan !== 'object' || Array.isArray(parsed.plan))) {
        return {
          runs: parsed.runs,
          plan: null,
          loadErrors: [{ code: 'invalid_input', message: '输入 JSON 的 plan 必须是对象' }],
          kind: 'json-invalid-plan',
        };
      }
      const expectedRuns = parsed.expectedRuns ?? parsed.plan?.expectedRuns ?? parsed.meta?.expectedRuns;
      const plan = parsed.plan
        ? { ...(expectedRuns !== undefined ? { expectedRuns } : {}), ...parsed.plan }
        : (expectedRuns !== undefined ? { expectedRuns } : null);
      return { runs: parsed.runs, plan, loadErrors: [], kind: 'json-object' };
    }
    return {
      runs: [],
      plan: null,
      loadErrors: [{ code: 'invalid_input', message: 'JSON 必须是记录数组或包含 runs 数组的对象' }],
      kind: 'json-invalid',
    };
  } catch (error) {
    return {
      runs: [],
      plan: null,
      loadErrors: [{ code: 'invalid_json', message: `输入 JSON 无法解析：${error.message}` }],
      kind: 'json-invalid',
    };
  }
}

function resolveExpected({ plan, explicitExpected, loadErrors = [] }) {
  const parsedExplicit = explicitExpected === undefined ? null : parsePositiveInt(explicitExpected, '--expected');
  if (parsedExplicit !== null) return { expectedRuns: parsedExplicit, plan };
  if (plan) {
    const planExpected = plan.expectedRuns;
    return { expectedRuns: Number.isInteger(planExpected) && planExpected >= 1 ? planExpected : null, plan };
  }
  if (loadErrors.some(error => error.code === 'missing_plan' || error.code === 'invalid_plan')) {
    return { expectedRuns: null, plan: null };
  }
  throw new UsageError('缺少期望次数：请提供 --expected 或在 plan.json/输入 JSON 中写入 expectedRuns');
}

async function recordCommand(options) {
  const outDir = assertOutsideRepo(options.out, '--out');
  await mkdir(outDir, { recursive: true });
  const { plan: existingPlan, error: planError } = await loadPlan(outDir);
  if (planError) {
    console.error(`[local-verify-ledger] ${planError.message}`);
    return 1;
  }

  let plan = existingPlan;
  let runs = [];
  let startIndex = 1;

  if (plan) {
    if (!options.resume) {
      throw new UsageError('目标目录已存在记录；续跑请显式传入 --resume');
    }
    if (options.runs !== undefined) {
      const requestedRuns = parsePositiveInt(options.runs, '--runs');
      if (requestedRuns < plan.expectedRuns) {
        throw new UsageError(`续跑 --runs=${requestedRuns} 不能小于已登记计划 expectedRuns=${plan.expectedRuns}`);
      }
      if (requestedRuns > plan.expectedRuns) {
        plan = { ...plan, expectedRuns: requestedRuns, updatedAt: new Date().toISOString() };
        await writeJsonAtomic(join(outDir, 'plan.json'), plan);
      }
    }
    if (options.command !== undefined && options.command !== plan.command) {
      throw new UsageError('续跑 --command 与计划记录的命令不一致');
    }
    const existing = await loadRunDir(outDir);
    if (existing.loadErrors.length > 0) {
      const validation = validateLedger({
        runs: existing.runs, expectedRuns: plan.expectedRuns, plan, loadErrors: existing.loadErrors,
      });
      console.error(JSON.stringify(validation, null, 2));
      return 1;
    }
    const indices = existing.runs.map(run => run.index).sort((a, b) => a - b);
    if (existing.runs.length > 0) {
      const partialExpected = existing.runs.length;
      const partialPlan = { ...plan, expectedRuns: partialExpected };
      const partial = validateLedger({ runs: existing.runs, expectedRuns: partialExpected, plan: partialPlan });
      const structuralErrors = partial.errors.filter(error => error.code !== 'nonzero_exit');
      if (structuralErrors.length > 0) {
        console.error(JSON.stringify({ ok: false, errors: structuralErrors }, null, 2));
        return 1;
      }
    }
    runs = existing.runs;
    startIndex = indices.length + 1;
    if (startIndex > plan.expectedRuns) {
      console.log(JSON.stringify({
        ok: true, completed: true, expectedRuns: plan.expectedRuns, recordedRuns: indices.length, newRuns: 0,
      }));
      return 0;
    }
    console.error(`[local-verify-ledger] 断点续跑：已完成 ${indices.length}/${plan.expectedRuns}，从第 ${startIndex} 次继续`);
  } else {
    if (options.runs === undefined) throw new UsageError('首次记录必须提供 --runs');
    if (typeof options.command !== 'string' || options.command.trim() === '') {
      throw new UsageError('首次记录必须提供 --command（例如 --command "pnpm run verify"）');
    }
    const existingNames = (await readdir(outDir)).filter(name => RUN_FILE.test(name));
    if (existingNames.length > 0) {
      throw new UsageError('目标目录存在无 plan.json 的孤立 run 文件，拒绝覆盖');
    }
    const expectedRuns = parsePositiveInt(options.runs, '--runs');
    plan = {
      schema: PLAN_SCHEMA,
      expectedRuns,
      command: options.command,
      createdAt: new Date().toISOString(),
      ...gitState(),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    };
    await writeJsonAtomic(join(outDir, 'plan.json'), plan);
  }

  const command = plan.command;
  let newlyRecorded = 0;
  for (let index = startIndex; index <= plan.expectedRuns; index += 1) {
    console.error(`[local-verify-ledger] run ${index}/${plan.expectedRuns}: ${command}`);
    const result = await runCommand(command);
    const git = gitState();
    const failureClass = classifyFailure(result);
    const record = {
      schema: RUN_SCHEMA,
      index,
      command,
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
      durationMs: result.durationMs,
      exitCode: result.exitCode,
      signal: result.signal,
      outcome: failureClass === 'passed' ? 'passed' : (result.signal ? 'signaled' : (result.error ? 'spawn_error' : 'failed')),
      failureClass: failureClass === 'passed' ? null : failureClass,
      error: result.error,
      commit: git.commit,
      dirty: git.dirty,
      branch: git.branch,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      recordedAt: new Date().toISOString(),
    };
    runs.push(record);
    const fileName = `run-${String(index).padStart(3, '0')}.json`;
    await writeJsonAtomic(join(outDir, fileName), record);
    newlyRecorded += 1;
    console.error(`[local-verify-ledger] run ${index}/${plan.expectedRuns} exit=${record.exitCode} durationMs=${record.durationMs}`);
  }

  console.log(JSON.stringify({
    ok: true,
    completed: runs.length === plan.expectedRuns,
    expectedRuns: plan.expectedRuns,
    recordedRuns: runs.length,
    newRuns: newlyRecorded,
    failedRuns: runs.filter(run => run.exitCode !== 0).length,
  }));
  return 0;
}

function unreadableAggregate(loadErrors) {
  return {
    schema: AGGREGATE_SCHEMA,
    generatedAt: new Date().toISOString(),
    ok: false,
    validation: { ok: false, errors: loadErrors, expectedRuns: null, runCount: 0 },
    plan: null,
    summary: {
      expectedRuns: null,
      sampleCount: 0,
      passedCount: 0,
      failedCount: 0,
      nonzeroExitCount: 0,
      missingCount: 0,
      duplicateCount: 0,
      errorCount: loadErrors.length,
      allPassed: false,
      mixedOutcomes: false,
      instabilityRate: null,
      exitCodeHistogram: {},
      failureClasses: {},
      queueUnknownCount: 0,
      queueUnknownIndexes: [],
      queueInvalidIndexes: [],
      runUnknownCount: 0,
      runUnknownIndexes: [],
      runInvalidIndexes: [],
      cache: { hit: 0, miss: 0, unknown: 0, unknownIndexes: [], invalidIndexes: [] },
    },
    durations: {
      all: summarizeDurations([]),
      passed: summarizeDurations([]),
      failed: summarizeDurations([]),
      queue: summarizeDurations([]),
      run: summarizeDurations([]),
    },
    runs: [],
  };
}

async function validateCommand(options) {
  if (!options.in) throw new UsageError('validate 需要 --in');
  const loaded = await loadInput(options.in);
  if (loaded.loadErrors.some(error => error.code === 'input_unreadable')) {
    const validation = { errors: loaded.loadErrors, expectedRuns: null, runCount: 0, ok: false };
    console.log(JSON.stringify({ schema: VALIDATION_SCHEMA, ...validation }, null, 2));
    return 1;
  }
  const { expectedRuns, plan } = resolveExpected({
    plan: loaded.plan, explicitExpected: options.expected, loadErrors: loaded.loadErrors,
  });
  const validation = validateLedger({
    runs: loaded.runs, expectedRuns, plan, loadErrors: loaded.loadErrors,
  });
  console.log(JSON.stringify({ schema: VALIDATION_SCHEMA, ...validation }, null, 2));
  return validation.ok ? 0 : 1;
}

async function aggregateCommand(options) {
  if (!options.in) throw new UsageError('aggregate 需要 --in');
  const outPath = options.out === undefined ? null : assertOutsideRepo(options.out, '--out');
  const loaded = await loadInput(options.in);
  if (loaded.loadErrors.some(error => error.code === 'input_unreadable')) {
    const aggregated = unreadableAggregate(loaded.loadErrors);
    if (outPath) await writeJsonAtomic(outPath, aggregated);
    console.log(JSON.stringify(aggregated, null, 2));
    return 1;
  }
  const { expectedRuns, plan } = resolveExpected({
    plan: loaded.plan, explicitExpected: options.expected, loadErrors: loaded.loadErrors,
  });
  const aggregated = aggregateLedger({
    runs: loaded.runs, expectedRuns, plan, loadErrors: loaded.loadErrors,
  });
  if (outPath) {
    await writeJsonAtomic(outPath, aggregated);
    console.log(JSON.stringify({
      ok: aggregated.ok,
      expectedRuns: aggregated.summary.expectedRuns,
      sampleCount: aggregated.summary.sampleCount,
      passedCount: aggregated.summary.passedCount,
      failedCount: aggregated.summary.failedCount,
      instabilityRate: aggregated.summary.instabilityRate,
      p50Ms: aggregated.durations.all.p50Ms,
      p95Ms: aggregated.durations.all.p95Ms,
      errors: aggregated.validation.errors.length,
    }));
  } else {
    console.log(JSON.stringify(aggregated, null, 2));
  }
  return aggregated.ok ? 0 : 1;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseCli(argv);
  if (options.subcommand === 'help' || options.help) {
    process.stdout.write(`${usageText()}\n`);
    return 0;
  }
  if (options.subcommand === 'record') return recordCommand(options);
  if (options.subcommand === 'validate') return validateCommand(options);
  if (options.subcommand === 'aggregate') return aggregateCommand(options);
  throw new UsageError(`未知子命令：${options.subcommand}`);
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().then(code => {
    process.exitCode = code;
  }).catch(error => {
    console.error(`[local-verify-ledger] ${error.message}`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  });
}
