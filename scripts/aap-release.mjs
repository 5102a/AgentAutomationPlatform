#!/usr/bin/env node
// 本机发布链：从已构建的干净提交打包、校验、切换与回滚。
// 只操作本机受控目录，不访问远端，不覆盖已验证版本，不触碰数据库和用户数据。
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  cp, lstat, mkdir, open, readFile, readdir, rename, rm, symlink, writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
// Git 只读取实际提交和干净状态，外部 GIT_ 环境不得改变目标仓库。
const gitEnv = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/^GIT_/i.test(key)));

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
// v1 只覆盖构建产物；v2 追加可变 Harness 层。历史 v1 发行始终按自己的根集合校验。
// `plugins` 是 v13e（M4 ③）追加的候选根：只在本次打包确实复制了它、且清单登记了
// 它的文件时才纳入比对（见 `manifestRoots`）。历史上不含 `plugins/` 的 v1 / 早期 v2
// 发行（如生产 v11 / v12）因此逐字节保持原校验路径，`verifyRelease` 与
// `rollbackRelease` 的向下兼容代价为零行。
const MANAGED_ROOTS_V1 = ['dist', 'migrations', 'packages'];
const MANAGED_ROOTS_V2 = ['dist', 'migrations', 'packages', 'harness', '.agents', 'plugins'];
const TOP_FILES = ['package.json', 'pnpm-lock.yaml'];
// `scripts/windows.pyw` 是发行启动链自身的可信启动器（`src/server/main.ts` 的
// `resolveWindowsLauncher` 从包根向下查找它，`runGit` 也用它隐藏控制台）。
// 它按**单文件**登记，不把 `scripts/` 整个根纳入发行：其余脚本是打包工具与
// 验收判据，进入发行目录既无运行需要，也会把 TCB 面扩大到发行包里。
// 历史上 v1 与早期 v2 发行（如 v11 `3878e0a4`、v12 `ab18f132`）不含该文件，
// 因此校验只按发行包自身的清单比对：清单里登记了才要求存在且摘要一致。
const LAUNCHER_FILE = 'scripts/windows.pyw';
const UIG_PREFIX = 'dist/uig/';
const UIG_ENTRY = 'dist/uig/index.html';
// 可变层只取这两个来源；.env、.local、.claude 在任何深度都不进入发行。
const VARIABLE_SOURCES = [
  ['harness', 'harness'],
  ['.agents/skills', '.agents/skills'],
  // 开放领域插件（M4 ③）：与 `harness/` 同型处理——目录存在且非空才纳入，每个
  // 文件都进 `manifest.files` 并逐个校验 SHA-256。插件不在可变层白名单内，RSI 不得
  // 写它；发行只按打包当时的字节做完整性校验。
  ['plugins', 'plugins'],
];
// 只复制运行需要的内容；.env、数据目录、模型凭据一律不进入发行。
const SOURCES = [
  ['dist', 'dist'],
  ['packages/core/dist', 'packages/core/dist'],
  ['packages/core/package.json', 'packages/core/package.json'],
  ['packages/sdk/dist', 'packages/sdk/dist'],
  ['packages/sdk/package.json', 'packages/sdk/package.json'],
  ['migrations', 'migrations'],
  // 单文件：发行启动链的唯一可信启动器，不打包 scripts/ 下的工具与判据脚本。
  [LAUNCHER_FILE, LAUNCHER_FILE],
  ['package.json', 'package.json'],
  ['pnpm-lock.yaml', 'pnpm-lock.yaml'],
];

export function releasesRoot(root = ROOT) {
  return join(root, '.local', 'releases');
}

export function uigReleasesRoot(root = ROOT) {
  return join(releasesRoot(root), 'uig');
}

function activePath(root) {
  return join(releasesRoot(root), 'active.json');
}

function historyPath(root) {
  return join(releasesRoot(root), 'history.jsonl');
}

function uigActivePath(root) {
  return join(releasesRoot(root), 'uig-active.json');
}

function uigHistoryPath(root) {
  return join(releasesRoot(root), 'uig-history.jsonl');
}

async function exists(path) {
  return lstat(path).then(() => true, () => false);
}

async function assertPlainTree(path) {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error(`发行源包含链接（${path}）。`);
  if (info.isFile()) return;
  if (!info.isDirectory()) throw new Error(`发行源包含非普通文件（${path}）。`);
  for (const item of await readdir(path, { withFileTypes: true })) {
    await assertPlainTree(join(path, item.name));
  }
}

// Windows 上 Git 必须经过已验证的无控制台 pythonw 启动器；Unix 直接 execFile。
// 两条路径都只传参数数组，从不解析 shell 字符串。
async function runGit(root, cwd, args) {
  const git = process.env.AAP_RSI_GIT ?? '';
  if (!isAbsolute(git)) throw new Error('AAP_RSI_GIT 须指向绝对 Git 路径。');
  const deadline = 30000;
  if (process.platform !== 'win32') {
    const { stdout } = await exec(git, args, {
      cwd, env: gitEnv, timeout: deadline, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    });
    return stdout.trim();
  }
  const pythonw = process.env.AAP_RSI_PYTHONW ?? '';
  if (!isAbsolute(pythonw)) throw new Error('Windows 需要 AAP_RSI_PYTHONW 指向绝对 pythonw.exe。');
  const launcher = join(root, 'scripts', 'windows.pyw');
  const info = await lstat(launcher).catch(() => null);
  if (!info || !info.isFile()) throw new Error('缺少已验证的 Windows 启动器 scripts/windows.pyw。');
  const { stdout } = await exec(pythonw, [
    launcher, 'exec-argv', String(deadline / 1000), cwd, git, ...args,
  ], {
    cwd, env: gitEnv, timeout: deadline + 15000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
  });
  return stdout.trim();
}

// 来源必须能证明自己对应某个提交，而不是工作区里的临时改动。
// 先看检出根目录的 .git（git worktree 里它是文件），再用 rev-parse 覆盖子目录来源。
async function insideGitWorkTree(root, checkout) {
  if (await exists(join(checkout, '.git'))) return true;
  try {
    return (await runGit(root, checkout, ['rev-parse', '--is-inside-work-tree'])) === 'true';
  } catch (error) {
    // 不在仓库内是正常分支；缺 AAP_RSI_GIT、启动器不可用这类失败必须暴露，
    // 否则无法证明来源的工作区会被静默当作合法发行打包。
    if (/^fatal: (not a git repository|this operation must be run in a work tree)/im
      .test(String(error?.stderr ?? ''))) return false;
    throw new Error(`UIG 发行源 Git 探测失败：${String(error?.stderr ?? '').trim() || error?.message}`);
  }
}

async function assertCleanCheckout(root, checkout) {
  const dirty = await runGit(root, checkout, ['status', '--porcelain', '--untracked-files=all']);
  if (dirty) throw new Error('UIG 发行源检出不是干净状态。');
}

// 共享已安装依赖来自当前受控根，其锁的依赖内容必须与发行锁相同。
// 发行清单依旧按原始字节和 SHA-256 校验每个文件；这里读取两份锁文本时
// 把 CRLF 规范为 LF，只消除 Git 行尾差异，其它内容差异仍然拒绝。
// @aap 在发行内固定复制，这里只确认共享根存在实际安装包，不把它当作发行副本。
async function normalizedLockText(path) {
  const raw = await readFile(path, 'utf8').catch(error => {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  });
  return raw === null ? null : raw.replace(/\r\n/g, '\n');
}

async function assertSharedRoot(root, releaseLock) {
  if (typeof releaseLock !== 'string' || releaseLock.length === 0) {
    throw new Error('发行依赖锁路径无效。');
  }
  const installed = join(root, 'node_modules');
  const info = await lstat(installed).catch(() => null);
  if (!info || !info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('缺少共享运行根已安装依赖 node_modules。');
  }
  const expected = await normalizedLockText(releaseLock);
  const rootLock = await normalizedLockText(join(root, 'pnpm-lock.yaml')).catch(() => null);
  if (expected === null || rootLock !== expected) {
    throw new Error('共享运行根的依赖锁与发行不一致。');
  }
  for (const pkg of ['core', 'sdk']) {
    const target = join(installed, '@aap', pkg);
    const stat = await lstat(target).catch(() => null);
    if (!stat || !(stat.isDirectory() || stat.isSymbolicLink())) {
      throw new Error(`共享运行根缺少已安装 @aap/${pkg}。`);
    }
    const raw = await readFile(join(target, 'package.json'), 'utf8').catch(() => null);
    let meta;
    try {
      meta = raw === null ? null : JSON.parse(raw);
    } catch {
      throw new Error(`共享运行根的 @aap/${pkg} 包清单无效。`);
    }
    if (!meta || meta.name !== `@aap/${pkg}`) {
      throw new Error(`共享运行根的 @aap/${pkg} 不是实际安装包。`);
    }
  }
}

async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function safeRelative(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) {
    throw new Error('发行清单路径无效。');
  }
  if (value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw new Error('发行清单路径无效。');
  }
  const parts = value.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) {
    throw new Error('发行清单路径越界。');
  }
  return value;
}

async function walk(dir) {
  const out = [];
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isSymbolicLink()) throw new Error(`发行包含链接（${item.name}）。`);
    if (item.isDirectory()) out.push(...await walk(path));
    else if (item.isFile()) out.push(path);
    else throw new Error(`发行包含非普通文件（${item.name}）。`);
  }
  return out;
}

async function fileEntry(root, path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`发行条目不是普通文件（${path}）。`);
  return {
    path: relative(root, path).split(sep).join('/'),
    sha256: await sha256File(path),
    bytes: info.size,
  };
}

// 受控根之外只允许显式登记的单文件（当前仅发行启动器）；目录一律走受控根。
async function manifestFiles(root, managedRoots, extraFiles = []) {
  const files = [];
  for (const name of [...managedRoots, ...TOP_FILES, ...extraFiles]) {
    const path = join(root, name);
    const info = await lstat(path).catch(() => null);
    if (!info) throw new Error(`缺少已构建产物：${name}`);
    const paths = info.isDirectory() ? await walk(path) : [path];
    for (const file of paths) files.push(await fileEntry(root, file));
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

// v2 清单可能只声明 harness / .agents / plugins 中的一个；只把实际声明的根纳入比对，
// 其余根仍按 v1 的受控集合处理。入口指向的根若没有任何登记文件，由入口检查拒绝。
//
// 这条过滤是 v1 与早期 v2 发行（不含 `plugins/`）向下兼容的**唯一**依赖点：一旦改成
// 「无条件全量比对」，历史上所有不含新根的发行会在一夜之间全部 `verify` 失败。新增
// 受控根只允许加进 `MANAGED_ROOTS_V2`，绝不能绕过这里。
async function manifestRoots(manifest) {
  const declared = new Set((manifest.files ?? [])
    .map(item => (typeof item?.path === 'string' ? item.path : ''))
    .filter(Boolean));
  return MANAGED_ROOTS_V2.filter(name => MANAGED_ROOTS_V1.includes(name) ||
    [...declared].some(key => key === name || key.startsWith(`${name}/`)));
}

// 从已登记文件集合汇总 dist/uig/ 的确定性元数据，用于独立前端产物校验。
export function computeUigMetadata(files) {
  const uigFiles = [];
  const seen = new Set();
  for (const item of files) {
    if (!item || typeof item !== 'object') throw new Error('发行清单文件项无效。');
    const key = safeRelative(item.path);
    if (!key.startsWith(UIG_PREFIX)) continue;
    if (seen.has(key)) throw new Error(`UIG 清单包含重复文件（${key}）。`);
    if (typeof item.sha256 !== 'string' || !DIGEST.test(item.sha256)) {
      throw new Error(`UIG 文件摘要无效（${key}）。`);
    }
    seen.add(key);
    uigFiles.push({ path: key, sha256: item.sha256 });
  }
  uigFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash('sha256');
  for (const item of uigFiles) {
    hash.update(`${item.path}\0${item.sha256}\n`);
  }
  return {
    entry: UIG_ENTRY,
    fileCount: uigFiles.length,
    bundleSha256: hash.digest('hex'),
  };
}

// v2 清单若声明 uig 元数据，则基于磁盘实算结果核对入口、文件数量与整体摘要；
// 历史 v1 及不含 uig 的早期 v2 清单直接跳过，保持向下兼容。
function verifyUigMetadata(manifest, entry, declared, actual) {
  if (manifest.version !== 2 || manifest.uig === undefined) return;
  const uig = manifest.uig;
  if (!uig || typeof uig !== 'object' || Array.isArray(uig)) {
    throw new Error('发行清单 UIG 元数据无效。');
  }
  const uigEntry = safeRelative(uig.entry);
  if (uigEntry !== UIG_ENTRY || uigEntry !== entry.ui || !declared.has(uigEntry)) {
    throw new Error(`发行清单 UIG 入口无效（${uigEntry}）。`);
  }
  if (!Number.isSafeInteger(uig.fileCount) || uig.fileCount <= 0) {
    throw new Error('发行清单 UIG 文件计数无效。');
  }
  if (typeof uig.bundleSha256 !== 'string' || !DIGEST.test(uig.bundleSha256)) {
    throw new Error('发行清单 UIG 摘要格式无效。');
  }
  const computed = computeUigMetadata(actual);
  if (computed.fileCount !== uig.fileCount) {
    throw new Error(`发行 UIG 文件数量与清单不符（预期 ${uig.fileCount}，实际 ${computed.fileCount}）。`);
  }
  if (computed.bundleSha256 !== uig.bundleSha256) {
    throw new Error('发行 UIG 产物摘要不符（dist/uig/）。');
  }
}

// 第三方依赖按同一锁复用根目录已安装副本；只有 @aap 编译产物被固定复制。
// 这样回滚不会引用当前源码的 SDK/core，也不会复制凭据或数据目录。
async function linkDependencies(root, staging) {
  const installed = join(root, 'node_modules');
  const info = await lstat(installed).catch(() => null);
  if (!info || !info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('缺少共享运行根已安装依赖 node_modules。');
  }
  const target = join(staging, 'node_modules');
  await mkdir(target, { recursive: true });
  for (const item of await readdir(installed, { withFileTypes: true })) {
    if (!item.isDirectory() && !item.isSymbolicLink()) continue;
    if (item.name === '@aap' || item.name.startsWith('.')) continue;
    const source = join(installed, item.name);
    const link = join(target, item.name);
    if (!await exists(source)) continue;
    await symlink(source, link, process.platform === 'win32' ? 'junction' : 'dir');
  }
}

async function writeFileAtomic(path, text) {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, text, 'utf8');
  const handle = await open(temp, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, path);
}

async function appendHistory(root, entry) {
  await mkdir(releasesRoot(root), { recursive: true });
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`;
  const handle = await open(historyPath(root), 'a');
  try {
    await handle.writeFile(line, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** 从指定检出的已构建产物打包一个不可变发行目录。已存在的发行永不覆盖。 */
export async function packRelease({ root = ROOT, sha, source = root } = {}) {
  if (typeof sha !== 'string' || !SHA.test(sha)) {
    throw new Error('发行需要 40 位小写 Git SHA。');
  }
  const checkout = resolve(source);
  const checkoutInfo = await lstat(checkout).catch(() => null);
  if (!checkoutInfo || !checkoutInfo.isDirectory() || checkoutInfo.isSymbolicLink()) {
    throw new Error('发行源不是可打包的目录。');
  }
  // 打包的是提交本身：源检出的 HEAD 必须正好是该 SHA 且没有未提交变化。
  const head = await runGit(root, checkout, ['rev-parse', 'HEAD']);
  if (head !== sha) throw new Error(`发行 SHA 与源检出 HEAD 不符（${head}）。`);
  const dirty = await runGit(root, checkout, ['status', '--porcelain', '--untracked-files=all']);
  if (dirty) throw new Error('发行源检出不是干净状态。');
  const releases = releasesRoot(root);
  const target = join(releases, sha);
  if (await exists(target)) throw new Error(`发行 ${sha} 已存在，不覆盖已验证版本。`);
  await mkdir(releases, { recursive: true });
  const staging = join(releases, `.staging-${sha}-${randomUUID()}`);
  await mkdir(staging, { recursive: true });
  try {
    for (const [from, to] of SOURCES) {
      const path = join(checkout, from);
      if (!await exists(path)) throw new Error(`缺少已构建产物：${from}`);
      // 先拒绝源中的链接，再以不跟随链接的方式复制。
      await assertPlainTree(path);
      await cp(path, join(staging, to), { recursive: true, dereference: false });
    }
    const entry = {
      main: 'dist/server/main.js',
      ui: UIG_ENTRY,
      migrations: 'migrations',
      core: 'packages/core/dist/index.js',
      sdk: 'packages/sdk/dist/index.js',
      // v13+ 主发行捆绑启动器；历史 v1 / 早期 v2 清单没有该字段，校验按清单自身判断。
      launcher: LAUNCHER_FILE,
    };
    // 可变 Harness / 技能 / 插件层按存在情况纳入；空目录不进发行，避免清单外空根。
    const variableRoots = [];
    for (const [from, to] of VARIABLE_SOURCES) {
      const path = join(checkout, from);
      if (!await exists(path)) continue;
      await assertPlainTree(path);
      if (!(await walk(path)).length) continue;
      await cp(path, join(staging, to), { recursive: true, dereference: false });
      if (to === 'harness') {
        entry.harness = 'harness';
        variableRoots.push('harness');
      } else if (to === 'plugins') {
        entry.plugins = 'plugins';
        variableRoots.push('plugins');
      } else {
        entry.skills = '.agents/skills';
        variableRoots.push('.agents');
      }
    }
    // 固定 core/sdk 运行时副本，回滚时不会静默引用当前源码包。
    // 只取包清单和编译产物，不跟随工作区里可能存在的依赖链接。
    await mkdir(join(staging, 'node_modules', '@aap'), { recursive: true });
    for (const pkg of ['core', 'sdk']) {
      const target = join(staging, 'node_modules', '@aap', pkg);
      await mkdir(target, { recursive: true });
      await cp(join(staging, 'packages', pkg, 'dist'), join(target, 'dist'), {
        recursive: true, dereference: false,
      });
      await cp(join(staging, 'packages', pkg, 'package.json'), join(target, 'package.json'));
    }
    await linkDependencies(root, staging);
    // 校验前先列清单：入口与依赖锁的核对都以这份清单为唯一事实来源。
    const files = await manifestFiles(
      staging, [...MANAGED_ROOTS_V1, ...variableRoots], [LAUNCHER_FILE]);
    for (const key of [entry.main, entry.ui, entry.core, entry.sdk, entry.launcher]) {
      if (!files.some(file => file.path === key)) throw new Error(`构建产物缺少入口：${key}`);
    }
    const lock = files.find(file => file.path === 'pnpm-lock.yaml');
    if (!lock) throw new Error('发行需要同一依赖锁 pnpm-lock.yaml。');
    await assertSharedRoot(root, join(staging, ...lock.path.split('/')));
    const uig = computeUigMetadata(files);
    const manifest = {
      version: 2,
      sha,
      createdAt: new Date().toISOString(),
      node: '>=26.13.1 <27',
      entry,
      uig,
      dependencyLock: { path: lock.path, sha256: lock.sha256 },
      files,
    };
    await writeFileAtomic(join(staging, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    await rename(staging, target);
    await appendHistory(root, { event: 'release.packed', sha });
    return manifest;
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/** 校验发行清单、相对路径、每文件 SHA-256 和固定 core/sdk 编译产物。 */
export async function verifyRelease({ root = ROOT, sha } = {}) {
  if (typeof sha !== 'string' || !SHA.test(sha)) throw new Error('发行 SHA 无效。');
  const folder = join(releasesRoot(root), sha);
  let raw;
  try {
    raw = await readFile(join(folder, 'release.json'), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new Error('发行清单不存在。');
    throw error;
  }
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch {
    throw new Error('发行清单不是有效 JSON。');
  }
  if (!manifest || (manifest.version !== 1 && manifest.version !== 2) ||
      manifest.sha !== sha) {
    throw new Error('发行清单与 SHA 不符。');
  }
  const managedRoots = manifest.version === 1
    ? MANAGED_ROOTS_V1 : await manifestRoots(manifest);
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('发行清单缺少文件摘要。');
  }
  const declared = new Map();
  for (const item of manifest.files) {
    if (!item || typeof item !== 'object') throw new Error('发行清单文件项无效。');
    const key = safeRelative(item.path);
    if (declared.has(key)) throw new Error('发行清单包含重复文件。');
    if (typeof item.sha256 !== 'string' || !DIGEST.test(item.sha256) ||
        !Number.isSafeInteger(item.bytes) || item.bytes < 0) {
      throw new Error(`发行清单文件摘要无效（${key}）。`);
    }
    const path = join(folder, ...key.split('/'));
    const info = await lstat(path).catch(() => null);
    if (!info || !info.isFile() || info.isSymbolicLink()) {
      throw new Error(`发行文件缺失或不是普通文件（${key}）。`);
    }
    if (info.size !== item.bytes || await sha256File(path) !== item.sha256) {
      throw new Error(`发行文件被篡改（${key}）。`);
    }
    declared.set(key, item);
  }
  const entry = manifest.entry;
  if (!entry || typeof entry !== 'object') throw new Error('发行清单缺少入口。');
  for (const name of ['main', 'ui', 'core', 'sdk']) {
    const key = safeRelative(entry[name]);
    if (!declared.has(key)) throw new Error(`发行入口不在清单内（${name}）。`);
  }
  // 启动器入口按清单声明判断：v13+ 新发行必须有；历史 v1 / 早期 v2 清单没有该字段，
  // 也没有该文件，因此不要求——回滚到它们时校验必须与打包当时完全一致。
  let launcherFile;
  if (entry.launcher !== undefined) {
    launcherFile = safeRelative(entry.launcher);
    // 只允许这一个启动器文件进入清单；发行不得夹带其它 scripts/ 工具或判据脚本。
    if (launcherFile !== LAUNCHER_FILE) {
      throw new Error(`发行启动器入口无效（${launcherFile}）。`);
    }
    if (!declared.has(launcherFile)) throw new Error('发行入口不在清单内（launcher）。');
  } else if (declared.has(LAUNCHER_FILE)) {
    // 有文件却没有入口字段，说明清单被改过或打包口径不一致，直接拒绝。
    throw new Error(`发行包含未登记的启动器（${LAUNCHER_FILE}）。`);
  }
  const migrations = safeRelative(entry.migrations);
  if (![...declared.keys()].some(key => key.startsWith(`${migrations}/`))) {
    throw new Error('发行清单缺少数据库迁移。');
  }
  // v2 声明的可变层入口同样必须指向清单内文件。
  for (const [name, key] of [['harness', entry.harness], ['skills', entry.skills],
    ['plugins', entry.plugins]]) {
    if (key === undefined) continue;
    const root = safeRelative(key);
    if (![...declared.keys()].some(path => path.startsWith(`${root}/`))) {
      throw new Error(`发行入口不在清单内（${name}）。`);
    }
  }
  // 受控目录只允许清单内的普通文件，额外文件视为篡改。
  // 单文件启动器只在发行确实登记了它时才纳入比对；历史发行目录里没有 scripts/。
  const actual = await manifestFiles(
    folder, managedRoots, launcherFile === undefined ? [] : [launcherFile]);
  if (actual.length !== declared.size) throw new Error('发行文件集合与清单不符。');
  for (const item of actual) {
    if (!declared.has(item.path)) throw new Error(`发行包含清单外文件（${item.path}）。`);
  }
  const rootEntries = await readdir(folder, { withFileTypes: true });
  for (const item of rootEntries) {
    if (['release.json', 'node_modules', ...managedRoots].includes(item.name)) continue;
    if (TOP_FILES.includes(item.name) && item.isFile()) continue;
    // 发行根是不可变的：启动器若把它当成可写宿主根，就会在这里留下 `.local/`，
    // verify / activate / rollback 随即永久失败。给出可操作的修复提示，而不是
    // 把它当成普通清单外条目。修复：把 `.../.local/releases` 的父目录设为
    // `AAP_LAUNCHER_ROOT`（或从该宿主根调用启动器），绝不把发行根当作可写 ROOT。
    if (item.name === '.local') {
      throw new Error(
        `发行根目录出现 .local/（${folder}）：发行根是只读不可变目录，不能作为 AAP_LAUNCHER_ROOT。`
        + '请设置 AAP_LAUNCHER_ROOT 指向宿主根（即 .local 的父目录），并删除该 .local/ 目录后重试。',
      );
    }
    // 发行登记了启动器时允许一个 scripts/ 目录，但目录内只能是那一个文件：
    // 夹带其它脚本（打包工具、验收判据）一律按清单外条目拒绝。
    if (launcherFile !== undefined && item.name === 'scripts' && item.isDirectory()) {
      const inside = await readdir(join(folder, 'scripts'), { withFileTypes: true });
      const extra = inside.filter(entry => (
        entry.name !== launcherFile.split('/').pop() || !entry.isFile()));
      if (extra.length === 0) continue;
      throw new Error(`发行 scripts 目录包含清单外条目（${extra.map(e => e.name).join(', ')}）。`);
    }
    throw new Error(`发行根目录包含清单外条目（${item.name}）。`);
  }
  verifyUigMetadata(manifest, entry, declared, actual);
  for (const pkg of ['core', 'sdk']) {
    const source = `packages/${pkg}`;
    const target = join(folder, 'node_modules', '@aap', pkg);
    const info = await lstat(target).catch(() => null);
    if (!info || !info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`发行缺少固定 ${pkg} 编译产物。`);
    }
    const expected = new Map([...declared]
      .filter(([key]) => key.startsWith(`${source}/`))
      .map(([key, item]) => [key.slice(source.length + 1), item]));
    // 固定副本只包含包清单和 dist，清单外条目由 walk 拒绝。
    const seen = new Set();
    for (const file of await walk(target)) {
      const key = relative(target, file).split(sep).join('/');
      const item = expected.get(key);
      if (!item) throw new Error(`${pkg} 编译产物包含清单外文件（${key}）。`);
      if (await sha256File(file) !== item.sha256) {
        throw new Error(`${pkg} 编译产物被篡改（${key}）。`);
      }
      seen.add(key);
    }
    if (seen.size !== expected.size) throw new Error(`${pkg} 编译产物与清单不符。`);
  }
  const lock = declared.get('pnpm-lock.yaml');
  if (!lock || !manifest.dependencyLock ||
      manifest.dependencyLock.path !== lock.path ||
      manifest.dependencyLock.sha256 !== lock.sha256) {
    throw new Error('发行依赖锁与清单不符。');
  }
  await assertSharedRoot(root, join(folder, ...lock.path.split('/')));
  return { manifest, folder, files: declared };
}

/** 读取受控活动指针；仅文件不存在时返回 null，由启动器使用原默认构建。 */
export async function readActive({ root = ROOT } = {}) {
  let raw;
  try {
    raw = await readFile(activePath(root), 'utf8');
  } catch (error) {
    // 只有确实没有活动指针才允许默认启动；损坏或权限问题直接拒绝。
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
  let pointer;
  try {
    pointer = JSON.parse(raw);
  } catch {
    throw new Error('活动发行指针不是有效 JSON。');
  }
  if (!pointer || pointer.version !== 1 || !SHA.test(pointer.sha ?? '')) {
    throw new Error('活动发行指针格式无效。');
  }
  if (pointer.previousSha !== null && pointer.previousSha !== undefined &&
      !SHA.test(pointer.previousSha)) {
    throw new Error('活动发行前一版本无效。');
  }
  return pointer;
}

async function writeActive(root, pointer) {
  await mkdir(releasesRoot(root), { recursive: true });
  await writeFileAtomic(activePath(root), `${JSON.stringify(pointer, null, 2)}\n`);
}

/** 校验后切换活动指针；旧发行和审计记录保留。 */
export async function activateRelease({ root = ROOT, sha } = {}) {
  await verifyRelease({ root, sha });
  const current = await readActive({ root });
  if (current?.sha === sha) return current;
  const pointer = {
    version: 1,
    sha,
    previousSha: current?.sha ?? null,
    activatedAt: new Date().toISOString(),
  };
  await writeActive(root, pointer);
  await appendHistory(root, { event: 'release.activated', sha, previousSha: pointer.previousSha });
  return pointer;
}

/** 回滚到前一已验证发行，仍只移动本机受控指针。 */
export async function rollbackRelease({ root = ROOT } = {}) {
  const current = await readActive({ root });
  if (!current) throw new Error('没有活动发行，无法回滚。');
  if (!current.previousSha) throw new Error('没有可回滚的前一发行。');
  await verifyRelease({ root, sha: current.previousSha });
  const pointer = {
    version: 1,
    sha: current.previousSha,
    previousSha: current.sha,
    activatedAt: new Date().toISOString(),
  };
  await writeActive(root, pointer);
  await appendHistory(root, { event: 'release.rolledback', sha: pointer.sha, from: current.sha });
  return pointer;
}

async function listReleases(root) {
  const entries = await readdir(releasesRoot(root), { withFileTypes: true }).catch(() => []);
  const releases = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !SHA.test(entry.name)) continue;
    const verified = await verifyRelease({ root, sha: entry.name })
      .then(() => true, () => false);
    releases.push({ sha: entry.name, verified });
  }
  return releases.sort((a, b) => a.sha.localeCompare(b.sha));
}

export async function releaseStatus({ root = ROOT } = {}) {
  const active = await readActive({ root });
  return { active, previous: active?.previousSha ?? null, releases: await listReleases(root) };
}

// ---------------------------------------------------------------------------
// 独立 UIG 不可变发行通道（M2 / v11e）
// 与主发行完全分离目录、清单与活动指针：回滚 UIG 不影响后端主发行，
// 回滚主发行亦不影响已激活的独立 UIG 发行；未激活独立 UIG 时自动回退主发行内置 dist/uig。
// ---------------------------------------------------------------------------

async function appendUigHistory(root, entry) {
  await mkdir(releasesRoot(root), { recursive: true });
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`;
  const handle = await open(uigHistoryPath(root), 'a');
  try {
    await handle.writeFile(line, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** 从指定检出的已构建 dist/uig 打包独立不可变 UIG 发行。已存在同摘要目录永不覆盖。 */
export async function packUigRelease({ root = ROOT, source = root, sha } = {}) {
  if (sha !== undefined && (typeof sha !== 'string' || !SHA.test(sha))) {
    throw new Error('UIG 发行来源 SHA 必须是 40 位小写 Git SHA。');
  }
  const checkout = resolve(source);
  const sourceInfo = await lstat(checkout).catch(() => null);
  if (!sourceInfo || !sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) {
    throw new Error('UIG 发行源不是可打包的目录。');
  }
  // 与主发行同一证据标准：声明了 SHA 就必须是检出 HEAD 本身；
  // 省略 SHA 时，只要来源在 Git 工作区内就同样拒绝未提交改动，避免把脏工作区伪装成发行。
  const anchored = await insideGitWorkTree(root, checkout);
  if (sha !== undefined) {
    if (!anchored) throw new Error('UIG 发行来源不是 Git 工作区，无法锚定 SHA。');
    const head = await runGit(root, checkout, ['rev-parse', 'HEAD'])
      .catch(() => { throw new Error('UIG 发行来源没有可锚定的提交（HEAD）。'); });
    if (head !== sha) throw new Error(`UIG 发行 SHA 与源检出 HEAD 不符（${head}）。`);
  }
  if (anchored) await assertCleanCheckout(root, checkout);
  const uigSource = join(checkout, 'dist', 'uig');
  const uigInfo = await lstat(uigSource).catch(() => null);
  if (!uigInfo || !uigInfo.isDirectory() || uigInfo.isSymbolicLink()) {
    throw new Error('缺少已构建的独立 UIG 产物目录：dist/uig');
  }
  await assertPlainTree(uigSource);

  const uigRoot = uigReleasesRoot(root);
  await mkdir(uigRoot, { recursive: true });
  const staging = join(uigRoot, `.staging-uig-${randomUUID()}`);
  await mkdir(join(staging, 'dist'), { recursive: true });
  try {
    await cp(uigSource, join(staging, 'dist', 'uig'), { recursive: true, dereference: false });
    const rawPaths = await walk(join(staging, 'dist', 'uig'));
    if (rawPaths.length === 0) throw new Error('dist/uig 目录为空，拒绝打包。');
    const files = [];
    for (const file of rawPaths) files.push(await fileEntry(staging, file));
    files.sort((a, b) => a.path.localeCompare(b.path));
    if (!files.some(item => item.path === UIG_ENTRY)) {
      throw new Error(`独立 UIG 产物缺少入口：${UIG_ENTRY}`);
    }
    const meta = computeUigMetadata(files);
    const target = join(uigRoot, meta.bundleSha256);
    if (await exists(target)) {
      throw new Error(`独立 UIG 发行 ${meta.bundleSha256} 已存在，不覆盖已验证版本。`);
    }
    const manifest = {
      version: 1,
      kind: 'uig',
      bundleSha256: meta.bundleSha256,
      sourceSha: sha ?? null,
      createdAt: new Date().toISOString(),
      entry: meta.entry,
      fileCount: meta.fileCount,
      files,
    };
    await writeFileAtomic(join(staging, 'uig-release.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    await rename(staging, target);
    await appendUigHistory(root, {
      event: 'uig.packed',
      bundleSha256: manifest.bundleSha256,
      sourceSha: manifest.sourceSha,
    });
    return manifest;
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/** 校验独立 UIG 发行目录的清单、每文件 SHA-256、无清单外文件以及整体 bundleSha256。 */
export async function verifyUigRelease({ root = ROOT, bundleSha256 } = {}) {
  if (typeof bundleSha256 !== 'string' || !DIGEST.test(bundleSha256)) {
    throw new Error('独立 UIG 发行需要 64 位小写 SHA-256 bundleSha256。');
  }
  const folder = join(uigReleasesRoot(root), bundleSha256);
  let raw;
  try {
    raw = await readFile(join(folder, 'uig-release.json'), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new Error('独立 UIG 发行清单不存在。');
    throw error;
  }
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch {
    throw new Error('独立 UIG 发行清单不是有效 JSON。');
  }
  if (!manifest || manifest.version !== 1 || manifest.kind !== 'uig' ||
      manifest.bundleSha256 !== bundleSha256) {
    throw new Error('独立 UIG 发行清单与摘要不符。');
  }
  if (manifest.sourceSha !== null && manifest.sourceSha !== undefined &&
      (typeof manifest.sourceSha !== 'string' || !SHA.test(manifest.sourceSha))) {
    throw new Error('独立 UIG 发行来源 SHA 无效。');
  }
  if (manifest.entry !== UIG_ENTRY) {
    throw new Error(`独立 UIG 发行入口无效（${String(manifest.entry)}）。`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('独立 UIG 发行清单缺少文件摘要。');
  }

  const declared = new Map();
  for (const item of manifest.files) {
    if (!item || typeof item !== 'object') throw new Error('独立 UIG 发行文件项无效。');
    const key = safeRelative(item.path);
    if (!key.startsWith(UIG_PREFIX)) throw new Error(`独立 UIG 发行路径越界（${key}）。`);
    if (declared.has(key)) throw new Error('独立 UIG 发行清单包含重复文件。');
    if (typeof item.sha256 !== 'string' || !DIGEST.test(item.sha256) ||
        !Number.isSafeInteger(item.bytes) || item.bytes < 0) {
      throw new Error(`独立 UIG 发行文件摘要无效（${key}）。`);
    }
    const path = join(folder, ...key.split('/'));
    const info = await lstat(path).catch(() => null);
    if (!info || !info.isFile() || info.isSymbolicLink()) {
      throw new Error(`独立 UIG 发行文件缺失或不是普通文件（${key}）。`);
    }
    if (info.size !== item.bytes || await sha256File(path) !== item.sha256) {
      throw new Error(`独立 UIG 发行文件被篡改（${key}）。`);
    }
    declared.set(key, item);
  }
  if (!declared.has(UIG_ENTRY)) {
    throw new Error(`独立 UIG 发行缺少入口文件（${UIG_ENTRY}）。`);
  }

  // 顶层只允许 uig-release.json 和 dist/；dist/ 下只允许 uig/；dist/uig/ 下不得含清单外文件。
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.name === 'uig-release.json' && entry.isFile()) continue;
    if (entry.name === 'dist' && entry.isDirectory()) continue;
    throw new Error(`独立 UIG 发行根目录包含清单外条目（${entry.name}）。`);
  }
  for (const entry of await readdir(join(folder, 'dist'), { withFileTypes: true })) {
    if (entry.name === 'uig' && entry.isDirectory()) continue;
    throw new Error(`独立 UIG 发行 dist 目录包含清单外条目（${entry.name}）。`);
  }
  const actualPaths = await walk(join(folder, 'dist', 'uig'));
  const actual = [];
  for (const file of actualPaths) actual.push(await fileEntry(folder, file));
  if (actual.length !== declared.size) {
    throw new Error('独立 UIG 发行文件集合与清单不符。');
  }
  for (const item of actual) {
    if (!declared.has(item.path)) {
      throw new Error(`独立 UIG 发行包含清单外文件（${item.path}）。`);
    }
  }
  const computed = computeUigMetadata(actual);
  if (computed.fileCount !== manifest.fileCount || computed.bundleSha256 !== bundleSha256) {
    throw new Error('独立 UIG 发行汇总摘要不符。');
  }
  return { manifest, folder, uiDir: join(folder, 'dist', 'uig'), files: declared };
}

/** 读取独立 UIG 活动指针；仅文件不存在时返回 null（回退至主发行内置 dist/uig）。 */
export async function readActiveUig({ root = ROOT } = {}) {
  let raw;
  try {
    raw = await readFile(uigActivePath(root), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
  let pointer;
  try {
    pointer = JSON.parse(raw);
  } catch {
    throw new Error('独立 UIG 活动指针不是有效 JSON。');
  }
  if (!pointer || pointer.version !== 1 || !DIGEST.test(pointer.bundleSha256 ?? '')) {
    throw new Error('独立 UIG 活动指针格式无效。');
  }
  if (pointer.previousBundleSha256 !== null && pointer.previousBundleSha256 !== undefined &&
      !DIGEST.test(pointer.previousBundleSha256)) {
    throw new Error('独立 UIG 前一活动摘要无效。');
  }
  return pointer;
}

/** 校验后激活独立 UIG 发行指针，绝不改动主发行指针。 */
export async function activateUigRelease({ root = ROOT, bundleSha256 } = {}) {
  const verified = await verifyUigRelease({ root, bundleSha256 });
  const current = await readActiveUig({ root });
  if (current?.bundleSha256 === bundleSha256) return current;
  const pointer = {
    version: 1,
    bundleSha256,
    sourceSha: verified.manifest.sourceSha ?? null,
    previousBundleSha256: current?.bundleSha256 ?? null,
    activatedAt: new Date().toISOString(),
  };
  await mkdir(releasesRoot(root), { recursive: true });
  await writeFileAtomic(uigActivePath(root), `${JSON.stringify(pointer, null, 2)}\n`);
  await appendUigHistory(root, {
    event: 'uig.activated',
    bundleSha256,
    previousBundleSha256: pointer.previousBundleSha256,
  });
  return pointer;
}

/** 回滚独立 UIG 指针到前一已验证 UIG 发行，绝不改动主发行指针。 */
export async function rollbackUigRelease({ root = ROOT } = {}) {
  const current = await readActiveUig({ root });
  if (!current) throw new Error('没有活动独立 UIG 发行，无法回滚。');
  if (!current.previousBundleSha256) throw new Error('没有可回滚的前一独立 UIG 发行。');
  const verified = await verifyUigRelease({ root, bundleSha256: current.previousBundleSha256 });
  const pointer = {
    version: 1,
    bundleSha256: current.previousBundleSha256,
    sourceSha: verified.manifest.sourceSha ?? null,
    previousBundleSha256: current.bundleSha256,
    activatedAt: new Date().toISOString(),
  };
  await mkdir(releasesRoot(root), { recursive: true });
  await writeFileAtomic(uigActivePath(root), `${JSON.stringify(pointer, null, 2)}\n`);
  await appendUigHistory(root, {
    event: 'uig.rolledback',
    bundleSha256: pointer.bundleSha256,
    from: current.bundleSha256,
  });
  return pointer;
}

export async function uigReleaseStatus({ root = ROOT } = {}) {
  const active = await readActiveUig({ root });
  const entries = await readdir(uigReleasesRoot(root), { withFileTypes: true }).catch(() => []);
  const releases = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !DIGEST.test(entry.name)) continue;
    const verified = await verifyUigRelease({ root, bundleSha256: entry.name })
      .then(() => true, () => false);
    releases.push({ bundleSha256: entry.name, verified });
  }
  releases.sort((a, b) => a.bundleSha256.localeCompare(b.bundleSha256));
  // sourceSha 为 null 表示旧版本或未指定 --sha 打包，来源未锚定；
  // 已有字段保持不变，只追加显式提示，避免静默把无来源发行当作可追溯版本。
  const sourceAnchored = active?.sourceSha !== null && active?.sourceSha !== undefined;
  return {
    active,
    previous: active?.previousBundleSha256 ?? null,
    sourceAnchored,
    sourceNotice: sourceAnchored ? null : '来源未锚定',
    releases,
  };
}

function usage() {
  return [
    '用法：node scripts/aap-release.mjs <命令>',
    '  pack --sha <40位SHA> [--source <检出>]  从该检出的已构建产物打包不可变发行（默认当前）',
    '  verify [--sha <SHA>]   校验发行清单与每文件 SHA-256',
    '  activate --sha <SHA>   校验后切换活动发行',
    '  rollback               回滚到前一已验证发行',
    '  status                 显示活动版本、前一版本和发行列表',
    '  uig-pack [--sha <40位SHA>] [--source <检出>] [--root <根>]  独立打包 dist/uig 不可变发行',
    '  uig-verify [--bundle <64位SHA>] [--root <根>]               校验独立 UIG 发行',
    '  uig-activate --bundle <64位SHA>               校验后激活独立 UIG 指针',
    '  uig-rollback                                  回滚独立 UIG 指针（不影响主发行）',
    '  uig-status [--root <根>]                      显示独立 UIG 活动版本与发行列表',
  ].join('\n');
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const flag = name => {
    const index = rest.indexOf(name);
    return index >= 0 ? rest[index + 1] : undefined;
  };
  const sha = flag('--sha');
  const bundle = flag('--bundle');
  // --root 只改变受控目录位置，越界拒绝仍由各库函数负责。
  const rootFlag = flag('--root');
  const rootOptions = rootFlag === undefined ? {} : { root: resolve(rootFlag) };
  if (command === 'pack') {
    const source = flag('--source');
    const manifest = await packRelease({ sha, ...(source ? { source } : {}) });
    console.log(JSON.stringify({ packed: manifest.sha, files: manifest.files.length }));
  } else if (command === 'verify') {
    const target = sha ?? (await readActive())?.sha;
    if (!target) throw new Error('没有活动发行，请提供 --sha。');
    const result = await verifyRelease({ sha: target });
    console.log(JSON.stringify({ verified: result.manifest.sha, files: result.files.size }));
  } else if (command === 'activate') {
    if (!sha) throw new Error('activate 需要 --sha。');
    console.log(JSON.stringify(await activateRelease({ sha })));
  } else if (command === 'rollback') {
    console.log(JSON.stringify(await rollbackRelease()));
  } else if (command === 'status') {
    console.log(JSON.stringify(await releaseStatus(), null, 2));
  } else if (command === 'uig-pack') {
    const source = flag('--source');
    const manifest = await packUigRelease({
      ...rootOptions, ...(sha ? { sha } : {}), ...(source ? { source } : {}),
    });
    console.log(JSON.stringify({ packedUig: manifest.bundleSha256, files: manifest.fileCount }));
  } else if (command === 'uig-verify') {
    const target = bundle ?? (await readActiveUig(rootOptions))?.bundleSha256;
    if (!target) throw new Error('没有活动独立 UIG 发行，请提供 --bundle。');
    const result = await verifyUigRelease({ ...rootOptions, bundleSha256: target });
    console.log(JSON.stringify({ verifiedUig: result.manifest.bundleSha256, files: result.files.size }));
  } else if (command === 'uig-activate') {
    if (!bundle) throw new Error('uig-activate 需要 --bundle。');
    console.log(JSON.stringify(await activateUigRelease({ ...rootOptions, bundleSha256: bundle })));
  } else if (command === 'uig-rollback') {
    console.log(JSON.stringify(await rollbackUigRelease(rootOptions)));
  } else if (command === 'uig-status') {
    console.log(JSON.stringify(await uigReleaseStatus(rootOptions), null, 2));
  } else {
    console.log(usage());
    if (command && command !== 'help' && command !== '--help') process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
