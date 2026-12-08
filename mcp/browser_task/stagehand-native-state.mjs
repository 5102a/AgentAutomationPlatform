import { createHash, randomUUID } from 'node:crypto';
import { link, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';

export const nativeHostName = 'com.aap.stagehand';
export function nativeFiles(configFile, provider) {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(provider)) throw new Error('Invalid Stagehand provider name.');
  const prefix = path.join(path.dirname(configFile), 'stagehand-native-' + provider);
  return { pairing: prefix + '.json', endpoint: prefix + '.endpoint.json', headers: prefix + '.headers.json' };
}
export function extensionIdFromManifestKey(key) {
  return createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32)
    .replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
}
export function posixNativeMessagingDirs(platform = process.platform, home = homedir()) {
  if (platform === 'darwin') {
    return [
      path.posix.join(home, 'Library/Application Support/Google/Chrome/NativeMessagingHosts'),
      path.posix.join(home, 'Library/Application Support/Chromium/NativeMessagingHosts'),
      // Playwright 安装的 Chrome for Testing 是独立产品线，manifest 目录和正式 Chrome 分开；
      // 漏掉它，用 CfT 当浏览器的 Mac 上原生宿主永远注册不上。
      path.posix.join(home, 'Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts'),
      path.posix.join(home, 'Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts'),
    ];
  }
  if (platform === 'linux') {
    return [
      path.posix.join(home, '.config/google-chrome/NativeMessagingHosts'),
      path.posix.join(home, '.config/chromium/NativeMessagingHosts'),
      path.posix.join(home, '.config/google-chrome-for-testing/NativeMessagingHosts'),
    ];
  }
  return [];
}
export function chromeLocalStatePaths(platform = process.platform, home = homedir(), env = process.env) {
  if (platform === 'darwin') {
    return [
      path.posix.join(home, 'Library/Application Support/Google/Chrome/Local State'),
      path.posix.join(home, 'Library/Application Support/Chromium/Local State'),
      path.posix.join(home, 'Library/Application Support/Google/Chrome for Testing/Local State'),
    ];
  }
  if (platform === 'linux') {
    return [
      path.posix.join(home, '.config/google-chrome/Local State'),
      path.posix.join(home, '.config/chromium/Local State'),
    ];
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
    return [path.win32.join(localAppData, 'Google/Chrome/User Data/Local State')];
  }
  return [];
}
export async function readChromeProfileNames(platform = process.platform, home = homedir(), env = process.env) {
  const names = {};
  for (const statePath of chromeLocalStatePaths(platform, home, env)) {
    const state = await readState(statePath).catch(() => null);
    const cache = state?.profile?.info_cache;
    if (!cache || typeof cache !== 'object') continue;
    for (const [dir, info] of Object.entries(cache)) {
      const label = typeof info?.name === 'string' ? info.name.trim() : '';
      if (label && !names[dir]) names[dir] = label;
    }
  }
  return names;
}
export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}
export function renderPosixNativeLauncher(nodePath, hostScript, configFile, providerName) {
  // macOS/Linux 上 node 常由 nvm、Homebrew 或 asdf 管理，升级后旧的 execPath 直接消失，
  // 原生宿主会在 Chrome 启动时静默退出，表现为"浏览器能力整体不可用"。
  // 因此把写死的路径降级为"首选"：它不存在时按顺序回退到常见位置与 PATH。
  const fallbacks = [
    nodePath,
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node',
  ];
  const tried = fallbacks
    .map((p, idx) => (idx === 0
      ? `[ -x ${shellQuote(p)} ] && NODE=${shellQuote(p)}`
      : `[ -z "$NODE" ] && [ -x ${shellQuote(p)} ] && NODE=${shellQuote(p)}`))
    .join('\n');
  return [
    '#!/bin/sh',
    'NODE=',
    tried,
    '[ -n "$NODE" ] || NODE=$(command -v node 2>/dev/null)',
    'if [ -z "$NODE" ]; then echo "AAP Stagehand: node not found" >&2; exit 1; fi',
    `exec "$NODE" ${shellQuote(hostScript)} ${shellQuote(configFile)} ${shellQuote(providerName)}`,
    '',
  ].join('\n');
}
export async function readState(filename) {
  try { return JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw new Error('Invalid Stagehand state file: ' + path.basename(filename));
    throw error;
  }
}
export async function writeState(filename, data, exclusive = false) {
  const temp = filename + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });
    if (exclusive) await link(temp, filename);
    else {
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(temp, filename);
          break;
        } catch (error) {
          if (process.platform !== 'win32' || attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
          await setTimeout(25 * 2 ** attempt);
        }
      }
    }
  } finally {
    await rm(temp, { force: true });
  }
}
