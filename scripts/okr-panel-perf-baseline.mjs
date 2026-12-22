#!/usr/bin/env node
/**
 * AAP Stagehand 扩展面板离线交互性能基线。
 *
 * 约束：
 * - 仅使用 Node 内置模块与系统 Chrome/Edge 可执行文件。
 * - 仅访问 127.0.0.1 本地静态服务；通过 CDP 注入只读 fixture mock，不加载真实扩展 worker，
 *   不调用模型、不外网、不产生真实外部副作用。
 * - 所有失败、超时、错误、意外非回环请求、残留进程或清理失败均保持非零退出。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const EXT_DIR = path.join(REPO_ROOT, 'mcp', 'browser_task', 'stagehand-extension');
export const EXTENSION_VERSION = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8')).version;
const DEFAULT_SAMPLES = 20;
const MIN_SAMPLES = 20;
const DEFAULT_TIMEOUT_MS = 5000;
const VIEWPORT = { width: 420, height: 590, deviceScaleFactor: 2 };
const SCENARIO_ORDER = [
  'panel_open_first_paint',
  'theme_switch',
  'tab_switch',
  'input_type',
  'input_clear',
  'button_action',
  'allow_action',
];
const SCENARIO_DESCRIPTIONS = {
  panel_open_first_paint:
    '从 Page.navigate 到 populated pair.html 首屏数据/样式就绪，再完成两帧 requestAnimationFrame',
  theme_switch:
    '通过 CDP prefers-color-scheme 在 dark/light 间交替切换，校验 colorScheme 与背景亮度，再完成两帧 requestAnimationFrame',
  tab_switch:
    '真实鼠标点击 headers/pair 标签交替切换，校验 aria-selected 与面板可见性，再完成两帧 requestAnimationFrame',
  input_type:
    '聚焦第一行 Header 值输入框，用 CDP Input.insertText 输入 perf-value，校验值，再完成两帧 requestAnimationFrame',
  input_clear:
    '聚焦含 perf-clear-me 的第一行 Header 值输入框，Ctrl/Cmd+A 后 Backspace 清空，校验空值，再完成两帧 requestAnimationFrame',
  button_action:
    '真实鼠标点击 #btn-add-header，校验新增一行且焦点进入新行输入框，再完成两帧 requestAnimationFrame',
  allow_action:
    'empty fixture 中真实鼠标点击 #allow-current，校验 #unpair 可见可用、#allow-current 隐藏、mock canUnpair 为真，再完成两帧 requestAnimationFrame',
};
const HELP_TEXT = `用法:
  node scripts/okr-panel-perf-baseline.mjs [--out <json路径>] [--samples <n>] [--timeout-ms <ms>] [--browser <chrome或edge路径>]

选项:
  --out <file>       同时把完整 JSON 写入该文件（自动创建父目录）
  --samples <n>      每个场景样本数，最小 20，默认 20
  --timeout-ms <ms>  单样本超时（毫秒），默认 5000
  --browser <path>   指定 Chrome/Edge 可执行文件；省略时自动探测系统安装
  --help             显示帮助`;

class TimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TimeoutError';
    this.timedOut = true;
  }
}

function createAbortError(message = '操作已取消') {
  const error = new Error(message);
  error.name = 'AbortError';
  error.aborted = true;
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const reason = signal.reason;
    if (reason instanceof Error) throw reason;
    throw createAbortError();
  }
}

export function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function abortableDelay(ms, signal) {
  if (!signal) return delay(ms);
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      try {
        throwIfAborted(signal);
      } catch (error) {
        reject(error);
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function roundMs(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Math.round(value * 1000) / 1000;
}

export function nearestRankPercentile(values, percentile) {
  const p = Number(percentile);
  if (!Number.isFinite(p) || p < 0 || p > 100) {
    throw new RangeError(`percentile 必须在 0 到 100 之间: ${percentile}`);
  }
  const numbers = values
    .map(Number)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  if (numbers.length === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * numbers.length));
  return numbers[Math.min(numbers.length, rank) - 1];
}

export function summarizeSamples(rawSamples) {
  const samples = rawSamples.map((sample, index) => {
    const durationMs = Number.isFinite(sample.durationMs) ? Math.max(0, Number(sample.durationMs)) : 0;
    const ok = Boolean(sample.ok);
    const timedOut = Boolean(sample.timedOut);
    const item = {
      index: Number.isInteger(sample.index) ? sample.index : index,
      ok,
      timedOut,
      durationMs: roundMs(durationMs),
    };
    if (sample.error) item.error = String(sample.error);
    if (sample.phase) item.phase = String(sample.phase);
    return item;
  });
  const sampleCount = samples.length;
  const successes = samples.filter(sample => sample.ok && !sample.timedOut).length;
  const timeouts = samples.filter(sample => sample.timedOut).length;
  const failures = samples.filter(sample => !sample.ok && !sample.timedOut).length;
  const durations = samples.map(sample => sample.durationMs);
  const sum = durations.reduce((total, value) => total + value, 0);
  return {
    sampleCount,
    successes,
    failures,
    timeouts,
    successRate: sampleCount ? successes / sampleCount : 0,
    failureRate: sampleCount ? failures / sampleCount : 0,
    timeoutRate: sampleCount ? timeouts / sampleCount : 0,
    p50Ms: roundMs(nearestRankPercentile(durations, 50)),
    p95Ms: roundMs(nearestRankPercentile(durations, 95)),
    maxMs: sampleCount ? roundMs(Math.max(...durations)) : null,
    minMs: sampleCount ? roundMs(Math.min(...durations)) : null,
    meanMs: sampleCount ? roundMs(sum / sampleCount) : null,
    rawSamples: samples,
  };
}

export function classifyNetworkUrl(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl));
  } catch {
    return 'non-network';
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return 'non-network';
  const host = url.hostname.toLowerCase();
  if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1') return 'loopback';
  return 'unexpected';
}

export function isLoopbackUrl(rawUrl) {
  return classifyNetworkUrl(rawUrl) === 'loopback';
}

export function computeExitCode({ scenarios = {}, summary = {}, cleanup = {}, fatalError = null } = {}) {
  if (fatalError) return 1;
  const scenarioFailed = SCENARIO_ORDER.some(name => {
    const scenario = scenarios[name];
    return (
    !scenario ||
    scenario.sampleCount < MIN_SAMPLES ||
    scenario.failures > 0 ||
    scenario.timeouts > 0 ||
    scenario.successes !== scenario.sampleCount ||
    (scenario.consoleErrorCount || 0) > 0 ||
    (scenario.pageErrorCount || 0) > 0 ||
    (scenario.failedRequestCount || 0) > 0 ||
    (scenario.httpErrorCount || 0) > 0 ||
    (scenario.crashCount || 0) > 0 ||
    (scenario.logErrorCount || 0) > 0 ||
    (scenario.unexpectedRequestCount || 0) > 0
    );
  });
  const runtimeFailed =
    (summary.failures || 0) > 0 ||
    (summary.timeouts || 0) > 0 ||
    (summary.successes || 0) !== (summary.totalSamples || 0) ||
    (summary.consoleErrorCount || 0) > 0 ||
    (summary.pageErrorCount || 0) > 0 ||
    (summary.failedRequestCount || 0) > 0 ||
    (summary.httpErrorCount || 0) > 0 ||
    (summary.crashCount || 0) > 0 ||
    (summary.logErrorCount || 0) > 0 ||
    (summary.unexpectedRequestCount || 0) > 0;
  const cleanupFailed =
    !cleanup.browserExited ||
    Boolean(cleanup.forceKilled) ||
    (cleanup.leftoverProcessCount || 0) > 0 ||
    !cleanup.serverClosed ||
    !cleanup.profileRemoved ||
    (cleanup.errors?.length || 0) > 0;
  return scenarioFailed || runtimeFailed || cleanupFailed ? 1 : 0;
}

function parseIntegerOption(raw, name, minimum) {
  if (!/^\d+$/.test(String(raw))) throw new Error(`${name} 必须是整数: ${raw}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${name} 必须 >= ${minimum}: ${raw}`);
  }
  return value;
}

export function parseArgs(argv) {
  const options = {
    samples: DEFAULT_SAMPLES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    out: null,
    browser: null,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const takeValue = () => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} 缺少参数值`);
      index += 1;
      return value;
    };
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--samples') {
      options.samples = parseIntegerOption(takeValue(), '--samples', MIN_SAMPLES);
    } else if (arg.startsWith('--samples=')) {
      options.samples = parseIntegerOption(arg.slice('--samples='.length), '--samples', MIN_SAMPLES);
    } else if (arg === '--timeout-ms') {
      options.timeoutMs = parseIntegerOption(takeValue(), '--timeout-ms', 100);
    } else if (arg.startsWith('--timeout-ms=')) {
      options.timeoutMs = parseIntegerOption(arg.slice('--timeout-ms='.length), '--timeout-ms', 100);
    } else if (arg === '--out') {
      options.out = takeValue();
    } else if (arg.startsWith('--out=')) {
      options.out = arg.slice('--out='.length);
      if (!options.out) throw new Error('--out 不能为空');
    } else if (arg === '--browser') {
      options.browser = takeValue();
    } else if (arg.startsWith('--browser=')) {
      options.browser = arg.slice('--browser='.length);
      if (!options.browser) throw new Error('--browser 不能为空');
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return options;
}

function isExecutableFile(candidate) {
  try {
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultBrowserCandidates() {
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    return [
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ];
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
  ];
}

export function resolveBrowser(explicit) {
  if (explicit) {
    const direct = path.resolve(explicit);
    if (isExecutableFile(direct)) return direct;
    const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    const suffixes = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
    for (const dir of pathDirs) {
      for (const suffix of suffixes) {
        const candidate = path.join(dir, explicit + suffix);
        if (isExecutableFile(candidate)) return candidate;
      }
    }
    throw new Error(`找不到 --browser 指定的浏览器可执行文件: ${explicit}`);
  }
  for (const candidate of defaultBrowserCandidates()) {
    if (isExecutableFile(candidate)) return candidate;
  }
  throw new Error(`未找到系统 Chrome/Edge，候选路径: ${defaultBrowserCandidates().join(', ')}`);
}

function getGitInfo() {
  try {
    const run = args => execFileSync('git', args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return {
      sha: run(['rev-parse', 'HEAD']),
      branch: run(['branch', '--show-current']) || null,
      subject: run(['log', '-1', '--format=%s']) || null,
    };
  } catch (error) {
    return {
      sha: null,
      branch: null,
      subject: null,
      error: String(error?.message || error),
    };
  }
}

function quoteCommandPart(value) {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(value)) return value;
  return `"${String(value).replaceAll('"', '\\"')}"`;
}

function getCommandInfo(options) {
  const scriptRelative = path.relative(REPO_ROOT, __filename).split(path.sep).join('/');
  const args = process.argv.slice(2);
  return {
    argv: process.argv.slice(),
    script: scriptRelative,
    cwd: process.cwd(),
    execPath: process.execPath,
    commandLine: ['node', scriptRelative, ...args].map(quoteCommandPart).join(' '),
    outPath: options.out ? path.resolve(options.out) : null,
  };
}

function getDeviceInfo() {
  const cpus = os.cpus();
  return {
    hostname: os.hostname(),
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    cpuModel: cpus[0]?.model || null,
    cpuCount: cpus.length,
    totalMemoryBytes: os.totalmem(),
    freeMemoryBytes: os.freemem(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || null,
    node: process.version,
    v8: process.versions.v8,
  };
}

function createEmptySummary() {
  return {
    totalSamples: 0,
    successes: 0,
    failures: 0,
    timeouts: 0,
    longTaskCount: 0,
    longTasks: [],
    consoleErrorCount: 0,
    consoleErrors: [],
    pageErrorCount: 0,
    pageErrors: [],
    failedRequestCount: 0,
    failedRequests: [],
    httpErrorCount: 0,
    httpErrors: [],
    crashCount: 0,
    crashes: [],
    logErrorCount: 0,
    logErrors: [],
    unexpectedRequestCount: 0,
    unexpectedRequests: [],
    offlineRequestAudit: {
      totalRequests: 0,
      loopbackRequests: 0,
      nonNetworkRequests: 0,
      unexpectedRequests: 0,
      allowedLoopbackHosts: ['127.0.0.1', 'localhost', '::1'],
      hostResolverRules: 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
    },
  };
}

function createBaseReport(options) {
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    ok: false,
    exitCode: 1,
    commit: getGitInfo(),
    runtime: {
      node: process.version,
      v8: process.versions.v8,
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
    },
    browser: {
      executable: null,
      version: null,
      protocolVersion: null,
      userAgent: null,
      pid: null,
      headlessMode: 'headless=new',
      isolation: {
        freshUserDataDir: true,
        hostResolverRules: 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
        localServerHost: '127.0.0.1',
        extensionFixture: 'mcp/browser_task/stagehand-extension/pair.html',
        runtimeMock: 'CDP Page.addScriptToEvaluateOnNewDocument',
      },
    },
    device: getDeviceInfo(),
    command: getCommandInfo(options),
    config: {
      samplesPerScenario: options.samples,
      minSamplesPerScenario: MIN_SAMPLES,
      timeoutMs: options.timeoutMs,
      viewport: VIEWPORT,
      scenarioOrder: SCENARIO_ORDER,
      offlineOnly: true,
      outPath: options.out ? path.resolve(options.out) : null,
      timer: 'Node performance.now()',
      percentileMethod: 'nearest-rank',
    },
    scenarios: {},
    summary: createEmptySummary(),
    cleanup: {
      browserCloseRequested: false,
      browserExited: false,
      browserExitCode: null,
      browserSignal: null,
      forceKilled: false,
      forceKilledPids: [],
      chromePids: [],
      leftoverPids: [],
      leftoverProcessCount: 0,
      serverClosed: false,
      profileDir: null,
      profileRemoved: false,
      errors: [],
    },
  };
}

function createTelemetry() {
  return {
    current: { scenario: null, sample: null },
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
    httpErrors: [],
    crashes: [],
    logErrors: [],
    unexpectedRequests: [],
    requests: [],
    longTasks: [],
    requestUrls: new Map(),
  };
}

function buildSummary(scenarios, telemetry) {
  const scenarioValues = Object.values(scenarios);
  const requests = telemetry.requests;
  return {
    totalSamples: scenarioValues.reduce((total, scenario) => total + (scenario.sampleCount || 0), 0),
    successes: scenarioValues.reduce((total, scenario) => total + (scenario.successes || 0), 0),
    failures: scenarioValues.reduce((total, scenario) => total + (scenario.failures || 0), 0),
    timeouts: scenarioValues.reduce((total, scenario) => total + (scenario.timeouts || 0), 0),
    longTaskCount: telemetry.longTasks.length,
    longTasks: telemetry.longTasks.slice(),
    consoleErrorCount: telemetry.consoleErrors.length,
    consoleErrors: telemetry.consoleErrors.slice(),
    pageErrorCount: telemetry.pageErrors.length,
    pageErrors: telemetry.pageErrors.slice(),
    failedRequestCount: telemetry.failedRequests.length,
    failedRequests: telemetry.failedRequests.slice(),
    httpErrorCount: telemetry.httpErrors.length,
    httpErrors: telemetry.httpErrors.slice(),
    crashCount: telemetry.crashes.length,
    crashes: telemetry.crashes.slice(),
    logErrorCount: telemetry.logErrors.length,
    logErrors: telemetry.logErrors.slice(),
    unexpectedRequestCount: telemetry.unexpectedRequests.length,
    unexpectedRequests: telemetry.unexpectedRequests.slice(),
    offlineRequestAudit: {
      totalRequests: requests.length,
      loopbackRequests: requests.filter(url => classifyNetworkUrl(url) === 'loopback').length,
      nonNetworkRequests: requests.filter(url => classifyNetworkUrl(url) === 'non-network').length,
      unexpectedRequests: telemetry.unexpectedRequests.length,
      allowedLoopbackHosts: ['127.0.0.1', 'localhost', '::1'],
      hostResolverRules: 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
    },
  };
}

function buildFixtureScript() {
  return [
    '(() => {',
    '  const scenarios = {',
    '    populated: {',
    '      pairState: {',
    '        message: "fixture-ready: paired default",',
    '        canApprove: false,',
    '        canApproveCurrent: false,',
    '        canUnpair: true,',
    '        candidates: [{ name: "default", displayName: "Default" }],',
    '        overview: [',
    '          { name: "default", displayName: "Default", current: true, paired: true },',
    '          { name: "work", displayName: "Work", current: false, paired: true, instanceBound: false },',
    '          { name: "sandbox", displayName: "Sandbox", current: false, paired: false, instanceBound: false },',
    '        ],',
    '        discoveredProfiles: [',
    '          { profileDirectoryName: "Profile 2", displayName: "QA Profile", pairingSupported: true },',
    '          { profileDirectoryName: "Profile 3", displayName: "Legacy", pairingSupported: false },',
    '        ],',
    '      },',
    '      provider: "default",',
    '      store: {',
    '        schema: "aap.header-profiles",',
    '        version: 1,',
    '        masterEnabled: true,',
    '        activeProfileId: "prof_1",',
    '        updatedAt: "2026-12-19T09:00:00Z",',
    '        profiles: [',
    '          {',
    '            id: "prof_1",',
    '            name: "ppe-checkout-long-profile-name",',
    '            headers: [',
    '              { id: "h1", name: "x-tt-env", value: "ppe_checkout_v2", enabled: true },',
    '              { id: "h2", name: "x-use-ppe", value: "1", enabled: true },',
    '              { id: "h3", name: "authorization", value: "Bearer demo-token-12345", enabled: true },',
    '              { id: "h4", name: "x-disabled-flag", value: "off", enabled: false },',
    '              { id: "h5", name: "x-region", value: "eu", enabled: true },',
    '            ],',
    '          },',
    '          { id: "prof_2", name: "boe-debug", headers: [{ id: "h21", name: "x-use-boe", value: "1", enabled: true }] },',
    '          { id: "prof_3", name: "staging-us", headers: [] },',
    '          { id: "prof_4", name: "staging-eu", headers: [{ id: "h41", name: "x-region", value: "eu", enabled: true }] },',
    '        ],',
    '      },',
    '      activeTasks: [',
    '        { taskId: "t_01", lanePreset: "ppe-main", headers: [{ name: "x-tt-env", value: "ppe_main" }] },',
    '      ],',
    '      tabsStatus: { activeTaskCount: 1, liveTabCount: 3, aapGroupTabCount: 2, residualTabCount: 2, protectedTabCount: 1 },',
    '    },',
    '    empty: {',
    '      pairState: {',
    '        message: "fixture-ready: unpaired",',
    '        canApprove: true,',
    '        canApproveCurrent: true,',
    '        canUnpair: false,',
    '        candidates: [',
    '          { name: "default", displayName: "Default" },',
    '          { name: "work", displayName: "Work" },',
    '        ],',
    '        overview: [',
    '          { name: "default", displayName: "Default", current: false, paired: false },',
    '        ],',
    '        discoveredProfiles: [],',
    '      },',
    '      provider: "",',
    '      store: {',
    '        schema: "aap.header-profiles",',
    '        version: 1,',
    '        masterEnabled: true,',
    '        activeProfileId: null,',
    '        updatedAt: "2026-12-19T09:00:00Z",',
    '        profiles: [],',
    '      },',
    '      activeTasks: [],',
    '      tabsStatus: { activeTaskCount: 0, liveTabCount: 1, aapGroupTabCount: 0, residualTabCount: 0, protectedTabCount: 0 },',
    '    },',
    '  };',
    '  const params = new URLSearchParams(location.search);',
    '  const scenarioName = params.get("scenario") === "empty" ? "empty" : "populated";',
    '  const state = structuredClone(scenarios[scenarioName]);',
    '  window.__PERF_STATE__ = state;',
    '  window.__PERF_LONG_TASKS__ = [];',
    '  try {',
    '    new PerformanceObserver(list => {',
    '      for (const entry of list.getEntries()) {',
    '        window.__PERF_LONG_TASKS__.push({ startTime: entry.startTime, duration: entry.duration, name: entry.name });',
    '      }',
    '    }).observe({ type: "longtask", buffered: true });',
    '  } catch {}',
    '  const runtime = {',
    `    getManifest: () => ({ version: ${JSON.stringify(EXTENSION_VERSION)}, name: "AAP Stagehand Runtime" }),`,
    '    sendMessage: async (message) => {',
    '      const type = message && message.type;',
    '      if (type === "status") return structuredClone(state.pairState);',
    '      if (type === "approve_current") {',
    '        state.pairState = {',
    '          message: "fixture-ready: paired current",',
    '          canApprove: false,',
    '          canApproveCurrent: false,',
    '          canUnpair: true,',
    '          candidates: [],',
    '          overview: state.pairState.overview.map(item => ({ ...item, current: true, paired: true })),',
    '          discoveredProfiles: state.pairState.discoveredProfiles || [],',
    '        };',
    '        return structuredClone(state.pairState);',
    '      }',
    '      if (type === "approve" || type === "switch" || type === "unpair") {',
    '        if (type === "unpair") {',
    '          state.pairState = {',
    '            ...state.pairState,',
    '            message: "fixture-ready: unpaired",',
    '            canApprove: true,',
    '            canApproveCurrent: true,',
    '            canUnpair: false,',
    '            overview: state.pairState.overview.map(item => ({ ...item, current: false, paired: false })),',
    '          };',
    '        }',
    '        return structuredClone(state.pairState);',
    '      }',
    '      if (type === "headers_get") {',
    '        return { ok: true, provider: state.provider, store: structuredClone(state.store), activeTasks: structuredClone(state.activeTasks) };',
    '      }',
    '      if (type === "headers_save") {',
    '        state.store = structuredClone(message.store);',
    '        return { ok: true, provider: state.provider, activeTasks: structuredClone(state.activeTasks) };',
    '      }',
    '      if (type === "tabs_status") return { ok: true, status: structuredClone(state.tabsStatus) };',
    '      if (type === "cleanup_idle_tabs") {',
    '        state.tabsStatus.residualTabCount = 0;',
    '        return { ok: true, closedCount: 2, detachedCount: 0, status: structuredClone(state.tabsStatus) };',
    '      }',
    '      return { ok: true };',
    '    },',
    '    onMessage: { addListener: () => {} },',
    '  };',
    '  const chromeObject = window.chrome && typeof window.chrome === "object" ? window.chrome : {};',
    '  chromeObject.runtime = runtime;',
    '  try { window.chrome = chromeObject; } catch { Object.defineProperty(window, "chrome", { value: chromeObject, configurable: true }); }',
    '})();',
  ].join('\n');
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function createStaticServer(rootDir) {
  return http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400);
      res.end('bad request');
      return;
    }
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    let reqPath;
    try {
      reqPath = decodeURIComponent(url.pathname === '/' ? '/pair.html' : url.pathname);
    } catch {
      res.writeHead(400);
      res.end('bad path');
      return;
    }
    const fullPath = path.resolve(rootDir, `.${reqPath}`);
    const relative = path.relative(rootDir, fullPath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    if (!stat.isFile()) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Content-Length': stat.size,
    });
    fs.createReadStream(fullPath).pipe(res);
  });
}

export class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = false;
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 打开超时')), 10000);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      this.ws.addEventListener('error', error => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error('CDP WebSocket 连接错误'));
      }, { once: true });
    });
    this.ws.addEventListener('message', event => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(`${message.error.message || 'CDP error'} (${JSON.stringify(message.error)})`));
        else pending.resolve(message.result);
        return;
      }
      if (message.method) {
        const list = this.handlers.get(message.method) || [];
        for (const handler of list) {
          try {
            handler(message);
          } catch {
            // 事件监听器不应影响 CDP 主循环。
          }
        }
        for (const handler of this.handlers.get('*') || []) {
          try {
            handler(message);
          } catch {
            // 同上。
          }
        }
      }
    });
    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('CDP WebSocket 已关闭'));
      }
      this.pending.clear();
    });
  }

  on(method, handler) {
    const list = this.handlers.get(method) || [];
    list.push(handler);
    this.handlers.set(method, list);
  }

  async send(method, params = {}, sessionId, timeoutMs = 15000, signal = null) {
    await this.ready;
    throwIfAborted(signal);
    if (this.closed) throw new Error(`CDP WebSocket 已关闭，无法发送 ${method}`);
    const id = ++this.nextId;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        this.pending.delete(id);
        fn(value);
      };
      const onAbort = () => finish(reject, signal?.reason instanceof Error ? signal.reason : createAbortError(`CDP ${method} 已取消`));
      const timer = setTimeout(() => {
        finish(reject, new TimeoutError(`CDP ${method} 超时 ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: value => finish(resolve, value),
        reject: error => finish(reject, error),
        timer,
      });
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (error) {
        finish(reject, error);
      }
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // 已关闭。
    }
  }
}

function waitForExit(proc, timeoutMs) {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve({ exited: true, code: proc.exitCode, signal: proc.signalCode });
  }
  return new Promise(resolve => {
    let finished = false;
    const finish = value => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish({ exited: false, code: proc.exitCode, signal: proc.signalCode }), timeoutMs);
    proc.once('exit', (code, signal) => finish({ exited: true, code, signal }));
  });
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export async function waitForDebugEndpoint(profileDir, proc, timeoutMs, getStderr) {
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`浏览器进程提前退出（code=${proc.exitCode}）: ${getStderr()}`);
    }
    try {
      const content = fs.readFileSync(portFile, 'utf8').trim();
      if (content) {
        const debugPort = Number(content.split(/\r?\n/)[0]);
        if (Number.isInteger(debugPort) && debugPort > 0) {
          const response = await fetch(`http://127.0.0.1:${debugPort}/json/version`, {
            signal: AbortSignal.timeout(1000),
          });
          if (response.ok) return await response.json();
        }
      }
    } catch {
      // 端点尚未就绪。
    }
    await delay(50);
  }
  throw new Error(`等待浏览器 DevTools 端点超时（${timeoutMs}ms）: ${getStderr()}`);
}

function visibleExpression(selector) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || el.classList.contains('hidden')) return false;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0;
  })()`;
}

function firstPaintReadyExpression(scenarioName) {
  const common = `document.readyState === 'complete' && document.getElementById('ext-version')?.textContent === 'v${EXTENSION_VERSION}' && window.__PERF_STATE__ && (document.getElementById('status')?.textContent || '') === window.__PERF_STATE__.pairState.message && getComputedStyle(document.body).backgroundColor !== 'rgba(0, 0, 0, 0)'`;
  if (scenarioName === 'empty') {
    return `(() => {
      if (!(${common})) return false;
      if (document.getElementById('tab-pair')?.classList.contains('hidden')) return false;
      return ${visibleExpression('#allow-current')};
    })()`;
  }
  return `(() => {
    if (!(${common})) return false;
    const label = (document.getElementById('profile-trigger-label')?.textContent || '').trim();
    const rows = document.querySelectorAll('#headers-list .header-row').length;
    return label.length > 0 && rows >= 1;
  })()`;
}

function themeConditionExpression(targetTheme) {
  return `(() => {
    const rootStyle = getComputedStyle(document.documentElement);
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const match = bodyBg.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/);
    if (!match) return false;
    const luminance = 0.2126 * Number(match[1]) + 0.7152 * Number(match[2]) + 0.0722 * Number(match[3]);
    const schemeMatches = String(rootStyle.colorScheme || '').includes(${JSON.stringify(targetTheme)});
    return schemeMatches && (${targetTheme === 'light' ? 'luminance > 160' : 'luminance < 80'});
  })()`;
}

function tabConditionExpression(targetTab) {
  const otherTab = targetTab === 'pair' ? 'headers' : 'pair';
  return `(() => {
    const button = document.getElementById(${JSON.stringify(`tab-btn-${targetTab}`)});
    const panel = document.getElementById(${JSON.stringify(`tab-${targetTab}`)});
    const other = document.getElementById(${JSON.stringify(`tab-${otherTab}`)});
    if (!button || !panel || !other) return false;
    const style = getComputedStyle(panel);
    return button.getAttribute('aria-selected') === 'true'
      && !panel.classList.contains('hidden')
      && style.display !== 'none'
      && style.visibility !== 'hidden'
      && other.classList.contains('hidden');
  })()`;
}

function inputValueConditionExpression(expectedValue) {
  return `(() => {
    const row = document.querySelectorAll('#headers-list .header-row')[0];
    const input = row?.querySelectorAll('.h-input')[1];
    return Boolean(input && document.activeElement === input && input.value === ${JSON.stringify(expectedValue)});
  })()`;
}

function createContext({ browserCdp, getSessionId, baseUrl, options, telemetry }) {
  const send = (method, params = {}, timeoutMs = options.timeoutMs, signal = null) =>
    browserCdp.send(method, params, getSessionId(), timeoutMs, signal);
  const evalJs = async (expression, timeoutMs = options.timeoutMs, signal = null) => {
    throwIfAborted(signal);
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    }, timeoutMs, signal);
    throwIfAborted(signal);
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'unknown';
      throw new Error(`页面脚本异常: ${detail}`);
    }
    return result.result?.value;
  };
  const waitForCondition = async (expression, timeoutMs = options.timeoutMs, intervalMs = 10, signal = null) => {
    throwIfAborted(signal);
    const deadline = performance.now() + timeoutMs;
    let lastError = null;
    while (performance.now() < deadline) {
      throwIfAborted(signal);
      const remaining = Math.max(1, deadline - performance.now());
      try {
        const value = await evalJs(`Boolean(${expression})`, Math.min(remaining, 1000), signal);
        if (value) return true;
      } catch (error) {
        if (signal?.aborted) throw error;
        lastError = error;
        if (String(error?.message || '').includes('页面脚本异常')) throw error;
      }
      await abortableDelay(Math.min(intervalMs, Math.max(1, deadline - performance.now())), signal);
    }
    throw new TimeoutError(`等待条件超时: ${expression}${lastError ? ` (${lastError.message})` : ''}`);
  };
  const waitFrames = async (count = 2, timeoutMs = options.timeoutMs, signal = null) => {
    await evalJs(`new Promise(resolve => {
      let seen = 0;
      const step = () => {
        seen += 1;
        if (seen >= ${count}) resolve(true);
        else requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    })`, timeoutMs, signal);
  };
  const navigate = async (url, timeoutMs = options.timeoutMs, signal = null) => {
    const result = await send('Page.navigate', { url }, timeoutMs, signal);
    throwIfAborted(signal);
    if (result?.errorText) throw new Error(`导航失败 ${url}: ${result.errorText}`);
    return result;
  };
  const resetToBlank = async signal => {
    await navigate('about:blank', Math.min(options.timeoutMs, 3000), signal);
    await waitForCondition(`document.readyState === 'complete' && location.href === 'about:blank'`, Math.min(options.timeoutMs, 3000), 10, signal);
  };
  const clickSelector = async (selector, signal = null) => {
    throwIfAborted(signal);
    const point = await evalJs(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        width: rect.width,
        height: rect.height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      };
    })()`, options.timeoutMs, signal);
    if (!point || point.width <= 0 || point.height <= 0) throw new Error(`元素不可点击: ${selector}`);
    if (point.x < 0 || point.y < 0 || point.x > point.viewportWidth || point.y > point.viewportHeight) {
      throw new Error(`元素在视口外: ${selector} (${point.x},${point.y})`);
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y }, options.timeoutMs, signal);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 }, options.timeoutMs, signal);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 }, options.timeoutMs, signal);
  };
  const scrollIntoView = async (selector, signal = null) => {
    const found = await evalJs(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      return true;
    })()`, options.timeoutMs, signal);
    if (!found) throw new Error(`找不到要滚动的元素: ${selector}`);
    await waitFrames(1, options.timeoutMs, signal);
  };
  const setActiveTab = async (tab, signal = null) => {
    await evalJs(`(() => {
      const button = document.getElementById(${JSON.stringify(`tab-btn-${tab}`)});
      if (!button) throw new Error('找不到标签按钮');
      button.click();
      return true;
    })()`, options.timeoutMs, signal);
    await waitForCondition(tabConditionExpression(tab), options.timeoutMs, 10, signal);
    await waitFrames(1, options.timeoutMs, signal);
  };
  const drainLongTasks = async (scenario, sample) => {
    try {
      const entries = await evalJs(`(() => {
        const list = Array.isArray(window.__PERF_LONG_TASKS__) ? window.__PERF_LONG_TASKS__ : [];
        window.__PERF_LONG_TASKS__ = [];
        return list;
      })()`, Math.min(250, options.timeoutMs));
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          telemetry.longTasks.push({
            scenario,
            sample,
            startTime: entry.startTime,
            duration: entry.duration,
            name: entry.name,
          });
        }
      }
    } catch {
      // 页面崩溃或超时时无法读取长任务，不影响已记录的错误。
    }
  };
  return {
    browserCdp,
    baseUrl,
    options,
    telemetry,
    send,
    evalJs,
    waitForCondition,
    waitFrames,
    navigate,
    resetToBlank,
    clickSelector,
    scrollIntoView,
    setActiveTab,
    drainLongTasks,
  };
}

async function waitForFirstPaintReady(context, scenarioName, signal = null) {
  await context.waitForCondition(firstPaintReadyExpression(scenarioName), context.options.timeoutMs, 10, signal);
}

async function prepareSample(context, scenarioName, sampleIndex, signal = null) {
  await context.resetToBlank(signal);
  const initialTheme = scenarioName === 'theme_switch'
    ? (sampleIndex % 2 === 0 ? 'dark' : 'light')
    : 'dark';
  await context.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: initialTheme }],
  }, context.options.timeoutMs, signal);
  if (scenarioName === 'panel_open_first_paint') return;
  const fixtureName = scenarioName === 'allow_action' ? 'empty' : 'populated';
  await context.navigate(`${context.baseUrl}/pair.html?scenario=${fixtureName}`, context.options.timeoutMs, signal);
  await waitForFirstPaintReady(context, fixtureName, signal);
  if (scenarioName === 'tab_switch') {
    const sourceTab = sampleIndex % 2 === 0 ? 'headers' : 'pair';
    await context.setActiveTab(sourceTab, signal);
  } else if (scenarioName === 'input_type' || scenarioName === 'input_clear' || scenarioName === 'button_action') {
    await context.setActiveTab('headers', signal);
    if (scenarioName === 'input_type') {
      await context.evalJs(`(() => {
        const row = document.querySelectorAll('#headers-list .header-row')[0];
        const input = row?.querySelectorAll('.h-input')[1];
        if (!input) throw new Error('找不到 Header 值输入框');
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
        return true;
      })()`, context.options.timeoutMs, signal);
      await context.waitFrames(1, context.options.timeoutMs, signal);
    } else if (scenarioName === 'input_clear') {
      await context.evalJs(`(() => {
        const row = document.querySelectorAll('#headers-list .header-row')[0];
        const input = row?.querySelectorAll('.h-input')[1];
        if (!input) throw new Error('找不到 Header 值输入框');
        input.value = 'perf-clear-me';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
        return true;
      })()`, context.options.timeoutMs, signal);
      await context.waitFrames(1, context.options.timeoutMs, signal);
    } else {
      await context.scrollIntoView('#btn-add-header', signal);
    }
  } else if (scenarioName === 'allow_action') {
    await context.setActiveTab('pair', signal);
    await context.waitForCondition(`${visibleExpression('#allow-current')} && !document.getElementById('allow-current').disabled`, context.options.timeoutMs, 10, signal);
    await context.scrollIntoView('#allow-current', signal);
  }
}

async function executeSample(context, scenarioName, sampleIndex, signal = null) {
  throwIfAborted(signal);
  if (scenarioName === 'panel_open_first_paint') {
    await context.navigate(`${context.baseUrl}/pair.html?scenario=populated`, context.options.timeoutMs, signal);
    await waitForFirstPaintReady(context, 'populated', signal);
    await context.waitFrames(2, context.options.timeoutMs, signal);
    return;
  }
  if (scenarioName === 'theme_switch') {
    const targetTheme = sampleIndex % 2 === 0 ? 'light' : 'dark';
    await context.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: targetTheme }],
    }, context.options.timeoutMs, signal);
    await context.waitForCondition(themeConditionExpression(targetTheme), context.options.timeoutMs, 10, signal);
    await context.waitFrames(2, context.options.timeoutMs, signal);
    return;
  }
  if (scenarioName === 'tab_switch') {
    const targetTab = sampleIndex % 2 === 0 ? 'pair' : 'headers';
    await context.clickSelector(`#tab-btn-${targetTab}`, signal);
    await context.waitForCondition(tabConditionExpression(targetTab), context.options.timeoutMs, 10, signal);
    await context.waitFrames(2, context.options.timeoutMs, signal);
    return;
  }
  if (scenarioName === 'input_type') {
    await context.send('Input.insertText', { text: 'perf-value' }, context.options.timeoutMs, signal);
    await context.waitForCondition(inputValueConditionExpression('perf-value'), context.options.timeoutMs, 10, signal);
    await context.waitFrames(2, context.options.timeoutMs, signal);
    return;
  }
  if (scenarioName === 'input_clear') {
    const modifier = process.platform === 'darwin' ? 4 : 2;
    await context.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
      modifiers: modifier,
      commands: ['selectAll'],
    }, context.options.timeoutMs, signal);
    await context.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
      modifiers: modifier,
    }, context.options.timeoutMs, signal);
    await context.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Backspace',
      code: 'Backspace',
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
    }, context.options.timeoutMs, signal);
    await context.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Backspace',
      code: 'Backspace',
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
    }, context.options.timeoutMs, signal);
    await context.waitForCondition(inputValueConditionExpression(''), context.options.timeoutMs, 10, signal);
    await context.waitFrames(2, context.options.timeoutMs, signal);
    return;
  }
  if (scenarioName === 'button_action') {
    const beforeRows = await context.evalJs(`document.querySelectorAll('#headers-list .header-row').length`, context.options.timeoutMs, signal);
    await context.clickSelector('#btn-add-header', signal);
    await context.waitForCondition(`(() => {
      const rows = document.querySelectorAll('#headers-list .header-row');
      if (rows.length !== ${Number(beforeRows) + 1}) return false;
      const lastRow = rows[rows.length - 1];
      const input = lastRow?.querySelector('.h-input');
      return Boolean(input && document.activeElement === input);
    })()`, context.options.timeoutMs, 10, signal);
    await context.waitFrames(2, context.options.timeoutMs, signal);
    return;
  }
  if (scenarioName === 'allow_action') {
    await context.clickSelector('#allow-current', signal);
    await context.waitForCondition(`(() => {
      const unpair = document.getElementById('unpair');
      const allow = document.getElementById('allow-current');
      if (!unpair || !allow) return false;
      const style = getComputedStyle(unpair);
      const rect = unpair.getBoundingClientRect();
      const visible = !unpair.classList.contains('hidden') && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      return visible
        && !unpair.disabled
        && allow.classList.contains('hidden')
        && window.__PERF_STATE__?.pairState?.canUnpair === true;
    })()`, context.options.timeoutMs, 10, signal);
    await context.waitFrames(2, context.options.timeoutMs, signal);
    return;
  }
  throw new Error(`未知场景: ${scenarioName}`);
}

function withTimeout(promise, timeoutMs, label, controller = null) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new TimeoutError(`${label} 超时 ${timeoutMs}ms`);
      controller?.abort(error);
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function telemetryCountsForScenario(telemetry, scenarioName) {
  const count = entries => entries.filter(entry => entry.scenario === scenarioName).length;
  return {
    longTaskCount: count(telemetry.longTasks),
    consoleErrorCount: count(telemetry.consoleErrors),
    pageErrorCount: count(telemetry.pageErrors),
    failedRequestCount: count(telemetry.failedRequests),
    httpErrorCount: count(telemetry.httpErrors),
    crashCount: count(telemetry.crashes),
    logErrorCount: count(telemetry.logErrors),
    unexpectedRequestCount: count(telemetry.unexpectedRequests),
  };
}

async function runScenario(context, scenarioName) {
  const rawSamples = [];
  for (let index = 0; index < context.options.samples; index += 1) {
    context.telemetry.current = { scenario: scenarioName, sample: index };
    const sampleStart = performance.now();
    let actionStart = sampleStart;
    let prepared = false;
    let sample;
    let preparePromise = null;
    let actionPromise = null;
    const controller = new AbortController();
    try {
      preparePromise = prepareSample(context, scenarioName, index, controller.signal);
      await withTimeout(
        preparePromise,
        context.options.timeoutMs,
        `${scenarioName}#${index} prepare`,
        controller,
      );
      prepared = true;
      actionStart = performance.now();
      actionPromise = executeSample(context, scenarioName, index, controller.signal);
      await withTimeout(actionPromise, context.options.timeoutMs, `${scenarioName}#${index}`, controller);
      const durationMs = performance.now() - actionStart;
      sample = { index, ok: true, timedOut: false, durationMs };
      await context.drainLongTasks(scenarioName, index);
    } catch (error) {
      controller.abort(error);
      if (actionPromise) {
        await Promise.race([actionPromise.catch(() => {}), delay(1000)]);
      } else if (preparePromise) {
        await Promise.race([preparePromise.catch(() => {}), delay(1000)]);
      }
      const timedOut = Boolean(error?.timedOut) || error?.name === 'TimeoutError';
      const durationMs = timedOut
        ? context.options.timeoutMs
        : (actionStart > sampleStart ? performance.now() - actionStart : performance.now() - sampleStart);
      sample = {
        index,
        ok: false,
        timedOut,
        durationMs,
        error: String(error?.message || error),
        phase: prepared ? 'action' : 'prepare',
      };
      await context.drainLongTasks(scenarioName, index);
    }
    rawSamples.push(sample);
  }
  return {
    description: SCENARIO_DESCRIPTIONS[scenarioName],
    ...summarizeSamples(rawSamples),
    ...telemetryCountsForScenario(context.telemetry, scenarioName),
  };
}

function attachTelemetry(browserCdp, telemetry, getSessionId) {
  const isPageSession = message => message.sessionId && message.sessionId === getSessionId();
  const contextTag = () => ({
    scenario: telemetry.current.scenario,
    sample: telemetry.current.sample,
  });
  browserCdp.on('Runtime.consoleAPICalled', message => {
    if (!isPageSession(message) || message.params?.type !== 'error') return;
    const text = (message.params.args || [])
      .map(arg => arg.value ?? arg.description ?? arg.unserializableValue ?? '')
      .join(' ');
    telemetry.consoleErrors.push({ ...contextTag(), text });
  });
  browserCdp.on('Runtime.exceptionThrown', message => {
    if (!isPageSession(message)) return;
    const details = message.params?.exceptionDetails || {};
    telemetry.pageErrors.push({
      ...contextTag(),
      text: details.text || 'exception',
      description: details.exception?.description || null,
      lineNumber: details.lineNumber ?? null,
      columnNumber: details.columnNumber ?? null,
    });
  });
  browserCdp.on('Network.requestWillBeSent', message => {
    if (!isPageSession(message)) return;
    const url = message.params?.request?.url;
    if (!url) return;
    telemetry.requestUrls.set(message.params.requestId, url);
    telemetry.requests.push(url);
    if (classifyNetworkUrl(url) === 'unexpected') {
      telemetry.unexpectedRequests.push({ ...contextTag(), url });
    }
  });
  browserCdp.on('Network.loadingFailed', message => {
    if (!isPageSession(message)) return;
    const params = message.params || {};
    if (params.canceled || params.errorText === 'net::ERR_ABORTED') return;
    telemetry.failedRequests.push({
      ...contextTag(),
      url: telemetry.requestUrls.get(params.requestId) || null,
      errorText: params.errorText || null,
      type: params.type || null,
    });
  });
  browserCdp.on('Network.responseReceived', message => {
    if (!isPageSession(message)) return;
    const response = message.params?.response;
    if (!response || !Number.isFinite(response.status) || response.status < 400) return;
    telemetry.httpErrors.push({
      ...contextTag(),
      url: response.url || null,
      status: response.status,
      statusText: response.statusText || null,
    });
  });
  browserCdp.on('Log.entryAdded', message => {
    if (!isPageSession(message)) return;
    const entry = message.params?.entry;
    if (!entry || entry.level !== 'error') return;
    telemetry.logErrors.push({
      ...contextTag(),
      source: entry.source || null,
      text: entry.text || null,
      url: entry.url || null,
    });
  });
  browserCdp.on('Inspector.targetCrashed', message => {
    telemetry.crashes.push({
      ...contextTag(),
      source: 'Inspector.targetCrashed',
      targetId: message.params?.targetId || null,
    });
  });
  browserCdp.on('Target.targetCrashed', message => {
    telemetry.crashes.push({
      ...contextTag(),
      source: 'Target.targetCrashed',
      targetId: message.params?.targetId || null,
      status: message.params?.status || null,
    });
  });
}

function buildChromeArgs(profileDir, { windowSize = '420,590' } = {}) {
  return [
    '--headless=new',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-component-extensions-with-background-pages',
    '--disable-gpu-sandbox',
    '--mute-audio',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
    '--remote-debugging-port=0',
    `--window-size=${windowSize}`,
    'about:blank',
  ];
}

export async function cleanupResources({ browserCdp, chromeProc, server, profileDir, telemetry }) {
  const result = {
    browserCloseRequested: false,
    browserExited: !chromeProc,
    browserExitCode: chromeProc?.exitCode ?? null,
    browserSignal: chromeProc?.signalCode ?? null,
    forceKilled: false,
    forceKilledPids: [],
    chromePids: chromeProc?.pid ? [chromeProc.pid] : [],
    leftoverPids: [],
    leftoverProcessCount: 0,
    serverClosed: !server,
    profileDir,
    profileRemoved: !profileDir,
    errors: [],
  };
  let childPids = [];
  if (browserCdp) {
    try {
      const info = await browserCdp.send('SystemInfo.getProcessInfo', {}, undefined, 2000);
      if (Array.isArray(info?.processInfo)) {
        childPids = info.processInfo.map(entry => entry.id).filter(Number.isInteger);
      }
    } catch {
      // SystemInfo 不可用时仍检查主进程 PID。
    }
    try {
      result.browserCloseRequested = true;
      await browserCdp.send('Browser.close', {}, undefined, 2000);
    } catch {
      // Browser.close 可能在回复前关闭 WebSocket；下面以真实进程退出为准。
    }
    browserCdp.close();
  }
  if (chromeProc) {
    let exit = await waitForExit(chromeProc, 5000);
    if (!exit.exited) {
      try {
        chromeProc.kill();
        result.forceKilled = true;
        result.forceKilledPids.push(chromeProc.pid);
      } catch {
        // 继续检查真实存活状态。
      }
      exit = await waitForExit(chromeProc, 3000);
    }
    result.browserExited = exit.exited;
    result.browserExitCode = exit.code;
    result.browserSignal = exit.signal;
    if (!exit.exited) result.errors.push('Chrome 进程未在清理窗口内退出');
  }
  const allPids = [...new Set([
    ...(chromeProc?.pid ? [chromeProc.pid] : []),
    ...childPids,
  ])];
  result.chromePids = allPids;
  const initiallyAlive = allPids.filter(isProcessAlive);
  for (const pid of initiallyAlive) {
    try {
      process.kill(pid);
      if (!result.forceKilledPids.includes(pid)) result.forceKilledPids.push(pid);
    } catch {
      // 记录到 leftoverPids。
    }
  }
  if (initiallyAlive.length > 0) {
    await delay(300);
    const terminatedPids = initiallyAlive.filter(pid => !isProcessAlive(pid));
    if (terminatedPids.length > 0) {
      result.forceKilled = true;
      for (const pid of terminatedPids) {
        if (!result.forceKilledPids.includes(pid)) result.forceKilledPids.push(pid);
      }
    }
  }
  result.leftoverPids = allPids.filter(isProcessAlive);
  result.leftoverProcessCount = result.leftoverPids.length;
  if (result.leftoverProcessCount > 0) {
    result.errors.push(`残留浏览器进程: ${result.leftoverPids.join(', ')}`);
  }
  if (server) {
    try {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
      });
      result.serverClosed = true;
    } catch (error) {
      result.serverClosed = false;
      result.errors.push(`HTTP server 关闭失败: ${String(error?.message || error)}`);
    }
  }
  if (profileDir) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch (error) {
        result.errors.push(`临时 profile 删除失败: ${String(error?.message || error)}`);
      }
      if (!fs.existsSync(profileDir)) break;
      await delay(200);
    }
    result.profileRemoved = !fs.existsSync(profileDir);
    if (!result.profileRemoved) result.errors.push(`临时 profile 仍存在: ${profileDir}`);
  }
  return result;
}

async function runBaseline(options) {
  const report = createBaseReport(options);
  const telemetry = createTelemetry();
  let server = null;
  let chromeProc = null;
  let browserCdp = null;
  let profileDir = null;
  let sessionId = null;
  let chromeStderr = '';
  let fatalError = null;
  try {
    const browserPath = resolveBrowser(options.browser);
    report.browser.executable = browserPath;
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aap-okr-panel-perf-'));
    report.cleanup.profileDir = profileDir;
    server = createStaticServer(EXT_DIR);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    report.config.baseUrl = baseUrl;
    chromeProc = spawn(browserPath, buildChromeArgs(profileDir), {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    report.browser.pid = chromeProc.pid ?? null;
    chromeProc.stderr?.on('data', chunk => {
      if (chromeStderr.length < 32768) chromeStderr += String(chunk);
    });
    const versionInfo = await waitForDebugEndpoint(profileDir, chromeProc, 20000, () => chromeStderr.trim());
    report.browser.version = versionInfo.Browser || null;
    report.browser.protocolVersion = versionInfo['Protocol-Version'] || null;
    report.browser.userAgent = versionInfo['User-Agent'] || null;
    browserCdp = new CdpClient(versionInfo.webSocketDebuggerUrl);
    await browserCdp.ready;
    attachTelemetry(browserCdp, telemetry, () => sessionId);
    await browserCdp.send('Target.setDiscoverTargets', { discover: true }, undefined, 5000);
    const target = await browserCdp.send('Target.createTarget', { url: 'about:blank' }, undefined, 5000);
    const attached = await browserCdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, undefined, 5000);
    sessionId = attached.sessionId;
    const context = createContext({
      browserCdp,
      getSessionId: () => sessionId,
      baseUrl,
      options,
      telemetry,
    });
    await context.send('Page.enable', {}, 5000);
    await context.send('Runtime.enable', {}, 5000);
    await context.send('Network.enable', {}, 5000);
    await context.send('Inspector.enable', {}, 5000);
    await context.send('Log.enable', {}, 5000);
    await context.send('Emulation.setDeviceMetricsOverride', {
      width: VIEWPORT.width,
      height: VIEWPORT.height,
      deviceScaleFactor: VIEWPORT.deviceScaleFactor,
      mobile: false,
    }, 5000);
    await context.send('Page.addScriptToEvaluateOnNewDocument', {
      source: buildFixtureScript(),
    }, 5000);
    for (const scenarioName of SCENARIO_ORDER) {
      report.scenarios[scenarioName] = await runScenario(context, scenarioName);
    }
  } catch (error) {
    fatalError = String(error?.stack || error?.message || error);
    report.fatalError = fatalError;
    if (chromeStderr.trim()) report.browser.stderrTail = chromeStderr.trim().slice(-4000);
  } finally {
    const cleanup = await cleanupResources({
      browserCdp,
      chromeProc,
      server,
      profileDir,
      telemetry,
    });
    report.cleanup = { ...report.cleanup, ...cleanup };
  }
  report.summary = buildSummary(report.scenarios, telemetry);
  report.exitCode = computeExitCode({
    scenarios: report.scenarios,
    summary: report.summary,
    cleanup: report.cleanup,
    fatalError,
  });
  report.ok = report.exitCode === 0;
  return report;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(String(error?.message || error));
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(HELP_TEXT);
    return;
  }
  let report;
  try {
    report = await runBaseline(options);
  } catch (error) {
    report = createBaseReport(options);
    report.fatalError = String(error?.stack || error?.message || error);
    report.exitCode = 1;
    report.ok = false;
  }
  if (options.out) {
    try {
      const outPath = path.resolve(options.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    } catch (error) {
      report.outputError = String(error?.message || error);
      report.exitCode = 1;
      report.ok = false;
    }
  }
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.exitCode;
}

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntryPoint) {
  await main();
}

export { buildFixtureScript, buildChromeArgs, createStaticServer, runBaseline };
