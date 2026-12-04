import { readFile, readdir, realpath, stat, open, unlink, mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, extname, sep, delimiter } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv, promisify } from 'node:util';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { clients, clientFiles, installClients } from './clients.mjs';
import { withCrossProcessLease } from './shared/cross-process-lease.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const validName = /^[a-z][a-z0-9_-]*$/;
const validVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const run = promisify(execFile);
export const supportedClients = [...clients, 'all'];

const readOptional = path => readFile(path, 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});
const isFile = async path => (await stat(path).catch(error => {
  if (error.code !== 'ENOENT') throw error;
}))?.isFile();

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
    const { name = directory.name, version: manifestVersion, description, entry, platforms } = JSON.parse(manifest);
    let version = manifestVersion;
    if (version === undefined) {
      const pkgText = await readOptional(join(location, 'package.json'));
      const pkgVersion = pkgText ? JSON.parse(pkgText).version : undefined;
      version = typeof pkgVersion === 'string' && pkgVersion.trim() ? pkgVersion.trim() : '0.0.0';
    }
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
    const legacyName = name !== directory.name ? directory.name : undefined;
    for (const registeredName of [name, ...(legacyName ? [legacyName] : [])]) {
      if (names.has(registeredName)) throw new Error(`MCP 名称重复：${registeredName}`);
      names.add(registeredName);
    }
    registry.push({ name, version, legacyName, description, entry: stableEntry, realEntry: file, location,
      supported: !platforms || platforms.includes(process.platform) });
  }
  return registry.sort((a, b) => a.name.localeCompare(b.name));
}

async function pythonw(env) {
  const dotenv = parseEnv((await readOptional(join(root, '..', '.env'))) ?? '');
  const configured = env.AAP_RSI_PYTHONW?.trim() || dotenv.AAP_RSI_PYTHONW?.trim();
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  for (const candidate of configured ? [configured] : dirs.map(dir => join(dir, 'pythonw.exe'))) {
    if (isAbsolute(candidate) && basename(candidate).toLowerCase() === 'pythonw.exe' && await isFile(candidate)) {
      return candidate;
    }
  }
  throw new Error('未找到 pythonw.exe，请设置 AAP_RSI_PYTHONW 为绝对路径。');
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
  const useDirect = env?.AAP_MCP_DIRECT === '1';
  const entryArgs = !useDirect && await isFile(supervisor)
    ? [supervisor, server.name, server.entry]
    : [server.entry];
  return { mcpServers: { [server.name]: await stdio(entryArgs, env) } };
}

async function npmCli(env) {
  const dirs = [dirname(process.execPath), ...(env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)];
  const configured = env.AAP_MCP_NPM_CLI?.trim();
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
      await writeFile(stamp, fingerprint);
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
  }
}

export async function install(servers, client, env) {
  servers.forEach(ensureSupported);
  const home = homedir();
  const state = join(home, '.local', 'share', 'aap', 'mcp');
  await mkdir(state, { recursive: true });
  const lockPath = join(state, 'install.lock');
  return await withCrossProcessLease({
    lockPath,
    scope: 'mcp',
    key: 'install',
    purpose: 'mcp install',
    ttlMs: 120_000,
    waitTimeoutMs: 5_000,
    env,
  }, async () => {
    const targets = client ? await clientFiles(home, client) : [];
    const entries = client ? await Promise.all(servers.map(async server => ({
      ...server, spec: (await config(server, env)).mcpServers[server.name],
      ...(server.legacyName === 'browser_task' && {
        legacyEntries: [join(server.location, 'server.mjs'), join(home, '.local', 'share', 'browser-task-mcp', 'server.mjs')],
      }),
    }))) : [];
    for (const server of servers) await installDependencies(server, env);
    const registrations = client ? await installClients(targets, entries) : [];
    return { servers: servers.map(server => server.name), registrations };
  }).catch(error => {
    if (error?.code === 'RESOURCE_LEASE_BUSY') {
      throw new Error(`已有 MCP 安装进程，请稍后重试。锁文件：${lockPath}`);
    }
    throw error;
  });
}

export async function serve(server) {
  ensureSupported(server);
  await import(pathToFileURL(server.entry).href);
}
