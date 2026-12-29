import { closeLaunchedBrowser } from './browser-exit.mjs';
import { applyViewport } from './mobile-device.mjs';
import { chromium } from 'playwright-core';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { compactSnapshot } from './platform.mjs';
import { takeLaneHeadersFromEnv } from './lane-headers.mjs';

const server = new McpServer({ name: 'aap-read-only-browser', version: '1.0.0' });
const urlSchema = z.url({ protocol: /^https?$/ }).max(2048).refine(value => {
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
});
const startUrl = urlSchema.parse(process.env.AAP_BROWSER_READ_START_URL);
const laneHeaders = takeLaneHeadersFromEnv();
const reviewConfig = process.env.AAP_WEB_REVIEW && JSON.parse(process.env.AAP_WEB_REVIEW);
const device = process.env.AAP_DEVICE_VIEWPORT && JSON.parse(process.env.AAP_DEVICE_VIEWPORT);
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
    ...(device && { viewport: { width: device.width, height: device.height },
      deviceScaleFactor: device.deviceScaleFactor, isMobile: device.mobile, hasTouch: !!device.mobile }),
    ...(reviewConfig?.colorScheme && { colorScheme: reviewConfig.colorScheme }),
    ...(laneHeaders && { extraHTTPHeaders: laneHeaders }),
  });
  await context.route('**/*', route => {
    const request = route.request();
    const headers = request.headers();
    const overridden = Object.keys(headers).some(name => /^(?:x-http-method-override|x-http-method|x-method-override)$/i.test(name));
    return !overridden && ['GET', 'HEAD'].includes(request.method()) ? route.continue() : route.abort();
  });
  await context.routeWebSocket('**/*', socket => socket.close());
  const page = await context.newPage();
  if (device?.mobile) {
    const cdp = await context.newCDPSession(page);
    await applyViewport({ sendCDP: (method, params) => cdp.send(method, params), evaluate: fn => page.evaluate(fn) }, device, { isolated: true });
  }
  return page;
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

/**
 * 只读截图。
 *
 * 这里曾经是 z.strictObject({})，而任务提示词（browser-task-prompt.mjs 第 17 行）
 * 明确教 Agent 用 screenshot({save:true, fullPage:true}) 截整页。
 * 参数校验会直接拒绝带参调用，Agent 于是反复重试直到 150 秒超时——
 * A08「整页 + 视口两张截图」在压测里就是这样挂掉的，且 modelRequests 为 null
 * （一次模型请求都没发出，全耗在校验失败后的重试上）。
 *
 * 现在按提示词承诺的签名接收参数，并且始终返回 JPEG（quality 55）而不是 PNG：
 * 截图会随工具结果进入模型请求，2.5MB 的 PNG 会显著拖慢每一轮。
 */
server.registerTool('screenshot', {
  description: 'Capture read-only visual evidence. Supports fullPage and clip, always returns a compressed JPEG.',
  inputSchema: z.strictObject({
    save: z.boolean().optional(),
    fullPage: z.boolean().optional(),
    clipSelector: z.string().trim().min(1).max(300).optional(),
    clip: z.object({
      x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive(),
    }).optional(),
  }),
}, handle(async (page, args = {}) => {
  const options = { type: 'jpeg', quality: 55, timeout: 15_000 };
  if (args.fullPage === true) options.fullPage = true;
  if (args.clip) options.clip = args.clip;
  if (args.clipSelector) {
    // 元素截图：先量出它的位置再按区域截，避免依赖 Playwright 的 locator 接口。
    const box = await page.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(args.clipSelector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.max(0, r.left), y: Math.max(0, r.top), width: r.width, height: r.height };
    })()`).catch(() => null);
    if (box && box.width > 0 && box.height > 0) options.clip = box;
  }
  const bytes = await page.screenshot(options);
  return { content: [{ type: 'image', mimeType: 'image/jpeg', data: bytes.toString('base64') }] };
}));

function closeBrowser() {
  return browserClosing ??= (async () => {
    const browser = await launch;
    if (!browser) return { status: 'not-opened' };
    return closeLaunchedBrowser({ browser });
  })();
}

if (reviewConfig) {
  const { isolatedReview, reviewSchema } = await import('./review-service.mjs');
  server.registerTool('aap_web_review', { inputSchema: reviewSchema },
    handle(async (page, request) => text(await isolatedReview(page, request, reviewConfig))));
}
server.registerTool('aap_close_browser', { inputSchema: {} }, async () => {
  const receipt = await closeBrowser();
  return { ...text('Browser closed.'), structuredContent: receipt };
});

function shutdown() {
  return closing ??= closeBrowser().catch(() => {}).then(() => server.close().catch(() => {}));
}
process.stdin.once('end', () => void shutdown());
process.stdin.once('close', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
await server.connect(new StdioServerTransport());
