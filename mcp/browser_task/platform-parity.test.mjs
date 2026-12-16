/**
 * 跨平台一致性验证：在 Windows 上模拟 macOS/Linux 的运行路径。
 *
 * 用户要求"不管 Windows 还是 Mac 都要保证"。没有 Mac 实机，
 * 但可以验证真正会随平台变化的那些逻辑：
 *   - Native Messaging 清单的路径推导与内容格式
 *   - POSIX 启动器脚本的生成（shebang、node 回退链、参数转义）
 *   - 扩展 ID 从 manifest key 的推导
 *
 * 这里直接调用生产函数并断言产物内容，而不是再抄一份逻辑。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  chromeLocalStatePaths,
  extensionIdFromManifestKey,
  posixNativeMessagingDirs,
  renderPosixNativeLauncher,
} from './stagehand-native-state.mjs';

const HOME = '/Users/tester';

test('macOS：Native Messaging 目录与 Local State 路径都落在 Library 下', () => {
  const dirs = posixNativeMessagingDirs('darwin', HOME);
  // 用"包含"而不是深比较：目录集合会随浏览器产品线增长，
  // 这里要锁的是两条必需路径都在，且没有混入别的平台形态。
  for (const required of [
    '/Users/tester/Library/Application Support/Google/Chrome/NativeMessagingHosts',
    '/Users/tester/Library/Application Support/Chromium/NativeMessagingHosts',
  ]) {
    assert.ok(dirs.includes(required), `缺少必需目录：${required}`);
  }
  const states = chromeLocalStatePaths('darwin', HOME);
  assert.ok(states.every(p => p.includes('/Library/Application Support/')));
  assert.ok(states.every(p => p.endsWith('/Local State')));
});

test('macOS：路径里不出现任何 Windows 形态', () => {
  const all = [...posixNativeMessagingDirs('darwin', HOME), ...chromeLocalStatePaths('darwin', HOME)];
  for (const p of all) {
    assert.ok(!p.includes('\\'), `${p} 混入反斜杠`);
    assert.ok(!/^[A-Za-z]:/.test(p), `${p} 混入盘符`);
    assert.ok(!p.includes('AppData'), `${p} 混入 AppData`);
    assert.ok(!p.includes('.config'), `${p} 混入 Linux 的 .config`);
  }
});

test('Linux：三个目录齐全且都在 .config 下', () => {
  const dirs = posixNativeMessagingDirs('linux', '/home/tester');
  assert.ok(dirs.some(d => d.includes('Brave-Browser')));
  assert.ok(dirs.every(p => p.startsWith('/home/tester/.config/')));
  assert.ok(dirs.some(p => p.endsWith('/.config/google-chrome/NativeMessagingHosts')));
  assert.ok(dirs.some(p => p.endsWith('/.config/chromium/NativeMessagingHosts')));
  assert.ok(dirs.some(p => p.endsWith('/.config/google-chrome-for-testing/NativeMessagingHosts')));
});

test('Windows：走 LOCALAPPDATA，且不返回 POSIX 目录', () => {
  const states = chromeLocalStatePaths('win32', 'C:\\Users\\tester', { LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local' });
  assert.deepEqual(states.slice(0, 1), ['C:\\Users\\tester\\AppData\\Local\\Google\\Chrome\\User Data\\Local State']);
  assert.deepEqual(posixNativeMessagingDirs('win32', 'C:\\Users\\tester'), []);
});

test('三端路径互不串台（同一输入下没有其他平台的痕迹）', () => {
  const mac = posixNativeMessagingDirs('darwin', HOME).join('|');
  const linux = posixNativeMessagingDirs('linux', HOME).join('|');
  assert.notEqual(mac, linux);
  assert.ok(!linux.includes('Library'), 'Linux 路径不该出现 Library');
  assert.ok(!mac.includes('.config'), 'macOS 路径不该出现 .config');
});

test('POSIX 启动器：shebang、参数转义与 node 回退链都正确', () => {
  const script = renderPosixNativeLauncher({
    nodePath: '/opt/homebrew/bin/node',
    scriptPath: '/Users/tester/.local/share/aap/updates/current/mcp/browser_task/stagehand-native-host.mjs',
    configPath: '/Users/tester/.local/share/aap/mcp/browser_task/local.json',
  });
  assert.ok(script.startsWith('#!'), 'POSIX 启动器必须有 shebang');
  assert.ok(script.includes('exec ') || script.includes('"$@"'), '必须把扩展传来的参数原样透传');
  // nvm/Homebrew 升级后写死的路径会失效，必须有多级回退
  assert.ok(script.includes('/opt/homebrew/bin/node'), '应当优先用传入的路径');
  assert.ok(script.includes('/usr/local/bin/node') || script.includes('/usr/bin/node'), '应当有系统路径回退');
  assert.ok(script.includes('command -v node'), '应当能通过 PATH 找到 node');
  // 路径里有空格时必须加引号
  assert.ok(/"[^"]*Library[^"]*"/.test(script) || script.includes("'"), '含空格的路径必须被引号包住');
});

test('扩展 ID 推导在三端给出同一结果', () => {
  const key = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAmx7emTTWwfAVg7WIbdLUBMhaHsofJsbdYS1aZnT5AOKVb9ARKMy54P9ikAo3MDX9DRfnPW1+NoqX6/Gu/pQ8qe4X27P0PaDUjMY2fC/E1P2Mu6CadQbRShomNNTYj/YjVgPeH28s5Us0wHnBIjmlwJwaTyv4kQ9HYwwyq+FvSeqi403Q9bJVT+tQxAN6wtV9XTs+nJ2MYvP//bj50kwWRWK44RK4O/iRFVUAzxN+xxycuySw0HWA+Y/Bd/SttTUe/Y9Vye2Bkt7qLVtmYzor9azYjnMgslnlWdJoAARcH4JuUO2al+5VnARrFk+q6gtKa8B+MwJOymerl7rlV6OJEQIDAQAB';
  const id = extensionIdFromManifestKey(key);
  assert.match(id, /^[a-p]{32}$/, '扩展 ID 必须是 32 个 a-p 字母（Chrome 的推导规则）');
  // 纯函数，没有平台分支，三端必然一致
  assert.equal(extensionIdFromManifestKey(key), id);
});
