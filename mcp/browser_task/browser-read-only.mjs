import { createRequire } from 'node:module';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { compactSnapshot } from './platform.mjs';
import { takeLaneHeadersFromEnv } from './lane-headers.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/mcp/package.json'))('playwright-core');
const server = new McpServer({ name: 'aap-read-only-browser', version: '1.0.0' });
const urlSchema = z.url({ protocol: /^https?$/ }).max(2048).refine(value => {
  const url = new URL(value);
  return !url.username && !url.password;
});
const startUrl = urlSchema.parse(process.env.AAP_BROWSER_READ_START_URL);
const laneHeaders = takeLaneHeadersFromEnv();
const destinations = new Set([startUrl]);
let launch;
let resources;
let browserClosing;
let closing;
let queue = Promise.resolve();

function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] };
}

async function start() {
  const browser = await (launch ??= chromium.launch({
    executablePath: process.env.BENCH_CHROME, headless: true,
  }));
  const context = await browser.newContext({
    serviceWorkers: 'block', acceptDownloads: false,
    ...(laneHeaders && { extraHTTPHeaders: laneHeaders }),
  });
  await context.route('**/*', route => {
    const request = route.request();
    const headers = request.headers();
    const overridden = Object.keys(headers).some(name => /^(?:x-http-method-override|x-http-method|x-method-override)$/i.test(name));
    return !overridden && ['GET', 'HEAD'].includes(request.method()) ? route.continue() : route.abort();
  });
  await context.routeWebSocket('**/*', socket => socket.close());
  return context.newPage();
}

const handle = action => input => {
  const result = queue.then(async () => {
    try {
      if (browserClosing) throw new Error('Read-only browser session is closing.');
      return await action(await (resources ??= start()), input);
    } catch (error) {
      return { ...text(String(error.message || error)), isError: true };
    }
  });
  queue = result.catch(() => {});
  return result;
};

async function observe(page) {
  const url = urlSchema.parse(page.url());
  const tree = await page.ariaSnapshot({ timeout: 8000 });
  const links = await page.locator('a[href]:visible').evaluateAll(anchors => anchors.slice(0, 150).map(anchor => ({
    label: (anchor.getAttribute('aria-label') || anchor.textContent || '').trim().slice(0, 120),
    url: anchor.href,
  })));
  const seen = new Map();
  for (const link of links) {
    if (!link.label || !urlSchema.safeParse(link.url).success || seen.has(link.url)) continue;
    seen.set(link.url, link.label);
  }
  let boundedLinks = '';
  for (const [href, label] of seen) {
    const line = '\n- ' + JSON.stringify({ label, url: href });
    if (boundedLinks.length + line.length > 6500) break;
    boundedLinks += line;
    if (destinations.size < 500) destinations.add(href);
  }
  return {
    url,
    snapshot: compactSnapshot(tree, { maxChars: 14_000 }) + (boundedLinks ? '\nObserved links:' + boundedLinks : ''),
  };
}

server.registerTool('run', {
  description: 'Open a URL from an observed page link and return the new page and snapshot. This is a read-only navigation tool.',
  inputSchema: z.strictObject({ url: urlSchema }),
}, handle(async (page, { url }) => {
  if (!destinations.has(url)) throw new Error('Use an observed URL from the read-only browser.');
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
  return text({ ...await observe(page), ...(response && {
    httpStatus: response.status(),
    retryAfter: Boolean(response.headers()['retry-after']),
  }) });
}));

server.registerTool('snapshot', {
  description: 'Read the current page and its observed links.',
  inputSchema: z.strictObject({}),
}, handle(async page => text(await observe(page))));

server.registerTool('screenshot', {
  description: 'Capture the current viewport as read-only visual evidence.',
  inputSchema: z.strictObject({}),
}, handle(async page => {
  const bytes = await page.screenshot({ type: 'jpeg', quality: 55, timeout: 8000 });
  return { content: [{ type: 'image', mimeType: 'image/jpeg', data: bytes.toString('base64') }] };
}));

function closeBrowser() {
  return browserClosing ??= (async () => {
    await (await launch?.catch(() => undefined))?.close();
  })();
}

server.registerTool('aap_close_browser', { inputSchema: {} }, async () => {
  await closeBrowser();
  return text('Browser closed.');
});

function shutdown() {
  return closing ??= closeBrowser().catch(() => {}).then(() => server.close().catch(() => {}));
}
process.stdin.once('end', () => void shutdown());
process.stdin.once('close', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
await server.connect(new StdioServerTransport());
