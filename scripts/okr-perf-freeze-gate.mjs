#!/usr/bin/env node
// Freeze gate for AAP OKR Hub perf baseline evidence.
//
// A run may only be frozen as the Q1 formal baseline when the result JSON and
// the supervisor monitor agree that it was a formal, uncontaminated, clean run:
//   * runMode === "formal" in result, monitor and (if present) runmeta sidecar;
//   * freezeEligible === true with no freeze reasons and no contamination;
//   * the 5 GiB hard-stop / 10 GiB warn thresholds were not relaxed;
//   * the monitor's own 2 s host samples show no trailing 30 s CPU mean >= 40%;
//   * the result JSON hash recorded by the monitor matches the file on disk.
//
// Exit codes: 0 eligible, 1 not eligible (fail closed), 2 usage error.
// Usage: node scripts/okr-perf-freeze-gate.mjs --prefix <evidence-prefix> [--json]
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const GIB = 1024 ** 3;
export const REQUIRED_STOP_BYTES = 5 * GIB;
export const REQUIRED_WARN_BYTES = 10 * GIB;
export const DEFAULT_WINDOW_SECONDS = 30;
export const DEFAULT_MEAN_PCT = 40;
const SCHEMA = 'aap.okr.perf-freeze-gate';

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

export function detectCpuContaminationWindows(samples, {
  windowSeconds = DEFAULT_WINDOW_SECONDS,
  meanPct = DEFAULT_MEAN_PCT,
} = {}) {
  const points = (samples ?? [])
    .filter(sample => sample && sample.hostCpuBusyPct != null && sample.elapsedSeconds != null)
    .map(sample => ({ t: Number(sample.elapsedSeconds), cpu: Number(sample.hostCpuBusyPct), at: sample.at ?? null }))
    .sort((a, b) => a.t - b.t);
  const windows = [];
  let current = null;
  let left = 0;
  let total = 0;
  for (let index = 0; index < points.length; index += 1) {
    total += points[index].cpu;
    while (left < index && points[left].t < points[index].t - windowSeconds) {
      total -= points[left].cpu;
      left += 1;
    }
    const count = index - left + 1;
    const span = points[index].t - points[left].t;
    const mean = total / count;
    const hot = span >= windowSeconds - 1e-9 && mean >= meanPct;
    if (hot) {
      if (!current) {
        current = {
          startElapsedSeconds: points[index].t,
          endElapsedSeconds: points[index].t,
          startAt: points[index].at,
          endAt: points[index].at,
          sampleCount: 0,
          maxWindowMeanCpuPct: round3(mean),
          maxCpuPct: round3(points[index].cpu),
        };
      }
      current.endElapsedSeconds = points[index].t;
      current.endAt = points[index].at;
      current.sampleCount += 1;
      current.maxWindowMeanCpuPct = Math.max(current.maxWindowMeanCpuPct, round3(mean));
      current.maxCpuPct = Math.max(current.maxCpuPct, round3(points[index].cpu));
    } else if (current) {
      windows.push(current);
      current = null;
    }
  }
  if (current) windows.push(current);
  return windows;
}

function analyzeScope(scope) {
  const text = String(scope ?? '').toLowerCase();
  const mentionsDiagnostic = text.includes('diagnostic') || text.includes('smoke') || text.includes('nonq1') || text.includes('non-q1');
  const mentionsFormal = text.includes('formal');
  return { mentionsDiagnostic, mentionsFormal };
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function evaluateFreezeEligibility({
  result,
  monitor,
  runMeta = null,
  resultBuffer = null,
}) {
  const reasons = [];
  const add = reason => { if (!reasons.includes(reason)) reasons.push(reason); };

  if (!result || typeof result !== 'object') add('result_json_invalid');
  if (!monitor || typeof monitor !== 'object') add('monitor_json_invalid');
  if (reasons.length > 0) {
    return { eligible: false, reasons, runMode: { result: null, monitor: null, runMeta: null } };
  }

  // 1. Machine-readable run mode agreement across result, monitor and sidecar.
  const resultRunMode = result.runMode ?? null;
  const monitorRunMode = monitor.runMode ?? null;
  const runMetaRunMode = runMeta?.runMode ?? null;
  if (resultRunMode !== 'formal') add(`result_run_mode_${resultRunMode ?? 'missing'}`);
  if (monitorRunMode !== 'formal') add(`monitor_run_mode_${monitorRunMode ?? 'missing'}`);
  if (resultRunMode !== null && monitorRunMode !== null && resultRunMode !== monitorRunMode) add('run_mode_mismatch');
  if (runMeta) {
    if (runMetaRunMode !== 'formal') add(`run_meta_run_mode_${runMetaRunMode ?? 'missing'}`);
    if (runMeta.freezeEligible === false) add('run_meta_freeze_ineligible');
  }
  const resultScope = analyzeScope(result.scope ?? result.label ?? '');
  const monitorScope = analyzeScope(monitor.scope);
  if (monitorRunMode === 'formal' && monitorScope.mentionsDiagnostic) add('monitor_scope_mentions_diagnostic');
  if (monitorRunMode !== 'formal' && monitorScope.mentionsFormal) add('monitor_scope_claims_formal');
  if (resultRunMode === 'formal' && resultScope.mentionsDiagnostic) add('result_scope_mentions_diagnostic');

  // 2. Freeze flags and reasons emitted by the producers.
  if (result.freezeEligible !== true) add('result_not_freeze_eligible');
  if (Array.isArray(result.freezeReasons) && result.freezeReasons.length > 0) add('result_freeze_reasons');
  if (monitor.freezeEligible !== true) add('monitor_not_freeze_eligible');
  if (Array.isArray(monitor.freezeReasons) && monitor.freezeReasons.length > 0) add('monitor_freeze_reasons');
  if (!Array.isArray(monitor.freezeReasons)) add('monitor_freeze_reasons_missing');

  // 3. Contamination: monitor self-report and an independent recomputation from raw samples.
  const contamination = monitor.contamination;
  if (!contamination || typeof contamination !== 'object') {
    add('monitor_contamination_missing');
  } else if (contamination.detected !== false) {
    add('monitor_contamination_detected');
  }
  if (!Array.isArray(monitor.samples) || monitor.samples.length === 0) {
    add('monitor_samples_missing');
  } else {
    const rule = contamination?.rule ?? {};
    const windows = detectCpuContaminationWindows(monitor.samples, {
      windowSeconds: Number(rule.rollingCpuWindowSeconds ?? DEFAULT_WINDOW_SECONDS),
      meanPct: Number(rule.rollingCpuMeanPct ?? DEFAULT_MEAN_PCT),
    });
    if (windows.length > 0) add('independent_cpu_contamination');
  }
  if (Number(monitor.summary?.warningSampleCount ?? 0) > 0) add('phys_free_warn_samples');
  if (monitor.summary?.stopTriggered === true) add('threshold_stop_triggered');

  // 4. Run completion and exit status.
  if (monitor.status !== 'completed') add(`monitor_status_${monitor.status ?? 'missing'}`);
  if (monitor.exitCode !== 0) add(`monitor_exit_code_${monitor.exitCode ?? 'missing'}`);
  if (monitor.exitCodeSource !== 'child-process') add(`monitor_exit_code_source_${monitor.exitCodeSource ?? 'missing'}`);
  if (monitor.supervisorTriggeredStop === true) add('supervisor_triggered_stop');
  if (monitor.jobObjectAttached !== true) add('job_object_not_attached');
  if (result.exitCode !== 0) add(`result_exit_code_${result.exitCode ?? 'missing'}`);
  if (result.fatalError || result.fatalErrorCode) add('result_fatal_error');

  // 5. Thresholds must still be the 5 GiB hard stop / 10 GiB warning.
  const thresholds = monitor.thresholds ?? {};
  if (thresholds.physFreeStopBelowBytes !== REQUIRED_STOP_BYTES) add('thresholds_stop_not_5gib');
  if (thresholds.physFreeWarnBelowBytes !== REQUIRED_WARN_BYTES) add('thresholds_warn_not_10gib');

  // 6. Residual processes, lease files and cleanup.
  if (result.cleanup?.attempted !== true || result.cleanup?.removed !== true || result.cleanup?.remaining !== false) {
    add('cleanup_incomplete');
  }
  if ((result.residual?.processCount ?? 0) !== 0
    || (result.residual?.alivePidsFromLastIdleSnapshot?.length ?? 0) !== 0
    || (result.residual?.leaseFilesRemaining ?? 0) !== 0) {
    add('residual_not_zero');
  }
  const processSamples = Array.isArray(monitor.processSamples) ? monitor.processSamples : [];
  if (processSamples.some(sample => sample && sample.error)) add('process_sample_errors');
  if (monitor.testOverride === true || result.testOverride === true) add('test_override_present');

  // 7. Monitor-recorded result JSON hash must match the file on disk.
  const recorded = monitor.resultJson;
  if (!recorded || typeof recorded !== 'object') {
    add('monitor_result_json_missing');
  } else if (resultBuffer) {
    if (recorded.bytes !== resultBuffer.length) add('result_json_bytes_mismatch');
    if (recorded.sha256 !== sha256(resultBuffer)) add('result_json_sha_mismatch');
  } else {
    add('result_json_buffer_missing');
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    runMode: {
      result: resultRunMode,
      monitor: monitorRunMode,
      runMeta: runMetaRunMode,
    },
    thresholds: {
      stopBytes: thresholds.physFreeStopBelowBytes ?? null,
      warnBytes: thresholds.physFreeWarnBelowBytes ?? null,
    },
    checks: {
      monitorStatus: monitor.status ?? null,
      monitorExitCode: monitor.exitCode ?? null,
      sampleCount: Array.isArray(monitor.samples) ? monitor.samples.length : 0,
      warningSampleCount: monitor.summary?.warningSampleCount ?? null,
      processSampleCount: processSamples.length,
      resultBytes: resultBuffer ? resultBuffer.length : null,
      resultSha256: resultBuffer ? sha256(resultBuffer) : null,
    },
  };
}

export async function evaluatePrefix(prefix) {
  const base = String(prefix).replace(/\.(?:json|monitor\.json|runmeta\.json)$/i, '');
  const resultPath = `${base}.json`;
  const monitorPath = `${base}.monitor.json`;
  const runMetaPath = `${base}.runmeta.json`;
  let resultBuffer = null;
  let monitor = null;
  let runMeta = null;
  const readErrors = [];
  try {
    resultBuffer = await readFile(resultPath);
  } catch (error) {
    readErrors.push(`result_json_unreadable: ${error?.code || error?.message}`);
  }
  try {
    monitor = JSON.parse(await readFile(monitorPath, 'utf8'));
  } catch (error) {
    readErrors.push(`monitor_json_unreadable: ${error?.code || error?.message}`);
  }
  try {
    runMeta = JSON.parse(await readFile(runMetaPath, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') readErrors.push(`run_meta_unreadable: ${error?.code || error?.message}`);
  }
  let result = null;
  if (resultBuffer) {
    try {
      result = JSON.parse(resultBuffer.toString('utf8'));
    } catch (error) {
      readErrors.push(`result_json_invalid: ${error?.message}`);
    }
  }
  const verdict = evaluateFreezeEligibility({ result, monitor, runMeta, resultBuffer });
  if (readErrors.length > 0) {
    verdict.eligible = false;
    for (const error of readErrors) if (!verdict.reasons.includes(error)) verdict.reasons.push(error);
  }
  return {
    schema: SCHEMA,
    schemaVersion: 1,
    prefix: base,
    evidence: { result: resultPath, monitor: monitorPath, runMeta: runMetaPath },
    ...verdict,
  };
}

export function parseArgs(argv) {
  const config = { prefix: null, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') { config.help = true; continue; }
    if (arg === '--json') { config.json = true; continue; }
    const eq = arg.indexOf('=');
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    if (flag === '--prefix') {
      const value = eq >= 0 ? arg.slice(eq + 1) : argv[++index];
      if (!value) throw new Error('--prefix requires a value');
      config.prefix = value;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return config;
}

function usage() {
  return `AAP OKR perf freeze gate (${SCHEMA}/v1)

Usage:
  node scripts/okr-perf-freeze-gate.mjs --prefix <evidence-prefix> [--json]

Reads <prefix>.json, <prefix>.monitor.json and optional <prefix>.runmeta.json.
Exit code 0: evidence is eligible to be frozen as the Q1 formal baseline.
Exit code 1: evidence is NOT eligible (diagnostic run, contamination, relaxed
             thresholds, failures, residual state, hash mismatch, ...).
Exit code 2: usage error.
`;
}

async function main() {
  const config = parseArgs(process.argv.slice(2));
  if (config.help) {
    process.stdout.write(usage());
    return 0;
  }
  if (!config.prefix) {
    process.stderr.write('error: --prefix is required\n');
    return 2;
  }
  const verdict = await evaluatePrefix(config.prefix);
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  return verdict.eligible ? 0 : 1;
}

const isDirectExecution = Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectExecution) {
  try {
    const code = await main();
    process.exitCode = typeof code === 'number' ? code : 1;
  } catch (error) {
    process.stderr.write(`okr-perf-freeze-gate error: ${String(error?.message || error)}\n`);
    process.exitCode = 2;
  }
}
