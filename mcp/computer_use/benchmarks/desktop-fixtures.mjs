import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const BENCH_ROOT = path.dirname(fileURLToPath(import.meta.url));

async function fileExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

export async function ensureFixtureAppBinary({ force = false, env = process.env } = {}) {
  if (process.platform !== 'win32') {
    throw new Error('Native WinForms FixtureApp is only supported on Windows.');
  }
  const windowsDir = env.SystemRoot || 'C:\\Windows';
  const fxDir = path.join(windowsDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
  const csc = path.join(fxDir, 'csc.exe');
  if (!await fileExists(csc)) {
    throw new Error(`csc.exe not found at ${csc}`);
  }

  const sources = ['FixtureApp.cs', 'WorkflowFixture.cs'].map(name => path.join(BENCH_ROOT, name));
  const hash = createHash('sha256');
  for (const source of sources) hash.update(await readFile(source)).update('\0');
  const digest = hash.digest('hex');
  const cacheDir = path.join(BENCH_ROOT, '.cache');
  const outExe = path.join(cacheDir, 'AapBenchmarkFixture.exe');
  const stampPath = path.join(cacheDir, '.fixture.sha256');

  if (!force && await fileExists(outExe)) {
    const saved = await readFile(stampPath, 'utf8').catch(() => '');
    if (saved.trim() === digest) {
      return { exePath: outExe, rebuilt: false };
    }
  }

  await mkdir(cacheDir, { recursive: true });
  const refs = [
    path.join(fxDir, 'System.Drawing.dll'),
    path.join(fxDir, 'System.Web.Extensions.dll'),
    path.join(fxDir, 'System.Windows.Forms.dll'),
  ];
  const args = [
    '/nologo',
    '/target:winexe',
    '/platform:x64',
    '/optimize+',
    ...refs.map(r => `/reference:${r}`),
    `/out:${outExe}`,
    ...sources,
  ];
  await execFileAsync(csc, args, {
    windowsHide: true,
    timeout: 60_000,
    env: {
      ...env,
      PATHEXT: env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
      ComSpec: env.ComSpec || path.join(windowsDir, 'System32', 'cmd.exe'),
    },
  });
  await writeFile(stampPath, `${digest}\n`, 'utf8');
  return { exePath: outExe, rebuilt: true };
}

export async function launchFixtureApp(helper, {
  scene = 'workspace',
  title,
  x = 120,
  y = 100,
  width = 760,
  height = 560,
  timeoutMs = 10_000,
} = {}) {
  const { exePath } = await ensureFixtureAppBinary();
  const tempRoot = path.resolve(os.tmpdir());
  const dataDir = await mkdtemp(path.join(tempRoot, 'aap-cu-bench-'));
  const stateFile = path.join(dataDir, 'state.json');
  const cleanup = async () => {
    if (path.dirname(dataDir) !== tempRoot || !path.basename(dataDir).startsWith('aap-cu-bench-')) {
      throw new Error('Unexpected desktop fixture directory');
    }
    await rm(dataDir, { recursive: true, force: true });
  };
  const cliArgs = [
    '--scene', scene,
    '--state-file', stateFile,
    '--data-dir', dataDir,
    '--x', String(x),
    '--y', String(y),
    '--width', String(width),
    '--height', String(height),
    ...(title ? ['--title', title] : []),
  ];

  const proc = spawn(exePath, cliArgs, {
    windowsHide: false,
    stdio: 'ignore',
  });

  let windowInfo = null;
  let spawnError;
  proc.once('error', error => { spawnError = error; });
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (proc.exitCode !== null) throw new Error(`FixtureApp exited (${proc.exitCode}) for scene ${scene}.`);
      const list = await helper.call('list_windows');
      windowInfo = list.windows.find(w => w.pid === proc.pid);
      if (windowInfo) break;
      await new Promise(r => setTimeout(r, 150));
    }
    if (!windowInfo) throw new Error(`FixtureApp (scene=${scene}, pid=${proc.pid}) did not appear in list_windows within ${timeoutMs}ms.`);
  } catch (error) {
    try { proc.kill(); } catch {}
    await cleanup().catch(() => {});
    throw error;
  }

  // The WinForms fixture is DPI-unaware, so on mixed-DPI desktops Windows
  // virtualizes the coordinates it receives and the window can land outside
  // the requested monitor (which empties the UIA tree: every element reports
  // IsOffscreen). Re-anchor it through the DPI-aware helper; move_window uses
  // SWP_NOACTIVATE so the desktop focus is never stolen.
  const offX = Math.abs((windowInfo.bounds?.x ?? x) - x);
  const offY = Math.abs((windowInfo.bounds?.y ?? y) - y);
  if (offX > 24 || offY > 24) {
    try {
      await helper.call('perform_action', { action: 'move_window', windowId: windowInfo.windowId, x, y });
      await new Promise(r => setTimeout(r, 150));
      const list = await helper.call('list_windows');
      const moved = list.windows.find(w => w.windowId === windowInfo.windowId);
      if (moved) windowInfo = moved;
    } catch {
      // Placement is best-effort: keep the window at its original position.
    }
  }

  return {
    proc,
    pid: proc.pid,
    windowId: windowInfo.windowId,
    window: windowInfo,
    stateFile,
    dataDir,
    async readState() {
      const raw = await readFile(stateFile, 'utf8');
      // FixtureApp may emit a UTF-8 BOM; strip it before parsing.
      return JSON.parse(raw.replace(/^\uFEFF/, ''));
    },
    async close() {
      try { proc.kill(); } catch {}
      await new Promise(r => setTimeout(r, 150));
      await cleanup();
    },
  };
}
