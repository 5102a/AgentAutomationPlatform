import { execFile, spawn } from 'node:child_process';
import { existsSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/**
 * 本机运维启动器适配器（`aap service` / `aap release` / `aap backup` / `aap restore`）。
 *
 * 严守 Windows 无控制台契约与可观测回执契约：
 * - 全部子进程设置 `windowsHide: true`，以绝对可执行路径 + 参数数组调用，绝不拼接 shell；
 * - `release` / `backup` / `restore` 直接用受控隐藏 Node 执行单一真相源脚本（`scripts/aap-release.mjs` /
 *   `scripts/aap-backup.mjs`），完整回传真实 `stdout` / `stderr` 与 JSON 数据；
 * - `service start` 以 `detached: true, stdio: 'ignore', windowsHide: true` + `unref()` 启动 `scripts/windows.pyw start`，
 *   避免 `execFile` 阻塞超时后强杀常驻进程；
 * - `service stop|build|test|browser-test|docs-check|harness-check|check-config` 经 `scripts/windows.pyw` 执行，
 *   捕获 `.local/launcher.log` 增量尾部，确保成功回执与失败诊断均不为空。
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
  if (configured !== '' && isAbsolute(configured) && existsSync(configured)) return configured;
  const dirs = (env.PATH ?? env.Path ?? '').split(';').map(item => item.trim()).filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, 'pythonw.exe');
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('未找到 pythonw.exe，请设置 AAP_RSI_PYTHONW 指向绝对路径。');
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

export function createDefaultLauncherRunner(env: NodeJS.ProcessEnv = process.env): LauncherRunner {
  return async (args, options = {}) => {
    const { root, launcherPath } = resolveRepoLauncher(import.meta.url, env);
    const mode = args[0];
    const timeout = options.timeoutMs ?? defaultTimeoutFor(mode);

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
      try {
        const { stdout, stderr } = await exec(nodeBin, [...nodePrefix, ...scriptArgs], {
          cwd: root,
          env,
          windowsHide: true,
          timeout,
          maxBuffer: 16 * 1024 * 1024,
          encoding: 'utf8',
        });
        return { exitCode: 0, stdout, stderr };
      } catch (error) {
        const err = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
        const rawStderr = typeof err.stderr === 'string' && err.stderr.trim() !== ''
          ? err.stderr
          : (err.message ?? String(error));
        return {
          exitCode: typeof err.code === 'number' ? err.code : 1,
          stdout: typeof err.stdout === 'string' ? err.stdout : '',
          stderr: rawStderr,
        };
      }
    }

    const program = process.platform === 'win32' ? resolvePythonw(env) : 'python3';

    // 2. service start：后台常驻进程，必须 detached + unref 启动，绝不阻塞等待被 timeout 强杀。
    if (mode === 'start') {
      const child = spawn(program, [launcherPath, ...args], {
        cwd: root,
        env,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
        detached: true,
        ...(typeof child.pid === 'number' ? { pid: child.pid } : {}),
      };
    }

    // 3. 其余 service 命令：走 scripts/windows.pyw 隐藏链，并捕获 .local/launcher.log 增量尾部。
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
