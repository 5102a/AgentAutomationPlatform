import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config, list } from './catalog.mjs';
import { installClients, renderClient } from './clients.mjs';

test('the host catalog discovers canonical MCP entries across win32/darwin/linux', async () => {
  const entries = await list();
  const browser = entries.find(entry => entry.name === 'aap_browser_use');
  assert.ok(browser);
  assert.match(browser.version, /^\d+\.\d+\.\d+/);
  assert.equal(browser.supported, true);
  assert.equal(browser.defaultInstall, false);
  assert.equal('legacyName' in browser, false);
  assert.equal(entries.some(entry => entry.name === 'browser_task'), false);
  assert.match(browser.entry, /browser_task[\\/]aap-browser\.mjs$/);
  if (process.platform !== 'win32') {
    const rendered = await config(browser, process.env);
    assert.equal(rendered.mcpServers.aap_browser_use.command, process.execPath);
    assert.equal(rendered.mcpServers.aap_browser_use.args.length, 3);
    assert.match(rendered.mcpServers.aap_browser_use.args[0], /supervisor\.mjs$/);
    assert.equal(rendered.mcpServers.aap_browser_use.args[1], 'aap_browser_use');
    assert.equal(rendered.mcpServers.aap_browser_use.args[2], browser.entry);
  }
  const computer = entries.find(entry => entry.name === 'aap_computer_use');
  assert.ok(computer);
  assert.match(computer.version, /^\d+\.\d+\.\d+/);
  assert.equal(computer.supported, process.platform === 'win32' || process.platform === 'darwin');
  assert.match(computer.entry, /computer_use[\\/]aap-computer\.mjs$/);
  const hub = entries.find(entry => entry.name === 'aap');
  assert.ok(hub);
  assert.equal(hub.supported, true);
  assert.equal(hub.defaultInstall, true);
  assert.match(hub.entry, /mcp[\\/]hub\.mjs$/);
});

test('registration preserves unrelated entries, writes atomic .last-good backup, and refuses unknown same-name owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-mcp-test-'));
  try {
    const file = join(root, 'mcp.json');
    const entry = join(root, 'mcp', 'browser_task', 'aap-browser.mjs');
    const spec = { command: 'node', args: [entry] };
    const definitions = [{ name: 'aap_browser_use', entry, spec }];
    const target = { client: 'pi', file, format: 'json' };
    const existing = JSON.stringify({ mcpServers: { other: { command: 'user-tool' } } });
    await writeFile(file, existing);
    const [receipt] = await installClients([target], definitions);
    assert.equal(receipt.status, 'installed');
    assert.equal(receipt.backup, `${file}.last-good`);
    assert.equal(await readFile(receipt.backup, 'utf8'), existing);
    const data = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(data.mcpServers, { other: { command: 'user-tool' }, aap_browser_use: { timeout: 130, ...spec } });
    assert.equal((await installClients([target], definitions))[0].status, 'unchanged');
    data.mcpServers.aap_browser_use = { command: 'other-service', args: ['another.mjs'] };
    await writeFile(file, JSON.stringify(data));
    await assert.rejects(installClients([target], definitions), /已有独立配置/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('updates managed canonical stdio argv in JSON, Codex TOML, and DSH without dropping settings', () => {
  const prev = join(tmpdir(), 'snap-1', 'mcp', 'browser_task', 'aap-browser.mjs');
  const next = join(tmpdir(), 'snap-2', 'mcp', 'browser_task', 'aap-browser.mjs');
  const definition = { name: 'aap_browser_use', entry: next, spec: { command: 'pythonw.exe', args: [next] } };
  const json = JSON.stringify({ mcpServers: { aap_browser_use: { command: 'old', args: [prev], timeout: 87 }, other: { command: 'other' } } });
  const updatedJson = JSON.parse(renderClient({ client: 'pi', file: 'memory', format: 'json' }, json, [definition]));
  assert.deepEqual(updatedJson.mcpServers, { other: { command: 'other' }, aap_browser_use: { timeout: 87, ...definition.spec } });
  const codex = '[mcp_servers.aap_browser_use]\r\ncommand = "old"\r\nargs = ' + JSON.stringify([prev])
    + '\r\ntool_timeout_sec = 130\r\n\r\n[mcp_servers.aap_browser_use.env]\r\nEXAMPLE = "local"\r\n\r\n[mcp_servers.other]\r\ncommand = "old-other"\r\n';
  const updatedToml = renderClient({ client: 'codex', file: 'memory', format: 'toml' }, codex, [definition]);
  assert.ok(updatedToml.includes(JSON.stringify([next])));
  assert.match(updatedToml, /\[mcp_servers\.aap_browser_use\]/);
  assert.match(updatedToml, /\[mcp_servers\.aap_browser_use\.env\]/);
  assert.match(updatedToml, /tool_timeout_sec = 130[\s\S]*\[mcp_servers.other\][\s\S]*old-other/);
  const dsh = '# Existing profile\n- insert:\n    - id: mcp-aap-browser-use\n      name: \'@deepseek-ai/dsh-mcp-client\'\n      config:\n'
    + '        serverName: aap_browser_use\n        transport: stdio\n        command: "old"\n        args: ' + JSON.stringify([prev]) + '\n';
  const updatedDsh = renderClient({ client: 'dsh', file: 'memory', format: 'dsh' }, dsh, [definition]);
  assert.ok(updatedDsh.startsWith('# Existing profile'));
  assert.ok(updatedDsh.includes(JSON.stringify([next])));
  assert.match(updatedDsh, /id: mcp-aap-browser-use[\s\S]*serverName: aap_browser_use/);
  assert.equal(renderClient({ client: 'dsh', file: 'memory', format: 'dsh' }, updatedDsh, [definition]), updatedDsh);
});

test('installing unified aap hub prunes legacy managed split MCP entries across JSON, TOML, and DSH', () => {
  const browserEntry = join(tmpdir(), 'snap-1', 'mcp', 'browser_task', 'aap-browser.mjs');
  const computerEntry = join(tmpdir(), 'snap-1', 'mcp', 'computer_use', 'aap-computer.mjs');
  const hubEntry = join(tmpdir(), 'snap-2', 'mcp', 'hub.mjs');
  const hubDef = { name: 'aap', entry: hubEntry, spec: { command: 'pythonw.exe', args: [hubEntry] } };

  const jsonBefore = JSON.stringify({
    mcpServers: {
      other: { command: 'other' },
      aap_browser_use: { command: 'pythonw.exe', args: ['supervisor.mjs', 'aap_browser_use', browserEntry] },
      aap_computer_use: { command: 'pythonw.exe', args: ['supervisor.mjs', 'aap_computer_use', computerEntry] },
    },
  });
  const jsonAfter = JSON.parse(renderClient({ client: 'pi', file: 'memory', format: 'json' }, jsonBefore, [hubDef]));
  assert.deepEqual(Object.keys(jsonAfter.mcpServers).sort(), ['aap', 'other']);

  const tomlBefore = '[mcp_servers.other]\ncommand = "other"\n\n'
    + `[mcp_servers.aap_browser_use]\ncommand = "pythonw.exe"\nargs = ${JSON.stringify(['supervisor.mjs', 'aap_browser_use', browserEntry])}\n\n`
    + '[mcp_servers.aap_browser_use.env]\nFOO = "1"\n\n'
    + `[mcp_servers.aap_computer_use]\ncommand = "pythonw.exe"\nargs = ${JSON.stringify(['supervisor.mjs', 'aap_computer_use', computerEntry])}\n`;
  const tomlAfter = renderClient({ client: 'codex', file: 'memory', format: 'toml' }, tomlBefore, [hubDef]);
  assert.match(tomlAfter, /\[mcp_servers\.other\]/);
  assert.match(tomlAfter, /\[mcp_servers\.aap\]/);
  assert.doesNotMatch(tomlAfter, /\[mcp_servers\.aap_browser_use/);
  assert.doesNotMatch(tomlAfter, /\[mcp_servers\.aap_computer_use/);

  // 非 AAP 托管的同名配置必须保留，绝不误删
  const unmanagedJson = JSON.stringify({
    mcpServers: {
      aap_browser_use: { command: 'custom-bin', args: ['third-party.mjs'] },
    },
  });
  const unmanagedAfter = JSON.parse(renderClient({ client: 'pi', file: 'memory', format: 'json' }, unmanagedJson, [hubDef]));
  assert.deepEqual(Object.keys(unmanagedAfter.mcpServers).sort(), ['aap', 'aap_browser_use']);
});
