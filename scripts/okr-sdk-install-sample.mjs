#!/usr/bin/env node
/**
 * AAP KR1.5 / SDK-01 + SDK-05 离线安装与兼容升级/回滚样例执行器（HOST-SAFE-01）。
 *
 * 全流程离线执行：
 *   1. 在仓库执行 `npm pack` 生成本地 tarball（临时 npm cache，不联网、不发布 registry）；
 *   2. 从当前源码派生离线模拟的 v1.0.0 基线 tarball（仅固定 SDK_CONTRACT_VERSION 与 -sim-v1 包版本）；
 *   3. 在空临时项目离线安装基线包，运行独立项目样例（能力/绑定/执行/读回/断开）与冻结 legacy caller；
 *   4. 离线升级到当前 v1.1.0 tarball，确认调用方源码未改动且旧样例/新样例原样通过；
 *   5. 使用 contract-v2-breaking.json 在安装 v2 之前提前检测 major_mismatch 与表面缺口；
 *   6. 回滚到基线 tarball，确认旧样例仍通过；
 *   7. 清理临时工作区（项目、npm cache、pack 产物、基线暂存）。
 *
 * 退出码：0 全部步骤成功且结论全真；1 任一步骤失败/结论不成立（fail-closed）；2 CLI 参数错误。
 * 说明：这是离线模拟，不代表真实发布通道升级/回滚/热切通过；文档与输出必须如实披露缺口。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const SAMPLE_KIND = 'aap-okr-sdk-install-sample';
export const SAMPLE_VERSION = 1;
export const REQUIRED_CONTRACT_VERSIONS = Object.freeze({
  baseline: '1.0.0',
  current: '1.1.0',
  breaking: '2.0.0',
});

/** 根 package.json `files` 的最小发布清单（sdk/ + SDK 依赖的 mcp 运行时闭包）。 */
export const PACKAGE_FILES = Object.freeze([
  'sdk/index.mjs',
  'sdk/synthetic-driver.mjs',
  'sdk/compat/compat.mjs',
  'sdk/compat/contract-v1.json',
  'sdk/compat/contract-v2-breaking.json',
  'sdk/compat/legacy-caller-v1.mjs',
  'sdk/compat/ad-adapter-sample-v1.mjs',
  'mcp/hub.mjs',
  'mcp/shared/aap-paths.mjs',
  'mcp/shared/aap-version.mjs',
  'mcp/shared/artifact-gc.mjs',
  'mcp/shared/atomic-fs.mjs',
  'mcp/shared/cross-process-lease.mjs',
  'mcp/shared/decision-router.mjs',
  'mcp/shared/gateway-auth.mjs',
  'mcp/shared/header-profiles.mjs',
  'mcp/shared/hub-stdio.mjs',
  'mcp/shared/messages-client.mjs',
  'mcp/shared/pulse-contract.mjs',
  'mcp/shared/recipe-compiler.mjs',
  'mcp/shared/state-kernel.mjs',
  'mcp/shared/trace-engine.mjs',
  'mcp/shared/trace-index.mjs',
]);

/** tarball 必须包含的文件（package.json 由 npm 自动纳入）。 */
export const REQUIRED_TARBALL_FILES = Object.freeze(['package.json', ...PACKAGE_FILES]);

export const STEP_ORDER = Object.freeze([
  'pack-current',
  'tarball-contents',
  'pack-baseline-v1',
  'install-baseline-v1',
  'baseline-app-sample',
  'baseline-legacy-caller',
  'baseline-contract-check',
  'upgrade-install-current',
  'upgrade-caller-unchanged',
  'upgrade-legacy-caller',
  'upgrade-app-sample',
  'upgrade-contract-check',
  'breaking-v2-precheck',
  'rollback-install-baseline',
  'rollback-legacy-caller',
  'rollback-app-sample',
  'rollback-contract-check',
  'cleanup',
]);

export const REQUIRED_CONCLUSIONS = Object.freeze([
  'offlineInstall',
  'capabilitiesBindExecuteReadbackDisconnect',
  'compatibleUpgrade',
  'callerCodeUnchanged',
  'breakingV2DetectedBeforeUpgrade',
  'rollbackOldSamplePassed',
  'allStepsExitZero',
]);

export const REQUIRED_V2_SURFACE_ISSUES = Object.freeze([
  'entryExports.createAapSdkV2',
  'sdkMethods.executeAction',
  'capabilityFields.budget',
  'errorCodes.OP_DUPLICATE',
]);

export const GAPS = Object.freeze([
  '离线模拟：本样例仅用本地 npm pack 生成的 tarball、空临时项目与临时 npm_config_cache 完成安装/升级/回滚，不访问 registry、不联网、不改真实全局 npm 缓存，也不发布任何包。',
  'v1.0.0 基线包为离线模拟包：由当前源码复制并仅将 SDK_CONTRACT_VERSION 固定为 1.0.0、包版本追加 -sim-v1 后缀后本地打包，并非真实已发布的旧版安装包。',
  '真实发布通道（npm/GitHub Release）升级、回滚与热切实测仍待验证、待授权；本样例不代表真实发布通道升级/回滚/热切通过。',
  'v2.0.0 破坏性契约仅通过 contract-v2-breaking.json 在安装前检测（major_mismatch + 表面缺口），v2 API 未实现、未安装。',
  '仅验证内置合成 fixture 驱动的能力/绑定/执行/读写/点击/读回/停止/关闭；真实浏览器/桌面驱动适配与真实设备未验证。',
  '仅在当前宿主机 Node 与 npm 版本下验证；跨平台、跨 npm 版本与离线缓存边界差异未验证。',
]);

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export async function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(await readFile(filePath));
  return hash.digest('hex');
}

export function validateTarballEntries(entries, required = REQUIRED_TARBALL_FILES) {
  if (!Array.isArray(entries)) {
    return { ok: false, missing: [...required], unexpected: [] };
  }
  const present = new Set(entries.map(entry => String(entry).replace(/^\.\//, '').replace(/^package\//, '')));
  const requiredSet = new Set(required);
  const missing = required.filter(file => !present.has(file));
  const unexpected = [...present].filter(file => !requiredSet.has(file)).sort();
  return { ok: missing.length === 0 && unexpected.length === 0, missing, unexpected };
}

export function classifyInstallSample(document) {
  const issues = [];
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    return { ok: false, exitCode: 1, issues: ['document is missing or not an object'] };
  }
  if (document.kind !== SAMPLE_KIND) issues.push(`kind must be ${SAMPLE_KIND}`);
  if (document.version !== SAMPLE_VERSION) issues.push(`version must be ${SAMPLE_VERSION}`);
  if (!document.tarball || typeof document.tarball !== 'object') {
    issues.push('tarball metadata missing');
  } else {
    if (!SHA256_PATTERN.test(String(document.tarball.sha256 || ''))) issues.push('tarball.sha256 invalid');
    if (!Array.isArray(document.tarball.missing)) issues.push('tarball.missing missing');
    else if (document.tarball.missing.length > 0) issues.push(`tarball missing files: ${document.tarball.missing.join(', ')}`);
    if (Array.isArray(document.tarball.unexpected) && document.tarball.unexpected.length > 0) {
      issues.push(`tarball unexpected files: ${document.tarball.unexpected.join(', ')}`);
    }
  }
  if (!document.baselineTarball || typeof document.baselineTarball !== 'object') {
    issues.push('baselineTarball metadata missing');
  } else {
    if (!SHA256_PATTERN.test(String(document.baselineTarball.sha256 || ''))) issues.push('baselineTarball.sha256 invalid');
    if (!Array.isArray(document.baselineTarball.missing) || document.baselineTarball.missing.length > 0) {
      issues.push('baselineTarball missing files');
    }
  }
  const steps = Array.isArray(document.steps) ? document.steps : [];
  if (steps.length === 0) issues.push('steps missing');
  const byId = new Map();
  for (const step of steps) {
    if (!step || typeof step !== 'object' || typeof step.id !== 'string') {
      issues.push('malformed step entry');
      continue;
    }
    if (!STEP_ORDER.includes(step.id)) issues.push(`unexpected step ${step.id}`);
    if (byId.has(step.id)) issues.push(`duplicate step ${step.id}`);
    byId.set(step.id, step);
  }
  for (const id of STEP_ORDER) {
    const step = byId.get(id);
    if (!step) {
      issues.push(`missing step ${id}`);
      continue;
    }
    if (step.skipped === true) issues.push(`step ${id} skipped`);
    if (step.exitCode !== 0) issues.push(`step ${id} exitCode=${step.exitCode}`);
    if (step.ok !== true) issues.push(`step ${id} ok=${step.ok}`);
  }
  if (!document.conclusions || typeof document.conclusions !== 'object') {
    issues.push('conclusions missing');
  } else {
    for (const key of REQUIRED_CONCLUSIONS) {
      if (document.conclusions[key] !== true) issues.push(`conclusion ${key}=${document.conclusions[key]}`);
    }
  }
  const observations = document.observations;
  if (!observations || typeof observations !== 'object') {
    issues.push('observations missing');
  } else {
    if (observations.baseline?.installedContractVersion !== REQUIRED_CONTRACT_VERSIONS.baseline) {
      issues.push('baseline installedContractVersion mismatch');
    }
    if (observations.upgraded?.installedContractVersion !== REQUIRED_CONTRACT_VERSIONS.current) {
      issues.push('upgraded installedContractVersion mismatch');
    }
    if (observations.rollback?.installedContractVersion !== REQUIRED_CONTRACT_VERSIONS.baseline) {
      issues.push('rollback installedContractVersion mismatch');
    }
    if (observations.breakingV2?.blocked !== true) issues.push('breakingV2.blocked != true');
  }
  return { ok: issues.length === 0, exitCode: issues.length === 0 ? 0 : 1, issues };
}

function resolveNpmCli() {
  const candidates = [];
  if (typeof process.env.npm_execpath === 'string' && /npm-cli\.js$/i.test(process.env.npm_execpath)) {
    candidates.push(process.env.npm_execpath);
  }
  const nodeDir = path.dirname(process.execPath);
  candidates.push(path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  candidates.push(path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  return candidates.find(candidate => existsSync(candidate)) || null;
}

function resolveTarBinary() {
  if (process.platform === 'win32') {
    const systemTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (existsSync(systemTar)) return systemTar;
  }
  return 'tar';
}

function parsePackResult(stdout) {
  const text = String(stdout || '').trim();
  const tryParse = value => {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed) && parsed[0] && typeof parsed[0].filename === 'string') return parsed[0];
    } catch {}
    return null;
  };
  const direct = tryParse(text);
  if (direct) return direct;
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start >= 0 && end > start) return tryParse(text.slice(start, end + 1));
  return null;
}

function parseJsonOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {}
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {}
  }
  return null;
}

function listTarballEntries(tarballPath) {
  const tarBin = resolveTarBinary();
  const res = spawnSync(tarBin, ['-tzf', tarballPath], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw new Error(`tar listing failed: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`tar listing failed (exit ${res.status}): ${String(res.stderr || '').trim()}`);
  return String(res.stdout || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => line.replace(/^\.\//, '').replace(/^package\//, ''))
    .filter(line => line && !line.endsWith('/'))
    .sort();
}

function validateAppSample(parsed, expectedContractVersion) {
  if (!parsed || parsed.ok !== true || parsed.sample !== 'sdk-install-independent-app') {
    return { ok: false, error: 'independent app sample self-check did not pass' };
  }
  const requiredChecks = ['capabilities', 'listTargets', 'bind', 'read', 'write', 'click', 'readback', 'events', 'stop', 'afterStop', 'closed'];
  for (const key of requiredChecks) {
    if (parsed.checks?.[key] !== true) return { ok: false, error: `app check ${key} is not true` };
  }
  if (parsed.contractVersion !== expectedContractVersion) {
    return { ok: false, error: `app contractVersion ${parsed.contractVersion} != expected ${expectedContractVersion}` };
  }
  return { ok: true };
}

function validateLegacySample(parsed) {
  if (!parsed || parsed.ok !== true || parsed.sample !== 'legacy-caller-v1') {
    return { ok: false, error: 'frozen legacy caller v1 did not pass' };
  }
  if (parsed.writeCount !== 1) return { ok: false, error: `legacy caller writeCount ${parsed.writeCount} != 1` };
  return { ok: true };
}

function validateContractCheck(parsed, { expectedVersion, expectedContractVersion }) {
  if (!parsed || parsed.ok !== true || parsed.sample !== 'sdk-install-contract-check') {
    return { ok: false, error: 'contract-check sample did not produce a valid result' };
  }
  if (expectedVersion && parsed.packageVersion !== expectedVersion) {
    return { ok: false, error: `installed packageVersion ${parsed.packageVersion} != expected ${expectedVersion}` };
  }
  if (expectedContractVersion && parsed.capabilitiesContractVersion !== expectedContractVersion) {
    return { ok: false, error: `installed contractVersion ${parsed.capabilitiesContractVersion} != expected ${expectedContractVersion}` };
  }
  if (parsed.v1Compatibility?.compatible !== true) {
    return { ok: false, error: `v1 caller compatibility failed: ${JSON.stringify(parsed.v1Compatibility)}` };
  }
  if (parsed.v1Surface?.ok !== true) {
    return { ok: false, error: `frozen v1 surface issues: ${JSON.stringify(parsed.v1Surface?.issues)}` };
  }
  return { ok: true };
}

export async function runSdkInstallSample(options = {}) {
  const root = path.resolve(options.root || REPO_ROOT);
  const baselineRoot = path.resolve(options.baselineRoot || root);
  const rollbackTarballOverride = options.rollbackTarball ? path.resolve(options.rollbackTarball) : null;
  const outPath = options.out ? path.resolve(options.out) : null;
  const npmCli = resolveNpmCli();

  const workspace = await mkdtemp(path.join(tmpdir(), 'aap-sdk-install-sample-'));
  const packDir = path.join(workspace, 'pack');
  const cacheDir = path.join(workspace, 'npm-cache');
  const npmrcPath = path.join(workspace, 'npmrc');
  const projectDir = path.join(workspace, 'project');
  const baselineStaging = path.join(workspace, 'baseline-src');
  const currentStaging = path.join(workspace, 'current-src');

  const steps = [];
  let aborted = false;
  let currentVersion = null;
  let baselineVersion = null;

  const tarball = { name: null, sha256: null, bytes: null, files: [], missing: [...REQUIRED_TARBALL_FILES], unexpected: [] };
  const baselineTarball = {
    name: null,
    sha256: null,
    bytes: null,
    files: [],
    missing: [...REQUIRED_TARBALL_FILES],
    unexpected: [],
    simulated: true,
    version: null,
    contractVersion: REQUIRED_CONTRACT_VERSIONS.baseline,
  };
  const observations = {
    baseline: {
      installedVersion: null,
      installedContractVersion: null,
      app: { ok: false },
      legacy: { ok: false },
      contractCheck: null,
    },
    upgraded: {
      installedVersion: null,
      installedContractVersion: null,
      callerUnchanged: false,
      app: { ok: false },
      legacy: { ok: false },
      contractCheck: null,
      v1Compatibility: null,
      v1Surface: null,
    },
    breakingV2: {
      blocked: false,
      v2Compatibility: null,
      v2Surface: null,
      requiredSurfaceIssues: [...REQUIRED_V2_SURFACE_ISSUES],
      installedVersionBefore: null,
      installedVersionAfter: null,
    },
    rollback: {
      installedVersion: null,
      installedContractVersion: null,
      callerUnchanged: false,
      app: { ok: false },
      legacy: { ok: false },
      contractCheck: null,
    },
    callerHashes: { baseline: null, upgraded: null, rollback: null },
  };

  const isolatedEnv = () => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^npm_config_/i.test(key)) delete env[key];
    }
    return {
      ...env,
      npm_config_cache: cacheDir,
      npm_config_userconfig: npmrcPath,
      npm_config_offline: 'true',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_update_notifier: 'false',
      npm_config_progress: 'false',
      npm_config_ignore_scripts: 'true',
    };
  };

  const runProcess = (commandLabel, executable, args, { cwd, env = isolatedEnv(), timeoutMs = 120_000 } = {}) => {
    const res = spawnSync(executable, args, {
      cwd,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    const exitCode = res.error ? null : res.status;
    return {
      command: commandLabel,
      exitCode,
      stdout: res.stdout || '',
      stderr: res.stderr || '',
      error: res.error ? res.error.message : null,
    };
  };

  async function runStep(id, command, fn, { force = false } = {}) {
    if (aborted && !force) {
      steps.push({
        id,
        command,
        exitCode: null,
        durationMs: 0,
        ok: false,
        skipped: true,
        reason: 'skipped after earlier failure',
      });
      return null;
    }
    const started = performance.now();
    let res;
    try {
      res = await fn();
    } catch (error) {
      res = { ok: false, exitCode: 1, error: error?.message || String(error) };
    }
    const exitCode = res && Object.prototype.hasOwnProperty.call(res, 'exitCode') ? res.exitCode : (res?.ok ? 0 : 1);
    const step = {
      id,
      command: res?.command || command,
      exitCode,
      durationMs: roundMs(performance.now() - started),
      ok: exitCode === 0 && res?.ok !== false,
    };
    if (res?.detail !== undefined) step.detail = res.detail;
    if (res?.error) step.error = String(res.error).slice(0, 600);
    if (res?.stderrTail) step.stderrTail = String(res.stderrTail).slice(-600);
    steps.push(step);
    if (!step.ok && !force) aborted = true;
    return { step, res };
  }

  const callerFiles = ['app.mjs', 'contract-check.mjs', 'legacy-caller-v1.mjs'];
  async function hashProjectCallers() {
    const hashes = {};
    for (const name of callerFiles.sort()) {
      hashes[name] = await sha256File(path.join(projectDir, name));
    }
    return hashes;
  }

  const npmArgsCommon = () => ['--offline', '--ignore-scripts', '--cache', cacheDir, '--loglevel=error'];

  async function stagePackageSources(sourceRoot, stagingDir, { version = null, pinContractVersion = null } = {}) {
    await mkdir(stagingDir, { recursive: true });
    for (const rel of PACKAGE_FILES) {
      const destination = path.join(stagingDir, rel);
      await mkdir(path.dirname(destination), { recursive: true });
      await copyFile(path.join(sourceRoot, rel), destination);
    }
    const pkg = JSON.parse(await readFile(path.join(sourceRoot, 'package.json'), 'utf8'));
    if (!SEMVER_PATTERN.test(String(pkg.version || ''))) throw new Error(`package version invalid: ${pkg.version}`);
    const stagedPkg = version ? { ...pkg, version } : pkg;
    await writeFile(path.join(stagingDir, 'package.json'), `${JSON.stringify(stagedPkg, null, 2)}\n`, 'utf8');
    if (pinContractVersion) {
      const compatPath = path.join(stagingDir, 'sdk', 'compat', 'compat.mjs');
      const compatSource = await readFile(compatPath, 'utf8');
      const patched = compatSource.replace(
        /export const SDK_CONTRACT_VERSION = '[^']+';/,
        `export const SDK_CONTRACT_VERSION = '${pinContractVersion}';`,
      );
      if (patched === compatSource) throw new Error('failed to pin baseline SDK_CONTRACT_VERSION');
      await writeFile(compatPath, patched, 'utf8');
    }
    return stagedPkg;
  }

  async function installTarball(id, tarballPath, expectedVersion, phaseObservation) {
    return runStep(id, `npm install --offline --no-save <temp-cache> ${path.basename(tarballPath)}`, async () => {
      if (!npmCli) return { ok: false, exitCode: 1, error: 'npm-cli.js not found next to node executable' };
      if (!existsSync(tarballPath)) return { ok: false, exitCode: 1, error: `tarball not found: ${path.basename(tarballPath)}` };
      const args = [
        'install',
        '--offline',
        '--no-audit',
        '--no-fund',
        '--ignore-scripts',
        '--no-save',
        '--package-lock=false',
        '--install-strategy=hoisted',
        '--cache',
        cacheDir,
        '--loglevel=error',
        tarballPath,
      ];
      const res = runProcess(`npm install --offline --no-save --cache <temp> ${path.basename(tarballPath)}`, process.execPath, [npmCli, ...args], {
        cwd: projectDir,
      });
      if (res.exitCode !== 0) {
        return {
          command: res.command,
          exitCode: res.exitCode ?? 1,
          ok: false,
          error: res.error || 'offline npm install failed',
          stderrTail: res.stderr,
        };
      }
      const installedPkgPath = path.join(projectDir, 'node_modules', 'agent-automation-platform', 'package.json');
      if (!existsSync(installedPkgPath)) {
        return { command: res.command, exitCode: 1, ok: false, error: 'installed package.json missing' };
      }
      if (!existsSync(path.join(projectDir, 'node_modules', 'agent-automation-platform', 'sdk', 'index.mjs'))) {
        return { command: res.command, exitCode: 1, ok: false, error: 'installed package missing sdk/index.mjs' };
      }
      const installedPkg = JSON.parse(await readFile(installedPkgPath, 'utf8'));
      if (installedPkg.name !== 'agent-automation-platform') {
        return { command: res.command, exitCode: 1, ok: false, error: `installed package name ${installedPkg.name} mismatch` };
      }
      if (expectedVersion && installedPkg.version !== expectedVersion) {
        return { command: res.command, exitCode: 1, ok: false, error: `installed version ${installedPkg.version} != expected ${expectedVersion}` };
      }
      if (phaseObservation) phaseObservation.installedVersion = installedPkg.version;
      return {
        command: res.command,
        exitCode: 0,
        ok: true,
        detail: { installedVersion: installedPkg.version, tarballSha256: await sha256File(tarballPath) },
      };
    });
  }

  async function runProjectNode(id, scriptName, args, validate) {
    return runStep(id, `node ${scriptName}${args.length ? ` ${args.join(' ')}` : ''}`, async () => {
      const res = runProcess(`node ${scriptName}`, process.execPath, [scriptName, ...args], { cwd: projectDir });
      const parsed = parseJsonOutput(res.stdout);
      if (res.exitCode !== 0) {
        return {
          command: res.command,
          exitCode: res.exitCode ?? 1,
          ok: false,
          error: parsed?.error || res.error || `${scriptName} exited non-zero`,
          stderrTail: res.stderr,
          parsed,
        };
      }
      if (!parsed) {
        return {
          command: res.command,
          exitCode: 1,
          ok: false,
          error: `${scriptName} did not emit JSON`,
          stderrTail: res.stderr,
        };
      }
      const validation = validate(parsed);
      if (!validation.ok) {
        return { command: res.command, exitCode: 1, ok: false, error: validation.error, parsed };
      }
      return { command: res.command, exitCode: 0, ok: true, parsed };
    });
  }

  try {
    let setupError = null;
    try {
      await mkdir(packDir, { recursive: true });
      await mkdir(cacheDir, { recursive: true });
      await mkdir(projectDir, { recursive: true });
      await writeFile(npmrcPath, '', 'utf8');
      await writeFile(
        path.join(projectDir, 'package.json'),
        `${JSON.stringify({ name: 'aap-sdk-install-sample-project', version: '0.0.0', private: true, type: 'module' }, null, 2)}\n`,
        'utf8',
      );
      await copyFile(path.join(root, 'examples', 'sdk-install', 'app.mjs'), path.join(projectDir, 'app.mjs'));
      await copyFile(path.join(root, 'examples', 'sdk-install', 'contract-check.mjs'), path.join(projectDir, 'contract-check.mjs'));
      await copyFile(path.join(root, 'sdk', 'compat', 'legacy-caller-v1.mjs'), path.join(projectDir, 'legacy-caller-v1.mjs'));
      const rootPkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
      currentVersion = rootPkg.version;
      if (!SEMVER_PATTERN.test(String(currentVersion || ''))) throw new Error(`root package version invalid: ${currentVersion}`);
      observations.callerHashes.baseline = await hashProjectCallers();
    } catch (error) {
      setupError = error;
    }

    if (setupError) {
      steps.push({
        id: 'pack-current',
        command: 'prepare sample workspace',
        exitCode: 1,
        durationMs: 0,
        ok: false,
        error: String(setupError?.message || setupError).slice(0, 600),
      });
      aborted = true;
      for (const id of STEP_ORDER.slice(1)) {
        if (id === 'cleanup') continue;
        steps.push({
          id,
          command: 'skipped',
          exitCode: null,
          durationMs: 0,
          ok: false,
          skipped: true,
          reason: 'skipped after workspace setup failure',
        });
      }
    } else {
      await runStep('pack-current', 'stage whitelist snapshot (no gitignored dist) and npm pack --json --offline --ignore-scripts --pack-destination <tmp>/pack', async () => {
        if (!npmCli) return { ok: false, exitCode: 1, error: 'npm-cli.js not found next to node executable' };
        await stagePackageSources(root, currentStaging);
        const args = ['pack', '--json', '--pack-destination', packDir, ...npmArgsCommon()];
        const res = runProcess('npm pack --json --offline --ignore-scripts (staged whitelist snapshot)', process.execPath, [npmCli, ...args], { cwd: currentStaging });
        if (res.exitCode !== 0) {
          return { command: res.command, exitCode: res.exitCode ?? 1, ok: false, error: res.error || 'npm pack failed', stderrTail: res.stderr };
        }
        const info = parsePackResult(res.stdout);
        if (!info) {
          return { command: res.command, exitCode: 1, ok: false, error: 'npm pack --json output not parseable', stderrTail: res.stderr };
        }
        const filePath = path.join(packDir, info.filename);
        if (!existsSync(filePath)) {
          return { command: res.command, exitCode: 1, ok: false, error: `packed tarball not found: ${info.filename}` };
        }
        const entries = listTarballEntries(filePath);
        const bytes = (await stat(filePath)).size;
        const digest = await sha256File(filePath);
        Object.assign(tarball, { name: info.filename, path: filePath, sha256: digest, bytes, files: entries });
        return {
          command: res.command,
          exitCode: 0,
          ok: true,
          detail: { name: info.filename, sha256: digest, bytes, fileCount: entries.length },
        };
      });

      await runStep('tarball-contents', 'validate tarball exact file set equals required sdk/contract/mcp runtime closure', async () => {
        if (!tarball.name) return { ok: false, exitCode: 1, error: 'tarball metadata missing' };
        const validation = validateTarballEntries(tarball.files);
        tarball.missing = validation.missing;
        tarball.unexpected = validation.unexpected;
        if (!validation.ok) {
          const parts = [];
          if (validation.missing.length > 0) parts.push(`missing required files: ${validation.missing.join(', ')}`);
          if (validation.unexpected.length > 0) parts.push(`unexpected extra files: ${validation.unexpected.join(', ')}`);
          return {
            ok: false,
            exitCode: 1,
            error: `tarball file set mismatch: ${parts.join('; ')}`,
            detail: { fileCount: tarball.files.length, missing: validation.missing, unexpected: validation.unexpected },
          };
        }
        return { ok: true, exitCode: 0, detail: { fileCount: tarball.files.length, missing: [], unexpected: [] } };
      });

      await runStep('pack-baseline-v1', 'stage baseline whitelist snapshot and npm pack --offline (simulated v1.0.0 baseline tarball)', async () => {
        if (!npmCli) return { ok: false, exitCode: 1, error: 'npm-cli.js not found next to node executable' };
        const basePkg = JSON.parse(await readFile(path.join(baselineRoot, 'package.json'), 'utf8'));
        if (!SEMVER_PATTERN.test(String(basePkg.version || ''))) throw new Error(`baseline package version invalid: ${basePkg.version}`);
        const simulatedVersion = `${basePkg.version}-sim-v1`;
        baselineVersion = simulatedVersion;
        await stagePackageSources(baselineRoot, baselineStaging, {
          version: simulatedVersion,
          pinContractVersion: REQUIRED_CONTRACT_VERSIONS.baseline,
        });
        const args = ['pack', '--json', '--pack-destination', packDir, ...npmArgsCommon()];
        const res = runProcess('npm pack --offline (simulated baseline v1.0.0)', process.execPath, [npmCli, ...args], { cwd: baselineStaging });
        if (res.exitCode !== 0) {
          return { command: res.command, exitCode: res.exitCode ?? 1, ok: false, error: res.error || 'baseline npm pack failed', stderrTail: res.stderr };
        }
        const info = parsePackResult(res.stdout);
        if (!info) return { command: res.command, exitCode: 1, ok: false, error: 'baseline pack output not parseable', stderrTail: res.stderr };
        const filePath = path.join(packDir, info.filename);
        if (!existsSync(filePath)) return { command: res.command, exitCode: 1, ok: false, error: `baseline tarball not found: ${info.filename}` };
        const entries = listTarballEntries(filePath);
        const validation = validateTarballEntries(entries);
        const bytes = (await stat(filePath)).size;
        const digest = await sha256File(filePath);
        Object.assign(baselineTarball, {
          name: info.filename,
          path: filePath,
          sha256: digest,
          bytes,
          files: entries,
          missing: validation.missing,
          unexpected: validation.unexpected,
          version: simulatedVersion,
        });
        if (!validation.ok) {
          const parts = [];
          if (validation.missing.length > 0) parts.push(`missing required files: ${validation.missing.join(', ')}`);
          if (validation.unexpected.length > 0) parts.push(`unexpected extra files: ${validation.unexpected.join(', ')}`);
          return {
            command: res.command,
            exitCode: 1,
            ok: false,
            error: `baseline tarball file set mismatch: ${parts.join('; ')}`,
            detail: { fileCount: entries.length, missing: validation.missing, unexpected: validation.unexpected },
          };
        }
        return {
          command: res.command,
          exitCode: 0,
          ok: true,
          detail: { name: info.filename, sha256: digest, bytes, version: simulatedVersion, simulated: true },
        };
      });

      await installTarball('install-baseline-v1', baselineTarball.path || path.join(packDir, 'missing-baseline.tgz'), baselineVersion, observations.baseline);

      const baselineApp = await runProjectNode(
        'baseline-app-sample',
        'app.mjs',
        ['--data-dir', path.join(workspace, 'data-baseline-app')],
        parsed => validateAppSample(parsed, REQUIRED_CONTRACT_VERSIONS.baseline),
      );
      if (baselineApp?.step) {
        const parsed = baselineApp.res?.parsed;
        observations.baseline.app = {
          ok: baselineApp.step.ok,
          exitCode: baselineApp.step.exitCode,
          ...(parsed ? { sdkVersion: parsed.sdkVersion ?? null, contractVersion: parsed.contractVersion ?? null, checks: parsed.checks ?? null } : {}),
        };
      }

      const baselineLegacy = await runProjectNode('baseline-legacy-caller', 'legacy-caller-v1.mjs', [], validateLegacySample);
      if (baselineLegacy?.res?.parsed || baselineLegacy?.step) {
        const parsed = baselineLegacy.res?.parsed;
        observations.baseline.legacy = {
          ok: baselineLegacy.step.ok,
          exitCode: baselineLegacy.step.exitCode,
          ...(parsed ? { sdkVersion: parsed.sdkVersion ?? null, contractVersion: parsed.contractVersion ?? null, writeCount: parsed.writeCount ?? null } : {}),
        };
      }

      const baselineCheck = await runProjectNode(
        'baseline-contract-check',
        'contract-check.mjs',
        [],
        parsed => validateContractCheck(parsed, {
          expectedVersion: baselineVersion,
          expectedContractVersion: REQUIRED_CONTRACT_VERSIONS.baseline,
        }),
      );
      if (baselineCheck?.res?.parsed) {
        const parsed = baselineCheck.res.parsed;
        observations.baseline.contractCheck = parsed;
        observations.baseline.installedVersion = parsed.packageVersion ?? observations.baseline.installedVersion;
        observations.baseline.installedContractVersion = parsed.capabilitiesContractVersion ?? null;
      }

      await installTarball('upgrade-install-current', tarball.path || path.join(packDir, 'missing-current.tgz'), currentVersion, observations.upgraded);

      await runStep('upgrade-caller-unchanged', 'sha256 caller samples before vs after upgrade (must be identical)', async () => {
        const upgradedHashes = await hashProjectCallers();
        observations.callerHashes.upgraded = upgradedHashes;
        const baselineHashes = observations.callerHashes.baseline || {};
        const changed = callerFiles.filter(name => upgradedHashes[name] !== baselineHashes[name]);
        observations.upgraded.callerUnchanged = changed.length === 0;
        if (changed.length > 0) {
          return { ok: false, exitCode: 1, error: `caller source changed across upgrade: ${changed.join(', ')}` };
        }
        return { ok: true, exitCode: 0, detail: { files: callerFiles.length, unchanged: true } };
      });

      const upgradeLegacy = await runProjectNode('upgrade-legacy-caller', 'legacy-caller-v1.mjs', [], validateLegacySample);
      if (upgradeLegacy?.step) {
        const parsed = upgradeLegacy.res?.parsed;
        observations.upgraded.legacy = {
          ok: upgradeLegacy.step.ok,
          exitCode: upgradeLegacy.step.exitCode,
          ...(parsed ? { sdkVersion: parsed.sdkVersion ?? null, contractVersion: parsed.contractVersion ?? null, writeCount: parsed.writeCount ?? null } : {}),
        };
      }

      const upgradeApp = await runProjectNode(
        'upgrade-app-sample',
        'app.mjs',
        ['--data-dir', path.join(workspace, 'data-upgrade-app')],
        parsed => validateAppSample(parsed, REQUIRED_CONTRACT_VERSIONS.current),
      );
      if (upgradeApp?.step) {
        const parsed = upgradeApp.res?.parsed;
        observations.upgraded.app = {
          ok: upgradeApp.step.ok,
          exitCode: upgradeApp.step.exitCode,
          ...(parsed ? { sdkVersion: parsed.sdkVersion ?? null, contractVersion: parsed.contractVersion ?? null, checks: parsed.checks ?? null } : {}),
        };
      }

      const upgradeCheck = await runProjectNode(
        'upgrade-contract-check',
        'contract-check.mjs',
        [],
        parsed => validateContractCheck(parsed, {
          expectedVersion: currentVersion,
          expectedContractVersion: REQUIRED_CONTRACT_VERSIONS.current,
        }),
      );
      if (upgradeCheck?.res?.parsed) {
        const parsed = upgradeCheck.res.parsed;
        observations.upgraded.contractCheck = parsed;
        observations.upgraded.installedVersion = parsed.packageVersion ?? observations.upgraded.installedVersion;
        observations.upgraded.installedContractVersion = parsed.capabilitiesContractVersion ?? null;
        observations.upgraded.v1Compatibility = parsed.v1Compatibility ?? null;
        observations.upgraded.v1Surface = parsed.v1Surface ?? null;
      }

      await runStep('breaking-v2-precheck', 'detect contract-v2-breaking before installing v2 (major_mismatch + surface gaps)', async () => {
        const parsed = observations.upgraded.contractCheck;
        const issues = [];
        if (!parsed) {
          issues.push('upgraded contract-check result missing');
        } else {
          if (parsed.v2Compatibility?.compatible !== false) issues.push(`v2 compatibility not rejected: ${JSON.stringify(parsed.v2Compatibility)}`);
          if (parsed.v2Compatibility?.reason !== 'major_mismatch') issues.push(`v2 reason is ${parsed.v2Compatibility?.reason}`);
          if (parsed.v2Surface?.ok !== false) issues.push('v2 surface check did not reject');
          const surfaceIssues = Array.isArray(parsed.v2Surface?.issues) ? parsed.v2Surface.issues : [];
          for (const requiredIssue of REQUIRED_V2_SURFACE_ISSUES) {
            if (!surfaceIssues.includes(requiredIssue)) issues.push(`v2 surface missing issue ${requiredIssue}`);
          }
        }
        const installedPkgPath = path.join(projectDir, 'node_modules', 'agent-automation-platform', 'package.json');
        let installedVersionAfter = null;
        if (existsSync(installedPkgPath)) {
          installedVersionAfter = JSON.parse(await readFile(installedPkgPath, 'utf8')).version;
        }
        const installedVersionBefore = observations.upgraded.installedVersion || null;
        if (installedVersionAfter !== installedVersionBefore) {
          issues.push(`installed version changed during v2 precheck: ${installedVersionBefore} -> ${installedVersionAfter}`);
        }
        if (installedVersionAfter !== currentVersion) {
          issues.push(`installed version after precheck ${installedVersionAfter} != current ${currentVersion}`);
        }
        const blocked = issues.length === 0;
        observations.breakingV2 = {
          blocked,
          v2Compatibility: parsed?.v2Compatibility ?? null,
          v2Surface: parsed?.v2Surface ?? null,
          requiredSurfaceIssues: [...REQUIRED_V2_SURFACE_ISSUES],
          installedVersionBefore,
          installedVersionAfter,
        };
        if (!blocked) {
          return { ok: false, exitCode: 1, error: issues.join('; '), detail: { blocked: false, issues } };
        }
        return {
          ok: true,
          exitCode: 0,
          detail: {
            blocked: true,
            reason: parsed.v2Compatibility.reason,
            surfaceIssues: parsed.v2Surface.issues,
            installedVersionBefore,
            installedVersionAfter,
          },
        };
      });

      const rollbackTarget = rollbackTarballOverride || baselineTarball.path || path.join(packDir, 'missing-rollback.tgz');
      await installTarball('rollback-install-baseline', rollbackTarget, baselineVersion, observations.rollback);

      const rollbackLegacy = await runProjectNode('rollback-legacy-caller', 'legacy-caller-v1.mjs', [], validateLegacySample);
      if (rollbackLegacy?.step) {
        const parsed = rollbackLegacy.res?.parsed;
        observations.rollback.legacy = {
          ok: rollbackLegacy.step.ok,
          exitCode: rollbackLegacy.step.exitCode,
          ...(parsed ? { sdkVersion: parsed.sdkVersion ?? null, contractVersion: parsed.contractVersion ?? null, writeCount: parsed.writeCount ?? null } : {}),
        };
      }

      const rollbackApp = await runProjectNode(
        'rollback-app-sample',
        'app.mjs',
        ['--data-dir', path.join(workspace, 'data-rollback-app')],
        parsed => validateAppSample(parsed, REQUIRED_CONTRACT_VERSIONS.baseline),
      );
      if (rollbackApp?.step) {
        const parsed = rollbackApp.res?.parsed;
        observations.rollback.app = {
          ok: rollbackApp.step.ok,
          exitCode: rollbackApp.step.exitCode,
          ...(parsed ? { sdkVersion: parsed.sdkVersion ?? null, contractVersion: parsed.contractVersion ?? null, checks: parsed.checks ?? null } : {}),
        };
      }

      await runStep('rollback-contract-check', 'verify rollback package/contract version, frozen v1 surface and unchanged callers', async () => {
        const processRes = runProcess('node contract-check.mjs', process.execPath, ['contract-check.mjs'], { cwd: projectDir });
        const parsed = parseJsonOutput(processRes.stdout);
        if (parsed) {
          observations.rollback.contractCheck = parsed;
          observations.rollback.installedVersion = parsed.packageVersion ?? observations.rollback.installedVersion;
          observations.rollback.installedContractVersion = parsed.capabilitiesContractVersion ?? null;
        }
        let failure = null;
        if (processRes.exitCode !== 0) {
          failure = { error: parsed?.error || processRes.error || 'rollback contract-check failed', stderrTail: processRes.stderr };
        } else {
          const validation = validateContractCheck(parsed, {
            expectedVersion: baselineVersion,
            expectedContractVersion: REQUIRED_CONTRACT_VERSIONS.baseline,
          });
          if (!validation.ok) failure = { error: validation.error };
        }
        const rollbackHashes = await hashProjectCallers();
        observations.callerHashes.rollback = rollbackHashes;
        const baselineHashes = observations.callerHashes.baseline || {};
        const changed = callerFiles.filter(name => rollbackHashes[name] !== baselineHashes[name]);
        observations.rollback.callerUnchanged = changed.length === 0;
        if (changed.length > 0) {
          failure = { error: `caller source changed across rollback: ${changed.join(', ')}` };
        }
        if (failure) {
          return {
            command: processRes.command,
            exitCode: processRes.exitCode && processRes.exitCode !== 0 ? processRes.exitCode : 1,
            ok: false,
            error: failure.error,
            ...(failure.stderrTail ? { stderrTail: failure.stderrTail } : {}),
          };
        }
        return {
          command: processRes.command,
          exitCode: 0,
          ok: true,
          detail: { installedVersion: observations.rollback.installedVersion, unchangedCallers: true },
        };
      });
    }
  } finally {
    // Cleanup is always recorded as the last step and always removes the temporary workspace.
    await runStep('cleanup', 'remove temporary workspace (project, npm cache, pack, baseline staging)', async () => {
      await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      if (existsSync(workspace)) return { ok: false, exitCode: 1, error: 'temporary workspace still exists after cleanup' };
      return { ok: true, exitCode: 0 };
    }, { force: true });
  }

  const baselineOk = observations.baseline;
  const upgradedOk = observations.upgraded;
  const rollbackOk = observations.rollback;
  const stepById = new Map(steps.map(step => [step.id, step]));
  const stepOk = id => stepById.get(id)?.ok === true;

  const callerHashes = observations.callerHashes;
  const callerCodeUnchanged = Boolean(
    callerHashes.baseline
      && callerHashes.upgraded
      && callerFiles.every(name => callerHashes.baseline[name] === callerHashes.upgraded[name])
      && (!callerHashes.rollback || callerFiles.every(name => callerHashes.baseline[name] === callerHashes.rollback[name])),
  );

  const conclusions = {
    offlineInstall: Boolean(
      stepOk('pack-current')
      && stepOk('tarball-contents')
      && stepOk('pack-baseline-v1')
      && stepOk('install-baseline-v1')
      && stepOk('upgrade-install-current')
      && tarball.missing.length === 0
      && baselineTarball.missing.length === 0,
    ),
    capabilitiesBindExecuteReadbackDisconnect: Boolean(
      baselineOk.app.ok === true
      && baselineOk.legacy.ok === true
      && upgradedOk.app.ok === true
      && upgradedOk.legacy.ok === true
      && baselineOk.installedContractVersion === REQUIRED_CONTRACT_VERSIONS.baseline,
    ),
    compatibleUpgrade: Boolean(
      stepOk('upgrade-install-current')
      && stepOk('upgrade-caller-unchanged')
      && stepOk('upgrade-legacy-caller')
      && stepOk('upgrade-app-sample')
      && stepOk('upgrade-contract-check')
      && baselineOk.legacy.ok === true
      && baselineOk.app.ok === true
      && baselineOk.contractCheck?.v1Surface?.ok === true
      && upgradedOk.legacy.ok === true
      && upgradedOk.app.ok === true
      && upgradedOk.callerUnchanged === true
      && upgradedOk.installedContractVersion === REQUIRED_CONTRACT_VERSIONS.current
      && upgradedOk.contractCheck?.v1Compatibility?.compatible === true
      && upgradedOk.contractCheck?.v1Surface?.ok === true,
    ),
    callerCodeUnchanged,
    breakingV2DetectedBeforeUpgrade: Boolean(stepOk('breaking-v2-precheck') && observations.breakingV2.blocked === true),
    rollbackOldSamplePassed: Boolean(
      stepOk('rollback-install-baseline')
      && stepOk('rollback-legacy-caller')
      && stepOk('rollback-app-sample')
      && stepOk('rollback-contract-check')
      && rollbackOk.installedContractVersion === REQUIRED_CONTRACT_VERSIONS.baseline
      && rollbackOk.legacy.ok === true
      && rollbackOk.app.ok === true
      && rollbackOk.callerUnchanged === true,
    ),
    allStepsExitZero: steps.length === STEP_ORDER.length && steps.every(step => step.ok === true && step.exitCode === 0 && step.skipped !== true),
  };

  const document = {
    kind: SAMPLE_KIND,
    version: SAMPLE_VERSION,
    schemaVersion: 1,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      npmCli: npmCli ? path.basename(npmCli) : null,
    },
    contracts: {
      baseline: REQUIRED_CONTRACT_VERSIONS.baseline,
      current: REQUIRED_CONTRACT_VERSIONS.current,
      breaking: REQUIRED_CONTRACT_VERSIONS.breaking,
    },
    tarball: {
      name: tarball.name,
      sha256: tarball.sha256,
      bytes: tarball.bytes,
      files: tarball.files,
      missing: tarball.missing,
      unexpected: tarball.unexpected,
    },
    baselineTarball: {
      name: baselineTarball.name,
      sha256: baselineTarball.sha256,
      bytes: baselineTarball.bytes,
      files: baselineTarball.files,
      missing: baselineTarball.missing,
      unexpected: baselineTarball.unexpected,
      simulated: true,
      version: baselineTarball.version,
      contractVersion: baselineTarball.contractVersion,
    },
    steps,
    observations,
    conclusions,
    gaps: [...GAPS],
  };
  const classification = classifyInstallSample(document);
  document.summary = {
    ok: classification.ok,
    exitCode: classification.exitCode,
    passedSteps: steps.filter(step => step.ok === true && step.exitCode === 0 && step.skipped !== true).length,
    totalSteps: steps.length,
    issues: classification.issues,
  };

  if (outPath) {
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  }
  return document;
}

function formatHumanSummary(document, outPath) {
  const lines = [];
  lines.push(`AAP KR1.5 SDK Install Sample (${document.kind} v${document.version})`);
  lines.push(`tarball: ${document.tarball.name} sha256=${document.tarball.sha256} bytes=${document.tarball.bytes} missing=${document.tarball.missing.length}`);
  lines.push(`baseline(simulated): ${document.baselineTarball.name} sha256=${document.baselineTarball.sha256} version=${document.baselineTarball.version}`);
  lines.push('steps:');
  for (const step of document.steps) {
    if (step.skipped) {
      lines.push(`  ${step.id}: SKIPPED (${step.reason || 'skipped'})`);
    } else {
      lines.push(`  ${step.id}: exit=${step.exitCode} ok=${step.ok} ${step.durationMs}ms${step.error ? ` error=${step.error}` : ''}`);
    }
  }
  lines.push(`conclusions: ${Object.entries(document.conclusions).map(([key, value]) => `${key}=${value}`).join(' ')}`);
  lines.push(`summary: ok=${document.summary.ok} exitCode=${document.summary.exitCode} steps=${document.summary.passedSteps}/${document.summary.totalSteps}`);
  if (document.summary.issues.length > 0) {
    for (const issue of document.summary.issues) lines.push(`  issue: ${issue}`);
  }
  if (outPath) lines.push(`evidence written: ${outPath}`);
  lines.push('note: 离线模拟；真实发布通道升级/回滚/热切待验证/待授权。');
  return lines.join('\n');
}

function parseArgs(argv) {
  const options = { json: false, out: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--out') {
      const value = argv[index + 1];
      if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
        throw new Error('--out 需要一个仓库外文件路径');
      }
      options.out = value;
      index += 1;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (options.out && isInside(REPO_ROOT, options.out)) {
    throw new Error('--out 必须位于仓库外（避免污染工作树）');
  }
  return options;
}

export async function main(argv = process.argv.slice(2), { root = REPO_ROOT } = {}) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`error: ${error.message}`);
    console.error('usage: node scripts/okr-sdk-install-sample.mjs --out <path-outside-repo> [--json]');
    return 2;
  }
  if (options.help) {
    console.log('usage: node scripts/okr-sdk-install-sample.mjs --out <path-outside-repo> [--json]');
    return 0;
  }
  const document = await runSdkInstallSample({ root, out: options.out });
  if (options.json) {
    console.log(JSON.stringify(document, null, 2));
  } else {
    console.log(formatHumanSummary(document, options.out || null));
  }
  return document.summary.exitCode;
}

const isMain = (() => {
  try {
    return path.resolve(process.argv[1] || '') === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main().then(code => {
    process.exitCode = code;
  }).catch(error => {
    console.error(error?.stack || String(error));
    process.exitCode = 1;
  });
}
