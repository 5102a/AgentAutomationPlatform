import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CliUsageError, flagBool, flagString, type ParsedArgs } from '../args.ts';
import { emitJson, emitResult, EXIT_OK } from '../format.ts';
import type { CliContext } from '../context.ts';

interface McpRegistration {
  readonly name: string;
  readonly version: string;
  readonly legacyName?: string;
  readonly description: string;
  readonly supported: boolean;
}

interface Catalog {
  readonly supportedClients: readonly string[];
  list(): Promise<readonly McpRegistration[]>;
  config(server: McpRegistration, env: NodeJS.ProcessEnv): Promise<unknown>;
  install(servers: readonly McpRegistration[], client: string | undefined, env: NodeJS.ProcessEnv): Promise<{
    readonly servers: readonly string[];
    readonly registrations: readonly { readonly client: string; readonly status: string }[];
  }>;
  serve(server: McpRegistration): Promise<void>;
}

function resolveSnapshotCatalog(env: NodeJS.ProcessEnv): string | null {
  const updateHome = env.AAP_UPDATE_HOME?.trim()
    ? resolve(env.AAP_UPDATE_HOME.trim())
    : join(homedir(), '.local', 'share', 'aap', 'updates');
  const currentCatalog = join(updateHome, 'current', 'mcp', 'catalog.mjs');
  if (existsSync(currentCatalog)) return currentCatalog;
  const statePath = join(updateHome, 'state.json');
  if (!existsSync(statePath)) return null;
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as { current?: { snapshotDir?: string } };
    const snapshotDir = state?.current?.snapshotDir;
    if (!snapshotDir) return null;
    const mcpBase = join(snapshotDir, 'mcp');
    if (!existsSync(mcpBase)) return null;
    for (const entry of readdirSync(mcpBase, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = join(mcpBase, entry.name, 'mcp', 'catalog.mjs');
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

function catalogPath(env: NodeJS.ProcessEnv): string {
  const custom = env.AAP_MCP_ROOT?.trim();
  if (custom && !isAbsolute(custom)) throw new CliUsageError('AAP_MCP_ROOT 必须是 MCP 目录的绝对路径。');
  if (custom) {
    const file = resolve(custom, 'catalog.mjs');
    if (!existsSync(file)) throw new Error('AAP_MCP_ROOT 下找不到 catalog.mjs。');
    return file;
  }
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const releases = dirname(repo);
  const local = dirname(releases);
  const host = basename(releases) === 'releases' && basename(local) === '.local'
    && /^[a-f0-9]{40}$/.test(basename(repo)) ? dirname(local) : repo;
  const repoCatalog = resolve(join(host, 'mcp'), 'catalog.mjs');
  if (existsSync(repoCatalog)) return repoCatalog;
  const snapshotCatalog = resolveSnapshotCatalog(env);
  if (snapshotCatalog) return snapshotCatalog;
  throw new Error('找不到 AAP 的 MCP 目录，请先运行 aap update、在 AAP 源码目录运行，或配置 AAP_MCP_ROOT。');
}

export async function runMcpCommand(
  ctx: CliContext,
  action: string | undefined,
  names: readonly string[],
  args: ParsedArgs,
): Promise<number> {
  const command = action ?? 'list';
  if (!['list', 'config', 'install', 'serve'].includes(command)) throw new CliUsageError(`未知 MCP 子命令：${command}`);
  const catalog = await import(pathToFileURL(catalogPath(ctx.env)).href) as Catalog;
  const registry = await catalog.list();
  const all = flagBool(args, 'all', false);
  const client = flagString(args, 'client');
  if (command !== 'install' && (all || client !== undefined)) {
    throw new CliUsageError('--all 和 --client 仅用于 aap mcp install。');
  }
  if (command === 'list') {
    if (names.length) throw new CliUsageError('aap mcp list 不接受 MCP 名称。');
    emitResult(ctx, { servers: registry.map(({ name, version, description, supported }) => ({ name, version, description, supported })) },
      registry.map(server => `${server.name}@${server.version}  ${server.description}${server.supported ? '' : '（当前平台不可安装）'}`).join('\n'));
    return EXIT_OK;
  }
  if (command === 'install' ? all === (names.length > 0) : names.length !== 1) {
    throw new CliUsageError(command === 'install' ? '请指定要安装的 MCP 名称，或单独使用 --all。' : '请指定一个 MCP 名称。');
  }
  const selected = all ? registry : [...new Set(names.map(name => {
    const server = registry.find(item => item.name === name || item.legacyName === name);
    if (!server) throw new CliUsageError(`未登记的 MCP：${name}`);
    return server;
  }))];
  if (command === 'config') {
    emitJson(ctx.stdout, await catalog.config(selected[0]!, ctx.env));
  } else if (command === 'serve') {
    await catalog.serve(selected[0]!);
  } else {
    if (client && !catalog.supportedClients.includes(client)) {
      throw new CliUsageError(`未知 CLI Agent：${client}。可选 ${catalog.supportedClients.join(', ')}。`);
    }
    const result = await catalog.install(selected, client, ctx.env);
    const count = result.registrations.filter(entry => entry.status === 'installed').length;
    emitResult(ctx, result, `已准备 ${result.servers.join(', ')}，更新 ${count} 个客户端配置。`);
  }
  return EXIT_OK;
}
