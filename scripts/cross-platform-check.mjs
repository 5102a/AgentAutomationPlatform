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
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { writeFile, chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import {
  chromeLocalStatePaths,
  posixNativeMessagingDirs,
  renderPosixNativeLauncher,
} from '../mcp/browser_task/stagehand-native-state.mjs';

const DIR = 'E:/code/AgentAutomationPlatform/mcp/browser_task';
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

// ---- 2. POSIX 启动器（Windows 上也能生成，只是不执行） ----
if (platform !== 'win32') {
  console.log('\nPOSIX 启动器：');
  let launcher = null;
  try {
    launcher = renderPosixNativeLauncher({
      nodePath: process.execPath,
      scriptPath: '/tmp/aap-probe/host.mjs',
      configPath: '/tmp/aap-probe/local.json',
    });
    if (!launcher.startsWith('#!')) throw new Error('缺少 shebang');
    console.log('  ok   启动器脚本可生成且有 shebang');
    results.push({ name: 'launcher', ok: true, detail: 'shebang ok' });
  } catch (error) {
    console.log(`  FAIL 启动器生成 — ${String(error?.message ?? error).slice(0, 100)}`);
    results.push({ name: 'launcher', ok: false, detail: String(error?.message ?? error) });
  }
  if (launcher) {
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
