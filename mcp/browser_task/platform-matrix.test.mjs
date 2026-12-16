import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromeLocalStatePaths, posixNativeMessagingDirs } from './stagehand-native-state.mjs';

/**
 * 三端路径矩阵。
 *
 * macOS 无法在 Windows 上实机验证，但这些路径推导是纯函数，
 * 可以在这里把三端的期望值全部钉死。真正的实机验证仍缺，
 * 至少保证"代码路径在 macOS 分支上给出的是正确的绝对路径形态"，
 * 而不是把 Windows 的反斜杠或 Linux 的目录混进去。
 */

const MAC_HOME = '/Users/alice';
const LINUX_HOME = '/home/alice';

test('macOS 的 Native Messaging 目录用 Library/Application Support', () => {
  const dirs = posixNativeMessagingDirs('darwin', MAC_HOME);
  // 不锁数量：产品线会增加（CfT / Brave），锁死长度会让"新增正确目录"变成失败。
  // 要锁的是形状与必需的成员。
  assert.ok(dirs.length >= 2, JSON.stringify(dirs));
  assert.ok(dirs.every(d => d.startsWith(MAC_HOME + '/Library/Application Support/')), '必须是 Library/Application Support 下');
  assert.ok(dirs.some(d => d.includes('Google/Chrome/NativeMessagingHosts')));
  assert.ok(dirs.some(d => d.includes('Chromium/NativeMessagingHosts')));
  assert.ok(dirs.every(d => d.endsWith('/NativeMessagingHosts')), '目录名必须是 NativeMessagingHosts');
});

test('macOS 路径不含 Windows 分隔符或 Linux 配置目录', () => {
  for (const dir of posixNativeMessagingDirs('darwin', MAC_HOME)) {
    assert.ok(!dir.includes('\\'), `${dir} 混入了反斜杠`);
    assert.ok(!dir.includes('.config'), `${dir} 混入了 Linux 的 .config`);
    assert.ok(!dir.includes('AppData'), `${dir} 混入了 Windows 的 AppData`);
  }
});

test('macOS 的 Local State 路径正确', () => {
  const paths = chromeLocalStatePaths('darwin', MAC_HOME);
  assert.ok(paths.length >= 2, JSON.stringify(paths));
  assert.ok(paths.some(p => p === MAC_HOME + '/Library/Application Support/Google/Chrome/Local State'));
  assert.ok(paths.some(p => p === MAC_HOME + '/Library/Application Support/Chromium/Local State'));
  assert.ok(paths.every(p => p.endsWith('/Local State')), '每一条都必须指向 Local State 文件');
});

test('Linux 用 .config，且包含 chrome-for-testing', () => {
  const dirs = posixNativeMessagingDirs('linux', LINUX_HOME);
  assert.ok(dirs.some(d => d.endsWith('microsoft-edge/NativeMessagingHosts')));
  assert.ok(dirs.every(d => d.startsWith(LINUX_HOME + '/.config/')));
  assert.ok(dirs.some(d => d.includes('google-chrome') && !d.includes('for-testing')));
  assert.ok(dirs.some(d => d.includes('chromium') && !d.includes('chrome-for-testing')));
  assert.ok(dirs.some(d => d.includes('google-chrome-for-testing')));
});

test('Linux discovery and native setup honor the same explicitly supplied XDG directory', () => {
  const env = { XDG_CONFIG_HOME: '/tmp/isolated-config' };
  assert.equal(chromeLocalStatePaths('linux', LINUX_HOME, env)[0], '/tmp/isolated-config/google-chrome/Local State');
  assert.equal(posixNativeMessagingDirs('linux', LINUX_HOME, env)[0], '/tmp/isolated-config/google-chrome/NativeMessagingHosts');
});

test('Windows 的 Local State 用 win32 分隔并落在 LOCALAPPDATA', () => {
  const paths = chromeLocalStatePaths('win32', 'C:\\Users\\alice', { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' });
  assert.ok(paths.some(p => p.includes('Microsoft\\Edge\\User Data')));
  assert.equal(paths[0], 'C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data\\Local State');
});

test('Windows 缺少 LOCALAPPDATA 时回退到 home 推导，而不是返回空', () => {
  const paths = chromeLocalStatePaths('win32', 'C:\\Users\\alice', {});
  assert.ok(paths.some(p => p.includes('Microsoft\\Edge\\User Data')));
  assert.ok(paths[0].includes('AppData'), '应当回退到 AppData\\Local');
});

test('Windows 不返回 POSIX 的 NativeMessaging 目录（走注册表）', () => {
  assert.deepEqual(posixNativeMessagingDirs('win32', 'C:\\Users\\alice'), []);
});

test('未知平台返回空数组而不是抛错', () => {
  assert.deepEqual(posixNativeMessagingDirs('plan9', '/x'), []);
  assert.deepEqual(chromeLocalStatePaths('plan9', '/x', {}), []);
});

test('POSIX 启动器的 node 回退链覆盖 Homebrew 与系统路径', async () => {
  const source = await readFile(new URL('./stagehand-native-state.mjs', import.meta.url), 'utf8');
  // macOS 上 nvm/Homebrew 升级会让写死的 node 路径失效，必须有回退链
  for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']) {
    assert.ok(source.includes(candidate), `POSIX 启动器缺少回退路径 ${candidate}`);
  }
  assert.ok(/command -v node/.test(source), '还应当能通过 PATH 找到 node');
});
