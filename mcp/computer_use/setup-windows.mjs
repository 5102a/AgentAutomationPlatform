#!/usr/bin/env node
/**
 * Windows 原生桌面 Helper 构建与自检脚本：
 * - 使用 Windows 自带 .NET Framework 4.x `csc.exe` 零外部依赖编译 `helper-win/DesktopHelper.cs`；
 * - 输出到 `mcp/computer_use/bin/win32-<arch>/aap-desktop-helper.exe`，写入源码 SHA-256 印记避免重复编译；
 * - 可直接运行 `node mcp/computer_use/setup-windows.mjs [--force] [--check]`。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { HelperClient } from './helper-client.mjs';

const execFileAsync = promisify(execFile);
const MODULE_ROOT = path.dirname(fileURLToPath(import.meta.url));

async function fileExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

export async function buildWindowsHelper({
  force = false,
  env = process.env,
  arch = process.arch,
} = {}) {
  if (process.platform !== 'win32') {
    throw new Error('setup-windows.mjs is only supported on Windows.');
  }

  const windowsDir = env.SystemRoot || 'C:\\Windows';
  const fxDir = path.join(windowsDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
  const csc = path.join(fxDir, 'csc.exe');
  if (!await fileExists(csc)) {
    throw new Error(`Windows .NET Framework C# compiler not found at: ${csc}`);
  }

  const sourcePath = path.join(MODULE_ROOT, 'helper-win', 'DesktopHelper.cs');
  const sourceBytes = await readFile(sourcePath);
  const digest = createHash('sha256').update(sourceBytes).digest('hex');

  const outDir = path.join(MODULE_ROOT, 'bin', `win32-${arch}`);
  const outExe = path.join(outDir, 'aap-desktop-helper.exe');
  const stampPath = path.join(outDir, '.desktop-helper.sha256');

  if (!force && await fileExists(outExe)) {
    const saved = await readFile(stampPath, 'utf8').catch(() => '');
    if (saved.trim() === digest) {
      return { exePath: outExe, rebuilt: false, sha256: digest };
    }
  }

  await mkdir(outDir, { recursive: true });
  const wpfDir = path.join(fxDir, 'WPF');
  const refs = [
    path.join(fxDir, 'System.Drawing.dll'),
    path.join(fxDir, 'System.Web.Extensions.dll'),
    path.join(fxDir, 'System.Windows.Forms.dll'),
    path.join(wpfDir, 'UIAutomationClient.dll'),
    path.join(wpfDir, 'UIAutomationTypes.dll'),
    path.join(wpfDir, 'WindowsBase.dll'),
  ];

  const args = [
    '/nologo',
    '/target:exe',
    '/platform:x64',
    '/optimize+',
    ...refs.map(ref => `/reference:${ref}`),
    `/out:${outExe}`,
    sourcePath,
  ];

  try {
    await execFileAsync(csc, args, {
      windowsHide: true,
      timeout: 60_000,
      env: {
        ...env,
        PATHEXT: env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
        ComSpec: env.ComSpec || path.join(windowsDir, 'System32', 'cmd.exe'),
      },
    });
  } catch (err) {
    const detail = [err.stdout, err.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`Failed to compile Windows Desktop Helper: ${detail || err.message}`);
  }

  await writeFile(stampPath, `${digest}\n`, 'utf8');
  return { exePath: outExe, rebuilt: true, sha256: digest };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const force = process.argv.includes('--force');
  const doCheck = process.argv.includes('--check') || !process.argv.includes('--no-check');
  const built = await buildWindowsHelper({ force });
  console.log(JSON.stringify({ ok: true, ...built }));

  if (doCheck) {
    const client = new HelperClient({ command: built.exePath, args: [] }, { requestTimeoutMs: 10_000 });
    try {
      const pong = await client.call('ping');
      const health = await client.call('health');
      const list = await client.call('list_windows');
      console.log(JSON.stringify({
        selfCheck: true,
        pong: pong.pong,
        platform: health.platform,
        ready: health.ready,
        displays: list.displays.length,
        windows: list.windows.length,
        focusedApp: list.focusedApp,
      }));
    } finally {
      await client.close();
    }
  }
}
