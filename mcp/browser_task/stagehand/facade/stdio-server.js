#!/usr/bin/env node
import { closeLaunchedBrowser } from '../../browser-exit.mjs';
import { z } from "zod/v4";
import { compactSnapshot } from "../../platform.mjs";
import { takeLaneHeadersFromEnv } from "../../lane-headers.mjs";
import { createIsolatedLaneRelay } from "../../stagehand-isolated-lane.mjs";
import { localBrowser, Stagehand } from "@browserbasehq/stagehand";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { closeCodeModeStdio } from "../codemode/stdio-lifecycle.js";
import { sanitizeErrorMessage } from "../harness/redact.js";
import { stagehandFacadeConfigFromEnv } from "./config.js";
import {
  ActionsRunInputSchema,
  FACADE_TOOLS,
  SCREENSHOT_CAPTURED_MESSAGE,
  ScreenshotInputSchema,
  SESSION_LOST_TELEMETRY_PREFIX,
  SnapshotInputSchema,
} from "./contract.js";
import { StagehandFacadeTools } from "./tools.js";
import { attachDispatchReceiptToResult } from "../../dispatch-state.mjs";
import { transportSafeText } from "./output.js";

const server = new McpServer({ name: "stagehand-facade", version: "4.0.0" }, { capabilities: { tools: {} } });
const laneHeaders = takeLaneHeadersFromEnv();
const navigationInput = z.strictObject({
  url: z.url({ protocol: /^https?$/ }).max(2048).refine(value => {
    const url = new URL(value);
    return !url.username && !url.password;
  }),
});
const historyInput = z.strictObject({
  history: z.enum(["back", "forward", "reload"]),
});

let resourcesPromise;
let browserClosing;
let closing = false;

server.server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [...FACADE_TOOLS],
}));

server.server.setRequestHandler(CallToolRequestSchema, async request => {
  try {
    const args = request.params.arguments ?? {};
    switch (request.params.name) {
      case "aap_web_review": {
        if (!process.env.AAP_WEB_REVIEW) throw Error('Review not enabled for this task');
        const { isolatedReview } = await import('../../review-service.mjs');
        const { tools, deviceTab } = await ensureResources();
        const page = await tools.activePage();
        if (deviceTab && deviceTab.id !== page.pageId) throw Error('Device tab changed before capture');
        // Stagehand RPC requires plain JSON, including nested optional fields.
        const reviewPage = {
          evaluate: deviceTab ? (fn, input) => deviceTab.page.evaluate(fn, input)
            : (fn, input) => input === undefined ? page.evaluate(fn) : page.evaluate(fn, JSON.parse(JSON.stringify(input))),
          // The RPC screenshot follows CSS pixels on some mobile surfaces.
          // Read the raw frame on the same session that owns the metrics.
          screenshot: deviceTab ? async () => Buffer.from((await deviceTab.cdp.send('Page.captureScreenshot', {
            format: 'png', optimizeForSpeed: true,
          })).data, 'base64') : options => page.screenshot(options),
        };
        return textResult(JSON.stringify(await isolatedReview(reviewPage, args, JSON.parse(process.env.AAP_WEB_REVIEW))));
      }
      case "aap_close_browser":
        return { ...textResult('Browser closed.'), structuredContent: await closeTaskBrowser() };
      case "run": {
        if (Object.hasOwn(args, "url")) {
          const { url } = navigationInput.parse(args);
          return textResult(stringifyResult(await (await ensureResources()).tools.navigate(url)));
        }
        if (Object.hasOwn(args, "history")) {
          const { history } = historyInput.parse(args);
          return textResult(stringifyResult(await (await ensureResources()).tools.history(history)));
        }
        const input = ActionsRunInputSchema.parse(args);
        const result = await (await ensureResources()).tools.runActions(input.actions);
        return textResult(stringifyResult(result));
      }
      case "snapshot": {
        const input = SnapshotInputSchema.parse(args);
        const result = await (await ensureResources()).tools.snapshot(input);
        return textResult(compactSnapshot(result));
      }
      case "screenshot": {
        const input = ScreenshotInputSchema.parse(args);
        const { tools, deviceTab } = await ensureResources();
        const image = deviceTab ? await captureDevice(tools, deviceTab, input) : await tools.screenshot(input);
        return {
          content: [
            { type: "text", text: SCREENSHOT_CAPTURED_MESSAGE },
            { type: "image", data: image.data, mimeType: image.mimeType },
          ],
        };
      }
      default:
        throw new Error(`Unknown tool: ${request.params.name}`);
    }
  } catch (error) {
    return errorResult(error);
  }
});

// A full-page RPC screenshot resizes the layout and clears the viewport
// override. Capture the document bounds directly without changing device mode.
async function captureDevice(tools, deviceTab, { type = 'png', quality, fullPage }) {
  if ((await tools.activePage()).pageId !== deviceTab.id) throw Error('Device tab changed before screenshot');
  const cdp = deviceTab.cdp;
  const params = { format: type, ...(type === 'jpeg' && quality != null && { quality: Math.round(quality) }) };
  if (fullPage) {
    const { cssContentSize: size } = await cdp.send('Page.getLayoutMetrics');
    const width = Math.ceil(size.width), height = Math.ceil(size.height);
    const dpr = await deviceTab.page.evaluate(() => devicePixelRatio);
    if (!(width > 0 && height > 0 && width * height * dpr * dpr <= 64_000_000)) {
      throw Error('Full mobile screenshot exceeds the image budget. Capture the viewport instead.');
    }
    params.clip = { x: 0, y: 0, width, height, scale: 1 };
    params.captureBeyondViewport = true;
  }
  const { data } = await cdp.send('Page.captureScreenshot', params);
  return { data, mimeType: type === 'jpeg' ? 'image/jpeg' : 'image/png' };
}

function closeTaskBrowser() {
  return browserClosing ??= (async () => {
    const resources = await resourcesPromise;
    try {
      return resources ? await closeLaunchedBrowser(resources) : { status: 'not-opened' };
    } finally {
      resources?.laneRelay?.close();
    }
  })();
}

async function ensureResources() {
  if (browserClosing) throw new Error("Browser session is closing.");
  resourcesPromise ??= createResources().catch(error => {
    resourcesPromise = undefined;
    throw error;
  });
  return await resourcesPromise;
}

async function createResources() {
  const config = stagehandFacadeConfigFromEnv();
  const launchedAt = Date.now();
  let browser = await localBrowser.launch({ ...config.browser.launchOptions, headless: true });
  let laneRelay;
  try {
    if (laneHeaders) {
      const cdpUrl = browser.cdpUrl;
      laneRelay = await createIsolatedLaneRelay(cdpUrl, laneHeaders);
      await browser.disconnect();
      browser = await localBrowser.connect({ cdpUrl, extensionCdpUrl: laneRelay.url });
    }
    const stagehand = await Stagehand.create({ browser, ...config.stagehand });
    if (laneHeaders) {
      try {
        await browser.context.setExtraHTTPHeaders(laneHeaders);
      } catch {
        throw new Error("Could not configure lane headers for the isolated browser.");
      }
    }
    const tools = new StagehandFacadeTools(stagehand, {
      showActions: true,
      compactSnapshot,
      onSessionLost: loss => process.stderr.write(`${SESSION_LOST_TELEMETRY_PREFIX}${JSON.stringify({
        ...loss,
        cause: sanitizeErrorMessage(loss.cause),
        provider: browser.provider,
        ...(browser.sessionId ? { sessionId: browser.sessionId } : {}),
        sessionAgeMs: Date.now() - launchedAt,
      })}\n`),
    });
    let deviceTab;
    if (process.env.AAP_DEVICE_VIEWPORT) {
      const { applyViewport } = await import('../../mobile-device.mjs');
      // Stagehand v4's RPC page has no CDP methods. Bind to the initial
      // blank page of this task's own disposable Chromium before its first GET.
      const { chromium } = await import('playwright-core');
      const page = await tools.activePage();
      const deviceBrowser = await chromium.connectOverCDP(browser.cdpUrl, { noDefaults: true, timeout: 8000 });
      const pages = deviceBrowser.contexts().flatMap(ctx => ctx.pages()).filter(p => p.url() === 'about:blank');
      if (pages.length !== 1 || await page.url() !== 'about:blank') throw Error('Cannot identify the isolated device tab.');
      const cdp = await pages[0].context().newCDPSession(pages[0]);
      deviceTab = { id: page.pageId, cdp, page: pages[0] };
      await applyViewport({ sendCDP: (method, params) => cdp.send(method, params), evaluate: fn => page.evaluate(fn) },
        JSON.parse(process.env.AAP_DEVICE_VIEWPORT), { isolated: true });
    }
    return { browser, stagehand, tools, laneRelay, deviceTab };
  } catch (error) {
    await browser.close().catch(() => laneRelay?.closeBrowser().catch(() => undefined));
    laneRelay?.close();
    throw error;
  }
}

function textResult(text) {
  return { content: [{ type: "text", text: transportSafeText(text) }] };
}

function errorResult(error) {
  const message = sanitizeErrorMessage(error instanceof Error ? error.message : String(error));
  const base = { ...textResult(message), isError: true };
  return error?.dispatchReceipt ? attachDispatchReceiptToResult(base, error.dispatchReceipt) : base;
}

function stringifyResult(value) {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

async function shutdown(code) {
  if (closing) return;
  closing = true;
  const resources = await Promise.race([
    resourcesPromise?.catch(() => undefined),
    new Promise(resolve => setTimeout(resolve, 5_000)),
  ]);
  const clean = await closeCodeModeStdio([
    ...(laneHeaders || browserClosing ? [{ close: closeTaskBrowser }] : resources ? [{ close: () => resources.tools.close() }] : []),
    server,
  ]);
  if (!clean) process.stderr.write("Failed to close Stagehand facade cleanly.\n");
  process.exit(code === 0 && !clean ? 1 : code);
}

process.once("SIGINT", () => void shutdown(130));
process.once("SIGTERM", () => void shutdown(143));
process.stdin.once("end", () => void shutdown(0));
process.stdin.once("close", () => void shutdown(0));

try {
  await server.connect(new StdioServerTransport());
} catch (error) {
  process.stderr.write(sanitizeErrorMessage(error instanceof Error ? error.message : String(error)) + "\n");
  await shutdown(1);
}
