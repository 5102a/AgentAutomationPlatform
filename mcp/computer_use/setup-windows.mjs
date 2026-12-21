#!/usr/bin/env node
/**
 * Windows 原生桌面 Helper 构建与自检脚本：
 * - 使用 Windows 自带 .NET Framework 4.x `csc.exe` 零外部依赖编译 `helper-win/DesktopHelper.cs`；
 * - 输出到 `mcp/computer_use/bin/win32-<arch>/aap-desktop-helper.exe`，写入源码 SHA-256 印记避免重复编译；
 * - 可直接运行 `node mcp/computer_use/setup-windows.mjs [--force] [--check]`。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { atomicWriteText } from '../shared/atomic-fs.mjs';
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

export function buildWindowsHelperCompilerOptions(env = process.env, windowsDir = env.SystemRoot || 'C:\\Windows') {
  return {
    windowsHide: true,
    timeout: 60_000,
    env: {
      ...env,
      PATHEXT: env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
      ComSpec: env.ComSpec || path.join(windowsDir, 'System32', 'cmd.exe'),
    },
  };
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

  const winMetaDir = path.join(windowsDir, 'System32', 'WinMetadata');
  const ocrWinmds = [
    path.join(winMetaDir, 'Windows.Media.winmd'),
    path.join(winMetaDir, 'Windows.Graphics.winmd'),
    path.join(winMetaDir, 'Windows.Storage.winmd'),
    path.join(winMetaDir, 'Windows.Foundation.winmd'),
    path.join(winMetaDir, 'Windows.Globalization.winmd'),
    path.join(fxDir, 'System.Runtime.dll'),
    path.join(fxDir, 'System.Runtime.WindowsRuntime.dll'),
    path.join(fxDir, 'System.Runtime.InteropServices.WindowsRuntime.dll'),
    path.join(fxDir, 'System.Threading.Tasks.dll'),
  ];
  let hasWinrtOcr = true;
  for (const ref of ocrWinmds) {
    if (!await fileExists(ref)) {
      hasWinrtOcr = false;
      break;
    }
  }

  const helperWinDir = path.join(MODULE_ROOT, 'helper-win');
  const csFiles = (await readdir(helperWinDir))
    .filter(name => name.endsWith('.cs'))
    .sort()
    .map(name => path.join(helperWinDir, name));
  if (csFiles.length === 0) {
    throw new Error(`No C# source files found under: ${helperWinDir}`);
  }
  const hasher = createHash('sha256');
  for (const file of csFiles) {
    hasher.update(path.basename(file)).update('\0').update(await readFile(file)).update('\0');
  }
  const digest = hasher
    .update(hasWinrtOcr ? ':ocr=winrt' : ':ocr=none')
    .digest('hex');

  const outDir = path.join(MODULE_ROOT, 'bin', `win32-${arch}`);
  const outExe = path.join(outDir, 'aap-desktop-helper.exe');
  const stampPath = path.join(outDir, '.desktop-helper.sha256');

  if (!force && await fileExists(outExe)) {
    const saved = await readFile(stampPath, 'utf8').catch(() => '');
    if (saved.trim() === digest) {
      return { exePath: outExe, rebuilt: false, sha256: digest, hasWinrtOcr };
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
    ...(hasWinrtOcr ? ocrWinmds : []),
  ];

  const tmpExe = `${outExe}.tmp.${process.pid}`;
  const cscPlatform = arch === 'x64' ? 'x64' : arch === 'ia32' ? 'x86' : 'anycpu';
  const args = [
    '/nologo',
    '/target:exe',
    `/platform:${cscPlatform}`,
    '/optimize+',
    ...(hasWinrtOcr ? ['/define:HAS_WINRT_OCR'] : []),
    ...refs.map(ref => `/reference:${ref}`),
    `/out:${tmpExe}`,
    ...csFiles,
  ];

  try {
    await execFileAsync(csc, args, buildWindowsHelperCompilerOptions(env, windowsDir));
  } catch (err) {
    await rm(tmpExe, { force: true }).catch(() => {});
    const detail = [err.stdout, err.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`Failed to compile Windows Desktop Helper: ${detail || err.message}`);
  }

  // Windows 允许将正在运行的 .exe 重命名为 .old.*，随后再原子落位新编译产物，彻底规避 CS0016 文件占用报错
  const oldExe = `${outExe}.old.${process.pid}.${Date.now()}`;
  let movedOld = false;
  if (await fileExists(outExe)) {
    try {
      await rename(outExe, oldExe);
      movedOld = true;
    } catch (renameErr) {
      await rm(tmpExe, { force: true }).catch(() => {});
      throw new Error(`Failed to stage existing Windows Desktop Helper for atomic swap: ${renameErr.message}`);
    }
  }
  try {
    await rename(tmpExe, outExe);
  } catch (swapErr) {
    if (movedOld) await rename(oldExe, outExe).catch(() => {});
    await rm(tmpExe, { force: true }).catch(() => {});
    throw new Error(`Failed to activate compiled Windows Desktop Helper: ${swapErr.message}`);
  }
  // 顺手清理上次热替换遗留且已退出进程释放的 .old.* 垃圾文件
  const entries = await readdir(outDir).catch(() => []);
  for (const name of entries) {
    if (name.startsWith('aap-desktop-helper.exe.old.') || name.startsWith('aap-desktop-helper.exe.tmp.')) {
      await rm(path.join(outDir, name), { force: true }).catch(() => {});
    }
  }

  await atomicWriteText(stampPath, `${digest}\n`);
  return { exePath: outExe, rebuilt: true, sha256: digest, hasWinrtOcr };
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
