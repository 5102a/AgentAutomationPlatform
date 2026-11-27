import { createPlaywrightCompatRuntime } from "./runtime.js";
import { showBrowserAction } from "./action-visual.js";
import { normalizeSnapshotId } from "./contract.js";
import { browserTargetIdentity, guardedSnapshotAction } from "./target-identity.js";
const AsyncFunction = Object.getPrototypeOf(async function() {}).constructor;
const dynamicFunctionHead = (params)=>`async function anonymous(${params.join(",")}\n) {\n`;
const DYNAMIC_FUNCTION_TAIL = "\n}";
export const RUNTIME_SOURCE = createPlaywrightCompatRuntime.toString();
const ACTION_RUNNER_BODY = `"use strict";
const resolveSnapshotXPath = (rawId) => {
  const id = (${normalizeSnapshotId.toString()})(rawId);
  if (Object.hasOwn(input.xpathById, id)) return input.xpathById[id];
  if (id.includes("-")) return undefined;
  const suffix = "-" + id;
  const matches = Object.keys(input.xpathById).filter((key) => key.endsWith(suffix));
  return matches.length === 1 ? input.xpathById[matches[0]] : undefined;
};
const selectors = [];
const targetXPaths = [];
for (const action of input.actions) {
  const xpath = resolveSnapshotXPath(action.id)?.replace(/\\/text\\(\\)(\\[\\d+\\])?$/iu, "");
  if (!xpath) return { staleId: action.id };
  selectors.push("xpath=" + xpath);
  let targetXpath;
  if (action.op === "drag") {
    targetXpath = resolveSnapshotXPath(action.targetId)?.replace(/\\/text\\(\\)(\\[\\d+\\])?$/iu, "");
    if (!targetXpath) return { staleId: action.targetId };
  }
  targetXPaths.push(targetXpath);
}
const startUrl = input.stopOnNavigation ? await stagehand.page.url() : undefined;
let completed = 0;
for (const [index, action] of input.actions.entries()) {
  const selector = selectors[index];
  const locator = stagehand.page.locator(selector);
  if (input.showActions) await (${showBrowserAction.toString()})(stagehand.page, locator);
  if (input.identities) {
    const xpath = selector.slice(6);
    const outcome = await (${guardedSnapshotAction.toString()})(stagehand.page, (${browserTargetIdentity.toString()}),
      { xpath, ...(targetXPaths[index] !== undefined ? { targetXpath: targetXPaths[index] } : {}), expected: input.identities[xpath] }, action, input.marker + "-" + index, selector => stagehand.page.locator(selector));
    if (outcome === "stale" || outcome === "partial") return { staleId: action.id, completed: completed + Number(outcome === "partial") };
    if (outcome !== "ok") return { blockedId: action.id, completed };
  } else switch (action.op) {
    case "click": await locator.click(); break;
    case "hover": await locator.hover(); break;
    case "fill": await locator.fill(action.value); break;
    case "type": await locator.type(action.text, action.delay === undefined ? undefined : { delay: action.delay }); break;
    case "press": await locator.click(); await stagehand.page.keyPress(action.key); break;
    case "select": await locator.selectOption(action.values); break;
    default: throw new Error("Unsupported ref action: " + String(action.op));
  }
  completed += 1;
  if (startUrl && index < input.actions.length - 1 && await stagehand.page.url() !== startUrl) break;
}
return { completed };`;
const RUN_PARAMS = [
    "batchStagehand",
    "input"
];
const RUN_PRELUDE_BODY = `"use strict";
const __stagehandCompatIdentity = (target) => target;
for (let index = 0; index <= 32; index += 1) {
  globalThis[index === 0 ? "__name" : "__name" + index] = __stagehandCompatIdentity;
}
const createRuntime = ${RUNTIME_SOURCE};
const runtime = await createRuntime(batchStagehand, { hiddenPageIds: input.hiddenPageIds ?? [], quietWait: input.quietWait === true, showAction: input.showActions ? (${showBrowserAction.toString()}) : undefined });
const page = runtime.page;
const context = runtime.context;
const browser = runtime.browser;
const console = globalThis.console;
const __stagehandBatchStartedAt = performance.now();
let value;
let executionError;
try {
  value = await (async () => { `;
const RUN_EPILOGUE_BODY = `
  })();
} catch (error) {
  executionError = {
    name: typeof error?.name === "string" ? error.name : "Error",
    message: typeof error?.message === "string" ? error.message : String(error),
    ...(typeof error?.stack === "string" ? { stack: error.stack } : {}),
  };
}
return {
  __stagehandPlaywrightCompat: true,
  value,
  executionError,
  telemetry: runtime.telemetry(),
  artifacts: runtime.artifacts(),
  closeRequested: runtime.closeRequested(),
  batchRuntimeMs: performance.now() - __stagehandBatchStartedAt,
};`;
export const actionRunner = new AsyncFunction("stagehand", "input", ACTION_RUNNER_BODY);
export const ACTION_RUNNER_SOURCE = Function.prototype.toString.call(actionRunner);
export const RUN_PRELUDE = dynamicFunctionHead(RUN_PARAMS) + RUN_PRELUDE_BODY;
export const RUN_EPILOGUE = RUN_EPILOGUE_BODY + DYNAMIC_FUNCTION_TAIL;
export function runCallback(code) {
    return new AsyncFunction(...RUN_PARAMS, RUN_PRELUDE_BODY + code + RUN_EPILOGUE_BODY);
}
