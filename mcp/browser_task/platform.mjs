import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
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
  }
  return env;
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

/**
 * 探测各平台默认 Chrome / Chromium 可执行文件路径。
 */
export function resolveDefaultChrome(platform = process.platform, exists = existsSync) {
  const candidates = platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      ]
    : platform === 'linux'
      ? [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/snap/bin/chromium',
        ]
      : [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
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
    ...(platform === 'win32' ? [] : [pathApi.join(home, '.local', 'bin')]),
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
