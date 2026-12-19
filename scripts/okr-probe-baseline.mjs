#!/usr/bin/env node
/**
 * AAP-OKR-PROBE-01 KR4 Q1 浏览器探查基线工具（零第三方依赖，纯 node:*）。
 *
 * 目的：在隔离无头 Chrome（独立临时 profile、`--headless=new`、仅 127.0.0.1）上，
 * 对 6 个真实探查场景各跑 30 次（共 180 次真实尝试），冻结 Q1 的
 * P50 / P95 / max、超时率与错误率基线。
 *
 * 探查链路：直接复用仓库内零依赖的 AAP 探查模块
 * （mcp/browser_task/browser-readonly-probe.mjs 的 executeReadOnlyProbe /
 * validateReadOnlyProbeCode、browser-interactive-map.mjs 的
 * extractInteractiveMapInPage、stagehand-navigation-heal.mjs 的
 * evaluateWithContextHeal），经最小 CDP 客户端（Node 全局 WebSocket）驱动。
 * 本环境未安装 node_modules，MCP stdio 服务端（需 @modelcontextprotocol/sdk /
 * playwright-core）与需要付费模型的 L2 浏览器代理均不可用，故不经过 MCP stdio。
 *
 * 分母纪律：失败、超时、错误一律留在分母里并计为失败；分母不得为 0、不得缩水。
 * 输入缺失/畸形、样本不足、清理未核验一律 fail closed（非零退出、不落盘报告）。
 *
 * 用法：
 *   node scripts/okr-probe-baseline.mjs --self-test
 *   node scripts/okr-probe-baseline.mjs --json --out <path>
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

export const SCHEMA = 'aap.okr.probe-baseline.v1';
export const STATUSES = Object.freeze(['ok', 'timeout', 'error']);
export const REQUIRED_TRIALS_PER_SCENARIO = 30;
export const ATTEMPT_DEADLINE_MS = 20_000;
export const PAGE_READY_TIMEOUT_MS = 8_000;
export const PROFILE_PREFIX = 'aap-okr-probe-';

/** HOST-SAFE-01：本机禁止真实桌面抓屏/输入注入，Desktop AX 3 应用 × 30 记为未覆盖的阻塞项，不进分母。 */
export const DESKTOP_AX_BLOCKED = Object.freeze({
  status: 'blocked_not_measured',
  reason: 'HOST-SAFE-01：本机禁止真实桌面抓屏、输入注入与显示模式切换，Desktop AX 3 应用 × 30 未执行',
  plannedAttempts: 90,
  attempts: 0,
  denominatorIncluded: false,
});

export class BaselineValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BaselineValidationError';
    this.code = code;
  }
}

export function round2(value) {
  return Math.round(value * 100) / 100;
}

export function round6(value) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/** 规范化 JSON（键升序），用于哈希与深度相等比较。 */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function assertLatencySamples(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new BaselineValidationError('EMPTY_DENOMINATOR', 'latency samples must be a non-empty array; the denominator can never be zero.');
  }
  for (const [index, value] of values.entries()) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new BaselineValidationError('MALFORMED_LATENCY', `latency sample [${index}] must be a finite number >= 0.`);
    }
  }
}

/** 最近秩（nearest-rank）分位数，与 mcp/browser_task/benchmarks/run.mjs 的口径一致。 */
export function percentile(values, p) {
  assertLatencySamples(values);
  if (typeof p !== 'number' || !Number.isFinite(p) || p <= 0 || p > 100) {
    throw new BaselineValidationError('INVALID_PERCENTILE', 'percentile p must be a number in (0, 100].');
  }
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return round2(sorted[index]);
}

function latencyStats(values) {
  assertLatencySamples(values);
  const sum = values.reduce((total, value) => total + value, 0);
  return {
    sampleCount: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: round2(Math.max(...values)),
    min: round2(Math.min(...values)),
    mean: round2(sum / values.length),
  };
}

function countBy(attempts, status) {
  return attempts.filter(attempt => attempt.status === status).length;
}

function rate(count, total) {
  return total > 0 ? round6(count / total) : 0;
}

function countFlag(attempts, key) {
  return attempts.filter(attempt => attempt[key] === true).length;
}

function countUnion(attempts, status, flag) {
  return attempts.filter(attempt => attempt.status === status || attempt[flag] === true).length;
}

/**
 * 单场景汇总。`timeout`/`error` 是 status 层原始计数；`expected*` 是场景 6 设计上的预期项；
 * `unexpected*` 是头条口径（非预期失败）；`raw*` 是含预期项的原始口径。三个口径同时输出，不隐藏任何一次失败。
 */
function summarizeBucket(scenarioId, bucket, title) {
  const total = bucket.length;
  const ok = countBy(bucket, 'ok');
  const timeout = countBy(bucket, 'timeout');
  const error = countBy(bucket, 'error');
  const expectedTimeout = countFlag(bucket, 'expectedTimeout');
  const expectedError = countFlag(bucket, 'expectedError');
  const unexpectedTimeout = bucket.filter(attempt => attempt.status === 'timeout' && attempt.expectedTimeout !== true).length;
  const unexpectedError = bucket.filter(attempt => attempt.status === 'error' && attempt.expectedError !== true).length;
  const rawTimeoutCount = countUnion(bucket, 'timeout', 'expectedTimeout');
  const rawErrorCount = countUnion(bucket, 'error', 'expectedError');
  return {
    scenarioId,
    title,
    attempts: total,
    ok,
    timeout,
    error,
    expectedTimeout,
    expectedError,
    unexpectedTimeout,
    unexpectedError,
    rawTimeoutCount,
    rawErrorCount,
    successRate: rate(ok, total),
    unexpectedTimeoutRate: rate(unexpectedTimeout, total),
    unexpectedErrorRate: rate(unexpectedError, total),
    rawTimeoutRate: rate(rawTimeoutCount, total),
    rawErrorRate: rate(rawErrorCount, total),
    latencyMs: latencyStats(bucket.map(attempt => attempt.latencyMs)),
  };
}

const SCENARIO_TITLES = Object.freeze({
  'ax-tree-structure': 'AX 树结构读取（CDP Accessibility.getFullAXTree）',
  'interactive-element-locate': '交互控件定位（extractInteractiveMapInPage）',
  'table-text-extract': '表格与文本抽取（executeReadOnlyProbe helpers）',
  'iframe-shadow-probe': '同源 Iframe 与 Shadow DOM 穿透探查',
  'scroll-then-locate': '滚动后定位（scrollIntoView + 视口几何）',
  'timeout-error-path': '超时与错误路径（引擎级超时 + 缺失选择器报错）',
});

export const SCENARIO_IDS = Object.freeze(Object.keys(SCENARIO_TITLES));
export const REQUIRED_TOTAL_ATTEMPTS = SCENARIO_IDS.length * REQUIRED_TRIALS_PER_SCENARIO;

/**
 * 场景 6 是设计上的预期故障路径：它的引擎级超时与缺失选择器错误属于被测能力本身，
 * 按预期出现时记为「预期项」，不计入头条（非预期）超时/错误率，但原始计数与原始口径数值同时输出。
 */
export const EXPECTED_FAULT_SCENARIO_ID = 'timeout-error-path';

/** Q3/年末 0.70x/0.50x 比较基准：剔除合成超时场景后的 5 场景 × 30 = 150 次。 */
export const COMPARISON_BASELINE_SCENARIO_IDS = Object.freeze(
  SCENARIO_IDS.filter(id => id !== EXPECTED_FAULT_SCENARIO_ID),
);
export const REQUIRED_COMPARISON_BASELINE_ATTEMPTS = COMPARISON_BASELINE_SCENARIO_IDS.length * REQUIRED_TRIALS_PER_SCENARIO;

/** 每次超时/错误的原始文本保留上限（超出部分显式标注截断）。 */
export const RAW_TEXT_LIMIT = 2000;

/**
 * 汇总尝试记录。失败/超时/错误全部保留在分母中。
 * 空数组、畸形记录、未知场景、重复或跳号一律 fail closed。
 */
export function summarizeAttempts(attempts, { scenarioIds = SCENARIO_IDS } = {}) {
  if (!Array.isArray(attempts) || attempts.length === 0) {
    throw new BaselineValidationError('EMPTY_DENOMINATOR', 'attempts must be a non-empty array; the denominator can never be zero.');
  }
  if (!Array.isArray(scenarioIds) || scenarioIds.length === 0) {
    throw new BaselineValidationError('SCENARIO_SET_MISMATCH', 'scenarioIds must be a non-empty array.');
  }
  const allowed = new Set(scenarioIds);
  const buckets = new Map(scenarioIds.map(id => [id, []]));
  const seen = new Set();
  for (const [index, attempt] of attempts.entries()) {
    const where = `attempts[${index}]`;
    if (!attempt || typeof attempt !== 'object') {
      throw new BaselineValidationError('MALFORMED_ATTEMPT', `${where} must be an object.`);
    }
    const { scenarioId, attempt: ordinal, status, latencyMs } = attempt;
    if (typeof scenarioId !== 'string' || !allowed.has(scenarioId)) {
      throw new BaselineValidationError('UNKNOWN_SCENARIO', `${where}.scenarioId must be one of ${scenarioIds.join(', ')}.`);
    }
    if (!Number.isInteger(ordinal) || ordinal < 1) {
      throw new BaselineValidationError('MALFORMED_ATTEMPT', `${where}.attempt must be an integer >= 1.`);
    }
    if (!STATUSES.includes(status)) {
      throw new BaselineValidationError('MALFORMED_ATTEMPT', `${where}.status must be one of ${STATUSES.join(', ')}.`);
    }
    if (typeof latencyMs !== 'number' || !Number.isFinite(latencyMs) || latencyMs < 0) {
      throw new BaselineValidationError('MALFORMED_ATTEMPT', `${where}.latencyMs must be a finite number >= 0.`);
    }
    for (const flag of ['expectedTimeout', 'expectedError']) {
      if (typeof attempt[flag] !== 'boolean') {
        throw new BaselineValidationError('MALFORMED_ATTEMPT', `${where}.${flag} must be a boolean.`);
      }
      if (attempt[flag] === true && scenarioId !== EXPECTED_FAULT_SCENARIO_ID) {
        throw new BaselineValidationError('UNEXPECTED_FAULT_FLAG', `${where}.${flag} may only be true on scenario ${EXPECTED_FAULT_SCENARIO_ID}.`);
      }
    }
    if ((attempt.expectedTimeout === true || attempt.expectedError === true) && status !== 'ok') {
      throw new BaselineValidationError(
        'EXPECTED_FAULT_STATUS_CONFLICT',
        `${where} marks an expected fault but status is ${status}; an expected fault is only valid on a successful (ok) attempt.`,
      );
    }
    for (const textKey of ['timeoutText', 'errorText']) {
      const value = attempt[textKey];
      if (value !== null && (typeof value !== 'string' || value.length === 0)) {
        throw new BaselineValidationError('MALFORMED_ATTEMPT', `${where}.${textKey} must be null or a non-empty string.`);
      }
    }
    if ((status === 'timeout' || attempt.expectedTimeout === true) && !attempt.timeoutText) {
      throw new BaselineValidationError('RAW_TEXT_MISSING', `${where} observed a timeout but kept no timeoutText.`);
    }
    if ((status === 'error' || attempt.expectedError === true) && !attempt.errorText) {
      throw new BaselineValidationError('RAW_TEXT_MISSING', `${where} observed an error but kept no errorText.`);
    }
    const key = `${scenarioId}#${ordinal}`;
    if (seen.has(key)) {
      throw new BaselineValidationError('DUPLICATE_ATTEMPT', `${where} duplicates ${key}.`);
    }
    seen.add(key);
    buckets.get(scenarioId).push(attempt);
  }

  const perScenario = [];
  for (const id of scenarioIds) {
    const bucket = buckets.get(id);
    if (bucket.length === 0) {
      throw new BaselineValidationError('EMPTY_DENOMINATOR', `scenario ${id} has zero attempts; the denominator can never be zero.`);
    }
    const ordinals = bucket.map(attempt => attempt.attempt).sort((left, right) => left - right);
    for (const [position, ordinal] of ordinals.entries()) {
      if (ordinal !== position + 1) {
        throw new BaselineValidationError('MISSING_ATTEMPT', `scenario ${id} attempt numbering must be 1..${ordinals.length} without gaps (found ${ordinal} at position ${position + 1}).`);
      }
    }
    perScenario.push(summarizeBucket(id, bucket, SCENARIO_TITLES[id] ?? id));
  }

  const total = attempts.length;
  const ok = countBy(attempts, 'ok');
  const timeout = countBy(attempts, 'timeout');
  const error = countBy(attempts, 'error');
  const expectedTimeout = countFlag(attempts, 'expectedTimeout');
  const expectedError = countFlag(attempts, 'expectedError');
  const unexpectedTimeout = attempts.filter(attempt => attempt.status === 'timeout' && attempt.expectedTimeout !== true).length;
  const unexpectedError = attempts.filter(attempt => attempt.status === 'error' && attempt.expectedError !== true).length;
  const rawTimeoutCount = countUnion(attempts, 'timeout', 'expectedTimeout');
  const rawErrorCount = countUnion(attempts, 'error', 'expectedError');
  const comparisonScenarioIds = scenarioIds.filter(id => COMPARISON_BASELINE_SCENARIO_IDS.includes(id));
  const comparisonAttempts = attempts.filter(attempt => comparisonScenarioIds.includes(attempt.scenarioId));
  return {
    totalAttempts: total,
    ok,
    timeout,
    error,
    expectedTimeout,
    expectedError,
    unexpectedTimeout,
    unexpectedError,
    rawTimeoutCount,
    rawErrorCount,
    successRate: rate(ok, total),
    unexpectedTimeoutRate: rate(unexpectedTimeout, total),
    unexpectedErrorRate: rate(unexpectedError, total),
    rawTimeoutRate: rate(rawTimeoutCount, total),
    rawErrorRate: rate(rawErrorCount, total),
    latencyMs: latencyStats(attempts.map(attempt => attempt.latencyMs)),
    comparisonBaseline: {
      scenarioIds: comparisonScenarioIds,
      excludedScenarioIds: scenarioIds.filter(id => !COMPARISON_BASELINE_SCENARIO_IDS.includes(id)),
      excludedReason: '场景 6 为合成 300ms 引擎超时，延迟由超时常数主导；剔除后用于 Q3/年末 0.70x/0.50x 比较基准',
      attempts: comparisonAttempts.length,
      latencyMs: latencyStats(comparisonAttempts.map(attempt => attempt.latencyMs)),
    },
    perScenario,
  };
}

/** 分母完整性闸门：每个场景 >= 30 次、总计 >= 180 次、场景集合必须完全一致。 */
export function assertCompleteCoverage(summary, {
  requiredTrialsPerScenario = REQUIRED_TRIALS_PER_SCENARIO,
  requiredTotalAttempts = REQUIRED_TOTAL_ATTEMPTS,
  requiredComparisonAttempts = REQUIRED_COMPARISON_BASELINE_ATTEMPTS,
  expectedScenarioIds = SCENARIO_IDS,
} = {}) {
  if (!summary || typeof summary !== 'object' || !Array.isArray(summary.perScenario)) {
    throw new BaselineValidationError('SUMMARY_INVALID', 'summary must carry a perScenario array.');
  }
  const ids = summary.perScenario.map(entry => entry.scenarioId);
  if (ids.length !== expectedScenarioIds.length || expectedScenarioIds.some(id => !ids.includes(id))) {
    throw new BaselineValidationError('SCENARIO_SET_MISMATCH', `summary must cover exactly ${expectedScenarioIds.join(', ')}; got ${ids.join(', ') || '(none)'}.`);
  }
  for (const entry of summary.perScenario) {
    if (!Number.isInteger(entry.attempts) || entry.attempts <= 0) {
      throw new BaselineValidationError('EMPTY_DENOMINATOR', `scenario ${entry.scenarioId} has a zero or non-integer denominator.`);
    }
    if (entry.attempts < requiredTrialsPerScenario) {
      throw new BaselineValidationError('INSUFFICIENT_DENOMINATOR', `scenario ${entry.scenarioId} has ${entry.attempts} attempts, fewer than the required ${requiredTrialsPerScenario}.`);
    }
    if (entry.ok + entry.timeout + entry.error !== entry.attempts) {
      throw new BaselineValidationError('COUNT_MISMATCH', `scenario ${entry.scenarioId} status counts do not add up to its denominator.`);
    }
    if (entry.rawTimeoutCount !== entry.unexpectedTimeout + entry.expectedTimeout) {
      throw new BaselineValidationError('COUNT_MISMATCH', `scenario ${entry.scenarioId} raw timeout count must equal unexpected + expected.`);
    }
    if (entry.rawErrorCount !== entry.unexpectedError + entry.expectedError) {
      throw new BaselineValidationError('COUNT_MISMATCH', `scenario ${entry.scenarioId} raw error count must equal unexpected + expected.`);
    }
    if (entry.rawTimeoutCount > entry.attempts || entry.rawErrorCount > entry.attempts) {
      throw new BaselineValidationError('COUNT_MISMATCH', `scenario ${entry.scenarioId} raw counts must never exceed its denominator.`);
    }
    if (entry.unexpectedTimeout !== entry.timeout || entry.unexpectedError !== entry.error) {
      throw new BaselineValidationError('COUNT_MISMATCH', `scenario ${entry.scenarioId} expected faults may only be recorded on ok attempts; unexpected counts must equal status counts.`);
    }
  }
  if (summary.totalAttempts !== summary.perScenario.reduce((total, entry) => total + entry.attempts, 0)) {
    throw new BaselineValidationError('COUNT_MISMATCH', 'totalAttempts does not equal the sum of per-scenario denominators.');
  }
  if (summary.totalAttempts < requiredTotalAttempts) {
    throw new BaselineValidationError('INSUFFICIENT_DENOMINATOR', `total attempts ${summary.totalAttempts} is fewer than the required ${requiredTotalAttempts}.`);
  }
  if (summary.latencyMs?.sampleCount !== summary.totalAttempts) {
    throw new BaselineValidationError('COUNT_MISMATCH', 'latency sample count must equal the total denominator (failures included).');
  }
  if (summary.rawTimeoutCount !== summary.unexpectedTimeout + summary.expectedTimeout) {
    throw new BaselineValidationError('COUNT_MISMATCH', 'raw timeout count must equal unexpected + expected.');
  }
  if (summary.rawErrorCount !== summary.unexpectedError + summary.expectedError) {
    throw new BaselineValidationError('COUNT_MISMATCH', 'raw error count must equal unexpected + expected.');
  }
  if (summary.unexpectedTimeout !== summary.timeout || summary.unexpectedError !== summary.error) {
    throw new BaselineValidationError('COUNT_MISMATCH', 'expected faults may only be recorded on ok attempts; unexpected counts must equal status counts.');
  }
  const baseline = summary.comparisonBaseline;
  if (!baseline || typeof baseline !== 'object' || !Array.isArray(baseline.scenarioIds)) {
    throw new BaselineValidationError('SUMMARY_INVALID', 'summary.comparisonBaseline must carry a scenarioIds array.');
  }
  if (stableStringify(baseline.scenarioIds) !== stableStringify([...COMPARISON_BASELINE_SCENARIO_IDS])) {
    throw new BaselineValidationError('SCENARIO_SET_MISMATCH', `comparisonBaseline must cover exactly ${COMPARISON_BASELINE_SCENARIO_IDS.join(', ')}.`);
  }
  if (stableStringify(baseline.excludedScenarioIds) !== stableStringify([EXPECTED_FAULT_SCENARIO_ID])) {
    throw new BaselineValidationError('SCENARIO_SET_MISMATCH', `comparisonBaseline must exclude exactly ${EXPECTED_FAULT_SCENARIO_ID}.`);
  }
  if (!Number.isInteger(baseline.attempts) || baseline.attempts <= 0) {
    throw new BaselineValidationError('EMPTY_DENOMINATOR', 'comparisonBaseline denominator can never be zero.');
  }
  if (baseline.attempts < requiredComparisonAttempts) {
    throw new BaselineValidationError('INSUFFICIENT_DENOMINATOR', `comparison baseline has ${baseline.attempts} attempts, fewer than the required ${requiredComparisonAttempts}.`);
  }
  if (baseline.latencyMs?.sampleCount !== baseline.attempts) {
    throw new BaselineValidationError('COUNT_MISMATCH', 'comparison baseline latency samples must equal its denominator.');
  }
  const includedAttempts = summary.perScenario
    .filter(entry => COMPARISON_BASELINE_SCENARIO_IDS.includes(entry.scenarioId))
    .reduce((total, entry) => total + entry.attempts, 0);
  if (baseline.attempts !== includedAttempts) {
    throw new BaselineValidationError('COUNT_MISMATCH', 'comparison baseline denominator must equal the sum of its included scenarios.');
  }
  return summary;
}

/* ------------------------------------------------------------------ *
 * 探查代码（只读探针，受 validateReadOnlyProbeCode 静态校验）
 * ------------------------------------------------------------------ */

export const PROBE_CODES = Object.freeze({
  tableText: `const table = helpers.table('#metrics-table', 20);
const heading = helpers.queryDeep('#page-heading');
const summary = helpers.queryDeep('#summary');
return {
  title: helpers.title(),
  heading: helpers.text(heading),
  summary: helpers.text(summary),
  headers: table ? table.headers : [],
  totalRows: table ? table.totalRows : 0,
  firstRow: table && table.rows.length ? table.rows[0] : null,
};`,
  framesAndShadow: `const frames = helpers.frames();
const shadowAction = helpers.queryDeep('#shadow-host >>> #shadow-action');
return {
  frameCount: frames.length,
  sameOriginFrames: frames.filter(frame => frame.sameOrigin).length,
  frameSrc: frames.length ? frames[0].src : '',
  shadowAction: helpers.text(shadowAction),
};`,
  frameScoped: `const heading = helpers.queryDeep('#frame-title');
const action = helpers.queryDeep('#frame-action');
return {
  title: helpers.title(),
  heading: helpers.text(heading),
  action: helpers.text(action),
};`,
  scrollThenLocate: `const tail = helpers.queryDeep('#tail-target');
if (!tail) return { found: false };
tail.scrollIntoView({ block: 'end' });
await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const rect = tail.getBoundingClientRect();
const doc = helpers.doc;
return {
  found: true,
  text: helpers.text(tail),
  scrollTop: Math.round(doc.documentElement.scrollTop),
  viewportHeight: doc.documentElement.clientHeight,
  rectTop: Math.round(rect.top),
  rectBottom: Math.round(rect.bottom),
};`,
  busyLoop: `const deadline = Date.now() + 4000;
while (Date.now() < deadline) {}
return 'completed-without-timeout';`,
  missingSelector: `const node = helpers.queryDeep('#absent-control');
if (!node) throw new Error('PROBE_SELECTOR_MISSING: #absent-control');
return helpers.text(node);`,
});

/* ------------------------------------------------------------------ *
 * Fixture（127.0.0.1 静态页面，内容确定性可哈希）
 * ------------------------------------------------------------------ */

export const FIXTURE_METRICS = Object.freeze([
  ['Probe latency', '128 ms'],
  ['AX nodes', '512'],
  ['Interactive controls', '9'],
  ['Frames', '1'],
  ['Shadow roots', '1'],
  ['Table rows', '12'],
  ['List rows', '260'],
  ['Scroll height', '6400 px'],
  ['Probe timeout', '3000 ms'],
  ['Read-only guard', 'enabled'],
  ['Network policy', 'loopback-only'],
  ['Profile isolation', 'temporary'],
]);

export function buildFixtureFiles() {
  const metricRows = FIXTURE_METRICS
    .map(([metric, value]) => `          <tr><td>${metric}</td><td>${value}</td></tr>`)
    .join('\n');
  const probeHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>AAP OKR Probe Fixture</title>
    <style>
      body { font-family: system-ui, sans-serif; margin: 16px; }
      #metrics-table { border-collapse: collapse; margin: 12px 0; }
      #metrics-table th, #metrics-table td { border: 1px solid #999; padding: 4px 8px; }
      #child-frame { width: 320px; height: 120px; border: 1px solid #666; }
      #row-list li { padding: 6px 0; }
    </style>
  </head>
  <body>
    <h1 id="page-heading">AAP OKR probe fixture</h1>
    <nav>
      <a id="nav-overview" href="#overview">Overview</a>
      <a id="nav-metrics" href="#metrics">Metrics</a>
    </nav>
    <p id="summary">Baseline fixture summary: 12 metrics and 260 rows.</p>
    <form id="filter-form" onsubmit="return false;">
      <input id="query-input" type="text" placeholder="Search metrics">
      <select id="category">
        <option value="all">All</option>
        <option value="latency">Latency</option>
      </select>
      <button id="primary-action" type="button">Apply filter</button>
    </form>
    <table id="metrics-table">
      <thead>
        <tr><th>Metric</th><th>Value</th></tr>
      </thead>
      <tbody>
${metricRows}
      </tbody>
    </table>
    <div id="shadow-host"></div>
    <iframe id="child-frame" src="/frame.html" title="Frame fixture"></iframe>
    <ol id="row-list"></ol>
    <script>
      (function () {
        var host = document.getElementById('shadow-host');
        var root = host.attachShadow({ mode: 'open' });
        var shadowButton = document.createElement('button');
        shadowButton.id = 'shadow-action';
        shadowButton.type = 'button';
        shadowButton.textContent = 'Shadow action';
        root.appendChild(shadowButton);

        var list = document.getElementById('row-list');
        for (var index = 1; index <= 260; index += 1) {
          var item = document.createElement('li');
          item.id = 'row-' + index;
          item.textContent = 'Probe row ' + index;
          list.appendChild(item);
        }
        var tailRow = document.createElement('li');
        tailRow.id = 'tail-row';
        var tailButton = document.createElement('button');
        tailButton.id = 'tail-target';
        tailButton.type = 'button';
        tailButton.textContent = 'Tail action';
        tailRow.appendChild(tailButton);
        list.appendChild(tailRow);
      })();
    </script>
  </body>
</html>
`;
  const frameHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>AAP Frame Fixture</title>
  </head>
  <body>
    <h2 id="frame-title">Frame fixture heading</h2>
    <button id="frame-action" type="button">Frame action</button>
  </body>
</html>
`;
  return Object.freeze({ '/probe.html': probeHtml, '/frame.html': frameHtml });
}

export function fixtureHash() {
  return `sha256:${sha256Hex(stableStringify(buildFixtureFiles()))}`;
}

export function scenarioSetHash() {
  const definition = SCENARIO_IDS.map(id => ({ id, title: SCENARIO_TITLES[id], trials: REQUIRED_TRIALS_PER_SCENARIO }));
  return `sha256:${sha256Hex(stableStringify(definition))}`;
}

/* ------------------------------------------------------------------ *
 * 纯函数：AX 树摘要与场景校验
 * ------------------------------------------------------------------ */

export function summarizeAxTree(nodes) {
  if (!Array.isArray(nodes)) {
    throw new BaselineValidationError('AX_TREE_INVALID', 'Accessibility.getFullAXTree must return a nodes array.');
  }
  const roles = {};
  let namedCount = 0;
  for (const node of nodes) {
    const role = String(node?.role?.value ?? 'unknown');
    roles[role] = (roles[role] ?? 0) + 1;
    if (node?.name?.value) namedCount += 1;
  }
  return { nodeCount: nodes.length, namedCount, roles };
}

function expect(condition, reason) {
  return condition ? null : reason;
}

export const SCENARIO_VALIDATORS = Object.freeze({
  'ax-tree-structure': payload => expect(
    payload.nodeCount >= 60 && payload.namedCount >= 10 && (payload.roles.heading ?? 0) >= 1 && (payload.roles.button ?? 0) >= 1,
    `AX tree too small or missing heading/button roles (nodes=${payload.nodeCount}, named=${payload.namedCount})`,
  ),
  'interactive-element-locate': payload => expect(
    Array.isArray(payload.elements)
      && payload.elements.length >= 5
      && payload.elements.some(item => item.selector === '#primary-action' && item.role === 'button')
      && payload.elements.some(item => item.inShadow === true && item.name === 'Shadow action')
      && payload.elements.some(item => Boolean(item.frame) && item.name === 'Frame action')
      && (payload.shadowElementsCount ?? 0) >= 1
      && (payload.iframeElementsCount ?? 0) >= 1,
    'interactive map missing the primary action, shadow control or frame control',
  ),
  'table-text-extract': payload => expect(
    payload.title === 'AAP OKR Probe Fixture'
      && payload.heading === 'AAP OKR probe fixture'
      && Array.isArray(payload.headers) && payload.headers.join('|') === 'Metric|Value'
      && payload.totalRows === FIXTURE_METRICS.length
      && payload.firstRow?.Metric === FIXTURE_METRICS[0][0]
      && typeof payload.summary === 'string' && payload.summary.length > 0,
    'table/text probe returned unexpected heading, headers or row count',
  ),
  'iframe-shadow-probe': payload => expect(
    payload.frameCount === 1
      && payload.sameOriginFrames === 1
      && payload.frameSrc === '/frame.html'
      && payload.shadowAction === 'Shadow action'
      && payload.frameTitle === 'AAP Frame Fixture'
      && payload.frameHeading === 'Frame fixture heading'
      && payload.frameAction === 'Frame action',
    'iframe/shadow probe did not resolve the same-origin frame or the shadow control',
  ),
  'scroll-then-locate': payload => expect(
    payload.found === true
      && payload.text === 'Tail action'
      && payload.scrollTop > 200
      && payload.rectTop >= -1
      && payload.rectBottom <= payload.viewportHeight + 2,
    `tail control not located inside the viewport after scrolling (scrollTop=${payload.scrollTop}, top=${payload.rectTop}, bottom=${payload.rectBottom}, viewport=${payload.viewportHeight})`,
  ),
  'timeout-error-path': payload => expect(
    payload.timeoutObserved === true && payload.errorObserved === true,
    'timeout/error path did not surface both the engine timeout and the missing-selector error',
  ),
});

/* ------------------------------------------------------------------ *
 * 报告构建与校验
 * ------------------------------------------------------------------ */

export function buildBaselineReport({
  command = '',
  startedAt,
  finishedAt,
  durationMs,
  environment,
  attempts,
  cleanup,
  limitations = [],
}) {
  if (!environment || typeof environment !== 'object') {
    throw new BaselineValidationError('ENVIRONMENT_UNAVAILABLE', 'environment block is required.');
  }
  if (!cleanup || typeof cleanup !== 'object') {
    throw new BaselineValidationError('CLEANUP_FAILED', 'cleanup verification block is required.');
  }
  const summary = summarizeAttempts(attempts);
  assertCompleteCoverage(summary);
  const report = {
    schema: SCHEMA,
    generatedAt: new Date().toISOString(),
    command,
    startedAt,
    finishedAt,
    durationMs,
    measurement: {
      point: '从发出场景探查请求（CDP 命令或 AAP 探针调用）到结果返回；页面导航与就绪等待属 setup，不计入',
      latencyIncludes: '全部分母样本（含失败、超时、错误尝试）',
      percentileMethod: 'nearest-rank（与 mcp/browser_task/benchmarks/run.mjs 一致）',
      attemptDeadlineMs: ATTEMPT_DEADLINE_MS,
      statuses: [...STATUSES],
      expectedFaultScenarioId: EXPECTED_FAULT_SCENARIO_ID,
      headlineRates: 'unexpectedTimeoutRate / unexpectedErrorRate 仅统计非预期失败（场景 6 设计上的预期超时/错误不计入）',
      rawRates: 'rawTimeoutCount / rawErrorCount / rawTimeoutRate / rawErrorRate 为含预期项的原始口径，与头条口径同时输出',
      rawTextRetention: `每次超时/错误都保留原文（timeoutText / errorText，上限 ${RAW_TEXT_LIMIT} 字符，超出显式标注截断）`,
      comparisonBaseline: 'summary.comparisonBaseline：剔除合成超时场景后的 5 场景 × 30 = 150 次，是 Q3/年末 0.70x/0.50x 的唯一比较基准',
    },
    environment,
    coverage: {
      browser: {
        status: 'measured',
        scenarios: SCENARIO_IDS.length,
        trialsPerScenario: REQUIRED_TRIALS_PER_SCENARIO,
        plannedAttempts: REQUIRED_TOTAL_ATTEMPTS,
        attempts: summary.totalAttempts,
        denominatorIncluded: true,
        scenarioIds: [...SCENARIO_IDS],
      },
      desktopAx: { ...DESKTOP_AX_BLOCKED },
    },
    summary,
    attempts,
    cleanup,
    limitations,
  };
  return validateBaselineReport(report);
}

export function validateBaselineReport(report) {
  if (!report || typeof report !== 'object') {
    throw new BaselineValidationError('REPORT_INVALID', 'report must be an object.');
  }
  if (report.schema !== SCHEMA) {
    throw new BaselineValidationError('SCHEMA_MISMATCH', `report.schema must be ${SCHEMA}.`);
  }
  for (const key of ['startedAt', 'finishedAt']) {
    if (typeof report[key] !== 'string' || Number.isNaN(Date.parse(report[key]))) {
      throw new BaselineValidationError('REPORT_INVALID', `report.${key} must be an ISO timestamp.`);
    }
  }
  if (typeof report.durationMs !== 'number' || !Number.isFinite(report.durationMs) || report.durationMs < 0) {
    throw new BaselineValidationError('REPORT_INVALID', 'report.durationMs must be a finite number >= 0.');
  }
  if (Date.parse(report.finishedAt) < Date.parse(report.startedAt)) {
    throw new BaselineValidationError('REPORT_INVALID', 'report.finishedAt must not precede report.startedAt.');
  }
  const coverage = report.coverage;
  if (!coverage || typeof coverage !== 'object' || !coverage.browser || !coverage.desktopAx) {
    throw new BaselineValidationError('REPORT_INVALID', 'report.coverage must carry browser and desktopAx blocks.');
  }
  const browserIds = coverage.browser.scenarioIds;
  if (!Array.isArray(browserIds) || stableStringify(browserIds) !== stableStringify([...SCENARIO_IDS])) {
    throw new BaselineValidationError('SCENARIO_SET_MISMATCH', 'coverage.browser.scenarioIds must equal the frozen scenario set.');
  }
  if (coverage.desktopAx.status !== 'blocked_not_measured'
    || coverage.desktopAx.attempts !== 0
    || coverage.desktopAx.denominatorIncluded !== false) {
    throw new BaselineValidationError('COVERAGE_VIOLATION', 'desktopAx must stay blocked_not_measured with 0 attempts outside the denominator.');
  }
  const environment = report.environment;
  if (!environment || typeof environment !== 'object') {
    throw new BaselineValidationError('ENVIRONMENT_UNAVAILABLE', 'report.environment is required.');
  }
  if (typeof environment.gitCommit !== 'string' || !/^[0-9a-f]{40}$/.test(environment.gitCommit)) {
    throw new BaselineValidationError('ENVIRONMENT_UNAVAILABLE', 'environment.gitCommit must be a full 40-hex commit hash.');
  }
  for (const key of ['node', 'platform', 'arch', 'chromeProduct', 'chromePath']) {
    if (typeof environment[key] !== 'string' || environment[key].length === 0) {
      throw new BaselineValidationError('ENVIRONMENT_UNAVAILABLE', `environment.${key} must be a non-empty string.`);
    }
  }
  if (environment.headlessMode !== '--headless=new' || environment.isolatedProfile !== true) {
    throw new BaselineValidationError('ENVIRONMENT_UNAVAILABLE', 'the baseline requires --headless=new on an isolated temporary profile.');
  }
  if (environment.scenarioSetHash !== scenarioSetHash()) {
    throw new BaselineValidationError('HASH_MISMATCH', 'environment.scenarioSetHash does not match the frozen scenario set.');
  }
  if (environment.fixtureHash !== fixtureHash()) {
    throw new BaselineValidationError('HASH_MISMATCH', 'environment.fixtureHash does not match the frozen fixture.');
  }
  const cleanup = report.cleanup;
  if (!cleanup || cleanup.browserClosed !== true || cleanup.childExited !== true
    || cleanup.profileRemoved !== true || cleanup.residualProcesses !== 0) {
    throw new BaselineValidationError('CLEANUP_FAILED', 'browser shutdown must be verified: closed, exited, profile removed, 0 residual processes.');
  }
  const summary = summarizeAttempts(report.attempts);
  assertCompleteCoverage(summary);
  if (stableStringify(summary) !== stableStringify(report.summary)) {
    throw new BaselineValidationError('SUMMARY_MISMATCH', 'report.summary does not match the recomputed statistics from report.attempts.');
  }
  if (coverage.browser.attempts !== summary.totalAttempts) {
    throw new BaselineValidationError('COUNT_MISMATCH', 'coverage.browser.attempts must equal the measured denominator.');
  }
  return report;
}

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new BaselineValidationError('INVALID_ARGS', 'argv must be an array.');
  }
  const options = { json: false, out: null, selfTest: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--self-test') {
      options.selfTest = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--out') {
      const value = argv[index + 1];
      if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
        throw new BaselineValidationError('INVALID_ARGS', '--out requires a file path.');
      }
      options.out = value;
      index += 1;
    } else {
      throw new BaselineValidationError('INVALID_ARGS', `unknown argument: ${String(arg)}`);
    }
  }
  if (options.selfTest && (options.json || options.out)) {
    throw new BaselineValidationError('INVALID_ARGS', '--self-test does not accept --json or --out.');
  }
  return options;
}

const USAGE = `用法：
  node scripts/okr-probe-baseline.mjs --self-test
  node scripts/okr-probe-baseline.mjs --json --out <path>

选项：
  --json        以 JSON 输出完整报告到 stdout
  --out <path>  把完整报告写入指定文件（目录自动创建）
  --self-test   只跑纯函数自检（不启动浏览器、不写文件）
  --help        显示本帮助
`;

/* ------------------------------------------------------------------ *
 * 运行时：fixture 服务、隔离 Chrome、CDP 客户端
 * ------------------------------------------------------------------ */

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function describeError(error) {
  return String(error?.message ?? error ?? 'unknown error').slice(0, 400);
}

function rawErrorText(error) {
  return String(error?.message ?? error ?? 'unknown error');
}

/** 保留超时/错误原始文本；超长时显式标注截断，不静默丢弃。 */
export function clipText(value, limit = RAW_TEXT_LIMIT) {
  const text = String(value ?? '');
  return text.length > limit ? `${text.slice(0, limit)}…[truncated]` : text;
}

/**
 * 超时分类：只认显式超时码/超时语义消息。
 * CDP 的裸 `Internal error` 协议错误**不**再按消息归为超时——只有在本次请求显式带了引擎级
 * `timeout` 参数（`engineTimeoutRequested`）时，它才是 V8 强中断超时在协议层的表现。
 */
export function isTimeoutError(error) {
  if (error?.code === 'CDP_TIMEOUT' || error?.code === 'ATTEMPT_DEADLINE' || error?.code === 'PROBE_TIMEOUT') return true;
  if (error?.probeTimeout === true) return true;
  const message = describeError(error);
  if (error?.engineTimeoutRequested === true && /internal error/i.test(message)) return true;
  return /timed?\s*out|timeout|deadline/i.test(message);
}

async function withDeadline(promise, ms, code) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`${code}: exceeded ${ms}ms`), { code })), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function startFixtureServer(files) {
  const server = http.createServer((request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405).end();
      return;
    }
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (pathname === '/favicon.ico') {
      response.writeHead(204).end();
      return;
    }
    const body = files[pathname];
    if (typeof body !== 'string') {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(body);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        close: () => new Promise(done => {
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}

function resolveChromePath() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROME_BIN,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new BaselineValidationError('CHROME_NOT_FOUND', '未找到 Chrome/Chromium，可通过 CHROME_PATH 指定可执行文件路径。');
}

function createCdpClient(webSocketUrl, { guardMs = 15_000 } = {}) {
  const socket = new WebSocket(webSocketUrl);
  const pending = new Map();
  let nextId = 0;
  let closed = false;
  const ready = new Promise((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(Object.assign(new Error('CDP socket error'), { code: 'CDP_SOCKET_ERROR' })), { once: true });
  });
  socket.addEventListener('message', event => {
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (typeof message.id !== 'number') return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      entry.reject(Object.assign(new Error(String(message.error.message ?? 'CDP protocol error')), {
        code: 'CDP_PROTOCOL_ERROR',
        engineTimeoutRequested: Number.isFinite(entry.params?.timeout),
      }));
    } else {
      entry.resolve(message.result);
    }
  });
  socket.addEventListener('close', () => {
    closed = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(Object.assign(new Error('CDP socket closed'), { code: 'CDP_SOCKET_CLOSED' }));
    }
    pending.clear();
  });

  const send = async (method, params = {}, timeoutMs = guardMs) => {
    await ready;
    if (closed) throw Object.assign(new Error('CDP socket closed'), { code: 'CDP_SOCKET_CLOSED' });
    const id = ++nextId;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(new Error(`CDP_TIMEOUT: ${method} exceeded ${timeoutMs}ms`), { code: 'CDP_TIMEOUT' }));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, params });
      socket.send(JSON.stringify({ id, method, params }));
    });
  };

  return { send, close: () => { try { socket.close(); } catch { /* already closed */ } } };
}

async function fetchJson(url, attempts = 40) {
  let lastError = null;
  for (let index = 0; index < attempts; index += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  throw Object.assign(new Error(`无法访问 ${url}：${describeError(lastError)}`), { code: 'CHROME_ENDPOINT_UNAVAILABLE' });
}

async function launchIsolatedChrome({ chromePath }) {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), PROFILE_PREFIX));
  const args = [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-extensions',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ];
  const child = spawn(chromePath, args, { stdio: 'ignore', windowsHide: true });
  let browserClient = null;
  let pageClient = null;
  try {
    let port = null;
    for (let index = 0; index < 200 && !port; index += 1) {
      if (child.exitCode !== null) {
        throw new BaselineValidationError('CHROME_LAUNCH_FAILED', `Chrome 提前退出（exit=${child.exitCode}）。`);
      }
      try {
        const raw = await readFile(path.join(profileDir, 'DevToolsActivePort'), 'utf8');
        const parsed = Number.parseInt(raw.split(/\r?\n/)[0], 10);
        if (Number.isInteger(parsed) && parsed > 0) port = parsed;
      } catch {
        // 端口文件尚未生成
      }
      if (!port) await delay(100);
    }
    if (!port) throw new BaselineValidationError('CHROME_LAUNCH_FAILED', '20 秒内未读到 DevToolsActivePort。');

    const version = await fetchJson(`http://127.0.0.1:${port}/json/version`);
    const targets = await fetchJson(`http://127.0.0.1:${port}/json/list`);
    const pageTarget = targets.find(target => target.type === 'page' && target.webSocketDebuggerUrl);
    if (!pageTarget) throw new BaselineValidationError('CHROME_LAUNCH_FAILED', '未找到可用的 page target。');

    browserClient = createCdpClient(version.webSocketDebuggerUrl);
    pageClient = createCdpClient(pageTarget.webSocketDebuggerUrl);
    const versionInfo = await browserClient.send('Browser.getVersion', {}, 10_000);
    return { child, profileDir, port, browserClient, pageClient, versionInfo };
  } catch (error) {
    browserClient?.close();
    pageClient?.close();
    await terminateChrome(child);
    await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
    throw error;
  }
}

async function waitForExit(child, ms) {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return await Promise.race([
    new Promise(resolve => child.once('exit', () => resolve(true))),
    delay(ms).then(() => false),
  ]);
}

async function terminateChrome(child) {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      // 退回到 SIGKILL
    }
    return await waitForExit(child, 5_000);
  }
  child.kill('SIGKILL');
  return await waitForExit(child, 5_000);
}

function countResidualProcesses(profileDir) {
  const marker = path.basename(profileDir);
  try {
    if (process.platform === 'win32') {
      const script = `$marker = '${marker}'; @(Get-CimInstance Win32_Process -Filter "Name like 'chrome%'" | Where-Object { $_.CommandLine -like "*$marker*" }).Count`;
      const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20_000,
      });
      const parsed = Number.parseInt(String(output).trim(), 10);
      return Number.isInteger(parsed) ? parsed : -1;
    }
    const output = execFileSync('pgrep', ['-f', marker], { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
    const lines = String(output).split(/\r?\n/).filter(line => line.trim().length > 0);
    return lines.length;
  } catch (error) {
    if (error?.status === 1) return 0;
    return -1;
  }
}

async function shutdownBrowser({ child, profileDir, browserClient, pageClient }) {
  let browserClosed = false;
  try {
    await browserClient.send('Browser.close', {}, 3_000);
    browserClosed = true;
  } catch {
    browserClosed = false;
  }
  let childExited = await waitForExit(child, 5_000);
  if (!childExited) childExited = await terminateChrome(child);
  pageClient.close();
  browserClient.close();
  await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  const profileRemoved = !existsSync(profileDir);
  const residualProcesses = countResidualProcesses(profileDir);
  return { browserClosed, childExited, profileRemoved, residualProcesses };
}

function createPageAdapter(pageClient) {
  const guardFor = params => (Number.isFinite(params?.timeout) ? Number(params.timeout) + 5_000 : 15_000);
  return {
    sendCDP: (method, params) => pageClient.send(method, params, guardFor(params)),
    evaluate: async (fn, arg) => {
      const expression = `(${String(fn)})(${JSON.stringify(arg === undefined ? null : arg)})`;
      const response = await pageClient.send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
        timeout: 5_000,
      }, 12_000);
      if (response?.exceptionDetails) {
        const details = response.exceptionDetails;
        const description = details.exception?.description ?? details.text ?? 'page evaluate threw';
        throw Object.assign(new Error(String(description).slice(0, 400)), { code: 'PROBE_EXECUTION_FAILED' });
      }
      return response?.result?.value;
    },
  };
}

const READY_EXPRESSION = `(() => ({
  readyState: document.readyState,
  path: location.pathname,
  hasHeading: Boolean(document.getElementById('page-heading')),
  hasShadowAction: Boolean(document.getElementById('shadow-host')?.shadowRoot?.getElementById('shadow-action')),
  hasFrameAction: Boolean(document.getElementById('child-frame')?.contentDocument?.getElementById('frame-action')),
}))()`;

async function preparePage(pageClient, fixtureUrl) {
  const navigate = await pageClient.send('Page.navigate', { url: fixtureUrl }, 10_000);
  if (navigate?.errorText) {
    throw Object.assign(new Error(`Page.navigate failed: ${navigate.errorText}`), { code: 'SETUP_NAVIGATION_FAILED' });
  }
  const deadline = Date.now() + PAGE_READY_TIMEOUT_MS;
  for (;;) {
    const response = await pageClient.send('Runtime.evaluate', { expression: READY_EXPRESSION, returnByValue: true }, 5_000);
    const state = response?.result?.value;
    if (state?.readyState === 'complete' && state.path === '/probe.html' && state.hasHeading && state.hasShadowAction && state.hasFrameAction) {
      return;
    }
    if (Date.now() > deadline) {
      throw Object.assign(new Error('fixture page did not become ready in time'), { code: 'SETUP_NOT_READY' });
    }
    await delay(20);
  }
}

/* ------------------------------------------------------------------ *
 * 场景执行
 * ------------------------------------------------------------------ */

async function loadProbeChain() {
  try {
    const [probeModule, mapModule, healModule] = await Promise.all([
      import(new URL('../mcp/browser_task/browser-readonly-probe.mjs', import.meta.url)),
      import(new URL('../mcp/browser_task/browser-interactive-map.mjs', import.meta.url)),
      import(new URL('../mcp/browser_task/stagehand-navigation-heal.mjs', import.meta.url)),
    ]);
    for (const [label, module, key] of [
      ['browser-readonly-probe.mjs', probeModule, 'executeReadOnlyProbe'],
      ['browser-readonly-probe.mjs', probeModule, 'validateReadOnlyProbeCode'],
      ['browser-interactive-map.mjs', mapModule, 'extractInteractiveMapInPage'],
      ['stagehand-navigation-heal.mjs', healModule, 'evaluateWithContextHeal'],
    ]) {
      if (typeof module[key] !== 'function') {
        throw new BaselineValidationError('PROBE_CHAIN_UNAVAILABLE', `${label} 缺少可调用导出 ${key}。`);
      }
    }
    return { probeModule, mapModule, healModule };
  } catch (error) {
    if (error instanceof BaselineValidationError) throw error;
    throw new BaselineValidationError('PROBE_CHAIN_UNAVAILABLE', `无法加载 AAP 探查模块：${describeError(error)}`);
  }
}

function assertProbeCodesAreReadOnly(probeModule) {
  for (const [name, code] of Object.entries(PROBE_CODES)) {
    if (typeof code !== 'string' || code.length === 0) {
      throw new BaselineValidationError('INVALID_PROBE', `探查代码 ${name} 为空。`);
    }
    probeModule.validateReadOnlyProbeCode(code);
  }
  try {
    probeModule.validateReadOnlyProbeCode('return document.cookie');
  } catch (error) {
    if (error?.code === 'READ_ONLY_PROBE_REJECTED') return { readOnlyGuard: 'rejected-credential-read' };
    throw error;
  }
  throw new BaselineValidationError('GUARDRAIL_MISSING', '只读探针未拦截 document.cookie 读取，基线不可信。');
}

function buildScenarioRunners({ mapModule, healModule }) {
  return {
    'ax-tree-structure': async ctx => {
      const response = await ctx.cdp.send('Accessibility.getFullAXTree', {}, 10_000);
      return summarizeAxTree(response?.nodes ?? []);
    },
    'interactive-element-locate': async ctx => await healModule.evaluateWithContextHeal(
      ctx.page,
      mapModule.extractInteractiveMapInPage,
      { maxElements: 80, pierceShadow: true, includeIframes: true },
    ),
    'table-text-extract': async ctx => {
      const output = await ctx.probe(PROBE_CODES.tableText, { timeoutMs: 3_000 });
      return output?.value ?? null;
    },
    'iframe-shadow-probe': async ctx => {
      const main = await ctx.probe(PROBE_CODES.framesAndShadow, { timeoutMs: 3_000 });
      const scoped = await ctx.probe(PROBE_CODES.frameScoped, { frame: '#child-frame', timeoutMs: 3_000 });
      const mainValue = main?.value ?? {};
      const scopedValue = scoped?.value ?? {};
      return {
        frameCount: mainValue.frameCount,
        sameOriginFrames: mainValue.sameOriginFrames,
        frameSrc: mainValue.frameSrc,
        shadowAction: mainValue.shadowAction,
        frameTitle: scopedValue.title,
        frameHeading: scopedValue.heading,
        frameAction: scopedValue.action,
      };
    },
    'scroll-then-locate': async ctx => {
      const output = await ctx.probe(PROBE_CODES.scrollThenLocate, { timeoutMs: 3_000 });
      return output?.value ?? null;
    },
    'timeout-error-path': async ctx => {
      let timeoutObserved = false;
      try {
        await ctx.probe(PROBE_CODES.busyLoop, { timeoutMs: 300 });
      } catch (error) {
        if (!isTimeoutError(error)) {
          throw Object.assign(new Error(`超时路径未表现为超时：${describeError(error)}`), { code: 'SCENARIO_ASSERTION_FAILED' });
        }
        timeoutObserved = true;
        ctx.signals.expectedTimeout = true;
        ctx.signals.timeoutText = clipText(rawErrorText(error));
      }
      if (!timeoutObserved) {
        throw Object.assign(new Error('超时路径未触发引擎级超时'), { code: 'SCENARIO_ASSERTION_FAILED' });
      }
      let errorObserved = false;
      try {
        await ctx.probe(PROBE_CODES.missingSelector, { timeoutMs: 3_000 });
      } catch (error) {
        if (!/PROBE_SELECTOR_MISSING/.test(describeError(error))) {
          throw Object.assign(new Error(`错误路径返回了非预期错误：${describeError(error)}`), { code: 'SCENARIO_ASSERTION_FAILED' });
        }
        errorObserved = true;
        ctx.signals.expectedError = true;
        ctx.signals.errorText = clipText(rawErrorText(error));
      }
      if (!errorObserved) {
        throw Object.assign(new Error('错误路径未抛出缺失选择器错误'), { code: 'SCENARIO_ASSERTION_FAILED' });
      }
      return { timeoutObserved, errorObserved };
    },
  };
}

function compactDetail(scenarioId, payload) {
  if (!payload || typeof payload !== 'object') return null;
  switch (scenarioId) {
    case 'ax-tree-structure':
      return { nodeCount: payload.nodeCount, namedCount: payload.namedCount };
    case 'interactive-element-locate':
      return {
        elements: Array.isArray(payload.elements) ? payload.elements.length : 0,
        shadowElementsCount: payload.shadowElementsCount ?? 0,
        iframeElementsCount: payload.iframeElementsCount ?? 0,
      };
    case 'table-text-extract':
      return { headers: payload.headers, totalRows: payload.totalRows };
    case 'iframe-shadow-probe':
      return { frameCount: payload.frameCount, sameOriginFrames: payload.sameOriginFrames, shadowAction: payload.shadowAction };
    case 'scroll-then-locate':
      return { scrollTop: payload.scrollTop, rectTop: payload.rectTop, rectBottom: payload.rectBottom, viewportHeight: payload.viewportHeight };
    case 'timeout-error-path':
      return { timeoutObserved: payload.timeoutObserved, errorObserved: payload.errorObserved };
    default:
      return null;
  }
}

async function runScenarioAttempts({ pageClient, pageAdapter, fixtureUrl, probeModule, runners, trials }) {
  const attempts = [];
  const signals = { expectedTimeout: false, expectedError: false, timeoutText: null, errorText: null };
  const ctx = {
    cdp: pageClient,
    page: pageAdapter,
    probe: (code, options) => probeModule.executeReadOnlyProbe(pageAdapter, code, options),
    signals,
  };
  for (const scenarioId of SCENARIO_IDS) {
    const runner = runners[scenarioId];
    const validate = SCENARIO_VALIDATORS[scenarioId];
    for (let ordinal = 1; ordinal <= trials; ordinal += 1) {
      signals.expectedTimeout = false;
      signals.expectedError = false;
      signals.timeoutText = null;
      signals.errorText = null;
      const record = {
        scenarioId,
        attempt: ordinal,
        status: 'error',
        stage: 'setup',
        measured: false,
        latencyMs: 0,
        errorCode: null,
        errorMessage: null,
        expectedTimeout: false,
        expectedError: false,
        timeoutText: null,
        errorText: null,
        detail: null,
      };
      const wallStart = performance.now();
      try {
        await preparePage(pageClient, fixtureUrl);
        record.stage = 'probe';
        const measuredStart = performance.now();
        const payload = await withDeadline(runner(ctx), ATTEMPT_DEADLINE_MS, 'ATTEMPT_DEADLINE');
        record.latencyMs = round2(performance.now() - measuredStart);
        record.measured = true;
        const failureReason = validate(payload);
        if (failureReason) {
          throw Object.assign(new Error(failureReason), { code: 'SCENARIO_ASSERTION_FAILED' });
        }
        record.status = 'ok';
        record.errorCode = null;
        record.errorMessage = null;
        record.detail = compactDetail(scenarioId, payload);
      } catch (error) {
        if (!record.measured) record.latencyMs = round2(performance.now() - wallStart);
        record.status = isTimeoutError(error) ? 'timeout' : 'error';
        record.errorCode = error?.code ?? 'UNKNOWN_ERROR';
        record.errorMessage = describeError(error);
        record.detail = null;
        // 预期故障只对整次成功（ok）的尝试成立：本次尝试失败即清空预期标记，失败本身按非预期计入，
        // 不产出 expected* 为真而 status 非 ok 的冲突记录（闸门同样会拒绝此类输入）。
        signals.expectedTimeout = false;
        signals.expectedError = false;
        const rawText = clipText(rawErrorText(error));
        if (record.status === 'timeout') {
          signals.timeoutText = rawText;
        } else {
          signals.errorText = rawText;
        }
      }
      record.expectedTimeout = signals.expectedTimeout;
      record.expectedError = signals.expectedError;
      record.timeoutText = signals.timeoutText;
      record.errorText = signals.errorText;
      attempts.push(record);
    }
  }
  return attempts;
}

function gitInfo(repoRoot) {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', windowsHide: true }).trim();
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8', windowsHide: true }).trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      throw new BaselineValidationError('ENVIRONMENT_UNAVAILABLE', 'git rev-parse HEAD 未返回完整提交哈希。');
    }
    return { commit, dirty: status.length > 0 };
  } catch (error) {
    if (error instanceof BaselineValidationError) throw error;
    throw new BaselineValidationError('ENVIRONMENT_UNAVAILABLE', `无法读取 git 状态：${describeError(error)}`);
  }
}

/**
 * 真实测量：只跑尝试并返回原始数据，不做分母闸门判定。
 * 闸门在 buildBaselineReport / validateBaselineReport 中，样本不足时一律拒绝出报告。
 */
export async function measureBaseline({ trialsPerScenario = REQUIRED_TRIALS_PER_SCENARIO } = {}) {
  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
  const git = gitInfo(repoRoot);
  const probeChain = await loadProbeChain();
  const guardrails = assertProbeCodesAreReadOnly(probeChain.probeModule);
  const chromePath = resolveChromePath();
  const fixture = buildFixtureFiles();
  const startedAt = new Date().toISOString();
  const startedWall = performance.now();

  const server = await startFixtureServer(fixture);
  const fixtureUrl = `http://127.0.0.1:${server.port}/probe.html`;
  let browser = null;
  let attempts = [];
  let cleanup = null;
  try {
    browser = await launchIsolatedChrome({ chromePath });
    const pageAdapter = createPageAdapter(browser.pageClient);
    const runners = buildScenarioRunners({ mapModule: probeChain.mapModule, healModule: probeChain.healModule });
    await browser.pageClient.send('Page.enable', {}, 10_000);
    attempts = await runScenarioAttempts({
      pageClient: browser.pageClient,
      pageAdapter,
      fixtureUrl,
      probeModule: probeChain.probeModule,
      runners,
      trials: trialsPerScenario,
    });
  } finally {
    if (browser) cleanup = await shutdownBrowser(browser);
    await server.close();
  }

  if (!cleanup) {
    throw new BaselineValidationError('CLEANUP_FAILED', '浏览器未成功启动，缺少清理核验结果。');
  }

  const finishedAt = new Date().toISOString();
  const durationMs = round2(performance.now() - startedWall);
  const environment = {
    gitCommit: git.commit,
    gitDirty: git.dirty,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    chromePath,
    chromeProduct: String(browser.versionInfo?.product ?? '').trim() || 'unknown',
    chromeRevision: String(browser.versionInfo?.revision ?? '').trim() || 'unknown',
    headlessMode: '--headless=new',
    isolatedProfile: true,
    profilePrefix: PROFILE_PREFIX,
    networkPolicy: 'host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    fixtureOrigin: 'http://127.0.0.1',
    probeChain: [
      'mcp/browser_task/browser-readonly-probe.mjs#executeReadOnlyProbe',
      'mcp/browser_task/browser-readonly-probe.mjs#validateReadOnlyProbeCode',
      'mcp/browser_task/browser-interactive-map.mjs#extractInteractiveMapInPage',
      'mcp/browser_task/stagehand-navigation-heal.mjs#evaluateWithContextHeal',
    ],
    probeChainTransport: 'raw CDP over Node global WebSocket（本环境未安装 node_modules，MCP stdio 服务端与 L2 付费模型代理不可用）',
    guardrails,
    scenarioSetHash: scenarioSetHash(),
    fixtureHash: fixtureHash(),
    trialsPerScenario,
  };

  return { startedAt, finishedAt, durationMs, environment, attempts, cleanup };
}

async function runBaseline({ command }) {
  const measurement = await measureBaseline({ trialsPerScenario: REQUIRED_TRIALS_PER_SCENARIO });
  return buildBaselineReport({
    command,
    startedAt: measurement.startedAt,
    finishedAt: measurement.finishedAt,
    durationMs: measurement.durationMs,
    environment: measurement.environment,
    attempts: measurement.attempts,
    cleanup: measurement.cleanup,
    limitations: [
      '本基线只覆盖浏览器探查；Desktop AX 3 应用 × 30 因 HOST-SAFE-01 未执行，不进分母。',
      'Q1 只冻结 P50/P95/max、超时率与错误率，不含 Q3 或年末达标判定。',
      '探查链路为 AAP 零依赖探查模块 + 原生 CDP，未经过 MCP stdio 服务端。',
      '探查代码在页面内串行执行，样本来自同一台主机与同一 Chrome 进程，不代表跨机器分布。',
    ],
  });
}

function formatSummary(report) {
  const baseline = report.summary.comparisonBaseline;
  const lines = [
    `schema: ${report.schema}`,
    `git: ${report.environment.gitCommit} (dirty=${report.environment.gitDirty})`,
    `chrome: ${report.environment.chromeProduct} | node: ${report.environment.node} | ${report.environment.platform}/${report.environment.arch}`,
    `denominator: ${report.summary.totalAttempts}（${report.coverage.browser.scenarios} 场景 × ${report.coverage.browser.trialsPerScenario}）`,
    `success/unexpected-timeout/unexpected-error: ${report.summary.successRate} / ${report.summary.unexpectedTimeoutRate} / ${report.summary.unexpectedErrorRate}`,
    `raw timeout/error（含场景 6 预期项）: ${report.summary.rawTimeoutCount} / ${report.summary.rawErrorCount}（${report.summary.rawTimeoutRate} / ${report.summary.rawErrorRate}）`,
    `latency ms p50/p95/max（全 ${report.summary.totalAttempts} 次）: ${report.summary.latencyMs.p50} / ${report.summary.latencyMs.p95} / ${report.summary.latencyMs.max}`,
    `comparison baseline ms p50/p95/max（${baseline.attempts} 次，剔除 ${baseline.excludedScenarioIds.join(',')}）: ${baseline.latencyMs.p50} / ${baseline.latencyMs.p95} / ${baseline.latencyMs.max}`,
  ];
  for (const entry of report.summary.perScenario) {
    lines.push(
      `- ${entry.scenarioId}: n=${entry.attempts} ok=${entry.ok} timeout=${entry.timeout} error=${entry.error} `
      + `expectedTimeout=${entry.expectedTimeout} expectedError=${entry.expectedError} `
      + `p50=${entry.latencyMs.p50} p95=${entry.latencyMs.p95} max=${entry.latencyMs.max}`,
    );
  }
  lines.push(`desktop AX: ${report.coverage.desktopAx.status}（0 次，不进分母）`);
  lines.push(`cleanup: residual=${report.cleanup.residualProcesses} profileRemoved=${report.cleanup.profileRemoved}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * 自检（纯函数，不启动浏览器）
 * ------------------------------------------------------------------ */

function syntheticAttempts({ trials = REQUIRED_TRIALS_PER_SCENARIO, failing = 0, timingOut = 0, expectedFaults = true } = {}) {
  const attempts = [];
  for (const scenarioId of SCENARIO_IDS) {
    for (let ordinal = 1; ordinal <= trials; ordinal += 1) {
      const index = attempts.length;
      const status = index < failing ? 'error' : (index < failing + timingOut ? 'timeout' : 'ok');
      const record = {
        scenarioId,
        attempt: ordinal,
        status,
        latencyMs: round2(10 + index),
        expectedTimeout: false,
        expectedError: false,
        timeoutText: null,
        errorText: null,
      };
      if (status === 'timeout') record.timeoutText = `synthetic timeout #${index}`;
      if (status === 'error') record.errorText = `synthetic error #${index}`;
      if (expectedFaults && scenarioId === EXPECTED_FAULT_SCENARIO_ID && status === 'ok') {
        record.expectedTimeout = true;
        record.timeoutText = 'Internal error';
        record.expectedError = true;
        record.errorText = 'PROBE_SELECTOR_MISSING: #missing-control';
      }
      attempts.push(record);
    }
  }
  return attempts;
}

export function runSelfTest() {
  const results = [];
  const check = (name, fn) => {
    fn();
    results.push(name);
  };
  const throws = (fn, code) => {
    try {
      fn();
    } catch (error) {
      if (error?.code === code) return;
      throw new Error(`expected ${code}, got ${error?.code ?? describeError(error)}`);
    }
    throw new Error(`expected ${code}, but no error was thrown`);
  };

  check('percentile nearest-rank', () => {
    const values = Array.from({ length: 100 }, (_, index) => index + 1);
    if (percentile(values, 50) !== 50) throw new Error('p50 mismatch');
    if (percentile(values, 95) !== 95) throw new Error('p95 mismatch');
    if (percentile([7], 95) !== 7) throw new Error('single-sample p95 mismatch');
  });

  check('denominator keeps failures and timeouts', () => {
    const attempts = syntheticAttempts({ failing: 3, timingOut: 2 });
    const summary = summarizeAttempts(attempts);
    if (summary.totalAttempts !== REQUIRED_TOTAL_ATTEMPTS) throw new Error('denominator shrank');
    if (summary.ok !== REQUIRED_TOTAL_ATTEMPTS - 5) throw new Error('ok count mismatch');
    if (summary.timeout !== 2 || summary.error !== 3) throw new Error('failure counts mismatch');
    if (summary.successRate !== round6((REQUIRED_TOTAL_ATTEMPTS - 5) / REQUIRED_TOTAL_ATTEMPTS)) throw new Error('success rate mismatch');
    if (summary.latencyMs.sampleCount !== REQUIRED_TOTAL_ATTEMPTS) throw new Error('latency samples must include failures');
    if (summary.expectedTimeout !== REQUIRED_TRIALS_PER_SCENARIO) throw new Error('expected timeout count mismatch');
    if (summary.expectedError !== REQUIRED_TRIALS_PER_SCENARIO) throw new Error('expected error count mismatch');
    if (summary.unexpectedTimeout !== 2 || summary.unexpectedError !== 3) throw new Error('unexpected counts must equal status failures');
    if (summary.rawTimeoutCount !== 2 + REQUIRED_TRIALS_PER_SCENARIO) throw new Error('raw timeout count mismatch');
    if (summary.rawErrorCount !== 3 + REQUIRED_TRIALS_PER_SCENARIO) throw new Error('raw error count mismatch');
    if (summary.unexpectedTimeoutRate !== round6(2 / REQUIRED_TOTAL_ATTEMPTS)) throw new Error('headline timeout rate mismatch');
    if (summary.rawTimeoutRate !== round6((2 + REQUIRED_TRIALS_PER_SCENARIO) / REQUIRED_TOTAL_ATTEMPTS)) throw new Error('raw timeout rate mismatch');
    const faultEntry = summary.perScenario.find(entry => entry.scenarioId === EXPECTED_FAULT_SCENARIO_ID);
    if (faultEntry.unexpectedTimeout !== 0 || faultEntry.unexpectedError !== 0) throw new Error('expected faults must not count as unexpected');
    if (faultEntry.rawTimeoutCount !== REQUIRED_TRIALS_PER_SCENARIO) throw new Error('fault scenario raw count mismatch');
  });

  check('comparison baseline excludes the synthetic timeout scenario', () => {
    const summary = summarizeAttempts(syntheticAttempts());
    const baseline = summary.comparisonBaseline;
    if (baseline.attempts !== REQUIRED_COMPARISON_BASELINE_ATTEMPTS) throw new Error('comparison denominator mismatch');
    if (baseline.scenarioIds.includes(EXPECTED_FAULT_SCENARIO_ID)) throw new Error('comparison baseline must exclude the fault scenario');
    if (stableStringify(baseline.excludedScenarioIds) !== stableStringify([EXPECTED_FAULT_SCENARIO_ID])) throw new Error('comparison baseline must exclude exactly the fault scenario');
    if (baseline.latencyMs.sampleCount !== REQUIRED_COMPARISON_BASELINE_ATTEMPTS) throw new Error('comparison latency samples mismatch');
    if (summary.latencyMs.sampleCount !== REQUIRED_TOTAL_ATTEMPTS) throw new Error('global latency must keep every sample');
    const missing = JSON.parse(JSON.stringify(summary));
    delete missing.comparisonBaseline;
    throws(() => assertCompleteCoverage(missing), 'SUMMARY_INVALID');
    const wrongSet = JSON.parse(JSON.stringify(summary));
    wrongSet.comparisonBaseline.scenarioIds = [...SCENARIO_IDS];
    throws(() => assertCompleteCoverage(wrongSet), 'SCENARIO_SET_MISMATCH');
    const shrunkSamples = JSON.parse(JSON.stringify(summary));
    shrunkSamples.comparisonBaseline.latencyMs.sampleCount = 149;
    throws(() => assertCompleteCoverage(shrunkSamples), 'COUNT_MISMATCH');
    const brokenIdentity = JSON.parse(JSON.stringify(summary));
    brokenIdentity.rawTimeoutCount = brokenIdentity.unexpectedTimeout + brokenIdentity.expectedTimeout + 1;
    throws(() => assertCompleteCoverage(brokenIdentity), 'COUNT_MISMATCH');
  });

  check('timeout classification is context aware', () => {
    if (!isTimeoutError(Object.assign(new Error('Internal error'), { code: 'CDP_PROTOCOL_ERROR', engineTimeoutRequested: true }))) {
      throw new Error('engine-level timeout must classify as timeout');
    }
    if (isTimeoutError(Object.assign(new Error('Internal error'), { code: 'CDP_PROTOCOL_ERROR' }))) {
      throw new Error('bare Internal error must not classify as timeout');
    }
    if (!isTimeoutError(Object.assign(new Error('CDP_TIMEOUT: Runtime.evaluate exceeded 15000ms'), { code: 'CDP_TIMEOUT' }))) {
      throw new Error('CDP_TIMEOUT must classify as timeout');
    }
    if (!isTimeoutError(Object.assign(new Error('ATTEMPT_DEADLINE: exceeded 30000ms'), { code: 'ATTEMPT_DEADLINE' }))) {
      throw new Error('ATTEMPT_DEADLINE must classify as timeout');
    }
    if (isTimeoutError(new Error('Cannot find context with specified id'))) {
      throw new Error('generic protocol error must not classify as timeout');
    }
    if (!clipText('x'.repeat(RAW_TEXT_LIMIT + 10)).endsWith('[truncated]')) {
      throw new Error('clipText must mark truncation');
    }
  });

  check('empty and malformed input fails closed', () => {
    const base = { expectedTimeout: false, expectedError: false, timeoutText: null, errorText: null };
    throws(() => summarizeAttempts([]), 'EMPTY_DENOMINATOR');
    throws(() => summarizeAttempts(null), 'EMPTY_DENOMINATOR');
    throws(() => percentile([], 50), 'EMPTY_DENOMINATOR');
    throws(() => summarizeAttempts([{ ...base, scenarioId: 'ax-tree-structure', attempt: 1, status: 'weird', latencyMs: 5 }]), 'MALFORMED_ATTEMPT');
    throws(() => summarizeAttempts([{ ...base, scenarioId: 'ax-tree-structure', attempt: 1, status: 'ok', latencyMs: Number.NaN }]), 'MALFORMED_ATTEMPT');
    throws(() => summarizeAttempts([{ scenarioId: 'nope', attempt: 1, status: 'ok', latencyMs: 5 }]), 'UNKNOWN_SCENARIO');
    throws(() => summarizeAttempts([
      { ...base, scenarioId: 'ax-tree-structure', attempt: 1, status: 'ok', latencyMs: 5 },
      { ...base, scenarioId: 'ax-tree-structure', attempt: 1, status: 'ok', latencyMs: 6 },
    ]), 'DUPLICATE_ATTEMPT');
    throws(() => summarizeAttempts([
      { ...base, scenarioId: 'ax-tree-structure', attempt: 2, status: 'ok', latencyMs: 5 },
    ]), 'MISSING_ATTEMPT');
    throws(() => summarizeAttempts([
      { ...base, scenarioId: 'ax-tree-structure', attempt: 1, status: 'ok', latencyMs: 5, expectedTimeout: 'yes' },
    ]), 'MALFORMED_ATTEMPT');
    throws(() => summarizeAttempts([
      { ...base, scenarioId: 'ax-tree-structure', attempt: 1, status: 'ok', latencyMs: 5, expectedError: true, errorText: 'x' },
    ]), 'UNEXPECTED_FAULT_FLAG');
    throws(() => summarizeAttempts([
      { ...base, scenarioId: EXPECTED_FAULT_SCENARIO_ID, attempt: 1, status: 'ok', latencyMs: 5, expectedTimeout: true },
    ]), 'RAW_TEXT_MISSING');
    throws(() => summarizeAttempts([
      { ...base, scenarioId: 'ax-tree-structure', attempt: 1, status: 'timeout', latencyMs: 5 },
    ]), 'RAW_TEXT_MISSING');
    throws(() => summarizeAttempts([
      { ...base, scenarioId: 'ax-tree-structure', attempt: 1, status: 'error', latencyMs: 5 },
    ]), 'RAW_TEXT_MISSING');
  });

  check('insufficient denominator fails closed', () => {
    const short = syntheticAttempts({ trials: REQUIRED_TRIALS_PER_SCENARIO - 1 });
    const summary = summarizeAttempts(short);
    throws(() => assertCompleteCoverage(summary), 'INSUFFICIENT_DENOMINATOR');
    throws(() => buildBaselineReport({
      environment: syntheticEnvironment(),
      cleanup: syntheticCleanup(),
      attempts: short,
    }), 'INSUFFICIENT_DENOMINATOR');
  });

  check('complete report validates and tampering is rejected', () => {
    const report = buildBaselineReport({
      command: 'self-test',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:01:00.000Z',
      durationMs: 60_000,
      environment: syntheticEnvironment(),
      cleanup: syntheticCleanup(),
      attempts: syntheticAttempts({ failing: 4, timingOut: 1 }),
    });
    validateBaselineReport(report);
    const tampered = JSON.parse(JSON.stringify(report));
    tampered.summary.unexpectedTimeoutRate = 0;
    throws(() => validateBaselineReport(tampered), 'SUMMARY_MISMATCH');
    const tamperedRaw = JSON.parse(JSON.stringify(report));
    tamperedRaw.summary.rawErrorCount = 0;
    throws(() => validateBaselineReport(tamperedRaw), 'SUMMARY_MISMATCH');
    const shrunk = JSON.parse(JSON.stringify(report));
    shrunk.attempts = shrunk.attempts.slice(0, 179);
    throws(() => validateBaselineReport(shrunk), 'INSUFFICIENT_DENOMINATOR');
    const dirtyCleanup = JSON.parse(JSON.stringify(report));
    dirtyCleanup.cleanup.residualProcesses = 2;
    throws(() => validateBaselineReport(dirtyCleanup), 'CLEANUP_FAILED');
    const unblocked = JSON.parse(JSON.stringify(report));
    unblocked.coverage.desktopAx.attempts = 90;
    throws(() => validateBaselineReport(unblocked), 'COVERAGE_VIOLATION');
  });

  check('scenario set and fixture hashes are stable', () => {
    if (new Set(SCENARIO_IDS).size !== SCENARIO_IDS.length) throw new Error('duplicate scenario ids');
    if (SCENARIO_IDS.length !== 6) throw new Error('scenario set must hold 6 scenarios');
    if (REQUIRED_TOTAL_ATTEMPTS !== 180) throw new Error('total attempts must be 180');
    if (!/^sha256:[0-9a-f]{64}$/.test(scenarioSetHash())) throw new Error('scenarioSetHash format');
    if (!/^sha256:[0-9a-f]{64}$/.test(fixtureHash())) throw new Error('fixtureHash format');
    if (scenarioSetHash() !== scenarioSetHash()) throw new Error('scenarioSetHash is unstable');
    if (fixtureHash() !== fixtureHash()) throw new Error('fixtureHash is unstable');
  });

  check('scenario validators reject wrong payloads', () => {
    for (const [id, validator] of Object.entries(SCENARIO_VALIDATORS)) {
      if (typeof validator !== 'function') throw new Error(`validator for ${id} is missing`);
      if (validator({}) === null) throw new Error(`validator for ${id} accepted an empty payload`);
    }
    if (SCENARIO_VALIDATORS['table-text-extract']({
      title: 'AAP OKR Probe Fixture',
      heading: 'AAP OKR probe fixture',
      summary: 'x',
      headers: ['Metric', 'Value'],
      totalRows: 12,
      firstRow: { Metric: FIXTURE_METRICS[0][0] },
    }) !== null) {
      throw new Error('table validator rejected a valid payload');
    }
  });

  check('cli parsing fails closed', () => {
    const options = parseCliArgs(['--json', '--out', 'report.json']);
    if (options.json !== true || options.out !== 'report.json' || options.selfTest !== false) throw new Error('cli parsing mismatch');
    throws(() => parseCliArgs(['--trials', '5']), 'INVALID_ARGS');
    throws(() => parseCliArgs(['--out']), 'INVALID_ARGS');
    throws(() => parseCliArgs(['--out', '--json']), 'INVALID_ARGS');
    throws(() => parseCliArgs(['--self-test', '--json']), 'INVALID_ARGS');
  });

  check('ax tree summary is pure and total', () => {
    const summary = summarizeAxTree([
      { role: { value: 'heading' }, name: { value: 'H' } },
      { role: { value: 'button' }, name: { value: 'B' } },
      { role: { value: 'generic' } },
    ]);
    if (summary.nodeCount !== 3 || summary.namedCount !== 2 || summary.roles.button !== 1) throw new Error('ax summary mismatch');
    throws(() => summarizeAxTree(null), 'AX_TREE_INVALID');
  });

  return results;
}

function syntheticEnvironment() {
  return {
    gitCommit: '0'.repeat(40),
    gitDirty: false,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    chromePath: 'chrome',
    chromeProduct: 'HeadlessChrome/0.0.0.0',
    chromeRevision: '0',
    headlessMode: '--headless=new',
    isolatedProfile: true,
    scenarioSetHash: scenarioSetHash(),
    fixtureHash: fixtureHash(),
  };
}

function syntheticCleanup() {
  return { browserClosed: true, childExited: true, profileRemoved: true, residualProcesses: 0 };
}

async function main() {
  let options;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`参数错误：${describeError(error)}`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (options.selfTest) {
    const results = runSelfTest();
    process.stdout.write(`self-test ok（${results.length} 项）：\n${results.map(item => `- ${item}`).join('\n')}\n`);
    return;
  }

  const command = `node ${process.argv.slice(1).join(' ')}`;
  let report;
  try {
    report = await runBaseline({ command });
  } catch (error) {
    console.error(`基线失败（${error?.code ?? 'UNKNOWN'}）：${describeError(error)}`);
    process.exitCode = 1;
    return;
  }

  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (options.out) {
    const target = path.resolve(options.out);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, serialized, 'utf8');
  }
  if (options.json) {
    process.stdout.write(serialized);
  } else {
    process.stdout.write(`${formatSummary(report)}\n`);
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  await main();
}
