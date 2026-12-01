/**
 * 跨平台自检：在任意平台上验证"该平台应该走的代码路径确实能走通"。
 *
 * 这个脚本的定位：在 macOS 或 Linux 的机器上直接运行 `node scripts/cross-platform-check.mjs`，
 * 就能确认 Browser MCP 在本平台的路径推导、启动器生成、模块加载都正常。
 *
 * 为什么不做成 CI workflow：这类仓库需要 `workflow` scope 的推送凭据，
 * 而当前环境没有。做成可执行脚本的好处是——在任何一台 Mac 上
 * `git clone` 之后一条命令就能验证，不需要先配 CI。
 *
 * 退出码 0 表示本平台检查全部通过。
 */
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { writeFile, chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import {
  chromeLocalStatePaths,
  posixNativeMessagingDirs,
  renderPosixNativeLauncher,
} from '../mcp/browser_task/stagehand-native-state.mjs';

// 从脚本自身位置推导仓库内的模块目录。写死绝对路径会让这个"在任意 Mac 上
// clone 后就能跑"的自检脚本在别的机器上直接找不到模块。
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.resolve(HERE, '..', 'mcp', 'browser_task');
const platform = process.platform;
const results = [];

const check = (name, fn) => {
  try {
    const detail = fn();
    results.push({ name, ok: true, detail });
    console.log(`  ok   ${name}${detail ? ' — ' + detail : ''}`);
  } catch (error) {
    results.push({ name, ok: false, detail: String(error?.message ?? error) });
    console.log(`  FAIL ${name} — ${String(error?.message ?? error).slice(0, 120)}`);
  }
};

console.log(`平台检查：${platform} ${process.arch} · Node ${process.version}\n`);

// ---- 1. 本平台的路径推导 ----
console.log('路径推导：');
const home = homedir();
const dirs = posixNativeMessagingDirs(platform, home);
const states = chromeLocalStatePaths(platform, home, process.env);

if (platform === 'darwin') {
  check('Native Messaging 目录在 Library/Application Support 下', () => {
    if (!dirs.length) throw new Error('macOS 应当至少返回一个目录');
    if (!dirs.every(d => d.includes('/Library/Application Support/'))) throw new Error(`路径不在 Library 下: ${dirs.join(', ')}`);
    return dirs.map(d => d.replace(home, '~')).join(' | ');
  });
  check('路径不混入其他平台的形态', () => {
    for (const p of [...dirs, ...states]) {
      if (p.includes('\\')) throw new Error(`混入反斜杠: ${p}`);
      if (/^[A-Za-z]:/.test(p)) throw new Error(`混入盘符: ${p}`);
      if (p.includes('AppData')) throw new Error(`混入 AppData: ${p}`);
      if (p.includes('/.config/')) throw new Error(`混入 Linux .config: ${p}`);
    }
    return '无 Windows/Linux 痕迹';
  });
  check('Local State 路径以 /Local State 结尾', () => {
    if (!states.length) throw new Error('未返回 Local State 路径');
    if (!states.every(p => p.endsWith('/Local State'))) throw new Error(states.join(', '));
    return states.map(p => p.replace(home, '~')).join(' | ');
  });
} else if (platform === 'linux') {
  check('Native Messaging 目录在 .config 下', () => {
    if (dirs.length !== 3) throw new Error(`应当三个目录，实际 ${dirs.length}`);
    if (!dirs.every(d => d.includes('/.config/'))) throw new Error(dirs.join(', '));
    return dirs.map(d => d.replace(home, '~')).join(' | ');
  });
  check('Local State 路径存在', () => {
    if (!states.length) throw new Error('未返回 Local State 路径');
    return states.map(p => p.replace(home, '~')).join(' | ');
  });
} else if (platform === 'win32') {
  check('Windows 走注册表，不返回 POSIX 目录', () => {
    if (dirs.length !== 0) throw new Error(`不应返回 POSIX 目录，实际 ${dirs.length} 个`);
    return '按预期返回空';
  });
  check('Local State 落在 LOCALAPPDATA', () => {
    if (!states.length) throw new Error('未返回 Local State 路径');
    if (!states[0].includes('AppData')) throw new Error(states[0]);
    return states[0];
  });
} else {
  check('未知平台返回空数组而非抛错', () => {
    if (dirs.length || states.length) throw new Error('应当返回空数组');
    return 'ok';
  });
}

// ---- 2. 三端路径推导（纯函数，不依赖当前平台） ----
// 只在当前平台上验证是不够的：在 Windows 上开发时，macOS 分支永远不会被执行，
// 而它恰恰是最难实机验证的一端。纯函数形式可以在这里把三端一起验一遍。
console.log('\n三端路径推导（模拟）：');
{
  const cases = [
    { platform: 'darwin', home: '/Users/probe', forbidden: ['\\', 'AppData', '/.config/'] },
    { platform: 'linux', home: '/home/probe', forbidden: ['\\', 'AppData', 'Library/Application Support'] },
  ];
  for (const c of cases) {
    check(`${c.platform} 路径形态正确`, () => {
      const d = posixNativeMessagingDirs(c.platform, c.home);
      const s = chromeLocalStatePaths(c.platform, c.home, {});
      if (!d.length || !s.length) throw new Error('未返回路径');
      for (const p of [...d, ...s]) {
        if (!p.startsWith(c.home + '/')) throw new Error(`不在 home 下：${p}`);
        for (const bad of c.forbidden) {
          if (p.includes(bad)) throw new Error(`混入 ${bad}：${p}`);
        }
      }
      return `${d.length} 个宿主目录 / ${s.length} 个 Local State`;
    });
  }
  check('darwin 包含 Chrome for Testing 目录', () => {
    const d = posixNativeMessagingDirs('darwin', '/Users/probe');
    if (!d.some(p => p.includes('Chrome for Testing'))) {
      throw new Error('缺少 CfT 目录：用 Playwright 浏览器的 Mac 会注册不上原生宿主');
    }
    return 'CfT 已覆盖';
  });
  check('win32 不返回 POSIX 目录', () => {
    if (posixNativeMessagingDirs('win32', 'C:\\Users\\probe').length) throw new Error('应返回空');
    return '走注册表';
  });
}
// 注意 renderPosixNativeLauncher 的签名是四个位置参数：
//   (nodePath, hostScript, configFile, providerName)
// 早先这里误传了一个对象，生成出 exec "$NODE" 'undefined' 'undefined' 'undefined'，
// 而检查只断言了 shebang，于是"启动器有 Bug"被报成了 ok。这里同时断言参数落位。
console.log('\nPOSIX 启动器：');
{
  const probe = {
    node: '/usr/local/bin/node',
    host: '/tmp/aap-probe/host.mjs',
    config: '/tmp/aap-probe/local.json',
    provider: 'default',
  };
  let launcher = null;
  try {
    launcher = renderPosixNativeLauncher(probe.node, probe.host, probe.config, probe.provider);
    if (!launcher.startsWith('#!')) throw new Error('缺少 shebang');
    if (launcher.includes('undefined')) throw new Error('生成结果里出现 undefined，参数没有落位');
    const execLine = launcher.split('\n').find(line => line.startsWith('exec '));
    if (!execLine) throw new Error('缺少 exec 行');
    for (const [label, value] of Object.entries({ host: probe.host, config: probe.config, provider: probe.provider })) {
      if (!execLine.includes(value)) throw new Error(`exec 行缺少 ${label}：${execLine}`);
    }
    if (!execLine.includes('"$NODE"')) throw new Error('exec 必须使用探测出来的 $NODE');
    console.log('  ok   启动器脚本参数落位正确');
    results.push({ name: 'launcher', ok: true, detail: '参数落位 ok' });
  } catch (error) {
    console.log(`  FAIL 启动器生成 — ${String(error?.message ?? error).slice(0, 100)}`);
    results.push({ name: 'launcher', ok: false, detail: String(error?.message ?? error) });
  }
  if (launcher && platform !== 'win32') {
    const tmp = await mkdtemp(path.join(tmpdir(), 'aap-launcher-'));
    const file = path.join(tmp, 'launcher.sh');
    try {
      await writeFile(file, launcher, 'utf8');
      await chmod(file, 0o755);
      // sh -n 只做语法解析，不执行，因此缺文件也不会失败
      execFileSync('sh', ['-n', file], { stdio: 'pipe' });
      console.log('  ok   启动器通过 sh -n 语法检查');
      results.push({ name: 'launcher-syntax', ok: true, detail: 'sh -n' });
    } catch (error) {
      console.log(`  FAIL 启动器语法 — ${String(error?.message ?? error).slice(0, 100)}`);
      results.push({ name: 'launcher-syntax', ok: false, detail: String(error?.message ?? error) });
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }
}

// ---- 3. 模块加载 ----
console.log('\n模块加载：');
const SKIP = new Set(['server.mjs', 'aap-browser.mjs', 'stagehand-profile.mjs', 'headless-profile.mjs',
  'stagehand-native-host.mjs', 'setup-stagehand-native.mjs', 'stagehand-win.mjs',
  'stagehand-isolated-browser.mjs', 'stagehand-isolated-lane.mjs', 'stagehand-uninstall.mjs',
  'browser-read-only.mjs', 'pair.mjs']);
let loaded = 0;
const failed = [];
for (const entry of await readdir(DIR, { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith('.mjs') || entry.name.endsWith('.test.mjs') || SKIP.has(entry.name)) continue;
  try {
    await import(pathToFileURL(path.join(DIR, entry.name)).href);
    loaded += 1;
  } catch (error) {
    failed.push(`${entry.name}: ${String(error?.message ?? error).slice(0, 90)}`);
  }
}
if (failed.length) {
  for (const f of failed) console.log(`  FAIL ${f}`);
  results.push({ name: 'modules', ok: false, detail: `${failed.length} 个模块加载失败` });
} else {
  console.log(`  ok   ${loaded} 个模块全部加载成功`);
  results.push({ name: 'modules', ok: true, detail: `${loaded} 个` });
}

const bad = results.filter(r => !r.ok);
console.log(`\n${results.length - bad.length}/${results.length} 项通过`);
process.exit(bad.length ? 1 : 0);
