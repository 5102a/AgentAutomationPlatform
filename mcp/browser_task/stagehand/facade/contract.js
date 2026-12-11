import { z } from "zod/v4";

const actionSchema = (op, extra = {}) => ({
  type: "object",
  properties: {
    op: {
      const: op,
      description: `Action operation. Use "op": "${op}"; never use a "kind" field.`,
    },
    id: {
      type: "string",
      description: 'Bracketed ID copied from the latest snapshot, as a string. Use "id"; never use "ref".',
    },
    ...extra,
  },
  required: [
    "op",
    "id",
    ...Object.keys(extra).filter(key => key !== "delay"),
  ],
  additionalProperties: false,
});

export const RUN_TOOL_DESCRIPTION = "Navigate with url, move with history, or execute ordered actions using IDs from the latest snapshot. Provide exactly one. Returns a fresh snapshot.";
export const SNAPSHOT_TOOL_DESCRIPTION = "Capture the active page's Stagehand accessibility tree and hydrate its displayed IDs for subsequent run actions. Every call replaces the active page's ID map.";
export const SCREENSHOT_TOOL_DESCRIPTION = 'Capture a screenshot of the active page. For size-constrained MCP clients, prefer a viewport JPEG: {"type":"jpeg","quality":40,"fullPage":false}.';

export const RUN_INPUT_SCHEMA = {
  type: "object",
  properties: {
    url: { type: "string", description: "HTTP(S) page to open and snapshot" },
    history: { type: "string", enum: ["back", "forward", "reload"], description: "Browser history navigation" },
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
            deltaX: { type: "number" },
            deltaY: { type: "number" },
          }),
          actionSchema("drag", {
            targetId: { type: "string", description: "Bracketed snapshot ID of the drop target element." },
          }),
          actionSchema("fill", { value: { type: "string" } }),
          actionSchema("type", {
            text: { type: "string" },
            delay: { type: "number", minimum: 0 },
          }),
          actionSchema("press", { key: { type: "string" } }),
          actionSchema("select", {
            values: {
              oneOf: [
                { type: "string" },
                { type: "array", items: { type: "string" }, minItems: 1 },
              ],
            },
          }),
        ],
      },
      minItems: 1,
    },
  },
  additionalProperties: false,
};

export const SNAPSHOT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    includeIframes: { type: "boolean", default: true },
  },
  additionalProperties: false,
};

export const SCREENSHOT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    fullPage: { type: "boolean" },
    type: { type: "string", enum: ["png", "jpeg"] },
    quality: { type: "number", minimum: 0, maximum: 100 },
  },
  additionalProperties: false,
};

export const FACADE_TOOLS = [
  { name: "run", description: RUN_TOOL_DESCRIPTION, inputSchema: RUN_INPUT_SCHEMA },
  { name: "snapshot", description: SNAPSHOT_TOOL_DESCRIPTION, inputSchema: SNAPSHOT_INPUT_SCHEMA },
  { name: "screenshot", description: SCREENSHOT_TOOL_DESCRIPTION, inputSchema: SCREENSHOT_INPUT_SCHEMA },
];

export const NO_HYDRATED_SNAPSHOT_ERROR = "No hydrated snapshot exists for the active page; call snapshot first.";
export const NAVIGATED_SNAPSHOT_ERROR = "The active page navigated after its snapshot; call snapshot again.";
export const STALE_SNAPSHOT_ID_ERROR = 'Snapshot ID "${id}" is stale or not actionable; call snapshot again.';
export function staleSnapshotIdError(id) {
  return STALE_SNAPSHOT_ID_ERROR.replace("${id}", id);
}

export const FACADE_BROWSER_CLOSED_ERROR = "Stagehand facade browser is closed.";
export const UNMANAGED_ACTIVE_PAGE_ERROR_MARKER = "active target not registered";
export const SCREENSHOT_CAPTURED_MESSAGE = "Screenshot captured.";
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
  z.strictObject({ op: z.literal("click"), id: z.string().min(1) }),
  z.strictObject({ op: z.literal("dblclick"), id: z.string().min(1) }),
  z.strictObject({ op: z.literal("right_click"), id: z.string().min(1) }),
  z.strictObject({ op: z.literal("hover"), id: z.string().min(1) }),
  z.strictObject({ op: z.literal("scroll"), id: z.string().min(1), deltaX: z.number().optional(), deltaY: z.number().optional() }),
  z.strictObject({ op: z.literal("drag"), id: z.string().min(1), targetId: z.string().min(1) }),
  z.strictObject({ op: z.literal("fill"), id: z.string().min(1), value: z.string() }),
  z.strictObject({ op: z.literal("type"), id: z.string().min(1), text: z.string(), delay: z.number().nonnegative().optional() }),
  z.strictObject({ op: z.literal("press"), id: z.string().min(1), key: z.string().min(1) }),
  z.strictObject({
    op: z.literal("keys"),
    keys: z.array(z.string().min(1)).min(1).max(30),
    delayMs: z.number().min(0).max(2000).optional(),
  }),
  z.strictObject({
    op: z.literal("select"),
    id: z.string().min(1),
    values: z.union([z.string(), z.array(z.string()).min(1)]),
  }),
  z.strictObject({
    op: z.literal("upload"),
    id: z.string().min(1),
    files: z.array(z.string().min(1)).min(1).max(10),
  }),
  z.strictObject({
    op: z.literal("pointer_click"),
    x: z.number().min(0).max(10000),
    y: z.number().min(0).max(10000),
    button: z.enum(["left", "right", "middle"]).optional(),
    clickCount: z.number().int().min(1).max(3).optional(),
  }),
  z.strictObject({
    op: z.literal("pointer_drag"),
    fromX: z.number().min(0).max(10000),
    fromY: z.number().min(0).max(10000),
    toX: z.number().min(0).max(10000),
    toY: z.number().min(0).max(10000),
    steps: z.number().int().min(2).max(40).optional(),
    button: z.enum(["left", "right"]).optional(),
  }),
  z.strictObject({
    op: z.literal("pointer_wheel"),
    x: z.number().min(0).max(10000),
    y: z.number().min(0).max(10000),
    deltaX: z.number().min(-10000).max(10000).optional(),
    deltaY: z.number().min(-10000).max(10000).optional(),
  }),
]);

export const ActionsRunInputSchema = z.strictObject({
  actions: z.array(RefActionSchema).min(1),
});

export const SnapshotInputSchema = z.strictObject({
  includeIframes: z.boolean().optional(),
});

export const ScreenshotInputSchema = z.strictObject({
  fullPage: z.boolean().optional(),
  type: z.enum(["png", "jpeg"]).optional(),
  quality: z.number().min(0).max(100).optional(),
});
