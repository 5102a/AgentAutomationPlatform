import { execFile } from 'node:child_process';
import { existsSync, openSync, readFileSync, readSync, realpathSync, closeSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv, promisify } from 'node:util';

const exec = promisify(execFile);

/**
 * 本机运维启动器适配器（`aap service` / `aap release` / `aap backup` / `aap restore`）。
 *
 * `service start/stop` 等待 Python 控制进程的 JSON 回执，常驻监督器由 Python 启动。
 * 发版、备份、恢复和迁移保留 Node 脚本的原始输出，其余校验可读取启动器日志增量。
 * Windows 子进程通过绝对程序路径和参数数组运行，并设置 `windowsHide: true`。
 */

export interface LauncherRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly detached?: boolean;
  readonly pid?: number;
}

export interface LauncherRunOptions {
  readonly timeoutMs?: number;
}

export type LauncherRunner = (
  args: readonly string[],
  options?: LauncherRunOptions,
) => Promise<LauncherRunResult>;

const MAX_LOG_TAIL_BYTES = 16 * 1024;

export function resolveRepoLauncher(
  moduleUrl: string = import.meta.url,
  env: NodeJS.ProcessEnv = process.env,
): { readonly root: string; readonly launcherPath: string } {
  const override = (env.AAP_CODE_LAUNCHER ?? '').trim();
  if (override !== '' && isAbsolute(override) && existsSync(override)) {
    return { root: resolve(dirname(override), '..'), launcherPath: override };
  }
  let dir = dirname(fileURLToPath(moduleUrl));
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = join(dir, 'scripts', 'windows.pyw');
    if (existsSync(candidate)) return { root: dir, launcherPath: candidate };
    const isRoot = existsSync(join(dir, 'package.json'));
    const parent = dirname(dir);
    if (isRoot || parent === dir) break;
    dir = parent;
  }
  throw new Error('找不到本机启动器 scripts/windows.pyw，请确认在 AAP 仓库或有效发行目录内运行。');
}

function resolvePythonw(env: NodeJS.ProcessEnv): string {
  const configured = (env.AAP_RSI_PYTHONW ?? '').trim();
  if (configured !== '') {
    if (!isAbsolute(configured) || basename(configured).toLowerCase() !== 'pythonw.exe'
      || !statSync(configured, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('Windows 上 AAP_RSI_PYTHONW 必须指向已存在的绝对 pythonw.exe 路径。');
    }
    return configured;
  }
  const dirs = (env.PATH ?? env.Path ?? '').split(';').map(item => item.trim()).filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, 'pythonw.exe');
    if (isAbsolute(candidate) && existsSync(candidate)) return candidate;
  }
  throw new Error('未找到 pythonw.exe，请设置 AAP_RSI_PYTHONW 指向绝对路径。');
}

export function resolveServiceHostRoot(launcherPath: string, env: NodeJS.ProcessEnv): string {
  const configured = env.AAP_LAUNCHER_ROOT?.trim();
  if (configured) {
    if (!isAbsolute(configured) || !statSync(configured, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('AAP_LAUNCHER_ROOT 必须指向已存在的绝对目录。');
    }
    return realpathSync(configured);
  }

  // Match the Python launcher so bootstrap settings are read from the writable host.
  const launcherRoot = dirname(dirname(realpathSync(launcherPath)));
  const releases = dirname(launcherRoot);
  const local = dirname(releases);
  if (basename(releases) === 'releases' && basename(local) === '.local'
    && /^[a-f0-9]{40}$/.test(basename(launcherRoot))) {
    return dirname(local);
  }
  // 独立安装的 CLI 位于 updates/snapshots/<release>/platform，无本地 .env/.local：
  // 若当前工作目录包含 .env 或 .local/releases，则自动以此作为宿主机运行根。
  if (!existsSync(join(launcherRoot, '.env'))) {
    const cwd = process.cwd();
    if (existsSync(join(cwd, '.env')) || existsSync(join(cwd, '.local', 'releases'))) {
      return realpathSync(cwd);
    }
  }
  return launcherRoot;
}

function resolveServicePython(root: string, env: NodeJS.ProcessEnv): string {
  const envFile = join(root, '.env');
  const settings = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {};
  const configured = env.AAP_SERVICE_PYTHON?.trim() || settings.AAP_SERVICE_PYTHON?.trim();
  if (configured) {
    if (!isAbsolute(configured) || !statSync(configured, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('AAP_SERVICE_PYTHON 必须指向已存在的绝对可执行文件。');
    }
    if (process.platform === 'win32' && basename(configured).toLowerCase() !== 'pythonw.exe') {
      throw new Error('Windows 上 AAP_SERVICE_PYTHON 必须指向 pythonw.exe。');
    }
    return configured;
  }
  if (process.platform !== 'win32') return 'python3';
  return resolvePythonw({
    ...env,
    AAP_RSI_PYTHONW: env.AAP_RSI_PYTHONW?.trim() || settings.AAP_RSI_PYTHONW,
  });
}

/** 与 `scripts/windows.pyw` 同口径：优先使用 `.local/node-v26.13.1-win-x64/node.exe`，其次当前运行时 `process.execPath`。 */
export function resolvePortableNode(root: string): string {
  const portable = join(root, '.local', 'node-v26.13.1-win-x64', 'node.exe');
  if (process.platform === 'win32' && existsSync(portable)) return portable;
  return process.execPath;
}

function fileSizeOrZero(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

export function readLogDelta(filePath: string, offset: number, maxBytes = MAX_LOG_TAIL_BYTES): string {
  try {
    const size = statSync(filePath).size;
    if (size <= offset) return '';
    const start = Math.max(offset, size - maxBytes);
    const len = size - start;
    if (len <= 0) return '';
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(len);
      const readBytes = readSync(fd, buf, 0, len, start);
      return buf.subarray(0, readBytes).toString('utf8').trim();
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

function defaultTimeoutFor(mode: string | undefined): number {
  if (mode === 'test' || mode === 'browser-test') return 1_800_000;
  return 600_000;
}

async function runCaptured(
  program: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout?: number },
): Promise<LauncherRunResult> {
  try {
    const { stdout, stderr } = await exec(program, args, {
      ...options,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8',
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    const stderr = typeof err.stderr === 'string' && err.stderr.trim() !== ''
      ? err.stderr
      : (err.message ?? String(error));
    return {
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr,
    };
  }
}

export function createDefaultLauncherRunner(env: NodeJS.ProcessEnv = process.env): LauncherRunner {
  return async (args, options = {}) => {
    const { root, launcherPath } = resolveRepoLauncher(import.meta.url, env);
    const mode = args[0];
    const timeout = options.timeoutMs ?? defaultTimeoutFor(mode);

    if (mode === 'service-start' || mode === 'service-stop' || mode === 'check-config') {
      const hostRoot = resolveServiceHostRoot(launcherPath, env);
      const program = resolveServicePython(hostRoot, env);
      const controllerTimeout = mode === 'check-config' ? timeout : options.timeoutMs;
      // Python owns the wait deadline and the detached supervisor, while execFile waits for the receipt.
      return runCaptured(program, [launcherPath, ...args], {
        cwd: hostRoot,
        env: {
          ...env,
          AAP_LAUNCHER_ROOT: hostRoot,
          AAP_SERVICE_CLI_NODE: process.execPath,
          PYTHONUTF8: '1',
        },
        ...(controllerTimeout === undefined ? {} : { timeout: controllerTimeout }),
      });
    }

    // 1. release / backup / restore / migrate：直接用隐藏 Node 执行仓库单一真相源脚本，
    //    完整保留真实 stdout/stderr（不经 windows.pyw 重定向吞掉输出）。
    if (mode === 'release' || mode === 'backup' || mode === 'restore' || mode === 'migrate') {
      const nodeBin = resolvePortableNode(root);
      const envFile = join(root, '.env');
      const nodePrefix = existsSync(envFile) ? [`--env-file=${envFile}`] : [];
      const scriptArgs =
        mode === 'release'
          ? [join(root, 'scripts', 'aap-release.mjs'), ...args.slice(1)]
          : mode === 'migrate'
            ? [join(root, 'dist', 'server', 'main.js'), 'migrate']
            : [join(root, 'scripts', 'aap-backup.mjs'), mode, ...args.slice(1)];
      return runCaptured(nodeBin, [...nodePrefix, ...scriptArgs], { cwd: root, env, timeout });
    }

    const program = process.platform === 'win32' ? resolvePythonw(env) : 'python3';

    // 校验命令保留 .local/launcher.log 增量回执。
    const logPath = join(root, '.local', 'launcher.log');
    const beforeBytes = fileSizeOrZero(logPath);
    try {
      const { stdout, stderr } = await exec(program, [launcherPath, ...args], {
        cwd: root,
        env,
        windowsHide: true,
        timeout,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'utf8',
      });
      const delta = stdout.trim() === '' ? readLogDelta(logPath, beforeBytes) : '';
      return {
        exitCode: 0,
        stdout: stdout.trim() !== '' ? stdout : delta,
        stderr,
      };
    } catch (error) {
      const err = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      const delta = readLogDelta(logPath, beforeBytes);
      const parts: string[] = [];
      if (typeof err.stderr === 'string' && err.stderr.trim() !== '') parts.push(err.stderr.trim());
      if (delta !== '') parts.push(delta);
      if (parts.length === 0) parts.push(err.message ?? String(error));
      return {
        exitCode: typeof err.code === 'number' ? err.code : 1,
        stdout: typeof err.stdout === 'string' ? err.stdout : '',
        stderr: parts.join('\n'),
      };
    }
  };
}
