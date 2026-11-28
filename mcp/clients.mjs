import { readFile, readdir, stat, writeFile, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export const clients = ['codex', 'claude', 'pi', 'omp', 'antigravity', 'dsh'];

async function exists(path, type) {
  const info = await stat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  return type === 'file' ? info?.isFile() : info?.isDirectory();
}

async function profiles(home, directory, filename) {
  const base = join(home, directory);
  if (!await exists(base, 'dir')) return [];
  const entries = await readdir(base, { withFileTypes: true });
  const paths = entries.filter(e => e.isDirectory()).map(e => join(base, e.name, filename));
  const present = await Promise.all(paths.map(path => exists(path, 'file')));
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
const normalized = path => {
  const absolute = resolve(path).replaceAll('\\', '/');
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
};

function isManagedBrowserEntry(candidate) {
  const norm = normalized(candidate);
  return /(?:^|\/)(?:mcp\/browser_task|browser-task-mcp)\/(?:aap-browser|server)\.mjs$/.test(norm);
}

function isManagedComputerEntry(candidate) {
  const norm = normalized(candidate);
  return /(?:^|\/)mcp\/computer_use\/(?:aap-computer|server)\.mjs$/.test(norm);
}

function approvedReplacement(previous, entry, legacyEntries) {
  if (!previous?.command) return false;
  if (!Array.isArray(previous.args)) return false;
  const oldEntry = previous.args.at(-1);
  if (typeof oldEntry !== 'string') return false;
  if ([entry, ...legacyEntries].some(candidate => candidate && normalized(oldEntry) === normalized(candidate))) {
    return true;
  }
  if (isManagedBrowserEntry(entry) && isManagedBrowserEntry(oldEntry)) return true;
  if (isManagedComputerEntry(entry) && isManagedComputerEntry(oldEntry)) return true;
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

export function renderClient(target, before, servers) {
  let output = (before ?? '').replace(/^\uFEFF/, '');
  for (const { name, spec, entry, legacyName, legacyEntries = [] } of servers) {
    const refuse = () => { throw new Error(`MCP ${name} 已有独立配置或重复注册，保留原配置：${target.file}`); };
    const owns = previous => approvedReplacement(previous, entry, legacyEntries);
    const selectBlock = pattern => {
      const current = pattern(name).exec(output);
      const previous = legacyName ? pattern(legacyName).exec(output) : null;
      const legacy = previous && owns(readStdioBlock(previous[0]));
      if (current && (!owns(readStdioBlock(current[0])) || legacy)) refuse();
      return { match: current ?? (legacy ? previous : null), legacy };
    };
    if (target.format === 'json') {
      const data = JSON.parse(output.trim() || '{}');
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('客户端配置应为 JSON 对象。');
      data.mcpServers ??= {};
      if (!data.mcpServers || typeof data.mcpServers !== 'object' || Array.isArray(data.mcpServers)) {
        throw new Error('mcpServers 应为 JSON 对象。');
      }
      const current = Object.hasOwn(data.mcpServers, name);
      const previous = legacyName && Object.hasOwn(data.mcpServers, legacyName) && owns(data.mcpServers[legacyName]);
      if (current && (!owns(data.mcpServers[name]) || previous)) refuse();
      const settings = current ? data.mcpServers[name] : previous ? data.mcpServers[legacyName] : undefined;
      const timeout = target.client === 'pi' ? { timeout: 130 }
        : target.client === 'antigravity' ? { timeoutSeconds: 130 } : {};
      if (previous) delete data.mcpServers[legacyName];
      data.mcpServers[name] = { ...timeout, ...settings, ...spec };
      output = JSON.stringify(data, null, 2) + '\n';
    } else if (target.format === 'toml') {
      const pattern = key => new RegExp(`^\\[mcp_servers\\.${escape(key)}\\][ \\t]*\\r?\\n[\\s\\S]*?(?=^\\[|$(?![\\s\\S]))`, 'm');
      const { match, legacy } = selectBlock(pattern);
      if (match) {
        output = output.replace(match[0], block => updateBlock(block, spec));
        if (legacy) {
          const headers = new RegExp(`^(\\[mcp_servers\\.)${escape(legacyName)}(?=[.\\]])`, 'gm');
          output = output.replace(headers, (_, prefix) => prefix + name);
        }
      } else {
        output = output.trimEnd() + (output.trim() ? '\n\n' : '')
          + `[mcp_servers.${name}]\ncommand = ${JSON.stringify(spec.command)}\nargs = ${JSON.stringify(spec.args)}\nstartup_timeout_sec = 20\ntool_timeout_sec = 130\n`;
      }
    } else {
      const id = key => 'mcp-' + key.replaceAll('_', '-');
      const pattern = key => new RegExp(`^    - id: ${escape(id(key))}\\r?\\n      name: '@deepseek-ai/dsh-mcp-client'\\r?\\n      config:\\r?\\n        serverName: ${escape(key)}\\r?\\n        transport: stdio\\r?\\n        command: [^\\r\\n]+\\r?\\n        args: [^\\r\\n]+`, 'm');
      const { match, legacy } = selectBlock(pattern);
      if (match) {
        if (legacy && new RegExp(`^\\s*- id: ${escape(id(name))}\\s*$`, 'm').test(output)) refuse();
        output = output.replace(match[0], block => {
          if (legacy) block = block.replace(`- id: ${id(legacyName)}`, `- id: ${id(name)}`)
            .replace(`serverName: ${legacyName}`, `serverName: ${name}`);
          return updateBlock(block, spec);
        });
      } else {
        if (new RegExp(`^\\s*- id: ${escape(id(name))}\\s*$`, 'm').test(output)) refuse();
        output = output.replace(/^\[\][ \t]*\r?\n?/m, '').trimEnd()
          + `\n\n- insert:\n    - id: ${id(name)}\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: ${name}\n        transport: stdio\n        command: ${JSON.stringify(spec.command)}\n        args: ${JSON.stringify(spec.args)}\n`;
      }
    }
  }
  return output;
}

const readConfig = path => readFile(path, 'utf8').catch(error => {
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
    const id = randomUUID();
    const temp = `${file}.aap-mcp-${id}.tmp`;
    let backup;
    try {
      await writeFile(temp, after, { flag: 'wx', mode: 0o600 });
      if (await readConfig(file) !== before) throw new Error(`客户端配置在安装期间发生变化，请重试：${file}`);
      if (before !== null) {
        backup = `${file}.before-aap-mcp-${id}.bak`;
        await writeFile(backup, before, { flag: 'wx', mode: 0o600 });
      }
      await rename(temp, file);
    } finally {
      await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    receipts.push({ client, file, status: 'installed', ...(backup && { backup }) });
  }
  return receipts;
}
