import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
const launcher = join(root, 'scripts', 'windows.pyw');

interface Run {
  code: number | null;
  output: string;
}

// 统一隐藏窗口启动，避免 Windows 上弹出控制台；stdout/stderr 合并后统一断言。
function run(program: string, args: string[], timeout: number): Promise<Run> {
  return new Promise<Run>(resolve => {
    const child = execFile(program, args, {
      windowsHide: true, encoding: 'utf8', timeout, cwd: root,
    }, (error, stdout, stderr) => {
      const output = `${stdout ?? ''}${stderr ?? ''}`;
      if (!error) return resolve({ code: 0, output });
      if (error.killed && error.signal) return resolve({ code: null, output: `${output}${error.signal}` });
      const code = typeof error.code === 'number' ? error.code : 1;
      resolve({ code, output: `${output}${error.message}` });
    });
    child.stdin?.end();
  });
}

// 与其它测试一致：只删除本次 mkdtemp 在系统临时根内创建的目录。
async function dispose(folder: string) {
  const base = await realpath(tmpdir());
  const actual = await realpath(folder);
  const inside = actual !== base &&
    actual.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
  if (!inside || !basename(actual).startsWith('aap-tree-')) {
    throw new Error(`拒绝清理非本次临时目录：${actual}`);
  }
  // 失败路径上子进程可能刚退出，目录句柄短暂被占用；有限次重试避免掩盖真实断言错误。
  await rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => Promise<boolean>, deadline: number) {
  const started = Date.now();
  while (Date.now() - started < deadline) {
    if (await check()) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}

// 父脚本派生孙进程后自己挂起等待；树强杀必须同时带走孙进程。
const parentSource = `
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const child = spawn(process.execPath, [process.argv[2], process.argv[4]], {
  detached: false, windowsHide: true, stdio: 'ignore',
});
writeFileSync(process.argv[3], JSON.stringify([process.pid, child.pid]));
setTimeout(() => process.exit(1), 30000);
`;

const childSource = `
const { writeFileSync } = require('node:fs');
writeFileSync(process.argv[2], String(process.pid));
setTimeout(() => process.exit(1), 30000);
`;

async function resolveWindowsPythonw(): Promise<string> {
  const fromEnv = (process.env.AAP_PYTHONW ?? '').trim();
  if (fromEnv && isAbsolute(fromEnv) && existsSync(fromEnv)) return fromEnv;

  const whereRes = await run('where.exe', ['pythonw.exe'], 5000);
  if (whereRes.code === 0) {
    for (const line of whereRes.output.split(/\r?\n/)) {
      const candidate = line.trim();
      if (candidate && isAbsolute(candidate) && existsSync(candidate)) return candidate;
    }
  }

  for (const [bin, args] of [
    ['python', ['-c', 'import sys; print(sys.executable)']],
    ['py', ['-3', '-c', 'import sys; print(sys.executable)']],
  ] as const) {
    const res = await run(bin, [...args], 5000);
    if (res.code === 0) {
      const exe = res.output.split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? '';
      if (exe && isAbsolute(exe)) {
        const sibling = join(dirname(exe), 'pythonw.exe');
        if (existsSync(sibling)) return sibling;
      }
    }
  }

  return '';
}

test('tree-argv kills the whole grandchild tree on cancel and timeout independently', {
  skip: process.platform !== 'win32' ? 'tree-argv 只在 Windows Job Object 上生效' : false,
}, async () => {
  const pythonw = await resolveWindowsPythonw();
  assert.ok(isAbsolute(pythonw) && existsSync(pythonw),
    '未找到可用的 pythonw.exe：请安装 Python 3 并加入 PATH，或设置 AAP_PYTHONW 指向 pythonw.exe 绝对路径');
  const results = await Promise.allSettled([exerciseTree(pythonw, 'cancel'), exerciseTree(pythonw, 'timeout')]);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
});

async function exerciseTree(pythonw: string, mode: 'cancel' | 'timeout') {
  const folder = await mkdtemp(join(tmpdir(), 'aap-tree-'));
  const marker = join(folder, 'cancel');
  let runTree: Promise<Run> | undefined;
  try {
    const parent = join(folder, 'parent.cjs');
    const child = join(folder, 'child.cjs');
    const spawned = join(folder, 'spawned.pid');
    const grandchildPidFile = join(folder, 'grandchild.pid');
    await writeFile(parent, parentSource, 'utf8');
    await writeFile(child, childSource, 'utf8');
    const started = Date.now();
    runTree = run(pythonw, [
      launcher, 'tree-argv', mode === 'cancel' ? '20' : '6', folder, marker, process.execPath, parent, child, spawned, grandchildPidFile,
    ], 25000);
    // 先等父进程起来并落盘孙进程 PID。
    assert.ok(await waitFor(async () => existsSync(spawned), 10000), '父进程未在预期时间内派生孙进程');
    assert.ok(await waitFor(async () => existsSync(grandchildPidFile), 10000), '孙进程未落盘 PID');
    const [parentPid, spawnedPid] = JSON.parse(await readFile(spawned, 'utf8')) as [number, number];
    const pid = Number((await readFile(grandchildPidFile, 'utf8')).trim());
    assert.ok(Number.isInteger(pid) && pid > 0, '孙进程 PID 无效');
    assert.equal(pid, spawnedPid);
    assert.ok(Number.isInteger(parentPid) && parentPid > 0 && alive(parentPid));
    assert.ok(alive(pid), '取消前孙进程应存活');
    if (mode === 'cancel') await writeFile(marker, '1', 'utf8');
    const result = await runTree;
    const elapsed = Date.now() - started;
    assert.equal(result.code, 124, result.output);
    assert.match(result.output, mode === 'cancel' ? /tree-argv cancelled/ : /tree-argv timed out/);
    if (mode === 'timeout') assert.ok(elapsed >= 6000);
    assert.ok(elapsed < 20000, `树强杀耗时过长：${elapsed}ms`);
    assert.ok(await waitFor(async () => !alive(parentPid), 5000), '父进程未被终止');
    assert.ok(await waitFor(async () => !alive(pid as number), 5000), '孙进程未被终止');
    assert.throws(() => process.kill(pid as number, 0), /ESRCH/);
  } finally {
    // 断言中途失败时先让 tree-argv 收尾，释放临时目录句柄后再清理。
    if (runTree) {
      await writeFile(marker, '1', 'utf8').catch(() => undefined);
      await runTree.catch(() => undefined);
    }
    await dispose(folder);
  }
}
