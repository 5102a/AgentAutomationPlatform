import { existsSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

export const DEFAULT_MODEL = 'deepseek-v4.1-flash';
export const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:18082/v1/messages';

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
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '0',
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
    ENABLE_TOOL_SEARCH: 'false',
  });
  if (platform === 'win32') {
    Object.assign(env, {
      PATHEXT: env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
      ComSpec: env.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
    });
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'Path';
    env[pathKey] = ['C:\\Windows\\System32', env[pathKey]].filter(Boolean).join(';');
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
 * 按平台封装子进程启动命令：
 * - Windows 经 `pythonw.exe stdio.pyw` 转发，杜绝弹出控制台窗口；
 * - macOS / Linux 直接执行目标程序，无需 `pythonw`。
 */
export function resolveSubprocessCommand(
  command,
  args,
  { platform = process.platform, pythonw, bridge } = {},
) {
  if (platform === 'win32') {
    if (!pythonw) throw new Error('Windows requires pythonw in browser_task local.json.');
    if (!bridge) throw new Error('Windows requires stdio.pyw bridge path.');
    return { command: pythonw, args: [bridge, command, ...args] };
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
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          ...(localAppData ? [path.win32.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ];
  return candidates.find(candidate => exists(candidate)) ?? null;
}

/**
 * 探测本机 `claude` 可执行文件绝对路径。
 */
export function resolveDefaultClaude(
  env = process.env,
  platform = process.platform,
  exists = existsSync,
  home = homedir(),
) {
  const delimiter = platform === 'win32' ? ';' : ':';
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const names = platform === 'win32' ? ['claude.exe'] : ['claude'];
  const dirs = [
    pathApi.join(home, '.local', 'bin'),
    ...(env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean),
  ];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = pathApi.join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * 解析本机网关与模型配置（默认保持 AsterGate + DeepSeek V4.1 Flash 口径，
 * 同时允许 macOS / Linux 通过 `gatewayUrl` / `model` / `modelRoute` 覆盖）。
 */
export function resolveGatewayConfig(config = {}) {
  const model = (config.model ?? '').trim() || DEFAULT_MODEL;
  const gatewayUrl = (config.gatewayUrl ?? '').trim() || DEFAULT_GATEWAY_URL;
  const parsed = new URL(gatewayUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported browser_task gatewayUrl protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('browser_task gatewayUrl must not embed credentials.');
  }
  const route = (config.modelRoute ?? '').trim()
    || (config.gatewayUrl ? model : 'anthropic-compat/' + model);
  return { model, gatewayUrl, route };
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
  const qaAnnotateRe = /\b(annotate|screenshot|visual|qa|audit|layout|highlight|bug|inspect|compare)\b|标注|截图|验收|对比|巡检|排版|溢出|截断|高亮/gi;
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
export function compactSnapshot(formattedTree, { maxChars = 24_000 } = {}) {
  if (typeof formattedTree !== 'string' || !formattedTree) return '';
  const rawLines = formattedTree.split(/\r?\n/);
  const nodes = [];
  for (const rawLine of rawLines) {
    if (!rawLine.trim()) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim().replace(/[ \t]{2,}/g, ' ');
    const hasId = /\[[^\]]+\]/.test(trimmed);
    const isEmptyContainer = !hasId && EMPTY_CONTAINER_RE.test(trimmed);
    nodes.push({ indent, line: ' '.repeat(indent) + trimmed, isEmptyContainer, keep: !isEmptyContainer });
  }
  // 自底向上：只要某个空容器下面有保留的子孙节点，就保留该容器以维持层级；否则剪枝
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (!nodes[i].isEmptyContainer) continue;
    for (let j = i + 1; j < nodes.length && nodes[j].indent > nodes[i].indent; j++) {
      if (nodes[j].keep) {
        nodes[i].keep = true;
        break;
      }
    }
  }
  const compacted = nodes.filter(n => n.keep).map(n => n.line).join('\n');
  if (compacted.length <= maxChars) return compacted;
  const suffix = `\n... [snapshot truncated: ${maxChars}/${compacted.length} chars]`;
  const cut = Math.max(0, maxChars - suffix.length);
  const lastNewline = compacted.lastIndexOf('\n', cut);
  return compacted.slice(0, lastNewline > cut * 0.6 ? lastNewline : cut) + suffix;
}

function extractFirstJsonObject(text) {
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * 健壮解析浏览器子 Agent 返回的结构化 JSON：
 * - 支持纯 JSON、Markdown code fence、前后夹杂解释文字以及双层字符串化 JSON；
 * - 统一校验并提取 `answer`、`sources`、`findings`。
 */
export function parseBrowserTaskOutput(raw, isValidUrl = () => true) {
  const fallback = { answer: raw, sources: [], findings: undefined };
  if (typeof raw !== 'string' || !raw.trim()) return fallback;

  const tryParseObject = text => {
    if (typeof text !== 'string') return null;
    const fenced = text.match(/`{3}(?:json)?\s*([\s\S]*?)`{3}/i);
    const candidate = (fenced?.[1] ?? text).trim();
    const jsonSlice = candidate.startsWith('{') ? (extractFirstJsonObject(candidate) ?? candidate) : extractFirstJsonObject(candidate);
    if (!jsonSlice) return null;
    try {
      const parsed = JSON.parse(jsonSlice);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  let data = tryParseObject(raw);
  if (!data) return fallback;

  // 若模型偶发把 JSON 再包进 answer 字符串，做一次安全解包
  if (typeof data.answer === 'string' && data.answer.trim().startsWith('{')) {
    const nested = tryParseObject(data.answer);
    if (nested && ('answer' in nested || 'findings' in nested || 'sources' in nested)) {
      data = {
        ...data,
        ...nested,
        sources: [...(Array.isArray(data.sources) ? data.sources : []), ...(Array.isArray(nested.sources) ? nested.sources : [])],
        findings: Array.isArray(nested.findings) ? nested.findings : data.findings,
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

  return {
    answer: normalizedAnswer,
    sources,
    findings,
    ...(typeof data.completed === 'boolean' && normalizedAnswer != null && { completed: data.completed }),
    ...(['login', 'mfa', 'captcha', 'permission'].includes(data.blocked) && { blocked: data.blocked }),
  };
}
