import { createHash } from "node:crypto";
import { ACTION_RUNNER_SOURCE, RUN_EPILOGUE, RUN_PRELUDE, RUNTIME_SOURCE } from "./batch-sources.js";
import { BROWSER_SESSION_LOST_ERROR, DEFAULT_ARTIFACT_DIRECTORY, FACADE_AGENT_INSTRUCTIONS, FACADE_BROWSER_CLOSED_ERROR, FACADE_LEGACY_TOOLS, FACADE_TOOLS, FACADE_TOOLS_EXPLICIT_SNAPSHOT, facadeAgentInstructions, LEGACY_FACADE_AGENT_INSTRUCTIONS, NAVIGATED_SNAPSHOT_ERROR, NO_HYDRATED_SNAPSHOT_ERROR, RUN_OPTIONS, RUN_RESULT_LIMITS, RUN_RESULT_MALFORMED_ERROR, RUN_VALUE_SIZE_ERROR, SCREENSHOT_ARTIFACT_CONTENT_ERROR, SCREENSHOT_ARTIFACT_COUNT_ERROR, SCREENSHOT_ARTIFACT_FILE_SYMLINK_ERROR, SCREENSHOT_ARTIFACT_NOT_DIRECTORY_ERROR, SCREENSHOT_ARTIFACT_NOT_FILE_ERROR, SCREENSHOT_ARTIFACT_PATH_ERROR, SCREENSHOT_ARTIFACT_SIZE_ERROR, SCREENSHOT_ARTIFACT_SYMLINK_ERROR, SCREENSHOT_ARTIFACT_TOTAL_SIZE_ERROR, SCREENSHOT_ARTIFACT_TYPE_ERROR, SCREENSHOT_ARTIFACT_WRITE_ERROR, SCREENSHOT_CAPTURED_MESSAGE, SCREENSHOT_COMPRESSED_MESSAGE, STALE_SNAPSHOT_ID_ERROR, UNMANAGED_ACTIVE_PAGE_ERROR_MARKER } from "./contract.js";
export const FACADE_BUNDLE_VERSION = 7;
export function facadeBundle(packageVersion) {
    const content = deepFreeze(structuredClone({
        sources: {
            runtime: RUNTIME_SOURCE,
            runPrelude: RUN_PRELUDE,
            runEpilogue: RUN_EPILOGUE,
            actionRunner: ACTION_RUNNER_SOURCE
        },
        contract: {
            tools: {
                playwright: FACADE_TOOLS,
                legacy: FACADE_LEGACY_TOOLS,
                explicitSnapshotActions: FACADE_TOOLS_EXPLICIT_SNAPSHOT
            },
            instructions: {
                playwright: FACADE_AGENT_INSTRUCTIONS,
                legacy: LEGACY_FACADE_AGENT_INSTRUCTIONS,
                explicitSnapshotActions: facadeAgentInstructions({
                    EXPLICIT_SNAPSHOT_ACTIONS: "1"
                })
            },
            errors: {
                NO_HYDRATED_SNAPSHOT_ERROR,
                NAVIGATED_SNAPSHOT_ERROR,
                STALE_SNAPSHOT_ID_ERROR,
                BROWSER_SESSION_LOST_ERROR,
                SCREENSHOT_ARTIFACT_PATH_ERROR,
                SCREENSHOT_ARTIFACT_SYMLINK_ERROR,
                SCREENSHOT_ARTIFACT_FILE_SYMLINK_ERROR,
                SCREENSHOT_ARTIFACT_NOT_FILE_ERROR,
                SCREENSHOT_ARTIFACT_NOT_DIRECTORY_ERROR,
                SCREENSHOT_ARTIFACT_TYPE_ERROR,
                SCREENSHOT_ARTIFACT_CONTENT_ERROR,
                SCREENSHOT_ARTIFACT_WRITE_ERROR,
                FACADE_BROWSER_CLOSED_ERROR,
                RUN_RESULT_MALFORMED_ERROR,
                SCREENSHOT_ARTIFACT_COUNT_ERROR,
                SCREENSHOT_ARTIFACT_SIZE_ERROR,
                SCREENSHOT_ARTIFACT_TOTAL_SIZE_ERROR,
                RUN_VALUE_SIZE_ERROR
            },
            limits: RUN_RESULT_LIMITS,
            defaultArtifactDirectory: DEFAULT_ARTIFACT_DIRECTORY,
            sdkErrorMarkers: {
                UNMANAGED_ACTIVE_PAGE_ERROR_MARKER
            },
            runOptions: RUN_OPTIONS,
            messages: {
                SCREENSHOT_CAPTURED_MESSAGE,
                SCREENSHOT_COMPRESSED_MESSAGE
            }
        }
    }));
    return Object.freeze({
        version: FACADE_BUNDLE_VERSION,
        packageVersion,
        sha256: createHash("sha256").update(canonicalJson(content)).digest("hex"),
        ...content
    });
}
function deepFreeze(value) {
    if (value !== null && typeof value === "object") {
        for (const entry of Object.values(value))deepFreeze(entry);
        Object.freeze(value);
    }
    return value;
}
export function canonicalJson(value) {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    if (value !== null && typeof value === "object") {
        const entries = Object.entries(value).filter(([, entry])=>entry !== undefined).sort(([a], [b])=>a < b ? -1 : a > b ? 1 : 0);
        return `{${entries.map(([key, entry])=>`${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
    }
    return JSON.stringify(value);
}
