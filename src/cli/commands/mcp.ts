import { existsSync } from 'node:fs';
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

function catalogPath(env: NodeJS.ProcessEnv): string {
  const custom = env.AAP_MCP_ROOT?.trim();
  if (custom && !isAbsolute(custom)) throw new CliUsageError('AAP_MCP_ROOT 必须是 MCP 目录的绝对路径。');
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const releases = dirname(repo);
  const local = dirname(releases);
  const host = basename(releases) === 'releases' && basename(local) === '.local'
    && /^[a-f0-9]{40}$/.test(basename(repo)) ? dirname(local) : repo;
  const file = resolve(custom || join(host, 'mcp'), 'catalog.mjs');
  if (!existsSync(file)) throw new Error('找不到 AAP 的 MCP 目录，请使用 AAP 源码目录或配置 AAP_MCP_ROOT。');
  return file;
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
