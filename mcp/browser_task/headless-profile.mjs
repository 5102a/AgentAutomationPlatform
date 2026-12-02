#!/usr/bin/env node
// 跨平台无界面永驻 Chrome Profile 管理器（支持 Linux / Windows / macOS）：
// 启动带 AAP Stagehand 扩展的持久化 --headless=new Chromium 实例，自动完成 Native Messaging 配对并保持登录态。
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveDefaultChrome, resolveSafeTmpDir } from './platform.mjs';
import { connectStagehandNative } from './stagehand-native-client.mjs';
import { extensionIdFromManifestKey, nativeFiles, nativeHostName, posixNativeMessagingDirs, readState, writeState } from './stagehand-native-state.mjs';

const execFileAsync = promisify(execFile);
const VALID_NAME = /^[A-Za-z0-9_-]{1,40}$/;

function resolveRoot() {
  return process.argv[1]
    ? path.dirname(path.resolve(process.argv[1]))
    : path.dirname(fileURLToPath(import.meta.url));
}

function resolveConfigFile(env = process.env) {
  return path.resolve(
    env.AAP_BROWSER_TASK_CONFIG || path.join(homedir(), '.local', 'share', 'aap', 'mcp', 'browser_task', 'local.json'),
  );
}

function resolveProfilesRoot(configFile) {
  return path.join(path.dirname(configFile), 'headless-profiles');
}

function stateFilePath(configFile, name) {
  return path.join(resolveProfilesRoot(configFile), `${name}.state.json`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function checkEndpointReady(configFile, name) {
  const files = nativeFiles(configFile, name);
  const binding = await readState(files.pairing);
  const endpoint = await readState(files.endpoint);
  if (!binding?.token || !endpoint?.port) {
    return { paired: Boolean(binding), online: false, port: null };
  }
  const online = await fetch(`http://127.0.0.1:${endpoint.port}/ready`, {
    headers: { authorization: 'Bearer ' + binding.token },
    signal: AbortSignal.timeout(1500),
  }).then(r => r.ok).catch(() => false);
  return { paired: true, online, port: online ? endpoint.port : null };
}

export function buildHeadlessChromeArgs({
  extensionDir,
  userDataDir,
  remoteDebugPort,
  windowSize = '1440,900',
  platform = process.platform,
}) {
  const args = [
    '--headless=new',
    '--no-sandbox',
    ...(platform === 'linux' ? ['--disable-dev-shm-usage'] : []),
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    `--window-size=${windowSize}`,
    `--user-data-dir=${userDataDir}`,
    `--disable-extensions-except=${extensionDir}`,
    `--load-extension=${extensionDir}`,
  ];
  if (Number.isInteger(remoteDebugPort) && remoteDebugPort > 0) {
    args.push(`--remote-debugging-port=${remoteDebugPort}`);
  }
  args.push('about:blank');
  return args;
}

function defaultHeadlessDisplayName(name, platform = process.platform) {
  const label = platform === 'win32' ? 'Windows Headless' : platform === 'darwin' ? 'macOS Headless' : 'Linux Headless';
  return `${name} (${label})`;
}

function parseCliArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const key = token.slice(2);
    if (['json', 'default', 'all', 'replace', 'skip-register', 'force-reload-extension'].includes(key)) {
      flags[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`选项 --${key} 缺少参数值。`);
    }
    flags[key] = next;
    i += 1;
  }
  return { command: positional[0] || 'status', target: positional[1], flags };
}

export function resolveUpdateExtensionDir(env = process.env) {
  const updateHome = env.AAP_UPDATE_HOME?.trim();
  if (updateHome) {
    return path.join(path.resolve(updateHome), 'extensions', 'stagehand', 'current');
  }
  const aapHome = env.AAP_DATA_DIR?.trim() || env.AAP_HOME?.trim();
  if (aapHome) {
    return path.join(path.resolve(aapHome), 'updates', 'extensions', 'stagehand', 'current');
  }
  return path.join(homedir(), '.local', 'share', 'aap', 'updates', 'extensions', 'stagehand', 'current');
}

/**
 * 读取当前磁盘扩展目录的 version 与 worker.js 指纹，若与 Chrome Preferences 中已登记的
 * Service Worker 版本或上次 state.json 记录不一致，则在 Chrome 启动前清理
 * `<userDataDir>/Default/Service Worker` 缓存并重置 Preferences 里的 SW 版本标记。
 *
 * 根因：Linux `--headless=new` 使用同一 `--load-extension=.../current` 路径重启已有
 * `--user-data-dir` 时，Chromium 会继续复用磁盘缓存里的旧版 MV3 Service Worker 脚本
 * （实测升级 1.2.5 -> 1.2.6 后仍跑旧 worker.js，导致 `/ready` 缺少新能力标志）。
 * 清理 `Default/Service Worker` 不触碰 Cookies、Local Storage、IndexedDB 及
 * `Local Extension Settings`（配对凭据与登录态 100% 保留）。
 */
export async function invalidateStaleExtensionServiceWorker({
  userDataDir,
  extensionDir,
  prevState = null,
  force = false,
}) {
  let extensionVersion = null;
  let extensionId = null;
  let extensionWorkerSha256 = null;
  try {
    const manifest = JSON.parse(await readFile(path.join(extensionDir, 'manifest.json'), 'utf8'));
    if (typeof manifest?.version === 'string' && manifest.version.trim()) {
      extensionVersion = manifest.version.trim();
    }
    if (typeof manifest?.key === 'string' && manifest.key.trim()) {
      extensionId = extensionIdFromManifestKey(manifest.key);
    }
  } catch {}
  try {
    const workerBytes = await readFile(path.join(extensionDir, 'worker.js'));
    extensionWorkerSha256 = createHash('sha256').update(workerBytes).digest('hex');
  } catch {}

  const prefsPath = path.join(userDataDir, 'Default', 'Preferences');
  let prefs = null;
  let prefsSwVersion = null;
  if (extensionId && existsSync(prefsPath)) {
    try {
      prefs = JSON.parse(await readFile(prefsPath, 'utf8'));
      const extEntry = prefs?.extensions?.settings?.[extensionId];
      if (typeof extEntry?.service_worker_registration_info?.version === 'string') {
        prefsSwVersion = extEntry.service_worker_registration_info.version.trim();
      }
    } catch {
      prefs = null;
    }
  }

  const versionChanged = Boolean(
    extensionVersion && (
      (prefsSwVersion && prefsSwVersion !== extensionVersion)
      || (prevState?.extensionVersion && prevState.extensionVersion !== extensionVersion)
    ),
  );
  const workerChanged = Boolean(
    extensionWorkerSha256
    && prevState?.extensionWorkerSha256
    && prevState.extensionWorkerSha256 !== extensionWorkerSha256,
  );
  const needsInvalidate = Boolean(force || versionChanged || workerChanged);

  if (needsInvalidate) {
    await rm(path.join(userDataDir, 'Default', 'Service Worker'), { recursive: true, force: true }).catch(() => {});
    if (prefs && extensionId && prefs.extensions?.settings?.[extensionId]) {
      const extEntry = prefs.extensions.settings[extensionId];
      delete extEntry.service_worker_registration_info;
      extEntry.has_started_service_worker = false;
      await writeState(prefsPath, prefs).catch(() => {});
    }
  }

  return {
    extensionVersion,
    extensionWorkerSha256,
    previousSwVersion: prefsSwVersion,
    invalidated: needsInvalidate,
  };
}

async function ensureConfigAndRegisterNative(configFile, root, providerSpec, setDefault, { skipRegister = false } = {}) {
  await mkdir(path.dirname(configFile), { recursive: true });
  const config = (await readState(configFile)) ?? { browserProviders: [] };
  config.browserProviders ??= [];
  const existing = config.browserProviders.find(item => item.name === providerSpec.name);
  if (setDefault) {
    for (const item of config.browserProviders) item.default = false;
  }
  if (existing) {
    existing.displayName = providerSpec.displayName || existing.displayName || defaultHeadlessDisplayName(providerSpec.name);
    existing.profileDirectoryName = 'Default';
    existing.transport = 'stagehand-native';
    existing.enabled = true;
    existing.headless = true;
    existing.userDataDir = providerSpec.userDataDir;
    if (providerSpec.origins) existing.origins = providerSpec.origins;
    if (setDefault) existing.default = true;
  } else {
    config.browserProviders.push({
      name: providerSpec.name,
      displayName: providerSpec.displayName || defaultHeadlessDisplayName(providerSpec.name),
      profileDirectoryName: 'Default',
      origins: providerSpec.origins ?? [],
      default: Boolean(setDefault || !config.browserProviders.some(item => item.default)),
      enabled: true,
      transport: 'stagehand-native',
      headless: true,
      userDataDir: providerSpec.userDataDir,
    });
  }
  await writeState(configFile, config);

  if (!skipRegister) {
    const setupScript = path.join(root, 'setup-stagehand-native.mjs');
    if (existsSync(setupScript)) {
      await execFileAsync(process.execPath, [setupScript, '--all'], {
        cwd: root,
        env: { ...process.env, AAP_BROWSER_TASK_CONFIG: configFile },
        windowsHide: true,
        timeout: 30_000,
      });
    }
  }
  return config;
}

async function waitForEndpointOffline(configFile, name, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await checkEndpointReady(configFile, name);
    if (!ready.online) return;
    await delay(100);
  }
}

async function stopOne(configFile, name) {
  const sf = stateFilePath(configFile, name);
  const state = await readState(sf);
  const pid = state?.pid;
  let stopped = false;
  if (isPidAlive(pid)) {
    if (process.platform === 'win32') {
      const taskkill = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      await execFileAsync(taskkill, ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 10_000,
      }).catch(() => {
        try {
          process.kill(pid);
        } catch {}
      });
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && isPidAlive(pid)) {
        await delay(150);
      }
      stopped = !isPidAlive(pid);
    } else {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {}
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && isPidAlive(pid)) {
        await delay(150);
      }
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
      stopped = !isPidAlive(pid);
    }
  }
  // 等待旧 stagehand-native-host 进程退出并清掉旧 endpoint.json，
  // 防止紧随其后的 startOne 在新实例上线前误命中即将退出的旧端口。
  await waitForEndpointOffline(configFile, name, 3000);
  const files = nativeFiles(configFile, name);
  await rm(files.endpoint, { force: true }).catch(() => {});
  await rm(sf, { force: true });
  return { name, pid: pid ?? null, stopped, wasRunning: Boolean(pid && (stopped || !isPidAlive(pid))), prevState: state };
}

async function startOne(configFile, root, name, flags, { prevStateHint = null } = {}) {
  if (!VALID_NAME.test(name)) {
    throw new Error(`无效的 Profile 名称（仅允许 1-40 位字母、数字、_ 或 -）：${name}`);
  }
  const profilesRoot = resolveProfilesRoot(configFile);
  const userDataDir = path.join(profilesRoot, name, 'user-data');
  const logFile = path.join(profilesRoot, `${name}.log`);
  const sf = stateFilePath(configFile, name);
  const origins = flags.origins
    ? flags.origins.split(',').map(s => s.trim()).filter(Boolean)
    : undefined;
  const remoteDebugPort = flags['remote-debug-port']
    ? Number.parseInt(flags['remote-debug-port'], 10)
    : undefined;
  if (flags['remote-debug-port'] && (!Number.isInteger(remoteDebugPort) || remoteDebugPort <= 0 || remoteDebugPort > 65535)) {
    throw new Error(`无效的 --remote-debug-port：${flags['remote-debug-port']}`);
  }

  const config = await ensureConfigAndRegisterNative(configFile, root, {
    name,
    displayName: flags['display-name'],
    userDataDir,
    origins,
  }, Boolean(flags.default), { skipRegister: Boolean(flags['skip-register']) });

  const prevState = (await readState(sf)) ?? prevStateHint;
  const currentReady = await checkEndpointReady(configFile, name);
  if (prevState?.pid && isPidAlive(prevState.pid) && currentReady.online) {
    return {
      ok: true,
      name,
      alreadyRunning: true,
      pid: prevState.pid,
      port: currentReady.port,
      online: true,
      userDataDir,
      remoteDebugPort: prevState.remoteDebugPort ?? null,
    };
  }
  if (prevState?.pid && isPidAlive(prevState.pid)) {
    await stopOne(configFile, name);
  }

  const chromeBin = flags.chrome?.trim() || config.chromeExecutable || resolveDefaultChrome();
  if (!chromeBin || !existsSync(chromeBin)) {
    throw new Error('未找到可用的 Chrome/Chromium 可执行文件，请通过 --chrome 指定。');
  }
  const updateExtDir = resolveUpdateExtensionDir(process.env);
  const extensionDir = path.resolve(
    flags['extension-dir']?.trim()
    || (existsSync(path.join(updateExtDir, 'manifest.json')) ? updateExtDir : path.join(root, 'stagehand-extension')),
  );
  if (!existsSync(path.join(extensionDir, 'manifest.json'))) {
    throw new Error(`未找到 Stagehand 扩展目录：${extensionDir}`);
  }

  await mkdir(userDataDir, { recursive: true });
  // 当使用自定义 --user-data-dir 时，Linux Chromium 会在 <user-data-dir>/NativeMessagingHosts/ 下查找清单
  if (process.platform !== 'win32') {
    const manifestName = `${nativeHostName}.json`;
    const sourceManifest = posixNativeMessagingDirs(process.platform, homedir())
      .map(dir => path.join(dir, manifestName))
      .find(candidate => existsSync(candidate));
    if (sourceManifest) {
      const profileNmhDir = path.join(userDataDir, 'NativeMessagingHosts');
      await mkdir(profileNmhDir, { recursive: true });
      const manifestData = await readState(sourceManifest);
      if (manifestData) {
        await writeState(path.join(profileNmhDir, manifestName), manifestData);
      }
    }
  }
  // 清理上次异常退出遗留的 Singleton 锁与陈旧 endpoint.json，确保新实例上线校验不命中旧端口
  for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    await rm(path.join(userDataDir, lockName), { force: true }).catch(() => {});
  }
  await rm(nativeFiles(configFile, name).endpoint, { force: true }).catch(() => {});

  // 扩展版本或 worker.js 变化时失效 Chromium 磁盘 MV3 Service Worker 缓存，防止继续运行旧扩展代码
  const swMeta = await invalidateStaleExtensionServiceWorker({
    userDataDir,
    extensionDir,
    prevState,
    force: Boolean(flags['force-reload-extension']),
  });

  const args = buildHeadlessChromeArgs({ extensionDir, userDataDir, remoteDebugPort });
  const env = {
    ...process.env,
    ...(process.platform !== 'win32' ? { TMPDIR: resolveSafeTmpDir() } : {}),
    AAP_STAGEHAND_HEADLESS_PROVIDER: name,
    AAP_BROWSER_TASK_CONFIG: configFile,
  };
  const logHandle = await open(logFile, 'a');
  let child;
  try {
    child = spawn(chromeBin, args, {
      detached: true,
      stdio: ['ignore', logHandle.fd, logHandle.fd],
      env,
      windowsHide: true,
    });
    child.unref();
  } finally {
    await logHandle.close();
  }

  const record = {
    name,
    pid: child.pid,
    chromeBin,
    extensionDir,
    ...(swMeta.extensionVersion ? { extensionVersion: swMeta.extensionVersion } : {}),
    ...(swMeta.extensionWorkerSha256 ? { extensionWorkerSha256: swMeta.extensionWorkerSha256 } : {}),
    userDataDir,
    logFile,
    remoteDebugPort: remoteDebugPort ?? null,
    startedAt: new Date().toISOString(),
  };
  await writeState(sf, record);

  const timeoutMs = Number.parseInt(flags['timeout-ms'] || '15000', 10) || 15000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(child.pid)) {
      const tail = await readFile(logFile, 'utf8').then(s => s.slice(-800), () => '');
      throw new Error(`无头 Chrome（${name}）提前退出，日志尾部：\n${tail}`);
    }
    const status = await checkEndpointReady(configFile, name);
    if (status.online) {
      return {
        ok: true,
        name,
        alreadyRunning: false,
        pid: child.pid,
        port: status.port,
        online: true,
        userDataDir,
        logFile,
        remoteDebugPort: remoteDebugPort ?? null,
        ...(swMeta.extensionVersion ? { extensionVersion: swMeta.extensionVersion } : {}),
        serviceWorkerInvalidated: swMeta.invalidated,
      };
    }
    await delay(300);
  }
  const tail = await readFile(logFile, 'utf8').then(s => s.slice(-800), () => '');
  throw new Error(`等待无头 Chrome（${name}）扩展配对上线超时（${timeoutMs}ms）。日志尾部：\n${tail}`);
}

async function listStatus(configFile) {
  const config = await readState(configFile);
  const providers = (config?.browserProviders ?? []).filter(item => item.headless === true);
  const rows = [];
  for (const item of providers) {
    const state = await readState(stateFilePath(configFile, item.name));
    const ready = await checkEndpointReady(configFile, item.name);
    rows.push({
      name: item.name,
      displayName: item.displayName || item.name,
      default: item.default === true,
      pid: state?.pid ?? null,
      pidAlive: isPidAlive(state?.pid),
      paired: ready.paired,
      online: ready.online,
      port: ready.port,
      remoteDebugPort: state?.remoteDebugPort ?? null,
      userDataDir: item.userDataDir || state?.userDataDir || null,
    });
  }
  return rows;
}

export function sanitizeCookieForImport(cookie) {
  if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string' || typeof cookie.domain !== 'string') {
    return null;
  }
  const param = {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: typeof cookie.path === 'string' && cookie.path ? cookie.path : '/',
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
  };
  if (typeof cookie.sameSite === 'string' && ['Strict', 'Lax', 'None'].includes(cookie.sameSite)) {
    param.sameSite = cookie.sameSite;
  }
  if (typeof cookie.expires === 'number' && Number.isFinite(cookie.expires) && cookie.expires > 0 && !cookie.session) {
    param.expires = cookie.expires;
  }
  if (typeof cookie.priority === 'string' && ['Low', 'Medium', 'High'].includes(cookie.priority)) {
    param.priority = cookie.priority;
  }
  if (typeof cookie.sourceScheme === 'string' && ['Unset', 'NonSecure', 'Secure'].includes(cookie.sourceScheme)) {
    param.sourceScheme = cookie.sourceScheme;
  }
  if (Number.isInteger(cookie.sourcePort) && cookie.sourcePort > 0) {
    param.sourcePort = cookie.sourcePort;
  }
  return param;
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function exportProfileCookies(configFile, provider, { timeoutMs = 15_000 } = {}) {
  const session = await connectStagehandNative({
    name: provider.name,
    profileDirectoryName: provider.profileDirectoryName,
    configFile,
    background: true,
  }, { signal: AbortSignal.timeout(timeoutMs) });
  try {
    // 必须走 tab 级 Network.getAllCookies（绑定当前 tab 所在 Profile 的 StoragePartition）。
    // 不能使用不带 browserContextId 的 Storage.getCookies：在桌面 Chrome 多 Profile 共进程模式下会误返回最后活跃/默认 Profile 的 Cookie，导致跨账号串流。
    const res = await session.page.sendCDP('Network.getAllCookies', {}).catch(error => {
      if (/Command unavailable/i.test(String(error?.message || ''))) {
        throw new Error(
          `Profile「${provider.name}」的 AAP Stagehand 扩展不支持按 Profile 隔离导出（缺少 Network.getAllCookies）。`
          + '请先执行 aap update --client all 并在该 Chrome Profile 重载扩展后重试。',
        );
      }
      throw error;
    });
    return Array.isArray(res?.cookies) ? res.cookies : [];
  } finally {
    await session.finish(false).catch(() => {});
  }
}

async function importProfileCookies(configFile, provider, rawCookies, { replace = false, timeoutMs = 20_000 } = {}) {
  const sanitized = rawCookies.map(sanitizeCookieForImport).filter(Boolean);
  if (sanitized.length === 0 && !replace) return { imported: 0, total: rawCookies.length, cleared: false };
  const session = await connectStagehandNative({
    name: provider.name,
    profileDirectoryName: provider.profileDirectoryName,
    configFile,
    background: true,
  }, { signal: AbortSignal.timeout(timeoutMs) });
  try {
    if (replace) {
      await session.page.sendCDP('Network.clearBrowserCookies', {});
    }
    const BATCH = 200;
    let imported = 0;
    for (let i = 0; i < sanitized.length; i += BATCH) {
      const batch = sanitized.slice(i, i + BATCH);
      try {
        await session.page.sendCDP('Network.setCookies', { cookies: batch });
        imported += batch.length;
      } catch {
        // 批量遇到个别异常 Cookie 或旧扩展未放行 Network.setCookies 时逐条降级 Network.setCookie
        for (const cookie of batch) {
          const ok = await session.page.sendCDP('Network.setCookie', cookie).then(() => true, () => false);
          if (ok) imported += 1;
        }
      }
    }
    return { imported, total: rawCookies.length, cleared: Boolean(replace) };
  } finally {
    await session.finish(false).catch(() => {});
  }
}

export async function restartProfileWithSessionCookies(name, {
  provider,
  isOnline,
  exportCookies,
  stop,
  start,
  importCookies,
}) {
  // 重启前尝试抓取内存中的纯会话级（无 expires）Cookie，重启后回灌，避免飞书等依赖 session cookie 的租户掉登
  let sessionCookies = [];
  if (provider && await isOnline().catch(() => false)) {
    const allCookies = await exportCookies().catch(() => []);
    sessionCookies = Array.isArray(allCookies) ? allCookies.filter(c => c?.session === true) : [];
  }
  await stop();
  const started = await start();
  let restoredSessionCookies = 0;
  if (sessionCookies.length > 0 && provider) {
    const res = await importCookies(sessionCookies).catch(() => null);
    restoredSessionCookies = res?.imported ?? 0;
  }
  return {
    ...started,
    name: started?.name ?? name,
    preservedSessionCookies: sessionCookies.length,
    restoredSessionCookies,
  };
}

async function restartOne(configFile, root, name, flags) {
  const config = await readState(configFile);
  const provider = (config?.browserProviders ?? []).find(item => item.name === name);
  let stoppedPrevState = null;
  return await restartProfileWithSessionCookies(name, {
    provider,
    isOnline: async () => (await checkEndpointReady(configFile, name)).online,
    exportCookies: () => exportProfileCookies(configFile, provider, { timeoutMs: 12_000 }),
    stop: async () => {
      const stopped = await stopOne(configFile, name);
      stoppedPrevState = stopped.prevState ?? null;
    },
    start: () => startOne(configFile, root, name, flags, { prevStateHint: stoppedPrevState }),
    importCookies: cookies => importProfileCookies(configFile, provider, cookies, { replace: false, timeoutMs: 15_000 }),
  });
}

async function main() {
  const root = resolveRoot();
  const configFile = resolveConfigFile();
  const { command, target, flags } = parseCliArgs(process.argv.slice(2));
  const jsonMode = Boolean(flags.json);

  if (command === 'start') {
    if (!target) throw new Error('用法：node headless-profile.mjs start <name> [--display-name "<名称>"] [--default] [--remote-debug-port <port>] [--json]');
    const result = await startOne(configFile, root, target, flags);
    if (jsonMode) console.log(JSON.stringify(result, null, 2));
    else console.log(`✅ 无头 Profile「${result.name}」已上线（PID=${result.pid}, 127.0.0.1:${result.port}${result.alreadyRunning ? ', 复用运行中实例' : ''}）\n   持久化目录：${result.userDataDir}`);
    return;
  }

  if (command === 'remove') {
    if (!target) throw new Error('用法：node headless-profile.mjs remove <name> [--json]');
    await stopOne(configFile, target);
    const config = await readState(configFile);
    if (config?.browserProviders) {
      config.browserProviders = config.browserProviders.filter(item => item.name !== target);
      await writeState(configFile, config);
    }
    const files = nativeFiles(configFile, target);
    await rm(files.pairing, { force: true }).catch(() => {});
    await rm(files.endpoint, { force: true }).catch(() => {});
    await rm(path.join(resolveProfilesRoot(configFile), target), { recursive: true, force: true }).catch(() => {});
    await rm(path.join(resolveProfilesRoot(configFile), `${target}.log`), { force: true }).catch(() => {});
    if (jsonMode) console.log(JSON.stringify({ ok: true, removed: target }, null, 2));
    else console.log(`🗑 已移除无头 Profile「${target}」`);
    return;
  }

  if (command === 'export-cookies') {
    const config = await readState(configFile);
    const providers = (config?.browserProviders ?? []).filter(item => item.enabled !== false && item.transport === 'stagehand-native');
    const selected = flags.all || target === '--all' || !target
      ? providers
      : providers.filter(item => item.name === target);
    if (selected.length === 0) throw new Error('未找到可导出的 stagehand-native Profile。');
    const exported = {};
    const summary = [];
    for (const item of selected) {
      const ready = await checkEndpointReady(configFile, item.name);
      if (!ready.online) {
        summary.push({ name: item.name, online: false, count: 0, skipped: true });
        continue;
      }
      const cookies = await exportProfileCookies(configFile, item);
      exported[item.name] = cookies;
      summary.push({ name: item.name, online: true, count: cookies.length, skipped: false });
    }
    const payload = { schemaVersion: 1, exportedAt: new Date().toISOString(), profiles: exported };
    const out = flags.out || '-';
    if (out === '-') {
      process.stdout.write(JSON.stringify(payload) + '\n');
    } else {
      const outPath = path.resolve(out);
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
      if (jsonMode) console.log(JSON.stringify({ ok: true, out: outPath, summary }, null, 2));
      else {
        console.log(`✅ Cookies 已导出至 ${outPath}（权限 0600，同步完成后请删除）：`);
        for (const row of summary) {
          console.log(`   - ${row.name}: ${row.skipped ? '离线跳过' : `${row.count} 条`}`);
        }
      }
    }
    return;
  }

  if (command === 'import-cookies') {
    const input = flags.in || target || '-';
    const rawText = input === '-' ? await readStdinText() : await readFile(path.resolve(input), 'utf8');
    const bundle = JSON.parse(rawText);
    if (!bundle || typeof bundle.profiles !== 'object' || !bundle.profiles) {
      throw new Error('无效的 Cookie 导出文件格式（缺少 profiles 对象）。');
    }
    const onlySet = flags.only ? new Set(flags.only.split(',').map(s => s.trim()).filter(Boolean)) : null;
    const config = await readState(configFile);
    const providers = (config?.browserProviders ?? []).filter(item => item.enabled !== false && item.transport === 'stagehand-native');
    const results = [];
    for (const [name, cookies] of Object.entries(bundle.profiles)) {
      if (onlySet && !onlySet.has(name)) continue;
      if (!Array.isArray(cookies)) continue;
      const provider = providers.find(item => item.name === name);
      if (!provider) {
        results.push({ name, ok: false, error: '目标机器未配置同名 Profile' });
        continue;
      }
      const res = await importProfileCookies(configFile, provider, cookies, { replace: Boolean(flags.replace) });
      results.push({ name, ok: true, ...res });
    }
    if (jsonMode) console.log(JSON.stringify({ ok: true, results }, null, 2));
    else {
      for (const r of results) {
        const suffix = r.cleared ? '（已先清空旧 Cookie）' : '';
        console.log(r.ok ? `✅ ${r.name}: 已导入 ${r.imported}/${r.total} 条 Cookie${suffix}` : `❌ ${r.name}: ${r.error}`);
      }
    }
    return;
  }

  if (command === 'stop') {
    const config = await readState(configFile);
    const names = flags.all || target === '--all'
      ? (config?.browserProviders ?? []).filter(item => item.headless === true).map(item => item.name)
      : target ? [target] : [];
    if (names.length === 0) throw new Error('用法：node headless-profile.mjs stop <name|--all> [--json]');
    const results = [];
    for (const name of names) results.push(await stopOne(configFile, name));
    if (jsonMode) console.log(JSON.stringify({ ok: true, results }, null, 2));
    else for (const r of results) console.log(`⏹ 已停止无头 Profile「${r.name}」（PID=${r.pid ?? '-'}）`);
    return;
  }

  if (command === 'restart') {
    const config = await readState(configFile);
    const names = flags.all || target === '--all'
      ? (config?.browserProviders ?? []).filter(item => item.headless === true).map(item => item.name)
      : target ? [target] : [];
    if (names.length === 0) throw new Error('用法：node headless-profile.mjs restart <name|--all> [--json]');
    const results = [];
    for (const name of names) {
      results.push(await restartOne(configFile, root, name, flags));
    }
    if (jsonMode) console.log(JSON.stringify({ ok: true, results }, null, 2));
    else for (const r of results) {
      const cookieNote = r.preservedSessionCookies > 0
        ? `，已回灌 ${r.restoredSessionCookies}/${r.preservedSessionCookies} 条会话 Cookie`
        : '';
      console.log(`🔄 已重启无头 Profile「${r.name}」（PID=${r.pid}, 127.0.0.1:${r.port}${cookieNote}）`);
    }
    return;
  }

  if (command === 'status' || command === 'list') {
    const rows = await listStatus(configFile);
    if (jsonMode) console.log(JSON.stringify({ configFile, headlessProfiles: rows }, null, 2));
    else if (rows.length === 0) console.log('尚未配置任何无头常驻 Profile。');
    else {
      for (const row of rows) {
        const stateText = row.online ? `在线 (127.0.0.1:${row.port}, PID=${row.pid})` : row.pidAlive ? `进程存活但未配对 (PID=${row.pid})` : '已停止';
        console.log(`${row.displayName}（${row.name}）${row.default ? ' [默认]' : ''}  ->  ${stateText}`);
      }
    }
    return;
  }

  throw new Error(`未知子命令：${command}。支持：start | stop | restart | status`);
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isDirectRun) {
  main().catch(error => {
    console.error(error?.message || String(error));
    process.exitCode = 1;
  });
}
