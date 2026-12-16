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

const MCP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'mcp');
const DIR = path.join(MCP_DIR, 'browser_task');
const SHARED_DIR = path.join(MCP_DIR, 'shared');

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
  'browser-read-only.mjs',        // 需要运行时参数
]);

const entries = await readdir(DIR, { withFileTypes: true });
const browserFiles = entries.filter(e => e.isFile() && e.name.endsWith('.mjs')
  && !e.name.endsWith('.test.mjs') && !SKIP.has(e.name))
  .map(e => ({ label: `browser_task/${e.name}`, file: path.join(DIR, e.name) }));
const sharedEntries = await readdir(SHARED_DIR, { withFileTypes: true });
const sharedFiles = sharedEntries.filter(e => e.isFile() && e.name.endsWith('.mjs') && !e.name.endsWith('.test.mjs'))
  .map(e => ({ label: `shared/${e.name}`, file: path.join(SHARED_DIR, e.name) }));
const files = [
  ...sharedFiles,
  { label: 'hub.mjs', file: path.join(MCP_DIR, 'hub.mjs') },
  ...browserFiles,
].sort((a, b) => a.label.localeCompare(b.label));

console.log(`检查 ${files.length} 个模块能否正常加载…\n`);
let failed = 0;
for (const entry of files) {
  try {
    await import(pathToFileURL(entry.file).href);
    console.log(`  ok   ${entry.label}`);
  } catch (error) {
    failed += 1;
    const message = String(error?.message ?? error).slice(0, 140);
    console.log(`  FAIL ${entry.label}: ${message}`);
  }
}

// 关键导出必须真的存在且是函数
const critical = [
  [path.join(MCP_DIR, 'hub.mjs'), 'hub.mjs', ['createAapHub']],
  [path.join(SHARED_DIR, 'aap-paths.mjs'), 'shared/aap-paths.mjs', ['resolveAapDataDir', 'resolveAapLeasesDir', 'resolveAapUpdateHome', 'resolveAapStateDbPath']],
  [path.join(SHARED_DIR, 'state-kernel.mjs'), 'shared/state-kernel.mjs', ['openStateKernel', 'compileRecipeFromTraceEvents']],
  [path.join(SHARED_DIR, 'cross-process-lease.mjs'), 'shared/cross-process-lease.mjs', ['acquireCrossProcessLease', 'sweepStaleLeases']],
  [path.join(SHARED_DIR, 'atomic-fs.mjs'), 'shared/atomic-fs.mjs', ['atomicWriteText', 'readVersionedJson', 'readJsonlTolerant']],
  [path.join(DIR, 'stagehand-navigation-heal.mjs'), 'stagehand-navigation-heal.mjs', ['isNavigationSettled', 'navigateWithHealing']],
  [path.join(DIR, 'stagehand-native-recovery.mjs'), 'stagehand-native-recovery.mjs', ['planTabRecovery', 'shouldReplayNavigation', 'runTabRecovery']],
  [path.join(DIR, 'browser-task-recovery.mjs'), 'browser-task-recovery.mjs', ['browserFailure', 'readOperationStatus']],
  [path.join(DIR, 'session-routing.mjs'), 'session-routing.mjs', ['selectSession', 'selectReachableSession']],
  [path.join(DIR, 'stagehand-native-state.mjs'), 'stagehand-native-state.mjs', ['chromeLocalStatePaths', 'posixNativeMessagingDirs', 'renderPosixNativeLauncher']],
  [path.join(DIR, 'mock-routes.mjs'), 'mock-routes.mjs', ['normalizeMockRoutes', 'createMockRouteEvaluator', 'hasAdvancedMockRoutes', 'stripMockRoutesForExtension']],
  [path.join(DIR, 'stagehand-heavy-gate.mjs'), 'stagehand-heavy-gate.mjs', ['createHeavyCommandGate', 'isHeavyExtensionOp', 'resolveHeavyConcurrency']],
  [path.join(DIR, 'stagehand-download-delivery.mjs'), 'stagehand-download-delivery.mjs', ['deliverDownloadedFile', 'allocateUniquePath', 'sanitizeDownloadFilename']],
  [path.join(DIR, 'browser-agent-loop.mjs'), 'browser-agent-loop.mjs', ['runInProcessBrowserAgent', 'compactBrowserMessages']],
  [path.join(DIR, 'frontend-audit.mjs'), 'frontend-audit.mjs', ['runFrontendAuditInPage', 'renderCoordinateGridInPage', 'wcagContrastRatio']],
  [path.join(DIR, 'pointer-actions.mjs'), 'pointer-actions.mjs', ['dispatchPointerAction', 'isCoordinatePointerOp']],
  [path.join(DIR, 'safe-scroll.mjs'), 'safe-scroll.mjs', ['scrollElementIntoViewSafe', 'measureClipSelectorInPage', 'resolveXPathGeometryInPage']],
  [path.join(SHARED_DIR, 'messages-client.mjs'), 'shared/messages-client.mjs', ['callAnthropicMessages', 'applyPromptCacheBreakpoints', 'warmGatewayConnection']],
  [path.join(SHARED_DIR, 'gateway-auth.mjs'), 'shared/gateway-auth.mjs', ['resolveSharedGatewayConfig', 'resolveTaskModelProfile']],
  [path.join(SHARED_DIR, 'decision-router.mjs'), 'shared/decision-router.mjs', ['classifyTaskRoute', 'matchWarmRecipe', 'runDecisionGate']],
  [path.join(SHARED_DIR, 'input-router.mjs'), 'shared/input-router.mjs', ['classifyLiveUtterance', 'transcribeVoiceInput', 'normalizeTaskCommandInput']],
  [path.join(SHARED_DIR, 'pulse-contract.mjs'), 'shared/pulse-contract.mjs', ['createObservationStamp', 'buildPulseSummary']],
  [path.join(DIR, 'snapshot-delta.mjs'), 'browser_task/snapshot-delta.mjs', ['createSnapshotDeltaTracker', 'resolveSafeSnapshotFoldCount']],
  [path.join(DIR, 'page-pulse.mjs'), 'browser_task/page-pulse.mjs', ['installPagePulseInPage', 'readPagePulseInPage']],
  [path.join(DIR, 'action-settle.mjs'), 'browser_task/action-settle.mjs', ['waitForAdaptiveSettle', 'verifyActionControlState']],
];

console.log('\n关键导出：');
for (const [file, name, exports] of critical) {
  try {
    const mod = await import(pathToFileURL(file).href);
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
