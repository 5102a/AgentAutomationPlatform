import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config, list } from './catalog.mjs';
import { installClients, renderClient } from './clients.mjs';

test('the host catalog discovers the browser MCP across win32/darwin/linux', async () => {
  const entries = await list();
  const browser = entries.find(entry => entry.name === 'aap_browser_use');
  assert.ok(browser);
  assert.match(browser.version, /^\d+\.\d+\.\d+/);
  assert.equal(browser.supported, true);
  assert.equal(browser.legacyName, 'browser_task');
  assert.equal(entries.some(entry => entry.name === 'browser_task'), false);
  assert.match(browser.entry, /browser_task[\\/]aap-browser\.mjs$/);
  if (process.platform !== 'win32') {
    const rendered = await config(browser, process.env);
    assert.equal(rendered.mcpServers.aap_browser_use.command, process.execPath);
    assert.equal(rendered.mcpServers.aap_browser_use.args.length, 3);
    assert.match(rendered.mcpServers.aap_browser_use.args[0], /supervisor\.mjs$/);
    assert.equal(rendered.mcpServers.aap_browser_use.args[1], 'aap_browser_use');
    assert.equal(rendered.mcpServers.aap_browser_use.args[2], browser.entry);
    const direct = await config(browser, { ...process.env, AAP_MCP_DIRECT: '1' });
    assert.deepEqual(direct.mcpServers.aap_browser_use.args, [browser.entry]);
  }
  const computer = entries.find(entry => entry.name === 'aap_computer_use');
  assert.ok(computer);
  assert.match(computer.version, /^\d+\.\d+\.\d+/);
  assert.equal(computer.supported, true);
  assert.match(computer.entry, /computer_use[\\/]aap-computer\.mjs$/);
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
  const definition = { name: 'aap_browser_use', entry, legacyName: 'browser_task', legacyEntries: [old], spec: { command: 'pythonw.exe', args: [entry] } };
  const json = JSON.stringify({ mcpServers: { browser_task: { command: 'old', args: [old], timeout: 87 }, other: { command: 'other' } } });
  const updatedJson = JSON.parse(renderClient({ client: 'pi', file: 'memory', format: 'json' }, json, [definition]));
  assert.deepEqual(updatedJson.mcpServers, { other: { command: 'other' }, aap_browser_use: { timeout: 87, ...definition.spec } });
  const codex = '[mcp_servers.browser_task]\r\ncommand = "old"\r\nargs = ' + JSON.stringify([old])
    + '\r\ntool_timeout_sec = 130\r\n\r\n[mcp_servers.browser_task.env]\r\nEXAMPLE = "local"\r\n\r\n[mcp_servers.other]\r\ncommand = "old-other"\r\n';
  const updatedToml = renderClient({ client: 'codex', file: 'memory', format: 'toml' }, codex, [definition]);
  assert.ok(updatedToml.includes(JSON.stringify([entry])));
  assert.match(updatedToml, /\[mcp_servers\.aap_browser_use\]/);
  assert.doesNotMatch(updatedToml, /\[mcp_servers\.browser_task[.\]]/);
  assert.match(updatedToml, /\[mcp_servers\.aap_browser_use\.env\]/);
  assert.match(updatedToml, /tool_timeout_sec = 130[\s\S]*\[mcp_servers.other\][\s\S]*old-other/);
  const dsh = '# Existing profile\n- insert:\n    - id: mcp-browser-task\n      name: \'@deepseek-ai/dsh-mcp-client\'\n      config:\n'
    + '        serverName: browser_task\n        transport: stdio\n        command: "old"\n        args: ' + JSON.stringify([old]) + '\n';
  const updatedDsh = renderClient({ client: 'dsh', file: 'memory', format: 'dsh' }, dsh, [definition]);
  assert.ok(updatedDsh.startsWith('# Existing profile'));
  assert.ok(updatedDsh.includes(JSON.stringify([entry])));
  assert.match(updatedDsh, /id: mcp-aap-browser-use[\s\S]*serverName: aap_browser_use/);
  assert.doesNotMatch(updatedDsh, /id: mcp-browser-task/);
  assert.equal(renderClient({ client: 'dsh', file: 'memory', format: 'dsh' }, updatedDsh, [definition]), updatedDsh);
});
