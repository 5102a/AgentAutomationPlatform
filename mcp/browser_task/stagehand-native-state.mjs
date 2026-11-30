import { createHash, randomUUID } from 'node:crypto';
import { link, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';

export const nativeHostName = 'com.aap.stagehand';
export function nativeFiles(configFile, provider) {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(provider)) throw new Error('Invalid Stagehand provider name.');
  const prefix = path.join(path.dirname(configFile), 'stagehand-native-' + provider);
  return { pairing: prefix + '.json', endpoint: prefix + '.endpoint.json' };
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
  return [
    '#!/bin/sh',
    `exec ${shellQuote(nodePath)} ${shellQuote(hostScript)} ${shellQuote(configFile)} ${shellQuote(providerName)}`,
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
