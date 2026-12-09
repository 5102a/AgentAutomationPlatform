import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import {
  DEFAULT_ANTHROPIC_GATEWAY_URL,
  DEFAULT_L2_MODEL,
  resolveSharedGatewayConfig,
} from '../shared/gateway-auth.mjs';

export const DEFAULT_MODEL = DEFAULT_L2_MODEL;
export const DEFAULT_GATEWAY_URL = DEFAULT_ANTHROPIC_GATEWAY_URL;

const STRIPPED_ENV_KEY = /^(ANTHROPIC_|CLAUDE_|DEEPSEEK_|BROWSERBASE_|STAGEHAND_|OPENAI_|OPENROUTER_|.*_PROXY$)/i;

/**
 * 构造浏览器子 Agent 的基础子进程环境：
 * - 剥离宿主的模型密钥与代理变量，防止绕过本机网关；
 * - Windows 上保留 `PATHEXT`、`ComSpec` 与 `System32`（`AGENTS.md` 硬约束）；
 * - macOS / Linux 上保持原生 POSIX `PATH`，不注入 Windows 环境变量。
 */
export function buildBaseEnv(sourceEnv = process.env, platform = process.platform) {
  const env = { ...sourceEnv };
  for (const key of Object.keys(env)) {
    if (STRIPPED_ENV_KEY.test(key)) delete env[key];
  }
  Object.assign(env, {
    NO_PROXY: 'localhost,127.0.0.1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
  });
  if (platform === 'win32') {
    const sysRoot = env.SystemRoot?.trim() || env.windir?.trim() || 'C:\\Windows';
    const system32 = path.win32.join(sysRoot, 'System32');
    Object.assign(env, {
      PATHEXT: env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
      ComSpec: env.ComSpec || path.win32.join(system32, 'cmd.exe'),
    });
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'Path';
    env[pathKey] = [system32, env[pathKey]].filter(Boolean).join(';');
  } else if (typeof env.TMPDIR === 'string' && env.TMPDIR.length > 48 && existsSync('/tmp')) {
    // Linux/macOS Unix Domain Socket 路径有 108 字节硬上限，过长 TMPDIR 会导致 Chromium SingletonSocket SIGABRT
    env.TMPDIR = '/tmp';
  }
  return env;
}

/**
 * 返回适合 Chromium 创建临时文件 / Unix Domain Socket（SingletonSocket）的临时目录路径。
 */
export function resolveSafeTmpDir(platform = process.platform, env = process.env, exists = existsSync) {
  if (platform === 'win32') {
    return env.TEMP?.trim() || env.TMP?.trim() || env.TMPDIR?.trim() || tmpdir();
  }
  const current = env.TMPDIR?.trim() || '';
  if ((!current || current.length > 48) && exists('/tmp')) {
    return '/tmp';
  }
  return current || '/tmp';
}

/**
 * Windows 下自动探测 pythonw.exe（优先显式配置 / AAP_PYTHONW，其次扫描 PATH 并跳过 Microsoft Store 0 字节占位符）。
 */
export function resolveDefaultPythonw(env = process.env, platform = process.platform, exists = existsSync) {
  if (platform !== 'win32') return null;
  const clean = v => String(v || '').trim().replace(/^"+|"+$/g, '');
  const configured = clean(env.AAP_PYTHONW);
  const dirs = (env.PATH ?? env.Path ?? '').split(path.win32.delimiter).map(clean).filter(Boolean);
  const candidates = configured ? [configured] : dirs.map(dir => path.win32.join(dir, 'pythonw.exe'));
  for (const candidate of candidates) {
    if (!path.win32.isAbsolute(candidate) || path.win32.basename(candidate).toLowerCase() !== 'pythonw.exe') continue;
    if (!configured && /[\\/]Microsoft[\\/]WindowsApps[\\/]/i.test(candidate)) continue;
    if (!exists(candidate)) continue;
    try {
      const info = statSync(candidate);
      if (info.isFile() && info.size > 0) return candidate;
    } catch {
      return candidate;
    }
  }
  return null;
}

/**
 * 按平台封装子进程启动命令：
 * - Windows 经 `pythonw.exe stdio.pyw` 转发，杜绝弹出控制台窗口；
 * - macOS / Linux 直接执行目标程序，无需 `pythonw`。
 */
export function resolveSubprocessCommand(
  command,
  args,
  { platform = process.platform, pythonw, bridge, env = process.env } = {},
) {
  if (platform === 'win32') {
    const resolvedPythonw = pythonw || resolveDefaultPythonw(env, platform);
    if (!resolvedPythonw) throw new Error('Windows requires pythonw.exe (set AAP_PYTHONW or configure pythonw in browser_task/local.json).');
    if (!bridge) throw new Error('Windows requires stdio.pyw bridge path.');
    return { command: resolvedPythonw, args: [bridge, command, ...args] };
  }
  return { command, args: [...args] };
}

function resolvePlaywrightLinuxChromes(home, env = process.env, readDir = readdirSync) {
  const roots = [
    env.PLAYWRIGHT_BROWSERS_PATH?.trim(),
    home ? path.posix.join(home, '.cache', 'ms-playwright') : '',
  ].filter(Boolean);
  const candidates = [];
  for (const root of roots) {
    let entries;
    try {
      entries = readDir(root);
    } catch {
      continue;
    }
    const revs = entries
      .filter(name => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.slice('chromium-'.length)) - Number(a.slice('chromium-'.length)));
    for (const rev of revs) {
      candidates.push(
        path.posix.join(root, rev, 'chrome-linux64', 'chrome'),
        path.posix.join(root, rev, 'chrome-linux', 'chrome'),
      );
    }
  }
  return candidates;
}

/**
 * macOS 上的 Playwright / puppeteer 浏览器桶。
 *
 * 与 Linux 分支对等：很多人机器上没装正式 Chrome，但跑过 Playwright 集成测试，
 * 桶里就有一份可用的 Chromium。缺了这条探测，这类 Mac 上 resolveDefaultChrome
 * 会直接返回 null，表现为"浏览器能力不可用"，而实际环境完全够用。
 *
 * 目录结构随版本变过：新版是 chrome-mac-arm64/Google Chrome for Testing.app，
 * 旧版是 chrome-mac/Chromium.app，两者都要探测。
 */
function resolvePlaywrightDarwinChromes(home, env = process.env, readDir = readdirSync) {
  const roots = [
    env.PLAYWRIGHT_BROWSERS_PATH?.trim(),
    home ? path.posix.join(home, 'Library', 'Caches', 'ms-playwright') : '',
    home ? path.posix.join(home, '.cache', 'ms-playwright') : '',
  ].filter(Boolean);
  const candidates = [];
  for (const root of roots) {
    let entries;
    try {
      entries = readDir(root);
    } catch {
      continue;
    }
    const revs = entries
      .filter(name => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.slice('chromium-'.length)) - Number(a.slice('chromium-'.length)));
    for (const rev of revs) {
      // Apple Silicon 与 Intel 的产物目录不同，按 Apple Silicon 优先排序
      for (const dist of ['chrome-mac-arm64', 'chrome-mac-x64', 'chrome-mac']) {
        candidates.push(
          path.posix.join(root, rev, dist, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
          path.posix.join(root, rev, dist, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        );
      }
    }
  }
  return candidates;
}

function resolvePlaywrightWin32Chromes(env = process.env, readDir = readdirSync) {
  const localAppData = env.LOCALAPPDATA?.trim();
  const roots = [
    env.PLAYWRIGHT_BROWSERS_PATH?.trim(),
    localAppData ? path.win32.join(localAppData, 'ms-playwright') : '',
  ].filter(Boolean);
  const candidates = [];
  for (const root of roots) {
    let entries;
    try {
      entries = readDir(root);
    } catch {
      continue;
    }
    const revs = entries
      .filter(name => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.slice('chromium-'.length)) - Number(a.slice('chromium-'.length)));
    for (const rev of revs) {
      candidates.push(
        path.win32.join(root, rev, 'chrome-win64', 'chrome.exe'),
        path.win32.join(root, rev, 'chrome-win', 'chrome.exe'),
      );
    }
  }
  return candidates;
}

/**
 * 探测各平台默认 Chrome / Chromium 可执行文件路径。
 */
export function resolveDefaultChrome(
  platform = process.platform,
  exists = existsSync,
  env = process.env,
  home = homedir(),
  readDir = readdirSync,
) {
  const localAppData = env.LOCALAPPDATA?.trim();
  const programFiles = env.ProgramFiles?.trim() || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)']?.trim() || 'C:\\Program Files (x86)';
  const candidates = platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
        ...resolvePlaywrightDarwinChromes(home, env, readDir),
      ]
    : platform === 'linux'
      ? [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          ...resolvePlaywrightLinuxChromes(home, env, readDir),
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/snap/bin/chromium',
        ]
      : [
          path.win32.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
          path.win32.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
          ...(localAppData ? [path.win32.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
          path.win32.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          path.win32.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          ...resolvePlaywrightWin32Chromes(env, readDir),
        ];
  return candidates.find(candidate => exists(candidate)) ?? null;
}

/**
 * 解析 L2 模型网关与模型配置：
 * - 支持标准 Anthropic Messages 兼容端点与环境变量（AAP_GATEWAY_URL / ANTHROPIC_BASE_URL、AAP_MODEL / ANTHROPIC_MODEL）；
 * - 也完整兼容通过 local.json 的 `gatewayUrl` / `model` / `modelRoute` 指向自建或本地代理网关。
 */
export function resolveGatewayConfig(config = {}, env = process.env) {
  return resolveSharedGatewayConfig({
    config,
    env,
    defaultUrl: DEFAULT_GATEWAY_URL,
    defaultModel: DEFAULT_MODEL,
    label: 'browser_task gatewayUrl',
  });
}

/**
 * 根据任务目标与运行模式动态预判超时预算，避免所有任务一刀切硬编码超时：
 * - `budgetMs`：整条任务的总预算上限（简单只读 ~45s、常规交互 ~90s、多步/UI标注 ~150-240s，硬上限 300s）；
 * - `idleTimeoutMs`：活进度看门狗阈值（25s-45s）；一旦卡死无进展立刻熔断，不再傻等总超时耗尽；
 * - 若调用方显式指定 `timeoutMs`，则以该值为总预算并按比例收敛空闲阈值。
 */
export function estimateTaskBudget({
  goal = '',
  timeoutMs,
  visualFidelity = 'standard',
  referenceImagesCount = 0,
} = {}) {
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)) {
    const clamped = Math.max(15_000, Math.min(300_000, Math.round(timeoutMs)));
    const idleTimeoutMs = Math.max(20_000, Math.min(60_000, Math.round(clamped * 0.45)));
    return {
      complexity: 'explicit',
      budgetMs: clamped,
      idleTimeoutMs,
      reason: `explicit timeoutMs=${clamped}`,
    };
  }

  const text = String(goal).trim();
  let score = 0;
  const reasons = [];

  const interactiveRe = /\b(click|fill|type|select|submit|login|search|filter|upload|drag|scroll|navigate|open|edit|delete|toggle|create|add|paginate)\b|填写|输入|点击|选择|提交|搜索|筛选|切换|翻页|分页|下拉|上传|进入|新增|添加|勾选|修改|编辑|删除|双击|滚动|拖拽|右键/gi;
  const qaAnnotateRe = /\b(annotate|screenshot|visual|qa|audit|layout|highlight|bug|inspect|compare|refactor|redesign|css|responsive|breakpoint|dark\s*mode|aesthetic|wcag)\b|标注|截图|验收|对比|巡检|排版|溢出|截断|高亮|重构|美化|审美|样式|多断点|暗黑/gi;
  const multiStepRe = /\b(then|after|all|every|each|multiple|pages|list|table|batch|step|next page)\b|然后|接着|依次|分别|多个|批量|所有|逐个|每一|多页|下一页|第\s*\d+\s*页|\d+\)/gi;

  const interactiveHits = (text.match(interactiveRe) ?? []).length;
  const qaHits = (text.match(qaAnnotateRe) ?? []).length;
  const multiHits = (text.match(multiStepRe) ?? []).length;

  if (interactiveHits > 0) {
    score += Math.min(3, interactiveHits);
    reasons.push(`interactive(${interactiveHits})`);
  }
  if (qaHits > 0) {
    score += Math.min(3, qaHits + 1);
    reasons.push(`qa/annotate(${qaHits})`);
  }
  if (multiHits > 0) {
    score += Math.min(3, multiHits);
    reasons.push(`multi-step(${multiHits})`);
  }
  if (text.length > 260) {
    score += 1;
    reasons.push('long-goal');
  }
  if (String(visualFidelity || '').toLowerCase() === 'high') {
    score += 1;
    reasons.push('visual-high');
  }
  if (Number(referenceImagesCount) > 0) {
    score += 1;
    reasons.push(`ref-images(${Number(referenceImagesCount)})`);
  }

  let complexity;
  let budgetMs;
  let idleTimeoutMs;
  if (score <= 1) {
    complexity = 'simple';
    budgetMs = 65_000;
    idleTimeoutMs = 30_000;
  } else if (score <= 4) {
    complexity = 'standard';
    budgetMs = 120_000;
    idleTimeoutMs = 40_000;
  } else {
    complexity = 'complex';
    budgetMs = Math.min(240_000, 120_000 + (score - 4) * 20_000);
    idleTimeoutMs = 45_000;
  }

  return {
    complexity,
    budgetMs,
    idleTimeoutMs,
    reason: reasons.length > 0 ? reasons.join(', ') : 'simple-read',
  };
}

const EMPTY_CONTAINER_RE = /^(generic|none|presentation|group|region|section|div|span|StaticText:?\s*)$/i;

/**
 * 通用无障碍快照压缩器：
 * - 去除纯空行与无 `[id]`、无文本、无有效子孙节点的纯空结构容器行；
 * - 完整保留所有带 `[id]` 的可交互/定位节点和所有有文本/属性的内容行；
 * - 超出 `maxChars` 时安全按行截断并附带截断标记，避免超大页面拖慢模型 prefill。
 */
const ZERO_WIDTH_STATIC_RE = /^(?:\[\d+(?:-\d+)*\]\s*)?StaticText:\s*[\u200b-\u200f\ufeff]*$/;
const LABELED_CONTROL_RE = /^(?:\[\d+(?:-\d+)*\]\s*)?(?:button|link|menuitem|tab|option|treeitem):\s*(.+)$/i;
const INTERACTIVE_ROLE_RE = /^(?:\[\d+(?:-\d+)*\]\s*)?(?:button|link|textbox|searchbox|combobox|checkbox|radio|menuitem|tab|option|switch|slider|spinbutton|treeitem|dialog|alertdialog|listbox|menu|grid)\b/i;
const PURE_WRAPPER_WITH_ID_RE = /^\[\d+(?:-\d+)*\]\s*(?:div|generic|none|presentation|paragraph|section|article|group|span|LabelText)\s*$/i;
const STATIC_OR_IMG_RE = /^(?:\[\d+(?:-\d+)*\]\s*)?(?:StaticText|image):\s*(.*)$/i;

export function compactSnapshot(formattedTree, { maxChars = 24_000 } = {}) {
  if (typeof formattedTree !== 'string' || !formattedTree) return '';
  const rawLines = formattedTree.split(/\r?\n/);
  const nodes = [];
  for (const rawLine of rawLines) {
    if (!rawLine.trim()) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim().replace(/[ \t]{2,}/g, ' ');
    if (ZERO_WIDTH_STATIC_RE.test(trimmed)) continue;
    const hasId = /\[[^\]]+\]/.test(trimmed);
    const isEmptyContainer = !hasId && EMPTY_CONTAINER_RE.test(trimmed);
    const isPureIdWrapper = hasId && PURE_WRAPPER_WITH_ID_RE.test(trimmed);
    const isInteractive = INTERACTIVE_ROLE_RE.test(trimmed);
    const ctrlMatch = LABELED_CONTROL_RE.exec(trimmed);
    const controlLabel = ctrlMatch && ctrlMatch[1].trim().length >= 3 ? ctrlMatch[1].trim().toLowerCase() : null;
    nodes.push({
      indent,
      trimmed,
      isEmptyContainer,
      isPureIdWrapper,
      isInteractive,
      controlLabel,
      keep: !isEmptyContainer,
    });
  }

  // 1. 剪除带文本标签的交互控件（如 button/link 卡片）内部已被父级完整包含的冗余 StaticText/image 副本
  const ctrlStack = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    while (ctrlStack.length > 0 && ctrlStack[ctrlStack.length - 1].indent >= n.indent) ctrlStack.pop();
    const activeCtrl = ctrlStack.length > 0 ? ctrlStack[ctrlStack.length - 1] : null;
    if (activeCtrl && !n.isInteractive) {
      const leaf = STATIC_OR_IMG_RE.exec(n.trimmed);
      if (leaf) {
        const leafText = leaf[1].trim().toLowerCase();
        if (!leafText || activeCtrl.label.includes(leafText)) {
          n.keep = false;
        }
      }
    }
    if (n.controlLabel) {
      ctrlStack.push({ indent: n.indent, label: n.controlLabel });
    }
  }

  // 2. 折叠纯布局嵌套 div/paragraph/generic 包装壳：先确定最小直接子缩进（避免先遇深层孙节点后遇直接子节点导致误判），
  // 若其直接子项包含裸 StaticText 或在无交互后代时直接包裹可点击图标 image，则保留该带 [id] 包装容器；无保留子孙则剪枝。
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const n = nodes[i];
    if (!n.isEmptyContainer && !n.isPureIdWrapper) continue;
    let hasKeptDescendant = false;
    let hasInteractiveDescendant = false;
    let firstChildIndent = null;
    for (let j = i + 1; j < nodes.length && nodes[j].indent > n.indent; j += 1) {
      const child = nodes[j];
      if (!child.keep) continue;
      hasKeptDescendant = true;
      if (child.isInteractive) hasInteractiveDescendant = true;
      if (firstChildIndent === null || child.indent < firstChildIndent) {
        firstChildIndent = child.indent;
      }
    }
    let hasDirectStaticText = false;
    let hasDirectLeafImage = false;
    if (firstChildIndent !== null) {
      for (let j = i + 1; j < nodes.length && nodes[j].indent > n.indent; j += 1) {
        const child = nodes[j];
        if (!child.keep || child.indent !== firstChildIndent) continue;
        if (/^(?:\[\d+(?:-\d+)*\]\s*)?StaticText:/i.test(child.trimmed)) {
          hasDirectStaticText = true;
        } else if (/^(?:\[\d+(?:-\d+)*\]\s*)?image:/i.test(child.trimmed)) {
          hasDirectLeafImage = true;
        }
      }
    }
    if (n.isEmptyContainer) {
      n.keep = hasKeptDescendant;
    } else if (n.isPureIdWrapper) {
      // 无任何保留子孙 -> 剪枝；直接包裹裸 StaticText 或（在无更具体交互后代时）直接包裹 image -> 保留可点击容器；否则折叠
      n.keep = hasKeptDescendant && (hasDirectStaticText || (hasDirectLeafImage && !hasInteractiveDescendant));
    }
  }

  // 3. 重新按保留节点层级压缩缩进（保留父子拓扑，每层 2 空格，深度上限 6 层防深层 Tailwind 浪费前缀字符）
  const kept = nodes.filter(n => n.keep);
  const indentStack = [];
  const outLines = [];
  for (const n of kept) {
    while (indentStack.length > 0 && indentStack[indentStack.length - 1] >= n.indent) indentStack.pop();
    const depth = Math.min(6, indentStack.length);
    outLines.push('  '.repeat(depth) + n.trimmed);
    indentStack.push(n.indent);
  }
  const compacted = outLines.join('\n');
  if (compacted.length <= maxChars) return compacted;
  const suffix = `\n... [snapshot truncated: ${maxChars}/${compacted.length} chars]`;
  const cut = Math.max(0, maxChars - suffix.length);
  const lastNewline = compacted.lastIndexOf('\n', cut);
  return compacted.slice(0, lastNewline > cut * 0.6 ? lastNewline : cut) + suffix;
}

function extractAllJsonObjects(text) {
  const results = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          results.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return results;
}

function normalizeBlockedGate(rawBlocked, fallbackText = '') {
  const classify = text => {
    const s = String(text || '').trim();
    if (!s) return undefined;
    const lower = s.toLowerCase();
    if (['login', 'mfa', 'captcha', 'permission'].includes(lower)) return lower;
    if (/\b(?:mfa|2fa|otp|totp|two[- _]?factor|second[- _]?factor|sms[- _]?code)\b|动态口令|二次验证|双因素|验证码/i.test(s)) return 'mfa';
    if (/\b(?:captcha|recaptcha|hcaptcha|turnstile|cloudflare|human[- _]?check|verify[- _]?human)\b|人机验证|图形验证/i.test(s)) return 'captcha';
    if (/\b(?:permission|forbidden|unauthorized|403|access[- _]?denied)\b|无权限|权限不足/i.test(s)) return 'permission';
    if (/\b(?:login|sign[- _]?in|sso|auth|password|credential|passkey|user_access_required|human)\b|登录|密码|身份验证|人工接管|安全验证/i.test(s)) return 'login';
    return undefined;
  };
  if (typeof rawBlocked === 'string' && rawBlocked.trim()) {
    return classify(rawBlocked) ?? classify(fallbackText) ?? 'login';
  }
  if (rawBlocked === true) {
    return classify(fallbackText) ?? 'login';
  }
  return undefined;
}

/**
 * 健壮解析浏览器子 Agent 返回的结构化 JSON：
 * - 支持纯 JSON、Markdown code fence、前后夹杂解释文字以及双层字符串化 JSON；
 * - 统一校验并提取 `answer`、`sources`、`findings` 与 `blocked` 人工接管门禁信号。
 */
export function parseBrowserTaskOutput(raw, isValidUrl = () => true) {
  const fallback = { answer: raw, sources: [], findings: undefined };
  if (typeof raw !== 'string' || !raw.trim()) return fallback;

  const repairUnescapedInnerQuotes = jsonText => {
    // 仅在严格 JSON.parse 失败时做一次轻量修补：中文回答常在字符串值内部混入未转义的英文双引号（如 "最直观的"拼装感""）。
    let out = '';
    let inString = false;
    let escaped = false;
    for (let i = 0; i < jsonText.length; i += 1) {
      const ch = jsonText[i];
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        if (!inString) {
          inString = true;
          out += ch;
        } else {
          // 查看双引号后的下一个非空白字符：若不是合法 JSON 结束分隔符（, } ] :），视为字符串内未转义引号
          let j = i + 1;
          while (j < jsonText.length && /\s/.test(jsonText[j])) j += 1;
          const next = jsonText[j];
          if (next === undefined || next === ',' || next === '}' || next === ']' || next === ':') {
            inString = false;
            out += ch;
          } else {
            out += '\\"';
          }
        }
        continue;
      }
      out += ch;
    }
    return out;
  };

  const tryParseJsonSlice = jsonSlice => {
    try {
      const parsed = JSON.parse(jsonSlice);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      try {
        const repaired = JSON.parse(repairUnescapedInnerQuotes(jsonSlice));
        return repaired && typeof repaired === 'object' && !Array.isArray(repaired) ? repaired : null;
      } catch {
        return null;
      }
    }
  };

  const isEnvelopeObj = obj => Boolean(obj && ('completed' in obj || 'answer' in obj || 'blocked' in obj || 'sources' in obj || 'findings' in obj));

  const tryParseObject = text => {
    if (typeof text !== 'string') return null;
    const sourcesToScan = [];
    for (const match of text.matchAll(/`{3}(?:json)?\s*([\s\S]*?)`{3}/gi)) {
      if (match[1]?.trim()) sourcesToScan.push(match[1].trim());
    }
    sourcesToScan.push(text.trim());
    let fallbackObj = null;
    let bestEnvelope = null;
    for (const src of sourcesToScan) {
      const candidates = extractAllJsonObjects(src);
      if (candidates.length === 0 && src.startsWith('{')) candidates.push(src);
      for (const slice of candidates) {
        const parsed = tryParseJsonSlice(slice);
        if (!parsed) continue;
        if (!fallbackObj) fallbackObj = parsed;
        if (isEnvelopeObj(parsed)) {
          bestEnvelope = parsed;
        }
      }
      if (bestEnvelope) return bestEnvelope;
    }
    return fallbackObj;
  };

  let data = tryParseObject(raw);
  if (!data) {
    // JSON 解析完全失败时，仅在文本明确出现顶层 blocked/USER_ACCESS_REQUIRED 协议信号时保留门禁语义
    const rawBlockedMatch = /"blocked"\s*:\s*(?:"([^"]+)"|(true))/i.exec(raw);
    const explicitBlocked = rawBlockedMatch
      ? normalizeBlockedGate(rawBlockedMatch[2] ? true : rawBlockedMatch[1], raw)
      : (/\bUSER_ACCESS_REQUIRED\b/i.test(raw) ? normalizeBlockedGate(true, raw) : undefined);
    return explicitBlocked ? { ...fallback, completed: false, blocked: explicitBlocked } : fallback;
  }

  // 若模型偶发把 JSON 再包进 answer 字符串，做一次安全解包；保留内层更严格的 completed: false / blocked 信号
  if (typeof data.answer === 'string' && data.answer.trim().startsWith('{')) {
    const nested = tryParseObject(data.answer);
    if (nested && ('answer' in nested || 'findings' in nested || 'sources' in nested || 'blocked' in nested || 'completed' in nested)) {
      const mergedBlocked = (data.blocked !== undefined && data.blocked !== false && data.blocked !== null)
        ? data.blocked
        : nested.blocked;
      const mergedCompleted = (data.completed === false || nested.completed === false)
        ? false
        : (typeof data.completed === 'boolean' ? data.completed : nested.completed);
      data = {
        ...data,
        ...nested,
        sources: [...(Array.isArray(data.sources) ? data.sources : []), ...(Array.isArray(nested.sources) ? nested.sources : [])],
        findings: Array.isArray(nested.findings) ? nested.findings : data.findings,
        ...(mergedBlocked !== undefined ? { blocked: mergedBlocked } : {}),
        ...(typeof mergedCompleted === 'boolean' ? { completed: mergedCompleted } : {}),
      };
    }
  }

  const sources = [];
  for (const source of Array.isArray(data.sources) ? data.sources : []) {
    if (typeof source === 'string' && isValidUrl(source) && !sources.includes(source)) {
      sources.push(source);
    }
  }

  let findings;
  if (Array.isArray(data.findings)) {
    const normalized = data.findings
      .filter(item => item && typeof item === 'object' && typeof item.label === 'string' && item.label.trim())
      .slice(0, 20)
      .map(item => ({
        severity: ['bug', 'warning', 'ok', 'info'].includes(item.severity) ? item.severity : 'info',
        label: item.label.trim().slice(0, 160),
        ...(typeof item.detail === 'string' && item.detail.trim() ? { detail: item.detail.trim().slice(0, 300) } : {}),
      }));
    if (normalized.length > 0) findings = normalized;
  }

  const hasEnvelope = 'answer' in data || 'completed' in data || 'blocked' in data || 'sources' in data || 'findings' in data;
  const normalizedAnswer = hasEnvelope ? (data.answer ?? raw) : data;
  const answerObj = normalizedAnswer && typeof normalizedAnswer === 'object' && !Array.isArray(normalizedAnswer) ? normalizedAnswer : null;
  const contextText = [
    data.reason,
    data.blockedReason,
    data.error?.code,
    data.error?.message,
    answerObj?.reason,
    answerObj?.status,
    answerObj?.error,
    typeof normalizedAnswer === 'string' ? normalizedAnswer : (answerObj ? JSON.stringify(answerObj).slice(0, 400) : ''),
  ].filter(Boolean).join(' ');

  let resolvedBlocked = normalizeBlockedGate(data.blocked, contextText);
  if (!resolvedBlocked && answerObj && answerObj.blocked !== undefined && answerObj.blocked !== false && answerObj.blocked !== null) {
    resolvedBlocked = normalizeBlockedGate(answerObj.blocked, contextText);
  }
  const explicitProtocolGate = data.error?.code === 'USER_ACCESS_REQUIRED'
    || data.code === 'USER_ACCESS_REQUIRED'
    || data.status === 'USER_ACCESS_REQUIRED'
    || answerObj?.code === 'USER_ACCESS_REQUIRED'
    || answerObj?.status === 'USER_ACCESS_REQUIRED'
    || answerObj?.recoveryMode === 'human'
    || data.recoveryMode === 'human';
  if (!resolvedBlocked && explicitProtocolGate) {
    resolvedBlocked = normalizeBlockedGate(true, contextText);
  }
  if (!resolvedBlocked && data.completed === false) {
    const strictGateCue = /\b(?:captcha|recaptcha|hcaptcha|turnstile|user_access_required|human_intervention)\b|动态口令|验证码|人工接管/i.test(contextText);
    const authNounCue = /\b(?:mfa|2fa|otp|sso|sign[- _]?in|login|password|authentication)\b|登录|身份验证|安全验证/i.test(contextText);
    const blockingVerbCue = /\b(?:require[ds]?|need(?:s|ed)?|blocked|prompt(?:ed|s|ing)?|wall|redirect(?:ed|s)?|expired|must|please|cannot proceed|enter|verify|human|manual)\b|需要|请|拦截|重定向|过期|要求|提示|输入|完成|无法继续|中止|停止/i.test(contextText);
    if (strictGateCue || (authNounCue && blockingVerbCue)) {
      resolvedBlocked = normalizeBlockedGate(true, contextText);
    }
  }

  return {
    answer: normalizedAnswer,
    sources,
    findings,
    ...(typeof data.completed === 'boolean' && normalizedAnswer != null && { completed: data.completed }),
    ...(resolvedBlocked ? { blocked: resolvedBlocked } : {}),
  };
}
