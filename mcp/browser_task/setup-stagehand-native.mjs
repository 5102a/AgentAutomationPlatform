import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { nativeHostName, readState, writeState } from './stagehand-native-state.mjs';

if (process.platform !== 'win32') throw new Error('This native host installer supports Windows.');
const root = path.dirname(fileURLToPath(import.meta.url));
const configFile = path.resolve(process.env.AAP_BROWSER_TASK_CONFIG || path.join(homedir(), '.local/share/aap/mcp/browser_task/local.json'));
const config = await readState(configFile);
const provider = config?.browserProviders?.find(item => item.name === process.argv[2] && item.enabled !== false);
if (!provider || !config.pythonw) throw new Error('Specify an enabled local browser provider and configure pythonw.');
const windows = process.env.SystemRoot || 'C:/Windows';
const bridge = path.join(root, '..', 'stdio.pyw');
const run = promisify(execFile);
const hidden = (program, args) => run(config.pythonw, [bridge, program, ...args], { windowsHide: true });
const folder = path.join(path.dirname(configFile), 'stagehand-native-host');
await mkdir(folder, { recursive: true });
const source = path.join(root, 'stagehand-native-launcher.cs');
const revision = createHash('sha256').update(await readFile(source)).digest('hex').slice(0, 12);
const exe = path.join(folder, 'launcher-' + revision + '.exe');
const hostManifest = path.join(folder, 'native-host.json');
const registry = 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\' + nativeHostName;
const reg = path.join(windows, 'System32/reg.exe');
const launcherFile = path.join(folder, 'launcher.txt');
const registered = await readFile(launcherFile, 'utf8').catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
if (registered) {
  const [, , savedConfig, savedProvider] = registered.split(/\r?\n/);
  if (savedConfig !== configFile || savedProvider !== provider.name) throw new Error('This Windows host already points to another browser provider.');
}
const current = await hidden(reg, ['query', registry, '/ve']).catch(error => {
  if (error.code !== 1) throw error;
  return null;
});
if (current && !current.stdout.toLowerCase().includes(hostManifest.toLowerCase())) {
  throw new Error('The Chrome Native Messaging name is registered to another host.');
}
const manifest = JSON.parse(await readFile(path.join(root, 'stagehand-extension/manifest.json'), 'utf8'));
const id = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)
  .replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
const built = await access(exe).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});
if (!built) await hidden(path.join(windows, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'), [
  '/nologo', '/target:winexe', '/optimize+', '/out:' + exe, source,
]);
await writeFile(launcherFile, [process.execPath, path.join(root, 'stagehand-native-host.mjs'), configFile, provider.name].join('\n') + '\n');
await writeState(hostManifest, { name: nativeHostName, description: 'AAP Stagehand', path: exe, type: 'stdio', allowed_origins: ['chrome-extension://' + id + '/'] });
await hidden(reg, ['add', registry, '/ve', '/t', 'REG_SZ', '/d', hostManifest, '/f']);
provider.transport = 'stagehand-native';
await writeState(configFile, config);
console.log('Registered AAP Stagehand for ' + provider.name + ' (' + provider.profileDirectoryName + ').');
console.log('Extension ID: ' + id);
