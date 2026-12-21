#!/usr/bin/env node
/**
 * 真实 headless 双 Chrome Profile 并发隔离 E2E（KR1.6 / WEB-04 / WEB-05）。
 *
 * 两个完全隔离的临时 `--user-data-dir` headless Chrome 实例并发加载仓库真实扩展
 * （Chrome 158+ 通过 `--enable-unsafe-extension-debugging` + CDP `Extensions.loadUnpacked`），
 * 驱动真实 Service Worker、真实 declarativeNetRequest 会话规则与 chrome.debugger CDP：
 *   - WEB-04：会话/标签/Cookie/Storage/托管账本隔离，关闭一个 Profile 不影响另一个继续操作；
 *   - WEB-05：两个 Profile 各用独立 Header 泳道（store 文件 + 手动规则 + scoped DNR 规则），
 *             loopback 服务器逐请求记录实收头，断言零跨线串用；
 *   - DNR：子标签关闭、任务停止、失败 open_tab 后 scoped 规则清理，重复应用不叠加，
 *          两个 Profile 间规则/头值零残留；
 *   - 清理：临时 profile/扩展副本目录删除、Chrome 进程树退出且按唯一 marker 统计残留 0、
 *          fixture/桥接服务关闭；不触碰用户真实 Chrome Profile、HKCU 注册表或外网站点。
 *
 * 仅依赖 Node 内置模块与仓库零依赖模块。临时扩展副本中仅把 `connectNative` 边界替换为
 * loopback WebSocket 垫片（保持同一 JSON 帧协议），不注册系统 Native Messaging 宿主。
 */

import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import {
  getEffectiveManualHeaders,
  headerProfilesPath,
  readProviderHeaderStore,
  writeProviderHeaderStore,
} from '../mcp/shared/header-profiles.mjs';
import { resolveLaneHeadersWithProfiles } from '../mcp/browser_task/lane-headers.mjs';
import { extensionIdFromManifestKey } from '../mcp/browser_task/stagehand-native-state.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const EXTENSION_SOURCE_DIR = path.join(REPO_ROOT, 'mcp', 'browser_task', 'stagehand-extension');
const MANUAL_RULE_ID = 200_000_000;
const SCOPED_RULE_START = 1_000_000_000;
const MANUAL_STORAGE_KEY = 'aapHeaderProfilesV1';
const MANAGED_TABS_KEY = 'aapManagedTabsV1';
const CONNECT_NATIVE_MARKER = 'port = chrome.runtime.connectNative(HOST);';
const CONNECT_NATIVE_REPLACEMENT = 'port = globalThis.__aapLoopbackConnectNative(HOST);';
const CHROME_ISOLATION_FLAGS = [
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
  '--no-proxy-server',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-sync',
  '--no-pings',
  '--disable-domain-reliability',
];

export const SCHEMA = 'aap.profile-isolation-e2e';
export const VERSION = 1;
export const DEFAULT_SAMPLES = 3;
export const MAX_SAMPLES = 20;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const MIN_TIMEOUT_MS = 500;
export const MAX_TIMEOUT_MS = 120_000;

export const CASE_CATALOG = Object.freeze([
  { id: 'WEB-04', title: '双 Profile 并发隔离（会话/标签/Cookie/Storage/账本/断连独立）' },
  { id: 'WEB-05', title: '双 Profile 独立 Header 泳道零跨线串用' },
  { id: 'DNR-01', title: 'Scoped DNR 规则生命周期清理、幂等与零跨 Profile 残留' },
  { id: 'CLEANUP-01', title: '全链路清理、零残留进程与仅回环网络边界' },
]);

export const INVARIANT_CATALOG = Object.freeze([
  { id: 'web04.extension_loaded_both', caseId: 'WEB-04', description: '两个真实 headless Profile 均加载真实扩展并完成握手' },
  { id: 'web04.cookie_storage_isolated', caseId: 'WEB-04', description: 'Cookie/localStorage/sessionStorage 各自独立且不串线' },
  { id: 'web04.session_tab_ledger_isolated', caseId: 'WEB-04', description: '标签、扩展 storage 与托管账本互不可见' },
  { id: 'web04.close_one_profile_other_continues', caseId: 'WEB-04', description: '终止一个 Profile 后另一个 Profile 继续成功操作' },
  { id: 'web04.cookie_isolation_requests', caseId: 'WEB-04', description: 'fixture 观测到的 Cookie 仅属于各自 Profile' },
  { id: 'web05.header_store_files_isolated', caseId: 'WEB-05', description: 'Header Profile 落盘文件与 lane 解析按 provider 隔离' },
  { id: 'web05.manual_profile_rule_isolated', caseId: 'WEB-05', description: '两 Profile 手动 Header DNR 规则仅含各自 Header' },
  { id: 'web05.lane_scoped_rule_isolated', caseId: 'WEB-05', description: '两 Profile scoped lane 规则仅绑定各自标签与泳道头' },
  { id: 'web05.concurrent_samples', caseId: 'WEB-05', description: '并发任务导航与 fetch 携带各自 Header 且零泄漏' },
  { id: 'web05.no_cross_line_leaks', caseId: 'WEB-05', description: '全量请求头精确匹配且跨线泄漏为 0' },
  { id: 'dnr.child_close_cleans_rules', caseId: 'DNR-01', description: '子标签关闭后其 scoped 规则被清理且不影响其它 Profile' },
  { id: 'dnr.repeated_apply_no_accumulation', caseId: 'DNR-01', description: '重复打开/关闭子标签不叠加规则或遗留规则' },
  { id: 'dnr.failed_open_tab_cleans_rules', caseId: 'DNR-01', description: 'open_tab 失败路径回收规则、标签与手动规则排除项' },
  { id: 'dnr.task_close_clears_scoped_rules', caseId: 'DNR-01', description: '任务停止后 Profile A scoped 规则归零且 Profile B 不受影响' },
  { id: 'dnr.final_close_clears_scoped_rules', caseId: 'DNR-01', description: '最终任务停止后 scoped 规则归零且手动 Header 恢复可用' },
  { id: 'dnr.no_cross_profile_rule_residue', caseId: 'DNR-01', description: '所有 DNR 快照中无跨 Profile Header/路径残留' },
  { id: 'cleanup.temp_and_profile_dirs_removed', caseId: 'CLEANUP-01', description: '临时 profile/扩展副本与临时根目录全部删除' },
  { id: 'cleanup.no_residual_chrome_processes', caseId: 'CLEANUP-01', description: '按唯一 marker 统计无残留 Chrome 进程' },
  { id: 'cleanup.servers_and_bridges_closed', caseId: 'CLEANUP-01', description: 'fixture 服务、桥接服务与连接全部关闭' },
  { id: 'cleanup.network_loopback_only', caseId: 'CLEANUP-01', description: '仅回环监听/请求，外部地址被解析规则阻断' },
]);

const PROFILE_INPUTS = Object.freeze({
  'profile-a': Object.freeze({
    provider: 'profile-a',
    letter: 'a',
    laneHeaders: Object.freeze({ 'x-lane-profile': 'lane-a', 'x-lane-provider': 'profile-a' }),
    manualHeaders: Object.freeze({ 'x-manual-profile': 'manual-a', 'x-manual-only': 'manual-a-only' }),
    cookie: Object.freeze({ name: 'aap_profile_cookie', value: 'cookie-a' }),
    storageValue: 'storage-a',
    sessionValue: 'session-a',
    tokens: Object.freeze(['lane-a', 'profile-a', 'manual-a', 'manual-a-only', 'cookie-a', 'storage-a', 'session-a', 'task-a']),
  }),
  'profile-b': Object.freeze({
    provider: 'profile-b',
    letter: 'b',
    laneHeaders: Object.freeze({ 'x-lane-profile': 'lane-b', 'x-lane-provider': 'profile-b' }),
    manualHeaders: Object.freeze({ 'x-manual-profile': 'manual-b', 'x-manual-only': 'manual-b-only' }),
    cookie: Object.freeze({ name: 'aap_profile_cookie', value: 'cookie-b' }),
    storageValue: 'storage-b',
    sessionValue: 'session-b',
    tokens: Object.freeze(['lane-b', 'profile-b', 'manual-b', 'manual-b-only', 'cookie-b', 'storage-b', 'session-b', 'task-b']),
  }),
});

export class E2EValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'E2EValidationError';
    this.code = code;
  }
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const round1 = value => Math.round(value * 10) / 10;
const sha256Hex = text => createHash('sha256').update(text).digest('hex');

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanError(error) {
  const message = String(error?.message || error || 'unknown error');
  return message.length > 400 ? message.slice(0, 400) + '…' : message;
}

/* ---------------------------------------------------------------------------
 * 纯函数：参数、Chrome 解析、扩展扫描、Header 审计、摘要校验
 * ------------------------------------------------------------------------- */

export function parseArgs(argv, { platform = process.platform } = {}) {
  void platform;
  const options = {
    help: false,
    json: false,
    out: null,
    samples: DEFAULT_SAMPLES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    chrome: null,
  };
  const takeValue = (index, arg, inlineValue) => {
    if (inlineValue !== undefined) {
      if (inlineValue === '') throw new E2EValidationError('INVALID_ARGS', `${arg} 需要非空值`);
      return [inlineValue, index];
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new E2EValidationError('INVALID_ARGS', `${arg} 缺少参数值`);
    }
    return [next, index + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') throw new E2EValidationError('INVALID_ARGS', '不接受位置参数');
    if (!token.startsWith('--')) throw new E2EValidationError('INVALID_ARGS', `未知位置参数：${token}`);
    const eq = token.indexOf('=');
    const flag = eq === -1 ? token : token.slice(0, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    if (flag === '--help') {
      if (inline !== undefined) throw new E2EValidationError('INVALID_ARGS', `${flag} 不接受参数值`);
      options.help = true;
      continue;
    }
    if (flag === '--json') {
      if (inline !== undefined) throw new E2EValidationError('INVALID_ARGS', '--json 不接受参数值');
      options.json = true;
      continue;
    }
    if (flag === '--out') {
      const [value, nextIndex] = takeValue(i, flag, inline);
      options.out = value;
      i = nextIndex;
      continue;
    }
    if (flag === '--samples') {
      const [value, nextIndex] = takeValue(i, flag, inline);
      if (!/^\d+$/.test(value)) throw new E2EValidationError('INVALID_ARGS', '--samples 必须是正整数');
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_SAMPLES) {
        throw new E2EValidationError('INVALID_ARGS', `--samples 必须在 1..${MAX_SAMPLES} 之间`);
      }
      options.samples = parsed;
      i = nextIndex;
      continue;
    }
    if (flag === '--timeout-ms') {
      const [value, nextIndex] = takeValue(i, flag, inline);
      if (!/^\d+$/.test(value)) throw new E2EValidationError('INVALID_ARGS', '--timeout-ms 必须是正整数');
      const parsed = Number(value);
      if (parsed < MIN_TIMEOUT_MS || parsed > MAX_TIMEOUT_MS) {
        throw new E2EValidationError('INVALID_ARGS', `--timeout-ms 必须在 ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS} 之间`);
      }
      options.timeoutMs = parsed;
      i = nextIndex;
      continue;
    }
    if (flag === '--chrome') {
      const [value, nextIndex] = takeValue(i, flag, inline);
      options.chrome = value;
      i = nextIndex;
      continue;
    }
    throw new E2EValidationError('INVALID_ARGS', `未知参数：${flag}`);
  }
  return options;
}

export function resolveChromePath({ explicit = null, envPath = null, platform = process.platform, env = process.env, exists = existsSync } = {}) {
  if (explicit) {
    if (exists(explicit)) return explicit;
    throw new E2EValidationError('CHROME_NOT_FOUND', `指定的 Chrome 可执行文件不存在：${path.basename(explicit)}`);
  }
  if (envPath) {
    if (exists(envPath)) return envPath;
    throw new E2EValidationError('CHROME_NOT_FOUND', `环境变量 CHROME_PATH 指向的文件不存在：${path.basename(envPath)}`);
  }
  const candidates = [];
  if (platform === 'win32') {
    for (const base of [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA]) {
      if (base) candidates.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
    if (env.ProgramFiles) candidates.push(path.join(env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  } else if (platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    if (env.HOME) candidates.push(path.join(env.HOME, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'));
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium');
  }
  const found = candidates.find(candidate => exists(candidate));
  if (!found) {
    throw new E2EValidationError('CHROME_NOT_FOUND', `未找到 Chrome，可通过 --chrome 或 CHROME_PATH 指定（已探测 ${candidates.length} 个常见位置）`);
  }
  return found;
}

export function buildLoopbackShimSource(bridgeUrl) {
  return `(() => {\n`
    + `  const AAP_BRIDGE_URL = ${JSON.stringify(bridgeUrl)};\n`
    + `  globalThis.__aapLoopbackConnectNative = function () {\n`
    + `    const listeners = { message: new Set(), disconnect: new Set() };\n`
    + `    let closed = false;\n`
    + `    const ws = new WebSocket(AAP_BRIDGE_URL);\n`
    + `    const queue = [];\n`
    + `    const flush = () => {\n`
    + `      while (queue.length && ws.readyState === WebSocket.OPEN) {\n`
    + `        try { ws.send(queue.shift()); } catch { break; }\n`
    + `      }\n`
    + `    };\n`
    + `    ws.addEventListener('open', flush);\n`
    + `    const port = {\n`
    + `      postMessage(message) {\n`
    + `        if (closed) throw new Error('Native port disconnected.');\n`
    + `        const text = JSON.stringify(message);\n`
    + `        if (ws.readyState === WebSocket.OPEN) ws.send(text);\n`
    + `        else if (ws.readyState === WebSocket.CONNECTING) queue.push(text);\n`
    + `        else throw new Error('Native port disconnected.');\n`
    + `      },\n`
    + `      onMessage: {\n`
    + `        addListener(fn) { listeners.message.add(fn); },\n`
    + `        removeListener(fn) { listeners.message.delete(fn); },\n`
    + `      },\n`
    + `      onDisconnect: { addListener(fn) { listeners.disconnect.add(fn); } },\n`
    + `      disconnect() { try { ws.close(); } catch {} },\n`
    + `    };\n`
    + `    ws.addEventListener('message', event => {\n`
    + `      let message;\n`
    + `      try { message = JSON.parse(event.data); } catch { return; }\n`
    + `      for (const fn of [...listeners.message]) { try { fn(message); } catch {} }\n`
    + `    });\n`
    + `    const fireDisconnect = () => {\n`
    + `      if (closed) return;\n`
    + `      closed = true;\n`
    + `      for (const fn of [...listeners.disconnect]) { try { fn(); } catch {} }\n`
    + `    };\n`
    + `    ws.addEventListener('close', fireDisconnect);\n`
    + `    ws.addEventListener('error', () => { try { ws.close(); } catch {} });\n`
    + `    return port;\n`
    + `  };\n`
    + `})();\n`;
}

export function patchExtensionWorker(source, bridgeUrl) {
  const occurrences = source.split(CONNECT_NATIVE_MARKER).length - 1;
  if (occurrences !== 1) {
    throw new E2EValidationError('EXTENSION_PATCH_FAILED', `扩展 worker 中 connectNative 标记数量异常：${occurrences}`);
  }
  const shim = buildLoopbackShimSource(bridgeUrl);
  return {
    patched: shim + source.replace(CONNECT_NATIVE_MARKER, CONNECT_NATIVE_REPLACEMENT),
    replacements: 2,
    shimBytes: Buffer.byteLength(shim),
  };
}

export function buildHeaderAuditPlan(origin) {
  const base = origin.replace(/\/+$/, '');
  const parsed = new URL(base);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
    throw new E2EValidationError('INVALID_ORIGIN', 'fixture origin 必须绑定 http://127.0.0.1');
  }
  const profiles = {};
  for (const [name, def] of Object.entries(PROFILE_INPUTS)) {
    profiles[name] = {
      name,
      letter: def.letter,
      laneHeaders: { ...def.laneHeaders },
      manualHeaders: { ...def.manualHeaders },
      cookie: { ...def.cookie },
      storageValue: def.storageValue,
      sessionValue: def.sessionValue,
      tokens: [...def.tokens],
    };
  }
  return { origin: base, port: parsed.port, profiles };
}

export function foreignTokensFor(plan, profileName) {
  const own = new Set(plan.profiles[profileName].tokens);
  const foreign = [];
  for (const spec of Object.values(plan.profiles)) {
    if (spec.name === profileName) continue;
    for (const token of spec.tokens) {
      if (!own.has(token) && !foreign.includes(token)) foreign.push(token);
    }
  }
  return foreign;
}

export function scanTextForTokens(text, tokens) {
  const haystack = String(text ?? '').toLowerCase();
  const hits = [];
  for (const token of tokens) {
    const lower = token.toLowerCase();
    const pattern = new RegExp(`(^|[^a-z0-9_-])${escapeRegExp(lower)}(?=$|[^a-z0-9_-])`);
    if (pattern.test(haystack)) hits.push(token);
  }
  return hits;
}

function pickPrefixedHeaders(headers, prefix) {
  const result = {};
  for (const [name, value] of Object.entries(headers || {})) {
    const lower = name.toLowerCase();
    if (lower.startsWith(prefix)) result[lower] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return result;
}

function headersMapEqual(a, b) {
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i += 1) {
    if (aKeys[i] !== bKeys[i] || a[aKeys[i]] !== b[bKeys[i]]) return false;
  }
  return true;
}

function classifyAuditPath(pathname, plan) {
  for (const spec of Object.values(plan.profiles)) {
    if (pathname.startsWith(`/lane-${spec.letter}/`)) return { owner: spec, kind: 'lane' };
    if (pathname === `/outside/${spec.letter}`) return { owner: spec, kind: 'outside' };
    if (pathname.startsWith(`/user/${spec.letter}/`)) return { owner: spec, kind: 'user' };
  }
  return null;
}

export function auditRecordedRequests(requests, plan, { requiredPaths = [] } = {}) {
  const assertions = [];
  const leaks = [];
  const unexpectedPaths = [];
  const ignoredFavicon = [];
  let hostViolations = 0;
  const expectedHost = `127.0.0.1:${plan.port}`;
  const pushAssertion = (request, kind, passed, detail) => {
    assertions.push({
      seq: request.seq,
      path: request.path,
      kind,
      passed,
      ...(detail ? { detail } : {}),
    });
  };
  const pathCounts = new Map();
  for (const request of requests) {
    const pathname = request.path;
    pathCounts.set(pathname, (pathCounts.get(pathname) || 0) + 1);
    if (pathname === '/favicon.ico') {
      ignoredFavicon.push(request.seq);
      continue;
    }
    if (request.host !== expectedHost) {
      hostViolations += 1;
      pushAssertion(request, 'loopback_host', false, `Host ${request.host} != ${expectedHost}`);
    }
    const classification = classifyAuditPath(pathname, plan);
    if (!classification) {
      unexpectedPaths.push({ seq: request.seq, path: pathname });
      pushAssertion(request, 'unexpected_path', false, '未登记的 fixture 路径');
      continue;
    }
    const { owner, kind } = classification;
    const foreignTokens = foreignTokensFor(plan, owner.name);
    for (const [headerName, headerValue] of Object.entries(request.headers || {})) {
      const text = Array.isArray(headerValue) ? headerValue.join(', ') : String(headerValue ?? '');
      const hits = scanTextForTokens(text, foreignTokens);
      for (const token of hits) {
        const bucket = headerName.toLowerCase() === 'cookie' ? 'cookie' : 'header';
        leaks.push({
          seq: request.seq,
          path: pathname,
          owner: owner.name,
          header: headerName.toLowerCase(),
          bucket,
          token,
        });
      }
    }
    const lane = pickPrefixedHeaders(request.headers, 'x-lane-');
    const manual = pickPrefixedHeaders(request.headers, 'x-manual-');
    if (kind === 'lane') {
      pushAssertion(request, 'lane_headers', headersMapEqual(lane, owner.laneHeaders),
        headersMapEqual(lane, owner.laneHeaders) ? '' : `lane=${JSON.stringify(lane)} expected=${JSON.stringify(owner.laneHeaders)}`);
      pushAssertion(request, 'lane_no_manual', Object.keys(manual).length === 0,
        Object.keys(manual).length === 0 ? '' : `unexpected manual=${JSON.stringify(manual)}`);
    } else if (kind === 'user') {
      pushAssertion(request, 'user_manual_headers', headersMapEqual(manual, owner.manualHeaders),
        headersMapEqual(manual, owner.manualHeaders) ? '' : `manual=${JSON.stringify(manual)} expected=${JSON.stringify(owner.manualHeaders)}`);
      pushAssertion(request, 'user_no_lane', Object.keys(lane).length === 0,
        Object.keys(lane).length === 0 ? '' : `unexpected lane=${JSON.stringify(lane)}`);
      if (/\/(?:after|final)$/.test(pathname)) {
        const cookieHeader = String(request.headers?.cookie || '');
        const ownPair = `${owner.cookie.name}=${owner.cookie.value}`;
        const ok = cookieHeader.includes(ownPair) && !scanTextForTokens(cookieHeader, foreignTokens).length;
        pushAssertion(request, 'user_cookie', ok, ok ? '' : `cookie=${cookieHeader}`);
      }
    } else {
      pushAssertion(request, 'outside_no_lane', Object.keys(lane).length === 0,
        Object.keys(lane).length === 0 ? '' : `unexpected lane=${JSON.stringify(lane)}`);
      pushAssertion(request, 'outside_no_manual', Object.keys(manual).length === 0,
        Object.keys(manual).length === 0 ? '' : `unexpected manual=${JSON.stringify(manual)}`);
    }
  }
  const missingRequiredPaths = [...new Set(requiredPaths)].filter(item => (pathCounts.get(item) || 0) === 0);
  return {
    assertions,
    leaks,
    unexpectedPaths,
    ignoredFaviconCount: ignoredFavicon.length,
    missingRequiredPaths,
    pathCounts: Object.fromEntries([...pathCounts.entries()].sort(([a], [b]) => a.localeCompare(b))),
    hostViolations,
    expectedHost,
  };
}

export function buildCasesFromInvariants(invariants) {
  return CASE_CATALOG.map(meta => {
    const list = invariants.filter(item => item.caseId === meta.id);
    return {
      id: meta.id,
      title: meta.title,
      passed: list.length > 0 && list.every(item => item.passed === true),
      invariants: list.map(item => ({
        id: item.id,
        passed: item.passed,
        ...(item.error ? { error: item.error } : {}),
        ...(item.evidence !== undefined ? { evidence: item.evidence } : {}),
      })),
    };
  });
}

const SUMMARY_NUMERIC_FIELDS = [
  'casesTotal', 'casesPassed', 'casesFailed',
  'invariantsTotal', 'invariantsPassed', 'invariantsFailed',
  'samplesConfigured', 'requestsObserved',
  'headerAssertionsTotal', 'headerAssertionsPassed', 'headerAssertionsFailed',
  'crossLineLeaks', 'headerCrossLeaks', 'cookieCrossLeaks',
  'dnrScopedRulesAfterFinalClose', 'dnrChildTabRuleResiduals', 'dnrFailedOpenRuleResiduals',
  'dnrCrossProfileResidues', 'dnrDuplicateRuleIds', 'dnrMaxActiveScopedRules', 'dnrResiduals',
  'dnrScopedRulesAfterTaskClose', 'residualChromeProcesses',
];

export function validateSummary(summary) {
  const fail = (code, message) => { throw new E2EValidationError(code, message); };
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) fail('INVALID_SCHEMA', 'summary 必须是对象');
  if (summary.schema !== SCHEMA) fail('INVALID_SCHEMA', `schema 必须为 ${SCHEMA}`);
  if (summary.version !== VERSION) fail('INVALID_SCHEMA', `version 必须为 ${VERSION}`);
  if (typeof summary.ok !== 'boolean' || typeof summary.passed !== 'boolean') fail('INVALID_SCHEMA', 'ok/passed 必须是布尔值');
  if (summary.ok !== summary.passed) fail('PASSED_MISMATCH', 'ok 与 passed 不一致');
  if (typeof summary.startedAt !== 'string' || !summary.startedAt) fail('INVALID_SCHEMA', 'startedAt 缺失');
  if (typeof summary.durationMs !== 'number' || !Number.isFinite(summary.durationMs) || summary.durationMs < 0) fail('INVALID_SCHEMA', 'durationMs 非法');

  const invariants = summary.invariants;
  if (!Array.isArray(invariants) || invariants.length === 0) fail('INVALID_SCHEMA', 'invariants 必须是非空数组');
  const catalogById = new Map(INVARIANT_CATALOG.map(item => [item.id, item]));
  const seen = new Set();
  for (const item of invariants) {
    if (!item || typeof item !== 'object') fail('INVALID_INVARIANT', 'invariant 必须是对象');
    const meta = catalogById.get(item.id);
    if (!meta) fail('UNKNOWN_INVARIANT', `未登记的 invariant：${item.id}`);
    if (seen.has(item.id)) fail('DUPLICATE_INVARIANT', `重复的 invariant：${item.id}`);
    seen.add(item.id);
    if (item.caseId !== meta.caseId) fail('INVALID_INVARIANT', `${item.id} caseId 应为 ${meta.caseId}`);
    if (typeof item.passed !== 'boolean') fail('INVALID_INVARIANT', `${item.id} passed 必须是布尔值`);
    if (!item.passed && (typeof item.error !== 'string' || !item.error)) fail('INVALID_INVARIANT', `${item.id} 失败时必须带 error`);
  }
  for (const meta of INVARIANT_CATALOG) {
    if (!seen.has(meta.id)) fail('MISSING_INVARIANT', `缺少 invariant：${meta.id}`);
  }

  const cases = summary.cases;
  if (!Array.isArray(cases) || cases.length !== CASE_CATALOG.length) fail('CASE_MISMATCH', 'cases 数量必须与 catalog 一致');
  for (let i = 0; i < CASE_CATALOG.length; i += 1) {
    const meta = CASE_CATALOG[i];
    const item = cases[i];
    if (!item || item.id !== meta.id) fail('CASE_MISMATCH', `cases[${i}] 应为 ${meta.id}`);
    const expectedIds = INVARIANT_CATALOG.filter(inv => inv.caseId === meta.id).map(inv => inv.id);
    if (!Array.isArray(item.invariants) || item.invariants.length !== expectedIds.length
      || item.invariants.some((inv, index) => inv.id !== expectedIds[index] || typeof inv.passed !== 'boolean')) {
      fail('CASE_MISMATCH', `${meta.id} 的 invariants 列表不一致`);
    }
    const expectedPassed = item.invariants.every(inv => inv.passed === true);
    if (item.passed !== expectedPassed) fail('PASSED_MISMATCH', `${meta.id} passed 与内部 invariant 不一致`);
  }

  const failedExpected = invariants.filter(item => !item.passed).map(item => item.id);
  if (!Array.isArray(summary.failed) || summary.failed.length !== failedExpected.length
    || summary.failed.some((id, index) => id !== failedExpected[index])) {
    fail('FAILED_LIST_MISMATCH', 'failed 列表与失败 invariants 不一致');
  }
  const computed = {
    casesTotal: cases.length,
    casesPassed: cases.filter(item => item.passed).length,
    casesFailed: cases.filter(item => !item.passed).length,
    invariantsTotal: invariants.length,
    invariantsPassed: invariants.filter(item => item.passed).length,
    invariantsFailed: invariants.filter(item => !item.passed).length,
  };
  for (const [key, value] of Object.entries(computed)) {
    if (summary.summary?.[key] !== value) fail('COUNT_MISMATCH', `summary.${key} 应为 ${value}`);
  }
  if (summary.summary?.casesPassed + summary.summary?.casesFailed !== summary.summary?.casesTotal) fail('COUNT_MISMATCH', 'cases 计数不守恒');
  if (summary.summary?.invariantsPassed + summary.summary?.invariantsFailed !== summary.summary?.invariantsTotal) fail('COUNT_MISMATCH', 'invariants 计数不守恒');
  if (summary.passed !== (computed.casesFailed === 0 && computed.invariantsFailed === 0)) fail('PASSED_MISMATCH', 'passed 与失败计数不一致');
  if (summary.passed !== (failedExpected.length === 0)) fail('PASSED_MISMATCH', 'passed 与 failed 列表不一致');

  const stats = summary.summary;
  if (!stats || typeof stats !== 'object') fail('INVALID_SCHEMA', 'summary.summary 缺失');
  for (const field of SUMMARY_NUMERIC_FIELDS) {
    if (typeof stats[field] !== 'number' || !Number.isFinite(stats[field]) || stats[field] < 0) {
      fail('SUMMARY_FIELD_MISSING', `summary.${field} 非法`);
    }
  }
  if (stats.samplesConfigured < 1 || stats.samplesConfigured > MAX_SAMPLES) fail('SUMMARY_FIELD_MISSING', 'samplesConfigured 越界');
  if (stats.headerAssertionsPassed + stats.headerAssertionsFailed !== stats.headerAssertionsTotal) fail('COUNT_MISMATCH', 'headerAssertions 计数不守恒');
  if (stats.crossLineLeaks !== stats.headerCrossLeaks + stats.cookieCrossLeaks) fail('COUNT_MISMATCH', 'crossLineLeaks 与 header/cookie 分类不守恒');
  const expectedDnrResiduals = stats.dnrScopedRulesAfterFinalClose + stats.dnrChildTabRuleResiduals
    + stats.dnrFailedOpenRuleResiduals + stats.dnrCrossProfileResidues;
  if (stats.dnrResiduals !== expectedDnrResiduals) fail('COUNT_MISMATCH', 'dnrResiduals 与分项不守恒');
  const pds = stats.postDisconnectSuccesses;
  if (!pds || typeof pds !== 'object' || !Number.isFinite(pds.required) || !Number.isFinite(pds.observed) || !Number.isFinite(pds.failed)) {
    fail('SUMMARY_FIELD_MISSING', 'postDisconnectSuccesses 缺失');
  }
  if (pds.observed > pds.required) fail('COUNT_MISMATCH', 'postDisconnectSuccesses.observed 超过 required');
  if (pds.failed !== pds.required - pds.observed) fail('COUNT_MISMATCH', 'postDisconnectSuccesses failed 应为 required-observed');
  if (pds.required !== stats.samplesConfigured) fail('COUNT_MISMATCH', 'postDisconnectSuccesses.required 应等于 samplesConfigured');
  const cycles = stats.childCycles;
  if (!cycles || typeof cycles !== 'object' || !Number.isFinite(cycles.required) || !Number.isFinite(cycles.completed)) {
    fail('SUMMARY_FIELD_MISSING', 'childCycles 缺失');
  }
  if (cycles.required !== stats.samplesConfigured * 2) fail('COUNT_MISMATCH', 'childCycles.required 应为 samples*2');
  if (typeof stats.cookieStorageIsolated !== 'boolean' || typeof stats.sessionTabLedgerIsolated !== 'boolean' || typeof stats.tempDirsRemoved !== 'boolean') {
    fail('SUMMARY_FIELD_MISSING', '隔离/清理布尔字段缺失');
  }

  const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const isNonEmptyString = value => typeof value === 'string' && value.length > 0;
  const isNullableString = value => value === null || typeof value === 'string';
  const isHexSha256 = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  const checkStringFields = (record, keys, label) => {
    for (const key of keys) {
      if (!isNonEmptyString(record[key])) fail('INVALID_SCHEMA', `${label}.${key} 必须是非空字符串`);
    }
  };
  const checkStringArray = (value, label) => {
    if (!Array.isArray(value) || value.length === 0 || value.some(item => !isNonEmptyString(item))) {
      fail('INVALID_SCHEMA', `${label} 必须是非空字符串数组`);
    }
  };
  const checkNonNegativeInteger = (value, label) => {
    if (!Number.isInteger(value) || value < 0) fail('INVALID_SCHEMA', `${label} 必须是非负整数`);
  };

  const commit = summary.commit;
  if (!isRecord(commit)) fail('INVALID_SCHEMA', 'commit 必须是对象');
  if (!isNullableString(commit.sha) || !isNullableString(commit.branch)) fail('INVALID_SCHEMA', 'commit.sha/branch 必须是字符串或 null');
  if (commit.dirty !== null && typeof commit.dirty !== 'boolean') fail('INVALID_SCHEMA', 'commit.dirty 必须是布尔值或 null');

  const runtime = summary.runtime;
  if (!isRecord(runtime)) fail('INVALID_SCHEMA', 'runtime 必须是对象');
  checkStringFields(runtime, ['node', 'platform', 'arch', 'chromeExecutableName'], 'runtime');
  if (!isNullableString(runtime.chromeProduct) || !isNullableString(runtime.chromeRevision)) {
    fail('INVALID_SCHEMA', 'runtime.chromeProduct/chromeRevision 必须是字符串或 null');
  }
  if (!Array.isArray(runtime.profiles) || (summary.passed && runtime.profiles.length !== 2)) {
    fail('INVALID_SCHEMA', 'runtime.profiles 必须是数组且通过时包含两个 profile');
  }
  for (const [index, profile] of runtime.profiles.entries()) {
    const label = `runtime.profiles[${index}]`;
    if (!isRecord(profile)) fail('INVALID_SCHEMA', `${label} 必须是对象`);
    checkStringFields(profile, ['name', 'extensionId', 'extensionVersion', 'bridgeMode'], label);
    if (!isNullableString(profile.browserProduct) || !isNullableString(profile.browserRevision)) {
      fail('INVALID_SCHEMA', `${label}.browserProduct/browserRevision 必须是字符串或 null`);
    }
    if (!isNullableString(profile.workerOriginalSha256) || !isNullableString(profile.workerPatchedSha256)) {
      fail('INVALID_SCHEMA', `${label} workerSha256 必须是字符串或 null`);
    }
    if (!Number.isInteger(profile.patchReplacements) || profile.patchReplacements < 0) {
      fail('INVALID_SCHEMA', `${label}.patchReplacements 必须是非负整数`);
    }
    if (profile.hello !== null && !isRecord(profile.hello)) fail('INVALID_SCHEMA', `${label}.hello 必须是对象或 null`);
  }

  const config = summary.config;
  if (!isRecord(config)) fail('INVALID_SCHEMA', 'config 必须是对象');
  if (!Number.isInteger(config.samples) || config.samples < 1 || config.samples > MAX_SAMPLES) fail('INVALID_SCHEMA', 'config.samples 越界');
  if (config.samples !== stats.samplesConfigured) fail('COUNT_MISMATCH', 'config.samples 与 summary.samplesConfigured 不一致');
  if (typeof config.timeoutMs !== 'number' || !Number.isFinite(config.timeoutMs) || config.timeoutMs < MIN_TIMEOUT_MS || config.timeoutMs > MAX_TIMEOUT_MS) {
    fail('INVALID_SCHEMA', 'config.timeoutMs 越界');
  }
  checkStringFields(config, ['extensionId', 'extensionVersion', 'extensionManifestVersion', 'bridgeProtocol'], 'config');
  if (!isHexSha256(config.extensionSourceSha256)) fail('INVALID_SCHEMA', 'config.extensionSourceSha256 必须是 64 位十六进制 SHA-256');
  if (!Number.isInteger(config.manualRuleId) || config.manualRuleId <= 0) fail('INVALID_SCHEMA', 'config.manualRuleId 必须是正整数');
  if (!Number.isInteger(config.scopedRuleIdStart) || config.scopedRuleIdStart <= 0) fail('INVALID_SCHEMA', 'config.scopedRuleIdStart 必须是正整数');
  checkStringArray(config.chromeFlags, 'config.chromeFlags');

  if (summary.network !== undefined || summary.passed) {
    const network = summary.network;
    if (!isRecord(network)) fail('INVALID_SCHEMA', 'network 必须是对象');
    checkStringFields(network, ['fixtureListenHost', 'bridgeListenHost'], 'network');
    checkNonNegativeInteger(network.requestsObserved, 'network.requestsObserved');
    checkNonNegativeInteger(network.nonLoopbackHosts, 'network.nonLoopbackHosts');
    checkNonNegativeInteger(network.hostViolations, 'network.hostViolations');
    checkStringArray(network.chromeIsolationFlags, 'network.chromeIsolationFlags');
    if (typeof network.dnsResolverRuleApplied !== 'boolean') fail('INVALID_SCHEMA', 'network.dnsResolverRuleApplied 必须是布尔值');
  }

  const cleanup = summary.cleanup;
  if (!cleanup || typeof cleanup !== 'object' || !Array.isArray(cleanup.profiles) || cleanup.profiles.length !== 2) {
    fail('INVALID_SCHEMA', 'cleanup 必须包含两个 profile 记录');
  }
  let residualSum = 0;
  for (const profile of cleanup.profiles) {
    if (!profile || typeof profile.name !== 'string') fail('INVALID_SCHEMA', 'cleanup.profiles 名称缺失');
    for (const key of ['exited', 'dirRemoved', 'forced', 'terminated']) {
      if (typeof profile[key] !== 'boolean') fail('INVALID_SCHEMA', `cleanup.profiles.${key} 必须是布尔值`);
    }
    if (typeof profile.residualProcesses !== 'number' || profile.residualProcesses < 0) fail('INVALID_SCHEMA', 'cleanup residualProcesses 非法');
    residualSum += profile.residualProcesses;
  }
  if (cleanup.residualChromeProcesses !== residualSum) fail('COUNT_MISMATCH', 'cleanup.residualChromeProcesses 与分项不守恒');
  if (cleanup.residualChromeProcesses !== stats.residualChromeProcesses) fail('COUNT_MISMATCH', 'cleanup 与 summary 残留进程不一致');
  for (const key of ['fixtureServerClosed', 'bridgeServerClosed', 'tempRootRemoved', 'bridgesDisconnected']) {
    if (typeof cleanup[key] !== 'boolean') fail('INVALID_SCHEMA', `cleanup.${key} 必须是布尔值`);
  }
  if (cleanup.tempRootRemoved !== stats.tempDirsRemoved) fail('COUNT_MISMATCH', 'cleanup.tempRootRemoved 与 summary.tempDirsRemoved 不一致');

  if (summary.passed) {
    if (stats.crossLineLeaks !== 0) fail('NONZERO_RESIDUAL', '通过时 crossLineLeaks 必须为 0');
    if (stats.headerCrossLeaks !== 0) fail('NONZERO_RESIDUAL', '通过时 headerCrossLeaks 必须为 0');
    if (stats.cookieCrossLeaks !== 0) fail('NONZERO_RESIDUAL', '通过时 cookieCrossLeaks 必须为 0');
    if (stats.headerAssertionsFailed !== 0) fail('NONZERO_RESIDUAL', '通过时 headerAssertionsFailed 必须为 0');
    if (stats.headerAssertionsTotal === 0) fail('NONZERO_RESIDUAL', '通过时 headerAssertionsTotal 必须大于 0');
    if (stats.requestsObserved === 0) fail('NONZERO_RESIDUAL', '通过时 requestsObserved 必须大于 0');
    if (stats.dnrResiduals !== 0) fail('NONZERO_RESIDUAL', '通过时 dnrResiduals 必须为 0');
    if (stats.dnrDuplicateRuleIds !== 0) fail('NONZERO_RESIDUAL', '通过时 dnrDuplicateRuleIds 必须为 0');
    if (stats.dnrScopedRulesAfterTaskClose !== 0) fail('NONZERO_RESIDUAL', '通过时 dnrScopedRulesAfterTaskClose 必须为 0');
    if (stats.dnrMaxActiveScopedRules > 2) fail('NONZERO_RESIDUAL', '通过时 dnrMaxActiveScopedRules 不得超过 2');
    if (stats.residualChromeProcesses !== 0) fail('NONZERO_RESIDUAL', '通过时 residualChromeProcesses 必须为 0');
    if (!stats.tempDirsRemoved) fail('NONZERO_RESIDUAL', '通过时 tempDirsRemoved 必须为 true');
    if (!stats.cookieStorageIsolated || !stats.sessionTabLedgerIsolated) fail('NONZERO_RESIDUAL', '通过时隔离布尔值必须为 true');
    if (pds.failed !== 0 || pds.observed < pds.required) fail('NONZERO_RESIDUAL', '通过时断连后成功次数必须达到 required 且无失败');
    if (cycles.completed !== cycles.required) fail('NONZERO_RESIDUAL', '通过时子标签循环必须全部完成');
    for (const profile of cleanup.profiles) {
      if (!profile.exited || !profile.dirRemoved || profile.residualProcesses !== 0) fail('NONZERO_RESIDUAL', `通过时 ${profile.name} 清理不彻底`);
    }
    if (!cleanup.fixtureServerClosed || !cleanup.bridgeServerClosed || !cleanup.tempRootRemoved || !cleanup.bridgesDisconnected) {
      fail('NONZERO_RESIDUAL', '通过时服务/桥接/临时根目录清理不彻底');
    }
    for (const [index, profile] of runtime.profiles.entries()) {
      if (!isHexSha256(profile.workerOriginalSha256) || !isHexSha256(profile.workerPatchedSha256)
        || !isNonEmptyString(profile.browserProduct) || !isNonEmptyString(profile.browserRevision)
        || profile.patchReplacements < 1 || !isRecord(profile.hello)) {
        fail('INVALID_SCHEMA', `通过时 runtime.profiles[${index}] 运行证据不完整`);
      }
    }
    if (summary.network.fixtureListenHost !== '127.0.0.1' || summary.network.bridgeListenHost !== '127.0.0.1') {
      fail('NONZERO_RESIDUAL', '通过时监听地址必须为 127.0.0.1');
    }
    if (summary.network.nonLoopbackHosts !== 0 || summary.network.hostViolations !== 0) {
      fail('NONZERO_RESIDUAL', '通过时 network 非回环/宿主违规必须为 0');
    }
    if (!summary.network.dnsResolverRuleApplied) fail('NONZERO_RESIDUAL', '通过时 DNS 解析阻断规则必须已应用');
  }
  return true;
}

/* ---------------------------------------------------------------------------
 * 最小 WebSocket 服务端（RFC6455，仅 localhost、JSON 文本帧）
 * ------------------------------------------------------------------------- */

function wsAcceptKey(key) {
  return createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}

function encodeWsText(text) {
  const payload = Buffer.from(text, 'utf8');
  const head = [];
  head.push(0x81);
  if (payload.length < 126) head.push(payload.length);
  else if (payload.length < 65536) head.push(126, (payload.length >> 8) & 0xff, payload.length & 0xff);
  else {
    head.push(127);
    const len = BigInt(payload.length);
    for (let i = 7; i >= 0; i -= 1) head.push(Number((len >> BigInt(i * 8)) & 0xffn));
  }
  return Buffer.concat([Buffer.from(head), payload]);
}

function decodeWsFrames(buffer, handlers) {
  let rest = buffer;
  let fragments = null;
  while (rest.length >= 2) {
    const first = rest[0];
    const second = rest[1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (rest.length < 4) return { rest, fragments };
      length = rest.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (rest.length < 10) return { rest, fragments };
      const big = rest.readBigUInt64BE(2);
      if (big > 16_777_216n) throw new Error('WebSocket 帧过大');
      length = Number(big);
      offset = 10;
    }
    const maskLength = masked ? 4 : 0;
    if (rest.length < offset + maskLength + length) return { rest, fragments };
    let payload = rest.subarray(offset + maskLength, offset + maskLength + length);
    if (masked) {
      const mask = rest.subarray(offset, offset + 4);
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    }
    rest = rest.subarray(offset + maskLength + length);
    if (opcode === 0x8) {
      handlers.onClose();
      return { rest, fragments: null, closed: true };
    }
    if (opcode === 0x9) {
      handlers.onPing(payload);
      continue;
    }
    if (opcode === 0xa) continue;
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) handlers.onText(payload.toString('utf8'));
      else fragments = [payload];
      continue;
    }
    if (opcode === 0x0 && fragments) {
      fragments.push(payload);
      if (fin) {
        handlers.onText(Buffer.concat(fragments).toString('utf8'));
        fragments = null;
      }
    }
  }
  return { rest, fragments };
}

class LoopbackBridge {
  constructor(profileName) {
    this.profile = profileName;
    this.socket = null;
    this.connected = false;
    this.hellos = [];
    this.messages = [];
    this.events = [];
    this.headerOps = [];
    this.pending = new Map();
    this.eventWaiters = new Set();
    this.nextId = 0;
    this.requestCount = 0;
  }

  attach(socket) {
    this.socket = socket;
    this.connected = true;
    let buffer = Buffer.alloc(0);
    let closed = false;
    const onClose = () => {
      if (closed) return;
      closed = true;
      try { socket.destroy(); } catch {}
      if (this.socket === socket) {
        this.socket = null;
        this.connected = false;
        for (const { reject, timer } of this.pending.values()) {
          clearTimeout(timer);
          reject(new Error(`bridge ${this.profile} disconnected`));
        }
        this.pending.clear();
      }
    };
    const handlers = {
      onText: text => this._onMessageText(text),
      onClose,
      onPing: payload => {
        try {
          const head = payload.length < 126 ? Buffer.from([0x8a, payload.length]) : Buffer.from([0x8a, 126, payload.length >> 8, payload.length & 0xff]);
          socket.write(Buffer.concat([head, payload]));
        } catch {}
      },
    };
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        const result = decodeWsFrames(buffer, handlers);
        buffer = result.rest;
        if (result.closed) onClose();
      } catch {
        onClose();
      }
    });
    socket.on('close', onClose);
    socket.on('error', onClose);
  }

  _onMessageText(text) {
    let message;
    try { message = JSON.parse(text); } catch { return; }
    this.messages.push(message);
    if (message.type === 'hello') {
      this.hellos.push(message);
      this._send({ type: 'status', message: 'paired', canUnpair: true, canApprove: false, canApproveCurrent: false });
      return;
    }
    if (message.type === 'reply') {
      const pending = this.pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(String(message.error)));
        else pending.resolve(message.result);
      }
      return;
    }
    if (message.type === 'event') {
      this.events.push(message);
      for (const waiter of [...this.eventWaiters]) {
        if (waiter.task === message.task && waiter.method === message.method && waiter.predicate(message.params || {})) {
          clearTimeout(waiter.timer);
          this.eventWaiters.delete(waiter);
          waiter.resolve(message);
        }
      }
      return;
    }
    if (message.type === 'status' || message.type === 'tabs_status') {
      this._send({ type: 'status', message: 'paired', canUnpair: true, canApprove: false, canApproveCurrent: false });
      return;
    }
    if (message.type === 'header_profiles_save' || message.type === 'header_profiles_get') {
      this.headerOps.push(message);
      this._send({
        type: 'header_profiles_reply',
        reqId: message.reqId,
        provider: this.profile,
        store: message.store ?? null,
        activeTasks: [],
      });
      return;
    }
    this.events.push({ ...message, _unhandled: true });
  }

  _send(payload) {
    if (!this.socket || !this.connected) {
      if (payload.type === 'status') return;
      throw new Error(`bridge ${this.profile} 未连接`);
    }
    this.socket.write(encodeWsText(JSON.stringify(payload)));
  }

  pushHeaderUpdate(provider, store) {
    this._send({ type: 'header_profiles_updated', provider, store, activeTasks: [] });
  }

  request(payload, timeoutMs) {
    const id = ++this.nextId;
    this.requestCount += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`桥接请求超时：${payload.op || payload.type || 'unknown'}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._send({ type: 'request', id, ...payload });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  waitForEvent(task, method, predicate, timeoutMs) {
    const existing = this.events.find(event => event.task === task && event.method === method && predicate(event.params || {}));
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = {
        task, method, predicate, resolve,
        timer: setTimeout(() => {
          this.eventWaiters.delete(waiter);
          reject(new Error(`等待事件超时：${method}`));
        }, timeoutMs),
      };
      this.eventWaiters.add(waiter);
    });
  }

  drop() {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error(`bridge ${this.profile} closed`));
    }
    this.pending.clear();
    for (const waiter of this.eventWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`bridge ${this.profile} closed`));
    }
    this.eventWaiters.clear();
    const socket = this.socket;
    this.socket = null;
    this.connected = false;
    if (socket) try { socket.destroy(); } catch {}
  }
}

class LoopbackBridgeServer {
  constructor(token) {
    this.token = token;
    this.bridges = new Map();
    this.rawSockets = new Set();
    this.server = createServer((req, res) => { res.writeHead(404); res.end(); });
    this.server.on('upgrade', (req, socket) => {
      this.rawSockets.add(socket);
      socket.on('close', () => this.rawSockets.delete(socket));
      try {
        const url = new URL(req.url, 'http://127.0.0.1');
        const profile = url.searchParams.get('profile');
        const token = url.searchParams.get('token');
        const bridge = profile ? this.bridges.get(profile) : null;
        if (!bridge || token !== this.token || url.pathname !== '/bridge') {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        const accept = wsAcceptKey(req.headers['sec-websocket-key']);
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
        bridge.attach(socket);
      } catch {
        socket.destroy();
      }
    });
  }

  register(profileName) {
    const bridge = new LoopbackBridge(profileName);
    this.bridges.set(profileName, bridge);
    return bridge;
  }

  async listen() {
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    this.port = this.server.address().port;
    this.host = '127.0.0.1';
    return this.port;
  }

  async close() {
    for (const bridge of this.bridges.values()) bridge.drop();
    for (const socket of [...this.rawSockets]) {
      try { socket.destroy(); } catch {}
    }
    this.rawSockets.clear();
    await new Promise(resolve => {
      this.server.closeAllConnections?.();
      this.server.close(() => resolve());
      setTimeout(resolve, 1000);
    });
    this.closed = true;
  }
}

/* ---------------------------------------------------------------------------
 * CDP 客户端
 * ------------------------------------------------------------------------- */

class CdpClient {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 0;
    this.pending = new Map();
    this.closed = false;
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')));
    });
    this.ws.addEventListener('message', event => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
      else pending.resolve(message.result);
    });
    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('CDP 连接已关闭'));
      }
      this.pending.clear();
    });
  }

  async send(method, params = {}, timeoutMs = 15_000) {
    await this.ready;
    if (this.closed) throw new Error(`CDP 已关闭：${method}`);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, timeoutMs = 15_000) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (result?.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text || '评估异常';
      throw new Error(`CDP evaluate 异常：${String(detail).slice(0, 300)}`);
    }
    return result?.result?.value;
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

async function waitFor(description, fn, timeoutMs, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== undefined && value !== null && value !== false) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(intervalMs);
  }
  throw new Error(`等待超时：${description}${lastError ? `（${cleanError(lastError)}）` : ''}`);
}

function readDevToolsPort(profileDir) {
  return readFile(path.join(profileDir, 'DevToolsActivePort'), 'utf8')
    .then(text => {
      const lines = text.trim().split(/\r?\n/);
      const port = Number(lines[0]);
      return Number.isInteger(port) && port > 0 ? port : null;
    })
    .catch(() => null);
}

function countChromeProcessesByMarker(marker) {
  if (!marker) return 0;
  try {
    if (process.platform === 'win32') {
      const script = `(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${marker}*' } | Measure-Object).Count`;
      const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', windowsHide: true, timeout: 10_000,
      }).trim();
      return Number.parseInt(output, 10) || 0;
    }
    const output = execFileSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return output.split(/\r?\n/).filter(line => line.includes(marker) && !line.includes('ps -eo')).length;
  } catch {
    return 0;
  }
}

function killProcessTree(pid, marker) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10_000 });
    } catch {}
    if (marker && countChromeProcessesByMarker(marker) > 0) {
      const script = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${marker}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
      try {
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
          windowsHide: true, stdio: 'ignore', timeout: 10_000,
        });
      } catch {}
    }
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch {}
    if (marker) {
      try { execFileSync('pkill', ['-f', marker], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); } catch {}
    }
  }
}

/* ---------------------------------------------------------------------------
 * Fixture HTTP 服务（仅绑定 127.0.0.1）
 * ------------------------------------------------------------------------- */

function createFixtureServer() {
  const requests = [];
  const startedAt = performance.now();
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({
      seq: requests.length + 1,
      atMs: round1(performance.now() - startedAt),
      method: req.method,
      path: url.pathname,
      query: url.search,
      host: req.headers.host || '',
      headers: { ...req.headers },
    });
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204, { 'cache-control': 'no-store' });
      res.end();
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(`<!doctype html><html><head><meta charset="utf-8"><title>aap-fixture</title></head><body><h1 id="fixture-path">${url.pathname}</h1></body></html>`);
  });
  return {
    server,
    requests,
    port: null,
    host: null,
    closed: false,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      this.port = server.address().port;
      this.host = '127.0.0.1';
      return this.port;
    },
    async close() {
      await new Promise(resolve => {
        server.closeAllConnections?.();
        server.close(() => resolve());
        setTimeout(resolve, 1000);
      });
      this.closed = true;
    },
  };
}

/* ---------------------------------------------------------------------------
 * Profile 运行时
 * ------------------------------------------------------------------------- */

class ProfileRuntime {
  constructor({ name, def, plan, configFile, stampStore, resolvedLane, bridge, wsPort, token, expectedExtensionId, expectedExtensionVersion, chromePath, timeoutMs, tempRoot, nonce }) {
    this.name = name;
    this.def = def;
    this.plan = plan;
    this.configFile = configFile;
    this.stampStore = stampStore;
    this.bridge = bridge;
    this.wsPort = wsPort;
    this.token = token;
    this.expectedExtensionId = expectedExtensionId;
    this.expectedExtensionVersion = expectedExtensionVersion;
    this.chromePath = chromePath;
    this.timeoutMs = timeoutMs;
    this.marker = `${name}-${nonce}`;
    this.profileBase = path.join(tempRoot, this.marker);
    this.dataDir = path.join(this.profileBase, 'user-data');
    this.extensionDir = path.join(this.profileBase, 'extension');
    this.taskId = `task-${def.letter}`;
    this.secondTaskId = `task-${def.letter}2`;
    this.laneHeaders = { ...resolvedLane.headers };
    this.laneUrlPrefixes = [...resolvedLane.urlPrefixes];
    this.manualHeaders = { ...def.manualHeaders };
    this.cookie = { ...def.cookie };
    this.storageValue = def.storageValue;
    this.sessionValue = def.sessionValue;
    this.child = null;
    this.browserCdp = null;
    this.swCdp = null;
    this.userPageCdp = null;
    this.devtoolsPort = null;
    this.extensionLoaded = null;
    this.browserProduct = null;
    this.browserRevision = null;
    this.hello = null;
    this.userTabId = null;
    this.taskTabId = null;
    this.spawned = false;
    this.terminated = false;
    this.forced = false;
    this.exited = false;
    this.dirRemoved = false;
    this.residualProcesses = null;
    this.cleanupState = { terminated: false, forced: false, exited: false, dirRemoved: false, residualProcesses: null };
    this.workerOriginalSha256 = null;
    this.workerPatchedSha256 = null;
    this.patchReplacements = 0;
    this.stderrTail = '';
  }

  async prepareExtensionCopy() {
    await mkdir(this.profileBase, { recursive: true });
    await cp(EXTENSION_SOURCE_DIR, this.extensionDir, { recursive: true });
    const workerPath = path.join(this.extensionDir, 'worker.js');
    const original = await readFile(workerPath, 'utf8');
    this.workerOriginalSha256 = sha256Hex(original);
    const bridgeUrl = `ws://127.0.0.1:${this.wsPort}/bridge?profile=${encodeURIComponent(this.name)}&token=${this.token}`;
    const patched = patchExtensionWorker(original, bridgeUrl);
    await writeFile(workerPath, patched.patched, 'utf8');
    this.workerPatchedSha256 = sha256Hex(patched.patched);
    this.patchReplacements = patched.replacements;
  }

  buildChromeArgs() {
    return [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--enable-unsafe-extension-debugging',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-features=Translate,MediaRouter,OptimizationHints',
      '--metrics-recording-only',
      ...CHROME_ISOLATION_FLAGS,
      '--window-size=1280,800',
      '--remote-debugging-port=0',
      `--user-data-dir=${this.dataDir}`,
      'about:blank',
    ];
  }

  async launch() {
    await this.prepareExtensionCopy();
    await mkdir(this.dataDir, { recursive: true });
    this.child = spawn(this.chromePath, this.buildChromeArgs(), {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    this.spawned = true;
    this.child.stderr?.on('data', chunk => {
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-4000);
    });
    const port = await waitFor(`${this.name} DevToolsActivePort`, async () => {
      if (this.child.exitCode !== null) {
        throw new Error(`${this.name} Chrome 提前退出（code=${this.child.exitCode}）：${this.stderrTail.slice(-300)}`);
      }
      return readDevToolsPort(this.dataDir);
    }, this.timeoutMs, 150);
    this.devtoolsPort = port;
    const versionInfo = await waitFor(`${this.name} /json/version`, async () => {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      return response.ok ? response.json() : null;
    }, this.timeoutMs, 100);
    this.browserCdp = new CdpClient(versionInfo.webSocketDebuggerUrl);
    await this.browserCdp.ready;
    let browserVersion = null;
    try {
      browserVersion = await this.browserCdp.send('Browser.getVersion', {}, this.timeoutMs);
    } catch {
      browserVersion = { product: versionInfo.Browser || '', revision: versionInfo['Protocol-Version'] || '', jsVersion: '' };
    }
    this.browserProduct = String(browserVersion.product || versionInfo.Browser || '');
    this.browserRevision = String(browserVersion.revision || '');
    const loaded = await this.browserCdp.send('Extensions.loadUnpacked', { path: this.extensionDir }, this.timeoutMs);
    if (!loaded || loaded.id !== this.expectedExtensionId) {
      throw new Error(`${this.name} 扩展加载 ID 不匹配：${loaded?.id}`);
    }
    this.extensionLoaded = loaded;
    const swTarget = await waitFor(`${this.name} 扩展 Service Worker target`, async () => {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await response.json();
      return list.find(item => item.type === 'service_worker' && item.url === `chrome-extension://${this.expectedExtensionId}/worker.js`) || null;
    }, this.timeoutMs, 100);
    this.swCdp = new CdpClient(swTarget.webSocketDebuggerUrl);
    await this.swCdp.ready;
    // Service Worker target 可能早于扩展脚本执行完成；等待 chrome.* 绑定与 worker 函数就绪。
    await waitFor(`${this.name} Service Worker 就绪`, async () => {
      const ready = await this.swEval(
        `typeof chrome !== 'undefined' && !!(chrome.runtime && chrome.runtime.id) && typeof connect === 'function' && typeof respond === 'function'`,
        this.timeoutMs,
      );
      return ready === true ? true : null;
    }, this.timeoutMs, 100);
    const manifestVersion = await this.swEval('chrome.runtime.getManifest().version');
    if (manifestVersion !== this.expectedExtensionVersion) {
      throw new Error(`${this.name} 扩展版本不匹配：${manifestVersion} != ${this.expectedExtensionVersion}`);
    }
    await this.swEval('void connect(); true');
    this.hello = await waitFor(`${this.name} bridge hello`, () => this.bridge.hellos[0] || null, this.timeoutMs, 100);
    for (const capability of ['laneHeaders', 'headerProfiles', 'laneUrlPrefixes', 'tabReconciler', 'attachExistingTab', 'multiTab']) {
      if (this.hello[capability] !== true) throw new Error(`${this.name} 扩展缺失能力位：${capability}`);
    }
    await waitFor(`${this.name} 扩展配对状态`, async () => {
      const state = await this.swEvalJson('state');
      return state && state.canUnpair === true ? state : null;
    }, this.timeoutMs, 100);
    this.bridge.pushHeaderUpdate(this.name, this.stampStore);
    await waitFor(`${this.name} 手动 Header DNR 规则`, async () => {
      const rules = await this.getRules();
      return rules.some(rule => rule.id === MANUAL_RULE_ID) ? rules : null;
    }, this.timeoutMs, 100);
    const tabs = await this.getTabs();
    if (tabs.length !== 1 || !Number.isInteger(tabs[0].id)) {
      throw new Error(`${this.name} 初始标签数量异常：${tabs.length}`);
    }
    this.userTabId = tabs[0].id;
    const pageTarget = await waitFor(`${this.name} 初始页面 target`, async () => {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await response.json();
      return list.find(item => item.type === 'page' && item.url === 'about:blank') || null;
    }, this.timeoutMs, 100);
    this.userPageCdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await this.userPageCdp.ready;
    await this.userPageCdp.send('Page.enable', {}, this.timeoutMs);
    return this;
  }

  async swEval(expression, timeoutMs = this.timeoutMs) {
    if (!this.swCdp) throw new Error(`${this.name} Service Worker CDP 不可用`);
    return this.swCdp.evaluate(expression, timeoutMs);
  }

  async swEvalJson(expression, timeoutMs = this.timeoutMs) {
    const text = await this.swEval(`Promise.resolve(${expression}).then(value => JSON.stringify(value === undefined ? null : value))`, timeoutMs);
    return typeof text === 'string' ? JSON.parse(text) : null;
  }

  async getRules() {
    return this.swEvalJson('chrome.declarativeNetRequest.getSessionRules()');
  }

  async getTabs() {
    const tabs = await this.swEvalJson('chrome.tabs.query({})');
    return (tabs || []).map(tab => ({
      id: tab.id,
      url: tab.url || tab.pendingUrl || '',
      title: tab.title || '',
      windowId: tab.windowId,
      groupId: tab.groupId,
      active: tab.active === true,
    }));
  }

  async getStorage() {
    return this.swEvalJson('chrome.storage.local.get(null)');
  }

  async command(payload) {
    return this.bridge.request({ op: 'command', task: this.taskId, ...payload }, this.timeoutMs);
  }

  async openTask(taskId) {
    return this.bridge.request({
      op: 'open',
      task: taskId,
      laneHeaders: this.laneHeaders,
      laneUrlPrefixes: this.laneUrlPrefixes,
    }, this.timeoutMs);
  }

  async closeTask(taskId) {
    return this.bridge.request({ op: 'close', task: taskId }, this.timeoutMs);
  }

  async terminate({ graceful }) {
    if (this.terminated) return this.cleanupState;
    if (graceful && this.browserCdp && !this.browserCdp.closed) {
      try {
        await this.browserCdp.send('Browser.close', {}, 1500);
      } catch {}
    }
    if (this.child) {
      const exitPromise = new Promise(resolve => {
        if (this.child.exitCode !== null || this.child.signalCode !== null) resolve();
        else this.child.once('exit', () => resolve());
      });
      const exitedGracefully = await Promise.race([exitPromise.then(() => true), delay(graceful ? 3000 : 400).then(() => false)]);
      if (!exitedGracefully) {
        this.forced = true;
        killProcessTree(this.child.pid, this.marker);
        await Promise.race([exitPromise, delay(3000)]);
      }
      await waitFor(`${this.name} Chrome 进程退出`, () => this.child.exitCode !== null || this.child.signalCode !== null, 5000, 100);
    }
    this.terminated = true;
    this.exited = this.child ? (this.child.exitCode !== null || this.child.signalCode !== null) : true;
    for (const client of [this.userPageCdp, this.swCdp, this.browserCdp]) {
      try { client?.close(); } catch {}
    }
    this.bridge.drop();
    this.cleanupState.terminated = true;
    this.cleanupState.forced = this.forced;
    this.cleanupState.exited = this.exited;
    return this.cleanupState;
  }

  async removeProfileDir() {
    if (this.dirRemoved) return true;
    try {
      await rm(this.profileBase, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {}
    const exists = await stat(this.profileBase).then(() => true).catch(() => false);
    this.dirRemoved = !exists;
    this.cleanupState.dirRemoved = this.dirRemoved;
    return this.dirRemoved;
  }

  async measureResidualProcesses() {
    const count = countChromeProcessesByMarker(this.marker);
    this.residualProcesses = count;
    this.cleanupState.residualProcesses = count;
    return count;
  }
}

/* ---------------------------------------------------------------------------
 * 主流程
 * ------------------------------------------------------------------------- */

function makeStore(profileName, def) {
  const initial = PROFILE_INPUTS[profileName];
  return {
    schema: 'aap.header-profiles',
    version: 1,
    provider: profileName,
    masterEnabled: true,
    activeProfileId: 'manual-route',
    profiles: [
      {
        id: 'manual-route',
        name: 'manual-route',
        headers: Object.entries(initial.manualHeaders).map(([name, value]) => ({ name, value, enabled: true })),
      },
      {
        id: 'lane-route',
        name: 'lane-route',
        headers: Object.entries(initial.laneHeaders).map(([name, value]) => ({ name, value, enabled: true })),
      },
    ],
  };
}

function gitMetadata() {
  const run = args => {
    try {
      return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return null;
    }
  };
  const sha = run(['rev-parse', 'HEAD']);
  const branch = run(['rev-parse', '--abbrev-ref', 'HEAD']);
  const status = run(['status', '--porcelain=v1', '--untracked-files=all']);
  return { sha, branch, dirty: status === null ? null : status.length > 0 };
}

const MANUAL_HEADER_PREFIX = 'x-manual-';
const LANE_HEADER_PREFIX = 'x-lane-';

function normalizedRuleHeaders(rule) {
  const map = {};
  for (const item of rule?.action?.requestHeaders || []) {
    map[String(item.header || '').toLowerCase()] = String(item.value ?? '');
  }
  return map;
}

function scopedRulesOf(rules) {
  return (rules || []).filter(rule => Number.isInteger(rule.id) && rule.id >= SCOPED_RULE_START);
}

function countRulesForTab(rules, tabId) {
  return (rules || []).filter(rule => Array.isArray(rule.condition?.tabIds) && rule.condition.tabIds.includes(tabId)).length;
}

function findManualRule(rules) {
  return (rules || []).find(rule => rule.id === MANUAL_RULE_ID) || null;
}

function ruleIdSet(rules) {
  return (rules || []).map(rule => rule.id).sort((a, b) => a - b);
}

function arraysEqual(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

async function runE2E(options) {
  const started = performance.now();
  const startedAt = new Date().toISOString();
  const samples = options.samples;
  const timeoutMs = options.timeoutMs;
  const chromePath = resolveChromePath({ explicit: options.chrome, envPath: process.env.CHROME_PATH || null });

  const manifest = JSON.parse(await readFile(path.join(EXTENSION_SOURCE_DIR, 'manifest.json'), 'utf8'));
  const expectedExtensionId = extensionIdFromManifestKey(manifest.key);
  const expectedExtensionVersion = String(manifest.version);
  const originalWorkerSource = await readFile(path.join(EXTENSION_SOURCE_DIR, 'worker.js'), 'utf8');

  const invariants = [];
  const invariantById = new Map();
  const recordInvariant = (id, passed, payload = {}) => {
    const meta = INVARIANT_CATALOG.find(item => item.id === id);
    if (!meta) throw new Error(`未定义的 invariant：${id}`);
    if (invariantById.has(id)) return invariantById.get(id);
    const entry = {
      id,
      caseId: meta.caseId,
      passed,
      ...(passed ? {} : { error: String(payload.error || 'failed') }),
      ...(payload.evidence !== undefined ? { evidence: payload.evidence } : {}),
    };
    invariants.push(entry);
    invariantById.set(id, entry);
    return entry;
  };
  const runInvariant = async (id, fn) => {
    try {
      const evidence = await fn();
      recordInvariant(id, true, { evidence });
      return { ok: true, evidence };
    } catch (error) {
      const message = cleanError(error);
      recordInvariant(id, false, { error: message });
      return { ok: false, error: new Error(message) };
    }
  };

  const fixture = createFixtureServer();
  const bridgeServer = new LoopbackBridgeServer(randomBytes(16).toString('hex'));
  let tempRoot = null;
  let profiles = [];
  let plan = null;
  let fatalError = null;
  let finalAudit = null;
  const dnrMetrics = {
    childTabRuleResiduals: 0,
    failedOpenRuleResiduals: 0,
    scopedRulesAfterFinalClose: 0,
    scopedRulesAfterTaskClose: 0,
    duplicateRuleIds: 0,
    maxActiveScopedRules: 0,
    cyclesRequired: samples * 2,
    cyclesCompleted: 0,
    crossProfileResidues: 0,
    snapshots: 0,
    rulesChecked: 0,
  };
  let postDisconnectSuccesses = { required: samples, observed: 0, failed: samples };
  let cleanupEvidence = null;
  let networkEvidence = null;

  const auditRules = (ctx, rules) => {
    const foreign = foreignTokensFor(plan, ctx.name);
    dnrMetrics.snapshots += 1;
    dnrMetrics.rulesChecked += rules.length;
    for (const rule of rules) {
      const texts = [];
      for (const item of rule.action?.requestHeaders || []) texts.push(`${item.header}:${item.value}`);
      if (rule.condition?.regexFilter) texts.push(String(rule.condition.regexFilter));
      for (const text of texts) {
        dnrMetrics.crossProfileResidues += scanTextForTokens(text, foreign).length;
      }
    }
    return rules;
  };
  const getRulesAudited = async ctx => auditRules(ctx, await ctx.getRules());
  const trackScopedIds = (ctx, rules) => {
    const scoped = scopedRulesOf(rules);
    const ids = scoped.map(rule => rule.id);
    if (new Set(ids).size !== ids.length) dnrMetrics.duplicateRuleIds += ids.length - new Set(ids).size;
    const perTab = new Map();
    for (const rule of scoped) {
      for (const tabId of rule.condition?.tabIds || []) {
        perTab.set(tabId, (perTab.get(tabId) || 0) + 1);
      }
    }
    for (const count of perTab.values()) {
      if (count > 1) dnrMetrics.duplicateRuleIds += count - 1;
    }
    dnrMetrics.maxActiveScopedRules = Math.max(dnrMetrics.maxActiveScopedRules, scoped.length);
    return { scoped, perTab };
  };
  const waitForRequest = (pathname, minCount = 1) => waitFor(`fixture 请求 ${pathname}×${minCount}`, () => {
    const count = fixture.requests.filter(item => item.path === pathname).length;
    return count >= minCount ? count : null;
  }, timeoutMs, 100);

  const navigateUserPage = async (ctx, pathname) => {
    const url = `${plan.origin}${pathname}`;
    await ctx.userPageCdp.send('Page.navigate', { url }, timeoutMs);
    await waitFor(`${ctx.name} 用户页 ${pathname}`, async () => {
      const ready = await ctx.userPageCdp.evaluate(`document.readyState === 'complete' && location.pathname === ${JSON.stringify(pathname)}`, timeoutMs);
      return ready === true ? true : null;
    }, timeoutMs, 100);
    await waitForRequest(pathname);
  };
  const userPageState = async ctx => {
    const raw = await ctx.userPageCdp.evaluate(
      `JSON.stringify({ cookie: document.cookie, storage: localStorage.getItem('aap_profile_storage'), session: sessionStorage.getItem('aap_profile_session'), pathname: location.pathname })`,
      timeoutMs,
    );
    return JSON.parse(raw);
  };
  const waitTaskLoaded = (ctx, pathname) => waitFor(`${ctx.name} 任务页 ${pathname}`, async () => {
    const result = await ctx.command({
      method: 'Runtime.evaluate',
      params: { expression: `location.pathname === ${JSON.stringify(pathname)} && document.readyState === 'complete'`, returnByValue: true },
    });
    return result?.result?.value === true ? true : null;
  }, timeoutMs, 100);
  const taskFetch = async (ctx, absoluteUrl) => {
    const result = await ctx.command({
      method: 'Runtime.evaluate',
      params: { expression: `fetch(${JSON.stringify(absoluteUrl)}).then(response => response.status)`, awaitPromise: true, returnByValue: true },
    });
    return result?.result?.value;
  };

  try {
    await fixture.listen();
    await bridgeServer.listen();
    plan = buildHeaderAuditPlan(`http://127.0.0.1:${fixture.port}`);

    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aap-profile-isolation-e2e-'));
    const nonce = randomBytes(4).toString('hex');
    const configDir = path.join(tempRoot, 'config');
    await mkdir(configDir, { recursive: true });
    const configFile = path.join(configDir, 'local.json');
    await writeFile(configFile, '{}\n', 'utf8');

    const bridges = {
      'profile-a': bridgeServer.register('profile-a'),
      'profile-b': bridgeServer.register('profile-b'),
    };

    // 先落盘并读取 Header Profile store，验证真实文件与解析器隔离。
    const stores = {};
    const resolved = {};
    const headerSetup = await runInvariant('web05.header_store_files_isolated', async () => {
      for (const [name, def] of Object.entries(PROFILE_INPUTS)) {
        const stamped = await writeProviderHeaderStore(configFile, name, makeStore(name, def));
        const readBack = await readProviderHeaderStore(configFile, name);
        const foreign = foreignTokensFor(plan, name);
        const readJson = JSON.stringify(readBack);
        if (readBack.provider !== name) throw new Error(`${name} header store provider 不匹配`);
        for (const token of def.tokens.slice(0, 4)) {
          if (!readJson.includes(token)) throw new Error(`${name} header store 缺少自身标记 ${token}`);
        }
        if (scanTextForTokens(readJson, foreign).length) throw new Error(`${name} header store 含其它 Profile 标记`);
        if (readBack.profiles.length !== 2) throw new Error(`${name} header store profile 数量异常`);
        const effectiveManual = getEffectiveManualHeaders(readBack);
        const manualMap = Object.fromEntries(effectiveManual.map(item => [item.name, item.value]));
        if (!headersMapEqual(manualMap, def.manualHeaders)) {
          throw new Error(`${name} 生效手动 Header 不匹配：${JSON.stringify(manualMap)}`);
        }
        stores[name] = readBack;
        const entry = await resolveLaneHeadersWithProfiles({
          configFile,
          browserProviders: [{ name: 'profile-a', enabled: true }, { name: 'profile-b', enabled: true }],
          lanePreset: 'lane-route',
          provider: name,
          laneUrlPrefixes: [`${plan.origin}/lane-${def.letter}`],
        });
        if (entry.provider !== name || entry.lanePreset !== 'lane-route') throw new Error(`${name} lane 解析 provider 不匹配`);
        if (!headersMapEqual(entry.headers, def.laneHeaders)) throw new Error(`${name} lane 解析 Header 不匹配`);
        if (!Array.isArray(entry.urlPrefixes) || entry.urlPrefixes.length !== 1 || entry.urlPrefixes[0] !== `${plan.origin}/lane-${def.letter}`) {
          throw new Error(`${name} lane 解析 urlPrefixes 不匹配`);
        }
        resolved[name] = entry;
      }
      const fileA = headerProfilesPath(configFile, 'profile-a');
      const fileB = headerProfilesPath(configFile, 'profile-b');
      if (fileA === fileB) throw new Error('两个 provider 的 header store 路径相同');
      let ambiguityRejected = false;
      let ambiguityMessage = '';
      try {
        await resolveLaneHeadersWithProfiles({
          configFile,
          browserProviders: [{ name: 'profile-a', enabled: true }, { name: 'profile-b', enabled: true }],
          lanePreset: 'lane-route',
        });
      } catch (error) {
        ambiguityRejected = /multiple Chrome profiles/i.test(String(error.message));
        ambiguityMessage = cleanError(error);
      }
      if (!ambiguityRejected) throw new Error('未指定 provider 时同名 lane preset 未被拒绝');
      return {
        providerFilesDistinct: true,
        aHeaders: Object.keys(resolved['profile-a'].headers).sort(),
        bHeaders: Object.keys(resolved['profile-b'].headers).sort(),
        ambiguityRejected,
        ambiguityMessage,
        manualProfilesMatched: true,
      };
    });
    if (!headerSetup.ok) throw headerSetup.error;

    const profileDefs = Object.entries(PROFILE_INPUTS).map(([name, def]) => new ProfileRuntime({
      name,
      def,
      plan,
      configFile,
      stampStore: stores[name],
      resolvedLane: resolved[name],
      bridge: bridges[name],
      wsPort: bridgeServer.port,
      token: bridgeServer.token,
      expectedExtensionId,
      expectedExtensionVersion,
      chromePath,
      timeoutMs,
      tempRoot,
      nonce,
    }));
    profiles = profileDefs;
    const [ctxA, ctxB] = profileDefs;

    // 两个真实 headless Profile 并发启动。
    const launchResult = await runInvariant('web04.extension_loaded_both', async () => {
      const outcomes = await Promise.allSettled([ctxA.launch(), ctxB.launch()]);
      const errors = outcomes.filter(item => item.status === 'rejected').map(item => cleanError(item.reason));
      if (errors.length) throw new Error(`启动失败：${errors.join('；')}`);
      for (const ctx of [ctxA, ctxB]) {
        if (ctx.patchReplacements !== 2) throw new Error(`${ctx.name} 扩展垫片替换次数异常`);
        if (!ctx.hello?.laneUrlPrefixes || !ctx.hello?.headerProfiles) throw new Error(`${ctx.name} 扩展能力握手不完整`);
      }
      return {
        profiles: [ctxA, ctxB].map(ctx => ({
          name: ctx.name,
          extensionId: ctx.expectedExtensionId,
          extensionVersion: expectedExtensionVersion,
          manifestVersion: expectedExtensionVersion,
          workerOriginalSha256: ctx.workerOriginalSha256,
          workerPatchedSha256: ctx.workerPatchedSha256,
          patchReplacements: ctx.patchReplacements,
          helloCapabilities: {
            laneHeaders: ctx.hello.laneHeaders === true,
            headerProfiles: ctx.hello.headerProfiles === true,
            laneUrlPrefixes: ctx.hello.laneUrlPrefixes === true,
            tabReconciler: ctx.hello.tabReconciler === true,
            attachExistingTab: ctx.hello.attachExistingTab === true,
            multiTab: ctx.hello.multiTab === true,
          },
        })),
        chromeProduct: ctxA.browserProduct,
        chromeRevision: ctxA.browserRevision,
        sameChromeBuild: ctxA.browserProduct === ctxB.browserProduct,
      };
    });
    if (!launchResult.ok) throw launchResult.error;

    // 手动 Header 规则隔离（DNR 实读）。
    const manualRuleCheck = await runInvariant('web05.manual_profile_rule_isolated', async () => {
      const evidence = {};
      for (const ctx of [ctxA, ctxB]) {
        const rules = await getRulesAudited(ctx);
        const manualRule = findManualRule(rules);
        if (!manualRule) throw new Error(`${ctx.name} 缺少手动 Header 规则`);
        const headers = normalizedRuleHeaders(manualRule);
        if (!headersMapEqual(headers, ctx.manualHeaders)) {
          throw new Error(`${ctx.name} 手动 Header 规则不匹配：${JSON.stringify(headers)}`);
        }
        const storage = await ctx.getStorage();
        const localStore = storage?.[MANUAL_STORAGE_KEY];
        if (!localStore || localStore.provider !== ctx.name) throw new Error(`${ctx.name} 扩展 storage 未持久化自身 Header store`);
        const foreign = foreignTokensFor(plan, ctx.name);
        if (scanTextForTokens(JSON.stringify(localStore), foreign).length) throw new Error(`${ctx.name} 扩展 storage 含其它 Profile 标记`);
        evidence[ctx.name] = {
          manualRuleId: manualRule.id,
          manualRulePriority: manualRule.priority,
          manualHeaders: headers,
          storageProvider: localStore.provider,
          storageProfileNames: (localStore.profiles || []).map(item => item.name).sort(),
        };
      }
      return evidence;
    });
    if (!manualRuleCheck.ok) throw manualRuleCheck.error;

    // 用户标签 Cookie / localStorage / sessionStorage 隔离（先 A 后 B，验证 A 写入不被 B 看见）。
    const userIsolation = await runInvariant('web04.cookie_storage_isolated', async () => {
      const assertOwnState = (ctx, state) => {
        const foreign = foreignTokensFor(plan, ctx.name);
        const ownPair = `${ctx.cookie.name}=${ctx.cookie.value}`;
        if (!state.cookie.includes(ownPair)) throw new Error(`${ctx.name} 页面 Cookie 缺失：${state.cookie}`);
        if (state.storage !== ctx.storageValue) throw new Error(`${ctx.name} localStorage 不匹配：${state.storage}`);
        if (state.session !== ctx.sessionValue) throw new Error(`${ctx.name} sessionStorage 不匹配：${state.session}`);
        if (scanTextForTokens(JSON.stringify(state), foreign).length) throw new Error(`${ctx.name} 页面存储含其它 Profile 标记`);
      };
      await navigateUserPage(ctxA, '/user/a/landing');
      await ctxA.userPageCdp.evaluate(
        `document.cookie = ${JSON.stringify(`${ctxA.cookie.name}=${ctxA.cookie.value}; Path=/; SameSite=Lax`)}; localStorage.setItem('aap_profile_storage', ${JSON.stringify(ctxA.storageValue)}); sessionStorage.setItem('aap_profile_session', ${JSON.stringify(ctxA.sessionValue)}); true`,
        timeoutMs,
      );
      await navigateUserPage(ctxA, '/user/a/after');
      const stateA1 = await userPageState(ctxA);
      assertOwnState(ctxA, stateA1);

      await navigateUserPage(ctxB, '/user/b/landing');
      const stateBInitial = await userPageState(ctxB);
      const foreignB = foreignTokensFor(plan, 'profile-b');
      if (scanTextForTokens(stateBInitial.cookie, foreignB).length || stateBInitial.cookie.includes('cookie-a')) {
        throw new Error(`profile-b 初始页面出现 profile-a Cookie：${stateBInitial.cookie}`);
      }
      if (stateBInitial.storage !== null || stateBInitial.session !== null) {
        throw new Error(`profile-b 初始 localStorage/sessionStorage 非空：${JSON.stringify(stateBInitial)}`);
      }
      const bLanding = fixture.requests.filter(item => item.path === '/user/b/landing').at(-1);
      if (bLanding?.headers?.cookie) throw new Error(`profile-b 首次请求携带了 Cookie：${bLanding.headers.cookie}`);
      await ctxB.userPageCdp.evaluate(
        `document.cookie = ${JSON.stringify(`${ctxB.cookie.name}=${ctxB.cookie.value}; Path=/; SameSite=Lax`)}; localStorage.setItem('aap_profile_storage', ${JSON.stringify(ctxB.storageValue)}); sessionStorage.setItem('aap_profile_session', ${JSON.stringify(ctxB.sessionValue)}); true`,
        timeoutMs,
      );
      await navigateUserPage(ctxB, '/user/b/after');
      const stateB2 = await userPageState(ctxB);
      assertOwnState(ctxB, stateB2);

      await navigateUserPage(ctxA, '/user/a/final');
      const stateA2 = await userPageState(ctxA);
      assertOwnState(ctxA, stateA2);
      const stateB3 = await userPageState(ctxB);
      assertOwnState(ctxB, stateB3);
      const finalCookieA = fixture.requests.filter(item => item.path === '/user/a/final').at(-1)?.headers?.cookie || '';
      const finalCookieB = fixture.requests.filter(item => item.path === '/user/b/after').at(-1)?.headers?.cookie || '';
      if (!finalCookieA.includes(`cookie-a`) || finalCookieA.includes('cookie-b')) {
        throw new Error(`profile-a 最终请求 Cookie 隔离失败：${finalCookieA}`);
      }
      if (!finalCookieB.includes(`cookie-b`) || finalCookieB.includes('cookie-a')) {
        throw new Error(`profile-b 最终请求 Cookie 隔离失败：${finalCookieB}`);
      }
      return {
        a: { cookie: stateA2.cookie, storage: stateA2.storage, session: stateA2.session, serverCookieOwn: true },
        b: { cookie: stateB3.cookie, storage: stateB3.storage, session: stateB3.session, initialCookieEmpty: true, initialStorageNull: true, serverCookieOwn: true },
        crossProfileCookieLeak: 0,
      };
    });
    if (!userIsolation.ok) throw userIsolation.error;

    // 打开两个任务：先 A（观察 B 规则完全不变），再 B（观察 A 规则完全不变）。
    const laneRuleCheck = await runInvariant('web05.lane_scoped_rule_isolated', async () => {
      const rulesBBeforeA = JSON.parse(JSON.stringify(await getRulesAudited(ctxB)));
      await ctxA.openTask(ctxA.taskId);
      const rulesAAfterOpen = await waitFor(`${ctxA.name} scoped 规则创建`, async () => {
        const rules = await getRulesAudited(ctxA);
        return scopedRulesOf(rules).length === 1 ? rules : null;
      }, timeoutMs, 100);
      trackScopedIds(ctxA, rulesAAfterOpen);
      const rulesBAfterA = await getRulesAudited(ctxB);
      if (JSON.stringify(rulesBAfterA) !== JSON.stringify(rulesBBeforeA)) {
        throw new Error(`${ctxA.name} 打开任务改变了 ${ctxB.name} 的 DNR 规则`);
      }
      const snapshotA = JSON.parse(JSON.stringify(rulesAAfterOpen));
      await ctxB.openTask(ctxB.taskId);
      const rulesBAfterOpen = await waitFor(`${ctxB.name} scoped 规则创建`, async () => {
        const rules = await getRulesAudited(ctxB);
        return scopedRulesOf(rules).length === 1 ? rules : null;
      }, timeoutMs, 100);
      trackScopedIds(ctxB, rulesBAfterOpen);
      const rulesAAfterB = await getRulesAudited(ctxA);
      if (JSON.stringify(rulesAAfterB) !== JSON.stringify(snapshotA)) {
        throw new Error(`${ctxB.name} 打开任务改变了 ${ctxA.name} 的 DNR 规则`);
      }
      const evidence = {};
      for (const [ctx, rules] of [[ctxA, rulesAAfterOpen], [ctxB, rulesBAfterOpen]]) {
        const scoped = scopedRulesOf(rules);
        if (scoped.length !== 1) throw new Error(`${ctx.name} scoped 规则数异常：${scoped.length}`);
        const rule = scoped[0];
        const headers = normalizedRuleHeaders(rule);
        if (!headersMapEqual(headers, ctx.laneHeaders)) {
          throw new Error(`${ctx.name} scoped 规则 Header 不匹配：${JSON.stringify(headers)}`);
        }
        const tabIds = rule.condition?.tabIds || [];
        if (tabIds.length !== 1 || !Number.isInteger(tabIds[0])) throw new Error(`${ctx.name} scoped 规则 tabIds 非法`);
        ctx.taskTabId = tabIds[0];
        const expectedRegex = '^' + escapeRegExp(ctx.laneUrlPrefixes[0]);
        if (rule.condition?.regexFilter !== expectedRegex) {
          throw new Error(`${ctx.name} scoped 规则 regexFilter 不匹配：${rule.condition?.regexFilter}`);
        }
        const manualRule = findManualRule(rules);
        const excluded = manualRule?.condition?.excludedTabIds || [];
        if (!excluded.includes(ctx.taskTabId)) throw new Error(`${ctx.name} 手动规则未排除任务标签`);
        if (excluded.includes(ctx.userTabId)) throw new Error(`${ctx.name} 手动规则错误排除了用户标签`);
        const tabs = await ctx.getTabs();
        if (!tabs.some(tab => tab.id === ctx.taskTabId)) throw new Error(`${ctx.name} DNR 规则引用了不存在的任务标签`);
        evidence[ctx.name] = {
          scopedRuleId: rule.id,
          scopedRulePriority: rule.priority,
          scopedHeaders: headers,
          scopedTabId: ctx.taskTabId,
          regexFilter: rule.condition.regexFilter,
          manualExcludedTaskTab: true,
          manualKeepsUserTab: true,
          otherProfileRulesUnchangedOnTaskOpen: true,
        };
      }
      return evidence;
    });
    if (!laneRuleCheck.ok) throw laneRuleCheck.error;

    // 并发主任务导航 + 同源/范围外 fetch，逐请求校验 Header。
    const concurrentCheck = await runInvariant('web05.concurrent_samples', async () => {
      const startedPhase = performance.now();
      const runProfile = async ctx => {
        const mainPath = `/lane-${ctx.def.letter}/main`;
        const fetchPath = `/lane-${ctx.def.letter}/fetch`;
        const outsidePath = `/outside/${ctx.def.letter}`;
        await ctx.command({ method: 'Page.navigate', params: { url: `${plan.origin}${mainPath}` } });
        await waitTaskLoaded(ctx, mainPath);
        const ownStatus = await taskFetch(ctx, `${plan.origin}${fetchPath}`);
        const outsideStatus = await taskFetch(ctx, `${plan.origin}${outsidePath}`);
        if (ownStatus !== 200 || outsideStatus !== 200) {
          throw new Error(`${ctx.name} fetch 状态异常：own=${ownStatus} outside=${outsideStatus}`);
        }
        await Promise.all([waitForRequest(mainPath), waitForRequest(fetchPath), waitForRequest(outsidePath)]);
      };
      await Promise.all([runProfile(ctxA), runProfile(ctxB)]);
      const elapsedMs = round1(performance.now() - startedPhase);
      const requiredNow = ['/lane-a/main', '/lane-b/main', '/lane-a/fetch', '/lane-b/fetch', '/outside/a', '/outside/b'];
      const snapshot = auditRecordedRequests(fixture.requests, plan);
      const relevantAssertions = snapshot.assertions.filter(item => requiredNow.includes(item.path));
      const relevantLeaks = snapshot.leaks.filter(item => requiredNow.includes(item.path));
      const failed = relevantAssertions.filter(item => !item.passed);
      if (relevantAssertions.length === 0 || failed.length || relevantLeaks.length) {
        throw new Error(`并发请求校验失败：assertions=${relevantAssertions.length} failed=${failed.length} leaks=${relevantLeaks.length}`);
      }
      const count = pathname => fixture.requests.filter(item => item.path === pathname).length;
      return {
        elapsedMs,
        requests: Object.fromEntries(requiredNow.map(item => [item, count(item)])),
        assertionsChecked: relevantAssertions.length,
        failures: failed.length,
        leaks: relevantLeaks.length,
        crossLineLeaks: 0,
      };
    });
    if (!concurrentCheck.ok) throw concurrentCheck.error;

    // 会话/标签/托管账本隔离开关（两 Profile 主任务活跃时读取真实扩展 storage）。
    const sessionLedgerCheck = await runInvariant('web04.session_tab_ledger_isolated', async () => {
      const evidence = {};
      for (const ctx of [ctxA, ctxB]) {
        const tabs = await ctx.getTabs();
        const storage = await ctx.getStorage();
        const foreign = foreignTokensFor(plan, ctx.name);
        const tabsJson = JSON.stringify(tabs);
        if (scanTextForTokens(tabsJson, foreign).length) throw new Error(`${ctx.name} 标签出现其它 Profile 标记`);
        if (!tabs.some(tab => tab.id === ctx.taskTabId)) throw new Error(`${ctx.name} 标签缺少任务标签`);
        if (!tabs.some(tab => tab.id === ctx.userTabId)) throw new Error(`${ctx.name} 标签缺少用户标签`);
        if (!tabs.some(tab => tab.url.includes(`/user/${ctx.def.letter}/`))) throw new Error(`${ctx.name} 用户标签 URL 不属于自身`);
        if (tabs.some(tab => tab.id === ctx.taskTabId && !tab.url.startsWith(`http://127.0.0.1:${plan.port}/lane-${ctx.def.letter}/`))) {
          throw new Error(`${ctx.name} 任务标签 URL 不属于自身泳道`);
        }
        const ledger = storage?.[MANAGED_TABS_KEY];
        const ledgerTabs = ledger?.tabs || {};
        const entries = Object.entries(ledgerTabs);
        if (entries.length === 0) throw new Error(`${ctx.name} 托管账本为空`);
        for (const [key, entry] of entries) {
          if (entry.taskId !== ctx.taskId) throw new Error(`${ctx.name} 账本任务归属异常：${entry.taskId}`);
          if (!tabs.some(tab => String(tab.id) === key)) throw new Error(`${ctx.name} 账本引用了不存在的标签 ${key}`);
        }
        if (scanTextForTokens(JSON.stringify(ledger), foreign).length) throw new Error(`${ctx.name} 账本出现其它 Profile 标记`);
        const store = storage?.[MANUAL_STORAGE_KEY];
        if (!store || store.provider !== ctx.name) throw new Error(`${ctx.name} storage 缺少自身 Header store`);
        if (scanTextForTokens(JSON.stringify(store), foreign).length) throw new Error(`${ctx.name} storage 出现其它 Profile 标记`);
        const storageJson = JSON.stringify(storage);
        if (!ctx.def.tokens.some(token => storageJson.includes(token))) throw new Error(`${ctx.name} storage 未包含自身标记`);
        evidence[ctx.name] = {
          tabCount: tabs.length,
          taskTabId: ctx.taskTabId,
          userTabId: ctx.userTabId,
          ledgerEntries: entries.map(([key, entry]) => ({ tabId: Number(key), taskId: entry.taskId, isMain: entry.isMain === true })),
          ledgerOwnOnly: true,
          storageProvider: store.provider,
          storageForeignTokens: 0,
        };
      }
      return evidence;
    });
    if (!sessionLedgerCheck.ok) throw sessionLedgerCheck.error;

    // 子标签关闭（只在 A 上操作，验证 B 的 DNR 规则与任务完全不受影响）。
    const childCloseCheck = await runInvariant('dnr.child_close_cleans_rules', async () => {
      const rulesB0 = JSON.parse(JSON.stringify(await getRulesAudited(ctxB)));
      const rulesA0 = await getRulesAudited(ctxA);
      const scopedA0 = scopedRulesOf(rulesA0);
      if (scopedA0.length !== 1) throw new Error('A 主任务 scoped 规则数异常');
      const mainRuleId = scopedA0[0].id;
      const openRes = await ctxA.bridge.request({ op: 'open_tab', task: ctxA.taskId, url: `${plan.origin}/lane-a/child` }, timeoutMs);
      const childTabId = openRes?.tabId;
      if (!Number.isInteger(childTabId)) throw new Error('open_tab 未返回合法 tabId');
      await waitForRequest('/lane-a/child');
      const rulesDuringRaw = await waitFor('A 子标签 scoped 规则创建', async () => {
        const rules = await getRulesAudited(ctxA);
        return scopedRulesOf(rules).length === 2 && countRulesForTab(rules, childTabId) === 1 ? rules : null;
      }, timeoutMs, 100);
      const rulesDuring = JSON.parse(JSON.stringify(rulesDuringRaw));
      trackScopedIds(ctxA, rulesDuring);
      const rulesBDuring = await getRulesAudited(ctxB);
      if (JSON.stringify(rulesBDuring) !== JSON.stringify(rulesB0)) throw new Error('A 打开子标签改变了 B 的 DNR 规则');
      await waitFor('A 手动规则排除子标签', async () => {
        const rules = await getRulesAudited(ctxA);
        const excluded = findManualRule(rules)?.condition?.excludedTabIds || [];
        return excluded.includes(childTabId) ? true : null;
      }, timeoutMs, 100);
      const childRule = scopedRulesOf(rulesDuring).find(rule => rule.condition?.tabIds?.includes(childTabId));
      if (!childRule || !headersMapEqual(normalizedRuleHeaders(childRule), ctxA.laneHeaders)) {
        throw new Error('A 子标签 scoped 规则 Header 不匹配');
      }
      const childEventPromise = ctxA.bridge.waitForEvent(ctxA.taskId, 'AAP.childTabClosed', params => params.tabId === childTabId, timeoutMs);
      await ctxA.swEval(`chrome.tabs.remove(${childTabId}); true`);
      const childEvent = await childEventPromise;
      if (childEvent.params?.cleanupError) throw new Error(`子标签清理事件报告错误：${childEvent.params.cleanupError}`);
      await waitFor('A 子标签关闭后规则归零', async () => {
        const rules = await getRulesAudited(ctxA);
        const scoped = scopedRulesOf(rules);
        return scoped.length === 1 && scoped[0].id === mainRuleId && countRulesForTab(rules, childTabId) === 0 ? rules : null;
      }, timeoutMs, 100);
      const rulesAfter = await getRulesAudited(ctxA);
      const childResiduals = countRulesForTab(rulesAfter, childTabId);
      dnrMetrics.childTabRuleResiduals += childResiduals;
      await waitFor('A 手动规则移除子标签排除', async () => {
        const rules = await getRulesAudited(ctxA);
        const excluded = findManualRule(rules)?.condition?.excludedTabIds || [];
        return excluded.includes(childTabId) ? null : true;
      }, timeoutMs, 100);
      const rulesBAfter = await getRulesAudited(ctxB);
      if (JSON.stringify(rulesBAfter) !== JSON.stringify(rulesB0)) throw new Error('A 关闭子标签改变了 B 的 DNR 规则');
      const tabsAAfter = await ctxA.getTabs();
      if (tabsAAfter.length !== 2) throw new Error(`A 关闭子标签后标签数异常：${tabsAAfter.length}`);
      const auditNow = auditRecordedRequests(fixture.requests, plan);
      const childAssertions = auditNow.assertions.filter(item => item.path === '/lane-a/child');
      const childLeaks = auditNow.leaks.filter(item => item.path === '/lane-a/child');
      if (!childAssertions.length || childAssertions.some(item => !item.passed) || childLeaks.length) {
        throw new Error('A 子标签请求 Header 校验失败');
      }
      return {
        childTabId,
        mainRuleId,
        scopedRuleCountDuring: scopedRulesOf(rulesDuring).length,
        scopedRuleCountAfter: scopedRulesOf(rulesAfter).length,
        childRuleResiduals: childResiduals,
        eventMethod: childEvent.method,
        cleanupError: childEvent.params?.cleanupError || null,
        otherProfileRulesUnchanged: true,
        tabsAfter: tabsAAfter.length,
        childRequestHeadersOwn: true,
      };
    });
    if (!childCloseCheck.ok) throw childCloseCheck.error;

    // 重复 open_tab/close 循环（两 Profile 并发），规则数不得叠加、不得残留。
    const cycleCheck = await runInvariant('dnr.repeated_apply_no_accumulation', async () => {
      let maxActive = 0;
      let completed = 0;
      let cycleResiduals = 0;
      const cycleDetails = [];
      for (let i = 1; i <= samples; i += 1) {
        const childResults = await Promise.all([ctxA, ctxB].map(async ctx => {
          const url = `${plan.origin}/lane-${ctx.def.letter}/cycle-${i}`;
          const opened = await ctx.bridge.request({ op: 'open_tab', task: ctx.taskId, url }, timeoutMs);
          const childTabId = opened?.tabId;
          if (!Number.isInteger(childTabId)) throw new Error(`${ctx.name} 第 ${i} 轮 open_tab 未返回 tabId`);
          await waitForRequest(`/lane-${ctx.def.letter}/cycle-${i}`);
          const duringRaw = await waitFor(`${ctx.name} 第 ${i} 轮规则数=2`, async () => {
            const rules = await getRulesAudited(ctx);
            return scopedRulesOf(rules).length === 2 && countRulesForTab(rules, childTabId) === 1 ? rules : null;
          }, timeoutMs, 100);
          const during = JSON.parse(JSON.stringify(duringRaw));
          const tracked = trackScopedIds(ctx, during);
          for (const rule of tracked.scoped) {
            if (!headersMapEqual(normalizedRuleHeaders(rule), ctx.laneHeaders)) {
              throw new Error(`${ctx.name} 第 ${i} 轮 scoped 规则 Header 不匹配`);
            }
          }
          maxActive = Math.max(maxActive, tracked.scoped.length);
          const eventPromise = ctx.bridge.waitForEvent(ctx.taskId, 'AAP.childTabClosed', params => params.tabId === childTabId, timeoutMs);
          await ctx.swEval(`chrome.tabs.remove(${childTabId}); true`);
          const event = await eventPromise;
          if (event.params?.cleanupError) throw new Error(`${ctx.name} 第 ${i} 轮清理事件错误：${event.params.cleanupError}`);
          const afterRaw = await waitFor(`${ctx.name} 第 ${i} 轮规则数回归 1`, async () => {
            const rules = await getRulesAudited(ctx);
            return scopedRulesOf(rules).length === 1 && countRulesForTab(rules, childTabId) === 0 ? rules : null;
          }, timeoutMs, 100);
          const after = JSON.parse(JSON.stringify(afterRaw));
          cycleResiduals += countRulesForTab(after, childTabId);
          completed += 1;
          return { profile: ctx.name, cycle: i, childTabId, activeDuring: scopedRulesOf(during).length, activeAfter: scopedRulesOf(after).length };
        }));
        cycleDetails.push(...childResults);
      }
      if (completed !== samples * 2) throw new Error(`循环完成数不足：${completed}`);
      dnrMetrics.cyclesCompleted = completed;
      dnrMetrics.childTabRuleResiduals += cycleResiduals;
      dnrMetrics.maxActiveScopedRules = Math.max(dnrMetrics.maxActiveScopedRules, maxActive);
      if (cycleResiduals !== 0) throw new Error(`循环后仍有 scoped 规则残留：${cycleResiduals}`);
      if (dnrMetrics.duplicateRuleIds !== 0) throw new Error(`检测到重复规则：${dnrMetrics.duplicateRuleIds}`);
      if (maxActive > 2) throw new Error(`scoped 规则数叠加：${maxActive}`);
      return {
        samples,
        requiredCycles: samples * 2,
        completedCycles: completed,
        maxActiveScopedRules: maxActive,
        duplicateRuleIds: dnrMetrics.duplicateRuleIds,
        residualRules: cycleResiduals,
        details: cycleDetails.slice(0, 8),
      };
    });
    if (!cycleCheck.ok) throw cycleCheck.error;

    // open_tab 失败路径（A 先、B 后，并检查另一 Profile 规则不变）。
    // 覆盖两类失败：非法/受限 URL 必须在建标签前被拒绝；语法可解析但导航失败的 URL 走 catch 回收。
    const failedOpenCheck = await runInvariant('dnr.failed_open_tab_cleans_rules', async () => {
      const invalidUrls = [
        'http://',
        'not a url',
        'chrome://settings/',
        'file:///C:/Windows/win.ini',
        'https://chrome.google.com/webstore/detail/aap-test',
      ];
      const evidence = {};
      let residual = 0;
      for (const [ctx, other] of [[ctxA, ctxB], [ctxB, ctxA]]) {
        const otherBefore = JSON.parse(JSON.stringify(await getRulesAudited(other)));
        const attempts = [];
        for (const url of invalidUrls) {
          const tabsBefore = await ctx.getTabs();
          const rulesBefore = await getRulesAudited(ctx);
          const scopedBeforeIds = ruleIdSet(scopedRulesOf(rulesBefore));
          const manualBefore = findManualRule(rulesBefore);
          const excludedBefore = [...(manualBefore?.condition?.excludedTabIds || [])].sort((a, b) => a - b);
          let rejected = false;
          let errorMessage = '';
          try {
            await ctx.bridge.request({ op: 'open_tab', task: ctx.taskId, url }, timeoutMs);
          } catch (error) {
            rejected = true;
            errorMessage = cleanError(error);
          }
          if (!rejected) throw new Error(`${ctx.name} 非法 URL 的 open_tab 未被拒绝：${url}`);
          await waitFor(`${ctx.name} 失败路径规则回收：${url}`, async () => {
            const rules = await getRulesAudited(ctx);
            return arraysEqual(ruleIdSet(scopedRulesOf(rules)), scopedBeforeIds) ? rules : null;
          }, timeoutMs, 100);
          const rulesAfter = await getRulesAudited(ctx);
          const scopedAfterIds = ruleIdSet(scopedRulesOf(rulesAfter));
          const extraRules = scopedAfterIds.filter(id => !scopedBeforeIds.includes(id)).length;
          const tabsAfter = await ctx.getTabs();
          const beforeIds = tabsBefore.map(tab => tab.id).sort((a, b) => a - b);
          const afterIds = tabsAfter.map(tab => tab.id).sort((a, b) => a - b);
          const extraTabs = afterIds.filter(id => !beforeIds.includes(id)).length;
          const excludedAfter = [...(findManualRule(rulesAfter)?.condition?.excludedTabIds || [])].sort((a, b) => a - b);
          if (!arraysEqual(beforeIds, afterIds)) throw new Error(`${ctx.name} 失败 open_tab 遗留了标签：${url}`);
          if (!arraysEqual(excludedBefore, excludedAfter)) throw new Error(`${ctx.name} 失败 open_tab 污染手动规则排除项：${url}`);
          residual += extraRules + extraTabs;
          attempts.push({
            url,
            rejected: true,
            error: errorMessage,
            extraRules,
            extraTabs,
            tabsRestored: afterIds.length === beforeIds.length,
            manualExclusionUnchanged: true,
          });
        }
        const otherAfter = await getRulesAudited(other);
        if (JSON.stringify(otherAfter) !== JSON.stringify(otherBefore)) throw new Error(`${ctx.name} 失败 open_tab 改变了另一 Profile 规则`);
        evidence[ctx.name] = {
          attempts,
          rejectedInvalidUrlCount: attempts.length,
          extraRules: attempts.reduce((sum, item) => sum + item.extraRules, 0),
          extraTabs: attempts.reduce((sum, item) => sum + item.extraTabs, 0),
          manualExclusionUnchanged: true,
          otherProfileRulesUnchanged: true,
        };
      }
      dnrMetrics.failedOpenRuleResiduals += residual;
      if (residual !== 0) throw new Error(`失败路径清理不彻底：residual=${residual}`);
      return { ...evidence, residual };
    });
    if (!failedOpenCheck.ok) throw failedOpenCheck.error;

    // 任务 A 正常停止：A scoped 规则归零，B 仍继续成功请求且规则不变。
    const taskCloseCheck = await runInvariant('dnr.task_close_clears_scoped_rules', async () => {
      const rulesABefore = await getRulesAudited(ctxA);
      const rulesBBefore = JSON.parse(JSON.stringify(await getRulesAudited(ctxB)));
      if (scopedRulesOf(rulesABefore).length !== 1) throw new Error('停止前 A scoped 规则数异常');
      await ctxA.closeTask(ctxA.taskId);
      const rulesAAfter = await waitFor('A 任务停止后 scoped 规则归零', async () => {
        const rules = await getRulesAudited(ctxA);
        return scopedRulesOf(rules).length === 0 ? rules : null;
      }, timeoutMs, 100);
      const manualA = findManualRule(rulesAAfter);
      if (!manualA || !headersMapEqual(normalizedRuleHeaders(manualA), ctxA.manualHeaders)) {
        throw new Error('A 任务停止后手动 Header 规则异常');
      }
      const tabsA = await ctxA.getTabs();
      if (tabsA.length !== 1 || tabsA[0].id !== ctxA.userTabId) throw new Error(`A 任务停止后残留任务标签：${tabsA.length}`);
      await waitFor('A 任务停止后账本清空', async () => {
        const storage = await ctxA.getStorage();
        const entries = Object.keys(storage?.[MANAGED_TABS_KEY]?.tabs || {});
        return entries.length === 0 ? true : null;
      }, timeoutMs, 100);
      const rulesBAfter = await getRulesAudited(ctxB);
      if (JSON.stringify(rulesBAfter) !== JSON.stringify(rulesBBefore)) throw new Error('停止 A 任务影响了 B 的 DNR 规则');
      if (scopedRulesOf(rulesBAfter).length !== 1) throw new Error('停止 A 任务后 B scoped 规则异常');
      // 实际点一次 staged open_tab 与 fetch，确认主任务继续可操作且 B 未被中断。
      const fetchPath = '/lane-b/after-a-stop';
      const status = await taskFetch(ctxB, `${plan.origin}${fetchPath}`);
      if (status !== 200) throw new Error(`B 在 A 停止后 fetch 失败：${status}`);
      await waitForRequest(fetchPath);
      const auditNow = auditRecordedRequests(fixture.requests, plan);
      const assertions = auditNow.assertions.filter(item => item.path === fetchPath);
      const leaks = auditNow.leaks.filter(item => item.path === fetchPath);
      if (!assertions.length || assertions.some(item => !item.passed) || leaks.length) {
        throw new Error('A 停止后 B 请求 Header 校验失败');
      }
      const aResidual = scopedRulesOf(rulesAAfter).length;
      dnrMetrics.scopedRulesAfterTaskClose += aResidual;
      return {
        aScopedRulesAfterStop: aResidual,
        aManualRulePreserved: true,
        aTabsRemaining: tabsA.length,
        aLedgerCleared: true,
        bScopedRulesStillActive: scopedRulesOf(rulesBAfter).length,
        bRulesUnchanged: true,
        bFetchAfterAStop: status,
        bHeaderAssertionsPassed: true,
      };
    });
    if (!taskCloseCheck.ok) throw taskCloseCheck.error;

    // 关闭/终止 Profile A（此时 A 上还有第二任务），B 继续完成 samples 次操作。
    const disconnectCheck = await runInvariant('web04.close_one_profile_other_continues', async () => {
      await ctxA.openTask(ctxA.secondTaskId);
      const rulesA2 = await waitFor('A 第二任务 scoped 规则', async () => {
        const rules = await getRulesAudited(ctxA);
        return scopedRulesOf(rules).length === 1 ? rules : null;
      }, timeoutMs, 100);
      trackScopedIds(ctxA, rulesA2);
      const rulesB0 = JSON.parse(JSON.stringify(await getRulesAudited(ctxB)));
      const killState = await ctxA.terminate({ graceful: false });
      const dirRemovedA = await ctxA.removeProfileDir();
      const residualA = await ctxA.measureResidualProcesses();
      if (residualA !== 0) throw new Error(`Profile A 终止后残留进程 ${residualA}`);
      if (!dirRemovedA) throw new Error('Profile A 临时目录未删除');
      await waitFor('Profile A 桥接断开', () => ctxA.bridge.connected ? null : true, timeoutMs, 100);
      const rulesBAfter = await getRulesAudited(ctxB);
      if (JSON.stringify(rulesBAfter) !== JSON.stringify(rulesB0)) throw new Error('终止 Profile A 改变了 B 的 DNR 规则');
      let successes = 0;
      const succeededPaths = [];
      for (let i = 1; i <= samples; i += 1) {
        const navPath = `/lane-b/after-disconnect-${i}`;
        const fetchPath = `/lane-b/after-disconnect-fetch-${i}`;
        await ctxB.command({ method: 'Page.navigate', params: { url: `${plan.origin}${navPath}` } });
        await waitTaskLoaded(ctxB, navPath);
        await waitForRequest(navPath);
        const status = await taskFetch(ctxB, `${plan.origin}${fetchPath}`);
        if (status !== 200) throw new Error(`断连后第 ${i} 次 fetch 失败：${status}`);
        await waitForRequest(fetchPath);
        successes += 1;
        succeededPaths.push(navPath, fetchPath);
      }
      postDisconnectSuccesses = { required: samples, observed: successes, failed: samples - successes };
      if (postDisconnectSuccesses.failed !== 0) throw new Error(`断连后成功数不足：${successes}/${samples}`);
      const auditNow = auditRecordedRequests(fixture.requests, plan);
      const newPaths = succeededPaths;
      const assertions = auditNow.assertions.filter(item => newPaths.includes(item.path));
      const leaks = auditNow.leaks.filter(item => newPaths.includes(item.path));
      if (assertions.some(item => !item.passed) || leaks.length) throw new Error('断连后 B 请求 Header 校验失败');
      if (scopedRulesOf(rulesBAfter).length !== 1) throw new Error('断连后 B scoped 规则数异常');
      return {
        samples,
        postDisconnectSuccesses: successes,
        postDisconnectFailures: samples - successes,
        activeTaskOnTerminatedProfile: ctxA.secondTaskId,
        profileATerminated: killState.terminated,
        profileAForced: killState.forced,
        profileAExited: killState.exited,
        profileADirRemoved: dirRemovedA,
        profileAResidualProcesses: residualA,
        profileATabsScopedBeforeKill: scopedRulesOf(rulesA2).length,
        profileBRulesUnchanged: true,
        profileBStillScopedRules: scopedRulesOf(rulesBAfter).length,
        profileBRequestHeadersOwn: true,
      };
    });
    if (!disconnectCheck.ok) throw disconnectCheck.error;

    // B 任务正常停止（最终 scoped 规则归零，手动 Header 恢复作用于用户标签）。
    const finalCloseCheck = await runInvariant('dnr.final_close_clears_scoped_rules', async () => {
      await ctxB.closeTask(ctxB.taskId);
      const rulesAfter = await waitFor('B 最终任务停止后 scoped 规则归零', async () => {
        const rules = await getRulesAudited(ctxB);
        return scopedRulesOf(rules).length === 0 ? rules : null;
      }, timeoutMs, 100);
      const manualB = findManualRule(rulesAfter);
      if (!manualB || !headersMapEqual(normalizedRuleHeaders(manualB), ctxB.manualHeaders)) {
        throw new Error('B 任务停止后手动 Header 规则异常');
      }
      const excluded = manualB.condition?.excludedTabIds || [];
      if (excluded.includes(ctxB.userTabId)) throw new Error('B 手动规则仍排除用户标签');
      const tabsB = await ctxB.getTabs();
      if (tabsB.length !== 1 || tabsB[0].id !== ctxB.userTabId) throw new Error(`B 任务停止后残留任务标签：${tabsB.length}`);
      await waitFor('B 任务停止后账本清空', async () => {
        const storage = await ctxB.getStorage();
        return Object.keys(storage?.[MANAGED_TABS_KEY]?.tabs || {}).length === 0 ? true : null;
      }, timeoutMs, 100);
      await navigateUserPage(ctxB, '/user/b/final');
      const stateB = await userPageState(ctxB);
      if (!stateB.cookie.includes('aap_profile_cookie=cookie-b') || stateB.storage !== ctxB.storageValue) {
        throw new Error('B 最终用户页状态异常');
      }
      const finalReq = fixture.requests.filter(item => item.path === '/user/b/final').at(-1);
      if (!String(finalReq?.headers?.['x-manual-profile'] || '').includes('manual-b')) {
        throw new Error('B 任务停止后用户标签未恢复手动 Header');
      }
      const scopedResidual = scopedRulesOf(rulesAfter).length;
      dnrMetrics.scopedRulesAfterFinalClose += scopedResidual;
      dnrMetrics.scopedRulesAfterTaskClose += 0;
      return {
        bScopedRulesAfterStop: scopedResidual,
        bManualRulePreserved: true,
        bManualAppliesToUserTab: true,
        bUserTabStillOwnsStorage: true,
        bLedgerCleared: true,
        scopedRulesTotalRemaining: scopedResidual,
      };
    });
    if (!finalCloseCheck.ok) throw finalCloseCheck.error;

    // DNR 跨 Profile 残留汇总（所有快照）。
    const dnrResidueCheck = await runInvariant('dnr.no_cross_profile_rule_residue', async () => {
      if (dnrMetrics.snapshots === 0) throw new Error('未采集到 DNR 快照');
      if (dnrMetrics.crossProfileResidues !== 0) throw new Error(`DNR 跨 Profile 残留：${dnrMetrics.crossProfileResidues}`);
      return {
        snapshots: dnrMetrics.snapshots,
        rulesChecked: dnrMetrics.rulesChecked,
        crossProfileResidues: dnrMetrics.crossProfileResidues,
        duplicateRuleIds: dnrMetrics.duplicateRuleIds,
        maxActiveScopedRules: dnrMetrics.maxActiveScopedRules,
      };
    });
    if (!dnrResidueCheck.ok) throw dnrResidueCheck.error;

    // 最终请求审计（含所有必需路径、跨线泄漏、Cookie 隔离、回环 Host）。
    const requiredPaths = [
      '/user/a/landing', '/user/a/after', '/user/a/final',
      '/user/b/landing', '/user/b/after', '/user/b/final',
      '/lane-a/main', '/lane-b/main', '/lane-a/fetch', '/lane-b/fetch',
      '/outside/a', '/outside/b', '/lane-a/child',
      '/lane-b/after-a-stop',
      ...Array.from({ length: samples }, (_, i) => [`/lane-a/cycle-${i + 1}`, `/lane-b/cycle-${i + 1}`]).flat(),
      ...Array.from({ length: samples }, (_, i) => [`/lane-b/after-disconnect-${i + 1}`, `/lane-b/after-disconnect-fetch-${i + 1}`]).flat(),
    ];
    finalAudit = auditRecordedRequests(fixture.requests, plan, { requiredPaths });
    const headerLeaks = finalAudit.leaks.filter(item => item.bucket === 'header');
    const cookieLeaks = finalAudit.leaks.filter(item => item.bucket === 'cookie');
    const headerAssertions = finalAudit.assertions.filter(item => item.kind !== 'user_cookie');
    const cookieAssertions = finalAudit.assertions.filter(item => item.kind === 'user_cookie');
    const headerFailed = headerAssertions.filter(item => !item.passed);
    const cookieFailed = cookieAssertions.filter(item => !item.passed);

    const cookieRequestCheck = await runInvariant('web04.cookie_isolation_requests', async () => {
      if (cookieAssertions.length === 0) throw new Error('未采集到用户页 Cookie 请求断言');
      if (cookieFailed.length) throw new Error(`Cookie 请求断言失败：${JSON.stringify(cookieFailed.slice(0, 3))}`);
      if (cookieLeaks.length) throw new Error(`Cookie 跨 Profile 泄漏：${cookieLeaks.length}`);
      return {
        cookieAssertionsTotal: cookieAssertions.length,
        cookieAssertionsPassed: cookieAssertions.length - cookieFailed.length,
        cookieCrossLeaks: cookieLeaks.length,
        checkedPaths: [...new Set(cookieAssertions.map(item => item.path))].sort(),
      };
    });

    const crossLineCheck = await runInvariant('web05.no_cross_line_leaks', async () => {
      if (finalAudit.assertions.length === 0) throw new Error('未采集到请求头断言');
      if (headerFailed.length) throw new Error(`请求头断言失败：${JSON.stringify(headerFailed.slice(0, 3))}`);
      if (headerLeaks.length) throw new Error(`请求头跨 Profile 泄漏：${headerLeaks.length}`);
      if (finalAudit.missingRequiredPaths.length) throw new Error(`缺少必需请求路径：${finalAudit.missingRequiredPaths.join(', ')}`);
      if (finalAudit.unexpectedPaths.length) throw new Error(`出现未登记路径：${JSON.stringify(finalAudit.unexpectedPaths.slice(0, 3))}`);
      if (finalAudit.hostViolations !== 0) throw new Error(`非回环 Host 请求：${finalAudit.hostViolations}`);
      const count = pathname => fixture.requests.filter(item => item.path === pathname).length;
      const counts = {
        laneA: fixture.requests.filter(item => item.path.startsWith('/lane-a/')).length,
        laneB: fixture.requests.filter(item => item.path.startsWith('/lane-b/')).length,
        manualA: fixture.requests.filter(item => item.path.startsWith('/user/a/')).length,
        manualB: fixture.requests.filter(item => item.path.startsWith('/user/b/')).length,
        outsideA: count('/outside/a'),
        outsideB: count('/outside/b'),
      };
      for (const [key, value] of Object.entries(counts)) {
        if (value < 1) throw new Error(`缺少 ${key} 请求样本`);
      }
      return {
        requestsObserved: fixture.requests.length,
        assertionsTotal: finalAudit.assertions.length,
        assertionsPassed: finalAudit.assertions.filter(item => item.passed).length,
        assertionsFailed: finalAudit.assertions.filter(item => !item.passed).length,
        headerAssertionsTotal: headerAssertions.length,
        headerAssertionsFailed: headerFailed.length,
        crossLineLeaks: finalAudit.leaks.length,
        headerCrossLeaks: headerLeaks.length,
        cookieCrossLeaks: cookieLeaks.length,
        missingRequiredPaths: finalAudit.missingRequiredPaths,
        unexpectedPaths: finalAudit.unexpectedPaths,
        ignoredFaviconCount: finalAudit.ignoredFaviconCount,
        pathSampleCounts: counts,
        hostViolations: finalAudit.hostViolations,
      };
    });

    const loopbackCheck = await runInvariant('cleanup.network_loopback_only', async () => {
      if (!finalAudit) throw new Error('缺少最终请求审计');
      if (finalAudit.hostViolations !== 0) throw new Error(`非回环 Host 数量：${finalAudit.hostViolations}`);
      const nonLoopback = fixture.requests.filter(item => !String(item.host).startsWith(`127.0.0.1:${fixture.port}`));
      if (nonLoopback.length) throw new Error(`fixture 收到非 127.0.0.1 Host 请求：${nonLoopback.length}`);
      if (fixture.host !== '127.0.0.1' || bridgeServer.host !== '127.0.0.1') throw new Error('服务未绑定 127.0.0.1');
      const expectedFlagsPresent = CHROME_ISOLATION_FLAGS.every(flag => profiles.every(ctx => ctx.buildChromeArgs().includes(flag)));
      if (!expectedFlagsPresent) throw new Error('Chrome 隔离参数未完整应用');
      networkEvidence = {
        fixtureListenHost: fixture.host,
        bridgeListenHost: bridgeServer.host,
        requestsObserved: fixture.requests.length,
        nonLoopbackHosts: nonLoopback.length,
        hostViolations: finalAudit.hostViolations,
        chromeIsolationFlags: [...CHROME_ISOLATION_FLAGS],
        dnsResolverRuleApplied: true,
      };
      return networkEvidence;
    });
    if (!crossLineCheck.ok || !cookieRequestCheck.ok || !loopbackCheck.ok) {
      throw new Error('最终请求审计未通过');
    }
  } catch (error) {
    fatalError = error;
  } finally {
    // 清理所有运行时资源；幂等、尝试全部清理项。
    for (const ctx of profiles) {
      try {
        if (!ctx.terminated) await ctx.terminate({ graceful: true });
        if (!ctx.dirRemoved) await ctx.removeProfileDir();
        await ctx.measureResidualProcesses();
        ctx.cleanupState.dirRemoved = ctx.dirRemoved;
        ctx.cleanupState.residualProcesses = ctx.residualProcesses;
      } catch (error) {
        ctx.cleanupState.cleanupError = cleanError(error);
        if (ctx.residualProcesses === null) {
          try { ctx.residualProcesses = await ctx.measureResidualProcesses(); } catch { ctx.residualProcesses = 0; }
        }
      }
    }
    for (const bridge of bridgeServer.bridges.values()) bridge.drop();
    try { await fixture.close(); } catch {}
    try { await bridgeServer.close(); } catch {}
    if (tempRoot) {
      try { await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
    }
    const tempRootRemoved = tempRoot ? !(await stat(tempRoot).then(() => true).catch(() => false)) : true;
    const cleanupProfiles = profiles.map(ctx => ({
      name: ctx.name,
      exited: ctx.exited === true,
      terminated: ctx.cleanupState.terminated === true,
      forced: ctx.forced === true,
      dirRemoved: ctx.dirRemoved === true,
      residualProcesses: Number(ctx.residualProcesses ?? 0),
      workerPatchReplacements: ctx.patchReplacements,
      ...(ctx.cleanupState.cleanupError ? { error: ctx.cleanupState.cleanupError } : {}),
    }));
    const residualChromeProcesses = cleanupProfiles.reduce((sum, item) => sum + item.residualProcesses, 0);
    const bridgesDisconnected = [...bridgeServer.bridges.values()].every(bridge => !bridge.connected);
    cleanupEvidence = {
      profiles: cleanupProfiles,
      fixtureServerClosed: fixture.closed === true,
      bridgeServerClosed: bridgeServer.closed === true,
      bridgesDisconnected,
      tempRootRemoved,
      residualChromeProcesses,
    };

    const dirsCheck = await runInvariant('cleanup.temp_and_profile_dirs_removed', async () => {
      if (!tempRootRemoved) throw new Error('临时根目录未删除');
      for (const item of cleanupProfiles) {
        if (!item.dirRemoved) throw new Error(`${item.name} 临时目录未删除`);
      }
      return { tempRootRemoved, profiles: cleanupProfiles.map(item => ({ name: item.name, dirRemoved: item.dirRemoved })) };
    });
    void dirsCheck;
    const procCheck = await runInvariant('cleanup.no_residual_chrome_processes', async () => {
      if (residualChromeProcesses !== 0) throw new Error(`残留 Chrome 进程：${residualChromeProcesses}`);
      if (cleanupProfiles.some(item => !item.exited || !item.terminated)) throw new Error('Chrome 进程未全部退出/终止');
      return { residualChromeProcesses, profiles: cleanupProfiles.map(item => ({ name: item.name, exited: item.exited, terminated: item.terminated, forced: item.forced, residualProcesses: item.residualProcesses })) };
    });
    void procCheck;
    const serverCheck = await runInvariant('cleanup.servers_and_bridges_closed', async () => {
      if (!cleanupEvidence.fixtureServerClosed) throw new Error('fixture 服务未关闭');
      if (!cleanupEvidence.bridgeServerClosed) throw new Error('桥接服务未关闭');
      if (!cleanupEvidence.bridgesDisconnected) throw new Error('桥接连接未断开');
      return { fixtureServerClosed: true, bridgeServerClosed: true, bridgesDisconnected: true };
    });
    void serverCheck;
    if (profiles.length > 0 && !invariantById.has('web04.extension_loaded_both')) {
      recordInvariant('web04.extension_loaded_both', false, { error: 'NOT_EXECUTED: 未进入启动阶段' });
    }
  }

  // 确保每个 catalog invariant 都有记录；缺失按 fail-closed 标为 NOT_EXECUTED。
  for (const meta of INVARIANT_CATALOG) {
    if (!invariantById.has(meta.id)) {
      recordInvariant(meta.id, false, { error: 'NOT_EXECUTED: 依赖前序阶段未完成' });
    }
  }
  invariants.sort((a, b) => INVARIANT_CATALOG.findIndex(item => item.id === a.id) - INVARIANT_CATALOG.findIndex(item => item.id === b.id));

  const cases = buildCasesFromInvariants(invariants);
  const casesPassed = cases.filter(item => item.passed).length;
  const invariantsPassed = invariants.filter(item => item.passed).length;
  const failed = invariants.filter(item => !item.passed).map(item => item.id);
  const passed = failed.length === 0 && cases.every(item => item.passed);

  const audit = finalAudit || {
    assertions: [],
    leaks: [],
    missingRequiredPaths: [],
    unexpectedPaths: [],
    hostViolations: 0,
    ignoredFaviconCount: 0,
  };
  const headerLeaks = audit.leaks.filter(item => item.bucket === 'header');
  const cookieLeaks = audit.leaks.filter(item => item.bucket === 'cookie');
  const headerAssertions = audit.assertions.filter(item => item.kind !== 'user_cookie');
  const headerFailedCount = headerAssertions.filter(item => !item.passed).length;

  const cleanup = cleanupEvidence || {
    profiles: [],
    fixtureServerClosed: false,
    bridgeServerClosed: false,
    bridgesDisconnected: false,
    tempRootRemoved: false,
    residualChromeProcesses: 0,
  };
  // 没有 profiles（早期失败）时补齐两个占位记录，保持摘要结构可审计。
  if (cleanup.profiles.length !== 2) {
    const existing = new Set(cleanup.profiles.map(item => item.name));
    for (const name of Object.keys(PROFILE_INPUTS)) {
      if (!existing.has(name)) {
        cleanup.profiles.push({ name, exited: false, terminated: false, forced: false, dirRemoved: false, residualProcesses: 0 });
      }
    }
  }
  const durationMs = round1(performance.now() - started);
  const dnrResiduals = dnrMetrics.scopedRulesAfterFinalClose + dnrMetrics.childTabRuleResiduals
    + dnrMetrics.failedOpenRuleResiduals + dnrMetrics.crossProfileResidues;

  const summary = {
    schema: SCHEMA,
    version: VERSION,
    ok: passed,
    passed,
    startedAt,
    durationMs,
    ...(fatalError ? { error: { code: fatalError.code || 'E2E_FAILED', message: cleanError(fatalError) } } : {}),
    commit: gitMetadata(),
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      chromeProduct: profiles[0]?.browserProduct || null,
      chromeRevision: profiles[0]?.browserRevision || null,
      chromeExecutableName: path.basename(chromePath),
      profiles: profiles.map(ctx => ({
        name: ctx.name,
        browserProduct: ctx.browserProduct,
        browserRevision: ctx.browserRevision,
        extensionId: ctx.expectedExtensionId,
        extensionVersion: expectedExtensionVersion,
        bridgeMode: 'isolated-temp-copy-loopback-websocket-shim',
        workerOriginalSha256: ctx.workerOriginalSha256,
        workerPatchedSha256: ctx.workerPatchedSha256,
        patchReplacements: ctx.patchReplacements,
        hello: ctx.hello,
      })),
    },
    config: {
      samples,
      timeoutMs,
      extensionId: expectedExtensionId,
      extensionVersion: expectedExtensionVersion,
      extensionManifestVersion: String(manifest.version),
      extensionSourceSha256: sha256Hex(originalWorkerSource),
      bridgeProtocol: 'loopback-websocket-json-frames (connectNative boundary substituted in temp copy only)',
      manualRuleId: MANUAL_RULE_ID,
      scopedRuleIdStart: SCOPED_RULE_START,
      chromeFlags: CHROME_ISOLATION_FLAGS,
    },
    cases,
    invariants,
    failed,
    summary: {
      casesTotal: cases.length,
      casesPassed,
      casesFailed: cases.length - casesPassed,
      invariantsTotal: invariants.length,
      invariantsPassed,
      invariantsFailed: invariants.length - invariantsPassed,
      samplesConfigured: samples,
      requestsObserved: fixture.requests.length,
      headerAssertionsTotal: headerAssertions.length,
      headerAssertionsPassed: headerAssertions.length - headerFailedCount,
      headerAssertionsFailed: headerFailedCount,
      crossLineLeaks: audit.leaks.length,
      headerCrossLeaks: headerLeaks.length,
      cookieCrossLeaks: cookieLeaks.length,
      dnrScopedRulesAfterFinalClose: dnrMetrics.scopedRulesAfterFinalClose,
      dnrChildTabRuleResiduals: dnrMetrics.childTabRuleResiduals,
      dnrFailedOpenRuleResiduals: dnrMetrics.failedOpenRuleResiduals,
      dnrCrossProfileResidues: dnrMetrics.crossProfileResidues,
      dnrDuplicateRuleIds: dnrMetrics.duplicateRuleIds,
      dnrMaxActiveScopedRules: dnrMetrics.maxActiveScopedRules,
      dnrResiduals,
      dnrScopedRulesAfterTaskClose: dnrMetrics.scopedRulesAfterTaskClose,
      postDisconnectSuccesses: { ...postDisconnectSuccesses },
      childCycles: { required: dnrMetrics.cyclesRequired, completed: dnrMetrics.cyclesCompleted },
      cookieStorageIsolated: invariantById.get('web04.cookie_storage_isolated')?.passed === true,
      sessionTabLedgerIsolated: invariantById.get('web04.session_tab_ledger_isolated')?.passed === true,
      residualChromeProcesses: cleanup.residualChromeProcesses,
      tempDirsRemoved: cleanup.tempRootRemoved && cleanup.profiles.every(item => item.dirRemoved),
      durationMs,
    },
    cleanup,
    ...(networkEvidence ? { network: networkEvidence } : {}),
  };
  try {
    validateSummary(summary);
  } catch (error) {
    const failure = {
      schema: SCHEMA,
      version: VERSION,
      ok: false,
      passed: false,
      startedAt,
      durationMs: round1(performance.now() - started),
      error: { code: error.code || 'SUMMARY_INVALID', message: cleanError(error) },
      cases: [],
      invariants: [],
      failed: ['summary.invalid'],
      summary: summary.summary,
      cleanup: summary.cleanup,
    };
    throw new E2EValidationError(failure.error.code, failure.error.message);
  }
  return summary;
}

/* ---------------------------------------------------------------------------
 * CLI 入口
 * ------------------------------------------------------------------------- */

function usage() {
  return [
    '用法：node scripts/okr-profile-isolation-e2e.mjs [选项]',
    '',
    '选项：',
    `  --out <json路径>        同时把结构化 JSON 摘要写入文件（仓库外保存证据）`,
    '  --json                  stdout 始终输出单个 JSON 摘要（显式声明，兼容既有脚本）',
    `  --samples <n>          子标签循环与断连后成功次数样本数（1..${MAX_SAMPLES}，默认 ${DEFAULT_SAMPLES}）`,
    `  --timeout-ms <ms>      单步等待超时（${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}，默认 ${DEFAULT_TIMEOUT_MS}）`,
    '  --chrome <路径>        Chrome 可执行文件路径（默认 CHROME_PATH 或常见安装位置）',
    '  --help                 显示本帮助',
    '',
    '退出码：0 全部通过；1 运行/断言/清理失败或缺少 Chrome；2 参数错误。',
  ].join('\n');
}

async function writeOut(outPath, payload) {
  if (!outPath) return;
  const resolved = path.resolve(outPath);
  const dir = path.dirname(resolved);
  await mkdir(dir, { recursive: true });
  await writeFile(resolved, JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.code || 'INVALID_ARGS'}: ${error.message}\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(usage() + '\n');
    process.exitCode = 0;
    return;
  }
  try {
    const summary = await runE2E(options);
    await writeOut(options.out, summary);
    process.stdout.write(JSON.stringify(summary, null, options.json ? 0 : 2) + '\n');
    process.exitCode = summary.passed ? 0 : 1;
  } catch (error) {
    const code = error?.code || 'E2E_FAILED';
    const failure = {
      schema: SCHEMA,
      version: VERSION,
      ok: false,
      passed: false,
      error: { code, message: cleanError(error) },
    };
    if (code !== 'CHROME_NOT_FOUND' || options.out) {
      try {
        await writeOut(options.out, failure);
      } catch {}
    }
    process.stderr.write(JSON.stringify(failure) + '\n');
    process.stdout.write(JSON.stringify(failure) + '\n');
    process.exitCode = code === 'INVALID_ARGS' ? 2 : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
