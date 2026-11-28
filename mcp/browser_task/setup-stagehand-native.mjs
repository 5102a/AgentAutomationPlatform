import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { access, chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  extensionIdFromManifestKey,
  nativeHostName,
  posixNativeMessagingDirs,
  readState,
  renderPosixNativeLauncher,
  writeState,
} from './stagehand-native-state.mjs';

if (!['win32', 'darwin', 'linux'].includes(process.platform)) {
  throw new Error('Unsupported platform for AAP Stagehand native host: ' + process.platform);
}
const root = process.argv[1]
  ? path.dirname(path.resolve(process.argv[1]))
  : path.dirname(fileURLToPath(import.meta.url));
const configFile = path.resolve(process.env.AAP_BROWSER_TASK_CONFIG || path.join(homedir(), '.local/share/aap/mcp/browser_task/local.json'));
const config = await readState(configFile);
const requested = process.argv.slice(2).filter(Boolean);
const enabledProviders = (config?.browserProviders ?? []).filter(item => item.enabled !== false);
const selectedProviders = requested.length === 0 || requested.includes('--all')
  ? enabledProviders
  : requested.map(name => {
      const match = enabledProviders.find(item => item.name === name);
      if (!match) throw new Error('Specify enabled local browser provider(s) in local.json (or pass --all): ' + name);
      return match;
    });
if (selectedProviders.length === 0) throw new Error('Specify an enabled local browser provider in local.json.');
if (process.platform === 'win32' && !config.pythonw) {
  throw new Error('Windows requires pythonw in browser_task local.json.');
}
for (const item of selectedProviders) item.transport = 'stagehand-native';
const nativeProviders = enabledProviders.filter(item => item.transport === 'stagehand-native');
const hostProviderArg = nativeProviders.length > 1 || requested.includes('--all') ? '*' : selectedProviders[0].name;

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
  const registry = 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\' + nativeHostName;
  const reg = path.join(windows, 'System32/reg.exe');
  const current = await hidden(reg, ['query', registry, '/ve']).catch(error => {
    if (error.code !== 1) throw error;
    return null;
  });
  if (current && !current.stdout.toLowerCase().includes(hostManifest.toLowerCase())) {
    throw new Error('The Chrome Native Messaging name is registered to another host.');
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
  await hidden(reg, ['add', registry, '/ve', '/t', 'REG_SZ', '/d', hostManifest, '/f']);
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

await writeState(configFile, config);
console.log('Registered AAP Stagehand for: ' + selectedProviders.map(item => `${item.name} (${item.profileDirectoryName})`).join(', '));
console.log('Host mode: ' + (hostProviderArg === '*' ? 'multi-profile (*)' : hostProviderArg));
console.log('Extension ID: ' + id);
console.log('Extension directory: ' + path.join(root, 'stagehand-extension'));
