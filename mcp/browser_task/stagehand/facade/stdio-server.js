#!/usr/bin/env node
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
      case "aap_close_browser":
        await closeTaskBrowser();
        return textResult("Browser closed.");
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
        const image = await (await ensureResources()).tools.screenshot(input);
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

function closeTaskBrowser() {
  return browserClosing ??= (async () => {
    const resources = await resourcesPromise;
    try {
      await resources?.browser.close();
    } catch (error) {
      if (!resources?.laneRelay) throw error;
      await resources.laneRelay.closeBrowser();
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
    return { browser, stagehand, tools, laneRelay };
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
    ...(laneHeaders ? [{ close: closeTaskBrowser }] : resources ? [{ close: () => resources.tools.close() }] : []),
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
