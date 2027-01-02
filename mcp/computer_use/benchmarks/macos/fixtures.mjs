// macOS Computer Use 真机验收夹具：编译/启动自建 AppKit 夹具、等待窗口与状态读回、剪贴板快照工具。
// 仅依赖 Node 内置模块与系统 swiftc / cargo；所有窗口状态与临时文件都放在系统临时目录并自清理。
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, constants, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { HelperClient } from '../../helper-client.mjs';
import { desktopHelperCandidates } from '../../../shared/desktop-helper.mjs';

const execFileAsync = promisify(execFile);

export const MACOS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const COMPUTER_DIR = path.resolve(MACOS_DIR, '..', '..');
export const REPO_ROOT = path.resolve(COMPUTER_DIR, '..', '..');
export const FIXTURE_SOURCE = path.join(MACOS_DIR, 'FixtureApp.swift');
export const FIXTURE_APP_NAME = 'AapMacFixture';
export const FIXTURE_CACHE_DIR = path.join(COMPUTER_DIR, 'benchmarks', '.cache', 'macos');
export const FIXTURE_BINARY = path.join(FIXTURE_CACHE_DIR, FIXTURE_APP_NAME);

async function exists(file) {
  try {
    await access(file, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function executable(file) {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function ensureMacosFixtureBinary({ force = false } = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('macOS AppKit FixtureApp 仅支持在 macOS 上编译运行。');
  }
  const compiler = await exists('/usr/bin/swiftc') ? '/usr/bin/swiftc' : null;
  if (!compiler) {
    throw new Error('未找到 /usr/bin/swiftc：请安装 Xcode 命令行工具（xcode-select --install）后重试。');
  }
  const source = await readFile(FIXTURE_SOURCE);
  const digest = createHash('sha256').update(source).digest('hex');
  const stampPath = path.join(FIXTURE_CACHE_DIR, '.fixture.sha256');
  if (!force && await executable(FIXTURE_BINARY)) {
    const stamp = await readFile(stampPath, 'utf8').catch(() => '');
    if (stamp.trim() === digest) return { binaryPath: FIXTURE_BINARY, rebuilt: false };
  }
  await mkdir(FIXTURE_CACHE_DIR, { recursive: true });
  try {
    await execFileAsync(compiler, [
      '-O',
      '-framework', 'AppKit',
      '-framework', 'Foundation',
      FIXTURE_SOURCE,
      '-o', FIXTURE_BINARY,
    ], { windowsHide: true, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error).trim().slice(-1600);
    throw new Error(`swiftc 编译 macOS FixtureApp 失败：${detail}`);
  }
  await writeFile(stampPath, `${digest}\n`, 'utf8');
  return { binaryPath: FIXTURE_BINARY, rebuilt: true };
}

async function findCargo(env) {
  const dirs = String(env.PATH ?? '').split(path.delimiter).filter(Boolean);
  dirs.push(path.join(homedir(), '.cargo', 'bin'));
  for (const dir of dirs) {
    const candidate = path.join(dir, 'cargo');
    if (path.isAbsolute(candidate) && await executable(candidate)) return candidate;
  }
  return null;
}

/**
 * 解析当前源码树的 macOS Companion helper：
 * 优先 AAP_COMPUTER_HELPER_BIN 与仓库 release 构建产物（确保验收针对当前提交），其次预编译/已安装 App，
 * 缺失时显式 cargo build --release，失败给出可操作诊断。
 */
export async function resolveMacosHelperBinary({ env = process.env, buildIfMissing = true } = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('macOS 真机验收脚本仅支持在 macOS 上运行。');
  }
  const override = env.AAP_COMPUTER_HELPER_BIN?.trim();
  if (override) {
    if (!await executable(override)) throw new Error(`AAP_COMPUTER_HELPER_BIN 不可执行：${override}`);
    return { binaryPath: override, source: 'env' };
  }
  const release = path.join(COMPUTER_DIR, 'helper', 'target', 'release', 'aap-desktop-helper');
  if (await executable(release)) return { binaryPath: release, source: 'local-build' };
  const candidates = desktopHelperCandidates({
    computerDirs: [COMPUTER_DIR],
    platform: 'darwin',
    arch: process.arch,
    home: homedir(),
  });
  for (const candidate of candidates) {
    if (await executable(candidate)) return { binaryPath: candidate, source: 'installed' };
  }
  if (!buildIfMissing) {
    throw new Error(`未找到 macOS helper，且 buildIfMissing=false。查找位置：${[release, ...candidates].join(', ')}`);
  }
  const cargo = await findCargo(env);
  if (!cargo) {
    throw new Error(`未找到 macOS helper，且 PATH 中没有 cargo。修复：安装 Rust 工具链，或设置 AAP_COMPUTER_HELPER_BIN 指向可用 helper。已查找 ${release}`);
  }
  const helperDir = path.join(COMPUTER_DIR, 'helper');
  try {
    await execFileAsync(cargo, ['build', '--release', '--locked', '--manifest-path', path.join(helperDir, 'Cargo.toml')], {
      cwd: helperDir,
      env,
      windowsHide: true,
      timeout: 300_000,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error).trim().slice(-1600);
    throw new Error(`cargo build --release 构建 macOS helper 失败：${detail}`);
  }
  if (!await executable(release)) throw new Error(`cargo build 完成但未找到产物：${release}`);
  return { binaryPath: release, source: 'built' };
}

export function createMacosHelperClient(binaryPath, { requestTimeoutMs = 20_000 } = {}) {
  return new HelperClient({ command: binaryPath, args: [] }, { requestTimeoutMs });
}

export function findFixtureWindow(list, { pid, title } = {}) {
  if (!list?.windows) return null;
  return list.windows.find(window =>
    window.appName === FIXTURE_APP_NAME
    && (pid === undefined || window.pid === pid)
    && (title === undefined || !window.title || window.title === title)) ?? null;
}

export async function waitForFixtureWindow(helper, { pid, title, timeoutMs = 12_000, intervalMs = 80 } = {}) {
  const deadline = performance.now() + timeoutMs;
  let lastError = null;
  while (performance.now() < deadline) {
    try {
      const list = await helper.call('list_windows');
      const window = findFixtureWindow(list, { pid, title });
      if (window) return window;
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`等待夹具窗口超时（pid=${pid} title=${title}）：${lastError?.message ?? '窗口未出现在 list_windows'}`);
}

export async function readFixtureState(stateFile) {
  const raw = await readFile(stateFile, 'utf8');
  return JSON.parse(raw);
}

export function matchesState(state, expected) {
  if (typeof expected === 'function') return expected(state) === true;
  for (const [key, value] of Object.entries(expected)) {
    const actual = state[key];
    if (typeof value === 'function') {
      if (!value(actual)) return false;
    } else if (Array.isArray(value) || (value && typeof value === 'object')) {
      if (JSON.stringify(actual) !== JSON.stringify(value)) return false;
    } else if (actual !== value) {
      return false;
    }
  }
  return true;
}

/**
 * 启动原生 AppKit 夹具并等待其窗口与 ready 状态。
 * 返回对象提供状态读回、期望等待与幂等清理（结束进程 + 删除临时目录）。
 */
export async function launchMacosFixture(helper, {
  binaryPath,
  scene = 'workspace',
  title,
  x = 120,
  y = 100,
  width,
  height,
  workDir,
  label,
  timeoutMs = 15_000,
} = {}) {
  const bin = binaryPath ?? (await ensureMacosFixtureBinary()).binaryPath;
  const runDir = workDir
    ? path.join(workDir, `${label || scene}-${randomUUID().slice(0, 8)}`)
    : await mkdtemp(path.join(tmpdir(), 'aap-macos-fixture-'));
  await mkdir(runDir, { recursive: true });
  const stateFile = path.join(runDir, 'state.json');
  const windowTitle = title ?? ({
    visual: 'AAP Visual Fixture',
    sensitive: 'Enter Password — AAP Sensitive Fixture',
  }[scene] ?? 'AAP macOS Fixture Studio');
  const args = [
    '--scene', scene,
    '--state-file', stateFile,
    '--title', windowTitle,
    '--x', String(Math.round(x)),
    '--y', String(Math.round(y)),
  ];
  if (width !== undefined) args.push('--width', String(Math.round(width)));
  if (height !== undefined) args.push('--height', String(Math.round(height)));

  const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderrTail = '';
  child.stderr?.on('data', chunk => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
  });
  let exited = false;
  let exitInfo = null;
  child.once('exit', (code, signal) => {
    exited = true;
    exitInfo = { code, signal };
  });

  const cleanup = async () => {
    if (!exited && child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        child.once('exit', finish);
        try { child.kill('SIGTERM'); } catch {}
        const timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL'); } catch {}
          }
          finish();
        }, 1500);
        timer.unref?.();
      });
    }
    await rm(runDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    const deadline = performance.now() + timeoutMs;
    let ready = false;
    let lastStateError = null;
    while (performance.now() < deadline) {
      if (exited) {
        throw new Error(`夹具进程提前退出（${JSON.stringify(exitInfo)}）：${stderrTail.trim() || '无 stderr'}`);
      }
      try {
        const state = await readFixtureState(stateFile);
        if (state.ready === true) {
          ready = true;
          break;
        }
      } catch (error) {
        lastStateError = error;
      }
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    if (!ready) {
      throw new Error(`等待夹具状态文件就绪超时（${stateFile}）：${lastStateError?.message || stderrTail.trim() || '未写入 ready=true'}`);
    }
    const window = await waitForFixtureWindow(helper, { pid: child.pid, title: windowTitle, timeoutMs: Math.max(2000, deadline - performance.now()) });

    return {
      scene,
      title: windowTitle,
      pid: child.pid,
      windowId: window.windowId,
      window,
      stateFile,
      runDir,
      binaryPath: bin,
      stderrTail: () => stderrTail,
      async refreshWindow() {
        const list = await helper.call('list_windows');
        return findFixtureWindow(list, { pid: child.pid, title: windowTitle });
      },
      async readState() {
        return await readFixtureState(stateFile);
      },
      async waitForState(expected, { timeout = 3000, interval = 50 } = {}) {
        const stateDeadline = performance.now() + timeout;
        let last = null;
        while (performance.now() < stateDeadline) {
          try {
            last = await readFixtureState(stateFile);
            if (matchesState(last, expected)) return last;
          } catch {}
          await new Promise(resolve => setTimeout(resolve, interval));
        }
        const expectation = typeof expected === 'function' ? 'predicate' : JSON.stringify(expected);
        const summary = last ? JSON.stringify(last, ['scene', 'title', 'submitted', 'submittedTitle', 'urgent', 'clickCount', 'ocrClickCount', 'scrollY', 'commandCount', 'lastCommand', 'dialogOpen', 'dialogConfirmed', 'notesFocused', 'isKeyWindow', 'ready']) : '不可读';
        throw new Error(`等待夹具状态超时（${expectation}）；最后状态：${summary}`);
      },
      close: cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

// ---------- Clipboard snapshot tooling (via the same fixture binary, no GUI) ----------

export async function dumpClipboard(binaryPath, file) {
  await execFileAsync(binaryPath, ['--clipboard-dump', file], { windowsHide: true, timeout: 10_000 });
  return JSON.parse(await readFile(file, 'utf8'));
}

export async function restoreClipboard(binaryPath, file) {
  await execFileAsync(binaryPath, ['--clipboard-restore', file], { windowsHide: true, timeout: 10_000 });
}

export async function setClipboardText(binaryPath, text) {
  await execFileAsync(binaryPath, ['--clipboard-set-text', text], { windowsHide: true, timeout: 10_000 });
}

export async function setClipboardImage(binaryPath) {
  await execFileAsync(binaryPath, ['--clipboard-set-image'], { windowsHide: true, timeout: 10_000 });
}

export function clipboardSnapshotsEqual(a, b) {
  if (!a || !b) return false;
  return JSON.stringify(a.types) === JSON.stringify(b.types)
    && JSON.stringify(a.data) === JSON.stringify(b.data);
}
