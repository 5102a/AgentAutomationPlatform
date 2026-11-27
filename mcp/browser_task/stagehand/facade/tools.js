import { randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { sanitizeErrorMessage } from "../harness/redact.js";
import { browserSessionLostError, DEFAULT_ARTIFACT_DIRECTORY, FACADE_BROWSER_CLOSED_ERROR, NAVIGATED_SNAPSHOT_ERROR, NO_HYDRATED_SNAPSHOT_ERROR, RefActionSchema, RUN_OPTIONS, RUN_RESULT_LIMITS, RUN_RESULT_MALFORMED_ERROR, RUN_VALUE_SIZE_ERROR, SCREENSHOT_ARTIFACT_CONTENT_ERROR, SCREENSHOT_ARTIFACT_COUNT_ERROR, SCREENSHOT_ARTIFACT_FILE_SYMLINK_ERROR, SCREENSHOT_ARTIFACT_NOT_DIRECTORY_ERROR, SCREENSHOT_ARTIFACT_NOT_FILE_ERROR, SCREENSHOT_ARTIFACT_PATH_ERROR, SCREENSHOT_ARTIFACT_SIZE_ERROR, SCREENSHOT_ARTIFACT_SYMLINK_ERROR, SCREENSHOT_ARTIFACT_TOTAL_SIZE_ERROR, SCREENSHOT_ARTIFACT_TYPE_ERROR, screenshotArtifactWriteError, staleSnapshotIdError, UNMANAGED_ACTIVE_PAGE_ERROR_MARKER } from "./contract.js";
import { actionRunner, runCallback } from "./batch-sources.js";
import { browserTargetIdentity, targetXPath } from "./target-identity.js";
export class StagehandFacadeCleanupError extends Error {
    name = "StagehandFacadeCleanupError";
    constructor(){
        super("Failed to close the Stagehand browser session.");
    }
}
export class StagehandFacadeInputError extends Error {
    name = "StagehandFacadeInputError";
    constructor(message){
        super(sanitizeErrorMessage(message));
    }
}
export class StagehandFacadeExecutionError extends Error {
    facadeExecutionError = true;
    constructor(error){
        super(sanitizeErrorMessage(error.message));
        const name = sanitizeErrorMessage(error.name);
        this.name = /^[A-Za-z][A-Za-z0-9]*Error$/u.test(name) ? name : "Error";
        this.stack = undefined;
    }
}
export class StagehandFacadeSessionLostError extends Error {
    loss;
    name = "StagehandFacadeSessionLostError";
    constructor(loss){
        super(browserSessionLostError(loss.cause)), this.loss = loss;
    }
}
const RUN_BATCH_TIMEOUT_MS = 60_000;
const PAGE_CAPTURE_DEADLINE_MS = 120_000;
const ARTIFACT_EXTENSION = /\.(?:png|jpe?g)$/iu;
const MAX_NAME_BYTES = 255;
const PNG_SIGNATURE = Buffer.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a
]);
const JPEG_SIGNATURE = Buffer.from([
    0xff,
    0xd8,
    0xff
]);
function isImage(bytes) {
    return bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) || bytes.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE);
}
async function checkDestination(root, components) {
    let entry = root;
    for (const [index, component] of components.entries()){
        entry = path.join(entry, component);
        const stats = await fsp.lstat(entry).catch((error)=>{
            if (error.code === "ENOENT") return undefined;
            throw error;
        });
        if (!stats) return;
        const last = index === components.length - 1;
        if (stats.isSymbolicLink()) {
            throw new StagehandFacadeInputError(last ? SCREENSHOT_ARTIFACT_FILE_SYMLINK_ERROR : SCREENSHOT_ARTIFACT_SYMLINK_ERROR);
        }
        if (last && !stats.isFile()) {
            throw new StagehandFacadeInputError(SCREENSHOT_ARTIFACT_NOT_FILE_ERROR);
        }
        if (!last && !stats.isDirectory()) {
            throw new StagehandFacadeInputError(SCREENSHOT_ARTIFACT_NOT_DIRECTORY_ERROR);
        }
    }
}
async function chainUnchanged(chain) {
    for (const { directory, dev, ino } of chain){
        const stats = await fsp.lstat(directory).catch(()=>undefined);
        if (!stats || stats.dev !== dev || stats.ino !== ino) return false;
    }
    return true;
}
function checkArtifact(root, artifact) {
    const relative = path.relative(root, path.resolve(root, artifact.path));
    const components = relative.split(path.sep);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || components.some((component)=>component.includes("\0") || process.platform === "win32" && component.includes(":"))) {
        throw new StagehandFacadeInputError(SCREENSHOT_ARTIFACT_PATH_ERROR);
    }
    if (!ARTIFACT_EXTENSION.test(components.at(-1))) {
        throw new StagehandFacadeInputError(SCREENSHOT_ARTIFACT_TYPE_ERROR);
    }
    const bytes = Buffer.from(artifact.base64, "base64");
    if (!isImage(bytes)) {
        throw new StagehandFacadeInputError(SCREENSHOT_ARTIFACT_CONTENT_ERROR);
    }
    if (components.some((component)=>Buffer.byteLength(component) > MAX_NAME_BYTES)) {
        throw new StagehandFacadeInputError(screenshotArtifactWriteError("ENAMETOOLONG"));
    }
    return {
        components,
        bytes
    };
}
export const FACADE_KEEPER_PAGE_URL = "about:blank";
export class StagehandFacadeTools {
    stagehand;
    options;
    snapshotsByPage = new Map();
    queue = Promise.resolve();
    loss;
    keeper;
    consecutiveDeadlines = 0;
    static MAX_CONSECUTIVE_DEADLINES = 3;
    closed = false;
    closePromise;
    constructor(stagehand, options = {}){
        this.stagehand = stagehand;
        this.options = options;
    }
    get sessionLoss() {
        return this.loss;
    }
    close() {
        this.closed = true;
        return this.closePromise ??= (async ()=>{
            if (this.options.onCloseRequested) {
                try {
                    await this.options.onCloseRequested();
                } catch  {
                    throw new StagehandFacadeCleanupError();
                }
                return;
            }
            let failed = false;
            for (const close of [
                ()=>this.stagehand.close(),
                ()=>this.stagehand.browser.close()
            ]){
                try {
                    await close();
                } catch  {
                    failed = true;
                }
            }
            if (failed) throw new StagehandFacadeCleanupError();
        })();
    }
    snapshot(options = {}) {
        return this.enqueue("snapshot", ()=>this.snapshotNow(options));
    }
    screenshot(options = {}) {
        return this.enqueue("screenshot", ()=>this.screenshotNow(options));
    }
    navigate(url) {
        return this.enqueue("run", async () => {
            const page = await this.activePage();
            this.snapshotsByPage.delete(page.pageId);
            await withDeadline(page.goto(url, { waitUntil: "domcontentloaded" }), 20_000, "page.goto");
            const snapshot = await this.snapshotNow({});
            return { url: await page.url(), snapshot: this.options.compactSnapshot(snapshot) };
        });
    }
    history(direction) {
        return this.enqueue("run", async () => {
            const page = await this.activePage();
            this.snapshotsByPage.delete(page.pageId);
            if (direction === "back") await page.evaluate(() => window.history.back());
            else if (direction === "forward") await page.evaluate(() => window.history.forward());
            else await page.evaluate(() => window.location.reload());
            await new Promise(resolve => setTimeout(resolve, 450));
            const snapshot = await this.snapshotNow({});
            return { url: await page.url(), snapshot: this.options.compactSnapshot(snapshot) };
        });
    }
    runActions(actions) {
        return this.enqueue("run", ()=>this.runActionsNow(actions));
    }
    run(code) {
        return this.enqueue("run", ()=>this.runNow(code));
    }
    async snapshotNow(options) {
        const page = await this.activePage();
        this.snapshotsByPage.delete(page.pageId);
        const { snapshot, url, identities } = await withDeadline((async ()=>{
            const url = await page.url();
            const marker = this.options.compactSnapshot ? randomBytes(12).toString("hex") : undefined;
            if (marker) await page.evaluate(browserTargetIdentity, { op: "watch", marker });
            const snapshot = await page.snapshot({
                includeIframes: options.includeIframes ?? true,
                timeout: 0
            });
            let identities;
            if (marker) {
                const paths = [...new Set(Object.values(snapshot.xpathMap).map(targetXPath))];
                identities = await page.evaluate(browserTargetIdentity, { paths, marker });
                if (url !== await page.url()) {
                    throw new StagehandFacadeInputError('SNAPSHOT_CHANGED: The page navigated while capturing targets. Take a fresh snapshot.');
                }
            }
            return { snapshot, url, identities };
        })(), PAGE_CAPTURE_DEADLINE_MS, "page.snapshot");
        this.snapshotsByPage.set(page.pageId, {
            url, identities,
            xpathById: {
                ...snapshot.xpathMap
            }
        });
        if (this.options.compactSnapshot && snapshot.urlMap && typeof snapshot.urlMap === "object") {
            return snapshot.formattedTree.split(/\r?\n/).map(line => {
                const m = /^\s*\[(\d+(?:-\d+)*)\]\s+link\b/.exec(line);
                if (!m) return line;
                const rawHref = snapshot.urlMap[m[1]];
                if (typeof rawHref !== "string") return line;
                const href = rawHref.trim();
                if (!href || href === "#" || /^javascript:/i.test(href) || line.includes(href)) return line;
                const clipped = href.length > 120 ? href.slice(0, 117) + "..." : href;
                return `${line} (${clipped})`;
            }).join("\n");
        }
        return snapshot.formattedTree;
    }
    async screenshotNow(options) {
        const page = await this.activePage();
        const type = options.type ?? "png";
        const quality = type === "jpeg" && options.quality !== undefined ? Math.round(options.quality) : undefined;
        const bytes = await withDeadline(page.screenshot({
            type,
            ...options.fullPage === undefined ? {} : {
                fullPage: options.fullPage
            },
            ...quality === undefined ? {} : {
                quality
            }
        }), PAGE_CAPTURE_DEADLINE_MS, "page.screenshot");
        return {
            data: Buffer.from(bytes).toString("base64"),
            mimeType: type === "jpeg" ? "image/jpeg" : "image/png"
        };
    }
    async runActionsNow(actions) {
        const parsed = RefActionSchema.array().min(1).parse(actions);
        const page = await this.activePage();
        const snapshot = this.snapshotsByPage.get(page.pageId);
        if (!snapshot) throw new StagehandFacadeInputError("TARGET_IDENTITY_CHANGED (0 actions dispatched): " + NO_HYDRATED_SNAPSHOT_ERROR);
        if (await page.url() !== snapshot.url) {
            this.snapshotsByPage.delete(page.pageId);
            throw new StagehandFacadeInputError("TARGET_IDENTITY_CHANGED (0 actions dispatched): " + NAVIGATED_SNAPSHOT_ERROR);
        }
        if (this.options.compactSnapshot) this.snapshotsByPage.delete(page.pageId);
        const result = await this.stagehand.experimentalBatch(actionRunner, {
            actions: parsed,
            xpathById: snapshot.xpathById,
            identities: snapshot.identities,
            marker: randomBytes(12).toString("hex"),
            showActions: this.options.showActions === true,
            stopOnNavigation: Boolean(this.options.compactSnapshot)
        }, {
            page,
            timeout: RUN_BATCH_TIMEOUT_MS
        });
        if (result?.blockedId !== undefined) {
            throw new StagehandFacadeInputError(`TARGET_UNAVAILABLE (${result.completed} actions dispatched): Target "${result.blockedId}" is disabled, covered or unavailable. Take a fresh snapshot.`);
        }
        if (result?.staleId !== undefined) {
            throw new StagehandFacadeInputError(`TARGET_IDENTITY_CHANGED (${result.completed ?? 0} actions dispatched): ${staleSnapshotIdError(result.staleId)}`);
        }
        return {
            completed: result?.completed ?? parsed.length,
            url: await page.url(),
            ...(this.options.compactSnapshot && { snapshot: this.options.compactSnapshot(await this.snapshotNow({})) })
        };
    }
    async runNow(code) {
        const page = await this.activePage();
        const callback = runCallback(code);
        const startedAt = performance.now();
        const keeperPageId = await this.keeper;
        const quietWait = this.options.quietWait ?? RUN_OPTIONS.quietWait.default;
        const input = {
            showActions: this.options.showActions === true,
            ...keeperPageId && {
                hiddenPageIds: [
                    keeperPageId
                ]
            },
            ...quietWait && {
                quietWait: true
            }
        };
        const envelope = await this.runBatchWithActivePageFallback(callback, input, page);
        if (!isRunEnvelope(envelope)) throw new StagehandFacadeInputError(RUN_RESULT_MALFORMED_ERROR);
        let runError;
        let runFailed = false;
        try {
            this.options.onRunReport?.({
                telemetry: envelope.telemetry,
                quietWait,
                batchRoundTripMs: performance.now() - startedAt,
                batchRuntimeMs: envelope.batchRuntimeMs,
                closeRequested: envelope.closeRequested
            });
            await this.writeScreenshotArtifacts(envelope.artifacts);
            if (envelope.executionError) {
                throw new StagehandFacadeExecutionError(envelope.executionError);
            }
            const valueBytes = Buffer.byteLength(JSON.stringify(envelope.value) ?? "");
            if (valueBytes > RUN_RESULT_LIMITS.maxValueBytes) {
                throw new StagehandFacadeInputError(RUN_VALUE_SIZE_ERROR);
            }
        } catch (error) {
            runError = error;
            runFailed = true;
        }
        if (envelope.closeRequested) {
            try {
                await this.close();
            } catch (closeError) {
                if (runFailed) {
                    throw new AggregateError([
                        runError,
                        closeError
                    ], "Run failed and cleanup also failed.");
                }
                throw closeError;
            }
        }
        if (runFailed) throw runError;
        return envelope.value;
    }
    async runBatchWithActivePageFallback(callback, input, page) {
        try {
            return await this.stagehand.experimentalBatch(callback, input, {
                page,
                timeout: RUN_BATCH_TIMEOUT_MS
            });
        } catch (error) {
            if (!(error instanceof Error) || !/callback batch page was not found/iu.test(error.message)) {
                throw error;
            }
            const fallback = await this.activePage();
            return await this.stagehand.experimentalBatch(callback, input, {
                page: fallback,
                timeout: RUN_BATCH_TIMEOUT_MS
            });
        }
    }
    async writeScreenshotArtifacts(artifacts) {
        if (artifacts.length === 0) return;
        if (artifacts.length > RUN_RESULT_LIMITS.maxArtifacts) {
            throw new StagehandFacadeInputError(SCREENSHOT_ARTIFACT_COUNT_ERROR);
        }
        let totalBytes = 0;
        for (const artifact of artifacts){
            const size = decodedBase64Length(artifact.base64);
            if (size > RUN_RESULT_LIMITS.maxArtifactBytes) {
                throw new StagehandFacadeInputError(SCREENSHOT_ARTIFACT_SIZE_ERROR);
            }
            totalBytes += size;
            if (totalBytes > RUN_RESULT_LIMITS.maxTotalArtifactBytes) {
                throw new StagehandFacadeInputError(SCREENSHOT_ARTIFACT_TOTAL_SIZE_ERROR);
            }
        }
        try {
            await this.writeArtifactFiles(artifacts);
        } catch (error) {
            const code = error?.code;
            if (!(error instanceof StagehandFacadeInputError) && typeof code === "string") {
                throw new StagehandFacadeInputError(screenshotArtifactWriteError(code));
            }
            throw error;
        }
    }
    async writeArtifactFiles(artifacts) {
        const configuredRoot = path.resolve(this.options.artifactRoot || path.join(process.cwd(), DEFAULT_ARTIFACT_DIRECTORY));
        const checked = artifacts.map((artifact)=>checkArtifact(configuredRoot, artifact));
        if (!this.options.artifactRoot) {
            const stats = await fsp.lstat(configuredRoot).catch((error)=>{
                if (error.code === "ENOENT") return undefined;
                throw error;
            });
            if (stats?.isSymbolicLink()) {
                throw new StagehandFacadeInputError(SCREENSHOT_ARTIFACT_SYMLINK_ERROR);
            }
        }
        for (const { components } of checked)await checkDestination(configuredRoot, components);
        await fsp.mkdir(configuredRoot, {
            recursive: true
        });
        const root = await fsp.realpath(configuredRoot);
        const rootStats = await fsp.lstat(root);
        for (const { components, bytes } of checked){
            let directory = root;
            const chain = [
                {
                    directory,
                    dev: rootStats.dev,
                    ino: rootStats.ino
                }
            ];
            for (const component of components.slice(0, -1)){
                directory = path.join(directory, component);
                await fsp.mkdir(directory).catch((error)=>{
                    if (error.code !== "EEXIST") throw error;
                });
                const stats = await fsp.lstat(directory);
                if (stats.isSymbolicLink()) {
                    throw new StagehandFacadeInputError(SCREENSHOT_ARTIFACT_SYMLINK_ERROR);
                }
                if (!stats.isDirectory()) {
                    throw new StagehandFacadeInputError(SCREENSHOT_ARTIFACT_NOT_DIRECTORY_ERROR);
                }
                chain.push({
                    directory,
                    dev: stats.dev,
                    ino: stats.ino
                });
            }
            const target = path.join(directory, components.at(-1));
            const existing = await fsp.lstat(target).catch((error)=>{
                if (error.code === "ENOENT") return undefined;
                throw error;
            });
            if (existing?.isSymbolicLink()) {
                throw new StagehandFacadeInputError(SCREENSHOT_ARTIFACT_FILE_SYMLINK_ERROR);
            }
            if (existing && !existing.isFile()) {
                throw new StagehandFacadeInputError(SCREENSHOT_ARTIFACT_NOT_FILE_ERROR);
            }
            const temporary = path.join(directory, `.stagehand-${randomBytes(8).toString("hex")}.tmp`);
            const file = await fsp.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
            try {
                try {
                    if (existing) await file.chmod(existing.mode & 0o777).catch(()=>undefined);
                    await file.writeFile(bytes);
                    const { dev } = await file.stat();
                    if (dev !== chain.at(-1).dev || !await chainUnchanged(chain)) {
                        throw new StagehandFacadeInputError(SCREENSHOT_ARTIFACT_SYMLINK_ERROR);
                    }
                } finally{
                    await file.close();
                }
                await fsp.rename(temporary, target);
            } catch (error) {
                await fsp.rm(temporary, {
                    force: true
                });
                throw error;
            }
        }
    }
    async activePage() {
        const context = this.stagehand.browser.context;
        const keeperPageId = await this.keeper;
        let active;
        try {
            active = await context.activePage();
        } catch (error) {
            if (!(error instanceof Error) || !error.message.includes(UNMANAGED_ACTIVE_PAGE_ERROR_MARKER)) {
                throw error;
            }
            const visible = (await context.pages()).filter((page)=>page.pageId !== keeperPageId);
            return visible.at(-1) ?? await context.newPage();
        }
        if (active && active.pageId !== keeperPageId) return active;
        const visible = (await context.pages()).filter((page)=>page.pageId !== keeperPageId);
        const page = visible[0] ?? await context.newPage();
        await context.setActivePage(page);
        return page;
    }
    async ensureKeeperPage() {
        this.keeper ??= this.openKeeperPage().catch((error)=>{
            if (sessionLossCause(error) !== undefined) throw error;
            return undefined;
        });
        try {
            await this.keeper;
        } catch (error) {
            this.keeper = Promise.resolve(undefined);
            throw error;
        }
    }
    async openKeeperPage() {
        if (this.options.keeperPage === false) return undefined;
        const context = this.stagehand.browser.context;
        const before = await context.activePage();
        const keeper = await context.newPage(FACADE_KEEPER_PAGE_URL);
        if (before) await context.setActivePage(before);
        return keeper.pageId;
    }
    enqueue(tool, operation) {
        const guarded = async ()=>{
            if (this.loss) throw new StagehandFacadeSessionLostError(this.loss);
            if (this.closed) throw new StagehandFacadeInputError(FACADE_BROWSER_CLOSED_ERROR);
            try {
                await this.ensureKeeperPage();
                const value = await operation();
                this.consecutiveDeadlines = 0;
                return value;
            } catch (error) {
                if (error instanceof FacadeDeadlineError) {
                    this.consecutiveDeadlines += 1;
                    if (this.consecutiveDeadlines < StagehandFacadeTools.MAX_CONSECUTIVE_DEADLINES) {
                        throw error;
                    }
                    const cause = `executor unresponsive: ${this.consecutiveDeadlines} consecutive capture timeouts (last: ${error.message})`;
                    this.loss = {
                        cause,
                        tool,
                        at: new Date().toISOString()
                    };
                    this.notifySessionLost(this.loss);
                    throw new StagehandFacadeSessionLostError(this.loss);
                }
                const cause = sessionLossCause(error);
                if (cause === undefined) throw error;
                this.loss = {
                    cause,
                    tool,
                    at: new Date().toISOString()
                };
                this.notifySessionLost(this.loss);
                throw new StagehandFacadeSessionLostError(this.loss);
            }
        };
        const result = this.queue.then(guarded, guarded);
        this.queue = result.then(()=>undefined, ()=>undefined);
        return result;
    }
    notifySessionLost(loss) {
        try {
            void Promise.resolve(this.options.onSessionLost?.(loss)).catch(()=>undefined);
        } catch  {}
    }
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isRunEnvelope(value) {
    if (!isRecord(value) || value.__stagehandPlaywrightCompat !== true) return false;
    const { executionError, artifacts } = value;
    return typeof value.closeRequested === "boolean" && typeof value.batchRuntimeMs === "number" && isRecord(value.telemetry) && Array.isArray(artifacts) && artifacts.every((artifact)=>isRecord(artifact) && typeof artifact.path === "string" && isCanonicalBase64(artifact.base64)) && (executionError === undefined || executionError === null || isRecord(executionError) && typeof executionError.name === "string" && typeof executionError.message === "string" && (executionError.stack === undefined || typeof executionError.stack === "string"));
}
function isCanonicalBase64(value) {
    return typeof value === "string" && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
}
function decodedBase64Length(value) {
    const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
    return value.length / 4 * 3 - padding;
}
class FacadeDeadlineError extends Error {
    name = "FacadeDeadlineError";
    constructor(operation, timeoutMs){
        super(`${operation} received no response within ${timeoutMs}ms`);
    }
}
function withDeadline(promise, timeoutMs, operation) {
    return new Promise((resolve, reject)=>{
        const timer = setTimeout(()=>reject(new FacadeDeadlineError(operation, timeoutMs)), timeoutMs);
        promise.then((value)=>{
            clearTimeout(timer);
            resolve(value);
        }, (error)=>{
            clearTimeout(timer);
            reject(error);
        });
    });
}
function sessionLossCause(error) {
    if (!(error instanceof Error)) return undefined;
    if (error.facadeExecutionError) return undefined;
    switch(error.name){
        case "StagehandBatchTimeoutError":
            {
                const { clientTimeout } = error;
                return typeof clientTimeout === "number" ? `batch received no response within ${clientTimeout}ms` : "batch received no response before its client deadline";
            }
        case "CDPConnectionClosedError":
            return cdpSessionLossCause(error);
    }
    if (/\bCDP connection closed\b/u.test(error.message)) return cdpSessionLossCause(error);
    if (/\bRPC client is closed\b/u.test(error.message)) return "RPC client closed";
    return undefined;
}
function cdpSessionLossCause(error) {
    const messages = [
        error.message
    ];
    const seen = new Set([
        error
    ]);
    let cause = error.cause;
    while(cause instanceof Error && !seen.has(cause)){
        seen.add(cause);
        const code = cause.code;
        const label = typeof code === "string" || typeof code === "number" ? `${cause.name} [${code}]` : cause.name;
        messages.push(cause.message ? `${label}: ${cause.message}` : label);
        cause = cause.cause;
    }
    return sanitizeErrorMessage(messages.join("; caused by "));
}
