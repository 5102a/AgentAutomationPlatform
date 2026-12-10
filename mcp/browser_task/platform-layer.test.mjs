import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildBaseEnv,
  resolveDefaultChrome,
  resolveSafeTmpDir,
  resolveSubprocessCommand,
} from './platform.mjs';

/**
 * 平台适配层的专项验证。
 *
 * 这些函数决定子进程怎么起、Chrome 从哪找、临时目录放哪——
 * 任何一处判断错，都会让整个浏览器能力在某个平台上直接不可用，
 * 而错误表现往往是"浏览器启动失败"之类的笼统信息。
 *
 * 这里用显式传入 platform 的纯函数形式验证三端，不依赖当前运行平台。
 */

const noExists = () => false;
const allExist = () => true;

// ---- 环境构造 ----

test('Windows 环境保留 PATHEXT、ComSpec 与 System32', () => {
  const env = buildBaseEnv({ PATH: 'C:\\tools' }, 'win32');
  assert.equal(env.PATHEXT, '.COM;.EXE;.BAT;.CMD');
  assert.ok(env.ComSpec.includes('cmd.exe'));
  // 键名沿用调用方给的大小写（Windows 环境变量不区分大小写，但不能凭空改名）
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path');
  assert.ok(env[pathKey].startsWith('C:\\Windows\\System32'), 'System32 必须前置，否则原生命令找不到');
});

test('macOS / Linux 不注入任何 Windows 专有变量', () => {
  for (const platform of ['darwin', 'linux']) {
    const env = buildBaseEnv({ PATH: '/usr/bin' }, platform);
    assert.ok(!('PATHEXT' in env), `${platform} 不应有 PATHEXT`);
    assert.ok(!('ComSpec' in env), `${platform} 不应有 ComSpec`);
    assert.equal(env.PATH, '/usr/bin', `${platform} 的 PATH 应保持原样`);
    assert.ok(!env.PATH.includes('System32'));
  }
});

test('模型密钥与代理变量在所有平台都被剥离', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const env = buildBaseEnv({
      ANTHROPIC_API_KEY: 'x', CLAUDE_TOKEN: 'y', OPENAI_API_KEY: 'z',
      HTTP_PROXY: 'p', HTTPS_PROXY: 'q', KEEP: 'ok',
    }, platform);
    for (const key of ['ANTHROPIC_API_KEY', 'CLAUDE_TOKEN', 'OPENAI_API_KEY', 'HTTP_PROXY', 'HTTPS_PROXY']) {
      assert.ok(!(key in env), `${platform} 应剥离 ${key}`);
    }
    assert.equal(env.KEEP, 'ok');
  }
});

// ---- 临时目录 ----

test('过长的 TMPDIR 在 POSIX 上被收到 /tmp', () => {
  // Chromium 的 SingletonSocket 路径有 108 字节硬上限，过长会 SIGABRT
  const long = '/' + 'x'.repeat(80);
  const env = resolveSafeTmpDir('darwin', { TMPDIR: long }, path => path === '/tmp');
  assert.equal(env, '/tmp');
});

test('短 TMPDIR 在 POSIX 上保持原样', () => {
  const env = resolveSafeTmpDir('linux', { TMPDIR: '/tmp' }, () => true);
  assert.equal(env, '/tmp');
});

test('Windows 用 TEMP 而不是 POSIX 路径', () => {
  const dir = resolveSafeTmpDir('win32', { TEMP: 'C:\\Temp' }, noExists);
  assert.equal(dir, 'C:\\Temp');
  assert.ok(!dir.includes('/tmp'));
});

// ---- Chrome 解析 ----

test('macOS 优先找 /Applications 下的 Chrome', () => {
  const hits = [];
  const chrome = resolveDefaultChrome('darwin', path => { hits.push(path); return path.includes('Google Chrome.app'); }, {}, '/Users/x', () => []);
  assert.ok(chrome.includes('Google Chrome.app/Contents/MacOS/Google Chrome'), chrome);
  assert.ok(hits.every(h => h.startsWith('/Applications/')), 'macOS 只应在 /Applications 下探测');
});

test('macOS 找不到 Chrome 时回退到 Canary / Chromium / Edge', () => {
  for (const marker of ['Canary', 'Chromium', 'Microsoft Edge']) {
    const chrome = resolveDefaultChrome('darwin', path => path.includes(marker), {}, '/Users/x', () => []);
    assert.ok(chrome.includes(marker), `应能回退到 ${marker}，实际 ${chrome}`);
  }
});

test('Linux 探测 /usr/bin 与 snap', () => {
  const seen = [];
  resolveDefaultChrome('linux', path => { seen.push(path); return false; }, {}, '/home/x', () => []);
  assert.ok(seen.some(p => p === '/usr/bin/google-chrome'));
  assert.ok(seen.some(p => p === '/usr/bin/chromium'));
  assert.ok(seen.some(p => p.includes('/snap/bin/')), '应包含 snap 路径');
});

test('Windows 探测 Program Files，且路径用反斜杠', () => {
  const seen = [];
  const chrome = resolveDefaultChrome('win32', path => { seen.push(path); return path.includes('Program Files'); }, {}, 'C:\\Users\\x', () => []);
  assert.ok(chrome.includes('\\'), `Windows 路径应含反斜杠，实际 ${chrome}`);
  assert.ok(chrome.toLowerCase().endsWith('chrome.exe'), chrome);
});

test('三端都不会返回另一平台的路径', () => {
  const mac = resolveDefaultChrome('darwin', allExist, {}, '/Users/x', () => []);
  const linux = resolveDefaultChrome('linux', allExist, {}, '/home/x', () => []);
  const win = resolveDefaultChrome('win32', allExist, {}, 'C:\\Users\\x', () => []);
  assert.ok(!mac.includes('\\'), 'macOS 结果不应含反斜杠');
  assert.ok(!linux.includes('\\'), 'Linux 结果不应含反斜杠');
  assert.ok(win.includes('\\') || win.includes('/'), 'Windows 结果应是合法路径');
  assert.notEqual(mac, linux);
});

// ---- 子进程命令 ----

test('Windows 上原生命令经 pythonw + stdio 桥转发，不用 shell 字符串', () => {
  const cmd = resolveSubprocessCommand('taskkill', ['/PID', '1'], {
    platform: 'win32',
    pythonw: 'C:\\Python\\pythonw.exe',
    bridge: 'C:\\aap\\stdio.pyw',
  });
  assert.equal(cmd.command, 'C:\\Python\\pythonw.exe', '必须经 pythonw 起，避免弹控制台');
  assert.ok(Array.isArray(cmd.args), '参数必须是列表而不是拼接的字符串');
  assert.deepEqual(cmd.args.slice(0, 3), ['C:\\aap\\stdio.pyw', 'taskkill', '/PID']);
  // 硬约束：不得用 shell 字符串拼接
  assert.ok(!cmd.args.join(' ').includes('&&'));
});

test('Windows 缺少 pythonw 或 bridge 时明确报错，而不是静默回退', () => {
  assert.throws(
    () => resolveSubprocessCommand('taskkill', [], { platform: 'win32', env: {} }),
    /pythonw/,
    '缺 pythonw 应当直接报错，避免弹出控制台窗口',
  );
  assert.throws(
    () => resolveSubprocessCommand('taskkill', [], { platform: 'win32', pythonw: 'C:\\pw.exe' }),
    /bridge|stdio/i,
  );
});

test('POSIX 上命令保持可执行名与参数列表，不经过任何包装', () => {
  const cmd = resolveSubprocessCommand('sh', ['-n', '/tmp/x.sh'], { platform: 'linux' });
  assert.equal(cmd.command, 'sh');
  assert.deepEqual(cmd.args, ['-n', '/tmp/x.sh']);
  const mac = resolveSubprocessCommand('open', ['-a', 'Google Chrome'], { platform: 'darwin' });
  assert.equal(mac.command, 'open');
  assert.deepEqual(mac.args, ['-a', 'Google Chrome']);
});
