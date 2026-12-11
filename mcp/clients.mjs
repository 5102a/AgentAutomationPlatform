import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteText } from './shared/atomic-fs.mjs';

export const clients = ['claude', 'claude-desktop', 'codex', 'cursor', 'windsurf', 'vscode', 'antigravity', 'pi', 'omp'];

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

function resolveAppConfigPath(home, platform, env, { darwin, win32, linux }) {
  if (platform === 'darwin') return join(home, 'Library/Application Support', darwin);
  if (platform === 'win32') {
    const appData = env?.APPDATA?.trim() || join(home, 'AppData', 'Roaming');
    return join(appData, win32);
  }
  const xdgConfig = env?.XDG_CONFIG_HOME?.trim() || join(home, '.config');
  return join(xdgConfig, linux);
}

export async function clientFiles(home, requested, platform = process.platform, env = process.env) {
  const files = [];
  for (const client of requested === 'all' ? clients : [requested]) {
    let paths;
    let format = 'json';
    let rootKey = 'mcpServers';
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
    } else if (client === 'claude-desktop') {
      paths = [resolveAppConfigPath(home, platform, env, {
        darwin: 'Claude/claude_desktop_config.json',
        win32: 'Claude/claude_desktop_config.json',
        linux: 'Claude/claude_desktop_config.json',
      })];
    } else if (client === 'vscode') {
      rootKey = 'servers';
      paths = [resolveAppConfigPath(home, platform, env, {
        darwin: 'Code/User/mcp.json',
        win32: 'Code/User/mcp.json',
        linux: 'Code/User/mcp.json',
      })];
    } else {
      const locations = {
        cursor: '.cursor/mcp.json',
        windsurf: '.codeium/windsurf/mcp_config.json',
        pi: '.pi/agent/mcp.json',
        omp: '.omp/agent/mcp.json',
        antigravity: '.gemini/config/mcp_config.json',
      };
      paths = [join(home, locations[client])];
    }
    const found = [];
    for (const file of paths) {
      if (await exists(dirname(file), 'dir')) found.push({ client, file, format, rootKey });
    }
    if (requested !== 'all' && !found.length) throw new Error(`找不到 ${client} 的用户配置目录。`);
    files.push(...found);
  }
  if (!files.length) throw new Error('没有找到支持的 AI 客户端用户配置目录。请先安装任一支持的客户端，或运行 `aap mcp config aap` 获取标准 MCP JSON 手动配置。');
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

function stripInlineComment(raw) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && !escaped) {
        escaped = true;
        continue;
      }
      if (ch === quote && !escaped) quote = null;
      escaped = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return raw.slice(0, i).trim();
  }
  return raw.trim();
}

function parseConfigString(raw) {
  const cleaned = stripInlineComment(raw);
  if (!cleaned) return null;
  if (cleaned.startsWith("'")) {
    if (!cleaned.endsWith("'") || cleaned.length < 2) return null;
    return cleaned.slice(1, -1).replace(/''/g, "'");
  }
  if (cleaned.startsWith('"')) {
    return JSON.parse(cleaned);
  }
  return cleaned;
}

function findArgsSpan(block) {
  const header = /^( *args\s*(?:=|:)\s*)/m.exec(block);
  if (!header) return null;
  const valueStart = header.index + header[0].length;
  let idx = valueStart;
  while (idx < block.length && (block[idx] === ' ' || block[idx] === '\t')) idx += 1;
  if (block[idx] !== '[') {
    const lineEnd = block.indexOf('\n', valueStart);
    const end = lineEnd === -1 ? block.length : (block[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd);
    return { start: header.index, lead: header[1], valueStart, end, raw: block.slice(valueStart, end) };
  }
  let depth = 0;
  let quote = null;
  let escaped = false;
  let inComment = false;
  for (let i = idx; i < block.length; i += 1) {
    const ch = block[i];
    if (inComment) {
      if (ch === '\n') inComment = false;
      continue;
    }
    if (quote) {
      if (quote === '"' && ch === '\\' && !escaped) {
        escaped = true;
        continue;
      }
      if (ch === quote && !escaped) quote = null;
      escaped = false;
      continue;
    }
    if (ch === '#') {
      inComment = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        return { start: header.index, lead: header[1], valueStart, end: i + 1, raw: block.slice(idx, i + 1) };
      }
    }
  }
  return null;
}

function parseConfigArgs(rawArray) {
  const trimmed = rawArray.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const inner = trimmed.slice(1, -1);
  const items = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i])) i += 1;
    if (i >= inner.length) break;
    if (inner[i] === '#') {
      while (i < inner.length && inner[i] !== '\n') i += 1;
      continue;
    }
    const ch = inner[i];
    if (ch === '"') {
      let j = i + 1;
      let escaped = false;
      while (j < inner.length) {
        if (inner[j] === '\\' && !escaped) {
          escaped = true;
          j += 1;
          continue;
        }
        if (inner[j] === '"' && !escaped) break;
        escaped = false;
        j += 1;
      }
      if (j >= inner.length) return null;
      items.push(JSON.parse(inner.slice(i, j + 1)));
      i = j + 1;
    } else if (ch === "'") {
      let j = i + 1;
      while (j < inner.length && inner[j] !== "'") j += 1;
      if (j >= inner.length) return null;
      items.push(inner.slice(i + 1, j));
      i = j + 1;
    } else {
      return null;
    }
  }
  return items;
}

function readStdioBlock(block) {
  try {
    const commandRaw = /^ *command\s*(?:=|:)\s*(.+)$/m.exec(block)?.[1];
    const argsSpan = findArgsSpan(block);
    if (!commandRaw || !argsSpan) return null;
    const command = parseConfigString(commandRaw);
    const args = parseConfigArgs(argsSpan.raw);
    return typeof command === 'string' && Array.isArray(args) ? { command, args } : null;
  } catch {
    return null;
  }
}

function updateBlock(block, spec) {
  let updated = block.replace(/^( *command\s*(?:=|:)\s*).+$/m, (_, lead) => lead + JSON.stringify(spec.command));
  const argsSpan = findArgsSpan(updated);
  if (argsSpan) {
    updated = updated.slice(0, argsSpan.start) + argsSpan.lead + JSON.stringify(spec.args) + updated.slice(argsSpan.end);
  }
  return updated;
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
    const key = target.rootKey || (target.client === 'vscode' ? 'servers' : 'mcpServers');
    const data = JSON.parse(output.trim() || '{}');
    if (!data || typeof data !== 'object' || Array.isArray(data) || !data[key] || typeof data[key] !== 'object') {
      return output;
    }
    let changed = false;
    for (const name of legacyNames) {
      if (Object.hasOwn(data[key], name) && isManagedLegacyEntry(name, data[key][name])) {
        delete data[key][name];
        changed = true;
      }
    }
    return changed ? JSON.stringify(data, null, 2) + '\n' : output;
  }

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

export function renderClient(target, before, servers) {
  let output = (before ?? '').replace(/^\uFEFF/, '');
  for (const { name, spec, entry } of servers) {
    const refuse = () => { throw new Error(`MCP ${name} 已有独立配置或重复注册，保留原配置：${target.file}`); };
    const owns = previous => approvedReplacement(previous, entry);
    if (target.format === 'json') {
      const key = target.rootKey || (target.client === 'vscode' ? 'servers' : 'mcpServers');
      const data = JSON.parse(output.trim() || '{}');
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('客户端配置应为 JSON 对象。');
      data[key] ??= {};
      if (!data[key] || typeof data[key] !== 'object' || Array.isArray(data[key])) {
        throw new Error(`${key} 应为 JSON 对象。`);
      }
      const current = Object.hasOwn(data[key], name);
      if (current && !owns(data[key][name])) refuse();
      const settings = current ? data[key][name] : undefined;
      const clientExtras = target.client === 'pi' ? { timeout: 130 }
        : target.client === 'antigravity' ? { timeoutSeconds: 130 }
        : target.client === 'vscode' ? { type: 'stdio' } : {};
      data[key][name] = { ...clientExtras, ...settings, ...spec };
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
      throw new Error(`不支持的客户端配置格式：${target.format}`);
    }
  }
  return pruneLegacyManagedServers(target, output, servers);
}

const readConfig = target => readFile(target, 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});

export async function installClients(targets, servers, { isolateErrors = false } = {}) {
  const plans = [];
  const receipts = [];
  for (const target of targets) {
    try {
      const before = await readConfig(target.file);
      plans.push({ ...target, before, after: renderClient(target, before, servers) });
    } catch (err) {
      if (!isolateErrors) throw err;
      receipts.push({ client: target.client, file: target.file, status: 'error', error: err instanceof Error ? err.message : String(err) });
    }
  }
  for (const { client, file, before, after } of plans) {
    try {
      if (before === after) {
        receipts.push({ client, file, status: 'unchanged' });
        continue;
      }
      if (await readConfig(file) !== before) throw new Error(`客户端配置在安装期间发生变化，请重试：${file}`);
      const backup = before !== null ? `${file}.last-good` : undefined;
      await atomicWriteText(file, after, { backupLastGood: before !== null });
      receipts.push({ client, file, status: 'installed', ...(backup && { backup }) });
    } catch (err) {
      if (!isolateErrors) throw err;
      receipts.push({ client, file, status: 'error', error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (isolateErrors && targets.length > 0 && receipts.every(r => r.status === 'error')) {
    throw new Error(`全部客户端 MCP 配置安装失败：${receipts.map(r => `${r.client}(${r.error})`).join('; ')}`);
  }
  return receipts;
}
