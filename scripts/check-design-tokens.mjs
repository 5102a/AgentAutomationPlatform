#!/usr/bin/env node
// AAP 设计系统与 Design Tokens 静态校验器（纯 node:*，零外部依赖）。
// 校验单一真源（design-tokens.json <-> tokens.css）、硬编码色值、禁用字重（>=700/bold）、
// 非规范/未定义 CSS 变量、硬编码动效时长、内联样式、禁用字符图标/Emoji、Phosphor 256x256 SVG 契约与基础可访问性。
// 用法：
//   node scripts/check-design-tokens.mjs [--root <dir>] [--ui-dir <relDir>] [--self-test]
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const DEFAULT_UI_DIR = 'mcp/browser_task/stagehand-extension';

const ALLOWED_WEIGHTS = new Set([400, 500, 600]);
const REQUIRED_ICON_LIBRARY = 'Phosphor Icons Regular';
const REQUIRED_ICON_VIEWBOX = '0 0 256 256';

const FORBIDDEN_WEIGHT_VALUE_RE = /(?:^|\s)(?:700|800|900|bold|bolder)\b/i;
const FORBIDDEN_WEIGHT_DECL_RE = /font-weight\s*:\s*([^;}\n]+)/gi;
const RAW_HEX_RE = /#[0-9a-fA-F]{3,8}\b/g;
const RAW_FUNC_COLOR_RE = /\b(?:rgba?|hsla?|oklch|oklab|color-mix)\s*\(/gi;
const VAR_DEF_RE = /(--[a-zA-Z0-9_-]+)\s*:/g;
const VAR_REF_RE = /var\(\s*(--[a-zA-Z0-9_-]+)/g;
const DURATION_DECL_RE = /\b(?:transition|transition-duration|animation|animation-duration)\s*:\s*([^;}\n]+)/gi;
const NON_ZERO_DURATION_RE = /(?<![a-zA-Z0-9_.-])(?:\d*\.)?\d+(?:ms|s)\b/g;
const INLINE_STYLE_ATTR_RE = /\bstyle\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const JS_INLINE_STYLE_RE = /\.style\s*(?:\.[a-zA-Z_$][\w$]*\s*=|\[[^\]]+\]\s*=)|\.cssText\s*=|setAttribute\(\s*['"]style['"]/g;
const FORBIDDEN_ICON_CHARS_RE = /[＋⧉✕⇄⚡⚙🔊⊞📁▭✓✔×]|[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu;
const HTML_SCRIPT_SRC_RE = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
const JS_REL_IMPORT_RE = /\b(?:import|export)\b[^;]*?\bfrom\s*["'](\.[^"']+)["']|\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/g;
const SVG_TAG_RE = /<svg\b[^>]*>/gi;
const BUTTON_BLOCK_RE = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;

function camelToKebab(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([a-z])(\d+)/g, '$1-$2')
    .toLowerCase();
}

function stripCssComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '));
}

function stripHtmlComments(source) {
  return source.replace(/<!--[\s\S]*?-->/g, match => match.replace(/[^\n]/g, ' '));
}

function stripJsComments(source) {
  let out = '';
  let quote = null;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      out += ch;
      if (ch === '\\') {
        out += source[i + 1] ?? '';
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function lineNumberOf(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function normalizeCssValue(value) {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function collectRuleBlocks(cssSource, mediaStack = []) {
  const clean = stripCssComments(cssSource);
  const blocks = [];
  let i = 0;
  while (i < clean.length) {
    const open = clean.indexOf('{', i);
    if (open < 0) break;
    const header = clean.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < clean.length && depth > 0) {
      if (clean[j] === '{') depth += 1;
      else if (clean[j] === '}') depth -= 1;
      j += 1;
    }
    const body = clean.slice(open + 1, j - 1);
    if (/^@layer\b/i.test(header)) {
      blocks.push(...collectRuleBlocks(body, mediaStack));
    } else if (/^@media\b/i.test(header)) {
      blocks.push(...collectRuleBlocks(body, [...mediaStack, header]));
    } else if (header) {
      blocks.push({ header, mediaStack, body });
    }
    i = j;
  }
  return blocks;
}

function collectVarsFromBlocks(blocks) {
  const vars = new Map();
  for (const block of blocks) {
    for (const match of block.body.matchAll(/(--[a-zA-Z0-9_-]+)\s*:\s*([^;}\n]+);/g)) {
      vars.set(match[1], normalizeCssValue(match[2]));
    }
  }
  return vars;
}

function collectDefinedVars(cssSource) {
  const clean = stripCssComments(cssSource);
  const defs = new Set();
  for (const match of clean.matchAll(VAR_DEF_RE)) defs.add(match[1]);
  return defs;
}

function shown(root, filePath) {
  return relative(root, filePath).split(sep).join('/');
}

async function listFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const out = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

function checkTokenJsonAndCssSync(jsonRaw, tokensCssRaw, relJson, relCss, report) {
  let doc;
  try {
    doc = JSON.parse(jsonRaw);
  } catch (err) {
    report(`${relJson} 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
    return { tokenDefs: new Set(), jsonDoc: null };
  }

  const meta = doc?.meta;
  if (!meta || typeof meta !== 'object') {
    report(`${relJson} 缺少 meta 字段`);
    return { tokenDefs: new Set(), jsonDoc: doc };
  }

  if (meta.iconLibrary?.name !== REQUIRED_ICON_LIBRARY || meta.iconLibrary?.viewBox !== REQUIRED_ICON_VIEWBOX) {
    report(`${relJson} 图标库契约必须为 ${REQUIRED_ICON_LIBRARY} (${REQUIRED_ICON_VIEWBOX})`);
  }

  const weights = meta.weights ?? {};
  for (const tier of ['regular', 'medium', 'semibold']) {
    if (!ALLOWED_WEIGHTS.has(weights[tier])) {
      report(`${relJson} 字重 ${tier}=${String(weights[tier])} 非法（仅允许 400/500/600）`);
    }
  }
  for (const [k, v] of Object.entries(weights)) {
    if (typeof v !== 'number' || !ALLOWED_WEIGHTS.has(v)) {
      report(`${relJson} 检测到禁用字重 "${k}: ${String(v)}"（禁止 700/800/900）`);
    }
  }

  const spacing = meta.spacing ?? {};
  for (const key of ['space1', 'space2', 'space3', 'space4', 'space5', 'space6', 'space8']) {
    const val = spacing[key];
    if (typeof val !== 'number' || val <= 0 || val % 4 !== 0) {
      report(`${relJson} 基础间距 ${key}=${String(val)} 未对齐 4px 栅格`);
    }
  }

  const motion = meta.motion ?? {};
  if (motion.fastMs !== 150 || motion.baseMs !== 220 || motion.reducedMotion !== true) {
    report(`${relJson} 动效令牌必须固化为 fastMs=150, baseMs=220, reducedMotion=true`);
  }

  const cleanCss = stripCssComments(tokensCssRaw);
  if (!/@layer\b[^{;]*\btokens\b/.test(cleanCss)) {
    report(`${relCss} 必须声明包含 tokens 的 @layer 级联层`);
  }
  if (!/color-scheme\s*:\s*dark/i.test(cleanCss)) {
    report(`${relCss} 缺少 Spatial Dark 默认 color-scheme: dark`);
  }
  if (!/@media\s*\(\s*prefers-color-scheme\s*:\s*light\s*\)/.test(cleanCss)) {
    report(`${relCss} 缺少 @media (prefers-color-scheme: light) 自动浅色支持`);
  }
  if (!/\[data-theme=["']light["']\]/.test(cleanCss) || !/\.light\b/.test(cleanCss)) {
    report(`${relCss} 缺少 Porcelain Light 显式覆写选择器（[data-theme="light"] / .light）`);
  }
  const ruleBlocks = collectRuleBlocks(tokensCssRaw);
  const isMediaLight = media => /@media\s*\(\s*prefers-color-scheme\s*:\s*light\s*\)/i.test(media);
  const isReducedMotion = media => /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/i.test(media);

  const reducedMotionBlocks = ruleBlocks.filter(
    block => block.mediaStack.some(isReducedMotion) && (block.header.includes(':root') || block.header.includes('[data-theme') || block.header.includes('.dark') || block.header.includes('.light')),
  );
  const reducedMotionVars = collectVarsFromBlocks(reducedMotionBlocks);
  if (reducedMotionVars.get('--motion-fast') !== '0ms' || reducedMotionVars.get('--motion-base') !== '0ms') {
    report(`${relCss} 必须在 @media (prefers-reduced-motion: reduce) 中将 --motion-fast 与 --motion-base 归零`);
  }

  for (const match of cleanCss.matchAll(FORBIDDEN_WEIGHT_DECL_RE)) {
    if (FORBIDDEN_WEIGHT_VALUE_RE.test(match[1])) {
      report(`${relCss}:${lineNumberOf(cleanCss, match.index)} 检测到禁用字重 "${match[0].trim()}"`);
    }
  }

  const darkVars = collectVarsFromBlocks(
    ruleBlocks.filter(block => block.mediaStack.length === 0 && block.header.includes(':root') && !block.header.includes('light')),
  );
  const mediaLightBlocks = ruleBlocks.filter(
    block => block.mediaStack.some(isMediaLight) && block.header.includes(':root'),
  );
  const explicitLightBlocks = ruleBlocks.filter(
    block => block.mediaStack.length === 0 && (block.header.includes('[data-theme="light"]') || block.header.includes('.light')),
  );
  const mediaLightVars = collectVarsFromBlocks(mediaLightBlocks);
  const explicitLightVars = collectVarsFromBlocks(explicitLightBlocks);

  const expectedDark = meta.colors?.dark ?? {};
  const expectedLight = meta.colors?.light ?? {};
  if (Object.keys(expectedDark).length === 0 || Object.keys(expectedLight).length === 0) {
    report(`${relJson} 必须同时定义 colors.dark 与 colors.light 令牌表`);
  }
  for (const [key, val] of Object.entries(expectedDark)) {
    const cssKey = `--${camelToKebab(key)}`;
    const actual = darkVars.get(cssKey);
    if (!actual) report(`${relCss} 缺少 Spatial Dark 令牌 ${cssKey}`);
    else if (actual !== normalizeCssValue(String(val))) {
      report(`${relCss} 令牌 ${cssKey} 与 ${relJson} 漂移（JSON=${val}, CSS=${actual}）`);
    }
  }
  for (const [key, val] of Object.entries(expectedLight)) {
    const cssKey = `--${camelToKebab(key)}`;
    const expected = normalizeCssValue(String(val));
    const mediaActual = mediaLightVars.get(cssKey);
    if (!mediaActual) report(`${relCss} prefers-color-scheme: light 缺少 Porcelain Light 令牌 ${cssKey}`);
    else if (mediaActual !== expected) {
      report(`${relCss} prefers-color-scheme: light 浅色令牌 ${cssKey} 与 ${relJson} 漂移（JSON=${val}, CSS=${mediaActual}）`);
    }
    const explicitActual = explicitLightVars.get(cssKey);
    if (!explicitActual) report(`${relCss} [data-theme="light"] 缺少 Porcelain Light 令牌 ${cssKey}`);
    else if (explicitActual !== expected) {
      report(`${relCss} [data-theme="light"] 浅色令牌 ${cssKey} 与 ${relJson} 漂移（JSON=${val}, CSS=${explicitActual}）`);
    }
  }

  const requiredPairs = [
    ['--weight-regular', String(weights.regular)],
    ['--weight-medium', String(weights.medium)],
    ['--weight-semibold', String(weights.semibold)],
    ['--motion-fast', `${motion.fastMs}ms`],
    ['--motion-base', `${motion.baseMs}ms`],
    ['--gap-inline', `${spacing.inlineIconText}px`],
    ['--gap-control', `${spacing.siblingControls}px`],
    ['--gap-grid', `${spacing.gridGap}px`],
    ['--pad-card-sm', `${spacing.cardPadSm}px`],
    ['--pad-card-lg', `${spacing.cardPadLg}px`],
    ['--gap-section', `${spacing.sectionGap}px`],
  ];
  for (const [cssKey, expected] of requiredPairs) {
    const actual = darkVars.get(cssKey);
    if (!actual) report(`${relCss} 缺少必需令牌 ${cssKey}`);
    else if (actual !== normalizeCssValue(expected)) {
      report(`${relCss} 令牌 ${cssKey} 与 ${relJson} 不一致（期望 ${expected}，实际 ${actual}）`);
    }
  }

  return { tokenDefs: collectDefinedVars(tokensCssRaw), jsonDoc: doc };
}

function checkComponentCss(cssRaw, relPath, tokenDefs, report) {
  const clean = stripCssComments(cssRaw);
  const localDefs = collectDefinedVars(cssRaw);

  for (const match of clean.matchAll(VAR_DEF_RE)) {
    if (tokenDefs.has(match[1])) {
      report(`${relPath}:${lineNumberOf(clean, match.index)} 组件样式禁止重定义单一真源令牌 ${match[1]}`);
    }
  }
  for (const match of clean.matchAll(RAW_HEX_RE)) {
    report(`${relPath}:${lineNumberOf(clean, match.index)} 检测到未授权硬编码色值 "${match[0]}"（请改用语义 token）`);
  }
  for (const match of clean.matchAll(RAW_FUNC_COLOR_RE)) {
    report(`${relPath}:${lineNumberOf(clean, match.index)} 检测到未授权硬编码颜色函数 "${match[0]}..."（请改用语义 token）`);
  }
  for (const match of clean.matchAll(FORBIDDEN_WEIGHT_DECL_RE)) {
    if (FORBIDDEN_WEIGHT_VALUE_RE.test(match[1])) {
      report(`${relPath}:${lineNumberOf(clean, match.index)} 检测到禁用字重 "${match[0].trim()}"（仅允许 400/500/600）`);
    }
  }
  for (const match of clean.matchAll(VAR_REF_RE)) {
    const ref = match[1];
    if (!tokenDefs.has(ref) && !localDefs.has(ref)) {
      report(`${relPath}:${lineNumberOf(clean, match.index)} 引用了未定义/非规范 CSS 变量 ${ref}`);
    }
  }
  for (const match of clean.matchAll(DURATION_DECL_RE)) {
    const rhs = match[1];
    for (const dur of rhs.matchAll(NON_ZERO_DURATION_RE)) {
      if (parseFloat(dur[0]) !== 0) {
        report(`${relPath}:${lineNumberOf(clean, match.index)} 检测到硬编码动效时长 "${dur[0]}"（请改用 var(--motion-fast) 或 var(--motion-base)）`);
      }
    }
  }
}

function checkHtmlFile(htmlRaw, relPath, report) {
  const clean = stripHtmlComments(htmlRaw);
  for (const match of clean.matchAll(INLINE_STYLE_ATTR_RE)) {
    report(`${relPath}:${lineNumberOf(clean, match.index)} 检测到内联样式 "${match[0]}"（请改用语义 class）`);
  }
  for (const match of clean.matchAll(FORBIDDEN_ICON_CHARS_RE)) {
    report(`${relPath}:${lineNumberOf(clean, match.index)} 检测到禁用字符图标/Emoji "${match[0]}"（请改用 Phosphor SVG）`);
  }
  for (const match of clean.matchAll(SVG_TAG_RE)) {
    const tag = match[0];
    const line = lineNumberOf(clean, match.index);
    if (!new RegExp(`viewBox\\s*=\\s*["']${REQUIRED_ICON_VIEWBOX}["']`, 'i').test(tag)) {
      report(`${relPath}:${line} 内联 <svg> 必须使用 Phosphor 标准 viewBox="${REQUIRED_ICON_VIEWBOX}"`);
    }
    if (!/aria-hidden\s*=\s*["']true["']/i.test(tag)) {
      report(`${relPath}:${line} 装饰性内联 <svg> 必须声明 aria-hidden="true"`);
    }
  }
  for (const match of clean.matchAll(BUTTON_BLOCK_RE)) {
    const attrs = match[1];
    const innerText = match[2].replace(/<[^>]+>/g, '').replace(/\s+/g, '').trim();
    if (!innerText && !/\baria-(?:label|labelledby)\s*=/i.test(attrs)) {
      report(`${relPath}:${lineNumberOf(clean, match.index)} 纯图标 <button> 缺少 aria-label 或 aria-labelledby`);
    }
  }
}

function checkUiJsFile(jsRaw, relPath, report) {
  const clean = stripJsComments(jsRaw);
  for (const match of clean.matchAll(JS_INLINE_STYLE_RE)) {
    report(`${relPath}:${lineNumberOf(clean, match.index)} 检测到内联样式操作 "${match[0]}"（请改用语义 class）`);
  }
  for (const match of clean.matchAll(FORBIDDEN_ICON_CHARS_RE)) {
    report(`${relPath}:${lineNumberOf(clean, match.index)} 检测到禁用字符图标/Emoji "${match[0]}"（请改用 icons.mjs Phosphor 图标）`);
  }
  for (const match of clean.matchAll(SVG_TAG_RE)) {
    const tag = match[0];
    const line = lineNumberOf(clean, match.index);
    if (!new RegExp(`viewBox\\s*=\\s*["']?\\\\?["']?${REQUIRED_ICON_VIEWBOX}`, 'i').test(tag) && !tag.includes('${PHOSPHOR_VIEWBOX}')) {
      report(`${relPath}:${line} JS 生成的 <svg> 必须使用 Phosphor 标准 viewBox="${REQUIRED_ICON_VIEWBOX}"`);
    }
  }
}

async function discoverUiScripts(htmlFiles) {
  const discovered = new Set();
  const queue = [];
  for (const { path: htmlPath, raw } of htmlFiles) {
    const clean = stripHtmlComments(raw);
    for (const match of clean.matchAll(HTML_SCRIPT_SRC_RE)) {
      const src = match[1];
      if (/^(?:https?:|data:|chrome-extension:)/i.test(src)) continue;
      const full = resolve(dirname(htmlPath), src);
      if (!discovered.has(full)) {
        discovered.add(full);
        queue.push(full);
      }
    }
  }
  while (queue.length > 0) {
    const current = queue.shift();
    const raw = await readFile(current, 'utf8').catch(() => null);
    if (raw === null) continue;
    const clean = stripJsComments(raw);
    for (const match of clean.matchAll(JS_REL_IMPORT_RE)) {
      const spec = match[1] ?? match[2];
      if (!spec || !/\.(?:m?js|cjs)$/i.test(spec)) continue;
      const target = resolve(dirname(current), spec);
      if (!discovered.has(target)) {
        discovered.add(target);
        queue.push(target);
      }
    }
  }
  return [...discovered].sort();
}

export async function verifyDesignTokens({ root = DEFAULT_ROOT, uiDir = DEFAULT_UI_DIR } = {}) {
  const resolvedRoot = resolve(root);
  const resolvedUiDir = resolve(resolvedRoot, uiDir);
  const violations = [];
  const report = msg => violations.push(msg);

  const tokensJsonPath = join(resolvedUiDir, 'design-tokens.json');
  const tokensCssPath = join(resolvedUiDir, 'tokens.css');
  const jsonRaw = await readFile(tokensJsonPath, 'utf8').catch(() => null);
  const tokensCssRaw = await readFile(tokensCssPath, 'utf8').catch(() => null);

  if (jsonRaw === null) report(`${shown(resolvedRoot, tokensJsonPath)} 缺失（需要单一真源 design-tokens.json）`);
  if (tokensCssRaw === null) report(`${shown(resolvedRoot, tokensCssPath)} 缺失（需要单一真源 tokens.css）`);

  let tokenDefs = new Set();
  if (jsonRaw !== null && tokensCssRaw !== null) {
    const synced = checkTokenJsonAndCssSync(
      jsonRaw,
      tokensCssRaw,
      shown(resolvedRoot, tokensJsonPath),
      shown(resolvedRoot, tokensCssPath),
      report,
    );
    tokenDefs = synced.tokenDefs;
  }

  const allFiles = (await listFiles(resolvedUiDir)).filter(f => !/\.test\.[cm]?js$/i.test(f));
  const cssFiles = allFiles.filter(f => f.endsWith('.css') && resolve(f) !== resolve(tokensCssPath));
  const htmlFiles = [];

  for (const file of cssFiles) {
    const raw = await readFile(file, 'utf8');
    checkComponentCss(raw, shown(resolvedRoot, file), tokenDefs, report);
  }
  for (const file of allFiles.filter(f => f.endsWith('.html'))) {
    const raw = await readFile(file, 'utf8');
    htmlFiles.push({ path: file, raw });
    checkHtmlFile(raw, shown(resolvedRoot, file), report);
  }
  const uiScripts = await discoverUiScripts(htmlFiles);
  let checkedJsCount = 0;
  for (const file of uiScripts) {
    if (!file.startsWith(resolvedUiDir + sep)) continue;
    const raw = await readFile(file, 'utf8').catch(() => null);
    if (raw === null) continue;
    checkedJsCount += 1;
    checkUiJsFile(raw, shown(resolvedRoot, file), report);
  }

  return {
    ok: violations.length === 0,
    violations,
    stats: {
      cssFiles: cssFiles.length,
      htmlFiles: htmlFiles.length,
      jsFiles: checkedJsCount,
      tokenCount: tokenDefs.size,
    },
  };
}

export async function runNegativeSelfTests({ root = DEFAULT_ROOT, uiDir = DEFAULT_UI_DIR } = {}) {
  const baseDir = resolve(root, uiDir);
  const validJson = await readFile(join(baseDir, 'design-tokens.json'), 'utf8');
  const validTokensCss = await readFile(join(baseDir, 'tokens.css'), 'utf8');
  const validHtml = '<!doctype html><html lang="zh-CN"><head><link rel="stylesheet" href="tokens.css"><link rel="stylesheet" href="panel.css"></head><body><button type="button" id="ok-btn">确定</button><script type="module" src="panel.js"></script></body></html>';
  const validCss = '.ok { color: var(--fg); background: var(--surface); font-weight: var(--weight-medium); transition: color var(--motion-fast) var(--ease-standard); }';
  const validJs = 'export const label = "ready";';

  const cases = [
    {
      name: 'hardcoded-hex',
      files: { 'panel.css': '.bad { color: #ff00aa; }' },
      expectMatch: /硬编码色值/,
    },
    {
      name: 'hardcoded-rgba',
      files: { 'panel.css': '.bad { background: rgba(255, 0, 0, 0.5); }' },
      expectMatch: /硬编码颜色函数/,
    },
    {
      name: 'forbidden-weight-700',
      files: { 'panel.css': '.bad { font-weight: 700; }' },
      expectMatch: /禁用字重/,
    },
    {
      name: 'undefined-css-var',
      files: { 'panel.css': '.bad { color: var(--nonexistent-token); }' },
      expectMatch: /未定义\/非规范 CSS 变量/,
    },
    {
      name: 'hardcoded-duration',
      files: { 'panel.css': '.bad { transition: opacity 180ms ease; }' },
      expectMatch: /硬编码动效时长/,
    },
    {
      name: 'token-redefinition',
      files: { 'panel.css': '.bad { --fg: var(--bg); }' },
      expectMatch: /禁止重定义单一真源令牌/,
    },
    {
      name: 'html-inline-style',
      files: { 'panel.html': '<!doctype html><html><body><div style="color:red">x</div></body></html>' },
      expectMatch: /内联样式/,
    },
    {
      name: 'html-char-icon',
      files: { 'panel.html': '<!doctype html><html><body><button type="button">✕ 关闭</button></body></html>' },
      expectMatch: /禁用字符图标/,
    },
    {
      name: 'html-non-phosphor-svg',
      files: { 'panel.html': '<!doctype html><html><body><svg viewBox="0 0 16 16" aria-hidden="true"></svg></body></html>' },
      expectMatch: /Phosphor 标准 viewBox/,
    },
    {
      name: 'html-icon-button-missing-aria-label',
      files: { 'panel.html': '<!doctype html><html><body><button type="button"><svg viewBox="0 0 256 256" aria-hidden="true"></svg></button></body></html>' },
      expectMatch: /缺少 aria-label/,
    },
    {
      name: 'js-inline-style-mutation',
      files: { 'panel.js': 'el.style.flexShrink = "0";' },
      expectMatch: /内联样式操作/,
    },
    {
      name: 'js-char-icon',
      files: { 'panel.js': 'const badge = "⚡ 运行中";' },
      expectMatch: /禁用字符图标/,
    },
    {
      name: 'tokens-json-css-drift',
      files: { 'tokens.css': validTokensCss.replace('--bg: #0a0e17;', '--bg: #111111;') },
      expectMatch: /漂移/,
    },
    {
      name: 'tokens-media-light-drift',
      files: { 'tokens.css': validTokensCss.replace('--bg: #f3f6fb;', '--bg: #eef2f7;') },
      expectMatch: /prefers-color-scheme: light 浅色令牌 --bg.*漂移/,
    },
    {
      name: 'tokens-explicit-light-drift',
      files: {
        'tokens.css': (() => {
          const marker = '[data-theme="light"],';
          const idx = validTokensCss.indexOf(marker);
          if (idx < 0) return validTokensCss;
          return validTokensCss.slice(0, idx) + validTokensCss.slice(idx).replace('--bg: #f3f6fb;', '--bg: #e8eef6;');
        })(),
      },
      expectMatch: /\[data-theme="light"\] 浅色令牌 --bg.*漂移/,
    },
    {
      name: 'tokens-missing-reduced-motion',
      files: { 'tokens.css': validTokensCss.replace('--motion-fast: 0ms;', '--motion-fast: 150ms;') },
      expectMatch: /prefers-reduced-motion/,
    },
    {
      name: 'tokens-reduced-motion-drift-mid-file',
      files: {
        'tokens.css': `${validTokensCss.replace('--motion-base: 0ms;', '--motion-base: 220ms;')}\n@layer utilities { .tail { display: block; } }\n`,
      },
      expectMatch: /prefers-reduced-motion/,
    },
    {
      name: 'tokens-reduced-motion-block-removed',
      files: {
        'tokens.css': validTokensCss.slice(0, validTokensCss.indexOf('@media (prefers-reduced-motion: reduce)')) + '\n@layer utilities { .tail { display: block; } }\n',
      },
      expectMatch: /prefers-reduced-motion/,
    },
  ];

  const results = [];
  for (const tc of cases) {
    const temp = await mkdtemp(join(tmpdir(), 'aap-ds-selftest-'));
    try {
      await mkdir(join(temp, 'ui'), { recursive: true });
      const payload = {
        'design-tokens.json': validJson,
        'tokens.css': validTokensCss,
        'panel.html': validHtml,
        'panel.css': validCss,
        'panel.js': validJs,
        ...tc.files,
      };
      for (const [name, content] of Object.entries(payload)) {
        await writeFile(join(temp, 'ui', name), content, 'utf8');
      }
      const res = await verifyDesignTokens({ root: temp, uiDir: 'ui' });
      const matched = !res.ok && res.violations.some(v => tc.expectMatch.test(v));
      results.push({ name: tc.name, passed: matched, violations: res.violations });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  return results;
}

function parseArgs(argv) {
  const opts = { root: DEFAULT_ROOT, uiDir: DEFAULT_UI_DIR, selfTest: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--self-test') opts.selfTest = true;
    else if (arg === '--root' && argv[i + 1]) opts.root = argv[++i];
    else if (arg.startsWith('--root=')) opts.root = arg.slice('--root='.length);
    else if (arg === '--ui-dir' && argv[i + 1]) opts.uiDir = argv[++i];
    else if (arg.startsWith('--ui-dir=')) opts.uiDir = arg.slice('--ui-dir='.length);
    else throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.selfTest) {
      const results = await runNegativeSelfTests({ root: opts.root, uiDir: opts.uiDir });
      const failed = results.filter(r => !r.passed);
      if (failed.length > 0) {
        console.error(`设计系统负向自检失败：${failed.length}/${results.length}`);
        for (const item of failed) {
          console.error(`  FAIL ${item.name}: ${item.violations.join(' | ') || '未拦截'}`);
        }
        process.exitCode = 1;
      } else {
        console.log(`设计系统负向自检通过：${results.length}/${results.length} 条负向样例全部被正确拦截（非零退出语义已验证）。`);
      }
    } else {
      const result = await verifyDesignTokens({ root: opts.root, uiDir: opts.uiDir });
      if (!result.ok) {
        console.error(`设计系统检查失败：${result.violations.length} 项违规。`);
        for (const v of result.violations) console.error(`- ${v}`);
        process.exitCode = 1;
      } else {
        const s = result.stats;
        console.log(
          `设计系统检查通过：tokens ${s.tokenCount} 个、HTML ${s.htmlFiles} 个、CSS ${s.cssFiles} 个、UI JS ${s.jsFiles} 个（0 违规）。`,
        );
      }
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
