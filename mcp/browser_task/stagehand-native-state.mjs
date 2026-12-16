import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { link, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';

const REGULAR_CHROME_PROFILE = /^(?:Default|Profile [0-9]+)$/;
export const NATIVE_WINDOW_INSTANCE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NATIVE_WINDOW_TOKEN = /^[0-9a-f]{64}$/;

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
function browserRoots(platform, home, env) {
  if (platform === 'darwin') {
    return ['Google/Chrome', 'Chromium', 'Google/Chrome for Testing', 'Google/ChromeForTesting',
      'Google/Chrome Beta', 'Google/Chrome Dev', 'Google/Chrome Canary', 'Microsoft Edge',
      'BraveSoftware/Brave-Browser', 'Vivaldi', 'Arc/User Data', 'com.operasoftware.Opera']
      .map(folder => path.posix.join(home, 'Library/Application Support', folder));
  }
  if (platform === 'linux') {
    return ['google-chrome', 'chromium', 'google-chrome-for-testing', 'google-chrome-beta', 'google-chrome-unstable',
      'microsoft-edge', 'BraveSoftware/Brave-Browser', 'vivaldi', 'opera']
      .map(folder => path.posix.join(env.XDG_CONFIG_HOME || path.posix.join(home, '.config'), folder));
  }
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
    return ['Google/Chrome', 'Chromium', 'Google/Chrome Beta', 'Google/Chrome Dev', 'Google/Chrome SxS',
      'Microsoft/Edge', 'BraveSoftware/Brave-Browser', 'Vivaldi']
      .map(folder => path.win32.join(base, folder, 'User Data'));
  }
  return [];
}

export function posixNativeMessagingDirs(platform = process.platform, home = homedir(), env = home === homedir() ? process.env : {}) {
  if (platform === 'win32') return [];
  return browserRoots(platform, home, env).map(root => path.posix.join(root, 'NativeMessagingHosts'));
}

export function chromeLocalStatePaths(platform = process.platform, home = homedir(), env = home === homedir() ? process.env : {}) {
  return browserRoots(platform, home, env).map(root => path[platform === 'win32' ? 'win32' : 'posix'].join(root, 'Local State'));
}

async function readProfiles(platform, home, env, includeNew = false) {
  const profiles = [];
  for (const [index, root] of browserRoots(platform, home, env).entries()) {
    const state = await readState(path.join(root, 'Local State')).catch(() => null);
    const cache = state?.profile?.info_cache ?? {};
    // Chrome may flush Local State only after the extension's first registration.
    if (includeNew) {
      for (const dir of await readdir(root, { withFileTypes: true }).catch(() => [])) {
        if (dir.isDirectory() && REGULAR_CHROME_PROFILE.test(dir.name)) cache[dir.name] ??= {};
      }
    }
    const product = path.basename(root) === 'User Data' ? path.basename(path.dirname(root)) : path.basename(root);
    for (const [dir, info] of Object.entries(cache)) {
      if (!REGULAR_CHROME_PROFILE.test(dir)) continue;
      const label = typeof info?.name === 'string' ? info.name.trim() : '';
      const key = index === 0 ? dir : product + '/' + dir;
      profiles.push({ key, root, dir, displayName: (index === 0 ? '' : product + ' · ') + (label || dir) });
    }
  }
  return profiles;
}

export async function readChromeProfileNames(platform = process.platform, home = homedir(), env = home === homedir() ? process.env : {}) {
  const names = Object.fromEntries((await readProfiles(platform, home, env)).map(p => [p.key, p.displayName]));
  const firefox = platform === 'win32'
    ? path.win32.join(env.APPDATA || path.win32.join(home, 'AppData', 'Roaming'), 'Mozilla/Firefox/profiles.ini')
    : path.posix.join(home, platform === 'darwin' ? 'Library/Application Support/Firefox' : '.mozilla/firefox', 'profiles.ini');
  const ini = await readFile(firefox, 'utf8').catch(() => '');
  for (const section of ini.split(/^\[/m)) {
    const id = /^(Profile\d+)\]/i.exec(section)?.[1];
    const label = /^Name=(.+)$/mi.exec(section)?.[1].trim();
    if (id && label) names['Firefox/' + id] = 'Firefox · ' + label;
  }
  if (platform === 'darwin') {
    const profiles = await readdir(path.join(home, 'Library/Safari/Profiles'), { withFileTypes: true }).catch(() => []);
    for (const dir of profiles) {
      if (dir.isDirectory() && NATIVE_WINDOW_INSTANCE.test(dir.name.toLowerCase())) {
        names['Safari/' + dir.name] = 'Safari · ' + dir.name.slice(0, 8);
      }
    }
  }
  return names;
}

export function listUnregisteredChromeProfiles(configuredProviders, profileNames) {
  const registered = new Set(configuredProviders.map(item => item.detectedProfile || item.profileDirectoryName));
  return Object.entries(profileNames)
    .filter(([key]) => !registered.has(key))
    .sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
    .map(([profileDirectoryName, displayName]) => ({
      profileDirectoryName, displayName,
      ...(/^(Firefox|Safari)\//.test(profileDirectoryName) && { pairingSupported: false }),
    }));
}

// Native Messaging omits the profile directory. A random local marker is only a display hint, never an authentication factor.
export async function detectNativeProfiles(markers) {
  const valid = [...new Set(markers.filter(m => typeof m === 'string' && NATIVE_WINDOW_INSTANCE.test(m)))];
  const matches = new Map();
  if (!valid.length) return matches;
  const manifest = await readState(new URL('./stagehand-extension/manifest.json', import.meta.url));
  const id = extensionIdFromManifestKey(manifest.key);
  for (const profile of await readProfiles(process.platform, homedir(), process.env, true)) {
    const dir = path.join(profile.root, profile.dir, 'Local Extension Settings', id);
    const files = await readdir(dir).catch(() => []);
    for (const file of files.filter(name => /^\d+\.log$/.test(name))) {
      const handle = await open(path.join(dir, file), 'r').catch(() => null);
      if (!handle) continue;
      try {
        const { size } = await handle.stat();
        const tail = Buffer.alloc(Math.min(size, 65536));
        await handle.read(tail, 0, tail.length, size - tail.length);
        for (const marker of valid) {
          if (!tail.includes(marker) || matches.get(marker)?.detectedProfile === profile.key) continue;
          matches.set(marker, matches.has(marker) ? null : { detectedProfile: profile.key, displayName: profile.displayName });
        }
      } finally {
        await handle.close();
      }
    }
  }
  return matches;
}

export async function describeNativeProviders(configFile, providers) {
  const markers = new Map();
  for (const item of providers) {
    if (!item.explicitOnly || item.detectedProfile || item.enabled === false) continue;
    const binding = await readState(nativeFiles(configFile, item.name).pairing);
    if (binding?.provider === item.name) markers.set(item.name, binding.instance);
  }
  const hints = await detectNativeProfiles([...markers.values()]).catch(() => new Map());
  return providers.map(item => {
    const instance = markers.get(item.name);
    const hint = hints.get(instance);
    if (!hint) return item;
    const custom = item.displayName && item.displayName !== 'Chrome 窗口 · ' + instance.slice(0, 8);
    return { ...item, detectedProfile: hint.detectedProfile, displayName: custom ? item.displayName : hint.displayName };
  });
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

async function withNativeWindowLease(configFile, purpose, operation) {
  const { withCrossProcessLease } = await import('../shared/cross-process-lease.mjs');
  return withCrossProcessLease({
    scope: 'stagehand-provider-config',
    key: path.resolve(configFile),
    purpose,
    waitTimeoutMs: 2000,
  }, operation);
}

export async function updateNativeConfig(configFile, edit) {
  return withNativeWindowLease(configFile, 'update-providers', async () => {
    const current = await readState(configFile) ?? { browserProviders: [] };
    current.browserProviders ??= [];
    edit(current);
    await writeState(configFile, current);
    return current;
  });
}

function matchesNativeWindowBinding(saved, record) {
  return saved?.version === record.version && saved.provider === record.provider && saved.profile === undefined &&
    saved.instance === record.instance && typeof saved.token === 'string' && NATIVE_WINDOW_TOKEN.test(saved.token) &&
    timingSafeEqual(Buffer.from(saved.token), Buffer.from(record.token));
}

function matchesNativeWindowEndpoint(endpoint, instance, port) {
  return endpoint?.instance === instance && Number.isInteger(port) && endpoint.port === port;
}

export async function pairCurrentNativeWindow(configFile, instance, token, hint = null) {
  if (typeof instance !== 'string' || !NATIVE_WINDOW_INSTANCE.test(instance) ||
      typeof token !== 'string' || !NATIVE_WINDOW_TOKEN.test(token)) {
    throw new Error('Invalid current-window pairing approval.');
  }
  const name = 'chrome-' + instance.replaceAll('-', '');
  const files = nativeFiles(configFile, name);
  const record = { version: 1, provider: name, instance, token };
  return withNativeWindowLease(configFile, 'approve-current', async () => {
    const config = await readState(configFile) ?? {};
    const providers = config.browserProviders ?? [];
    const matches = providers.filter(item => item.name === name);
    const existing = matches[0];
    if (matches.length > 1 || (existing && (
      existing.explicitOnly !== true || existing.profileDirectoryName !== undefined ||
      existing.transport !== 'stagehand-native' || existing.enabled === false
    ))) {
      throw new Error('Current-window provider name conflicts with an existing configuration.');
    }

    for (const item of providers) {
      if (item.name === name) continue;
      const binding = await readState(nativeFiles(configFile, item.name).pairing);
      if (binding?.instance === instance) throw new Error('This Chrome window is already paired to another provider.');
    }

    const saved = await readState(files.pairing);
    if (saved && !matchesNativeWindowBinding(saved, record)) {
      throw new Error('Current-window pairing conflicts with an existing credential.');
    }
    if (saved && existing) throw new Error('This Chrome window is already paired. Reconnect AAP to continue.');

    const provider = existing ?? {
      name, displayName: 'Chrome 窗口 · ' + instance.slice(0, 8),
      transport: 'stagehand-native', enabled: true, default: false, origins: [], explicitOnly: true,
      ...(hint && { detectedProfile: hint.detectedProfile, displayName: hint.displayName }),
    };
    // Publish config after its exclusive credential write so an interrupted enrollment cannot route without a pairing.
    if (!saved) await writeState(files.pairing, record, true);
    if (!existing) await writeState(configFile, { ...config, browserProviders: [...providers, provider] });
    return { provider, record, files };
  });
}

export async function publishNativeWindowEndpoint(configFile, record, port) {
  const files = nativeFiles(configFile, record.provider);
  return withNativeWindowLease(configFile, 'publish-current-endpoint', async () => {
    if (!matchesNativeWindowBinding(await readState(files.pairing), record)) {
      throw new Error('Current-window pairing has changed. Reconnect AAP and try again.');
    }
    await writeState(files.endpoint, { instance: record.instance, port });
  });
}

export async function revokeNativeWindowPairing(configFile, record, port) {
  const files = nativeFiles(configFile, record.provider);
  return withNativeWindowLease(configFile, 'revoke-current', async () => {
    if (!matchesNativeWindowBinding(await readState(files.pairing), record) ||
        !matchesNativeWindowEndpoint(await readState(files.endpoint), record.instance, port)) {
      throw new Error('Current-window pairing has changed. Reconnect AAP and try again.');
    }
    await rm(files.endpoint, { force: true });
    await rm(files.pairing, { force: true });
  });
}

export async function clearNativeWindowEndpoint(configFile, provider, instance, port) {
  const { endpoint } = nativeFiles(configFile, provider);
  return withNativeWindowLease(configFile, 'clear-current-endpoint', async () => {
    if (matchesNativeWindowEndpoint(await readState(endpoint), instance, port)) {
      await rm(endpoint, { force: true });
    }
  });
}
