import { z } from "zod/v4";
const actionSchema = (op, extra = {})=>({
        type: "object",
        properties: {
            op: {
                const: op,
                description: `Action operation. Use "op": "${op}"; never use a "kind" field.`
            },
            id: {
                type: "string",
                description: 'Bracketed ID copied from the latest snapshot, as a string. Use "id"; never use "ref".'
            },
            ...extra
        },
        required: [
            "op",
            "id",
            ...Object.keys(extra).filter((key)=>key !== "delay")
        ],
        additionalProperties: false
    });
const RUN_SCREENSHOT_PATH_NOTE = "page.screenshot({ path }) saves a .png, .jpg or .jpeg file relative to the host's artifact directory (./stagehand-artifacts under the host's working directory unless the host configures another).";
export const RUN_TOOL_DESCRIPTION = `Browse and automate websites in the persistent browser by executing JavaScript against a Playwright-shaped API. The code runs inside an async function with page, context, and browser in scope (Playwright Page, BrowserContext, and Browser); use await directly and return a JSON-serializable value when useful. Navigate with await page.goto("https://example.com"); there is no separate navigate or start tool. ${RUN_SCREENSHOT_PATH_NOTE} Alternatively, provide a batch of actions using IDs from the latest snapshot. Provide exactly one of code or actions. Each action must use "op" (never "kind") and "id" (never "ref"). Copy the bracketed snapshot ID as a string. Examples: {"actions":[{"op":"click","id":"1-42"}]}, {"actions":[{"op":"fill","id":"2-14","value":"Miami"}]}, {"actions":[{"op":"select","id":"3-9","values":"Lowest price"}]}.`;
export const LEGACY_RUN_TOOL_DESCRIPTION = `Browse and automate websites in the persistent Stagehand browser. Navigate with JavaScript such as await page.goto("https://example.com"); there is no separate navigate or start tool. ${RUN_SCREENSHOT_PATH_NOTE} Execute either a JavaScript workflow against the Stagehand Playwright facade or a batch of actions using IDs from the latest snapshot. Provide exactly one of code or actions. Each action must use "op" (never "kind") and "id" (never "ref"). Copy the bracketed snapshot ID as a string. Examples: {"actions":[{"op":"click","id":"1-42"}]}, {"actions":[{"op":"fill","id":"2-14","value":"Miami"}]}, {"actions":[{"op":"select","id":"3-9","values":"Lowest price"}]}.`;
export const SNAPSHOT_TOOL_DESCRIPTION = "Capture the active page's Stagehand accessibility tree and hydrate its displayed IDs for subsequent run actions. Every call replaces the active page's ID map.";
export const SESSION_INFO_TOOL_NAME = "session_info";
export const SCREENSHOT_TOOL_DESCRIPTION = 'Capture a screenshot of the active page. For size-constrained MCP clients, prefer a viewport JPEG: {"type":"jpeg","quality":40,"fullPage":false}.';
export const RUN_INPUT_SCHEMA = {
    type: "object",
    properties: {
        code: {
            type: "string",
            minLength: 1
        },
        actions: {
            type: "array",
            description: 'Snapshot actions with the exact fields "op" and "id". Do not use "kind" or "ref".',
            items: {
                oneOf: [
                    actionSchema("click"),
                    actionSchema("dblclick"),
                    actionSchema("right_click"),
                    actionSchema("hover"),
                    actionSchema("scroll", {
                        deltaX: {
                            type: "number"
                        },
                        deltaY: {
                            type: "number"
                        }
                    }),
                    actionSchema("drag", {
                        targetId: {
                            type: "string",
                            description: 'Bracketed snapshot ID of the drop target element.'
                        }
                    }),
                    actionSchema("fill", {
                        value: {
                            type: "string"
                        }
                    }),
                    actionSchema("type", {
                        text: {
                            type: "string"
                        },
                        delay: {
                            type: "number",
                            minimum: 0
                        }
                    }),
                    actionSchema("press", {
                        key: {
                            type: "string"
                        }
                    }),
                    actionSchema("select", {
                        values: {
                            oneOf: [
                                {
                                    type: "string"
                                },
                                {
                                    type: "array",
                                    items: {
                                        type: "string"
                                    },
                                    minItems: 1
                                }
                            ]
                        }
                    })
                ]
            },
            minItems: 1
        }
    },
    additionalProperties: false
};
export const SNAPSHOT_INPUT_SCHEMA = {
    type: "object",
    properties: {
        includeIframes: {
            type: "boolean",
            default: true
        }
    },
    additionalProperties: false
};
export const SCREENSHOT_INPUT_SCHEMA = {
    type: "object",
    properties: {
        fullPage: {
            type: "boolean"
        },
        type: {
            type: "string",
            enum: [
                "png",
                "jpeg"
            ]
        },
        quality: {
            type: "number",
            minimum: 0,
            maximum: 100
        }
    },
    additionalProperties: false
};
export const FACADE_TOOLS = [
    {
        name: "run",
        description: RUN_TOOL_DESCRIPTION,
        inputSchema: RUN_INPUT_SCHEMA
    },
    {
        name: "snapshot",
        description: SNAPSHOT_TOOL_DESCRIPTION,
        inputSchema: SNAPSHOT_INPUT_SCHEMA
    },
    {
        name: "screenshot",
        description: SCREENSHOT_TOOL_DESCRIPTION,
        inputSchema: SCREENSHOT_INPUT_SCHEMA
    }
];
export const FACADE_LEGACY_TOOLS = [
    {
        name: "run",
        description: LEGACY_RUN_TOOL_DESCRIPTION,
        inputSchema: RUN_INPUT_SCHEMA
    },
    FACADE_TOOLS[1],
    FACADE_TOOLS[2]
];
const SURFACE_FLAG = "--surface=";
export function facadeSurfaceFromArgs(args) {
    const value = args.find((arg)=>arg.startsWith(SURFACE_FLAG));
    if (value === undefined) return "playwright";
    const surface = value.slice(SURFACE_FLAG.length);
    if (surface !== "playwright" && surface !== "legacy") {
        throw new Error(`${SURFACE_FLAG} must be "playwright" or "legacy".`);
    }
    return surface;
}
export function facadeToolsForSurface(surface) {
    return surface === "legacy" ? FACADE_LEGACY_TOOLS : FACADE_TOOLS;
}
export const SNAPSHOT_ACTIONS_WORKFLOW = `Workflow: after navigating or whenever the page changes, call snapshot first and read the tree. For simple interactions on visible elements — click, fill, select, press — act by snapshot ID through run "actions" (one round trip, no selector guessing). Use run "code" for multi-step logic, data extraction, waits, or anything the snapshot does not expose. Snapshot IDs are valid only for the latest snapshot of the active page; snapshot again after navigation. Call screenshot before declaring success and whenever layout or images matter to the task.`;
export const SNAPSHOT_TOOL_DESCRIPTION_EXPLICIT = `${SNAPSHOT_TOOL_DESCRIPTION} Call it after every navigation or page change and before acting by ID.`;
export const SCREENSHOT_TOOL_DESCRIPTION_EXPLICIT = `${SCREENSHOT_TOOL_DESCRIPTION} Use it to verify the visible state before reporting done, on visual or canvas content, and when text evidence is ambiguous.`;
export const RUN_TOOL_DESCRIPTION_EXPLICIT = `${RUN_TOOL_DESCRIPTION} Prefer "actions" with snapshot IDs for simple clicks/fills/selects on visible elements; use "code" for multi-step logic and extraction.`;
export function explicitSnapshotActionsEnabled(env = process.env) {
    const v = env.EXPLICIT_SNAPSHOT_ACTIONS?.trim().toLowerCase();
    return v === "1" || v === "true" || v === "yes" || v === "on";
}
export const FACADE_TOOLS_EXPLICIT_SNAPSHOT = FACADE_TOOLS.map((tool)=>({
        ...tool,
        description: tool.name === "run" ? RUN_TOOL_DESCRIPTION_EXPLICIT : tool.name === "snapshot" ? SNAPSHOT_TOOL_DESCRIPTION_EXPLICIT : SCREENSHOT_TOOL_DESCRIPTION_EXPLICIT
    }));
export function facadeToolsFor(surface, env = process.env) {
    if (surface === "legacy") return FACADE_LEGACY_TOOLS;
    return explicitSnapshotActionsEnabled(env) ? FACADE_TOOLS_EXPLICIT_SNAPSHOT : FACADE_TOOLS;
}
export function facadeAgentInstructions(env = process.env) {
    return explicitSnapshotActionsEnabled(env) ? `${FACADE_AGENT_INSTRUCTIONS}\n\n${SNAPSHOT_ACTIONS_WORKFLOW}` : FACADE_AGENT_INSTRUCTIONS;
}
export const FACADE_AGENT_INSTRUCTIONS = `Browser tool surface: Stagehand Playwright facade.
You control one persistent browser through exactly three tools:
- run: execute JavaScript against an initialized Playwright page, context, and browser (page.goto, page.locator(selector).click()/fill(), page.getByRole(...), page.evaluate(...), page.waitForURL(...), and the supported Playwright-shaped API). Use await directly and return JSON-serializable values so you can inspect progress. Alternatively, pass snapshot actions.
- snapshot: inspect the active page's accessibility tree and hydrate bracketed element IDs for run actions.
- screenshot: inspect the rendered page visually.

Pass run exactly one of code or actions; every action uses "op" and "id", never "kind" or "ref". Snapshot IDs are valid only for the latest snapshot of the active page; snapshot again after navigation or stale IDs. The first browser action should usually be: await page.goto(url, { waitUntil: 'domcontentloaded' }). Do not launch another browser or create a separate browser process.`;
export const LEGACY_FACADE_AGENT_INSTRUCTIONS = `You control one persistent browser through exactly three tools:
- snapshot: inspect the active page and hydrate bracketed element IDs.
- run: provide either snapshot actions or JavaScript using the Playwright-shaped page API.
- screenshot: inspect the rendered page visually.

Use snapshot actions for simple interactions and run code for multi-step workflows. Pass run exactly one of code or actions; every action uses "op" and "id", never "kind" or "ref". Snapshot IDs are valid only for the latest snapshot of the active page; snapshot again after navigation or stale IDs. Do not launch another browser.`;
export const NO_HYDRATED_SNAPSHOT_ERROR = "No hydrated snapshot exists for the active page; call snapshot first.";
export const NAVIGATED_SNAPSHOT_ERROR = "The active page navigated after its snapshot; call snapshot again.";
export const STALE_SNAPSHOT_ID_ERROR = 'Snapshot ID "${id}" is stale or not actionable; call snapshot again.';
export function staleSnapshotIdError(id) {
    return STALE_SNAPSHOT_ID_ERROR.replace("${id}", id);
}
export const SCREENSHOT_ARTIFACT_PATH_ERROR = "Screenshot artifact path must stay within artifactRoot.";
export const SCREENSHOT_ARTIFACT_SYMLINK_ERROR = "Screenshot artifact directory must not be a symlink.";
export const SCREENSHOT_ARTIFACT_FILE_SYMLINK_ERROR = "Screenshot artifact file must not be a symlink.";
export const SCREENSHOT_ARTIFACT_NOT_FILE_ERROR = "Screenshot artifact file must be a regular file.";
export const SCREENSHOT_ARTIFACT_TYPE_ERROR = "Screenshot artifact path must end in .png, .jpg or .jpeg.";
export const SCREENSHOT_ARTIFACT_CONTENT_ERROR = "Screenshot artifact must be a PNG or JPEG image.";
export const SCREENSHOT_ARTIFACT_NOT_DIRECTORY_ERROR = "Screenshot artifact directory must not be a file.";
export const SCREENSHOT_ARTIFACT_WRITE_ERROR = "Screenshot artifact could not be written (${cause}).";
export function screenshotArtifactWriteError(cause) {
    return SCREENSHOT_ARTIFACT_WRITE_ERROR.replace("${cause}", cause);
}
export const DEFAULT_ARTIFACT_DIRECTORY = "stagehand-artifacts";
export const FACADE_BROWSER_CLOSED_ERROR = "Stagehand facade browser is closed.";
export const UNMANAGED_ACTIVE_PAGE_ERROR_MARKER = "active target not registered";
const MB = 1024 * 1024;
export const RUN_RESULT_LIMITS = Object.freeze({
    maxArtifacts: 32,
    maxArtifactBytes: 25 * MB,
    maxTotalArtifactBytes: 100 * MB,
    maxValueBytes: 10 * MB
});
export const RUN_OPTIONS = {
    quietWait: {
        default: false,
        windowMs: 400,
        pollMs: 100
    }
};
export const RUN_RESULT_MALFORMED_ERROR = "The run batch returned a malformed result.";
export const SCREENSHOT_ARTIFACT_COUNT_ERROR = `A run can save at most ${RUN_RESULT_LIMITS.maxArtifacts} screenshot artifacts.`;
export const SCREENSHOT_ARTIFACT_SIZE_ERROR = `A screenshot artifact can be at most ${RUN_RESULT_LIMITS.maxArtifactBytes / MB} MB.`;
export const SCREENSHOT_ARTIFACT_TOTAL_SIZE_ERROR = `A run's screenshot artifacts can total at most ${RUN_RESULT_LIMITS.maxTotalArtifactBytes / MB} MB.`;
export const RUN_VALUE_SIZE_ERROR = `A run can return at most ${RUN_RESULT_LIMITS.maxValueBytes / MB} MB of JSON; return less data.`;
export const SCREENSHOT_CAPTURED_MESSAGE = "Screenshot captured.";
export const SCREENSHOT_COMPRESSED_MESSAGE = "Screenshot captured with transport-safe compression.";
export const BROWSER_SESSION_LOST_ERROR_PREFIX = "Browser session lost (";
export const BROWSER_SESSION_LOST_ERROR = "Browser session lost (${cause}). The task cannot continue; report your final result now.";
export const SESSION_LOST_TELEMETRY_PREFIX = "stagehand_facade_session_lost ";
export function browserSessionLostError(cause) {
    return BROWSER_SESSION_LOST_ERROR.replace("${cause}", cause);
}
export function isBrowserSessionLostError(message) {
    return message.startsWith(BROWSER_SESSION_LOST_ERROR_PREFIX);
}
export function normalizeSnapshotId(id) {
    return id.trim().replace(/^\[([^\[\]]+)\]$/u, "$1");
}
export const RefActionSchema = z.discriminatedUnion("op", [
    z.strictObject({
        op: z.literal("click"),
        id: z.string().min(1)
    }),
    z.strictObject({
        op: z.literal("dblclick"),
        id: z.string().min(1)
    }),
    z.strictObject({
        op: z.literal("right_click"),
        id: z.string().min(1)
    }),
    z.strictObject({
        op: z.literal("hover"),
        id: z.string().min(1)
    }),
    z.strictObject({
        op: z.literal("scroll"),
        id: z.string().min(1),
        deltaX: z.number().optional(),
        deltaY: z.number().optional()
    }),
    z.strictObject({
        op: z.literal("drag"),
        id: z.string().min(1),
        targetId: z.string().min(1)
    }),
    z.strictObject({
        op: z.literal("fill"),
        id: z.string().min(1),
        value: z.string()
    }),
    z.strictObject({
        op: z.literal("type"),
        id: z.string().min(1),
        text: z.string(),
        delay: z.number().nonnegative().optional()
    }),
    z.strictObject({
        op: z.literal("press"),
        id: z.string().min(1),
        key: z.string().min(1)
    }),
    // 在当前焦点上连续按键，不需要目标元素。
    //
    // 真实场景：纯键盘操作（连续 Tab 遍历焦点、方向键选择、连续 Escape）
    // 每一步都会改变焦点，而 "press" 要求先有 id——于是按 N 次 Tab
    // 就得做 N 次快照，一个"记录焦点顺序"的任务能烧掉几十轮预算。
    // 这个操作按顺序派发按键，一次调用走完整个序列。
    z.strictObject({
        op: z.literal("keys"),
        keys: z.array(z.string().min(1)).min(1).max(30),
        delayMs: z.number().min(0).max(2000).optional()
    }),
    z.strictObject({
        op: z.literal("select"),
        id: z.string().min(1),
        values: z.union([
            z.string(),
            z.array(z.string()).min(1)
        ])
    }),
    z.strictObject({
        op: z.literal("upload"),
        id: z.string().min(1),
        files: z.array(z.string().min(1)).min(1).max(10)
    })
]);
export const CodeModeRunInputSchema = z.strictObject({
    code: z.string().min(1).optional(),
    actions: z.array(RefActionSchema).min(1).optional()
}).refine((input)=>input.code === undefined !== (input.actions === undefined), {
    message: "run requires exactly one of code or actions"
});
export const SnapshotInputSchema = z.strictObject({
    includeIframes: z.boolean().optional()
});
export const ScreenshotInputSchema = z.strictObject({
    fullPage: z.boolean().optional(),
    type: z.enum([
        "png",
        "jpeg"
    ]).optional(),
    quality: z.number().min(0).max(100).optional()
});
