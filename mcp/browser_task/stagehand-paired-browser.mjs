import { setTimeout } from 'node:timers/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { assertAllowedPage } from './session-routing.mjs';
import { connectStagehandProfile, profileBinding } from './stagehand-profile.mjs';
import { connectStagehandNative } from './stagehand-native-client.mjs';
import { showBrowserAction } from './stagehand/facade/action-visual.js';
import { RefActionSchema } from './stagehand/facade/contract.js';

export function createStagehandPairedBrowser(config, signal) {
  const server = new McpServer({ name: 'paired-stagehand', version: '1.0.0' });
  const text = message => ({ content: [{ type: 'text', text: message }] });
  let connection;
  let latest;
  let tail = Promise.resolve();
  let closing = false;
  let cleanup;
  function handle(operation) {
    return input => {
      const response = tail.then(async () => {
        try {
          if (closing) throw new Error('Browser session closed.');
          signal.throwIfAborted();
          const { page } = await (connection ??= (async () => {
            const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]) };
            const session = config.transport === 'stagehand-native'
              ? await connectStagehandNative(config, options)
              : await connectStagehandProfile(config, (await profileBinding(config)).token, options);
            try {
              assertAllowedPage(config.startUrl, config.origins);
              await session.page.goto(config.startUrl, { waitUntil: 'domcontentloaded', timeoutMs: 20_000 });
              return session;
            } catch (error) {
              await session.finish();
              throw error;
            }
          })());
          assertAllowedPage(page.url(), config.origins);
          const result = await operation(page, input);
          assertAllowedPage(page.url(), config.origins);
          return result;
        } catch (error) {
          return { ...text(String(error.message || error)), isError: true };
        }
      });
      tail = response.catch(() => {});
      return response;
    };
  }

  server.registerTool('snapshot', {
    description: 'Read the authorized page. Use bracketed Stagehand element IDs from the latest snapshot.',
    inputSchema: {},
  }, handle(async page => {
    const snapshot = await page.snapshot({ includeIframes: false });
    latest = { url: page.url(), ids: snapshot.xpathMap };
    return text(snapshot.formattedTree);
  }));
  server.registerTool('screenshot', {
    description: 'Capture the current authorized task tab.',
    inputSchema: {},
  }, handle(async page => {
    const image = await page.screenshot({ type: 'jpeg', quality: 45 });
    return { content: [{ type: 'image', mimeType: 'image/jpeg', data: image.toString('base64') }] };
  }));
  server.registerTool('run', {
    description: 'Navigate the task tab to a URL on the registered site, or perform one action by bracketed ID from the latest snapshot.',
    inputSchema: { url: z.url({ protocol: /^https?$/ }).optional(), actions: z.array(RefActionSchema).length(1).optional() },
  }, handle(async (page, { url, actions }) => {
    if (Boolean(url) === Boolean(actions)) throw new Error('Provide either url or one action.');
    if (url) {
      if (new URL(url).username || new URL(url).password) throw new Error('URL credentials are not accepted.');
      assertAllowedPage(url, config.origins);
      latest = undefined;
      await page.goto(url, { waitUntil: 'domcontentloaded', timeoutMs: 20_000 });
      return text('Navigation completed. Take a new snapshot.');
    }
    const action = actions[0];
    const xpath = latest?.url === page.url() && Object.hasOwn(latest.ids, action.id) ? latest.ids[action.id] : undefined;
    if (!xpath) throw new Error('Snapshot ID is missing or stale. Take a new snapshot.');
    latest = undefined;
    const target = page.deepLocator('xpath=' + xpath);
    if (!(await target.isVisible())) throw new Error('The target is no longer visible.');
    await showBrowserAction(page, target);
    if (!config.background) await setTimeout(270, undefined, { signal });
    switch (action.op) {
      case 'click': {
        if (!config.background) {
          await target.click();
          break;
        }
        const clicked = await page.evaluate(selector => {
          const element = document.evaluate(selector, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
          if (!(element instanceof HTMLElement) || element.matches(':disabled')) return false;
          element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          const rect = element.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          if (!hit || !element.contains(hit)) return false;
          element.click();
          return true;
        }, xpath);
        if (!clicked) throw new Error('The background target is covered or cannot be clicked.');
        break;
      }
      case 'hover': await target.hover(); break;
      case 'fill': await target.fill(action.value); break;
      case 'type': await target.type(action.text, { delay: action.delay }); break;
      case 'select': await target.selectOption(action.values); break;
      case 'press': {
        const focused = await page.evaluate(selector => {
          const element = document.evaluate(selector, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
          element?.focus?.({ preventScroll: true });
          return Boolean(element && (element === document.activeElement || element.contains(document.activeElement)));
        }, xpath);
        if (!focused) throw new Error('The target could not receive focus.');
        await page.keyPress(action.key);
        break;
      }
    }
    return text('Action completed. Use snapshot to verify the result.');
  }));

  function finish() {
    closing = true;
    return cleanup ??= (async () => {
      const session = await connection?.catch(() => undefined);
      return session ? session.finish(config.keepOpen) : { status: 'not-opened' };
    })();
  }
  return { server, finish };
}
