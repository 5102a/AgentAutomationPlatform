import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  GAPS,
  REQUIRED_CONCLUSIONS,
  REQUIRED_CONTRACT_VERSIONS,
  REQUIRED_TARBALL_FILES,
  SAMPLE_KIND,
  SAMPLE_VERSION,
  STEP_ORDER,
  classifyInstallSample,
  runSdkInstallSample,
  validateTarballEntries,
} from '../scripts/okr-sdk-install-sample.mjs';
import {
  BUNDLE_COMPONENT_KEYS,
  DARWIN_HELPER_PATHS,
  MCP_SHARED_FILES,
  PLATFORM_SOURCES,
  auditSdkDistribution,
  shouldIncludeExtensionPath,
  shouldIncludeMcpPath,
} from '../scripts/aap-bundle.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SCRIPT_PATH = fileURLToPath(new URL('../scripts/okr-sdk-install-sample.mjs', import.meta.url));

async function withTempDir(t, prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function makeSourceCopy(t, mutate) {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-sdk-install-src-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  cpSync(path.join(REPO_ROOT, 'package.json'), path.join(dir, 'package.json'));
  cpSync(path.join(REPO_ROOT, 'sdk'), path.join(dir, 'sdk'), { recursive: true });
  cpSync(path.join(REPO_ROOT, 'examples', 'sdk-install'), path.join(dir, 'examples', 'sdk-install'), { recursive: true });
  await mkdir(path.join(dir, 'mcp', 'shared'), { recursive: true });
  cpSync(path.join(REPO_ROOT, 'mcp', 'hub.mjs'), path.join(dir, 'mcp', 'hub.mjs'));
  for (const name of [
    'aap-paths.mjs',
    'aap-version.mjs',
    'artifact-gc.mjs',
    'atomic-fs.mjs',
    'cross-process-lease.mjs',
    'decision-router.mjs',
    'gateway-auth.mjs',
    'header-profiles.mjs',
    'hub-stdio.mjs',
    'messages-client.mjs',
    'pulse-contract.mjs',
    'recipe-compiler.mjs',
    'state-kernel.mjs',
    'trace-engine.mjs',
    'trace-index.mjs',
  ]) {
    cpSync(path.join(REPO_ROOT, 'mcp', 'shared', name), path.join(dir, 'mcp', 'shared', name));
  }
  if (mutate) await mutate(dir);
  return dir;
}

function validShapeDocument() {
  return {
    kind: SAMPLE_KIND,
    version: SAMPLE_VERSION,
    schemaVersion: 1,
    tarball: { sha256: 'a'.repeat(64), missing: [], files: [...REQUIRED_TARBALL_FILES] },
    baselineTarball: { sha256: 'b'.repeat(64), missing: [] },
    steps: STEP_ORDER.map(id => ({ id, ok: true, exitCode: 0, durationMs: 1 })),
    observations: {
      baseline: { installedContractVersion: REQUIRED_CONTRACT_VERSIONS.baseline },
      upgraded: { installedContractVersion: REQUIRED_CONTRACT_VERSIONS.current },
      breakingV2: { blocked: true },
      rollback: { installedContractVersion: REQUIRED_CONTRACT_VERSIONS.baseline },
    },
    conclusions: Object.fromEntries(REQUIRED_CONCLUSIONS.map(key => [key, true])),
  };
}

test('validateTarballEntries fail-closed: 缺文件、额外文件与非数组都不通过', () => {
  assert.equal(validateTarballEntries([...REQUIRED_TARBALL_FILES]).ok, true);
  const missing = validateTarballEntries(REQUIRED_TARBALL_FILES.filter(file => file !== 'sdk/synthetic-driver.mjs'));
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, ['sdk/synthetic-driver.mjs']);
  assert.deepEqual(missing.unexpected, []);
  const extra = validateTarballEntries([...REQUIRED_TARBALL_FILES, 'dist/cli/index.js']);
  assert.equal(extra.ok, false);
  assert.deepEqual(extra.missing, []);
  assert.deepEqual(extra.unexpected, ['dist/cli/index.js']);
  const empty = validateTarballEntries([]);
  assert.equal(empty.ok, false);
  assert.deepEqual(empty.missing, [...REQUIRED_TARBALL_FILES]);
  assert.equal(validateTarballEntries(null).ok, false);
});

test('classifyInstallSample fail-closed: 任一步失败/任一结论为假/缺文件均非 0', () => {
  const clean = classifyInstallSample(validShapeDocument());
  assert.equal(clean.ok, true);
  assert.equal(clean.exitCode, 0);
  assert.deepEqual(clean.issues, []);

  const failedStep = validShapeDocument();
  failedStep.steps.find(step => step.id === 'pack-current').exitCode = 1;
  failedStep.steps.find(step => step.id === 'pack-current').ok = false;
  const failedStepResult = classifyInstallSample(failedStep);
  assert.equal(failedStepResult.ok, false);
  assert.equal(failedStepResult.exitCode, 1);

  for (const key of REQUIRED_CONCLUSIONS) {
    const doc = validShapeDocument();
    doc.conclusions[key] = false;
    const result = classifyInstallSample(doc);
    assert.equal(result.ok, false, `conclusion ${key}=false must fail`);
    assert.equal(result.exitCode, 1);
  }

  const missingFile = validShapeDocument();
  missingFile.tarball.missing = ['sdk/index.mjs'];
  assert.equal(classifyInstallSample(missingFile).ok, false);

  const skipped = validShapeDocument();
  skipped.steps[2] = { id: STEP_ORDER[2], ok: false, exitCode: null, skipped: true, durationMs: 0 };
  assert.equal(classifyInstallSample(skipped).ok, false);

  assert.equal(classifyInstallSample(null).ok, false);
});

test('正向：npm pack -> 空项目离线安装 -> 能力/绑定/执行/读回/断开 -> v1->v1.1 兼容升级 -> v2 提前检测 -> 回滚', async t => {
  const outDir = await withTempDir(t, 'aap-sdk-install-out-');
  const outPath = path.join(outDir, 'sdk-install-sample.json');
  const document = await runSdkInstallSample({ out: outPath });

  assert.equal(document.kind, SAMPLE_KIND);
  assert.equal(document.version, SAMPLE_VERSION);
  assert.equal(document.summary.ok, true, JSON.stringify(document.summary.issues));
  assert.equal(document.summary.exitCode, 0);
  assert.deepEqual(document.summary.issues, []);
  assert.equal(document.steps.length, STEP_ORDER.length);
  assert.deepEqual(document.steps.map(step => step.id), [...STEP_ORDER]);
  for (const step of document.steps) {
    assert.equal(step.ok, true, `${step.id}: ${JSON.stringify(step)}`);
    assert.equal(step.exitCode, 0, `${step.id}: ${JSON.stringify(step)}`);
    assert.equal(step.skipped, undefined);
    assert.equal(typeof step.durationMs, 'number');
    assert.ok(step.durationMs >= 0);
  }

  assert.match(document.tarball.sha256, /^[a-f0-9]{64}$/);
  assert.ok(document.tarball.bytes > 0);
  assert.deepEqual(document.tarball.missing, []);
  for (const file of REQUIRED_TARBALL_FILES) {
    assert.ok(document.tarball.files.includes(file), `tarball files must include ${file}`);
  }
  assert.match(document.baselineTarball.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(document.baselineTarball.missing, []);
  assert.deepEqual(document.tarball.unexpected, []);
  assert.deepEqual(document.baselineTarball.unexpected, []);
  assert.deepEqual([...document.tarball.files].sort(), [...REQUIRED_TARBALL_FILES].sort());
  assert.deepEqual([...document.baselineTarball.files].sort(), [...REQUIRED_TARBALL_FILES].sort());
  assert.equal(document.tarball.files.includes('dist/cli/index.js'), false);
  assert.notEqual(document.tarball.sha256, document.baselineTarball.sha256);

  for (const key of REQUIRED_CONCLUSIONS) {
    assert.equal(document.conclusions[key], true, `conclusion ${key}`);
  }
  assert.equal(document.observations.baseline.installedContractVersion, REQUIRED_CONTRACT_VERSIONS.baseline);
  assert.equal(document.observations.upgraded.installedContractVersion, REQUIRED_CONTRACT_VERSIONS.current);
  assert.equal(document.observations.rollback.installedContractVersion, REQUIRED_CONTRACT_VERSIONS.baseline);
  assert.equal(document.observations.baseline.app.ok, true);
  assert.equal(document.observations.baseline.legacy.ok, true);
  assert.equal(document.observations.upgraded.app.ok, true);
  assert.equal(document.observations.upgraded.legacy.ok, true);
  assert.equal(document.observations.upgraded.v1Compatibility.compatible, true);
  assert.equal(document.observations.upgraded.v1Surface.ok, true);
  assert.equal(document.observations.breakingV2.blocked, true);
  assert.equal(document.observations.breakingV2.v2Compatibility.compatible, false);
  assert.equal(document.observations.breakingV2.v2Compatibility.reason, 'major_mismatch');
  assert.equal(document.observations.breakingV2.v2Surface.ok, false);
  for (const issue of ['entryExports.createAapSdkV2', 'sdkMethods.executeAction', 'capabilityFields.budget', 'errorCodes.OP_DUPLICATE']) {
    assert.ok(document.observations.breakingV2.v2Surface.issues.includes(issue), `v2 surface must report ${issue}`);
  }
  assert.equal(document.observations.breakingV2.installedVersionBefore, document.observations.breakingV2.installedVersionAfter);
  assert.equal(document.observations.rollback.legacy.ok, true);
  assert.equal(document.observations.rollback.app.ok, true);
  assert.equal(document.observations.rollback.callerUnchanged, true);
  assert.deepEqual(document.observations.callerHashes.baseline, document.observations.callerHashes.upgraded);
  assert.deepEqual(document.observations.callerHashes.baseline, document.observations.callerHashes.rollback);

  const gapsText = GAPS.join('\n');
  assert.match(gapsText, /离线模拟/);
  assert.match(gapsText, /真实发布通道/);
  assert.match(gapsText, /待验证|待授权/);
  assert.ok(Array.isArray(document.gaps) && document.gaps.length > 0);

  const persisted = JSON.parse(await readFile(outPath, 'utf8'));
  assert.deepEqual(persisted, document);
});

test('tarball 可复现且不受 gitignored dist 影响（打包基于白名单暂存快照）', async t => {
  const cleanRoot = await makeSourceCopy(t);
  const builtRoot = await makeSourceCopy(t, async dir => {
    await mkdir(path.join(dir, 'dist', 'cli'), { recursive: true });
    await writeFile(path.join(dir, 'dist', 'cli', 'index.js'), 'console.log("built dist must never enter tarball");\n', 'utf8');
  });
  const outDir = await withTempDir(t, 'aap-sdk-install-dist-');
  const cleanDoc = await runSdkInstallSample({ root: cleanRoot, baselineRoot: cleanRoot, out: path.join(outDir, 'clean.json') });
  const builtDoc = await runSdkInstallSample({ root: builtRoot, baselineRoot: builtRoot, out: path.join(outDir, 'built.json') });

  assert.equal(cleanDoc.summary.ok, true, JSON.stringify(cleanDoc.summary.issues));
  assert.equal(builtDoc.summary.ok, true, JSON.stringify(builtDoc.summary.issues));
  assert.equal(builtDoc.tarball.sha256, cleanDoc.tarball.sha256);
  assert.equal(builtDoc.tarball.bytes, cleanDoc.tarball.bytes);
  assert.deepEqual(builtDoc.tarball.files, cleanDoc.tarball.files);
  assert.equal(builtDoc.baselineTarball.sha256, cleanDoc.baselineTarball.sha256);
  assert.equal(builtDoc.tarball.files.includes('dist/cli/index.js'), false);
  assert.deepEqual([...builtDoc.tarball.files].sort(), [...REQUIRED_TARBALL_FILES].sort());
});

test('负向：tarball 缺文件（files 配置遗漏）必须 fail-closed 非 0', async t => {
  const root = await makeSourceCopy(t, async dir => {
    const file = path.join(dir, 'package.json');
    const pkg = JSON.parse(await readFile(file, 'utf8'));
    pkg.files = pkg.files.filter(entry => entry !== 'sdk/synthetic-driver.mjs');
    await writeFile(file, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  });
  const outDir = await withTempDir(t, 'aap-sdk-install-neg-');
  const outPath = path.join(outDir, 'missing-file.json');
  const document = await runSdkInstallSample({ root, baselineRoot: root, out: outPath });

  assert.equal(document.summary.ok, false);
  assert.equal(document.summary.exitCode, 1);
  assert.deepEqual(document.tarball.missing, ['sdk/synthetic-driver.mjs']);
  const contents = document.steps.find(step => step.id === 'tarball-contents');
  assert.equal(contents.ok, false);
  assert.notEqual(contents.exitCode, 0);
  assert.equal(document.conclusions.offlineInstall, false);
  const persisted = JSON.parse(await readFile(outPath, 'utf8'));
  assert.equal(persisted.summary.exitCode, 1);
});

test('负向：兼容升级破坏旧调用方（需改调用代码）必须失败', async t => {
  const baselineRoot = await makeSourceCopy(t);
  const root = await makeSourceCopy(t, async dir => {
    const file = path.join(dir, 'sdk', 'index.mjs');
    const source = await readFile(file, 'utf8');
    const mutated = source.replace('\n    execute,\n', '\n    executeAction: execute,\n');
    assert.notEqual(mutated, source);
    await writeFile(file, mutated, 'utf8');
  });
  const outDir = await withTempDir(t, 'aap-sdk-install-neg-');
  const document = await runSdkInstallSample({ root, baselineRoot, out: path.join(outDir, 'breaking-upgrade.json') });

  assert.equal(document.summary.ok, false);
  assert.equal(document.summary.exitCode, 1);
  assert.equal(document.conclusions.compatibleUpgrade, false);
  assert.equal(document.conclusions.callerCodeUnchanged, true);
  const legacyUpgrade = document.steps.find(step => step.id === 'upgrade-legacy-caller');
  assert.equal(legacyUpgrade.ok, false);
  assert.notEqual(legacyUpgrade.exitCode, 0);
  assert.equal(document.observations.baseline.legacy.ok, true);
  assert.equal(document.observations.upgraded.legacy.ok, false);
});

test('负向：v2 破坏性变更未提前检测必须失败', async t => {
  const baselineRoot = await makeSourceCopy(t);
  const root = await makeSourceCopy(t, async dir => {
    const file = path.join(dir, 'sdk', 'compat', 'compat.mjs');
    const source = await readFile(file, 'utf8');
    const mutated = source.replace('if (caller.major !== sdk.major) {', 'if (false) {');
    assert.notEqual(mutated, source);
    await writeFile(file, mutated, 'utf8');
  });
  const outDir = await withTempDir(t, 'aap-sdk-install-neg-');
  const document = await runSdkInstallSample({ root, baselineRoot, out: path.join(outDir, 'v2-undetected.json') });

  assert.equal(document.summary.ok, false);
  assert.equal(document.summary.exitCode, 1);
  assert.equal(document.conclusions.breakingV2DetectedBeforeUpgrade, false);
  const precheck = document.steps.find(step => step.id === 'breaking-v2-precheck');
  assert.equal(precheck.ok, false);
  assert.notEqual(precheck.exitCode, 0);
});

test('负向：回滚安装失败或回滚后旧样例失败必须失败', async t => {
  const outDir = await withTempDir(t, 'aap-sdk-install-neg-');
  const badTarball = path.join(outDir, 'corrupt-rollback.tgz');
  await writeFile(badTarball, Buffer.from('not a valid npm tarball'));
  const document = await runSdkInstallSample({ out: path.join(outDir, 'rollback-fail.json'), rollbackTarball: badTarball });

  assert.equal(document.summary.ok, false);
  assert.equal(document.summary.exitCode, 1);
  assert.equal(document.conclusions.rollbackOldSamplePassed, false);
  assert.equal(document.conclusions.compatibleUpgrade, true);
  const rollbackInstall = document.steps.find(step => step.id === 'rollback-install-baseline');
  assert.equal(rollbackInstall.ok, false);
  assert.notEqual(rollbackInstall.exitCode, 0);
  const rollbackLegacy = document.steps.find(step => step.id === 'rollback-legacy-caller');
  assert.equal(rollbackLegacy.skipped, true);
});

test('CLI 参数 fail-closed：未知参数/缺少 --out 值/仓库内输出路径退出码 2', () => {
  for (const args of [
    ['--bogus'],
    ['--out'],
    ['--out', path.join(REPO_ROOT, 'sdk-install-inside-repo.json')],
  ]) {
    const res = spawnSync(process.execPath, [SCRIPT_PATH, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(res.status, 2, `${JSON.stringify(args)} stderr=${res.stderr}`);
  }
});

test('aap-bundle 白名单分类纯函数：排除 node_modules/bin/target/test/benchmarks 与测试文件，仅放行预编译 macOS helper', () => {
  const include = rel => shouldIncludeMcpPath(path.join(REPO_ROOT, rel), REPO_ROOT);
  assert.equal(include('mcp/shared/state-kernel.mjs'), true);
  assert.equal(include('mcp/hub.mjs'), true);
  assert.equal(shouldIncludeMcpPath(REPO_ROOT, REPO_ROOT), true);
  for (const rel of [
    'mcp/browser_task/node_modules/zod/index.js',
    'mcp/browser_task/bin/run.js',
    'mcp/browser_task/target/out.js',
    'mcp/browser_task/test/e2e.js',
    'mcp/browser_task/benchmarks/run.mjs',
    'mcp/shared/foo.test.mjs',
    'mcp/shared/foo.test.js',
    'mcp/shared/foo.test.cjs',
    'mcp/computer_use/bin/win32-x64/aap-desktop-helper.exe',
    'mcp/computer_use/bin/darwin-arm64/extra.bin',
    'mcp/computer_use/bin/darwin-app/AAP Desktop Helper.app/Contents/Info.plist',
    'mcp/computer_use/helper/target/release/aap-desktop-helper',
  ]) {
    assert.equal(include(rel), false, rel);
  }
  assert.deepEqual([...DARWIN_HELPER_PATHS], [
    'mcp/computer_use/bin/darwin-arm64/aap-desktop-helper',
    'mcp/computer_use/bin/darwin-x64/aap-desktop-helper',
  ]);
  for (const rel of ['mcp/computer_use/bin', ...DARWIN_HELPER_PATHS]) {
    assert.equal(include(rel), true, rel);
  }
  // Windows 反斜杠路径同样拒绝
  assert.equal(
    shouldIncludeMcpPath(`${REPO_ROOT}\\mcp\\browser_task\\node_modules\\x.js`, REPO_ROOT),
    false,
  );

  const extensionPath = rel => shouldIncludeExtensionPath(path.join(REPO_ROOT, rel), REPO_ROOT);
  assert.equal(extensionPath('mcp/browser_task/stagehand-extension/pair.html'), true);
  assert.equal(extensionPath('mcp/browser_task/stagehand-extension/design-system.test.mjs'), false);
  assert.equal(shouldIncludeExtensionPath(REPO_ROOT, REPO_ROOT), true);
});

test('SDK 独立分发缺口离线核对：sdk/ 未纳入打包白名单且清单无 sdk 组件', async () => {
  const sdkRoot = path.join(REPO_ROOT, 'sdk');
  const absoluteFiles = [];
  const walk = async dir => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && /\.(?:mjs|js|json)$/.test(entry.name)) absoluteFiles.push(full);
    }
  };
  await walk(sdkRoot);

  const toRepoRelative = file => path.relative(REPO_ROOT, file).split(path.sep).join('/');
  const sdkFiles = absoluteFiles.map(toRepoRelative).sort();
  const dependencies = new Set();
  for (const file of absoluteFiles) {
    const source = await readFile(file, 'utf8');
    for (const match of source.matchAll(/from\s+'(\.{1,2}\/[^']+)'/g)) {
      dependencies.add(toRepoRelative(path.resolve(path.dirname(file), match[1])));
    }
  }
  const sdkDependencies = [...dependencies].sort();

  assert.ok(sdkFiles.includes('sdk/index.mjs'));
  assert.ok(sdkDependencies.includes('mcp/hub.mjs'));
  assert.ok(sdkDependencies.includes('sdk/compat/compat.mjs'));
  assert.ok(sdkDependencies.includes('sdk/synthetic-driver.mjs'));

  const sources = [...PLATFORM_SOURCES, ...MCP_SHARED_FILES];
  assert.equal(sources.some(source => source === 'sdk' || source.startsWith('sdk/')), false);
  assert.equal(BUNDLE_COMPONENT_KEYS.includes('sdk'), false);

  const audit = auditSdkDistribution({ sdkFiles, sdkDependencies });
  assert.equal(audit.sdkComponentDeclared, false);
  assert.equal(audit.ok, false);
  assert.deepEqual(audit.unbundledSdkFiles, sdkFiles);
  assert.ok(audit.bundledSdkDependencies.includes('mcp/hub.mjs'));
  assert.ok(audit.bundledSdkDependencies.includes('mcp/shared/state-kernel.mjs'));
  assert.ok(audit.unbundledSdkDependencies.includes('sdk/compat/compat.mjs'));
  assert.ok(audit.unbundledSdkDependencies.includes('sdk/synthetic-driver.mjs'));
  assert.ok(audit.gaps.some(gap => /sdk/.test(gap)));
});

test('SDK 独立分发缺口离线核对：导出常量冻结与 auditSdkDistribution 规范化尾部斜杠/.. 与去重', () => {
  assert.equal(Object.isFrozen(PLATFORM_SOURCES), true);
  assert.equal(Object.isFrozen(MCP_SHARED_FILES), true);
  assert.equal(Object.isFrozen(BUNDLE_COMPONENT_KEYS), true);
  assert.throws(() => { PLATFORM_SOURCES.push('sdk'); }, TypeError);
  assert.throws(() => { MCP_SHARED_FILES[0] = 'sdk/index.mjs'; }, TypeError);

  const audit = auditSdkDistribution({
    sdkFiles: ['sdk/index.mjs', 'sdk/index.mjs', './sdk/index.mjs', 'sdk/compat/', 'sdk\\compat\\compat.mjs'],
    sdkDependencies: ['mcp/hub.mjs', 'mcp/hub.mjs', 'sdk/../sdk/compat/compat.mjs', 'mcp/shared/../shared/state-kernel.mjs', './mcp/shared/trace-engine.mjs'],
    platformSources: ['dist/', './dist'],
    mcpSharedFiles: ['mcp/shared/', 'mcp/hub.mjs'],
    componentKeys: ['cli', 'mcp'],
  });
  assert.deepEqual(audit.unbundledSdkFiles, ['sdk/index.mjs', 'sdk/compat', 'sdk/compat/compat.mjs']);
  assert.deepEqual(audit.unbundledSdkDependencies, ['sdk/compat/compat.mjs']);
  assert.deepEqual(audit.bundledSdkDependencies, ['mcp/hub.mjs', 'mcp/shared/state-kernel.mjs', 'mcp/shared/trace-engine.mjs']);
  assert.equal(audit.sdkComponentDeclared, false);
  assert.equal(audit.ok, false);
  assert.ok(audit.gaps.some(gap => gap.includes('sdk/compat/compat.mjs')));
});
