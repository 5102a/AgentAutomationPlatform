import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { describeNativeProviders, nativeFiles, readChromeProfileNames, readState, updateNativeConfig } from './stagehand-native-state.mjs';

const configFile = path.resolve(
  process.env.AAP_BROWSER_TASK_CONFIG || path.join(homedir(), '.local/share/aap/mcp/browser_task/local.json'),
);
const args = process.argv.slice(2);
const jsonMode = args.includes('--json');
const positional = args.filter(arg => arg !== '--json');
const command = positional[0] || 'list';

async function checkOnline(endpoint, token) {
  if (!endpoint?.port || !token) return false;
  return fetch(`http://127.0.0.1:${endpoint.port}/ready`, {
    headers: { authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(1500),
  }).then(r => r.ok).catch(() => false);
}

const config = await readState(configFile);
if (!config) throw new Error('Missing browser_task config: ' + configFile);
const providers = config.browserProviders ?? [];
const profileNames = await readChromeProfileNames();

if (command === 'list') {
  const rows = [];
  for (const item of await describeNativeProviders(configFile, providers)) {
    const files = nativeFiles(configFile, item.name);
    const binding = await readState(files.pairing);
    const endpoint = await readState(files.endpoint);
    const online = binding ? await checkOnline(endpoint, binding.token) : false;
    const displayName = item.displayName || profileNames[item.profileDirectoryName] || item.profileDirectoryName;
    rows.push({
      name: item.name,
      displayName,
      profile: item.detectedProfile || item.profileDirectoryName,
      enabled: item.enabled !== false,
      default: item.default === true,
      transport: item.transport || 'stagehand-native',
      paired: Boolean(binding),
      online,
      port: online ? endpoint.port : null,
      origins: ['*'],
    });
  }
  if (jsonMode) {
    console.log(JSON.stringify({ configFile, providers: rows }, null, 2));
  } else if (rows.length === 0) {
    console.log('未配置任何 browserProviders。');
  } else {
    for (const row of rows) {
      const state = row.online ? `已配对·在线 (127.0.0.1:${row.port})` : row.paired ? '已配对·离线' : '未配对';
      const def = row.default ? ' [默认]' : '';
      console.log(`${row.displayName}（${row.name} / ${row.profile}）${def}  ->  ${state}`);
    }
  }
} else if (command === 'unpair') {
  const target = positional[1];
  if (!target) throw new Error('用法：node mcp/browser_task/manage-stagehand-native.mjs unpair <providerName|--all>');
  const selected = target === '--all'
    ? providers
    : providers.filter(item => item.name === target);
  if (selected.length === 0) throw new Error('未找到 Provider：' + target);
  const removed = [];
  for (const item of selected) {
    const files = nativeFiles(configFile, item.name);
    const existed = Boolean(await readState(files.pairing));
    await rm(files.pairing, { force: true });
    await rm(files.endpoint, { force: true });
    removed.push({ name: item.name, profile: item.profileDirectoryName, wasPaired: existed });
  }
  if (jsonMode) {
    console.log(JSON.stringify({ removed }, null, 2));
  } else {
    for (const item of removed) {
      console.log(`已取消授权：${item.name}（${item.profile}）${item.wasPaired ? '' : ' [原本未配对]'}`);
    }
  }
} else if (command === 'reassign') {
  const [, name, newProfile] = positional;
  if (!name || !newProfile) {
    throw new Error('用法：node mcp/browser_task/manage-stagehand-native.mjs reassign <providerName> "<Profile N|Default>"');
  }
  if (!/^Profile \d+$|^Default$/.test(newProfile)) {
    throw new Error('无效的 Chrome Profile 目录名（示例：Default 或 Profile 18）：' + newProfile);
  }
  let previous;
  await updateNativeConfig(configFile, current => {
    const provider = current.browserProviders.find(item => item.name === name);
    if (!provider) throw new Error('未找到 Provider：' + name);
    if (provider.explicitOnly) throw new Error('实例绑定的 Provider 不能重分配到其他 Profile。');
    previous = provider.profileDirectoryName;
    provider.profileDirectoryName = newProfile;
    provider.transport = 'stagehand-native';
  });
  const files = nativeFiles(configFile, name);
  await rm(files.pairing, { force: true });
  await rm(files.endpoint, { force: true });
  const displayName = profileNames[newProfile] || newProfile;
  if (jsonMode) {
    console.log(JSON.stringify({ name, previous, profile: newProfile, displayName, clearedPairing: true }, null, 2));
  } else {
    console.log(`已将 ${name} 从 ${previous} 更换为 ${displayName}（${newProfile}），旧授权已清除，请在目标 Chrome Profile 点击扩展图标重新「允许」。`);
  }
} else {
  throw new Error('未知子命令：' + command + '。支持：list | unpair <name|--all> | reassign <name> "<Profile N>"');
}
