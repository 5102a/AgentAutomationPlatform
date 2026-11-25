import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { assertAllowedPage } from './session-routing.mjs';
import { resolveSubprocessCommand } from './platform.mjs';
import { RefActionSchema } from './stagehand/facade/contract.js';
import { showBrowserAction } from './stagehand/facade/action-visual.js';

const root = path.dirname(fileURLToPath(import.meta.url));
export async function createPairedBrowser(config) {
  const token = (await readFile(config.tokenFile, 'utf8')).trim();
  if (!/^[a-zA-Z0-9_-]{20,160}$/.test(token)) throw new Error('Browser extension pairing token is missing or invalid.');
  const server = new McpServer({ name: 'paired-browser', version: '1.0.0' });
  const client = new Client({ name: 'browser_task', version: '1.0.0' });
  const bridge = path.join(root, '..', 'stdio.pyw');
  let connection;
  let ready;
  const ownedPagesKey = '__browser_task_owned_' + randomUUID();
  let ownedTab = false;
  let stopping = false;
  let cleanup;
  let tail = Promise.resolve();
  const tokenSafe = text => text.replaceAll(token, '[redacted]').replace(/chrome-extension:\/\/[^\s)`"]*\/connect\.html[^\s)`"]*/g, '[pairing page]');
  const text = message => ({ content: [{ type: 'text', text: message }] });

  async function invoke(name, parameters = {}, timeout = 45000) {
    const launch = resolveSubprocessCommand(
      process.execPath,
      [
        path.join(root, 'playwright-win.cjs'),
        '--browser', 'chrome', '--executable-path', config.chromeExecutable, '--extension', '--profile-dir-name', config.profileDirectoryName,
        ...(config.background ? ['--background'] : []),
      ],
      { pythonw: config.pythonw, bridge },
    );
    connection ??= client.connect(new StdioClientTransport({
      command: launch.command,
      cwd: config.workDir,
      args: launch.args,
      env: { ...process.env, PLAYWRIGHT_MCP_EXTENSION_TOKEN: token, DEBUG: '', PWDEBUG: '0' },
    }));
    await connection;
    const result = await client.callTool({ name, arguments: parameters }, undefined, { timeout });
    if (result.isError) {
      const message = result.content?.find(item => item.type === 'text')?.text ?? 'Browser extension request failed';
      throw new Error(tokenSafe(message).slice(0, 450));
    }
    return result;
  }

  const runFixed = (code, timeout) => invoke('browser_run_code_unsafe', { code }, timeout);
  const checkPage = `if (!${JSON.stringify(config.origins)}.includes(new URL(page.url()).origin)) {
    throw new Error('The task tab navigated outside its registered origin.');
  }`;
  async function start() {
    assertAllowedPage(config.startUrl, config.origins);
    await runFixed(`async (page) => {
      const url = page.url();
      if (url !== 'about:blank' && !url.startsWith('chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/connect.html')) {
        throw new Error('The paired browser did not allocate a new task tab.');
      }
      const owned = new Set();
      const register = tab => {
        owned.add(tab);
        tab.on('popup', register);
      };
      register(page);
      page.context()[${JSON.stringify(ownedPagesKey)}] = owned;
      return true;
    }`);
    ownedTab = true;
    await runFixed(`async (page) => {
      await page.goto(${JSON.stringify(config.startUrl)});
      ${checkPage}
    }`);
  }

  function handle(operation) {
    return input => {
      const response = tail.then(async () => {
        try {
          if (stopping) throw new Error('Browser session closed');
          await (ready ??= start());
          return await operation(input);
        } catch (error) {
          return { ...text(tokenSafe(String(error?.message || error))), isError: true };
        }
      });
      tail = response.catch(() => {});
      return response;
    };
  }

  async function scopedTool(name) {
    await runFixed(`async (page) => { ${checkPage} }`);
    const result = await invoke(name);
    await runFixed(`async (page) => { ${checkPage} }`);
    return { content: result.content.map(item => item.type === 'text' ? { ...item, text: tokenSafe(item.text) } : item) };
  }

  server.registerTool('snapshot', {
    description: 'Read the authorized page and return Playwright snapshot references such as e12.',
    inputSchema: {},
  }, handle(() => scopedTool('browser_snapshot')));

  server.registerTool('screenshot', {
    description: 'Capture the current authorized task tab.',
    inputSchema: {},
  }, handle(() => scopedTool('browser_take_screenshot')));

  server.registerTool('run', {
    description: 'Navigate the task tab to a URL on the registered site, or perform one action on a ref from the latest snapshot. Provide either url or actions. Snapshot again after navigation.',
    inputSchema: { url: z.url({ protocol: /^https?$/ }).optional(), actions: z.array(RefActionSchema).length(1).optional() },
  }, handle(async ({ url, actions }) => {
    if (Boolean(url) === Boolean(actions)) throw new Error('Provide either url or one action.');
    if (url) {
      if (new URL(url).username || new URL(url).password) throw new Error('URL credentials are not accepted.');
      assertAllowedPage(url, config.origins);
      await runFixed(`async (page) => { await page.goto(${JSON.stringify(url)}); ${checkPage} }`);
      return text('Navigation completed. Take a new snapshot.');
    }
    const action = actions[0];
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(action.id)) throw new Error('Invalid snapshot reference.');
    const actionSource = {
      click: config.background ? 'await target.evaluate(element => element.click());' : 'await target.click();',
      hover: config.background ? 'await target.hover({ force: true });' : 'await target.hover();',
      fill: 'await target.fill(action.value);',
      type: 'await target.pressSequentially(action.text, { delay: action.delay });',
      press: 'await target.press(action.key);',
      select: 'await target.selectOption(action.values);',
    }[action.op];
    await runFixed(`async (page) => {
      ${checkPage}
      const action = ${JSON.stringify(action)};
      const target = page.locator('aria-ref=' + action.id);
      ${config.background ? `
        await target.evaluate(element => element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }));
        if (action.op === 'click' || action.op === 'hover') {
          const hit = await target.evaluate(element => {
            const rect = element.getBoundingClientRect();
            const center = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            return rect.width > 0 && rect.height > 0 && (center === element || element.contains(center)) && !element.matches(':disabled');
          });
          if (!hit) throw new Error('The background target is not visible or is covered by another element.');
        }
      ` : 'await target.scrollIntoViewIfNeeded({ timeout: 5000 });'}
      const bounds = await target.boundingBox();
      if (bounds) {
        await (${showBrowserAction.toString()})(page, { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 });
        await new Promise(resolve => setTimeout(resolve, 270));
      }
      ${actionSource}
      ${checkPage}
    }`);
    return text('Action completed. Use snapshot to verify the result.');
  }));

  function finish() {
    return cleanup ??= (async () => {
      stopping = true;
      try {
        if (!ownedTab && ready) await ready.catch(() => {});
        if (!ownedTab) return { status: 'not-opened' };
        if (config.keepOpen) return { status: 'kept' };
        await runFixed(`async (page) => {
          const owned = page.context()[${JSON.stringify(ownedPagesKey)}];
          if (!owned) throw new Error('Task tab ownership could not be verified.');
          for (const tab of Array.from(owned).reverse()) {
            if (!tab.isClosed()) await tab.close({ runBeforeUnload: false });
          }
          if (Array.from(owned).some(tab => !tab.isClosed())) throw new Error('A task tab is still open.');
        }`, 10000);
        return { status: 'closed' };
      } catch {
        return { status: 'unverified' };
      } finally {
        await client.close().catch(() => {});
      }
    })();
  }

  return { server, finish };
}

if (process.env.BROWSER_TASK_EXISTING) {
  const paired = await createPairedBrowser(JSON.parse(process.env.BROWSER_TASK_EXISTING));
  const stop = async () => {
    await paired.finish();
    await paired.server.close().catch(() => {});
  };
  process.stdin.once('end', () => void stop());
  process.once('SIGTERM', () => void stop());
  await paired.server.connect(new StdioServerTransport());
}
