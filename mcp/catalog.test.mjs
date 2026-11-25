import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config, list } from './catalog.mjs';
import { installClients, renderClient } from './clients.mjs';

test('the host catalog discovers the browser MCP across win32/darwin/linux', async () => {
  const entries = await list();
  const browser = entries.find(entry => entry.name === 'browser_task');
  assert.ok(browser);
  assert.equal(browser.supported, true);
  assert.match(browser.entry, /browser_task[\\/]server\.mjs$/);
  if (process.platform !== 'win32') {
    const rendered = await config(browser, process.env);
    assert.equal(rendered.mcpServers.browser_task.command, process.execPath);
    assert.deepEqual(rendered.mcpServers.browser_task.args, [browser.entry]);
  }
});

test('registration preserves unrelated entries and refuses an unknown same-name owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-mcp-test-'));
  try {
    const file = join(root, 'mcp.json');
    const entry = join(root, 'server.mjs');
    const spec = { command: 'node', args: [entry] };
    const definitions = [{ name: 'browser_task', entry, spec }];
    const target = { client: 'pi', file, format: 'json' };
    const existing = JSON.stringify({ mcpServers: { other: { command: 'user-tool' } } });
    await writeFile(file, existing);
    const [receipt] = await installClients([target], definitions);
    assert.equal(receipt.status, 'installed');
    assert.equal(await readFile(receipt.backup, 'utf8'), existing);
    const data = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(data.mcpServers, { other: { command: 'user-tool' }, browser_task: { timeout: 130, ...spec } });
    assert.equal((await installClients([target], definitions))[0].status, 'unchanged');
    data.mcpServers.browser_task = { command: 'other-service', args: ['another.mjs'] };
    await writeFile(file, JSON.stringify(data));
    await assert.rejects(installClients([target], definitions), /已有独立配置/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('migration updates the managed stdio argv in Codex and DSH without dropping settings', () => {
  const old = join(tmpdir(), 'legacy', 'server.mjs');
  const entry = join(tmpdir(), 'new', 'server.mjs');
  const definition = { name: 'browser_task', entry, legacyEntry: old, spec: { command: 'pythonw.exe', args: [entry] } };
  const codex = '[mcp_servers.browser_task]\r\ncommand = "old"\r\nargs = ' + JSON.stringify([old])
    + '\r\ntool_timeout_sec = 130\r\n\r\n[mcp_servers.other]\r\ncommand = "old-other"\r\n';
  const updatedToml = renderClient({ client: 'codex', file: 'memory', format: 'toml' }, codex, [definition]);
  assert.ok(updatedToml.includes(JSON.stringify([entry])));
  assert.match(updatedToml, /tool_timeout_sec = 130[\s\S]*\[mcp_servers.other\][\s\S]*old-other/);
  const dsh = '# Existing profile\n- insert:\n    - id: mcp-browser-task\n      name: \'@deepseek-ai/dsh-mcp-client\'\n      config:\n'
    + '        serverName: browser_task\n        transport: stdio\n        command: "old"\n        args: ' + JSON.stringify([old]) + '\n';
  const updatedDsh = renderClient({ client: 'dsh', file: 'memory', format: 'dsh' }, dsh, [definition]);
  assert.ok(updatedDsh.startsWith('# Existing profile'));
  assert.ok(updatedDsh.includes(JSON.stringify([entry])));
  assert.equal(renderClient({ client: 'dsh', file: 'memory', format: 'dsh' }, updatedDsh, [definition]), updatedDsh);
});
