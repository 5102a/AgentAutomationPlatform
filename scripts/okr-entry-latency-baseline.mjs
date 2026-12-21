#!/usr/bin/env node
/**
 * AAP-OKR-ENTRY-LATENCY-01 (KR2.1) offline entry latency baseline.
 *
 * Measures synthetic, deterministic latency for:
 *  - desktop_task cold start and observe -> act -> verify segments against an
 *    in-process fake Computer Use helper and a loopback fake Anthropic gateway;
 *  - public entry cold/steady target calls: the real public SDK wrapper
 *    (sdk/index.mjs) with the in-memory synthetic fixture driver
 *    (sdk/synthetic-driver.mjs), an in-process CLI recipe-show adapter, and
 *    MCP JSON-RPC handleJsonRpc against a temporary state-kernel recipe.
 *
 * HOST-SAFE-01: no real desktop, real helper binary, real browser, real model,
 * external network, or real CLI child process is used. All data is synthetic.
 * Any malformed input, missing sample, failed sample, non-zero fallback,
 * cleanup residue, residual child-process resource, or invalid commit makes
 * the exit code non-zero and prevents writing the evidence file.
 */
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { runDesktopAgentTask } from '../mcp/computer_use/agent-loop.mjs';
import { createDesktopTrace } from '../mcp/computer_use/trace.mjs';
import { createAapHub } from '../mcp/hub.mjs';
import { openStateKernel } from '../mcp/shared/state-kernel.mjs';
import { createAapSdk, createSyntheticFixtureDriver, SDK_CONTRACT_VERSION, SDK_VERSION } from '../sdk/index.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');

export const DEFAULT_RUNS = 30;
export const MIN_RUNS = 30;
export const RECIPE_NAME = 'entry-latency-synthetic-recipe';
export const SDK_APP = 'synthetic-entry-latency';
export const SDK_TARGET_SELECTOR = '#synthetic-display';
export const ENTRY_LANES = Object.freeze(['sdk', 'cli', 'mcp']);
export const DESKTOP_FIELDS = Object.freeze(['coldStartMs', 'observeMs', 'actMs', 'verifyMs', 'modelMs', 'totalMs']);
export const TASK_ID = 'AAP-OKR-ENTRY-LATENCY-01';
export const TITLE = 'KR2.1 desktop_task + public entry latency offline baseline';
export const LIMITATIONS = Object.freeze([
  'Synthetic offline baseline only: uses a loopback fake Anthropic gateway and an in-process fake Computer Use helper. It is not a real-hardware, real-model, or real-desktop SLA.',
  'No real desktop helper binary, real browser, real user session, external network request, or real model call is performed.',
  'desktop_task coldStartMs measures per-sample fresh trace/state/helper-session initialization through the start of the initial observation; it is not OS process or application cold start.',
  'CLI lane is an in-process adapter mirroring the recipe-show data path (openStateKernel + getRecipe + JSON emit); no real CLI child process is spawned and the TypeScript CLI command module is not executed.',
  'SDK lane measures the real public SDK wrapper (sdk/index.mjs createAapSdk) with the in-memory synthetic fixture driver (sdk/synthetic-driver.mjs): cold includes synthetic driver/target setup + createAapSdk + bindTarget + execute read_text, steady times execute read_text on a warmed SDK binding; no real browser/desktop driver is used.',
  'CLI and MCP lanes target a seeded synthetic state-kernel recipe record read by aap_recipe show / recipe show; they do not execute desktop or browser automation.',
  'Latency values depend on host CPU, disk, antivirus, and current load; use them only for same-machine regression comparison, not cross-hardware comparisons.',
]);

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.code = 'INVALID_ARGS';
    this.exitCode = 2;
  }
}

function roundMs(value, digits = 3) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const factor = 10 ** digits;
  return Math.round(number * factor) / factor;
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? roundMs(value) : null;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isInsideRepository(targetPath) {
  const relativePath = path.relative(REPO_ROOT, targetPath);
  if (relativePath === '') return true;
  if (path.isAbsolute(relativePath)) return false;
  return relativePath !== '..' && !relativePath.startsWith(`..${path.sep}`);
}

export function nearestRankPercentile(sortedValues, p) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) {
    throw new Error('nearestRankPercentile requires a non-empty array');
  }
  if (!Number.isFinite(p) || p <= 0 || p > 100) {
    throw new Error('percentile must be a finite number in (0, 100]');
  }
  for (let index = 0; index < sortedValues.length; index += 1) {
    const current = sortedValues[index];
    if (!Number.isFinite(current) || current < 0) {
      throw new Error('nearestRankPercentile requires finite non-negative values');
    }
    if (index > 0 && current < sortedValues[index - 1]) {
      throw new Error('nearestRankPercentile requires values sorted ascending');
    }
  }
  const rank = Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1);
  return roundMs(sortedValues[rank]);
}

export function computePercentiles(values) {
  if (!Array.isArray(values)) throw new TypeError('computePercentiles requires an array');
  const excluded = [];
  const valid = [];
  values.forEach((value, index) => {
    if (value === undefined || value === null) {
      excluded.push({ index, value: null, reason: 'missing_sample_value' });
      return;
    }
    if (typeof value !== 'number') {
      excluded.push({ index, value: String(value), reason: 'non_numeric' });
      return;
    }
    if (!Number.isFinite(value)) {
      excluded.push({ index, value: String(value), reason: 'non_finite' });
      return;
    }
    if (value < 0) {
      excluded.push({ index, value, reason: 'negative' });
      return;
    }
    valid.push(value);
  });
  const sorted = [...valid].sort((a, b) => a - b);
  const mean = valid.length ? valid.reduce((sum, value) => sum + value, 0) / valid.length : null;
  return {
    sampleCount: values.length,
    validCount: valid.length,
    p50Ms: sorted.length ? nearestRankPercentile(sorted, 50) : null,
    p95Ms: sorted.length ? nearestRankPercentile(sorted, 95) : null,
    minMs: sorted.length ? roundMs(sorted[0]) : null,
    maxMs: sorted.length ? roundMs(sorted[sorted.length - 1]) : null,
    meanMs: mean === null ? null : roundMs(mean),
    excluded,
  };
}

export function summarizeSampleField(samples, field) {
  if (!Array.isArray(samples)) throw new TypeError('summarizeSampleField requires a samples array');
  const excluded = [];
  const valid = [];
  samples.forEach((sample, index) => {
    if (!isPlainObject(sample)) {
      excluded.push({ index, reason: 'malformed_sample' });
      return;
    }
    if (sample.ok !== true) {
      const reason = typeof sample.error === 'string' && sample.error.trim()
        ? `sample_failed:${sample.error}`
        : 'sample_failed';
      excluded.push({ index, reason });
      return;
    }
    const value = sample[field];
    if (value === undefined || value === null) {
      excluded.push({ index, reason: `missing_field:${field}` });
      return;
    }
    if (typeof value !== 'number') {
      excluded.push({ index, reason: `non_numeric:${field}` });
      return;
    }
    if (!Number.isFinite(value)) {
      excluded.push({ index, reason: `non_finite:${field}` });
      return;
    }
    if (value < 0) {
      excluded.push({ index, reason: `negative:${field}` });
      return;
    }
    valid.push(value);
  });
  const sorted = [...valid].sort((a, b) => a - b);
  return {
    sampleCount: samples.length,
    validCount: valid.length,
    p50Ms: sorted.length ? nearestRankPercentile(sorted, 50) : null,
    p95Ms: sorted.length ? nearestRankPercentile(sorted, 95) : null,
    minMs: sorted.length ? roundMs(sorted[0]) : null,
    maxMs: sorted.length ? roundMs(sorted[sorted.length - 1]) : null,
    excluded,
  };
}

export function parseArgs(argv = []) {
  if (!Array.isArray(argv)) throw new UsageError('argv must be an array');
  const options = {
    runs: DEFAULT_RUNS,
    outPath: null,
    analyzePath: null,
    help: false,
  };
  let runsExplicit = false;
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
    const runsArg = takeValue(index, '--runs', arg);
    if (runsArg) {
      const raw = String(runsArg.value);
      const value = Number(raw);
      if (!Number.isInteger(value) || value < MIN_RUNS) {
        throw new UsageError(`--runs must be an integer >= ${MIN_RUNS}`);
      }
      options.runs = value;
      runsExplicit = true;
      index += runsArg.consumed;
      continue;
    }
    throw new UsageError(`Unknown argument: ${arg}`);
  }
  if (options.help) return options;
  if (options.analyzePath !== null) {
    if (options.outPath !== null || runsExplicit) {
      throw new UsageError('--analyze cannot be combined with --out or --runs');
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

function compareStoredSummary(stored, recomputed, label, failures) {
  if (!isPlainObject(stored)) {
    failures.push(`${label}: missing summary`);
    return;
  }
  for (const key of ['sampleCount', 'p50Ms', 'p95Ms', 'minMs', 'maxMs']) {
    const storedValue = stored[key];
    const expected = recomputed[key];
    if (expected === null) {
      if (storedValue !== null) failures.push(`${label}: ${key} must be null`);
      continue;
    }
    if (typeof storedValue !== 'number' || !Number.isFinite(storedValue)) {
      failures.push(`${label}: ${key} must be a finite number`);
      continue;
    }
    if (Math.abs(storedValue - expected) > 1e-6) {
      failures.push(`${label}: ${key} mismatch (stored ${storedValue}, recomputed ${expected})`);
    }
  }
  if (recomputed.validCount !== recomputed.sampleCount) {
    failures.push(`${label}: ${recomputed.sampleCount - recomputed.validCount} sample(s) excluded or malformed`);
  }
}

function validateDesktopSamples(samples, runs, failures) {
  if (!Array.isArray(samples)) {
    failures.push('desktop_task.samples must be an array');
    return;
  }
  if (samples.length !== runs) {
    failures.push(`desktop_task.samples length ${samples.length} does not match runs ${runs}`);
  }
  samples.forEach((sample, index) => {
    if (!isPlainObject(sample)) {
      failures.push(`desktop_task.samples[${index}] must be an object`);
      return;
    }
    if (sample.ok !== true) failures.push(`desktop_task.samples[${index}] is not ok`);
    if (sample.error !== undefined && sample.error !== null) {
      failures.push(`desktop_task.samples[${index}] has error: ${sample.error}`);
    }
    for (const field of DESKTOP_FIELDS) {
      const value = sample[field];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        failures.push(`desktop_task.samples[${index}].${field} must be a finite non-negative number`);
      }
    }
    for (const field of ['gatewayRequests', 'modelRequests', 'helperCalls', 'axFallbacks', 'observeFusedAttempts']) {
      const value = sample[field];
      if (!Number.isInteger(value) || value < 0) {
        failures.push(`desktop_task.samples[${index}].${field} must be a non-negative integer`);
      }
    }
  });
}

function validateEntrySamples(samples, runs, label, failures) {
  if (!Array.isArray(samples)) {
    failures.push(`${label}.samples must be an array`);
    return;
  }
  if (samples.length !== runs) {
    failures.push(`${label}.samples length ${samples.length} does not match runs ${runs}`);
  }
  samples.forEach((sample, index) => {
    if (!isPlainObject(sample)) {
      failures.push(`${label}.samples[${index}] must be an object`);
      return;
    }
    if (sample.ok !== true) failures.push(`${label}.samples[${index}] is not ok`);
    if (sample.error !== undefined && sample.error !== null) {
      failures.push(`${label}.samples[${index}] has error: ${sample.error}`);
    }
    const duration = sample.durationMs;
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) {
      failures.push(`${label}.samples[${index}].durationMs must be a finite non-negative number`);
    }
  });
}

function validateDefinitions(document, failures) {
  const definitions = document.definitions;
  if (!isPlainObject(definitions)) {
    failures.push('definitions must be an object');
    return;
  }
  if (typeof definitions.percentileMethod !== 'string' || !/nearest-rank/i.test(definitions.percentileMethod)) {
    failures.push('definitions.percentileMethod must document nearest-rank');
  }
  for (const key of ['cold', 'steady', 'desktopColdStart', 'observe', 'act', 'verify', 'total']) {
    if (typeof definitions[key] !== 'string' || definitions[key].trim() === '') {
      failures.push(`definitions.${key} must be a non-empty string`);
    }
  }
}

function validateExclusions(document, failures) {
  const excluded = document.excludedSamples;
  if (!Array.isArray(excluded)) {
    failures.push('excludedSamples must be an array');
    return;
  }
  if (!Number.isInteger(document.excludedCount) || document.excludedCount < 0) {
    failures.push('excludedCount must be a non-negative integer');
  } else if (document.excludedCount !== excluded.length) {
    failures.push('excludedCount must equal excludedSamples.length');
  }
  excluded.forEach((item, index) => {
    if (!isPlainObject(item)
      || typeof item.scenario !== 'string' || item.scenario.trim() === ''
      || !Number.isInteger(item.sampleIndex) || item.sampleIndex < 0
      || typeof item.reason !== 'string' || item.reason.trim() === '') {
      failures.push(`excludedSamples[${index}] must include scenario, sampleIndex, and reason`);
    }
  });
  if (excluded.length > 0) {
    failures.push(`excluded samples present: ${excluded.length}`);
  }
}

function validateEnvironment(document, runs, failures) {
  const env = document.environment;
  if (!isPlainObject(env)) {
    failures.push('environment must be an object');
    return;
  }
  if (env.syntheticOnly !== true) failures.push('environment.syntheticOnly must be true');
  if (env.externalNetworkRequests !== 0) failures.push('environment.externalNetworkRequests must be 0');
  if (env.loopbackGatewayRequests !== runs) failures.push(`environment.loopbackGatewayRequests must equal ${runs}`);
  if (env.loopbackGatewayClosed !== true) failures.push('environment.loopbackGatewayClosed must be true');
  if (env.realDesktopHelperUsed !== false
    || env.realModelUsed !== false
    || env.realBrowserUsed !== false
    || env.realCliProcessSpawned !== false) {
    failures.push('environment real-* flags must be false');
  }
  if (env.sdkWrapperUsed !== true) failures.push('environment.sdkWrapperUsed must be true');
  if (env.sdkIndexPresent !== true) failures.push('environment.sdkIndexPresent must be true');
  if (env.sdkEntry !== 'sdk/index.mjs') failures.push('environment.sdkEntry must be sdk/index.mjs');
  if (env.sdkDriver !== 'sdk/synthetic-driver.mjs') failures.push('environment.sdkDriver must be sdk/synthetic-driver.mjs');
  if (env.sdkDriverName !== 'synthetic') failures.push('environment.sdkDriverName must be synthetic');
  if (env.sdkDriverSynthetic !== true) failures.push('environment.sdkDriverSynthetic must be true');
  if (typeof env.sdkVersion !== 'string' || env.sdkVersion.trim() === '') {
    failures.push('environment.sdkVersion must be a non-empty string');
  }
  if (typeof env.sdkContractVersion !== 'string' || env.sdkContractVersion.trim() === '') {
    failures.push('environment.sdkContractVersion must be a non-empty string');
  }
}

function validateRequestsAndFallbacks(document, runs, failures) {
  const requests = document.requests;
  const desktopSamples = document.scenarios?.desktop_task?.samples;
  let desktopSums = null;
  if (Array.isArray(desktopSamples)) {
    desktopSums = {
      gatewayRequests: 0,
      modelRequests: 0,
      helperCalls: 0,
      axFallbacks: 0,
      observeFusedAttempts: 0,
    };
    for (const sample of desktopSamples) {
      if (!isPlainObject(sample)) continue;
      for (const key of Object.keys(desktopSums)) {
        const value = sample[key];
        if (Number.isInteger(value) && value >= 0) desktopSums[key] += value;
      }
    }
  }
  if (!isPlainObject(requests)) {
    failures.push('requests must be an object');
  } else {
    const desktop = requests.desktop_task;
    if (!isPlainObject(desktop)) {
      failures.push('requests.desktop_task must be an object');
    } else {
      if (desktop.modelRequests !== runs) failures.push(`requests.desktop_task.modelRequests must equal ${runs}`);
      if (desktop.gatewayRequests !== runs) failures.push(`requests.desktop_task.gatewayRequests must equal ${runs}`);
      if (!Number.isInteger(desktop.helperCalls) || desktop.helperCalls < 0) {
        failures.push('requests.desktop_task.helperCalls must be a non-negative integer');
      }
      if (desktopSums) {
        if (desktop.modelRequests !== desktopSums.modelRequests) {
          failures.push(`requests.desktop_task.modelRequests must equal sum of desktop samples (${desktopSums.modelRequests})`);
        }
        if (desktop.gatewayRequests !== desktopSums.gatewayRequests) {
          failures.push(`requests.desktop_task.gatewayRequests must equal sum of desktop samples (${desktopSums.gatewayRequests})`);
        }
        if (desktop.helperCalls !== desktopSums.helperCalls) {
          failures.push(`requests.desktop_task.helperCalls must equal sum of desktop samples (${desktopSums.helperCalls})`);
        }
      }
    }
    const publicEntries = requests.public_entries;
    if (!isPlainObject(publicEntries)) {
      failures.push('requests.public_entries must be an object');
    } else {
      for (const lane of ENTRY_LANES) {
        const laneRequests = publicEntries[lane];
        if (!isPlainObject(laneRequests)) {
          failures.push(`requests.public_entries.${lane} must be an object`);
          continue;
        }
        if (laneRequests.cold !== runs) failures.push(`requests.public_entries.${lane}.cold must equal ${runs}`);
        if (laneRequests.steady !== runs) failures.push(`requests.public_entries.${lane}.steady must equal ${runs}`);
        if (laneRequests.total !== runs * 2) failures.push(`requests.public_entries.${lane}.total must equal ${runs * 2}`);
        if (laneRequests.warmups !== 1) failures.push(`requests.public_entries.${lane}.warmups must equal 1`);
        if (laneRequests.downstreamCalls !== 0) failures.push(`requests.public_entries.${lane}.downstreamCalls must be 0`);
        const expectedDriverCalls = lane === 'sdk' ? runs * 2 + 1 : 0;
        if (laneRequests.driverActionCalls !== expectedDriverCalls) {
          failures.push(`requests.public_entries.${lane}.driverActionCalls must equal ${expectedDriverCalls}`);
        }
        if (laneRequests.driverErrors !== 0) {
          failures.push(`requests.public_entries.${lane}.driverErrors must be 0`);
        }
        const laneScenario = document.scenarios?.public_entries?.entries?.[lane];
        if (isPlainObject(laneScenario)) {
          const scenarioRequests = laneScenario.requests;
          if (!isPlainObject(scenarioRequests)) {
            failures.push(`scenarios.public_entries.entries.${lane}.requests must be an object`);
          } else {
            for (const key of ['cold', 'steady', 'total', 'warmups', 'downstreamCalls', 'driverActionCalls', 'driverErrors']) {
              if (scenarioRequests[key] !== laneRequests[key]) {
                failures.push(`scenarios.public_entries.entries.${lane}.requests.${key} must equal requests.public_entries.${lane}.${key}`);
              }
            }
          }
        }
      }
    }
    if (requests.totalTargetCalls !== runs + ENTRY_LANES.length * runs * 2) {
      failures.push('requests.totalTargetCalls does not match expected target call count');
    }
  }

  const fallbacks = document.fallbacks;
  if (!isPlainObject(fallbacks)) {
    failures.push('fallbacks must be an object');
    return;
  }
  const desktopFallbacks = fallbacks.desktop_task;
  if (!isPlainObject(desktopFallbacks)) {
    failures.push('fallbacks.desktop_task must be an object');
  } else {
    for (const key of ['count', 'gatewayRetries', 'axFallbacks', 'observeFusedAttempts']) {
      if (!Number.isInteger(desktopFallbacks[key]) || desktopFallbacks[key] < 0) {
        failures.push(`fallbacks.desktop_task.${key} must be a non-negative integer`);
      }
    }
    const expectedCount = (desktopFallbacks.gatewayRetries || 0)
      + (desktopFallbacks.axFallbacks || 0)
      + (desktopFallbacks.observeFusedAttempts || 0);
    if (desktopFallbacks.count !== expectedCount) {
      failures.push('fallbacks.desktop_task.count must equal the sum of fallback components');
    }
    if (desktopSums) {
      const expectedGatewayRetries = Math.max(0, desktopSums.gatewayRequests - runs);
      if (desktopFallbacks.gatewayRetries !== expectedGatewayRetries) {
        failures.push(`fallbacks.desktop_task.gatewayRetries must equal ${expectedGatewayRetries} from desktop samples`);
      }
      if (desktopFallbacks.axFallbacks !== desktopSums.axFallbacks) {
        failures.push(`fallbacks.desktop_task.axFallbacks must equal sum of desktop samples (${desktopSums.axFallbacks})`);
      }
      if (desktopFallbacks.observeFusedAttempts !== desktopSums.observeFusedAttempts) {
        failures.push(`fallbacks.desktop_task.observeFusedAttempts must equal sum of desktop samples (${desktopSums.observeFusedAttempts})`);
      }
    }
  }
  const publicFallbacks = fallbacks.public_entries;
  if (!isPlainObject(publicFallbacks)) {
    failures.push('fallbacks.public_entries must be an object');
  } else {
    for (const lane of ENTRY_LANES) {
      const laneFallbacks = publicFallbacks[lane];
      if (!isPlainObject(laneFallbacks)) {
        failures.push(`fallbacks.public_entries.${lane} must be an object`);
        continue;
      }
      for (const key of ['count', 'downstreamCalls', 'retries']) {
        if (!Number.isInteger(laneFallbacks[key]) || laneFallbacks[key] !== 0) {
          failures.push(`fallbacks.public_entries.${lane}.${key} must be 0`);
        }
      }
      const laneScenario = document.scenarios?.public_entries?.entries?.[lane];
      if (isPlainObject(laneScenario)) {
        const scenarioFallbacks = laneScenario.fallbacks;
        if (!isPlainObject(scenarioFallbacks)) {
          failures.push(`scenarios.public_entries.entries.${lane}.fallbacks must be an object`);
        } else {
          for (const key of ['count', 'downstreamCalls', 'retries']) {
            if (scenarioFallbacks[key] !== laneFallbacks[key]) {
              failures.push(`scenarios.public_entries.entries.${lane}.fallbacks.${key} must equal fallbacks.public_entries.${lane}.${key}`);
            }
          }
        }
      }
    }
  }
  if (!Number.isInteger(fallbacks.total) || fallbacks.total !== 0) {
    failures.push('fallbacks.total must be 0');
  } else {
    const expectedTotal = (Number.isInteger(desktopFallbacks?.count) ? desktopFallbacks.count : 0)
      + ENTRY_LANES.reduce((sum, lane) => sum + (Number.isInteger(publicFallbacks?.[lane]?.count) ? publicFallbacks[lane].count : 0), 0);
    if (fallbacks.total !== expectedTotal) {
      failures.push('fallbacks.total must equal the sum of desktop and public entry fallbacks');
    }
  }
}

export function validateBaselineDocument(document) {
  const failures = [];
  if (!isPlainObject(document)) {
    return { ok: false, failures: ['document must be a JSON object'] };
  }
  if (document.schemaVersion !== 1) failures.push('schemaVersion must be 1');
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
  if (typeof document.node !== 'string' || document.node.trim() === '') {
    failures.push('node must be a non-empty string');
  }
  if (!Number.isInteger(document.runs) || document.runs < MIN_RUNS) {
    failures.push(`runs must be an integer >= ${MIN_RUNS}`);
  }
  const runs = Number.isInteger(document.runs) && document.runs >= MIN_RUNS ? document.runs : null;
  validateDefinitions(document, failures);
  validateExclusions(document, failures);
  if (runs !== null) validateEnvironment(document, runs, failures);

  if (!isPlainObject(document.sampleCounts)) {
    failures.push('sampleCounts must be an object');
  } else if (runs !== null) {
    const expectedCounts = {
      desktop_task: runs,
      ...Object.fromEntries(ENTRY_LANES.flatMap(lane => [[`${lane}_cold`, runs], [`${lane}_steady`, runs]])),
    };
    for (const [key, expected] of Object.entries(expectedCounts)) {
      if (document.sampleCounts[key] !== expected) {
        failures.push(`sampleCounts.${key} must equal ${expected}`);
      }
    }
  }

  if (!isPlainObject(document.percentiles)) {
    failures.push('percentiles must be an object');
  } else if (!isPlainObject(document.percentiles.desktop_task)) {
    failures.push('percentiles.desktop_task must be an object');
  }
  const scenarios = document.scenarios;
  if (!isPlainObject(scenarios)) {
    failures.push('scenarios must be an object');
  } else {
    const desktop = scenarios.desktop_task;
    if (!isPlainObject(desktop)) {
      failures.push('scenarios.desktop_task must be an object');
    } else {
      validateDesktopSamples(desktop.samples, runs ?? -1, failures);
      if (Array.isArray(desktop.samples) && isPlainObject(document.percentiles?.desktop_task)) {
        for (const field of DESKTOP_FIELDS) {
          compareStoredSummary(
            document.percentiles.desktop_task[field],
            summarizeSampleField(desktop.samples, field),
            `percentiles.desktop_task.${field}`,
            failures,
          );
        }
      }
    }
    const publicEntries = scenarios.public_entries;
    if (!isPlainObject(publicEntries) || !isPlainObject(publicEntries.entries)) {
      failures.push('scenarios.public_entries.entries must be an object');
    } else {
      for (const lane of ENTRY_LANES) {
        const laneScenario = publicEntries.entries[lane];
        if (!isPlainObject(laneScenario)) {
          failures.push(`scenarios.public_entries.entries.${lane} must be an object`);
          continue;
        }
        for (const mode of ['cold', 'steady']) {
          const series = laneScenario[mode];
          const label = `public_entries.${lane}.${mode}`;
          if (!isPlainObject(series)) {
            failures.push(`${label} must be an object`);
            continue;
          }
          validateEntrySamples(series.samples, runs ?? -1, label, failures);
          if (Array.isArray(series.samples)) {
            const recomputed = summarizeSampleField(series.samples, 'durationMs');
            compareStoredSummary(
              document.percentiles?.public_entries?.[lane]?.[mode],
              recomputed,
              `percentiles.${label}`,
              failures,
            );
            compareStoredSummary(
              series.summary,
              recomputed,
              `scenarios.${label}.summary`,
              failures,
            );
          }
        }
      }
    }
  }

  if (runs !== null) validateRequestsAndFallbacks(document, runs, failures);

  if (!isPlainObject(document.cleanup)
    || document.cleanup.ok !== true
    || document.cleanup.absent !== true
    || !Array.isArray(document.cleanup.residue) || document.cleanup.residue.length !== 0
    || !Array.isArray(document.cleanup.errors) || document.cleanup.errors.length !== 0) {
    failures.push('cleanup must report ok=true, absent=true, empty residue, and empty errors');
  }
  if (document.residualProcesses !== 0) {
    failures.push('residualProcesses must be 0');
  }
  if (!Array.isArray(document.setupErrors)) {
    failures.push('setupErrors must be an array');
  } else if (document.setupErrors.length > 0) {
    failures.push(`setup errors present: ${document.setupErrors.join('; ')}`);
  }
  if (!isPlainObject(document.gate)
    || document.gate.ok !== true
    || document.gate.exitCode !== 0
    || !Array.isArray(document.gate.failures)
    || document.gate.failures.length !== 0) {
    failures.push('gate must report ok=true, exitCode=0, and empty failures');
  }
  if (!Array.isArray(document.limitations) || document.limitations.length === 0) {
    failures.push('limitations must be a non-empty array');
  }
  return { ok: failures.length === 0, failures };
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
    error: shaProc.error ? String(shaProc.error.message || shaProc.error) : null,
  };
}

function makeLaneEnv(dataDir) {
  const env = { ...process.env, AAP_DATA_DIR: dataDir };
  for (const key of [
    'AAP_STATE_DB',
    'AAP_GATEWAY_URL',
    'AAP_GATEWAY_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'AAP_COMPUTER_USE_AUTH_TOKEN',
    'AAP_UPDATE_HOME',
    'AAP_COMPUTER_USE_CONFIG',
    'AAP_BROWSER_CONFIG',
  ]) {
    delete env[key];
  }
  return env;
}

async function seedTemplateDataDir(templateDir) {
  const env = makeLaneEnv(templateDir);
  const kernel = openStateKernel({ env });
  try {
    kernel.saveRecipe({
      name: RECIPE_NAME,
      domain: 'desktop',
      description: 'Synthetic entry latency target (offline; read-only recipe record).',
      steps: [{ op: 'read', selector: '#synthetic-display' }],
    });
    const stored = kernel.getRecipe(RECIPE_NAME);
    if (!stored || stored.name !== RECIPE_NAME) {
      throw new Error('failed to seed synthetic recipe target');
    }
  } finally {
    kernel.close();
  }
}

async function startFakeGateway() {
  let requests = 0;
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || !String(req.url || '').startsWith('/v1/messages')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        const body = JSON.parse(bodyText || '{}');
        requests += 1;
        const seq = requests;
        const model = typeof body.model === 'string' && body.model ? body.model : 'synthetic-entry-latency-model';
        const payload = {
          id: `msg_synthetic_${seq}`,
          type: 'message',
          role: 'assistant',
          model,
          content: [{
            type: 'tool_use',
            id: `toolu_synthetic_${seq}`,
            name: 'act_batch',
            input: {
              actions: [{ type: 'click', elementId: 'e1' }],
              verify: [{ title: 'Display', text: '7' }],
              finishAnswer: 'SyntheticCalc display verified as 7.',
            },
          }],
          stop_reason: 'tool_use',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  if (!port) {
    await new Promise(resolve => server.close(() => resolve()));
    throw new Error('fake gateway failed to bind loopback port');
  }
  return {
    url: `http://127.0.0.1:${port}/v1/messages`,
    getRequests: () => requests,
    isListening: () => server.listening,
    close: () => new Promise(resolve => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function createFakeHelper() {
  let displayValue = '0';
  let calls = 0;
  let observeFusedAttempts = 0;
  const actions = [];
  const callsLog = [];
  const bounds = { x: 100, y: 100, width: 320, height: 420 };
  const windowsSnapshot = () => ({
    platform: 'win32',
    windows: [{
      windowId: 501,
      pid: 101,
      appName: 'SyntheticCalc',
      title: 'SyntheticCalc',
      bounds,
      focused: true,
      sensitive: false,
    }],
    focusedApp: 'SyntheticCalc',
    focusedWindowId: 501,
    focusedPid: 101,
    cursor: { x: 145, y: 225 },
    displays: [{
      id: 1,
      bounds: { x: 0, y: 0, width: 1280, height: 800 },
      scaleFactor: 1,
      isMain: true,
    }],
  });
  const accessibilityTree = () => ({
    pid: 101,
    windowId: 501,
    appName: 'SyntheticCalc',
    windowTitle: 'SyntheticCalc',
    windowBounds: bounds,
    truncated: false,
    elements: [
      {
        id: 'e1',
        role: 'button',
        title: '7',
        value: '7',
        bounds: { x: 120, y: 200, width: 50, height: 50 },
        center: { x: 145, y: 225 },
        normX: 140,
        normY: 298,
        enabled: true,
        focused: false,
        sensitive: false,
      },
      {
        id: 'e2',
        role: 'static_text',
        title: 'Display',
        value: displayValue,
        bounds: { x: 120, y: 120, width: 280, height: 40 },
        center: { x: 260, y: 140 },
        normX: 500,
        normY: 95,
        enabled: true,
        focused: false,
        sensitive: false,
      },
    ],
  });
  const dispatch = (method, params = {}) => {
    if (method === 'health') return { ok: true, capabilities: {} };
    if (method === 'task_begin' || method === 'task_revoke' || method === 'overlay_show') return { ok: true };
    if (method === 'list_windows') return windowsSnapshot();
    if (method === 'accessibility_tree') return accessibilityTree();
    if (method === 'capture') {
      return {
        mode: params.mode === 'window' ? 'window' : 'full',
        imageWidth: 320,
        imageHeight: 420,
        logicalBounds: bounds,
        base64: TINY_PNG_BASE64,
        mimeType: 'image/png',
        ...(params.outputPath ? { path: params.outputPath } : {}),
      };
    }
    if (method === 'observe_fused') {
      observeFusedAttempts += 1;
      const err = new Error('observe_fused unsupported in fake helper');
      err.code = 'UNKNOWN_METHOD';
      throw err;
    }
    if (method === 'perform_action') {
      actions.push(params.action);
      if (params.action === 'ax_press' && params.elementId === 'e1') {
        displayValue = '7';
        return { ok: true };
      }
      if (params.action === 'click') {
        displayValue = '7';
        return { ok: true, cursor: { x: 145, y: 225 } };
      }
      return { ok: true, cursor: { x: 145, y: 225 } };
    }
    return {};
  };
  return {
    helper: {
      onEvent: () => () => {},
      async call(method, params = {}) {
        calls += 1;
        const startedAt = performance.now();
        const baseRecord = {
          method,
          action: params.action ?? null,
          elementId: params.elementId ?? null,
          startedAt,
        };
        try {
          const result = dispatch(method, params);
          callsLog.push({ ...baseRecord, endedAt: performance.now() });
          return result;
        } catch (err) {
          callsLog.push({ ...baseRecord, endedAt: performance.now(), error: err?.code || 'ERROR' });
          throw err;
        }
      },
    },
    stats: () => ({
      helperCalls: calls,
      actions: [...actions],
      displayValue,
      observeFusedAttempts,
      callsLog: callsLog.map(entry => ({ ...entry })),
    }),
  };
}

async function runDesktopSample({ sampleIndex, tempRoot, gateway }) {
  const sampleDir = path.join(tempRoot, 'desktop', `sample-${sampleIndex}`);
  const dataDir = path.join(sampleDir, 'data');
  const shotsDir = path.join(sampleDir, 'shots');
  const tracesDir = path.join(sampleDir, 'traces');
  await mkdir(dataDir, { recursive: true });
  await mkdir(shotsDir, { recursive: true });
  await mkdir(tracesDir, { recursive: true });
  const { helper, stats } = createFakeHelper();
  const timeline = [];
  const requestsBefore = gateway.getRequests();
  const sampleStart = performance.now();
  const trace = await createDesktopTrace(tracesDir, { tool: 'desktop_task' });
  const wrappedTrace = {
    ...trace,
    async record(event, data = {}) {
      timeline.push({ event, at: performance.now(), data });
      return trace.record(event, data);
    },
  };
  let result = null;
  let error = null;
  try {
    result = await runDesktopAgentTask({
      helper,
      config: {
        gatewayUrl: gateway.url,
        route: 'synthetic-entry-latency-model',
        model: 'synthetic-entry-latency-model',
        thinking: 'off',
        protocol: 'anthropic',
        screenshotRoot: shotsDir,
        stateDir: dataDir,
      },
      authToken: 'synthetic-offline-token',
      trace: wrappedTrace,
      goal: 'Click 7 and verify the synthetic Display shows 7.',
      targetApp: 'SyntheticCalc',
      background: false,
      showIndicator: false,
      maxSteps: 2,
      timeoutMs: 15_000,
    });
  } catch (err) {
    error = err;
  }
  const sampleEnd = performance.now();
  const gatewayRequests = Math.max(0, gateway.getRequests() - requestsBefore);
  const summary = trace.summarize(Math.round(sampleEnd - sampleStart));
  const observes = timeline.filter(item => item.event === 'observe');
  const actions = timeline.filter(item => item.event === 'action');
  const modelTurns = timeline.filter(item => item.event === 'model_turn');
  const batchVerifications = timeline.filter(item => item.event === 'batch_verification');
  const taskFinished = timeline.filter(item => item.event === 'task_finished');
  const axFallbacks = timeline.filter(item => item.event === 'ax_fallback_physical').length;

  const statsSnapshot = stats();
  const initialA11yCall = statsSnapshot.callsLog.find(call => call.method === 'accessibility_tree');
  const actionCall = statsSnapshot.callsLog.find(call => call.method === 'perform_action' && call.action === 'ax_press');
  const firstObserve = observes[0];
  const observeMs = firstObserve && initialA11yCall ? firstObserve.at - initialA11yCall.startedAt : null;
  const coldStartMs = initialA11yCall ? initialA11yCall.startedAt - sampleStart : null;
  const lastAction = actions.length ? actions[actions.length - 1] : null;
  const actMs = lastAction && actionCall ? lastAction.at - actionCall.startedAt : null;
  const verification = batchVerifications[0] || null;
  const verifyMs = lastAction && verification ? verification.at - lastAction.at : null;
  const modelMs = modelTurns.length
    ? modelTurns.reduce((sum, item) => sum + (Number.isFinite(Number(item.data?.durationMs)) ? Number(item.data.durationMs) : 0), 0)
    : null;
  const totalMs = taskFinished.length
    ? taskFinished[taskFinished.length - 1].at - sampleStart
    : sampleEnd - sampleStart;

  const problems = [];
  if (error) problems.push(`sample_failed:${error?.message || String(error)}`);
  if (!result || result.completed !== true) problems.push('desktop_task_not_completed');
  if (!result || result.verifiedBy !== 'batch') problems.push('desktop_task_not_batch_verified');
  if (observes.length < 2) problems.push('missing_verify_observe');
  if (batchVerifications.length !== 1 || verification?.data?.verified !== true) problems.push('batch_verification_not_true');
  if (!statsSnapshot.actions.includes('ax_press')) problems.push('missing_ax_press_action');
  if (statsSnapshot.observeFusedAttempts !== 0) problems.push('observe_fused_attempted');
  if (axFallbacks !== 0) problems.push('ax_fallback_physical');
  for (const [name, value] of [
    ['coldStartMs', coldStartMs],
    ['observeMs', observeMs],
    ['actMs', actMs],
    ['verifyMs', verifyMs],
    ['modelMs', modelMs],
    ['totalMs', totalMs],
  ]) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) problems.push(`invalid_${name}`);
  }
  const ok = problems.length === 0;
  return {
    sample: {
      index: sampleIndex,
      ok,
      coldStartMs: finiteOrNull(coldStartMs),
      observeMs: finiteOrNull(observeMs),
      actMs: finiteOrNull(actMs),
      verifyMs: finiteOrNull(verifyMs),
      modelMs: finiteOrNull(modelMs),
      totalMs: finiteOrNull(totalMs),
      gatewayRequests,
      modelRequests: Number.isInteger(result?.modelRequests) ? result.modelRequests : 0,
      helperCalls: statsSnapshot.helperCalls,
      actions: statsSnapshot.actions,
      axFallbacks,
      observeFusedAttempts: statsSnapshot.observeFusedAttempts,
      verifiedBy: result?.verifiedBy ?? null,
      error: ok ? null : problems.join('; '),
    },
    traceSummary: summary,
  };
}

function validateRecipeResult(value) {
  const recipe = value?.recipe ?? null;
  return Boolean(recipe)
    && recipe.name === RECIPE_NAME
    && Array.isArray(recipe.steps)
    && recipe.steps.length === 1;
}

function unexpectedDownstreamResponse(counter) {
  counter.count += 1;
  const payload = {
    ok: false,
    error: {
      code: 'UNEXPECTED_DOWNSTREAM',
      message: 'Synthetic entry latency target must not call downstream tools.',
    },
  };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function createSdkEntry(env) {
  const dataDir = env.AAP_DATA_DIR;
  const driver = createSyntheticFixtureDriver({ app: SDK_APP });
  const target = driver.addTarget({
    domain: 'desktop',
    app: SDK_APP,
    title: 'SyntheticCalc',
    position: { x: 100, y: 100, width: 320, height: 420 },
    fields: { [SDK_TARGET_SELECTOR]: '7' },
  });
  const meta = {
    sdkVersion: SDK_VERSION,
    sdkContractVersion: SDK_CONTRACT_VERSION,
    driverName: 'synthetic',
    driverSynthetic: true,
  };
  let sdk = null;
  let bindingId = null;
  let operationSeq = 0;
  let driverActionCalls = 0;
  let driverErrors = 0;
  const originalPerformAction = driver.performAction;
  driver.performAction = async args => {
    driverActionCalls += 1;
    const result = await originalPerformAction(args);
    if (!result || result.ok !== true) driverErrors += 1;
    return result;
  };
  return {
    implementation: 'real public SDK wrapper (sdk/index.mjs createAapSdk) + sdk/synthetic-driver.mjs in-memory synthetic desktop target; cold includes driver/target setup + createAapSdk + bindTarget + execute read_text, steady times execute read_text on a warmed binding',
    async invoke() {
      if (!sdk) {
        sdk = createAapSdk({ driver, dataDir });
        meta.sdkVersion = sdk.version;
        meta.sdkContractVersion = sdk.contractVersion;
        meta.driverName = sdk.driver?.name || 'synthetic';
        meta.driverSynthetic = Boolean(sdk.driver?.synthetic);
      }
      if (!bindingId) {
        const bound = await sdk.bindTarget({
          domain: 'desktop',
          app: SDK_APP,
          targetId: target.targetId,
          readScope: [SDK_TARGET_SELECTOR],
          writeScope: [SDK_TARGET_SELECTOR],
        });
        if (!bound?.ok || typeof bound.bindingId !== 'string' || bound.bindingId === '') {
          throw new Error(`sdk lane bindTarget failed: ${bound?.error?.code || 'UNKNOWN'}`);
        }
        bindingId = bound.bindingId;
      }
      operationSeq += 1;
      const operationId = `sdk-entry-latency-${operationSeq}`;
      const res = await sdk.execute(bindingId, {
        operationId,
        action: { type: 'read_text', selector: SDK_TARGET_SELECTOR },
      });
      if (!res?.ok || res.completed !== true || res.state !== 'completed' || res.effect !== 'not_dispatched') {
        throw new Error(`sdk lane execute failed: ${res?.error?.code || 'UNKNOWN'}`);
      }
      if (res.operationId !== operationId) throw new Error('sdk lane operationId mismatch');
      const result = res.result;
      if (!result || result.selector !== SDK_TARGET_SELECTOR || result.value !== '7') {
        throw new Error('sdk lane returned unexpected result payload');
      }
      const state = driver.getTargetState(target.targetId);
      if (!state || state.exists !== true || state.writeCount !== 0) {
        throw new Error('sdk lane read_text unexpectedly modified target state');
      }
      return res;
    },
    getDownstreamCalls: () => 0,
    getDriverActionCalls: () => driverActionCalls,
    getDriverErrors: () => driverErrors,
    getSdkMeta: () => ({ ...meta }),
    async close() {
      if (sdk) await sdk.close();
    },
  };
}

function createEntry(lane, env) {
  const counter = { count: 0 };
  if (lane === 'sdk') return createSdkEntry(env);
  if (lane === 'mcp') {
    const kernel = openStateKernel({ env });
    const hub = createAapHub({
      kernel,
      env,
      callDownstream: async () => unexpectedDownstreamResponse(counter),
    });
    return {
      implementation: 'in-process MCP JSON-RPC entry (handleJsonRpc tools/call aap_recipe show)',
      async invoke() {
        const reply = await hub.handleJsonRpc({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'aap_recipe', arguments: { op: 'show', name: RECIPE_NAME } },
        });
        if (!reply || reply.error) {
          throw new Error(`mcp lane JSON-RPC error: ${reply?.error?.code || 'UNKNOWN'}`);
        }
        if (reply.result?.isError) {
          throw new Error(`mcp lane tool error: ${reply.result?.structuredContent?.error?.code || 'UNKNOWN'}`);
        }
        const structured = reply.result?.structuredContent;
        if (!validateRecipeResult(structured)) throw new Error('mcp lane returned unexpected recipe payload');
        return structured;
      },
      getDownstreamCalls: () => counter.count,
      async close() {
        await hub.close();
      },
    };
  }
  if (lane === 'cli') {
    const kernel = openStateKernel({ env });
    let sink = '';
    return {
      implementation: 'in-process CLI recipe-show adapter (openStateKernel + getRecipe + JSON emit); no CLI child process spawned',
      async invoke() {
        const recipe = kernel.getRecipe(RECIPE_NAME);
        if (!recipe) throw new Error(`cli lane recipe not found: ${RECIPE_NAME}`);
        const payload = { ok: true, recipe };
        sink = `${JSON.stringify(payload, null, 2)}\n`;
        const parsed = JSON.parse(sink);
        if (!validateRecipeResult(parsed)) throw new Error('cli lane returned unexpected recipe payload');
        return parsed;
      },
      getDownstreamCalls: () => 0,
      async close() {
        kernel.close();
      },
    };
  }
  throw new Error(`Unknown entry lane: ${lane}`);
}

function laneImplementation(lane) {
  if (lane === 'sdk') return 'real public SDK wrapper (sdk/index.mjs createAapSdk) + sdk/synthetic-driver.mjs in-memory synthetic desktop target; cold includes driver/target setup + createAapSdk + bindTarget + execute read_text, steady times execute read_text on a warmed binding';
  if (lane === 'cli') return 'in-process CLI recipe-show adapter (openStateKernel + getRecipe + JSON emit); no CLI child process spawned';
  return 'in-process MCP JSON-RPC entry (handleJsonRpc tools/call aap_recipe show)';
}

async function runColdEntrySample({ lane, sampleIndex, templateDir, tempRoot }) {
  const sampleDir = path.join(tempRoot, 'entries', `${lane}-cold-${sampleIndex}`);
  let entry = null;
  try {
    await cp(templateDir, sampleDir, { recursive: true });
    const env = makeLaneEnv(sampleDir);
    const started = performance.now();
    entry = createEntry(lane, env);
    await entry.invoke();
    const durationMs = performance.now() - started;
    return {
      sample: { index: sampleIndex, ok: true, durationMs: roundMs(durationMs), error: null },
      downstreamCalls: entry.getDownstreamCalls(),
      driverActionCalls: entry.getDriverActionCalls?.() ?? 0,
      driverErrors: entry.getDriverErrors?.() ?? 0,
      sdkMeta: entry.getSdkMeta?.() ?? null,
    };
  } catch (err) {
    return {
      sample: { index: sampleIndex, ok: false, durationMs: null, error: String(err?.message || err) },
      downstreamCalls: entry?.getDownstreamCalls?.() ?? 0,
      driverActionCalls: entry?.getDriverActionCalls?.() ?? 0,
      driverErrors: entry?.getDriverErrors?.() ?? 0,
      sdkMeta: entry?.getSdkMeta?.() ?? null,
    };
  } finally {
    if (entry) await entry.close().catch(() => {});
  }
}

async function runSteadyEntrySamples({ lane, runs, templateDir, tempRoot }) {
  const sampleDir = path.join(tempRoot, 'entries', `${lane}-steady`);
  let entry = null;
  const samples = [];
  let downstreamCalls = 0;
  let driverActionCalls = 0;
  let driverErrors = 0;
  let sdkMeta = null;
  try {
    await cp(templateDir, sampleDir, { recursive: true });
    const env = makeLaneEnv(sampleDir);
    entry = createEntry(lane, env);
    await entry.invoke();
    for (let index = 0; index < runs; index += 1) {
      const started = performance.now();
      try {
        await entry.invoke();
        const durationMs = performance.now() - started;
        samples.push({ index, ok: true, durationMs: roundMs(durationMs), error: null });
      } catch (err) {
        samples.push({ index, ok: false, durationMs: null, error: String(err?.message || err) });
      }
    }
    downstreamCalls = entry.getDownstreamCalls();
    driverActionCalls = entry.getDriverActionCalls?.() ?? 0;
    driverErrors = entry.getDriverErrors?.() ?? 0;
    sdkMeta = entry.getSdkMeta?.() ?? null;
  } catch (err) {
    while (samples.length < runs) {
      samples.push({
        index: samples.length,
        ok: false,
        durationMs: null,
        error: `lane_setup_failed:${err?.message || err}`,
      });
    }
    downstreamCalls = entry?.getDownstreamCalls?.() ?? 0;
    driverActionCalls = entry?.getDriverActionCalls?.() ?? 0;
    driverErrors = entry?.getDriverErrors?.() ?? 0;
    sdkMeta = entry?.getSdkMeta?.() ?? null;
  } finally {
    if (entry) await entry.close().catch(() => {});
  }
  return { samples, downstreamCalls, driverActionCalls, driverErrors, sdkMeta };
}

function storedSummary(samples, field) {
  const summary = summarizeSampleField(samples, field);
  return {
    sampleCount: summary.sampleCount,
    p50Ms: summary.p50Ms,
    p95Ms: summary.p95Ms,
    minMs: summary.minMs,
    maxMs: summary.maxMs,
  };
}

async function removeTempRoot(tempRoot) {
  const cleanupErrors = [];
  let removalOk = false;
  try {
    await rm(tempRoot, { recursive: true, force: true });
    removalOk = true;
  } catch (err) {
    cleanupErrors.push({ phase: 'remove_temp_root', message: String(err?.message || err) });
  }
  let absent = false;
  let residue = [];
  try {
    await stat(tempRoot);
    try {
      residue = (await readdir(tempRoot)).sort();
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
      absent,
      residue,
      errors: cleanupErrors,
    },
    cleanupErrors,
  };
}

export async function runBaseline({ runs = DEFAULT_RUNS } = {}) {
  if (!Number.isInteger(runs) || runs < MIN_RUNS) {
    throw new UsageError(`runs must be an integer >= ${MIN_RUNS}`);
  }
  const generatedAt = new Date().toISOString();
  const commitInfo = runGitInfo();
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'aap-okr-entry-latency-'));
  const setupErrors = [];
  const excludedSamples = [];
  const desktopSamples = [];
  const entries = {};
  let sdkMeta = null;
  let gateway = null;
  let gatewayClosed = false;
  let templateDir = null;

  try {
    templateDir = path.join(tempRoot, 'template-data');
    await mkdir(templateDir, { recursive: true });
    await seedTemplateDataDir(templateDir);
    gateway = await startFakeGateway();

    for (let index = 0; index < runs; index += 1) {
      try {
        const { sample } = await runDesktopSample({ sampleIndex: index, tempRoot, gateway });
        desktopSamples.push(sample);
        if (!sample.ok) {
          excludedSamples.push({ scenario: 'desktop_task', sampleIndex: index, reason: sample.error || 'sample_failed' });
        }
      } catch (err) {
        const sample = {
          index,
          ok: false,
          coldStartMs: null,
          observeMs: null,
          actMs: null,
          verifyMs: null,
          modelMs: null,
          totalMs: null,
          gatewayRequests: 0,
          modelRequests: 0,
          helperCalls: 0,
          actions: [],
          axFallbacks: 0,
          observeFusedAttempts: 0,
          verifiedBy: null,
          error: `sample_failed:${err?.message || String(err)}`,
        };
        desktopSamples.push(sample);
        excludedSamples.push({ scenario: 'desktop_task', sampleIndex: index, reason: sample.error });
      }
    }

    for (const lane of ENTRY_LANES) {
      const coldSamples = [];
      let coldDownstreamCalls = 0;
      let coldDriverActionCalls = 0;
      let coldDriverErrors = 0;
      for (let index = 0; index < runs; index += 1) {
        const result = await runColdEntrySample({ lane, sampleIndex: index, templateDir, tempRoot });
        coldSamples.push(result.sample);
        coldDownstreamCalls += result.downstreamCalls;
        coldDriverActionCalls += result.driverActionCalls || 0;
        coldDriverErrors += result.driverErrors || 0;
        if (!sdkMeta && result.sdkMeta) sdkMeta = result.sdkMeta;
        if (!result.sample.ok) {
          excludedSamples.push({
            scenario: `public_entries.${lane}.cold`,
            sampleIndex: index,
            reason: result.sample.error || 'sample_failed',
          });
        }
      }
      const steadyResult = await runSteadyEntrySamples({ lane, runs, templateDir, tempRoot });
      if (!sdkMeta && steadyResult.sdkMeta) sdkMeta = steadyResult.sdkMeta;
      for (const sample of steadyResult.samples) {
        if (!sample.ok) {
          excludedSamples.push({
            scenario: `public_entries.${lane}.steady`,
            sampleIndex: sample.index,
            reason: sample.error || 'sample_failed',
          });
        }
      }
      const downstreamCalls = coldDownstreamCalls + steadyResult.downstreamCalls;
      const driverActionCalls = coldDriverActionCalls + (steadyResult.driverActionCalls || 0);
      const driverErrors = coldDriverErrors + (steadyResult.driverErrors || 0);
      entries[lane] = {
        implementation: laneImplementation(lane),
        cold: {
          samples: coldSamples,
          summary: storedSummary(coldSamples, 'durationMs'),
        },
        steady: {
          samples: steadyResult.samples,
          summary: storedSummary(steadyResult.samples, 'durationMs'),
        },
        requests: {
          cold: runs,
          steady: runs,
          total: runs * 2,
          warmups: 1,
          downstreamCalls,
          driverActionCalls,
          driverErrors,
        },
        fallbacks: {
          count: downstreamCalls,
          downstreamCalls,
          retries: 0,
        },
      };
    }
  } catch (err) {
    setupErrors.push(String(err?.stack || err?.message || err));
  } finally {
    if (gateway) {
      try {
        await gateway.close();
        gatewayClosed = !gateway.isListening();
      } catch (err) {
        setupErrors.push(`close_fake_gateway:${err?.message || err}`);
      }
    }
  }

  const { cleanup } = await removeTempRoot(tempRoot);
  const residual = inspectResidualProcesses();

  for (const lane of ENTRY_LANES) {
    if (!entries[lane]) {
      entries[lane] = {
        implementation: laneImplementation(lane),
        cold: { samples: [], summary: storedSummary([], 'durationMs') },
        steady: { samples: [], summary: storedSummary([], 'durationMs') },
        requests: {
          cold: 0,
          steady: 0,
          total: 0,
          warmups: 0,
          downstreamCalls: 0,
          driverActionCalls: 0,
          driverErrors: 0,
        },
        fallbacks: { count: 0, downstreamCalls: 0, retries: 0 },
      };
    }
  }

  const desktopModelRequests = desktopSamples.reduce((sum, sample) => sum + (Number.isInteger(sample.modelRequests) ? sample.modelRequests : 0), 0);
  const desktopGatewayRequests = desktopSamples.reduce((sum, sample) => sum + (Number.isInteger(sample.gatewayRequests) ? sample.gatewayRequests : 0), 0);
  const desktopHelperCalls = desktopSamples.reduce((sum, sample) => sum + (Number.isInteger(sample.helperCalls) ? sample.helperCalls : 0), 0);
  const gatewayRetries = Math.max(0, desktopGatewayRequests - runs);
  const axFallbacks = desktopSamples.reduce((sum, sample) => sum + (Number.isInteger(sample.axFallbacks) ? sample.axFallbacks : 0), 0);
  const observeFusedAttempts = desktopSamples.reduce((sum, sample) => sum + (Number.isInteger(sample.observeFusedAttempts) ? sample.observeFusedAttempts : 0), 0);
  const desktopFallbacks = {
    count: gatewayRetries + axFallbacks + observeFusedAttempts,
    gatewayRetries,
    axFallbacks,
    observeFusedAttempts,
  };

  const publicRequests = Object.fromEntries(ENTRY_LANES.map(lane => [lane, entries[lane].requests]));
  const publicFallbacks = Object.fromEntries(ENTRY_LANES.map(lane => [lane, entries[lane].fallbacks]));
  const totalTargetCalls = desktopSamples.length
    + ENTRY_LANES.reduce((sum, lane) => sum + (entries[lane].requests?.total || 0), 0);
  const totalFallbacks = desktopFallbacks.count
    + ENTRY_LANES.reduce((sum, lane) => sum + (entries[lane].fallbacks?.count || 0), 0);

  const sampleCounts = {
    desktop_task: desktopSamples.length,
    ...Object.fromEntries(ENTRY_LANES.flatMap(lane => [
      [`${lane}_cold`, entries[lane].cold.samples.length],
      [`${lane}_steady`, entries[lane].steady.samples.length],
    ])),
  };

  const payload = {
    schemaVersion: 1,
    taskId: TASK_ID,
    title: TITLE,
    generatedAt,
    commit: commitInfo.sha,
    commitInfo,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    runs,
    environment: {
      syntheticOnly: true,
      externalNetworkRequests: 0,
      loopbackGatewayRequests: desktopGatewayRequests,
      loopbackGatewayClosed: gatewayClosed,
      realDesktopHelperUsed: false,
      realModelUsed: false,
      realBrowserUsed: false,
      realCliProcessSpawned: false,
      sdkWrapperUsed: true,
      sdkIndexPresent: existsSync(path.join(REPO_ROOT, 'sdk', 'index.mjs')),
      sdkEntry: 'sdk/index.mjs',
      sdkDriver: 'sdk/synthetic-driver.mjs',
      sdkDriverName: sdkMeta?.driverName ?? 'synthetic',
      sdkDriverSynthetic: sdkMeta ? Boolean(sdkMeta.driverSynthetic) : true,
      sdkVersion: sdkMeta?.sdkVersion ?? SDK_VERSION,
      sdkContractVersion: sdkMeta?.sdkContractVersion ?? SDK_CONTRACT_VERSION,
    },
    sampleCounts,
    definitions: {
      percentileMethod: 'nearest-rank: sorted[ceil(p/100 * n) - 1], no interpolation',
      cold: 'desktop_task: fresh per-sample trace/state/screenshot directory and fresh fake helper session, one synthetic desktop_task run; SDK lane: fresh synthetic driver/target setup + createAapSdk + bindTarget + execute read_text on a fresh temporary AAP_DATA_DIR copy per sample; CLI/MCP lanes: fresh copy of the seeded temporary AAP_DATA_DIR and a fresh state-kernel/entry instance per sample, one target call timed from entry creation through validated result.',
      steady: 'public entries: one warmed entry instance per lane on a fresh copy of the seeded AAP_DATA_DIR; SDK lane: after one untimed bindTarget + execute read_text warm-up, each timed sample is one execute read_text call on the same SDK binding with a unique operationId; CLI/MCP lanes: after one untimed warm-up target call, each timed sample is one target call on the same instance.',
      desktopColdStart: 'sample start to the start of the first fake helper accessibility_tree call (trace init, fake helper health/task_begin, and target window resolution).',
      observe: 'initial observation segment: from the first fake helper accessibility_tree call start to the observe trace event (includes accessibility_tree and capture).',
      act: 'action segment: from the fake helper perform_action ax_press call start to the action trace event.',
      verify: 'verification segment: from the action trace event to the batch_verification trace event (post-action observation and exact accessibility result check).',
      total: 'sample start to the task_finished trace event.',
    },
    excludedSamples,
    excludedCount: excludedSamples.length,
    percentiles: {
      desktop_task: Object.fromEntries(DESKTOP_FIELDS.map(field => [field, storedSummary(desktopSamples, field)])),
      public_entries: Object.fromEntries(ENTRY_LANES.map(lane => [lane, {
        cold: storedSummary(entries[lane].cold.samples, 'durationMs'),
        steady: storedSummary(entries[lane].steady.samples, 'durationMs'),
      }])),
    },
    requests: {
      desktop_task: {
        modelRequests: desktopModelRequests,
        gatewayRequests: desktopGatewayRequests,
        helperCalls: desktopHelperCalls,
      },
      public_entries: publicRequests,
      totalTargetCalls,
    },
    fallbacks: {
      desktop_task: desktopFallbacks,
      public_entries: publicFallbacks,
      total: totalFallbacks,
    },
    scenarios: {
      desktop_task: {
        target: 'in-process fake Computer Use helper (SyntheticCalc window 501) + loopback fake Anthropic gateway returning one deterministic act_batch tool_use',
        samples: desktopSamples,
      },
      public_entries: {
        target: {
          kind: 'synthetic public entry target',
          recipeName: RECIPE_NAME,
          sdkTarget: `in-memory sdk/synthetic-driver.mjs desktop target (app=${SDK_APP}, selector=${SDK_TARGET_SELECTOR}, value=7)`,
          note: 'SDK lane uses the real sdk/index.mjs wrapper + sdk/synthetic-driver.mjs on isolated temporary AAP_DATA_DIR copies; CLI/MCP lanes read the same seeded synthetic recipe record from isolated temporary AAP_DATA_DIR copies; all temp copies are removed after the run',
        },
        entries,
      },
    },
    cleanup,
    residualProcesses: residual.count,
    residualProcessNames: residual.names,
    setupErrors,
    gate: { ok: true, exitCode: 0, failures: [] },
    limitations: [...LIMITATIONS],
  };

  const validation = validateBaselineDocument(payload);
  if (!validation.ok) {
    payload.gate = { ok: false, exitCode: 1, failures: validation.failures };
  }
  return payload;
}

const USAGE = `Usage:
  node scripts/okr-entry-latency-baseline.mjs --out <path outside repository> [--runs N]
  node scripts/okr-entry-latency-baseline.mjs --analyze <evidence.json>
  node scripts/okr-entry-latency-baseline.mjs --help

Options:
  --out <path>       Required for a run; must resolve outside the repository.
  --runs N           Integer >= ${MIN_RUNS} (default ${DEFAULT_RUNS}).
  --analyze <path>   Validate an existing evidence JSON file without running samples.
  --help, -h         Show this help.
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
      return 2;
    }
    let document;
    try {
      document = JSON.parse(text);
    } catch (err) {
      process.stderr.write(`ANALYZE_JSON_INVALID ${err?.message || String(err)}\n`);
      return 2;
    }
    const validation = validateBaselineDocument(document);
    process.stdout.write(`${JSON.stringify({ ok: validation.ok, failures: validation.failures }, null, 2)}\n`);
    if (!validation.ok) {
      process.stderr.write(`ANALYZE_INVALID ${validation.failures.join('; ')}\n`);
      return 2;
    }
    return 0;
  }

  let payload;
  try {
    payload = await runBaseline({ runs: options.runs });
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
