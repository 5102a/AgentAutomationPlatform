import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { access, chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolveBrowserConfigPath } from '../shared/aap-paths.mjs';
import { resolveDefaultPythonw } from './platform.mjs';
import {
  extensionIdFromManifestKey,
  nativeHostName,
  posixNativeMessagingDirs,
  readState,
  renderPosixNativeLauncher,
  updateNativeConfig,
  writeState,
} from './stagehand-native-state.mjs';

if (!['win32', 'darwin', 'linux'].includes(process.platform)) {
  throw new Error('Unsupported platform for AAP Stagehand native host: ' + process.platform);
}
const root = process.argv[1]
  ? path.dirname(path.resolve(process.argv[1]))
  : path.dirname(fileURLToPath(import.meta.url));
const configFile = path.resolve(resolveBrowserConfigPath(process.env));
const rawArgs = process.argv.slice(2).filter(Boolean);
let initMode = false;
let initProfileName = 'default';
const requested = [];
for (let i = 0; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i];
  if (arg === '--init') {
    initMode = true;
  } else if (arg === '--profile' && rawArgs[i + 1]) {
    initProfileName = rawArgs[++i];
    initMode = true;
  } else if (arg.startsWith('--profile=')) {
    initProfileName = arg.slice('--profile='.length);
    initMode = true;
  } else if (arg === '--origin' || arg.startsWith('--origin=')) {
    // Older setup scripts still pass this retired option.
    if (arg === '--origin' && rawArgs[i + 1]) i++;
  } else {
    requested.push(arg);
  }
}

let config = await readState(configFile);
if (!config || typeof config !== 'object') {
  if (!initMode) {
    throw new Error(`browser_task local.json not found at ${configFile}. Run with --init to create a default profile configuration.`);
  }
  config = { browserProviders: [] };
}
if (!Array.isArray(config.browserProviders)) {
  config.browserProviders = [];
}
if (initMode) {
  const existingProvider = config.browserProviders.find(item => item?.name === initProfileName);
  if (!existingProvider) {
    config.browserProviders.push({
      name: initProfileName,
      enabled: true,
      default: config.browserProviders.length === 0,
      transport: 'stagehand-native',
    });
  } else {
    existingProvider.enabled = true;
    existingProvider.transport = 'stagehand-native';
  }
  if (requested.length === 0) requested.push('--all');
}

const enabledProviders = config.browserProviders.filter(item => item.enabled !== false);
const selectedProviders = requested.length === 0 || requested.includes('--all')
  ? enabledProviders
  : requested.map(name => {
      const match = enabledProviders.find(item => item.name === name);
      if (!match) throw new Error('Specify enabled local browser provider(s) in local.json (or pass --init / --all): ' + name);
      return match;
    });
const resolvedPythonw = process.platform === 'win32'
  ? (config.pythonw || resolveDefaultPythonw(process.env))
  : null;
if (process.platform === 'win32' && !resolvedPythonw) {
  throw new Error('Windows requires pythonw.exe (install Python 3, set AAP_PYTHONW, or configure pythonw in browser_task/local.json).');
}
if (resolvedPythonw && !config.pythonw) {
  config.pythonw = resolvedPythonw;
}
for (const item of selectedProviders) item.transport = 'stagehand-native';
const nativeProviders = enabledProviders.filter(item => item.transport === 'stagehand-native');
const hostProviderArg = nativeProviders.length > 1 || !requested.length || requested.includes('--all') ? '*' : selectedProviders[0].name;

await mkdir(path.dirname(configFile), { recursive: true });

const folder = path.join(path.dirname(configFile), 'stagehand-native-host');
await mkdir(folder, { recursive: true });
const launcherFile = path.join(folder, 'launcher.txt');
const registered = await readFile(launcherFile, 'utf8').catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
if (registered) {
  const [, , savedConfig] = registered.split(/\r?\n/);
  if (savedConfig !== configFile) {
    throw new Error('This native host already points to another browser_task config.');
  }
}

const manifest = JSON.parse(await readFile(path.join(root, 'stagehand-extension/manifest.json'), 'utf8'));
const id = extensionIdFromManifestKey(manifest.key);
const hostScript = path.join(root, 'stagehand-native-host.mjs');
const allowedOrigins = ['chrome-extension://' + id + '/'];

if (process.platform === 'win32') {
  const windows = process.env.SystemRoot || 'C:/Windows';
  const bridge = path.join(root, '..', 'stdio.pyw');
  const run = promisify(execFile);
  const hidden = (program, args) => run(config.pythonw, [bridge, program, ...args], { windowsHide: true });
  const source = path.join(root, 'stagehand-native-launcher.cs');
  const revision = createHash('sha256').update(await readFile(source)).digest('hex').slice(0, 12);
  const exe = path.join(folder, 'launcher-' + revision + '.exe');
  const hostManifest = path.join(folder, 'native-host.json');
  const registries = ['Google\\Chrome', 'Microsoft\\Edge', 'Chromium'].map(
    product => 'HKCU\\Software\\' + product + '\\NativeMessagingHosts\\' + nativeHostName,
  );
  const reg = path.join(windows, 'System32/reg.exe');
  for (const registry of registries) {
    const current = await hidden(reg, ['query', registry, '/ve']).catch(error => {
      if (error.code !== 1) throw error;
      return null;
    });
    if (current && !current.stdout.toLowerCase().includes(hostManifest.toLowerCase())) {
      throw new Error('The Native Messaging name is registered to another host.');
    }
  }
  const built = await access(exe).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (!built) await hidden(path.join(windows, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'), [
    '/nologo', '/target:winexe', '/optimize+', '/out:' + exe, source,
  ]);
  await writeFile(launcherFile, [process.execPath, hostScript, configFile, hostProviderArg].join('\n') + '\n');
  await writeState(hostManifest, { name: nativeHostName, description: 'AAP Stagehand', path: exe, type: 'stdio', allowed_origins: allowedOrigins });
  for (const registry of registries) await hidden(reg, ['add', registry, '/ve', '/t', 'REG_SZ', '/d', hostManifest, '/f']);
} else {
  const launcher = path.join(folder, 'launcher.sh');
  const targetDirs = posixNativeMessagingDirs(process.platform, homedir());
  const dirsToWrite = [];
  for (let i = 0; i < targetDirs.length; i += 1) {
    const dir = targetDirs[i];
    const browserRoot = path.dirname(dir);
    const exists = await stat(browserRoot).then(info => info.isDirectory(), () => false);
    if (i === 0 || exists) dirsToWrite.push(dir);
  }
  for (const dir of dirsToWrite) {
    const manifestPath = path.join(dir, nativeHostName + '.json');
    const existing = await readState(manifestPath);
    if (existing && existing.path !== launcher) {
      throw new Error('The Chrome Native Messaging name is registered to another host: ' + manifestPath);
    }
  }
  await writeFile(launcherFile, [process.execPath, hostScript, configFile, hostProviderArg].join('\n') + '\n');
  await writeFile(launcher, renderPosixNativeLauncher(process.execPath, hostScript, configFile, hostProviderArg), { mode: 0o755 });
  await chmod(launcher, 0o755);
  for (const dir of dirsToWrite) {
    await mkdir(dir, { recursive: true });
    await writeState(path.join(dir, nativeHostName + '.json'), {
      name: nativeHostName,
      description: 'AAP Stagehand',
      path: launcher,
      type: 'stdio',
      allowed_origins: allowedOrigins,
    });
  }
}

// Extension workers may enroll as soon as their host manifest is visible.
await updateNativeConfig(configFile, current => {
  if (resolvedPythonw) current.pythonw ??= resolvedPythonw;
  for (const selected of selectedProviders) {
    const item = current.browserProviders.find(p => p.name === selected.name);
    if (item) {
      item.transport = 'stagehand-native';
      if (initMode && item.name === initProfileName) item.enabled = true;
    } else if (initMode && selected.name === initProfileName) {
      current.browserProviders.push(selected);
    }
  }
});
console.log('Registered AAP Stagehand for: ' + selectedProviders.map(item => `${item.name}${item.profileDirectoryName ? ` (${item.profileDirectoryName})` : ''}`).join(', '));
console.log('Host mode: ' + (hostProviderArg === '*' ? 'multi-profile (*)' : hostProviderArg));
console.log('Config file: ' + configFile);
console.log('Extension ID: ' + id);
console.log('Extension directory: ' + path.join(root, 'stagehand-extension'));
