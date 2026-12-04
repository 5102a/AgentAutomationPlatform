import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteText } from './shared/atomic-fs.mjs';

export const clients = ['codex', 'claude', 'pi', 'omp', 'antigravity', 'dsh'];

async function exists(target, type) {
  const info = await stat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  return type === 'file' ? info?.isFile() : info?.isDirectory();
}

async function profiles(home, directory, filename) {
  const base = join(home, directory);
  if (!await exists(base, 'dir')) return [];
  const entries = await readdir(base, { withFileTypes: true });
  const paths = entries.filter(e => e.isDirectory()).map(e => join(base, e.name, filename));
  const present = await Promise.all(paths.map(file => exists(file, 'file')));
  return paths.filter((_, index) => present[index]).sort();
}

export async function clientFiles(home, requested) {
  const files = [];
  for (const client of requested === 'all' ? clients : [requested]) {
    let paths;
    let format = 'json';
    if (client === 'codex') {
      format = 'toml';
      const userProfiles = (await profiles(home, '.codex', 'config.toml'))
        .filter(file => !['browser', 'computer-use'].includes(basename(dirname(file))));
      paths = [join(home, '.codex/config.toml'), ...userProfiles];
    } else if (client === 'claude') {
      paths = [...await profiles(home, '.claude', '.claude.json')];
      if (await exists(join(home, '.claude'), 'dir') || await exists(join(home, '.claude.json'), 'file')) {
        paths.unshift(join(home, '.claude.json'));
      }
    } else if (client === 'dsh') {
      format = 'dsh';
      paths = await profiles(home, '.dsh/profiles', 'cordis.patch.yml');
    } else {
      const locations = {
        pi: '.pi/agent/mcp.json', omp: '.omp/agent/mcp.json',
        antigravity: '.gemini/config/mcp_config.json',
      };
      paths = [join(home, locations[client])];
    }
    const found = [];
    for (const file of paths) {
      if (await exists(dirname(file), 'dir')) found.push({ client, file, format });
    }
    if (requested !== 'all' && !found.length) throw new Error(`找不到 ${client} 的用户配置目录。`);
    files.push(...found);
  }
  if (!files.length) throw new Error('没有找到支持的 CLI Agent 用户配置。');
  return files;
}

const escape = value => value.replace(/[.*+?^${|\[\]\\}()]/g, '\\$&');
const normalized = target => {
  const absolute = resolve(target).replaceAll('\\', '/');
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
};

function isManagedBrowserEntry(candidate) {
  return /(?:^|\/)mcp\/browser_task\/aap-browser\.mjs$/.test(normalized(candidate));
}

function isManagedComputerEntry(candidate) {
  return /(?:^|\/)mcp\/computer_use\/aap-computer\.mjs$/.test(normalized(candidate));
}

function isManagedHubEntry(candidate) {
  return /(?:^|\/)mcp\/hub\.mjs$/.test(normalized(candidate));
}

function approvedReplacement(previous, entry) {
  if (!previous?.command || !Array.isArray(previous.args)) return false;
  const oldEntry = previous.args.at(-1);
  if (typeof oldEntry !== 'string') return false;
  if (normalized(oldEntry) === normalized(entry)) return true;
  if (isManagedBrowserEntry(entry) && isManagedBrowserEntry(oldEntry)) return true;
  if (isManagedComputerEntry(entry) && isManagedComputerEntry(oldEntry)) return true;
  if (isManagedHubEntry(entry) && isManagedHubEntry(oldEntry)) return true;
  return false;
}

function readStdioBlock(block) {
  const command = /^ *command\s*(?:=|:)\s*(.+)$/m.exec(block)?.[1];
  const args = /^ *args\s*(?:=|:)\s*(.+)$/m.exec(block)?.[1];
  return command && args ? { command: JSON.parse(command), args: JSON.parse(args) } : null;
}

function updateBlock(block, spec) {
  return block.replace(/^( *command\s*(?:=|:)\s*).+$/m, (_, lead) => lead + JSON.stringify(spec.command))
    .replace(/^( *args\s*(?:=|:)\s*).+$/m, (_, lead) => lead + JSON.stringify(spec.args));
}

function isManagedLegacyEntry(name, previous) {
  if (!previous?.command || !Array.isArray(previous.args)) return false;
  const oldEntry = previous.args.at(-1);
  if (typeof oldEntry !== 'string') return false;
  if (name === 'aap_browser_use') return isManagedBrowserEntry(oldEntry);
  if (name === 'aap_computer_use') return isManagedComputerEntry(oldEntry);
  return false;
}

function pruneLegacyManagedServers(target, output, servers) {
  const installsHub = servers.some(server => server.name === 'aap' && isManagedHubEntry(server.entry));
  if (!installsHub) return output;
  const keptNames = new Set(servers.map(server => server.name));
  const legacyNames = ['aap_browser_use', 'aap_computer_use'].filter(name => !keptNames.has(name));
  if (!legacyNames.length) return output;

  if (target.format === 'json') {
    const data = JSON.parse(output.trim() || '{}');
    if (!data || typeof data !== 'object' || Array.isArray(data) || !data.mcpServers || typeof data.mcpServers !== 'object') {
      return output;
    }
    let changed = false;
    for (const name of legacyNames) {
      if (Object.hasOwn(data.mcpServers, name) && isManagedLegacyEntry(name, data.mcpServers[name])) {
        delete data.mcpServers[name];
        changed = true;
      }
    }
    return changed ? JSON.stringify(data, null, 2) + '\n' : output;
  }

  if (target.format === 'toml') {
    let next = output;
    for (const name of legacyNames) {
      const mainPattern = new RegExp(`^\\[mcp_servers\\.${escape(name)}\\][ \\t]*\\r?\\n[\\s\\S]*?(?=^\\[|$(?![\\s\\S]))`, 'm');
      const match = mainPattern.exec(next);
      if (!match || !isManagedLegacyEntry(name, readStdioBlock(match[0]))) continue;
      next = next.replace(match[0], '');
      const subPattern = new RegExp(`^\\[mcp_servers\\.${escape(name)}\\.[^\\]]+\\][ \\t]*\\r?\\n[\\s\\S]*?(?=^\\[|$(?![\\s\\S]))`, 'gm');
      next = next.replace(subPattern, '');
    }
    return next.replace(/^\r?\n+/, '').replace(/\r?\n{3,}/g, '\n\n').trimEnd() + '\n';
  }

  let next = output;
  for (const name of legacyNames) {
    const id = 'mcp-' + name.replaceAll('_', '-');
    const pattern = new RegExp(`(?:\\r?\\n)*^- insert:\\r?\\n    - id: ${escape(id)}\\r?\\n      name: '@deepseek-ai/dsh-mcp-client'\\r?\\n      config:\\r?\\n        serverName: ${escape(name)}\\r?\\n        transport: stdio\\r?\\n        command: [^\\r\\n]+\\r?\\n        args: [^\\r\\n]+\\r?\\n?`, 'm');
    const match = pattern.exec(next);
    if (!match || !isManagedLegacyEntry(name, readStdioBlock(match[0]))) continue;
    next = next.replace(match[0], '');
  }
  return next.trimEnd() + '\n';
}

export function renderClient(target, before, servers) {
  let output = (before ?? '').replace(/^\uFEFF/, '');
  for (const { name, spec, entry } of servers) {
    const refuse = () => { throw new Error(`MCP ${name} 已有独立配置或重复注册，保留原配置：${target.file}`); };
    const owns = previous => approvedReplacement(previous, entry);
    if (target.format === 'json') {
      const data = JSON.parse(output.trim() || '{}');
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('客户端配置应为 JSON 对象。');
      data.mcpServers ??= {};
      if (!data.mcpServers || typeof data.mcpServers !== 'object' || Array.isArray(data.mcpServers)) {
        throw new Error('mcpServers 应为 JSON 对象。');
      }
      const current = Object.hasOwn(data.mcpServers, name);
      if (current && !owns(data.mcpServers[name])) refuse();
      const settings = current ? data.mcpServers[name] : undefined;
      const timeout = target.client === 'pi' ? { timeout: 130 }
        : target.client === 'antigravity' ? { timeoutSeconds: 130 } : {};
      data.mcpServers[name] = { ...timeout, ...settings, ...spec };
      output = JSON.stringify(data, null, 2) + '\n';
    } else if (target.format === 'toml') {
      const pattern = new RegExp(`^\\[mcp_servers\\.${escape(name)}\\][ \\t]*\\r?\\n[\\s\\S]*?(?=^\\[|$(?![\\s\\S]))`, 'm');
      const match = pattern.exec(output);
      if (match) {
        if (!owns(readStdioBlock(match[0]))) refuse();
        output = output.replace(match[0], block => updateBlock(block, spec));
      } else {
        output = output.trimEnd() + (output.trim() ? '\n\n' : '')
          + `[mcp_servers.${name}]\ncommand = ${JSON.stringify(spec.command)}\nargs = ${JSON.stringify(spec.args)}\nstartup_timeout_sec = 20\ntool_timeout_sec = 130\n`;
      }
    } else {
      const id = 'mcp-' + name.replaceAll('_', '-');
      const pattern = new RegExp(`^    - id: ${escape(id)}\\r?\\n      name: '@deepseek-ai/dsh-mcp-client'\\r?\\n      config:\\r?\\n        serverName: ${escape(name)}\\r?\\n        transport: stdio\\r?\\n        command: [^\\r\\n]+\\r?\\n        args: [^\\r\\n]+`, 'm');
      const match = pattern.exec(output);
      if (match) {
        if (!owns(readStdioBlock(match[0]))) refuse();
        output = output.replace(match[0], block => updateBlock(block, spec));
      } else {
        if (new RegExp(`^\\s*- id: ${escape(id)}\\s*$`, 'm').test(output)) refuse();
        output = output.replace(/^\[\][ \t]*\r?\n?/m, '').trimEnd()
          + `\n\n- insert:\n    - id: ${id}\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: ${name}\n        transport: stdio\n        command: ${JSON.stringify(spec.command)}\n        args: ${JSON.stringify(spec.args)}\n`;
      }
    }
  }
  return pruneLegacyManagedServers(target, output, servers);
}

const readConfig = target => readFile(target, 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});

export async function installClients(targets, servers) {
  const plans = await Promise.all(targets.map(async target => {
    const before = await readConfig(target.file);
    return { ...target, before, after: renderClient(target, before, servers) };
  }));
  const receipts = [];
  for (const { client, file, before, after } of plans) {
    if (before === after) {
      receipts.push({ client, file, status: 'unchanged' });
      continue;
    }
    if (await readConfig(file) !== before) throw new Error(`客户端配置在安装期间发生变化，请重试：${file}`);
    const backup = before !== null ? `${file}.last-good` : undefined;
    await atomicWriteText(file, after, { backupLastGood: before !== null });
    receipts.push({ client, file, status: 'installed', ...(backup && { backup }) });
  }
  return receipts;
}
