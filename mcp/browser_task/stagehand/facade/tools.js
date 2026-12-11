import { randomBytes } from "node:crypto";
import { sanitizeErrorMessage } from "../harness/redact.js";
import {
  browserSessionLostError,
  FACADE_BROWSER_CLOSED_ERROR,
  NAVIGATED_SNAPSHOT_ERROR,
  NO_HYDRATED_SNAPSHOT_ERROR,
  RefActionSchema,
  staleSnapshotIdError,
  UNMANAGED_ACTIVE_PAGE_ERROR_MARKER,
} from "./contract.js";
import { actionRunner } from "./batch-sources.js";
import { browserTargetIdentity, evaluateTargetIdentitiesChunked, targetXPath } from "./target-identity.js";

export class StagehandFacadeCleanupError extends Error {
  name = "StagehandFacadeCleanupError";
  constructor() {
    super("Failed to close the Stagehand browser session.");
  }
}

export class StagehandFacadeInputError extends Error {
  name = "StagehandFacadeInputError";
  constructor(message) {
    super(sanitizeErrorMessage(message));
  }
}

export class StagehandFacadeSessionLostError extends Error {
  loss;
  name = "StagehandFacadeSessionLostError";
  constructor(loss) {
    super(browserSessionLostError(loss.cause));
    this.loss = loss;
  }
}

const RUN_BATCH_TIMEOUT_MS = 60_000;
const PAGE_CAPTURE_DEADLINE_MS = 120_000;

export class StagehandFacadeTools {
  stagehand;
  options;
  snapshotsByPage = new Map();
  queue = Promise.resolve();
  loss;
  consecutiveDeadlines = 0;
  static MAX_CONSECUTIVE_DEADLINES = 3;
  closed = false;
  closePromise;

  constructor(stagehand, options = {}) {
    this.stagehand = stagehand;
    this.options = options;
  }

  get sessionLoss() {
    return this.loss;
  }

  close() {
    this.closed = true;
    return this.closePromise ??= (async () => {
      let failed = false;
      for (const close of [() => this.stagehand.close(), () => this.stagehand.browser.close()]) {
        try {
          await close();
        } catch {
          failed = true;
        }
      }
      if (failed) throw new StagehandFacadeCleanupError();
    })();
  }

  snapshot(options = {}) {
    return this.enqueue("snapshot", () => this.snapshotNow(options));
  }

  screenshot(options = {}) {
    return this.enqueue("screenshot", () => this.screenshotNow(options));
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
    return this.enqueue("run", () => this.runActionsNow(actions));
  }

  async snapshotNow(options) {
    const page = await this.activePage();
    this.snapshotsByPage.delete(page.pageId);
    const { snapshot, url, identities } = await withDeadline((async () => {
      const url = await page.url();
      const marker = randomBytes(12).toString("hex");
      await page.evaluate(browserTargetIdentity, { op: "watch", marker });
      const snapshot = await page.snapshot({
        includeIframes: options.includeIframes ?? true,
        timeout: 0,
      });
      const paths = [...new Set(Object.values(snapshot.xpathMap).map(targetXPath))];
      const identities = await evaluateTargetIdentitiesChunked(page, { paths, marker, includeStates: false });
      if (url !== await page.url()) {
        throw new StagehandFacadeInputError("SNAPSHOT_CHANGED: The page navigated while capturing targets. Take a fresh snapshot.");
      }
      return { snapshot, url, identities };
    })(), PAGE_CAPTURE_DEADLINE_MS, "page.snapshot");

    this.snapshotsByPage.set(page.pageId, {
      url,
      identities,
      xpathById: { ...snapshot.xpathMap },
    });
    if (snapshot.urlMap && typeof snapshot.urlMap === "object") {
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
      ...(options.fullPage === undefined ? {} : { fullPage: options.fullPage }),
      ...(quality === undefined ? {} : { quality }),
    }), PAGE_CAPTURE_DEADLINE_MS, "page.screenshot");
    return {
      data: Buffer.from(bytes).toString("base64"),
      mimeType: type === "jpeg" ? "image/jpeg" : "image/png",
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
    this.snapshotsByPage.delete(page.pageId);
    const result = await this.stagehand.experimentalBatch(actionRunner, {
      actions: parsed,
      xpathById: snapshot.xpathById,
      identities: snapshot.identities,
      marker: randomBytes(12).toString("hex"),
      showActions: this.options.showActions === true,
      stopOnNavigation: true,
    }, {
      page,
      timeout: RUN_BATCH_TIMEOUT_MS,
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
      ...(this.options.compactSnapshot && { snapshot: this.options.compactSnapshot(await this.snapshotNow({})) }),
    };
  }

  async activePage() {
    const context = this.stagehand.browser.context;
    let active;
    try {
      active = await context.activePage();
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes(UNMANAGED_ACTIVE_PAGE_ERROR_MARKER)) {
        throw error;
      }
      const pages = await context.pages();
      return pages.at(-1) ?? await context.newPage();
    }
    if (active) return active;
    const pages = await context.pages();
    const page = pages[0] ?? await context.newPage();
    await context.setActivePage(page);
    return page;
  }

  enqueue(tool, operation) {
    const guarded = async () => {
      if (this.loss) throw new StagehandFacadeSessionLostError(this.loss);
      if (this.closed) throw new StagehandFacadeInputError(FACADE_BROWSER_CLOSED_ERROR);
      try {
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
          this.loss = { cause, tool, at: new Date().toISOString() };
          this.notifySessionLost(this.loss);
          throw new StagehandFacadeSessionLostError(this.loss);
        }
        const cause = sessionLossCause(error);
        if (cause === undefined) throw error;
        this.loss = { cause, tool, at: new Date().toISOString() };
        this.notifySessionLost(this.loss);
        throw new StagehandFacadeSessionLostError(this.loss);
      }
    };
    const result = this.queue.then(guarded, guarded);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  notifySessionLost(loss) {
    try {
      void Promise.resolve(this.options.onSessionLost?.(loss)).catch(() => undefined);
    } catch {}
  }
}

class FacadeDeadlineError extends Error {
  name = "FacadeDeadlineError";
  constructor(operation, timeoutMs) {
    super(`${operation} received no response within ${timeoutMs}ms`);
  }
}

function withDeadline(promise, timeoutMs, operation) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new FacadeDeadlineError(operation, timeoutMs)), timeoutMs);
    promise.then(value => {
      clearTimeout(timer);
      resolve(value);
    }, error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function sessionLossCause(error) {
  if (!(error instanceof Error)) return undefined;
  switch (error.name) {
    case "StagehandBatchTimeoutError": {
      const { clientTimeout } = error;
      return typeof clientTimeout === "number"
        ? `batch received no response within ${clientTimeout}ms`
        : "batch received no response before its client deadline";
    }
    case "CDPConnectionClosedError":
      return cdpSessionLossCause(error);
  }
  if (/\bCDP connection closed\b/u.test(error.message)) return cdpSessionLossCause(error);
  if (/\bRPC client is closed\b/u.test(error.message)) return "RPC client closed";
  return undefined;
}

function cdpSessionLossCause(error) {
  const messages = [error.message];
  const seen = new Set([error]);
  let cause = error.cause;
  while (cause instanceof Error && !seen.has(cause)) {
    seen.add(cause);
    const code = cause.code;
    const label = typeof code === "string" || typeof code === "number" ? `${cause.name} [${code}]` : cause.name;
    messages.push(cause.message ? `${label}: ${cause.message}` : label);
    cause = cause.cause;
  }
  return sanitizeErrorMessage(messages.join("; caused by "));
}
