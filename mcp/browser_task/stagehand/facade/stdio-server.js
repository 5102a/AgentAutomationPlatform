#!/usr/bin/env node
import { z } from "zod/v4";
import { compactSnapshot } from "../../platform.mjs";
import { takeLaneHeadersFromEnv } from "../../lane-headers.mjs";
import { createIsolatedLaneRelay } from "../../stagehand-isolated-lane.mjs";
import { browserbase, localBrowser, Stagehand } from "@browserbasehq/stagehand";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { closeCodeModeStdio } from "../codemode/stdio-lifecycle.js";
import { sanitizeErrorMessage } from "../harness/redact.js";
import { stagehandFacadeConfigFromEnv } from "./config.js";
import { CodeModeRunInputSchema, facadeSurfaceFromArgs, facadeToolsFor, SESSION_INFO_TOOL_NAME, SESSION_LOST_TELEMETRY_PREFIX, SCREENSHOT_CAPTURED_MESSAGE, SCREENSHOT_COMPRESSED_MESSAGE, ScreenshotInputSchema, SnapshotInputSchema } from "./contract.js";
import { captureScreenshotWithinBase64Budget, screenshotBase64BudgetFromArgs } from "./screenshot-transport.js";
import { StagehandFacadeTools } from "./tools.js";
import { createFacadeLogger } from "./logging.js";
import { transportSafeText } from "./output.js";
const server = new McpServer({
    name: "stagehand-facade",
    version: "4.0.0"
});
const toolLogger = createFacadeLogger();
const screenshotBase64Budget = screenshotBase64BudgetFromArgs(process.argv.slice(2));
const aapTask = process.argv.includes("--aap-task");
const laneHeaders = aapTask ? takeLaneHeadersFromEnv() : undefined;
const serialWrite = process.argv.includes("--aap-serial-write");
const navigationInput = z.strictObject({
    url: z.url({ protocol: /^https?$/ }).max(2048).refine(value => {
        const url = new URL(value);
        return !url.username && !url.password;
    })
});
const historyInput = z.strictObject({
    history: z.enum(["back", "forward", "reload"])
});
let facadeTools = facadeToolsFor(facadeSurfaceFromArgs(process.argv.slice(2)));
if (aapTask) {
    const [run, ...rest] = facadeTools;
    facadeTools = [{
        ...run,
        description: serialWrite
            ? "Navigate with url or execute actions in order by current element ID. Provide exactly one. Returns a fresh snapshot."
            : "Navigate with url, act in order with actions using IDs from the latest snapshot, or use code for custom reading and condition-based waits. Provide exactly one. Navigation and actions return a fresh snapshot.",
        inputSchema: {
            ...run.inputSchema,
            properties: {
                ...(serialWrite ? { actions: run.inputSchema.properties.actions } : run.inputSchema.properties),
                url: { type: "string", description: "HTTP(S) page to open and snapshot" },
                history: { type: "string", enum: ["back", "forward", "reload"], description: "Browser history navigation" }
            }
        }
    }, ...rest];
}
let resourcesPromise;
let browserClosing;
let closing = false;
server.registerTool("run", {
    description: facadeTools[0].description,
    inputSchema: CodeModeRunInputSchema
}, async ()=>({
        content: []
    }));
server.registerTool("snapshot", {
    description: facadeTools[1].description,
    inputSchema: SnapshotInputSchema
}, async ()=>({
        content: []
    }));
server.registerTool("screenshot", {
    description: facadeTools[2].description,
    inputSchema: ScreenshotInputSchema
}, async ()=>({
        content: []
    }));
server.server.removeRequestHandler("tools/list");
server.server.setRequestHandler(ListToolsRequestSchema, ()=>({
        tools: [
            ...facadeTools
        ]
    }));
server.server.removeRequestHandler("tools/call");
server.server.setRequestHandler(CallToolRequestSchema, async (request, extra)=>toolLogger.call(String(extra.requestId), request.params.name, request.params.arguments ?? {}, async ()=>{
        try {
            const args = request.params.arguments ?? {};
            switch(request.params.name){
                case "aap_close_browser":
                    if (!aapTask) throw new Error("This command is available only for an AAP browser task.");
                    await closeTaskBrowser();
                    return textResult("Browser closed.");
                case "run":
                    {
                        if (aapTask && Object.hasOwn(args, "url")) {
                            const { url } = navigationInput.parse(args);
                            return textResult(stringifyResult(await (await ensureResources()).tools.navigate(url)));
                        }
                        if (aapTask && Object.hasOwn(args, "history")) {
                            const { history } = historyInput.parse(args);
                            return textResult(stringifyResult(await (await ensureResources()).tools.history(history)));
                        }
                        if (serialWrite && Object.hasOwn(args, "code")) throw new Error("Use sequential actions in the single execution phase.");
                        const input = CodeModeRunInputSchema.parse(args);
                        const tools = (await ensureResources()).tools;
                        const result = input.code === undefined ? await tools.runActions(input.actions) : await tools.run(input.code);
                        return textResult(stringifyResult(result));
                    }
                case "snapshot":
                    {
                        const input = SnapshotInputSchema.parse(args);
                        const result = await (await ensureResources()).tools.snapshot(input);
                        return textResult(aapTask ? compactSnapshot(result) : result);
                    }
                case "screenshot":
                    {
                        const input = ScreenshotInputSchema.parse(args);
                        const tools = (await ensureResources()).tools;
                        const screenshot = screenshotBase64Budget === undefined ? {
                            image: await tools.screenshot(input),
                            adjusted: false
                        } : await captureScreenshotWithinBase64Budget((options)=>tools.screenshot(options), input, screenshotBase64Budget);
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: screenshot.adjusted ? SCREENSHOT_COMPRESSED_MESSAGE : SCREENSHOT_CAPTURED_MESSAGE
                                },
                                {
                                    type: "image",
                                    data: screenshot.image.data,
                                    mimeType: screenshot.image.mimeType
                                }
                            ]
                        };
                    }
                case SESSION_INFO_TOOL_NAME:
                    {
                        const browser = (await ensureResources()).browser;
                        return textResult(JSON.stringify({
                            provider: browser.provider,
                            ...browser.sessionId && {
                                sessionId: browser.sessionId
                            }
                        }));
                    }
                default:
                    throw new Error(`Unknown tool: ${request.params.name}`);
            }
        } catch (error) {
            return errorResult(error);
        }
    }));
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
    resourcesPromise ??= createResources().catch((error)=>{
        resourcesPromise = undefined;
        throw error;
    });
    return await resourcesPromise;
}
async function createResources() {
    const config = stagehandFacadeConfigFromEnv();
    const launchedAt = Date.now();
    let browser = config.browser.type === "browserbase" ? await browserbase.launch(config.browser.launchOptions) : await localBrowser.launch({ ...config.browser.launchOptions, ...(aapTask && { headless: true }) });
    let laneRelay;
    try {
        if (laneHeaders) {
            const cdpUrl = browser.cdpUrl;
            laneRelay = await createIsolatedLaneRelay(cdpUrl, laneHeaders);
            await browser.disconnect();
            browser = await localBrowser.connect({ cdpUrl, extensionCdpUrl: laneRelay.url });
        }
        const stagehand = await Stagehand.create({
            browser,
            ...config.stagehand
        });
        if (laneHeaders) {
            try {
                await browser.context.setExtraHTTPHeaders(laneHeaders);
            } catch {
                throw new Error("Could not configure lane headers for the isolated browser.");
            }
        }
        const tools = new StagehandFacadeTools(stagehand, {
            showActions: aapTask || process.env.BROWSER_TASK_VISIBLE === "1",
            ...(aapTask && { compactSnapshot }),
            ...(process.env.BROWSER_TASK_KEEP_OPEN === "1" && { keeperPage: false, onCloseRequested: () => browser.disconnect() }),
            ...config.quietWait && {
                quietWait: true
            },
            ...config.artifactRoot !== undefined && {
                artifactRoot: config.artifactRoot
            },
            onRunReport: (report)=>process.stderr.write(`stagehand_playwright_compat ${JSON.stringify(report)}\n`),
            onSessionLost: (loss)=>process.stderr.write(`${SESSION_LOST_TELEMETRY_PREFIX}${JSON.stringify({
                    ...loss,
                    cause: sanitizeErrorMessage(loss.cause),
                    provider: browser.provider,
                    ...browser.sessionId && {
                        sessionId: browser.sessionId
                    },
                    sessionAgeMs: Date.now() - launchedAt,
                    ...config.browser.type === "browserbase" && typeof config.browser.launchOptions.timeout === "number" && {
                        sessionTimeoutMs: config.browser.launchOptions.timeout * 1000
                    }
                })}\n`)
        });
        toolLogger.emit("browser.ready", {
            provider: browser.provider,
            sessionId: browser.sessionId
        });
        return {
            browser,
            stagehand,
            tools,
            laneRelay
        };
    } catch (error) {
        await browser.close().catch(() => laneRelay?.closeBrowser().catch(() => undefined));
        laneRelay?.close();
        throw error;
    }
}
function textResult(text) {
    return {
        content: [
            {
                type: "text",
                text: transportSafeText(text)
            }
        ]
    };
}
function errorResult(error) {
    const message = sanitizeErrorMessage(error instanceof Error ? error.message : String(error));
    return {
        ...textResult(message),
        isError: true
    };
}
function stringifyResult(value) {
    if (typeof value === "string") return value;
    try {
        return JSON.stringify(value, null, 2) ?? String(value);
    } catch  {
        return String(value);
    }
}
async function shutdown(code) {
    if (closing) return;
    closing = true;
    const resources = await Promise.race([
        resourcesPromise?.catch(()=>undefined),
        new Promise((resolve)=>setTimeout(resolve, 5_000))
    ]);
    const clean = await closeCodeModeStdio([
        ...laneHeaders ? [{ close: closeTaskBrowser }] : resources ? [
            {
                close: ()=>resources.tools.close()
            }
        ] : [],
        server
    ]);
    if (!clean) process.stderr.write("Failed to close Stagehand facade cleanly.\n");
    toolLogger.close();
    process.exit(code === 0 && !clean ? 1 : code);
}
process.once("SIGINT", ()=>void shutdown(130));
process.once("SIGTERM", ()=>void shutdown(143));
process.stdin.once("end", ()=>void shutdown(0));
process.stdin.once("close", ()=>void shutdown(0));
try {
    await server.connect(new StdioServerTransport());
    process.stderr.write("Stagehand facade MCP host listening on stdio\n");
} catch (error) {
    process.stderr.write(sanitizeErrorMessage(error instanceof Error ? error.message : String(error)) + "\n");
    await shutdown(1);
}
