#!/usr/bin/env node
/**
 * L9 — KR1.6c 多泳道联动原位复验 E2E（隔离 headless Chrome + 回环 fixture）。
 *
 * 仅使用 node:* 与仓库内零第三方依赖模块；不加载真实扩展、用户 Profile、
 * 真实账号、外网或真机。缺浏览器/监听失败/断言失败/残留清理失败均 fail-closed。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync as fsExistsSync, statSync as fsStatSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import {
  CdpClient,
  buildChromeArgs,
  classifyNetworkUrl,
  cleanupResources,
  delay,
  waitForDebugEndpoint,
} from './okr-panel-perf-baseline.mjs';
import {
  ANNOTATE_CONTAINER_ID,
  SEVERITY_STYLES,
  renderAnnotationsInPage,
} from '../mcp/browser_task/annotate.mjs';
import { reviewAudit } from '../mcp/browser_task/review-audit.mjs';
import { isolatedPhone } from '../mcp/browser_task/mobile-device.mjs';

export const SCHEMA = 'aap.okr.multilane-recheck-e2e.v1';
export const VERSION = 1;
export const MIN_SAMPLES = 1;
export const MAX_SAMPLES = 3;
export const DEFAULT_SAMPLES = 1;
export const MIN_TIMEOUT_MS = 3000;
export const MAX_TIMEOUT_MS = 120000;
export const DEFAULT_TIMEOUT_MS = 30000;
export const DEFAULT_TIMEOUT_DELAY_MS = 1500;
export const PAGE_API_TIMEOUT_MS = 350;

export const INVARIANT_CATALOG = [
  { id: 'hub.fixture_ready_both_profiles', caseId: 'HUB-01', title: '双临时 Profile 加载回环多泳道 fixture' },
  { id: 'hub.overlay_visible_through_click', caseId: 'HUB-01', title: '标注层与面板同时显示时点击不被拦截' },
  { id: 'hub.lane_switch_routes_headers', caseId: 'HUB-01', title: '跨泳道切换与点击路由携带正确 lane 头' },
  { id: 'hub.overlay_target_hidden_restored', caseId: 'HUB-01', title: '目标泳道隐藏时标注隐藏、恢复后重新对齐' },
  { id: 'geo.scroll_overlay_aligned', caseId: 'GEO-01', title: '滚动后标注几何跟随且面板状态不变' },
  { id: 'geo.resize_overlay_aligned', caseId: 'GEO-01', title: '桌面/移动窗口尺寸变化后标注与状态一致' },
  { id: 'geo.zoom_overlay_aligned', caseId: 'GEO-01', title: '页面缩放后标注几何与标签视口约束一致' },
  { id: 'geo.mobile_rotation_preserves_state_and_overlay', caseId: 'GEO-01', title: '移动旋转后面板状态保持且标注重新对齐' },
  { id: 'conc.two_profiles_loopback_and_timeout', caseId: 'CONC-01', title: '双 Profile 并发：回环后端成功与接口超时模拟' },
  { id: 'conc.timeout_error_visible_and_retry_recovers', caseId: 'CONC-01', title: '超时错误可见且重试后恢复' },
  { id: 'conc.concurrent_lane_events_no_crosstalk', caseId: 'CONC-01', title: '双客户端并发跨泳道事件不串台' },
  { id: 'conc.no_account_or_lane_leaks', caseId: 'CONC-01', title: '请求头/体/Cookie/存储审计零跨账号与跨泳道泄漏' },
  { id: 'recon.disconnect_isolated_to_client', caseId: 'RECON-01', title: '断连仅影响目标客户端，另一泳道继续工作' },
  { id: 'recon.reconnect_recovers_missing_and_queued', caseId: 'RECON-01', title: '重连补齐遗漏事件并重放排队事件' },
  { id: 'recon.reconnect_works_for_both_lanes', caseId: 'RECON-01', title: '双泳道客户端均可独立断连重连恢复' },
  { id: 'recon.reconnect_idempotent_no_duplicates', caseId: 'RECON-01', title: '重复重连保持事件幂等无重复' },
  { id: 'recheck.issue_detected_mobile', caseId: 'RECHECK-01', title: '移动模拟下程序化发现小触控目标问题' },
  { id: 'recheck.verify_open_before_fix', caseId: 'RECHECK-01', title: '修复前同状态复验保持 open' },
  { id: 'recheck.incomparable_context_not_resolved', caseId: 'RECHECK-01', title: '环境变化时复验不误判为已修复' },
  { id: 'recheck.verify_resolved_same_state_after_fix', caseId: 'RECHECK-01', title: '原位修复后同状态复验 resolved' },
  { id: 'cleanup.profiles_removed', caseId: 'CLEAN-01', title: '临时 Profile 目录已删除' },
  { id: 'cleanup.no_residual_processes', caseId: 'CLEAN-01', title: '无残留 Chrome/Edge 进程' },
  { id: 'cleanup.server_closed', caseId: 'CLEAN-01', title: '回环 fixture 服务已关闭且无清理错误' },
  { id: 'cleanup.network_loopback_only', caseId: 'CLEAN-01', title: '网络审计仅回环且请求头/体/主机零越域' },
  { id: 'cleanup.zero_browser_errors', caseId: 'CLEAN-01', title: '浏览器无脚本/控制台/非预期失败请求' },
];

export const CASE_CATALOG = [
  { id: 'HUB-01', title: '多泳道面板、overlay 点击路由与跨泳道切换' },
  { id: 'GEO-01', title: '滚动/缩放/窗口尺寸/旋转后的标注几何与状态一致' },
  { id: 'CONC-01', title: '双临时 Profile 并发（回环成功 + 超时模拟）零串台' },
  { id: 'RECON-01', title: '断连重连状态恢复（隔离/补齐/幂等）' },
  { id: 'RECHECK-01', title: '标注→修复→同状态原位复验' },
  { id: 'CLEAN-01', title: '清理与仅回环网络边界' },
];

export const LIMITATIONS = [
  '隔离 headless Chrome（--headless=new --disable-extensions --user-data-dir=<temp>）+ 回环 127.0.0.1 fixture；未加载真实 Chrome 扩展 service worker、未使用真实用户浏览器会话/账号、未访问外网、未连接真机移动设备、未调用真实模型。',
  '多泳道面板、标注层与引导层由真实仓库 DOM 函数（renderAnnotationsInPage / reviewAudit）注入回环 fixture 页面模拟；真实扩展 service worker 与真实后端未验证。',
  '接口超时由回环服务端延迟 1500ms + 页面 fetch AbortController 350ms 模拟；移动视口/触摸由 CDP Emulation 模拟（Android Pixel UA + touch + DPR2），不是真机。',
  '断连重连由回环 SSE 流（fetch stream）主动关闭 + 页面队列/游标重放模拟；不是真实扩展 worker-reconnect/service worker 重连。',
  '不运行 H1（item 117）与全量测试；仅运行 L9 定向脚本/回归与静态门禁。',
];

const REQUIRED_CHROME_FLAGS = [
  '--headless=new',
  '--disable-extensions',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
  '--remote-debugging-port=0',
];

export class E2EValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'E2EValidationError';
    this.code = code;
  }
}

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function cleanError(error) {
  const message = String(error?.message || error || '未知错误');
  return message.length > 2000 ? `${message.slice(0, 2000)}…` : message;
}

function compactEvidence(value) {
  if (value == null) return value;
  const text = JSON.stringify(value);
  if (text.length <= 12000) return value;
  return { truncated: true, preview: text.slice(0, 11000) };
}

/* ---------------------------------------------------------------------------
 * CLI 参数与浏览器解析
 * ------------------------------------------------------------------------- */

function usage() {
  return [
    '用法：node scripts/okr-multilane-recheck-e2e.mjs [选项]',
    '',
    '选项：',
    '  --out <json路径>        把结构化 JSON 摘要写入文件（仓库外保存证据）',
    '  --json                  stdout 输出紧凑单行 JSON',
    `  --samples <n>           完整隔离样本轮数（${MIN_SAMPLES}..${MAX_SAMPLES}，默认 ${DEFAULT_SAMPLES}）`,
    `  --timeout-ms <ms>       单步等待超时（${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}，默认 ${DEFAULT_TIMEOUT_MS}）`,
    '  --port <port>           回环 fixture 服务固定端口（0 表示随机，默认 0）',
    '  --browser <路径>        浏览器可执行文件（默认 CHROME_PATH 或系统 Chrome/Edge）',
    '  --chrome <路径>         --browser 的别名',
    '  --help                  显示本帮助',
    '',
    '退出码：0 全部通过；1 运行/断言/清理失败、监听失败或缺少浏览器；2 参数错误。',
  ].join('\n');
}

function parseIntegerFlag(name, raw, min, max) {
  if (!/^\d+$/.test(String(raw ?? ''))) throw new E2EValidationError('INVALID_ARGS', `${name} 需要整数，收到: ${raw}`);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new E2EValidationError('INVALID_ARGS', `${name} 必须在 ${min}..${max} 之间，收到: ${raw}`);
  }
  return value;
}

export function parseArgs(argv = []) {
  const options = {
    help: false,
    out: null,
    json: false,
    browser: null,
    samples: DEFAULT_SAMPLES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    port: 0,
  };
  let browserFlagSeen = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    const readValue = flag => {
      if (i + 1 >= argv.length) throw new E2EValidationError('INVALID_ARGS', `${flag} 缺少参数值`);
      const value = String(argv[++i]);
      if (!value || value.startsWith('--')) throw new E2EValidationError('INVALID_ARGS', `${flag} 缺少参数值`);
      return value;
    };
    if (arg === '--help') {
      options.help = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--out') {
      const value = readValue('--out');
      if (!value.trim()) throw new E2EValidationError('INVALID_ARGS', '--out 不能为空');
      options.out = value;
    } else if (arg.startsWith('--out=')) {
      const value = arg.slice('--out='.length);
      if (!value.trim()) throw new E2EValidationError('INVALID_ARGS', '--out 不能为空');
      options.out = value;
    } else if (arg === '--browser' || arg === '--chrome') {
      const value = readValue(arg);
      if (browserFlagSeen && browserFlagSeen !== arg) {
        throw new E2EValidationError('INVALID_ARGS', '--browser 与 --chrome 不能同时指定');
      }
      browserFlagSeen = arg;
      options.browser = value;
    } else if (arg.startsWith('--browser=')) {
      const value = arg.slice('--browser='.length);
      if (!value.trim()) throw new E2EValidationError('INVALID_ARGS', '--browser 不能为空');
      if (browserFlagSeen && browserFlagSeen !== '--browser') throw new E2EValidationError('INVALID_ARGS', '--browser 与 --chrome 不能同时指定');
      browserFlagSeen = '--browser';
      options.browser = value;
    } else if (arg.startsWith('--chrome=')) {
      const value = arg.slice('--chrome='.length);
      if (!value.trim()) throw new E2EValidationError('INVALID_ARGS', '--chrome 不能为空');
      if (browserFlagSeen && browserFlagSeen !== '--chrome') throw new E2EValidationError('INVALID_ARGS', '--browser 与 --chrome 不能同时指定');
      browserFlagSeen = '--chrome';
      options.browser = value;
    } else if (arg === '--samples') {
      options.samples = parseIntegerFlag('--samples', readValue('--samples'), MIN_SAMPLES, MAX_SAMPLES);
    } else if (arg.startsWith('--samples=')) {
      options.samples = parseIntegerFlag('--samples', arg.slice('--samples='.length), MIN_SAMPLES, MAX_SAMPLES);
    } else if (arg === '--timeout-ms') {
      options.timeoutMs = parseIntegerFlag('--timeout-ms', readValue('--timeout-ms'), MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    } else if (arg.startsWith('--timeout-ms=')) {
      options.timeoutMs = parseIntegerFlag('--timeout-ms', arg.slice('--timeout-ms='.length), MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    } else if (arg === '--port') {
      options.port = parseIntegerFlag('--port', readValue('--port'), 0, 65535);
    } else if (arg.startsWith('--port=')) {
      options.port = parseIntegerFlag('--port', arg.slice('--port='.length), 0, 65535);
    } else {
      throw new E2EValidationError('INVALID_ARGS', `未知参数: ${arg}`);
    }
  }
  return options;
}

function defaultExists(candidate) {
  try {
    return fsExistsSync(candidate) && fsStatSync(candidate).isFile();
  } catch {
    return false;
  }
}

function browserCandidates({ platform, env }) {
  const join = (...parts) => parts.join('/').replace(/\/{2,}/g, '/');
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles || 'C:/Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] || 'C:/Program Files (x86)';
    const localAppData = env.LOCALAPPDATA || 'C:/Users/Default/AppData/Local';
    return [
      join(programFiles, 'Google/Chrome/Application/chrome.exe'),
      join(programFilesX86, 'Google/Chrome/Application/chrome.exe'),
      join(localAppData, 'Google/Chrome/Application/chrome.exe'),
      join(programFilesX86, 'Microsoft/Edge/Application/msedge.exe'),
      join(programFiles, 'Microsoft/Edge/Application/msedge.exe'),
    ];
  }
  if (platform === 'darwin') {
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

export function resolveChromePath({
  explicit = null,
  envPath = null,
  platform = process.platform,
  env = process.env,
  exists = defaultExists,
} = {}) {
  if (explicit) {
    if (exists(explicit)) return explicit;
    const resolved = path.resolve(explicit);
    if (exists(resolved)) return resolved;
    const pathDirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
    const suffixes = platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
    for (const dir of pathDirs) {
      for (const suffix of suffixes) {
        const candidate = path.join(dir, explicit + suffix);
        if (exists(candidate)) return candidate;
      }
    }
    throw new E2EValidationError('CHROME_NOT_FOUND', `找不到 --browser 指定的浏览器可执行文件: ${explicit}`);
  }
  if (envPath) {
    if (exists(envPath)) return envPath;
    throw new E2EValidationError('CHROME_NOT_FOUND', `CHROME_PATH 指定的浏览器不存在: ${envPath}`);
  }
  const candidates = browserCandidates({ platform, env });
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  throw new E2EValidationError('CHROME_NOT_FOUND', `未找到系统 Chrome/Edge，候选路径: ${candidates.join(', ')}`);
}

export function buildIsolatedChromeArgs(profileDir, { windowSize = '1440,900' } = {}) {
  const base = buildChromeArgs(profileDir, { windowSize }).filter(arg => arg !== 'about:blank');
  const extra = [
    '--no-proxy-server',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-features=Translate,MediaRouter,OptimizationHints',
    '--metrics-recording-only',
    '--no-pings',
    '--disable-domain-reliability',
  ];
  return [...base, ...extra.filter(flag => !base.includes(flag)), 'about:blank'];
}

/* ---------------------------------------------------------------------------
 * 回环 fixture 服务与页面
 * ------------------------------------------------------------------------- */

const CLIENTS = {
  'client-a': { lane: 'lane-a', name: 'profile-a' },
  'client-b': { lane: 'lane-b', name: 'profile-b' },
};
const LANES = ['lane-a', 'lane-b'];

function buildLaneFixtureHtml({ clientId, lane, apiTimeout }) {
  const config = JSON.stringify({ clientId, lane, apiTimeout, timeoutMs: PAGE_API_TIMEOUT_MS }).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>多泳道联动复验夹具</title>
<style>
  html, body { margin: 0; padding: 0; }
  html { overflow-x: hidden; }
  *, *::before, *::after { box-sizing: border-box; }
  body { font-family: "Segoe UI", Arial, sans-serif; font-size: 16px; line-height: 1.4; color: #18212b; background: #f4f6f8; overflow-wrap: anywhere; }
  .hub { width: 100%; max-width: 960px; margin: 0 auto; padding: 12px; }
  header { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; }
  h1 { font-size: 18px; margin: 0; flex: 1 1 auto; min-width: 120px; }
  .badge { display: inline-block; padding: 3px 8px; border-radius: 999px; background: #e2e8f0; font-size: 12px; font-weight: 600; }
  #conn-state { padding: 3px 8px; border-radius: 999px; background: #fde68a; font-size: 12px; font-weight: 600; }
  #conn-state[data-state="connected"] { background: #bbf7d0; }
  #lane-tabs { display: flex; gap: 8px; margin-top: 10px; }
  #lane-tabs button[role="tab"] { flex: 1 1 0; min-height: 40px; border: 1px solid #334155; border-radius: 8px; background: #fff; font-size: 15px; font-weight: 600; color: #18212b; }
  #lane-tabs button[aria-selected="true"] { background: #1d4ed8; color: #fff; border-color: #1d4ed8; }
  .lane-panel { margin-top: 10px; padding: 10px; border: 1px solid #cbd5e1; border-radius: 10px; background: #fff; }
  .lane-panel[hidden] { display: none; }
  .lane-panel h2 { font-size: 15px; margin: 0 0 6px; }
  .lane-status { margin: 0; font-size: 14px; color: #334155; }
  .lane-items { list-style: none; margin: 6px 0 0; padding: 0; font-size: 14px; }
  .lane-items li { padding: 2px 0; }
  .lane-action { display: block; width: 100%; min-height: 40px; margin-top: 8px; border: 1px solid #1d4ed8; border-radius: 8px; background: #1d4ed8; color: #fff; font-size: 15px; font-weight: 600; }
  .fix-target { display: block; width: 100%; min-height: 18px; height: 18px; margin-top: 8px; padding: 0; border: 1px solid #b45309; border-radius: 4px; background: #fef3c7; font-size: 10px; color: #78350f; }
  .fix-target[data-fixed="true"] { min-height: 48px; height: 48px; font-size: 14px; background: #dcfce7; border-color: #15803d; color: #14532d; }
  #api-state { margin-top: 10px; padding: 8px 10px; border: 1px solid #cbd5e1; border-radius: 8px; background: #fff; font-size: 14px; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  #api-state[data-state="ready"] { border-color: #15803d; background: #f0fdf4; }
  #api-state[data-state="error"] { border-color: #b91c1c; background: #fef2f2; }
  #retry-state, #reconnect-btn { min-height: 40px; padding: 0 14px; border-radius: 8px; border: 1px solid #1d4ed8; background: #fff; color: #1d4ed8; font-size: 14px; font-weight: 600; }
  #reconnect-btn { margin-top: 8px; }
  #retry-state[hidden], #reconnect-btn[hidden] { display: none; }
  #filler { height: 720px; }
  #events { list-style: none; margin: 8px 0 0; padding: 0; font-size: 12px; }
  #events li { padding: 3px 0; border-bottom: 1px solid #e2e8f0; max-width: 100%; }
</style>
</head>
<body data-client="${clientId}" data-active-lane="${lane}" data-connected="false" data-pending="0">
<div class="hub" id="hub">
  <header>
    <h1>多泳道联动夹具</h1>
    <span class="badge" id="client-label">${clientId}</span>
    <span id="conn-state" data-state="disconnected">disconnected</span>
  </header>
  <nav id="lane-tabs" role="tablist" aria-label="泳道切换">
    <button id="tab-lane-a" type="button" role="tab" data-lane="lane-a" aria-controls="lane-a-panel" aria-selected="false">泳道 A</button>
    <button id="tab-lane-b" type="button" role="tab" data-lane="lane-b" aria-controls="lane-b-panel" aria-selected="false">泳道 B</button>
  </nav>
  <section id="lane-a-panel" class="lane-panel" role="tabpanel" data-lane="lane-a" aria-labelledby="tab-lane-a" hidden>
    <h2>泳道 A</h2>
    <p class="lane-status" id="lane-a-status">等待操作</p>
    <ul class="lane-items" id="lane-a-items"></ul>
    <button id="lane-a-action" class="lane-action" type="button" data-lane="lane-a" data-action="primary">泳道 A 主操作</button>
    <button id="lane-a-fix-target" class="fix-target" type="button" data-fix-target="lane-a" aria-label="泳道 A 原位复验目标">泳道 A 复验目标</button>
  </section>
  <section id="lane-b-panel" class="lane-panel" role="tabpanel" data-lane="lane-b" aria-labelledby="tab-lane-b" hidden>
    <h2>泳道 B</h2>
    <p class="lane-status" id="lane-b-status">等待操作</p>
    <ul class="lane-items" id="lane-b-items"></ul>
    <button id="lane-b-action" class="lane-action" type="button" data-lane="lane-b" data-action="primary">泳道 B 主操作</button>
    <button id="lane-b-fix-target" class="fix-target" type="button" data-fix-target="lane-b" aria-label="泳道 B 原位复验目标">泳道 B 复验目标</button>
  </section>
  <section id="api-state" role="status" aria-live="polite" data-state="loading">
    <span id="api-message">正在初始化…</span>
    <button id="retry-state" type="button" hidden>重试接口</button>
  </section>
  <button id="reconnect-btn" type="button" hidden>重新连接</button>
  <div id="filler" aria-hidden="true"></div>
  <ul id="events" aria-label="事件记录"></ul>
</div>
<script>
(function () {
  'use strict';
  var cfg = ${config};
  var storeKey = 'aap-multilane-state-v1:' + cfg.clientId;
  var persisted = {};
  try { persisted = JSON.parse(window.localStorage.getItem(storeKey) || '{}') || {}; } catch (error) { persisted = {}; }
  var state = {
    clientId: cfg.clientId,
    ownLane: cfg.lane,
    activeLane: persisted.activeLane === 'lane-a' || persisted.activeLane === 'lane-b' ? persisted.activeLane : cfg.lane,
    connected: false,
    connecting: false,
    streamAbort: null,
    lastSeq: Number.isFinite(persisted.lastSeq) ? persisted.lastSeq : 0,
    eventCounter: Number.isFinite(persisted.eventCounter) ? persisted.eventCounter : 0,
    events: Array.isArray(persisted.events) ? persisted.events.filter(function (ev) { return ev && ev.clientId === cfg.clientId; }) : [],
    pending: new Map(),
    crossTalkViolations: 0,
    foreignEventCount: 0,
    renderCount: 0
  };
  if (Array.isArray(persisted.pending)) {
    persisted.pending.forEach(function (ev) {
      if (ev && ev.clientId === cfg.clientId && ev.eventId) {
        state.pending.set(ev.eventId, ev);
        if (!state.events.some(function (item) { return item.eventId === ev.eventId; })) {
          state.events.push(Object.assign({}, ev, { delivered: false }));
        }
      }
    });
  }
  var seen = new Set(state.events.map(function (ev) { return ev.eventId; }));
  var badge = document.getElementById('client-label');
  var connEl = document.getElementById('conn-state');
  var apiEl = document.getElementById('api-state');
  var apiMessage = document.getElementById('api-message');
  var retryBtn = document.getElementById('retry-state');
  var reconnectBtn = document.getElementById('reconnect-btn');
  var eventsEl = document.getElementById('events');

  function persist() {
    try {
      window.localStorage.setItem(storeKey, JSON.stringify({
        clientId: cfg.clientId,
        ownLane: cfg.lane,
        activeLane: state.activeLane,
        lastSeq: state.lastSeq,
        eventCounter: state.eventCounter,
        events: state.events.map(function (ev) {
          return { eventId: ev.eventId, clientId: ev.clientId, lane: ev.lane, action: ev.action, seq: ev.seq == null ? null : ev.seq, delivered: !!ev.delivered };
        }),
        pending: Array.from(state.pending.values())
      }));
    } catch (error) { /* localStorage 仅用于夹具持久化证据。 */ }
  }

  function renderTabs() {
    ['lane-a', 'lane-b'].forEach(function (lane) {
      var tab = document.getElementById('tab-' + lane);
      var panel = document.getElementById(lane + '-panel');
      var active = lane === state.activeLane;
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      panel.hidden = !active;
    });
    document.body.dataset.activeLane = state.activeLane;
  }

  function selectLane(lane) {
    if (lane !== 'lane-a' && lane !== 'lane-b') return;
    state.activeLane = lane;
    renderTabs();
    persist();
  }

  function renderEvents() {
    eventsEl.textContent = '';
    state.events.forEach(function (ev) {
      var li = document.createElement('li');
      li.dataset.eventId = ev.eventId;
      li.dataset.lane = ev.lane;
      li.dataset.client = ev.clientId;
      li.dataset.delivered = ev.delivered ? 'true' : 'false';
      li.dataset.action = ev.action || '';
      li.textContent = ev.eventId + ' | ' + ev.clientId + ' | ' + ev.lane + ' | ' + (ev.action || '') + ' | seq=' + (ev.seq == null ? '-' : ev.seq) + ' | ' + (ev.delivered ? 'delivered' : 'pending');
      eventsEl.appendChild(li);
    });
  }

  function updateConn() {
    var label = state.connected ? 'connected' : (state.connecting ? 'connecting' : 'disconnected');
    connEl.textContent = label;
    connEl.dataset.state = label;
    document.body.dataset.connected = state.connected ? 'true' : 'false';
    document.body.dataset.pending = String(state.pending.size);
    reconnectBtn.hidden = state.connected;
  }

  function setApiState(name, message) {
    apiEl.dataset.state = name;
    apiMessage.textContent = message;
    retryBtn.hidden = name !== 'error';
  }

  function upsertEvent(ev, delivered) {
    var existing = state.events.find(function (item) { return item.eventId === ev.eventId; });
    if (existing) {
      if (ev.seq != null) existing.seq = ev.seq;
      if (delivered) existing.delivered = true;
      if (ev.clientId !== cfg.clientId) state.foreignEventCount += 1;
    } else {
      if (ev.clientId !== cfg.clientId) {
        state.crossTalkViolations += 1;
        state.foreignEventCount += 1;
        return;
      }
      state.events.push({
        eventId: ev.eventId,
        clientId: ev.clientId,
        lane: ev.lane,
        action: ev.action,
        seq: ev.seq == null ? null : ev.seq,
        delivered: !!delivered
      });
      seen.add(ev.eventId);
    }
    persist();
    renderEvents();
  }

  function handleStreamMessage(msg) {
    if (!msg || msg.type !== 'event' || !msg.event) return;
    var ev = msg.event;
    if (ev.clientId !== cfg.clientId) {
      state.crossTalkViolations += 1;
      state.foreignEventCount += 1;
      return;
    }
    var seq = typeof msg.seq === 'number' ? msg.seq : ev.seq;
    if (typeof seq === 'number' && seq > state.lastSeq) state.lastSeq = seq;
    upsertEvent(Object.assign({}, ev, { seq: seq }), true);
    persist();
  }

  async function deliverEvent(ev) {
    try {
      var res = await fetch('/api/event', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-client-id': cfg.clientId,
          'x-lane-profile': ev.lane
        },
        body: JSON.stringify({ eventId: ev.eventId, clientId: ev.clientId, lane: ev.lane, action: ev.action })
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var data = await res.json();
      if (data.clientId !== cfg.clientId || data.lane !== ev.lane || data.eventId !== ev.eventId) {
        state.crossTalkViolations += 1;
        throw new Error('事件响应与请求不一致');
      }
      state.pending.delete(ev.eventId);
      if (typeof data.seq === 'number' && data.seq > state.lastSeq) state.lastSeq = data.seq;
      upsertEvent({ eventId: ev.eventId, clientId: cfg.clientId, lane: ev.lane, action: ev.action, seq: data.seq }, true);
      updateConn();
    } catch (error) {
      if (!state.pending.has(ev.eventId)) {
        state.pending.set(ev.eventId, ev);
        upsertEvent(Object.assign({}, ev, { delivered: false }), false);
        updateConn();
      }
    }
  }

  async function flushPending() {
    var queued = Array.from(state.pending.values());
    for (var i = 0; i < queued.length; i += 1) {
      await deliverEvent(queued[i]);
    }
  }

  function sendEvent(lane, action) {
    if (lane !== 'lane-a' && lane !== 'lane-b') return;
    state.eventCounter += 1;
    var ev = {
      eventId: cfg.clientId + '-evt-' + state.eventCounter,
      clientId: cfg.clientId,
      lane: lane,
      action: action || 'primary'
    };
    upsertEvent(Object.assign({}, ev, { delivered: false }), false);
    if (!state.connected) {
      state.pending.set(ev.eventId, ev);
      persist();
      renderEvents();
      updateConn();
      return;
    }
    deliverEvent(ev);
  }

  async function fetchState() {
    setApiState('loading', '正在加载泳道状态…');
    var controller = new AbortController();
    var timeout = setTimeout(function () { controller.abort(); }, cfg.apiTimeout ? cfg.timeoutMs : 6000);
    try {
      var res = await fetch('/api/state?client=' + encodeURIComponent(cfg.clientId) + '&lane=' + encodeURIComponent(cfg.lane), {
        headers: { 'x-client-id': cfg.clientId, 'x-lane-profile': cfg.lane },
        cache: 'no-store',
        signal: controller.signal
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var data = await res.json();
      if (data.clientId !== cfg.clientId || data.lane !== cfg.lane) {
        state.crossTalkViolations += 1;
        throw new Error('泳道状态响应与请求不一致');
      }
      var list = document.getElementById(cfg.lane + '-items');
      list.textContent = '';
      data.items.forEach(function (item) {
        var li = document.createElement('li');
        li.textContent = cfg.clientId + ' / ' + cfg.lane + ' / ' + item.label;
        list.appendChild(li);
      });
      setApiState('ready', '已连接回环测试后端（' + cfg.clientId + ' / ' + cfg.lane + '）');
    } catch (error) {
      var isTimeout = error && (error.name === 'AbortError' || error.name === 'TimeoutError');
      if (!isTimeout) state.crossTalkViolations += 0;
      setApiState('error', isTimeout ? '接口超时（模拟）：' + cfg.clientId + ' 未在 ' + cfg.timeoutMs + 'ms 内返回' : '接口错误：' + String(error && error.message || error));
    } finally {
      clearTimeout(timeout);
    }
  }

  async function connectStream() {
    if (state.connecting) return;
    state.connecting = true;
    if (state.streamAbort) {
      try { state.streamAbort.abort(); } catch (error) { /* 忽略旧流取消错误。 */ }
    }
    var abort = new AbortController();
    state.streamAbort = abort;
    updateConn();
    try {
      var res = await fetch('/api/stream?client=' + encodeURIComponent(cfg.clientId) + '&since=' + encodeURIComponent(state.lastSeq), {
        headers: { 'x-client-id': cfg.clientId, 'x-lane-profile': cfg.lane },
        cache: 'no-store',
        signal: abort.signal
      });
      if (!res.ok || !res.body) throw new Error('stream HTTP ' + res.status);
      state.connected = true;
      state.connecting = false;
      updateConn();
      await flushPending();
      var reader = res.body.getReader();
      var decoder = new TextDecoder();
      var buffer = '';
      while (true) {
        var chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        var idx;
        while ((idx = buffer.indexOf('\\n\\n')) >= 0) {
          var frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          var lines = frame.split('\\n');
          for (var i = 0; i < lines.length; i += 1) {
            if (lines[i].indexOf('data:') !== 0) continue;
            var payload = lines[i].slice(5).trim();
            if (!payload) continue;
            try { handleStreamMessage(JSON.parse(payload)); } catch (error) { /* 忽略畸形帧。 */ }
          }
        }
      }
      throw new Error('stream_closed');
    } catch (error) {
      if (abort.signal.aborted && state.streamAbort !== abort) return;
      state.connected = false;
      state.connecting = false;
      updateConn();
    }
  }

  badge.textContent = cfg.clientId;
  document.body.dataset.client = cfg.clientId;
  document.querySelectorAll('#lane-tabs button[role="tab"]').forEach(function (btn) {
    btn.addEventListener('click', function () { selectLane(btn.dataset.lane); });
  });
  document.querySelectorAll('.lane-action').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var lane = btn.dataset.lane;
      document.getElementById(lane + '-status').textContent = '已触发：' + (btn.dataset.action || 'primary');
      sendEvent(lane, btn.dataset.action || 'primary');
    });
  });
  retryBtn.addEventListener('click', function () { fetchState(); });
  reconnectBtn.addEventListener('click', function () { connectStream(); });

  window.__LANE_CONFIG__ = cfg;
  window.__aapRefreshAnnotations = function () {
    var root = document.getElementById(${JSON.stringify(ANNOTATE_CONTAINER_ID)});
    if (root && typeof root.__aapRefresh === 'function') { root.__aapRefresh(); return true; }
    return false;
  };
  window.__LANE_DIAG__ = function () {
    return {
      clientId: cfg.clientId,
      ownLane: cfg.lane,
      activeLane: state.activeLane,
      connected: state.connected,
      connecting: state.connecting,
      lastSeq: state.lastSeq,
      eventCounter: state.eventCounter,
      eventCount: state.events.length,
      deliveredCount: state.events.filter(function (ev) { return ev.delivered; }).length,
      pendingCount: state.pending.size,
      crossTalkViolations: state.crossTalkViolations,
      foreignEventCount: state.foreignEventCount,
      apiState: apiEl.dataset.state,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      dpr: window.devicePixelRatio,
      visualScale: window.visualViewport ? window.visualViewport.scale : null,
      screen: { width: window.screen.width, height: window.screen.height },
      orientation: window.screen.orientation ? window.screen.orientation.type : null,
      localStorageKeys: Object.keys(window.localStorage),
      localStorageText: Object.keys(window.localStorage).map(function (key) { return key + '=' + window.localStorage.getItem(key); }).join('\\n')
    };
  };

  renderTabs();
  renderEvents();
  updateConn();
  persist();
  window.__LANE_READY__ = true;
  fetchState();
  connectStream();
})();
</script>
</body>
</html>`;
}

export function createLaneFixtureServer({ timeoutClients = ['client-b'], timeoutDelayMs = DEFAULT_TIMEOUT_DELAY_MS } = {}) {
  const timeouts = new Map();
  for (const clientId of Object.keys(CLIENTS)) timeouts.set(clientId, timeoutClients.includes(clientId));
  const state = {
    requests: [],
    events: [],
    eventById: new Map(),
    seenEventIds: new Map(),
    eventSeq: 0,
    requestSeq: 0,
    streams: new Map(Object.keys(CLIENTS).map(clientId => [clientId, new Set()])),
    mismatches: [],
    drops: [],
    timers: new Set(),
    sockets: new Set(),
    closed: false,
    listening: false,
  };

  const sockets = state.sockets;
  const recordMismatch = (kind, entry, detail) => {
    state.mismatches.push({
      seq: entry.seq,
      kind,
      path: entry.path,
      detail,
      headerClientId: entry.headerClientId,
      headerLane: entry.headerLane,
      query: entry.query,
      body: entry.body,
    });
  };
  const sendJson = (res, status, payload) => {
    if (res.writableEnded || res.destroyed) return;
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  };
  const writeEvent = (stream, event) => {
    if (stream.res.writableEnded || stream.res.destroyed) return false;
    try {
      stream.res.write(`data: ${JSON.stringify({ type: 'event', seq: event.seq, event })}\n\n`);
      return true;
    } catch {
      return false;
    }
  };
  const broadcastEvent = event => {
    const streams = state.streams.get(event.clientId);
    if (!streams) return 0;
    let count = 0;
    for (const stream of [...streams]) {
      if (writeEvent(stream, event)) count += 1;
    }
    return count;
  };
  const makeStatePayload = (clientId, lane) => ({
    ok: true,
    clientId,
    lane,
    items: [
      { id: `${clientId}-${lane}-item-1`, label: `${lane} 条目 1` },
      { id: `${clientId}-${lane}-item-2`, label: `${lane} 条目 2` },
    ],
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const entry = {
      seq: ++state.requestSeq,
      method: req.method || 'GET',
      path: pathname,
      host: req.headers.host || null,
      headerClientId: req.headers['x-client-id'] ? String(req.headers['x-client-id']) : null,
      headerLane: req.headers['x-lane-profile'] ? String(req.headers['x-lane-profile']) : null,
      query: {
        ...(url.searchParams.has('client') ? { client: url.searchParams.get('client') } : {}),
        ...(url.searchParams.has('lane') ? { lane: url.searchParams.get('lane') } : {}),
        ...(url.searchParams.has('since') ? { since: url.searchParams.get('since') } : {}),
      },
      body: null,
      status: null,
      outcome: 'pending',
      clientId: null,
      lane: null,
      timedOut: false,
    };
    state.requests.push(entry);

    try {
      if (pathname === '/favicon.ico') {
        entry.status = 204;
        entry.outcome = 'ignored_favicon';
        res.writeHead(204, { 'cache-control': 'no-store' });
        res.end();
        return;
      }

      if (pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
        const clientId = url.searchParams.get('client');
        const lane = url.searchParams.get('lane');
        if (!clientId || !CLIENTS[clientId] || CLIENTS[clientId].lane !== lane) {
          entry.status = 400;
          entry.outcome = 'bad_page_request';
          sendJson(res, 400, { ok: false, error: { code: 'INVALID_PAGE_REQUEST', message: '未知 client/lane 组合' } });
          return;
        }
        entry.clientId = clientId;
        entry.lane = lane;
        entry.status = 200;
        entry.outcome = 'ok';
        const html = buildLaneFixtureHtml({ clientId, lane, apiTimeout: !!timeouts.get(clientId) });
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(html),
        });
        res.end(html);
        return;
      }

      if (pathname === '/api/state') {
        if (req.method !== 'GET') {
          entry.status = 405;
          entry.outcome = 'method_not_allowed';
          sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'GET only' } });
          return;
        }
        const clientId = entry.headerClientId;
        const lane = entry.headerLane;
        const queryClient = url.searchParams.get('client');
        const queryLane = url.searchParams.get('lane');
        entry.clientId = clientId;
        entry.lane = lane;
        if (!clientId || !CLIENTS[clientId]) {
          recordMismatch('unknown_client', entry, '缺少或未知 x-client-id');
          entry.status = 409;
          entry.outcome = 'mismatch';
          sendJson(res, 409, { ok: false, error: { code: 'CROSS_LANE_MISMATCH', message: '未知客户端请求头' } });
          return;
        }
        if (queryClient !== clientId || queryLane !== lane || CLIENTS[clientId].lane !== lane) {
          recordMismatch('lane_or_client_mismatch', entry, `header=${clientId}/${lane} query=${queryClient}/${queryLane}`);
          entry.status = 409;
          entry.outcome = 'mismatch';
          sendJson(res, 409, { ok: false, error: { code: 'CROSS_LANE_MISMATCH', message: '请求头与查询参数或泳道归属不一致' } });
          return;
        }
        const payload = makeStatePayload(clientId, lane);
        if (timeouts.get(clientId)) {
          entry.timedOut = true;
          entry.outcome = 'timeout_pending';
          const timer = setTimeout(() => {
            state.timers.delete(timer);
            if (res.writableEnded || res.destroyed) {
              entry.outcome = 'aborted';
              return;
            }
            entry.status = 200;
            entry.outcome = 'timeout_late_ok';
            sendJson(res, 200, payload);
          }, timeoutDelayMs);
          state.timers.add(timer);
          res.on('close', () => {
            if (!res.writableEnded) {
              clearTimeout(timer);
              state.timers.delete(timer);
              entry.outcome = 'aborted';
            }
          });
          return;
        }
        entry.status = 200;
        entry.outcome = 'ok';
        sendJson(res, 200, payload);
        return;
      }

      if (pathname === '/api/event') {
        if (req.method !== 'POST') {
          entry.status = 405;
          entry.outcome = 'method_not_allowed';
          sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'POST only' } });
          return;
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 16384) {
            entry.status = 413;
            entry.outcome = 'payload_too_large';
            sendJson(res, 413, { ok: false, error: { code: 'PAYLOAD_TOO_LARGE', message: '请求体过大' } });
            return;
          }
          chunks.push(chunk);
        }
        let body;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch {
          entry.status = 400;
          entry.outcome = 'invalid_json';
          sendJson(res, 400, { ok: false, error: { code: 'INVALID_JSON', message: '请求体不是合法 JSON' } });
          return;
        }
        entry.body = {
          eventId: typeof body.eventId === 'string' ? body.eventId : null,
          clientId: typeof body.clientId === 'string' ? body.clientId : null,
          lane: typeof body.lane === 'string' ? body.lane : null,
          action: typeof body.action === 'string' ? body.action : null,
        };
        entry.clientId = entry.body.clientId;
        entry.lane = entry.body.lane;
        const expectedClient = entry.body.clientId;
        const expectedLane = entry.body.lane;
        if (!expectedClient || !CLIENTS[expectedClient] || !LANES.includes(expectedLane)) {
          recordMismatch('invalid_event_target', entry, '未知 clientId 或 lane');
          entry.status = 409;
          entry.outcome = 'mismatch';
          sendJson(res, 409, { ok: false, error: { code: 'CROSS_LANE_MISMATCH', message: '事件目标客户端或泳道未知' } });
          return;
        }
        if (entry.headerClientId !== expectedClient) {
          recordMismatch('client_header_mismatch', entry, `header=${entry.headerClientId} body=${expectedClient}`);
          entry.status = 409;
          entry.outcome = 'mismatch';
          sendJson(res, 409, { ok: false, error: { code: 'CROSS_LANE_MISMATCH', message: 'x-client-id 与事件体不一致' } });
          return;
        }
        if (entry.headerLane !== expectedLane) {
          recordMismatch('lane_header_mismatch', entry, `header=${entry.headerLane} body=${expectedLane}`);
          entry.status = 409;
          entry.outcome = 'mismatch';
          sendJson(res, 409, { ok: false, error: { code: 'CROSS_LANE_MISMATCH', message: 'x-lane-profile 与事件体不一致' } });
          return;
        }
        if (!entry.body.eventId || !entry.body.eventId.startsWith(`${expectedClient}-evt-`)) {
          recordMismatch('event_id_client_mismatch', entry, `eventId=${entry.body.eventId}`);
          entry.status = 409;
          entry.outcome = 'mismatch';
          sendJson(res, 409, { ok: false, error: { code: 'CROSS_LANE_MISMATCH', message: 'eventId 前缀不属于当前客户端' } });
          return;
        }
        const existing = state.eventById.get(entry.body.eventId);
        if (existing) {
          if (existing.clientId !== expectedClient || existing.lane !== expectedLane) {
            recordMismatch('dedupe_conflict', entry, `eventId=${entry.body.eventId}`);
            entry.status = 409;
            entry.outcome = 'mismatch';
            sendJson(res, 409, { ok: false, error: { code: 'CROSS_LANE_MISMATCH', message: '重复 eventId 与既有事件归属不一致' } });
            return;
          }
          entry.status = 200;
          entry.outcome = 'deduped';
          sendJson(res, 200, { ok: true, seq: existing.seq, deduped: true, eventId: existing.eventId, clientId: existing.clientId, lane: existing.lane, event: existing });
          return;
        }
        const seq = ++state.eventSeq;
        const event = {
          eventId: entry.body.eventId,
          clientId: expectedClient,
          lane: expectedLane,
          action: entry.body.action || 'primary',
          seq,
          source: 'client',
          at: Date.now(),
        };
        state.events.push(event);
        state.eventById.set(event.eventId, event);
        state.seenEventIds.set(event.eventId, seq);
        broadcastEvent(event);
        entry.status = 200;
        entry.outcome = 'ok';
        sendJson(res, 200, { ok: true, seq, deduped: false, eventId: event.eventId, clientId: event.clientId, lane: event.lane, event });
        return;
      }

      if (pathname === '/api/stream') {
        if (req.method !== 'GET') {
          entry.status = 405;
          entry.outcome = 'method_not_allowed';
          sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'GET only' } });
          return;
        }
        const clientId = url.searchParams.get('client');
        const headerClient = entry.headerClientId;
        const headerLane = entry.headerLane;
        const sinceRaw = url.searchParams.get('since');
        const since = sinceRaw == null || sinceRaw === '' ? 0 : Number(sinceRaw);
        entry.clientId = clientId;
        entry.lane = headerLane;
        if (!clientId || !CLIENTS[clientId] || headerClient !== clientId || headerLane !== CLIENTS[clientId].lane || !Number.isFinite(since) || since < 0) {
          recordMismatch('stream_request_mismatch', entry, `queryClient=${clientId} header=${headerClient}/${headerLane} since=${sinceRaw}`);
          entry.status = 409;
          entry.outcome = 'mismatch';
          sendJson(res, 409, { ok: false, error: { code: 'CROSS_LANE_MISMATCH', message: 'SSE 流客户端或泳道归属不一致' } });
          return;
        }
        entry.status = 200;
        entry.outcome = 'stream_opened';
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'connection': 'keep-alive',
          'x-accel-buffering': 'no',
        });
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        res.write(`: connected ${clientId}\n\n`);
        const stream = { res, clientId, lane: headerLane, openedAt: Date.now(), timer: null };
        state.streams.get(clientId).add(stream);
        const replay = state.events.filter(event => event.clientId === clientId && event.seq > since);
        for (const event of replay) writeEvent(stream, event);
        const keepalive = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) {
            try { res.write(': ping\n\n'); } catch { /* 连接已关闭。 */ }
          }
        }, 2500);
        if (typeof keepalive.unref === 'function') keepalive.unref();
        stream.timer = keepalive;
        state.timers.add(keepalive);
        res.on('close', () => {
          clearInterval(keepalive);
          state.timers.delete(keepalive);
          state.streams.get(clientId)?.delete(stream);
          entry.outcome = 'stream_closed';
        });
        return;
      }

      entry.status = 404;
      entry.outcome = 'not_found';
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `未知路径: ${pathname}` } });
    } catch (error) {
      entry.status = 500;
      entry.outcome = 'server_error';
      entry.error = cleanError(error);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: { code: 'SERVER_ERROR', message: cleanError(error) } });
      else if (!res.writableEnded) res.end();
    }
  });

  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  let closePromise = null;
  const fixture = {
    server,
    state,
    get port() {
      const address = server.address();
      return address && typeof address === 'object' ? address.port : null;
    },
    get baseUrl() {
      const port = fixture.port;
      return port ? `http://127.0.0.1:${port}` : null;
    },
    async listen(port = 0, host = '127.0.0.1') {
      if (host !== '127.0.0.1') throw new E2EValidationError('NON_LOOPBACK_BIND', `fixture 仅允许绑定 127.0.0.1，收到: ${host}`);
      await new Promise((resolve, reject) => {
        const onError = error => {
          server.off('listening', onListening);
          reject(new E2EValidationError('LISTEN_FAILED', `回环 fixture 服务监听失败（${host}:${port}）：${error.code || ''} ${error.message}`.trim()));
        };
        const onListening = () => {
          server.off('error', onError);
          state.listening = true;
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
      return { port: fixture.port, baseUrl: fixture.baseUrl };
    },
    setTimeoutForClient(clientId, enabled) {
      if (!CLIENTS[clientId]) throw new Error(`未知 clientId: ${clientId}`);
      timeouts.set(clientId, Boolean(enabled));
    },
    dropStreams(clientId) {
      const streams = state.streams.get(clientId);
      if (!streams) return 0;
      const list = [...streams];
      for (const stream of list) {
        clearInterval(stream.timer);
        state.timers.delete(stream.timer);
        streams.delete(stream);
        try { stream.res.end(); } catch { /* 已关闭。 */ }
      }
      state.drops.push({ clientId, count: list.length, at: Date.now() });
      return list.length;
    },
    pushServerEvent(clientId, lane, action) {
      if (!CLIENTS[clientId] || !LANES.includes(lane)) throw new Error(`未知 client/lane: ${clientId}/${lane}`);
      const seq = ++state.eventSeq;
      const event = {
        eventId: `server-${clientId}-${seq}`,
        clientId,
        lane,
        action: action || 'server-injected',
        seq,
        source: 'server-injected',
        at: Date.now(),
      };
      state.events.push(event);
      state.eventById.set(event.eventId, event);
      state.seenEventIds.set(event.eventId, seq);
      broadcastEvent(event);
      return event;
    },
    async close() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        for (const timer of [...state.timers]) {
          clearTimeout(timer);
          clearInterval(timer);
        }
        state.timers.clear();
        for (const streams of state.streams.values()) {
          for (const stream of [...streams]) {
            try { stream.res.end(); } catch { /* 已关闭。 */ }
          }
          streams.clear();
        }
        for (const socket of [...sockets]) {
          try { socket.destroy(); } catch { /* 已关闭。 */ }
        }
        sockets.clear();
        if (state.listening) {
          await new Promise(resolve => {
            try { server.close(() => resolve()); } catch { resolve(); }
          });
        }
        state.listening = false;
        state.closed = true;
      })();
      return closePromise;
    },
  };
  return fixture;
}

/* ---------------------------------------------------------------------------
 * 请求审计与摘要校验（fail-closed）
 * ------------------------------------------------------------------------- */

export function auditRequests(requests, plan = {}) {
  const clients = plan.clients || Object.fromEntries(Object.entries(CLIENTS).map(([id, info]) => [id, { lane: info.lane }]));
  const lanes = plan.lanes || LANES;
  const knownPaths = new Set(['/', '/api/state', '/api/event', '/api/stream', '/favicon.ico']);
  const pathCounts = {};
  const assertions = [];
  const leaks = [];
  const unexpectedPaths = [];
  const hostViolations = [];
  const laneHeaderLeaks = [];
  const clientHeaderLeaks = [];
  const bodyLaneMismatches = [];
  const crossClientLeaks = [];
  let ignoredFaviconCount = 0;

  const add = (entry, kind, passed, detail = null, leakBucket = null) => {
    const record = { seq: entry.seq, path: entry.path, kind, passed, ...(detail ? { detail } : {}) };
    assertions.push(record);
    if (!passed && leakBucket) {
      leaks.push(record);
      leakBucket.push(record);
    }
  };
  const hostPattern = plan.expectedHost ? null : /^127\.0\.0\.1(?::\d+)?$/;

  for (const entry of requests) {
    const pathname = entry.path;
    if (pathname === '/favicon.ico') {
      ignoredFaviconCount += 1;
      continue;
    }
    pathCounts[pathname] = (pathCounts[pathname] || 0) + 1;
    if (!knownPaths.has(pathname)) unexpectedPaths.push({ seq: entry.seq, path: pathname });

    const host = entry.host || '';
    const hostOk = plan.expectedHost ? host === plan.expectedHost : hostPattern.test(host);
    if (!hostOk) hostViolations.push({ seq: entry.seq, path: pathname, host });
    add(entry, 'loopback_host', hostOk, hostOk ? null : `host=${host}`);

    const query = entry.query || {};
    const body = entry.body || null;
    const queryClient = query.client ?? null;
    const queryLane = query.lane ?? null;
    const bodyClient = body?.clientId ?? null;
    const bodyLane = body?.lane ?? null;
    let expectedClient = null;
    let expectedLane = null;
    let headerClientExpected = true;
    let headerLaneExpected = true;
    let skip = false;

    if (pathname === '/') {
      expectedClient = queryClient;
      expectedLane = queryLane;
      headerClientExpected = false;
      headerLaneExpected = false;
    } else if (pathname === '/api/state') {
      expectedClient = queryClient;
      expectedLane = queryLane;
      if (!expectedClient || !clients[expectedClient]) {
        add(entry, 'known_client', false, `query.client=${queryClient}`, crossClientLeaks);
        skip = true;
      } else {
        add(entry, 'known_client', true);
        add(entry, 'query_client_matches_header', entry.headerClientId === expectedClient, `header=${entry.headerClientId} query=${expectedClient}`, clientHeaderLeaks);
        add(entry, 'own_lane_query', expectedLane === clients[expectedClient].lane && LANES.includes(expectedLane), `client=${expectedClient} queryLane=${expectedLane}`, laneHeaderLeaks);
        add(entry, 'lane_header_matches_query', entry.headerLane === expectedLane, `header=${entry.headerLane} query=${expectedLane}`, laneHeaderLeaks);
      }
    } else if (pathname === '/api/stream') {
      expectedClient = queryClient;
      expectedLane = clients[expectedClient]?.lane ?? null;
      if (!expectedClient || !clients[expectedClient]) {
        add(entry, 'known_client', false, `query.client=${queryClient}`, crossClientLeaks);
        skip = true;
      } else {
        add(entry, 'known_client', true);
        add(entry, 'query_client_matches_header', entry.headerClientId === expectedClient, `header=${entry.headerClientId} query=${expectedClient}`, clientHeaderLeaks);
        add(entry, 'stream_own_lane_header', entry.headerLane === expectedLane, `header=${entry.headerLane} expected=${expectedLane}`, laneHeaderLeaks);
      }
    } else if (pathname === '/api/event') {
      expectedClient = bodyClient;
      expectedLane = bodyLane;
      if (!expectedClient || !clients[expectedClient] || !LANES.includes(expectedLane)) {
        add(entry, 'known_client', false, `body=${bodyClient}/${expectedLane}`, crossClientLeaks);
        skip = true;
      } else {
        add(entry, 'known_client', true);
        add(entry, 'event_client_matches_header', entry.headerClientId === expectedClient, `header=${entry.headerClientId} body=${expectedClient}`, clientHeaderLeaks);
        add(entry, 'event_lane_matches_header', entry.headerLane === expectedLane, `header=${entry.headerLane} body=${expectedLane}`, laneHeaderLeaks);
        add(entry, 'event_lane_body_matches_header', entry.headerLane === expectedLane, `header=${entry.headerLane} body=${expectedLane}`, bodyLaneMismatches);
        const eventId = typeof body?.eventId === 'string' ? body.eventId : '';
        add(entry, 'event_id_belongs_to_client', eventId.startsWith(`${expectedClient}-evt-`), `eventId=${eventId} client=${expectedClient}`, crossClientLeaks);
      }
    } else if (pathname !== '/favicon.ico') {
      add(entry, 'known_path', false, `path=${pathname}`);
      skip = true;
    }

    if (!skip && expectedClient) {
      const allClients = Object.keys(clients);
      const foreignClientIds = allClients.filter(id => id !== expectedClient);
      const serialized = JSON.stringify({
        path: pathname,
        query,
        body: body || null,
        headerClientId: entry.headerClientId,
        headerLane: entry.headerLane,
      });
      const hits = foreignClientIds.filter(id => serialized.includes(id));
      add(entry, 'no_foreign_client_token', hits.length === 0, hits.length ? `found=${hits.join(',')} expected=${expectedClient}` : null, crossClientLeaks);
    }
    if (!skip && expectedLane != null && pathname === '/api/event') {
      add(entry, 'lane_header_present', Boolean(entry.headerLane), `headerLane=${entry.headerLane}`, laneHeaderLeaks);
    }
    if (headerClientExpected && expectedClient && entry.headerClientId !== expectedClient && pathname !== '/api/event' && pathname !== '/api/state' && pathname !== '/api/stream') {
      add(entry, 'header_client_matches_expected', false, `header=${entry.headerClientId} expected=${expectedClient}`, clientHeaderLeaks);
    }
    if (headerLaneExpected && expectedLane && pathname === '/') {
      add(entry, 'page_own_lane', expectedLane === clients[expectedClient]?.lane, `client=${expectedClient} lane=${expectedLane}`, laneHeaderLeaks);
    }
  }

  const requiredPaths = plan.requiredPaths || [];
  const missingRequiredPaths = requiredPaths.filter(item => !pathCounts[item]);
  const failedCount = assertions.filter(item => !item.passed).length;
  return {
    total: assertions.length,
    passed: assertions.length - failedCount,
    failed: failedCount,
    failedCount,
    assertions,
    leaks,
    unexpectedPaths,
    missingRequiredPaths,
    hostViolations: hostViolations.length,
    laneHeaderLeaks: laneHeaderLeaks.length,
    clientHeaderLeaks: clientHeaderLeaks.length,
    bodyLaneMismatches: bodyLaneMismatches.length,
    crossClientLeaks: crossClientLeaks.length,
    hostViolationDetails: hostViolations,
    laneHeaderLeakDetails: laneHeaderLeaks,
    clientHeaderLeakDetails: clientHeaderLeaks,
    bodyLaneMismatchDetails: bodyLaneMismatches,
    crossClientLeakDetails: crossClientLeaks,
    ignoredFaviconCount,
    pathCounts,
  };
}

export function buildCasesFromInvariants(invariants) {
  const byCase = new Map(CASE_CATALOG.map(item => [item.id, []]));
  for (const invariant of invariants) {
    if (!byCase.has(invariant.caseId)) byCase.set(invariant.caseId, []);
    byCase.get(invariant.caseId).push(invariant);
  }
  return CASE_CATALOG.map(meta => {
    const items = byCase.get(meta.id) || [];
    const failed = items.filter(item => !item.passed).map(item => item.id);
    return {
      id: meta.id,
      title: meta.title,
      passed: items.length > 0 && failed.length === 0,
      invariantIds: items.map(item => item.id),
      failed,
    };
  });
}

function requireNumber(value, label, { min = 0, integer = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || (integer && !Number.isInteger(value))) {
    throw new E2EValidationError('INVALID_SCHEMA', `${label} 必须是非负${integer ? '整数' : '数值'}，收到: ${value}`);
  }
}

function requireBoolean(value, label) {
  if (typeof value !== 'boolean') throw new E2EValidationError('INVALID_SCHEMA', `${label} 必须是布尔值`);
}

function requireString(value, label, { allowEmpty = false } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) {
    throw new E2EValidationError('INVALID_SCHEMA', `${label} 必须是非空字符串`);
  }
}

export function validateSummary(summary) {
  if (!summary || typeof summary !== 'object') throw new E2EValidationError('INVALID_SCHEMA', 'summary 必须是对象');
  if (summary.schema !== SCHEMA) throw new E2EValidationError('INVALID_SCHEMA', `schema 必须是 ${SCHEMA}`);
  if (summary.version !== VERSION) throw new E2EValidationError('INVALID_SCHEMA', `version 必须是 ${VERSION}`);
  requireBoolean(summary.ok, 'ok');
  requireBoolean(summary.passed, 'passed');
  if (summary.ok !== summary.passed) throw new E2EValidationError('PASSED_MISMATCH', 'ok 与 passed 必须一致');
  if (summary.passed && summary.exitCode !== 0) throw new E2EValidationError('PASSED_MISMATCH', '通过态 exitCode 必须为 0');
  if (!summary.passed && summary.exitCode === 0) throw new E2EValidationError('PASSED_MISMATCH', '失败态 exitCode 不能为 0');
  if (!summary.passed && !summary.fatalError && (!Array.isArray(summary.failures) || summary.failures.length === 0)) {
    throw new E2EValidationError('PASSED_MISMATCH', '失败态必须包含 failures 或 fatalError');
  }
  if (summary.passed && summary.fatalError) throw new E2EValidationError('PASSED_MISMATCH', '通过态不能带 fatalError');
  requireString(summary.startedAt, 'startedAt');
  requireNumber(summary.durationMs, 'durationMs');
  requireString(summary.runtime?.node, 'runtime.node');
  requireString(summary.runtime?.platform, 'runtime.platform');
  requireString(summary.runtime?.arch, 'runtime.arch');
  requireString(summary.runtime?.chromeExecutableName, 'runtime.chromeExecutableName');

  const config = summary.config;
  if (!config || typeof config !== 'object') throw new E2EValidationError('INVALID_SCHEMA', 'config 缺失');
  requireNumber(config.samples, 'config.samples', { min: 1, integer: true });
  if (config.samples > MAX_SAMPLES) throw new E2EValidationError('INVALID_SCHEMA', `config.samples 超过上限 ${MAX_SAMPLES}`);
  requireNumber(config.timeoutMs, 'config.timeoutMs', { min: MIN_TIMEOUT_MS, integer: true });
  requireNumber(config.port, 'config.port', { min: 0, integer: true });
  for (const key of ['loopbackOnly', 'realExtensionLoaded', 'realUserProfile', 'realDevice', 'externalNetwork', 'realModel']) {
    requireBoolean(config[key], `config.${key}`);
  }
  if (!Array.isArray(config.chromeFlags) || config.chromeFlags.length === 0 || config.chromeFlags.some(flag => typeof flag !== 'string')) {
    throw new E2EValidationError('INVALID_SCHEMA', 'config.chromeFlags 必须是非空字符串数组');
  }
  if (!Array.isArray(config.profiles) || config.profiles.length !== 2) {
    throw new E2EValidationError('INVALID_SCHEMA', 'config.profiles 必须包含两个临时 Profile');
  }
  for (const profile of config.profiles) {
    requireString(profile.name, 'config.profiles[].name');
    requireString(profile.clientId, 'config.profiles[].clientId');
    requireString(profile.lane, 'config.profiles[].lane');
    requireString(profile.viewportMode, 'config.profiles[].viewportMode');
    requireString(profile.apiBehavior, 'config.profiles[].apiBehavior');
  }
  if (!Array.isArray(summary.runtime.profiles) || summary.runtime.profiles.length !== 2) {
    throw new E2EValidationError('INVALID_SCHEMA', 'runtime.profiles 必须包含两个 Profile');
  }
  for (const profile of summary.runtime.profiles) {
    requireString(profile.name, 'runtime.profiles[].name');
    requireString(profile.clientId, 'runtime.profiles[].clientId');
    requireString(profile.lane, 'runtime.profiles[].lane');
    requireString(profile.viewportMode, 'runtime.profiles[].viewportMode');
  }

  if (!Array.isArray(summary.invariants)) throw new E2EValidationError('INVALID_SCHEMA', 'invariants 必须是数组');
  if (!Array.isArray(summary.cases)) throw new E2EValidationError('INVALID_SCHEMA', 'cases 必须是数组');
  if (!Array.isArray(summary.failed)) throw new E2EValidationError('INVALID_SCHEMA', 'failed 必须是数组');
  if (!Array.isArray(summary.samples)) throw new E2EValidationError('INVALID_SCHEMA', 'samples 必须是数组');
  if (!Array.isArray(summary.failures)) throw new E2EValidationError('INVALID_SCHEMA', 'failures 必须是数组');
  if (!Array.isArray(summary.limitations) || summary.limitations.length === 0) {
    throw new E2EValidationError('INVALID_SCHEMA', 'limitations 必须明确披露模拟边界');
  }

  const expectedIds = INVARIANT_CATALOG.map(item => item.id);
  const seen = new Set();
  for (const invariant of summary.invariants) {
    if (!invariant || typeof invariant !== 'object') throw new E2EValidationError('INVALID_SCHEMA', 'invariant 条目必须是对象');
    requireString(invariant.id, 'invariant.id');
    requireString(invariant.caseId, 'invariant.caseId');
    requireBoolean(invariant.passed, `invariant ${invariant.id}.passed`);
    if (seen.has(invariant.id)) throw new E2EValidationError('DUPLICATE_INVARIANT', `重复 invariant: ${invariant.id}`);
    seen.add(invariant.id);
    if (!expectedIds.includes(invariant.id)) throw new E2EValidationError('INVALID_SCHEMA', `未知 invariant: ${invariant.id}`);
    if (!invariant.passed && !invariant.error) throw new E2EValidationError('INVALID_INVARIANT', `失败 invariant 缺少 error: ${invariant.id}`);
    if (invariant.passed && invariant.error) throw new E2EValidationError('INVALID_INVARIANT', `通过 invariant 不应带 error: ${invariant.id}`);
  }
  for (const id of expectedIds) {
    if (!seen.has(id)) throw new E2EValidationError('MISSING_INVARIANT', `缺少 invariant: ${id}`);
  }
  const failedIds = summary.invariants.filter(item => !item.passed).map(item => item.id);
  if (JSON.stringify([...summary.failed].sort()) !== JSON.stringify([...failedIds].sort())) {
    throw new E2EValidationError('COUNT_MISMATCH', 'failed 列表与失败 invariants 不一致');
  }
  const expectedCases = buildCasesFromInvariants(summary.invariants);
  if (summary.cases.length !== expectedCases.length) throw new E2EValidationError('COUNT_MISMATCH', 'cases 数量不匹配');
  for (let i = 0; i < expectedCases.length; i += 1) {
    const actual = summary.cases[i];
    const expected = expectedCases[i];
    if (!actual || actual.id !== expected.id || actual.passed !== expected.passed) {
      throw new E2EValidationError('COUNT_MISMATCH', `case 不一致: ${expected.id}`);
    }
    if (JSON.stringify(actual.failed || []) !== JSON.stringify(expected.failed)) {
      throw new E2EValidationError('COUNT_MISMATCH', `case failed 列表不一致: ${expected.id}`);
    }
  }

  const s = summary.summary;
  if (!s || typeof s !== 'object') throw new E2EValidationError('INVALID_SCHEMA', 'summary.summary 缺失');
  for (const key of [
    'casesTotal', 'casesPassed', 'casesFailed',
    'invariantsTotal', 'invariantsPassed', 'invariantsFailed',
    'samplesConfigured', 'samplesCompleted',
    'requestsObserved', 'loopbackRequests', 'nonLoopbackRequests', 'hostViolations', 'cdpRequestsObserved',
    'requestAuditTotal', 'requestAuditPassed', 'requestAuditFailed',
    'laneHeaderLeaks', 'clientHeaderLeaks', 'bodyLaneMismatches', 'crossClientLeaks', 'crossTalkTotal',
    'timeoutResponsesObserved', 'timeoutRecovered',
    'disconnectObserved', 'reconnectRecovered', 'reconnectDuplicates',
    'annotationChecksPassed', 'annotationChecksFailed',
    'auditProgramIssuesBeforeFix', 'auditVerifyResolvedAfterFix', 'incomparableContextNotResolved',
    'consoleErrors', 'pageErrors', 'unexpectedFailedRequests', 'expectedAbortedRequests',
    'residualChromeProcesses',
  ]) {
    requireNumber(s[key], `summary.${key}`, { integer: true });
  }
  for (const key of ['profilesRemoved', 'serverClosed', 'tempDirsRemoved']) requireBoolean(s[key], `summary.${key}`);

  if (s.casesTotal !== expectedCases.length) throw new E2EValidationError('COUNT_MISMATCH', 'summary.casesTotal 不一致');
  const expectedCasesPassed = expectedCases.filter(item => item.passed).length;
  if (s.casesPassed !== expectedCasesPassed) throw new E2EValidationError('COUNT_MISMATCH', 'summary.casesPassed 不一致');
  if (s.casesFailed !== expectedCases.length - expectedCasesPassed) throw new E2EValidationError('COUNT_MISMATCH', 'summary.casesFailed 不一致');
  if (s.invariantsTotal !== summary.invariants.length) throw new E2EValidationError('COUNT_MISMATCH', 'summary.invariantsTotal 不一致');
  if (s.invariantsPassed !== summary.invariants.length - failedIds.length) throw new E2EValidationError('COUNT_MISMATCH', 'summary.invariantsPassed 不一致');
  if (s.invariantsFailed !== failedIds.length) throw new E2EValidationError('COUNT_MISMATCH', 'summary.invariantsFailed 不一致');
  if (s.samplesConfigured !== config.samples) throw new E2EValidationError('COUNT_MISMATCH', 'samplesConfigured 与 config.samples 不一致');
  summary.samples.forEach((sample, index) => {
    if (!sample || sample.index !== index + 1) throw new E2EValidationError('INVALID_SCHEMA', `sample[${index}].index 必须从 1 递增`);
    requireBoolean(sample.passed, `samples[${index}].passed`);
    requireNumber(sample.durationMs, `samples[${index}].durationMs`);
    requireNumber(sample.requestsObserved, `samples[${index}].requestsObserved`, { integer: true });
  });
  if (s.loopbackRequests + s.hostViolations !== s.requestsObserved) {
    throw new E2EValidationError('COUNT_MISMATCH', 'loopbackRequests + hostViolations 必须等于 requestsObserved');
  }
  if (s.requestAuditPassed + s.requestAuditFailed !== s.requestAuditTotal) {
    throw new E2EValidationError('COUNT_MISMATCH', 'requestAuditPassed + requestAuditFailed 必须等于 requestAuditTotal');
  }
  const crossTalkSum = s.laneHeaderLeaks + s.clientHeaderLeaks + s.bodyLaneMismatches + s.crossClientLeaks;
  if (s.crossTalkTotal !== crossTalkSum) throw new E2EValidationError('COUNT_MISMATCH', 'crossTalkTotal 与分项之和不一致');
  if (s.annotationChecksPassed + s.annotationChecksFailed <= 0 && summary.passed) {
    throw new E2EValidationError('NONZERO_RESIDUAL', '通过态必须包含标注几何检查');
  }

  const network = summary.network;
  if (!network || typeof network !== 'object') throw new E2EValidationError('INVALID_SCHEMA', 'network 缺失');
  requireNumber(network.hostViolations, 'network.hostViolations', { integer: true });
  requireNumber(network.nonLoopbackRequests, 'network.nonLoopbackRequests', { integer: true });
  requireNumber(network.cdpRequestsObserved, 'network.cdpRequestsObserved', { integer: true });
  if (!network.requestAudit || typeof network.requestAudit !== 'object') throw new E2EValidationError('INVALID_SCHEMA', 'network.requestAudit 缺失');
  for (const key of ['total', 'passed', 'failed', 'laneHeaderLeaks', 'clientHeaderLeaks', 'bodyLaneMismatches', 'crossClientLeaks']) {
    requireNumber(network.requestAudit[key], `network.requestAudit.${key}`, { integer: true });
  }
  if (!Array.isArray(network.requestAudit.unexpectedPaths) || !Array.isArray(network.requestAudit.missingRequiredPaths)) {
    throw new E2EValidationError('INVALID_SCHEMA', 'network.requestAudit 路径数组缺失');
  }
  if (network.hostViolations !== s.hostViolations) throw new E2EValidationError('COUNT_MISMATCH', 'network.hostViolations 与 summary 不一致');
  if (network.nonLoopbackRequests !== s.nonLoopbackRequests) throw new E2EValidationError('COUNT_MISMATCH', 'network.nonLoopbackRequests 与 summary 不一致');
  if (network.cdpRequestsObserved !== s.cdpRequestsObserved) throw new E2EValidationError('COUNT_MISMATCH', 'network.cdpRequestsObserved 与 summary 不一致');

  const cleanup = summary.cleanup;
  if (!cleanup || typeof cleanup !== 'object') throw new E2EValidationError('INVALID_SCHEMA', 'cleanup 缺失');
  if (!Array.isArray(cleanup.profiles) || cleanup.profiles.length !== 2) {
    throw new E2EValidationError('INVALID_SCHEMA', 'cleanup.profiles 必须包含两个 Profile');
  }
  requireBoolean(cleanup.serverClosed, 'cleanup.serverClosed');
  requireBoolean(cleanup.tempDirsRemoved, 'cleanup.tempDirsRemoved');
  requireNumber(cleanup.residualChromeProcesses, 'cleanup.residualChromeProcesses', { integer: true });
  if (!Array.isArray(cleanup.errors)) throw new E2EValidationError('INVALID_SCHEMA', 'cleanup.errors 必须是数组');
  let residualSum = 0;
  let allExited = true;
  let allRemoved = true;
  for (const profile of cleanup.profiles) {
    requireString(profile.name, 'cleanup.profiles[].name');
    requireBoolean(profile.exited, `cleanup.${profile.name}.exited`);
    requireBoolean(profile.dirRemoved, `cleanup.${profile.name}.dirRemoved`);
    requireBoolean(profile.forced, `cleanup.${profile.name}.forced`);
    requireNumber(profile.residualProcesses, `cleanup.${profile.name}.residualProcesses`, { integer: true });
    residualSum += profile.residualProcesses;
    if (!profile.exited) allExited = false;
    if (!profile.dirRemoved) allRemoved = false;
  }
  if (cleanup.residualChromeProcesses !== residualSum) throw new E2EValidationError('COUNT_MISMATCH', 'cleanup.residualChromeProcesses 与 Profile 之和不一致');
  if (cleanup.residualChromeProcesses !== s.residualChromeProcesses) throw new E2EValidationError('COUNT_MISMATCH', 'cleanup.residualChromeProcesses 与 summary 不一致');
  if (cleanup.serverClosed !== s.serverClosed) throw new E2EValidationError('COUNT_MISMATCH', 'cleanup.serverClosed 与 summary 不一致');
  if (cleanup.tempDirsRemoved !== s.tempDirsRemoved) throw new E2EValidationError('COUNT_MISMATCH', 'cleanup.tempDirsRemoved 与 summary 不一致');
  if (!cleanup.tempDirsRemoved && allRemoved) throw new E2EValidationError('COUNT_MISMATCH', 'cleanup.tempDirsRemoved 与 Profile 状态不一致');
  if (cleanup.tempDirsRemoved && !allRemoved) throw new E2EValidationError('COUNT_MISMATCH', 'cleanup.tempDirsRemoved 与 Profile 状态不一致');

  if (summary.passed) {
    if (config.loopbackOnly !== true) throw new E2EValidationError('NONZERO_RESIDUAL', '通过态必须声明 loopbackOnly');
    for (const key of ['realExtensionLoaded', 'realUserProfile', 'realDevice', 'externalNetwork', 'realModel']) {
      if (config[key] !== false) throw new E2EValidationError('NONZERO_RESIDUAL', `通过态不得启用 ${key}`);
    }
    for (const flag of REQUIRED_CHROME_FLAGS) {
      if (!config.chromeFlags.includes(flag)) throw new E2EValidationError('NONZERO_RESIDUAL', `缺少隔离 Chrome flag: ${flag}`);
    }
    for (const profile of config.profiles) {
      const runtimeProfile = summary.runtime.profiles.find(item => item.name === profile.name);
      if (!runtimeProfile) throw new E2EValidationError('INVALID_SCHEMA', `runtime 缺少 Profile: ${profile.name}`);
      if (!runtimeProfile.browserProduct) throw new E2EValidationError('INVALID_SCHEMA', `runtime Profile 缺少浏览器版本: ${profile.name}`);
    }
    requireString(summary.runtime.chromeProduct, 'runtime.chromeProduct');
    requireString(summary.runtime.chromeRevision, 'runtime.chromeRevision');
    if (summary.failures.length > 0 || failedIds.length > 0) throw new E2EValidationError('PASSED_MISMATCH', '通过态不得包含失败项');
    if (s.samplesCompleted !== s.samplesConfigured) throw new E2EValidationError('NONZERO_RESIDUAL', '通过态样本必须全部完成');
    if (summary.samples.length !== s.samplesConfigured) throw new E2EValidationError('COUNT_MISMATCH', '通过态 samples 数量必须等于 configured');
    if (summary.samples.some(sample => !sample.passed)) throw new E2EValidationError('NONZERO_RESIDUAL', '通过态不得包含失败样本');
    for (const key of [
      'nonLoopbackRequests', 'hostViolations',
      'laneHeaderLeaks', 'clientHeaderLeaks', 'bodyLaneMismatches', 'crossClientLeaks', 'crossTalkTotal',
      'requestAuditFailed', 'reconnectDuplicates',
      'annotationChecksFailed', 'consoleErrors', 'pageErrors', 'unexpectedFailedRequests',
      'residualChromeProcesses',
    ]) {
      if (s[key] !== 0) throw new E2EValidationError('NONZERO_RESIDUAL', `通过态 ${key} 必须为 0，收到: ${s[key]}`);
    }
    if (network.requestAudit.unexpectedPaths.length > 0) throw new E2EValidationError('NONZERO_RESIDUAL', '存在非预期路径请求');
    if (network.requestAudit.missingRequiredPaths.length > 0) throw new E2EValidationError('NONZERO_RESIDUAL', '缺少必需请求路径');
    if (cleanup.errors.length > 0) throw new E2EValidationError('NONZERO_RESIDUAL', '清理存在错误');
    if (!cleanup.serverClosed || !cleanup.tempDirsRemoved || !allExited || !allRemoved) {
      throw new E2EValidationError('NONZERO_RESIDUAL', '清理未完成');
    }
    if (!s.profilesRemoved || !s.serverClosed || !s.tempDirsRemoved) throw new E2EValidationError('NONZERO_RESIDUAL', '清理标志未全真');
    if (s.requestsObserved <= 0 || s.loopbackRequests <= 0 || s.cdpRequestsObserved <= 0) {
      throw new E2EValidationError('NONZERO_RESIDUAL', '通过态必须观测到回环请求');
    }
    if (s.requestAuditTotal <= 0 || s.requestAuditFailed !== 0) throw new E2EValidationError('NONZERO_RESIDUAL', '请求审计未通过');
    if (s.timeoutResponsesObserved <= 0 || s.timeoutRecovered <= 0) throw new E2EValidationError('NONZERO_RESIDUAL', '缺少超时模拟与恢复证据');
    if (s.expectedAbortedRequests <= 0) throw new E2EValidationError('NONZERO_RESIDUAL', '缺少超时中止请求证据');
    if (s.disconnectObserved <= 0 || s.reconnectRecovered <= 0) throw new E2EValidationError('NONZERO_RESIDUAL', '缺少断连重连证据');
    if (s.annotationChecksPassed <= 0) throw new E2EValidationError('NONZERO_RESIDUAL', '缺少标注几何检查');
    if (s.auditProgramIssuesBeforeFix <= 0 || s.auditVerifyResolvedAfterFix <= 0 || s.incomparableContextNotResolved <= 0) {
      throw new E2EValidationError('NONZERO_RESIDUAL', '缺少原位复验或不可比上下文证据');
    }
    if (s.residualChromeProcesses !== 0) throw new E2EValidationError('NONZERO_RESIDUAL', '存在残留浏览器进程');
  }
  if (network.requestAudit.total !== s.requestAuditTotal || network.requestAudit.passed !== s.requestAuditPassed || network.requestAudit.failed !== s.requestAuditFailed) {
    throw new E2EValidationError('COUNT_MISMATCH', 'network.requestAudit 计数与 summary 不一致');
  }
  for (const key of ['laneHeaderLeaks', 'clientHeaderLeaks', 'bodyLaneMismatches', 'crossClientLeaks']) {
    if (network.requestAudit[key] !== s[key]) throw new E2EValidationError('COUNT_MISMATCH', `network.requestAudit.${key} 与 summary 不一致`);
  }
  if (s.samplesCompleted > s.samplesConfigured) throw new E2EValidationError('COUNT_MISMATCH', 'samplesCompleted 超过 configured');
  if (summary.samples.length !== s.samplesCompleted) throw new E2EValidationError('COUNT_MISMATCH', 'samples 数组长度与 samplesCompleted 不一致');
  return true;
}

export function computeExitCode(summary) {
  try {
    validateSummary(summary);
  } catch {
    return 1;
  }
  return summary.passed ? 0 : 1;
}

/* ---------------------------------------------------------------------------
 * CDP 页面操作与几何断言
 * ------------------------------------------------------------------------- */

function createPage({ browserCdp, sessionId, spec, timeoutMs, phone }) {
  const page = {
    browserCdp,
    sessionId,
    spec,
    timeoutMs,
    phone,
    async send(method, params = {}, callTimeoutMs = timeoutMs) {
      return browserCdp.send(method, params, sessionId, callTimeoutMs);
    },
    async evaluate(expression, callTimeoutMs = timeoutMs) {
      const response = await browserCdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      }, sessionId, callTimeoutMs);
      if (response?.exceptionDetails) {
        const description = response.exceptionDetails.exception?.description
          || response.exceptionDetails.text
          || 'Runtime.evaluate 失败';
        throw new Error(`页面脚本执行失败：${description}`);
      }
      return response?.result?.value;
    },
    async waitFor(expression, { label = expression, waitTimeoutMs = timeoutMs, intervalMs = 50 } = {}) {
      const deadline = Date.now() + waitTimeoutMs;
      let last;
      while (Date.now() < deadline) {
        try {
          last = await page.evaluate(expression, Math.min(waitTimeoutMs, 5000));
          if (last) return last;
        } catch (error) {
          last = `error: ${cleanError(error)}`;
        }
        await delay(intervalMs);
      }
      throw new Error(`等待页面条件超时（${label}）：${JSON.stringify(last)}`);
    },
  };
  return page;
}

function attachTelemetry({ browserCdp, sessionId, profileName }) {
  const telemetry = {
    profileName,
    requests: [],
    failedRequests: [],
    consoleErrors: [],
    pageErrors: [],
    classifications: { loopback: 0, 'non-network': 0, unexpected: [] },
  };
  browserCdp.on('Network.requestWillBeSent', message => {
    if (message.sessionId !== sessionId) return;
    const url = message.params?.request?.url;
    if (!url) return;
    const cls = classifyNetworkUrl(url);
    if (cls === 'unexpected') telemetry.classifications.unexpected.push(url);
    else telemetry.classifications[cls] += 1;
    telemetry.requests.push({
      id: message.params?.requestId || null,
      url,
      method: message.params?.request?.method || null,
      type: message.params?.type || null,
      cls,
    });
  });
  browserCdp.on('Network.loadingFailed', message => {
    if (message.sessionId !== sessionId) return;
    telemetry.failedRequests.push({
      requestId: message.params?.requestId || null,
      errorText: message.params?.errorText || null,
      canceled: !!message.params?.canceled,
    });
  });
  browserCdp.on('Runtime.exceptionThrown', message => {
    if (message.sessionId !== sessionId) return;
    telemetry.pageErrors.push(message.params?.exceptionDetails?.text || 'exception');
  });
  browserCdp.on('Runtime.consoleAPICalled', message => {
    if (message.sessionId !== sessionId) return;
    if (message.params?.type !== 'error') return;
    const text = (message.params?.args || []).map(arg => arg.value ?? arg.description ?? '').join(' ');
    telemetry.consoleErrors.push(text || 'console.error');
  });
  return telemetry;
}

async function applyViewport(page, { mode, width, height, dpr = 1 }) {
  const landscape = width > height;
  if (mode === 'mobile') {
    if (!page.phone) throw new Error('移动 Profile 缺少隔离手机 UA 配置');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      mobile: true,
      deviceScaleFactor: dpr,
      screenWidth: width,
      screenHeight: height,
      screenOrientation: { type: landscape ? 'landscapePrimary' : 'portraitPrimary', angle: landscape ? 90 : 0 },
    });
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await page.send('Emulation.setUserAgentOverride', {
      userAgent: page.phone.userAgent,
      platform: page.phone.platform,
      userAgentMetadata: page.phone.userAgentMetadata,
    });
  } else {
    await page.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      mobile: false,
      deviceScaleFactor: dpr,
    });
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  }
  page.spec.width = width;
  page.spec.height = height;
  page.spec.dpr = dpr;
}

function chromeMajor(versionInfo) {
  const match = /Chrome\/(\d+)/.exec(versionInfo?.Browser || '');
  return match ? match[1] : '158';
}

async function launchProfile({ browserPath, baseUrl, spec, timeoutMs }) {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), `aap-mlane-${spec.name}-`));
  const runtime = {
    name: spec.name,
    clientId: spec.clientId,
    lane: spec.lane,
    viewportMode: spec.mode,
    browserProduct: null,
    browserRevision: null,
    protocolVersion: null,
    browserUserAgent: null,
    profileDir,
    profileDirRemoved: false,
    pid: null,
  };
  let chromeProc = null;
  let browserCdp = null;
  let telemetry = null;
  const stderr = { text: '' };
  try {
    chromeProc = spawn(browserPath, buildIsolatedChromeArgs(profileDir, { windowSize: `${spec.startWidth},${spec.startHeight}` }), {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    runtime.pid = chromeProc.pid ?? null;
    chromeProc.stderr?.on('data', chunk => {
      stderr.text = (stderr.text + String(chunk)).slice(-4000);
    });
    const versionInfo = await waitForDebugEndpoint(profileDir, chromeProc, timeoutMs, () => stderr.text.trim());
    runtime.browserProduct = versionInfo.Browser || null;
    runtime.browserRevision = versionInfo['Protocol-Version'] ? `protocol-${versionInfo['Protocol-Version']}` : null;
    runtime.protocolVersion = versionInfo['Protocol-Version'] || null;
    browserCdp = new CdpClient(versionInfo.webSocketDebuggerUrl);
    await browserCdp.ready;
    const created = await browserCdp.send('Target.createTarget', { url: 'about:blank', background: false }, undefined, timeoutMs);
    const attached = await browserCdp.send('Target.attachToTarget', { targetId: created.targetId, flatten: true }, undefined, timeoutMs);
    const sessionId = attached.sessionId;
    const phone = spec.mode === 'mobile' ? isolatedPhone('android', chromeMajor(versionInfo)) : null;
    const page = createPage({ browserCdp, sessionId, spec, timeoutMs, phone });
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Network.enable');
    telemetry = attachTelemetry({ browserCdp, sessionId, profileName: spec.name });
    await applyViewport(page, { mode: spec.mode, width: spec.startWidth, height: spec.startHeight, dpr: spec.dpr });
    const url = `${baseUrl}/?client=${encodeURIComponent(spec.clientId)}&lane=${encodeURIComponent(spec.lane)}`;
    await page.send('Page.navigate', { url });
    await page.waitFor('window.__LANE_READY__ === true && document.readyState === "complete"', { label: `${spec.name} 页面就绪` });
    runtime.browserUserAgent = await page.evaluate('navigator.userAgent');
    return { spec, profileDir, chromeProc, browserCdp, sessionId, page, telemetry, runtime, stderr };
  } catch (error) {
    const cleanup = await cleanupResources({ browserCdp, chromeProc, server: null, profileDir, telemetry });
    runtime.profileDirRemoved = cleanup.profileRemoved;
    throw new Error(`启动隔离 Profile ${spec.name} 失败：${cleanError(error)}`);
  }
}

async function pageClickAt(page, x, y) {
  if (page.spec.mode === 'mobile') {
    await page.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }],
    });
    await delay(30);
    await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  }
  await delay(40);
}

function measureElement(page, selector) {
  return page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return {
      x: r.x + r.width / 2,
      y: r.y + r.height / 2,
      left: r.x, top: r.y, width: r.width, height: r.height,
      visible: r.width > 0 && r.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && (!el.checkVisibility || el.checkVisibility({ checkVisibilityCSS: true })),
      innerWidth, innerHeight,
      scrollY: window.scrollY,
    };
  })()`);
}

async function elementCenter(page, selector) {
  let info = await measureElement(page, selector);
  if (!info || !info.visible) throw new Error(`目标不可点击或不可见：${selector}`);
  if (info.x < 0 || info.y < 0 || info.x > info.innerWidth || info.y > info.innerHeight) {
    // Chrome scroll anchoring / layout shift can move the target out of the
    // viewport between clicks. Bring it back deterministically before clicking.
    await page.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center', inline: 'nearest' });
      return true;
    })()`);
    await delay(80);
    info = await measureElement(page, selector);
    if (!info || !info.visible) throw new Error(`目标不可点击或不可见：${selector}`);
    if (info.x < 0 || info.y < 0 || info.x > info.innerWidth || info.y > info.innerHeight) {
      throw new Error(`目标不在当前视口内：${selector} ${JSON.stringify(info)}`);
    }
  }
  return info;
}

async function clickElement(page, selector) {
  const info = await elementCenter(page, selector);
  await pageClickAt(page, info.x, info.y);
  return info;
}

async function selectLane(page, lane) {
  await clickElement(page, `#tab-${lane}`);
  await page.waitFor(
    `document.body.dataset.activeLane === ${JSON.stringify(lane)} && document.getElementById(${JSON.stringify(`tab-${lane}`)}).getAttribute('aria-selected') === 'true' && !document.getElementById(${JSON.stringify(`${lane}-panel`)}).hidden`,
    { label: `激活 ${lane}` },
  );
}

async function eventStats(page) {
  return page.evaluate(`(() => {
    const items = Array.from(document.querySelectorAll('#events li')).map(li => ({
      eventId: li.dataset.eventId,
      client: li.dataset.client,
      lane: li.dataset.lane,
      action: li.dataset.action,
      delivered: li.dataset.delivered,
    }));
    return { items, delivered: items.filter(item => item.delivered === 'true').length, pending: Number(document.body.dataset.pending || 0) };
  })()`);
}

async function clickActionAndWaitDelivered(page, selector) {
  const before = await eventStats(page);
  await clickElement(page, selector);
  await page.waitFor(
    `document.querySelectorAll('#events li[data-delivered="true"]').length > ${before.delivered}`,
    { label: `点击 ${selector} 后事件送达` },
  );
  const after = await eventStats(page);
  const beforeIds = new Set(before.items.map(item => item.eventId));
  const added = after.items.filter(item => !beforeIds.has(item.eventId));
  return { before, after, added };
}

async function laneSnapshot(page) {
  return page.evaluate(`(() => {
    const diag = window.__LANE_DIAG__();
    return {
      clientId: diag.clientId,
      ownLane: diag.ownLane,
      activeLane: diag.activeLane,
      connected: diag.connected,
      lastSeq: diag.lastSeq,
      eventCount: diag.eventCount,
      deliveredCount: diag.deliveredCount,
      pendingCount: diag.pendingCount,
      crossTalkViolations: diag.crossTalkViolations,
      foreignEventCount: diag.foreignEventCount,
      apiState: diag.apiState,
      apiMessage: document.getElementById('api-message').textContent,
      connText: document.getElementById('conn-state').textContent,
      scrollX: diag.scrollX,
      scrollY: diag.scrollY,
      innerWidth: diag.innerWidth,
      innerHeight: diag.innerHeight,
      dpr: diag.dpr,
      visualScale: diag.visualScale,
      screen: diag.screen,
      orientation: diag.orientation,
      clientBadge: document.getElementById('client-label').textContent,
      itemsA: Array.from(document.querySelectorAll('#lane-a-items li')).map(li => li.textContent),
      itemsB: Array.from(document.querySelectorAll('#lane-b-items li')).map(li => li.textContent),
      localStorageKeys: diag.localStorageKeys,
      localStorageText: diag.localStorageText,
      eventIds: Array.from(document.querySelectorAll('#events li')).map(li => li.dataset.eventId),
      eventClients: Array.from(new Set(Array.from(document.querySelectorAll('#events li')).map(li => li.dataset.client))),
      fixTargetHeight: document.getElementById('lane-b-fix-target').getBoundingClientRect().height,
      fixTargetFixed: document.getElementById('lane-b-fix-target').getAttribute('data-fixed'),
    };
  })()`);
}

async function annotationGeometry(page, selector) {
  return page.evaluate(`(() => {
    const target = document.querySelector(${JSON.stringify(selector)});
    const root = document.getElementById(${JSON.stringify(ANNOTATE_CONTAINER_ID)});
    if (!target || !root) return { ok: false, reason: 'missing_target_or_root' };
    const tr = target.getBoundingClientRect();
    const boxEl = root.querySelector('[data-aap-severity]');
    if (!boxEl) return { ok: false, reason: 'missing_annotation_box' };
    const br = boxEl.getBoundingClientRect();
    const cs = getComputedStyle(boxEl);
    const rcs = getComputedStyle(root);
    const labelEl = root.querySelector('[data-aap-label]');
    const lr = labelEl ? labelEl.getBoundingClientRect() : null;
    const vv = window.visualViewport;
    const vvBounds = vv ? { left: vv.offsetLeft, top: vv.offsetTop, width: vv.width, height: vv.height, scale: vv.scale } : null;
    const labelVisible = labelEl ? getComputedStyle(labelEl).display !== 'none' : false;
    const labelInViewport = !!labelEl && labelVisible && !!vvBounds
      && lr.left >= vvBounds.left - 1.5 && lr.right <= vvBounds.left + vvBounds.width + 1.5
      && lr.top >= vvBounds.top - 1.5 && lr.bottom <= vvBounds.top + vvBounds.height + 1.5;
    const targetVisible = tr.width > 0 && tr.height > 0;
    const deltas = {
      dx: Math.abs(br.left - (tr.left - 2)),
      dy: Math.abs(br.top - (tr.top - 2)),
      dw: Math.abs(br.width - (tr.width + 4)),
      dh: Math.abs(br.height - (tr.height + 4)),
    };
    const boxVisible = cs.display !== 'none';
    return {
      ok: targetVisible && boxVisible && deltas.dx <= 1.5 && deltas.dy <= 1.5 && deltas.dw <= 1.5 && deltas.dh <= 1.5 && labelInViewport,
      target: { x: tr.x, y: tr.y, width: tr.width, height: tr.height },
      box: { x: br.x, y: br.y, width: br.width, height: br.height },
      deltas,
      label: lr ? { x: lr.x, y: lr.y, width: lr.width, height: lr.height } : null,
      labelVisible,
      labelInViewport,
      boxVisible,
      rootStyle: { position: rcs.position, pointerEvents: rcs.pointerEvents, zIndex: rcs.zIndex },
      visualViewport: vvBounds,
      scroll: { x: window.scrollX, y: window.scrollY },
      inner: { width: window.innerWidth, height: window.innerHeight },
    };
  })()`);
}

async function annotationBoxDisplay(page) {
  return page.evaluate(`(() => {
    const root = document.getElementById(${JSON.stringify(ANNOTATE_CONTAINER_ID)});
    if (!root) return { root: false };
    const box = root.querySelector('[data-aap-severity]');
    const label = root.querySelector('[data-aap-label]');
    return {
      root: true,
      boxDisplay: box ? getComputedStyle(box).display : null,
      labelDisplay: label ? getComputedStyle(label).display : null,
    };
  })()`);
}

async function renderAnnotation(page, selector, label, severity = 'bug') {
  const payload = {
    containerId: ANNOTATE_CONTAINER_ID,
    items: [{ selector, label, severity }],
    styles: SEVERITY_STYLES,
  };
  return page.evaluate(`(${renderAnnotationsInPage.toString()})(${JSON.stringify(payload)})`);
}

function refreshAnnotations(page) {
  return page.evaluate(`(() => {
    const root = document.getElementById(${JSON.stringify(ANNOTATE_CONTAINER_ID)});
    if (root && typeof root.__aapRefresh === 'function') { root.__aapRefresh(); return true; }
    return false;
  })()`);
}

async function viewportMetrics(page) {
  return page.evaluate(`({
    innerWidth, innerHeight, dpr: devicePixelRatio,
    scrollX, scrollY,
    scrollHeight: document.documentElement.scrollHeight,
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
    screen: { width: screen.width, height: screen.height },
    orientation: screen.orientation ? screen.orientation.type : null,
    visualViewport: visualViewport ? { width: visualViewport.width, height: visualViewport.height, scale: visualViewport.scale, offsetLeft: visualViewport.offsetLeft, offsetTop: visualViewport.offsetTop } : null,
    maxTouchPoints: navigator.maxTouchPoints,
    coarse: matchMedia('(pointer: coarse)').matches,
    hover: matchMedia('(hover: hover)').matches,
    ua: navigator.userAgent,
    metaViewport: document.querySelector('meta[name="viewport"]')?.content || null,
  })`);
}

function phoneViewportFor(page, width, height, dpr) {
  return {
    width,
    height,
    mobile: true,
    deviceScaleFactor: dpr,
    mobilePlatform: 'android',
  };
}

async function runAudit(page, op, payload) {
  return page.evaluate(`(${reviewAudit.toString()})(${JSON.stringify({ op, ...payload })})`);
}

function countChromeProcessesByMarker(marker) {
  if (!marker || process.platform !== 'win32') return { count: 0, pids: [], supported: false };
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    `$procs = Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe'"`,
    `$hit = @($procs | Where-Object { $_.CommandLine -like '*${marker.replace(/'/g, "''")}*' } | Select-Object -ExpandProperty ProcessId)`,
    'ConvertTo-Json -InputObject $hit -Compress',
  ].join('; ');
  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    }).trim();
    const parsed = output ? JSON.parse(output) : [];
    const pids = (Array.isArray(parsed) ? parsed : [parsed]).map(Number).filter(Number.isInteger);
    return { count: pids.length, pids, supported: true };
  } catch (error) {
    return { count: 0, pids: [], supported: false, error: cleanError(error) };
  }
}

/* ---------------------------------------------------------------------------
 * 样本执行
 * ------------------------------------------------------------------------- */

function makeProfilesConfig(options) {
  return [
    {
      name: 'profile-a',
      clientId: 'client-a',
      lane: 'lane-a',
      mode: 'desktop',
      viewportMode: 'desktop',
      startWidth: 1440,
      startHeight: 900,
      width: 1440,
      height: 900,
      dpr: 1,
      apiBehavior: 'loopback-ok',
    },
    {
      name: 'profile-b',
      clientId: 'client-b',
      lane: 'lane-b',
      mode: 'mobile',
      viewportMode: 'mobile',
      startWidth: 390,
      startHeight: 844,
      width: 390,
      height: 844,
      dpr: 2,
      apiBehavior: 'timeout-simulated',
    },
  ];
}

async function runSample({ browserPath, options, sampleIndex, profilesTemplate }) {
  const sampleStarted = performance.now();
  const results = new Map();
  const failures = [];
  const stats = {
    requestsObserved: 0,
    loopbackRequests: 0,
    nonLoopbackRequests: 0,
    hostViolations: 0,
    cdpRequestsObserved: 0,
    requestAuditTotal: 0,
    requestAuditPassed: 0,
    requestAuditFailed: 0,
    laneHeaderLeaks: 0,
    clientHeaderLeaks: 0,
    bodyLaneMismatches: 0,
    crossClientLeaks: 0,
    timeoutResponsesObserved: 0,
    timeoutRecovered: 0,
    disconnectObserved: 0,
    reconnectRecovered: 0,
    reconnectDuplicates: 0,
    annotationChecksPassed: 0,
    annotationChecksFailed: 0,
    auditProgramIssuesBeforeFix: 0,
    auditVerifyResolvedAfterFix: 0,
    incomparableContextNotResolved: 0,
    consoleErrors: 0,
    pageErrors: 0,
    unexpectedFailedRequests: 0,
    expectedAbortedRequests: 0,
  };
  let fixture = null;
  let serverInfo = null;
  let plan = null;
  let profileRuns = [];
  let cleanup = {
    profiles: profilesTemplate.map(item => ({
      name: item.name,
      exited: false,
      dirRemoved: false,
      forced: false,
      residualProcesses: 0,
    })),
    serverClosed: false,
    tempDirsRemoved: false,
    residualChromeProcesses: 0,
    errors: [],
  };
  let networkAudit = null;
  let fatalError = null;
  let fatalErrorCode = null;
  let sampleFailure = null;
  let runtimeProfiles = profilesTemplate.map(item => ({
    name: item.name,
    clientId: item.clientId,
    lane: item.lane,
    viewportMode: item.viewportMode,
    browserProduct: null,
  }));
  let runtimeVersion = null;
  let auditInfo = { issues: [], selectedIssue: null };

  const invariantMeta = new Map(INVARIANT_CATALOG.map(item => [item.id, item]));
  const recordInvariant = async (id, fn) => {
    const meta = invariantMeta.get(id);
    assert.ok(meta, `未知 invariant: ${id}`);
    try {
      const evidence = await fn();
      results.set(id, { id, caseId: meta.caseId, passed: true, evidence: compactEvidence(evidence ?? { ok: true }) });
      return true;
    } catch (error) {
      const message = cleanError(error);
      results.set(id, { id, caseId: meta.caseId, passed: false, error: message });
      failures.push(`${id}: ${message}`);
      return false;
    }
  };

  const allInvariants = () => INVARIANT_CATALOG.map(meta => results.get(meta.id) || ({
    id: meta.id,
    caseId: meta.caseId,
    passed: false,
    error: fatalError ? `未执行（fatalError）：${fatalError}` : '未执行',
  }));

  try {
    fixture = createLaneFixtureServer({ timeoutClients: ['client-b'], timeoutDelayMs: DEFAULT_TIMEOUT_DELAY_MS });
    serverInfo = await fixture.listen(options.port, '127.0.0.1');
    plan = {
      expectedHost: `127.0.0.1:${serverInfo.port}`,
      clients: { 'client-a': { lane: 'lane-a' }, 'client-b': { lane: 'lane-b' } },
      lanes: [...LANES],
      requiredPaths: ['/', '/api/state', '/api/event', '/api/stream'],
    };

    const profiles = profilesTemplate.map(spec => ({ ...spec }));
    const launched = await Promise.allSettled(profiles.map(spec => launchProfile({
      browserPath,
      baseUrl: serverInfo.baseUrl,
      spec,
      timeoutMs: options.timeoutMs,
    })));
    profileRuns = launched.filter(item => item.status === 'fulfilled').map(item => item.value);
    const rejected = launched.find(item => item.status === 'rejected');
    if (rejected) throw rejected.reason;
    runtimeProfiles = profileRuns.map(run => ({
      name: run.runtime.name,
      clientId: run.runtime.clientId,
      lane: run.runtime.lane,
      viewportMode: run.runtime.viewportMode,
      browserProduct: run.runtime.browserProduct,
    }));
    runtimeVersion = {
      chromeProduct: profileRuns[0]?.runtime.browserProduct || null,
      chromeRevision: profileRuns[0]?.runtime.browserRevision || null,
      protocolVersion: profileRuns[0]?.runtime.protocolVersion || null,
    };
    const runA = profileRuns.find(run => run.spec.clientId === 'client-a');
    const runB = profileRuns.find(run => run.spec.clientId === 'client-b');
    const pageA = runA.page;
    const pageB = runB.page;

    await pageA.waitFor('document.getElementById("api-state").dataset.state === "ready"', { label: 'profile-a 回环接口就绪' });
    await pageB.waitFor('document.getElementById("api-state").dataset.state === "error"', { label: 'profile-b 超时错误态' });
    await pageA.waitFor('document.getElementById("conn-state").textContent === "connected"', { label: 'profile-a SSE 连接' });
    await pageB.waitFor('document.getElementById("conn-state").textContent === "connected"', { label: 'profile-b SSE 连接' });
    stats.annotationChecksPassed += 0;

    await recordInvariant('hub.fixture_ready_both_profiles', async () => {
      const snapA = await laneSnapshot(pageA);
      const snapB = await laneSnapshot(pageB);
      assert.equal(snapA.clientId, 'client-a');
      assert.equal(snapA.clientBadge, 'client-a');
      assert.equal(snapA.ownLane, 'lane-a');
      assert.equal(snapA.activeLane, 'lane-a');
      assert.equal(snapB.clientId, 'client-b');
      assert.equal(snapB.clientBadge, 'client-b');
      assert.equal(snapB.ownLane, 'lane-b');
      assert.equal(snapB.activeLane, 'lane-b');
      assert.ok(runA.profileDir && runB.profileDir && runA.profileDir !== runB.profileDir, '两个临时 Profile 目录必须独立');
      assert.ok(runA.runtime.pid && runB.runtime.pid && runA.runtime.pid !== runB.runtime.pid, '两个浏览器进程必须独立');
      for (const arg of buildIsolatedChromeArgs(runA.profileDir, { windowSize: '1440,900' })) {
        if (['--headless=new', '--disable-extensions', '--no-proxy-server'].includes(arg)) assert.ok(arg.length > 0);
      }
      const argsA = runA.chromeProc.spawnargs || [];
      assert.ok(argsA.includes('--headless=new'), '必须使用 headless=new');
      assert.ok(argsA.includes('--disable-extensions'), '必须禁用扩展');
      assert.ok(argsA.includes(`--user-data-dir=${runA.profileDir}`), '必须使用独立临时 profile');
      assert.ok(argsA.some(arg => arg.startsWith('--host-resolver-rules=') && arg.includes('EXCLUDE 127.0.0.1')), '必须限制为回环 DNS');
      assert.equal(snapA.foreignEventCount, 0);
      assert.equal(snapB.foreignEventCount, 0);
      return {
        profileA: { dir: runA.profileDir, pid: runA.runtime.pid, product: runA.runtime.browserProduct },
        profileB: { dir: runB.profileDir, pid: runB.runtime.pid, product: runB.runtime.browserProduct },
        args: argsA.filter(arg => arg.startsWith('--headless') || arg.startsWith('--disable-extensions') || arg.startsWith('--host-resolver-rules') || arg.startsWith('--user-data-dir')),
      };
    });

    await recordInvariant('conc.two_profiles_loopback_and_timeout', async () => {
      const snapA = await laneSnapshot(pageA);
      const snapB = await laneSnapshot(pageB);
      assert.equal(snapA.apiState, 'ready');
      assert.match(snapA.apiMessage, /已连接回环测试后端/);
      assert.equal(snapA.itemsA.length, 2);
      assert.ok(snapA.itemsA.every(item => item.includes('client-a / lane-a')));
      assert.equal(snapA.itemsB.length, 0);
      assert.equal(snapB.apiState, 'error');
      assert.match(snapB.apiMessage, /接口超时（模拟）/);
      assert.match(snapB.apiMessage, /client-b/);
      assert.equal(snapB.itemsB.length, 0);
      const htmlA = await pageA.evaluate('document.documentElement.outerHTML');
      const htmlB = await pageB.evaluate('document.documentElement.outerHTML');
      assert.ok(!htmlA.includes('client-b'), 'profile-a 页面不得出现 client-b 账号标记');
      assert.ok(!htmlB.includes('client-a'), 'profile-b 页面不得出现 client-a 账号标记');
      const timeoutRequests = fixture.state.requests.filter(item => item.path === '/api/state' && item.clientId === 'client-b');
      assert.ok(timeoutRequests.length >= 1);
      assert.equal(timeoutRequests[0].timedOut, true);
      assert.ok(['aborted', 'timeout_pending'].includes(timeoutRequests[0].outcome), `timeout request outcome=${timeoutRequests[0].outcome}`);
      stats.timeoutResponsesObserved += timeoutRequests.filter(item => item.timedOut).length;
      const okRequests = fixture.state.requests.filter(item => item.path === '/api/state' && item.clientId === 'client-a');
      assert.ok(okRequests.length >= 1 && okRequests.every(item => item.outcome === 'ok'));
      return {
        profileA: { apiState: snapA.apiState, items: snapA.itemsA, itemsB: snapA.itemsB },
        profileB: { apiState: snapB.apiState, message: snapB.apiMessage, itemsB: snapB.itemsB },
        timeoutRequest: { seq: timeoutRequests[0].seq, timedOut: timeoutRequests[0].timedOut, outcome: timeoutRequests[0].outcome },
      };
    });

    await recordInvariant('conc.timeout_error_visible_and_retry_recovers', async () => {
      const retryVisible = await pageB.evaluate('!document.getElementById("retry-state").hidden');
      assert.equal(retryVisible, true, '超时态必须显示重试按钮');
      fixture.setTimeoutForClient('client-b', false);
      await clickElement(pageB, '#retry-state');
      await pageB.waitFor('document.getElementById("api-state").dataset.state === "ready"', { label: 'profile-b 重试后 ready' });
      const snapB = await laneSnapshot(pageB);
      assert.equal(snapB.apiState, 'ready');
      assert.equal(snapB.itemsB.length, 2);
      assert.ok(snapB.itemsB.every(item => item.includes('client-b / lane-b')));
      const stateRequestsB = fixture.state.requests.filter(item => item.path === '/api/state' && item.clientId === 'client-b');
      assert.ok(stateRequestsB.length >= 2);
      assert.equal(stateRequestsB[stateRequestsB.length - 1].outcome, 'ok');
      stats.timeoutRecovered += 1;
      return { retryVisible, apiState: snapB.apiState, message: snapB.apiMessage, items: snapB.itemsB, requests: stateRequestsB.map(item => ({ seq: item.seq, timedOut: item.timedOut, outcome: item.outcome, status: item.status })) };
    });

    // 标注层与多泳道面板同时显示。
    const placedA = await renderAnnotation(pageA, '#lane-a-action', '泳道 A 主按钮', 'bug');
    const placedB = await renderAnnotation(pageB, '#lane-b-action', '泳道 B 主按钮', 'bug');
    assert.equal(placedA.missing.length, 0, JSON.stringify(placedA.missing));
    assert.equal(placedB.missing.length, 0, JSON.stringify(placedB.missing));
    assert.equal(placedA.placed.length, 1);
    assert.equal(placedB.placed.length, 1);

    await recordInvariant('hub.overlay_visible_through_click', async () => {
      const beforeA = await laneSnapshot(pageA);
      const beforeB = await laneSnapshot(pageB);
      const hitInfoA = await pageA.evaluate(`(() => {
        const el = document.getElementById('lane-a-action');
        const r = el.getBoundingClientRect();
        const x = r.x + r.width / 2;
        const y = r.y + r.height / 2;
        const top = document.elementFromPoint(x, y);
        const list = document.elementsFromPoint(x, y);
        return { topId: top ? top.id : null, targetHit: !!top && (top === el || el.contains(top)), overlayVisible: !!document.getElementById(${JSON.stringify(ANNOTATE_CONTAINER_ID)}) };
      })()`);
      const hitInfoB = await pageB.evaluate(`(() => {
        const el = document.getElementById('lane-b-action');
        const r = el.getBoundingClientRect();
        const x = r.x + r.width / 2;
        const y = r.y + r.height / 2;
        const top = document.elementFromPoint(x, y);
        return { topId: top ? top.id : null, targetHit: !!top && (top === el || el.contains(top)), overlayVisible: !!document.getElementById(${JSON.stringify(ANNOTATE_CONTAINER_ID)}) };
      })()`);
      assert.equal(hitInfoA.overlayVisible, true);
      assert.equal(hitInfoB.overlayVisible, true);
      assert.equal(hitInfoA.targetHit, true, `profile-a 点击被遮挡: ${JSON.stringify(hitInfoA)}`);
      assert.equal(hitInfoB.targetHit, true, `profile-b 点击被遮挡: ${JSON.stringify(hitInfoB)}`);
      const clickA = await clickActionAndWaitDelivered(pageA, '#lane-a-action');
      const clickB = await clickActionAndWaitDelivered(pageB, '#lane-b-action');
      assert.equal(clickA.added.length, 1);
      assert.equal(clickB.added.length, 1);
      assert.equal(clickA.added[0].client, 'client-a');
      assert.equal(clickA.added[0].lane, 'lane-a');
      assert.equal(clickB.added[0].client, 'client-b');
      assert.equal(clickB.added[0].lane, 'lane-b');
      const geoA = await annotationGeometry(pageA, '#lane-a-action');
      const geoB = await annotationGeometry(pageB, '#lane-b-action');
      assert.equal(geoA.rootStyle.pointerEvents, 'none');
      assert.equal(geoA.rootStyle.position, 'fixed');
      assert.equal(geoB.rootStyle.pointerEvents, 'none');
      assert.ok(geoA.ok, JSON.stringify(geoA));
      assert.ok(geoB.ok, JSON.stringify(geoB));
      stats.annotationChecksPassed += 2;
      return { hitInfoA, hitInfoB, addedA: clickA.added, addedB: clickB.added, geoA, geoB, eventCountBefore: { a: beforeA.eventCount, b: beforeB.eventCount } };
    });

    await recordInvariant('hub.lane_switch_routes_headers', async () => {
      const beforeRequests = fixture.state.requests.length;
      const resultsOut = {};
      for (const [page, otherLane, ownLane, otherSelector] of [
        [pageA, 'lane-b', 'lane-a', '#lane-b-action'],
        [pageB, 'lane-a', 'lane-b', '#lane-a-action'],
      ]) {
        await selectLane(page, otherLane);
        const panelState = await page.evaluate(`({ aHidden: document.getElementById('lane-a-panel').hidden, bHidden: document.getElementById('lane-b-panel').hidden, active: document.body.dataset.activeLane })`);
        assert.equal(panelState.aHidden, otherLane !== 'lane-a');
        assert.equal(panelState.bHidden, otherLane !== 'lane-b');
        const clickOther = await clickActionAndWaitDelivered(page, otherSelector);
        assert.equal(clickOther.added.length, 1);
        assert.equal(clickOther.added[0].lane, otherLane);
        assert.equal(clickOther.added[0].client, page.spec.clientId);
        await selectLane(page, ownLane);
        const ownSelector = `#${ownLane}-action`;
        const clickOwn = await clickActionAndWaitDelivered(page, ownSelector);
        assert.equal(clickOwn.added[0].lane, ownLane);
        assert.equal(clickOwn.added[0].client, page.spec.clientId);
        resultsOut[page.spec.clientId] = { otherLane, ownLane, added: [clickOther.added[0], clickOwn.added[0]] };
      }
      const newRequests = fixture.state.requests.slice(beforeRequests).filter(item => item.path === '/api/event');
      assert.equal(newRequests.length, 4, `预期 4 条事件请求，实际 ${newRequests.length}`);
      for (const request of newRequests) {
        assert.equal(request.outcome, 'ok');
        assert.equal(request.headerLane, request.body?.lane);
        assert.equal(request.headerClientId, request.body?.clientId);
        assert.equal(request.body?.clientId, request.clientId);
      }
      const laneBByA = newRequests.find(item => item.clientId === 'client-a' && item.lane === 'lane-b');
      const laneAByB = newRequests.find(item => item.clientId === 'client-b' && item.lane === 'lane-a');
      assert.ok(laneBByA && laneAByB, '必须观察到跨泳道点击携带对应 lane 头');
      return {
        results: resultsOut,
        requests: newRequests.map(item => ({ seq: item.seq, clientId: item.clientId, lane: item.lane, headerClientId: item.headerClientId, headerLane: item.headerLane, body: item.body, outcome: item.outcome })),
      };
    });

    await recordInvariant('hub.overlay_target_hidden_restored', async () => {
      const checks = {};
      for (const [page, targetSelector, otherLane, ownLane] of [
        [pageA, '#lane-a-action', 'lane-b', 'lane-a'],
        [pageB, '#lane-b-action', 'lane-a', 'lane-b'],
      ]) {
        await selectLane(page, otherLane);
        await refreshAnnotations(page);
        const hidden = await annotationBoxDisplay(page);
        assert.equal(hidden.root, true);
        assert.equal(hidden.boxDisplay, 'none', `${page.spec.clientId} 目标隐藏时标注框应隐藏`);
        assert.equal(hidden.labelDisplay, 'none');
        await selectLane(page, ownLane);
        await refreshAnnotations(page);
        const geo = await annotationGeometry(page, targetSelector);
        assert.ok(geo.ok, JSON.stringify(geo));
        checks[page.spec.clientId] = { hidden, restored: { ok: geo.ok, target: geo.target, box: geo.box, deltas: geo.deltas } };
      }
      stats.annotationChecksPassed += 2;
      return checks;
    });

    await recordInvariant('geo.scroll_overlay_aligned', async () => {
      const out = {};
      for (const [page, selector, scrollY] of [
        [pageA, '#lane-a-action', 120],
        [pageB, '#lane-b-action', 80],
      ]) {
        await page.evaluate('window.scrollTo(0, 0); true');
        await delay(80);
        await refreshAnnotations(page);
        const beforeState = await laneSnapshot(page);
        const beforeGeo = await annotationGeometry(page, selector);
        assert.ok(beforeGeo.ok, JSON.stringify(beforeGeo));
        const maxScroll = await page.evaluate('document.documentElement.scrollHeight - window.innerHeight');
        assert.ok(maxScroll >= scrollY, `${page.spec.clientId} 页面可滚动高度不足: ${maxScroll}`);
        await page.evaluate(`window.scrollTo(0, ${scrollY}); true`);
        await page.waitFor(`Math.abs(window.scrollY - ${scrollY}) <= 1`, { label: `${page.spec.clientId} 滚动到 ${scrollY}` });
        await delay(120);
        await refreshAnnotations(page);
        const afterGeo = await annotationGeometry(page, selector);
        const afterState = await laneSnapshot(page);
        assert.ok(afterGeo.ok, `${page.spec.clientId} 滚动后标注未对齐: ${JSON.stringify(afterGeo)}`);
        assert.ok(Math.abs(afterGeo.scroll.y - scrollY) <= 1);
        assert.equal(afterState.activeLane, beforeState.activeLane);
        assert.equal(afterState.apiState, beforeState.apiState);
        assert.equal(afterState.connected, beforeState.connected);
        assert.equal(afterState.eventCount, beforeState.eventCount);
        assert.equal(afterState.deliveredCount, beforeState.deliveredCount);
        stats.annotationChecksPassed += 2;
        out[page.spec.clientId] = { scrollY, beforeGeo, afterGeo, stateUnchanged: true, activeLane: afterState.activeLane, eventCount: afterState.eventCount };
      }
      return out;
    });

    await recordInvariant('geo.resize_overlay_aligned', async () => {
      const out = {};
      const beforeA = await laneSnapshot(pageA);
      await applyViewport(pageA, { mode: 'desktop', width: 1024, height: 700, dpr: 1 });
      await delay(200);
      await refreshAnnotations(pageA);
      const metricsA = await viewportMetrics(pageA);
      const geoA = await annotationGeometry(pageA, '#lane-a-action');
      const afterA = await laneSnapshot(pageA);
      assert.equal(metricsA.innerWidth, 1024);
      assert.equal(metricsA.innerHeight, 700);
      assert.ok(metricsA.scrollWidth <= metricsA.clientWidth + 1, `桌面 resize 后水平溢出: ${metricsA.scrollWidth}/${metricsA.clientWidth}`);
      assert.ok(geoA.ok, `桌面 resize 后标注未对齐: ${JSON.stringify(geoA)}`);
      assert.equal(afterA.activeLane, beforeA.activeLane);
      assert.equal(afterA.apiState, beforeA.apiState);
      assert.equal(afterA.connected, beforeA.connected);
      assert.equal(afterA.eventCount, beforeA.eventCount);
      stats.annotationChecksPassed += 1;
      out.desktop = { metrics: metricsA, geo: geoA, stateUnchanged: true };

      const beforeB = await laneSnapshot(pageB);
      await applyViewport(pageB, { mode: 'mobile', width: 360, height: 780, dpr: 2 });
      await delay(200);
      await refreshAnnotations(pageB);
      const metricsB = await viewportMetrics(pageB);
      const geoB = await annotationGeometry(pageB, '#lane-b-action');
      const afterB = await laneSnapshot(pageB);
      assert.equal(metricsB.innerWidth, 360);
      assert.equal(metricsB.innerHeight, 780);
      assert.equal(metricsB.screen.width, 360);
      assert.equal(metricsB.screen.height, 780);
      assert.ok(metricsB.scrollWidth <= metricsB.clientWidth + 1, `移动 resize 后水平溢出: ${metricsB.scrollWidth}/${metricsB.clientWidth}`);
      assert.ok(geoB.ok, `移动 resize 后标注未对齐: ${JSON.stringify(geoB)}`);
      assert.equal(afterB.activeLane, beforeB.activeLane);
      assert.equal(afterB.apiState, beforeB.apiState);
      assert.equal(afterB.connected, beforeB.connected);
      assert.equal(afterB.eventCount, beforeB.eventCount);
      stats.annotationChecksPassed += 1;
      out.mobileResize = { metrics: metricsB, geo: geoB, stateUnchanged: true };

      await applyViewport(pageB, { mode: 'mobile', width: 390, height: 844, dpr: 2 });
      await delay(200);
      await refreshAnnotations(pageB);
      const geoRestore = await annotationGeometry(pageB, '#lane-b-action');
      assert.ok(geoRestore.ok, `移动恢复 390x844 后标注未对齐: ${JSON.stringify(geoRestore)}`);
      out.mobileRestore = { metrics: await viewportMetrics(pageB), geo: geoRestore };
      return out;
    });

    await recordInvariant('geo.zoom_overlay_aligned', async () => {
      const beforeState = await laneSnapshot(pageA);
      await pageA.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.5 });
      await delay(250);
      await refreshAnnotations(pageA);
      const metrics = await viewportMetrics(pageA);
      const geo = await annotationGeometry(pageA, '#lane-a-action');
      const afterState = await laneSnapshot(pageA);
      assert.ok(metrics.visualViewport && metrics.visualViewport.scale >= 1.4, `页面缩放未生效: ${JSON.stringify(metrics.visualViewport)}`);
      assert.ok(geo.ok, `缩放后标注未对齐: ${JSON.stringify(geo)}`);
      assert.ok(geo.labelInViewport, '缩放后标签必须位于可视视口内');
      assert.equal(afterState.activeLane, beforeState.activeLane);
      assert.equal(afterState.apiState, beforeState.apiState);
      assert.equal(afterState.connected, beforeState.connected);
      assert.equal(afterState.eventCount, beforeState.eventCount);
      await pageA.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
      await delay(150);
      await refreshAnnotations(pageA);
      const resetMetrics = await viewportMetrics(pageA);
      assert.ok(resetMetrics.visualViewport && Math.abs(resetMetrics.visualViewport.scale - 1) <= 0.05);
      stats.annotationChecksPassed += 1;
      return { zoom: 1.5, metrics, geo, stateUnchanged: true, resetScale: resetMetrics.visualViewport?.scale ?? null };
    });

    await recordInvariant('geo.mobile_rotation_preserves_state_and_overlay', async () => {
      const before = await laneSnapshot(pageB);
      let restoredMetrics = null;
      let restoredGeo = null;
      try {
        await applyViewport(pageB, { mode: 'mobile', width: 844, height: 390, dpr: 2 });
        await delay(250);
        await refreshAnnotations(pageB);
        const metrics = await viewportMetrics(pageB);
        const geo = await annotationGeometry(pageB, '#lane-b-action');
        const after = await laneSnapshot(pageB);
        assert.equal(metrics.innerWidth, 844);
        assert.equal(metrics.innerHeight, 390);
        assert.equal(metrics.screen.width, 844);
        assert.equal(metrics.screen.height, 390);
        assert.equal(metrics.orientation, 'landscape-primary');
        assert.ok(metrics.scrollWidth <= metrics.clientWidth + 1, `旋转后水平溢出: ${metrics.scrollWidth}/${metrics.clientWidth}`);
        assert.ok(geo.ok, `旋转后标注未对齐: ${JSON.stringify(geo)}`);
        assert.equal(after.activeLane, before.activeLane);
        assert.equal(after.apiState, before.apiState);
        assert.equal(after.connected, before.connected);
        assert.equal(after.eventCount, before.eventCount);
        await applyViewport(pageB, { mode: 'mobile', width: 390, height: 844, dpr: 2 });
        await delay(250);
        await refreshAnnotations(pageB);
        restoredMetrics = await viewportMetrics(pageB);
        restoredGeo = await annotationGeometry(pageB, '#lane-b-action');
        assert.equal(restoredMetrics.innerWidth, 390);
        assert.equal(restoredMetrics.innerHeight, 844);
        assert.equal(restoredMetrics.orientation, 'portrait-primary');
        assert.ok(restoredGeo.ok, `恢复竖屏后标注未对齐: ${JSON.stringify(restoredGeo)}`);
        stats.annotationChecksPassed += 2;
        return { landscape: { metrics, geo }, portraitRestored: { metrics: restoredMetrics, geo: restoredGeo }, stateUnchanged: true };
      } finally {
        if (!restoredMetrics) {
          await applyViewport(pageB, { mode: 'mobile', width: 390, height: 844, dpr: 2 });
          await delay(150);
          await refreshAnnotations(pageB);
        }
      }
    });

    // 原位复验（移动模拟 390x844，同状态 scrollY=0）。
    await pageB.evaluate('window.scrollTo(0, 0); true');
    await delay(120);
    await refreshAnnotations(pageB);
    const mobile390 = phoneViewportFor(pageB, 390, 844, 2);
    const auditResult = await runAudit(pageB, 'audit', { viewport: mobile390, limit: 100 });
    auditInfo.issues = auditResult.issues;
    const programSmall = auditResult.issues.filter(issue => issue.rule === 'small-touch-target' && issue.judgment === 'program');
    const selectedIssue = programSmall[0] || null;
    auditInfo.selectedIssue = selectedIssue;
    const selectedMarks = selectedIssue ? auditResult.marks.filter(mark => mark.id === selectedIssue.markId) : [];

    await recordInvariant('recheck.issue_detected_mobile', async () => {
      assert.equal(auditResult.context.mobileVerified, true, `移动上下文未通过校验: ${JSON.stringify(auditResult.context)}`);
      assert.equal(programSmall.length, 1, `预期 1 个程序化 small-touch-target，实际 ${programSmall.length}: ${JSON.stringify(auditResult.issues.map(i => ({ rule: i.rule, judgment: i.judgment, actual: i.actual, target: i.target?.tag })))}`);
      assert.equal(auditResult.issues.length, 1, `预期仅 1 个程序化问题，实际 ${JSON.stringify(auditResult.issues.map(i => ({ rule: i.rule, judgment: i.judgment, reason: i.reason })))}`);
      assert.ok(selectedIssue);
      const fixRect = await pageB.evaluate(`(() => { const r = document.getElementById('lane-b-fix-target').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
      const targetBox = selectedIssue.target?.box;
      assert.ok(targetBox, 'issue 缺少 target.box');
      assert.ok(Math.abs(targetBox.x - fixRect.x) <= 1 && Math.abs(targetBox.y - fixRect.y) <= 1 && Math.abs(targetBox.width - fixRect.width) <= 1 && Math.abs(targetBox.height - fixRect.height) <= 1, `问题目标不是 #lane-b-fix-target: ${JSON.stringify({ targetBox, fixRect })}`);
      assert.ok(selectedIssue.actual.height < 24);
      stats.auditProgramIssuesBeforeFix += 1;
      return { context: { mobileVerified: auditResult.context.mobileVerified, width: auditResult.context.width, height: auditResult.context.height, dpr: auditResult.context.dpr, mobilePlatform: auditResult.context.mobilePlatform, metaViewport: auditResult.context.metaViewport }, issue: { id: selectedIssue.id, rule: selectedIssue.rule, judgment: selectedIssue.judgment, status: selectedIssue.status, actual: selectedIssue.actual, expected: selectedIssue.expected, target: selectedIssue.target }, fixRect, issuesCount: auditResult.issues.length, marksCount: auditResult.marks.length };
    });

    await recordInvariant('recheck.verify_open_before_fix', async () => {
      assert.ok(selectedIssue, '前置 audit 未找到问题');
      const verifyBefore = await runAudit(pageB, 'verify', { viewport: mobile390, issues: [selectedIssue], marks: selectedMarks });
      const issue = verifyBefore.issues[0];
      assert.ok(issue, 'verify 未返回 issue');
      assert.equal(issue.status, 'open', `修复前应保持 open: ${JSON.stringify(issue)}`);
      assert.equal(issue.reason, null);
      assert.equal(issue.comparison.comparable, true);
      assert.equal(issue.comparison.passed, false);
      assert.ok(issue.comparison.after.height < 24);
      return { status: issue.status, reason: issue.reason, comparison: issue.comparison, currentTarget: issue.currentTarget };
    });

    await recordInvariant('recheck.incomparable_context_not_resolved', async () => {
      assert.ok(selectedIssue, '前置 audit 未找到问题');
      await applyViewport(pageB, { mode: 'mobile', width: 360, height: 780, dpr: 2 });
      await delay(200);
      const mobile360 = phoneViewportFor(pageB, 360, 780, 2);
      const verifyChanged = await runAudit(pageB, 'verify', { viewport: mobile360, issues: [selectedIssue], marks: selectedMarks });
      const changedIssue = verifyChanged.issues[0];
      assert.ok(changedIssue, 'verify 未返回 issue');
      assert.equal(changedIssue.status, 'needs_review', `环境变化不应判定已修复: ${JSON.stringify(changedIssue)}`);
      assert.equal(changedIssue.reason, 'context_changed');
      assert.equal(changedIssue.comparison.comparable, false);
      assert.equal(changedIssue.comparison.passed, null);
      await applyViewport(pageB, { mode: 'mobile', width: 390, height: 844, dpr: 2 });
      await delay(200);
      const verifyRestored = await runAudit(pageB, 'verify', { viewport: mobile390, issues: [selectedIssue], marks: selectedMarks });
      const restoredIssue = verifyRestored.issues[0];
      assert.ok(restoredIssue);
      assert.equal(restoredIssue.status, 'open');
      assert.equal(restoredIssue.comparison.comparable, true);
      assert.equal(restoredIssue.comparison.passed, false);
      stats.incomparableContextNotResolved += 1;
      return { changed: { status: changedIssue.status, reason: changedIssue.reason, comparison: changedIssue.comparison }, restored: { status: restoredIssue.status, reason: restoredIssue.reason, comparison: restoredIssue.comparison } };
    });

    await recordInvariant('recheck.verify_resolved_same_state_after_fix', async () => {
      assert.ok(selectedIssue, '前置 audit 未找到问题');
      await pageB.evaluate('window.scrollTo(0, 0); true');
      await delay(100);
      const stateBefore = await laneSnapshot(pageB);
      const geoBefore = await annotationGeometry(pageB, '#lane-b-action');
      assert.ok(geoBefore.ok);
      await pageB.evaluate(`(() => { const el = document.getElementById('lane-b-fix-target'); el.setAttribute('data-fixed', 'true'); return true; })()`);
      await delay(120);
      await refreshAnnotations(pageB);
      const fixedHeight = await pageB.evaluate('document.getElementById("lane-b-fix-target").getBoundingClientRect().height');
      assert.ok(fixedHeight >= 24, `修复后高度应 >=24，实际 ${fixedHeight}`);
      const verifyAfter = await runAudit(pageB, 'verify', { viewport: mobile390, issues: [selectedIssue], marks: selectedMarks });
      const fixedIssue = verifyAfter.issues[0];
      assert.ok(fixedIssue, 'verify 未返回 issue');
      assert.equal(fixedIssue.status, 'resolved', `修复后同状态应 resolved: ${JSON.stringify(fixedIssue)}`);
      assert.equal(fixedIssue.reason, null);
      assert.equal(fixedIssue.comparison.comparable, true);
      assert.equal(fixedIssue.comparison.passed, true);
      assert.ok(fixedIssue.comparison.before.height < 24);
      assert.ok(fixedIssue.comparison.after.height >= 24);
      const stateAfter = await laneSnapshot(pageB);
      assert.equal(stateAfter.activeLane, stateBefore.activeLane);
      assert.equal(stateAfter.apiState, stateBefore.apiState);
      assert.equal(stateAfter.connected, stateBefore.connected);
      assert.equal(stateAfter.eventCount, stateBefore.eventCount);
      assert.equal(stateAfter.scrollY, stateBefore.scrollY);
      assert.equal(stateAfter.innerWidth, stateBefore.innerWidth);
      assert.equal(stateAfter.innerHeight, stateBefore.innerHeight);
      const geoAfter = await annotationGeometry(pageB, '#lane-b-action');
      assert.ok(geoAfter.ok, `修复后标注未对齐: ${JSON.stringify(geoAfter)}`);
      stats.auditVerifyResolvedAfterFix += 1;
      stats.annotationChecksPassed += 1;
      return { status: fixedIssue.status, reason: fixedIssue.reason, comparison: fixedIssue.comparison, fixedHeight, geoAfter, stateUnchanged: true };
    });

    // 断连重连（fixture SSE 模拟）。
    await recordInvariant('recon.disconnect_isolated_to_client', async () => {
      const beforeA = await laneSnapshot(pageA);
      const beforeB = await laneSnapshot(pageB);
      assert.equal(beforeA.connected, true);
      assert.equal(beforeB.connected, true);
      const dropped = fixture.dropStreams('client-a');
      assert.ok(dropped >= 1, `dropStreams 应关闭至少一条流，实际 ${dropped}`);
      await pageA.waitFor('document.getElementById("conn-state").textContent === "disconnected"', { label: 'profile-a 断连状态' });
      await delay(100);
      const afterDropA = await laneSnapshot(pageA);
      const afterDropB = await laneSnapshot(pageB);
      assert.equal(afterDropA.connected, false);
      assert.equal(afterDropB.connected, true, 'client-a 断连不应影响 client-b');
      stats.disconnectObserved += 1;
      const clickB = await clickActionAndWaitDelivered(pageB, '#lane-b-action');
      assert.equal(clickB.added.length, 1);
      assert.equal(clickB.added[0].client, 'client-b');
      assert.equal(clickB.added[0].lane, 'lane-b');
      const missed = fixture.pushServerEvent('client-a', 'lane-a', 'server-missed');
      await delay(120);
      const missedSeen = await pageA.evaluate(`Array.from(document.querySelectorAll('#events li')).some(li => li.dataset.eventId === ${JSON.stringify(missed.eventId)})`);
      assert.equal(missedSeen, false, '断连期间服务器注入事件不应出现在页面');
      return {
        dropped,
        before: { a: beforeA.connected, b: beforeB.connected },
        afterDrop: { a: afterDropA.connected, b: afterDropB.connected },
        clientBEventWhileADown: clickB.added[0],
        missedEvent: { eventId: missed.eventId, seq: missed.seq, seenWhileDisconnected: missedSeen },
      };
    });

    let queuedEventId = null;
    let missedEventId = null;

    await recordInvariant('recon.reconnect_recovers_missing_and_queued', async () => {
      const missed = fixture.state.events.filter(item => item.clientId === 'client-a' && item.source === 'server-injected').at(-1);
      assert.ok(missed, '缺少断连期间注入事件');
      missedEventId = missed.eventId;
      const beforeOffline = await laneSnapshot(pageA);
      await clickElement(pageA, '#lane-a-action');
      await pageA.waitFor('Number(document.body.dataset.pending || 0) >= 1', { label: '离线事件进入待发送队列' });
      const offlineStats = await eventStats(pageA);
      const pendingItem = offlineStats.items.find(item => item.delivered === 'false');
      assert.ok(pendingItem, '离线点击应生成 pending 事件');
      queuedEventId = pendingItem.eventId;
      await delay(120);
      assert.equal(fixture.state.requests.some(item => item.path === '/api/event' && item.body?.eventId === queuedEventId), false, '断连期间不应发出事件 POST');
      assert.equal(offlineStats.delivered, beforeOffline.deliveredCount);
      const reconnectVisible = await pageA.evaluate('!document.getElementById("reconnect-btn").hidden');
      assert.equal(reconnectVisible, true, '断连时应显示重连按钮');
      await clickElement(pageA, '#reconnect-btn');
      await pageA.waitFor('document.getElementById("conn-state").textContent === "connected" && Number(document.body.dataset.pending || 0) === 0', { label: 'profile-a 重连并清空队列' });
      await pageA.waitFor(
        `Array.from(document.querySelectorAll('#events li')).some(li => li.dataset.eventId === ${JSON.stringify(missedEventId)} && li.dataset.delivered === 'true') && Array.from(document.querySelectorAll('#events li')).some(li => li.dataset.eventId === ${JSON.stringify(queuedEventId)} && li.dataset.delivered === 'true')`,
        { label: '重连补齐遗漏与排队事件' },
      );
      const after = await laneSnapshot(pageA);
      const ids = after.eventIds;
      assert.equal(new Set(ids).size, ids.length, `重连后出现重复事件: ${JSON.stringify(ids)}`);
      assert.equal(ids.filter(id => id === missedEventId).length, 1);
      assert.equal(ids.filter(id => id === queuedEventId).length, 1);
      assert.equal(after.connected, true);
      assert.equal(after.pendingCount, 0);
      assert.equal(after.crossTalkViolations, 0);
      assert.ok(after.lastSeq >= missed.seq);
      stats.reconnectRecovered += 1;
      const queuedPosts = fixture.state.requests.filter(item => item.path === '/api/event' && item.body?.eventId === queuedEventId);
      assert.equal(queuedPosts.length, 1, '排队事件应只 POST 一次');
      assert.equal(queuedPosts[0].outcome, 'ok');
      return {
        missedEvent: { eventId: missedEventId, seq: missed.seq, delivered: true },
        queuedEvent: { eventId: queuedEventId, lane: pendingItem.lane, posts: queuedPosts.length },
        reconnectVisible,
        after: { connected: after.connected, pendingCount: after.pendingCount, eventCount: after.eventCount, lastSeq: after.lastSeq, crossTalkViolations: after.crossTalkViolations, uniqueEventIds: new Set(ids).size === ids.length },
      };
    });

    await recordInvariant('recon.reconnect_works_for_both_lanes', async () => {
      const beforeB = await laneSnapshot(pageB);
      assert.equal(beforeB.connected, true);
      const dropped = fixture.dropStreams('client-b');
      assert.ok(dropped >= 1);
      await pageB.waitFor('document.getElementById("conn-state").textContent === "disconnected"', { label: 'profile-b 断连状态' });
      await delay(100);
      const afterDropB = await laneSnapshot(pageB);
      const afterDropA = await laneSnapshot(pageA);
      assert.equal(afterDropB.connected, false);
      assert.equal(afterDropA.connected, true, 'client-b 断连不应影响 client-a');
      stats.disconnectObserved += 1;
      const missed = fixture.pushServerEvent('client-b', 'lane-b', 'server-missed-b');
      await delay(100);
      await clickElement(pageB, '#reconnect-btn');
      await pageB.waitFor('document.getElementById("conn-state").textContent === "connected"', { label: 'profile-b 重连成功' });
      await pageB.waitFor(
        `Array.from(document.querySelectorAll('#events li')).some(li => li.dataset.eventId === ${JSON.stringify(missed.eventId)} && li.dataset.delivered === 'true')`,
        { label: 'profile-b 补齐断连期间事件' },
      );
      const after = await laneSnapshot(pageB);
      assert.equal(after.connected, true);
      assert.equal(after.eventIds.filter(id => id === missed.eventId).length, 1);
      assert.equal(new Set(after.eventIds).size, after.eventIds.length);
      assert.equal(after.crossTalkViolations, 0);
      assert.equal(after.foreignEventCount, 0);
      stats.reconnectRecovered += 1;
      return { dropped, clientAStayedConnected: afterDropA.connected, missedEvent: { eventId: missed.eventId, seq: missed.seq }, after: { connected: after.connected, eventCount: after.eventCount, lastSeq: after.lastSeq } };
    });

    await recordInvariant('recon.reconnect_idempotent_no_duplicates', async () => {
      const before = await laneSnapshot(pageA);
      const dropped = fixture.dropStreams('client-a');
      assert.ok(dropped >= 1);
      await pageA.waitFor('document.getElementById("conn-state").textContent === "disconnected"', { label: 'profile-a 第二次断连' });
      stats.disconnectObserved += 1;
      await clickElement(pageA, '#reconnect-btn');
      await pageA.waitFor('document.getElementById("conn-state").textContent === "connected"', { label: 'profile-a 第二次重连' });
      await delay(200);
      const after = await laneSnapshot(pageA);
      const ids = after.eventIds;
      const duplicates = ids.length - new Set(ids).size;
      assert.equal(duplicates, 0, `重复重连后事件重复 ${duplicates} 条`);
      assert.equal(after.eventCount, before.eventCount, '无新事件时重复重连不应改变事件数量');
      assert.equal(after.deliveredCount, before.deliveredCount);
      assert.equal(after.connected, true);
      assert.equal(after.pendingCount, 0);
      assert.equal(after.crossTalkViolations, 0);
      stats.reconnectDuplicates += duplicates;
      stats.reconnectRecovered += 1;
      return { dropped, duplicates, before: { eventCount: before.eventCount, deliveredCount: before.deliveredCount }, after: { eventCount: after.eventCount, deliveredCount: after.deliveredCount, connected: after.connected, pendingCount: after.pendingCount } };
    });

    // 并发跨泳道事件不串台。
    await recordInvariant('conc.concurrent_lane_events_no_crosstalk', async () => {
      await selectLane(pageA, 'lane-a');
      await selectLane(pageB, 'lane-b');
      await pageA.evaluate('window.scrollTo(0, 0); true');
      await pageB.evaluate('window.scrollTo(0, 0); true');
      await delay(100);
      const beforeA = await laneSnapshot(pageA);
      const beforeB = await laneSnapshot(pageB);
      const sequence = async (page, steps) => {
        const added = [];
        for (const step of steps) {
          if (step.type === 'lane') {
            await selectLane(page, step.lane);
          } else {
            const click = await clickActionAndWaitDelivered(page, step.selector);
            added.push(...click.added);
          }
        }
        return added;
      };
      const [addedA, addedB] = await Promise.all([
        sequence(pageA, [
          { type: 'action', selector: '#lane-a-action' },
          { type: 'lane', lane: 'lane-b' },
          { type: 'action', selector: '#lane-b-action' },
          { type: 'lane', lane: 'lane-a' },
          { type: 'action', selector: '#lane-a-action' },
        ]),
        sequence(pageB, [
          { type: 'action', selector: '#lane-b-action' },
          { type: 'lane', lane: 'lane-a' },
          { type: 'action', selector: '#lane-a-action' },
          { type: 'lane', lane: 'lane-b' },
          { type: 'action', selector: '#lane-b-action' },
        ]),
      ]);
      await delay(200);
      const afterA = await laneSnapshot(pageA);
      const afterB = await laneSnapshot(pageB);
      assert.equal(addedA.length, 3);
      assert.equal(addedB.length, 3);
      assert.ok(addedA.every(item => item.client === 'client-a'));
      assert.ok(addedB.every(item => item.client === 'client-b'));
      assert.deepEqual(addedA.map(item => item.lane), ['lane-a', 'lane-b', 'lane-a']);
      assert.deepEqual(addedB.map(item => item.lane), ['lane-b', 'lane-a', 'lane-b']);
      assert.ok(afterA.eventClients.every(client => client === 'client-a'), `profile-a 出现其他客户端事件: ${JSON.stringify(afterA.eventClients)}`);
      assert.ok(afterB.eventClients.every(client => client === 'client-b'), `profile-b 出现其他客户端事件: ${JSON.stringify(afterB.eventClients)}`);
      const setA = new Set(afterA.eventIds);
      const setB = new Set(afterB.eventIds);
      const overlap = [...setA].filter(id => setB.has(id));
      assert.equal(overlap.length, 0, `双客户端事件 ID 重叠: ${JSON.stringify(overlap)}`);
      assert.equal(afterA.eventIds.length, beforeA.eventIds.length + 3);
      assert.equal(afterB.eventIds.length, beforeB.eventIds.length + 3);
      assert.equal(afterA.crossTalkViolations, 0);
      assert.equal(afterB.crossTalkViolations, 0);
      assert.equal(afterA.foreignEventCount, 0);
      assert.equal(afterB.foreignEventCount, 0);
      assert.equal(afterA.pendingCount, 0);
      assert.equal(afterB.pendingCount, 0);
      assert.ok(!afterA.localStorageText.includes('client-b'), 'profile-a localStorage 不得含 client-b');
      assert.ok(!afterB.localStorageText.includes('client-a'), 'profile-b localStorage 不得含 client-a');
      return {
        addedA, addedB,
        counts: { aBefore: beforeA.eventCount, aAfter: afterA.eventCount, bBefore: beforeB.eventCount, bAfter: afterB.eventCount },
        overlapCount: overlap.length,
        crossTalk: { a: afterA.crossTalkViolations, b: afterB.crossTalkViolations },
      };
    });

    await recordInvariant('conc.no_account_or_lane_leaks', async () => {
      const audit = auditRequests(fixture.state.requests, plan);
      networkAudit = audit;
      assert.equal(fixture.state.mismatches.length, 0, `服务端记录到串台/不一致请求: ${JSON.stringify(fixture.state.mismatches)}`);
      assert.equal(audit.hostViolations, 0, `非回环 Host: ${JSON.stringify(audit.hostViolationDetails)}`);
      assert.equal(audit.laneHeaderLeaks, 0, `跨泳道头泄漏: ${JSON.stringify(audit.laneHeaderLeakDetails)}`);
      assert.equal(audit.clientHeaderLeaks, 0, `跨账号头泄漏: ${JSON.stringify(audit.clientHeaderLeakDetails)}`);
      assert.equal(audit.bodyLaneMismatches, 0, `请求体泳道不一致: ${JSON.stringify(audit.bodyLaneMismatchDetails)}`);
      assert.equal(audit.crossClientLeaks, 0, `跨账号令牌/事件泄漏: ${JSON.stringify(audit.crossClientLeakDetails)}`);
      assert.equal(audit.unexpectedPaths.length, 0, `非预期路径: ${JSON.stringify(audit.unexpectedPaths)}`);
      assert.equal(audit.missingRequiredPaths.length, 0, `缺少必需路径: ${JSON.stringify(audit.missingRequiredPaths)}`);
      assert.equal(audit.failedCount, 0, `请求审计失败: ${JSON.stringify(audit.assertions.filter(item => !item.passed))}`);
      const snapA = await laneSnapshot(pageA);
      const snapB = await laneSnapshot(pageB);
      const htmlA = await pageA.evaluate('document.documentElement.outerHTML');
      const htmlB = await pageB.evaluate('document.documentElement.outerHTML');
      assert.ok(!htmlA.includes('client-b'));
      assert.ok(!htmlB.includes('client-a'));
      assert.ok(!snapA.localStorageText.includes('client-b'));
      assert.ok(!snapB.localStorageText.includes('client-a'));
      assert.equal(snapA.crossTalkViolations, 0);
      assert.equal(snapB.crossTalkViolations, 0);
      assert.equal(snapA.foreignEventCount, 0);
      assert.equal(snapB.foreignEventCount, 0);
      return {
        expectedHost: plan.expectedHost,
        requestCount: fixture.state.requests.length,
        audit: {
          total: audit.total,
          passed: audit.passed,
          failed: audit.failed,
          laneHeaderLeaks: audit.laneHeaderLeaks,
          clientHeaderLeaks: audit.clientHeaderLeaks,
          bodyLaneMismatches: audit.bodyLaneMismatches,
          crossClientLeaks: audit.crossClientLeaks,
          hostViolations: audit.hostViolations,
          unexpectedPaths: audit.unexpectedPaths,
          missingRequiredPaths: audit.missingRequiredPaths,
          pathCounts: audit.pathCounts,
          ignoredFaviconCount: audit.ignoredFaviconCount,
        },
        serverMismatches: fixture.state.mismatches.length,
        localStorageIsolation: true,
        domIsolation: true,
      };
    });
  } catch (error) {
    fatalError = cleanError(error);
    fatalErrorCode = error?.code || null;
    sampleFailure = fatalError;
  } finally {
    // 清理两个临时 Profile 与回环服务。
    if (profileRuns.length > 0) {
      const cleanups = await Promise.all(profileRuns.map(async run => {
        const cleanupResult = await cleanupResources({
          browserCdp: run.browserCdp,
          chromeProc: run.chromeProc,
          server: null,
          profileDir: run.profileDir,
          telemetry: run.telemetry,
        });
        return { run, cleanupResult };
      }));
      const profileCleanupReports = [];
      for (const { run, cleanupResult } of cleanups) {
        const marker = path.basename(run.profileDir);
        const markerResult = countChromeProcessesByMarker(marker);
        const residual = Math.max(cleanupResult.leftoverProcessCount || 0, markerResult.count || 0);
        run.runtime.profileDirRemoved = cleanupResult.profileRemoved;
        profileCleanupReports.push({
          name: run.spec.name,
          exited: cleanupResult.browserExited,
          dirRemoved: cleanupResult.profileRemoved,
          forced: cleanupResult.forceKilled,
          residualProcesses: residual,
          markerResidualProcesses: markerResult.count || 0,
          leftoverProcessCount: cleanupResult.leftoverProcessCount || 0,
          errors: cleanupResult.errors || [],
        });
        if (cleanupResult.errors?.length) cleanup.errors.push(...cleanupResult.errors.map(item => `${run.spec.name}: ${item}`));
        if (!markerResult.supported) cleanup.errors.push(`${run.spec.name}: 无法执行残留进程扫描（${markerResult.error || 'unsupported'}）`);
      }
      cleanup.profiles = profileCleanupReports.map(item => ({
        name: item.name,
        exited: item.exited,
        dirRemoved: item.dirRemoved,
        forced: item.forced,
        residualProcesses: item.residualProcesses,
      }));
      cleanup.profileDetails = profileCleanupReports;
      cleanup.residualChromeProcesses = profileCleanupReports.reduce((sum, item) => sum + item.residualProcesses, 0);
      cleanup.tempDirsRemoved = profileCleanupReports.every(item => item.dirRemoved);
    }
    if (fixture) {
      try {
        await fixture.close();
        cleanup.serverClosed = true;
      } catch (error) {
        cleanup.serverClosed = false;
        cleanup.errors.push(`fixture server 关闭失败: ${cleanError(error)}`);
      }
    }
    // 汇总网络与浏览器遥测。
    if (profileRuns.length > 0) {
      let cdpLoopback = 0;
      let nonLoopback = 0;
      const unexpectedUrls = [];
      for (const run of profileRuns) {
        const telemetry = run.telemetry;
        if (!telemetry) continue;
        cdpLoopback += telemetry.classifications.loopback || 0;
        for (const url of telemetry.classifications.unexpected || []) {
          nonLoopback += 1;
          unexpectedUrls.push({ profile: run.spec.name, url });
        }
        stats.consoleErrors += telemetry.consoleErrors.length;
        stats.pageErrors += telemetry.pageErrors.length;
        // 允许 client-b 首次 /api/state 超时被 AbortController 中止产生的失败请求。
        const failedByRequestId = new Map(telemetry.failedRequests.map(item => [item.requestId, item]));
        for (const req of telemetry.requests) {
          const failed = failedByRequestId.get(req.id);
          if (!failed) continue;
          const isExpectedAbort = run.spec.clientId === 'client-b'
            && req.url.includes('/api/state')
            && (failed.errorText === 'net::ERR_ABORTED' || failed.canceled);
          if (isExpectedAbort) stats.expectedAbortedRequests += 1;
          else stats.unexpectedFailedRequests += 1;
        }
        // 未匹配到 requestWillBeSent 的失败也计入非预期（除已知 client-b state abort 场景外）。
        for (const failed of telemetry.failedRequests) {
          if (telemetry.requests.some(req => req.id === failed.requestId)) continue;
          stats.unexpectedFailedRequests += 1;
        }
      }
      stats.cdpRequestsObserved = cdpLoopback;
      stats.nonLoopbackRequests = nonLoopback;
      stats.unexpectedUrls = unexpectedUrls;
    }
    // 服务端请求统计（在服务关闭后基于已收集请求复算）。
    const requests = fixture?.state.requests || [];
    stats.requestsObserved = requests.length;
    stats.loopbackRequests = requests.filter(item => item.host === plan?.expectedHost).length;
    stats.hostViolations = stats.requestsObserved - stats.loopbackRequests;
    const finalAudit = auditRequests(requests, plan || {});
    if (!networkAudit) networkAudit = finalAudit;
    stats.requestAuditTotal = finalAudit.total;
    stats.requestAuditPassed = finalAudit.passed;
    stats.requestAuditFailed = finalAudit.failed;
    stats.laneHeaderLeaks = finalAudit.laneHeaderLeaks;
    stats.clientHeaderLeaks = finalAudit.clientHeaderLeaks;
    stats.bodyLaneMismatches = finalAudit.bodyLaneMismatches;
    stats.crossClientLeaks = finalAudit.crossClientLeaks;
    stats.hostViolations = finalAudit.hostViolations;
    if (fixture?.state.mismatches?.length) stats.serverMismatches = fixture.state.mismatches.length;
  }

  // 清理类 invariants（无论前面是否 fatal 都基于真实清理结果判定）。
  await recordInvariant('cleanup.profiles_removed', async () => {
    assert.equal(cleanup.profiles.length, 2);
    for (const profile of cleanup.profiles) {
      assert.equal(profile.dirRemoved, true, `${profile.name} 临时目录未删除`);
    }
    assert.equal(cleanup.tempDirsRemoved, true);
    return { profiles: cleanup.profiles.map(item => ({ name: item.name, dirRemoved: item.dirRemoved })), tempDirsRemoved: cleanup.tempDirsRemoved };
  });
  await recordInvariant('cleanup.no_residual_processes', async () => {
    for (const profile of cleanup.profiles) {
      assert.equal(profile.residualProcesses, 0, `${profile.name} 仍有残留进程: ${profile.residualProcesses}`);
    }
    assert.equal(cleanup.residualChromeProcesses, 0);
    return { profiles: cleanup.profileDetails?.map(item => ({ name: item.name, residualProcesses: item.residualProcesses, markerResidualProcesses: item.markerResidualProcesses, leftoverProcessCount: item.leftoverProcessCount })), total: cleanup.residualChromeProcesses };
  });
  await recordInvariant('cleanup.server_closed', async () => {
    assert.equal(cleanup.serverClosed, true, 'fixture server 未关闭');
    assert.equal(cleanup.errors.length, 0, `清理错误: ${JSON.stringify(cleanup.errors)}`);
    return { serverClosed: cleanup.serverClosed, errors: cleanup.errors };
  });
  await recordInvariant('cleanup.network_loopback_only', async () => {
    const audit = networkAudit || { total: 0, passed: 0, failed: 0, laneHeaderLeaks: 0, clientHeaderLeaks: 0, bodyLaneMismatches: 0, crossClientLeaks: 0, hostViolations: 0, unexpectedPaths: [], missingRequiredPaths: [], pathCounts: {} };
    assert.equal(stats.nonLoopbackRequests, 0, `CDP 观测到非回环请求: ${JSON.stringify(stats.unexpectedUrls || [])}`);
    assert.equal(stats.hostViolations, 0, '存在非回环 Host 请求');
    assert.equal(stats.requestAuditFailed, 0, '请求审计存在失败');
    assert.equal(audit.unexpectedPaths.length, 0, `非预期路径: ${JSON.stringify(audit.unexpectedPaths)}`);
    assert.equal(audit.missingRequiredPaths.length, 0, `缺少必需路径: ${JSON.stringify(audit.missingRequiredPaths)}`);
    assert.equal(stats.requestsObserved > 0, true);
    assert.equal(stats.cdpRequestsObserved > 0, true);
    assert.equal(fixture?.state.mismatches?.length || 0, 0, `服务端不一致请求: ${JSON.stringify(fixture?.state.mismatches)}`);
    return {
      requestsObserved: stats.requestsObserved,
      loopbackRequests: stats.loopbackRequests,
      hostViolations: stats.hostViolations,
      cdpRequestsObserved: stats.cdpRequestsObserved,
      nonLoopbackRequests: stats.nonLoopbackRequests,
      requestAudit: { total: stats.requestAuditTotal, passed: stats.requestAuditPassed, failed: stats.requestAuditFailed, pathCounts: audit.pathCounts, unexpectedPaths: audit.unexpectedPaths, missingRequiredPaths: audit.missingRequiredPaths },
      serverMismatches: fixture?.state.mismatches?.length || 0,
    };
  });
  await recordInvariant('cleanup.zero_browser_errors', async () => {
    assert.equal(stats.consoleErrors, 0, `控制台错误 ${stats.consoleErrors}`);
    assert.equal(stats.pageErrors, 0, `页面异常 ${stats.pageErrors}`);
    assert.equal(stats.unexpectedFailedRequests, 0, `非预期失败请求 ${stats.unexpectedFailedRequests}`);
    assert.ok(stats.expectedAbortedRequests >= 1, `预期超时中止请求计数不足: ${stats.expectedAbortedRequests}`);
    return { consoleErrors: stats.consoleErrors, pageErrors: stats.pageErrors, unexpectedFailedRequests: stats.unexpectedFailedRequests, expectedAbortedRequests: stats.expectedAbortedRequests };
  });

  const invariants = allInvariants();
  const cases = buildCasesFromInvariants(invariants);
  const failedIds = invariants.filter(item => !item.passed).map(item => item.id);
  const invariantPassedCount = invariants.length - failedIds.length;
  const casePassedCount = cases.filter(item => item.passed).length;
  const passed = failedIds.length === 0 && !fatalError && cleanup.errors.length === 0 && cleanup.residualChromeProcesses === 0;
  const crossTalkTotal = stats.laneHeaderLeaks + stats.clientHeaderLeaks + stats.bodyLaneMismatches + stats.crossClientLeaks;
  const summaryStats = {
    casesTotal: cases.length,
    casesPassed: casePassedCount,
    casesFailed: cases.length - casePassedCount,
    invariantsTotal: invariants.length,
    invariantsPassed: invariantPassedCount,
    invariantsFailed: failedIds.length,
    samplesConfigured: options.samples,
    samplesCompleted: 1,
    requestsObserved: stats.requestsObserved,
    loopbackRequests: stats.loopbackRequests,
    nonLoopbackRequests: stats.nonLoopbackRequests,
    hostViolations: stats.hostViolations,
    cdpRequestsObserved: stats.cdpRequestsObserved,
    requestAuditTotal: stats.requestAuditTotal,
    requestAuditPassed: stats.requestAuditPassed,
    requestAuditFailed: stats.requestAuditFailed,
    laneHeaderLeaks: stats.laneHeaderLeaks,
    clientHeaderLeaks: stats.clientHeaderLeaks,
    bodyLaneMismatches: stats.bodyLaneMismatches,
    crossClientLeaks: stats.crossClientLeaks,
    crossTalkTotal,
    timeoutResponsesObserved: stats.timeoutResponsesObserved,
    timeoutRecovered: stats.timeoutRecovered,
    disconnectObserved: stats.disconnectObserved,
    reconnectRecovered: stats.reconnectRecovered,
    reconnectDuplicates: stats.reconnectDuplicates,
    annotationChecksPassed: stats.annotationChecksPassed,
    annotationChecksFailed: stats.annotationChecksFailed,
    auditProgramIssuesBeforeFix: stats.auditProgramIssuesBeforeFix,
    auditVerifyResolvedAfterFix: stats.auditVerifyResolvedAfterFix,
    incomparableContextNotResolved: stats.incomparableContextNotResolved,
    consoleErrors: stats.consoleErrors,
    pageErrors: stats.pageErrors,
    unexpectedFailedRequests: stats.unexpectedFailedRequests,
    expectedAbortedRequests: stats.expectedAbortedRequests,
    residualChromeProcesses: cleanup.residualChromeProcesses,
    profilesRemoved: cleanup.tempDirsRemoved,
    serverClosed: cleanup.serverClosed,
    tempDirsRemoved: cleanup.tempDirsRemoved,
  };
  const auditForReport = networkAudit || { total: 0, passed: 0, failed: 0, laneHeaderLeaks: 0, clientHeaderLeaks: 0, bodyLaneMismatches: 0, crossClientLeaks: 0, hostViolations: 0, unexpectedPaths: [], missingRequiredPaths: [], pathCounts: {}, ignoredFaviconCount: 0 };
  const sample = {
    index: sampleIndex,
    passed,
    durationMs: round(performance.now() - sampleStarted),
    requestsObserved: stats.requestsObserved,
    residualChromeProcesses: cleanup.residualChromeProcesses,
    invariantsFailed: failedIds,
    fatalError,
  };
  return {
    passed,
    fatalError,
    sample,
    runtimeProfiles,
    runtimeVersion: runtimeVersion || { chromeProduct: null, chromeRevision: null, protocolVersion: null },
    fatalErrorCode,
    stats,
    invariants,
    cases,
    failedIds,
    failures,
    summaryStats,
    network: {
      expectedHost: plan?.expectedHost || null,
      hostViolations: stats.hostViolations,
      nonLoopbackRequests: stats.nonLoopbackRequests,
      cdpRequestsObserved: stats.cdpRequestsObserved,
      requestAudit: {
        total: auditForReport.total,
        passed: auditForReport.passed,
        failed: auditForReport.failed,
        laneHeaderLeaks: auditForReport.laneHeaderLeaks,
        clientHeaderLeaks: auditForReport.clientHeaderLeaks,
        bodyLaneMismatches: auditForReport.bodyLaneMismatches,
        crossClientLeaks: auditForReport.crossClientLeaks,
        unexpectedPaths: auditForReport.unexpectedPaths,
        missingRequiredPaths: auditForReport.missingRequiredPaths,
        pathCounts: auditForReport.pathCounts,
        ignoredFaviconCount: auditForReport.ignoredFaviconCount,
      },
      auditFailures: auditForReport.assertions?.filter(item => !item.passed) || [],
    },
    cleanup,
    auditInfo,
  };
}

function getGitInfo() {
  try {
    const run = args => execFileSync('git', args, {
      cwd: path.resolve(fileURLToPath(new URL('..', import.meta.url))),
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const sha = run(['rev-parse', 'HEAD']);
    const branch = run(['branch', '--show-current']) || null;
    const subject = run(['log', '-1', '--format=%s']) || null;
    const status = run(['status', '--porcelain']);
    return { sha, branch, subject, dirty: status.length > 0 };
  } catch {
    return { sha: null, branch: null, subject: null, dirty: null };
  }
}

export async function runE2E(options = parseArgs([]), { browserPath = null } = {}) {
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const resolvedBrowser = browserPath || resolveChromePath({
    explicit: options.browser,
    envPath: process.env.CHROME_PATH || null,
  });
  const profilesTemplate = makeProfilesConfig(options);
  const samples = [];
  const failed = [];
  let fatalError = null;
  let runtimeProfiles = profilesTemplate.map(item => ({
    name: item.name,
    clientId: item.clientId,
    lane: item.lane,
    viewportMode: item.viewportMode,
    browserProduct: null,
  }));
  let runtimeVersion = { chromeProduct: null, chromeRevision: null };
  let lastSample = null;

  for (let index = 1; index <= options.samples; index += 1) {
    let result;
    try {
      result = await runSample({ browserPath: resolvedBrowser, options, sampleIndex: index, profilesTemplate });
    } catch (error) {
      fatalError = cleanError(error);
      result = null;
    }
    if (!result) {
      samples.push({ index, passed: false, durationMs: 0, requestsObserved: 0, residualChromeProcesses: 0, invariantsFailed: [], fatalError });
      break;
    }
    if (result.fatalErrorCode === 'LISTEN_FAILED') {
      throw new E2EValidationError(result.fatalErrorCode, result.fatalError || '回环 fixture 服务监听失败');
    }
    lastSample = result;
    samples.push(result.sample);
    runtimeProfiles = result.runtimeProfiles || runtimeProfiles;
    runtimeVersion = result.runtimeVersion || runtimeVersion;
    if (!result.passed) {
      failed.push(...result.failedIds);
      if (result.fatalError) fatalError = result.fatalError;
      if (options.samples > 1) break;
    }
  }

  const aggregateInvariants = INVARIANT_CATALOG.map(meta => {
    if (samples.length === 0) {
      return { id: meta.id, caseId: meta.caseId, passed: false, error: fatalError || '未执行' };
    }
    const perSample = samples.map(sample => lastSample?.invariants?.find(item => item.id === meta.id) || { id: meta.id, caseId: meta.caseId, passed: false, error: sample.fatalError || '未执行' });
    if (options.samples === 1) return perSample[0];
    const failedSamples = perSample.filter(item => !item.passed);
    if (failedSamples.length === 0) return perSample[0];
    return {
      id: meta.id,
      caseId: meta.caseId,
      passed: false,
      error: failedSamples.map((item, sampleIdx) => `sample#${sampleIdx + 1}: ${item.error || 'failed'}`).join('; '),
    };
  });
  const cases = buildCasesFromInvariants(aggregateInvariants);
  const failedIds = aggregateInvariants.filter(item => !item.passed).map(item => item.id);
  const passed = samples.length === options.samples && samples.every(item => item.passed) && failedIds.length === 0 && !fatalError;
  const lastStats = lastSample?.stats || {
    requestsObserved: 0, loopbackRequests: 0, nonLoopbackRequests: 0, hostViolations: 0, cdpRequestsObserved: 0,
    requestAuditTotal: 0, requestAuditPassed: 0, requestAuditFailed: 0,
    laneHeaderLeaks: 0, clientHeaderLeaks: 0, bodyLaneMismatches: 0, crossClientLeaks: 0,
    timeoutResponsesObserved: 0, timeoutRecovered: 0, disconnectObserved: 0, reconnectRecovered: 0, reconnectDuplicates: 0,
    annotationChecksPassed: 0, annotationChecksFailed: 0,
    auditProgramIssuesBeforeFix: 0, auditVerifyResolvedAfterFix: 0, incomparableContextNotResolved: 0,
    consoleErrors: 0, pageErrors: 0, unexpectedFailedRequests: 0, expectedAbortedRequests: 0,
  };
  const lastCleanup = lastSample?.cleanup || {
    profiles: profilesTemplate.map(item => ({ name: item.name, exited: false, dirRemoved: false, forced: false, residualProcesses: 0 })),
    serverClosed: false,
    tempDirsRemoved: false,
    residualChromeProcesses: 0,
    errors: [],
  };
  const lastNetwork = lastSample?.network || {
    expectedHost: null,
    hostViolations: 0,
    nonLoopbackRequests: 0,
    cdpRequestsObserved: 0,
    requestAudit: { total: 0, passed: 0, failed: 0, laneHeaderLeaks: 0, clientHeaderLeaks: 0, bodyLaneMismatches: 0, crossClientLeaks: 0, unexpectedPaths: [], missingRequiredPaths: [], pathCounts: {}, ignoredFaviconCount: 0 },
  };
  const totalResidual = samples.reduce((sum, item) => sum + (item.residualChromeProcesses || 0), 0);
  const summaryStats = {
    casesTotal: cases.length,
    casesPassed: cases.filter(item => item.passed).length,
    casesFailed: cases.filter(item => !item.passed).length,
    invariantsTotal: aggregateInvariants.length,
    invariantsPassed: aggregateInvariants.filter(item => item.passed).length,
    invariantsFailed: failedIds.length,
    samplesConfigured: options.samples,
    samplesCompleted: samples.length,
    requestsObserved: lastStats.requestsObserved,
    loopbackRequests: lastStats.loopbackRequests,
    nonLoopbackRequests: lastStats.nonLoopbackRequests,
    hostViolations: lastStats.hostViolations,
    cdpRequestsObserved: lastStats.cdpRequestsObserved,
    requestAuditTotal: lastStats.requestAuditTotal,
    requestAuditPassed: lastStats.requestAuditPassed,
    requestAuditFailed: lastStats.requestAuditFailed,
    laneHeaderLeaks: lastStats.laneHeaderLeaks,
    clientHeaderLeaks: lastStats.clientHeaderLeaks,
    bodyLaneMismatches: lastStats.bodyLaneMismatches,
    crossClientLeaks: lastStats.crossClientLeaks,
    crossTalkTotal: lastStats.laneHeaderLeaks + lastStats.clientHeaderLeaks + lastStats.bodyLaneMismatches + lastStats.crossClientLeaks,
    timeoutResponsesObserved: lastStats.timeoutResponsesObserved,
    timeoutRecovered: lastStats.timeoutRecovered,
    disconnectObserved: lastStats.disconnectObserved,
    reconnectRecovered: lastStats.reconnectRecovered,
    reconnectDuplicates: lastStats.reconnectDuplicates,
    annotationChecksPassed: lastStats.annotationChecksPassed,
    annotationChecksFailed: lastStats.annotationChecksFailed,
    auditProgramIssuesBeforeFix: lastStats.auditProgramIssuesBeforeFix,
    auditVerifyResolvedAfterFix: lastStats.auditVerifyResolvedAfterFix,
    incomparableContextNotResolved: lastStats.incomparableContextNotResolved,
    consoleErrors: lastStats.consoleErrors,
    pageErrors: lastStats.pageErrors,
    unexpectedFailedRequests: lastStats.unexpectedFailedRequests,
    expectedAbortedRequests: lastStats.expectedAbortedRequests,
    residualChromeProcesses: totalResidual,
    profilesRemoved: lastCleanup.tempDirsRemoved,
    serverClosed: lastCleanup.serverClosed,
    tempDirsRemoved: lastCleanup.tempDirsRemoved,
  };
  const failures = lastSample?.failures ? [...lastSample.failures] : (fatalError ? [fatalError] : failedIds.map(id => `${id}: failed`));
  if (samples.length < options.samples && fatalError && !failures.includes(fatalError)) failures.push(fatalError);
  const report = {
    schema: SCHEMA,
    version: VERSION,
    ok: passed,
    passed,
    exitCode: passed ? 0 : 1,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: round(performance.now() - started),
    commit: getGitInfo(),
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      chromeExecutableName: path.basename(resolvedBrowser),
      chromeProduct: runtimeVersion.chromeProduct,
      chromeRevision: runtimeVersion.chromeRevision,
      profiles: runtimeProfiles,
    },
    config: {
      samples: options.samples,
      timeoutMs: options.timeoutMs,
      port: options.port,
      loopbackOnly: true,
      realExtensionLoaded: false,
      realUserProfile: false,
      realDevice: false,
      externalNetwork: false,
      realModel: false,
      chromeFlags: buildIsolatedChromeArgs('<temp-profile-dir>', { windowSize: '1440,900' }).filter(arg => arg !== 'about:blank'),
      profiles: profilesTemplate.map(item => ({
        name: item.name,
        clientId: item.clientId,
        lane: item.lane,
        viewportMode: item.viewportMode,
        apiBehavior: item.apiBehavior,
        initialViewport: { width: item.startWidth, height: item.startHeight, dpr: item.dpr },
      })),
    },
    samples,
    cases,
    invariants: aggregateInvariants,
    failed: failedIds,
    summary: summaryStats,
    network: lastNetwork,
    cleanup: {
      profiles: lastCleanup.profiles,
      serverClosed: lastCleanup.serverClosed,
      tempDirsRemoved: lastCleanup.tempDirsRemoved,
      residualChromeProcesses: totalResidual,
      errors: lastCleanup.errors || [],
      ...(lastCleanup.profileDetails ? { profileDetails: lastCleanup.profileDetails } : {}),
    },
    audit: lastSample?.auditInfo ? {
      issues: lastSample.auditInfo.issues?.map(issue => ({
        id: issue.id,
        rule: issue.rule,
        judgment: issue.judgment,
        status: issue.status,
        actual: issue.actual,
        expected: issue.expected,
        target: issue.target,
      })) || [],
    } : { issues: [] },
    limitations: LIMITATIONS,
    failures,
    fatalError,
  };
  validateSummary(report);
  return report;
}

async function writeOut(outPath, payload) {
  if (!outPath) return;
  const resolved = path.resolve(outPath);
  await mkdir(path.dirname(resolved), { recursive: true });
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
    process.stdout.write(`${usage()}\n`);
    process.exitCode = 0;
    return;
  }
  try {
    const summary = await runE2E(options);
    await writeOut(options.out, summary);
    process.stdout.write(`${JSON.stringify(summary, null, options.json ? 0 : 2)}\n`);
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
      try { await writeOut(options.out, failure); } catch { /* 写失败时仍输出错误。 */ }
    }
    process.stderr.write(`${JSON.stringify(failure)}\n`);
    process.stdout.write(`${JSON.stringify(failure)}\n`);
    process.exitCode = code === 'INVALID_ARGS' ? 2 : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
