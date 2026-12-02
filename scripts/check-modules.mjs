/**
 * 模块加载检查：确保每个生产模块都能被成功导入，且导出的函数真的可调用。
 *
 * 这一轮连续踩到两次"只在执行到那一行才报 ReferenceError"的缺陷
 * （maxTurns 跨函数、captureRawImage 跨闭包）。静态扫描假阳性太多
 * （字符串内容、模板占位、对象方法都会被误判），不如直接加载模块。
 *
 * 加载只能抓到模块顶层的问题；闭包内的问题要靠测试覆盖。
 * 所以这里额外对已知的关键导出做一次"存在且是函数"的断言，
 * 配合已有的单元测试形成两层防护。
 */
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'mcp', 'browser_task');

/**
 * 这些模块在导入时会连浏览器、读本机配置，或本身就是可执行入口，
 * 导入它们会跑副作用（甚至开始监听 stdio），不适合做加载检查。
 */
const SKIP = new Set([
  'server.mjs', 'aap-browser.mjs', 'stagehand-profile.mjs',
  'headless-profile.mjs', 'stagehand-native-host.mjs',
  'setup-stagehand-native.mjs',   // 安装脚本，导入即写注册表
  'manage-stagehand-native.mjs',  // CLI 管理脚本，导入即探测所有本机端口
  'stagehand-win.mjs',            // 入口，导入即开始监听 stdio
  'stagehand-isolated-browser.mjs', // 入口
  'stagehand-isolated-lane.mjs',  // 入口
  'stagehand-uninstall.mjs',      // 卸载脚本
  'browser-read-only.mjs',        // 需要运行时参数
  'pair.mjs',                     // 需要命令行传入 provider 名
]);

const entries = await readdir(DIR, { withFileTypes: true });
const files = entries.filter(e => e.isFile() && e.name.endsWith('.mjs')
  && !e.name.endsWith('.test.mjs') && !SKIP.has(e.name));

console.log(`检查 ${files.length} 个模块能否正常加载…\n`);
let failed = 0;
for (const entry of files.sort((a, b) => a.name.localeCompare(b.name))) {
  const file = path.join(DIR, entry.name);
  try {
    await import(pathToFileURL(file).href);
    console.log(`  ok   ${entry.name}`);
  } catch (error) {
    failed += 1;
    const message = String(error?.message ?? error).slice(0, 140);
    console.log(`  FAIL ${entry.name}: ${message}`);
  }
}

// 关键导出必须真的存在且是函数
const critical = [
  ['stagehand-navigation-heal.mjs', ['isNavigationSettled', 'navigateWithHealing']],
  ['stagehand-native-recovery.mjs', ['planTabRecovery', 'shouldReplayNavigation', 'runTabRecovery']],
  ['browser-task-recovery.mjs', ['browserFailure', 'readOperationStatus']],
  ['session-routing.mjs', ['selectSession', 'selectReachableSession']],
  ['stagehand-native-state.mjs', ['chromeLocalStatePaths', 'posixNativeMessagingDirs', 'renderPosixNativeLauncher']],
  ['mock-routes.mjs', ['normalizeMockRoutes', 'createMockRouteEvaluator', 'hasAdvancedMockRoutes', 'stripMockRoutesForExtension']],
  ['stagehand-heavy-gate.mjs', ['createHeavyCommandGate', 'isHeavyExtensionOp', 'resolveHeavyConcurrency']],
  ['stagehand-download-delivery.mjs', ['deliverDownloadedFile', 'allocateUniquePath', 'sanitizeDownloadFilename']],
  ['browser-agent-loop.mjs', ['runInProcessBrowserAgent', 'compactBrowserMessages']],
];

console.log('\n关键导出：');
for (const [name, exports] of critical) {
  try {
    const mod = await import(pathToFileURL(path.join(DIR, name)).href);
    for (const key of exports) {
      const present = typeof mod[key] === 'function';
      if (!present) { failed += 1; console.log(`  FAIL ${name} 缺少可调用导出 ${key}`); }
    }
    console.log(`  ok   ${name} (${exports.join(', ')})`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL ${name}: ${String(error?.message ?? error).slice(0, 100)}`);
  }
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exitCode = failed ? 1 : 0;
