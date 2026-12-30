import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, extname, sep, delimiter } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { clients, clientFiles, installClients } from './clients.mjs';
import { resolveAapRuntimeVersion } from './shared/aap-version.mjs';
import { atomicWriteText } from './shared/atomic-fs.mjs';
import { withCrossProcessLease } from './shared/cross-process-lease.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const validName = /^[a-z][a-z0-9_-]*$/;
const validVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const run = promisify(execFile);
export const supportedClients = [...clients, 'all'];

const readOptional = target => readFile(target, 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});
const isFile = async target => (await stat(target).catch(error => {
  if (['ENOENT', 'ENOTDIR', 'EINVAL', 'EACCES', 'EPERM'].includes(error?.code)) return null;
  throw error;
}))?.isFile();

const cleanPathEntry = raw => String(raw || '').trim().replace(/^"+|"+$/g, '');

export async function list() {
  const registry = [];
  const names = new Set();
  for (const directory of await readdir(root, { withFileTypes: true })) {
    if ((!directory.isDirectory() && !directory.isSymbolicLink()) || !validName.test(directory.name)) continue;
    const location = join(root, directory.name);
    if (directory.isSymbolicLink()) {
      const targetInfo = await stat(location).catch(() => null);
      if (!targetInfo?.isDirectory()) continue;
    }
    const manifest = await readOptional(join(location, 'mcp.json'));
    if (manifest === null) continue;
    const { name, version, description, entry, platforms } = JSON.parse(manifest);
    if (typeof name !== 'string' || !validName.test(name) || typeof version !== 'string' || !validVersion.test(version) ||
        typeof description !== 'string' || !description.trim() ||
        typeof entry !== 'string' || basename(entry) !== entry ||
        !['.mjs', '.cjs', '.js'].includes(extname(entry)) ||
        (platforms !== undefined && (!Array.isArray(platforms) || platforms.some(platform => typeof platform !== 'string')))) {
      throw new Error(`MCP 登记格式无效：${directory.name}/mcp.json`);
    }
    const stableEntry = join(location, entry);
    const file = await realpath(stableEntry);
    const directoryPath = await realpath(location);
    if (!file.startsWith(directoryPath + sep) || !await isFile(file)) {
      throw new Error(`MCP 入口不在登记目录内：${directory.name}`);
    }
    if (names.has(name)) throw new Error(`MCP 名称重复：${name}`);
    names.add(name);
    registry.push({
      name,
      version,
      description,
      entry: stableEntry,
      realEntry: file,
      location,
      supported: !platforms || platforms.includes(process.platform),
      defaultInstall: false,
    });
  }
  const hubEntry = join(root, 'hub.mjs');
  if (await isFile(hubEntry) && !names.has('aap')) {
    const runtime = resolveAapRuntimeVersion({ component: 'aap' });
    const resolvedVer = runtime.cliVersion && validVersion.test(runtime.cliVersion) ? runtime.cliVersion : '0.1.91';
    registry.push({
      name: 'aap',
      version: resolvedVer,
      description: 'AAP 统一精简外骨骼入口（10 核心工具 / <5KB Schema，按需直通 Browser/Desktop/配方/安全护栏）',
      entry: hubEntry,
      realEntry: await realpath(hubEntry),
      location: root,
      supported: true,
      defaultInstall: true,
    });
  }
  return registry.sort((a, b) => a.name.localeCompare(b.name));
}

async function pythonw(env) {
  const configured = cleanPathEntry(env.AAP_PYTHONW);
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).map(cleanPathEntry).filter(Boolean);
  const candidates = configured ? [configured] : dirs.map(dir => join(dir, 'pythonw.exe'));
  for (const candidate of candidates) {
    if (!isAbsolute(candidate) || basename(candidate).toLowerCase() !== 'pythonw.exe') continue;
    // 跳过 Microsoft Store 0 字节 App Execution Alias 占位符（除非用户显式通过 AAP_PYTHONW 指定）
    if (!configured && /[\\/]Microsoft[\\/]WindowsApps[\\/]/i.test(candidate)) continue;
    const info = await stat(candidate).catch(() => null);
    if (info?.isFile() && info.size > 0) {
      return candidate;
    }
  }
  throw new Error('未找到 pythonw.exe，请设置 AAP_PYTHONW 为绝对路径。');
}

async function stdio(args, env) {
  if (process.platform !== 'win32') return { command: process.execPath, args };
  return { command: await pythonw(env), args: [join(root, 'stdio.pyw'), process.execPath, ...args] };
}

function ensureSupported(server) {
  if (!server.supported) throw new Error(`当前平台不支持 MCP ${server.name}。`);
}

export async function config(server, env = process.env) {
  ensureSupported(server);
  const supervisor = join(root, 'supervisor.mjs');
  if (!await isFile(supervisor)) {
    throw new Error(`缺少 MCP 热重载监督器：${supervisor}`);
  }
  const entryArgs = [supervisor, server.name, server.entry];
  return { mcpServers: { [server.name]: await stdio(entryArgs, env) } };
}

async function npmCli(env) {
  const dirs = [dirname(process.execPath), ...(env.PATH ?? env.Path ?? '').split(delimiter).map(cleanPathEntry).filter(Boolean)];
  const configured = cleanPathEntry(env.AAP_MCP_NPM_CLI);
  if (configured) {
    if (isAbsolute(configured) && await isFile(configured)) return configured;
    throw new Error('AAP_MCP_NPM_CLI 指向的文件不存在，请设置绝对路径。');
  }
  const candidates = dirs.flatMap(dir => [
    join(dir, 'node_modules/npm/bin/npm-cli.js'),
    join(dir, '..', 'lib', 'node_modules/npm/bin/npm-cli.js'),
    join(dir, '..', 'libexec', 'lib', 'node_modules/npm/bin/npm-cli.js'),
  ]);
  for (const candidate of candidates) {
    if (isAbsolute(candidate) && await isFile(candidate)) return candidate;
  }
  if (process.platform !== 'win32') {
    for (const dir of dirs) {
      const resolved = await realpath(join(dir, 'npm')).catch(() => null);
      if (resolved && resolved.endsWith('.js') && await isFile(resolved)) return resolved;
    }
  }
  throw new Error('未找到 npm-cli.js，请设置 AAP_MCP_NPM_CLI 为绝对路径。');
}

async function installDependencies(server, env) {
  if (server.location === root) return;
  const pkg = await readOptional(join(server.location, 'package.json'));
  if (pkg && Object.keys(JSON.parse(pkg).dependencies ?? {}).length) {
    const lock = await readFile(join(server.location, 'package-lock.json'), 'utf8');
    const fingerprint = createHash('sha256').update(process.platform).update(process.arch).update(pkg).update(lock).digest('hex');
    const stamp = join(server.location, 'node_modules', '.aap-mcp-install');
    if (await readOptional(stamp) !== fingerprint) {
      const { command, args } = await stdio([await npmCli(env), 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], env);
      try {
        await run(command, args, { cwd: server.location, env, windowsHide: true, timeout: 240000, maxBuffer: 1024 * 1024 });
      } catch (error) {
        throw new Error(`MCP ${server.name} 的依赖安装失败：${error.stderr?.trim().slice(-900) || error.message}`);
      }
      await atomicWriteText(stamp, fingerprint, { backupLastGood: false });
    }
  }
  if (process.platform === 'win32') {
    const winSetup = join(server.location, 'setup-windows.mjs');
    if (await isFile(winSetup)) {
      const { command, args } = await stdio([winSetup, '--no-check'], env);
      try {
        await run(command, args, { cwd: server.location, env, windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024 });
      } catch (error) {
        throw new Error(`MCP ${server.name} 的 Windows 原生助手构建失败：${error.stderr?.trim().slice(-900) || error.message}`);
      }
    }
  } else if (process.platform === 'darwin') {
    const cargoManifest = join(server.location, 'helper', 'Cargo.toml');
    const releaseBin = join(server.location, 'helper', 'target', 'release', 'aap-desktop-helper');
    const prebuiltBin = join(server.location, 'bin', `darwin-${process.arch}`, 'aap-desktop-helper');
    if (await isFile(cargoManifest) && !await isFile(releaseBin) && !await isFile(prebuiltBin)) {
      const cargoDirs = (env.PATH ?? '').split(delimiter).map(cleanPathEntry).filter(Boolean);
      const cargoHomeBin = join(homedir(), '.cargo', 'bin');
      let cargoBin = null;
      for (const dir of [...cargoDirs, cargoHomeBin]) {
        const cand = join(dir, 'cargo');
        if (isAbsolute(cand) && await isFile(cand)) { cargoBin = cand; break; }
      }
      if (cargoBin) {
        await run(cargoBin, ['build', '--release', '--manifest-path', cargoManifest], {
          cwd: join(server.location, 'helper'),
          env,
          windowsHide: true,
          timeout: 300000,
          maxBuffer: 2 * 1024 * 1024,
        }).catch(() => {});
      }
    }
  }
}

export async function install(servers, client, env = process.env) {
  servers.forEach(ensureSupported);
  const home = homedir();
  return await withCrossProcessLease({
    scope: 'mcp',
    key: 'install',
    purpose: 'mcp install',
    ttlMs: 120_000,
    waitTimeoutMs: 5_000,
    env,
  }, async () => {
    const targets = client ? await clientFiles(home, client, process.platform, env) : [];
    const entries = client ? await Promise.all(servers.map(async server => ({
      ...server,
      spec: (await config(server, env)).mcpServers[server.name],
    }))) : [];
    const depTargets = [...servers];
    if (servers.some(server => server.location === root)) {
      const seen = new Set(depTargets.map(server => server.name));
      for (const candidate of await list()) {
        if (candidate.location !== root && candidate.supported && !seen.has(candidate.name)) {
          depTargets.push(candidate);
          seen.add(candidate.name);
        }
      }
    }
    for (const server of depTargets) await installDependencies(server, env);
    const registrations = client ? await installClients(targets, entries, { isolateErrors: client === 'all' }) : [];
    return { servers: servers.map(server => server.name), registrations };
  }).catch(error => {
    if (error?.code === 'RESOURCE_LEASE_BUSY') {
      throw new Error('已有 MCP 安装进程，请稍后重试。');
    }
    throw error;
  });
}

export async function serve(server) {
  ensureSupported(server);
  const entry = await import(pathToFileURL(server.entry).href);
  if (server.entry === join(root, 'hub.mjs')) entry.serveHubStdio();
}
