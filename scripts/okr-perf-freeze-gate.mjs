#!/usr/bin/env node
// Freeze gate for AAP OKR Hub perf baseline evidence.
//
// A run may only be frozen as the Q1 formal baseline when the result JSON and
// the supervisor monitor agree that it was a formal, uncontaminated, clean run
// of the full 60 minute / 15 cold-start shape:
//   * runMode === "formal" in result, monitor and (if present) runmeta sidecar;
//   * freezeEligible === true with no freeze reasons and no contamination;
//   * the 5 GiB hard-stop / 10 GiB warn thresholds were not relaxed;
//   * the monitor's own host samples show no trailing 30 s CPU mean >= 40%,
//     recomputed with the FIXED rule below (producer-declared rules are never
//     used, and a declaration that differs from the fixed rule is a failure);
//   * every host sample carries a finite numeric hostCpuBusyPct in [0, 100]
//     (a missing/unmeasurable sample is a failure, never "no contamination"),
//     and the CPU samples span at least one 30 s window;
//   * every host sample has a valid ISO `at` timestamp that is strictly
//     increasing, tracks startedAt + elapsedSeconds*1000 within
//     SAMPLE_AT_TOLERANCE_MS, stays inside the monitor window, has no wall gap
//     above MAX_SAMPLE_GAP_SECONDS + 2*SAMPLE_AT_TOLERANCE_MS, and the samples
//     cover the result window [collectedAt, collectedAt + durationMs] within
//     WINDOW_CLOCK_TOLERANCE_MS;
//   * monitor.idleSeconds === 3600, monitor.runs === 15, result config/cold
//     start/idle agree; result durationMs >= 3600000 and >= idle sampling
//     duration; idle samples are strictly increasing, start within
//     MAX_IDLE_FIRST_SAMPLE_MS, end >= 3600000 ms and have no gap above
//     IDLE_SAMPLE_GAP_TOLERANCE_MS;
//   * monitor.schemaVersion === 4 and result.scriptVersion === 1.3.0;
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
// Non-negotiable contamination rule: the gate always recomputes with these
// values and rejects evidence whose declared rule differs.
export const FIXED_CONTAMINATION_RULE = Object.freeze({
  rollingCpuWindowSeconds: DEFAULT_WINDOW_SECONDS,
  rollingCpuMeanPct: DEFAULT_MEAN_PCT,
});
// Non-negotiable formal run shape.
export const REQUIRED_IDLE_SECONDS = 3600;
export const REQUIRED_RUNS = 15;
export const MAX_SAMPLE_GAP_SECONDS = 10;
export const MAX_FIRST_SAMPLE_SECONDS = 10;
export const WINDOW_CLOCK_TOLERANCE_MS = 5000;
export const SAMPLE_AT_TOLERANCE_MS = 2000;
export const MAX_IDLE_FIRST_SAMPLE_MS = 10000;
export const IDLE_SAMPLE_GAP_TOLERANCE_MS = 5000;
export const REQUIRED_MONITOR_SCHEMA_VERSION = 4;
export const REQUIRED_RESULT_SCRIPT_VERSION = '1.3.0';
const SCHEMA = 'aap.okr.perf-freeze-gate';

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

export function detectCpuContaminationWindows(samples, {
  windowSeconds = DEFAULT_WINDOW_SECONDS,
  meanPct = DEFAULT_MEAN_PCT,
} = {}) {
  const points = (samples ?? [])
    .map(sample => ({
      t: Number(sample?.elapsedSeconds),
      cpu: typeof sample?.hostCpuBusyPct === 'number' ? sample.hostCpuBusyPct : Number.NaN,
      at: sample?.at ?? null,
    }))
    .filter(point => Number.isFinite(point.t) && Number.isFinite(point.cpu))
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

function ruleMatchesFixed(rule) {
  if (!rule || typeof rule !== 'object') return false;
  return rule.fixed === true
    && Number(rule.rollingCpuWindowSeconds) === FIXED_CONTAMINATION_RULE.rollingCpuWindowSeconds
    && Number(rule.rollingCpuMeanPct) === FIXED_CONTAMINATION_RULE.rollingCpuMeanPct;
}

function isFiniteCpuPct(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

function validateRunShape({ result, monitor, add }) {
  if (monitor.idleSeconds !== REQUIRED_IDLE_SECONDS) add('monitor_idle_seconds_not_3600');
  if (monitor.runs !== REQUIRED_RUNS) add('monitor_runs_not_15');
  if (result.config?.idleSeconds !== REQUIRED_IDLE_SECONDS) add('result_idle_seconds_not_3600');
  if (result.config?.runs !== REQUIRED_RUNS) add('result_runs_not_15');
  if (result.coldStart?.attempts !== REQUIRED_RUNS) add('result_cold_start_attempts_not_15');

  const shape = {
    firstSampleSeconds: null,
    lastSampleSeconds: null,
    maxGapSeconds: null,
    sampleCount: 0,
    cpuSampleCount: 0,
    cpuUnavailableSampleCount: 0,
    sampleAtDriftMaxMs: null,
  };

  const startedAt = Date.parse(monitor.startedAt ?? '');
  const finishedAt = Date.parse(monitor.finishedAt ?? '');
  const collectedAt = Date.parse(result.collectedAt ?? '');
  const durationMs = Number(result.durationMs);
  const clockOk = Number.isFinite(startedAt) && Number.isFinite(finishedAt)
    && Number.isFinite(collectedAt) && Number.isFinite(durationMs);

  // Result-level duration must cover the full idle window and agree with idle sampling.
  const idle = result.idle;
  const idleDurationMs = Number(idle?.actualSamplingDurationMs);
  if (!(Number.isFinite(durationMs) && durationMs >= REQUIRED_IDLE_SECONDS * 1000)) add('result_duration_too_short');
  if (!(Number.isFinite(durationMs) && Number.isFinite(idleDurationMs) && durationMs >= idleDurationMs)) {
    add('result_duration_shorter_than_idle');
  }

  if (!idle || typeof idle !== 'object') {
    add('result_idle_missing');
  } else {
    if (idle.completed !== true) add('result_idle_not_completed');
    if (idle.durationSeconds !== REQUIRED_IDLE_SECONDS) add('result_idle_duration_not_3600');
    if (!(idleDurationMs >= REQUIRED_IDLE_SECONDS * 1000)) add('result_idle_sampling_too_short');
    const idleSamples = Array.isArray(idle.samples) ? idle.samples : [];
    if (idleSamples.length === 0) {
      add('result_idle_samples_missing');
    } else {
      let minIdle = Number.POSITIVE_INFINITY;
      let maxIdle = Number.NEGATIVE_INFINITY;
      let previousIdle = Number.NEGATIVE_INFINITY;
      let maxIdleGapMs = 0;
      let idleTimesIncreasing = true;
      let invalidIdleTimes = false;
      for (const sample of idleSamples) {
        const elapsedMs = Number(sample?.elapsedMs);
        if (!Number.isFinite(elapsedMs)) {
          invalidIdleTimes = true;
          continue;
        }
        minIdle = Math.min(minIdle, elapsedMs);
        maxIdle = Math.max(maxIdle, elapsedMs);
        if (!(elapsedMs > previousIdle)) {
          idleTimesIncreasing = false;
        } else if (Number.isFinite(previousIdle)) {
          maxIdleGapMs = Math.max(maxIdleGapMs, elapsedMs - previousIdle);
        }
        previousIdle = elapsedMs;
      }
      if (invalidIdleTimes) add('result_idle_sample_times_invalid');
      if (!idleTimesIncreasing) add('result_idle_sample_times_not_increasing');
      if (!(minIdle <= MAX_IDLE_FIRST_SAMPLE_MS)) add('result_idle_first_sample_too_late');
      if (!(maxIdle >= REQUIRED_IDLE_SECONDS * 1000)) add('result_idle_samples_not_covering_window');
      if (maxIdleGapMs > IDLE_SAMPLE_GAP_TOLERANCE_MS) add('result_idle_sample_gap_exceeds_tolerance');
      if (Number(idle.sampleCount) !== idleSamples.length) add('result_idle_sample_count_mismatch');
    }
  }

  const samples = Array.isArray(monitor.samples) ? monitor.samples : [];
  if (samples.length > 0) {
    const elapsedList = [];
    const atList = [];
    const cpuTimes = [];
    let cpuInvalidCount = 0;
    for (const sample of samples) {
      const elapsed = Number(sample?.elapsedSeconds);
      if (Number.isFinite(elapsed)) elapsedList.push(elapsed);
      else add('monitor_sample_times_invalid');
      if (isFiniteCpuPct(sample?.hostCpuBusyPct)) {
        if (Number.isFinite(elapsed)) cpuTimes.push(elapsed);
      } else {
        cpuInvalidCount += 1;
      }
      const at = Date.parse(sample?.at ?? '');
      if (Number.isFinite(at)) atList.push(at);
      else add('monitor_sample_at_invalid');
    }
    shape.sampleCount = samples.length;
    shape.cpuSampleCount = samples.length - cpuInvalidCount;
    shape.cpuUnavailableSampleCount = cpuInvalidCount;
    if (cpuInvalidCount > 0) add('monitor_cpu_samples_invalid');

    if (elapsedList.length === samples.length) {
      const sorted = [...elapsedList].sort((a, b) => a - b);
      shape.firstSampleSeconds = sorted[0];
      shape.lastSampleSeconds = sorted[sorted.length - 1];
      let maxGap = 0;
      for (let index = 1; index < sorted.length; index += 1) {
        maxGap = Math.max(maxGap, sorted[index] - sorted[index - 1]);
      }
      shape.maxGapSeconds = maxGap;
      if (sorted[0] > MAX_FIRST_SAMPLE_SECONDS) add('monitor_first_sample_too_late');
      if (sorted[sorted.length - 1] < REQUIRED_IDLE_SECONDS) add('monitor_samples_not_covering_window');
      if (maxGap > MAX_SAMPLE_GAP_SECONDS) add('monitor_sample_gap_exceeds_tolerance');
    }

    // CPU samples must span at least one fixed rolling window.
    if (cpuTimes.length < 2) {
      add('monitor_cpu_coverage_insufficient');
    } else {
      const minCpu = Math.min(...cpuTimes);
      const maxCpu = Math.max(...cpuTimes);
      if (maxCpu - minCpu < FIXED_CONTAMINATION_RULE.rollingCpuWindowSeconds - 1e-9) {
        add('monitor_cpu_coverage_insufficient');
      }
    }

    if (atList.length === samples.length) {
      let notIncreasing = false;
      let minAt = Number.POSITIVE_INFINITY;
      let maxAt = Number.NEGATIVE_INFINITY;
      let maxDriftMs = 0;
      let maxWallGapMs = 0;
      let previousAt = Number.NEGATIVE_INFINITY;
      for (let index = 0; index < atList.length; index += 1) {
        const at = atList[index];
        if (!(at > previousAt)) {
          notIncreasing = true;
        } else if (Number.isFinite(previousAt)) {
          maxWallGapMs = Math.max(maxWallGapMs, at - previousAt);
        }
        previousAt = at;
        minAt = Math.min(minAt, at);
        maxAt = Math.max(maxAt, at);
        if (clockOk && elapsedList.length === samples.length) {
          maxDriftMs = Math.max(maxDriftMs, Math.abs(at - (startedAt + elapsedList[index] * 1000)));
        }
      }
      shape.sampleAtDriftMaxMs = round3(maxDriftMs);
      if (notIncreasing) add('monitor_sample_at_not_increasing');
      if (clockOk) {
        if (maxDriftMs > SAMPLE_AT_TOLERANCE_MS) add('monitor_sample_at_drift_exceeds_tolerance');
        if (minAt < startedAt - WINDOW_CLOCK_TOLERANCE_MS || maxAt > finishedAt + WINDOW_CLOCK_TOLERANCE_MS) {
          add('monitor_sample_at_outside_window');
        }
        if (elapsedList.length === samples.length
          && maxWallGapMs > MAX_SAMPLE_GAP_SECONDS * 1000 + 2 * SAMPLE_AT_TOLERANCE_MS) {
          add('monitor_sample_at_gap_exceeds_tolerance');
        }
        if (Number.isFinite(collectedAt) && Number.isFinite(durationMs)) {
          const resultEnd = collectedAt + durationMs;
          if (minAt > collectedAt + WINDOW_CLOCK_TOLERANCE_MS
            || maxAt < resultEnd - WINDOW_CLOCK_TOLERANCE_MS) {
            add('monitor_samples_not_covering_result_window');
          }
        }
      }
    }
  }

  if (!clockOk) {
    add('window_clock_missing');
  } else {
    if (finishedAt - startedAt < REQUIRED_IDLE_SECONDS * 1000) add('monitor_window_too_short');
    const resultEnd = collectedAt + durationMs;
    if (collectedAt < startedAt - WINDOW_CLOCK_TOLERANCE_MS
      || resultEnd > finishedAt + WINDOW_CLOCK_TOLERANCE_MS) {
      add('result_window_outside_monitor_window');
    }
  }

  return shape;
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
  if (!Array.isArray(result.freezeReasons)) add('result_freeze_reasons_missing');
  else if (result.freezeReasons.length > 0) add('result_freeze_reasons');
  if (monitor.freezeEligible !== true) add('monitor_not_freeze_eligible');
  if (Array.isArray(monitor.freezeReasons) && monitor.freezeReasons.length > 0) add('monitor_freeze_reasons');
  if (!Array.isArray(monitor.freezeReasons)) add('monitor_freeze_reasons_missing');

  // 2b. Producer versions must be the ones this gate understands.
  if (monitor.schemaVersion !== REQUIRED_MONITOR_SCHEMA_VERSION) add('monitor_schema_version_not_4');
  if (typeof result.scriptVersion !== 'string') add('result_script_version_missing');
  else if (result.scriptVersion !== REQUIRED_RESULT_SCRIPT_VERSION) add('result_script_version_mismatch');

  // 3. Contamination: monitor self-report plus an independent recomputation from
  // raw samples using the FIXED rule. Producer-declared rules are never trusted;
  // a declaration that differs from the fixed rule is itself a failure.
  const contamination = monitor.contamination;
  if (!contamination || typeof contamination !== 'object') {
    add('monitor_contamination_missing');
  } else {
    if (contamination.detected !== false) add('monitor_contamination_detected');
    if (!contamination.rule || typeof contamination.rule !== 'object') add('monitor_contamination_rule_missing');
    else if (!ruleMatchesFixed(contamination.rule)) add('contamination_rule_not_fixed');
  }
  if (result.contamination?.detected === true) add('result_contamination_detected');
  if (result.contamination?.rule && !ruleMatchesFixed(result.contamination.rule)) {
    add('result_contamination_rule_not_fixed');
  }
  if (!Array.isArray(monitor.samples) || monitor.samples.length === 0) {
    add('monitor_samples_missing');
  } else {
    const windows = detectCpuContaminationWindows(monitor.samples, {
      windowSeconds: FIXED_CONTAMINATION_RULE.rollingCpuWindowSeconds,
      meanPct: FIXED_CONTAMINATION_RULE.rollingCpuMeanPct,
    });
    if (windows.length > 0) add('independent_cpu_contamination');
  }
  if (Number(monitor.summary?.warningSampleCount ?? 0) > 0) add('phys_free_warn_samples');
  if (monitor.summary?.stopTriggered === true) add('threshold_stop_triggered');

  // 3b. Run shape: a formal freeze requires the full 60 minute / 15 cold-start run.
  const shape = validateRunShape({ result, monitor, add });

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
      idleSeconds: monitor.idleSeconds ?? null,
      runs: monitor.runs ?? null,
      firstSampleSeconds: shape.firstSampleSeconds,
      lastSampleSeconds: shape.lastSampleSeconds,
      maxGapSeconds: shape.maxGapSeconds,
      cpuSampleCount: shape.cpuSampleCount,
      cpuUnavailableSampleCount: shape.cpuUnavailableSampleCount,
      sampleAtDriftMaxMs: shape.sampleAtDriftMaxMs,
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
