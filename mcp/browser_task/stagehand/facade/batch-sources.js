import { showBrowserAction } from "./action-visual.js";
import { normalizeSnapshotId } from "./contract.js";
import { browserTargetIdentity, guardedSnapshotAction } from "./target-identity.js";

const AsyncFunction = Object.getPrototypeOf(async function() {}).constructor;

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
const visual = input.showActions ? (${showBrowserAction.toString()}) : null;
for (const [index, action] of input.actions.entries()) {
  const selector = selectors[index];
  const locator = stagehand.page.locator(selector);
  if (visual) await visual(stagehand.page, locator, action.op);
  const xpath = selector.slice(6);
  const outcome = await (${guardedSnapshotAction.toString()})(
    stagehand.page,
    (${browserTargetIdentity.toString()}),
    { xpath, ...(targetXPaths[index] !== undefined ? { targetXpath: targetXPaths[index] } : {}), expected: input.identities[xpath] },
    action,
    input.marker + "-" + index,
    sel => stagehand.page.locator(sel),
    visual ? { pointerPhase: (point, phase) => visual(stagehand.page, point, action.op, null, { phase }) } : {}
  );
  if (outcome === "stale" || outcome === "partial") return { staleId: action.id, completed: completed + Number(outcome === "partial") };
  if (outcome !== "ok") return { blockedId: action.id, completed };
  completed += 1;
  if (startUrl && index < input.actions.length - 1 && await stagehand.page.url() !== startUrl) break;
}
return { completed };`;

export const actionRunner = new AsyncFunction("stagehand", "input", ACTION_RUNNER_BODY);
export const ACTION_RUNNER_SOURCE = Function.prototype.toString.call(actionRunner);
