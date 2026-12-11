import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  chromeLocalStatePaths,
  posixNativeMessagingDirs,
  renderPosixNativeLauncher,
} from './stagehand-native-state.mjs';
import { resolveDefaultChrome } from './platform.mjs';

/**
 * macOS 与 Linux 的功能对等性。
 *
 * 这台开发机是 Windows，macOS 分支只能靠纯函数验证。过去的缺口很具体：
 * Linux 会去 Playwright 桶里捞 Chromium，macOS 不会，于是在"没装正式
 * Chrome、但跑过 Playwright"的 Mac 上，浏览器能力直接不可用。
 *
 * 这些测试锁住三件事：
 *   1. Playwright 桶里的 Chromium 在 macOS 上也能被找到；
 *   2. Chrome for Testing 的原生宿主目录被注册（否则扩展连不上宿主）；
 *   3. 启动器脚本能在 nvm / Homebrew / asdf 环境下找到 node。
 */

const HOME = '/Users/tester';

// ---- 原生宿主目录 ----

test('macOS 注册 Chrome for Testing 的原生宿主目录', () => {
  const dirs = posixNativeMessagingDirs('darwin', HOME);
  assert.ok(
    dirs.some(d => d.includes('Chrome for Testing/NativeMessagingHosts')),
    '漏掉 CfT 目录会让用 Playwright 浏览器的机器注册不上原生宿主：' + JSON.stringify(dirs),
  );
  // 正式 Chrome 与 Chromium 仍然要在列表里，不能因为加新目录把旧的挤掉
  assert.ok(dirs.some(d => d.endsWith('Google/Chrome/NativeMessagingHosts')));
  assert.ok(dirs.some(d => d.endsWith('Chromium/NativeMessagingHosts')));
});

test('macOS 原生宿主目录全部是 POSIX 路径且位于 ~/Library 下', () => {
  for (const dir of posixNativeMessagingDirs('darwin', HOME)) {
    assert.ok(dir.startsWith('/Users/tester/Library/'), dir);
    assert.ok(!dir.includes('\\'), `macOS 路径不应含反斜杠：${dir}`);
  }
});

test('Linux 原生宿主目录不混入 macOS 路径', () => {
  for (const dir of posixNativeMessagingDirs('linux', '/home/tester')) {
    assert.ok(dir.startsWith('/home/tester/.config/'), dir);
    assert.ok(!dir.includes('Library/Application Support'), `Linux 不应出现 macOS 目录：${dir}`);
  }
});

test('Windows 没有 POSIX 原生宿主目录（走注册表）', () => {
  assert.deepEqual(posixNativeMessagingDirs('win32', 'C:\\Users\\tester'), []);
});

// ---- Chrome Local State（用于读取真实配置文件名称）----

test('macOS 能读到 Chrome for Testing 的 Local State', () => {
  const paths = chromeLocalStatePaths('darwin', HOME, {});
  assert.ok(
    paths.some(p => p.includes('Chrome for Testing/Local State')),
    'CfT 的配置文件名称读不到，面板上会显示成 "Default" 而不是用户设的名字',
  );
  for (const p of paths) assert.ok(p.endsWith('/Local State'), p);
});

test('macOS 不用 Windows 的 LOCALAPPDATA 推路径', () => {
  const paths = chromeLocalStatePaths('darwin', HOME, { LOCALAPPDATA: 'C:\\Fake' });
  assert.ok(paths.every(p => p.startsWith(`${HOME}/Library/`)), JSON.stringify(paths));
});

test('Windows Local State 走 LOCALAPPDATA，缺省时回退到 home', () => {
  const withEnvKey = chromeLocalStatePaths('win32', 'C:\\Users\\t', { LOCALAPPDATA: 'D:\\LAD' });
  assert.ok(withEnvKey[0].startsWith('D:\\LAD'), withEnvKey[0]);
  const withoutEnvKey = chromeLocalStatePaths('win32', 'C:\\Users\\t', {});
  assert.ok(withoutEnvKey[0].startsWith('C:\\Users\\t\\AppData\\Local'), withoutEnvKey[0]);
  assert.ok(withoutEnvKey[0].includes('\\'), 'Windows 路径必须是反斜杠');
});

// ---- 启动器脚本：node 位置回退 ----

test('macOS 启动器覆盖 Apple Silicon 与 Intel 两套 Homebrew 前缀', () => {
  const script = renderPosixNativeLauncher('/Users/t/nvm/v20/bin/node', '/x/host.mjs', '/x/cfg.json', 'default');
  assert.ok(script.startsWith('#!/bin/sh'), '必须是 sh 脚本');
  // Apple Silicon 是 /opt/homebrew，Intel 是 /usr/local —— 少了任一个，
  // 对应架构上 Homebrew 装的 node 都找不到。
  assert.ok(script.includes('/opt/homebrew/bin/node'), '缺 Apple Silicon 的 Homebrew 路径');
  assert.ok(script.includes('/usr/local/bin/node'), '缺 Intel 的 Homebrew 路径');
  assert.ok(script.includes('/usr/bin/node'), '缺系统路径');
  assert.ok(script.includes('command -v node'), '缺 PATH 兜底');
});

test('启动器把写死的 node 路径降级为首选而不是唯一', () => {
  const script = renderPosixNativeLauncher('/gone/nvm/old/bin/node', '/x/host.mjs', '/x/cfg.json', 'p');
  // 旧路径只是第一个候选，前面有存在性检查；不能写成直接 exec 死路径
  const lines = script.split('\n');
  const execLine = lines.find(l => l.startsWith('exec '));
  assert.ok(execLine.includes('"$NODE"'), 'exec 必须用探测出来的 $NODE，不能写死路径');
  const guard = lines.find(l => l.includes('/gone/nvm/old/bin/node'));
  assert.ok(/\[ -x .* \] && NODE=/.test(guard), '写死路径必须有 -x 存在性检查：' + guard);
  // 后续回退路径必须加 [ -z "$NODE" ] 守卫，防止 /usr/bin/node 反向覆盖已命中的首选新版 node（fnm/nvm）
  const sysFallback = lines.find(l => l.includes('/usr/bin/node'));
  assert.ok(/\[ -z "\$NODE" \] && \[ -x '\/usr\/bin\/node' \] && NODE=/.test(sysFallback), '系统回退路径不得覆盖首选 node：' + sysFallback);
});

test('启动器对含空格与引号的路径做转义', () => {
  const script = renderPosixNativeLauncher('/Users/a b/bin/node', "/x/it's/host.mjs", '/x/c.json', 'p');
  assert.ok(script.includes("'/Users/a b/bin/node'"), '空格路径必须被引号包住');
  assert.ok(script.includes(`'/x/it'\\''s/host.mjs'`), '单引号必须正确转义');
});

test('启动器找不到 node 时明确报错退出，而不是静默成功', () => {
  const script = renderPosixNativeLauncher('/n', '/h', '/c', 'p');
  assert.ok(/node not found/.test(script), '必须给出可见错误');
  assert.ok(/exit 1/.test(script), '必须以非零码退出，否则 Chrome 会误以为宿主已启动');
});

// ---- Chrome 探测：Playwright 桶 ----

/** 造一个假的 readdirSync，只对指定根目录返回条目。 */
function fakeReaddir(map) {
  return root => {
    if (!(root in map)) {
      const error = new Error('ENOENT');
      error.code = 'ENOENT';
      throw error;
    }
    return map[root];
  };
}

test('macOS 在正式 Chrome 缺失时能用到 Playwright 桶里的 Chromium', () => {
  const root = '/Users/tester/Library/Caches/ms-playwright';
  const readDir = fakeReaddir({ [root]: ['chromium-1187'] });
  const chrome = resolveDefaultChrome(
    'darwin',
    p => p.startsWith('/Users/tester/Library/Caches/ms-playwright'),
    {},
    HOME,
    readDir,
  );
  assert.ok(chrome, '应当从 Playwright 桶里找到浏览器，实际返回 null');
  assert.ok(chrome.startsWith(root), chrome);
  assert.ok(
    chrome.endsWith('Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing')
      || chrome.endsWith('Chromium.app/Contents/MacOS/Chromium'),
    chrome,
  );
});

test('macOS 的 Playwright 探测同时覆盖 Apple Silicon 与 Intel 产物目录', () => {
  for (const dist of ['chrome-mac-arm64', 'chrome-mac-x64', 'chrome-mac']) {
    const root = '/Users/tester/Library/Caches/ms-playwright';
    const readDir = fakeReaddir({ [root]: ['chromium-1200'] });
    const chrome = resolveDefaultChrome(
      'darwin',
      p => p.includes(dist),
      {},
      HOME,
      readDir,
    );
    assert.ok(chrome?.includes(dist), `应能命中 ${dist}，实际 ${chrome}`);
  }
});

test('macOS 选最新 revision，而不是字典序第一个', () => {
  const root = '/Users/tester/Library/Caches/ms-playwright';
  // 字典序下 chromium-999 会排在 chromium-1200 前面，必须按数值排
  const readDir = fakeReaddir({ [root]: ['chromium-999', 'chromium-1200', 'chromium-1187'] });
  const chrome = resolveDefaultChrome('darwin', p => p.startsWith(root), {}, HOME, readDir);
  assert.ok(chrome.includes('chromium-1200'), '应选最新版本，实际 ' + chrome);
});

test('PLAYWRIGHT_BROWSERS_PATH 在 macOS 上优先于默认缓存目录', () => {
  const custom = '/Volumes/External/pw';
  const readDir = fakeReaddir({ [custom]: ['chromium-1200'] });
  const chrome = resolveDefaultChrome(
    'darwin',
    p => p.startsWith(custom),
    { PLAYWRIGHT_BROWSERS_PATH: custom },
    HOME,
    readDir,
  );
  assert.ok(chrome?.startsWith(custom), chrome);
});

test('正式 Chrome 存在时不会被 Playwright 桶里的版本抢走', () => {
  const readDir = fakeReaddir({ '/Users/tester/Library/Caches/ms-playwright': ['chromium-1200'] });
  const chrome = resolveDefaultChrome('darwin', () => true, {}, HOME, readDir);
  assert.equal(chrome, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
});

test('macOS 找不到任何浏览器时返回 null，而不是编造路径', () => {
  const chrome = resolveDefaultChrome('darwin', () => false, {}, HOME, fakeReaddir({}));
  assert.equal(chrome, null);
});

test('Linux 的 Playwright 探测仍然生效（未被 macOS 改动破坏）', () => {
  const root = '/home/tester/.cache/ms-playwright';
  const readDir = fakeReaddir({ [root]: ['chromium-1200'] });
  const chrome = resolveDefaultChrome('linux', p => p.startsWith(root), {}, '/home/tester', readDir);
  assert.ok(chrome?.endsWith('/chrome-linux64/chrome') || chrome?.endsWith('/chrome-linux/chrome'), chrome);
});

test('macOS 探测结果不含 Linux 产物目录', () => {
  const root = '/Users/tester/Library/Caches/ms-playwright';
  const readDir = fakeReaddir({ [root]: ['chromium-1200'] });
  const chrome = resolveDefaultChrome('darwin', p => p.startsWith(root), {}, HOME, readDir);
  assert.ok(!chrome.includes('chrome-linux'), 'macOS 不应返回 Linux 二进制：' + chrome);
  assert.ok(!chrome.includes('\\'), 'macOS 不应返回 Windows 路径：' + chrome);
});
