#!/usr/bin/env node
// KR3.3 设计系统视觉证据矩阵：3 面板 × 3 宽度 × 2 主题 × 3 轮 = 54 张固定配置可复算截图。
// 纯 node:*，复用 scripts/okr-panel-perf-baseline.mjs 的隔离 Chrome / 静态回环服务 / CDP / 清理链。
// 用法：
//   node scripts/okr-design-system-visual-matrix.mjs --screenshots <dir> [--out <report.json>] [--browser <chrome>] [--help]
// 退出码：0 全部门禁通过；1 任一视觉/令牌/一致性/清理门禁失败；2 参数错误。
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { verifyDesignTokens } from './check-design-tokens.mjs';
import {
  CdpClient,
  buildChromeArgs,
  buildFixtureScript,
  classifyNetworkUrl,
  cleanupResources,
  createStaticServer,
  delay,
  resolveBrowser,
  waitForDebugEndpoint,
} from './okr-panel-perf-baseline.mjs';

export const SCHEMA = 'aap.okr.design-system-visual-matrix.v1';
export const PANELS = Object.freeze([
  {
    id: 'headers',
    label: 'Header 配置面板',
    description: 'populated 夹具默认 Header 面板：5 条请求头 / 4 个 Profile / 顶部总开关与搜索入口。',
  },
  {
    id: 'pair',
    label: '配对状态面板',
    description: '点击 #tab-btn-pair 后的配对状态面板：overview 列表与 fixture-ready 状态。',
  },
  {
    id: 'import-export',
    label: '导入/导出弹窗面板',
    description: '点击 #btn-header-io 打开弹窗并输入敏感请求头后的导入预览与敏感头告警态。',
  },
]);
export const WIDTHS = Object.freeze([
  Object.freeze({ width: 1440, height: 900 }),
  Object.freeze({ width: 1180, height: 820 }),
  Object.freeze({ width: 390, height: 844 }),
]);
export const THEMES = Object.freeze(['dark', 'light']);
export const ROUNDS = Object.freeze([1, 2, 3]);
export const EXPECTED_CAPTURE_COUNT = 54;
export const EXPECTED_UNIQUE_STATES = 18;
export const EXPECTED_THEME_PAIRS = 27;
export const MIN_CONTRAST_NORMAL = 4.5;
export const MIN_CONTRAST_LARGE = 3;
export const IMPORT_FIXTURE_TEXT = 'x-tt-env: ppe_demo\nauthorization: Bearer demo-token-12345\nx-use-ppe: 1';
export const ASSERTION_KEYS = Object.freeze([
  'pngDimensions',
  'themeBackground',
  'themeColorScheme',
  'motionReduced',
  'popupWidthToken',
  'tokenVarsMatch',
  'fontStackMatch',
  'viewportMetrics',
  'horizontalOverflowWithinBound',
  'panelWithinViewport',
  'contrastA11y',
  'fontWeightA11y',
  'interactiveNameA11y',
  'panelOperation',
]);

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const EXTENSIONS_DIR = path.join(REPO_ROOT, 'mcp', 'browser_task', 'stagehand-extension');
export const TARGET_FILES = Object.freeze([
  'pair.html',
  'popup.css',
  'tokens.css',
  'design-tokens.json',
  'pair.js',
  'header-io.mjs',
  'icons.mjs',
  'manifest.json',
]);
const COLOR_TOKEN_MAP = Object.freeze([
  ['bg', 'bg'],
  ['fg', 'fg'],
  ['muted', 'muted'],
  ['accent', 'accent'],
  ['accentCyan', 'accentCyan'],
  ['warn', 'warn'],
  ['danger', 'danger'],
]);
const ISOLATION_ARGS = Object.freeze([
  '--headless=new',
  '--disable-extensions',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
  '--remote-debugging-port=0',
]);
const LIMITATIONS = Object.freeze([
  '隔离无头 Chrome + 本地回环静态服务 + chrome.runtime 合成夹具（populated：5 条请求头 / 4 个 Profile / 配对状态），不是真实扩展 service worker、真实账号或真实站点。',
  '覆盖 3 面板（headers / pair / import-export），不含页面引导/标注层（当前 main 扩展无该入口）；不含桌面浏览器缩放（browser zoom），仅固定 DPR=1 与三档视口。',
  '390px 视口下固定 420px 弹窗（--popup-width: 420px）存在 30px 水平溢出；矩阵按设计令牌推导上界 fail-closed 校验并如实记录为 knownFindings，对应 KR1.6b 响应式布局切片尚未合入 main。',
  '截图由固定版本无头 Chrome 在 prefers-reduced-motion: reduce、DPR=1 下渲染；跨机器字节级复算依赖同版本 Chrome 与字体环境，报告记录浏览器版本、配置与逐图 sha256。',
  '既有 AAP-OKR-DS-QA-01（9660e52）的 12 状态 QA 生成脚本未入库；本矩阵是 54 张全量证据的独立可复算实现，不复用或覆盖旧 QA 证据文件。',
]);

const USAGE = `用法：
  node scripts/okr-design-system-visual-matrix.mjs --screenshots <dir> [--out <report.json>] [--browser <chrome>] [--timeout-ms <ms>]

选项：
  --screenshots <dir>  54 张 PNG 截图输出目录（必填，或与 --out 同目录自动派生 <out 基名>-screenshots）
  --out <json>         证据报告 JSON 输出路径（可选；同时打印到 stdout）
  --browser <path>     指定 Chrome/Edge 可执行文件（默认自动解析）
  --timeout-ms <ms>    单个 CDP 调用超时（默认 20000）
  --help               显示本帮助

门禁（任一失败退出码 1）：
  - 54/54 捕获存在、ID/顺序/视口/主题/轮次与固定矩阵计划一致
  - design-tokens.json <-> tokens.css 静态校验 0 违规；页面运行时令牌与主题底色/字体栈/动效归零与 JSON 一致
  - 逐图 PNG 尺寸等于视口；每张截图后写盘并复算 sha256/尺寸
  - 同状态 3 轮截图字节完全一致；暗/亮主题同状态截图必须不同
  - 0 控制台错误 / 页面异常 / 失败请求 / HTTP>=400 / 非回环网络请求
  - 可访问性：可见文本对比度违规 0（正文 4.5:1、大字 3:1）、字重>=700 违规 0、可见交互控件无名 0
  - 水平溢出 <= max(0, --popup-width - 视口宽)；弹窗面板矩形必须完全落在视口内
  - 清理：浏览器退出、0 残留进程、临时 profile 删除、HTTP server 关闭、无错误
  - 工作树干净（固定提交证据；dirty 时退出码 1）`;

class MatrixArgError extends Error {}
class MatrixValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MatrixValidationError';
    this.code = code;
  }
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function parsePngDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) throw new Error('PNG 数据过短');
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buffer.subarray(0, 8).equals(signature)) throw new Error('PNG 签名无效');
  if (buffer.subarray(12, 16).toString('latin1') !== 'IHDR') throw new Error('PNG 首块不是 IHDR');
  if (buffer.readUInt32BE(8) !== 13) throw new Error('PNG IHDR 长度无效');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

export function captureId(panel, width, theme, round) {
  return `${panel}-${width}-${theme}-r${round}`;
}

export function buildMatrixPlan() {
  const plan = [];
  let index = 0;
  for (const round of ROUNDS) {
    for (const viewport of WIDTHS) {
      for (const theme of THEMES) {
        for (const panel of PANELS) {
          plan.push(Object.freeze({
            index,
            id: captureId(panel.id, viewport.width, theme, round),
            panel: panel.id,
            panelLabel: panel.label,
            width: viewport.width,
            height: viewport.height,
            theme,
            round,
          }));
          index += 1;
        }
      }
    }
  }
  return plan;
}

export function computeExpectedOverflow(viewportWidth, popupWidthPx) {
  if (!Number.isFinite(viewportWidth) || !Number.isFinite(popupWidthPx)) throw new Error('视口或弹窗宽度无效');
  return Math.max(0, popupWidthPx - viewportWidth);
}

export function parseArgs(argv = []) {
  const options = { out: null, screenshots: null, browser: null, timeoutMs: 20000, help: false };
  const args = Array.from(argv);
  const requireNonEmpty = (value, flag) => {
    if (typeof value !== 'string' || value.trim() === '') throw new MatrixArgError(`${flag} 不能为空`);
    const trimmed = value.trim();
    if (trimmed.startsWith('-')) throw new MatrixArgError(`${flag} 不能以 - 开头（疑似漏写参数值）`);
    return trimmed;
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    const takeValue = () => {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('-')) throw new MatrixArgError(`选项 ${arg} 缺少参数值`);
      i += 1;
      return value;
    };
    if (arg === '--out') options.out = path.resolve(requireNonEmpty(takeValue(), '--out'));
    else if (arg === '--screenshots') options.screenshots = path.resolve(requireNonEmpty(takeValue(), '--screenshots'));
    else if (arg === '--browser') options.browser = requireNonEmpty(takeValue(), '--browser');
    else if (arg === '--timeout-ms') {
      const value = Number(requireNonEmpty(takeValue(), '--timeout-ms'));
      if (!Number.isFinite(value) || value < 1000 || value > 120000) throw new MatrixArgError('--timeout-ms 必须在 1000..120000 之间');
      options.timeoutMs = Math.round(value);
    } else if (arg.startsWith('--out=')) options.out = path.resolve(requireNonEmpty(arg.slice('--out='.length), '--out'));
    else if (arg.startsWith('--screenshots=')) options.screenshots = path.resolve(requireNonEmpty(arg.slice('--screenshots='.length), '--screenshots'));
    else if (arg.startsWith('--browser=')) options.browser = requireNonEmpty(arg.slice('--browser='.length), '--browser');
    else if (arg.startsWith('--timeout-ms=')) {
      const value = Number(requireNonEmpty(arg.slice('--timeout-ms='.length), '--timeout-ms'));
      if (!Number.isFinite(value) || value < 1000 || value > 120000) throw new MatrixArgError('--timeout-ms 必须在 1000..120000 之间');
      options.timeoutMs = Math.round(value);
    } else {
      throw new MatrixArgError(`未知参数：${arg}`);
    }
  }
  if (options.help) return options;
  if (!options.screenshots && options.out) {
    const parsed = path.parse(options.out);
    options.screenshots = path.join(parsed.dir, `${parsed.name}-screenshots`);
  }
  if (!options.screenshots) throw new MatrixArgError('必须提供 --screenshots <dir>（或同时提供 --out 以自动派生截图目录）');
  if (options.browser !== null && !String(options.browser).trim()) throw new MatrixArgError('--browser 不能为空');
  return options;
}

function normalizeCssValue(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizeFontStack(value) {
  return String(value ?? '').replace(/["']/g, '').replace(/\s*,\s*/g, ',').replace(/\s+/g, ' ').trim().toLowerCase();
}

function normalizeRgb(value) {
  return String(value ?? '').replace(/\s+/g, '').toLowerCase();
}

function hexToRgbString(hex) {
  const match = /^#([0-9a-f]{6})$/i.exec(String(hex ?? '').trim());
  if (!match) throw new Error(`令牌底色不是 6 位十六进制：${hex}`);
  const value = Number.parseInt(match[1], 16);
  return `rgb(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255})`;
}

function readPopupWidthPx(tokensCssRaw) {
  const match = /--popup-width\s*:\s*(\d+(?:\.\d+)?)px\s*;/.exec(String(tokensCssRaw));
  if (!match) throw new Error('tokens.css 缺少 --popup-width 数值定义');
  const px = Number(match[1]);
  if (!Number.isFinite(px) || px <= 0) throw new Error('tokens.css --popup-width 数值无效');
  return px;
}

function readGitInfo() {
  const run = args => {
    const result = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${(result.stderr || result.stdout || '').trim()}`);
    return result.stdout.trim();
  };
  const sha = run(['rev-parse', 'HEAD']);
  const branch = run(['rev-parse', '--abbrev-ref', 'HEAD']);
  const subject = run(['log', '-1', '--format=%s']);
  const dirty = run(['status', '--porcelain']).length > 0;
  return { sha, branch, subject, dirty };
}

function buildPageAuditExpression() {
  return `(() => {
  const parseRgb = (s) => {
    const m = String(s).match(/rgba?\\((\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?)(?:,\\s*([\\d.]+))?\\)/);
    if (!m) return null;
    return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
  };
  const lum = (c) => {
    const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  };
  const blend = (fg, bg) => ({ r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 });
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
  const effBg = (el) => {
    const chain = [];
    let cur = el;
    while (cur) {
      const c = parseRgb(getComputedStyle(cur).backgroundColor);
      if (c && c.a > 0) { chain.push(c); if (c.a === 1) break; }
      cur = cur.parentElement;
    }
    let base = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = chain.length - 1; i >= 0; i -= 1) base = blend(chain[i], base);
    return base;
  };
  const isExempt = (el) => {
    let cur = el;
    while (cur) {
      if (cur.disabled || cur.getAttribute?.('aria-disabled') === 'true' || cur.classList?.contains('disabled') || cur.classList?.contains('hidden')) return true;
      if (Number(getComputedStyle(cur).opacity) < 1) return true;
      cur = cur.parentElement;
    }
    return false;
  };
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0;
  };
  const r2 = (v) => Math.round(v * 100) / 100;
  const de = document.documentElement;
  const body = document.body;
  const cs = getComputedStyle(de);
  const app = document.querySelector('.app')?.getBoundingClientRect();
  const modalEl = document.querySelector('#modal-io .modal');
  const modalIo = document.getElementById('modal-io');
  const modalVisible = !!modalEl && !!modalIo && !modalIo.classList.contains('hidden');
  const modalRect = modalVisible ? modalEl.getBoundingClientRect() : null;
  const geometry = {
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    devicePixelRatio: window.devicePixelRatio,
    docScrollWidth: de.scrollWidth,
    bodyScrollWidth: body.scrollWidth,
    clientWidth: de.clientWidth,
    horizontalOverflowPx: Math.max(de.scrollWidth - de.clientWidth, body.scrollWidth - de.clientWidth),
    appRect: app ? { x: r2(app.x), y: r2(app.y), width: r2(app.width), height: r2(app.height) } : null,
    modalRect: modalRect ? { x: r2(modalRect.x), y: r2(modalRect.y), width: r2(modalRect.width), height: r2(modalRect.height), right: r2(modalRect.right), bottom: r2(modalRect.bottom) } : null,
  };
  const vars = {
    bg: cs.getPropertyValue('--bg').trim(),
    fg: cs.getPropertyValue('--fg').trim(),
    muted: cs.getPropertyValue('--muted').trim(),
    accent: cs.getPropertyValue('--accent').trim(),
    accentCyan: cs.getPropertyValue('--accent-cyan').trim(),
    warn: cs.getPropertyValue('--warn').trim(),
    danger: cs.getPropertyValue('--danger').trim(),
    weightRegular: cs.getPropertyValue('--weight-regular').trim(),
    weightMedium: cs.getPropertyValue('--weight-medium').trim(),
    weightSemibold: cs.getPropertyValue('--weight-semibold').trim(),
    fontSans: cs.getPropertyValue('--font-sans').trim(),
    fontDisplay: cs.getPropertyValue('--font-display').trim(),
    fontMono: cs.getPropertyValue('--font-mono').trim(),
    motionFast: cs.getPropertyValue('--motion-fast').trim(),
    motionBase: cs.getPropertyValue('--motion-base').trim(),
    popupWidth: cs.getPropertyValue('--popup-width').trim(),
  };
  const tokens = {
    colorScheme: cs.colorScheme,
    bodyBackground: getComputedStyle(body).backgroundColor,
    htmlBackground: cs.backgroundColor,
    bodyColor: getComputedStyle(body).color,
    bodyFontFamily: getComputedStyle(body).fontFamily,
    vars,
  };
  const tabHeadersEl = document.getElementById('tab-headers');
  const tabPairEl = document.getElementById('tab-pair');
  const importPane = document.getElementById('import-pane');
  const exportPane = document.getElementById('export-pane');
  const tabHeadersVisible = !!tabHeadersEl && !tabHeadersEl.classList.contains('hidden');
  const tabPairVisible = !!tabPairEl && !tabPairEl.classList.contains('hidden');
  const importWarning = document.getElementById('import-warning');
  const state = {
    visibleTab: tabHeadersVisible ? 'headers' : tabPairVisible ? 'pair' : 'unknown',
    tabHeadersVisible,
    tabPairVisible,
    tabHeadersSelected: document.getElementById('tab-btn-headers')?.getAttribute('aria-selected') === 'true',
    tabPairSelected: document.getElementById('tab-btn-pair')?.getAttribute('aria-selected') === 'true',
    rows: document.querySelectorAll('#headers-list .header-row').length,
    profileLabel: (document.getElementById('profile-trigger-label')?.textContent || '').trim(),
    statusText: (document.getElementById('status')?.textContent || '').trim(),
    overviewItems: document.querySelectorAll('#overview li').length,
    modalIoVisible: !!modalIo && !modalIo.classList.contains('hidden'),
    importPaneVisible: !!importPane && !importPane.classList.contains('hidden'),
    exportPaneVisible: !!exportPane && !exportPane.classList.contains('hidden'),
    previewItems: document.querySelectorAll('#import-preview .curl-item').length,
    importWarningVisible: !!importWarning && !importWarning.classList.contains('hidden'),
    importFeedback: (document.getElementById('import-feedback')?.textContent || '').trim(),
    activeElementId: document.activeElement?.id || null,
  };
  const contrastViolations = [];
  const weightViolations = [];
  const unnamedInteractive = [];
  let checkedElements = 0;
  let checkedTextNodes = 0;
  let interactiveCount = 0;
  let minContrast = null;
  for (const el of Array.from(document.querySelectorAll('body *'))) {
    if (!isVisible(el)) continue;
    checkedElements += 1;
    const tag = el.tagName.toLowerCase();
    if (['script', 'style', 'svg', 'path'].includes(tag)) continue;
    const st = getComputedStyle(el);
    if (Number(st.fontWeight) >= 700) weightViolations.push({ tag, className: String(el.className || '').slice(0, 60), fontWeight: Number(st.fontWeight) });
    for (const node of el.childNodes) {
      if (node.nodeType !== 3) continue;
      const text = (node.textContent || '').trim();
      if (!text || isExempt(el)) continue;
      const fg0 = parseRgb(st.color);
      if (!fg0) continue;
      const bg = effBg(el);
      const fg = fg0.a < 1 ? blend(fg0, bg) : fg0;
      const cr = ratio(fg, bg);
      checkedTextNodes += 1;
      if (minContrast === null || cr < minContrast) minContrast = cr;
      const fontSize = parseFloat(st.fontSize);
      const large = fontSize >= 24 || (fontSize >= 18.66 && Number(st.fontWeight) >= 600);
      const need = large ? 3 : 4.5;
      if (cr < need) contrastViolations.push({ text: text.slice(0, 40), tag, className: String(el.className || '').slice(0, 40), ratio: r2(cr), need, color: st.color });
    }
  }
  for (const el of document.querySelectorAll('button, input, select, textarea, [role="button"], [role="tab"], [role="combobox"], [role="option"], a[href]')) {
    if (!isVisible(el)) continue;
    interactiveCount += 1;
    const labelledBy = el.getAttribute('aria-labelledby');
    const name = (el.getAttribute('aria-label') || '').trim()
      || (labelledBy ? (document.getElementById(labelledBy)?.textContent || '').trim() : '')
      || (el.getAttribute('title') || '').trim()
      || (el.id ? (document.querySelector('label[for="' + el.id + '"]')?.textContent || '').trim() : '')
      || (el.closest('label')?.textContent || '').trim()
      || (el.textContent || '').trim()
      || (el.getAttribute('placeholder') || '').trim();
    if (!name) unnamedInteractive.push({ tag: el.tagName.toLowerCase(), type: el.getAttribute('type'), id: el.id, className: String(el.className || '').slice(0, 60) });
  }
  const a11y = {
    checkedElements,
    checkedTextNodes,
    interactiveCount,
    minContrastRatio: minContrast === null ? null : r2(minContrast),
    contrastViolationCount: contrastViolations.length,
    contrastViolations: contrastViolations.slice(0, 10),
    fontWeightViolationCount: weightViolations.length,
    fontWeightViolations: weightViolations.slice(0, 10),
    unnamedInteractiveCount: unnamedInteractive.length,
    unnamedInteractive: unnamedInteractive.slice(0, 10),
  };
  return { geometry, tokens, state, a11y };
})()`;
}

function evaluatePanelState(panel, state) {
  if (!state || typeof state !== 'object') return { statePresent: false };
  if (panel === 'headers') {
    return {
      headersTabVisible: state.visibleTab === 'headers' && state.tabHeadersVisible === true && state.tabHeadersSelected === true,
      headersRows: state.rows === 5,
      profileLabel: state.profileLabel === 'ppe-checkout-long-profile-name',
      modalClosed: state.modalIoVisible === false,
    };
  }
  if (panel === 'pair') {
    return {
      pairTabVisible: state.visibleTab === 'pair' && state.tabPairVisible === true && state.tabPairSelected === true,
      overviewRendered: state.overviewItems === 5,
      pairStatus: state.statusText === 'fixture-ready: paired default',
      modalClosed: state.modalIoVisible === false,
    };
  }
  if (panel === 'import-export') {
    return {
      modalOpen: state.modalIoVisible === true,
      importPaneActive: state.importPaneVisible === true && state.exportPaneVisible === false,
      previewRendered: state.previewItems === 3,
      sensitiveWarning: state.importWarningVisible === true,
      importFeedback: state.importFeedback.includes('已选 3 条'),
    };
  }
  return { knownPanel: false };
}

function evaluateAssertions({ entry, audit, pngDims, tokensMeta, popupWidthPx }) {
  const themeColors = tokensMeta?.colors?.[entry.theme] ?? {};
  const typography = tokensMeta?.typography ?? {};
  const weights = tokensMeta?.weights ?? {};
  const expectedBgRgb = hexToRgbString(themeColors.bg);
  const tokens = audit.tokens;
  const vars = tokens.vars;
  const colorMismatches = [];
  for (const [jsonKey, varKey] of COLOR_TOKEN_MAP) {
    const expected = normalizeCssValue(themeColors[jsonKey]);
    const actual = normalizeCssValue(vars[varKey]);
    if (!expected || expected !== actual) colorMismatches.push({ token: `--${varKey.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)}`, expected, actual });
  }
  const weightMismatches = [];
  for (const [jsonKey, varKey] of [['regular', 'weightRegular'], ['medium', 'weightMedium'], ['semibold', 'weightSemibold']]) {
    const expected = String(weights[jsonKey] ?? '');
    const actual = normalizeCssValue(vars[varKey]);
    if (!expected || expected !== actual) weightMismatches.push({ token: varKey, expected, actual });
  }
  const fontMismatches = [];
  const fontPairs = [
    ['font-sans', typography.fontSans, vars.fontSans],
    ['font-display', typography.fontDisplay, vars.fontDisplay],
    ['font-mono', typography.fontMono, vars.fontMono],
  ];
  for (const [name, expectedValue, actualValue] of fontPairs) {
    if (normalizeFontStack(expectedValue) !== normalizeFontStack(actualValue)) fontMismatches.push({ token: name, expected: normalizeFontStack(expectedValue), actual: normalizeFontStack(actualValue) });
  }
  if (normalizeFontStack(tokens.bodyFontFamily) !== normalizeFontStack(vars.fontSans)) {
    fontMismatches.push({ token: 'body.fontFamily', expected: normalizeFontStack(vars.fontSans), actual: normalizeFontStack(tokens.bodyFontFamily) });
  }
  const geometry = audit.geometry;
  const overflowBoundPx = computeExpectedOverflow(entry.width, popupWidthPx);
  const modal = geometry.modalRect;
  const modalInside = Boolean(modal)
    && modal.x >= -0.5
    && modal.y >= -0.5
    && modal.right <= entry.width + 0.5
    && modal.bottom <= entry.height + 0.5;
  const app = geometry.appRect;
  const appInside = Boolean(app)
    && app.width > 0
    && app.height > 0
    && app.x >= -0.5
    && app.y >= -0.5
    && app.x < entry.width
    && app.y < entry.height;
  const withinViewport = entry.panel === 'import-export' ? modalInside : appInside;
  const panelAssertions = evaluatePanelState(entry.panel, audit.state);
  const checks = {
    pngDimensions: pngDims.width === entry.width && pngDims.height === entry.height,
    themeBackground: normalizeRgb(tokens.bodyBackground) === normalizeRgb(expectedBgRgb),
    themeColorScheme: String(tokens.colorScheme || '').split(/\s+/).includes(entry.theme),
    motionReduced: vars.motionFast === '0ms' && vars.motionBase === '0ms',
    popupWidthToken: vars.popupWidth === `${popupWidthPx}px`,
    tokenVarsMatch: colorMismatches.length === 0 && weightMismatches.length === 0,
    fontStackMatch: fontMismatches.length === 0,
    viewportMetrics: geometry.viewportWidth === entry.width
      && geometry.viewportHeight === entry.height
      && geometry.devicePixelRatio === 1
      && geometry.clientWidth === entry.width,
    horizontalOverflowWithinBound: Number.isFinite(geometry.horizontalOverflowPx)
      && geometry.horizontalOverflowPx >= 0
      && geometry.horizontalOverflowPx <= overflowBoundPx,
    panelWithinViewport: withinViewport,
    contrastA11y: audit.a11y.contrastViolationCount === 0 && audit.a11y.checkedTextNodes > 0,
    fontWeightA11y: audit.a11y.fontWeightViolationCount === 0,
    interactiveNameA11y: audit.a11y.unnamedInteractiveCount === 0 && audit.a11y.interactiveCount > 0,
    panelOperation: Object.values(panelAssertions).every(Boolean),
  };
  return {
    checks,
    panelAssertions,
    overflowBoundPx,
    expectedBgRgb,
    mismatches: { colorMismatches, weightMismatches, fontMismatches },
  };
}

function createTelemetry() {
  return {
    requests: { total: 0, loopback: 0, nonNetwork: 0, unexpected: 0, unexpectedUrls: [] },
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    failedRequests: [],
    httpErrors: [],
    logErrors: [],
    logWarnings: [],
  };
}

function attachTelemetry(browserCdp, telemetry, getSessionId) {
  const isPageSession = message => Boolean(message.sessionId) && message.sessionId === getSessionId();
  browserCdp.on('Network.requestWillBeSent', message => {
    if (!isPageSession(message)) return;
    const url = message.params?.request?.url;
    if (!url) return;
    telemetry.requests.total += 1;
    const cls = classifyNetworkUrl(url);
    if (cls === 'loopback') telemetry.requests.loopback += 1;
    else if (cls === 'non-network') telemetry.requests.nonNetwork += 1;
    else {
      telemetry.requests.unexpected += 1;
      if (telemetry.requests.unexpectedUrls.length < 20) telemetry.requests.unexpectedUrls.push(url);
    }
  });
  browserCdp.on('Network.responseReceived', message => {
    if (!isPageSession(message)) return;
    const response = message.params?.response;
    if (response && Number(response.status) >= 400 && telemetry.httpErrors.length < 20) {
      telemetry.httpErrors.push({ url: response.url ?? null, status: response.status ?? null, type: message.params?.type ?? null });
    }
  });
  browserCdp.on('Network.loadingFailed', message => {
    if (!isPageSession(message)) return;
    const params = message.params || {};
    if (params.canceled || params.errorText === 'net::ERR_ABORTED') return;
    if (telemetry.failedRequests.length < 20) telemetry.failedRequests.push({ errorText: params.errorText ?? null, type: params.type ?? null });
  });
  browserCdp.on('Runtime.consoleAPICalled', message => {
    if (!isPageSession(message)) return;
    const type = message.params?.type;
    if (type !== 'error' && type !== 'warning') return;
    const text = (message.params?.args || []).map(arg => arg.value ?? arg.description ?? arg.unserializableValue ?? '').join(' ');
    const bucket = type === 'error' ? telemetry.consoleErrors : telemetry.consoleWarnings;
    if (bucket.length < 20) bucket.push({ text });
  });
  browserCdp.on('Runtime.exceptionThrown', message => {
    if (!isPageSession(message)) return;
    const details = message.params?.exceptionDetails || {};
    if (telemetry.pageErrors.length < 20) {
      telemetry.pageErrors.push({ text: details.text || 'exception', description: details.exception?.description ?? null });
    }
  });
  browserCdp.on('Log.entryAdded', message => {
    if (!isPageSession(message)) return;
    const entry = message.params?.entry;
    if (!entry || (entry.level !== 'error' && entry.level !== 'warning')) return;
    const bucket = entry.level === 'error' ? telemetry.logErrors : telemetry.logWarnings;
    if (bucket.length < 20) bucket.push({ source: entry.source ?? null, text: entry.text ?? '', url: entry.url ?? null });
  });
}

function sanitizeCleanup(cleanup) {
  return {
    browserCloseRequested: cleanup?.browserCloseRequested === true,
    browserExited: cleanup?.browserExited === true,
    browserExitCode: cleanup?.browserExitCode ?? null,
    browserSignal: cleanup?.browserSignal ?? null,
    forceKilled: cleanup?.forceKilled === true,
    leftoverProcessCount: Number.isInteger(cleanup?.leftoverProcessCount) ? cleanup.leftoverProcessCount : -1,
    serverClosed: cleanup?.serverClosed === true,
    profileRemoved: cleanup?.profileRemoved === true,
    errors: Array.isArray(cleanup?.errors) ? cleanup.errors.slice() : ['cleanup-missing'],
  };
}

async function waitUntil(predicate, timeoutMs, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return true;
    } catch (error) {
      lastError = error;
    }
    await delay(intervalMs);
  }
  throw new Error(`waitUntil 超时${lastError ? `：${lastError.message}` : ''}`);
}

async function captureOne(ctx, entry) {
  const startedHr = performance.now();
  const capture = {
    index: entry.index,
    id: entry.id,
    panel: entry.panel,
    panelLabel: entry.panelLabel,
    width: entry.width,
    height: entry.height,
    theme: entry.theme,
    round: entry.round,
    ok: false,
    error: null,
    png: null,
    operation: null,
    assertions: null,
    geometry: null,
    tokens: null,
    a11y: null,
    durationMs: null,
  };
  const actions = [];
  const parkMouse = async () => {
    await ctx.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.max(0, entry.width - 2), y: Math.max(0, entry.height - 2) });
  };
  try {
    await ctx.send('Emulation.setDeviceMetricsOverride', {
      width: entry.width,
      height: entry.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const opposite = entry.theme === 'dark' ? 'light' : 'dark';
    await ctx.send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-color-scheme', value: opposite },
        { name: 'prefers-reduced-motion', value: 'reduce' },
      ],
    });
    actions.push(`emulate:${entry.width}x${entry.height}@1x`);
    actions.push(`theme:initial=${opposite}`);
    await ctx.send('Page.navigate', { url: 'about:blank' });
    await ctx.send('Page.navigate', { url: ctx.pageUrl });
    actions.push('navigate:pair.html?scenario=populated');
    await waitUntil(() => ctx.evaluate(ctx.readyExpression).then(Boolean), 10000);
    await ctx.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
    actions.push('wait:fixture-ready');
    await ctx.send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-color-scheme', value: entry.theme },
        { name: 'prefers-reduced-motion', value: 'reduce' },
      ],
    });
    await waitUntil(
      () => ctx.evaluate(`(() => {
        const bg = getComputedStyle(document.body).backgroundColor;
        const scheme = getComputedStyle(document.documentElement).colorScheme;
        return bg.replace(/\\s+/g, '') === ${JSON.stringify(normalizeRgb(ctx.expectedBgRgbByTheme[entry.theme]))} && String(scheme).split(/\\s+/).includes(${JSON.stringify(entry.theme)});
      })()`).then(Boolean),
      3000,
    );
    await ctx.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
    actions.push(`theme:switch:${opposite}->${entry.theme}`);
    await parkMouse();
    if (entry.panel === 'headers') {
      const defaultHeaders = await ctx.evaluate(`document.getElementById('tab-btn-headers')?.getAttribute('aria-selected') === 'true' && !document.getElementById('tab-headers')?.classList.contains('hidden') && document.getElementById('tab-pair')?.classList.contains('hidden')`);
      if (defaultHeaders !== true) throw new Error('headers-default-tab-not-active');
      actions.push('verify:headers-default-tab');
    } else if (entry.panel === 'pair') {
      await ctx.clickSelector('#tab-btn-pair');
      await parkMouse();
      await waitUntil(() => ctx.evaluate(`(() => {
        const btn = document.getElementById('tab-btn-pair');
        const tab = document.getElementById('tab-pair');
        return btn?.getAttribute('aria-selected') === 'true' && !!tab && !tab.classList.contains('hidden') && document.getElementById('tab-headers')?.classList.contains('hidden');
      })()`).then(Boolean), 3000);
      await ctx.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
      actions.push('click:#tab-btn-pair');
    } else if (entry.panel === 'import-export') {
      await ctx.clickSelector('#btn-header-io');
      await parkMouse();
      await waitUntil(() => ctx.evaluate(`(() => {
        const modal = document.getElementById('modal-io');
        return !!modal && !modal.classList.contains('hidden') && document.activeElement?.id === 'import-text';
      })()`).then(Boolean), 3000);
      await ctx.send('Input.insertText', { text: IMPORT_FIXTURE_TEXT });
      await waitUntil(() => ctx.evaluate(`(() => {
        const warning = document.getElementById('import-warning');
        const feedback = document.getElementById('import-feedback')?.textContent || '';
        return document.querySelectorAll('#import-preview .curl-item').length === 3 && !!warning && !warning.classList.contains('hidden') && feedback.includes('已选 3 条');
      })()`).then(Boolean), 3000);
      await ctx.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
      actions.push('click:#btn-header-io');
      actions.push('type:#import-text');
    } else {
      throw new Error(`未知面板：${entry.panel}`);
    }
    const audit = await ctx.evaluate(ctx.auditExpression);
    if (!audit || typeof audit !== 'object' || !audit.geometry || !audit.tokens || !audit.state || !audit.a11y) {
      throw new Error('page-audit-invalid');
    }
    const shot = await ctx.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, 20000);
    const png = Buffer.from(String(shot?.data || ''), 'base64');
    const dims = parsePngDimensions(png);
    const file = `${entry.id}.png`;
    await writeFile(path.join(ctx.screenshotsDir, file), png);
    const evaluation = evaluateAssertions({
      entry,
      audit,
      pngDims: dims,
      tokensMeta: ctx.tokensMeta,
      popupWidthPx: ctx.popupWidthPx,
    });
    capture.png = { file, bytes: png.length, sha256: sha256Hex(png), width: dims.width, height: dims.height };
    capture.geometry = {
      ...audit.geometry,
      overflowBoundPx: evaluation.overflowBoundPx,
      expectedPopupWidthPx: ctx.popupWidthPx,
    };
    capture.tokens = {
      ...audit.tokens,
      expectedBackgroundRgb: evaluation.expectedBgRgb,
      mismatches: evaluation.mismatches,
    };
    capture.a11y = audit.a11y;
    capture.operation = {
      actions,
      panelState: audit.state,
      assertions: evaluation.panelAssertions,
      passed: Object.values(evaluation.panelAssertions).every(Boolean),
    };
    capture.assertions = evaluation.checks;
    const failedChecks = Object.entries(evaluation.checks).filter(([, value]) => value !== true).map(([key]) => key);
    capture.ok = failedChecks.length === 0;
    capture.error = failedChecks.length === 0 ? null : `assertions-failed:${failedChecks.join(',')}`;
  } catch (error) {
    capture.error = String(error?.message || error);
    capture.ok = false;
  }
  capture.durationMs = round2(performance.now() - startedHr);
  return capture;
}

export function buildComparisons(captures) {
  const list = Array.isArray(captures) ? captures : [];
  const byKey = new Map(list.map(capture => [capture.id, capture]));
  const states = [];
  for (const viewport of WIDTHS) {
    for (const theme of THEMES) {
      for (const panel of PANELS) {
        const stateId = `${panel.id}-${viewport.width}-${theme}`;
        const rounds = ROUNDS.map(round => {
          const capture = byKey.get(captureId(panel.id, viewport.width, theme, round));
          return {
            round,
            ok: capture?.ok === true,
            sha256: capture?.png?.sha256 ?? null,
            bytes: capture?.png?.bytes ?? null,
          };
        });
        const hashes = rounds.map(item => item.sha256);
        const identicalAcrossRounds = rounds.every(item => item.ok && typeof item.sha256 === 'string')
          && new Set(hashes).size === 1;
        states.push({ stateId, panel: panel.id, width: viewport.width, theme, rounds, identicalAcrossRounds });
      }
    }
  }
  const themePairs = [];
  for (const round of ROUNDS) {
    for (const viewport of WIDTHS) {
      for (const panel of PANELS) {
        const dark = byKey.get(captureId(panel.id, viewport.width, 'dark', round));
        const light = byKey.get(captureId(panel.id, viewport.width, 'light', round));
        const darkSha = dark?.png?.sha256 ?? null;
        const lightSha = light?.png?.sha256 ?? null;
        themePairs.push({
          panel: panel.id,
          width: viewport.width,
          round,
          darkSha256: darkSha,
          lightSha256: lightSha,
          distinct: Boolean(darkSha && lightSha && darkSha !== lightSha),
        });
      }
    }
  }
  return { states, themePairs };
}

export function summarizeCaptures(captures, popupWidthPx = 420) {
  const list = Array.isArray(captures) ? captures : [];
  const byPanel = Object.fromEntries(PANELS.map(panel => [panel.id, 0]));
  const byWidth = Object.fromEntries(WIDTHS.map(viewport => [String(viewport.width), 0]));
  const byTheme = Object.fromEntries(THEMES.map(theme => [theme, 0]));
  const byRound = Object.fromEntries(ROUNDS.map(round => [String(round), 0]));
  let succeeded = 0;
  let failed = 0;
  let totalBytes = 0;
  for (const capture of list) {
    if (capture?.ok === true) succeeded += 1;
    else failed += 1;
    if (Object.hasOwn(byPanel, capture?.panel)) byPanel[capture.panel] += 1;
    if (Object.hasOwn(byWidth, String(capture?.width))) byWidth[String(capture.width)] += 1;
    if (Object.hasOwn(byTheme, capture?.theme)) byTheme[capture.theme] += 1;
    if (Object.hasOwn(byRound, String(capture?.round))) byRound[String(capture.round)] += 1;
    if (Number.isInteger(capture?.png?.bytes)) totalBytes += capture.png.bytes;
  }
  const comparisons = buildComparisons(list);
  const knownFindings = [];
  const overflowByWidth = new Map();
  for (const capture of list) {
    const overflow = capture?.geometry?.horizontalOverflowPx;
    if (Number.isFinite(overflow) && overflow > 0) {
      const entry = overflowByWidth.get(capture.width) ?? { width: capture.width, overflowPx: overflow, captures: 0 };
      entry.overflowPx = Math.max(entry.overflowPx, overflow);
      entry.captures += 1;
      overflowByWidth.set(capture.width, entry);
    }
  }
  for (const entry of overflowByWidth.values()) {
    knownFindings.push({
      code: 'VIEWPORT_NARROWER_THAN_POPUP_WIDTH',
      width: entry.width,
      horizontalOverflowPx: entry.overflowPx,
      captures: entry.captures,
      popupWidthPx,
      detail: `视口 ${entry.width}px 小于固定 --popup-width ${popupWidthPx}px，产生 ${entry.overflowPx}px 水平溢出；由设计令牌推导上界 fail-closed 校验并记录，等待 KR1.6b 响应式布局合入。`,
    });
  }
  return {
    summary: {
      expectedCaptures: EXPECTED_CAPTURE_COUNT,
      captured: list.length,
      succeeded,
      failed,
      uniqueStates: EXPECTED_UNIQUE_STATES,
      rounds: ROUNDS.length,
      byPanel,
      byWidth,
      byTheme,
      byRound,
      totalBytes,
      identicalStates: comparisons.states.filter(item => item.identicalAcrossRounds).length,
      themePairsDistinct: comparisons.themePairs.filter(item => item.distinct).length,
    },
    comparisons,
    knownFindings,
  };
}

async function verifyArtifactsOnDisk(captures, screenshotsDir) {
  const mismatches = [];
  for (const capture of Array.isArray(captures) ? captures : []) {
    if (!capture?.png?.file) {
      mismatches.push({ id: capture?.id ?? null, reason: 'missing-png-record' });
      continue;
    }
    try {
      const buffer = await readFile(path.join(screenshotsDir, capture.png.file));
      const dims = parsePngDimensions(buffer);
      if (buffer.length !== capture.png.bytes) mismatches.push({ id: capture.id, reason: 'bytes-mismatch', expected: capture.png.bytes, actual: buffer.length });
      if (sha256Hex(buffer) !== capture.png.sha256) mismatches.push({ id: capture.id, reason: 'sha256-mismatch' });
      if (dims.width !== capture.width || dims.height !== capture.height) mismatches.push({ id: capture.id, reason: 'dimensions-mismatch', expected: `${capture.width}x${capture.height}`, actual: `${dims.width}x${dims.height}` });
    } catch (error) {
      mismatches.push({ id: capture.id, reason: 'unreadable', error: String(error?.message || error) });
    }
  }
  return {
    verified: mismatches.length === 0 && (Array.isArray(captures) ? captures.length : 0) === EXPECTED_CAPTURE_COUNT,
    checked: Array.isArray(captures) ? captures.length : 0,
    mismatches,
  };
}

export function collectFailures(report) {
  const failures = [];
  const fail = (code, detail) => failures.push({ code, detail });
  if (!report || typeof report !== 'object') {
    fail('REPORT_MISSING', 'report object required');
    return failures;
  }
  if (report.schema !== SCHEMA) fail('SCHEMA_MISMATCH', `expected ${SCHEMA}`);
  if (report.fatalError) fail('FATAL_ERROR', String(report.fatalError));
  if (report.outputError) fail('OUTPUT_FAILED', String(report.outputError));
  const commit = report.commit;
  if (!commit || !/^[0-9a-f]{40}$/.test(String(commit.sha || ''))) fail('GIT_METADATA_INVALID', 'commit.sha must be 40-char hex');
  if (commit?.dirty !== false) fail('GIT_DIRTY', 'working tree must be clean at capture time');
  const tokenCheck = report.tokenCheck;
  if (!tokenCheck || tokenCheck.ok !== true || !Array.isArray(tokenCheck.violations) || tokenCheck.violations.length > 0) {
    fail('TOKEN_CHECK_FAILED', 'design token verification failed');
  }
  const browser = report.browser;
  if (!browser || typeof browser.version !== 'string' || !browser.version || !Array.isArray(browser.launchArgs)) {
    fail('BROWSER_INFO_MISSING', 'browser version and launchArgs required');
  } else {
    const joined = browser.launchArgs.join(' ');
    for (const required of ISOLATION_ARGS) {
      if (!joined.includes(required)) fail('BROWSER_ISOLATION_INVALID', `missing launch arg: ${required}`);
    }
    if (!joined.includes('--disable-extensions')) fail('BROWSER_ISOLATION_INVALID', 'extensions must be disabled');
    if (!joined.includes('--window-size=1440,900')) fail('BROWSER_ISOLATION_INVALID', 'launch window size must be 1440,900');
  }
  const config = report.config || {};
  if (config.schema !== SCHEMA
    || config.rounds !== ROUNDS.length
    || config.expectedCaptures !== EXPECTED_CAPTURE_COUNT
    || config.deviceScaleFactor !== 1
    || config.mobile !== false
    || config.reducedMotion !== 'reduce'
    || JSON.stringify(config.panelIds) !== JSON.stringify(PANELS.map(panel => panel.id))
    || JSON.stringify(config.viewports) !== JSON.stringify(WIDTHS)
    || JSON.stringify(config.themes) !== JSON.stringify(THEMES)) {
    fail('CONFIG_INVALID', 'fixed viewport/theme/panel/round configuration drifted');
  }
  if (!config.targetFileHashes || !TARGET_FILES.every(name => /^[0-9a-f]{64}$/.test(String(config.targetFileHashes?.[name] || '')))) {
    fail('CONFIG_INVALID', 'extension target file hashes missing');
  }
  if (!config.fixtureScriptHash || !/^[0-9a-f]{64}$/.test(String(config.fixtureScriptHash))) fail('CONFIG_INVALID', 'fixture script hash missing');
  if (!report.seed || report.seed.kind !== 'none' || report.seed.value !== 0) fail('SEED_INVALID', 'seed must be fixed deterministic none/0');
  const captures = Array.isArray(report.captures) ? report.captures : [];
  if (captures.length !== EXPECTED_CAPTURE_COUNT) fail('CAPTURE_COUNT_MISMATCH', `expected ${EXPECTED_CAPTURE_COUNT}, got ${captures.length}`);
  const plan = buildMatrixPlan();
  const expectedIds = new Set(plan.map(item => item.id));
  const byId = new Map();
  for (const capture of captures) {
    if (!capture || typeof capture !== 'object') {
      fail('CAPTURE_INVALID', 'capture must be object');
      continue;
    }
    if (byId.has(capture.id)) fail('CAPTURE_DUPLICATE', capture.id);
    else byId.set(capture.id, capture);
    if (!expectedIds.has(capture.id)) fail('CAPTURE_UNEXPECTED', String(capture.id));
  }
  for (let i = 0; i < plan.length; i += 1) {
    const expected = plan[i];
    const capture = byId.get(expected.id);
    if (!capture) {
      fail('CAPTURE_MISSING', expected.id);
      continue;
    }
    if (capture.index !== expected.index
      || capture.panel !== expected.panel
      || capture.width !== expected.width
      || capture.height !== expected.height
      || capture.theme !== expected.theme
      || capture.round !== expected.round) {
      fail('CAPTURE_PLAN_MISMATCH', expected.id);
    }
    if (capture.ok !== true) {
      fail('CAPTURE_FAILED', `${expected.id}${capture.error ? `:${capture.error}` : ''}`);
    }
    if (!capture.png
      || capture.png.file !== `${expected.id}.png`
      || !Number.isInteger(capture.png.bytes)
      || capture.png.bytes <= 0
      || !/^[0-9a-f]{64}$/.test(String(capture.png.sha256 || ''))
      || capture.png.width !== expected.width
      || capture.png.height !== expected.height) {
      fail('CAPTURE_ARTIFACT_INVALID', expected.id);
    }
    const assertions = capture.assertions && typeof capture.assertions === 'object' ? capture.assertions : {};
    for (const key of ASSERTION_KEYS) {
      if (assertions[key] !== true) fail('CAPTURE_ASSERTION_FAILED', `${expected.id}:${key}`);
    }
    for (const [key, value] of Object.entries(assertions)) {
      if (value !== true) fail('CAPTURE_ASSERTION_FAILED', `${expected.id}:${key}`);
    }
    if (!capture.operation || capture.operation.passed !== true) fail('CAPTURE_OPERATION_FAILED', expected.id);
  }
  const comparisons = report.comparisons || {};
  const states = Array.isArray(comparisons.states) ? comparisons.states : [];
  if (states.length !== EXPECTED_UNIQUE_STATES) fail('COMPARISON_STATE_COUNT_MISMATCH', `expected ${EXPECTED_UNIQUE_STATES}, got ${states.length}`);
  for (const state of states) {
    if (state.identicalAcrossRounds !== true) fail('ROUND_INCONSISTENT', String(state.stateId ?? 'unknown'));
  }
  const themePairs = Array.isArray(comparisons.themePairs) ? comparisons.themePairs : [];
  if (themePairs.length !== EXPECTED_THEME_PAIRS) fail('COMPARISON_THEME_PAIR_COUNT_MISMATCH', `expected ${EXPECTED_THEME_PAIRS}, got ${themePairs.length}`);
  for (const pair of themePairs) {
    if (pair.distinct !== true) fail('THEME_NOT_DISTINCT', `${pair.panel}-${pair.width}-r${pair.round}`);
  }
  const telemetry = report.telemetry;
  if (!telemetry || typeof telemetry !== 'object') {
    fail('TELEMETRY_MISSING', 'telemetry block required');
  } else {
    if (!telemetry.requests || telemetry.requests.unexpected !== 0) {
      fail('UNEXPECTED_NETWORK', telemetry.requests?.unexpectedUrls?.slice(0, 3).join(', ') || 'unexpected non-loopback requests');
    }
    for (const [key, code] of [
      ['consoleErrors', 'CONSOLE_ERROR'],
      ['pageErrors', 'PAGE_ERROR'],
      ['failedRequests', 'REQUEST_FAILED'],
      ['httpErrors', 'HTTP_ERROR'],
      ['logErrors', 'LOG_ERROR'],
    ]) {
      if (!Array.isArray(telemetry[key]) || telemetry[key].length > 0) {
        fail(code, `${key} must be empty (got ${Array.isArray(telemetry[key]) ? telemetry[key].length : 'missing'})`);
      }
    }
  }
  const artifacts = report.artifacts;
  if (!artifacts || artifacts.verified !== true || artifacts.checked !== EXPECTED_CAPTURE_COUNT || !Array.isArray(artifacts.mismatches) || artifacts.mismatches.length > 0) {
    fail('ARTIFACT_VERIFICATION_FAILED', artifacts?.mismatches?.map(item => `${item.id}:${item.reason}`).slice(0, 3).join(', ') || 'artifact verification incomplete');
  }
  const cleanup = report.cleanup;
  if (!cleanup
    || cleanup.browserExited !== true
    || cleanup.profileRemoved !== true
    || cleanup.serverClosed !== true
    || cleanup.leftoverProcessCount !== 0
    || !Array.isArray(cleanup.errors)
    || cleanup.errors.length > 0) {
    fail('CLEANUP_FAILED', 'browser shutdown must be verified: exited, 0 leftover processes, server closed, profile removed, no errors');
  }
  const summary = report.summary || {};
  if (summary.expectedCaptures !== EXPECTED_CAPTURE_COUNT
    || summary.captured !== EXPECTED_CAPTURE_COUNT
    || summary.succeeded !== EXPECTED_CAPTURE_COUNT
    || summary.failed !== 0
    || summary.uniqueStates !== EXPECTED_UNIQUE_STATES
    || summary.rounds !== ROUNDS.length
    || summary.identicalStates !== EXPECTED_UNIQUE_STATES
    || summary.themePairsDistinct !== EXPECTED_THEME_PAIRS
    || !PANELS.every(panel => summary.byPanel?.[panel.id] === 18)
    || !WIDTHS.every(viewport => summary.byWidth?.[String(viewport.width)] === 18)
    || !THEMES.every(theme => summary.byTheme?.[theme] === 27)
    || !ROUNDS.every(round => summary.byRound?.[String(round)] === 18)
    || !(summary.totalBytes > 0)) {
    fail('SUMMARY_MISMATCH', 'summary counts must equal 54 captures / 18 identical states / 27 distinct theme pairs');
  }
  return failures;
}

export function computeExitCode(report) {
  return collectFailures(report).length === 0 ? 0 : 1;
}

async function collectTargetHashes(extensionsDir) {
  const hashes = {};
  for (const name of TARGET_FILES) {
    const raw = await readFile(path.join(extensionsDir, name));
    hashes[name] = sha256Hex(raw);
  }
  return hashes;
}

function buildReadyExpression(extensionVersion) {
  return `(() => {
    if (document.readyState !== 'complete') return false;
    if (document.getElementById('ext-version')?.textContent !== ${JSON.stringify(`v${extensionVersion}`)}) return false;
    if ((document.getElementById('profile-trigger-label')?.textContent || '').trim() !== 'ppe-checkout-long-profile-name') return false;
    if (document.querySelectorAll('#headers-list .header-row').length !== 5) return false;
    if ((document.getElementById('status')?.textContent || '').trim() !== 'fixture-ready: paired default') return false;
    return true;
  })()`;
}

async function runMatrix(options) {
  const startedAt = new Date();
  const startedHr = performance.now();
  const screenshotsDir = path.resolve(options.screenshots);
  await mkdir(screenshotsDir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(EXTENSIONS_DIR, 'manifest.json'), 'utf8'));
  const tokensJson = JSON.parse(await readFile(path.join(EXTENSIONS_DIR, 'design-tokens.json'), 'utf8'));
  const tokensCssRaw = await readFile(path.join(EXTENSIONS_DIR, 'tokens.css'), 'utf8');
  const popupWidthPx = readPopupWidthPx(tokensCssRaw);
  const fixtureScript = buildFixtureScript();
  const git = readGitInfo();
  const tokenCheck = await verifyDesignTokens({ root: REPO_ROOT });
  const targetFileHashes = await collectTargetHashes(EXTENSIONS_DIR);
  const report = {
    schema: SCHEMA,
    ok: false,
    exitCode: 1,
    generatedAt: { startedAt: startedAt.toISOString(), finishedAt: null, durationMs: null },
    commit: git,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      cpuCount: os.cpus().length,
    },
    seed: {
      kind: 'none',
      value: 0,
      description: '固定夹具与视口捕获，无随机数、无墙钟相关页面内容；prefers-reduced-motion: reduce 归零动效。',
    },
    config: {
      schema: SCHEMA,
      panelIds: PANELS.map(panel => panel.id),
      viewports: WIDTHS,
      themes: THEMES,
      rounds: ROUNDS.length,
      expectedCaptures: EXPECTED_CAPTURE_COUNT,
      deviceScaleFactor: 1,
      mobile: false,
      reducedMotion: 'reduce',
      fixture: 'populated',
      page: 'pair.html?scenario=populated',
      extensionVersion: String(manifest.version),
      popupWidthPx,
      fixtureScriptHash: sha256Hex(Buffer.from(fixtureScript, 'utf8')),
      targetFileHashes,
      importFixtureText: IMPORT_FIXTURE_TEXT,
      overflowBoundRule: 'horizontalOverflowPx <= max(0, popupWidthPx - viewportWidth)',
    },
    browser: null,
    tokenCheck,
    captures: [],
    comparisons: { states: [], themePairs: [] },
    telemetry: null,
    artifacts: { verified: false, checked: 0, mismatches: [] },
    cleanup: null,
    summary: null,
    knownFindings: [],
    limitations: LIMITATIONS,
    failures: [],
    fatalError: null,
  };
  const telemetry = createTelemetry();
  let server = null;
  let chromeProc = null;
  let browserCdp = null;
  let profileDir = null;
  let chromeStderr = '';
  try {
    if (!tokenCheck.ok || tokenCheck.violations.length > 0) {
      throw new MatrixValidationError('TOKEN_CHECK_FAILED', `design tokens 校验失败：${tokenCheck.violations.slice(0, 3).join('; ')}`);
    }
    const browserPath = resolveBrowser(options.browser);
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aap-okr-visual-matrix-'));
    const launchArgs = buildChromeArgs(profileDir, { windowSize: `${WIDTHS[0].width},${WIDTHS[0].height}` });
    const sanitizedArgs = launchArgs.map(arg => (arg.startsWith('--user-data-dir=') ? '--user-data-dir=<isolated-temp-profile>' : arg));
    const joinedArgs = launchArgs.join(' ');
    for (const required of ISOLATION_ARGS) {
      if (!joinedArgs.includes(required)) throw new Error(`Chrome 隔离参数缺失：${required}`);
    }
    server = createStaticServer(EXTENSIONS_DIR);
    await new Promise((resolvePromise, rejectPromise) => {
      server.once('error', rejectPromise);
      server.listen(0, '127.0.0.1', resolvePromise);
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    chromeProc = spawn(browserPath, launchArgs, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    chromeProc.stderr.on('data', chunk => {
      if (chromeStderr.length < 20000) chromeStderr += String(chunk);
    });
    const version = await waitForDebugEndpoint(profileDir, chromeProc, 20000, () => chromeStderr);
    report.browser = {
      executable: browserPath,
      version: version?.Browser ?? null,
      protocolVersion: version?.['Protocol-Version'] ?? null,
      userAgent: version?.['User-Agent'] ?? null,
      launchArgs: sanitizedArgs,
    };
    browserCdp = new CdpClient(version.webSocketDebuggerUrl);
    await browserCdp.ready;
    let sessionId = null;
    attachTelemetry(browserCdp, telemetry, () => sessionId);
    const target = await browserCdp.send('Target.createTarget', { url: 'about:blank' }, undefined, 10000);
    const attached = await browserCdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, undefined, 10000);
    sessionId = attached.sessionId;
    const send = (method, params = {}, timeoutMs = options.timeoutMs) => browserCdp.send(method, params, sessionId, timeoutMs);
    const evaluate = async (expression, timeoutMs = options.timeoutMs) => {
      const result = await browserCdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId, timeoutMs);
      if (result.exceptionDetails) {
        throw new Error(`Runtime.evaluate 异常：${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`);
      }
      return result.result?.value;
    };
    const clickSelector = async selector => {
      const point = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, width: rect.width, height: rect.height, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight };
      })()`);
      if (!point || point.width <= 0 || point.height <= 0) throw new Error(`点击目标不可见：${selector}`);
      if (point.x < 0 || point.y < 0 || point.x > point.viewportWidth || point.y > point.viewportHeight) {
        throw new Error(`点击目标在视口外：${selector} ${JSON.stringify(point)}`);
      }
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
    };
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    await send('Log.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', { source: fixtureScript });
    const expectedBgRgbByTheme = {
      dark: hexToRgbString(tokensJson?.meta?.colors?.dark?.bg),
      light: hexToRgbString(tokensJson?.meta?.colors?.light?.bg),
    };
    const ctx = {
      send,
      evaluate,
      clickSelector,
      screenshotsDir,
      pageUrl: `${baseUrl}/pair.html?scenario=populated`,
      readyExpression: buildReadyExpression(String(manifest.version)),
      auditExpression: buildPageAuditExpression(),
      tokensMeta: tokensJson?.meta ?? {},
      popupWidthPx,
      expectedBgRgbByTheme,
    };
    for (const entry of buildMatrixPlan()) {
      const capture = await captureOne(ctx, entry);
      report.captures.push(capture);
    }
  } catch (error) {
    report.fatalError = String(error?.message || error);
  } finally {
    if (browserCdp || chromeProc || server || profileDir) {
      const cleanup = await cleanupResources({ browserCdp, chromeProc, server, profileDir, telemetry });
      report.cleanup = sanitizeCleanup(cleanup);
    }
  }
  report.generatedAt.finishedAt = new Date().toISOString();
  report.generatedAt.durationMs = round2(performance.now() - startedHr);
  report.telemetry = telemetry;
  const computed = summarizeCaptures(report.captures, popupWidthPx);
  report.comparisons = computed.comparisons;
  report.summary = computed.summary;
  report.knownFindings = computed.knownFindings;
  report.artifacts = await verifyArtifactsOnDisk(report.captures, screenshotsDir);
  report.failures = collectFailures(report);
  report.exitCode = report.failures.length === 0 ? 0 : 1;
  report.ok = report.exitCode === 0;
  return report;
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof MatrixArgError) {
      console.error(`参数错误：${error.message}\n\n${USAGE}`);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  let report;
  try {
    report = await runMatrix(options);
  } catch (error) {
    console.error(`视觉矩阵运行中止：${error?.message || error}`);
    return 1;
  }
  if (options.out) {
    try {
      await mkdir(path.dirname(options.out), { recursive: true });
      await writeFile(options.out, `${JSON.stringify(report, null, 2)}\n`);
    } catch (error) {
      report.outputError = String(error?.message || error);
      report.failures = collectFailures(report);
      report.exitCode = 1;
      report.ok = false;
    }
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.exitCode;
}

const isEntryPoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  main().then(code => {
    process.exitCode = code;
  }, error => {
    console.error(error?.stack || String(error));
    process.exitCode = 1;
  });
}
